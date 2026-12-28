#!/usr/bin/env bash
# The three servers the SQL and Redis session tests use, on this runner only, as the recorded member runs had them:
# PostgreSQL 18 (C locale), MySQL 8.4 with TLS, Redis 7. Gives their addresses to the later steps.
set -euo pipefail
# PostgreSQL has the same port inside and outside: postgres-left-settings.test.ts takes a server whose own port is
# another than the URL's for a pooler. It reads the server's log too, written as its header says.
docker run -d --name pg -p 127.0.0.1:55432:55432 -e PGPORT=55432 -e POSTGRES_HOST_AUTH_METHOD=trust \
	-e POSTGRES_INITDB_ARGS="--no-locale --encoding=UTF8" docker.io/library/postgres:18 \
	-c logging_collector=on -c log_directory=log -c log_filename=server.log -c log_rotation_age=0 -c log_rotation_size=0 \
	-c log_statement=all -c log_parameter_max_length=0 -c "log_line_prefix=%m pid=%p app=%a code=%e "
docker run -d --name my -p 127.0.0.1:53306:3306 -e MYSQL_ROOT_PASSWORD=sc docker.io/library/mysql:8.4 \
	--require-secure-transport=ON --skip-name-resolve
docker run -d --name rd -p 127.0.0.1:56379:6379 docker.io/library/redis:7
ready() { for _ in $(seq 1 90); do "$@" > /dev/null 2>&1 && return 0; sleep 2; done; echo "::error::not ready: $*"; docker logs "$2" 2>&1 | tail -n 30; exit 1; }
# Over TCP: while the images set themselves up, their first server listens on a socket only.
ready docker exec pg pg_isready -h 127.0.0.1 -U postgres
ready docker exec my mysql -h 127.0.0.1 -uroot -psc -e 'SELECT 1'
ready docker exec rd redis-cli ping
docker exec -i pg psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres << 'EOF'
CREATE ROLE omp_store LOGIN NOSUPERUSER;
CREATE DATABASE omp_session_pool_test;
CREATE DATABASE omp_sql_test OWNER omp_store;
EOF
docker exec -i my mysql -h 127.0.0.1 -uroot -psc << 'EOF'
CREATE DATABASE omp_sql_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'omp'@'%' IDENTIFIED BY 'sc';
GRANT ALL PRIVILEGES ON omp_sql_test.* TO 'omp'@'%' WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON `omp\_cli\_%`.* TO 'omp'@'%';
GRANT PROCESS, CREATE USER ON *.* TO 'omp'@'%';
EOF
docker exec pg psql -X -At -h 127.0.0.1 -U postgres -c 'select version()'
docker exec pg psql -X -At -h 127.0.0.1 -U omp_store -d omp_sql_test -c 'select current_user, inet_server_port()'
docker exec pg psql -X -At -h 127.0.0.1 -U postgres -d omp_sql_test -c "select 'log bytes', size from pg_stat_file('log/server.log')"
docker exec my mysql -h 127.0.0.1 -uroot -psc -N -e 'select version()'
docker exec rd redis-server --version
cat >> "$GITHUB_ENV" << 'EOF'
OMP_TEST_POSTGRES_DSN=postgres://postgres@127.0.0.1:55432/omp_session_pool_test
OMP_TEST_SQL_POSTGRES_URL=postgres://postgres@127.0.0.1:55432/omp_sql_test
OMP_TEST_SQL_POSTGRES_ADMIN_URL=postgres://postgres@127.0.0.1:55432/omp_sql_test
OMP_TEST_SQL_MYSQL_URL=mysql://omp:sc@127.0.0.1:53306/omp_sql_test?ssl=require
OMP_TEST_REDIS_URL=redis://127.0.0.1:56379
OMP_TEST_SQL_SOAK_MS=60000
EOF
