/** Max length of an email address the API stores (`@MaxLength(190)` on the DTOs). */
export const EMAIL_MAX_LENGTH = 190;

const EMAIL_LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const EMAIL_DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const EMAIL_TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;

/**
 * Stricter than "something@something.something" on purpose: every address accepted here
 * must also pass the backend's `@IsEmail()`, otherwise a single typo such as
 * `budi@gmail.c` or `budi@gmail,com.id` rejects the whole campaign draft, and the
 * site settings form reports the problem on the field instead of a server error.
 */
export function isValidEmail(value: string) {
  if (value.length > EMAIL_MAX_LENGTH) {
    return false;
  }
  const at = value.lastIndexOf("@");
  if (at <= 0) {
    return false;
  }
  const local = value.slice(0, at);
  const labels = value.slice(at + 1).split(".");

  return (
    local.length <= 64 &&
    EMAIL_LOCAL_PART.test(local) &&
    labels.length >= 2 &&
    labels.every((label) => EMAIL_DOMAIN_LABEL.test(label)) &&
    EMAIL_TLD.test(labels[labels.length - 1])
  );
}
