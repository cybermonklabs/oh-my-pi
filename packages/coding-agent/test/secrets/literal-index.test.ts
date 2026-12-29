import { describe, expect, it } from "bun:test";
import { type KeyReach, LiteralIndex } from "@oh-my-pi/pi-coding-agent/secrets/literal-index";

/** The whole message of the refusal: it names the rule and holds no part of the literal. */
const ASCII_ONLY = /^A case-insensitive literal index holds only ASCII literals$/;

/** The characters of a literal's start that its key holds. */
const KEY_CHARS = 32;

/** A generator of the same numbers on every run. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

/**
 * What the index must say, found the slow way: every occurrence of every key, compared character by
 * character, an ASCII capital of the text read as its small letter under `ignoreCase`.
 */
function reference(literals: readonly string[], ignoreCase: boolean, text: string) {
	const held = new Set(
		literals.filter(literal => literal !== "").map(literal => (ignoreCase ? literal.toLowerCase() : literal)),
	);
	const byKey = new Map<string, string[]>();
	for (const literal of held) {
		const key = literal.slice(0, KEY_CHARS);
		byKey.set(key, [...(byKey.get(key) ?? []), literal]);
	}
	let view = text;
	if (ignoreCase) {
		view = "";
		for (let at = 0; at < text.length; at++) {
			const code = text.charCodeAt(at);
			view += String.fromCharCode(code >= 0x41 && code <= 0x5a ? code + 0x20 : code);
		}
	}
	const reaches: KeyReach[] = [];
	let found = false;
	for (const [key, sharing] of byKey) {
		let reach: KeyReach | undefined;
		for (let at = view.indexOf(key); at !== -1; at = view.indexOf(key, at + 1)) {
			if (reach === undefined) {
				reach = { literals: sharing, first: at, last: at };
				reaches.push(reach);
			}
			reach.last = at;
			found ||= sharing.some(literal => view.startsWith(literal, at));
		}
	}
	return { found, reaches: canonical(reaches) };
}

/** Reaches in an order and form that compare: the literals sorted, then the reaches. */
function canonical(reaches: Iterable<KeyReach> | undefined): string[] {
	return [...(reaches ?? [])]
		.map(reach => `${JSON.stringify([...reach.literals].sort())}@${reach.first}-${reach.last}`)
		.sort();
}

describe("LiteralIndex", () => {
	it("refuses a non-ASCII literal under ignoreCase, shorter or longer than a key, and finds an ASCII literal in upper case", () => {
		// Under 32 characters a literal is its whole key; over 32, the key is its first 32 characters.
		const shortNonAscii = "café-lantern";
		const longNonAscii = `${"a".repeat(32)}É-tail`;
		expect(() => new LiteralIndex([shortNonAscii], { ignoreCase: true })).toThrow(ASCII_ONLY);
		expect(() => new LiteralIndex([longNonAscii], { ignoreCase: true })).toThrow(ASCII_ONLY);

		const shortAscii = "harbor-quill-01";
		const longAscii = `${"meadow-".repeat(6)}orchard`;
		const index = new LiteralIndex([shortAscii, longAscii], { ignoreCase: true });
		const found = [shortAscii, longAscii, "neither-literal"].map(text =>
			index.test(`seen ${text.toUpperCase()} here`),
		);
		expect(found).toEqual([true, true, false]);
	});

	it("finds what a character-by-character search finds, over random literals and texts", () => {
		// Small alphabets make keys overlap, share starts and repeat; the lengths cross every
		// threshold the index chooses a search by; the non-ASCII characters include the two whose
		// Unicode case fold is an ASCII letter (U+212A KELVIN SIGN, U+017F LONG S), which ASCII
		// case must not match.
		const alphabets = [
			"ab",
			"aB$",
			"0123456789abcdef",
			"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-",
			"aA\u00e9\u212a\u017fsS",
			"a\u4e00b\ud83d\ude00",
		];
		const lengths = [0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 31, 32, 33, 40, 64];
		const random = seeded(0x5eed_1234);
		const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
		const word = (alphabet: string, length: number): string =>
			Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
		const mismatches: string[] = [];
		let compared = 0;
		for (let round = 0; round < 4000; round++) {
			const alphabet = pick(alphabets);
			const ignoreCase = random() < 0.4;
			const literals: string[] = [];
			const count = pick([1, 2, 3, 5, 6, 9, 20, 60]);
			while (literals.length < count) {
				const literal = word(alphabet, pick(lengths));
				literals.push(literals.length > 0 && random() < 0.3 ? pick(literals) + literal : literal);
			}
			if (ignoreCase && literals.some(literal => /[^\x00-\x7f]/.test(literal))) continue;
			let text = word(alphabet, pick([0, 1, 2, 5, 30, 200, 1000]));
			for (let planted = 0; planted < 3; planted++) {
				if (random() < 0.3) continue;
				const at = Math.floor(random() * (text.length + 1));
				const literal = random() < 0.5 ? pick(literals).toUpperCase() : pick(literals);
				text = text.slice(0, at) + literal + text.slice(at);
			}
			const index = new LiteralIndex(literals, { ignoreCase });
			const expected = reference(literals, ignoreCase, text);
			const actual = { found: index.test(text), reaches: canonical(index.reachesIn(text)) };
			compared++;
			if (actual.found !== expected.found || actual.reaches.join("\n") !== expected.reaches.join("\n")) {
				mismatches.push(JSON.stringify({ literals, ignoreCase, text }));
			}
		}
		expect(compared).toBeGreaterThan(3000);
		expect(mismatches.slice(0, 3)).toEqual([]);
	});
});
