-- 003_roles.sql — least-privilege roles.
-- Spec: DEVOPS_INFRA_SPEC.md D-3.5, D-3.6; BACKEND_DEV_SPEC.md B-4.2.
--
-- D-3.5: "The application role must have no UPDATE or DELETE on
-- ledger_entries. The handoff says the table is immutable; that belongs in a
-- grant, not a convention." The trigger in 001 is the belt; these grants are
-- the braces. Run as a superuser.
--
-- Roles are created without LOGIN; passwords are granted per environment from
-- the secrets manager (D-4.1), never written here.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wallet_app') THEN
    CREATE ROLE wallet_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wallet_migrate') THEN
    CREATE ROLE wallet_migrate NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wallet_readonly') THEN
    CREATE ROLE wallet_readonly NOLOGIN;
  END IF;
END
$$;

-- Application role: full DML on everything...
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO wallet_app;
GRANT USAGE ON SCHEMA public TO wallet_app;

-- ...except the ledger, which is append-only (B-4.2).
REVOKE UPDATE, DELETE ON ledger_entries FROM wallet_app;
GRANT  SELECT, INSERT ON ledger_entries TO wallet_app;

-- Nor may it rewrite the audit trail or the tier configuration.
REVOKE UPDATE, DELETE ON tier_limits FROM wallet_app;

-- Read-only analytics role (D-3.6).
GRANT USAGE ON SCHEMA public TO wallet_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO wallet_readonly;

-- Migration role owns DDL (D-3.7).
GRANT ALL ON SCHEMA public TO wallet_migrate;
