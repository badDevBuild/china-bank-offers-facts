import { timingSafeEqual } from "node:crypto";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand
} from "@aws-sdk/client-s3";
import { z } from "zod";

import { createRawSnapshot } from "../domain/raw-snapshot.js";
import {
  S3ObjectReader,
  type S3ObjectReadClient
} from "../storage/s3-object-reader.js";
import { S3SnapshotStore } from "../storage/s3-snapshot-store.js";

type SmokeCommand = HeadBucketCommand | HeadObjectCommand | PutObjectCommand |
  GetObjectCommand | DeleteObjectCommand;

export type S3StorageSmokeClient = Readonly<{
  send: (command: SmokeCommand) => Promise<unknown>;
}>;

type HeadObjectResult = Readonly<{
  ContentLength?: number;
  ContentType?: string;
  Metadata?: Readonly<Record<string, string | undefined>>;
}>;

export const S3StorageSmokeEvidenceSchema = z.object({
  schema_version: z.literal("s3-storage-smoke-evidence/v1"),
  checked_at: z.iso.datetime(),
  target: z.object({
    endpoint_host: z.string().min(1),
    bucket: z.string().min(1),
    region: z.string().min(1)
  }).strict(),
  object_key: z.string().min(1),
  checks: z.object({
    bucket_reachable: z.boolean(),
    local_hash_guard: z.boolean(),
    object_stored: z.boolean(),
    head_length: z.boolean(),
    head_content_type: z.boolean(),
    head_content_hash_metadata: z.boolean(),
    head_source_id_metadata: z.boolean(),
    get_bytes: z.boolean(),
    idempotent_retry: z.boolean(),
    cleanup_confirmed: z.boolean()
  }).strict(),
  result: z.enum(["passed", "failed"]),
  failure: z.object({
    code: z.enum([
      "bucket_unreachable",
      "local_hash_guard_failed",
      "object_write_failed",
      "head_verification_failed",
      "get_verification_failed",
      "idempotent_retry_failed",
      "cleanup_failed"
    ])
  }).strict().optional()
}).strict().superRefine((evidence, context) => {
  if (evidence.result === "passed" && evidence.failure !== undefined) {
    context.addIssue({
      code: "custom",
      message: "passing evidence must not contain a failure"
    });
  }
  if (evidence.result === "failed" && evidence.failure === undefined) {
    context.addIssue({
      code: "custom",
      message: "failed evidence requires a failure"
    });
  }
});

export type S3StorageSmokeEvidence = z.infer<
  typeof S3StorageSmokeEvidenceSchema
>;

type SmokeFailureCode = NonNullable<
  S3StorageSmokeEvidence["failure"]
>["code"];

export type S3StorageSmokeOptions = Readonly<{
  client: S3StorageSmokeClient;
  endpoint_host: string;
  bucket: string;
  region: string;
  now: () => Date;
  random_uuid: () => string;
}>;

const SOURCE_ID = "STORAGE_SMOKE_V1";
const CONTENT_TYPE = "application/json";

function metadataValue(
  metadata: Readonly<Record<string, string | undefined>> | undefined,
  key: string
): string | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const expected = key.toLowerCase();
  for (const [candidate, value] of Object.entries(metadata)) {
    if (candidate.toLowerCase() === expected) {
      return value;
    }
  }
  return undefined;
}

function isNotFound(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const candidate = error as {
    readonly name?: unknown;
    readonly Code?: unknown;
    readonly $metadata?: { readonly httpStatusCode?: unknown };
  };
  return candidate.name === "NotFound" ||
    candidate.name === "NoSuchKey" ||
    candidate.Code === "NoSuchKey" ||
    candidate.$metadata?.httpStatusCode === 404;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function emptyChecks(): S3StorageSmokeEvidence["checks"] {
  return {
    bucket_reachable: false,
    local_hash_guard: false,
    object_stored: false,
    head_length: false,
    head_content_type: false,
    head_content_hash_metadata: false,
    head_source_id_metadata: false,
    get_bytes: false,
    idempotent_retry: false,
    cleanup_confirmed: false
  };
}

export async function runS3StorageSmoke(
  options: S3StorageSmokeOptions
): Promise<S3StorageSmokeEvidence> {
  const checkedAt = options.now().toISOString();
  const payload = Buffer.from(`${JSON.stringify({
    schema_version: "s3-storage-smoke-payload/v1",
    nonce: options.random_uuid(),
    created_at: checkedAt
  })}\n`, "utf8");
  const snapshot = createRawSnapshot({
    source_id: SOURCE_ID,
    fetched_at: checkedAt,
    requested_url: "https://storage-smoke.invalid/object",
    final_url: "https://storage-smoke.invalid/object",
    http_status: 200,
    content_type: CONTENT_TYPE,
    content: payload,
    parser_version: "storage-smoke/v1",
    adapter_version: "storage-smoke/v1"
  });
  const checks = emptyChecks();
  let failure: SmokeFailureCode | undefined;
  let objectMayExist = false;
  const store = new S3SnapshotStore(options.client, options.bucket);

  try {
    await options.client.send(new HeadBucketCommand({
      Bucket: options.bucket
    }));
    checks.bucket_reachable = true;
  } catch {
    failure = "bucket_unreachable";
  }

  if (failure === undefined) {
    try {
      await store.put(snapshot, Buffer.from("wrong bytes", "utf8"));
      failure = "local_hash_guard_failed";
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "snapshot bytes do not match content_hash"
      ) {
        checks.local_hash_guard = true;
      } else {
        failure = "local_hash_guard_failed";
      }
    }
  }

  if (failure === undefined) {
    try {
      await options.client.send(new HeadObjectCommand({
        Bucket: options.bucket,
        Key: snapshot.object_key
      }));
      failure = "object_write_failed";
    } catch (error) {
      if (isNotFound(error)) {
        objectMayExist = true;
      } else {
        failure = "object_write_failed";
      }
    }
  }

  if (failure === undefined) {
    try {
      const result = await store.put(snapshot, payload);
      if (result !== "stored") {
        failure = "object_write_failed";
      } else {
        checks.object_stored = true;
      }
    } catch {
      failure = "object_write_failed";
    }
  }

  if (failure === undefined) {
    try {
      const head = await options.client.send(new HeadObjectCommand({
        Bucket: options.bucket,
        Key: snapshot.object_key
      })) as HeadObjectResult;
      checks.head_length = head.ContentLength === snapshot.byte_length;
      checks.head_content_type = head.ContentType === CONTENT_TYPE;
      checks.head_content_hash_metadata =
        metadataValue(head.Metadata, "content-hash") === snapshot.content_hash;
      checks.head_source_id_metadata =
        metadataValue(head.Metadata, "source-id") === SOURCE_ID;
      if (
        !checks.head_length || !checks.head_content_type ||
        !checks.head_content_hash_metadata || !checks.head_source_id_metadata
      ) {
        failure = "head_verification_failed";
      }
    } catch {
      failure = "head_verification_failed";
    }
  }

  if (failure === undefined) {
    try {
      const readerClient: S3ObjectReadClient = {
        send: async (command) => await options.client.send(command) as
          Awaited<ReturnType<S3ObjectReadClient["send"]>>
      };
      const read = await new S3ObjectReader(
        readerClient,
        options.bucket,
        payload.byteLength + 1
      ).read(snapshot.object_key);
      checks.get_bytes = sameBytes(read, payload);
      if (!checks.get_bytes) {
        failure = "get_verification_failed";
      }
    } catch {
      failure = "get_verification_failed";
    }
  }

  if (failure === undefined) {
    try {
      checks.idempotent_retry =
        await store.put(snapshot, payload) === "already_present";
      if (!checks.idempotent_retry) {
        failure = "idempotent_retry_failed";
      }
    } catch {
      failure = "idempotent_retry_failed";
    }
  }

  if (objectMayExist) {
    try {
      await options.client.send(new DeleteObjectCommand({
        Bucket: options.bucket,
        Key: snapshot.object_key
      }));
      try {
        await options.client.send(new HeadObjectCommand({
          Bucket: options.bucket,
          Key: snapshot.object_key
        }));
      } catch (error) {
        if (isNotFound(error)) {
          checks.cleanup_confirmed = true;
        } else {
          throw error;
        }
      }
      if (!checks.cleanup_confirmed) {
        failure = "cleanup_failed";
      }
    } catch {
      failure = "cleanup_failed";
    }
  }

  const evidence: S3StorageSmokeEvidence = {
    schema_version: "s3-storage-smoke-evidence/v1",
    checked_at: checkedAt,
    target: {
      endpoint_host: options.endpoint_host,
      bucket: options.bucket,
      region: options.region
    },
    object_key: snapshot.object_key,
    checks,
    result: failure === undefined ? "passed" : "failed",
    ...(failure === undefined ? {} : { failure: { code: failure } })
  };
  return S3StorageSmokeEvidenceSchema.parse(evidence);
}
