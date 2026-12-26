import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { cachedImageAttachment } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { __saveDirsForTests, getBlobsDir, isRecord, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { readPeek } from "../src/ui/transcript/messages/read-gallery";
import { UserMessage as UserMessageView } from "../src/ui/transcript/messages/user-message";
import { fileBlobTier } from "./helpers/file-blob-tier";

const MiB = 1024 * 1024;
const timestamp = new Date(0).toISOString();
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

function imageEntry(id: string, data: string, parentId: string | null = null): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: [{ type: "image", mimeType: "image/png", data }], timestamp: 0 },
	};
}

async function writeSession(dir: TempDir, entries: FileEntry[]): Promise<string> {
	const file = dir.join("session.jsonl");
	const header = { type: "session", version: 3, id: "file-read-only", timestamp, cwd: dir.path() };
	await Bun.write(file, `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

function firstImage(messages: readonly AgentMessage[]): ImageContent | undefined {
	const message = messages[0];
	if (message?.role !== "user" || typeof message.content === "string") return undefined;
	return message.content.find((block): block is ImageContent => block.type === "image");
}

function* descendants(node: UiNode): Iterable<UiNode> {
	yield node;
	for (const child of node.children()) yield* descendants(child);
}

it("keeps a read-only image file-backed while the gallery displays the verified PNG", async () => {
	using dir = TempDir.createSync("@read-only-file-preview-");
	using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
	setAgentDir(dir.path());
	const bytes = Buffer.from(png, "base64");
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const ref = `blob:sha256:${hash}`;
	const remote = dir.join("remote-png");
	await Bun.write(remote, bytes);
	const file = await writeSession(dir, [imageEntry("image", ref)]);
	const before = await Bun.file(file).text();
	const storage = Object.assign(new FileSessionStorage(), { blobTier: fileBlobTier(new Map([[hash, remote]])) });

	const messages = await loadSessionMessagesReadOnly(file, storage);
	const image = firstImage(messages);
	expect(image?.data).toBe(ref);
	if (!image) throw new Error("Expected the displayed image");
	const node = readPeek({ content: [image] })?.c?.[0];
	const blob = isRecord(node?.p) && typeof node.p.blob === "string" ? node.p.blob : undefined;
	expect(blob).toBe(hash);
	expect(blob ? getBlob(blob)?.bytes : undefined).toEqual(bytes);
	expect(await fs.readFile(cachedImageAttachment(ref, "image/png")!)).toEqual(bytes);
	expect(await Bun.file(file).text()).toBe(before);
});

it("reopens a read-only 600 MiB image within 160 MiB of idle RSS", async () => {
	using dir = TempDir.createSync("@read-only-file-rss-");
	using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
	setAgentDir(dir.path());
	const chunk = Buffer.alloc(4 * MiB, 0x6b);
	const size = 600 * MiB;
	const remote = dir.join("remote-image");
	const output = await fs.open(remote, "w");
	const digest = new Bun.SHA256();
	try {
		for (let offset = 0; offset < size; offset += chunk.length) {
			digest.update(chunk);
			await output.writeFile(chunk);
		}
	} finally {
		await output.close();
	}
	const hash = digest.digest("hex");
	const ref = `blob:sha256:${hash}`;
	const file = await writeSession(dir, [imageEntry("large-image", ref)]);
	const storage = Object.assign(new FileSessionStorage(), {
		blobTier: fileBlobTier(new Map([[hash, remote]]), process.env.OMP_TEST_BUFFERED_BLOB_RESTORE === "1"),
	});
	const idle = process.memoryUsage().rss;
	let peak = idle;
	const sample = () => {
		peak = Math.max(peak, process.memoryUsage().rss);
	};
	// Real memory sampled during disk I/O: a mocked clock cannot observe RSS growth.
	const timer = setInterval(sample, 5);
	let image: ImageContent | undefined;
	let previewKind: string | undefined;
	let attachments: unknown[] = [];
	try {
		const messages = await loadSessionMessagesReadOnly(file, storage);
		image = firstImage(messages);
		if (image?.data === ref) {
			const displayed = image;
			previewKind = readPeek({ content: [displayed] })?.c?.[0]?.k;
			attachments = createRoot(dispose => {
				try {
					const node = UserMessageView({ model: { richText: ["see screenshot"], images: [displayed] } });
					if (!isUiNode(node)) throw new Error("Expected a user message node");
					return [...descendants(node)].filter(child => child.kind === "attachment").map(child => child.props());
				} finally {
					dispose();
				}
			});
		}
		sample();
	} finally {
		clearInterval(timer);
	}
	const cached = `${getBlobsDir()}/${hash}.png`;
	console.info(`600 MiB read-only restore: idle RSS=${idle}, peak RSS=${peak}, growth=${peak - idle}`);
	expect(peak - idle).toBeLessThan(160 * MiB);
	expect(image?.data).toBe(ref);
	expect((await fs.stat(cached)).size).toBe(size);
	expect(previewKind).toBe("attachment");
	expect(attachments).toEqual([expect.objectContaining({ path: cached, name: "#1" })]);
	expect(getBlob(hash)).toBeUndefined();
}, 30_000);

it("keeps file-tier images hidden by pruning, patches and compaction out of the read-only cache", async () => {
	using dir = TempDir.createSync("@read-only-file-hidden-");
	using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
	setAgentDir(dir.path());
	const files = new Map<string, string>();
	const refs: string[] = [];
	for (const name of ["compacted", "pruned", "patched", "replay", "visible"]) {
		const bytes = Buffer.from(name);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		const file = dir.join(name);
		await Bun.write(file, bytes);
		files.set(hash, file);
		refs.push(`blob:sha256:${hash}`);
	}
	const [compacted, pruned, patched, replay, visible] = refs;
	const file = await writeSession(dir, [
		imageEntry("old", compacted!),
		{
			type: "message",
			id: "keep",
			parentId: "old",
			timestamp,
			message: { role: "user", content: "kept turn", timestamp: 1 },
		},
		{
			type: "message",
			id: "result",
			parentId: "keep",
			timestamp,
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: "call",
				content: [{ type: "image", mimeType: "image/png", data: pruned! }],
				isError: false,
				timestamp: 1,
			},
		},
		imageEntry("patched", patched!, "result"),
		{
			type: "compaction",
			id: "compact",
			parentId: "patched",
			timestamp,
			firstKeptEntryId: "keep",
			summary: "summary",
			tokensBefore: 1000,
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai-codex",
					replacementHistory: [
						{ type: "message", role: "user", content: [{ type: "input_image", image_url: replay! }] },
					],
				},
			},
		},
		{
			type: "custom",
			id: "prune",
			parentId: "compact",
			timestamp,
			customType: "tool_result_prune",
			data: { results: [{ entryId: "result", notice: "pruned output", prunedAt: 2 }] },
		},
		{
			type: "custom",
			id: "patch",
			parentId: "prune",
			timestamp,
			customType: "entry_patch",
			data: { patches: [{ entryId: "patched", message: { content: [{ type: "text", text: "patched text" }] } }] },
		},
		imageEntry("visible", visible!, "patch"),
	]);
	const before = await Bun.file(file).text();
	const tier = fileBlobTier(files);
	const writes: string[] = [];
	tier.store = () => {
		writes.push("store");
	};
	tier.repair = async () => {
		writes.push("repair");
		return 0;
	};
	tier.reference = async () => {
		writes.push("reference");
	};
	const storage: SessionStorage = Object.assign(new FileSessionStorage(), { blobTier: tier });
	storage.openWriter = () => {
		throw new Error("Read-only loading attempted to open a writer");
	};
	storage.acquireSessionClaim = async () => {
		throw new Error("Read-only loading attempted to claim the session");
	};

	const messages = await loadSessionMessagesReadOnly(file, storage);
	const cached = await Promise.all(refs.map(ref => Bun.file(`${getBlobsDir()}/${ref.slice(12)}`).exists()));
	expect(cached).toEqual([false, false, false, false, true]);
	expect(messages).toMatchObject([
		{ role: "user", content: "kept turn" },
		{ role: "toolResult", content: [{ type: "text", text: "pruned output" }] },
		{ role: "user", content: [{ type: "text", text: "patched text" }] },
		{ role: "compactionSummary", summary: "summary" },
		{ role: "user", content: [{ type: "image", data: visible }] },
	]);
	expect(messages).toHaveLength(5);
	expect(writes).toEqual([]);
	expect(await Bun.file(file).text()).toBe(before);
});
