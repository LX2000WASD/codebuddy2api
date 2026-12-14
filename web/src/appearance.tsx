import { useState, type CSSProperties } from "react";
import { create } from "zustand";
import { api, object, useSession } from "./api";
import { chooseLanguage, useLanguagePreference, useT, type LangPref } from "./i18n";
import { Drawer, DrawerPresence, Icon, IconButton } from "./ui";
import s from "./appearance.module.scss";
import "./theme.scss";

export type Mode = "system" | "light" | "dark";
export type Palette = "green" | "blue" | "rose" | "amber";
const key = "codebuddy.appearance";
const modes: Mode[] = ["system", "light", "dark"];
const palettes: Palette[] = ["blue", "green", "rose", "amber"];
export function parseAppearance(raw: string | null): { mode: Mode; palette: Palette } {
  try {
    const value = JSON.parse(raw ?? "null") as { mode?: Mode; palette?: Palette } | null;
    return {
      mode: modes.includes(value?.mode as Mode) ? value!.mode! : "system",
      palette: palettes.includes(value?.palette as Palette) ? value!.palette! : "blue",
    };
  } catch {
    return { mode: "system", palette: "blue" };
  }
}
function savedAppearance() {
  try {
    return parseAppearance(localStorage.getItem(key));
  } catch {
    return parseAppearance(null);
  }
}
export const useAppearance = create(() => ({ ...savedAppearance(), dark: false, persisted: true }));
export function initializeAppearance() {
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const apply = () => {
    const { mode, palette } = useAppearance.getState();
    const dark = mode === "dark" || (mode === "system" && !!media?.matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.dataset.palette = palette;
    if (dark !== useAppearance.getState().dark) useAppearance.setState({ dark });
  };
  apply();
  media?.addEventListener("change", apply);
  const unsubscribe = useAppearance.subscribe(apply);
  const storage = (event: StorageEvent) => {
    if (event.key === key || event.key === null)
      useAppearance.setState({ ...savedAppearance(), persisted: true });
  };
  window.addEventListener("storage", storage);
  return () => {
    media?.removeEventListener("change", apply);
    unsubscribe();
    window.removeEventListener("storage", storage);
  };
}
export function chooseAppearance(value: Partial<{ mode: Mode; palette: Palette }>) {
  const next = {
    mode: useAppearance.getState().mode,
    palette: useAppearance.getState().palette,
    ...value,
  };
  let persisted = true;
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    persisted = false;
  }
  useAppearance.setState({ ...next, persisted });
}
/** Only authenticated administrators can sync the language to other clients. */
export function setLanguage(value: LangPref) {
  chooseLanguage(value);
  if (useSession.getState().status !== "authenticated") return;
  void api
    .get<unknown>("/settings")
    .then((response) =>
      api.patch("/settings", {
        values: { language: value === "system" ? "auto" : value },
        revision: object(response.data).revision,
      }),
    )
    .catch(() => undefined);
}

export function LanguageToggle() {
  const t = useT();
  const pref = useLanguagePreference();
  const label = t("appearance.language");
  return (
    <label className={s.language} title={label}>
      <Icon name="globe" />
      <select
        aria-label={label}
        value={pref}
        onChange={(event) => setLanguage(event.target.value as LangPref)}
      >
        <option value="system">{t("appearance.lang.system")}</option>
        <option value="zh">中文</option>
        <option value="en">English</option>
      </select>
    </label>
  );
}

const SWATCH_HUE: Record<Palette, number> = { green: 145, blue: 255, rose: 350, amber: 70 };

export function Appearance({ onOpen }: { onOpen?: () => void } = {}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { mode, palette, persisted } = useAppearance();
  return (
    <>
      <IconButton
        icon="appearance"
        label={t("appearance.title")}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      />
      <DrawerPresence>
        {open && (
          <Drawer
            title={t("appearance.title")}
            closeLabel={t("common.closeDrawer")}
            onClose={() => setOpen(false)}
          >
            <fieldset className={s.choices}>
              <legend>{t("appearance.mode")}</legend>
              {(
                [
                  ["system", t("appearance.lang.system"), "system"],
                  ["light", t("appearance.light"), "sun"],
                  ["dark", t("appearance.dark"), "moon"],
                ] as const
              ).map(([value, label, icon]) => (
                <label key={value} className={s.choice}>
                  <input
                    type="radio"
                    name="appearance-mode"
                    value={value}
                    checked={mode === value}
                    onChange={() => chooseAppearance({ mode: value })}
                  />
                  <Icon name={icon} size="sm" />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>
            <fieldset className={s.choices}>
              <legend>{t("appearance.palette")}</legend>
              {palettes.map((value) => (
                <label key={value} className={s.choice}>
                  <input
                    type="radio"
                    name="appearance-palette"
                    value={value}
                    checked={palette === value}
                    onChange={() => chooseAppearance({ palette: value })}
                  />
                  <span
                    className={s.swatch}
                    style={{ "--swatch-hue": SWATCH_HUE[value] } as CSSProperties}
                    aria-hidden="true"
                  />
                  <span>{t(`appearance.${value}`)}</span>
                </label>
              ))}
            </fieldset>
            {!persisted && (
              <p className={s.note} role="status">
                {t("appearance.sessionOnly")}
              </p>
            )}
          </Drawer>
        )}
      </DrawerPresence>
    </>
  );
}
