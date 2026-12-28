/**
 * Startup consolidation can write a new memory summary after a session's first prompt build. The session takes it
 * only while no request has bound the prompt (no reply, no captured prompt, no prompt in flight) and, in a transcript
 * that held messages when the startup began, only once it holds none; otherwise the summary, its `memory-snapshot`
 * record and the advisors' copy all wait for the next session. Each case drives the real startup of a real SDK session
 * and forces one interleaving with the first request through explicit signals.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { buildMemoryToolDeveloperInstructions, getMemoryRoot } from "@oh-my-pi/pi-coding-agent/memories";
import {
	renderMemoryInstructions,
	viewMemoryInstructions,
} from "@oh-my-pi/pi-coding-agent/memory-backend/instructions";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionReducer, SessionReducerWindowCache } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { promptRecordsReducer, SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";
import { assistant, user } from "./session/resume-tail-fixture";

const SUMMARY = "STARTUP-ADOPTION-SUMMARY guidance";
const OVERRIDE = "STARTUP-ADOPTION-TURN-OVERRIDE";
const BRANCH_DOWN = "Session branch is unavailable";
const TOOLS_DOWN = "Session tools are unavailable";
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
/** A model that binds signed thinking to the prompt, on which a bound prompt holds a settings change. */
const bindingModel = getBundledModel("anthropic", "claude-sonnet-5-5");

const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
const realStart = localBackend.start;
const realRefresh = AgentSession.prototype.refreshBaseSystemPrompt;
const realMutation = AgentSession.prototype.runToolRegistryMutation;
const realRecordPrimaryModelCall = SessionTools.prototype.recordPrimaryModelCall;
const realToolsRefresh = SessionTools.prototype.refreshBaseSystemPrompt;
const realHoldToolDeclarationChange = SessionTools.prototype.holdToolDeclarationChange;
const realSetAdvisorMemory = SessionAdvisors.prototype.setMemoryPrompt;

afterEach(() => {
	vi.restoreAllMocks();
});

interface FixtureOptions {
	settings?: Record<string, unknown>;
	systemPrompt?: string[] | (() => string[]);
	appendSystemPrompt?: string;
	extensions?: ExtensionFactory[];
	reply?: MockResponse;
	/** A session file to resume instead of starting a new session. */
	resume?: string;
	model?: typeof model;
	/** The tools the session starts with; none by default. */
	toolNames?: string[];
}

interface Fixture {
	agentDir: string;
	cwd: string;
	manager: SessionManager;
	session: AgentSession;
	/** Each primary request's system prompt, as sent. */
	prompts: string[];
	/** Every memory block handed to the advisors. */
	advisorMemory: (string | undefined)[];
	/** Awaited by the request at `index` after it was sent, before its reply. */
	beforeReply?: (index: number) => Promise<void>;
	/** Runs the local memory startup the SDK asked for, with the SDK's options. */
	startStartup(): void;
	/** Resolves once that startup ended. */
	startupEnded: Promise<void>;
	dispose(): Promise<void>;
}

async function fixture(dir: TempDir, options: FixtureOptions = {}): Promise<Fixture> {
	const agentDir = dir.join("agent");
	const cwd = dir.join("project");
	await fs.mkdir(cwd, { recursive: true });
	const sessionDir = dir.join("sessions");
	const manager = options.resume
		? await SessionManager.open(options.resume, sessionDir)
		: SessionManager.create(cwd, sessionDir);
	await manager.ensureOnDisk();
	const settings = Settings.isolated({
		"memory.backend": "local",
		"compaction.enabled": false,
		"marketplace.autoUpdate": "off",
		"task.enableLsp": false,
		"autolearn.enabled": false,
		...options.settings,
	});
	const sessionModel = options.model ?? model;
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const prompts: string[] = [];
	const advisorMemory: (string | undefined)[] = [];
	// Replies name the session's model, as a provider's do: the session reads its prompt cache's warmth from them.
	const mock = createMockModel({
		id: sessionModel.id,
		provider: sessionModel.provider,
		handler: options.reply ?? { content: [{ type: "text", text: "ok" }] },
	});
	const hooks: { beforeReply?: (index: number) => Promise<void> } = {};
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slow) =>
		realStreamFactory(
			streamSettings,
			async (streamModel, context, streamOptions) => {
				const index = prompts.push((context.systemPrompt ?? []).join("\n")) - 1;
				await hooks.beforeReply?.(index);
				return mock.stream(streamModel, context, streamOptions);
			},
			slow,
		),
	);
	let deferred: Parameters<typeof localBackend.start>[0] | undefined;
	vi.spyOn(localBackend, "start").mockImplementation(startOptions => {
		deferred = startOptions;
	});
	vi.spyOn(SessionAdvisors.prototype, "setMemoryPrompt").mockImplementation(function (
		this: SessionAdvisors,
		memoryPrompt: string | undefined,
	) {
		advisorMemory.push(memoryPrompt);
		realSetAdvisorMemory.call(this, memoryPrompt);
	});
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage: auth,
		model: sessionModel,
		settings,
		sessionManager: manager,
		toolNames: options.toolNames ?? [],
		...LEAN_STARTUP,
		rules: [],
		systemPrompt: options.systemPrompt,
		appendSystemPrompt: options.appendSystemPrompt,
		extensions: options.extensions,
	});
	await session.settleMemoryBackend();
	const ended = Promise.withResolvers<void>();
	const endLocalMemoryStartup = session.endLocalMemoryStartup.bind(session);
	vi.spyOn(session, "endLocalMemoryStartup").mockImplementation(signal => {
		endLocalMemoryStartup(signal);
		ended.resolve();
	});
	return {
		agentDir,
		cwd,
		manager,
		session,
		prompts,
		advisorMemory,
		set beforeReply(hold: ((index: number) => Promise<void>) | undefined) {
			hooks.beforeReply = hold;
		},
		get beforeReply() {
			return hooks.beforeReply;
		},
		startStartup() {
			if (!deferred) throw new Error("The SDK asked for no local memory startup");
			realStart.call(localBackend, deferred);
		},
		startupEnded: ended.promise,
		async dispose() {
			try {
				await session.dispose();
			} finally {
				auth.close();
			}
		},
	};
}

function writeSummary(f: Fixture): Promise<number> {
	return Bun.write(path.join(getMemoryRoot(f.agentDir, f.cwd), "memory_summary.md"), SUMMARY);
}

/** The memory block the session's next prompt build reads. */
function sessionMemory(f: Fixture): Promise<string | undefined> {
	return buildMemoryToolDeveloperInstructions(f.agentDir, f.cwd, f.session.settings, f.session);
}

/** The `memory-snapshot` records on the session's branch, which a resumed process reads first. */
function snapshotRecords(f: Fixture): string {
	return JSON.stringify(
		f.manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === "memory-snapshot"),
	);
}

/** The memory block a process that resumes the session file builds its first prompt with. */
async function resumedMemory(f: Fixture): Promise<string | undefined> {
	const file = f.manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	await f.manager.flush();
	const resumed = await SessionManager.open(file, f.manager.getSessionDir());
	try {
		return await buildMemoryToolDeveloperInstructions(
			f.agentDir,
			f.cwd,
			Settings.isolated({ "memory.backend": "local" }),
			{ sessionManager: resumed },
		);
	} finally {
		await resumed.close();
	}
}

/** Whether `step` resolved before the startup ended without it. */
function reachedBeforeEnd(step: Promise<void>, f: Fixture): Promise<boolean> {
	return Promise.race([step.then(() => true), f.startupEnded.then(() => false)]);
}

/** Resolves when a primary request captures the prompt for its model call. */
function promptCaptured(): Promise<void> {
	const captured = Promise.withResolvers<void>();
	vi.spyOn(SessionTools.prototype, "recordPrimaryModelCall").mockImplementation(function (
		this: SessionTools,
		prompt: string[],
	) {
		const switches = realRecordPrimaryModelCall.call(this, prompt);
		captured.resolve();
		return switches;
	});
	return captured.promise;
}

/**
 * Holds the startup's adoption step until `release()` resolves: its registry mutation, or its prompt rebuild where the
 * startup rebuilds the prompt directly. `settled` resolves once the step finished. Calls from anywhere but the memory
 * startup pass.
 */
function holdAdoptionStep(f: Fixture, release: () => Promise<void>) {
	const reached = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<void>();
	let seen = false;
	const hold = <T>(step: () => Promise<T>): Promise<T> => {
		if (seen || !new Error().stack?.includes("/memories/index.ts")) return step();
		seen = true;
		reached.resolve();
		return (async () => {
			await release();
			try {
				return await step();
			} finally {
				settled.resolve();
			}
		})();
	};
	vi.spyOn(f.session, "runToolRegistryMutation").mockImplementation(function <T>(
		mutation: () => Promise<T>,
		signal?: AbortSignal,
	) {
		return hold(() => realMutation.call(f.session, mutation, signal) as Promise<T>);
	});
	vi.spyOn(f.session, "refreshBaseSystemPrompt").mockImplementation((...args) =>
		hold(() => realRefresh.apply(f.session, args)),
	);
	return { reached: reached.promise, settled: settled.promise };
}

/** Holds the session's next request in its before-model hook, before it reads the prompt, until `release()`. */
function holdNextRequest(f: Fixture, release: () => Promise<unknown>): Promise<void> {
	const reached = Promise.withResolvers<void>();
	let seen = false;
	f.session.agent.addBeforeModelCallHook(async () => {
		if (seen) return;
		seen = true;
		reached.resolve();
		await release();
	});
	return reached.promise;
}

/** Holds the first render of `backend`'s memory block that carries `marker` until `release`, once it read it. */
function holdRenderOf(backend: MemoryBackend, marker: string, release: Promise<void>): Promise<void> {
	const reached = Promise.withResolvers<void>();
	const build = backend.buildDeveloperInstructions;
	let seen = false;
	vi.spyOn(backend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
		const instructions = await build.apply(backend, args);
		if (!seen && renderMemoryInstructions(instructions, { toolRefs: {} })?.includes(marker)) {
			seen = true;
			reached.resolve();
			await release;
		}
		return instructions;
	});
	return reached.promise;
}

/** The session's tool state, taken from its next prompt rebuild: the committed base is read off it. */
function nextRefreshTools(): { tools?: SessionTools } {
	const seen: { tools?: SessionTools } = {};
	vi.spyOn(SessionTools.prototype, "refreshBaseSystemPrompt").mockImplementation(function (
		this: SessionTools,
		...args
	) {
		seen.tools = this;
		return realToolsRefresh.apply(this, args);
	});
	return seen;
}

/** The summary reached nothing: no later request, the session's memory, its records, a resumed process or the advisors. */
async function expectNotAdopted(f: Fixture): Promise<void> {
	await f.session.prompt("second");
	await f.session.refreshBaseSystemPrompt();
	await f.session.prompt("third");
	expect(f.prompts).toHaveLength(3);
	expect(f.prompts[0]).not.toContain(SUMMARY);
	expect(f.prompts[1]).toBe(f.prompts[0]);
	expect(f.prompts[2]).toBe(f.prompts[0]);
	expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
	expect(snapshotRecords(f)).not.toContain(SUMMARY);
	expect((await resumedMemory(f)) ?? "").not.toContain(SUMMARY);
	expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
}

describe("startup memory adoption", () => {
	// Failure mode: the first request captures the prompt while the startup's rebuild renders the new summary; the
	// commit then lands, so the second request sends a different prompt than the first.
	it("keeps the summary out of a session whose first request captured the prompt during the adoption", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const captured = promptCaptured();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, captured);
			const atRequest = holdNextRequest(f, () => Promise.race([summaryRead, step.settled]));
			const step = holdAdoptionStep(f, () => atRequest);
			f.beforeReply = async index => {
				if (index === 0) await step.settled;
			};
			f.startStartup();
			expect(await reachedBeforeEnd(step.reached, f)).toBe(true);
			await f.session.prompt("first");
			await f.startupEnded;
			await expectNotAdopted(f);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the startup reaches its adoption only after the first request captured the prompt, and still
	// commits the summary into the prompt the next request sends.
	it("keeps the summary out of a session whose first request captured the prompt before the adoption", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const captured = promptCaptured();
			const step = holdAdoptionStep(f, () => captured);
			f.beforeReply = async index => {
				if (index === 0) await step.settled;
			};
			f.startStartup();
			expect(await reachedBeforeEnd(step.reached, f)).toBe(true);
			await f.session.prompt("first");
			await f.startupEnded;
			await expectNotAdopted(f);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a turn's `before_agent_start` override is built on the old prompt before the request captures it;
	// the adoption then replaces the base, so the next turn's override carries the summary the first one lacked.
	it("keeps the summary out of a turn whose prompt override was installed before the adoption", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const override: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => ({ systemPrompt: [...event.systemPrompt, OVERRIDE] }));
		};
		const f = await fixture(dir, { extensions: [override] });
		try {
			await writeSummary(f);
			const atRequest = holdNextRequest(f, () => step.settled);
			const step = holdAdoptionStep(f, () => atRequest);
			f.startStartup();
			expect(await reachedBeforeEnd(step.reached, f)).toBe(true);
			await f.session.prompt("first");
			await f.startupEnded;
			await f.session.prompt("second");
			expect(f.prompts).toHaveLength(2);
			expect(f.prompts[0]).toContain(OVERRIDE);
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect(f.prompts[1]).toBe(f.prompts[0]);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a message in the transcript is taken for a bound prompt, so a new session no request has used yet
	// keeps its old memory although nothing was sent with it.
	it("adopts the summary into a new session whose transcript holds a message no request has sent", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			// The startup holds in its consolidation until an extension posted a note to the new session.
			const storage = f.manager.getStorage();
			const noted = Promise.withResolvers<void>();
			const consolidating = Promise.withResolvers<void>();
			storage.refresh = async () => {
				consolidating.resolve();
				await noted.promise;
			};
			try {
				f.startStartup();
				await consolidating.promise;
				await f.session.sendCustomMessage({
					customType: "startup-note",
					content: "A note an extension posted at startup.",
					display: true,
				});
				expect(f.session.agent.state.messages).toHaveLength(1);
				noted.resolve();
				await f.startupEnded;
			} finally {
				delete storage.refresh;
			}
			await f.session.prompt("first");
			expect(f.prompts[0]).toContain(SUMMARY);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await resumedMemory(f)).toContain(SUMMARY);
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: memory is switched off while the adoption renders; the startup's record and cache entry were
	// already written, so a resumed process, or the next build of this session, brings the summary back.
	it("leaves nothing of a summary whose adoption a switch of the memory backend to off cancelled", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			cfgMemoryBackend.override(f.session.settings, "off");
			release.resolve();
			await f.startupEnded;
			await f.session.settleMemoryBackend();
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect((await resumedMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a host's fixed system prompt renders the same array again, so a publication detected by a changed
	// prompt array never happens: the advisors and the record never get the adopted summary.
	it("publishes an adopted summary to the advisors and the record of a session with a fixed system prompt", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir, { systemPrompt: ["Fixed host prompt."] });
		try {
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			// A later rebuild for anything else keeps it.
			await f.session.refreshBaseSystemPrompt();
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the adoption puts the summary in the session's memory cache before its rebuild commits, so
	// `/memory view`, which reads that cache, shows a summary the prompt may never carry.
	it("keeps the summary out of the memory view until the adoption commits", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			// The read `/memory view` makes, while the adoption's rebuild renders.
			const duringRender = await viewMemoryInstructions(
				localBackend,
				f.agentDir,
				f.cwd,
				f.session.settings,
				f.session,
			);
			release.resolve();
			await f.startupEnded;
			expect(duringRender ?? "").not.toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			await f.session.prompt("first");
			expect(f.prompts[0]).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the snapshot record is appended after the prompt started to change; when the append throws (a
	// session file frozen for a project move), the prompt, the committed base, the cache or the advisors move without
	// it.
	it("adopts nothing of a summary whose snapshot record cannot be written", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const append = f.manager.appendCustomEntry.bind(f.manager);
			vi.spyOn(f.manager, "appendCustomEntry").mockImplementation((customType, data) => {
				if (customType === "memory-snapshot" && JSON.stringify(data ?? null).includes(SUMMARY)) {
					throw new Error("Writer is frozen for a project move");
				}
				return append(customType, data);
			});
			const refresh = nextRefreshTools();
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			const promptBefore = f.session.agent.state.systemPrompt;
			const baseBefore = refresh.tools?.basePromptState;
			expect(baseBefore).toBeDefined();
			release.resolve();
			await f.startupEnded;
			expect(f.session.agent.state.systemPrompt).toBe(promptBefore);
			expect(refresh.tools?.basePromptState).toEqual(baseBefore);
			await f.session.prompt("first");
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: `/memory clear` runs while the adoption renders; the adoption then commits the summary it read
	// before the clear, after the clear's empty record, and the clear's own rebuild puts it back in the prompt.
	it("keeps a memory clear that ran while the adoption rendered", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			// What `/memory clear` does: clear the backend's memory, then withdraw its recall and rebuild the prompt.
			await localBackend.clear(f.agentDir, f.cwd, f.session);
			const clearRebuild = f.session.withdrawMemoryRecall();
			release.resolve();
			await f.startupEnded;
			await clearRebuild;
			await f.session.prompt("first");
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect((await resumedMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.at(-1) ?? "").not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the commit reads the branch's stored prompts for the listing it records after it published; when
	// that read throws (a session store that fails), the record, cache entry, advisor block and prompt are published
	// while the committed base keeps the old listing.
	it("adopts nothing of a summary whose prompt commit cannot read the branch", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir, { systemPrompt: ["Fixed host prompt."] });
		try {
			await writeSummary(f);
			const warn = vi.spyOn(logger, "warn");
			const refresh = nextRefreshTools();
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			const promptBefore = f.session.agent.state.systemPrompt;
			const baseBefore = refresh.tools?.basePromptState;
			expect(baseBefore).toBeDefined();
			let failing = true;
			const readReducer = f.manager.readReducer.bind(f.manager);
			const readUnlessFailing: typeof f.manager.readReducer = <State, Answer, Query>(
				reducer: SessionReducer<State, Answer, Query>,
				query?: Query,
				now?: number,
				cache?: SessionReducerWindowCache,
			): Answer => {
				if (failing && reducer.id === promptRecordsReducer.id) throw new Error(BRANCH_DOWN);
				return readReducer(reducer, query as Query, now, cache);
			};
			vi.spyOn(f.manager, "readReducer").mockImplementation(readUnlessFailing);
			release.resolve();
			await f.startupEnded;
			failing = false;
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
			expect(f.session.agent.state.systemPrompt).toBe(promptBefore);
			expect(refresh.tools?.basePromptState).toEqual(baseBefore);
			// The error ends the startup, as it did when the startup wrote the summary at once.
			expect(warn).toHaveBeenCalledWith("Memory startup failed", { error: `Error: ${BRANCH_DOWN}` });
			// The failure ends only the startup: the session answers its next prompt with the prompt it had.
			await f.session.prompt("first");
			expect(f.prompts).toEqual([promptBefore.join("\n")]);
			expect(f.session.agent.state.messages.at(-1)?.role).toBe("assistant");
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the commit publishes the caller's record before it has read all that it records itself; when one of
	// those reads then throws, the record and the cache entry hold a summary the prompt and the advisors lack.
	it("adopts nothing of a summary whose prompt commit fails in its own reads", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const warn = vi.spyOn(logger, "warn");
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			const { state } = f.session.agent;
			const promptBefore = state.systemPrompt;
			// The commit reads the tools whose schemas it marks stale.
			let tools = state.tools;
			let failed = false;
			Object.defineProperty(state, "tools", {
				configurable: true,
				enumerable: true,
				get() {
					if (!failed && new Error().stack?.includes("at commit (")) {
						failed = true;
						throw new Error(TOOLS_DOWN);
					}
					return tools;
				},
				set(next: typeof tools) {
					tools = next;
				},
			});
			release.resolve();
			await f.startupEnded;
			expect(failed).toBe(true);
			expect(warn).toHaveBeenCalledWith("Memory startup failed", { error: `Error: ${TOOLS_DOWN}` });
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
			expect(state.systemPrompt).toBe(promptBefore);
			await f.session.prompt("first");
			expect(f.prompts).toEqual([promptBefore.join("\n")]);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: only a reply or a prompt captured right now counts as binding the prompt, so a transcript whose
	// request went out before the process ended, and whose reply never came, takes a summary that request did not carry.
	it("keeps the summary out of a resumed transcript whose request was sent but got no reply", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const first = await fixture(dir);
		let file: string | undefined;
		try {
			await first.session.prompt("first");
			file = first.manager.getSessionFile();
			await first.manager.flush();
		} finally {
			await first.dispose();
		}
		if (!file) throw new Error("Expected a persisted session file");
		// The process ended after the request was sent, before its reply was recorded.
		const lines = (await Bun.file(file).text()).split("\n");
		const reply = lines.findIndex(line => line.includes('"role":"assistant"'));
		expect(reply).toBeGreaterThan(0);
		await Bun.write(file, `${lines.slice(0, reply).join("\n")}\n`);
		vi.restoreAllMocks();
		const f = await fixture(dir, { resume: file });
		try {
			expect(f.session.agent.state.messages.map(message => message.role)).toEqual(["user"]);
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			await f.session.prompt("second");
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});
});

describe("a settings change's prompt rebuild", () => {
	// Failure mode: a settings change rebuilds the prompt while nothing binds it, and the first request captures the
	// prompt during that render; the rebuild commits anyway, so the second request, which reads the cache entry the
	// first one wrote, sends a different prompt instead of holding the change as a bound prompt does.
	it("holds a change whose rebuild a request captured the prompt during", async () => {
		using dir = TempDir.createSync("@settings-rebuild-window-");
		const f = await fixture(dir, {
			model: bindingModel,
			reply: { content: [{ type: "text", text: "ok" }], usage: { cacheWrite: 1000 } },
		});
		try {
			const captured = promptCaptured();
			// Held after the change's render read the session's memory, until the first request captured the prompt.
			const reached = Promise.withResolvers<void>();
			const build = localBackend.buildDeveloperInstructions;
			let seen = false;
			vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
				const instructions = await build.apply(localBackend, args);
				if (!seen) {
					seen = true;
					reached.resolve();
					await captured;
				}
				return instructions;
			});
			const rebuilt = Promise.withResolvers<void>();
			let first = true;
			vi.spyOn(SessionTools.prototype, "refreshBaseSystemPrompt").mockImplementation(function (
				this: SessionTools,
				...args
			) {
				const own = first;
				first = false;
				return realToolsRefresh.apply(this, args).finally(() => {
					if (own) rebuilt.resolve();
				});
			});
			// The personality text lies outside the instruction sections a bound prompt keeps a change of as a notice.
			cfgPersonality.set(f.session.settings, "pragmatic");
			await reached.promise;
			await f.session.prompt("first");
			await rebuilt.promise;
			await f.session.prompt("second");
			expect(f.prompts).toHaveLength(2);
			expect(f.prompts[1]).toBe(f.prompts[0]);
			expect(f.session.withholdsPromptChange).toBe(true);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a setting no prompt input's listener rebuilds the prompt for (`tools.maxTimeout`, which the inline
	// `bash` descriptor renders) rebuilds an unbound prompt without its settings change; the first request captures the
	// prompt during that render, and the rebuild commits anyway, so the second request sends a different prompt.
	it("holds a tool-definition setting change whose rebuild a request captured the prompt during", async () => {
		using dir = TempDir.createSync("@settings-rebuild-window-");
		const f = await fixture(dir, {
			model: bindingModel,
			reply: { content: [{ type: "text", text: "ok" }], usage: { cacheWrite: 1000 } },
			toolNames: ["bash"],
			settings: { inlineToolDescriptors: "on" },
		});
		try {
			const captured = promptCaptured();
			// Held after the change's render read the session's memory, until the first request captured the prompt.
			const reached = Promise.withResolvers<void>();
			const build = localBackend.buildDeveloperInstructions;
			let seen = false;
			vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
				const instructions = await build.apply(localBackend, args);
				if (!seen) {
					seen = true;
					reached.resolve();
					await captured;
				}
				return instructions;
			});
			cfgToolsMaxTimeout.set(f.session.settings, 30);
			await reached.promise;
			await f.session.prompt("first");
			await f.session.runToolRegistryMutation(async () => {});
			await f.session.prompt("second");
			expect(f.prompts).toHaveLength(2);
			expect(f.prompts[1]).toBe(f.prompts[0]);
			expect(f.session.withholdsPromptChange).toBe(true);
		} finally {
			await f.dispose();
		}
	});
});

describe("startup memory adoption beside a held settings change", () => {
	// Failure mode: a settings change held on a bound prompt survives a `/tree` move to the transcript's empty root, so
	// nothing binds the prompt when the startup adopts. Its rebuild takes the held change in through a nested rebuild
	// whose own commit publishes the summary before the commit that writes its record: a request in between sends a
	// summary that no record or cache entry holds.
	it("publishes the summary only with its record while it takes in a held settings change", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir, {
			model: bindingModel,
			reply: { content: [{ type: "text", text: "ok" }], usage: { cacheWrite: 1000 } },
		});
		try {
			await f.session.prompt("first");
			const held = Promise.withResolvers<void>();
			let tools: SessionTools | undefined;
			vi.spyOn(SessionTools.prototype, "refreshBaseSystemPrompt").mockImplementation(function (
				this: SessionTools,
				...args
			) {
				const own = !tools;
				tools ??= this;
				return realToolsRefresh.apply(this, args).finally(() => {
					if (own) held.resolve();
				});
			});
			cfgPersonality.set(f.session.settings, "pragmatic");
			await held.promise;
			expect(tools?.withholdsPromptChange).toBe(true);
			const prompt = f.manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
			if (!prompt) throw new Error("Expected the first prompt's entry");
			await f.session.navigateTree(prompt.id);
			expect(f.session.agent.state.messages).toHaveLength(0);
			expect(tools?.withholdsPromptChange).toBe(true);
			const setSystemPrompt = f.session.agent.setSystemPrompt.bind(f.session.agent);
			const unrecorded: number[] = [];
			let sets = 0;
			vi.spyOn(f.session.agent, "setSystemPrompt").mockImplementation(value => {
				sets++;
				const text = Array.isArray(value) ? value.join("\n") : value;
				if (text.includes(SUMMARY) && !snapshotRecords(f).includes(SUMMARY)) unrecorded.push(sets);
				return setSystemPrompt(value);
			});
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			expect(sets).toBeGreaterThan(0);
			expect(unrecorded).toEqual([]);
			expect(tools?.withholdsPromptChange).toBe(false);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).toContain(SUMMARY);
			await f.session.prompt("second");
			expect(f.prompts).toHaveLength(2);
			expect(f.prompts[1]).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});
});

const WARM_REPLY: MockResponse = { content: [{ type: "text", text: "ok" }], usage: { cacheWrite: 1000 } };

/** An injection budget of about 80 characters: summaries that differ only past it render the same memory block. */
const NARROW_BUDGET = { "memories.summaryInjectionTokenLimit": 20 };

/** A summary whose `marker` sits past the {@link NARROW_BUDGET} cut. */
function cutSummary(marker: string): string {
	return `${"P".repeat(100)}${marker}${"S".repeat(100)}`;
}

/** The session's memory rendered under the default budget, which keeps a {@link cutSummary}'s marker. */
function uncutSessionMemory(f: Fixture): Promise<string | undefined> {
	const settings = Settings.isolated({ "memory.backend": "local" });
	return buildMemoryToolDeveloperInstructions(f.agentDir, f.cwd, settings, f.session);
}

/** A session file whose first request got its reply under the binding model, which keeps a stored prompt on resume. */
async function answeredSessionFile(dir: TempDir, settings?: Record<string, unknown>): Promise<string> {
	const first = await fixture(dir, { model: bindingModel, reply: WARM_REPLY, settings });
	try {
		await first.session.prompt("first");
		await first.manager.flush();
		const file = first.manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return file;
	} finally {
		await first.dispose();
		vi.restoreAllMocks();
	}
}

/** A `/tree` move to the transcript's empty root, before its first prompt. */
async function moveToEmptyRoot(f: Fixture): Promise<void> {
	const prompt = f.manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
	if (!prompt) throw new Error("Expected the first prompt's entry");
	await f.session.navigateTree(prompt.id);
	expect(f.session.agent.state.messages).toHaveLength(0);
}

/** The prompts the agent is given that carry the summary while the branch holds no record of it, by order. */
function promptsWithoutRecord(f: Fixture): number[] {
	const setSystemPrompt = f.session.agent.setSystemPrompt.bind(f.session.agent);
	const unrecorded: number[] = [];
	let sets = 0;
	vi.spyOn(f.session.agent, "setSystemPrompt").mockImplementation(value => {
		sets++;
		const text = Array.isArray(value) ? value.join("\n") : value;
		if (text.includes(SUMMARY) && !snapshotRecords(f).includes(SUMMARY)) unrecorded.push(sets);
		return setSystemPrompt(value);
	});
	return unrecorded;
}

/** Holds the startup as it scans the session directory for threads, before it reads the summary, until `release`. */
function holdStartupScan(f: Fixture, release: Promise<void>): Promise<void> {
	const reached = Promise.withResolvers<void>();
	const storage = f.manager.getStorage();
	let seen = false;
	const held = new Proxy(storage, {
		get(target, property) {
			if (property === "refresh" && !seen && new Error().stack?.includes("/memories/index.ts")) {
				seen = true;
				return async () => {
					reached.resolve();
					await release;
					await target.refresh?.();
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	vi.spyOn(f.manager, "getStorage").mockImplementation(() => held);
	return reached.promise;
}

describe("startup memory adoption in a resumed transcript moved to its empty root", () => {
	// Failure mode: the session keeps a resumed transcript's stored prompt, and a `/tree` move to the empty root leaves
	// nothing that binds it; the adoption's rebuild then renders nothing, so the summary waits for the next session
	// where the session takes it with its record otherwise.
	it("adopts the summary into a kept stored prompt", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const file = await answeredSessionFile(dir);
		// A setting changed while no process ran: the session keeps the transcript's stored prompt.
		const f = await fixture(dir, {
			resume: file,
			model: bindingModel,
			reply: WARM_REPLY,
			settings: { personality: "pragmatic" },
		});
		try {
			expect(f.session.withheldPromptBuild).toBeDefined();
			await moveToEmptyRoot(f);
			const unrecorded = promptsWithoutRecord(f);
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			expect(unrecorded).toEqual([]);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			expect(f.session.agent.state.systemPrompt.join("\n")).toContain(SUMMARY);
			await f.session.prompt("second");
			expect(f.prompts.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the kept stored prompt differs from this process's build in instruction sections alone, so the
	// adoption's render becomes the live build the notices tell while the base keeps its bytes; that commit records
	// the render without the summary's record and cache entry, and the next rebuild renders the old summary again.
	it("records the summary with the live build of a kept stored prompt that differs in its sections alone", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const earlier = "STARTUP-ADOPTION-EARLIER summary";
		const between = "STARTUP-ADOPTION-BETWEEN summary";
		const summaryFile = path.join(getMemoryRoot(dir.join("agent"), dir.join("project")), "memory_summary.md");
		await Bun.write(summaryFile, earlier);
		const file = await answeredSessionFile(dir);
		// The next process rereads the files: only the memory section differs from the stored prompt.
		const lines = (await Bun.file(file).text()).split("\n");
		await Bun.write(file, lines.filter(line => !line.includes('"customType":"memory-snapshot"')).join("\n"));
		await Bun.write(summaryFile, between);
		const f = await fixture(dir, { resume: file, model: bindingModel, reply: WARM_REPLY });
		try {
			expect(f.session.withheldPromptBuild).toBeDefined();
			expect(f.session.agent.state.systemPrompt.join("\n")).toContain(earlier);
			expect(await sessionMemory(f)).toContain(between);
			await moveToEmptyRoot(f);
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			expect(f.session.agent.state.systemPrompt.join("\n")).toContain(earlier);
			expect(JSON.stringify(f.session.livePromptBuild?.build ?? [])).toContain(SUMMARY);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the injection budget cuts the summary, so a summary that changed only past the cut renders the build
	// the kept stored prompt stands in for again; that rebuild kept the base without the summary's record and cache
	// entry, so the session's memory keeps the summary the startup replaced.
	it("records a summary that changed only past the injection budget beside a kept stored prompt", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const earlier = "STARTUP-ADOPTION-EARLIER summary";
		const summaryFile = path.join(getMemoryRoot(dir.join("agent"), dir.join("project")), "memory_summary.md");
		await Bun.write(summaryFile, earlier);
		const file = await answeredSessionFile(dir, NARROW_BUDGET);
		// The next process rereads the files: only the memory section differs from the stored prompt.
		const lines = (await Bun.file(file).text()).split("\n");
		await Bun.write(file, lines.filter(line => !line.includes('"customType":"memory-snapshot"')).join("\n"));
		await Bun.write(summaryFile, cutSummary("BETWEEN-MARKER"));
		const f = await fixture(dir, { resume: file, model: bindingModel, reply: WARM_REPLY, settings: NARROW_BUDGET });
		try {
			expect(f.session.withheldPromptBuild).toBeDefined();
			expect(await uncutSessionMemory(f)).toContain("BETWEEN-MARKER");
			await moveToEmptyRoot(f);
			await Bun.write(summaryFile, cutSummary("CURRENT-MARKER"));
			f.startStartup();
			await f.startupEnded;
			expect(f.session.agent.state.systemPrompt.join("\n")).toContain(earlier);
			expect(snapshotRecords(f)).toContain("CURRENT-MARKER");
			expect(await uncutSessionMemory(f)).toContain("CURRENT-MARKER");
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the startup reads the transcript's messages once, as it begins, so a transcript the session resumed
	// with a message and then moved to its empty root while the startup ran never takes the summary.
	it("adopts the summary into a resumed transcript moved to its empty root while the startup runs", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const file = await answeredSessionFile(dir);
		// The process ended after the request was sent, before its reply was recorded: no stored prompt is kept.
		const lines = (await Bun.file(file).text()).split("\n");
		const reply = lines.findIndex(line => line.includes('"role":"assistant"'));
		await Bun.write(file, `${lines.slice(0, reply).join("\n")}\n`);
		const f = await fixture(dir, { resume: file });
		try {
			expect(f.session.agent.state.messages.map(message => message.role)).toEqual(["user"]);
			const release = Promise.withResolvers<void>();
			const scanning = holdStartupScan(f, release.promise);
			await writeSummary(f);
			f.startStartup();
			expect(await reachedBeforeEnd(scanning, f)).toBe(true);
			await moveToEmptyRoot(f);
			release.resolve();
			await f.startupEnded;
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			await f.session.prompt("second");
			expect(f.prompts.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});
});

describe("a memory clear on a prompt that keeps its bytes", () => {
	// Failure mode: the host's prompt carries no memory, so the rebuild of a clear renders the bytes the bound prompt has
	// and keeps it, for a tool change or a settings change it holds; that commit left the advisors' block alone, so an
	// advisor built later still got the summary the user cleared.
	it.each([
		{
			change: "roster change",
			toolNames: ["read"],
			hold: (f: Fixture) => f.session.setActiveToolsByName([]),
			holds: (tools: SessionTools | undefined) => tools?.basePromptState.rosterHeld,
		},
		{
			change: "settings change",
			toolNames: ["bash"],
			hold: async (f: Fixture) => {
				const held = Promise.withResolvers<void>();
				vi.spyOn(SessionTools.prototype, "holdToolDeclarationChange").mockImplementation(function (
					this: SessionTools,
					...args
				) {
					return realHoldToolDeclarationChange.apply(this, args).finally(() => held.resolve());
				});
				cfgToolsMaxTimeout.set(f.session.settings, 30);
				await held.promise;
			},
			holds: (tools: SessionTools | undefined) => tools?.withholdsPromptChange,
		},
	])("takes the cleared summary from the advisors beside a held $change", async ({ toolNames, hold, holds }) => {
		using dir = TempDir.createSync("@memory-clear-kept-prompt-");
		const f = await fixture(dir, {
			model: bindingModel,
			reply: WARM_REPLY,
			systemPrompt: () => ["Fixed host prompt."],
			toolNames: [...toolNames],
			// The descriptors stay in the tool schemas, so a timeout change moves the `bash` declaration alone.
			settings: { inlineToolDescriptors: "off" },
		});
		try {
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
			await f.session.prompt("first");
			const refresh = nextRefreshTools();
			await hold(f);
			const promptBefore = f.session.agent.state.systemPrompt;
			// What `/memory clear` does: clear the backend's memory, then withdraw its recall and rebuild the prompt.
			await localBackend.clear(f.agentDir, f.cwd, f.session);
			await f.session.withdrawMemoryRecall();
			expect(holds(refresh.tools)).toBe(true);
			expect(f.session.agent.state.systemPrompt).toBe(promptBefore);
			expect(f.advisorMemory.at(-1) ?? "").not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});
});

/**
 * A session file whose first reply's stored prompt lies before a compaction's cut, large enough that a resume reads
 * it from that compaction on, with the prompt its last request sent.
 */
async function compactedSessionFile(
	dir: TempDir,
	appendSystemPrompt?: string,
): Promise<{ file: string; sent: string | undefined }> {
	const first = await fixture(dir, { model: bindingModel, reply: WARM_REPLY, appendSystemPrompt });
	try {
		await first.session.prompt("first");
		const body = "x".repeat(4096);
		for (let index = 0; index < 160; index++) {
			first.manager.appendMessage(user(`old question ${index} ${body}`));
			first.manager.appendMessage(assistant(`old answer ${index} ${body}`, "anthropic", bindingModel.id));
		}
		const kept = first.manager.appendMessage(user("keep this request"));
		first.manager.appendCompaction("summary of the earlier turns", undefined, kept, 1000);
		first.session.agent.replaceMessages(first.session.buildDisplaySessionContext().messages);
		await first.session.prompt("after the compaction");
		await first.manager.flush();
		const file = first.manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return { file, sent: first.prompts.at(-1) };
	} finally {
		await first.dispose();
		vi.restoreAllMocks();
	}
}

describe("startup memory adoption in a session resumed from its newest compaction on", () => {
	// Failure mode: such a session holds each prompt commit until its stored prompt is applied, at the next request. The
	// adoption's commit waits with them, and the request in flight then refuses it: the summary is lost although
	// nothing had bound the prompt when the startup adopted it.
	it.each([
		{
			name: "moved to its empty root",
			empty: async (f: Fixture) => {
				await f.manager.loadHistory();
				await moveToEmptyRoot(f);
			},
		},
		{
			name: "cleared",
			empty: async (f: Fixture) => {
				expect(await f.session.resetSessionContext()).toBeDefined();
				expect(f.manager.isHistoryLoaded()).toBe(false);
			},
		},
	])("adopts the summary, with its record, once the session is $name", async ({ empty }) => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const { file } = await compactedSessionFile(dir);
		const f = await fixture(dir, { resume: file, model: bindingModel, reply: WARM_REPLY });
		try {
			expect(f.manager.isHistoryLoaded()).toBe(false);
			await empty(f);
			expect(f.session.agent.state.messages).toHaveLength(0);
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			await f.session.prompt("second");
			expect(f.prompts.at(-1)).toContain(SUMMARY);
			await f.manager.loadHistory();
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the adoption applies the pending stored prompt at the transcript's start, whose branch does not hold
	// it, so its restore is declined for good; back on the branch it was resumed on, the next request sends this
	// process's own prompt in place of the one the replies there were signed under.
	it.each([
		{ change: "changed", summary: SUMMARY },
		{ change: "unchanged", summary: "STARTUP-ADOPTION-EARLIER summary" },
	])(
		"sends the transcript's prompt after a trip to its start during which the startup ended ($change summary)",
		async ({ summary }) => {
			using dir = TempDir.createSync("@memory-startup-adoption-");
			const summaryFile = path.join(getMemoryRoot(dir.join("agent"), dir.join("project")), "memory_summary.md");
			await Bun.write(summaryFile, "STARTUP-ADOPTION-EARLIER summary");
			const { file, sent } = await compactedSessionFile(dir, "# House rules\n\nKeep answers short.");
			const f = await fixture(dir, {
				resume: file,
				model: bindingModel,
				reply: WARM_REPLY,
				appendSystemPrompt: "# House rules\n\nKeep answers detailed.",
			});
			try {
				expect(f.manager.isHistoryLoaded()).toBe(false);
				// The stored prompt waits to be restored: the session still has this process's own build.
				expect(f.session.agent.state.systemPrompt.join("\n")).not.toBe(sent);
				await f.manager.loadHistory();
				const leaf = f.manager.getLeafId();
				if (!leaf) throw new Error("Expected the resumed branch's leaf");
				await moveToEmptyRoot(f);
				await Bun.write(summaryFile, summary);
				f.startStartup();
				await f.startupEnded;
				await f.session.navigateTree(leaf);
				await f.session.prompt("back");
				expect(f.prompts.at(-1)).toBe(sent);
				// The summary waits for the next session: no branch of this one records it.
				const records = f.manager
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === "memory-snapshot");
				expect(JSON.stringify(records)).not.toContain(SUMMARY);
			} finally {
				await f.dispose();
			}
		},
	);
});

describe("startup memory adoption beside a held settings change in a transcript moved to its empty root", () => {
	// Failure mode: the injection budget cuts the summary, so a summary that changed only past the cut renders the build
	// a held settings change stands in for again; that rebuild kept the base and the hold without the summary's record
	// and cache entry, so the session's memory keeps the summary the startup replaced.
	it("records a summary that changed only past the injection budget beside a held settings change", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const summaryFile = path.join(getMemoryRoot(dir.join("agent"), dir.join("project")), "memory_summary.md");
		await Bun.write(summaryFile, cutSummary("BETWEEN-MARKER"));
		const f = await fixture(dir, {
			model: bindingModel,
			reply: WARM_REPLY,
			toolNames: ["bash"],
			// The descriptors stay in the tool schemas, so a timeout change moves the `bash` declaration alone.
			settings: { ...NARROW_BUDGET, inlineToolDescriptors: "off" },
		});
		try {
			await f.session.prompt("first");
			const held = Promise.withResolvers<void>();
			let tools: SessionTools | undefined;
			vi.spyOn(SessionTools.prototype, "holdToolDeclarationChange").mockImplementation(function (
				this: SessionTools,
				...args
			) {
				tools ??= this;
				return realHoldToolDeclarationChange.apply(this, args).finally(() => held.resolve());
			});
			cfgToolsMaxTimeout.set(f.session.settings, 30);
			await held.promise;
			expect(tools?.withholdsPromptChange).toBe(true);
			await moveToEmptyRoot(f);
			expect(tools?.withholdsPromptChange).toBe(true);
			await Bun.write(summaryFile, cutSummary("CURRENT-MARKER"));
			f.startStartup();
			await f.startupEnded;
			expect(snapshotRecords(f)).toContain("CURRENT-MARKER");
			expect(await uncutSessionMemory(f)).toContain("CURRENT-MARKER");
		} finally {
			await f.dispose();
		}
	});
});
