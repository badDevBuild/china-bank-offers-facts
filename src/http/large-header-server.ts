import {
  createServer,
  type RequestListener,
  type Server
} from "node:http";

import { X402_HEADER_BLOCK_LIMIT_BYTES } from
  "../payment/x402-adapter.js";

/** Explicit ordinary-size header boundary for compact x402 metadata. */
export function createAgentOffersHttpServer(
  listener: RequestListener
): Server {
  return createServer({
    maxHeaderSize: X402_HEADER_BLOCK_LIMIT_BYTES
  }, listener);
}
