/**
 * Every reader that decides which blobs a transcript names takes one rule (`addBlobRefHashes`): the SQL store's
 * reference writes, a session's open and `omp gc --blobs`'s backfill (both `TranscriptBlobRefs`, over the
 * transcript's bytes), gc's reading sweep, and `omp session pack`. A load resolves a subset of it: an image value
 * that is exactly a lowercase reference. Finding more only keeps or carries a blob. The eight fixed cases name the
 * rule's over-approximations and the escape spellings; the random lines check the rule against an oracle with no
 * regular expression.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	addBlobRefHashes,
	BLOB_PREFIX,
	BlobRefScanner,
	BlobStore,
	blobRefHashes,
	parseBlobRef,
	TranscriptBlobRefs,
} from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { collectBlobRefNames, loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { packSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { getAgentDir, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { readArchiveEntries } from "@oh-my-pi/pi-utils/ar";

const BS = "\\";
const HEX = "0123456789abcdef";

function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Every hash `text` holds as `blob:sha256:` and 64 hex digits, in any case, at every start: no regular expression. */
function refsAnyCase(text: string): Set<string> {
	const found = new Set<string>();
	for (let i = 0; i + 76 <= text.length; i++) {
		const c = text[i];
		if (c !== "b" && c !== "B") continue;
		if (text.slice(i, i + 12).toLowerCase() !== BLOB_PREFIX) continue;
		const digits = text.slice(i + 12, i + 76);
		if (/^[0-9a-fA-F]{64}$/.test(digits)) found.add(digits.toLowerCase());
	}
	return found;
}

/** The line with each JSON string token replaced by its `JSON.parse` value, quotes kept. */
function decodedLine(line: string): string {
	return line.replace(/"(?:[^"\\]|\\.)*"/g, token => `"${JSON.parse(token) as string}"`);
}

/** Every whole string (and key) of a parsed JSON value that `parseBlobRef` accepts: all a load can resolve. */
function wholeStringRefs(value: unknown, into = new Set<string>()): Set<string> {
	if (typeof value === "string") {
		const hash = parseBlobRef(value);
		if (hash) into.add(hash);
	} else if (Array.isArray(value)) {
		for (const item of value) wholeStringRefs(item, into);
	} else if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			const hash = parseBlobRef(key);
			if (hash) into.add(hash);
			wholeStringRefs(item, into);
		}
	}
	return into;
}

const sorted = (set: Iterable<string>): string[] => [...set].sort();

const timestamp = new Date(0).toISOString();
let root: TempDir;
let priorAgentDir: string;

beforeEach(async () => {
	root = await TempDir.create("@blob-ref-parity-");
	priorAgentDir = getAgentDir();
	setAgentDir(root.path());
});

afterEach(async () => {
	setAgentDir(priorAgentDir);
	await root.remove();
});

interface Subject {
	/** The subject image's data as a load reads it. */
	image?: string;
	header?: Record<string, string>;
	/** The subject image's data as the JSON text spells it, where it differs from `JSON.stringify`. */
	rawImage?: string;
	/** What a load restores the subject image to, where it restores it. */
	loaded?: string;
	/** Whether a load restores the subject blob. */
	hydrated: boolean;
}

/**
 * A transcript of one known image and the subject, packed and loaded: the members pack writes are the shared rule's
 * hashes of its text, which the reader of its bytes finds too, one byte at a time, and the blobs a load restores are
 * a subset of them.
 */
async function compareReaders(subjectFor: (ref: string, head: string) => Subject): Promise<string> {
	const blobs = new BlobStore(getBlobsDir());
	const knownBytes = Buffer.from("positive image control");
	const known = await blobs.put(knownBytes);
	const extra = await blobs.put(Buffer.from("extra local bytes"));
	const orphan = await blobs.put(Buffer.from("unmentioned local bytes"));
	let headBytes = Buffer.from("chain head 0");
	for (let index = 1; !Bun.CryptoHasher.hash("sha256", headBytes, "hex").endsWith("b"); index++) {
		headBytes = Buffer.from(`chain head ${index}`);
	}
	const head = await blobs.put(headBytes);
	const subject = subjectFor(extra.ref, head.ref);
	const header = {
		type: "session",
		version: 3,
		id: "ref-reader-parity",
		timestamp,
		cwd: root.path(),
		...subject.header,
	};
	const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
	const placeholder = "SUBJECT_IMAGE";
	const content = [image(known.ref), ...(subject.image !== undefined ? [image(placeholder)] : [])];
	const entry = {
		type: "message",
		id: "msg",
		parentId: null,
		timestamp,
		message: { role: "user", content, timestamp: 0 },
	};
	const spelled = subject.rawImage ?? JSON.stringify(subject.image ?? "").slice(1, -1);
	const text = `${JSON.stringify(header)}\n${JSON.stringify(entry).replace(placeholder, () => spelled)}\n`;
	const journal = root.join("ref-reader-parity.jsonl");
	const archive = root.join("parity.tar");
	await Bun.write(journal, text);

	const shared = blobRefHashes(text);
	expect(shared.has(known.hash)).toBe(true);
	expect(shared.has(orphan.hash)).toBe(false);
	const read = new TranscriptBlobRefs();
	for (const byte of Buffer.from(text)) read.add(Uint8Array.of(byte));
	expect(sorted(read.end())).toEqual(sorted(shared));

	const packed = await packSession(journal, archive);
	expect(packed.missingBlobs).toEqual([]);
	const members = await readArchiveEntries({ path: archive, format: "tar" });
	const packedHashes = [...members.keys()].filter(name => name.startsWith("blobs/")).map(name => name.slice(6));
	expect(sorted(packedHashes)).toEqual(sorted(shared));

	const loaded = await loadSessionMessagesReadOnly(journal, new FileSessionStorage());
	expect(loaded).toHaveLength(1);
	expect((loaded[0] as { content?: unknown } | undefined)?.content).toEqual([
		image(knownBytes.toString("base64")),
		...(subject.image === undefined ? [] : [image(subject.loaded ?? subject.image)]),
	]);
	const hydrated = [known.hash, ...(subject.hydrated ? [extra.hash] : [])];
	expect(hydrated.filter(hash => !shared.has(hash))).toEqual([]);
	return text;
}

describe("the shared rule, the loader and pack", () => {
	test("a chained pair in one image value: pack carries both, the load restores neither", async () => {
		await compareReaders((ref, head) => ({ image: head.slice(0, -1) + ref, hydrated: false }));
	});

	test("an upper-case hash: pack carries it, the load does not restore it", async () => {
		await compareReaders(ref => ({ image: `blob:sha256:${ref.slice(12).toUpperCase()}`, hydrated: false }));
	});

	test("a literal backslash before a reference: pack carries it, the load does not restore it", async () => {
		await compareReaders(ref => ({ image: BS + ref, hydrated: false }));
	});

	test("a raw prefix whose b is the JSON escape \\b: pack carries it, the load does not restore it", async () => {
		await compareReaders(ref => ({
			image: String.fromCharCode(8) + ref.slice(1),
			rawImage: BS + ref,
			hydrated: false,
		}));
	});

	test("a title in the header: pack carries it, the load does not restore it", async () => {
		await compareReaders(ref => ({ header: { title: ref }, hydrated: false }));
	});

	test("a working directory in the header: pack carries it, the load does not restore it", async () => {
		await compareReaders(ref => ({ header: { cwd: `/fixture/${ref}` }, hydrated: false }));
	});

	test("an escaped initial b: the load restores it and pack carries it, at every cut within the escape", async () => {
		const text = await compareReaders(ref => ({
			image: ref,
			rawImage: `${BS}u0062${ref.slice(1)}`,
			loaded: Buffer.from("extra local bytes").toString("base64"),
			hydrated: true,
		}));
		const expected = sorted(blobRefHashes(text));
		const escapeAt = text.indexOf(`${BS}u0062`);
		expect(escapeAt).toBeGreaterThan(0);
		for (let offset = 1; offset < 6; offset++) {
			const scanner = new BlobRefScanner();
			scanner.add(text.slice(0, escapeAt + offset));
			scanner.add(text.slice(escapeAt + offset));
			expect({ offset, found: sorted(scanner.hashes) }).toEqual({ offset, found: expected });
		}
	});

	test("an escaped literal backslash before u0062: neither restored nor packed", async () => {
		await compareReaders(ref => ({ image: `${BS}u0062${ref.slice(1)}`, hydrated: false }));
	});

	test("random lines: a load resolves a subset of the shared rule, which every reader takes, in any pieces", () => {
		const random = rng(0x5eed2026);
		const int = (n: number): number => Math.floor(random() * n);
		// The byte reader's piece sizes, apart, so the lines are those the generator wrote before it.
		const pieces = rng(0x5eed2027);
		const hash = (endsInB = false): string => {
			let out = "";
			for (let i = 0; i < 64; i++) out += HEX[int(16)];
			return endsInB ? `${out.slice(0, 63)}b` : out;
		};
		const escape = (char: string): string => {
			const code = char.charCodeAt(0).toString(16).padStart(4, "0");
			return `${BS}u${random() < 0.5 ? code : code.toUpperCase()}`;
		};
		/** `text` as JSON string body, each character a `\u` escape with probability `p`. */
		const spell = (text: string, p: number): string =>
			[...text].map(char => (random() < p ? escape(char) : char)).join("");
		const upper = (text: string): string =>
			[...text].map(char => (random() < 0.3 ? char.toUpperCase() : char)).join("");
		const probability = (): number => [0, 0, 0.03, 0.2, 1][int(5)] ?? 0;
		const counts = {
			lines: 0,
			loadResolved: 0,
			decodedOnly: 0,
			chainedSecond: 0,
			cutInEscape: 0,
			literalBackslash: 0,
		};
		const segment = (track: { chain: string[]; literal: boolean }): string => {
			switch (int(12)) {
				case 0:
				case 1:
					return spell(`${BLOB_PREFIX}${hash()}`, probability());
				case 2: {
					const [head, next] = [hash(true), hash()];
					track.chain.push(next);
					return spell(`${BLOB_PREFIX}${head.slice(0, 63)}${BLOB_PREFIX}${next}`, probability());
				}
				case 3:
					// Case changed before spelling, so an escape's own `\u` stays lower case, as JSON requires.
					return spell(upper(`${BLOB_PREFIX}${hash()}`), probability());
				case 4:
					track.literal = true;
					return `${BS}${BS}u0062lob:sha256:${hash()}`;
				case 5:
					return (
						[`${BS}${BS}`, `${BS}"`, `${BS}n`, `${BS}/`, `${BS}b`, `${BS}t`, `${BS}r`, `${BS}f`][int(8)] ?? ""
					);
				case 6:
					return ["blob:sha25", "blob:", "BLOB:SHA256:", "lob:sha256:", "b", "sha256:"][int(6)] ?? "";
				case 7: {
					let run = "";
					for (let n = int(70); n > 0; n--) run += HEX[int(16)];
					return run;
				}
				case 8:
					return ["é", "😀", `${BS}ud83d${BS}ude00`, " ", "x", "_", "0"][int(7)] ?? "";
				case 9:
					return `${BS}${BS}${spell(`blob:sha256:${hash()}`, probability())}`;
				case 10:
					return `${spell("b", 1)}lob:sha256:${spell(hash(), random() < 0.5 ? 0 : 0.1)}`;
				default:
					return ["see ", "and ", ", ", "image"][int(4)] ?? "";
			}
		};
		const body = (track: { chain: string[]; literal: boolean }): string => {
			let out = "";
			for (let n = 1 + int(6); n > 0; n--) out += segment(track);
			return out;
		};
		const failures: string[] = [];
		const fail = (what: string, line: string, detail: unknown): void => {
			if (failures.length < 8) failures.push(`${what}: ${JSON.stringify(detail)} in ${JSON.stringify(line)}`);
		};
		for (let index = 0; index < 4000; index++) {
			const track = { chain: [] as string[], literal: false };
			const image = random() < 0.5 ? spell(`${BLOB_PREFIX}${hash()}`, probability()) : body(track);
			const line =
				`{"type":"message","id":"m${index}","parentId":null,"timestamp":"2026-01-01T00:00:00.000Z",` +
				`"message":{"role":"user","content":[{"type":"image","data":"${image}","mimeType":"image/png"},` +
				`{"type":"text","text":"${body(track)}"}]},"note":"${body(track)}"}`;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch (error) {
				fail("generator wrote invalid JSON", line, String(error));
				continue;
			}
			counts.lines++;
			const loaded = new Map<string, string | undefined>();
			collectBlobRefNames(parsed as Parameters<typeof collectBlobRefNames>[0], loaded);
			const strings = wholeStringRefs(parsed);
			const scan = blobRefHashes(line);
			const raw = refsAnyCase(line);
			const decoded = refsAnyCase(decodedLine(line));
			if (loaded.size > 0) counts.loadResolved++;
			if ([...strings].some(h => !raw.has(h))) counts.decodedOnly++;
			if (track.chain.some(h => decoded.has(h) || raw.has(h))) counts.chainedSecond++;
			if (track.literal) counts.literalBackslash++;
			const missingLoad = [...loaded.keys()].filter(h => !strings.has(h));
			if (missingLoad.length > 0) fail("loader resolved a hash outside the whole-string oracle", line, missingLoad);
			const missed = [...strings].filter(h => !scan.has(h));
			if (missed.length > 0) fail("load resolves, scan misses", line, missed);
			// A session's open and the backfill read the line's bytes as they arrive: what the text scan finds, in
			// pieces that can cut a UTF-8 sequence, an escape or a reference.
			const bytes = Buffer.from(line);
			const reader = new TranscriptBlobRefs();
			for (let at = 0; at < bytes.length;) {
				const next = Math.min(bytes.length, at + 1 + Math.floor(pieces() * 90));
				reader.add(bytes.subarray(at, next));
				at = next;
			}
			if (JSON.stringify(sorted(reader.end())) !== JSON.stringify(sorted(scan))) {
				fail("the reader of the line's bytes differs from the scan", line, sorted(reader.hashes));
			}
			const expected = sorted(new Set([...raw, ...decoded]));
			if (JSON.stringify(sorted(scan)) !== JSON.stringify(expected)) {
				fail("scan is not raw ∪ decoded", line, { scan: sorted(scan), expected });
			}
			const escapes: number[] = [];
			for (let at = line.indexOf(BS); at >= 0; at = line.indexOf(BS, at + 1)) escapes.push(at);
			for (let split = 0; split < 5; split++) {
				const cuts = new Set<number>();
				for (let n = 1 + int(6); n > 0; n--) {
					const near =
						escapes.length > 0 && random() < 0.6
							? (escapes[int(escapes.length)] ?? 0) + int(7)
							: int(line.length);
					cuts.add(Math.min(line.length, near));
				}
				const points = [
					0,
					...sorted([...cuts].map(String))
						.map(Number)
						.sort((a, b) => a - b),
					line.length,
				];
				for (const cut of cuts) if (escapes.some(at => cut > at && cut < at + 6)) counts.cutInEscape++;
				const scanner = new BlobRefScanner();
				for (let i = 1; i < points.length; i++) scanner.add(line.slice(points[i - 1], points[i]));
				if (JSON.stringify(sorted(scanner.hashes)) !== JSON.stringify(sorted(scan))) {
					fail("pieces differ from whole", line, {
						cuts: points,
						pieces: sorted(scanner.hashes),
						whole: sorted(scan),
					});
				}
			}
			if (index % 50 === 0) {
				const scanner = new BlobRefScanner();
				for (const char of line) scanner.add(char);
				if (JSON.stringify(sorted(scanner.hashes)) !== JSON.stringify(sorted(scan))) {
					fail("one character a piece differs from whole", line, sorted(scanner.hashes));
				}
			}
		}
		// gc reads a transcript a line at a time; pack and the streamed SQL write read it whole, in pieces.
		const lines: string[] = [];
		for (let index = 0; index < 200; index++) {
			const track = { chain: [] as string[], literal: false };
			lines.push(`{"type":"custom","customType":"r","data":"${body(track)}"}`);
		}
		const doc = `${lines.join("\n")}\n`;
		const perLine = new Set<string>();
		for (const line of doc.split("\n")) addBlobRefHashes(line, perLine);
		expect(sorted(perLine)).toEqual(sorted(blobRefHashes(doc)));
		const whole = new TranscriptBlobRefs();
		for (const byte of Buffer.from(doc)) whole.add(Uint8Array.of(byte));
		expect(sorted(whole.end())).toEqual(sorted(perLine));
		expect(failures).toEqual([]);
		// An instrument that met none of the hard cases has not passed.
		expect({
			lines: counts.lines >= 3900,
			loadResolved: counts.loadResolved >= 300,
			decodedOnly: counts.decodedOnly >= 100,
			chainedSecond: counts.chainedSecond >= 300,
			cutInEscape: counts.cutInEscape >= 1000,
			literalBackslash: counts.literalBackslash >= 300,
		}).toEqual({
			lines: true,
			loadResolved: true,
			decodedOnly: true,
			chainedSecond: true,
			cutInEscape: true,
			literalBackslash: true,
		});
	});
});
