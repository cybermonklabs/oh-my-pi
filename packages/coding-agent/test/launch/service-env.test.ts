// INFRA-9483. A project's daemon broker runs the services of every omp session in the project, and
// was started by one of them. It gave each service its own environment over the spec's: a session's
// service read the broker's variables wherever its own shell environment had none, and a PTY
// service started from the broker's C environment besides. A service's spec now names its whole
// environment (`wholeEnv`), which the broker gives it alone, in every generation it launches; an
// omp daemon's spec, which names only its own variables, still gets the broker's environment under
// them.
//
// Each case serves the project from a broker that another process started, with variables of its
// own, and that an authenticated client holds for the whole case, so no broker this process spawns
// takes the scope. Every service shell is /bin/sh without a login profile, so nothing of the host's
// shell setup rewrites the environment a case checks.
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";
import { DAEMON_BROKER_WORKER_ARG } from "../../src/cli/worker-selectors";
import { Settings } from "../../src/config/settings";
import { closeDaemonClients, createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import * as brokerClients from "../../src/launch/client";
import {
	canonicalProjectDir,
	daemonBrokerEndpoint,
	daemonRuntimeDir,
	probeBrokerEndpoint,
} from "../../src/launch/paths";
import { DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";
import { listServices, modeService, serviceLogs, startService, stopService } from "../../src/launch/services";
import {
	brokerEnvFromParent,
	resolveWorkerSpawnCmd,
	SERVICE_REQUESTER_ENV,
	serviceRequester,
	withServiceRequester,
} from "../../src/subprocess/worker-client";
import type { ToolSession } from "../../src/tools";
import { leaseHolder } from "./helpers";

const REQUESTER = path.join(import.meta.dir, "..", "fixtures", "service-env-requester.ts");
/**
 * This process's variables a case sets itself: the ones the foreign broker sets for itself, and the
 * host's shell prefix and login settings, so every service shell is a plain `sh -c`.
 */
const HOST_NAMES = [
	"OMP_SESSION_ID",
	"OMP_SERVICE_REQUESTER",
	"LEAK_PROBE",
	"PI_SHELL_PREFIX",
	"CLAUDE_CODE_SHELL_PREFIX",
	"PI_BASH_NO_LOGIN",
	"CLAUDE_BASH_NO_LOGIN",
] as const;
/** What the broker's process holds and no session's: none of it may reach a service. */
const BROKER_ENV = { OMP_SESSION_ID: "other-session", LEAK_PROBE: "broker" };
/**
 * The line a service prints: its session, the broker's variables, its own HOME and PATH, the omp
 * process it names as its requester, and last its own pid, which names the generation that
 * printed it: a relaunched service's log still holds the previous generation's lines.
 */
const PROBE_LINE =
	'echo "sid=${OMP_SESSION_ID-unset} probe=${LEAK_PROBE-unset} scope=${OMP_DAEMON_PROJECT_DIR-unset} home=${HOME-unset} path=${PATH-unset} req=${OMP_SERVICE_REQUESTER-unset} pid=$$"';
/** PROBE_LINE, then a wait on stdin, which a PTY or pipe service holds open. */
const PROBE = `${PROBE_LINE}; read answer`;
/** An entry only this process's session has on its PATH (sessionPath), and no broker. */
const SESSION_PATH_MARK = "/nonexistent/omp-session-path";
/** A requester an omp process may have inherited or been passed, which its services never name. */
const STALE_REQUESTER = "stale-boot:1:1";

/**
 * The line PROBE_LINE prints for a service of session `sid` that has its session's environment
 * alone, its PATH with SESSION_PATH_MARK unchanged among them, and `requester` (this process,
 * unless another omp process asked for it) as its requester, up to the pid: with `pid`, the line
 * of that one process.
 */
function expectedLine(sid: string, requester = serviceRequester(), pid?: number): string {
	const line = `sid=${sid} probe=unset scope=unset home=${process.env.HOME} path=${process.env.PATH} req=${requester}`;
	return pid === undefined ? line : `${line} pid=${pid}`;
}

/** Process `pid` as OMP_SERVICE_REQUESTER names it, read here from /proc on its own. */
async function requesterOfPid(pid: number): Promise<string> {
	const boot = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
	const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
	return `${boot}:${pid}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
}

/**
 * Gives this process's session a PATH entry of its own, once the broker has started without it: a
 * service with its session's environment alone prints it, where a login shell or the broker's
 * environment would not.
 */
function sessionPath(): void {
	process.env.PATH = `${process.env.PATH}:${SESSION_PATH_MARK}`;
	__resetShellConfigCacheForTests();
}

async function parentOf(pid: number): Promise<number> {
	const status = await fs.readFile(`/proc/${pid}/status`, "utf8");
	return Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1] ?? 0);
}

/** `pid` and each process above it, read from /proc, up to init. */
async function ancestry(pid: number): Promise<number[]> {
	const chain: number[] = [];
	for (let at = pid; at > 1; at = await parentOf(at)) chain.push(at);
	return chain;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Polls `condition` for up to `timeoutMs`. Each condition here is another process's state (a
 * broker listening, a process gone, a line in a log), which tells this one nothing when it changes.
 */
async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!(await condition())) {
		if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(50);
	}
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface ForeignBroker {
	pid: number;
	/** Authenticated, so the broker does not idle out while the case runs. */
	holder: DaemonBrokerClient;
	/** Shuts the broker down and waits for it to exit; once, whether the case or its cleanup asks. */
	release(): Promise<void>;
}

/**
 * The project's broker, started by a process that is not this one's descendant (`sh` starts it in
 * the background and exits), with the environment a client gives the broker it starts
 * (`brokerEnvFromParent`, which names this process as its starter) and `env` over it, and released
 * after the case. Its client authenticates before anything else connects, so nothing of this
 * process starts a broker of its own; this process's clients close before it is released.
 */
async function heldBroker(projectDir: string, env: Record<string, string> = BROKER_ENV): Promise<ForeignBroker> {
	const runtimeDir = daemonRuntimeDir(projectDir);
	// The client makes the scope's token, which the broker reads when it starts.
	const holder = await createDaemonBrokerClient(projectDir);
	const spawn = resolveWorkerSpawnCmd(DAEMON_BROKER_WORKER_ARG);
	await Bun.spawn(["sh", "-c", '"$@" </dev/null >/dev/null 2>&1 &', "sh", ...spawn.cmd], {
		cwd: spawn.cwd,
		env: {
			...brokerEnvFromParent({ [DAEMON_PROJECT_DIR_ENV]: projectDir, [DAEMON_RUNTIME_DIR_ENV]: runtimeDir }),
			...env,
		},
	}).exited;
	const endpoint = daemonBrokerEndpoint(runtimeDir);
	await until(async () => (await probeBrokerEndpoint(endpoint)) === "live", "the foreign broker to listen");
	await holder.request({ op: "ping" });
	const pid = await leaseHolder(runtimeDir);
	if (pid === undefined) throw new Error("the foreign broker holds no lease");
	expect(await ancestry(pid)).not.toContain(process.pid);
	let released: Promise<void> | undefined;
	const release = (): Promise<void> => {
		released ??= (async () => {
			await holder.request({ op: "shutdown" }).catch(() => undefined);
			holder.close();
			await until(() => !alive(pid), "the foreign broker to exit");
		})();
		return released;
	};
	cleanups.push(release);
	cleanups.push(() => closeDaemonClients());
	return { pid, holder, release };
}

/** The first line `stream` carries; the process writing it keeps it open. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const chunk of stream) {
		text += decoder.decode(chunk, { stream: true });
		const end = text.indexOf("\n");
		if (end >= 0) return text.slice(0, end);
	}
	throw new Error(`the stream ended before a line: ${JSON.stringify(text)}`);
}

interface Requested {
	name: string;
	command: string;
	pty: boolean;
	ready: string;
}

/**
 * An omp process of its own (`fixtures/service-env-requester.ts`), with `env` over this process's
 * environment, that starts `services` with /bin/sh; answers its pid and the services' pids, and is
 * ended after the case.
 */
async function requester(
	projectDir: string,
	services: Requested[],
	env: Record<string, string>,
): Promise<{ pid: number; pids: Record<string, number> }> {
	const child = Bun.spawn([process.execPath, REQUESTER, projectDir, JSON.stringify(services)], {
		env: { ...process.env, ...env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	cleanups.push(async () => {
		child.stdin.end();
		await child.exited;
	});
	return { pid: child.pid, pids: JSON.parse(await firstLine(child.stdout)) };
}

function sessionIn(projectDir: string, sessionId?: string): ToolSession {
	return {
		cwd: projectDir,
		hasUI: false,
		settings: Settings.isolated({ shellPath: "/bin/sh" }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		...(sessionId === undefined ? {} : { getSessionId: () => sessionId }),
	};
}

/**
 * A project dir, and this process's environment without HOST_NAMES but PI_BASH_NO_LOGIN, so a
 * service shell reads no login profile; `sid`, when given, is this process's session.
 */
async function project(tempDir: TempDir, sid?: string): Promise<string> {
	const saved = [...HOST_NAMES, "PATH"].map(name => [name, process.env[name]] as const);
	for (const name of HOST_NAMES) delete process.env[name];
	process.env.PI_BASH_NO_LOGIN = "1";
	if (sid !== undefined) process.env.OMP_SESSION_ID = sid;
	__resetShellConfigCacheForTests();
	cleanups.push(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		__resetShellConfigCacheForTests();
	});
	cleanups.push(() => closeDaemonClients());
	await fs.mkdir(path.join(tempDir.path(), "project"));
	return canonicalProjectDir(path.join(tempDir.path(), "project"));
}

/** Kills `pid` after the case if a failure left it running; the case itself ends it through the broker. */
function reapAfter(pid: number | undefined): void {
	if (pid === undefined) return;
	cleanups.push(() => {
		if (alive(pid)) process.kill(pid, "SIGKILL");
	});
}

/** The spec the broker keeps on disk for `name` (`spec.json`), which a broker that recovers it reads. */
async function storedSpec(
	projectDir: string,
	name: string,
): Promise<{ wholeEnv?: boolean; detached: boolean; persist: boolean }> {
	return Bun.file(path.join(daemonRuntimeDir(projectDir), "daemons", name, "spec.json")).json();
}

/** Waits for `name`'s current generation to be ready, and answers its pid. */
async function readyPid(projectDir: string, name: string): Promise<number | undefined> {
	const client = await brokerClients.daemonClientForProject(projectDir);
	const waited = await client.request({ op: "wait", name, for: "ready", timeoutMs: 20_000 });
	if (waited.op !== "wait" || waited.daemon.readyAt === undefined) throw new Error(`${name} did not get ready`);
	reapAfter(waited.daemon.pid);
	return waited.daemon.pid;
}

/**
 * `name`'s output as the broker logged it, line by line. `serviceLogs` renders a PTY service's log
 * on the PTY's DAEMON_PTY_COLUMNS-wide screen, one entry per screen row, so a line PROBE_LINE
 * prints, longer than that, would come back broken into rows; the log the broker wrote holds it
 * whole, for a PTY service as for a pipe one.
 */
async function brokerLog(session: ToolSession, name: string): Promise<string> {
	const client = await brokerClients.daemonClientForProject(session.cwd);
	const result = await client.request({
		op: "logs",
		name,
		lines: 1_000,
		head: false,
		follow: false,
		timeoutMs: 1_000,
	});
	if (result.op !== "logs") throw new Error(`unexpected ${result.op}`);
	return result.text;
}

/**
 * Whether `row`, one line of a service's log, is `line`: the whole line, its pid and all, where
 * `line` names one (expectedLine with a pid, so `pid=123` never matches `pid=1234`), and any pid
 * after it where `line` stops before the pid.
 */
function isLine(row: string, line: string): boolean {
	const whole = row.replace(/\r$/, "");
	return whole === line || whole.startsWith(`${line} pid=`);
}

/**
 * Waits for `name`'s log to hold `line` `count` times, and checks it holds nothing of a broker's;
 * a wait that ends without them says what the log held.
 */
async function logHolds(session: ToolSession, name: string, line: string, count = 1): Promise<void> {
	let log = "";
	try {
		await until(
			async () => {
				log = await brokerLog(session, name);
				return log.split("\n").filter(row => isLine(row, line)).length >= count;
			},
			`${count} line(s) ${JSON.stringify(line)} in ${name}'s log`,
			20_000,
		);
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}; it held ${JSON.stringify(log)}`);
	}
	expect(log).not.toContain("probe=broker");
	expect(log).not.toContain("probe=second");
	expect(log).not.toContain("sid=other-session");
}

describe.skipIf(process.platform !== "linux")("a session's supervised service", () => {
	it.each([true, false])(
		"runs with its session's environment alone, under a broker another session started (pty: %p)",
		async pty => {
			using tempDir = TempDir.createSync("@omp-service-env-");
			const projectDir = await project(tempDir, "this-session");
			await heldBroker(projectDir);
			// A requester this process inherited, which its service must not name.
			process.env[SERVICE_REQUESTER_ENV] = STALE_REQUESTER;
			sessionPath();
			const session = sessionIn(projectDir, "this-session");
			const { daemon } = await startService(session, {
				name: "who",
				command: PROBE,
				pty,
				ready: { log: "sid=", timeout: 20 },
			});
			reapAfter(daemon.pid);
			await logHolds(session, "who", expectedLine("this-session"));
			expect((await storedSpec(projectDir, "who")).wholeEnv).toBe(true);
			await stopService(session, "who");
		},
		30_000,
	);

	it("of two omp processes each run with their own session's environment, in one catalog", async () => {
		using tempDir = TempDir.createSync("@omp-service-env-two-");
		const projectDir = await project(tempDir);
		await heldBroker(projectDir);
		// Each requester inherits a requester of its own, which its services must not name.
		process.env[SERVICE_REQUESTER_ENV] = STALE_REQUESTER;
		sessionPath();
		const a = await requester(projectDir, [{ name: "svc-a", command: PROBE, pty: true, ready: "sid=" }], {
			OMP_SESSION_ID: "session-a",
		});
		const b = await requester(projectDir, [{ name: "svc-b", command: PROBE, pty: false, ready: "sid=" }], {
			OMP_SESSION_ID: "session-b",
		});
		reapAfter(a.pids["svc-a"]);
		reapAfter(b.pids["svc-b"]);
		// The project's one catalog: this process reads and stops the other processes' services.
		const inspector = sessionIn(projectDir);
		await logHolds(inspector, "svc-a", expectedLine("session-a", await requesterOfPid(a.pid)));
		await logHolds(inspector, "svc-b", expectedLine("session-b", await requesterOfPid(b.pid)));
		await stopService(inspector, "svc-b");
		expect((await listServices(inspector)).find(daemon => daemon.name === "svc-b")?.state).toBe("exited");
	}, 60_000);

	it("keeps its session's environment through persist, detached, a restart, and the next broker's recovery", async () => {
		using tempDir = TempDir.createSync("@omp-service-env-life-");
		const projectDir = await project(tempDir, "this-session");
		const first = await heldBroker(projectDir);
		sessionPath();
		// No session id: this process's client takes no completions, so it does not reconnect to
		// start a broker of its own when the first one exits.
		const session = sessionIn(projectDir);
		// The log of a relaunch still holds the previous generation's output: each check is of the
		// line the generation that is running printed, by its pid.
		const line = (pid: number | undefined): string => {
			if (pid === undefined) throw new Error("the generation has no pid");
			return expectedLine("this-session", serviceRequester(), pid);
		};
		const { daemon } = await startService(session, {
			name: "life",
			command: `${PROBE_LINE}; sleep 600`,
			pty: false,
			ready: { log: "sid=", timeout: 20 },
		});
		reapAfter(daemon.pid);
		await logHolds(session, "life", line(daemon.pid));
		// A mode change rewrites the spec on disk; the spec keeps naming its whole environment.
		await modeService(session, "life", "persist");
		expect(await storedSpec(projectDir, "life")).toMatchObject({ wholeEnv: true, persist: true });
		// Detached relaunches the service as a detached process.
		await modeService(session, "life", "detached");
		expect(await storedSpec(projectDir, "life")).toMatchObject({ wholeEnv: true, detached: true });
		const detachedPid = await readyPid(projectDir, "life");
		expect(detachedPid).not.toBe(daemon.pid);
		await logHolds(session, "life", line(detachedPid));
		// An explicit restart.
		const restarted = await (
			await brokerClients.daemonClientForProject(projectDir)
		).request({ op: "restart", name: "life" });
		expect(restarted.op).toBe("restart");
		const restartedPid = await readyPid(projectDir, "life");
		expect(restartedPid).not.toBe(detachedPid);
		await logHolds(session, "life", line(restartedPid));
		// The broker exits; the detached service runs on, and the next broker, started by another
		// process with a variable of its own, recovers it from the spec on disk and restarts it.
		await closeDaemonClients();
		await first.release();
		expect(alive(restartedPid!)).toBe(true);
		await heldBroker(projectDir, { ...BROKER_ENV, LEAK_PROBE: "second" });
		const recovered = await (
			await brokerClients.daemonClientForProject(projectDir)
		).request({ op: "restart", name: "life" });
		expect(recovered.op).toBe("restart");
		const recoveredPid = await readyPid(projectDir, "life");
		expect(recoveredPid).not.toBe(restartedPid);
		await logHolds(session, "life", line(recoveredPid));
		await stopService(session, "life");
	}, 90_000);

	it("restarts after a failure with its session's environment", async () => {
		using tempDir = TempDir.createSync("@omp-service-env-again-");
		const projectDir = await project(tempDir, "this-session");
		await heldBroker(projectDir);
		sessionPath();
		// A service's spec as `startService` builds it, with the restart policy only a spec sent
		// directly can name: each run prints its line and fails, and the broker starts it again.
		const shell = Settings.isolated({ shellPath: "/bin/sh" }).getShellConfig();
		const client = await brokerClients.daemonClientForProject(projectDir);
		const started = await client.request({
			op: "start",
			spec: {
				name: "again",
				application: shell.shell,
				args: [...shell.args, `${PROBE_LINE}; exit 3`],
				env: withServiceRequester({ ...shell.env }),
				wholeEnv: true,
				cwd: projectDir,
				pty: false,
				restart: "on-failure",
				persist: false,
				detached: false,
			},
			replace: true,
		});
		if (started.op !== "start") throw new Error(`unexpected ${started.op}`);
		const session = sessionIn(projectDir);
		await logHolds(session, "again", expectedLine("this-session"), 2);
		await stopService(session, "again");
	}, 60_000);
});

describe.skipIf(process.platform !== "linux")("an omp daemon's spec", () => {
	it("still has the broker's environment under its own variables, which names the omp that started the broker", async () => {
		using tempDir = TempDir.createSync("@omp-service-env-daemon-");
		const projectDir = await project(tempDir);
		await heldBroker(projectDir);
		const client = await brokerClients.daemonClientForProject(projectDir);
		const started = await client.request({
			op: "start",
			spec: {
				name: "omp-daemon",
				application: "/bin/sh",
				args: [
					"-c",
					'echo "probe=${LEAK_PROBE-unset} own=${OWN-unset} req=${OMP_SERVICE_REQUESTER-unset}"; read answer',
				],
				env: { OWN: "daemon" },
				cwd: projectDir,
				pty: false,
				ready: { log: "probe=", timeoutMs: 20_000 },
				restart: "no",
				persist: false,
				detached: false,
			},
			replace: true,
		});
		if (started.op !== "start") throw new Error(`unexpected ${started.op}`);
		await readyPid(projectDir, "omp-daemon");
		const inspector = sessionIn(projectDir);
		// This process started the broker (heldBroker gives it the environment a client gives the
		// broker it starts), so the daemon names this process as its requester.
		expect(await serviceLogs(inspector, "omp-daemon")).toContain(`probe=broker own=daemon req=${serviceRequester()}`);
		await stopService(inspector, "omp-daemon");
	}, 30_000);
});

describe.skipIf(process.platform !== "linux")("the requester an omp process names", () => {
	it("is its boot, pid and start ticks, which the broker it starts gets over any inherited one", async () => {
		using tempDir = TempDir.createSync("@omp-service-env-requester-");
		await project(tempDir);
		process.env[SERVICE_REQUESTER_ENV] = STALE_REQUESTER;
		// On Linux this process always names itself; a value missing here is a failure, not a match.
		const requester = serviceRequester();
		if (requester === undefined) throw new Error("this process names no requester");
		expect(requester).toBe(await requesterOfPid(process.pid));
		expect(brokerEnvFromParent({})[SERVICE_REQUESTER_ENV]).toBe(requester);
		expect(withServiceRequester({ [SERVICE_REQUESTER_ENV]: STALE_REQUESTER })[SERVICE_REQUESTER_ENV]).toBe(requester);
	});
});
