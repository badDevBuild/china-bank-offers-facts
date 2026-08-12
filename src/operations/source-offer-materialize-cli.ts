import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { materializeSourceOfferDocuments } from
  "../application/source-offer-materialization.js";
import {
  SourceManifestSignatureSchema,
  verifySourceManifestHashSignature
} from "../domain/source-manifest-signature.js";

function requiredArg(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  const value = index < 0 ? undefined : args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    throw new Error(`source_offer_materialize_${flag.slice(2)}_required`);
  }
  return value;
}

export async function runSourceOfferMaterializeCli(
  args: readonly string[] = process.argv.slice(2)
): Promise<void> {
  const manifestPath = resolve(requiredArg(args, "--manifest"));
  const outputPath = resolve(requiredArg(args, "--output"));
  const sourceRoot = dirname(manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  const sourceManifestHash = (manifest as Record<string, unknown>)["manifest_hash"];
  const sourceManifestSignature = SourceManifestSignatureSchema.parse(
    (manifest as Record<string, unknown>)["signature"]
  );
  if (
    typeof sourceManifestHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(sourceManifestHash)
  ) {
    throw new Error("source_offer_materialize_manifest_hash_invalid");
  }
  const publicKey = process.env["SOURCE_MANIFEST_PUBLIC_KEY_PEM"];
  if (publicKey === undefined) {
    throw new Error("source_offer_materialize_verification_key_required");
  }
  if (!verifySourceManifestHashSignature(
    sourceManifestHash,
    sourceManifestSignature,
    publicKey
  )) {
    throw new Error("source_offer_materialize_manifest_signature_invalid");
  }
  const materialization = await materializeSourceOfferDocuments(
    manifest,
    async (sourcePath) => {
      const resolved = resolve(sourceRoot, sourcePath);
      const pathFromRoot = relative(sourceRoot, resolved);
      if (pathFromRoot.startsWith("..") || pathFromRoot.includes("/../")) {
        throw new Error("source_offer_materialize_source_path_outside_manifest");
      }
      return await readFile(resolved, "utf8");
    }
  );
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify({
    schema_version: "source-offer-materialization/v1",
    generated_at: new Date().toISOString(),
    source_manifest_hash: sourceManifestHash,
    source_manifest_signature: sourceManifestSignature,
    tombstones: [],
    ...materialization
  }, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  process.stdout.write(`${JSON.stringify({
    output: outputPath,
    document_count: materialization.documents.length,
    omitted_count: materialization.omitted.length
  })}\n`);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await runSourceOfferMaterializeCli();
}
