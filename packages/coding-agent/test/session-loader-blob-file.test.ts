import { expect, it } from "bun:test";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import { BlobStore, type SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";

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

it("restores a 600 MiB cold image to disk within 160 MiB of idle RSS", async () => {
	using temp = TempDir.createSync("@session-blob-file-");
	const chunk = Buffer.alloc(4 * MiB, 0x5a);
	const size = 600 * MiB;
	const digest = new Bun.SHA256();
	for (let offset = 0; offset < size; offset += chunk.length) digest.update(chunk);
	const hash = digest.digest("hex");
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
	const store = new BlobStore(temp.path(), tier);
	// Sample actual memory while disk I/O is in flight, without delaying the restore.
	const timer = setInterval(sample, 5);
	try {
		// A cold entry contributes a reference without decoding the image for display.
		await resolveBlobRefsInEntries([], store, undefined, { collected: new Map([[hash, "image/png"]]) });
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
