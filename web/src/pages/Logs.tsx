import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
import {
  Badge,
  Button,
  ClearLogs,
  Cluster,
  ConsoleLink,
  Drawer,
  DrawerPresence,
  Empty,
  ErrorNotice,
  Field,
  Icon,
  Input,
  Page,
  RefreshIcon,
  SearchInput,
  Segmented,
  Select,
  Skeleton,
  Stack,
  Table,
  Toolbar,
  nextSort,
  sortRows,
  useUrlParams,
  writeUrlParams,
  type UrlParams,
  type SkeletonCell,
  type SortValue,
  type TableColumn,
  type TableSort,
} from "../ui";
import { Outcome, ToolFailure, toolErrorCode } from "../requestDiagnostics";
import { RequestTrace } from "../traceView";
import { Fields, eventActionLabel, eventKindLabel, profiles, webToolLabel } from "../values";
import { serverToolSummary } from "../serverTools";
import {
  CreditAction,
  CreditAmount,
  CreditFilters,
  CreditSource,
  accountName,
  creditChangeTypes,
  useAccountNames,
} from "../CreditChanges";
import { t, useDateFormat, useT } from "../i18n";
import s from "./Logs.module.scss";

type Kind = "request" | "runtime" | "admin" | "credit";
type Names = Record<string, string>;
type KeyLabel = (id: unknown) => string;

function normalize(value: unknown) {
  const data = object(value);
  if (typeof data.has_more !== "boolean" || (data.has_more && typeof data.next_cursor !== "string"))
    throw new Error(t("logs.pageIncomplete"));
  return {
    items: list(data.items),
    next_cursor: typeof data.next_cursor === "string" ? data.next_cursor : null,
    has_more: data.has_more,
    degraded: data.degraded === true,
  };
}

const emptyFilters = {
  model: "",
  credential: "",
  profile: "",
  status: "",
  client_ip: "",
  api_key: "",
  type: "",
  search: "",
  since: "",
  until: "",
};
type Filters = typeof emptyFilters;
const statuses = ["error", "429", "success", "cancelled"] as const;

// Keep the decimal string for the API: Date only represents milliseconds and a round trip
// through it would move either end of the dashboard's inclusive request window.
function boundary(value: string | null) {
  return value && /^\d+(?:\.\d+)?$/.test(value) && Number(value) <= 8_640_000_000_000 ? value : "";
}

function readFilters(url: UrlParams, kind: Kind) {
  const values = { ...emptyFilters, search: url.get("search") ?? "" };
  if (kind === "request" || kind === "credit") values.credential = url.get("credential") ?? "";
  if (kind === "request") {
    values.model = url.get("model") ?? "";
    values.client_ip = url.get("client_ip") ?? "";
    values.api_key = url.get("api_key") ?? "";
    values.profile = profiles.find((value) => value === url.get("profile")) ?? "";
    values.status = statuses.find((value) => value === url.get("status")) ?? "";
    const since = boundary(url.get("since"));
    const until = boundary(url.get("until"));
    if (!since || !until || Number(since) <= Number(until)) {
      values.since = since;
      values.until = until;
    }
  } else if (kind === "credit") {
    values.type = creditChangeTypes.find((value) => value === url.get("type")) ?? "";
  }
  return values;
}

function FilterTag({
  label,
  value,
  onRemove,
}: {
  label: string;
  value: string;
  onRemove: () => void;
}) {
  const t = useT();
  const description = useId();
  return (
    <Button
      size="sm"
      aria-label={t("logs.removeFilter", { filter: label })}
      aria-describedby={description}
      onClick={onRemove}
    >
      <span id={description} className={s.filterValue}>
        {value}
      </span>
      <Icon name="close" size="xs" />
    </Button>
  );
}

function TimeWindow({ filters, onRemove }: { filters: Filters; onRemove: () => void }) {
  const t = useT();
  const { date } = useDateFormat();
  const format = (seconds: string) => {
    const [whole, fraction] = seconds.split(".");
    const time = new Date(Number(whole) * 1000);
    const clock = [time.getHours(), time.getMinutes(), time.getSeconds()]
      .map((part) => String(part).padStart(2, "0"))
      .join(":");
    return `${date(time)} ${clock}${fraction ? `.${fraction}` : ""}`;
  };
  const { since, until } = filters;
  const value = since
    ? until
      ? t("logs.range", { start: format(since), end: format(until) })
      : t("logs.since", { start: format(since) })
    : t("logs.until", { end: format(until) });
  return <FilterTag label={t("logs.timeRange")} value={value} onRemove={onRemove} />;
}

function KeyFilter({
  value,
  items,
  keyNames,
  keyLabel,
  onChange,
}: {
  value: string;
  items?: RecordValue[];
  keyNames: Names | null;
  keyLabel: KeyLabel;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const options = useMemo(() => {
    const ids = new Set(Object.keys(keyNames ?? {}));
    if (value) ids.add(value);
    for (const item of items ?? []) {
      if (typeof item.api_key === "string" && item.api_key) ids.add(item.api_key);
    }
    return Array.from(ids);
  }, [value, items, keyNames]);
  return (
    <Select label={t("logs.filter.apiKey")} value={value} onChange={onChange}>
      <option value="">{t("logs.allApiKeys")}</option>
      {options.map((id) => (
        <option key={id} value={id}>
          {keyLabel(id)}
        </option>
      ))}
    </Select>
  );
}

function LogFilters({
  kind,
  filters,
  items,
  names,
  keyNames,
  keyLabel,
}: {
  kind: Kind;
  filters: Filters;
  items?: RecordValue[];
  names: Names;
  keyNames: Names | null;
  keyLabel: KeyLabel;
}) {
  const t = useT();
  const advancedId = useId();
  const [expanded, setExpanded] = useState(false);
  const [composing, setComposing] = useState(false);
  // Only edits belonging to this URL may be committed. Back/forward discards an unsent
  // draft without remounting a focused input or updating the table on every keystroke.
  const [edit, setEdit] = useState<{ base: Filters; draft: Filters } | null>(null);
  const draft = edit?.base === filters ? edit.draft : filters;
  const apply = (patch: Partial<Filters>) => {
    setEdit(null);
    writeUrlParams({ ...draft, ...patch, cursor: null });
  };
  const changeText = (key: keyof Filters, value: string) => {
    if (!value && !composing) apply({ [key]: "" });
    else setEdit({ base: filters, draft: { ...draft, [key]: value } });
  };
  useEffect(() => {
    if (draft === filters || composing) return;
    const timer = setTimeout(() => writeUrlParams({ ...draft, cursor: null }), 450);
    return () => clearTimeout(timer);
  }, [draft, filters, composing]);

  const request = kind === "request";
  const hidden =
    request &&
    !expanded &&
    (filters.credential || filters.client_ip || filters.api_key || filters.profile);
  const windowed = filters.since || filters.until;
  const account = draft.credential;
  return (
    <form
      role="search"
      className={s.filters}
      autoComplete="off"
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onSubmit={(event) => {
        event.preventDefault();
        if (!composing) apply({});
      }}
      onKeyDown={(event) => {
        // Multi-input forms don't submit implicitly. An IME's Enter only selects text.
        if (
          event.key === "Enter" &&
          event.target instanceof HTMLInputElement &&
          !event.nativeEvent.isComposing &&
          !composing
        ) {
          event.preventDefault();
          apply({});
        }
      }}
    >
      <div className={s.primary} data-kind={kind}>
        <div className={s.query}>
          <SearchInput
            className={s.search}
            aria-label={t("logs.filter.search")}
            placeholder={t(request ? "logs.searchRequests" : "logs.placeholder.search")}
            value={draft.search}
            onChange={(value) => changeText("search", value)}
          />
          {request && (
            <Input
              className={s.model}
              aria-label={t("logs.filter.model")}
              placeholder={t("logs.placeholder.model")}
              value={draft.model}
              onChange={(event) => changeText("model", event.target.value)}
            />
          )}
        </div>
        {request && (
          <>
            <Segmented
              className={s.statuses}
              label={t("logs.filter.status")}
              value={draft.status}
              onChange={(value) => apply({ status: value })}
              options={[
                { value: "", label: t("logs.statusAll") },
                ...statuses.map((value) => ({
                  value,
                  label: value === "429" ? "429" : t(`logs.outcome.${value}`),
                  title: value === "429" ? t("logs.http429") : undefined,
                })),
              ]}
            />
            <Button
              aria-controls={expanded ? advancedId : undefined}
              aria-expanded={expanded}
              onClick={() => {
                if (expanded && draft !== filters) apply({});
                setExpanded(!expanded);
              }}
            >
              {t(expanded ? "logs.hideFilters" : "logs.moreFilters")}
              <Icon name="chevron" size="sm" className={s.chevron} />
            </Button>
          </>
        )}
        {kind === "credit" && (
          <CreditFilters
            credential={account}
            type={draft.type}
            names={
              account && !Object.hasOwn(names, account)
                ? { ...names, [account]: accountName(names, account) }
                : names
            }
            onChange={apply}
          />
        )}
        {Object.values(draft).some(Boolean) && (
          <Button variant="ghost" onClick={() => apply(emptyFilters)}>
            {t("common.clearFilters")}
          </Button>
        )}
      </div>
      {request && expanded && (
        <div className={s.advanced} id={advancedId}>
          <Field label={t("logs.accountId")}>
            <Input
              aria-label={t("logs.filter.credential")}
              placeholder={t("logs.placeholder.credential")}
              value={draft.credential}
              onChange={(event) => changeText("credential", event.target.value)}
            />
          </Field>
          <Field label={t("logs.placeholder.clientIp")}>
            <Input
              aria-label={t("logs.filter.clientIp")}
              value={draft.client_ip}
              onChange={(event) => changeText("client_ip", event.target.value)}
            />
          </Field>
          <Field label={t("logs.col.apiKey")}>
            <KeyFilter
              value={draft.api_key}
              items={items}
              keyNames={keyNames}
              keyLabel={keyLabel}
              onChange={(api_key) => apply({ api_key })}
            />
          </Field>
          <Field label={t("logs.profile")}>
            <Select
              label={t("logs.filter.profile")}
              value={draft.profile}
              onChange={(profile) => apply({ profile })}
            >
              <option value="">{t("logs.allProfiles")}</option>
              {profiles.map((profile) => (
                <option key={profile}>{profile}</option>
              ))}
            </Select>
          </Field>
        </div>
      )}
      {(windowed || hidden) && (
        <Cluster>
          {windowed && (
            <TimeWindow filters={filters} onRemove={() => apply({ since: "", until: "" })} />
          )}
          {hidden &&
            (
              [
                ["credential", t("logs.accountId")],
                ["client_ip", t("logs.placeholder.clientIp")],
                ["api_key", t("logs.col.apiKey")],
                ["profile", t("logs.profile")],
              ] as const
            ).map(([field, label]) =>
              filters[field] ? (
                <FilterTag
                  key={field}
                  label={label}
                  value={`${label}: ${field === "api_key" ? keyLabel(filters[field]) : filters[field]}`}
                  onRemove={() => apply({ [field]: "" })}
                />
              ) : null,
            )}
        </Cluster>
      )}
    </form>
  );
}

function ServerToolSummary({ attempts }: { attempts: RecordValue[] }) {
  const t = useT();
  const summary = serverToolSummary(attempts);
  if (!summary) return null;
  const timed = attempts.every(
    (attempt) => attempt.stage !== "server_tool" || number(attempt.duration_ms) !== null,
  );
  return (
    <div role="group" aria-label={t("logs.tool.summary")}>
      <div className={s.tools}>
        {(
          [
            [t("logs.tool.searches"), metric(summary.search), false],
            [t("logs.tool.fetches"), metric(summary.fetch), false],
            [t("logs.tool.failed"), metric(summary.failed), summary.failed > 0],
            [t("logs.tool.time"), timed ? duration(summary.durationMs) : "—", false],
          ] as const
        ).map(([label, value, failed]) => (
          <div key={label}>
            <small>{label}</small>
            {failed ? <Badge tone="bad">{value}</Badge> : <strong>{value}</strong>}
          </div>
        ))}
      </div>
      {summary.truncated && <small>{t("logs.tool.truncated")}</small>}
    </div>
  );
}

function duration(ms: unknown) {
  return number(ms) === null ? "—" : `${metric(ms)} ms`;
}

const resultFields: Record<string, true> = {
  attempts: true,
  response_state: true,
  error_code: true,
  tool_reason: true,
};

function RequestDetail({
  item,
  loading,
  error,
  retry,
  onClose,
}: {
  item: RecordValue;
  loading: boolean;
  error: string | null;
  retry: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [showFields, setShowFields] = useState(false);
  const tool = item.outcome === "error" ? toolErrorCode(item.error_code) : null;
  const streamError =
    item.outcome === "error" &&
    item.status_code === 200 &&
    (item.streaming === true || item.response_state === "partial");
  const attempts = useMemo(
    () => (Array.isArray(item.attempts) ? list(item.attempts) : []),
    [item.attempts],
  );
  return (
    <>
      <section className={s.result} aria-label={t("logs.result")}>
        <Cluster gap="3">
          <Outcome value={item.outcome} state={item.response_state} tool={tool} />
          {!streamError && item.status_code != null && <span>HTTP {text(item.status_code)}</span>}
          <span>
            {t("logs.col.duration")} <strong>{duration(item.duration_ms)}</strong>
          </span>
        </Cluster>
        {streamError && <span>{t("logs.response.opened")}</span>}
        {tool ? (
          <>
            <div className={s.errorCode}>
              <ToolFailure code={tool} reason={item.tool_reason} detailed />
            </div>
            <span>{t("logs.response.discard")}</span>
          </>
        ) : typeof item.error_code === "string" && item.error_code ? (
          <div className={s.errorCode}>
            {t("logs.errorCode")} <code>{item.error_code}</code>
          </div>
        ) : null}
        <dl className={s.identity}>
          <dt>{t("logs.requestId")}</dt>
          <dd>
            <code>{text(item.id)}</code>
          </dd>
          <dt>{t("logs.model")}</dt>
          <dd>
            {text(item.model ?? item.public_model)}
            {item.upstream_model && item.upstream_model !== item.model ? (
              <>
                {" "}
                <Icon name="arrow" size="xs" /> {text(item.upstream_model)}
              </>
            ) : null}
          </dd>
          {item.credential ? (
            <>
              <dt>{t("logs.accountId")}</dt>
              <dd>
                <code>{text(item.credential)}</code>
              </dd>
            </>
          ) : null}
        </dl>
        <Cluster className={s.destinations} gap="4">
          <ConsoleLink href="/dashboard/routing?section=credentials" onClick={onClose}>
            {t("logs.inspectAccounts")} <Icon name="arrow" size="sm" />
          </ConsoleLink>
          <ConsoleLink href="/dashboard/routing">
            {t("logs.inspectRoutes")} <Icon name="arrow" size="sm" />
          </ConsoleLink>
        </Cluster>
      </section>
      {loading ? (
        <p role="status">{t("logs.detailLoading")}</p>
      ) : (
        <>
          <ErrorNotice
            message={error}
            retry={
              typeof item.id === "string" ? { label: t("common.retry"), onClick: retry } : undefined
            }
          />
          {(!error || attempts.length > 0) && (
            <section className={s.attempts}>
              <h3>{t("logs.attempts")}</h3>
              <ServerToolSummary attempts={attempts} />
              <RequestTrace attempts={attempts} requestMs={item.duration_ms} />
            </section>
          )}
          <details
            className={s.fields}
            onToggle={(event) => setShowFields(event.currentTarget.open)}
          >
            <summary>{t("logs.requestFields")}</summary>
            {showFields && (
              <Fields
                data={Object.fromEntries(
                  Object.entries(item).filter(([key]) => !Object.hasOwn(resultFields, key)),
                )}
              />
            )}
          </details>
        </>
      )}
    </>
  );
}

function RequestSubject({ item }: { item: RecordValue }) {
  const t = useT();
  const toolModel = webToolLabel(item.model);
  const tools = serverToolSummary(item.attempts);
  return (
    <>
      <strong title={toolModel && text(item.model)}>
        {toolModel ? t(toolModel) : text(item.model)}
      </strong>
      <span className={s.meta}>
        {text(item.profile)}
        {(item.protocol === "images" || item.protocol === "videos") && (
          <Badge>
            {t(item.protocol === "images" ? "val.protocol.images" : "val.protocol.videos")}
          </Badge>
        )}
        {tools && (
          <Badge tone={tools.failed ? "bad" : "neutral"}>
            {t("logs.tool.badge", { n: tools.truncated ? `${tools.total}+` : tools.total })}
          </Badge>
        )}
      </span>
    </>
  );
}

// Event IDs can repeat on a cursor page. Keep the position out of the audit payload
// and attach it before sorting, so a sort does not change the identity of a row.
type LogRow = { key: string; item: RecordValue };
const sortValues: Record<string, SortValue<LogRow>> = {
  time: ({ item }) => number(item.started_at) ?? undefined,
  duration: ({ item }) => number(item.duration_ms) ?? undefined,
  tokens: ({ item }) => number(item.total_tokens) ?? undefined,
};

const LogTable = memo(function LogTable({
  items,
  kind,
  names,
  keyLabel,
  onOpen,
  sort,
  onSort,
}: {
  items: RecordValue[];
  kind: Kind;
  names: Names;
  keyLabel: KeyLabel;
  onOpen: (item: RecordValue) => void;
  sort: TableSort;
  onSort: (id: string) => void;
}) {
  const t = useT();
  const { dateTime } = useDateFormat();
  const rows = useMemo(
    () => items.map((item, index) => ({ item, key: `${index}:${text(item.id)}` })),
    [items],
  );
  const columns = useMemo<TableColumn<LogRow>[]>(() => {
    const result: TableColumn<LogRow>[] = [
      {
        id: "time",
        header: t("logs.col.time"),
        sortable: true,
        cell: ({ item }) => (
          <>
            {typeof item.started_at === "number"
              ? dateTime(new Date(item.started_at * 1000))
              : text(item.started_at)}
            <code className={s.secondary} title={text(item.id)}>
              {text(item.id)}
            </code>
          </>
        ),
      },
    ];
    const status: TableColumn<LogRow> = {
      id: "status",
      header: t("logs.col.status"),
      cell: ({ item }) => {
        const outcome = kind === "request" ? item.outcome : object(item.details ?? {}).outcome;
        const tool =
          kind === "request" && outcome === "error" ? toolErrorCode(item.error_code) : null;
        return (
          <>
            <span className={s.status}>
              <Outcome
                value={outcome ?? item.level ?? item.status}
                state={kind === "request" ? item.response_state : undefined}
                tool={tool}
              />
              {item.status_code != null && <span>HTTP {text(item.status_code)}</span>}
            </span>
            {tool ? (
              <span className={s.toolIssue}>
                <ToolFailure code={tool} reason={item.tool_reason} />
              </span>
            ) : item.error_code ? (
              <code className={s.secondary} title={text(item.error_code)}>
                {text(item.error_code)}
              </code>
            ) : null}
            {kind === "request" && (
              <span className={s.compactDuration}>{duration(item.duration_ms)}</span>
            )}
          </>
        );
      },
    };
    if (kind === "credit") {
      result.push(
        {
          id: "change",
          header: t("logs.col.changeAccount"),
          cell: ({ item }) => <CreditAction item={item} names={names} />,
        },
        {
          id: "amount",
          header: t("logs.col.changeAmount"),
          cell: ({ item }) => <CreditAmount item={item} />,
        },
        {
          id: "source",
          header: t("logs.col.changeSource"),
          cell: ({ item }) => <CreditSource item={item} />,
        },
      );
    } else if (kind === "request") {
      result.push(
        status,
        {
          id: "subject",
          header: t("logs.col.modelProfile"),
          cell: ({ item }) => <RequestSubject item={item} />,
        },
        {
          id: "duration",
          header: t("logs.col.duration"),
          sortable: true,
          secondary: true,
          cell: ({ item }) => duration(item.duration_ms),
        },
        {
          id: "apiKey",
          header: t("logs.keyIp"),
          secondary: true,
          cell: ({ item }) => (
            <>
              {keyLabel(item.api_key)}
              {item.client_ip ? <code className={s.secondary}>{text(item.client_ip)}</code> : null}
            </>
          ),
        },
        {
          id: "tokens",
          header: "Token / Credit",
          sortable: true,
          secondary: true,
          cell: ({ item }) => (
            <>
              {metric(item.total_tokens)}
              <span className={s.secondary}>{metric(item.credit)} Credit</span>
            </>
          ),
        },
      );
    } else {
      result.push(
        {
          id: "subject",
          header: t("logs.col.action"),
          cell: ({ item }) => {
            const action = eventActionLabel(item.action);
            const type = eventKindLabel(item.kind);
            return (
              <>
                <strong title={text(item.action)}>{action ? t(action) : text(item.action)}</strong>
                <span className={s.secondary} title={text(item.kind)}>
                  {type ? t(type) : text(item.kind)}
                </span>
              </>
            );
          },
        },
        status,
      );
    }
    result.push({
      id: "actions",
      header: t("logs.col.actions"),
      actions: true,
      cell: ({ item }) => (
        <Button size="sm" onClick={() => onOpen(item)}>
          {t("logs.viewDetail")}
        </Button>
      ),
    });
    return result;
  }, [kind, t, dateTime, names, keyLabel, onOpen]);
  return (
    <Table
      className={s.records}
      label={t("nav.logs")}
      columns={columns}
      rows={sortRows(rows, sortValues, sort)}
      rowKey={(row) => row.key}
      sort={sort}
      onSort={onSort}
    />
  );
});

const skeletonCells: Record<Kind, SkeletonCell[]> = {
  request: ["twoLine", "badge", "twoLine", "text", "twoLine", "twoLine", "badge"],
  runtime: ["twoLine", "twoLine", "badge", "badge"],
  admin: ["twoLine", "twoLine", "badge", "badge"],
  credit: ["twoLine", "twoLine", "badge", "text", "badge"],
};

export function Logs() {
  const url = useUrlParams();
  const tab = url.get("kind");
  const kind = tab === "admin" || tab === "runtime" || tab === "credit" ? tab : "request";
  return <LogList key={kind} kind={kind} url={url} />;
}

export function useLogDetail(kind: Kind) {
  const t = useT();
  const [detail, setDetail] = useState<RecordValue | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const detailRequest = useRef<AbortController | null>(null);
  useEffect(() => () => detailRequest.current?.abort(), []);
  const closeDetail = () => {
    detailRequest.current?.abort();
    detailRequest.current = null;
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  };
  const openDetail = useCallback(
    (item: RecordValue) => {
      detailRequest.current?.abort();
      detailRequest.current = null;
      setDetail(item);
      setDetailError(null);
      setDetailLoading(false);
      if (kind !== "request") return;
      if (typeof item.id !== "string") {
        setDetailError(t("logs.detailNeedsId"));
        return;
      }
      const controller = new AbortController();
      detailRequest.current = controller;
      setDetailLoading(true);
      void api
        .get<unknown>(`/logs/${encodeURIComponent(item.id)}`, { signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted) setDetail(object(res.data));
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) setDetailError(errorMessage(err));
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            detailRequest.current = null;
            setDetailLoading(false);
          }
        });
    },
    [kind, t],
  );
  const detailDrawer = (
    <DrawerPresence>
      {detail && (
        <Drawer
          title={t(kind === "request" ? "logs.detailTitle" : "logs.eventFields")}
          onClose={closeDetail}
          closeLabel={t("common.closeDrawer")}
        >
          {kind === "request" ? (
            <RequestDetail
              item={detail}
              loading={detailLoading}
              error={detailError}
              retry={() => openDetail(detail)}
              onClose={closeDetail}
            />
          ) : (
            <Fields data={detail} />
          )}
        </Drawer>
      )}
    </DrawerPresence>
  );
  return { openDetail, detailDrawer };
}

function LogList({ kind, url }: { kind: Kind; url: UrlParams }) {
  const t = useT();
  const filters = useMemo(() => readFilters(url, kind), [url, kind]);
  const names = useAccountNames(kind === "credit");
  const [page, setPage] = useState<{ filters: Filters; cursors: string[] }>({
    filters,
    cursors: [],
  });
  const cursors = page.filters === filters ? page.cursors : [];
  const [sort, setSort] = useState<TableSort>(null);
  const results = useRef<HTMLDivElement>(null);
  const goToPage = (next: string[]) => {
    setPage({ filters, cursors: next });
    // The mobile layout can be fifty records tall. Start each page at its first row.
    results.current?.focus({ preventScroll: true });
    results.current?.scrollIntoView?.({ block: "start" });
  };
  const onSort = useCallback((id: string) => setSort((current) => nextSort(current, id, true)), []);
  const { openDetail, detailDrawer } = useLogDetail(kind);
  const [clear, setClear] = useState(false);
  const [keyNames, setKeyNames] = useState<Names | null>(null);
  useEffect(() => {
    if (kind !== "request") return;
    const controller = new AbortController();
    void api
      .get<unknown>("/keys", { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        const rows = list(object(response.data).items);
        setKeyNames(
          Object.fromEntries(
            rows
              .filter((item) => typeof item.id === "string" && typeof item.name === "string")
              .map((item) => [item.id, item.name]),
          ),
        );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [kind]);
  const params = new URLSearchParams({ kind, limit: "50" });
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  if (cursors.length) params.set("cursor", cursors.at(-1)!);
  const resource = useResource(`/logs?${params.toString()}`, normalize);
  const items = resource.data?.items;
  const keyLabel = useCallback(
    (value: unknown) => {
      if (value == null || value === "") return t("logs.legacyApiKey");
      const id = text(value);
      if (id === "anonymous") return t("logs.anonymousApiKey");
      if (id === "admin-external") return t("logs.externalApiKey");
      if (!keyNames) return id;
      return Object.hasOwn(keyNames, id) ? keyNames[id] : t("logs.deletedApiKey", { id });
    },
    [keyNames, t],
  );
  const filtered = Object.values(filters).some(Boolean);
  const nextCursor = resource.data?.has_more && resource.data.next_cursor;
  return (
    <Page
      title={t("nav.logs")}
      actions={
        <>
          <Button
            icon={<RefreshIcon spinning={resource.refreshing} />}
            disabled={resource.refreshing}
            onClick={resource.reload}
          >
            {t("logs.refresh")}
          </Button>
          <Button variant="danger" onClick={() => setClear(true)}>
            {t("logs.clear")}
          </Button>
        </>
      }
    >
      <Stack gap="3" className={s.inspector}>
        <Segmented
          className={s.kinds}
          label={t("logs.logTypes")}
          value={kind}
          onChange={(value) => {
            if (value !== kind)
              writeUrlParams({
                ...emptyFilters,
                kind: value === "request" ? "" : value,
                cursor: null,
              });
          }}
          options={[
            { value: "request", label: t("logs.tab.request") },
            { value: "runtime", label: t("logs.tab.runtime") },
            { value: "admin", label: t("logs.kind.admin") },
            { value: "credit", label: t("logs.tab.credit") },
          ]}
        />
        <LogFilters
          kind={kind}
          filters={filters}
          items={items}
          names={names}
          keyNames={keyNames}
          keyLabel={keyLabel}
        />
        <div className={s.results} ref={results} tabIndex={-1}>
          <ErrorNotice
            message={resource.error}
            retry={{ label: t("common.retry"), onClick: resource.reload }}
          />
          {resource.data?.degraded && (
            <div role="alert">
              <Badge tone="warn">{t("logs.degraded")}</Badge>
            </div>
          )}
          {items?.length ? (
            <LogTable
              key={cursors.length}
              items={items}
              kind={kind}
              names={names}
              keyLabel={keyLabel}
              onOpen={openDetail}
              sort={sort}
              onSort={onSort}
            />
          ) : resource.loading ? (
            <Skeleton variant="table" label={t("common.loading")} cells={skeletonCells[kind]} />
          ) : !resource.error && !resource.data?.degraded ? (
            <Empty
              title={t(filtered ? "logs.noMatch" : "logs.empty")}
              tone={filtered ? "filtered" : "initial"}
            >
              {t(filtered ? "logs.adjustFilters" : "logs.emptyHint")}
            </Empty>
          ) : null}
        </div>
        {(!!items?.length || cursors.length > 0) && (
          <Toolbar split>
            <Cluster className={s.pageNumber}>
              <span aria-live="polite">{t("logs.page", { n: cursors.length + 1 })}</span>
              <span>{t("logs.perPage")}</span>
            </Cluster>
            <Cluster>
              <Button
                disabled={!cursors.length || resource.loading}
                onClick={() => goToPage(cursors.slice(0, -1))}
              >
                {t("logs.prevPage")}
              </Button>
              <Button
                disabled={!nextCursor || resource.loading}
                onClick={() => {
                  if (nextCursor) goToPage([...cursors, nextCursor]);
                }}
              >
                {t("logs.nextPage")}
              </Button>
            </Cluster>
          </Toolbar>
        )}
      </Stack>
      {detailDrawer}
      <DrawerPresence>
        {clear && (
          <ClearLogs
            onClose={() => setClear(false)}
            onDone={() => {
              setPage({ filters, cursors: [] });
              resource.reload();
            }}
          />
        )}
      </DrawerPresence>
    </Page>
  );
}
