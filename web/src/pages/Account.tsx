import { useEffect, useId, useState, type FormEvent } from "react";
import { api, errorMessage, object, statusOf, useSession } from "../api";
import { t as translate, useT } from "../i18n";
import { Badge, Button, Cluster, ErrorNotice, Field, Input, Skeleton, notify } from "../ui";
import s from "./Account.module.scss";

type Account = {
  username: string;
  password_source: string;
  bootstrap: boolean;
  changed_at: number;
};

function normalize(value: unknown): Account {
  const data = object(value, translate("account.title"));
  if (
    typeof data.username !== "string" ||
    typeof data.password_source !== "string" ||
    typeof data.bootstrap !== "boolean" ||
    typeof data.changed_at !== "number"
  )
    throw new Error(translate("account.invalidResponse"));
  return {
    username: data.username,
    password_source: data.password_source,
    bootstrap: data.bootstrap,
    changed_at: data.changed_at,
  };
}

export function AccountPanel() {
  const t = useT();
  const id = useId();
  const [account, setAccount] = useState<Account | null>(null);
  const [username, setUsername] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [action, setAction] = useState<"save" | "revoke" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [validate, setValidate] = useState(false);
  const busy = action !== null;

  useEffect(() => {
    const controller = new AbortController();
    void api
      .get("/account", { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        const data = normalize(response.data);
        setAccount(data);
        setUsername(data.username);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, [attempt]);

  const clearPasswords = () => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmation("");
    setValidate(false);
  };
  const reload = () => {
    clearPasswords();
    setError(null);
    setConflict(false);
    setAccount(null);
    setAttempt((n) => n + 1);
  };
  if (!account)
    return error ? (
      <ErrorNotice message={error} retry={{ label: t("common.retry"), onClick: reload }} />
    ) : (
      <Skeleton variant="card" label={t("common.loading")} />
    );

  const changed = username !== account.username || newPassword.length > 0;
  const mismatch = newPassword !== confirmation;
  const matchesName = Boolean(newPassword) && newPassword === username;
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!changed || busy || conflict || !currentPassword) return;
    setError(null);
    setValidate(true);
    if (mismatch || matchesName) {
      const target = event.currentTarget.elements.namedItem(
        matchesName ? "new-password" : "confirm-new-password",
      );
      if (target instanceof HTMLInputElement) target.focus();
      return;
    }
    const body: Record<string, string> = { current_password: currentPassword };
    if (username !== account.username) body.username = username;
    if (newPassword) body.new_password = newPassword;
    setAction("save");
    try {
      const response = await api.put("/account", body);
      const data = object(response.data, t("account.title"));
      if (typeof data.username !== "string" || typeof data.csrf_token !== "string")
        throw new Error(t("account.missingCsrf"));
      useSession.setState({ csrf: data.csrf_token, bootstrap: data.bootstrap === true });
      setAccount({ ...account, username: data.username, bootstrap: data.bootstrap === true });
      setUsername(data.username);
      clearPasswords();
      notify({ key: "account-saved", tone: "good", title: t("account.saved") });
    } catch (reason) {
      const stale = statusOf(reason) === 409;
      setConflict(stale);
      setError(stale ? t("account.conflict") : errorMessage(reason));
    } finally {
      setAction(null);
    }
  };

  const revokeAll = async () => {
    if (busy || !window.confirm(t("account.revokeConfirm"))) return;
    setAction("revoke");
    setRevokeError(null);
    try {
      await api.delete("/sessions");
      useSession.setState({ status: "anonymous", csrf: null, bootstrap: false, error: null });
    } catch (reason) {
      setRevokeError(errorMessage(reason));
    } finally {
      setAction(null);
    }
  };

  return (
    <div className={s.account}>
      <section className={s.details}>
        <Cluster>
          <h2>{t("account.title")}</h2>
          <Badge tone={account.bootstrap ? "warn" : "neutral"}>
            {account.bootstrap ? t("account.bootstrapInitial") : t("account.bootstrapChanged")}
          </Badge>
        </Cluster>
        <form className={s.form} onSubmit={(event) => void save(event)}>
          <div className={s.pair}>
            <div className={s.field}>
              <Field label={t("login.username")}>
                <Input
                  name="username"
                  autoComplete="username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  aria-describedby={`${id}-username`}
                  pattern="[A-Za-z0-9_.\-]{1,32}"
                  maxLength={32}
                  required
                  disabled={busy}
                />
              </Field>
              <p id={`${id}-username`}>{t("account.usernameRule")}</p>
            </div>
            <Field label={t("common.currentPassword")}>
              <Input
                name="current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                required
                disabled={busy}
              />
            </Field>
          </div>
          <div className={s.field}>
            <div className={s.pair}>
              <Field label={t("account.newPassword")}>
                <Input
                  name="new-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  minLength={8}
                  maxLength={128}
                  placeholder={t("account.passwordHint")}
                  aria-describedby={`${id}-password`}
                  invalid={validate && matchesName}
                  disabled={busy}
                />
              </Field>
              <Field label={t("account.confirmPassword")}>
                <Input
                  name="confirm-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  minLength={newPassword ? 8 : undefined}
                  maxLength={128}
                  aria-describedby={validate && mismatch ? `${id}-mismatch` : `${id}-password`}
                  invalid={validate && mismatch}
                  disabled={busy}
                />
              </Field>
            </div>
            <p id={`${id}-password`} className={validate && matchesName ? s.invalid : undefined}>
              {t("account.passwordRule")}
            </p>
            {validate && mismatch && (
              <p id={`${id}-mismatch`} className={s.invalid} role="alert">
                {t("account.mismatch")}
              </p>
            )}
          </div>
          <ErrorNotice
            message={error}
            retry={conflict ? { label: t("cfg.reload"), onClick: reload } : undefined}
          />
          <div className={s.save}>
            <p>{t("account.saveImpact")}</p>
            <Button
              type="submit"
              variant="primary"
              disabled={busy || conflict || !changed || !currentPassword}
              aria-busy={action === "save"}
            >
              {action === "save" ? t("account.saving") : t("account.save")}
            </Button>
          </div>
        </form>
      </section>
      <section className={s.sessions}>
        <div className={s.field}>
          <h2>{t("account.sessionsTitle")}</h2>
          <p>{t("account.revokeImpact")}</p>
          <ErrorNotice message={revokeError} />
        </div>
        <Button
          variant="danger"
          disabled={busy}
          aria-busy={action === "revoke"}
          onClick={() => void revokeAll()}
        >
          {t("account.revokeAll")}
        </Button>
      </section>
    </div>
  );
}
