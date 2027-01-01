import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { evalScript, useTempDirs } from "./helpers/tnatives1";

// Searches that PCRE2 10.46 (bundled by pcre2-sys 0.2.10) got wrong, run on
// the vendored PCRE2 10.50 (crates/vendor/pcre2-sys) through the grep tool,
// `rg -P`, `grep -P` and the perl builtin. Each search runs in a child
// process, so a crash fails its case instead of the test run, with JIT off
// (the default on macOS) and on.
const addonUrl = new URL("../native/index.js", import.meta.url).href;
const tempDir = useTempDirs();
const jitSettings = ["0", "1"];

const shellQuote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

/** Runs `body` in a child process with the addon loaded and `OMP_PCRE2_JIT` set. */
async function child(jit: string, body: string) {
	const script = `import { executeShell, grep, search } from ${JSON.stringify(addonUrl)};\n${body}`;
	const { stdout, stderr, exitCode } = await evalScript(script, {
		env: { ...process.env, OMP_PCRE2_JIT: jit },
		killAfterMs: 20_000,
	});
	return { stdout: stdout.trim(), exitCode, stderr: stderr.trim() };
}

/** Writes `bytes` to a new file and returns its directory and path. */
async function subjectFile(bytes: Uint8Array) {
	const dir = tempDir("natives-pcre-vendored-");
	const file = path.join(dir, "subject.txt");
	await Bun.write(file, bytes);
	return { dir, file };
}

/** The grep tool's match count for `pattern` over `bytes`. */
async function grepTool(jit: string, pattern: string, bytes: Uint8Array) {
	const { file } = await subjectFile(bytes);
	return child(
		jit,
		`const result = await grep({ pattern: ${JSON.stringify(pattern)}, path: ${JSON.stringify(file)} });
console.log("matches " + result.totalMatches);`,
	);
}

/** Runs `line` in omp's shell in a directory holding `subject.txt` (`bytes`). */
async function shell(jit: string, line: string, bytes: Uint8Array) {
	const { dir } = await subjectFile(bytes);
	// grep reads bytes as characters in the C locale; UTF-8 is where PCRE2 checks UTF.
	const env = { OMP_PCRE2_JIT: jit, LC_ALL: "C.UTF-8" };
	return child(
		jit,
		`let out = "";
const run = await executeShell({ command: ${JSON.stringify(line)}, cwd: ${JSON.stringify(dir)}, env: ${JSON.stringify(env)} }, (_e, chunk) => { out += chunk; });
console.log(out.trim().split("\\n").join(" ") + " / " + run.exitCode);`,
	);
}

/** `rg -P -c` or `grep -P -c` over `subject.txt`, with its exit status. */
const countLine = (command: string, pattern: string) =>
	`${command} -c ${shellQuote(pattern)} subject.txt; echo "exit $?"`;

/** The perl builtin: the numbers of the lines that match, then "done". */
const perlLine = (pattern: string, flags = "") =>
	`perl ${flags}-ne ${shellQuote(`print $., " " if /${pattern}/; END { print "done" }`)} subject.txt`;

describe("PCRE2 on invalid UTF-8", () => {
	// The interpreter read outside the part of a subject it had checked as
	// UTF-8 when a variable-length lookbehind or `\X` walked back onto the
	// invalid bytes before that part. In the addon that read seldom faults
	// (the bytes before a buffer, and the Unicode tables an invalid byte
	// indexes out of range, are mapped memory), but it gives wrong results:
	// `(?<=.{1,2})x` found `x` after the single byte ff. No row may match.
	const rows: Array<[pattern: string, bytes: number[]]> = [
		["(?<=a{1,2})X", [0x80, 0x58]],
		["\\X\\X", [0x80, 0xf0, 0x9f, 0x87, 0xa6, 0xf0, 0x9f, 0x87, 0xa7]],
		["(?<=\\d{1,3})x", [0xff, 0x78]],
		["(?<=\\d{1,3})x", [0x61, 0xff, 0x78]],
		["(?<=.{1,2})x", [0xff, 0x78]],
	];
	for (const jit of jitSettings) {
		for (const [pattern, bytes] of rows) {
			const subject = Buffer.from(bytes).toString("hex");
			it(`grep tool: ${pattern} over ${subject}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await grepTool(jit, pattern, new Uint8Array(bytes));
				expect(result).toMatchObject({ stdout: "matches 0", exitCode: 0 });
			}, 30_000);

			for (const command of ["rg -P", "grep -P"]) {
				it(`shell ${command}: ${pattern} over ${subject}, OMP_PCRE2_JIT=${jit}`, async () => {
					const result = await shell(jit, countLine(command, pattern), new Uint8Array(bytes));
					// No line matches: grep -c prints 0, rg -c prints nothing, both exit 1.
					const counted = command === "grep -P" ? "0 exit 1 / 0" : "exit 1 / 0";
					expect(result).toMatchObject({ stdout: counted, exitCode: 0 });
				}, 30_000);
			}
		}
	}
});

describe("PCRE2 before the buffer on valid UTF-8", () => {
	// After a line it finds, the scanner searches the whole buffer again from
	// the next line's start. A lookbehind nested in a lookbehind then reached
	// the buffer's first byte, and the interpreter read the byte before the
	// buffer for `\b` or `\B` there. `search` does not copy a Uint8Array, so
	// a subarray puts a chosen byte there: a letter made `\b` miss line 2 and
	// `\B` find it.
	const text = "abc\nx\n";
	const rows: Array<[pattern: string, lines: string]> = [
		["^abc$|(?<=(?<=\\ba\\w{0,2})\\n|\\A)x", "1,2"],
		["^abc$|(?<=(?<=\\Ba\\w{0,2})\\n|\\A)x", "1"],
	];
	for (const jit of jitSettings) {
		for (const [pattern, lines] of rows) {
			for (const before of ["Z", "\n"]) {
				it(`search after ${JSON.stringify(before)}: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
					const result = await child(
						jit,
						`const whole = Buffer.from(${JSON.stringify(before + text)});
const found = search(whole.subarray(1), { pattern: ${JSON.stringify(pattern)} });
console.log(found.error ? "error " + found.error : "lines " + found.matches.map(m => m.lineNumber).join(","));`,
					);
					expect(result).toMatchObject({ stdout: `lines ${lines}`, exitCode: 0 });
				}, 30_000);
			}

			it(`grep tool: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await grepTool(jit, pattern, new TextEncoder().encode(text));
				expect(result).toMatchObject({ stdout: `matches ${lines.split(",").length}`, exitCode: 0 });
			}, 30_000);
		}
	}
});

describe("PCRE2 JIT with a {0} group", () => {
	// A skipped `{0}` group counted as one of the identical atomic groups
	// after it, so the JIT code wrote outside its stack frame: a crash with
	// 119 groups, a garbage match start with 24. The perl builtin JIT-compiles
	// a pattern at its third search, so it gets five lines.
	const patterns = ["^(?>(?:)){0}(?>(?:)){119}", "(?>(?:x)?){0}(?>(?:x)?){24}"];
	const oneLine = new TextEncoder().encode("a\n");
	const fiveLines = new TextEncoder().encode("a\na\na\na\na\n");
	for (const jit of jitSettings) {
		for (const pattern of patterns) {
			it(`grep tool: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await grepTool(jit, pattern, oneLine);
				expect(result).toMatchObject({ stdout: "matches 1", exitCode: 0 });
			}, 30_000);

			for (const command of ["rg -P", "grep -P"]) {
				it(`shell ${command}: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
					const result = await shell(jit, countLine(command, pattern), oneLine);
					expect(result).toMatchObject({ stdout: "1 exit 0 / 0", exitCode: 0 });
				}, 30_000);
			}

			it(`perl builtin: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await shell(jit, perlLine(pattern), fiveLines);
				expect(result).toMatchObject({ stdout: "1 2 3 4 5 done / 0", exitCode: 0 });
			}, 30_000);
		}
	}
});

describe("PCRE2 \\X over flag emoji", () => {
	// Two regional indicators make one flag, so a line of two flags holds two
	// `\X`. The JIT read the regional indicators before a position with their
	// bytes in the wrong order and took the whole run as one `\X`, so on Linux
	// `^\X$` also found the line of two flags. The perl builtin (which reads
	// UTF-8 with -CSD) compiles without PCRE2_MATCH_INVALID_UTF, where the JIT
	// decoded right, and stands beside the others.
	const text = new TextEncoder().encode("\u{1F1E6}\u{1F1E7}\u{1F1E8}\u{1F1E9}\n\u{1F1E6}\u{1F1E7}\n");
	const pattern = "^\\X$";
	for (const jit of jitSettings) {
		it(`grep tool: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
			const result = await grepTool(jit, pattern, text);
			expect(result).toMatchObject({ stdout: "matches 1", exitCode: 0 });
		}, 30_000);

		for (const command of ["rg -P", "grep -P"]) {
			it(`shell ${command}: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await shell(jit, countLine(command, pattern), text);
				expect(result).toMatchObject({ stdout: "1 exit 0 / 0", exitCode: 0 });
			}, 30_000);
		}

		it(`perl builtin: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
			const result = await shell(jit, perlLine(pattern, "-CSD "), text);
			expect(result).toMatchObject({ stdout: "2 done / 0", exitCode: 0 });
		}, 30_000);
	}
});

describe("PCRE2 JIT missed matches", () => {
	// The JIT missed matches that the interpreter finds. A lookahead makes the
	// grep tool search with PCRE2, so on Linux it missed these lines. The
	// `NOSUCH` row shows that a count of 0 is seen.
	const rows: Array<[pattern: string, text: string, count: number]> = [
		["(CHAN|LINE)[ab]{0,2}(?!z)", "LINE\n", 1],
		["(?:ab|b)\\D{2}(?!z)", "baa\n", 1],
		["NOSUCH(?!z)", "LINE\n", 0],
	];
	for (const jit of jitSettings) {
		for (const [pattern, text, count] of rows) {
			const bytes = new TextEncoder().encode(text);
			it(`grep tool: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await grepTool(jit, pattern, bytes);
				expect(result).toMatchObject({ stdout: `matches ${count}`, exitCode: 0 });
			}, 30_000);

			for (const command of ["rg -P", "grep -P"]) {
				it(`shell ${command}: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
					const result = await shell(jit, countLine(command, pattern), bytes);
					const counted = count === 1 ? "1 exit 0 / 0" : command === "grep -P" ? "0 exit 1 / 0" : "exit 1 / 0";
					expect(result).toMatchObject({ stdout: counted, exitCode: 0 });
				}, 30_000);
			}
		}
	}
});

describe("PCRE2 \\C and \\K", () => {
	// `\C` backtracking over a four-byte character stepped past the end of
	// the text: a false match, and with the JIT on `rg -P` crashed. A `\K`
	// reached through a subroutine call from a lookahead set the match start
	// after its end, and the grep code panicked on it; PCRE2 now reports an
	// error.
	const emoji = new TextEncoder().encode("\u{1F600}\n");
	const sneaky = ["(?(DEFINE)(?<sneaky>b\\K))a(?=(?&sneaky))", "ab\n"] as const;
	const sneakyRepeat = ["(?=.{5}(?1))\\d*(\\K){0}", "abcdefgh\n"] as const;
	const kError = "PCRE2: error matching: disallowed use of \\K in lookaround";
	for (const jit of jitSettings) {
		const pattern = "\\C([^x]*)\\1*\\b";
		it(`grep tool: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
			const result = await grepTool(jit, pattern, emoji);
			expect(result).toMatchObject({ stdout: "matches 0", exitCode: 0 });
		}, 30_000);
		for (const command of ["rg -P", "grep -P"]) {
			it(`shell ${command}: ${pattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await shell(jit, countLine(command, pattern), emoji);
				const counted = command === "grep -P" ? "0 exit 1 / 0" : "exit 1 / 0";
				expect(result).toMatchObject({ stdout: counted, exitCode: 0 });
			}, 30_000);
		}

		for (const [kPattern, text] of [sneaky, sneakyRepeat]) {
			const bytes = new TextEncoder().encode(text);
			it(`grep tool: ${kPattern}, OMP_PCRE2_JIT=${jit}`, async () => {
				const { file } = await subjectFile(bytes);
				const result = await child(
					jit,
					`try {
	const result = await grep({ pattern: ${JSON.stringify(kPattern)}, path: ${JSON.stringify(file)} });
	console.log("matches " + result.totalMatches);
} catch (err) { console.log("threw " + String(err)); }`,
				);
				expect(result).toMatchObject({ stdout: `threw Error: Search failed: ${kError}`, exitCode: 0 });
			}, 30_000);
			for (const command of ["rg -P", "grep -P"]) {
				it(`shell ${command}: ${kPattern}, OMP_PCRE2_JIT=${jit}`, async () => {
					const result = await shell(jit, countLine(command, kPattern), bytes);
					// The message names the file, and ends with grep's exit status 2.
					expect(result.stdout.endsWith(`subject.txt: ${kError} exit 2 / 0`)).toBe(true);
					expect(result.exitCode).toBe(0);
				}, 30_000);
			}
		}
	}
});

describe("perl position inside a character", () => {
	// A `pos` set in bytes under `use bytes` can fall inside a character.
	// perl starts the match, and `\G`, at the next character; PCRE2 matched
	// nothing from there. Perl 5.38 prints "U+0101 at 1" for both.
	const program = (regex: string) =>
		`my $x = "\\x{100}\\x{101}"; { use bytes; pos($x) = 1 } print $x =~ ${regex}g ? sprintf("U+%04X at %d", ord $1, $-[0]) : "none"`;
	for (const jit of jitSettings) {
		for (const regex of ["/\\G(.)/", "/x|\\G(.)/"]) {
			it(`perl builtin: ${regex}, OMP_PCRE2_JIT=${jit}`, async () => {
				const result = await shell(jit, `perl -e ${shellQuote(program(regex))}`, new Uint8Array());
				expect(result).toMatchObject({ stdout: "U+0101 at 1 / 0", exitCode: 0 });
			}, 30_000);
		}
	}
});
