import type postgres from "postgres";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

type PostgresVersionRow = {
  readonly server_version_num: number | string;
};

type SetRoleReadinessRow = {
  readonly session_can_set_dangerous_role: boolean;
  readonly current_can_set_dangerous_role: boolean;
};

type RuntimeRoleRow = {
  readonly session_user: string;
  readonly current_user: string;
  readonly session_payment_role_member: boolean;
  readonly session_payment_role_effective: boolean;
  readonly payment_role_member: boolean;
  readonly payment_role_effective: boolean;
  readonly session_can_execute_controlled_function: boolean;
  readonly can_execute_controlled_function: boolean;
  readonly session_has_forbidden_direct_ledger_privilege: boolean;
  readonly has_forbidden_direct_ledger_privilege: boolean;
  readonly session_has_elevated_role_attributes: boolean;
  readonly has_elevated_role_attributes: boolean;
};

type PaymentRoleRow = {
  readonly session_user: string;
  readonly current_user: string;
  readonly session_payment_role_member: boolean;
  readonly session_payment_role_effective: boolean;
  readonly payment_role_member: boolean;
  readonly payment_role_effective: boolean;
  readonly all_controlled_functions_exist: boolean;
  readonly all_controlled_functions_executable: boolean;
  readonly all_controlled_functions_secure: boolean;
  readonly no_controlled_function_public_execute: boolean;
  readonly all_required_table_privileges: boolean;
  readonly session_has_forbidden_direct_ledger_privilege: boolean;
  readonly has_forbidden_direct_ledger_privilege: boolean;
  readonly session_has_elevated_role_attributes: boolean;
  readonly has_elevated_role_attributes: boolean;
};

const MINIMUM_POSTGRES_VERSION_NUM = 150_000;

/**
 * Read-only proof that the ordinary runtime cannot become the payment role or
 * touch ledger data directly, and that the payment connection has only the
 * narrowly scoped migration-17 capabilities. These catalog and privilege
 * probes never invoke a controlled payment function or touch a ledger row.
 */
export class PostgresPaymentLedgerReadinessProvider {
  readonly #runtimeSql: PostgresQueryable;
  readonly #paymentSql: PostgresQueryable;

  constructor(runtimeSql: PostgresQueryable, paymentSql: PostgresQueryable) {
    this.#runtimeSql = runtimeSql;
    this.#paymentSql = paymentSql;
  }

  async checkReadiness(): Promise<void> {
    const runtimeVersion = await this.#postgresVersion(this.#runtimeSql);
    const paymentVersion = this.#paymentSql === this.#runtimeSql
      ? runtimeVersion
      : await this.#postgresVersion(this.#paymentSql);
    const [runtime] = await this.#runtimeSql<RuntimeRoleRow[]>`
      /* payment_ledger_runtime_role_readiness: read-only */
      WITH controlled_function(signature) AS (
        VALUES
          ('public.bind_payment_request(uuid,text,text,text)'),
          ('public.transition_payment_request(uuid,public.payment_state,text,text,timestamptz,jsonb)'),
          ('public.claim_payment_settlement(uuid,public.payment_state,integer,jsonb)'),
          ('public.complete_payment_settlement_claim(uuid,bigint,public.payment_state,text,text,timestamptz,jsonb)'),
          ('public.expire_payment_settlement_claim(uuid)')
      ),
      ledger_table(table_name, qualified_name) AS (
        VALUES
          ('public.prepared_responses'::pg_catalog.regclass, 'public.prepared_responses'),
          ('public.payment_requests'::pg_catalog.regclass, 'public.payment_requests'),
          ('public.payment_events'::pg_catalog.regclass, 'public.payment_events')
      ),
      table_privilege(privilege_type) AS (
        VALUES
          ('SELECT'),
          ('INSERT'),
          ('UPDATE'),
          ('DELETE'),
          ('TRUNCATE'),
          ('REFERENCES'),
          ('TRIGGER')
      )
      SELECT
        session_user::text AS session_user,
        current_user::text AS current_user,
        EXISTS (
          SELECT 1
          FROM pg_catalog.pg_roles AS configured_role
          WHERE configured_role.rolname = session_user
            AND (
              configured_role.rolsuper OR
              configured_role.rolcreaterole OR
              configured_role.rolcreatedb OR
              configured_role.rolreplication OR
              configured_role.rolbypassrls
            )
        ) AS session_has_elevated_role_attributes,
        EXISTS (
          SELECT 1
          FROM pg_catalog.pg_roles AS configured_role
          WHERE configured_role.rolname = current_user
            AND (
              configured_role.rolsuper OR
              configured_role.rolcreaterole OR
              configured_role.rolcreatedb OR
              configured_role.rolreplication OR
              configured_role.rolbypassrls
            )
        ) AS has_elevated_role_attributes,
        pg_catalog.pg_has_role(
          session_user,
          'agent_offers_payment_runtime',
          'MEMBER'
        ) AS session_payment_role_member,
        pg_catalog.pg_has_role(
          session_user,
          'agent_offers_payment_runtime',
          'USAGE'
        ) AS session_payment_role_effective,
        pg_catalog.pg_has_role(
          current_user,
          'agent_offers_payment_runtime',
          'MEMBER'
        ) AS payment_role_member,
        pg_catalog.pg_has_role(
          current_user,
          'agent_offers_payment_runtime',
          'USAGE'
        ) AS payment_role_effective,
        EXISTS (
          SELECT 1
          FROM controlled_function
          WHERE pg_catalog.to_regprocedure(controlled_function.signature) IS NOT NULL
            AND pg_catalog.has_function_privilege(
              session_user,
              controlled_function.signature,
              'EXECUTE'
            )
        ) AS session_can_execute_controlled_function,
        EXISTS (
          SELECT 1
          FROM controlled_function
          WHERE pg_catalog.to_regprocedure(controlled_function.signature) IS NOT NULL
            AND pg_catalog.has_function_privilege(
              current_user,
              controlled_function.signature,
              'EXECUTE'
            )
        ) AS can_execute_controlled_function,
        (
          EXISTS (
            SELECT 1
            FROM ledger_table
            CROSS JOIN table_privilege
            WHERE pg_catalog.has_table_privilege(
              session_user,
              ledger_table.table_name,
              table_privilege.privilege_type
            ) OR (
              table_privilege.privilege_type IN (
                'SELECT', 'INSERT', 'UPDATE', 'REFERENCES'
              ) AND pg_catalog.has_any_column_privilege(
                session_user,
                ledger_table.table_name,
                table_privilege.privilege_type
              )
            )
          ) OR pg_catalog.has_sequence_privilege(
            session_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'USAGE'
          ) OR pg_catalog.has_sequence_privilege(
            session_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'SELECT'
          ) OR pg_catalog.has_sequence_privilege(
            session_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'UPDATE'
          )
        ) AS session_has_forbidden_direct_ledger_privilege,
        (
          EXISTS (
            SELECT 1
            FROM ledger_table
            CROSS JOIN table_privilege
            WHERE pg_catalog.has_table_privilege(
              current_user,
              ledger_table.table_name,
              table_privilege.privilege_type
            ) OR (
              table_privilege.privilege_type IN (
                'SELECT', 'INSERT', 'UPDATE', 'REFERENCES'
              ) AND pg_catalog.has_any_column_privilege(
                current_user,
                ledger_table.table_name,
                table_privilege.privilege_type
              )
            )
          ) OR pg_catalog.has_sequence_privilege(
            current_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'USAGE'
          ) OR pg_catalog.has_sequence_privilege(
            current_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'SELECT'
          ) OR pg_catalog.has_sequence_privilege(
            current_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'UPDATE'
          )
        ) AS has_forbidden_direct_ledger_privilege
    `;
    if (runtime === undefined || !isNonBlank(runtime.session_user) ||
      !isNonBlank(runtime.current_user)) {
      throw new Error("runtime payment-role readiness result is invalid");
    }
    if (runtime.session_user === "agent_offers_payment_runtime" ||
      runtime.current_user === "agent_offers_payment_runtime" ||
      runtime.session_payment_role_member ||
      runtime.session_payment_role_effective ||
      runtime.payment_role_member || runtime.payment_role_effective ||
      runtime.session_can_execute_controlled_function ||
      runtime.can_execute_controlled_function ||
      runtime.session_has_forbidden_direct_ledger_privilege ||
      runtime.has_forbidden_direct_ledger_privilege ||
      runtime.session_has_elevated_role_attributes ||
      runtime.has_elevated_role_attributes) {
      throw new Error("runtime connection is not isolated from payment ledger privileges");
    }
    await this.#checkNoSetRoleEscalation(
      this.#runtimeSql,
      "runtime",
      runtimeVersion
    );

    const [payment] = await this.#paymentSql<PaymentRoleRow[]>`
      /* payment_ledger_payment_role_readiness: read-only */
      WITH controlled_function(signature) AS (
        VALUES
          ('public.bind_payment_request(uuid,text,text,text)'),
          ('public.transition_payment_request(uuid,public.payment_state,text,text,timestamptz,jsonb)'),
          ('public.claim_payment_settlement(uuid,public.payment_state,integer,jsonb)'),
          ('public.complete_payment_settlement_claim(uuid,bigint,public.payment_state,text,text,timestamptz,jsonb)'),
          ('public.expire_payment_settlement_claim(uuid)')
      ),
      ledger_table(table_name, qualified_name) AS (
        VALUES
          ('public.prepared_responses'::pg_catalog.regclass, 'public.prepared_responses'),
          ('public.payment_requests'::pg_catalog.regclass, 'public.payment_requests'),
          ('public.payment_events'::pg_catalog.regclass, 'public.payment_events')
      ),
      table_privilege(privilege_type) AS (
        VALUES
          ('SELECT'),
          ('INSERT'),
          ('UPDATE'),
          ('DELETE'),
          ('TRUNCATE'),
          ('REFERENCES'),
          ('TRIGGER')
      ),
      column_privilege(privilege_type) AS (
        VALUES
          ('SELECT'),
          ('INSERT'),
          ('UPDATE'),
          ('REFERENCES')
      ),
      required_column(table_name, column_name, privilege_type) AS (
        VALUES
          ('public.prepared_responses', 'normalized_request_hash', 'INSERT'),
          ('public.prepared_responses', 'normalized_request', 'INSERT'),
          ('public.prepared_responses', 'pricing_version', 'INSERT'),
          ('public.prepared_responses', 'response_body', 'INSERT'),
          ('public.prepared_responses', 'response_hash', 'INSERT'),
          ('public.prepared_responses', 'expires_at', 'INSERT'),
          ('public.prepared_responses', 'retain_until', 'INSERT'),
          ('public.prepared_responses', 'created_at', 'INSERT'),
          ('public.prepared_responses', 'prepared_response_id', 'SELECT'),
          ('public.prepared_responses', 'normalized_request_hash', 'SELECT'),
          ('public.prepared_responses', 'normalized_request', 'SELECT'),
          ('public.prepared_responses', 'pricing_version', 'SELECT'),
          ('public.prepared_responses', 'response_body', 'SELECT'),
          ('public.prepared_responses', 'response_hash', 'SELECT'),
          ('public.prepared_responses', 'expires_at', 'SELECT'),
          ('public.prepared_responses', 'retain_until', 'SELECT'),
          ('public.prepared_responses', 'created_at', 'SELECT'),
          ('public.payment_requests', 'payment_request_id', 'SELECT'),
          ('public.payment_requests', 'prepared_response_id', 'SELECT'),
          ('public.payment_requests', 'facilitator_id', 'SELECT'),
          ('public.payment_requests', 'network', 'SELECT'),
          ('public.payment_requests', 'payment_identifier', 'SELECT'),
          ('public.payment_requests', 'normalized_request_hash', 'SELECT'),
          ('public.payment_requests', 'pricing_version', 'SELECT'),
          ('public.payment_requests', 'state', 'SELECT'),
          ('public.payment_requests', 'settlement_transaction', 'SELECT'),
          ('public.payment_requests', 'last_error_code', 'SELECT'),
          ('public.payment_requests', 'reconciliation_after', 'SELECT')
      )
      SELECT
        session_user::text AS session_user,
        current_user::text AS current_user,
        EXISTS (
          SELECT 1
          FROM pg_catalog.pg_roles AS configured_role
          WHERE configured_role.rolname = session_user
            AND (
              configured_role.rolsuper OR
              configured_role.rolcreaterole OR
              configured_role.rolcreatedb OR
              configured_role.rolreplication OR
              configured_role.rolbypassrls
            )
        ) AS session_has_elevated_role_attributes,
        EXISTS (
          SELECT 1
          FROM pg_catalog.pg_roles AS configured_role
          WHERE configured_role.rolname = current_user
            AND (
              configured_role.rolsuper OR
              configured_role.rolcreaterole OR
              configured_role.rolcreatedb OR
              configured_role.rolreplication OR
              configured_role.rolbypassrls
            )
        ) AS has_elevated_role_attributes,
        pg_catalog.pg_has_role(
          session_user,
          'agent_offers_payment_runtime',
          'MEMBER'
        ) AS session_payment_role_member,
        pg_catalog.pg_has_role(
          session_user,
          'agent_offers_payment_runtime',
          'USAGE'
        ) AS session_payment_role_effective,
        pg_catalog.pg_has_role(
          current_user,
          'agent_offers_payment_runtime',
          'MEMBER'
        ) AS payment_role_member,
        pg_catalog.pg_has_role(
          current_user,
          'agent_offers_payment_runtime',
          'USAGE'
        ) AS payment_role_effective,
        (SELECT bool_and(
          pg_catalog.to_regprocedure(controlled_function.signature) IS NOT NULL
        ) FROM controlled_function) AS all_controlled_functions_exist,
        (SELECT bool_and(pg_catalog.has_function_privilege(
          current_user,
          controlled_function.signature,
          'EXECUTE'
        )) FROM controlled_function) AS all_controlled_functions_executable,
        (SELECT bool_and(
          EXISTS (
            SELECT 1
            FROM pg_catalog.pg_proc AS routine
            WHERE routine.oid = pg_catalog.to_regprocedure(
              controlled_function.signature
            )
              AND routine.prosecdef
              AND routine.proowner NOT IN (
                SELECT known_role.oid
                FROM pg_catalog.pg_roles AS known_role
                WHERE known_role.rolname IN (
                  'agent_offers_runtime',
                  'agent_offers_payment_runtime'
                )
              )
              AND routine.proconfig IS NOT DISTINCT FROM
                ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
          )
        ) FROM controlled_function) AS all_controlled_functions_secure,
        (SELECT bool_and(
          NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_proc AS routine
            CROSS JOIN LATERAL pg_catalog.aclexplode(
              COALESCE(
                routine.proacl,
                pg_catalog.acldefault('f', routine.proowner)
              )
            ) AS privilege
            WHERE routine.oid = pg_catalog.to_regprocedure(
              controlled_function.signature
            )
              AND privilege.grantee = 0
              AND privilege.privilege_type = 'EXECUTE'
          )
        ) FROM controlled_function) AS no_controlled_function_public_execute,
        (SELECT bool_and(pg_catalog.has_column_privilege(
          current_user,
          required_column.table_name,
          required_column.column_name,
          required_column.privilege_type
        )) FROM required_column) AS all_required_table_privileges,
        (
          EXISTS (
            SELECT 1
            FROM ledger_table
            CROSS JOIN table_privilege
            WHERE pg_catalog.has_table_privilege(
              session_user,
              ledger_table.table_name,
              table_privilege.privilege_type
            )
          ) OR EXISTS (
            SELECT 1
            FROM ledger_table
            INNER JOIN pg_catalog.pg_attribute AS attribute
              ON attribute.attrelid = ledger_table.table_name
            CROSS JOIN column_privilege
            LEFT JOIN required_column
              ON required_column.table_name = ledger_table.qualified_name
             AND required_column.column_name = attribute.attname::text
             AND required_column.privilege_type = column_privilege.privilege_type
            WHERE attribute.attnum > 0
              AND NOT attribute.attisdropped
              AND required_column.column_name IS NULL
              AND pg_catalog.has_column_privilege(
                session_user,
                ledger_table.table_name,
                attribute.attname,
                column_privilege.privilege_type
              )
          ) OR pg_catalog.has_sequence_privilege(
            session_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'USAGE'
          ) OR pg_catalog.has_sequence_privilege(
            session_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'SELECT'
          ) OR pg_catalog.has_sequence_privilege(
            session_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'UPDATE'
          )
        ) AS session_has_forbidden_direct_ledger_privilege,
        (
          EXISTS (
            SELECT 1
            FROM ledger_table
            CROSS JOIN table_privilege
            WHERE pg_catalog.has_table_privilege(
              current_user,
              ledger_table.table_name,
              table_privilege.privilege_type
            )
          ) OR EXISTS (
            SELECT 1
            FROM ledger_table
            INNER JOIN pg_catalog.pg_attribute AS attribute
              ON attribute.attrelid = ledger_table.table_name
            CROSS JOIN column_privilege
            LEFT JOIN required_column
              ON required_column.table_name = ledger_table.qualified_name
             AND required_column.column_name = attribute.attname::text
             AND required_column.privilege_type = column_privilege.privilege_type
            WHERE attribute.attnum > 0
              AND NOT attribute.attisdropped
              AND required_column.column_name IS NULL
              AND pg_catalog.has_column_privilege(
                current_user,
                ledger_table.table_name,
                attribute.attname,
                column_privilege.privilege_type
              )
          ) OR pg_catalog.has_sequence_privilege(
            current_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'USAGE'
          ) OR pg_catalog.has_sequence_privilege(
            current_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'SELECT'
          ) OR pg_catalog.has_sequence_privilege(
            current_user,
            'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
            'UPDATE'
          )
        ) AS has_forbidden_direct_ledger_privilege
    `;
    if (payment === undefined || !isNonBlank(payment.session_user) ||
      !isNonBlank(payment.current_user)) {
      throw new Error("payment ledger readiness result is invalid");
    }
    if (payment.session_user === "agent_offers_runtime" ||
      payment.current_user === "agent_offers_runtime" ||
      !payment.session_payment_role_member ||
      !payment.session_payment_role_effective ||
      !payment.payment_role_member || !payment.payment_role_effective ||
      !payment.all_controlled_functions_exist ||
      !payment.all_controlled_functions_executable ||
      !payment.all_controlled_functions_secure ||
      !payment.no_controlled_function_public_execute ||
      !payment.all_required_table_privileges ||
      payment.session_has_forbidden_direct_ledger_privilege ||
      payment.has_forbidden_direct_ledger_privilege ||
      payment.session_has_elevated_role_attributes ||
      payment.has_elevated_role_attributes) {
      throw new Error("payment ledger connection is missing required isolation or privileges");
    }
    await this.#checkNoSetRoleEscalation(
      this.#paymentSql,
      "payment",
      paymentVersion
    );
  }

  async #postgresVersion(sql: PostgresQueryable): Promise<number> {
    const [row] = await sql<PostgresVersionRow[]>`
      /* payment_ledger_postgres_version_readiness: read-only */
      SELECT pg_catalog.current_setting('server_version_num')::int
        AS server_version_num
    `;
    const version = Number(row?.server_version_num);
    if (!Number.isInteger(version) || version < MINIMUM_POSTGRES_VERSION_NUM) {
      throw new Error("payment ledger readiness requires PostgreSQL 15 or newer");
    }
    return version;
  }

  async #checkNoSetRoleEscalation(
    sql: PostgresQueryable,
    connectionKind: "runtime" | "payment",
    postgresVersion: number
  ): Promise<void> {
    // PostgreSQL 16 added per-membership SET options and pg_has_role(...,
    // 'SET'). On PostgreSQL 15 every membership path is SET-capable, so MEMBER
    // is the exact safe equivalent. Versions below 15 are rejected above.
    const reachabilityPrivilege = postgresVersion >= 160_000 ? "SET" : "MEMBER";
    const [row] = await sql<SetRoleReadinessRow[]>`
      /* payment_ledger_set_role_readiness: read-only */
      WITH controlled_function(signature) AS (
        VALUES
          ('public.bind_payment_request(uuid,text,text,text)'),
          ('public.transition_payment_request(uuid,public.payment_state,text,text,timestamptz,jsonb)'),
          ('public.claim_payment_settlement(uuid,public.payment_state,integer,jsonb)'),
          ('public.complete_payment_settlement_claim(uuid,bigint,public.payment_state,text,text,timestamptz,jsonb)'),
          ('public.expire_payment_settlement_claim(uuid)')
      ),
      ledger_object(object_id) AS (
        VALUES
          ('public.prepared_responses'::pg_catalog.regclass),
          ('public.payment_requests'::pg_catalog.regclass),
          ('public.payment_events'::pg_catalog.regclass),
          ('public.payment_events_payment_event_id_seq'::pg_catalog.regclass)
      ),
      ledger_table(table_name) AS (
        VALUES
          ('public.prepared_responses'::pg_catalog.regclass),
          ('public.payment_requests'::pg_catalog.regclass),
          ('public.payment_events'::pg_catalog.regclass)
      ),
      table_privilege(privilege_type) AS (
        VALUES
          ('SELECT'),
          ('INSERT'),
          ('UPDATE'),
          ('DELETE'),
          ('TRUNCATE'),
          ('REFERENCES'),
          ('TRIGGER')
      ),
      dangerous_role(role_id) AS (
        SELECT candidate.oid
        FROM pg_catalog.pg_roles AS candidate
        WHERE candidate.rolsuper OR
          candidate.rolcreaterole OR
          candidate.rolcreatedb OR
          candidate.rolreplication OR
          candidate.rolbypassrls OR
          EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class AS ledger_relation
            INNER JOIN ledger_object
              ON ledger_object.object_id = ledger_relation.oid
            WHERE ledger_relation.relowner = candidate.oid
          ) OR EXISTS (
            SELECT 1
            FROM pg_catalog.pg_type AS ledger_type
            WHERE ledger_type.oid = 'public.payment_state'::pg_catalog.regtype
              AND ledger_type.typowner = candidate.oid
          ) OR EXISTS (
            SELECT 1
            FROM pg_catalog.pg_proc AS controlled_routine
            INNER JOIN controlled_function
              ON pg_catalog.to_regprocedure(controlled_function.signature) =
                controlled_routine.oid
            WHERE controlled_routine.proowner = candidate.oid
          ) OR (
            (${connectionKind} = 'runtime' OR
              candidate.rolname <> 'agent_offers_payment_runtime') AND (
              EXISTS (
                SELECT 1
                FROM controlled_function
                WHERE pg_catalog.has_function_privilege(
                  candidate.oid,
                  controlled_function.signature,
                  'EXECUTE'
                )
              ) OR EXISTS (
                SELECT 1
                FROM ledger_table
                CROSS JOIN table_privilege
                WHERE pg_catalog.has_table_privilege(
                  candidate.oid,
                  ledger_table.table_name,
                  table_privilege.privilege_type
                ) OR (
                  table_privilege.privilege_type IN (
                    'SELECT', 'INSERT', 'UPDATE', 'REFERENCES'
                  ) AND pg_catalog.has_any_column_privilege(
                    candidate.oid,
                    ledger_table.table_name,
                    table_privilege.privilege_type
                  )
                )
              ) OR pg_catalog.has_sequence_privilege(
                candidate.oid,
                'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
                'USAGE'
              ) OR pg_catalog.has_sequence_privilege(
                candidate.oid,
                'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
                'SELECT'
              ) OR pg_catalog.has_sequence_privilege(
                candidate.oid,
                'public.payment_events_payment_event_id_seq'::pg_catalog.regclass,
                'UPDATE'
              )
            )
          )
      )
      SELECT
        EXISTS (
          SELECT 1
          FROM dangerous_role
          INNER JOIN pg_catalog.pg_roles AS candidate
            ON candidate.oid = dangerous_role.role_id
          WHERE candidate.rolname <> session_user
            AND pg_catalog.pg_has_role(
              session_user,
              candidate.oid,
              ${reachabilityPrivilege}
            )
        ) AS session_can_set_dangerous_role,
        EXISTS (
          SELECT 1
          FROM dangerous_role
          INNER JOIN pg_catalog.pg_roles AS candidate
            ON candidate.oid = dangerous_role.role_id
          WHERE candidate.rolname <> current_user
            AND pg_catalog.pg_has_role(
              current_user,
              candidate.oid,
              ${reachabilityPrivilege}
            )
        ) AS current_can_set_dangerous_role
    `;
    if (row === undefined || row.session_can_set_dangerous_role ||
      row.current_can_set_dangerous_role) {
      throw new Error(`${connectionKind} connection can set a privileged ledger role`);
    }
  }
}

function isNonBlank(value: string): boolean {
  return value.trim() !== "";
}
