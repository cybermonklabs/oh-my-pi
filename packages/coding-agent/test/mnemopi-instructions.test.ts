/**
 * The Mnemopi instructions state whether automatic retention is enabled: only with `mnemopi.autoRetain`
 * on in a top-level session (a subagent aliases its parent's banks). They, the memory tools' own
 * descriptions and the auto-learn guidance tell the model to use only the tools the session can call. A
 * session renders its first system prompt before its Mnemopi state exists, so these tests read what each
 * real request carries.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { viewMemoryInstructions } from "@oh-my-pi/pi-coding-agent/memory-backend/instructions";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { textOf } from "./helpers/anthropic-gateway";
import { responsesTextAnswer } from "./helpers/openai-gateway";
import { memoryBlock, namedBuiltinTools } from "./helpers/prompt-tool-names";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const model = getBundledModel("muse-code", "muse-spark-1.3-contributor");

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** What one request's system prompt says about automatic retention. */
function retentionClaim(systemPrompt: readonly string[]): "enabled" | "off" | "promised" | "silent" {
	const text = systemPrompt.join("\n");
	if (/\bnot retained automatically\b/.test(text)) return "off";
	if (/\bretained automatically\b/.test(text)) return "promised";
	if (/\bAutomatic retention of completed turns is enabled for this session\b/.test(text)) return "enabled";
	return "silent";
}

/**
 * Runs `body` with real SDK sessions on one Mnemopi store, capturing every request's system prompt, the
 * names of the tools it offers and their descriptions. `open` gives a session no tools unless it names them
 * (`"default"`: the SDK's default tools). Mnemopi starts in the background as in production; `started(n)`
 * settles once the n-th start finished. `stream`, when given, answers the requests in place of the mock model.
 */
async function withHarness(
	overrides: Record<string, unknown>,
	body: (harness: {
		systemPrompts: string[][];
		requestTools: string[][];
		toolDescriptions: Array<Record<string, string>>;
		open: (name: string, subagentOf?: AgentSession, toolNames?: string[] | "default") => Promise<AgentSession>;
		started: (n: number) => Promise<void>;
	}) => Promise<void>,
	stream?: StreamFn,
): Promise<void> {
	using dir = TempDir.createSync("@mnemopi-instructions-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("muse-code", "test-key");
	const systemPrompts: string[][] = [];
	const requestTools: string[][] = [];
	const toolDescriptions: Array<Record<string, string>> = [];
	const mock = createMockModel({ handler: { content: [{ type: "text", text: "ok" }] } });
	const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		realStreamFactory(
			settings,
			(streamModel, context, options) => {
				systemPrompts.push([...(context.systemPrompt ?? [])]);
				requestTools.push((context.tools ?? []).map(tool => tool.name));
				toolDescriptions.push(Object.fromEntries((context.tools ?? []).map(tool => [tool.name, tool.description])));
				return stream ? stream(streamModel, context, options) : mock.stream(streamModel, context, options);
			},
			slow,
		),
	);
	const starts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const pending = [...starts];
	const realStart = mnemopiBackend.start;
	vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
		await realStart.call(mnemopiBackend, options);
		pending.shift()?.resolve();
	});
	const settings = Settings.isolated({
		"async.enabled": true,
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.recallRelevance": "off",
		// Every turn is a retain turn, so a test sees the first turn retained or not.
		"mnemopi.retainEveryNTurns": 1,
		...overrides,
	});
	const sessions: AgentSession[] = [];
	const open = async (
		name: string,
		subagentOf?: AgentSession,
		toolNames: string[] | "default" = [],
	): Promise<AgentSession> => {
		const parentState = subagentOf ? getMnemopiSessionState(subagentOf) : undefined;
		if (subagentOf && !parentState) throw new Error("the parent session has no Mnemopi state");
		const { session } = await sdk.createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			model,
			settings,
			sessionManager: SessionManager.create(dir.path(), dir.join(name)),
			...(toolNames === "default" ? {} : { toolNames }),
			...LEAN_STARTUP,
			rules: [],
			...(subagentOf ? { taskDepth: 1, parentMnemopiSessionState: parentState } : {}),
		});
		sessions.push(session);
		return session;
	};
	try {
		await body({ systemPrompts, requestTools, toolDescriptions, open, started: n => starts[n].promise });
	} finally {
		for (const session of sessions.reverse()) await session.dispose();
		auth.close();
	}
}

/** Sends one prompt and waits for the turn's auto-retain, so `lastRetainedTurn` shows whether it ran. */
async function promptAndRetain(session: AgentSession, text: string): Promise<void> {
	const state = getMnemopiSessionState(session);
	if (!state) throw new Error("the session has no Mnemopi state");
	const retains: Promise<void>[] = [];
	const realRetain = state.maybeRetainOnAgentEnd.bind(state);
	state.maybeRetainOnAgentEnd = messages => {
		const retain = realRetain(messages);
		retains.push(retain);
		return retain;
	};
	await session.prompt(text);
	await Promise.all(retains);
}

/** The session id of each transcript row auto-retain wrote to the session's bank, oldest first. */
function transcriptRowSessions(session: AgentSession): string[] {
	const state = getMnemopiSessionState(session);
	if (!state) throw new Error("the session has no Mnemopi state");
	using db = new Database(state.memory.dbPath!);
	return db
		.prepare<{ sessionId: string }, []>(
			"SELECT json_extract(metadata_json, '$.session_id') AS sessionId FROM working_memory WHERE source = 'coding-agent-transcript' ORDER BY rowid",
		)
		.all()
		.map(row => row.sessionId);
}

/** Gives the session's tool `name` another wire name, as a replacement tool may declare one. */
function giveWireName(session: AgentSession, name: string, wireName: string): void {
	const tool = session.getToolByName(name);
	if (!tool) throw new Error(`the session has no ${name} tool`);
	Object.defineProperty(tool, "customWireName", { value: wireName, configurable: true });
}

describe("Mnemopi memory instructions in the system prompt a real session sends", () => {
	it("say automatic retention is enabled in a top-level session with the default settings", async () => {
		await withHarness({}, async harness => {
			const session = await harness.open("main");
			await harness.started(0);
			await promptAndRetain(session, "Say ok.");
			expect(getMnemopiSessionState(session)?.lastRetainedTurn).toBe(1);
			// Rebuild the prompt with the Mnemopi state installed, as a recall or a settings edit does.
			await session.refreshBaseSystemPrompt();
			await promptAndRetain(session, "Say ok again.");
			// The first request's prompt was built before the Mnemopi state existed, the second after it.
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["enabled", "enabled"]);
		});
	}, 60_000);

	it("say turns are not retained automatically with autoRetain off", async () => {
		await withHarness({ "mnemopi.autoRetain": false }, async harness => {
			const session = await harness.open("main");
			await harness.started(0);
			await promptAndRetain(session, "Say ok.");
			expect(getMnemopiSessionState(session)?.lastRetainedTurn).toBe(0);
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["off"]);
		});
	}, 60_000);

	it("say a subagent's turns are not retained automatically, and retain none of them", async () => {
		await withHarness({}, async harness => {
			const parent = await harness.open("main");
			await harness.started(0);
			// The parent's turn writes a transcript row, so the count below can see one.
			await promptAndRetain(parent, "Say ok.");
			const child = await harness.open("child", parent);
			await harness.started(1);
			// Another text than the parent's: Mnemopi folds an identical transcript into the stored row.
			await promptAndRetain(child, "Say ok as the subagent.");
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["enabled", "off"]);
			expect(transcriptRowSessions(parent)).toEqual([parent.sessionId]);
		});
	}, 60_000);

	it("tell the model to use only the memory tools the session can call", async () => {
		// With autoRetain off the block also names `retain` as the way to keep a memory.
		await withHarness({ "mnemopi.autoRetain": false }, async harness => {
			// The harness's sessions register the memory tools but enable none of them.
			const session = await harness.open("main");
			await harness.started(0);
			await session.prompt("Say ok.");
			const memoryTools = ["recall", "reflect", "retain"];
			await session.setActiveToolsByName([...session.getActiveToolNames(), ...memoryTools]);
			await session.prompt("Say ok again.");
			// The first request offers none of the memory tools, the second all three.
			expect(harness.requestTools.map(names => names.filter(name => memoryTools.includes(name)).sort())).toEqual([
				[],
				memoryTools,
			]);
			expect(harness.systemPrompts.map(prompt => namedBuiltinTools(memoryBlock(prompt.join("\n\n"))))).toEqual([
				[],
				["recall", "retain", "reflect", "retain"],
			]);
			// Without `retain` the block still says turns are not kept on their own.
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["off", "off"]);
		});
	}, 60_000);

	it("describe each memory tool naming only the tools the request offers", async () => {
		await withHarness({}, async harness => {
			// `read` starts out among the session's tools, so a later request can offer it again.
			const session = await harness.open("main", undefined, ["read"]);
			await harness.started(0);
			const base = session.getActiveToolNames().filter(name => name !== "read");
			// Each request offers one memory tool, then them together with `read`, then two of them without `read`.
			const memoryTools = ["recall", "reflect", "memory_edit"];
			const rosters = [
				["recall"],
				["reflect"],
				["memory_edit"],
				[...memoryTools, "read"],
				["recall", "memory_edit"],
			];
			for (const roster of rosters) {
				await session.setActiveToolsByName([...base, ...roster]);
				await session.prompt(`Say ok with ${roster.join(" and ")}.`);
			}
			// For each request, each memory tool it offers and the tools its description names that the request lacks.
			const unoffered = harness.toolDescriptions.map(descriptions =>
				Object.fromEntries(
					Object.entries(descriptions)
						.filter(([name]) => memoryTools.includes(name))
						.map(([name, description]) => [
							name,
							namedBuiltinTools(description).filter(named => !(named in descriptions)),
						]),
				),
			);
			expect(unoffered).toEqual([
				{ recall: [] },
				{ reflect: [] },
				{ memory_edit: [] },
				{ recall: [], reflect: [], memory_edit: [] },
				{ recall: [], memory_edit: [] },
			]);
			const named = (request: number, tool: string) => namedBuiltinTools(harness.toolDescriptions[request][tool]);
			// A request that offers them names them; one that withdraws `read` again drops it from both descriptions.
			expect([named(3, "recall"), named(3, "reflect"), named(3, "memory_edit")]).toEqual([
				["recall", "reflect", "memory_edit", "read"],
				["reflect", "recall"],
				["recall", "recall", "read", "read"],
			]);
			expect([named(4, "recall"), named(4, "memory_edit")]).toEqual([["memory_edit"], ["recall", "recall"]]);
			// Without `read`, `recall` still says to fetch the full row before an update.
			expect(harness.toolDescriptions[4].recall).toContain("MUST fetch full row.");
		});
	}, 60_000);

	it("describe each memory tool mounted as a command naming the commands the session mounts", async () => {
		await withHarness({ "mnemopi.autoRetain": false }, async harness => {
			const session = await harness.open("main", undefined, "default");
			await harness.started(0);
			await session.prompt("Say ok.");
			const memoryTools = ["memory_edit", "retain", "recall", "reflect"];
			// The memory tools run as commands inside `bash`; the request offers none of them at top level.
			expect(memoryTools.filter(name => session.getMountedToolCommandNames().includes(name))).toEqual(memoryTools);
			expect(harness.requestTools[0].filter(name => memoryTools.includes(name))).toEqual([]);
			expect(namedBuiltinTools(memoryBlock(harness.systemPrompts[0].join("\n\n")))).toEqual([
				"recall",
				"retain",
				"reflect",
				"retain",
			]);
			// A command's `--help` prints its description: each names the other memory commands and the top-level `read`.
			const named = (tool: string) => namedBuiltinTools(session.getToolByName(tool)?.description ?? "");
			expect([named("recall"), named("reflect"), named("memory_edit")]).toEqual([
				["recall", "reflect", "memory_edit", "read"],
				["reflect", "recall"],
				["recall", "recall", "read", "read"],
			]);
		});
	}, 60_000);

	it("describe each memory tool by the name the request offers it by", async () => {
		await withHarness({}, async harness => {
			const session = await harness.open("main", undefined, ["read"]);
			await harness.started(0);
			const wireNames = { recall: "recall_project", reflect: "reflect_project", memory_edit: "memory_edit_project" };
			for (const [name, wireName] of Object.entries(wireNames)) giveWireName(session, name, wireName);
			await session.setActiveToolsByName([...session.getActiveToolNames(), ...Object.keys(wireNames)]);
			await session.prompt("Say ok.");
			const named = (text: string) => namedBuiltinTools(text, Object.values(wireNames));
			const descriptions = harness.toolDescriptions[0];
			// Each description names itself and the others by their wire names, as the request offers them.
			expect([named(descriptions.recall), named(descriptions.reflect), named(descriptions.memory_edit)]).toEqual([
				["recall_project", "reflect_project", "memory_edit_project", "read"],
				["reflect_project", "recall_project"],
				["recall_project", "recall_project", "read", "read"],
			]);
			expect(named(memoryBlock(harness.systemPrompts[0].join("\n\n")))).toEqual([
				"recall_project",
				"reflect_project",
			]);
		});
	}, 60_000);

	it("leave a recall room for the instructions as they name every memory tool by its wire name", async () => {
		await withHarness({ "mnemopi.autoRetain": false, "mnemopi.injectionTokenLimit": 256 }, async harness => {
			const session = await harness.open("main");
			await harness.started(0);
			// Each memory tool goes by a longer wire name than its own; the session can call all three.
			const memoryTools = ["recall", "retain", "reflect"];
			for (const name of memoryTools) giveWireName(session, name, `${name}_project`);
			await session.setActiveToolsByName([...session.getActiveToolNames(), ...memoryTools]);
			const state = getMnemopiSessionState(session);
			if (!state) throw new Error("the session has no Mnemopi state");
			// A recall longer than the budget keeps the prefix that fits beside the instructions.
			const kept = state.budgetRecallBlock(`<memories>\n${"- A remembered project fact.\n".repeat(100)}</memories>`);
			expect(kept.length).toBeGreaterThan(0);
			state.lastRecallSnippet = kept;
			const cwd = session.sessionManager.getCwd();
			const rendered = (await viewMemoryInstructions(mnemopiBackend, cwd, cwd, session.settings, session)) ?? "";
			expect(
				namedBuiltinTools(
					memoryBlock(rendered),
					memoryTools.map(name => `${name}_project`),
				),
			).toEqual(["recall_project", "retain_project", "reflect_project", "retain_project"]);
			// The instructions and the recall fit the budget together: the recall is not cut a second time.
			expect(rendered.length).toBeLessThanOrEqual(256 * 4);
			expect(rendered.endsWith(`\n\n${kept}`)).toBe(true);
		});
	}, 60_000);
});

describe("Auto-learn guidance in the system prompt a real session sends", () => {
	it("names `learn` and `manage_skill` only while the request offers them", async () => {
		await withHarness({ "autolearn.enabled": true }, async harness => {
			// A top-level session with auto-learn on starts with both tools among its own.
			const session = await harness.open("main", undefined, ["read"]);
			await harness.started(0);
			await session.prompt("Say ok.");
			const autoLearnTools = ["learn", "manage_skill"];
			await session.setActiveToolsByName(
				session.getActiveToolNames().filter(name => !autoLearnTools.includes(name)),
			);
			await session.prompt("Say ok again.");
			expect(harness.requestTools.map(names => names.filter(name => autoLearnTools.includes(name)).sort())).toEqual([
				autoLearnTools,
				[],
			]);
			expect(
				harness.systemPrompts.map(prompt =>
					[
						...new Set(namedBuiltinTools(prompt.join("\n\n")).filter(name => autoLearnTools.includes(name))),
					].sort(),
				),
			).toEqual([autoLearnTools, []]);
		});
	}, 60_000);

	it("names `learn` when the request offers it without `manage_skill`", async () => {
		await withHarness({ "autolearn.enabled": true }, async harness => {
			const session = await harness.open("main", undefined, ["read"]);
			await harness.started(0);
			await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "manage_skill"));
			await session.prompt("Say ok.");
			const autoLearnTools = ["learn", "manage_skill"];
			expect(harness.requestTools[0].filter(name => autoLearnTools.includes(name))).toEqual(["learn"]);
			const prompt = harness.systemPrompts[0].join("\n\n");
			const guidance = /^## Auto-Learn \(experimental\)\n[\s\S]*?(?=\n#|$(?![\s\S]))/m.exec(prompt)?.[0] ?? "";
			expect([...new Set(namedBuiltinTools(guidance))]).toEqual(["learn"]);
			expect(namedBuiltinTools(prompt)).not.toContain("manage_skill");
		});
	}, 60_000);

	it("names each auto-learn tool by the name the provider offers it by", async () => {
		const responsesModel = buildModel({
			id: "gpt-5-mini",
			name: "Guidance test",
			api: "openai-responses",
			provider: "guidance-test",
			baseUrl: "https://example.invalid/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
			applyPatchToolType: "freeform",
		});
		const requests: Array<{ instructions?: string; input: Array<{ role?: string }>; tools: unknown[] }> = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(String(init?.body)));
			return responsesTextAnswer(requests.length, "ok");
		};
		Object.assign(fetchMock, { preconnect: fetch.preconnect });
		const viaResponses: StreamFn = (_model, context, options) =>
			streamOpenAIResponses(responsesModel as Model<"openai-responses">, context, {
				...options,
				apiKey: "test-key",
				fetch: fetchMock,
				statefulResponses: false,
			});
		await withHarness(
			{ "autolearn.enabled": true },
			async harness => {
				const session = await harness.open("main", undefined, ["read"]);
				await harness.started(0);
				// `learn` goes out as a custom tool under another name, as `apply_patch` does on GPT-5.
				const learn = session.getToolByName("learn");
				if (!learn) throw new Error("the session has no learn tool");
				Object.defineProperty(learn, "customFormat", {
					value: { syntax: "regex", definition: ".+" },
					configurable: true,
				});
				giveWireName(session, "learn", "learn_project");
				await session.refreshBaseSystemPrompt();
				await session.prompt("Say ok.");
				const [request] = requests;
				if (!request) throw new Error("expected a request");
				expect(request.tools).toContainEqual(expect.objectContaining({ type: "custom", name: "learn_project" }));
				const system = [
					request.instructions,
					...request.input.filter(item => item.role === "developer" || item.role === "system"),
				]
					.map(textOf)
					.join("\n\n");
				const guidance = /^## Auto-Learn \(experimental\)\n[\s\S]*?(?=\n#|$(?![\s\S]))/m.exec(system)?.[0] ?? "";
				expect([...new Set(namedBuiltinTools(guidance, ["learn_project"]))]).toEqual([
					"manage_skill",
					"learn_project",
				]);
			},
			viaResponses,
		);
	}, 60_000);
});
