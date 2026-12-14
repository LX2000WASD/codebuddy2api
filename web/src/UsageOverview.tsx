import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { compact, metric, number, text, type RecordValue } from "./api";
import { t, useT } from "./i18n";
import { changePercent } from "./insights";
import {
  Button,
  Cluster,
  ConsoleLink,
  Drawer,
  DrawerPresence,
  Empty,
  Icon,
  Segmented,
  Select,
  Table,
  type TableColumn,
} from "./ui";
import s from "./UsageOverview.module.scss";

function percentileSource(summary: RecordValue) {
  if (summary.p95_source === "histogram_approx") return t("dash.p95Approx");
  if (summary.p95_source !== "detail_exact")
    return number(summary.p95_duration_ms) === null ? "—" : t("dash.unknownSource");
  const coverage = number(summary.p95_coverage);
  if (coverage === null) return t("dash.detailSource");
  return t(number(summary.p95_duration_ms) === null ? "dash.detailCoverage" : "dash.detailExact", {
    pct: `${metric(coverage * 100)}%`,
  });
}

// The server reports UTC calendar days ending at a fractional epoch second. A
// client-side "now - N days" would filter a different set of request records.
function failureTarget(range?: RecordValue) {
  const start = number(range?.start);
  const end = number(range?.end);
  if (start === null || end === null || start < 0 || end <= start) return null;
  const params = new URLSearchParams({ status: "error", since: String(start), until: String(end) });
  return `/dashboard/requests?${params}`;
}

export function KpiCards({
  summary,
  previous,
  range,
}: {
  summary: RecordValue;
  previous: RecordValue | null;
  range?: RecordValue;
}) {
  const t = useT();
  const change = changePercent(number(summary.requests), number(previous?.requests));
  const rate = number(summary.success_rate);
  const failures = number(summary.error);
  const target = failureTarget(range);
  const latency = number(summary.p95_duration_ms);
  return (
    <dl className={s.stats} aria-label={t("dash.summary")}>
      <div>
        <dt>{t("dash.kpi.requests")}</dt>
        <dd>{metric(summary.requests)}</dd>
        <dd>
          {t("dash.vsPrevious", {
            pct: change === null ? "—" : `${change >= 0 ? "+" : ""}${change.toFixed(1)}%`,
          })}
        </dd>
      </div>
      <div>
        <dt>{t("dash.kpi.successRate")}</dt>
        <dd>{rate === null ? "—" : `${(rate * 100).toFixed(2)}%`}</dd>
        <dd>
          {number(summary.success) === null
            ? t("dash.noSample")
            : t("dash.successCount", { n: metric(summary.success) })}
        </dd>
      </div>
      <div>
        <dt>{t("dash.kpi.failures")}</dt>
        <dd className={failures !== null && failures > 0 ? s.failures : undefined}>
          {metric(failures)}
        </dd>
        <dd>
          {target ? (
            <ConsoleLink className={s.drill} href={target}>
              {t("dash.failedRequests")} <Icon name="arrow" size="sm" />
            </ConsoleLink>
          ) : (
            t("dash.windowUnknown")
          )}
        </dd>
      </div>
      <div>
        <dt>{t("dash.latency")}</dt>
        <dd>
          {latency === null
            ? "—"
            : latency < 1000
              ? `${metric(latency)} ms`
              : `${latency / 1000} s`}
        </dd>
        <dd>{percentileSource(summary)}</dd>
      </div>
    </dl>
  );
}

const REQUESTS = { key: "requests", label: "dash.kpi.requests", color: "var(--series-requests)" };
const FAILURES = { key: "error", label: "dash.kpi.failures", color: "var(--danger-fg)" };
const TOKENS = {
  key: "total_tokens",
  label: "dash.kpi.totalTokens",
  color: "var(--series-tokens)",
};
const CREDIT = { key: "credit", label: "dash.kpi.credit", color: "var(--series-credit)" };
const METRICS = [REQUESTS, FAILURES, TOKENS, CREDIT];
const HOUR = 3600;
const DAY = 24 * HOUR;
const TOP = 12;
const BASE = 172;
const HEIGHT = 202;
const LEFT = 54;
const INSET = 10;
const PAGE_SIZE = 24;

function TrendData({
  rows,
  hourly,
  onClose,
}: {
  rows: RecordValue[];
  hourly: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const [offset, setOffset] = useState(0);
  const [mode, setMode] = useState("summary");
  const series =
    mode === "summary"
      ? METRICS
      : [
          { key: "input_tokens", label: "dash.kpi.inputTokens" },
          { key: "output_tokens", label: "dash.kpi.outputTokens" },
          { key: "cache_read_tokens", label: "dash.cacheRead" },
          { key: "cache_creation_tokens", label: "dash.cacheWrite" },
        ];
  const columns: TableColumn<RecordValue>[] = [
    {
      id: "date",
      header: hourly ? t("dash.hourUtc") : t("dash.dayUtc"),
      cell: (item) => text(item.date),
    },
    ...series.map(({ key, label }) => ({
      id: key,
      header: t(label),
      cell: (item: RecordValue) => metric(item[key]),
    })),
  ];
  if (mode === "summary") {
    columns.push({
      id: "success",
      header: t("dash.kpi.successRate"),
      cell: (row) => {
        const success = number(row.success);
        const requests = number(row.requests);
        return success === null || !requests ? "—" : `${((success / requests) * 100).toFixed(2)}%`;
      },
    });
  }
  return (
    <Drawer
      className={s.dataDrawer}
      title={t("dash.trendData")}
      onClose={onClose}
      closeLabel={t("common.closeDrawer")}
      footer={
        rows.length > PAGE_SIZE ? (
          <Cluster>
            <Button disabled={offset === 0} onClick={() => setOffset(offset - PAGE_SIZE)}>
              {t("logs.prevPage")}
            </Button>
            <Select
              className={s.pageSelect}
              label={t("dash.trendPage")}
              value={offset}
              onChange={(value) => setOffset(Number(value))}
            >
              {Array.from({ length: Math.ceil(rows.length / PAGE_SIZE) }, (_, index) => {
                const start = index * PAGE_SIZE;
                return (
                  <option key={start} value={start}>
                    {`${start + 1}–${Math.min(start + PAGE_SIZE, rows.length)} / ${rows.length}`}
                  </option>
                );
              })}
            </Select>
            <Button
              disabled={offset + PAGE_SIZE >= rows.length}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              {t("logs.nextPage")}
            </Button>
          </Cluster>
        ) : undefined
      }
    >
      <Segmented
        label={t("dash.trendTableMode")}
        value={mode}
        onChange={setMode}
        options={[
          { value: "summary", label: t("dash.summary") },
          { value: "tokens", label: t("dash.usageDetails") },
        ]}
      />
      <Table
        key={offset}
        className={s.data}
        columns={columns}
        rows={rows.slice(offset, offset + PAGE_SIZE)}
        rowKey={(row) => text(row.bucket ?? row.date)}
        label={t("dash.trendData")}
        cardBelow={720}
      />
    </Drawer>
  );
}

type WindowRange = { rows: RecordValue[]; start: number; end: number };

/** Each column is a recorded bucket. On incomplete series, preserve the actual
 * distance between observations and never connect across a missing interval. */
function project(rows: RecordValue[], step: number, width: number, mode: string, partial: boolean) {
  const first = number(rows[0]?.bucket);
  const last = number(rows.at(-1)?.bucket);
  const timed = first !== null && last !== null && last > first;
  const span = width - LEFT - INSET;
  const xs = rows.map((row, i) => {
    if (rows.length === 1) return LEFT + span / 2;
    const bucket = number(row.bucket);
    const fraction =
      timed && bucket !== null ? (bucket - first) / (last - first) : i / (rows.length - 1);
    return LEFT + fraction * span;
  });
  const peaks: Record<string, number> = {};
  let errors = 0;
  let errorsKnown = true;
  for (const row of rows) {
    const failures = number(row.error);
    if (failures === null) errorsKnown = false;
    else if (failures > 0) errors++;
    for (const { key } of METRICS) {
      const value = number(row[key]);
      if (value !== null && (peaks[key] === undefined || value > peaks[key])) peaks[key] = value;
    }
  }
  const compare = mode === "compare";
  const chosen = compare
    ? [REQUESTS, TOKENS, CREDIT]
    : mode === "requests" && errors
      ? [REQUESTS, FAILURES]
      : METRICS.filter(({ key }) => key === mode);
  const series = chosen.filter(({ key }) => peaks[key] !== undefined);
  const maximum = compare ? 100 : peaks[mode] || 1;
  const ticks = mode === "requests" && maximum < 4 ? maximum : 4;
  const ceiling = mode === "requests" ? Math.ceil(maximum / ticks) * ticks : maximum;
  const scale = Array.from({ length: ticks + 1 }, (_, i) => {
    const value = (ceiling * i) / ticks;
    return {
      y: BASE - ((BASE - TOP) * i) / ticks,
      label: compare ? `${value}%` : compact(value),
    };
  });
  const traces = series.map(({ key, label, color }) => {
    const limit = compare ? peaks[key] || 1 : ceiling;
    let path = "";
    let continuous = false;
    let previous: number | null = null;
    const dots: number[] = [];
    const ys = rows.map((row, i) => {
      const value = number(row[key]);
      if (value === null) {
        continuous = false;
        return null;
      }
      const bucket = number(row.bucket);
      const adjacent = bucket !== null && previous !== null ? bucket - previous <= step : !partial;
      const y = BASE - ((BASE - TOP) * value) / limit;
      const join = continuous && adjacent;
      path += `${join ? "L" : "M"}${xs[i].toFixed(1)},${y.toFixed(1)}`;
      // Isolated measurements still need a marker on dense charts.
      if (rows.length <= 62 || !join) dots.push(i);
      continuous = true;
      previous = bucket;
      return y;
    });
    return { key, label, color, path, dots, ys };
  });
  return {
    xs,
    traces,
    scale,
    errors: errorsKnown && rows.length ? errors : null,
    tolerance: timed ? (span * step) / (last - first) / 2 : 30,
  };
}

function nearest(xs: number[], x: number) {
  let low = 0;
  let high = xs.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (x > (xs[mid] + xs[mid + 1]) / 2) low = mid + 1;
    else high = mid;
  }
  return low;
}

function axisDate(value: unknown, narrow: boolean) {
  const date = text(value);
  return narrow ? date.replace(/^\d{4}-/, "") : date;
}

function Chart({
  rows,
  step,
  partial,
  mode,
  onZoom,
}: {
  rows: RecordValue[];
  step: number;
  partial: boolean;
  mode: string;
  onZoom: (factor: number, anchor?: number) => void;
}) {
  const t = useT();
  const id = useId();
  const wrap = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  const [selection, setSelection] = useState<{ rows: RecordValue[]; index: number } | null>(null);
  const active = selection?.rows === rows ? selection.index : null;
  const selected = active === null ? null : rows[active];
  useEffect(() => {
    const element = wrap.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(220, Math.round(entry.contentRect.width))),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const { xs, traces, scale, tolerance, errors } = useMemo(
    () => project(rows, step, width, mode, partial),
    [rows, step, width, mode, partial],
  );
  const choose = (index: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, index));
    if (next !== active) setSelection({ rows, index: next });
  };
  const pointer = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width) return;
    const x = ((event.clientX - bounds.left) * width) / bounds.width;
    const index = nearest(xs, x);
    if (partial && Math.abs(xs[index] - x) > tolerance) setSelection(null);
    else choose(index);
  };
  const labels = Math.min(
    rows.length,
    Math.max(2, Math.floor((width - LEFT) / (step === HOUR ? 130 : 94))),
  );
  return (
    <>
      <div className={s.legend}>
        {traces.map(({ key, label, color }) => (
          <span key={key}>
            <i style={{ background: color }} />
            {t(label)}
          </span>
        ))}
        {mode === "compare" && <span>{t("dash.peakShare")}</span>}
        {mode === "requests" && errors !== null && (
          <span>{t("dash.errorBuckets", { n: errors })}</span>
        )}
        <span className={s.grain}>
          {step === HOUR ? t("dash.granularityHour") : t("dash.granularityDay")} · UTC
        </span>
      </div>
      <div className={s.frame} ref={wrap}>
        {!traces.length ? (
          <Empty title={t("dash.missingMetric")} />
        ) : (
          <svg
            viewBox={`0 0 ${width} ${HEIGHT}`}
            className={s.svg}
            role="img"
            tabIndex={0}
            aria-label={step === HOUR ? t("dash.usageTrend.hourly") : t("dash.usageTrend.daily")}
            aria-describedby={`${id}-hint${selected ? ` ${id}-tooltip` : ""}`}
            onPointerMove={pointer}
            onPointerDown={(e) => {
              e.currentTarget.focus({ preventScroll: true });
              pointer(e);
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== "touch") setSelection(null);
            }}
            onPointerCancel={() => setSelection(null)}
            onDoubleClick={() => onZoom(0)}
            onFocus={() => choose(0)}
            onBlur={() => setSelection(null)}
            onKeyDown={(e) => {
              if (e.ctrlKey || e.metaKey || e.altKey) return;
              if (e.key === "Escape") {
                setSelection(null);
                onZoom(0);
              } else if (["+", "=", "-"].includes(e.key)) {
                e.preventDefault();
                onZoom(e.key === "-" ? 2 : 0.5, number(selected?.bucket) ?? undefined);
              } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
                e.preventDefault();
                choose(
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? rows.length - 1
                      : (active ?? 0) + (e.key === "ArrowRight" ? 1 : -1),
                );
              }
            }}
          >
            {scale.map(({ y, label }) => (
              <g key={y}>
                <line x1={LEFT} y1={y} x2={width - INSET} y2={y} stroke="var(--line)" />
                <text x={LEFT - 8} y={y + 4} textAnchor="end">
                  {label}
                </text>
              </g>
            ))}
            {Array.from({ length: labels }, (_, i) => {
              const index = labels === 1 ? 0 : Math.round((i * (rows.length - 1)) / (labels - 1));
              const edge = labels > 1 && (i === 0 || i === labels - 1);
              if (!edge && labels > 1) {
                const space = step === HOUR ? 92 : 54;
                const prev = Math.round(((i - 1) * (rows.length - 1)) / (labels - 1));
                if (
                  xs[index] - xs[prev] < space ||
                  xs[index] - xs[0] < space * 1.5 ||
                  xs[rows.length - 1] - xs[index] < space * 1.5
                )
                  return null;
              }
              return (
                <text
                  key={index}
                  x={xs[index]}
                  y={BASE + 22}
                  textAnchor={edge ? (i === 0 ? "start" : "end") : "middle"}
                >
                  {axisDate(rows[index].date, width < 440 || labels > 2)}
                </text>
              );
            })}
            {traces.map(({ key, color, path, dots, ys }) => (
              <g key={key} data-series={key}>
                <path
                  data-series={key}
                  d={path}
                  stroke={color}
                  strokeWidth={key === "error" ? 1.5 : 2}
                  fill="none"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {dots.map((i) => (
                  <circle
                    key={i}
                    cx={xs[i]}
                    cy={ys[i] ?? undefined}
                    r={rows.length < 16 ? 3 : 2}
                    fill={color}
                  />
                ))}
              </g>
            ))}
            {active !== null && (
              <g aria-hidden="true">
                <line
                  x1={xs[active]}
                  x2={xs[active]}
                  y1={TOP}
                  y2={BASE}
                  stroke="var(--border-strong)"
                  strokeDasharray="3 4"
                />
                {traces.map(({ key, ys, color }) => {
                  const y = ys[active];
                  return (
                    y !== null && (
                      <circle
                        key={key}
                        cx={xs[active]}
                        cy={y}
                        r="5"
                        fill="var(--surface)"
                        stroke={color}
                        strokeWidth="2.5"
                      />
                    )
                  );
                })}
              </g>
            )}
          </svg>
        )}
        {selected && active !== null && (
          <div
            className={s.tooltip}
            id={`${id}-tooltip`}
            role="tooltip"
            aria-live="polite"
            style={{
              left: `${(xs[active] / width) * 100}%`,
              transform: `translateX(-${(xs[active] / width) * 100}%)`,
            }}
          >
            <strong>{text(selected.date)} · UTC</strong>
            <dl>
              {METRICS.map(({ key, label }) => (
                <div key={key}>
                  <dt>{t(label)}</dt>
                  <dd>{metric(selected[key])}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        <p className={s.visuallyHidden} id={`${id}-hint`}>
          {t("dash.trendHelp")}
        </p>
      </div>
    </>
  );
}

export function UsageTrend({
  rows,
  hourlyRows,
  hourlyPartial = false,
  granularity = "day",
  partial = false,
  requests,
  onNeedHourly,
}: {
  rows: RecordValue[];
  hourlyRows?: RecordValue[];
  hourlyPartial?: boolean;
  granularity?: string;
  partial?: boolean;
  requests?: number | null;
  onNeedHourly?: () => void;
}) {
  const t = useT();
  const [mode, setMode] = useState("requests");
  const [zoom, setZoom] = useState<WindowRange | null>(null);
  const [table, setTable] = useState<{ rows: RecordValue[]; hourly: boolean } | null>(null);
  const window = zoom?.rows === rows ? zoom : null;
  const start = number(rows[0]?.bucket);
  const last = number(rows.at(-1)?.bucket);
  const lastHour = number(hourlyRows?.at(-1)?.bucket);
  // A daily bucket starts at midnight. After zooming in, panning must still
  // reach the final day's remaining hours, not stop at 00:00.
  const end =
    last !== null && lastHour !== null && lastHour > last && lastHour < last + DAY
      ? lastHour
      : last;
  const timed = start !== null && end !== null && end > start;
  const full = timed ? end - start : 0;
  const span = window ? window.end - window.start : full;
  const daily = granularity !== "hour";
  const floor = daily && !hourlyRows?.length ? DAY : HOUR * 4;
  const useHours = daily && !!window && span <= 48 * HOUR && hourlyRows !== undefined;
  const step = daily && !useHours ? DAY : HOUR;
  const incomplete = useHours ? hourlyPartial : partial;
  const visible = useMemo(() => {
    if (!window) return rows;
    const source = useHours && hourlyRows ? hourlyRows : rows;
    return source.filter((row) => {
      const bucket = number(row.bucket);
      return bucket !== null && bucket >= window.start && bucket <= window.end;
    });
  }, [window, useHours, hourlyRows, rows]);
  const zoomBy = (factor: number, anchor?: number) => {
    if (!timed || full <= floor) return;
    if (!factor || span * factor >= full) {
      setZoom(null);
      return;
    }
    const next = Math.max(floor, span * factor);
    if (next === span) return;
    const center = anchor ?? (window?.start ?? start) + span / 2;
    const left = Math.max(start, Math.min(end - next, center - next / 2));
    setZoom({ rows, start: left, end: left + next });
    if (daily && !hourlyRows) onNeedHourly?.();
  };
  if (!rows.length)
    return (
      <Empty
        title={
          partial
            ? t("trend.partialRange")
            : requests === 0
              ? t("trend.emptyRange")
              : t("dash.missingTrend")
        }
      />
    );
  return (
    <div className={s.trend}>
      <Segmented
        size="sm"
        className={s.metrics}
        label={t("dash.chartMetric")}
        options={[
          { value: "requests", label: t("dash.requests") },
          { value: "total_tokens", label: "Token" },
          { value: "credit", label: "Credit" },
          { value: "compare", label: t("dash.compare") },
        ]}
        value={mode}
        onChange={setMode}
      />
      {incomplete && (
        <p className={s.warning} role="status">
          {t("dash.storagePartial")}
        </p>
      )}
      {!incomplete && requests === 0 && <p className={s.legend}>{t("trend.emptyRange")}</p>}
      {visible.length ? (
        <Chart rows={visible} step={step} partial={incomplete} mode={mode} onZoom={zoomBy} />
      ) : (
        <Empty title={incomplete ? t("trend.partialRange") : t("dash.missingTrend")} />
      )}
      {window && timed && (
        <input
          type="range"
          aria-label={t("dash.pan")}
          aria-valuetext={`${text(visible[0]?.date)} – ${text(visible.at(-1)?.date)} UTC`}
          className={s.pan}
          min={start}
          max={end - span}
          step="any"
          value={window.start}
          onChange={(e) => {
            const left = e.currentTarget.valueAsNumber;
            setZoom({ rows, start: left, end: left + span });
          }}
        />
      )}
      <div className={s.chartActions}>
        <Button
          size="sm"
          variant="ghost"
          disabled={!visible.length}
          onClick={() => setTable({ rows: visible, hourly: step === HOUR })}
        >
          {t("dash.trendData")}
        </Button>
        {full > floor && (
          <Cluster gap="1">
            {window && (
              <Button size="sm" variant="ghost" onClick={() => zoomBy(0)}>
                {t("dash.zoomReset")}
              </Button>
            )}
            <Button size="sm" disabled={!window} onClick={() => zoomBy(2)}>
              {t("dash.zoomOut")}
            </Button>
            <Button size="sm" disabled={span <= floor} onClick={() => zoomBy(0.5)}>
              {t("dash.zoomIn")}
            </Button>
          </Cluster>
        )}
      </div>
      <DrawerPresence>
        {table && (
          <TrendData rows={table.rows} hourly={table.hourly} onClose={() => setTable(null)} />
        )}
      </DrawerPresence>
    </div>
  );
}
