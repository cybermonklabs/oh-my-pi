import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { __saveDirsForTests, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { exportFromFile, exportSessionToHtml, type SessionData } from "../src/export/html";
import { shareSession } from "../src/export/share";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { BlobStore, type SessionBlobTier } from "../src/session/blob-store";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { defaultSessionStorage, FileSessionStorage, setDefaultSessionStorage } from "../src/session/session-storage";
import { collectSubSessions } from "../src/session/sub-sessions";
import { renderExportViewer } from "./helpers/codingagen-18";

const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
const TIMESTAMP = "2026-06-12T00:00:00.000Z";

function image(data: string, mimeType = "image/png"): ImageContent {
	return { type: "image", data, mimeType };
}

function imageEntry(
	id: string,
	attachment: ImageContent,
	text = "look",
): SessionMessageEntry & { message: UserMessage } {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: TIMESTAMP,
		message: { role: "user", content: [{ type: "text", text }, attachment], timestamp: 1 },
	};
}

function transcript(id: string, cwd: string, entries: SessionEntry[], title = id): string {
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: TIMESTAMP,
		cwd,
		title,
		providerPromptCacheKey: "private-export-routing",
		taskPromptCacheKey: "private-parent:export",
	};
	return `${[header, ...entries].map(value => JSON.stringify(value)).join("\n")}\n`;
}

function tierFor(values: readonly Buffer[], fileBacked = true) {
	const blobs = new Map(values.map(data => [new Bun.SHA256().update(data).digest("hex"), data]));
	const fileReads: string[] = [];
	const bufferedReads: string[] = [];
	const tier: SessionBlobTier = {
		store(hash, data) {
			blobs.set(hash, data);
		},
		async sizes(hashes) {
			const sizes = new Map<string, number>();
			for (const hash of hashes) {
				const data = blobs.get(hash);
				if (data) sizes.set(hash, data.length);
			}
			return sizes;
		},
		async read(hashes, visit) {
			for (const hash of hashes) {
				bufferedReads.push(hash);
				const data = blobs.get(hash);
				if (data) await visit(hash, data);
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
	if (fileBacked) {
		tier.readToFile = async (hash, destination) => {
			fileReads.push(hash);
			const data = blobs.get(hash);
			if (!data) throw new Error(`Fixture tier does not hold ${hash}`);
			await fs.writeFile(destination, data);
			return data.length;
		};
	}
	return { tier, fileReads, bufferedReads };
}

function reference(data: Buffer): string {
	return `blob:sha256:${new Bun.SHA256().update(data).digest("hex")}`;
}

function exportedImage(entries: SessionEntry[], id: string): ImageContent {
	const entry = entries.find(entry => entry.id === id);
	if (entry?.type !== "message" || entry.message.role !== "user" || !Array.isArray(entry.message.content)) {
		throw new Error(`Export lost user image entry ${id}`);
	}
	const block = entry.message.content.find(block => block.type === "image");
	if (!block || block.type !== "image") throw new Error(`Export lost image block in ${id}`);
	return block;
}

async function readHtmlData(outputPath: string): Promise<SessionData> {
	const html = await Bun.file(outputPath).text();
	const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
	if (!encoded) throw new Error("HTML export omitted its session-data payload");
	return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
}

async function uploadedSnapshot(sm: SessionManager, obfuscator?: SecretObfuscator) {
	const uploads: Uint8Array<ArrayBuffer>[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			uploads.push(new Uint8Array(await request.arrayBuffer()));
			return Response.json({ id: "retainedimage01" });
		},
	});
	try {
		const result = await shareSession(sm, { serverUrl: `http://localhost:${server.port}`, obfuscator });
		expect(uploads).toHaveLength(1);
		const sealed = uploads[0]!;
		const key = await crypto.subtle.importKey(
			"raw",
			Buffer.from(result.url.split("#")[1]!, "base64url"),
			"AES-GCM",
			false,
			["decrypt"],
		);
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: sealed.subarray(0, 12) },
			key,
			sealed.subarray(12),
		);
		const data = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(plain)))) as SessionData;
		return { data, result };
	} finally {
		server.stop(true);
	}
}

describe("retained image consumer exports", () => {
	for (const source of ["manager", "file"] as const) {
		test(`${source} HTML exports verified retained file-tier image bytes without editing history`, async () => {
			using temp = TempDir.createSync("@export-retained-image-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const bytes = Buffer.from(PNG_DATA, "base64");
			const ref = reference(bytes);
			const hash = ref.slice("blob:sha256:".length);
			const { tier, fileReads, bufferedReads } = tierFor([bytes]);
			const storage = Object.assign(new FileSessionStorage(), { blobTier: tier });
			const file = temp.join("main.jsonl");
			const saved = transcript("main", temp.path(), [imageEntry("main-image", image(ref))]);
			await Bun.write(file, saved);
			const childFile = temp.join("main", "Scout.jsonl");
			const childSaved = transcript("scout", temp.path(), [
				{
					type: "message",
					id: "child-note",
					parentId: null,
					timestamp: TIMESTAMP,
					message: { role: "user", content: [{ type: "text", text: "child text" }], timestamp: 2 },
				},
			]);
			await Bun.write(childFile, childSaved);
			const outputPath = temp.join(`${source}.html`);
			const previousStorage = defaultSessionStorage();
			let sm: SessionManager | undefined;
			let retained: SessionEntry[] | undefined;
			try {
				if (source === "file") {
					setDefaultSessionStorage(storage);
					await exportFromFile(file, { outputPath });
				} else {
					sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
					retained = sm.getEntries();
					expect(exportedImage(retained, "main-image").data).toBe(ref);
					await exportSessionToHtml(sm, undefined, { outputPath });
				}
				expect(fileReads).toEqual([hash]);
				expect(bufferedReads).toEqual([]);
				const store = new BlobStore(getBlobsDir());
				expect(await fs.readFile(store.blobPath(hash))).toEqual(bytes);
				const data = await readHtmlData(outputPath);
				const attachment = exportedImage(data.entries, "main-image");
				expect(attachment.data).toBe(PNG_DATA);
				expect(Buffer.from(attachment.data, "base64")).toEqual(bytes);
				expect(attachment.mimeType).toBe("image/png");
				expect(JSON.stringify(data)).not.toContain("blob:sha256:");
				expect(JSON.stringify(data)).not.toContain(getBlobsDir());
				expect(data.header?.providerPromptCacheKey).toBeUndefined();
				expect(data.header?.taskPromptCacheKey).toBeUndefined();
				expect(data.leafId).toBe("main-image");
				expect(data.subSessions?.Scout?.entries.map(entry => entry.id)).toEqual(["child-note"]);
				expect(data.trace?.tracks.map(track => track.id)).toEqual(["main", "Scout"]);
				if (sm && retained) {
					expect(exportedImage(retained, "main-image").data).toBe(ref);
					expect(exportedImage(sm.getEntries(), "main-image").data).toBe(ref);
				}
				expect(await Bun.file(file).text()).toBe(saved);
				expect(await Bun.file(childFile).text()).toBe(childSaved);
			} finally {
				setDefaultSessionStorage(previousStorage);
				await sm?.close();
			}
		});
	}

	for (const backing of ["file-tier", "buffered-tier", "local-only"] as const) {
		for (const child of [
			{ key: "Scout", name: "Scout.jsonl", color: "red" },
			{ key: "Archived", name: "Archived.jsonl.gz", color: "green" },
			{ key: "__advisor.reviewer", name: "__advisor.reviewer.jsonl", color: "blue" },
		]) {
			test(`${backing} HTML embeds and renders cold ${child.key} child image`, async () => {
				using temp = TempDir.createSync("@export-child-images-");
				using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
				setAgentDir(temp.path());
				const mainBytes = Buffer.from(PNG_DATA, "base64");
				const childBytes = Buffer.from(
					`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><path fill="${child.color}" d="M0 0h1v1H0z"/></svg>`,
				);
				const { tier, fileReads, bufferedReads } = tierFor([mainBytes, childBytes], backing === "file-tier");
				const storage =
					backing === "local-only"
						? new FileSessionStorage()
						: Object.assign(new FileSessionStorage(), { blobTier: tier });
				const store = new BlobStore(getBlobsDir());
				if (backing === "local-only") {
					await store.put(mainBytes, { extension: "png" });
					await store.put(childBytes, { extension: "svg" });
				}
				const mainFile = temp.join("main.jsonl");
				const mainSaved = transcript("main", temp.path(), [imageEntry("main-image", image(reference(mainBytes)))]);
				const childFile = temp.join("main", child.name);
				const childSaved = transcript(child.key, temp.path(), [
					imageEntry("child-image", image(reference(childBytes), "image/svg+xml"), child.key),
				]);
				await Bun.write(mainFile, mainSaved);
				await Bun.write(childFile, child.name.endsWith(".gz") ? Bun.gzipSync(childSaved) : childSaved);
				const sm = await SessionManager.open(mainFile, undefined, storage, { suppressBreadcrumb: true });
				try {
					const retained = JSON.stringify(sm.getEntries());
					if (backing !== "local-only") {
						expect(await store.has(reference(childBytes).slice("blob:sha256:".length))).toBe(false);
					}
					const outputPath = temp.join("children.html");
					await exportSessionToHtml(sm, undefined, { outputPath });
					const data = await readHtmlData(outputPath);
					const mainOnlyPath = temp.join("main-only.html");
					await exportSessionToHtml(sm, undefined, { outputPath: mainOnlyPath, includeSubSessions: false });
					const mainOnly = await readHtmlData(mainOnlyPath);
					expect(mainOnly.subSessions).toBeUndefined();
					expect(mainOnly.trace?.tracks.map(track => track.id)).toEqual(["main"]);

					await fs.rm(getBlobsDir(), { recursive: true, force: true });
					const { document } = renderExportViewer(data.entries, data.leafId!, { subSessions: data.subSessions });
					const link = document.querySelector(`.session-link[data-session="${child.key}"]`);
					if (!link) throw new Error(`Viewer omitted ${child.key} selection`);
					link.click();
					expect(document.querySelector("#messages img.message-image")?.getAttribute("src")).toBe(
						`data:image/svg+xml;base64,${childBytes.toString("base64")}`,
					);
					expect(document.querySelector('.session-link[aria-current="page"]')?.getAttribute("data-session")).toBe(
						child.key,
					);
					document.querySelector('.session-link[data-session=""]')!.click();
					expect(document.querySelector("#messages img.message-image")?.getAttribute("src")).toBe(
						`data:image/png;base64,${PNG_DATA}`,
					);

					const sub = data.subSessions?.[child.key];
					if (!sub) throw new Error(`HTML export omitted ${child.key}`);
					expect(exportedImage(sub.entries, "child-image").data).toBe(childBytes.toString("base64"));
					expect(sub).toMatchObject({ agentId: child.key, parent: null, leafId: "child-image" });
					expect(sub.header?.id).toBe(child.key);
					expect(sub.header?.providerPromptCacheKey).toBeUndefined();
					expect(sub.header?.taskPromptCacheKey).toBeUndefined();
					expect(exportedImage(data.entries, "main-image").data).toBe(PNG_DATA);
					expect(data.trace?.tracks.map(track => track.id).sort()).toEqual([child.key, "main"]);
					expect(JSON.stringify(data)).not.toContain("blob:sha256:");
					expect(JSON.stringify(data)).not.toContain(getBlobsDir());
					expect(JSON.stringify(sm.getEntries())).toBe(retained);
					expect(await Bun.file(mainFile).text()).toBe(mainSaved);
					const actualChild = child.name.endsWith(".gz")
						? new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await Bun.file(childFile).arrayBuffer())))
						: await Bun.file(childFile).text();
					expect(actualChild).toBe(childSaved);
					expect(Object.keys(await collectSubSessions(mainFile, { storage }))).toEqual(
						child.key === "Scout" ? ["Scout"] : [],
					);
					const hashes = [mainBytes, childBytes]
						.map(bytes => reference(bytes).slice("blob:sha256:".length))
						.sort();
					expect([...(backing === "file-tier" ? fileReads : bufferedReads)].sort()).toEqual(
						backing === "local-only" ? [] : hashes,
					);
					expect(backing === "file-tier" ? bufferedReads : fileReads).toEqual([]);
				} finally {
					await sm.close();
				}
			});
		}
	}

	for (const redact of [false, true]) {
		test(`share uploads verified retained file-tier image bytes with redaction ${redact ? "enabled" : "disabled"}`, async () => {
			using temp = TempDir.createSync("@share-retained-image-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const secret = "retained-share-secret-ABCDE";
			const bytes = Buffer.from(PNG_DATA, "base64");
			const ref = reference(bytes);
			const storage = Object.assign(new FileSessionStorage(), { blobTier: tierFor([bytes]).tier });
			const file = temp.join("main.jsonl");
			const saved = transcript(
				"main",
				temp.path(),
				[imageEntry("shared-image", image(ref), `token ${secret}`)],
				secret,
			);
			await Bun.write(file, saved);
			const sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
			try {
				const retained = sm.getEntries();
				expect(exportedImage(retained, "shared-image").data).toBe(ref);
				const obfuscator = redact
					? new SecretObfuscator([
							{ type: "plain", content: secret },
							{ type: "plain", content: PNG_DATA.slice(0, 16) },
						])
					: undefined;
				const { data, result } = await uploadedSnapshot(sm, obfuscator);
				const entry = data.entries.find(candidate => candidate.id === "shared-image");
				if (entry?.type !== "message" || entry.message.role !== "user" || !Array.isArray(entry.message.content)) {
					throw new Error("Share omitted the text-and-image user turn");
				}
				const textBlock = entry.message.content.find(block => block.type === "text");
				if (!textBlock || textBlock.type !== "text") throw new Error("Share omitted adjacent text block");
				const flat = JSON.stringify(data);
				if (redact) {
					expect(textBlock.text).not.toContain(secret);
					expect(textBlock.text).toContain("token ");
					expect(flat).not.toContain(secret);
				} else {
					expect(textBlock.text).toBe(`token ${secret}`);
					expect(flat).toContain(secret);
				}
				const attachment = exportedImage(data.entries, "shared-image");
				expect(attachment.data).toBe(PNG_DATA);
				expect(Buffer.from(attachment.data, "base64")).toEqual(bytes);
				expect(result.truncated).toBe(false);
				expect(flat).not.toContain("blob:sha256:");
				expect(flat).not.toContain(getBlobsDir());
				expect(data.header?.providerPromptCacheKey).toBeUndefined();
				expect(data.header?.taskPromptCacheKey).toBeUndefined();
				expect(data.leafId).toBe("shared-image");
				expect(exportedImage(retained, "shared-image").data).toBe(ref);
				expect(exportedImage(sm.getEntries(), "shared-image").data).toBe(ref);
				expect(await Bun.file(file).text()).toBe(saved);
			} finally {
				await sm.close();
			}
		});
	}

	test("share redacts a secret resolved inside a retained file-tier tool-call argument image_url", async () => {
		using temp = TempDir.createSync("@share-retained-tool-arg-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.path());
		const secret = "toolargsecret-XYZ123";
		const dataUrl = `data:image/png;base64,${PNG_DATA}#${secret}`;
		const urlBytes = Buffer.from(dataUrl, "utf8");
		const ref = reference(urlBytes);
		const storage = Object.assign(new FileSessionStorage(), { blobTier: tierFor([urlBytes]).tier });
		const file = temp.join("main.jsonl");
		const toolCallEntry: SessionMessageEntry = {
			type: "message",
			id: "tool-arg-url",
			parentId: null,
			timestamp: TIMESTAMP,
			message: {
				role: "assistant",
				api: "openai-completions",
				provider: "test",
				model: "test/model",
				stopReason: "toolUse",
				timestamp: 1,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [
					{
						type: "toolCall",
						id: "call-image-url",
						name: "inspect",
						arguments: { image_url: ref },
					},
				],
			},
		};
		await Bun.write(file, transcript("main", temp.path(), [toolCallEntry]));
		const sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		try {
			const retainedEntry = sm.getEntries().find(entry => entry.id === "tool-arg-url");
			if (retainedEntry?.type !== "message" || retainedEntry.message.role !== "assistant") {
				throw new Error("Fixture lost retained assistant tool call");
			}
			const retainedBlock = retainedEntry.message.content[0];
			if (retainedBlock?.type !== "toolCall") throw new Error("Fixture lost retained tool-call arguments");
			expect(retainedBlock.arguments.image_url).toBe(ref);
			const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
			const { data, result } = await uploadedSnapshot(sm, obfuscator);
			const sharedEntry = data.entries.find(entry => entry.id === "tool-arg-url");
			if (sharedEntry?.type !== "message" || sharedEntry.message.role !== "assistant") {
				throw new Error("Share omitted assistant tool call");
			}
			const sharedBlock = sharedEntry.message.content[0];
			if (sharedBlock?.type !== "toolCall") throw new Error("Share omitted tool-call arguments");
			const sharedUrl = sharedBlock.arguments.image_url;
			if (typeof sharedUrl !== "string") throw new Error("Share omitted image_url argument");
			expect(sharedUrl).toStartWith(`data:image/png;base64,${PNG_DATA}#`);
			expect(sharedUrl).not.toContain(secret);
			expect(JSON.stringify(data)).not.toContain(secret);
			expect(JSON.stringify(data)).not.toContain("blob:sha256:");
			expect(result.truncated).toBe(false);
			expect(retainedBlock.arguments.image_url).toBe(ref);
		} finally {
			await sm.close();
		}
	});

	for (const control of ["ref-regex", "global-collision"] as const) {
		test(`share preserves hydrated argument redaction under ${control}`, async () => {
			using temp = TempDir.createSync("@share-argument-order-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const hidden = "tok_argument_secret";
			const plainSecret = "plain-title-secret-ABCDE";
			const dataUrl = `data:image/png;base64,${PNG_DATA}#${hidden}`;
			const bytes = Buffer.from(dataUrl, "utf8");
			const ref = reference(bytes);
			const storage = Object.assign(new FileSessionStorage(), { blobTier: tierFor([bytes]).tier });
			const file = temp.join("main.jsonl");
			const toolEntry: SessionMessageEntry = {
				type: "message",
				id: "call",
				parentId: null,
				timestamp: TIMESTAMP,
				message: {
					role: "assistant",
					api: "openai-completions",
					provider: "test",
					model: "test/model",
					stopReason: "toolUse",
					timestamp: 1,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					content: [{ type: "toolCall", id: "c1", name: "inspect", arguments: { image_url: ref } }],
				},
			};
			await Bun.write(file, transcript("main", temp.path(), [toolEntry], plainSecret));
			const sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
			try {
				const obfuscator = new SecretObfuscator([
					{ type: "plain", content: plainSecret, friendlyName: "TOKARGUMENTSECRET" },
					{ type: "regex", content: "tok_[a-z_]+" },
					...(control === "ref-regex" ? [{ type: "regex" as const, content: "blob:sha256:[a-f0-9]+" }] : []),
				]);
				const { data } = await uploadedSnapshot(sm, obfuscator);
				const entry = data.entries.find(entry => entry.id === "call");
				if (entry?.type !== "message" || entry.message.role !== "assistant") {
					throw new Error("Share omitted argument control");
				}
				const block = entry.message.content[0];
				if (block?.type !== "toolCall") throw new Error("Share omitted control tool call");
				expect(block.arguments.image_url).toStartWith(`data:image/png;base64,${PNG_DATA}#`);
				const flat = JSON.stringify(data);
				expect(flat).not.toContain(hidden);
				expect(flat).not.toContain(plainSecret);
				expect(flat).not.toContain("blob:sha256:");
				expect(flat).not.toContain("TOKARGUMENTSECRET_");
				expect(obfuscator.deobfuscate(flat)).toContain(hidden);
				expect(obfuscator.deobfuscate(flat)).toContain(plainSecret);
			} finally {
				await sm.close();
			}
		});
	}

	test("share fits resolved retained images to the existing upload budget", async () => {
		using temp = TempDir.createSync("@share-retained-budget-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.path());
		const bytes = Buffer.alloc(1_200_000);
		for (let offset = 0; offset < bytes.length; offset += 65_536) {
			crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65_536, bytes.length)));
		}
		const ref = reference(bytes);
		const storage = Object.assign(new FileSessionStorage(), { blobTier: tierFor([bytes]).tier });
		const file = temp.join("main.jsonl");
		await Bun.write(
			file,
			transcript("main", temp.path(), [imageEntry("large-image", image(ref), "keep this caption")]),
		);
		const sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		try {
			const { data, result } = await uploadedSnapshot(sm);
			expect(result.truncated).toBe(true);
			expect(JSON.stringify(data)).not.toContain("blob:sha256:");
			expect(JSON.stringify(data)).toContain("keep this caption");
			const entry = data.entries.find(entry => entry.id === "large-image");
			if (entry?.type !== "message" || entry.message.role !== "user" || !Array.isArray(entry.message.content)) {
				throw new Error("Share fitting lost the image's user turn");
			}
			expect(entry.message.content.some(block => block.type === "image")).toBe(false);
			expect(exportedImage(sm.getEntries(), "large-image").data).toBe(ref);
		} finally {
			await sm.close();
		}
	});

	for (const source of ["inline", "buffered-tier"] as const) {
		test(`${source} HTML and share exports retain the existing inline image contract`, async () => {
			using temp = TempDir.createSync("@export-image-control-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const bytes = Buffer.from(PNG_DATA, "base64");
			const storage =
				source === "buffered-tier"
					? Object.assign(new FileSessionStorage(), { blobTier: tierFor([bytes], false).tier })
					: new FileSessionStorage();
			const file = temp.join("main.jsonl");
			await Bun.write(
				file,
				transcript("main", temp.path(), [
					imageEntry("image", image(source === "inline" ? PNG_DATA : reference(bytes))),
				]),
			);
			const sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
			try {
				expect(exportedImage(sm.getEntries(), "image").data).toBe(PNG_DATA);
				const outputPath = temp.join("control.html");
				await exportSessionToHtml(sm, undefined, { outputPath, includeSubSessions: false });
				expect(exportedImage((await readHtmlData(outputPath)).entries, "image").data).toBe(PNG_DATA);
				expect(exportedImage((await uploadedSnapshot(sm)).data.entries, "image").data).toBe(PNG_DATA);
			} finally {
				await sm.close();
			}
		});
	}
});
