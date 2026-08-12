import { resolve } from "node:path";

import { exportPublicRepository } from "./public-repository-export.js";

function destinationArgument(argv: readonly string[]): string {
  const index = argv.indexOf("--destination");
  const value = index === -1 ? undefined : argv[index + 1];
  if (value === undefined || value.trim() === "") {
    throw new Error("usage: public-repository-export --destination <new-directory>");
  }
  return resolve(value);
}

async function main(): Promise<void> {
  const result = await exportPublicRepository({
    sourceRoot: process.cwd(),
    destination: destinationArgument(process.argv.slice(2))
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    source_revision: result.sourceRevision,
    file_count: result.fileCount
  })}\n`);
}

await main();
