import type { HandoffApprovalView, HandoffDecisionAnswer } from "@shared/handoff";
import { handoffApprovalsMessage } from "@shared/handoff";
import { decisionMessage, type RemoteDecision } from "./approvals";
import type { Authority } from "./authority";
import type {
  HandoffApprovalsAnswer,
  HandoffApprovalsQuery,
  HandoffDeviceDirectory,
} from "./handoffAuthority";

/** What one authenticated device uses to read its views and confirm or deny one use. */
export type HandoffDeviceChannel = {
  approvals(query: HandoffApprovalsQuery): Promise<HandoffApprovalsAnswer>;
  approve(request: string, decision: RemoteDecision): Promise<HandoffDecisionAnswer>;
  deny(request: string): Promise<HandoffDecisionAnswer>;
};

/** A device's own signer over the same messages the existing protected device flow signs. */
export type HandoffDeviceSigner = {
  device: string;
  generation: number;
  sign(message: string): string | Promise<string>;
};

/**
 * The device side of the protected handoff (docs/secrets.md, "Protected
 * approval handoff"): an Infinitary device with an enrolled approval key
 * reads pending views with its signed query, confirms one with the existing
 * one-use `decisionMessage` signature, or denies it without granting anything.
 * It works offline against either `HandoffAuthority` or the pinned client, and
 * every call reads the current enrollment rather than a snapshot.
 */
export class HandoffDeviceFlow {
  constructor(
    private readonly channel: HandoffDeviceChannel,
    private readonly device: HandoffDeviceSigner,
    private readonly now: () => number = Date.now,
  ) {}

  /** Pending views for this enrolled device now. */
  async pending(): Promise<HandoffApprovalsAnswer> {
    const at = this.now();
    const signature = await this.device.sign(handoffApprovalsMessage(this.device.device, at));
    return this.channel.approvals({ device: this.device.device, at, signature });
  }

  /** Confirm one exact view with a fresh one-use signature. */
  async allow(view: HandoffApprovalView): Promise<HandoffDecisionAnswer> {
    const signature = await this.device.sign(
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

  /** Deny a request; like the existing protected flow, a denial needs no key and grants nothing. */
  deny(request: string): Promise<HandoffDecisionAnswer> {
    return this.channel.deny(request);
  }
}

/** Read current enrolled devices live from the existing protected Secrets owner. */
export function handoffDevicesFromProtected(owner: {
  authority(): Authority | undefined;
}): HandoffDeviceDirectory {
  return () => owner.authority()?.devices ?? [];
}
