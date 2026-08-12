import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";

import { loadS3StorageSmokeConfig } from
  "../config/s3-storage-smoke-config.js";
import { runS3StorageSmoke, type S3StorageSmokeClient } from
  "./s3-storage-smoke.js";

type Environment = Readonly<Record<string, string | undefined>>;

export type S3StorageSmokeCliOptions = Readonly<{
  environment: Environment;
  create_client: (config: Readonly<{
    endpoint: string;
    region: string;
    access_key_id: string;
    secret_access_key: string;
  }>) => Readonly<{
    client: S3StorageSmokeClient;
    destroy: () => void;
  }>;
  write_evidence: (path: string, contents: string) => Promise<void>;
  now: () => Date;
  random_uuid: () => string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}>;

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
    schema_version: "s3-storage-smoke-cli-error/v1",
    error: { code }
  });
}

export async function runS3StorageSmokeCli(
  options: S3StorageSmokeCliOptions
): Promise<number> {
  let config;
  try {
    config = loadS3StorageSmokeConfig(options.environment);
  } catch {
    options.stderr(errorLine("invalid_storage_smoke_configuration"));
    return 2;
  }

  let created;
  try {
    created = options.create_client({
      endpoint: config.s3_endpoint,
      region: config.s3_region,
      access_key_id: config.s3_access_key_id,
      secret_access_key: config.s3_secret_access_key
    });
  } catch {
    options.stderr(errorLine("storage_smoke_client_initialization_failed"));
    return 2;
  }

  try {
    const evidence = await runS3StorageSmoke({
      client: created.client,
      endpoint_host: config.s3_endpoint_host,
      bucket: config.s3_bucket,
      region: config.s3_region,
      now: options.now,
      random_uuid: options.random_uuid
    });
    const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
    try {
      await options.write_evidence(config.evidence_path, serialized);
    } catch {
      options.stderr(errorLine("storage_smoke_evidence_write_failed"));
      return 2;
    }
    options.stdout(serialized.trimEnd());
    return evidence.result === "passed" ? 0 : 1;
  } finally {
    created.destroy();
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const exitCode = await runS3StorageSmokeCli({
    environment: process.env,
    create_client: (config) => {
      const s3 = new S3Client({
        endpoint: config.endpoint,
        region: config.region,
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.access_key_id,
          secretAccessKey: config.secret_access_key
        }
      });
      return {
        client: {
          send: (command) => {
            if (command instanceof HeadBucketCommand) {
              return s3.send(command);
            }
            if (command instanceof HeadObjectCommand) {
              return s3.send(command);
            }
            if (command instanceof PutObjectCommand) {
              return s3.send(command);
            }
            if (command instanceof GetObjectCommand) {
              return s3.send(command);
            }
            if (command instanceof DeleteObjectCommand) {
              return s3.send(command);
            }
            throw new Error("unsupported storage smoke command");
          }
        },
        destroy: () => s3.destroy()
      };
    },
    write_evidence: writeEvidenceAtomic,
    now: () => new Date(),
    random_uuid: randomUUID,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
  process.exitCode = exitCode;
}
