# Session store measurement harness

Measures what Oh My Pi's SQL session store (`session.storage: sql`, PostgreSQL) costs at start-up, for any
build given as a source tree, on a seeded fixture that every run copies. Run it once against a base tree and
once against a head tree on the same fixture, then turn both outputs into one Markdown table.

Each start reports:

- **Round trips:** a counting TCP proxy between Oh My Pi and PostgreSQL counts the server's ReadyForQuery
  messages (one per round trip) and the client's protocol messages, per connection and in total, and the
  rows each statement returned. It counts statements two ways: one per execute and per simple query (as the
  server log records them), and one per CommandComplete, each statement of a multi-statement simple query
  apart, as `pg_stat_statements` counts calls; the start also reads `pg_stat_statements` for its database
  (its stale entries of dropped run databases emptied first; "not measured" if the server evicted entries
  during the start).
- **Statements:** the run's database logs every statement (`log_statement = 'all'`, set on that database
  alone); the server log is cut by byte offset around the start and its statements are classified
  (`classify.ts`): whole-table loads of `omp_session_files`, range, list (`path = ANY(…)`, `IN`) and keyed
  reads of it, keyed reads of `omp_session_files_ids`, slice, chunk and full reads of a session's parts by
  whose file they read (the opened session and its subagents, the role directory's files with no id in
  their names, the role's other sessions, other projects' sessions), `byte_len IS NULL` statements, lease
  and fence statements, and the total. The proxy classifies the same statements; without `--server-log`
  the report takes the proxy's classes.
- **Rows by directory:** the proxy decodes the `path` column of every row that a read of `omp_session_files`
  returns, and of every row a read of `omp_session_files_ids` returns, and counts the session rows by
  owner: the role's own directory and below, a path the id table named earlier in the start, any other. A
  row whose result has no `path` column (`SELECT byte_len … WHERE path = $1 FOR UPDATE`) is counted by the
  statement's bound `path = $n` value; a row neither gives a path for is counted as unattributed.
- **Id-table reads:** the `EXPLAIN` of each distinct read of `omp_session_files_ids` the start made, run
  after it with the values it used.
- **Scans:** `pg_stat_user_tables` (`seq_scan`, `seq_tup_read`, `idx_scan`, `idx_tup_fetch`, row changes)
  for the store's tables and `pg_stat_user_indexes` per index, before and after, read once the process and
  its connections are gone.
- **In-memory calls:** `preload.ts`, a `bun --preload` script, counts the store's calls in the process:
  `refresh()` with and without a scope argument, whole-table and scoped loads with their rows and their
  callers, every `listFilesSync` / `listDirsSync` / `listAllSync` call with its directory, pattern and the
  index keys it visited, walks of the sessions root, `existsSync` / `statSync` calls by directory. The keys a
  listing visits are the items every `Map` and `Set` iterator gives while the listing call is open, less the
  collections the listing fills itself (empty at their first `set` or `add` in the call: its results),
  whatever code walks them; a collection that held items when the listing wrote it keeps its walk. The
  counting iterator is a real `Iterator` (`index.keys().filter(…)` works inside a listing). As a cross-check, a Bun plugin
  appends a few lines to three session modules as they load, so the per-key helpers the listings of this code
  base call (`childKeyName`, `childDirNames`) count their keys too (`keysVisitedByHelpers`); no file of the
  tree changes.
- **The session it opened:** from RPC `get_state`, whether it is the right one, whether the start answered
  that the session is not found, exit code, timings and peak RSS.
- **Areas:** each row of `omp_session_files` the proxy decodes, and each part or slice read by its path,
  also falls in one area, in this order: `roleTree` (the role's own directory and below), `idNamed` (a
  path a read of `omp_session_files_ids` returned in the start), `openedSubdir` (under the opened session's
  subdirectory, its file's path without `.jsonl`, any depth: its subagents, nested ones and advisors),
  `other` (anything else; a check of a scoped store wants 0 here) and `unattributed` (no path to read). A
  session opened in the role's directory has its subdirectory in `roleTree`. The JSON holds them in
  `phases.<phase>.rows` and in `partReadsByArea` and `phases.<phase>.partReadsByArea` of `proxyStatements`
  and `statementLog`; `classify.ts`'s `classifyArea` decides them, and
  `test/session-store-harness-classify.test.ts` tests it.
- **Up to the turn and during it:** the turn begins when the mock provider receives its first model
  request. At that moment the driver marks the proxy (each statement sent from then on is the turn's), notes
  the server log's size (the log slice is read in two parts at that offset) and the proxy's counts. The
  in-memory counters split in the process itself: the preload wraps `fetch`, and as the first
  chat-completions request to the mock provider (`$OMP_STORE_HARNESS_MOCK_URL`, which the driver sets) is
  made, before it leaves, it copies the counters once (`beforeTurn` in its dump), so a store call after the
  request, however soon, is the turn's. `phases` in the JSON then holds, for `upToTurn` and `duringTurn`:
  round trips, rows by area, in-memory counts, and the sequential scans the phase's statements planned. `turn`
  says when the turn began. A count of the turn with no mark reads "not measured".

  **The limit of the split:** the process copies its in-memory counters when it makes the request; the proxy
  and the log split when the mock receives it, a few milliseconds later. A statement the process sends in that
  gap is counted before the turn, though it came after the process's own mark. A check that allows more during
  the turn than before it (reads of the opened session's subdirectory) can only see such a read as worse, never
  better. In the other direction, a statement the process issued before the request but that reaches the proxy
  after the mock's receipt is counted during the turn, as the wire orders it.

- **Planned sequential scans** (`phases.<phase>.plannedSeqScans`, `seq-scans.ts`): each distinct statement on
  a store table is prepared with the parameter types of its client's Parse message and planned by `EXPLAIN
EXECUTE` with the values of its first run, or by its generic plan when a value was binary or that fails; the
  scans of that plan times its runs in the phase, a parallel scan counted once in the leader and once per
  planned worker, as the server counts it. A plan made once can disagree with what the server ran (a run
  whose values give another plan, a scan repeated inside a loop or a subplan), so per table the planned scans
  of both phases are compared with the server's `seq_scan` delta over the start (`scans`). Even a sum that
  matches does not prove the split, since errors in the two phases can cancel (planned 0 / 4 where the server
  ran 3 / 1). So a phase shows a number only for a table the server did not scan: every statement naming it
  was planned, the planned sum equals the delta, and the delta is 0, so each phase shows 0. Each phase reads
  "not measured" if the delta is positive, the planned sum does not match, the server gave no row, or a
  statement failed to plan or had unplanned runs. `seqScanPlans.check` holds, per table, the planned sum (or
  `"unknown"` when a statement naming the table had no plan or runs were left unplanned), the server's delta,
  whether they match, and on a mismatch the statements naming the table with their runs by phase and the
  scans their plan makes per run. The server's delta in `scans` is the number a check uses for the whole
  start. `seqScanPlans` also says how many statements were planned, how many by their generic plan, how many
  failed (with samples) and how many runs no plan covers, and lists the first statements whose plan scans a
  store table (`scanning`).

A count with no source reads `"not measured"` in the JSON and the report, never 0; an in-memory count whose
hook the preload did not find in the build (a renamed class, method or helper) does too, and the JSON lists
the hooks it installed and those it missed (`memory.hooks`, `memory.missingHooks`). The `task` subagent of a
start runs in the parent's process, so its store calls are **counted with the parent's**; the directory
breakdowns (`opened`) show the calls on its files.

## What it needs

- A PostgreSQL 16 or later of your own, reached over TCP at `127.0.0.1` or `localhost`, with a login that may
  create databases and set `log_statement` on them (a superuser), and the `en_US.UTF-8` locale available to
  the server. Every database is made with `LOCALE_PROVIDER libc LC_COLLATE 'en_US.UTF-8' LC_CTYPE
'en_US.UTF-8'`, where `'a/b' < 'a0'` is false, as on a live store.
- For the statement counts: the server's log as a file (`--server-log`), with `[%p]` in `log_line_prefix`,
  and preferably `db=%d` too (`%m [%p] db=%d `).
- Each source tree with `bun install` done and its native addon in place. A build is started from source:
  `bun <tree>/packages/coding-agent/src/cli.ts`.
- `TMPDIR` pointing where the fixture's directory, run directories and HOMEs may go.

The harness refuses an admin DSN whose host is not `127.0.0.1` or `localhost`, and, when
`$OMP_SESSION_SQL_DSN_FILE` is set, one equal to its contents or leading to the same server (host and port,
with `localhost`, `127.0.0.1` and `::1` taken as one host). It drops only databases that hold its marker
table `omp_harness_fixture` (every database it makes holds it from its first statement on) and refuses any
other by name; it removes only fixture directories it made (`$TMPDIR/omp-store-fx-*`).
Every process it starts gets a clean environment, as `env -i` would give it: `PATH`, its own `HOME` and
XDG directories, `TMPDIR`, and `OMP_SESSION_STORAGE=sql` with an `OMP_SESSION_SQL_DSN_FILE` it writes itself.

Run the commands from this directory. In the examples:

```sh
ADMIN=postgres://user@127.0.0.1:5432/postgres
LOG=/path/to/server.log
```

## Build a fixture: `seed`

```sh
# Small, to try things out:
bun cli.ts seed --tree <head tree> --admin-dsn "$ADMIN" --fixture omp_harness_fx_small \
  --rows 2500 --dirs 30 --role-sessions 40 --later-schema
# Full:
bun cli.ts seed --tree <head tree> --admin-dsn "$ADMIN" --fixture omp_harness_fx_full \
  --rows 190500 --dirs 2100 --role-sessions 300 --later-schema
```

The fixture is a database marked `IS_TEMPLATE`, plus a directory `$TMPDIR/omp-store-fx-XXXXXX` holding the
HOME the stored paths name and the project directories (`work/role-project`, `work/other-project`). Each run
copies the database (`CREATE DATABASE … TEMPLATE … STRATEGY FILE_COPY`), so every start begins from the same
rows. `--replace` drops an earlier fixture of that name and its directory first. It holds:

- Tables made by the seeding tree's own `SqlSessionStorage.create({ createTable: true })`.
- The role's project directory (the cwd of every start): `--role-sessions` sessions written through the
  store API as the session manager writes them (a full write of the title slot and header, a batch, then one
  part per appended line), each with one or two subagent files (`<stem>/<Agent>.jsonl`, some nested), some
  with an advisor file and a blob reference, and one `current.jsonl`, a session whose id no file name holds.
  Another project directory with 20 such sessions, whose cwd exists, for the cross-project resume.
- `--dirs` generated project directories (`--srv-work-orgN-project-NNNNN--`), filled in SQL up to `--rows`
  rows in all: sessions named `<ISO time with : and . as ->_<uuid>.jsonl`, subagent and advisor files, a
  `current.jsonl` in every third directory, blobs and references. Each file's row holds no content and its
  `byte_len`; its parts hold the title slot and header, a batch, and one appended line each.
- With `--later-schema`, exactly these statements, and the id table filled with one row per file whose
  session header names an id (the id in lower case, read from the header):

   ```sql
   CREATE TABLE IF NOT EXISTS public.omp_session_files_ids (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)
   CREATE INDEX IF NOT EXISTS omp_session_files_sid ON public.omp_session_files_ids (session_id)
   CREATE INDEX IF NOT EXISTS omp_session_files_cpath ON public.omp_session_files (path COLLATE "C")
   CREATE INDEX IF NOT EXISTS omp_session_files_ppath ON public.omp_session_files_parts (path COLLATE "C")
   ```

   `--skip ids|sid|cpath|ppath` (repeatable) leaves one out, for checks that need a schema without it.

- A table `omp_harness_fixture` describing the fixture (its directory, the ids the cases open, its counts).

It prints the fixture's description as one JSON line.

## One start: `start`; every case: `run`

```sh
bun cli.ts start --tree <base tree> --label base --admin-dsn "$ADMIN" --fixture omp_harness_fx_small \
  --case new-id --server-log "$LOG"
bun cli.ts run --tree <base tree> --label base --admin-dsn "$ADMIN" --fixture omp_harness_fx_full \
  --server-log "$LOG" --out base.jsonl
bun cli.ts run --tree <head tree> --label head --admin-dsn "$ADMIN" --fixture omp_harness_fx_full \
  --server-log "$LOG" --out head.jsonl
```

Each start runs `bun --preload preload.ts <tree>/packages/coding-agent/src/cli.ts --mode rpc --model
harness/harness-model --no-extensions --no-skills --no-rules --no-lsp <case flags>` in the role project's
directory, against a mock OpenAI-compatible provider (`mock-provider.ts`, set up through `models.yml` in the
fixture's HOME) whose first answer calls the `task` tool so that one subagent runs, then answers "done". It
sends one prompt over RPC, waits until the session is settled, closes stdin and waits for the exit. Cases
(`run` takes `--cases a,b`; the default is the first five):

| Case                   | Flags                                                       | Environment               |
| ---------------------- | ----------------------------------------------------------- | ------------------------- |
| `new-id`               | `--session-id <new id>`                                     |                           |
| `resume-stored`        | `--resume <id of a session in the role directory>`          | `OMP_SESSION_EXCLUSIVE=1` |
| `session-id-stored`    | `--session-id <that id>`                                    |                           |
| `resume-other-project` | `--resume <id of a session in another project's directory>` | `OMP_SESSION_EXCLUSIVE=1` |
| `session-id-current`   | `--session-id <id the role's current.jsonl holds>`          |                           |
| `resume-current`       | `--resume <that id>`                                        | `OMP_SESSION_EXCLUSIVE=1` |

Each start prints one JSON line: `build`, `fixture`, `case`, `flags`, `env`, `requested`, `opened`,
`rightSession`, `notFound`, `exitCode`, `timing`, `peakRssMb`, `mock`, `roundTrips`, `proxyStatements`
(the proxy's classes, with rows), `statementLog` (the server log's), `sessionRows`, `idsExplain`, `scans`,
`indexes`, `memory`, and the split at the turn: `turn`, `phases` and `seqScanPlans`. A start whose
process grows past `--max-rss-mb` (default 2500) or runs past `--timeout` seconds (default 1800) is killed and
says so. Run one start at a time per fixture: a start takes a lock file in the fixture's directory. `--keep`
keeps the run database and run directory for inspection.

## Actual recent-session CLI and RPC: `recent`

`recent` measures c-keyed-ops(3) through the product, not by calling its selector:

- `--continue`: the window starts before launching the normal CLI in RPC mode and ends after its
  `ready` frame and the response to `get_state`.
- `open_session`: a second normal CLI starts with an empty `--session-dir`, in the same cwd. After
  `ready` and the existing 12-second statistics settle, the window covers the real request through its
  response.

Each surface copies the existing seeded template independently. `--state` is the existing consumer
fixture receipt, with `sessionsRoot`, `agentDir`, `seededTemplate`, `headRevision`, successful `steps`,
and the harness `meta` (including `dir` and `home`). The command does not seed or change that
template. Its `--bl-k3--` directory must contain the original 30 session files, ordered by modification
time, with sessions 29 and 28 empty and session 27 selected and recording a cwd.
`recentFixture(sessionsRoot)` describes those unchanged names. Bind the receipt and template to the same
fixture before launching.

Run this through the deployment's existing isolated measurement route, after its fixture setup:

```sh
bun --preload "$NATIVE_OBSERVER" "$HARNESS/cli.ts" recent \
  --tree "$TREE" --label "$LABEL" --admin-dsn "$ADMIN" \
  --state "$STATE" --server-log "$LOG" \
  --expect optimized --out "$OUT"
```

`HARNESS` is this directory in the repaired source. `TREE` is the source tree to measure, independently
of the harness tree. Use the same harness, original fixture receipt and template for the frozen source
and repaired source, with a different output name for each. Both CLIs start in the cwd session 27's
header records: RPC `open_session` answers `cancelled` for a session that records another cwd than the
process's. `--cwd` names another start directory; each record holds the `cwd` it used. The normal harness
DSN refusals and fixture lock apply. `--timeout` defaults to 1800 seconds; `--keep` retains the copied
databases and run directories. Both surfaces are recorded before an assessment failure exits with code 2.

The native observer is the existing external route's preload, not a new observer. It must propagate
itself into `Bun.spawn` children despite `cleanEnv`. Bind the target source archive/seal and its matched
native path, SHA-256 and version in that route. Verify the two actual `packages/coding-agent/src/cli.ts`
children, their PIDs and nonempty matched native-load receipts. The harness host need not load a native.
Do not reuse a verifier's old expectation of nine CLI children and three seance children: this command
launches only the two recent-session CLI children. `build.revision` uses the existing tree-metadata
helper; the external source seal, not that short revision, binds edits in a working copy.

### Units and retained costs

Before starting the counting proxy or launching a measured child, `recent` runs an explicit
precondition phase on a direct connection to the copied run database. It reads the seeded directory's
rows and each file's row content and ordered parts (`omp_session_files` and `omp_session_files_parts`)
and verifies that the directory holds the exact 30 fixture paths in strictly decreasing modification-time
order, each with contiguous bytes matching `byte_len` and a valid session header naming its expected ID,
with zero messages in sessions 29 and 28, at least one message in session 27, and a cwd in session 27's
header, where the children start. The observed files are retained under `precondition` beside the bound
fixture `receipt`, rather than authored constants. If the precondition fails, the child is not launched
(`launched: false`) and the command fails.

The optimized assertion requires one range read whose **actual lower and upper bounds** are
`D/` and `D0` (where `D` is the seeded directory), returning **30 metadata rows** in one completion with
no error; no whole metadata load; no unattributed range read; no other range read whose bounds cover any
seeded session file; exactly the three distinct candidate **session files** 29, 28 and 27, first read
newest-first; and the selected session's real ID/path. The RPC response must also report `resumed: true`
and `cancelled: false`. There is no budget for the number of content SQL statements. Re-reading the
selected file while opening or claiming it is another statement, not another session file.

`sessionRangeRead` keeps its existing broad meaning. Its count is not a directory-read count.
`classifySessionRange` adds an independent classification from the statement's bound range:
`seededDirectory`, the selected session's `__advisor` prefix, `otherRange`, or `unattributedRange`.
Only a query with exactly one `path >= $n` and one `path < $n` bound (and no `OR`, `BETWEEN`, `LIKE`,
extra comparison, binary placeholder, or truncated bound) is attributed; ambiguous or multi-bound ranges
are reported as `unattributedRange` with a `reason` and fail closed in optimized assessment.
The advisor range ends at the prefix successor (`__advisos`), not the directory's upper bound.
Zero returned rows do not remove a statement. Other metadata classes remain in `otherMetadata` and
the unchanged statement summaries.

Each result retains the response, argv, protocol frames, complete raw proxy JSONL (including classes,
parameters, rows and completions), proxy snapshots, server-log range, scan snapshots/plans, whole-child
counter dumps and observed selection boundaries/delta. `assessment` reports five directly classified
scopes: `wholeChild`, `surfaceWindow`, `innerSelection`, `outsideInnerSelection` (inside the surface),
and `outsideSurfaceWindow`. No launch, opening, advisor or shutdown statement is discarded.
The initialization proxy snapshot precedes the explicit request-window reset; the final snapshot
includes shutdown after that reset. The whole-child statement summary comes from the full raw stream,
not from that final snapshot alone.

`--expect negative` checks the original-base control: the same selected session, but more than three
distinct content-read files. It does not reinterpret a failed optimized run as a passing negative.
Choose the expectation explicitly for the bound source before running.

### Reclassify retained raw evidence: `recent-report`

This command needs no source build, PostgreSQL connection or native load. It reads saved operation
records and their complete raw proxy files, applies the same `assessRecentSurface` API as the live
probe, and writes a separate result:

```sh
bun "$HARNESS/cli.ts" recent-report \
  --input "$SAVED_OPERATIONS" --state "$SAVED_STATE" --raw-dir "$SAVED_RAW_DIR" \
  --expect optimized --out "$NEW_REPORT"
```

The input must contain one `clause: "continue"` and one `clause: "open-session"` record, each with
`response`, `rawProxyStatements` and the original `ops[0].wire` totals (or the live probe's
`surfaceProxyCounts.total`). The raw window's statement and completion totals must match those original
proxy totals, and the seeded-directory range completion must return 30 metadata rows. Because saved raw
evidence holds no session content bytes, `recent-report` binds the original `--state` receipt (`file`,
`sha256`, `seededTemplate`, `headRevision`, `stepsOk`) under `fixture`, refuses a receipt whose seed steps
failed, and explicitly labels what was reobserved (windows, classes, range bounds/rows/completions,
content paths) versus not reobserved (stored paths, mtimes, headers, and message counts). Without
`--raw-dir`, the stored raw paths are used as written. With it, only each raw file's basename is resolved
under that directory, for collected evidence whose original absolute paths no longer exist. The original
window and inner-scope flags are used unchanged. Both `recent` and `recent-report` refuse to replace their
main output file; raw probe files are also created exclusively.

For the saved original mvdzh evidence, the corrected rule leaves CLI failing for two reads of `D/`.
RPC has one seeded-directory read and a separate zero-row advisor-prefix read, so that metadata does
not fail the corrected rule. The six historical content statements (1, 1 and 4 by file) remain six
statements over three files, not six sessions. These are the retained observations, not a claim that
this command has been executed on them. Keep the old failure records and payload unchanged; the new
report contains each original operation record beside its new assessment and exits 2 if either fails.

### Reader compatibility and focused tests

Existing start/run/report fields and SQL classes are unchanged. `recent` and `recent-report` write
separate JSONL schemas; do not mix them into `StartResult` input for the existing Markdown `report`.
Consumers read `assessment.surfaceWindow.seededDirectoryReads` for the directory criterion and
`partReadFiles`/`partPaths` for session files. `partReadStatements` and the class/completion totals
keep their SQL-statement units. `RpcChannel` and `lockFixture` are exported within the harness so the
probe uses the existing protocol and fixture-lock implementations.

The focused behavior tests are in this directory:

```sh
bun test packages/coding-agent/scripts/session-store-harness/recent.test.ts
```

They cover duplicate directory reads, neighboring/superset/ambiguous/malformed ranges, advisor-prefix
attribution, missing or invalid fixture sessions, a selected session with no cwd, mis-sized directory row
counts, wrong candidate files, repeated opening reads, whole metadata loads, retention of out-of-window
costs, and saved-record reclassification without replacing original evidence or accepting incomplete
captures.
Run them from the repository root through the deployment's verification route.

## Report: `report`

```sh
bun cli.ts report --base base.jsonl --head head.jsonl --out report.md
```

A summary table of every case; a table of every case with one row per phase (up to the turn, during it) and
these columns, each base / head: rows of `omp_session_files` and part or slice reads in the role's tree,
id-named, in the opened session's subdirectory, other and unattributed, reads of `omp_session_files_ids`,
planned sequential scans of `omp_session_files`, whole-table loads, walks of the sessions root and round
trips, and beside them two whole-start columns: the server's `seq_scan` delta of `omp_session_files` and
whether the planned scans of both phases matched it (`yes`, `no: planned N, server M`, or `unknown`). Then
one table per case with base and head side by side and their difference, which also holds the part and slice
reads by area over the whole start, the same counts by phase, and for `omp_session_files`, its parts, the id
table and the lease table: the planned scans of each phase and whether they matched the server's delta. A
line written before the split (no `phases`) reads "not measured" in those rows, and so does a line written
before the scan check (no `seqScanPlans.check`), whose planned scans were never compared with the server's;
earlier outputs still make a report.

The report applies the planned-scan rule itself, including to older results. Both phase cells read "not
measured" for a positive server delta, a planned sum mismatch, no server row, or failed or unplanned runs.

Fields whose values changed with the scan check and the in-process turn mark: `phases.<phase>.plannedSeqScans`
holds every table the check compared; a phase shows 0 only for a complete, matching zero server delta.
`phases.<phase>.memory` and the preload's `beforeTurn` split as the first chat request leaves the process, no
longer when the process handled a signal from the driver. `seqScanPlans.check` is new; every other field keeps
its meaning.

## Round trips of one append, in process: `append-rt`

```sh
bun cli.ts append-rt --tree <base tree> --admin-dsn "$ADMIN" [--fixture omp_harness_fx_small] [--lines 1,5,50] [--repeats 3]
```

Runs `append-rt.ts` in a clean environment: it starts the counting proxy in its own process, opens the
tree's `SqlSessionStorage` through it as the CLI does (a pool of 2, a 5 s idle timeout, claims on), claims a
session and warms the pool, then counts from each call to its return (`reset()` before, `counts()` after):
one `writer.append` (the backend's `append`), and for N > 1, N `appendSync` calls and one `flush()` (one
`appendBatch`), each size `--repeats` times in a row (at least 2); last, after the pool's idle timeout, one
append on a new connection. Each measurement lists its round trips, the statements it prepared (Parse
messages), new connections, client messages and statements; each size's `steadyRoundTrips` is the fewest
round trips of a repeat that prepared nothing, the warm count without prepare round trips. Without
`--fixture` it uses an empty database (holding the harness's marker table). The proxy as a module:
`startCountingProxy({ upstreamHost, upstreamPort })` in `proxy.ts`.

## The proxy on its own: `proxy`

```sh
bun cli.ts proxy --upstream 127.0.0.1:5432 --port 6543
```

Point a DSN file at `127.0.0.1:6543`; on SIGINT or SIGTERM it prints the counts as JSON.

## Clean up: `drop`

```sh
bun cli.ts drop --admin-dsn "$ADMIN" --fixture omp_harness_fx_small   # the fixture and its directory
bun cli.ts drop --admin-dsn "$ADMIN" --runs                           # leftover run databases
```

Run databases (`omp_harness_run_*`, `omp_harness_append_*`) are dropped after each start; the fixtures
(`omp_harness_fx_small`, `omp_harness_fx_full`) are templates meant to stay until you drop them.

## Files

| File                       | What it does                                                                  |
| -------------------------- | ----------------------------------------------------------------------------- |
| `cli.ts`                   | The commands above.                                                           |
| `common.ts`                | DSN refusals, database names, the fixture description, the clean environment. |
| `seed.ts`, `seed-store.ts` | The seeder: the SQL bulk, and the store-API step run with the fixture's HOME. |
| `start.ts`                 | One measured start.                                                           |
| `mock-provider.ts`         | The mock model provider.                                                      |
| `proxy.ts`                 | The counting proxy.                                                           |
| `seq-scans.ts`             | The planned sequential scans, and their check against the server's count.     |
| `statement-log.ts`         | The server log slice, read as one database's statements.                      |
| `classify.ts`              | Statement classes, whose file a read read, and the tallies.                   |
| `preload.ts`               | The in-memory counters (`bun --preload`).                                     |
| `report.ts`                | The Markdown report.                                                          |
| `recent.ts`                | Shared actual-surface assessment and saved raw-input reclassification.        |
| `recent-probe.ts`          | The two actual recent-session CLI/RPC observations on the existing fixture.   |
| `recent-preload.ts`        | Inner selection boundaries; these do not replace the command window.          |
| `recent.test.ts`           | Range/file attribution and whole-command assessment regressions.              |
| `append-rt.ts`             | Round trips of one append, counted in process.                                |

The tests are `test/session-store-harness-*.test.ts`: the areas (`classify`), the scan check (`scans`; its
cases on a server run when `OMP_TEST_SQL_POSTGRES_ADMIN_URL` names a local PostgreSQL with a login that may
create databases) and the in-memory turn mark (`turn-mark`).
