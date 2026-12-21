import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import {
  handoffApprovalsMessage,
  handoffClaimMessage,
  handoffDenyMessage,
  handoffStatusMessage,
  handoffSubmitMessage,
} from "@shared/handoff";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { decisionMessage } from "./approvals";
import type { ApprovalDevice } from "./authority";
import { HandoffAuthority, verifyHandoffGrant } from "./handoffAuthority";
import { HandoffAuthorityClient } from "./handoffClient";
import { generateP256, signP256 } from "./handoffCrypto";
import { buildHandoffRequest, HandoffRequesterHost } from "./handoffRequester";
import { type HandoffServer, serveHandoffAuthority } from "./handoffServer";
import { handoffRequestDigest } from "./handoffStore";

/**
 * Intent: the broker and enrolled device reach the isolated authority over
 * pinned TLS 1.3, and malformed transport input cannot change its state
 * (docs/secrets.md, "Protected approval handoff").
 */

const NOW = 1_800_000_000_000;
const HOME = "custom-profile-home";
const OWNER = "Lorena";
const TASK = "task-example-01";
const CALLER = "profile:manolo";
const BROKER = "manolo-broker";
const ALIAS = "onepassword.pilot.password";

async function fixture() {
  const dir = scratchDir("handoff-server-");
  const custody = disposableCustody();
  const hostOpen = await HandoffRequesterHost.open({
    custody: disposableCustody(),
    initialize: { home: HOME },
    authenticate: (credential) =>
      credential === "owner-channel"
        ? { home: HOME, owner: OWNER, task: TASK, caller: CALLER, role: "owner" }
        : undefined,
    now: () => NOW,
  });
  if (hostOpen.state !== "open") throw new Error(hostOpen.state);
  const host = hostOpen.host;
  const broker = generateP256();
  const deviceKeys = generateP256();
  const device: ApprovalDevice = {
    device: "approving-device",
    label: "Approving device",
    generation: 1,
    publicKey: deviceKeys.publicKey,
  };
  const opened = await HandoffAuthority.open({
    dir,
    custody,
    devices: () => [device],
    initialize: {
      home: "authority-home",
      callers: [{ home: HOME, owner: OWNER, publicKey: host.publicKey }],
      brokers: [{ broker: BROKER, publicKey: broker.publicKey }],
    },
    now: () => NOW,
  });
  if (opened.state !== "open") throw new Error(opened.state);
  return { dir, authority: opened.authority, host, broker, device, deviceKeys };
}

async function envelope(f: Awaited<ReturnType<typeof fixture>>, requestId: string) {
  const context = await f.host.prepare({
    credential: "owner-channel",
    agent: { reason: "Read the pilot vault password through the broker." },
  });
  if (!context.ok) throw new Error(context.why);
  const request = buildHandoffRequest({
    context: context.context,
    request: requestId,
    reason: context.reason,
    alias: ALIAS,
    aliasRevision: "rev-7",
    operation: "read-field",
    destination: "https://vault.example/v1/vaults/pilot/items/item-1/fields/password",
    inputDigest: "a".repeat(64),
  });
  if (!request) throw new Error("request invalid");
  const digest = handoffRequestDigest(request);
  return {
    request,
    digest,
    submit: {
      broker: BROKER,
      brokerSignature: signP256(f.broker.privateKey, handoffSubmitMessage(BROKER, digest)),
      request,
      context: context.context,
      contextSignature: context.contextSignature,
    },
  };
}

function rawRequest(
  baseUrl: string,
  path: string,
  method: string,
  body: string,
): Promise<{ status: number; body: string }> {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method,
        agent: false,
        rejectUnauthorized: false,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

describe("protected approval handoff transport", () => {
  it("serves the isolated authority over pinned TLS and refuses wrong pins and malformed input", async () => {
    const f = await fixture();
    let server: HandoffServer | undefined;
    try {
      server = await serveHandoffAuthority({ authority: f.authority });
      const journalPath = join(f.dir, "handoff-journal.jsonl");
      const before = await readFile(journalPath, "utf8");
      const wrong = new HandoffAuthorityClient(server.url, "A".repeat(43));
      const requestId = randomUUID();
      const built = await envelope(f, requestId);
      await expect(wrong.submit(built.submit)).rejects.toThrow("pin mismatch");
      expect(await readFile(journalPath, "utf8")).toBe(before);

      const client = new HandoffAuthorityClient(server.url, server.pin);
      expect(await client.submit(built.submit)).toEqual({
        state: "waiting",
        request: requestId,
        digest: built.digest,
        expiresAt: NOW + 5 * 60_000,
      });

      const malformed = await rawRequest(server.url, "/v1/handoff/submit", "POST", "{not-json");
      expect(malformed.status).toBe(400);
      const oversized = await rawRequest(
        server.url,
        "/v1/handoff/submit",
        "POST",
        `{"pad":"${"x".repeat(200 * 1024)}"}`,
      );
      expect(oversized.status).toBe(400);
      const missing = await rawRequest(server.url, "/v1/handoff/nope", "POST", "{}");
      expect(missing.status).toBe(404);
      const method = await rawRequest(server.url, "/v1/handoff/status", "GET", "");
      expect(method.status).toBe(405);

      const statusBefore = await client.status({
        broker: BROKER,
        request: requestId,
        signature: signP256(f.broker.privateKey, handoffStatusMessage(BROKER, requestId)),
      });
      expect(statusBefore).toEqual({ state: "waiting" });

      const query = {
        device: f.device.device,
        at: NOW,
        signature: signP256(f.deviceKeys.privateKey, handoffApprovalsMessage(f.device.device, NOW)),
      };
      const views = await client.approvals(query);
      expect(views.state).toBe("views");
      if (views.state !== "views") throw new Error("views refused");
      const view = views.views.find((one) => one.request === requestId);
      expect(view).toBeDefined();
      if (!view) throw new Error("view missing");
      expect(view.owner).toBe(OWNER);
      expect(view.task).toBe(TASK);
      expect(view.alias).toBe(ALIAS);

      const decision = {
        kind: "remote" as const,
        device: f.device.device,
        generation: f.device.generation,
        nonce: view.nonce,
        signature: signP256(
          f.deviceKeys.privateKey,
          decisionMessage({
            home: f.authority.home,
            device: f.device.device,
            generation: f.device.generation,
            request: requestId,
            digest: view.digest,
            nonce: view.nonce,
            expires: view.expiresAt,
          }),
        ),
      };
      expect(await client.approve(requestId, decision)).toMatchObject({
        state: "approved",
        request: requestId,
        digest: built.digest,
      });
      expect(
        await client.status({
          broker: BROKER,
          request: requestId,
          signature: signP256(f.broker.privateKey, handoffStatusMessage(BROKER, requestId)),
        }),
      ).toEqual({ state: "approved" });

      const claim = {
        broker: BROKER,
        request: requestId,
        digest: built.digest,
        signature: signP256(
          f.broker.privateKey,
          handoffClaimMessage(BROKER, requestId, built.digest),
        ),
      };
      const claimed = await client.claim(claim);
      expect(claimed.state).toBe("grant");
      if (claimed.state !== "grant") throw new Error("expected grant");
      expect(verifyHandoffGrant(f.authority.authorityPublicKey, claimed.grant)).toBe(true);
      expect(claimed.grant.attempt).toBe(1);
      expect(await client.claim(claim)).toEqual({ state: "delivered" });
      expect(
        await client.status({
          broker: BROKER,
          request: requestId,
          signature: signP256(f.broker.privateKey, handoffStatusMessage(BROKER, requestId)),
        }),
      ).toEqual({ state: "delivered" });

      const pin = server.pin;
      await server.close();
      server = await serveHandoffAuthority({ authority: f.authority });
      expect(server.pin).toBe(pin);
      expect(
        await new HandoffAuthorityClient(server.url, pin).status({
          broker: BROKER,
          request: requestId,
          signature: signP256(f.broker.privateKey, handoffStatusMessage(BROKER, requestId)),
        }),
      ).toEqual({ state: "delivered" });

      expect(server.url.startsWith("https://127.0.0.1:")).toBe(true);
      const deniedId = randomUUID();
      const deniedBuilt = await envelope(f, deniedId);
      const pinned = new HandoffAuthorityClient(server.url, pin);
      expect(await pinned.submit(deniedBuilt.submit)).toMatchObject({ state: "waiting" });
      const unsignedDeny = await rawRequest(
        server.url,
        "/v1/handoff/deny",
        "POST",
        JSON.stringify({ request: deniedId }),
      );
      expect(unsignedDeny.status).toBe(200);
      expect(JSON.parse(unsignedDeny.body)).toEqual({ state: "refused", why: "decision" });
      expect(
        await pinned.status({
          broker: BROKER,
          request: deniedId,
          signature: signP256(f.broker.privateKey, handoffStatusMessage(BROKER, deniedId)),
        }),
      ).toEqual({ state: "waiting" });
      const denyAt = NOW;
      const denial = {
        device: f.device.device,
        generation: f.device.generation,
        request: deniedId,
        digest: deniedBuilt.digest,
        at: denyAt,
        signature: signP256(
          f.deviceKeys.privateKey,
          handoffDenyMessage(
            f.device.device,
            f.device.generation,
            deniedId,
            deniedBuilt.digest,
            denyAt,
          ),
        ),
      };
      expect(await pinned.deny(denial)).toEqual({ state: "denied", request: deniedId });
      expect(
        await pinned.status({
          broker: BROKER,
          request: deniedId,
          signature: signP256(f.broker.privateKey, handoffStatusMessage(BROKER, deniedId)),
        }),
      ).toEqual({ state: "denied" });
    } finally {
      if (server) await server.close();
      await f.authority.close();
    }
  });
});
