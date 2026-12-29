import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	BLOB_HASH_RE,
	BLOB_PREFIX,
	BlobRefScanner,
	BlobStore,
	blobRefHashes,
	parseBlobRef,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
} from "../../src/session/blob-store";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "blob-store-test-"));
const blobDir = path.join(base, "agent", "blobs", "data");
fs.mkdirSync(blobDir, { recursive: true });
fs.writeFileSync(path.join(base, "secret.txt"), "TOP-SECRET-CONTENTS");
const store = new BlobStore(blobDir);

afterAll(() => {
	fs.rmSync(base, { recursive: true, force: true });
});

describe("parseBlobRef validation", () => {
	it("accepts a canonical 64-char lowercase hex suffix", () => {
		const hash = "a".repeat(64);
		expect(parseBlobRef(`blob:sha256:${hash}`)).toBe(hash);
	});

	it("returns null for non-blob strings", () => {
		expect(parseBlobRef("data:image/png;base64,AAAA")).toBeNull();
	});

	it.each([
		"../../../secret.txt",
		"A".repeat(64), // uppercase hex is not the canonical shape
		"a".repeat(63), // too short
		"a".repeat(65), // too long
		"", // empty
	])("rejects malformed suffix %p", suffix => {
		expect(parseBlobRef(`blob:sha256:${suffix}`)).toBeNull();
	});
});

describe("blob resolution path confinement", () => {
	const traversalRef = "blob:sha256:../../../secret.txt";

	it("leaves a traversal ref unresolved instead of reading outside the blob dir (base64 path)", async () => {
		expect(await resolveImageData(store, traversalRef)).toBe(traversalRef);
		expect(resolveImageDataSync(store, traversalRef)).toBe(traversalRef);
	});

	it("leaves a traversal ref unresolved instead of reading outside the blob dir (data-url path)", async () => {
		expect(await resolveImageDataUrl(store, traversalRef)).toBe(traversalRef);
	});

	it("still resolves a valid stored blob", async () => {
		const put = store.putSync(Buffer.from("hello"));
		expect(Buffer.from(resolveImageDataSync(store, put.ref), "base64").toString("utf8")).toBe("hello");
		expect(Buffer.from(await resolveImageData(store, put.ref), "base64").toString("utf8")).toBe("hello");
	});
});

/** Every hash `text` names, found with no regular expression: each place `blob:sha256:` starts and 64 lowercase hex digits follow. */
function namedInText(text: string): string[] {
	const found = new Set<string>();
	for (let at = text.indexOf(BLOB_PREFIX); at >= 0; at = text.indexOf(BLOB_PREFIX, at + 1)) {
		const hash = text.slice(at + BLOB_PREFIX.length, at + BLOB_PREFIX.length + 64);
		if (BLOB_HASH_RE.test(hash)) found.add(hash);
	}
	return [...found].sort();
}

describe("blob reference scan", () => {
	// Each first reference's last digit is the `b` that starts the reference after it.
	const head = `${"0123456789abcdef".repeat(4).slice(0, 63)}b`;
	const middle = `${"fedcba9876543210".repeat(4).slice(0, 63)}b`;
	const next = "f".repeat(64);
	const chained = `see ${BLOB_PREFIX}${head.slice(0, 63)}${BLOB_PREFIX}${next} end`;

	it("finds both references of a chained pair", () => {
		// The premise: the text names both, and a scan that goes on after a whole match finds only the first.
		expect(namedInText(chained)).toEqual([head, next].sort());
		expect([...chained.matchAll(new RegExp(`${BLOB_PREFIX}([0-9a-f]{64})`, "g"))].map(match => match[1])).toEqual([
			head,
		]);
		expect([...blobRefHashes(chained)].sort()).toEqual([head, next].sort());
	});

	it("finds a reference that touches a word character on either side, in any letter case, and no shorter run", () => {
		const hash = "c".repeat(64);
		const other = "d".repeat(64);
		expect([...blobRefHashes(`image${BLOB_PREFIX}${hash}_thumb`)]).toEqual([hash]);
		expect([...blobRefHashes(`${BLOB_PREFIX}${hash}0`)]).toEqual([hash]);
		// A load resolves only the lowercase spelling; the scan reads the others too and names their blob in lowercase.
		const spelled = `${BLOB_PREFIX}${hash.toUpperCase()} BLOB:Sha256:${other}`;
		expect([...blobRefHashes(spelled)].sort()).toEqual([hash, other]);
		expect([...blobRefHashes(`${BLOB_PREFIX}${hash.slice(1)}" ${BLOB_PREFIX}${other.slice(1)}x`)]).toEqual([]);
	});

	it("finds in pieces what it finds in the whole text, wherever the pieces are cut", () => {
		const quoted = JSON.stringify({ data: `${BLOB_PREFIX}${head}`, more: `${BLOB_PREFIX}${next}` });
		const triple = `${BLOB_PREFIX}${head.slice(0, 63)}${BLOB_PREFIX}${middle.slice(0, 63)}${BLOB_PREFIX}${next}`;
		for (const text of [chained, quoted, triple]) {
			const named = namedInText(text);
			expect(named.length).toBeGreaterThan(1);
			expect([...blobRefHashes(text)].sort()).toEqual(named);
			for (let cut = 0; cut <= text.length; cut++) {
				const scanner = new BlobRefScanner();
				scanner.add(text.slice(0, cut));
				scanner.add(text.slice(cut));
				expect({ cut, found: [...scanner.hashes].sort() }).toEqual({ cut, found: named });
			}
			for (const size of [1, 2, 7, 75, 76, 77]) {
				const into = new Set<string>();
				const scanner = new BlobRefScanner(into);
				for (let at = 0; at < text.length; at += size) scanner.add(text.slice(at, at + size));
				expect({ size, found: [...into].sort() }).toEqual({ size, found: named });
			}
		}
	});

	// A load reads a transcript's strings after JSON decoding, so `JSON.parse` says what a load reads. The scan finds
	// what the text holds as it stands and what it holds once decoded, in pieces cut anywhere, inside an escape too.
	it("finds what a text names as it stands and once its JSON escapes are decoded, wherever the pieces are cut", () => {
		const unicodeEscape = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
		const cases = [
			{ name: "an escaped b", text: `"see ${unicodeEscape("b")}lob:sha256:${head}"`, raw: [], decoded: [head] },
			{
				name: "escaped hex digits",
				text: `"${BLOB_PREFIX}${head.slice(0, 62)}${[...head.slice(62)].map(unicodeEscape).join("")}"`,
				raw: [],
				decoded: [head],
			},
			{
				name: "a chained pair whose shared b is escaped",
				text: `"${BLOB_PREFIX}${head.slice(0, 63)}${unicodeEscape("b")}lob:sha256:${next}"`,
				raw: [],
				decoded: [head, next].sort(),
			},
			{
				name: "every character escaped",
				text: `"${[...`${BLOB_PREFIX}${head}`].map(unicodeEscape).join("")}"`,
				raw: [],
				decoded: [head],
			},
			{
				name: "an escaped backslash, then an escaped b",
				text: `"\\\\${unicodeEscape("b")}lob:sha256:${head}"`,
				raw: [],
				decoded: [head],
			},
			{ name: "a literal backslash before u0062", text: `"\\\\u0062lob:sha256:${head}"`, raw: [], decoded: [] },
			{ name: "a reference the escape \\b starts", text: `"see \\blob:sha256:${next}"`, raw: [next], decoded: [] },
		];
		for (const { name, text, raw, decoded } of cases) {
			// The premise: what the text holds as it stands, and what a load reads in it.
			const read = { name, raw: namedInText(text), decoded: namedInText(JSON.parse(text)) };
			expect(read).toEqual({ name, raw, decoded });
			const named = [...new Set([...raw, ...decoded])].sort();
			expect({ name, found: [...blobRefHashes(text)].sort() }).toEqual({ name, found: named });
			for (let cut = 0; cut <= text.length; cut++) {
				const scanner = new BlobRefScanner();
				scanner.add(text.slice(0, cut));
				scanner.add(text.slice(cut));
				expect({ name, cut, found: [...scanner.hashes].sort() }).toEqual({ name, cut, found: named });
			}
			for (const size of [1, 2, 5, 6, 7, 75, 76]) {
				const scanner = new BlobRefScanner();
				for (let at = 0; at < text.length; at += size) scanner.add(text.slice(at, at + size));
				expect({ name, size, found: [...scanner.hashes].sort() }).toEqual({ name, size, found: named });
			}
		}
	});
});
