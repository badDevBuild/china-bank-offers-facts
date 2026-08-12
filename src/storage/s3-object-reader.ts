import { GetObjectCommand } from "@aws-sdk/client-s3";

type ObjectBody = Readonly<{
  transformToByteArray: () => Promise<Uint8Array>;
}>;

type ObjectResponse = Readonly<{
  ContentLength?: number;
  Body?: ObjectBody;
}>;

export type S3ObjectReadClient = Readonly<{
  send: (command: GetObjectCommand) => Promise<ObjectResponse>;
}>;

const DEFAULT_MAX_BYTES = 12 * 1024 * 1024;

export class S3ObjectReader {
  readonly #client: S3ObjectReadClient;
  readonly #bucket: string;
  readonly #maxBytes: number;

  constructor(
    client: S3ObjectReadClient,
    bucket: string,
    maxBytes = DEFAULT_MAX_BYTES
  ) {
    if (bucket.trim().length === 0) {
      throw new Error("structured_rule_content_bucket_required");
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new Error("structured_rule_content_limit_invalid");
    }
    this.#client = client;
    this.#bucket = bucket;
    this.#maxBytes = maxBytes;
  }

  async read(objectKey: string): Promise<Uint8Array> {
    if (
      objectKey.trim().length === 0 || objectKey.startsWith("/") ||
      objectKey.includes("..")
    ) {
      throw new Error("structured_rule_content_key_invalid");
    }
    const response = await this.#client.send(new GetObjectCommand({
      Bucket: this.#bucket,
      Key: objectKey
    }));
    if (
      response.ContentLength !== undefined &&
      response.ContentLength > this.#maxBytes
    ) {
      throw new Error("structured_rule_content_too_large");
    }
    if (response.Body === undefined) {
      throw new Error("structured_rule_content_body_missing");
    }
    const content = await response.Body.transformToByteArray();
    if (content.byteLength === 0) {
      throw new Error("structured_rule_content_empty");
    }
    if (content.byteLength > this.#maxBytes) {
      throw new Error("structured_rule_content_too_large");
    }
    return content;
  }
}
