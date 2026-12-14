import { Fragment, useMemo, useState } from "react";
import type { ModelRule, RecordValue } from "./api";
import { t, type MessageKey } from "./i18n";
import m from "./models.module.scss";
import { Badge, Cluster, Empty, Field, Select, Stack, type BadgeTone } from "./ui";
import { DataValue, profileLabel, profiles } from "./values";

type Facts = Pick<ModelRule, "capabilities" | "limits" | "metadata_by_profile">;
/** Routing scope shown next to the account count in the detail drawer. */
type RoutingFacts = Partial<
  Pick<ModelRule, "enabled" | "region" | "profile" | "credential_ids" | "available_credentials">
>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const mainCapabilities = ["images", "tools", "reasoning"] as const;
const allCapabilities = [...mainCapabilities, "thinking_disable"] as const;
const groups: [MessageKey, string[]][] = [
  [
    "models.meta.basic",
    [
      "id",
      "name",
      "vendor",
      "description",
      "descriptionZh",
      "descriptionEn",
      "credits",
      "tags",
      "isDefault",
      "disabled",
      "iconUrl",
    ],
  ],
  [
    "models.meta.capabilities",
    [
      "supportsImages",
      "disabledMultimodal",
      "supportsToolCall",
      "supportsReasoning",
      "onlyReasoning",
      "canDisableThinking",
      "supportsExtra",
      "maxInputTokens",
      "maxOutputTokens",
      "maxAllowedSize",
      "contextWindow",
    ],
  ],
  [
    "models.meta.parameters",
    [
      "reasoning",
      "relatedModels",
      "temperature",
      "top_p",
      "top_k",
      "repetition_penalty",
      "summary",
    ],
  ],
];

const metadataKeys = new Set([
  ...groups.flatMap(([, keys]) => keys),
  "defaultLength",
  "supportedLengths",
  "defaultEffort",
  "effort",
  "supportedEfforts",
  "lite",
]);
/** A declared capability as a badge: the tone is the state, the text says it too. */
const stateTone: Record<string, BadgeTone> = {
  supported: "good",
  mixed: "warn",
  unsupported: "neutral",
  unknown: "neutral",
};

function capabilityState(raw: unknown) {
  return typeof raw === "string" && Object.hasOwn(stateTone, raw) ? raw : "unknown";
}

function inheritsShared(metadata: unknown): boolean {
  const sources = record(metadata);
  return profiles.some((profile) => {
    const rows = sources[profile];
    return (
      Array.isArray(rows) &&
      rows.some((row) => record(record(row).catalog_source).kind === "shared")
    );
  });
}

export function CapabilityBadges({ model, full = false }: { model: Facts; full?: boolean }) {
  const declared = record(model.capabilities);
  return (
    <Cluster gap="1">
      {(full ? allCapabilities : mainCapabilities).map((key) => {
        const state = capabilityState(declared[key]);
        return (
          <Badge key={key} tone={stateTone[state]}>
            {t("models.cap.state", {
              name: t(`models.cap.${key}`),
              state: t(`models.cap.${state}`),
            })}
          </Badge>
        );
      })}
      {inheritsShared(model.metadata_by_profile) && <Badge>{t("models.cap.shared")}</Badge>}
    </Cluster>
  );
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
export function formatTokens(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : Math.round(millions * 10) / 10}M`;
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}
export function specRange(model: Facts, key: "maxInputTokens" | "maxOutputTokens"): number[] {
  const values = new Set<number>();
  for (const [, rows] of variants(model.metadata_by_profile))
    for (const row of rows) {
      const direct = row[key];
      if (typeof direct === "number" && Number.isFinite(direct) && direct > 0) {
        values.add(direct);
        continue;
      }
      if (key !== "maxInputTokens") continue;
      const window = record(row.contextWindow);
      const lengths = Array.isArray(window.supportedLengths)
        ? window.supportedLengths.filter(
            (length): length is number => typeof length === "number" && length > 0,
          )
        : [];
      const fallback =
        typeof window.defaultLength === "number" && window.defaultLength > 0
          ? window.defaultLength
          : lengths.length
            ? Math.max(...lengths)
            : null;
      if (fallback !== null) values.add(fallback);
    }
  return [...values].sort((a, b) => a - b);
}
export function effortSummary(model: Facts): {
  options: string[];
  defaults: string[];
  closable: boolean;
  only: boolean;
} {
  const options = new Set<string>();
  const defaults = new Set<string>();
  let closable = false;
  let only = false;
  for (const [, rows] of variants(model.metadata_by_profile))
    for (const row of rows) {
      const reasoning = record(row.reasoning);
      if (Array.isArray(reasoning.supportedEfforts))
        for (const value of reasoning.supportedEfforts)
          if (typeof value === "string" && value) options.add(value);
      if (typeof reasoning.defaultEffort === "string" && reasoning.defaultEffort)
        defaults.add(reasoning.defaultEffort);
      if (reasoning.canDisableThinking === true) closable = true;
      if (row.onlyReasoning === true) only = true;
    }
  const rank = (value: string) => {
    const index = EFFORT_ORDER.indexOf(value);
    return index === -1 ? EFFORT_ORDER.length : index;
  };
  return {
    options: [...options].sort((a, b) => rank(a) - rank(b)),
    defaults: [...defaults],
    closable,
    only,
  };
}
export function rateOf(credits: unknown): number | null {
  return typeof credits === "number" && Number.isFinite(credits) && credits >= 0 ? credits : null;
}
export function formatRate(value: number): string {
  return `${value > 0 && value < 0.01 ? Number(value.toPrecision(2)) : Math.round(value * 100) / 100}x`;
}
export function CapabilityChips({ model }: { model: Facts }) {
  const declared = record(model.capabilities);
  const supported: string[] = [];
  const mixed: string[] = [];
  let unknown = 0;
  for (const key of mainCapabilities) {
    const state = capabilityState(declared[key]);
    if (state === "supported") supported.push(t(`models.cap.${key}`));
    else if (state === "mixed") mixed.push(t(`models.cap.${key}`));
    else if (state === "unknown") unknown++;
  }
  return (
    <span className={m.capabilities}>
      {supported.length > 0 && <span>{supported.join(" · ")}</span>}
      {mixed.length > 0 && <small>{t("models.cap.differs", { name: mixed.join(" · ") })}</small>}
      {!supported.length && !mixed.length && (
        <small>{t(unknown ? "models.cap.unknown" : "models.cap.unsupported")}</small>
      )}
      {inheritsShared(model.metadata_by_profile) && <small>{t("models.cap.shared")}</small>}
    </span>
  );
}
export function EffortChips({ model }: { model: Facts }) {
  const { options, defaults, closable, only } = effortSummary(model);
  const state = record(model.capabilities).reasoning;
  if (state === "unsupported")
    return <span className={m.muted}>{t("models.cap.noReasoning")}</span>;
  if (!options.length && !closable && !only) {
    if (state === "supported")
      return (
        <span className={m.muted}>
          {t("models.cap.fixed")}
          {defaults.length === 1 ? ` · ${t("models.cap.default", { value: defaults[0] })}` : ""}
        </span>
      );
    return <span className={m.muted}>—</span>;
  }
  return (
    <span className={m.cellLine}>
      {options.map((value) => (
        <Badge
          key={value}
          tone={defaults.includes(value) ? "good" : "neutral"}
          title={defaults.includes(value) ? t("models.cap.defaultEffort") : undefined}
        >
          {value}
        </Badge>
      ))}
      {only && <Badge>{t("models.cap.only")}</Badge>}
      {closable && <Badge>{t("models.cap.closable")}</Badge>}
    </span>
  );
}
export function SpecValue({ model, kind }: { model: Facts; kind: "input" | "output" }) {
  const values = specRange(model, kind === "input" ? "maxInputTokens" : "maxOutputTokens");
  if (!values.length) return <span className={m.muted}>—</span>;
  return (
    <span className={m.specNum}>
      {values.length === 1
        ? formatTokens(values[0])
        : `${formatTokens(values[0])}–${formatTokens(values[values.length - 1])}`}
    </span>
  );
}
export function modelSearchText(
  model: Pick<ModelRule, "id" | "public_id" | "upstream_id" | "routes"> & Facts,
): string {
  const parts = [model.id, model.public_id];
  if (model.upstream_id) parts.push(model.upstream_id);
  for (const route of model.routes ?? []) parts.push(route.upstream_id);
  for (const [, rows] of variants(model.metadata_by_profile)) {
    for (const row of rows) {
      for (const key of ["name", "vendor", "description", "descriptionZh", "descriptionEn"]) {
        const value = row[key];
        if (typeof value === "string") parts.push(value);
      }
      if (typeof row.tags === "string") parts.push(row.tags);
      else if (Array.isArray(row.tags))
        for (const tag of row.tags) if (typeof tag === "string") parts.push(tag);
    }
  }
  return parts.join(" ").toLowerCase();
}

function MetaFields({ data, depth = 0 }: { data: RecordValue; depth?: number }) {
  return (
    <dl className={m.metadataFields}>
      {Object.entries(data).map(([key, value]) => (
        <Fragment key={key}>
          <dt title={key}>{metadataKeys.has(key) ? t(`models.meta.${key}`) : key}</dt>
          <dd>
            {value !== null && typeof value === "object" && !Array.isArray(value) && depth < 3 ? (
              <MetaFields data={record(value)} depth={depth + 1} />
            ) : typeof value === "boolean" ? (
              <Badge>{t(value ? "fusion.common.yes" : "fusion.common.no")}</Badge>
            ) : (
              <DataValue value={value} />
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

function variants(value: unknown): [string, RecordValue[]][] {
  return Object.entries(record(value))
    .filter(([key]) => profiles.includes(key))
    .map(([profile, values]) => [profile, Array.isArray(values) ? values.map(record) : []]);
}

export function modelDisplayName(model: Facts): string {
  const values = [
    ...new Set(
      variants(model.metadata_by_profile)
        .flatMap(([, rows]) => rows.map((row) => row.name))
        .filter((name): name is string => typeof name === "string" && name.length > 0),
    ),
  ];
  return values.length === 1 ? values[0] : "";
}

function CatalogSource({ entry }: { entry: RecordValue }) {
  const source = record(entry.catalog_source);
  if (source.kind === "direct") return <p className={m.note}>{t("models.meta.direct")}</p>;
  if (source.kind !== "shared") return null;
  const products = Array.isArray(source.profiles)
    ? source.profiles.filter(
        (profile): profile is string =>
          typeof profile === "string" && ["intl-cli", "intl-work"].includes(profile),
      )
    : [];
  const originals = Array.isArray(entry.source_variants) ? entry.source_variants.map(record) : [];
  return (
    <section className={m.detailSection}>
      <h3>{t("models.meta.shared")}</h3>
      <p className={m.note}>
        {t("models.meta.inherited", {
          products: products.length
            ? products.map(profileLabel).join(", ")
            : t("models.meta.unknown"),
        })}
      </p>
      {originals.map((original, index) => (
        <details className={m.rawData} key={index}>
          <summary>
            {profileLabel(typeof original.profile === "string" ? original.profile : "")} ·{" "}
            {t("models.meta.source", { index: index + 1 })}
          </summary>
          <MetaFields data={record(original.metadata)} />
        </details>
      ))}
    </section>
  );
}

/**
 * Which accounts can actually route to this model right now. The count comes from the
 * backend's own routing preview (available_credentials); the scope line explains where
 * that number comes from, so "3 accounts" is never mistaken for "all accounts".
 */
function AvailableAccounts({ model, total }: { model: RoutingFacts; total: number | null }) {
  const available = model.available_credentials;
  const bindings = model.credential_ids ?? [];
  const disabled = model.enabled === false;
  const tone: BadgeTone =
    disabled || available === undefined ? "neutral" : available > 0 ? "good" : "bad";
  const scope = model.profile || model.region;
  return (
    <section className={m.detailSection}>
      <Cluster gap="2">
        <h3>{t("models.detail.accounts")}</h3>
        <Badge tone={tone}>
          {disabled
            ? t("models.avail.disabled")
            : available === undefined
              ? t("models.avail.unknown")
              : total === null
                ? t("models.avail.accountsOnly", { available })
                : t("models.avail.accounts", { available, total })}
        </Badge>
      </Cluster>
      <p className={m.note}>
        {bindings.length > 0 && t("models.detail.strictBinding", { count: bindings.length })}
        {scope
          ? t("models.detail.regionRoute", { region: profileLabel(scope) })
          : !bindings.length && t("models.detail.autoRoute")}
      </p>
      <p className={m.note}>
        {disabled
          ? t("models.avail.reason.disabled")
          : available === undefined
            ? t("models.avail.reason.unknown")
            : available > 0
              ? t("models.detail.accountsHint")
              : t("models.detail.noAccounts")}
      </p>
    </section>
  );
}

function RawMetadata({ entry }: { entry: RecordValue }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={m.rawData} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t("models.meta.json")}</summary>
      {open && <pre>{JSON.stringify(entry, null, 2)}</pre>}
    </details>
  );
}

export function ModelMetadata({
  model,
  totalAccounts = null,
}: {
  model: Facts & RoutingFacts;
  totalAccounts?: number | null;
}) {
  const [selected, setSelected] = useState("");
  const sources = useMemo(() => variants(model.metadata_by_profile), [model.metadata_by_profile]);
  const active = sources.find(([profile]) => profile === selected) ?? sources[0];
  const limits = record(model.limits);
  return (
    <>
      {model.enabled !== undefined && <AvailableAccounts model={model} total={totalAccounts} />}
      <section className={m.detailSection}>
        <h3>{t("models.meta.overview")}</h3>
        <CapabilityBadges model={model} full />
        <dl className={m.metadataFields}>
          {["maxInputTokens", "maxOutputTokens"].map((key) => {
            const limit = record(limits[key]);
            return (
              <Fragment key={key}>
                <dt>{t(`models.meta.${key}`)}</dt>
                <dd>
                  {limit.state === "mixed" ? (
                    t("models.cap.mixed")
                  ) : limit.state === "known" ? (
                    <DataValue value={limit.value} />
                  ) : (
                    t("models.cap.unknown")
                  )}
                </dd>
              </Fragment>
            );
          })}
        </dl>
        <p className={m.note}>{t("models.meta.disclaimer")}</p>
      </section>
      {!active ? (
        <Empty title={t("models.meta.missing")}>{t("models.meta.wait")}</Empty>
      ) : (
        <>
          <Field label={t("models.meta.view")}>
            <Select label={t("models.meta.view")} value={active[0]} onChange={setSelected}>
              {sources.map(([profile]) => (
                <option key={profile} value={profile}>
                  {profileLabel(profile)}
                </option>
              ))}
            </Select>
          </Field>
          {active[1].length > 1 && <p className={m.note}>{t("models.meta.variants")}</p>}
          {active[1].map((entry, index) => (
            <section
              key={`${active[0]}-${index}`}
              aria-label={`${profileLabel(active[0])} ${t("models.meta.version", { index: index + 1 })}`}
            >
              <Stack gap="3" className={m.declaration}>
                {active[1].length > 1 && <h3>{t("models.meta.version", { index: index + 1 })}</h3>}
                {!Object.keys(entry).length && <Empty title={t("models.meta.noInfo")} />}
                <CatalogSource entry={entry} />
                {groups.map(([title, keys]) => {
                  const fields = keys.filter((key) => Object.hasOwn(entry, key));
                  if (!fields.length) return null;
                  return (
                    <section className={m.detailSection} key={title}>
                      <h3>{t(title)}</h3>
                      <MetaFields
                        data={Object.fromEntries(fields.map((key) => [key, entry[key]]))}
                      />
                    </section>
                  );
                })}
                <RawMetadata entry={entry} />
              </Stack>
            </section>
          ))}
        </>
      )}
    </>
  );
}
