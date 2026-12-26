import { expect, it } from "bun:test";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { MAX_RPC_FRAME_BYTES, RpcFrameDecoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { isRecord, readLines, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

async function startAgent(dir: TempDir, sizes: number[], denyFirstImage = false) {
	const files: [string, string][] = [];
	const dataUrls: string[] = [];
	const bytes: Buffer[] = [];
	const entries = [];
	const timestamp = new Date(0).toISOString();
	for (const [index, size] of sizes.entries()) {
		const data = Buffer.alloc(size, index + 1);
		const hash = new Bun.SHA256().update(data).digest("hex");
		const file = dir.join(`remote-${index}`);
		await Bun.write(file, data);
		const dataUrl = `data:image/png;base64,${Buffer.from(`url-${index}`).toString("base64")}`;
		const urlHash = new Bun.SHA256().update(dataUrl).digest("hex");
		const urlFile = dir.join(`remote-url-${index}`);
		await Bun.write(urlFile, dataUrl);
		files.push([hash, file], [urlHash, urlFile]);
		bytes.push(data);
		dataUrls.push(dataUrl);
		const image: ImageContent = { type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` };
		entries.push({
			type: "message",
			id: `image-${index}`,
			parentId: index === 0 ? null : `image-${index - 1}`,
			timestamp,
			message: {
				role: "user",
				timestamp: index,
				content: [{ type: "text", text: `image ${index}` }, image],
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: "openai",
					items: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_image", image_url: `blob:sha256:${urlHash}` }],
						},
					],
				},
			},
		});
	}
	entries.push({
		type: "label",
		id: "image-label",
		parentId: `image-${sizes.length - 1}`,
		timestamp,
		targetId: "image-0",
		label: "screenshot",
	});
	const sessionFile = dir.join("session.jsonl");
	const manifest = dir.join("blob-manifest.json");
	await Bun.write(manifest, JSON.stringify(files));
	await Bun.write(
		sessionFile,
		`${[{ type: "session", version: 3, id: "rpc-file-images", timestamp, cwd: dir.path() }, ...entries]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", "blob-file-rpc-agent.ts"),
			dir.path(),
			sessionFile,
			manifest,
			...(denyFirstImage ? ["deny-first-image"] : []),
		],
		{
			cwd: dir.path(),
			env: { HOME: dir.path(), TMPDIR: dir.path(), PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const errors = new Response(child.stderr).text();
	const frames: Frame[] = [];
	const physicalSizes: number[] = [];
	const decoder = new RpcFrameDecoder();
	let changed = Promise.withResolvers<void>();
	let ended = false;
	let readError: unknown;
	const reading = (async () => {
		try {
			for await (const line of readLines(child.stdout)) {
				physicalSizes.push(line.byteLength + 1);
				const frame = decoder.push(JSON.parse(new TextDecoder().decode(line)));
				if (isRecord(frame)) frames.push(frame);
				changed.resolve();
				changed = Promise.withResolvers<void>();
			}
		} catch (error) {
			readError = error;
		} finally {
			ended = true;
			changed.resolve();
		}
	})();
	const waitFor = async (match: (frame: Frame) => boolean): Promise<Frame> => {
		for (;;) {
			const found = frames.find(match);
			if (found) return found;
			if (ended) throw new Error(`Image RPC ended: ${String(readError ?? "EOF")}\n${await errors}`);
			await changed.promise;
		}
	};
	const stop = async () => {
		child.kill();
		await child.exited;
		await reading;
		await errors;
	};
	let sequence = 0;
	const request = async (type: string, fields: Frame = {}) => {
		const id = `request-${++sequence}`;
		child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
		child.stdin.flush();
		return withTimeout(
			waitFor(frame => frame.type === "response" && frame.id === id),
			10_000,
			`No ${type} response`,
		);
	};
	try {
		await withTimeout(
			waitFor(frame => frame.type === "ready"),
			20_000,
			"Image RPC never became ready",
		);
	} catch (error) {
		await stop();
		throw error;
	}
	return { request, stop, physicalSizes, bytes, dataUrls, sessionFile };
}

function messagesOf(response: Frame): Frame[] {
	if (!isRecord(response.data) || !Array.isArray(response.data.messages)) {
		throw new Error("Expected RPC response data.messages");
	}
	return response.data.messages.map(message => {
		if (!isRecord(message)) throw new Error("Expected an RPC message object");
		return message;
	});
}

function pageOf(response: Frame): { messages: Frame[]; totalMessages: number; nextCursor?: string } {
	const messages = messagesOf(response);
	const data = response.data;
	if (!isRecord(data) || typeof data.totalMessages !== "number") throw new Error("Expected the page total");
	if (data.nextCursor !== undefined && typeof data.nextCursor !== "string")
		throw new Error("Expected a cursor string");
	return { messages, totalMessages: data.totalMessages, nextCursor: data.nextCursor };
}

function imageData(messages: readonly Frame[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user" || !Array.isArray(message.content)) return [];
		return message.content.flatMap((block: unknown) => {
			if (!isRecord(block) || block.type !== "image") return [];
			if (typeof block.data !== "string") throw new Error("Expected image data on the RPC wire");
			return [block.data];
		});
	});
}

function providerImageUrls(messages: readonly Frame[]): string[] {
	return messages.flatMap(message => {
		const payload = message.providerPayload;
		if (!isRecord(payload) || !Array.isArray(payload.items)) return [];
		return payload.items.flatMap((item: unknown) => {
			if (!isRecord(item) || !Array.isArray(item.content)) return [];
			return item.content.flatMap((part: unknown) =>
				isRecord(part) && typeof part.image_url === "string" ? [part.image_url] : [],
			);
		});
	});
}

function entriesOf(response: Frame): Frame[] {
	if (!isRecord(response.data) || !Array.isArray(response.data.entries)) throw new Error("Expected RPC entries");
	return response.data.entries.map(entry => {
		if (!isRecord(entry)) throw new Error("Expected an RPC entry object");
		return entry;
	});
}

function entryMessages(entries: readonly Frame[]): Frame[] {
	return entries.flatMap(entry => (entry.type === "message" && isRecord(entry.message) ? [entry.message] : []));
}

it("returns detached hydrated get_entries slices with their durable leaf", async () => {
	using dir = TempDir.createSync("@rpc-file-image-entries-");
	const agent = await startAgent(dir, [4096, 8192], true);
	const before = await Bun.file(agent.sessionFile).text();
	try {
		const response = await agent.request("get_entries", { since: "image-0" });
		expect(response.success).toBe(true);
		const entries = entriesOf(response);
		expect(entries.map(entry => entry.id)).toEqual(["image-1", "image-label"]);
		expect(isRecord(response.data) ? response.data.leafId : undefined).toBe("image-label");
		expect(imageData(entryMessages(entries))).toEqual([agent.bytes[1]!.toString("base64")]);
		expect(providerImageUrls(entryMessages(entries))).toEqual([agent.dataUrls[1]!]);
		expect(JSON.stringify(response)).not.toContain("blob:sha256:");
		expect(JSON.stringify(response)).not.toContain(dir.path());
		const invalid = await agent.request("get_entries", { since: "missing-entry" });
		expect(invalid).toMatchObject({ success: false, code: "unknown_since" });
		expect(await Bun.file(agent.sessionFile).text()).toBe(before);
	} finally {
		await agent.stop();
	}
}, 30_000);

it("returns a hydrated get_tree without losing children, labels or leaf", async () => {
	using dir = TempDir.createSync("@rpc-file-image-tree-");
	const agent = await startAgent(dir, [4096, 8192]);
	const before = await Bun.file(agent.sessionFile).text();
	try {
		const response = await agent.request("get_tree");
		expect(response.success).toBe(true);
		if (!isRecord(response.data) || !Array.isArray(response.data.tree)) throw new Error("Expected RPC tree");
		expect(response.data.tree).toHaveLength(1);
		const ids: unknown[] = [];
		const labels: unknown[] = [];
		const children: unknown[] = [];
		const entries: Frame[] = [];
		const pending: unknown[] = [...response.data.tree];
		while (pending.length > 0) {
			const node = pending.pop();
			if (!isRecord(node) || !isRecord(node.entry) || !Array.isArray(node.children))
				throw new Error("Expected a tree node");
			ids.push(node.entry.id);
			labels.push(node.label);
			children.push(node.children.length);
			entries.push(node.entry);
			pending.push(...node.children.toReversed());
		}
		expect(ids).toEqual(["image-0", "image-1", "image-label"]);
		expect(labels).toEqual(["screenshot", undefined, undefined]);
		expect(children).toEqual([1, 1, 0]);
		expect(response.data.leafId).toBe("image-label");
		expect(imageData(entryMessages(entries))).toEqual(agent.bytes.map(data => data.toString("base64")));
		expect(providerImageUrls(entryMessages(entries))).toEqual(agent.dataUrls);
		expect(JSON.stringify(response)).not.toContain("blob:sha256:");
		expect(JSON.stringify(response)).not.toContain(dir.path());
		expect(await Bun.file(agent.sessionFile).text()).toBe(before);
	} finally {
		await agent.stop();
	}
}, 30_000);

it("returns verified image bytes over the legacy get_messages wire without replacing retained references", async () => {
	using dir = TempDir.createSync("@rpc-file-image-");
	const agent = await startAgent(dir, [4096]);
	const before = await Bun.file(agent.sessionFile).text();
	try {
		const response = await agent.request("get_messages");
		expect(response.success).toBe(true);
		const messages = messagesOf(response);
		expect(imageData(messages)).toEqual(agent.bytes.map(data => data.toString("base64")));
		expect(providerImageUrls(messages)).toEqual(agent.dataUrls);
		expect(JSON.stringify(response)).not.toContain("blob:sha256:");
		expect(JSON.stringify(response)).not.toContain(dir.path());
		expect(await Bun.file(agent.sessionFile).text()).toBe(before);
		expect(agent.physicalSizes.every(size => size <= MAX_RPC_FRAME_BYTES)).toBe(true);
	} finally {
		await agent.stop();
	}
}, 30_000);

it("sizes get_messages_page from resolved image bytes and preserves chronological cursor boundaries", async () => {
	using dir = TempDir.createSync("@rpc-file-image-pages-");
	const agent = await startAgent(dir, [330 * 1024, 330 * 1024, 330 * 1024]);
	try {
		const reconstructed: Frame[] = [];
		const cursors = new Set<string>();
		let cursor: string | undefined;
		let pageCount = 0;
		do {
			const response = await agent.request("get_messages_page", { limit: 256, ...(cursor ? { cursor } : {}) });
			expect(response.success).toBe(true);
			const page = pageOf(response);
			expect(page.totalMessages).toBe(3);
			expect(page.messages).toHaveLength(1);
			expect(Buffer.byteLength(JSON.stringify(page.messages), "utf8")).toBeLessThanOrEqual(768 * 1024);
			expect(imageData(page.messages)).toEqual([agent.bytes[pageCount]!.toString("base64")]);
			expect(JSON.stringify(response)).not.toContain("blob:sha256:");
			expect(JSON.stringify(response)).not.toContain(dir.path());
			reconstructed.push(...page.messages);
			cursor = page.nextCursor;
			if (cursor) {
				expect(cursors.has(cursor)).toBe(false);
				cursors.add(cursor);
			}
			pageCount++;
		} while (cursor);
		expect(pageCount).toBe(3);
		expect(reconstructed.map(message => message.timestamp)).toEqual([0, 1, 2]);
		expect(imageData(reconstructed)).toEqual(agent.bytes.map(data => data.toString("base64")));
		expect(providerImageUrls(reconstructed)).toEqual(agent.dataUrls);
		expect(agent.physicalSizes.every(size => size <= MAX_RPC_FRAME_BYTES)).toBe(true);
		const invalid = await agent.request("get_messages_page", { limit: 0 });
		expect(invalid).toMatchObject({ success: false, error: "RPC message page limit must be between 1 and 256" });
	} finally {
		await agent.stop();
	}
}, 30_000);

it("refuses an oversized resolved image on v1 and carries it losslessly after v2 negotiation", async () => {
	using dir = TempDir.createSync("@rpc-file-image-chunks-");
	const agent = await startAgent(dir, [900 * 1024, 4096]);
	try {
		const refused = await agent.request("get_messages_page", { limit: 256 });
		expect(refused).toMatchObject({ success: false, error: "RPC response exceeded the transport limit" });
		expect(await agent.request("negotiate_protocol", { protocolVersion: 2 })).toMatchObject({ success: true });
		const first = await agent.request("get_messages_page", { limit: 256 });
		expect(first.success).toBe(true);
		const page = pageOf(first);
		expect(page.messages).toHaveLength(1);
		expect(imageData(page.messages)).toEqual([agent.bytes[0]!.toString("base64")]);
		expect(page.nextCursor).toBeDefined();
		const second = await agent.request("get_messages_page", { cursor: page.nextCursor, limit: 256 });
		expect(second.success).toBe(true);
		const last = pageOf(second);
		expect(imageData(last.messages)).toEqual([agent.bytes[1]!.toString("base64")]);
		expect(last.nextCursor).toBeUndefined();
		expect(agent.physicalSizes.every(size => size <= MAX_RPC_FRAME_BYTES)).toBe(true);
	} finally {
		await agent.stop();
	}
}, 30_000);
