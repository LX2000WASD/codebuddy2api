import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { api } from "./api";
import { Dashboard, Trend } from "./pages/Dashboard";
import { choose } from "./test-utils";
afterEach(() => vi.restoreAllMocks());

describe("truthful sparse request trends", () => {
  it("renders a single day as one centered point without an invented decline", () => {
    render(<Trend rows={[{ date: "2026-09-12", requests: 2, success: 1, error: 1 }]} />);
    const chart = screen.getByRole("img", { name: "按日请求量趋势" });
    expect(chart.querySelectorAll("circle")).toHaveLength(1);
    expect(chart.querySelector("circle")?.getAttribute("cx")).toBe("390");
    expect(chart.querySelector("polygon")).toBeNull();
    expect(chart.querySelector("polyline")).toBeNull();
    // The date is labelled on the axis and again in the chart's own data table, so the
    // claim under test is "the point carries its date", not "the date appears once".
    expect(screen.getAllByText("2026-09-12").length).toBeGreaterThan(0);
  });

  it("draws a line and area only between multiple measured dates", () => {
    render(
      <Trend
        rows={[
          { date: "2026-09-11", requests: 1 },
          { date: "2026-09-12", requests: 2 },
        ]}
      />,
    );
    const chart = screen.getByRole("img", { name: "按日请求量趋势" });
    expect(chart.querySelectorAll("circle")).toHaveLength(2);
    expect(chart.querySelectorAll("polyline")).toHaveLength(1);
    expect(chart.querySelectorAll("polygon")).toHaveLength(1);
  });
});

describe("dashboard granularity", () => {
  it("requests hourly buckets for one day and allows an explicit daily view", async () => {
    const get = vi.spyOn(api, "get").mockImplementation(async (path) => {
      const query = new URL(path, "https://isolated.invalid").searchParams;
      const grain =
        query.get("granularity") === "hour" ||
        (query.get("granularity") === "auto" && query.get("days") === "1")
          ? "hour"
          : "day";
      return {
        data: {
          summary: { requests: 2, success_rate: 1, total_tokens: null, credit: null },
          series: Array.from({ length: grain === "hour" ? 24 : 1 }, (_, i) => ({
            bucket: 1789344000 + i * 3600,
            date: grain === "hour" ? `2026-09-14 ${i}:00` : "2026-09-14",
            requests: grain === "day" ? 2 : [2, 9].includes(i) ? 1 : 0,
            success: 0,
            error: 0,
          })),
          models: [],
          profiles: [],
          health: { credentials: [] },
          storage: {},
          range: { granularity: grain },
        },
      };
    });
    render(<Dashboard />);
    await screen.findByRole("img", { name: "按日用量趋势" });
    choose(screen.getByLabelText("统计时间范围"), "1");
    const hourly = await screen.findByRole("img", { name: "按小时用量趋势" });
    expect(hourly.querySelectorAll('[data-series="requests"] circle')).toHaveLength(24);
    expect(get).toHaveBeenCalledWith("/dashboard?days=1&granularity=auto", expect.anything());
    choose(screen.getByLabelText("统计粒度"), "day");
    await waitFor(() =>
      expect(
        screen
          .getByRole("img", { name: "按日用量趋势" })
          .querySelectorAll('[data-series="requests"] circle'),
      ).toHaveLength(1),
    );
    expect(get).toHaveBeenCalledWith("/dashboard?days=1&granularity=day", expect.anything());
  });
  it("does not interpolate missing hourly history", () => {
    render(
      <Trend
        granularity="hour"
        partial
        rows={[
          { bucket: 0, date: "00:00", requests: 2 },
          { bucket: 36000, date: "10:00", requests: 1 },
        ]}
      />,
    );
    const chart = screen.getByRole("img", { name: "按小时请求量趋势" });
    expect(chart.querySelectorAll("circle")).toHaveLength(2);
    expect(chart.querySelector("polyline")).toBeNull();
  });
});

describe("failure drill-down", () => {
  const payload = {
    summary: { requests: 2, success: 1, error: 1, success_rate: 0.5 },
    series: [],
    profiles: [],
    models: [],
    storage: {},
    health: { credentials: [] },
  };

  it("uses the current server window without rounding fractional seconds", async () => {
    vi.spyOn(api, "get")
      .mockResolvedValueOnce({
        data: { ...payload, range: { start: 1789344000, end: 1789400001.12789 } },
      })
      .mockResolvedValueOnce({
        data: { ...payload, range: { start: 1789257600.25, end: 1789400063.625 } },
      });
    render(<Dashboard />);
    const link = () => screen.getByRole("link", { name: "查看失败请求" });
    await waitFor(() =>
      expect(link().getAttribute("href")).toBe(
        "/dashboard/requests?status=error&since=1789344000&until=1789400001.12789",
      ),
    );
    choose(screen.getByLabelText("统计时间范围"), "30");
    await waitFor(() =>
      expect(link().getAttribute("href")).toBe(
        "/dashboard/requests?status=error&since=1789257600.25&until=1789400063.625",
      ),
    );
  });

  it("keeps the drill-down usable even when the response has no breakdown or series", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: { summary: payload.summary, range: { start: 0, end: 552.25 } },
    });
    render(<Dashboard />);
    const link = await screen.findByRole("link", { name: "查看失败请求" });
    expect(link.getAttribute("href")).toBe("/dashboard/requests?status=error&since=0&until=552.25");
    expect(screen.getByText("暂无账号状态")).toBeTruthy();
    expect(screen.getByText("暂无可绘制的时段记录")).toBeTruthy();
  });

  it.each([undefined, { start: 123 }, { end: 456 }, { start: 123, end: 100 }])(
    "does not invent bounds for %j",
    async (range) => {
      vi.spyOn(api, "get").mockResolvedValue({ data: { ...payload, range } });
      render(<Dashboard />);
      expect(await screen.findByText("统计起止时间未知")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "查看失败请求" })).toBeNull();
    },
  );
});

describe("official credits", () => {
  it("shows an unlimited enterprise tenant without a numeric balance", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        summary: { requests: 0, success_rate: 1, total_tokens: null, credit: null },
        series: [],
        models: [],
        profiles: [],
        health: { credentials: [] },
        storage: {},
        range: { granularity: "day" },
        official_credits: {
          "ent.info": {
            name: "ent",
            credits: { credits: null, unlimited: true, enterprise: true },
          },
          "p1.info": { name: "p1", credits: { credits: 12.5 } },
        },
      },
    });
    render(<Dashboard />);
    fireEvent.click(await screen.findByText("官方账号余额"));
    expect(await screen.findByText("无限")).toBeTruthy();
    expect(screen.getByText("12.5")).toBeTruthy();
  });
});

describe("overview and usage trend", () => {
  it("promotes blocked accounts even when their authentication snapshot says ready", async () => {
    const ready = { enabled: true, health: "ready", profile: "cn-cli" };
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        summary: { requests: 0 },
        series: [],
        models: [],
        profiles: [],
        health: {
          credentials: [
            ...["A", "B", "C"].map((name) => ({ ...ready, name })),
            { ...ready, name: "D", restricted: true, enabled: false },
          ],
        },
      },
    });
    render(<Dashboard />);
    expect(await screen.findByText("D")).toBeTruthy();
    expect(screen.getByText("被官方限制（停权）")).toBeTruthy();
    expect(screen.queryByText("人工停用")).toBeNull();
    expect(screen.getByRole("link", { name: /待处理账号.*1/ }).getAttribute("href")).toBe(
      "/dashboard/routing?section=credentials&attention=1",
    );
    fireEvent.click(screen.getByRole("button", { name: "全部账号状态" }));
    expect(await screen.findByText("C")).toBeTruthy();
  });

  it("shows prior-period deltas and precise provenance alongside the trend", async () => {
    vi.spyOn(api, "get").mockResolvedValue({
      data: {
        summary: {
          requests: 200,
          success: 198,
          error: 2,
          success_rate: 0.99,
          total_tokens: 1000000,
          input_tokens: 800000,
          output_tokens: 200000,
          cache_read_tokens: 600000,
          cache_creation_tokens: 1000,
          reasoning_tokens: 5000,
          credit: 42,
          p95_duration_ms: 23900,
          p95_source: "detail_exact",
          p95_coverage: 0.9999,
        },
        previous: { requests: 100, credit: 40 },
        series: [
          {
            bucket: 1789344000,
            date: "2026-09-14",
            requests: 120,
            success: 119,
            error: 1,
            total_tokens: 600000,
            credit: 25,
          },
          {
            bucket: 1789430400,
            date: "2026-09-15",
            requests: 80,
            success: 79,
            error: 1,
            total_tokens: 400000,
            credit: 17,
          },
        ],
        models: [],
        profiles: [],
        health: { credentials: [] },
        storage: {},
        range: { granularity: "day" },
        official_credits: {},
        generated_at: 1,
      },
    });
    render(<Dashboard />);
    expect(await screen.findByText("较上周期 +100.0%")).toBeTruthy();
    expect(screen.getByText("较上周期 +5.0%")).toBeTruthy();
    expect(screen.getByText("23.9 s")).toBeTruthy();
    expect(screen.getByText("明细实测 · 覆盖 99.99%")).toBeTruthy();
    fireEvent.click(screen.getByText("Token 用量"));
    expect(screen.getByText("缓存命中率 75.0%")).toBeTruthy();
    expect(screen.getByText(/^推理 Token/)).toBeTruthy();
    const chart = screen.getByRole("img", { name: "按日用量趋势" });
    expect(chart.querySelector('path[data-series="error"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对比" }));
    expect(chart.querySelectorAll("path[data-series]")).toHaveLength(3);
    fireEvent.focus(chart);
    expect(await screen.findByRole("tooltip", { name: /2026-09-14/ })).toBeTruthy();
    expect(screen.getByText("2026-09-14 · UTC")).toBeTruthy();
  });
});
