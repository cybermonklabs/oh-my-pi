import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import {
	createDaemonBrokerClient,
	DaemonBrokerUnavailableError,
	type DaemonBrokerClient,
	openDaemonBrokerConnections,
	takeProjectDaemonClient,
} from "../../src/launch/client";
import {
	canonicalProjectDir,
	daemonBrokerEndpoint,
	daemonRuntimeDir,
	probeBrokerEndpoint,
} from "../../src/launch/paths";
import { readDaemonBrokerLease } from "../../src/launch/presence";
import type { DaemonRpcResult } from "../../src/launch/protocol";

/**
 * How long a daemon broker may take to leave once its last client is gone: its idle grace (3 s unless
 * `OMP_DAEMON_IDLE_GRACE_MS` says otherwise), then up to 3 s to stop the children it supervises, which it stops
 * together, with margin.
 */
export const BROKER_EXIT_BOUND_MS = 10_000;

/**
 * How long a broker that agreed to retire may take to leave: it shuts down once the request's connection closes,
 * and stops the children it supervises together, each within 2 s.
 */
const RETIRE_EXIT_BOUND_MS = 5_000;

/**
 * How often a scope whose broker this helper could not pin is read again while it waits for that broker to leave.
 * The wait ends on what it reads (the scope's `broker.pid`, this process's open connections to it, its endpoint),
 * or at the bound; this only sets how often.
 */
const SCOPE_POLL_MS = 100;

/**
 * Ends the daemon brokers this test process started for `projectDirs` and returns what went wrong, one line each.
 * A session tool that reaches the project's broker (`wait`, `proc://`, a service) starts it detached, and this
 * process's shared connection to it keeps it running until the process exits. Call this after the sessions are
 * disposed (a disposed session asks the broker nothing more) and before their directories are removed.
 *
 * For each project it takes this process's shared connection to the broker, and no other: other projects' and the
 * machine-global connections stay open. It asks the broker over that connection which process it is (never
 * starting a broker to ask), then closes the connection and waits for that process to leave, as a broker does once
 * its last client is gone. A problem is:
 * - the broker serves another client when the helper would end it: it is left running;
 * - `broker.pid` does not name the broker that serves the scope (missing, naming another process, or naming its pid
 *   with another start mark), or cannot be read (UNKNOWN);
 * - the broker still ran `BROKER_EXIT_BOUND_MS` after the connection closed. The helper then asks it to retire
 *   (`retire`). The broker itself counts its clients and, when it serves no other, stops admitting any in the same
 *   step and shuts down: a client that connects at any moment is either counted, and the broker is left running
 *   and reported, or refused. It is never served and then cut off. A broker that agreed and still runs
 *   `RETIRE_EXIT_BOUND_MS` later admits no client; it is killed.
 * Only the process the broker named over an authenticated connection, pinned and checked against the start mark
 * it gave, is ever signalled, and only once it agreed to retire.
 *
 * It never reports nothing without looking. When no broker named a process it could pin (this process holds no
 * shared connection, no broker accepts one, the broker gave no identity, its process cannot be pinned), it reads
 * the scope for the same bound: `broker.pid`, the connections this process still holds open to the scope, and its
 * endpoint. A broker any of them shows at the end is reported and left running; a scope none of them can place
 * reports UNKNOWN with the reason. A scope reads as gone only where `broker.pid` and the endpoint both show it: a
 * `broker.pid` that cannot be read (EACCES, say), or that names a process of another PID namespace, shows nothing
 * of the broker, so it never reads as gone. Each reading takes one read of `broker.pid`, so the namespace, pid and
 * start mark it acts on are one writer's. A request that fails is thrown, after that same wait, so a rejected
 * teardown leaves no broker behind and keeps its error.
 */
export async function closeProjectDaemonBrokers(projectDirs: Iterable<string>): Promise<string[]> {
	// Every project is seen through before a failure is thrown, so one failure leaves no other broker behind.
	const settled = await Promise.allSettled([...projectDirs].map(closeProjectDaemonBroker));
	const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
	if (failed) throw failed.reason;
	return settled.flatMap(result => (result.status === "fulfilled" ? result.value : [])).sort();
}

/** What a broker says of itself over an authenticated connection. */
interface BrokerIdentity {
	pid: number;
	processStart: string;
	clients: number;
}

async function closeProjectDaemonBroker(projectDir: string): Promise<string[]> {
	const client = await takeProjectDaemonClient(projectDir);
	const runtimeDir = daemonRuntimeDir(client?.projectDir ?? (await canonicalProjectDir(projectDir)));
	// A broker this process reached through a connection of its own (`createDaemonBrokerClient`, as
	// src/cli/ps-data.ts and the launch tests do) is still one this test leaves behind.
	if (!client) return watchScope(projectDir, runtimeDir, "this process holds no shared connection to it");
	let identity: BrokerIdentity | string;
	try {
		identity = await askBroker(client);
	} catch (error) {
		// Closed before the wait: this connection would hold the broker it waits for.
		client.close();
		const left = await watchScope(projectDir, runtimeDir, "its teardown request failed");
		if (left.length === 0) throw error;
		throw new Error(`${error instanceof Error ? error.message : String(error)}; ${left.join("; ")}`, {
			cause: error,
		});
	}
	client.close();
	if (typeof identity === "string") return watchScope(projectDir, runtimeDir, identity);
	const { pid, processStart, clients } = identity;
	const problems: string[] = [];
	const lease = await readBrokerRecord(runtimeDir);
	if (lease === "unreadable") {
		problems.push(
			`${projectDir}: UNKNOWN: broker.pid cannot be read, so whether it names the scope's broker (process ${pid}) ` +
				"is not known",
		);
	} else if (lease === "absent" || lease.pid !== pid) {
		const named = lease === "absent" ? "no process" : lease.pid;
		problems.push(`${projectDir}: broker.pid names ${named}, not the scope's broker (process ${pid})`);
	}
	// Pinned before anything waits on it, and only while its start mark is the one the broker gave.
	const broker = Process.fromPid(pid);
	if (!broker || broker.startMark !== processStart) {
		const reason = `its process ${pid} could not be pinned with the start mark it gave`;
		problems.push(...(await watchScope(projectDir, runtimeDir, reason)));
		return problems;
	}
	// The broker's start mark is now its live process's own: a broker.pid with its pid and another mark is the record
	// of another process that held the pid.
	if (typeof lease === "object" && lease.pid === pid && lease.start !== undefined && lease.start !== processStart) {
		problems.push(
			`${projectDir}: broker.pid names process ${pid} with a start mark other than the one the scope's broker ` +
				`gave, so it is not that broker's record`,
		);
	}
	if (clients > 1) {
		problems.push(leftRunning(projectDir, pid, clients - 1));
		return problems;
	}
	if (await broker.waitForExit({ timeoutMs: BROKER_EXIT_BOUND_MS })) return problems;
	// The broker decides, in one step, whether it serves a client other than this request's and, if not, admits none
	// from then on. A count read here and acted on later would let a client that connects in between be cut off.
	const asked = await retireBroker(client.projectDir, pid, processStart);
	if (typeof asked === "string" || asked.pid !== pid || asked.processStart !== processStart) {
		if (broker.status() !== ProcessStatus.Running) return problems;
		const read = typeof asked === "string" ? asked : `process ${asked.pid} answers for the scope`;
		problems.push(
			`${projectDir}: UNKNOWN: the broker (process ${pid}) still ran ${BROKER_EXIT_BOUND_MS} ms after its last ` +
				`client closed, and whom it serves could not be read (${read}); left running`,
		);
		return problems;
	}
	// `asked.clients` counts the connection that asked, which is closed again.
	if (!asked.retired) {
		problems.push(leftRunning(projectDir, pid, asked.clients - 1));
		return problems;
	}
	const outlived = `${projectDir}: the broker (process ${pid}) still ran ${BROKER_EXIT_BOUND_MS} ms after its last client closed`;
	if (await broker.waitForExit({ timeoutMs: RETIRE_EXIT_BOUND_MS })) {
		problems.push(`${outlived}; it shut down when asked`);
		return problems;
	}
	// It has admitted no client since it agreed, so this kill cuts none off.
	await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
	problems.push(`${outlived}; it agreed to shut down but still ran ${RETIRE_EXIT_BOUND_MS} ms later; killed`);
	return problems;
}

function leftRunning(projectDir: string, pid: number, others: number): string {
	return `${projectDir}: the broker (process ${pid}) still serves ${others} other client(s); left running`;
}

/**
 * Asks the broker `client` reaches which process it is: over the open connection, or a new one to a broker that
 * listens now, never one that starts a broker. A string says why there is no identity; a failed request throws.
 */
async function askBroker(client: DaemonBrokerClient): Promise<BrokerIdentity | string> {
	let answer: DaemonRpcResult;
	try {
		answer = await client.request({ op: "ping" }, undefined, { startBroker: false });
	} catch (error) {
		if (error instanceof DaemonBrokerUnavailableError) return error.message;
		throw error;
	}
	if (answer.op !== "ping") return `the broker answered ping with ${answer.op}`;
	const { pid, processStart, clients } = answer;
	if (pid === undefined || processStart === undefined || clients === undefined) {
		return "the broker did not name its process";
	}
	return { pid, processStart, clients };
}

/**
 * Asks the project's broker to retire over a connection of its own, which never starts a broker and is closed
 * before this returns: the broker that agreed shuts down at that close. A string says why there is no answer.
 */
async function retireBroker(
	projectDir: string,
	pid: number,
	processStart: string,
): Promise<Extract<DaemonRpcResult, { op: "retire" }> | string> {
	const client = await createDaemonBrokerClient(projectDir);
	try {
		const answer = await client.request({ op: "retire", pid, processStart }, undefined, { startBroker: false });
		return answer.op === "retire" ? answer : `the broker answered retire with ${answer.op}`;
	} catch (error) {
		return `its request failed: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		client.close();
	}
}

/**
 * Reads a scope whose broker this helper did not pin until no broker serves it, for the bound a broker gets to
 * leave once its last client is gone. It signals nothing. A broker that leaves within the bound gives nothing to
 * report; one still there at the end is reported and left running; a scope it cannot read reports UNKNOWN.
 */
async function watchScope(projectDir: string, runtimeDir: string, reason: string): Promise<string[]> {
	const deadline = performance.now() + BROKER_EXIT_BOUND_MS;
	let state = await scopeBroker(runtimeDir);
	let recorded: Process | undefined;
	for (;;) {
		if (state.kind === "live" && state.process) recorded = state.process;
		const left = deadline - performance.now();
		if (state.kind === "gone" || left <= 0) break;
		// The process broker.pid names by its start mark is waited on itself; anything else is read again.
		if (state.kind === "live" && state.process) await state.process.waitForExit({ timeoutMs: left });
		else await Bun.sleep(Math.min(SCOPE_POLL_MS, left));
		state = await scopeBroker(runtimeDir);
	}
	switch (state.kind) {
		case "gone": {
			// A broker gives up its endpoint and broker.pid before its process ends: the process itself is the end.
			const left = Math.max(deadline - performance.now(), 0);
			if (!recorded || (await recorded.waitForExit({ timeoutMs: left }))) return [];
			return [
				`${projectDir}: the broker (process ${recorded.pid}) still ran ${BROKER_EXIT_BOUND_MS} ms after ` +
					`teardown began, with its endpoint and broker.pid gone; left running (${reason})`,
			];
		}
		case "unknown":
			return [`${projectDir}: UNKNOWN: after ${BROKER_EXIT_BOUND_MS} ms, ${state.why} (${reason})`];
		case "live":
			return [
				`${projectDir}: a broker (${state.evidence}) still served the scope ${BROKER_EXIT_BOUND_MS} ms after ` +
					`teardown began; left running (${reason})`,
			];
	}
}

/**
 * What the scope's `broker.pid`, this process's open connections to it and its endpoint say about its broker, read
 * without a new connection to it. `process`: the live process broker.pid names, pinned while its start mark is the
 * one the record gives.
 */
type ScopeBroker =
	| { kind: "gone" }
	| { kind: "live"; evidence: string; process?: Process }
	| { kind: "unknown"; why: string };

async function scopeBroker(runtimeDir: string): Promise<ScopeBroker> {
	const endpoint = await probeBrokerEndpoint(daemonBrokerEndpoint(runtimeDir));
	// One read of broker.pid: the PID namespace, pid and start mark acted on below are one writer's.
	const lease = await readDaemonBrokerLease(runtimeDir);
	if (lease.state === "live") {
		const broker = Process.fromPid(lease.pid);
		const pinned = broker && lease.start !== undefined && broker.startMark === lease.start ? broker : undefined;
		return { kind: "live", evidence: `broker.pid names live process ${lease.pid}`, process: pinned };
	}
	// A connection this process holds open is one its broker has not closed, whatever a new connection or broker.pid
	// says.
	const held = openDaemonBrokerConnections(runtimeDir);
	if (held > 0) return { kind: "live", evidence: `this process holds ${held} open connection(s) to it` };
	if (endpoint === "live") return { kind: "live", evidence: "its endpoint accepts connections" };
	// The scope reads as gone only where broker.pid shows it as well as the endpoint. A broker.pid that cannot be read,
	// or that names a process of another PID namespace, shows nothing of the broker, whatever the endpoint says.
	const endpointReads =
		endpoint === "refused" ? "refuses connections" : endpoint === "absent" ? "is gone" : `reads ${endpoint}`;
	if (lease.state === "unreadable") {
		return { kind: "unknown", why: `its endpoint ${endpointReads} and broker.pid cannot be read (${lease.why})` };
	}
	if (lease.state === "foreign") {
		const why = `its endpoint ${endpointReads} and broker.pid names a process of another PID namespace`;
		return { kind: "unknown", why };
	}
	// broker.pid is absent or names a process that is not live. No socket: nothing serves the scope.
	if (endpoint === "absent") return { kind: "gone" };
	if (endpoint === "refused") {
		// A live broker can be refused too (BrokerEndpointState, src/launch/paths.ts). The refusal shows it gone only
		// where broker.pid does as well: absent (a broker writes it before it listens), or naming a process of this
		// PID namespace that is not live. A record without a namespace (an older build) may name another one's.
		if (lease.state === "absent" || lease.domain !== undefined) return { kind: "gone" };
		return { kind: "unknown", why: "its endpoint refuses connections and broker.pid records no PID namespace" };
	}
	return { kind: "unknown", why: `its endpoint reads ${endpoint} and broker.pid names no live process` };
}

/**
 * What `broker.pid` records, read once with `fs.readFile`; `absent` when there is none, `unreadable` when it cannot
 * be read or decoded. The broker's own answer is compared with it, so only the record's fields matter here, not the
 * state of the process it names.
 */
async function readBrokerRecord(
	runtimeDir: string,
): Promise<{ pid: number; start?: string; domain?: string } | "absent" | "unreadable"> {
	let text: string;
	try {
		text = await fs.readFile(path.join(runtimeDir, "broker.pid"), "utf8");
	} catch (error) {
		return isEnoent(error) ? "absent" : "unreadable";
	}
	let record: unknown;
	try {
		record = JSON.parse(text);
	} catch {
		return "unreadable";
	}
	if (typeof record !== "object" || record === null || !("pid" in record) || typeof record.pid !== "number") {
		return "unreadable";
	}
	return {
		pid: record.pid,
		start: "start" in record && typeof record.start === "string" ? record.start : undefined,
		domain: "domain" in record && typeof record.domain === "string" ? record.domain : undefined,
	};
}
