export type DatabasePoolMode = "direct" | "session" | "transaction";

type Environment = Readonly<Record<string, string | undefined>>;

export function loadDatabasePoolMode(
  environment: Environment
): DatabasePoolMode {
  const value = environment.DATABASE_POOL_MODE ?? "direct";
  if (value !== "direct" && value !== "session" && value !== "transaction") {
    throw new Error("DATABASE_POOL_MODE must be one of: direct, session, transaction");
  }
  return value;
}

export function postgresPreparedStatementsEnabled(
  mode: DatabasePoolMode
): boolean {
  return mode !== "transaction";
}
