#!/usr/bin/env bash
# Control-only (INFRA-8685): this script never enters
# `sami`, a release or an upstream pull request.
# control-chrome.sh install   puts a wrapper in front of the coding-agent job's Chrome, the
#                             PUPPETEER_EXECUTABLE_PATH the step "Chrome for normal coding-agent
#                             tests" wrote, and points PUPPETEER_EXECUTABLE_PATH at it for the later
#                             steps. The job's first Chrome start that is no --version probe sleeps
#                             SC_CHROME_FIRST_START_DELAY seconds (0 logs only) before it execs
#                             Chrome; every other start execs Chrome at once. Each start is logged to
#                             $SC/res/control-chrome.log, which the job's sc-res artifact uploads. The
#                             wrapper changes no argument and passes every file descriptor through:
#                             Chrome's pipe launch reads and writes fds 3 and 4.
# control-chrome.sh absent    points PUPPETEER_EXECUTABLE_PATH for the later steps at
#                             $SC/control-chrome/absent/google-chrome, a path that holds no Chrome,
#                             so the tests' probe finds Chromium unavailable. It requires that the
#                             path does not exist, creates nothing at it, and logs it to
#                             $SC/res/control-chrome.log.
set -euo pipefail
case "${1:-}" in
install)
	delay=${SC_CHROME_FIRST_START_DELAY:-}
	[[ $delay =~ ^[0-9]{1,3}$ ]] ||
		{ echo "::error title=Control Chrome::SC_CHROME_FIRST_START_DELAY must be 0 to 999 seconds, not '$delay'"; exit 1; }
	real=${PUPPETEER_EXECUTABLE_PATH:-}
	[ -n "$real" ] && [ -f "$real" ] && [ -x "$real" ] ||
		{ echo "::error title=Control Chrome::PUPPETEER_EXECUTABLE_PATH names no executable file: '$real'"; exit 1; }
	# bun test runs in the tree's package directory, so the wrapper names Chrome by an absolute path.
	[[ $real == /* ]] || real=$PWD/$real
	dir=$SC/control-chrome
	log=$SC/res/control-chrome.log
	wrapper=$dir/google-chrome
	mkdir -p "$dir" "$SC/res"
	{
		printf '#!/bin/bash\n'
		printf 'real=%q\n' "$real"
		printf 'log=%q\n' "$log"
		printf 'marker=%q\n' "$dir/first-start"
		printf 'delay=%q\n' "$delay"
		cat << 'WRAPPER'
# control-chrome.sh install (INFRA-8685, control only) wrote this wrapper. It runs under bun test's
# env -i with PATH=<bun dir>:/usr/bin:/bin, so it calls only date, sleep and mkdir by name. It opens,
# closes and redirects no file descriptor but each log append, and changes no argument: Chrome's
# pipe launch reads and writes fds 3 and 4, which exec passes through as they are.
now() { date -u +%Y-%m-%dT%H:%M:%S.%NZ; }
version=0
for arg in "$@"; do
	if [ "$arg" = --version ]; then
		version=1
		break
	fi
done
# mkdir is atomic, so exactly one start is the job's first. The -e test before it keeps mkdir's
# "File exists" off Chrome's stderr on every later start, with no redirect.
if [ "$version" = 0 ] && [ ! -e "$marker" ] && mkdir "$marker"; then
	printf '%s first-start pid=%s delay=%s\n' "$(now)" "$$" "$delay" >> "$log"
	sleep "$delay"
	printf '%s first-exec pid=%s\n' "$(now)" "$$" >> "$log"
	exec "$real" "$@"
fi
printf '%s start pid=%s version=%s\n' "$(now)" "$$" "$version" >> "$log"
printf '%s exec pid=%s\n' "$(now)" "$$" >> "$log"
exec "$real" "$@"
WRAPPER
	} > "$wrapper"
	chmod 755 "$wrapper"
	echo "CONTROL CHROME wrapper $wrapper execs $real; first start delay ${delay}s; log $log"
	# The same form as the step "Chrome for normal coding-agent tests": a delimiter the path does not hold.
	delimiter=OMP_BROWSER_PATH
	while [[ "$wrapper" == *"$delimiter"* ]]; do delimiter+=_; done
	printf 'PUPPETEER_EXECUTABLE_PATH<<%s\n%s\n%s\n' "$delimiter" "$wrapper" "$delimiter" >> "$GITHUB_ENV"
	;;
absent)
	dir=$SC/control-chrome
	log=$SC/res/control-chrome.log
	absent=$dir/absent/google-chrome
	mkdir -p "$dir" "$SC/res"
	[ ! -e "$absent" ] && [ ! -L "$absent" ] ||
		{ echo "::error title=Control Chrome::$absent exists, so it is no absent Chrome"; exit 1; }
	printf '%s absent path=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)" "$absent" >> "$log"
	echo "CONTROL CHROME absent PUPPETEER_EXECUTABLE_PATH=$absent holds no Chrome; log $log"
	# The same form as install: a delimiter the path does not hold.
	delimiter=OMP_BROWSER_PATH
	while [[ "$absent" == *"$delimiter"* ]]; do delimiter+=_; done
	printf 'PUPPETEER_EXECUTABLE_PATH<<%s\n%s\n%s\n' "$delimiter" "$absent" "$delimiter" >> "$GITHUB_ENV"
	;;
*)
	echo "usage: control-chrome.sh install|absent" >&2
	exit 2
	;;
esac
