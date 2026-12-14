import { Link } from "react-router";
import { Appearance, LanguageToggle } from "../appearance";
import { useT } from "../i18n";
import { Icon, IconButton } from "../ui";
import s from "./shell.module.scss";

export function HeaderBar({
  current,
  narrow,
  navOpen,
  onOpenNav,
  onOpenPalette,
  busy,
  onSignOut,
}: {
  current: string;
  narrow: boolean;
  navOpen: boolean;
  onOpenNav: () => void;
  onOpenPalette: () => void;
  busy: boolean;
  onSignOut: () => void;
}) {
  const t = useT();
  return (
    <header className={s.header}>
      <div className={s.content}>
        <div className={s.headerInner}>
          {narrow && (
            <IconButton
              icon="menu"
              label={t("app.openNav")}
              aria-expanded={navOpen}
              aria-haspopup="dialog"
              onClick={onOpenNav}
            />
          )}
          <nav className={s.breadcrumb} aria-label={t("app.breadcrumb")}>
            {!narrow && (
              <>
                <Link to="/dashboard">{t("app.workspace")}</Link>
                <span aria-hidden="true">/</span>
              </>
            )}
            <span className={s.crumb} aria-current="page" title={current}>
              {current}
            </span>
          </nav>
          <button
            type="button"
            className={s.launcher}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              onOpenPalette();
            }}
            aria-label={t("command.open")}
            title={t("command.open")}
            aria-haspopup="dialog"
            aria-keyshortcuts="Meta+K Control+K"
          >
            <Icon name="search" size={narrow ? "md" : "sm"} />
            {!narrow && (
              <>
                <span>{t("command.find")}</span>
                <kbd>{/^(Mac|iPhone|iPad|iPod)/.test(navigator.platform) ? "⌘K" : "Ctrl+K"}</kbd>
              </>
            )}
          </button>
          <LanguageToggle />
          <Appearance />
          <IconButton icon="logout" label={t("app.signOut")} disabled={busy} onClick={onSignOut} />
        </div>
      </div>
    </header>
  );
}
