import { memo, useId, useMemo, useState, type FormEvent } from "react";
import {
  api,
  errorMessage,
  list,
  metric,
  number,
  object,
  statusOf,
  useResource,
  type RecordValue,
} from "../api";
import { t, useDateFormat, useT } from "../i18n";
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
  Skeleton,
  Stack,
  Table,
  Textarea,
  Toolbar,
  notify,
  type TableColumn,
} from "../ui";
import s from "./Keys.module.scss";

type KeyRow = {
  id: string;
  name: string;
  type: "admin" | "standard";
  prefix: string;
  masked: string | null;
  enabled: boolean;
  expires_at: number | null;
  ip_allow: string[] | null;
  rpm: number | null;
  models: string[] | null;
  created_at: number | null;
  last_used_at: number | null;
  version: number;
  usage: RecordValue | null;
  overridden: boolean;
};
type KeysData = { external: { origin: string } | null; items: KeyRow[] };
type ModelOption = { id: string; label: string };
type View =
  | { kind: "edit"; item: KeyRow | null }
  | { kind: "secret"; name: string; value: string; oneTime: boolean };

function originLabel(origin: string) {
  if (origin === "cli") return t("keys.origin.cli");
  if (origin === "environment" || origin === "env") return t("keys.origin.environment");
  if (origin === "dotenv") return t("keys.origin.dotenv");
  return t("keys.origin.external");
}

function stringList(value: unknown) {
  if (value == null) return null;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new Error(t("keys.invalidRecord"));
  return value;
}

function normalize(value: unknown): KeysData {
  const data = object(value, t("keys.title"));
  const external = data.external == null ? null : object(data.external, t("keys.externalTitle"));
  return {
    external: external
      ? { origin: typeof external.origin === "string" ? external.origin : "" }
      : null,
    items: list(data.items, t("keys.title")).map((item) => {
      if (
        typeof item.id !== "string" ||
        typeof item.name !== "string" ||
        (item.type !== "admin" && item.type !== "standard") ||
        (typeof item.enabled !== "boolean" && item.enabled !== 0 && item.enabled !== 1) ||
        typeof item.version !== "number"
      )
        throw new Error(t("keys.invalidRecord"));
      return {
        id: item.id,
        name: item.name,
        type: item.type,
        prefix: typeof item.prefix === "string" ? item.prefix : "—",
        masked: item.type === "standard" && typeof item.masked === "string" ? item.masked : null,
        // Stored rows use SQLite 0/1; edits must send a JSON boolean.
        enabled: item.enabled === true || item.enabled === 1,
        expires_at: number(item.expires_at),
        ip_allow: stringList(item.ip_allow),
        rpm: number(item.rpm),
        models: stringList(item.models),
        created_at: number(item.created_at),
        last_used_at: number(item.last_used_at),
        version: item.version,
        usage: item.usage == null ? null : object(item.usage, t("keys.usage24h")),
        overridden: item.overridden === true,
      };
    }),
  };
}

function normalizeModels(value: unknown): ModelOption[] {
  const data = object(value, t("keys.models"));
  const options = new Map<string, ModelOption>();
  options.set("auto", { id: "auto", label: t("keys.auto") });
  for (const item of list(data.models, t("keys.models"))) {
    if (typeof item.id !== "string" || options.has(item.id)) continue;
    options.set(item.id, {
      id: item.id,
      label: typeof item.public_id === "string" ? item.public_id : item.id,
    });
  }
  return Array.from(options.values());
}

function localDateTime(timestamp: number | null) {
  if (timestamp === null) return "";
  const date = new Date(timestamp * 1000);
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

async function copyText(value: string, address = false) {
  try {
    await navigator.clipboard.writeText(value);
    notify({
      key: "keys-copied",
      tone: "good",
      title: t(address ? "keys.addressCopied" : "keys.copied"),
    });
  } catch {
    notify({
      key: "keys-copied",
      tone: "bad",
      title: t(address ? "keys.addressFailed" : "keys.copyFailed"),
    });
  }
}

function ClientAddress({
  protocol,
  setProtocol,
}: {
  protocol: string;
  setProtocol: (value: string) => void;
}) {
  const t = useT();
  const address = window.location.origin + (protocol === "openai" ? "/v1" : "");
  return (
    <div className={s.connection}>
      <select
        className={s.control}
        aria-label={t("keys.protocol")}
        value={protocol}
        onChange={(event) => setProtocol(event.target.value)}
      >
        <option value="openai">OpenAI</option>
        <option value="anthropic">Anthropic</option>
      </select>
      <span className={s.address} dir="ltr">
        {address}
      </span>
      <Button size="sm" onClick={() => void copyText(address, true)}>
        {t("keys.copyAddress")}
      </Button>
    </div>
  );
}

const noModels: string[] = [];

const ModelPicker = memo(function ModelPicker({
  models,
  onChange,
}: {
  models: string[] | null;
  onChange: (keys: string[] | null) => void;
}) {
  const t = useT();
  const selected = models ?? noModels;
  const resource = useResource("/models", normalizeModels);
  const [query, setQuery] = useState("");
  const catalog = resource.data;
  const options = useMemo(() => {
    const known = new Set(catalog?.map((row) => row.id));
    const missing = selected.filter((id) => !known.has(id)).map((id) => ({ id, label: id }));
    return missing.length ? [...missing, ...(catalog ?? [])] : (catalog ?? []);
  }, [catalog, selected]);
  const chosen = new Set(selected);
  const search = query.trim().toLowerCase();
  const visible = search
    ? options.filter(({ id, label }) => `${id} ${label}`.toLowerCase().includes(search))
    : options;
  return (
    <fieldset
      className={s.models}
      onKeyDown={(event) => {
        // Searching or moving through model choices must not create a key.
        if (event.key === "Enter" && event.target instanceof HTMLInputElement)
          event.preventDefault();
      }}
    >
      <legend>{t("keys.models")}</legend>
      <Stack gap="2">
        <Toolbar split>
          <span className={s.hint}>
            {models ? t("keys.modelCount", { n: chosen.size }) : t("keys.modelsHint")}
            {models?.length === 0 && <span className={s.warning}> {t("keys.noneAllowed")}</span>}
          </span>
          {models && (
            <Button size="sm" variant="ghost" onClick={() => onChange(null)}>
              {t("keys.allowAll")}
            </Button>
          )}
        </Toolbar>
        {resource.loading && <Skeleton variant="line" label={t("common.loading")} />}
        <ErrorNotice
          message={resource.error}
          retry={{ label: t("common.retry"), onClick: resource.reload }}
        />
        {(options.length > 6 || query) && (
          <SearchInput
            className={s.search}
            aria-label={t("keys.findModel")}
            value={query}
            onChange={setQuery}
            placeholder={t("keys.findModel")}
          />
        )}
        {search && !visible.length && <span className={s.hint}>{t("keys.noModel")}</span>}
        {visible.length > 0 && (
          <div className={s.options}>
            {visible.map(({ id, label }) => (
              <label className={s.check} key={id}>
                <input
                  type="checkbox"
                  aria-label={label}
                  checked={chosen.has(id)}
                  disabled={!chosen.has(id) && chosen.size >= 256}
                  onChange={(event) => {
                    const next = event.target.checked
                      ? [...selected, id]
                      : selected.filter((key) => key !== id);
                    // Only the explicit "Allow all" action can remove a restriction.
                    onChange(next);
                  }}
                />
                <span>{label}</span>
                {label !== id && id !== "auto" && (
                  <span aria-hidden="true" className={s.mono}>
                    {id}
                  </span>
                )}
              </label>
            ))}
          </div>
        )}
      </Stack>
    </fieldset>
  );
});

type KeyEditorProps = {
  item: KeyRow | null;
  formId: string;
  setNameValid: (valid: boolean) => void;
  adminUnavailable: boolean;
  busy: boolean;
  onSave: (body: RecordValue, name: string, admin: boolean) => void;
  onRotate: (item: KeyRow) => void;
  onRemove: (item: KeyRow) => void;
};

function KeyEditor({
  item,
  formId,
  setNameValid,
  adminUnavailable,
  busy,
  onSave,
  onRotate,
  onRemove,
}: KeyEditorProps) {
  const t = useT();
  const { dateTime } = useDateFormat();
  const [name, setName] = useState(item?.name ?? "");
  const [admin, setAdmin] = useState(item?.type === "admin");
  const [enabled, setEnabled] = useState(item?.enabled ?? true);
  const [expiry, setExpiry] = useState(item?.expires_at == null ? "never" : "custom");
  const [initialDate] = useState(() => localDateTime(item?.expires_at ?? null));
  const [customExpiry, setCustomExpiry] = useState(initialDate);
  const [expiryError, setExpiryError] = useState(false);
  const [ipAllow, setIpAllow] = useState(() => item?.ip_allow?.join("\n") ?? "");
  const [rpm, setRpm] = useState(item?.rpm == null ? "" : String(item.rpm));
  const [models, setModels] = useState<string[] | null>(item?.models ?? null);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !name.trim()) return;
    const body: RecordValue = item
      ? { version: item.version }
      : { name, type: admin ? "admin" : "standard" };
    if (item && name !== item.name) body.name = name;
    if (item && enabled !== item.enabled) body.enabled = enabled;
    if (!admin) {
      // Do not truncate an existing timestamp to minutes or revalidate a model that
      // disappeared from the catalog when the user merely renames/disables a key.
      if (expiry === "custom") {
        if (customExpiry !== initialDate || !item) {
          const parsed = new Date(customExpiry).getTime();
          if (!Number.isFinite(parsed) || parsed <= Date.now()) {
            setExpiryError(true);
            event.currentTarget
              .querySelector<HTMLInputElement>("input[type=datetime-local]")
              ?.focus();
            return;
          }
          body.expires_at = parsed / 1000;
        }
      } else if (expiry !== "never") {
        body.expires_at = Date.now() / 1000 + Number(expiry) * 86400;
      } else if (!item || item.expires_at !== null) {
        body.expires_at = null;
      }
      if (!item || ipAllow !== (item.ip_allow?.join("\n") ?? "")) {
        const ips = ipAllow
          .split(/[\n,]/)
          .map((part) => part.trim())
          .filter(Boolean);
        body.ip_allow = ips.length ? ips : null;
      }
      const limit = rpm.trim() ? Number(rpm) : null;
      if (!item || limit !== item.rpm) body.rpm = limit;
      if (
        !item ||
        models?.length !== item.models?.length ||
        models?.some((id, i) => item.models?.[i] !== id)
      ) {
        body.models = models;
      }
    }
    onSave(body, name, admin);
  };

  return (
    <form id={formId} onSubmit={submit}>
      <fieldset disabled={busy} className={s.form}>
        <Field label={t("keys.name")}>
          <Input
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setNameValid(Boolean(event.target.value.trim()));
            }}
            maxLength={64}
            required
            autoFocus
          />
        </Field>
        {item ? (
          <Toolbar split>
            <label className={s.check}>
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              {t("keys.enabled")}
            </label>
            <span className={s.hint}>{t(admin ? "keys.adminFull" : "keys.standardFull")}</span>
          </Toolbar>
        ) : (
          <Field label={t("keys.type")}>
            <select
              className={s.control}
              value={admin ? "admin" : "standard"}
              onChange={(event) => setAdmin(event.target.value === "admin")}
            >
              <option value="standard">{t("keys.standardFull")}</option>
              <option value="admin" disabled={adminUnavailable}>
                {t("keys.adminFull")}
              </option>
            </select>
          </Field>
        )}
        {!item && adminUnavailable && <p className={s.hint}>{t("keys.adminUnavailable")}</p>}
        {admin ? (
          <p className={s.warning}>{t("keys.adminImpact")}</p>
        ) : (
          <>
            <div className={s.pair}>
              <Field label={t("keys.expiry")}>
                <select
                  className={s.control}
                  value={expiry}
                  onChange={(event) => {
                    setExpiry(event.target.value);
                    setExpiryError(false);
                  }}
                >
                  <option value="never">{t("keys.never")}</option>
                  {[1, 7, 30, 90].map((n) => (
                    <option key={n} value={n}>
                      {t("keys.expiryDays", { n })}
                    </option>
                  ))}
                  <option value="custom">{t("keys.customExpiry")}</option>
                </select>
              </Field>
              <Field label="RPM">
                <Input
                  type="number"
                  min={1}
                  max={100000}
                  step={1}
                  value={rpm}
                  onChange={(event) => setRpm(event.target.value)}
                  placeholder={t("keys.rpmHint")}
                />
              </Field>
            </div>
            {expiry === "custom" && (
              <div>
                <Field label={t("keys.customExpiryLabel")}>
                  <Input
                    type="datetime-local"
                    value={customExpiry}
                    onChange={(event) => {
                      setCustomExpiry(event.target.value);
                      setExpiryError(false);
                    }}
                    required
                    invalid={expiryError}
                  />
                </Field>
                {expiryError && (
                  <p role="alert" className={s.error}>
                    {t("keys.futureExpiry")}
                  </p>
                )}
              </div>
            )}
            <Field label={t("keys.ipAllow")}>
              <Textarea
                value={ipAllow}
                onChange={(event) => setIpAllow(event.target.value)}
                placeholder={t("keys.ipHint")}
                rows={2}
              />
            </Field>
            <ModelPicker models={models} onChange={setModels} />
            <p className={s.hint}>{t("keys.standardImpact")}</p>
          </>
        )}
        {item && (
          <div className={s.maintenance}>
            <div className={s.dates}>
              {item.created_at !== null && (
                <span>
                  {t("keys.createdAt", { time: dateTime(new Date(item.created_at * 1000)) })}
                </span>
              )}
              <span>
                {t("keys.lastUsed")}:{" "}
                {item.last_used_at === null ? "—" : dateTime(new Date(item.last_used_at * 1000))}
              </span>
            </div>
            <p>{t("keys.changeImpact")}</p>
            <Cluster>
              <Button onClick={() => onRotate(item)}>{t("keys.rotate")}</Button>
              <Button variant="danger" onClick={() => onRemove(item)}>
                {t("keys.delete")}
              </Button>
            </Cluster>
          </div>
        )}
      </fieldset>
    </form>
  );
}

export function Keys() {
  const t = useT();
  const { dateTime } = useDateFormat();
  const formId = useId();
  const resource = useResource("/keys", normalize);
  const [view, setView] = useState<View | null>(null);
  const [nameValid, setNameValid] = useState(false);
  const [protocol, setProtocol] = useState("openai");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const data = resource.data;
  const adminUnavailable = Boolean(
    data?.external || data?.items.some((item) => item.type === "admin"),
  );
  const search = query.trim().toLowerCase();
  const rows = search
    ? data?.items.filter((item) =>
        [item.name, item.prefix, item.masked, item.id].some((value) =>
          value?.toLowerCase().includes(search),
        ),
      )
    : data?.items;

  const show = (next: View | null) => {
    if (next?.kind === "edit") setNameValid(Boolean(next.item?.name.trim()));
    setError(null);
    setConflict(false);
    setView(next);
  };
  const refresh = () => {
    show(null);
    resource.reload();
  };
  const perform = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      const stale = statusOf(reason) === 409;
      setConflict(stale);
      setError(stale ? t("keys.conflict") : errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  const reveal = (item: KeyRow, copy: boolean) =>
    void perform(async () => {
      const response = await api.post(`/keys/${encodeURIComponent(item.id)}/reveal`);
      const { secret } = object(response.data, t("keys.title"));
      if (typeof secret !== "string" || !secret) throw new Error(t("keys.invalidSecret"));
      if (copy) await copyText(secret);
      else show({ kind: "secret", name: item.name, value: secret, oneTime: false });
    });
  const created = (result: unknown, name: string, admin: boolean) => {
    resource.reload();
    const { secret } = object(result, t("keys.title"));
    if (typeof secret !== "string" || !secret) {
      show(null);
      setError(t("keys.missingSecret"));
      return;
    }
    show({ kind: "secret", name, value: secret, oneTime: admin });
  };
  const save = (body: RecordValue, name: string, admin: boolean) => {
    if (view?.kind !== "edit") return;
    const item = view.item;
    if (item && Object.keys(body).length === 1) {
      show(null);
      return;
    }
    void perform(async () => {
      if (item) {
        await api.patch(`/keys/${encodeURIComponent(item.id)}`, body);
        refresh();
        notify({ key: "key-saved", tone: "good", title: t("keys.saved") });
      } else {
        const response = await api.post("/keys", body);
        setQuery("");
        created(response.data, name, admin);
      }
    });
  };
  const rotate = (item: KeyRow) => {
    if (!window.confirm(t("keys.rotateConfirm", { name: item.name }))) return;
    void perform(async () => {
      const response = await api.post(`/keys/${encodeURIComponent(item.id)}/rotate`, {
        version: item.version,
      });
      created(response.data, item.name, item.type === "admin");
    });
  };
  const remove = (item: KeyRow) => {
    if (
      !window.confirm(t("keys.deleteConfirm", { name: item.name }) + "\n" + t("keys.deleteImpact"))
    )
      return;
    void perform(async () => {
      await api.delete(`/keys/${encodeURIComponent(item.id)}`, { data: { version: item.version } });
      refresh();
      notify({ key: "key-removed", tone: "good", title: t("keys.deleted") });
    });
  };

  const now = Date.now() / 1000;
  const columns: TableColumn<KeyRow>[] = [
    {
      id: "name",
      header: t("keys.name"),
      cell: (item) => (
        <div className={s.identity}>
          <strong title={item.name}>{item.name}</strong>
          <span className={s.mono}>{item.masked ?? item.prefix}</span>
        </div>
      ),
    },
    {
      id: "type",
      header: t("keys.type"),
      cell: (item) => t(item.type === "admin" ? "keys.adminFull" : "keys.standardFull"),
    },
    {
      id: "status",
      header: t("keys.status"),
      cell: (item) => {
        const status = item.overridden
          ? "keys.overridden"
          : !item.enabled
            ? "keys.disabled"
            : item.expires_at !== null && item.expires_at <= now
              ? "keys.expired"
              : "keys.enabled";
        return <Badge tone={status === "keys.enabled" ? "good" : "warn"}>{t(status)}</Badge>;
      },
    },
    {
      id: "limits",
      header: t("keys.limits"),
      cell: (item) => {
        const limits = [];
        if (item.rpm !== null) limits.push(`${item.rpm} RPM`);
        if (item.ip_allow?.length) limits.push(t("keys.ipCount", { n: item.ip_allow.length }));
        if (item.models) limits.push(t("keys.modelCount", { n: item.models.length }));
        return limits.length ? limits.join(" · ") : t("keys.unlimited");
      },
      secondary: true,
    },
    {
      id: "expiry",
      header: t("keys.expiry"),
      cell: (item) =>
        item.expires_at === null ? t("keys.never") : dateTime(new Date(item.expires_at * 1000)),
      secondary: true,
    },
    { id: "usage", header: t("keys.usage24h"), cell: (item) => metric(item.usage?.requests) },
    {
      id: "lastUsed",
      header: t("keys.lastUsed"),
      cell: (item) =>
        item.last_used_at === null ? "—" : dateTime(new Date(item.last_used_at * 1000)),
      secondary: true,
    },
    {
      id: "actions",
      header: t("keys.actions"),
      actions: true,
      cell: (item) =>
        item.overridden ? (
          <Button size="sm" variant="danger" disabled={busy} onClick={() => remove(item)}>
            {t("keys.delete")}
          </Button>
        ) : (
          <Cluster gap="1">
            {item.type === "standard" && (
              <>
                <Button size="sm" aria-disabled={busy} onClick={() => reveal(item, true)}>
                  {t("keys.copy")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-disabled={busy}
                  onClick={() => reveal(item, false)}
                >
                  {t("keys.reveal")}
                </Button>
              </>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => show({ kind: "edit", item })}
            >
              {t("keys.edit")}
            </Button>
          </Cluster>
        ),
    },
  ];

  const notice = (
    <ErrorNotice
      message={error}
      retry={conflict ? { label: t("cfg.reload"), onClick: refresh } : undefined}
    />
  );
  return (
    <Page
      title={t("keys.title")}
      actions={
        <Cluster>
          <Button
            disabled={busy || resource.refreshing}
            onClick={refresh}
            icon={<Icon name="refresh" spin={resource.refreshing} />}
          >
            {t("logs.refresh")}
          </Button>
          <Button
            variant="primary"
            icon="plus"
            disabled={!data || busy}
            onClick={() => show({ kind: "edit", item: null })}
          >
            {t("keys.create")}
          </Button>
        </Cluster>
      }
    >
      {!view && notice}
      {resource.loading && !data && <Skeleton variant="table" label={t("common.loading")} />}
      <ErrorNotice
        message={resource.error}
        retry={{ label: t("common.retry"), onClick: refresh }}
      />
      {data && (
        <Stack gap="4">
          <Toolbar split>
            <ClientAddress protocol={protocol} setProtocol={setProtocol} />
            <ConsoleLink className={s.link} href="/dashboard/routing">
              {t("nav.models")}
              <Icon name="arrow" size="sm" />
            </ConsoleLink>
          </Toolbar>
          {data.external && (
            <div className={s.external}>
              <Icon name="lock" size="sm" />
              {t("keys.externalOccupied", { origin: originLabel(data.external.origin) })}
            </div>
          )}
          {data.items.length > 0 && (
            <Toolbar split>
              <SearchInput
                className={s.search}
                aria-label={t("keys.search")}
                value={query}
                onChange={setQuery}
                placeholder={t("keys.search")}
              />
              <span className={s.hint} aria-live="polite">
                {t("keys.count", { n: rows?.length ?? 0 })}
              </span>
            </Toolbar>
          )}
          {rows?.length ? (
            <Table
              className={s.table}
              label={t("keys.title")}
              columns={columns}
              rows={rows}
              rowKey={(item) => item.id}
            />
          ) : search ? (
            <Empty
              title={t("keys.noMatches")}
              tone="filtered"
              action={<Button onClick={() => setQuery("")}>{t("common.clearSearch")}</Button>}
            />
          ) : (
            <Empty title={t("keys.empty")}>{t("keys.start")}</Empty>
          )}
        </Stack>
      )}
      <DrawerPresence>
        {view && (
          <Drawer
            title={
              view.kind === "secret"
                ? t(view.oneTime ? "keys.secretOnce" : "keys.secretFull")
                : t(view.item ? "keys.editTitle" : "keys.create")
            }
            closeLabel={t("common.closeDrawer")}
            dismissDisabled={busy}
            onClose={() => show(null)}
            footer={
              view.kind === "edit" ? (
                <>
                  {error && <div className={s.footerError}>{notice}</div>}
                  <Button disabled={busy} onClick={() => show(null)}>
                    {t("common.cancel")}
                  </Button>
                  <Button
                    type="submit"
                    form={formId}
                    variant="primary"
                    disabled={busy || conflict || !nameValid}
                    aria-busy={busy}
                  >
                    {t(view.item ? "keys.saveChanges" : "keys.createSubmit")}
                  </Button>
                </>
              ) : (
                <Button onClick={() => show(null)}>{t("keys.close")}</Button>
              )
            }
          >
            {view.kind === "edit" ? (
              <KeyEditor
                key={view.item?.id ?? "new"}
                formId={formId}
                item={view.item}
                setNameValid={setNameValid}
                busy={busy || conflict}
                adminUnavailable={adminUnavailable}
                onSave={save}
                onRotate={rotate}
                onRemove={remove}
              />
            ) : (
              <Stack gap="3">
                <strong className={s.keyName}>{view.name}</strong>
                {view.oneTime && <p className={s.warning}>{t("keys.secretWarning")}</p>}
                <code className={s.secret}>{view.value}</code>
                <Button variant="primary" onClick={() => void copyText(view.value)} autoFocus>
                  {t("keys.copy")}
                </Button>
                <p className={s.hint}>{t("keys.use")}</p>
                <Toolbar>
                  <ClientAddress protocol={protocol} setProtocol={setProtocol} />
                </Toolbar>
              </Stack>
            )}
          </Drawer>
        )}
      </DrawerPresence>
    </Page>
  );
}
