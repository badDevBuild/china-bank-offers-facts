import {
  createPrivateKey,
  createPublicKey,
  sign as signDetached,
  verify as verifyDetached
} from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "./search-normalization.js";

const ManifestHashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const SourceManifestSignatureSchema = z.object({
  algorithm: z.literal("ed25519"),
  value: z.string().min(1)
}).strict();

export type SourceManifestSignature = z.infer<
  typeof SourceManifestSignatureSchema
>;

function message(manifestHash: string): Buffer {
  return Buffer.from(canonicalJson({
    schema_version: "source-offer-manifest-signature/v1",
    manifest_hash: ManifestHashSchema.parse(manifestHash)
  }));
}

function normalizedPem(value: string): string {
  const normalized = value.replace(/\\n/gu, "\n").trim();
  if (normalized === "") throw new Error("source_manifest_signing_key_missing");
  return normalized;
}

export function signSourceManifestHash(
  manifestHash: string,
  privateKeyPem: string
): SourceManifestSignature {
  const key = createPrivateKey(normalizedPem(privateKeyPem));
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("source_manifest_signing_key_invalid");
  }
  return {
    algorithm: "ed25519",
    value: signDetached(null, message(manifestHash), key).toString("base64")
  };
}

export function verifySourceManifestHashSignature(
  manifestHash: string,
  rawSignature: unknown,
  publicKeyPem: string
): boolean {
  const signature = SourceManifestSignatureSchema.parse(rawSignature);
  const decoded = Buffer.from(signature.value, "base64");
  if (decoded.length !== 64 || decoded.toString("base64") !== signature.value) {
    throw new Error("source_manifest_signature_invalid");
  }
  const key = createPublicKey(normalizedPem(publicKeyPem));
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("source_manifest_verification_key_invalid");
  }
  return verifyDetached(null, message(manifestHash), key, decoded);
}
