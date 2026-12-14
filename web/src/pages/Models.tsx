import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  catalogScanResponse,
  credentialResponse,
  errorMessage,
  list,
  modelResponse,
  normalizeModelLocks,
  number,
  object,
  statusOf,
  text,
  useResource,
  type CatalogScan,
  type Credential,
  type ModelLock,
  type ModelRule,
  type RecordValue,
} from "../api";
import { credentialHealthLabel, needsAttention } from "../credentialHealth";
import { useFusionResource } from "../fusion/client";
import { t, useT, type MessageKey } from "../i18n";
import {
  HealthSparkline,
  ModelHealthCell,
  SPARKLINE_LIMIT,
  healthFor,
  sparklineKeys,
  useModelHealth,
  useModelSparklines,
  type ModelHealth,
  type SparklineEntry,
} from "../insights";
import type { Job } from "../jobs";
import css from "../models.module.scss";
import {
  CapabilityChips,
  EffortChips,
  ModelMetadata,
  SpecValue,
  effortSummary,
  formatRate,
  modelDisplayName,
  modelSearchText,
  rateOf,
  specRange,
} from "../modelMetadata";
import {
  OutputProbeNote,
  type OutputProbe,
  RateOverrideFields,
  describeProbe,
  formatEstimate,
  measuredNote,
  rateDetails,
  rateSource,
  useOutputProbes,
  useRateProbeJob,
  type RateProbeControl,
  type RateSource,
} from "../modelRates";
import { popoverHost, usePopover } from "../popover";
import { useNarrowViewport } from "../shell/useNarrowViewport";
import {
  Badge,
  Button,
  clearToasts,
  Cluster,
  ConsoleLink,
  Dialog,
  Drawer,
  DrawerPresence,
  Empty,
  ErrorNotice,
  Field,
  Input,
  JobBanner,
  nextSort,
  notify,
  Page,
  Panel,
  ProgressBanner,
  RefreshIcon,
  SearchInput,
  Select,
  Skeleton,
  sortRows,
  Stack,
  Switch,
  Table,
  Toolbar,
  type BadgeTone,
  type TableColumn,
  type TableSort,
} from "../ui";
import { DataValue, profileLabel, profiles } from "../values";

const mediaKindKeys: Record<string, MessageKey> = {
  image: "models.mediaKind.image",
  edit: "models.mediaKind.edit",
  video: "models.mediaKind.video",
};
const validId = (id: string) => /^[A-Za-z0-9_.:/@-]{1,160}$/.test(id) && ![".", ".."].includes(id);
export function validateRule(
  rule: ModelRule,
  models: ModelRule[],
  translate: (key: string) => string = t,
): string | null {
  if (!rule.public_id.trim()) return translate("models.editor.publicRequired");
  if (/\s/.test(rule.public_id)) return translate("models.editor.noWhitespace");
  if (!validId(rule.public_id)) return translate("models.editor.invalidPublic");
  if (!validId(rule.upstream_id ?? rule.id)) return translate("models.editor.invalidUpstream");
  if (rule.routes) {
    if (!rule.routes.length) return translate("models.routes.invalidEmpty");
    const routeIds = new Set<string>();
    let hasWeight = false;
    let hasPositive = false;
    for (const route of rule.routes) {
      if (!validId(route.upstream_id) || routeIds.has(route.upstream_id))
        return translate("models.routes.invalidId");
      routeIds.add(route.upstream_id);
      if (route.weight !== null) {
        hasWeight = true;
        if (!Number.isFinite(route.weight) || route.weight < 0 || route.weight > 1000)
          return translate("models.routes.invalidWeight");
        if (route.enabled && route.weight > 0) hasPositive = true;
      }
    }
    if (hasWeight && !hasPositive) return translate("models.routes.invalidPositive");
  }
  if (
    models.some(
      (m) => m.id !== rule.id && (m.id === rule.public_id || m.public_id === rule.public_id),
    )
  )
    return translate("models.editor.conflict");
  if (rule.credential_ids.length && (rule.region || rule.profile))
    return translate("models.editor.exclusive");
  if (rule.region && !["cn", "intl"].includes(rule.region))
    return translate("models.editor.invalidRegion");
  if (rule.profile && !profiles.includes(rule.profile))
    return translate("models.editor.invalidProduct");
  if (rule.region && rule.profile && !rule.profile.startsWith(`${rule.region}-`))
    return translate("models.editor.mismatch");
  return null;
}
type Mode = "auto" | "accounts" | "region" | "legacy";
function bindingMode(rule: ModelRule): Mode {
  if (rule.credential_ids.length) return rule.region || rule.profile ? "legacy" : "accounts";
  return rule.region || rule.profile ? "region" : "auto";
}
function boundaryScope(model: ModelRule): string {
  if (model.credential_ids.length)
    return t("models.strict", { count: model.credential_ids.length });
  const scope = model.profile || model.region;
  return scope ? profileLabel(scope) : t("models.editor.auto");
}
type Preview = { candidates: RecordValue[]; excluded: RecordValue[] } & Pick<
  ModelRule,
  "capabilities" | "limits" | "metadata_by_profile"
>;
function RoutePreview({ preview }: { preview: Preview }) {
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    result.current?.focus();
    result.current?.scrollIntoView?.({ block: "start" });
  }, [preview]);
  const account = (row: RecordValue, allowed: boolean, index: number) => (
    <div className={css.candidate} key={`${allowed}-${index}`}>
      <div>
        <strong>{typeof row.name === "string" ? row.name : t("models.untitled")}</strong>
        <small className={css.muted}>
          {typeof row.profile === "string" ? profileLabel(row.profile) : t("models.unknownProduct")}
        </small>
      </div>
      <Badge tone={allowed ? "good" : "warn"}>
        {allowed
          ? t("models.editor.candidate")
          : typeof row.reason === "string"
            ? row.reason
            : t("models.editor.unavailable")}
      </Badge>
    </div>
  );
  return (
    <div ref={result} tabIndex={-1} aria-label={t("models.editor.previewTitle")} role="region">
      <Panel
        title={t("models.editor.previewTitle")}
        hint={t("models.editor.previewCounts", {
          accepted: preview.candidates.length,
          excluded: preview.excluded.length,
        })}
      >
        {!preview.candidates.length && (
          <p className={css.note}>{t("models.editor.noCandidates")}</p>
        )}
        <div>
          {preview.candidates.map((row, i) => account(row, true, i))}
          {preview.excluded.map((row, i) => account(row, false, i))}
        </div>
      </Panel>
    </div>
  );
}

/** How one rate reads: the two significant digits, and where the number came from. */
function rateLabel(value: number, kind: RateSource): string {
  return kind === "measured"
    ? t("models.rate.measured", { rate: formatEstimate(value) })
    : kind === "manual"
      ? t("models.rate.manual", { rate: formatEstimate(value) })
      : value === 0
        ? t("models.rate.free")
        : formatRate(value);
}
/** One model's rates per product, and the notes that explain where each came from. */
function rateEntries(model: ModelRule) {
  const details = rateDetails(model);
  const perProfile =
    model.credits_by_profile &&
    typeof model.credits_by_profile === "object" &&
    !Array.isArray(model.credits_by_profile)
      ? Object.entries(model.credits_by_profile)
      : [];
  const unpriced = Object.entries(details).find(
    ([, detail]) => rateSource(detail) === "measured" && detail.measured?.rate == null,
  );
  return { details, perProfile, unpriced };
}
const RateCell = memo(function RateCell({ model }: { model: ModelRule }) {
  const t = useT();
  const rate = rateOf(model.credits);
  const { details, perProfile, unpriced } = rateEntries(model);
  // The headline rate comes from the cheapest product; its provenance decides the label.
  const headline = perProfile.find(([, price]) => rateOf(price) === rate)?.[0];
  const source = headline ? rateSource(details[headline]) : "declared";
  if (rate === null) {
    if (unpriced)
      return (
        <Badge tone="warn" title={measuredNote(unpriced[1])}>
          {t("models.rate.unpriced")}
        </Badge>
      );
    return (
      <span className={css.muted}>
        {model.credits != null && <DataValue value={model.credits} />}
        {t("models.rate.unknown")}
      </span>
    );
  }
  return (
    <Badge
      tone={source === "measured" ? "warn" : rate === 0 ? "good" : "neutral"}
      title={
        source === "measured" && headline
          ? measuredNote(details[headline])
          : source === "manual"
            ? t("models.rate.manualHint")
            : undefined
      }
    >
      {rateLabel(rate, source)}
    </Badge>
  );
});

/** The detail drawer keeps every product's effective price and provenance available on touch. */
function RouteFacts({
  model,
  locks,
  probe,
}: {
  model: ModelRule;
  locks: ModelLock[];
  probe?: OutputProbe;
}) {
  const { details, perProfile } = rateEntries(model);
  const prices = new Map(perProfile);
  const products = new Set([...prices.keys(), ...Object.keys(details)]);
  const name = modelDisplayName(model);
  return (
    <section className={css.detailSection}>
      <dl className={css.metadataFields}>
        {name && (
          <>
            <dt>{t("models.meta.name")}</dt>
            <dd>{name}</dd>
          </>
        )}
        <dt>{t("models.editor.upstream")}</dt>
        <dd>
          {model.upstream_id ?? model.id}
          {model.keep_original && (
            <small className={css.muted}>{t("models.editor.keepId", { id: model.id })}</small>
          )}
        </dd>
        {!!model.routes?.length && (
          <>
            <dt>{t("models.routes.title")}</dt>
            <dd>
              {model.routes.map((route) => (
                <div key={route.upstream_id}>
                  {route.upstream_id}
                  {route.weight !== null && ` · ${t("models.routes.weight")} ${route.weight}`}
                  {!route.enabled && ` · ${t("models.avail.disabled")}`}
                </div>
              ))}
            </dd>
          </>
        )}
        {locks.length > 0 && (
          <>
            <dt>{t("models.locks.title")}</dt>
            <dd className={css.lockList}>{lockTitle(locks)}</dd>
          </>
        )}
        <dt>{t("models.rate.title")}</dt>
        <dd>
          {products.size ? (
            [...products].map((profile) => {
              const detail = details[profile];
              const source = rateSource(detail);
              const value =
                rateOf(prices.get(profile)) ?? detail?.manual ?? detail?.measured?.rate ?? null;
              return (
                <div key={profile}>
                  {profileLabel(profile)} ·{" "}
                  {value === null
                    ? t(source === "measured" ? "models.rate.unpriced" : "models.rate.unknown")
                    : rateLabel(value, source)}
                  {source === "measured" && <p className={css.note}>{measuredNote(detail)}</p>}
                </div>
              );
            })
          ) : (
            <RateCell model={model} />
          )}
        </dd>
        {probe && (
          <>
            <dt>{t("models.col.output")}</dt>
            <dd>
              <OutputProbeNote probe={probe} full />
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}
/**
 * Locks are grouped by (profile, model) in the backend (app/diagnostic.py:93-150), so one
 * model can hit several rows at once — a cn-cli rate limit next to an intl-work backend
 * block. The cell shows the most severe lock and keeps the rest in the tooltip.
 */
const LOCK_SEVERITY: Record<string, number> = { model_block: 2, rate_limit: 1 };
export function locksForModel(locks: ModelLock[], model: ModelRule): ModelLock[] {
  return locks.filter((lock) => lock.model === model.id || lock.model === model.upstream_id);
}
export function worstLock(locks: ModelLock[]): ModelLock | null {
  let worst: ModelLock | null = null;
  for (const lock of locks)
    if (!worst || (LOCK_SEVERITY[lock.kind] ?? 0) > (LOCK_SEVERITY[worst.kind] ?? 0)) worst = lock;
  return worst;
}
function lockLabel(lock: ModelLock): string {
  return lock.kind === "model_block" ? t("models.locks.modelBlock") : t("models.locks.rateLimit");
}
function lockTitle(locks: ModelLock[]): string {
  return locks
    .map((lock) => {
      const parts = [
        profileLabel(lock.profile),
        lockLabel(lock),
        t("models.locks.count", { count: lock.locked_accounts }),
      ];
      if (lock.reason) parts.push(lock.reason);
      return parts.join(" · ");
    })
    .join("\n");
}

/**
 * "N/M accounts" is the number that answers "can this model serve right now".
 * available_credentials is the backend's own routing preview, so the badge never
 * re-derives eligibility in the browser.
 */
export function AvailabilityCell({
  model,
  total,
  locks,
}: {
  model: ModelRule;
  total: number | null;
  locks: ModelLock[];
}) {
  const available = model.available_credentials;
  const disabled = !model.enabled;
  const tone: BadgeTone =
    disabled || available === undefined ? "neutral" : available > 0 ? "good" : "bad";
  const label = disabled
    ? t("models.avail.disabled")
    : available === undefined
      ? t("models.avail.unknown")
      : available > 0
        ? total === null
          ? t("models.avail.accountsOnly", { available })
          : t("models.avail.accounts", { available, total })
        : t("models.avail.none");
  const title = disabled
    ? t("models.avail.reason.disabled")
    : available === undefined
      ? t("models.avail.reason.unknown")
      : available > 0
        ? t("models.avail.hint", { available, total: total ?? "?" })
        : t("models.avail.reason.noAccounts");
  const worst = worstLock(locks);
  return (
    <span className={css.cellLine}>
      <Badge tone={tone} title={title}>
        {label}
      </Badge>
      {worst && (
        <Badge tone={worst.kind === "model_block" ? "bad" : "warn"} title={lockTitle(locks)}>
          {lockLabel(worst)}
          {locks.length > 1 ? ` +${locks.length - 1}` : ""}
        </Badge>
      )}
    </span>
  );
}

type Translate = typeof t;
type ModelColumn = TableColumn<ModelRule>;
type ColumnOptions = {
  totalAccounts: number | null;
  locksByModel: Map<string, ModelLock[]>;
  health: Map<string, ModelHealth>;
  healthState: string | null;
  sparks: Map<string, SparklineEntry>;
  outputProbes: Record<string, OutputProbe>;
  onDetails: (model: ModelRule) => void;
  onEdit: (model: ModelRule) => void;
  onDelete: (model: ModelRule) => void;
  actionsDisabled: boolean;
};

// Put actions with the identity, not in a sticky overlay. With all columns enabled the
// optional metrics can scroll without ever obscuring a button or the adjacent values.
function modelColumns(
  {
    totalAccounts,
    locksByModel,
    health,
    healthState,
    sparks,
    onDetails,
    onEdit,
    onDelete,
    actionsDisabled,
    outputProbes,
  }: ColumnOptions,
  t: Translate,
): ModelColumn[] {
  return [
    {
      id: "id",
      header: t("models.col.id"),
      className: css.idCell,
      sortable: true,
      cell: (model) => (
        <span className={css.identity}>
          <strong className={css.modelName}>{model.public_id}</strong>
          {model.upstream_id && model.upstream_id !== model.public_id && (
            <small className={css.mono}>{model.upstream_id}</small>
          )}
          {(model.custom || !!model.media_kinds?.length || model.embedding || model.rerank) && (
            <span className={css.cellLine}>
              {model.custom && <Badge>{t("models.custom")}</Badge>}
              {model.media_kinds?.map((kind) => (
                <Badge key={kind}>{mediaKindKeys[kind] ? t(mediaKindKeys[kind]) : kind}</Badge>
              ))}
              {model.embedding && <Badge>{t("models.embedding")}</Badge>}
              {model.rerank && <Badge>{t("models.rerank")}</Badge>}
            </span>
          )}
          <span className={css.rowActions}>
            <Button
              size="sm"
              variant="ghost"
              aria-haspopup="dialog"
              aria-label={t("models.details")}
              onClick={() => onDetails(model)}
            >
              {t("models.view")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-haspopup="dialog"
              aria-label={t("models.edit")}
              disabled={actionsDisabled}
              onClick={() => onEdit(model)}
            >
              {t("models.editShort")}
            </Button>
            {model.custom && (
              <Button
                size="sm"
                variant="ghost"
                aria-haspopup="dialog"
                className={css.remove}
                disabled={actionsDisabled}
                onClick={() => onDelete(model)}
              >
                {t("models.routes.remove")}
              </Button>
            )}
          </span>
        </span>
      ),
    },
    {
      id: "availability",
      header: t("models.avail.title"),
      cell: (model) => (
        <AvailabilityCell
          model={model}
          total={totalAccounts}
          locks={locksByModel.get(model.id) ?? noLocks}
        />
      ),
    },
    {
      id: "boundary",
      header: t("models.col.boundary"),
      cell: (model) => (
        <span className={css.scope}>
          {boundaryScope(model)}
          {legacyScope(model) && <Badge tone="warn">{t("models.legacy")}</Badge>}
          {!!model.routes?.length && (
            <small>{t("models.routeCount", { count: model.routes.length })}</small>
          )}
        </span>
      ),
    },
    {
      id: "rate",
      header: t("models.col.rate"),
      cell: (model) => <RateCell model={model} />,
      sortable: true,
    },
    {
      id: "capability",
      header: t("models.col.capability"),
      cell: (model) => <CapabilityChips model={model} />,
    },
    {
      id: "health",
      header: t("models.health.column"),
      cell: (model) => {
        if (healthState) return <small className={css.muted}>{healthState}</small>;
        const spark = sparks.get(model.public_id) ?? sparks.get(model.id);
        return (
          <ModelHealthCell
            name={model.public_id}
            health={healthFor(health, model)}
            spark={
              spark?.rows ? (
                <HealthSparkline name={model.public_id} rows={spark.rows} />
              ) : spark?.loading ? (
                <small className={css.muted}>{t("models.health.loading")}</small>
              ) : undefined
            }
          />
        );
      },
    },
    {
      id: "context",
      header: t("models.col.context"),
      cell: (model) => <SpecValue model={model} kind="input" />,
      sortable: true,
    },
    {
      id: "output",
      header: t("models.col.output"),
      cell: (model) => (
        <>
          <SpecValue model={model} kind="output" />
          <OutputProbeNote
            probe={outputProbes[model.public_id] ?? outputProbes[model.upstream_id ?? model.id]}
          />
        </>
      ),
      sortable: true,
    },
    {
      id: "effort",
      header: t("models.col.effort"),
      cell: (model) => <EffortChips model={model} />,
    },
  ];
}

type CatalogFilter = {
  region: string;
  capability: string;
  effort: string;
  price: string;
  status: string;
};
const emptyFilter: CatalogFilter = {
  region: "",
  capability: "",
  effort: "",
  price: "",
  status: "",
};
const EFFORT_FILTERS = ["low", "medium", "high", "xhigh", "max"];
/**
 * Which region a rule serves, in the order the backend resolves it: an explicit region
 * wins, then the product's prefix, and only then the accounts' own declarations.
 *
 * The last step is the upstream fd78e7a fix: a model that declares no region and no
 * profile but is only declared by intl-work accounts *is* an international model, and
 * filtering by 国际 used to drop it because this function only looked at `region`.
 */
export function modelHasRegion(model: ModelRule, region: "cn" | "intl"): boolean {
  if (model.region) return model.region === region;
  if (model.profile) return model.profile.startsWith(`${region}-`);
  const declarations = model.metadata_by_profile;
  if (!declarations || typeof declarations !== "object" || Array.isArray(declarations))
    return false;
  return Object.keys(declarations).some((profile) => profile.startsWith(`${region}-`));
}
function matchesCatalog(model: ModelRule, filter: CatalogFilter): boolean {
  if (filter.status) {
    const status = !model.enabled
      ? "disabled"
      : model.available_credentials === undefined
        ? "unknown"
        : model.available_credentials > 0
          ? "available"
          : "unavailable";
    if (status !== filter.status) return false;
  }
  if (filter.region) {
    if (filter.region === "auto") {
      if (bindingMode(model) !== "auto") return false;
    } else if (!modelHasRegion(model, filter.region as "cn" | "intl")) return false;
  }
  if (filter.capability === "media_image") {
    if (!model.media_kinds?.some((kind) => kind === "image" || kind === "edit")) return false;
  } else if (filter.capability === "media_video") {
    if (!model.media_kinds?.includes("video")) return false;
  } else if (filter.capability === "embedding" || filter.capability === "rerank") {
    if (!model[filter.capability]) return false;
  } else if (filter.capability) {
    const declared =
      model.capabilities && typeof model.capabilities === "object"
        ? (model.capabilities as RecordValue)
        : {};
    if (declared[filter.capability] !== "supported") return false;
  }
  if (filter.effort) {
    const efforts = effortSummary(model);
    if (filter.effort === "off" ? !efforts.closable : !efforts.options.includes(filter.effort))
      return false;
  }
  if (filter.price === "free" && rateOf(model.credits) !== 0) return false;
  if (filter.price === "paid" && (rateOf(model.credits) ?? 0) <= 0) return false;
  return true;
}

// Both table and cards use exactly the same persisted projection. Identity and
// availability stay visible, including with an older preference that hid availability.
const COLUMNS_KEY = "codebuddy.models.columns";
const COLUMN_KEYS = [
  "rate",
  "capability",
  "health",
  "context",
  "output",
  "effort",
  "boundary",
] as const;
type ColumnKey = (typeof COLUMN_KEYS)[number];
const DEFAULT_HIDDEN: ColumnKey[] = ["context", "output", "effort"];
function readHiddenColumns(): ColumnKey[] | null {
  try {
    const raw = localStorage.getItem(COLUMNS_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((value): value is ColumnKey => COLUMN_KEYS.includes(value as ColumnKey));
  } catch {
    return null;
  }
}
function useColumnVisibility(): { hidden: ColumnKey[]; toggle: (id: ColumnKey) => void } {
  const [hidden, setHidden] = useState(() => readHiddenColumns() ?? DEFAULT_HIDDEN);
  const toggle = (id: ColumnKey) => {
    const next = hidden.includes(id) ? hidden.filter((key) => key !== id) : [...hidden, id];
    setHidden(next);
    try {
      localStorage.setItem(COLUMNS_KEY, JSON.stringify(next));
    } catch {
      // Keep the session setting when local storage is unavailable.
    }
  };
  return { hidden, toggle };
}

/**
 * The column picker. A button plus a popover that popover.ts places and clamps to the
 * viewport (a plain absolute menu opened downward off-screen — P3-2), and that closes on
 * Escape or an outside press, handing focus back to the button that opened it.
 */
function ColumnMenu({
  label,
  columns,
  hidden,
  onToggle,
}: {
  label: string;
  columns: { id: ColumnKey; header: string }[];
  hidden: ColumnKey[];
  onToggle: (id: ColumnKey) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    anchor.current?.querySelector("button")?.focus();
  }, []);
  const placement = usePopover(open, close, anchor, menu, "end");
  const menuId = useId();
  useEffect(() => {
    if (open && placement && !menu.current?.contains(document.activeElement))
      menu.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [open, placement]);
  return (
    <div className={css.menuAnchor} ref={anchor}>
      <Button
        size="sm"
        variant="ghost"
        icon="settings"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
      </Button>
      {open &&
        createPortal(
          <div
            ref={menu}
            id={menuId}
            role="group"
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (next && !event.currentTarget.contains(next) && !anchor.current?.contains(next))
                setOpen(false);
            }}
            aria-label={label}
            className={css.menu}
            style={
              placement
                ? { top: placement.top, left: placement.left, minWidth: placement.minWidth }
                : { visibility: "hidden" }
            }
          >
            {columns.map((column) => (
              <label className={css.menuItem} key={column.id}>
                <input
                  type="checkbox"
                  checked={!hidden.includes(column.id)}
                  onChange={() => onToggle(column.id)}
                />
                {column.header}
              </label>
            ))}
          </div>,
          popoverHost(anchor.current),
        )}
    </div>
  );
}

function AccountBindings({
  credentials,
  selected,
  onChange,
}: {
  credentials: Credential[] | null;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const chosen = useMemo(() => new Set(selected), [selected]);
  const known = useMemo(() => new Set(credentials?.map((row) => row.id)), [credentials]);
  const term = query.trim().toLowerCase();
  const matches = term
    ? credentials?.filter((row) => {
        const profile = typeof row.profile === "string" ? row.profile : "";
        return `${row.name ?? ""} ${row.id} ${profile} ${profileLabel(profile)}`
          .toLowerCase()
          .includes(term);
      })
    : credentials;
  const remove = (id: string) => onChange(selected.filter((value) => value !== id));
  return (
    <fieldset className={css.formGroup}>
      <legend>
        {t("models.editor.choices")} ({selected.length})
      </legend>
      {credentials === null ? (
        <p className={css.note}>{t("models.editor.unloaded")}</p>
      ) : !credentials.length ? (
        <p className={css.note}>{t("models.editor.noAccounts")}</p>
      ) : (
        <>
          {(credentials.length > 6 || query) && (
            <SearchInput
              value={query}
              onChange={setQuery}
              aria-label={t("models.editor.search")}
              placeholder={t("models.editor.search")}
            />
          )}
          <div className={css.choices}>
            {matches?.map((credential) => (
              <label className={css.choice} key={credential.id}>
                <input
                  type="checkbox"
                  checked={chosen.has(credential.id)}
                  onChange={(e) => {
                    if (e.target.checked) onChange([...selected, credential.id]);
                    else remove(credential.id);
                  }}
                />
                <span>
                  <strong>{credential.name ?? credential.id}</strong>
                  <small>
                    {typeof credential.profile === "string"
                      ? profileLabel(credential.profile)
                      : t("models.unknownProduct")}
                  </small>
                </span>
                {needsAttention(credential) && (
                  <Badge tone="warn">
                    {credential.enabled === false && !credential.health
                      ? t("models.avail.disabled")
                      : credentialHealthLabel(credential)}
                  </Badge>
                )}
              </label>
            ))}
            {!matches?.length && <p className={css.note}>{t("models.noMatchHint")}</p>}
          </div>
        </>
      )}
      {selected.map((id) =>
        known.has(id) ? null : (
          <label className={css.check} key={id}>
            <input type="checkbox" checked onChange={() => remove(id)} />
            {id} · {t("models.editor.outside")}
          </label>
        ),
      )}
    </fieldset>
  );
}

// Unchanged catalog groups must stay automatic. A manually edited weight, disabled
// candidate or custom list must survive later edits and enable/disable operations.
function hasSavedRoutes(model: ModelRule) {
  return !!model.routes?.some(
    (route) => model.custom || route.source === "manual" || route.weight !== null || !route.enabled,
  );
}

export function ModelEditor({
  model,
  models,
  credentials,
  revision,
  onClose,
  onSaved,
  rateProbe,
  creating = false,
}: {
  model: ModelRule;
  models: ModelRule[];
  credentials: Credential[] | null;
  revision: number;
  onClose: () => void;
  onSaved: () => void;
  rateProbe?: RateProbeControl;
  creating?: boolean;
}) {
  const t = useT();
  const [rule, setRule] = useState<ModelRule>(() => ({
    ...model,
    upstream_id: model.upstream_id ?? model.id,
    region:
      model.region ||
      (!model.credential_ids.length && profiles.includes(model.profile)
        ? model.profile.split("-")[0]
        : ""),
  }));
  const [mode, setMode] = useState<Mode>(() => bindingMode(model));
  const [expanded, setExpanded] = useState(() => hasSavedRoutes(model));
  const manualRoutes = hasSavedRoutes(rule);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<"save" | "preview" | null>(null);
  const busy = pending !== null;
  const [preview, setPreview] = useState<Preview | null>(null);
  const request = useRef<AbortController | null>(null);
  const suggestions = useId();
  const formId = useId();
  const upstreamOptions = useMemo(
    () => [...new Set(models.map((row) => row.upstream_id ?? row.id))],
    [models],
  );
  useEffect(() => () => request.current?.abort(), []);
  const update = <K extends keyof ModelRule>(key: K, value: ModelRule[K]) => {
    setRule((old) => ({ ...old, [key]: value }));
    setPreview(null);
    setError(null);
  };
  const chooseMode = (next: Mode) => {
    setMode(next);
    setPreview(null);
    setError(null);
    setRule((old) => ({
      ...old,
      credential_ids: next === "accounts" ? old.credential_ids : [],
      region:
        next === "region" ? old.region || (old.profile.startsWith("intl-") ? "intl" : "cn") : "",
      profile: next === "region" ? old.profile : "",
    }));
  };
  const run = (save: boolean) => {
    const invalid =
      validateRule(rule, models, t) ??
      (mode === "accounts" && !rule.credential_ids.length
        ? t("models.editor.selectAccount")
        : null);
    if (invalid) {
      if (rule.routes) setExpanded(true);
      setError(invalid);
      return;
    }
    setError(null);
    setPending(save ? "save" : "preview");
    const controller = new AbortController();
    request.current = controller;
    const payload = {
      ...bulkPayload(rule, rule.enabled, revision),
      credits_override: rule.credits_override ?? {},
    };
    const path = creating ? "/models" : `/models/${encodeURIComponent(model.id)}`;
    const config = { signal: controller.signal };
    void (
      save
        ? creating
          ? api.post(path, payload, config)
          : api.put(path, payload, config)
        : api.post(`${path}/preview`, payload, config)
    )
      .then((response) => {
        if (controller.signal.aborted) return;
        if (save) {
          const result = object(response.data);
          if (!Number.isInteger(result.revision) || Number(result.revision) <= revision)
            throw new Error(t("models.bulk.unconfirmed"));
          onSaved();
          onClose();
        } else {
          const data = object(response.data);
          setPreview({
            candidates: list(data.candidates),
            excluded: list(data.excluded),
            capabilities: data.capabilities,
            limits: data.limits,
            metadata_by_profile: data.metadata_by_profile,
          });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setPending(null);
      });
  };
  const routes = rule.routes ?? [];
  const patchRoute = (index: number, patch: RecordValue) =>
    update(
      "routes",
      routes.map((item, i) => (i === index ? { ...item, ...patch, source: "manual" } : item)),
    );
  return (
    <Drawer
      title={creating ? t("models.add") : t("models.editor.title")}
      closeLabel={t("common.closeDrawer")}
      onClose={onClose}
      dismissDisabled={busy}
      footer={
        <>
          {error && (
            <div className={css.footerError}>
              <ErrorNotice message={error} />
            </div>
          )}
          <Button type="submit" form={formId} value="preview" disabled={busy}>
            {t(pending === "preview" ? "models.editor.previewing" : "models.editor.preview")}
          </Button>
          <Button type="submit" form={formId} variant="primary" value="save" disabled={busy}>
            {t(
              pending === "save"
                ? "models.editor.saving"
                : creating
                  ? "models.editor.create"
                  : "models.editor.save",
            )}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          if (!busy) run(submitter instanceof HTMLButtonElement && submitter.value === "save");
        }}
      >
        <fieldset className={css.formStack} disabled={busy}>
          <div className={css.formGrid}>
            <Field label={t("models.editor.public")}>
              <Input
                value={rule.public_id}
                required
                maxLength={160}
                placeholder={t("models.editor.publicHint")}
                onChange={(e) => update("public_id", e.target.value)}
              />
            </Field>
            <Field label={t("models.editor.upstream")}>
              <Input
                value={rule.upstream_id}
                required
                maxLength={160}
                list={suggestions}
                placeholder={t("models.editor.upstreamHint")}
                onChange={(e) => update("upstream_id", e.target.value)}
              />
            </Field>
          </div>
          <datalist id={suggestions}>
            {upstreamOptions.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
          <Cluster gap="4">
            <label className={css.switchLine}>
              <Switch
                label={t("models.editor.enabled")}
                checked={rule.enabled}
                onChange={(value) => update("enabled", value)}
              />
              <span>{t("models.editor.enabled")}</span>
            </label>
            {!creating && !model.custom && (
              <label className={css.switchLine}>
                <Switch
                  label={t("models.editor.keep")}
                  checked={rule.keep_original}
                  onChange={(value) => update("keep_original", value)}
                />
                <span>{t("models.editor.keep")}</span>
              </label>
            )}
          </Cluster>
          <fieldset className={css.formGroup}>
            <legend>{t("models.editor.mode")}</legend>
            <div className={css.modeGroup}>
              {(["auto", "accounts", "region"] as const).map((value) => (
                <label key={value} className={css.modeOption}>
                  <input
                    type="radio"
                    name={`route-${suggestions}`}
                    value={value}
                    checked={mode === value}
                    onChange={() => chooseMode(value)}
                  />
                  {t(
                    value === "auto"
                      ? "models.editor.auto"
                      : value === "accounts"
                        ? "models.editor.bound"
                        : "models.editor.regionMode",
                  )}
                </label>
              ))}
            </div>
            {mode === "legacy" ? (
              <p className={css.warning}>{t("models.editor.legacy")}</p>
            ) : mode !== "auto" ? (
              <p className={css.note}>{t("models.editor.scopeHint")}</p>
            ) : null}
            {mode === "region" && (
              <div className={css.formGrid}>
                <Field label={t("models.editor.region")}>
                  <Select
                    label={t("models.editor.region")}
                    value={rule.region}
                    onChange={(region) => {
                      setRule((old) => ({
                        ...old,
                        region,
                        profile: old.profile.startsWith(`${region}-`) ? old.profile : "",
                      }));
                      setError(null);
                      setPreview(null);
                    }}
                  >
                    <option value="cn">{t("models.region.cn")} · CN</option>
                    <option value="intl">{t("models.region.intl")} · INTL</option>
                  </Select>
                </Field>
                <Field label={t("models.editor.product")}>
                  <Select
                    label={t("models.editor.product")}
                    value={rule.profile}
                    onChange={(value) => update("profile", value)}
                  >
                    <option value="">{t("models.editor.anyProduct")}</option>
                    {profiles
                      .filter((profile) => profile.startsWith(`${rule.region}-`))
                      .map((profile) => (
                        <option key={profile} value={profile}>
                          {profileLabel(profile)}
                        </option>
                      ))}
                  </Select>
                </Field>
              </div>
            )}
            {mode === "accounts" && (
              <AccountBindings
                credentials={credentials}
                selected={rule.credential_ids}
                onChange={(ids) => update("credential_ids", ids)}
              />
            )}
          </fieldset>
          <details
            className={css.routeOptions}
            open={expanded}
            onToggle={(event) => setExpanded(event.currentTarget.open)}
          >
            <summary>
              {t("models.routes.title")}
              <small>
                {t(manualRoutes ? "models.editor.manual" : "models.editor.inherited")}
                {routes.length > 0 && ` · ${t("models.routeCount", { count: routes.length })}`}
              </small>
            </summary>
            <Stack gap="3">
              <p className={css.note}>{t("models.routes.help")}</p>
              {routes.map((route, index) => (
                <div className={css.routeRow} key={index}>
                  <Input
                    value={route.upstream_id}
                    maxLength={160}
                    list={suggestions}
                    aria-label={t("models.editor.routeId", { index: index + 1 })}
                    placeholder={t("models.editor.upstreamHint")}
                    onChange={(e) => patchRoute(index, { upstream_id: e.target.value })}
                  />
                  <Input
                    type="number"
                    min={0}
                    max={1000}
                    step="any"
                    value={route.weight ?? ""}
                    aria-label={t("models.editor.weight", { index: index + 1 })}
                    placeholder={t("models.routes.weight")}
                    onInvalid={() => setExpanded(true)}
                    onChange={(e) =>
                      patchRoute(index, {
                        weight: e.target.value === "" ? null : Number(e.target.value),
                      })
                    }
                  />
                  <label className={css.check}>
                    <input
                      type="checkbox"
                      checked={route.enabled}
                      onChange={(e) => patchRoute(index, { enabled: e.target.checked })}
                    />
                    {t("models.routes.enabled")}
                  </label>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      update(
                        "routes",
                        routes
                          .filter((_, i) => i !== index)
                          .map((item) => ({ ...item, source: "manual" })),
                      )
                    }
                  >
                    {t("models.routes.remove")}
                  </Button>
                </div>
              ))}
              <Cluster gap="2">
                <Button
                  icon="plus"
                  size="sm"
                  disabled={routes.length >= 100}
                  onClick={() =>
                    update("routes", [
                      ...routes,
                      {
                        upstream_id: routes.length ? "" : (rule.upstream_id ?? ""),
                        weight: null,
                        enabled: true,
                        source: "manual",
                      },
                    ])
                  }
                >
                  {t("models.routes.add")}
                </Button>
                {(manualRoutes || rule.routes?.length === 0) && (
                  <Button size="sm" variant="ghost" onClick={() => update("routes", undefined)}>
                    {t("models.editor.clearRoutes")}
                  </Button>
                )}
              </Cluster>
            </Stack>
          </details>
          {!creating && !model.custom && (
            <RateOverrideFields
              model={model}
              value={rule.credits_override ?? {}}
              onChange={(next) => update("credits_override", next)}
              probe={rateProbe}
              disabled={busy}
            />
          )}
        </fieldset>
      </form>
      {preview && (
        <>
          <RoutePreview preview={preview} />
          <ModelMetadata model={preview} />
        </>
      )}
    </Drawer>
  );
}
const emptyRule: ModelRule = {
  id: "",
  public_id: "",
  upstream_id: "",
  enabled: true,
  keep_original: false,
  region: "",
  profile: "",
  credential_ids: [],
};
type BulkAction = "enable" | "disable";
/**
 * PUT /admin/models/{id} rewrites the whole rule: a body carrying only
 * {revision, enabled} silently drops public_id, keep_original, the region/profile scope
 * and every account binding, and still answers 200. Bulk writes replay the full rule.
 */
export function bulkPayload(model: ModelRule, enabled: boolean, revision: number) {
  return {
    revision,
    public_id: model.public_id,
    upstream_id: model.upstream_id ?? model.id,
    ...(hasSavedRoutes(model) ? { routes: model.routes } : {}),
    ...(model.credits_override ? { credits_override: model.credits_override } : {}),
    enabled,
    keep_original: model.keep_original,
    region: model.region || null,
    profile: model.profile || null,
    credential_ids: model.credential_ids,
  };
}
/** Legacy rows mix an account list with a region/profile scope; replaying them is rejected. */
export function legacyScope(model: ModelRule): boolean {
  return model.credential_ids.length > 0 && Boolean(model.region || model.profile);
}

const catalogSortValues = {
  id: (model: ModelRule) => model.public_id,
  rate: (model: ModelRule) => rateOf(model.credits) ?? undefined,
};

function sortedRows(rows: ModelRule[], sort: TableSort) {
  if (sort?.id !== "context" && sort?.id !== "output")
    return sortRows(rows, catalogSortValues, sort);
  // A window can span multiple products and declarations. Compute it once per model,
  // not for both sides of every comparator call.
  const key = sort.id === "context" ? "maxInputTokens" : "maxOutputTokens";
  const values = new Map<string, number | undefined>();
  for (const model of rows) values.set(model.id, specRange(model, key).at(-1));
  return sortRows(rows, { [sort.id]: (model) => values.get(model.id) }, sort);
}

function rateProbeTitle(job: Job) {
  return job.meta.scope === "all"
    ? t("models.probe.all")
    : t("models.probe.title", { model: text(job.meta.scope) });
}

function notifyRateProbe(job: Job) {
  notify({
    key: "rate-probe",
    tone: (number(job.meta.failed) ?? 0) > 0 ? "warn" : "good",
    title: t("models.probe.complete", { title: rateProbeTitle(job) }),
    body: job.total
      ? t("models.probe.summary", {
          billed: text(job.meta.billed),
          free: text(job.meta.free),
          failed: text(job.meta.failed),
        })
      : t("models.probe.noFree"),
  });
}

const scanSummary = (scan: CatalogScan) =>
  t("models.scanSummary", {
    success: scan.success,
    failed: scan.failed,
    differences: scan.differences,
  });

function notifyScan(scan: CatalogScan) {
  const versions = Object.entries(scan.profiles)
    .filter(([, row]) => row.distinct > 1)
    .map(([name, row]) => t("models.scanVersions", { name, count: row.distinct }))
    .join(" · ");
  const failed = scan.status === "failed";
  notify({
    key: "scan",
    tone: failed ? "bad" : scan.failed > 0 ? "warn" : "good",
    title: t(failed ? "models.scanFailed" : "models.scanDone"),
    body: (
      <>
        <span>{scanSummary(scan)}</span>
        {failed && scan.error && <span>{scan.error}</span>}
        {versions && <span>{versions}</span>}
        {(failed || scan.failed > 0) && <span>{t("models.scanRetained")}</span>}
      </>
    ),
  });
}

const CatalogTable = memo(function CatalogTable({
  rows,
  columns,
  selected,
  onChange,
  sort,
  onSort,
}: {
  rows: ModelRule[];
  columns: ModelColumn[];
  selected: ReadonlySet<string>;
  onChange: (selection: ReadonlySet<string>) => void;
  sort: TableSort;
  onSort: (id: string) => void;
}) {
  const t = useT();
  return (
    <Table
      className={css.catalog}
      compactBelow={0}
      label={t("models.catalog")}
      columns={columns}
      rows={rows}
      rowKey={(model) => model.id}
      sort={sort}
      onSort={onSort}
      sortName={(label, direction) =>
        direction === "none"
          ? label
          : t(direction === "ascending" ? "models.filter.asc" : "models.filter.desc", { label })
      }
      selection={{
        selected,
        onChange,
        rowLabel: (model) => t("models.select.row", { name: model.public_id }),
        selectAllLabel: t("models.select.all"),
      }}
    />
  );
});

const noModels: ModelRule[] = [];
const noLocks: ModelLock[] = [];

export function Models() {
  const t = useT();
  const resource = useResource("/models", modelResponse, { cache: true });
  const models = resource.data?.models ?? noModels;
  const credentials = useResource("/credentials", credentialResponse, { cache: true });
  // Advisory only: without the diagnostic endpoint the table still shows the account
  // counts the model catalog itself reports.
  const diagnostic = useFusionResource("/admin/diagnostic", null, normalizeModelLocks);
  const locksByModel = useMemo(() => {
    const locks = diagnostic.data?.model_locks;
    const matched = new Map<string, ModelLock[]>();
    if (!locks?.length) return matched;
    const byName = new Map<string, ModelLock[]>();
    for (const lock of locks) {
      const bucket = byName.get(lock.model);
      if (bucket) bucket.push(lock);
      else byName.set(lock.model, [lock]);
    }
    for (const model of models) {
      const local = byName.get(model.id);
      const upstream = model.upstream_id ? byName.get(model.upstream_id) : undefined;
      // Preserve diagnostic order on ties when the rule and upstream both have locks.
      if (local && upstream && local !== upstream)
        matched.set(model.id, locksForModel(locks, model));
      else if (local) matched.set(model.id, local);
      else if (upstream) matched.set(model.id, upstream);
    }
    return matched;
  }, [diagnostic.data, models]);
  const totalAccounts = credentials.data?.length ?? null;
  const [query, setQuery] = useState("");
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const detailed = detailsId ? models.find((model) => model.id === detailsId) : null;
  // Keep the draft and its optimistic-lock revision together during catalog refreshes.
  const [editor, setEditor] = useState<{ model: ModelRule; revision: number } | null>(null);
  const [deleting, setDeleting] = useState<{ model: ModelRule; revision: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scan, setScan] = useState<CatalogScan | null>(null);
  const [scanBusy, setScanBusy] = useState(false);
  const { hidden, toggle: toggleColumn } = useColumnVisibility();
  const outputProbes = useOutputProbes(!!detailed || !hidden.includes("output"));
  const rateJob = useRateProbeJob((job) => {
    resource.reload();
    notifyRateProbe(job);
  });
  // Only a scan this page watched finish raises a toast; a reload does not repeat an old one.
  const scanRunning = useRef(false);
  const readingScan = useRef<AbortController | null>(null);
  const reload = resource.reload;
  const loadScan = useCallback(() => {
    if (readingScan.current) return;
    const controller = new AbortController();
    readingScan.current = controller;
    void api
      .get("/models/scan", { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        const next = catalogScanResponse(response.data);
        setScan(next);
        if (next.status !== "running" && scanRunning.current) {
          reload();
          notifyScan(next);
        }
        scanRunning.current = next.status === "running";
      })
      .catch(() => {
        // Passive status reads are advisory; a failed submission is shown below.
      })
      .finally(() => {
        if (readingScan.current === controller) readingScan.current = null;
      });
  }, [reload]);
  useEffect(() => {
    loadScan();
    return () => {
      readingScan.current?.abort();
      readingScan.current = null;
    };
  }, [loadScan]);
  useEffect(() => {
    if (scan?.status !== "running") return;
    const timer = setInterval(loadScan, 2000);
    return () => clearInterval(timer);
  }, [scan?.status, loadScan]);
  const startScan = () => {
    if (scanBusy || scanRunning.current) return;
    readingScan.current?.abort();
    readingScan.current = null;
    setScanBusy(true);
    setError(null);
    void api
      .post("/models/scan")
      .then((response) => {
        const next = catalogScanResponse(response.data);
        scanRunning.current = next.status === "running";
        setScan(next);
        if (!scanRunning.current) {
          reload();
          notifyScan(next);
        }
      })
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() => setScanBusy(false));
  };
  const toggleGuard = (key: "model_guard" | "model_capability_guard", next: boolean) => {
    if (!resource.data || busy) return;
    setBusy(true);
    setError(null);
    void api
      .patch("/settings", {
        revision: resource.data.revision,
        values: { [key]: next },
      })
      .then(() => {
        notify({
          key: "guard",
          tone: "good",
          title: t("models.guard.saved", {
            name: t(key === "model_guard" ? "models.guard.catalog" : "models.guard.capability"),
            state: t(next ? "models.guard.on" : "models.guard.off"),
          }),
          body: key === "model_capability_guard" && !next ? t("models.guard.hint") : undefined,
        });
        resource.reload();
      })
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() => setBusy(false));
  };
  const [filter, setFilter] = useState<CatalogFilter>(emptyFilter);
  const [sort, setSort] = useState<TableSort>(null);
  const [moreFilters, setMoreFilters] = useState(false);
  const narrow = useNarrowViewport();
  const [toolsOpen, setToolsOpen] = useState(false);
  const showTools = !narrow || toolsOpen;
  const filtersId = useId();
  const extraCount = Number(!!filter.effort) + Number(!!filter.price);
  const terms = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const searching = terms.length > 0;
  const filtering = searching || Object.values(filter).some(Boolean);
  const searchIndex = useMemo(
    () => (searching ? models.map(modelSearchText) : null),
    [models, searching],
  );
  const rows = useMemo(() => {
    if (!filtering) return models;
    return models.filter((model, index) => {
      if (searchIndex && !terms.every((term) => searchIndex[index].includes(term))) return false;
      return matchesCatalog(model, filter);
    });
  }, [models, searchIndex, terms, filter, filtering]);

  const [bulkAction, setBulkAction] = useState<BulkAction | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set<string>());
  // Seven-day health: one shared aggregate covers every row, while sparklines are
  // loaded only for the busiest rows of the current view (see insights.tsx).
  const modelHealth = useModelHealth();
  const showHealth = !hidden.includes("health");
  const sparkKeys = useMemo(
    () => (showHealth ? sparklineKeys(rows, modelHealth.byModel) : []),
    [rows, modelHealth.byModel, showHealth],
  );
  const sparks = useModelSparklines(sparkKeys);
  const healthState = modelHealth.error
    ? t("models.health.unavailable")
    : modelHealth.loading
      ? t("models.health.loading")
      : null;
  const revision = resource.data?.revision;
  const editModel = useCallback(
    (model: ModelRule) => {
      if (revision !== undefined) setEditor({ model, revision });
    },
    [revision],
  );
  const actionsDisabled = bulkBusy || busy;
  const columns = useMemo(
    () =>
      modelColumns(
        {
          totalAccounts,
          locksByModel,
          health: modelHealth.byModel,
          healthState,
          sparks,
          outputProbes,
          onDetails: (model) => setDetailsId(model.id),
          onEdit: editModel,
          onDelete: (model) => {
            if (revision !== undefined) setDeleting({ model, revision });
            setError(null);
          },
          actionsDisabled,
        },
        t,
      ),
    [
      totalAccounts,
      locksByModel,
      revision,
      actionsDisabled,
      modelHealth.byModel,
      healthState,
      sparks,
      outputProbes,
      editModel,
      t,
    ],
  );
  const visibleColumns = useMemo(
    () => columns.filter((column) => !hidden.includes(column.id as ColumnKey)),
    [columns, hidden],
  );
  const ordered = useMemo(() => sortedRows(rows, sort), [rows, sort]);
  const toggleSort = useCallback((columnId: string) => {
    const descFirst = columnId === "context" || columnId === "output";
    setSort((old) =>
      old?.id === columnId && old.desc !== descFirst ? null : nextSort(old, columnId, descFirst),
    );
  }, []);
  const resetView = () => {
    setQuery("");
    setFilter(emptyFilter);
    setSort(null);
  };

  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const bulkTargets = useMemo(
    () => (selected.size ? models.filter((model) => selected.has(model.id)) : noModels),
    [models, selected],
  );
  const bulkRunnable = useMemo(
    () => bulkTargets.filter((model) => !legacyScope(model)),
    [bulkTargets],
  );
  const bulkSkipped = bulkTargets.length - bulkRunnable.length;
  const hiddenCount = useMemo(
    () =>
      filtering && bulkTargets.length
        ? bulkTargets.length - rows.reduce((count, row) => count + Number(selected.has(row.id)), 0)
        : 0,
    [bulkTargets, filtering, rows, selected],
  );
  const openBulk = (action: BulkAction) => {
    setBulkAction(action);
    setBulkError(null);
    setBulkNotice(null);
    setBulkProgress(null);
  };
  const runBulk = async (action: BulkAction) => {
    if (!resource.data || bulkBusy) return;
    const enabled = action === "enable";
    const targets = bulkRunnable;
    const total = targets.length;
    if (!total) {
      setBulkError(t("models.bulk.nothingRunnable"));
      return;
    }
    setBulkBusy(true);
    setBulkError(null);
    setBulkNotice(null);
    setBulkProgress({ done: 0, total });
    // revision is a global CAS token: every write must chain the revision the previous
    // one returned, otherwise the second request is rejected with 409.
    let revision = resource.data.revision;
    let done = 0;
    let failure: string | null = null;
    for (const model of targets) {
      try {
        const response = await api.put(
          `/models/${encodeURIComponent(model.id)}`,
          bulkPayload(model, enabled, revision),
        );
        const result = object(response.data);
        const next = Number(result.revision);
        if (!Number.isInteger(next) || next <= revision)
          throw new Error(t("models.bulk.unconfirmed"));
        revision = next;
        done += 1;
        setSelected((old) => {
          const copy = new Set(old);
          copy.delete(model.id);
          return copy;
        });
        setBulkProgress({ done, total });
      } catch (err: unknown) {
        failure = statusOf(err) === 409 ? t("models.bulk.conflict") : errorMessage(err);
        break;
      }
    }
    setBulkBusy(false);
    if (done) resource.reload();
    if (failure) {
      setBulkError(done ? t("models.bulk.stopped", { done, total, message: failure }) : failure);
      return;
    }
    setBulkNotice(
      [
        t("models.bulk.done", {
          action: enabled ? t("models.bulk.action.enable") : t("models.bulk.action.disable"),
          count: done,
        }),
        bulkSkipped ? t("models.bulk.legacySkipped", { count: bulkSkipped }) : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    setBulkAction(null);
    setBulkProgress(null);
  };
  const guard = (key: "model_guard" | "model_capability_guard") => {
    const enabled = resource.data?.[key];
    const catalog = key === "model_guard";
    const locked =
      resource.data?.[catalog ? "model_guard_locked" : "model_capability_guard_locked"];
    const state = t(
      enabled === undefined
        ? "models.cap.unknown"
        : enabled
          ? "models.guard.on"
          : "models.guard.off",
    );
    return (
      <label className={css.switchLine}>
        <Switch
          label={t(catalog ? "models.guard.catalog" : "models.guard.capability")}
          checked={enabled === true}
          disabled={actionsDisabled || enabled === undefined || locked}
          onChange={(next) => toggleGuard(key, next)}
        />
        <span>
          {t(catalog ? "models.guard.catalogState" : "models.guard.capabilityState", { state })}
        </span>
        {locked && <small className={css.muted}>{t("models.guard.locked")}</small>}
      </label>
    );
  };
  const scanning = scan?.status === "running";
  const probing = rateJob.job?.status === "running";
  const count = filtering
    ? t("models.matches", { count: rows.length, total: models.length })
    : t("models.count", { count: models.length });
  return (
    <Page
      title={t("nav.models")}
      actions={
        <>
          <Button
            icon={<RefreshIcon spinning={resource.refreshing || credentials.refreshing} />}
            onClick={() => {
              clearToasts();
              resource.reload();
              credentials.reload();
              diagnostic.reload();
              if (showHealth) modelHealth.reload();
            }}
          >
            {t("models.refresh")}
          </Button>
          <Button
            variant="primary"
            icon="plus"
            disabled={!resource.data || actionsDisabled}
            onClick={() => editModel(emptyRule)}
          >
            {t("models.add")}
          </Button>
        </>
      }
    >
      {resource.loading && !resource.data ? (
        <Skeleton
          variant="table"
          label={t("models.loading")}
          cells={["text", "badge", "badge", "twoLine"]}
        />
      ) : null}
      <ErrorNotice
        message={resource.error}
        retry={{ label: t("common.retry"), onClick: resource.reload }}
      />
      {!deleting && <ErrorNotice message={error} />}
      {!editor && <ErrorNotice message={rateJob.error} />}
      {probing && rateJob.job && (
        <JobBanner
          title={rateProbeTitle(rateJob.job)}
          job={rateJob.job}
          preparingLabel={t("models.probe.preparing")}
          runningPrefix=""
          describe={describeProbe}
        />
      )}
      <ErrorNotice
        message={credentials.error}
        retry={{ label: t("common.retry"), onClick: credentials.reload }}
      />
      {/* Bulk runs report through a banner (they can end half-done); the guard
          switches report through the toast they already raise. */}
      {bulkNotice && (
        <p className={css.successNotice} role="status">
          {bulkNotice}
        </p>
      )}
      {scanning && (
        <ProgressBanner title={t("models.scan")} completed={scan.completed} total={scan.total}>
          <small>{scanSummary(scan)}</small>
        </ProgressBanner>
      )}
      <section className={css.workbench} aria-label={t("models.catalog")}>
        <div className={css.filters}>
          <SearchInput
            className={css.search}
            aria-label={t("models.search")}
            placeholder={t("models.searchHint")}
            value={query}
            onChange={setQuery}
          />
          <Select
            label={t("models.filter.status")}
            value={filter.status}
            onChange={(status) => setFilter({ ...filter, status })}
          >
            <option value="">{t("models.filter.allStatus")}</option>
            <option value="unavailable">{t("models.avail.none")}</option>
            <option value="available">{t("models.filter.available")}</option>
            <option value="disabled">{t("models.avail.disabled")}</option>
            <option value="unknown">{t("models.avail.unknown")}</option>
          </Select>
          <Select
            label={t("models.filter.region")}
            value={filter.region}
            onChange={(region) => setFilter({ ...filter, region })}
          >
            <option value="">{t("models.filter.allRegions")}</option>
            <option value="auto">{t("models.editor.auto")}</option>
            <option value="cn">{t("models.region.cn")}</option>
            <option value="intl">{t("models.region.intl")}</option>
          </Select>
          <Select
            label={t("models.filter.capability")}
            value={filter.capability}
            onChange={(capability) => setFilter({ ...filter, capability })}
          >
            <option value="">{t("models.filter.allCapabilities")}</option>
            <option value="media_image">{t("models.filter.image")}</option>
            <option value="media_video">{t("models.filter.video")}</option>
            <option value="images">{t("models.filter.vision")}</option>
            <option value="tools">{t("models.filter.tools")}</option>
            <option value="reasoning">{t("models.filter.reasoning")}</option>
            <option value="embedding">{t("models.embedding")}</option>
            <option value="rerank">{t("models.rerank")}</option>
          </Select>
          <Button
            icon="chevron"
            aria-expanded={moreFilters}
            aria-controls={filtersId}
            onClick={() => setMoreFilters(!moreFilters)}
          >
            {t("models.filter.more")}
            {extraCount > 0 && ` (${extraCount})`}
          </Button>
        </div>
        <div id={filtersId} className={css.extraFilters} hidden={!moreFilters}>
          <Select
            label={t("models.filter.effort")}
            value={filter.effort}
            onChange={(effort) => setFilter({ ...filter, effort })}
          >
            <option value="">{t("models.filter.allEfforts")}</option>
            <option value="off">{t("models.filter.off")}</option>
            {EFFORT_FILTERS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
          <Select
            label={t("models.filter.price")}
            value={filter.price}
            onChange={(price) => setFilter({ ...filter, price })}
          >
            <option value="">{t("models.filter.allPrices")}</option>
            <option value="free">{t("models.filter.free")}</option>
            <option value="paid">{t("models.filter.paid")}</option>
          </Select>
        </div>
        <Toolbar split>
          <Cluster gap="2">
            {resource.data && (
              <span className={css.count} role="status">
                {count}
              </span>
            )}
            {(filtering || sort) && (
              <Button size="sm" variant="ghost" onClick={resetView}>
                {t("models.filter.reset")}
              </Button>
            )}
            <ColumnMenu
              label={t("models.col.toggle")}
              columns={columns.filter((column): column is ModelColumn & { id: ColumnKey } =>
                COLUMN_KEYS.includes(column.id as ColumnKey),
              )}
              hidden={hidden}
              onToggle={(id) => {
                if (sort?.id === id) setSort(null);
                toggleColumn(id);
              }}
            />
          </Cluster>
          {narrow && (
            <Button
              size="sm"
              className={css.toolsToggle}
              icon="chevron"
              aria-expanded={toolsOpen}
              onClick={() => setToolsOpen(!toolsOpen)}
            >
              {t("models.tools")}
            </Button>
          )}
          {showTools && (
            <Cluster gap="2">
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshIcon spinning={scanBusy || scanning} />}
                aria-label={scanning ? undefined : t("models.scan")}
                disabled={scanBusy || scanning}
                onClick={startScan}
                title={t("models.scanHint")}
              >
                {scanning
                  ? t("models.scanning", { done: scan.completed, total: scan.total })
                  : t("models.scanShort")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={probing ? <RefreshIcon spinning /> : "coin"}
                aria-haspopup="dialog"
                aria-label={probing ? undefined : t("models.probe.all")}
                disabled={probing || rateJob.submitting}
                onClick={() => rateJob.request("all")}
              >
                {probing && rateJob.job
                  ? t("models.probe.running", {
                      done: rateJob.job.completed,
                      total: rateJob.job.total,
                    })
                  : t("models.probe.short")}
                {!probing && <small className={css.risk}>{t("models.probe.risk")}</small>}
              </Button>
            </Cluster>
          )}
        </Toolbar>
        {showTools && resource.data && (
          <section className={css.catalogTools} aria-label={t("models.guard.title")}>
            <div className={css.policyHeading}>
              <strong>{t("models.guard.title")}</strong>
              <small className={css.muted}>{t("models.guard.scope")}</small>
            </div>
            {guard("model_guard")}
            {guard("model_capability_guard")}
          </section>
        )}
        {bulkTargets.length > 0 && (
          <div className={css.bulkBar} role="region" aria-label={t("models.bulk.region")}>
            <span className={css.bulkCount} aria-live="polite">
              {t("models.selected")} <strong>{bulkTargets.length}</strong>
            </span>
            {hiddenCount > 0 && <small>{t("models.hiddenSelected", { count: hiddenCount })}</small>}
            <Button
              size="sm"
              variant="ghost"
              disabled={bulkBusy}
              onClick={() => setSelected(new Set<string>())}
            >
              {t("models.bulk.clear")}
            </Button>
            <Cluster gap="2">
              <Button size="sm" disabled={actionsDisabled} onClick={() => openBulk("enable")}>
                {t("models.bulk.enable")}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={actionsDisabled}
                onClick={() => openBulk("disable")}
              >
                {t("models.bulk.disable")}
              </Button>
            </Cluster>
          </div>
        )}
        {rows.length ? (
          <CatalogTable
            rows={ordered}
            columns={visibleColumns}
            selected={selected}
            onChange={setSelected}
            sort={sort}
            onSort={toggleSort}
          />
        ) : resource.error || !resource.data ? null : (
          <Empty
            title={t(filtering ? "models.noMatch" : "models.empty")}
            tone={filtering ? "filtered" : "initial"}
            action={
              filtering ? (
                <Button onClick={resetView}>{t("common.clearFilters")}</Button>
              ) : (
                <ConsoleLink href="/dashboard/routing?section=credentials">
                  {t("models.accounts")}
                </ConsoleLink>
              )
            }
          >
            {t(filtering ? "models.noMatchHint" : "models.emptyHint")}
          </Empty>
        )}
        {sparkKeys.length > 0 && rows.length > SPARKLINE_LIMIT && (
          <p className={css.note}>{t("models.health.partial", { count: SPARKLINE_LIMIT })}</p>
        )}
      </section>
      <DrawerPresence>
        {detailed && (
          <Drawer
            title={`${t("models.details")} · ${detailed.public_id}`}
            closeLabel={t("common.closeDrawer")}
            onClose={() => setDetailsId(null)}
            footer={
              <Button
                variant="primary"
                disabled={actionsDisabled}
                onClick={() => editModel(detailed)}
              >
                {t("models.edit")}
              </Button>
            }
          >
            <RouteFacts
              model={detailed}
              locks={locksByModel.get(detailed.id) ?? noLocks}
              probe={
                outputProbes[detailed.public_id] ??
                outputProbes[detailed.upstream_id ?? detailed.id]
              }
            />
            <ModelMetadata model={detailed} totalAccounts={totalAccounts} />
          </Drawer>
        )}
      </DrawerPresence>
      <DrawerPresence>
        {bulkAction && resource.data && (
          <Drawer
            title={t("models.bulk.title", {
              action: bulkAction === "enable" ? t("models.bulk.enable") : t("models.bulk.disable"),
            })}
            closeLabel={t("common.closeDrawer")}
            onClose={() => {
              if (bulkBusy) return;
              setBulkAction(null);
              setBulkProgress(null);
              setBulkError(null);
            }}
            dismissDisabled={bulkBusy}
          >
            <p className={css.note}>
              {bulkAction === "enable" ? t("models.bulk.enableDesc") : t("models.bulk.disableDesc")}{" "}
              {t("models.bulk.reason")}
            </p>
            <p className={css.note}>
              {t("models.bulk.affected", {
                action:
                  bulkAction === "enable"
                    ? t("models.bulk.action.enable")
                    : t("models.bulk.action.disable"),
                count: bulkRunnable.length,
              })}
            </p>
            <ul className={css.bulkList}>
              {bulkTargets.map((model) => (
                <li className={css.bulkListItem} key={model.id}>
                  <code>{model.public_id}</code>
                  {legacyScope(model) ? (
                    <Badge tone="warn">{t("models.bulk.legacy")}</Badge>
                  ) : model.credential_ids.length ? (
                    <Badge tone="neutral">
                      {t("models.bulk.accounts", { count: model.credential_ids.length })}
                    </Badge>
                  ) : model.available_credentials === 0 ? (
                    <Badge tone="warn">{t("models.bulk.noAccounts")}</Badge>
                  ) : (
                    <Badge tone="neutral">
                      {model.profile || model.region
                        ? profileLabel(model.profile || model.region)
                        : t("models.bulk.auto")}
                    </Badge>
                  )}
                </li>
              ))}
            </ul>
            {bulkSkipped > 0 && (
              <p className={css.warning}>
                {t("models.bulk.legacySkipped", { count: bulkSkipped })}
              </p>
            )}
            {bulkProgress && (
              <div className={css.bulkProgress}>
                <span>
                  {t("models.bulk.progress", {
                    done: bulkProgress.done,
                    total: bulkProgress.total,
                  })}
                </span>
                <span className={css.bulkProgressBar} aria-hidden="true">
                  <span
                    style={{
                      width: `${bulkProgress.total ? (bulkProgress.done / bulkProgress.total) * 100 : 0}%`,
                    }}
                  />
                </span>
              </div>
            )}
            <ErrorNotice message={bulkError} />
            {bulkError && <p className={css.note}>{t("models.bulk.retryHint")}</p>}
            <Cluster gap="2">
              <Button
                disabled={bulkBusy}
                onClick={() => {
                  setBulkAction(null);
                  setBulkProgress(null);
                  setBulkError(null);
                }}
              >
                {t("models.bulk.cancel")}
              </Button>
              <Button
                variant={bulkAction === "disable" ? "danger" : "primary"}
                disabled={bulkBusy || bulkRunnable.length === 0}
                onClick={() => void runBulk(bulkAction)}
              >
                {bulkBusy
                  ? t("models.bulk.running")
                  : t("models.bulk.confirm", {
                      action:
                        bulkAction === "enable"
                          ? t("models.bulk.action.enable")
                          : t("models.bulk.action.disable"),
                    })}
              </Button>
            </Cluster>
          </Drawer>
        )}
      </DrawerPresence>
      <DrawerPresence>
        {editor && (
          <ModelEditor
            model={editor.model}
            creating={editor.model === emptyRule}
            models={models}
            credentials={credentials.data}
            revision={editor.revision}
            onClose={() => setEditor(null)}
            onSaved={resource.reload}
            rateProbe={rateJob}
          />
        )}
      </DrawerPresence>
      <DrawerPresence>
        {rateJob.target && (
          <Dialog
            title={t(
              rateJob.target === "all" ? "models.probe.confirmAll" : "models.probe.confirmOne",
            )}
            closeLabel={t("models.probe.close")}
            onClose={rateJob.cancel}
            dismissDisabled={rateJob.submitting}
            footer={
              <>
                <Button disabled={rateJob.submitting} onClick={rateJob.cancel}>
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={rateJob.submitting || rateJob.job?.status === "running"}
                  onClick={rateJob.confirm}
                >
                  {rateJob.submitting
                    ? t("models.probe.sending")
                    : rateJob.job?.status === "running"
                      ? t("models.probe.busy")
                      : t("models.probe.start")}
                </Button>
              </>
            }
          >
            <p className={css.note}>
              {rateJob.target === "all"
                ? t("models.probe.allImpact")
                : t("models.probe.oneImpact", {
                    model: rateJob.target.upstream_id ?? rateJob.target.id,
                  })}
            </p>
            <p className={css.warning}>
              <strong>{t("models.probe.cost")}</strong> {t("models.probe.reference")}
            </p>
          </Dialog>
        )}
      </DrawerPresence>
      <DrawerPresence>
        {deleting && resource.data && (
          <Dialog
            title={t("models.deleteTitle")}
            closeLabel={t("common.closeDrawer")}
            onClose={() => {
              setDeleting(null);
              setError(null);
            }}
            dismissDisabled={busy}
            footer={
              <>
                <Button
                  disabled={busy}
                  onClick={() => {
                    setDeleting(null);
                    setError(null);
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    void api
                      .delete(`/models/${encodeURIComponent(deleting.model.id)}`, {
                        data: { revision: deleting.revision },
                      })
                      .then((response) => {
                        if (object(response.data).ok !== true)
                          throw new Error(t("models.deleteFailed"));
                        setDeleting(null);
                        resource.reload();
                      })
                      .catch((err: unknown) => setError(errorMessage(err)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {t(busy ? "models.deleting" : "models.confirmDelete")}
                </Button>
              </>
            }
          >
            <p className={css.warning}>
              {t("models.deleteImpact", { id: deleting.model.public_id })}
            </p>
            <ErrorNotice message={error} />
          </Dialog>
        )}
      </DrawerPresence>
    </Page>
  );
}
