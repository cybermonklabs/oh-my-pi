/**
 * Line-end normalization of the edit snapshot: TypeScript's `normalizeToLF` and the native store
 * agree and are idempotent, and write.ts's copy-free helpers give what `normalizeToLF` would.
 */
import { describe, expect, it } from "bun:test";
import { normalizeToLF } from "@oh-my-pi/pi-coding-agent/edit/normalize";
import { lastContentLine, lfNormalizedLength } from "@oh-my-pi/pi-coding-agent/tools/write";
import * as piNatives from "@oh-my-pi/pi-natives";

describe("read tool column truncation vs hashline snapshot", () => {
	describe("a file holding a lone CR", () => {
		// TypeScript and the native store both normalize a snapshot's text, so they must agree, and a
		// second pass must change neither the text nor its hash.
		for (const [text, normalized] of [
			["a\r\r\nb", "a\nb"],
			["a\rb", "a\rb"],
			["a\r\nb\rc\r\r\n\r", "a\nb\rc\n\r"],
		] as const) {
			it(`normalizes ${JSON.stringify(text)} to ${JSON.stringify(normalized)}, once, twice and natively`, () => {
				const once = normalizeToLF(text);
				expect(once).toBe(normalized);
				expect(normalizeToLF(once)).toBe(once);
				expect(piNatives.hashlineFileHash(once)).toBe(piNatives.hashlineFileHash(text));
				expect(piNatives.hashlineFileHash(normalizeToLF(once))).toBe(piNatives.hashlineFileHash(once));
			});
		}

		// write.ts measures a read projection without normalizing it; its copy-free helpers must give
		// what normalizeToLF would, over random text dense in CR runs, lone CRs and blank lines.
		it("write's lfNormalizedLength and lastContentLine agree with normalizeToLF", () => {
			const alphabet = ["a", "b", " ", "\t", "\r", "\r", "\n"];
			// mulberry32: a seeded generator, so a failure names a string that reproduces.
			let seed = 0x5eed;
			const random = () => {
				seed = (seed + 0x6d2b79f5) | 0;
				let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
			};
			// The last non-blank line of normalized text, as write.ts's notice scan reads it.
			const lastLine = (text: string): string | undefined => {
				let end = text.length;
				while (end > 0) {
					const start = text.lastIndexOf("\n", end - 1) + 1;
					const line = text.slice(start, end);
					if (line.trim().length > 0) return line;
					end = start - 1;
				}
				return undefined;
			};
			for (let run = 0; run < 5_000; run++) {
				const length = Math.floor(random() * 24);
				let text = "";
				for (let index = 0; index < length; index++) text += alphabet[Math.floor(random() * alphabet.length)];
				const normalized = normalizeToLF(text);
				expect({ text, length: lfNormalizedLength(text) }).toEqual({ text, length: normalized.length });
				expect({ text, line: lastContentLine(text) }).toEqual({ text, line: lastLine(normalized) });
			}
		});
	});
});
