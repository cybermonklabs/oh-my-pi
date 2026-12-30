/**
 * What `omp -p` prints when Gemini rejects a call the model wrote as text (MALFORMED_FUNCTION_CALL) after that text
 * streamed, and the next request answers.
 * - JSON mode writes the text as it streams, so the turn cannot be sent again: the session keeps it, adds a corrective
 *   reminder and continues (`handleMalformedFunctionCallStop`). stdout carries the failed turn's text and the
 *   continuation; the file marks the turn `continued`, so a reload rebuilds the live context (control).
 * - Text mode prints the run's reply at its end and holds streamed text back (`setTextOutputCommitted(false)`), so
 *   nothing of the failed turn has been shown. A turn of text only can be sent again: the retry drops it and asks
 *   again with a hidden corrective reminder, and `handleMalformedFunctionCallStop` is not reached for it. stdout
 *   carries the retry's answer once and nothing of the failed turn (control). The reload rebuilds the live context
 *   without that reminder, which the retry keeps in the live context only.
 * - Text mode, when the run keeps the failed turn and goes on from it, prints that turn's text before the answer: the
 *   model takes it as said. The retry keeps a turn whose structured tool call never ran (its synthetic result replays
 *   safely); a compound diagnostic whose content-filter flag vetoes the replay reaches the malformed-call handler,
 *   which keeps the turn and continues.
 * - Text mode prints only what the saved conversation keeps: when the session cannot mark the kept turn `continued`
 *   (its read of the stored branch is refused), a reload leaves the turn out, so stdout carries the answer only, and
 *   the warning that names the lost mark quotes the turn's text; the run exits 1.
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
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { FIRST_TEXT, FRESH_TEXT, modelConversation, useKeptTurnSessions } from "./helpers/kept-turn-session";

const PARTIAL = `assistant[text:${FIRST_TEXT}]`;
const ANSWER = `assistant[text:${FRESH_TEXT}]`;
const MARK_DENIED = "storage refused the read that marks the kept turn continued";
const JOB_RESULT = "JOB_DONE_42";
const JOB_ANSWER = "The job is done.";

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

/** The first request's body for `turn`: {@link FIRST_TEXT}, then the rejection. */
function failedTurnBody(turn: FailedTurn): string {
	const text = { text: FIRST_TEXT };
	switch (turn) {
		case "text":
			return geminiFrame([text], "MALFORMED_FUNCTION_CALL");
		case "text and a tool call":
			return geminiFrame(
				[text, { functionCall: { id: "unexecuted-read", name: "read", args: { path: "notes.txt" } } }],
				"MALFORMED_FUNCTION_CALL",
			);
		case "compound diagnostic":
			// An in-band error after the text: both the malformed-call and the content-filter flags are set, and the
			// content filter vetoes the replay.
			return `${geminiFrame([text])}data: ${JSON.stringify({
				error: { code: 400, status: "INVALID_ARGUMENT", message: "MALFORMED_FUNCTION_CALL (content_filter)" },
			})}\n\n`;
	}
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
	 * whose next request answers {@link FRESH_TEXT}. `fault: "mark"` refuses, once, the read of the stored branch that
	 * marks the kept turn `continued`. `job` has that answer's request start a background job (with `async.printWake`),
	 * whose result, delivered once the run is idle, wakes a last turn answering {@link JOB_ANSWER}.
	 */
	async function malformedCallRun(
		mode: "text" | "json",
		turn: FailedTurn = "text",
		options: { fault?: "mark"; job?: boolean } = {},
	) {
		const model = getBundledModel("google", "gemini-2.5-flash");
		if (!model) throw new Error("Expected bundled google/gemini-2.5-flash");
		sessions.authStorage.keys.setRuntime("google", "google-test-key");
		const bodies = [failedTurnBody(turn), geminiFrame([{ text: FRESH_TEXT }], "STOP")];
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
			const branchView = manager.getBranchView.bind(manager);
			vi.spyOn(manager, "getBranchView").mockImplementation(((...args: Parameters<typeof branchView>) => {
				const stack = new Error().stack ?? "";
				if (refused === 0 && stack.includes("#continuedStamps") && stack.includes("storedBranchFor")) {
					refused++;
					throw new Error(MARK_DENIED);
				}
				return branchView(...args);
			}) as typeof branchView);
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
		const dispose = session.dispose.bind(session);
		vi.spyOn(session, "dispose").mockImplementation(async (...args: Parameters<typeof dispose>) => {
			liveAtDispose ??= modelConversation(session.agent.state.messages);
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

	it("JSON mode (control): the shown turn is kept and continued, and stdout carries its text and the continuation", async () => {
		const run = await malformedCallRun("json");
		console.log("json", JSON.stringify({ ...run, stdout: run.stdout.length }));
		expect(run.fetches).toBe(2);
		expect(run.continued).toEqual([true]);
		expect(run.retriedRequest?.slice(0, 2)).toEqual(["user", PARTIAL]);
		expect(run.retriedRequest?.[2]).toContain("malformed");
		expect(run.stdout).toContain(FIRST_TEXT);
		expect(run.stdout).toContain(FRESH_TEXT);
		expect(run.live).toContain(PARTIAL);
		expect(run.live.at(-1)).toBe(ANSWER);
		expect(run.rebuilt).toEqual(run.live);
		expect(run.failed).toEqual([
			expect.objectContaining({ error: expect.stringContaining("MALFORMED_FUNCTION_CALL"), continued: true }),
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

	it.each(["text and a tool call", "compound diagnostic"] as const)(
		"text mode: a kept turn (%s) whose mark the session could not save is not printed, and the warning quotes its text",
		async turn => {
			const run = await malformedCallRun("text", turn, { fault: "mark" });
			console.log("text mark refused", turn, JSON.stringify(run));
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
		},
		30_000,
	);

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
