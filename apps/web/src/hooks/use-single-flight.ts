import { useCallback, useRef, useState } from "react";

/**
 * Runs one async task at a time. A second call while the first is still running is
 * ignored — checked through a ref, because a double click can land before React has
 * re-rendered the `pending` flag that disables the button (QA BULK-4).
 */
export function useSingleFlight() {
  const runningRef = useRef(false);
  const [pending, setPending] = useState(false);

  const run = useCallback(async (task: () => Promise<void>) => {
    if (runningRef.current) {
      return;
    }
    runningRef.current = true;
    setPending(true);
    try {
      await task();
    } finally {
      runningRef.current = false;
      setPending(false);
    }
  }, []);

  return { pending, run };
}
