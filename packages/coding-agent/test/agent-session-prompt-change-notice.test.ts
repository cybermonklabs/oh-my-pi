/**
 * A session keeps the system prompt its transcript was sent with while that prompt's cache entry is warm, so a context
 * file, a section of the appended text or a setting that changed since does not reach the system prompt until the next
 * fold. The model is told of such a change at the tail of the request instead, with one hidden notice that holds the
 * whole current prompt, also after a restart, and is told once: a later request carries the earlier notice from its
 * history and no second copy.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as loggerModule from "@oh-my-pi/pi-utils/logger";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	toolCallAnswer,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";
import { asGlobalFetch } from "./helpers/fetch-mock";

const ROLE = "You review the parser changes of this repository.";
const PROMPT_CHANGE_NOTICE = '<system-notice id="system-prompt-change">';
/** What the system prompt says with the `pragmatic` personality. */
const PRAGMATIC = "Pragmatic, direct senior engineer";
const HOUR_MS = 60 * 60_000;

/** What one process builds its prompt from. */
interface ProcessInputs {
	agentsMd: string;
	appendSystemPrompt: string;
}

/** The requests one process sent: each body exactly as it went on the wire, and parsed. */
interface ProcessRun {
	bodies: string[];
	requests: MessagesRequest[];
	sessionFile: string;
}

/** Appended operator text of two sections, `# Role` and `# Rules`, its rules section `rules`. */
function roleAndRules(rules: string): string {
	return `# Role\n${ROLE}\n\n# Rules\n${rules}`;
}

/** Each prompt-change notice the messages of `request` carry, as its whole text block, oldest first. */
function promptChangeNotices(request: MessagesRequest): string[] {
	const notices: string[] = [];
	const visit = (value: unknown): void => {
		if (typeof value === "string") {
			if (value.trimStart().startsWith(PROMPT_CHANGE_NOTICE)) notices.push(value);
		} else if (Array.isArray(value)) {
			for (const item of value) visit(item);
		} else if (typeof value === "object" && value !== null) {
			const record = value as { text?: unknown; content?: unknown };
			visit(typeof record.text === "string" ? record.text : record.content);
		}
	};
	visit(request.messages);
	return notices;
}

/** Whether `message` is a prompt-change notice. */
function isPromptChangeMessage(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === "system-prompt-change";
}

/** The real clock, read before any test moves it. */
const realNow = Date.now.bind(Date);

describe("notices of a changed system prompt", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		vi.restoreAllMocks();
	});

	function tempDir(): TempDir {
		const dir = TempDir.createSync("@pi-instruction-notice-");
		cleanups.push(() => dir.removeSync());
		return dir;
	}

	/**
	 * One process on the session file (a new session without one): runs `steps`, then exits. `reply` answers the
	 * gateway's `turn`th request; each default reply writes the one-hour cache entry, so a reopened transcript's entry
	 * is warm.
	 */
	async function runProcess(
		dir: TempDir,
		inputs: ProcessInputs,
		sessionFile: string | undefined,
		steps: (session: AgentSession, settings: Settings) => Promise<void>,
		reply: (turn: number) => Response | Promise<Response> = turn =>
			answer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" }),
	): Promise<ProcessRun> {
		const bodies: string[] = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (String(input) !== `${GATEWAY}/v1/messages`) throw new Error(`Unexpected request to ${String(input)}`);
				bodies.push(requestBodyText(init) ?? "");
				return reply(bodies.length);
			}),
		);
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const settings = Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": false });
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read"],
			appendSystemPrompt: inputs.appendSystemPrompt,
			contextFiles: [{ path: dir.join("AGENTS.md"), content: inputs.agentsMd }],
			skills: [],
		});
		try {
			await steps(session, settings);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { bodies, requests: bodies.map(body => JSON.parse(body) as MessagesRequest), sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
			fetchSpy.mockRestore();
		}
	}

	const send =
		(...prompts: string[]) =>
		async (session: AgentSession) => {
			for (const text of prompts) await session.prompt(text);
		};

	it("tells a context file changed while no process ran in the first request after the restart, and once", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			send("first"),
		);
		const resumed = await runProcess(
			dir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			live.sessionFile,
			send("second", "third"),
		);
		const again = await runProcess(
			dir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			live.sessionFile,
			send("fourth"),
		);

		const [stored] = live.requests;
		const [first, next] = resumed.requests;
		const [later] = again.requests;
		if (!stored || !first || !next || !later) throw new Error("Expected each process's requests");
		// Precondition: the resumed process keeps the transcript's prompt for its warm cache entry.
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(stored.system));
		expect(continuesCachedPrompt(stored, first)).toBe(true);
		expect(promptChangeNotices(stored)).toEqual([]);
		// The first request after the restart carries the whole new prompt, on the wire.
		const [firstBody] = resumed.bodies;
		expect(firstBody).toContain('<system-notice id=\\"system-prompt-change\\">');
		expect(firstBody).toContain("Build with ninja.");
		const notices = promptChangeNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(dir.join("AGENTS.md"));
		expect(notices[0]).toContain("Build with ninja.");
		expect(notices[0]).not.toContain("Build with make.");
		expect(notices[0]).toContain(ROLE);
		// Told once: the next request and a later restart carry the notice from the history, and no second copy.
		expect(promptChangeNotices(next)).toEqual(notices);
		expect(continuesCachedPrompt(first, next)).toBe(true);
		expect(promptChangeNotices(later)).toEqual(notices);
		expect(continuesCachedPrompt(next, later)).toBe(true);
	}, 60_000);

	it("tells a context file changed while no process ran in the first turn an extension message starts", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			send("first"),
		);
		// An extension's message starts each turn of the resumed process: no person writes.
		const resumed = await runProcess(
			dir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			live.sessionFile,
			async session => {
				for (const text of ["second", "third"]) {
					await session.sendCustomMessage(
						{ customType: "extension-message", content: text, display: true, attribution: "agent" },
						{ triggerTurn: true },
					);
					await session.waitForIdle();
				}
			},
		);

		const [stored] = live.requests;
		const [first, next] = resumed.requests;
		if (!stored || !first || !next) throw new Error("Expected both processes' requests");
		expect(continuesCachedPrompt(stored, first)).toBe(true);
		const notices = promptChangeNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Build with ninja.");
		expect(notices[0]).not.toContain("Build with make.");
		// Told once.
		expect(promptChangeNotices(next)).toEqual(notices);
	}, 60_000);

	it("tells nothing after a restart that changed nothing", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const inputs = { agentsMd: "Build with make.", appendSystemPrompt: ROLE };
		const live = await runProcess(dir, inputs, undefined, send("first"));
		const resumed = await runProcess(dir, inputs, live.sessionFile, send("second", "third"));

		const [stored] = live.requests;
		const [first, next] = resumed.requests;
		if (!stored || !first || !next) throw new Error("Expected both processes' requests");
		expect(continuesCachedPrompt(stored, first)).toBe(true);
		expect(resumed.bodies.join("")).not.toContain("system-prompt-change");
		expect(continuesCachedPrompt(first, next)).toBe(true);
	}, 60_000);

	it("tells the whole prompt when one section of the appended text changed", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: roleAndRules("Run the parser tests before each commit.") },
			undefined,
			send("first"),
		);
		const resumed = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: roleAndRules("Run the parser tests after each commit.") },
			live.sessionFile,
			send("second"),
		);

		const [stored] = live.requests;
		const [first] = resumed.requests;
		if (!stored || !first) throw new Error("Expected both processes' requests");
		expect(withoutCacheControl(first.system)).toBe(withoutCacheControl(stored.system));
		const notices = promptChangeNotices(first);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("# Rules\nRun the parser tests after each commit.");
		expect(notices[0]).not.toContain("Run the parser tests before each commit.");
		expect(notices[0]).toContain(ROLE);
		expect(notices[0]).toContain("Build with make.");
	}, 60_000);

	it("tells a file set back before a later restart with the prompt that holds it again", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const original = { agentsMd: "Build with make.", appendSystemPrompt: ROLE };
		const live = await runProcess(dir, original, undefined, send("first"));
		const changed = await runProcess(
			dir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			live.sessionFile,
			send("second"),
		);
		const reverted = await runProcess(dir, original, live.sessionFile, send("third", "fourth"));

		const [told] = changed.requests;
		const [third, fourth] = reverted.requests;
		if (!told || !third || !fourth) throw new Error("Expected the three processes' requests");
		const [changedNotice] = promptChangeNotices(told);
		expect(changedNotice).toContain("Build with ninja.");
		const notices = promptChangeNotices(third);
		expect(notices).toHaveLength(2);
		expect(notices[0]).toBe(changedNotice);
		expect(notices[1]).toContain(dir.join("AGENTS.md"));
		expect(notices[1]).toContain("Build with make.");
		expect(notices[1]).not.toContain("Build with ninja.");
		expect(continuesCachedPrompt(told, third)).toBe(true);
		expect(promptChangeNotices(fourth)).toEqual(notices);
	}, 60_000);

	it("tells nothing new once a fold puts the changed file in the system prompt", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			send("first"),
		);
		const resumed = await runProcess(
			dir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			live.sessionFile,
			async session => {
				await session.prompt("while the entry lives");
				// Past the one-hour entry's life: the next request folds the live prompt.
				vi.spyOn(Date, "now").mockImplementation(() => realNow() + 2 * HOUR_MS);
				await session.prompt("after the entry lapsed");
			},
		);

		const [kept, folded] = resumed.requests;
		if (!kept || !folded) throw new Error("Expected both requests");
		expect(promptChangeNotices(kept)).toHaveLength(1);
		const system = withoutCacheControl(folded.system);
		expect(system).toContain("Build with ninja.");
		expect(system).not.toContain("Build with make.");
		// The history keeps the notice, which agrees with the new system prompt: nothing more is told.
		expect(promptChangeNotices(folded)).toEqual(promptChangeNotices(kept));
	}, 60_000);

	it("tells a held settings change in the next request, and once", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const run = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			async (session, settings) => {
				await session.prompt("first");
				cfgPersonality.set(settings, "pragmatic");
				await session.proposeHeadRefresh();
				expect(session.headChangeHeld).toBe(true);
				await session.prompt("second");
				await session.prompt("third");
			},
		);

		const [first, second, third] = run.requests;
		if (!first || !second || !third) throw new Error("Expected three requests");
		// Precondition: the change is held for the warm cache entry.
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(first.system)).not.toContain(PRAGMATIC);
		expect(promptChangeNotices(first)).toEqual([]);
		const notices = promptChangeNotices(second);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(PRAGMATIC);
		expect(notices[0]).toContain(ROLE);
		// Told once.
		expect(promptChangeNotices(third)).toEqual(notices);
	}, 60_000);

	it("tells a settings change held during a run before the run's next model call", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const cached = { cacheWriteTokens: 100, cacheWriteTtl: "1h" } as const;
		let changeSetting: (() => Promise<void>) | undefined;
		const run = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			async (session, settings) => {
				await session.prompt("first");
				changeSetting = async () => {
					cfgPersonality.set(settings, "pragmatic");
					await session.proposeHeadRefresh();
				};
				await session.prompt("read the notes");
			},
			async turn => {
				if (turn !== 2) return answer(turn, cached);
				// The setting changes while the run waits for this reply, which calls a tool: the run goes on.
				await changeSetting?.();
				return toolCallAnswer(turn, "read", { i: "read the notes", path: "notes.md" }, cached);
			},
		);

		const [first, asked, step] = run.requests;
		if (!first || !asked || !step) throw new Error("Expected three requests");
		// Precondition: the change is held for the warm cache entry, through the run's next step.
		expect(withoutCacheControl(step.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(first.system)).not.toContain(PRAGMATIC);
		expect(promptChangeNotices(asked)).toEqual([]);
		const notices = promptChangeNotices(step);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(PRAGMATIC);
		expect(notices[0]).toContain(ROLE);
		expect(continuesCachedPrompt(asked, step)).toBe(true);
	}, 60_000);

	it("keeps a prepared notice for the run's next step while a later refresh renders its own", async () => {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const cached = { cacheWriteTokens: 100, cacheWriteTtl: "1h" } as const;
		// A setting change proposes a head refresh of its own after the caller's. Hold that second refresh's notice
		// render open until the run's step boundary has taken its notices.
		const time = loggerModule.time as (
			op: string,
			fn: (...args: unknown[]) => unknown,
			...args: unknown[]
		) => unknown;
		let holding = false;
		let held = 0;
		let releasedAtStep = false;
		const step = Promise.withResolvers<void>();
		const holdStarted = Promise.withResolvers<void>();
		vi.spyOn(loggerModule, "time").mockImplementation(((op: string, fn: (...args: unknown[]) => unknown, ...args) => {
			const render = op === "resolveActiveRepoContext" && new Error().stack?.includes("renderPromptChangeNotice");
			if (holding && held === 0 && render) {
				held++;
				holdStarted.resolve();
				return step.promise.then(() => time(op, fn, ...args));
			}
			return time(op, fn, ...args);
		}) as typeof loggerModule.time);
		let changeSetting: (() => Promise<void>) | undefined;
		const run = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			async (session, settings) => {
				await session.prompt("first");
				// The step boundary drains the yield queue, then takes the step notices in the same synchronous pass:
				// releasing the render here lets it finish only after that pass.
				const drainLazy = session.yieldQueue.drainLazy.bind(session.yieldQueue);
				vi.spyOn(session.yieldQueue, "drainLazy").mockImplementation(() => {
					if (held === 1 && !releasedAtStep) {
						releasedAtStep = true;
						step.resolve();
					}
					return drainLazy();
				});
				changeSetting = async () => {
					cfgPersonality.set(settings, "pragmatic");
					await session.proposeHeadRefresh();
					holding = true;
				};
				await session.prompt("read the notes");
				await session.prompt("after the run");
			},
			async turn => {
				if (turn !== 2) return answer(turn, cached);
				await changeSetting?.();
				// The tool call, and so the step, comes once the second refresh holds its render open.
				await holdStarted.promise;
				return toolCallAnswer(turn, "read", { i: "read the notes", path: "notes.md" }, cached);
			},
		);

		// Precondition: the second refresh was rendering its notice when the step took its notices.
		expect(held).toBe(1);
		expect(releasedAtStep).toBe(true);
		const [, asked, stepRequest, after] = run.requests;
		if (!asked || !stepRequest || !after) throw new Error("Expected four requests");
		expect(promptChangeNotices(asked)).toEqual([]);
		const notices = promptChangeNotices(stepRequest);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(PRAGMATIC);
		// Told once: the next turn carries it from the history, and the second render prepared no copy.
		expect(promptChangeNotices(after)).toEqual(notices);
	}, 60_000);

	/** The first process runs with `make`; the resumed one, on the same file, with `ninja` and runs `steps`. */
	async function restartWithNewRules(
		steps: (session: AgentSession) => Promise<void>,
	): Promise<{ stored: MessagesRequest; resumed: MessagesRequest[] }> {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			undefined,
			send("first"),
		);
		const resumed = await runProcess(
			dir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			live.sessionFile,
			steps,
		);
		const [stored] = live.requests;
		if (!stored) throw new Error("Expected the first process's request");
		return { stored, resumed: resumed.requests };
	}

	/** The resumed requests tell the new rules in the first one, and the later ones carry that notice, not a copy. */
	function expectToldOnce(stored: MessagesRequest, resumed: MessagesRequest[], count: number): void {
		// Each request's count of notices: one in the first, the same one carried by the later ones.
		expect(resumed.map(request => promptChangeNotices(request).length)).toEqual(Array(count).fill(1));
		const [first, ...later] = resumed;
		if (!first) throw new Error("Expected a request after the restart");
		expect(continuesCachedPrompt(stored, first)).toBe(true);
		const notices = promptChangeNotices(first);
		expect(notices[0]).toContain("Build with ninja.");
		expect(notices[0]).not.toContain("Build with make.");
		for (const request of later) expect(promptChangeNotices(request)).toEqual(notices);
	}

	it("tells a context file changed while no process ran in the first turn another agent's message starts", async () => {
		const { stored, resumed } = await restartWithNewRules(async session => {
			for (const [id, body] of [
				["m1", "second"],
				["m2", "third"],
			] as const) {
				// The wake turn starts once the idle delivery window closes, after the delivery returns.
				const ended = Promise.withResolvers<void>();
				const unsubscribe = session.subscribe(event => {
					if (event.type === "agent_end") ended.resolve();
				});
				try {
					await session.deliverIrcMessage({ id, from: "Peer", to: "Main", body, ts: Date.now() });
					await ended.promise;
				} finally {
					unsubscribe();
				}
				await session.waitForIdle();
			}
		});
		expectToldOnce(stored, resumed, 2);
	}, 60_000);

	it("tells a context file changed while no process ran in the first turn a background result starts", async () => {
		const { stored, resumed } = await restartWithNewRules(async session => {
			const remove = session.yieldQueue.register<string>("test-job-result", {
				build: results => ({
					role: "custom",
					customType: "test-job-result",
					content: results.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			try {
				await session.yieldQueue.enqueueWithReceipt("test-job-result", "The build finished.");
				await session.waitForIdle();
			} finally {
				remove();
			}
			await session.prompt("third");
		});
		expectToldOnce(stored, resumed, 2);
	}, 60_000);

	it("tells a held prompt change once when another run takes the agent from the turn that took it", async () => {
		const { resumed } = await restartWithNewRules(async session => {
			const prepared = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const streaming = Promise.withResolvers<void>();
			const answering = Promise.withResolvers<void>();
			vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
				prepared.resolve();
				await release.promise;
				return false;
			});
			const removeHook = session.agent.addBeforeModelCallHook(async () => {
				streaming.resolve();
				await answering.promise;
			});
			const woken = session.sendCustomMessage(
				{ customType: "extension-message", content: "second", display: true, attribution: "agent" },
				{ triggerTurn: true },
			);
			await prepared.promise;
			const other = session.agent.prompt({ role: "user", content: "other run", timestamp: Date.now() });
			await streaming.promise;
			release.resolve();
			expect(await woken).toBe(false);
			removeHook();
			answering.resolve();
			await other;
			await session.waitForIdle();
			await session.prompt("third");
		});
		const counts = resumed.map(request => promptChangeNotices(request).length);
		expect(counts.at(-1), `notices per request: ${counts.join(", ")}`).toBe(1);
		const told = counts.indexOf(1);
		expect(counts).toEqual([...Array(told).fill(0), ...Array(counts.length - told).fill(1)]);
		expect(promptChangeNotices(resumed.at(-1)!)[0]).toContain("Build with ninja.");
	}, 60_000);

	it("tells the next prompt a held prompt change that a prompt which never claimed its run took", async () => {
		const { stored, resumed } = await restartWithNewRules(async session => {
			vi.spyOn(session.agent, "prompt").mockImplementationOnce(async () => {
				throw new Error("provider rejected the request");
			});
			await session.prompt("second").catch(() => undefined);
			await session.waitForIdle();
			await session.prompt("third");
		});
		expectToldOnce(stored, resumed, 1);
	}, 60_000);

	/**
	 * Queues another agent's message and runs its batch, then stops the run once the batch's request holds the
	 * prompt-change notice, before that request goes out: the core puts the batch back and drops what the batch's
	 * preparation added, the notice with it. Then empties the queues.
	 */
	async function stopQueuedBatchBeforeItsRequest(session: AgentSession): Promise<void> {
		let stopped = false;
		const removeHook = session.agent.addBeforeModelCallHook((_signal, context) => {
			if (stopped || !context.messages.some(isPromptChangeMessage)) return;
			stopped = true;
			session.agent.abort();
		});
		try {
			session.agent.followUp({
				role: "custom",
				customType: "extension-message",
				content: "queued opener",
				attribution: "agent",
				display: true,
				timestamp: Date.now(),
			});
			await session.agent.continue(undefined, { queuedOnly: true });
		} finally {
			removeHook();
		}
		// Precondition: the batch took the notice, and the stop dropped it with the batch.
		expect(stopped).toBe(true);
		expect(session.agent.state.messages.some(isPromptChangeMessage)).toBe(false);
		session.agent.replaceQueues([], []);
		await session.waitForIdle();
	}

	it("tells the next turn a held prompt change that a queued batch took and dropped when its run stopped", async () => {
		const { stored, resumed } = await restartWithNewRules(async session => {
			await stopQueuedBatchBeforeItsRequest(session);
			await session.prompt("third");
		});
		expectToldOnce(stored, resumed, 1);
	}, 60_000);

	/**
	 * Two transcripts sent with the same prompt; a third process resumes the first with new rules, runs `steps` on it,
	 * then switches to the second and prompts. Returns the second transcript's stored request, and what the third
	 * process sent before and after the switch.
	 */
	async function switchToSameHead(
		steps: (session: AgentSession) => Promise<void>,
	): Promise<{ stored: MessagesRequest; before: MessagesRequest[]; after: MessagesRequest[] }> {
		const dir = tempDir();
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const original = { agentsMd: "Build with make.", appendSystemPrompt: ROLE };
		const source = await runProcess(dir, original, undefined, send("first source"));
		const target = await runProcess(dir, original, undefined, send("first target"));
		const resumed = await runProcess(
			dir,
			{ ...original, agentsMd: "Build with ninja." },
			source.sessionFile,
			async session => {
				await steps(session);
				expect(await session.switchSession(target.sessionFile)).toBe(true);
				// Precondition: the second transcript holds the change too, so its next request tells it.
				expect(session.headChangeHeld).toBe(true);
				await session.prompt("second target");
			},
		);
		const [stored] = target.requests;
		if (!stored) throw new Error("Expected the second transcript's request");
		// The second transcript's requests are those that continue its stored one.
		const after = resumed.requests.filter(request => continuesCachedPrompt(stored, request));
		const before = resumed.requests.filter(request => !after.includes(request));
		return { stored, before, after };
	}

	it("tells another transcript with the same prompt its notice after a queued batch here dropped one", async () => {
		const { stored, before, after } = await switchToSameHead(stopQueuedBatchBeforeItsRequest);
		expect(before).toEqual([]);
		expectToldOnce(stored, after, 1);
	}, 60_000);

	it("tells another transcript with the same prompt its notice after this one told its own", async () => {
		const { stored, before, after } = await switchToSameHead(async session => {
			await session.prompt("second source");
		});
		// Precondition: the first transcript told the change in its own request.
		expect(before.map(request => promptChangeNotices(request).length)).toEqual([1]);
		expectToldOnce(stored, after, 1);
	}, 60_000);

	it("starts a background result's turn before a later window's peer message while that turn renders its notice", async () => {
		const { resumed } = await restartWithNewRules(async session => {
			// Told here: the later turns render the notice again, and find nothing new to tell.
			await session.prompt("second");
			const time = loggerModule.time as (
				op: string,
				fn: (...args: unknown[]) => unknown,
				...args: unknown[]
			) => unknown;
			const rendering = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = false;
			vi.spyOn(loggerModule, "time").mockImplementation(((
				op: string,
				fn: (...args: unknown[]) => unknown,
				...args
			) => {
				const render = op === "resolveActiveRepoContext" && new Error().stack?.includes("renderPromptChangeNotice");
				if (!held && render) {
					held = true;
					rendering.resolve();
					return release.promise.then(() => time(op, fn, ...args));
				}
				return time(op, fn, ...args);
			}) as typeof loggerModule.time);
			const remove = session.yieldQueue.register<string>("test-job-result", {
				build: results => ({
					role: "custom",
					customType: "test-job-result",
					content: results.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			const receipt = session.yieldQueue.enqueueWithReceipt("test-job-result", "RESULT_OF_THE_FIRST_WINDOW");
			try {
				// The result's window closed, and its turn renders the notice.
				await Promise.race([
					rendering.promise,
					Bun.sleep(10_000).then(() => {
						throw new Error("The result's turn rendered no notice");
					}),
				]);
				await session.deliverIrcMessage({
					id: "m1",
					from: "Peer",
					to: "Main",
					body: "PEER_MESSAGE_OF_A_LATER_WINDOW",
					ts: Date.now(),
				});
				// The peer's window closes about a second later, while the render is held. A wake that claims the
				// session then shows at once; without one, wait out twice the window.
				const until = performance.now() + 2_000;
				while (!session.isStreaming && performance.now() < until) await Bun.sleep(10);
				// Precondition: no turn started while the render was held.
				expect(session.agent.state.isStreaming).toBe(false);
			} finally {
				release.resolve();
				await receipt;
				await session.waitForIdle();
				remove();
			}
		});
		const delivered = JSON.stringify(resumed.slice(1).map(request => request.messages));
		expect(delivered).toContain("RESULT_OF_THE_FIRST_WINDOW");
		expect(delivered).toContain("PEER_MESSAGE_OF_A_LATER_WINDOW");
		expect(delivered.indexOf("RESULT_OF_THE_FIRST_WINDOW")).toBeLessThan(
			delivered.indexOf("PEER_MESSAGE_OF_A_LATER_WINDOW"),
		);
	}, 30_000);
});
