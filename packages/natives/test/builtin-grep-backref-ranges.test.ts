import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeShell } from "../native/index.js";

// GNU grep 3.11 ran each command twice, in each named locale, with the same
// stdout and exit status. Each command feeds one input line to the builtin.
let dir: string;

beforeAll(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-backref-ranges-"));
});

afterAll(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

async function run(command: string): Promise<{ output: Buffer; exitCode: number | undefined }> {
	const result = await executeShell({ command: `{ ${command}\n} >out 2>/dev/null`, cwd: dir }, () => {});
	return { output: await fs.readFile(path.join(dir, "out")), exitCode: result.exitCode };
}

describe("builtin grep -i: a range beside a back-reference", () => {
	// GNU counts 0 on each of these lines in C, and the third column in
	// C.UTF-8.
	const rows: [range: string, input: string, utf8Count: number][] = [
		["a-Z", "a", 1],
		["a-Z", "A", 1],
		["a-Z", "b", 1],
		["a-Z", "B", 1],
		["a-Z", "Z", 1],
		["a-Z", "_", 0],
		["a-Z", "5", 0],
		["a-Z", "@", 0],
		["a-A", "a", 1],
		["a-A", "A", 1],
		["a-A", "b", 0],
		["a-A", "B", 0],
		["a-A", "Z", 0],
		["a-A", "_", 0],
		["a-A", "5", 0],
		["a-A", "@", 0],
		["A-z", "_", 0],
		["A-a", "b", 0],
		["A-a", "B", 0],
		["A-a", "Z", 0],
		["A-a", "_", 0],
		["0-a", "b", 0],
		["0-a", "B", 0],
		["0-a", "Z", 0],
		["0-a", "_", 0],
	];
	for (const locale of ["C", "C.UTF-8"]) {
		it.each(rows)(`${locale} [%s] on %s`, async (range, input, utf8Count) => {
			const count = locale === "C" ? 0 : utf8Count;
			const command = String.raw`printf '${input}\n' | LC_ALL=${locale} grep -ic '\(x\)\1\|[${range}]'`;
			expect(await run(command)).toEqual({ output: Buffer.from(`${count}\n`), exitCode: count === 0 ? 1 : 0 });
		});
	}
});

const collation = Buffer.from("grep: Invalid collation character\n");

async function answer(command: string): Promise<{ exitCode: number | undefined; output: Buffer; error: Buffer }> {
	const result = await executeShell({ command: `{ ${command}\n} >out 2>err`, cwd: dir }, () => {});
	return {
		exitCode: result.exitCode,
		output: await fs.readFile(path.join(dir, "out")),
		error: await fs.readFile(path.join(dir, "err")),
	};
}

describe("builtin grep -E: the diagnostic for a non-ASCII back-reference range in C.UTF-8", () => {
	for (const flags of ["-Ec", "-Eic"]) {
		it(`${flags} [É-é]`, async () => {
			const command = String.raw`printf 'b\n' | LC_ALL=C.UTF-8 grep ${flags} $'(x)\\1|[\303\211-\303\251]'`;
			expect(await answer(command)).toEqual({ exitCode: 2, output: Buffer.alloc(0), error: collation });
		});
	}
});

describe("builtin grep: a non-ASCII range after a leading ] beside a back-reference in C.UTF-8", () => {
	// GNU refuses each with exit 2 (Invalid collation character), as it
	// refuses [É-é].
	const brackets = [
		String.raw`[]\303\211-\303\251]`,
		String.raw`[^]\303\211-\303\251]`,
		String.raw`[]a-z\303\251-\303\274]`,
	];
	const forms: [flags: string, prefix: string][] = [
		["-c", String.raw`\\(x\\)\\1\\|`],
		["-ic", String.raw`\\(x\\)\\1\\|`],
		["-Ec", String.raw`(x)\\1|`],
		["-Eic", String.raw`(x)\\1|`],
	];
	for (const [flags, prefix] of forms) {
		it.each(brackets)(`${flags} %s`, async bracket => {
			const command = String.raw`printf 'b\n' | LC_ALL=C.UTF-8 grep ${flags} $'${prefix}${bracket}'`;
			expect(await answer(command)).toEqual({ exitCode: 2, output: Buffer.alloc(0), error: collation });
		});
	}
});

describe("builtin grep: a non-ASCII range in another pattern beside a back-reference in C.UTF-8", () => {
	// GNU refuses the set with exit 2 (Invalid collation character), with the
	// back-reference first or second, given with -e or in a file; for a file
	// GNU also names the file and line.
	const sets: [flags: string, first: string, second: string][] = [
		["-c", String.raw`\\(x\\)\\1`, String.raw`[\303\211-\303\251]`],
		["-c", String.raw`[\303\211-\303\251]`, String.raw`\\(x\\)\\1`],
		["-Ec", String.raw`(x)\\1`, String.raw`[\303\211-\303\251]`],
		["-Ec", String.raw`[\303\211-\303\251]`, String.raw`(x)\\1`],
	];
	it.each(sets)("%s -e %s -e %s", async (flags, first, second) => {
		const command = String.raw`printf 'b\n' | LC_ALL=C.UTF-8 grep ${flags} -e $'${first}' -e $'${second}'`;
		expect(await answer(command)).toEqual({ exitCode: 2, output: Buffer.alloc(0), error: collation });
	});
	it.each(sets)("%s -f with %s and %s", async (flags, first, second) => {
		const write = String.raw`printf '%s\n' $'${first}' $'${second}' >patterns`;
		const { exitCode, output } = await answer(`${write} && printf 'b\\n' | LC_ALL=C.UTF-8 grep ${flags} -f patterns`);
		expect({ exitCode, output }).toEqual({ exitCode: 2, output: Buffer.alloc(0) });
	});
});

describe("builtin grep -i: the first diagnostic of a refused back-reference search in C.UTF-8", () => {
	// GNU reports each refused pattern in turn and, within a pattern, its first
	// refused bracket expression from the left: Invalid collation character for
	// [É-é], Invalid range end for [Z-a] and [z-a] under -i. The builtin reports
	// one diagnostic; each row holds the first that GNU prints.
	const rows: [args: string, first: string][] = [
		[String.raw`-ic -e $'\\(x\\)\\1\\|[\303\211-\303\251]' -e '[Z-a]'`, "Invalid collation character"],
		[String.raw`-Eic -e $'(x)\\1|[\303\211-\303\251]' -e '[Z-a]'`, "Invalid collation character"],
		[String.raw`-ic $'\\(x\\)\\1\\|[z-a][\303\211-\303\251]'`, "Invalid range end"],
		[String.raw`-Eic $'(x)\\1|[z-a][\303\211-\303\251]'`, "Invalid range end"],
	];
	it.each(rows)("grep %s", async (args, first) => {
		const { exitCode, output, error } = await answer(`printf 'b\\n' | LC_ALL=C.UTF-8 grep ${args}`);
		expect({ exitCode, output, error }).toEqual({
			exitCode: 2,
			output: Buffer.alloc(0),
			error: Buffer.from(`grep: ${first}\n`),
		});
	});
});

describe("builtin grep -i: a negated list of backwards ranges beside a back-reference in C", () => {
	// Under -i in C, GNU counts these lines as [^A-Z] and [^A] would.
	const rows: [list: string, input: string, count: number][] = [
		["^a-Z", "a", 0],
		["^a-Z", "Z", 0],
		["^a-Z", "_", 1],
		["^a-Z", "5", 1],
		["^a-A", "a", 0],
		["^a-A", "A", 0],
		["^a-A", "b", 1],
		["^a-A", "_", 1],
	];
	const forms: [flags: string, prefix: string][] = [
		["-ic", String.raw`\(q\)\1\|`],
		["-Eic", String.raw`(q)\1|`],
	];
	for (const [flags, prefix] of forms) {
		it.each(rows)(`${flags} [%s] on %s`, async (list, input, count) => {
			const command = String.raw`printf '${input}\n' | LC_ALL=C grep ${flags} '${prefix}[${list}]'`;
			expect(await run(command)).toEqual({ output: Buffer.from(`${count}\n`), exitCode: count === 0 ? 1 : 0 });
		});
	}
});

describe("builtin grep -i: the range gate beside a back-reference in C", () => {
	// GNU: with [a-Z], -o prints every match on a line the gate admits, -x
	// applies to the gate, and a pattern with no back-reference shares the
	// reading.
	it("-io on qqb", async () => {
		const command = String.raw`printf 'qqb\n' | LC_ALL=C grep -io -e '\(q\)\1\|[a-Z]'`;
		expect(await run(command)).toEqual({ output: Buffer.from("qq\nb\n"), exitCode: 0 });
	});
	it("-ixc with [a-Z]\\+ on bqq", async () => {
		const command = String.raw`printf 'bqq\n' | LC_ALL=C grep -ixc -e '\(q\)\1\|[a-Z]\+'`;
		expect(await run(command)).toEqual({ output: Buffer.from("0\n"), exitCode: 1 });
	});
	it("-ic with a separate [A-z] on _", async () => {
		const command = String.raw`printf '_\n' | LC_ALL=C grep -ic -e '[A-z]' -e '\(q\)\1'`;
		expect(await run(command)).toEqual({ output: Buffer.from("0\n"), exitCode: 1 });
	});
});

describe("builtin grep: a literal-backslash bracket before a back-reference in C.UTF-8", () => {
	// GNU closes [\] at its first ] and refuses the later non-ASCII range.
	const forms: [flags: string, pattern: string][] = [
		["-c", String.raw`\\(x\\)[\\]\\1\\|[\303\211-\303\251]`],
		["-ic", String.raw`\\(x\\)[\\]\\1\\|[\303\211-\303\251]`],
		["-Ec", String.raw`(x)[\\]\\1|[\303\211-\303\251]`],
		["-Eic", String.raw`(x)[\\]\\1|[\303\211-\303\251]`],
	];
	for (const [flags, pattern] of forms) {
		it(flags, async () => {
			const command = String.raw`printf '%s\n' $'\303\251' | LC_ALL=C.UTF-8 grep ${flags} $'${pattern}'`;
			expect(await answer(command)).toEqual({ exitCode: 2, output: Buffer.alloc(0), error: collation });
		});
	}
});

describe("builtin grep: a backslash and digit inside a bracket are not a back-reference", () => {
	// These ordinary searches retain their measured counts in C.UTF-8.
	const forms: [flags: string, pattern: string][] = [
		["-c", String.raw`x\\|[\\1]\\|[\303\211-\303\251]`],
		["-ic", String.raw`x\\|[\\1]\\|[\303\211-\303\251]`],
		["-Ec", String.raw`x|[\\1]|[\303\211-\303\251]`],
		["-Eic", String.raw`x|[\\1]|[\303\211-\303\251]`],
	];
	for (const [flags, pattern] of forms) {
		it.each([String.raw`\303\251`, "1"])(`${flags} on %s`, async input => {
			const command = String.raw`printf '%s\n' $'${input}' | LC_ALL=C.UTF-8 grep ${flags} $'${pattern}'`;
			expect(await answer(command)).toEqual({ exitCode: 0, output: Buffer.from("1\n"), error: Buffer.alloc(0) });
		});
	}
});

describe("builtin grep: capture numbers after verbatim bracket members", () => {
	// GNU grep 3.11 gave each answer twice. The unavailable locale exercises
	// verbatim ERE brackets; C and C.UTF-8 exercise normalized brackets.
	// Bracket parentheses and a bracket's digit escape must not shift \2.
	const rows: [pattern: string, input: string, count: number][] = [
		[String.raw`[]()](a)\1(b)\2`, "]aabb", 1],
		[String.raw`[]()](a)\1(b)\2`, "]aaba", 0],
		[String.raw`[^]()](a)\1(b)\2`, "xaabb", 1],
		[String.raw`(a)\1[\1](b)\2`, "aa1bb", 1],
		[String.raw`(a)\1[\1](b)\2`, String.raw`aa\bb`, 1],
		[String.raw`(a)\1[\1](b)\2`, "aaabb", 0],
	];
	for (const locale of ["C", "C.UTF-8", "zz_ZZ.ISO-8859-1"]) {
		it.each(rows)(`${locale} %s on %s`, async (pattern, input, count) => {
			const command = String.raw`printf '%s\n' '${input}' | LC_ALL=${locale} grep -Ec '${pattern}'`;
			expect(await answer(command)).toEqual({
				exitCode: count === 0 ? 1 : 0,
				output: Buffer.from(`${count}\n`),
				error: Buffer.alloc(0),
			});
		});
	}
});
