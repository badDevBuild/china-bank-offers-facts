import { createHash, randomUUID } from "node:crypto";

import type postgres from "postgres";
import { z } from "zod";

import {
  SourceOfferDocumentSchema,
  assertSourceOfferDocumentIntegrity,
  type SourceOfferDocument
} from "../domain/source-offer-document.js";
import type { SourceDocumentBankSummary } from
  "../domain/bank-capability.js";
import {
  deriveOfficialRemovalTombstones,
  deriveStableIdentityMigrationTombstones,
  evaluateSourceOfferGenerationChange,
  type SourceOfferTombstone
} from "../domain/source-offer-generation.js";
import { canonicalJson } from "../domain/search-normalization.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

type SourceOfferDocumentRow = Readonly<{
  document_id: string;
  bank_code: string;
  title: string;
  official_url: string;
  source_document_url: string;
  fetched_at: Date;
  content_hash: string;
  content_modality: string;
  text_completeness: string;
  official_text: string | null;
  source_resources: unknown;
  activity_windows: unknown;
  tags: unknown;
}>;

type SourceOfferBankSummaryRow = Readonly<{
  bank_code: string;
  data_as_of: Date;
  source_ids: string[];
  document_count: number;
  max_data_age_hours: number | string;
}>;

type ActiveGenerationRow = Readonly<{
  generation_id: string;
  manifest_hash: string;
  generated_at: Date;
  document_count: number;
  actual_document_count: number;
  omission_count: number;
  oldest_fetched_at: Date;
  newest_fetched_at: Date;
  bank_summary: unknown;
}>;

export type SourceOfferDocumentMaterialization = z.input<
  typeof SourceOfferDocumentSchema
> & Readonly<{
  document_key: string;
  snapshot_id: string;
  source_id: string;
}>;

export type SourceOfferGenerationPublication = Readonly<{
  generation_id: string;
  manifest_hash: string;
  artifact_hash: string;
  generated_at: string;
  omission_count: number;
  tombstones: readonly SourceOfferTombstone[];
  max_absolute_loss: number;
  max_loss_ratio: number;
  allow_official_removal_tombstones?: boolean;
  documents: readonly SourceOfferDocumentMaterialization[];
}>;

export type SourceOfferGenerationPublicationResult = Readonly<{
  generation_id: string;
  previous_generation_id: string | null;
}>;

function validateMaterialization(
  raw: SourceOfferDocumentMaterialization
): SourceOfferDocument & Readonly<{
  document_key: string;
  snapshot_id: string;
  source_id: string;
}> {
  const { document_key, snapshot_id, source_id, ...rawDocument } = raw;
  const document = SourceOfferDocumentSchema.parse(rawDocument);
  assertSourceOfferDocumentIntegrity(document);
  if (raw.document_key.trim() === "" || raw.source_id.trim() === "") {
    throw new Error("source_offer_document_materialization_identity_invalid");
  }
  if (!/^[0-9a-f-]{36}$/iu.test(raw.snapshot_id)) {
    throw new Error("source_offer_document_materialization_snapshot_invalid");
  }
  return {
    document_key,
    snapshot_id,
    source_id,
    ...document
  };
}

async function inSerializable<T>(
  connection: PostgresConnection,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    return await connection.begin("isolation level serializable", operation) as T;
  }
  return await operation(connection);
}

export class PostgresSourceOfferDocuments {
  readonly #sql: PostgresConnection;

  constructor(sql: PostgresConnection) {
    this.#sql = sql;
  }

  async replaceAll(
    rawDocuments: readonly SourceOfferDocumentMaterialization[]
  ): Promise<SourceOfferGenerationPublicationResult> {
    const material = canonicalJson(rawDocuments);
    const hash = `sha256:${createHash("sha256").update(material).digest("hex")}`;
    return await this.#publishGeneration({
      generation_id: randomUUID(),
      manifest_hash: hash,
      artifact_hash: hash,
      generated_at: new Date().toISOString(),
      omission_count: 0,
      tombstones: [],
      max_absolute_loss: Number.MAX_SAFE_INTEGER,
      max_loss_ratio: 1,
      documents: rawDocuments
    }, true);
  }

  async publishGeneration(
    input: SourceOfferGenerationPublication
  ): Promise<SourceOfferGenerationPublicationResult> {
    return await this.#publishGeneration(input, false);
  }

  async #publishGeneration(
    input: SourceOfferGenerationPublication,
    compatibilityReplace: boolean
  ): Promise<SourceOfferGenerationPublicationResult> {
    if (input.documents.length === 0) {
      throw new Error("source_offer_document_materialization_empty");
    }
    const documents = input.documents.map(validateMaterialization);
    const keys = documents.map((document) =>
      `${document.source_id}\u0000${document.document_key}`
    );
    if (new Set(keys).size !== keys.length) {
      throw new Error("source_offer_document_materialization_duplicate_key");
    }
    return await inSerializable(this.#sql, async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(hashtext('source_offer_generation'))`;
      const current = await transaction<Array<{
        generation_id: string;
        source_id: string;
        document_key: string;
        source_document_url: string;
      }>>`
        SELECT documents.generation_id, documents.source_id, documents.document_key,
          documents.source_document_url
        FROM source_offer_documents AS documents
        JOIN source_offer_generations AS generation
          ON generation.generation_id = documents.generation_id
        WHERE generation.status = 'active'
        ORDER BY documents.source_id, documents.document_key
      `;
      const candidate = documents.map((document) => ({
        source_id: document.source_id,
        document_key: document.document_key,
        source_document_url: document.source_document_url
      }));
      const removed = current.filter((document) =>
        !keys.includes(`${document.source_id}\u0000${document.document_key}`)
      );
      const configuredTombstones = compatibilityReplace
        ? removed.map((document) => ({
            source_id: document.source_id,
            document_key: document.document_key,
            reason: "official_replaced" as const
          }))
        : input.tombstones;
      const migrationTombstones = compatibilityReplace
        ? []
        : deriveStableIdentityMigrationTombstones({ current, candidate });
      const officialRemovalTombstones =
        !compatibilityReplace && input.allow_official_removal_tombstones === true
          ? deriveOfficialRemovalTombstones({ current, candidate })
          : [];
      const tombstones = [...configuredTombstones];
      const tombstoneKeys = new Set(tombstones.map((tombstone) =>
        `${tombstone.source_id}\u0000${tombstone.document_key}`
      ));
      for (const tombstone of [
        ...migrationTombstones,
        ...officialRemovalTombstones
      ]) {
        const key = `${tombstone.source_id}\u0000${tombstone.document_key}`;
        if (!tombstoneKeys.has(key)) {
          tombstones.push(tombstone);
          tombstoneKeys.add(key);
        }
      }
      evaluateSourceOfferGenerationChange({
        current,
        candidate,
        tombstones,
        max_absolute_loss: input.max_absolute_loss,
        max_loss_ratio: input.max_loss_ratio
      });
      const bankSummary = [...new Set(documents.map((document) =>
        document.bank_code
      ))].sort().map((bankCode) => {
        const bankDocuments = documents.filter((document) =>
          document.bank_code === bankCode
        );
        const fetched = bankDocuments.map((document) => document.fetched_at).sort();
        return {
          bank_code: bankCode,
          document_count: bankDocuments.length,
          oldest_fetched_at: fetched[0],
          newest_fetched_at: fetched.at(-1)
        };
      });
      await transaction`
        INSERT INTO source_offer_generations (
          generation_id, manifest_hash, artifact_hash, generated_at, status,
          document_count, omission_count, bank_summary, tombstones
        ) VALUES (
          ${input.generation_id}, ${input.manifest_hash}, ${input.artifact_hash},
          ${input.generated_at}, 'staged', ${documents.length},
          ${input.omission_count}, ${transaction.json(bankSummary)},
          ${transaction.json(tombstones)}
        )
      `;
      const documentPayload = documents.map((document) => ({
        generation_id: input.generation_id,
        document_id: document.document_id,
        document_key: document.document_key,
        snapshot_id: document.snapshot_id,
        source_id: document.source_id,
        bank_code: document.bank_code,
        title: document.title,
        official_url: document.official_url,
        source_document_url: document.source_document_url,
        fetched_at: document.fetched_at,
        content_hash: document.content_hash,
        content_modality: document.content_modality,
        text_completeness: document.text_completeness,
        official_text: document.official_text,
        source_resources: document.source_resources,
        activity_windows: document.activity_windows,
        tags: document.tags
      }));
      const insertedRows = await transaction<{ inserted_count: number }[]>`
        WITH document_rows AS (
          SELECT value AS document
          FROM jsonb_array_elements(
            ${transaction.json(documentPayload)}::jsonb
          )
        ), inserted AS (
          INSERT INTO source_offer_documents (
            generation_id, document_id, document_key, snapshot_id, source_id,
            bank_code, title, official_url, source_document_url, fetched_at,
            content_hash, content_modality, text_completeness, official_text,
            source_resources, activity_windows, tags
          )
          SELECT
            (document->>'generation_id')::uuid,
            (document->>'document_id')::uuid,
            document->>'document_key',
            (document->>'snapshot_id')::uuid,
            document->>'source_id',
            document->>'bank_code',
            document->>'title',
            document->>'official_url',
            document->>'source_document_url',
            (document->>'fetched_at')::timestamptz,
            document->>'content_hash',
            document->>'content_modality',
            document->>'text_completeness',
            document->>'official_text',
            document->'source_resources',
            document->'activity_windows',
            document->'tags'
          FROM document_rows
          RETURNING 1
        )
        SELECT count(*)::int AS inserted_count FROM inserted
      `;
      if (insertedRows[0]?.inserted_count !== documents.length) {
        throw new Error(
          "source_offer_document_batch_insert_count_mismatch"
        );
      }
      await transaction`
        UPDATE source_offer_generations
        SET status = 'retired', retired_at = now()
        WHERE status = 'active'
      `;
      await transaction`
        UPDATE source_offer_generations
        SET status = 'active', activated_at = now()
        WHERE generation_id = ${input.generation_id} AND status = 'staged'
      `;
      return {
        generation_id: input.generation_id,
        previous_generation_id: current[0]?.generation_id ?? null
      };
    });
  }

  async restorePreviousGeneration(input: Readonly<{
    failed_generation_id: string;
    previous_generation_id: string;
  }>): Promise<Readonly<{
    active_generation_id: string;
    retired_generation_id: string;
  }>> {
    if (input.failed_generation_id === input.previous_generation_id) {
      throw new Error("source_offer_generation_restore_identity_invalid");
    }
    return await inSerializable(this.#sql, async (transaction) => {
      await transaction`SELECT pg_advisory_xact_lock(hashtext('source_offer_generation'))`;
      const active = await transaction<{ generation_id: string }[]>`
        SELECT generation_id
        FROM source_offer_generations
        WHERE status = 'active'
        FOR UPDATE
      `;
      if (active[0]?.generation_id !== input.failed_generation_id) {
        throw new Error("source_offer_generation_restore_active_mismatch");
      }
      const previous = await transaction<{ generation_id: string }[]>`
        SELECT generation_id
        FROM source_offer_generations
        WHERE generation_id = ${input.previous_generation_id}
          AND status = 'retired'
        FOR UPDATE
      `;
      if (previous[0]?.generation_id !== input.previous_generation_id) {
        throw new Error("source_offer_generation_restore_previous_unavailable");
      }
      await transaction`
        UPDATE source_offer_generations
        SET status = 'retired', retired_at = now()
        WHERE generation_id = ${input.failed_generation_id}
          AND status = 'active'
      `;
      await transaction`
        UPDATE source_offer_generations
        SET status = 'active', retired_at = NULL
        WHERE generation_id = ${input.previous_generation_id}
          AND status = 'retired'
      `;
      return {
        active_generation_id: input.previous_generation_id,
        retired_generation_id: input.failed_generation_id
      };
    });
  }

  async listByBank(bankCode: string): Promise<readonly SourceOfferDocument[]> {
    const normalizedBankCode = bankCode.toUpperCase();
    const rows = await this.#sql<SourceOfferDocumentRow[]>`
      SELECT
        document_id,
        bank_code,
        title,
        official_url,
        source_document_url,
        fetched_at,
        content_hash,
        content_modality,
        text_completeness,
        official_text,
        source_resources,
        activity_windows,
        tags
      FROM source_offer_documents
      JOIN source_offer_generations AS generation
        ON generation.generation_id = source_offer_documents.generation_id
      WHERE bank_code = ${normalizedBankCode} AND generation.status = 'active'
      ORDER BY fetched_at DESC, document_id ASC
    `;
    return rows.map((row) => {
      const document = SourceOfferDocumentSchema.parse({
        ...row,
        fetched_at: row.fetched_at.toISOString()
      });
      assertSourceOfferDocumentIntegrity(document);
      return document;
    });
  }

  async listBankSummaries(): Promise<readonly SourceDocumentBankSummary[]> {
    const rows = await this.#sql<SourceOfferBankSummaryRow[]>`
      SELECT
        documents.bank_code,
        max(documents.fetched_at) AS data_as_of,
        array_agg(
          DISTINCT documents.source_id ORDER BY documents.source_id
        ) AS source_ids,
        count(*)::int AS document_count,
        min(registry.max_data_age_hours) AS max_data_age_hours
      FROM source_offer_documents AS documents
      JOIN source_offer_generations AS generation
        ON generation.generation_id = documents.generation_id
      JOIN source_registry AS registry
        ON registry.source_id = documents.source_id
      WHERE generation.status = 'active'
      GROUP BY documents.bank_code
      ORDER BY documents.bank_code
    `;
    return rows.map((row) => ({
      bank_code: row.bank_code,
      data_as_of: row.data_as_of.toISOString(),
      source_ids: row.source_ids,
      document_count: row.document_count,
      max_data_age_hours: Number(row.max_data_age_hours)
    }));
  }

  async getActiveGenerationStatus() {
    const rows = await this.#sql<ActiveGenerationRow[]>`
      SELECT
        generation.generation_id,
        generation.manifest_hash,
        generation.generated_at,
        generation.document_count,
        count(*)::integer AS actual_document_count,
        generation.omission_count,
        min(documents.fetched_at) AS oldest_fetched_at,
        max(documents.fetched_at) AS newest_fetched_at,
        generation.bank_summary
      FROM source_offer_generations AS generation
      JOIN source_offer_documents AS documents
        ON documents.generation_id = generation.generation_id
      WHERE generation.status = 'active'
      GROUP BY generation.generation_id
    `;
    const row = rows[0];
    if (row === undefined) return null;
    if (row.document_count !== row.actual_document_count) {
      throw new Error("source_offer_generation_document_count_mismatch");
    }
    const bankSummary = z.array(z.object({
      bank_code: z.string().min(1),
      document_count: z.number().int().positive(),
      oldest_fetched_at: z.union([z.string(), z.date()]),
      newest_fetched_at: z.union([z.string(), z.date()])
    }).passthrough()).parse(row.bank_summary);
    return {
      generation_id: row.generation_id,
      manifest_hash: row.manifest_hash,
      generated_at: row.generated_at.toISOString(),
      document_count: row.document_count,
      omission_count: row.omission_count,
      oldest_fetched_at: row.oldest_fetched_at.toISOString(),
      newest_fetched_at: row.newest_fetched_at.toISOString(),
      banks: bankSummary.map((bank) => ({
        bank_code: bank.bank_code,
        document_count: bank.document_count,
        oldest_fetched_at: new Date(bank.oldest_fetched_at).toISOString(),
        newest_fetched_at: new Date(bank.newest_fetched_at).toISOString()
      }))
    };
  }
}
