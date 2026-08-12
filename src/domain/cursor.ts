import { createHmac, timingSafeEqual } from "node:crypto";

import { canonicalJson } from "./search-normalization.js";

type CursorPayload = {
  readonly version: 1;
  readonly filter_hash: string;
  readonly last_verified_at: string;
  readonly offer_id: string;
  readonly expires_at: number;
};

export type CursorSortTuple = {
  readonly last_verified_at: string;
  readonly offer_id: string;
};

export type CursorCodecOptions = {
  readonly secret: string;
  readonly now: () => Date;
};

export class CursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CursorError";
  }
}

export class CursorCodec {
  readonly #secret: string;
  readonly #now: () => Date;

  constructor(options: CursorCodecOptions) {
    if (Buffer.byteLength(options.secret) < 32) {
      throw new Error("cursor secret must contain at least 32 bytes");
    }
    this.#secret = options.secret;
    this.#now = options.now;
  }

  encode(input: { readonly filter_hash: string } & CursorSortTuple): string {
    const payload: CursorPayload = {
      version: 1,
      filter_hash: input.filter_hash,
      last_verified_at: input.last_verified_at,
      offer_id: input.offer_id,
      expires_at: this.#now().getTime() + 24 * 60 * 60 * 1_000
    };
    const encodedPayload = Buffer.from(canonicalJson(payload)).toString("base64url");
    return `${encodedPayload}.${this.#sign(encodedPayload)}`;
  }

  decode(token: string, expectedFilterHash: string): CursorSortTuple {
    const parts = token.split(".");
    if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
      throw new CursorError("invalid cursor");
    }
    const [encodedPayload, suppliedSignature] = parts;
    const expectedSignature = this.#sign(encodedPayload);
    const suppliedBytes = Buffer.from(suppliedSignature);
    const expectedBytes = Buffer.from(expectedSignature);

    if (
      suppliedBytes.byteLength !== expectedBytes.byteLength ||
      !timingSafeEqual(suppliedBytes, expectedBytes)
    ) {
      throw new CursorError("invalid cursor");
    }

    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    } catch {
      throw new CursorError("invalid cursor");
    }
    if (!isCursorPayload(payload)) {
      throw new CursorError("invalid cursor");
    }
    if (payload.filter_hash !== expectedFilterHash) {
      throw new CursorError("cursor does not belong to this query");
    }
    if (this.#now().getTime() > payload.expires_at) {
      throw new CursorError("cursor has expired");
    }

    return {
      last_verified_at: payload.last_verified_at,
      offer_id: payload.offer_id
    };
  }

  #sign(encodedPayload: string): string {
    return createHmac("sha256", this.#secret)
      .update(encodedPayload)
      .digest("base64url");
  }
}

function isCursorPayload(value: unknown): value is CursorPayload {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return candidate.version === 1 &&
    typeof candidate.filter_hash === "string" &&
    typeof candidate.last_verified_at === "string" &&
    typeof candidate.offer_id === "string" &&
    typeof candidate.expires_at === "number" &&
    Number.isFinite(candidate.expires_at);
}
