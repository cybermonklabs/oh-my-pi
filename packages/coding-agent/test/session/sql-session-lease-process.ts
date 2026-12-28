/**
 * Another omp-like process for the SQL session claim tests (see
 * `LeaseProcess` in `sql-session-lease-fixture.ts`). argv[2] is a JSON
 * `LeaseProcessConfig`; the process opens its own store with claims on, then
 * answers each JSON command line on stdin with one JSON report line:
 *
 * - `{ op: "claim", sessionId, path, read?, waitMs? }`: claim the session at open, as a resume does, waiting up to
 *   `waitMs` for another holder; `held`, and with `read` the session's stored content read right after the claim.
 * - `{ op: "release", sessionId }`: give that claim up and drain.
 * - `{ op: "hold", file, sessionDir, subagent? }`: open the session file, claim it at open and write one
 *   turn; with `subagent`, also open that subagent transcript (under the session's artifacts directory).
 * - `{ op: "open", file, sessionDir }`: open the session file as the held session without claiming it, as
 *   inspection does; its first write claims it.
 * - `{ op: "append", text, contested? }`: write one more turn to the held session; `error` names a
 *   failure. With `contested`, another store that claims nothing (an older build) appends an entry to
 *   the session first, and again right before each full write, so the append and every full write meet
 *   a changed file.
 * - `{ op: "appendSubagent", text }`: the same for the held subagent transcript.
 * - `{ op: "closeHeld" }`: close the held session's manager, leaving the subagent transcript's open.
 * - `{ op: "openSubagent", file }`: close the held subagent transcript's manager, if any, and open `file` as the
 *   held subagent transcript instead.
 * - `{ op: "rewrite", contested? }`: publish the held session's whole transcript again
 *   (`rewriteEntries`); with `contested`, another store that claims nothing (an older build) appends
 *   an entry to the session right before each full write, so every one meets a changed file.
 * - `{ op: "resume", args, cwd, sessionStart?, settings?, turns? }`: run the CLI's `createSessionManager`
 *   on `args` with `settings` (with the store as the default storage), optionally start an agent
 *   session whose extension records the session id at `session_start`, then write `turns` turns (1).
 *   With `LeaseProcessConfig.ageLeaseOnWait`, the real acquisition ages its lease through SQL after the CLI's
 *   own wait callback and before the next poll, on a clock advanced only by its requested polling steps.
 * - `{ op: "defaultSessionDir", cwd }`: the session directory this process's home gives `cwd`.
 * - `{ op: "create", cwd, sessionDir }`: start a new session there and write one turn, claiming it at
 *   that first write.
 * - `{ op: "switch", via, cwd, scratchDir, file?, dir? }`: start an agent session on a new session in
 *   `scratchDir`, then open `file` with `switchSession` (`via: "switch"`), or the newest session of
 *   `dir` as RPC `open_session` does (`via: "rpc"`), recording every `session_start` and
 *   `session_switch` with the id it saw and when, and the manager's id once a second while it
 *   switches (as an extension's heartbeat reads it), then write one turn.
 * - `{ op: "openWaiting", file, sessionDir, waitMs, closeOnWait?, gate?, gateMs? }`: open the session file and start the claim
 *   an explicit resume takes (`claimOpenedSession` with `waitMs`); answer once the claim says it waits for another
 *   holder (`waiting: true`), or once it settled without waiting (`waiting: false`). With `closeOnWait`, the
 *   claim's `onWait` starts closing the manager and then blocks the thread until `waitMs` has passed, so the wait
 *   is over by the time it looks at the clock again. With `gate` (a file path), `onWait` writes `<gate>.waiting`
 *   and blocks the thread until the file `gate` exists (at most `gateMs`, by default `waitMs`), so the claim makes
 *   no further attempt until the test opens the gate; a gate opened after the wait ended leaves one final attempt.
 * - `{ op: "closeWaiting" }`: close that manager while its claim may still wait.
 * - `{ op: "settleWaiting" }`: wait for that claim to settle; `held` is whether any process, this one
 *   included, holds the session's lease then.
 * - `{ op: "write", path, content }`: write `content` as the whole file at `path` through this process's store and
 *   drain it, so the answer comes once the store committed the write.
 *
 * It closes its sessions and exits when stdin ends.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureSqliteOfdLocks } from "@oh-my-pi/pi-natives/sqlite-locks";
import { parseArgs } from "../../src/cli/args";
import { Settings } from "../../src/config/settings";
import { createSessionManager } from "../../src/main";
import { findRpcOpenSessionTarget, openRpcSession } from "../../src/modes/rpc/rpc-mode";
import { initializeExtensions } from "../../src/modes/runtime-init";
import { createAgentSession } from "../../src/sdk";
import { SessionManager, type SessionPersistenceNotice } from "../../src/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
	setDefaultSessionStorage,
} from "../../src/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "../../src/session/sql-session-storage";
import { SQL } from "bun";
import { openTestSqlClient } from "../helpers/sql-session-storage";

interface Config {
	dsn: string;
	table: string;
	leaseTable: string;
	lease?: { expiryMs: number; heartbeatMs: number };
	/** `file`: run on file storage instead, for the paths only it has. */
	storage?: "file";
	/** See `LeaseProcessConfig.holderLookupMs`. */
	holderLookupMs?: number;
	/** See `LeaseProcessConfig.durable`. */
	durable?: boolean;
	/** See `LeaseProcessConfig.ageLeaseOnWait`. */
	ageLeaseOnWait?: { adapter: "postgres" | "mysql"; ms: number };
	/** See `LeaseProcessConfig.claimWaitMs`. */
	claimWaitMs?: number;
}

interface AcquisitionClock {
	active: boolean;
	now: number;
	aging: Promise<void> | undefined;
}

const acquisitionClock = new AsyncLocalStorage<AcquisitionClock>();

/**
 * Driver callbacks must retain real time even when a product acquisition awaits their SQL. Only the product's
 * transaction callback re-enters the acquisition context; pool work, statements and connection cleanup do not.
 */
function clockIsolatedClient(client: SqlSessionStorageClient): SqlSessionStorageClient {
	const reserve = client.reserve?.bind(client);
	const executor = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => acquisitionClock.exit(async () => await connection.unsafe(query, values)),
	});
	return {
		options: client.options,
		unsafe: executor(client).unsafe,
		transaction(callback) {
			const clock = acquisitionClock.getStore();
			return acquisitionClock.exit(() =>
				client.transaction(connection => {
					return clock
						? acquisitionClock.run(clock, () => callback(executor(connection)))
						: callback(executor(connection));
				}),
			);
		},
		...(reserve
			? {
					async reserve() {
						const connection = await acquisitionClock.exit(async () => await reserve());
						return {
							...executor(connection),
							release: () => acquisitionClock.exit(() => connection.release()),
							close: () => acquisitionClock.exit(() => connection.close()),
						};
					},
				}
			: {}),
		end: () => acquisitionClock.exit(() => client.end?.() ?? Promise.resolve()),
	};
}

// Like the CLI, install the SQLite lock shim before any connection can take POSIX locks.
if (process.platform === "linux") ensureSqliteOfdLocks();

const config = JSON.parse(process.argv[2] ?? "{}") as Config;
const connect = (): InstanceType<typeof SQL> => (config.durable ? new SQL(config.dsn) : openTestSqlClient(config.dsn));
const client = config.storage === "file" ? undefined : connect();
const storage: SessionStorage & { refresh?: () => Promise<void> } = client
	? await SqlSessionStorage.create({
			client: config.ageLeaseOnWait ? clockIsolatedClient(client) : client,
			table: config.table,
			leaseTable: config.leaseTable,
			claims: true,
			...(config.lease ? { lease: config.lease } : {}),
		})
	: new FileSessionStorage();
setDefaultSessionStorage(storage);
// A store loads no row when it opens; this process's ops read and write paths across directories synchronously,
// so it loads every row first, as a store that loaded them when it opened did.
await storage.refresh?.();
if (config.holderLookupMs !== undefined) {
	const lookup = storage.sessionClaimHolder?.bind(storage);
	const delayMs = config.holderLookupMs;
	(storage as { sessionClaimHolder?: SessionStorage["sessionClaimHolder"] }).sessionClaimHolder = async sessionId => {
		await Bun.sleep(delayMs);
		return lookup?.(sessionId);
	};
}
if (config.claimWaitMs !== undefined && storage.acquireSessionClaim) {
	const acquire = storage.acquireSessionClaim.bind(storage);
	const waitMs = config.claimWaitMs;
	storage.acquireSessionClaim = (sessionId, sessionPath, options) =>
		acquire(sessionId, sessionPath, options?.waitMs === undefined ? options : { ...options, waitMs });
}

const releases = new Map<string, () => void>();
const managers: SessionManager[] = [];
let held: SessionManager | undefined;
let subagent: SessionManager | undefined;
let notices: SessionPersistenceNotice[] = [];
/** The claim `openWaiting` started, and the session id it claims. */
let waitingClaim: { sessionId: string; settled: Promise<void> } | undefined;

function report(fields: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(fields)}\n`);
}

function describe(manager: SessionManager): Record<string, unknown> {
	return { sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), notices };
}

async function writeTurn(manager: SessionManager, text: string): Promise<void> {
	manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	await manager.flush();
}

/** Write one turn to `manager`, reporting where it went and any failure rather than throwing. */
async function appendTo(manager: SessionManager | undefined, text: string): Promise<Record<string, unknown>> {
	if (!manager) throw new Error("no such session is held");
	let error: string | undefined;
	try {
		await writeTurn(manager, text);
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
	}
	return { sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), notices, error };
}

function adopt(manager: SessionManager): SessionManager {
	managers.push(manager);
	held = manager;
	notices = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	return manager;
}

/** An agent session on `manager` whose extension records each session event with the id it saw. */
async function startAgentSession(manager: SessionManager, cwd: string) {
	const events: Array<{ type: string; id: string; at: number }> = [];
	const { session } = await createAgentSession({
		cwd,
		sessionManager: manager,
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		settings: Settings.isolated({ "compaction.enabled": false }),
		extensions: [
			pi => {
				pi.on("session_start", (_event, ctx) => {
					events.push({ type: "session_start", id: ctx.sessionManager.getSessionId(), at: Date.now() });
				});
				pi.on("session_switch", (_event, ctx) => {
					events.push({ type: "session_switch", id: ctx.sessionManager.getSessionId(), at: Date.now() });
				});
			},
		],
	});
	await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
	return { session, events };
}

/**
 * The killed-holder row controls only this acquisition's polling steps, not the CLI's wait value or SQL results.
 * An unrelated async chain delegates to the original clocks, and timers created by the acquisition are detached.
 */
function ageLeaseOnAcquisitionWait(adapter: "postgres" | "mysql", ms: number): () => void {
	if (!storage.acquireSessionClaim) throw new Error("the resume has no SQL acquisition to coordinate");
	const acquire = storage.acquireSessionClaim;
	let attached = true;
	storage.acquireSessionClaim = async (sessionId, sessionPath, options) => {
		storage.acquireSessionClaim = acquire;
		attached = false;
		const nowAsGiven = performance.now;
		const nowDescriptor = Object.getOwnPropertyDescriptor(performance, "now");
		const sleepAsGiven = Bun.sleep;
		const sleepDescriptor = Object.getOwnPropertyDescriptor(Bun, "sleep");
		const intervalAsGiven = globalThis.setInterval;
		const timeoutAsGiven = globalThis.setTimeout;
		const clock: AcquisitionClock = { active: true, now: nowAsGiven.call(performance), aging: undefined };
		try {
			// A non-configurable own property rejects `configurable: true`; keep every attribute as found instead.
			Object.defineProperty(performance, "now", {
				configurable: nowDescriptor?.configurable ?? true,
				enumerable: nowDescriptor?.enumerable ?? false,
				writable: nowDescriptor?.writable ?? true,
				value: () => {
					const current = acquisitionClock.getStore();
					return current?.active ? current.now : nowAsGiven.call(performance);
				},
			});
			Object.defineProperty(Bun, "sleep", {
				configurable: sleepDescriptor?.configurable ?? true,
				enumerable: sleepDescriptor?.enumerable ?? false,
				writable: sleepDescriptor?.writable ?? true,
				value: (...args: Parameters<typeof Bun.sleep>) => {
					const current = acquisitionClock.getStore();
					const delay = args[0];
					if (!current?.active || typeof delay !== "number") return sleepAsGiven(...args);
					return (async () => {
						if (current.aging) await current.aging;
						else await acquisitionClock.exit(() => sleepAsGiven(...args));
						current.now += delay;
					})();
				},
			});
			globalThis.setInterval = ((...args: Parameters<typeof setInterval>) =>
				acquisitionClock.exit(() => intervalAsGiven(...args))) as typeof setInterval;
			globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) =>
				acquisitionClock.exit(() => timeoutAsGiven(...args))) as typeof setTimeout;
			return await acquisitionClock.run(clock, () =>
				acquire.call(storage, sessionId, sessionPath, {
					...options,
					onLost: options?.onLost ? () => acquisitionClock.exit(() => options.onLost?.()) : undefined,
					onWait: holder => {
						acquisitionClock.exit(() => options?.onWait?.(holder));
						if (clock.aging) return;
						const placeholders = adapter === "postgres" ? ["$1", "$2"] : ["?", "?"];
						clock.aging = acquisitionClock.exit(async () => {
							const ager = new SQL(config.dsn);
							try {
								await ager.unsafe(
									`UPDATE ${config.leaseTable} SET heartbeat_at = heartbeat_at - ${placeholders[0]} ` +
										`WHERE session_id = ${placeholders[1]}`,
									[ms, sessionId],
								);
							} finally {
								await ager.end();
							}
						});
						// The next acquisition poll awaits this promise; avoid an early unhandled rejection if it fails.
						void clock.aging.catch(() => undefined);
					},
				}),
			);
		} finally {
			clock.active = false;
			try {
				await clock.aging;
			} finally {
				globalThis.setTimeout = timeoutAsGiven;
				globalThis.setInterval = intervalAsGiven;
				if (sleepDescriptor) Object.defineProperty(Bun, "sleep", sleepDescriptor);
				else Reflect.deleteProperty(Bun, "sleep");
				if (nowDescriptor) Object.defineProperty(performance, "now", nowDescriptor);
				else Reflect.deleteProperty(performance, "now");
			}
		}
	};
	return () => {
		if (attached) storage.acquireSessionClaim = acquire;
	};
}

async function resume(command: Record<string, unknown>): Promise<Record<string, unknown>> {
	const args = command.args as string[];
	const cwd = String(command.cwd);
	const started = Date.now();
	let stderr = "";
	const write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
		stderr += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return write(chunk, ...rest);
	}) as typeof process.stderr.write;
	let manager: SessionManager | undefined;
	let restoreAcquisition: (() => void) | undefined;
	try {
		const aging = config.ageLeaseOnWait;
		if (aging) {
			delete config.ageLeaseOnWait;
			restoreAcquisition = ageLeaseOnAcquisitionWait(aging.adapter, aging.ms);
		}
		manager = await createSessionManager(
			parseArgs(args),
			cwd,
			Settings.isolated((command.settings as Record<string, unknown> | undefined) ?? {}),
		);
	} finally {
		process.stderr.write = write;
		restoreAcquisition?.();
	}
	if (!manager) throw new Error("createSessionManager returned no session");
	adopt(manager);
	const elapsedMs = Date.now() - started;
	let sessionStartId: string | undefined;
	if (command.sessionStart === true) {
		const { events } = await startAgentSession(manager, cwd);
		sessionStartId = events.find(event => event.type === "session_start")?.id;
	}
	const turns = typeof command.turns === "number" ? command.turns : 1;
	for (let n = 0; n < turns; n++) await writeTurn(manager, `resumed by ${process.pid}${n > 0 ? ` (${n + 1})` : ""}`);
	return { ...describe(manager), sessionStartId, elapsedMs, stderr };
}

/**
 * Another store that claims nothing (an older build), and a hook on this
 * process's store that has it append an entry to `file` right before each
 * full write of `file`. Returns that append.
 */
async function contest(file: string): Promise<() => Promise<void>> {
	const other: SessionStorage =
		config.storage === "file"
			? new FileSessionStorage()
			: await SqlSessionStorage.create({
					client: connect(),
					table: config.table,
					leaseTable: config.leaseTable,
				});
	// Every row loaded, as an older build's store loaded them when it opened.
	await other.refresh?.();
	let n = 0;
	const foreign = async () => {
		n++;
		const writer = other.openWriter(file);
		await writer.append(
			`${JSON.stringify({ type: "message", id: `foreign${n}`, parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: `foreign ${n}`, timestamp: n } })}\n`,
		);
		await writer.close();
		await other.drain();
	};
	const publish = storage.writeTextAtomic.bind(storage);
	storage.writeTextAtomic = async (target, content, options) => {
		if (path.resolve(target) === path.resolve(file)) await foreign();
		return publish(target, content, options);
	};
	return foreign;
}

/** The `append` op with `contested`: see the header. */
async function appendContested(text: string): Promise<Record<string, unknown>> {
	const file = held?.getSessionFile();
	if (!held || !file) throw new Error("no session is held");
	await (
		await contest(file)
	)();
	return appendTo(held, text);
}

/** The `rewrite` op: see the header. */
async function rewrite(contested: boolean): Promise<Record<string, unknown>> {
	const manager = held;
	const file = manager?.getSessionFile();
	if (!manager || !file) throw new Error("no session is held");
	if (contested) await contest(file);
	let error: string | undefined;
	try {
		await manager.rewriteEntries();
		await manager.flush();
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
	}
	return { ...describe(manager), error };
}

async function switchTo(command: Record<string, unknown>): Promise<Record<string, unknown>> {
	const cwd = String(command.cwd);
	const manager = adopt(SessionManager.create(cwd, String(command.scratchDir), storage));
	const { session, events } = await startAgentSession(manager, cwd);
	const scratchId = manager.getSessionId();
	const started = Date.now();
	// As an extension's heartbeat does: read the manager's id once a second, with no session event.
	const polled = new Set<string>();
	const poll = setInterval(() => polled.add(session.sessionManager.getSessionId()), 1000);
	try {
		if (command.via === "rpc") {
			const target = await findRpcOpenSessionTarget(session, { sessionDir: String(command.dir) });
			await openRpcSession(session, target);
		} else await session.switchSession(String(command.file));
	} finally {
		clearInterval(poll);
	}
	const elapsedMs = Date.now() - started;
	await writeTurn(session.sessionManager, `switched by ${process.pid}`);
	return {
		...describe(session.sessionManager),
		events: events.map(event => ({ type: event.type, id: event.id, afterSwitchStartMs: event.at - started })),
		polled: [...polled],
		scratchId,
		elapsedMs,
	};
}

async function handle(command: Record<string, unknown>): Promise<Record<string, unknown>> {
	switch (command.op) {
		case "claim": {
			const sessionId = String(command.sessionId);
			const file = String(command.path);
			const waitMs = typeof command.waitMs === "number" ? command.waitMs : undefined;
			const release = await storage.acquireSessionClaim?.(sessionId, file, { waitMs });
			if (release) releases.set(sessionId, release);
			if (command.read !== true) return { held: Boolean(release) };
			await storage.refresh?.();
			return { held: Boolean(release), content: storage.existsSync(file) ? await storage.readText(file) : null };
		}
		case "release": {
			releases.get(String(command.sessionId))?.();
			releases.delete(String(command.sessionId));
			await storage.drain();
			return {};
		}
		case "open":
			return describe(
				adopt(
					await SessionManager.open(String(command.file), String(command.sessionDir), storage, {
						suppressBreadcrumb: true,
					}),
				),
			);
		case "hold": {
			const manager = adopt(
				await SessionManager.open(String(command.file), String(command.sessionDir), storage, {
					suppressBreadcrumb: true,
				}),
			);
			await manager.claimOpenedSession();
			const wrote = await appendTo(manager, `held by ${process.pid}`);
			if (typeof command.subagent === "string") {
				subagent = await SessionManager.open(command.subagent, undefined, storage, { suppressBreadcrumb: true });
				managers.push(subagent);
			}
			return wrote;
		}
		case "append":
			return command.contested === true
				? appendContested(String(command.text))
				: appendTo(held, String(command.text));
		case "appendSubagent":
			return appendTo(subagent, String(command.text));
		case "closeHeld": {
			await held?.close();
			return { sessionFile: held?.getSessionFile() };
		}
		case "openSubagent": {
			await subagent?.close().catch(() => undefined);
			subagent = await SessionManager.open(String(command.file), undefined, storage, { suppressBreadcrumb: true });
			managers.push(subagent);
			return { sessionFile: subagent.getSessionFile() };
		}
		case "rewrite":
			return rewrite(command.contested === true);
		case "resume":
			return resume(command);
		case "defaultSessionDir":
			return { sessionDir: SessionManager.getDefaultSessionDir(String(command.cwd)) };
		case "create": {
			const manager = adopt(SessionManager.create(String(command.cwd), String(command.sessionDir), storage));
			await manager.ensureOnDisk();
			await writeTurn(manager, `created by ${process.pid}`);
			return describe(manager);
		}
		case "write": {
			await storage.writeText(String(command.path), String(command.content));
			await storage.drain();
			return {};
		}
		case "switch":
			return switchTo(command);
		case "openWaiting": {
			const manager = adopt(
				await SessionManager.open(String(command.file), String(command.sessionDir), storage, {
					suppressBreadcrumb: true,
				}),
			);
			const waits = Promise.withResolvers<boolean>();
			const waitMs = Number(command.waitMs);
			const settled = manager.claimOpenedSession({
				waitMs,
				onWait: () => {
					if (command.closeOnWait === true) {
						void manager.close();
						Bun.sleepSync(waitMs + 20);
					}
					// The claim calls onWait in its loop, before it sleeps and tries again: blocking here holds that attempt.
					if (typeof command.gate === "string") {
						fs.writeFileSync(`${command.gate}.waiting`, "");
						const gateMs = typeof command.gateMs === "number" ? command.gateMs : waitMs;
						const until = Date.now() + gateMs;
						while (!fs.existsSync(command.gate) && Date.now() < until) Bun.sleepSync(20);
						if (!fs.existsSync(command.gate)) {
							// A gate that never opened ends the claim here: it makes no further attempt, and the answer fails.
							const closed = new Error(`the gate ${command.gate} did not open within ${gateMs} ms`);
							waits.reject(closed);
							throw closed;
						}
					}
					waits.resolve(true);
				},
			});
			waitingClaim = { sessionId: manager.getSessionId(), settled };
			return { waiting: await Promise.race([waits.promise, settled.then(() => false)]) };
		}
		case "closeWaiting":
			await held?.close();
			return {};
		case "settleWaiting": {
			if (!waitingClaim) throw new Error("no claim is waiting");
			await waitingClaim.settled;
			return { held: isSessionLeaseHeld(waitingClaim.sessionId) };
		}
		default:
			throw new Error(`unknown command ${JSON.stringify(command.op)}`);
	}
}

report({});
for await (const line of console) {
	if (!line.trim()) continue;
	try {
		report(await handle(JSON.parse(line) as Record<string, unknown>));
	} catch (err) {
		report({ error: err instanceof Error ? err.message : String(err) });
	}
}
for (const manager of managers) await manager.close().catch(() => undefined);
for (const release of releases.values()) release();
await storage.drain().catch(() => undefined);
await client?.end();
process.exit(0);
