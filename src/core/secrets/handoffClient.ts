import type { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import type {
  HandoffClaimAnswer,
  HandoffDecisionAnswer,
  HandoffDenyEnvelope,
  HandoffSubmitAnswer,
} from "@shared/handoff";
import { keyPin } from "../devices/identity";
import type { RemoteDecision } from "./approvals";
import type {
  HandoffApprovalsAnswer,
  HandoffApprovalsQuery,
  HandoffClaimEnvelope,
  HandoffControlAnswer,
  HandoffControlEnvelope,
  HandoffStatusAnswer,
  HandoffStatusQuery,
  HandoffSubmitEnvelope,
} from "./handoffAuthority";

const MAX_RESPONSE_BYTES = 1024 * 1024;

function certPin(certificate: X509Certificate): string {
  return keyPin(certificate.publicKey);
}

/**
 * A broker-side client for the pinned authority HTTPS server. It refuses to
 * send its request body until the TLS socket presents the expected authority
 * pin, and every request it carries still needs its broker, caller or device
 * signature checked by the authority.
 */
export class HandoffAuthorityClient {
  constructor(
    private readonly baseUrl: string,
    private readonly pin: string,
  ) {}

  submit(envelope: HandoffSubmitEnvelope): Promise<HandoffSubmitAnswer> {
    return this.post("/v1/handoff/submit", envelope);
  }

  approvals(query: HandoffApprovalsQuery): Promise<HandoffApprovalsAnswer> {
    return this.post("/v1/handoff/approvals", query);
  }

  approve(request: string, decision: RemoteDecision | unknown): Promise<HandoffDecisionAnswer> {
    return this.post("/v1/handoff/approve", { request, decision });
  }

  deny(envelope: HandoffDenyEnvelope): Promise<HandoffDecisionAnswer> {
    return this.post("/v1/handoff/deny", envelope);
  }

  control(envelope: HandoffControlEnvelope): Promise<HandoffControlAnswer> {
    return this.post("/v1/handoff/control", envelope);
  }

  claim(envelope: HandoffClaimEnvelope): Promise<HandoffClaimAnswer> {
    return this.post("/v1/handoff/claim", envelope);
  }

  status(query: HandoffStatusQuery): Promise<HandoffStatusAnswer> {
    return this.post("/v1/handoff/status", query);
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    const url = new URL(path, this.baseUrl);
    const payload = Buffer.from(JSON.stringify(body));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let sent = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const request = httpsRequest(
        {
          hostname: url.hostname,
          port: Number(url.port),
          path: url.pathname,
          method: "POST",
          agent: false,
          rejectUnauthorized: false,
          headers: {
            "content-type": "application/json",
            "content-length": payload.length,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              request.destroy(new Error("handoff authority response too large"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", (error) => fail(error));
          response.on("end", () => {
            if (settled) return;
            if (response.statusCode !== 200) {
              fail(
                new Error(`handoff authority refused transport: ${response.statusCode ?? "none"}`),
              );
              return;
            }
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
              settled = true;
              resolve(parsed);
            } catch {
              fail(new Error("handoff authority answered invalid JSON"));
            }
          });
        },
      );
      request.setTimeout(10_000, () => {
        request.destroy(new Error("handoff authority timed out"));
      });
      request.on("error", (error) => fail(error));
      request.on("socket", (socket) => {
        const tls = socket as TLSSocket;
        const checkAndSend = () => {
          if (settled || sent) return;
          try {
            const certificate = tls.getPeerX509Certificate?.();
            if (!certificate || certPin(certificate) !== this.pin) {
              request.destroy(new Error("handoff authority pin mismatch"));
              fail(new Error("handoff authority pin mismatch"));
              return;
            }
            sent = true;
            request.end(payload);
          } catch (error) {
            request.destroy();
            fail(error instanceof Error ? error : new Error("handoff authority pin check failed"));
          }
        };
        if (tls.encrypted && !tls.connecting && tls.getPeerX509Certificate?.()) checkAndSend();
        else tls.once("secureConnect", checkAndSend);
      });
    });
  }
}
