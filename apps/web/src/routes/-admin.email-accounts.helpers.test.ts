import { afterEach, describe, expect, it, vi } from "vitest";
import { consentWindowFor, googleOAuthRequest } from "./-admin.email-accounts.helpers";

describe("admin email accounts helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits blank optional Google hints instead of sending empty strings (QA D5)", () => {
    expect(googleOAuthRequest({ email_hint: "  ", display_name: "" })).toEqual({});
    expect(
      googleOAuthRequest({ email_hint: " admin@indobraga.com ", display_name: " Marketing " }),
    ).toEqual({ email_hint: "admin@indobraga.com", display_name: "Marketing" });
  });

  it("reserves a consent tab only for Google accounts (QA D6)", () => {
    const popup = { opener: {}, closed: false, location: { href: "" }, close: vi.fn() };
    const open = vi.fn(() => popup);
    const assign = vi.fn();
    vi.stubGlobal("window", { open, location: { assign } });

    consentWindowFor({ provider: "google" }).go("https://accounts.google.com/consent");
    expect(open).toHaveBeenCalledTimes(1);
    expect(popup.location.href).toBe("https://accounts.google.com/consent");

    const smtp = consentWindowFor({ provider: "smtp" });
    expect(open).toHaveBeenCalledTimes(1);
    smtp.cancel();
    smtp.go("https://example.test/consent");
    expect(assign).toHaveBeenCalledWith("https://example.test/consent");
  });
});
