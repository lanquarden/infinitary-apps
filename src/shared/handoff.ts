import { z } from "zod";

/**
 * The wire contract for an opt-in protected approval handoff (docs/secrets.md,
 * "Protected approval handoff"). These are the exact bytes and fields the
 * isolated authority, a broker and an approving device exchange; the signing
 * keys and the decision state never cross into the agent's request text.
 */
export const HANDOFF_REQUEST_FORMAT = "infinitary-handoff-request/1";
export const HANDOFF_CONTEXT_FORMAT = "infinitary-handoff-context/1";
export const HANDOFF_SUBMIT_FORMAT = "infinitary-handoff-submit/1";
export const HANDOFF_CLAIM_FORMAT = "infinitary-handoff-claim/1";
export const HANDOFF_CONTROL_FORMAT = "infinitary-handoff-control/1";
export const HANDOFF_APPROVALS_FORMAT = "infinitary-handoff-approvals/1";
export const HANDOFF_DENY_FORMAT = "infinitary-handoff-deny/1";
export const HANDOFF_STATUS_FORMAT = "infinitary-handoff-status/1";
export const HANDOFF_GRANT_FORMAT = "infinitary-handoff-grant/1";

/** Five minutes from request to a committed decision; no request may outlive it. */
export const HANDOFF_REQUEST_LIFETIME_MS = 5 * 60_000;
/** How far an approval-view query's clock may differ from the authority's. */
export const HANDOFF_QUERY_SKEW_MS = 60_000;

const HEX64 = /^[0-9a-f]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{22,128}$/;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters in an untrusted destination is the point.
const DESTINATION = /^[a-z][a-z0-9+.-]*:\/\/[^\s\u0000-\u001f\u007f]{1,480}$/;
// One display line: no C0 controls or DEL, so a reason cannot forge a field or
// a log line. Markup characters are ordinary display text and are escaped by
// the UI, never interpreted here.
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters in untrusted handoff text is the point.
const TEXT = /^[^\u0000-\u001f\u007f]{1,500}$/;

export const handoffRequestSchema = z.strictObject({
  format: z.literal(HANDOFF_REQUEST_FORMAT),
  request: z.string().regex(REQUEST_ID),
  home: z.string().regex(TEXT),
  owner: z.string().regex(TEXT),
  task: z.string().regex(TEXT),
  caller: z.string().regex(TEXT),
  reason: z.string().regex(TEXT),
  alias: z.string().regex(ALIAS),
  aliasRevision: z.string().regex(SAFE_TOKEN),
  operation: z.string().regex(SAFE_TOKEN),
  destination: z.string().regex(DESTINATION),
  inputDigest: z.string().regex(HEX64),
  requestedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type HandoffRequest = z.infer<typeof handoffRequestSchema>;

export const handoffCallerContextSchema = z.strictObject({
  format: z.literal(HANDOFF_CONTEXT_FORMAT),
  home: z.string().regex(TEXT),
  owner: z.string().regex(TEXT),
  task: z.string().regex(TEXT),
  caller: z.string().regex(TEXT),
  requestedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type HandoffCallerContext = z.infer<typeof handoffCallerContextSchema>;

export const handoffApprovalViewSchema = z.strictObject({
  authority: z.string().min(1),
  request: z.string().regex(REQUEST_ID),
  digest: z.string().regex(HEX64),
  home: z.string().regex(TEXT),
  owner: z.string().regex(TEXT),
  task: z.string().regex(TEXT),
  caller: z.string().regex(TEXT),
  reason: z.string().regex(TEXT),
  alias: z.string().regex(ALIAS),
  aliasRevision: z.string().regex(SAFE_TOKEN),
  operation: z.string().regex(SAFE_TOKEN),
  destination: z.string().regex(DESTINATION),
  requestedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  nonce: z.string().min(1),
});
export type HandoffApprovalView = z.infer<typeof handoffApprovalViewSchema>;

/** The fields a commit binds beyond the digest, so a broker checks its own request without trusting labels. */
export const handoffGrantSchema = z.strictObject({
  format: z.literal(HANDOFF_GRANT_FORMAT),
  authority: z.string().min(1),
  request: z.string().regex(REQUEST_ID),
  digest: z.string().regex(HEX64),
  home: z.string().regex(TEXT),
  owner: z.string().regex(TEXT),
  task: z.string().regex(TEXT),
  caller: z.string().regex(TEXT),
  alias: z.string().regex(ALIAS),
  aliasRevision: z.string().regex(SAFE_TOKEN),
  operation: z.string().regex(SAFE_TOKEN),
  destination: z.string().regex(DESTINATION),
  inputDigest: z.string().regex(HEX64),
  attempt: z.literal(1),
  decidedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  device: z.string().min(1),
  journal: z.number().int().nonnegative(),
  signature: z.string().min(1),
});
export type HandoffGrant = z.infer<typeof handoffGrantSchema>;
export type SignedHandoffGrant = Omit<HandoffGrant, "signature">;

/** Typed outcomes only: no secret value and no approval display text crosses back to the agent. */
export type HandoffStatus =
  | "waiting"
  | "approved"
  | "delivered"
  | "denied"
  | "cancelled"
  | "expired"
  | "invalidated"
  | "refused"
  | "replayed"
  | "locked"
  | "unavailable"
  | "tampered"
  | "lost"
  | "uninitialized";

export type HandoffSubmitAnswer =
  | { state: "waiting"; request: string; digest: string; expiresAt: number }
  | { state: "replayed" | "refused" | "expired" | "tampered" | "locked" | "unavailable" | "lost" };

export type HandoffClaimAnswer =
  | { state: "grant"; grant: HandoffGrant }
  | { state: "waiting" }
  | { state: "delivered" }
  | { state: "refused" | "tampered" | "locked" | "unavailable" | "lost" }
  | { state: Exclude<HandoffStatus, "waiting" | "approved" | "delivered" | "refused"> };

export type HandoffDecisionAnswer =
  | { state: "approved"; request: string; digest: string; journal: number }
  | { state: "denied"; request: string }
  | { state: "cancelled"; request: string }
  | {
      state: "refused";
      why:
        | "decision"
        | "digest"
        | "cancelled"
        | "not-waiting"
        | "expired"
        | "journal"
        | "tampered"
        | "locked"
        | "unavailable"
        | "lost";
    };

const line = (name: string, value: string | number) => `${name}:${value}`;

/** The exact bytes the requester's home signs after resolving owner, task and caller from its host context. */
export function handoffContextMessage(context: HandoffCallerContext): string {
  return [
    HANDOFF_CONTEXT_FORMAT,
    line("home", context.home),
    line("owner", context.owner),
    line("task", context.task),
    line("caller", context.caller),
    line("requestedAt", context.requestedAt),
    line("expiresAt", context.expiresAt),
  ].join("\n");
}

/** The exact bytes the broker signs to submit the request digest it attached to the signed context. */
export function handoffSubmitMessage(broker: string, requestDigest: string): string {
  return [HANDOFF_SUBMIT_FORMAT, line("broker", broker), line("requestDigest", requestDigest)].join(
    "\n",
  );
}

/** The exact bytes the broker signs to claim the one committed grant. */
export function handoffClaimMessage(broker: string, request: string, digest: string): string {
  return [
    HANDOFF_CLAIM_FORMAT,
    line("broker", broker),
    line("request", request),
    line("digest", digest),
  ].join("\n");
}

/** The exact bytes the broker signs to deny or cancel a request. */
export function handoffControlMessage(
  broker: string,
  action: "deny" | "cancel",
  request: string,
  digest: string,
): string {
  return [
    HANDOFF_CONTROL_FORMAT,
    line("broker", broker),
    line("action", action),
    line("request", request),
    line("digest", digest),
  ].join("\n");
}

/** The exact bytes the broker signs to read a request's typed state. */
export function handoffStatusMessage(broker: string, request: string): string {
  return [HANDOFF_STATUS_FORMAT, line("broker", broker), line("request", request)].join("\n");
}

/** The exact bytes an enrolled device signs to ask for the pending views it may approve. */
export function handoffApprovalsMessage(device: string, at: number): string {
  return [HANDOFF_APPROVALS_FORMAT, line("device", device), line("at", at)].join("\n");
}

/** The exact bytes an enrolled device signs to deny one request, bound to its current generation and freshness. */
export function handoffDenyMessage(
  device: string,
  generation: number,
  request: string,
  digest: string,
  at: number,
): string {
  return [
    HANDOFF_DENY_FORMAT,
    line("device", device),
    line("generation", generation),
    line("request", request),
    line("digest", digest),
    line("at", at),
  ].join("\n");
}

export type HandoffDenyEnvelope = {
  device: string;
  generation: number;
  request: string;
  digest: string;
  at: number;
  signature: string;
};

/** The exact bytes the authority signs for its one committed grant. */
export function handoffGrantMessage(grant: SignedHandoffGrant): string {
  return [
    HANDOFF_GRANT_FORMAT,
    line("authority", grant.authority),
    line("request", grant.request),
    line("digest", grant.digest),
    line("home", grant.home),
    line("owner", grant.owner),
    line("task", grant.task),
    line("caller", grant.caller),
    line("alias", grant.alias),
    line("aliasRevision", grant.aliasRevision),
    line("operation", grant.operation),
    line("destination", grant.destination),
    line("inputDigest", grant.inputDigest),
    line("attempt", grant.attempt),
    line("decidedAt", grant.decidedAt),
    line("expiresAt", grant.expiresAt),
    line("device", grant.device),
    line("journal", grant.journal),
  ].join("\n");
}
