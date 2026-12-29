import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { Api, AssistantMessage, completeSimple, Model } from "@oh-my-pi/pi-ai";
import type { ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type DescribeAttachedImagesDeps,
	describeAttachedImagesForTextModel,
	type StagedImageDescriptionFiles,
} from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { noConversation, ticketedCompleteImpl } from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// 1x1 transparent PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const visionModel: Model<"openai-responses"> = buildModel({
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
	contextWindow: 128000,
	maxTokens: 4096,
});

const textModel: Model<"openai-responses"> = { ...visionModel, id: "gpt-4.1-mini", input: ["text"] };
const cheaperVisionModel: Model<"openai-responses"> = {
	...visionModel,
	id: "gpt-4o-mini",
	cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
};

function makeCompleteStub(text: string): { calls: unknown[][]; fn: typeof completeSimple } {
	const calls: unknown[][] = [];
	const fn = (async (...args: unknown[]) => {
		calls.push(args);
		return {
			role: "assistant",
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			content: [{ type: "text", text }],
		} satisfies AssistantMessage;
	}) as typeof completeSimple;
	return { calls, fn };
}

function makeDeps(
	artifactsDir: string,
	available: Model<Api>[],
	completeImpl: typeof completeSimple,
	apiKey: string | undefined = "test-key",
): DescribeAttachedImagesDeps {
	return {
		activeModel: textModel,
		modelRegistry: {
			getAvailable: () => available,
			getApiKey: async () => apiKey,
			resolver: () => async () => apiKey,
		} as unknown as DescribeAttachedImagesDeps["modelRegistry"],
		settings: Settings.isolated(),
		localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => "test-session" },
		activeModelString: `${textModel.provider}/${textModel.id}`,
		completeImpl,
	};
}

describe("describeAttachedImagesForTextModel", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "vision-fallback-"));
	});

	afterEach(async () => {
		agentPauseGate.resume();
		await removeWithRetries(testDir);
	});

	it("saves the image under local:// and injects a vision description block", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const blocks = await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [textModel, visionModel], stub.fn),
		);

		expect(blocks).toHaveLength(1);
		const text = blocks[0]!.text;
		// Block wraps the local:// path and the description.
		const match = text.match(/^<image path="(local:\/\/[^"]+\.png)">\n([\s\S]*)\n<\/image>$/);
		expect(match).not.toBeNull();
		expect(match![2]).toBe("A man holding a red balloon.");

		// The vision model was actually consulted.
		expect(stub.calls).toHaveLength(1);

		// The image was persisted under <artifactsDir>/local and round-trips.
		const fileName = match![1].slice("local://".length);
		const saved = await fs.readFile(path.join(testDir, "local", fileName));
		expect(saved.toString("base64")).toBe(TINY_PNG_BASE64);
	});

	it("does not save or describe withdrawn images after a held credential lookup", async () => {
		const stub = makeCompleteStub("A retained image.");
		const deps = makeDeps(testDir, [textModel, visionModel], stub.fn);
		const retainedImage = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } as const;
		const retained = await describeAttachedImagesForTextModel([retainedImage], deps);
		expect(retained[0]?.text).toContain("A retained image.");
		const localDir = path.join(testDir, "local");
		const retainedFiles = await fs.readdir(localDir);
		expect(retainedFiles).toHaveLength(1);

		const checkingCredentials = Promise.withResolvers<void>();
		const credentials = Promise.withResolvers<string>();
		deps.modelRegistry.getApiKey = () => {
			checkingCredentials.resolve();
			return credentials.promise;
		};
		const controller = new AbortController();
		const pending = describeAttachedImagesForTextModel(
			[retainedImage, { ...retainedImage, data: RED_1X1_PNG_BASE64 }],
			deps,
			controller.signal,
		);
		await Promise.race([
			checkingCredentials.promise,
			pending.then(() => {
				throw new Error("Image fallback finished without requesting vision credentials");
			}),
		]);
		controller.abort();
		credentials.resolve("test-key");
		const blocks = await pending;

		expect(await fs.readdir(localDir)).toEqual(retainedFiles);
		expect((await fs.readFile(path.join(localDir, retainedFiles[0]!))).toString("base64")).toBe(TINY_PNG_BASE64);
		expect(stub.calls).toHaveLength(1);
		expect(blocks).toEqual([]);
	});

	it("counts each description against the session's cost cap and describes nothing at it", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const billed = (async (...args: Parameters<typeof completeSimple>) => {
			const message = await stub.fn(...args);
			message.usage.cost.total = 1.2;
			return message;
		}) as typeof completeSimple;
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
		// The session's transport is the send point, which reads the cost gate; the stub is the provider below it.
		const provider = vi.spyOn(ai, "completeSimple").mockImplementation(billed);
		const sendPoint = ticketedCompleteImpl(noConversation("attached-image-description"));
		const deps = {
			...makeDeps(testDir, [textModel, visionModel], sendPoint as unknown as typeof completeSimple),
			costGate,
		};
		const image = { type: "image" as const, data: TINY_PNG_BASE64, mimeType: "image/png" };

		try {
			await describeAttachedImagesForTextModel([image], deps);
			expect(costGate.spent).toBe(1.2);
			const capped = await describeAttachedImagesForTextModel([image], deps);

			expect(stub.calls).toHaveLength(1);
			expect(capped[0]!.text).not.toContain("red balloon");
		} finally {
			provider.mockRestore();
		}
	});

	it("chooses the cheaper available vision model instead of catalog order", async () => {
		const unpriced = {
			...visionModel,
			id: "unpriced-vision",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const stub = makeCompleteStub("description");
		await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [textModel, unpriced, visionModel, cheaperVisionModel], stub.fn),
		);

		expect(stub.calls[0]?.[0]).toMatchObject({ id: "gpt-4o-mini" });
	});

	it("prefers a declared free vision model over a paid one listed after it", async () => {
		const free = {
			...visionModel,
			id: "free-vision",
			pricingStatus: "free" as const,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const stub = makeCompleteStub("description");
		await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [textModel, free, cheaperVisionModel], stub.fn),
		);

		expect(stub.calls[0]?.[0]).toMatchObject({ id: "free-vision" });
	});

	it("keeps a configured vision role ahead of the cheaper fallback", async () => {
		const stub = makeCompleteStub("description");
		const deps = makeDeps(testDir, [textModel, visionModel, cheaperVisionModel], stub.fn);
		deps.settings = Settings.isolated({ modelRoles: { vision: "openai/gpt-4o" } });
		await describeAttachedImagesForTextModel([{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }], deps);

		expect(stub.calls[0]?.[0]).toMatchObject({ id: "gpt-4o" });
	});

	it("saves the image but emits a no-vision note when no vision model is available", async () => {
		const stub = makeCompleteStub("should not be used");
		const blocks = await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [textModel], stub.fn),
		);

		expect(blocks).toHaveLength(1);
		// No vision-capable model -> no model call, but a note + saved artifact.
		expect(stub.calls).toHaveLength(0);
		expect(blocks[0]!.text).toContain("No vision-capable model");

		const match = blocks[0]!.text.match(/path="local:\/\/([^"]+)"/);
		expect(match).not.toBeNull();
		const saved = await fs.readFile(path.join(testDir, "local", match![1]));
		expect(saved.toString("base64")).toBe(TINY_PNG_BASE64);
	});

	it.each(["complete", "wrong bytes", "directory"])("publishes only usable attachment files (%s)", async collision => {
		const stub = makeCompleteStub("should not be used");
		const artifactsDir = path.join(testDir, "artifacts");
		const deps = makeDeps(artifactsDir, [textModel], stub.fn);
		let staged: StagedImageDescriptionFiles | undefined;
		deps.deferSave = files => {
			staged = files;
		};
		// Span two read chunks so a matching prefix cannot hide a mismatched tail.
		const bytes = Buffer.alloc(64 * 1024 + 1, 0x61);
		const blocks = await describeAttachedImagesForTextModel(
			[
				{ type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
				{ type: "image", data: RED_1X1_PNG_BASE64, mimeType: "image/png" },
			],
			deps,
		);
		expect(stub.calls).toHaveLength(0);
		expect(blocks).toHaveLength(2);
		for (const block of blocks) expect(block.text).toContain("No vision-capable model");
		const localDir = path.join(artifactsDir, "local");
		const [existing, fresh] = blocks.map(block =>
			path.join(localDir, block.text.match(/path="local:\/\/([^"]+)"/)![1]!),
		);
		expect(await Bun.file(existing!).exists()).toBe(false);
		expect(await Bun.file(fresh!).exists()).toBe(false);
		await fs.mkdir(localDir, { recursive: true });
		const competingBytes = Buffer.from(bytes);
		if (collision === "wrong bytes") competingBytes[competingBytes.length - 1] = 0;
		if (collision === "directory") await fs.mkdir(existing!);
		else await fs.writeFile(existing!, competingBytes);

		if (!staged) throw new Error("No deferred image publication");
		expect(staged.publish()).toEqual(collision === "complete" ? blocks : [blocks[1]]);

		if (collision === "directory") expect((await fs.stat(existing!)).isDirectory()).toBe(true);
		else expect(await fs.readFile(existing!)).toEqual(competingBytes);
		expect((await fs.readFile(fresh!)).toString("base64")).toBe(RED_1X1_PNG_BASE64);
		expect(await fs.readdir(testDir)).toEqual(["artifacts"]);
	});

	it("rolls back only new attachment links after a late collision", async () => {
		const stub = makeCompleteStub("should not be used");
		const artifactsDir = path.join(testDir, "artifacts");
		const deps = makeDeps(artifactsDir, [textModel], stub.fn);
		let staged: StagedImageDescriptionFiles | undefined;
		deps.deferSave = files => {
			staged = files;
		};
		const resized = await new Bun.Image(Buffer.from(TINY_PNG_BASE64, "base64"))
			.resize(2, 2, { fit: "fill", filter: "nearest" })
			.png()
			.toBase64();
		const blocks = await describeAttachedImagesForTextModel(
			[TINY_PNG_BASE64, RED_1X1_PNG_BASE64, resized].map(data => ({ type: "image", data, mimeType: "image/png" })),
			deps,
		);
		if (!staged) throw new Error("No deferred image publication");
		const localDir = path.join(artifactsDir, "local");
		const [reused, fresh, blocked] = blocks.map(block =>
			path.join(localDir, block.text.match(/path="local:\/\/([^"]+)"/)![1]!),
		);
		await fs.mkdir(localDir, { recursive: true });
		const existingBytes = Buffer.from(TINY_PNG_BASE64, "base64");
		await fs.writeFile(reused!, existingBytes);
		const publication = staged.preparePublication();
		expect(publication.replacements).toBeUndefined();
		expect(await fs.readdir(localDir)).toEqual([path.basename(reused!)]);
		await fs.mkdir(blocked!);
		const rollback: Array<() => void> = [];
		expect(publication.publish(rollback)).toEqual(blocks.slice(0, 2));
		expect(rollback).toHaveLength(1);
		for (const unlink of rollback) unlink();
		expect(await Bun.file(fresh!).exists()).toBe(false);
		expect(await fs.readFile(reused!)).toEqual(existingBytes);
		expect((await fs.stat(blocked!)).isDirectory()).toBe(true);
		await fs.rmdir(blocked!);
		rollback.length = 0;
		expect(publication.publish(rollback)).toBeUndefined();
		expect(rollback).toHaveLength(1);
		expect(await Bun.file(blocked!).exists()).toBe(false);
		for (const unlink of rollback) unlink();

		expect(staged.publish()).toEqual(blocks);
		expect((await fs.readFile(fresh!)).toString("base64")).toBe(RED_1X1_PNG_BASE64);
		expect((await fs.readFile(blocked!)).toString("base64")).toBe(resized);
	});

	it("removes closed staging without exposing any local attachment", async () => {
		const stub = makeCompleteStub("should not be used");
		const deps = makeDeps(path.join(testDir, "artifacts"), [textModel], stub.fn);
		const withdrawal = new AbortController();
		deps.discardSignal = withdrawal.signal;
		let staged: StagedImageDescriptionFiles | undefined;
		deps.deferSave = files => {
			staged = files;
		};
		const blocks = await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			deps,
		);
		expect(blocks).toHaveLength(1);
		const [stage] = await fs.readdir(testDir);
		expect(stage).toMatch(/^\.image-/);
		const names = await fs.readdir(path.join(testDir, stage!));
		expect(names).toHaveLength(1);
		expect((await fs.readFile(path.join(testDir, stage!, names[0]!))).toString("base64")).toBe(TINY_PNG_BASE64);
		expect(await fs.readdir(testDir)).toEqual([stage!]);

		withdrawal.abort();
		if (!staged) throw new Error("No deferred image publication");
		expect(staged.publish()).toEqual([]);
		expect(await fs.readdir(testDir)).toEqual([]);
	});

	it("falls back to a note when the vision model returns no text", async () => {
		const stub = makeCompleteStub("   ");
		const blocks = await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [textModel, visionModel], stub.fn),
		);

		expect(stub.calls).toHaveLength(1);
		expect(blocks[0]!.text).toContain("Image description unavailable");
	});

	it("is content-addressed: identical images reuse one saved file path", async () => {
		const image = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } as const;
		const stub = makeCompleteStub("desc");
		const blocks = await describeAttachedImagesForTextModel(
			[image, image],
			makeDeps(testDir, [textModel, visionModel], stub.fn),
		);

		const paths = blocks.map(b => b.text.match(/path="(local:\/\/[^"]+)"/)![1]);
		expect(paths[0]).toBe(paths[1]);
	});
	it("treats a wire-stripped completions model as text-only when resolving the vision model", async () => {
		const stripped = buildModel({
			id: "deepseek-v4-flash",
			name: "deepseek-v4-flash",
			api: "openai-completions",
			provider: "myproxy",
			baseUrl: "https://proxy.example.com/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
			compat: { stripImageInput: true },
		} as ModelSpec);
		const stub = makeCompleteStub("should not be used");
		const blocks = await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [stripped], stub.fn),
		);
		expect(stub.calls).toHaveLength(0);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.text).toContain("No vision-capable model");
	});

	it("holds the paid description at the gate when a pause lands while the api key resolves", async () => {
		// The caller holds before this helper runs, so a `/pause` entered while
		// the key resolves or the image is written must stop the vision call.
		const stub = makeCompleteStub("A man holding a red balloon.");
		const deps: DescribeAttachedImagesDeps = {
			...makeDeps(testDir, [textModel, visionModel], stub.fn),
			modelRegistry: {
				getAvailable: () => [textModel, visionModel],
				getApiKey: async () => {
					agentPauseGate.pause(); // the user pauses while this await runs
					return "test-key";
				},
				resolver: () => async () => "test-key",
			} as unknown as DescribeAttachedImagesDeps["modelRegistry"],
		};

		const run = describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			deps,
		);
		// The saved file proves the work reached the step before the call.
		const deadline = Date.now() + 2_000;
		while ((await fs.readdir(path.join(testDir, "local")).catch(() => [])).length === 0) {
			if (Date.now() > deadline) throw new Error("the image was never saved");
			await Bun.sleep(1);
		}
		await Bun.sleep(5); // room for a call the gate should have stopped
		expect(stub.calls).toHaveLength(0);

		agentPauseGate.resume();
		const blocks = await run;
		expect(stub.calls).toHaveLength(1);
		expect(blocks[0]!.text).toContain("red balloon");
	});

	it("holds a provider-made redispatch of the description at the gate", async () => {
		// The retries `completeSimple` makes itself never re-enter this module,
		// so the request carries a hook each of them goes through.
		const stub = makeCompleteStub("A man holding a red balloon.");
		await describeAttachedImagesForTextModel(
			[{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
			makeDeps(testDir, [textModel, visionModel], stub.fn),
		);
		const options = stub.calls[0]?.[2] as { beforeDispatch?: () => Promise<void> } | undefined;
		const beforeDispatch = options?.beforeDispatch;
		if (!beforeDispatch) throw new Error("the vision request carries no dispatch hold");

		agentPauseGate.pause();
		let released = false;
		const held = beforeDispatch().then(() => {
			released = true;
		});
		await Bun.sleep(5);
		expect(released).toBe(false);

		agentPauseGate.resume();
		await held;
		expect(released).toBe(true);
	});

	it("W10b: withdrawal closes the dispatch gate for a pending description retry", async () => {
		const image = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } as const;
		const described = makeCompleteStub("a description from the first request");
		const controller = new AbortController();
		const received = await describeAttachedImagesForTextModel(
			[image],
			makeDeps(testDir, [textModel, visionModel], described.fn),
			controller.signal,
		);
		expect(received[0]?.text).toContain("a description from the first request");
		const options = described.calls[0]?.[2] as { beforeDispatch?: () => void | Promise<void> } | undefined;
		const beforeDispatch = options?.beforeDispatch;
		if (!beforeDispatch) throw new Error("the vision request carries no dispatch hold");

		agentPauseGate.pause();
		const retry = beforeDispatch();
		const cancelled = new DOMException("queued input withdrawn", "AbortError");
		controller.abort(cancelled);
		await expect(retry).rejects.toBe(cancelled);
		agentPauseGate.resume();
		await expect(beforeDispatch()).rejects.toBe(cancelled);
	});
});
