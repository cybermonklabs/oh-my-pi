#!/usr/bin/env bash
# The databases the PostgreSQL row's files ask for beside OMP_TEST_SQL_POSTGRES_URL, on
# sami-checks.yml's ts-pg service: the collations (C, SQL_ASCII, LATIN1) the store's encoding tests
# open, and a database with no plpgsql for the test that must work without it. The admin URL is the
# service's own `postgres` database, which the fixtures create a database per case in.
# A failure here stops the job: a missing database would make its cases skip, which pg.py's guard A
# then reads as a server that was not given.
set -euo pipefail
host=${PGHOST:-127.0.0.1}
port=${PGPORT:-5432}
export PGPASSWORD=${PGPASSWORD:-sc}
psql() { command psql -v ON_ERROR_STOP=1 -h "$host" -p "$port" -U postgres -d postgres -tAc "$1"; }
for i in $(seq 60); do
	command psql -h "$host" -p "$port" -U postgres -d postgres -tAc 'select 1' > /dev/null 2>&1 && break
	[ "$i" = 60 ] && { echo "::error::the PostgreSQL service did not answer in 60 tries"; exit 1; }
	sleep 1
done
echo "server: $(psql 'select version()')"
# template0 is the one template a new encoding or collation may come from.
psql "CREATE DATABASE sc_c TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'"
psql "CREATE DATABASE sc_ascii TEMPLATE template0 ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C'"
psql "CREATE DATABASE sc_latin1 TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'"
psql "CREATE DATABASE sc_no_plpgsql TEMPLATE template0"
command psql -v ON_ERROR_STOP=1 -h "$host" -p "$port" -U postgres -d sc_no_plpgsql -tAc 'DROP EXTENSION IF EXISTS plpgsql'
for db in sc sc_c sc_ascii sc_latin1 sc_no_plpgsql; do
	echo "$db: $(command psql -v ON_ERROR_STOP=1 -h "$host" -p "$port" -U postgres -d "$db" -tAc \
		"select current_database() || ' ' || pg_encoding_to_char(encoding) from pg_database where datname = current_database()")"
done
