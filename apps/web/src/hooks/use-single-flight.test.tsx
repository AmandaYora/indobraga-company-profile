// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { useSingleFlight } from "./use-single-flight";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Flight = ReturnType<typeof useSingleFlight>;

function mountFlight() {
  const current: { flight?: Flight } = {};
  function Probe() {
    current.flight = useSingleFlight();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  return { current, unmount: () => act(() => root.unmount()) };
}

describe("useSingleFlight (QA BULK-4)", () => {
  it("ignores a second run while the first is in flight, then allows a new one", async () => {
    const { current, unmount } = mountFlight();
    let calls = 0;
    let finish: () => void = () => undefined;
    const task = () => {
      calls += 1;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    };

    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = current.flight!.run(task);
      // A double click lands before React re-renders `pending`.
      void current.flight!.run(task);
    });
    expect(calls).toBe(1);
    expect(current.flight!.pending).toBe(true);

    await act(async () => {
      finish();
      await first;
    });
    expect(current.flight!.pending).toBe(false);

    await act(async () => {
      const again = current.flight!.run(async () => {
        calls += 1;
      });
      await again;
    });
    expect(calls).toBe(2);
    unmount();
  });

  it("releases the lock when the task throws", async () => {
    const { current, unmount } = mountFlight();
    await act(async () => {
      await expect(
        current.flight!.run(async () => {
          throw new Error("gagal");
        }),
      ).rejects.toThrow("gagal");
    });
    expect(current.flight!.pending).toBe(false);
    unmount();
  });
});
