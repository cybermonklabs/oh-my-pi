/**
 * Contract: with session store masking on, the blob reference (`blob:sha256:` and the 64-hex
 * content hash of stored bytes) of an image in free content, such as a tool result's `details`, is
 * stored as written where persistence writes one and a load resolves it (a `content` image block,
 * an `images` image), also under a `secrets.yml` rule that matches a run of hex. So is a sound's
 * reference: an `audio` block's `data`, and the `audio_url` of an OpenAI `input_audio` part or of a
 * `video_read` result in a provider replay carrier, which stays in the stored copy whole. A full
 * write of a session whose older entries are cold (their values read back from disk, image and
 * audio data as blob references) stores the bytes the whole session stores, and a reload gives the
 * image and the sounds back. A blob reference anywhere else in free content, image or audio data
 * out of its position that only starts like one, and every other string are masked. Of a media's
 * address only a blob reference and a data URL's payload stay, and of its type the part before the
 * first `;`. Each session case runs against file storage and SQLite SQL storage, the one on
 * addresses and types also on PostgreSQL and MySQL where `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { maskSessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entry-mask";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getBlobsDir, isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const ENV_VALUE = "zq9-synthetic-service-4821";
const ENV_MARKER = "[REDACTED:env:SERVICE_API_KEY]";
/** A `secrets.yml` regex that matches the hash of every blob reference. */
const HEX_RUN = "[0-9a-f]{32,}";
const HEX_MARKER = "[REDACTED:secrets.yml:global#1]";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** An image larger than a persisted line keeps inline: a session file holds it as a blob reference. */
const IMAGE = Buffer.alloc(3000, 7);
/** A sound of a user message, larger than a persisted line keeps inline. */
const SOUND = Buffer.alloc(3000, 11);
/** A sound as OpenAI's `input_audio` part holds it: its blob is the whole data URL. */
const SOUND_URL = `data:audio/wav;base64,${Buffer.alloc(3000, 12).toString("base64")}`;
/** Each case writes in full and reads back a session of 10 entries, cold and whole. */
const CASE_TIMEOUT_MS = 60_000;

type StoredRecord = Record<string, unknown>;

const said = (value: string): string => `before ${value} after`;

/** Longer than any value a cold entry keeps in memory. */
function text(label: string): string {
	return `${label} ${"body ".repeat(900)}`;
}

/** A mask holding SERVICE_API_KEY's value and {@link HEX_RUN}, listed in `agentDir`'s secrets.yml. */
async function hexRunMask(agentDir: string, cwd: string): Promise<storeMask.SessionStoreMask> {
	await Bun.write(path.join(agentDir, "secrets.yml"), JSON.stringify([{ type: "regex", content: HEX_RUN }]));
	return new storeMask.SessionStoreMasker({ env: () => ({ SERVICE_API_KEY: ENV_VALUE }), agentDir }).snapshot(cwd);
}

/** A screenshot tool's result, whose `details` (free content) holds `details`. */
function toolResult(details: StoredRecord): StoredRecord {
	return {
		role: "toolResult",
		toolCallId: "call-shot",
		toolName: "screenshot",
		content: [{ type: "text", text: text("t1") }],
		details,
		isError: false,
		timestamp: 3,
	};
}

function reply(label: string, content: unknown[] = [{ type: "text", text: text(label) }]): StoredRecord {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(block => isRecord(block) && block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 2,
	};
}

/** The blob references a seeded session names. */
interface SeededRefs {
	image: string;
	sound: string;
	soundUrl: string;
}

/** An OpenAI remote compaction whose replayed history holds one `input_audio` part. */
function soundReplay(audioUrl: string): StoredRecord {
	return {
		openaiRemoteCompaction: {
			provider: "openai",
			replacementHistory: [
				{ type: "message", role: "user", content: [{ type: "input_audio", audio_url: audioUrl }] },
			],
		},
	};
}

/**
 * `u1` with an `audio` block, a reply `a1` that calls a tool, its result `t1` ({@link toolResult})
 * whose `details` hold an image and a held value beside it, a compaction `c0` that replays a sound
 * ({@link soundReplay}), `u2 a2`, a compaction `c1` that keeps from `u2` (the cut), then `u3 a3`:
 * every entry before `u2` lies before the cut, so it goes cold.
 */
function sessionText(id: string, cwd: string, refs: SeededRefs): string {
	const lines: object[] = [{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd }];
	let parentId: string | null = null;
	const add = (type: string, entryId: string, fields: object): void => {
		lines.push({ type, id: entryId, parentId, timestamp: TIMESTAMP, ...fields });
		parentId = entryId;
	};
	const user = (entryId: string, attached: object[] = []) =>
		add("message", entryId, {
			message: { role: "user", content: [{ type: "text", text: text(entryId) }, ...attached], timestamp: 1 },
		});

	user("u1", [{ type: "audio", data: refs.sound, mimeType: "audio/wav" }]);
	add("message", "a1", {
		message: reply("a1", [{ type: "toolCall", id: "call-shot", name: "screenshot", arguments: {} }]),
	});
	add("message", "t1", {
		message: toolResult({
			images: [{ type: "image", data: refs.image, mimeType: "image/png" }],
			note: said(ENV_VALUE),
		}),
	});
	add("compaction", "c0", {
		summary: text("c0"),
		firstKeptEntryId: "u1",
		tokensBefore: 1000,
		preserveData: soundReplay(refs.soundUrl),
	});
	user("u2");
	add("message", "a2", { message: reply("a2") });
	add("compaction", "c1", { summary: text("c1"), firstKeptEntryId: "u2", tokensBefore: 1000 });
	user("u3");
	add("message", "a3", { message: reply("a3") });
	const slot = serializeTitleSlot({ title: "Take a screenshot", source: "user", updatedAt: TIMESTAMP });
	return slot + lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

/** The `details` of the message of `entry`, as plain data. */
function detailsOf(entry: unknown): unknown {
	const message = isRecord(entry) ? entry.message : undefined;
	return isRecord(message) ? message.details : undefined;
}

/** The record of `entries` whose id is `id`. */
function recordOf(entries: unknown[], id: string): StoredRecord | undefined {
	return entries.find((entry): entry is StoredRecord => isRecord(entry) && entry.id === id);
}

/** The second content block of the user message `u1` and the replay state of the compaction `c0`. */
function soundsOf(entries: unknown[]): unknown {
	const message = recordOf(entries, "u1")?.message;
	return {
		block: isRecord(message) && Array.isArray(message.content) ? message.content[1] : undefined,
		preserveData: recordOf(entries, "c0")?.preserveData,
	};
}

function entryOf(manager: SessionManager, id: string): SessionEntry {
	const entry = manager.getEntry(id);
	if (!entry) throw new Error(`No entry ${id}`);
	return entry;
}

describe("session store masking of an image's blob reference in free content", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("@omp-store-mask-blob-ref-unit-");
	});

	afterEach(async () => {
		await tmp.remove();
	});

	it("keeps an image's blob reference a hex rule matches, and masks every other blob reference and value", async () => {
		// If this regresses, a full write with a hex rule in secrets.yml stores an image's blob
		// reference with its hash replaced by a marker, and the image is broken after a resume; or
		// a value that only looks like a reference reaches the store unmasked.
		await fs.mkdir(tmp.join("agent"), { recursive: true });
		const mask = await hexRunMask(tmp.join("agent"), tmp.path());
		const ref = `blob:sha256:${"ab".repeat(32)}`;
		const image = (data: string): StoredRecord => ({ type: "image", data, mimeType: "image/png" });
		const entry = {
			type: "message",
			id: "t1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: toolResult({
				// The first image's data is a blob reference; the others only start as one does.
				images: [image(ref), image(`blob:sha256:${"ef".repeat(20)}`), image(`blob:sha256:${ENV_VALUE}`)],
				content: [image(ref), image(`iVBORw0KGgo${ENV_VALUE}`)],
				// Out of an image position, where a load resolves no blob reference.
				ref,
				image: image(ref),
				digest: "cd".repeat(20),
			}),
		};

		expect(detailsOf(maskSessionEntry(entry, mask))).toEqual({
			images: [image(ref), image(`blob:sha256:${HEX_MARKER}`), image(`blob:sha256:${ENV_MARKER}`)],
			content: [image(ref), image(`iVBORw0KGgo${ENV_MARKER}`)],
			ref: `blob:sha256:${HEX_MARKER}`,
			image: image(`blob:sha256:${HEX_MARKER}`),
			digest: HEX_MARKER,
		});
	});

	it("keeps a sound's blob reference a hex rule matches at each place a message or a replay carrier holds one", async () => {
		// If this regresses, a full write with a hex rule in secrets.yml replaces the hash of an
		// attached sound, and drops a turn's or a compaction's OpenAI history that replays one.
		await fs.mkdir(tmp.join("agent"), { recursive: true });
		const mask = await hexRunMask(tmp.join("agent"), tmp.path());
		const ref = `blob:sha256:${"ab".repeat(32)}`;
		const audio = (sourcePath: string): StoredRecord => ({
			type: "audio",
			data: ref,
			mimeType: "audio/pcm",
			format: { type: "audio/pcm", sampleRate: 16_000 },
			sourcePath,
		});
		const videoRead = {
			frames: [{ timestamp_seconds: 0, image_url: ref }],
			audio: { start_seconds: 0, audio_url: ref },
		};
		const providerPayload = {
			type: "openaiResponsesHistory",
			provider: "openai",
			items: [
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_audio", audio_url: ref, format: { type: "audio/pcm", sample_rate: 16_000 } },
						{ type: "input_audio", file_id: "cd".repeat(20) },
					],
				},
				{ type: "video_read_call_output", call_id: "call-video", output: videoRead },
			],
		};
		const messages = (path: string, free: string): StoredRecord[] => [
			{ role: "user", content: [audio(path)], providerPayload, timestamp: 1 },
			{ role: "fileMention", files: [{ path, content: "", audio: audio(path) }], timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: "call-video",
				toolName: "video_read",
				content: [],
				providerMetadata: { type: "video_read", execution: "client", output: videoRead },
				// Out of an audio position, where a load resolves no blob reference.
				details: { ref: free, sound: { ...audio(path), data: free } },
				isError: false,
				timestamp: 1,
			},
		];
		const entries = (path: string, free: string) =>
			messages(path, free).map(message => ({
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: TIMESTAMP,
				message,
			}));

		for (const form of ["live", "record"] as const) {
			expect(entries(`/tmp/${ENV_VALUE}.pcm`, ref).map(entry => maskSessionEntry(entry, mask, form))).toEqual(
				entries(`/tmp/${ENV_MARKER}.pcm`, `blob:sha256:${HEX_MARKER}`),
			);
		}
	});

	it("keeps the base64 of a media a rule matches, and masks what follows it", async () => {
		// If this regresses, a token behind a media's bytes (`#token=...`) reaches the store in plain text, or a rule
		// that matches base64 breaks the media.
		const base64 = Buffer.alloc(3001, 7).toString("base64");
		const mask = new storeMask.SessionStoreMasker({
			env: () => ({ SERVICE_API_KEY: ENV_VALUE, OTHER_API_KEY: base64.slice(0, 40), DOOR_PASSWORD: "p4ss-word!42" }),
			agentDir: tmp.join("agent"),
		}).snapshot(tmp.path());
		expect(mask.maskText(base64)).not.toBe(base64);
		const entry = (message: StoredRecord) => ({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: { timestamp: 1, ...message },
		});
		const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
		const video = (data: string) => ({ type: "video", videoId: "v1", mimeType: "video/mp4", preview: image(data) });
		const media = (data: string) => [
			entry({
				role: "user",
				content: [image(data), { type: "audio", data, mimeType: "audio/wav" }, video(data)],
			}),
			entry({
				role: "fileMention",
				files: [{ path: "/a.mp4", content: "", image: image(data), video: video(data) }],
			}),
			entry({
				role: "toolResult",
				toolCallId: "call-video",
				toolName: "video_read",
				content: [],
				providerMetadata: {
					type: "video_read",
					execution: "client",
					output: {
						frames: [
							{ timestamp_seconds: 0, image_url: `data:image/png;base64,${data}` },
							{ timestamp_seconds: 1, image_url: `DATA:image/png;BASE64,${data}` },
						],
						audio: { start_seconds: 0, audio_url: `data:audio/wav;base64,${data}` },
					},
				},
				isError: false,
			}),
		];
		const carriers = (data: string) =>
			[
				{ type: "openaiResponsesHistory", items: [{ type: "image_generation_call", id: "ig_1", result: data }] },
				{
					type: "geminiNativeContent",
					content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data } }] },
				},
			].map(providerPayload => entry({ role: "assistant", content: [], providerPayload }));

		for (const form of ["live", "record"] as const) {
			const stored = (entries: StoredRecord[]) => entries.map(each => maskSessionEntry(each, mask, form));
			expect(stored(media(`${base64}#token=${ENV_VALUE}`))).toEqual(media(`${base64}#token=${ENV_MARKER}`));
			expect(stored(carriers(`${base64}#token=${ENV_VALUE}`))).toEqual(
				carriers(base64).map(() => entry({ role: "assistant", content: [] })),
			);
			// A value whose first characters are base64 too, right behind bytes that end without padding.
			const unpadded = base64.slice(0, 4000);
			expect(stored(media(`${unpadded} p4ss-word!42`))).toEqual(media(`${unpadded} [REDACTED:env:DOOR_PASSWORD]`));
			const whole = [...media(base64), ...carriers(base64)];
			expect(stored(whole)).toEqual(whole);
		}
	});

	it("keeps base64 with line breaks, spaces or URL-safe characters byte for byte, in the store and in a share", async () => {
		// If this regresses, a picture or a sound that an MCP server or an imported session wrote this way no longer
		// opens once a rule matches in its bytes.
		const base64 = Buffer.alloc(600, 7).toString("base64");
		const urlSafe = Buffer.alloc(600, 0xfb).toString("base64url");
		const payloads = [base64.replace(/.{76}/g, "$&\r\n"), base64.replace(/.{76}/g, "$& "), urlSafe];
		const held = [base64.slice(80, 120), urlSafe.slice(80, 120)];
		const mask = new storeMask.SessionStoreMasker({
			env: () => ({ SERVICE_API_KEY: held[0]!, OTHER_API_KEY: held[1]! }),
			agentDir: tmp.join("agent"),
		}).snapshot(tmp.path());
		for (const payload of payloads) expect(mask.maskText(payload)).not.toBe(payload);

		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, tmp.join("agent"));
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(tmp.path(), tmp.join("sessions"), storage, { suppressBreadcrumb: true });
		cleanup.defer(() => manager.close());
		spyOn(manager, "storeMask").mockReturnValue(mask);
		manager.appendMessage({
			role: "user",
			content: payloads.map(data => ({ type: "image" as const, data, mimeType: "image/png" })),
			timestamp: 1,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-video",
			toolName: "video_read",
			content: [],
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: {
					frames: payloads.map((payload, second) => ({
						timestamp_seconds: second,
						image_url: `data:image/png;base64,${payload}`,
					})),
				},
			},
			isError: false,
			timestamp: 2,
		});
		const live = structuredClone(manager.getEntries());
		const obfuscator = new SecretObfuscator(held.map(content => ({ type: "plain", content })));
		expect(buildShareSnapshot(manager, { obfuscator }).entries).toEqual(live);

		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile() ?? "";
		const reopened = await SessionManager.open(file, tmp.join("sessions"), storage, { suppressBreadcrumb: true });
		cleanup.defer(() => reopened.close());
		expect(reopened.getEntries()).toEqual(live);
	});
});

interface Store {
	storage: SessionStorage;
	/** What the backing store holds at `file`, read through a new storage over it. */
	read(file: string): Promise<string>;
	close(): Promise<void>;
}

const backends: { name: string; open(): Promise<Store> }[] = [
	{
		name: "FileSessionStorage",
		async open() {
			return {
				storage: new FileSessionStorage(),
				read: file => new FileSessionStorage().readText(file),
				close: async () => {},
			};
		},
	},
	{
		name: "SqlSessionStorage (sqlite::memory:)",
		async open() {
			const client = new SQL("sqlite::memory:");
			const storage = await SqlSessionStorage.create({ client });
			const opened: SqlSessionStorage[] = [storage];
			return {
				storage,
				async read(file) {
					const next = await SqlSessionStorage.create({ client });
					opened.push(next);
					return next.readText(file);
				},
				async close() {
					for (const each of opened) await each.drain().catch(() => {});
					await client.end();
				},
			};
		},
	},
];

for (const backend of backends) {
	describe(`session store masking of a cold entry's image and sounds, under ${backend.name}`, () => {
		let tmp: TempDir;
		let store: Store;
		/** {@link IMAGE}, {@link SOUND} and {@link SOUND_URL} in the blob store a session reads them from. */
		let refs: SeededRefs;
		let file: string;
		let seeded: string;

		beforeEach(async () => {
			tmp = TempDir.createSync("@omp-store-mask-blob-ref-");
			const agentDir = tmp.join("agent");
			const cwd = tmp.join("project");
			await fs.mkdir(agentDir, { recursive: true });
			await fs.mkdir(cwd, { recursive: true });
			const mask = await hexRunMask(agentDir, cwd);
			spyOn(SessionManager.prototype, "storeMask").mockReturnValue(mask);
			store = await backend.open();
			const blobs = new BlobStore(getBlobsDir());
			refs = {
				image: blobs.putSync(IMAGE, { extension: "png" }).ref,
				sound: blobs.putSync(SOUND, { extension: "wav" }).ref,
				soundUrl: blobs.putSync(Buffer.from(SOUND_URL)).ref,
			};
			const id = crypto.randomUUID();
			file = tmp.join("sessions", `2026-01-01T00-00-00-000Z_${id}.jsonl`);
			seeded = sessionText(id, cwd, refs);
		});

		afterEach(async () => {
			await store.close();
			vi.restoreAllMocks();
			await tmp.remove();
		});

		/** The session as seeded, resumed cold or whole, with its masked full write stored. */
		async function storedAfterFullWrite(coldStore: boolean): Promise<{ cold: boolean[]; stored: string }> {
			await store.storage.writeText(file, seeded);
			await store.storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), store.storage, {
				suppressBreadcrumb: true,
				coldStore,
			});
			let cold: boolean[];
			try {
				cold = ["u1", "t1", "c0"].map(id => isColdEntry(entryOf(manager, id)));
				await manager.rewriteEntries();
			} finally {
				await manager.close();
			}
			await store.storage.drain();
			return { cold, stored: await store.read(file) };
		}

		/** The entries `u1`, `t1` and `c0` of the session the store holds, reopened as a resume opens it. */
		async function reloadedEntries(): Promise<unknown[]> {
			const manager = await SessionManager.open(file, path.dirname(file), store.storage, {
				suppressBreadcrumb: true,
			});
			try {
				// As a client receives it: a cold entry's fields read back from its record.
				return JSON.parse(JSON.stringify(["u1", "t1", "c0"].map(id => entryOf(manager, id))));
			} finally {
				await manager.close();
			}
		}

		it(
			"stores the blob references of cold entries' image and sounds as the whole session does, and a reload resolves them",
			async () => {
				// If this regresses, a move, fork or rewrite of a long session with masking on and a hex
				// rule in secrets.yml breaks the images and sounds of its older entries after a resume,
				// drops an OpenAI history that replays a sound, and `omp gc --blobs` can delete the blobs
				// they named.
				const cold = await storedAfterFullWrite(true);
				const reloaded = await reloadedEntries();
				const whole = await storedAfterFullWrite(false);
				const stored = Bun.JSONL.parse(cold.stored);

				expect({
					cold: cold.cold,
					stored: detailsOf(recordOf(stored, "t1")),
					storedSounds: soundsOf(stored),
					reloaded: detailsOf(reloaded[1]),
					reloadedSounds: soundsOf(reloaded),
					asWhole: cold.stored === whole.stored,
				}).toEqual({
					cold: [true, true, true],
					stored: { images: [{ type: "image", data: refs.image, mimeType: "image/png" }], note: said(ENV_MARKER) },
					storedSounds: {
						block: { type: "audio", data: refs.sound, mimeType: "audio/wav" },
						preserveData: soundReplay(refs.soundUrl),
					},
					reloaded: {
						images: [{ type: "image", data: IMAGE.toString("base64"), mimeType: "image/png" }],
						note: said(ENV_MARKER),
					},
					reloadedSounds: {
						block: { type: "audio", data: SOUND.toString("base64"), mimeType: "audio/wav" },
						preserveData: soundReplay(SOUND_URL),
					},
					asWhole: true,
				});
				expect(whole.cold).toEqual([false, false, false]);
			},
			CASE_TIMEOUT_MS,
		);
	});
}

for (const { adapter, url } of [{ adapter: "files" as const, url: "files" }, ...LEASE_BACKENDS]) {
	// If this regresses, a token in a media's https address, or a held value in a file name that a data URL or a media
	// type carries, reaches the transcript, a blob or the blob table's `mime_type` in plain text.
	it.skipIf(!url)(
		`masks a held value in a media's address and type, and keeps the media (${adapter})`,
		async () => {
			using tmp = TempDir.createSync("@omp-store-mask-media-");
			await using cleanup = new AsyncDisposableStack();
			const agentDir = tmp.join("agent");
			useAgentDir(cleanup, agentDir);
			await Bun.write(path.join(agentDir, "secrets.yml"), JSON.stringify([{ type: "plain", content: ENV_VALUE }]));
			const db = adapter === "files" ? undefined : cleanup.use(await openLeaseDb(adapter, url ?? ""));
			const storage = db ? await db.open() : new FileSessionStorage();
			const manager = SessionManager.create(tmp.path(), tmp.join("sessions"), storage, { suppressBreadcrumb: true });
			cleanup.defer(() => manager.close());
			manager.setStoreMasking({ enabled: () => true, agentDir });

			const named = (value: string) => `audio/wav;name=${value}.wav`;
			const audio = (fill: number) => ({
				type: "audio" as const,
				data: Buffer.alloc(3000, fill).toString("base64"),
				mimeType: named(ENV_VALUE),
			});
			const payload = Buffer.alloc(3000, 23).toString("base64");
			manager.appendMessage({ role: "user", content: [audio(21)], timestamp: 1 });
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "call-video",
				toolName: "video_read",
				content: [],
				providerMetadata: {
					type: "video_read",
					execution: "client",
					output: {
						frames: [
							{ timestamp_seconds: 0, image_url: `https://media.example/frame.png?token=${ENV_VALUE}` },
							{ timestamp_seconds: 1, image_url: "https://media.example/public.png" },
						],
						audio: { start_seconds: 0, audio_url: `data:${named(ENV_VALUE)};base64,${payload}` },
					},
				},
				details: { audio: audio(22) },
				isError: false,
				timestamp: 2,
			});
			await manager.ensureOnDisk();
			await manager.flush();

			const file = manager.getSessionFile() ?? "";
			const body = db ? ((await db.row(file))?.content ?? "") : await Bun.file(file).text();
			const [user, result] = Bun.JSONL.parse(body)
				.filter(isRecord)
				.flatMap(record => (isRecord(record.message) ? [record.message] : []));
			const rows = db ? await db.sql(`SELECT mime_type, content FROM ${db.table}_blobs`) : [];
			const blobs = await Promise.all(
				(await fs.readdir(getBlobsDir())).map(name => fs.readFile(path.join(getBlobsDir(), name), "utf8")),
			);
			const blobRef = expect.stringMatching(/^blob:sha256:[0-9a-f]{64}$/);
			const marked = named(HEX_MARKER);
			expect({
				user: user?.content,
				metadata: result?.providerMetadata,
				details: result?.details,
				heldInBlobs: [...blobs, ...rows.map(row => Buffer.from(row.content as Uint8Array).toString())].some(blob =>
					blob.includes(ENV_VALUE),
				),
				dataUrlBlob: blobs.includes(`data:${marked};base64,${payload}`),
				mimeTypes: rows.map(row => row.mime_type),
			}).toEqual({
				user: [{ type: "audio", data: blobRef, mimeType: marked }],
				metadata: {
					type: "video_read",
					execution: "client",
					output: {
						frames: [
							{ timestamp_seconds: 0, image_url: `https://media.example/frame.png?token=${HEX_MARKER}` },
							{ timestamp_seconds: 1, image_url: "https://media.example/public.png" },
						],
						audio: { start_seconds: 0, audio_url: blobRef },
					},
				},
				details: { audio: { type: "audio", data: blobRef, mimeType: marked } },
				heldInBlobs: false,
				dataUrlBlob: true,
				mimeTypes: db ? ["audio/wav", "audio/wav", "audio/wav"] : [],
			});
		},
		CASE_TIMEOUT_MS,
	);
}
