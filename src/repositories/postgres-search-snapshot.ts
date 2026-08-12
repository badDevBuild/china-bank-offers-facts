import type postgres from "postgres";

import type {
  SearchReadPorts,
  SearchReadSnapshot
} from "../application/search-service.js";
import type { MerchantNormalizer } from "../domain/merchant-normalization.js";
import { PostgresCoverageProvider } from "./postgres-coverage.js";
import { PostgresOfferRepository } from "./postgres-offers.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

function readPorts(
  sql: PostgresQueryable,
  merchantNormalizer: MerchantNormalizer,
  now: () => Date
): SearchReadPorts {
  return {
    repository: new PostgresOfferRepository(sql, merchantNormalizer),
    coverage_provider: new PostgresCoverageProvider(sql, { now })
  };
}

/**
 * Keeps the coverage decision and offer page on one MVCC snapshot. When a
 * surrounding transaction is injected by a test/caller, that transaction is
 * reused instead of attempting an illegal nested BEGIN.
 */
export function createPostgresSearchReadSnapshot(
  sql: PostgresQueryable,
  merchantNormalizer: MerchantNormalizer,
  now: () => Date
): SearchReadSnapshot {
  if ("begin" in sql) {
    return {
      async run<T>(operation: (ports: SearchReadPorts) => Promise<T>): Promise<T> {
        const result: unknown = await sql.begin(
          "isolation level repeatable read read only",
          async (transaction) => await operation(readPorts(
            transaction,
            merchantNormalizer,
            now
          ))
        );
        return result as T;
      }
    };
  }

  return {
    async run<T>(operation: (ports: SearchReadPorts) => Promise<T>): Promise<T> {
      return await operation(readPorts(sql, merchantNormalizer, now));
    }
  };
}
