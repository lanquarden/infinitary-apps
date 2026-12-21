import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  HANDOFF_CONTEXT_FORMAT,
  HANDOFF_QUERY_SKEW_MS,
  HANDOFF_REQUEST_LIFETIME_MS,
  type HandoffApprovalView,
  type HandoffCallerContext,
  type HandoffClaimAnswer,
  type HandoffDecisionAnswer,
  type HandoffGrant,
  type HandoffRequest,
  type HandoffStatus,
  type HandoffSubmitAnswer,
  handoffApprovalsMessage,
  handoffApprovalViewSchema,
  handoffCallerContextSchema,
  handoffClaimMessage,
  handoffContextMessage,
  handoffControlMessage,
  handoffDenyMessage,
  handoffGrantMessage,
  handoffGrantSchema,
  handoffRequestSchema,
  handoffStatusMessage,
  handoffSubmitMessage,
} from "@shared/handoff";
import { acquireMoveLock, releaseMoveLock } from "../storage/moveLock";
import { RemoteApprovals, type RemoteDecision, verifyApprovalMessage } from "./approvals";
import type { ApprovalDevice } from "./authority";
import type { SecretCustody } from "./custody";
import { signP256, verifyP256 } from "./handoffCrypto";
import {
  type HandoffInit,
  type HandoffJournalLine,
  HandoffStore,
  HandoffStoreError,
  handoffRequestDigest,
} from "./handoffStore";

export type HandoffSubmitEnvelope = {
  broker: string;
  brokerSignature: string;
  request: HandoffRequest;
  context: HandoffCallerContext;
  contextSignature: string;
};

export type HandoffClaimEnvelope = {
  broker: string;
  request: string;
  digest: string;
  signature: string;
};

export type HandoffControlEnvelope = {
  broker: string;
  action: "deny" | "cancel";
  request: string;
  digest: string;
  signature: string;
};

export type HandoffApprovalsQuery = {
  device: string;
  at: number;
  signature: string;
};

export type HandoffStatusQuery = {
  broker: string;
  request: string;
  signature: string;
};

type RefusalState = "locked" | "unavailable" | "lost" | "tampered";
type RegistrationState =
  | "waiting"
  | "committed"
  | "delivered"
  | "denied"
  | "cancelled"
  | "expired"
  | "invalidated";

type Registration = {
  request: HandoffRequest;
  digest: string;
  state: RegistrationState;
  grant?: HandoffGrant;
};

export type HandoffAuthorityOpen =
  | { state: "open"; authority: HandoffAuthority }
  | { state: RefusalState | "uninitialized" | "busy" };

/** The current enrolled devices, read live from the protected device flow on every decision. */
export type HandoffDeviceDirectory = () => readonly ApprovalDevice[];

export type HandoffApprovalsAnswer =
  | { state: "views"; views: HandoffApprovalView[] }
  | { state: "refused" | RefusalState };

export type HandoffStatusAnswer = { state: HandoffStatus } | { state: "refused" | RefusalState };
export type HandoffControlAnswer =
  | { state: "denied" | "cancelled"; request: string }
  | {
      state: "refused";
      why:
        | "broker"
        | "digest"
        | "not-waiting"
        | "expired"
        | "tampered"
        | "locked"
        | "unavailable"
        | "lost";
    };

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isSignature(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096;
}

/** Verify an authority-signed grant with the authority's pinned public key (SPKI DER, base64). */
export function verifyHandoffGrant(
  authorityPublicKey: string,
  grant: unknown,
): grant is HandoffGrant {
  const parsed = handoffGrantSchema.safeParse(grant);
  if (!parsed.success) return false;
  const { signature, ...unsigned } = parsed.data;
  return verifyP256(authorityPublicKey, handoffGrantMessage(unsigned), signature);
}

/**
 * The opt-in protected approval authority for a custom-profile headless home
 * (docs/secrets.md, "Protected approval handoff"). It keeps caller and broker
 * trust roots, its sealed signing key and decision journal in an isolated
 * directory behind custody, and reads current enrolled devices from the
 * supplied directory; it never sees a secret value and never reads an agent's
 * request as instructions. Every operation runs in one writer turn, journals
 * before committing or delivering, and fails closed on an uncertain write,
 * expiry or tampered state.
 */
export class HandoffAuthority {
  readonly home: string;
  readonly authorityPublicKey: string;
  readonly dir: string;
  private readonly requests = new Map<string, Registration>();
  private readonly remote: RemoteApprovals;
  private readonly queue = { tail: Promise.resolve() as Promise<unknown> };
  private closed = false;

  private constructor(
    private readonly store: HandoffStore,
    private readonly now: () => number,
    private readonly deviceDirectory: HandoffDeviceDirectory,
    private readonly lockPath: string,
  ) {
    this.home = store.record.home;
    this.authorityPublicKey = store.record.authorityPublicKey;
    this.dir = store.dir;
    this.remote = new RemoteApprovals(now);
  }

  static async open(options: {
    dir: string;
    custody: SecretCustody;
    devices: HandoffDeviceDirectory;
    initialize?: HandoffInit;
    now?: () => number;
  }): Promise<HandoffAuthorityOpen> {
    const now = options.now ?? Date.now;
    try {
      await mkdir(options.dir, { recursive: true, mode: 0o700 });
    } catch {
      return { state: "unavailable" };
    }
    const lockPath = join(options.dir, "handoff-writer.lock");
    let acquired = false;
    try {
      acquired = acquireMoveLock(lockPath);
    } catch {
      return { state: "unavailable" };
    }
    if (!acquired) return { state: "busy" };
    let opened: Awaited<ReturnType<typeof HandoffStore.open>>;
    try {
      opened = await HandoffStore.open(options.dir, options.custody, {
        ...(options.initialize ? { initialize: options.initialize } : {}),
        now,
      });
    } catch {
      releaseMoveLock(lockPath, process.pid);
      return { state: "unavailable" };
    }
    if (opened.state !== "open") {
      releaseMoveLock(lockPath, process.pid);
      return { state: opened.state };
    }
    const authority = new HandoffAuthority(opened.store, now, options.devices, lockPath);
    const recovered = authority.recover(opened.store.journalLines);
    if (recovered) {
      opened.store.close();
      releaseMoveLock(lockPath, process.pid);
      return { state: "tampered" };
    }
    try {
      for (const registration of [...authority.requests.values()]) {
        if (
          (registration.state === "waiting" || registration.state === "committed") &&
          now() >= registration.request.expiresAt
        ) {
          const failed = await authority.expire(registration, now());
          if (failed) throw new HandoffStoreError(failed);
        }
      }
      for (const registration of authority.requests.values()) {
        if (registration.state !== "waiting") continue;
        await opened.store.append(
          {
            kind: "invalidated",
            request: registration.request.request,
            digest: registration.digest,
          },
          now(),
        );
        registration.state = "invalidated";
      }
    } catch (error) {
      opened.store.close();
      releaseMoveLock(lockPath, process.pid);
      return { state: storeStateOf(error) };
    }
    return { state: "open", authority };
  }

  /** Release writer ownership and derived keys once; later calls refuse until opened again. */
  async close(): Promise<void> {
    await this.run(async () => {
      if (this.closed) return;
      this.closed = true;
      this.store.close();
      releaseMoveLock(this.lockPath, process.pid);
    });
  }

  private currentDevices(): readonly ApprovalDevice[] {
    try {
      const devices = this.deviceDirectory();
      return Array.isArray(devices) ? devices : [];
    } catch {
      return [];
    }
  }

  /** Durably retire one expired waiting or committed request and discard any undelivered grant. */
  private async expire(held: Registration, at: number): Promise<RefusalState | undefined> {
    if (held.state !== "waiting" && held.state !== "committed") return undefined;
    try {
      await this.store.append(
        { kind: "expired", request: held.request.request, digest: held.digest },
        at,
      );
    } catch (error) {
      return storeStateOf(error);
    }
    delete held.grant;
    held.state = "expired";
    return undefined;
  }

  private recover(lines: readonly HandoffJournalLine[]): boolean {
    for (const line of lines) {
      const entry = line.entry;
      if (entry.kind === "requested") {
        if (this.requests.has(entry.request.request)) return true;
        this.requests.set(entry.request.request, {
          request: entry.request,
          digest: entry.digest,
          state: "waiting",
        });
        continue;
      }
      const held = this.requests.get(entry.request);
      if (!held || held.digest !== entry.digest) return true;
      if (entry.kind === "committed") {
        if (held.state !== "waiting" || held.request.request !== entry.request) return true;
        held.grant = entry.grant;
        held.state = "committed";
        continue;
      }
      if (entry.kind === "delivered") {
        if (held.state !== "committed") return true;
        delete held.grant;
        held.state = "delivered";
        continue;
      }
      if (entry.kind === "cancelled") {
        if (held.state !== "waiting" && held.state !== "committed") return true;
        delete held.grant;
        held.state = "cancelled";
        continue;
      }
      if (entry.kind === "denied") {
        if (held.state !== "waiting" && held.state !== "committed") return true;
        delete held.grant;
        held.state = "denied";
        continue;
      }
      if (entry.kind === "expired") {
        if (held.state !== "waiting" && held.state !== "committed") return true;
        delete held.grant;
        held.state = "expired";
        continue;
      }
      if (held.state !== "waiting") return true;
      if (entry.kind === "invalidated") held.state = "invalidated";
    }
    return false;
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.tail.then(work, work);
    this.queue.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private broken(): RefusalState | undefined {
    return this.closed ? "unavailable" : this.store.brokenState;
  }

  /** The stored digest for a request id, for a broker checking its own request against a view or grant. */
  digestOf(request: string): string | undefined {
    return this.requests.get(request)?.digest;
  }

  /** Submit one exact-use request: broker signature over its digest and caller signature over host context. */
  submit(envelope: unknown): Promise<HandoffSubmitAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: broken };
      if (!isObject(envelope)) return { state: "refused" };
      const parsedRequest = handoffRequestSchema.safeParse(envelope.request);
      const parsedContext = handoffCallerContextSchema.safeParse(envelope.context);
      if (!parsedRequest.success || !parsedContext.success) return { state: "refused" };
      const request = parsedRequest.data;
      const context = parsedContext.data;
      const brokerId = envelope.broker;
      const brokerSignature = envelope.brokerSignature;
      const contextSignature = envelope.contextSignature;
      if (
        typeof brokerId !== "string" ||
        !isSignature(brokerSignature) ||
        !isSignature(contextSignature)
      )
        return { state: "refused" };
      const broker = this.store.record.brokers.find((one) => one.broker === brokerId);
      if (!broker) return { state: "refused" };
      const digest = handoffRequestDigest(request);
      if (!verifyP256(broker.publicKey, handoffSubmitMessage(brokerId, digest), brokerSignature))
        return { state: "refused" };
      const caller = this.store.record.callers.find(
        (one) => one.home === request.home && one.owner === request.owner,
      );
      if (!caller) return { state: "refused" };
      if (!verifyP256(caller.publicKey, handoffContextMessage(context), contextSignature))
        return { state: "refused" };
      if (
        context.format !== HANDOFF_CONTEXT_FORMAT ||
        context.home !== request.home ||
        context.owner !== request.owner ||
        context.task !== request.task ||
        context.caller !== request.caller ||
        context.requestedAt !== request.requestedAt ||
        context.expiresAt !== request.expiresAt
      )
        return { state: "refused" };
      const at = this.now();
      if (
        request.requestedAt > at + HANDOFF_QUERY_SKEW_MS ||
        request.expiresAt <= request.requestedAt ||
        request.expiresAt - request.requestedAt > HANDOFF_REQUEST_LIFETIME_MS ||
        request.expiresAt > at + HANDOFF_REQUEST_LIFETIME_MS ||
        request.expiresAt <= at
      )
        return { state: "expired" };
      if (this.requests.has(request.request)) return { state: "replayed" };
      try {
        await this.store.append({ kind: "requested", request, digest }, at);
      } catch (error) {
        return { state: storeStateOf(error) };
      }
      this.requests.set(request.request, { request, digest, state: "waiting" });
      return { state: "waiting", request: request.request, digest, expiresAt: request.expiresAt };
    });
  }

  /** Pending approval views for an enrolled device, each with the one-use challenge it signs. */
  approvals(query: unknown): Promise<HandoffApprovalsAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: broken };
      if (
        !isObject(query) ||
        typeof query.device !== "string" ||
        typeof query.signature !== "string"
      )
        return { state: "refused" };
      const at = query.at;
      if (!Number.isInteger(at)) return { state: "refused" };
      const deviceId = query.device;
      const device = this.currentDevices().find((one) => one.device === deviceId);
      if (!device) return { state: "refused" };
      if (
        !verifyApprovalMessage(
          device.publicKey,
          handoffApprovalsMessage(deviceId, at as number),
          query.signature,
        )
      )
        return { state: "refused" };
      if (Math.abs(this.now() - (at as number)) > HANDOFF_QUERY_SKEW_MS)
        return { state: "refused" };
      const now = this.now();
      for (const held of [...this.requests.values()]) {
        if (
          (held.state === "waiting" || held.state === "committed") &&
          now >= held.request.expiresAt
        ) {
          const failed = await this.expire(held, now);
          if (failed) return { state: failed };
        }
      }
      const views: HandoffApprovalView[] = [];
      for (const held of this.requests.values()) {
        if (held.state !== "waiting") continue;
        const challenge = this.remote.challenge(
          held.request.request,
          held.digest,
          held.request.expiresAt,
        );
        if (!challenge) continue;
        const request = held.request;
        const view: HandoffApprovalView = {
          authority: this.home,
          request: request.request,
          digest: held.digest,
          home: request.home,
          owner: request.owner,
          task: request.task,
          caller: request.caller,
          reason: request.reason,
          alias: request.alias,
          aliasRevision: request.aliasRevision,
          operation: request.operation,
          destination: request.destination,
          requestedAt: request.requestedAt,
          expiresAt: challenge.expires,
          nonce: challenge.nonce,
        };
        if (!handoffApprovalViewSchema.safeParse(view).success) return { state: "refused" };
        views.push(view);
      }
      return { state: "views", views };
    });
  }

  /**
   * Record one device's decision. A signed allow from a current enrolled
   * device signs the one-use decision over the exact request digest; the
   * grant is signed and journaled before it can be claimed. A denial needs no
   * signature because it grants nothing; a refusal leaves no usable grant.
   */
  approve(request: string, decision: unknown): Promise<HandoffDecisionAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: "refused", why: broken };
      const held = this.requests.get(request);
      if (!held) return { state: "refused", why: "not-waiting" };
      const now = this.now();
      if (
        (held.state === "waiting" || held.state === "committed") &&
        now >= held.request.expiresAt
      ) {
        const failed = await this.expire(held, now);
        if (failed) return { state: "refused", why: failed };
        return { state: "refused", why: "expired" };
      }
      if (held.state !== "waiting") return { state: "refused", why: "not-waiting" };
      const device = this.remote.consume(decision as RemoteDecision, {
        home: this.home,
        request,
        digest: held.digest,
        devices: [...this.currentDevices()],
      });
      if (!device) return { state: "refused", why: "decision" };
      const requestFacts = held.request;
      const journal = this.store.nextSeq;
      const unsigned = {
        format: "infinitary-handoff-grant/1" as const,
        authority: this.home,
        request,
        digest: held.digest,
        home: requestFacts.home,
        owner: requestFacts.owner,
        task: requestFacts.task,
        caller: requestFacts.caller,
        alias: requestFacts.alias,
        aliasRevision: requestFacts.aliasRevision,
        operation: requestFacts.operation,
        destination: requestFacts.destination,
        inputDigest: requestFacts.inputDigest,
        attempt: 1 as const,
        decidedAt: now,
        expiresAt: requestFacts.expiresAt,
        device,
        journal,
      };
      const grant: HandoffGrant = {
        ...unsigned,
        signature: signP256(this.store.authorityPrivateKey, handoffGrantMessage(unsigned)),
      };
      if (!verifyHandoffGrant(this.authorityPublicKey, grant))
        return { state: "refused", why: "journal" };
      try {
        await this.store.append(
          { kind: "committed", request, digest: held.digest, device, grant },
          now,
        );
      } catch (error) {
        return { state: "refused", why: decisionWhyOf(error) };
      }
      held.grant = grant;
      held.state = "committed";
      return { state: "approved", request, digest: held.digest, journal };
    });
  }

  /**
   * An enrolled device denies a waiting or undelivered committed request with
   * a signed envelope bound to its current generation, the exact request
   * digest and a fresh timestamp; the broker can also deny through `control`.
   */
  deny(envelope: unknown): Promise<HandoffDecisionAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: "refused", why: broken };
      if (
        !isObject(envelope) ||
        typeof envelope.device !== "string" ||
        !Number.isInteger(envelope.generation) ||
        typeof envelope.request !== "string" ||
        typeof envelope.digest !== "string" ||
        !Number.isInteger(envelope.at) ||
        !isSignature(envelope.signature)
      )
        return { state: "refused", why: "decision" };
      const {
        device: deviceId,
        generation,
        request,
        digest,
        at,
      } = envelope as {
        device: string;
        generation: number;
        request: string;
        digest: string;
        at: number;
        signature: string;
      };
      const device = this.currentDevices().find((one) => one.device === deviceId);
      if (!device || device.generation !== generation) return { state: "refused", why: "decision" };
      if (
        !verifyApprovalMessage(
          device.publicKey,
          handoffDenyMessage(deviceId, generation, request, digest, at),
          envelope.signature,
        )
      )
        return { state: "refused", why: "decision" };
      const now = this.now();
      if (Math.abs(now - at) > HANDOFF_QUERY_SKEW_MS) return { state: "refused", why: "decision" };
      const held = this.requests.get(request);
      if (!held) return { state: "refused", why: "not-waiting" };
      if (held.digest !== digest) return { state: "refused", why: "digest" };
      if (
        (held.state === "waiting" || held.state === "committed") &&
        now >= held.request.expiresAt
      ) {
        const failed = await this.expire(held, now);
        if (failed) return { state: "refused", why: failed };
        return { state: "refused", why: "expired" };
      }
      if (held.state !== "waiting" && held.state !== "committed")
        return { state: "refused", why: "not-waiting" };
      try {
        await this.store.append({ kind: "denied", request, digest: held.digest }, now);
      } catch (error) {
        return { state: "refused", why: decisionWhyOf(error) };
      }
      delete held.grant;
      held.state = "denied";
      return { state: "denied", request };
    });
  }

  /** A broker denies a waiting request or cancels an undelivered one; neither ever yields a grant. */
  control(envelope: unknown): Promise<HandoffControlAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: "refused", why: broken };
      if (
        !isObject(envelope) ||
        typeof envelope.broker !== "string" ||
        (envelope.action !== "deny" && envelope.action !== "cancel") ||
        typeof envelope.request !== "string" ||
        typeof envelope.digest !== "string" ||
        typeof envelope.signature !== "string"
      )
        return { state: "refused", why: "broker" };
      const { broker: brokerId, action, request, digest } = envelope;
      const broker = this.store.record.brokers.find((one) => one.broker === brokerId);
      if (
        !broker ||
        !verifyP256(
          broker.publicKey,
          handoffControlMessage(brokerId, action, request, digest),
          envelope.signature,
        )
      )
        return { state: "refused", why: "broker" };
      const held = this.requests.get(request);
      if (!held) return { state: "refused", why: "not-waiting" };
      if (held.digest !== digest) return { state: "refused", why: "digest" };
      const now = this.now();
      if (
        (held.state === "waiting" || held.state === "committed") &&
        now >= held.request.expiresAt
      ) {
        const failed = await this.expire(held, now);
        if (failed) return { state: "refused", why: failed };
        return { state: "refused", why: "expired" };
      }
      if (action === "deny") {
        if (held.state !== "waiting" && held.state !== "committed")
          return { state: "refused", why: "not-waiting" };
        try {
          await this.store.append({ kind: "denied", request, digest }, now);
        } catch (error) {
          return { state: "refused", why: storeStateOf(error) };
        }
        delete held.grant;
        held.state = "denied";
        return { state: "denied", request };
      }
      if (held.state !== "waiting" && held.state !== "committed")
        return { state: "refused", why: "not-waiting" };
      try {
        await this.store.append({ kind: "cancelled", request, digest }, now);
      } catch (error) {
        return { state: "refused", why: storeStateOf(error) };
      }
      delete held.grant;
      held.state = "cancelled";
      return { state: "cancelled", request };
    });
  }

  /** The broker claims the one committed grant; the first successful claim journals delivery and no second grant exists. */
  claim(envelope: unknown): Promise<HandoffClaimAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: broken };
      if (
        !isObject(envelope) ||
        typeof envelope.broker !== "string" ||
        typeof envelope.request !== "string" ||
        typeof envelope.digest !== "string" ||
        typeof envelope.signature !== "string"
      )
        return { state: "refused" };
      const { broker: brokerId, request, digest } = envelope;
      const broker = this.store.record.brokers.find((one) => one.broker === brokerId);
      if (
        !broker ||
        !verifyP256(
          broker.publicKey,
          handoffClaimMessage(brokerId, request, digest),
          envelope.signature,
        )
      )
        return { state: "refused" };
      const held = this.requests.get(request);
      if (!held || held.digest !== digest) return { state: "refused" };
      const now = this.now();
      if (
        (held.state === "waiting" || held.state === "committed") &&
        now >= held.request.expiresAt
      ) {
        const failed = await this.expire(held, now);
        if (failed) return { state: failed };
        return { state: "expired" };
      }
      if (held.state === "waiting") {
        return { state: "waiting" };
      }
      if (held.state !== "committed") return { state: held.state };
      const grant = held.grant;
      if (!grant) return { state: "refused" };
      if (now >= grant.expiresAt) {
        const failed = await this.expire(held, now);
        if (failed) return { state: failed };
        return { state: "expired" };
      }
      try {
        await this.store.append({ kind: "delivered", request, digest }, now);
      } catch (error) {
        return { state: storeStateOf(error) };
      }
      delete held.grant;
      held.state = "delivered";
      // The clock can cross the deadline while storage is awaited; never release an expired grant.
      if (this.now() >= grant.expiresAt) return { state: "expired" };
      return { state: "grant", grant };
    });
  }

  /** Typed state only: the broker's read for reconciling after a cut-off or a restart. */
  status(query: unknown): Promise<HandoffStatusAnswer> {
    return this.run(async () => {
      const broken = this.broken();
      if (broken) return { state: broken };
      if (
        !isObject(query) ||
        typeof query.broker !== "string" ||
        typeof query.request !== "string" ||
        typeof query.signature !== "string"
      )
        return { state: "refused" };
      const broker = this.store.record.brokers.find((one) => one.broker === query.broker);
      if (
        !broker ||
        !verifyP256(
          broker.publicKey,
          handoffStatusMessage(query.broker, query.request),
          query.signature,
        )
      )
        return { state: "refused" };
      const held = this.requests.get(query.request);
      if (!held) return { state: "refused" };
      const now = this.now();
      if (
        (held.state === "waiting" || held.state === "committed") &&
        now >= held.request.expiresAt
      ) {
        const failed = await this.expire(held, now);
        if (failed) return { state: failed };
      }
      return { state: held.state === "committed" ? "approved" : held.state };
    });
  }
}

function storeStateOf(error: unknown): RefusalState {
  if (error instanceof HandoffStoreError) return error.state;
  return "unavailable";
}

function decisionWhyOf(error: unknown): RefusalState | "journal" {
  if (error instanceof HandoffStoreError) return error.state;
  return "journal";
}
