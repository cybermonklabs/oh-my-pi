import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { grep } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

describe("grep with braced PCRE2 escapes", () => {
	// The grep tool escapes braces that open no repeat count, so that
	// `${platform}` searches as text. It escaped the braces of these escapes
	// too: the first three then failed, and the search took the pattern as
	// literal text; `x\N\{U+61\}` searched for `x`, any character, `{U+61}`.
	const rows: Array<[pattern: string, text: string]> = [
		["(a)\\g{-1}", "aa\nab\n"],
		["(?<n>a)\\k{n}", "aa\nab\n"],
		["x\\o{ 141 }", "xa\nxb\n"],
		["x\\N{U+61}", "xa\nxb\n"],
	];
	for (const [pattern, text] of rows) {
		it(`finds the one matching line for ${pattern}`, async () => {
			const dir = tempDir("natives-grep-brace-");
			await Bun.write(path.join(dir, "subject.txt"), text);
			const result = await grep({ pattern, path: dir });
			expect(result.literalFallback).toBeUndefined();
			expect(result.totalMatches).toBe(1);
		});
	}
});
