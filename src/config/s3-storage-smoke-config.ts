export type S3StorageSmokeConfig = Readonly<{
  s3_endpoint: string;
  s3_endpoint_host: string;
  s3_bucket: string;
  s3_region: string;
  s3_access_key_id: string;
  s3_secret_access_key: string;
  evidence_path: string;
}>;

type Environment = Readonly<Record<string, string | undefined>>;

function required(environment: Environment, name: string): string {
  const value = environment[name]?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function loadS3StorageSmokeConfig(
  environment: Environment
): S3StorageSmokeConfig {
  const endpoint = required(environment, "S3_ENDPOINT");
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw new Error("S3_ENDPOINT must be a valid URL");
  }
  if (!new Set(["http:", "https:"]).has(parsedEndpoint.protocol)) {
    throw new Error("S3_ENDPOINT must use http or https");
  }
  if (parsedEndpoint.username !== "" || parsedEndpoint.password !== "") {
    throw new Error("S3_ENDPOINT must not contain credentials");
  }

  return {
    s3_endpoint: endpoint,
    s3_endpoint_host: parsedEndpoint.host,
    s3_bucket: required(environment, "S3_BUCKET"),
    s3_region: environment.S3_REGION?.trim() || "auto",
    s3_access_key_id: required(environment, "S3_ACCESS_KEY_ID"),
    s3_secret_access_key: required(environment, "S3_SECRET_ACCESS_KEY"),
    evidence_path: environment.S3_SMOKE_EVIDENCE_PATH?.trim() ||
      "artifacts/s3-storage-smoke.json"
  };
}
