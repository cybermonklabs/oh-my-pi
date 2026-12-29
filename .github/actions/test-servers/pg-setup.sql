-- The PostgreSQL roles and databases packages/coding-agent's tests document (INFRA-9191 census,
-- tecensus.dm5o/test-env-census.md). Run as the superuser `postgres` with psql -v ON_ERROR_STOP=1.
-- Both consumers of the census run this same file: the cluster pod and the CI composite action.

-- The store's login. Not a superuser (postgres-left-settings.test.ts:9-10: "a login without
-- superuser"), with CREATEDB because cliDatabase (sql-session-lease-fixture.ts:322-335) runs
-- CREATE DATABASE through the store URL, and CREATEROLE because
-- sql-session-postgres-hardening.test.ts:476-477 runs CREATE ROLE ... LOGIN and
-- GRANT ... TO CURRENT_USER through it.
CREATE ROLE omp LOGIN NOSUPERUSER CREATEDB CREATEROLE;

-- Each database is owned by that login, so it may create the store's tables in `public` through
-- pg_database_owner (postgres-left-settings.test.ts:1195-1203).

-- OMP_TEST_SQL_POSTGRES_URL and OMP_TEST_SQL_POSTGRES_ADMIN_URL: the same database, the store's login
-- and a superuser. Collated en_US.UTF-8, "as the live store is"
-- (scripts/session-store-harness/common.ts:128-130); its C-collation partner is omp_test_c.
CREATE DATABASE omp_test OWNER omp TEMPLATE template0 ENCODING UTF8
	LC_COLLATE 'en_US.UTF-8' LC_CTYPE 'en_US.UTF-8';

-- OMP_TEST_SQL_POSTGRES_C_URL: the C-collation database of the pair
-- (sql-relative-key-claims.test.ts:9-11, session-scoped-store-lifecycle.test.ts:7-9).
CREATE DATABASE omp_test_c OWNER omp TEMPLATE template0 ENCODING UTF8 LC_COLLATE 'C' LC_CTYPE 'C';

-- OMP_TEST_POSTGRES_DSN: the CLI's default table names land here, so no other test may write it
-- (sql-session-pgbouncer.test.ts:8-11).
CREATE DATABASE omp_pool OWNER omp TEMPLATE template0 ENCODING UTF8
	LC_COLLATE 'en_US.UTF-8' LC_CTYPE 'en_US.UTF-8';

-- OMP_TEST_PGBOUNCER_DSN: likewise the CLI's default tables, reached through the transaction-mode pool.
CREATE DATABASE omp_pgbouncer OWNER omp TEMPLATE template0 ENCODING UTF8
	LC_COLLATE 'en_US.UTF-8' LC_CTYPE 'en_US.UTF-8';

-- OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL: a database whose login is no superuser and where USAGE on
-- plpgsql was revoked from PUBLIC (rv-m4-second.test.ts:4-6).
CREATE DATABASE omp_no_plpgsql OWNER omp TEMPLATE template0 ENCODING UTF8
	LC_COLLATE 'en_US.UTF-8' LC_CTYPE 'en_US.UTF-8';

-- OMP_TEST_SQL_POSTGRES_ASCII_URL and OMP_TEST_SQL_POSTGRES_LATIN1_URL: databases created
-- ENCODING 'SQL_ASCII' and ENCODING 'LATIN1' (sql-session-postgres-append-round-trips.test.ts:50-52).
-- Neither encoding matches a UTF-8 locale, so both are made with the C locale.
CREATE DATABASE omp_ascii OWNER omp TEMPLATE template0 ENCODING SQL_ASCII LC_COLLATE 'C' LC_CTYPE 'C';
CREATE DATABASE omp_latin1 OWNER omp TEMPLATE template0 ENCODING LATIN1 LC_COLLATE 'C' LC_CTYPE 'C';

\connect omp_no_plpgsql
REVOKE USAGE ON LANGUAGE plpgsql FROM PUBLIC;

-- pg_stat_statements, which test/session/session-id-resume-elsewhere.test.ts reads on every PostgreSQL
-- case ("the predicate is read in the statements the store sends and, on PostgreSQL, in the server's
-- pg_stat_statements", its :6-9; it runs CREATE EXTENSION IF NOT EXISTS itself at :131). The extension
-- is not trusted, so the store's own login, which is no superuser, cannot create it. The superuser makes
-- it here: in template1, which every database a test makes with CREATE DATABASE inherits, and in each
-- database made from template0, which inherits nothing.
\connect template1
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_test
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_test_c
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_pool
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_pgbouncer
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_no_plpgsql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_ascii
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
\connect omp_latin1
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
