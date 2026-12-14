import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { chooseLanguage, LanguageProvider, serverPreference, translate, useT } from "./i18n";

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
});

function ProbeText() {
  const t = useT();
  return (
    <>
      <span data-testid="probe">{t("nav.overview")}</span>
      <span data-testid="interp">{t("logs.trace.stageN", { n: 3 })}</span>
    </>
  );
}
function Probe() {
  return (
    <LanguageProvider>
      <ProbeText />
    </LanguageProvider>
  );
}

describe("i18n", () => {
  it("follows the browser language by default and persists explicit choices", () => {
    render(<Probe />);
    // jsdom reports en-US, so the system preference resolves to English.
    expect(screen.getByTestId("probe").textContent).toBe("Overview");
    act(() => chooseLanguage("zh"));
    expect(screen.getByTestId("probe").textContent).toBe("概览");
    expect(screen.getByTestId("interp").textContent).toBe("阶段 3");
    expect(localStorage.getItem("codebuddy2api.lang")).toBe("zh");
    act(() => chooseLanguage("en"));
    expect(screen.getByTestId("probe").textContent).toBe("Overview");
    expect(localStorage.getItem("codebuddy2api.lang")).toBe("en");
    act(() => chooseLanguage("system"));
    expect(screen.getByTestId("probe").textContent).toBe("Overview");
    expect(localStorage.getItem("codebuddy2api.lang")).toBe("system");
  });
  it("falls back to the key itself when an entry is missing", () => {
    expect(translate("missing.key.entirely")).toBe("missing.key.entirely");
  });
  it("selects an explicit language or follows the system without cycling", async () => {
    const { LanguageToggle } = await import("./appearance");
    render(
      <LanguageProvider>
        <LanguageToggle />
        <ProbeText />
      </LanguageProvider>,
    );
    expect(screen.getByTestId("probe").textContent).toBe("Overview");
    const picker = screen.getByRole("combobox", { name: "Language" });
    fireEvent.change(picker, { target: { value: "zh" } });
    expect(localStorage.getItem("codebuddy2api.lang")).toBe("zh");
    expect(screen.getByTestId("probe").textContent).toBe("概览");
    fireEvent.change(screen.getByRole("combobox", { name: "界面语言" }), {
      target: { value: "system" },
    });
    expect(localStorage.getItem("codebuddy2api.lang")).toBe("system");
    act(() => chooseLanguage("en"));
    expect(picker).toHaveProperty("value", "en");
    expect(screen.getByTestId("probe").textContent).toBe("Overview");
  });
});

describe("stored language preference", () => {
  it("maps stored values onto UI preferences", () => {
    expect(serverPreference("zh")).toBe("zh");
    expect(serverPreference("en")).toBe("en");
    expect(serverPreference("auto")).toBe("system");
    expect(serverPreference(undefined)).toBe("system");
    expect(serverPreference("klingon")).toBe("system");
  });
});
