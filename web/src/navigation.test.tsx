import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { api, useSession } from "./api";
import { AppRoutes } from "./App";

function Location() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname + location.search}</span>;
}

function mount(path: string) {
  useSession.setState({ status: "authenticated", csrf: "synthetic" });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
      <Location />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
  // Every page under test renders inside an area; none of them may reach the network
  // for this suite. Each endpoint still needs a payload its parser accepts, otherwise
  // the page throws instead of rendering and the test measures an unrelated failure.
  vi.spyOn(api, "get").mockImplementation(async (path) => ({
    data:
      path === "/models"
        ? { revision: 0, models: [] }
        : path === "/credentials"
          ? { credentials: [] }
          : { revision: 0, items: [], values: [], events: [], channels: [], models: [] },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("console destinations", () => {
  it.each([
    ["/dashboard/models", "/dashboard/routing"],
    ["/dashboard/credentials?attention=1", "/dashboard/routing?section=credentials&attention=1"],
    ["/dashboard/settings?tab=account", "/dashboard/system?tab=account"],
    ["/dashboard/logs?status=error", "/dashboard/requests?status=error"],
    ["/dashboard/credentials", "/dashboard/routing?section=credentials"],
    ["/dashboard/logs", "/dashboard/requests"],
    ["/dashboard/trends", "/dashboard/usage"],
    ["/dashboard/credits", "/dashboard/usage?section=credits"],
    ["/dashboard/settings", "/dashboard/system"],
    ["/dashboard/storage", "/dashboard/system?section=storage"],
    ["/dashboard/alerts", "/dashboard/system?section=alerts"],
    ["/dashboard/diagnostics", "/dashboard/system?section=diagnostics"],
  ])("redirects the retired page %s to %s instead of 404ing", (from, to) => {
    mount(from);
    expect(screen.getByTestId("location").textContent).toBe(to);
  });

  it("goes straight to accounts and highlights only the active destination on a shared path", async () => {
    mount("/dashboard/routing?section=invalid");
    const nav = within(screen.getByRole("navigation", { name: "主导航" }));
    expect(nav.getByRole("link", { current: "page" }).textContent).toBe("模型路由");
    fireEvent.click(nav.getByRole("link", { name: "上游账号" }));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/dashboard/routing?section=credentials",
      ),
    );
    expect(nav.getByRole("link", { current: "page" }).textContent).toBe("上游账号");
    expect(nav.getByRole("link", { name: "密钥管理" }).getAttribute("href")).toBe(
      "/dashboard/keys",
    );
    expect(nav.getByRole("link", { name: "媒体生成" }).getAttribute("href")).toBe(
      "/dashboard/media",
    );
  });
});

describe("command palette", () => {
  it.each([
    ["Linux x86_64", "Ctrl+K"],
    ["MacIntel", "⌘K"],
  ])("shows the platform shortcut on %s", (platform, shortcut) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    mount("/dashboard");
    expect(screen.getByRole("button", { name: "打开命令面板" }).textContent).toContain(shortcut);
  });

  it("dismisses from the results and restores the opener on Escape or native cancel", () => {
    mount("/dashboard");
    const trigger = screen.getByRole("button", { name: "打开命令面板" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "命令面板" });
    const input = within(dialog).getByRole("combobox");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "告警" } });
    fireEvent.keyDown(within(dialog).getByRole("listbox"), { key: "Escape" });
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: "k", ctrlKey: true });
    const reopened = screen.getByRole("dialog", { name: "命令面板" });
    expect(within(reopened).getByDisplayValue("")).toBe(document.activeElement);
    fireEvent(reopened, new Event("cancel", { cancelable: true }));
    expect(reopened.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("opens on Cmd+K, jumps to a page and closes", async () => {
    mount("/dashboard");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await screen.findByPlaceholderText("搜索页面或动作…");
    fireEvent.change(input, { target: { value: "告警" } });
    expect(screen.getByRole("option", { name: /告警中心/, selected: true })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/dashboard/system?section=alerts"),
    );
    expect(screen.queryByPlaceholderText("搜索页面或动作…")).toBeNull();
  });

  it("runs actions, not only navigation", async () => {
    mount("/dashboard");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByPlaceholderText("搜索页面或动作…");
    // Theme and language are real state changes the palette owns, so it is a
    // launcher rather than a second, slower sidebar.
    fireEvent.change(input, { target: { value: "深色" } });
    fireEvent.click(screen.getByRole("option", { name: /外观：深色/ }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.queryByPlaceholderText("搜索页面或动作…")).toBeNull();
  });

  it("locks the page behind it while it is open", async () => {
    mount("/dashboard");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await screen.findByPlaceholderText("搜索页面或动作…");
    // A full-screen palette that leaves the page scrolling underneath is a scroll
    // trap: the wheel moves content the palette is covering.
    expect(document.body.style.position).toBe("fixed");
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByPlaceholderText("搜索页面或动作…")).toBeNull());
    expect(document.body.style.position).toBe("");
  });

  it("closes on Escape and reports an empty result set", async () => {
    mount("/dashboard");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = await screen.findByPlaceholderText("搜索页面或动作…");
    fireEvent.change(input, { target: { value: "zzz-no-match" } });
    expect(screen.getByText("没有匹配的页面或动作")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByPlaceholderText("搜索页面或动作…")).toBeNull();
  });
});
