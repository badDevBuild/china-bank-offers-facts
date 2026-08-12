import type postgres from "postgres";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

export type AutomaticPublicationCampaignIdentity = Readonly<{
  discovered_resource_id: string;
  official_activity_id: string | null;
  source_local_id: string | null;
  canonical_url: string;
}>;
export type AutomaticPublicationPublishedRuleIdentity = Readonly<{
  canonical_url: string;
  source_rule_key: string;
}>;

type Row = AutomaticPublicationCampaignIdentity & Readonly<{
  run_id: string;
  source_id: string;
}>;

export class PostgresAutomaticPublicationContextRepository {
  readonly #sql: PostgresQueryable;

  constructor(sql: PostgresQueryable) {
    this.#sql = sql;
  }

  async campaignIdentities(
    sourceId: string,
    runId: string
  ): Promise<readonly AutomaticPublicationCampaignIdentity[]> {
    const rows = await this.#sql<Row[]>`
      SELECT
        discovered_resource_id,
        official_activity_id,
        source_local_id,
        COALESCE(canonical_url, discovered_url) AS canonical_url,
        run_id,
        source_id
      FROM discovered_resources
      WHERE source_id = ${sourceId}
        AND run_id = ${runId}::uuid
      ORDER BY discovered_resource_id
    `;
    return rows.map((row) => {
      if (row.source_id !== sourceId || row.run_id !== runId) {
        throw new Error("automatic_publication_context_identity_mismatch");
      }
      return {
        discovered_resource_id: row.discovered_resource_id,
        official_activity_id: row.official_activity_id,
        source_local_id: row.source_local_id,
        canonical_url: new URL(row.canonical_url).toString()
      };
    });
  }

  async publishedRuleIdentities(
    sourceId: string,
    runId: string
  ): Promise<readonly AutomaticPublicationPublishedRuleIdentity[]> {
    const rows = await this.#sql<{
      canonical_url: string;
      source_rule_key: string;
      run_id: string;
      source_id: string;
    }[]>`
      SELECT
        COALESCE(resource.canonical_url, resource.discovered_url) AS canonical_url,
        atomic.source_rule_key,
        atomic.run_id,
        atomic.source_id
      FROM atomic_rule_dispositions AS atomic
      INNER JOIN discovered_resources AS resource
        ON resource.discovered_resource_id = atomic.discovered_resource_id
       AND resource.run_id = atomic.run_id
       AND resource.source_id = atomic.source_id
      WHERE atomic.source_id = ${sourceId}
        AND atomic.run_id = ${runId}::uuid
        AND atomic.state = 'published'
        AND atomic.source_rule_key IS NOT NULL
      ORDER BY resource.canonical_url, atomic.source_rule_key
    `;
    return rows.map((row) => {
      if (row.source_id !== sourceId || row.run_id !== runId) {
        throw new Error("automatic_publication_context_identity_mismatch");
      }
      return {
        canonical_url: new URL(row.canonical_url).toString(),
        source_rule_key: row.source_rule_key
      };
    });
  }
}
