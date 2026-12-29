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
		/** Each `prompt_result`'s status, by prompt id. */
		const promptResults = new Map<string, string>();
		client.onPromptResult(result => {
			if (result.id) promptResults.set(result.id, result.status);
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
		/** One line per `stopIdleCompaction()` call: `pass` or `none` (see the fixture). */
		const stops = async (): Promise<string[]> =>
			(await file("idle-stops").exists())
				? (await file("idle-stops").text()).trim().split("\n").filter(Boolean)
				: [];
		await client.start();
		return {
			client,
			cwd,
			compactions,
			manualCompactions,
			promptResults,
			file,
			until,
			requests,
			stops,
			/**
			 * Resolves with what the next frame's stop found, once a frame has called `stopIdleCompaction()` past the
			 * `count` calls made before it: the frame has reached the point where it stops an idle pass.
			 */
			stopAfter: async (count: number): Promise<string | undefined> => {
				await until(async () => (await stops()).length > count);
				return (await stops())[count];
			},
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
			/**
			 * Resolves once the failed method's `auto_compaction_end` handler has returned and the session no longer
			 * reports compacting (`compaction-over`, see the fixture): the pass has ended, or a later method of it has
			 * ended too. No frame is sent, so nothing but the abort or the compaction under test stops the pass.
			 */
			passOrNextMethodEnded: () => until(() => file("compaction-over").exists()),
		};
	}

	/**
	 * Start the fixture without an `RpcClient`, for tests that control how frames reach stdin (several in one write)
	 * or watch the process exit. `send` writes the commands in one write, so the agent reads them from one chunk.
	 */
	async function spawnAgent(env: Record<string, string>) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-idle-compaction-"));
		const cwd = directory;
		const proc = Bun.spawn([process.execPath, fixture], {
			cwd,
			env: { ...Bun.env, PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1", ...env },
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
		const send = (...commands: object[]) => {
			proc.stdin.write(commands.map(command => `${JSON.stringify(command)}\n`).join(""));
			proc.stdin.flush();
		};
		await until(() => frames.some(frame => frame.type === "ready"));
		return {
			proc,
			cwd,
			frames,
			until,
			send,
			file: (name: string) => Bun.file(path.join(cwd, name)),
			release: (marker: string) => Bun.write(path.join(cwd, marker), ""),
			response: (id: string) => frames.find(frame => frame.type === "response" && frame.id === id),
			answered: () => frames.filter(frame => frame.type === "response").map(frame => frame.id),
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
		// The handler's marker can reach the disk before the start event reaches this client.
		await run.events(1);
		expect(summarize(run.compactions)).toEqual([{ type: "auto_compaction_start", reason: "threshold" }]);

		// The compaction belongs to the run, so the session is still busy: a `prompt` would be refused, a follow-up queues.
		const stopsBefore = (await run.stops()).length;
		await run.client.followUp("Fix the parser.");
		// The follow-up went through the point where a frame stops an idle pass, and found none to stop.
		expect(await run.stopAfter(stopsBefore)).toBe("none");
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

	test("a prompt while a failed method hands over stops the pass without waiting for that method's handler: no later method starts and no summary is written", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");

		// The failed method's `auto_compaction_end` handler does not return until the test releases it, which it never
		// does: the stopped pass stops waiting for it.
		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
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

	test("a prompt while an extension's compaction, started from the idle pass, still runs leaves that compaction to commit", async () => {
		const run = await start("on", { MANUAL_DURING_IDLE: "1" });
		await run.client.promptAndWait("Read the parser.");
		// The idle pass's handler has called `ctx.compact()`: the manual compaction aborted the idle pass, which no
		// longer waits for that handler.
		await run.reached("idle-held");
		await run.until(() => run.manualCompactions.some(event => event.type === "manual_compaction_start"));

		const stopsBefore = (await run.stops()).length;
		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
		// The manual compaction ended the idle pass as it started, so the prompt finds no pass to stop: a stop cannot
		// reach the manual compaction, and the prompt waits for it as for any running compaction.
		expect(await run.stopAfter(stopsBefore)).toBe("none");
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

		const stopsBefore = (await run.stops()).length;
		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
		expect(await run.stopAfter(stopsBefore)).toBe("none");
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

	test("a new_session that stops an idle pass runs only once the stopped pass has ended", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1", HOLD_STOPPED_PASS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("summary-held");

		// Unlike a prompt, whose admission also waits for idle cleanup, a session change has only the frame's wait. The
		// fixture holds the promise the stop returns once the pass has ended, as a pass that is slow to end would hold it.
		const started = run.client.newSession();
		started.catch(() => {});
		expect(await settledWithin(run.reached("stopped-pass-held"), 10_000)).toBe(true);
		// The frame is at its wait now. Only a version that does not wait answers in this second.
		expect(await settledWithin(started, 1_000)).toBe(false);
		await run.release("stopped-pass-release");
		expect(await settledWithin(started, 10_000)).toBe(true);
		expect(await started).toEqual({ cancelled: false });
		expect(summarize(run.compactions)).toEqual(stopped);
		expect(await run.client.getMessages()).toEqual([]);
	}, 30_000);

	// A stopped idle pass stops waiting for the extension handlers it runs, whatever they wait for. The first handler
	// call of each hook below does not return until the test releases it, which it never does (`HOLD_HOOK`).
	test.each([
		["session_before_compact", stopped],
		["session.compacting", stopped],
		["auto_compaction_start", stopped],
		["session_compact", compacted],
	] as const)(
		"a prompt during an idle pass's %s handler stops the pass without waiting for the handler",
		async (hook, steps) => {
			const run = await start("on", { HOLD_HOOK: hook });
			await run.client.promptAndWait("Read the parser.");
			await run.reached("hook-held");

			expect(await settledWithin(run.client.promptAndWait("Fix the parser."), 10_000)).toBe(true);
			expect(await run.file("hook-returned").exists()).toBe(false);
			expect(summarize(run.compactions.slice(0, 2))).toEqual([...steps]);
			expect((await run.requests()).some(request => request.includes("Fix the parser."))).toBe(true);
		},
		30_000,
	);

	// The handler of a stopped idle pass's own event that still runs holds neither the frame that stopped the pass nor
	// any extension's later event, such as that frame's `session_before_switch`: not in the extension that holds the
	// handler, and not in a later extension that handles the event too (`SWITCH_OBSERVER`). The first handler call of each
	// hook below does not return until the test releases it, which it never does (`HOLD_HOOK`); an extension handler's
	// limit is 30 s. With both compaction events held, the stop comes during `auto_compaction_start` and the pass sends
	// its `auto_compaction_end` after it.
	test.each([
		["auto_compaction_start", "same"],
		["auto_compaction_start", "other"],
		["auto_compaction_end", "same"],
		["auto_compaction_end", "other"],
		["session_compact", "same"],
		["session_compact", "other"],
		["auto_compaction_start,auto_compaction_end", "same"],
	] as const)(
		"a new_session during an idle pass's %s handler runs its session_before_switch (%s extension) without waiting for that handler",
		async (hook, where) => {
			const run = await start("on", { HOLD_HOOK: hook, SWITCH_OBSERVER: where });
			await run.client.promptAndWait("Read the parser.");
			await run.reached("hook-held");
			const stopsBefore = (await run.stops()).length;
			const switched = run.client.newSession();
			switched.catch(() => {});
			expect(await run.stopAfter(stopsBefore)).toBe("pass");
			// Only a version that holds the switch hook behind the stopped pass's handler waits here, up to that limit.
			expect(await settledWithin(switched, 10_000)).toBe(true);
			expect(await switched).toEqual({ cancelled: false });
			expect(await run.file("switch-entered").exists()).toBe(true);
			expect(await run.file("hook-returned").exists()).toBe(false);
		},
		30_000,
	);

	// Review round 3's case: the idle pass's `session_before_compact` handler awaits `ctx.compact()`, and the manual
	// compaction's own handler waits for its signal. A prompt is read, then an abort.
	test("an abort after a prompt reaches a compaction that an idle pass's handler awaits, without waiting out the handler timeout", async () => {
		const run = await start("on", { MANUAL_DURING_IDLE: "1", IDLE_AWAITS_MANUAL: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("manual-held");

		const prompted = run.client.prompt("Fix the parser.");
		prompted.catch(() => {});
		const aborted = run.client.abort();
		aborted.catch(() => {});
		expect(await settledWithin(aborted, 5_000)).toBe(true);
		expect(await run.file("manual-aborted").exists()).toBe(true);
		expect(await settledWithin(prompted, 10_000)).toBe(true);
		const promptId = await prompted;
		expect(
			await settledWithin(
				run.until(() => run.promptResults.has(promptId)),
				10_000,
			),
		).toBe(true);
		expect(run.promptResults.get(promptId)).toBe("aborted");
		const settled = run.until(
			async () => (await run.file("manual-committed").exists()) || (await run.file("manual-failed").exists()),
		);
		expect(await settledWithin(settled, 10_000)).toBe(true);
		expect(await run.file("manual-committed").exists()).toBe(false);
		expect(run.manualCompactions.at(-1)).toMatchObject({ type: "manual_compaction_end", aborted: true });
		expect(summarize(run.compactions)).toEqual(stopped);
		expect((await run.requests()).some(request => request.includes("Fix the parser."))).toBe(false);
	}, 30_000);

	test("an abort reaches a manual compaction that holds the serial queue, and the command queued behind it then runs", async () => {
		const run = await start("off", { HOLD_SUMMARY: "1" });
		await run.client.promptAndWait("Read the parser.");
		const answered: string[] = [];
		const compaction = run.client.compact();
		void compaction.then(
			() => answered.push("compact"),
			() => answered.push("compact"),
		);
		await run.reached("summary-held");
		const messages = run.client.getMessages();
		void messages.then(
			() => answered.push("get_messages"),
			() => answered.push("get_messages"),
		);

		const aborted = run.client.abort();
		aborted.catch(() => {});
		expect(await settledWithin(aborted, 5_000)).toBe(true);
		expect(await run.file("summary-aborted").exists()).toBe(true);
		expect(await settledWithin(messages, 5_000)).toBe(true);
		expect(answered).toEqual(["compact", "get_messages"]);
		expect(run.manualCompactions.at(-1)).toMatchObject({ type: "manual_compaction_end", aborted: true });
		expect((await messages).map(message => message.role)).toEqual(["user", "assistant"]);
	}, 30_000);

	test("a prompt, then an abort, while a manual compaction holds the serial queue: the abort ends the compaction and the prompt never runs", async () => {
		const run = await start("off", { HOLD_SUMMARY: "1" });
		await run.client.promptAndWait("Read the parser.");
		const compaction = run.client.compact();
		compaction.catch(() => {});
		await run.reached("summary-held");

		const prompted = run.client.prompt("Fix the parser.");
		prompted.catch(() => {});
		const aborted = run.client.abort();
		aborted.catch(() => {});
		expect(await settledWithin(aborted, 5_000)).toBe(true);
		expect(await settledWithin(prompted, 10_000)).toBe(true);
		const promptId = await prompted;
		expect(
			await settledWithin(
				run.until(() => run.promptResults.has(promptId)),
				10_000,
			),
		).toBe(true);
		expect(run.promptResults.get(promptId)).toBe("aborted");
		expect(run.manualCompactions.at(-1)).toMatchObject({ type: "manual_compaction_end", aborted: true });
		expect((await run.requests()).some(request => request.includes("Fix the parser."))).toBe(false);
		expect((await run.client.getMessages()).map(message => message.role)).toEqual(["user", "assistant"]);
	}, 30_000);

	// What does not change: a compaction other than an idle pass still waits for its handlers after an abort, and a
	// command read after the abort is answered only once the abort has ended.
	test("an abort still waits for a manual compaction's handler, and a command read after the abort waits for the abort", async () => {
		const run = await start("off", { HOLD_HOOK: "session_before_compact" });
		await run.client.promptAndWait("Read the parser.");
		await run.client.promptAndWait("/start-compact");
		await run.reached("hook-held");

		const answered: string[] = [];
		const aborted = run.client.abort();
		void aborted.then(
			() => answered.push("abort"),
			() => answered.push("abort"),
		);
		// The abort has run: it aborted the manual compaction's signal, which the handler ignores.
		await run.reached("hook-signal-aborted");
		const messages = run.client.getMessages();
		void messages.then(
			() => answered.push("get_messages"),
			() => answered.push("get_messages"),
		);
		// Only a version that does not wait for the handler, or answers a command ahead of the abort before it, answers
		// either frame in this second.
		expect(await settledWithin(Promise.race([aborted, messages]), 1_000)).toBe(false);
		await run.release("hook-release");
		expect(await settledWithin(aborted, 10_000)).toBe(true);
		expect(await settledWithin(messages, 10_000)).toBe(true);
		expect(answered).toEqual(["abort", "get_messages"]);
		expect(run.manualCompactions.at(-1)).toMatchObject({ type: "manual_compaction_end", aborted: true });
		expect(run.compactions).toEqual([]);
	}, 30_000);

	// What does not change for other compactions either: a threshold compaction that an abort reaches still waits for
	// the handler it is running. The first handler call of each hook below does not return until the test releases it.
	test.each([
		["session_before_compact", { type: "auto_compaction_end", aborted: true, committed: false }],
		["auto_compaction_start", { type: "auto_compaction_end", aborted: true, committed: false }],
		["session_compact", { type: "auto_compaction_end", aborted: false, committed: true }],
	] as const)(
		"an abort during a threshold compaction's %s handler: the compaction still waits for that handler",
		async (hook, end) => {
			// A `session_before_compact` handler keeps the threshold compaction a blocking one (see the fixture).
			const run = await start("off", { HOLD_HOOK: hook, THRESHOLD_TOKENS: "4000", BEFORE_COMPACT_OBSERVER: "1" });
			const first = run.client.prompt("Read the parser.");
			first.catch(() => {});
			await run.reached("hook-held");
			await run.events(1);
			expect(summarize(run.compactions)).toEqual([{ type: "auto_compaction_start", reason: "threshold" }]);

			const aborted = run.client.abort();
			aborted.catch(() => {});
			// The abort has reached the compaction: `session.abort()` aborts every compaction's signal before it awaits.
			await run.reached("aborts");
			// Only a version that stops waiting for a threshold compaction's handler ends that compaction in this second.
			expect(await settledWithin(run.events(2), 1_000)).toBe(false);
			await run.release("hook-release");
			expect(await settledWithin(run.events(2), 10_000)).toBe(true);
			expect(summarize(run.compactions)[1]).toEqual(end);
			expect(await settledWithin(aborted, 10_000)).toBe(true);
		},
		30_000,
	);

	// The `abort` acts as it is read on the work running then, and answers at its place in the queue. A command read
	// before it that has not started yet when it is read is not reached by it: the serial `abort` waits for it.
	test("a compact read in one chunk ahead of an abort is not reached by the abort: it runs and commits", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_SUMMARY: "1" });
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.frames.some(frame => frame.type === "prompt_result" && frame.id === "source"));

		agent.send({ type: "compact", id: "c" }, { type: "abort", id: "a" });
		await agent.until(() => agent.file("summary-held").exists());
		await agent.release("summary-release");
		expect(
			await settledWithin(
				agent.until(() => agent.response("c") !== undefined && agent.response("a") !== undefined),
				10_000,
			),
		).toBe(true);
		expect(agent.answered()).toEqual(["source", "c", "a"]);
		expect(agent.response("a")).toMatchObject({ success: true, command: "abort" });
		expect(agent.response("c")).toMatchObject({ success: true, command: "compact" });
		expect(await agent.file("summary-aborted").exists()).toBe(false);
		const end = agent.frames.find(frame => frame.type === "manual_compaction_end");
		expect(end).toMatchObject({ aborted: false });
		expect(end?.result).toBeDefined();
	}, 30_000);

	// The abort stops the compaction running when it is read; a compaction queued behind that one has not started, so
	// the abort does not reach it as it is read, and at its place in the queue it waits for it.
	test("a compact queued behind a running one when an abort is read is not reached by the abort: it runs and commits", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_SUMMARY: "1" });
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.frames.some(frame => frame.type === "prompt_result" && frame.id === "source"));
		const starts = () => agent.frames.filter(frame => frame.type === "manual_compaction_start").length;

		agent.send({ type: "compact", id: "first" });
		await agent.until(() => agent.file("summary-held").exists());
		agent.send({ type: "compact", id: "second" }, { type: "abort", id: "abort" });
		await agent.until(() => agent.file("summary-aborted").exists());
		// The second compaction starts once the first has answered; it waits in its handler for `summary-release`.
		expect(
			await settledWithin(
				agent.until(() => starts() === 2),
				10_000,
			),
		).toBe(true);
		expect(agent.answered()).toEqual(["source", "first"]);

		await agent.release("summary-release");
		expect(
			await settledWithin(
				agent.until(() => agent.response("abort") !== undefined),
				10_000,
			),
		).toBe(true);
		expect(agent.answered()).toEqual(["source", "first", "second", "abort"]);
		expect(agent.response("second")).toMatchObject({ success: true, command: "compact" });
		expect(agent.response("abort")).toMatchObject({ success: true, command: "abort" });
		const ends = agent.frames.filter(frame => frame.type === "manual_compaction_end");
		expect(ends.map(end => ({ aborted: end.aborted, committed: end.result !== undefined }))).toEqual([
			{ aborted: true, committed: false },
			{ aborted: false, committed: true },
		]);
	}, 30_000);

	// An extension asks for a shutdown while it holds a session change; an abort then arrives. The abort acts at once
	// on the running work, but it is no command that ends: the process exits only once the session change answers.
	test("an abort while a session change holds a requested shutdown does not end the process before the change answers", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", SHUTDOWN_DURING_SWITCH: "1" });
		agent.send({ type: "new_session", id: "switch" });
		await agent.until(() => agent.file("switch-held").exists());
		agent.send({ type: "abort", id: "abort" });
		// The abort was acted on as it was read: `session.abort()` ran.
		await agent.until(() => agent.file("aborts").exists());
		// Only a version that exits, or answers the abort ahead of the session change read before it, does so here.
		const exited = await settledWithin(agent.proc.exited, 3_000);
		expect({ exited, answered: agent.answered() }).toEqual({ exited: false, answered: [] });

		await agent.release("switch-release");
		expect(
			await settledWithin(
				agent.until(() => agent.response("switch") !== undefined),
				10_000,
			),
		).toBe(true);
		expect(agent.response("switch")).toMatchObject({ success: true, command: "new_session" });
		expect(await Promise.race([agent.proc.exited, Bun.sleep(10_000).then(() => "still running")])).toBe(0);
	}, 30_000);

	// The abort's `session.abort()` made as it was read can still be cleaning up when the abort comes to its place in
	// the queue; the abort answers only once that has ended, so the command read after it never runs beside it.
	test("an abort answers only once the abort it made as it was read has ended, and a command read after it waits too", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_ABORT_CALL: "1" });
		agent.send({ type: "abort", id: "abort" }, { type: "get_state", id: "state" });
		await agent.until(() => agent.file("abort-1-held").exists());
		// Only a version that answers before the abort made as it was read has ended answers in this second.
		expect(
			await settledWithin(
				agent.until(() => agent.answered().length > 0),
				1_000,
			),
		).toBe(false);
		await agent.release("abort-1-release");
		expect(
			await settledWithin(
				agent.until(() => agent.response("state") !== undefined),
				10_000,
			),
		).toBe(true);
		expect(agent.answered()).toEqual(["abort", "state"]);
		expect((await agent.file("aborts").text()).trim().split("\n")).toEqual(["abort", "abort"]);
	}, 30_000);

	// Each `abort` waits only for the `session.abort()` it made as it was read, not for one a later `abort` made.
	test("an abort answers once the abort it made as it was read has ended, without waiting for one a later abort made", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_ABORT_CALL: "2" });
		// Calls of `session.abort()`: the first frame's as it is read, the second frame's as it is read (held), then each
		// frame's at its place in the queue.
		agent.send({ type: "abort", id: "first" }, { type: "abort", id: "second" });
		await agent.until(() => agent.file("abort-2-held").exists());
		// Only a version that makes the first abort wait for the second's read-time abort keeps it unanswered here.
		expect(
			await settledWithin(
				agent.until(() => agent.response("first") !== undefined),
				5_000,
			),
		).toBe(true);
		// The second abort still waits for its own.
		expect(
			await settledWithin(
				agent.until(() => agent.response("second") !== undefined),
				1_000,
			),
		).toBe(false);
		await agent.release("abort-2-release");
		expect(
			await settledWithin(
				agent.until(() => agent.response("second") !== undefined),
				10_000,
			),
		).toBe(true);
		expect(agent.answered()).toEqual(["first", "second"]);
	}, 30_000);

	// The idle pass's `session_before_compact` waits on the extension runner's delivery preparation (a stored-prompt
	// apply), which no abort ends. A prompt stops the pass: the pass stops waiting for that preparation.
	test("a prompt stops a pass that waits on the extension runner's delivery preparation, without waiting for it", async () => {
		const run = await start("on", { HOLD_SUMMARY: "1", HOLD_HOOK_PREPARATION: "1" });
		try {
			await run.client.promptAndWait("Read the parser.");
			await run.reached("prep-held");
			const stopsBefore = (await run.stops()).length;
			const prompted = run.client.promptAndWait("Make the next change.");
			prompted.catch(() => {});
			expect(await run.stopAfter(stopsBefore)).toBe("pass");
			// Only a version that waits out the preparation keeps the prompt waiting here.
			expect(await settledWithin(prompted, 5_000)).toBe(true);
			expect(summarize(run.compactions)).toEqual(stopped);
			// The stopped pass's handler never ran.
			expect(await run.file("summary-held").exists()).toBe(false);
			expect((await run.requests()).some(request => request.includes("Make the next change."))).toBe(true);
		} finally {
			await run.release("prep-release");
		}
	}, 30_000);

	// The pass's own notifications wait on that preparation too, and the runner does not cut it off: every handler of
	// such an event still gets it. So the pass itself must stop waiting for the emit.
	test("a prompt stops a pass that waits on the preparation of its own auto_compaction_start, without waiting for it", async () => {
		const run = await start("on", {
			HOLD_HOOK: "auto_compaction_start",
			HOLD_HOOK_PREPARATION: "auto_compaction_start",
		});
		try {
			await run.client.promptAndWait("Read the parser.");
			await run.reached("prep-held");
			const stopsBefore = (await run.stops()).length;
			const prompted = run.client.promptAndWait("Make the next change.");
			prompted.catch(() => {});
			expect(await run.stopAfter(stopsBefore)).toBe("pass");
			// Only a version that waits out the notification's preparation keeps the prompt waiting here.
			expect(await settledWithin(prompted, 5_000)).toBe(true);
			expect((await run.requests()).some(request => request.includes("Make the next change."))).toBe(true);
		} finally {
			await run.release("prep-release");
			await run.release("hook-release");
		}
	}, 30_000);

	test("a prompt stops a pass that waits on the preparation of its own session_compact, without waiting for it", async () => {
		const run = await start("on", { HOLD_HOOK: "session_compact", HOLD_HOOK_PREPARATION: "session_compact" });
		try {
			await run.client.promptAndWait("Read the parser.");
			await run.reached("prep-held");
			const stopsBefore = (await run.stops()).length;
			const prompted = run.client.promptAndWait("Make the next change.");
			prompted.catch(() => {});
			expect(await run.stopAfter(stopsBefore)).toBe("pass");
			// Only a version that waits out the committed compaction's notification preparation keeps it waiting.
			expect(await settledWithin(prompted, 5_000)).toBe(true);
			expect((await run.requests()).some(request => request.includes("Make the next change."))).toBe(true);
		} finally {
			await run.release("prep-release");
			await run.release("hook-release");
		}
	}, 30_000);

	test("an abort while a failed method hands over ends the idle pass: no later method starts", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");

		expect(await settledWithin(run.client.abort(), 5_000)).toBe(true);
		await run.release("fallback-release");
		await run.passOrNextMethodEnded();
		expect(summarize(run.compactions)).toEqual([
			{ type: "auto_compaction_start", reason: "idle" },
			{ type: "auto_compaction_end", aborted: false, committed: false },
		]);
	}, 30_000);

	test("an extension's compaction started while a failed method hands over ends the idle pass: no later method starts beside it", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1", FALLBACK_COMPACTS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");
		const settled = run.until(
			async () => (await run.file("manual-committed").exists()) || (await run.file("manual-failed").exists()),
		);
		expect(await settledWithin(settled, 10_000)).toBe(true);

		await run.release("fallback-release");
		await run.passOrNextMethodEnded();
		expect(summarize(run.compactions)).toEqual([
			{ type: "auto_compaction_start", reason: "idle" },
			{ type: "auto_compaction_end", aborted: false, committed: false },
		]);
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
		const agent = await spawnAgent({ IDLE_COMPACTION: "on", HOLD_SUMMARY: "1" });
		const { proc, cwd, frames, until } = agent;
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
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
