import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { loadOrCreateHomeIdentity } from "../devices/identity";
import type { RemoteDecision } from "./approvals";
import type {
  HandoffApprovalsQuery,
  HandoffAuthority,
  HandoffClaimEnvelope,
  HandoffControlEnvelope,
  HandoffStatusQuery,
  HandoffSubmitEnvelope,
} from "./handoffAuthority";

const MAX_BODY_BYTES = 128 * 1024;

export type HandoffServer = {
  /** The loopback address the local caller or proxy reaches; never a public ingress. */
  url: string;
  /** SHA-256 of the authority's TLS public key, base64url, pinned out of band by the broker. */
  pin: string;
  port: number;
  close(): Promise<void>;
};

const ROUTES = new Set([
  "/v1/handoff/submit",
  "/v1/handoff/approvals",
  "/v1/handoff/approve",
  "/v1/handoff/deny",
  "/v1/handoff/control",
  "/v1/handoff/claim",
  "/v1/handoff/status",
]);

function reply(response: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body));
  // i18n-exempt: HTTP media type header, not display text for a person
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": bytes.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(bytes);
}

async function bodyOf(request: IncomingMessage): Promise<unknown | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      break;
    }
    chunks.push(bytes);
  }
  if (tooLarge) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Serve the isolated approval authority over TLS 1.3 on loopback (or behind a
 * local proxy owned by the deployment). The authority's TLS certificate is
 * persisted in its isolated directory and pinned by the broker; every request
 * carries its own application signature checked by `HandoffAuthority`, so the
 * server never trusts a route, address or agent body as identity. It never
 * logs request bodies, reasons or grants.
 */
export async function serveHandoffAuthority(options: {
  authority: HandoffAuthority;
  host?: string;
  port?: number;
}): Promise<HandoffServer> {
  const identity = loadOrCreateHomeIdentity(join(options.authority.dir, "tls"));
  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const path = new URL(request.url ?? "/", "https://authority.invalid").pathname;
      if (!ROUTES.has(path)) return reply(response, 404, { error: "not-found" });
      if (request.method !== "POST") {
        response.setHeader("allow", "POST");
        return reply(response, 405, { error: "method-not-allowed" });
      }
      const body = await bodyOf(request);
      if (body === undefined) return reply(response, 400, { error: "bad-request" });
      if (path === "/v1/handoff/submit") {
        return reply(response, 200, await options.authority.submit(body as HandoffSubmitEnvelope));
      }
      if (path === "/v1/handoff/approvals") {
        return reply(
          response,
          200,
          await options.authority.approvals(body as HandoffApprovalsQuery),
        );
      }
      if (path === "/v1/handoff/approve") {
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return reply(response, 400, { error: "bad-request" });
        }
        const one = body as { request?: unknown; decision?: unknown };
        if (typeof one.request !== "string") return reply(response, 400, { error: "bad-request" });
        return reply(
          response,
          200,
          await options.authority.approve(one.request, one.decision as RemoteDecision),
        );
      }
      if (path === "/v1/handoff/deny") {
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return reply(response, 400, { error: "bad-request" });
        }
        const one = body as { request?: unknown };
        if (typeof one.request !== "string") return reply(response, 400, { error: "bad-request" });
        return reply(response, 200, await options.authority.deny(one.request));
      }
      if (path === "/v1/handoff/control") {
        return reply(
          response,
          200,
          await options.authority.control(body as HandoffControlEnvelope),
        );
      }
      if (path === "/v1/handoff/claim") {
        return reply(response, 200, await options.authority.claim(body as HandoffClaimEnvelope));
      }
      return reply(response, 200, await options.authority.status(body as HandoffStatusQuery));
    } catch {
      if (!response.headersSent) reply(response, 500, { error: "unavailable" });
      else response.destroy();
    }
  };
  const server = createServer(
    {
      key: identity.key,
      cert: identity.cert,
      minVersion: "TLSv1.3",
      requestCert: false,
      handshakeTimeout: 10_000,
      headersTimeout: 10_000,
      requestTimeout: 10_000,
      keepAliveTimeout: 5_000,
    },
    (request, response) => {
      void handler(request, response);
    },
  );
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port ?? 0, host);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`,
    pin: identity.pin,
    port,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
