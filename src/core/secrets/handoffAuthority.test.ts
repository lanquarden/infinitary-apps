import {
  createHash,
  constants as cryptoConstants,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign as signing,
} from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type HandoffRequest,
  handoffApprovalsMessage,
  handoffClaimMessage,
  handoffContextMessage,
  handoffControlMessage,
  handoffRequestSchema,
  handoffStatusMessage,
  handoffSubmitMessage,
} from "@shared/handoff";
import { describe, expect, it } from "vitest";
import {
  type DisposableCustody,
  disposableCustody,
} from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { decisionMessage } from "./approvals";
import type { ApprovalDevice } from "./authority";
import {
  HandoffAuthority,
  type HandoffClaimEnvelope,
  type HandoffControlEnvelope,
  type HandoffStatusQuery,
  type HandoffSubmitEnvelope,
  verifyHandoffGrant,
} from "./handoffAuthority";
import { generateP256, signP256 } from "./handoffCrypto";
import { buildHandoffRequest, prepareHandoffContext } from "./handoffRequester";
import { handoffRequestDigest } from "./handoffStore";

/**
 * Intent: the protected approval handoff authority keeps authority, device
 * confirmation, trust roots and the decision journal outside the agent's
 * request and shows an enrolled device the exact use before any one-attempt
 * grant exists (docs/secrets.md, "Protected approval handoff"; HOO-37).
 */

const HOME = "custom-profile-home";
const OWNER = "Lorena";
const TASK = "19fe9378";
const CALLER = "profile:manolo";
const BROKER = "manolo-broker";
const AUTHORITY_HOME = "authority-home";
const ALIAS = "onepassword.pilot.password";
const REVISION = "rev-7";
const OPERATION = "read-field";
const DESTINATION = "https://vault.example/v1/vaults/pilot/items/item-1/fields/password";
const INPUT_DIGEST = createHash("sha256").update("allowlisted checked inputs").digest("hex");
const NOW = 1_800_000_000_000;
const LIFETIME = 5 * 60_000;

type TestDevice = ApprovalDevice & { sign(message: string): string };

function p256Device(device: string, generation = 1): TestDevice {
  const pair = generateP256();
  return {
    device,
    label: "P-256 approving device",
    generation,
    publicKey: pair.publicKey,
    sign: (message) => signP256(pair.privateKey, message),
  };
}

function rsaDevice(device: string, generation = 1): TestDevice {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 65537 });
  const privateKey: KeyObject = pair.privateKey;
  return {
    device,
    label: "Windows Hello approving device",
    generation,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    sign: (message) =>
      signing("sha256", Buffer.from(message), {
        key: privateKey,
        padding: cryptoConstants.RSA_PKCS1_PADDING,
      }).toString("base64"),
  };
}

function publicDevice(device: TestDevice): ApprovalDevice {
  const { device: id, label, generation, publicKey } = device;
  return { device: id, label, generation, publicKey };
}

type World = Awaited<ReturnType<typeof makeWorld>>;

async function makeWorld(options: { devices?: TestDevice[]; custody?: DisposableCustody } = {}) {
  const clock = { now: NOW };
  const dir = scratchDir("handoff-authority-");
  const custody = options.custody ?? disposableCustody();
  const caller = generateP256();
  const broker = generateP256();
  const p256 = p256Device("device-p256-01");
  const rsa = rsaDevice("device-rsa-01");
  const devices = options.devices ?? [p256, rsa];
  const init = {
    home: AUTHORITY_HOME,
    devices: devices.map(publicDevice),
    callers: [
      { home: HOME, owner: OWNER, publicKey: caller.publicKey, label: "Manolo custom home" },
    ],
    brokers: [{ broker: BROKER, publicKey: broker.publicKey, label: "Manolo broker" }],
  };
  const opening = await HandoffAuthority.open({
    dir,
    custody,
    initialize: init,
    now: () => clock.now,
  });
  if (opening.state !== "open") throw new Error(`authority did not open: ${opening.state}`);
  return {
    clock,
    dir,
    custody,
    caller,
    broker,
    devices,
    p256,
    rsa,
    init,
    authority: opening.authority,
  };
}

function openWorld(world: World, overrides: { dir?: string; custody?: DisposableCustody } = {}) {
  return HandoffAuthority.open({
    dir: overrides.dir ?? world.dir,
    custody: overrides.custody ?? world.custody,
    now: () => world.clock.now,
  });
}

function trustedContext(
  world: World,
  options: { at?: number; lifetimeMs?: number; reason?: string } = {},
) {
  const prepared = prepareHandoffContext({
    identity: { home: HOME, privateKey: world.caller.privateKey },
    trusted: { home: HOME, owner: OWNER, task: TASK, caller: CALLER },
    agent: {
      reason: options.reason ?? "Read the pilot vault password for the crew's request.",
      owner: "agent-supplied-owner",
      task: "agent-supplied-task",
      caller: "agent-supplied-caller",
    },
    requestedAt: options.at ?? world.clock.now,
    ...(options.lifetimeMs !== undefined ? { lifetimeMs: options.lifetimeMs } : {}),
  });
  if (!prepared.ok) throw new Error(`context was not prepared: ${prepared.why}`);
  return prepared;
}

function validRequest(
  world: World,
  options: {
    request?: string;
    at?: number;
    lifetimeMs?: number;
    reason?: string;
    alias?: string;
    aliasRevision?: string;
    operation?: string;
    destination?: string;
    inputDigest?: string;
  } = {},
) {
  const ready = trustedContext(world, options);
  const request = buildHandoffRequest({
    context: ready.context,
    request: options.request ?? randomUUID(),
    reason: ready.reason,
    alias: options.alias ?? ALIAS,
    aliasRevision: options.aliasRevision ?? REVISION,
    operation: options.operation ?? OPERATION,
    destination: options.destination ?? DESTINATION,
    inputDigest: options.inputDigest ?? INPUT_DIGEST,
  });
  if (!request) throw new Error("test request was invalid");
  return { request, context: ready.context, contextSignature: ready.contextSignature };
}

function submitEnvelope(
  world: World,
  built: {
    request: HandoffRequest;
    context: ReturnType<typeof trustedContext>["context"];
    contextSignature: string;
  },
  signedDigest = handoffRequestDigest(built.request),
): HandoffSubmitEnvelope {
  return {
    broker: BROKER,
    brokerSignature: signP256(world.broker.privateKey, handoffSubmitMessage(BROKER, signedDigest)),
    request: built.request,
    context: built.context,
    contextSignature: built.contextSignature,
  };
}

async function submit(world: World, options: Parameters<typeof validRequest>[1] = {}) {
  const built = validRequest(world, options);
  const digest = handoffRequestDigest(built.request);
  const answer = await world.authority.submit(submitEnvelope(world, built));
  return { ...built, digest, answer };
}

function query(device: TestDevice, at: number) {
  return {
    device: device.device,
    at,
    signature: device.sign(handoffApprovalsMessage(device.device, at)),
  };
}

async function viewsFor(world: World, device: TestDevice) {
  const answer = await world.authority.approvals(query(device, world.clock.now));
  if (answer.state !== "views") throw new Error(`views refused: ${answer.state}`);
  return answer.views;
}

function decisionFor(
  world: World,
  device: TestDevice,
  view: { request: string; digest: string; nonce: string; expiresAt: number } | undefined,
  fields: { home?: string; generation?: number; expires?: number; digest?: string } = {},
) {
  if (!view) throw new Error("approval view missing");
  const signed = {
    home: fields.home ?? world.authority.home,
    device: device.device,
    generation: fields.generation ?? device.generation,
    request: view.request,
    digest: fields.digest ?? view.digest,
    nonce: view.nonce,
    expires: fields.expires ?? view.expiresAt,
  };
  return {
    kind: "remote" as const,
    device: device.device,
    generation: fields.generation ?? device.generation,
    nonce: view.nonce,
    signature: device.sign(decisionMessage(signed)),
  };
}

function claimEnvelope(world: World, request: string, digest: string): HandoffClaimEnvelope {
  return {
    broker: BROKER,
    request,
    digest,
    signature: signP256(world.broker.privateKey, handoffClaimMessage(BROKER, request, digest)),
  };
}

function controlEnvelope(
  world: World,
  action: "deny" | "cancel",
  request: string,
  digest: string,
): HandoffControlEnvelope {
  return {
    broker: BROKER,
    action,
    request,
    digest,
    signature: signP256(
      world.broker.privateKey,
      handoffControlMessage(BROKER, action, request, digest),
    ),
  };
}

function statusQuery(world: World, request: string): HandoffStatusQuery {
  return {
    broker: BROKER,
    request,
    signature: signP256(world.broker.privateKey, handoffStatusMessage(BROKER, request)),
  };
}

function handoffRequestSchemaFor(request: HandoffRequest): HandoffRequest {
  const parsed = handoffRequestSchema.safeParse(request);
  if (!parsed.success) throw new Error("test altered request became invalid");
  return parsed.data;
}

function journalPathFor(world: World): string {
  return join(world.dir, "handoff-journal.jsonl");
}

async function journalText(dir: string): Promise<string> {
  return readFile(join(dir, "handoff-journal.jsonl"), "utf8");
}

describe("protected approval handoff authority", () => {
  it("shows an enrolled device the exact host-authenticated use and only its approval creates one grant", async () => {
    const world = await makeWorld();
    const submitted = await submit(world, {
      reason: '<script>alert("x")</script> read pilot password',
    });
    expect(submitted.answer).toEqual({
      state: "waiting",
      request: submitted.request.request,
      digest: submitted.digest,
      expiresAt: NOW + LIFETIME,
    });

    const stranger = p256Device("unenrolled-device");
    expect(await world.authority.approvals(query(stranger, world.clock.now))).toEqual({
      state: "refused",
    });
    const forgedViewQuery = query(world.p256, world.clock.now);
    expect(
      await world.authority.approvals({
        ...forgedViewQuery,
        signature: stranger.sign("another query"),
      }),
    ).toEqual({ state: "refused" });

    const [view] = await viewsFor(world, world.p256);
    expect(view).toBeDefined();
    expect(view).toMatchObject({
      authority: AUTHORITY_HOME,
      request: submitted.request.request,
      digest: submitted.digest,
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      reason: '<script>alert("x")</script> read pilot password',
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      requestedAt: NOW,
      expiresAt: NOW + LIFETIME,
    });
    expect(view?.nonce.length).toBeGreaterThan(20);

    const wrongDigest = decisionFor(world, world.p256, view, {
      digest: createHash("sha256").update("other request").digest("hex"),
    });
    expect(await world.authority.approve(view?.request ?? "", wrongDigest)).toEqual({
      state: "refused",
      why: "decision",
    });
    expect(
      await world.authority.claim(claimEnvelope(world, view?.request ?? "", view?.digest ?? "")),
    ).toEqual({
      state: "waiting",
    });

    const allowed = await world.authority.approve(
      view?.request ?? "",
      decisionFor(world, world.p256, view),
    );
    expect(allowed).toMatchObject({
      state: "approved",
      request: view?.request,
      digest: view?.digest,
    });
    if (allowed.state !== "approved") throw new Error("expected approval");
    expect(allowed.journal).toBe(1);

    const claimed = await world.authority.claim(
      claimEnvelope(world, view?.request ?? "", view?.digest ?? ""),
    );
    expect(claimed.state).toBe("grant");
    if (claimed.state !== "grant") throw new Error("expected grant");
    expect(verifyHandoffGrant(world.authority.authorityPublicKey, claimed.grant)).toBe(true);
    expect(claimed.grant).toMatchObject({
      format: "infinitary-handoff-grant/1",
      authority: AUTHORITY_HOME,
      request: submitted.request.request,
      digest: submitted.digest,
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
      expiresAt: NOW + LIFETIME,
      device: world.p256.device,
      journal: 1,
    });
    expect(JSON.stringify(claimed.grant)).not.toContain("script");
  });
  it("binds alias revision, operation, destination, digest and a five-minute deadline, refusing changed, stale or duplicate requests", async () => {
    const world = await makeWorld();
    const built = validRequest(world);
    const digest = handoffRequestDigest(built.request);
    expect(await world.authority.submit(submitEnvelope(world, built))).toMatchObject({
      state: "waiting",
      digest,
      expiresAt: NOW + LIFETIME,
    });
    const [view] = await viewsFor(world, world.p256);
    expect(view?.expiresAt).toBe(NOW + LIFETIME);
    expect(view?.requestedAt).toBe(NOW);

    const altered = [
      { ...built.request, alias: "onepassword.other.password" },
      { ...built.request, aliasRevision: "rev-8" },
      { ...built.request, operation: "write-field" },
      { ...built.request, destination: "https://evil.example/field" },
      { ...built.request, inputDigest: "b".repeat(64) },
      { ...built.request, reason: "a different reason" },
    ];
    for (const changed of altered) {
      expect(
        await world.authority.submit(
          submitEnvelope(world, { ...built, request: handoffRequestSchemaFor(changed) }, digest),
        ),
      ).toEqual({ state: "refused" });
    }
    expect(await world.authority.submit(submitEnvelope(world, built))).toEqual({
      state: "replayed",
    });

    const overlong = validRequest(world, { lifetimeMs: LIFETIME });
    const overlongContext = {
      ...overlong.context,
      expiresAt: overlong.context.expiresAt + 1,
    };
    const overlongRequest = handoffRequestSchemaFor({
      ...overlong.request,
      expiresAt: overlong.request.expiresAt + 1,
    });
    expect(
      await world.authority.submit(
        submitEnvelope(world, {
          request: overlongRequest,
          context: overlongContext,
          contextSignature: signP256(
            world.caller.privateKey,
            handoffContextMessage(overlongContext),
          ),
        }),
      ),
    ).toEqual({ state: "expired" });

    const short = await submit(world, { lifetimeMs: 60_000 });
    expect(short.answer).toMatchObject({ state: "waiting", expiresAt: NOW + 60_000 });
    const shortView = (await viewsFor(world, world.p256)).find(
      (one) => one.request === short.request.request,
    );
    expect(shortView?.expiresAt).toBe(NOW + 60_000);
    world.clock.now = NOW + 60_000;
    expect(
      await world.authority.approve(
        short.request.request,
        decisionFor(
          world,
          world.p256,
          shortView ?? { request: "", digest: "", nonce: "", expiresAt: 0 },
        ),
      ),
    ).toEqual({ state: "refused", why: "expired" });
    expect(
      await world.authority.claim(claimEnvelope(world, short.request.request, short.digest)),
    ).toEqual({
      state: "expired",
    });
    expect(await world.authority.status(statusQuery(world, short.request.request))).toEqual({
      state: "expired",
    });

    const waitingToCancel = await submit(world, { request: randomUUID() });
    expect(
      await world.authority.control(
        controlEnvelope(world, "cancel", waitingToCancel.request.request, waitingToCancel.digest),
      ),
    ).toEqual({ state: "cancelled", request: waitingToCancel.request.request });
    expect(
      await world.authority.claim(
        claimEnvelope(world, waitingToCancel.request.request, waitingToCancel.digest),
      ),
    ).toEqual({ state: "cancelled" });
  });

  it("journals commitment before delivery, gives one grant once, and refuses replayed decisions or cancellation after delivery", async () => {
    const world = await makeWorld();
    const submitted = await submit(world);
    const [view] = await viewsFor(world, world.p256);
    const approved = await world.authority.approve(
      submitted.request.request,
      decisionFor(world, world.p256, view),
    );
    expect(approved).toMatchObject({ state: "approved", journal: 1 });
    const beforeClaim = (await journalText(world.dir))
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { entry: { kind: string; grant?: unknown } });
    expect(beforeClaim.map((line) => line.entry.kind)).toEqual(["requested", "committed"]);
    expect(beforeClaim[1]?.entry.grant).toBeDefined();

    const claimed = await world.authority.claim(
      claimEnvelope(world, submitted.request.request, submitted.digest),
    );
    expect(claimed.state).toBe("grant");
    if (claimed.state !== "grant") throw new Error("expected grant");
    expect(claimed.grant.attempt).toBe(1);
    expect(verifyHandoffGrant(world.authority.authorityPublicKey, claimed.grant)).toBe(true);
    const afterClaim = (await journalText(world.dir))
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { entry: { kind: string } });
    expect(afterClaim.map((line) => line.entry.kind)).toEqual([
      "requested",
      "committed",
      "delivered",
    ]);

    expect(
      await world.authority.claim(
        claimEnvelope(world, submitted.request.request, submitted.digest),
      ),
    ).toEqual({ state: "delivered" });
    expect(await world.authority.status(statusQuery(world, submitted.request.request))).toEqual({
      state: "delivered",
    });
    expect(
      await world.authority.approve(
        submitted.request.request,
        decisionFor(world, world.p256, view),
      ),
    ).toEqual({ state: "refused", why: "not-waiting" });
    expect(
      await world.authority.control(
        controlEnvelope(world, "cancel", submitted.request.request, submitted.digest),
      ),
    ).toEqual({ state: "refused", why: "not-waiting" });

    const second = await submit(world);
    const [secondView] = (await viewsFor(world, world.p256)).filter(
      (one) => one.request === second.request.request,
    );
    expect(
      await world.authority.approve(
        second.request.request,
        decisionFor(world, world.p256, secondView),
      ),
    ).toMatchObject({ state: "approved" });
    expect(
      await world.authority.control(
        controlEnvelope(world, "cancel", second.request.request, second.digest),
      ),
    ).toEqual({ state: "cancelled", request: second.request.request });
    expect(
      await world.authority.claim(claimEnvelope(world, second.request.request, second.digest)),
    ).toEqual({ state: "cancelled" });
    expect(await world.authority.status(statusQuery(world, second.request.request))).toEqual({
      state: "cancelled",
    });

    const denied = await submit(world);
    const [deniedView] = (await viewsFor(world, world.p256)).filter(
      (one) => one.request === denied.request.request,
    );
    expect(
      await world.authority.control(
        controlEnvelope(world, "deny", denied.request.request, denied.digest),
      ),
    ).toEqual({ state: "denied", request: denied.request.request });
    expect(
      await world.authority.approve(
        denied.request.request,
        decisionFor(world, world.p256, deniedView),
      ),
    ).toEqual({ state: "refused", why: "not-waiting" });
    expect(
      await world.authority.claim(claimEnvelope(world, denied.request.request, denied.digest)),
    ).toEqual({ state: "denied" });

    const deniedAfterApproval = await submit(world);
    const [deniedAfterView] = (await viewsFor(world, world.p256)).filter(
      (one) => one.request === deniedAfterApproval.request.request,
    );
    expect(
      await world.authority.approve(
        deniedAfterApproval.request.request,
        decisionFor(world, world.p256, deniedAfterView),
      ),
    ).toMatchObject({ state: "approved" });
    expect(
      await world.authority.control(
        controlEnvelope(
          world,
          "deny",
          deniedAfterApproval.request.request,
          deniedAfterApproval.digest,
        ),
      ),
    ).toEqual({ state: "denied", request: deniedAfterApproval.request.request });
    expect(
      await world.authority.claim(
        claimEnvelope(world, deniedAfterApproval.request.request, deniedAfterApproval.digest),
      ),
    ).toEqual({ state: "denied" });
  });

  it("fails closed on locked custody, a lost root, changed records, a rolled-back journal and unknown keys", async () => {
    const locked = await makeWorld();
    locked.custody.state = "locked";
    expect(await openWorld(locked)).toEqual({ state: "locked" });
    locked.custody.state = "unavailable";
    expect(await openWorld(locked)).toEqual({ state: "unavailable" });

    const lost = await makeWorld();
    lost.custody.slots.delete("root");
    expect(await openWorld(lost)).toEqual({ state: "lost" });

    const changedRecord = await makeWorld();
    const recordPath = join(changedRecord.dir, "handoff-authority.json");
    const recordText = await readFile(recordPath, "utf8");
    await writeFile(recordPath, recordText.replace("Lorena", "Other"));
    expect(await openWorld(changedRecord)).toEqual({ state: "tampered" });

    const changedJournal = await makeWorld();
    await submit(changedJournal);
    const journalPath = join(changedJournal.dir, "handoff-journal.jsonl");
    const journal = await readFile(journalPath, "utf8");
    await writeFile(journalPath, journal.replace(ALIAS, "other.alias"));
    expect(await openWorld(changedJournal)).toEqual({ state: "tampered" });

    const rolledBack = await makeWorld();
    const submitted = await submit(rolledBack);
    const [view] = await viewsFor(rolledBack, rolledBack.p256);
    expect(
      await rolledBack.authority.approve(
        submitted.request.request,
        decisionFor(rolledBack, rolledBack.p256, view),
      ),
    ).toMatchObject({ state: "approved" });
    const committedOnly = await journalText(rolledBack.dir);
    const claimed = await rolledBack.authority.claim(
      claimEnvelope(rolledBack, submitted.request.request, submitted.digest),
    );
    expect(claimed.state).toBe("grant");
    await writeFile(journalPathFor(rolledBack), committedOnly);
    expect(await openWorld(rolledBack)).toEqual({ state: "tampered" });

    const restart = await makeWorld();
    const waiting = await submit(restart);
    const restarted = await openWorld(restart);
    expect(restarted.state).toBe("open");
    if (restarted.state !== "open") throw new Error("restart refused");
    expect(await restarted.authority.status(statusQuery(restart, waiting.request.request))).toEqual(
      {
        state: "invalidated",
      },
    );
    expect(
      await restarted.authority.claim(
        claimEnvelope(restart, waiting.request.request, waiting.digest),
      ),
    ).toEqual({ state: "invalidated" });
    expect(
      await restarted.authority.approve(
        waiting.request.request,
        decisionFor(restart, restart.p256, {
          request: waiting.request.request,
          digest: waiting.digest,
          nonce: "stale",
          expiresAt: NOW + LIFETIME,
        }),
      ),
    ).toEqual({ state: "refused", why: "not-waiting" });

    const unknownBroker = await makeWorld();
    const built = validRequest(unknownBroker);
    const strangerBroker = generateP256();
    expect(
      await unknownBroker.authority.submit({
        ...submitEnvelope(unknownBroker, built),
        brokerSignature: signP256(
          strangerBroker.privateKey,
          handoffSubmitMessage(BROKER, handoffRequestDigest(built.request)),
        ),
      }),
    ).toEqual({ state: "refused" });
    expect(
      await unknownBroker.authority.submit({
        ...submitEnvelope(unknownBroker, built),
        broker: "unknown-broker",
      }),
    ).toEqual({ state: "refused" });
  });

  it("accepts P-256 and Windows Hello RSA-2048 enrolled devices and refuses missing or cross-bound challenges", async () => {
    const world = await makeWorld();
    for (const device of [world.p256, world.rsa]) {
      const submitted = await submit(world, { request: randomUUID() });
      const view = (await viewsFor(world, device)).find(
        (one) => one.request === submitted.request.request,
      );
      expect(view).toBeDefined();
      const approved = await world.authority.approve(
        submitted.request.request,
        decisionFor(world, device, view),
      );
      expect(approved).toMatchObject({ state: "approved" });
      const claimed = await world.authority.claim(
        claimEnvelope(world, submitted.request.request, submitted.digest),
      );
      expect(claimed.state).toBe("grant");
      if (claimed.state !== "grant") throw new Error("expected grant");
      expect(claimed.grant.device).toBe(device.device);
      expect(verifyHandoffGrant(world.authority.authorityPublicKey, claimed.grant)).toBe(true);
    }

    const noChallenge = await submit(world, { request: randomUUID() });
    expect(
      await world.authority.approve(noChallenge.request.request, {
        kind: "remote",
        device: world.p256.device,
        generation: world.p256.generation,
        nonce: "no-challenge",
        signature: world.p256.sign("unsigned challenge"),
      }),
    ).toEqual({ state: "refused", why: "decision" });

    const wrongHome = await submit(world, { request: randomUUID() });
    const wrongHomeView = (await viewsFor(world, world.p256)).find(
      (one) => one.request === wrongHome.request.request,
    );
    expect(wrongHomeView).toBeDefined();
    if (!wrongHomeView) throw new Error("view missing");
    expect(
      await world.authority.approve(
        wrongHome.request.request,
        decisionFor(world, world.p256, wrongHomeView, { home: "another-authority" }),
      ),
    ).toEqual({ state: "refused", why: "decision" });
    expect(
      await world.authority.approve(
        wrongHome.request.request,
        decisionFor(world, world.p256, wrongHomeView, { generation: 2 }),
      ),
    ).toEqual({ state: "refused", why: "decision" });
    expect(
      await world.authority.approve(
        wrongHome.request.request,
        decisionFor(world, world.p256, wrongHomeView),
      ),
    ).toMatchObject({ state: "approved" });
    expect(
      await world.authority.approve(
        wrongHome.request.request,
        decisionFor(world, world.p256, wrongHomeView),
      ),
    ).toEqual({ state: "refused", why: "not-waiting" });

    const badKey = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const badDir = scratchDir("handoff-bad-key-");
    const badCustody = disposableCustody();
    const bad = await HandoffAuthority.open({
      dir: badDir,
      custody: badCustody,
      initialize: {
        home: AUTHORITY_HOME,
        devices: [
          {
            device: "bad-key",
            label: "Other curve",
            generation: 1,
            publicKey: badKey.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
          },
        ],
        callers: [{ home: HOME, owner: OWNER, publicKey: generateP256().publicKey }],
        brokers: [{ broker: BROKER, publicKey: generateP256().publicKey }],
      },
    });
    expect(bad).toEqual({ state: "tampered" });
  });

  it("refuses to grant when a journal append cannot move the custody head, and stays closed on reopen", async () => {
    const base = disposableCustody();
    let failHead = false;
    const custody: DisposableCustody = {
      ...base,
      async write(slot, bytes) {
        if (failHead && slot === "authority-head") return "unavailable";
        return base.write(slot, bytes);
      },
    };
    const world = await makeWorld({ custody });
    const submitted = await submit(world);
    const [view] = await viewsFor(world, world.p256);
    failHead = true;
    expect(
      await world.authority.approve(
        submitted.request.request,
        decisionFor(world, world.p256, view),
      ),
    ).toEqual({ state: "refused", why: "unavailable" });
    expect(
      await world.authority.claim(
        claimEnvelope(world, submitted.request.request, submitted.digest),
      ),
    ).toEqual({ state: "unavailable" });
    expect(await journalText(world.dir)).toContain('"kind":"committed"');
    failHead = false;
    expect(await openWorld(world)).toEqual({ state: "tampered" });
  });
});
