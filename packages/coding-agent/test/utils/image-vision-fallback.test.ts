import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { agentPauseGate, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Api, Context, completeSimple, ImageContent, Model, TextContent } from "@oh-my-pi/pi-ai";
import type { ModelSpec, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type DescribeAttachedImagesDeps,
	describeAttachedImagesForTextModel,
	ImageDescriptions,
	type StagedImageDescriptionFiles,
} from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../helpers/ucodingagen14";

// 1x1 transparent PNG, and a second, distinct 1x1 red PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const RED_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
const image = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const TINY = image(TINY_PNG_BASE64);
/** Distinct (undecodable) images labelled by index. */
const images = (count: number, label = "image") =>
	Array.from({ length: count }, (_, index) => image(Buffer.from(`${label} ${index}`).toString("base64")));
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
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** An openai-completions proxy model declaring image input, with the given compat. */
function proxyModel(compat: ModelSpec["compat"]): Model<Api> {
	return buildModel({
		id: "deepseek-v4-flash",
		name: "deepseek-v4-flash",
		api: "openai-completions",
		provider: "myproxy",
		baseUrl: "https://proxy.example.com/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: ZERO_COST,
		contextWindow: 128_000,
		maxTokens: 8_192,
		compat,
	} as ModelSpec);
}

type CompleteArgs = [model: Model<Api>, context: Context, options?: SimpleStreamOptions];

/** A completion stub answering `text`, recording its calls. */
function makeCompleteStub(text: string) {
	const calls: CompleteArgs[] = [];
	const fn = (async (...args: CompleteArgs) => {
		calls.push(args);
		const usage = { ...assistantMessage().usage, input: 1, output: 1, totalTokens: 2 };
		return assistantMessage([{ type: "text", text }], {
			api: visionModel.api,
			provider: visionModel.provider,
			model: visionModel.id,
			usage,
		});
	}) as typeof completeSimple;
	return { calls, fn };
}

let artifacts: TempDir;
beforeEach(() => {
	artifacts = TempDir.createSync("vision-fallback-");
});
afterEach(async () => {
	// The gate is process-global: a failed assertion inside a pause would strand every later test.
	agentPauseGate.resume();
	vi.restoreAllMocks();
	await artifacts.remove();
});

function makeDeps(
	available: Model<Api>[],
	completeImpl: typeof completeSimple,
	settings = Settings.isolated(),
	artifactsDir = artifacts.path(),
) {
	const deps: DescribeAttachedImagesDeps = {
		activeModel: textModel,
		modelRegistry: {
			getAvailable: () => {
				if (cfgOffline.get(deps.settings)) throw new Error("Offline mode read every provider's catalog");
				return available;
			},
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				available.filter(model => providers.has(model.provider)),
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as DescribeAttachedImagesDeps["modelRegistry"],
		settings,
		localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => "test-session" },
		activeModelString: `${textModel.provider}/${textModel.id}`,
		completeImpl,
	};
	return deps;
}

/** The saved artifact a block's `local://` path points at, as base64. */
async function savedImage(text: string): Promise<string> {
	const file = text.match(/path="local:\/\/([^"]+)"/)![1]!;
	const bytes = await Bun.file(artifacts.join("local", file)).bytes();
	return Buffer.from(bytes).toString("base64");
}

/** A result in which every image is expected to have its block; any image without one fails the case. */
function savedBlocks(blocks: readonly (TextContent | undefined)[]): TextContent[] {
	const saved = blocks.filter((block): block is TextContent => block !== undefined);
	expect(saved).toHaveLength(blocks.length);
	return saved;
}

describe("describeAttachedImagesForTextModel", () => {
	it("saves the image under local:// and injects a vision description block", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const deps = makeDeps([textModel, visionModel], stub.fn);
		const [block, ...rest] = await describeAttachedImagesForTextModel([TINY], deps);

		expect(rest).toEqual([]);
		expect(block!.text).toMatch(/^<image path="local:\/\/[^"]+\.png">\nA man holding a red balloon\.\n<\/image>$/);
		expect(stub.calls).toHaveLength(1);
		expect(await savedImage(block!.text)).toBe(TINY_PNG_BASE64);
	});

	it("does not save or describe withdrawn images after a held credential lookup", async () => {
		const stub = makeCompleteStub("A retained image.");
		const deps = makeDeps([textModel, visionModel], stub.fn);
		const retainedImage = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" } as const;
		const retained = await describeAttachedImagesForTextModel([retainedImage], deps);
		expect(retained[0]?.text).toContain("A retained image.");
		const localDir = artifacts.join("local");
		// The accepted image is the file its block names; its saved description sits beside it.
		const retainedName = retained[0]!.text.match(/path="local:\/\/([^"]+)"/)![1]!;
		const retainedDescription = `${retainedName}.description.md`;
		const retainedFiles = (await fs.readdir(localDir)).sort();
		expect(retainedFiles).toEqual([retainedName, retainedDescription].sort());
		expect((await fs.readFile(path.join(localDir, retainedName))).toString("base64")).toBe(TINY_PNG_BASE64);
		expect(await fs.readFile(path.join(localDir, retainedDescription), "utf8")).toBe("A retained image.");
		expect(stub.calls).toHaveLength(1);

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

		expect((await fs.readdir(localDir)).sort()).toEqual(retainedFiles);
		expect((await fs.readFile(path.join(localDir, retainedName))).toString("base64")).toBe(TINY_PNG_BASE64);
		expect(await fs.readFile(path.join(localDir, retainedDescription), "utf8")).toBe("A retained image.");
		expect(stub.calls).toHaveLength(1);
		expect(blocks).toEqual([]);
	});

	it("counts each description against the session's cost cap and describes nothing at it", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const billed = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			message.usage.cost.total = 1.2;
			return message;
		}) as typeof completeSimple;
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
		const deps = { ...makeDeps([textModel, visionModel], billed), costGate };
		await describeAttachedImagesForTextModel([TINY], deps);
		expect(costGate.spent).toBe(1.2);
		// A different image: the first one's saved description would be reused without a request.
		const capped = await describeAttachedImagesForTextModel([image(RED_PNG_BASE64)], deps);

		expect(stub.calls).toHaveLength(1);
		expect(capped[0]!.text).not.toContain("red balloon");
	});

	it("journals each description once as usage-only `image-describe`", async () => {
		const usageLedger = SessionManager.inMemory();
		await describeAttachedImagesForTextModel([TINY], {
			...makeDeps([textModel, visionModel], makeCompleteStub("A balloon.").fn),
			usageLedger,
		});

		const journaled = usageLedger.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toHaveLength(1);
		expect(journaled[0]).toMatchObject({
			purpose: "image-describe",
			model: visionModel.id,
			usage: { input: 1, output: 1, totalTokens: 2 },
		});
		// The description is already in the transcript, and the request text is a fixed instruction.
		expect(journaled[0]).not.toHaveProperty("completion");
	});

	const elsewhere = { ...cheaperVisionModel, provider: "elsewhere", id: "elsewhere-vision" };
	it.each([
		[
			"the cheaper available vision model instead of catalog order",
			[textModel, { ...visionModel, id: "unpriced-vision", cost: ZERO_COST }, visionModel, cheaperVisionModel],
			{},
			{ id: "gpt-4o-mini" },
		],
		[
			"a declared free vision model over a paid one listed after it",
			[
				textModel,
				{ ...visionModel, id: "free-vision", pricingStatus: "free" as const, cost: ZERO_COST },
				cheaperVisionModel,
			],
			{},
			{ id: "free-vision" },
		],
		[
			"a configured vision role ahead of the cheaper fallback",
			[textModel, visionModel, cheaperVisionModel],
			{ modelRoles: { vision: "openai/gpt-4o" } },
			{ id: "gpt-4o" },
		],
		[
			"the active model's provider in offline mode, over the vision role",
			[textModel, elsewhere, visionModel],
			{ "models.offline": true, modelRoles: { vision: "elsewhere/elsewhere-vision" } },
			{ provider: "openai", id: "gpt-4o" },
		],
	])("chooses %s", async (_name, available, settings, expected) => {
		const stub = makeCompleteStub("description");
		await describeAttachedImagesForTextModel([TINY], makeDeps(available, stub.fn, Settings.isolated(settings)));
		expect(stub.calls).toHaveLength(1);
		expect(stub.calls[0]![0]).toMatchObject(expected);
	});

	it.each([
		["no vision model is available", [textModel], {}, "No vision-capable model"],
		[
			"the only image model is a wire-stripped completions model",
			[proxyModel({ stripImageInput: true })],
			{},
			"No vision-capable model",
		],
		// The note names the provider offline mode holds the session to.
		[
			"offline mode leaves only another provider's vision model",
			[textModel, { ...visionModel, provider: "elsewhere" }],
			{ "models.offline": true },
			"openai",
		],
	])("saves the image but emits a note when %s", async (_name, available, settings, note) => {
		const stub = makeCompleteStub("should not be used");
		const deps = makeDeps(available, stub.fn, Settings.isolated(settings));
		const blocks = await describeAttachedImagesForTextModel([TINY], deps);

		expect(stub.calls).toHaveLength(0);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.text).toContain(note);
		expect(await savedImage(blocks[0]!.text)).toBe(TINY_PNG_BASE64);
	});

	it.each(["complete", "wrong bytes", "directory"])("publishes only usable attachment files (%s)", async collision => {
		const testDir = artifacts.path();
		const stub = makeCompleteStub("should not be used");
		const artifactsDir = path.join(testDir, "artifacts");
		const deps = makeDeps([textModel], stub.fn, Settings.isolated(), artifactsDir);
		let staged: StagedImageDescriptionFiles | undefined;
		deps.deferSave = files => {
			staged = files;
		};
		// Span two read chunks so a matching prefix cannot hide a mismatched tail.
		const bytes = Buffer.alloc(64 * 1024 + 1, 0x61);
		const described = await describeAttachedImagesForTextModel(
			[
				{ type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
				{ type: "image", data: RED_1X1_PNG_BASE64, mimeType: "image/png" },
			],
			deps,
		);
		const blocks = savedBlocks(described);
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
		const testDir = artifacts.path();
		const stub = makeCompleteStub("should not be used");
		const artifactsDir = path.join(testDir, "artifacts");
		const deps = makeDeps([textModel], stub.fn, Settings.isolated(), artifactsDir);
		let staged: StagedImageDescriptionFiles | undefined;
		deps.deferSave = files => {
			staged = files;
		};
		const resized = await new Bun.Image(Buffer.from(TINY_PNG_BASE64, "base64"))
			.resize(2, 2, { fit: "fill", filter: "nearest" })
			.png()
			.toBase64();
		const described = await describeAttachedImagesForTextModel(
			[TINY_PNG_BASE64, RED_1X1_PNG_BASE64, resized].map(data => ({ type: "image", data, mimeType: "image/png" })),
			deps,
		);
		const blocks = savedBlocks(described);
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
		const testDir = artifacts.path();
		const stub = makeCompleteStub("should not be used");
		const deps = makeDeps([textModel], stub.fn, Settings.isolated(), path.join(testDir, "artifacts"));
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
		const blocks = await describeAttachedImagesForTextModel([TINY], makeDeps([textModel, visionModel], stub.fn));
		expect(stub.calls).toHaveLength(1);
		expect(blocks[0]!.text).toContain("Image description unavailable");
	});

	it("is content-addressed: identical images reuse one saved file path", async () => {
		const described = await describeAttachedImagesForTextModel(
			[TINY, TINY],
			makeDeps([textModel, visionModel], makeCompleteStub("desc").fn),
		);
		const blocks = savedBlocks(described);
		const paths = blocks.map(block => block.text.match(/path="(local:\/\/[^"]+)"/)![1]);
		expect(paths[0]).toBe(paths[1]);
	});

	it("gives two identical images one description, whatever a second request would answer", async () => {
		const answers = ["A red balloon.", "A balloon, red."];
		const requested: string[] = [];
		const complete = (async (...args: CompleteArgs) => {
			const answer = answers[requested.length]!;
			requested.push(answer);
			return await makeCompleteStub(answer).fn(...args);
		}) as typeof completeSimple;

		const blocks = savedBlocks(
			await describeAttachedImagesForTextModel(
				[TINY, image(TINY_PNG_BASE64)],
				makeDeps([textModel, visionModel], complete),
			),
		);

		expect(blocks.map(block => block.text)).toEqual([blocks[0]!.text, blocks[0]!.text]);
		expect(blocks[0]!.text).toContain("A red balloon.");
		expect(requested).toEqual(["A red balloon."]);
		const saved = await fs.readdir(artifacts.join("local"));
		expect(saved.filter(name => name.endsWith(".description.md"))).toHaveLength(1);
		expect(saved).toHaveLength(2);
	});

	it("saves nothing when another session takes over while the vision credential resolves", async () => {
		const stub = makeCompleteStub("should not be used");
		const deps = makeDeps([textModel, visionModel], stub.fn);
		let session = { id: "first-session", artifactsDir: artifacts.join("first") };
		deps.localProtocolOptions = { getArtifactsDir: () => session.artifactsDir, getSessionId: () => session.id };
		deps.modelRegistry.getApiKey = async () => {
			session = { id: "second-session", artifactsDir: artifacts.join("second") };
			return "test-key";
		};

		const blocks = await describeAttachedImagesForTextModel([TINY], deps);

		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toBeUndefined();
		expect(stub.calls).toHaveLength(0);
		// Neither session's `local://` holds the image, and the private staging is gone.
		expect(await fs.readdir(artifacts.path())).toEqual([]);
	});

	it("keeps a published image's description when its staging cannot be removed", async () => {
		const stub = makeCompleteStub("A man holding a red balloon.");
		const deps = makeDeps([textModel, visionModel], stub.fn);
		const rmSync = nodeFs.rmSync.bind(nodeFs);
		vi.spyOn(nodeFs, "rmSync").mockImplementation((target, options) => {
			if (path.basename(String(target)).startsWith(".image-")) {
				throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
			}
			rmSync(target, options);
		});
		const warn = vi.spyOn(logger, "warn");

		const [block] = await describeAttachedImagesForTextModel([TINY], deps);

		expect(block?.text).toContain("A man holding a red balloon.");
		expect(await savedImage(block!.text)).toBe(TINY_PNG_BASE64);
		expect(warn).toHaveBeenCalledWith("failed to remove staged image attachments", {
			error: "EBUSY: resource busy or locked",
		});
	});

	it("keeps each description at its image's position when an earlier image cannot be saved", async () => {
		const deps = makeDeps([textModel, visionModel], makeCompleteStub("A described image.").fn);
		const [first] = await describeAttachedImagesForTextModel([TINY], deps);
		const blockedName = first!.text.match(/path="local:\/\/([^"]+)"/)![1]!;
		const localDir = artifacts.join("local");
		await fs.rm(localDir, { recursive: true });
		// A directory under the first image's name refuses its link; the second image saves as usual.
		await fs.mkdir(path.join(localDir, blockedName), { recursive: true });

		const blocks = await describeAttachedImagesForTextModel([TINY, image(RED_PNG_BASE64)], deps);

		// The ask tool attaches `blocks[i]` after the i-th image.
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toBeUndefined();
		expect(await savedImage(blocks[1]!.text)).toBe(RED_PNG_BASE64);
	});

	it("holds the paid description at the gate when a pause lands while the api key resolves", async () => {
		// The caller holds before this helper runs, so a `/pause` entered while
		// the key resolves or the image is written must stop the vision call.
		const stub = makeCompleteStub("A man holding a red balloon.");
		const base = makeDeps([textModel, visionModel], stub.fn);
		const deps: DescribeAttachedImagesDeps = {
			...base,
			modelRegistry: {
				...base.modelRegistry,
				getApiKey: async () => {
					agentPauseGate.pause(); // the user pauses while this await runs
					return "test-key";
				},
			} as DescribeAttachedImagesDeps["modelRegistry"],
		};

		const run = describeAttachedImagesForTextModel([TINY], deps);
		// Real file I/O runs between the save and the call, so this waits on the saved file, then gives a
		// call the gate should have stopped room to happen.
		const deadline = Date.now() + 2_000;
		while ((await fs.readdir(artifacts.join("local")).catch(() => [])).length === 0) {
			if (Date.now() > deadline) throw new Error("the image was never saved");
			await Bun.sleep(1);
		}
		await Bun.sleep(5);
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
		await describeAttachedImagesForTextModel([TINY], makeDeps([textModel, visionModel], stub.fn));
		const beforeDispatch = stub.calls[0]?.[2]?.beforeDispatch;
		if (!beforeDispatch) throw new Error("the vision request carries no dispatch hold");

		agentPauseGate.pause();
		let released = false;
		const held = Promise.resolve(beforeDispatch()).then(() => {
			released = true;
		});
		// A macrotask turn: every continuation a released hold would run has run by then.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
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
			makeDeps([textModel, visionModel], described.fn),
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

describe("ImageDescriptions", () => {
	const imageContext = (data = RED_PNG_BASE64): Context => ({
		systemPrompt: [],
		messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, image(data)], timestamp: 1 }],
	});
	const shown = (context: Context) => JSON.stringify(context.messages);
	/** A transform over a fresh deps factory. */
	const transformer = (available: () => Model<Api>[], complete: typeof completeSimple, epoch?: () => number) =>
		describer(available, complete, epoch).transform;
	const describer = (available: () => Model<Api>[], complete: typeof completeSimple, epoch?: () => number) =>
		new ImageDescriptions(() => ({ ...makeDeps(available(), complete), sentFormEpoch: epoch }));

	it("falls back for a wire-stripped model that declares image input, not for an opted-out one", async () => {
		const stub = makeCompleteStub("should not be used");
		const transform = transformer(() => [], stub.fn);
		const context = imageContext(TINY_PNG_BASE64);

		const stripped = await transform(context, proxyModel({ stripImageInput: true }));
		expect(stripped.messages[0]?.content).toEqual([
			{ type: "text", text: "what is this?" },
			{ type: "text", text: expect.stringContaining("No vision-capable model") },
		]);
		expect(await transform(context, proxyModel({ stripImageInput: false }))).toBe(context);
		expect(stub.calls).toHaveLength(0);
	});

	it("describes an image once, for later requests and for a resumed session", async () => {
		const stub = makeCompleteStub("A red pixel.");
		const deps = () => makeDeps([textModel, visionModel], stub.fn);

		const first = await new ImageDescriptions(deps).transform(imageContext(), textModel);
		const { transform } = new ImageDescriptions(deps);
		await transform(imageContext(), textModel);
		const resumed = await transform(imageContext(), textModel);

		expect(shown(first)).toContain("A red pixel.");
		expect(shown(resumed)).toContain("A red pixel.");
		expect(shown(resumed)).not.toContain('"type":"image"');
		expect(stub.calls).toHaveLength(1);
	});

	it("leaves summary archive frames and tool-result images to the provider", async () => {
		const stub = makeCompleteStub("should not be used");
		const red = image(RED_PNG_BASE64);
		const context: Context = {
			systemPrompt: [],
			messages: [
				{ role: "user", content: [red], historyRewriteAt: 1, timestamp: 1 },
				{ role: "toolResult", toolCallId: "call", toolName: "read", content: [red], isError: false, timestamp: 2 },
			],
		};
		expect(await transformer(() => [textModel, visionModel], stub.fn)(context, textModel)).toBe(context);
		expect(stub.calls).toHaveLength(0);
	});

	it("asks again after a failed description, and hands the late one over as a notice, not a rewrite", async () => {
		let fail = true;
		const stub = makeCompleteStub("A red pixel.");
		const flaky = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			return fail ? { ...message, stopReason: "error" as const } : message;
		}) as typeof completeSimple;
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let epoch = 0;
		const descriptions = describer(
			() => [textModel, visionModel],
			flaky,
			() => epoch,
		);
		const { transform } = descriptions;

		const failed = await transform(imageContext(), textModel);
		fail = false;
		const meanwhile = await transform(imageContext(), textModel);
		// Another failure note is not news.
		expect(descriptions.takeLateDescriptions(textModel)).toEqual([]);
		now += 61_000;
		// The retry succeeds, but the image keeps the form it was sent in: no sent message is rewritten.
		const retried = await transform(imageContext(), textModel);
		const late = descriptions.takeLateDescriptions(textModel);
		epoch++;
		const folded = await transform(imageContext(), textModel);

		expect(shown(failed)).toContain("Image description unavailable");
		expect(shown(meanwhile)).toContain("Image description unavailable");
		expect(shown(retried)).toContain("Image description unavailable");
		// The model gets the description once, appended after the history.
		expect(late).toHaveLength(1);
		expect(late[0]).toContain("A red pixel.");
		expect(descriptions.takeLateDescriptions(textModel)).toEqual([]);
		expect(shown(folded)).toContain("A red pixel.");
		expect(stub.calls).toHaveLength(2);
	});

	it("freezes each model's form apart, so a round trip back keeps what the first model was sent", async () => {
		let fail = true;
		const stub = makeCompleteStub("A red pixel.");
		const flaky = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			return fail ? { ...message, stopReason: "error" as const } : message;
		}) as typeof completeSimple;
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const otherTextModel: Model<"openai-responses"> = { ...textModel, id: "gpt-4.1-nano" };
		// Each model's own epoch; neither moves across the switches.
		const descriptions = describer(
			() => [textModel, otherTextModel, visionModel],
			flaky,
			() => 0,
		);
		const { transform } = descriptions;

		const first = await transform(imageContext(), textModel);
		fail = false;
		now += 61_000;
		const other = await transform(imageContext(), otherTextModel);
		const back = await transform(imageContext(), textModel);

		expect(shown(first)).toContain("Image description unavailable");
		// The other model was never sent the image: it gets the newest form.
		expect(shown(other)).toContain("A red pixel.");
		// Back on the first model, the image keeps the form its cache holds; the description is a notice.
		expect(shown(back)).toContain("Image description unavailable");
		expect(descriptions.takeLateDescriptions(textModel)).toHaveLength(1);
		expect(descriptions.takeLateDescriptions(otherTextModel)).toEqual([]);
	});

	it("never announces a late description of an image only a side request sent to the main conversation", async () => {
		let fail = true;
		const stub = makeCompleteStub("A red pixel.");
		const flaky = (async (...args: CompleteArgs) => {
			const message = await stub.fn(...args);
			return fail ? { ...message, stopReason: "error" as const } : message;
		}) as typeof completeSimple;
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const descriptions = describer(
			() => [textModel, visionModel],
			flaky,
			() => 0,
		);
		const { transform } = descriptions;

		const failed = await descriptions.sideRequest(() => transform(imageContext(), textModel));
		fail = false;
		now += 61_000;
		// A side follow-up's retry describes the image; the main conversation never sent it.
		await descriptions.sideRequest(() => transform(imageContext(), textModel));
		await transform({ systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] }, textModel);
		const mainLate = descriptions.takeLateDescriptions(textModel);
		// Once the main conversation sends the image (in the form already sent), it is owed the description.
		const mainSent = await transform(imageContext(), textModel);
		const late = descriptions.takeLateDescriptions(textModel);

		expect(shown(failed)).toContain("Image description unavailable");
		expect(mainLate).toEqual([]);
		expect(shown(mainSent)).toContain("Image description unavailable");
		expect(late).toHaveLength(1);
		expect(late[0]).toContain("A red pixel.");
	});

	it("describes an image once a vision model becomes available, not before", async () => {
		const stub = makeCompleteStub("A red pixel.");
		let available: Model<Api>[] = [textModel];
		let epoch = 0;
		const descriptions = describer(
			() => available,
			stub.fn,
			() => epoch,
		);
		const { transform } = descriptions;

		const unavailable = await transform(imageContext(), textModel);
		await transform(imageContext(), textModel);
		available = [textModel, visionModel];
		// Described now: the sent message keeps its note, and the description arrives as a notice.
		const held = await transform(imageContext(), textModel);
		const late = descriptions.takeLateDescriptions(textModel);
		epoch++;
		const described = await transform(imageContext(), textModel);

		expect(shown(held)).toContain("No vision-capable model");
		expect(late).toHaveLength(1);
		expect(late[0]).toContain("A red pixel.");
		expect(shown(unavailable)).toContain("No vision-capable model");
		expect(shown(described)).toContain("A red pixel.");
		expect(stub.calls).toHaveLength(1);
	});

	it("keeps at most four vision requests in flight", async () => {
		const stub = makeCompleteStub("A pixel.");
		let inFlight = 0;
		let peak = 0;
		// Requests hold until four are in flight, so an uncapped run would start a fifth meanwhile.
		const full = Promise.withResolvers<void>();
		const counted = (async (...args: CompleteArgs) => {
			peak = Math.max(peak, ++inFlight);
			if (inFlight === 4) full.resolve();
			await full.promise;
			inFlight--;
			return stub.fn(...args);
		}) as typeof completeSimple;

		const described = await transformer(() => [textModel, visionModel], counted)(
			{ systemPrompt: [], messages: [{ role: "user", content: images(9), timestamp: 1 }] },
			textModel,
		);

		expect(shown(described)).not.toContain('"type":"image"');
		expect(stub.calls).toHaveLength(9);
		expect(peak).toBe(4);
	});

	it("describes the newest images first, so a history backlog cannot delay the current prompt's", async () => {
		const stub = makeCompleteStub("A pixel.");
		const current = image(Buffer.from("current prompt").toString("base64"));
		// Requests hold until four are in flight, so the first four asked are the four started first,
		// however long saving each image to disk takes.
		let inFlight = 0;
		const full = Promise.withResolvers<void>();
		const gated = (async (...args: CompleteArgs) => {
			if (++inFlight === 4) full.resolve();
			await full.promise;
			return stub.fn(...args);
		}) as typeof completeSimple;

		await transformer(() => [textModel, visionModel], gated)(
			{
				systemPrompt: [],
				messages: [
					{ role: "user", content: images(8, "history"), timestamp: 1 },
					{ role: "user", content: [{ type: "text", text: "what is this?" }, current], timestamp: 2 },
				],
			},
			textModel,
		);

		const asked = stub.calls.map(([, context]) => {
			const content = context.messages[0]?.content;
			return Array.isArray(content) && content[0]?.type === "image" ? content[0].data : undefined;
		});
		expect(asked).toHaveLength(9);
		expect(asked.slice(0, 4)).toContain(current.data);
	});

	it("stops asking a vision model that is timing out, leaving the rest for later", async () => {
		let requests = 0;
		const hang = (async (_model, _context, options) => {
			requests++;
			// Saving the image can outlast the 30 ms timeout; a real request rejects on an already-aborted signal.
			if (options?.signal?.aborted) throw options.signal.reason;
			const { promise, reject } = Promise.withResolvers<never>();
			options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			return promise;
		}) as typeof completeSimple;
		// A real, short timeout: the request timeout is an AbortSignal.timeout, which fake timers do not drive.
		const { transform } = new ImageDescriptions(() => ({
			...makeDeps([textModel, visionModel], hang),
			timeoutMs: 30,
		}));

		const result = await transform(
			{ systemPrompt: [], messages: [{ role: "user", content: images(9), timestamp: 1 }] },
			textModel,
		);

		expect(requests).toBe(4);
		expect(shown(result).match(/Image description unavailable/g)).toHaveLength(4);
		expect(shown(result).match(/"type":"image"/g)).toHaveLength(5);
	});

	it("finishes a description an aborted request started, for the next request", async () => {
		const stub = makeCompleteStub("A red pixel.");
		const release = Promise.withResolvers<void>();
		const held = (async (...args: CompleteArgs) => {
			await release.promise;
			return stub.fn(...args);
		}) as typeof completeSimple;
		const transform = transformer(() => [textModel, visionModel], held);
		const controller = new AbortController();

		const aborted = transform(imageContext(), textModel, controller.signal);
		controller.abort();
		await expect(aborted).rejects.toThrow();
		release.resolve();

		expect(shown(await transform(imageContext(), textModel))).toContain("A red pixel.");
		expect(stub.calls).toHaveLength(1);
	});
	it("keeps another queued owner's shared vision work and publishes only for the surviving input", async () => {
		const stub = makeCompleteStub("A shared red pixel.");
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const held = (async (...args: CompleteArgs) => {
			entered.resolve(args[2]?.signal);
			await release.promise;
			return stub.fn(...args);
		}) as typeof completeSimple;
		const cache = new ImageDescriptions(() => makeDeps([textModel, visionModel], held));
		const first: AgentMessage = { role: "user", content: [image(RED_PNG_BASE64)], timestamp: 1, tag: "withdrawn" };
		const survivor: AgentMessage = { role: "user", content: [image(RED_PNG_BASE64)], timestamp: 2, tag: "survivor" };
		cache.bindInput(first);
		cache.bindInput(survivor);
		const caller = new AbortController();
		const withdrawn = cache.transform({ systemPrompt: [], messages: [first] }, textModel, caller.signal).then(
			() => false,
			() => true,
		);
		let surviving: Promise<Context> | undefined;
		try {
			const signal = await withTimeout(entered.promise, 2_000, "the shared vision request did not start");
			surviving = cache.transform({ systemPrompt: [], messages: [survivor] }, textModel);
			cache.discardInput(first);
			caller.abort();
			expect(await withdrawn).toBe(true);
			expect(signal?.aborted).toBe(false);
			expect(
				await fs.readdir(artifacts.join("local")).catch(error => {
					if (error.code !== "ENOENT") throw error;
					return [];
				}),
			).toEqual([]);
			release.resolve();
			const described = await surviving;
			expect(shown(described)).toContain("A shared red pixel.");
			expect(stub.calls).toHaveLength(1);
			const publication = cache.prepareInputSettlement([survivor]);
			expect(publication).toBeDefined();
			expect(publication?.replacements).toBeUndefined();
			expect(publication?.publish()).toBeUndefined();
			publication?.finish("accept");
			const block = described.messages[0]?.content;
			if (!Array.isArray(block) || block[0]?.type !== "text")
				throw new Error("Expected the surviving image description");
			expect(await savedImage(block[0].text)).toBe(RED_PNG_BASE64);
			const name = block[0].text.match(/path="local:\/\/([^"]+)"/)![1]!;
			expect(await fs.readFile(artifacts.join("local", `${name}.description.md`), "utf8")).toBe(
				"A shared red pixel.",
			);
			cache.discardInput(first);
			expect(await fs.readFile(artifacts.join("local", name), "base64")).toBe(RED_PNG_BASE64);
			expect((await fs.readdir(artifacts.join("local"))).sort()).toEqual([name, `${name}.description.md`]);
		} finally {
			release.resolve();
			caller.abort();
			await Promise.allSettled([withdrawn, surviving]);
			cache.dispose();
		}
	});
	it("keeps a shared owner's accepted image and description when an earlier attempt rolls back", async () => {
		const stub = makeCompleteStub("An accepted shared pixel.");
		const cache = new ImageDescriptions(() => makeDeps([textModel, visionModel], stub.fn));
		const first: AgentMessage = { role: "user", content: [image(RED_PNG_BASE64)], timestamp: 1, tag: "first" };
		const survivor: AgentMessage = { role: "user", content: [image(RED_PNG_BASE64)], timestamp: 2, tag: "survivor" };
		cache.bindInput(first);
		cache.bindInput(survivor);
		try {
			const described = await cache.transform({ systemPrompt: [], messages: [first] }, textModel);
			const original = cache.prepareInputSettlement([first]);
			const accepted = cache.prepareInputSettlement([survivor]);
			expect(original?.publish()).toBeUndefined();
			expect(accepted?.publish()).toBeUndefined();
			accepted?.finish("accept");
			original?.finish("rollback");
			cache.discardInput(first);
			const block = described.messages[0]?.content;
			if (!Array.isArray(block) || block[0]?.type !== "text") throw new Error("Expected the shared description");
			const name = block[0].text.match(/path="local:\/\/([^"]+)"/)![1]!;
			expect(await fs.readFile(artifacts.join("local", name), "base64")).toBe(RED_PNG_BASE64);
			expect(await fs.readFile(artifacts.join("local", `${name}.description.md`), "utf8")).toBe(
				"An accepted shared pixel.",
			);
			expect((await fs.readdir(artifacts.join("local"))).sort()).toEqual([name, `${name}.description.md`]);
			expect(stub.calls).toHaveLength(1);
		} finally {
			cache.dispose();
		}
	});
});
