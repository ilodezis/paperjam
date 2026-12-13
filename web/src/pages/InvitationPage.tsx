import { useEffect, useState } from "react";
import { Files, Fingerprint } from "lucide-react";
import { useTranslation } from "react-i18next";

import { api, ApiError, type User } from "../api";
import { signOut } from "../app/session";
import { creationOptions, credentialJSON, failureName, passkeysSupported } from "../passkeys";
import { PaperStage } from "./LoginPage";
import { SetupPage } from "./SetupPage";

type Challenge = { ceremony: string; options: PublicKeyCredentialCreationOptions };

async function prepare() {
  const challenge = await api.passkeyChallenge();
  return { ceremony: challenge.ceremony, options: creationOptions(challenge.options) };
}

export function InvitationPage({ token, onUser }: { token: string; onUser: (user: User) => void }) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.previewInvitation>>>();
  const [error, setError] = useState("");
  const [user, setUser] = useState<User>();
  const [challenge, setChallenge] = useState<Challenge>();
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    async function checkLink() {
      try {
        const invitation = await api.previewInvitation(token);
        try {
          await api.session();
          if (active) setError("already_signed_in");
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 401)) throw cause;
          if (active) setPreview(invitation);
        }
      } catch (cause) {
        if (active) setError(cause instanceof ApiError ? cause.code : "network");
      }
    }
    void checkLink();
    return () => { active = false; };
  }, [token, attempt]);

  async function retry() {
    setBusy(true);
    try {
      if (error === "already_signed_in") await signOut();
      setError("");
      setAttempt((value) => value + 1);
    } catch {
      setError("network");
    } finally {
      setBusy(false);
    }
  }

  // Prepare before the tap. Safari needs credentials.create inside the gesture.
  async function created(account: User) {
    if (!preview?.passkeys_available || !passkeysSupported() || typeof navigator.credentials.create !== "function") return onUser(account);
    setUser(account);
    try {
      setChallenge(await prepare());
    } catch {
      // Enrollment is optional. Keep the completed account usable on network failure.
      setError("passkey_later");
    }
  }

  async function enroll(account: User) {
    if (busy || !challenge) return;
    setBusy(true);
    setError("");
    try {
      const key = await navigator.credentials.create({ publicKey: challenge.options });
      if (!key) throw new Error("No credential");
      await api.addPasskey(challenge.ceremony, t("settings.passkeyDefaultLabel"), credentialJSON(key as PublicKeyCredential));
      onUser(account);
    } catch (cause) {
      setError(failureName(cause) === "NotAllowedError" ? "passkey_cancelled" : "passkey_add");
      setChallenge(undefined);
      try {
        setChallenge(await prepare());
      } catch {
        setError("passkey_later");
      }
    } finally {
      setBusy(false);
    }
  }

  if (!user && preview) return <SetupPage invitation={{ token, admin: preview.is_admin }} onUser={created} />;
  const signedIn = error === "already_signed_in";
  return (
    <main className="auth">
      <div className="brand auth-brand"><Files aria-hidden="true" /><span>paperjam</span></div>
      <PaperStage />
      <section className="auth-panel">
        <div className="auth-form">
          {user ? <>
            <div className="auth-head">
              <h1 className="auth-title">{t("invite.quick")}</h1>
              <p className="auth-lede">{t("invite.passkeyHint")}</p>
            </div>
            <div className="auth-foot">
              {error && <p role="status" className="auth-lede">{t(`errors.${error}`)}</p>}
              {error !== "passkey_later" && <button className="auth-submit" disabled={!challenge || busy} onClick={() => void enroll(user)}>
                <span>{t("invite.enroll")}</span><Fingerprint aria-hidden="true" />
              </button>}
              <button className="auth-passkey" disabled={busy} onClick={() => onUser(user)}>{t("invite.skip")}</button>
            </div>
          </> : error ? <>
            <div className="auth-head">
              <h1 className="auth-title">{t("invite.invitation")}</h1>
              <p className="auth-lede" role="alert">{t(`errors.${error}`, { defaultValue: t("errors.network") })}</p>
            </div>
            <div className="auth-foot">
              {error !== "invalid_invitation" && <button className="auth-submit" disabled={busy} onClick={() => void retry()}>
                {t(signedIn ? "invite.signOut" : "invite.retry")}
              </button>}
              <button className="auth-passkey" onClick={() => window.location.replace("/")}>{t(signedIn ? "invite.back" : "login.submit")}</button>
            </div>
          </> : <p className="auth-lede" role="status">{t("invite.checking")}</p>}
        </div>
      </section>
    </main>
  );
}
