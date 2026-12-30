import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// `inlineToolDescriptors: auto` inlines descriptors (and strips them from the
// provider schemas) only for Gemini. Switching away mid-session must restore
// schema descriptions, or upstreams that require them reject the request (#14200).
describe("inline tool descriptors across model switches", () => {
	const gemini = getBundledModel("google", "gemini-3-pro-preview");
	const glm = getBundledModel("opencode-go", "glm-5.3-flash");
	let dir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		dir = path.join(os.tmpdir(), `pi-inline-descriptors-switch-${Snowflake.next()}`);
		await fs.mkdir(dir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime("google", "test-key");
		authStorage.keys.setRuntime("opencode-go", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(async () => {
		for (const session of sessions) await session.dispose().catch(() => {});
		authStorage.close();
		await removeWithRetries(dir);
	});

	async function providerView(session: AgentSession) {
		const context = await session.agent.buildSideRequestContext([]);
		const read = context.tools?.find(tool => tool.name === "read");
		if (!read) throw new Error("Missing provider read tool");
		return { readDescription: read.description, prompt: (context.systemPrompt ?? []).join("\n") };
	}

	for (const includeModelInPrompt of [true, false]) {
		it(`re-decides pruning and the prompt catalog per active model (includeModelInPrompt=${includeModelInPrompt})`, async () => {
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				modelRegistry,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({ inlineToolDescriptors: "auto", includeModelInPrompt }),
				model: gemini,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["read"],
			});
			sessions.push(session);

			const onGemini = await providerView(session);
			expect(onGemini.readDescription).toBe("");
			expect(onGemini.prompt).toContain("type read = (");

			await session.setModel(glm);
			const onGlm = await providerView(session);
			expect(onGlm.readDescription).not.toBe("");
			expect(onGlm.prompt).not.toContain("type read = (");

			await session.setModel(gemini);
			const back = await providerView(session);
			expect(back.readDescription).toBe("");
			expect(back.prompt).toContain("type read = (");
		});
	}
	for (const systemPrompt of ["Fixed agent instructions.", ["Fixed agent instructions."]]) {
		it(`restores required descriptions after switching with a fixed ${typeof systemPrompt === "string" ? "string" : "array"} prompt`, async () => {
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				modelRegistry,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({ inlineToolDescriptors: "auto" }),
				model: gemini,
				systemPrompt,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["read"],
			});
			sessions.push(session);

			expect((await providerView(session)).readDescription).toBe("");
			await session.setModel(glm);
			const onGlm = await providerView(session);
			expect(onGlm.readDescription).not.toBe("");

			await session.setModel(gemini);
			expect((await providerView(session)).readDescription).toBe("");
		});
	}

	// A retry fallback keeps the rendered prompt to protect the prompt cache, but a hop off Gemini
	// must still turn pruning off, or the fallback provider receives empty descriptions and rejects
	// the recovery request (#14200).
	it("sends the fallback model required tool descriptions after a retry fallback off Gemini", async () => {
		const settings = Settings.isolated({
			inlineToolDescriptors: "auto",
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.fallbackChains": { default: [`${glm.provider}/${glm.id}`] },
			// Same edit mode on both models, so the edit-mode re-sync (#11983) does not rebuild for us.
			"edit.modelVariants": { [gemini.id]: "replace", [glm.id]: "replace" },
		});
		settings.setModelRole("default", `${gemini.provider}/${gemini.id}`);
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings,
			model: gemini,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["read"],
		});
		sessions.push(session);

		const mock = createMockModel();
		const sentReadDescriptions: Array<[string, string | undefined]> = [];
		session.agent.streamFn = (model, context, options) => {
			sentReadDescriptions.push([model.id, context.tools?.find(tool => tool.name === "read")?.description]);
			mock.push(
				model.id === gemini.id
					? { throw: "overloaded_error: provider returned error 503" }
					: { content: ["Recovered on the fallback"] },
			);
			return mock.stream(model, context, options);
		};

		await session.prompt("Force a fallback off Gemini");
		await session.waitForIdle();

		expect(session.model?.id).toBe(glm.id);
		expect(sentReadDescriptions[0]).toEqual([gemini.id, ""]);
		const [fallbackModelId, fallbackDescription] = sentReadDescriptions.at(-1)!;
		expect(fallbackModelId).toBe(glm.id);
		expect(fallbackDescription).not.toBe("");
	});

	// A run's route prepares the fallback's request surface before its commit installs the fallback (design section
	// 3b, step 2), so the render reads the model it describes, not the one the requests left: the prompt a hop onto
	// Gemini sends inlines the tool descriptors, at Gemini's own edit mode, as a session on Gemini does.
	it("sends Gemini the prompt Gemini's own session renders after a retry fallback onto it", async () => {
		// The row above cools Gemini in the shared registry; a run to it would wait that cooldown out.
		modelRegistry.clearSuppressedSelectors();
		const open = async (model: typeof gemini) => {
			const settings = Settings.isolated({
				inlineToolDescriptors: "auto",
				includeModelInPrompt: false,
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { default: [`${gemini.provider}/${gemini.id}`] },
				"edit.modelVariants": { [gemini.id]: "apply_patch", [glm.id]: "replace" },
			});
			settings.setModelRole("default", `${model.provider}/${model.id}`);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				modelRegistry,
				sessionManager: SessionManager.inMemory(),
				settings,
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["read", "edit"],
			});
			sessions.push(session);
			const mock = createMockModel();
			const sent: Array<{ model: string; prompt: string; readDescription: string | undefined }> = [];
			session.agent.streamFn = (requestModel, context, options) => {
				sent.push({
					model: requestModel.id,
					prompt: (context.systemPrompt ?? []).join("\n"),
					readDescription: context.tools?.find(tool => tool.name === "read")?.description,
				});
				mock.push(
					requestModel.id === glm.id
						? { throw: "overloaded_error: provider returned error 503" }
						: { content: ["Answered on Gemini"] },
				);
				return mock.stream(requestModel, context, options);
			};
			return { session, sent };
		};

		const direct = await open(gemini);
		await direct.session.prompt("Answer on Gemini");
		await direct.session.waitForIdle();
		const own = direct.sent.at(-1)!;
		expect(own.model).toBe(gemini.id);
		expect(own.readDescription).toBe("");
		expect(own.prompt).toContain("type read = (");

		const hop = await open(glm);
		await hop.session.prompt("Force a fallback onto Gemini");
		await hop.session.waitForIdle();

		expect(hop.session.model?.id).toBe(gemini.id);
		expect(hop.sent[0]?.model).toBe(glm.id);
		const onGemini = hop.sent.at(-1)!;
		expect(onGemini.model).toBe(gemini.id);
		expect(onGemini.readDescription).toBe("");
		expect(onGemini.prompt).toBe(own.prompt);
	});

	// A model with no native tool calling (`supportsTools: false`, `tools.format: auto`) takes an owned dialect: its
	// requests carry no provider tools and its prompt carries the full functions-namespace catalog, while a native
	// model's prompt lists the tool names only. The two models below differ in that choice alone: one edit mode, one
	// inline-descriptor decision, no Model line. A move from the native model onto the owned-dialect one sends the
	// prompt the candidate's own session renders; a prompt rendered for the native model would give it neither tools
	// nor a catalog. The render a move prepares reads the model it describes for the dialect (design section 3b,
	// step 2), and the move rebuilds the prompt when the dialect choice differs.
	async function dialectModels() {
		const yml = path.join(dir, "dialect-models.yml");
		await fs.writeFile(
			yml,
			[
				"providers:",
				"  opencode-go:",
				"    modelOverrides:",
				`      ${glm.id}:`,
				"        supportsTools: false",
				"",
			].join("\n"),
		);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const registry = new ModelRegistry(authStorage, yml);
		const native = registry.find("anthropic", "claude-sonnet-4-5");
		const owned = registry.find(glm.provider, glm.id);
		if (!native || !owned) throw new Error("Missing the dialect rows' models");
		expect(native.supportsTools).not.toBe(false);
		expect(owned.supportsTools).toBe(false);
		const open = async (model: typeof native, options: { failNative: boolean }) => {
			const settings = Settings.isolated({
				inlineToolDescriptors: "auto",
				includeModelInPrompt: false,
				"tools.format": "auto",
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { default: [`${owned.provider}/${owned.id}`] },
				// One edit mode on both models, so the tool dialect is the only part of the prompt that differs.
				"edit.modelVariants": { [native.id]: "replace", [owned.id]: "replace" },
			});
			settings.setModelRole("default", `${model.provider}/${model.id}`);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: dir,
				modelRegistry: registry,
				sessionManager: SessionManager.inMemory(),
				settings,
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["read", "edit"],
			});
			sessions.push(session);
			const mock = createMockModel();
			const sent: Array<{ model: string; prompt: string; nativeRead: boolean }> = [];
			session.agent.streamFn = (requestModel, context, streamOptions) => {
				sent.push({
					model: requestModel.id,
					prompt: (context.systemPrompt ?? []).join("\n"),
					nativeRead: context.tools?.some(tool => tool.name === "read") === true,
				});
				mock.push(
					options.failNative && requestModel.id === native.id
						? { throw: "overloaded_error: provider returned error 503" }
						: { content: [`Answered by ${requestModel.id}`] },
				);
				return mock.stream(requestModel, context, streamOptions);
			};
			return { session, sent };
		};
		// What the owned-dialect model's own session sends: no native tool, the catalog in the prompt.
		const direct = await open(owned, { failNative: false });
		await direct.session.prompt("Answer in the owned dialect");
		await direct.session.waitForIdle();
		const own = direct.sent.at(-1)!;
		expect(own.model).toBe(owned.id);
		expect(own.nativeRead).toBe(false);
		expect(own.prompt).toContain('"name":"read"');
		return { native, owned, open, own };
	}

	it("sends an owned-dialect fallback the prompt its own session renders after a retry fallback from a native model", async () => {
		const { native, owned, open, own } = await dialectModels();
		const hop = await open(native, { failNative: true });
		await hop.session.prompt("Force a fallback onto the owned dialect");
		await hop.session.waitForIdle();

		expect(hop.session.model?.id).toBe(owned.id);
		expect(hop.sent[0]?.model).toBe(native.id);
		expect(hop.sent[0]?.nativeRead).toBe(true);
		const onOwned = hop.sent.at(-1)!;
		expect(onOwned.model).toBe(owned.id);
		expect(onOwned.nativeRead).toBe(false);
		expect(onOwned.prompt).toBe(own.prompt);
	});

	it("sends an owned-dialect model the prompt its own session renders after a switch from a native model", async () => {
		const { native, owned, open, own } = await dialectModels();
		const moved = await open(native, { failNative: false });
		await moved.session.prompt("Answer natively first");
		await moved.session.waitForIdle();
		expect(moved.sent.at(-1)?.model).toBe(native.id);
		expect(moved.sent.at(-1)?.nativeRead).toBe(true);

		await moved.session.setModel(owned);
		await moved.session.prompt("Now answer in the owned dialect");
		await moved.session.waitForIdle();

		expect(moved.session.model?.id).toBe(owned.id);
		const onOwned = moved.sent.at(-1)!;
		expect(onOwned.model).toBe(owned.id);
		expect(onOwned.nativeRead).toBe(false);
		expect(onOwned.prompt).toBe(own.prompt);
	});
});
