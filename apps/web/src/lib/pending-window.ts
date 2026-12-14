/**
 * Opening a tab only after an `await` happens outside the click's user gesture, so Safari/iOS
 * and other popup blockers silently drop it (QA D6). Open an empty tab synchronously inside
 * the click instead, then point it at the URL once the API has answered.
 */
export type PendingWindow = {
  /** Sends the reserved tab to `url`; navigates this tab when the browser blocked the popup. */
  go: (url: string) => void;
  /** Closes the reserved tab, e.g. when the API call failed. */
  cancel: () => void;
};

export function openPendingWindow(): PendingWindow {
  const popup = window.open("about:blank", "_blank");
  if (popup) {
    // Same protection as `noopener`: the opened page cannot script this admin/public tab.
    popup.opener = null;
  }

  return {
    go: (url) => {
      if (popup && !popup.closed) {
        popup.location.href = url;
        return;
      }
      window.location.assign(url);
    },
    cancel: () => {
      popup?.close();
    },
  };
}
