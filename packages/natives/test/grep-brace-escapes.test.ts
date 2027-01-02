import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { grep } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

describe("grep with braces", () => {
	// The grep tool escapes braces that open no repeat count, so that `{name}`
	// searches as text. It escaped the braces of these escapes too: the
	// first three then failed, and the search took the pattern as literal
	// text; `x\N\{U+61\}` searched for `x`, any character and `{U+61}`, and
	// `\b\{start\}foo` for a boundary, then `{start}foo`. In `${platform}`
	// the `$` stayed an anchor, which no `{` can follow, and inside
	// `\Q…\E` an escaped brace searched for a backslash. A `\Q` without `\E`
	// also took the `)` the matcher puts around the pattern as text, so the
	// pattern failed and the search took it as literal text.
	const rows: Array<[pattern: string, text: string]> = [
		["(a)\\g{-1}", "aa\nab\n"],
		["(?<n>a)\\k{n}", "aa\nab\n"],
		["x\\o{ 141 }", "xa\nxb\n"],
		["x\\N{U+61}", "xa\nxb\n"],
		["\\b{start}foo", "a foo\nafoo\n"],
		// oxlint-disable-next-line no-template-curly-in-string -- literal `${…}` is the text under test
		["${platform}", "x ${platform} y\nx platform y\n"],
		// oxlint-disable-next-line no-template-curly-in-string -- literal `${…}` is the text under test
		["\\Q${x}\\E", "a ${x} b\na x b\n"],
		["\\Qfoo(bar)", "x foo(bar) y\nx foobar y\n"],
		["foo\\Q", "foo\nbar\n"],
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
