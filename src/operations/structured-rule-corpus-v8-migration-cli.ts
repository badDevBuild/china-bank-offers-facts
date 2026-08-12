import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename } from "node:fs/promises";
import { resolve } from "node:path";

import { migrateStructuredRuleCorpusV8 } from
  "../application/structured-rule-corpus-v8-migration.js";

function argument(flag: string): string {
  const matches = process.argv.slice(2)
    .map((value, index, values) => value === flag ? values[index + 1] : undefined)
    .filter((value): value is string => value !== undefined);
  if (matches.length !== 1 || matches[0]!.startsWith("--")) {
    throw new Error(`structured_rule_v8_migration_${flag.slice(2)}_required`);
  }
  return matches[0]!;
}

async function regularJsonFile(path: string): Promise<string> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 128 * 1024 * 1024 || !absolute.endsWith(".json")
  ) {
    throw new Error("structured_rule_v8_migration_input_unsafe");
  }
  return absolute;
}

async function main(): Promise<void> {
  const input = await regularJsonFile(argument("--input"));
  const output = resolve(argument("--output"));
  if (!output.endsWith(".json")) {
    throw new Error("structured_rule_v8_migration_output_unsafe");
  }
  const candidate = JSON.parse(await readFile(input, "utf8")) as unknown;
  const migrated = migrateStructuredRuleCorpusV8(candidate);
  const temporary = `${output}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(migrated, null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, output);
  process.stdout.write(`${JSON.stringify({
    schema_version: migrated.schema_version,
    corpus_hash: migrated.corpus_hash,
    records: migrated.records.length,
    output
  })}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    result: "failed",
    error_code: error instanceof Error
      ? error.message
      : "structured_rule_v8_migration_failed"
  })}\n`);
  process.exitCode = 1;
});
