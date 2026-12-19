/**
 * Runs one startup route of `test/thread/legacy-pi-startup-routes.test.ts` in a process of its own, from the
 * instrumented copy that test builds. Its argument names the run: `<kind>/<route>`, or a planted control's
 * variant of one.
 *
 * The observer is this module's first import, so the vehicle's own realm is observed like every Worker realm it
 * starts. The vehicle starts the route's Worker the way the product does, drives its protocol, and writes one line
 * per barrier to stdout. A `cut` line lists how many records each realm of this process had written at that
 * moment; the test takes each event's window from the realms' record files between two cuts. A cut taken when a
 * message arrived holds every record its realm wrote before posting it, because the observer writes synchronously.
 *
 * CLI-host runs start the Worker on the copy's `cli.ts` with the kind's selector, in the shape of the product's
 * host branch (`new Worker(hostEntry, { type: "module", argv: [selector] })`). Direct runs call the product's own
 * start function, which loads the kind's worker module directly because this process declares no worker host.
 * Product modules are imported per run, so the host realm evaluates only the modules of the route it runs.
 */
import { observationDirectory } from "./observer.cjs";
import type * as Fs from "node:fs";
import type * as Os from "node:os";
import type * as Path from "node:path";
import type { ToolSession } from "../../../src/sdk";
import type { BrowserHandle } from "../../../src/tools/browser/registry";
import { PLANTED_ARM_MESSAGE, VEHICLE_LINE_PREFIX } from "./names";
import { plantedConfigRead, plantedTomlParse } from "./plants";

// Required, not imported: an entry module that imports `node:fs` itself has Bun build the realm's `node:fs`
// namespace before the observer can wrap it (observer.cjs), and the vehicle is its realm's entry module.
const fs: typeof Fs = require("node:fs");
const os: typeof Os = require("node:os");
const path: typeof Path = require("node:path");

/** How long the vehicle waits for one reply, exit or result before it records that none came. */
const WAIT_MS = 30_000;
const CLI = new URL("../../../src/cli.ts", import.meta.url).href;
/** A legacy broker PTY replay: a line overwritten by a coloured one, as the product's smoke replays. */
const TERMINAL_OUTPUT = "old\r\x1b[2K\x1b[1;32mready\x1b[0m";
const TERMINAL_OPTIONS = { head: false, maxRows: 10 };

function fixtureUrl(name: string): string {
	return new URL(`./${name}`, import.meta.url).href;
}

function describeError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function emit(value: Record<string, unknown>): void {
	// Synchronous: a parent-watchdog run ends with this process killed, and no line written before may be lost.
	fs.writeSync(1, `${VEHICLE_LINE_PREFIX}${JSON.stringify(value)}\n`);
}

function cut(label: string): void {
	const files: Record<string, number> = {};
	const prefix = `${process.pid}-`;
	for (const name of fs.readdirSync(observationDirectory)) {
		if (!name.startsWith(prefix)) continue;
		// Complete lines only: a record still being appended belongs to a later cut.
		files[name] = fs.readFileSync(path.join(observationDirectory, name), "utf8").split("\n").length - 1;
	}
	emit({ cut: label, files });
}

async function within<T>(promise: Promise<T>, timeoutMs = WAIT_MS): Promise<T | undefined> {
	const timeout = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => timeout.resolve(undefined), timeoutMs);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

function typed(type: string): (message: unknown) => boolean {
	return message => typeof message === "object" && message !== null && Reflect.get(message, "type") === type;
}

function typeOf(message: unknown): string {
	if (typeof message !== "object" || message === null) return typeof message;
	const type: unknown = Reflect.get(message, "type") ?? Reflect.get(message, "kind");
	return typeof type === "string" ? type : "object";
}

/** Every message one source delivered, in order, and waits for the first that matches. */
class MessageLog {
	readonly messages: unknown[] = [];
	readonly #waiters = new Set<{ matches: (message: unknown) => boolean; resolve: (message: unknown) => void }>();

	push(message: unknown): void {
		this.messages.push(message);
		for (const waiter of this.#waiters) {
			if (!waiter.matches(message)) continue;
			this.#waiters.delete(waiter);
			waiter.resolve(message);
		}
	}

	/** The first message so far or later that `matches` accepts; undefined after the wait. */
	waitFor(matches: (message: unknown) => boolean): Promise<unknown> {
		const found = this.messages.find(matches);
		if (found !== undefined) return Promise.resolve(found);
		const waiter = { matches, ...Promise.withResolvers<unknown>() };
		this.#waiters.add(waiter);
		return within(waiter.promise).finally(() => this.#waiters.delete(waiter));
	}

	/** The types of the messages after the first that `matches` accepts. */
	typesAfter(matches: (message: unknown) => boolean): string[] {
		const index = this.messages.findIndex(matches);
		return index === -1 ? [] : this.messages.slice(index + 1).map(typeOf);
	}
}

interface ObservedWorker {
	readonly worker: Worker;
	readonly log: MessageLog;
	readonly errors: string[];
	readonly exited: Promise<number>;
}

function observeWorker(worker: Worker): ObservedWorker {
	const log = new MessageLog();
	const errors: string[] = [];
	const exited = Promise.withResolvers<number>();
	worker.addEventListener("message", event => log.push(event.data));
	worker.addEventListener("error", event => errors.push(event.error ? describeError(event.error) : event.message));
	worker.addEventListener("close", event => exited.resolve(event.code));
	return { worker, log, errors, exited: exited.promise };
}

async function subagentCliHost(): Promise<void> {
	cut("start");
	const route = observeWorker(new Worker(CLI, { type: "module", argv: ["__omp_worker_subagent"] }));
	const channel = new MessageChannel();
	// Posted before the realm can have a handler: the host's inbox must hold it until the entry binds.
	route.worker.postMessage(
		{ type: "subagent-worker-init", threadId: "w1", replyPort: channel.port2, counter: new SharedArrayBuffer(4) },
		[channel.port2],
	);
	const ready = await route.log.waitFor(typed("subagent-worker-ready"));
	cut("ready");
	emit({
		observation: "readiness",
		reached: ready !== undefined,
		signal: "subagent-worker-ready",
		errors: route.errors,
	});
	route.worker.terminate();
	await within(route.exited);
	channel.port1.close();
}

async function subagentDirect(entry?: string): Promise<void> {
	const { SubagentWorker } = await import("../../../src/thread/subagent-worker");
	cut("start");
	const worker = new SubagentWorker(entry === undefined ? {} : { entry: new URL(`./${entry}`, import.meta.url) });
	const release = worker.retain();
	const outcome = await within(
		worker.ready.then(
			() => "ready",
			error => `failed: ${describeError(error)}`,
		),
	);
	cut("ready");
	emit({
		observation: "readiness",
		reached: outcome === "ready",
		signal: "SubagentWorker.ready",
		detail: outcome ?? "no answer",
	});
	release();
	worker.terminate("legacy startup routes: done");
	await within(worker.ended);
}

/** A local port that refuses connections: this process opens it and closes it again. */
function refusedPort(): number {
	const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = listener.port;
	listener.stop(true);
	return port;
}

async function tabWorker(url: string, argv?: string[]): Promise<void> {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-startup-routes-tab-"));
	const uploadDir = path.join(scratch, "uploads");
	fs.mkdirSync(uploadDir);
	try {
		cut("start");
		const route = observeWorker(
			argv ? new Worker(url, { type: "module", argv }) : new Worker(url, { type: "module" }),
		);
		// The supervisor's own first message (initializeTabWorker), posted before the realm can have a handler. Its
		// endpoint refuses connections, so the core answers init-failed without a browser.
		route.worker.postMessage({
			type: "init",
			payload: {
				mode: "headless",
				browserWSEndpoint: `ws://127.0.0.1:${refusedPort()}/devtools/browser/legacy-startup-routes`,
				safeDir: scratch,
				uploadDir,
				emulateViewport: true,
			},
		});
		const failed = await route.log.waitFor(typed("init-failed"));
		cut("ready");
		emit({ observation: "readiness", reached: failed !== undefined, signal: "init-failed", errors: route.errors });
		route.worker.postMessage({ type: "close" });
		const closed = await route.log.waitFor(typed("closed"));
		// The core sent `closed` and closed its own port: from here on its transport is closed.
		cut("close");
		route.worker.terminate();
		const code = await within(route.exited);
		cut("exited");
		emit({
			observation: "shutdown",
			closedReplies: route.log.messages.filter(typed("closed")).length,
			closed: closed !== undefined,
			messagesAfterClose: route.log.typesAfter(typed("closed")),
			exited: code !== undefined,
			code,
		});
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}

async function computerCliHost(url: string, armPlant: boolean): Promise<void> {
	cut("start");
	const route = observeWorker(new Worker(url, { type: "module", argv: ["__omp_worker_computer"] }));
	route.worker.postMessage({ type: "ping", id: "legacy-startup-routes" });
	const [ready, pong] = await Promise.all([route.log.waitFor(typed("ready")), route.log.waitFor(typed("pong"))]);
	cut("ready");
	emit({
		observation: "readiness",
		reached: ready !== undefined && pong !== undefined,
		signal: "ready+pong",
		errors: route.errors,
	});
	const flag = armPlant ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
	if (flag) route.worker.postMessage({ type: PLANTED_ARM_MESSAGE, flag });
	route.worker.postMessage({ type: "close" });
	const closed = await route.log.waitFor(typed("closed"));
	cut("close");
	let planted: boolean | undefined;
	if (flag) {
		Atomics.store(flag, 0, 1);
		const deadline = Date.now() + WAIT_MS;
		while (Atomics.load(flag, 0) !== 2 && Date.now() < deadline) await Bun.sleep(5);
		planted = Atomics.load(flag, 0) === 2;
	}
	route.worker.terminate();
	const code = await within(route.exited);
	cut("exited");
	emit({
		observation: "shutdown",
		closedReplies: route.log.messages.filter(typed("closed")).length,
		closed: closed !== undefined,
		messagesAfterClose: route.log.typesAfter(typed("closed")),
		exited: code !== undefined,
		code,
		planted,
	});
}

async function computerDirect(): Promise<void> {
	const { spawnComputerWorker } = await import("../../../src/tools/computer/supervisor");
	cut("start");
	const handle = spawnComputerWorker();
	const log = new MessageLog();
	const errors: string[] = [];
	const exited = Promise.withResolvers<true>();
	handle.onMessage(message => log.push(message));
	handle.onError(error => {
		if (error.message === "Computer worker exited") exited.resolve(true);
		else errors.push(describeError(error));
	});
	handle.send({ type: "ping", id: "legacy-startup-routes" });
	const [ready, pong] = await Promise.all([log.waitFor(typed("ready")), log.waitFor(typed("pong"))]);
	cut("ready");
	emit({ observation: "readiness", reached: ready !== undefined && pong !== undefined, signal: "ready+pong", errors });
	handle.send({ type: "close" });
	const closed = await log.waitFor(typed("closed"));
	cut("close");
	await handle.terminate();
	const ended = await within(exited.promise);
	cut("exited");
	emit({
		observation: "shutdown",
		closedReplies: log.messages.filter(typed("closed")).length,
		closed: closed !== undefined,
		messagesAfterClose: log.typesAfter(typed("closed")),
		exited: ended === true,
	});
}

async function jsEvalCliHost(): Promise<void> {
	cut("start");
	const route = observeWorker(new Worker(CLI, { type: "module", argv: ["__omp_worker_js_eval"] }));
	const channel = new MessageChannel();
	const outbox = new MessageLog();
	channel.port1.onmessage = event => outbox.push(event.data);
	// Both posted before the realm can have a handler, in the order `spawnBunWorker` and `initWorker` post them.
	route.worker.postMessage({ type: "outbox", port: channel.port2 }, [channel.port2]);
	route.worker.postMessage({ type: "init", snapshot: { cwd: process.cwd(), sessionId: "legacy-startup-routes" } });
	const ready = await outbox.waitFor(typed("ready"));
	cut("ready");
	emit({ observation: "readiness", reached: ready !== undefined, signal: "ready", errors: route.errors });
	route.worker.postMessage({ type: "close" });
	const closed = await outbox.waitFor(typed("closed"));
	cut("close");
	// After its `closed` acknowledgement the worker exits by itself (eval/js/worker-entry.ts, transport close).
	const code = await within(route.exited);
	if (code === undefined) route.worker.terminate();
	cut("exited");
	emit({
		observation: "shutdown",
		closedReplies: outbox.messages.filter(typed("closed")).length,
		closed: closed !== undefined,
		messagesAfterClose: outbox.typesAfter(typed("closed")),
		exited: code !== undefined,
		code,
	});
	channel.port1.close();
}

async function jsEvalDirect(plant?: () => void): Promise<void> {
	const contexts = await import("../../../src/eval/js/context-manager");
	const { Settings } = await import("../../../src/config/settings");
	const { logger } = await import("@oh-my-pi/pi-utils");
	const fallbackLogs: string[] = [];
	const unregister = logger.registerLogSink(event => {
		if (!event.message.startsWith("JS eval subprocess spawn failed")) return;
		fallbackLogs.push(event.message);
		plant?.();
	});
	const restore = contexts.setJsEvalWorkerFactoriesForTests({
		spawnProcess() {
			cut("fallback");
			throw new Error("legacy startup routes: the evaluator subprocess is refused");
		},
	});
	try {
		const session: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({}),
		};
		cut("start");
		let value: unknown;
		let failure: string | undefined;
		try {
			const result = await within(
				contexts.executeInVmContext({
					sessionKey: "legacy-startup-routes",
					sessionId: "legacy-startup-routes",
					cwd: process.cwd(),
					session,
					code: "1 + 2",
					filename: "legacy-startup-routes.js",
					runState: {},
				}),
			);
			if (result === undefined) failure = "no result";
			else value = result.value;
		} catch (error) {
			failure = describeError(error);
		}
		cut("ready");
		emit({
			observation: "readiness",
			reached: failure === undefined,
			signal: "cell result",
			value,
			failure,
			fallbackLogs,
		});
		cut("close");
		const disposed = await within(contexts.disposeAllVmContexts().then(() => true));
		cut("exited");
		emit({ observation: "shutdown", exited: disposed === true });
	} finally {
		restore();
		unregister();
	}
}

async function terminalOutputHosted(url: string, replays: number): Promise<void> {
	for (let replay = 1; replay <= replays; replay++) {
		const label = replay === 1 ? "" : `replay-${replay}-`;
		cut(`${label}start`);
		const route = observeWorker(new Worker(url, { type: "module", argv: ["__omp_worker_terminal_output"] }));
		route.worker.postMessage({ output: TERMINAL_OUTPUT, options: TERMINAL_OPTIONS });
		const result = await route.log.waitFor(
			message => typeof message === "object" && message !== null && "ok" in message,
		);
		cut(`${label}ready`);
		// The worker closed its own port right after its one reply (launch/terminal-output-worker.ts).
		cut(`${label}close`);
		route.worker.terminate();
		const code = await within(route.exited);
		cut(`${label}exited`);
		emit({
			observation: "replay",
			replay,
			result: result ?? null,
			messagesAfterResult: route.log.messages.length - (result === undefined ? 0 : 1),
			exited: code !== undefined,
			code,
			errors: route.errors,
		});
	}
}

async function terminalOutputDirect(replays: number): Promise<void> {
	const { renderTerminalOutputIsolated } = await import("../../../src/launch/terminal-output-worker-client");
	for (let replay = 1; replay <= replays; replay++) {
		const label = replay === 1 ? "" : `replay-${replay}-`;
		cut(`${label}start`);
		let rows: string[] | undefined;
		let failure: string | undefined;
		try {
			const answer = await within(
				renderTerminalOutputIsolated(TERMINAL_OUTPUT, TERMINAL_OPTIONS).then(value => ({ value })),
			);
			if (answer === undefined) failure = "no result";
			else rows = answer.value;
		} catch (error) {
			failure = describeError(error);
		}
		// renderTerminalOutputIsolated terminated its Worker in `finally` before it returned.
		cut(`${label}ready`);
		emit({
			observation: "replay",
			replay,
			result: failure === undefined ? { ok: true, rows: rows ?? null } : null,
			failure,
		});
	}
}

async function terminalOutputPlantedDirect(entry: string): Promise<void> {
	cut("start");
	const route = observeWorker(new Worker(fixtureUrl(entry), { type: "module" }));
	route.worker.postMessage({ output: TERMINAL_OUTPUT, options: TERMINAL_OPTIONS });
	const result = await route.log.waitFor(
		message => typeof message === "object" && message !== null && "ok" in message,
	);
	cut("ready");
	emit({ observation: "readiness", reached: result !== undefined, signal: "result", errors: route.errors });
	route.worker.terminate();
	await within(route.exited);
}

async function parentWatchdog(hosted: boolean): Promise<void> {
	const watched = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1 << 30)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	emit({ observation: "watched-process", pid: watched.pid });
	cut("start");
	if (hosted) {
		const worker = new Worker(CLI, { type: "module", argv: ["__omp_worker_parent_watchdog"] });
		worker.postMessage(watched.pid);
		worker.unref();
	} else {
		const { startParentWatchdog } = await import("../../../src/subprocess/parent-watchdog");
		startParentWatchdog(watched.pid);
	}
	watched.kill("SIGKILL");
	await watched.exited;
	emit({ observation: "watched-process-exited", pid: watched.pid });
	// The watchdog kills this whole process once its watched pid is gone; still running here means it did not.
	await Bun.sleep(WAIT_MS);
	emit({
		observation: "readiness",
		reached: false,
		signal: "watchdog kill",
		detail: "the watchdog left this process running",
	});
}

async function statsSyncCliHost(): Promise<void> {
	cut("start");
	const route = observeWorker(new Worker(CLI, { type: "module", argv: ["__omp_worker_stats_sync"] }));
	route.worker.postMessage({ kind: "ping" });
	const pong = await route.log.waitFor(
		message => typeof message === "object" && message !== null && Reflect.get(message, "kind") === "pong",
	);
	cut("ready");
	emit({ observation: "readiness", reached: pong !== undefined, signal: "pong", errors: route.errors });
	route.worker.terminate();
	await within(route.exited);
}

async function statsSyncDirect(): Promise<void> {
	const { smokeTestSyncWorker } = await import("@oh-my-pi/omp-stats/aggregator");
	cut("start");
	let failure: string | undefined;
	try {
		await smokeTestSyncWorker({ timeoutMs: WAIT_MS });
	} catch (error) {
		failure = describeError(error);
	}
	// smokeTestSyncWorker terminated its Worker in `finally` after the pong.
	cut("ready");
	emit({
		observation: "readiness",
		reached: failure === undefined,
		signal: "pong",
		failure,
		platform: process.platform,
	});
}

function processState(pid: number): string {
	try {
		// The third field of /proc/<pid>/stat, after the parenthesised command name: R, S, T (stopped), Z ...
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "unknown";
	} catch {
		return "gone";
	}
}

async function tabInlineFallback(plant?: () => void): Promise<void> {
	const { acquireBrowser, releaseBrowser } = await import("../../../src/tools/browser/registry");
	const { acquireTab, releaseTab } = await import("../../../src/tools/browser/tab-supervisor");
	const { logger } = await import("@oh-my-pi/pi-utils");
	const states: Array<{ at: string; state: string }> = [];
	let browser: BrowserHandle | undefined;
	let pid: number | undefined;
	let stopped = false;
	let fallbackSeen = false;
	const resume = (at: string): void => {
		if (pid === undefined || !stopped) return;
		process.kill(pid, "SIGCONT");
		stopped = false;
		states.push({ at, state: processState(pid) });
	};
	const unregister = logger.registerLogSink(event => {
		if (fallbackSeen || !event.message.startsWith("Tab worker init failed; retrying with inline tab worker")) return;
		fallbackSeen = true;
		cut("fallback");
		emit({ observation: "fallback-log", message: event.message, error: event.context?.error ?? null });
		plant?.();
		// The inline worker connects from this realm; the stopped browser would stall it as it stalled the Worker.
		resume("resumed for the inline worker");
	});
	try {
		try {
			browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
		} catch (error) {
			emit({ setup: `Chrome did not launch through acquireBrowser: ${describeError(error)}` });
			return;
		}
		pid = "browser" in browser ? (browser.browser.process()?.pid ?? undefined) : undefined;
		if (pid === undefined) {
			emit({ setup: "acquireBrowser returned no process this vehicle launched" });
			return;
		}
		states.push({ at: "launched", state: processState(pid) });
		// Stopping the launched browser leaves the Worker's connection unanswered, so its setup phase times out
		// and the supervisor's own asynchronous-init fallback takes over.
		process.kill(pid, "SIGSTOP");
		stopped = true;
		states.push({ at: "stopped", state: processState(pid) });
		emit({ observation: "trigger", signal: "SIGSTOP", pid });
		let outcome: Record<string, unknown>;
		try {
			const result = await acquireTab("legacy-startup-routes", browser, { timeoutMs: 15_000 });
			outcome = {
				acquired: true,
				mode: result.tab.backend === "worker" ? result.tab.worker.mode : result.tab.backend,
			};
		} catch (error) {
			outcome = { acquired: false, error: describeError(error) };
		}
		cut("fallback-reached");
		emit({ observation: "inline-fallback", fallbackSeen, ...outcome });
		await releaseTab("legacy-startup-routes").catch(() => false);
	} finally {
		unregister();
		resume("resumed in finally");
		if (browser) await releaseBrowser(browser, { kill: true }).catch(() => undefined);
		if (pid !== undefined && processState(pid) !== "gone") {
			process.kill(pid, "SIGKILL");
			states.push({ at: "killed in finally", state: processState(pid) });
		}
		emit({ observation: "browser-process", pid: pid ?? null, states });
	}
}

/**
 * The JS evaluator's process selector, started from `<base>/removed` after the shell that enters it removes it, so
 * the child inherits a removed working directory. It runs here rather than in `bun test`, whose own IPC channel can
 * starve a nested Bun subprocess's IPC (test/issue-3031-repro.test.ts).
 */
async function selectorChildFromRemovedDirectory(base: string): Promise<void> {
	const replies = new MessageLog();
	const child = Bun.spawn(
		[
			"/bin/sh",
			"-c",
			'cd "$1" && rmdir "$1" && shift && exec "$@"',
			"sh",
			path.join(base, "removed"),
			process.execPath,
			"--no-env-file",
			Bun.fileURLToPath(CLI),
			"__omp_worker_js_eval_process",
		],
		{
			cwd: base,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			serialization: "advanced",
			ipc: message => replies.push(message),
		},
	);
	emit({ observation: "selector-child", pid: child.pid });
	child.send({ type: "init", snapshot: { cwd: base, sessionId: "legacy-startup-routes-cwd" } });
	const ready = await replies.waitFor(typed("ready"));
	let closed: unknown;
	if (ready !== undefined) {
		child.send({ type: "close" });
		closed = await replies.waitFor(typed("closed"));
	}
	// The child kills itself once its parent's channel goes away (cli.ts:448,454).
	child.disconnect();
	const [stdout, stderr, exited] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		within(child.exited),
	]);
	if (exited === undefined) child.kill("SIGKILL");
	emit({
		observation: "selector-child-outcome",
		pid: child.pid,
		ready: ready !== undefined,
		closed: closed !== undefined,
		replies: replies.messages.map(typeOf),
		exitCode: child.exitCode,
		signalCode: child.signalCode,
		stdout: stdout.slice(-2000),
		stderr: stderr.slice(-4000),
	});
}

const RUNS: Record<string, (argument: string) => Promise<void>> = {
	"subagent/cli-host": subagentCliHost,
	"subagent/direct": () => subagentDirect(),
	"subagent/snapshot": () => subagentDirect("snapshot-message-worker.ts"),
	"subagent/snapshot-planted-read": () => subagentDirect("snapshot-message-read-worker.ts"),
	"subagent/snapshot-planted-parse": () => subagentDirect("snapshot-message-parse-worker.ts"),
	"tab/cli-host": () => tabWorker(CLI, ["__omp_worker_tab"]),
	"tab/direct": () => tabWorker(new URL("../../../src/tools/browser/tab-worker-entry.ts", import.meta.url).href),
	"tab/inline-fallback": () => tabInlineFallback(),
	"tab/inline-fallback-planted-read": () => tabInlineFallback(plantedConfigRead),
	"tab/inline-fallback-planted-parse": () => tabInlineFallback(plantedTomlParse),
	"computer/cli-host": () => computerCliHost(CLI, false),
	"computer/cli-host-planted-read": () => computerCliHost(fixtureUrl("planted-close-read-cli.ts"), true),
	"computer/cli-host-planted-parse": () => computerCliHost(fixtureUrl("planted-close-parse-cli.ts"), true),
	"computer/direct": computerDirect,
	"js-eval/cli-host": jsEvalCliHost,
	"js-eval/direct": () => jsEvalDirect(),
	"js-eval/direct-planted-read": () => jsEvalDirect(plantedConfigRead),
	"js-eval/direct-planted-parse": () => jsEvalDirect(plantedTomlParse),
	"terminal-output/cli-host": () => terminalOutputHosted(CLI, 3),
	"terminal-output/cli-host-planted-read": () => terminalOutputHosted(fixtureUrl("planted-read-cli.ts"), 3),
	"terminal-output/cli-host-planted-parse": () => terminalOutputHosted(fixtureUrl("planted-parse-cli.ts"), 3),
	"terminal-output/direct": () => terminalOutputDirect(3),
	"terminal-output/direct-planted-read": () => terminalOutputPlantedDirect("planted-read-terminal-output.ts"),
	"terminal-output/direct-planted-parse": () => terminalOutputPlantedDirect("planted-parse-terminal-output.ts"),
	"parent-watchdog/cli-host": () => parentWatchdog(true),
	"parent-watchdog/direct": () => parentWatchdog(false),
	"stats-sync/cli-host": statsSyncCliHost,
	"stats-sync/direct": statsSyncDirect,
	"process/selector-child-removed-cwd": selectorChildFromRemovedDirectory,
};

const runName = process.argv[2] ?? "";
const run = RUNS[runName];
if (!run) {
	emit({ setup: `unknown run ${JSON.stringify(runName)}` });
	process.exit(2);
}
try {
	await run(process.argv[3] ?? "");
	emit({ done: runName });
	process.exit(0);
} catch (error) {
	emit({ setup: `run ${runName} threw: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}` });
	process.exit(2);
}
