import type {
  HandoffApprovalView,
  HandoffDecisionAnswer,
  HandoffDenyEnvelope,
} from "@shared/handoff";
import { handoffApprovalsMessage, handoffDenyMessage } from "@shared/handoff";
import { decisionMessage, type RemoteDecision } from "./approvals";
import type { Authority } from "./authority";
import type {
  HandoffApprovalsAnswer,
  HandoffApprovalsQuery,
  HandoffDeviceDirectory,
} from "./handoffAuthority";

/** What one authenticated device channel uses to read views, confirm or deny one use. */
export type HandoffDeviceChannel = {
  approvals(query: HandoffApprovalsQuery): Promise<HandoffApprovalsAnswer>;
  approve(request: string, decision: RemoteDecision): Promise<HandoffDecisionAnswer>;
  deny(envelope: HandoffDenyEnvelope): Promise<HandoffDecisionAnswer>;
};

/** The exact use a protected confirmation boundary presents; no nonce or signing capability crosses it. */
export type HandoffConfirmationPrompt = Omit<HandoffApprovalView, "nonce">;

/** What the person's confirmation boundary chose for one exact use. */
export type HandoffConfirmationChoice = "allow" | "deny" | "cancel" | "unavailable";

/** The protected confirmation boundary: presents the exact use and returns only the person's choice. */
export type HandoffDeviceConfirmation = {
  present(
    prompt: HandoffConfirmationPrompt,
  ): Promise<HandoffConfirmationChoice> | HandoffConfirmationChoice;
};

/** A device's own signers: polling and decision signing are separate capabilities. */
export type HandoffDeviceSigner = {
  device: string;
  generation: number;
  signQuery(message: string): string | Promise<string>;
  signDecision(message: string): string | Promise<string>;
};

export type HandoffDeviceFlowOptions = {
  channel: HandoffDeviceChannel;
  device: HandoffDeviceSigner;
  confirmation: HandoffDeviceConfirmation;
  now?: () => number;
};

/**
 * The device side of the protected handoff (docs/secrets.md, "Protected
 * approval handoff"): an Infinitary device with an enrolled approval key
 * reads pending views with its signed query, then presents the exact use to
 * a protected confirmation boundary. Only an explicit one-use Allow signs
 * the decision and Deny signs the device-bound denial; the pending query is
 * signed before the prompt, and Cancel and Unavailable produce no decision
 * signature. It works offline against either `HandoffAuthority` or the pinned
 * client and reads current enrollment.
 */
export class HandoffDeviceFlow {
  private readonly channel: HandoffDeviceChannel;
  private readonly device: HandoffDeviceSigner;
  private readonly confirmation: HandoffDeviceConfirmation;
  private readonly now: () => number;

  constructor(options: HandoffDeviceFlowOptions) {
    this.channel = options.channel;
    this.device = options.device;
    this.confirmation = options.confirmation;
    this.now = options.now ?? Date.now;
  }

  /** Pending views for this enrolled device now, signed with the polling capability alone. */
  async pending(): Promise<HandoffApprovalsAnswer> {
    const at = this.now();
    const signature = await this.device.signQuery(handoffApprovalsMessage(this.device.device, at));
    return this.channel.approvals({ device: this.device.device, at, signature });
  }

  /**
   * Resolve the selected request from current authoritative pending views, keep
   * one private snapshot of that exact use, present it to the confirmation
   * boundary and act only on its explicit choice. A caller-held view object is
   * read once for its request id and never reread after the prompt.
   */
  async confirm(selection: HandoffApprovalView | string): Promise<HandoffDecisionAnswer> {
    const request = typeof selection === "string" ? selection : selection.request;
    const pending = await this.pending();
    if (pending.state !== "views") {
      const why = pending.state === "refused" ? "decision" : pending.state;
      return { state: "refused", why };
    }
    const selected = pending.views.find((one) => one.request === request);
    if (!selected) return { state: "refused", why: "not-waiting" };
    const view: HandoffApprovalView = { ...selected };
    const prompt: HandoffConfirmationPrompt = {
      authority: view.authority,
      request: view.request,
      digest: view.digest,
      home: view.home,
      owner: view.owner,
      task: view.task,
      caller: view.caller,
      reason: view.reason,
      alias: view.alias,
      aliasRevision: view.aliasRevision,
      operation: view.operation,
      destination: view.destination,
      requestedAt: view.requestedAt,
      expiresAt: view.expiresAt,
    };
    let choice: HandoffConfirmationChoice;
    try {
      choice = await this.confirmation.present(prompt);
    } catch {
      return { state: "refused", why: "unavailable" };
    }
    if (choice === "cancel") return { state: "refused", why: "cancelled" };
    if (choice === "unavailable") return { state: "refused", why: "unavailable" };
    if (choice === "deny") {
      const at = this.now();
      const signature = await this.device.signDecision(
        handoffDenyMessage(
          this.device.device,
          this.device.generation,
          view.request,
          view.digest,
          at,
        ),
      );
      return this.channel.deny({
        device: this.device.device,
        generation: this.device.generation,
        request: view.request,
        digest: view.digest,
        at,
        signature,
      });
    }
    if (choice !== "allow") return { state: "refused", why: "decision" };
    const signature = await this.device.signDecision(
      decisionMessage({
        home: view.authority,
        device: this.device.device,
        generation: this.device.generation,
        request: view.request,
        digest: view.digest,
        nonce: view.nonce,
        expires: view.expiresAt,
      }),
    );
    return this.channel.approve(view.request, {
      kind: "remote",
      device: this.device.device,
      generation: this.device.generation,
      nonce: view.nonce,
      signature,
    });
  }
}

/** Read current enrolled devices live from the existing protected Secrets owner. */
export function handoffDevicesFromProtected(owner: {
  authority(): Authority | undefined;
}): HandoffDeviceDirectory {
  return () => owner.authority()?.devices ?? [];
}
