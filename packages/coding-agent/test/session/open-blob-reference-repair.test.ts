/**
 * A session's open writes the reference rows of every blob the table holds that its transcript's bytes name, read as
 * `omp gc --backfill-refs` reads them (`TranscriptBlobRefs`, with the title the store keeps beside the bytes laid over
 * their head): the blob an image names, which the load restores, and the ones a header title, an upper-case reference
 * in text and an escape's last digit name, which no load restores. A resume read from its newest compaction on writes
 * those its reads name, and the history's read the rest. The open reads no record by recursion, so an entry nested
 * deeper than the stack still opens. The fuzz compares the open and the backfill on every SQL backend the run names.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { blobRefHashes } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as storageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	overlayTitleSlotContent,
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	serializeTitleSlot,
} from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import {
	deterministic,
	FIXED_NOW,
	type GeneratedSession,
	generateSession,
	MiB,
	pathSince,
} from "./resume-tail-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

let root: TempDir;
let priorAgentDir: string;
let settingsState: SettingsTestState;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await TempDir.create("@open-ref-repair-");
	priorAgentDir = getAgentDir();
	setAgentDir(root.path());
	await fs.mkdir(getBlobsDir(), { recursive: true });
});

afterEach(async () => {
	setAgentDir(priorAgentDir);
	restoreSettingsTestState(settingsState);
	AgentStorage.close();
	await root.remove();
});

const HEX = "0123456789abcdef";
const TIMESTAMP = new Date(0).toISOString();
/** The time of the title columns a case sets. */
const TITLED_AT = "2026-12-01T00:00:00.000Z";

/** A blob row of `bytes`, made three days ago; returns its hash. */
async function tableBlob(db: LeaseDb, bytes: Buffer): Promise<string> {
	const hash = Bun.CryptoHasher.hash("sha256", bytes, "hex");
	await db.sql(
		`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
		[hash, bytes, bytes.byteLength, "image/png", Date.now() - 3 * 86_400_000],
	);
	return hash;
}

/** A session row as an older build left it: `content` whole in the row, no reference, and the title columns of `title`. */
async function olderRow(db: LeaseDb, file: string, content: string, title?: SessionTitleUpdate): Promise<void> {
	const row = [file, content, Date.now(), Buffer.byteLength(content)];
	if (!title) {
		await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, row);
		return;
	}
	await db.sql(
		`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len, title, title_source, title_updated_at) ` +
			"VALUES (@1, @2, @3, @4, @5, @6, @7)",
		[...row, title.title ?? null, title.source ?? null, title.updatedAt],
	);
}

/** The blobs the references table names for `file`, sorted. */
async function referencesOf(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]))
		.map(row => String(row.sha256))
		.sort();
}

/** Remove the references of `file`, so what a later read writes is its own. */
async function forgetReferences(db: LeaseDb, file: string): Promise<void> {
	await db.sql(`DELETE FROM ${db.table}_refs WHERE path = @1`, [file]);
}

/** `omp gc --backfill-refs --apply` over `store`: the references of every stored transcript, by its bytes. */
async function backfill(store: SqlSessionStorage): Promise<void> {
	const resolveSpy = spyOn(storageConfig, "resolveSessionStorage").mockResolvedValue(store);
	try {
		const result = await runGcCommand({ flags: { agentDir: root.path(), backfillRefs: true, apply: true } });
		expect(result.backfillRefs).toMatchObject({ errors: [], marked: true });
	} finally {
		resolveSpy.mockRestore();
	}
}

const PAYLOADS = {
	image: Buffer.from("image the load restores"),
	title: Buffer.from("blob a header title names"),
	upper: Buffer.from("blob an upper-case reference names"),
};
type Payload = keyof typeof PAYLOADS;

interface ImageSession {
	file: string;
	sessionDir: string;
	content: string;
	hashes: Record<Payload, string>;
	/** Every blob of {@link PAYLOADS}, which the session names, sorted. */
	shared: string[];
}

/**
 * The blobs of {@link PAYLOADS} in the table, and a session an older build left that names them: its header's title
 * names `title`, and its one entry restores `image` and names `upper` in text, in upper case. `spell` rewrites the
 * entry's line as stored.
 */
async function imageSession(
	db: LeaseDb,
	spell: (line: string, hashes: Record<Payload, string>) => string = line => line,
): Promise<ImageSession> {
	const hashes = {
		image: await tableBlob(db, PAYLOADS.image),
		title: await tableBlob(db, PAYLOADS.title),
		upper: await tableBlob(db, PAYLOADS.upper),
	};
	const id = "cbd06138-04c5-7310-be94-8b516f4536e2";
	const sessionDir = db.dir.join("sessions");
	const file = path.join(sessionDir, `${TIMESTAMP.replaceAll(":", "-")}_${id}.jsonl`);
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp: TIMESTAMP,
		cwd: root.path(),
		title: `blob:sha256:${hashes.title}`,
	};
	const entry = {
		type: "message",
		id: "image",
		parentId: null,
		timestamp: TIMESTAMP,
		message: {
			role: "user",
			timestamp: 0,
			content: [
				{ type: "image", data: `blob:sha256:${hashes.image}`, mimeType: "image/png" },
				{ type: "text", text: `see BLOB:SHA256:${hashes.upper.toUpperCase()}` },
			],
		},
	};
	const content = `${JSON.stringify(header)}\n${spell(JSON.stringify(entry), hashes)}\n`;
	await olderRow(db, file, content);
	expect(await referencesOf(db, file)).toEqual([]);
	return { file, sessionDir, content, hashes, shared: Object.values(hashes).sort() };
}

/** Open and close `session` as a resume does: its image entry restores the image's blob. */
async function openImage(store: SqlSessionStorage, session: ImageSession): Promise<void> {
	const opened = await SessionManager.open(session.file, session.sessionDir, store, { suppressBreadcrumb: true });
	try {
		expect(opened.getSessionFile()).toBe(session.file);
		expect(opened.getEntry("image")).toMatchObject({
			message: { content: [{ data: PAYLOADS.image.toString("base64") }, { type: "text" }] },
		});
	} finally {
		await opened.close();
	}
}

test("opening a session an older build wrote writes the references the shared rule finds, as the backfill does", async () => {
	await using db = await openLeaseDb("sqlite", "");
	const store = await db.open();
	const session = await imageSession(db);

	await openImage(store, session);

	expect(await referencesOf(db, session.file)).toEqual(session.shared);
	// The backfill reads the same rule, so it finds nothing more to write.
	const resolveSpy = spyOn(storageConfig, "resolveSessionStorage").mockResolvedValue(store);
	try {
		const result = await runGcCommand({
			flags: { agentDir: root.path(), blobs: true, backfillRefs: true, apply: true },
		});
		expect(result.blobs).toMatchObject({ errors: [], backfill: { sessions: 1, marked: true } });
		expect(await referencesOf(db, session.file)).toEqual(session.shared);
	} finally {
		resolveSpy.mockRestore();
	}
});

test("opening a session writes the reference that starts at the last digit of a \\u escape, as the backfill does", async () => {
	await using db = await openLeaseDb("sqlite", "");
	const store = await db.open();
	// `\u002b` is "+", so the text reads "+lob:…"; its stored bytes hold "blob:sha256:…" from the escape's last digit.
	const session = await imageSession(db, (line, hashes) =>
		line.replace(`see BLOB:SHA256:${hashes.upper.toUpperCase()}`, `see \\u002blob:sha256:${hashes.upper}`),
	);
	expect(blobRefHashes(session.content)).toEqual(new Set(session.shared));

	await openImage(store, session);
	const opened = await referencesOf(db, session.file);
	await forgetReferences(db, session.file);
	await backfill(store);

	expect({ open: opened, backfill: await referencesOf(db, session.file) }).toEqual({
		open: session.shared,
		backfill: session.shared,
	});
});

test.each([24_000, 48_000, 96_000])(
	"opening a session whose entry nests %i arrays restores its image and writes its references",
	async depth => {
		await using db = await openLeaseDb("sqlite", "");
		const store = await db.open();
		const nested = `${"[0,".repeat(depth)}0${"]".repeat(depth)}`;
		const session = await imageSession(db, line => line.replace(/}$/, `,"ignoredExtra":${nested}}`));

		await openImage(store, session);

		expect(await referencesOf(db, session.file)).toEqual(session.shared);
	},
);

for (const { adapter, url } of LEASE_BACKENDS) {
	test.skipIf(!url)(
		`a resume read from its newest compaction on writes the references its reads name, the history's read the rest, on ${adapter}`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const store = await db.open();
			const hashes = {
				title: await tableBlob(db, Buffer.from("blob the title columns name")),
				early: await tableBlob(db, Buffer.from("blob a message before the cut names")),
				appended: await tableBlob(db, Buffer.from("blob the entry after the leaf names")),
			};
			const undo = deterministic();
			let generated: GeneratedSession;
			try {
				generated = await generateSession(root.join("generated"), 2 * MiB, { lastBefore: 32 * 1024 });
			} finally {
				undo();
			}
			const written = await Bun.file(generated.file).text();
			// The title columns lay their slot over the first bytes, which a session the store writes keeps for it.
			const text = parseTitleSlotFromContent(written)
				? written
				: `${serializeTitleSlot({ updatedAt: TITLED_AT })}${written}`;
			const lines = text.split("\n");
			// A request far past the head's first 4 KiB and before the cut: its filler, as long as the reference.
			const early = `blob:sha256:${hashes.early}`;
			const request = lines.findIndex(line => line.includes("w4 ".repeat(30)));
			expect(request).toBeGreaterThan(0);
			const at = lines[request]!.indexOf("w4 ".repeat(30));
			lines[request] = `${lines[request]!.slice(0, at)}${early}${lines[request]!.slice(at + early.length)}`;
			const last: unknown = JSON.parse(lines.findLast(line => line.length > 0)!);
			const leaf = last && typeof last === "object" && "id" in last && typeof last.id === "string" ? last.id : "";
			expect(leaf).not.toBe("");
			lines[lines.length - 1] =
				`{"type":"custom","customType":"fuzz","data":"see \\u002blob:sha256:${hashes.appended}",` +
				`"id":"tail-ref","parentId":"${leaf}","timestamp":"${new Date(FIXED_NOW).toISOString()}"}`;
			const content = `${lines.join("\n")}\n`;
			const sessionDir = db.dir.join("sessions");
			const file = path.join(sessionDir, path.basename(generated.file));
			await olderRow(db, file, content, {
				title: `blob:sha256:${hashes.title}`,
				source: "user",
				updatedAt: TITLED_AT,
			});
			const before = { ...SessionManager.transcriptLoads };

			const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
			try {
				expect({
					path: pathSince(before),
					history: manager.isHistoryLoaded(),
					appended: manager.getEntry("tail-ref")?.id,
				}).toEqual({ path: "partial", history: false, appended: "tail-ref" });
				// The head's lines, with the title over them, and the lines from the cut on.
				expect(await referencesOf(db, file)).toEqual([hashes.title, hashes.appended].sort());

				await manager.loadHistory();

				expect(manager.isHistoryLoaded()).toBe(true);
				expect(await referencesOf(db, file)).toEqual(Object.values(hashes).sort());
			} finally {
				await manager.close();
			}
			await forgetReferences(db, file);
			await backfill(store);
			expect(await referencesOf(db, file)).toEqual(Object.values(hashes).sort());
		},
		120_000,
	);
}

/** The spellings the fuzz below writes in a line's string as stored, each a hard case of the shared rule. */
const SPELLINGS = [
	"raw",
	"any case",
	"escaped prefix",
	"escaped digit",
	"chained",
	"escape's last digit",
	"escaped backslash, u0062",
	"backslash",
	"backspace",
	"backspace escape",
	"non-ascii",
	"short escape",
	"hex run",
	"partial",
	"blob the table lacks",
] as const;
type Spelling = (typeof SPELLINGS)[number];

/** A deterministic generator of numbers in [0, 1) (mulberry32). */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Writes each spelling as JSON string text, with hashes of `pool`; a chained pair starts with one of `heads`. */
function spellingWriter(random: () => number, pool: string[], heads: string[]): (spelling: Spelling) => string {
	const int = (n: number): number => Math.floor(random() * n);
	const hex = (length: number): string => Array.from({ length }, () => HEX[int(16)]).join("");
	const escape = (char: string): string => {
		const code = char.charCodeAt(0).toString(16).padStart(4, "0");
		return `\\u${random() < 0.5 ? code : code.toUpperCase()}`;
	};
	return spelling => {
		const hash = pick(pool, int);
		switch (spelling) {
			case "raw":
				return `blob:sha256:${hash}`;
			case "any case":
				return [...`blob:sha256:${hash}`].map(char => (random() < 0.5 ? char.toUpperCase() : char)).join("");
			case "escaped prefix": {
				const prefix = "blob:sha256:";
				const at = int(prefix.length);
				return `${prefix.slice(0, at)}${escape(prefix[at]!)}${prefix.slice(at + 1)}${hash}`;
			}
			case "escaped digit": {
				const at = int(64);
				return `blob:sha256:${hash.slice(0, at)}${escape(hash[at]!)}${hash.slice(at + 1)}`;
			}
			case "chained":
				return `blob:sha256:${pick(heads, int)}lob:sha256:${hash}`;
			case "escape's last digit": {
				// `\uXXXb`, never a surrogate: its last digit starts a reference in the stored bytes, not in the text.
				let digits = hex(3);
				if (/^d[89a-f]/.test(digits)) digits = `0${digits.slice(1)}`;
				return random() < 0.5
					? `\\u${digits}blob:sha256:${hash}`
					: `\\u${digits.toUpperCase()}BLOB:SHA256:${hash.toUpperCase()}`;
			}
			case "escaped backslash, u0062":
				return `\\\\u0062lob:sha256:${hash}`;
			case "backslash":
				return `\\\\blob:sha256:${hash}`;
			case "backspace":
				return `\\blob:sha256:${hash}`;
			case "backspace escape":
				return `\\u0008lob:sha256:${hash}`;
			case "non-ascii":
				return pick(["é", "😀", "\\ud83d\\ude00", "\\u00e9", "\\u00E9", "ß", "\\u2028", "中"], int);
			case "short escape":
				return pick(["\\n", "\\t", '\\"', "\\/", "\\\\", "\\r", "\\f", "\\b", "\\u0062"], int);
			case "hex run":
				return hex(1 + int(80));
			case "partial":
				return pick(
					[`blob:sha256:${hash.slice(0, 1 + int(63))}`, "blob:sha25", `lob:sha256:${hash}`, "b", "B"],
					int,
				);
			case "blob the table lacks":
				return `blob:sha256:${hex(64)}`;
		}
	};
}

type SizeClass = "read whole at the probe" | "read whole at the load" | "streamed";

interface FuzzSession {
	file: string;
	content: string;
	/** The title columns, laid over the head as the store reads it. */
	title?: SessionTitleUpdate;
	size: SizeClass;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	test.skipIf(!url)(
		`fuzz: the open and the backfill write the same references, what the shared rule finds in the bytes, on ${adapter}`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const store = await db.open();
			// Twelve blobs, and four whose hash ends in "b", the head of a chained pair.
			const pool: string[] = [];
			const heads: string[] = [];
			for (let n = 0; pool.length < 12 || heads.length < 4; n++) {
				const hash = Bun.CryptoHasher.hash("sha256", `fuzz blob ${n}`, "hex");
				const into = hash.endsWith("b") ? heads : pool;
				if (into.length < (into === heads ? 4 : 12)) into.push(await tableBlob(db, Buffer.from(`fuzz blob ${n}`)));
			}
			const pooled = new Set([...pool, ...heads]);
			const random = rng(0x0b10b5ca);
			const int = (n: number): number => Math.floor(random() * n);
			const write = spellingWriter(random, [...pool, ...heads], heads);
			const seen = new Set<Spelling>();
			let forced = 0;
			/** A line's string as stored: random spellings, one of them each spelling in turn, so none is missed. */
			const text = (): string => {
				const spellings = Array.from({ length: int(6) }, () => SPELLINGS[int(SPELLINGS.length)]!);
				spellings.splice(int(spellings.length + 1), 0, SPELLINGS[forced++ % SPELLINGS.length]!);
				for (const spelling of spellings) seen.add(spelling);
				return spellings.map(spelling => `${write(spelling)}${random() < 0.5 ? "" : " "}`).join("");
			};
			const sessionDir = db.dir.join("sessions");
			const sessions: FuzzSession[] = [];
			const sizes: Array<[SizeClass, number]> = [
				...Array.from({ length: 24 }, (): [SizeClass, number] => ["read whole at the probe", 0]),
				["read whole at the load", 2 * MiB],
				["read whole at the load", 2 * MiB + 77_777],
				["streamed", 9 * MiB],
			];
			for (const [i, [size, bytes]] of sizes.entries()) {
				const id = `cbd06138-04c5-7310-be94-${i.toString(16).padStart(12, "0")}`;
				const file = path.join(sessionDir, `${TIMESTAMP.replaceAll(":", "-")}_${id}.jsonl`);
				// A stored title slot, which may name a blob; the title columns lay their own over it.
				const slot =
					i % 4 === 3
						? ""
						: serializeTitleSlot({
								title: i % 2 === 0 ? `blob:sha256:${pick(pool, int)}` : "a title",
								source: "auto",
								updatedAt: TIMESTAMP,
							});
				const title: SessionTitleUpdate | undefined =
					i % 4 === 1
						? {
								title:
									i % 8 === 1
										? `BLOB:SHA256:${pick(heads, int).toUpperCase()}`
										: `title blob:sha256:${pick(pool, int)}`,
								source: "user",
								updatedAt: TITLED_AT,
							}
						: undefined;
				const headerTitle = i % 3 === 0 ? `,"title":"${text()}"` : "";
				const lines = [
					`{"type":"session","version":3,"id":"${id}","timestamp":"${TIMESTAMP}","cwd":${JSON.stringify(root.path())}${headerTitle}}`,
				];
				JSON.parse(lines[0]!);
				let stored = slot.length + lines[0]!.length;
				const entry = (customType: string, data: string): void => {
					const n = lines.length - 1;
					const parent = n === 0 ? "null" : `"e${n - 1}"`;
					const line = `{"type":"custom","customType":"${customType}","data":"${data}","id":"e${n}","parentId":${parent},"timestamp":"${TIMESTAMP}"}`;
					JSON.parse(line);
					lines.push(line);
					stored += line.length + 1;
				};
				for (let n = 2 + int(10); n > 0; n--) entry("fuzz", text());
				while (stored < bytes) {
					entry("pad", "x".repeat(20_000 + int(20_000)));
					for (let n = 1 + int(3); n > 0; n--) entry("fuzz", text());
				}
				const content = `${slot}${lines.join("\n")}\n`;
				await olderRow(db, file, content, title);
				sessions.push({ file, content, title, size });
			}
			expect(SPELLINGS.filter(spelling => !seen.has(spelling))).toEqual([]);
			const streamed = sessions.find(session => session.size === "streamed")!;
			expect(Buffer.byteLength(streamed.content)).toBeGreaterThan(8 * MiB);

			const opened = new Map<string, string[]>();
			for (const session of sessions) {
				const manager = await SessionManager.open(session.file, sessionDir, store, { suppressBreadcrumb: true });
				try {
					expect(manager.getSessionFile()).toBe(session.file);
				} finally {
					await manager.close();
				}
				opened.set(session.file, await referencesOf(db, session.file));
				await forgetReferences(db, session.file);
			}
			// The opens rewrote no transcript: the bytes the backfill reads are the ones the rule below reads.
			const rewritten: string[] = [];
			for (const session of sessions) {
				if ((await db.row(session.file))?.content !== session.content) rewritten.push(session.file);
			}
			expect(rewritten).toEqual([]);
			await backfill(store);

			const differing: unknown[] = [];
			const named = new Set<SizeClass>();
			for (const session of sessions) {
				const shown = session.title ? overlayTitleSlotContent(session.content, session.title) : session.content;
				const rule = [...blobRefHashes(shown)].filter(hash => pooled.has(hash)).sort();
				if (rule.length > 0) named.add(session.size);
				const open = opened.get(session.file);
				const backfilled = await referencesOf(db, session.file);
				if (!Bun.deepEquals(open, rule) || !Bun.deepEquals(backfilled, rule)) {
					differing.push({ session: path.basename(session.file), size: session.size, rule, open, backfilled });
				}
			}
			expect(differing).toEqual([]);
			// An instrument that met no reference in some way of reading has not passed.
			expect([...named].sort()).toEqual(["read whole at the load", "read whole at the probe", "streamed"]);
		},
		600_000,
	);
}

/** An item of `items`, chosen by `int`. */
function pick<T>(items: readonly T[], int: (n: number) => number): T {
	return items[int(items.length)]!;
}
