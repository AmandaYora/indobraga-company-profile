import { sanitizeEmailHtml, sanitizeOptionalEmailHtml } from "@/core/html-sanitizer";
import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  EmailAccount,
  EmailAccountStatus,
  EmailCampaign,
  EmailCampaignRecipient,
  EmailCampaignStatus,
  EmailRecipientStatus,
  Inquiry,
  InquiryStatus,
  Prisma,
} from "@prisma/client";
import type { Env } from "@/config/env";
import { AudienceService } from "@/audience/audience.service";
import { createPagePaginationMeta, normalizePagePagination } from "@/core/pagination";
import { PrismaService } from "@/database/prisma.service";
import { AuditService } from "@/audit/audit.service";
import { CampaignAudienceDraftDto } from "@/email-campaigns/dto/campaign-audience-draft.dto";
import { CampaignDraftDto } from "@/email-campaigns/dto/campaign-draft.dto";
import { CampaignInquiryDraftDto } from "@/email-campaigns/dto/campaign-inquiry-draft.dto";
import { InquiryRecipientFilterDto } from "@/email-campaigns/dto/inquiry-recipient-filter.dto";
import { ListCampaignsQueryDto } from "@/email-campaigns/dto/list-campaigns-query.dto";
import { ListRecipientsQueryDto } from "@/email-campaigns/dto/list-recipients-query.dto";
import { ListSendLogsQueryDto } from "@/email-campaigns/dto/list-send-logs-query.dto";
import { UpdateCampaignDto } from "@/email-campaigns/dto/update-campaign.dto";
import {
  API_TO_PRISMA_CAMPAIGN_STATUS,
  API_TO_PRISMA_RECIPIENT_STATUS,
  PRISMA_TO_API_CAMPAIGN_STATUS,
  PRISMA_TO_API_RECIPIENT_STATUS,
} from "@/email-campaigns/email-campaign-maps";
import { EmailSendAdapter } from "@/email-campaigns/email-send.adapter";
import { PRISMA_TO_API_EMAIL_PROVIDER } from "@/email-accounts/email-account-maps";
import {
  API_TO_PRISMA_INQUIRY_STATUS,
  PRISMA_TO_API_INQUIRY_STATUS,
} from "@/leads/lead-status.dto";

type Actor = {
  id?: number;
};

type CampaignWithSender = EmailCampaign & {
  senderAccount: EmailAccount;
};

type NormalizedRecipient = {
  email: string;
  name?: string | null;
  marketingContactId?: number;
  variables?: Record<string, unknown> | null;
};

const MAX_VARIABLE_KEYS = 50;
const MAX_VARIABLE_VALUE_LENGTH = 2_000;

type InquiryRecipientCandidate = Pick<
  Inquiry,
  "id" | "name" | "email" | "company" | "status" | "createdAt"
>;

type InquiryRecipientAnalysis = {
  totalInquiries: number;
  eligibleRecipients: NormalizedRecipient[];
  duplicateEmails: number;
  invalidEmails: number;
  sampleRecipients: InquiryRecipientCandidate[];
};

/** A resend re-queues failed recipients, so it is only allowed once delivery has finished. */
const RESENDABLE_CAMPAIGN_STATUSES: EmailCampaignStatus[] = [
  EmailCampaignStatus.COMPLETED,
  EmailCampaignStatus.FAILED,
];
const RESEND_WHILE_RUNNING_MESSAGE =
  "Kirim ulang hanya bisa dilakukan setelah pengiriman email selesai.";

@Injectable()
export class EmailCampaignsService {
  private readonly logger = new Logger(EmailCampaignsService.name);
  /** Set by the worker on bootstrap so unit tests keep `send` side-effect free. */
  private autoDrainEnabled = false;
  /** Single-flight guard so only one drain loop runs per process. */
  private draining = false;
  /** Re-arm flag: a trigger received while draining schedules one more pass. */
  private drainRequestedAgain = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly audit: AuditService,
    private readonly sender: EmailSendAdapter,
    private readonly audience: AudienceService,
  ) {}

  /** Called by the background worker once the app has booted. */
  enableAutoDrain(): void {
    this.autoDrainEnabled = true;
  }

  /** Fire-and-forget: kick the drain loop without blocking the caller. */
  triggerDrain(): void {
    void this.drainPendingCampaigns();
  }

  /**
   * Entry point for the external worker-tick endpoint. Shares the single-flight
   * guard with the background drain so a manual tick can never run concurrently
   * with it (prevents double-processing the same recipients).
   */
  async manualTick() {
    if (this.draining) {
      return {
        claimed_campaign_id: null,
        processed: 0,
        sent: 0,
        failed: 0,
        remaining: 0,
        status: "idle",
      };
    }
    this.draining = true;
    try {
      await this.recoverStaleWork();
      return await this.workerTick();
    } finally {
      this.draining = false;
    }
  }

  /**
   * Drains every claimable campaign to completion. Event-driven (called right
   * after `send`) and also invoked periodically by the worker as a safety net.
   * Single-flight within the process; the DB lock guards against any other.
   */
  async drainPendingCampaigns(): Promise<void> {
    if (this.draining) {
      this.drainRequestedAgain = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainRequestedAgain = false;
        await this.recoverStaleWork();
        // Process batches until a tick makes no progress (queue empty or only
        // future retries remain). Delayed retries are picked up by the next poll.
        let progressed = true;
        while (progressed) {
          const result = await this.workerTick();
          progressed = result.status !== "idle" && result.processed > 0;
        }
      } while (this.drainRequestedAgain);
    } catch (error) {
      this.logger.error(
        `Email drain loop failed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    } finally {
      this.draining = false;
    }
  }

  /**
   * Releases locks abandoned by a crashed process so the campaign can resume:
   * recipients stuck in SENDING and campaign-level locks older than the
   * configured threshold. Only runs between batches (never mid-send), so it
   * cannot reclaim work that is actively in flight in this process.
   */
  private async recoverStaleWork(): Promise<void> {
    const staleMs = this.config.get("EMAIL_WORKER_STALE_MS", { infer: true });
    const threshold = new Date(Date.now() - staleMs);
    await this.prisma.emailCampaignRecipient.updateMany({
      where: { status: EmailRecipientStatus.SENDING, lockedAt: { lt: threshold } },
      data: { status: EmailRecipientStatus.QUEUED, lockedAt: null },
    });
    await this.prisma.emailCampaign.updateMany({
      where: { status: EmailCampaignStatus.SENDING, lockedAt: { lt: threshold } },
      data: { lockedAt: null },
    });
  }

  async list(query: ListCampaignsQueryDto) {
    const pagination = normalizePagePagination({
      page: query.page,
      limit: query.limit,
      defaultLimit: 10,
      maxLimit: 100,
    });
    const where: Prisma.EmailCampaignWhereInput = {
      ...(query.status ? { status: API_TO_PRISMA_CAMPAIGN_STATUS[query.status] } : {}),
      ...(query.email_account_id ? { senderAccountId: query.email_account_id } : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q } },
              { subject: { contains: query.q } },
              { senderAccount: { email: { contains: query.q } } },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.emailCampaign.findMany({
        where,
        include: { senderAccount: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.emailCampaign.count({ where }),
    ]);

    return {
      items: items.map((item) => this.presentCampaign(item)),
      pagination: createPagePaginationMeta(pagination.page, pagination.limit, total),
    };
  }

  async detail(id: number) {
    return this.presentCampaign(await this.findCampaign(id));
  }

  async previewInquiryRecipients(filter: InquiryRecipientFilterDto) {
    const analysis = await this.analyzeInquiryRecipients(filter);
    const recipientLimit = this.config.get("EMAIL_CAMPAIGN_RECIPIENT_MAX", { infer: true });

    return {
      total_inquiries: analysis.totalInquiries,
      eligible_recipients: analysis.eligibleRecipients.length,
      duplicate_emails: analysis.duplicateEmails,
      invalid_emails: analysis.invalidEmails,
      recipient_limit: recipientLimit,
      over_limit: analysis.eligibleRecipients.length > recipientLimit,
      sample_recipients: analysis.sampleRecipients.map((item) => ({
        id: item.id,
        name: item.name,
        email: item.email,
        company: item.company,
        status: PRISMA_TO_API_INQUIRY_STATUS[item.status],
        created_at: item.createdAt,
      })),
    };
  }

  async createDraft(dto: CampaignDraftDto, actor: Actor) {
    const recipients = this.normalizeRecipients(dto.recipients);
    const account = await this.findConnectedAccount(dto.email_account_id);

    const campaign = await this.prisma.emailCampaign.create({
      data: {
        senderAccountId: account.id,
        createdById: actor.id,
        name: dto.title,
        subject: dto.subject,
        bodyText: dto.body_text,
        bodyHtml: this.resolveBodyHtml(dto.body_text, dto.body_html),
        status: EmailCampaignStatus.DRAFT,
        totalRecipients: recipients.length,
        queuedCount: recipients.length,
        recipients: {
          createMany: {
            data: recipients.map((recipient) => ({
              email: recipient.email,
              name: recipient.name,
              marketingContactId: recipient.marketingContactId,
              variables: (recipient.variables ?? undefined) as Prisma.InputJsonValue,
            })),
          },
        },
      },
      include: { senderAccount: true },
    });
    await this.recordMutation(actor, "email_campaign.create_draft", campaign.id, {
      total_recipients: recipients.length,
    });

    return {
      id: campaign.id,
      status: PRISMA_TO_API_CAMPAIGN_STATUS[campaign.status],
      total_recipients: campaign.totalRecipients,
    };
  }

  async createDraftFromAudience(dto: CampaignAudienceDraftDto, actor: Actor) {
    const recipients = this.normalizeRecipients(
      await this.audience.resolveRecipients(dto.audience_filter),
    );
    const account = await this.findConnectedAccount(dto.email_account_id);

    const campaign = await this.prisma.emailCampaign.create({
      data: {
        senderAccountId: account.id,
        createdById: actor.id,
        name: dto.title,
        subject: dto.subject,
        bodyText: dto.body_text,
        bodyHtml: this.resolveBodyHtml(dto.body_text, dto.body_html),
        status: EmailCampaignStatus.DRAFT,
        totalRecipients: recipients.length,
        queuedCount: recipients.length,
        recipients: {
          createMany: {
            data: recipients.map((recipient) => ({
              email: recipient.email,
              name: recipient.name,
              marketingContactId: recipient.marketingContactId,
              variables: (recipient.variables ?? undefined) as Prisma.InputJsonValue,
            })),
          },
        },
      },
      include: { senderAccount: true },
    });
    await this.recordMutation(actor, "email_campaign.create_draft_from_audience", campaign.id, {
      total_recipients: recipients.length,
      audience_filter: dto.audience_filter as Prisma.InputJsonObject,
    });

    return {
      id: campaign.id,
      status: PRISMA_TO_API_CAMPAIGN_STATUS[campaign.status],
      total_recipients: campaign.totalRecipients,
    };
  }

  async createDraftFromInquiries(dto: CampaignInquiryDraftDto, actor: Actor) {
    const recipients = await this.resolveInquiryRecipients(dto.inquiry_filter);
    const account = await this.findConnectedAccount(dto.email_account_id);

    const campaign = await this.prisma.emailCampaign.create({
      data: {
        senderAccountId: account.id,
        createdById: actor.id,
        name: dto.title,
        subject: dto.subject,
        bodyText: dto.body_text,
        bodyHtml: this.resolveBodyHtml(dto.body_text, dto.body_html),
        status: EmailCampaignStatus.DRAFT,
        totalRecipients: recipients.length,
        queuedCount: recipients.length,
        recipients: {
          createMany: {
            data: recipients.map((recipient) => ({
              email: recipient.email,
              name: recipient.name,
              variables: this.buildVariables(recipient.variables, {
                nama: recipient.name,
                email: recipient.email,
              }) as Prisma.InputJsonValue,
            })),
          },
        },
      },
      include: { senderAccount: true },
    });
    await this.recordMutation(actor, "email_campaign.create_draft_from_inquiries", campaign.id, {
      total_recipients: recipients.length,
      inquiry_filter: dto.inquiry_filter as Prisma.InputJsonObject,
    });

    return {
      id: campaign.id,
      status: PRISMA_TO_API_CAMPAIGN_STATUS[campaign.status],
      total_recipients: campaign.totalRecipients,
    };
  }

  async update(id: number, dto: UpdateCampaignDto, actor: Actor) {
    const campaign = await this.findCampaign(id);
    if (campaign.status !== EmailCampaignStatus.DRAFT) {
      throw this.unprocessable("Hanya draf email yang bisa diubah.");
    }

    const account = dto.email_account_id
      ? await this.findConnectedAccount(dto.email_account_id)
      : campaign.senderAccount;
    const recipients = dto.recipients ? this.normalizeRecipients(dto.recipients) : undefined;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (recipients) {
        await tx.emailCampaignRecipient.deleteMany({ where: { campaignId: id } });
      }

      return tx.emailCampaign.update({
        where: { id },
        data: {
          senderAccountId: account.id,
          name: dto.title ?? undefined,
          subject: dto.subject ?? undefined,
          bodyText: dto.body_text ?? undefined,
          bodyHtml:
            dto.body_html !== undefined || dto.body_text !== undefined
              ? this.resolveBodyHtml(dto.body_text, dto.body_html)
              : undefined,
          totalRecipients: recipients?.length,
          queuedCount: recipients?.length,
          sentCount: recipients ? 0 : undefined,
          failedCount: recipients ? 0 : undefined,
          recipients: recipients
            ? {
                createMany: {
                  data: recipients.map((recipient) => ({
                    email: recipient.email,
                    name: recipient.name,
                    marketingContactId: recipient.marketingContactId,
                    variables: (recipient.variables ?? undefined) as Prisma.InputJsonValue,
                  })),
                },
              }
            : undefined,
        },
        include: { senderAccount: true },
      });
    });
    await this.recordMutation(actor, "email_campaign.update_draft", id, {
      recipients_replaced: recipients !== undefined,
    });

    return this.presentCampaign(updated);
  }

  async send(id: number, actor: Actor) {
    const campaign = await this.findCampaign(id);
    if (campaign.status !== EmailCampaignStatus.DRAFT) {
      throw this.unprocessable("Hanya draf email yang bisa dikirim.");
    }
    if (campaign.senderAccount.status !== EmailAccountStatus.CONNECTED) {
      throw this.unprocessable("Akun pengirim belum terhubung.");
    }
    if (campaign.totalRecipients <= 0) {
      throw this.unprocessable("Tambahkan minimal satu penerima sebelum mengirim email.");
    }

    // Claim the draft atomically: a double-click or parallel request must not queue the
    // same campaign twice (the second request would also reset already-sent recipients
    // back to QUEUED). The conditional update locks the row until the transaction ends,
    // so the worker cannot claim it half-reset either.
    const updated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.emailCampaign.updateMany({
        where: { id, status: EmailCampaignStatus.DRAFT },
        data: { status: EmailCampaignStatus.PENDING },
      });
      if (claimed.count === 0) {
        throw this.unprocessable("Hanya draf email yang bisa dikirim.");
      }

      return tx.emailCampaign.update({
        where: { id },
        data: {
          status: EmailCampaignStatus.PENDING,
          queuedCount: campaign.totalRecipients,
          sentCount: 0,
          failedCount: 0,
          startedAt: null,
          finishedAt: null,
          lockedAt: null,
          lastError: null,
          recipients: {
            updateMany: {
              where: {},
              data: {
                status: EmailRecipientStatus.QUEUED,
                attempts: 0,
                nextAttemptAt: null,
                lockedAt: null,
                sentAt: null,
                failedAt: null,
                errorCode: null,
                errorMessage: null,
              },
            },
          },
        },
        include: { senderAccount: true },
      });
    });
    await this.recordMutation(actor, "email_campaign.send", id, {
      total_recipients: campaign.totalRecipients,
    });

    // Start delivery immediately; the worker poll remains the safety net.
    if (this.autoDrainEnabled) {
      this.triggerDrain();
    }

    return this.presentCampaign(updated);
  }

  /** Re-queue only the FAILED recipients of a campaign so they are sent again. */
  async resendFailed(id: number, actor: Actor) {
    const campaign = await this.findCampaign(id);
    if (campaign.senderAccount.status !== EmailAccountStatus.CONNECTED) {
      throw this.unprocessable(
        "Akun pengirim belum terhubung. Hubungkan ulang akun sebelum mengirim ulang.",
      );
    }

    if (!RESENDABLE_CAMPAIGN_STATUSES.includes(campaign.status)) {
      throw this.unprocessable(RESEND_WHILE_RUNNING_MESSAGE);
    }

    const failedCount = await this.prisma.emailCampaignRecipient.count({
      where: { campaignId: id, status: EmailRecipientStatus.FAILED },
    });
    if (failedCount === 0) {
      throw this.unprocessable("Tidak ada penerima gagal yang bisa dikirim ulang.");
    }

    // Claim the finished campaign atomically (QA BULK-7): a resend while it is still running,
    // or two resends at once, must not re-queue it twice.
    const claimed = await this.prisma.emailCampaign.updateMany({
      where: { id, status: { in: RESENDABLE_CAMPAIGN_STATUSES } },
      data: { status: EmailCampaignStatus.PENDING },
    });
    if (claimed.count === 0) {
      throw this.unprocessable(RESEND_WHILE_RUNNING_MESSAGE);
    }

    // Reset only the failed recipients; already-sent recipients stay SENT.
    await this.prisma.emailCampaignRecipient.updateMany({
      where: { campaignId: id, status: EmailRecipientStatus.FAILED },
      data: {
        status: EmailRecipientStatus.QUEUED,
        attempts: 0,
        nextAttemptAt: null,
        lockedAt: null,
        sentAt: null,
        failedAt: null,
        errorCode: null,
        errorMessage: null,
      },
    });

    const [queuedCount, sentCount, remainingFailed] = await this.prisma.$transaction([
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId: id, status: EmailRecipientStatus.QUEUED },
      }),
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId: id, status: EmailRecipientStatus.SENT },
      }),
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId: id, status: EmailRecipientStatus.FAILED },
      }),
    ]);

    const updated = await this.prisma.emailCampaign.update({
      where: { id },
      data: {
        status: EmailCampaignStatus.PENDING,
        queuedCount,
        sentCount,
        failedCount: remainingFailed,
        // startedAt is kept: it records when the campaign was first sent.
        finishedAt: null,
        lockedAt: null,
        lastError: null,
      },
      include: { senderAccount: true },
    });
    await this.recordMutation(actor, "email_campaign.resend_failed", id, { resent: failedCount });

    // Start delivery immediately; the worker poll remains the safety net.
    if (this.autoDrainEnabled) {
      this.triggerDrain();
    }

    return this.presentCampaign(updated);
  }

  async recipients(id: number, query: ListRecipientsQueryDto) {
    await this.ensureCampaign(id);
    const pagination = normalizePagePagination({
      page: query.page,
      limit: query.limit,
      defaultLimit: 10,
      maxLimit: 100,
    });
    const where: Prisma.EmailCampaignRecipientWhereInput = {
      campaignId: id,
      ...(query.status ? { status: API_TO_PRISMA_RECIPIENT_STATUS[query.status] } : {}),
      ...(query.q
        ? {
            OR: [{ email: { contains: query.q } }, { name: { contains: query.q } }],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.emailCampaignRecipient.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.emailCampaignRecipient.count({ where }),
    ]);

    return {
      items: items.map((item) => this.presentRecipient(item)),
      pagination: createPagePaginationMeta(pagination.page, pagination.limit, total),
    };
  }

  async logs(id: number, query: ListSendLogsQueryDto) {
    await this.ensureCampaign(id);
    const pagination = normalizePagePagination({
      page: query.page,
      limit: query.limit,
      defaultLimit: 10,
      maxLimit: 100,
    });
    const where: Prisma.EmailSendLogWhereInput = {
      campaignId: id,
      ...(query.status ? { status: query.status } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.emailSendLog.findMany({
        where,
        include: { recipient: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.emailSendLog.count({ where }),
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        campaign_id: item.campaignId,
        recipient_id: item.recipientId,
        recipient_email: item.recipient?.email ?? null,
        provider: item.provider,
        status: item.status,
        message_id: item.messageId,
        error_code: item.errorCode,
        error_message: item.errorMessage,
        response_meta: item.responseMeta,
        created_at: item.createdAt,
      })),
      pagination: createPagePaginationMeta(pagination.page, pagination.limit, total),
    };
  }

  async workerTick() {
    const claimed = await this.claimCampaign();
    if (!claimed) {
      return {
        claimed_campaign_id: null,
        processed: 0,
        sent: 0,
        failed: 0,
        remaining: 0,
        status: "idle",
      };
    }

    try {
      const result = await this.processCampaign(claimed);
      return result;
    } catch (error) {
      await this.prisma.emailCampaign.update({
        where: { id: claimed.id },
        data: {
          status: EmailCampaignStatus.FAILED,
          finishedAt: new Date(),
          lockedAt: null,
          lastError: error instanceof Error ? error.message : "Worker fatal error.",
        },
      });
      throw error;
    }
  }

  private async processCampaign(campaign: CampaignWithSender) {
    const batchSize = this.config.get("EMAIL_WORKER_BATCH_SIZE", { infer: true });
    const maxAttempts = this.config.get("EMAIL_WORKER_MAX_ATTEMPTS", { infer: true });
    const recipients = await this.prisma.emailCampaignRecipient.findMany({
      where: {
        campaignId: campaign.id,
        status: EmailRecipientStatus.QUEUED,
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    let sent = 0;
    let failed = 0;
    let accountFailureCode: string | null = null;
    let accountFailureMessage: string | null = null;

    for (const recipient of recipients) {
      const attempt = recipient.attempts + 1;
      await this.prisma.emailCampaignRecipient.update({
        where: { id: recipient.id },
        data: { status: EmailRecipientStatus.SENDING, lockedAt: new Date(), attempts: attempt },
      });

      const variables = this.recipientVariables(recipient);
      const result = await this.sender.send({
        account: campaign.senderAccount,
        to: recipient.email,
        name: recipient.name,
        subject: this.renderTemplate(campaign.subject, variables, false),
        // Also sanitise at send time so rows saved before sanitisation existed stay safe.
        bodyHtml: this.renderTemplate(sanitizeEmailHtml(campaign.bodyHtml ?? ""), variables, true),
        bodyText:
          campaign.bodyText === null
            ? campaign.bodyText
            : this.renderTemplate(campaign.bodyText, variables, false),
        attempt,
      });

      await this.prisma.emailSendLog.create({
        data: {
          campaignId: campaign.id,
          recipientId: recipient.id,
          provider: PRISMA_TO_API_EMAIL_PROVIDER[campaign.senderAccount.provider],
          status: result.status,
          messageId: result.messageId,
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
          responseMeta: result.responseMeta,
        },
      });

      if (result.accountFailure) {
        // Sender account is broken (auth/connection/token/config). Revert this
        // recipient to QUEUED without burning a retry, then stop. The account is
        // flagged NEEDS_RECONNECT below so the campaign pauses until reconnected.
        await this.prisma.emailCampaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: EmailRecipientStatus.QUEUED,
            attempts: recipient.attempts,
            lockedAt: null,
            nextAttemptAt: null,
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
          },
        });
        accountFailureCode = result.errorCode ?? "ACCOUNT_SEND_FAILED";
        accountFailureMessage = result.errorMessage ?? "Akun pengirim email gagal mengirim.";
        break;
      }

      if (result.status === "sent") {
        sent += 1;
        await this.prisma.emailCampaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: EmailRecipientStatus.SENT,
            sentAt: new Date(),
            lockedAt: null,
            nextAttemptAt: null,
            errorCode: null,
            errorMessage: null,
          },
        });
      } else if (result.status === "temporary_failed" && attempt < maxAttempts) {
        await this.prisma.emailCampaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: EmailRecipientStatus.QUEUED,
            lockedAt: null,
            nextAttemptAt: new Date(Date.now() + 60_000),
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
          },
        });
      } else {
        failed += 1;
        await this.prisma.emailCampaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: EmailRecipientStatus.FAILED,
            failedAt: new Date(),
            lockedAt: null,
            nextAttemptAt: null,
            errorCode: result.errorCode ?? "SEND_FAILED",
            errorMessage: result.errorMessage ?? "Pengiriman gagal.",
          },
        });
      }
    }

    if (accountFailureMessage) {
      // Flag the sender account so the UI shows "Perlu Hubungkan Ulang" (not a
      // false "Terhubung") and so claimCampaign skips this campaign until the
      // account is reconnected — at which point it resumes automatically.
      await this.prisma.emailAccount.update({
        where: { id: campaign.senderAccountId },
        data: { status: EmailAccountStatus.NEEDS_RECONNECT, lastError: accountFailureMessage },
      });
      await this.prisma.emailCampaign.update({
        where: { id: campaign.id },
        data: {
          lastError: `Pengiriman dijeda: akun pengirim perlu dihubungkan ulang. ${accountFailureMessage}`,
        },
      });
      this.logger.warn(
        `Campaign ${campaign.id} dijeda: akun pengirim ${campaign.senderAccountId} perlu dihubungkan ulang (${accountFailureCode ?? "unknown"}).`,
      );
      return this.refreshCampaignAggregates(campaign.id, 0, sent, failed);
    }

    return this.refreshCampaignAggregates(campaign.id, recipients.length, sent, failed);
  }

  private async refreshCampaignAggregates(
    campaignId: number,
    processed: number,
    sentInBatch: number,
    failedInBatch: number,
  ) {
    const [queuedCount, sendingCount, sentCount, failedCount] = await this.prisma.$transaction([
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId, status: EmailRecipientStatus.QUEUED },
      }),
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId, status: EmailRecipientStatus.SENDING },
      }),
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId, status: EmailRecipientStatus.SENT },
      }),
      this.prisma.emailCampaignRecipient.count({
        where: { campaignId, status: EmailRecipientStatus.FAILED },
      }),
    ]);
    const remaining = queuedCount + sendingCount;
    const completed = remaining === 0;
    const campaign = await this.prisma.emailCampaign.update({
      where: { id: campaignId },
      data: {
        queuedCount,
        sentCount,
        failedCount,
        status: completed ? EmailCampaignStatus.COMPLETED : EmailCampaignStatus.SENDING,
        lockedAt: null,
        finishedAt: completed ? new Date() : null,
      },
    });

    return {
      claimed_campaign_id: campaignId,
      processed,
      sent: sentInBatch,
      failed: failedInBatch,
      remaining,
      status: PRISMA_TO_API_CAMPAIGN_STATUS[campaign.status],
    };
  }

  private async claimCampaign(): Promise<CampaignWithSender | null> {
    const pending = await this.prisma.emailCampaign.findFirst({
      // Only pick up campaigns whose sender account is actually connected, so a
      // broken account pauses delivery (and resumes once reconnected).
      where: {
        status: EmailCampaignStatus.PENDING,
        senderAccount: { status: EmailAccountStatus.CONNECTED },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });

    if (pending) {
      const claimed = await this.prisma.emailCampaign.updateMany({
        where: { id: pending.id, status: EmailCampaignStatus.PENDING },
        data: {
          status: EmailCampaignStatus.SENDING,
          lockedAt: new Date(),
          startedAt: new Date(),
        },
      });
      if (claimed.count === 0) {
        return null;
      }

      return this.findCampaign(pending.id);
    }

    const processing = await this.prisma.emailCampaign.findFirst({
      where: {
        status: EmailCampaignStatus.SENDING,
        lockedAt: null,
        senderAccount: { status: EmailAccountStatus.CONNECTED },
        recipients: {
          some: {
            status: EmailRecipientStatus.QUEUED,
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
          },
        },
      },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    if (!processing) {
      return null;
    }

    const claimed = await this.prisma.emailCampaign.updateMany({
      where: { id: processing.id, status: EmailCampaignStatus.SENDING, lockedAt: null },
      data: { lockedAt: new Date() },
    });
    if (claimed.count === 0) {
      return null;
    }

    return this.findCampaign(processing.id);
  }

  private async resolveInquiryRecipients(
    filter: InquiryRecipientFilterDto,
  ): Promise<NormalizedRecipient[]> {
    const analysis = await this.analyzeInquiryRecipients(filter);
    const recipients = analysis.eligibleRecipients;
    const maxRecipients = this.config.get("EMAIL_CAMPAIGN_RECIPIENT_MAX", { infer: true });

    if (recipients.length === 0) {
      throw this.unprocessable("Tidak ada Pesan Kontak dengan email valid yang cocok.");
    }
    if (recipients.length > maxRecipients) {
      throw this.unprocessable(
        `Email valid hasil filter berjumlah ${recipients.length}. Batas penerima adalah ${maxRecipients}. Persempit filter terlebih dahulu.`,
      );
    }

    return recipients;
  }

  private async analyzeInquiryRecipients(
    filter: InquiryRecipientFilterDto,
  ): Promise<InquiryRecipientAnalysis> {
    const candidates = await this.prisma.inquiry.findMany({
      where: this.inquiryRecipientWhere(filter),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 10_000,
      select: {
        id: true,
        name: true,
        email: true,
        company: true,
        status: true,
        createdAt: true,
      },
    });
    const seen = new Set<string>();
    let duplicateEmails = 0;
    let invalidEmails = 0;
    const validByEmail = new Map<string, InquiryRecipientCandidate>();

    for (const inquiry of candidates) {
      const email = inquiry.email.trim().toLowerCase();
      if (!this.isEmailLike(email)) {
        invalidEmails += 1;
        continue;
      }
      if (seen.has(email)) {
        duplicateEmails += 1;
        continue;
      }
      seen.add(email);
      validByEmail.set(email, { ...inquiry, email });
    }

    const sampleRecipients = Array.from(validByEmail.values()).slice(0, 5);

    return {
      totalInquiries: candidates.length,
      eligibleRecipients: Array.from(validByEmail.values()).map((item) => ({
        email: item.email,
        name: item.name,
      })),
      duplicateEmails,
      invalidEmails,
      sampleRecipients,
    };
  }

  private inquiryRecipientWhere(filter: InquiryRecipientFilterDto): Prisma.InquiryWhereInput {
    const createdAt = this.inquiryDateRange(filter);

    return {
      archivedAt: null,
      ...(filter.status
        ? { status: API_TO_PRISMA_INQUIRY_STATUS[filter.status] }
        : { status: { not: InquiryStatus.SPAM } }),
      ...(createdAt ? { createdAt } : {}),
      ...(filter.q
        ? {
            OR: [
              { name: { contains: filter.q } },
              { email: { contains: filter.q } },
              { phone: { contains: filter.q } },
              { company: { contains: filter.q } },
              { message: { contains: filter.q } },
            ],
          }
        : {}),
    };
  }

  private inquiryDateRange(filter: InquiryRecipientFilterDto): Prisma.DateTimeFilter | undefined {
    const range: Prisma.DateTimeFilter = {};
    let fromDate: Date | undefined;
    let toDate: Date | undefined;

    if (filter.date_from) {
      fromDate = this.jakartaDateBoundary(filter.date_from, "start");
      range.gte = fromDate;
    }
    if (filter.date_to) {
      toDate = this.jakartaDateBoundary(filter.date_to, "end");
      range.lte = toDate;
    }
    if (fromDate && toDate && fromDate > toDate) {
      throw this.unprocessable("Rentang tanggal Pesan Kontak tidak valid.");
    }

    return Object.keys(range).length > 0 ? range : undefined;
  }

  private jakartaDateBoundary(value: string, boundary: "start" | "end"): Date {
    const dateOnly = value.slice(0, 10);
    const time = boundary === "start" ? "00:00:00.000" : "23:59:59.999";

    return new Date(`${dateOnly}T${time}+07:00`);
  }

  private isEmailLike(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  private normalizeRecipients(recipients: NormalizedRecipient[]): NormalizedRecipient[] {
    const maxRecipients = this.config.get("EMAIL_CAMPAIGN_RECIPIENT_MAX", { infer: true });
    const seen = new Set<string>();
    const normalized = recipients.flatMap((recipient) => {
      const email = recipient.email.trim().toLowerCase();
      if (seen.has(email)) {
        return [];
      }
      seen.add(email);
      const name = recipient.name?.trim() || undefined;

      return [
        {
          email,
          name,
          marketingContactId: recipient.marketingContactId,
          variables: this.buildVariables(recipient.variables, { nama: name, email }),
        },
      ];
    });

    if (normalized.length > maxRecipients) {
      throw this.unprocessable(`Penerima maksimal ${maxRecipients} alamat email.`);
    }

    return normalized;
  }

  private buildVariables(
    raw: Record<string, unknown> | null | undefined,
    fallback: { nama?: string | null; email: string },
  ): Record<string, string> {
    const variables: Record<string, string> = {};

    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [rawKey, rawValue] of Object.entries(raw)) {
        if (Object.keys(variables).length >= MAX_VARIABLE_KEYS) {
          break;
        }
        const key = rawKey.trim().toLowerCase();
        if (!/^[a-z0-9_]+$/.test(key)) {
          continue;
        }
        const value = rawValue === null || rawValue === undefined ? "" : String(rawValue);
        variables[key] = value.slice(0, MAX_VARIABLE_VALUE_LENGTH);
      }
    }

    variables.email = fallback.email;
    if (variables.nama === undefined) {
      variables.nama = fallback.nama ?? "";
    }

    return variables;
  }

  private recipientVariables(recipient: EmailCampaignRecipient): Record<string, string> {
    const variables: Record<string, string> = {};
    const raw = recipient.variables;

    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        variables[key.toLowerCase()] = value === null || value === undefined ? "" : String(value);
      }
    }

    if (!variables.email) {
      variables.email = recipient.email;
    }
    if (variables.nama === undefined) {
      variables.nama = recipient.name ?? "";
    }

    return variables;
  }

  private renderTemplate(
    text: string,
    variables: Record<string, string>,
    escapeHtmlValue: boolean,
  ): string {
    return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
      const value = variables[key.toLowerCase()] ?? "";
      return escapeHtmlValue ? this.escapeHtml(value) : value;
    });
  }

  private resolveBodyHtml(bodyText?: string | null, bodyHtml?: string | null): string {
    const trimmedHtml = bodyHtml?.trim();
    const trimmedText = bodyText?.trim();

    if (trimmedHtml && this.hasMeaningfulHtml(trimmedHtml)) {
      // Strip scripts/event handlers/unsafe URLs before storing (QA IB-02).
      const safeHtml = sanitizeEmailHtml(trimmedHtml);
      if (this.hasMeaningfulHtml(safeHtml)) {
        return safeHtml;
      }
    }
    if (trimmedText) {
      return this.textToHtml(trimmedText);
    }

    throw this.unprocessable("Isi email wajib diisi.");
  }

  private textToHtml(value: string): string {
    return value
      .split(/\r?\n/)
      .map((line) => `<p>${this.escapeHtml(line) || "<br>"}</p>`)
      .join("");
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  private hasMeaningfulHtml(value: string): boolean {
    const plainText = value
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<br\s*\/?>/gi, "")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;|&#160;/gi, " ")
      .trim();

    return plainText.length > 0;
  }

  private async findConnectedAccount(id: number): Promise<EmailAccount> {
    const account = await this.prisma.emailAccount.findUnique({ where: { id } });
    if (!account || account.status !== EmailAccountStatus.CONNECTED) {
      throw this.unprocessable("Akun pengirim harus sudah terhubung.");
    }

    return account;
  }

  private async findCampaign(id: number): Promise<CampaignWithSender> {
    const campaign = await this.prisma.emailCampaign.findUnique({
      where: { id },
      include: { senderAccount: true },
    });
    if (!campaign) {
      throw new NotFoundException({
        code: "NOT_FOUND",
        message: "Email massal tidak ditemukan.",
      });
    }

    return campaign;
  }

  private async ensureCampaign(id: number): Promise<void> {
    await this.findCampaign(id);
  }

  private presentCampaign(campaign: CampaignWithSender) {
    return {
      id: campaign.id,
      title: campaign.name,
      subject: campaign.subject,
      body_text: campaign.bodyText,
      body_html: sanitizeOptionalEmailHtml(campaign.bodyHtml),
      status: PRISMA_TO_API_CAMPAIGN_STATUS[campaign.status],
      total_recipients: campaign.totalRecipients,
      queued_count: campaign.queuedCount,
      sent_count: campaign.sentCount,
      failed_count: campaign.failedCount,
      started_at: campaign.startedAt,
      finished_at: campaign.finishedAt,
      last_error: campaign.lastError,
      sender_account: {
        id: campaign.senderAccount.id,
        provider: PRISMA_TO_API_EMAIL_PROVIDER[campaign.senderAccount.provider],
        email_address: campaign.senderAccount.email,
        display_name: campaign.senderAccount.displayName,
        status: campaign.senderAccount.status.toLowerCase(),
      },
      created_at: campaign.createdAt,
      updated_at: campaign.updatedAt,
    };
  }

  private presentRecipient(recipient: EmailCampaignRecipient) {
    return {
      id: recipient.id,
      campaign_id: recipient.campaignId,
      email: recipient.email,
      name: recipient.name,
      status: PRISMA_TO_API_RECIPIENT_STATUS[recipient.status],
      attempts: recipient.attempts,
      next_attempt_at: recipient.nextAttemptAt,
      sent_at: recipient.sentAt,
      failed_at: recipient.failedAt,
      error_code: recipient.errorCode,
      error_message: recipient.errorMessage,
      created_at: recipient.createdAt,
      updated_at: recipient.updatedAt,
    };
  }

  private async recordMutation(
    actor: Actor,
    action: string,
    resourceId: number,
    metadata?: Prisma.InputJsonObject,
  ): Promise<void> {
    await this.audit.record({
      actorUserId: actor.id,
      action,
      resourceType: "email-campaigns",
      resourceId,
      metadata,
    });
  }

  private unprocessable(message: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: "UNPROCESSABLE_ENTITY",
      message,
    });
  }
}
