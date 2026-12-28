import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { cfgRecapEnabled, cfgRecapIdleSeconds } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type CompactionEvent = Extract<AgentSessionEvent, { type: "auto_compaction_start" | "auto_compaction_end" }>;
type ManualCompactionEvent = Extract<AgentSessionEvent, { type: "manual_compaction_start" | "manual_compaction_end" }>;
/** The fields of a compaction event the tests compare. */
type CompactionStep =
	| { type: "auto_compaction_start"; reason: Extract<CompactionEvent, { type: "auto_compaction_start" }>["reason"] }
	| { type: "auto_compaction_end"; aborted: boolean; committed: boolean };

const fixture = path.join(import.meta.dir, "fixtures", "idle-compaction-rpc-agent.ts");

/** Whether `promise` settles within `ms`. */
const settledWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
	Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

const summarize = (events: CompactionEvent[]): CompactionStep[] =>
	events.map(event =>
		event.type === "auto_compaction_start"
			? { type: event.type, reason: event.reason }
			: { type: event.type, aborted: event.aborted, committed: event.result !== undefined },
	);
const compacted: CompactionStep[] = [
	{ type: "auto_compaction_start", reason: "idle" },
	{ type: "auto_compaction_end", aborted: false, committed: true },
];
/** A pass that a command stopped before it ran: it wrote nothing. */
const stopped: CompactionStep[] = [
	{ type: "auto_compaction_start", reason: "idle" },
	{ type: "auto_compaction_end", aborted: true, committed: false },
];

/** The settings `SETTINGS_FILE=1` reads, nested as `config.yml` holds them (JSON is YAML). */
const fileSettings = {
	compaction: {
		idleEnabled: true,
		idleThresholdTokens: 1_000,
		idleTimeoutSeconds: 60,
		methodOrder: ["soft"],
		keepRecentTokens: 1,
		autoContinue: false,
	},
	recap: { enabled: true, idleSeconds: 1 },
	async: { enabled: false },
	retry: { enabled: false },
	todo: { enabled: false, reminders: false },
	advisor: { enabled: false },
	marketplace: { autoUpdate: "off" },
	modelRoles: { default: "mock/mock-model" },
};

// RPC mode runs idle compaction under the `compaction.idle*` settings, as interactive mode does, and runs no idle
// recap: RPC has no frame to show one in. In the fixture, idle compaction is due 2.5 s after the session settles and
// an idle recap would be due after 1 s (see test/fixtures/idle-compaction-rpc-agent.ts).
//
// A command that starts a turn, changes the session or rewrites history stops a running pass before it runs. While a
// command is in flight, startup runs or a shutdown was requested, no pass starts; when a command ends, the quiet
// stretch is armed again.
//
// The session runs in its own process, so its clock cannot be faked: where a test checks that no pass started, it
// waits past the moment the pass would be due, since nothing announces work that was never armed.
describe("RPC idle compaction", () => {
	let client: RpcClient | undefined;
	let child: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (child && child.exitCode === null) {
			child.kill("SIGKILL");
			await child.exited;
		}
		child = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start(idleCompaction: "on" | "off", env: Record<string, string> = {}) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-idle-compaction-"));
		const cwd = directory;
		client = new RpcClient({
			command: [process.execPath, fixture],
			cwd,
			env: { PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1", IDLE_COMPACTION: idleCompaction, ...env },
		});
		const compactions: CompactionEvent[] = [];
		const manualCompactions: ManualCompactionEvent[] = [];
		client.onSessionEvent(event => {
			if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") compactions.push(event);
			if (event.type === "manual_compaction_start" || event.type === "manual_compaction_end") {
				manualCompactions.push(event);
			}
		});
		const file = (name: string) => Bun.file(path.join(cwd, name));
		/** Resolves once `condition` holds, or once the test has ended (`afterEach` clears `directory`). */
		const until = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
			while (directory === cwd && !(await condition())) await Bun.sleep(10);
		};
		const requests = async (): Promise<string[]> =>
			(await file("requests.jsonl").exists())
				? (await file("requests.jsonl").text()).trim().split("\n").filter(Boolean)
				: [];
		await client.start();
		return {
			client,
			cwd,
			compactions,
			manualCompactions,
			file,
			until,
			requests,
			/** Resolves once the fixture has written `marker` (see the fixture's controls). */
			reached: (marker: string) => until(() => file(marker).exists()),
			release: (marker: string) => Bun.write(path.join(cwd, marker), ""),
			/** Resolves once `count` compaction events have arrived. */
			events: (count: number) => until(() => compactions.length >= count),
			/** Recap requests the mock received, and recaps the session recorded. */
			recapTraces: async () => ({
				requests: (await requests()).filter(request => request.includes("<recap>")).length,
				recorded: (await file("recaps").exists()) ? (await file("recaps").text()).trim() : "",
			}),
		};
	}

	test("compacts a settled session over the threshold once the delay passes, and sends no recap", async () => {
		const run = await start("on");
		await run.client.promptAndWait("Read the parser.");
		await run.events(2);
		// The recap would have been due 1 s after the session settled, before the pass started.
		expect(summarize(run.compactions)).toEqual(compacted);
		expect(await run.recapTraces()).toEqual({ requests: 0, recorded: "" });
		const sent = await run.requests();
		expect(sent[0]).toContain("Read the parser.");
	}, 30_000);

	test("with compaction.idleEnabled off, runs no pass and sends no recap", async () => {
		const run = await start("off");
		await run.client.promptAndWait("Read the parser.");
		// Nothing announces work that was never armed, and the session runs in its own process, so its clock cannot be
		// faked: wait twice the delay after which the session above compacts.
		await Bun.sleep(5_000);

		expect(run.compactions).toEqual([]);
		expect(await run.requests()).toHaveLength(1);
		expect(await run.recapTraces()).toEqual({ requests: 0, recorded: "" });
	}, 30_000);

	test("a prompt during a pass stops it, then runs; no summary from the pass is written", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("summary-held");

		expect(await settledWithin(run.client.promptAndWait("Fix the parser."), 10_000)).toBe(true);
		expect(await run.file("summary-aborted").exists()).toBe(true);
		expect(summarize(run.compactions.slice(0, 2))).toEqual(stopped);
		expect((await run.requests()).some(request => request.includes("Fix the parser."))).toBe(true);
		const messages = await run.client.getMessages();
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
	}, 30_000);

	test("new_session during a pass stops it first", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("summary-held");

		const opened = run.client.newSession();
		opened.catch(() => {});
		expect(await settledWithin(opened, 10_000)).toBe(true);
		expect(await opened).toEqual({ cancelled: false });
		expect(await run.file("summary-aborted").exists()).toBe(true);
		expect(summarize(run.compactions)).toEqual(stopped);
		expect(await run.client.getMessages()).toEqual([]);
	}, 30_000);

	test("switch_session during a pass stops it first", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1", SESSION_FILE: "1" });
		// Another session on disk to switch to.
		const other = SessionManager.create(run.cwd, run.cwd);
		other.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Destination request" }],
			timestamp: Date.now(),
		});
		await other.ensureOnDisk();
		await other.flush();
		const target = other.getSessionFile()!;
		await other.close();
		await run.client.promptAndWait("Read the parser.");
		await run.reached("summary-held");

		const switched = run.client.switchSession(target);
		switched.catch(() => {});
		expect(await settledWithin(switched, 10_000)).toBe(true);
		expect(await switched).toEqual({ cancelled: false });
		expect(await run.file("summary-aborted").exists()).toBe(true);
		expect(summarize(run.compactions)).toEqual(stopped);
		// The fixture's mock model records every call, so `get_state` cannot serialize it once a turn ran: read the
		// switched-to history instead.
		const messages = await run.client.getMessages();
		expect(JSON.stringify(messages)).toContain("Destination request");
		expect(JSON.stringify(messages)).not.toContain("Read the parser.");
	}, 30_000);

	test("compact during a pass stops the pass first, then compacts", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("summary-held");

		const compaction = run.client.compact();
		compaction.catch(() => {});
		expect(await settledWithin(run.reached("summary-aborted"), 10_000)).toBe(true);
		// The manual compaction waits in the same handler: let it through.
		await run.release("summary-release");
		expect(await settledWithin(compaction, 10_000)).toBe(true);
		expect((await compaction).summary).toBeString();
		expect(summarize(run.compactions)).toEqual(stopped);
	}, 30_000);

	test("a follow-up during a threshold compaction leaves it to finish, then runs", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1", THRESHOLD_TOKENS: "4000" });
		const first = run.client.prompt("Read the parser.");
		first.catch(() => {});
		await run.reached("summary-held");
		expect(summarize(run.compactions)).toEqual([{ type: "auto_compaction_start", reason: "threshold" }]);

		// The compaction belongs to the run, so the session is still busy: a `prompt` would be refused, a follow-up queues.
		await run.client.followUp("Fix the parser.");
		// Nothing announces that the frame went past the point where an idle pass is stopped: wait well past it.
		await Bun.sleep(1_500);
		expect(await run.file("summary-aborted").exists()).toBe(false);

		await run.release("summary-release");
		const fixRequested = run.until(async () =>
			(await run.requests()).some(request => request.includes("Fix the parser.")),
		);
		expect(await settledWithin(fixRequested, 10_000)).toBe(true);
		expect(await run.file("summary-aborted").exists()).toBe(false);
		expect(summarize(run.compactions.slice(0, 2))).toEqual([
			{ type: "auto_compaction_start", reason: "threshold" },
			{ type: "auto_compaction_end", aborted: false, committed: true },
		]);
	}, 30_000);

	// The fixture's `FIRST_METHOD_FAILS=1` fails the first method (`soft`), so the pass ends that method with an
	// `auto_compaction_end` that says it goes on, awaits that event's extension handlers, and then starts `handoff`.
	test("after a failed method the pass goes on to the next one, which commits; the session reports compacting in between", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");
		// Between the two methods the failed one's abort controller is still installed.
		expect(await run.file("fallback-state").text()).toBe("isCompacting=true");

		await run.release("fallback-release");
		expect(await settledWithin(run.events(4), 10_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual([
			{ type: "auto_compaction_start", reason: "idle" },
			{ type: "auto_compaction_end", aborted: false, committed: false },
			...compacted,
		]);
		// The same probe once the pass has ended.
		await run.client.promptAndWait("/compacting-state");
		expect(await run.file("compacting-state").text()).toBe("isCompacting=false");
	}, 30_000);

	test("a prompt while a failed method hands over stops the pass: no later method starts and no summary is written", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");

		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
		// Nothing announces that the frame went past the point where an idle pass is stopped: wait well past it.
		await Bun.sleep(1_500);
		await run.release("fallback-release");
		expect(await settledWithin(prompted, 10_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual([
			{ type: "auto_compaction_start", reason: "idle" },
			{ type: "auto_compaction_end", aborted: false, committed: false },
		]);
		expect((await run.requests()).some(request => request.includes("Fix the parser."))).toBe(true);
		const messages = await run.client.getMessages();
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		// The stop holds for the stopped pass only: the quiet stretch after the prompt's run starts a new pass.
		expect(await settledWithin(run.events(3), 10_000)).toBe(true);
		expect(summarize(run.compactions)[2]).toEqual({ type: "auto_compaction_start", reason: "idle" });
	}, 30_000);

	test("a prompt while an extension's compaction runs beside an unwinding idle pass leaves that compaction to commit", async () => {
		const run = await start("on", { MANUAL_DURING_IDLE: "1" });
		await run.client.promptAndWait("Read the parser.");
		// The idle pass's handler has called `ctx.compact()`: the manual compaction aborted the idle pass, which
		// unwinds only once the test releases it.
		await run.reached("idle-held");
		await run.until(() => run.manualCompactions.some(event => event.type === "manual_compaction_start"));

		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
		// Nothing announces that the frame went past the point where an idle pass is stopped: wait well past it.
		await Bun.sleep(1_500);
		await run.release("idle-release");
		await run.release("manual-release");
		expect(await settledWithin(prompted, 10_000)).toBe(true);
		const settled = run.until(
			async () => (await run.file("manual-committed").exists()) || (await run.file("manual-failed").exists()),
		);
		expect(await settledWithin(settled, 10_000)).toBe(true);

		expect(await run.file("manual-aborted").exists()).toBe(false);
		expect(await run.file("manual-failed").exists()).toBe(false);
		expect(await run.file("manual-committed").exists()).toBe(true);
		expect(
			run.manualCompactions.map(event =>
				event.type === "manual_compaction_end"
					? { type: event.type, aborted: event.aborted, committed: event.result !== undefined }
					: { type: event.type },
			),
		).toEqual([
			{ type: "manual_compaction_start" },
			{ type: "manual_compaction_end", aborted: false, committed: true },
		]);
		expect(summarize(run.compactions)).toEqual(stopped);
		expect((await run.requests()).some(request => request.includes("Fix the parser."))).toBe(true);
	}, 30_000);

	test("an abort after a prompt that stopped the idle pass reaches an extension's compaction that still runs", async () => {
		const run = await start("on", { MANUAL_DURING_IDLE: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("idle-held");
		await run.until(() => run.manualCompactions.some(event => event.type === "manual_compaction_start"));

		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
		// Nothing announces that the frame went past the point where an idle pass is stopped: wait well past it.
		await Bun.sleep(1_500);
		// The idle pass ends; the extension's compaction goes on and waits for `manual-release`, which never comes.
		await run.release("idle-release");
		await run.events(2);
		await run.reached("manual-held");

		// The prompt must not hold the serial queue for a compaction the stop leaves alone: the abort runs and
		// signals it.
		const aborted = run.client.abort();
		aborted.catch(() => {});
		expect(await settledWithin(aborted, 5_000)).toBe(true);
		expect(
			await settledWithin(
				run.until(() => run.file("manual-aborted").exists()),
				5_000,
			),
		).toBe(true);
		expect(await settledWithin(prompted, 10_000)).toBe(true);
		const settled = run.until(
			async () => (await run.file("manual-committed").exists()) || (await run.file("manual-failed").exists()),
		);
		expect(await settledWithin(settled, 10_000)).toBe(true);
		expect(await run.file("manual-committed").exists()).toBe(false);
		expect(run.manualCompactions.map(event => event.type)).toEqual([
			"manual_compaction_start",
			"manual_compaction_end",
		]);
		expect(run.manualCompactions[1]).toMatchObject({ type: "manual_compaction_end", aborted: true });
		expect(summarize(run.compactions)).toEqual(stopped);
	}, 30_000);

	test("a new_session while a stopped idle pass still unwinds runs only once that pass has ended", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		// The failed method's `auto_compaction_end` handler holds the pass between its methods.
		await run.reached("fallback-held");

		// Unlike a prompt, whose admission waits for idle cleanup, a session change has only the frame's wait.
		const started = run.client.newSession();
		started.catch(() => {});
		expect(await settledWithin(started, 1_500)).toBe(false);
		await run.release("fallback-release");
		expect(await settledWithin(started, 10_000)).toBe(true);
		expect(await started).toEqual({ cancelled: false });
		expect(summarize(run.compactions)).toEqual([
			{ type: "auto_compaction_start", reason: "idle" },
			{ type: "auto_compaction_end", aborted: false, committed: false },
		]);
		expect(await run.client.getMessages()).toEqual([]);
	}, 30_000);
	test("a prompt that starts no turn holds the pass off while it runs, and arms the stretch again when it ends", async () => {
		const run = await start("on");
		await run.client.promptAndWait("Read the parser.");
		const gated = run.client.prompt("gate: Check the parser.");
		gated.catch(() => {});
		await run.reached("gate-held");
		// Past the 2.5 s the pass is due after the turn settled.
		await Bun.sleep(4_000);
		expect(run.compactions).toEqual([]);

		await run.release("gate-release");
		await gated;
		expect(await settledWithin(run.events(2), 8_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual(compacted);
		const sent = await run.requests();
		// The gated prompt never reached the model: only the first turn and the pass's summary requests (two: the turn
		// is split) did.
		expect(sent.filter(request => request.includes("Check the parser."))).toEqual([]);
		expect(await run.recapTraces()).toEqual({ requests: 0, recorded: "" });
	}, 30_000);

	test("starts no pass while startup runs, and arms the stretch once startup ends", async () => {
		const run = await start("on", { STARTUP_TURN: "1" });
		await run.reached("startup-held");
		// The startup turn has settled: past the 2.5 s the pass is due after it.
		await Bun.sleep(4_000);
		expect(run.compactions).toEqual([]);

		await run.release("startup-release");
		expect(await settledWithin(run.events(2), 8_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual(compacted);
	}, 30_000);

	test("starts no pass once a shutdown was requested", async () => {
		const run = await start("on");
		await run.client.promptAndWait("Read the parser.");
		await run.client.promptAndWait("/arm-shutdown");
		await run.reached("shutdown-armed");
		await run.release("shutdown-go");
		await run.reached("shutdown-requested");
		// Past the 2.5 s the pass is due after the command ended.
		await Bun.sleep(5_000);

		expect(run.compactions).toEqual([]);
	}, 30_000);

	test("stdin EOF during a pass ends it and exits 0", async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-idle-compaction-"));
		const cwd = directory;
		const proc = Bun.spawn([process.execPath, fixture], {
			cwd,
			env: { ...Bun.env, PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1", IDLE_COMPACTION: "on", HOLD_SUMMARY: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		child = proc;
		const frames: Record<string, unknown>[] = [];
		void (async () => {
			const decoder = new TextDecoder();
			let pending = "";
			for await (const chunk of proc.stdout) {
				pending += decoder.decode(chunk, { stream: true });
				for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
					const line = pending.slice(0, end);
					pending = pending.slice(end + 1);
					try {
						frames.push(JSON.parse(line));
					} catch {}
				}
			}
		})();
		const until = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
			while (directory === cwd && !(await condition())) await Bun.sleep(10);
		};
		await until(() => frames.some(frame => frame.type === "ready"));
		proc.stdin.write(`${JSON.stringify({ type: "prompt", id: "source", message: "Read the parser." })}\n`);
		proc.stdin.flush();
		await until(() => frames.some(frame => frame.type === "prompt_result" && frame.id === "source"));
		await until(() => Bun.file(path.join(cwd, "summary-held")).exists());

		proc.stdin.end();
		const exit = await Promise.race([proc.exited, Bun.sleep(10_000).then(() => "still running")]);
		expect(exit).toBe(0);
		expect(await Bun.file(path.join(cwd, "summary-aborted")).exists()).toBe(true);
		expect(frames.some(frame => frame.type === "auto_compaction_end" && frame.result !== undefined)).toBe(false);
	}, 30_000);

	test("keeps the recap off at runtime only: nothing is written to config.yml and the next session reads it on", async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-idle-compaction-"));
		const cwd = directory;
		const configPath = path.join(cwd, "config.yml");
		await Bun.write(configPath, `${JSON.stringify(fileSettings, null, 2)}\n`);
		client = new RpcClient({
			command: [process.execPath, fixture],
			cwd,
			env: { PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1", SETTINGS_FILE: "1" },
		});
		const compactions: CompactionEvent[] = [];
		client.onSessionEvent(event => {
			if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") compactions.push(event);
		});
		await client.start();
		await client.promptAndWait("Read the parser.");
		while (compactions.length < 2) await Bun.sleep(10);
		expect(summarize(compactions)).toEqual(compacted);
		// A write to the persisted layer, as any settings change makes: config.yml is saved again.
		await client.promptAndWait("/persist-recap-seconds");
		// The save runs in the background: read the file until it holds the write.
		for (let reads = 0; reads < 500; reads++) {
			if (cfgRecapIdleSeconds.get(await Settings.loadReadOnly({ cwd, agentDir: cwd })) === 2) break;
			await Bun.sleep(10);
		}
		await client.stop();
		client = undefined;

		expect(await Bun.file(path.join(cwd, "recaps")).exists()).toBe(false);
		const next = await Settings.loadReadOnly({ cwd, agentDir: cwd });
		expect(cfgRecapIdleSeconds.get(next)).toBe(2);
		expect(cfgRecapEnabled.get(next)).toBe(true);
		expect(await Bun.file(configPath).text()).not.toContain("false\n    idleSeconds");
	}, 40_000);
});
