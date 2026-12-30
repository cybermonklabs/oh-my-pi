import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
<<<<<<< HEAD
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
||||||| 571236a1085b
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
=======
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { holdAsAnOlderLinuxBuild } from "../helpers/older-build-lock";
>>>>>>> 899836acd5f0

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

<<<<<<< HEAD
/** A separate realm holding a draft claim, with no journal on disk, until stdin closes or it crashes. */
async function owner(id: string, dir: TempDir) {
	const file = dir.join("draft.jsonl");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd, draftDirectories: [cwd] });
process.stdout.write(release ? "held" : "refused");
for await (const _ of console) {}
release?.();`,
			id,
			file,
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
||||||| 571236a1085b
const uniqueId = (label: string) => `lease-probe-${label}-${process.pid}-${Bun.nanoseconds()}`;

/** Runs `body` in another process with `env` (the test's env by default, so it meets the same session-owner directory); argv: id, session path. */
async function spawnScript(
	tempDir: TempDir,
	name: string,
	sessionId: string,
	body: string,
	env: Record<string, string | undefined> = process.env,
) {
	const script = tempDir.join(`${name}.ts`);
	await Bun.write(script, `import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};\n${body}`);
	const io = { stdin: "pipe", stdout: "pipe", stderr: "pipe" } as const;
	return Bun.spawn([process.execPath, script, sessionId, tempDir.join(`${name}.jsonl`)], { ...io, env });
}

/** Another process that claims `sessionId` like a writing omp and holds it until stdin closes. */
async function spawnOwner(tempDir: TempDir, sessionId: string) {
	const child = await spawnScript(
		tempDir,
		"owner",
		sessionId,
		`const release = new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);
process.stdout.write(release ? "claimed\\n" : "refused\\n");
for await (const _ of console) {}`,
=======
const uniqueId = (label: string) => `lease-probe-${label}-${process.pid}-${Bun.nanoseconds()}`;

/**
 * Runs `body` in another process with `env` (the test's env by default, so it meets the same session-owner directory); argv: id, session path.
 * `mayStart` runs after the script is written and before the spawn; it throws
 * to refuse a spawn the caller no longer wants.
 */
async function spawnScript(
	tempDir: TempDir,
	name: string,
	sessionId: string,
	body: string,
	env: Record<string, string | undefined> = process.env,
	mayStart?: () => void,
) {
	const script = tempDir.join(`${name}.ts`);
	await Bun.write(script, `import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};\n${body}`);
	mayStart?.();
	const io = { stdin: "pipe", stdout: "pipe", stderr: "pipe" } as const;
	return Bun.spawn([process.execPath, script, sessionId, tempDir.join(`${name}.jsonl`)], { ...io, env });
}

/** Another process that claims `sessionId` like a writing omp and holds it until stdin closes. */
async function spawnOwner(tempDir: TempDir, sessionId: string) {
	const child = await spawnScript(
		tempDir,
		"owner",
		sessionId,
		`const release = new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);
process.stdout.write(release ? "claimed\\n" : "refused\\n");
for await (const _ of console) {}`,
>>>>>>> 899836acd5f0
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not claim draft: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

<<<<<<< HEAD
/**
 * A stand-in for a daemon on its way out on this runtime dir's endpoint, until killed: it welcomes
 * clients and refuses every request as restarting, refuses every hello as shutting down, drops
 * the connection on the first request after the hello, or holds that request: it prints "asked",
 * answers once its stdin gets a line, and prints "continued" when the same connection asks again.
 * It runs in its own process because a synchronous lease claim blocks this thread while it waits.
 */
async function exitingDaemon(refuse: "request" | "hello" | "drop" | "hold") {
	const welcome: DaemonWelcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
const [endpoint, refuse, welcome] = process.argv.slice(-3);
let answer;
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	let held = false;
	conn.start(line => {
		if (refuse === "hello") {
			conn.send(JSON.stringify({ error: "Daemon is shutting down" }));
			conn.end();
		} else if (welcomed && refuse === "drop") {
			conn.end();
		} else if (welcomed && refuse === "hold") {
			process.stdout.write(held ? "continued" : "asked");
			held = true;
			answer = () => conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: true, result: "held" }));
		} else if (welcomed) {
			conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: false, error: "Daemon is restarting" }));
		} else {
			welcomed = true;
			conn.send(welcome);
		}
	}, () => {});
});
process.stdout.write("ready");
for await (const _ of console) answer();`,
			daemonEndpoint(),
			refuse,
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const reader = child.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	if (new TextDecoder().decode(value) !== "ready") {
		child.kill();
		throw new Error(`Stand-in daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return child;
}
||||||| 571236a1085b
describe("session lease probe", () => {
	it("counts a lease this process holds as held", () => {
		using tempDir = TempDir.createSync("@omp-lease-self-");
		const sessionId = uniqueId("self");
		const release = new FileSessionStorage().claimSession(sessionId, tempDir.join("self.jsonl"));
		expect(isSessionLeaseHeld(sessionId)).toBe(true);
		release?.();
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
	});

	it("ignores a draft marker left by a dead owner but still finds an active draft", async () => {
		using tempDir = TempDir.createSync("@omp-lease-drafts-");
		const sessionId = uniqueId("draft");
		const child = await spawnScript(
			tempDir,
			"drafts",
			sessionId,
			`import * as path from "node:path";
import { findActiveSessionDraft, tryAcquireSessionLease } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
const owners = process.env.PI_TEST_SESSION_OWNERS_DIR;
const id = process.argv[2];
const find = () => findActiveSessionDraft(cwd => cwd === owners) ?? null;
await Bun.write(path.join(owners, "interrupted.draft.json"), "{");
const inactive = find();
const lease = tryAcquireSessionLease(id);
if (!lease) throw new Error("Could not acquire the test draft lease");
let active;
try {
	await Bun.write(path.join(owners, id + ".draft.json"), JSON.stringify({ id, cwd: owners }));
	active = find();
} finally {
	lease.release();
}
process.stdout.write(JSON.stringify([inactive, active, find()]));`,
			{ ...process.env, PI_TEST_SESSION_OWNERS_DIR: tempDir.path() },
		);
		child.stdin.end();
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual([null, sessionId, null]);
	});

	it("never makes a concurrent claim fail", async () => {
		using tempDir = TempDir.createSync("@omp-lease-race-");
		const sessionId = uniqueId("claim");
		// Another process claims and releases the lease 3000 times while this one probes it in a tight loop.
		const child = await spawnScript(
			tempDir,
			"claimer",
			sessionId,
			`const [id, sessionPath] = process.argv.slice(2);
const storage = new FileSessionStorage();
let failures = 0;
for (let i = 0; i < 3000; i++) {
	const release = storage.claimSession(id, sessionPath);
	if (release) release();
	else failures++;
}
process.stdout.write(String(failures));`,
		);
		const output = new Response(child.stdout).text();
		let probes = 0;
		let sawHeld = 0;
		while (child.exitCode === null) {
			for (let i = 0; i < 500; i++) if (isSessionLeaseHeld(sessionId)) sawHeld++;
			probes += 500;
			// A zero-delay yield, not a wait: lets the event loop deliver the child's exit.
			await Bun.sleep(0);
		}
		expect(child.exitCode, await new Response(child.stderr).text()).toBe(0);
		expect(await output).toBe("0");
		// The probe saw the lease both held and free, so the two actually overlapped.
		expect(sawHeld).toBeGreaterThan(0);
		expect(probes).toBeGreaterThan(sawHeld);
	}, 60_000);
=======
/** Acquisitions the probe must observe (`false` on one probe, `true` on the next) before the claimer may stop. */
const ACQUISITIONS_TO_SEE = 100;
/** The race test's timeout, which Bun counts from the test's start. */
const RACE_TEST_TIMEOUT_MS = 60_000;
/**
 * How long the probe may go without proving the overlap, from the test's start; then it orders the
 * claimer to stop.
 */
const RACE_BUDGET_MS = 45_000;
/** How long the claimer gets to answer a stop order before it is killed, never past {@link RACE_REAP_MS}. */
const STOP_ORDER_GRACE_MS = 5_000;
/**
 * The last moment, from the test's start, at which the probe lets a claimer run: any claimer not yet
 * exited is SIGKILLed and reaped then, 2 s before {@link RACE_TEST_TIMEOUT_MS}, because Bun's own
 * cleanup at its timeout only SIGTERMs, which a stopped claimer does not act on. Every deadline is
 * absolute, and the probe checks them first whenever it runs again, before any wait, so a probe that
 * was stalled past one kills at once instead of starting a fresh wait.
 */
const RACE_REAP_MS = 58_000;
/**
 * The claimer's own clock: a backstop for an orphan whose parent pid it could not see change,
 * well past {@link RACE_TEST_TIMEOUT_MS}, so it never decides a live test's result.
 */
const CLAIMER_BACKSTOP_MS = 300_000;

/** The race test's clock: its start, its deadlines, and whether Bun's timeout for it has passed. */
interface RaceBudget {
	start: number;
	deadline: number;
	reapAt: number;
	ended: boolean;
}

interface RaceResult {
	/**
	 * How the claimer ended: `exited` by itself, `answered a stop order`, or killed: `killed after not
	 * exiting (its report arrived)`, `killed after not answering a stop order` or `killed after never reporting`.
	 */
	state: string;
	/** Its exit as `exit <code>` or `signal <name>`. */
	exit: string;
	/** Claims it saw refused, from its report; `null` without one. */
	failures: number | null;
	/** Claims it made, from its report; `null` without one. */
	claims: number | null;
	/** Why it stopped, from its report: `stop-file`, `stop-order`, `parent-gone`, `backstop`, or `no report`. */
	stoppedBy: string;
	/** Acquisitions the probe observed. */
	seen: number;
	/** What it wrote to stderr. */
	stderr: string;
}

/**
 * Probe `sessionId` in a tight loop while another process claims and releases
 * it at least `rounds` times, and on until the probe has observed
 * {@link ACQUISITIONS_TO_SEE} acquisitions, which it then signals by writing a
 * stop file. An acquisition is a probe answering `false` (free) followed by
 * one answering `true` (held); `null` (could not probe) is neither and breaks
 * the pair. So the test waits for the overlap it checks instead of assuming
 * it: a fixed number of claims proves none, since any stall of the probing
 * process (descheduling, a GC pause, an event-loop stall) can cover the whole
 * of a short claim loop.
 *
 * Once the overlap is proved, the claimer has until `budget.reapAt` to
 * finish its claims and exit. Only while the overlap is unproved does
 * `budget.deadline` apply: there the probe orders the claimer to stop (a
 * second file), so it reports how far it got, and kills it if it has not
 * exited {@link STOP_ORDER_GRACE_MS} later or at `budget.reapAt`, whichever
 * comes first. A kill names on stderr why it happened. The claimer is not
 * spawned once the budget is spent or the test's time is up. Every 100
 * claims the claimer checks for a gone parent, the stop order and its
 * {@link CLAIMER_BACKSTOP_MS} backstop, so a killed test process leaves no
 * claimer behind once its next check comes; none of the three interrupts a
 * claim already blocked in a system call.
 */
async function raceProbeAgainstClaims(
	tempDir: TempDir,
	sessionId: string,
	rounds: number,
	budget: RaceBudget,
): Promise<RaceResult> {
	const stopPath = tempDir.join("stop");
	const orderPath = tempDir.join("stop-now");
	const child = await spawnScript(
		tempDir,
		"claimer",
		sessionId,
		`import * as fs from "node:fs";
const [id, sessionPath] = process.argv.slice(2);
const rounds = ${rounds};
const stopPath = ${JSON.stringify(stopPath)};
const orderPath = ${JSON.stringify(orderPath)};
const parentPid = ${process.pid};
const storage = new FileSessionStorage();
const backstop = performance.now() + ${CLAIMER_BACKSTOP_MS};
let failures = 0;
let claims = 0;
let stoppedBy = 'stop-file';
while (claims < rounds || !fs.existsSync(stopPath)) {
	if (claims % 100 === 0) {
		if (process.ppid !== parentPid) { stoppedBy = 'parent-gone'; break; }
		if (fs.existsSync(orderPath)) { stoppedBy = 'stop-order'; break; }
		if (performance.now() > backstop) { stoppedBy = 'backstop'; break; }
	}
	const release = storage.claimSession(id, sessionPath);
	claims++;
	if (release) release();
	else failures++;
}
// Written synchronously, so the report reaches the probe even if the claimer then does not exit.
fs.writeSync(1, JSON.stringify({ failures, claims, stoppedBy }) + "\\n");`,
		process.env,
		() => {
			if (budget.ended || performance.now() >= budget.deadline) {
				throw new Error("the race test's time ran out before its claimer started; not starting one");
			}
		},
	);
	let exited = false;
	try {
		void child.exited.then(() => {
			exited = true;
		});
		// Read the report as it arrives, to tell a claimer that reported but did not exit from one
		// that never reported.
		let stdout = "";
		const decoder = new TextDecoder();
		const reading = (async () => {
			for await (const chunk of child.stdout) stdout += decoder.decode(chunk, { stream: true });
		})();
		const errors = new Response(child.stderr).text();
		let seen = 0;
		let previous: boolean | null = null;
		let killAt = budget.reapAt;
		let ordered = false;
		let state = "exited";
		while (!exited) {
			// Checked first whenever the probe runs again, before any wait.
			const now = performance.now();
			if (now >= killAt) {
				state = stdout.includes("\n")
					? "killed after not exiting (its report arrived)"
					: ordered
						? "killed after not answering a stop order"
						: "killed after never reporting";
				child.kill("SIGKILL");
				console.error(
					`race: claimer ${state}, ${Math.round(now - budget.start)} ms after the test's start; the probe observed ${seen} of ${ACQUISITIONS_TO_SEE} acquisitions`,
				);
				break;
			}
			if (!ordered && seen < ACQUISITIONS_TO_SEE && now >= budget.deadline) {
				// The overlap is still unproved at the deadline: order the claimer to stop, so it reports
				// how far it got.
				fs.writeFileSync(orderPath, "");
				ordered = true;
				killAt = Math.min(now + STOP_ORDER_GRACE_MS, budget.reapAt);
				console.error(
					`race: stop order given ${Math.round(now - budget.start)} ms after the test's start; the probe observed ${seen} of ${ACQUISITIONS_TO_SEE} acquisitions`,
				);
			}
			if (ordered) {
				await Promise.race([child.exited, Bun.sleep(Math.max(0, killAt - now))]);
				continue;
			}
			for (let i = 0; i < 500; i++) {
				const held = isSessionLeaseHeld(sessionId);
				if (previous === false && held === true) seen++;
				previous = held;
			}
			if (seen >= ACQUISITIONS_TO_SEE && !fs.existsSync(stopPath)) fs.writeFileSync(stopPath, "");
			// A zero-delay yield, not a wait: lets the event loop deliver the child's exit.
			await Bun.sleep(0);
		}
		await child.exited;
		await reading;
		if (state === "exited" && ordered) state = "answered a stop order";
		const report = stdout.trim().split("\n").at(-1);
		const parsed = report
			? (JSON.parse(report) as { failures: number; claims: number; stoppedBy: string })
			: { failures: null, claims: null, stoppedBy: "no report" };
		return {
			state,
			exit: child.signalCode ? `signal ${child.signalCode}` : `exit ${child.exitCode}`,
			...parsed,
			seen,
			stderr: (await errors).trim(),
		};
	} finally {
		// Never leave the claimer running past this test, whatever threw. SIGKILL: it also ends a
		// stopped claimer, which acts on a SIGTERM only once continued.
		if (!exited) {
			child.kill("SIGKILL");
			await child.exited;
		}
	}
}

describe("session lease probe", () => {
	it("counts a lease this process holds as held", () => {
		using tempDir = TempDir.createSync("@omp-lease-self-");
		const sessionId = uniqueId("self");
		const release = new FileSessionStorage().claimSession(sessionId, tempDir.join("self.jsonl"));
		expect(isSessionLeaseHeld(sessionId)).toBe(true);
		release?.();
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
	});

	it("ignores a draft marker left by a dead owner but still finds an active draft", async () => {
		using tempDir = TempDir.createSync("@omp-lease-drafts-");
		const sessionId = uniqueId("draft");
		const child = await spawnScript(
			tempDir,
			"drafts",
			sessionId,
			`import * as path from "node:path";
import { findActiveSessionDraft, tryAcquireSessionLease } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
const owners = process.env.PI_TEST_SESSION_OWNERS_DIR;
const id = process.argv[2];
const find = () => findActiveSessionDraft(cwd => cwd === owners) ?? null;
await Bun.write(path.join(owners, "interrupted.draft.json"), "{");
const inactive = find();
const lease = tryAcquireSessionLease(id);
if (!lease) throw new Error("Could not acquire the test draft lease");
let active;
try {
	await Bun.write(path.join(owners, id + ".draft.json"), JSON.stringify({ id, cwd: owners }));
	active = find();
} finally {
	lease.release();
}
process.stdout.write(JSON.stringify([inactive, active, find()]));`,
			{ ...process.env, PI_TEST_SESSION_OWNERS_DIR: tempDir.path() },
		);
		child.stdin.end();
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual([null, sessionId, null]);
	});

	it(
		"never makes a concurrent claim fail",
		async () => {
			const start = performance.now();
			const budget: RaceBudget = {
				start,
				deadline: start + RACE_BUDGET_MS,
				reapAt: start + RACE_REAP_MS,
				ended: false,
			};
			// Marks the test's time as up when Bun's timeout passes, so a late callback starts no claimer.
			const timeUp = setTimeout(() => {
				budget.ended = true;
			}, RACE_TEST_TIMEOUT_MS);
			try {
				using tempDir = TempDir.createSync("@omp-lease-race-");
				const race = await raceProbeAgainstClaims(tempDir, uniqueId("claim"), 3000, budget);
				const summary =
					`claimer ${race.state} (${race.exit}), stopped by ${race.stoppedBy} after ${race.claims ?? "?"} claims ` +
					`(${race.failures ?? "?"} refused); the probe observed ${race.seen} of ${ACQUISITIONS_TO_SEE} acquisitions` +
					(race.stderr ? `; claimer stderr: ${race.stderr}` : "");
				expect(race.exit, summary).toBe("exit 0");
				expect(race.failures, summary).toBe(0);
				expect(race.stoppedBy, summary).toBe("stop-file");
				expect(race.seen, summary).toBeGreaterThanOrEqual(ACQUISITIONS_TO_SEE);
			} finally {
				clearTimeout(timeUp);
			}
		},
		RACE_TEST_TIMEOUT_MS,
	);
>>>>>>> 899836acd5f0

/**
 * A separate realm holding a draft claim made before any daemon runs. Its enrollment timer never fires by itself:
 * the first line on its stdin runs that timer and then `act` at once, while the enrollment is unanswered, and
 * the second line releases the lease `act` put in `lease`. It prints a word after each step.
 */
async function offlineRealm(id: string, dir: TempDir, act: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage, tryAcquireSessionLease } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const setInterval = globalThis.setInterval;
let enroll, lease;
globalThis.setInterval = (run, ms) => ms === 500 ? ((enroll = run), setInterval(() => {}, 60_000)) : setInterval(run, ms);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd });
process.stdout.write("offline");
const lines = console[Symbol.asyncIterator]();
await lines.next();
// A named pipe cannot be checked for a daemon, so on Windows the first claim already probed and backs off for 1 s.
if (process.platform === "win32") await Bun.sleep(1_100);
enroll();
${act}
process.stdout.write(lease ? "held" : "refused");
await lines.next();
lease?.release();
process.stdout.write("released");
await lines.next();`,
			id,
			dir.join("draft.jsonl"),
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const output = child.stdout.getReader();
	const next = async () => new TextDecoder().decode((await output.read()).value);
	expect(await next()).toBe("offline");
	return {
		step: () => {
			child.stdin.write("\n");
			child.stdin.flush();
			return next();
		},
		async [Symbol.asyncDispose]() {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

describe("session lease bridge", () => {
	it.each(["request", "hello", "drop"] as const)(
		"opens a session offline at once while its daemon refuses (%s) on the way out, then enrolls it with the successor",
		async refuse => {
			await using daemon = await IsolatedDaemon.create();
			const id = Bun.randomUUIDv7();
			const exiting = await exitingDaemon(refuse);
			const started = performance.now();
			const lease = await Promise.try(() => tryAcquireSessionLease(id)).finally(() => {
				exiting.kill("SIGKILL");
				return exiting.exited;
			});
			// Not the host's synchronous lease timeout (10s), and not an error.
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(lease).not.toBeNull();
			try {
				const peer = await daemonClient();
				daemon.track(peer.welcome.daemon.pid);
				const params = { profile: getSessionsDir(), ids: [id] };
				await waitFor(
					async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
					"offline lease enrollment with the successor",
				);
				lease!.assertHeld();
			} finally {
				lease!.release();
			}
		},
		30_000,
	);

	it("keeps the event loop running while a daemon is slow to answer an idle session's enrollment", async () => {
		await using daemon = await IsolatedDaemon.create();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			const slow = await exitingDaemon("hold");
			const output = slow.stdout.getReader();
			const next = async () => new TextDecoder().decode((await output.read()).value);
			try {
				expect(await next()).toBe("asked");
				// A thread blocked on the answer gets here only after giving this connection up.
				slow.stdin.write("\n");
				slow.stdin.flush();
				expect(await next()).toBe("continued");
			} finally {
				slow.kill("SIGKILL");
				await slow.exited;
			}
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"enrollment with the next daemon",
			);
			lease!.assertHeld();
		} finally {
			lease!.release();
		}
	}, 30_000);

	it("asks again on a new connection when a daemon never answers an idle session's enrollment", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const lease = tryAcquireSessionLease(Bun.randomUUIDv7());
		expect(lease).not.toBeNull();
		try {
			const silent = await exitingDaemon("hold");
			const output = silent.stdout.getReader();
			const next = async () => new TextDecoder().decode((await output.read()).value);
			try {
				expect(await next()).toBe("asked");
				// Nothing else in this realm asks the daemon anything: only the enrollment's own deadline can move on.
				expect(await next()).toBe("asked");
				lease!.assertHeld();
			} finally {
				silent.kill("SIGKILL");
				await silent.exited;
			}
		} finally {
			lease!.release();
		}
	}, 30_000);

	it("reports nonlocal sessions as unknown when enrollment stalls a probe", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-probe-stall-");
		const localId = Bun.randomUUIDv7();
		const remoteId = Bun.randomUUIDv7();
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
import { FileSessionStorage, probeSessionLeases } from ${JSON.stringify(STORAGE)};
const [localId, remoteId, file, cwd] = process.argv.slice(-4);
const setInterval = globalThis.setInterval;
globalThis.setInterval = (run, ms) => (ms === 500 ? setInterval(() => {}, 60_000).unref() : setInterval(run, ms));
const release = new FileSessionStorage().claimSession(localId, file, { draftCwd: cwd });
if (!release) throw new Error("Expected offline draft claim");
process.stdout.write("offline");
const lines = console[Symbol.asyncIterator]();
await lines.next();
if (process.platform === "win32") await Bun.sleep(1_100);
const report = probeSessionLeases([localId, remoteId]);
release();
process.stdout.write(JSON.stringify(report));
await lines.return?.();`,
				localId,
				remoteId,
				dir.join("draft.jsonl"),
				dir.path(),
			],
			{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		const output = child.stdout.getReader();
		const decoder = new TextDecoder();
		try {
			expect(decoder.decode((await output.read()).value)).toBe("offline");
			const silent = await exitingDaemon("hold");
			const silentOutput = silent.stdout.getReader();
			try {
				child.stdin.write("\n");
				child.stdin.flush();
				expect(decoder.decode((await silentOutput.read()).value)).toBe("asked");
				let raw = "";
				for (;;) {
					const chunk = await output.read();
					if (chunk.done) break;
					raw += decoder.decode(chunk.value, { stream: true });
				}
				raw += decoder.decode();
				if (!raw) {
					await child.exited;
					throw new Error(`Probe child exited without output: ${await new Response(child.stderr).text()}`);
				}
				expect(JSON.parse(raw)).toEqual({ held: [localId], unknown: [remoteId] });
			} finally {
				silent.kill("SIGKILL");
				await silent.exited;
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 30_000);

	it("gives back an enrollment released on its way before the session is claimed again", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-retake-");
		const id = Bun.randomUUIDv7();
		await using realm = await offlineRealm(id, dir, "release(); lease = tryAcquireSessionLease(id);");
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const params = { profile: getSessionsDir(), ids: [id] };
		expect(await realm.step()).toBe("held");
		expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).toEqual([true]);
		const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
			SESSION_LEASES_KIND,
			"beginMove",
			{ profile: params.profile },
		);
		await peer.call(SESSION_LEASES_KIND, "endMove", { token });
		expect(owners).toEqual([]); // The new claim does not carry the released draft's identity.
		expect(await realm.step()).toBe("released");
		expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).toEqual([false]);
	}, 30_000);

	it("stops the next claim when an enrollment on its way is refused", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-refused-");
		const id = Bun.randomUUIDv7();
		await using realm = await offlineRealm(
			id,
			dir,
			`try { lease = tryAcquireSessionLease("other"); } catch (error) {
	if (!error.message.includes("Another writer holds")) throw error;
}`,
		);
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		// Another process claimed the session before the realm reached the daemon.
		const claim = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		expect(await realm.step()).toBe("refused");
	}, 30_000);

	it("keeps same-realm claims refcounted but takes no cross-process lock offline", async () => {
		await using _daemon = await IsolatedDaemon.create(); // Deliberately never started.
		using dir = TempDir.createSync("omp-lease-offline-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const child = await owner(id, dir);
		try {
			expect(isSessionLeaseHeld(id)).toBe(false);
			const first = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
			const second = storage.claimSession(id, dir.join("draft.jsonl"));
			expect(first).not.toBeNull();
			expect(second).not.toBeNull();
			first!();
			expect(tryAcquireSessionLease(id)).toBeNull();
			second!();
			expect(isSessionLeaseHeld(id)).toBe(false);
			expect(fs.readdirSync(dir.path())).toEqual([]);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	}, 15_000);

	it("enrolls an already-open idle draft when its daemon starts later", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-late-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const file = dir.join("draft.jsonl");
		const release = storage.claimSession(id, file, { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		try {
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment",
			);
			const newCwd = dir.join("new");
			storage.updateSessionOwner(id, file, { draftCwd: newCwd, draftDirectories: [] });
			const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: params.profile },
			);
			try {
				expect(owners).toContainEqual({ id, file, cwd: newCwd, directories: [] });
				expect(() =>
					storage.updateSessionOwner(id, file, { draftCwd: dir.path(), draftDirectories: [] }),
				).toThrow();
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			release!();
		}
	}, 15_000);

	it("exposes draft owners, refuses contention and fenced claims, and reclaims a crashed owner's lease", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-broker-");
		const id = "held with spaces/../x";
		const child = await owner(id, dir);
		try {
			expect(probeSessionLeases(["", "free", id])).toEqual({ held: [id], unknown: [] });
			expect(tryAcquireSessionLease(id)).toBeNull();
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", id, "free"], {
				env: process.env,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [id], unknown: [] });
			const client = await daemonClient();
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: getSessionsDir() },
			);
			try {
				expect(owners).toContainEqual({
					id,
					file: dir.join("draft.jsonl"),
					cwd: dir.path(),
					directories: [dir.path()],
				});
				expect(() => tryAcquireSessionLease("fenced")).toThrow();
				// The draft claim is a bare storage owner, not a movable SessionManager.
				// Its realm must receive the freeze and return that refusal over the control connection.
				await expect(client.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] })).rejects.toThrow(
					"uncooperative session holder",
				);
			} finally {
				await client.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
<<<<<<< HEAD
		await waitFor(() => isSessionLeaseHeld(id) === false, "crashed draft lease release");
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	// Windows has no SIGSTOP to stall a daemon with.
	it.skipIf(process.platform === "win32")(
		"takes a claim back from a daemon that stalled past the reply deadline and then went on",
		async () => {
			await using _daemon = await IsolatedDaemon.running();
			const peer = await daemonClient();
			const { pid } = peer.welcome.daemon;
			const profile = getSessionsDir();
			const held = async (id: string) =>
				(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] }))[0];
			const id = Bun.randomUUIDv7();
			const lease = tryAcquireSessionLease(id);
			expect(await held(id)).toBe(true);
			try {
				process.kill(pid, "SIGSTOP");
				try {
					// Blocks until the deadline, then gives the connection up.
					tryAcquireSessionLease(Bun.randomUUIDv7())!.release();
				} finally {
					process.kill(pid, "SIGCONT");
				}
				// The daemon granting a new claim means the next connection already asked for the old one.
				await waitFor(async () => {
					const next = Bun.randomUUIDv7();
					const nextLease = tryAcquireSessionLease(next);
					try {
						return await held(next);
					} finally {
						nextLease!.release();
					}
				}, "a claim on the next connection");
				lease!.assertHeld();
			} finally {
				lease!.release();
			}
			expect(await held(id)).toBe(false);
		},
		40_000,
	);

	it("keeps writing through a claim whose daemon died, and claims it again from the next daemon", async () => {
		await using daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"the claim on the next daemon",
			);
			lease!.assertHeld();
		} finally {
			// A session close must not fail on a claim its daemon lost (#22618).
			lease!.release();
		}
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);
||||||| 571236a1085b
		expect(isSessionLeaseHeld(heldId)).toBe(false);
	}, 60_000);
=======
		expect(isSessionLeaseHeld(heldId)).toBe(false);
	}, 60_000);

	// An older Linux build holds a lease as the abstract name of its lock path and never makes the
	// owners directory, so a probe of a directory nobody created must still ask the lock.
	it.skipIf(process.platform !== "linux")(
		"sees a lease an older build holds before the owners directory exists",
		() => {
			using tempDir = TempDir.createSync("@omp-lease-older-");
			const ownersDir = tempDir.join("owners");
			const sessionId = uniqueId("older-build");
			// The lease is `<owners>/<id>`, locked at `${path}.lock` (pi-utils `isFileLockHeld`).
			const lockPath = `${path.resolve(ownersDir, sessionId)}.lock`;
			const previousOwnersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
			process.env.PI_TEST_SESSION_OWNERS_DIR = ownersDir;
			try {
				const release = holdAsAnOlderLinuxBuild(lockPath);
				try {
					// The name is the one the native probe reads, or this test would check nothing.
					expect(FileLock.isHeld(lockPath)).toBe(true);
					expect(isSessionLeaseHeld(sessionId)).toBe(true);
					expect(fs.existsSync(ownersDir)).toBe(false);
				} finally {
					release();
				}
				expect(isSessionLeaseHeld(sessionId)).toBe(false);
			} finally {
				if (previousOwnersDir === undefined) delete process.env.PI_TEST_SESSION_OWNERS_DIR;
				else process.env.PI_TEST_SESSION_OWNERS_DIR = previousOwnersDir;
			}
		},
	);
>>>>>>> 899836acd5f0
});
