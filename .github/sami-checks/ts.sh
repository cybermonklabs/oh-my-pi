#!/usr/bin/env bash
# The TypeScript rows, in the tree after `bun install` with the natives job's addon in
# packages/natives/native (the only addon a workspace load reads). Each `bun test` runs as the gate
# kit ran it (kit-tsx driver.sh): env -i with bun on PATH and a fresh HOME, stdin /dev/null, a JUnit
# report; sc.py bun reads it with bun's own summary line. When a test that known-failures.txt names
# `flaky: ` fails, the unit's whole `bun test` runs again (the same files, flags and order), at most
# twice, while such a test has not passed; the summary reads its failure KNOWN only when it passed in
# such a retry.
#   ts.sh small           the suites sc.py's TS_SMALL lists, one after another
#   ts.sh ca SHARD        coding-agent --isolate, the files whose index (sorted) mod N is SHARD - 1
#   ts.sh checkts         bun run check:ts
# The verdicts are the summary's: this script ends 0 once every unit wrote its result.
set -uo pipefail
mode=$1
tool=$GITHUB_WORKSPACE/tool/.github/sami-checks
bun=$(command -v bun)
mkdir -p "$SC/res/logs"
# The Chrome the browser tests launch: the pinned Chrome for Testing (bun.sh chrome), when set.
chrome_env=()
[ -n "${PUPPETEER_EXECUTABLE_PATH:-}" ] && chrome_env=(PUPPETEER_EXECUTABLE_PATH="$PUPPETEER_EXECUTABLE_PATH")
# The per-test timeout the tree's own runner gives `bun test`: scripts/ci-test-ts.ts (testTimeoutMs,
# applyChunkBudget) passes --timeout=OMP_TEST_TIMEOUT seconds, 30 when unset, and the tree's
# .github/workflows/ci.yml sets OMP_TEST_TIMEOUT for its whole run (120 at 509a2d77). bun's own
# default, 5 s, applies to hooks too: browser-interactions.test.ts's browser launch hook timed out
# under it (run 45336629027). The value is read from the tree under test, and its tests see it too.
omp_timeout=$(sed -n 's/^ *OMP_TEST_TIMEOUT: *"\{0,1\}\([0-9][0-9]*\)"\{0,1\} *$/\1/p' "$SC_TREE/.github/workflows/ci.yml" | head -n 1)
omp_timeout=${omp_timeout:-30}
echo "TIMEOUT bun test --timeout=$((omp_timeout * 1000)) (OMP_TEST_TIMEOUT=$omp_timeout, the tree's ci.yml or its runner's default)"

one() { # <row> <unit> <dir> <bound seconds> <bun test args...>
	local row=$1 unit=$2 dir=$3 bound=$4 safe log junit s rc secs try rj t got
	shift 4
	safe=$(printf '%s' "$row-$unit" | tr -c 'A-Za-z0-9_.-' '_')
	log=$SC/res/logs/$safe.log
	junit=$SC/res/logs/$safe.junit.xml
	s=$(date +%s)
	bunrun "$dir" "$bound" "$junit" "$log" "$@"
	rc=$?
	secs=$(($(date +%s) - s))
	python3 "$tool/sc.py" bun "$junit" "$log" "$rc" "$secs" "$row" "$unit" > "$SC/res/$safe.json"
	echo "BUN $row $unit exit=$rc ${secs}s $(grep -E '^Ran [0-9]+ tests? across' "$log" | tail -n 1)"
	grep -E '^\(fail\)' "$log" | head -n 40 || true
	local flaky left
	mapfile -t flaky < <(python3 "$tool/sc.py" flaky-failed "$SC/res/$safe.json" "$tool/known-failures.txt")
	for try in 1 2; do
		[ "${#flaky[@]}" -gt 0 ] || break
		rj=$SC/res/logs/$safe.retry$try.xml
		bunrun "$dir" "$bound" "$rj" "$SC/res/logs/$safe.retry$try.log" "$@"
		left=()
		for t in "${flaky[@]}"; do
			got=$(python3 "$tool/sc.py" retried "$SC/res/$safe.json" "$t" "$rj" "the unit again: bun test, its $# arguments")
			echo "RETRY $row $unit $t: try $try of 2 (the whole unit): $got"
			[ "$got" = pass ] || left+=("$t")
		done
		flaky=(${left[@]+"${left[@]}"})
	done
}

# Diagnostic-only retention. This does not read Bun/JUnit outcomes or classify a
# reproduction. The combined raw log remains the existing parser's input, in its
# original byte/header order; separate stdout and stderr were never captured.
capture_error() {
	local stage=$1 status=$2 line
	printf -v line 'capture=%s stage=%s helper_exit=%s; evidence incomplete' "${capture:-unavailable}" "$stage" "$status"
	if [ -n "${capture:-}" ] && printf '%s\n' "$line" >> "$capture/retention-errors.txt"; then
		return
	fi
	printf '%s\n' "$line" >> "$SC/res/capture-errors.txt" || printf '%s\n' "$line" >&2
}

capture_invocation() {
	local stage=$1
	shift
	python3 - "$stage" "$capture" "$SC_TREE/$dir" "$bound" "$junit" "$log" "$home" "$bun" "$omp_timeout" \
		"$$" "${row-}" "${unit-}" "${try-0}" "${chrome_env[0]-}" "$@" <<'PY'
import hashlib
import json
import os
import stat
import subprocess
import sys
import time
import urllib.parse

stage, destination, cwd, bound, junit, log, home, bun, test_timeout, shell_pid, row, unit, retry, chrome = sys.argv[1:15]
arguments = sys.argv[16:]
errors = []
started = {"wall_ns": time.time_ns(), "monotonic_ns": time.monotonic_ns()}


def error(operation, path, exception):
    item = {"operation": operation, "path": path, "error": str(exception),
            "error_type": type(exception).__name__, "errno": getattr(exception, "errno", None)}
    errors.append(item)
    return item


def write_json(name, value):
    with open(os.path.join(destination, name), "x", encoding="utf-8") as output:
        # sc.py recursively treats every *.json as a unit result. JSONL and
        # *.bin copies are evidence only, never extra result/log/JUnit inputs.
        json.dump(value, output, ensure_ascii=True)
        output.write("\n")


def metadata(value):
    return {"device": value.st_dev, "inode": value.st_ino, "mode": oct(value.st_mode),
            "size": value.st_size, "mtime_ns": value.st_mtime_ns, "ctime_ns": value.st_ctime_ns}


def snapshot(path, name, absent_ok=False):
    # Read only the opened file's initial size. A surviving writer cannot make
    # capture an unbounded read; the post-copy stat exposes observed changes.
    result = {"path": path, "copy": name, "range": None, "sha256": None,
              "copy_error": None, "complete_at_snapshot": False}
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as source:
            before = os.fstat(source.fileno())
            result["opened"] = metadata(before)
            if not stat.S_ISREG(before.st_mode):
                raise ValueError("not a regular file")
            digest = hashlib.sha256()
            remaining = before.st_size
            copied = 0
            with open(os.path.join(destination, name), "xb") as output:
                while remaining:
                    block = source.read(min(1024 * 1024, remaining))
                    if not block:
                        break
                    output.write(block)
                    digest.update(block)
                    copied += len(block)
                    remaining -= len(block)
            result.update(range=[0, copied], sha256=digest.hexdigest(), copied_bytes=copied,
                          descriptor_after=metadata(os.fstat(source.fileno())))
        result["path_after"] = metadata(os.stat(path))
        result["complete_at_snapshot"] = (
            remaining == 0 and result["opened"] == result["descriptor_after"] == result["path_after"])
    except FileNotFoundError as exception:
        result["state"] = "absent at observation"
        result["copy_error"] = ({"error": str(exception), "errno": exception.errno}
                                if absent_ok else error("snapshot", path, exception))
    except Exception as exception:
        result["copy_error"] = error("snapshot", path, exception)
    return result


def sha256_range(path, length=None):
    with open(path, "rb") as source:
        before = metadata(os.fstat(source.fileno()))
        digest = hashlib.sha256()
        remaining = length
        while remaining is None or remaining > 0:
            block = source.read(1024 * 1024 if remaining is None else min(1024 * 1024, remaining))
            if not block:
                break
            digest.update(block)
            if remaining is not None:
                remaining -= len(block)
        return digest.hexdigest(), remaining, before, metadata(os.fstat(source.fileno()))


def fingerprint(path):
    result = {"path": path, "sha256": None}
    try:
        digest, _, before, after = sha256_range(path)
        result.update(opened=before, sha256=digest, descriptor_after=after)
    except Exception as exception:
        result["error"] = error("fingerprint", path, exception)
    return result


def git_identity(path):
    # Metadata only: never invoke a project tool or infer the tested head from
    # GITHUB_SHA (which identifies the workflow, not the tested checkout).
    result = {"path": path}
    try:
        command = ["git", "--no-optional-locks", "-C", path, "show", "-s",
                   "--format=%H%n%T%n%P", "HEAD"]
        completed = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        result.update(argv=command, exit=completed.returncode,
                      stdout=completed.stdout.decode("utf-8", "surrogateescape"),
                      stderr=completed.stderr.decode("utf-8", "surrogateescape"))
        if completed.returncode == 0:
            lines = result["stdout"].splitlines()
            result.update(head=lines[0], tree=lines[1], parents=lines[2].split() if len(lines) > 2 else [])
        else:
            error("git identity", path, result["stderr"])
    except Exception as exception:
        result["error"] = error("git identity", path, exception)
    return result


def path_identity(path):
    try:
        return {"path": path, "resolved": os.path.realpath(path), "stat": metadata(os.stat(path))}
    except Exception as exception:
        return {"path": path, "error": error("path identity", path, exception)}


def diagnostic_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate diagnostic JSON key: " + key)
        value[key] = item
    return value


def invalid_json_constant(value):
    raise ValueError("non-JSON diagnostic constant: " + value)


def shell_errors():
    try:
        with open(os.path.join(destination, "retention-errors.txt"), encoding="utf-8") as source:
            return source.read()
    except FileNotFoundError:
        return None
    except Exception as exception:
        error("shell retention errors", destination, exception)
        return "unreadable shell retention error receipt"


def inventory(name):
    try:
        with open(os.path.join(destination, name), "rb") as source:
            return [os.fsdecode(value) for value in source.read().split(b"\0") if value]
    except Exception as exception:
        error("inventory", name, exception)
        return None


def log_snapshot(roots, active_paths, phase):
    directories = []
    paths = set(active_paths)
    for root in sorted(roots):
        entry = {"path": root, "entries": [], "error": None}
        try:
            with os.scandir(root) as listing:
                for child in sorted(listing, key=lambda value: value.name):
                    facts = {"path": child.path}
                    try:
                        facts["stat"] = metadata(child.stat(follow_symlinks=False))
                        if child.is_file(follow_symlinks=False):
                            paths.add(child.path)
                        else:
                            facts["not_copied"] = "not a regular directory entry; no recursive traversal"
                            error("log directory entry", child.path, facts["not_copied"])
                    except Exception as exception:
                        facts["error"] = error("log directory entry", child.path, exception)
                    entry["entries"].append(facts)
        except FileNotFoundError as exception:
            entry.update(state="absent at observation", error=str(exception))
        except Exception as exception:
            entry["error"] = error("log directory", root, exception)
        directories.append(entry)
    copies = [snapshot(path, f"{phase}-central-{index:06d}.bin") for index, path in enumerate(sorted(paths))]
    return {"directories": directories, "files": copies}


try:
    if stage == "before":
        outer = {"shell_pid": int(shell_pid), "argv": None, "cwd": None}
        try:
            with open(f"/proc/{shell_pid}/cmdline", "rb") as source:
                raw_argv = source.read()
            with open(os.path.join(destination, "outer-argv.nul"), "xb") as output:
                output.write(raw_argv)
            outer.update(argv=[os.fsdecode(value) for value in raw_argv.split(b"\0") if value],
                         argv_sha256=hashlib.sha256(raw_argv).hexdigest(),
                         cwd=os.readlink(f"/proc/{shell_pid}/cwd"))
        except Exception as exception:
            outer["error"] = error("outer invocation", shell_pid, exception)
        environment = {"PATH": os.path.dirname(bun) + ":/usr/bin:/bin", "HOME": home,
                       "OMP_TEST_TIMEOUT": test_timeout}
        if chrome:
            key, value = chrome.split("=", 1)
            environment[key] = value
        command = ["timeout", "-k", "10", bound, "env", "-i"]
        command += [key + "=" + value for key, value in environment.items()]
        command += [bun, "test", "--timeout=" + str(int(test_timeout) * 1000),
                    "--reporter=junit", "--reporter-outfile=" + junit] + arguments
        all_files = inventory("shard-all.nul") if row == "ts-ca" else None
        selected = inventory("shard-selected.nul") if row == "ts-ca" else None
        workspace = os.environ.get("GITHUB_WORKSPACE")
        tool_root = os.path.join(workspace, "tool") if workspace else None
        source_root = os.environ.get("SC_TREE")
        # These are pre-launch candidate roots, not observations of Bun's
        # os.tmpdir/getLogsDir/currentLogFile. Later locators remain authoritative.
        roots = {f"/tmp/omp-test-logs-{os.getuid()}", os.path.join(home, ".omp", "logs")}
        receipt = {
            "schema": "infra8093-browser-invocation-capture/v1", "invocation": os.path.basename(log),
            "row": row, "unit": unit, "existing_retry": retry, "capture_directory": destination,
            "capture_started": started, "outer": outer,
            "execution": {"cwd_requested": cwd, "cwd_resolved_before": os.path.realpath(cwd),
                          "argv": command, "environment": environment, "stdin": "/dev/null",
                          "argv_basis": "requested unchanged shell command; not an independently observed exec",
                          "cwd_identity": path_identity(cwd), "home_identity": path_identity(home),
                          "stdout": log, "stderr": "same descriptor as stdout",
                          "home": home, "shard_bound_seconds": int(bound), "kill_after_seconds": 10,
                          "per_test_bound_ms": int(test_timeout) * 1000},
            "workflow_environment": {key: os.environ.get(key) for key in (
                "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_JOB", "GITHUB_SHA",
                "GITHUB_REF", "GITHUB_WORKFLOW_REF", "GITHUB_WORKFLOW_SHA", "SC_CA_SHARDS")},
            "source": git_identity(source_root) if source_root else None,
            "tool": git_identity(tool_root) if tool_root else None,
            "working_trees_match_recorded_heads": None,
            "tool_inputs": [fingerprint(os.path.join(tool_root, ".github", "sami-checks", name))
                            for name in ("ts.sh", "sc.py", "known-failures.txt")] if tool_root else None,
            "bun": fingerprint(bun),
            "selection": {"all_files_in_existing_sorted_order": all_files, "selected_in_argv_order": selected,
                          "bun_arguments": arguments, "non_ca_inventory": "not enumerated" if row != "ts-ca" else None,
                          "selected_source_files": [fingerprint(os.path.join(cwd, path)) for path in selected or []]},
            "raw_before": {"combined": snapshot(log, "before-combined.bin", absent_ok=True),
                           "junit": snapshot(junit, "before-junit.bin", absent_ok=True)},
            "candidate_log_roots": sorted(roots), "central_before": log_snapshot(roots, set(), "before"),
        }
        # A missing pre-invocation log/JUnit is normal, but remains explicit.
        receipt["shell_retention_errors"] = shell_errors()
        receipt["errors"] = errors
        receipt["capture_finished"] = {"wall_ns": time.time_ns(), "monotonic_ns": time.monotonic_ns()}
        write_json("before.jsonl", receipt)
    else:
        try:
            with open(os.path.join(destination, "before.jsonl"), encoding="utf-8") as source:
                before = json.load(source)
        except Exception as exception:
            error("before receipt", destination, exception)
            # Still retain raw bytes and discover locators before HOME cleanup.
            before = {"schema": "infra8093-browser-invocation-capture/v1", "invocation": os.path.basename(log),
                      "candidate_log_roots": [f"/tmp/omp-test-logs-{os.getuid()}", os.path.join(home, ".omp", "logs")],
                      "central_before": {"files": []}, "outer": {"argv": None, "cwd": None},
                      "source": None, "tool": None, "selection": {"selected_in_argv_order": None},
                      "capture_finished": None, "errors": []}
        raw = {"combined": snapshot(log, "combined.bin"), "junit": snapshot(junit, "junit.bin")}
        roots = set(before["candidate_log_roots"])
        active_paths = set()
        records = []
        locators = []
        prefix = b"OMP_BROWSER_DIAGNOSTIC "
        # Only discover diagnostic metadata/locators. Do not parse headers,
        # assertions, failures, summaries or any JUnit byte.
        def discover_locator(locator, raw_range, route):
            locators.append({"raw_range": raw_range, "route": route, "locator": locator})
            if not isinstance(locator, dict):
                error("diagnostic locator", route, "missing/non-object locator")
                return
            for field in ("tmpdir", "logsDir", "currentLogFile", "ompLogLevel"):
                if field not in locator or (locator[field] is not None and not isinstance(locator[field], str)):
                    error("diagnostic locator", route, "missing/invalid " + field)
            for field in ("logsDir", "currentLogFile"):
                path = locator.get(field)
                if path is None:
                    continue
                if not isinstance(path, str) or not os.path.isabs(path):
                    error("diagnostic locator", route, "non-absolute " + field)
                elif field == "logsDir":
                    roots.add(path)
                else:
                    active_paths.add(path)
                    roots.add(os.path.dirname(path))

        try:
            with open(os.path.join(destination, "combined.bin"), "rb") as source:
                offset = 0
                for line in source:
                    position = line.find(prefix)
                    if position >= 0:
                        item = {"raw_range": [offset + position, offset + len(line)], "record": None}
                        if position != 0 or not line.endswith(b"\n"):
                            item["framing_error"] = error("diagnostic framing", log, "non-line-start or unterminated record")
                        try:
                            record = json.loads(line[position + len(prefix):], object_pairs_hook=diagnostic_object,
                                                parse_constant=invalid_json_constant)
                            if not isinstance(record, dict) or record.get("schema") != "infra8093-browser-diagnostic/v1":
                                raise ValueError("unknown diagnostic object/schema")
                            item["record"] = record
                            discover_locator(record.get("locator"), item["raw_range"], "receiver")
                            if "previousLocator" in record:
                                if record["previousLocator"] is None:
                                    locators.append({"raw_range": item["raw_range"], "route": "previous-receiver", "locator": None})
                                else:
                                    discover_locator(record["previousLocator"], item["raw_range"], "previous-receiver")
                            origin = record.get("browserDiagnostic")
                            if origin is not None and origin != {"$type": "undefined"}:
                                if not isinstance(origin, dict):
                                    raise ValueError("non-object browserDiagnostic")
                                discover_locator(origin.get("locator"), item["raw_range"], "origin")
                                for index, delivery in enumerate(origin.get("deliveries", [])):
                                    if not isinstance(delivery, dict):
                                        raise ValueError("non-object typed delivery")
                                    discover_locator(delivery.get("locator"), item["raw_range"], f"typed-delivery-{index}")
                        except Exception as exception:
                            item["error"] = error("diagnostic JSON", log, exception)
                        records.append(item)
                    offset += len(line)
        except Exception as exception:
            error("diagnostic discovery", log, exception)
        central = log_snapshot(roots, active_paths, "after")
        previous = {}
        for item in before["central_before"]["files"]:
            if item.get("opened") and item["complete_at_snapshot"]:
                identity = (item["opened"]["device"], item["opened"]["inode"])
                previous.setdefault(identity, []).append(item)
        for item in central["files"]:
            item["invocation_byte_ownership"] = "unknown; shared log bytes are not exclusively owned by this invocation"
            item["preexisting_prefixes"] = []
            opened = item.get("opened")
            if not opened or not item["complete_at_snapshot"]:
                continue
            for old in previous.get((opened["device"], opened["inode"]), []):
                length = old["opened"]["size"]
                if length == item.get("copied_bytes"):
                    prefix_digest, remaining = item["sha256"], 0
                else:
                    prefix_digest, remaining, _, _ = sha256_range(os.path.join(destination, item["copy"]), length)
                same = remaining == 0 and prefix_digest == old["sha256"]
                item["preexisting_prefixes"].append({
                    "before_copy": old["copy"], "before_path": old["path"], "range": [0, length],
                    "prefix_matches": same, "observed_prefix_sha256": prefix_digest,
                    "candidate_new_range": [length, opened["size"]] if same else None,
                    "ownership": "capture-window candidate only; not exclusive invocation attribution"})
        receiver_streams = {}
        origin_streams = {}
        typed_receiver_streams = {}
        episodes = []

        def counter(value, field, path):
            if type(value) is not int or value < 0:
                error("diagnostic counter", path, "missing/invalid " + field)
                return
            if value != 0:
                error("diagnostic counter", path, field + "=" + str(value))

        for item in records:
            record = item["record"]
            if record is None or "error" in item:
                continue
            receiver = record.get("receiver")
            if not isinstance(receiver, dict) or not isinstance(receiver.get("stream"), str):
                error("receiver stream", log, "missing receiver identity")
                continue
            stream_id = receiver["stream"]
            stream = receiver_streams.setdefault(stream_id, {
                "identity": receiver, "observed_deliveries": [], "starts": [], "registrations": [], "terminals": []})
            if stream["identity"] != receiver:
                error("receiver stream", stream_id, "identity changed")
            sequence = record.get("deliverySequence")
            previous_sequence = len(stream["observed_deliveries"])
            if type(sequence) is not int or sequence != previous_sequence + 1:
                error("receiver sequence", stream_id, "expected " + str(previous_sequence + 1) + "; observed " + str(sequence))
            observation = {"deliverySequence": sequence, "raw_range": item["raw_range"], "kind": record.get("kind")}
            stream["observed_deliveries"].append(observation)
            for field in ("failedWrites", "failedSerializations"):
                counter(record.get(field), field, stream_id)
            kind = record.get("kind")
            if kind == "start":
                stream["starts"].append(observation)
                if sequence != 1:
                    error("receiver start", stream_id, "start is not delivery 1")
            elif kind == "registered":
                observation["sinkRegistered"] = record.get("sinkRegistered")
                stream["registrations"].append(observation)
                if record.get("sinkRegistered") is not True:
                    error("receiver registration", stream_id, "sinkRegistered is not true")
            elif kind == "terminal":
                observation["sinkDisposed"] = record.get("sinkDisposed")
                stream["terminals"].append(observation)
                if record.get("lastDeliverySequence") != previous_sequence or record.get("sinkDisposed") is not True:
                    error("receiver terminal", stream_id, "last delivery/disposal incomplete")
            elif kind == "registration-error":
                error("receiver registration", stream_id, "captured registration-error")
            origin = record.get("origin")
            origin_sequence = record.get("originSequence")
            diagnostic = record.get("browserDiagnostic")
            if not isinstance(diagnostic, dict) or diagnostic == {"$type": "undefined"}:
                if origin is not None or origin_sequence is not None:
                    error("origin metadata", stream_id, "origin without browserDiagnostic")
                continue
            if not isinstance(origin, dict) or not isinstance(origin.get("stream"), str) or type(origin_sequence) is not int:
                error("origin metadata", stream_id, "missing origin identity/sequence")
                continue
            origin_id = origin["stream"]
            origin_stream = origin_streams.setdefault(origin_id, {"identity": origin, "sequences": {},
                                                                 "expected_final_sequence": None})
            if origin_stream["identity"] != origin or diagnostic.get("origin") != origin:
                error("origin identity", origin_id, "origin identity mismatch")
            if diagnostic.get("sequence") != origin_sequence or diagnostic.get("streamStart") is not (origin_sequence == 1):
                error("origin sequence", origin_id, "sequence/start mismatch")
            counter(diagnostic.get("diagnosticFailures"), "diagnosticFailures", origin_id)
            deliveries = origin_stream["sequences"].setdefault(origin_sequence, [])
            if any(delivery["receiver"] == stream_id for delivery in deliveries):
                error("origin delivery", origin_id, "duplicate origin sequence in receiver stream")
            deliveries.append({"receiver": stream_id, "deliverySequence": sequence, "raw_range": item["raw_range"]})
            for delivery in diagnostic.get("deliveries", []):
                if not isinstance(delivery, dict):
                    error("typed delivery", origin_id, "non-object delivery")
                    continue
                counter(delivery.get("diagnosticFailures"), "diagnosticFailures", origin_id)
                hop = delivery.get("receiver")
                hop_sequence = delivery.get("deliverySequence")
                if not isinstance(hop, dict) or not isinstance(hop.get("stream"), str) or type(hop_sequence) is not int:
                    error("typed delivery", origin_id, "missing receiver identity/sequence")
                    continue
                hop_id = hop["stream"]
                hop_stream = typed_receiver_streams.setdefault(hop_id, {"identity": hop, "sequences": {},
                                                                        "expected_final_sequence": None})
                if hop_stream["identity"] != hop:
                    error("typed receiver identity", hop_id, "identity changed")
                hop_deliveries = hop_stream["sequences"].setdefault(hop_sequence, [])
                if any(value["origin"] != origin_id or value["originSequence"] != origin_sequence for value in hop_deliveries):
                    error("typed receiver sequence", hop_id, "one delivery sequence names different origin events")
                hop_deliveries.append({"origin": origin_id, "originSequence": origin_sequence, "raw_range": item["raw_range"]})
            episodes.append({"origin": origin_id, "originSequence": origin_sequence,
                             "episode": diagnostic.get("episode"), "kind": diagnostic.get("kind"),
                             "raw_range": item["raw_range"]})
        for stream_id, stream in receiver_streams.items():
            stream["expected_first_delivery"] = 1
            if len(stream["starts"]) != 1 or len(stream["registrations"]) != 1 or len(stream["terminals"]) != 1:
                error("receiver boundaries", stream_id, "requires exactly one start, registration and terminal")
            elif stream["observed_deliveries"][-1]["kind"] != "terminal":
                error("receiver boundaries", stream_id, "deliveries after terminal")
        for stream_id, stream in list(origin_streams.items()) + list(typed_receiver_streams.items()):
            observed = sorted(stream["sequences"])
            stream["observed_sequence_segments"] = []
            for sequence in observed:
                segments = stream["observed_sequence_segments"]
                if segments and segments[-1][1] + 1 == sequence:
                    segments[-1][1] = sequence
                else:
                    segments.append([sequence, sequence])
            if not observed or observed[0] != 1 or len(stream["observed_sequence_segments"]) != 1:
                error("origin/typed sequence", stream_id, "missing first sequence or observed sequence gap")
        expected_owners = [path for path in before["selection"]["selected_in_argv_order"] or [] if path in (
            "./test/tools/browser-tab-worker-startup.test.ts", "./test/tools/browser-implicit-roles.test.ts",
            "./test/eval/browser-prelude-facade.test.ts")]
        owner_paths_with_boundaries = set()
        for stream in receiver_streams.values():
            file = stream["identity"].get("file")
            if not isinstance(file, str):
                continue
            if file.startswith("file://"):
                file = urllib.parse.unquote(urllib.parse.urlparse(file).path)
            file = os.path.normpath(os.path.join(cwd, file))
            if (len(stream["starts"]) == 1 and len(stream["registrations"]) == 1
                    and stream["registrations"][0].get("sinkRegistered") is True
                    and len(stream["terminals"]) == 1 and stream["terminals"][0].get("sinkDisposed") is True):
                owner_paths_with_boundaries.add(file)
        expected_owner_paths = [os.path.normpath(os.path.join(cwd, path)) for path in expected_owners]
        matched_owners = [path for path in expected_owner_paths if path in owner_paths_with_boundaries]
        missing_owners = [path for path in expected_owner_paths if path not in owner_paths_with_boundaries]
        before_ids = set(previous)
        after_ids = {(item["opened"]["device"], item["opened"]["inode"])
                     for item in central["files"] if item.get("opened")}
        no_longer_observed = [item for identity in before_ids - after_ids for item in previous[identity]]
        retained_shell_errors = shell_errors()
        stream_operations = {
            "diagnostic framing", "diagnostic JSON", "diagnostic discovery", "diagnostic locator", "diagnostic counter",
            "receiver stream", "receiver sequence", "receiver start", "receiver registration", "receiver terminal",
            "receiver boundaries", "origin metadata", "origin identity", "origin sequence", "origin delivery",
            "typed delivery", "typed receiver identity", "typed receiver sequence", "origin/typed sequence",
        }
        # Conditions that need the real parser, source/stream contract or outer
        # receipt stay unknown. Silence never means an episode was unentered.
        conditions = {
            "outer_argv_cwd": before["outer"]["argv"] is not None and before["outer"]["cwd"] is not None,
            "source_tool_bindings": None if (before["source"] and before["source"].get("head")
                                             and before["tool"] and before["tool"].get("head")) else False,
            "combined_snapshot": raw["combined"]["complete_at_snapshot"],
            "junit_production_freshness_and_validity": None,
            "junit_snapshot": raw["junit"]["complete_at_snapshot"],
            "retention_operations": not before["errors"] and not errors,
            "shell_retention_errors": not before.get("shell_retention_errors") and not retained_shell_errors,
            "central_snapshots_stable": all(item["complete_at_snapshot"] for item in
                                            before["central_before"]["files"] + central["files"]),
            "diagnostic_receiver_streams_observed": not missing_owners if expected_owners else None,
            "selected_inventory": before["selection"]["selected_in_argv_order"] is not None,
            "all_first_attempts_and_existing_retries": None,
            "actual_bun_header_order": None,
            "reached_gate_probe_recovery_starts_and_terminals": None,
            "shared_browser_process_realm_worker_probe_handle_identity": None,
            "recycle_warning_and_available_caught_error_when_reached": None,
            "origin_receiver_sequences_terminals_disposal": False if any(e["operation"] in stream_operations for e in errors) else None,
            "locator_history_and_all_relevant_rotations": None,
            "fd2_route_and_writer_quiescence": None,
            "earlier_terminal_for_each_claimed_prevented_path": None,
        }
        manifest = {
            "schema": before["schema"], "invocation": before["invocation"], "before": "before.jsonl",
            "capture_started": started,
            "wrapper": {"exit": int(sys.argv[15]), "direct_bun_exit": None,
                        "status_scope": "original cd-and-timeout subshell",
                        "timeout_exit": None, "timeout_exit_reason": "no independent timeout wait status",
                        "direct_bun_exit_reason": "unchanged timeout/env invocation exposes no independent Bun wait status",
                        "timeout_cause": "unknown; status alone is not a cause"},
            "raw": raw, "stream_scope": {"combined": "full [0,size) snapshot when complete_at_snapshot is true",
                                        "separate_stdout": "unavailable", "separate_stderr": "unavailable",
                                        "writer_quiescence": "unknown"},
            "bun_header_order": "preserved byte-for-byte in combined.bin; not parsed by retention",
            "diagnostic_records": records, "locator_history_in_raw_order": locators,
            "expected_owner_boundaries": {"selected_files": expected_owners,
                                          "matched_owners": matched_owners, "missing_owners": missing_owners,
                                          "each_requires": ["start", "registered", "terminal with sinkDisposed=true"],
                                          "unobserved_owner_reachability": "unknown"},
            "receiver_streams": receiver_streams, "origin_streams": origin_streams,
            "typed_receiver_streams": typed_receiver_streams,
            "episode_observations_in_raw_order": episodes,
            "wrapper_time_window": {"after_before_capture": before["capture_finished"], "before_after_capture": started,
                                    "meaning": "outer clock bounds, not an independently observed process lifetime"},
            "central_after": central,
            "before_inodes_not_observed_after": no_longer_observed,
            "late_discovered_log_roots": sorted(roots - set(before["candidate_log_roots"])),
            "ownership_limits": "new paths/inodes and appended ranges are candidates only; inode reuse, truncation and concurrent writers remain possible",
            "rotation_limits": "endpoint snapshots cannot prove absence of intermediate, deleted, redirected or unflushed bytes",
            "essential_capture": {"all_of": conditions, "complete": all(value is True for value in conditions.values()),
                                  "missing_or_unassessed": [key for key, value in conditions.items() if value is not True]},
            "interpretation": "not performed; use separately bound capture-and-reproduction-contract.json",
            "prevented_paths": "not inferred; requires explicit earlier-terminal evidence",
            "errors": errors,
            "shell_retention_errors": retained_shell_errors,
            "capture_finished": {"wall_ns": time.time_ns(), "monotonic_ns": time.monotonic_ns()},
            "lifecycle": "post-invocation snapshot before original HOME cleanup and before any existing retry",
        }
        write_json("manifest.jsonl", manifest)
except Exception as exception:
    failure = error("capture helper", destination, exception)
    try:
        write_json(stage + "-failure.jsonl", {"errors": errors, "failure": failure})
    except Exception as write_exception:
        print("browser diagnostic capture record failed:", repr(write_exception), file=sys.stderr)
    print("browser diagnostic retention incomplete:", repr(exception), file=sys.stderr)
    sys.exit(1)
PY
}

# HOME-backed tracked fixtures must stay outside temp roots, which product privacy excludes.
# Keep each invocation's disposable HOME in job-owned $SC, outside uploaded $SC/res.
bunrun() { # <dir> <bound seconds> <JUnit report> <log> <bun test args...>: one `bun test`; returns its exit
	local dir=$1 bound=$2 junit=$3 log=$4 home rc capture
	shift 4
	home=$(mktemp -d "$SC/home.XXXXXXXXXX")
	capture=
	if mkdir -p "$SC/res/capture"; then
		capture=$(mktemp -d "$SC/res/capture/${log##*/}.XXXXXXXXXX") || capture_error directory "$?"
	else
		capture_error directory "$?"
	fi
	if [ -n "$capture" ]; then
		if [ "${row-}" = ts-ca ]; then
			printf '%s\0' "${files[@]}" > "$capture/shard-all.nul" || capture_error inventory "$?"
			printf '%s\0' "${mine[@]}" > "$capture/shard-selected.nul" || capture_error inventory "$?"
		fi
		capture_invocation before unknown "$@" || capture_error before "$?"
	fi
	(cd "$SC_TREE/$dir" && timeout -k 10 "$bound" env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
		OMP_TEST_TIMEOUT="$omp_timeout" ${chrome_env[@]+"${chrome_env[@]}"} \
		"$bun" test --timeout="$((omp_timeout * 1000))" --reporter=junit --reporter-outfile="$junit" "$@" < /dev/null) > "$log" 2>&1
	rc=$?
	if [ -n "$capture" ]; then
		capture_invocation after "$rc" "$@" || capture_error after "$?"
	fi
	rm -rf "${home:?}"
	return "$rc"
}

case $mode in
webmcp-probe)
	# A diagnostic, not a unit: test/tools/browser-webmcp.test.ts against the runner's own
	# google-chrome and against the pinned Chrome for Testing, each in a fresh HOME.
	for exe in "$(command -v google-chrome || true)" "${PUPPETEER_EXECUTABLE_PATH:-}"; do
		[ -n "$exe" ] || continue
		home=$(mktemp -d "$SC/home.XXXXXXXXXX")
		out=$( (cd "$SC_TREE/packages/coding-agent" && timeout -k 10 600 env -i PATH="$(dirname "$bun"):/usr/bin:/bin" HOME="$home" \
			OMP_TEST_TIMEOUT="$omp_timeout" PUPPETEER_EXECUTABLE_PATH="$exe" \
			"$bun" test --timeout="$((omp_timeout * 1000))" ./test/tools/browser-webmcp.test.ts < /dev/null) 2>&1)
		rm -rf "${home:?}"
		echo "WEBMCP $("$exe" --version) ($exe): $(printf '%s\n' "$out" | grep -E '^ *[0-9]+ (pass|fail)$' | tr -s ' \n' ' ')"
		printf '%s\n' "$out" | grep -m 3 -E 'does not expose WebMCP|no native WebMCP|cannot invoke' || true
	done
	;;
small)
	while IFS=$'\t' read -r -a f; do
		one ts-small "${f[0]}" "${f[1]}" "${f[2]}" "${f[@]:3}"
	done < <(python3 "$tool/sc.py" ts-small)
	;;
ca)
	shard=$2
	mapfile -t files < <(cd "$SC_TREE/packages/coding-agent" && find test -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) | LC_ALL=C sort)
	mine=()
	for i in "${!files[@]}"; do
		[ $((i % SC_CA_SHARDS + 1)) = "$shard" ] && mine+=("./${files[$i]}")
	done
	echo "SHARD coding-agent $shard/$SC_CA_SHARDS: ${#mine[@]} of ${#files[@]} files"
	[ "${#mine[@]}" -gt 0 ] || { echo "::error::no coding-agent test file in this shard"; exit 1; }
	one ts-ca "shard $shard/$SC_CA_SHARDS" packages/coding-agent 3000 --isolate "${mine[@]}"
	;;
checkts)
	s=$(date +%s)
	(cd "$SC_TREE" && timeout -k 10 2400 "$bun" run check:ts) > "$SC/res/logs/checkts.log" 2>&1 < /dev/null
	rc=$?
	python3 "$tool/sc.py" plain "$rc" "$(($(date +%s) - s))" checkts check:ts "$SC/res/logs/checkts.log" > "$SC/res/checkts.json"
	echo "CHECKTS exit=$rc"
	tail -n 40 "$SC/res/logs/checkts.log"
	;;
*)
	echo "usage: ts.sh small | ca SHARD | checkts" >&2
	exit 2
	;;
esac
exit 0
