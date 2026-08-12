import path from "node:path";
import { fileURLToPath } from "node:url";

import { BankCodeSchema } from "../domain/bank-offer-search-request.js";
import {
  PUBLISHED_BANK_CODES,
  SOURCE_FIRST_MAX_DATA_AGE_HOURS
} from "../domain/published-bank-manifest.js";
import { createWideHeaderFetch } from "../http/wide-header-fetch.js";
import { writeCdpPaidSettlementEvidenceAtomic } from
  "./cdp-paid-settlement-cli.js";
import {
  runProductionMonitor,
  type ProductionMonitorEvidence,
  type ProductionMonitorResult
} from "./production-monitor.js";

type Environment = Readonly<Record<string, string | undefined>>;

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "" || value !== value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function evidencePath(value: string | undefined): string {
  const candidate = value === undefined || value.trim() === ""
    ? "artifacts/production-monitor.json"
    : value;
  if (candidate !== candidate.trim() || candidate.includes("\\")) {
    throw new Error("monitor evidence must stay under artifacts/");
  }
  const normalized = path.posix.normalize(candidate);
  if (
    path.posix.isAbsolute(normalized) ||
    !normalized.startsWith("artifacts/") ||
    normalized === "artifacts/" ||
    normalized !== candidate
  ) {
    throw new Error("monitor evidence must stay under artifacts/");
  }
  return normalized;
}

function errorLine(
  code: string,
  stage?: string
): string {
  return JSON.stringify({
    schema_version: "production-monitor-cli-error/v1",
    error: stage === undefined ? { code } : { stage, code }
  });
}

function chinaDate(value: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function reportPath(value: Date): string {
  return `artifacts/production-monitor-reports/${chinaDate(value)}.md`;
}

function passedReport(evidence: ProductionMonitorEvidence): string {
  const traffic = evidence.traffic.status === "observed"
    ? `候选付费调用：${evidence.traffic.candidate_paid_calls_24h}`
    : `候选付费调用：不可观测（${evidence.traffic.code}）`;
  return `# 银行卡优惠生产监控简报 · ${chinaDate(new Date(evidence.checked_at))}

- 服务状态：正常
- 必要检查：7/7 通过（全部银行数据、mainnet、readyz、未付款 402、Bazaar 商户、语义搜索、MCP）
- 数据代际：${evidence.source_inventory.generation_id}，${evidence.source_inventory.banks.length} 家银行均未超过 ${evidence.source_inventory.max_data_age_hours} 小时
- ${traffic}
- 已确认 Agent 交付：不可观测
- 说明：链上 0.01 USDC 入账仅是候选付费调用，不等于服务已交付
- 监控执行支付：否
- 检查时间：${evidence.checked_at}
`;
}

function failedReport(
  checkedAt: Date,
  stage: string,
  code: string
): string {
  return `# 银行卡优惠生产监控简报 · ${chinaDate(checkedAt)}

- 服务状态：异常
- 失败阶段：${stage} / ${code}
- 外部 Agent 调用：本次未评估
- 监控执行支付：否
- 检查时间：${checkedAt.toISOString()}
`;
}

export async function runProductionMonitorCli(options: {
  readonly environment: Environment;
  readonly fetch: typeof globalThis.fetch;
  readonly write_evidence: (
    relativePath: string,
    contents: string
  ) => Promise<void>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly run_monitor?: (
    options: Parameters<typeof runProductionMonitor>[0]
  ) => Promise<ProductionMonitorResult>;
  readonly now?: () => Date;
}): Promise<number> {
  let baseUrl: string;
  let bankCode: string;
  let payTo: `0x${string}`;
  let outputPath: string;
  try {
    baseUrl = required(options.environment, "PUBLIC_BASE_URL");
    bankCode = BankCodeSchema.parse(
      required(options.environment, "X402_PRODUCTION_BANK_CODE")
    );
    const candidate = required(options.environment, "EVM_PAY_TO");
    if (!EVM_ADDRESS.test(candidate)) {
      throw new Error("invalid EVM payTo");
    }
    payTo = candidate as `0x${string}`;
    outputPath = evidencePath(
      options.environment.PRODUCTION_MONITOR_EVIDENCE_PATH
    );
  } catch {
    options.stderr(errorLine("invalid_production_monitor_configuration"));
    return 2;
  }

  let result: ProductionMonitorResult;
  try {
    result = await (options.run_monitor ?? runProductionMonitor)({
      base_url: baseUrl,
      bank_code: bankCode,
      expected_bank_codes: PUBLISHED_BANK_CODES,
      max_data_age_hours: SOURCE_FIRST_MAX_DATA_AGE_HOURS,
      expected_pay_to: payTo,
      fetch: options.fetch
    });
  } catch {
    options.stderr(errorLine("production_monitor_run_failed"));
    return 2;
  }
  if (result.result === "failed") {
    const checkedAt = (options.now ?? (() => new Date()))();
    try {
      await options.write_evidence(
        reportPath(checkedAt),
        failedReport(checkedAt, result.stage, result.code)
      );
    } catch {
      options.stderr(errorLine("report_write_failed"));
      return 2;
    }
    options.stderr(errorLine(result.code, result.stage));
    return 1;
  }

  const serialized = `${JSON.stringify(result.evidence, null, 2)}\n`;
  try {
    await options.write_evidence(outputPath, serialized);
    await options.write_evidence(
      reportPath(new Date(result.evidence.checked_at)),
      passedReport(result.evidence)
    );
  } catch {
    options.stderr(errorLine("evidence_write_failed"));
    return 2;
  }
  options.stdout(serialized.trimEnd());
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const proxyUrl = process.env.AGENT_OFFERS_OUTBOUND_PROXY_URL;
  const transport = createWideHeaderFetch({
    ...(proxyUrl === undefined ? {} : { proxy_url: proxyUrl })
  });
  try {
    process.exitCode = await runProductionMonitorCli({
      environment: process.env,
      fetch: transport.fetch,
      write_evidence: writeCdpPaidSettlementEvidenceAtomic,
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`)
    });
  } finally {
    await transport.close();
  }
}
