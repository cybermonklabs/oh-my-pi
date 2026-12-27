import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

type CompactionEvent = Extract<AgentSessionEvent, { type: "auto_compaction_start" | "auto_compaction_end" }>;
/** The fields of a compaction event the tests compare. */
type CompactionStep =
	| { type: "auto_compaction_start"; reason: Extract<CompactionEvent, { type: "auto_compaction_start" }>["reason"] }
	| {
			type: "auto_compaction_end";
			aborted: boolean;
			skipped: boolean | undefined;
			errorMessage: string | undefined;
			committed: boolean;
	  };

const fixture = path.join(import.meta.dir, "fixtures", "idle-compaction-rpc-agent.ts");

/** Whether `promise` settles within `ms`. */
const settledWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
	Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

// RPC mode runs idle compaction under the `compaction.idle*` settings, as interactive mode does, and runs no idle
// recap: RPC has no frame to show one in. In the fixture, idle compaction is due 2.5 s after the session settles and
// an idle recap would be due after 1 s (see test/fixtures/idle-compaction-rpc-agent.ts).
//
// A pass blocks no command. Input that starts a turn, an abort, a session change and shutdown each end it at once
// (`AgentSession.revokeIdleCompaction`): it writes nothing, and its end is announced as aborted.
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
		const ended = Promise.withResolvers<void>();
		client.onSessionEvent(event => {
			if (event.type !== "auto_compaction_start" && event.type !== "auto_compaction_end") return;
			compactions.push(event);
			if (event.type === "auto_compaction_end") ended.resolve();
		});
		const promptResults: RpcPromptResultFrame[] = [];
		client.onPromptResult(frame => promptResults.push(frame));
		let agentEnds = 0;
		client.onEvent(event => {
			if (event.type === "agent_end") agentEnds++;
		});
		await client.start();
		const requestsFile = path.join(cwd, "requests.jsonl");
		const requests = async (): Promise<string[]> =>
			(await Bun.file(requestsFile).text()).trim().split("\n").filter(Boolean);
		/** Resolves once `condition` holds, or once the test has ended (`afterEach` clears `directory`). */
		const until = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
			while (directory === cwd && !(await condition())) await Bun.sleep(10);
		};
		const file = (name: string) => Bun.file(path.join(cwd, name));
		/** Resolves once the fixture has written `marker` (see the fixture's controls). */
		const reached = (marker: string): Promise<void> => until(() => file(marker).exists());
		const release = (marker: string) => Bun.write(path.join(cwd, marker), "");
		/** The `prompt_result` of the prompt the session answered with `id`, once it has arrived. */
		const promptResult = async (id: string): Promise<RpcPromptResultFrame | undefined> => {
			await until(() => promptResults.some(frame => frame.id === id));
			return promptResults.find(frame => frame.id === id);
		};
		return {
			client,
			compactions,
			compactionEnded: ended.promise,
			requests,
			/** Whether a model request ended with a message holding `text`. */
			requested: async (text: string) => (await requests()).some(request => request.includes(text)),
			reached,
			release,
			until,
			file,
			promptResult,
			agentEnds: () => agentEnds,
		};
	}

	const summarize = (events: CompactionEvent[]): CompactionStep[] =>
		events.map(event =>
			event.type === "auto_compaction_start"
				? { type: event.type, reason: event.reason }
				: {
						type: event.type,
						aborted: event.aborted,
						skipped: event.skipped,
						errorMessage: event.errorMessage,
						committed: event.result !== undefined,
					},
		);
	const compacted: CompactionStep[] = [
		{ type: "auto_compaction_start", reason: "idle" },
		{ type: "auto_compaction_end", aborted: false, skipped: undefined, errorMessage: undefined, committed: true },
	];
	/** A pass that foreground work ended: it wrote nothing. */
	const revoked: CompactionStep[] = [
		{ type: "auto_compaction_start", reason: "idle" },
		{ type: "auto_compaction_end", aborted: true, skipped: undefined, errorMessage: undefined, committed: false },
	];

	/**
	 * The fixture driven over raw JSON lines, for the `extension_ui_request` dialogs `RpcClient` does not surface, and
	 * for the process's own exit.
	 */
	async function startRaw(env: Record<string, string>) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-idle-compaction-"));
		const cwd = directory;
		const proc = Bun.spawn([process.execPath, fixture], {
			cwd,
			env: { ...Bun.env, PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1", IDLE_COMPACTION: "on", ...env },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		child = proc;
		const frames: Record<string, unknown>[] = [];
		/** Settles once the process has closed its output and every frame it wrote is in `frames`. */
		const outputClosed = (async () => {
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
		const send = (frame: Record<string, unknown>) => {
			proc.stdin.write(`${JSON.stringify(frame)}\n`);
			proc.stdin.flush();
		};
		/** The first frame that matches, once it has arrived. */
		const frame = async (match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
			for (;;) {
				const found = frames.find(match);
				if (found) return found;
				if (directory !== cwd) throw new Error("The test ended first");
				await Bun.sleep(10);
			}
		};
		const file = (name: string) => Bun.file(path.join(cwd, name));
		const reached = async (marker: string): Promise<void> => {
			while (directory === cwd && !(await file(marker).exists())) await Bun.sleep(10);
		};
		await frame(f => f.type === "ready");
		return {
			proc,
			frames,
			outputClosed,
			send,
			frame,
			file,
			reached,
			release: (marker: string) => Bun.write(path.join(cwd, marker), ""),
		};
	}

	test("compacts a settled session over the threshold once the delay passes, and runs no idle recap", async () => {
		const { client, compactions, compactionEnded, requests } = await start("on");
		await client.promptAndWait("Read the parser.");
		await compactionEnded;

		expect(summarize(compactions)).toEqual(compacted);
		const sent = await requests();
		expect(sent[0]).toContain("Read the parser.");
		expect(sent.some(request => request.includes("<recap>"))).toBe(false);
	}, 30_000);

	test("does not compact when compaction.idleEnabled is off", async () => {
		const { client, compactions, requests } = await start("off");
		await client.promptAndWait("Read the parser.");
		// Nothing announces work that was never armed, and the session runs in its own process, so its clock cannot be
		// faked: wait twice the delay after which the session above compacts.
		await Bun.sleep(5_000);

		expect(compactions).toEqual([]);
		expect(await requests()).toHaveLength(1);
	}, 30_000);

	test("a branch during an idle summary ends the pass and goes through; the summary is not written", async () => {
		const { client, compactions, compactionEnded, reached, file } = await start("on", { HOLD_SUMMARY: "1" });
		await client.promptAndWait("Read the parser.");
		await reached("summary-held");
		const [first] = await client.getBranchMessages();
		expect(first?.text).toBe("Read the parser.");

		expect(await client.branch(first!.entryId)).toEqual({ text: "Read the parser.", cancelled: false });
		await compactionEnded;
		expect(await file("summary-aborted").exists()).toBe(true);
		expect(summarize(compactions)).toEqual(revoked);
		expect(await client.getBranchMessages()).toEqual([]);
	}, 30_000);

	test("does not start an idle summary while a branch stops dictation", async () => {
		const { client, compactions, reached, release } = await start("on");
		const ends: string[] = [];
		client.onDictation(frame => {
			if (frame.type === "dictation_end") ends.push(frame.text);
		});
		await client.promptAndWait("Read the parser.");
		const [first] = await client.getBranchMessages();
		await client.dictationStart("capture-1");
		const branched = client.branch(first!.entryId);
		// Failing early stops the client, which rejects this branch: that must not surface as an unhandled error.
		branched.catch(() => {});
		await reached("dictation-held");
		// Idle compaction would be due 2.5 s after the turn settled. Nothing announces work that was not started, and
		// the session runs in its own process, so its clock cannot be faked: wait twice that.
		await Bun.sleep(5_000);
		expect(compactions).toEqual([]);

		await release("dictation-release");
		// The branch ends the dictation it stopped, and then goes through.
		expect(await branched).toEqual({ text: "Read the parser.", cancelled: false });
		expect(ends).toEqual(["hello world"]);
		expect(await client.getBranchMessages()).toEqual([]);
	}, 30_000);

	test("a prompt read during an idle summary ends the pass at once, while an input hook still holds the prompt", async () => {
		const { client, compactions, compactionEnded, reached, release, until, requested } = await start("on", {
			HOLD_SUMMARY: "1",
		});
		await client.promptAndWait("Read the parser.");
		await reached("summary-held");
		const held = client.prompt("hold: Fix the parser.");
		// Failing early stops the client, which rejects this prompt: that must not surface as an unhandled error.
		held.catch(() => {});
		await reached("input-held");
		expect(await settledWithin(reached("summary-aborted"), 3_000)).toBe(true);
		await compactionEnded;
		expect(summarize(compactions)).toEqual(revoked);

		await release("input-release");
		await held;
		await until(() => requested("hold: Fix the parser."));
	}, 30_000);

	test("a prompt whose input hook outlasts the idle delay does not wait for the summary that started meanwhile", async () => {
		const { client, compactions, reached, release, until, requested, file } = await start("on", {
			HOLD_SUMMARY: "1",
		});
		await client.promptAndWait("Read the parser.");
		const held = client.prompt("hold: Fix the parser.");
		held.catch(() => {});
		await reached("input-held");
		// The held prompt holds nothing back: the pass starts 2.5 s after the first turn settled.
		expect(await settledWithin(reached("summary-held"), 6_000)).toBe(true);

		await release("input-release");
		// The prompt reaches the model while the summary is still held, and ends the pass.
		expect(
			await settledWithin(
				until(() => requested("hold: Fix the parser.")),
				3_000,
			),
		).toBe(true);
		expect(await file("summary-aborted").exists()).toBe(true);
		expect(summarize(compactions.slice(0, 2))).toEqual(revoked);
	}, 30_000);

	test("compacts once a goal continuation the session refused leaves it idle", async () => {
		const { client, compactions, compactionEnded } = await start("on", { GOAL_CONTINUATION: "refuse" });
		await client.promptAndWait("/goal Fix the parser.");
		expect((await client.goal("get")).goal).toMatchObject({ objective: "Fix the parser.", status: "active" });
		await compactionEnded;

		expect(summarize(compactions)).toEqual(compacted);
		expect(await Bun.file(path.join(directory!, "continuation-refused")).exists()).toBe(true);
	}, 30_000);

	test("an input hook the client's abort withdrew no longer holds idle compaction back", async () => {
		const { client, compactions, compactionEnded, requests, reached, release } = await start("on");
		await client.promptAndWait("Read the parser.");
		const held = client.prompt("hold: Fix the parser.");
		held.catch(() => {});
		await reached("input-held");
		await client.abort();
		// Idle compaction is due 2.5 s after the hold ends; the hook still runs for the prompt the abort withdrew.
		const outcome = await Promise.race([
			compactionEnded.then(() => "compacted"),
			Bun.sleep(10_000).then(() => "not compacted"),
		]);
		expect(outcome).toBe("compacted");
		expect(summarize(compactions)).toEqual(compacted);

		await release("input-release");
		await held;
		expect((await requests()).some(request => request.includes("Fix the parser."))).toBe(false);
	}, 30_000);

	test("a later prompt queued behind an aborted input's open dialog leaves idle compaction to run", async () => {
		const { send, frame, frames } = await startRaw({ MODAL_INPUT: "1" });
		send({ type: "prompt", id: "source", message: "Read the parser." });
		await frame(f => f.type === "prompt_result" && f.id === "source");
		send({ type: "prompt", id: "withdrawn", message: "Wait for modal" });
		const dialog = await frame(f => f.type === "extension_ui_request" && f.method === "select");
		send({ type: "abort", id: "abort" });
		await frame(f => f.type === "response" && f.id === "abort");
		// Accepted behind the open dialog, this prompt waits; it does not hold idle compaction off.
		send({ type: "prompt", id: "later", message: "mark: Fix the parser." });
		const committed = frame(f => f.type === "auto_compaction_end" && f.result !== undefined);
		expect(await settledWithin(committed, 8_000)).toBe(true);
		expect(frames.some(f => f.method === "cancel" && f.targetId === dialog.id)).toBe(false);
		send({ type: "extension_ui_response", id: dialog.id, value: "release" });
	}, 30_000);

	test("an extension's shutdown request ends the process while an idle summary waits on a dialog", async () => {
		const { proc, send, frame, reached, release } = await startRaw({ MODAL_SUMMARY: "1" });
		send({ type: "prompt", id: "source", message: "Read the parser." });
		await frame(f => f.type === "prompt_result" && f.id === "source");
		// The pass waits for the client to answer its dialog, which the client never does.
		await frame(f => f.type === "extension_ui_request" && f.method === "select");
		send({ type: "prompt", id: "sent", message: "mark: Fix the parser." });
		await reached("input-marked");
		await reached("shutdown-armed");
		await release("shutdown-go");
		await reached("shutdown-requested");

		const exit = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "still running")]);
		expect(exit).toBe(0);
	}, 30_000);

	test("an extension's shutdown request made while no command runs ends the process with no further frame", async () => {
		const { proc, send, frame, file, reached, release } = await startRaw({ IDLE_COMPACTION: "off" });
		send({ type: "prompt", id: "arm", message: "/arm-extension shutdown" });
		await reached("extension-armed");
		await frame(f => f.type === "prompt_result" && f.id === "arm");
		await release("extension-go");
		await reached("extension-result");
		expect(await file("extension-result").text()).toBe("done same=true");

		const exit = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "still running")]);
		expect(exit).toBe(0);
	}, 30_000);

	test("an extension's shutdown request made while a command runs answers that command and runs none read behind it", async () => {
		const { proc, frames, outputClosed, send, frame, file, reached, release } = await startRaw({
			IDLE_COMPACTION: "off",
			SESSION_FILE: "1",
			MARK_READ: "1",
		});
		send({ type: "prompt", id: "arm", message: "/arm-extension shutdown" });
		await reached("extension-armed");
		await frame(f => f.type === "prompt_result" && f.id === "arm");
		send({ type: "prompt", id: "seed", message: "Read the parser." });
		await frame(f => f.type === "prompt_result" && f.id === "seed");
		send({ type: "get_branch_messages", id: "list" });
		const list = (await frame(f => f.type === "response" && f.id === "list")).data as {
			messages: { entryId: string }[];
		};
		// A branch held in its dictation flush, and a command read behind it.
		send({ type: "dictation_start", id: "dictation", captureId: "capture-1" });
		expect(await frame(f => f.type === "response" && f.id === "dictation")).toMatchObject({ success: true });
		send({ type: "branch", id: "branch", entryId: list.messages[0]!.entryId });
		await reached("dictation-held");
		send({ type: "get_branch_messages", id: "queued" });
		await reached("read-queued");
		await release("extension-go");
		await reached("extension-result");
		expect(await file("extension-result").text()).toBe("done same=true");

		await release("dictation-release");
		expect(await frame(f => f.type === "response" && f.id === "branch")).toMatchObject({ success: true });
		expect(await proc.exited).toBe(0);
		await outputClosed;
		// The shutdown takes effect once the running command is answered: the command read behind it does not run.
		expect(frames.filter(f => f.id === "queued")).toEqual([]);
	}, 30_000);

	test("drops the old conversation's summary when a new session opens while the idle pass reads history", async () => {
		const { client, compactions, reached, release } = await start("on", {
			HOLD_IDLE_READ: "1",
			HOLD_NEW_SESSION: "1",
			HOLD_SUMMARY: "1",
		});
		await client.promptAndWait("Read the parser.");
		// The pass has started and reads the history it will summarize.
		await reached("read-held");
		const opened = client.newSession();
		opened.catch(() => {});
		// The new session has ended the pass and waits to switch.
		await reached("new-held");
		await release("read-release");
		// The read returns to a pass that no longer holds its lease: it announces and writes nothing.
		expect(await settledWithin(reached("summary-held"), 1_500)).toBe(false);
		await release("new-release");
		expect(await opened).toEqual({ cancelled: false });

		expect(compactions).toEqual([]);
		expect(await client.getBranchMessages()).toEqual([]);
	}, 30_000);

	test("a fork while the idle pass reads history stops dictation, goes through and drops the pass", async () => {
		// A fork copies the session file: an in-memory session has none to copy.
		const { client, compactions, reached, release } = await start("on", { HOLD_IDLE_READ: "1", SESSION_FILE: "1" });
		await client.promptAndWait("Read the parser.");
		await reached("read-held");
		await client.dictationStart("capture-1");
		const forked = client.fork();
		forked.catch(() => {});
		await reached("dictation-held");
		await release("dictation-release");
		expect(await forked).toEqual({ cancelled: false });

		await release("read-release");
		expect(await settledWithin(reached("summary-held"), 1_500)).toBe(false);
		expect(compactions).toEqual([]);
	}, 30_000);

	test("a compaction method's fallback does not start once a new session has ended the pass", async () => {
		const { client, reached, release, file } = await start("on", { FALLBACK: "1", HOLD_NEW_SESSION: "1" });
		await client.promptAndWait("Read the parser.");
		// The handoff attempt failed; its end handler holds the cascade before the fallback.
		await reached("fallback-held");
		const opened = client.newSession();
		opened.catch(() => {});
		await reached("new-held");
		await release("fallback-release");
		expect(await settledWithin(reached("fallback-summary-held"), 1_500)).toBe(false);

		await release("new-release");
		expect(await opened).toEqual({ cancelled: false });
		await release("fallback-summary-release");
		await Bun.sleep(500);
		const attempts = (await file("attempts").text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(attempts).toEqual([{ aborted: false, committed: false, error: true }]);
		expect(await client.getBranchMessages()).toEqual([]);
	}, 30_000);

	test.each(["abort", "reload"] as const)(
		"a prompt sent during an idle summary reaches the model at once, ahead of an extension's %s",
		async action => {
			const { client, reached, release, until, requested, file } = await start("on", {
				HOLD_SUMMARY: "1",
				SESSION_FILE: "1",
			});
			await client.prompt(`/arm-extension ${action}`);
			await reached("extension-armed");
			await client.promptAndWait("Read the parser.");
			await reached("summary-held");
			const sent = client.prompt("mark: Fix the parser.");
			sent.catch(() => {});
			// Nothing parks the prompt behind the summary, so nothing stale is left for the extension's change to miss.
			expect(
				await settledWithin(
					until(() => requested("mark: Fix the parser.")),
					3_000,
				),
			).toBe(true);
			expect(await file("summary-aborted").exists()).toBe(true);

			await release("extension-go");
			await reached("extension-result");
			expect(await file("extension-result").text()).toBe("done same=true");
		},
		30_000,
	);

	test("resume sent during an idle summary runs in the session it was sent to, ahead of an extension's switch", async () => {
		const { client, reached, release, until, requested, requests, file } = await start("on", {
			HOLD_SUMMARY: "1",
			SESSION_FILE: "1",
			HAS_UI: "1",
		});
		await client.prompt("/arm-extension switch");
		await reached("extension-armed");
		await client.promptAndWait("Read the parser.");
		await reached("summary-held");
		const resumed = client.resume();
		resumed.catch(() => {});
		expect(
			await settledWithin(
				until(async () => (await requests()).length >= 2),
				3_000,
			),
		).toBe(true);
		expect(await file("summary-aborted").exists()).toBe(true);

		await release("extension-go");
		await reached("extension-result");
		expect(await file("extension-result").text()).toBe("done same=false");
		await release("summary-release");
		await Bun.sleep(1_500);
		expect(await requested("Destination unanswered request")).toBe(false);
	}, 30_000);

	test("clear_context during an idle summary ends the pass and clears the context", async () => {
		const { client, compactions, compactionEnded, reached, file } = await start("on", { HOLD_SUMMARY: "1" });
		await client.promptAndWait("Read the parser.");
		await reached("summary-held");

		const before = (await client.getMessages()).length;
		expect(before).toBeGreaterThan(0);
		// The whole active context goes, and the reply says so.
		expect(await client.clearContext()).toEqual({ droppedCount: before });
		expect(await client.getMessages()).toEqual([]);
		await compactionEnded;
		expect(await file("summary-aborted").exists()).toBe(true);
		expect(summarize(compactions)).toEqual(revoked);
		// `clear_context` keeps the transcript.
		expect((await client.getBranchMessages()).map(entry => entry.text)).toEqual(["Read the parser."]);
	}, 30_000);

	test("a prompt that ends an idle summary and starts no turn leaves the stretch owing compaction, which then commits", async () => {
		const { send, frame, frames, reached, release } = await startRaw({ HOLD_SUMMARY: "1" });
		send({ type: "prompt", id: "seed", message: "Read the parser." });
		await frame(f => f.type === "session_settled");
		await reached("summary-held");

		// An empty prompt: RPC ends the pass as it reads the frame, and the session then starts no turn.
		send({ type: "prompt", id: "empty", message: "" });
		await frame(f => f.type === "auto_compaction_end" && f.aborted === true);
		expect(await frame(f => f.type === "response" && f.id === "empty")).toMatchObject({
			success: true,
			data: { agentInvoked: false },
		});
		// The next pass of the same stretch runs to its commit.
		await release("summary-release");
		const committed = await frame(f => f.type === "auto_compaction_end" && f.aborted === false);
		expect(committed.result).toBeDefined();
		expect(frames.filter(f => f.type === "auto_compaction_start")).toHaveLength(2);
		// Only the seed prompt started a turn.
		expect(frames.filter(f => f.type === "agent_start")).toHaveLength(1);
	}, 30_000);

	test("a session change ends an idle summary as the change starts, before its own awaits", async () => {
		const { send, frame, reached, release } = await startRaw({ HOLD_SUMMARY: "1", SESSION_FILE: "1" });
		send({ type: "prompt", id: "seed", message: "Read the parser." });
		await frame(f => f.type === "session_settled");
		await reached("summary-held");
		send({ type: "get_branch_messages", id: "list" });
		const list = (await frame(f => f.type === "response" && f.id === "list")).data as {
			messages: { entryId: string }[];
		};
		// A recording in progress: the branch first waits for its flush (held by the fixture).
		send({ type: "dictation_start", id: "dictation", captureId: "capture-1" });
		expect(await frame(f => f.type === "response" && f.id === "dictation")).toMatchObject({ success: true });
		send({ type: "branch", id: "branch", entryId: list.messages[0]!.entryId });
		await reached("dictation-held");

		// The summary is still held: only the branch can have ended the pass.
		expect(await frame(f => f.type === "auto_compaction_end")).toMatchObject({ aborted: true });
		await release("summary-release");
		await release("dictation-release");
		expect(await frame(f => f.type === "response" && f.id === "branch")).toMatchObject({ success: true });
	}, 30_000);

	test("closing stdin ends an idle summary: it writes nothing while the input the client left drains", async () => {
		const { proc, send, frame, reached, release } = await startRaw({ HOLD_SUMMARY: "1", SESSION_FILE: "1" });
		send({ type: "prompt", id: "seed", message: "Read the parser." });
		await frame(f => f.type === "session_settled");
		// Input that waits in its `input` hook while the next pass starts.
		send({ type: "prompt", id: "held", message: "hold: Follow up." });
		await reached("input-held");
		await reached("summary-held");

		proc.stdin.end();
		// The summary is still held: only the client's exit can have ended the pass.
		expect(await frame(f => f.type === "auto_compaction_end")).toMatchObject({ aborted: true });
		await release("input-release");
		expect(await proc.exited).toBe(0);
	}, 30_000);

	test("an extension's message during an idle summary starts its turn at once, and clear_context then goes through", async () => {
		const { client, reached, release, until, file, agentEnds } = await start("on", {
			HOLD_SUMMARY: "1",
			HOLD_EXTENSION_TURN: "1",
		});
		await client.prompt("/arm-extension send");
		await reached("extension-armed");
		await client.promptAndWait("Read the parser.");
		await reached("summary-held");
		const endsBefore = agentEnds();
		await release("extension-go");
		await reached("extension-send-entered");
		expect(await settledWithin(reached("extension-model-held"), 3_000)).toBe(true);
		expect(await file("summary-aborted").exists()).toBe(true);

		await release("extension-model-release");
		await until(() => agentEnds() > endsBefore);
		expect(await client.clearContext()).toMatchObject({ droppedCount: expect.any(Number) });
	}, 30_000);

	test("a goal continuation during an idle summary reaches the model at once, and a pause then holds", async () => {
		const { client, reached, until, requests, file } = await start("on", {
			HOLD_SUMMARY: "1",
			GOAL_CONTINUATION: "on",
		});
		await client.promptAndWait("Read the parser.");
		await reached("summary-held");
		const receivedGoal = async () =>
			(await requests()).some(
				line => JSON.parse(line)?.role === "developer" && line.includes("Probe goal admission."),
			);
		expect((await client.goal("create", { objective: "Probe goal admission." })).goal?.status).toBe("active");
		await reached("goal-prompt-entered");
		expect(await settledWithin(until(receivedGoal), 3_000)).toBe(true);
		expect(await file("summary-aborted").exists()).toBe(true);
		expect((await client.goal("pause")).goal?.status).toBe("paused");
	}, 30_000);

	test("resume during an idle summary replays the unanswered request, however long the turns before it took", async () => {
		// Request 2, the second turn's, ends as aborted: that turn is left unanswered.
		const { client, compactions, requests, reached, until, agentEnds } = await start("on", {
			HOLD_SUMMARY: "1",
			ABORT_REQUEST: "2",
		});
		await client.promptAndWait("Read the parser.");
		// The first turn's pass starts before the second turn, which ends it rather than waiting for it.
		await reached("summary-held");
		await client.promptAndWait("Fix the parser.");
		// The second turn's pass is due 2.5 s after it settled: its marker is not written yet.
		await fs.rm(path.join(directory!, "summary-held"), { force: true });
		const before = compactions.length;
		await reached("summary-held");
		const endsBefore = agentEnds();
		const resumed = client.resume();
		resumed.catch(() => {});
		await resumed;
		await until(() => agentEnds() > endsBefore);

		expect(summarize(compactions.slice(before))).toEqual(revoked);
		const sent = await requests();
		// The resumed turn's request ends with the request it replays, not with a directive to continue.
		expect(JSON.parse(sent[2]!)).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "Fix the parser." }],
		});
	}, 30_000);

	test.each(["branch", "navigate"] as const)(
		"an extension's %s during an idle summary stops dictation, ends the pass and goes through",
		async change => {
			const { client, compactions, compactionEnded, reached, release, file } = await start("on", {
				HOLD_SUMMARY: "1",
			});
			await client.prompt(`/arm-extension ${change}`);
			await reached("extension-armed");
			await client.promptAndWait("Read the parser.");
			await reached("summary-held");
			await client.dictationStart("capture-1");
			await release("extension-go");
			await reached("dictation-held");
			await release("dictation-release");
			await reached("extension-result");
			expect(await file("extension-result").json()).toMatchObject({ cancelled: false });

			await compactionEnded;
			expect(await file("summary-aborted").exists()).toBe(true);
			expect(summarize(compactions)).toEqual(revoked);
		},
		30_000,
	);
});
