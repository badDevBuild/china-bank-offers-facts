import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildMcpRegistryManifest } from
  "../marketplaces/mcp-registry.js";

type Environment = Readonly<Record<string, string | undefined>>;

export type McpRegistryManifestCliOptions = {
  readonly environment: Environment;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
};

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function runMcpRegistryManifestCli(
  options: McpRegistryManifestCliOptions
): number {
  try {
    const manifest = buildMcpRegistryManifest({
      name: required(options.environment, "MCP_REGISTRY_NAME"),
      public_base_url: required(options.environment, "PUBLIC_BASE_URL"),
      version: options.environment.MCP_REGISTRY_VERSION ?? "0.1.0"
    });
    options.stdout(JSON.stringify(manifest, null, 2));
    return 0;
  } catch (error) {
    options.stderr(error instanceof Error ? error.message : "manifest generation failed");
    return 2;
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = runMcpRegistryManifestCli({
    environment: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
}
