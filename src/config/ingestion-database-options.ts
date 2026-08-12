import {
  postgresPreparedStatementsEnabled,
  type DatabasePoolMode
} from "./database-pool-mode.js";

export function ingestionDatabaseConnectionOptions(mode: DatabasePoolMode) {
  return {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(mode),
    connect_timeout: 10,
    idle_timeout: 20
  } as const;
}
