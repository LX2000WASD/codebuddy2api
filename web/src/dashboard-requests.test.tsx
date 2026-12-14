import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { api } from "./api";
import { Dashboard } from "./pages/Dashboard";
import { choose } from "./test-utils";

// The dashboard used to issue a second, byte-identical /dashboard request
// (~1.35 MB) whenever it asked for hourly buckets, and to prefetch the hourly
// series unconditionally in auto mode even for users who never zoom.
afterEach(() => vi.restoreAllMocks());

function fixture(grain: "hour" | "day", length: number) {
  return {
    data: {
      summary: { requests: 2, success_rate: 1, total_tokens: 10, credit: 1 },
      series: Array.from({ length }, (_, i) => ({
        bucket: 1789344000 + i * (grain === "hour" ? 3600 : 86400),
        date: `2026-09-14 ${i}`,
        requests: 1,
        success: 1,
        error: 0,
        total_tokens: 1,
        credit: 0,
      })),
      models: [],
      profiles: [],
      health: { credentials: [] },
      storage: {},
      range: { granularity: grain },
    },
  };
}

function mockDashboard() {
  return vi.spyOn(api, "get").mockImplementation(async (path) => {
    const query = new URL(String(path), "https://isolated.invalid").searchParams;
    const hourly = query.get("granularity") === "hour" || query.get("days") === "1";
    const days = Number(query.get("days"));
    return hourly ? fixture("hour", days * 24) : fixture("day", days);
  });
}

const dashboardCalls = (get: { mock: { calls: unknown[][] } }) =>
  get.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith("/dashboard"));

describe("dashboard request budget", () => {
  it("does not fetch the same hourly payload twice", async () => {
    const get = mockDashboard();
    render(<Dashboard />);
    await screen.findByRole("img", { name: "按日用量趋势" });
    choose(screen.getByLabelText("统计粒度"), "hour");
    await screen.findByRole("img", { name: "按小时用量趋势" });
    // Let any trailing effect fire before counting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const hourly = dashboardCalls(get).filter((path) => path.endsWith("granularity=hour"));
    expect(hourly).toEqual(["/dashboard?days=7&granularity=hour"]);
  });

  it("does not prefetch hourly buckets in auto mode", async () => {
    const get = mockDashboard();
    render(<Dashboard />);
    await screen.findByRole("img", { name: "按日用量趋势" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dashboardCalls(get).filter((path) => path.includes("granularity=hour"))).toEqual([]);
    expect(dashboardCalls(get)).toEqual(["/dashboard?days=7&granularity=auto"]);
  });

  it("does not keep a previous time window's zoom or hourly subscription", async () => {
    const get = mockDashboard();
    render(<Dashboard />);
    await screen.findByRole("img", { name: "按日用量趋势" });
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    await screen.findByRole("img", { name: "按小时用量趋势" });
    choose(screen.getByLabelText("统计时间范围"), "30");
    await screen.findByRole("img", { name: "按日用量趋势" });
    expect(screen.queryByRole("slider")).toBeNull();
    expect(dashboardCalls(get)).toEqual([
      "/dashboard?days=7&granularity=auto",
      "/dashboard?days=7&granularity=hour",
      "/dashboard?days=30&granularity=auto",
    ]);
  });

  it("leaves scrolling to the page and loads hourly buckets only on explicit zoom", async () => {
    const get = mockDashboard();
    render(<Dashboard />);
    const chart = await screen.findByRole("img", { name: "按日用量趋势" });
    expect(fireEvent.wheel(chart, { deltaY: -100, cancelable: true })).toBe(true);
    expect(screen.queryByRole("button", { name: "复位缩放" })).toBeNull();
    expect(dashboardCalls(get)).toEqual(["/dashboard?days=7&granularity=auto"]);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    await waitFor(() =>
      expect(dashboardCalls(get).filter((path) => path.includes("granularity=hour"))).toEqual([
        "/dashboard?days=7&granularity=hour",
      ]),
    );
    fireEvent.keyDown(chart, { key: "+" });
    const hourly = await screen.findByRole("img", { name: "按小时用量趋势" });
    fireEvent.keyDown(hourly, { key: "Escape" });
    expect(screen.getByRole("img", { name: "按日用量趋势" })).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
  });
});
