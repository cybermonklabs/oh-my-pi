#!/usr/bin/env bash
# pg-server.sh: starts the PostgreSQL the row's files need, and prints their URLs as GITHUB_ENV lines.
#
# Not a service container: `test/session/postgres-left-settings.test.ts` reads the server's own log
# (`log/server.log` in the data directory) through the admin URL, so the server must run with
# `log_statement = 'all'`, `log_parameter_max_length = 0` and a `log_line_prefix` the test parses,
# and every local connection must be trusted. A service container takes no such settings: its
# command is the image's, and the `options` of a job reach `docker run`, not the server.
#
# The version is the product's own instance's: agents-postgres is POSTGRES_16 (agent-infra
# postgres/main.go, declareInstance). The runner image carries PostgreSQL 16; where it does not,
# this installs it from the PostgreSQL project's own apt repository.
#
# `-A trust` is the point, not a shortcut: these files make their own logins (a read-only one, one
# that owns no table, one with no INSERT grant, logins that plant objects) and open the store as
# them without a password. On the image's own `scram-sha-256` 17 cases of run 52533858178 failed
# with `password authentication failed` (28P01). The server is the job's own and reaches 127.0.0.1
# only. `pg_stat_statements` is preloaded for the four cases of session-id-resume-elsewhere.test.ts,
# which read it (`must be loaded via shared_preload_libraries`).
set -euo pipefail
bin=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [ ! -x "$bin/initdb" ]; then
	echo "no PostgreSQL 16 in $bin; installing it"
	sudo apt-get update -qq
	sudo apt-get install -y -qq postgresql-16 > /dev/null
fi
data=${PG_DATA:-$HOME/sc-pg/data}
port=${PG_PORT:-5433}
rm -rf "$data"
mkdir -p "$data"
"$bin/initdb" -D "$data" -U postgres -A trust --no-sync -E UTF8 > "$data/../initdb.log" 2>&1
"$bin/pg_ctl" -D "$data" -w -l "$data/../server-start.log" -o "\
-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories='$data/..' -c fsync=off -c synchronous_commit=off \
-c logging_collector=on -c log_directory=log -c log_filename=server.log -c log_rotation_size=0 \
-c log_rotation_age=0 -c log_statement=all -c log_parameter_max_length=0 \
-c log_line_prefix='%m pid=%p app=%a code=%e ' -c max_connections=200 \
-c shared_preload_libraries=pg_stat_statements" start
psql() { "$bin/psql" -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$port" -U postgres -d "${2:-postgres}" -tAc "$1"; }
echo "server: $(psql 'select version()')"
psql "CREATE DATABASE sc"
for db in sc; do psql 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements' "$db"; done
psql "CREATE DATABASE sc_c TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'"
psql "CREATE DATABASE sc_ascii TEMPLATE template0 ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C'"
psql "CREATE DATABASE sc_latin1 TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'"
psql "CREATE DATABASE sc_no_plpgsql TEMPLATE template0"
psql 'DROP EXTENSION IF EXISTS plpgsql' sc_no_plpgsql
# The log file the last direct-leg case reads must exist before the tests look for it.
psql "select 'the server log is written here: ' || current_setting('log_directory')"
base="postgres://postgres@127.0.0.1:$port"
# session-storage-postgres-pool.test.ts reads OMP_TEST_POSTGRES_DSN, and counts the client's own
# server connections, so it needs this direct connection, not a pooler.
for line in \
	"OMP_TEST_SQL_POSTGRES_URL=$base/sc" \
	"OMP_TEST_POSTGRES_DSN=$base/sc" \
	"OMP_TEST_SQL_POSTGRES_ADMIN_URL=$base/sc" \
	"OMP_TEST_SQL_POSTGRES_C_URL=$base/sc_c" \
	"OMP_TEST_SQL_POSTGRES_ASCII_URL=$base/sc_ascii" \
	"OMP_TEST_SQL_POSTGRES_LATIN1_URL=$base/sc_latin1" \
	"OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL=$base/sc_no_plpgsql"; do
	echo "$line"
	if [ -n "${GITHUB_ENV:-}" ]; then echo "$line" >> "$GITHUB_ENV"; fi
done
