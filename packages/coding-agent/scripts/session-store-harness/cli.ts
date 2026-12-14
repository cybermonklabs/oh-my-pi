#!/usr/bin/env bun
/**
 * The session store measurement harness. See README.md beside this file.
 *
 *   bun cli.ts seed      build a fixture database (a template each run copies)
 *   bun cli.ts start     one measured start of one case; prints one JSON line
 *   bun cli.ts run       every case, one start each; prints one JSON line per start
 *   bun cli.ts report    base and head JSON lines → a Markdown table
 *   bun cli.ts append-rt round trips of one store append, counted in process
 *   bun cli.ts proxy     the counting proxy on its own
 *   bun cli.ts drop      drop a fixture database and its directory, or leftover run databases
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { AppendRoundTripSpec } from "./append-rt";
import {
	assertDatabaseName,
	assertSafeDsn,
	cleanEnv,
	connect,
	createDatabaseStatement,
	databaseDsn,
	dropHarnessDatabase,
	FIXTURE_TABLE,
	HarnessError,
	readFixtureMeta,
	treePaths,
} from "./common";
import { startCountingProxy } from "./proxy";
import { type RecentExpectation, readFixtureReceipt, reclassifyRecentSurfaces } from "./recent";
import { runRecentSurfaces } from "./recent-probe";
import { report } from "./report";
import { dropFixture, LATER_SCHEMA, type LaterSchemaPart, seed } from "./seed";
import { DEFAULT_CASES, runStart, START_CASES, type StartCase, type StartOptions } from "./start";

const USAGE = `Usage: bun cli.ts <command> [flags]   (see README.md)
  seed      --tree DIR --admin-dsn DSN --fixture NAME --rows N --dirs N [--role-sessions N]
            [--later-schema [--skip ids|sid|cpath|ppath]...] [--replace]
  start     --tree DIR --admin-dsn DSN --fixture NAME --case CASE [--label L] [--server-log FILE]
            [--max-rss-mb N] [--timeout S] [--keep] [--out FILE]
  run       like start, with --cases a,b,... (default: ${DEFAULT_CASES.join(",")}) in place of --case
  report    --base FILE --head FILE [--out FILE]
  recent    --tree DIR --label L --admin-dsn DSN --state FILE --server-log FILE --out FILE
            --expect optimized|negative [--cwd DIR] [--timeout S] [--keep]
  recent-report --input FILE --state FILE --expect optimized|negative --out FILE [--raw-dir DIR]
  append-rt --tree DIR --admin-dsn DSN [--fixture NAME] [--lines 1,5,50] [--repeats 3] [--cold-wait-ms N]
  proxy     --upstream HOST:PORT [--port N] [--out FILE]
  drop      --admin-dsn DSN (--fixture NAME | --runs)
Cases: ${START_CASES.join(", ")}`;

const FLAGS = {
	tree: { type: "string" },
	"admin-dsn": { type: "string" },
	fixture: { type: "string" },
	rows: { type: "string" },
	dirs: { type: "string" },
	"role-sessions": { type: "string" },
	"later-schema": { type: "boolean" },
	skip: { type: "string", multiple: true },
	replace: { type: "boolean" },
	case: { type: "string" },
	cases: { type: "string" },
	label: { type: "string" },
	"server-log": { type: "string" },
	"max-rss-mb": { type: "string" },
	timeout: { type: "string" },
	keep: { type: "boolean" },
	out: { type: "string" },
	base: { type: "string" },
	head: { type: "string" },
	state: { type: "string" },
	input: { type: "string" },
	"raw-dir": { type: "string" },
	expect: { type: "string" },
	cwd: { type: "string" },
	lines: { type: "string" },
	"cold-wait-ms": { type: "string" },
	repeats: { type: "string" },
	upstream: { type: "string" },
	port: { type: "string" },
	runs: { type: "boolean" },
	help: { type: "boolean" },
} as const;

/** The parsed flags: each string flag as given, each boolean flag set when present. */
type Flags = {
	[Name in keyof typeof FLAGS]?: (typeof FLAGS)[Name] extends { multiple: true }
		? string[]
		: (typeof FLAGS)[Name] extends { type: "boolean" }
			? boolean
			: string;
};

function required(flags: Flags, name: keyof Flags): string {
	const value = flags[name];
	if (typeof value !== "string" || value === "") throw new HarnessError(`--${name} is required\n${USAGE}`);
	return value;
}

function integer(flags: Flags, name: keyof Flags, fallback?: number): number {
	const value = flags[name];
	if (value === undefined && fallback !== undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0) throw new HarnessError(`--${name} must be a whole number`);
	return parsed;
}

/** Print `line`, and append it to `--out` when given. */
function emit(flags: Flags, line: string): void {
	process.stdout.write(`${line}\n`);
	if (flags.out) fs.appendFileSync(flags.out, `${line}\n`);
}

function startOptions(flags: Flags, name: StartCase): StartOptions {
	return {
		tree: required(flags, "tree"),
		adminDsn: required(flags, "admin-dsn"),
		fixture: required(flags, "fixture"),
		case: name,
		label: flags.label,
		serverLog: flags["server-log"],
		maxRssMb: integer(flags, "max-rss-mb", 2500),
		timeoutSec: integer(flags, "timeout", 1800),
		keep: flags.keep === true,
	};
}

function caseName(value: string): StartCase {
	if (!(START_CASES as readonly string[]).includes(value))
		throw new HarnessError(`unknown case ${value}; cases: ${START_CASES.join(", ")}`);
	return value as StartCase;
}

function recentExpectation(flags: Flags): RecentExpectation {
	const value = required(flags, "expect");
	if (value !== "optimized" && value !== "negative") throw new HarnessError("--expect takes optimized or negative");
	return value;
}

async function appendRoundTrips(flags: Flags): Promise<void> {
	const tree = treePaths(required(flags, "tree"));
	const admin = assertSafeDsn(required(flags, "admin-dsn"), "--admin-dsn");
	const runDb = `omp_harness_append_${crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0")}`;
	const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-store-append-"));
	const adminClient = connect(admin.href);
	try {
		if (flags.fixture) {
			const meta = await readFixtureMeta(admin, assertDatabaseName(flags.fixture, "--fixture"));
			await adminClient.unsafe(`CREATE DATABASE ${runDb} TEMPLATE ${meta.database} STRATEGY FILE_COPY`);
		} else {
			await adminClient.unsafe(createDatabaseStatement(runDb));
			// The harness's marker, which its drop checks for.
			const marker = connect(databaseDsn(admin, runDb));
			try {
				await marker.unsafe(`CREATE TABLE ${FIXTURE_TABLE} (key TEXT PRIMARY KEY, value JSONB NOT NULL)`);
			} finally {
				await marker.close();
			}
		}
		const home = path.join(runDir, "home");
		const tmp = path.join(runDir, "tmp");
		fs.mkdirSync(home);
		fs.mkdirSync(tmp);
		const spec: AppendRoundTripSpec = {
			tree: tree.tree,
			dsn: databaseDsn(admin, runDb),
			sessionsRoot: path.join(home, ".omp", "agent", "sessions"),
			lines: (flags.lines ?? "1,5,50").split(",").map(Number),
			repeats: Math.max(2, integer(flags, "repeats", 3)),
			coldWaitMs: integer(flags, "cold-wait-ms", 6500),
		};
		const specFile = path.join(runDir, "spec.json");
		fs.writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600 });
		const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "append-rt.ts"), specFile], {
			cwd: runDir,
			env: cleanEnv(home, tmp),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "inherit",
		});
		const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		if (code !== 0) throw new HarnessError(`append-rt exited ${code}`);
		emit(flags, out.trim().split("\n").at(-1) ?? "");
	} finally {
		try {
			await dropHarnessDatabase(admin, adminClient, runDb);
		} finally {
			await adminClient.close();
			fs.rmSync(runDir, { recursive: true, force: true });
		}
	}
}

async function standaloneProxy(flags: Flags): Promise<void> {
	const upstream = required(flags, "upstream");
	const [host, port] = upstream.split(":");
	assertSafeDsn(`postgres://${host}:${port}/postgres`, "--upstream");
	const proxy = await startCountingProxy({
		upstreamHost: host === "localhost" ? "127.0.0.1" : host,
		upstreamPort: Number(port || 5432),
		listenPort: integer(flags, "port", 0),
		keepStatements: 1000,
	});
	process.stderr.write(
		`counting proxy on ${proxy.host}:${proxy.port} → ${upstream}; stop it with SIGINT or SIGTERM to print the counts\n`,
	);
	const { promise, resolve } = Promise.withResolvers<void>();
	process.once("SIGINT", resolve);
	process.once("SIGTERM", resolve);
	await promise;
	emit(flags, JSON.stringify(proxy.counts()));
	await proxy.close();
}

async function drop(flags: Flags): Promise<void> {
	const admin = assertSafeDsn(required(flags, "admin-dsn"), "--admin-dsn");
	if (!flags.runs) {
		emit(
			flags,
			JSON.stringify(await dropFixture(admin, assertDatabaseName(required(flags, "fixture"), "--fixture"))),
		);
		return;
	}
	const client = connect(admin.href);
	try {
		const rows = (await client.unsafe(
			"SELECT datname FROM pg_database WHERE datname LIKE 'omp\\_harness\\_run\\_%' OR datname LIKE 'omp\\_harness\\_append\\_%'",
		)) as Array<{ datname: string }>;
		const dropped: string[] = [];
		const refused: string[] = [];
		for (const { datname } of rows) {
			try {
				await dropHarnessDatabase(admin, client, datname);
				dropped.push(datname);
			} catch (err) {
				if (!(err instanceof HarnessError)) throw err;
				refused.push(err.message);
			}
		}
		emit(flags, JSON.stringify({ dropped, refused }));
	} finally {
		await client.close();
	}
}

async function main(argv: string[]): Promise<void> {
	const { values: flags, positionals } = parseArgs({ args: argv, options: FLAGS, allowPositionals: true });
	const command = positionals[0];
	if (!command || flags.help) {
		process.stdout.write(`${USAGE}\n`);
		return;
	}
	switch (command) {
		case "seed": {
			const skip = (flags.skip ?? []).map(part => {
				if (!(part in LATER_SCHEMA)) throw new HarnessError(`--skip takes ${Object.keys(LATER_SCHEMA).join(", ")}`);
				return part as LaterSchemaPart;
			});
			const meta = await seed({
				tree: required(flags, "tree"),
				adminDsn: required(flags, "admin-dsn"),
				fixture: required(flags, "fixture"),
				rows: integer(flags, "rows"),
				dirs: integer(flags, "dirs"),
				roleSessions: integer(flags, "role-sessions", 300),
				laterSchema: flags["later-schema"] === true,
				skip,
				replace: flags.replace === true,
			});
			emit(flags, JSON.stringify(meta));
			return;
		}
		case "start":
			emit(flags, JSON.stringify(await runStart(startOptions(flags, caseName(required(flags, "case"))))));
			return;
		case "run": {
			const cases = flags.cases ? flags.cases.split(",").map(caseName) : DEFAULT_CASES;
			for (const name of cases) emit(flags, JSON.stringify(await runStart(startOptions(flags, name))));
			return;
		}
		case "recent": {
			const { state, receipt } = await readFixtureReceipt(required(flags, "state"));
			const expectation = recentExpectation(flags);
			const out = required(flags, "out");
			fs.writeFileSync(out, "", { flag: "wx" });
			const ok = await runRecentSurfaces(
				{
					tree: required(flags, "tree"),
					label: required(flags, "label"),
					adminDsn: required(flags, "admin-dsn"),
					state,
					receipt,
					cwd: flags.cwd ?? state.meta.roleCwd,
					serverLog: required(flags, "server-log"),
					out,
					timeoutSec: integer(flags, "timeout", 1800),
					expectation,
					keep: flags.keep === true,
				},
				record => emit(flags, JSON.stringify(record)),
			);
			if (!ok)
				throw new HarnessError(
					"The fixture precondition or actual recent-session surface assessment failed; see --out",
				);
			return;
		}
		case "recent-report": {
			const results = await reclassifyRecentSurfaces({
				input: required(flags, "input"),
				stateFile: required(flags, "state"),
				rawDir: flags["raw-dir"],
				expectation: recentExpectation(flags),
			});
			fs.writeFileSync(required(flags, "out"), "", { flag: "wx" });
			for (const result of results) emit(flags, JSON.stringify({ clause: "recent-reclassification", ...result }));
			if (results.some(result => !result.assessment.ok))
				throw new HarnessError("The saved recent-session surface assessment failed; see --out");
			return;
		}
		case "report": {
			const markdown = report(required(flags, "base"), required(flags, "head"));
			if (flags.out) fs.writeFileSync(flags.out, markdown);
			process.stdout.write(markdown);
			return;
		}
		case "append-rt":
			await appendRoundTrips(flags);
			return;
		case "proxy":
			await standaloneProxy(flags);
			return;
		case "drop":
			await drop(flags);
			return;
		default:
			throw new HarnessError(`unknown command ${command}\n${USAGE}`);
	}
}

try {
	await main(process.argv.slice(2));
	process.exit(0);
} catch (err) {
	if (err instanceof HarnessError) {
		process.stderr.write(`${err.message}\n`);
		process.exit(2);
	}
	throw err;
}
