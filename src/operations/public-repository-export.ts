import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  writeFile
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type PublicFileCandidate = Readonly<{
  path: string;
  content: string;
  kind: "file" | "symlink";
}>;

export type PublicRepositoryExportResult = Readonly<{
  sourceRevision: string;
  fileCount: number;
}>;

const PUBLIC_ROOT_FILES = new Set([
  "Dockerfile",
  "pnpm-lock.yaml",
  "server.json",
  "tsconfig.build.json"
]);

const PUBLIC_SOURCE_PREFIXES = ["migrations/", "src/"] as const;

const BLOCKED_PATH_PREFIXES = [
  ".agents/",
  "artifacts/",
  "corpus/",
  "docs/incidents/",
  "docs/operations/",
  "docs/project-history/",
  "infra/automation/",
  "research/"
] as const;

const BLOCKED_CONTENT = [
  { label: "local user path", pattern: /\/Users\/shushu(?:\/|\b)/u },
  {
    label: "XHS access parameter",
    pattern: new RegExp("xsec_" + "token=", "iu")
  },
  {
    label: "private key",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u
  },
  { label: "GitHub token", pattern: /\bghp_[A-Za-z0-9]{30,}\b/u },
  { label: "OpenAI key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/u },
  { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  {
    label: "personal cloud SSH target",
    pattern: /\bubuntu@(?:\d{1,3}\.){3}\d{1,3}\b/u
  }
] as const;

const PUBLIC_README = `# China Bank Offers Facts

Source-linked offer documents from 17 Chinese banks for Agent callers.

Production MCP endpoint: <https://agent-offers-api-replitzip.replit.app/mcp>

## Product boundary

The service exposes two MCP tools:

- \`list_supported_banks\`: free capability and freshness check.
- \`get_bank_offers\`: one bank per request, with official text, official URLs,
  timestamps, hashes, and activity status.

It returns factual source material. It does not rank cards, recommend purchases,
or make customer-specific eligibility decisions. JSON-RPC batch requests are
not supported.

The paid query price is 0.01 USDC on Base mainnet through x402. Connecting to
the MCP endpoint does not authorize payment. A caller without x402 support can
use the free tool and will receive a payment challenge for the paid tool.

## Evidence vocabulary

- Directory listing proves discovery only.
- A free call proves connection and capability preflight only.
- HTTP 402 proves the unpaid challenge is reachable only.
- Chain settlement proves payment only.
- Successful delivery additionally requires a valid data response and durable
  delivery evidence.

## Local safe runtime

Requirements: Node.js 22-24 and pnpm 10.

\`\`\`bash
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm build
PAYMENT_MODE=disabled SERVICE_VISIBILITY=local OFFER_DATA_MODE=synthetic pnpm dev
\`\`\`

The default local runtime serves synthetic \`DEMO\` data with payments disabled.
It does not contain the production corpus or production credentials.

## Public-release status

This local candidate intentionally has no software license yet. Review
\`LICENSE-REVIEW.md\`. \`pnpm verify:public-release\` fails until the owner
chooses a license, replaces that file with \`LICENSE\`, and reruns the gate.

Security reports: see \`SECURITY.md\`. Contributions: see \`CONTRIBUTING.md\`.
`;

const PUBLIC_SECURITY = `# Security

## Reporting

Do not publish suspected credentials, payment signatures, wallet private keys,
database URLs, or production evidence in a public issue. Use a private GitHub
security advisory after the public repository exists.

## Supported surface

Security reports should identify the affected current source revision and the
reachable public HTTP or MCP operation. Public endpoint metadata, receiver
addresses and confirmed chain transactions are not secrets by themselves.

No report or test authorizes a real x402 payment, wallet signature, production
database mutation, or deployment.
`;

const PUBLIC_CONTRIBUTING = `# Contributing

Keep the product boundary narrow: one unified bank query, no per-bank tools and
no card recommendations. Preserve official source URLs, timestamps, hashes and
fail-closed freshness/coverage behavior.

Before proposing a change, run:

\`\`\`bash
pnpm test
pnpm typecheck
pnpm build
pnpm verify:public-candidate
\`\`\`

Never commit raw third-party research, production evidence, credentials,
wallet material, populated environment files or private operator runbooks.
`;

const LICENSE_REVIEW = `# License review required

This local public-repository candidate is not licensed for redistribution yet.
Choosing MIT, Apache-2.0, another license, or source-available terms is a legal
product decision reserved for the repository owner.

Before any public push, replace this file with a reviewed \`LICENSE\` file and
run \`pnpm verify:public-release\`.
`;

const PUBLICATION_CHECKLIST = `# Publication checklist

- [ ] Repository owner selected and reviewed a software license.
- [ ] \`LICENSE-REVIEW.md\` was replaced by \`LICENSE\`.
- [ ] Export was generated from the intended private source revision.
- [ ] \`pnpm install --frozen-lockfile\` completed in a clean clone.
- [ ] \`pnpm test\`, \`pnpm typecheck\`, and \`pnpm build\` passed.
- [ ] \`pnpm verify:public-release\` passed.
- [ ] No Git remote was added before owner review.
- [ ] No payment, production write, deployment, email, or paid directory action occurred.
`;

const PUBLIC_GITIGNORE = `node_modules/
dist/
coverage/
.env
.env.*
!.env.example
*.log
.DS_Store
`;

const PUBLIC_ENV_EXAMPLE = `PAYMENT_MODE=disabled
SERVICE_VISIBILITY=local
OFFER_DATA_MODE=synthetic
PUBLISHED_BANK_CODES=DEMO
BIND_HOST=127.0.0.1
PORT=4021
SEARCH_RATE_LIMIT_PER_MINUTE=60
TRUST_PROXY_HOPS=0
`;

const PUBLIC_TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "verbatimModuleSyntax": true,
    "types": ["node", "vitest/globals"],
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts", "test/**/*.ts", "vitest.config.ts"]
}
`;

const PUBLIC_VITEST_CONFIG = `import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    fileParallelism: false
  }
});
`;

const PUBLIC_CONTRACT_TEST = `import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import request from "supertest";
import { afterEach, describe, expect, test } from "vitest";

import { buildRuntimeApplication } from "../src/bootstrap.js";
import type { SupportedBanksSnapshot } from "../src/domain/bank-capability.js";
import { createAgentOffersMcpServer } from "../src/mcp/server.js";

const openServers: Array<ReturnType<typeof createAgentOffersMcpServer>> = [];
const openClients: Client[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map(async (client) => client.close()));
  await Promise.all(openServers.splice(0).map(async (server) => server.close()));
});

describe("public repository contract", () => {
  test("boots only the safe synthetic local runtime", async () => {
    const runtime = buildRuntimeApplication({
      PAYMENT_MODE: "disabled",
      SERVICE_VISIBILITY: "local",
      OFFER_DATA_MODE: "synthetic",
      PUBLISHED_BANK_CODES: "DEMO",
      CURSOR_SECRET: "0123456789abcdef0123456789abcdef"
    });

    const status = await request(runtime.app).get("/v1/status");
    const banks = await request(runtime.app).get("/v1/supported-banks");

    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ payment: { mode: "disabled" } });
    expect(banks.status).toBe(200);
    expect(banks.body.banks).toEqual([
      expect.objectContaining({ bank_code: "DEMO", search_enabled: true })
    ]);
    await runtime.close();
  });

  test("advertises exactly the free list tool and bounded paid query tool", async () => {
    const snapshot: SupportedBanksSnapshot = {
      coverage_version: \`sha256:\${"a".repeat(64)}\`,
      generated_at: "2026-08-12T00:00:00.000Z",
      valid_until: "2026-08-13T00:00:00.000Z",
      banks: [{
        bank_code: "DEMO",
        bank_name_zh: "合成演示银行",
        bank_name_en: "Synthetic Demo Bank",
        data_as_of: "2026-08-12T00:00:00.000Z",
        coverage_state: "complete",
        search_enabled: true,
        source_ids: ["SYNTHETIC_SAMPLE_ONLY"],
        published_offer_count: 1,
        limitations: [],
        query_basis: "source_documents",
        source_document_count: 1
      }]
    };
    const server = createAgentOffersMcpServer({
      supported_banks: async () => snapshot,
      source_first_bank_offers_service: {
        execute: async () => ({ http_status: 503, body: { error: "disabled" } })
      },
      payment_wrapper: async () => null,
      paid_search_enabled: false
    });
    const client = new Client({ name: "public-contract", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    openServers.push(server);
    openClients.push(client);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "get_bank_offers",
      "list_supported_banks"
    ]);
  });
});
`;

const PUBLIC_RELEASE_GATE = `import { lstat, readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const root = process.cwd();
const candidateMode = process.argv.includes("--candidate");
const blockedPrefixes = [".agents/", "artifacts/", "research/", "corpus/", "infra/automation/"];
const blockedContent = [
  ["local user path", /\\/Users\\/shushu(?:\\/|\\b)/u],
  ["XHS access parameter", new RegExp("xsec_" + "token=", "iu")],
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u],
  ["GitHub token", /\\bghp_[A-Za-z0-9]{30,}\\b/u],
  ["OpenAI key", /\\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\\b/u]
];

async function walk(directory) {
  const output = [];
  for (const name of await readdir(directory)) {
    if ([".git", "node_modules", "dist", "coverage"].includes(name)) continue;
    const absolute = join(directory, name);
    const stat = await lstat(absolute);
    const path = relative(root, absolute).split(sep).join("/");
    if (stat.isSymbolicLink()) throw new Error(\`symbolic link is forbidden: \${path}\`);
    if (stat.isDirectory()) output.push(...await walk(absolute));
    else output.push(path);
  }
  return output;
}

const files = await walk(root);
const blockers = [];
for (const path of files) {
  if (blockedPrefixes.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix))) {
    blockers.push(\`forbidden path: \${path}\`);
  }
  const content = await readFile(join(root, path), "utf8");
  for (const [label, pattern] of blockedContent) {
    if (pattern.test(content)) blockers.push(\`\${label}: \${path}\`);
  }
}

const hasLicense = files.includes("LICENSE");
const hasLicenseReview = files.includes("LICENSE-REVIEW.md");
if (candidateMode) {
  if (!hasLicenseReview || hasLicense) blockers.push("candidate must contain LICENSE-REVIEW.md and no LICENSE");
} else if (!hasLicense || hasLicenseReview) {
  blockers.push("release requires LICENSE and forbids LICENSE-REVIEW.md");
}

const mcpSource = await readFile(join(root, "src/mcp/server.ts"), "utf8");
const registeredTools = mcpSource.match(/server\\.registerTool\\(/gu) ?? [];
if (registeredTools.length !== 2 || !mcpSource.includes('"list_supported_banks"') || !mcpSource.includes('"get_bank_offers"')) {
  blockers.push("MCP contract must expose exactly list_supported_banks and get_bank_offers");
}

if (blockers.length > 0) {
  process.stderr.write(\`public release verification failed:\\n- \${blockers.join("\\n- ")}\\n\`);
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ ok: true, mode: candidateMode ? "candidate" : "release", file_count: files.length }) + "\\n");
}
`;

function publicPackage(sourcePackage: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({
    ...sourcePackage,
    name: "china-bank-offers-facts",
    private: true,
    description: "Public source candidate for the China Bank Offers Facts MCP service.",
    scripts: {
      build: "tsc -p tsconfig.build.json",
      dev: "tsx src/server.ts",
      start: "node dist/server.js",
      test: "vitest run",
      "test:watch": "vitest",
      typecheck: "tsc --noEmit",
      "verify:public-candidate": "node scripts/verify-public-release.mjs --candidate",
      "verify:public-release": "node scripts/verify-public-release.mjs"
    }
  }, null, 2)}\n`;
}

export function selectPublicSourcePaths(
  trackedPaths: readonly string[]
): string[] {
  return trackedPaths.filter((path) =>
    PUBLIC_ROOT_FILES.has(path) ||
    PUBLIC_SOURCE_PREFIXES.some((prefix) => path.startsWith(prefix))
  ).sort();
}

export function assertSafePublicFiles(
  files: readonly PublicFileCandidate[]
): void {
  const blockers: string[] = [];
  for (const file of files) {
    if (file.kind === "symlink") {
      blockers.push(`symbolic link is forbidden: ${file.path}`);
      continue;
    }
    if (BLOCKED_PATH_PREFIXES.some((prefix) =>
      file.path === prefix.slice(0, -1) || file.path.startsWith(prefix)
    )) {
      blockers.push(`forbidden path: ${file.path}`);
    }
    for (const check of BLOCKED_CONTENT) {
      if (check.pattern.test(file.content)) {
        blockers.push(`${check.label}: ${file.path}`);
      }
    }
  }
  if (blockers.length > 0) {
    const symbolicLinkOnly = blockers.length === 1 &&
      blockers[0]?.startsWith("symbolic link") === true;
    throw new Error(symbolicLinkOnly
      ? blockers[0]
      : `public repository safety check failed:\n- ${blockers.join("\n- ")}`);
  }
}

async function gitOutput(sourceRoot: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync("git", [...args], {
    cwd: sourceRoot,
    encoding: "utf8",
    maxBuffer: 20 * 1_024 * 1_024
  });
  return result.stdout.trim();
}

function ensureInside(root: string, path: string): string {
  const absolute = resolve(root, path);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!absolute.startsWith(prefix)) {
    throw new Error(`public export path escapes root: ${path}`);
  }
  return absolute;
}

async function assertDestinationAbsent(destination: string): Promise<void> {
  try {
    await lstat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`public export destination already exists: ${destination}`);
}

async function listCandidateFiles(root: string): Promise<PublicFileCandidate[]> {
  const output: PublicFileCandidate[] = [];
  async function walk(directory: string): Promise<void> {
    for (const name of await readdir(directory)) {
      const absolute = join(directory, name);
      const stat = await lstat(absolute);
      const path = relative(root, absolute).split(sep).join("/");
      if (stat.isSymbolicLink()) {
        output.push({ path, content: "", kind: "symlink" });
      } else if (stat.isDirectory()) {
        await walk(absolute);
      } else {
        output.push({
          path,
          content: (await readFile(absolute)).toString("utf8"),
          kind: "file"
        });
      }
    }
  }
  await walk(root);
  return output.sort((left, right) => left.path.localeCompare(right.path));
}

async function writeTemplate(
  destination: string,
  path: string,
  content: string
): Promise<void> {
  const absolute = ensureInside(destination, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, { encoding: "utf8", mode: 0o644 });
}

export async function exportPublicRepository(
  options: Readonly<{ sourceRoot: string; destination: string }>
): Promise<PublicRepositoryExportResult> {
  const sourceRoot = resolve(options.sourceRoot);
  const destination = resolve(options.destination);
  await assertDestinationAbsent(destination);

  const trackedOutput = await gitOutput(sourceRoot, ["ls-files", "-z"]);
  const trackedPaths = trackedOutput === ""
    ? []
    : trackedOutput.split("\0").filter((path) => path !== "");
  const selectedPaths = selectPublicSourcePaths(trackedPaths);
  const required = ["Dockerfile", "pnpm-lock.yaml", "server.json", "src/server.ts"];
  for (const path of required) {
    if (!selectedPaths.includes(path)) {
      throw new Error(`required public source file is not tracked: ${path}`);
    }
  }

  const sourcePackage = JSON.parse(
    await readFile(join(sourceRoot, "package.json"), "utf8")
  ) as Readonly<Record<string, unknown>>;
  const sourceRevision = await gitOutput(sourceRoot, ["rev-parse", "HEAD"]);

  await mkdir(destination, { recursive: false });
  for (const path of selectedPaths) {
    const source = ensureInside(sourceRoot, path);
    const target = ensureInside(destination, path);
    const stat = await lstat(source);
    if (stat.isSymbolicLink()) {
      throw new Error(`symbolic link is forbidden: ${path}`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, await readFile(source), { mode: stat.mode & 0o777 });
  }

  const templates = new Map<string, string>([
    [".dockerignore", "node_modules/\ndist/\ncoverage/\n.env\n.env.*\n.git\n"],
    [".env.example", PUBLIC_ENV_EXAMPLE],
    [".gitignore", PUBLIC_GITIGNORE],
    ["CONTRIBUTING.md", PUBLIC_CONTRIBUTING],
    ["LICENSE-REVIEW.md", LICENSE_REVIEW],
    ["PUBLICATION-CHECKLIST.md", PUBLICATION_CHECKLIST],
    ["README.md", PUBLIC_README],
    ["SECURITY.md", PUBLIC_SECURITY],
    ["package.json", publicPackage(sourcePackage)],
    ["scripts/verify-public-release.mjs", PUBLIC_RELEASE_GATE],
    ["test/public-contract.test.ts", PUBLIC_CONTRACT_TEST],
    ["tsconfig.json", PUBLIC_TSCONFIG],
    ["vitest.config.ts", PUBLIC_VITEST_CONFIG],
    ["PUBLIC-SOURCE.json", `${JSON.stringify({
      schema_version: "public-source/v1",
      source_revision: sourceRevision,
      generated_at: new Date().toISOString(),
      production_authority: false,
      publication_authorized: false
    }, null, 2)}\n`]
  ]);
  for (const [path, content] of templates) {
    await writeTemplate(destination, path, content);
  }

  const candidateFiles = await listCandidateFiles(destination);
  assertSafePublicFiles(candidateFiles);
  return { sourceRevision, fileCount: candidateFiles.length };
}
