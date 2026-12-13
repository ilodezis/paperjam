import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Nothing to do once signed in.
const noop = () => undefined;
import { createI18n } from "../i18n";
import { handlers } from "../mocks/handlers";
import { api } from "../api";
import { InvitationPage } from "./InvitationPage";
import { AuthPage } from "./AuthPage";
import { SetupPage } from "./SetupPage";

const server = setupServer(...handlers);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => server.listen());
afterEach(async () => {
  server.resetHandlers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});
afterAll(() => server.close());

async function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<I18nextProvider i18n={createI18n("en")}>{node}</I18nextProvider>);
  });
}

async function type(element: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
  await act(async () => { element.dispatchEvent(new Event("input", { bubbles: true })); });
}

async function eventually(assertion: () => void, timeout = 1500) {
  const started = Date.now();
  for (;;) {
    try {
      await act(async () => { assertion(); });
      return;
    } catch (error) {
      if (Date.now() - started > timeout) throw error;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
  }
}

async function fill(code: string) {
  await type(container!.querySelector<HTMLInputElement>("input[name=code]")!, code);
  await type(container!.querySelector<HTMLInputElement>("input[name=username]")!, "alice");
  await type(container!.querySelector<HTMLInputElement>("input[name=password]")!, "correct horse battery");
  await act(async () => { container!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

describe("SetupPage", () => {
  it("creates the administrator with the setup code", async () => {
    const onUser = vi.fn();
    await render(<SetupPage onUser={onUser} />);
    await fill("aaaa-bbbb-cccc");
    await eventually(() => expect(onUser).toHaveBeenCalledWith(expect.objectContaining({ username: "alice" })));
  });

  it("explains a wrong code and stays on the page", async () => {
    const onUser = vi.fn();
    await render(<SetupPage onUser={onUser} />);
    await fill("0000-0000-0000");
    await eventually(() => expect(container!.querySelector("[role=alert]")?.textContent).toBe("That is not the setup code from the server log."));
    expect(onUser).not.toHaveBeenCalled();
  });
});

describe("InvitationPage", () => {
  async function join(create?: ReturnType<typeof vi.fn>) {
    server.use(http.get("/api/v1/auth/session", () => new HttpResponse(null, { status: 401 })));
    if (create) {
      vi.stubGlobal("PublicKeyCredential", class {});
      vi.stubGlobal("navigator", { credentials: { get: vi.fn(), create } });
    } else {
      vi.stubGlobal("PublicKeyCredential", undefined);
    }
    const onUser = vi.fn();
    const { token } = await api.invite(true);
    await render(<InvitationPage token={token} onUser={onUser} />);
    await eventually(() => expect(container!.querySelector("input[name=username]")).not.toBeNull());
    expect(container!.textContent).toContain("administrator");
    expect(container!.querySelector("input[name=code]")).toBeNull();
    await type(container!.querySelector<HTMLInputElement>("input[name=username]")!, "newmember");
    await type(container!.querySelector<HTMLInputElement>("input[name=display_name]")!, "New Member");
    await type(container!.querySelector<HTMLInputElement>("input[name=password]")!, "correct horse battery");
    await act(async () => { container!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    return onUser;
  }

  const enroll = () => container!.querySelector<HTMLButtonElement>("button.auth-submit");

  it("joins with self-chosen credentials and skips passkeys on unsupported browsers", async () => {
    const onUser = await join();
    await eventually(() => expect(onUser).toHaveBeenCalledWith(expect.objectContaining({
      username: "newmember", display_name: "New Member", is_admin: true,
    })));
  });

  it("enrolls with the new session on a separate tap without asking for another password", async () => {
    const create = vi.fn().mockResolvedValue({ toJSON: () => ({ id: "new-key" }) });
    const register = vi.spyOn(api, "addPasskey");
    const onUser = await join(create);
    await eventually(() => expect(enroll()?.textContent).toContain("Set up a passkey"));
    await eventually(() => expect(enroll()?.disabled).toBe(false));
    expect(create).not.toHaveBeenCalled();
    expect(container!.querySelector("input[type=password]")).toBeNull();
    await act(async () => { enroll()!.click(); });
    await eventually(() => expect(onUser).toHaveBeenCalledOnce());
    expect(register).toHaveBeenCalledWith(expect.any(String), "Passkey", { id: "new-key" });
  });

  it("allows retry or skip when the device prompt is cancelled", async () => {
    const create = vi.fn().mockRejectedValue(new DOMException("Cancelled", "NotAllowedError"));
    const onUser = await join(create);
    await eventually(() => expect(enroll()?.textContent).toContain("Set up a passkey"));
    await eventually(() => expect(enroll()?.disabled).toBe(false));
    await act(async () => { enroll()!.click(); });
    await eventually(() => expect(container!.textContent).toContain("Setup cancelled"));
    await eventually(() => expect(enroll()?.disabled).toBe(false));
    expect(onUser).not.toHaveBeenCalled();
    await act(async () => { container!.querySelector<HTMLButtonElement>(".auth-passkey")!.click(); });
    expect(onUser).toHaveBeenCalledOnce();
  });

  it("does not silently replace an existing account", async () => {
    const { token } = await api.invite(false);
    const onUser = vi.fn();
    await render(<InvitationPage token={token} onUser={onUser} />);
    await eventually(() => expect(container!.textContent).toContain("Sign out and continue"));
    expect(container!.querySelector("form")).toBeNull();
    expect(onUser).not.toHaveBeenCalled();
    expect(await api.previewInvitation(token)).toMatchObject({ is_admin: false });
  });

  it("keeps an invalid invitation out of the account form", async () => {
    await render(<InvitationPage token="gone" onUser={noop} />);
    await eventually(() => expect(container!.textContent).toContain("expired"));
    expect(container!.querySelector("form")).toBeNull();
  });
});

describe("AuthPage", () => {
  it("shows the sign-in when the instance is set up", async () => {
    await render(<AuthPage onUser={noop} />);
    await eventually(() => expect(container!.querySelector("input[name=username]")).not.toBeNull());
    expect(container!.querySelector("input[name=code]")).toBeNull();
  });

  it("shows the setup while there is no user", async () => {
    server.use(http.get("/api/v1/setup", () => HttpResponse.json({ needed: true })));
    await render(<AuthPage onUser={noop} />);
    await eventually(() => expect(container!.querySelector("input[name=code]")).not.toBeNull());
  });
});
