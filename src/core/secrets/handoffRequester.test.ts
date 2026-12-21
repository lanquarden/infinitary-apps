import { randomUUID } from "node:crypto";
import {
  handoffApprovalsMessage,
  handoffCanonical,
  handoffContextMessage,
  handoffRequestSchema,
  handoffSubmitMessage,
} from "@shared/handoff";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { HandoffAuthority } from "./handoffAuthority";
import { generateP256, signP256, verifyP256 } from "./handoffCrypto";
import { buildHandoffRequest, prepareHandoffContext } from "./handoffRequester";
import { handoffRequestDigest } from "./handoffStore";

/**
 * Intent: a custom-profile headless home signs owner, task and caller only
 * from its host-authenticated context, while the agent's reason stays
 * untrusted display text and cannot change the typed exact-use fields
 * (docs/secrets.md, "Protected approval handoff"; HOO-37).
 */

const HOME = "custom-profile-home";
const OWNER = "Lorena";
const TASK = "19fe9378";
const CALLER = "profile:manolo";
const NOW = 1_800_000_000_000;
const ALIAS = "onepassword.pilot.password";
const REVISION = "rev-7";
const OPERATION = "read-field";
const DESTINATION = "https://vault.example/v1/vaults/pilot/items/item-1/fields/password";
const INPUT_DIGEST = "a".repeat(64);

async function authorityFor(callerPublicKey: string, brokerPublicKey: string) {
  const clock = { now: NOW };
  const custody = disposableCustody();
  const dir = scratchDir("handoff-requester-");
  const opened = await HandoffAuthority.open({
    dir,
    custody,
    initialize: {
      home: "authority-home",
      devices: [
        {
          device: "approving-device",
          label: "Approving device",
          generation: 1,
          publicKey: generateP256().publicKey,
        },
      ],
      callers: [{ home: HOME, owner: OWNER, publicKey: callerPublicKey }],
      brokers: [{ broker: "manolo-broker", publicKey: brokerPublicKey }],
    },
    now: () => clock.now,
  });
  if (opened.state !== "open") throw new Error(opened.state);
  return { clock, authority: opened.authority };
}

function submitEnvelope(input: {
  callerPrivateKey: string;
  brokerPrivateKey: string;
  request: ReturnType<typeof buildHandoffRequest>;
  context: Parameters<typeof handoffContextMessage>[0];
  contextSignature: string;
  brokerSignedDigest?: string;
}) {
  const request = input.request;
  if (!request) throw new Error("request was invalid");
  const digest = input.brokerSignedDigest ?? handoffRequestDigest(request);
  return {
    broker: "manolo-broker",
    brokerSignature: signP256(
      input.brokerPrivateKey,
      handoffSubmitMessage("manolo-broker", digest),
    ),
    request,
    context: input.context,
    contextSignature: input.contextSignature,
  };
}

describe("protected approval handoff trusted context", () => {
  it("uses host-authenticated owner, task and caller and keeps the agent's reason as display text", async () => {
    const caller = generateP256();
    const broker = generateP256();
    const { clock, authority } = await authorityFor(caller.publicKey, broker.publicKey);
    const reason = "<img src=x onerror=alert(1)> read the pilot vault field";
    const prepared = prepareHandoffContext({
      identity: { home: HOME, privateKey: caller.privateKey },
      trusted: { home: HOME, owner: OWNER, task: TASK, caller: CALLER },
      agent: {
        reason,
        home: "agent-home",
        owner: "agent-owner",
        task: "agent-task",
        caller: "agent-caller",
      },
      requestedAt: clock.now,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error("context refused");
    expect(prepared.context).toEqual({
      format: "infinitary-handoff-context/1",
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      requestedAt: NOW,
      expiresAt: NOW + 5 * 60_000,
    });
    expect(prepared.reason).toBe(reason);
    expect(
      verifyP256(
        caller.publicKey,
        handoffContextMessage(prepared.context),
        prepared.contextSignature,
      ),
    ).toBe(true);

    const request = buildHandoffRequest({
      context: prepared.context,
      request: randomUUID(),
      reason: prepared.reason,
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      inputDigest: INPUT_DIGEST,
    });
    expect(request).toBeDefined();
    if (!request) throw new Error("request invalid");
    const digest = handoffRequestDigest(
      handoffRequestSchema.parse({
        ...request,
        reason,
        home: HOME,
        owner: OWNER,
        task: TASK,
        caller: CALLER,
      }),
    );
    const submitted = await authority.submit(
      submitEnvelope({
        callerPrivateKey: caller.privateKey,
        brokerPrivateKey: broker.privateKey,
        request,
        context: prepared.context,
        contextSignature: prepared.contextSignature,
      }),
    );
    expect(submitted).toEqual({
      state: "waiting",
      request: request?.request,
      digest,
      expiresAt: NOW + 5 * 60_000,
    });

    const deviceQuery = {
      device: "approving-device",
      at: clock.now,
      signature: signP256(
        generateP256().privateKey,
        handoffApprovalsMessage("approving-device", clock.now),
      ),
    };
    expect(await authority.approvals(deviceQuery)).toEqual({ state: "refused" });

    const raw = {
      ...request,
      owner: "agent-owner",
      home: "agent-home",
      task: "agent-task",
      caller: "agent-caller",
    };
    const tampered = await authority.submit(
      submitEnvelope({
        callerPrivateKey: caller.privateKey,
        brokerPrivateKey: broker.privateKey,
        request: handoffRequestSchema.parse(raw),
        context: prepared.context,
        contextSignature: prepared.contextSignature,
      }),
    );
    expect(tampered).toEqual({ state: "refused" });

    const changedContext = { ...prepared.context, task: "agent-task" };
    expect(
      await authority.submit(
        submitEnvelope({
          callerPrivateKey: caller.privateKey,
          brokerPrivateKey: broker.privateKey,
          request,
          context: changedContext,
          contextSignature: prepared.contextSignature,
        }),
      ),
    ).toEqual({ state: "refused" });

    const changedAlias = handoffRequestSchema.parse({
      ...request,
      aliasRevision: "rev-8",
    });
    expect(
      await authority.submit(
        submitEnvelope({
          callerPrivateKey: caller.privateKey,
          brokerPrivateKey: broker.privateKey,
          request: changedAlias,
          context: prepared.context,
          contextSignature: prepared.contextSignature,
          brokerSignedDigest: digest,
        }),
      ),
    ).toEqual({ state: "refused" });

    const otherHome = generateP256();
    const otherPrepared = prepareHandoffContext({
      identity: { home: "other-home", privateKey: otherHome.privateKey },
      trusted: { home: "other-home", owner: OWNER, task: TASK, caller: CALLER },
      agent: { reason: "read another home's field" },
      requestedAt: clock.now,
    });
    expect(otherPrepared.ok).toBe(true);
    if (!otherPrepared.ok) throw new Error("other context refused");
    const otherRequest = buildHandoffRequest({
      context: otherPrepared.context,
      request: randomUUID(),
      reason: otherPrepared.reason,
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      inputDigest: INPUT_DIGEST,
    });
    expect(
      await authority.submit(
        submitEnvelope({
          callerPrivateKey: otherHome.privateKey,
          brokerPrivateKey: broker.privateKey,
          request: otherRequest,
          context: otherPrepared.context,
          contextSignature: otherPrepared.contextSignature,
        }),
      ),
    ).toEqual({ state: "refused" });
  });

  it("refuses invalid reasons, over-limit lifetimes, mismatched identities and stale signatures", async () => {
    const caller = generateP256();
    const broker = generateP256();
    const { clock, authority } = await authorityFor(caller.publicKey, broker.publicKey);
    const base = {
      identity: { home: HOME, privateKey: caller.privateKey },
      trusted: { home: HOME, owner: OWNER, task: TASK, caller: CALLER },
      requestedAt: clock.now,
    };
    expect(prepareHandoffContext({ ...base, agent: { reason: "two\nlines" } })).toEqual({
      ok: false,
      why: "reason",
    });
    expect(prepareHandoffContext({ ...base, agent: { reason: "" } })).toEqual({
      ok: false,
      why: "reason",
    });
    expect(prepareHandoffContext({ ...base, agent: { reason: "x".repeat(501) } })).toEqual({
      ok: false,
      why: "reason",
    });
    expect(
      prepareHandoffContext({ ...base, agent: { reason: "ok" }, lifetimeMs: 5 * 60_000 + 1 }),
    ).toEqual({ ok: false, why: "lifetime" });
    expect(
      prepareHandoffContext({
        ...base,
        identity: { home: "different-home", privateKey: caller.privateKey },
        agent: { reason: "ok" },
      }),
    ).toEqual({ ok: false, why: "trusted" });
    expect(
      prepareHandoffContext({
        ...base,
        trusted: { ...base.trusted, owner: 7 as unknown as string },
        agent: { reason: "ok" },
      }),
    ).toEqual({ ok: false, why: "trusted" });
    expect(prepareHandoffContext({ ...base, agent: undefined })).toEqual({
      ok: false,
      why: "reason",
    });

    const tooLong = {
      format: "infinitary-handoff-context/1" as const,
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      requestedAt: NOW,
      expiresAt: NOW + 5 * 60_000 + 1,
    };
    const tooLongRequest = handoffRequestSchema.parse({
      format: "infinitary-handoff-request/1",
      request: randomUUID(),
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      reason: "over five minutes",
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      inputDigest: INPUT_DIGEST,
      requestedAt: NOW,
      expiresAt: NOW + 5 * 60_000 + 1,
    });
    expect(
      await authority.submit(
        submitEnvelope({
          callerPrivateKey: caller.privateKey,
          brokerPrivateKey: broker.privateKey,
          request: tooLongRequest,
          context: tooLong,
          contextSignature: signP256(caller.privateKey, handoffContextMessage(tooLong)),
        }),
      ),
    ).toEqual({ state: "expired" });

    const valid = prepareHandoffContext({ ...base, agent: { reason: "valid request" } });
    if (!valid.ok) throw new Error("valid context refused");
    const request = buildHandoffRequest({
      context: valid.context,
      request: randomUUID(),
      reason: valid.reason,
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      inputDigest: INPUT_DIGEST,
    });
    if (!request) throw new Error("valid request refused");
    const digest = handoffRequestDigest(request);
    expect(
      await authority.submit(
        submitEnvelope({
          callerPrivateKey: caller.privateKey,
          brokerPrivateKey: generateP256().privateKey,
          request,
          context: valid.context,
          contextSignature: valid.contextSignature,
        }),
      ),
    ).toEqual({ state: "refused" });
    expect(
      await authority.submit(
        submitEnvelope({
          callerPrivateKey: caller.privateKey,
          brokerPrivateKey: broker.privateKey,
          request,
          context: valid.context,
          contextSignature: valid.contextSignature,
        }),
      ),
    ).toEqual({
      state: "waiting",
      request: request.request,
      digest,
      expiresAt: NOW + 5 * 60_000,
    });
    expect(handoffCanonical(request).startsWith("{")).toBe(true);
  });
});
