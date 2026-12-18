#!/usr/bin/env bash
# The TypeScript rows' host: the servers, programs and temporary filesystem their tests run against,
# so that a test which skips itself without one runs instead. ts.sh passes the file this writes
# (SC_TEST_ENV: NAME=value lines) into each `bun test`'s scrubbed environment, whose PATH is bun's
# directory, /usr/bin and /bin only, so each program goes to /usr/bin. A part that does not come up
# fails here by name: its tests must not skip and read green.
#   ts-host.sh ca UNIT the coding-agent units (sami-checks.yml ts-ca, whose service containers are the
#                      database servers below); for UNIT `soak` also the MariaDB server the deadlock
#                      soak runs against, with innodb_snapshot_isolation OFF ($SC/soak-env)
#   ts-host.sh small   the natives, utils, release and mnemopi suites (sami-checks.yml ts-small)
set -euo pipefail
fail() { echo "::error title=Test host::$*"; exit 1; }
mode=${1:?usage: ts-host.sh ca UNIT|small}
unit=${2:-}
mkdir -p "$SC"
out=$SC/test-env
: > "$out"
put() { # <NAME> <value>: one variable of the tests' environment
	printf '%s=%s\n' "$1" "$2" >> "$out"
}
uid=$(id -u)
here="$(cd "$(dirname "$0")" && pwd)"

# The log is the runner user's, so its redirect stays outside sudo.
# shellcheck disable=SC2024
apt_install() {
	sudo apt-get -q -o Acquire::Retries=5 update > "$SC/ts-host-apt.log"
	sudo apt-get -q -o Acquire::Retries=5 install -y --no-install-recommends "$@" >> "$SC/ts-host-apt.log" ||
		{ tail -n 30 "$SC/ts-host-apt.log"; fail "apt-get install $* failed"; }
}

# A temporary directory where a 1 PiB sparse file fits: the runner's root is ext4, which refuses a
# file past 16 TiB (EFBIG), so discovery/helpers.test.ts's sparse-file case printed UNKNOWN and
# checked nothing (run 49711649884, shard 5). XFS takes files up to 8 EiB. Every test's os.tmpdir()
# is here.
tmp_fs() {
	truncate -s 40G "$RUNNER_TEMP/sc-ts-tmp.img"
	mkfs.xfs -q "$RUNNER_TEMP/sc-ts-tmp.img"
	sudo mkdir -p /mnt/sc-ts
	sudo mount -o loop "$RUNNER_TEMP/sc-ts-tmp.img" /mnt/sc-ts
	sudo install -d -o "$uid" -g "$(id -g)" -m 0755 /mnt/sc-ts/tmp
	truncate -s 1P /mnt/sc-ts/tmp/sparse-probe || fail "/mnt/sc-ts ($(findmnt -no FSTYPE /mnt/sc-ts)) holds no 1 PiB sparse file"
	rm -f /mnt/sc-ts/tmp/sparse-probe
	put TMPDIR /mnt/sc-ts/tmp
	echo "HOST TMPDIR /mnt/sc-ts/tmp: $(findmnt -no FSTYPE /mnt/sc-ts), a 1 PiB sparse file fits; / is $(findmnt -no FSTYPE /) with $(df -h --output=avail / | tail -n 1 | tr -d ' ') free"
}

# psql in the PostgreSQL service container, as its superuser, on database $1.
pg() {
	local db=$1
	shift
	docker exec -i "$SC_PG_CONTAINER" psql -v ON_ERROR_STOP=1 -X -q -U postgres -d "$db" "$@"
}

wait_healthy() { # <container> <what>
	local s
	for _ in $(seq 1 90); do
		s=$(docker inspect -f '{{.State.Health.Status}}' "$1" 2> /dev/null || echo gone)
		[ "$s" = healthy ] && return 0
		[ "$s" = gone ] && break
		sleep 2
	done
	docker logs --tail 40 "$1" 2>&1 || true
	fail "$2 is not healthy ($s)"
}

postgres_setup() {
	local v
	v=$(pg postgres -At -c 'SHOW server_version') || fail "the PostgreSQL service does not answer"
	# The server log postgres-left-settings.test.ts reads through the admin URL (its header):
	# log/server.log in the data directory, every statement, no bound value after it, and this
	# prefix. logging_collector takes a restart, and a service container takes no command line that
	# actionlint reads, so the settings go in with ALTER SYSTEM and the container restarts. The
	# session-id-resume-elsewhere.test.ts and session-store-harness cases read pg_stat_statements,
	# which must be preloaded.
	pg postgres <<- 'SQL'
		ALTER SYSTEM SET logging_collector = on;
		ALTER SYSTEM SET log_directory = 'log';
		ALTER SYSTEM SET log_filename = 'server.log';
		ALTER SYSTEM SET log_statement = 'all';
		ALTER SYSTEM SET log_parameter_max_length = 0;
		ALTER SYSTEM SET log_line_prefix = '%m pid=%p app=%a code=%e ';
		ALTER SYSTEM SET max_connections = 400;
		ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements';
		CREATE DATABASE omp_test_c TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C';
		CREATE DATABASE omp_test_ascii TEMPLATE template0 ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C';
		CREATE DATABASE omp_test_latin1 TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C';
		CREATE ROLE omp_noplpgsql LOGIN;
		CREATE DATABASE omp_test_noplpgsql OWNER omp_noplpgsql;
		CREATE DATABASE omp_test_pool;
		CREATE DATABASE omp_pgbouncer;
	SQL
	pg omp_test_noplpgsql -c 'REVOKE USAGE ON LANGUAGE plpgsql FROM PUBLIC'
	# Replication for the standby below.
	docker exec "$SC_PG_CONTAINER" sh -c 'echo "host replication all all trust" >> "$PGDATA/pg_hba.conf"'
	docker restart "$SC_PG_CONTAINER" > /dev/null
	wait_healthy "$SC_PG_CONTAINER" "PostgreSQL after its restart"
	[ "$(pg postgres -At -c "SELECT current_setting('logging_collector') || ' ' || pg_current_logfile() || ' ' || current_setting('shared_preload_libraries')")" = "on log/server.log pg_stat_statements" ] ||
		fail "PostgreSQL does not log to log/server.log or has no pg_stat_statements preloaded"
	[ "$(pg omp_test -At -c "SELECT datcollate FROM pg_database WHERE datname = current_database()")" = en_US.utf8 ] ||
		fail "omp_test is not collated en_US.utf8, as the store's ordering tests take it to be"
	[ "$(pg omp_test -At -c "SELECT count(*) FROM pg_collation WHERE collname IN ('th-x-icu', 'th-TH-x-icu')")" != 0 ] ||
		fail "the PostgreSQL service has no Thai ICU collation (sql-session-delete-staging-collation.test.ts)"
	# A hot standby of it, made with pg_basebackup -R (sql-session-postgres-standby.test.ts), from the
	# primary's image on the service containers' network, where the primary's name is its service id.
	docker run -d --name sc-pg-standby --network "$SC_PG_NETWORK" -p 5433:5432 \
		--health-cmd 'pg_isready -h 127.0.0.1 -U postgres' --health-interval 2s --health-timeout 5s --health-retries 60 \
		--entrypoint bash "$(docker inspect -f '{{.Config.Image}}' "$SC_PG_CONTAINER")" -c \
		'gosu postgres pg_basebackup -h postgres -U postgres -D /tmp/standby -R -X stream -c fast && chmod 700 /tmp/standby && exec gosu postgres postgres -D /tmp/standby' > /dev/null
	wait_healthy sc-pg-standby "the PostgreSQL standby"
	[ "$(docker exec sc-pg-standby psql -X -At -U postgres -d omp_test -c 'SELECT pg_is_in_recovery()')" = t ] ||
		fail "the standby is not in recovery"
	# The store's login is the server's superuser: rv-m4-errors.test.ts makes a SUPERUSER role through
	# it. Every local connection is trusted (the service's POSTGRES_HOST_AUTH_METHOD), as
	# postgres-left-settings.test.ts needs, which logs in as roles it makes. The service maps the
	# server's own port, 5432, so the tests that tell a direct connection by the URL's port matching
	# inet_server_port() (postgres-left-settings-harness.ts reachesPostgresDirectly) read it as direct.
	local base=postgres://postgres@127.0.0.1:5432
	put OMP_TEST_SQL_POSTGRES_URL "$base/omp_test"
	put OMP_TEST_SQL_POSTGRES_ADMIN_URL "$base/omp_test"
	put OMP_TEST_SQL_POSTGRES_C_URL "$base/omp_test_c"
	put OMP_TEST_SQL_POSTGRES_ASCII_URL "$base/omp_test_ascii"
	put OMP_TEST_SQL_POSTGRES_LATIN1_URL "$base/omp_test_latin1"
	put OMP_TEST_SQL_POSTGRES_NO_PLPGSQL_URL "postgres://omp_noplpgsql@127.0.0.1:5432/omp_test_noplpgsql"
	put OMP_TEST_SQL_POSTGRES_STANDBY_URL "postgres://postgres@127.0.0.1:5433/omp_test"
	put OMP_TEST_POSTGRES_DSN "$base/omp_test_pool"
	# PgBouncer 1.25.2 in transaction mode, the pgbouncer service, before a database no other test uses.
	put OMP_TEST_PGBOUNCER_DSN "postgres://postgres:sc-test@127.0.0.1:6432/omp_pgbouncer"
	echo "HOST PostgreSQL $v: omp_test (en_US.utf8), omp_test_c (C), omp_test_ascii (SQL_ASCII), omp_test_latin1 (LATIN1), omp_test_noplpgsql (plpgsql revoked from PUBLIC), omp_test_pool, omp_pgbouncer; standby on 5433 in recovery"
}

mysql_check() { # <port> <want>: the server on the port answers over TCP and says it is <want>
	local v
	v=$(mysql -h 127.0.0.1 -P "$1" -uroot -psc-test -N -e 'SELECT VERSION()' 2>&1) ||
		fail "the MySQL-family server on port $1 does not answer: $v"
	case $v in *"$2"*) ;; *) fail "the server on port $1 is '$v', not $2" ;; esac
	echo "HOST port $1: ${v##*$'\n'}"
}

# The deadlock soak's own MariaDB: the main MariaDB service's image (pinned by digest) on port 3309,
# started with innodb_snapshot_isolation OFF, as the soak's header asks
# (sql-session-storage-deadlock-soak.test.ts: with it ON a write conflict, error 1020, is a normal path
# of the store, and the soak requires none). The main server keeps it ON for the lease-sweep tests.
# ts.sh ca soak adds $SC/soak-env to that unit's environment alone.
soak_mariadb() {
	local image
	image=$(docker inspect -f '{{.Config.Image}}' "$SC_MARIADB_CONTAINER") || fail "the MariaDB service has no container to copy"
	docker run -d --name sc-mariadb-soak -p 3309:3306 -e MARIADB_ROOT_PASSWORD=sc-test -e MARIADB_DATABASE=omp_test \
		--health-cmd 'mariadb-admin ping -h 127.0.0.1 -uroot -psc-test' --health-interval 2s --health-timeout 5s --health-retries 90 \
		"$image" --innodb-snapshot-isolation=OFF --max-connections=400 > /dev/null
	wait_healthy sc-mariadb-soak "the soak's MariaDB"
	mysql_check 3309 MariaDB
	[ "$(mysql -h 127.0.0.1 -P 3309 -uroot -psc-test -N -e 'SELECT @@GLOBAL.innodb_snapshot_isolation' 2> /dev/null)" = 0 ] ||
		fail "the soak's MariaDB on port 3309 does not have innodb_snapshot_isolation off"
	printf '%s\n' "OMP_TEST_SQL_MYSQL_URL=mysql://root:sc-test@127.0.0.1:3309/omp_test" "OMP_TEST_SQL_SOAK_MS=30000" > "$SC/soak-env"
	echo "HOST the soak's MariaDB on 3309 ($image): innodb_snapshot_isolation OFF; the main one on 3306 keeps it ON"
}

# The programs tests look for on PATH (bun's directory, /usr/bin, /bin), each into /usr/bin.
programs() {
	# zsh and fish (bash-executor.test.ts returns early without them; cli/completions.test.ts skips),
	# tmux (terminal-launch-tmux.test.ts), the Python modules the kernel's integration tests import
	# (core/python-runner.integration.test.ts: ensurepip, pandas, matplotlib), and Xvfb for the
	# headful browser smoke test.
	apt_install zsh fish tmux python3.12-venv python3-pandas python3-matplotlib xvfb
	local t=$RUNNER_TEMP/sc-ts-tools
	mkdir -p "$t"
	# Each download is pinned by its sha256 and comes through .github/sami/fetch-verified.sh, as
	# every pinned download of the fork's CI does (with fix/sami-checks-fetch-mirror it tries the
	# fork's own copy, the ci-sources asset named by the sha256, before the URL; ci-sources.sh list
	# reads these calls, so each stays one literal call).
	# direnv 2.38: exec/direnv.ts reads the export of direnv 2.33 or later; Ubuntu's 2.32.1 failed three
	# of direnv.test.ts's warm-export cases (run 50147198035, shard 2).
	bash "$here/../sami/fetch-verified.sh" "direnv 2.38.2" "$t/direnv" 148820a187930d36ca6a204504e5cdb30d8396cd1a97e64c3b3f10d793c11247 \
		https://github.com/direnv/direnv/releases/download/v2.38.2/direnv.linux-amd64
	sudo install -m 0755 "$t/direnv" /usr/bin/direnv
	# ffmpeg 8.1 and its ffprobe: the video tests, and the tiled HEIC tests of
	# tools/read-local-image.test.ts, which "ffmpeg 8.1+ assembles" (Ubuntu's 6.1 reads none). A
	# month-end build: BtbN keeps the last 14 daily builds and each month's last build for two years.
	bash "$here/../sami/fetch-verified.sh" "ffmpeg 8.1.3" "$t/ffmpeg.tar.xz" 3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da \
		https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz
	tar -xJf "$t/ffmpeg.tar.xz" -C "$t"
	sudo install -m 0755 "$t"/ffmpeg-n8.1.3-*/bin/ffmpeg "$t"/ffmpeg-n8.1.3-*/bin/ffprobe /usr/bin/
	# jj 0.46.0, the version tools.sh pins (utils/jj.test.ts).
	bash "$here/../sami/fetch-verified.sh" "jj 0.46.0" "$t/jj.tar.gz" fce0271158e665ceb82dc66c5eb95b1728649094e9133074f3b5baece345fc08 \
		https://github.com/jj-vcs/jj/releases/download/v0.46.0/jj-v0.46.0-x86_64-unknown-linux-musl.tar.gz
	tar -xzf "$t/jj.tar.gz" -C "$t" ./jj
	sudo install -m 0755 "$t/jj" /usr/bin/jj
	# Biome 2 (biome-client.test.ts; the tree's lockfile has none).
	bash "$here/../sami/fetch-verified.sh" "biome 2.6.11" "$t/biome" c94c3ec02725db5bbeef2904990238f0321e8ba7c6a9f98b94f294719b0d3173 \
		https://github.com/biomejs/biome/releases/download/@biomejs/biome@2.6.11/biome-linux-x64
	sudo install -m 0755 "$t/biome" /usr/bin/biome
	# mise, for the release-age resolution of update-cli.test.ts.
	bash "$here/../sami/fetch-verified.sh" "mise 2026.12.10" "$t/mise" c8e14b5921c56735417a9d9b5e54f18d829f26905a142d3584a7dace80b21b98 \
		https://github.com/jdx/mise/releases/download/v2026.12.10/mise-v2026.12.10-linux-x64-musl
	sudo install -m 0755 "$t/mise" /usr/bin/mise
	# npm 11.10 or later with its node (update-cli.test.ts's min-release-age case; the image's npm is
	# 10), and both reachable from /usr/bin (update-rename-migration.integration.test.ts runs npm).
	local node
	node=$(readlink -f "$(command -v node)")
	sudo npm install -g --no-fund --no-audit npm@11.21.3 > /dev/null
	sudo ln -sf "$node" /usr/bin/node
	sudo ln -sf "$(dirname "$(dirname "$node")")/lib/node_modules/npm/bin/npm-cli.js" /usr/bin/npm
	local p v
	for p in zsh fish direnv tmux ffmpeg ffprobe jj biome mise node npm Xvfb; do
		[ -x "/usr/bin/$p" ] || fail "no /usr/bin/$p"
	done
	v=$(env -i PATH=/usr/bin:/bin npm config get min-release-age) || fail "npm in /usr/bin does not run: $v"
	[ "$v" != undefined ] || fail "npm $(env -i PATH=/usr/bin:/bin npm --version) has no min-release-age"
	/usr/bin/python3 -c 'import ensurepip, pandas, matplotlib' || fail "python3 lacks ensurepip, pandas or matplotlib"
	echo "HOST programs: $(/usr/bin/ffmpeg -version | head -n 1); $(/usr/bin/jj --version); $(/usr/bin/biome --version); mise $(/usr/bin/mise --version); npm $(env -i PATH=/usr/bin:/bin npm --version); zsh $(/usr/bin/zsh --version); $(/usr/bin/fish --version); direnv $(/usr/bin/direnv version); $(/usr/bin/tmux -V)"

	# A display for the headful viewport test (tools/browser-tab-worker-startup.test.ts, which also
	# asks for OMP_TEST_VISIBLE_BROWSER=1).
	nohup setsid Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp > "$SC/xvfb.log" 2>&1 &
	for _ in $(seq 1 50); do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.2; done
	[ -S /tmp/.X11-unix/X99 ] || fail "Xvfb :99 did not start: $(cat "$SC/xvfb.log")"
	put DISPLAY :99
	put OMP_TEST_VISIBLE_BROWSER 1

	# Key-based `ssh localhost` (tools/ssh-url-localhost-e2e.test.ts). OpenSSH finds ~/.ssh from the
	# password database, not $HOME, so the tests' fresh HOME still reaches this key.
	local home
	home=$(getent passwd "$uid" | cut -d: -f6)
	sudo systemctl start ssh || fail "sshd does not start"
	mkdir -p "$home/.ssh"
	chmod 0700 "$home/.ssh"
	[ -f "$home/.ssh/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$home/.ssh/id_ed25519"
	cat "$home/.ssh/id_ed25519.pub" >> "$home/.ssh/authorized_keys"
	chmod 0600 "$home/.ssh/authorized_keys"
	ssh-keyscan -T 10 localhost 127.0.0.1 >> "$home/.ssh/known_hosts" 2> /dev/null
	local fresh
	fresh=$(mktemp -d)
	env -i PATH=/usr/bin:/bin HOME="$fresh" ssh -o BatchMode=yes -o ConnectTimeout=4 localhost true ||
		fail "ssh localhost does not log in with a fresh HOME"
	rmdir "$fresh"

	# A user systemd manager for the multi-gigabyte rewrite test, which runs its probe under
	# `systemd-run --user --scope -p MemoryMax=8G` (large-session-rewrite.integration.test.ts).
	sudo loginctl enable-linger "$uid"
	for _ in $(seq 1 50); do [ -S "/run/user/$uid/bus" ] && break; sleep 0.2; done
	env -i PATH=/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
		systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 true || fail "systemd-run --user --scope does not run here"
	put XDG_RUNTIME_DIR "/run/user/$uid"
	put DBUS_SESSION_BUS_ADDRESS "unix:path=/run/user/$uid/bus"
}

case $mode in
ca)
	command -v mkfs.xfs > /dev/null || apt_install xfsprogs
	tmp_fs
	programs
	postgres_setup
	# MariaDB 11.8 for OMP_TEST_SQL_MYSQL_URL (the service's comment says why), MySQL 8.4 with
	# innodb_rollback_on_timeout=ON, and MySQL 5.7. Server settings go in here, not on a command line
	# (see postgres_setup): MariaDB's are dynamic; innodb_rollback_on_timeout is read at start, so it
	# is persisted and that server restarts.
	mysql_check 3306 MariaDB
	mysql_check 3307 8.4.
	mysql_check 3308 5.7.
	mysql -h 127.0.0.1 -P 3306 -uroot -psc-test -e 'SET GLOBAL innodb_snapshot_isolation = ON; SET GLOBAL max_connections = 400'
	mysql -h 127.0.0.1 -P 3307 -uroot -psc-test -e 'SET PERSIST_ONLY innodb_rollback_on_timeout = ON'
	docker restart "$SC_MYSQLROT_CONTAINER" > /dev/null
	wait_healthy "$SC_MYSQLROT_CONTAINER" "MySQL 8.4 after its restart"
	mysql_check 3307 8.4.
	[ "$(mysql -h 127.0.0.1 -P 3307 -uroot -psc-test -N -e 'SELECT @@GLOBAL.innodb_rollback_on_timeout' 2> /dev/null)" = 1 ] ||
		fail "MySQL 8.4 on port 3307 does not have innodb_rollback_on_timeout on"
	[ "$(mysql -h 127.0.0.1 -P 3306 -uroot -psc-test -N -e 'SELECT @@GLOBAL.innodb_snapshot_isolation' 2> /dev/null)" = 1 ] ||
		fail "MariaDB on port 3306 does not have innodb_snapshot_isolation on"
	put OMP_TEST_SQL_MYSQL_URL "mysql://root:sc-test@127.0.0.1:3306/omp_test"
	# MySQL 8's caching_sha2_password: a client with no RSA key retrieval logs in over TLS
	# (sql-session-storage-dialects.test.ts's header).
	put OMP_TEST_SQL_MYSQL_ROT_URL "mysql://root:sc-test@127.0.0.1:3307/omp_test?ssl=require"
	put OMP_TEST_SQL_MYSQL57_URL "mysql://root:sc-test@127.0.0.1:3308/omp_test"
	put OMP_TEST_REDIS_URL "redis://127.0.0.1:6379"
	# With every store's URL set, the memory-window suites fail rather than skip a store they lack.
	put OMP_TEST_MEMORY_REQUIRE_ALL_STORES 1
	# The integration halves the tree gates behind a variable: the Python kernel and the 2.57 GB session
	# rewrite. WEB_FETCH_INTEGRATION stays unset here: the live-site tests fetch third-party sites, so
	# they run in the nightly row `web` alone (ts.sh ca web, sc.py NIGHTLY_ROWS), and the gate's summary
	# names their skips under it. OMP_TEST_SQL_SOAK_MS reaches the soak's own unit alone (soak_mariadb).
	# OMP_TEST_RESUME_EXTENSIONS stays unset: session/resume-tail-store-mask.test.ts's plugin cases
	# want the reducers pi-envoy.card-times and pi-legion.workspace-notices, which no published
	# @sjawhar/pi-envoy or pi-legion declares (25.0.0 and 27.0.0, the pins, nor 25.5.0 and 27.5.0),
	# and with those modules loaded 73 other resume tests loaded the whole history (run 50147198035).
	put PI_PYTHON_INTEGRATION 1
	put PI_SESSION_2GIB_INTEGRATION 1
	[ "$unit" != soak ] || soak_mariadb
	;;
small)
	# utils/ptree-timeout.test.ts supervises a command in a user and mount namespace of its own;
	# Ubuntu 24.04's AppArmor refuses an unprivileged user namespace by default.
	sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
	unshare --user --map-root-user --mount true || fail "an unprivileged user and mount namespace is still refused"
	# utils/browsers.test.ts's download of the pinned Chrome for Testing.
	put OMP_TEST_BROWSER_INSTALL 1
	;;
*)
	fail "usage: ts-host.sh ca UNIT|small"
	;;
esac
echo "SC_TEST_ENV=$out" >> "$GITHUB_ENV"
echo "HOST test environment: $(cut -d= -f1 "$out" | tr '\n' ' ')"
