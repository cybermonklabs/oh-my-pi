/**
 * A completed background result when a signal ends the process: postmortem gives the whole teardown 10 s
 * (`CLEANUP_DEADLINE_MS`) and then exits, so a dispose that waits for the result's format step up to its own 10 s
 * bound exits with the result in no transcript and nobody told. A dispose for a process that is ending keeps it at
 * once, without its artifact, and a result that starts formatting later in the teardown is named on stderr at the
 * exit. Each case runs `fixtures/agent-session-dispose-signal-process.ts` in a process of its own.
 * Without the keep a held row exits at about 11 s with nothing kept and no notice, and a result whose format step ends
 * 2 s into the teardown is dropped too: the session it reaches is already disposing.
 *
 * The joined rows: the signal often joins a disposal already running (print mode's own end of a run), whose single
 * teardown goes on with that first call's options. Without the join the signal's reason goes nowhere: the result is in
 * no journal, no notice names it and nothing reaches stderr. Those rows read the journal on disk.
 *
 * The held-journal rows: the journal on disk receives the kept result's line but does not acknowledge it before
 * postmortem exits. The session's own append is no proof the result was saved: until storage confirms the write the
 * job is named on stderr at the exit. Their control acknowledges the same write, which is then on disk, with no line
 * on stderr.
 *
 * The control: a turn delivered the result before the signal. The journal holds it once after the signal's exit, so
 * the fixture's journal reading and the signal's exit code are live.
 *
 * The exit report rows (Linux): the report logs its record, then names the job with `writeExitStderrLine`, which
 * waits for stderr only within the exit's 500 ms and counts a line stderr did not take. With stderr a FIFO this test
 * filled to the brim, a natural exit (`process.exit`, where the report runs after the logger's last flush) and a hard
 * one (`postmortem.exitProcess`, where it runs before) each wait for stderr once, then exit 1 with a loss record after
 * the report's record. The exit's steps, from the child's EXITING line to its EXITED line, stay under one wait and a
 * half, and what follows them under 400 ms; their controls add a second wait of 500 ms to each, which breaks that
 * bound. So does a report written with `fs.writeSync(2)`: that exit waits until this test reads stderr. The same
 * count holds after a last flush run early, and without the log bridge (its sink refused). With a stale addon (no
 * native log exports) the line gets one write that does not wait: stderr full or closed, the exit is 1 at once with a
 * loss record; stderr read, the line is written once and the exit is 0, as it is with the addon's queue.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "agent-session-dispose-signal-process.ts");
const JOB_ID = "dispose-signal-task";
const MARKER = "DISPOSE-SIGNAL-RESULT";
const NAMED_ON_STDERR = `Background job ${JOB_ID} finished while this session was closing, and the process exited before its result reached the transcript.`;

interface Observed {
	code: number;
	formattingAt?: number;
	shutdownAt?: number;
	signalAt?: number;
	/** When the journal received the append of the result's line (DISPOSE_SIGNAL_JOURNAL). */
	publishAt?: number;
	kept: Array<{ at: number; noted: boolean }>;
	notices: Array<{ at: number; message: string; source?: string }>;
	/** The journal's lines that hold the result, with the file store; undefined without one. */
	journal?: { seeded: boolean; results: number; previews: number };
	stillAlive: boolean;
	stderr: string;
}

// Every line the child writes comes before its exit. A signal exit ends through postmortem's hard exit, which skips
// the `exit` event, so the child cannot remove its own directory: this process gives it one and removes it.
async function runCase(env: Record<string, string>): Promise<Observed> {
	using tempDir = TempDir.createSync("@omp-dispose-signal-");
	const fileStore = env.DISPOSE_SIGNAL_STORE === "file" ? { OMP_SESSION_STORAGE: "file" } : {};
	const child = Bun.spawn([process.execPath, FIXTURE], {
		cwd: path.join(import.meta.dir, ".."),
		env: { ...process.env, ...env, ...fileStore, TMPDIR: tempDir.path() },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const observed: Observed = {
		code,
		kept: [],
		notices: [],
		stillAlive: stdout.includes("STILL-ALIVE"),
		stderr,
	};
	for (const line of stdout.split("\n")) {
		const [kind, at, ...rest] = line.split(" ");
		const time = Number(at);
		const tail = rest.join(" ");
		if (kind === "FORMATTING") observed.formattingAt = time;
		else if (kind === "SHUTDOWN") observed.shutdownAt = time;
		else if (kind === "SIGNAL") observed.signalAt = time;
		else if (kind === "PUBLISH") observed.publishAt ??= time;
		else if (kind === "KEPT") observed.kept.push({ at: time, noted: JSON.parse(tail).noted === true });
		else if (kind === "NOTICE") {
			const notice = JSON.parse(tail);
			observed.notices.push({ at: time, message: String(notice.message), source: notice.source });
		} else if (kind === "JOURNAL") {
			// Read before this process removes the child's directory.
			const lines = fs.readFileSync(tail, "utf8").split("\n");
			observed.journal = {
				seeded: lines.some(entry => entry.includes("DISPOSE-SIGNAL-SEED")),
				results: lines.filter(entry => entry.includes(MARKER)).length,
				previews: lines.filter(entry => entry.includes(MARKER) && entry.includes("Full output not saved")).length,
			};
		}
	}
	console.log(
		`[dispose-signal] ${JSON.stringify(env)} -> ${JSON.stringify({ ...observed, stderr: stderr.slice(-800) })}`,
	);
	return observed;
}

for (const owned of [true, false]) {
	it(`keeps a result still formatting when SIGTERM ends the process, at once and before the exit (${owned ? "owned" : "shared"} job manager)`, async () => {
		const observed = await runCase({
			DISPOSE_SIGNAL_MODE: "formatting",
			DISPOSE_SIGNAL_HOLD_MS: "30000",
			DISPOSE_SIGNAL_OWNED: owned ? "1" : "0",
		});
		const signalAt = observed.signalAt ?? Number.NaN;
		expect({
			formatting: observed.formattingAt !== undefined,
			signalled: observed.signalAt !== undefined,
			stillAlive: observed.stillAlive,
			// Kept, cut to its preview with the note, and within 3 s of the signal: the teardown waits for no format
			// step.
			kept: observed.kept.map(entry => entry.noted),
			keptAtOnce: observed.kept.some(entry => entry.at - signalAt < 3_000),
			told: observed.notices.some(notice => notice.message.includes(JOB_ID)),
		}).toEqual({
			formatting: true,
			signalled: true,
			stillAlive: false,
			kept: [true],
			keptAtOnce: true,
			told: true,
		});
	}, 120_000);
}

it("keeps a result whose format step ends 2 s into a SIGTERM teardown", async () => {
	const observed = await runCase({
		DISPOSE_SIGNAL_MODE: "formatting",
		DISPOSE_SIGNAL_HOLD_MS: "2000",
		DISPOSE_SIGNAL_OWNED: "1",
	});
	expect({
		formatting: observed.formattingAt !== undefined,
		signalled: observed.signalAt !== undefined,
		stillAlive: observed.stillAlive,
		kept: observed.kept.length > 0,
	}).toEqual({ formatting: true, signalled: true, stillAlive: false, kept: true });
}, 120_000);

it("names on stderr, at the exit, a result that started formatting during a SIGTERM teardown that outlasted its deadline", async () => {
	const observed = await runCase({
		DISPOSE_SIGNAL_MODE: "late",
		DISPOSE_SIGNAL_HOLD_MS: "60000",
		DISPOSE_SIGNAL_OWNED: "1",
	});
	const named = NAMED_ON_STDERR;
	expect({
		formatting: observed.formattingAt !== undefined,
		formattedAfterSignal: (observed.formattingAt ?? 0) > (observed.signalAt ?? Number.POSITIVE_INFINITY),
		stillAlive: observed.stillAlive,
		kept: observed.kept.length,
		namedOnStderr: observed.stderr.includes(named),
	}).toEqual({
		formatting: true,
		formattedAfterSignal: true,
		stillAlive: false,
		kept: 0,
		namedOnStderr: true,
	});
}, 120_000);

for (const owned of [true, false]) {
	it(`keeps in the journal, at once, a result still formatting when SIGTERM joins an ordinary disposal (${owned ? "owned" : "shared"} job manager)`, async () => {
		const observed = await runCase({
			DISPOSE_SIGNAL_MODE: "joined",
			DISPOSE_SIGNAL_HOLD_MS: "30000",
			DISPOSE_SIGNAL_OWNED: owned ? "1" : "0",
			DISPOSE_SIGNAL_STORE: "file",
		});
		const signalAt = observed.signalAt ?? Number.NaN;
		expect({
			code: observed.code,
			formatting: observed.formattingAt !== undefined,
			// The ordinary dispose was held in its `session_shutdown` handler when the signal came.
			joined: observed.shutdownAt !== undefined && observed.shutdownAt <= signalAt,
			stillAlive: observed.stillAlive,
			kept: observed.kept.map(entry => entry.noted),
			keptAtOnce: observed.kept.some(entry => entry.at - signalAt < 3_000),
			told: observed.notices.filter(notice => notice.message.includes(JOB_ID)).length,
			// On disk once, as the preview with its note, after the seed turn.
			journal: observed.journal,
			namedOnStderr: observed.stderr.includes(NAMED_ON_STDERR),
		}).toEqual({
			code: 143,
			formatting: true,
			joined: true,
			stillAlive: false,
			kept: [true],
			keptAtOnce: true,
			told: 1,
			journal: { seeded: true, results: 1, previews: 1 },
			namedOnStderr: false,
		});
	}, 120_000);
}

for (const journal of ["released", "held"] as const) {
	it(
		journal === "released"
			? "control: a result kept when SIGTERM joins an ordinary disposal is confirmed by a journal that acknowledges its write"
			: "names on stderr, at the exit, a result kept when SIGTERM joins an ordinary disposal whose journal never confirms the write",
		async () => {
			const observed = await runCase({
				DISPOSE_SIGNAL_MODE: "joined",
				DISPOSE_SIGNAL_HOLD_MS: "30000",
				DISPOSE_SIGNAL_OWNED: "1",
				DISPOSE_SIGNAL_STORE: "file",
				DISPOSE_SIGNAL_JOURNAL: journal,
			});
			const signalAt = observed.signalAt ?? Number.NaN;
			const seen = {
				code: observed.code,
				joined: observed.shutdownAt !== undefined && observed.shutdownAt <= signalAt,
				stillAlive: observed.stillAlive,
				// The session took the preview at once: the manager's append ran.
				kept: observed.kept.map(entry => entry.noted),
				// The journal received the result's line after the signal.
				published: (observed.publishAt ?? Number.NaN) >= signalAt,
				told: observed.notices.filter(notice => notice.message.includes(JOB_ID)).length,
				journal: observed.journal,
				namedOnStderr: observed.stderr.split("\n").filter(line => line === NAMED_ON_STDERR).length,
			};
			// Acknowledged, the write is on disk and the user is told its full output was cut; held, the write is in no
			// journal when postmortem exits, so the job is named on stderr, and nothing claims it was saved.
			expect(seen).toEqual(
				journal === "released"
					? {
							code: 143,
							joined: true,
							stillAlive: false,
							kept: [true],
							published: true,
							told: 1,
							journal: { seeded: true, results: 1, previews: 1 },
							namedOnStderr: 0,
						}
					: {
							code: 143,
							joined: true,
							stillAlive: false,
							kept: [true],
							published: true,
							told: 0,
							journal: { seeded: true, results: 0, previews: 0 },
							namedOnStderr: 1,
						},
			);
		},
		120_000,
	);
}

it("keeps in the journal once a result whose format step ends 2 s into an ordinary disposal that SIGTERM joins", async () => {
	const observed = await runCase({
		DISPOSE_SIGNAL_MODE: "joined",
		DISPOSE_SIGNAL_HOLD_MS: "2000",
		DISPOSE_SIGNAL_OWNED: "1",
		DISPOSE_SIGNAL_STORE: "file",
	});
	expect({
		code: observed.code,
		joined: observed.shutdownAt !== undefined,
		stillAlive: observed.stillAlive,
		kept: observed.kept.length,
		journalResults: observed.journal?.results,
	}).toEqual({ code: 143, joined: true, stillAlive: false, kept: 1, journalResults: 1 });
}, 120_000);

it("control: a result a turn delivered before SIGTERM is in the journal once after the signal's exit", async () => {
	const observed = await runCase({
		DISPOSE_SIGNAL_MODE: "delivered",
		DISPOSE_SIGNAL_HOLD_MS: "0",
		DISPOSE_SIGNAL_OWNED: "1",
		DISPOSE_SIGNAL_STORE: "file",
	});
	expect({
		code: observed.code,
		signalled: observed.signalAt !== undefined,
		stillAlive: observed.stillAlive,
		kept: observed.kept.map(entry => entry.noted),
		journal: observed.journal,
		namedOnStderr: observed.stderr.includes(NAMED_ON_STDERR),
	}).toEqual({
		code: 143,
		signalled: true,
		stillAlive: false,
		kept: [false],
		journal: { seeded: true, results: 1, previews: 0 },
		namedOnStderr: false,
	});
}, 120_000);

it("names on stderr, at the exit, a result that started formatting after SIGTERM joined an ordinary disposal", async () => {
	const observed = await runCase({
		DISPOSE_SIGNAL_MODE: "joined-late",
		DISPOSE_SIGNAL_HOLD_MS: "60000",
		DISPOSE_SIGNAL_OWNED: "1",
		DISPOSE_SIGNAL_STORE: "file",
	});
	expect({
		code: observed.code,
		joined: observed.shutdownAt !== undefined && observed.shutdownAt <= (observed.signalAt ?? Number.NaN),
		formattedAfterSignal: (observed.formattingAt ?? 0) > (observed.signalAt ?? Number.POSITIVE_INFINITY),
		stillAlive: observed.stillAlive,
		kept: observed.kept.length,
		journalResults: observed.journal?.results,
		namedOnStderr: observed.stderr.split("\n").filter(line => line === NAMED_ON_STDERR).length,
	}).toEqual({
		code: 143,
		joined: true,
		formattedAfterSignal: true,
		stillAlive: false,
		kept: 0,
		journalResults: 0,
		namedOnStderr: 1,
	});
}, 120_000);

/** `EXIT_WAIT` in crates/natives/src/native_log.rs: the stderr time an exit gives, shared by every exit path. */
const EXIT_WAIT_MS = 500;
/**
 * The exit's steps, from the child's EXITING line to its EXITED line on its own clock, hold one wait for stderr and
 * some synchronous work: under one wait and a half. A second wait of EXIT_WAIT_MS takes them to twice the wait.
 */
const ONE_WAIT_MAX_MS = EXIT_WAIT_MS * 1.5;
/**
 * What follows the exit's steps until this test sees the child exit: the process's own teardown, the addon's exit
 * hook (which waits only for what is left of the one EXIT_WAIT_MS) and this test's polling. A second wait of
 * EXIT_WAIT_MS there takes it past this bound.
 */
const TAIL_MAX_MS = EXIT_WAIT_MS - 100;
/** How long a child is left with its stderr full after it begins to exit, before this test reads stderr. */
const HOLD_WAIT_MS = 5_000;
const SYNC_REPORT_LINE = "DISPOSE-SIGNAL-SYNC-REPORT";
const REPORT_RECORD = "Completed background results were still being delivered when the process exited";
const EARLIER_LINE = "DISPOSE-SIGNAL-EARLIER-LINE";

/** The nativeStderrLostLines of each loss record in the child's log, before and after the report's record. */
function lossesAroundReport(run: ExitReportRun): { before: number[]; after: number[] } {
	const reportAt = run.log.findIndex(line => line.includes(REPORT_RECORD));
	const before: number[] = [];
	const after: number[] = [];
	run.log.forEach((line, at) => {
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			return;
		}
		const lost =
			typeof record === "object" && record !== null ? Reflect.get(record, "nativeStderrLostLines") : undefined;
		if (typeof lost === "number") (reportAt >= 0 && at > reportAt ? after : before).push(lost);
	});
	return { before, after };
}
const BRIDGE_UNAVAILABLE = "native log bridge unavailable";
const NATIVE_LOG_FIXTURE = path.join(import.meta.dir, "fixtures", "agent-session-dispose-signal-native-log.ts");
/** The loss records' counts: lines of the addon's stderr queue, and exit lines written without it. */
const LOSS_KEYS = ["nativeStderrLostLines", "exitStderrLostLines"] as const;

/** The child's stderr: a FIFO this test reads without blocking, filled to the brim on demand. */
interface StderrFifo {
	reader: number;
	childEnd: number;
	/** Filler bytes still to skip when reading. */
	skip: number;
	text: string;
}

function openStderrFifo(dir: string): StderrFifo {
	const fifo = path.join(dir, "stderr.fifo");
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	// The child's end blocks, as an inherited stderr does.
	const childEnd = fs.openSync(fifo, fs.constants.O_WRONLY);
	return { reader, childEnd, skip: 0, text: "" };
}

/** Reads what the FIFO holds now, past the filler. */
function drainStderr(pipe: StderrFifo): void {
	const buffer = Buffer.alloc(65536);
	for (;;) {
		let read: number;
		try {
			read = fs.readSync(pipe.reader, buffer);
		} catch (error) {
			if (error instanceof Error && Reflect.get(error, "code") === "EAGAIN") return;
			throw error;
		}
		if (read === 0) return;
		const skipped = Math.min(read, pipe.skip);
		pipe.skip -= skipped;
		pipe.text += buffer.subarray(skipped, read).toString("utf8");
	}
}

/** Fills the FIFO until a write would wait: a blocking write to it now waits until this test reads. */
function fillStderr(pipe: StderrFifo, fifoPath: string): void {
	const filler = fs.openSync(fifoPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
	const chunk = Buffer.alloc(4096, "X");
	try {
		for (;;) {
			try {
				pipe.skip += fs.writeSync(filler, chunk);
			} catch (error) {
				if (!(error instanceof Error) || Reflect.get(error, "code") !== "EAGAIN") throw error;
				return;
			}
		}
	} finally {
		fs.closeSync(filler);
	}
}

interface ExitReportOptions {
	/** Add the control report written with `fs.writeSync(2)`. */
	syncReport?: boolean;
	/** Start the child with the addon's native log exports changed (DISPOSE_SIGNAL_NATIVE_LOG). */
	nativeLog?: "stale" | "sink-fail";
	/** The controls of the time bounds: a second wait of 500 ms within the exit's steps, or after them. */
	secondWait?: "span" | "tail";
	/** Run the logger's last flush before the exit. */
	earlyFlush?: boolean;
	/** Close the child's fd 2 just before the exit. */
	closeStderr?: boolean;
	/**
	 * Queue a line the logger's last flush counts as not taken, before the exit (DISPOSE_SIGNAL_EARLIER); with
	 * `drains`, this test then reads stderr until it holds that line and fills stderr again before the report runs.
	 */
	earlier?: "pending" | "drains";
}

interface ExitReportRun {
	armed: boolean;
	exiting: boolean;
	/** The child wrote NATIVE-LOG-PROBE: its native log exports were changed as asked. */
	probed: boolean;
	/** The child wrote FD2 closed: fd 2 stayed closed through its exit's steps (DISPOSE_SIGNAL_CLOSE_STDERR). */
	fd2Closed: boolean;
	/** The child's FIRST line: what its last flush returned, with DISPOSE_SIGNAL_EARLIER. */
	first: string | undefined;
	/** From the child's last line to its exit, stderr unread; null when it did not exit within HOLD_WAIT_MS. */
	exitMs: number | null;
	/** The exit's steps, from the child's EXITING line to its EXITED line on its clock; null without both. */
	stepsMs: number | null;
	/** From the end of the exit's steps to the exit this test saw; null without both times. */
	tailMs: number | null;
	/** Once stderr is read; null when the child did not exit even then. */
	exitCode: number | null;
	stderr: string[];
	log: string[];
}

async function runExitReportCase(
	exitPath: "natural" | "hard",
	stderr: "full" | "read",
	options: ExitReportOptions = {},
): Promise<ExitReportRun> {
	using tempDir = TempDir.createSync("@omp-dispose-exit-report-");
	const logDir = path.join(tempDir.path(), "logs");
	fs.mkdirSync(logDir);
	const pipe = openStderrFifo(tempDir.path());
	const child = Bun.spawn([process.execPath, options.nativeLog ? NATIVE_LOG_FIXTURE : FIXTURE], {
		cwd: path.join(import.meta.dir, ".."),
		env: {
			...process.env,
			DISPOSE_SIGNAL_MODE: "exit-report",
			DISPOSE_SIGNAL_EXIT: exitPath,
			DISPOSE_SIGNAL_HOLD_MS: "30000",
			DISPOSE_SIGNAL_OWNED: "1",
			DISPOSE_SIGNAL_LOG_DIR: logDir,
			DISPOSE_SIGNAL_SYNC_REPORT: options.syncReport ? "1" : "0",
			DISPOSE_SIGNAL_NATIVE_LOG: options.nativeLog ?? "",
			DISPOSE_SIGNAL_SECOND_WAIT: options.secondWait ?? "",
			DISPOSE_SIGNAL_EARLY_FLUSH: options.earlyFlush ? "1" : "0",
			DISPOSE_SIGNAL_CLOSE_STDERR: options.closeStderr ? "1" : "0",
			DISPOSE_SIGNAL_EARLIER: options.earlier ?? "",
			TMPDIR: tempDir.path(),
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: pipe.childEnd,
	});
	fs.closeSync(pipe.childEnd);
	let stdout = "";
	const pump = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) stdout += decoder.decode(chunk, { stream: true });
	})();
	// Real time on purpose: the rows measure whether a real full pipe holds a real exit.
	const waitFor = async (done: () => boolean, timeoutMs: number): Promise<boolean> => {
		const deadline = Date.now() + timeoutMs;
		while (!done() && Date.now() < deadline) {
			if (stderr === "read") drainStderr(pipe);
			await Bun.sleep(5);
		}
		return done();
	};
	try {
		const armed = await waitFor(() => /^ARMED /m.test(stdout) || child.exitCode !== null, 30_000);
		drainStderr(pipe);
		if (stderr === "full") fillStderr(pipe, path.join(tempDir.path(), "stderr.fifo"));
		child.stdin.write("go\n");
		child.stdin.end();
		if (options.earlier === "drains") {
			await waitFor(() => /^FIRST /m.test(stdout) || child.exitCode !== null, 10_000);
			await waitFor(() => {
				drainStderr(pipe);
				return pipe.text.includes(`${EARLIER_LINE}\n`) || child.exitCode !== null;
			}, 5_000);
			fillStderr(pipe, path.join(tempDir.path(), "stderr.fifo"));
			fs.writeFileSync(path.join(tempDir.path(), "earlier-refilled"), "ready");
		}
		const exiting = await waitFor(() => /^EXITING /m.test(stdout) || child.exitCode !== null, 10_000);
		const exitStarted = Date.now();
		const exited = await waitFor(() => child.exitCode !== null, HOLD_WAIT_MS);
		const exitMs = exited ? Date.now() - exitStarted : null;
		// Now read stderr until the child exits.
		const readDeadline = Date.now() + 15_000;
		while (child.exitCode === null && Date.now() < readDeadline) {
			drainStderr(pipe);
			await Bun.sleep(10);
		}
		drainStderr(pipe);
		const exitCode = child.exitCode;
		// Every stdout line of an exited child, its last (EXITED) included.
		if (exitCode !== null) await pump.catch(() => {});
		const log: string[] = [];
		for (const name of fs.readdirSync(logDir)) {
			log.push(...fs.readFileSync(path.join(logDir, name), "utf8").split("\n"));
		}
		const markAt = (kind: string): number | undefined => {
			const at = new RegExp(`^${kind} (\\d+)$`, "m").exec(stdout)?.[1];
			return at === undefined ? undefined : Number(at);
		};
		const exitingAt = markAt("EXITING");
		const exitedAt = markAt("EXITED");
		const stepsMs = exitingAt !== undefined && exitedAt !== undefined ? exitedAt - exitingAt : null;
		const run: ExitReportRun = {
			armed: armed && /^ARMED /m.test(stdout),
			exiting: exiting && exitingAt !== undefined,
			probed: new RegExp(`^NATIVE-LOG-PROBE ${options.nativeLog}$`, "m").test(stdout),
			fd2Closed: /^FD2 closed$/m.test(stdout),
			first: /^FIRST (.*)$/m.exec(stdout)?.[1],
			exitMs,
			stepsMs,
			tailMs: exitMs !== null && stepsMs !== null ? exitMs - stepsMs : null,
			exitCode,
			stderr: pipe.text.split("\n").filter(line => line.length > 0),
			log: log.filter(line => line.length > 0),
		};
		console.log(
			`[exit report] ${JSON.stringify({ exitPath, stderr, ...options })} -> ${JSON.stringify({ ...run, log: run.log.length, stdout: stdout.slice(-400) })}`,
		);
		return run;
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await pump.catch(() => {});
		fs.closeSync(pipe.reader);
	}
}

/**
 * The loss records in the log: the lines each key counts, summed, and whether the first of them comes after the
 * report's own record.
 */
function lossRecords(run: ExitReportRun): { reportThenLoss: boolean; lost: Record<string, number> } {
	const reportAt = run.log.findIndex(line => line.includes(REPORT_RECORD));
	const lost: Record<string, number> = {};
	let firstLossAt = -1;
	run.log.forEach((line, index) => {
		for (const key of LOSS_KEYS) {
			if (!line.includes(`"${key}"`)) continue;
			let record: unknown;
			try {
				record = JSON.parse(line);
			} catch {
				record = undefined;
			}
			const lines = typeof record === "object" && record !== null ? Reflect.get(record, key) : undefined;
			lost[key] = (lost[key] ?? 0) + (typeof lines === "number" ? lines : Number.NaN);
			if (firstLossAt < 0) firstLossAt = index;
		}
	});
	return { reportThenLoss: reportAt >= 0 && firstLossAt > reportAt, lost };
}

const namedLines = (run: ExitReportRun): number => run.stderr.filter(line => line === NAMED_ON_STDERR).length;

describe.skipIf(process.platform !== "linux")("the exit report, with stderr full", () => {
	it("names the job on stderr once at a natural exit when stderr is read, and exits 0", async () => {
		const run = await runExitReportCase("natural", "read");
		expect({
			armed: run.armed,
			exiting: run.exiting,
			exited: run.exitMs !== null,
			exitCode: run.exitCode,
			named: namedLines(run),
			reportRecord: run.log.some(line => line.includes(REPORT_RECORD)),
			lost: lossRecords(run).lost,
		}).toEqual({ armed: true, exiting: true, exited: true, exitCode: 0, named: 1, reportRecord: true, lost: {} });
	}, 120_000);

	for (const exitPath of ["natural", "hard"] as const) {
		it(`a ${exitPath} exit with an exit report to write and stderr full waits for stderr once, within the bound, exits 1, and counts the report's line after its record`, async () => {
			const run = await runExitReportCase(exitPath, "full");
			expect({
				armed: run.armed,
				exiting: run.exiting,
				// The report's line waited for stderr, which never took it ...
				waitedForStderr: run.stepsMs !== null && run.stepsMs >= EXIT_WAIT_MS - 100,
				// ... once, and the exit went on: it did not wait again, nor until this test read stderr.
				waitedOnce: run.stepsMs !== null && run.stepsMs < ONE_WAIT_MAX_MS,
				shortTail: run.tailMs !== null && run.tailMs < TAIL_MAX_MS,
				exitCode: run.exitCode,
				...lossRecords(run),
				named: namedLines(run),
			}).toEqual({
				armed: true,
				exiting: true,
				waitedForStderr: true,
				waitedOnce: true,
				shortTail: true,
				exitCode: 1,
				reportThenLoss: true,
				lost: { nativeStderrLostLines: 1 },
				named: 0,
			});
		}, 120_000);

		it(`control: a second wait of 500 ms within a ${exitPath} exit's steps takes them past the one-wait bound`, async () => {
			const run = await runExitReportCase(exitPath, "full", { secondWait: "span" });
			expect({
				exiting: run.exiting,
				pastOneWait: run.stepsMs !== null && run.stepsMs >= ONE_WAIT_MAX_MS,
				exitCode: run.exitCode,
			}).toEqual({ exiting: true, pastOneWait: true, exitCode: 1 });
		}, 120_000);

		it(`control: a second wait of 500 ms after a ${exitPath} exit's steps takes what follows them past its bound`, async () => {
			const run = await runExitReportCase(exitPath, "full", { secondWait: "tail" });
			expect({
				exiting: run.exiting,
				waitedOnce: run.stepsMs !== null && run.stepsMs < ONE_WAIT_MAX_MS,
				pastTail: run.tailMs !== null && run.tailMs >= TAIL_MAX_MS,
				exitCode: run.exitCode,
			}).toEqual({ exiting: true, waitedOnce: true, pastTail: true, exitCode: 1 });
		}, 120_000);

		it(`control: a report written with fs.writeSync(2) holds a ${exitPath} exit on the full stderr until stderr is read`, async () => {
			const run = await runExitReportCase(exitPath, "full", { syncReport: true });
			expect({
				armed: run.armed,
				exiting: run.exiting,
				heldPastTheWait: run.exitMs === null,
				exitedOnceRead: run.exitCode !== null,
				syncLine: run.stderr.filter(line => line === SYNC_REPORT_LINE).length,
			}).toEqual({ armed: true, exiting: true, heldPastTheWait: true, exitedOnceRead: true, syncLine: 1 });
		}, 120_000);

		it(`without the log bridge (its sink refused), a ${exitPath} exit with stderr full still counts the report's line after its record and exits 1`, async () => {
			const run = await runExitReportCase(exitPath, "full", { nativeLog: "sink-fail" });
			expect({
				probed: run.probed,
				bridgeUnavailable: run.log.some(line => line.includes(BRIDGE_UNAVAILABLE)),
				waitedOnce: run.stepsMs !== null && run.stepsMs < ONE_WAIT_MAX_MS,
				exitCode: run.exitCode,
				...lossRecords(run),
				named: namedLines(run),
			}).toEqual({
				probed: true,
				bridgeUnavailable: true,
				waitedOnce: true,
				exitCode: 1,
				reportThenLoss: true,
				lost: { nativeStderrLostLines: 1 },
				named: 0,
			});
		}, 120_000);

		it(`with a stale addon (no stderr queue), a ${exitPath} exit with stderr full does not wait for it, exits 1, and counts the report's line after its record`, async () => {
			const run = await runExitReportCase(exitPath, "full", { nativeLog: "stale" });
			expect({
				probed: run.probed,
				bridgeUnavailable: run.log.some(line => line.includes(BRIDGE_UNAVAILABLE)),
				notHeld: run.exitMs !== null,
				waitedOnce: run.stepsMs !== null && run.stepsMs < ONE_WAIT_MAX_MS,
				exitCode: run.exitCode,
				...lossRecords(run),
				named: namedLines(run),
			}).toEqual({
				probed: true,
				bridgeUnavailable: true,
				notHeld: true,
				waitedOnce: true,
				exitCode: 1,
				reportThenLoss: true,
				lost: { exitStderrLostLines: 1 },
				named: 0,
			});
		}, 120_000);

		it(`with a stale addon and stderr closed, a ${exitPath} exit counts the report's line after its record and exits 1`, async () => {
			const run = await runExitReportCase(exitPath, "read", { nativeLog: "stale", closeStderr: true });
			expect({
				probed: run.probed,
				exiting: run.exiting,
				fd2Closed: run.fd2Closed,
				exitCode: run.exitCode,
				...lossRecords(run),
				named: namedLines(run),
			}).toEqual({
				probed: true,
				exiting: true,
				fd2Closed: true,
				exitCode: 1,
				reportThenLoss: true,
				lost: { exitStderrLostLines: 1 },
				named: 0,
			});
		}, 120_000);
	}

	it("a hard exit whose last flush ran before the exit report still waits once, counts the report's line after its record, and exits 1", async () => {
		const run = await runExitReportCase("hard", "full", { earlyFlush: true });
		expect({
			exiting: run.exiting,
			waitedOnce: run.stepsMs !== null && run.stepsMs < ONE_WAIT_MAX_MS,
			exitCode: run.exitCode,
			...lossRecords(run),
			named: namedLines(run),
		}).toEqual({
			exiting: true,
			waitedOnce: true,
			exitCode: 1,
			reportThenLoss: true,
			lost: { nativeStderrLostLines: 1 },
			named: 0,
		});
	}, 120_000);

	it("control: with a stale addon and stderr read, a natural exit writes the report's line once and exits 0", async () => {
		const run = await runExitReportCase("natural", "read", { nativeLog: "stale" });
		expect({
			probed: run.probed,
			bridgeUnavailable: run.log.some(line => line.includes(BRIDGE_UNAVAILABLE)),
			exitCode: run.exitCode,
			named: namedLines(run),
			lost: lossRecords(run).lost,
		}).toEqual({ probed: true, bridgeUnavailable: true, exitCode: 0, named: 1, lost: {} });
	}, 120_000);

	for (const exitPath of ["natural", "hard"] as const) {
		it(`a line the last flush counted that stderr took afterwards does not hide the ${exitPath} exit report's lost line`, async () => {
			const run = await runExitReportCase(exitPath, "full", { earlier: "drains" });
			expect({
				first: run.first,
				earlierOnStderr: run.stderr.filter(line => line === EARLIER_LINE).length,
				named: namedLines(run),
				reportRecord: run.log.filter(line => line.includes(REPORT_RECORD)).length,
				exitCode: run.exitCode,
				losses: lossesAroundReport(run),
			}).toEqual({
				first: "true",
				earlierOnStderr: 1,
				named: 0,
				reportRecord: 1,
				exitCode: 1,
				losses: { before: [1], after: [1] },
			});
		}, 120_000);

		it(`control: with the counted line still not taken, a ${exitPath} exit counts the report's line on top of it`, async () => {
			const run = await runExitReportCase(exitPath, "full", { earlier: "pending" });
			expect({
				first: run.first,
				earlierOnStderr: run.stderr.filter(line => line === EARLIER_LINE).length,
				named: namedLines(run),
				reportRecord: run.log.filter(line => line.includes(REPORT_RECORD)).length,
				exitCode: run.exitCode,
				losses: lossesAroundReport(run),
			}).toEqual({
				first: "true",
				earlierOnStderr: 0,
				named: 0,
				reportRecord: 1,
				exitCode: 1,
				losses: { before: [1], after: [1] },
			});
		}, 120_000);
	}
});
