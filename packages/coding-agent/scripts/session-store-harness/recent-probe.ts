import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyStatement, StatementTally } from "./classify";
import {
	assertDatabaseName,
	assertSafeDsn,
	cleanEnv,
	connect,
	databaseDsn,
	dropHarnessDatabase,
	HarnessError,
	PRELOAD,
	treePaths,
	treeRevision,
} from "./common";
import { MOCK_MODEL, MOCK_PROVIDER, startMockProvider, writeModelsYml } from "./mock-provider";
import type { CounterDump } from "./preload";
import { type CountingProxy, startCountingProxy } from "./proxy";
import {
	assessRecentFixture,
	assessRecentSurface,
	type FixtureReceipt,
	type RecentExpectation,
	type RecentFixture,
	type RecentFixturePrecondition,
	type RecentFixtureState,
	recentFixture,
	type RecentStatement,
	type RecentSurface,
	type StoredContentRow,
	type StoredFileRow,
} from "./recent";
import { ScanPlanner } from "./seq-scans";
import { awaitBackendsGone, diffDumps, lockFixture, readScans, RpcChannel } from "./start";
import { logSize, readStatements } from "./statement-log";

export interface RecentProbeOptions {
	tree: string;
	label: string;
	/**
	 * The measured children's cwd. By default the cwd session 27 records: RPC `open_session` refuses to switch to a
	 * session that records another cwd than the process's.
	 */
	cwd?: string;
	adminDsn: string;
	state: RecentFixtureState;
	receipt: FixtureReceipt;
	serverLog: string;
	out: string;
	timeoutSec: number;
	expectation: RecentExpectation;
	keep: boolean;
}

interface Boundary {
	event: "begin" | "end" | "error";
	pid: number;
	detail: unknown;
	counters: CounterDump;
}

/**
 * The precondition's reads: the seeded directory's range, as the store's directory read bounds it, and each listed
 * file's row content and parts, as `readFull` reads them. A direct connection: none of them reaches the proxy.
 */
async function observeRecentFixture(dsn: string, fixture: RecentFixture): Promise<RecentFixturePrecondition> {
	const client = connect(dsn);
	try {
		const listing = (await client.unsafe(
			'SELECT path, mtime_ms, byte_len FROM public.omp_session_files WHERE path COLLATE "C" >= $1 ' +
				'AND path COLLATE "C" < $2 ORDER BY mtime_ms DESC, path COLLATE "C" DESC',
			[`${fixture.dir}/`, `${fixture.dir}0`],
		)) as StoredFileRow[];
		const content =
			listing.length === 0
				? []
				: ((await client.unsafe(
						"SELECT 0 AS kind, path, 0 AS start_offset, content FROM public.omp_session_files WHERE path = ANY($1::text[]) " +
							"UNION ALL SELECT 1, path, start_offset, content FROM public.omp_session_files_parts WHERE path = ANY($1::text[])",
						[listing.map(row => row.path)],
					)) as StoredContentRow[]);
		return assessRecentFixture(fixture, listing, content);
	} finally {
		await client.close();
	}
}

async function probeRecentSurface(
	options: RecentProbeOptions,
	operation: RecentSurface,
): Promise<{ ok: boolean; record: Record<string, unknown> }> {
	const tree = treePaths(options.tree);
	const admin = assertSafeDsn(options.adminDsn, "--admin-dsn");
	const template = assertDatabaseName(options.state.seededTemplate, "the seeded template");
	const fixture = recentFixture(options.state.sessionsRoot);
	const runDb = `omp_harness_run_${crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0")}`;
	const runDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-store-recent-"));
	const rawProxyStatements = `${options.out}.${operation}.proxy.jsonl`;
	let rawFd: number | undefined;
	const statements: RecentStatement[] = [];
	const planner = new ScanPlanner();
	let surfaceWindow = false;
	let innerSelection = false;
	let begin: Boundary | undefined;
	let end: Boundary | undefined;
	const marker = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as Boundary;
			if (body.event === "begin" && !begin && !innerSelection) {
				begin = body;
				innerSelection = true;
			} else if ((body.event === "end" || body.event === "error") && innerSelection && !end) {
				end = body;
				innerSelection = false;
			} else return new Response("Unmatched recent-selection boundary", { status: 409 });
			return new Response("ok");
		},
	});
	const adminClient = connect(admin.href);
	const mock = startMockProvider();
	let proxy: CountingProxy | undefined;
	let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	try {
		await adminClient.unsafe(`CREATE DATABASE ${runDb} TEMPLATE ${template} STRATEGY FILE_COPY`);
		await adminClient.unsafe(`ALTER DATABASE ${runDb} IS_TEMPLATE false`);
		const runDsn = databaseDsn(admin, runDb);
		const build = { label: options.label, tree: tree.tree, revision: treeRevision(tree.tree) };
		const fixtureRecord = { database: template, copy: runDb, dir: fixture.dir, receipt: options.receipt };
		const precondition = await observeRecentFixture(runDsn, fixture);
		const cwd = options.cwd ?? precondition.selectedCwd;
		if (!precondition.ok || cwd === null) {
			return {
				ok: false,
				record: { clause: operation, build, fixture: fixtureRecord, precondition, launched: false },
			};
		}
		await fs.promises.mkdir(cwd, { recursive: true });
		await adminClient.unsafe(`ALTER DATABASE ${runDb} SET log_statement = 'all'`);
		rawFd = fs.openSync(rawProxyStatements, "wx");
		const raw = rawFd;
		proxy = await startCountingProxy({
			upstreamHost: admin.hostname === "localhost" ? "127.0.0.1" : admin.hostname,
			upstreamPort: Number(admin.port || 5432),
			keepStatements: 0,
			onStatement(statement) {
				const record: RecentStatement = {
					...statement,
					class: classifyStatement(statement.sql),
					surfaceWindow,
					scope: innerSelection ? "operation" : "outside",
				};
				statements.push(record);
				fs.writeSync(raw, `${JSON.stringify(record)}\n`);
				if (surfaceWindow) planner.add(statement);
			},
		});
		const proxied = new URL(runDsn);
		proxied.hostname = proxy.host;
		proxied.port = String(proxy.port);
		const dsnFile = path.join(runDir, "dsn");
		await Bun.write(dsnFile, proxied.href);
		await fs.promises.chmod(dsnFile, 0o600);
		const counterDir = path.join(runDir, "counters");
		const tmp = path.join(runDir, "tmp");
		await fs.promises.mkdir(tmp);
		writeModelsYml(options.state.agentDir, mock.port);
		const env = cleanEnv(options.state.meta.home, tmp, {
			OMP_SESSION_STORAGE: "sql",
			OMP_SESSION_SQL_DSN_FILE: dsnFile,
			PI_CODING_AGENT_DIR: options.state.agentDir,
			PI_NO_TITLE: "1",
			OMP_STORE_HARNESS_OUT: counterDir,
			OMP_STORE_HARNESS_RECENT_URL: `http://127.0.0.1:${marker.port}/`,
		});
		const argv = [
			process.execPath,
			"--preload",
			PRELOAD,
			"--preload",
			path.join(import.meta.dir, "recent-preload.ts"),
			tree.cli,
			"--mode",
			"rpc",
			"--model",
			`${MOCK_PROVIDER}/${MOCK_MODEL}`,
			"--no-extensions",
			"--no-skills",
			"--no-rules",
			"--no-lsp",
			"--session-dir",
			operation === "continue" ? fixture.dir : path.join(runDir, "initial"),
		];
		if (operation === "continue") argv.push("--continue");
		const deadline = Date.now() + options.timeoutSec * 1000;
		const logFrom = logSize(options.serverLog);
		let channel: RpcChannel | undefined;
		let stderr: Promise<string> | undefined;
		const launch = () => {
			child = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
			stderr = new Response(child.stderr).text();
			channel = new RpcChannel(child, deadline);
		};
		let response: Record<string, unknown> = {};
		let error: string | undefined;
		const ask = async (request: Record<string, unknown>) => {
			const reply = await channel!.request(request, String(request.type));
			if (reply.success !== true) throw new HarnessError(JSON.stringify(reply));
			return reply.data as Record<string, unknown>;
		};
		if (operation === "open-session") {
			launch();
			await channel!.wait(frame => frame.type === "ready", "ready");
		}
		// Idle backends flush table counters after 10 seconds; keep setup scans out of the request's scan delta.
		await Bun.sleep(12_000);
		const scansBefore = await readScans(runDsn);
		const initializationProxyCounts = proxy.counts();
		proxy.reset();
		const started = performance.now();
		surfaceWindow = true;
		try {
			if (operation === "continue") {
				launch();
				await channel!.wait(frame => frame.type === "ready", "ready");
				response = await ask({ id: "recent-state", type: "get_state" });
			} else {
				response = await ask({
					id: "recent-open",
					type: "open_session",
					sessionDir: fixture.dir,
					provider: MOCK_PROVIDER,
					modelId: MOCK_MODEL,
				});
			}
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			surfaceWindow = false;
		}
		const ms = performance.now() - started;
		const surfaceProxyCounts = proxy.counts();
		child!.stdin.end();
		const exitCode = await Promise.race([
			child!.exited,
			Bun.sleep(Math.max(1000, deadline - Date.now())).then(() => null),
		]);
		if (exitCode === null) {
			child!.kill("SIGKILL");
			await child!.exited;
		}
		const stderrText = await stderr;
		await Bun.write(`${options.out}.${operation}.stderr`, stderrText ?? "");
		await awaitBackendsGone(admin.href, runDb);
		await Bun.sleep(1500);
		const logTo = logSize(options.serverLog);
		const scansAfter = await readScans(runDsn);
		const counts = proxy.counts();
		const pids = new Set(
			counts.connections.flatMap(connection => (connection.backendPid === undefined ? [] : [connection.backendPid])),
		);
		const logTally = new StatementTally(fixture.sessionsRoot);
		const logRead = readStatements(
			options.serverLog,
			{ from: logFrom, to: logTo },
			{ database: runDb, pids },
			statement => {
				logTally.add(statement.sql, statement.params);
			},
		);
		const counterDumps: CounterDump[] = [];
		try {
			for (const name of await fs.promises.readdir(counterDir))
				counterDumps.push((await Bun.file(path.join(counterDir, name)).json()) as CounterDump);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const assessment = assessRecentSurface(operation, fixture, response, statements, options.expectation);
		if (error) assessment.violations.push(error);
		if (exitCode !== 0)
			assessment.violations.push(`The CLI exited ${exitCode === null ? "after its deadline" : exitCode}`);
		if (!begin || !end || begin.pid !== child!.pid || end.pid !== child!.pid || end.event !== "end")
			assessment.violations.push("The actual CLI did not complete its observed recent selection");
		if (
			assessment.surfaceWindow.statements !== surfaceProxyCounts.total.statements ||
			assessment.surfaceWindow.completedStatements !== surfaceProxyCounts.total.completedStatements
		)
			assessment.violations.push("The retained surface statements do not match the proxy totals");
		assessment.ok = assessment.violations.length === 0;
		return {
			ok: assessment.ok,
			record: {
				clause: operation,
				build,
				fixture: fixtureRecord,
				precondition,
				launched: true,
				database: runDb,
				argv,
				cwd,
				pid: child!.pid,
				response,
				ms,
				exitCode,
				error,
				rawProxyStatements,
				protocolFrames: channel!.frames,
				initializationProxyCounts,
				surfaceProxyCounts,
				finalProxyCounts: counts,
				selection: { begin, end, memoryDelta: begin && end ? diffDumps(end.counters, begin.counters) : undefined },
				counterDumps,
				scans: { before: scansBefore, after: scansAfter },
				statementLog: {
					file: options.serverLog,
					from: logFrom,
					to: logTo,
					...logRead,
					summary: logTally.summary({
						sessionsRoot: fixture.sessionsRoot,
						roleDir: fixture.dir,
						openedFile: fixture.selected.path,
					}),
				},
				plans: await planner.plan(runDsn),
				assessment,
			},
		};
	} finally {
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
			await child.exited;
		}
		mock.stop();
		marker.stop();
		await proxy?.close();
		if (rawFd !== undefined) fs.closeSync(rawFd);
		try {
			if (!options.keep) await dropHarnessDatabase(admin, adminClient, runDb);
		} finally {
			await adminClient.close();
			if (!options.keep) await fs.promises.rm(runDir, { recursive: true, force: true });
		}
	}
}

export async function runRecentSurfaces(
	options: RecentProbeOptions,
	emit: (record: Record<string, unknown>) => void,
): Promise<boolean> {
	if (!options.receipt.stepsOk) throw new HarnessError("The fixture state does not record completed seed steps");
	const unlock = lockFixture(options.state.meta);
	try {
		let ok = true;
		for (const operation of ["continue", "open-session"] as const) {
			const result = await probeRecentSurface(options, operation);
			emit(result.record);
			ok = result.ok && ok;
		}
		return ok;
	} finally {
		unlock();
	}
}
