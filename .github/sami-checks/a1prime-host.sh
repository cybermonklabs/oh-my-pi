#!/usr/bin/env bash
# a1prime-host.sh OUT LABEL EXE...: the host record of INFRA-8093's A1-prime diagnostic at one point of the
# run (ts.sh a1prime: before the arms, and after each), for the arms' executables EXE (an empty one is
# skipped). Read-only: it reads files and runs commands that only read (the root-only ones through sudo -n:
# the kernel log, aa-status, the loaded AppArmor profiles, auditctl -s). It writes only into OUT, and it
# sets no sysctl, loads or edits no AppArmor profile, changes no file mode or owner, and moves no binary.
#   OUT/host-LABEL.txt   sections "@@ name" ... "@@ exit N" (a1prime.py host_sections reads them)
#   OUT/kmsg-LABEL.txt   the kernel ring buffer (dmesg), as it stood
#   OUT/journal-LABEL.txt  the kernel messages journald kept (journalctl -k), as they stood
set -uo pipefail
out=$1
label=$2
shift 2
mkdir -p "$out"
f=$out/host-$label.txt
: > "$f"

section() { # <name> <command...>: the command's stdout and stderr, then its exit
	local name=$1 rc
	shift
	printf '@@ %s\n' "$name" >> "$f"
	"$@" >> "$f" 2>&1 < /dev/null
	rc=$?
	printf '@@ exit %s\n' "$rc" >> "$f"
}

knobs() { # the user-namespace and AppArmor knobs, each as path=value or path absent
	local p
	for p in /proc/sys/kernel/apparmor_restrict_unprivileged_userns /proc/sys/kernel/apparmor_restrict_unprivileged_unconfined \
		/proc/sys/kernel/apparmor_restrict_unprivileged_userns_complain /proc/sys/kernel/apparmor_restrict_unprivileged_userns_force \
		/proc/sys/kernel/unprivileged_userns_clone /proc/sys/user/max_user_namespaces; do
		if [ -r "$p" ]; then printf '%s=%s\n' "$p" "$(cat "$p")"; else printf '%s absent\n' "$p"; fi
	done
}

profiles_on_disk() { # the AppArmor profile files that name Chrome or the userns restriction, whole
	local p
	ls -l /etc/apparmor.d/ || return
	for p in /etc/apparmor.d/*; do
		[ -f "$p" ] || continue
		case ${p##*/} in
		*chrom* | *google*) ;;
		*) grep -qE 'chrom|google|unprivileged_userns' "$p" 2> /dev/null || continue ;;
		esac
		printf -- '--- %s (sha256 %s)\n' "$p" "$(sha256sum < "$p" | cut -d' ' -f1)"
		cat "$p"
	done
}

exe() { # <path>: the executable an arm sets as PUPPETEER_EXECUTABLE_PATH, its resolution and kind
	local path=$1 resolved magic
	printf 'path: %s\n' "$path"
	resolved=$(readlink -f "$path") || { printf 'kind: missing\n'; return 1; }
	printf 'resolved: %s\n' "$resolved"
	magic=$(head -c 4 "$resolved" | od -An -tx1 | tr -d ' \n')
	case $magic in
	7f454c46) printf 'kind: elf\n' ;;
	2321*) printf 'kind: script\n' ;;
	*) printf 'kind: other (%s)\n' "$magic" ;;
	esac
	printf 'mode: %s\n' "$(stat -c '%A %U:%G %s' "$resolved")"
	printf 'sha256: %s\n' "$(sha256sum < "$resolved" | cut -d' ' -f1)"
	printf 'version: %s\n' "$("$path" --version 2>&1 | head -n 1)"
	if [ "${magic:0:4}" = 2321 ]; then
		# Keep the entire wrapper as evidence of rewrites before its final exec, not just selected lines.
		printf 'last-command: %s\n' "$(grep -vE '^[[:space:]]*(#|$)' "$resolved" | tail -n 1 | sed 's/^[[:space:]]*//')"
		printf 'exec-lines:\n'
		grep -nE '^[[:space:]]*exec[[:space:]]' "$resolved" | sed 's/^/  /'
		printf 'wrapper-text-begin\n'
		cat "$resolved"
		printf '\nwrapper-text-end\n'
	fi
}

helpers() { # <path>: the sandbox helpers beside the resolved executable, and Google Chrome's own
	local dir h
	dir=$(dirname "$(readlink -f "$1")")
	for h in "$dir/chrome-sandbox" "$dir/chrome_sandbox" /opt/google/chrome/chrome-sandbox; do
		if [ -e "$h" ]; then stat -c '%A %U:%G %s %n' "$h"; else printf 'absent %s\n' "$h"; fi
	done | sort -u
}

auditd_state() { # first line: whether an auditd takes the kernel's audit lines (then the kernel log may lack them)
	local pids
	pids=$(pgrep -x auditd | tr '\n' ' ')
	if [ -n "$pids" ]; then printf 'auditd %s\n' "$pids"; else printf 'none\n'; fi
	sudo -n auditctl -s 2>&1 | sed 's/^/  /' || true
}

audit_lines() { # the kernel log's AppArmor lines, the last 200
	grep -E 'apparmor="[A-Z]+"' "$out/kmsg-$label.txt" | tail -n 200
}

section time sh -c 'date -u +%Y-%m-%dT%H:%M:%S.%NZ; cat /proc/uptime'
section os-release cat /etc/os-release
section uname uname -a
section proc-version cat /proc/version
section image sh -c 'printf "ImageOS=%s ImageVersion=%s\n" "${ImageOS:-}" "${ImageVersion:-}"'
section userns knobs
section apparmor-enabled cat /sys/module/apparmor/parameters/enabled
section aa-status sudo -n aa-status
section apparmor-loaded sudo -n cat /sys/kernel/security/apparmor/profiles
section apparmor-files profiles_on_disk
n=0
for path in "$@"; do
	[ -n "$path" ] || continue
	n=$((n + 1))
	section "exe $path" exe "$path"
	section "sandbox-helper $n" helpers "$path"
done
section auditd auditd_state
sudo -n dmesg > "$out/kmsg-$label.txt" 2>&1
rc=$?
printf '@@ dmesg\n%s lines; first: %s\n@@ exit %s\n' "$(wc -l < "$out/kmsg-$label.txt")" "$(head -n 1 "$out/kmsg-$label.txt")" "$rc" >> "$f"
sudo -n journalctl -k --no-pager -o short-monotonic > "$out/journal-$label.txt" 2>&1
rc=$?
printf '@@ journal\n%s lines; first: %s\n@@ exit %s\n' "$(wc -l < "$out/journal-$label.txt")" "$(head -n 1 "$out/journal-$label.txt")" "$rc" >> "$f"
section audit-lines audit_lines
exit 0
