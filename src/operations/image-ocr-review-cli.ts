import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";

import {
  buildImageOcrReviewReport,
  type ImageOcrRecognition
} from "../application/image-ocr-review.js";
import { loadIngestionConfig } from "../config/ingestion-config.js";
import { S3ObjectReader } from "../storage/s3-object-reader.js";

const execFileAsync = promisify(execFile);
const MAX_CORPUS_BYTES = 128 * 1024 * 1024;
const HELPER_PATH = resolve("scripts/macos-vision-ocr.swift");

const VisionOutputSchema = z.object({
  engine_version: z.string().min(1),
  lines: z.array(z.object({
    text: z.string(),
    confidence: z.number().min(0).max(1)
  }).strict())
}).strict();

export type ImageOcrReviewCliArgs = Readonly<{
  corpus_path: string;
  generated_at: string;
  output_path: string;
}>;

function cliError(code: string): Error {
  return new Error(code);
}

function requireValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
    throw cliError("image_ocr_cli_flag_value_required");
  }
  return value.trim();
}

function jsonPath(value: string, code: string): string {
  if (extname(value).toLocaleLowerCase("und") !== ".json") throw cliError(code);
  return value;
}

export function parseImageOcrReviewCliArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): ImageOcrReviewCliArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  let corpusPath: string | null = null;
  let outputPath: string | null = null;
  let generatedAt = now().toISOString();
  const allowed = new Set(["--corpus", "--generated-at", "--output"]);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag === undefined || !allowed.has(flag)) {
      throw cliError("image_ocr_cli_unknown_flag");
    }
    const value = requireValue(args, index);
    if (flag === "--corpus") {
      corpusPath = jsonPath(value, "image_ocr_cli_corpus_path_invalid");
    } else if (flag === "--output") {
      outputPath = jsonPath(value, "image_ocr_cli_output_path_invalid");
    } else {
      const parsed = new Date(value);
      if (!Number.isFinite(parsed.valueOf())) {
        throw cliError("image_ocr_cli_generated_at_invalid");
      }
      generatedAt = parsed.toISOString();
    }
  }
  if (corpusPath === null) throw cliError("image_ocr_cli_corpus_required");
  if (outputPath === null) throw cliError("image_ocr_cli_output_required");
  return {
    corpus_path: corpusPath,
    generated_at: generatedAt,
    output_path: outputPath
  };
}

async function readCorpus(path: string): Promise<unknown> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > MAX_CORPUS_BYTES
  ) throw cliError("image_ocr_cli_corpus_file_unsafe");
  try {
    return JSON.parse(await readFile(absolute, "utf8")) as unknown;
  } catch {
    throw cliError("image_ocr_cli_corpus_file_invalid");
  }
}

async function writePrivateArtifact(path: string, contents: string): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, destination);
}

function suffixFor(contentType: string): string {
  const normalized = contentType.toLocaleLowerCase("und");
  if (normalized.includes("png")) return ".png";
  if (normalized.includes("webp")) return ".webp";
  return ".jpg";
}

async function recognizeWithMacosVision(
  content: Uint8Array,
  contentType: string,
  languageHints: readonly string[]
): Promise<ImageOcrRecognition> {
  if (process.platform !== "darwin") {
    throw new Error("image_ocr_macos_vision_unavailable");
  }
  const helper = await lstat(HELPER_PATH);
  if (helper.isSymbolicLink() || !helper.isFile()) {
    throw new Error("image_ocr_helper_unsafe");
  }
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "agent-offers-ocr-"));
  const imagePath = join(temporaryDirectory, `evidence${suffixFor(contentType)}`);
  try {
    await writeFile(imagePath, content, { flag: "wx", mode: 0o600 });
    const result = await execFileAsync("/usr/bin/swift", [
      HELPER_PATH,
      imagePath,
      ...languageHints
    ], {
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8"
    });
    return VisionOutputSchema.parse(JSON.parse(result.stdout) as unknown);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const args = parseImageOcrReviewCliArgs(process.argv.slice(2));
  const config = loadIngestionConfig(process.env);
  const corpus = await readCorpus(args.corpus_path);
  const s3 = new S3Client({
    endpoint: config.s3_endpoint,
    region: config.s3_region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.s3_access_key_id,
      secretAccessKey: config.s3_secret_access_key
    }
  });
  try {
    const reader = new S3ObjectReader(s3, config.s3_bucket);
    const report = await buildImageOcrReviewReport(corpus, {
      generated_at: args.generated_at,
      engine: "macos_vision",
      language_hints: ["zh-Hans", "en-US"],
      read_content: (key) => reader.read(key),
      recognize: recognizeWithMacosVision
    });
    await writePrivateArtifact(
      args.output_path,
      `${JSON.stringify(report, null, 2)}\n`
    );
    process.stdout.write(`${JSON.stringify({
      result: "evaluated",
      output_path: resolve(args.output_path),
      report_hash: report.report_hash,
      counts: report.counts,
      limitations: report.limitations
    })}\n`);
  } finally {
    s3.destroy();
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^image_ocr_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "image_ocr_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
