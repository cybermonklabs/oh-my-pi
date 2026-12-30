/**
 * The image count clamp keeps dropping the images its last forced drop chose, so the requests after it read the
 * prompt cache. These cases check that a restarted process drops the same images instead of making a new forced drop
 * of another set at its first request.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { ProviderImageClamp, sessionImageDropRecord } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	gatewayModelsYml,
	gatewaySessionOptions,
	imagesPerMessage,
	type MessagesRequest,
	mockGatewayFetch,
} from "./helpers/anthropic-gateway";
import { ONE_PIXEL_PNG } from "./helpers/skill-image-vision";

/** The gateway's claude-opus-5-5 on a host that takes four images per request. */
const MODELS_YML = gatewayModelsYml(1_000_000, 4);

/** A prompt and the images it attaches. */
interface Turn {
	text: string;
	images: number;
}

describe("image count clamp across a restart", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** One process on the session file (a new session without one): sends each turn, then exits. */
	async function runProcess(
		tempDir: TempDir,
		turns: Turn[],
		sessionFile?: string,
		compaction = false,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const { requests, restore } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": compaction }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			for (const turn of turns) {
				const images: ImageContent[] = Array.from({ length: turn.images }, () => ({
					type: "image",
					data: ONE_PIXEL_PNG,
					mimeType: "image/png",
				}));
				await session.prompt(turn.text, turn.images > 0 ? { images } : undefined);
			}
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
			restore();
		}
	}

	it("sends the images the previous process sent at the first request after a resume", async () => {
		using tempDir = TempDir.createSync("@pi-image-drops-resume-");
		await Bun.write(tempDir.join("models.yml"), MODELS_YML);
		// The second turn's images pass the budget: the forced drop keeps its three and drops the first turn's.
		const live = await runProcess(tempDir, [
			{ text: "first screenshots", images: 3 },
			{ text: "second screenshots", images: 3 },
			{ text: "third screenshot", images: 1 },
		]);
		const resumed = await runProcess(tempDir, [{ text: "what changed?", images: 0 }], live.sessionFile);

		const lastBefore = live.requests.at(-1);
		const firstAfter = resumed.requests[0];
		if (!lastBefore || !firstAfter) throw new Error("Expected a request in each process");
		expect(imagesPerMessage(lastBefore).reduce((sum, count) => sum + count, 0)).toBe(4);
		expect(imagesPerMessage(firstAfter).slice(0, lastBefore.messages.length)).toEqual(imagesPerMessage(lastBefore));
		expect(continuesCachedPrompt(lastBefore, firstAfter)).toBe(true);
	}, 30_000);

	// If this regresses, the model misses an image: the drop of another branch stands over this branch's own.
	it("drops this branch's images when the first prompt copies its drop after a newer one of another branch", async () => {
		using tempDir = TempDir.createSync("@pi-image-drops-recovered-branch-");
		await Bun.write(tempDir.join("models.yml"), MODELS_YML);
		const model = new ModelRegistry(createInMemoryAuthStorage(), tempDir.join("models.yml")).find(
			"anthropic",
			"claude-opus-5-5",
		);
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const user = (text: string, timestamp: number, images: number) => ({
			role: "user" as const,
			timestamp,
			content: [
				{ type: "text" as const, text },
				...Array.from({ length: images }, () => ({
					type: "image" as const,
					data: ONE_PIXEL_PNG,
					mimeType: "image/png",
				})),
			],
		});
		const written = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const clamp = new ProviderImageClamp(undefined, sessionImageDropRecord(written));
		const [first, here, elsewhere] = [user("first", 10, 4), user("here", 20, 1), user("elsewhere", 30, 4)];
		const root = written.appendMessage(first);
		// The prompt after a resume recovers from this reply: it copies the rows after it to the end of the session.
		written.appendMessage({
			...createAssistantMessage(""),
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			stopReason: "length",
			timestamp: 11,
		});
		written.appendMessage(here);
		clamp.clampImageCount({ messages: [first, here] }, model);
		const leaf = written.getLeafId()!;
		written.branch(root);
		written.appendMessage(elsewhere);
		clamp.clampImageCount({ messages: [first, elsewhere] }, model);
		written.branch(leaf);
		written.appendThinkingLevelChange("high");
		await written.flush();
		const file = written.getSessionFile()!;
		await written.close();

		const { requests } = await runProcess(tempDir, [{ text: "compare", images: 2 }], file, true);
		expect(imagesPerMessage(requests[0]!)).toEqual([1, 1, 2]);
	});
});
