import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Context, completeSimple, ImageContent, Message, Model, UserMessage } from "@oh-my-pi/pi-ai";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	resolveBlobRefsInEntries,
	resolveSessionRequestImages,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	type DescribeAttachedImagesDeps,
	ImageDescriptions,
} from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { __saveDirsForTests, getBlobsDir, isEnoent, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../helpers/ucodingagen14";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
const DESCRIPTION = "A single red pixel.";
const visionModel = buildModel({
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
	contextWindow: 128_000,
	maxTokens: 4_096,
});
const textModel: Model = { ...visionModel, id: "blob-description-text-only", input: ["text"] };

type CompleteArgs = [model: Model, context: Context, options?: SimpleStreamOptions];

function inputImage(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

function inputMessage(data: string, timestamp = 1): UserMessage {
	return { role: "user", content: [inputImage(data)], timestamp };
}

async function restoredImage(delivery = Buffer.from(PNG, "base64")) {
	const bytes = Buffer.from(PNG, "base64");
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const ref = `blob:sha256:${hash}`;
	const tier: SessionBlobTier = {
		store() {},
		async sizes(hashes) {
			return new Map(hashes.filter(value => value === hash).map(value => [value, delivery.length]));
		},
		async read(hashes, visit) {
			for (const value of hashes) if (value === hash) await visit(value, delivery);
		},
		async readToFile(requested, destination) {
			if (requested !== hash) throw new Error("Unknown fixture image");
			await fs.writeFile(destination, delivery);
			return delivery.length;
		},
		async repair() {
			return 0;
		},
		async reference() {},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
	const store = new BlobStore(getBlobsDir(), tier);
	const entry: SessionMessageEntry & { message: UserMessage } = {
		type: "message",
		id: "retained-image",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: inputMessage(ref, 2),
	};
	await resolveBlobRefsInEntries([entry], store);
	expect(entry.message.content).toEqual([inputImage(ref)]);
	return { store, entry, hash, ref };
}

function visionReply() {
	const calls: Context[] = [];
	const completeImpl: typeof completeSimple = async (model, context) => {
		calls.push(context);
		return assistantMessage([{ type: "text", text: DESCRIPTION }], {
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
	};
	return { calls, completeImpl };
}

function descriptions(artifactsDir: string, completeImpl: typeof completeSimple): ImageDescriptions {
	const deps: DescribeAttachedImagesDeps = {
		activeModel: textModel,
		modelRegistry: {
			getAvailable: () => [visionModel, textModel],
			getAvailableForProviders: (providers: ReadonlySet<string>) =>
				[visionModel, textModel].filter(model => providers.has(model.provider)),
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as DescribeAttachedImagesDeps["modelRegistry"],
		settings: Settings.isolated(),
		localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => "blob-description-session" },
		completeImpl,
	};
	return new ImageDescriptions(() => deps);
}

function context(messages: Message[]): Context {
	return { systemPrompt: [], messages };
}

function requestImages(request: Context): ImageContent[] {
	const images: ImageContent[] = [];
	for (const message of request.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type === "image") images.push(block);
		}
	}
	return images;
}

function descriptionText(message: Message): string {
	return Array.isArray(message.content)
		? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n")
		: message.content;
}

function attachmentName(text: string): string {
	const name = text.match(/path="local:\/\/([^"]+)"/)?.[1];
	if (!name) throw new Error("Description has no local attachment");
	return name;
}

async function localFiles(artifactsDir: string): Promise<string[]> {
	try {
		return (await fs.readdir(path.join(artifactsDir, "local"))).sort();
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

describe("file-tier image descriptions", () => {
	it("prepares retained images from verified cached bytes without changing history", async () => {
		using temp = TempDir.createSync("@description-file-bytes-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.join("agent"));
		const { store, entry, hash, ref } = await restoredImage();
		expect(await fs.readFile(store.blobPath(hash), "base64")).toBe(PNG);
		const reply = visionReply();
		const artifactsDir = temp.join("artifacts");
		const cache = descriptions(artifactsDir, reply.completeImpl);
		try {
			await cache.prepare([entry.message], textModel);

			expect(reply.calls).toHaveLength(1);
			expect(requestImages(reply.calls[0]!)).toEqual([inputImage(PNG)]);
			const described = cache.withDescriptions(entry.message);
			expect(described.content).toEqual([{ type: "text", text: expect.stringContaining(DESCRIPTION) }]);
			const name = attachmentName(descriptionText(described));
			expect(await fs.readFile(path.join(artifactsDir, "local", name), "base64")).toBe(PNG);
			expect(await fs.readFile(path.join(artifactsDir, "local", `${name}.description.md`), "utf8")).toBe(
				DESCRIPTION,
			);
			expect(entry.message.content).toEqual([inputImage(ref)]);
		} finally {
			cache.dispose();
		}
	});

	it.each(["provider first", "retained side first"] as const)(
		"reuses one description and attachment across resolved and retained views (%s)",
		async order => {
			using temp = TempDir.createSync("@description-file-reuse-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.join("agent"));
			const { store, entry, ref } = await restoredImage();
			const resolved = await resolveSessionRequestImages([entry.message], store);
			expect(resolved[0]).not.toBe(entry.message);
			expect(resolved[0]?.content).toEqual([inputImage(PNG)]);
			const artifactsDir = temp.join("artifacts");
			const reply = visionReply();
			const cache = descriptions(artifactsDir, reply.completeImpl);
			try {
				let provider: Context;
				if (order === "provider first") {
					provider = await cache.transform(context(resolved), textModel);
					await cache.prepare([entry.message], textModel);
				} else {
					await cache.prepare([entry.message], textModel);
					provider = await cache.transform(context(resolved), textModel);
				}
				const providerMessage = provider.messages[0];
				if (providerMessage?.role !== "user") throw new Error("Expected the provider's user message");
				const side = cache.withDescriptions(entry.message);
				expect(side.content).toEqual(providerMessage.content);
				expect(side.content).toEqual([{ type: "text", text: expect.stringContaining(DESCRIPTION) }]);
				expect(reply.calls).toHaveLength(1);
				expect(requestImages(reply.calls[0]!)).toEqual([inputImage(PNG)]);
				const name = attachmentName(descriptionText(side));
				expect(await localFiles(artifactsDir)).toEqual([name, `${name}.description.md`].sort());
				expect(await fs.readFile(path.join(artifactsDir, "local", name), "base64")).toBe(PNG);
				expect(entry.message.content).toEqual([inputImage(ref)]);
			} finally {
				cache.dispose();
			}
		},
	);

	it("keeps shared vision work private when an inline owner withdraws but a retained owner survives", async () => {
		using temp = TempDir.createSync("@description-file-owner-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.join("agent"));
		const { entry, ref } = await restoredImage();
		const inline = inputMessage(PNG);
		const reply = visionReply();
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		const held: typeof completeSimple = async (...args: CompleteArgs) => {
			entered.resolve(args[2]?.signal);
			await release.promise;
			return reply.completeImpl(...args);
		};
		const artifactsDir = temp.join("artifacts");
		const cache = descriptions(artifactsDir, held);
		cache.bindInput(inline);
		cache.bindInput(entry.message);
		const caller = new AbortController();
		const withdrawn = cache.transform(context([inline]), textModel, caller.signal).then(
			() => false,
			() => true,
		);
		let surviving: Promise<void> | undefined;
		try {
			const signal = await withTimeout(entered.promise, 2_000, "the shared vision request did not start");
			cache.discardInput(inline);
			caller.abort();
			expect(await withdrawn).toBe(true);
			expect(signal?.aborted).toBe(false);
			expect(await localFiles(artifactsDir)).toEqual([]);
			surviving = cache.prepare([entry.message], textModel);
			release.resolve();
			await surviving;
			expect(reply.calls).toHaveLength(1);
			expect(await localFiles(artifactsDir)).toEqual([]);
			const described = cache.withDescriptions(entry.message);
			expect(described.content).toEqual([{ type: "text", text: expect.stringContaining(DESCRIPTION) }]);
			const publication = cache.prepareInputSettlement([entry.message]);
			expect(publication).toBeDefined();
			expect(publication?.replacements).toBeUndefined();
			expect(publication?.publish()).toBeUndefined();
			publication?.finish("accept");
			const name = attachmentName(descriptionText(described));
			expect(await fs.readFile(path.join(artifactsDir, "local", name), "base64")).toBe(PNG);
			expect(await localFiles(artifactsDir)).toEqual([name, `${name}.description.md`].sort());
			expect(entry.message.content).toEqual([inputImage(ref)]);
		} finally {
			release.resolve();
			caller.abort();
			await Promise.allSettled([withdrawn, surviving]);
			cache.dispose();
		}
	});

	it("keeps a retained owner's accepted artifact when an inline owner's earlier publication rolls back", async () => {
		using temp = TempDir.createSync("@description-file-rollback-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.join("agent"));
		const { store, entry, hash, ref } = await restoredImage();
		const inline = inputMessage(PNG);
		const reply = visionReply();
		const artifactsDir = temp.join("artifacts");
		const cache = descriptions(artifactsDir, reply.completeImpl);
		cache.bindInput(inline);
		cache.bindInput(entry.message);
		try {
			const described = await cache.transform(context([inline]), textModel);
			const describedMessage = described.messages[0];
			if (describedMessage?.role !== "user") throw new Error("Expected the described user message");
			const original = cache.prepareInputSettlement([inline]);
			const accepted = cache.prepareInputSettlement([entry.message]);
			expect(original).toBeDefined();
			expect(accepted).toBeDefined();
			expect(original?.publish()).toBeUndefined();
			expect(accepted?.publish()).toBeUndefined();
			accepted?.finish("accept");
			original?.finish("rollback");
			cache.discardInput(inline);
			const name = attachmentName(descriptionText(describedMessage));
			const saved = path.join(artifactsDir, "local", name);
			expect(await Bun.file(saved).exists()).toBe(true);
			expect(await fs.readFile(saved, "base64")).toBe(PNG);
			expect(await fs.readFile(`${saved}.description.md`, "utf8")).toBe(DESCRIPTION);
			expect(cache.withDescriptions(entry.message).content).toEqual(describedMessage.content);
			expect(reply.calls).toHaveLength(1);
			cache.dispose();
			expect(await fs.readFile(saved, "base64")).toBe(PNG);
			expect(await fs.readFile(store.blobPath(hash), "base64")).toBe(PNG);
			expect(entry.message.content).toEqual([inputImage(ref)]);
		} finally {
			cache.dispose();
		}
	});

	it("does not describe or stage a restored reference after its canonical cache file is corrupted", async () => {
		using temp = TempDir.createSync("@description-existing-cache-corrupt-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.join("agent"));
		const { store, entry, hash, ref } = await restoredImage();
		expect(await fs.readFile(store.blobPath(hash), "base64")).toBe(PNG);
		await Bun.write(store.blobPath(hash), "replacement bytes at the verified cache path");
		const reply = visionReply();
		const artifactsDir = temp.join("artifacts");
		const cache = descriptions(artifactsDir, reply.completeImpl);
		try {
			await cache.prepare([entry.message], textModel);

			expect(reply.calls).toEqual([]);
			expect(await localFiles(artifactsDir)).toEqual([]);
			expect(cache.withDescriptions(entry.message).content).toEqual([inputImage(ref)]);
			expect(entry.message.content).toEqual([inputImage(ref)]);
		} finally {
			cache.dispose();
		}
	});

	it("refuses a corrupted provider copy before image description transformation", async () => {
		using temp = TempDir.createSync("@description-provider-cache-corrupt-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.join("agent"));
		const { store, entry, hash, ref } = await restoredImage();
		expect(await fs.readFile(store.blobPath(hash), "base64")).toBe(PNG);
		const replacement = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			"base64",
		);
		await Bun.write(store.blobPath(hash), replacement);
		const reply = visionReply();
		const artifactsDir = temp.join("artifacts");
		const cache = descriptions(artifactsDir, reply.completeImpl);
		let transformReached = false;
		try {
			const provider = resolveSessionRequestImages([entry.message], store).then(resolved => {
				transformReached = true;
				return cache.transform(context(resolved), textModel);
			});
			await expect(provider).rejects.toThrow(/does not hash to/);

			expect(transformReached).toBe(false);
			expect(reply.calls).toEqual([]);
			expect(await localFiles(artifactsDir)).toEqual([]);
			expect((await fs.readdir(temp.path())).filter(name => name.startsWith(".image-"))).toEqual([]);
			expect(cache.withDescriptions(entry.message).content).toEqual([inputImage(ref)]);
			expect(entry.message.content).toEqual([inputImage(ref)]);
			expect(await fs.readFile(store.blobPath(hash))).toEqual(replacement);
		} finally {
			cache.dispose();
		}
	});

	it("does not describe or stage a reference whose downloaded bytes fail verification", async () => {
		using temp = TempDir.createSync("@description-file-corrupt-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.join("agent"));
		const { store, entry, hash, ref } = await restoredImage(Buffer.from("not the requested PNG"));
		expect(await Bun.file(store.blobPath(hash)).exists()).toBe(false);
		const reply = visionReply();
		const artifactsDir = temp.join("artifacts");
		const cache = descriptions(artifactsDir, reply.completeImpl);
		try {
			await cache.prepare([entry.message], textModel);

			expect(reply.calls).toEqual([]);
			expect(cache.withDescriptions(entry.message).content).toEqual([inputImage(ref)]);
			expect(await localFiles(artifactsDir)).toEqual([]);
			expect(entry.message.content).toEqual([inputImage(ref)]);
		} finally {
			cache.dispose();
		}
	});
});
