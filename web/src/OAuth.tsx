import { useEffect, useRef, useState } from "react";
import { api, errorMessage, number, object, text } from "./api";
import { Button, Cluster, Drawer, ErrorNotice, Field, Icon, Select } from "./ui";
import { useT, type MessageKey } from "./i18n";
import { useExiting } from "./presence";
import s from "./OAuth.module.scss";

export function safeOAuthUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("OAuth 响应缺少验证链接");
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    (url.port !== "" && url.port !== "443") ||
    url.username ||
    url.password ||
    ![
      "www.codebuddy.cn",
      "www.codebuddy.ai",
      "www.workbuddy.cn",
      "www.workbuddy.ai",
      "copilot.tencent.com",
    ].includes(url.hostname)
  )
    throw new Error("服务返回了不在官方白名单中的 OAuth 链接");
  return url.href;
}
export function OAuth({
  recoveryProfile,
  onClose,
  onDone,
}: {
  recoveryProfile?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const exiting = useExiting();
  const [site, setSite] = useState(
    recoveryProfile === "intl-cli"
      ? "intl-codebuddy"
      : recoveryProfile === "intl-work"
        ? "intl"
        : "cn",
  );
  const [login, setLogin] = useState<{ id: string; url: string; until: number } | null>(null);
  const [message, setMessage] = useState<MessageKey>("oauth.choose");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    if (exiting) controller.current?.abort();
    return () => controller.current?.abort();
  }, [exiting]);
  useEffect(() => {
    if (!login || exiting) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (Date.now() > login.until) {
        setLogin(null);
        setMessage("oauth.expired");
        return;
      }
      // Keep this bounded flow active while the official authorization tab has focus.
      try {
        const response = await api.get<unknown>("/oauth/poll", {
          params: { login_id: login.id },
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        const data = object(response.data);
        if (typeof data.done !== "boolean") throw new Error("OAuth 轮询响应缺少 done 状态");
        if (data.done) {
          setLogin(null);
          if (data.error) setError(text(data.error));
          else onDone();
          return;
        }
        timer = setTimeout(() => {
          void poll();
        }, 4000);
      } catch (err) {
        if (!abort.signal.aborted) {
          setError(errorMessage(err));
          setLogin(null);
          setMessage("oauth.retry");
        }
      }
    };
    timer = setTimeout(() => {
      void poll();
    }, 4000);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [login, onDone, exiting]);
  return (
    <Drawer
      title={t(recoveryProfile ? "cred.signInAgain" : "oauth.title")}
      closeLabel={t("common.closeDrawer")}
      onClose={onClose}
    >
      {recoveryProfile && <p className={s.note}>{t("oauth.sameAccount")}</p>}
      <p className={s.note}>{t("oauth.instructions")}</p>
      <Field label={t("oauth.site")}>
        <Select
          label={t("oauth.site")}
          value={site}
          disabled={!!login || busy}
          onChange={(value) => setSite(value)}
        >
          <option value="cn">{t("oauth.mainland")}</option>
          <option value="intl">{t("models.product.intlWork")}</option>
          <option value="intl-codebuddy">{t("models.product.intlCli")}</option>
        </Select>
      </Field>
      <ErrorNotice message={error} />
      <p className={s.status} role="status">
        {t(message)}
      </p>
      {login ? (
        <Cluster>
          <a className={s.link} href={login.url} target="_blank" rel="noopener noreferrer">
            {t("oauth.open")} <Icon name="arrow" size="sm" />
          </a>
          <Button
            onClick={() => {
              setLogin(null);
              setMessage("oauth.stopped");
            }}
          >
            {t("oauth.stop")}
          </Button>
        </Cluster>
      ) : (
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => {
            setError(null);
            setBusy(true);
            const request = new AbortController();
            controller.current = request;
            void api
              .post<unknown>("/oauth/start", null, { params: { site }, signal: request.signal })
              .then((res) => {
                if (request.signal.aborted) return;
                const data = object(res.data);
                if (typeof data.login_id !== "string" || !data.login_id)
                  throw new Error("OAuth 响应缺少 login_id");
                const seconds = number(data.expires_in);
                setLogin({
                  id: data.login_id,
                  url: safeOAuthUrl(data.verification_uri),
                  until: Date.now() + Math.min(seconds ?? 300, 600) * 1000,
                });
                setMessage("oauth.waiting");
              })
              .catch((err: unknown) => {
                if (!request.signal.aborted) setError(errorMessage(err));
              })
              .finally(() => {
                if (!request.signal.aborted) setBusy(false);
              });
          }}
        >
          {t(busy ? "oauth.starting" : "oauth.start")}
        </Button>
      )}
    </Drawer>
  );
}
