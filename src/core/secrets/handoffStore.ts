import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type HandoffGrant,
  type HandoffRequest,
  handoffGrantMessage,
  handoffGrantSchema,
  handoffRequestSchema,
} from "@shared/handoff";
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
  callers: HandoffCallerRoot[];
  /** Exactly one configured broker: no second broker can query, cancel, deny or claim another's request. */
  brokers: HandoffBrokerRoot[];
};

export type HandoffInit = {
  home?: string;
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
  constructor(readonly state: "locked" | "unavailable" | "tampered" | "lost") {
    // i18n-exempt: internal typed store state for callers and logs, never shown to a person
    super(`Handoff store is ${state}.`);
  }
}

function validP256(publicKey: string): boolean {
  return validP256PublicKey(publicKey);
}

function validCaller(caller: unknown): caller is HandoffCallerRoot {
  if (!caller || typeof caller !== "object" || Array.isArray(caller)) return false;
  const one = caller as Partial<HandoffCallerRoot>;
  return (
    typeof one.home === "string" &&
    TEXT.test(one.home) &&
    typeof one.owner === "string" &&
    TEXT.test(one.owner) &&
    typeof one.publicKey === "string" &&
    validP256(one.publicKey) &&
    (one.label === undefined || (typeof one.label === "string" && TEXT.test(one.label)))
  );
}

function validBroker(broker: unknown): broker is HandoffBrokerRoot {
  if (!broker || typeof broker !== "object" || Array.isArray(broker)) return false;
  const one = broker as Partial<HandoffBrokerRoot>;
  return (
    typeof one.broker === "string" &&
    TOKEN.test(one.broker) &&
    typeof one.publicKey === "string" &&
    validP256(one.publicKey) &&
    (one.label === undefined || (typeof one.label === "string" && TEXT.test(one.label)))
  );
}

function validCallers(callers: unknown): callers is HandoffCallerRoot[] {
  if (!Array.isArray(callers) || callers.length === 0) return false;
  const seen = new Set<string>();
  return callers.every((caller) => {
    if (!validCaller(caller)) return false;
    const key = `${caller.home}\u0000${caller.owner}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validBrokers(brokers: unknown): brokers is HandoffBrokerRoot[] {
  // One broker keeps every follow-up route bound to the submitting broker.
  return Array.isArray(brokers) && brokers.length === 1 && validBroker(brokers[0]);
}

function validInit(init: unknown): init is HandoffInit {
  if (!init || typeof init !== "object" || Array.isArray(init)) return false;
  const one = init as Partial<HandoffInit>;
  return (
    (one.home === undefined || (typeof one.home === "string" && TEXT.test(one.home))) &&
    validCallers(one.callers) &&
    validBrokers(one.brokers)
  );
}

function validRecord(record: unknown): record is HandoffAuthorityRecord {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const one = record as Partial<HandoffAuthorityRecord>;
  const sealed = one.sealedAuthorityKey;
  return (
    one.format === "infinitary-handoff-authority/1" &&
    typeof one.home === "string" &&
    TEXT.test(one.home) &&
    typeof one.authorityPublicKey === "string" &&
    validP256(one.authorityPublicKey) &&
    !!sealed &&
    typeof sealed === "object" &&
    !Array.isArray(sealed) &&
    typeof sealed.iv === "string" &&
    typeof sealed.tag === "string" &&
    typeof sealed.data === "string" &&
    validCallers(one.callers) &&
    validBrokers(one.brokers)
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
      one.digest === sha256(canonical(parsed.data))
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
 * The isolated handoff store: one authority record (caller and broker trust
 * roots and the authority's sealed signing key), one MAC-chained decision journal, and
 * one custody head that covers both. Every append syncs the journal line and
 * then moves the head in custody; a changed or rolled-back file, a missing
 * root beside stored data, or a locked/unavailable custody refuses to open.
 */
export class HandoffStore {
  private broken: "tampered" | "locked" | "unavailable" | "lost" | undefined;

  private constructor(
    readonly dir: string,
    private readonly custody: SecretCustody,
    private readonly keys: RootKeys,
    readonly record: HandoffAuthorityRecord,
    readonly authorityPrivateKey: string,
    private readonly lines: HandoffJournalLine[],
    private head: Head,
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
        !keys.verify("journal", lastMac + canonical(rest), mac) ||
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
  get brokenState(): "tampered" | "locked" | "unavailable" | "lost" | undefined {
    return this.broken;
  }

  /** Release the derived keys when the authority shuts down; no later call may use them. */
  close(): void {
    this.broken = this.broken ?? "unavailable";
    this.keys.destroy();
  }

  /**
   * Verify the live custody root, head, persisted record and every journal
   * line before each write, including a newly written pending line after the
   * append: a same-length change, missing record or journal, replaced head or
   * another writer refuses the write instead of overwriting cached state.
   */
  private async liveState(
    pendingLine?: HandoffJournalLine,
  ): Promise<
    { ok: true; head: Head } | { ok: false; state: "lost" | "tampered" | "locked" | "unavailable" }
  > {
    let root: CustodyRead;
    try {
      root = await this.custody.read("root");
    } catch {
      return { ok: false, state: "unavailable" };
    }
    if (root.kind === "locked" || root.kind === "unavailable")
      return { ok: false, state: root.kind };
    if (root.kind !== "value") return { ok: false, state: "lost" };
    let rootMatches = false;
    try {
      rootMatches =
        root.bytes.length === 32 && sha256(root.bytes).slice(0, 16) === this.keys.fingerprint;
    } finally {
      root.bytes.fill(0);
    }
    if (!rootMatches) return { ok: false, state: "lost" };
    const recordText = await readIfPresent(join(this.dir, "handoff-authority.json"));
    if (recordText === "error") return { ok: false, state: "unavailable" };
    if (recordText === undefined) return { ok: false, state: "tampered" };
    let stored: StoredRecord;
    try {
      stored = JSON.parse(recordText) as StoredRecord;
    } catch {
      return { ok: false, state: "tampered" };
    }
    if (
      !stored ||
      typeof stored !== "object" ||
      !validRecord(stored.record) ||
      typeof stored.mac !== "string" ||
      canonical(stored.record) !== canonical(this.record) ||
      !this.keys.verify("authority", canonical(stored.record), stored.mac)
    )
      return { ok: false, state: "tampered" };
    const journalText = await readIfPresent(join(this.dir, "handoff-journal.jsonl"));
    if (journalText === "error") return { ok: false, state: "unavailable" };
    if (journalText === undefined) return { ok: false, state: "tampered" };
    let rows: string[] = [];
    if (journalText.length > 0) {
      if (!journalText.endsWith("\n")) return { ok: false, state: "tampered" };
      rows = journalText.slice(0, -1).split("\n");
    }
    const expectedLines = pendingLine ? [...this.lines, pendingLine] : this.lines;
    if (rows.length !== expectedLines.length) return { ok: false, state: "tampered" };
    let lastMac = "";
    for (const [index, row] of rows.entries()) {
      let line: HandoffJournalLine;
      try {
        line = JSON.parse(row) as HandoffJournalLine;
      } catch {
        return { ok: false, state: "tampered" };
      }
      const expected = expectedLines[index];
      if (
        !expected ||
        !line ||
        typeof line !== "object" ||
        line.seq !== index ||
        typeof line.mac !== "string" ||
        line.mac !== expected.mac ||
        canonical(line) !== canonical(expected)
      )
        return { ok: false, state: "tampered" };
      const { mac, ...rest } = line;
      if (!this.keys.verify("journal", lastMac + canonical(rest), mac))
        return { ok: false, state: "tampered" };
      lastMac = mac;
    }
    if (lastMac !== (expectedLines.at(-1)?.mac ?? "")) return { ok: false, state: "tampered" };
    let headRead: CustodyRead;
    try {
      headRead = await this.custody.read("authority-head");
    } catch {
      return { ok: false, state: "unavailable" };
    }
    if (headRead.kind === "locked" || headRead.kind === "unavailable")
      return { ok: false, state: headRead.kind };
    if (headRead.kind !== "value") return { ok: false, state: "tampered" };
    const head = parseHead(headRead.bytes.toString("utf8"));
    if (
      !head ||
      head.revision !== this.head.revision ||
      head.digest !== this.head.digest ||
      head.journal.seq !== this.lines.length ||
      head.journal.mac !== (this.lines.at(-1)?.mac ?? "")
    )
      return { ok: false, state: "tampered" };
    return { ok: true, head };
  }

  /** Append one entry, sync the journal, then move the custody head. Refuses once a write is uncertain. */
  async append(entry: HandoffJournalEntry, at = this.now()): Promise<number> {
    if (this.broken) throw new HandoffStoreError(this.broken);
    const live = await this.liveState();
    if (!live.ok) {
      this.broken = live.state;
      throw new HandoffStoreError(live.state);
    }
    const seq = this.lines.length;
    const body = { seq, at, entry };
    const mac = this.keys.mac("journal", (this.lines.at(-1)?.mac ?? "") + canonical(body));
    const line: HandoffJournalLine = { ...body, mac };
    const path = join(this.dir, "handoff-journal.jsonl");
    const bytes = Buffer.from(`${JSON.stringify(line)}\n`);
    let writeFailure: NodeJS.ErrnoException | undefined;
    try {
      // No O_CREAT: a journal that vanished after open is never silently recreated.
      const handle = await open(path, fsConstants.O_WRONLY | fsConstants.O_APPEND, 0o600);
      try {
        const written = await handle.write(bytes);
        if (written.bytesWritten !== bytes.length) throw new Error("short journal write");
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      writeFailure = error as NodeJS.ErrnoException;
    }
    if (writeFailure) {
      const state = writeFailure.code === "ENOENT" ? "tampered" : "unavailable";
      this.broken = state;
      throw new HandoffStoreError(state);
    }
    const stillLive = await this.liveState(line);
    if (!stillLive.ok) {
      this.broken = stillLive.state;
      throw new HandoffStoreError(stillLive.state);
    }
    const nextHead: Head = {
      revision: stillLive.head.revision,
      digest: stillLive.head.digest,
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
    this.head = nextHead;
    this.lines.push(line);
    return seq;
  }
}

export function handoffRequestDigest(request: HandoffRequest): string {
  return sha256(canonical(request));
}
