import {
  HANDOFF_REQUEST_FORMAT,
  HANDOFF_REQUEST_LIFETIME_MS,
  type HandoffCallerContext,
  type HandoffRequest,
  handoffCallerContextSchema,
  handoffContextMessage,
  handoffRequestSchema,
} from "@shared/handoff";
import { signP256 } from "./handoffCrypto";

/** The identity a custom-profile headless home keeps for its own caller context. */
export type HandoffRequesterIdentity = { home: string; privateKey: string };

/**
 * The fields the host authenticates before calling this helper: the home's
 * own id, the owner, the task that holds the authenticated channel, and the
 * caller. Nothing here comes from the agent's request body.
 */
export type HandoffTrustedContext = {
  home: string;
  owner: string;
  task: string;
  caller: string;
};

export type HandoffContextAssertion = {
  context: HandoffCallerContext;
  contextSignature: string;
};

export type HandoffContextPreparation =
  | ({ ok: true; reason: string } & HandoffContextAssertion)
  | { ok: false; why: "identity" | "trusted" | "reason" | "lifetime" | "clock" };

/**
 * Resolve owner/task/caller from host-authenticated context, take only the
 * reason as untrusted display text, and sign the context assertion the broker
 * attaches to its exact-use request. Any owner, task, caller or home field
 * the agent supplied in its own payload is ignored by construction: only
 * `agent.reason` is read.
 */
export function prepareHandoffContext(input: {
  identity: HandoffRequesterIdentity;
  trusted: HandoffTrustedContext;
  agent: unknown;
  requestedAt: number;
  lifetimeMs?: number;
}): HandoffContextPreparation {
  const { identity, trusted } = input;
  if (typeof identity?.home !== "string" || typeof identity?.privateKey !== "string")
    return { ok: false, why: "identity" };
  if (
    !trusted ||
    typeof trusted.home !== "string" ||
    trusted.home !== identity.home ||
    typeof trusted.owner !== "string" ||
    typeof trusted.task !== "string" ||
    typeof trusted.caller !== "string"
  )
    return { ok: false, why: "trusted" };
  const agent = input.agent;
  const reason =
    agent && typeof agent === "object" && !Array.isArray(agent)
      ? (agent as Record<string, unknown>).reason
      : undefined;
  if (typeof reason !== "string") return { ok: false, why: "reason" };
  const lifetime = input.lifetimeMs ?? HANDOFF_REQUEST_LIFETIME_MS;
  if (!Number.isInteger(lifetime) || lifetime <= 0 || lifetime > HANDOFF_REQUEST_LIFETIME_MS)
    return { ok: false, why: "lifetime" };
  const requestedAt = input.requestedAt;
  if (!Number.isInteger(requestedAt) || requestedAt < 0) return { ok: false, why: "clock" };
  const context: HandoffCallerContext = {
    format: "infinitary-handoff-context/1",
    home: trusted.home,
    owner: trusted.owner,
    task: trusted.task,
    caller: trusted.caller,
    requestedAt,
    expiresAt: requestedAt + lifetime,
  };
  if (!handoffCallerContextSchema.safeParse(context).success) return { ok: false, why: "trusted" };
  if (!handoffRequestSchema.shape.reason.safeParse(reason).success)
    return { ok: false, why: "reason" };
  let contextSignature: string;
  try {
    contextSignature = signP256(identity.privateKey, handoffContextMessage(context));
  } catch {
    return { ok: false, why: "identity" };
  }
  return { ok: true, reason, context, contextSignature };
}

/**
 * A broker builds the exact-use request from the signed context and its own
 * alias allowlist revision, fixed operation, destination and checked input
 * digest, keeping the browser's untrusted reason text verbatim.
 */
export function buildHandoffRequest(input: {
  context: HandoffCallerContext;
  request: string;
  reason: string;
  alias: string;
  aliasRevision: string;
  operation: string;
  destination: string;
  inputDigest: string;
}): HandoffRequest | undefined {
  const parsed = handoffRequestSchema.safeParse({
    format: HANDOFF_REQUEST_FORMAT,
    request: input.request,
    home: input.context.home,
    owner: input.context.owner,
    task: input.context.task,
    caller: input.context.caller,
    reason: input.reason,
    alias: input.alias,
    aliasRevision: input.aliasRevision,
    operation: input.operation,
    destination: input.destination,
    inputDigest: input.inputDigest,
    requestedAt: input.context.requestedAt,
    expiresAt: input.context.expiresAt,
  });
  return parsed.success ? parsed.data : undefined;
}
