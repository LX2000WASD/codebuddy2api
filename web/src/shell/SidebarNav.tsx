import { Link } from "react-router";
import { useT } from "../i18n";
import { CreditsBadge, CreditsDot, type CreditsAlert } from "../insights";
import { navGroups, pageTarget, type Destination } from "../navigation";
import { Icon, IconButton } from "../ui";
import s from "./shell.module.scss";

export function Brand() {
  return (
    <span className={s.brand}>
      <svg viewBox="0 0 32 32" aria-hidden="true" fill="none" className={s.brandMark}>
        <path
          d="M14 4H9L2 16l7 12h5m4-24h5l7 12-7 12h-5"
          stroke="currentColor"
          strokeWidth="3.5"
          strokeLinejoin="round"
        />
        <path d="m18.5 9-5 14" stroke="currentColor" strokeWidth="3.5" />
      </svg>
      <span className={s.brandName}>CodeBuddy2API</span>
    </span>
  );
}

export function SidebarNav({
  collapsed,
  active,
  updateAvailable,
  creditsAlert,
  onToggle,
  onClose,
}: {
  collapsed: boolean;
  active: Destination;
  updateAvailable: boolean;
  creditsAlert: CreditsAlert | null;
  onToggle: () => void;
  onClose?: () => void;
}) {
  const t = useT();
  const toggleLabel = t(collapsed ? "app.expandSidebar" : "app.collapseSidebar");
  return (
    <>
      <div className={s.brandRow}>
        <Link to="/dashboard" aria-label={t("app.brandAria")} onClick={onClose}>
          <Brand />
        </Link>
        {onClose && <IconButton icon="close" label={t("common.closeDrawer")} onClick={onClose} />}
      </div>
      <nav id="workspace-navigation" className={s.navScroll} aria-label={t("app.primaryNav")}>
        {navGroups.map((group) => (
          <div className={s.navGroup} role="group" aria-label={t(group.label)} key={group.label}>
            <div className={s.navLegend} aria-hidden="true">
              {t(group.label)}
            </div>
            {group.pages.map((page) => {
              const label = t(page.label);
              const update = page.path === "updates" && updateAvailable;
              const credits = page.section === "credits" && creditsAlert;
              return (
                <Link
                  key={page.label}
                  to={pageTarget(page)}
                  aria-current={page === active ? "page" : undefined}
                  aria-label={update ? `${label} · ${t("updates.available")}` : label}
                  title={collapsed ? label : undefined}
                  className={s.navItem}
                  onClick={onClose}
                >
                  <Icon name={page.icon} />
                  <span className={s.navText}>{label}</span>
                  {credits && (
                    <span className={s.navBadge}>
                      {collapsed ? (
                        <CreditsDot alert={credits} />
                      ) : (
                        <CreditsBadge alert={credits} />
                      )}
                    </span>
                  )}
                  {update && <span className={s.updateDot} aria-hidden="true" />}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      {!onClose && (
        <div className={s.navFooter}>
          <button
            type="button"
            className={s.navItem}
            onClick={onToggle}
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={!collapsed}
            aria-controls="workspace-navigation"
          >
            <Icon name={collapsed ? "expand" : "collapse"} />
            <span className={s.navText}>{toggleLabel}</span>
          </button>
        </div>
      )}
    </>
  );
}
