import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import postgres from "postgres";
import { createPublicClient, http } from "viem";
import { baseSepolia } from "viem/chains";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { loadCdpBazaarAcceptanceConfig } from
  "../config/cdp-bazaar-acceptance-config.js";
import type { CdpBazaarAcceptanceConfig } from
  "../config/cdp-bazaar-acceptance-config.js";
import { createWideHeaderFetch } from "../http/wide-header-fetch.js";
import {
  CdpPaidSettlementEvidenceSchema,
  runCdpBazaarAcceptance,
  type CdpBazaarAcceptanceOptions,
  type CdpSettlementVerifier
} from "./cdp-bazaar-acceptance.js";
import {
  CDP_SETTLEMENT_VERIFICATION_TIMEOUT_MS,
  createCdpProductionSettlementVerifier,
  type CdpSettlementLedgerRow
} from "./cdp-settlement-verifier.js";

type Environment = Readonly<Record<string, string | undefined>>;

export type CdpSettlementVerifierHandle = {
  readonly verify_settlement: CdpSettlementVerifier;
  readonly close: () => Promise<void>;
};

type CdpSettlementVerifierFactory = (
  config: CdpBazaarAcceptanceConfig
) => Promise<CdpSettlementVerifierHandle>;

export type CdpBazaarAcceptanceCliOptions = {
  readonly environment: Environment;
  readonly fetch: typeof globalThis.fetch;
  readonly now?: CdpBazaarAcceptanceOptions["now"];
  readonly monotonic_now?: CdpBazaarAcceptanceOptions["monotonic_now"];
  readonly sleep?: CdpBazaarAcceptanceOptions["sleep"];
  readonly read_settlement_evidence?: (path: string) => Promise<string>;
  readonly verify_settlement?: CdpSettlementVerifier;
  readonly create_settlement_verifier?: CdpSettlementVerifierFactory;
  readonly write_evidence: (path: string, contents: string) => Promise<void>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
};

type CancellableSettlementQuery<T> = PromiseLike<T> & {
  readonly cancel: () => void;
};

export async function awaitCancellableSettlementQuery<T>(
  pending: CancellableSettlementQuery<T>,
  signal: AbortSignal
): Promise<T> {
  let rejectAbort: ((reason: Error) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => {
    try {
      pending.cancel();
    } catch {
      // The shared verifier deadline remains authoritative if cancel races.
    } finally {
      rejectAbort?.(new Error("settlement_query_aborted"));
    }
  };
  if (signal.aborted) {
    abort();
  } else {
    signal.addEventListener("abort", abort, { once: true });
  }
  try {
    return await Promise.race([Promise.resolve(pending), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function runCdpBazaarAcceptanceCli(
  options: CdpBazaarAcceptanceCliOptions
): Promise<number> {
  let config;
  try {
    config = loadCdpBazaarAcceptanceConfig(options.environment);
  } catch {
    options.stderr(errorLine("invalid_acceptance_configuration"));
    return 2;
  }
  let verifierHandle: CdpSettlementVerifierHandle;
  try {
    verifierHandle = options.verify_settlement === undefined
      ? await (options.create_settlement_verifier ??
        createProductionSettlementVerifierHandle)(config)
      : {
        verify_settlement: options.verify_settlement,
        close: async () => undefined
      };
  } catch {
    options.stderr(errorLine("settlement_verifier_initialization_failed"));
    return 2;
  }

  let exitCode: number;
  let closeFailed = false;
  try {
    exitCode = await executeAcceptance(options, config, verifierHandle);
  } finally {
    try {
      await verifierHandle.close();
    } catch {
      closeFailed = true;
      options.stderr(errorLine("settlement_verifier_close_failed"));
    }
  }
  return closeFailed ? 2 : exitCode;
}

async function executeAcceptance(
  options: CdpBazaarAcceptanceCliOptions,
  config: CdpBazaarAcceptanceConfig,
  verifierHandle: CdpSettlementVerifierHandle
): Promise<number> {
  let settlementEvidence;
  try {
    const serialized = await (options.read_settlement_evidence ?? readEvidence)(
      config.settlement_evidence_path
    );
    settlementEvidence = CdpPaidSettlementEvidenceSchema.parse(
      JSON.parse(serialized) as unknown
    );
  } catch {
    options.stderr(errorLine("invalid_settlement_evidence"));
    return 2;
  }

  let evidence;
  try {
    evidence = await runCdpBazaarAcceptance({
      base_url: config.base_url,
      expected_pay_to: config.pay_to,
      settlement_evidence: settlementEvidence,
      verify_settlement: verifierHandle.verify_settlement,
      timeout_ms: config.timeout_ms,
      poll_interval_ms: config.poll_interval_ms,
      fetch: options.fetch,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.monotonic_now === undefined
        ? {}
        : { monotonic_now: options.monotonic_now }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep })
    });
  } catch {
    options.stderr(errorLine("acceptance_execution_failed"));
    return 2;
  }

  const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
  try {
    await options.write_evidence(config.evidence_path, serialized);
  } catch {
    options.stderr(errorLine("evidence_write_failed"));
    return 2;
  }
  options.stdout(serialized.trimEnd());
  return evidence.result === "passed" ? 0 : 1;
}

async function createProductionSettlementVerifierHandle(
  config: CdpBazaarAcceptanceConfig
): Promise<CdpSettlementVerifierHandle> {
  const verificationTimeoutMs = Math.min(
    CDP_SETTLEMENT_VERIFICATION_TIMEOUT_MS,
    config.timeout_ms
  );
  const database = postgres(config.database_url, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(
      loadDatabasePoolMode(process.env)
    ),
    connect_timeout: Math.max(1, Math.ceil(verificationTimeoutMs / 1_000)),
    connection: { statement_timeout: verificationTimeoutMs }
  });
  try {
    const publicClient = (signal: AbortSignal) => createPublicClient({
      chain: baseSepolia,
      transport: http(config.rpc_url, {
        fetchOptions: { signal },
        retryCount: 0,
        timeout: verificationTimeoutMs
      })
    });
    const verifySettlement = createCdpProductionSettlementVerifier({
      read_chain_id: async (signal) => publicClient(signal).getChainId(),
      read_ledger: async (transaction, signal) => {
        const query = database<CdpSettlementLedgerRow[]>`
          SELECT
            payment.payment_request_id,
            payment.facilitator_id,
            payment.network,
            payment.state::text AS state,
            payment.settlement_transaction,
            payment.pricing_version,
            prepared.normalized_request,
            payment.created_at,
            payment.updated_at
          FROM payment_requests AS payment
          INNER JOIN prepared_responses AS prepared
            ON prepared.prepared_response_id = payment.prepared_response_id
          WHERE lower(payment.settlement_transaction) = lower(${transaction})
          ORDER BY payment.updated_at DESC
        `;
        return awaitCancellableSettlementQuery(query, signal);
      },
      read_receipt: async (transaction, signal) => {
        const receipt = await publicClient(signal).getTransactionReceipt({
          hash: transaction
        });
        return {
          transaction_hash: receipt.transactionHash,
          status: receipt.status,
          block_number: receipt.blockNumber,
          block_hash: receipt.blockHash,
          logs: receipt.logs.map((log) => ({
            address: log.address,
            topics: log.topics,
            data: log.data
          }))
        };
      },
      read_canonical_block: async (blockNumber, signal) => {
        const block = await publicClient(signal).getBlock({ blockNumber });
        return {
          number: block.number,
          hash: block.hash,
          timestamp: block.timestamp
        };
      },
      read_latest_block_number: async (signal) =>
        publicClient(signal).getBlockNumber({ cacheTime: 0 }),
      timeout_ms: verificationTimeoutMs
    });
    return {
      verify_settlement: verifySettlement,
      close: async () => database.end({ timeout: 5 })
    };
  } catch (error) {
    await database.end({ timeout: 5 });
    throw error;
  }
}

async function readEvidence(relativePath: string): Promise<string> {
  return readFile(path.resolve(process.cwd(), relativePath), "utf8");
}

async function writeEvidenceAtomic(
  relativePath: string,
  contents: string
): Promise<void> {
  const destination = path.resolve(process.cwd(), relativePath);
  const directory = path.dirname(destination);
  const temporary = path.join(
    directory,
    `.${path.basename(destination)}.${randomUUID()}.tmp`
  );
  await mkdir(directory, { recursive: true });
  await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, destination);
}

function errorLine(code: string): string {
  return JSON.stringify({
    schema_version: "cdp-bazaar-acceptance-cli-error/v1",
    error: { code }
  });
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const transport = createWideHeaderFetch();
  try {
    const exitCode = await runCdpBazaarAcceptanceCli({
      environment: process.env,
      fetch: transport.fetch,
      write_evidence: writeEvidenceAtomic,
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`)
    });
    process.exitCode = exitCode;
  } finally {
    await transport.close();
  }
}
