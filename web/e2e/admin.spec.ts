import { expect, test, type Page } from "@playwright/test";
import { choose } from "./select";
const model = {
  id: "mock-model",
  public_id: "mock-model",
  enabled: true,
  keep_original: true,
  region: null,
  profile: null,
  credential_ids: [],
  credits: 0,
  credits_by_profile: { "cn-cli": 0 },
};
const credential = {
  id: "mock-account",
  name: "mock-account.info",
  enabled: true,
  profile: "cn-cli",
  nickname: "隔离测试账号",
  health: "ready",
  fail_until: 0,
  cooldowns: [{ model: "mock-model", until: Date.now() / 1000 + 90 }],
  credits: { remaining: 250 },
  token_expires_at: Date.now() + 86400000,
  catalog_ready: true,
};
const request = {
  id: "mock-request",
  started_at: 1789200000,
  model: "mock-model",
  profile: "cn-cli",
  outcome: "success",
  status_code: 200,
  duration_ms: 1520,
  total_tokens: 420,
  credit: 0,
  attempts: [
    { outcome: "success", credential: "mock-account", status_code: 200 },
    { stage: "server_tool", model: "web-search", outcome: "success", duration_ms: 812.5 },
    { stage: "server_tool", model: "web-fetch", outcome: "error", duration_ms: 40 },
  ],
};
const settings = {
  revision: 1,
  items: [
    {
      key: "audit_retention_days",
      label: "审计明细保留天数",
      type: "integer",
      value: 30,
      stored: null,
      source: "default",
      mode: "hot",
      locked: false,
      min: 1,
      max: 36500,
    },
    {
      key: "port",
      label: "监听端口",
      type: "integer",
      value: 9000,
      stored: null,
      source: "cli",
      mode: "restart",
      locked: true,
    },
    // An externally locked row: the backend ships the variable name so the row can say
    // which variable to edit. /admin/settings started sending `env` for this reason.
    {
      key: "max_images",
      label: "单请求图片上限",
      type: "integer",
      value: 16,
      stored: null,
      source: "environment",
      mode: "hot",
      locked: true,
      env: "CODEBUDDY2API_MAX_IMAGES",
    },
  ],
  audit: {
    logical_bytes: 1024,
    db_bytes: 32768,
    wal_bytes: 4096,
    shm_bytes: 32768,
    degraded: false,
  },
  session: { degraded: false, last_error: null, path: "/tmp/admin-sessions.json" },
};
async function mockAPI(page: Page, authenticated = true) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  let polls = 0;
  await page.route("**/admin/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const body: unknown = req.postData() ? req.postDataJSON() : null;
    calls.push({ method, path: path + url.search, body });
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (path === "/admin/session") {
      if (method === "DELETE") {
        authenticated = false;
        return send({ authenticated: false });
      }
      if (method === "POST") authenticated = true;
      return authenticated
        ? send({ authenticated: true, csrf_token: "mock-csrf" })
        : send({ error: { message: "登录失效" } }, 401);
    }
    if (!authenticated) return send({ error: { message: "未认证" } }, 401);
    if (method !== "GET" || path.endsWith("/poll"))
      expect(req.headers()["x-csrf-token"]).toBe("mock-csrf");
    if (path === "/admin/dashboard")
      return send({
        summary: {
          requests: 126,
          success: 124,
          error: 2,
          success_rate: 124 / 126,
          total_tokens: 45678,
          credit: 0,
        },
        series: [1, 2, 3, 4, 5, 6, 7].map((day) => ({
          date: `2026-09-0${day}`,
          requests: day * 6,
          success: day * 6,
          error: 0,
        })),
        models: [{ model: "mock-model", requests: 126, total_tokens: 45678, credit: 0 }],
        profiles: [
          { profile: "cn-cli", requests: 96 },
          { profile: "intl-work", requests: 30 },
        ],
        health: { credentials: [credential] },
        storage: {
          logical_bytes: 1024,
          max_bytes: 268435456,
          db_bytes: 32768,
          wal_bytes: 4096,
          shm_bytes: 32768,
          degraded: false,
          dropped_records: 0,
        },
        official_credits: { "mock-account.info": { credits: { remaining: 250 } } },
        generated_at: 1789200000,
        range: { days: 7, start: 1788652800, end: 1789200000.75, granularity: "day" },
      });
    if (path === "/admin/models") return send({ revision: 1, models: [model] });
    if (path.endsWith("/preview"))
      return send({ candidates: [{ id: credential.id, name: credential.name }], excluded: [] });
    if (path === "/admin/models/mock-model")
      return send({ error: { message: "配置已更新，请刷新后重试" } }, 409);
    if (path === "/admin/credentials") return send({ credentials: [credential] });
    if (path === "/admin/credentials/mock-account/health-history")
      return send({
        items: [
          {
            id: "event",
            kind: "event",
            started_at: request.started_at + 1,
            action: "credential.refresh",
            outcome: "error",
            status_code: 403,
            cause: "access_denied",
            upstream_code: "ACCESS_DENIED",
            retry_after: 30,
          },
          {
            id: request.id,
            kind: "request",
            started_at: request.started_at,
            model: "public-" + "long-model-".repeat(12),
            outcome: request.outcome,
            status_code: request.status_code,
            total_tokens: request.total_tokens,
            credit: request.credit,
          },
        ],
      });
    if (path === "/admin/credentials/export")
      return route.fulfill({
        body: '{"test_fixture":true}',
        contentType: "application/octet-stream",
        headers: { "Content-Disposition": 'attachment; filename="mock-account.info"' },
      });
    if (path === "/admin/credentials/upload")
      return send({ results: [{ name: "import.info", ok: true }] });
    if (path === "/admin/credentials/mock-account")
      return send({ id: credential.id, enabled: false, revision: 2 });
    if (path === "/admin/credentials/mock-account.info") return send({ ok: true });
    if (path === "/admin/oauth/start") {
      const hosts: Record<string, string> = {
        cn: "www.codebuddy.cn",
        intl: "www.workbuddy.ai",
        "intl-codebuddy": "www.codebuddy.ai",
      };
      const host = hosts[url.searchParams.get("site") ?? "cn"];
      if (!host) return send({ error: { message: "未知登录站点" } }, 400);
      return send({
        login_id: "mock-login",
        verification_uri: `https://${host}/login?state=mock`,
        expires_in: 120,
      });
    }
    if (path === "/admin/oauth/poll") {
      polls++;
      return send({ done: true, imported: "mock-account.info" });
    }
    if (path === "/admin/logs/clear") return send({ ok: true });
    if (path === "/admin/logs")
      return send({
        items: [
          url.searchParams.get("kind") === "request"
            ? request
            : {
                id: "mock-event",
                started_at: 1789200000,
                action: "mock.operation",
                kind: url.searchParams.get("kind"),
              },
        ],
        has_more: !url.searchParams.has("cursor"),
        next_cursor: url.searchParams.has("cursor") ? null : "mock-cursor",
      });
    if (path === "/admin/logs/mock-request") return send(request);
    if (path === "/admin/settings") return send(settings);
    return send({ error: { message: `Unexpected mock request: ${method} ${path}` } }, 500);
  });
  return { calls, getPolls: () => polls };
}
test("Escape cancels a rate probe without discarding the model draft", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const mock = await mockAPI(page);
  await page.goto("/dashboard/routing");
  await page.getByRole("button", { name: "编辑规则" }).click();
  const alias = page.getByLabel("对外 ID");
  await alias.fill("unsaved-alias");
  const probe = page.getByRole("button", { name: "一键探测倍率" });
  await probe.click();
  await expect(page.getByRole("button", { name: "开始探测" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(alias).toHaveValue("unsaved-alias");
  await expect(probe).toBeFocused();
  expect(mock.calls.filter((call) => call.method === "POST")).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("isolated dashboard, deep routes, model conflict and schema settings", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const mock = await mockAPI(page);
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "运行概览" })).toBeVisible();
  await expect(page.getByText("45,678", { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: "test-results/dashboard-desktop.png", fullPage: true });
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "模型路由" })
    .click();
  await page.getByRole("button", { name: "编辑规则" }).click();
  await page.getByLabel("对外 ID").fill("my-alias");
  await page.getByRole("button", { name: "预览候选路由" }).click();
  await expect(page.getByRole("heading", { name: "路由预览" })).toBeVisible();
  await page.getByRole("button", { name: "保存规则" }).click();
  await expect(page.getByRole("alert")).toContainText("保存冲突");
  await page.screenshot({ path: "test-results/model-drawer.png", fullPage: true });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "系统设置" })
    .click();
  // Settings are grouped by domain now, not by "who locked it". A locked row must still
  // be visible and must say *why* it cannot be edited — and which variable to edit.
  await page.getByRole("tab", { name: /请求与协议/ }).click();
  await expect(page.getByText("单请求图片上限")).toBeVisible();
  await expect(page.getByText("外部锁定", { exact: true })).toBeVisible();
  await expect(page.getByText(/由环境变量 CODEBUDDY2API_MAX_IMAGES 锁定/)).toBeVisible();
  await expect(page.getByLabel("单请求图片上限")).toHaveCount(0);
  await page.getByRole("tab", { name: /存储与审计/ }).click();
  await page.getByLabel("审计明细保留天数").fill("60");
  await page.getByRole("button", { name: "保存更改" }).click();
  // Retention is a high-risk key: it deletes history when lowered, so saving it opens a
  // drawer that requires the typed phrase. Nothing is written before the phrase is in.
  await expect(page.getByRole("heading", { name: "确认修改高风险配置" })).toBeVisible();
  expect(mock.calls.some((call) => call.method === "PATCH")).toBe(false);
  await page.getByLabel("输入“修改线上配置”以继续").fill("修改线上配置");
  await page.getByRole("button", { name: "确认修改" }).click();
  await expect
    .poll(() =>
      mock.calls.some((call) => call.method === "PATCH" && call.path === "/admin/settings"),
    )
    .toBe(true);
  await page.goto("/dashboard/no-such-page");
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/dashboard-mobile.png", fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
for (const width of [1440, 375]) {
  const en = width === 375;
  test.describe(`credential health timeline at ${width}px`, () => {
    test.use({ viewport: { width, height: 840 }, locale: en ? "en-US" : "zh-CN" });
    test("opens one request in place and returns focus to the timeline", async ({ page }) => {
      const mock = await mockAPI(page);
      await page.goto("/dashboard/routing?section=credentials");
      const open = page.getByRole("button", { name: en ? "Details" : "详情", exact: true });
      await expect(open).toBeVisible();
      const reads = () =>
        mock.calls
          .filter(({ path }) => path.endsWith("/health-history") || path.startsWith("/admin/logs"))
          .map(({ path }) => path);
      expect(reads()).toEqual([]);
      await open.click();
      const timeline = page.getByRole("list", { name: en ? "Health timeline" : "健康时间线" });
      await expect(timeline).toContainText(en ? "Credential refresh" : "凭证刷新");
      await expect(timeline).toContainText(en ? "Access denied" : "访问被拒");
      await expect(timeline).toContainText(en ? "Retry delay: 30s" : "重试等待 30 秒");
      await expect(timeline).toContainText("420 Token");
      await expect(timeline).toContainText("0 Credit");
      await expect(timeline.getByRole("button")).toHaveCount(1);
      expect(await timeline.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
        1,
      );
      const trigger = timeline.getByRole("button", {
        name: en ? "View request details" : "查看请求详情",
      });
      await trigger.click();
      const log = page.getByRole("dialog", {
        name: en ? "Log details and attempts" : "日志详情与实际尝试",
      });
      await expect(log).toContainText("mock-request");
      await expect(log).toContainText("HTTP 200");
      await page.keyboard.press("Escape");
      await expect(log).toHaveCount(0);
      await expect(trigger).toBeFocused();
      expect(reads()).toEqual([
        "/admin/credentials/mock-account/health-history",
        "/admin/logs/mock-request",
      ]);
      await page.keyboard.press("Escape");
      await expect(open).toBeFocused();
    });
  });
}

test("credential OAuth terminates, upload/export and safe-name deletion are wired", async ({
  page,
}) => {
  const mock = await mockAPI(page);
  await page.goto("/dashboard/credentials");
  await expect(page.getByText("模型冷却", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "添加凭证" }).click();
  await page.getByRole("button", { name: "发起 OAuth 授权" }).click();
  await expect(page.getByRole("link", { name: /打开官方授权页面/ })).toBeVisible();
  await expect(page.getByText("授权完成，凭证已保存。")).toBeVisible({ timeout: 8000 });
  await page.waitForTimeout(4500);
  expect(mock.getPolls()).toBe(1);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "导入文件" }).click();
  await page.getByLabel("选择 .info 或 ZIP").setInputFiles({
    name: "import.info",
    mimeType: "application/octet-stream",
    buffer: Buffer.from('{"test_fixture":true}'),
  });
  await expect(page.getByText("已导入", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByLabel("选择 mock-account.info", { exact: true }).check();
  await page.getByRole("button", { name: "导出已选 (1)" }).click();
  await expect(page.getByText("文件包含明文认证信息")).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "我理解明文风险，下载已选凭证" }).click();
  expect((await downloadPromise).suggestedFilename()).toBe("mock-account.info");
  const unicodeFilename = "测试 账号.info";
  await page.route("**/admin/credentials/export", (route) =>
    route.fulfill({
      body: '{"test_fixture":true}',
      contentType: "application/octet-stream",
      headers: {
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(unicodeFilename)}`,
      },
    }),
  );
  await page.getByRole("button", { name: "导出已选 (1)" }).click();
  const unicodeDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "我理解明文风险，下载已选凭证" }).click();
  expect((await unicodeDownload).suggestedFilename()).toBe(unicodeFilename);
  await page.getByRole("button", { name: /^更多/ }).click();
  await page
    .getByRole("group", { name: /^更多 / })
    .getByRole("button", { name: "删除", exact: true })
    .click();
  await page.getByRole("button", { name: "确认删除凭证" }).click();
  await expect
    .poll(() =>
      mock.calls.some(
        (call) => call.method === "DELETE" && call.path === "/admin/credentials/mock-account.info",
      ),
    )
    .toBe(true);
});
test("deleting a bound credential confirms the automatic unbind", async ({ page }) => {
  const mock = await mockAPI(page);
  await page.route("**/admin/credentials", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { credentials: [{ ...credential, bindings: ["mock-model"] }] } });
  });
  await page.goto("/dashboard/credentials");
  await page.getByRole("button", { name: /^更多/ }).click();
  await page
    .getByRole("group", { name: /^更多 / })
    .getByRole("button", { name: "删除", exact: true })
    .click();
  await expect(page.getByText("该凭证仍被模型规则引用：mock-model。")).toBeVisible();
  await expect(page.getByText("确认后将自动解除这些绑定，规则回退为自动选择账号。")).toBeVisible();
  await page.getByRole("button", { name: "解除绑定并删除凭证" }).click();
  await expect
    .poll(() =>
      mock.calls.some(
        (call) =>
          call.method === "DELETE" && call.path === "/admin/credentials/mock-account.info?unbind=1",
      ),
    )
    .toBe(true);
});
test("international OAuth choices send distinct sites and show the selected official host", async ({
  page,
}) => {
  const mock = await mockAPI(page);
  await page.goto("/dashboard/credentials");
  await page.getByRole("button", { name: "添加凭证" }).click();
  const select = page.getByLabel("登录站点");
  await expect(select).toHaveText("中国大陆 · CN");
  for (const [site, label, host] of [
    ["intl", "国际 · WorkBuddy", "www.workbuddy.ai"],
    ["intl-codebuddy", "国际 · CodeBuddy", "www.codebuddy.ai"],
  ]) {
    await choose(select, site);
    await expect(select).toHaveText(label);
    await page.getByRole("button", { name: "发起 OAuth 授权" }).click();
    await expect(page.getByRole("link", { name: /打开官方授权页面/ })).toHaveAttribute(
      "href",
      `https://${host}/login?state=mock`,
    );
    await expect(select).toBeDisabled();
    expect(mock.calls.some((call) => call.path === `/admin/oauth/start?site=${site}`)).toBe(true);
    await page.getByRole("button", { name: "停止轮询" }).click();
    await expect(select).toBeEnabled();
  }
});
test("overview failure drill-down keeps the exact server window across refresh", async ({
  page,
}) => {
  const mock = await mockAPI(page);
  await page.goto("/dashboard");
  await page.getByRole("link", { name: "查看失败请求" }).click();
  const matches = () =>
    mock.calls.filter(({ path }) => {
      const url = new URL(path, page.url());
      return (
        url.pathname === "/admin/logs" &&
        url.searchParams.get("status") === "error" &&
        url.searchParams.get("since") === "1788652800" &&
        url.searchParams.get("until") === "1789200000.75"
      );
    }).length;
  await expect.poll(matches).toBe(1);
  await page.reload();
  await expect.poll(matches).toBe(2);
  await expect(page.getByRole("button", { name: "查看详情" })).toBeVisible();
});

test.describe("stream diagnostics", () => {
  test.use({ viewport: { width: 375, height: 840 }, locale: "en-US" });
  test("explains a tool validation failure after text on a narrow screen", async ({ page }) => {
    await mockAPI(page);
    const failure = { code: "invalid_tool_identity", tool_reason: "ambiguous_fragment" };
    const item = {
      ...request,
      outcome: "error",
      streaming: true,
      response_state: "partial",
      error_code: failure.code,
      tool_reason: failure.tool_reason,
      attempts: [
        { stage: "upstream_attempt" },
        { stage: "upstream_http", status_code: 200 },
        { stage: "upstream_sse", ...failure },
      ],
    };
    await page.route("**/admin/logs?**", (route) =>
      route.fulfill({ json: { items: [item], has_more: false } }),
    );
    await page.route("**/admin/logs/mock-request", (route) => route.fulfill({ json: item }));
    await page.route("**/admin/credentials/mock-account/health-history", (route) =>
      route.fulfill({
        json: {
          items: [
            {
              id: item.id,
              kind: "request",
              started_at: item.started_at,
              outcome: item.outcome,
              status_code: item.status_code,
              response_state: item.response_state,
              error_code: item.error_code,
              tool_reason: item.tool_reason,
            },
          ],
        },
      }),
    );
    await page.goto("/dashboard/requests?status=error");
    const verdict = "Text sent; tool call validation failed";
    const reason = "Could not match a fragment to a single tool call";
    await expect(page.getByRole("button", { name: "Failed", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByText(verdict)).toBeVisible();
    await expect(page.getByText(reason)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.getByRole("button", { name: "Details", exact: true }).click();
    const result = page.getByRole("region", { name: "Request result" });
    await expect(result).toContainText(verdict);
    await expect(result).toContainText("HTTP 200 only means the stream started");
    await expect(result).toContainText("Do not execute tool calls");
    await expect(result).toContainText(failure.code);
    await expect(result).toContainText(failure.tool_reason);
    const stage = page.locator('[data-trace-stage="upstream_sse"]');
    await expect(stage).toHaveAttribute("data-trace-tone", "failed");
    await expect(stage).toContainText(reason);
    await result.getByRole("link", { name: "View upstream accounts" }).click();
    await expect(page).toHaveURL(/\/dashboard\/routing\?section=credentials$/);
    await page.getByRole("button", { name: "Details", exact: true }).click();
    const history = page.getByRole("list", { name: "Health timeline" });
    await expect(history).toContainText(verdict);
    await expect(history).toContainText(reason);
    expect(await history.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  });
});

test("log tabs, cursor, details and guarded destructive clear", async ({ page }) => {
  const mock = await mockAPI(page);
  await page.goto("/dashboard/logs");
  await expect(page.getByText("联网 2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "查看详情" }).click();
  await expect(page.getByRole("heading", { name: "实际尝试", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "联网工具汇总" })).toContainText("852.5 ms");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "下一页" }).click();
  await expect(page.getByText("第 2 页", { exact: true })).toBeVisible();
  // The log kind switch is a segmented control (aria-pressed buttons), not a tablist:
  // it filters rows in place instead of swapping panels.
  await page.getByRole("button", { name: "运行事件" }).click();
  await expect(page.getByText("mock.operation")).toBeVisible();
  await page.getByRole("button", { name: "管理操作" }).click();
  await page.getByRole("button", { name: "清理日志" }).click();
  await choose(page.getByLabel("清理范围"), "all");
  await expect(page.getByRole("button", { name: "确认不可撤销的清理" })).toBeDisabled();
  await page.getByLabel("输入“清空全部日志与统计”").fill("清空全部日志与统计");
  await page.getByLabel("当前管理密码").fill("mock-revalidation-key");
  await page.getByRole("button", { name: "确认不可撤销的清理" }).click();
  await expect.poll(() => mock.calls.some((call) => call.path === "/admin/logs/clear")).toBe(true);
});
test("anonymous login never persists account credentials and API failure is not zero-data success", async ({
  page,
}) => {
  await mockAPI(page, false);
  await page.goto("/dashboard/settings?tab=account");
  await expect(page).toHaveURL(/\/dashboard\/login$/);
  await expect(page.getByText("不会在浏览器中保存 API key。", { exact: true })).toHaveCount(0);
  await expect(page.locator("p")).toHaveCount(0);
  await page.getByLabel("用户名", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill("mock-login-key");
  await page.getByRole("button", { name: "进入工作台" }).click();
  await expect(page).toHaveURL(/\/dashboard\/system\?tab=account$/);
  expect(
    await page.evaluate(() => ({
      local: localStorage.length,
      session: sessionStorage.length,
      url: location.href,
    })),
  ).toEqual({ local: 0, session: 0, url: "http://127.0.0.1:5174/dashboard/system?tab=account" });
  await page.route("**/admin/dashboard?**", (route) =>
    route.fulfill({ status: 503, json: { error: { message: "隔离测试：存储不可用" } } }),
  );
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "概览" })
    .click();
  await expect(page.getByRole("alert")).toContainText("隔离测试：存储不可用");
  await expect(page.getByText("请求数", { exact: true })).toHaveCount(0);
});

test("direct navigation keeps bookmarked URLs working", async ({ page }) => {
  const mock = await mockAPI(page);
  await page.goto("/dashboard");
  const nav = page.getByRole("navigation", { name: "主导航" });
  await expect(nav.getByRole("link", { name: "上游账号" })).toHaveAttribute(
    "href",
    "/dashboard/routing?section=credentials",
  );
  await expect(nav.getByRole("link", { name: "模型路由" })).toHaveAttribute(
    "href",
    "/dashboard/routing",
  );

  const retired: [string, string][] = [
    ["/dashboard/models", "/dashboard/routing"],
    ["/dashboard/credentials", "/dashboard/routing?section=credentials"],
    ["/dashboard/logs", "/dashboard/requests"],
    ["/dashboard/trends", "/dashboard/usage"],
    ["/dashboard/credits", "/dashboard/usage?section=credits"],
    ["/dashboard/settings", "/dashboard/system"],
    ["/dashboard/storage", "/dashboard/system?section=storage"],
    ["/dashboard/alerts", "/dashboard/system?section=alerts"],
    ["/dashboard/diagnostics", "/dashboard/system?section=diagnostics"],
  ];
  for (const [from, to] of retired) {
    await page.goto(from);
    // Landing on the right URL is only half of it: the shell must have rendered the
    // section rather than a blank outlet. The fixture answers 500 for endpoints it
    // does not mock, so this asserts on the URL and the shell, not on a clean page.
    await expect(page).toHaveURL(new RegExp(to.replace(/[?]/g, "\\?").replace(/\//g, "\\/") + "$"));
    await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
    await expect(page.locator("#main h1")).toBeVisible();
  }

  // Sections are addressed in the query string, so the backend page whitelist stays
  // one entry per area and a hard refresh lands on the same section.
  await page.goto("/dashboard/system?section=storage");
  await page.reload();
  await expect(page).toHaveURL(/\/dashboard\/system\?section=storage$/);
  await expect(nav.getByRole("link", { name: "存储管理" })).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "告警中心" }).click();
  await expect(page).toHaveURL(/\/dashboard\/system\?section=alerts$/);
  expect(mock.calls.length).toBeGreaterThan(0);
});

test("the command palette contains focus and returns it to the request filter or drawer", async ({
  page,
}) => {
  await mockAPI(page);
  await page.goto("/dashboard/requests");
  const filter = page.getByRole("textbox", { name: "筛选模型" });
  await filter.press("Control+k");
  const palette = page.getByRole("dialog", { name: "命令面板" });
  await expect(palette.getByRole("combobox")).toBeFocused();
  for (const key of ["Tab", "Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    await expect(palette.locator(":focus")).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await expect(filter).toBeFocused();

  await page.getByRole("button", { name: "查看详情" }).click();
  const drawer = page.getByRole("dialog", { name: "日志详情与实际尝试" });
  await expect(drawer).toBeVisible();
  await page.keyboard.press("Meta+k");
  await expect(palette.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
});

test("the command palette jumps and acts, not only jumps", async ({ page }) => {
  await mockAPI(page);
  await page.goto("/dashboard");
  await page.keyboard.press("Control+k");
  const input = page.getByPlaceholder("搜索页面或动作…");
  await expect(input).toBeVisible();
  // Grouped results: destinations and actions in one list.
  await expect(page.getByText("跳转", { exact: true })).toBeVisible();
  await expect(page.getByText("动作", { exact: true })).toBeVisible();

  await input.fill("存储");
  await page.getByRole("option", { name: /存储管理/ }).click();
  await expect(page).toHaveURL(/\/dashboard\/system\?section=storage$/);

  // An action the sidebar cannot do: switching to dark mode from anywhere.
  await page.keyboard.press("Control+k");
  await page.getByPlaceholder("搜索页面或动作…").fill("深色");
  await page.getByRole("option", { name: /外观：深色/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.keyboard.press("Control+k");
  await page.getByPlaceholder("搜索页面或动作…").fill("zzz");
  await expect(page.getByText("没有匹配的页面或动作")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("搜索页面或动作…")).toHaveCount(0);
});
