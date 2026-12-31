/**
 * The one rule that decides which blobs a transcript names (`addBlobRefHashes`): `blob:sha256:` and 64 hex digits,
 * anywhere and in any case, in the text as it stands and with its JSON escapes decoded; and `BlobRefScanner`, which
 * finds the same set in text that arrives in pieces, cut anywhere, and goes on from another scanner's carry.
 */
import { describe, expect, it } from "bun:test";
import { addBlobRefHashes, BlobRefScanner, blobRefHashes } from "@oh-my-pi/pi-coding-agent/session/blob-store";

function hashOf(label: string): string {
	return new Bun.SHA256().update(label).digest("hex");
}

/** A label whose hash ends in `b`, the letter a reference starts with. */
function chainHead(name: string): string {
	let seed = 0;
	while (!hashOf(`${name} ${seed}`).endsWith("b")) seed++;
	return `${name} ${seed}`;
}

const head = hashOf(chainHead("head"));
const next = hashOf("next");
const escaped = hashOf("escaped");
const literal = hashOf("literal");
const upper = hashOf("upper");
const u = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
/** One JSON line naming `head` and `next` as a chained pair, `escaped` through escapes, and `upper` in capitals. */
const LINE = JSON.stringify({ text: "@" }).replace(
	"@",
	[
		`see blob:sha256:${head.slice(0, 63)}blob:sha256:${next}`,
		`and ${u("b")}lob:sha256:${escaped.slice(0, 62)}${u(escaped[62]!)}${u(escaped[63]!)}`,
		`not \\\\u0062lob:sha256:${literal}`,
		`BLOB:SHA256:${upper.toUpperCase()}`,
	].join(" "),
);
const NAMED = [head, next, escaped, upper].sort();

describe("the blob reference rule", () => {
	it("finds both of a chained pair, an escaped reference and an upper-case one, and none a literal backslash names", () => {
		// The premise: a load reads the escaped reference, which the text does not spell, and a rule that consumes each
		// reference it finds reads the chained head, whose last digit is the `b` of the next reference, and misses next.
		expect(JSON.parse(LINE).text).toContain(`blob:sha256:${escaped}`);
		expect(LINE).not.toContain(`blob:sha256:${escaped}`);
		const consumed = [...LINE.matchAll(/blob:sha256:([0-9a-f]{64})/gi)].map(match => match[1]?.toLowerCase());
		expect(consumed).toEqual([head, upper]);
		expect([...blobRefHashes(LINE)].sort()).toEqual(NAMED);
	});

	it("finds the same set in two pieces cut at every place", () => {
		const missed: number[] = [];
		for (let cut = 0; cut <= LINE.length; cut++) {
			const scan = new BlobRefScanner();
			scan.add(LINE.slice(0, cut));
			scan.add(LINE.slice(cut));
			if ([...scan.hashes].sort().join() !== NAMED.join()) missed.push(cut);
		}
		expect(missed).toEqual([]);
	});

	it("goes on from another scanner's carry, cut at every place, so the two find the whole set", () => {
		const wrong: number[] = [];
		for (let cut = 0; cut <= LINE.length; cut++) {
			const first = new BlobRefScanner();
			first.add(LINE.slice(0, cut));
			const after = new BlobRefScanner(new Set(), first.carry());
			after.add(LINE.slice(cut));
			const union = new Set([...first.hashes, ...after.hashes]);
			if ([...union].sort().join() !== NAMED.join()) wrong.push(cut);
		}
		expect(wrong).toEqual([]);
	});

	it("reads a text in pieces of one character as the whole text", () => {
		const scan = new BlobRefScanner();
		for (const char of LINE) scan.add(char);
		const whole = new Set<string>();
		addBlobRefHashes(LINE, whole);
		expect([...scan.hashes].sort()).toEqual([...whole].sort());
	});
});
