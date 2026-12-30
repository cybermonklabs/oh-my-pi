import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	SessionLockError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { holdAsAnOlderLinuxBuild } from "../helpers/older-build-lock";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");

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
	);
	const { value } = await child.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("claimed\n");
	return child;
}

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

describe("session lock on the operating system", () => {
	it("counts a lease this process holds as held", () => {
		using tempDir = TempDir.createSync("@omp-lease-self-");
		const sessionId = uniqueId("self");
		const release = new FileSessionStorage().claimSession(sessionId, tempDir.join("self.jsonl"));
		expect(isSessionLeaseHeld(sessionId)).toBe(true);
		release?.();
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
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

	it("sees another process's lease until it exits; `omp session lease --json` lists only held ids", async () => {
		using tempDir = TempDir.createSync("@omp-lease-cli-");
		const heldId = uniqueId("held");
		// Not a plain token, so claim and probe must agree on the hashed lease name.
		const hashedHeldId = `${uniqueId("hashed")} with space/../x`;
		expect(isSessionLeaseHeld(heldId)).toBe(false);
		const owners = [await spawnOwner(tempDir, heldId), await spawnOwner(tempDir, hashedHeldId)];
		try {
			expect(isSessionLeaseHeld(heldId)).toBe(true);
			const ids = [heldId, uniqueId("free"), "../../etc/passwd", "", "-dash", "x".repeat(300), hashedHeldId];
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", ...ids], {
				env: { ...process.env, PI_CODING_AGENT_DIR: tempDir.join("agent") },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [heldId, hashedHeldId], unknown: [] });
		} finally {
			for (const child of owners) {
				child.stdin.end();
				await child.exited;
			}
		}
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

	it("refuses a new session whose lock cannot be taken, so two starts under one id write no two journals", () => {
		using tempDir = TempDir.createSync("omp-lease-unavailable-");
		// A directory others can enter holds no trusted lock.
		const shared = tempDir.join("owners");
		fs.mkdirSync(shared);
		fs.chmodSync(shared, 0o755);
		vi.stubEnv("PI_TEST_SESSION_OWNERS_DIR", shared);
		try {
			const id = uniqueId("unavailable");
			const claim = { draftCwd: tempDir.path(), draftDirectories: [], writer: true };
			const storage = new FileSessionStorage();
			expect(() => storage.claimSession(id, tempDir.join("new.jsonl"), claim)).toThrow("is not a private directory");
			// The journal on the disk tells a second start of a stored session what it holds.
			const stored = tempDir.join("stored.jsonl");
			fs.writeFileSync(stored, `${JSON.stringify({ type: "session", version: 3, id, timestamp: "", cwd: "/" })}\n`);
			const release = storage.claimSession(id, stored, claim);
			expect(release).toBeFunction();
			release?.();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("keeps another process's append out of a rewrite between its look at the size and its rename", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const file = tempDir.join("journal.jsonl");
		fs.writeFileSync(file, "stored\n");
		const script = tempDir.join("append.ts");
		fs.writeFileSync(
			script,
			`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
try {
	const writer = new FileSessionStorage().openWriter(process.argv[2], { managed: true });
	writer.appendSync("from another process\\n");
	await writer.close();
	console.log("appended");
} catch (error) {
	console.log(error.name);
}`,
		);
		const append = () =>
			Bun.spawnSync([process.execPath, script, file], { env: process.env }).stdout.toString().trim();
		const storage = new FileSessionStorage();
		const rename = storage.renameSync.bind(storage);
		const during: string[] = [];
		storage.renameSync = (from, to) => {
			during.push(append());
			rename(from, to);
		};
		await storage.writeTextAtomic(file, "rewritten\n", { expectedSize: 7 });
		expect(during).toEqual([SessionLockError.name]);
		expect(append()).toBe("appended");
		expect(fs.readFileSync(file, "utf8")).toBe("rewritten\nfrom another process\n");
	}, 60_000);
});
