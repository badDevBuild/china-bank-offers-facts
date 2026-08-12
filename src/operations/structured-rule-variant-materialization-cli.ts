import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { verifyOperatorReleaseDecisionBinding } from
  "../application/automatic-publication-readiness.js";
import { createStructuredRuleVariantPlan } from
  "../application/structured-rule-variants.js";
import { PostgresStructuredRuleVariantRepository } from
  "../repositories/postgres-structured-rule-variants.js";

type CliArgs = Readonly<{
  corpus_path: string;
  decision_path: string;
  apply: boolean;
}>;

function fail(code: string): never {
  throw new Error(`structured_rule_variant_${code}`);
}

export function parseStructuredRuleVariantCliArgs(
  rawArgs: readonly string[]
): CliArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  let corpusPath: string | undefined;
  let decisionPath: string | undefined;
  let apply = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--apply") {
      if (apply) return fail("cli_duplicate_flag");
      apply = true;
      continue;
    }
    if (flag !== "--corpus" && flag !== "--decision") {
      return fail("cli_unknown_flag");
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--") || value.trim() === "") {
      return fail("cli_flag_value_required");
    }
    if (flag === "--corpus") {
      if (corpusPath !== undefined) return fail("cli_duplicate_flag");
      corpusPath = value.trim();
    } else {
      if (decisionPath !== undefined) return fail("cli_duplicate_flag");
      decisionPath = value.trim();
    }
    index += 1;
  }
  if (corpusPath === undefined || decisionPath === undefined) {
    return fail("cli_required_flag_missing");
  }
  return { corpus_path: corpusPath, decision_path: decisionPath, apply };
}

async function readJson(path: string): Promise<{
  candidate: unknown;
  sha256: string;
}> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 128 * 1024 * 1024 || !absolute.endsWith(".json")
  ) return fail("cli_input_unsafe");
  const bytes = await readFile(absolute);
  let candidate: unknown;
  try {
    candidate = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return fail("cli_input_invalid");
  }
  return {
    candidate,
    sha256: createHash("sha256").update(bytes).digest("hex")
  };
}

function databaseUrl(): string {
  const value = process.env.DATABASE_URL?.trim();
  if (value === undefined || value === "") return fail("database_url_required");
  return value;
}

async function main(): Promise<void> {
  const args = parseStructuredRuleVariantCliArgs(process.argv.slice(2));
  const [corpus, decision] = await Promise.all([
    readJson(args.corpus_path),
    readJson(args.decision_path)
  ]);
  const binding = verifyOperatorReleaseDecisionBinding(
    corpus.candidate,
    decision.candidate,
    corpus.sha256
  );
  if (!binding.bound) return fail("operator_decision_binding_failed");
  const plan = createStructuredRuleVariantPlan(corpus.candidate);
  if (!args.apply) {
    process.stdout.write(`${JSON.stringify({
      result: "dry_run",
      operator_decision: binding,
      plan
    }, null, 2)}\n`);
    return;
  }

  const database = postgres(databaseUrl(), {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(
      loadDatabasePoolMode(process.env)
    ),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_variant_materialization",
      statement_timeout: 30_000
    }
  });
  try {
    const result = await new PostgresStructuredRuleVariantRepository(database)
      .materialize(plan, {
        corpus_file_sha256: corpus.sha256,
        operator_decision_file_sha256: decision.sha256
      });
    process.stdout.write(`${JSON.stringify({ result: "success", ...result })}\n`);
  } finally {
    await database.end({ timeout: 5 });
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    result: "failed",
    error_code: error instanceof Error &&
      /^structured_rule_variant_[a-z0-9_]+$/u.test(error.message)
      ? error.message
      : "structured_rule_variant_cli_failed"
  })}\n`);
  process.exitCode = 1;
});
