import type { EmailAccount } from "@/lib/api-models";
import { openPendingWindow, type PendingWindow } from "@/lib/pending-window";

/** Optional hints left blank are omitted: the API rejects "" as an invalid email (QA D5). */
export function googleOAuthRequest(form: { email_hint: string; display_name: string }) {
  const emailHint = form.email_hint.trim();
  const displayName = form.display_name.trim();

  return {
    ...(emailHint ? { email_hint: emailHint } : {}),
    ...(displayName ? { display_name: displayName } : {}),
  };
}

/**
 * Only Google accounts answer a reconnect with a consent URL, so only they reserve a tab
 * inside the click (QA D6); SMTP accounts are re-checked in place and never open one.
 */
export function consentWindowFor(account: Pick<EmailAccount, "provider">): PendingWindow {
  if (account.provider === "google") {
    return openPendingWindow();
  }

  return { go: (url) => window.location.assign(url), cancel: () => undefined };
}
