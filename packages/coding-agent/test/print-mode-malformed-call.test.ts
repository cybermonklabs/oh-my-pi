/**
 * What `omp -p` prints when Gemini rejects a call the model wrote as text (MALFORMED_FUNCTION_CALL) after that text
 * streamed, and the next request answers.
 * - JSON mode, for a compound diagnostic whose content-filter flag vetoes the replay: the malformed-call handler
 *   (`handleMalformedFunctionCallStop`) keeps the turn, adds a corrective reminder and continues. stdout carries the
 *   failed turn's text and the continuation; the stored reminder keeps the turn, so a reload rebuilds the live context
 *   (control). A failed turn with a tool call that never ran is kept by the retry (control).
 * - Text mode prints the run's reply at its end and holds streamed text back (`setTextOutput("buffered")`), so
 *   nothing of the failed turn has been shown. A turn of text only can be sent again: the retry drops it and asks
 *   again with a hidden corrective reminder, and `handleMalformedFunctionCallStop` is not reached for it. stdout
 *   carries the retry's answer once and nothing of the failed turn (control). The reload rebuilds the live context
 *   without that reminder, which the retry keeps in the live context only.
 * - Text mode, when the run keeps the failed turn and goes on from it, prints that turn's text before the answer: the
 *   model takes it as said. The retry keeps a turn whose structured tool call never ran (its synthetic result replays
 *   safely) and marks it `continued`; a compound diagnostic whose content-filter flag vetoes the replay reaches the
 *   malformed-call handler, which keeps the turn with a stored continue reminder and continues.
 * - `omp -p` prints only what the saved conversation keeps: when the store refuses the patch that marks the retry's
 *   kept turn `continued`, a reload leaves the turn out, so text mode's stdout carries the answer only, the warning
 *   that names the lost mark quotes the turn's text, and the run exits 1 (JSON mode too). The same holds when the turn's
 *   line is too long for a patch record and the whole write that carries the mark fails; when it lands, the turn
 *   is printed (control).
 * - Text mode prints a kept turn before the answer also when steps that called tools come between them, with text or
 *   without (text mode prints neither step's text).
 * - Text mode with `async.printWake`: a job's result wakes the session for another turn after the first answer; stdout
 *   carries the last answer, and not the turn the first part kept.
 * Runs the real `google-generative-ai` provider through `stream`; only its `fetch` is replaced.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { dirname } from "node:path";
import { type AssistantMessage, type Model, stream } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { FIRST_TEXT, FRESH_TEXT, modelConversation, useKeptTurnSessions } from "./helpers/kept-turn-session";

const PARTIAL = `assistant[text:${FIRST_TEXT}]`;
const ANSWER = `assistant[text:${FRESH_TEXT}]`;
const MARK_DENIED = "storage refused the patch that marks the kept turn continued";
const WRITE_DENIED = "storage refused the whole write of the session file";
const JOB_RESULT = "JOB_DONE_42";
const JOB_ANSWER = "The job is done.";
const TOOL_TEXT = "Let me read the notes first.";

/** The first request's stream: what the failed turn carries, and how it fails. */
type FailedTurn = "text" | "text and a tool call" | "compound diagnostic";

/** One server-sent event of a Gemini answer whose parts are `parts`, ending on `finishReason` when given. */
function geminiFrame(parts: unknown[], finishReason?: string): string {
	const chunk = {
		candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
	};
	return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * The first request's body for `turn`: {@link FIRST_TEXT}, then the rejection. `oversized` pads the tool call's
 * arguments, so the turn's stored line is longer than a patch record may leave whole: in strings of 450,000
 * characters, as the session stores a string of at most 500,000.
 */
function failedTurnBody(turn: FailedTurn, oversized = false): string {
	const text = { text: FIRST_TEXT };
	switch (turn) {
		case "text":
			return geminiFrame([text], "MALFORMED_FUNCTION_CALL");
		case "text and a tool call": {
			const pads = oversized ? Math.ceil(TRANSCRIPT_READ_CAP / 450_000) + 1 : 0;
			const args: Record<string, string> = { path: "notes.txt" };
			for (let pad = 0; pad < pads; pad++) args[`pad${pad}`] = "x".repeat(450_000);
			return geminiFrame(
				[text, { functionCall: { id: "unexecuted-read", name: "read", args } }],
				"MALFORMED_FUNCTION_CALL",
			);
		}
		case "compound diagnostic":
			// An in-band error after the text: both the malformed-call and the content-filter flags are set, and the
			// content filter vetoes the replay.
			return `${geminiFrame([text])}data: ${JSON.stringify({
				error: { code: 400, status: "INVALID_ARGUMENT", message: "MALFORMED_FUNCTION_CALL (content_filter)" },
			})}\n\n`;
	}
}

/** Each line of `stdout` as the JSON event it holds; throws on a line that is not one. */
function jsonEvents(stdout: string): { type?: string; source?: string; message?: unknown }[] {
	return stdout
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line));
}

/** Whether `message` is an assistant message with a text block that is `text` alone. */
function saysText(message: unknown, text: string): boolean {
	const { role, content } = (message ?? {}) as { role?: string; content?: { type?: string; text?: string }[] };
	return role === "assistant" && (content ?? []).some(block => block.type === "text" && block.text === text);
}

/** Collects what `sink` is given, and calls each write's callback. */
function capture(sink: NodeJS.WriteStream, chunks: string[]) {
	return vi.spyOn(sink, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
		chunks.push(String(chunk));
		const done = rest.find(value => typeof value === "function") as (() => void) | undefined;
		done?.();
		return true;
	}) as never);
}

describe("omp -p after a malformed function call", () => {
	const sessions = useKeptTurnSessions();

	afterEach(() => {
		AsyncJobManager.resetForTests();
	});

	/**
	 * One `omp -p` run in `mode` whose first Gemini request streams {@link FIRST_TEXT} and fails as `turn` says, and
	 * whose next request answers {@link FRESH_TEXT}. `fault: "mark"` has the store refuse, once, the patch that marks
	 * the kept turn `continued`. `oversized` makes the failed turn's stored line too long for a patch record, so the mark
	 * goes in a whole write of the session file, which `fault: "whole write"` has fail once. `toolTurn` has a reply that
	 * calls a tool (which the session lacks, so the call fails) come before that answer, with {@link TOOL_TEXT} before
	 * the call for `"text and call"`. `job` has that answer's request start a background job (with `async.printWake`),
	 * whose result, delivered once the run is idle, wakes a last turn answering {@link JOB_ANSWER}.
	 */
	async function malformedCallRun(
		mode: "text" | "json",
		turn: FailedTurn = "text",
		options: {
			fault?: "mark" | "whole write";
			oversized?: boolean;
			job?: boolean;
			toolTurn?: "call" | "text and call";
		} = {},
	) {
		const model = getBundledModel("google", "gemini-2.5-flash");
		if (!model) throw new Error("Expected bundled google/gemini-2.5-flash");
		sessions.authStorage.keys.setRuntime("google", "google-test-key");
		const bodies = [failedTurnBody(turn, options.oversized), geminiFrame([{ text: FRESH_TEXT }], "STOP")];
		if (options.toolTurn) {
			const call = { functionCall: { id: "lookup", name: "read", args: { path: "notes.txt" } } };
			const parts = options.toolTurn === "call" ? [call] : [{ text: TOOL_TEXT }, call];
			bodies.splice(1, 0, geminiFrame(parts, "STOP"));
		}
		if (options.job) bodies.push(geminiFrame([{ text: JOB_ANSWER }], "STOP"));
		const jobs = options.job ? new AsyncJobManager({}) : undefined;
		if (jobs) AsyncJobManager.setInstance(jobs);
		// The job finishes only once the first run is idle, so only print mode's wait for job results can deliver it.
		const firstRunIdle = Promise.withResolvers<void>();
		let fetches = 0;
		const geminiFetch = async (): Promise<Response> => {
			fetches++;
			if (jobs && fetches === 2) {
				jobs.register(
					"bash",
					`echo ${JOB_RESULT}`,
					async () => {
						await firstRunIdle.promise;
						return JOB_RESULT;
					},
					{ id: "kept-turn-job", ownerId: "Main" },
				);
			}
			const body = bodies.length > 1 ? bodies.shift()! : bodies[0]!;
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const session = await sessions.startSession(manager, {
			model,
			// `stream` takes the agent's context as it is and hands the provider the shape it takes.
			streamFn: (requested, context, streamOptions) =>
				stream(requested as Model<"google-generative-ai">, context, {
					...streamOptions,
					apiKey: `${requested.provider}-test-key`,
					fetch: geminiFetch as FetchImpl,
				}),
			...(jobs ? { asyncJobManager: jobs, agentId: "Main", settings: { "async.printWake": true } } : {}),
		});
		if (jobs) {
			const waitForIdle = session.waitForIdle.bind(session);
			vi.spyOn(session, "waitForIdle").mockImplementation(async () => {
				await waitForIdle();
				firstRunIdle.resolve();
			});
		}
		let refused = 0;
		if (options.fault === "mark") {
			const patchEntries = manager.patchEntries.bind(manager);
			vi.spyOn(manager, "patchEntries").mockImplementation(async patches => {
				// `patchEntries` rejects before it changes anything (an entry it lacks, a value its line cannot hold).
				if (refused === 0 && patches.some(patch => patch.message?.continued === true)) {
					refused++;
					throw new Error(MARK_DENIED);
				}
				return patchEntries(patches);
			});
		}
		/** Whole writes of the session file while the patch that marks the kept turn runs. */
		let markWrites = 0;
		const storageSpies: { mockRestore(): void }[] = [];
		if (options.oversized) {
			let marking = false;
			const patchEntries = manager.patchEntries.bind(manager);
			vi.spyOn(manager, "patchEntries").mockImplementation(async patches => {
				if (!patches.some(patch => patch.message?.continued === true)) return patchEntries(patches);
				// The turn's line is written first, so the patch finds it too long for a record.
				await manager.flush();
				marking = true;
				try {
					return await patchEntries(patches);
				} finally {
					marking = false;
				}
			});
			for (const method of ["writeTextAtomic", "writeLinesAtomic"] as const) {
				const original = FileSessionStorage.prototype[method];
				const spy = vi.spyOn(FileSessionStorage.prototype, method).mockImplementation(async function (
					this: FileSessionStorage,
					...args: unknown[]
				) {
					if (marking) {
						markWrites++;
						if (options.fault === "whole write" && refused === 0) {
							refused++;
							throw new Error(WRITE_DENIED);
						}
					}
					return Reflect.apply(original, this, args);
				} as never);
				storageSpies.push(spy);
			}
		}
		const continued: boolean[] = [];
		const handle = TurnRecovery.prototype.handleMalformedFunctionCallStop;
		vi.spyOn(TurnRecovery.prototype, "handleMalformedFunctionCallStop").mockImplementation(function (
			this: TurnRecovery,
			message: AssistantMessage,
		) {
			const result = handle.call(this, message);
			// Only for the failed turn: the handler also sees each answer, and declines it.
			if (message.stopReason === "error") continued.push(result);
			return result;
		});
		let liveAtDispose: string[] | undefined;
		/** Whether the session holds the kept turn's mark in memory at the end, where a later whole write stores it. */
		let storedMark: boolean | undefined;
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args: Parameters<typeof dispose>) => {
			liveAtDispose ??= modelConversation(session.agent.state.messages);
			storedMark ??= manager
				.getBranch()
				.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "error" &&
						entry.message.continued === true,
				);
			return dispose(...args);
		});
		const out: string[] = [];
		const err: string[] = [];
		const outSpy = capture(process.stdout, out);
		const errSpy = capture(process.stderr, err);
		let exitCode: number | undefined;
		try {
			exitCode = await runPrintMode(session, { mode, initialMessage: "Read the file and answer" });
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			for (const spy of storageSpies) spy.mockRestore();
		}
		const retried = sessions.requestMessages[1];
		const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
		try {
			const branch = reopened.getBranch();
			return {
				exitCode,
				stdout: out.join(""),
				stderr: err.join(""),
				fetches,
				markWrites,
				storedMark,
				refused,
				continued,
				retriedRequest: retried ? modelConversation(retried) : undefined,
				live: liveAtDispose ?? [],
				rebuilt: modelConversation(reopened.buildSessionContext().messages),
				failed: branch.flatMap(entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
						? [
								{
									error: entry.message.errorMessage ?? "no error text",
									outcome: entry.message.retryRecovery?.status ?? "none",
									continued: entry.message.continued === true,
								},
							]
						: [],
				),
			};
		} finally {
			await reopened.close();
		}
	}

	it("text mode: the retry asks again without the failed turn, and stdout prints its answer once, nothing before", async () => {
		const run = await malformedCallRun("text");
		console.log("text", JSON.stringify(run));
		expect(run.fetches).toBe(2);
		// The failed turn's text was never shown: the retry sent the request again, so the continuation was not used.
		expect(run.continued).toEqual([]);
		expect(run.retriedRequest).toEqual(["user", expect.stringMatching(/^developer:[\s\S]*malformed/)]);
		expect(run.stderr).toContain("Retrying (1/2)");
		expect(run.stdout).not.toContain(FIRST_TEXT);
		expect(run.stdout.split(FRESH_TEXT).length - 1).toBe(1);
		// Live: the retry's request and its answer. The reload drops the reminder the retry keeps live only.
		expect(run.live).toEqual([...(run.retriedRequest ?? []), ANSWER]);
		expect(run.rebuilt).toEqual(["user", ANSWER]);
		expect(run.failed).toEqual([
			expect.objectContaining({
				error: expect.stringContaining("MALFORMED_FUNCTION_CALL"),
				outcome: "recovered",
				continued: false,
			}),
		]);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.exitCode).toBe(0);
	}, 30_000);

	it("JSON mode (control): a compound diagnostic's turn is kept by its continue reminder, and stdout carries its text and the continuation", async () => {
		const run = await malformedCallRun("json", "compound diagnostic");
		console.log("json compound", JSON.stringify({ ...run, stdout: run.stdout.length }));
		expect(run.fetches).toBe(2);
		expect(run.continued).toEqual([true]);
		expect(run.retriedRequest?.slice(0, 2)).toEqual(["user", PARTIAL]);
		expect(run.retriedRequest?.[2]).toContain("malformed");
		expect(run.stdout).toContain(FIRST_TEXT);
		expect(run.stdout).toContain(FRESH_TEXT);
		expect(run.live).toContain(PARTIAL);
		expect(run.live.at(-1)).toBe(ANSWER);
		// The continue reminder stored after the turn keeps it in the rebuilt context; no `continued` mark is written.
		expect(run.rebuilt).toEqual(run.live);
		expect(run.failed).toEqual([
			expect.objectContaining({ error: expect.stringContaining("MALFORMED_FUNCTION_CALL"), continued: false }),
		]);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.exitCode).toBe(0);
	}, 30_000);

	it("JSON mode (control): a failed turn with a tool call is kept, and stdout carries its text and the answer", async () => {
		const run = await malformedCallRun("json", "text and a tool call");
		console.log("json tool", JSON.stringify({ ...run, stdout: run.stdout.length }));
		expect(run.fetches).toBe(2);
		expect(run.retriedRequest?.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.stdout).toContain(FIRST_TEXT);
		expect(run.stdout).toContain(FRESH_TEXT);
		expect(run.exitCode).toBe(0);
	}, 30_000);

	it.each(["text and a tool call", "compound diagnostic"] as const)(
		"text mode: a failed turn the run keeps (%s) prints its text before the answer",
		async turn => {
			const run = await malformedCallRun("text", turn);
			console.log("text kept", turn, JSON.stringify(run));
			expect(run.fetches).toBe(2);
			// The route that kept the turn: the retry (its tool call never ran), or the malformed-call handler.
			expect(run.continued).toEqual(turn === "compound diagnostic" ? [true] : []);
			// The model was sent the failed turn's text, and the reload keeps it: the answer goes on from it.
			expect(run.retriedRequest?.some(line => line.includes(FIRST_TEXT))).toBe(true);
			expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(true);
			expect(run.stdout).toBe(`${FIRST_TEXT}\n${FRESH_TEXT}\n`);
			expect(run.stderr).not.toContain("Warning:");
			expect(run.exitCode).toBe(0);
		},
		30_000,
	);

	// Only the retry marks the turn it keeps: the malformed-call handler keeps its turn by the reminder it stores.
	it("text mode: a kept turn (text and a tool call) whose mark the session could not save is not printed, and the warning quotes its text", async () => {
		const run = await malformedCallRun("text", "text and a tool call", { fault: "mark" });
		console.log("text mark refused", JSON.stringify(run));
		expect(run.refused).toBe(1);
		expect(run.fetches).toBe(2);
		// The model was sent the failed turn's text, but the reload leaves it out: its `continued` mark is not saved.
		expect(run.retriedRequest?.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(false);
		expect(run.stdout).toBe(`${FRESH_TEXT}\n`);
		// The text the reply left out is in the warning that names the lost mark.
		expect(run.stderr).toContain(`with the text "${FIRST_TEXT}"`);
		expect(run.stderr).toContain(MARK_DENIED);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	it("JSON mode: a kept turn whose mark the session could not save is named on stderr with its text, and the run exits 1", async () => {
		const run = await malformedCallRun("json", "text and a tool call", { fault: "mark" });
		console.log("json mark refused", JSON.stringify({ ...run, stdout: run.stdout.length }));
		expect(run.refused).toBe(1);
		expect(run.fetches).toBe(2);
		expect(run.retriedRequest?.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(false);
		// Every stdout line is an event: the failed turn's text came as it streamed, and the warning is a notice.
		const events = jsonEvents(run.stdout);
		expect(events.some(event => event.type === "message_end" && saysText(event.message, FIRST_TEXT))).toBe(true);
		const notices = events.filter(event => event.type === "notice" && event.source === "kept-turn");
		expect(notices).toEqual([
			expect.objectContaining({
				level: "warning",
				message: expect.stringMatching(new RegExp(`with the text "${FIRST_TEXT}".*${MARK_DENIED}`)),
			}),
		]);
		expect(run.stderr).toContain(`with the text "${FIRST_TEXT}"`);
		expect(run.stderr).toContain(MARK_DENIED);
		expect(run.exitCode).toBe(1);
	}, 30_000);

	it("text mode: a kept turn that steps calling only tools follow is printed before the answer", async () => {
		const run = await malformedCallRun("text", "compound diagnostic", { toolTurn: "call" });
		console.log("text tool step", JSON.stringify(run));
		expect(run.fetches).toBe(3);
		expect(run.continued).toEqual([true]);
		// The kept turn, the reply that called the tool, its failed result and the answer stay in the conversation.
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.rebuilt.some(line => line.includes("call:lookup"))).toBe(true);
		expect(run.live.at(-1)).toBe(ANSWER);
		expect(run.stdout).toBe(`${FIRST_TEXT}\n${FRESH_TEXT}\n`);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.exitCode).toBe(0);
	}, 30_000);

	it("text mode: a kept turn that a step with text and a tool call follows is printed before the answer, and the step's text is not", async () => {
		const run = await malformedCallRun("text", "compound diagnostic", { toolTurn: "text and call" });
		console.log("text tool step with text", JSON.stringify(run));
		expect(run.fetches).toBe(3);
		expect(run.continued).toEqual([true]);
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.rebuilt.some(line => line.includes(TOOL_TEXT) && line.includes("call:lookup"))).toBe(true);
		expect(run.live.at(-1)).toBe(ANSWER);
		expect(run.stdout).toBe(`${FIRST_TEXT}\n${FRESH_TEXT}\n`);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.exitCode).toBe(0);
	}, 30_000);

	it("text mode: a kept turn whose line is too long for a patch record is marked by a whole write, and printed", async () => {
		const run = await malformedCallRun("text", "text and a tool call", { oversized: true });
		console.log("text oversized", JSON.stringify(run));
		expect(run.fetches).toBe(2);
		// The mark went in a whole write of the session file, and the reload keeps the turn.
		expect(run.markWrites).toBeGreaterThan(0);
		expect(run.refused).toBe(0);
		expect(run.storedMark).toBe(true);
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.stdout).toBe(`${FIRST_TEXT}\n${FRESH_TEXT}\n`);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.exitCode).toBe(0);
	}, 60_000);

	it("text mode: when the whole write that carries a kept turn's mark fails, the turn is not printed, the warning quotes its text, and the run exits 1", async () => {
		const run = await malformedCallRun("text", "text and a tool call", { oversized: true, fault: "whole write" });
		console.log("text oversized write refused", JSON.stringify(run));
		expect(run.fetches).toBe(2);
		expect(run.refused).toBe(1);
		// The reload leaves the turn out, and the session holds no mark in memory either, where a later whole write
		// would store it: the stored entry holds the live turn, whose field the patch set and the retry cleared again.
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(false);
		expect(run.storedMark).toBe(false);
		expect(run.stdout).toBe(`${FRESH_TEXT}\n`);
		expect(run.stderr).toContain(`with the text "${FIRST_TEXT}"`);
		expect(run.stderr).toContain("A reloaded session leaves the turn out.");
		expect(run.stderr).toContain(WRITE_DENIED);
		expect(run.exitCode).toBe(1);
	}, 60_000);

	it("text mode with async.printWake: a job's result wakes a last turn, and stdout carries its answer, not the kept turn before the first answer", async () => {
		const run = await malformedCallRun("text", "compound diagnostic", { job: true });
		console.log("text job", JSON.stringify(run));
		expect(run.fetches).toBe(3);
		expect(run.continued).toEqual([true]);
		// The first part's kept turn and its answer stay in the conversation; the job's answer is the run's last turn.
		expect(run.rebuilt.some(line => line.includes(FIRST_TEXT))).toBe(true);
		expect(run.live.at(-1)).toBe(`assistant[text:${JOB_ANSWER}]`);
		expect(run.stdout).toBe(`${JOB_ANSWER}\n`);
		expect(run.stderr).not.toContain("Warning:");
		expect(run.exitCode).toBe(0);
	}, 30_000);
});
