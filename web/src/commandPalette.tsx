import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { api, errorMessage, useSession } from "./api";
import { chooseAppearance, setLanguage, useAppearance } from "./appearance";
import { languagePreference, useT } from "./i18n";
import { lockPage } from "./modal";
import { navGroups, pageTarget } from "./navigation";
import { Icon, type IconName } from "./ui";
import s from "./shell/shell.module.scss";

/**
 * Signing out is reachable from two places (the header button and the command
 * palette); both call this so the session state can never diverge between them.
 */
export function signOut() {
  return api.delete("/session").then(() => {
    useSession.setState({ status: "anonymous", csrf: null, error: null });
  });
}

/** Shell listens for this so the palette can fold the sidebar without owning its state. */
export const SIDEBAR_TOGGLE_EVENT = "codebuddy:sidebar-toggle";

type Command = {
  id: string;
  group: "go" | "action";
  label: string;
  hint?: string;
  icon: IconName;
  /** Extra search terms: the Chinese label, the English label, and the old page name. */
  keywords?: string;
  run: () => void;
};

const optionId = (id: string) => `command-option-${id}`;

/** Each opening starts with a fresh query, selection and command status. */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  return open ? createPortal(<PaletteDialog onClose={onClose} />, document.body) : null;
}

function PaletteDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const appearance = useAppearance();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const outside = useRef(false);

  useLayoutEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    const unlock = lockPage();
    input.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      unlock();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  const commands = useMemo<Command[]>(() => {
    const go: Command[] = [];
    for (const group of navGroups) {
      for (const page of group.pages) {
        go.push({
          id: `go-${page.section ?? page.path}`,
          group: "go",
          label: t(page.label),
          hint: t(group.label),
          icon: page.icon,
          keywords: `${page.path} ${page.legacy ?? ""} ${page.section === "credentials" ? t("nav.credentials") : ""}`,
          run: () => navigate(pageTarget(page)),
        });
      }
    }
    const lang = languagePreference();
    const actions: Command[] = [
      {
        id: "lang-zh",
        group: "action",
        label: t("command.langZh"),
        hint: lang === "zh" ? t("command.current") : undefined,
        icon: "system",
        keywords: "language 语言 chinese 中文",
        run: () => setLanguage("zh"),
      },
      {
        id: "lang-en",
        group: "action",
        label: t("command.langEn"),
        hint: lang === "en" ? t("command.current") : undefined,
        icon: "system",
        keywords: "language 语言 english",
        run: () => setLanguage("en"),
      },
      {
        id: "mode-system",
        group: "action",
        label: t("command.modeSystem"),
        hint: appearance.mode === "system" ? t("command.current") : undefined,
        icon: "appearance",
        keywords: "theme 主题 外观 system 跟随",
        run: () => chooseAppearance({ mode: "system" }),
      },
      {
        id: "mode-light",
        group: "action",
        label: t("command.modeLight"),
        hint: appearance.mode === "light" ? t("command.current") : undefined,
        icon: "sun",
        keywords: "theme 主题 外观 light 浅色",
        run: () => chooseAppearance({ mode: "light" }),
      },
      {
        id: "mode-dark",
        group: "action",
        label: t("command.modeDark"),
        hint: appearance.mode === "dark" ? t("command.current") : undefined,
        icon: "moon",
        keywords: "theme 主题 外观 dark 深色",
        run: () => chooseAppearance({ mode: "dark" }),
      },
      {
        id: "sidebar",
        group: "action",
        label: t("command.sidebar"),
        icon: "collapse",
        keywords: "sidebar 侧栏 收起 展开",
        run: () => window.dispatchEvent(new CustomEvent(SIDEBAR_TOGGLE_EVENT)),
      },
      {
        id: "copy-link",
        group: "action",
        label: t("command.copyLink"),
        icon: "cache",
        keywords: "copy 复制 链接 url share 分享",
        run: () => {
          // Clipboard access is denied in insecure contexts and in jsdom; report the
          // failure instead of pretending the copy worked.
          if (!navigator.clipboard) {
            setStatus(t("command.copyFailed"));
            return;
          }
          void navigator.clipboard
            .writeText(window.location.href)
            .then(() => setStatus(t("command.copied")))
            .catch(() => setStatus(t("command.copyFailed")));
        },
      },
      {
        id: "sign-out",
        group: "action",
        label: t("command.signOut"),
        icon: "shield",
        keywords: "logout 退出 登出",
        run: () => {
          void signOut().catch((error: unknown) => setStatus(errorMessage(error)));
        },
      },
    ];
    return [...go, ...actions];
  }, [t, navigate, appearance.mode]);

  const matched = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return commands;
    return commands.filter((command) =>
      `${command.label} ${command.hint ?? ""} ${command.keywords ?? ""}`
        .toLowerCase()
        .includes(needle),
    );
  }, [commands, query]);

  // A shorter result list must not keep a highlight past its end.
  const cursor = Math.min(active, Math.max(0, matched.length - 1));

  const runAt = (index: number) => {
    const command = matched[index];
    if (!command) return;
    command.run();
    // "Copy" reports its own result, so it keeps the panel open to show it.
    if (command.id !== "copy-link") onClose();
  };

  const groups: {
    key: Command["group"];
    label: string;
    items: { command: Command; index: number }[];
  }[] = [
    { key: "go", label: t("command.groupGo"), items: [] },
    { key: "action", label: t("command.groupAction"), items: [] },
  ];
  matched.forEach((command, index) => {
    groups.find((group) => group.key === command.group)!.items.push({ command, index });
  });

  return (
    <dialog
      ref={dialog}
      className={s.paletteBackdrop}
      aria-label={t("command.title")}
      aria-modal="true"
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === "Tab") {
          // The combobox owns focus; arrow keys move the active descendant.
          event.preventDefault();
          input.current?.focus({ preventScroll: true });
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        outside.current = event.button === 0 && event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const dismiss = outside.current && event.target === event.currentTarget;
        outside.current = false;
        if (dismiss) onClose();
      }}
    >
      <div className={s.palette}>
        <input
          ref={input}
          className={s.paletteInput}
          type="text"
          role="combobox"
          aria-label={t("command.placeholder")}
          aria-expanded={matched.length > 0}
          aria-controls={matched.length ? "command-list" : undefined}
          aria-activedescendant={matched.length ? optionId(matched[cursor].id) : undefined}
          aria-autocomplete="list"
          placeholder={t("command.placeholder")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (!matched.length) return;
              const step = event.key === "ArrowDown" ? 1 : -1;
              const next = (cursor + step + matched.length) % matched.length;
              setActive(next);
              document
                .getElementById(optionId(matched[next].id))
                ?.scrollIntoView?.({ block: "nearest" });
            } else if (event.key === "Enter") {
              event.preventDefault();
              runAt(cursor);
            }
          }}
        />
        {status && (
          <p className={s.paletteEmpty} role="status">
            {status}
          </p>
        )}
        {matched.length === 0 ? (
          <p className={s.paletteEmpty}>{t("command.empty")}</p>
        ) : (
          <ul
            className={s.paletteList}
            id="command-list"
            role="listbox"
            aria-label={t("command.title")}
          >
            {groups
              .filter((group) => group.items.length > 0)
              .map((group) => (
                <li key={group.key} role="group" aria-label={group.label}>
                  <div className={s.paletteGroup} aria-hidden="true">
                    {group.label}
                  </div>
                  {group.items.map(({ command, index }) => (
                    <div
                      key={command.id}
                      id={optionId(command.id)}
                      role="option"
                      aria-selected={index === cursor}
                      className={s.paletteItem}
                      // Activation is a click so assistive tech and synthetic events
                      // work; pointerdown only stops the input from losing focus.
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => runAt(index)}
                      onPointerMove={() => setActive(index)}
                    >
                      <Icon name={command.icon} />
                      <span className={s.paletteItemLabel}>{command.label}</span>
                      {command.hint && <span className={s.paletteItemHint}>{command.hint}</span>}
                    </div>
                  ))}
                </li>
              ))}
          </ul>
        )}
      </div>
    </dialog>
  );
}
