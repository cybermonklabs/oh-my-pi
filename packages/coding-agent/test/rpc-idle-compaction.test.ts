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
type CompactionStep =
	| { type: "auto_compaction_start"; reason: Extract<CompactionEvent, { type: "auto_compaction_start" }>["reason"] }
	| { type: "auto_compaction_end"; aborted: boolean; committed: boolean };

const fixture = path.join(import.meta.dir, "fixtures", "idle-compaction-rpc-agent.ts");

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
const stopped: CompactionStep[] = [
	{ type: "auto_compaction_start", reason: "idle" },
	{ type: "auto_compaction_end", aborted: true, committed: false },
];

const fileSettings = {
	compaction: {
		idleEnabled: true,
		idleThresholdTokens: 1_000,
		idleTimeoutSeconds: 60,
		methodOrder: ["soft"],
		idleMethodOrder: ["soft"],
		keepRecentTokens: 1,
		autoContinue: false,
	},
	recap: { enabled: true, idleSeconds: 1 },
	retry: { enabled: false },
	todo: { enabled: false, reminders: false },
	advisor: { enabled: false },
	marketplace: { autoUpdate: "off" },
	modelRoles: { default: "mock/mock-model" },
};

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
		const promptResults = new Map<string, string>();
		client.onPromptResult(result => {
			if (result.id) promptResults.set(result.id, result.status);
		});
		const file = (name: string) => Bun.file(path.join(cwd, name));
		const until = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
			while (directory === cwd && !(await condition())) await Bun.sleep(10);
		};
		const requests = async (): Promise<string[]> =>
			(await file("requests.jsonl").exists())
				? (await file("requests.jsonl").text()).trim().split("\n").filter(Boolean)
				: [];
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
			stopAfter: async (count: number): Promise<string | undefined> => {
				await until(async () => (await stops()).length > count);
				return (await stops())[count];
			},
			reached: (marker: string) => until(() => file(marker).exists()),
			release: (marker: string) => Bun.write(path.join(cwd, marker), ""),
			events: (count: number) => until(() => compactions.length >= count),
			recapTraces: async () => ({
				requests: (await requests()).filter(request => request.includes("<recap>")).length,
				recorded: (await file("recaps").exists()) ? (await file("recaps").text()).trim() : "",
			}),
			passOrNextMethodEnded: () => until(() => file("compaction-over").exists()),
		};
	}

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
		expect(summarize(run.compactions)).toEqual(compacted);
		expect(await run.recapTraces()).toEqual({ requests: 0, recorded: "" });
		const sent = await run.requests();
		expect(sent[0]).toContain("Read the parser.");
	}, 30_000);

	test("with compaction.idleEnabled off, runs no pass and sends no recap", async () => {
		const run = await start("off");
		await run.client.promptAndWait("Read the parser.");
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

		const switched = run.client.switchSession({ sessionPath: target });
		switched.catch(() => {});
		expect(await settledWithin(switched, 10_000)).toBe(true);
		expect(await switched).toEqual({ cancelled: false });
		expect(await run.file("summary-aborted").exists()).toBe(true);
		expect(summarize(run.compactions)).toEqual(stopped);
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
		await run.events(1);
		expect(summarize(run.compactions)).toEqual([{ type: "auto_compaction_start", reason: "threshold" }]);

		const stopsBefore = (await run.stops()).length;
		await run.client.followUp("Fix the parser.");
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

	test("after a failed method the pass goes on to the next one, which commits; the session reports compacting in between", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");
		expect(await run.file("fallback-state").text()).toBe("isCompacting=true");

		await run.release("fallback-release");
		expect(await settledWithin(run.events(4), 10_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual([
			{ type: "auto_compaction_start", reason: "idle" },
			{ type: "auto_compaction_end", aborted: false, committed: false },
			...compacted,
		]);
		await run.client.promptAndWait("/compacting-state");
		expect(await run.file("compacting-state").text()).toBe("isCompacting=false");
	}, 30_000);

	test("a prompt while a failed method hands over stops the pass without waiting for that method's handler: no later method starts and no summary is written", async () => {
		const run = await start("on", { FIRST_METHOD_FAILS: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("fallback-held");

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
		expect(await settledWithin(run.events(3), 10_000)).toBe(true);
		expect(summarize(run.compactions)[2]).toEqual({ type: "auto_compaction_start", reason: "idle" });
	}, 30_000);

	test("a prompt while an extension's compaction, started from the idle pass, still runs leaves that compaction to commit", async () => {
		const run = await start("on", { MANUAL_DURING_IDLE: "1" });
		await run.client.promptAndWait("Read the parser.");
		await run.reached("idle-held");
		await run.until(() => run.manualCompactions.some(event => event.type === "manual_compaction_start"));

		const stopsBefore = (await run.stops()).length;
		const prompted = run.client.promptAndWait("Fix the parser.");
		prompted.catch(() => {});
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
		await run.release("idle-release");
		await run.events(2);
		await run.reached("manual-held");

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

		const started = run.client.newSession();
		started.catch(() => {});
		expect(await settledWithin(run.reached("stopped-pass-held"), 10_000)).toBe(true);
		expect(await settledWithin(started, 1_000)).toBe(false);
		await run.release("stopped-pass-release");
		expect(await settledWithin(started, 10_000)).toBe(true);
		expect(await started).toEqual({ cancelled: false });
		expect(summarize(run.compactions)).toEqual(stopped);
		expect(await run.client.getMessages()).toEqual([]);
	}, 30_000);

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
			expect(await settledWithin(switched, 10_000)).toBe(true);
			expect(await switched).toEqual({ cancelled: false });
			expect(await run.file("switch-entered").exists()).toBe(true);
			expect(await run.file("hook-returned").exists()).toBe(false);
		},
		30_000,
	);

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
		await run.reached("hook-signal-aborted");
		const messages = run.client.getMessages();
		void messages.then(
			() => answered.push("get_messages"),
			() => answered.push("get_messages"),
		);
		expect(await settledWithin(Promise.race([aborted, messages]), 1_000)).toBe(false);
		await run.release("hook-release");
		expect(await settledWithin(aborted, 10_000)).toBe(true);
		expect(await settledWithin(messages, 10_000)).toBe(true);
		expect(answered).toEqual(["abort", "get_messages"]);
		expect(run.manualCompactions.at(-1)).toMatchObject({ type: "manual_compaction_end", aborted: true });
		expect(run.compactions).toEqual([]);
	}, 30_000);

	test.each([
		["session_before_compact", { type: "auto_compaction_end", aborted: true, committed: false }],
		["auto_compaction_start", { type: "auto_compaction_end", aborted: true, committed: false }],
		["session_compact", { type: "auto_compaction_end", aborted: false, committed: true }],
	] as const)(
		"an abort during a threshold compaction's %s handler: the compaction still waits for that handler",
		async (hook, end) => {
			const run = await start("off", { HOLD_HOOK: hook, THRESHOLD_TOKENS: "4000", BEFORE_COMPACT_OBSERVER: "1" });
			const first = run.client.prompt("Read the parser.");
			first.catch(() => {});
			await run.reached("hook-held");
			await run.events(1);
			expect(summarize(run.compactions)).toEqual([{ type: "auto_compaction_start", reason: "threshold" }]);

			const aborted = run.client.abort();
			aborted.catch(() => {});
			await run.reached("aborts");
			expect(await settledWithin(run.events(2), 1_000)).toBe(false);
			await run.release("hook-release");
			expect(await settledWithin(run.events(2), 10_000)).toBe(true);
			expect(summarize(run.compactions)[1]).toEqual(end);
			expect(await settledWithin(aborted, 10_000)).toBe(true);
		},
		30_000,
	);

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

	test("a compact queued behind a running one when an abort is read is not reached by the abort: it runs and commits", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_SUMMARY: "1" });
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.frames.some(frame => frame.type === "prompt_result" && frame.id === "source"));
		const starts = () => agent.frames.filter(frame => frame.type === "manual_compaction_start").length;

		agent.send({ type: "compact", id: "first" });
		await agent.until(() => agent.file("summary-held").exists());
		agent.send({ type: "compact", id: "second" }, { type: "abort", id: "abort" });
		await agent.until(() => agent.file("summary-aborted").exists());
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

	test("an abort while a session change holds a requested shutdown does not end the process before the change answers", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", SHUTDOWN_DURING_SWITCH: "1" });
		agent.send({ type: "new_session", id: "switch" });
		await agent.until(() => agent.file("switch-held").exists());
		agent.send({ type: "abort", id: "abort" });
		await agent.until(() => agent.file("aborts").exists());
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

	test("an abort answers only once the abort it made as it was read has ended, and a command read after it waits too", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_ABORT_CALL: "1" });
		agent.send({ type: "abort", id: "abort" }, { type: "get_state", id: "state" });
		await agent.until(() => agent.file("abort-1-held").exists());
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

	test("an abort answers once the abort it made as it was read has ended, without waiting for one a later abort made", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "off", HOLD_ABORT_CALL: "2" });
		agent.send({ type: "abort", id: "first" }, { type: "abort", id: "second" });
		await agent.until(() => agent.file("abort-2-held").exists());
		expect(
			await settledWithin(
				agent.until(() => agent.response("first") !== undefined),
				5_000,
			),
		).toBe(true);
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
		await Bun.sleep(4_000);
		expect(run.compactions).toEqual([]);

		await run.release("gate-release");
		await gated;
		expect(await settledWithin(run.events(2), 8_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual(compacted);
		const sent = await run.requests();
		expect(sent.filter(request => request.includes("Check the parser."))).toEqual([]);
		expect(await run.recapTraces()).toEqual({ requests: 0, recorded: "" });
	}, 30_000);

	test("starts no pass while startup runs, and arms the stretch once startup ends", async () => {
		const run = await start("on", { STARTUP_TURN: "1" });
		await run.reached("startup-held");
		await Bun.sleep(4_000);
		expect(run.compactions).toEqual([]);

		await run.release("startup-release");
		expect(await settledWithin(run.events(2), 8_000)).toBe(true);
		expect(summarize(run.compactions)).toEqual(compacted);
	}, 30_000);

	test("a shutdown requested outside any command or pass ends the process before a pass starts", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "on" });
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.frames.some(frame => frame.type === "prompt_result" && frame.id === "source"));
		agent.send({ type: "prompt", id: "arm", message: "/arm-shutdown" });
		await agent.until(() => agent.file("shutdown-armed").exists());
		await agent.release("shutdown-go");
		await agent.until(() => agent.file("shutdown-requested").exists());

		expect(await Promise.race([agent.proc.exited, Bun.sleep(5_000).then(() => "still running")])).toBe(0);
		expect(agent.frames.some(frame => frame.type === "auto_compaction_start")).toBe(false);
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

	test.each([
		["no command", false],
		["a get_state answered", true],
	] as const)(
		"stdin EOF during a pass whose handler requested shutdown ends the pass and exits 0, with %s before the EOF",
		async (_name, sendsCommand) => {
			const agent = await spawnAgent({
				IDLE_COMPACTION: "on",
				HOLD_SUMMARY: "1",
				SHUTDOWN_HOOK: "auto_compaction_start",
			});
			agent.send({ type: "prompt", id: "source", message: "Read the parser." });
			await agent.until(() => agent.file("summary-held").exists());
			expect(await agent.file("shutdown-requested").exists()).toBe(true);
			if (sendsCommand) {
				agent.send({ type: "get_state", id: "state" });
				await agent.until(() => agent.response("state") !== undefined);
			}

			agent.proc.stdin.end();
			expect(await Promise.race([agent.proc.exited, Bun.sleep(5_000).then(() => "still running")])).toBe(0);
			expect(await agent.file("summary-aborted").exists()).toBe(true);
			expect(agent.frames.some(frame => frame.type === "auto_compaction_end" && frame.result !== undefined)).toBe(
				false,
			);
		},
		30_000,
	);

	test("stdin EOF while a bash command still runs starts no idle pass, and the bash still answers before the exit", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "on", SESSION_FILE: "1" });
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.frames.some(frame => frame.type === "prompt_result" && frame.id === "source"));
		agent.send({ type: "get_state", id: "state" });
		await agent.until(() => agent.response("state") !== undefined);
		const state = agent.response("state") as { data?: { sessionFile?: string } } | undefined;
		const sessionFile = state?.data?.sessionFile ?? "";
		expect(sessionFile).not.toBe("");
		const started = path.join(agent.cwd, "bash-started");
		const release = path.join(agent.cwd, "bash-release");
		agent.send({
			type: "bash",
			id: "held",
			excludeFromContext: true,
			command: `touch '${started}'; while [ ! -e '${release}' ]; do sleep 0.05; done`,
		});
		await agent.until(() => agent.file("bash-started").exists());
		expect(agent.frames.some(frame => frame.type === "auto_compaction_start")).toBe(false);
		const requestsAtEof = await agent.file("requests.jsonl").text();

		agent.proc.stdin.end();
		await settledWithin(
			agent.until(() => agent.frames.some(frame => frame.type === "auto_compaction_start")),
			12_000,
		);
		await agent.release("bash-release");
		const exit = await Promise.race([agent.proc.exited, Bun.sleep(10_000).then(() => "still running")]);
		const compactionEntries = (await Bun.file(sessionFile).text())
			.split("\n")
			.filter(line => line.includes('"type":"compaction"')).length;

		expect({
			exit,
			passStarted: agent.frames.some(frame => frame.type === "auto_compaction_start"),
			requestsAfterEof: (await agent.file("requests.jsonl").text())
				.slice(requestsAtEof.length)
				.split("\n")
				.filter(Boolean).length,
			compactionEntries,
			bash: agent.response("held")?.success,
		}).toEqual({ exit: 0, passStarted: false, requestsAfterEof: 0, compactionEntries: 0, bash: true });
	}, 45_000);

	test("a shutdown that an idle pass's handler requests ends the process once the pass ends, with no further command", async () => {
		const agent = await spawnAgent({ IDLE_COMPACTION: "on", SHUTDOWN_HOOK: "auto_compaction_end" });
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.file("shutdown-requested").exists());

		const exit = await Promise.race([agent.proc.exited, Bun.sleep(5_000).then(() => "still running")]);
		expect(exit).toBe(0);
		expect(agent.answered()).toEqual(["source"]);
	}, 30_000);

	test("a shutdown that an idle pass's handler requests waits for the answer of the command that stopped the pass", async () => {
		const agent = await spawnAgent({
			IDLE_COMPACTION: "on",
			HOLD_SUMMARY: "1",
			HOLD_STOPPED_PASS: "1",
			SHUTDOWN_HOOK: "auto_compaction_start",
		});
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.file("summary-held").exists());
		expect(await agent.file("shutdown-requested").exists()).toBe(true);

		agent.send({ type: "new_session", id: "switch" });
		await agent.until(() => agent.file("stopped-pass-held").exists());
		expect(await settledWithin(agent.proc.exited, 1_000)).toBe(false);
		await agent.release("stopped-pass-release");
		expect(
			await settledWithin(
				agent.until(() => agent.response("switch") !== undefined),
				10_000,
			),
		).toBe(true);
		expect(agent.response("switch")).toMatchObject({ success: true, command: "new_session" });
		expect(await Promise.race([agent.proc.exited, Bun.sleep(10_000).then(() => "still running")])).toBe(0);
		expect(agent.answered()).toEqual(["source", "switch"]);
	}, 30_000);

	test("a shutdown that a stopped idle pass's handler requests after the stopping command has answered ends the process, with no further command", async () => {
		const agent = await spawnAgent({
			IDLE_COMPACTION: "on",
			HOLD_HOOK: "auto_compaction_start",
			SHUTDOWN_AFTER_HOLD: "1",
		});
		agent.send({ type: "prompt", id: "source", message: "Read the parser." });
		await agent.until(() => agent.file("hook-held").exists());
		agent.send({ type: "new_session", id: "switch" });
		await agent.until(
			() =>
				agent.response("switch") !== undefined && agent.frames.some(frame => frame.type === "auto_compaction_end"),
		);
		expect(agent.response("switch")).toMatchObject({ success: true, command: "new_session" });
		expect(agent.frames.find(frame => frame.type === "auto_compaction_end")).toMatchObject({ aborted: true });

		await agent.release("hook-release");
		await agent.until(() => agent.file("shutdown-requested").exists());
		const exit = await Promise.race([agent.proc.exited, Bun.sleep(5_000).then(() => "still running")]);
		expect(exit).toBe(0);
		expect(agent.answered()).toEqual(["source", "switch"]);
	}, 30_000);

	test.each([
		["a get_state answered", true],
		["no command", false],
	] as const)(
		"a shutdown that an idle pass's handler requests while its summary is held lets the pass commit before the process exits, with %s meanwhile",
		async (_name, sendsCommand) => {
			const agent = await spawnAgent({
				IDLE_COMPACTION: "on",
				HOLD_SUMMARY: "1",
				SHUTDOWN_HOOK: "auto_compaction_start",
			});
			agent.send({ type: "prompt", id: "source", message: "Read the parser." });
			await agent.until(() => agent.file("summary-held").exists());
			expect(await agent.file("shutdown-requested").exists()).toBe(true);
			if (sendsCommand) {
				agent.send({ type: "get_state", id: "state" });
				await agent.until(() => agent.response("state") !== undefined);
			}
			expect(await settledWithin(agent.proc.exited, 1_000)).toBe(false);
			expect(await agent.file("summary-aborted").exists()).toBe(false);

			await agent.release("summary-release");
			expect(await Promise.race([agent.proc.exited, Bun.sleep(10_000).then(() => "still running")])).toBe(0);
			expect(await agent.file("summary-aborted").exists()).toBe(false);
			const end = agent.frames.find(frame => frame.type === "auto_compaction_end");
			expect(end).toMatchObject({ aborted: false });
			expect(end?.result).toBeDefined();
		},
		30_000,
	);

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
		await client.promptAndWait("/persist-recap-seconds");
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
