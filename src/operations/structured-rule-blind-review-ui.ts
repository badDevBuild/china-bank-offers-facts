import { randomUUID } from "node:crypto";
import { O_NOFOLLOW, O_RDONLY } from "node:constants";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";
import express, {
  type ErrorRequestHandler,
  type Express
} from "express";

import {
  BlindReviewFieldCheckSchema,
  createStructuredRuleBlindReviewPackage,
  createStructuredRuleBlindReviewReport,
  StructuredRuleBlindChallengeSchema,
  StructuredRuleBlindReviewReportSchema,
  validateStructuredRuleBlindReviewAnswers,
  validateStructuredRuleBlindReviewPackage,
  type StructuredRuleBlindReviewAnswers,
  type StructuredRuleBlindReviewPackage,
  type StructuredRuleBlindReviewReport
} from "../application/structured-rule-blind-review.js";
import {
  createStructuredRuleBlindReviewAnswersFromWorksheet,
  createStructuredRuleBlindReviewWorksheet,
  StructuredRuleBlindReviewWorksheetSchema,
  type StructuredRuleBlindReviewWorksheet
} from "../application/structured-rule-blind-review-worksheet.js";
import {
  CORE_FACT_FIELDS
} from "../domain/launch-fact-quality-gate.js";
import {
  validateStructuredRuleCorpus,
  type StructuredRuleCorpus
} from "../application/structured-rule-corpus.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const PendingFieldCheckSchema = z.object({
  field: z.enum(CORE_FACT_FIELDS),
  outcome: z.literal("pending")
}).strict();
const WorksheetFieldCheckSchema = z.union([
  PendingFieldCheckSchema,
  BlindReviewFieldCheckSchema
]);

const BlindReviewWorksheetCasePatchSchema = z.object({
  case_id: Sha256Schema,
  official_source_checked: z.boolean(),
  field_checks: z.array(WorksheetFieldCheckSchema)
    .length(CORE_FACT_FIELDS.length),
  reviewer_notes: z.string().trim().min(1).max(4_000).optional()
}).strict();

const StartSessionSchema = z.object({
  challenge_value: Sha256Schema,
  issuer_reference: z.string().trim().min(1).max(200)
}).strict();

const FinalizeSessionSchema = z.object({
  reviewer_reference: z.string().trim().min(1).max(200),
  independence_confirmed: z.literal(true)
}).strict();

export type StructuredRuleBlindReviewUiArgs = Readonly<{
  corpus_path: string;
  output_dir: string;
  port: number;
}>;

export type BlindReviewWorksheetCasePatch = z.input<
  typeof BlindReviewWorksheetCasePatchSchema
>;

export type StructuredRuleBlindReviewUiSession = Readonly<{
  review_package: StructuredRuleBlindReviewPackage;
  worksheet: StructuredRuleBlindReviewWorksheet;
  report: StructuredRuleBlindReviewReport | null;
}>;

export type StructuredRuleBlindReviewUiStore = Readonly<{
  bootstrap: () => Promise<Readonly<{
    corpus_hash: string;
    eligible_record_count: number;
    has_session: boolean;
    has_report: boolean;
  }>>;
  session: () => Promise<StructuredRuleBlindReviewUiSession>;
  start: (input: Readonly<{
    challenge_value: string;
    issuer_reference: string;
  }>) => Promise<StructuredRuleBlindReviewUiSession>;
  saveCase: (
    patch: BlindReviewWorksheetCasePatch
  ) => Promise<StructuredRuleBlindReviewWorksheet>;
  finalize: (input: Readonly<{
    reviewer_reference: string;
    independence_confirmed: true;
  }>) => Promise<Readonly<{
    answers: StructuredRuleBlindReviewAnswers;
    report: StructuredRuleBlindReviewReport;
  }>>;
}>;

function fail(code: string): never {
  throw new Error(code);
}

function jsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) fail(code);
  return value;
}

export function parseStructuredRuleBlindReviewUiArgs(
  rawArgs: readonly string[]
): StructuredRuleBlindReviewUiArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set(["--corpus", "--output-dir", "--port"]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_rule_blind_ui_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("structured_rule_blind_ui_flag_value_required");
    }
    if (values.has(flag)) fail("structured_rule_blind_ui_duplicate_flag");
    values.set(flag, value.trim());
  }

  const corpus = values.get("--corpus");
  if (corpus === undefined) fail("structured_rule_blind_ui_corpus_required");
  const outputDir = values.get("--output-dir") ??
    "artifacts/structured/manual-blind-review";
  const rawPort = values.get("--port") ?? "4030";
  if (!/^\d+$/u.test(rawPort)) fail("structured_rule_blind_ui_port_invalid");
  const port = Number(rawPort);
  if (port < 1_024 || port > 65_535) {
    fail("structured_rule_blind_ui_port_invalid");
  }
  return {
    corpus_path: jsonPath(
      corpus,
      "structured_rule_blind_ui_corpus_path_invalid"
    ),
    output_dir: outputDir,
    port
  };
}

function hasExactCoreFieldSet(
  checks: readonly z.infer<typeof WorksheetFieldCheckSchema>[]
): boolean {
  const fields = new Set(checks.map((check) => check.field));
  return fields.size === CORE_FACT_FIELDS.length &&
    CORE_FACT_FIELDS.every((field) => fields.has(field));
}

export function applyBlindReviewWorksheetCasePatch(
  worksheetCandidate: unknown,
  patchCandidate: unknown
): StructuredRuleBlindReviewWorksheet {
  const worksheet = StructuredRuleBlindReviewWorksheetSchema.parse(
    worksheetCandidate
  );
  const patch = BlindReviewWorksheetCasePatchSchema.parse(patchCandidate);
  if (!hasExactCoreFieldSet(patch.field_checks)) {
    fail("structured_rule_blind_ui_field_set_mismatch");
  }
  const index = worksheet.cases.findIndex(
    (item) => item.case_id === patch.case_id
  );
  if (index < 0) fail("structured_rule_blind_ui_case_not_found");

  const cases = worksheet.cases.map((item, itemIndex) => itemIndex === index
    ? {
      ...item,
      official_source_checked: patch.official_source_checked,
      field_checks: patch.field_checks,
      ...(patch.reviewer_notes === undefined
        ? { reviewer_notes: undefined }
        : { reviewer_notes: patch.reviewer_notes })
    }
    : item);
  return StructuredRuleBlindReviewWorksheetSchema.parse({
    ...worksheet,
    cases
  });
}

const MAX_CORPUS_BYTES = 128 * 1_024 * 1_024;
const MAX_REVIEW_ARTIFACT_BYTES = 128 * 1_024 * 1_024;
const ARTIFACT_NAMES = {
  challenge: "external-challenge.json",
  reviewPackage: "blind-review-package.json",
  worksheet: "blind-review-worksheet.json",
  answers: "external-review-answers.json",
  report: "blind-review-report.json"
} as const;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readSafeJson(
  sourcePath: string,
  maximumBytes: number,
  code: string
): Promise<unknown> {
  const resolved = path.resolve(sourcePath);
  let metadata;
  try {
    metadata = await lstat(resolved, { bigint: true });
  } catch {
    return fail(`${code}_read_failed`);
  }
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0n ||
    metadata.size > BigInt(maximumBytes)
  ) {
    fail(`${code}_unsafe`);
  }
  const handle = await open(resolved, O_RDONLY | O_NOFOLLOW).catch(() =>
    fail(`${code}_read_failed`)
  );
  try {
    const opened = await handle.stat({ bigint: true });
    const canonical = await realpath(resolved);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      !opened.isFile() || opened.size <= 0n ||
      opened.size > BigInt(maximumBytes) ||
      opened.dev !== canonicalMetadata.dev || opened.ino !== canonicalMetadata.ino
    ) {
      fail(`${code}_unsafe`);
    }
    try {
      return JSON.parse(await handle.readFile({ encoding: "utf8" })) as unknown;
    } catch {
      return fail(`${code}_invalid_json`);
    }
  } finally {
    await handle.close();
  }
}

async function optionalSafeJson(
  sourcePath: string,
  maximumBytes: number,
  code: string
): Promise<unknown | null> {
  try {
    await lstat(sourcePath);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  return await readSafeJson(sourcePath, maximumBytes, code);
}

async function privateOutputDirectory(outputDir: string): Promise<string> {
  const requested = path.resolve(outputDir);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const metadata = await lstat(requested);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    fail("structured_rule_blind_ui_output_dir_unsafe");
  }
  return await realpath(requested);
}

async function writePrivateAtomic(
  destination: string,
  document: unknown
): Promise<void> {
  try {
    const metadata = await lstat(destination);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("structured_rule_blind_ui_output_unsafe");
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${randomUUID()}.tmp`
  );
  let created = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
    await chmod(destination, 0o600);
    created = false;
  } finally {
    if (created) await unlink(temporary).catch(() => undefined);
  }
}

function assertWorksheetBinding(
  reviewPackage: StructuredRuleBlindReviewPackage,
  worksheet: StructuredRuleBlindReviewWorksheet
): void {
  if (
    worksheet.package_hash !== reviewPackage.package_hash ||
    worksheet.cases.length !== reviewPackage.cases.length
  ) {
    fail("structured_rule_blind_ui_worksheet_binding_mismatch");
  }
  const byId = new Map(worksheet.cases.map((item) => [item.case_id, item]));
  for (const expected of reviewPackage.cases) {
    const observed = byId.get(expected.case_id);
    if (
      observed === undefined || observed.record_hash !== expected.record_hash ||
      observed.selection_rank !== expected.selection_rank ||
      observed.bank_code !== expected.bank_code ||
      observed.title !== expected.title ||
      observed.canonical_url !== expected.canonical_url ||
      observed.source_document_url !== expected.source_document_url
    ) {
      fail("structured_rule_blind_ui_worksheet_binding_mismatch");
    }
  }
}

class FileStructuredRuleBlindReviewUiStore implements
  StructuredRuleBlindReviewUiStore {
  readonly #corpus: StructuredRuleCorpus;
  readonly #outputDir: string;
  readonly #now: () => Date;
  #reviewPackage: StructuredRuleBlindReviewPackage | null = null;
  #worksheet: StructuredRuleBlindReviewWorksheet | null = null;
  #answers: StructuredRuleBlindReviewAnswers | null = null;
  #report: StructuredRuleBlindReviewReport | null = null;
  #mutation: Promise<void> = Promise.resolve();

  constructor(
    corpus: StructuredRuleCorpus,
    outputDir: string,
    now: () => Date
  ) {
    this.#corpus = corpus;
    this.#outputDir = outputDir;
    this.#now = now;
  }

  artifact(name: keyof typeof ARTIFACT_NAMES): string {
    return path.join(this.#outputDir, ARTIFACT_NAMES[name]);
  }

  async load(): Promise<void> {
    const [challengeCandidate, packageCandidate, worksheetCandidate] =
      await Promise.all([
        optionalSafeJson(
          this.artifact("challenge"),
          1 * 1_024 * 1_024,
          "structured_rule_blind_ui_challenge"
        ),
        optionalSafeJson(
          this.artifact("reviewPackage"),
          MAX_REVIEW_ARTIFACT_BYTES,
          "structured_rule_blind_ui_package"
        ),
        optionalSafeJson(
          this.artifact("worksheet"),
          16 * 1_024 * 1_024,
          "structured_rule_blind_ui_worksheet"
        )
      ]);
    const sessionCount = [
      challengeCandidate, packageCandidate, worksheetCandidate
    ].filter((item) => item !== null).length;
    if (sessionCount === 0) return;
    if (sessionCount !== 3) fail("structured_rule_blind_ui_session_incomplete");
    const challenge = StructuredRuleBlindChallengeSchema.parse(
      challengeCandidate
    );
    const reviewPackage = validateStructuredRuleBlindReviewPackage(
      packageCandidate
    );
    if (
      challenge.value !== reviewPackage.challenge.value ||
      challenge.corpus_hash !== reviewPackage.corpus_hash ||
      reviewPackage.corpus_hash !== this.#corpus.corpus_hash
    ) {
      fail("structured_rule_blind_ui_challenge_binding_mismatch");
    }
    const worksheet = StructuredRuleBlindReviewWorksheetSchema.parse(
      worksheetCandidate
    );
    assertWorksheetBinding(reviewPackage, worksheet);
    this.#reviewPackage = reviewPackage;
    this.#worksheet = worksheet;

    const [answersCandidate, reportCandidate] = await Promise.all([
      optionalSafeJson(
        this.artifact("answers"),
        16 * 1_024 * 1_024,
        "structured_rule_blind_ui_answers"
      ),
      optionalSafeJson(
        this.artifact("report"),
        16 * 1_024 * 1_024,
        "structured_rule_blind_ui_report"
      )
    ]);
    if ((answersCandidate === null) !== (reportCandidate === null)) {
      fail("structured_rule_blind_ui_result_incomplete");
    }
    if (answersCandidate !== null && reportCandidate !== null) {
      const answers = validateStructuredRuleBlindReviewAnswers(
        answersCandidate
      );
      const report = StructuredRuleBlindReviewReportSchema.parse(
        reportCandidate
      );
      const rebuilt = createStructuredRuleBlindReviewReport(
        reviewPackage,
        answers,
        { generated_at: report.generated_at }
      );
      if (rebuilt.report_hash !== report.report_hash) {
        fail("structured_rule_blind_ui_report_integrity_failed");
      }
      this.#answers = answers;
      this.#report = report;
    }
  }

  async bootstrap() {
    return {
      corpus_hash: this.#corpus.corpus_hash,
      eligible_record_count: this.#corpus.records.filter((record) =>
        record.semantic_review.outcome === "accepted_candidate"
      ).length,
      has_session: this.#reviewPackage !== null,
      has_report: this.#report !== null
    };
  }

  async session(): Promise<StructuredRuleBlindReviewUiSession> {
    if (this.#reviewPackage === null || this.#worksheet === null) {
      return fail("structured_rule_blind_ui_session_not_started");
    }
    return {
      review_package: this.#reviewPackage,
      worksheet: this.#worksheet,
      report: this.#report
    };
  }

  async #serialized<T>(operation: () => Promise<T>): Promise<T> {
    let resolveCurrent!: () => void;
    const previous = this.#mutation;
    this.#mutation = new Promise<void>((resolve) => {
      resolveCurrent = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      resolveCurrent();
    }
  }

  async start(input: Readonly<{
    challenge_value: string;
    issuer_reference: string;
  }>): Promise<StructuredRuleBlindReviewUiSession> {
    return await this.#serialized(async () => {
      if (this.#reviewPackage !== null) return await this.session();
      const issuedAt = this.#now().toISOString();
      const challenge = StructuredRuleBlindChallengeSchema.parse({
        schema_version: "structured-offer-blind-challenge/v1",
        corpus_hash: this.#corpus.corpus_hash,
        value: input.challenge_value,
        issued_at: issuedAt,
        issuer_reference: input.issuer_reference
      });
      const reviewPackage = createStructuredRuleBlindReviewPackage(
        this.#corpus,
        challenge,
        { sample_size: 50, generated_at: issuedAt }
      );
      const worksheet = createStructuredRuleBlindReviewWorksheet(
        reviewPackage,
        { generated_at: issuedAt }
      );
      await writePrivateAtomic(this.artifact("challenge"), challenge);
      await writePrivateAtomic(
        this.artifact("reviewPackage"),
        reviewPackage
      );
      await writePrivateAtomic(this.artifact("worksheet"), worksheet);
      this.#reviewPackage = reviewPackage;
      this.#worksheet = worksheet;
      return await this.session();
    });
  }

  async saveCase(
    patch: BlindReviewWorksheetCasePatch
  ): Promise<StructuredRuleBlindReviewWorksheet> {
    return await this.#serialized(async () => {
      if (this.#worksheet === null || this.#reviewPackage === null) {
        return fail("structured_rule_blind_ui_session_not_started");
      }
      if (this.#report !== null) fail("structured_rule_blind_ui_finalized");
      const worksheet = applyBlindReviewWorksheetCasePatch(
        this.#worksheet,
        patch
      );
      assertWorksheetBinding(this.#reviewPackage, worksheet);
      await writePrivateAtomic(this.artifact("worksheet"), worksheet);
      this.#worksheet = worksheet;
      return worksheet;
    });
  }

  async finalize(input: Readonly<{
    reviewer_reference: string;
    independence_confirmed: true;
  }>): Promise<Readonly<{
      answers: StructuredRuleBlindReviewAnswers;
      report: StructuredRuleBlindReviewReport;
    }>> {
    return await this.#serialized(async () => {
      if (this.#answers !== null && this.#report !== null) {
        return { answers: this.#answers, report: this.#report };
      }
      if (this.#reviewPackage === null || this.#worksheet === null) {
        return fail("structured_rule_blind_ui_session_not_started");
      }
      if (!input.independence_confirmed) {
        return fail("structured_rule_blind_ui_independence_required");
      }
      const reviewedAt = this.#now().toISOString();
      const answers = createStructuredRuleBlindReviewAnswersFromWorksheet(
        this.#reviewPackage,
        this.#worksheet,
        {
          reviewer_reference: input.reviewer_reference,
          independence_statement:
            "reviewer_did_not_develop_or_select_the_extractor_or_sample",
          reviewed_at: reviewedAt
        }
      );
      const report = createStructuredRuleBlindReviewReport(
        this.#reviewPackage,
        answers,
        { generated_at: reviewedAt }
      );
      await writePrivateAtomic(this.artifact("answers"), answers);
      await writePrivateAtomic(this.artifact("report"), report);
      this.#answers = answers;
      this.#report = report;
      return { answers, report };
    });
  }
}

export async function createFileStructuredRuleBlindReviewUiStore(
  args: StructuredRuleBlindReviewUiArgs,
  now: () => Date = () => new Date()
): Promise<StructuredRuleBlindReviewUiStore> {
  const corpus = validateStructuredRuleCorpus(await readSafeJson(
    args.corpus_path,
    MAX_CORPUS_BYTES,
    "structured_rule_blind_ui_corpus"
  ));
  const store = new FileStructuredRuleBlindReviewUiStore(
    corpus,
    await privateOutputDirectory(args.output_dir),
    now
  );
  await store.load();
  return store;
}

function localHostHeader(value: string | undefined): boolean {
  if (value === undefined) return false;
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/u.test(value) ||
    /^\[::1\](?::\d{1,5})?$/u.test(value);
}

function sameLocalOrigin(origin: string, host: string | undefined): boolean {
  if (!localHostHeader(host)) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.host === host;
  } catch {
    return false;
  }
}

export function createStructuredRuleBlindReviewUiApp(
  store: StructuredRuleBlindReviewUiStore
): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((request, response, next) => {
    const host = request.headers.host;
    if (!localHostHeader(host)) {
      response.status(403).json({ error: "local_review_host_required" });
      return;
    }
    const origin = request.headers.origin;
    if (
      request.method !== "GET" && request.method !== "HEAD" &&
      origin !== undefined && !sameLocalOrigin(origin, host)
    ) {
      response.status(403).json({ error: "same_origin_required" });
      return;
    }
    response
      .set("Cache-Control", "no-store")
      .set("X-Content-Type-Options", "nosniff")
      .set("Referrer-Policy", "no-referrer")
      .set("X-Frame-Options", "DENY")
      .set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
      );
    next();
  });
  app.use(express.json({ limit: "512kb", strict: true }));

  app.get("/", (_request, response) => {
    response.type("html").send(createBlindReviewUiHtml());
  });
  app.get("/api/bootstrap", async (_request, response) => {
    response.json(await store.bootstrap());
  });
  app.get("/api/session", async (_request, response) => {
    response.json(await store.session());
  });
  app.post("/api/session", async (request, response) => {
    const input = StartSessionSchema.parse(request.body);
    response.status(201).json(await store.start(input));
  });
  app.put("/api/worksheet/case", async (request, response) => {
    const patch = BlindReviewWorksheetCasePatchSchema.parse(request.body);
    response.json({ worksheet: await store.saveCase(patch) });
  });
  app.post("/api/finalize", async (request, response) => {
    const input = FinalizeSessionSchema.parse(request.body);
    response.json(await store.finalize(input));
  });

  app.use((_request, response) => {
    response.status(404).json({ error: "not_found" });
  });
  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    const message = error instanceof Error ? error.message : "review_ui_error";
    response.status(400).json({ error: message });
  };
  app.use(errorHandler);
  return app;
}

export function createBlindReviewUiHtml(): string {
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'">
  <title>银行卡优惠 · 人工审核台</title>
  <style>
    :root{--paper:#f4f0e7;--ink:#1e211e;--muted:#6d6b63;--line:#c9c1b2;--red:#a62c26;--red-dark:#76201c;--green:#25634f;--white:#fffdf8;--amber:#b06c12}
    *{box-sizing:border-box}html{background:var(--paper);color:var(--ink)}body{margin:0;font-family:"Avenir Next","Gill Sans",sans-serif;min-height:100vh}
    button,input,select,textarea{font:inherit}button{cursor:pointer}.masthead{height:78px;border-bottom:1px solid var(--ink);display:flex;align-items:center;justify-content:space-between;padding:0 32px;background:var(--paper);position:sticky;top:0;z-index:20}
    .brand{font-family:"Iowan Old Style","Palatino Linotype","Book Antiqua",serif;font-size:22px;letter-spacing:.04em}.brand small{font-family:inherit;font-size:12px;color:var(--red);display:block;letter-spacing:.18em;text-transform:uppercase;margin-bottom:2px}
    .progress-copy{font-size:13px;color:var(--muted);text-align:right}.progress-copy strong{font-family:"Iowan Old Style",serif;font-size:24px;color:var(--ink);font-weight:500}
    .start{max-width:900px;margin:8vh auto;padding:0 28px}.eyebrow{color:var(--red);text-transform:uppercase;letter-spacing:.18em;font-size:12px;font-weight:700}.start h1{font-family:"Iowan Old Style","Palatino Linotype",serif;font-size:clamp(42px,7vw,78px);font-weight:400;line-height:.98;margin:18px 0 28px;max-width:780px}
    .lede{font-family:"Iowan Old Style",serif;font-size:20px;line-height:1.6;max-width:700px}.commit{border-top:1px solid var(--ink);border-bottom:1px solid var(--ink);padding:20px 0;margin:36px 0;display:grid;grid-template-columns:170px 1fr;gap:20px}.commit dt{color:var(--muted);font-size:13px}.commit dd{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}
    .primary{border:0;background:var(--red);color:white;padding:13px 22px;font-weight:700;letter-spacing:.03em}.primary:hover{background:var(--red-dark)}.primary:disabled{background:#aaa69d;cursor:not-allowed}.quiet{border:1px solid var(--ink);background:transparent;padding:10px 14px}.quiet:hover{background:var(--ink);color:var(--paper)}
    .desk{display:grid;grid-template-columns:230px minmax(0,1fr);min-height:calc(100vh - 78px)}.rail{border-right:1px solid var(--ink);padding:18px 14px;position:sticky;top:78px;height:calc(100vh - 78px);overflow:auto}.rail-title{font-size:11px;text-transform:uppercase;letter-spacing:.18em;color:var(--muted);padding:6px 8px 12px}.case-button{width:100%;border:0;border-top:1px solid var(--line);background:transparent;display:grid;grid-template-columns:32px 1fr 12px;gap:8px;text-align:left;padding:12px 8px;align-items:start}.case-button:hover,.case-button.active{background:var(--white)}.case-button .rank{font-family:"Iowan Old Style",serif;font-size:18px}.case-button .name{font-size:12px;line-height:1.35}.dot{width:9px;height:9px;border-radius:50%;margin-top:5px;background:var(--amber)}.dot.done{background:var(--green)}.dot.error{background:var(--red)}
    .case-main{padding:34px clamp(24px,5vw,72px) 100px;max-width:1180px}.case-kicker{display:flex;gap:12px;color:var(--red);text-transform:uppercase;letter-spacing:.12em;font-size:11px;font-weight:700}.case-main h1{font-family:"Iowan Old Style","Palatino Linotype",serif;font-weight:400;font-size:clamp(34px,5vw,58px);line-height:1.06;margin:12px 0 20px}.source-links{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:26px}.source-links a{color:var(--ink);text-underline-offset:4px}.source-links a:first-child{color:var(--red);font-weight:700}.source-check{border-top:1px solid var(--ink);border-bottom:1px solid var(--ink);padding:18px 0;margin:24px 0;font-weight:700}.source-check input{width:18px;height:18px;vertical-align:-3px;margin-right:9px;accent-color:var(--red)}
    .evidence-grid{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin:28px 0 38px}.evidence-grid h2,.checks h2{font-family:"Iowan Old Style",serif;font-size:23px;font-weight:500;margin:0 0 12px}.quote{background:var(--white);border-left:4px solid var(--red);padding:18px;font-family:"Iowan Old Style",serif;font-size:17px;line-height:1.6;white-space:pre-wrap;max-height:340px;overflow:auto}.facts{background:#262a27;color:#eee9df;padding:18px;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;max-height:340px;overflow:auto;margin:0}
    .checks-head{display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid var(--ink);padding-bottom:10px}.checks-head span{font-size:12px;color:var(--muted)}.check-row{border-bottom:1px solid var(--line);padding:18px 0}.check-top{display:grid;grid-template-columns:minmax(180px,1fr) auto;gap:18px;align-items:center}.field-name{font-weight:700}.field-key{font:10px ui-monospace,monospace;color:var(--muted);display:block;margin-top:4px}.choices{display:flex;gap:6px}.choice{border:1px solid var(--line);background:transparent;padding:8px 12px}.choice.selected-correct{border-color:var(--green);background:var(--green);color:white}.choice.selected-incorrect{border-color:var(--red);background:var(--red);color:white}.error-editor{margin-top:15px;padding:16px;border-left:3px solid var(--red);background:rgba(166,44,38,.06);display:grid;grid-template-columns:1fr 1fr;gap:12px}.error-editor label,.notes label{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}.error-editor input,.error-editor select,.error-editor textarea,.notes textarea,.final-panel input{width:100%;border:1px solid var(--line);background:var(--white);padding:9px;margin-top:5px;color:var(--ink)}.error-editor textarea{min-height:82px;resize:vertical}.span-2{grid-column:1/-1}.notes{margin:28px 0}.notes textarea{min-height:90px;resize:vertical}
    .finish-bar{position:fixed;left:230px;right:0;bottom:0;border-top:1px solid var(--ink);background:rgba(244,240,231,.96);backdrop-filter:blur(8px);padding:12px clamp(24px,5vw,72px);display:flex;justify-content:space-between;align-items:center;z-index:15}.save-state{font-size:12px;color:var(--muted)}
    .final-panel{position:fixed;inset:0;background:rgba(30,33,30,.72);z-index:50;display:grid;place-items:center;padding:20px}.final-sheet{background:var(--paper);width:min(620px,100%);padding:34px;border-top:6px solid var(--red)}.final-sheet h2{font-family:"Iowan Old Style",serif;font-size:34px;font-weight:400;margin:0 0 10px}.final-sheet p{line-height:1.55}.confirm{display:block;margin:20px 0;line-height:1.5}.confirm input{width:auto;margin-right:8px}.final-actions{display:flex;justify-content:flex-end;gap:10px}.report{border:1px solid var(--green);background:#e9f0eb;padding:18px;margin:22px 0}.hidden{display:none!important}.error-banner{background:var(--red);color:white;padding:12px 32px;position:sticky;top:78px;z-index:18}
    @media(max-width:800px){.masthead{padding:0 16px}.desk{display:block}.rail{position:static;height:auto;border-right:0;border-bottom:1px solid var(--ink);display:flex;overflow:auto}.rail-title{display:none}.case-button{min-width:150px;border-top:0;border-right:1px solid var(--line)}.case-main{padding:28px 18px 100px}.evidence-grid{grid-template-columns:1fr}.finish-bar{left:0}.check-top{grid-template-columns:1fr}.error-editor{grid-template-columns:1fr}.span-2{grid-column:auto}.commit{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <header class="masthead"><div class="brand"><small>Source-linked facts</small>银行卡优惠 · 人工审核台</div><div class="progress-copy" id="top-progress">尚未开始</div></header>
  <div id="error-banner" class="error-banner hidden"></div>
  <main id="start" class="start">
    <div class="eyebrow">Private · Localhost only</div>
    <h1>先锁定样本，<br>再逐条看原文。</h1>
    <p class="lede">这里不做自动“全对”。你会审核 50 条随机样本，打开官方原文，核对包括“是否需要报名”在内的 14 类事实。</p>
    <dl class="commit"><dt>已锁定语料 Hash</dt><dd id="corpus-hash">读取中…</dd><dt>可抽样记录</dt><dd id="eligible-count">—</dd></dl>
    <button id="start-button" class="primary" disabled>生成随机挑战并开始审核</button>
  </main>
  <main id="desk" class="desk hidden"><aside id="rail" class="rail"><div class="rail-title">50 条审核样本</div></aside><article id="case-main" class="case-main"></article></main>
  <div id="finish-bar" class="finish-bar hidden"><div class="save-state" id="save-state">所有修改会保存到本机</div><button id="finish-button" class="primary" disabled>生成审核报告</button></div>
  <div id="final-panel" class="final-panel hidden"><section class="final-sheet"><h2>完成这次审核</h2><p>报告会锁定你已保存的每一项判断。如果有严重错误，报告会如实判定本轮不通过。</p><label>审核人参考号<input id="reviewer-reference" value="owner-manual-review:2026-07-20" maxlength="200"></label><label class="confirm"><input id="independence" type="checkbox">我确认：我没有开发这个抽取器，也没有手工选择本轮样本。</label><div id="report" class="report hidden"></div><div class="final-actions"><button id="cancel-final" class="quiet">返回检查</button><button id="confirm-final" class="primary">确认生成</button></div></section></div>
  <script>
    const fieldLabels={bank_identity:'银行身份',access_and_card_eligibility:'用户与卡资格',geography:'使用地域',merchant_scope:'商户或场景范围',qualification:'达标条件',benefit:'优惠内容与经济价值',payment_route:'支付路径',campaign_window_and_status:'活动时间和当前状态',recurrence:'重复日期或时段',enrollment:'是否需要报名',quota_and_usage_limits:'名额和使用次数',exclusions_and_unstructured_conditions:'排除条件及重要限制',stacking_and_refund_policy:'叠加、退款、领取与到账',source_traceability:'官方链接与来源追溯'};
    const minorCategories={non_material_wording:'非关键表述错误',non_material_taxonomy:'非关键分类错误'};
    const severeCategories={wrong_eligibility_or_access:'资格或访问条件错误',wrong_merchant_or_geography:'商户或地域错误',wrong_qualification_or_required_action:'门槛或必要动作错误',wrong_economic_value:'优惠价值错误',wrong_availability_window_or_status:'时间或状态错误',wrong_payment_route:'支付路径错误',wrong_quota_or_usage_limit:'名额或次数错误',provenance_identity_mismatch:'银行、链接或证据对应错误'};
    const state={reviewPackage:null,worksheet:null,current:0,saving:false};
    const q=(selector)=>document.querySelector(selector);const make=(tag,className,text)=>{const el=document.createElement(tag);if(className)el.className=className;if(text!==undefined)el.textContent=text;return el};
    function showError(error){const banner=q('#error-banner');banner.textContent=error instanceof Error?error.message:String(error);banner.classList.remove('hidden')}
    async function api(url,options){const response=await fetch(url,{...options,headers:{'content-type':'application/json',...(options&&options.headers||{})}});const body=await response.json().catch(()=>({error:'响应不是 JSON'}));if(!response.ok)throw new Error(body.error||body.message||'请求失败');return body}
    function complete(item){return item.official_source_checked&&item.field_checks.every((check)=>check.outcome!=='pending'&&(check.outcome!=='incorrect'||(check.error.description.trim()&&check.error.evidence_reference.trim())))}
    function hasError(item){return item.field_checks.some((check)=>check.outcome==='incorrect')}
    function updateProgress(){if(!state.worksheet)return;const done=state.worksheet.cases.filter(complete).length;q('#top-progress').innerHTML='<strong>'+done+'</strong> / '+state.worksheet.cases.length+' 已完成';q('#finish-button').disabled=done!==state.worksheet.cases.length}
    function renderRail(){const rail=q('#rail');rail.querySelectorAll('.case-button').forEach((el)=>el.remove());state.worksheet.cases.forEach((item,index)=>{const button=make('button','case-button'+(index===state.current?' active':''));button.type='button';const rank=make('span','rank',String(index+1).padStart(2,'0'));const name=make('span','name',item.bank_code+' · '+item.title);const dot=make('span','dot'+(complete(item)?' done':hasError(item)?' error':''));button.append(rank,name,dot);button.onclick=()=>{state.current=index;render()};rail.append(button)})}
    function sourceLink(label,url){const link=make('a','',label);link.href=url;link.target='_blank';link.rel='noopener noreferrer';return link}
    function setCheck(item,field,outcome){const index=item.field_checks.findIndex((check)=>check.field===field);if(outcome==='pending')item.field_checks[index]={field,outcome:'pending'};else if(outcome==='correct')item.field_checks[index]={field,outcome:'correct'};else item.field_checks[index]={field,outcome:'incorrect',error:{severity:'severe',category:'wrong_qualification_or_required_action',description:'',evidence_reference:''}};renderCase();scheduleSave(item)}
    function categoryOptions(select,severity,current){const source=severity==='minor'?minorCategories:severeCategories;select.replaceChildren();Object.entries(source).forEach(([value,label])=>{const option=make('option','',label);option.value=value;option.selected=value===current;select.append(option)})}
    function errorEditor(item,check){const editor=make('div','error-editor');const severityWrap=make('label','', '严重程度');const severity=make('select');[['severe','严重：可能导致 Agent 做错决策'],['minor','轻微：只影响表述或分类']].forEach(([value,label])=>{const option=make('option','',label);option.value=value;option.selected=check.error.severity===value;severity.append(option)});severityWrap.append(severity);
      const categoryWrap=make('label','', '错误类别');const category=make('select');categoryOptions(category,check.error.severity,check.error.category);categoryWrap.append(category);
      const descWrap=make('label','span-2','错误说明（建议同时写正确值）');const desc=make('textarea');desc.value=check.error.description;descWrap.append(desc);
      const evidenceWrap=make('label','span-2','官方证据定位（原文句子、段落或规则号）');const evidence=make('textarea');evidence.value=check.error.evidence_reference;evidenceWrap.append(evidence);
      severity.onchange=()=>{check.error.severity=severity.value;const first=Object.keys(severity.value==='minor'?minorCategories:severeCategories)[0];check.error.category=first;categoryOptions(category,severity.value,first);scheduleSave(item)};category.onchange=()=>{check.error.category=category.value;scheduleSave(item)};desc.oninput=()=>{check.error.description=desc.value;scheduleSave(item)};evidence.oninput=()=>{check.error.evidence_reference=evidence.value;scheduleSave(item)};editor.append(severityWrap,categoryWrap,descWrap,evidenceWrap);return editor}
    function renderCase(){const item=state.worksheet.cases[state.current];const detail=state.reviewPackage.cases.find((entry)=>entry.case_id===item.case_id);const main=q('#case-main');main.replaceChildren();const kicker=make('div','case-kicker');kicker.append(make('span','',item.bank_code),make('span','', '样本 '+String(item.selection_rank).padStart(2,'0')));main.append(kicker,make('h1','',item.title));const links=make('div','source-links');links.append(sourceLink('打开官方原文 ↗',item.canonical_url));if(item.source_document_url&&item.source_document_url!==item.canonical_url)links.append(sourceLink('打开实际抓取文档 ↗',item.source_document_url));main.append(links);
      const sourceCheck=make('label','source-check');const box=document.createElement('input');box.type='checkbox';box.checked=item.official_source_checked;box.onchange=()=>{item.official_source_checked=box.checked;scheduleSave(item);renderRail();updateProgress()};sourceCheck.append(box,document.createTextNode('我已打开并核对了官方原文（不是只看抽取结果）'));main.append(sourceCheck);
      const grid=make('section','evidence-grid');const evidenceBlock=make('div');evidenceBlock.append(make('h2','', '源文证据'));const quote=make('div','quote',detail.evidence.rule_text||detail.evidence.document_title||'本条没有可直接展示的文本，请以官方链接为准。');evidenceBlock.append(quote);const factsBlock=make('div');factsBlock.append(make('h2','', '机器抽取结果'));factsBlock.append(make('pre','facts',JSON.stringify(detail.extracted_facts,null,2)));grid.append(evidenceBlock,factsBlock);main.append(grid);
      const checks=make('section','checks');const head=make('div','checks-head');head.append(make('h2','', '14 类事实核对'),make('span','', '每项都必须判断'));checks.append(head);item.field_checks.forEach((check)=>{const row=make('div','check-row');const top=make('div','check-top');const label=make('div','field-name',fieldLabels[check.field]||check.field);label.append(make('span','field-key',check.field));const choices=make('div','choices');const correct=make('button','choice'+(check.outcome==='correct'?' selected-correct':''),'正确');const incorrect=make('button','choice'+(check.outcome==='incorrect'?' selected-incorrect':''),'有错');correct.type=incorrect.type='button';correct.onclick=()=>setCheck(item,check.field,'correct');incorrect.onclick=()=>setCheck(item,check.field,'incorrect');choices.append(correct,incorrect);top.append(label,choices);row.append(top);if(check.outcome==='incorrect')row.append(errorEditor(item,check));checks.append(row)});main.append(checks);
      const notes=make('div','notes');const notesLabel=make('label','', '本条备注（可选）');const notesArea=make('textarea');notesArea.placeholder='记录判断边界、原文异常或后续需修复的内容';notesArea.value=item.reviewer_notes||'';notesArea.oninput=()=>{item.reviewer_notes=notesArea.value||undefined;scheduleSave(item)};notesLabel.append(notesArea);notes.append(notesLabel);main.append(notes);window.scrollTo({top:0,behavior:'instant'});renderRail();updateProgress()}
    let saveTimer=null;function scheduleSave(item){q('#save-state').textContent='有修改，正在保存…';clearTimeout(saveTimer);saveTimer=setTimeout(()=>saveCase(item),450);updateProgress()}
    async function saveCase(item){try{state.saving=true;const result=await api('/api/worksheet/case',{method:'PUT',body:JSON.stringify({case_id:item.case_id,official_source_checked:item.official_source_checked,field_checks:item.field_checks,...(item.reviewer_notes?{reviewer_notes:item.reviewer_notes}:{})})});state.worksheet=result.worksheet;q('#save-state').textContent='已保存到本机 · '+new Date().toLocaleTimeString();renderRail();updateProgress()}catch(error){showError(error);q('#save-state').textContent='保存失败'}finally{state.saving=false}}
    function render(){renderCase()}
    function showDesk(session){state.reviewPackage=session.review_package;state.worksheet=session.worksheet;q('#start').classList.add('hidden');q('#desk').classList.remove('hidden');q('#finish-bar').classList.remove('hidden');render();if(session.report){showReport(session.report)}}
    function showReport(report){const reportBox=q('#report');reportBox.textContent='结果：'+(report.verdict==='pass'?'通过':'未通过')+' · 准确率 '+(report.summary.accuracy_basis_points/100).toFixed(2)+'% · 严重错误 '+report.summary.severe_error_count+' 个';reportBox.classList.remove('hidden');q('#confirm-final').disabled=true;q('#cancel-final').textContent='关闭'}
    async function boot(){try{const data=await api('/api/bootstrap');q('#corpus-hash').textContent=data.corpus_hash;q('#eligible-count').textContent=data.eligible_record_count+' 条（本轮抽取 50 条）';if(data.has_session){const session=await api('/api/session');showDesk(session)}else q('#start-button').disabled=false}catch(error){showError(error)}}
    q('#start-button').onclick=async()=>{try{q('#start-button').disabled=true;q('#start-button').textContent='正在锁定样本…';const random=new Uint8Array(32);crypto.getRandomValues(random);const value='sha256:'+Array.from(random,(byte)=>byte.toString(16).padStart(2,'0')).join('');const session=await api('/api/session',{method:'POST',body:JSON.stringify({challenge_value:value,issuer_reference:'owner-browser-random-challenge'})});showDesk(session)}catch(error){showError(error);q('#start-button').disabled=false;q('#start-button').textContent='生成随机挑战并开始审核'}};
    q('#finish-button').onclick=()=>q('#final-panel').classList.remove('hidden');q('#cancel-final').onclick=()=>q('#final-panel').classList.add('hidden');q('#confirm-final').onclick=async()=>{try{const reference=q('#reviewer-reference').value.trim();if(!reference)throw new Error('请填写审核人参考号');if(!q('#independence').checked)throw new Error('请先确认独立性声明');q('#confirm-final').disabled=true;const result=await api('/api/finalize',{method:'POST',body:JSON.stringify({reviewer_reference:reference,independence_confirmed:true})});showReport(result.report)}catch(error){showError(error);q('#confirm-final').disabled=false}};boot();
  </script>
</body>
</html>`;
}

async function main(): Promise<void> {
  const args = parseStructuredRuleBlindReviewUiArgs(process.argv.slice(2));
  const store = await createFileStructuredRuleBlindReviewUiStore(args);
  const app = createStructuredRuleBlindReviewUiApp(store);
  app.listen(args.port, "127.0.0.1", () => {
    process.stdout.write(
      `\n审核台已启动：http://127.0.0.1:${args.port}\n` +
      `审核结果仅保存到：${path.resolve(args.output_dir)}\n` +
      "按 Ctrl+C 停止。\n"
    );
  });
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
