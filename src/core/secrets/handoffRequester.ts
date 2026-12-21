import { createPrivateKey, createPublicKey } from "node:crypto";
import {
  HANDOFF_REQUEST_FORMAT,
  HANDOFF_REQUEST_LIFETIME_MS,
  type HandoffCallerContext,
  type HandoffRequest,
  handoffCallerContextSchema,
  handoffContextMessage,
  handoffRequestSchema,
} from "@shared/handoff";
import type { CustodyRead, CustodyWrite, SecretCustody } from "./custody";
import { generateP256, signP256, validP256PublicKey } from "./handoffCrypto";

/** The identity a custom-profile headless home keeps in its own isolated custody. */
type HandoffRequesterIdentity = { home: string; privateKey: string };

/** The fields the host authenticates before this module signs anything; none comes from the agent. */
type HandoffTrustedContext = {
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

export type HandoffHostPreparation =
  | HandoffContextPreparation
  | { ok: false; why: "authentication" | "non-owner" };

/** What the host's authenticated channel resolves for one credential; never supplied by the agent. */
export type HandoffAuthenticatedCaller = {
  home: string;
  owner: string;
  task: string;
  caller: string;
  role: "owner" | "non-owner";
};

export type HandoffRequesterHostOptions = {
  /** This home's own isolated custody; the caller signing key never leaves it or the host's signer. */
  custody: SecretCustody;
  /** Resolve the host credential (task channel or session) to the authenticated caller. */
  authenticate: (
    credential: unknown,
  ) => HandoffAuthenticatedCaller | undefined | Promise<HandoffAuthenticatedCaller | undefined>;
  /** First open only: creates the home's caller signing identity in custody. */
  initialize?: { home: string };
  now?: () => number;
  lifetimeMs?: number;
};

export type HandoffRequesterHostOpen =
  | { state: "open"; host: HandoffRequesterHost }
  | { state: "locked" | "unavailable" | "tampered" | "uninitialized" };

const IDENTITY_FORMAT = "infinitary-handoff-caller/1";
type StoredIdentity = { format: typeof IDENTITY_FORMAT; home: string; privateKey: string };

function parseIdentity(text: string): HandoffRequesterIdentity | undefined {
  try {
    const stored = JSON.parse(text) as Partial<StoredIdentity>;
    if (
      stored.format !== IDENTITY_FORMAT ||
      typeof stored.home !== "string" ||
      !handoffCallerContextSchema.shape.home.safeParse(stored.home).success ||
      typeof stored.privateKey !== "string"
    )
      return undefined;
    const privateKey = createPrivateKey({
      key: Buffer.from(stored.privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = createPublicKey(privateKey)
      .export({ type: "spki", format: "der" })
      .toString("base64");
    if (!validP256PublicKey(publicKey)) return undefined;
    return { home: stored.home, privateKey: stored.privateKey };
  } catch {
    return undefined;
  }
}

function publicKeyOf(privateKey: string): string | undefined {
  try {
    const key = createPrivateKey({
      key: Buffer.from(privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = createPublicKey(key)
      .export({ type: "spki", format: "der" })
      .toString("base64");
    return validP256PublicKey(publicKey) ? publicKey : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve owner/task/caller only from the host's authenticated credential,
 * take only the reason as untrusted display text, and sign the context
 * assertion the broker attaches to its exact-use request. Any owner, task,
 * caller or home field the agent supplied in its own payload is ignored by
 * construction: only `agent.reason` is read.
 */
function prepareHandoffContext(input: {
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
 * The opt-in host entry for a custom-profile headless home: it keeps the
 * home's caller key in isolated custody, authenticates each request's host
 * credential itself, refuses a non-owner caller, and returns only the signed
 * context plus untrusted reason to the broker. The agent cannot name its own
 * home, owner, task, caller or key.
 */
export class HandoffRequesterHost {
  private closed = false;
  private signerKey: string;

  private constructor(
    readonly home: string,
    readonly publicKey: string,
    privateKey: string,
    private readonly authenticate: HandoffRequesterHostOptions["authenticate"],
    private readonly now: () => number,
    private readonly lifetimeMs: number | undefined,
  ) {
    this.signerKey = privateKey;
  }

  static async open(options: HandoffRequesterHostOptions): Promise<HandoffRequesterHostOpen> {
    const now = options.now ?? Date.now;
    let read: CustodyRead;
    try {
      read = await options.custody.read("root");
    } catch {
      return { state: "unavailable" };
    }
    if (read.kind === "locked" || read.kind === "unavailable") return { state: read.kind };
    if (read.kind === "value") {
      let text: string;
      try {
        text = read.bytes.toString("utf8");
      } finally {
        read.bytes.fill(0);
      }
      const identity = parseIdentity(text);
      if (!identity) return { state: "tampered" };
      const publicKey = publicKeyOf(identity.privateKey);
      if (!publicKey) return { state: "tampered" };
      return {
        state: "open",
        host: new HandoffRequesterHost(
          identity.home,
          publicKey,
          identity.privateKey,
          options.authenticate,
          now,
          options.lifetimeMs,
        ),
      };
    }
    if (!options.initialize) return { state: "uninitialized" };
    const home = options.initialize.home;
    if (!handoffCallerContextSchema.shape.home.safeParse(home).success) {
      return { state: "tampered" };
    }
    const pair = generateP256();
    const stored: StoredIdentity = {
      format: IDENTITY_FORMAT,
      home,
      privateKey: pair.privateKey,
    };
    let written: CustodyWrite;
    try {
      written = await options.custody.write("root", Buffer.from(JSON.stringify(stored)));
    } catch {
      written = "unavailable";
    }
    if (written !== "stored") return { state: written };
    return {
      state: "open",
      host: new HandoffRequesterHost(
        home,
        pair.publicKey,
        pair.privateKey,
        options.authenticate,
        now,
        options.lifetimeMs,
      ),
    };
  }

  /** Sign a caller context only for a host-authenticated owner credential. */
  async prepare(input: { credential: unknown; agent: unknown }): Promise<HandoffHostPreparation> {
    if (this.closed || !this.signerKey) return { ok: false, why: "identity" };
    let authenticated: HandoffAuthenticatedCaller | undefined;
    try {
      authenticated = await this.authenticate(input.credential);
    } catch {
      authenticated = undefined;
    }
    // A close while authentication was pending drops the signer before any signature.
    if (this.closed || !this.signerKey) return { ok: false, why: "identity" };
    if (
      !authenticated ||
      typeof authenticated !== "object" ||
      typeof authenticated.home !== "string" ||
      typeof authenticated.owner !== "string" ||
      typeof authenticated.task !== "string" ||
      typeof authenticated.caller !== "string" ||
      (authenticated.role !== "owner" && authenticated.role !== "non-owner")
    )
      return { ok: false, why: "authentication" };
    if (authenticated.role !== "owner") return { ok: false, why: "non-owner" };
    if (authenticated.home !== this.home) return { ok: false, why: "trusted" };
    return prepareHandoffContext({
      identity: { home: this.home, privateKey: this.signerKey },
      trusted: {
        home: authenticated.home,
        owner: authenticated.owner,
        task: authenticated.task,
        caller: authenticated.caller,
      },
      agent: input.agent,
      requestedAt: this.now(),
      ...(this.lifetimeMs !== undefined ? { lifetimeMs: this.lifetimeMs } : {}),
    });
  }

  /** Drop the in-memory signer; a pending or later prepare refuses until the host reopens it. */
  close(): void {
    this.closed = true;
    this.signerKey = "";
  }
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
