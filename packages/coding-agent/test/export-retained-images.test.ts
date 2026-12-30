import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { __saveDirsForTests, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { exportFromFile, exportSessionToHtml, type SessionData } from "../src/export/html";
import { writeBase64Json } from "../src/export/html/payload";
import { maskForShare, shareSession } from "../src/export/share";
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
import { SqlSessionStorage } from "../src/session/sql-session-storage";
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

function toolCallEntry(id: string, args: Record<string, unknown>): SessionMessageEntry {
	return {
		type: "message",
		id,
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
			content: [{ type: "toolCall", id: `call-${id}`, name: "inspect", arguments: args }],
		},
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

interface TieredStorage {
	storage: FileSessionStorage;
	/** What the tier was asked; it answers no read while `down`, as a database that cannot be reached. */
	seen: { reads: string[]; writes: string[]; down: boolean };
}

/** A file storage whose tier holds `values`. */
function tierFor(values: readonly Buffer[]): TieredStorage {
	const blobs = new Map(values.map(data => [new Bun.SHA256().update(data).digest("hex"), data]));
	const seen: TieredStorage["seen"] = { reads: [], writes: [], down: false };
	const tier: SessionBlobTier = {
		store(hash, data) {
			seen.writes.push(`store ${hash}`);
			blobs.set(hash, data);
		},
		async sizes(hashes) {
			if (seen.down) throw new Error("the tier is down");
			return new Map(hashes.flatMap(hash => (blobs.has(hash) ? [[hash, blobs.get(hash)!.length] as const] : [])));
		},
		async read(hashes, visit) {
			for (const hash of hashes) {
				seen.reads.push(hash);
				const data = blobs.get(hash);
				if (data) await visit(hash, data);
			}
		},
		async repair(hashes) {
			seen.writes.push(`repair ${hashes.join()}`);
			return 0;
		},
		async reference(sessionPath, hashes) {
			seen.writes.push(`reference ${sessionPath} ${hashes.join()}`);
		},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
	return { storage: Object.assign(new FileSessionStorage(), { blobTier: tier }), seen };
}

function reference(data: Buffer): string {
	return `blob:sha256:${new Bun.SHA256().update(data).digest("hex")}`;
}

/**
 * The session `file` opened while its database was down, so it holds references where another open holds the images,
 * and then the database up again.
 */
async function openedWhileDown(file: string, { storage, seen }: TieredStorage): Promise<SessionManager> {
	seen.down = true;
	const sm = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
	seen.down = false;
	seen.writes.length = 0;
	return sm;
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

function exportedArguments(entries: SessionEntry[], id: string): Record<string, unknown> {
	const entry = entries.find(entry => entry.id === id);
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error(`Export lost the call ${id}`);
	const block = entry.message.content[0];
	if (block?.type !== "toolCall") throw new Error(`Export lost the tool call of ${id}`);
	return block.arguments;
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
		test(`${source} HTML exports verified tier image bytes without editing history`, async () => {
			using temp = TempDir.createSync("@export-retained-image-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const bytes = Buffer.from(PNG_DATA, "base64");
			const ref = reference(bytes);
			const hash = ref.slice("blob:sha256:".length);
			const tiered = tierFor([bytes]);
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
			try {
				if (source === "file") {
					setDefaultSessionStorage(tiered.storage);
					await exportFromFile(file, { outputPath });
				} else {
					sm = await openedWhileDown(file, tiered);
					expect(exportedImage(sm.getEntries(), "main-image").data).toBe(ref);
					await exportSessionToHtml(sm, undefined, { outputPath });
					expect(exportedImage(sm.getEntries(), "main-image").data).toBe(ref);
					expect(tiered.seen.writes).toEqual([]);
				}
				expect(tiered.seen.reads).toEqual([hash]);
				const store = new BlobStore(getBlobsDir());
				expect(await fs.readFile(store.blobPath(hash))).toEqual(bytes);
				const data = await readHtmlData(outputPath);
				const attachment = exportedImage(data.entries, "main-image");
				expect(attachment.data).toBe(PNG_DATA);
				expect(attachment.mimeType).toBe("image/png");
				expect(JSON.stringify(data)).not.toContain("blob:sha256:");
				expect(JSON.stringify(data)).not.toContain(getBlobsDir());
				expect(data.header?.providerPromptCacheKey).toBeUndefined();
				expect(data.header?.taskPromptCacheKey).toBeUndefined();
				expect(data.leafId).toBe("main-image");
				expect(data.subSessions?.Scout?.entries.map(entry => entry.id)).toEqual(["child-note"]);
				expect(data.trace?.tracks.map(track => track.id)).toEqual(["main", "Scout"]);
				expect(await Bun.file(file).text()).toBe(saved);
				expect(await Bun.file(childFile).text()).toBe(childSaved);
			} finally {
				setDefaultSessionStorage(previousStorage);
				await sm?.close();
			}
		});
	}

	for (const backing of ["tier", "local-only"] as const) {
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
				const { storage: tiered, seen } = tierFor([mainBytes, childBytes]);
				const storage = backing === "local-only" ? new FileSessionStorage() : tiered;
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
					if (backing === "tier") {
						expect(await store.has(reference(childBytes).slice("blob:sha256:".length))).toBe(false);
					}
					const writesOfOpen = [...seen.writes];
					const outputPath = temp.join("children.html");
					await exportSessionToHtml(sm, undefined, { outputPath });
					expect(seen.writes).toEqual(writesOfOpen);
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
					expect([...seen.reads].sort()).toEqual(backing === "tier" ? hashes : []);
				} finally {
					await sm.close();
				}
			});
		}
	}

	// If this regresses, an export holds the images of every child session in memory at once.
	test("the HTML payload prepares each entry of a transcript only once the earlier ones are written", async () => {
		const chunks: string[] = [];
		const chunksAtPrepare: number[] = [];
		const main = [{ id: "e1" }, { id: "e2" }];
		const child = [{ id: "c1" }, { id: "c2" }];
		const unrelated = { entries: [{ id: "untouched" }] };
		const body = "x".repeat(400);

		await writeBase64Json(
			{ entries: main, details: unrelated, subSessions: { Child: { entries: child } } },
			{ write: chunk => chunks.push(chunk) },
			96,
			{
				arrays: new Set([main, child]),
				async prepare(entry) {
					chunksAtPrepare.push(chunks.length);
					return { ...(entry as object), body };
				},
			},
		);

		expect(JSON.parse(Buffer.from(chunks.join(""), "base64").toString("utf8"))).toEqual({
			entries: main.map(entry => ({ ...entry, body })),
			details: unrelated,
			subSessions: { Child: { entries: child.map(entry => ({ ...entry, body })) } },
		});
		expect(chunksAtPrepare).toHaveLength(4);
		expect(chunksAtPrepare).toEqual([...new Set(chunksAtPrepare)].sort((a, b) => a - b));
		expect(main).toEqual([{ id: "e1" }, { id: "e2" }]);
	});

	// If this regresses, reading a session for an export writes to the database that other machines and `omp gc` read.
	test("an HTML export of a child session writes no blob and no reference to the session database", async () => {
		using temp = TempDir.createSync("@export-child-database-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.path());
		const stored = Buffer.from(PNG_DATA, "base64");
		const local = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
		const client = new SQL(`sqlite://${temp.join("sessions.db")}`);
		const storage = await SqlSessionStorage.create({ client });
		storage.blobTier.store(reference(stored).slice("blob:sha256:".length), stored, "image/png");
		await new BlobStore(getBlobsDir()).put(local, { extension: "svg" });
		const mainFile = temp.join("main.jsonl");
		await storage.writeText(mainFile, transcript("main", temp.path(), [imageEntry("note", image(PNG_DATA))]));
		await storage.writeText(
			temp.join("main", "Scout.jsonl"),
			transcript("scout", temp.path(), [
				imageEntry("stored", image(reference(stored))),
				imageEntry("local", image(reference(local), "image/svg+xml")),
			]),
		);
		const sm = await SessionManager.open(mainFile, undefined, storage, { suppressBreadcrumb: true });
		try {
			const names = (await client`SELECT name FROM sqlite_master WHERE type = 'table'`) as { name: string }[];
			const tables = names.map(table => table.name).filter(name => /_(blobs|refs)$/.test(name));
			const rows = async () => {
				const held: unknown[] = [];
				for (const table of tables) held.push(table, ...(await client`SELECT * FROM ${client(table)}`));
				return held;
			};
			const before = await rows();
			expect(tables).toHaveLength(2);
			expect(JSON.stringify(before)).toContain(reference(stored).slice("blob:sha256:".length));

			const outputPath = temp.join("child.html");
			await exportSessionToHtml(sm, undefined, { outputPath });
			await storage.drain();

			const child = (await readHtmlData(outputPath)).subSessions?.Scout?.entries ?? [];
			expect(exportedImage(child, "stored").data).toBe(PNG_DATA);
			expect(exportedImage(child, "local").data).toBe(local.toString("base64"));
			expect(await rows()).toEqual(before);
		} finally {
			await sm.close();
			await client.end();
		}
	});

	// If this regresses, a person's own share script uploads a secret that stood in a stored image address.
	test("an HTML export for a share script masks what a reference of a child session stands for", async () => {
		using temp = TempDir.createSync("@export-child-masked-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.path());
		const secret = "childargsecret-XYZ123";
		const bytes = Buffer.from(PNG_DATA, "base64");
		const url = Buffer.from(`data:image/png;base64,${PNG_DATA}#${secret}`, "utf8");
		const { storage } = tierFor([bytes, url]);
		const mainFile = temp.join("main.jsonl");
		await Bun.write(mainFile, transcript("main", temp.path(), [imageEntry("note", image(PNG_DATA))]));
		await Bun.write(
			temp.join("main", "Scout.jsonl"),
			transcript("scout", temp.path(), [
				imageEntry("picture", image(reference(bytes))),
				toolCallEntry("call", { image_url: reference(url) }),
			]),
		);
		const sm = await SessionManager.open(mainFile, undefined, storage, { suppressBreadcrumb: true });
		try {
			const outputPath = temp.join("masked.html");
			const obfuscator = new SecretObfuscator([
				{ type: "plain", content: secret },
				{ type: "regex", content: "blob:sha256:[a-f0-9]+" },
			]);
			await exportSessionToHtml(sm, undefined, { outputPath, mask: data => maskForShare(sm, data, obfuscator) });

			const data = await readHtmlData(outputPath);
			const child = data.subSessions?.Scout?.entries ?? [];
			expect(exportedImage(child, "picture").data).toBe(PNG_DATA);
			const shared = exportedArguments(child, "call").image_url;
			expect(shared).toStartWith(`data:image/png;base64,${PNG_DATA}#`);
			expect(JSON.stringify(data)).not.toContain(secret);
			expect(obfuscator.deobfuscate(String(shared))).toContain(secret);
		} finally {
			await sm.close();
		}
	});

	for (const redact of [false, true]) {
		test(`share uploads verified tier image bytes with redaction ${redact ? "enabled" : "disabled"}`, async () => {
			using temp = TempDir.createSync("@share-retained-image-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const secret = "retained-share-secret-ABCDE";
			const bytes = Buffer.from(PNG_DATA, "base64");
			const ref = reference(bytes);
			const file = temp.join("main.jsonl");
			const saved = transcript(
				"main",
				temp.path(),
				[imageEntry("shared-image", image(ref), `token ${secret}`)],
				secret,
			);
			await Bun.write(file, saved);
			const tiered = tierFor([bytes]);
			const sm = await openedWhileDown(file, tiered);
			try {
				expect(exportedImage(sm.getEntries(), "shared-image").data).toBe(ref);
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
				expect(textBlock.text).toStartWith("token ");
				expect(flat.includes(secret)).toBe(!redact);
				expect(exportedImage(data.entries, "shared-image").data).toBe(PNG_DATA);
				expect(result.truncated).toBe(false);
				expect(flat).not.toContain("blob:sha256:");
				expect(flat).not.toContain(getBlobsDir());
				expect(data.header?.providerPromptCacheKey).toBeUndefined();
				expect(data.header?.taskPromptCacheKey).toBeUndefined();
				expect(data.leafId).toBe("shared-image");
				expect(tiered.seen.writes).toEqual([]);
				expect(exportedImage(sm.getEntries(), "shared-image").data).toBe(ref);
				expect(await Bun.file(file).text()).toBe(saved);
			} finally {
				await sm.close();
			}
		});
	}

	// The argument is masked after its reference is resolved, with the placeholders chosen against the resolved text,
	// also under a rule that matches the reference itself.
	for (const control of ["one secret", "ref-regex", "global-collision"] as const) {
		test(`share redacts a secret resolved inside a tool-call argument image_url under ${control}`, async () => {
			using temp = TempDir.createSync("@share-retained-tool-arg-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const hidden = "tok_argument_secret";
			const titleSecret = "plain-title-secret-ABCDE";
			const url = Buffer.from(`data:image/png;base64,${PNG_DATA}#${hidden}`, "utf8");
			const ref = reference(url);
			const file = temp.join("main.jsonl");
			await Bun.write(
				file,
				transcript("main", temp.path(), [toolCallEntry("call", { image_url: ref })], titleSecret),
			);
			const sm = await openedWhileDown(file, tierFor([url]));
			try {
				expect(exportedArguments(sm.getEntries(), "call").image_url).toBe(ref);
				const obfuscator = new SecretObfuscator([
					{ type: "plain", content: titleSecret, friendlyName: "TOKARGUMENTSECRET" },
					control === "one secret"
						? { type: "plain", content: hidden }
						: { type: "regex", content: "tok_[a-z_]+" },
					...(control === "ref-regex" ? [{ type: "regex" as const, content: "blob:sha256:[a-f0-9]+" }] : []),
				]);
				const { data, result } = await uploadedSnapshot(sm, obfuscator);
				expect(exportedArguments(data.entries, "call").image_url).toStartWith(`data:image/png;base64,${PNG_DATA}#`);
				const flat = JSON.stringify(data);
				expect(flat).not.toContain(hidden);
				expect(flat).not.toContain(titleSecret);
				expect(flat).not.toContain("blob:sha256:");
				if (control !== "one secret") expect(flat).not.toContain("TOKARGUMENTSECRET_");
				expect(obfuscator.deobfuscate(flat)).toContain(hidden);
				expect(obfuscator.deobfuscate(flat)).toContain(titleSecret);
				expect(result.truncated).toBe(false);
				expect(exportedArguments(sm.getEntries(), "call").image_url).toBe(ref);
			} finally {
				await sm.close();
			}
		});
	}

	test("share fits resolved images to the existing upload budget", async () => {
		using temp = TempDir.createSync("@share-retained-budget-");
		using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
		setAgentDir(temp.path());
		const bytes = Buffer.alloc(1_200_000);
		for (let offset = 0; offset < bytes.length; offset += 65_536) {
			crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65_536, bytes.length)));
		}
		const ref = reference(bytes);
		const file = temp.join("main.jsonl");
		await Bun.write(
			file,
			transcript("main", temp.path(), [imageEntry("large-image", image(ref), "keep this caption")]),
		);
		const sm = await openedWhileDown(file, tierFor([bytes]));
		try {
			const { data, result } = await uploadedSnapshot(sm);
			expect(result.truncated).toBe(true);
			expect(JSON.stringify(data)).not.toContain("blob:sha256:");
			expect(JSON.stringify(data)).toContain("keep this caption");
			expect(() => exportedImage(data.entries, "large-image")).toThrow("Export lost image block");
			expect(exportedImage(sm.getEntries(), "large-image").data).toBe(ref);
		} finally {
			await sm.close();
		}
	});

	for (const source of ["inline", "tier"] as const) {
		test(`${source} HTML and share exports retain the existing inline image contract`, async () => {
			using temp = TempDir.createSync("@export-image-control-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const bytes = Buffer.from(PNG_DATA, "base64");
			const storage = source === "tier" ? tierFor([bytes]).storage : new FileSessionStorage();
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
