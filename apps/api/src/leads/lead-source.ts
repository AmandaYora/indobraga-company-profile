/** Matches `Inquiry.source` / `WhatsAppLead.source` (`@db.VarChar(120)`). */
export const LEAD_SOURCE_MAX_LENGTH = 120;

const DEFAULT_LEAD_SOURCE = "website";

/**
 * Turns the request Referer into a short lead source. Same-origin browsers send the full
 * page URL, including ad tracking query strings (utm_*, fbclid), which overflowed the
 * column and failed the whole submission with a 500. Keep only origin + path, capped.
 */
export function leadSourceFromReferer(referer: string | undefined | null): string {
  const raw = referer?.trim();
  if (!raw) {
    return DEFAULT_LEAD_SOURCE;
  }

  let source = raw;
  try {
    const url = new URL(raw);
    source = `${url.origin}${url.pathname}`;
  } catch {
    // Not an absolute URL: store the raw value, still capped below.
  }

  return source.slice(0, LEAD_SOURCE_MAX_LENGTH);
}
