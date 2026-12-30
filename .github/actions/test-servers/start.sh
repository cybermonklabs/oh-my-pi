#!/usr/bin/env bash
# The servers packages/coding-agent's tests document, started as containers on this runner's
# loopback, and the variables that name them written to $GITHUB_ENV. Without them every case that
# needs a server skips itself: 165 of the package's 2,713 test files hold at least one, and no CI
# set any of these variables.
#
# What this starts, which server settings, which roles and which databases, and which variables stay
# unset with their reason, all come from one file, the INFRA-9191 test environment census, which the
# cluster suite's pod reads too. A variable is either provided as its tests document it, with every
# partner those tests document, or left unset: one variable of a family without its partners is what
# made 159 rows of test/session/postgres-left-settings.test.ts fail in the pod's services-on run.
#
# Left unset on purpose, with the census's reason:
#   OMP_TEST_SQL_POSTGRES_POOLER     it declares that the PostgreSQL URLs reach the server through a
#                                    transaction-mode pooler and skips every test whose premise is
#                                    one server connection's own state; these URLs are direct, so the
#                                    declaration would be false.
#   OMP_TEST_SQL_POSTGRES_POOL4_URL  the pooled leg of postgres-left-settings.test.ts only; the store
#                                    URL is direct, so that file runs its direct leg and never asks.
#   OMP_TEST_SQL_MYSQL57_URL         needs a real MySQL 5.7, about 5.7's own behaviour; MariaDB
#                                    cannot stand in.
#   OMP_TEST_SQL_SOAK_MS/WORKERS     a soak the file itself excludes from the suite.
#   OMP_TEST_VISIBLE_BROWSER         needs a visible browser; the runner is headless.
#   OMP_SESSION_SQL_DSN_FILE         must stay unset: assertSafeDsn refuses a harness DSN that
#                                    reaches the same host and port as the live store it names.
#   OMP_TEST_MEMORY_REQUIRE_ALL_STORES and the other strictness switches: not servers.
#
# The port must be the port the URL names. postgres-left-settings.test.ts reads its leg from
# `inet_server_port()`: when the server reports another port than the URL carries, the file decides it
# is behind a pooler, runs its pooled leg and demands OMP_TEST_SQL_POSTGRES_POOL4_URL. The containers
# therefore use the host's network namespace and each server listens on the port its URL names,
# rather than publishing one port onto another.
#
# A script rather than the workflow's `services:`. `services:` now documents `command` and
# `entrypoint`, so it could carry the connection ceilings, the logging rule and
# innodb_rollback_on_timeout, and a same-number port mapping keeps `inet_server_port()` honest. What
# it cannot do is order: a service starts before the job's first step, while the standby must take
# its base backup from a primary that is already up and the pooler needs a config file written on the
# runner. One script also serves both workflows and this action's own control. Both runner kinds have
# Docker: GitHub-hosted ubuntu-22.04/24.04, and vmon's omp-ci template (Ubuntu 24.04, systemd,
# Docker; infra/docs/02-omp-ci-template.md). The runner is destroyed when the job ends, so there is
# no stop half.
set -euo pipefail

# Pinned by digest, read with `crane digest` on 2026-12-29:
#   postgres:17 is PG_VERSION 17.12-1.pgdg13+1, the server the suite was measured against
#   mariadb:11.8.10 is 11.8.10-MariaDB-ubu2404; MariaDB, not MySQL, because its root login takes
#     mysql_native_password, which Bun's SQL client logs in with over plain TCP, while MySQL 8's
#     caching_sha2_password needs TLS or a server key Bun does not fetch by default
#   redis:8 is the Redis 7+ path the fixtures branch on
#   edoburu/pgbouncer v1.24.1-p0 is PgBouncer 1.24.1, before the 1.26 that stopped refusing a
#     `search_path` startup parameter, which is the behaviour sql-session-pgbouncer.test.ts is about
PG_IMAGE=${OMP_TEST_SERVERS_PG_IMAGE:-docker.io/library/postgres@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57}
MY_IMAGE=${OMP_TEST_SERVERS_MY_IMAGE:-docker.io/library/mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8}
REDIS_IMAGE=${OMP_TEST_SERVERS_REDIS_IMAGE:-docker.io/library/redis@sha256:1a83f8503a70bf0197c8a1dbf96a12ade5954714e9170955cc6e9159431b7a71}
BOUNCER_IMAGE=${OMP_TEST_SERVERS_BOUNCER_IMAGE:-docker.io/edoburu/pgbouncer@sha256:53d98b3174b0842c475b9842fb0a733b2d9f7ec9da834ec42252aa553f48c628}

# The census ports. A rehearsal on a shared machine overrides them; a CI job never does, because the
# URLs and the servers are built from these same values.
prefix=${OMP_TEST_SERVERS_PREFIX:-omp-test}
pg_port=${OMP_TEST_SERVERS_PG_PORT:-5432}
standby_port=${OMP_TEST_SERVERS_PG_STANDBY_PORT:-5433}
bouncer_port=${OMP_TEST_SERVERS_PGBOUNCER_PORT:-6432}
my_port=${OMP_TEST_SERVERS_MYSQL_PORT:-3306}
rot_port=${OMP_TEST_SERVERS_MYSQL_ROT_PORT:-3307}
redis_port=${OMP_TEST_SERVERS_REDIS_PORT:-6379}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# Where the variables this script sets are written, so a caller can read them back: a rehearsal
# outside a workflow, and the runner's own $GITHUB_ENV below.
env_file=${OMP_TEST_SERVERS_ENV_FILE:-$(mktemp -t omp-test-servers.XXXXXXXX.env)}

psql() { docker exec -i "$prefix-postgres" psql -v ON_ERROR_STOP=1 -U postgres -p "$pg_port" -h 127.0.0.1 "$@"; }

# Every call to the daemon is bounded, and so is the script. A `docker` call has no deadline of its
# own, and a daemon that stops answering turns a 30-second setup into the job's whole timeout with
# nothing said. OMP_TEST_SERVERS_DEADLINE (900 s) is the whole script's bound: no call is given more
# time than is left of it, and nothing starts once it has passed, so a stuck setup ends as a failed
# step somebody can read. The callers of this script put the same bound around it with `timeout`,
# which covers a hang this script cannot see at all. `--foreground` lets that outer timeout stop an
# inner one too, and `command` keeps the wrapper from calling itself. A call that ignores the SIGTERM
# at its bound gets SIGKILL 5 s later (`-k 5`), so the next attempt runs.
deadline=$(( $(date +%s) + ${OMP_TEST_SERVERS_DEADLINE:-900} ))
docker_bound=60
left() { echo $(( deadline - $(date +%s) )); }  # seconds of the script's deadline still to run
expired() { # <what>: true, with a message, once the deadline has passed
	[ "$(left)" -gt 0 ] && return 1
	echo "::error::the test servers did not come up within ${OMP_TEST_SERVERS_DEADLINE:-900}s (stopped at: $1)"
	return 0
}
docker() {
	local bound=$docker_bound
	[ "$bound" -le "$(left)" ] || bound=$(left)
	[ "$bound" -gt 0 ] || return 1
	command timeout --foreground -k 5 "$bound" docker "$@"
}

# <label> <seconds> <command...>: a server is ready when its own client answers, not when `docker run`
# returns. Without this the script raced the servers: the first rehearsal passed only because an image
# pull gave MariaDB time, and the second caught the second MariaDB still starting.
# The bound is wall-clock, not a count of attempts: an attempt that takes its own 10 seconds must not
# turn a 180-second wait into half an hour.
wait_for() {
	local label=$1 bound=$2 until_ rem docker_bound
	shift 2
	until_=$(( $(date +%s) + bound ))
	while :; do
		# No call is given more time than is left of this wait, so a wait of n seconds takes n seconds
		# whatever a client does, and nothing starts once it is over.
		rem=$(( until_ - $(date +%s) ))
		[ "$rem" -gt 0 ] || break
		expired "waiting for $label" && return 1
		docker_bound=$(( rem < 10 ? rem : 10 ))
		"$@" > /dev/null 2>&1 && return 0
		rem=$(( until_ - $(date +%s) ))
		[ "$rem" -gt 0 ] || break
		# A server that refused its port, or died on its config, never answers: say so now rather than
		# after the whole bound. A rehearsal lost 180 s to a port another container still held.
		docker_bound=$(( rem < 10 ? rem : 10 ))
		[ "$(docker inspect -f '{{.State.Running}}' "$prefix-$label" 2>/dev/null)" = "false" ] && break
		sleep 1
	done
	docker_bound=20
	echo "::error::$label did not answer in ${bound}s"
	docker ps -a --filter "name=$prefix-" --format '  {{.Names}}  {{.Status}}' || true
	docker logs "$prefix-${label}" 2>&1 | tail -n 40 || true
	return 1
}

# Each image fetched before any server starts, with a bound of its own: a pull that stalls on a
# registry would otherwise look like a server that never came up, 180 s later.
docker_bound=600
for image in "$PG_IMAGE" "$MY_IMAGE" "$REDIS_IMAGE" "$BOUNCER_IMAGE"; do
	expired "fetching $image" && exit 1
	docker pull -q "$image" > /dev/null || { echo "::error::could not fetch $image"; exit 1; }
done
docker_bound=60

echo "::group::start the test servers"
# The primary. Every local connection trusted (the tests log in as roles and to databases they make
# themselves by replacing the user or the database in the store URL), the connection ceiling the
# suite's pools need, mmap shared memory because a container's /dev/shm is 64 MiB, pg_stat_statements
# preloaded (session-id-resume-elsewhere.test.ts reads the view on every PostgreSQL case), and the
# logging rule the last direct-leg row of postgres-left-settings.test.ts reads back by byte offset.
docker run -d --name "$prefix-postgres" --network host -e POSTGRES_HOST_AUTH_METHOD=trust "$PG_IMAGE" \
	-c listen_addresses=127.0.0.1 -c port="$pg_port" -c max_connections=1000 \
	-c dynamic_shared_memory_type=mmap -c shared_preload_libraries=pg_stat_statements \
	-c logging_collector=on -c log_directory=log -c log_filename=server.log \
	-c log_rotation_age=0 -c log_rotation_size=0 -c log_statement=all -c log_parameter_max_length=0 \
	-c "log_line_prefix=%m pid=%p app=%a code=%e " > /dev/null
# --bind-address: the image's entrypoint grants root from any host and the image drops the
# distribution's loopback default, so without this both servers would take an empty-password root
# login from anything that reaches the runner's interfaces.
docker run -d --name "$prefix-mariadb" --network host -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=1 \
	-e MARIADB_DATABASE=omp_test "$MY_IMAGE" --port="$my_port" --bind-address=127.0.0.1 \
	--max-connections=2000 > /dev/null
# The pair sql-session-lease.test.ts asserts @@GLOBAL.innodb_rollback_on_timeout on: OFF above, ON here.
docker run -d --name "$prefix-mariadb-rot" --network host -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=1 \
	-e MARIADB_DATABASE=omp_test "$MY_IMAGE" --port="$rot_port" --bind-address=127.0.0.1 \
	--max-connections=2000 --innodb-rollback-on-timeout=ON > /dev/null
docker run -d --name "$prefix-redis" --network host "$REDIS_IMAGE" \
	redis-server --bind 127.0.0.1 --port "$redis_port" --save '' > /dev/null

wait_for postgres 180 docker exec "$prefix-postgres" pg_isready -q -U postgres -h 127.0.0.1 -p "$pg_port"
wait_for mariadb 180 docker exec "$prefix-mariadb" mariadb-admin --protocol=tcp -h 127.0.0.1 -P "$my_port" -u root ping
wait_for mariadb-rot 180 docker exec "$prefix-mariadb-rot" mariadb-admin --protocol=tcp -h 127.0.0.1 -P "$rot_port" -u root ping
wait_for redis 180 docker exec "$prefix-redis" redis-cli -h 127.0.0.1 -p "$redis_port" ping

# The roles and databases, from the file the cluster pod runs too: pg-setup.sql beside this script is
# the census's SQL, byte for byte, so the two consumers of one environment cannot drift. What it says
# and why is in the file. Change it there, and tell TestEnvCensus's owner, never only here.
docker_bound=300 docker exec -i "$prefix-postgres" psql -v ON_ERROR_STOP=1 -U postgres -p "$pg_port" \
	-h 127.0.0.1 -f - < "$here/pg-setup.sql"

# The standby sql-session-postgres-standby.test.ts waits on, made the way that file names
# (pg_basebackup -R) and streaming from the primary, so pg_is_in_recovery() is true there.
docker run -d --name "$prefix-postgres-standby" --network host --user postgres --entrypoint bash "$PG_IMAGE" -c "
	set -e
	pg_basebackup -h 127.0.0.1 -p $pg_port -U postgres -D /tmp/standby -R -X stream -c fast
	exec postgres -D /tmp/standby -c listen_addresses=127.0.0.1 -c port=$standby_port \
		-c max_connections=1000 -c dynamic_shared_memory_type=mmap \
		-c shared_preload_libraries=pg_stat_statements
" > /dev/null

# PgBouncer in transaction mode in front of one database. `search_path` stays out of
# ignore_startup_parameters: a pooler that refuses it is what sql-session-pgbouncer.test.ts is about.
conf=$(mktemp -d)
cat > "$conf/pgbouncer.ini" <<INI
[databases]
omp_pgbouncer = host=127.0.0.1 port=$pg_port dbname=omp_pgbouncer

[pgbouncer]
listen_addr = 127.0.0.1
listen_port = $bouncer_port
auth_type = trust
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 20
admin_users = postgres
ignore_startup_parameters = extra_float_digits
INI
printf '"omp" ""\n"postgres" ""\n' > "$conf/userlist.txt"
# mktemp -d makes the directory 0700 and the pgbouncer image runs as its own user, so without this
# the container starts and dies on a config file it cannot read.
chmod 755 "$conf"
chmod 644 "$conf/pgbouncer.ini" "$conf/userlist.txt"
docker run -d --name "$prefix-pgbouncer" --network host -v "$conf:/etc/pgbouncer:ro" "$BOUNCER_IMAGE" > /dev/null
# The standby takes its base backup first, and the pooler answers only once it has parsed its config.
wait_for postgres-standby 180 docker exec "$prefix-postgres" \
	psql -q -U omp -h 127.0.0.1 -p "$standby_port" -d omp_test -c "SELECT 1"
wait_for pgbouncer 120 docker exec "$prefix-postgres" \
	psql -q -U omp -h 127.0.0.1 -p "$bouncer_port" -d omp_pgbouncer -c "SELECT 1"
# A pooler, not a port forward. PgBouncer's admin console answers SHOW CONFIG over the simple query
# protocol, so psql reads it and nothing else does: a plain forward of 6432 to 5432 would pass every
# SQL-level check of the pooled leg while the tests that are about pooling would test nothing.
pool_mode=$(docker_bound=30 docker exec "$prefix-postgres" \
	psql -Aqt -U postgres -h 127.0.0.1 -p "$bouncer_port" -d pgbouncer \
	-c "SHOW CONFIG" 2>/dev/null | awk -F'|' '$1 == "pool_mode" {print $2}')
[ "$pool_mode" = "transaction" ] ||
	{ echo "::error::port $bouncer_port is not a transaction-mode PgBouncer (its admin console says pool_mode='$pool_mode')"; exit 1; }
echo "pgbouncer pool_mode=$pool_mode on port $bouncer_port"

# The redis-server binary of the same image, for the rows that start a Redis server of their own
# (test/helpers/redis-session-fixture.ts startPrivateRedis): a script's own calls show in a server's
# command counters, and only a server no other test talks to gives a test its own counts. The runner
# has no redis-server, so without this those rows fail: once OMP_TEST_REDIS_URL is set, the helper
# refuses to run without the binary rather than skip. The image's binary needs glibc 2.38, and
# ci.yml's pull_request runner, ubuntu-22.04, has 2.35, so the binary does not run there alone: it
# goes with the image's own loader and libraries, and the variable names a wrapper that runs it
# through that loader. The wrapper `exec`s, so the process the test starts and stops is the server.
# A directory of its own below the parent, so nothing already in the parent is touched. mktemp gets an
# assignment of its own: inside another command substitution its failure would leave `cd ""`, which
# succeeds in the current directory.
redis_parent=${OMP_TEST_SERVERS_REDIS_BIN_DIR:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}}
mkdir -p "$redis_parent"
redis_tmp=$(mktemp -d "$redis_parent/$prefix-redis-server.XXXXXX") ||
	{ echo "::error::could not make a directory for redis-server below $redis_parent"; exit 1; }
redis_dir=$(cd "$redis_tmp" && pwd -P)
mkdir "$redis_dir/lib"
docker_bound=60 docker cp -L "$prefix-redis:/usr/local/bin/redis-server" "$redis_dir/redis-server" > /dev/null ||
	{ echo "::error::could not copy redis-server out of $prefix-redis"; exit 1; }
# Every library the binary loads, as the image's own ldd resolves it, the loader among them.
redis_libs=$(docker_bound=30 docker exec "$prefix-redis" ldd /usr/local/bin/redis-server |
	awk '$2 == "=>" && $3 ~ /^\// {print $3} $1 ~ /^\// {print $1}')
[ -n "$redis_libs" ] || { echo "::error::the image's ldd named no library of redis-server"; exit 1; }
redis_loader=
for lib in $redis_libs; do
	docker_bound=30 docker cp -L "$prefix-redis:$lib" "$redis_dir/lib/$(basename "$lib")" > /dev/null ||
		{ echo "::error::could not copy $lib out of $prefix-redis"; exit 1; }
	case $(basename "$lib") in ld-linux*) redis_loader=$(basename "$lib") ;; esac
done
[ -n "$redis_loader" ] || { echo "::error::the image's ldd named no loader for redis-server"; exit 1; }
case $redis_loader in *[!A-Za-z0-9._-]*) echo "::error::unexpected loader name '$redis_loader'"; exit 1 ;; esac
redis_bin=$redis_dir/redis-server-wrapper
# The wrapper finds its files beside itself, so no path is written into shell text: a parent directory
# with a space or a quote in its name still gives a wrapper that runs. The loader reads its library
# path as a list split at colons, so it gets $ORIGIN (the binary's own directory), which it expands
# itself, rather than a path that could hold a colon.
# shellcheck disable=SC2016  # $0, $@ and $ORIGIN are the wrapper's and the loader's own
printf '#!/bin/sh\nd=$(dirname -- "$0")\nexec "$d/lib/%s" --library-path '\''$ORIGIN/lib'\'' "$d/redis-server" "$@"\n' \
	"$redis_loader" > "$redis_bin"
chmod 755 "$redis_bin" "$redis_dir/lib/$redis_loader" "$redis_dir/redis-server"
# probe.ts runs it, with a bound of its own: the version, a server of its own, and its stop.
echo "redis-server for private servers: $redis_bin"
echo "::endgroup::"

pg=postgres://omp@127.0.0.1:$pg_port
{
	echo "OMP_TEST_SQL_POSTGRES_URL=$pg/omp_test"
	echo "OMP_TEST_SQL_POSTGRES_ADMIN_URL=postgres://postgres@127.0.0.1:$pg_port/omp_test"
	echo "OMP_TEST_SQL_POSTGRES_C_URL=$pg/omp_test_c"
	echo "OMP_TEST_POSTGRES_DSN=$pg/omp_pool"
	echo "OMP_TEST_PGBOUNCER_DSN=postgres://omp@127.0.0.1:$bouncer_port/omp_pgbouncer"
	echo "OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL=$pg/omp_no_plpgsql"
	echo "OMP_TEST_SQL_POSTGRES_ASCII_URL=$pg/omp_ascii"
	echo "OMP_TEST_SQL_POSTGRES_LATIN1_URL=$pg/omp_latin1"
	echo "OMP_TEST_SQL_POSTGRES_STANDBY_URL=postgres://omp@127.0.0.1:$standby_port/omp_test"
	echo "OMP_TEST_SQL_MYSQL_URL=mysql://root@127.0.0.1:$my_port/omp_test"
	echo "OMP_TEST_SQL_MYSQL_ROT_URL=mysql://root@127.0.0.1:$rot_port/omp_test"
	echo "OMP_TEST_REDIS_URL=redis://127.0.0.1:$redis_port"
	echo "OMP_TEST_REDIS_SERVER_BIN=$redis_bin"
} > "$env_file"
echo "the test servers' variables: $env_file"

# The control: the client the tests use reaches every server, each one answers with the setting the
# tests read it for, and the store and admin logins are the way round the census names. A server that
# came up with an image default would not fail here but hours later, inside unrelated suites.
# Read back literally, one NAME=value per line as $GITHUB_ENV takes them, not sourced as shell: a value
# with a space or a quote in it stays one value.
while IFS= read -r line; do
	export "${line%%=*}=${line#*=}"
done < "$env_file"
# The probe gets what is left of the script's deadline, read once: a second reading could fall past
# the deadline and give `timeout` a 0, which turns the timer off altogether.
probe_bound=$(left)
[ "$probe_bound" -gt 0 ] || { echo "::error::the test servers did not come up within ${OMP_TEST_SERVERS_DEADLINE:-900}s (stopped at: the control)"; exit 1; }
timeout --foreground -k 5 "$probe_bound" bun "$here/probe.ts"

if [ -n "${GITHUB_ENV:-}" ]; then cat "$env_file" >> "$GITHUB_ENV"; fi
