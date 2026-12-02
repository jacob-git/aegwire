import {
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { canonicalizeJCS } from "./jcs.js";
import type { Signature } from "./types.js";

export interface Ed25519KeyPair {
  kid: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export function generateEd25519KeyPair(kid: string): Ed25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    kid,
    publicKeyPem: publicKey
      .export({ type: "spki", format: "pem" })
      .toString("utf8"),
    privateKeyPem: privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString("utf8"),
  };
}

export function signCanonicalBody(
  body: unknown,
  keyPair: Ed25519KeyPair
): Signature {
  const payload = Buffer.from(canonicalizeJCS(body), "utf8");
  const sigBytes = cryptoSign(null, payload, keyPair.privateKeyPem);
  return {
    alg: "Ed25519",
    kid: keyPair.kid,
    sig: sigBytes.toString("base64url"),
  };
}

export function verifyCanonicalBody(
  body: unknown,
  signature: Signature,
  publicKeyPem: string
): boolean {
  if (signature.alg !== "Ed25519" || !signature.sig) {
    return false;
  }
  try {
    const payload = Buffer.from(canonicalizeJCS(body), "utf8");
    const sigBytes = Buffer.from(signature.sig, "base64url");
    return cryptoVerify(null, payload, publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}
