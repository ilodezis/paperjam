import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, UserPlus } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ApiError, api, type Invitation, type IssuedInvitation } from "../api";
import { useConfirm } from "./controls/ConfirmDialog";
import { toast } from "./controls/toast";
import "./invitations.css";

const key = ["invitations"];

interface Props {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onError: (code: string | null) => void;
}

export function Invitations({ open, onOpen, onClose, onError }: Props) {
  const { t, i18n } = useTranslation();
  const client = useQueryClient();
  const { confirm, dialogElement } = useConfirm();
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<IssuedInvitation | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const { data, isError } = useQuery({
    queryKey: key,
    queryFn: async () => {
      const next = await api.invitations();
      const previous = client.getQueryData<Invitation[]>(key);
      if (previous?.some((entry) => !next.some((item) => item.id === entry.id))) {
        void client.invalidateQueries({ queryKey: ["users"] });
        void client.invalidateQueries({ queryKey: ["stats"] });
      }
      return next;
    },
    refetchInterval: (query) => query.state.data?.length ? 10000 : false,
  });

  const link = issued && data?.some((row) => row.id === issued.invitation.id)
    ? `${issued.public_url || location.origin}/#invite=${issued.token}` : null;

  function close() {
    setIssued(null);
    onClose();
    requestAnimationFrame(() => opener.current?.focus());
  }

  async function change(action: "new" | "renew" | "revoke", id = "", admin = false) {
    if (busy) return;
    if (action !== "new" && !(await confirm({
      title: t(action === "renew" ? "invite.renewTitle" : "invite.revokeTitle"),
      description: t("invite.invalidates"),
      confirmLabel: t(action === "renew" ? "invite.renew" : "invite.revoke"),
      destructive: true,
    }))) return;
    setBusy(true);
    onError(null);
    try {
      await client.cancelQueries({ queryKey: key });
      const result = action === "revoke" ? await api.revokeInvitation(id)
        : action === "renew" ? await api.renewInvitation(id) : await api.invite(admin);
      client.setQueryData<Invitation[]>(key, (rows = []) => {
        const rest = rows.filter((row) => row.id !== id);
        return result ? [result.invitation, ...rest] : rest;
      });
      if (result) {
        setIssued(result);
        onOpen();
      } else if (issued?.invitation.id === id) close();
    } catch (cause) {
      onError(cause instanceof ApiError ? cause.code : "network");
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: key });
    }
  }

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      toast(t("settings.calendarCopiedToast"), { icon: "check" });
    } catch {
      input.current?.select();
      onError("clipboard");
    }
  }

  const date = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" });
  return <>
    <div className="settings-section-heading">
      <div><h2 id="settings-users" className="settings-pane-title">{t("settings.users")}</h2><p>{t("settings.navHint.users")}</p></div>
      {!open && <button ref={opener} type="button" className="button button--secondary" onClick={() => { setIssued(null); onOpen(); }}>
        <UserPlus aria-hidden="true" />{t("invite.open")}
      </button>}
    </div>
    {open && !issued && <form id="settings-user-form" className="settings-create-form" onSubmit={(event) => {
      event.preventDefault();
      void change("new", "", new FormData(event.currentTarget).has("admin"));
    }}>
      <p className="invite-hint">{t("invite.hint")}</p>
      <div className="settings-form-footer">
        <label className="required-control"><input autoFocus type="checkbox" name="admin" disabled={busy} /><span>{t("settings.makeAdmin")}</span></label>
        <div className="settings-form-actions">
          <button type="button" className="button button--secondary" disabled={busy} onClick={close}>{t("common.cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy}><Link2 aria-hidden="true" />{t("invite.create")}</button>
        </div>
      </div>
    </form>}
    {open && issued && <div className="invite-result" key={issued.invitation.id}>
      {link && <QRCodeSVG value={link} size={184} marginSize={4} title={t("invite.qr")} />}
      <div>
        {link ? <>
          <strong>{t(issued.invitation.is_admin ? "invite.adminLink" : "invite.memberLink")} · {issued.invitation.id.slice(-6)}</strong>
          <p className="invite-hint">{t("invite.once")}</p>
          <div className="field-label"><input className="invite-url" ref={input} aria-label={t("invite.link")} readOnly value={link} onFocus={(e) => e.target.select()} /></div>
        </> : <p role="status">{t("invite.closed")}</p>}
        <div className="settings-form-actions">
          {link && <button type="button" className="button button--primary" autoFocus onClick={() => void copy()}><Copy aria-hidden="true" />{t("settings.calendarCopy")}</button>}
          <button type="button" className="button button--secondary" onClick={close}>{t("invite.done")}</button>
        </div>
      </div>
    </div>}
    {isError && <p role="alert">{t("errors.network")}</p>}
    {data?.length ? <div className="settings-inline-panel">
      <h3 className="invite-heading">{t("invite.pending")}</h3>
      <ul className="settings-records">
        {data.map((row) => <li key={row.id}>
          <div>
            <strong>{t(row.is_admin ? "settings.administrator" : "settings.member")} · {row.id.slice(-6)}</strong>
            <span>{t("invite.expires", { date: date.format(new Date(row.expires_at)) })}</span>
          </div>
          <div className="settings-record-actions">
            <button type="button" className="quiet-button" disabled={busy} onClick={() => void change("renew", row.id)}>{t("invite.renew")}</button>
            <button type="button" className="quiet-button settings-action-danger" disabled={busy} onClick={() => void change("revoke", row.id)}>{t("invite.revoke")}</button>
          </div>
        </li>)}
      </ul>
    </div> : null}
    {dialogElement}
  </>;
}
