import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { OAuth } from "../OAuth";
import {
  activeModelCooldown,
  authDeadline,
  credentialHealthLabel,
  credentialState,
  healthCauseLabel,
  needsAttention,
} from "../credentialHealth";
import { countdownText, useCoarseNow, useNow, useOptimisticOverrides } from "../hooks";
import { fusionMutate } from "../fusion/client";
import { Trial } from "../Trial";
import { TravelSummary } from "../Travel";
import { Buddy, buddyConfirmation } from "../Buddy";
import { GrowthTasks, describeGrowth, useGrowthJobs } from "../GrowthTasks";
import { JobBanner, ProgressBanner, type Job } from "../jobs";
import { BalanceExpiry, CreditsPanel } from "../CreditsPanel";
import { dateLabel, tokenExpiry } from "../credits";
import {
  api,
  compact,
  credentialResponse,
  errorMessage,
  list,
  metric,
  number,
  object,
  statusOf,
  text,
  useCredentialHistory,
  useResource,
  type Credential,
} from "../api";
import {
  Badge,
  Button,
  Dialog,
  Drawer,
  DrawerPresence,
  Empty,
  ErrorNotice,
  Field,
  Icon,
  IconButton,
  Page,
  Panel,
  SearchInput,
  Segmented,
  Select,
  Skeleton,
  Switch,
  Table,
  Textarea,
  clearToasts,
  nextSort,
  notify,
  sortRows,
  useUrlParams,
  writeUrlParams,
  type SortValue,
  type TableColumn,
  type TableSort,
} from "../ui";
import {
  MAX_REFRESH_TOKENS,
  REFRESH_PROFILES,
  parseRefreshTokens,
  prepareImports,
  type ImportResult,
  type RefreshProfile,
} from "../imports";
import { downloadFilename } from "../downloads";
import { t as translate, useDateFormat, useT } from "../i18n";
import { Fields, eventActionLabel, profileLabel } from "../values";
import { popoverHost, usePopover } from "../popover";
import { Outcome, ToolFailure, toolErrorCode } from "../requestDiagnostics";
import { useLogDetail } from "./Logs";
import s from "./Credentials.module.scss";

function expiry(value: unknown, format: (date: Date) => string) {
  return typeof value === "number" ? format(new Date(value * 1000)) : text(value);
}

function lastErrorLabel(value: unknown) {
  const key = text(value);
  return ["http_401", "http_403", "restricted", "credential_error"].includes(key)
    ? translate(`cred.lastError.${key}`)
    : key;
}

function prettyErrorJson(value: unknown) {
  if (value == null) return "";
  const raw = text(value);
  if (raw === "") return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

// Keep even a flipped, multi-action popover scrollable inside the viewport.
const cappedTop = (top: number) => ({ top, "--popover-top": String(top) + "px" }) as CSSProperties;

/** Last upstream error; hover (desktop) or tap (mobile) opens the recorded JSON. Click pins it open. */
function LastErrorJson({ code, at, body }: { code: unknown; at: unknown; body: unknown }) {
  const t = useT();
  const format = useDateFormat();
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const trigger = useRef<HTMLSpanElement | null>(null);
  const tip = useRef<HTMLDivElement | null>(null);
  const open = pinned || hovered;
  const close = useCallback(() => {
    setPinned(false);
    setHovered(false);
  }, []);
  const placement = usePopover(open, close, trigger, tip, "start");
  useEffect(
    () => () => {
      if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    },
    [],
  );
  // A short grace period bridges the gap between the trigger and the portaled tip.
  const scheduleClose = () => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setHovered(false), 160);
  };
  const holdOpen = () => {
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
    setHovered(true);
  };
  const hoverProps = {
    onPointerEnter: (event: { pointerType: string }) => {
      if (event.pointerType === "mouse") holdOpen();
    },
    onPointerLeave: (event: { pointerType: string }) => {
      if (event.pointerType === "mouse") scheduleClose();
    },
  };
  const reason = t("cred.lastError", { reason: lastErrorLabel(code) });
  const stamp = number(at) !== null ? expiry(at, format.dateTime) : "";
  const title = stamp ? reason + " · " + stamp : reason;
  if (body == null || body === "") return <small className={s.errorLine}>{title}</small>;
  return (
    <>
      <small className={s.errorLine}>
        <span className={s.anchor} ref={trigger}>
          <Button
            size="sm"
            variant="ghost"
            className={s.errorTrigger}
            aria-expanded={open}
            title={title}
            /* Touch toggles purely via the pin: hover only tracks mouse pointers,
               so a tap never strands "hovered" open. */
            onClick={() => {
              setPinned((value) => !value);
            }}
            {...hoverProps}
          >
            {reason}
          </Button>
        </span>
        {stamp ? <span> · {stamp}</span> : null}
      </small>
      {open &&
        createPortal(
          <div
            ref={tip}
            className={s.tip}
            style={
              placement
                ? { ...cappedTop(placement.top), left: placement.left }
                : { visibility: "hidden" }
            }
            {...hoverProps}
          >
            {prettyErrorJson(body)}
          </div>,
          popoverHost(trigger.current),
        )}
    </>
  );
}

export { safeOAuthUrl } from "../OAuth";

function boundModels(credential: Credential): string[] {
  return Array.isArray(credential.bindings)
    ? credential.bindings.filter((id): id is string => typeof id === "string")
    : [];
}

function importResults(data: unknown, expected: number): ImportResult[] {
  const results = list(object(data).results);
  if (results.length !== expected) throw new Error(translate("cred.importIncomplete"));
  return results.map((item) => {
    if (typeof item.name !== "string" || typeof item.ok !== "boolean")
      throw new Error(translate("cred.importIncomplete"));
    return {
      name: item.name,
      ok: item.ok,
      ...(item.error ? { error: text(item.error) } : {}),
    };
  });
}

function Tabs<T extends string>({
  label,
  values,
  selected,
  onChange,
  disabled,
}: {
  label: string;
  values: readonly T[];
  selected: T;
  onChange: (tab: T) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <div className={s.tabs} role="tablist" aria-label={label}>
      {values.map((key, index) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={selected === key}
          tabIndex={selected === key ? 0 : -1}
          disabled={disabled}
          className={s.tab}
          onClick={() => onChange(key)}
          onKeyDown={(event) => {
            // Moving focus alone must not request logs or discard import results.
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? values.length - 1
                  : (index + (event.key === "ArrowRight" ? 1 : -1) + values.length) % values.length;
            event.currentTarget.parentElement
              ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
              [next]?.focus();
          }}
        >
          {t(
            key === "file"
              ? "cred.importFileTab"
              : key === "token"
                ? "cred.importTokenTab"
                : `cred.tab.${key}`,
          )}
        </button>
      ))}
    </div>
  );
}

function ImportDrawer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [tab, setTab] = useState<"file" | "token">("file");
  const [results, setResults] = useState<ImportResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState<RefreshProfile>("cn-work");
  const [input, setInput] = useState("");
  const parsed = useMemo(() => parseRefreshTokens(input), [input]);
  const tooMany = parsed.tokens.length > MAX_REFRESH_TOKENS;
  const switchTab = (next: "file" | "token") => {
    if (busy || next === tab) return;
    setTab(next);
    setResults([]);
    setError(null);
  };
  const importFiles = (files: File[]) => {
    setBusy(true);
    setError(null);
    setResults([]);
    void prepareImports(files)
      .then(async (batch) => {
        setResults(batch.results);
        if (!batch.files.length) return;
        const response = await api.post<unknown>("/credentials/upload", {
          files: batch.files,
          replace: false,
        });
        const server = importResults(response.data, batch.files.length);
        setResults([...batch.results, ...server]);
        if (server.some((item) => item.ok)) onDone();
      })
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() => setBusy(false));
  };
  const importTokens = () => {
    if (busy || !parsed.tokens.length || tooMany) return;
    setBusy(true);
    setError(null);
    setResults([]);
    void api
      .post<unknown>("/credentials/refresh-import", {
        profile,
        refresh_tokens: parsed.tokens,
      })
      .then((response) => {
        const server = importResults(response.data, parsed.tokens.length);
        setResults(server);
        setInput("");
        if (server.some((item) => item.ok)) onDone();
      })
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() => setBusy(false));
  };
  return (
    <Drawer
      title={t("cred.importTitle")}
      closeLabel={t("common.closeDrawer")}
      dismissDisabled={busy}
      onClose={onClose}
    >
      <Tabs
        label={t("cred.importMethod")}
        values={["file", "token"] as const}
        selected={tab}
        onChange={switchTab}
        disabled={busy}
      />
      {tab === "file" ? (
        <>
          <p className={s.note}>{t("cred.fileHint")}</p>
          <Field label={t("cred.chooseFile")}>
            <input
              className={s.fileInput}
              type="file"
              accept=".info,.zip"
              multiple
              disabled={busy}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (files.length) importFiles(files);
              }}
            />
          </Field>
          {busy && <p role="status">{t("cred.uploading")}</p>}
        </>
      ) : (
        <>
          <p className={s.note}>{t("cred.tokenHint")}</p>
          <Field label={t("cred.endpoint")}>
            <Select
              label={t("cred.endpoint")}
              value={profile}
              disabled={busy}
              onChange={(value) => setProfile(value as RefreshProfile)}
            >
              {REFRESH_PROFILES.map((item) => (
                <option key={item.value} value={item.value}>
                  {profileLabel(item.value)} ({item.value})
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("cred.token")}>
            <Textarea
              value={input}
              rows={8}
              spellCheck={false}
              disabled={busy}
              autoComplete="off"
              placeholder={t("cred.tokenPlaceholder")}
              onChange={(e) => setInput(e.target.value)}
            />
          </Field>
          <p className={s.note}>
            {t("cred.recognized", { n: parsed.tokens.length, max: MAX_REFRESH_TOKENS })}
            {parsed.rejected > 0 && t("cred.rejected", { n: parsed.rejected })}
            {tooMany && t("cred.tooMany", { max: MAX_REFRESH_TOKENS })}
          </p>
          <Button
            variant="primary"
            disabled={busy || !parsed.tokens.length || tooMany}
            onClick={importTokens}
          >
            {busy ? t("cred.importing") : t("cred.submitTokens", { n: parsed.tokens.length })}
          </Button>
        </>
      )}
      <ErrorNotice message={error} />
      {results.map((r, i) => (
        <div className={s.importResult} key={i}>
          <Badge tone={r.ok ? "good" : "bad"}>
            {t(r.ok ? "cred.imported" : "cred.notImported")}
          </Badge>
          <strong>{r.name}</strong>
          {r.error && <p>{r.error}</p>}
        </div>
      ))}
    </Drawer>
  );
}

type MaintenanceAction =
  | "refresh"
  | "checkin"
  | "sync"
  | "travel"
  | "travel-status"
  | "daily-chat"
  | "reset-cooldown";
const SHOWN_RESULTS = 5;

function outcomeOf(r: Record<string, unknown>): { label: string; complete: boolean } {
  const travel = r.travel && typeof r.travel === "object" ? object(r.travel) : null;
  if (r.ok === true && travel?.ok !== false) return { label: "complete", complete: true };
  const partial =
    r.checkin_ok === true ||
    r.claimed === true ||
    r.departed === true ||
    r.buddy_claimed === true ||
    r.agreement_accepted === true ||
    travel?.claimed === true ||
    travel?.departed === true;
  return { label: partial ? "partial" : r.skipped ? "skipped" : "failed", complete: false };
}

/**
 * Report a maintenance run as a toast: a batch lists only the accounts that did not finish,
 * a single account always shows its own result.
 */
function notifyMaintenance(title: string, results: Record<string, unknown>[]) {
  const rows = results.map((r) => ({ r, ...outcomeOf(r) }));
  const shown = results.length === 1 ? rows : rows.filter((row) => !row.complete);
  const counts = ["complete", "partial", "skipped", "failed"]
    .map((label) => [label, rows.filter((row) => row.label === label).length] as const)
    .filter(([, count]) => count > 0)
    .map(([label, count]) => translate(`cred.${label}`) + " " + count)
    .join(" · ");
  notify({
    key: "maintenance",
    tone: shown.every((row) => row.complete) ? "good" : "warn",
    title,
    body: (
      <>
        {results.length > 1 && <span>{counts}</span>}
        {shown.length > 0 && (
          <ul className={s.toastRows}>
            {shown.slice(0, SHOWN_RESULTS).map(({ r, label, complete }, i) => (
              <li key={i}>
                <strong>{text(r.name)}</strong>
                <Badge tone={complete ? "good" : "warn"}>{translate(`cred.${label}`)}</Badge>
                <span>{text(r.message)}</span>
                <TravelSummary
                  trip={
                    r.travel && typeof r.travel === "object"
                      ? object(r.travel)
                      : r.action === "travel" || r.action === "travel-status"
                        ? r
                        : null
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {shown.length > SHOWN_RESULTS && (
          <span>{translate("cred.moreIncomplete", { n: shown.length - SHOWN_RESULTS })}</span>
        )}
      </>
    ),
  });
}

type ChannelKey = "all" | "cn" | "intl" | "enterprise";
type ViewMode = "cards" | "list";
type StatusFilter = "all" | "ready" | "issue" | "paused" | "disabled";
type DetailTab = "overview" | "credits" | "tasks" | "cooldowns" | "raw";

const PAGE_SIZES = [10, 20, 50, 100, 500, 1000, 2000] as const;
const PAGE_SIZE_KEY = "codebuddy2api.credPageSize";
const VIEW_MODE_KEY = "codebuddy2api.credView";

function savedPageSize(): number {
  try {
    const raw = Number(localStorage.getItem(PAGE_SIZE_KEY));
    return (PAGE_SIZES as readonly number[]).includes(raw) ? raw : 20;
  } catch {
    return 20;
  }
}

function savedViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "cards" ? "cards" : "list";
  } catch {
    return "list";
  }
}

function isEnterprise(c: Credential): boolean {
  if (c.enterprise === true || Boolean(c.enterpriseName)) return true;
  if (c.credits && typeof c.credits === "object" && object(c.credits).enterprise === true)
    return true;
  return false;
}

function channelOf(c: Credential): Exclude<ChannelKey, "all"> {
  if (isEnterprise(c)) return "enterprise";
  if (text(c.profile).startsWith("intl") || c.region === "intl") return "intl";
  return "cn";
}

// Only the changing digits subscribe at 1 Hz. The list clock advances in coarse
// steps so expiry can change a filter without rebuilding every row each second.
function Deadline({ until }: { until: number }) {
  const now = useNow(until > Date.now() / 1000);
  return until > now / 1000 ? (
    <span className={s.time}>{countdownText(until, "", now)}</span>
  ) : null;
}

function HealthBadge({ credential: c }: { credential: Credential }) {
  const state = credentialState(c);
  const until =
    state === "restricted"
      ? number(c.restricted_until)
      : state === "circuit"
        ? authDeadline(c)
        : null;
  const tone =
    state === "ready"
      ? "good"
      : state === "paused" || state === "disabled" || state === "syncing"
        ? "neutral"
        : state === "restricted" || state === "autoDisabled" || state === "error"
          ? "bad"
          : "warn";
  return (
    <Badge tone={tone}>
      {credentialHealthLabel(c)}
      {until !== null && until > 0 && <Deadline until={until} />}
    </Badge>
  );
}

function Cooldowns({
  credential: c,
  now,
  brief = false,
}: {
  credential: Credential;
  now: number;
  brief?: boolean;
}) {
  const t = useT();
  const raw = c.cooldowns ?? c.model_cooldowns;
  if (!Array.isArray(raw)) {
    return raw ? <Fields data={{ model_cooldowns: raw }} /> : null;
  }
  const active = raw.filter((item): item is Record<string, unknown> =>
    activeModelCooldown(item, now),
  );
  if (!active.length) return <small className={s.note}>{t("cred.noCooldown")}</small>;
  return (
    <div className={s.cooldowns}>
      {(brief ? active.slice(0, 1) : active).map((item, index) => (
        <span key={index}>
          {text(item.model)}
          {typeof item.until === "number" ? (
            <Deadline until={item.until} />
          ) : (
            <span className={s.time}>{text(item.remaining_seconds)}s</span>
          )}
        </span>
      ))}
      {brief && active.length > 1 && <span>+{active.length - 1}</span>}
    </div>
  );
}

function MoreMenu({
  label,
  batch,
  children,
}: {
  label: string;
  batch?: boolean;
  children: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const actionsId = useId();
  const trigger = useRef<HTMLSpanElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const placement = usePopover(open, close, trigger, menu, "end");
  const positioned = placement !== null;
  useEffect(() => {
    if (open && positioned)
      menu.current
        ?.querySelector<HTMLButtonElement>("button:enabled")
        ?.focus({ preventScroll: true });
  }, [open, positioned]);
  const restore = () => {
    close();
    trigger.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  return (
    <>
      <span className={s.anchor} ref={trigger}>
        <Button
          size={batch ? "md" : "sm"}
          variant={batch ? "default" : "ghost"}
          aria-label={label}
          title={label}
          aria-expanded={open}
          aria-controls={open ? actionsId : undefined}
          onClick={() => setOpen(!open)}
        >
          {batch ? (
            <>
              {label}
              <Icon name="chevron" size="sm" />
            </>
          ) : (
            <Icon name="more" />
          )}
        </Button>
      </span>
      {open &&
        createPortal(
          <div
            ref={menu}
            className={s.menu}
            id={actionsId}
            role="group"
            aria-label={label}
            style={
              placement
                ? { ...cappedTop(placement.top), left: placement.left }
                : { visibility: "hidden" }
            }
            onClick={(event) => {
              if ((event.target as Element).closest("button:enabled")) restore();
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Tab") {
                restore();
                return;
              }
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"),
              );
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? items.length - 1
                    : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
              items[next]?.focus();
            }}
          >
            {children()}
          </div>,
          popoverHost(trigger.current),
        )}
    </>
  );
}

const DESC_FIRST = ["balance", "usage", "status"];
const FILTERS: StatusFilter[] = ["all", "issue", "ready", "paused", "disabled"];
const CHANNELS: ChannelKey[] = ["all", "cn", "intl", "enterprise"];
const DETAIL_TABS: DetailTab[] = ["overview", "credits", "tasks", "cooldowns", "raw"];
const EMPTY_ROWS: Credential[] = [];
type Preference = "auto_checkin" | "auto_travel" | "auto_daily_chat" | "auto_growth";
type Confirmation = {
  credential: Credential;
  action: "release" | "reset-cooldown" | "daily-chat" | "auto_daily_chat";
};

function record(value: unknown) {
  return value && typeof value === "object" ? object(value) : null;
}

function balanceOf(c: Credential) {
  const balance = record(c.credits);
  if (balance?.unlimited && balance.enterprise) return Number.POSITIVE_INFINITY;
  return number(balance?.credits ?? balance?.remaining) ?? undefined;
}

const SORT_VALUES: Record<string, SortValue<Credential>> = {
  name: (c) => c.name ?? c.id,
  balance: balanceOf,
  usage: (c) => number(record(c.usage_stats)?.requests) ?? undefined,
  status: (c) => {
    const state = credentialState(c);
    return state === "ready" ? 0 : state === "disabled" || state === "paused" ? 1 : 2;
  },
};

// Partition in one pass. Preserve inventory order within a group, but never let
// an intentional pause hide a restriction or a failing credential on page two.
function accountView(rows: Credential[], channel: ChannelKey, query: string, status: StatusFilter) {
  const channels = { all: rows.length, cn: 0, intl: 0, enterprise: 0 };
  const counts = { all: 0, ready: 0, issue: 0, disabled: 0, paused: 0 };
  const issues: Credential[] = [];
  const stopped: Credential[] = [];
  const ready: Credential[] = [];
  let unlimited = 0;
  let unknown = 0;
  let sum = 0;
  const search = query.trim().toLowerCase();
  for (const c of rows) {
    const group = channelOf(c);
    channels[group]++;
    if (channel !== "all" && channel !== group) continue;
    if (
      search &&
      ![
        c.name,
        c.id,
        c.nickname,
        c.uid,
        c.enterpriseName,
        c.profile,
        profileLabel(text(c.profile)),
      ].some((value) => value != null && text(value).toLowerCase().includes(search))
    )
      continue;
    const issue = needsAttention(c);
    const paused = c.paused === true;
    const disabled = c.enabled === false;
    counts.all++;
    counts[issue ? "issue" : "ready"]++;
    if (paused) counts.paused++;
    if (disabled) counts.disabled++;
    if (
      (status === "issue" && !issue) ||
      (status === "ready" && issue) ||
      (status === "paused" && !paused) ||
      (status === "disabled" && !disabled)
    )
      continue;
    const value = balanceOf(c);
    if (value === undefined) unknown++;
    else if (value === Number.POSITIVE_INFINITY) unlimited++;
    else sum += value;
    if (!issue) ready.push(c);
    else {
      const state = credentialState(c);
      if (state === "disabled" || state === "paused") stopped.push(c);
      else issues.push(c);
    }
  }
  return { filtered: issues.concat(stopped, ready), counts, channels, sum, unlimited, unknown };
}

function HealthHistory({ id }: { id: string }) {
  const t = useT();
  const { dateTime } = useDateFormat();
  const history = useCredentialHistory(id);
  const { openDetail, detailDrawer } = useLogDetail("request");
  const title = t("cred.history.title");
  const listId = useId();
  return (
    <>
      <Panel
        title={title}
        action={
          !history.error && (
            <IconButton
              icon={<Icon name="refresh" spin={history.refreshing} />}
              label={t("cred.history.refresh")}
              disabled={history.refreshing}
              onClick={history.reload}
            />
          )
        }
      >
        <p className={s.note}>{t("cred.history.scope")}</p>
        {history.error ? (
          <ErrorNotice
            message={t("cred.history.failed")}
            retry={{ label: t("common.retry"), onClick: history.reload }}
          />
        ) : history.loading ? (
          <Skeleton label={t("common.loading")} />
        ) : history.data?.length ? (
          <ol className={s.timeline} aria-label={title}>
            {history.data.map((item, index) => {
              const request = item.kind === "request";
              const heading = `${listId}-${index}`;
              const action = request ? "cred.history.request" : eventActionLabel(item.action);
              const tool = item.outcome === "error" ? toolErrorCode(item.errorCode) : null;
              return (
                <li key={`${item.kind}:${item.id}`}>
                  <div className={s.entryTitle} id={heading}>
                    <strong>{t(action ?? "cred.history.event")}</strong>
                    <Outcome
                      value={item.outcome ?? t("cred.history.noOutcome")}
                      state={item.responseState}
                      tool={tool}
                    />
                    <time dateTime={item.at.toISOString()}>{dateTime(item.at)}</time>
                  </div>
                  {item.model && <span className={s.entryModel}>{item.model}</span>}
                  {tool ? (
                    <strong>
                      <ToolFailure code={tool} reason={item.toolReason} />
                    </strong>
                  ) : item.cause || item.outcome === "error" ? (
                    <strong>{healthCauseLabel(item.cause)}</strong>
                  ) : null}
                  {item.status !== null && <span>HTTP {item.status}</span>}
                  {item.upstreamCode && item.upstreamCode !== tool && (
                    <span>{t("cred.history.upstream", { code: item.upstreamCode })}</span>
                  )}
                  {item.retryAfter !== null && (
                    <span>{t("cred.history.retry", { n: item.retryAfter })}</span>
                  )}
                  {request && (
                    <>
                      {item.tokens !== null && <span>{compact(item.tokens)} Token</span>}
                      {item.credit !== null && <span>{metric(item.credit)} Credit</span>}
                      <Button
                        size="sm"
                        aria-describedby={heading}
                        // An individual account's attempt may differ from the final request result.
                        onClick={() => openDetail({ id: item.id, model: item.model })}
                      >
                        {t("cred.history.detail")}
                      </Button>
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        ) : (
          <Empty title={t("cred.history.empty")} />
        )}
      </Panel>
      {detailDrawer}
    </>
  );
}

export function Credentials() {
  const t = useT();
  const format = useDateFormat();
  const resource = useResource("/credentials", credentialResponse);
  const allItems = resource.data ?? EMPTY_ROWS;
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [drawer, setDrawer] = useState<"oauth" | "import" | "export" | null>(null);
  const [detail, setDetail] = useState<{ id: string; tab: DetailTab } | null>(null);
  const [deleting, setDeleting] = useState<Credential | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [trialTarget, setTrialTarget] = useState<Credential | null>(null);
  const [buddyTarget, setBuddyTarget] = useState<{
    credential: Credential;
    result: Record<string, unknown>;
    confirmation: ComponentProps<typeof Buddy>["confirmation"];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const optimistic = useOptimisticOverrides<string>();
  const committed = useRef(new Map<string, { source: Credential[]; paused?: boolean }>());
  // Keep the confirmed switch position until a new inventory actually arrives.
  // Never mask a subsequent external change with an old successful write.
  useEffect(() => {
    if (!resource.data) return;
    for (const [id, write] of committed.current) {
      if (write.source === resource.data) continue;
      committed.current.delete(id);
      optimistic.clear(id);
      // A legacy inventory may omit paused even though PATCH acknowledged it.
      // Keep that field alone until an authoritative read includes it.
      if (write.paused !== undefined) {
        const next = resource.data.find((item) => item.id === id);
        if (next && next.paused === undefined) {
          optimistic.apply(id, { paused: write.paused });
          committed.current.set(id, { source: resource.data, paused: write.paused });
        }
      }
    }
  }, [resource.data, optimistic.apply, optimistic.clear]);
  const rawDetail = detail ? allItems.find((c) => c.id === detail.id) : null;
  const liveDetail = rawDetail ? optimistic.view(rawDetail) : null;
  const [running, setRunning] = useState<{ key: string; title: string } | null>(null);
  const maintain = (action: MaintenanceAction, credential?: Credential) => {
    if (busy) return;
    const title = credential
      ? t(`cred.action.${action}`) + " · " + (credential.name ?? credential.id)
      : t(`cred.batch.${action}`);
    setBusy(true);
    setRunning({ key: action + ":" + (credential?.id ?? "*"), title });
    setError(null);
    const path = credential
      ? "/credentials/" + encodeURIComponent(credential.id) + "/" + action
      : "/" + action;
    void api
      .post(path, undefined, { timeout: 300000 })
      .then(({ data }) => {
        const results = list(object(data).results, t("cred.result"));
        if (
          !results.length ||
          results.some((r) => typeof r.ok !== "boolean" || typeof r.message !== "string")
        )
          throw new Error(t("cred.incomplete"));
        for (const r of results) if (r.travel !== undefined) object(r.travel, t("cred.result"));
        if (action === "travel" && credential) {
          if (results.length !== 1 || results[0].id !== credential.id)
            throw new Error(t("cred.travelMismatch"));
          if (results[0].buddy_confirmation !== undefined)
            setBuddyTarget({
              credential,
              result: results[0],
              confirmation: buddyConfirmation(results[0].buddy_confirmation),
            });
        }
        notifyMaintenance(title, results);
      })
      .catch((err: unknown) => setError(t("cred.maintenanceFailure", { error: errorMessage(err) })))
      .finally(() => {
        setBusy(false);
        setRunning(null);
        resource.reload();
      });
  };
  const oauthDone = useCallback(() => {
    setDrawer(null);
    setDetail(null);
    notify({ tone: "good", title: t("cred.authorized") });
    resource.reload();
  }, [resource.reload, t]);

  const run = (action: () => Promise<unknown>, id?: string, paused?: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void action()
      .then(() => {
        if (id) committed.current.set(id, { source: allItems, paused });
        resource.reload();
        setDeleting(null);
      })
      .catch((err: unknown) => {
        if (id) optimistic.clear(id);
        setError(errorMessage(err));
        if (statusOf(err) === 409) {
          // A new binding must be presented for explicit confirmation. Never
          // replay the delete with ?unbind=1 after a conflict.
          setDeleting(null);
          resource.reload();
        }
      })
      .finally(() => setBusy(false));
  };

  const setFlag = (c: Credential, field: Preference | "enabled" | "paused", value: boolean) => {
    if (busy) return;
    const path = "/credentials/" + encodeURIComponent(c.id);
    // Pause and enablement are independent, including during rollback.
    optimistic.apply(c.id, { [field]: value });
    run(
      async () => {
        const result =
          field === "paused"
            ? await fusionMutate("PATCH", "/admin" + path, { paused: value })
            : (await api.patch(path, { [field]: value })).data;
        const saved = object(result);
        if (
          saved.id !== c.id ||
          saved[field] !== value ||
          (field !== "paused" && !Number.isInteger(saved.revision))
        ) {
          throw new Error(t("cred.saveUnconfirmed"));
        }
        if (field === "paused") {
          notify({
            key: field,
            tone: "good",
            title: t(value ? "cred.paused" : "cred.resumed"),
            body: t(value ? "cred.pauseHint" : "cred.resumeHint"),
          });
        } else if (field === "enabled") {
          notify({
            key: field,
            tone: "good",
            title: t(value ? "cred.enabled" : "cred.disabled"),
            body: t(value ? "cred.enableHint" : "cred.disableHint"),
          });
        } else {
          notify({
            key: "preference",
            tone: "good",
            title: t(value ? "cred.preferenceOn" : "cred.preferenceOff", {
              label: t(`cred.${field}`),
            }),
            body: t("cred.preferenceHint"),
          });
        }
      },
      c.id,
      field === "paused" ? value : c.paused,
    );
  };

  const [channel, setChannel] = useState<ChannelKey>("all");
  const [otherStatus, setOtherStatus] = useState<StatusFilter>("all");
  const params = useUrlParams();
  const statusFilter = params.get("attention") === "1" ? "issue" : otherStatus;
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ViewMode>(savedViewMode);
  const [pageSize, setPageSize] = useState<number>(savedPageSize);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<TableSort>(null);
  const chooseStatus = (status: StatusFilter) => {
    setOtherStatus(status === "issue" ? "all" : status);
    writeUrlParams({ attention: status === "issue" ? "1" : null });
    setPage(1);
  };
  const clearFilters = () => {
    setQuery("");
    setChannel("all");
    chooseStatus("all");
  };
  const remember = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // The current view still works when browser storage is unavailable.
    }
  };

  const ticking = useMemo(
    () =>
      allItems.some(
        (c) =>
          !!authDeadline(c) ||
          !!c.restricted_until ||
          (Array.isArray(c.cooldowns) && c.cooldowns.length > 0) ||
          (Array.isArray(c.model_cooldowns) && c.model_cooldowns.length > 0),
      ),
    [allItems],
  );
  const clock = useCoarseNow(ticking ? 10 : 60, allItems.length > 0);
  const now = Math.max(clock, Date.now()) / 1000;
  const { filtered, counts, channels, sum, unlimited, unknown } = useMemo(
    () => accountView(allItems, channel, query, statusFilter),
    [allItems, channel, query, statusFilter, clock, t],
  );
  const ordered = useMemo(() => sortRows(filtered, SORT_VALUES, sort), [filtered, sort]);
  const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  const paged = ordered.slice(start, start + pageSize);
  const liveSelected = useMemo(
    () => (selected.size ? allItems.filter((c) => selected.has(c.id)).map((c) => c.id) : []),
    [allItems, selected],
  );
  const selectedInView = useMemo(
    () => (selected.size ? filtered.reduce((n, c) => n + Number(selected.has(c.id)), 0) : 0),
    [filtered, selected],
  );
  const selectAll = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAll.current)
      selectAll.current.indeterminate = selectedInView > 0 && selectedInView < filtered.length;
  }, [selectedInView, filtered.length]);

  const growthJobs = useGrowthJobs();
  const growthBanner = (job: Job | undefined) => {
    if (job?.status !== "running") return null;
    const identity = text(job.meta.account);
    const c = allItems.find((row) => row.id === identity);
    return (
      <JobBanner
        key={job.key}
        title={t("cred.growth") + " · " + text(c?.name ?? c?.nickname ?? identity.slice(0, 8))}
        job={job}
        describe={describeGrowth}
      />
    );
  };

  const renderBalance = (c: Credential) => {
    const value = balanceOf(c);
    return (
      <>
        <div className={s.balance}>
          <strong>
            {value === Number.POSITIVE_INFINITY ? t("dash.unlimited") : metric(value)}
          </strong>
          <IconButton
            icon={
              <Icon
                name="refresh"
                spin={running?.key === "sync:" + c.id || running?.key === "sync:*"}
              />
            }
            label={t("cred.action.sync") + " " + (c.name ?? c.id)}
            disabled={busy || c.enabled !== true}
            onClick={() => maintain("sync", c)}
          />
        </div>
        <BalanceExpiry credits={record(c.credits)} now={now} />
      </>
    );
  };

  const renderSwitches = (c: Credential) => {
    const name = c.name ?? c.id;
    return (
      <div className={s.switches}>
        <label className={s.switchRow} title={t("cred.enableTitle")}>
          <Switch
            label={t("cred.enableLabel") + " " + name}
            checked={c.enabled === true}
            disabled={busy || typeof c.enabled !== "boolean"}
            onChange={(checked) => {
              if (checked && credentialState(c) === "restricted")
                setConfirm({ credential: c, action: "release" });
              else setFlag(c, "enabled", checked);
            }}
          />
          {t("cred.enable")}
        </label>
        <label className={s.switchRow} title={t("cred.pauseTitle")}>
          <Switch
            label={t("cred.pauseLabel") + " " + name}
            checked={c.paused === true}
            disabled={busy}
            onChange={(checked) => setFlag(c, "paused", checked)}
          />
          {t("cred.pause")}
        </label>
      </div>
    );
  };

  const resetCooldown = (c: Credential) => {
    if (credentialState(c) === "restricted")
      setConfirm({ credential: c, action: "reset-cooldown" });
    else maintain("reset-cooldown", c);
  };

  const renderManualTasks = (c: Credential) => {
    const name = c.name ?? c.id;
    const disabled = busy || c.enabled !== true;
    const checkin = t(c.auto_travel === true ? "cred.checkinTravel" : "cred.action.checkin");
    return (
      <>
        <Button
          size="sm"
          disabled={disabled}
          aria-label={`${checkin} ${name}`}
          onClick={() => maintain("checkin", c)}
        >
          {checkin}
        </Button>
        {c.travel_supported === true &&
          (["travel-status", "travel"] as const).map((action) => (
            <Button
              key={action}
              size="sm"
              disabled={disabled}
              aria-label={t(`cred.action.${action}`) + " " + name}
              onClick={() => maintain(action, c)}
            >
              {t(`cred.action.${action}`)}
            </Button>
          ))}
        {c.daily_chat_supported === true && (
          <Button
            size="sm"
            disabled={disabled}
            aria-label={t("cred.action.daily-chat") + " " + name}
            onClick={() => setConfirm({ action: "daily-chat", credential: c })}
          >
            {t("cred.action.daily-chat")}
          </Button>
        )}
        {c.trial_supported === true && (
          <Button
            size="sm"
            disabled={disabled}
            aria-label={t("cred.trial") + " " + name}
            onClick={() => setTrialTarget(c)}
          >
            {t("cred.trial")}
          </Button>
        )}
      </>
    );
  };

  const renderActions = (c: Credential) => {
    const name = c.name ?? c.id;
    const tasks = t("cred.tasks") + " " + name;
    const activeTasks =
      Number(c.auto_checkin === true) +
      Number(c.travel_supported === true && c.auto_travel === true) +
      Number(c.daily_chat_supported === true && c.auto_daily_chat === true) +
      Number(c.growth_supported === true && c.auto_growth === true);
    return (
      <div className={s.rowActions}>
        <Button size="sm" onClick={() => setDetail({ id: c.id, tab: "overview" })}>
          {t("cred.detail")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="settings"
          aria-label={tasks}
          title={tasks}
          onClick={() => setDetail({ id: c.id, tab: "tasks" })}
        >
          {activeTasks > 0 ? activeTasks : undefined}
        </Button>
        <MoreMenu label={t("cred.more") + " " + name}>
          {() => (
            <>
              <Button
                size="sm"
                disabled={busy || c.enabled !== true}
                aria-label={t("cred.refreshCredential") + " " + name}
                onClick={() => maintain("refresh", c)}
              >
                {t("cred.action.refresh")}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                aria-label={t("cred.action.reset-cooldown") + " " + name}
                onClick={() => resetCooldown(c)}
              >
                {t("cred.action.reset-cooldown")}
              </Button>
              {credentialState(c) === "restricted" && (
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={t("cred.release") + " " + name}
                  onClick={() => setConfirm({ credential: c, action: "release" })}
                >
                  {t("cred.release")}
                </Button>
              )}
              <hr />
              <Button size="sm" onClick={() => setDetail({ id: c.id, tab: "tasks" })}>
                {t("cred.tab.tasks")}
              </Button>
              {renderManualTasks(c)}
              <hr />
              <Button
                size="sm"
                variant="danger"
                disabled={!c.name || busy}
                onClick={() => {
                  setError(null);
                  setDeleting(c);
                }}
              >
                {t("keys.delete")}
              </Button>
            </>
          )}
        </MoreMenu>
      </div>
    );
  };

  const renderIdentity = (c: Credential) => {
    const tokenAt = tokenExpiry(c);
    return (
      <div className={s.identity}>
        <strong>{c.name ?? t("cred.noFile")}</strong>
        <span>
          {isEnterprise(c) && t("cred.channel.enterprise") + " · "}
          {profileLabel(text(c.profile))}
          {(c.nickname || c.uid) != null && " · " + text(c.nickname || c.uid)}
        </span>
        {c.token_expired !== true && tokenAt !== null && (
          <span>{t("cred.tokenUntil", { date: dateLabel(tokenAt, now) })}</span>
        )}
      </div>
    );
  };

  const renderStatus = (c: Credential) => {
    const state = credentialState(c);
    return (
      <div className={s.status}>
        <div className={s.statusLine}>
          <HealthBadge credential={c} />
          {state !== "ready" && (
            <Button
              size="sm"
              variant="ghost"
              className={s.resolve}
              onClick={() =>
                setDetail({ id: c.id, tab: state === "cooldown" ? "cooldowns" : "overview" })
              }
            >
              {t("cred.resolve")}
            </Button>
          )}
        </div>
        {view === "list" && state === "cooldown" && <Cooldowns credential={c} now={now} brief />}
        {view === "list" && typeof c.sync_error === "string" && c.sync_error !== "" && (
          <span className={s.reason} title={c.sync_error}>
            {c.sync_error}
          </span>
        )}
        {renderSwitches(c)}
      </div>
    );
  };

  const renderCatalog = (c: Credential) => (
    <div className={s.catalog}>
      <strong>
        {t(
          c.catalog_ready === true
            ? "cred.catalogReady"
            : c.sync_pending === true
              ? "cred.health.syncing"
              : "cred.health.noCatalog",
        )}
      </strong>
      {c.last_error_code != null && (
        <LastErrorJson code={c.last_error_code} at={c.last_failure_at} body={c.last_error_body} />
      )}
      {typeof c.sync_error === "string" && c.sync_error !== "" && (
        <span className={s.errorLine}>{t("cred.reason", { reason: c.sync_error })}</span>
      )}
      {c.restricted === true && typeof c.restricted_reason === "string" && (
        <span className={s.errorLine}>{c.restricted_reason}</span>
      )}
      {c.restricted === true && typeof c.restricted_evidence === "string" && (
        <span className={s.errorLine}>{c.restricted_evidence}</span>
      )}
      <Cooldowns credential={c} now={now} />
    </div>
  );

  const renderUsage = (c: Credential, brief = false) => {
    const stats = record(c.usage_stats);
    const rate = number(stats?.success_rate);
    const avgMs = number(stats?.avg_duration_ms);
    const requests = compact(stats?.requests);
    const success = rate !== null ? (rate * 100).toFixed(1) + "%" : "—";
    if (brief) {
      return (
        <div className={s.brief}>
          <strong>{t("cred.requests", { n: requests })}</strong>
          <span>{t("cred.success", { rate: success })}</span>
          <span>
            {compact(stats?.total_tokens)} Token · {metric(stats?.credit)} Credit
          </span>
        </div>
      );
    }
    return (
      <div className={s.usage}>
        <div>
          <span>{t("cred.totalRequests")}</span>
          <strong>{requests}</strong>
          <small>{t("cred.success", { rate: success })}</small>
        </div>
        <div>
          <span>{t("cred.totalTokens")}</span>
          <strong>{compact(stats?.total_tokens)}</strong>
          <small>{t("cred.cache", { n: compact(stats?.cache_read_tokens) })}</small>
        </div>
        <div>
          <span>{t("cred.credit")}</span>
          <strong>{metric(stats?.credit)}</strong>
          <small>
            {t("cred.avg", { seconds: avgMs === null ? "—" : (avgMs / 1000).toFixed(1) + "s" })}
          </small>
        </div>
        <div>
          <span>{t("cred.lastRequest")}</span>
          <strong>{text(stats?.last_model)}</strong>
          <small>{expiry(stats?.last_request_at, format.dateTime)}</small>
        </div>
      </div>
    );
  };
  const renderAutomationPanel = (c: Credential) => {
    const checkin = record(c.checkin);
    const trip = record(c.travel);
    const daily = record(c.daily_chat);
    const settings: [Preference, boolean, string][] = [
      [
        "auto_checkin",
        true,
        t("cred.lastCheckin", {
          date: checkin?.date ? " (" + text(checkin.date) + ")" : "",
          message: checkin ? text(checkin.message) : t("cred.noQuery"),
        }),
      ],
      [
        "auto_travel",
        c.travel_supported === true,
        c.travel_supported === true
          ? t("cred.lastTravel", { message: trip ? text(trip.message) : t("cred.noQuery") })
          : t(isEnterprise(c) ? "cred.enterpriseNoTravel" : "cred.domesticOnly"),
      ],
      [
        "auto_daily_chat",
        c.daily_chat_supported === true,
        c.daily_chat_supported === true
          ? t("cred.todayChat", { message: daily ? text(daily.message) : t("cred.noRun") })
          : t("cred.intlOnly"),
      ],
    ];
    return (
      <div className={s.tasks}>
        {settings.map(([field, available, hint]) => (
          <div className={s.taskRow} key={field}>
            <label className={s.switchRow}>
              <Switch
                label={t(`cred.${field}`) + " " + (c.name ?? c.id)}
                checked={c[field] === true}
                disabled={busy || !available || typeof c[field] !== "boolean"}
                onChange={(checked) => {
                  if (field === "auto_daily_chat" && checked)
                    setConfirm({ credential: c, action: field });
                  else setFlag(c, field, checked);
                }}
              />
              {t(`cred.${field}`)}
            </label>
            <small className={s.note}>{hint}</small>
          </div>
        ))}
        {daily?.acp_usage != null && (
          <small className={s.note}>{t("cred.chatCost", { n: text(daily.acp_usage) })}</small>
        )}
        {trip?.stale === true && <small className={s.note}>{t("cred.staleTravel")}</small>}
        {c.travel_supported === true && <TravelSummary trip={trip} />}
        {c.enabled === false && <small className={s.note}>{t("cred.tasksOff")}</small>}
        {c.trial_supported === true && c.trial != null && (
          <small className={s.note}>
            {t("cred.trialResult", { message: text(object(c.trial).message) })}
          </small>
        )}
        <div className={s.rowActions}>{renderManualTasks(c)}</div>
        {c.growth_supported === true && (
          <>
            <strong>{t("cred.growth")}</strong>
            <small className={s.note}>{t("cred.growthHint")}</small>
            <GrowthTasks
              credential={c}
              busy={busy}
              onPreference={setFlag}
              selectedIds={liveSelected}
              job={growthJobs.byAccount(c.id)}
              onRun={(code) => growthJobs.start(c.id, code)}
            />
          </>
        )}
      </div>
    );
  };

  const columns: TableColumn<Credential>[] = [
    {
      id: "name",
      header: t("cred.identity"),
      sortable: true,
      className: s.nameCell,
      cell: renderIdentity,
    },
    {
      id: "status",
      header: t("cred.status"),
      sortable: true,
      className: s.stateCell,
      cell: renderStatus,
    },
    {
      id: "balance",
      header: t("cred.balanceExpiry"),
      sortable: true,
      className: s.valueCell,
      cell: renderBalance,
    },
    {
      id: "usage",
      header: t("cred.usage"),
      sortable: true,
      secondary: true,
      className: s.valueCell,
      cell: (c) => renderUsage(c, true),
    },
    {
      id: "actions",
      header: t("logs.col.actions"),
      actions: true,
      className: s.actionsCell,
      cell: renderActions,
    },
  ];
  const detailState = liveDetail && credentialState(liveDetail);
  const deletingModels = deleting ? boundModels(deleting) : [];
  const hasFilters = statusFilter !== "all" || channel !== "all" || !!query.trim();
  const selectLabel = hasFilters ? t("cred.selectFiltered") : t("cred.selectAll");
  const progress = running && (
    <ProgressBanner title={running.title}>
      <small>{t("cred.running")}</small>
    </ProgressBanner>
  );
  return (
    <Page
      title={t("cred.title")}
      actions={
        <>
          <Button
            className={s.headAction}
            icon="up"
            onClick={() => setDrawer("import")}
            title={t("cred.importTitle")}
          >
            {t("cred.import")}
          </Button>
          <Button
            className={s.headAction}
            variant="primary"
            icon="plus"
            onClick={() => setDrawer("oauth")}
          >
            {t("cred.add")}
          </Button>
        </>
      }
    >
      {!liveDetail && progress}
      {growthJobs.jobs.map(growthBanner)}
      {resource.loading && !resource.data ? (
        <Skeleton
          variant="table"
          label={t("cred.loading")}
          cells={["twoLine", "badge", "twoLine", "text", "text"]}
        />
      ) : (
        <ErrorNotice
          message={resource.error}
          retry={{ label: t("common.retry"), onClick: resource.reload }}
        />
      )}
      {!liveDetail && !deleting && drawer !== "export" && <ErrorNotice message={error} />}
      {resource.data && (
        <section className={s.inventory} aria-label={t("cred.list")}>
          <div className={s.filterBar}>
            <div className={s.filters} role="group" aria-label={t("cred.filters")}>
              {FILTERS.map((status) => (
                <button
                  type="button"
                  key={status}
                  aria-pressed={statusFilter === status}
                  className={s.filter}
                  onClick={() => chooseStatus(statusFilter === status ? "all" : status)}
                >
                  {t(`cred.filter.${status}`)}
                  <span>{counts[status]}</span>
                </button>
              ))}
            </div>
            <Segmented
              size="sm"
              label={t("cred.view")}
              value={view}
              options={["list", "cards"].map((value) => ({
                value,
                label: t(`cred.view.${value}`),
              }))}
              className={s.viewSwitch}
              onChange={(next) => {
                setView(next as ViewMode);
                remember(VIEW_MODE_KEY, next);
              }}
            />
          </div>
          <div className={s.tools}>
            <SearchInput
              className={s.search}
              aria-label={t("cred.search")}
              placeholder={t("cred.placeholder")}
              value={query}
              onChange={(value) => {
                setQuery(value);
                setPage(1);
              }}
            />
            <Select
              label={t("cred.region")}
              className={s.region}
              value={channel}
              onChange={(next) => {
                setChannel(next as ChannelKey);
                setPage(1);
              }}
            >
              {CHANNELS.map((group) => (
                <option key={group} value={group}>
                  {t(`cred.channel.${group}`)} ({channels[group]})
                </option>
              ))}
            </Select>
            <div className={s.toolsEnd}>
              <IconButton
                className={s.compactView}
                label={t("cred.view")}
                icon={view === "list" ? "grid" : "logs"}
                onClick={() => {
                  const next = view === "list" ? "cards" : "list";
                  setView(next);
                  remember(VIEW_MODE_KEY, next);
                }}
              />
              <MoreMenu batch label={t("cred.batch")}>
                {() => (
                  <>
                    <span className={s.scope}>{t("cred.batchHint")}</span>
                    <Button
                      size="sm"
                      disabled={busy || !allItems.length}
                      onClick={() => maintain("sync")}
                    >
                      {t("cred.batch.sync")}
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy || !allItems.length}
                      onClick={() => maintain("checkin")}
                    >
                      {t("cred.batch.checkin")}
                    </Button>
                    <hr />
                    <Button
                      size="sm"
                      disabled={!liveSelected.length || busy}
                      onClick={() => {
                        setError(null);
                        setDrawer("export");
                      }}
                    >
                      {t("cred.export", { n: liveSelected.length })}
                    </Button>
                  </>
                )}
              </MoreMenu>
              <IconButton
                icon={<Icon name="refresh" spin={resource.refreshing} />}
                label={t("cred.reload")}
                disabled={resource.refreshing || busy}
                onClick={() => {
                  clearToasts();
                  setError(null);
                  resource.reload();
                }}
              />
            </div>
          </div>
          {filtered.length || liveSelected.length ? (
            <div className={s.selection}>
              <label className={s.check}>
                <input
                  ref={selectAll}
                  aria-label={selectLabel}
                  type="checkbox"
                  checked={filtered.length > 0 && selectedInView === filtered.length}
                  disabled={!filtered.length}
                  onChange={(event) => {
                    const next = new Set(selected);
                    for (const c of filtered) {
                      if (event.target.checked) next.add(c.id);
                      else next.delete(c.id);
                    }
                    setSelected(next);
                  }}
                />
                {hasFilters ? selectLabel : t("cred.select")}
              </label>
              {liveSelected.length ? (
                <>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setDrawer("export");
                    }}
                  >
                    {t("cred.export", { n: liveSelected.length })}
                  </Button>
                  {liveSelected.length > selectedInView && (
                    <span>{t("cred.hidden", { n: liveSelected.length - selectedInView })}</span>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                    {t("cred.clear")}
                  </Button>
                </>
              ) : filtered.length > 1 ? (
                <span className={s.summary}>
                  {t("cred.balanceSummary", { count: filtered.length })}
                  {filtered.length > unknown + unlimited && <strong>{metric(sum)}</strong>}
                  {unlimited > 0 && <span>{t("cred.unlimited", { n: unlimited })}</span>}
                  {unknown > 0 && <span>{t("cred.missingBalance", { n: unknown })}</span>}
                </span>
              ) : null}
              {hasFilters && (
                <Button size="sm" variant="ghost" onClick={clearFilters}>
                  {t("common.clearFilters")}
                </Button>
              )}
            </div>
          ) : null}
          {filtered.length ? (
            <>
              {view === "cards" ? (
                <div className={s.cardGrid}>
                  {paged.map((raw) => {
                    const c = optimistic.view(raw);
                    return (
                      <article key={c.id} className={s.card}>
                        <div className={s.cardTitle}>
                          <input
                            aria-label={t("cred.selectOne") + " " + (c.name ?? c.id)}
                            type="checkbox"
                            checked={selected.has(c.id)}
                            onChange={(e) => {
                              const next = new Set(selected);
                              if (e.target.checked) next.add(c.id);
                              else next.delete(c.id);
                              setSelected(next);
                            }}
                          />
                          {renderIdentity(c)}
                        </div>
                        {renderStatus(c)}
                        <div className={s.stats}>
                          <div>
                            <span className={s.note}>{t("cred.balanceExpiry")}</span>
                            {renderBalance(c)}
                          </div>
                          {renderCatalog(c)}
                        </div>
                        {renderUsage(c)}
                        {c.travel_supported === true && <TravelSummary trip={record(c.travel)} />}
                        {renderActions(c)}
                      </article>
                    );
                  })}
                </div>
              ) : (
                <Table
                  className={s.table}
                  rows={paged.map((raw) => optimistic.view(raw))}
                  columns={columns}
                  rowKey={(c) => c.id}
                  label={t("cred.list")}
                  sort={sort}
                  onSort={
                    filtered.length > 1 || sort
                      ? (id) => {
                          setSort(nextSort(sort, id, DESC_FIRST.includes(id)));
                          setPage(1);
                        }
                      : undefined
                  }
                  selection={{
                    selected,
                    onChange: setSelected,
                    rowLabel: (c) => t("cred.selectOne") + " " + (c.name ?? c.id),
                    selectAllLabel: selectLabel,
                    headerCheckbox: false,
                  }}
                />
              )}
              <div className={s.pager}>
                <span>
                  {t("cred.range", {
                    start: start + 1,
                    end: start + paged.length,
                    count: filtered.length,
                  })}
                </span>
                <div className={s.pagerRight}>
                  <Select
                    label={t("cred.pageSize")}
                    value={pageSize}
                    className={s.pageSize}
                    onChange={(value) => {
                      setPageSize(Number(value));
                      setPage(1);
                      remember(PAGE_SIZE_KEY, value);
                    }}
                  >
                    {PAGE_SIZES.map((n) => (
                      <option key={n} value={n}>
                        {t("cred.perPage", { n })}
                      </option>
                    ))}
                  </Select>
                  <Button size="sm" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>
                    {t("logs.prevPage")}
                  </Button>
                  <span>
                    {safePage} / {totalPages}
                  </span>
                  <Button
                    size="sm"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage(safePage + 1)}
                  >
                    {t("logs.nextPage")}
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <Empty
              title={t(
                !allItems.length
                  ? "cred.empty"
                  : statusFilter === "issue" && !query && channel === "all"
                    ? "cred.noIssues"
                    : "cred.noMatch",
              )}
              tone={allItems.length ? "filtered" : "initial"}
              action={
                hasFilters ? (
                  <Button size="sm" onClick={clearFilters}>
                    {t("common.clearFilters")}
                  </Button>
                ) : undefined
              }
            >
              {t(allItems.length ? "cred.noMatchHint" : "cred.emptyHint")}
            </Empty>
          )}
        </section>
      )}
      <DrawerPresence>
        {buddyTarget && (
          <Buddy
            key={buddyTarget.credential.id}
            credential={buddyTarget.credential}
            initial={buddyTarget.result}
            confirmation={buddyTarget.confirmation}
            onClose={() => setBuddyTarget(null)}
            onDone={(result) => {
              notifyMaintenance(
                t("cred.firstBuddy") +
                  " · " +
                  (buddyTarget.credential.name ?? buddyTarget.credential.id),
                [result],
              );
              resource.reload();
            }}
          />
        )}
      </DrawerPresence>
      <DrawerPresence>
        {trialTarget && (
          <Trial
            credential={trialTarget}
            onClose={() => setTrialTarget(null)}
            onDone={resource.reload}
          />
        )}
      </DrawerPresence>
      <DrawerPresence>
        {drawer === "oauth" && (
          <OAuth
            recoveryProfile={liveDetail ? text(liveDetail.profile) : undefined}
            onClose={() => setDrawer(null)}
            onDone={oauthDone}
          />
        )}
      </DrawerPresence>
      <DrawerPresence>
        {drawer === "import" && (
          <ImportDrawer onClose={() => setDrawer(null)} onDone={resource.reload} />
        )}
      </DrawerPresence>
      <DrawerPresence>
        {detail && liveDetail && (
          <Drawer
            title={t("cred.detailTitle") + " · " + (liveDetail.name ?? liveDetail.id)}
            closeLabel={t("common.closeDrawer")}
            onClose={() => setDetail(null)}
          >
            {progress}
            {growthBanner(growthJobs.byAccount(liveDetail.id))}
            <ErrorNotice message={error} />
            <div className={s.detailBar}>
              <HealthBadge credential={liveDetail} />
              {renderSwitches(liveDetail)}
            </div>
            <Tabs
              label={t("cred.detailTabs")}
              values={DETAIL_TABS}
              selected={detail.tab}
              onChange={(tab) => setDetail({ id: liveDetail.id, tab })}
            />
            {detail.tab === "overview" && (
              <>
                <section className={s.recovery}>
                  <p>{t(`cred.guidance.${detailState}`)}</p>
                  {renderCatalog(liveDetail)}
                  <div className={s.rowActions}>
                    {(detailState === "expired" || detailState === "error") && (
                      <Button variant="primary" disabled={busy} onClick={() => setDrawer("oauth")}>
                        {t("cred.signInAgain")}
                      </Button>
                    )}
                    {detailState === "restricted" && (
                      <Button
                        disabled={busy}
                        variant="primary"
                        onClick={() => setConfirm({ credential: liveDetail, action: "release" })}
                      >
                        {t("cred.release")}
                      </Button>
                    )}
                    {liveDetail.enabled === false && detailState !== "restricted" && (
                      <Button
                        disabled={busy}
                        variant="primary"
                        onClick={() => setFlag(liveDetail, "enabled", true)}
                      >
                        {t("cred.reenable")}
                      </Button>
                    )}
                    {liveDetail.paused === true && (
                      <Button disabled={busy} onClick={() => setFlag(liveDetail, "paused", false)}>
                        {t("cred.resume")}
                      </Button>
                    )}
                    {liveDetail.enabled === true && (
                      <>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => maintain("refresh", liveDetail)}
                        >
                          {t("cred.action.refresh")}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => maintain("sync", liveDetail)}
                        >
                          {t("cred.action.sync")}
                        </Button>
                      </>
                    )}
                    {(detailState === "cooldown" || detailState === "circuit") && (
                      <Button size="sm" disabled={busy} onClick={() => resetCooldown(liveDetail)}>
                        {t("cred.action.reset-cooldown")}
                      </Button>
                    )}
                  </div>
                </section>
                <Panel title={t("cred.overview")}>{renderUsage(liveDetail)}</Panel>
                <HealthHistory key={liveDetail.id} id={liveDetail.id} />
              </>
            )}
            {detail.tab === "credits" && (
              <>
                <div className={s.rowActions}>
                  <Button
                    icon={<Icon name="refresh" spin={running?.key === "sync:" + liveDetail.id} />}
                    disabled={busy || liveDetail.enabled !== true}
                    onClick={() => maintain("sync", liveDetail)}
                  >
                    {t("cred.action.sync")}
                  </Button>
                </div>
                <CreditsPanel credential={liveDetail} now={now} />
              </>
            )}
            {detail.tab === "tasks" && (
              <section className={s.automation}>
                <p className={s.note}>{t("cred.tasksHint")}</p>
                {renderAutomationPanel(liveDetail)}
              </section>
            )}
            {detail.tab === "cooldowns" && (
              <section className={s.recovery}>
                <div className={s.binding}>
                  <span>{t("cred.bindings")}</span>
                  <strong>
                    {Array.isArray(liveDetail.bindings)
                      ? liveDetail.bindings.length
                        ? liveDetail.bindings.map(text).join(", ")
                        : t("cred.noBindings")
                      : t("fusion.common.unknown")}
                  </strong>
                </div>
                <strong>{t("cred.health.cooldown")}</strong>
                <Cooldowns credential={liveDetail} now={now} />
                <p className={s.note}>{t("cred.guidance.cooldown")}</p>
                <div className={s.rowActions}>
                  <Button disabled={busy} onClick={() => resetCooldown(liveDetail)}>
                    {t("cred.clearCooldowns")}
                  </Button>
                </div>
              </section>
            )}
            {detail.tab === "raw" && <Fields data={liveDetail} />}
          </Drawer>
        )}
      </DrawerPresence>
      <DrawerPresence>
        {confirm && (
          <Dialog
            title={t(`cred.confirm.${confirm.action}`)}
            closeLabel={t("common.closeDrawer")}
            onClose={() => setConfirm(null)}
            footer={
              <>
                <Button onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    const { action, credential } = confirm;
                    setConfirm(null);
                    if (action === "release") setFlag(credential, "enabled", true);
                    else if (action === "auto_daily_chat") setFlag(credential, action, true);
                    else maintain(action, credential);
                  }}
                >
                  {t(`cred.confirm.${confirm.action}`)}
                </Button>
              </>
            }
          >
            <strong className={s.target}>{confirm.credential.name ?? confirm.credential.id}</strong>
            <p className={s.note}>{t(`cred.impact.${confirm.action}`)}</p>
          </Dialog>
        )}
      </DrawerPresence>
      <DrawerPresence>
        {deleting && (
          <Drawer
            title={t("cred.deleteTitle")}
            closeLabel={t("common.closeDrawer")}
            dismissDisabled={busy}
            onClose={() => setDeleting(null)}
          >
            <div className={s.warning}>
              <Icon name="alert" size="sm" />
              <div>
                {t("cred.deleteRisk", { name: text(deleting.name) })}
                {deleting.bindings === undefined ? (
                  t("cred.checkBindings")
                ) : deletingModels.length ? (
                  <>
                    {t("cred.bound", { models: deletingModels.join(", ") })}
                    <p>{t("cred.unbindRisk")}</p>
                  </>
                ) : (
                  t("cred.unbound")
                )}
              </div>
            </div>
            <ErrorNotice message={error} />
            <Button
              variant="danger"
              disabled={busy}
              onClick={() =>
                run(() =>
                  api.delete(
                    "/credentials/" +
                      encodeURIComponent(deleting.name!) +
                      (deletingModels.length ? "?unbind=1" : ""),
                  ),
                )
              }
            >
              {t(deletingModels.length ? "cred.unbindDelete" : "cred.confirmDelete")}
            </Button>
          </Drawer>
        )}
      </DrawerPresence>
      <DrawerPresence>
        {drawer === "export" && (
          <Drawer
            title={t("cred.exportTitle")}
            closeLabel={t("common.closeDrawer")}
            dismissDisabled={busy}
            onClose={() => setDrawer(null)}
          >
            <div className={s.warning}>
              <Icon name="alert" size="sm" />
              <div>
                <strong>{t("cred.exportRisk")}</strong>
                <p>{t("cred.exportImpact", { n: liveSelected.length })}</p>
                {liveSelected.length > selectedInView && (
                  <p>{t("cred.hidden", { n: liveSelected.length - selectedInView })}</p>
                )}
              </div>
            </div>
            <ErrorNotice message={error} />
            <Button
              variant="danger"
              disabled={busy || !liveSelected.length}
              onClick={() => {
                setBusy(true);
                setError(null);
                void api
                  .post<Blob>(
                    "/credentials/export",
                    { ids: liveSelected, confirm: true },
                    { responseType: "blob" },
                  )
                  .then((response) => {
                    if (!response.data.size) throw new Error(t("cred.emptyExport"));
                    const type = String(response.headers["content-type"] ?? "");
                    if (type.includes("json") || type.includes("html"))
                      throw new Error(t("cred.invalidExport"));
                    const url = URL.createObjectURL(response.data);
                    const link = document.createElement("a");
                    link.href = url;
                    const header = String(response.headers["content-disposition"] ?? "");
                    link.download = downloadFilename(
                      header,
                      liveSelected.length === 1 ? "credential.info" : "credentials.zip",
                    );
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                    setDrawer(null);
                  })
                  .catch((err: unknown) => setError(errorMessage(err)))
                  .finally(() => setBusy(false));
              }}
            >
              {t("cred.download")}
            </Button>
          </Drawer>
        )}
      </DrawerPresence>
    </Page>
  );
}
