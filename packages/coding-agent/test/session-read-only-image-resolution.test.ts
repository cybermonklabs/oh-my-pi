import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	resolveBlobRefsInEntries,
	resolveSessionReadOnlyImages,
	resolveSessionRequestImages,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __saveDirsForTests, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { fileBlobTier } from "./helpers/file-blob-tier";

it.each(["file", "buffered", "local"] as const)(
	"resolves detached session entries from a %s store without changing tier ownership",
	async mode => {
		using dir = TempDir.createSync("@read-only-image-resolution-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(dir.path());
		const bytes = Buffer.from(`read-only-${mode}`);
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		const ref = `blob:sha256:${hash}`;
		const remote = dir.join("remote");
		await Bun.write(remote, bytes);
		const tier = mode === "local" ? undefined : fileBlobTier(new Map([[hash, remote]]), mode === "buffered");
		const writes: string[] = [];
		if (tier) {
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
		}
		const store = new BlobStore(getBlobsDir(), tier);
		if (mode === "local") await store.put(bytes, { extension: "png" });
		const image = Object.freeze({ type: "image" as const, mimeType: "image/png", data: ref });
		const message = { role: "user" as const, content: [image], timestamp: 0 };
		const entry = {
			type: "message" as const,
			id: "image",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message,
		};
		Object.freeze(message.content);
		Object.freeze(message);
		Object.freeze(entry);
		const retained: SessionEntry[] = [entry];
		const resolved: SessionEntry[] = await resolveSessionReadOnlyImages(retained, store);
		expect(resolved).toMatchObject([{ message: { content: [{ data: bytes.toString("base64") }] } }]);
		expect(image.data).toBe(ref);
		expect(writes).toEqual([]);

		const storage = Object.assign(new FileSessionStorage(), { blobTier: tier });
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			if (mode !== "local") await fs.rm(getBlobsDir(), { recursive: true, force: true });
			const consumer: SessionEntry[] = await manager.resolveReadOnlyImages(retained);
			expect(consumer).toMatchObject([{ message: { content: [{ data: bytes.toString("base64") }] } }]);
			const messages: AgentMessage[] = [message];
			const requested: AgentMessage[] = await manager.resolveRequestImages(messages);
			const direct: AgentMessage[] = await resolveSessionRequestImages(messages, store);
			const expected = mode === "file" ? bytes.toString("base64") : ref;
			expect(requested).toMatchObject([{ content: [{ data: expected }] }]);
			expect(direct).toMatchObject([{ content: [{ data: expected }] }]);
			expect(image.data).toBe(ref);
			expect(writes).toEqual([]);
			const entryRequests: SessionEntry[] = await manager.resolveRequestImages(retained);
			const directEntries: SessionEntry[] = await resolveSessionRequestImages(retained, store);
			expect(entryRequests).toMatchObject([{ message: { content: [{ data: expected }] } }]);
			expect(directEntries).toMatchObject([{ message: { content: [{ data: expected }] } }]);

			const replacement = Buffer.from("substituted read-only image bytes");
			await Bun.write(store.blobPath(hash), replacement);
			await expect(resolveSessionReadOnlyImages(retained, store)).rejects.toThrow(/does not hash to/);
			expect(image.data).toBe(ref);
			expect(writes).toEqual([]);
			expect(await fs.readFile(store.blobPath(hash))).toEqual(replacement);
		} finally {
			await manager.close();
		}
	},
);

it.each([
	["request", "file"],
	["read-only", "file"],
	["read-only", "buffered"],
	["read-only", "local"],
] as const)(
	"refuses a changed persisted provider data URL during detached %s resolution from a %s store",
	async (mode, storeMode) => {
		using dir = TempDir.createSync("@detached-image-url-integrity-");
		const dataUrl =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
		const bytes = Buffer.from(dataUrl, "utf8");
		const hash = new Bun.SHA256().update(bytes).digest("hex");
		const ref = `blob:sha256:${hash}`;
		const remote = dir.join("remote");
		await Bun.write(remote, bytes);
		const writes: string[] = [];
		const tier = {
			...fileBlobTier(new Map([[hash, remote]])),
			store() {
				writes.push("store");
			},
			async repair() {
				writes.push("repair");
				return 0;
			},
			async reference() {
				writes.push("reference");
			},
		};
		const store = new BlobStore(dir.join("cache"), storeMode === "local" ? undefined : tier);
		if (storeMode === "buffered") delete tier.readToFile;
		if (storeMode === "local") await store.put(bytes);
		const image = Object.freeze({ type: "input_image" as const, image_url: ref });
		const message: UserMessage = {
			role: "user",
			content: "Inspect the screenshot.",
			timestamp: 0,
			providerPayload: {
				type: "openaiResponsesHistory",
				dt: true,
				items: [{ type: "message", role: "user", content: [image] }],
			},
		};
		const entry: SessionEntry = {
			type: "message",
			id: "provider-image-url",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message,
		};
		if (storeMode === "file") await resolveBlobRefsInEntries([entry], store);
		const resolve = mode === "request" ? resolveSessionRequestImages : resolveSessionReadOnlyImages;
		const resolved = await resolve([entry], store);
		expect(resolved[0]).not.toBe(entry);
		expect(resolved[0]).toMatchObject({
			message: { providerPayload: { items: [{ content: [{ image_url: dataUrl }] }] } },
		});
		expect(image.image_url).toBe(ref);
		expect(await fs.readFile(store.blobPath(hash), "utf8")).toBe(dataUrl);

		const replacement =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
		await Bun.write(store.blobPath(hash), replacement);
		await expect(resolve([entry], store)).rejects.toThrow(/does not hash to/);
		expect(image.image_url).toBe(ref);
		expect(writes).toEqual([]);
		expect(await fs.readFile(store.blobPath(hash), "utf8")).toBe(replacement);
	},
);
