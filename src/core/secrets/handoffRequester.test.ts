import { randomUUID } from "node:crypto";
import {
  handoffApprovalsMessage,
  handoffClaimMessage,
  handoffContextMessage,
  handoffControlMessage,
  handoffDenyMessage,
  handoffGrantMessage,
  handoffRequestSchema,
  handoffStatusMessage,
  handoffSubmitMessage,
} from "@shared/handoff";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { canonical } from "./custody";
import { HandoffAuthority } from "./handoffAuthority";
import { generateP256, signP256, verifyP256 } from "./handoffCrypto";
import {
  buildHandoffRequest,
  type HandoffAuthenticatedCaller,
  HandoffRequesterHost,
} from "./handoffRequester";
import { handoffRequestDigest } from "./handoffStore";

/**
 * Intent: a custom-profile headless home signs owner, task and caller only
 * from its host-authenticated context, while the agent's reason stays
 * untrusted display text and cannot change the typed exact-use fields
 * (docs/secrets.md, "Protected approval handoff").
 */

const HOME = "custom-profile-home";
const OWNER = "Lorena";
const TASK = "task-example-01";
const CALLER = "profile:manolo";
const NOW = 1_800_000_000_000;
const ALIAS = "onepassword.pilot.password";
const REVISION = "rev-7";
const OPERATION = "read-field";
const DESTINATION = "https://vault.example/v1/vaults/pilot/items/item-1/fields/password";
const INPUT_DIGEST = "a".repeat(64);

function authenticatedFor(home: string, overrides: Partial<HandoffAuthenticatedCaller> = {}) {
  return (credential: unknown): HandoffAuthenticatedCaller | undefined => {
    if (credential === "owner-channel") {
      return { home, owner: OWNER, task: TASK, caller: CALLER, role: "owner", ...overrides };
    }
    if (credential === "guest-channel") {
      return { home, owner: OWNER, task: TASK, caller: CALLER, role: "non-owner", ...overrides };
    }
    return undefined;
  };
}

async function hostFor(
  options: {
    home?: string;
    authenticate?: (credential: unknown) => HandoffAuthenticatedCaller | undefined;
    lifetimeMs?: number;
    clock?: () => number;
  } = {},
) {
  const home = options.home ?? HOME;
  const custody = disposableCustody();
  const opened = await HandoffRequesterHost.open({
    custody,
    initialize: { home },
    authenticate: options.authenticate ?? authenticatedFor(home),
    now: options.clock ?? (() => NOW),
    ...(options.lifetimeMs !== undefined ? { lifetimeMs: options.lifetimeMs } : {}),
  });
  if (opened.state !== "open") throw new Error(opened.state);
  return { host: opened.host, custody };
}

async function authorityFor(callerPublicKey: string, brokerPublicKey: string) {
  const clock = { now: NOW };
  const custody = disposableCustody();
  const dir = scratchDir("handoff-requester-");
  const deviceKey = generateP256().publicKey;
  const opened = await HandoffAuthority.open({
    dir,
    custody,
    devices: () => [
      {
        device: "approving-device",
        label: "Approving device",
        generation: 1,
        publicKey: deviceKey,
      },
    ],
    initialize: {
      home: "authority-home",
      callers: [{ home: HOME, owner: OWNER, publicKey: callerPublicKey }],
      brokers: [{ broker: "manolo-broker", publicKey: brokerPublicKey }],
    },
    now: () => clock.now,
  });
  if (opened.state !== "open") throw new Error(opened.state);
  return { clock, authority: opened.authority };
}

function submitEnvelope(input: {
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
    const { host, custody } = await hostFor();
    const broker = generateP256();
    const { clock, authority } = await authorityFor(host.publicKey, broker.publicKey);
    const reason = "<img src=x onerror=alert(1)> read the pilot vault field";
    const prepared = await host.prepare({
      credential: "owner-channel",
      agent: {
        reason,
        home: "agent-home",
        owner: "agent-owner",
        task: "agent-task",
        caller: "agent-caller",
      },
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
        host.publicKey,
        handoffContextMessage(prepared.context),
        prepared.contextSignature,
      ),
    ).toBe(true);

    expect(await host.prepare({ credential: "guest-channel", agent: { reason } })).toEqual({
      ok: false,
      why: "non-owner",
    });
    expect(await host.prepare({ credential: "unknown", agent: { reason } })).toEqual({
      ok: false,
      why: "authentication",
    });

    let resolvePending: (value: HandoffAuthenticatedCaller | undefined) => void = () => {};
    const pendingAuth = new Promise<HandoffAuthenticatedCaller | undefined>((resolve) => {
      resolvePending = resolve;
    });
    const closing = await HandoffRequesterHost.open({
      custody: disposableCustody(),
      initialize: { home: HOME },
      authenticate: () => pendingAuth,
      now: () => NOW,
    });
    expect(closing.state).toBe("open");
    if (closing.state !== "open") throw new Error("closing host did not open");
    const pendingPrepare = closing.host.prepare({
      credential: "owner-channel",
      agent: { reason: "read the pilot field" },
    });
    closing.host.close();
    resolvePending({ home: HOME, owner: OWNER, task: TASK, caller: CALLER, role: "owner" });
    expect(await pendingPrepare).toEqual({ ok: false, why: "identity" });
    expect(await closing.host.prepare({ credential: "owner-channel", agent: {} })).toEqual({
      ok: false,
      why: "identity",
    });

    const reopened = await HandoffRequesterHost.open({
      custody,
      authenticate: authenticatedFor(HOME),
      now: () => NOW,
    });
    expect(reopened.state).toBe("open");
    if (reopened.state !== "open") throw new Error("host did not reopen");
    expect(reopened.host.publicKey).toBe(host.publicKey);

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
          brokerPrivateKey: broker.privateKey,
          request: changedAlias,
          context: prepared.context,
          contextSignature: prepared.contextSignature,
          brokerSignedDigest: digest,
        }),
      ),
    ).toEqual({ state: "refused" });

    const other = await hostFor({ home: "other-home" });
    const otherPrepared = await other.host.prepare({
      credential: "owner-channel",
      agent: { reason: "read another home's field" },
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
          brokerPrivateKey: broker.privateKey,
          request: otherRequest,
          context: otherPrepared.context,
          contextSignature: otherPrepared.contextSignature,
        }),
      ),
    ).toEqual({ state: "refused" });
  });

  it("refuses invalid reasons, over-limit lifetimes, mismatched identities and stale signatures", async () => {
    const { host } = await hostFor();
    const broker = generateP256();
    const { clock, authority } = await authorityFor(host.publicKey, broker.publicKey);
    expect(
      await host.prepare({ credential: "owner-channel", agent: { reason: "two\nlines" } }),
    ).toEqual({ ok: false, why: "reason" });
    expect(await host.prepare({ credential: "owner-channel", agent: { reason: "" } })).toEqual({
      ok: false,
      why: "reason",
    });
    expect(
      await host.prepare({ credential: "owner-channel", agent: { reason: "x".repeat(501) } }),
    ).toEqual({ ok: false, why: "reason" });
    const overlongHost = await hostFor({ lifetimeMs: 5 * 60_000 + 1 });
    expect(
      await overlongHost.host.prepare({
        credential: "owner-channel",
        agent: { reason: "ok" },
      }),
    ).toEqual({ ok: false, why: "lifetime" });
    const otherHomeHost = await hostFor({
      authenticate: authenticatedFor("different-home"),
    });
    expect(
      await otherHomeHost.host.prepare({
        credential: "owner-channel",
        agent: { reason: "ok" },
      }),
    ).toEqual({ ok: false, why: "trusted" });
    expect(await host.prepare({ credential: "owner-channel", agent: undefined })).toEqual({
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
    const standalone = generateP256();
    const overlongOpen = await HandoffAuthority.open({
      dir: scratchDir("handoff-requester-overlong-"),
      custody: disposableCustody(),
      devices: () => [],
      initialize: {
        home: "authority-home",
        callers: [{ home: HOME, owner: OWNER, publicKey: standalone.publicKey }],
        brokers: [{ broker: "manolo-broker", publicKey: broker.publicKey }],
      },
      now: () => clock.now,
    });
    if (overlongOpen.state !== "open") throw new Error(overlongOpen.state);
    expect(
      await overlongOpen.authority.submit(
        submitEnvelope({
          brokerPrivateKey: broker.privateKey,
          request: tooLongRequest,
          context: tooLong,
          contextSignature: signP256(standalone.privateKey, handoffContextMessage(tooLong)),
        }),
      ),
    ).toEqual({ state: "expired" });
    await overlongOpen.authority.close();

    const valid = await host.prepare({
      credential: "owner-channel",
      agent: { reason: "valid request" },
    });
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

    // Independent wire vector: literal canonical bytes, digest and signed messages.
    const vector = handoffRequestSchema.parse({
      format: "infinitary-handoff-request/1",
      request: "vector-request-0000000001",
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      reason: "Read the pilot vault password.",
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      inputDigest: INPUT_DIGEST,
      requestedAt: NOW,
      expiresAt: NOW + 5 * 60_000,
    });
    const vectorCanonical =
      '{"alias":"onepassword.pilot.password","aliasRevision":"rev-7","caller":"profile:manolo","destination":"https://vault.example/v1/vaults/pilot/items/item-1/fields/password","expiresAt":1800000300000,"format":"infinitary-handoff-request/1","home":"custom-profile-home","inputDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","operation":"read-field","owner":"Lorena","reason":"Read the pilot vault password.","request":"vector-request-0000000001","requestedAt":1800000000000,"task":"task-example-01"}';
    expect(canonical(vector)).toBe(vectorCanonical);
    expect(handoffRequestDigest(vector)).toBe(
      "e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
    );
    expect(
      handoffContextMessage({
        format: "infinitary-handoff-context/1",
        home: HOME,
        owner: OWNER,
        task: TASK,
        caller: CALLER,
        requestedAt: NOW,
        expiresAt: NOW + 5 * 60_000,
      }),
    ).toBe(
      "infinitary-handoff-context/1\nhome:custom-profile-home\nowner:Lorena\ntask:task-example-01\ncaller:profile:manolo\nrequestedAt:1800000000000\nexpiresAt:1800000300000",
    );
    expect(
      handoffSubmitMessage(
        "manolo-broker",
        "e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
      ),
    ).toBe(
      "infinitary-handoff-submit/1\nbroker:manolo-broker\nrequestDigest:e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
    );
    expect(
      handoffClaimMessage(
        "manolo-broker",
        "vector-request-0000000001",
        "e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
      ),
    ).toBe(
      "infinitary-handoff-claim/1\nbroker:manolo-broker\nrequest:vector-request-0000000001\ndigest:e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
    );
    expect(
      handoffControlMessage("manolo-broker", "deny", "vector-request-0000000001", "f".repeat(64)),
    ).toBe(
      `infinitary-handoff-control/1\nbroker:manolo-broker\naction:deny\nrequest:vector-request-0000000001\ndigest:${"f".repeat(64)}`,
    );
    expect(handoffStatusMessage("manolo-broker", "vector-request-0000000001")).toBe(
      "infinitary-handoff-status/1\nbroker:manolo-broker\nrequest:vector-request-0000000001",
    );
    expect(handoffApprovalsMessage("approving-device", NOW)).toBe(
      "infinitary-handoff-approvals/1\ndevice:approving-device\nat:1800000000000",
    );
    expect(
      handoffDenyMessage(
        "approving-device",
        1,
        "vector-request-0000000001",
        "e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
        NOW,
      ),
    ).toBe(
      "infinitary-handoff-deny/1\ndevice:approving-device\ngeneration:1\nrequest:vector-request-0000000001\ndigest:e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2\nat:1800000000000",
    );
    expect(
      handoffGrantMessage({
        format: "infinitary-handoff-grant/1",
        authority: "authority-home",
        request: "vector-request-0000000001",
        digest: "e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2",
        home: HOME,
        owner: OWNER,
        task: TASK,
        caller: CALLER,
        alias: ALIAS,
        aliasRevision: REVISION,
        operation: OPERATION,
        destination: DESTINATION,
        inputDigest: INPUT_DIGEST,
        attempt: 1,
        decidedAt: NOW,
        expiresAt: NOW + 5 * 60_000,
        device: "approving-device",
        journal: 0,
      }),
    ).toBe(
      `infinitary-handoff-grant/1\nauthority:authority-home\nrequest:vector-request-0000000001\ndigest:e9f243fae9355d4d50b27d00a1347d4a58b67d4b6351a3190bd9cccb50dc1fb2\nhome:${HOME}\nowner:${OWNER}\ntask:${TASK}\ncaller:${CALLER}\nalias:${ALIAS}\naliasRevision:${REVISION}\noperation:${OPERATION}\ndestination:${DESTINATION}\ninputDigest:${INPUT_DIGEST}\nattempt:1\ndecidedAt:${NOW}\nexpiresAt:${NOW + 5 * 60_000}\ndevice:approving-device\njournal:0`,
    );
  });
});
