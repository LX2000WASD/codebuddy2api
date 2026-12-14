import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage, object, type ModelRule, type RecordValue } from "./api";
import { t, useT } from "./i18n";
import { jobResponse, useJobPolling, type Job } from "./jobs";
import { formatTokens } from "./modelMetadata";
import m from "./models.module.scss";
import { Button, Cluster, Field, Icon, Input } from "./ui";
import { profileLabel } from "./values";

export type Measured = {
  billed: boolean;
  rate: number | null;
  samples: number;
  charged: number;
  avg_credit: number | null;
  last_charged_at: number | null;
  rated_at: number | null;
};
export type RateDetail = { manual: number | null; declared?: number | null; measured?: Measured };
export type RateSource = "manual" | "measured" | "declared";

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** Per-product rate provenance from the management inventory. */
export function rateDetails(model: Pick<ModelRule, "rate_details">): Record<string, RateDetail> {
  const raw = model.rate_details;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, RateDetail> = {};
  for (const [profile, value] of Object.entries(raw as RecordValue)) {
    const row = value && typeof value === "object" ? (value as RecordValue) : {};
    const detail: RateDetail = { manual: finite(row.manual) };
    if ("declared" in row) detail.declared = finite(row.declared);
    const measured =
      row.measured && typeof row.measured === "object" ? (row.measured as RecordValue) : null;
    if (measured)
      detail.measured = {
        billed: measured.billed === true,
        rate: finite(measured.rate),
        samples: finite(measured.samples) ?? 0,
        charged: finite(measured.charged) ?? 0,
        avg_credit: finite(measured.avg_credit),
        last_charged_at: finite(measured.last_charged_at),
        rated_at: finite(measured.rated_at),
      };
    out[profile] = detail;
  }
  return out;
}

/** A declared value is only reported where the gateway replaced it, i.e. measured billing. */
export function rateSource(detail: RateDetail | undefined): RateSource {
  if (detail?.manual != null) return "manual";
  return detail && "declared" in detail ? "measured" : "declared";
}

/** Two significant digits: small estimates such as 0.037x must not round to 0.04x. */
export function formatEstimate(value: number): string {
  return `${value >= 1 ? Math.round(value * 100) / 100 : Number(value.toPrecision(2))}x`;
}

export function measuredNote(detail: RateDetail): string {
  const measured = detail.measured;
  if (!measured) return "";
  const samples = t("models.rate.samples", {
    rate: detail.declared == null ? t("models.cap.unknown") : formatEstimate(detail.declared),
    charged: measured.charged,
    samples: measured.samples,
    average:
      measured.avg_credit == null ? "" : t("models.rate.average", { credit: measured.avg_credit }),
  });
  return `${samples} ${t(measured.rate != null ? "models.rate.estimated" : "models.rate.notEstimated")}`;
}

export type OutputProbe = {
  claimed: number | null;
  measured: number | null;
  verdict: "clamped" | "at_least" | "inconclusive";
  note: string;
  tested_at: string;
};

const noProbes: Record<string, OutputProbe> = {};

/** Read the saved measurements only when the output column or a detail drawer needs them. */
export function useOutputProbes(enabled = true): Record<string, OutputProbe> {
  const [probes, setProbes] = useState<Record<string, OutputProbe> | null>(null);
  useEffect(() => {
    if (!enabled || probes) return;
    const controller = new AbortController();
    void api
      .get("/models/output-probes", { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return;
        const raw = object(response.data).probes;
        setProbes(raw && typeof raw === "object" ? (raw as Record<string, OutputProbe>) : noProbes);
      })
      .catch(() => {
        // The declared window remains available when saved measurements are unavailable.
      });
    return () => controller.abort();
  }, [enabled, probes]);
  return probes ?? noProbes;
}

export function OutputProbeNote({
  probe,
  full = false,
}: {
  probe: OutputProbe | undefined;
  full?: boolean;
}) {
  if (!probe) return null;
  const { claimed, measured } = probe;
  const tip = [
    t("models.probe.claimed", { value: claimed ? formatTokens(claimed) : "?" }),
    t("models.probe.measured", { value: measured ? formatTokens(measured) : "?" }),
    probe.note,
    probe.tested_at && t("models.probe.date", { date: probe.tested_at }),
  ]
    .filter(Boolean)
    .join(" · ");
  if (full) return <p className={m.note}>{tip}</p>;
  if (measured && claimed && probe.verdict === "clamped" && measured < claimed) {
    const times = claimed / measured;
    return (
      <span className={m.probeNote} title={tip}>
        <strong className={m.probeClamped}>
          <Icon name="alert" size="xs" />
          {formatTokens(measured)}
        </strong>
        <small>
          {t("models.probe.clamped", {
            times: times >= 10 ? Math.round(times) : Math.round(times * 10) / 10,
          })}
        </small>
      </span>
    );
  }
  if (measured && claimed && probe.verdict !== "inconclusive" && measured >= claimed * 0.98)
    return (
      <span className={m.probeNote} title={tip}>
        <strong className={m.probeOk}>
          <Icon name={measured > claimed * 1.02 ? "up" : "check"} size="xs" />
          {t("models.probe.measured", { value: formatTokens(measured) })}
        </strong>
      </span>
    );
  if (measured && probe.verdict !== "inconclusive")
    return (
      <span className={m.probeNote} title={tip}>
        <strong className={m.probeMuted}>
          {probe.verdict === "at_least" ? "≥" : ""}
          {formatTokens(measured)}
        </strong>
      </span>
    );
  return (
    <span className={m.probeNote} title={tip}>
      <small>{t("models.probe.unverified")}</small>
    </span>
  );
}

type ProbeResult = {
  profile: string;
  ok: boolean;
  billed: boolean | null;
  rate: number | null;
  message: string;
};
function probeResults(rows: RecordValue[], upstream: string): ProbeResult[] {
  return rows
    .filter((row) => row.model === upstream)
    .map((row) => ({
      profile: typeof row.profile === "string" ? row.profile : "",
      ok: row.ok === true,
      billed: typeof row.billed === "boolean" ? row.billed : null,
      rate: finite(row.rate),
      message: typeof row.message === "string" ? row.message : "",
    }));
}

/** The shared probe job; one runs at a time for "probe all" and single-model probes alike. */
export type RateProbeControl = {
  job: Job | null;
  error: string | null;
  request: (target: ModelRule | "all") => void;
};

/** Manual per-product rates and a probe for one catalog model. */
export function RateOverrideFields({
  model,
  value,
  onChange,
  probe,
  disabled,
}: {
  model: ModelRule;
  value: Record<string, number>;
  onChange: (next: Record<string, number>) => void;
  probe?: RateProbeControl;
  disabled: boolean;
}) {
  const t = useT();
  const { details, prices, served } = useMemo(() => {
    const details = rateDetails(model);
    const prices =
      model.credits_by_profile && typeof model.credits_by_profile === "object"
        ? (model.credits_by_profile as RecordValue)
        : {};
    const served = [...new Set([...Object.keys(details), ...Object.keys(prices)])].sort();
    return { details, prices, served };
  }, [model]);
  const editable = useMemo(
    () => [...new Set([...served, ...Object.keys(model.credits_override ?? {})])],
    [served, model.credits_override],
  );
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(value).map(([profile, rate]) => [profile, String(rate)])),
  );
  const job = probe?.job ?? null;
  const running = job?.status === "running";
  // Results for this model, whichever job produced them; they survive closing the drawer.
  const results = useMemo(
    () => (job ? probeResults(job.results, model.upstream_id ?? model.id) : []),
    [job, model],
  );
  const edit = (profile: string, text: string) => {
    setDrafts((old) => ({ ...old, [profile]: text }));
    const next = { ...value };
    const rate = Number(text);
    if (text.trim() === "" || !Number.isFinite(rate) || rate < 0) delete next[profile];
    else next[profile] = rate;
    onChange(next);
  };
  return (
    <fieldset className={m.formGroup}>
      <legend>{t("models.rate.title")}</legend>
      {!served.length && <p className={m.note}>{t("models.rate.unserved")}</p>}
      {editable.length > 0 && <p className={m.note}>{t("models.rate.help")}</p>}
      <div className={m.formGrid}>
        {editable.map((profile) => {
          const detail = details[profile];
          const source = rateSource(detail);
          const declared = source === "declared" ? finite(prices[profile]) : detail?.declared;
          const hint = [
            declared == null
              ? t("models.rate.declaredUnknown")
              : t("models.rate.declared", { rate: formatEstimate(declared) }),
            source === "measured"
              ? detail?.measured?.rate != null
                ? t("models.rate.measured", { rate: formatEstimate(detail.measured.rate) })
                : t("models.rate.unpriced")
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <Field key={profile} label={profileLabel(profile)} hint={hint}>
              <Input
                type="number"
                min={0}
                max={1000}
                step="any"
                inputMode="decimal"
                aria-label={t("models.rate.manualInput", { profile: profileLabel(profile) })}
                placeholder={t("models.rate.auto")}
                value={drafts[profile] ?? ""}
                disabled={disabled}
                onChange={(e) => edit(profile, e.target.value)}
              />
            </Field>
          );
        })}
      </div>
      {probe &&
        (model.embedding || model.rerank ? (
          <p className={m.note}>{t("models.probe.unsupported")}</p>
        ) : (
          <Cluster gap="2">
            <Button
              icon="coin"
              aria-haspopup="dialog"
              disabled={disabled || running || !served.length}
              title={t("models.probe.singleHint")}
              onClick={() => probe.request(model)}
            >
              {running
                ? job?.meta.scope === model.id
                  ? t("models.probe.pending")
                  : t("models.probe.other")
                : t("models.probe.single")}
            </Button>
            <small className={m.risk}>{t("models.probe.risk")}</small>
          </Cluster>
        ))}
      {probe?.error && <p className={m.warning}>{probe.error}</p>}
      {results.map((row) => (
        <Cluster gap="2" key={row.profile}>
          <small className={m.muted}>
            {profileLabel(row.profile)} · {row.message}
          </small>
          {row.rate != null && (
            <Button
              size="sm"
              disabled={disabled}
              onClick={() => edit(row.profile, String(row.rate))}
            >
              {t("models.probe.use", { rate: formatEstimate(row.rate) })}
            </Button>
          )}
        </Cluster>
      ))}
    </fieldset>
  );
}

/** Banner text for one in-flight probe: which model, which product, which step. */
export function describeProbe(item: RecordValue, step: string | null): string {
  const model = typeof item.model === "string" ? item.model : "?";
  const profile = typeof item.profile === "string" ? profileLabel(item.profile) : "";
  return `${t("models.probe.step", { model, profile })}${step ? ` · ${step}` : ""}`;
}

export function useRateProbeJob(onFinished: (job: Job) => void) {
  const load = useCallback(
    async () => [jobResponse((await api.get("/models/rate-probe")).data)],
    [],
  );
  const { jobs, accept } = useJobPolling(load, onFinished);
  const [error, setError] = useState<string | null>(null);
  const job = jobs.find((row) => row.status !== "idle") ?? null;
  const [target, setTarget] = useState<ModelRule | "all" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const confirm = () => {
    if (!target || submitting || job?.status === "running") return;
    setSubmitting(true);
    setError(null);
    const path =
      target === "all"
        ? "/models/rate-probe"
        : `/models/${encodeURIComponent(target.id)}/rate-probe`;
    void api
      .post(path, {})
      .then((response) => {
        const started = jobResponse(response.data);
        accept([started]);
        // A job with nothing to probe can finish before the start request returns.
        if (started.status !== "running") onFinished(started);
      })
      .catch((err: unknown) => setError(errorMessage(err)))
      .finally(() => {
        setSubmitting(false);
        setTarget(null);
      });
  };
  return {
    job,
    error,
    target,
    request: setTarget,
    cancel: () => setTarget(null),
    confirm,
    submitting,
  };
}
