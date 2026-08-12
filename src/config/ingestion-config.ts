import {
  loadDatabasePoolMode,
  type DatabasePoolMode
} from "./database-pool-mode.js";

export type IngestionConfig = {
  readonly database_url: string;
  readonly database_pool_mode: DatabasePoolMode;
  readonly s3_endpoint: string;
  readonly s3_bucket: string;
  readonly s3_region: string;
  readonly s3_access_key_id: string;
  readonly s3_secret_access_key: string;
  readonly detail_delay_ms: number;
  readonly ingestion_attempt_id: string | null;
};

type Environment = Readonly<Record<string, string | undefined>>;

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function parsedUrl(value: string, name: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
}

export function loadIngestionConfig(environment: Environment): IngestionConfig {
  const databaseUrl = required(environment, "DATABASE_URL");
  const parsedDatabase = parsedUrl(databaseUrl, "DATABASE_URL");
  if (!new Set(["postgres:", "postgresql:"]).has(parsedDatabase.protocol)) {
    throw new Error("DATABASE_URL must use postgres or postgresql");
  }

  const s3Endpoint = required(environment, "S3_ENDPOINT");
  const parsedEndpoint = parsedUrl(s3Endpoint, "S3_ENDPOINT");
  if (!new Set(["http:", "https:"]).has(parsedEndpoint.protocol)) {
    throw new Error("S3_ENDPOINT must use http or https");
  }
  if (parsedEndpoint.username !== "" || parsedEndpoint.password !== "") {
    throw new Error("S3_ENDPOINT must not contain credentials");
  }

  const delay = Number(environment.DETAIL_DELAY_MS ?? "250");
  if (!Number.isInteger(delay) || delay < 0 || delay > 60_000) {
    throw new Error("DETAIL_DELAY_MS must be an integer between 0 and 60000");
  }
  const attemptId = environment.INGESTION_ATTEMPT_ID?.trim() || null;
  if (
    attemptId !== null &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
      .test(attemptId)
  ) {
    throw new Error("INGESTION_ATTEMPT_ID must be a UUID");
  }

  return {
    database_url: databaseUrl,
    database_pool_mode: loadDatabasePoolMode(environment),
    s3_endpoint: s3Endpoint,
    s3_bucket: required(environment, "S3_BUCKET"),
    s3_region: environment.S3_REGION?.trim() || "auto",
    s3_access_key_id: required(environment, "S3_ACCESS_KEY_ID"),
    s3_secret_access_key: required(environment, "S3_SECRET_ACCESS_KEY"),
    detail_delay_ms: delay,
    ingestion_attempt_id: attemptId
  };
}
