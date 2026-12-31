import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	isSessionStoreWriteRefusal,
	SessionLockError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet } from "../helpers/agent-session-9";
import { holdAsAnOlderLinuxBuild } from "../helpers/older-build-lock";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");

const uniqueId = (label: string) => `lease-probe-${label}-${process.pid}-${Bun.nanoseconds()}`;

/** Sets `name` to `value` in the environment until the returned value is disposed, which puts back what was there. */
function setEnv(name: string, value: string): Disposable {
	const previous = process.env[name];
	process.env[name] = value;
	return {
		[Symbol.dispose]() {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
		},
	};
}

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
		using _ownersDir = setEnv("PI_TEST_SESSION_OWNERS_DIR", shared);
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
	});
});

describe("`omp --continue` and a session's lock", () => {
	useTempAgentDir("omp-continue-lock-");

	/** Two stored sessions of one directory, the second one last written. */
	function storedSessions(tempDir: TempDir): { dir: string; older: string; newest: string; newestId: string } {
		const dir = tempDir.join("sessions");
		fs.mkdirSync(dir);
		const [older, newest] = [1, 2].map(day => {
			const id = uniqueId(`continue-${day}`);
			const timestamp = `2026-01-0${day}T00:00:00.000Z`;
			const file = path.join(dir, `2026-01-0${day}T00-00-00-000Z_${id}.jsonl`);
			const message = { role: "user", content: `day ${day}`, timestamp: Date.parse(timestamp) };
			const entries = [
				{ type: "session", version: 3, id, timestamp, cwd: tempDir.path() },
				{ type: "message", id: `m${day}`, parentId: null, timestamp, message },
			];
			fs.writeFileSync(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join(""));
			fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
			return { id, file };
		});
		return { dir, older: older!.file, newest: newest!.file, newestId: newest!.id };
	}

	it("opens the newest session when nobody can say who holds it, and saves its next turn there", async () => {
		// The terminal's record of its last session is this test's own.
		using _pane = setEnv("TMUX_PANE", "%continue-lock");
		using tempDir = TempDir.createSync("omp-continue-lock-");
		const { dir, newest, newestId } = storedSessions(tempDir);
		// A directory others can enter holds no trusted lock, so the look at the lock throws.
		const shared = tempDir.join("owners");
		fs.mkdirSync(shared);
		fs.chmodSync(shared, 0o755);
		using _ownersDir = setEnv("PI_TEST_SESSION_OWNERS_DIR", shared);
		expect(isSessionLeaseHeld(newestId)).toBeNull();
		const manager = await SessionManager.continueRecent(tempDir.path(), dir, new FileSessionStorage());
		expect(manager.getSessionFile()).toBe(newest);
		manager.appendMessage({ role: "user", content: "the next turn", timestamp: 1 });
		await manager.close();
		expect(manager.getSessionFile()).toBe(newest);
		expect(fs.readFileSync(newest, "utf8")).toContain("the next turn");
	});

	it("passes over the newest session while another process holds it", async () => {
		// The terminal's record of its last session is this test's own.
		using _pane = setEnv("TMUX_PANE", "%continue-lock");
		using tempDir = TempDir.createSync("omp-continue-lock-");
		const { dir, older, newestId } = storedSessions(tempDir);
		const owner = await spawnOwner(tempDir, newestId);
		try {
			const manager = await SessionManager.continueRecent(tempDir.path(), dir, new FileSessionStorage());
			expect(manager.getSessionFile()).toBe(older);
			await manager.close();
		} finally {
			owner.stdin.end();
			await owner.exited;
		}
	}, 60_000);
});

/** What one append to `file` answered: `appended`, or the name of the error that refused it. */
type Append = (file: string) => string;

const FOREIGN_LINE = "from another writer\n";

/** An {@link Append} by a second writer in this process. */
const appendHere: Append = file => {
	try {
		const writer = new FileSessionStorage().openWriter(file, { managed: true });
		writer.appendSync!(FOREIGN_LINE);
		void writer.close();
		return "appended";
	} catch (error) {
		return (error as Error).name;
	}
};

/** An {@link Append} by another process, which gets `env` over this one's. */
function appendElsewhere(tempDir: TempDir, env: Record<string, string> = {}): Append {
	const script = tempDir.join("append.ts");
	fs.writeFileSync(
		script,
		`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
try {
	const writer = new FileSessionStorage().openWriter(process.argv[2], { managed: true });
	writer.appendSync(${JSON.stringify(FOREIGN_LINE)});
	await writer.close();
	console.log("appended");
} catch (error) {
	console.log(error.name);
}`,
	);
	return file => {
		const child = Bun.spawnSync([process.execPath, script, file], { env: { ...process.env, ...env } });
		return child.stdout.toString().trim() || child.stderr.toString();
	};
}

/** A stored journal, alone in its directory. */
function storedJournal(tempDir: TempDir): { dir: string; file: string } {
	const dir = tempDir.join("sessions");
	fs.mkdirSync(dir);
	const file = path.join(dir, "journal.jsonl");
	fs.writeFileSync(file, "stored\n");
	return { dir, file };
}

/** The next output of `child`, which it writes when it is where the test needs it. */
async function reached(child: Awaited<ReturnType<typeof spawnScript>>, output: string): Promise<void> {
	const reader = child.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	expect(new TextDecoder().decode(value)).toBe(output);
}

describe("the lock of each write of a journal", () => {
	/** Rewrites `file` while `append` tries `spelling` between the rewrite's look at the size and its rename. */
	async function expectRefusedDuringRewrite(file: string, append: Append, spelling = file): Promise<void> {
		const storage = new FileSessionStorage();
		const rename = storage.renameSync.bind(storage);
		const during: string[] = [];
		storage.renameSync = (from, to) => {
			during.push(append(spelling));
			rename(from, to);
		};
		await storage.writeTextAtomic(file, "rewritten\n", { expectedSize: fs.statSync(file).size });
		expect(during).toEqual([SessionLockError.name]);
		expect(append(spelling)).toBe("appended");
		expect(fs.readFileSync(file, "utf8")).toBe(`rewritten\n${FOREIGN_LINE}`);
		expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
	}

	it("keeps another process's append out of a rewrite between its look at the size and its rename", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		await expectRefusedDuringRewrite(storedJournal(tempDir).file, appendElsewhere(tempDir));
	}, 60_000);

	it("is one lock for a journal reached through a linked directory", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const { dir, file } = storedJournal(tempDir);
		const link = tempDir.join("link");
		fs.symlinkSync(dir, link);
		await expectRefusedDuringRewrite(file, appendElsewhere(tempDir), path.join(link, "journal.jsonl"));
	}, 60_000);

	it("holds where the session owners directory can hold no lock", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const shared = tempDir.join("owners");
		fs.mkdirSync(shared);
		fs.chmodSync(shared, 0o755);
		using _ownersDir = setEnv("PI_TEST_SESSION_OWNERS_DIR", shared);
		// The owners directory supplies no lease here: nobody can say who holds a session, and a new claim is refused.
		const id = uniqueId("journal-owners");
		expect(isSessionLeaseHeld(id)).toBeNull();
		const claim = { draftCwd: tempDir.path(), draftDirectories: [], writer: true };
		expect(() => new FileSessionStorage().claimSession(id, tempDir.join("new.jsonl"), claim)).toThrow(
			"is not a private directory",
		);
		await expectRefusedDuringRewrite(storedJournal(tempDir).file, appendElsewhere(tempDir));
	}, 60_000);

	it.each([
		["session owners directory", (other: string) => ({ PI_TEST_SESSION_OWNERS_DIR: other })],
		[
			"home and state directory",
			// Outside a test run the owners directory follows these two.
			(other: string) => ({
				PI_TEST_RUNTIME: "",
				PI_TEST_SESSION_OWNERS_DIR: "",
				HOME: other,
				XDG_STATE_HOME: other,
			}),
		],
	])(
		"is one lock for a process with another %s",
		async (_name, env) => {
			using tempDir = TempDir.createSync("omp-publish-lock-");
			const other = tempDir.join("other");
			fs.mkdirSync(other, { mode: 0o700 });
			await expectRefusedDuringRewrite(storedJournal(tempDir).file, appendElsewhere(tempDir, env(other)));
		},
		60_000,
	);

	it("keeps out a second writer in the same process", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		await expectRefusedDuringRewrite(storedJournal(tempDir).file, appendHere);
	});

	it("lends the lock of a whole step to the writes in it, and not to a second writer inside one of them", () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const { file } = storedJournal(tempDir);
		const storage = new FileSessionStorage();
		const rename = storage.renameSync.bind(storage);
		const during: string[] = [];
		storage.renameSync = (from, to) => {
			during.push(appendHere(file));
			rename(from, to);
		};
		storage.withSessionFileLockSync(file, () => {
			storage.writeTextSync(file, "rewritten\n");
			expect(appendHere(file)).toBe("appended");
		});
		expect(during).toEqual([SessionLockError.name]);
		expect(fs.readFileSync(file, "utf8")).toBe(`rewritten\n${FOREIGN_LINE}`);
	});

	it.skipIf(process.platform === "win32")("writes nothing when the lock cannot be taken", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const { dir, file } = storedJournal(tempDir);
		const storage = new FileSessionStorage();
		const writer = storage.openWriter(file, { managed: true });
		// A directory in the lock file's place takes no lock, as no file does on a file system without locks.
		const lockFile = path.join(dir, ".journal.jsonl.lock.os");
		fs.rmSync(lockFile, { force: true });
		fs.mkdirSync(lockFile);
		expect(() => writer.appendSync!("lost\n")).toThrow(SessionLockError);
		await expect(storage.writeTextAtomic(file, "lost\n")).rejects.toBeInstanceOf(SessionLockError);
		expect(() => storage.openWriter(file, { flags: "w" })).toThrow(SessionLockError);
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.readFileSync(file, "utf8")).toBe("stored\n");
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"names a directory that denies the lock file as the store's refusal, not as another writer",
		() => {
			using tempDir = TempDir.createSync("omp-publish-lock-");
			const { dir, file } = storedJournal(tempDir);
			fs.chmodSync(dir, 0o500);
			try {
				let refusal: unknown;
				try {
					// A writer that empties the journal as it opens needs the lock file. A writer that appends in place
					// locks the journal itself there instead (publish-lock-os-gate.test.ts).
					new FileSessionStorage().openWriter(file, { flags: "w" });
				} catch (error) {
					refusal = error;
				}
				expect(refusal).toMatchObject({ code: "EACCES" });
				expect(isSessionStoreWriteRefusal(refusal)).toBe(true);
			} finally {
				fs.chmodSync(dir, 0o700);
			}
		},
	);

	it("keeps a refused turn in the session, which stores it once the other writer is done", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const manager = SessionManager.create(tempDir.path(), tempDir.join("sessions"), new FileSessionStorage());
		manager.appendMessage(assistantMessage(sonnet(), [{ type: "text", text: "before" }]));
		const file = manager.getSessionFile()!;
		const refusals: string[] = [];
		manager.onPersistenceError(error => refusals.push(error.name));
		const holder = await spawnScript(
			tempDir,
			"holder",
			file,
			`import * as fs from "node:fs";
new FileSessionStorage().withSessionFileLockSync(process.argv[2], () => {
	fs.writeSync(1, "held");
	fs.readSync(0, Buffer.alloc(1));
});`,
			{ ...process.env, PI_TEST_SESSION_OWNERS_DIR: tempDir.join("owners") },
		);
		try {
			await reached(holder, "held");
			manager.appendMessage({ role: "user", content: "refused", timestamp: 1 });
			expect(refusals).toEqual([SessionLockError.name]);
			expect(fs.readFileSync(file, "utf8")).not.toContain("refused");
		} finally {
			holder.stdin.end();
			await holder.exited;
		}
		manager.appendMessage({ role: "user", content: "next", timestamp: 2 });
		await manager.close();
		expect(manager.getSessionFile()).toBe(file);
		const stored = fs.readFileSync(file, "utf8").split("\n");
		const turns = stored.flatMap(line => ["before", "refused", "next"].filter(text => line.includes(`"${text}"`)));
		expect(turns).toEqual(["before", "refused", "next"]);
	}, 60_000);

	it("loses no confirmed write of two processes that append, rewrite and close at once", async () => {
		using tempDir = TempDir.createSync("omp-publish-lock-");
		const { file } = storedJournal(tempDir);
		const names = ["one", "two"];
		const spawnWriter = (name: string) =>
			spawnScript(
				tempDir,
				name,
				file,
				`import * as fs from "node:fs";
const file = process.argv[2];
const storage = new FileSessionStorage();
const confirmed = [];
const attempt = async (line, write) => {
	try {
		await write(line);
		confirmed.push(line);
	} catch (error) {
		if (error.name !== "SessionLockError" && error.name !== "SessionWriteConflictError") throw error;
	}
};
fs.writeSync(1, "ready");
fs.readSync(0, Buffer.alloc(1));
for (let i = 0; i < 80; i++) {
	await attempt("${name} append " + i, async line => {
		const writer = storage.openWriter(file, { managed: true });
		try {
			writer.appendSync(line + "\\n");
		} finally {
			await writer.close().catch(() => {});
		}
	});
	await attempt("${name} rewrite " + i, async line => {
		const text = fs.readFileSync(file, "utf8");
		await storage.writeTextAtomic(file, text + line + "\\n", { expectedSize: Buffer.byteLength(text) });
	});
}
fs.writeFileSync(process.argv[3] + ".confirmed", JSON.stringify(confirmed));`,
				{ ...process.env, PI_TEST_SESSION_OWNERS_DIR: tempDir.join(`owners-${name}`) },
			);
		const writers = await Promise.all(names.map(spawnWriter));
		try {
			await Promise.all(writers.map(writer => reached(writer, "ready")));
			for (const writer of writers) writer.stdin.end();
			for (const writer of writers) {
				const errors = await new Response(writer.stderr).text();
				expect(await writer.exited, errors).toBe(0);
			}
			const stored = fs.readFileSync(file, "utf8").split("\n");
			for (const name of names) {
				const confirmed: string[] = JSON.parse(fs.readFileSync(tempDir.join(`${name}.jsonl.confirmed`), "utf8"));
				expect(confirmed.length).toBeGreaterThan(0);
				expect(confirmed.filter(line => !stored.includes(line))).toEqual([]);
			}
		} finally {
			for (const writer of writers) writer.kill("SIGKILL");
			await Promise.all(writers.map(writer => writer.exited));
		}
	}, 60_000);
});
