import {
  GET_BANK_OFFERS_TOOL,
  LIST_SUPPORTED_BANKS_TOOL,
} from "../mcp/server.js";

type JsonObject = Record<string, unknown>;

export type RemoteMcpSmokeClient = {
  readonly listTools: () => Promise<{
    readonly tools: readonly { readonly name: string }[];
  }>;
  readonly callTool: (input: {
    readonly name: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
  }) => Promise<unknown>;
};

export type RemoteMcpSmokeOptions = {
  readonly client: RemoteMcpSmokeClient;
  readonly endpoint: string;
  readonly expected_network: string;
  readonly expected_amount: string;
  readonly now: () => Date;
};

export type RemoteMcpSmokeEvidence = {
  readonly checked_at: string;
  readonly endpoint: string;
  readonly tools: readonly ["list_supported_banks", "get_bank_offers"];
  readonly capability: {
    readonly coverage_version: string;
    readonly bank_count: number;
    readonly searchable_bank_count: number;
  };
  readonly unsupported_bank_preflight: "free_error_before_payment";
  readonly payment_challenge: {
    readonly bank_code: string;
    readonly scheme: "exact";
    readonly network: string;
    readonly amount: string;
    readonly asset: string;
    readonly pay_to: string;
  };
  readonly settlement_attempted: false;
};

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function structuredContent(result: unknown, label: string): JsonObject {
  const envelope = object(result, label);
  const structured = envelope["structuredContent"];
  if (structured !== undefined) {
    return object(structured, `${label}.structuredContent`);
  }
  const content = envelope["content"];
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error(`${label} has no structured or text content`);
  }
  const first = object(content[0], `${label}.content[0]`);
  if (first["type"] !== "text" || typeof first["text"] !== "string") {
    throw new Error(`${label} first content item must be text`);
  }
  try {
    return object(JSON.parse(first["text"]), `${label} text JSON`);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${label} text content must be JSON`);
    }
    throw error;
  }
}

function isError(result: unknown): boolean {
  return object(result, "MCP tool result")["isError"] === true;
}

function stringField(value: JsonObject, name: string, label: string): string {
  const field = value[name];
  if (typeof field !== "string" || field === "") {
    throw new Error(`${label}.${name} must be a non-empty string`);
  }
  return field;
}

function unsupportedBankCode(bankCodes: ReadonlySet<string>): string {
  for (let index = 0; index < 100; index += 1) {
    const candidate = index === 0 ? "ZZZ_UNSUPPORTED" : `ZZZ_UNSUPPORTED_${index}`;
    if (!bankCodes.has(candidate)) {
      return candidate;
    }
  }
  throw new Error("could not create an unsupported bank probe code");
}

export async function inspectRemoteMcpContract(
  options: RemoteMcpSmokeOptions
): Promise<RemoteMcpSmokeEvidence> {
  const checkedAt = options.now();
  if (!Number.isFinite(checkedAt.getTime())) {
    throw new Error("remote MCP smoke time must be valid");
  }
  const tools = await options.client.listTools();
  const names = tools.tools.map((tool) => tool.name).sort();
  const expectedNames = [
    LIST_SUPPORTED_BANKS_TOOL,
    GET_BANK_OFFERS_TOOL
  ].sort();
  if (names.length !== 2 || names.some((name, index) =>
    name !== expectedNames[index]
  )) {
    throw new Error("remote MCP must expose exactly the two approved tools");
  }

  const capabilityResult = await options.client.callTool({
    name: LIST_SUPPORTED_BANKS_TOOL
  });
  if (isError(capabilityResult)) {
    throw new Error("list_supported_banks returned an MCP error");
  }
  const capability = structuredContent(capabilityResult, LIST_SUPPORTED_BANKS_TOOL);
  const coverageVersion = stringField(
    capability,
    "coverage_version",
    LIST_SUPPORTED_BANKS_TOOL
  );
  const rawBanks = capability["banks"];
  if (!Array.isArray(rawBanks) || rawBanks.length === 0) {
    throw new Error("list_supported_banks must contain at least one bank");
  }
  const banks = rawBanks.map((bank, index) =>
    object(bank, `list_supported_banks.banks[${index}]`)
  );
  const bankCodes = new Set(banks.map((bank) =>
    stringField(bank, "bank_code", "bank capability")
  ));
  const searchable = banks.filter((bank) => bank["search_enabled"] === true);
  if (searchable.length === 0) {
    throw new Error("list_supported_banks must contain a searchable bank");
  }

  const unsupported = await options.client.callTool({
    name: GET_BANK_OFFERS_TOOL,
    arguments: { bank_code: unsupportedBankCode(bankCodes) }
  });
  if (!isError(unsupported)) {
    throw new Error("unsupported bank probe unexpectedly succeeded");
  }
  const unsupportedBody = structuredContent(unsupported, "unsupported bank probe");
  const unsupportedError = object(
    unsupportedBody["error"],
    "unsupported bank probe.error"
  );
  if (unsupportedError["code"] !== "unsupported_bank") {
    throw new Error("unsupported bank was not rejected before payment");
  }
  const unsupportedMeta = object(unsupported, "unsupported bank probe")["_meta"];
  if (
    unsupportedMeta !== undefined &&
    object(unsupportedMeta, "unsupported bank probe._meta")["x402/payment-response"] !==
      undefined
  ) {
    throw new Error("unsupported bank probe included a payment response");
  }

  const bankCode = stringField(searchable[0]!, "bank_code", "searchable bank");
  const challengeResult = await options.client.callTool({
    name: GET_BANK_OFFERS_TOOL,
    arguments: { bank_code: bankCode }
  });
  if (!isError(challengeResult)) {
    throw new Error("unpaid supported-bank query did not return a challenge");
  }
  const challenge = structuredContent(challengeResult, "search payment challenge");
  if (challenge["x402Version"] !== 2) {
    throw new Error("search payment challenge must use x402 v2");
  }
  const resource = object(challenge["resource"], "search payment challenge.resource");
  if (resource["url"] !== `mcp://tool/${GET_BANK_OFFERS_TOOL}`) {
    throw new Error("search payment challenge resource does not match the MCP tool");
  }
  const accepts = challenge["accepts"];
  if (!Array.isArray(accepts) || accepts.length !== 1) {
    throw new Error("search payment challenge must contain exactly one payment option");
  }
  const accepted = object(accepts[0], "search payment challenge.accepts[0]");
  if (
    accepted["scheme"] !== "exact" ||
    accepted["network"] !== options.expected_network ||
    accepted["amount"] !== options.expected_amount
  ) {
    throw new Error("search payment challenge does not match the pinned price tuple");
  }

  return {
    checked_at: checkedAt.toISOString(),
    endpoint: options.endpoint,
    tools: [LIST_SUPPORTED_BANKS_TOOL, GET_BANK_OFFERS_TOOL],
    capability: {
      coverage_version: coverageVersion,
      bank_count: banks.length,
      searchable_bank_count: searchable.length
    },
    unsupported_bank_preflight: "free_error_before_payment",
    payment_challenge: {
      bank_code: bankCode,
      scheme: "exact",
      network: stringField(accepted, "network", "accepted payment"),
      amount: stringField(accepted, "amount", "accepted payment"),
      asset: stringField(accepted, "asset", "accepted payment"),
      pay_to: stringField(accepted, "payTo", "accepted payment")
    },
    settlement_attempted: false
  };
}
