import type postgres from "postgres";

import {
  createAutomaticPublicationReadinessReport,
  standingOperatorPolicyId,
  type AutomaticPublicationReadinessReport
} from "./automatic-publication-readiness.js";
import { createAutomaticReviewManifest } from
  "./automatic-review-manifest.js";
import {
  validateStructuredRuleCorpus,
  type StructuredRuleCorpus
} from "./structured-rule-corpus.js";
import { PostgresAutomaticPublicationContextRepository } from
  "../repositories/postgres-automatic-publication-context.js";
import { PostgresOfferPublisher } from
  "../repositories/postgres-offer-publisher.js";
import { PostgresReviewQueueRepository } from
  "../repositories/postgres-review-queue.js";
import {
  executeReviewManifest,
  type ReviewAudit,
  type ReviewWorkflowMode
} from "../operations/review-workflow.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

export type AutomaticStructuredPublicationResult = Readonly<{
  schema_version: "automatic-structured-publication/v1";
  mode: ReviewWorkflowMode;
  evaluated_at: string;
  readiness: AutomaticPublicationReadinessReport["publication"];
  counts: {
    sources: number;
    queue_entries: number;
    publish: number;
    unpublished: number;
  };
  source_audits: readonly ReviewAudit[];
}>;

function fail(code: string): never {
  throw new Error(`automatic_structured_publication_${code}`);
}

function sourceRuns(corpus: StructuredRuleCorpus): readonly {
  source_id: string;
  run_id: string;
}[] {
  const runs = new Map<string, string>();
  for (const record of corpus.records) {
    const current = runs.get(record.binding.source_id);
    if (current !== undefined && current !== record.binding.run_id) {
      return fail("multiple_runs_per_source");
    }
    runs.set(record.binding.source_id, record.binding.run_id);
  }
  return [...runs].map(([source_id, run_id]) => ({ source_id, run_id }))
    .sort((left, right) => left.source_id.localeCompare(right.source_id));
}

async function databaseClock(sql: PostgresConnection): Promise<string> {
  const rows = await sql<{ now: Date | string }[]>`
    SELECT clock_timestamp() AS now
  `;
  const parsed = new Date(rows[0]?.now ?? Number.NaN);
  if (!Number.isFinite(parsed.getTime())) return fail("database_clock_invalid");
  return parsed.toISOString();
}

async function executeInConnection(
  sql: PostgresConnection,
  input: Readonly<{
    corpus_candidate: unknown;
    policy_candidate: unknown;
    corpus_file_sha256: string;
    mode: ReviewWorkflowMode;
  }>
): Promise<AutomaticStructuredPublicationResult> {
  const evaluatedAt = await databaseClock(sql);
  const readiness = createAutomaticPublicationReadinessReport(
    input.corpus_candidate,
    input.policy_candidate,
    {
      evaluated_at: evaluatedAt,
      corpus_file_sha256: input.corpus_file_sha256
    }
  );
  if (readiness.publication.state !== "ready_for_database_apply") {
    return fail("readiness_blocked");
  }
  const corpus = validateStructuredRuleCorpus(input.corpus_candidate);
  const policyId = standingOperatorPolicyId(input.policy_candidate);
  const sourceAudits: ReviewAudit[] = [];
  const queueRepository = new PostgresReviewQueueRepository(sql);
  const contextRepository =
    new PostgresAutomaticPublicationContextRepository(sql);
  for (const sourceRun of sourceRuns(corpus)) {
    const queue = await queueRepository.export(
      sourceRun.source_id,
      sourceRun.run_id
    );
    const manifest = createAutomaticReviewManifest({
      corpus,
      queue,
      campaign_identities: await contextRepository.campaignIdentities(
        sourceRun.source_id,
        sourceRun.run_id
      ),
      published_rule_identities: await contextRepository.publishedRuleIdentities(
        sourceRun.source_id,
        sourceRun.run_id
      ),
      policy_id: policyId,
      reviewed_at: evaluatedAt
    });
    const audit = await executeReviewManifest(queue, manifest, {
      mode: input.mode,
      now: () => new Date(evaluatedAt),
      publication_port: input.mode === "apply"
        ? new PostgresOfferPublisher(sql)
        : {
            async publish() {
              return fail("dry_run_write_attempt");
            }
          }
    });
    if (
      input.mode === "apply" && audit.decisions.some((decision) =>
        decision.decision === "publish" && decision.outcome !== "published"
      )
    ) return fail("publisher_quarantined");
    sourceAudits.push(audit);
  }
  const publish = sourceAudits.reduce((sum, audit) =>
    sum + audit.counts.publish, 0
  );
  const queueEntries = sourceAudits.reduce((sum, audit) =>
    sum + audit.counts.total, 0
  );
  if (publish > readiness.publication.eligible_record_count) {
    return fail("eligible_count_mismatch");
  }
  return {
    schema_version: "automatic-structured-publication/v1",
    mode: input.mode,
    evaluated_at: evaluatedAt,
    readiness: readiness.publication,
    counts: {
      sources: sourceAudits.length,
      queue_entries: queueEntries,
      publish,
      unpublished: queueEntries - publish
    },
    source_audits: sourceAudits
  };
}

export async function executeAutomaticStructuredPublication(
  connection: PostgresConnection,
  input: Readonly<{
    corpus_candidate: unknown;
    policy_candidate: unknown;
    corpus_file_sha256: string;
    mode: ReviewWorkflowMode;
  }>
): Promise<AutomaticStructuredPublicationResult> {
  if ("begin" in connection) {
    if (input.mode === "apply") {
      const result: unknown = await connection.begin(
        "isolation level serializable",
        async (transaction) => await executeInConnection(transaction, input)
      );
      return result as AutomaticStructuredPublicationResult;
    }
    const result: unknown = await connection.begin(
      "isolation level repeatable read read only",
      async (transaction) => await executeInConnection(transaction, input)
    );
    return result as AutomaticStructuredPublicationResult;
  }
  return await executeInConnection(connection, input);
}
