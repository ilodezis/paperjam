import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import { api } from "../api";
import { createI18n } from "../i18n";
import { documentViews } from "../mocks/data";
import { handlers } from "../mocks/handlers";
import { ScreenHarness } from "../shell/testing";
import { SettingsPage } from "./SettingsPage";
import { TrashPage } from "./TrashPage";

const server = setupServer(...handlers);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => server.listen());
afterEach(async () => {
  server.resetHandlers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});
afterAll(() => server.close());

async function render(page: React.ReactNode, assertion: () => void | Promise<void>) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const i18n = createI18n("en");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}><ScreenHarness>{page}</ScreenHarness></I18nextProvider>
      </QueryClientProvider>
    );
  });
  await eventually(assertion);
}

function byLabel<T extends HTMLElement = HTMLElement>(label: string): T | null {
  return (Array.from(container?.querySelectorAll<HTMLElement>("[aria-label]") ?? [])
    .find((element) => element.getAttribute("aria-label") === label) as T | undefined) ?? null;
}

function button(name: string): HTMLButtonElement {
  const match = Array.from(container?.querySelectorAll("button") ?? []).find((element) => element.textContent?.trim() === name || element.getAttribute("aria-label") === name);
  if (!match) throw new Error(`Button not found: ${name}`);
  return match;
}

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

async function change(element: HTMLElement, value: string) {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
  await act(async () => { element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })); });
}

async function eventually(assertion: () => void | Promise<void>) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await act(async () => { await assertion(); });
      return;
    } catch (error) {
      lastError = error;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
  }
  throw lastError;
}

describe("TrashPage", () => {
  it("shows empty state with no empty trash button or notice when trash is empty", async () => {
    await render(<TrashPage />, () => expect(container?.textContent).toContain("Trash is empty"));
    expect(container?.querySelector(".trash-notice")).toBeNull();
    const emptyTrashBtn = Array.from(container?.querySelectorAll("header button") ?? []).find((b) => b.textContent?.includes("Empty trash"));
    expect(emptyTrashBtn).toBeUndefined();
  });

  it("lists only trashed documents and restores one with primary styling", async () => {
    await api.trashDocument("doc-receipt");
    await render(<TrashPage />, () => expect(byLabel("Restore Vacuum cleaner receipt")).not.toBeNull());
    expect(container?.textContent).not.toContain("Passport — Alex Example");

    const restoreBtn = byLabel("Restore Vacuum cleaner receipt");
    expect(restoreBtn?.classList.contains("button--secondary")).toBe(true);
    expect(restoreBtn?.classList.contains("button--primary")).toBe(false);
    const purgeBtn = byLabel("Permanently delete Vacuum cleaner receipt");
    expect(purgeBtn?.classList.contains("trash-purge")).toBe(true);

    expect(container?.querySelector(".trash-notice")).not.toBeNull();
    expect(button("Empty trash")).not.toBeNull();

    await click(restoreBtn!);
    await eventually(() => expect(byLabel("Restore Vacuum cleaner receipt")).toBeNull());
    expect((await api.document("doc-receipt")).trashed_at).toBeNull();
  });

  it("shows the thumbnail of a trashed document that has pages and none for one without", async () => {
    await api.trashDocument("doc-receipt");
    await api.trashDocument("doc-medical");
    server.use(http.get("/api/v1/documents/:id", ({ params }) => {
      const view = structuredClone(documentViews[String(params.id)]);
      if (params.id === "doc-medical") view.file.has_pages = false;
      return HttpResponse.json(view);
    }));
    try {
      await render(<TrashPage />, () => expect(byLabel("Restore Clinic visit summary")).not.toBeNull());
      const sources = Array.from(container?.querySelectorAll(".trash-document-mark img") ?? []).map((img) => img.getAttribute("src"));
      expect(sources).toEqual(["/api/v1/documents/doc-receipt/thumbnail.webp"]);
    } finally {
      await api.restoreDocument("doc-receipt");
      await api.restoreDocument("doc-medical");
    }
  });

  it("purges a document with confirmation that does not repeat title in description", async () => {
    await api.trashDocument("doc-medical");
    await render(<TrashPage />, () => expect(byLabel("Permanently delete Clinic visit summary")).not.toBeNull());

    await click(byLabel("Permanently delete Clinic visit summary")!);

    await eventually(() => expect(container?.querySelector(".confirm-dialog")).not.toBeNull());
    const titleEl = container?.querySelector("#confirm-dialog-title");
    const descEl = container?.querySelector("#confirm-dialog-desc");
    expect(titleEl?.textContent).toContain("Clinic visit summary");
    expect(descEl?.textContent).not.toContain("Clinic visit summary");
    expect(descEl?.textContent).toBe("The original file and all extracted data will be removed. This cannot be undone.");

    const confirmBtn = container?.querySelector(".confirm-actions .button--danger");
    expect(confirmBtn).not.toBeNull();
    await click(confirmBtn!);

    await eventually(() => expect(byLabel("Permanently delete Clinic visit summary")).toBeNull());
    await expect(api.document("doc-medical")).rejects.toMatchObject({ status: 404 });
  });

  it("empties the whole trash after a destructive confirmation", async () => {
    await api.trashDocument("doc-insurance");
    await render(<TrashPage />, () => expect(button("Empty trash").disabled).toBe(false));
    vi.spyOn(window, "confirm").mockReturnValue(true);

    await click(button("Empty trash"));
    await eventually(() => expect(container?.textContent).toContain("Trash is empty"));
    expect((await api.search({ query: "", includeTrashed: true })).hits.some((hit) => hit.id === "doc-insurance")).toBe(false);
  });
});

function tab(name: string): HTMLButtonElement {
  const match = Array.from(container?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []).find((element) => element.textContent?.trim() === name);
  if (!match) throw new Error(`Tab not found: ${name}`);
  return match;
}

function panel(name: string): HTMLElement {
  return container!.querySelector<HTMLElement>(`#settings-panel-${name}`)!;
}

async function key(element: Element, name: string) {
  await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
}

describe("SettingsPage", () => {
  const ADMIN_SECTIONS = ["Account", "Processing", "Document intake", "Document types", "Connections", "Users"];

  it("describes the page under its heading", async () => {
    await render(<SettingsPage />, () => expect(container?.querySelectorAll('[role="tab"]').length).toBe(6));
    expect(container!.querySelector(".management-header p")?.textContent).toBe("Your account, how documents are processed, and who and what can reach the archive.");
  });

  it("groups settings into sections by task, one visible at a time", async () => {
    await render(<SettingsPage />, () => expect(container?.querySelectorAll('[role="tab"]').length).toBe(6));
    expect(Array.from(container!.querySelectorAll('[role="tab"]')).map((element) => element.textContent)).toEqual(ADMIN_SECTIONS);
    expect(tab("Account").getAttribute("aria-selected")).toBe("true");
    expect(panel("account").hidden).toBe(false);
    expect(panel("processing").hidden).toBe(true);
    expect(panel("connections").hidden).toBe(true);
    // Personal preferences live apart from the statistics and the access lists.
    expect(panel("account").textContent).toContain("Color theme");
    expect(panel("account").textContent).toContain("Passkeys");
    expect(panel("account").textContent).not.toContain("LLM spend this month");
    expect(panel("account").textContent).not.toContain("Reading device");

    await click(tab("Connections"));
    expect(tab("Connections").getAttribute("aria-selected")).toBe("true");
    expect(panel("connections").hidden).toBe(false);
    expect(panel("account").hidden).toBe(true);
    expect(panel("connections").getAttribute("aria-labelledby")).toBe(tab("Connections").id);
    expect(tab("Connections").getAttribute("aria-controls")).toBe(panel("connections").id);
    // The section is remembered for the rest of the browser session.
    expect(window.sessionStorage.getItem("paperjam:settings-section")).toBe("connections");
  });

  it("opens on the section chosen last and falls back for someone who may not see it", async () => {
    window.sessionStorage.setItem("paperjam:settings-section", "users");
    server.use(http.get("/api/v1/users", () => HttpResponse.json({ code: "forbidden", message: "Administrators only" }, { status: 403 })));
    await render(<SettingsPage />, () => expect(tab("Account")).not.toBeNull());
    expect(Array.from(container!.querySelectorAll('[role="tab"]')).map((element) => element.textContent)).toEqual(["Account", "Processing", "Document types", "Connections"]);
    expect(tab("Account").getAttribute("aria-selected")).toBe("true");
    window.sessionStorage.clear();
  });

  it("moves between sections with the arrow, Home and End keys", async () => {
    await render(<SettingsPage />, () => expect(container?.querySelectorAll('[role="tab"]').length).toBe(6));
    // Only the selected tab is in the Tab order.
    expect(tab("Account").tabIndex).toBe(0);
    expect(tab("Processing").tabIndex).toBe(-1);

    tab("Account").focus();
    await key(tab("Account"), "ArrowDown");
    expect(tab("Processing").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Processing"));
    await key(tab("Processing"), "ArrowRight");
    expect(tab("Document intake").getAttribute("aria-selected")).toBe("true");
    await key(tab("Document intake"), "End");
    expect(tab("Users").getAttribute("aria-selected")).toBe("true");
    await key(tab("Users"), "ArrowDown");
    expect(tab("Account").getAttribute("aria-selected")).toBe("true");
    await key(tab("Account"), "ArrowUp");
    expect(tab("Users").getAttribute("aria-selected")).toBe("true");
    await key(tab("Users"), "Home");
    expect(tab("Account").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Account"));
  });

  it("shows archive statistics under processing", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Processing"));
    await eventually(() => expect(panel("processing").textContent).toContain("$0.04"));
    expect(panel("processing").textContent).toContain("Processing queue");
  });

  it("shows document types as a compact read-only list until customization is requested", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Receipt")).not.toBeNull());

    expect(panel("types").textContent).toContain("Document types");
    expect(panel("types").textContent).toContain("In use");
    expect(panel("types").textContent).toContain("All");
    expect(panel("types").textContent).toContain("2 fields");
    expect(byLabel("Field key 1")).toBeNull();
    expect(Array.from(panel("types").querySelectorAll("button")).some((element) => element.textContent === "Add field")).toBe(false);
  });

  it("opens schema editing as a separate view and hides technical details until expert mode", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Receipt")).not.toBeNull());
    await click(byLabel("Customize fields for Receipt")!);

    expect(container?.querySelector(".document-type-list")).toBeNull();
    expect(byLabel("Back to document types")).not.toBeNull();
    expect(byLabel("Field key 1")).toBeNull();
    expect(byLabel("Field kind 1")).toBeNull();
    expect(byLabel<HTMLButtonElement>("Save Receipt")?.disabled).toBe(true);

    await change(byLabel("English field label 1")!, "Seller");
    expect(panel("types").textContent).toContain("Unsaved changes");
    expect(byLabel<HTMLButtonElement>("Save Receipt")?.disabled).toBe(false);

    await click(byLabel("Expert mode")!);
    expect(byLabel("Field key 1")).not.toBeNull();
    expect(byLabel("Field kind 1")).not.toBeNull();
    await change(byLabel("Field key 1")!, "seller");
    await click(byLabel("Save Receipt")!);

    await eventually(async () => {
      const receipt = (await api.taxonomy()).types.find((type) => type.id === "type-receipt");
      expect(receipt?.fields[0]).toMatchObject({ key: "seller", labels: { en: "Seller", ru: "Продавец" } });
    });
    expect(byLabel<HTMLButtonElement>("Save Receipt")?.disabled).toBe(true);
  });

  it("adds a localized required field through the advanced schema editor", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Receipt")).not.toBeNull());
    await click(byLabel("Customize fields for Receipt")!);
    await click(button("Add field"));
    await click(byLabel("Expert mode")!);
    await change(byLabel("Field key 3")!, "warranty_until");
    await change(byLabel("English field label 3")!, "Warranty until");
    await change(byLabel("Russian field label 3")!, "Гарантия до");
    await click(byLabel("Field kind 3")!);
    await click(Array.from(container?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).find((node) => node.textContent === "Date")!);
    await click(byLabel("Field required 3")!);
    await click(byLabel("Save Receipt")!);

    await eventually(async () => {
      const value = await api.taxonomy();
      expect(value.types.find((type) => type.id === "type-receipt")?.fields[2]).toMatchObject({ key: "warranty_until", kind: "date", required: true, labels: { en: "Warranty until", ru: "Гарантия до" } });
    });
  });

  it("marks a text field as the issuer and saves the flag, but offers no issuer flag for other kinds", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Receipt")).not.toBeNull());
    await click(byLabel("Customize fields for Receipt")!);

    expect(byLabel("Field names the issuer 2")).toBeNull();
    expect(byLabel("Field names the issuer 1")).not.toBeNull();
    expect(byLabel<HTMLInputElement>("Field names the issuer 1")?.checked).toBe(false);
    await click(byLabel("Field names the issuer 1")!);
    expect(byLabel<HTMLInputElement>("Field names the issuer 1")?.checked).toBe(true);
    await click(byLabel("Save Receipt")!);

    await eventually(async () => {
      const receipt = (await api.taxonomy()).types.find((type) => type.id === "type-receipt");
      expect(receipt?.fields[0]).toMatchObject({ kind: "text", issuer: true });
      expect(receipt?.fields[1]).not.toHaveProperty("issuer", true);
    });
  });

  it("creates a custom type without showing field definitions and filters unused types", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Receipt")).not.toBeNull());
    await click(button("Add document type"));

    expect(container?.querySelector(".field-definition-list")).toBeNull();
    expect(byLabel("New document type key")).toBeNull();
    await change(byLabel("New document type English label")!, "Warranty card");
    await change(byLabel("New document type Russian label")!, "Гарантийный талон");
    await click(button("Create document type"));

    await eventually(() => expect(byLabel("Customize fields for Warranty card")).not.toBeNull());
    expect((await api.taxonomy()).types.find((type) => type.key === "warranty_card")).toMatchObject({ labels: { en: "Warranty card", ru: "Гарантийный талон" }, fields: [] });
    await click(byLabel("In use")!);
    expect(byLabel("Customize fields for Warranty card")).toBeNull();
    await click(byLabel("All")!);
    expect(byLabel("Customize fields for Warranty card")).not.toBeNull();
  });

  it("keeps schema edits dirty when saving fails", async () => {
    server.use(http.patch("/api/v1/types/type-receipt", () => HttpResponse.json({ code: "network", message: "Synthetic failure" }, { status: 500 })));
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Receipt")).not.toBeNull());
    await click(byLabel("Customize fields for Receipt")!);
    await change(byLabel("English field label 1")!, "Shop");
    await click(byLabel("Save Receipt")!);

    await eventually(() => expect(panel("types").querySelector('[role="alert"]')?.textContent).toContain("The server could not be reached"));
    expect(byLabel<HTMLInputElement>("English field label 1")?.value).toBe("Shop");
    expect(panel("types").textContent).toContain("Unsaved changes");
  });

  it("lets an administrator choose a format check on identifier fields and clears it when the kind changes", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Document types"));
    await eventually(() => expect(byLabel("Customize fields for Passport")).not.toBeNull());
    await click(byLabel("Customize fields for Passport")!);

    // Validator is visible directly on identifier fields without turning on expert mode.
    expect(byLabel("Field key 1")).toBeNull();
    const validatorTrigger = byLabel("Field format check 1")!;
    expect(validatorTrigger).not.toBeNull();
    expect(validatorTrigger.querySelector(".select-dropdown-value")?.textContent).toBe("None");

    await click(validatorTrigger);
    await click(Array.from(container?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).find((node) => node.textContent === "IBAN (bank account)")!);
    expect(byLabel<HTMLButtonElement>("Save Passport")?.disabled).toBe(false);
    await click(byLabel("Save Passport")!);

    await eventually(async () => {
      const passport = (await api.taxonomy()).types.find((type) => type.id === "type-passport");
      expect(passport?.fields[0]).toMatchObject({ key: "number", kind: "identifier", validator: "iban" });
    });

    // Changing the field kind away from identifier removes the validator control and clears it on save.
    await click(byLabel("Expert mode")!);
    await click(byLabel("Field kind 1")!);
    await click(Array.from(container?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).find((node) => node.textContent === "Text")!);
    expect(byLabel("Field format check 1")).toBeNull();
    await click(byLabel("Save Passport")!);

    await eventually(async () => {
      const passport = (await api.taxonomy()).types.find((type) => type.id === "type-passport");
      expect(passport?.fields[0]).toMatchObject({ key: "number", kind: "text", validator: null });
    });
  });

  it("issues a link and QR without credentials, then manages the joined user", async () => {
    await render(<SettingsPage />, () => expect(tab("Users")).not.toBeNull());
    await click(tab("Users"));
    await eventually(() => expect(panel("users").textContent).toContain("Demo user"));
    await click(button("Invite someone"));
    expect(panel("users").querySelector("input[type=password]")).toBeNull();
    await click(button("Create link"));
    await eventually(() => expect(byLabel("Invitation link")).not.toBeNull());
    const link = byLabel<HTMLInputElement>("Invitation link")!.value;
    expect(link).toContain("/#invite=");
    expect(panel("users").querySelector(".invite-result svg title")?.textContent).toContain("Scan");
    expect(await api.users()).toHaveLength(1);
    await click(button("Done"));
    expect(byLabel("Invitation link")).toBeNull();
    const token = link.split("#invite=")[1];
    await api.join({ token, username: "sam", display_name: "Sam Example", password: "correct horse", locale: "en" });
    await act(async () => { root?.unmount(); });
    container?.remove();
    window.sessionStorage.setItem("paperjam:settings-section", "users");
    await render(<SettingsPage />, () => expect(panel("users").textContent).toContain("Sam Example"));
    expect((await api.users()).find((user) => user.username === "sam")).toMatchObject({ locale: "en", is_admin: false });

    // Admin can disable, re-enable, reset password, and delete the created user, while self has no destructive buttons.
    expect(byLabel("Delete Demo user")).toBeNull();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(byLabel("Disable Sam Example")!);
    await eventually(() => expect(panel("users").textContent).toContain("Disabled"));

    await click(byLabel("Enable Sam Example")!);
    await eventually(() => expect(panel("users").textContent).not.toContain("Disabled"));

    await click(byLabel("Reset password for Sam Example")!);
    const resetInput = panel("users").querySelector<HTMLInputElement>("#reset-user-password")!;
    await change(resetInput, "another secret 9");
    await click(button("Save password")!);
    await eventually(() => expect(panel("users").querySelector("#settings-reset-password-form")).toBeNull());

    await click(byLabel("Delete Sam Example")!);
    await eventually(() => expect(panel("users").textContent).not.toContain("Sam Example"));
  });

  it("edits another user's display name and administrator privileges inline", async () => {
    const { token } = await api.invite(false);
    await api.join({ token, username: "pat", display_name: "Pat Sample", password: "correct horse", locale: "en" });
    await render(<SettingsPage />, () => expect(tab("Users")).not.toBeNull());
    await click(tab("Users"));
    await eventually(() => expect(panel("users").textContent).toContain("Demo user"));
    expect(byLabel("Edit Demo user")).toBeNull();



    await click(byLabel("Edit Pat Sample")!);
    const form = panel("users").querySelector("#settings-edit-user-form");
    expect(form).not.toBeNull();
    const nameInput = byLabel<HTMLInputElement>("Display name for Pat Sample")!;
    const adminBox = byLabel<HTMLInputElement>("Administrator access for Pat Sample")!;
    expect(nameInput.value).toBe("Pat Sample");
    expect(adminBox.checked).toBe(false);

    // Opening password reset closes the edit form, and re-opening edit closes password reset.
    await click(byLabel("Reset password for Pat Sample")!);
    expect(panel("users").querySelector("#settings-edit-user-form")).toBeNull();
    expect(panel("users").querySelector("#settings-reset-password-form")).not.toBeNull();
    await click(byLabel("Edit Pat Sample")!);
    expect(panel("users").querySelector("#settings-reset-password-form")).toBeNull();
    expect(panel("users").querySelector("#settings-edit-user-form")).not.toBeNull();

    await change(byLabel("Display name for Pat Sample")!, "Pat Admin");
    await click(byLabel("Administrator access for Pat Sample")!);
    await click(button("Save user"));

    await eventually(() => expect(panel("users").querySelector("#settings-edit-user-form")).toBeNull());
    expect(panel("users").textContent).toContain("Pat Admin");
    const updated = (await api.users()).find((user) => user.username === "pat");
    expect(updated).toMatchObject({ display_name: "Pat Admin", is_admin: true });

    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(byLabel("Delete Pat Admin")!);
    await eventually(() => expect(panel("users").textContent).not.toContain("Pat Admin"));
  });

  it("lets any signed-in user change their own password", async () => {
    server.use(http.get("/api/v1/users", () => HttpResponse.json({ code: "forbidden", message: "Administrators only" }, { status: 403 })));
    const changePassword = vi.spyOn(api, "changePassword");
    await render(<SettingsPage />, () => expect(tab("Account")).not.toBeNull());
    await eventually(() => expect(panel("account").textContent).toContain("Change password"));

    await click(button("Change password"));
    await change(byLabel("Current password")!, "old password 1");
    await change(byLabel("New password")!, "new password 2");
    await change(byLabel("Confirm new password")!, "mismatch 3");
    await click(button("Save password"));
    await eventually(() => expect(container?.textContent).toContain("The new passwords do not match."));
    expect(changePassword).not.toHaveBeenCalled();

    await change(byLabel("Confirm new password")!, "new password 2");
    await click(button("Save password"));
    await eventually(() => expect(changePassword).toHaveBeenCalledWith("old password 1", "new password 2"));
    expect(byLabel("Current password")).toBeNull();
  });

  it("renews and revokes pending invitations without changing the role", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    window.sessionStorage.setItem("paperjam:settings-section", "users");
    await render(<SettingsPage />, () => expect(button("Invite someone")).toBeDefined());
    await click(button("Invite someone"));
    await click(panel("users").querySelector("input[name=admin]")!);
    await click(button("Create link"));
    const value = () => byLabel<HTMLInputElement>("Invitation link")?.value;
    await eventually(() => expect(value()).toContain("#invite="));
    const first = value()!;
    await click(button("Replace link"));
    await eventually(() => expect(value()).not.toBe(first));
    expect((await api.invitations())[0].is_admin).toBe(true);
    await expect(api.previewInvitation(first.split("#invite=")[1])).rejects.toMatchObject({ code: "invalid_invitation" });
    await click(button("Revoke"));
    await eventually(() => expect(value()).toBeUndefined());
    expect(await api.invitations()).toHaveLength(0);
  });

  it("cancels the user form without creating anyone and returns focus to its button", async () => {
    await render(<SettingsPage />, () => expect(tab("Users")).not.toBeNull());
    await click(tab("Users"));
    await eventually(() => expect(panel("users").textContent).toContain("Demo user"));
    await click(button("Invite someone"));
    await click(Array.from(panel("users").querySelectorAll("#settings-user-form button")).find((element) => element.textContent === "Cancel")!);

    expect(await api.invitations()).toHaveLength(0);
    await eventually(() => expect(document.activeElement).toBe(button("Invite someone")));
  });

  it("reveals a new token once and revokes it", async () => {
    await render(<SettingsPage />, () => expect(tab("Connections")).not.toBeNull());
    await click(tab("Connections"));
    await eventually(() => expect(container?.textContent).toContain("Reading device"));
    expect(byLabel("New token name")).toBeNull();

    await click(button("New token"));
    await change(byLabel("New token name")!, "Laptop");
    await click(button("Create token"));

    await eventually(() => expect((byLabel<HTMLInputElement>("New token secret")?.value)).toMatch(/^pj_/));
    expect(container?.textContent).toContain("Copy it now");
    expect(byLabel("New token name")).toBeNull();

    // Switching sections does not lose a secret that is shown only once.
    await click(tab("Account"));
    await click(tab("Connections"));
    expect(byLabel<HTMLInputElement>("New token secret")?.value).toMatch(/^pj_/);

    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(byLabel("Revoke Laptop")!);
    await eventually(() => expect(container?.textContent).toContain("Revoked"));
    expect((await api.tokens()).find((token) => token.name === "Laptop")?.revoked_at).not.toBeNull();
  });

  it("shows the calendar link once, rotates it and revokes it", async () => {
    await render(<SettingsPage />, () => expect(tab("Connections")).not.toBeNull());
    await click(tab("Connections"));
    await eventually(() => expect(panel("connections").textContent).toContain("Calendar subscription"));
    expect(panel("connections").textContent).toContain("Google Calendar fetches the link from Google's servers");
    expect(byLabel("Calendar link")).toBeNull();

    await eventually(() => expect(button("Create link")).not.toBeNull());
    await click(button("Create link"));
    await eventually(() => expect(byLabel<HTMLInputElement>("Calendar link")?.value).toMatch(/\/calendar\/pjc_[0-9a-f]{32}\.ics$/));
    const first = byLabel<HTMLInputElement>("Calendar link")!.value;
    await eventually(() => expect(panel("connections").textContent).toContain("Link active"));

    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(button("New link"));
    await eventually(() => expect(byLabel<HTMLInputElement>("Calendar link")?.value).not.toBe(first));
    expect(byLabel<HTMLInputElement>("Calendar link")?.value).toMatch(/\/calendar\/pjc_/);

    await click(byLabel("Revoke calendar link")!);
    await eventually(() => expect(byLabel("Calendar link")).toBeNull());
    expect((await api.calendarFeed()).active).toBe(false);
    expect(button("Create link")).not.toBeNull();
  });

  it("keeps connected apps under connections and disconnects an app after confirmation", async () => {
    const disconnect = vi.spyOn(api, "disconnect");
    await render(<SettingsPage />, () => expect(tab("Connections")).not.toBeNull());
    await click(tab("Connections"));
    await eventually(() => expect(panel("connections").textContent).toContain("Assistant"));
    expect(panel("connections").textContent).toContain("Connected apps");
    await eventually(() => expect(panel("account").textContent).toContain("Demo phone"));

    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(byLabel("Disconnect Assistant")!);
    await eventually(() => expect(disconnect).toHaveBeenCalledWith("grant-assistant"));
    await eventually(() => expect(container?.textContent).toContain("Nothing is connected yet."));
  });

  it("shows no user list or intake to someone who is not an administrator", async () => {
    server.use(http.get("/api/v1/users", () => HttpResponse.json({ code: "forbidden", message: "Administrators only" }, { status: 403 })));
    await render(<SettingsPage />, () => expect(tab("Connections")).not.toBeNull());
    await click(tab("Connections"));
    await eventually(() => expect(panel("connections").textContent).toContain("Reading device"));
    expect(panel("connections").textContent).not.toContain("Add a user");
    expect(container!.querySelector("#settings-users")).toBeNull();
    expect(container!.querySelector("#settings-email-intake")).toBeNull();
    expect(panel("connections").textContent).toContain("API tokens");
    expect(panel("connections").textContent).toContain("Connected apps");
    expect(panel("account").textContent).toContain("Passkeys");
  });

  it("changes and remembers the interface language", async () => {
    const setLocale = vi.spyOn(api, "setLocale");
    await render(<SettingsPage />, () => expect(byLabel("Settings interface language")).not.toBeNull());
    await change(byLabel("Settings interface language")!, "ru");

    await eventually(() => expect(container?.textContent).toContain("Подключения"));
    expect(window.localStorage.getItem("paperjam:language")).toBe("ru");
    expect(document.documentElement.lang).toBe("ru");
    // The account keeps it too: summaries of new documents follow it.
    await eventually(() => expect(setLocale).toHaveBeenCalledWith("ru"));
  });

  it("shows spend against budget, OCR languages and the LLM under processing, and intake apart, for administrators", async () => {
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Processing"));
    await eventually(() => expect(panel("processing").textContent).toContain("$0.04 / $5.00"));
    expect(panel("processing").textContent).toContain("eng+rus+ron");
    expect(panel("processing").textContent).toContain("LLM enrichment");
    await click(tab("Document intake"));
    expect(panel("intake").textContent).toContain("Watched inbox folder");
    expect(panel("intake").textContent).toContain("Email intake");

    await click(tab("Connections"));
    await eventually(() => expect(panel("connections").textContent).toContain("Reminder lead time (days)"));
  });

  it("hides admin LLM, Inbox, and calendar lead editor for non-administrators while showing budget and paused hint", async () => {
    server.use(
      http.get("/api/v1/users", () => HttpResponse.json({ code: "forbidden", message: "Administrators only" }, { status: 403 })),
      http.get("/api/v1/settings", () => HttpResponse.json({ code: "admin_required", message: "Administrators only" }, { status: 403 })),
      http.get("/api/v1/settings/summary", () => HttpResponse.json({
        llm_enabled: false,
        llm_configured: true,
        llm_model: "anthropic/claude-haiku-5.5",
        llm_handwriting_enabled: false,
        llm_allowed_models: [],
        llm_monthly_budget_usd: "5.00",
        calendar_lead_days: 60,
        inbox_configured: false,
        inbox_paused: false,
      })),
    );
    await render(<SettingsPage />, () => expect(tab("Document types")).not.toBeNull());
    await click(tab("Processing"));
    await eventually(() => expect(panel("processing").textContent).toContain("$0.04 / $5.00"));
    expect(panel("processing").textContent).toContain("LLM enrichment is paused.");
    expect(panel("processing").querySelector("#settings-llm")).toBeNull();
    expect(container!.querySelector("#settings-inbox")).toBeNull();
    expect(Array.from(container!.querySelectorAll('[role="tab"]')).some((element) => element.textContent === "Document intake")).toBe(false);

    await click(tab("Connections"));
    await eventually(() => expect(panel("connections").textContent).toContain("Calendar subscription"));
    expect(panel("connections").textContent).toContain("60 days before each due date");
    expect(byLabel("Reminder lead time (days)")).toBeNull();
  });

  it("lazily mounts unvisited settings tabs so initial open does not fetch inactive sections", async () => {
    window.sessionStorage.clear();
    const paths: string[] = [];
    const listener = ({ request }: { request: Request }) => {
      paths.push(new URL(request.url).pathname);
    };
    server.events.on("request:start", listener);
    try {
      await render(<SettingsPage />, () => expect(container?.querySelectorAll('[role="tab"]').length).toBe(6));
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Account tab mounted; Processing, Intake, Types, and Connections have not fetched yet.
      expect(paths).not.toContain("/api/v1/stats");
      expect(paths).not.toContain("/api/v1/tokens");
      expect(paths).not.toContain("/api/v1/connections");
      expect(paths).not.toContain("/api/v1/calendar-feed");
      expect(paths).not.toContain("/api/v1/settings/email");
      expect(paths).not.toContain("/api/v1/taxonomy");

      await click(tab("Processing"));
      await eventually(() => expect(paths).toContain("/api/v1/stats"));
      expect(paths).not.toContain("/api/v1/tokens");
    } finally {
      server.events.removeListener("request:start", listener);
    }
  });

  it("scrolls the settings tab bar horizontally only and updates edge fade attributes dynamically", async () => {
    window.sessionStorage.clear();
    await render(<SettingsPage />, () => expect(container?.querySelectorAll('[role="tab"]').length).toBe(6));
    const tablist = container!.querySelector<HTMLElement>(".settings-tabs")!;
    const scrollTo = vi.fn();
    tablist.scrollTo = scrollTo;
    const usersTab = tab("Users");
    const scrollIntoView = vi.fn();
    usersTab.scrollIntoView = scrollIntoView;

    let scrollLeft = 0;
    Object.defineProperty(tablist, "clientWidth", { configurable: true, value: 300 });
    Object.defineProperty(tablist, "scrollWidth", { configurable: true, value: 600 });
    Object.defineProperty(tablist, "scrollLeft", { configurable: true, get: () => scrollLeft, set: (v: number) => { scrollLeft = v; } });
    tablist.getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 47, width: 300, height: 47, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    usersTab.getBoundingClientRect = () => ({ left: 500, right: 600, top: 0, bottom: 47, width: 100, height: 47, x: 500, y: 0, toJSON: () => ({}) }) as DOMRect;

    // At the start: right overflow only.
    await act(async () => { tablist.dispatchEvent(new Event("scroll")); });
    expect(tablist.hasAttribute("data-fade-left")).toBe(false);
    expect(tablist.hasAttribute("data-fade-right")).toBe(true);

    // Switching to Users scrolls tablist horizontally without calling vertical scrollIntoView.
    await click(usersTab);
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 300 }));

    // In the middle: both edges fade.
    scrollLeft = 150;
    await act(async () => { tablist.dispatchEvent(new Event("scroll")); });
    expect(tablist.hasAttribute("data-fade-left")).toBe(true);
    expect(tablist.hasAttribute("data-fade-right")).toBe(true);

    // At the end: left fade only, so the last tab is never faded out.
    scrollLeft = 300;
    await act(async () => { tablist.dispatchEvent(new Event("scroll")); });
    expect(tablist.hasAttribute("data-fade-left")).toBe(true);
    expect(tablist.hasAttribute("data-fade-right")).toBe(false);
  });
});
