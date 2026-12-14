import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { api, useResource } from "./api";
import { Logs } from "./pages/Logs";
import { choose } from "./test-utils";

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  useResource: vi.fn(),
}));

function pending() {
  let resolve!: (value: { data: unknown }) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<{ data: unknown }>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "get").mockResolvedValue({ data: { items: [] } });
  vi.mocked(useResource).mockReturnValue({
    data: {
      items: [
        { id: "request-a", model: "model-a", outcome: "success", client_ip: "198.51.100.9" },
        { id: "request-b", model: "model-b", outcome: "success" },
      ],
      has_more: false,
      next_cursor: null,
    },
    loading: false,
    refreshing: false,
    error: null,
    reload: vi.fn(),
  });
});

function open(index = 0) {
  fireEvent.click(screen.getAllByRole("button", { name: "查看详情" })[index]!);
}

function close() {
  fireEvent.click(screen.getByRole("button", { name: "关闭抽屉" }));
}

function query() {
  return new URL(String(vi.mocked(useResource).mock.calls.at(-1)![0]), location.href).searchParams;
}

describe("shared log filters", () => {
  it("restores a filtered request on first render and follows history across log types", () => {
    window.history.replaceState(null, "", "/dashboard/requests?status=error&model=foo%2Bbar");
    render(<Logs />);
    expect(screen.getByRole("heading", { level: 1, name: "请求日志" })).toBeTruthy();
    expect(query().get("status")).toBe("error");
    expect(screen.getByRole("button", { name: "失败", pressed: true })).toBeTruthy();
    expect(screen.getByLabelText("筛选模型")).toHaveProperty("value", "foo+bar");
    act(() => {
      window.history.replaceState(null, "", "?kind=runtime&search=sync&status=error");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(query().get("kind")).toBe("runtime");
    expect(query().get("search")).toBe("sync");
    expect(query().has("status")).toBe(false);
  });

  it("keeps the exact dashboard window through paging, then removes only the window", () => {
    const since = "1771704000.123456";
    const until = "1771790400.000099";
    window.history.replaceState(
      null,
      "",
      `/dashboard/requests?status=error&since=${since}&until=${until}`,
    );
    vi.mocked(useResource).mockReturnValue({
      data: { items: [{ id: "request-a" }], has_more: true, next_cursor: "next+page" },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    const range = screen.getByRole("button", { name: "移除时间范围筛选" });
    expect(range.textContent).toMatch(/本地时间 .*\.123456 至 .*\.000099/);
    expect(query().get("since")).toBe(since);
    expect(query().get("until")).toBe(until);
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(query().get("cursor")).toBe("next+page");
    expect(query().get("status")).toBe("error");
    expect(query().get("since")).toBe(since);
    expect(query().get("until")).toBe(until);

    fireEvent.click(range);
    expect(query().has("cursor")).toBe(false);
    expect(query().has("since")).toBe(false);
    expect(query().has("until")).toBe(false);
    expect(query().get("status")).toBe("error");
    expect(location.search).toBe("?status=error");
    expect(screen.queryByText(/本地时间/)).toBeNull();
  });

  it.each([
    ["since=0&until=0.25", "0", "0.25"],
    ["since=1.5000", "1.5000", null],
    ["until=0", null, "0"],
    ["since=-1&until=12", null, "12"],
    ["since=nan&until=Infinity", null, null],
    ["since=120&until=119.9999", null, null],
    ["since=0x40&until=999999999999999", null, null],
    ["kind=runtime&since=1&until=10", null, null],
  ])("passes only usable request timestamps from %s", (search, since, until) => {
    window.history.replaceState(null, "", `?${search}`);
    render(<Logs />);
    expect(query().get("since")).toBe(since);
    expect(query().get("until")).toBe(until);
    expect(!!screen.queryByRole("button", { name: "移除时间范围筛选" })).toBe(!!(since || until));
  });

  it("keeps hidden conditions removable and clears the whole query including pending edits", () => {
    vi.useFakeTimers();
    window.history.replaceState(
      null,
      "",
      "?status=error&profile=cn-cli&client_ip=192.0.2.1&credential=acct&since=0&until=1",
    );
    render(<Logs />);
    expect(screen.queryByLabelText("筛选客户端 IP")).toBeNull();
    const ip = screen.getByRole("button", { name: "移除客户端 IP筛选" });
    expect(ip.textContent).toContain("192.0.2.1");
    fireEvent.click(ip);
    expect(query().has("client_ip")).toBe(false);
    expect(query().get("profile")).toBe("cn-cli");
    expect(query().get("credential")).toBe("acct");
    expect(query().get("since")).toBe("0");
    fireEvent.change(screen.getByLabelText("搜索日志"), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(location.search).toBe("");
    expect(query().toString()).toBe("kind=request&limit=50");
    expect(screen.getByLabelText("搜索日志")).toHaveProperty("value", "");
  });

  it("debounces text, commits with Enter or a status click, and discards drafts on history", () => {
    vi.useFakeTimers();
    render(<Logs />);
    const input = screen.getByLabelText("搜索日志");
    fireEvent.change(input, { target: { value: "request-1" } });
    expect(query().has("search")).toBe(false);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(query().get("search")).toBe("request-1");
    fireEvent.change(input, { target: { value: "request-2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(query().get("search")).toBe("request-2");
    fireEvent.change(input, { target: { value: "request-3" } });
    fireEvent.click(screen.getByRole("button", { name: "429" }));
    expect(query().get("status")).toBe("429");
    expect(query().get("search")).toBe("request-3");
    fireEvent.change(input, { target: { value: "stale" } });
    act(() => {
      window.history.replaceState(null, "", "?status=cancelled&since=4&until=10");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(query().get("status")).toBe("cancelled");
    expect(query().has("search")).toBe(false);
    expect(query().get("since")).toBe("4");
    expect(input).toHaveProperty("value", "");
  });

  it("waits for IME composition to finish before searching", () => {
    vi.useFakeTimers();
    render(<Logs />);
    const search = screen.getByLabelText("搜索日志");
    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: "ceshi" } });
    fireEvent.keyDown(search, { key: "Enter" });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(query().has("search")).toBe(false);
    fireEvent.change(search, { target: { value: "测试" } });
    fireEvent.compositionEnd(search);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(query().get("search")).toBe("测试");
  });

  it("ignores unsupported choices and never restores a stale page cursor", () => {
    window.history.replaceState(null, "", "?kind=unknown&profile=bad&status=oops&cursor=stale");
    render(<Logs />);
    expect(vi.mocked(useResource).mock.calls.at(-1)![0]).toBe("/logs?kind=request&limit=50");
  });
});

describe("runtime event labels", () => {
  it("renders kind, action and outcome in Chinese with raw values on hover", () => {
    vi.mocked(useResource).mockReturnValue({
      data: {
        items: [
          { id: "event-1", kind: "runtime", action: "credential.sync", started_at: 1 },
          {
            id: "event-2",
            kind: "admin",
            action: "mystery.action",
            details: { outcome: "success" },
          },
        ],
        has_more: false,
        next_cursor: null,
      },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    fireEvent.click(screen.getByRole("button", { name: "运行事件" }));
    expect(screen.getByTitle("credential.sync").textContent).toBe("凭证同步");
    expect(screen.getByTitle("runtime").textContent).toBe("运行事件");
    expect(screen.getByText("mystery.action")).toBeTruthy();
    expect(screen.getByText("成功")).toBeTruthy();
  });
});

describe("request client metadata", () => {
  it("shows the client IP and filters requests by it", () => {
    render(<Logs />);
    expect(screen.getByText("198.51.100.9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
    const ip = screen.getByLabelText("筛选客户端 IP");
    fireEvent.change(ip, { target: { value: "198.51.100.9" } });
    fireEvent.keyDown(ip, { key: "Enter" });
    expect(query().get("client_ip")).toBe("198.51.100.9");
    fireEvent.click(screen.getByRole("button", { name: "收起筛选" }));
    expect(screen.getByRole("button", { name: "移除客户端 IP筛选" }).textContent).toContain(
      "198.51.100.9",
    );
  });
});

describe("request API keys", () => {
  it("maps key names, marks legacy and deleted keys, and filters by key id", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        external: null,
        items: [{ id: "k_known", name: "CI key", type: "standard", version: 1 }],
      },
    });
    vi.mocked(useResource).mockReturnValue({
      data: {
        items: [
          { id: "request-a", api_key: "k_known", outcome: "success" },
          { id: "request-b", api_key: "k_deleted", outcome: "success" },
          { id: "request-c", api_key: null, outcome: "success" },
        ],
        has_more: false,
        next_cursor: null,
      },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    expect((await screen.findAllByText("CI key")).length).toBeGreaterThan(0);
    expect(screen.getByText("k_deleted（已删除）")).toBeTruthy();
    expect(screen.getByText("—（升级前）")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
    choose(screen.getByLabelText("筛选密钥"), "k_known");
    expect(query().get("api_key")).toBe("k_known");
    expect(location.search).not.toContain("CI");
    fireEvent.click(screen.getByRole("button", { name: "收起筛选" }));
    expect(screen.getByRole("button", { name: "移除密钥筛选" }).textContent).toContain("CI key");
  });
});

describe("credit changes tab", () => {
  it("shows signed changes per account and filters by account and type", async () => {
    const account = "a".repeat(64);
    const get = vi.spyOn(api, "get").mockResolvedValue({
      data: { credentials: [{ account_key: account, name: "主账号.info" }] },
    });
    vi.mocked(useResource).mockReturnValue({
      data: {
        items: [
          {
            id: "credit-1",
            kind: "credit",
            action: "credit.income",
            started_at: 1,
            details: {
              credential: account,
              delta: 500,
              balance: 530,
              source: "体验积分",
              expires_at: 2e9,
            },
          },
          {
            id: "credit-2",
            kind: "credit",
            action: "credit.consume",
            started_at: 2,
            details: { credential: "b".repeat(64), delta: -70.5, balance: 30 },
          },
        ],
        has_more: false,
        next_cursor: null,
      },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "积分变动" })));
    expect(get).toHaveBeenCalledWith("/credentials", expect.anything());
    expect(screen.getByTitle("credit.income").textContent).toBe("积分入账");
    expect(screen.getByTitle(account).textContent).toBe("主账号.info");
    expect(screen.getByTitle("b".repeat(64)).textContent).toBe("bbbbbbbb");
    expect(screen.getByText("+500")).toBeTruthy();
    expect(screen.getByText("-70.5")).toBeTruthy();
    expect(screen.getByText("体验积分")).toBeTruthy();
    choose(screen.getByLabelText("筛选账号"), account);
    choose(screen.getByLabelText("筛选变动类型"), "income");
    const call = vi.mocked(useResource).mock.calls.at(-1)![0] as string;
    expect(call).toContain("kind=credit");
    expect(call).toContain(`credential=${account}`);
    expect(call).toContain("type=income");
  });
});

describe("log detail request lifetime", () => {
  it("does not reopen a closed drawer when its response arrives", async () => {
    const request = pending();
    const get = vi
      .spyOn(api, "get")
      .mockImplementation((path) =>
        path === "/keys"
          ? Promise.resolve({ data: { external: null, items: [] } })
          : request.promise,
      );
    render(<Logs />);
    open();
    expect(screen.getByRole("status").textContent).toContain("正在加载详情");
    close();
    expect(screen.queryByRole("dialog")).toBeNull();
    const detail = get.mock.calls.find(([path]) => path === "/logs/request-a")!;
    expect(detail[1]?.signal?.aborted).toBe(true);
    await act(async () => request.resolve({ data: { id: "late-a" } }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["success", "failure"])(
    "ignores stale %s without changing the next request's loading state",
    async (outcome) => {
      const first = pending();
      const second = pending();
      let detailCount = 0;
      vi.spyOn(api, "get").mockImplementation((path) => {
        if (path === "/keys") return Promise.resolve({ data: { external: null, items: [] } });
        detailCount += 1;
        return detailCount === 1 ? first.promise : second.promise;
      });
      render(<Logs />);
      open();
      close();
      expect(screen.getAllByRole("button", { name: "查看详情" })[1]).toHaveProperty(
        "disabled",
        false,
      );
      open(1);
      await act(async () => {
        if (outcome === "success") first.resolve({ data: { id: "stale-a" } });
        else first.reject(new Error("stale failure"));
      });
      expect(screen.getByRole("status").textContent).toContain("正在加载详情");
      expect(screen.queryByText("stale-a")).toBeNull();
      expect(screen.queryByText("stale failure")).toBeNull();
      await act(async () => second.resolve({ data: { id: "current-b", attempts: [] } }));
      expect(within(screen.getByRole("dialog")).getByText("current-b")).toBeTruthy();
      expect(screen.queryByRole("status")).toBeNull();
    },
  );

  it("aborts on unmount and ignores a late rejection", async () => {
    const request = pending();
    const get = vi
      .spyOn(api, "get")
      .mockImplementation((path) =>
        path === "/keys"
          ? Promise.resolve({ data: { external: null, items: [] } })
          : request.promise,
      );
    const view = render(<Logs />);
    open();
    view.unmount();
    const detail = get.mock.calls.find(([path]) => path === "/logs/request-a")!;
    expect(detail[1]?.signal?.aborted).toBe(true);
    await act(async () => request.reject(new Error("late failure")));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("cancels detail loading when switching log kind", async () => {
    const request = pending();
    const get = vi
      .spyOn(api, "get")
      .mockImplementation((path) =>
        path === "/keys"
          ? Promise.resolve({ data: { external: null, items: [] } })
          : request.promise,
      );
    render(<Logs />);
    open();
    fireEvent.click(screen.getByRole("button", { name: "运行事件" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const detail = get.mock.calls.find(([path]) => path === "/logs/request-a")!;
    expect(detail[1]?.signal?.aborted).toBe(true);
    open();
    expect(get.mock.calls.filter(([path]) => path.startsWith("/logs/"))).toHaveLength(1);
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => request.resolve({ data: { id: "stale-request" } }));
    expect(screen.queryByText("stale-request")).toBeNull();
  });

  it("keeps current request failures visible", async () => {
    const request = pending();
    vi.spyOn(api, "get").mockReturnValue(request.promise);
    render(<Logs />);
    open();
    await act(async () => request.reject(new Error("current failure")));
    expect(screen.getByRole("alert").textContent).toContain("current failure");
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("request delivery state", () => {
  it("distinguishes a length limit, cancellation and failure without inspecting earlier attempts", () => {
    const recovered = { stage: "upstream_sse", code: "invalid_tool_arguments" };
    vi.mocked(useResource).mockReturnValue({
      data: {
        items: [
          { id: "ok", outcome: "success", response_state: "complete", attempts: [recovered] },
          { id: "limit", outcome: "success", response_state: "truncated" },
          { id: "cancel", outcome: "cancelled", response_state: "cancelled" },
          { id: "failed", outcome: "error", response_state: "failed", error_code: "invalid_sse" },
          { id: "partial", outcome: "error", response_state: "partial", error_code: "invalid_sse" },
          {
            id: "tool",
            outcome: "error",
            response_state: "partial",
            status_code: 200,
            error_code: "invalid_tool_identity",
            tool_reason: "conflicting_index",
          },
        ],
        has_more: false,
        next_cursor: null,
      },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    const row = (id: string) => within(screen.getByText(id).closest("tr")!);
    expect(row("ok").getByText("完整成功").getAttribute("data-tone")).toBe("good");
    expect(row("ok").queryByText(/工具/)).toBeNull();
    expect(row("limit").getByText("达到长度上限，正常截断").getAttribute("data-tone")).toBe("warn");
    expect(row("cancel").getByText("取消")).toBeTruthy();
    expect(row("failed").getByText("失败")).toBeTruthy();
    expect(row("partial").getByText("正文已输出，随后失败")).toBeTruthy();
    expect(row("partial").queryByText(/工具/)).toBeNull();
    expect(row("tool").getByText("正文已输出，工具调用校验失败").getAttribute("data-tone")).toBe(
      "bad",
    );
    expect(row("tool").getByText("工具调用索引冲突")).toBeTruthy();
    expect(row("tool").getByText("invalid_tool_identity")).toBeTruthy();
  });

  it("does not infer text or a specific defect from a historical HTTP 200 and token usage", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        id: "request-a",
        outcome: "error",
        streaming: true,
        status_code: 200,
        first_token_ms: 10,
        output_tokens: 80,
        reasoning_tokens: 10,
        error_code: "invalid_tool_identity",
        attempts: [{ stage: "upstream_sse", code: "invalid_tool_identity" }],
      },
    });
    render(<Logs />);
    open();
    const result = within(screen.getByRole("region", { name: "请求结果" }));
    expect(await result.findByText("工具调用校验失败")).toBeTruthy();
    expect(result.getByText("工具调用标识无效，具体原因不详")).toBeTruthy();
    expect(result.getByText("invalid_tool_identity")).toBeTruthy();
    expect(result.getByText(/HTTP 200 仅表示已开流/)).toBeTruthy();
    expect(result.getByText(/请勿执行/)).toBeTruthy();
    expect(result.queryByText(/正文已输出|缺少|冲突/)).toBeNull();
  });
});

describe("request trace timeline", () => {
  // The shape the backend stores: attempts in the order they happened, each with the
  // stage, the dial it belongs to and (only sometimes) a duration.
  const attempts = [
    {
      stage: "upstream_attempt",
      attempt_index: 1,
      credential: "acct-a",
      upstream_request_id: "up-req-1",
    },
    { stage: "upstream_http", attempt_index: 1, status_code: 429, duration_ms: 120 },
    { stage: "upstream_http_error", attempt_index: 1, status_code: 429, error_code: "429001" },
    { stage: "failover_recovered", code: "upstream_429" },
    { stage: "upstream_attempt", attempt_index: 2, credential: "acct-b" },
    { stage: "upstream_http", attempt_index: 2, status_code: 200, duration_ms: 380 },
  ];

  it("renders the recorded attempts as an ordered timeline instead of a flat dump", async () => {
    const request = pending();
    vi.spyOn(api, "get").mockReturnValue(request.promise);
    const { container } = render(<Logs />);
    open();
    await act(async () =>
      request.resolve({ data: { id: "current-b", duration_ms: 640, attempts } }),
    );
    const steps = [...container.querySelectorAll("[data-trace-stage]")];
    expect(steps.map((row) => row.getAttribute("data-trace-stage"))).toEqual([
      "upstream_attempt",
      "upstream_http",
      "upstream_http_error",
      "failover_recovered",
      "upstream_attempt",
      "upstream_http",
    ]);
    // A stage with an error code is visually separated from the ones that succeeded.
    expect(steps[2].getAttribute("data-trace-tone")).toBe("failed");
    expect(steps[2].textContent).toContain("429001");
    // The cumulative total follows the recorded order, not a re-sort by duration.
    expect(steps[1].textContent).toContain("累计 120 ms");
    expect(steps[5].textContent).toContain("累计 500 ms");
    expect(
      within(screen.getByRole("dialog")).getByText(
        "6 段 · 请求总计 640 ms，其中 500 ms 有分段记录",
      ),
    ).toBeTruthy();
  });

  it("leads with the failed result and links to remediation without carrying any record data", async () => {
    const request = pending();
    vi.spyOn(api, "get").mockReturnValue(request.promise);
    render(<Logs />);
    open();
    await act(async () =>
      request.resolve({
        data: {
          id: "request-a",
          status_code: 503,
          outcome: "error",
          error_code: "upstream_error",
          duration_ms: 532,
          credential: "acct-private",
          model: "model-private",
          client_ip: "192.0.2.22",
          attempts,
        },
      }),
    );
    const dialog = within(screen.getByRole("dialog"));
    const result = dialog.getByRole("region", { name: "请求结果" });
    expect(result.textContent).toContain("失败");
    expect(result.textContent).toContain("HTTP 503");
    expect(result.textContent).toContain("532 ms");
    expect(result.textContent).toContain("upstream_error");
    expect(result.textContent).toContain("acct-private");
    const trail = dialog.getByRole("list", { name: "请求链路时间轴" });
    expect(result.compareDocumentPosition(trail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dialog.getByRole("link", { name: "查看上游账号" }).getAttribute("href")).toBe(
      "/dashboard/routing?section=credentials",
    );
    expect(dialog.getByRole("link", { name: "查看模型路由" }).getAttribute("href")).toBe(
      "/dashboard/routing",
    );
    expect(location.search).toBe("");
    fireEvent.click(dialog.getByText("请求字段与诊断"));
    expect(await dialog.findByText("192.0.2.22")).toBeTruthy();
  });

  it("still says so when a request recorded no attempts", async () => {
    const request = pending();
    vi.spyOn(api, "get").mockReturnValue(request.promise);
    render(<Logs />);
    open();
    await act(async () => request.resolve({ data: { id: "empty", attempts: [] } }));
    expect(screen.getByText("暂无尝试记录。")).toBeTruthy();
  });
});

describe("gateway web tool calls", () => {
  const tool = (model: string, extra: Record<string, unknown> = {}) => ({
    stage: "server_tool",
    model,
    outcome: "success",
    duration_ms: 100,
    ...extra,
  });

  it("marks requests that ran web tools with a count badge, in error style when one failed", () => {
    vi.mocked(useResource).mockReturnValue({
      data: {
        items: [
          { id: "ok", model: "model-ok", attempts: [tool("web-search"), tool("web-fetch")] },
          {
            id: "bad",
            model: "model-bad",
            attempts: [tool("web-search", { outcome: "error" }), tool("web-fetch")],
          },
          {
            id: "capped",
            model: "model-capped",
            attempts: [tool("web-fetch"), { stage: "attempts_truncated", dropped: 3 }],
          },
          { id: "plain", model: "model-plain", attempts: [{ stage: "send", outcome: "error" }] },
          { id: "none", model: "model-none" },
        ],
        has_more: false,
        next_cursor: null,
      },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    const row = (id: string) => screen.getByText(id).closest("tr")!;
    expect(within(row("ok")).getByText("联网 2").getAttribute("data-tone")).toBe("neutral");
    expect(within(row("bad")).getByText("联网 2").getAttribute("data-tone")).toBe("bad");
    expect(within(row("capped")).getByText("联网 1+")).toBeTruthy();
    expect(within(row("plain")).queryByText(/联网/)).toBeNull();
    expect(within(row("none")).queryByText(/联网/)).toBeNull();
    expect(screen.getAllByText(/^联网 /)).toHaveLength(3);
  });

  it("localizes the gateway tool model names in the list and keeps the raw name on hover", () => {
    vi.mocked(useResource).mockReturnValue({
      data: {
        items: [
          { id: "search", model: "web-search" },
          { id: "fetch", model: "web-fetch" },
          { id: "chat", model: "model-a" },
        ],
        has_more: false,
        next_cursor: null,
      },
      loading: false,
      refreshing: false,
      error: null,
      reload: vi.fn(),
    });
    render(<Logs />);
    expect(screen.getByTitle("web-search").textContent).toBe("联网搜索");
    expect(screen.getByTitle("web-fetch").textContent).toBe("网页抓取");
    expect(screen.getByText("model-a").getAttribute("title")).toBeNull();
  });

  it("summarizes web tool calls above the attempts and labels each entry", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        id: "request-a",
        attempts: [
          { stage: "send", model: "model-a", outcome: "success" },
          tool("web-search", { duration_ms: 812.5 }),
          tool("web-search", { outcome: "error", error_code: "upstream_429", duration_ms: 40 }),
          tool("web-fetch", { duration_ms: 150 }),
        ],
      },
    });
    render(<Logs />);
    open();
    await act(async () => {});
    const dialog = within(screen.getByRole("dialog"));
    const summary = within(dialog.getByRole("group", { name: "联网工具汇总" }));
    expect(summary.getByText("搜索次数").nextElementSibling!.textContent).toBe("2");
    expect(summary.getByText("抓取次数").nextElementSibling!.textContent).toBe("1");
    expect(summary.getByText("失败次数").nextElementSibling!.textContent).toBe("1");
    expect(summary.getByText("工具总耗时").nextElementSibling!.textContent).toBe("1,002.5 ms");
    expect(dialog.queryByText(/已截断/)).toBeNull();
    expect(dialog.getAllByTitle("server_tool")).toHaveLength(3);
    expect(dialog.getAllByTitle("server_tool")[0]!.textContent).toBe("联网工具");
    expect(dialog.getAllByTitle("web-search")[0]!.textContent).toBe("联网搜索");
    expect(dialog.getByTitle("web-fetch").textContent).toBe("网页抓取");
  });

  it("warns that the counts may be incomplete when attempts were truncated", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        id: "request-a",
        attempts: [tool("web-fetch"), { stage: "attempts_truncated", dropped: 5 }],
      },
    });
    render(<Logs />);
    open();
    await act(async () => {});
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/统计可能不完整/)).toBeTruthy();
    expect(dialog.getByText("链路记录已截断")).toBeTruthy();
  });

  it("renders no summary without web tool entries", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: { id: "request-a", attempts: [{ stage: "send", model: "model-a", outcome: "error" }] },
    });
    render(<Logs />);
    open();
    await act(async () => {});
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("阶段 1")).toBeTruthy();
    expect(dialog.queryByRole("group", { name: "联网工具汇总" })).toBeNull();
    expect(dialog.queryByText(/统计可能不完整/)).toBeNull();
  });
});

it("shows the persisted daily Buddy warning from event details", () => {
  vi.mocked(useResource).mockReturnValue({
    data: {
      items: [
        {
          id: "buddy-warning",
          action: "buddy.attention_required",
          kind: "runtime",
          details: { outcome: "warning", stage: "buddy_tasks" },
        },
      ],
      has_more: false,
      next_cursor: null,
    },
    loading: false,
    refreshing: false,
    error: null,
    reload: vi.fn(),
  });
  render(<Logs />);
  fireEvent.click(screen.getByRole("button", { name: "运行事件" }));
  expect(screen.getByText("警告")).toBeTruthy();
});
