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
 */
import { expect, it } from "bun:test";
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
