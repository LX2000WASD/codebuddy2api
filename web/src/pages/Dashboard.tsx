import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  api,
  errorMessage,
  list,
  metric,
  number,
  object,
  text,
  useResource,
  type RecordValue,
} from "../api";
import { activeModelCooldown, credentialHealthLabel, needsAttention } from "../credentialHealth";
import { t, useDateFormat, useT } from "../i18n";
import { changePercent, CostCards } from "../insights";
import {
  Badge,
  Button,
  Cluster,
  ConsoleLink,
  Drawer,
  DrawerPresence,
  Empty,
  ErrorNotice,
  Icon,
  Page,
  Panel,
  Select,
  Skeleton,
  Table,
  type TableColumn,
} from "../ui";
import { KpiCards, UsageTrend } from "../UsageOverview";
import { Fields, profileLabel } from "../values";
import s from "./Dashboard.module.scss";

export { Trend } from "../Trend";

function countedRows(value: unknown, field: string) {
  if (value == null) return [];
  const rows = list(value, field);
  if (rows.some((row) => number(row.requests) === null))
    throw new Error(t("dash.invalidCount", { field }));
  return rows;
}

type Snapshot = {
  summary: RecordValue;
  previous: RecordValue | null;
  series: RecordValue[];
  models: RecordValue[];
  profiles: RecordValue[];
  health: RecordValue;
  storage: RecordValue;
  range: RecordValue;
  config_notice: RecordValue | null;
  official_credits: unknown;
  generated_at: unknown;
  degraded: boolean;
};

function normalize(value: unknown): Snapshot {
  const d = object(value);
  return {
    summary: object(d.summary, t("dash.summary")),
    previous: d.previous == null ? null : object(d.previous, t("dash.previous")),
    series: countedRows(d.series, t("dash.chart")),
    models: countedRows(d.models, t("dash.modelRank")),
    profiles: countedRows(d.profiles, t("dash.profileUsage")),
    health: object(d.health ?? {}, t("dash.accounts")),
    storage: object(d.storage ?? {}, t("dash.storage")),
    range: object(d.range ?? {}, t("dash.window")),
    config_notice:
      d.config_notice == null ? null : object(d.config_notice, t("dash.configNoticeTitle")),
    official_credits: d.official_credits,
    generated_at: d.generated_at,
    degraded: d.degraded === true,
  };
}

const ACCOUNTS = "/dashboard/routing?section=credentials";
const PREVIEW_SIZE = 3;

function AccountRows({ rows }: { rows: RecordValue[] }) {
  const t = useT();
  const now = Date.now() / 1000;
  return (
    <ul className={s.healthList}>
      {rows.map((row, i) => {
        let cooling = 0;
        if (Array.isArray(row.cooldowns)) {
          for (const item of row.cooldowns) if (activeModelCooldown(item, now)) cooling++;
        }
        return (
          <li key={i} className={s.healthRow}>
            <div className={s.identity}>
              <strong>{text(row.name ?? row.filename)}</strong>
              <small>{profileLabel(text(row.profile))}</small>
            </div>
            <div className={s.state}>
              <Badge tone={needsAttention(row) ? "warn" : "neutral"}>
                {credentialHealthLabel(row)}
              </Badge>
              {cooling > 0 && <small>{t("dash.modelCooldowns", { n: cooling })}</small>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Accounts({ health }: { health?: RecordValue }) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  const snapshot = useMemo(() => {
    if (!Array.isArray(health?.credentials)) return null;
    const rows = list(health.credentials);
    // Prioritize actionable accounts without reordering the inventory or conflating
    // the enable switch with authentication, model eligibility or site availability.
    const preview: RecordValue[] = [];
    let attention = 0;
    let enabled: number | null = 0;
    for (const row of rows) {
      if (typeof row.enabled !== "boolean") enabled = null;
      else if (row.enabled && enabled !== null) enabled++;
      if (needsAttention(row)) {
        if (attention < PREVIEW_SIZE) {
          preview.splice(attention, 0, row);
          if (preview.length > PREVIEW_SIZE) preview.pop();
        }
        attention++;
      } else if (preview.length < PREVIEW_SIZE) preview.push(row);
    }
    return { rows, preview, enabled, attention };
  }, [health]);
  return (
    <Panel
      title={t("dash.accounts")}
      action={
        <ConsoleLink className={s.link} href={ACCOUNTS}>
          {t("dash.manageAccounts")} <Icon name="arrow" size="sm" />
        </ConsoleLink>
      }
    >
      <div className={s.accounts}>
        {snapshot ? (
          <>
            <div className={s.accountSummary}>
              <span>
                {snapshot.enabled === null
                  ? t("dash.accountsTotal", { n: metric(snapshot.rows.length) })
                  : t("dash.accountsEnabled", {
                      n: metric(snapshot.enabled),
                      total: metric(snapshot.rows.length),
                    })}
              </span>
              <ConsoleLink className={s.link} href={`${ACCOUNTS}&attention=1`}>
                {t("dash.accountAttention")}
                <strong className={snapshot.attention ? s.attention : undefined}>
                  {metric(snapshot.attention)}
                </strong>
                <Icon name="arrow" size="sm" />
              </ConsoleLink>
            </div>
            {snapshot.rows.length ? (
              <AccountRows rows={snapshot.preview} />
            ) : (
              <p className={s.note}>{t("dash.credentialHealthEmpty")}</p>
            )}
          </>
        ) : health && Object.keys(health).length ? (
          <Fields data={health} />
        ) : (
          <p className={s.note}>{t("dash.accountsUnknown")}</p>
        )}
        <div className={s.accountActions}>
          <ConsoleLink className={s.link} href="/dashboard/routing">
            {t("dash.routes")} <Icon name="arrow" size="sm" />
          </ConsoleLink>
          {snapshot && snapshot.rows.length > PREVIEW_SIZE && (
            <Button size="sm" onClick={() => setShowAll(true)}>
              {t("dash.allAccounts")}
            </Button>
          )}
        </div>
      </div>
      <DrawerPresence>
        {showAll && snapshot && (
          <Drawer
            title={t("dash.allAccounts")}
            closeLabel={t("common.closeDrawer")}
            onClose={() => setShowAll(false)}
          >
            <AccountRows rows={snapshot.rows} />
          </Drawer>
        )}
      </DrawerPresence>
    </Panel>
  );
}

function OfficialCredits({ value }: { value: unknown }) {
  const t = useT();
  const format = useDateFormat();
  if (value == null) return <p className={s.note}>{t("dash.balanceEmpty")}</p>;
  const entries = Object.entries(object(value));
  if (!entries.length) return <Empty title={t("dash.balanceSnapshotEmpty")} />;
  const rows = entries.map(([key, entry]) => {
    const row = object(entry);
    return {
      key,
      name: typeof row.name === "string" ? row.name : (key.split(/[\\/]/).at(-1) ?? key),
      credits: row.credits ? object(row.credits) : null,
      row,
    };
  });
  const columns: TableColumn<(typeof rows)[number]>[] = [
    { id: "name", header: t("dash.credentials"), cell: (row) => row.name },
    {
      id: "balance",
      header: t("dash.balance"),
      cell: (row) =>
        row.credits?.unlimited && row.credits?.enterprise
          ? t("dash.unlimited")
          : metric(row.credits?.credits ?? row.credits?.remaining),
    },
    {
      id: "sync",
      header: t("dash.syncStatus"),
      cell: ({ row }) =>
        row.error ? (
          <Badge tone="warn">{t("dash.status.syncError")}</Badge>
        ) : typeof row.fetched_at === "number" ? (
          format.dateTime(new Date(row.fetched_at * 1000))
        ) : (
          t("dash.syncTimeUnknown")
        ),
    },
  ];
  return (
    <Table columns={columns} rows={rows} rowKey={(row) => row.key} label={t("dash.balanceTitle")} />
  );
}

function Breakdown({ models, profiles }: Pick<Snapshot, "models" | "profiles">) {
  const t = useT();
  const total = profiles.reduce((sum, row) => sum + (number(row.requests) ?? 0), 0);
  const rows = [...models]
    .sort((a, b) => (number(b.requests) ?? -1) - (number(a.requests) ?? -1))
    .slice(0, 10)
    .map((row, index) => ({ row, rank: index + 1 }));
  const columns: TableColumn<(typeof rows)[number]>[] = [
    {
      id: "model",
      header: t("dash.models"),
      cell: ({ rank, row }) => (
        <>
          <span className={s.rank}>{rank}</span>
          {row.model ? text(row.model) : t("dash.unknownModel")}
        </>
      ),
    },
    { id: "requests", header: t("dash.requests"), cell: ({ row }) => metric(row.requests) },
    { id: "tokens", header: "Token", cell: ({ row }) => metric(row.total_tokens) },
    { id: "credit", header: "Credit", cell: ({ row }) => metric(row.credit) },
  ];
  return (
    <div className={s.breakdown}>
      <section>
        <h3>{t("dash.modelRank")}</h3>
        {rows.length ? (
          <Table
            columns={columns}
            rows={rows}
            rowKey={(item) => String(item.rank)}
            label={t("dash.modelRank")}
          />
        ) : (
          <Empty title={t("dash.modelRankEmpty")} />
        )}
      </section>
      <section>
        <h3>
          {t("dash.profileUsage")} · {t("dash.granularityByRequests")}
        </h3>
        {profiles.length ? (
          profiles.map((profile, i) => {
            const label = profileLabel(text(profile.profile));
            return (
              <div key={i} className={s.distribution}>
                <strong>{label}</strong>
                <span>{metric(profile.requests)}</span>
                <progress
                  max={total || 1}
                  value={number(profile.requests) ?? 0}
                  aria-label={`${label} ${t("dash.shareOfRequests")}`}
                />
              </div>
            );
          })
        ) : (
          <Empty title={t("dash.profileUsageEmpty")} />
        )}
      </section>
    </div>
  );
}

function share(part: number | null, total: number | null) {
  return part === null || total === null || total <= 0
    ? "—"
    : `${((part / total) * 100).toFixed(1)}%`;
}

function Tokens({ summary }: { summary: RecordValue }) {
  const t = useT();
  const total = number(summary.total_tokens);
  const input = number(summary.input_tokens);
  const output = number(summary.output_tokens);
  const read = number(summary.cache_read_tokens);
  const write = number(summary.cache_creation_tokens);
  const cached = read === null && write === null ? null : (read ?? 0) + (write ?? 0);
  return (
    <dl className={s.tokens}>
      <div>
        <dt>{t("dash.kpi.inputTokens")}</dt>
        <dd>{metric(input)}</dd>
        <dd>{t("dash.shareOf", { pct: share(input, total) })}</dd>
      </div>
      <div>
        <dt>{t("dash.kpi.outputTokens")}</dt>
        <dd>{metric(output)}</dd>
        <dd>{t("dash.shareOf", { pct: share(output, total) })}</dd>
        <dd>{t("dash.reasoningSub", { value: metric(summary.reasoning_tokens) })}</dd>
      </div>
      <div>
        <dt>{t("dash.kpi.cacheTokens")}</dt>
        <dd>{metric(cached)}</dd>
        <dd>{t("dash.cacheHitRate", { pct: share(read, input) })}</dd>
        <dd>
          {t("dash.cacheRead")} {metric(read)} · {t("dash.cacheWrite")} {metric(write)}
        </dd>
      </div>
    </dl>
  );
}

function Disclosure({
  title,
  overview,
  children,
  lazy = false,
}: {
  title: string;
  overview?: ReactNode;
  children: ReactNode;
  lazy?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={s.disclosure}
      onToggle={lazy ? (e) => setOpen(e.currentTarget.open) : undefined}
    >
      <summary>
        <strong>{title}</strong>
        {overview && <span className={s.overview}>{overview}</span>}
        <Icon name="chevron" size="sm" />
      </summary>
      {(!lazy || open) && <div className={s.detailsBody}>{children}</div>}
    </details>
  );
}

function Details({ data }: { data: Snapshot }) {
  const t = useT();
  const { summary, previous, range, series } = data;
  const change = changePercent(number(summary.credit), number(previous?.credit));
  return (
    <section className={s.details}>
      <Disclosure
        title={t("dash.usageDetails")}
        overview={
          <>
            {t("dash.kpi.totalTokens")} <strong>{metric(summary.total_tokens)}</strong>
          </>
        }
      >
        <Tokens summary={summary} />
      </Disclosure>
      <Disclosure
        title={t("cost.title")}
        overview={
          <>
            <span>{t("dash.kpi.credit")}</span>
            <strong>{metric(summary.credit)}</strong>
            <span>
              {t("dash.vsPrevious", {
                pct: change === null ? "—" : `${change >= 0 ? "+" : ""}${change.toFixed(1)}%`,
              })}
            </span>
          </>
        }
      >
        <p className={s.note}>{t("cost.hint")}</p>
        <CostCards
          summary={summary}
          series={series}
          range={range}
          partial={range?.partial === true}
        />
      </Disclosure>
      <Disclosure title={t("dash.breakdown")} lazy>
        <Breakdown models={data.models ?? []} profiles={data.profiles ?? []} />
      </Disclosure>
      <Disclosure title={t("dash.balanceTitle")} lazy>
        <p className={s.note}>{t("dash.balanceNote")}</p>
        <OfficialCredits value={data.official_credits} />
      </Disclosure>
    </section>
  );
}

function ConfigNotice({ notice, onDismiss }: { notice: RecordValue; onDismiss: () => void }) {
  const t = useT();
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const items = list(notice.items, t("dash.configNoticeTitle"));
  const keys = items.map((item) => text(item.key)).join("、");
  const command = text(notice.command);
  const count = number(notice.count) ?? items.length;
  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };
  return (
    <div className={s.notice} role="status">
      <Icon name="alert" size="sm" />
      <details className={s.config}>
        <summary>
          <strong>{t("dash.configNoticeTitle")}</strong>
          <span>{t("dash.configNoticeDetails", { count })}</span>
          <Icon name="chevron" size="sm" />
        </summary>
        <p>{t("dash.configNoticeBody", { count, keys })}</p>
        <code className={s.command}>{command}</code>
        <Cluster gap="2">
          <Button size="sm" onClick={() => void copyCommand()}>
            {copy === "copied" ? t("dash.configNoticeCopied") : t("dash.configNoticeCopy")}
          </Button>
          {copy === "failed" && <span>{t("dash.copyFailed")}</span>}
        </Cluster>
      </details>
      <Button size="sm" variant="ghost" onClick={onDismiss}>
        {t("dash.configNoticeDismiss")}
      </Button>
    </div>
  );
}

function ConfigNoticeConfirm({
  notice,
  onClose,
  onDismissed,
}: {
  notice: RecordValue;
  onClose: () => void;
  onDismissed: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = number(notice.count) ?? list(notice.items).length;
  return (
    <Drawer
      title={t("dash.configNoticeConfirmTitle")}
      onClose={onClose}
      dismissDisabled={busy}
      closeLabel={t("common.closeDrawer")}
      footer={
        <Cluster gap="2">
          <Button disabled={busy} onClick={onClose}>
            {t("dash.configNoticeCancel")}
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              void api
                .post("/config-notice/dismiss", {})
                .then(() => onDismissed())
                .catch((err: unknown) => setError(errorMessage(err)))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? t("dash.configNoticeConfirming") : t("dash.configNoticeConfirm")}
          </Button>
        </Cluster>
      }
    >
      <div className={s.notice}>
        <Icon name="alert" size="sm" />
        <div>
          <strong>{t("dash.configNoticeConfirmStrong", { count })}</strong>
          <p>{t("dash.configNoticeConfirmBody", { count })}</p>
        </div>
      </div>
      <ErrorNotice message={error} />
    </Drawer>
  );
}

type Hourly = { rows: RecordValue[]; partial: boolean };

function normalizeHours(value: unknown): Hourly {
  const d = object(value);
  return {
    rows: countedRows(d.series, t("dash.chart")),
    partial: object(d.range ?? {}, t("dash.window")).partial === true,
  };
}

// Mount this resource only after an explicit zoom. An hourly response can exceed 1 MB.
function HourlyBuckets({ days, onLoad }: { days: string; onLoad: (data: Hourly) => void }) {
  const t = useT();
  const hourly = useResource(`/dashboard?days=${days}&granularity=hour`, normalizeHours);
  useEffect(() => {
    if (hourly.data) onLoad(hourly.data);
  }, [hourly.data, onLoad]);
  if (hourly.loading)
    return (
      <p role="status" className={s.note}>
        {t("dash.hourlyLoading")}
      </p>
    );
  return (
    <ErrorNotice
      message={hourly.error ? t("dash.hourlyFailed", { message: hourly.error }) : null}
      retry={{ label: t("common.retry"), onClick: hourly.reload }}
    />
  );
}

function Trends({ data, days }: { data: Snapshot; days: string }) {
  const t = useT();
  const grain = data.range?.granularity === "hour" ? "hour" : "day";
  const [detail, setDetail] = useState<{ series: RecordValue[]; hourly?: Hourly } | null>(null);
  const { series } = data;
  const request = useCallback(() => setDetail({ series }), [series]);
  const receive = useCallback((hourly: Hourly) => setDetail({ series, hourly }), [series]);
  // Refreshes and range changes invalidate the zoom along with its hourly projection.
  const wanted = detail?.series === series && grain !== "hour";
  return (
    <Panel
      title={t("dash.chart")}
      action={
        <ConsoleLink className={s.link} href="/dashboard/usage">
          {t("nav.trends")} <Icon name="arrow" size="sm" />
        </ConsoleLink>
      }
    >
      <UsageTrend
        rows={series}
        hourlyRows={wanted ? detail?.hourly?.rows : undefined}
        hourlyPartial={wanted && detail?.hourly?.partial}
        granularity={grain}
        partial={data.range?.partial === true}
        requests={number(data.summary.requests)}
        onNeedHourly={grain === "day" && !wanted ? request : undefined}
      />
      {wanted && <HourlyBuckets days={days} onLoad={receive} />}
    </Panel>
  );
}

export function Dashboard() {
  const t = useT();
  const format = useDateFormat();
  const [days, setDays] = useState("7");
  const [granularity, setGranularity] = useState("auto");
  const [noticeHidden, setNoticeHidden] = useState(false);
  const [confirmingNotice, setConfirmingNotice] = useState(false);
  const resource = useResource(`/dashboard?days=${days}&granularity=${granularity}`, normalize);
  const d = resource.data;
  return (
    <Page
      className={s.page}
      title={t("dash.runtime")}
      actions={
        <div className={s.filters}>
          <Select label={t("dash.range")} value={days} onChange={setDays}>
            {["1", "7", "30", "90"].map((n) => (
              <option value={n} key={n}>
                {t("dash.lastNDays", { n })}
              </option>
            ))}
          </Select>
          <Select label={t("dash.granularity")} value={granularity} onChange={setGranularity}>
            <option value="auto">{t("dash.granularityAuto")}</option>
            <option value="hour">{t("dash.granularityHour")}</option>
            <option value="day">{t("dash.granularityDay")}</option>
          </Select>
          <Button
            icon={<Icon name="refresh" size="sm" spin={resource.refreshing} />}
            aria-label={t("dash.refresh")}
            title={t("dash.refresh")}
            disabled={resource.refreshing}
            onClick={resource.reload}
          >
            <span className={s.refreshText}>{t("dash.refresh")}</span>
          </Button>
        </div>
      }
    >
      {resource.loading && (
        <>
          <Skeleton variant="card" label={t("common.loading")} />
          <Skeleton variant="chart" label={t("dash.chart")} />
        </>
      )}
      <ErrorNotice
        message={resource.error}
        retry={{ label: t("common.retry"), onClick: resource.reload }}
      />
      {!d && resource.error && (
        <Cluster gap="4">
          <ConsoleLink className={s.link} href={ACCOUNTS}>
            {t("dash.manageAccounts")} <Icon name="arrow" size="sm" />
          </ConsoleLink>
          <ConsoleLink className={s.link} href="/dashboard/routing">
            {t("dash.routes")} <Icon name="arrow" size="sm" />
          </ConsoleLink>
        </Cluster>
      )}
      {d?.config_notice && !noticeHidden && (
        <ConfigNotice notice={d.config_notice} onDismiss={() => setConfirmingNotice(true)} />
      )}
      <DrawerPresence>
        {confirmingNotice && d?.config_notice && (
          <ConfigNoticeConfirm
            notice={d.config_notice}
            onClose={() => setConfirmingNotice(false)}
            onDismissed={() => {
              setNoticeHidden(true);
              setConfirmingNotice(false);
            }}
          />
        )}
      </DrawerPresence>
      {d && (
        <>
          {(d.degraded || d.storage?.degraded === true) && (
            <div className={s.notice} role="alert">
              <Icon name="alert" size="sm" />
              {t("dash.storageDegraded")}
            </div>
          )}
          {d.summary && <KpiCards summary={d.summary} previous={d.previous} range={d.range} />}
          <div className={s.grid}>
            {d.summary && d.series ? (
              <Trends data={d} days={days} />
            ) : (
              <Empty title={t("dash.missingTrend")} />
            )}
            <Accounts health={d.health} />
          </div>
          {d.summary && d.series && <Details data={d} />}
          {d.generated_at != null && (
            <p className={s.updated}>
              {t("dash.updatedAt")}{" "}
              {typeof d.generated_at === "number"
                ? format.dateTime(new Date(d.generated_at * 1000))
                : text(d.generated_at)}
            </p>
          )}
        </>
      )}
    </Page>
  );
}
