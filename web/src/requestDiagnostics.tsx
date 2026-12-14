import { text } from "./api";
import { useT, type MessageKey } from "./i18n";
import { Badge } from "./ui";

const reasonKeys: Record<string, MessageKey> = {
  missing_id: "logs.toolReason.missingId",
  missing_name: "logs.toolReason.missingName",
  duplicate_id: "logs.toolReason.duplicateId",
  conflicting_id: "logs.toolReason.conflictingId",
  conflicting_name: "logs.toolReason.conflictingName",
  conflicting_index: "logs.toolReason.conflictingIndex",
  ambiguous_fragment: "logs.toolReason.ambiguousFragment",
  invalid_shape: "logs.toolReason.invalidShape",
  unsupported_function_call: "logs.toolReason.unsupportedFunctionCall",
  undeclared_name: "logs.toolReason.undeclaredName",
  missing_calls: "logs.toolReason.missingCalls",
  invalid_arguments: "logs.toolReason.invalidArguments",
  conflicting_arguments: "logs.toolReason.conflictingArguments",
  truncated_call: "logs.toolReason.truncatedCall",
};

export function knownToolReason(reason: unknown) {
  return typeof reason === "string" && Object.hasOwn(reasonKeys, reason) ? reason : undefined;
}

export type ToolError = "invalid_tool_identity" | "invalid_tool_arguments";

export function toolErrorCode(code: unknown): ToolError | null {
  return code === "invalid_tool_identity" || code === "invalid_tool_arguments" ? code : null;
}

// Only the final request outcome and explicit delivery state describe what reached the client.
// A failed attempt can be recovered, and even a 200 with token usage need not include any text.
export function Outcome({
  value,
  state,
  tool,
}: {
  value: unknown;
  state?: unknown;
  tool?: ToolError | null;
}) {
  const t = useT();
  if (value === "success") {
    if (state === "truncated") return <Badge tone="warn">{t("logs.response.truncated")}</Badge>;
    return (
      <Badge tone="good">
        {t(state === "complete" ? "logs.response.complete" : "logs.outcome.success")}
      </Badge>
    );
  }
  if (value === "error") {
    if (state === "partial")
      return (
        <Badge tone="bad">{t(tool ? "logs.response.partialTool" : "logs.response.partial")}</Badge>
      );
    return <Badge tone="bad">{t(tool ? "logs.response.tool" : "logs.outcome.error")}</Badge>;
  }
  if (value === "warning") return <Badge tone="warn">{t("logs.outcome.warning")}</Badge>;
  return <Badge>{value === "cancelled" ? t("logs.outcome.cancelled") : text(value)}</Badge>;
}

export function ToolFailure({
  code,
  reason,
  detailed = false,
}: {
  code: ToolError;
  reason: unknown;
  detailed?: boolean;
}) {
  const t = useT();
  const key = knownToolReason(reason);
  const fallback =
    code === "invalid_tool_identity" ? "logs.toolReason.identity" : "logs.toolReason.arguments";
  return (
    <>
      <span title={key}>{t(key ? reasonKeys[key] : fallback)}</span> · <code>{code}</code>
      {detailed && key && (
        <>
          {" · "}
          <code>{key}</code>
        </>
      )}
    </>
  );
}
