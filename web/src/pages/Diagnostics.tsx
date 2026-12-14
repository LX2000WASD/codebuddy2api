import { useMemo, useState } from "react";
import { object, text } from "../api";
import { t, useT } from "../i18n";
import {
  Badge,
  Button,
  Cluster,
  Empty,
  ErrorNotice,
  Grid,
  Page,
  Panel,
  Skeleton,
  Split,
  Stack,
  Stat,
  StatGrid,
  Table,
  nextSort,
  sortRows,
  type SortValue,
  type TableColumn,
  type TableSort,
} from "../ui";
import { profileLabel } from "../values";
import { credentialHealthLabel, needsAttention } from "../credentialHealth";
import { Countdown, FreshnessHint } from "../components";
import { useNow } from "../hooks";
import { useFusionResource } from "../fusion/client";
import { FUSION_DEVELOPMENT } from "../fusion/client";
import type {
  DiagnosticAccount,
  DiagnosticResponse,
  ModelLock,
  ServiceStatus,
} from "../fusion/types";

function normalizeStatus(value: unknown): ServiceStatus {
  const data = object(value, t("fusion.diagnostics.statusContext"));
  if (typeof data.service !== "string")
    throw new Error(t("fusion.diagnostics.statusMissingService"));
  return data as ServiceStatus;
}
function normalizeDiagnostic(value: unknown): DiagnosticResponse {
  const data = object(value, t("fusion.diagnostics.context"));
  if (!Array.isArray(data.accounts) || !Array.isArray(data.model_locks))
    throw new Error(t("fusion.diagnostics.missingLists"));
  return data as DiagnosticResponse;
}

/**
 * The breaker deadline as epoch seconds, or null when there is none.
 *
 * `fail_until` is an absolute epoch (seconds). A past deadline is a cooldown that
 * already lifted, and 0 means "no breaker at all" — neither may render a badge, and
 * the truthiness test alone kept an expired timestamp on screen forever.
 *
 * Expiry is now decided *inside* <Countdown>, which is the component that already
 * subscribes to the shared clock. Deciding it here would have forced the page root
 * to subscribe, and that re-rendered both tables once a second.
 */
function coolingUntil(account: DiagnosticAccount): number | null {
  const until = account.cooldown?.fail_until;
  return typeof until === "number" && Number.isFinite(until) && until > 0 ? until : null;
}

/**
 * The circuit-breaker cell for one account.
 *
 * It is a component (not an inline expression) because a live breaker is the only
 * thing in this row that changes second to second. The clock subscription lives
 * here — and only here, and only while the deadline is still in the future — so a
 * tick re-renders this one cell instead of the status cards and both tables.
 */
function BreakerCell({ account }: { account: DiagnosticAccount }) {
  const t = useT();
  const deadline = coolingUntil(account);
  const now = useNow(deadline !== null);
  const until = deadline !== null && deadline * 1000 > now ? deadline : null;
  if (until === null) return <Badge>{t("fusion.diagnostics.noCircuit")}</Badge>;
  return (
    <>
      <Countdown until={until} />
      {account.cooldown?.reason ? <small>{account.cooldown.reason}</small> : null}
    </>
  );
}

/**
 * Account table columns.
 *
 * Sorting is added where the value is unambiguous: name, health and the number of
 * cooling models. The breaker cell has no comparable value (it is a live countdown),
 * so its header stays plain text instead of a button that does nothing.
 */
function accountColumns(t: ReturnType<typeof useT>): TableColumn<DiagnosticAccount>[] {
  return [
    {
      id: "account",
      header: t("fusion.diagnostics.colAccountProduct"),
      sortable: true,
      cell: (account) => (
        <>
          <strong>{account.name}</strong>
          <small>{profileLabel(account.profile)}</small>
        </>
      ),
    },
    {
      id: "status",
      header: t("fusion.diagnostics.colStatus"),
      sortable: true,
      cell: (account) => (
        <Badge
          tone={
            needsAttention(account)
              ? "warn"
              : account.enabled && !account.paused && account.health === "ready"
                ? "good"
                : "neutral"
          }
        >
          {credentialHealthLabel(account)}
        </Badge>
      ),
    },
    {
      id: "circuit",
      header: t("fusion.diagnostics.colCircuit"),
      cell: (account) => <BreakerCell account={account} />,
    },
    {
      id: "cooldowns",
      header: t("fusion.diagnostics.colModelCooldown"),
      sortable: true,
      cell: (account) =>
        account.model_cooldowns.length ? (
          account.model_cooldowns.map((cooldown, index) => (
            <small key={index}>
              {text(cooldown.model)} · <Countdown until={cooldown.until} />
            </small>
          ))
        ) : (
          <span>{t("fusion.common.none")}</span>
        ),
    },
    {
      id: "reason",
      header: t("fusion.diagnostics.colDisabledReason"),
      cell: (account) => (
        <>
          {account.disabled_reason && (
            <small>
              {account.disabled_reason === credentialHealthLabel(account)
                ? "—"
                : account.disabled_reason}
            </small>
          )}
          {account.sync_error && (
            <small>{t("fusion.diagnostics.syncFailed", { message: account.sync_error })}</small>
          )}
          {account.transport_penalty_remaining > 0 && (
            <Badge tone="warn">
              {t("fusion.diagnostics.transportPenalty", {
                seconds: Math.ceil(account.transport_penalty_remaining),
              })}
            </Badge>
          )}
          {account.transport_fails > 0 && account.transport_penalty_remaining <= 0 && (
            <small>
              {t("fusion.diagnostics.transportFails", { count: account.transport_fails })}
            </small>
          )}
          {!account.disabled_reason &&
            !account.sync_error &&
            account.transport_penalty_remaining <= 0 &&
            account.transport_fails <= 0 && (
              <small>{needsAttention(account) ? "—" : t("fusion.common.normal")}</small>
            )}
        </>
      ),
    },
  ];
}

/**
 * Model-lock columns. Locks are grouped by (profile, model) upstream, so a model
 * can appear once per profile; sorting by locked accounts answers "what is holding
 * the most accounts right now", which is the question this table exists for.
 */
function lockColumns(t: ReturnType<typeof useT>): TableColumn<ModelLock>[] {
  return [
    {
      id: "model",
      header: t("fusion.diagnostics.colProductModel"),
      sortable: true,
      cell: (lock) => (
        <>
          <strong>{text(lock.model)}</strong>
          <small>{profileLabel(lock.profile)}</small>
        </>
      ),
    },
    {
      id: "locked",
      header: t("fusion.diagnostics.colLocked"),
      sortable: true,
      cell: (lock) => (
        <>
          <Badge tone={lock.kind === "model_block" ? "warn" : "bad"}>
            {t("fusion.diagnostics.lockedAccounts", { count: lock.locked_accounts })}
          </Badge>
          <small>{lock.account_ids.join(t("fusion.common.listSeparator"))}</small>
        </>
      ),
    },
    {
      id: "unlock",
      header: t("fusion.diagnostics.colPoolUnlock"),
      sortable: true,
      cell: (lock) => (
        <>
          {lock.all_unlock_in_seconds !== null && lock.all_unlock_in_seconds > 0 ? (
            <Countdown until={lock.latest_unlock_at} fallback={t("fusion.common.unknown")} />
          ) : (
            <Badge tone="good">{t("fusion.diagnostics.unlocked")}</Badge>
          )}
          {lock.earliest_unlock_at !== null && (
            <small>
              {t("fusion.diagnostics.earliestUnlock")} <Countdown until={lock.earliest_unlock_at} />
            </small>
          )}
        </>
      ),
    },
    {
      id: "kind",
      header: t("fusion.diagnostics.colKind"),
      sortable: true,
      cell: (lock) => (
        <Badge tone={lock.kind === "model_block" ? "warn" : "neutral"}>
          {lock.kind === "model_block"
            ? t("fusion.diagnostics.kindModelBlock")
            : t("fusion.diagnostics.kindQuotaCooldown")}
        </Badge>
      ),
    },
    {
      id: "reason",
      header: t("fusion.diagnostics.colReason"),
      cell: (lock) => <small>{lock.reason}</small>,
    },
  ];
}

const ACCOUNT_VALUES: Record<string, SortValue<DiagnosticAccount>> = {
  account: (account) => account.name,
  status: credentialHealthLabel,
  cooldowns: (account) => account.model_cooldowns.length,
};
const ACCOUNT_DESC_FIRST = new Set(["cooldowns"]);
const LOCK_VALUES: Record<string, SortValue<ModelLock>> = {
  model: (lock) => lock.model,
  locked: (lock) => lock.locked_accounts,
  unlock: (lock) => lock.all_unlock_in_seconds ?? undefined,
  kind: (lock) => lock.kind,
};
const LOCK_DESC_FIRST = new Set(["locked", "unlock"]);

export function Diagnostics() {
  const t = useT();
  const status = useFusionResource("/admin/status", null, normalizeStatus);
  const diagnostic = useFusionResource("/admin/diagnostic", null, normalizeDiagnostic);
  const accounts = useMemo(() => diagnostic.data?.accounts ?? [], [diagnostic.data]);
  const locks = useMemo(() => diagnostic.data?.model_locks ?? [], [diagnostic.data]);
  const accountDefs = useMemo(() => accountColumns(t), [t]);
  const lockDefs = useMemo(() => lockColumns(t), [t]);
  const [accountSort, setAccountSort] = useState<TableSort>(null);
  const [lockSort, setLockSort] = useState<TableSort>(null);
  const sortedAccounts = sortRows(accounts, ACCOUNT_VALUES, accountSort);
  const sortedLocks = sortRows(locks, LOCK_VALUES, lockSort);
  // This page deliberately holds no clock. It used to call useNow() at the root,
  // which re-rendered the status cards and both tables once a second. Every live
  // deadline is now rendered by <Countdown>, which subscribes to the shared clock
  // on its own and only while it still has something to count down.
  const profileColumns: TableColumn<
    [string, { total: number; healthy: number; servable: boolean }]
  >[] = [
    {
      id: "profile",
      header: t("fusion.diagnostics.colProduct"),
      cell: ([key]) => <strong>{profileLabel(key)}</strong>,
    },
    { id: "accounts", header: t("fusion.diagnostics.colAccounts"), cell: ([, row]) => row.total },
    { id: "healthy", header: t("fusion.diagnostics.colHealthy"), cell: ([, row]) => row.healthy },
    {
      id: "servable",
      header: t("fusion.diagnostics.colServable"),
      cell: ([, row]) => (
        <Badge tone={row.servable ? "good" : "bad"}>
          {row.servable ? t("fusion.common.yes") : t("fusion.common.no")}
        </Badge>
      ),
    },
  ];
  const profileRows = Object.entries(status.data?.by_profile ?? {});

  return (
    <Page
      title={t("nav.diagnostics")}
      description={t("fusion.diagnostics.pageDesc")}
      actions={
        <>
          <FreshnessHint path="/admin/status" />
          {FUSION_DEVELOPMENT && <Badge tone="warn">{t("fusion.common.demoData")}</Badge>}
          <Button
            icon="refresh"
            onClick={() => {
              status.reload();
              diagnostic.reload();
            }}
            disabled={status.loading || diagnostic.loading}
          >
            {t("fusion.common.refresh")}
          </Button>
        </>
      }
    >
      <ErrorNotice
        message={status.error}
        retry={{ label: t("common.retry"), onClick: status.reload }}
      />
      <ErrorNotice
        message={diagnostic.error}
        retry={{ label: t("common.retry"), onClick: diagnostic.reload }}
      />
      {status.loading && !status.data ? (
        <Skeleton variant="card" label={t("fusion.diagnostics.statusLoading")} />
      ) : status.data ? (
        <>
          <StatGrid>
            <Stat
              label={t("fusion.diagnostics.pool")}
              value={t("fusion.diagnostics.poolValue", {
                healthy: status.data.pool.healthy,
                total: status.data.pool.total,
              })}
              icon="key"
            />
            <Stat
              label={t("fusion.diagnostics.coolingDisabled")}
              value={`${status.data.pool.cooling} / ${status.data.pool.disabled}`}
              icon="pulse"
            />
            <Stat
              label={t("fusion.diagnostics.servable")}
              value={status.data.pool.servable ? t("fusion.common.yes") : t("fusion.common.no")}
              tone={status.data.pool.servable ? "good" : "bad"}
              icon="shield"
            />
            <Stat
              label={t("fusion.diagnostics.uptime")}
              value={t("fusion.diagnostics.uptimeHours", {
                hours: Math.floor(status.data.uptime_seconds / 3600),
              })}
              icon="chart"
            />
          </StatGrid>
          <Split
            aside={
              <Panel title={t("fusion.diagnostics.subsystems")}>
                <Grid min="sm" gap="3">
                  {[
                    [
                      t("fusion.diagnostics.sub.audit"),
                      status.data.audit,
                      ["degraded", "failure_count"],
                    ],
                    [
                      t("fusion.diagnostics.sub.cooldown"),
                      status.data.cooldown_storage,
                      ["degraded", "rows"],
                    ],
                    [
                      t("fusion.diagnostics.sub.alerts"),
                      status.data.alerts,
                      ["enabled", "pending_deliveries"],
                    ],
                  ].map(([label, data]) => {
                    const row = object(data, t("fusion.diagnostics.subsystems"));
                    const degraded = row.degraded === true;
                    return (
                      <Stack gap="1" key={label as string}>
                        <Cluster gap="2">
                          <strong>{label as string}</strong>
                          <Badge tone={degraded ? "bad" : "good"}>
                            {degraded ? t("fusion.common.degraded") : t("fusion.common.normal")}
                          </Badge>
                        </Cluster>
                        {row.last_error ? <small>{text(row.last_error)}</small> : null}
                      </Stack>
                    );
                  })}
                </Grid>
              </Panel>
            }
          >
            <Panel title={t("fusion.diagnostics.byProfile")}>
              {profileRows.length ? (
                <Table
                  label={t("fusion.diagnostics.byProfile")}
                  columns={profileColumns}
                  rows={profileRows}
                  rowKey={(row) => row[0]}
                />
              ) : (
                <Empty title={t("fusion.diagnostics.noProfile")} />
              )}
            </Panel>
          </Split>
        </>
      ) : null}

      <Panel
        title={t("fusion.diagnostics.accounts")}
        hint={
          accounts.length
            ? t("fusion.diagnostics.accountCount", { count: accounts.length })
            : undefined
        }
      >
        {diagnostic.error && !accounts.length ? null : diagnostic.loading && !accounts.length ? (
          <Skeleton
            variant="table"
            label={t("fusion.diagnostics.accountsLoading")}
            cells={["twoLine", "badge", "badge", "text", "text"]}
            rowHeight={66}
          />
        ) : accounts.length ? (
          <Table
            label={t("fusion.diagnostics.accounts")}
            columns={accountDefs}
            rows={sortedAccounts}
            rowKey={(account) => account.id}
            sort={accountSort}
            onSort={(id) =>
              setAccountSort((current) => nextSort(current, id, ACCOUNT_DESC_FIRST.has(id)))
            }
          />
        ) : (
          <Empty title={t("fusion.diagnostics.noAccounts")} />
        )}
      </Panel>

      <Panel
        title={t("fusion.diagnostics.locks")}
        hint={locks.length ? t("fusion.diagnostics.lockCount", { count: locks.length }) : undefined}
      >
        {diagnostic.error && !locks.length ? null : diagnostic.loading && !locks.length ? (
          <Skeleton
            variant="table"
            label={t("fusion.diagnostics.locksLoading")}
            cells={["text", "badge", "text", "badge", "twoLine"]}
            rowHeight={70}
          />
        ) : locks.length ? (
          <Table
            label={t("fusion.diagnostics.locks")}
            columns={lockDefs}
            // Locks are keyed by (profile, model): the same model may be locked on
            // several profiles, and neither field alone is unique.
            rows={sortedLocks}
            rowKey={(lock) => `${lock.profile}|${lock.model}`}
            sort={lockSort}
            onSort={(id) =>
              setLockSort((current) => nextSort(current, id, LOCK_DESC_FIRST.has(id)))
            }
          />
        ) : (
          <Empty title={t("fusion.diagnostics.noLocks")}>
            {t("fusion.diagnostics.noLocksHint")}
          </Empty>
        )}
      </Panel>
    </Page>
  );
}
