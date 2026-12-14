import { StrictMode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { api, useResource } from "./api";
import { fusionMutate } from "./fusion/client";
import { credentialHealthLabel, needsAttention } from "./credentialHealth";
import { Credentials } from "./pages/Credentials";

// Regression tests for the fusion-layer UI increments on the credentials page.
// These assert *request counts* and *rendered truth*, not implementation detail:
// the 2026-10-21 incident was ~520 /admin/logs requests per second while the
// detail drawer stayed open after any switch inside it was toggled.
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  useResource: vi.fn(),
}));
vi.mock("./fusion/client", async (original) => ({
  ...(await original<typeof import("./fusion/client")>()),
  fusionMutate: vi.fn(),
}));

const row = {
  id: "one",
  name: "one.info",
  enabled: true,
  paused: false,
  profile: "cn-cli",
  health: "ready",
};

function mockRow(overrides: Record<string, unknown> = {}) {
  vi.mocked(useResource).mockReturnValue({
    data: [{ ...row, ...overrides }],
    reload: vi.fn(),
    loading: false,
    refreshing: false,
    error: null,
  });
}

// The drawer re-renders the same switches as the row behind it, so drawer
// assertions are scoped to the dialog element.
function drawer(): HTMLElement {
  const el = document.querySelector("dialog");
  if (!el) throw new Error("detail drawer is not open");
  return el as HTMLElement;
}
function drawerReads() {
  const read = vi.fn<(path: string) => Promise<{ data: unknown }>>();
  vi.spyOn(api, "get").mockImplementation((path) =>
    path === "/growth-jobs" ? Promise.resolve({ data: { jobs: [] } }) : read(path),
  );
  return read;
}

const historyCalls = (get: { mock: { calls: unknown[][] } }) =>
  get.mock.calls.filter(([path]) => String(path).endsWith("/health-history")).length;

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, "", "/dashboard/routing?section=credentials");
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("credential detail drawer request budget", () => {
  it("fetches one timeline on demand and never refetches on a toggle", async () => {
    mockRow();
    const get = drawerReads().mockResolvedValue({ data: { items: [] } });
    vi.mocked(fusionMutate).mockResolvedValue({ id: "one", paused: true });
    render(
      <StrictMode>
        <Credentials />
      </StrictMode>,
    );

    expect(historyCalls(get)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(await screen.findByText("保留期内暂无该账号的请求或事件")).toBeTruthy();
    expect(get.mock.calls.map(([path]) => path)).toEqual(["/credentials/one/health-history"]);

    // Toggle the paused switch inside the drawer. The optimistic overlay makes
    // every render produce a fresh derived row; the effect must not follow it.
    await act(async () =>
      fireEvent.click(within(drawer()).getByRole("switch", { name: "暂停账号 one.info" })),
    );
    expect(fusionMutate).toHaveBeenCalled();
    expect(historyCalls(get)).toBe(1);
    expect(await screen.findByText(/账号已暂停/)).toBeTruthy();
  });

  it("re-fetches once per overview visit instead of once per render", async () => {
    mockRow();
    const get = vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
    render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    await screen.findByText("保留期内暂无该账号的请求或事件");
    expect(historyCalls(get)).toBe(1);
    // Leaving the overview tab fetches nothing; coming back fetches once.
    fireEvent.click(screen.getByRole("tab", { name: "自动化配置" }));
    expect(historyCalls(get)).toBe(1);
    fireEvent.click(screen.getByRole("tab", { name: "概览与请求" }));
    await screen.findByText("保留期内暂无该账号的请求或事件");
    expect(historyCalls(get)).toBe(2);
  });

  it("keeps a bare 403 unclassified and shows the original request, not the failed attempt", async () => {
    mockRow({ id: "id+one", last_error_code: "http_403" });
    const get = drawerReads()
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              id: "same",
              kind: "event",
              started_at: 20,
              action: "credential.refresh",
              outcome: null,
            },
            {
              id: "same",
              kind: "request",
              started_at: 10,
              model: "model-a",
              outcome: "error",
              status_code: 403,
              cause: null,
              upstream_body: "sensitive body",
              credential: "private-name.info",
            },
            {
              id: "earlier",
              kind: "request",
              started_at: 9,
              outcome: "error",
              status_code: 403,
              upstream_code: "11128",
              cause: "channel",
              retry_after: 0.5,
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: { id: "same", outcome: "success", status_code: 200, attempts: [] },
      });
    render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    const history = await screen.findByRole("list", { name: "健康时间线" });
    expect(get.mock.calls.map(([path]) => path)).toEqual(["/credentials/id%2Bone/health-history"]);
    const [event, bare, channel] = within(history).getAllByRole("listitem");
    expect(event.textContent).toContain("凭证刷新");
    expect(event.textContent).toContain("未记录结果");
    expect(event.querySelector("time")?.dateTime).toBe("1970-01-01T00:00:20.000Z");
    expect(within(event).queryByRole("button")).toBeNull();
    expect(bare.textContent).toContain("HTTP 403");
    expect(bare.textContent).toContain("原因未确认");
    expect(channel.textContent).toContain("渠道受限");
    expect(channel.textContent).toContain("上游码 11128");
    expect(channel.textContent).toContain("重试等待 0.5 秒");
    expect(drawer().textContent).not.toMatch(/停权|上游账号限制|11140|sensitive body|private-name/);
    const trigger = within(bare).getByRole("button", { name: "查看请求详情" });
    trigger.focus();
    fireEvent.click(trigger);
    const log = within(screen.getByRole("dialog", { name: "日志详情与实际尝试" }));
    expect(await log.findByText("HTTP 200")).toBeTruthy();
    expect(log.getByText("成功")).toBeTruthy();
    expect(log.queryByText("HTTP 403")).toBeNull();
    fireEvent.click(log.getByRole("button", { name: "关闭抽屉" }));
    expect(document.activeElement).toBe(trigger);
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      "/credentials/id%2Bone/health-history",
      "/logs/same",
    ]);
  });

  it("shows only confirmed delivery and tool details in the account timeline", async () => {
    mockRow();
    const failed = {
      kind: "request",
      outcome: "error",
      status_code: 200,
      error_code: "invalid_tool_identity",
      total_tokens: 42,
    };
    drawerReads().mockResolvedValue({
      data: {
        items: [
          {
            ...failed,
            id: "partial",
            started_at: 3,
            response_state: "partial",
            tool_reason: "missing_name",
            upstream_code: "invalid_tool_identity",
          },
          { ...failed, id: "legacy", started_at: 2, tool_reason: "private-name" },
          {
            id: "limited",
            kind: "request",
            started_at: 1,
            outcome: "success",
            response_state: "truncated",
          },
        ],
      },
    });
    render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    const history = await screen.findByRole("list", { name: "健康时间线" });
    const [partial, legacy, limited] = within(history).getAllByRole("listitem");
    expect(partial.textContent).toContain("正文已输出，工具调用校验失败");
    expect(partial.textContent).toContain("缺少工具名称");
    expect(partial.textContent?.match(/invalid_tool_identity/g)).toHaveLength(1);
    expect(legacy.textContent).toContain("工具调用标识无效，具体原因不详");
    expect(legacy.textContent).not.toMatch(/正文已输出|缺少工具名称/);
    expect(limited.textContent).toContain("达到长度上限，正常截断");
    expect(history.textContent).not.toMatch(/原因未确认|private-name/);
  });

  it("ignores a late response from another credential even if its adapter ignores abort", async () => {
    vi.mocked(useResource).mockReturnValue({
      data: [row, { ...row, id: "two", name: "two.info" }],
      reload: vi.fn(),
      loading: false,
      refreshing: false,
      error: null,
    });
    const get = drawerReads()
      .mockImplementationOnce(async () => {
        // Both drawers open in the same turn; deliver A after B without using timers.
        await Promise.resolve();
        return { data: { items: [{ id: "a", kind: "request", started_at: 1, model: "stale" }] } };
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            { id: "b", kind: "request", started_at: 2, model: "current", outcome: "cancelled" },
          ],
        },
      });
    render(<Credentials />);
    const [first, second] = screen.getAllByRole("button", { name: "详情" });
    fireEvent.click(first);
    fireEvent.click(within(drawer()).getByRole("button", { name: "关闭抽屉" }));
    fireEvent.click(second);
    await screen.findByText("current");
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      "/credentials/one/health-history",
      "/credentials/two/health-history",
    ]);
    const history = screen.getByRole("list", { name: "健康时间线" });
    expect(history.textContent).toContain("current");
    expect(history.textContent).toContain("取消");
    expect(history.textContent).not.toContain("stale");
  });

  it("distinguishes unavailable and malformed history from an empty account and recovers", async () => {
    mockRow();
    drawerReads()
      .mockRejectedValueOnce(new Error("sensitive diagnostic"))
      .mockResolvedValueOnce({ data: { items: [{ id: "bad", kind: "request" }] } })
      .mockResolvedValueOnce({ data: { items: [] } })
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              id: "recent",
              kind: "request",
              started_at: 1,
              outcome: "error",
              status_code: 403,
              cause: "restriction",
              upstream_code: "11140",
              total_tokens: 0,
              credit: 0,
            },
          ],
        },
      });
    render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("无法加载该账号的健康记录");
      expect(alert.textContent).not.toContain("sensitive diagnostic");
      expect(screen.queryByText("保留期内暂无该账号的请求或事件")).toBeNull();
      fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    }
    await screen.findByText("保留期内暂无该账号的请求或事件");
    fireEvent.click(screen.getByRole("button", { name: "刷新健康时间线" }));
    const history = await screen.findByRole("list", { name: "健康时间线" });
    expect(history.textContent).toContain("上游账号限制");
    expect(history.textContent).toContain("上游码 11140");
    expect(history.textContent).toContain("0 Token");
    expect(history.textContent).toContain("0 Credit");
  });
});

describe("paused switch reads the authoritative row field", () => {
  it("shows a paused account as paused while enabled stays enabled", () => {
    // The backend keeps paused and enabled orthogonal; /admin/credentials rows
    // carry both (admin_api.py whitelist + pool.snapshot). Deriving paused from
    // enabled showed this account as "运行中" after a refresh.
    mockRow({ enabled: true, paused: true });
    vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
    render(<Credentials />);
    const paused = screen.getByRole("switch", { name: "暂停账号 one.info" });
    const enabled = screen.getByRole("switch", { name: "启用状态 one.info" });
    expect((paused as HTMLInputElement).checked).toBe(true);
    expect((enabled as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("已暂停")).toBeTruthy();
    expect(screen.queryByText("认证正常")).toBeNull();
    expect(screen.queryByText("运行中")).toBeNull();
  });

  it("does not report a disabled-but-not-paused account as paused", () => {
    mockRow({ enabled: false, paused: false });
    vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
    render(<Credentials />);
    const paused = screen.getByRole("switch", { name: "暂停账号 one.info" }) as HTMLInputElement;
    expect(paused.checked).toBe(false);
    // Not paused — but also not running: a disabled account takes no traffic, and saying
    // "运行中" next to the 人工停用 switch was the contradiction this asserts against.
    expect(screen.queryByText("运行中")).toBeNull();
    expect(screen.queryByText("已暂停")).toBeNull();
    expect(screen.getByText("人工停用")).toBeTruthy();
  });

  it("writes only the paused flag, so a failed write cannot fake an enabled change", async () => {
    mockRow({ enabled: true, paused: false });
    vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
    vi.mocked(fusionMutate).mockResolvedValue({ id: "one", paused: true });
    render(<Credentials />);
    await act(async () =>
      fireEvent.click(screen.getByRole("switch", { name: "暂停账号 one.info" })),
    );
    expect(vi.mocked(fusionMutate)).toHaveBeenCalledWith("PATCH", "/admin/credentials/one", {
      paused: true,
    });
  });
});

describe("account recovery", () => {
  it("uses the same fault precedence for contradictory inventory and diagnostic snapshots", () => {
    const now = Date.now() / 1000;
    for (const [extra, expected] of [
      [
        { enabled: false, paused: true, restricted: true, auto_disabled: true },
        "被官方限制（停权）",
      ],
      [{ enabled: false, paused: true, health: "auto_disabled" }, "自动禁用"],
      [{ enabled: false, paused: true }, "人工停用"],
      [{ paused: true }, "已暂停"],
      [{ fail_until: now + 60 }, "认证熔断"],
      [{ cooldown: { fail_until: now + 60 } }, "认证熔断"],
      [{ token_expired: true }, "登录已过期"],
      [{ sync_error: "catalog offline", catalog_ready: true }, "同步异常"],
      [{ cooldowns: [{ model: "m", until: now + 60 }] }, "模型冷却"],
      [{ model_cooldowns: [{ model: "m", remaining_seconds: 30 }] }, "模型冷却"],
      [{ catalog_ready: false }, "目录待确认"],
      [{ health: undefined }, "状态待确认"],
    ] as const) {
      const account = { ...row, ...extra };
      expect(credentialHealthLabel(account)).toBe(expected);
      expect(needsAttention(account)).toBe(true);
    }
    const expired = {
      ...row,
      fail_until: now - 60,
      cooldowns: [{ model: "m", until: now - 1, remaining_seconds: 5 }],
    };
    expect(needsAttention(expired)).toBe(false);
    expect(credentialHealthLabel(expired)).toBe("认证正常");
  });

  it("loads attention links, restores all rows in priority order, and preserves unrelated parameters", () => {
    window.history.replaceState(
      null,
      "",
      "/dashboard/routing?section=credentials&attention=1&foo=abc",
    );
    const rows = [
      row,
      { ...row, id: "paused", name: "paused.info", paused: true },
      { ...row, id: "held", name: "held.info", enabled: false, restricted: true },
      {
        ...row,
        id: "cooling",
        name: "cooling.info",
        cooldowns: [{ model: "m", remaining_seconds: 30 }],
      },
    ];
    vi.mocked(useResource).mockReturnValue({
      data: rows,
      reload: vi.fn(),
      loading: false,
      refreshing: false,
      error: null,
    });
    const post = vi.spyOn(api, "post");
    render(<Credentials />);
    expect(screen.queryByText("one.info")).toBeNull();
    expect(screen.getByText("held.info")).toBeTruthy();
    expect(screen.getByText("paused.info")).toBeTruthy();
    expect(screen.getByText("cooling.info")).toBeTruthy();
    expect(screen.queryByText("运行中")).toBeNull();
    const attention = screen.getByRole("button", { name: /待处理\s*3/ });
    expect(attention.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(attention);
    expect(window.location.search).toBe("?section=credentials&foo=abc");
    expect(screen.getByText("one.info")).toBeTruthy();
    const ordered = screen.getAllByRole("row").slice(1);
    expect(ordered[0].textContent).toContain("held.info");
    expect(ordered.at(-1)?.textContent).toContain("one.info");
    fireEvent.click(attention);
    expect(new URLSearchParams(location.search).get("attention")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(window.location.search).toBe("?section=credentials&foo=abc");
    expect(post).not.toHaveBeenCalled();
  });

  it("does not export accounts hidden by a filter when selecting all matches", () => {
    vi.mocked(useResource).mockReturnValue({
      data: [row, { ...row, id: "paused", name: "paused.info", paused: true }],
      reload: vi.fn(),
      loading: false,
      refreshing: false,
      error: null,
    });
    render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: /待处理/ }));
    fireEvent.click(screen.getByLabelText("全选筛选结果"));
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByLabelText("选择 paused.info")).toHaveProperty("checked", true);
    expect(screen.getByLabelText("选择 one.info")).toHaveProperty("checked", false);
    expect(screen.getByRole("button", { name: "导出已选 (1)" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("搜索凭证"), { target: { value: "one.info" } });
    expect(screen.getByText("含 1 个不在当前筛选结果中的账号")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "导出已选 (1)" }));
    expect(within(drawer()).getByText("含 1 个不在当前筛选结果中的账号")).toBeTruthy();
  });

  it("accepts a later server pause change even while account details stay open", async () => {
    mockRow();
    const get = vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
    vi.mocked(fusionMutate).mockResolvedValueOnce({ id: "one", paused: true });
    const view = render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    const paused = within(drawer()).getByRole("switch", { name: "暂停账号 one.info" });
    await act(async () => fireEvent.click(paused));
    expect(paused).toHaveProperty("checked", true);
    mockRow({ paused: false });
    view.rerender(<Credentials />);
    expect(paused).toHaveProperty("checked", false);
    expect(historyCalls(get)).toBe(1);
  });

  it("keeps a failed pause write separate from enablement and reverts the optimistic row", async () => {
    mockRow();
    vi.mocked(fusionMutate).mockRejectedValueOnce(new Error("pause not saved"));
    render(<Credentials />);
    const paused = screen.getByRole("switch", { name: "暂停账号 one.info" });
    fireEvent.click(paused);
    expect(paused).toHaveProperty("checked", true);
    expect(await screen.findByText("pause not saved")).toBeTruthy();
    expect(paused).toHaveProperty("checked", false);
    expect(screen.getByRole("switch", { name: "启用状态 one.info" })).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.getByText("认证正常")).toBeTruthy();
  });

  it.each([
    ["intl-cli", "国际 · CodeBuddy"],
    ["intl-work", "国际 · WorkBuddy"],
    ["cn-cli", "中国大陆 · CN"],
  ])(
    "opens sign-in on the expired account's site without starting OAuth (%s)",
    async (profile, site) => {
      mockRow({ token_expired: true, profile });
      vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
      const post = vi.spyOn(api, "post");
      render(<Credentials />);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "查看与恢复" })));
      fireEvent.click(screen.getByRole("button", { name: "重新登录" }));
      const auth = within(screen.getByRole("dialog", { name: "重新登录" }));
      expect(auth.getByRole("combobox", { name: "登录站点" }).textContent).toContain(site);
      expect(auth.getByRole("button", { name: "发起 OAuth 授权" })).toBeTruthy();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("refreshes a deletion conflict without silently unbinding new model references", async () => {
    const reload = vi.fn();
    vi.mocked(useResource).mockReturnValue({
      data: [{ ...row, bindings: [] }],
      reload,
      loading: false,
      refreshing: false,
      error: null,
    });
    const remove = vi.spyOn(api, "delete").mockRejectedValue({
      isAxiosError: true,
      response: { status: 409, data: { detail: { models: ["new-binding"] } } },
    });
    render(<Credentials />);
    fireEvent.click(screen.getByRole("button", { name: "更多 one.info" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除凭证" }));
    expect(await screen.findByText(/new-binding/)).toBeTruthy();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("/credentials/one.info");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "解除绑定并删除凭证" })).toBeNull();
  });
});
