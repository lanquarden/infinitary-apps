import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  constants as cryptoConstants,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { approvalKey } from "./approvals";

/** DER SPKI, base64, of a P-256 key: caller homes, the broker and the authority's own signing key. */
export function validP256PublicKey(publicKey: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    return (
      key.asymmetricKeyType === "ec" &&
      key.asymmetricKeyDetails?.namedCurve === "prime256v1" &&
      key.export({ type: "spki", format: "der" }).toString("base64") === publicKey
    );
  } catch {
    return false;
  }
}

/** A fresh P-256 signing pair, PKCS#8 and SPKI DER in base64. */
export function generateP256(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

export function signP256(privateKey: string, message: string): string {
  return sign("sha256", Buffer.from(message), {
    key: createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" }),
    dsaEncoding: "der",
  }).toString("base64");
}

export function verifyP256(publicKey: string, message: string, signature: string): boolean {
  if (!validP256PublicKey(publicKey)) return false;
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    return verify(
      "sha256",
      Buffer.from(message),
      { key, dsaEncoding: "der" },
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** Verify a message under an enrolled device key, P-256 or Windows Hello's RSA-2048. */
export function verifyDeviceMessage(
  publicKey: string,
  message: string,
  signature: string,
): boolean {
  const key = approvalKey(publicKey);
  if (!key) return false;
  try {
    return verify(
      "sha256",
      Buffer.from(message),
      key.asymmetricKeyType === "rsa"
        ? { key, padding: cryptoConstants.RSA_PKCS1_PADDING }
        : { key, dsaEncoding: "der" },
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

export type SealedBytes = { iv: string; tag: string; data: string };

/** AES-256-GCM under a root-derived subkey, with the purpose in the additional data. */
export function sealBytes(key: Buffer, plaintext: Buffer, aad: string): SealedBytes {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

export function openSealedBytes(key: Buffer, sealed: SealedBytes, aad: string): Buffer | undefined {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
  } catch {
    return undefined;
  }
}
