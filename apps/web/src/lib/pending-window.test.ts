import { afterEach, describe, expect, it, vi } from "vitest";
import { openPendingWindow } from "./pending-window";

type FakePopup = {
  opener: unknown;
  closed: boolean;
  location: { href: string };
  close: () => void;
};

function stubWindow(popup: FakePopup | null) {
  const assign = vi.fn();
  const open = vi.fn(() => popup);
  vi.stubGlobal("window", { open, location: { assign } });
  return { assign, open };
}

function fakePopup(): FakePopup {
  const popup: FakePopup = {
    opener: {},
    closed: false,
    location: { href: "about:blank" },
    close: () => {
      popup.closed = true;
    },
  };
  return popup;
}

describe("openPendingWindow (QA D6)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reserves the tab synchronously and points it at the URL later", () => {
    const popup = fakePopup();
    const { open, assign } = stubWindow(popup);

    const pending = openPendingWindow();
    expect(open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(popup.opener).toBeNull();

    pending.go("https://wa.me/6285158700895");
    expect(popup.location.href).toBe("https://wa.me/6285158700895");
    expect(assign).not.toHaveBeenCalled();
  });

  it("falls back to navigating the current tab when the popup was blocked", () => {
    const { assign } = stubWindow(null);

    openPendingWindow().go("https://wa.me/6285158700895");
    expect(assign).toHaveBeenCalledWith("https://wa.me/6285158700895");
  });

  it("closes the reserved tab when the request failed", () => {
    const popup = fakePopup();
    stubWindow(popup);

    openPendingWindow().cancel();
    expect(popup.closed).toBe(true);
  });
});
