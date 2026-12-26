import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core";
import { defaultConvertToLlm } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Message, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { CompactionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile, resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getBlobsDir, isRecord } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { ONE_PIXEL_PNG } from "./helpers/skill-image-vision";

const IMAGE_URL = `data:image/png;base64,${ONE_PIXEL_PNG}`;
const IMAGE_BYTES = Buffer.from(ONE_PIXEL_PNG, "base64");
const IMAGE_HASH = new Bun.SHA256().update(IMAGE_BYTES).digest("hex");
const IMAGE_REF = `blob:sha256:${IMAGE_HASH}`;
const PROMPT_TEXT = "Keep this screenshot available for later turns.";
const COMPACTION_SSE = [
	{
		type: "response.output_item.done",
		output_index: 0,
		item: { type: "compaction", encrypted_content: "retained-image-state" },
	},
	{ type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101 } } },
]
	.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
	.join("");

const V2_MODEL: Model = {
	...getBundledModel("openai", "gpt-5.1")!,
	contextWindow: 372_000,
	preferWebsockets: false,
	remoteCompaction: { enabled: true, v2StreamingEnabled: true },
};

const CODEX_V2_MODEL: Model = {
	...V2_MODEL,
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.example/backend-api",
	remoteCompaction: {
		enabled: true,
		v2StreamingEnabled: true,
		v2Endpoint: "https://chatgpt.example/backend-api/codex/responses",
	},
};

function imageTier(): SessionBlobTier {
	const blobs = new Map<string, Buffer>([[IMAGE_HASH, IMAGE_BYTES]]);
	const tier: SessionBlobTier = {
		store(hash, bytes) {
			blobs.set(hash, Buffer.from(bytes));
		},
		async sizes(hashes) {
			return new Map(
				hashes.flatMap(hash => {
					const bytes = blobs.get(hash);
					return bytes ? [[hash, bytes.length] as const] : [];
				}),
			);
		},
		async read(hashes, visit) {
			for (const hash of hashes) {
				const bytes = blobs.get(hash);
				if (bytes) await visit(hash, bytes);
			}
		},
		async repair() {
			return 0;
		},
		async reference() {},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
	if (process.env.OMP_TEST_BUFFERED_BLOB_RESTORE !== "1") {
		tier.readToFile = async (hash, destination) => {
			const bytes = blobs.get(hash);
			if (!bytes) throw new Error(`Unknown fixture blob: ${hash}`);
			return await Bun.write(destination, bytes);
		};
	}
	return tier;
}

class TieredFileStorage extends FileSessionStorage {
	constructor(readonly blobTier: SessionBlobTier) {
		super();
	}
}

class TieredMemoryStorage extends MemorySessionStorage {
	constructor(readonly blobTier: SessionBlobTier) {
		super();
	}
}

async function restoredImageMessage(tier: SessionBlobTier): Promise<UserMessage> {
	const message: UserMessage = {
		role: "user",
		content: [
			{ type: "text", text: PROMPT_TEXT },
			{ type: "image", mimeType: "image/png", data: IMAGE_REF },
		],
		timestamp: 1,
	};
	const entry: SessionMessageEntry = {
		type: "message",
		id: "image",
		parentId: null,
		timestamp: new Date(1).toISOString(),
		message,
	};
	const store = new BlobStore(getBlobsDir(), tier);
	await resolveBlobRefsInEntries([entry], store);
	expect(await store.get(IMAGE_HASH)).toEqual(IMAGE_BYTES);
	expect(Array.isArray(message.content) && message.content[1]).toEqual({
		type: "image",
		mimeType: "image/png",
		data: tier.readToFile ? IMAGE_REF : ONE_PIXEL_PNG,
	});
	return message;
}

function assistantTurn(model: Model, timestamp: number, text: string, cacheRead = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 200,
			output: 150,
			cacheRead,
			cacheWrite: 0,
			totalTokens: cacheRead + 350,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function inputImageUrls(input: unknown): unknown[] {
	return (Array.isArray(input) ? input : []).flatMap(item => {
		if (!isRecord(item) || !Array.isArray(item.content)) return [];
		return item.content
			.filter(isRecord)
			.filter(part => part.type === "input_image")
			.map(part => part.image_url);
	});
}

async function replayInput(model: Model, messages: Message[]): Promise<unknown> {
	if (model.api === "openai-codex-responses") {
		const body = await buildTransformedCodexRequestBody(
			model as Model<"openai-codex-responses">,
			{ messages },
			undefined,
		);
		return body.input;
	}
	return buildParams(model as Model<"openai-responses">, { messages }, undefined, undefined).params.input;
}

function captureCompactionRequests(): Array<Record<string, unknown>> {
	const bodies: Array<Record<string, unknown>> = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			const items = Array.isArray(body.input) ? body.input : [];
			const last: unknown = items.at(-1);
			if (!isRecord(last) || last.type !== "compaction_trigger") {
				throw new Error(`Unexpected request: ${String(input)}`);
			}
			bodies.push(body);
			return new Response(COMPACTION_SSE, { headers: { "content-type": "text/event-stream" } });
		}),
	);
	return bodies;
}

function replacementHistoryOf(holder: { preserveData?: Record<string, unknown> }): {
	items: Array<Record<string, unknown>>;
	retainedImageCount: unknown;
} {
	const native = holder.preserveData?.openaiRemoteCompaction;
	if (!isRecord(native) || !Array.isArray(native.replacementHistory)) {
		throw new Error("Expected preserved V2 replacement history");
	}
	return {
		items: native.replacementHistory.filter(isRecord),
		retainedImageCount: native.retainedImageCount,
	};
}

describe("V2 compaction with file-backed retained images", () => {
	const dirs = useTempAgentDir("omp-compaction-file-images-");
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["Responses", V2_MODEL],
		["Codex", CODEX_V2_MODEL],
	] as const)(
		"%s replays cached image bytes from persisted replacement history after a reopen",
		async (_name, model) => {
			await using kit = new LeanSessionKit("@compaction-file-images-", { keys: [model.provider] });
			const tier = imageTier();
			const prompt = await restoredImageMessage(tier);
			const promptContent = structuredClone(prompt.content);
			const storage = new TieredFileStorage(tier);
			const manager = SessionManager.create(dirs.cwd, kit.dir.join("sessions"), storage, {
				suppressBreadcrumb: true,
			});
			manager.appendMessage(prompt);
			manager.appendMessage(assistantTurn(model, 2, "Earlier detailed answer. ".repeat(500)));
			manager.appendMessage({ role: "user", content: "Continue with the same screenshot.", timestamp: 3 });
			manager.appendMessage(assistantTurn(model, 4, "Ready."));
			vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
			vi.spyOn(kit.modelRegistry, "getApiKey").mockResolvedValue("test-key");
			const requests = captureCompactionRequests();
			const session = await kit.start({
				cwd: dirs.cwd,
				agentDir: dirs.dir,
				sessionManager: manager,
				model,
				settings: Settings.isolated({
					"compaction.autoContinue": false,
					"compaction.keepRecentTokens": 1,
					"compaction.methodOrder": ["remote"],
					"contextPromotion.enabled": false,
				}),
			});
			session.subscribe(() => {});

			await session.compact();
			await session.waitForIdle();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			expect(inputImageUrls(requests[0]?.input)).toEqual([IMAGE_URL]);
			expect(prompt.content).toEqual(promptContent);
			await kit.disposeSessions();

			const persisted = (await loadEntriesFromFile(file, storage)).findLast(
				(entry): entry is CompactionEntry => entry.type === "compaction",
			);
			if (!persisted) throw new Error("Expected the committed compaction entry");

			const reopened = await SessionManager.open(file, undefined, storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				const context = reopened.buildSessionContext({ model });
				const replayed = await reopened.resolveRequestImages(defaultConvertToLlm(context.messages));
				expect(inputImageUrls(await replayInput(model, replayed))).toEqual([IMAGE_URL]);
				expect(replacementHistoryOf(persisted).retainedImageCount).toBe(1);
			} finally {
				await reopened.close();
			}
		},
		30_000,
	);

	it("sends and retains the cached image bytes in advisor V2 compaction", async () => {
		const tier = imageTier();
		const prompt = await restoredImageMessage(tier);
		const promptContent = structuredClone(prompt.content);
		const primary = createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] });
		const review = createMockModel({ provider: "openai", responses: [{ content: ["advisor reviewed"] }] });
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime(V2_MODEL.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, `${dirs.dir}/models.yml`);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([V2_MODEL]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: primary, systemPrompt: [], tools: [] },
				streamFn: primary.stream,
				getApiKey: () => "test-key",
			}),
			sessionManager: SessionManager.inMemory(dirs.cwd, new TieredMemoryStorage(tier)),
			settings: Settings.isolated({
				"advisor.syncBacklog": "1",
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote"],
				"contextPromotion.enabled": false,
				modelRoles: { advisor: `${V2_MODEL.provider}/${V2_MODEL.id}` },
			}),
			modelRegistry,
			advisorStreamFn: review.stream,
		});
		try {
			expect(session.setAdvisorEnabled(true)).toBe(true);
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected the advisor agent");
			advisor.setModel(V2_MODEL);
			advisor.replaceMessages([
				prompt,
				assistantTurn(V2_MODEL, 2, "Earlier review of the screenshot.", 371_200),
				assistantTurn(V2_MODEL, 3, "Another earlier review.", 371_200),
			]);
			const requests = captureCompactionRequests();

			await session.prompt("Review the current update.");

			const summary = advisor.state.messages.find(
				(message): message is CompactionSummaryMessage & { preserveData?: Record<string, unknown> } =>
					message.role === "compactionSummary",
			);
			if (!summary) throw new Error("Expected an advisor native compaction summary");
			const retained = replacementHistoryOf(summary);
			expect(inputImageUrls(requests[0]?.input)).toEqual([IMAGE_URL]);
			expect(inputImageUrls(retained.items)).toEqual([IMAGE_URL]);
			expect(retained.retainedImageCount).toBe(1);
			expect(prompt.content).toEqual(promptContent);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}, 30_000);
});
