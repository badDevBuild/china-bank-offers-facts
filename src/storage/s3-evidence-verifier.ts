import { HeadObjectCommand } from "@aws-sdk/client-s3";

export type RawObjectEvidence = Readonly<{
  object_key: string;
  content_hash: string;
  byte_length: number;
}>;

type HeadObjectClient = Readonly<{
  send(command: HeadObjectCommand): Promise<unknown>;
}>;

type HeadObjectResult = Readonly<{
  ContentLength?: unknown;
  Metadata?: Readonly<Record<string, string | undefined>>;
}>;

export class S3EvidenceVerifier {
  readonly #client: HeadObjectClient;
  readonly #bucket: string;

  constructor(client: HeadObjectClient, bucket: string) {
    if (bucket.trim().length === 0) {
      throw new Error("evidence bucket is required");
    }
    this.#client = client;
    this.#bucket = bucket;
  }

  async verifiedCount(evidence: readonly RawObjectEvidence[]): Promise<number> {
    let verified = 0;
    const concurrency = 8;
    for (let offset = 0; offset < evidence.length; offset += concurrency) {
      const batch = evidence.slice(offset, offset + concurrency);
      const results = await Promise.all(batch.map(async (item) => {
        try {
          const response = await this.#client.send(new HeadObjectCommand({
            Bucket: this.#bucket,
            Key: item.object_key
          })) as HeadObjectResult;
          return response.ContentLength === item.byte_length &&
            response.Metadata?.["content-hash"] === item.content_hash;
        } catch {
          return false;
        }
      }));
      verified += results.filter(Boolean).length;
    }
    return verified;
  }
}
