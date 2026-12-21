import {
  createHash,
  constants as cryptoConstants,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign as signing,
} from "node:crypto";
import { chmodSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type HandoffCallerContext,
  type HandoffRequest,
  handoffApprovalsMessage,
  handoffClaimMessage,
  handoffContextMessage,
  handoffControlMessage,
  handoffDenyMessage,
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
import { hostEnv } from "../hostEnv";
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
import {
  type HandoffConfirmationChoice,
  type HandoffConfirmationPrompt,
  HandoffDeviceFlow,
  handoffDevicesFromProtected,
} from "./handoffDeviceFlow";
import { buildHandoffRequest, HandoffRequesterHost } from "./handoffRequester";
import { handoffRequestDigest } from "./handoffStore";
import { ProtectedSecrets } from "./protected";

/**
 * Intent: the protected approval handoff authority keeps authority, device
 * confirmation, trust roots and the decision journal outside the agent's
 * request and shows an enrolled device the exact use before any one-attempt
 * grant exists (docs/secrets.md, "Protected approval handoff").
 */

const HOME = "custom-profile-home";
const OWNER = "Lorena";
const TASK = "task-example-01";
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

function authenticateFor() {
  return (credential: unknown) =>
    credential === "owner-channel"
      ? { home: HOME, owner: OWNER, task: TASK, caller: CALLER, role: "owner" as const }
      : credential === "guest-channel"
        ? { home: HOME, owner: OWNER, task: TASK, caller: CALLER, role: "non-owner" as const }
        : undefined;
}

async function makeWorld(
  options: {
    devices?: TestDevice[];
    deviceDirectory?: () => readonly ApprovalDevice[];
    custody?: DisposableCustody;
  } = {},
) {
  const clock = { now: NOW };
  const dir = scratchDir("handoff-authority-");
  const custody = options.custody ?? disposableCustody();
  const requesterCustody = disposableCustody();
  const openedHost = await HandoffRequesterHost.open({
    custody: requesterCustody,
    initialize: { home: HOME },
    authenticate: authenticateFor(),
    now: () => clock.now,
  });
  if (openedHost.state !== "open")
    throw new Error(`requester host did not open: ${openedHost.state}`);
  const host = openedHost.host;
  const broker = generateP256();
  const p256 = p256Device("device-p256-01");
  const rsa = rsaDevice("device-rsa-01");
  const devices = options.devices ?? [p256, rsa];
  const deviceList = devices.map(publicDevice);
  const init = {
    home: AUTHORITY_HOME,
    callers: [{ home: HOME, owner: OWNER, publicKey: host.publicKey, label: "Manolo custom home" }],
    brokers: [{ broker: BROKER, publicKey: broker.publicKey, label: "Manolo broker" }],
  };
  const opening = await HandoffAuthority.open({
    dir,
    custody,
    devices: options.deviceDirectory ?? (() => deviceList),
    initialize: init,
    now: () => clock.now,
  });
  if (opening.state !== "open") throw new Error(`authority did not open: ${opening.state}`);
  return {
    clock,
    dir,
    custody,
    requesterCustody,
    host,
    broker,
    devices,
    deviceList,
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
    devices: () => world.deviceList,
    now: () => world.clock.now,
  });
}

async function trustedContext(
  world: World,
  options: { at?: number; lifetimeMs?: number; reason?: string } = {},
) {
  let host = world.host;
  if (options.lifetimeMs !== undefined) {
    const opened = await HandoffRequesterHost.open({
      custody: world.requesterCustody,
      authenticate: authenticateFor(),
      now: () => world.clock.now,
      lifetimeMs: options.lifetimeMs,
    });
    if (opened.state !== "open") throw new Error(`host did not open: ${opened.state}`);
    host = opened.host;
  }
  const prepared = await host.prepare({
    credential: "owner-channel",
    agent: {
      reason: options.reason ?? "Read the pilot vault password for the crew's request.",
      owner: "agent-supplied-owner",
      task: "agent-supplied-task",
      caller: "agent-supplied-caller",
    },
  });
  if (!prepared.ok) throw new Error(`context was not prepared: ${prepared.why}`);
  if (options.at !== undefined && options.at !== world.clock.now) {
    // The host stamps its clock; tests use the world clock, so only same-clock requests are built here.
    throw new Error("test clock mismatch");
  }
  return prepared;
}

async function validRequest(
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
  const ready = await trustedContext(world, options);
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
    context: HandoffCallerContext;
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
  const built = await validRequest(world, options);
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
    const built = await validRequest(world);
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

    const overlong = await trustedContext(world, { lifetimeMs: LIFETIME });
    const overlongContext = {
      ...overlong.context,
      expiresAt: overlong.context.expiresAt + 1,
    };
    const overlongRequest = handoffRequestSchemaFor({
      ...built.request,
      request: randomUUID(),
      expiresAt: built.request.expiresAt + 1,
    });
    const overlongKey = generateP256();
    const overlongOpened = await HandoffAuthority.open({
      dir: scratchDir("handoff-overlong-"),
      custody: disposableCustody(),
      devices: () => [],
      initialize: {
        home: AUTHORITY_HOME,
        callers: [{ home: HOME, owner: OWNER, publicKey: overlongKey.publicKey }],
        brokers: [{ broker: BROKER, publicKey: world.broker.publicKey }],
      },
      now: () => world.clock.now,
    });
    if (overlongOpened.state !== "open") throw new Error(overlongOpened.state);
    expect(
      await overlongOpened.authority.submit(
        submitEnvelope(world, {
          request: overlongRequest,
          context: overlongContext,
          contextSignature: signP256(
            overlongKey.privateKey,
            handoffContextMessage(overlongContext),
          ),
        }),
      ),
    ).toEqual({ state: "expired" });
    await overlongOpened.authority.close();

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

    world.clock.now = NOW;
    const expiring = await submit(world, { request: randomUUID() });
    const expiringView = (await viewsFor(world, world.p256)).find(
      (one) => one.request === expiring.request.request,
    );
    expect(
      await world.authority.approve(
        expiring.request.request,
        decisionFor(world, world.p256, expiringView),
      ),
    ).toMatchObject({ state: "approved" });
    world.clock.now = NOW + LIFETIME + 1;
    expect(await world.authority.status(statusQuery(world, expiring.request.request))).toEqual({
      state: "expired",
    });
    expect(await journalText(world.dir)).toContain('"kind":"expired"');
    await world.authority.close();
    world.clock.now = NOW + LIFETIME + 100;
    const reopenedExpired = await openWorld(world);
    if (reopenedExpired.state !== "open") throw new Error(reopenedExpired.state);
    world.clock.now = NOW + 1000;
    expect(
      await reopenedExpired.authority.claim(
        claimEnvelope(world, expiring.request.request, expiring.digest),
      ),
    ).toEqual({ state: "expired" });

    let crossingWorld: World | undefined;
    let bump = false;
    const crossingBase = disposableCustody();
    const crossingCustody: DisposableCustody = {
      ...crossingBase,
      async write(slot, bytes) {
        const result = await crossingBase.write(slot, bytes);
        if (bump && slot === "authority-head" && crossingWorld) {
          bump = false;
          crossingWorld.clock.now = NOW + LIFETIME + 1;
        }
        return result;
      },
    };
    const crossing = await makeWorld({ custody: crossingCustody });
    crossingWorld = crossing;
    const crossingRequest = await submit(crossing, { request: randomUUID() });
    const crossingView = (await viewsFor(crossing, crossing.p256)).find(
      (one) => one.request === crossingRequest.request.request,
    );
    expect(
      await crossing.authority.approve(
        crossingRequest.request.request,
        decisionFor(crossing, crossing.p256, crossingView),
      ),
    ).toMatchObject({ state: "approved" });
    bump = true;
    expect(
      await crossing.authority.claim(
        claimEnvelope(crossing, crossingRequest.request.request, crossingRequest.digest),
      ),
    ).toEqual({ state: "expired" });
    expect(
      await crossing.authority.claim(
        claimEnvelope(crossing, crossingRequest.request.request, crossingRequest.digest),
      ),
    ).toEqual({ state: "delivered" });
    await reopenedExpired.authority.close();
    await crossing.authority.close();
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

    const [firstClaim, secondClaim] = await Promise.all([
      world.authority.claim(claimEnvelope(world, submitted.request.request, submitted.digest)),
      world.authority.claim(claimEnvelope(world, submitted.request.request, submitted.digest)),
    ]);
    const claimed = firstClaim.state === "grant" ? firstClaim : secondClaim;
    const otherClaim = claimed === firstClaim ? secondClaim : firstClaim;
    expect(claimed.state).toBe("grant");
    expect(otherClaim).toEqual({ state: "delivered" });
    if (claimed.state !== "grant") throw new Error("expected grant");
    expect(claimed.grant.attempt).toBe(1);
    expect(verifyHandoffGrant(world.authority.authorityPublicKey, claimed.grant)).toBe(true);
    expect(await openWorld(world)).toEqual({ state: "busy" });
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

    await world.authority.close();
    const reopened = await openWorld(world);
    if (reopened.state !== "open") throw new Error(reopened.state);
    expect(
      await reopened.authority.claim(
        claimEnvelope(world, submitted.request.request, submitted.digest),
      ),
    ).toEqual({ state: "delivered" });
    expect(await reopened.authority.status(statusQuery(world, submitted.request.request))).toEqual({
      state: "delivered",
    });
    await world.authority.close();
    expect(await openWorld(world)).toEqual({ state: "busy" });
    await reopened.authority.close();
  });

  it("fails closed on locked custody, a lost root, changed records, a rolled-back journal and unknown keys", async () => {
    const locked = await makeWorld();
    await locked.authority.close();
    locked.custody.state = "locked";
    expect(await openWorld(locked)).toEqual({ state: "locked" });
    locked.custody.state = "unavailable";
    expect(await openWorld(locked)).toEqual({ state: "unavailable" });

    const lost = await makeWorld();
    await lost.authority.close();
    lost.custody.slots.delete("root");
    expect(await openWorld(lost)).toEqual({ state: "lost" });

    const changedRecord = await makeWorld();
    await changedRecord.authority.close();
    const recordPath = join(changedRecord.dir, "handoff-authority.json");
    const recordText = await readFile(recordPath, "utf8");
    await writeFile(recordPath, recordText.replace("Lorena", "Other"));
    expect(await openWorld(changedRecord)).toEqual({ state: "tampered" });

    const changedJournal = await makeWorld();
    await submit(changedJournal);
    await changedJournal.authority.close();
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
    await rolledBack.authority.close();
    await writeFile(journalPathFor(rolledBack), committedOnly);
    expect(await openWorld(rolledBack)).toEqual({ state: "tampered" });

    const restart = await makeWorld();
    const waiting = await submit(restart);
    await restart.authority.close();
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
    const built = await validRequest(unknownBroker);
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

    const twoBrokers = await HandoffAuthority.open({
      dir: scratchDir("handoff-two-brokers-"),
      custody: disposableCustody(),
      devices: () => [],
      initialize: {
        home: AUTHORITY_HOME,
        callers: [{ home: HOME, owner: OWNER, publicKey: generateP256().publicKey }],
        brokers: [
          { broker: BROKER, publicKey: generateP256().publicKey },
          { broker: "second-broker", publicKey: generateP256().publicKey },
        ],
      },
    });
    expect(twoBrokers).toEqual({ state: "tampered" });

    for (const mutate of [
      (record: Record<string, unknown>) => ({ ...record, sealedAuthorityKey: null }),
      (record: Record<string, unknown>) => ({ ...record, callers: [null] }),
      (record: Record<string, unknown>) => ({ ...record, brokers: [null] }),
    ]) {
      const malformed = await makeWorld();
      await malformed.authority.close();
      const path = join(malformed.dir, "handoff-authority.json");
      const stored = JSON.parse(await readFile(path, "utf8")) as {
        record: Record<string, unknown>;
      };
      await writeFile(path, JSON.stringify({ ...stored, record: mutate(stored.record) }));
      expect(await openWorld(malformed)).toEqual({ state: "tampered" });
    }

    for (const loss of ["root", "authority-head", "journal", "record"] as const) {
      const damaged = await makeWorld();
      const damagedRequest = await submit(damaged, { request: randomUUID() });
      const damagedView = (await viewsFor(damaged, damaged.p256)).find(
        (one) => one.request === damagedRequest.request.request,
      );
      expect(
        await damaged.authority.approve(
          damagedRequest.request.request,
          decisionFor(damaged, damaged.p256, damagedView),
        ),
      ).toMatchObject({ state: "approved" });
      if (loss === "journal") await rm(join(damaged.dir, "handoff-journal.jsonl"));
      else if (loss === "record") await rm(join(damaged.dir, "handoff-authority.json"));
      else damaged.custody.slots.delete(loss);
      expect(
        await damaged.authority.claim(
          claimEnvelope(damaged, damagedRequest.request.request, damagedRequest.digest),
        ),
      ).toEqual({ state: loss === "root" ? "lost" : "tampered" });
      if (loss === "journal") {
        await expect(readFile(join(damaged.dir, "handoff-journal.jsonl"))).rejects.toThrow();
      } else {
        expect(await journalText(damaged.dir)).not.toContain('"kind":"delivered"');
        if (loss === "record") {
          await expect(readFile(join(damaged.dir, "handoff-authority.json"))).rejects.toThrow();
        }
      }
    }

    const sameLength = await makeWorld();
    const sameLengthRequest = await submit(sameLength, { request: randomUUID() });
    const sameLengthView = (await viewsFor(sameLength, sameLength.p256)).find(
      (one) => one.request === sameLengthRequest.request.request,
    );
    expect(
      await sameLength.authority.approve(
        sameLengthRequest.request.request,
        decisionFor(sameLength, sameLength.p256, sameLengthView),
      ),
    ).toMatchObject({ state: "approved" });
    const sameLengthPath = join(sameLength.dir, "handoff-journal.jsonl");
    const journalBefore = await readFile(sameLengthPath, "utf8");
    const journalDamaged = journalBefore.replace(
      "onepassword.pilot.password",
      "onepassword.other.password",
    );
    expect(journalDamaged.length).toBe(journalBefore.length);
    await writeFile(sameLengthPath, journalDamaged);
    expect(
      await sameLength.authority.claim(
        claimEnvelope(sameLength, sameLengthRequest.request.request, sameLengthRequest.digest),
      ),
    ).toEqual({ state: "tampered" });
    expect(await readFile(sameLengthPath, "utf8")).toBe(journalDamaged);
    expect(await readFile(sameLengthPath, "utf8")).not.toContain('"kind":"delivered"');

    const recordDamaged = await makeWorld();
    const recordDamagedRequest = await submit(recordDamaged, { request: randomUUID() });
    const recordDamagedView = (await viewsFor(recordDamaged, recordDamaged.p256)).find(
      (one) => one.request === recordDamagedRequest.request.request,
    );
    expect(
      await recordDamaged.authority.approve(
        recordDamagedRequest.request.request,
        decisionFor(recordDamaged, recordDamaged.p256, recordDamagedView),
      ),
    ).toMatchObject({ state: "approved" });
    const recordPathDamaged = join(recordDamaged.dir, "handoff-authority.json");
    const recordBefore = await readFile(recordPathDamaged, "utf8");
    const recordAfter = recordBefore.replace("Lorena", "Other!");
    expect(recordAfter.length).toBe(recordBefore.length);
    await writeFile(recordPathDamaged, recordAfter);
    expect(
      await recordDamaged.authority.claim(
        claimEnvelope(
          recordDamaged,
          recordDamagedRequest.request.request,
          recordDamagedRequest.digest,
        ),
      ),
    ).toEqual({ state: "tampered" });
    expect(await journalText(recordDamaged.dir)).not.toContain('"kind":"delivered"');

    const blockedDir = scratchDir("handoff-lock-error-");
    await mkdir(blockedDir, { recursive: true });
    chmodSync(blockedDir, 0o500);
    try {
      expect(
        await HandoffAuthority.open({
          dir: blockedDir,
          custody: disposableCustody(),
          devices: () => [],
        }),
      ).toEqual({ state: "unavailable" });
    } finally {
      chmodSync(blockedDir, 0o700);
    }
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
    const badDevice: ApprovalDevice = {
      device: "bad-key",
      label: "Other curve",
      generation: 1,
      publicKey: badKey.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
    const badDir = scratchDir("handoff-bad-key-");
    const bad = await HandoffAuthority.open({
      dir: badDir,
      custody: disposableCustody(),
      devices: () => [badDevice],
      initialize: {
        home: AUTHORITY_HOME,
        callers: [{ home: HOME, owner: OWNER, publicKey: generateP256().publicKey }],
        brokers: [{ broker: BROKER, publicKey: generateP256().publicKey }],
      },
    });
    expect(bad.state).toBe("open");
    if (bad.state !== "open") throw new Error("bad-key authority did not open");
    const badSigner = p256Device("bad-key");
    expect(await bad.authority.approvals(query(badSigner, NOW))).toEqual({ state: "refused" });
    await bad.authority.close();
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
    await world.authority.close();
    expect(await openWorld(world)).toEqual({ state: "tampered" });
  });

  it("connects current device enrollment, exact-use confirmation, denial and removal to the protected device flow", async () => {
    const protectedOwner = await ProtectedSecrets.open({
      dir: scratchDir("handoff-protected-"),
      custody: disposableCustody(),
      authentication: { available: async () => true, confirm: async () => true },
      environment: () => hostEnv({}),
      initialize: true,
    });
    expect(protectedOwner.availability).toBe("available");
    const deviceKeys = generateP256();
    const device: ApprovalDevice = {
      device: "protected-device-01",
      label: "Phone",
      generation: 1,
      publicKey: deviceKeys.publicKey,
      paired: "paired-phone",
    };
    const world = await makeWorld({ deviceDirectory: handoffDevicesFromProtected(protectedOwner) });
    let signQueryCalls = 0;
    let signDecisionCalls = 0;
    const signerFor = (generation: number) => ({
      device: device.device,
      generation,
      signQuery: (message: string) => {
        signQueryCalls += 1;
        return signP256(deviceKeys.privateKey, message);
      },
      signDecision: (message: string) => {
        signDecisionCalls += 1;
        return signP256(deviceKeys.privateKey, message);
      },
    });
    let nextChoice: HandoffConfirmationChoice = "allow";
    const prompts: HandoffConfirmationPrompt[] = [];
    const confirmation = {
      present: (prompt: HandoffConfirmationPrompt) => {
        prompts.push(prompt);
        return nextChoice;
      },
    };
    const flow = new HandoffDeviceFlow({
      channel: world.authority,
      device: signerFor(1),
      confirmation,
      now: () => world.clock.now,
    });
    const beforeEnrollment = await submit(world, { request: randomUUID() });
    expect(await flow.pending()).toEqual({ state: "refused" });
    expect(signQueryCalls).toBe(1);
    expect(signDecisionCalls).toBe(0);

    const proposal = protectedOwner.proposeAuthority({ rules: [], devices: [device] });
    if (!proposal) throw new Error("no enrollment proposal");
    const proof = await protectedOwner.confirmAuthority(
      proposal.digest,
      Date.now() + 300_000,
      "Enroll device",
    );
    expect(proof).toBeDefined();
    expect(await protectedOwner.saveAuthority(proposal.authority, proof)).toBe("stored");

    const pending = await flow.pending();
    expect(pending.state).toBe("views");
    if (pending.state !== "views") throw new Error("no views");
    const view = pending.views.find((one) => one.request === beforeEnrollment.request.request);
    expect(view).toBeDefined();
    if (!view) throw new Error("view missing");
    expect(signDecisionCalls).toBe(0);
    nextChoice = "allow";
    expect(await flow.confirm(view)).toMatchObject({ state: "approved" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toEqual({
      authority: AUTHORITY_HOME,
      request: view.request,
      digest: view.digest,
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      reason: "Read the pilot vault password for the crew's request.",
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      requestedAt: NOW,
      expiresAt: NOW + LIFETIME,
    });
    expect(prompts[0] && "nonce" in prompts[0]).toBe(false);
    expect(signDecisionCalls).toBe(1);
    expect(await flow.confirm(view)).toEqual({ state: "refused", why: "not-waiting" });
    expect(
      await world.authority.claim(
        claimEnvelope(world, beforeEnrollment.request.request, beforeEnrollment.digest),
      ),
    ).toMatchObject({ state: "grant" });

    const bindingAllow = await submit(world, { request: randomUUID() });
    const bindingDecoy = await submit(world, { request: randomUUID() });
    const bindingViews = await flow.pending();
    if (bindingViews.state !== "views") throw new Error("no binding views");
    const bindingTargetView = bindingViews.views.find(
      (one) => one.request === bindingAllow.request.request,
    );
    const bindingDecoyView = bindingViews.views.find(
      (one) => one.request === bindingDecoy.request.request,
    );
    if (!bindingTargetView || !bindingDecoyView) throw new Error("binding view missing");
    let shownPrompt: (prompt: HandoffConfirmationPrompt) => void = () => {};
    let choosePrompt: (choice: HandoffConfirmationChoice) => void = () => {};
    const bindingFlow = new HandoffDeviceFlow({
      channel: world.authority,
      device: signerFor(1),
      confirmation: {
        present: (prompt) => {
          shownPrompt(prompt);
          return new Promise<HandoffConfirmationChoice>((resolve) => {
            choosePrompt = resolve;
          });
        },
      },
      now: () => world.clock.now,
    });
    const tamperedAllowView = {
      ...bindingTargetView,
      reason: "A different displayed reason",
      alias: "onepassword.other.password",
      aliasRevision: "rev-9",
      operation: "write-field",
      destination: "https://vault.example/v1/other",
    };
    const allowPrompt = new Promise<HandoffConfirmationPrompt>((resolve) => {
      shownPrompt = resolve;
    });
    const decisionsBeforeBinding = signDecisionCalls;
    const allowPending = bindingFlow.confirm(tamperedAllowView);
    const allowShown = await allowPrompt;
    expect(allowShown).toEqual({
      authority: AUTHORITY_HOME,
      request: bindingAllow.request.request,
      digest: bindingAllow.digest,
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      reason: "Read the pilot vault password for the crew's request.",
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      requestedAt: NOW,
      expiresAt: NOW + LIFETIME,
    });
    Object.assign(tamperedAllowView, bindingDecoyView, {
      reason: "Selection changed while the prompt was open",
    });
    choosePrompt("allow");
    expect(await allowPending).toMatchObject({
      state: "approved",
      request: bindingAllow.request.request,
      digest: bindingAllow.digest,
    });
    expect(signDecisionCalls).toBe(decisionsBeforeBinding + 1);
    const allowedGrant = await world.authority.claim(
      claimEnvelope(world, bindingAllow.request.request, bindingAllow.digest),
    );
    expect(allowedGrant.state).toBe("grant");
    if (allowedGrant.state !== "grant") throw new Error("expected binding grant");
    expect(allowedGrant.grant.request).toBe(bindingAllow.request.request);
    expect(allowedGrant.grant.digest).toBe(bindingAllow.digest);
    expect(
      await world.authority.claim(
        claimEnvelope(world, bindingDecoy.request.request, bindingDecoy.digest),
      ),
    ).toEqual({ state: "waiting" });

    const bindingDenyDecoy = await submit(world, { request: randomUUID() });
    const denyBindingViews = await flow.pending();
    if (denyBindingViews.state !== "views") throw new Error("no deny binding views");
    const denyTargetView = denyBindingViews.views.find(
      (one) => one.request === bindingDecoy.request.request,
    );
    const denyDecoyView = denyBindingViews.views.find(
      (one) => one.request === bindingDenyDecoy.request.request,
    );
    if (!denyTargetView || !denyDecoyView) throw new Error("deny binding view missing");
    const tamperedDenyView = {
      ...denyTargetView,
      reason: "A different displayed denial",
      alias: "onepassword.other.password",
    };
    const denyPrompt = new Promise<HandoffConfirmationPrompt>((resolve) => {
      shownPrompt = resolve;
    });
    const denyPending = bindingFlow.confirm(tamperedDenyView);
    const denyShown = await denyPrompt;
    expect(denyShown).toEqual({
      authority: AUTHORITY_HOME,
      request: bindingDecoy.request.request,
      digest: bindingDecoy.digest,
      home: HOME,
      owner: OWNER,
      task: TASK,
      caller: CALLER,
      reason: "Read the pilot vault password for the crew's request.",
      alias: ALIAS,
      aliasRevision: REVISION,
      operation: OPERATION,
      destination: DESTINATION,
      requestedAt: NOW,
      expiresAt: NOW + LIFETIME,
    });
    Object.assign(tamperedDenyView, denyDecoyView, {
      reason: "Changed selection during denial prompt",
    });
    choosePrompt("deny");
    expect(await denyPending).toEqual({
      state: "denied",
      request: bindingDecoy.request.request,
    });
    expect(signDecisionCalls).toBe(decisionsBeforeBinding + 2);
    expect(
      await world.authority.claim(
        claimEnvelope(world, bindingDecoy.request.request, bindingDecoy.digest),
      ),
    ).toEqual({ state: "denied" });
    expect(
      await world.authority.claim(
        claimEnvelope(world, bindingDenyDecoy.request.request, bindingDenyDecoy.digest),
      ),
    ).toEqual({ state: "waiting" });

    const toDecide = await submit(world, { request: randomUUID() });
    const decidePending = await flow.pending();
    if (decidePending.state !== "views") throw new Error("no views");
    const decideView = decidePending.views.find((one) => one.request === toDecide.request.request);
    if (!decideView) throw new Error("deny view missing");
    expect(await world.authority.deny({ request: decideView.request })).toEqual({
      state: "refused",
      why: "decision",
    });
    const forgedAt = world.clock.now;
    expect(
      await world.authority.deny({
        device: device.device,
        generation: device.generation,
        request: decideView.request,
        digest: decideView.digest,
        at: forgedAt,
        signature: signP256(
          generateP256().privateKey,
          handoffDenyMessage(
            device.device,
            device.generation,
            decideView.request,
            decideView.digest,
            forgedAt,
          ),
        ),
      }),
    ).toEqual({ state: "refused", why: "decision" });
    expect(
      await world.authority.claim(claimEnvelope(world, toDecide.request.request, toDecide.digest)),
    ).toEqual({ state: "waiting" });

    const decisionsBefore = signDecisionCalls;
    nextChoice = "cancel";
    expect(await flow.confirm(decideView)).toEqual({ state: "refused", why: "cancelled" });
    expect(signDecisionCalls).toBe(decisionsBefore);
    nextChoice = "unavailable";
    expect(await flow.confirm(decideView)).toEqual({ state: "refused", why: "unavailable" });
    expect(signDecisionCalls).toBe(decisionsBefore);
    const throwingFlow = new HandoffDeviceFlow({
      channel: world.authority,
      device: signerFor(1),
      confirmation: {
        present: () => {
          throw new Error("confirmation unavailable");
        },
      },
      now: () => world.clock.now,
    });
    expect(await throwingFlow.confirm(decideView)).toEqual({
      state: "refused",
      why: "unavailable",
    });
    expect(signDecisionCalls).toBe(decisionsBefore);
    nextChoice = "deny";
    expect(await flow.confirm(decideView)).toEqual({
      state: "denied",
      request: decideView.request,
    });
    expect(signDecisionCalls).toBe(decisionsBefore + 1);
    expect(
      await world.authority.claim(claimEnvelope(world, toDecide.request.request, toDecide.digest)),
    ).toEqual({ state: "denied" });

    const boundary = await submit(world, { request: randomUUID() });
    const boundaryPending = await flow.pending();
    if (boundaryPending.state !== "views") throw new Error("no views");
    const boundaryView = boundaryPending.views.find(
      (one) => one.request === boundary.request.request,
    );
    if (!boundaryView) throw new Error("boundary view missing");
    const oldDecision = {
      kind: "remote" as const,
      device: device.device,
      generation: 1,
      nonce: boundaryView.nonce,
      signature: signP256(
        deviceKeys.privateKey,
        decisionMessage({
          home: world.authority.home,
          device: device.device,
          generation: 1,
          request: boundaryView.request,
          digest: boundaryView.digest,
          nonce: boundaryView.nonce,
          expires: boundaryView.expiresAt,
        }),
      ),
    };

    const removal = protectedOwner.proposeAuthorityRemoval(
      { rules: [], devices: [] },
      "paired-phone",
      Date.now() + 300_000,
    );
    if (!removal) throw new Error("no removal challenge");
    const fields = {
      ...removal.challenge,
      device: device.device,
      generation: device.generation,
    };
    expect(
      await removal.save({
        kind: "remote",
        device: device.device,
        generation: device.generation,
        nonce: removal.challenge.nonce,
        signature: signP256(deviceKeys.privateKey, decisionMessage(fields)),
      }),
    ).toBe(true);
    expect(protectedOwner.authority()?.devices).toEqual([]);

    expect(await flow.pending()).toEqual({ state: "refused" });
    expect(await world.authority.approve(boundary.request.request, oldDecision)).toEqual({
      state: "refused",
      why: "decision",
    });
    const removedDenyAt = world.clock.now;
    const removedDenial = {
      device: device.device,
      generation: 1,
      request: boundary.request.request,
      digest: boundary.digest,
      at: removedDenyAt,
      signature: signP256(
        deviceKeys.privateKey,
        handoffDenyMessage(
          device.device,
          1,
          boundary.request.request,
          boundary.digest,
          removedDenyAt,
        ),
      ),
    };
    expect(await world.authority.deny(removedDenial)).toEqual({
      state: "refused",
      why: "decision",
    });
    expect(
      await world.authority.claim(claimEnvelope(world, boundary.request.request, boundary.digest)),
    ).toEqual({ state: "waiting" });

    const nextDevice: ApprovalDevice = { ...device, generation: 2 };
    const reProposal = protectedOwner.proposeAuthority({ rules: [], devices: [nextDevice] });
    if (!reProposal) throw new Error("no re-enrollment proposal");
    const reProof = await protectedOwner.confirmAuthority(
      reProposal.digest,
      Date.now() + 300_000,
      "Re-enroll device",
    );
    expect(reProof).toBeDefined();
    expect(await protectedOwner.saveAuthority(reProposal.authority, reProof)).toBe("stored");
    expect(protectedOwner.authority()?.devices[0]?.generation).toBe(2);

    expect(await world.authority.approve(boundary.request.request, oldDecision)).toEqual({
      state: "refused",
      why: "decision",
    });
    expect(await world.authority.deny(removedDenial)).toEqual({
      state: "refused",
      why: "decision",
    });
    const currentFlow = new HandoffDeviceFlow({
      channel: world.authority,
      device: signerFor(2),
      confirmation: { present: () => "allow" },
      now: () => world.clock.now,
    });
    const currentPending = await currentFlow.pending();
    if (currentPending.state !== "views") throw new Error("no current views");
    const currentView = currentPending.views.find(
      (one) => one.request === boundary.request.request,
    );
    if (!currentView) throw new Error("current view missing");
    expect(await currentFlow.confirm(currentView)).toMatchObject({ state: "approved" });
    const boundaryClaim = await world.authority.claim(
      claimEnvelope(world, boundary.request.request, boundary.digest),
    );
    expect(boundaryClaim.state).toBe("grant");
    if (boundaryClaim.state !== "grant") throw new Error("expected grant");
    expect(boundaryClaim.grant.device).toBe(device.device);
    await world.authority.close();
  });
});
