import { afterEach, describe, expect, it } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { generateBranchSummary, type SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import {
	type Api,
	type AssistantMessage,
	type ImageContent,
	type Message,
	type Model,
	type ModelSpec,
	registerCustomApi,
	type Usage,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgImagesBlockImages } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import {
	type BashExecutionMessage,
	convertToLlm,
	type FileMentionMessage,
	type PythonExecutionMessage,
	replaceLlmImagesWithText,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const OUTPUT = "build step finished without warnings\n".repeat(400);
const SCREENSHOT: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
const PIXEL: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};
const FRAMING = 16;
const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const tokenizer = new Tokenizer();

function bashRun(fields: Partial<BashExecutionMessage> = {}): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: "cat build.log",
		output: OUTPUT,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
		...fields,
	};
}
function pythonRun(fields: Partial<PythonExecutionMessage> = {}): PythonExecutionMessage {
	return {
		role: "pythonExecution",
		code: "print(open('build.log').read())",
		output: OUTPUT,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
		...fields,
	};
}
function sentTokens(messages: AgentMessage[], counter = tokenizer, placeholder?: string): number {
	const converted = convertToLlm(messages);
	return counter.countMessages(
		placeholder === undefined ? converted : replaceLlmImagesWithText(converted, placeholder),
	);
}
function expectSent(count: number, sent: number): void {
	expect(count).toBeLessThanOrEqual(sent);
	expect(count).toBeGreaterThan(sent - FRAMING);
}

describe("app-role token counts against convertToLlm", () => {
	it.each([
		["!", bashRun],
		["$", pythonRun],
	] as const)("a %s run counts its request, and nothing once excluded", (_prefix, run) => {
		const included = run();
		const excluded = run({ excludeFromContext: true });
		expectSent(tokenizer.countMessage(included), sentTokens([included]));
		expect(convertToLlm([excluded])).toEqual([]);
		expect(tokenizer.countMessage(excluded)).toBe(0);
	});
	it("counts each wrapper in an @file mention of many short or empty files", () => {
		const files = Array.from({ length: 40 }, (_, index) => ({
			path: `src/module-${index}.ts`,
			content: index % 2 === 0 ? "" : `export const value = ${index};`,
		}));
		const mention: FileMentionMessage = { role: "fileMention", files, timestamp: 0 };
		expect(Math.abs(tokenizer.countMessage(mention) - sentTokens([mention]))).toBeLessThan(files.length);
	});
	it("charges terminal and @file images as the user message carrying them", () => {
		const run = bashRun({ images: [SCREENSHOT] });
		const textRun = bashRun();
		const file = { path: "screenshot.png", content: "" };
		const mention: FileMentionMessage = {
			role: "fileMention",
			files: [{ ...file, image: SCREENSHOT }],
			timestamp: 0,
		};
		const textMention: FileMentionMessage = { role: "fileMention", files: [file], timestamp: 0 };
		expect(tokenizer.countMessage(run) - tokenizer.countMessage(textRun)).toBe(
			sentTokens([run]) - sentTokens([textRun]),
		);
		expect(tokenizer.countMessage(mention) - tokenizer.countMessage(textMention)).toBe(
			sentTokens([mention]) - sentTokens([textMention]),
		);
	});
	it("counts nothing for malformed custom content the converter drops", () => {
		const stored: AgentMessage = JSON.parse('{"role":"custom","customType":"note","display":false,"timestamp":0}');
		expect(convertToLlm([stored])).toEqual([]);
		expect(tokenizer.countMessage(stored)).toBe(0);
	});
});

describe("the session token count follows its image policy", () => {
	const cleanups: Array<() => unknown> = [];
	afterEach(async () => {
		const errors: unknown[] = [];
		for (const cleanup of cleanups.splice(0).reverse()) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 0) throw new AggregateError(errors, "image policy session teardown failed");
	}, 30_000);

	async function createImagePolicySession(
		vision: Model = getBundledModel("anthropic", "claude-sonnet-4-5"),
		saved: Message[] = [],
	) {
		const tempDir = TempDir.createSync("@pi-image-policy-count-");
		cleanups.push(() => tempDir.removeSync());
		const textOnly: Model = { ...vision, input: ["text"] };
		// Exercise omission policy, not U's request-time vision-description transform.
		const settings = Settings.isolated({ "compaction.enabled": false, "images.describeForTextModels": false });
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime(vision.provider, "test-key");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		for (const message of saved) sessionManager.appendMessage(message);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			settings,
			model: vision,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		cleanups.push(() => session.dispose());
		const countedLocally = () =>
			computeNonMessageTokens(session, session.agent.tokenizer, settings.revision) +
			session.agent.tokenizer.countMessages(session.messages);
		return { session, sessionManager, settings, vision, textOnly, countedLocally };
	}
	function providerReply(model: Model, input: number): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text: "A single red pixel." }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...ZERO_USAGE, input, output: 5, totalTokens: input + 5 },
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}
	it("counts a history image as the notice its request sends", async () => {
		const { session, settings, vision, textOnly } = await createImagePolicySession();
		const run = bashRun({ images: [SCREENSHOT] });
		const counted = () => session.agent.tokenizer.countMessage(run);
		expectSent(counted(), sentTokens([run], session.agent.tokenizer));
		session.agent.setModel(textOnly);
		expectSent(
			counted(),
			sentTokens([run], session.agent.tokenizer, "[image omitted: the active model does not support image input]"),
		);
		session.agent.setModel(vision);
		cfgImagesBlockImages.override(settings, true);
		expectSent(counted(), sentTokens([run], session.agent.tokenizer, "Image reading is disabled."));
	}, 30_000);
	it("reuses provider usage only under the image policy it charged", async () => {
		const { session, settings, vision, textOnly, countedLocally } = await createImagePolicySession();
		const providerPrompt = 50_000;
		session.agent.streamFn = () => {
			const stream = new AssistantMessageEventStream();
			const message = providerReply(vision, providerPrompt);
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		};
		await session.prompt("What is in this image?", { images: [PIXEL] });
		const counted = () => session.getContextUsage()?.tokens;
		const anchored = counted() ?? 0;
		expect(anchored).toBeGreaterThanOrEqual(providerPrompt);
		session.agent.setModel(textOnly);
		expect(countedLocally()).toBeLessThan(providerPrompt);
		expect(counted()).toBe(countedLocally());
		session.agent.setModel(vision);
		expect(counted()).toBe(anchored);
		cfgImagesBlockImages.override(settings, true);
		expect(counted()).toBe(countedLocally());
	}, 30_000);
	it("rejects an image-bearing legacy anchor after blocking images, but retains an image-free one", async () => {
		const vision = getBundledModel("anthropic", "claude-sonnet-4-5");
		const providerPrompt = 50_000;
		const saved = (prompt: Message): Message[] => [
			prompt,
			{
				...providerReply(vision, providerPrompt),
				contextSnapshot: { promptTokens: providerPrompt, nonMessageTokens: 0, compactionEpoch: 0 },
			},
		];
		const withImage = await createImagePolicySession(
			vision,
			saved({ role: "user", content: [{ type: "text", text: "What is in this image?" }, PIXEL], timestamp: 1 }),
		);
		expect(withImage.session.getContextUsage()?.tokens).toBeGreaterThanOrEqual(providerPrompt);
		cfgImagesBlockImages.override(withImage.settings, true);
		expect(withImage.countedLocally()).toBeLessThan(providerPrompt);
		expect(withImage.session.getContextUsage()?.tokens).toBe(withImage.countedLocally());
		const textOnly = await createImagePolicySession(
			vision,
			saved({ role: "user", content: "What is in this file?", timestamp: 1 }),
		);
		cfgImagesBlockImages.override(textOnly.settings, true);
		expect(textOnly.session.getContextUsage()?.tokens).toBeGreaterThanOrEqual(providerPrompt);
	}, 30_000);
	it("persists the image policy captured at conversion even when the setting changes in flight", async () => {
		const api = "test-image-policy-in-flight";
		const vision = buildModel({
			id: "local-vision-model",
			name: "Local Vision Model",
			api,
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		} as ModelSpec<Api>) as Model<Api>;
		const { session, sessionManager, settings, countedLocally } = await createImagePolicySession(vision);
		const providerPrompt = 50_000;
		registerCustomApi(
			api,
			() => {
				cfgImagesBlockImages.override(settings, true);
				const stream = new AssistantMessageEventStream();
				const message = providerReply(vision, providerPrompt);
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message });
					stream.end(message);
				});
				return stream;
			},
			api,
		);
		cleanups.push(() => unregisterCustomApis(api));
		await session.prompt("What is in this image?", { images: [PIXEL] });
		const saved = sessionManager.getEntries().findLast(entry => entry.type === "message");
		if (saved?.type !== "message" || saved.message.role !== "assistant") throw new Error("Expected the saved reply");
		expect(cfgImagesBlockImages.get(settings)).toBe(true);
		expect(saved.message.contextSnapshot?.imagePlaceholder).toBeNull();
		expect(countedLocally()).toBeLessThan(providerPrompt);
		expect(session.getContextUsage()?.tokens).toBe(countedLocally());
	}, 30_000);
});

it("branch summaries keep older history behind a terminal image", async () => {
	const entries: SessionEntry[] = [
		{
			type: "message",
			id: "user-1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: { role: "user", content: "OLDER_BRANCH_FACT_20834", timestamp: 0 },
		},
		{
			type: "message",
			id: "bash-1",
			parentId: "user-1",
			timestamp: new Date(1).toISOString(),
			message: bashRun({ output: "SCREENSHOT_RUN_OUTPUT", images: [SCREENSHOT], timestamp: 1 }),
		},
	];
	let prompt = "";
	const model = buildModel({
		id: "mock-model",
		name: "mock-model",
		api: "mock",
		provider: "mock",
		baseUrl: "mock://",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 2_000,
		maxTokens: 32_768,
	});
	const result = await generateBranchSummary(entries, {
		model,
		reserveTokens: 1_000,
		apiKey: "mock",
		signal: new AbortController().signal,
		convertToLlm,
		completeImpl: async (_model, ctx) => {
			prompt = JSON.stringify(ctx.messages);
			return {
				role: "assistant",
				content: [{ type: "text", text: "branch summary text" }],
				api: "mock",
				provider: "mock",
				model: "mock-model",
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: 2,
			};
		},
	});
	expect(result.summary).toContain("branch summary text");
	expect(prompt).toContain("OLDER_BRANCH_FACT_20834");
	expect(prompt).toContain("SCREENSHOT_RUN_OUTPUT");
}, 15_000);
