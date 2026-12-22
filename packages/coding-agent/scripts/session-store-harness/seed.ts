/**
 * Build a fixture database: a template that every run copies, so each start
 * begins from identical rows.
 *
 * 1. A clean-environment child (`seed-store.ts`) runs the seeding tree's own
 *    `SqlSessionStorage.create({ createTable: true })`, so the tables have the
 *    store's shape, and writes the role's sessions and one other project's
 *    through the store API.
 * 2. The bulk of the rows is generated in SQL: project directories named as
 *    the store names them (`--<cwd with / as ->--`), each with sessions named
 *    `<ISO time with : and . as ->_<uuid>.jsonl`, their subagent files
 *    (`<stem>/<Agent>.jsonl`, some nested), advisor files, a `current.jsonl`
 *    in every third directory, and blobs with their references. Every file
 *    is valid for the store: its row holds no content and its `byte_len`;
 *    its parts hold the bytes as the store writes them (the title slot and
 *    header as one full write, a batch, then one part per appended line).
 * 3. Optionally the table and indexes a later change needs, with exactly
 *    the statements of {@link LATER_SCHEMA}, and the id table filled from
 *    each file's session header.
 * 4. `VACUUM ANALYZE`, the fixture description, and `IS_TEMPLATE`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SQL } from "bun";
import {
	assertDatabaseName,
	assertSafeDsn,
	cleanEnv,
	connect,
	createDatabaseStatement,
	databaseDsn,
	databaseExists,
	dropHarnessDatabase,
	FIXTURE_DIR_PREFIX,
	FIXTURE_TABLE,
	type FixtureMeta,
	HarnessError,
	readFixtureMeta,
	removeFixtureDir,
	sessionDirName,
	treePaths,
	treeRevision,
} from "./common";
import type { SeedStoreResult, SeedStoreSpec } from "./seed-store";

/** The statements that add what a later change of the store needs, by the name `--skip` takes. */
export const LATER_SCHEMA = {
	ids: "CREATE TABLE IF NOT EXISTS public.omp_session_files_ids (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)",
	sid: "CREATE INDEX IF NOT EXISTS omp_session_files_sid ON public.omp_session_files_ids (session_id)",
	cpath: 'CREATE INDEX IF NOT EXISTS omp_session_files_cpath ON public.omp_session_files (path COLLATE "C")',
	ppath: 'CREATE INDEX IF NOT EXISTS omp_session_files_ppath ON public.omp_session_files_parts (path COLLATE "C")',
} as const;
export type LaterSchemaPart = keyof typeof LATER_SCHEMA;

/**
 * One row per file whose session header names an id: the id in lower case,
 * read from the header (the first line, or the second after a title slot),
 * not from the file name.
 */
const FILL_IDS = `INSERT INTO public.omp_session_files_ids (path, session_id)
SELECT f.path, lower(h.line::jsonb ->> 'id')
FROM public.omp_session_files f
JOIN public.omp_session_files_parts p ON p.path = f.path AND p.start_offset = 0
CROSS JOIN LATERAL (SELECT substring(f.content || p.content FROM '^(?:[^\\n]*"type":"title"[^\\n]*\\n)?([^\\n]*)') AS line) h
WHERE pg_input_is_valid(h.line, 'jsonb') AND h.line::jsonb ->> 'type' = 'session'
AND jsonb_typeof(h.line::jsonb -> 'id') = 'string'
ON CONFLICT (path) DO NOTHING`;

export interface SeedOptions {
	tree: string;
	adminDsn: string;
	fixture: string;
	rows: number;
	dirs: number;
	roleSessions: number;
	laterSchema: boolean;
	skip: LaterSchemaPart[];
	replace: boolean;
}

/** Expected files per generated session: itself, 10/7 subagents, a nested one in 8 of those with any, an advisor in 10. */
const FILES_PER_SESSION = 1 + 10 / 7 + 6 / 7 / 8 + 1 / 10;

const UUID_FUNCTION = `CREATE FUNCTION pg_temp.harness_uuid(ts timestamptz, seed text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
SELECT substr(t, 1, 8) || '-' || substr(t, 9, 4) || '-7' || substr(r, 1, 3) || '-'
  || substr('89ab', (get_byte(decode(substr(r, 4, 2), 'hex'), 0) % 4) + 1, 1) || substr(r, 6, 3) || '-' || substr(r, 9, 12)
FROM (SELECT lpad(to_hex((extract(epoch FROM ts) * 1000)::bigint), 12, '0') AS t, md5(seed) AS r) x
$$`;

/** The lines of a generated file, by kind: the title slot and header (one part), a batch, then appended lines. */
const LINE_FUNCTIONS = [
	`CREATE FUNCTION pg_temp.iso(ts timestamptz) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$`,
	`CREATE FUNCTION pg_temp.slot(ts timestamptz) RETURNS text LANGUAGE sql IMMUTABLE AS $$
SELECT '{"type":"title","v":1,"title":"","updatedAt":"' || pg_temp.iso(ts) || '","pad":"'
  || repeat(' ', 255 - length('{"type":"title","v":1,"title":"","updatedAt":"' || pg_temp.iso(ts) || '","pad":""}')) || '"}' || chr(10)
$$`,
	`CREATE FUNCTION pg_temp.entry(file text, k int, ts timestamptz, body text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
SELECT '{' || body || ',"id":"' || substr(md5(file || ':' || k), 1, 8) || '","parentId":'
  || CASE WHEN k = 0 THEN 'null' ELSE '"' || substr(md5(file || ':' || (k - 1)), 1, 8) || '"' END
  || ',"timestamp":"' || pg_temp.iso(ts) || '"}' || chr(10)
$$`,
];

const GEN_FILES = `CREATE TEMP TABLE gen_files AS
WITH m AS (
  SELECT d, j,
    '/srv/work/org' || (d % 17) || '/project-' || lpad(d::text, 5, '0') AS cwd,
    $1::text || '/--srv-work-org' || (d % 17) || '-project-' || lpad(d::text, 5, '0') || '--' AS dir,
    (hashtext('h' || d || ':' || j) & 2147483647) AS h,
    timestamptz '2026-11-30 00:00:00+00'
      - make_interval(secs => (hashtext('t' || d || ':' || j) & 2147483647) % (120 * 86400)
          + ((hashtext('ms' || d || ':' || j) & 2147483647) % 1000) / 1000.0) AS ts
  FROM gen_main
), s AS (
  SELECT m.*, pg_temp.harness_uuid(ts, 'main:' || d || ':' || j) AS id,
    (ARRAY[0, 1, 1, 1, 2, 2, 3])[(h % 7) + 1] AS subagents
  FROM m
), mains AS (
  SELECT s.*, dir || '/' || to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24-MI-SS-MS"Z"') || '_' || id AS stem FROM s
), currents AS (
  SELECT DISTINCT ON (d) d, cwd, dir, h, ts + interval '1 hour' AS ts,
    pg_temp.harness_uuid(ts + interval '1 hour', 'current:' || d) AS id, dir || '/current' AS stem
  FROM mains WHERE d % 3 = 0 ORDER BY d, ts DESC
), agents AS (
  SELECT ARRAY['Explorer', 'Reviewer', 'Planner', 'Builder', 'Tester', 'Scout'] AS names
)
SELECT 'main' AS kind, stem || '.jsonl' AS path, id, ts, cwd, NULL::text AS parent, h,
  CASE WHEN h % 50 = 7 THEN encode(sha256(convert_to(repeat('harness bulk blob ' || id || ' ', 8), 'UTF8')), 'hex') END AS blob
FROM mains
UNION ALL
SELECT 'subagent', mains.stem || '/' || agents.names[((mains.h + k) % 6) + 1] || '.jsonl',
  pg_temp.harness_uuid(mains.ts + make_interval(secs => k), 'sub:' || d || ':' || j || ':' || k),
  mains.ts + make_interval(secs => k), cwd, mains.stem || '.jsonl', mains.h + k, NULL
FROM mains, agents, generate_series(1, mains.subagents) k
UNION ALL
SELECT 'subagent', mains.stem || '/' || agents.names[(mains.h + 1) % 6 + 1] || '/' || agents.names[(mains.h + 1) % 6 + 1] || '.Helper.jsonl',
  pg_temp.harness_uuid(mains.ts + interval '9 seconds', 'nested:' || d || ':' || j),
  mains.ts + interval '9 seconds', cwd, mains.stem || '/' || agents.names[(mains.h + 1) % 6 + 1] || '.jsonl', mains.h, NULL
FROM mains, agents WHERE mains.subagents > 0 AND (mains.h / 7) % 8 = 0
UNION ALL
SELECT 'advisor', stem || '/__advisor.jsonl', pg_temp.harness_uuid(ts + interval '2 seconds', 'advisor:' || d || ':' || j),
  ts + interval '2 seconds', cwd, NULL, h, NULL
FROM mains WHERE (h / 56) % 10 = 0
UNION ALL
SELECT 'current', stem || '.jsonl', id, ts, cwd, NULL, h, NULL FROM currents
UNION ALL
SELECT 'subagent', currents.stem || '/Explorer.jsonl', pg_temp.harness_uuid(ts + interval '1 second', 'current-sub:' || d),
  ts + interval '1 second', cwd, currents.stem || '.jsonl', h, NULL
FROM currents`;

const GEN_PARTS = `CREATE TEMP TABLE gen_parts AS
SELECT f.path, v.idx, v.content
FROM gen_files f
CROSS JOIN LATERAL (VALUES
  (0, pg_temp.slot(f.ts) || '{"type":"session","version":3,"id":"' || f.id || '","timestamp":"' || pg_temp.iso(f.ts)
     || '","cwd":"' || f.cwd || '"' || coalesce(',"parentSession":"' || f.parent || '"', '') || '}' || chr(10)),
  (1, pg_temp.entry(f.path, 0, f.ts, '"type":"model_change","model":"harness/harness-model","resolvedModelIsFallback":false')
     || pg_temp.entry(f.path, 1, f.ts, '"type":"thinking_level_change","thinkingLevel":"off"')),
  (2, pg_temp.entry(f.path, 2, f.ts, '"type":"message","message":{"role":"user","content":[{"type":"text","text":"Generated turn '
     || md5(f.path) || ' ' || repeat('please look at the failing build and report back ', 2 + f.h % 6)
     || '"}],"attribution":"user","timestamp":' || (extract(epoch FROM f.ts) * 1000)::bigint || '}')),
  (3, pg_temp.entry(f.path, 3, f.ts + interval '20 seconds', '"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"'
     || repeat('the parser fix is in and the tests pass ', 3 + f.h % 20)
     || coalesce(' Screenshot blob:sha256:' || f.blob, '')
     || '"}],"provider":"harness","model":"harness-model","stopReason":"stop","timestamp":'
     || (extract(epoch FROM f.ts) * 1000)::bigint + 20000 || '}')),
  (4, CASE WHEN f.kind IN ('main', 'current') THEN pg_temp.entry(f.path, 4, f.ts + interval '30 seconds',
     '"type":"custom","customType":"session_exit","data":{"reason":"dispose","kind":"normal"}') END)
) AS v(idx, content)
WHERE v.content IS NOT NULL`;

/** The row of each generated file and its parts, with offsets and sizes as the store keeps them. */
const INSERT_GENERATED = [
	`INSERT INTO public.omp_session_files_parts (path, start_offset, content)
SELECT path, coalesce(sum(octet_length(content)) OVER (PARTITION BY path ORDER BY idx ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0), content
FROM gen_parts`,
	`INSERT INTO public.omp_session_files (path, content, mtime_ms, title, title_source, title_updated_at, byte_len)
SELECT p.path, '', (extract(epoch FROM f.ts) * 1000)::bigint + 30000, NULL, NULL, NULL, sum(octet_length(p.content))
FROM gen_parts p JOIN gen_files f ON f.path = p.path GROUP BY p.path, f.ts`,
	`INSERT INTO public.omp_session_files_blobs (sha256, content, byte_len, mime_type, created_ms)
SELECT DISTINCT ON (blob) blob, convert_to(repeat('harness bulk blob ' || id || ' ', 8), 'UTF8'),
  octet_length(convert_to(repeat('harness bulk blob ' || id || ' ', 8), 'UTF8')), 'image/png', (extract(epoch FROM ts) * 1000)::bigint
FROM gen_files WHERE blob IS NOT NULL ON CONFLICT (sha256) DO NOTHING`,
	"INSERT INTO public.omp_session_files_refs (path, sha256) SELECT path, blob FROM gen_files WHERE blob IS NOT NULL",
];

/** Generated sessions per directory: a spread around `average`, the same for every seed. */
const MAINS_PER_DIR = `INSERT INTO gen_main (d, j)
SELECT d, j FROM generate_series(0, $1::int - 1) d,
LATERAL generate_series(0, greatest(1, round($2::float8 * (0.25 + 1.5 * ((hashtext('m' || d) & 2147483647)::float8 / 2147483648))))::int - 1) j`;

function log(message: string): void {
	process.stderr.write(`[seed] ${message}\n`);
}

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
	const started = performance.now();
	const result = await run();
	log(`${label}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
	return result;
}

/** Run the store-API step in a clean environment whose HOME is the fixture's. */
async function runSeedStore(spec: SeedStoreSpec, home: string, scratch: string): Promise<SeedStoreResult> {
	const specFile = path.join(scratch, "seed-store.json");
	fs.writeFileSync(specFile, JSON.stringify(spec));
	const tmp = path.join(scratch, "tmp");
	fs.mkdirSync(tmp, { recursive: true });
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "seed-store.ts"), specFile], {
		cwd: scratch,
		env: cleanEnv(home, tmp),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "inherit",
	});
	const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	if (code !== 0) throw new HarnessError(`seed-store exited ${code}`);
	const line = out.trim().split("\n").at(-1) ?? "";
	return JSON.parse(line) as SeedStoreResult;
}

async function generateBulk(client: SQL, sessionsRoot: string, dirs: number, files: number): Promise<number> {
	await client.unsafe(UUID_FUNCTION);
	for (const statement of LINE_FUNCTIONS) await client.unsafe(statement);
	await client.unsafe("CREATE TEMP TABLE gen_main (d int NOT NULL, j int NOT NULL)");
	const currents = Math.ceil(dirs / 3) * 2;
	await client.unsafe(MAINS_PER_DIR, [dirs, Math.max(1, (files - currents) / (dirs * FILES_PER_SESSION))]);
	let generated = 0;
	for (let round = 0; ; round++) {
		await client.unsafe("DROP TABLE IF EXISTS gen_files");
		await client.unsafe(GEN_FILES, [sessionsRoot]);
		[{ generated }] = (await client.unsafe("SELECT count(*)::int AS generated FROM gen_files")) as Array<{
			generated: number;
		}>;
		if (generated >= files || round >= 5) break;
		// Short of the target: one more session in as many directories as the shortfall needs, round robin.
		const extra = Math.ceil((files - generated) / FILES_PER_SESSION) + 10;
		await client.unsafe(
			`INSERT INTO gen_main (d, j)
SELECT n % $1::int, (SELECT coalesce(max(j), 0) FROM gen_main g WHERE g.d = n % $1::int) + 1 + n / $1::int
FROM generate_series(0, $2::int - 1) n`,
			[dirs, extra],
		);
	}
	await client.unsafe(GEN_PARTS);
	for (const statement of INSERT_GENERATED) await client.unsafe(statement);
	// The work tables live in the database until dropped, and would count toward its measured size.
	await client.unsafe("DROP TABLE gen_parts, gen_files, gen_main");
	return generated;
}

export async function seed(options: SeedOptions): Promise<FixtureMeta> {
	const started = performance.now();
	const tree = treePaths(options.tree);
	const admin = assertSafeDsn(options.adminDsn, "--admin-dsn");
	const fixture = assertDatabaseName(options.fixture, "--fixture");
	const adminClient = connect(admin.href);
	try {
		if (await databaseExists(adminClient, fixture)) {
			if (!options.replace)
				throw new HarnessError(`database ${fixture} exists; pass --replace to drop and seed it again`);
			// Refused unless the database holds the fixture table; its directory goes only when it is the seeder's.
			const { removed } = await dropFixture(admin, fixture);
			log(`dropped the earlier ${fixture}${removed ? ` and ${removed}` : ""}`);
		}
		await adminClient.unsafe(createDatabaseStatement(fixture));
	} finally {
		await adminClient.close();
	}
	// The marker first: from here on the database is the harness's, which a drop checks.
	const marker = connect(databaseDsn(admin, fixture));
	try {
		await marker.unsafe(`CREATE TABLE ${FIXTURE_TABLE} (key TEXT PRIMARY KEY, value JSONB NOT NULL)`);
	} finally {
		await marker.close();
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), FIXTURE_DIR_PREFIX));
	try {
		const meta = await fill({ options, tree: tree.tree, dsn: databaseDsn(admin, fixture), fixture, dir, started });
		const adminAgain = connect(admin.href);
		try {
			await adminAgain.unsafe(`ALTER DATABASE ${fixture} IS_TEMPLATE true`);
		} finally {
			await adminAgain.close();
		}
		return meta;
	} catch (err) {
		// A half-made fixture is never left behind: its database and its directory go.
		const cleanup = connect(admin.href);
		try {
			await dropHarnessDatabase(admin, cleanup, fixture);
		} finally {
			await cleanup.close();
		}
		removeFixtureDir(dir);
		throw err;
	}
}

/** Drop the fixture `fixture` and its directory, refusing a database that is not one of the harness's. */
export async function dropFixture(admin: URL, fixture: string): Promise<{ dropped: string; removed?: string }> {
	const client = connect(admin.href);
	try {
		if (!(await databaseExists(client, fixture))) throw new HarnessError(`database ${fixture} does not exist`);
		// Checked before the description is read, so a database without the table is refused whatever it holds.
		const meta = await readFixtureMeta(admin, fixture).catch(() => undefined);
		await dropHarnessDatabase(admin, client, fixture);
		return { dropped: fixture, removed: removeFixtureDir(meta?.dir) };
	} finally {
		await client.close();
	}
}

/** Everything but the database itself: the fixture directory's layout, the rows, the schema extras and the description. */
async function fill(context: {
	options: SeedOptions;
	tree: string;
	dsn: string;
	fixture: string;
	dir: string;
	started: number;
}): Promise<FixtureMeta> {
	const { options, dsn, dir } = context;
	const home = path.join(dir, "home");
	const roleCwd = path.join(dir, "work", "role-project");
	const otherCwd = path.join(dir, "work", "other-project");
	for (const made of [home, roleCwd, otherCwd]) fs.mkdirSync(made, { recursive: true });
	const sessionsRoot = path.join(home, ".omp", "agent", "sessions");
	const roleDir = path.join(sessionsRoot, sessionDirName(roleCwd));
	const otherDir = path.join(sessionsRoot, sessionDirName(otherCwd));
	const scratch = fs.mkdtempSync(path.join(dir, "seed-"));
	const stored = await timed("store API (tables, role and other-project sessions)", () =>
		runSeedStore(
			{
				tree: context.tree,
				dsn,
				roleCwd,
				roleDir,
				roleSessions: options.roleSessions,
				otherCwd,
				otherDir,
				otherSessions: 20,
			},
			home,
			scratch,
		),
	);
	fs.rmSync(scratch, { recursive: true, force: true });
	// The store-API step's caches and logs go: each start begins from an empty HOME.
	fs.rmSync(home, { recursive: true, force: true });
	fs.mkdirSync(home);
	const client = connect(dsn);
	try {
		const bulkTarget = Math.max(0, options.rows - stored.roleFiles - stored.otherFiles);
		const generated = await timed(`generated ${options.dirs} directories in SQL`, () =>
			generateBulk(client, sessionsRoot, options.dirs, bulkTarget),
		);
		log(`generated ${generated} files`);
		const parts: LaterSchemaPart[] = options.laterSchema
			? (Object.keys(LATER_SCHEMA) as LaterSchemaPart[]).filter(part => !options.skip.includes(part))
			: [];
		if (parts.includes("sid") && !parts.includes("ids"))
			throw new HarnessError("--skip ids leaves no table for the sid index; skip sid too");
		for (const part of parts) await timed(LATER_SCHEMA[part], () => client.unsafe(LATER_SCHEMA[part]));
		if (parts.includes("ids")) await timed("id table fill", () => client.unsafe(FILL_IDS));
		await timed("VACUUM ANALYZE", () => client.unsafe("VACUUM ANALYZE"));
		const [counts] = (await client.unsafe(
			`SELECT
  (SELECT count(*)::int FROM public.omp_session_files) AS files,
  (SELECT count(*)::int FROM public.omp_session_files_parts) AS parts,
  (SELECT count(*)::int FROM public.omp_session_files_blobs) AS blobs,
  (SELECT count(*)::int FROM public.omp_session_files_refs) AS refs,
  (SELECT count(DISTINCT split_part(substr(path, length($1) + 2), '/', 1))::int FROM public.omp_session_files) AS directories,
  (SELECT count(*)::int FROM public.omp_session_files WHERE path LIKE '%/current.jsonl') AS current_files,
  (SELECT count(*)::int FROM public.omp_session_files WHERE path LIKE '%/__advisor.jsonl') AS advisor_files,
  (SELECT count(*)::int FROM public.omp_session_files WHERE array_length(string_to_array(substr(path, length($1) + 2), '/'), 1) > 2
     AND path NOT LIKE '%/__advisor.jsonl') AS subagent_files`,
			[sessionsRoot],
		)) as Array<Record<string, number>>;
		const idRows = parts.includes("ids")
			? (
					(await client.unsafe("SELECT count(*)::int AS n FROM public.omp_session_files_ids")) as Array<{
						n: number;
					}>
				)[0].n
			: undefined;
		const [{ size }] = (await client.unsafe("SELECT pg_database_size(current_database())::bigint AS size")) as Array<{
			size: string | number;
		}>;
		const meta: FixtureMeta = {
			database: context.fixture,
			dir,
			home,
			sessionsRoot,
			roleCwd,
			roleDir,
			otherCwd,
			otherDir,
			roleStored: stored.roleStored,
			otherStored: stored.otherStored,
			roleCurrent: stored.roleCurrent,
			newId: Bun.randomUUIDv7(),
			counts: {
				files: counts.files,
				directories: counts.directories,
				parts: counts.parts,
				blobs: counts.blobs,
				refs: counts.refs,
				currentFiles: counts.current_files,
				subagentFiles: counts.subagent_files,
				advisorFiles: counts.advisor_files,
				roleFiles: stored.roleFiles,
				idRows,
			},
			schema: {
				idsTable: parts.includes("ids"),
				sidIndex: parts.includes("sid"),
				cpathIndex: parts.includes("cpath"),
				ppathIndex: parts.includes("ppath"),
			},
			seededWith: `${context.tree} (${treeRevision(context.tree)})`,
			seededAt: new Date().toISOString(),
			seedSeconds: Math.round((performance.now() - context.started) / 100) / 10,
			sizeBytes: Number(size),
		};
		// The table itself was made first, as the database's marker (see seed).
		await client.unsafe(`INSERT INTO ${FIXTURE_TABLE} (key, value) VALUES ('meta', $1::text::jsonb)`, [
			JSON.stringify(meta),
		]);
		return meta;
	} finally {
		await client.close();
	}
}
