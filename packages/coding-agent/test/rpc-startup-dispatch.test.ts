import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { isRecord, readJsonl, readLines, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

/** How long the fixture's `session_start` handler blocks in the first case. */
const HANDLER_MS = 8_000;
/** The same for the cases that only need the handler to block longer than an answer takes. */
const HELD_HANDLER_MS = 2_500;
/** How long after the ready frame the first answer may take. The first case's handler blocks four times that. */
const ANSWER_BUDGET_MS = 2_000;
/** The line the fixture writes to stderr once its `session_start` handler has returned. */
const HANDLER_RETURNED_PREFIX = "startup-handler-returned ";
/** The line the fixture's `input` handler writes, naming whether it saw that return. */
const INPUT_HANDLER_PREFIX = "input-handler-ran ";
/** The line the fixture writes once its `session_start` handler has requested a deferred shutdown. */
const SHUTDOWN_REQUESTED_PREFIX = "startup-shutdown-requested ";
/** How long the fixture's fake live session takes to connect in the cases that act on a connecting session. */
const LIVE_CONNECT_MS = 3_000;
/** How long the fixture holds a `new_session`, and with it the serial queue, in the post-startup live case. */
const SERIAL_COMMAND_MS = 3_000;
/** How long a case waits for the agent to exit: under the per-test timeout, so a hang fails its own case. */
const EXIT_BUDGET_MS = HELD_HANDLER_MS + 15_000;

/** Spawns the RPC agent `fixture` in `temp`, away from the plugins and settings of the machine's own home. */
const spawnRpcAgent = (temp: TempDir, fixture: string, extraEnv: Record<string, string> = {}) =>
	Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", fixture)], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			PI_TEST_RUNTIME: "1",
			...extraEnv,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});

/** Spawn the slow-startup RPC agent in `temp`, its `session_start` handler blocking for `handlerMs`. */
const spawnSlowStartupAgent = (temp: TempDir, handlerMs: number, extraEnv: Record<string, string> = {}) =>
	spawnRpcAgent(temp, "slow-startup-rpc-agent.ts", { OMP_STARTUP_HANDLER_MS: String(handlerMs), ...extraEnv });

describe("RPC startup input dispatch", () => {
	test("answers the handshake while a session_start handler still runs, and runs a prompt sent then once, after it", async () => {
		const temp = await TempDir.create("omp-rpc-startup-dispatch-");
		const child = spawnSlowStartupAgent(temp, HANDLER_MS);
		try {
			const decoder = new TextDecoder();
			const handlerReturned = Promise.withResolvers<{ at: number } | undefined>();
			const inputHandlerRuns: string[] = [];
			const stderrRead = (async () => {
				for await (const line of readLines(child.stderr as ReadableStream<Uint8Array>)) {
					const text = decoder.decode(line);
					if (text.startsWith(HANDLER_RETURNED_PREFIX)) {
						handlerReturned.resolve({ at: Number(text.slice(HANDLER_RETURNED_PREFIX.length).trim()) });
					} else if (text.startsWith(INPUT_HANDLER_PREFIX)) {
						// `<after|before>-session-start <when>`: the first word is what the handler saw.
						inputHandlerRuns.push(text.slice(INPUT_HANDLER_PREFIX.length).trim().split("-")[0]);
					}
				}
			})();
			void stderrRead.then(
				() => handlerReturned.resolve(undefined),
				() => handlerReturned.resolve(undefined),
			);

			const frames: Record<string, unknown>[] = [];
			const answeredAt = new Map<unknown, number>();
			const outputRead = (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					frames.push(frame);
					if (frame.type === "response") answeredAt.set(frame.id, Date.now());
					if (frame.type === "ready") {
						child.stdin.write(
							`${[
								{ type: "negotiate_protocol", id: "negotiate", protocolVersion: 2 },
								{ type: "prompt", id: "task", message: "hello" },
								{ type: "get_state", id: "state" },
							]
								.map(command => JSON.stringify(command))
								.join("\n")}\n`,
						);
						await child.stdin.flush();
					}
					// The agent drains its work before it closes its output, so a second run of the prompt would still be read.
					if (frame.type === "prompt_result") child.stdin.end();
				}
			})();
			await withTimeout(outputRead, HANDLER_MS + 60_000, "the agent never closed its output");
			await stderrRead;
			const returned = await handlerReturned.promise;

			const answers = frames.filter(frame => frame.type === "response");
			expect(answers.map(({ id, success }) => ({ id, success }))).toEqual([
				{ id: "negotiate", success: true },
				{ id: "state", success: true },
				{ id: "task", success: true },
			]);
			expect(answeredAt.get("negotiate")).toBeLessThan(returned!.at);
			expect(answeredAt.get("state")).toBeLessThan(returned!.at);
			expect(inputHandlerRuns).toEqual(["after"]);
			expect(frames.filter(frame => frame.type === "agent_start")).toHaveLength(1);
			expect(frames.filter(frame => frame.type === "prompt_result")).toMatchObject([
				{ id: "task", agentInvoked: true, status: "completed" },
			]);
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	}, 120_000);

	/**
	 * Sends `get_state` and one held frame right after `ready`, to an agent of this row's own, and reports when each was
	 * answered against the return of the startup handler. `alongside` frames go out with the held one. `after` is sent
	 * once `afterFollows` (the held frame by default) has been answered, so it reads what startup left behind.
	 *
	 * One agent per row: a second serial frame waits behind the first, whether or not its own type is held.
	 */
	const measureHeldFrame = async (
		held: Record<string, unknown>,
		options: {
			alongside?: Record<string, unknown>[];
			after?: Record<string, unknown>;
			afterFollows?: string;
		} = {},
	) => {
		const { alongside, after, afterFollows = "held" } = options;
		const temp = await TempDir.create("omp-rpc-startup-held-");
		const child = spawnSlowStartupAgent(temp, HELD_HANDLER_MS);
		try {
			const decoder = new TextDecoder();
			const handlerReturned = Promise.withResolvers<{ at: number } | undefined>();
			void (async () => {
				for await (const line of readLines(child.stderr as ReadableStream<Uint8Array>)) {
					const text = decoder.decode(line);
					if (text.startsWith(HANDLER_RETURNED_PREFIX)) {
						handlerReturned.resolve({ at: Number(text.slice(HANDLER_RETURNED_PREFIX.length).trim()) });
					}
				}
				handlerReturned.resolve(undefined);
			})().catch(() => {
				handlerReturned.resolve(undefined);
			});

			let readyAt = 0;
			let stateAt = 0;
			let heldAt = 0;
			let stateAnswer: Record<string, unknown> | undefined;
			let heldAnswer: Record<string, unknown> | undefined;
			let afterAnswer: Record<string, unknown> | undefined;
			let afterSent = false;
			const startupOrder: string[] = [];
			const answered = Promise.withResolvers<void>();
			void (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					if (frame.type === "available_commands_update" && !startupOrder.includes("commands")) {
						startupOrder.push("commands");
					} else if (frame.type === "goal_updated") {
						startupOrder.push("goal_updated");
					}
					if (frame.type === "ready") {
						readyAt = Date.now();
						child.stdin.write(`${JSON.stringify({ type: "get_state", id: "state" })}\n`);
						child.stdin.write(`${JSON.stringify({ ...held, id: "held" })}\n`);
						for (const [index, extra] of (alongside ?? []).entries()) {
							child.stdin.write(`${JSON.stringify({ ...extra, id: `alongside-${index}` })}\n`);
						}
						await child.stdin.flush();
						continue;
					}
					if (frame.id === "state") {
						stateAt = Date.now();
						stateAnswer = frame;
					}
					if (frame.id === "held") {
						heldAt = Date.now();
						heldAnswer = frame;
						startupOrder.push("held");
					}
					if (after && !afterSent && frame.id === afterFollows) {
						afterSent = true;
						child.stdin.write(`${JSON.stringify({ ...after, id: "after" })}\n`);
						await child.stdin.flush();
					}
					if (frame.id === "after") afterAnswer = frame;
					if (stateAt > 0 && heldAt > 0 && (!after || afterAnswer)) answered.resolve();
				}
				answered.reject(new Error("the agent closed its output before it answered every frame"));
			})().catch((readError: unknown) => {
				answered.reject(readError);
			});
			await withTimeout(
				answered.promise,
				HELD_HANDLER_MS + 30_000,
				"the agent answered no frame before the timeout",
			);

			const returned = await withTimeout(
				handlerReturned.promise,
				HELD_HANDLER_MS + 30_000,
				"the startup handler never reported its return",
			);
			expect(returned).toBeDefined();
			return {
				type: held.type,
				msFromReadyToState: stateAt - readyAt,
				msFromStartupReturnToHeld: heldAt - returned!.at,
				state: stateAnswer,
				held: heldAnswer,
				after: afterAnswer,
				startupOrder,
			};
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	};

	// One agent at a time, so the rows do not compete for the machine.
	test("every command the startup hold covers waits for startup, and a get_state sent with it does not", async () => {
		const objective = "ship the release";
		// One frame of each held type; `prompt` is in the first case and `new_session` in the withdrawal case. The hold
		// reads only the type, so most payloads are unusable on purpose. The live rows drive the fixture's fake session.
		const goal = await measureHeldFrame(
			{ type: "goal", op: "create", objective },
			{ after: { type: "goal", op: "get" } },
		);
		const timings = [
			goal,
			await measureHeldFrame({ type: "steer", message: "held steer" }),
			await measureHeldFrame({ type: "follow_up", message: "held follow up" }),
			await measureHeldFrame({ type: "abort_and_prompt", message: "held abort and prompt" }),
			await measureHeldFrame({ type: "resume" }),
			await measureHeldFrame({ type: "abort_and_deliver_queue" }),
			await measureHeldFrame({ type: "clear_context" }),
			await measureHeldFrame({ type: "switch_session", sessionPath: "no-such-session.jsonl" }),
			await measureHeldFrame({ type: "branch", entryId: "no-such-entry" }),
			await measureHeldFrame({ type: "fork", entryId: "no-such-entry" }),
			await measureHeldFrame({ type: "open_session", sessionDir: "held-open-session" }),
			await measureHeldFrame({ type: "compact" }),
			await measureHeldFrame({ type: "navigate_tree", entryId: "no-such-entry" }),
			await measureHeldFrame({ type: "handoff" }),
			await measureHeldFrame({ type: "live_start" }),
			await measureHeldFrame({ type: "live_connect", sdpOffer: "v=0 held-offer" }),
		];

		expect(timings.filter(timing => timing.msFromReadyToState >= ANSWER_BUDGET_MS)).toEqual([]);
		expect(timings.filter(timing => timing.msFromStartupReturnToHeld <= 0)).toEqual([]);
		// Creation itself comes after startup, not only its answer.
		expect(goal.startupOrder).toEqual(["commands", "goal_updated", "held"]);
		expect(goal.after).toMatchObject({ success: true, data: { goal: { objective, status: "active" } } });

		// Held with no abort behind them, these run: each answer is the one its unusable payload earns.
		const heldAnswerFor = (type: string) => timings.find(timing => timing.type === type)?.held;
		expect(heldAnswerFor("switch_session")).toMatchObject({
			success: true,
			command: "switch_session",
			data: { cancelled: false },
		});
		expect(heldAnswerFor("fork")).toMatchObject({
			success: false,
			command: "fork",
			error: "Invalid entry ID for forking: no-such-entry",
		});
		expect(heldAnswerFor("navigate_tree")).toMatchObject({
			success: false,
			command: "navigate_tree",
			error: "Entry no-such-entry not found",
			code: "entry_not_found",
		});

		// A stop read after a start ends the session that start opens.
		const liveStopped = await measureHeldFrame(
			{ type: "live_start" },
			{ alongside: [{ type: "live_stop" }], after: { type: "live_mute", muted: true } },
		);
		expect(liveStopped.msFromStartupReturnToHeld).toBeGreaterThan(0);
		expect(liveStopped.after).toMatchObject({ success: false, error: "No live session is active" });

		// A mute read after a start applies to the session it opens, so this toggle turns it off again.
		const liveMuted = await measureHeldFrame(
			{ type: "live_start" },
			{ alongside: [{ type: "live_mute", muted: true }], after: { type: "live_mute" } },
		);
		expect(liveMuted.msFromStartupReturnToHeld).toBeGreaterThan(0);
		expect(liveMuted.after).toMatchObject({ success: true, data: { muted: false } });

		// The host's last request wins although a held `compact` blocks the serial queue: were the stop serial, it would
		// end the session the later start opened.
		const liveStartedAfterStop = await measureHeldFrame(
			{ type: "compact" },
			{
				alongside: [{ type: "live_stop" }, { type: "live_start" }],
				after: { type: "live_mute", muted: true },
				afterFollows: "alongside-1",
			},
		);
		expect(liveStartedAfterStop.msFromStartupReturnToHeld).toBeGreaterThan(0);
		expect(liveStartedAfterStop.after).toMatchObject({ success: true, data: { muted: true } });

		// Reading the goal is not held: it would block every serial frame behind it.
		const goalGet = await measureHeldFrame({ type: "goal", op: "get" });
		expect(goalGet.msFromStartupReturnToHeld).toBeLessThan(0);
		expect(goalGet.msFromReadyToState).toBeLessThan(ANSWER_BUDGET_MS);
	}, 420_000);

	test.each([
		["new_session", {}],
		["switch_session", { sessionPath: "no-such-session.jsonl" }],
		["fork", { entryId: "no-such-entry" }],
		["navigate_tree", { entryId: "no-such-entry" }],
	] as const)(
		"an abort read while a held %s waits withdraws it",
		async (type, payload) => {
			const withdrawn = await measureHeldFrame(
				{ type, ...payload },
				{ alongside: [{ type: "abort" }], after: { type: "get_state" } },
			);
			expect(withdrawn.msFromStartupReturnToHeld).toBeGreaterThan(0);
			expect(withdrawn.held).toMatchObject({ success: true, command: type, data: { cancelled: true } });
			// Withdrawn means not run: the session the host had when it sent the frame is still open.
			const stateData = withdrawn.state?.data;
			const sessionBefore = isRecord(stateData) ? stateData.sessionId : undefined;
			expect(typeof sessionBefore).toBe("string");
			expect(withdrawn.after).toMatchObject({ success: true, data: { sessionId: sessionBefore } });
		},
		120_000,
	);

	/**
	 * Drives an agent past startup and returns its answers by id. The first frame is a held `navigate_tree` that names no
	 * entry, so its answer (`startup-over`) says that startup has finished. `sendAfter` maps an answer's id to the frames
	 * to write, as one chunk, once it arrives; the run ends once every id in `until` has been answered.
	 */
	const runAfterStartup = async (options: {
		prefix: string;
		env?: Record<string, string>;
		sendAfter: Record<string, Record<string, unknown>[]>;
		until: string[];
		budgetMs: number;
		onAnswer?: (id: string, answers: ReadonlyMap<string, Record<string, unknown>>) => void;
	}) => {
		const temp = await TempDir.create(options.prefix);
		const child = spawnSlowStartupAgent(temp, HELD_HANDLER_MS, options.env);
		try {
			const answers = new Map<string, Record<string, unknown>>();
			const answered = Promise.withResolvers<void>();
			void (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					if (frame.type === "ready") {
						child.stdin.write(
							`${JSON.stringify({ type: "navigate_tree", entryId: "no-such-entry", id: "startup-over" })}\n`,
						);
						await child.stdin.flush();
						continue;
					}
					if (typeof frame.id !== "string") continue;
					answers.set(frame.id, frame);
					options.onAnswer?.(frame.id, answers);
					const next = Object.hasOwn(options.sendAfter, frame.id) ? options.sendAfter[frame.id] : undefined;
					if (next) {
						child.stdin.write(`${next.map(frameToSend => JSON.stringify(frameToSend)).join("\n")}\n`);
						await child.stdin.flush();
					}
					if (options.until.every(id => answers.has(id))) answered.resolve();
				}
				answered.reject(new Error("the agent closed its output before it answered every frame"));
			})().catch((readError: unknown) => {
				answered.reject(readError);
			});
			await withTimeout(answered.promise, options.budgetMs, "the agent answered no frame before the timeout");
			return answers;
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	};

	test("an abort read after startup does not withdraw a session change read after startup", async () => {
		const answers = await runAfterStartup({
			prefix: "omp-rpc-startup-after-",
			sendAfter: {
				// One chunk: the `abort` is read while the `export_html` still keeps the change from starting.
				"startup-over": [
					{ type: "export_html", outputPath: "blocker.html", id: "blocker" },
					{ type: "get_state", id: "before" },
					{ type: "new_session", id: "change" },
					{ type: "abort", id: "abort" },
				],
				change: [{ type: "get_state", id: "after" }],
			},
			until: ["after"],
			budgetMs: HELD_HANDLER_MS + 30_000,
		});

		expect(answers.get("change")).toMatchObject({
			success: true,
			command: "new_session",
			data: { cancelled: false },
		});
		const beforeData = answers.get("before")?.data;
		const afterData = answers.get("after")?.data;
		const sessionBefore = isRecord(beforeData) ? beforeData.sessionId : undefined;
		const sessionAfter = isRecord(afterData) ? afterData.sessionId : undefined;
		expect(typeof sessionBefore).toBe("string");
		expect(typeof sessionAfter).toBe("string");
		expect(sessionAfter).not.toBe(sessionBefore);
	}, 120_000);

	/** Keep stdin open throughout: only the extension's deferred shutdown can end the child. */
	const runStartupShutdown = async (queued: Record<string, unknown>[] = []) => {
		const temp = await TempDir.create("omp-rpc-startup-shutdown-dialog-");
		const child = spawnSlowStartupAgent(temp, 0, {
			OMP_SHUTDOWN_DURING_STARTUP: "1",
			OMP_STARTUP_DIALOG: "1",
		});
		const stderr = new Response(child.stderr).text();
		try {
			const seen: string[] = [];
			const answers = new Map<string, Record<string, unknown>>();
			const dialogRequested = Promise.withResolvers<void>();
			let formId: string | undefined;
			const outputRead = (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					if (frame.type === "extension_ui_request" && frame.method === "form" && typeof frame.id === "string") {
						formId = frame.id;
						dialogRequested.resolve();
						child.stdin.write(
							`${[{ type: "get_state", id: "state" }, ...queued].map(command => JSON.stringify(command)).join("\n")}\n`,
						);
						await child.stdin.flush();
					} else if (frame.type === "available_commands_update" && !seen.includes("commands")) {
						// The first metadata publication follows extension initialization and goal reconcile.
						seen.push("commands");
					} else if (frame.type === "extension_ui_request" && frame.method === "notify") {
						seen.push(String(frame.message));
					} else if (frame.type === "response" && typeof frame.id === "string") {
						answers.set(frame.id, frame);
						seen.push(`${frame.id}:${frame.success}`);
						if (frame.id === "state") {
							// The last frame of the client: no later command triggers the shutdown.
							child.stdin.write(
								`${JSON.stringify({ type: "extension_ui_response", id: formId, data: { trust: "yes" } })}\n`,
							);
							await child.stdin.flush();
						}
					}
				}
			})().finally(() => dialogRequested.resolve());
			// Observe early reader failures even while waiting for the startup form.
			void outputRead.catch(() => {});
			await withTimeout(
				dialogRequested.promise,
				HELD_HANDLER_MS + 30_000,
				"the fixture never requested its startup form",
			);
			await withTimeout(outputRead, EXIT_BUDGET_MS, "the agent did not close its output after startup finished");
			const exitCode = await withTimeout(
				child.exited,
				EXIT_BUDGET_MS,
				"the agent did not exit after the shutdown it requested during startup",
			);
			return { seen, answers, exitCode, signal: child.signalCode, stderr: await stderr };
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	};

	test("defers a shutdown session_start requests until startup finishes, answering a read meanwhile", async () => {
		const { seen, exitCode, signal, stderr } = await runStartupShutdown();
		expect({ seen, exitCode, signal }, stderr).toEqual({
			seen: ["state:true", '{"trust":"yes"}', "commands"],
			exitCode: 0,
			signal: null,
		});
	}, 120_000);

	test("answers a command held for startup before a shutdown requested in session_start exits, without running later commands", async () => {
		const { seen, answers, exitCode, signal, stderr } = await runStartupShutdown([
			{ type: "new_session", id: "held" },
			{ type: "get_state", id: "later" },
		]);
		expect({ seen, exitCode, signal }, stderr).toEqual({
			seen: ["state:true", '{"trust":"yes"}', "commands", "held:true"],
			exitCode: 0,
			signal: null,
		});
		expect(answers.get("held")).toMatchObject({
			command: "new_session",
			success: true,
			data: { cancelled: false },
		});
		expect(answers.has("later")).toBe(false);
	}, 120_000);

	test("a shutdown requested during startup still exits with live frames read during startup", async () => {
		const temp = await TempDir.create("omp-rpc-startup-shutdown-");
		const child = spawnSlowStartupAgent(temp, HELD_HANDLER_MS, { OMP_SHUTDOWN_DURING_STARTUP: "1" });
		try {
			const decoder = new TextDecoder();
			const shutdownRequested = Promise.withResolvers<boolean>();
			void (async () => {
				for await (const line of readLines(child.stderr as ReadableStream<Uint8Array>)) {
					if (decoder.decode(line).startsWith(SHUTDOWN_REQUESTED_PREFIX)) shutdownRequested.resolve(true);
				}
				shutdownRequested.resolve(false);
			})().catch(() => {
				shutdownRequested.resolve(false);
			});

			const answers = new Map<string, Record<string, unknown>>();
			const answered = Promise.withResolvers<void>();
			void (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame) || typeof frame.id !== "string") continue;
					answers.set(frame.id, frame);
					if (answers.has("state") && answers.has("stop") && answers.has("start")) answered.resolve();
				}
				answered.reject(new Error("the agent closed its output before it answered every frame"));
			})().catch((readError: unknown) => {
				answered.reject(readError);
			});

			const requested = await withTimeout(
				shutdownRequested.promise,
				HELD_HANDLER_MS + 30_000,
				"the fixture never reported the shutdown it requests during startup",
			);
			expect(requested).toBe(true);
			child.stdin.write(
				`${[
					JSON.stringify({ type: "get_state", id: "state" }),
					JSON.stringify({ type: "live_stop", id: "stop" }),
					JSON.stringify({ type: "live_start", id: "start" }),
				].join("\n")}\n`,
			);
			await child.stdin.flush();

			await withTimeout(answered.promise, EXIT_BUDGET_MS, "the agent answered no frame before the timeout");
			expect(answers.get("state")).toMatchObject({ success: true, command: "get_state" });
			expect(answers.get("stop")).toMatchObject({ command: "live_stop" });
			expect(answers.get("start")).toMatchObject({ command: "live_start" });
			const exitCode = await withTimeout(
				child.exited,
				EXIT_BUDGET_MS,
				"the agent did not exit after the shutdown it requested during startup",
			);
			expect(exitCode).toBe(0);
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	}, 120_000);

	test("a live_stop read after a live_start during startup cancels the connect", async () => {
		const temp = await TempDir.create("omp-rpc-startup-live-cancel-");
		const child = spawnSlowStartupAgent(temp, HELD_HANDLER_MS, { OMP_LIVE_START_MS: String(LIVE_CONNECT_MS) });
		try {
			let readyAt = 0;
			let probeAt = 0;
			let recording = false;
			const answers = new Map<string, Record<string, unknown>>();
			const answered = Promise.withResolvers<void>();
			void (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					if (frame.type === "ready") {
						readyAt = Date.now();
						child.stdin.write(
							`${[
								JSON.stringify({ type: "live_start", id: "start" }),
								JSON.stringify({ type: "live_stop", id: "stop" }),
								JSON.stringify({ type: "get_state", id: "probe" }),
							].join("\n")}\n`,
						);
						await child.stdin.flush();
						continue;
					}
					// The phase the controller reaches once the microphone is open.
					if (frame.type === "live_phase" && frame.phase === "listening") recording = true;
					if (typeof frame.id !== "string") continue;
					answers.set(frame.id, frame);
					if (frame.id === "probe") probeAt = Date.now();
					if (answers.has("start") && answers.has("stop") && answers.has("probe")) answered.resolve();
				}
				answered.reject(new Error("the agent closed its output before it answered every frame"));
			})().catch((readError: unknown) => {
				answered.reject(readError);
			});
			await withTimeout(
				answered.promise,
				HELD_HANDLER_MS + LIVE_CONNECT_MS + 30_000,
				"the agent answered no frame before the timeout",
			);

			expect(answers.get("start")).toMatchObject({
				success: false,
				command: "live_start",
				error: "The live session stopped while connecting.",
			});
			// Cancelled, not stopped afterwards: the microphone never opened.
			expect(recording).toBe(false);
			expect(answers.get("stop")).toMatchObject({ success: true, command: "live_stop" });
			expect(probeAt - readyAt).toBeLessThan(ANSWER_BUDGET_MS);
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	}, 120_000);

	test("a live_stop sent behind a slow serial command stops the live session before it answers", async () => {
		let stopSawBlocker = true;
		let probeSawBlocker = true;
		const answers = await runAfterStartup({
			prefix: "omp-rpc-startup-live-serial-",
			env: { OMP_SESSION_CHANGE_MS: String(SERIAL_COMMAND_MS) },
			sendAfter: {
				"startup-over": [{ type: "live_start", id: "start" }],
				start: [
					{ type: "new_session", id: "blocker" },
					{ type: "live_stop", id: "stop" },
					{ type: "live_mute", muted: true, id: "probe" },
				],
			},
			until: ["blocker", "stop", "probe"],
			budgetMs: HELD_HANDLER_MS + SERIAL_COMMAND_MS + 30_000,
			onAnswer: (id, seen) => {
				if (id === "stop") stopSawBlocker = seen.has("blocker");
				if (id === "probe") probeSawBlocker = seen.has("blocker");
			},
		});

		expect(answers.get("start")).toMatchObject({ success: true, command: "live_start" });
		expect(answers.get("stop")).toMatchObject({ success: true, command: "live_stop" });
		expect(stopSawBlocker).toBe(false);
		expect(answers.get("probe")).toMatchObject({
			success: false,
			command: "live_mute",
			error: "No live session is active",
		});
		expect(probeSawBlocker).toBe(false);
		expect(answers.get("blocker")).toMatchObject({ success: true, command: "new_session" });
	}, 120_000);

	test("a live_mute read while a live_start connects mutes the session that comes up", async () => {
		let muteSawStart = true;
		const answers = await runAfterStartup({
			prefix: "omp-rpc-startup-live-mute-",
			env: { OMP_LIVE_START_MS: String(LIVE_CONNECT_MS) },
			sendAfter: {
				"startup-over": [
					{ type: "live_start", id: "start" },
					{ type: "live_mute", muted: true, id: "mute" },
				],
				start: [{ type: "live_mute", id: "probe" }],
			},
			until: ["start", "mute", "probe"],
			budgetMs: HELD_HANDLER_MS + LIVE_CONNECT_MS + 30_000,
			onAnswer: (id, seen) => {
				if (id === "mute") muteSawStart = seen.has("start");
			},
		});

		expect(answers.get("mute")).toMatchObject({ success: true, command: "live_mute", data: { muted: true } });
		expect(muteSawStart).toBe(false);
		expect(answers.get("start")).toMatchObject({ success: true, command: "live_start" });
		// The toggle turns the microphone on again, so the session that came up was muted.
		expect(answers.get("probe")).toMatchObject({ success: true, command: "live_mute", data: { muted: false } });
	}, 120_000);

	test("a live_start read during startup leaves no live session running when stdin closes", async () => {
		const temp = await TempDir.create("omp-rpc-startup-live-eof-");
		const child = spawnSlowStartupAgent(temp, HELD_HANDLER_MS, { OMP_LIVE_START_MS: String(LIVE_CONNECT_MS) });
		try {
			let recording = false;
			const answers = new Map<string, Record<string, unknown>>();
			const outputEnded = Promise.withResolvers<void>();
			void (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					if (frame.type === "ready") {
						child.stdin.write(
							`${[
								JSON.stringify({ type: "compact", id: "compact" }),
								JSON.stringify({ type: "live_stop", id: "stop" }),
								JSON.stringify({ type: "live_start", id: "start" }),
							].join("\n")}\n`,
						);
						await child.stdin.flush();
						child.stdin.end();
						continue;
					}
					if (frame.type === "live_phase" && frame.phase === "listening") recording = true;
					if (typeof frame.id === "string") answers.set(frame.id, frame);
				}
				outputEnded.resolve();
			})().catch((readError: unknown) => {
				outputEnded.reject(readError);
			});
			await withTimeout(
				outputEnded.promise,
				EXIT_BUDGET_MS,
				"the agent did not close its output after stdin closed",
			);
			const exitCode = await withTimeout(child.exited, EXIT_BUDGET_MS, "the agent did not exit after stdin closed");
			expect(exitCode).toBe(0);

			expect(recording).toBe(false);
			expect(answers.get("start")).toMatchObject({
				success: false,
				command: "live_start",
				error: "The live session stopped while connecting.",
			});
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	}, 120_000);

	// The fixture's startup turn streams until it is aborted, so an answer read before the abort came during the turn.
	test("frames held for startup run during a turn a session_start handler started: a steer joins it", async () => {
		const temp = await TempDir.create("omp-rpc-startup-turn-");
		const child = spawnRpcAgent(temp, "startup-turn-rpc-agent.ts");
		try {
			// One waiter per frame this case reads, settled by the first frame of its key: a response
			// is keyed by its type and id, any other frame by its type alone.
			const frames = new Map<string, PromiseWithResolvers<Record<string, unknown>>>();
			const frameFor = (key: string) => {
				let waiter = frames.get(key);
				if (!waiter) {
					waiter = Promise.withResolvers<Record<string, unknown>>();
					frames.set(key, waiter);
				}
				return waiter;
			};
			const rejectWaiters = (reason: unknown) => {
				for (const waiter of frames.values()) waiter.reject(reason);
			};
			void (async () => {
				for await (const frame of readJsonl<unknown>(child.stdout as ReadableStream<Uint8Array>)) {
					if (!isRecord(frame)) continue;
					frameFor(frame.type === "response" ? `response ${String(frame.id)}` : String(frame.type)).resolve(frame);
				}
				rejectWaiters(new Error("the agent closed its output before it wrote the frame"));
			})().catch((readError: unknown) => {
				rejectWaiters(readError);
			});
			const send = async (command: Record<string, unknown>) => {
				child.stdin.write(`${JSON.stringify(command)}\n`);
				await child.stdin.flush();
			};

			await frameFor("ready").promise;
			await send({ type: "steer", message: "steer the startup turn", id: "steer" });
			const steered = await frameFor("response steer").promise;
			expect(steered).toMatchObject({ command: "steer", success: true });

			await send({ type: "get_state", id: "state" });
			const state = await frameFor("response state").promise;
			expect(state).toMatchObject({ command: "get_state", success: true, data: { isStreaming: true } });

			await send({ type: "abort", id: "abort" });
			await frameFor("agent_end").promise;
			const aborted = await frameFor("response abort").promise;
			expect(aborted).toMatchObject({ command: "abort", success: true });
			child.stdin.end();
			expect(await child.exited).toBe(0);
		} finally {
			child.kill();
			await child.exited;
			await temp.remove();
		}
	}, 60_000);
});
