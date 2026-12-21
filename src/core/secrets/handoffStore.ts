import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type HandoffGrant,
  type HandoffRequest,
  handoffCanonical,
  handoffGrantMessage,
  handoffGrantSchema,
  handoffRequestSchema,
} from "@shared/handoff";
import { approvalKey } from "./approvals";
import type { ApprovalDevice } from "./authority";
import {
  type CustodyRead,
  type CustodyWrite,
  canonical,
  RootKeys,
  type SecretCustody,
  sha256,
  writePrivateFile,
} from "./custody";
import {
  generateP256,
  openSealedBytes,
  type SealedBytes,
  sealBytes,
  validP256PublicKey,
  verifyP256,
} from "./handoffCrypto";

export type HandoffCallerRoot = {
  home: string;
  owner: string;
  publicKey: string;
  label?: string;
};

export type HandoffBrokerRoot = {
  broker: string;
  publicKey: string;
  label?: string;
};

export type HandoffAuthorityRecord = {
  format: "infinitary-handoff-authority/1";
  home: string;
  authorityPublicKey: string;
  sealedAuthorityKey: SealedBytes;
  devices: ApprovalDevice[];
  callers: HandoffCallerRoot[];
  brokers: HandoffBrokerRoot[];
};

export type HandoffInit = {
  home?: string;
  devices: ApprovalDevice[];
  callers: HandoffCallerRoot[];
  brokers: HandoffBrokerRoot[];
};

export type HandoffJournalEntry =
  | { kind: "requested"; request: HandoffRequest; digest: string }
  | { kind: "committed"; request: string; digest: string; device: string; grant: HandoffGrant }
  | { kind: "delivered"; request: string; digest: string }
  | { kind: "denied"; request: string; digest: string }
  | { kind: "cancelled"; request: string; digest: string }
  | { kind: "expired"; request: string; digest: string }
  | { kind: "invalidated"; request: string; digest: string };

export type HandoffJournalLine = {
  seq: number;
  at: number;
  entry: HandoffJournalEntry;
  mac: string;
};

type StoredRecord = { record: HandoffAuthorityRecord; mac: string };
type Head = { revision: number; digest: string; journal: { seq: number; mac: string } };

export type HandoffStoreOpen =
  | { state: "open"; store: HandoffStore }
  | { state: "locked" | "unavailable" | "lost" | "uninitialized" | "tampered" };

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters in untrusted trust-root text is the point.
const TEXT = /^[^\u0000-\u001f\u007f]{1,500}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const KEY_AAD = "infinitary-handoff-authority-key/1";

export class HandoffStoreError extends Error {
  constructor(readonly state: "locked" | "unavailable" | "tampered") {
    super(`Handoff store is ${state}.`);
  }
}

function validP256(publicKey: string): boolean {
  return validP256PublicKey(publicKey);
}

function validCaller(caller: HandoffCallerRoot): boolean {
  return (
    typeof caller.home === "string" &&
    TEXT.test(caller.home) &&
    typeof caller.owner === "string" &&
    TEXT.test(caller.owner) &&
    typeof caller.publicKey === "string" &&
    validP256(caller.publicKey) &&
    (caller.label === undefined || (typeof caller.label === "string" && TEXT.test(caller.label)))
  );
}

function validBroker(broker: HandoffBrokerRoot): boolean {
  return (
    typeof broker.broker === "string" &&
    TOKEN.test(broker.broker) &&
    typeof broker.publicKey === "string" &&
    validP256(broker.publicKey) &&
    (broker.label === undefined || (typeof broker.label === "string" && TEXT.test(broker.label)))
  );
}

function validDevice(device: ApprovalDevice): boolean {
  return (
    typeof device.device === "string" &&
    TEXT.test(device.device) &&
    typeof device.label === "string" &&
    TEXT.test(device.label) &&
    Number.isInteger(device.generation) &&
    device.generation > 0 &&
    typeof device.publicKey === "string" &&
    approvalKey(device.publicKey) !== undefined
  );
}

function validInit(init: HandoffInit): boolean {
  const callerKeys = new Set<string>();
  const brokerIds = new Set<string>();
  const deviceIds = new Set<string>();
  return (
    (init.home === undefined || (typeof init.home === "string" && TEXT.test(init.home))) &&
    Array.isArray(init.devices) &&
    init.devices.length > 0 &&
    init.devices.every((device) => {
      const fresh = validDevice(device) && !deviceIds.has(device.device);
      deviceIds.add(device.device);
      return fresh;
    }) &&
    Array.isArray(init.callers) &&
    init.callers.length > 0 &&
    init.callers.every((caller) => {
      const key = `${caller.home}\u0000${caller.owner}`;
      const fresh = validCaller(caller) && !callerKeys.has(key);
      callerKeys.add(key);
      return fresh;
    }) &&
    Array.isArray(init.brokers) &&
    init.brokers.length > 0 &&
    init.brokers.every((broker) => {
      const fresh = validBroker(broker) && !brokerIds.has(broker.broker);
      brokerIds.add(broker.broker);
      return fresh;
    })
  );
}

function validRecord(record: unknown): record is HandoffAuthorityRecord {
  if (!record || typeof record !== "object") return false;
  const one = record as Partial<HandoffAuthorityRecord>;
  return (
    one.format === "infinitary-handoff-authority/1" &&
    typeof one.home === "string" &&
    TEXT.test(one.home) &&
    typeof one.authorityPublicKey === "string" &&
    validP256(one.authorityPublicKey) &&
    one.sealedAuthorityKey !== undefined &&
    typeof one.sealedAuthorityKey.iv === "string" &&
    typeof one.sealedAuthorityKey.tag === "string" &&
    typeof one.sealedAuthorityKey.data === "string" &&
    Array.isArray(one.devices) &&
    one.devices.length > 0 &&
    new Set(one.devices.map((device) => device.device)).size === one.devices.length &&
    one.devices.every(validDevice) &&
    Array.isArray(one.callers) &&
    one.callers.length > 0 &&
    new Set(one.callers.map((caller) => `${caller.home}\u0000${caller.owner}`)).size ===
      one.callers.length &&
    one.callers.every(validCaller) &&
    Array.isArray(one.brokers) &&
    one.brokers.length > 0 &&
    new Set(one.brokers.map((broker) => broker.broker)).size === one.brokers.length &&
    one.brokers.every(validBroker)
  );
}

function validEntry(
  entry: unknown,
  seq: number,
  record: HandoffAuthorityRecord,
): entry is HandoffJournalEntry {
  if (!entry || typeof entry !== "object") return false;
  const one = entry as Partial<HandoffJournalEntry> & Record<string, unknown>;
  const requestId = (value: unknown) => typeof value === "string" && TEXT.test(value);
  const digest = (value: unknown) => typeof value === "string" && HEX64.test(value);
  if (one.kind === "requested") {
    const parsed = handoffRequestSchema.safeParse(one.request);
    return (
      parsed.success &&
      typeof one.digest === "string" &&
      one.digest === sha256(handoffCanonical(parsed.data))
    );
  }
  if (!requestId(one.request) || !digest(one.digest)) return false;
  if (one.kind === "committed") {
    const parsed = handoffGrantSchema.safeParse(one.grant);
    if (!parsed.success || typeof one.device !== "string") return false;
    const grant = parsed.data;
    if (
      grant.request !== one.request ||
      grant.digest !== one.digest ||
      grant.device !== one.device ||
      grant.journal !== seq ||
      grant.authority !== record.home
    )
      return false;
    const { signature, ...unsigned } = grant;
    return verifyP256(record.authorityPublicKey, handoffGrantMessage(unsigned), signature);
  }
  return (
    one.kind === "delivered" ||
    one.kind === "denied" ||
    one.kind === "cancelled" ||
    one.kind === "expired" ||
    one.kind === "invalidated"
  );
}

async function readIfPresent(path: string): Promise<string | undefined | "error"> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return "error";
  }
}

async function exists(path: string): Promise<boolean | "error"> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return "error";
  }
}

function parseHead(text: string): Head | undefined {
  try {
    const head = JSON.parse(text) as Head;
    if (
      !head ||
      typeof head !== "object" ||
      head.revision !== 1 ||
      typeof head.digest !== "string" ||
      !HEX64.test(head.digest) ||
      !head.journal ||
      !Number.isInteger(head.journal.seq) ||
      head.journal.seq < 0 ||
      !(head.journal.mac === "" || HEX64.test(head.journal.mac))
    )
      return undefined;
    return head;
  } catch {
    return undefined;
  }
}

/**
 * The isolated handoff store: one authority record (devices, trust roots and
 * the authority's sealed signing key), one MAC-chained decision journal, and
 * one custody head that covers both. Every append syncs the journal line and
 * then moves the head in custody; a changed or rolled-back file, a missing
 * root beside stored data, or a locked/unavailable custody refuses to open.
 */
export class HandoffStore {
  private broken: "tampered" | "locked" | "unavailable" | undefined;

  private constructor(
    readonly dir: string,
    private readonly custody: SecretCustody,
    private readonly keys: RootKeys,
    readonly record: HandoffAuthorityRecord,
    readonly authorityPrivateKey: string,
    private readonly lines: HandoffJournalLine[],
    private readonly head: Head,
    private readonly now: () => number,
  ) {}

  static async open(
    dir: string,
    custody: SecretCustody,
    options: { initialize?: HandoffInit; now?: () => number } = {},
  ): Promise<HandoffStoreOpen> {
    const now = options.now ?? Date.now;
    const recordPath = join(dir, "handoff-authority.json");
    const journalPath = join(dir, "handoff-journal.jsonl");
    let headRead: CustodyRead;
    try {
      headRead = await custody.read("authority-head");
    } catch {
      return { state: "unavailable" };
    }
    if (headRead.kind === "locked" || headRead.kind === "unavailable")
      return { state: headRead.kind };
    const recordFile = await exists(recordPath);
    const journalFile = await exists(journalPath);
    if (recordFile === "error" || journalFile === "error") return { state: "unavailable" };
    if (headRead.kind === "absent") {
      if (recordFile || journalFile) return { state: "tampered" };
      const keys = await RootKeys.open(custody, {
        initialize: options.initialize !== undefined,
        hasRecords: false,
      });
      if (typeof keys === "string") return { state: keys };
      if (!options.initialize) return { state: "uninitialized" };
      return HandoffStore.initialize(dir, custody, keys, options.initialize, now);
    }
    const head = parseHead(headRead.bytes.toString("utf8"));
    if (!head || !recordFile || !journalFile) return { state: "tampered" };
    const keys = await RootKeys.open(custody, { initialize: false, hasRecords: true });
    if (typeof keys === "string") return { state: keys === "uninitialized" ? "lost" : keys };
    const recordText = await readIfPresent(recordPath);
    const journalText = await readIfPresent(journalPath);
    if (recordText === "error" || journalText === "error") return { state: "unavailable" };
    if (recordText === undefined || journalText === undefined) return { state: "tampered" };
    let stored: StoredRecord;
    try {
      stored = JSON.parse(recordText) as StoredRecord;
    } catch {
      return { state: "tampered" };
    }
    if (
      !stored ||
      typeof stored !== "object" ||
      !validRecord(stored.record) ||
      typeof stored.mac !== "string" ||
      !keys.verify("authority", canonical(stored.record), stored.mac) ||
      sha256(canonical(stored.record)) !== head.digest
    )
      return { state: "tampered" };
    const sealedKey = openSealedBytes(
      keys.key("values"),
      stored.record.sealedAuthorityKey,
      KEY_AAD,
    );
    if (!sealedKey) return { state: "tampered" };
    let authorityPrivateKey: string;
    try {
      const privateKey = createPrivateKey({ key: sealedKey, format: "der", type: "pkcs8" });
      if (
        createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64") !==
        stored.record.authorityPublicKey
      )
        return { state: "tampered" };
      authorityPrivateKey = sealedKey.toString("base64");
    } catch {
      return { state: "tampered" };
    }
    const lines: HandoffJournalLine[] = [];
    let lastMac = "";
    const rows = journalText.split("\n").filter((row) => row.length > 0);
    for (const row of rows) {
      let line: HandoffJournalLine;
      try {
        line = JSON.parse(row) as HandoffJournalLine;
      } catch {
        return { state: "tampered" };
      }
      if (!line || typeof line !== "object" || line.seq !== lines.length)
        return { state: "tampered" };
      const { mac, ...rest } = line;
      if (
        typeof mac !== "string" ||
        !keys.verify("journal", lastMac + handoffCanonical(rest), mac) ||
        !validEntry(rest.entry, line.seq, stored.record) ||
        !Number.isInteger(line.at) ||
        line.at < 0
      )
        return { state: "tampered" };
      lines.push(line);
      lastMac = mac;
    }
    if (head.journal.seq !== lines.length || head.journal.mac !== lastMac)
      return { state: "tampered" };
    return {
      state: "open",
      store: new HandoffStore(
        dir,
        custody,
        keys,
        stored.record,
        authorityPrivateKey,
        lines,
        head,
        now,
      ),
    };
  }

  private static async initialize(
    dir: string,
    custody: SecretCustody,
    keys: RootKeys,
    init: HandoffInit,
    now: () => number,
  ): Promise<HandoffStoreOpen> {
    if (!validInit(init)) return { state: "tampered" };
    const pair = generateP256();
    const record: HandoffAuthorityRecord = {
      format: "infinitary-handoff-authority/1",
      home: init.home ?? randomUUID(),
      authorityPublicKey: pair.publicKey,
      sealedAuthorityKey: sealBytes(
        keys.key("values"),
        Buffer.from(pair.privateKey, "base64"),
        KEY_AAD,
      ),
      devices: structuredClone(init.devices),
      callers: structuredClone(init.callers),
      brokers: structuredClone(init.brokers),
    };
    if (!validRecord(record)) return { state: "tampered" };
    const text = canonical(record);
    const stored: StoredRecord = { record, mac: keys.mac("authority", text) };
    const head: Head = { revision: 1, digest: sha256(text), journal: { seq: 0, mac: "" } };
    const recordPath = join(dir, "handoff-authority.json");
    const journalPath = join(dir, "handoff-journal.jsonl");
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writePrivateFile(recordPath, JSON.stringify(stored));
      await writePrivateFile(journalPath, "");
      const moved = await custody.write("authority-head", Buffer.from(JSON.stringify(head)));
      if (moved !== "stored") {
        await rm(recordPath, { force: true }).catch(() => {});
        await rm(journalPath, { force: true }).catch(() => {});
        return { state: moved };
      }
    } catch {
      await rm(recordPath, { force: true }).catch(() => {});
      await rm(journalPath, { force: true }).catch(() => {});
      return { state: "unavailable" };
    }
    return {
      state: "open",
      store: new HandoffStore(dir, custody, keys, record, pair.privateKey, [], head, now),
    };
  }

  get journalLines(): readonly HandoffJournalLine[] {
    return this.lines;
  }

  get nextSeq(): number {
    return this.lines.length;
  }

  /** The write state once an append became uncertain; read-only calls also refuse from then on. */
  get brokenState(): "tampered" | "locked" | "unavailable" | undefined {
    return this.broken;
  }

  /** Append one entry, sync the journal, then move the custody head. Refuses once a write is uncertain. */
  async append(entry: HandoffJournalEntry, at = this.now()): Promise<number> {
    if (this.broken) throw new HandoffStoreError(this.broken);
    const seq = this.lines.length;
    const body = { seq, at, entry };
    const mac = this.keys.mac("journal", (this.lines.at(-1)?.mac ?? "") + handoffCanonical(body));
    const line: HandoffJournalLine = { ...body, mac };
    const path = join(this.dir, "handoff-journal.jsonl");
    try {
      const handle = await open(path, "a", 0o600);
      try {
        await handle.write(`${JSON.stringify(line)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      this.broken = "unavailable";
      throw new HandoffStoreError("unavailable");
    }
    const nextHead: Head = {
      revision: this.head.revision,
      digest: this.head.digest,
      journal: { seq: seq + 1, mac },
    };
    let moved: CustodyWrite;
    try {
      moved = await this.custody.write("authority-head", Buffer.from(JSON.stringify(nextHead)));
    } catch {
      moved = "unavailable";
    }
    if (moved !== "stored") {
      this.broken = moved;
      throw new HandoffStoreError(moved);
    }
    this.lines.push(line);
    return seq;
  }
}

export function handoffRequestDigest(request: HandoffRequest): string {
  return sha256(handoffCanonical(request));
}
