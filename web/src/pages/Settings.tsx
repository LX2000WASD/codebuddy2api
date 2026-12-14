import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router";
import {
  api,
  errorMessage,
  list,
  object,
  statusOf,
  text,
  useResource,
  type RecordValue,
} from "../api";
import { chooseLanguage, serverPreference, t, useLang, useT, type MessageKey } from "../i18n";
import {
  CONFIRM_PHRASE,
  GROUPS,
  MANAGED_ELSEWHERE,
  RESTART_COMMAND,
  RESTART_HINT,
  RISK_LABEL,
  RISK_TONE,
  humanValue,
  isRetired,
  metaFor,
  pendingRestart,
  publishPendingRestart,
  type GroupKey,
  type SettingMeta,
} from "../settingsSchema";
import {
  Badge,
  Button,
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
  SearchInput,
  Select,
  Skeleton,
  Stack,
  Switch,
  Toolbar,
  notify,
  useUrlParams,
  writeUrlParams,
} from "../ui";
import { Fields } from "../values";
import { AccountPanel } from "./Account";
import s from "./Settings.module.scss";

type Setting = {
  key: string;
  value: unknown;
  stored: unknown;
  source: string;
  mode: string;
  type: string;
  label: string;
  choices?: unknown[];
  min?: number;
  max?: number;
  locked: boolean;
  env?: string;
};

type Entry = {
  item: Setting;
  meta: SettingMeta;
  label: string;
  help: string;
  search: string;
};
type Section = { title: string; entries: Entry[] };
type Tab = GroupKey | "account";

const sourceLabels: Record<string, MessageKey> = {
  cli: "keys.origin.cli",
  environment: "keys.origin.environment",
  env: "keys.origin.environment",
  dotenv: "cfg.dotenv",
  generated: "cfg.generated",
  management: "cfg.management",
  default: "cfg.default",
  internal: "cfg.internal",
};
const modeLabels: Record<string, MessageKey> = {
  hot: "cfg.hot",
  restart: "cfg.restart",
  startup: "cfg.startup",
  readonly: "cfg.readonly",
};
const lockReasons: Record<string, MessageKey> = {
  cli: "cfg.lockCli",
  environment: "cfg.lockEnv",
  env: "cfg.lockEnv",
  dotenv: "cfg.lockDotenv",
  internal: "cfg.lockInternal",
};

function lockReason(item: Setting) {
  if (item.env && (item.source === "environment" || item.source === "env")) {
    return t("cfg.lockVariable", { env: item.env });
  }
  if (item.env && item.source === "dotenv") return t("cfg.lockFileVariable", { env: item.env });
  return t(lockReasons[item.source] ?? "cfg.lockStartup");
}

function displayValue(value: unknown) {
  if (typeof value === "boolean") return t(value ? "cfg.on" : "cfg.off");
  return value === "" ? t("cfg.blank") : text(value);
}

function normalize(value: unknown) {
  const data = object(value, t("nav.settings"));
  if (typeof data.revision !== "number") throw new Error(t("cfg.invalid"));
  const items: Setting[] = list(data.items, t("nav.settings")).map((item) => {
    if (
      typeof item.key !== "string" ||
      typeof item.locked !== "boolean" ||
      typeof item.type !== "string" ||
      typeof item.source !== "string" ||
      typeof item.mode !== "string" ||
      !("value" in item) ||
      !("stored" in item)
    )
      throw new Error(t("cfg.invalid"));
    const sensitive = ["secret", "paths", "path"].includes(item.type);
    return {
      key: item.key,
      value: sensitive ? null : item.value,
      stored: sensitive ? null : item.stored,
      source: item.source,
      mode: item.mode,
      type: item.type,
      label: typeof item.label === "string" ? item.label : item.key,
      locked: sensitive || item.locked,
      choices: Array.isArray(item.choices) ? item.choices : undefined,
      min: typeof item.min === "number" ? item.min : undefined,
      max: typeof item.max === "number" ? item.max : undefined,
      env: !sensitive && typeof item.env === "string" ? item.env : undefined,
    };
  });
  return {
    revision: data.revision,
    items,
    audit: object(data.audit, t("cfg.section.audit")),
    session: object(data.session ?? {}, t("cfg.sessions")),
  };
}

// Index once per schema and language, not on each edit. Unknown keys stay searchable.
function indexSettings(items: Setting[], english: boolean) {
  const entries = new Map<string, Entry>();
  const groups = new Map<GroupKey, Entry[]>();
  for (const item of items) {
    if (isRetired(item.key)) continue;
    const meta = metaFor(item.key);
    const title = meta.group === "other" ? item.label : t(`cfg.name.${item.key}`);
    const label = english || item.label === item.key ? title : item.label;
    const help = meta.group === "other" ? "" : t(`cfg.help.${item.key}`);
    const search = [
      item.key,
      item.label,
      title,
      help,
      item.env,
      t(`cfg.group.${meta.group}`),
      meta.section && t(meta.section),
      ...(meta.aliases ?? []),
    ]
      .join(" ")
      .toLowerCase();
    const entry = { item, meta, label, help, search };
    entries.set(item.key, entry);
    const group = groups.get(meta.group);
    if (group) group.push(entry);
    else groups.set(meta.group, [entry]);
  }
  const buckets = GROUPS.flatMap((group) => {
    const rows = groups.get(group);
    return rows ? [{ group, title: t(`cfg.group.${group}`), rows }] : [];
  });
  return { entries, buckets };
}

function sectionsOf(rows: Entry[]): Section[] {
  const sections = new Map<string, Section>();
  for (const row of rows) {
    const title = row.meta.section ? t(row.meta.section) : t("cfg.group.other");
    const section = sections.get(title);
    if (section) section.entries.push(row);
    else sections.set(title, { title, entries: [row] });
  }
  return Array.from(sections.values());
}

// The native form can only validate mounted controls. A draft can span collapsed
// sections and multiple domains, so check every changed number before any PATCH.
function invalidNumber(item: Setting, value: unknown) {
  if (!["integer", "int", "number", "float"].includes(item.type)) return false;
  return (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (item.min !== undefined && value < item.min) ||
    (item.max !== undefined && value > item.max) ||
    (["integer", "int"].includes(item.type) && !Number.isInteger(value)) ||
    (item.key === "responses_projection_max_bytes" && value !== 0 && value < 256)
  );
}

function RestartNotice({ keys }: { keys: string[] }) {
  const t = useT();
  async function copy() {
    try {
      await navigator.clipboard.writeText(RESTART_COMMAND);
      notify({ key: "restart-command", tone: "good", title: t("cfg.commandCopied") });
    } catch {
      notify({ key: "restart-command", tone: "bad", title: t("cfg.copyFailed") });
    }
  }
  return (
    <div className={s.notice} role="status">
      <Cluster>
        <Icon name="alert" size="sm" />
        <strong>{t("cfg.pending", { n: keys.length })}</strong>
        <code>{keys.join(", ")}</code>
      </Cluster>
      <p>{t(RESTART_HINT)}</p>
      <Cluster>
        <code>{RESTART_COMMAND}</code>
        <Button size="sm" onClick={() => void copy()}>
          {t("cfg.copyCommand")}
        </Button>
      </Cluster>
    </div>
  );
}

function SettingRow({
  entry,
  values,
  dependency,
  update,
}: {
  entry: Entry;
  values: RecordValue;
  dependency?: Entry;
  update: (entry: Entry, value: unknown) => void;
}) {
  const t = useT();
  const { item, label, meta, help } = entry;
  const titleId = useId();
  const elsewhere = Object.hasOwn(MANAGED_ELSEWHERE, item.key)
    ? MANAGED_ELSEWHERE[item.key]
    : undefined;
  const concealed = ["secret", "paths", "path"].includes(item.type);
  const locked = item.locked || concealed || item.mode === "readonly";
  const numeric = ["integer", "int", "number", "float"].includes(item.type);
  const dirty = Object.hasOwn(values, item.key);
  const original = item.stored ?? item.value;
  const value = dirty ? values[item.key] : original;
  const invalid = dirty && invalidNumber(item, value);
  const pending = item.stored != null && item.stored !== item.value;
  const human = humanValue(meta.unit, locked ? item.value : value);
  const dependencyOff =
    dependency &&
    !(dependency.item.locked
      ? dependency.item.value
      : (values[dependency.item.key] ?? dependency.item.stored ?? dependency.item.value));
  const change = (next: unknown) => update(entry, next);

  let control: ReactNode;
  if (locked) {
    control = (
      <>
        <span className={s.subtle}>{lockReason(item)}</span>
        {elsewhere && (
          <ConsoleLink className={s.link} href={elsewhere.href}>
            {t(elsewhere.label)}
          </ConsoleLink>
        )}
      </>
    );
  } else if (elsewhere) {
    control = (
      <ConsoleLink className={s.link} href={elsewhere.href}>
        {t(elsewhere.label)}
      </ConsoleLink>
    );
  } else if (item.choices) {
    control = (
      <Select
        label={label}
        value={JSON.stringify(value)}
        onChange={(next) => change(JSON.parse(next) as unknown)}
      >
        {!item.choices.includes(value) && (
          <option value={JSON.stringify(value)} disabled>
            {text(value)}
          </option>
        )}
        {item.choices.map((choice) => (
          <option value={JSON.stringify(choice)} key={JSON.stringify(choice)}>
            {text(choice)}
          </option>
        ))}
      </Select>
    );
  } else if (item.type === "bool" || item.type === "boolean") {
    control = (
      <Cluster>
        <Switch label={label} checked={value === true} onChange={change} />
        <span className={s.subtle}>{displayValue(value)}</span>
      </Cluster>
    );
  } else if (numeric || item.type === "str" || item.type === "string") {
    control = (
      <Input
        aria-labelledby={titleId}
        aria-describedby={invalid ? `${titleId}-error` : undefined}
        type={numeric ? "number" : "text"}
        value={value == null ? "" : text(value)}
        min={item.min}
        max={item.max}
        step={item.type === "int" || item.type === "integer" ? 1 : "any"}
        required={numeric}
        invalid={invalid}
        onChange={({ target }) =>
          change(numeric && target.value !== "" ? target.valueAsNumber : target.value)
        }
      />
    );
  } else {
    control = <span className={s.subtle}>{t("cfg.unsupported")}</span>;
  }

  return (
    <div className={s.row} data-key={item.key} data-dirty={dirty || undefined}>
      <div className={s.description}>
        <Cluster gap="2">
          <strong id={titleId}>{label}</strong>
          {locked && item.source !== "internal" && <Badge>{t("cfg.locked")}</Badge>}
          {!locked && meta.risk !== "p2" && (
            <Badge tone={RISK_TONE[meta.risk]}>{t(RISK_LABEL[meta.risk])}</Badge>
          )}
        </Cluster>
        {help && <p>{help}</p>}
        <div className={s.metadata}>
          <code>{item.key}</code>
          <span>{t(sourceLabels[item.source] ?? "cfg.unknownSource")}</span>
          <span className={item.mode === "restart" ? s.restart : undefined}>
            {t(modeLabels[item.mode] ?? "cfg.unknownMode")}
          </span>
        </div>
        {dependencyOff && (
          <p className={s.dependency}>{t("cfg.requires", { name: dependency.label })}</p>
        )}
      </div>
      <div className={s.control}>
        {!concealed && (locked || pending || elsewhere) && (
          <span>{t("cfg.active", { value: displayValue(item.value) })}</span>
        )}
        {!concealed && pending && (
          <span className={s.subtle}>{t("cfg.stored", { value: displayValue(item.stored) })}</span>
        )}
        {control}
        {human && <span className={s.subtle}>{human}</span>}
        {invalid && (
          <span id={`${titleId}-error`} className={s.invalid}>
            {t("cfg.invalidNumber", { min: item.min ?? "−∞", max: item.max ?? "∞" })}
          </span>
        )}
        {dirty && (
          <Cluster gap="1">
            {!pending && (
              <span className={s.subtle}>{t("cfg.before", { value: displayValue(original) })}</span>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => change(original)}
              aria-label={t("cfg.undoItem", { name: label })}
            >
              {t("cfg.undo")}
            </Button>
          </Cluster>
        )}
      </div>
    </div>
  );
}

function SettingSection({
  section,
  expanded,
  children,
}: {
  section: Section;
  expanded: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(expanded);
  const id = useId();
  return (
    <section className={s.section}>
      <h2>
        <button
          type="button"
          className={s.disclosure}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" size="sm" />
          {section.title} <span>{section.entries.length}</span>
        </button>
      </h2>
      <div id={id} hidden={!open}>
        {open && children}
      </div>
    </section>
  );
}

function ConfirmDanger({
  entries,
  values,
  onClose,
  onConfirm,
}: {
  entries: Entry[];
  values: RecordValue;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const [phrase, setPhrase] = useState("");
  const hot = entries.filter(({ item }) => item.mode === "hot").length;
  return (
    <Drawer
      title={t("cfg.confirmTitle")}
      closeLabel={t("common.closeDrawer")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="danger" disabled={phrase !== CONFIRM_PHRASE} onClick={onConfirm}>
            {t("cfg.confirm")}
          </Button>
        </>
      }
    >
      <div className={s.danger}>
        <strong>
          {hot === entries.length
            ? t("cfg.confirmLive", { n: hot })
            : t("cfg.confirmBatch", { n: entries.length })}
        </strong>
        <p>{t("cfg.confirmHint")}</p>
      </div>
      <ul className={s.changes}>
        {entries.map(({ item, meta, label, help }) => (
          <li key={item.key}>
            <Cluster>
              <strong>{label}</strong>
              <Badge tone={RISK_TONE[meta.risk]}>{t(RISK_LABEL[meta.risk])}</Badge>
              <span className={s.subtle}>{t(modeLabels[item.mode] ?? "cfg.unknownMode")}</span>
            </Cluster>
            <code>{item.key}</code>
            <strong>
              {displayValue(item.stored ?? item.value)} → {displayValue(values[item.key])}
            </strong>
            {help && <p>{help}</p>}
          </li>
        ))}
      </ul>
      <Field label={t("cfg.phrase", { phrase: CONFIRM_PHRASE })}>
        <Input
          value={phrase}
          onChange={(e) => setPhrase(e.target.value)}
          autoComplete="off"
          autoFocus
        />
      </Field>
    </Drawer>
  );
}

const noSettings: Setting[] = [];

function SettingsPage({
  account,
  selectAccount,
}: {
  account: boolean;
  selectAccount: (active: boolean) => void;
}) {
  const resource = useResource("/settings", normalize);
  const data = resource.data;
  const items = data?.items ?? noSettings;
  const t = useT();
  const lang = useLang();
  const [values, setValues] = useState<RecordValue>({});
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [query, setQuery] = useState("");
  const [review, setReview] = useState(false);
  const [tab, setTab] = useState<GroupKey | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const formId = useId();
  const { entries, buckets } = useMemo(() => indexSettings(items, lang === "en"), [items, lang]);
  const current = buckets.find(({ group }) => group === tab) ?? buckets[0];
  const restarting = useMemo(() => pendingRestart(items), [items]);
  useEffect(() => publishPendingRestart(restarting), [restarting]);

  const changes = Object.keys(values).flatMap((key) => entries.get(key) ?? []);
  const count = changes.length;
  const risky = changes.filter(({ meta }) => meta.risk === "p0").length;
  const invalid = changes.filter(({ item }) => invalidNumber(item, values[item.key])).length;
  const disabled = busy || resource.refreshing;
  const search = query.trim().toLowerCase();
  const reviewing = review && count > 0;
  const reviewValues = reviewing ? values : null;
  const sections = useMemo(() => {
    if (!search && !reviewValues) return sectionsOf(current?.rows ?? []);
    const terms = search.split(/\s+/);
    return buckets.flatMap(({ title, rows }) => {
      const entries = rows.filter((entry) =>
        reviewValues
          ? Object.hasOwn(reviewValues, entry.item.key)
          : terms.every((term) => entry.search.includes(term)),
      );
      return entries.length ? [{ title, entries }] : [];
    });
  }, [buckets, current, search, reviewValues]);

  const update = ({ item }: Entry, value: unknown) => {
    const next = { ...values };
    if (value === (item.stored ?? item.value)) delete next[item.key];
    else next[item.key] = value;
    if (review && !Object.keys(next).length) setReview(false);
    if (!conflict) setError(null);
    setValues(next);
  };
  const refresh = () => {
    if (count && !window.confirm(t("cfg.discard", { n: count }))) return;
    setReview(false);
    setValues({});
    setError(null);
    setConflict(false);
    resource.reload();
  };
  const submit = async () => {
    if (!data || !count || disabled || invalid || conflict) return;
    setConfirming(false);
    setBusy(true);
    setError(null);
    try {
      await api.patch("/settings", { revision: data.revision, values });
      if (Object.hasOwn(values, "language")) chooseLanguage(serverPreference(values.language));
      setValues({});
      setReview(false);
      notify({ key: "settings-saved", tone: "good", title: t("cfg.saved") });
      resource.reload();
    } catch (reason) {
      const stale = statusOf(reason) === 409;
      setConflict(stale);
      setError(stale ? t("cfg.conflict") : errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  const selectTab = (next: Tab) => {
    setReview(false);
    setQuery("");
    if (next !== "account") setTab(next);
    if (account !== (next === "account")) selectAccount(next === "account");
    if (panel.current && panel.current.getBoundingClientRect().top < 0) {
      panel.current.scrollIntoView({ block: "start" });
    }
  };
  const tabs: { key: Tab; title: string; dirty: number }[] = buckets.map(
    ({ group, title, rows }) => ({
      key: group,
      title,
      dirty: count ? rows.filter(({ item }) => Object.hasOwn(values, item.key)).length : 0,
    }),
  );
  tabs.push({ key: "account", title: t("account.title"), dirty: 0 });
  const active = account || !current ? "account" : current.group;
  const filtering = Boolean(search || reviewing);

  return (
    <Page
      className={s.page}
      title={t("nav.settings")}
      actions={
        !account && (
          <Button
            disabled={disabled}
            onClick={refresh}
            icon={<Icon name="refresh" spin={resource.refreshing} />}
          >
            {t("cfg.reload")}
          </Button>
        )
      }
    >
      {!account && resource.loading && !data && (
        <Skeleton variant="card" label={t("common.loading")} />
      )}
      <ErrorNotice
        message={resource.error}
        retry={{ label: t("common.retry"), onClick: refresh }}
      />
      {data?.session.degraded === true && (
        <div className={s.danger} role="alert">
          <Cluster>
            <strong>{t("cfg.sessions")}</strong>
            <Badge tone="bad">{t("cfg.revokeFailed")}</Badge>
          </Cluster>
          <p>{t("cfg.sessionHint")}</p>
          <details>
            <summary className={s.link}>{t("cfg.storageDetails")}</summary>
            <Fields data={data.session} />
          </details>
        </div>
      )}
      {!account && restarting.length > 0 && <RestartNotice keys={restarting} />}
      {(data || account) && (
        <div className={s.workspace}>
          <div
            className={s.tabs}
            role="tablist"
            aria-label={t("cfg.groups")}
            aria-orientation="vertical"
          >
            {tabs.map(({ key, title, dirty }, index) => (
              <button
                key={key}
                id={`${panelId}-${key}`}
                type="button"
                role="tab"
                aria-selected={key === active}
                aria-controls={panelId}
                tabIndex={key === active ? 0 : -1}
                className={s.tab}
                onClick={() => selectTab(key)}
                onKeyDown={(event) => {
                  const positions: Record<string, number> = {
                    ArrowRight: (index + 1) % tabs.length,
                    ArrowDown: (index + 1) % tabs.length,
                    ArrowLeft: (index + tabs.length - 1) % tabs.length,
                    ArrowUp: (index + tabs.length - 1) % tabs.length,
                    Home: 0,
                    End: tabs.length - 1,
                  };
                  const position = positions[event.key];
                  if (position === undefined) return;
                  event.preventDefault();
                  const next = tabs[position]!;
                  // Manual activation: moving focus must not discard a password draft.
                  document.getElementById(`${panelId}-${next.key}`)?.focus();
                }}
              >
                {title}
                {dirty > 0 && <span aria-label={t("cfg.dirty", { n: dirty })}>{dirty}</span>}
              </button>
            ))}
          </div>
          <div
            ref={panel}
            id={panelId}
            className={s.panel}
            role="tabpanel"
            aria-labelledby={`${panelId}-${active}`}
          >
            {account ? (
              <AccountPanel />
            ) : current ? (
              <Stack gap="3">
                <Toolbar split>
                  <SearchInput
                    className={s.search}
                    aria-label={t("cfg.search")}
                    value={query}
                    placeholder={t("cfg.searchHint")}
                    onChange={(value) => {
                      setReview(false);
                      setQuery(value);
                    }}
                  />
                  <span className={s.subtle} aria-live="polite">
                    {reviewing
                      ? t("cfg.reviewTitle")
                      : search
                        ? t("cfg.matches", {
                            n: sections.reduce((n, section) => n + section.entries.length, 0),
                            total: entries.size,
                          })
                        : t("cfg.total", { n: current.rows.length })}
                  </span>
                </Toolbar>
                <form
                  id={formId}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!count || disabled || invalid || conflict) return;
                    if (risky) setConfirming(true);
                    else void submit();
                  }}
                >
                  <fieldset disabled={disabled} className={s.fields}>
                    {sections.map((section, index) => (
                      <SettingSection
                        key={`${filtering ? "results" : current.group}-${section.title}`}
                        section={section}
                        expanded={filtering || index === 0 || sections.length <= 2}
                      >
                        {section.entries.map((entry) => (
                          <SettingRow
                            key={entry.item.key}
                            entry={entry}
                            values={values}
                            dependency={
                              entry.meta.requires ? entries.get(entry.meta.requires) : undefined
                            }
                            update={update}
                          />
                        ))}
                      </SettingSection>
                    ))}
                  </fieldset>
                </form>
                {!sections.length && (
                  <Empty title={t("cfg.noMatches")} tone="filtered">
                    {t("cfg.searchAgain")}
                  </Empty>
                )}
                <div className={s.saveBar}>
                  <ErrorNotice
                    message={error}
                    retry={conflict ? { label: t("cfg.reload"), onClick: refresh } : undefined}
                  />
                  <Toolbar split>
                    <div className={s.summary} aria-live="polite">
                      <span>{count ? t("cfg.dirty", { n: count }) : t("cfg.clean")}</span>
                      {invalid > 0 ? (
                        <span className={s.invalid}>{t("cfg.errors", { n: invalid })}</span>
                      ) : (
                        risky > 0 && <span>{t("cfg.risky", { n: risky })}</span>
                      )}
                    </div>
                    <Cluster>
                      {count > 0 && (
                        <Button
                          disabled={disabled}
                          aria-pressed={reviewing}
                          onClick={() => {
                            setQuery("");
                            setReview(!reviewing);
                            panel.current?.scrollIntoView?.({ block: "start" });
                          }}
                        >
                          {t(reviewing ? "cfg.back" : "cfg.review")}
                        </Button>
                      )}
                      <Button
                        variant="primary"
                        type="submit"
                        form={formId}
                        disabled={!count || disabled || Boolean(invalid) || conflict}
                        aria-busy={busy}
                      >
                        {busy ? t("account.saving") : t("keys.saveChanges")}
                      </Button>
                    </Cluster>
                  </Toolbar>
                </div>
              </Stack>
            ) : (
              <Empty title={t("cfg.empty")} />
            )}
          </div>
        </div>
      )}
      <DrawerPresence>
        {confirming && (
          <ConfirmDanger
            entries={changes}
            values={values}
            onClose={() => setConfirming(false)}
            onConfirm={() => void submit()}
          />
        )}
      </DrawerPresence>
    </Page>
  );
}

function RoutedSettings() {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  return (
    <SettingsPage
      account={params.get("tab") === "account"}
      selectAccount={(active) => {
        if (active) params.set("tab", "account");
        else params.delete("tab");
        void navigate({ search: params.toString(), hash }, { replace: true });
      }}
    />
  );
}

function StandaloneSettings() {
  const params = useUrlParams();
  return (
    <SettingsPage
      account={params.get("tab") === "account"}
      selectAccount={(active) => writeUrlParams({ tab: active ? "account" : null })}
    />
  );
}

export function Settings() {
  return useInRouterContext() ? <RoutedSettings /> : <StandaloneSettings />;
}
