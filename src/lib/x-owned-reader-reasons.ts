// Keep protocol validation independent of the pipeline database.
const unavailableReasons = ["unknown", "protected", "suspended", "not_found", "deactivated"] as const;
export type UnavailableReason = typeof unavailableReasons[number];
export function isUnavailableReason(value: unknown): value is UnavailableReason {
  return unavailableReasons.some(reason => reason === value);
}

export const X_OWNED_SAFE_REASONS = new Set([
  "timeline_structure_unrecognized", "unknown_conversation_module", "unparsed_entry", "cursor_stalled", "page_limit_reached", "request_budget_reached", "cycle_deadline_reached", "rate_limited", "login_or_access_challenge", "unexpected_api_response", "network_error_paused", "unexpected_redirect", "unexpected_cross_origin_redirect", "unexpected_request_destination", "redirect_limit_reached", "session_unavailable", "session_cooldown", "sdk_unavailable", "protocol_invalid", "bridge_timeout", "bridge_failed", "bridge_output_limit", "bridge_line_limit", "bridge_missing_completion", "account_missing_completion", "feed_write_failed", "disabled", "never_checked", "invalid_check_timestamp", "backlog_limit_repeated", "in_progress", "configuration_missing", "network_error", "entry_quarantined", "reply_focal_unverified", "reply_page_budget_unavailable",
  "account_unavailable", "protected_account", "author_mismatch", "invalid_cooldown", "library_or_network_error", "cooldown_write_failed", "rate_budget_soft_cooldown", "structural_isolated", "audit_request_budget_reached",
  "failover_request_budget_reached",
]);
export function safeXOwnedReason(value: unknown, fallback = "protocol_invalid"): string {
  return typeof value === "string" && X_OWNED_SAFE_REASONS.has(value) ? value : fallback;
}
