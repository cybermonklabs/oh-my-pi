import { expect, it } from "bun:test";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
	resolveSessionRequestImages,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { __saveDirsForTests, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { readPeek } from "../src/ui/transcript/messages/read-gallery";
import { UserMessage as UserMessageView } from "../src/ui/transcript/messages/user-message";

const MiB = 1024 * 1024;
type FileTier = SessionBlobTier & { readToFile?: (hash: string, destination: string) => Promise<number> };

function fakeTier(sizes: Map<string, number>, read: SessionBlobTier["read"]): FileTier {
	return {
		store() {},
		async sizes() {
			return sizes;
		},
		read,
		async repair() {
			return 0;
		},
		async reference() {},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
}

function imageEntry(image: ImageContent): SessionMessageEntry & { message: UserMessage } {
	return {
		type: "message",
		id: "image",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: { role: "user", content: [image], timestamp: 0 },
	};
}

function* descendants(node: UiNode): Iterable<UiNode> {
	yield node;
	for (const child of node.children()) yield* descendants(child);
}

it("reopens a kept 600 MiB image within 160 MiB of idle RSS", async () => {
	using temp = TempDir.createSync("@session-blob-file-");
	using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
	setAgentDir(temp.path());
	await fs.mkdir(getBlobsDir(), { recursive: true });
	const chunk = Buffer.alloc(4 * MiB, 0x5a);
	const size = 600 * MiB;
	const digest = new Bun.SHA256();
	for (let offset = 0; offset < size; offset += chunk.length) digest.update(chunk);
	const hash = digest.digest("hex");
	const ref = `blob:sha256:${hash}`;
	const image: ImageContent = { type: "image", mimeType: "image/png", data: ref };
	const entry = imageEntry(image);
	const idle = process.memoryUsage().rss;
	let peak = idle;
	const sample = () => {
		peak = Math.max(peak, process.memoryUsage().rss);
	};
	const tier = fakeTier(new Map([[hash, size]]), async (_hashes, visit) => {
		const data = Buffer.alloc(size, 0x5a);
		sample();
		await visit(hash, data);
	});
	if (process.env.OMP_TEST_BUFFERED_BLOB_RESTORE !== "1") {
		tier.readToFile = async (_hash, destination) => {
			const file = await fs.open(destination, "w");
			try {
				for (let offset = 0; offset < size; offset += chunk.length) await file.writeFile(chunk);
			} finally {
				await file.close();
			}
			return size;
		};
	}
	const store = new BlobStore(getBlobsDir(), tier);
	let previewKind: string | undefined;
	let userAttachments: unknown[] = [];
	// Sample actual memory while disk I/O is in flight, without delaying the restore.
	const timer = setInterval(sample, 5);
	try {
		await resolveBlobRefsInEntries([entry], store);
		if (image.data === ref) {
			previewKind = readPeek({ content: [image] })?.c?.[0]?.k;
			userAttachments = createRoot(dispose => {
				try {
					const node = UserMessageView({ model: { richText: ["see screenshot"], images: [image] } });
					if (!isUiNode(node)) throw new Error("expected a user message node");
					return [...descendants(node)].filter(node => node.kind === "attachment").map(node => node.props());
				} finally {
					dispose();
				}
			});
		}
		sample();
	} finally {
		clearInterval(timer);
	}
	const restored = new Bun.SHA256();
	for await (const piece of createReadStream(store.blobPath(hash))) restored.update(piece);
	const bytes = await store.size(hash);
	console.info(`600 MiB restore: bytes=${bytes}, idle RSS=${idle}, peak RSS=${peak}, growth=${peak - idle}`);
	expect(bytes).toBe(size);
	expect(restored.digest("hex")).toBe(hash);
	expect((await fs.stat(`${store.blobPath(hash)}.png`)).size).toBe(size);
	expect(peak - idle).toBeLessThan(160 * MiB);
	expect(image.data).toBe(ref);
	expect(previewKind).toBe("attachment");
	expect(userAttachments).toEqual([expect.objectContaining({ path: `${store.blobPath(hash)}.png`, name: "#1" })]);
	expect(getBlob(hash)).toBeUndefined();
}, 30_000);

it.each(["wrong digest", "interrupted download"])("does not publish a streamed blob after %s", async failure => {
	using temp = TempDir.createSync("@session-blob-file-error-");
	const data = Buffer.from("good bytes");
	const hash = new Bun.SHA256().update(data).digest("hex");
	const tier = fakeTier(new Map([[hash, data.length]]), async (_hashes, visit) => visit(hash, data));
	let downloaded: string | undefined;
	tier.readToFile = async (requestedHash, destination) => {
		await fs.writeFile(destination, failure === "wrong digest" ? "bad bytes!" : data);
		downloaded = requestedHash;
		if (failure === "interrupted download") throw new Error("fixture download stopped");
		return data.length;
	};
	const store = new BlobStore(temp.path(), tier);
	await resolveBlobRefsInEntries([], store, undefined, { collected: new Map([[hash, "image/png"]]) });
	expect(downloaded).toBe(hash);
	expect(await fs.readdir(store.dir)).toEqual([]);
});

it("publishes a missing sidecar on reopen without downloading the verified blob again", async () => {
	using temp = TempDir.createSync("@session-blob-sidecar-");
	const data = Buffer.from("verified image bytes");
	const hash = new Bun.SHA256().update(data).digest("hex");
	const tier = fakeTier(new Map([[hash, data.length]]), async () => {});
	let downloads = 0;
	tier.readToFile = async (_hash, destination) => {
		downloads++;
		await fs.writeFile(destination, data);
		return data.length;
	};
	const store = new BlobStore(temp.path(), tier);
	const image = (): ImageContent => ({ type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` });
	const display = `${store.blobPath(hash)}.png`;
	await fs.mkdir(display);
	await resolveBlobRefsInEntries([imageEntry(image())], store);
	expect(await fs.readFile(store.blobPath(hash))).toEqual(data);
	expect((await fs.stat(display)).isDirectory()).toBe(true);
	await fs.rmdir(display);

	await resolveBlobRefsInEntries([imageEntry(image())], store);
	expect(await fs.readFile(display)).toEqual(data);

	await fs.unlink(display);
	const notified = Promise.withResolvers<void>();
	resolveBlobRefsInEntriesSync([imageEntry(image())], store, notified.resolve);
	await notified.promise;
	expect(await fs.readFile(display)).toEqual(data);
	expect(downloads).toBe(1);
});

it("materializes a cached image for a provider request without changing the saved message", async () => {
	using temp = TempDir.createSync("@session-blob-request-");
	const data = Buffer.from("provider image bytes");
	const hash = new Bun.SHA256().update(data).digest("hex");
	const ref = `blob:sha256:${hash}`;
	const tier = fakeTier(new Map([[hash, data.length]]), async () => {});
	tier.readToFile = async (_hash, destination) => {
		await fs.writeFile(destination, data);
		return data.length;
	};
	const store = new BlobStore(temp.path(), tier);
	const image: ImageContent = { type: "image", mimeType: "image/png", data: ref };
	const entry = imageEntry(image);
	await resolveBlobRefsInEntries([entry], store);

	const replayed = await resolveSessionRequestImages([entry.message], store);
	expect(replayed).toEqual([{ ...entry.message, content: [{ ...image, data: data.toString("base64") }] }]);
	expect(image.data).toBe(ref);
});

it("registers the verified PNG bytes when the read gallery previews a reopened tool image", async () => {
	using temp = TempDir.createSync("@session-blob-gallery-");
	const restoreDirs = __saveDirsForTests();
	try {
		setAgentDir(temp.path());
		const data = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
			"base64",
		);
		const hash = new Bun.SHA256().update(data).digest("hex");
		const tier = fakeTier(new Map([[hash, data.length]]), async () => {});
		tier.readToFile = async (_hash, destination) => {
			await fs.writeFile(destination, data);
			return data.length;
		};
		const store = new BlobStore(getBlobsDir(), tier);
		const image: ImageContent = { type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` };
		const entry: SessionMessageEntry = {
			type: "message",
			id: "read",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: {
				role: "toolResult",
				content: [image],
				toolCallId: "call",
				toolName: "read",
				isError: false,
				timestamp: 0,
			},
		};
		await resolveBlobRefsInEntries([entry], store);
		expect(image.data).toBe(`blob:sha256:${hash}`);
		expect(await fs.readFile(store.blobPath(hash))).toEqual(data);
		const node = readPeek({ content: [image] })?.c?.[0];
		const id = (node?.p as { blob?: string } | undefined)?.blob;
		const bytes = id ? getBlob(id)?.bytes : undefined;
		expect(bytes?.byteLength).toBe(68);
		expect(bytes).toEqual(data);
		expect(id).toBe(hash);
	} finally {
		restoreDirs();
	}
});
