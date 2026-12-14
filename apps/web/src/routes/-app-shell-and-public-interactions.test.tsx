// @vitest-environment jsdom
import type { ReactElement, ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

(
  globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  }
).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  createRouter: vi.fn((config) => ({ config, kind: "router" })),
  invalidate: vi.fn(),
  leadCreate: vi.fn(),
  reset: vi.fn(),
  toastError: vi.fn(),
  windowOpen: vi.fn(),
}));

vi.mock("@tanstack/react-router", async () => {
  const React = await import("react");

  return {
    createFileRoute: (path: string) => (options: { component: () => ReactElement }) => ({
      options,
      path,
      // The public layout reads server-loaded site settings; undefined -> built-in fallback.
      useLoaderData: () => undefined,
    }),
    createRootRoute: (options: Record<string, unknown>) => ({ options }),
    createRouter: state.createRouter,
    HeadContent: () => React.createElement("title", null, "Head"),
    Link: ({ children, to, ...props }: { children: ReactNode; to: string }) =>
      React.createElement("a", { href: to, ...props }, children),
    Outlet: () => React.createElement("section", null, "Outlet Content"),
    Scripts: () => React.createElement("script", { "data-testid": "scripts" }),
    useRouter: () => ({ invalidate: state.invalidate }),
  };
});

vi.mock("../routeTree.gen", () => ({
  routeTree: { id: "root-tree" },
}));

vi.mock("@/components/ui/sonner", async () => {
  const React = await import("react");

  return {
    Toaster: (props: Record<string, unknown>) =>
      React.createElement("div", { "data-position": props.position }, "Toaster"),
  };
});

vi.mock("sonner", () => ({
  toast: {
    error: state.toastError,
  },
}));

vi.mock("@/hooks/use-api-query", () => ({
  getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  useApiQuery: (
    _key: readonly unknown[],
    _load: () => unknown,
    options?: { initialData?: unknown },
  ) => ({
    data: options?.initialData,
    error: null,
    loading: false,
    reload: vi.fn(),
  }),
}));

vi.mock("@/lib/api-services", () => ({
  publicContentApi: {
    siteSettings: vi.fn(),
  },
  publicLeadApi: {
    createWhatsAppLead: state.leadCreate,
  },
}));

function render(element: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(element);
  });

  return {
    container,
    root,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

async function click(element: Element | null) {
  if (!element) {
    throw new Error("Element not found");
  }

  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function change(element: Element | null, value: string) {
  if (!(element instanceof HTMLInputElement)) {
    throw new Error("Input not found");
  }

  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);

  await act(async () => {
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

async function submit(form: Element | null) {
  if (!form) {
    throw new Error("Form not found");
  }

  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

type MockRoute = {
  options: {
    component: () => ReactElement;
    head?: () => {
      links?: unknown[];
      meta?: unknown[];
      scripts?: unknown[];
    };
    notFoundComponent?: () => ReactElement;
    shellComponent?: (props: { children: ReactNode }) => ReactElement;
  };
};

let mounted: { unmount: () => void; root: Root; container: HTMLElement } | undefined;

beforeEach(() => {
  for (const value of Object.values(state)) {
    if (typeof value === "function" && "mockReset" in value) {
      value.mockReset();
    }
  }
  state.createRouter.mockImplementation((config) => ({ config, kind: "router" }));
  state.windowOpen.mockReturnValue(null);
  window.open = state.windowOpen;
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  document.body.innerHTML = "";
});

describe("app shell and public interactions", () => {
  it("configures router and renders root route shell states", async () => {
    const [{ getRouter }, rootModule, publicModule] = await Promise.all([
      import("@/router"),
      import("./__root"),
      import("./_public"),
    ]);

    const router = getRouter();
    expect(state.createRouter).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {},
        defaultErrorComponent: expect.any(Function),
        defaultPreloadStaleTime: 0,
        routeTree: { id: "root-tree" },
        scrollRestoration: true,
      }),
    );
    expect(router).toEqual(expect.objectContaining({ kind: "router" }));

    const root = rootModule.Route as MockRoute;
    const head = root.options.head?.();
    expect(head?.meta?.length).toBeGreaterThan(3);
    expect(head?.links?.length).toBeGreaterThan(2);
    expect(head?.scripts?.length).toBeGreaterThan(1);

    mounted = render(root.options.shellComponent?.({ children: <main>Konten</main> }) ?? <></>);
    expect(mounted.container.textContent).toContain("Konten");
    mounted.unmount();

    mounted = render(root.options.component());
    expect(mounted.container.textContent).toContain("Outlet Content");
    expect(mounted.container.textContent).toContain("Toaster");
    mounted.unmount();

    mounted = render(root.options.notFoundComponent?.() ?? <></>);
    expect(mounted.container.textContent).toContain("404");
    expect(mounted.container.textContent).toContain("Kembali ke beranda");
    mounted.unmount();

    const publicRoute = publicModule.Route as MockRoute;
    mounted = render(<publicRoute.options.component />);
    expect(mounted.container.textContent).toContain("Outlet Content");
    expect(mounted.container.textContent).toContain("Indobraga");
  });

  it("renders default error component and retries through router invalidation", async () => {
    const { DefaultErrorComponent } = await import("@/components/DefaultErrorComponent");

    mounted = render(<DefaultErrorComponent error={new Error("Boom")} reset={state.reset} />);
    expect(mounted.container.textContent).toContain("Terjadi kesalahan");
    expect(mounted.container.textContent).toContain("Boom");

    await click(mounted.container.querySelector("button"));
    expect(state.invalidate).toHaveBeenCalled();
    expect(state.reset).toHaveBeenCalled();
  });

  it("validates the number inline, saves the lead, and never opens WhatsApp when saving fails", async () => {
    const { WhatsAppFAB } = await import("@/components/public/WhatsAppFAB");

    // 1) Invalid phone: error next to the field, nothing sent, WhatsApp stays closed (QA IB-05).
    mounted = render(<WhatsAppFAB />);
    await click(mounted.container.querySelector('button[aria-label="Hubungi via WhatsApp"]'));
    await change(mounted.container.querySelector('input[placeholder="Nama Anda"]'), "Dimas");
    await change(mounted.container.querySelector('input[placeholder="08xxxxxxxxxx"]'), "0812");
    await submit(mounted.container.querySelector("form"));

    expect(state.leadCreate).not.toHaveBeenCalled();
    expect(state.windowOpen).not.toHaveBeenCalled();
    expect(mounted.container.textContent).toContain("Nomor telepon belum valid");
    expect(
      mounted.container.querySelector('input[placeholder="08xxxxxxxxxx"]')?.getAttribute("aria-invalid"),
    ).toBe("true");
    mounted.unmount();

    // 2) Valid input: a tab is reserved inside the submit gesture (QA D6) and only gets the
    //    server's WhatsApp URL once the lead is saved.
    const chatTab = {
      opener: {} as unknown,
      closed: false,
      location: { href: "about:blank" },
      close() {
        this.closed = true;
      },
    };
    state.windowOpen.mockReturnValue(chatTab);
    state.leadCreate.mockResolvedValueOnce({ whatsapp_url: "https://wa.me/success" });
    mounted = render(<WhatsAppFAB />);
    await click(mounted.container.querySelector('button[aria-label="Hubungi via WhatsApp"]'));
    await change(mounted.container.querySelector('input[placeholder="Nama Anda"]'), "Dimas");
    await change(mounted.container.querySelector('input[placeholder="08xxxxxxxxxx"]'), "08123456789");
    await submit(mounted.container.querySelector("form"));

    expect(state.leadCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Dimas", phone: "08123456789" }),
    );
    expect(state.windowOpen).toHaveBeenCalledWith("about:blank", "_blank");
    expect(chatTab.opener).toBeNull();
    expect(chatTab.location.href).toBe("https://wa.me/success");
    expect(mounted.container.textContent).not.toContain("Chat via WhatsApp");
    mounted.unmount();

    // 3) API failure: do NOT open WhatsApp (the lead would be lost): the reserved tab is
    //    closed without ever loading WhatsApp, and the error is shown instead.
    state.windowOpen.mockClear();
    chatTab.closed = false;
    chatTab.location.href = "about:blank";
    state.leadCreate.mockRejectedValueOnce(new Error("API mati"));
    mounted = render(<WhatsAppFAB />);
    await click(mounted.container.querySelector('button[aria-label="Hubungi via WhatsApp"]'));
    await change(mounted.container.querySelector('input[placeholder="Nama Anda"]'), "Ayu");
    await change(mounted.container.querySelector('input[placeholder="08xxxxxxxxxx"]'), "08999123456");
    await submit(mounted.container.querySelector("form"));

    expect(chatTab.location.href).toBe("about:blank");
    expect(chatTab.closed).toBe(true);
    expect(state.toastError).toHaveBeenCalledWith("Data belum terkirim", {
      description: "API mati",
    });
    expect(mounted.container.textContent).toContain("Chat via WhatsApp");
    expect(mounted.container.textContent).toContain("API mati");
  });

});
