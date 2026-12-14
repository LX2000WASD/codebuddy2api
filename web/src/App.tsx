import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { Link, Navigate, Outlet, Route, Routes, useLocation, useParams } from "react-router";
import { api, establishSession, errorMessage, list, object, useResource, useSession } from "./api";
import { Button, ErrorNotice, Field, Icon, IconButton, Skeleton } from "./ui";
import { CommandPalette, SIDEBAR_TOGGLE_EVENT, signOut } from "./commandPalette";
import { useCreditsAlert } from "./insights";
import { destinationFor, legacyTarget, type Destination } from "./navigation";
import { Appearance, LanguageToggle, initializeAppearance } from "./appearance";
import { HeaderBar } from "./shell/HeaderBar";
import { NavigationDrawer } from "./shell/NavigationDrawer";
import { Brand, SidebarNav } from "./shell/SidebarNav";
import { useNarrowViewport } from "./shell/useNarrowViewport";
import sh from "./shell/shell.module.scss";
import s from "./app.module.scss";
import { LanguageProvider, chooseLanguage, serverPreference, useT } from "./i18n";

// A failed chunk load after a deployment should not take down the navigation.
class PageBoundary extends Component<{ children: ReactNode; message: string; retry: string }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <ErrorNotice
        message={this.props.message}
        retry={{ label: this.props.retry, onClick: () => window.location.reload() }}
      />
    ) : (
      this.props.children
    );
  }
}

function updateReady(value: unknown) {
  return object(value).update_available === true;
}

function Shell({ page }: { page: Destination }) {
  const t = useT();
  const title = t(page.label);
  const Content = page.component;
  useEffect(() => {
    document.title = `${title} · CodeBuddy2API`;
  }, [title]);
  useEffect(() => {
    if (window.scrollY) window.scrollTo(0, 0);
  }, [page]);
  const bootstrap = useSession((state) => state.bootstrap);
  const [bootstrapDismissed, setBootstrapDismissed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [palette, setPalette] = useState(false);
  // Below the drawer breakpoint the navigation is a sheet over the page instead of a
  // column beside it; the shell never renders the wide rail in that range, so a
  // narrow viewport cannot end up with a full-width nav block above the data.
  const narrow = useNarrowViewport();
  const [navOpen, setNavOpen] = useState(false);
  const update = useResource("/update", updateReady);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem("codebuddy.sidebar.collapsed") === "true";
    } catch {
      return false;
    }
  });
  const toggleRail = useCallback(() => {
    setCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem("codebuddy.sidebar.collapsed", String(next));
      } catch {
        /* Session-only preference when storage is unavailable. */
      }
      return next;
    });
  }, []);
  // Leaving the drawer range with the sheet open would keep a modal (and the page
  // scroll lock) behind a layout that has no trigger to close it any more.
  useEffect(() => {
    if (!narrow) setNavOpen(false);
  }, [narrow]);
  // Cmd+K / Ctrl+K opens the palette from anywhere in the shell; Escape closes it and
  // the palette itself handles its own keys once focused. The palette's own "sidebar"
  // action goes through the same handler, so it folds the rail on a wide viewport and
  // opens the navigation sheet on a narrow one instead of doing nothing.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPalette((current) => !current);
      }
    };
    const onToggle = () => {
      if (narrow) setNavOpen((current) => !current);
      else toggleRail();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(SIDEBAR_TOGGLE_EVENT, onToggle);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(SIDEBAR_TOGGLE_EVENT, onToggle);
    };
  }, [narrow, toggleRail]);
  const creditsAlertData = useCreditsAlert();
  const closeNav = useCallback(() => setNavOpen(false), []);
  const signOutNow = () => {
    setBusy(true);
    void signOut()
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() => setBusy(false));
  };
  const navigation = (
    <SidebarNav
      collapsed={!narrow && collapsed}
      active={page}
      updateAvailable={update.data === true}
      creditsAlert={creditsAlertData}
      onToggle={toggleRail}
      onClose={narrow ? closeNav : undefined}
    />
  );
  const navMode = narrow ? "drawer" : collapsed ? "rail" : "fixed";
  return (
    <div className={sh.shell} data-nav={navMode}>
      <a href="#main" className={sh.skip}>
        {t("app.skip")}
      </a>
      {narrow ? (
        <NavigationDrawer open={navOpen} onClose={closeNav}>
          {navigation}
        </NavigationDrawer>
      ) : (
        <aside className={sh.sidebar}>{navigation}</aside>
      )}
      <div className={sh.workspace}>
        <HeaderBar
          current={title}
          narrow={narrow}
          navOpen={navOpen}
          onOpenNav={() => setNavOpen(true)}
          onOpenPalette={() => setPalette(true)}
          busy={busy}
          onSignOut={signOutNow}
        />
        <main id="main" tabIndex={-1} className={sh.main}>
          <div className={sh.content}>
            <ErrorNotice message={error} />
            {/* The default admin password is still in place: the only way to clear this
              banner is to change it on the account tab of the settings area. */}
            {bootstrap && !bootstrapDismissed && (
              <div className={sh.notice} role="status">
                <span>
                  {t("app.bootstrapBanner")}{" "}
                  <Link to="/dashboard/system?tab=account">{t("app.bootstrapAction")}</Link>
                </span>
                {/* Not an IconButton: the dismiss glyph inherits the banner's own
                    warning colour, which a generic control cannot express. */}
                <button
                  type="button"
                  className={sh.noticeDismiss}
                  aria-label={t("common.dismissNotice")}
                  onClick={() => setBootstrapDismissed(true)}
                >
                  <Icon name="close" />
                </button>
              </div>
            )}
            <PageBoundary
              key={page.label}
              message={t("app.pageFailed")}
              retry={t("common.reloadPage")}
            >
              <Suspense fallback={<Skeleton variant="table" label={t("common.loading")} />}>
                <Content />
              </Suspense>
            </PageBoundary>
          </div>
        </main>
      </div>
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
    </div>
  );
}

function Login() {
  const t = useT();
  const status = useSession((state) => state.status);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [visible, setVisible] = useState(false);
  const [caps, setCaps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { state } = useLocation();
  const title = t("login.title");
  useEffect(() => {
    document.title = `${title} · CodeBuddy2API`;
  }, [title]);
  if (status === "authenticated") {
    const target: unknown = state?.returnTo;
    return (
      <Navigate
        to={
          typeof target === "string" && /^\/dashboard(?:[/?#]|$)/.test(target)
            ? target
            : "/dashboard"
        }
        replace
      />
    );
  }
  return (
    <main className={s.login}>
      <header className={s.loginHeader}>
        <Brand />
        <LanguageToggle />
        <Appearance />
      </header>
      <section className={s.card}>
        <h1>{title}</h1>
        <form
          className={s.form}
          method="post"
          action="/admin/session"
          onSubmit={(e) => {
            e.preventDefault();
            const passwordInput = e.currentTarget.elements.namedItem(
              "password",
            ) as HTMLInputElement;
            setBusy(true);
            setError(null);
            void establishSession({ username, password, remember })
              .then(() => {
                const Credential = (
                  window as unknown as {
                    PasswordCredential?: new (options: {
                      id: string;
                      password: string;
                    }) => Credential;
                  }
                ).PasswordCredential;
                if (Credential && navigator.credentials) {
                  try {
                    const credential = new Credential({ id: username, password });
                    void navigator.credentials.store(credential).catch(() => undefined);
                  } catch {
                    // Native autocomplete remains available when credential storage is rejected.
                  }
                }
              })
              .catch((err: unknown) => {
                setPassword("");
                setError(errorMessage(err));
                passwordInput.focus();
              })
              .finally(() => setBusy(false));
          }}
        >
          <Field label={t("login.username")}>
            <span className={s.inputGroup}>
              <Icon name="user" size="sm" />
              <input
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
              />
            </span>
          </Field>
          <Field label={t("login.password")}>
            <span className={s.inputGroup}>
              <Icon name="lock" size="sm" />
              <input
                name="password"
                type={visible ? "text" : "password"}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t("login.passwordPlaceholder")}
                aria-describedby={caps ? "login-caps" : undefined}
                aria-invalid={error ? true : undefined}
                onKeyDown={(e) => setCaps(e.getModifierState("CapsLock"))}
                onKeyUp={(e) => setCaps(e.getModifierState("CapsLock"))}
              />
              <IconButton
                icon={visible ? "eyeOff" : "eye"}
                label={visible ? t("login.hidePassword") : t("login.showPassword")}
                aria-pressed={visible}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setVisible((value) => !value)}
              />
            </span>
          </Field>
          {caps && (
            <span id="login-caps" className={s.capsHint} role="status">
              <Icon name="alert" size="sm" />
              {t("login.capsLock")}
            </span>
          )}
          <label className={s.check}>
            <input
              type="checkbox"
              name="remember"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            {t("login.remember")}
          </label>
          <ErrorNotice message={error} />
          <Button
            type="submit"
            variant="primary"
            size="lg"
            block
            disabled={busy || !username.trim() || !password}
            aria-busy={busy}
          >
            {busy ? t("login.verifying") : t("login.enter")}
            <Icon name={busy ? "refresh" : "arrow"} size="sm" spin={busy} />
          </Button>
        </form>
      </section>
    </main>
  );
}

export function Guard() {
  const t = useT();
  const { pathname, search, hash } = useLocation();
  const { status, error } = useSession();
  if (status === "checking")
    return (
      <div className={s.center} role="status">
        {t("app.verifying")}
      </div>
    );
  if (status === "error")
    return (
      <div className={s.center}>
        <ErrorNotice
          message={error}
          retry={{
            label: t("common.retry"),
            onClick: () => {
              void establishSession();
            },
          }}
        />
        <Link to="/dashboard/login">{t("app.backToSignIn")}</Link>
      </div>
    );
  return status === "authenticated" ? (
    <Outlet />
  ) : (
    <Navigate to="/dashboard/login" state={{ returnTo: pathname + search + hash }} replace />
  );
}

function Workspace() {
  const { search, hash } = useLocation();
  const { segment = "", tag } = useParams();
  const page = destinationFor(
    tag ? "updates" : segment,
    new URLSearchParams(search).get("section"),
  );
  if (page) return <Shell page={page} />;
  const redirect = legacyTarget(segment, search);
  return <Navigate to={redirect ? redirect + hash : "/dashboard"} replace />;
}

export function AppRoutes() {
  useLayoutEffect(initializeAppearance, []);
  return (
    <Routes>
      <Route path="/dashboard/login" element={<Login />} />
      <Route path="/dashboard" element={<Guard />}>
        <Route index element={<Workspace />} />
        <Route path=":segment" element={<Workspace />} />
        <Route path="updates/:tag" element={<Workspace />} />
      </Route>
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
}
export default function App() {
  useEffect(() => {
    void establishSession();
  }, []);
  const status = useSession((state) => state.status);
  useEffect(() => {
    if (status !== "authenticated") return;
    // The stored language wins over the browser cache once the session is known.
    void api
      .get<unknown>("/settings")
      .then((response) => {
        const data = object(response.data);
        const stored = list(data.items).find((item) => item.key === "language");
        if (stored) chooseLanguage(serverPreference(stored.value));
      })
      .catch(() => undefined);
  }, [status]);
  return (
    <LanguageProvider>
      <AppRoutes />
    </LanguageProvider>
  );
}
