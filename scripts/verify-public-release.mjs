import { lstat, readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const root = process.cwd();
const candidateMode = process.argv.includes("--candidate");
const blockedPrefixes = [".agents/", "artifacts/", "research/", "corpus/", "infra/automation/"];
const blockedContent = [
  ["local user path", /\/Users\/shushu(?:\/|\b)/u],
  ["XHS access parameter", new RegExp("xsec_" + "token=", "iu")],
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u],
  ["GitHub token", /\bghp_[A-Za-z0-9]{30,}\b/u],
  ["OpenAI key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/u]
];

async function walk(directory) {
  const output = [];
  for (const name of await readdir(directory)) {
    if ([".git", "node_modules", "dist", "coverage"].includes(name)) continue;
    const absolute = join(directory, name);
    const stat = await lstat(absolute);
    const path = relative(root, absolute).split(sep).join("/");
    if (stat.isSymbolicLink()) throw new Error(`symbolic link is forbidden: ${path}`);
    if (stat.isDirectory()) output.push(...await walk(absolute));
    else output.push(path);
  }
  return output;
}

const files = await walk(root);
const blockers = [];
for (const path of files) {
  if (blockedPrefixes.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix))) {
    blockers.push(`forbidden path: ${path}`);
  }
  const content = await readFile(join(root, path), "utf8");
  for (const [label, pattern] of blockedContent) {
    if (pattern.test(content)) blockers.push(`${label}: ${path}`);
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
const registeredTools = mcpSource.match(/server\.registerTool\(/gu) ?? [];
if (registeredTools.length !== 2 || !mcpSource.includes('"list_supported_banks"') || !mcpSource.includes('"get_bank_offers"')) {
  blockers.push("MCP contract must expose exactly list_supported_banks and get_bank_offers");
}

if (blockers.length > 0) {
  process.stderr.write(`public release verification failed:\n- ${blockers.join("\n- ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ ok: true, mode: candidateMode ? "candidate" : "release", file_count: files.length }) + "\n");
}
