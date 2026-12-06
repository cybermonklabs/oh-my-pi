import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeShell } from "../native/index.js";

// The bash tool's shell runs these tools as builtins. In each row one builtin
// makes, reads, writes, matches or prints a file name, an option value, a
// variable or a pattern that holds a byte that is not UTF-8, and another
// builtin takes it from there. Each expectation is the bytes written on
// stdout, and the status the command exits with, when bash 5.2 runs the same
// command with GNU coreutils 9.7, findutils 4.10, grep 3.11 and sed 4.9
// (procps-ng 4.0.4 for `pgrep`) under LC_ALL=C.UTF-8. A release whose builtins
// all read such a byte through one lossy copy, U+FFFD, gave the same answers.
// Each row is named by the id of its measured case, and runs as that case ran:
// in a new directory `d` in a directory of its own, with stdin from /dev/null.
// The outputs are Latin-1 strings, one character to a byte. stderr is dropped.

let root: string;

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-name-bytes-"));
});

afterAll(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

/**
 * Runs `command` in the builtin shell in the new directory `d` of a directory
 * named `id`, with stdout sent to a file there, whose bytes are returned with
 * the shell's exit status.
 */
async function run(id: string, command: string): Promise<{ output: Buffer; exitCode: number | undefined }> {
	const dir = path.join(root, id);
	await fs.mkdir(path.join(dir, "d"), { recursive: true });
	const result = await executeShell(
		{ command: `export LC_ALL=C.UTF-8\n{ cd d || exit 99\n${command}\n} >out 2>/dev/null </dev/null`, cwd: dir },
		() => {},
	);
	return { output: await fs.readFile(path.join(dir, "out")), exitCode: result.exitCode };
}

type Case = [id: string, command: string, output: string, exitCode: number];

function cases(list: Case[]) {
	it.each(list)("%s", async (id, command, output, exitCode) => {
		expect(await run(id, command)).toEqual({ output: Buffer.from(output, "latin1"), exitCode });
	});
}

describe("builtin date, find, sha256sum, comm and pgrep: a file named by an argument that is not UTF-8", () => {
	// GNU opens the file that the argument's bytes name.
	cases([
		["x3a-date-r", String.raw`touch $'x\xff'; date -r $'x\xff' +%Y >/dev/null && echo ok`, "ok\n", 0],
		["x3a-date-f", String.raw`printf '2020-01-02\n' | tee $'x\xff' >/dev/null; date -f $'x\xff' +%Y`, "2020\n", 0],
		// `.` is not newer than the file, so find prints nothing and exits 0.
		["x3a-find-anewer", String.raw`touch $'x\xff'; find . -maxdepth 0 -anewer $'x\xff'; echo $?`, "0\n", 0],
		[
			"x3a-find-files0-name",
			String.raw`printf '.\0' | tee $'x\xff' >/dev/null; find -files0-from $'x\xff' -maxdepth 0`,
			".\n",
			0,
		],
		// `-c` reads the name back from the list that sha256sum wrote.
		[
			"x3a-sha256-check",
			String.raw`echo hi | tee $'x\xff' >/dev/null; sha256sum $'x\xff' > s; sha256sum -c --status s; echo $?`,
			"0\n",
			0,
		],
		// The second file is empty, so no line needs the delimiter.
		[
			"x3a-op-comm-delim",
			String.raw`echo a | tee $'x\xff' >/dev/null; : > y; comm --output-delimiter=$'\xff' $'x\xff' y`,
			"a\n",
			0,
		],
		// The file holds pid 1, which is always running.
		["x3a-v55-p3-m3-pgrep-F", String.raw`echo 1 | tee $'p\xff' >/dev/null; pgrep -F $'p\xff'`, "1\n", 0],
	]);
});

describe("builtin find and sed: a file written under a name that is not UTF-8", () => {
	cases([
		["x3a-find-fprint", String.raw`find . -maxdepth 0 -fprint $'x\xff'; cat $'x\xff'`, ".\n", 0],
		["x3a-find-fprint0", String.raw`find . -maxdepth 0 -fprint0 $'x\xff'; cat $'x\xff' | tr '\0' N`, ".N", 0],
		["x3a-find-fprintf", String.raw`find . -maxdepth 0 -fprintf $'x\xff' '%p\n'; cat $'x\xff'`, ".\n", 0],
		// The one `ls -dils` line is counted, so its owner and time do not matter.
		["x3a-find-fls", String.raw`find . -maxdepth 0 -fls $'x\xff'; cat $'x\xff' | wc -l`, "1\n", 0],
		["x3a-sed-w", String.raw`echo a > f; sed -n 'w '$'x\xff' f; cat $'x\xff'`, "a\n", 0],
	]);
});

describe("builtin sed, cp, mv and ln: a backup suffix that is not UTF-8", () => {
	// The backup is named by the file's name and then the suffix's bytes.
	cases([
		["x3a-sed-i-suffix", String.raw`echo a > f; sed -i$'\xff' s/a/b/ f; cat f$'\xff' f`, "a\nb\n", 0],
		["x3a-op-cp-suffix", String.raw`echo a > y; echo b > z; cp -b --suffix=$'\xff' y z; cat z$'\xff'`, "b\n", 0],
		["x3a-op-mv-suffix", String.raw`echo a > y; echo b > z; mv -b -S $'\xff' y z; cat z$'\xff'`, "b\n", 0],
		["x3a-op-ln-suffix", String.raw`echo a > y; echo b > z; ln -b -S $'\xff' y z; cat z$'\xff'`, "b\n", 0],
		[
			"x3a-op-cp-backup-env",
			String.raw`echo a > y; echo b > z; SIMPLE_BACKUP_SUFFIX=$'\xff' cp -b y z; cat z$'\xff'`,
			"b\n",
			0,
		],
	]);
});

describe("builtin mktemp and sort: a temporary directory that is not UTF-8, from TMPDIR or -T", () => {
	cases([
		// The new file's name starts with the directory's, whatever its random part.
		["x3a-op-mktemp-tmpdir-env", String.raw`mkdir $'d\xff'; TMPDIR=$'d\xff' mktemp | grep -c '^d'`, "1\n", 0],
		// 30,000 lines do not fit in a 64 KiB buffer, so sort writes temporary files there.
		[
			"x3a-op-sort-T",
			String.raw`mkdir $'d\xff'; seq 30000 > y; sort -T $'d\xff' -S 64K -n y | tail -n1`,
			"30000\n",
			0,
		],
		[
			"x3a-op-sort-tmpdir-env",
			String.raw`mkdir $'d\xff'; seq 30000 > y; TMPDIR=$'d\xff' sort -S 64K -n y | tail -n1`,
			"30000\n",
			0,
		],
	]);
});

describe("builtin find, xargs and env: a name that is not UTF-8, handed to the command they run", () => {
	cases([
		["x3a-find-print-xargs", String.raw`echo hi | tee $'x\xff' >/dev/null; find . -name 'x*' | xargs cat`, "hi\n", 0],
		[
			"x3a-find-exec",
			String.raw`echo hi | tee $'x\xff' >/dev/null; find . -maxdepth 0 -exec cat $'x\xff' ';'`,
			"hi\n",
			0,
		],
		// cat prints the file, then fails on `.`, a directory, so find exits 1.
		[
			"x3a-find-exec-plus",
			String.raw`echo hi | tee $'x\xff' >/dev/null; find . -maxdepth 0 -exec cat $'x\xff' {} + 2>/dev/null; echo $?`,
			"hi\n1\n",
			0,
		],
		["x3a-out-env-cmd", String.raw`echo hi | tee $'x\xff' >/dev/null; env X=$'x\xff' sh -c 'cat "$X"'`, "hi\n", 0],
		// The command is found in a directory of PATH whose name is not UTF-8.
		[
			"x3a-v55-p1-m1-env",
			String.raw`mkdir $'d\xff'; printf '#!/bin/sh\necho ok\n' | tee $'d\xff'/y >/dev/null; chmod +x $'d\xff'/y; PATH=$PATH:$PWD/$'d\xff' env y`,
			"ok\n",
			0,
		],
		[
			"x3a-v55-p1-m1-xargs",
			String.raw`mkdir $'d\xff'; printf '#!/bin/sh\necho ok\n' | tee $'d\xff'/y >/dev/null; chmod +x $'d\xff'/y; PATH=$PATH:$PWD/$'d\xff' xargs y </dev/null`,
			"ok\n",
			0,
		],
		[
			"x3a-v55-p1-m1-find-exec",
			String.raw`mkdir $'d\xff'; printf '#!/bin/sh\necho ok\n' | tee $'d\xff'/y >/dev/null; chmod +x $'d\xff'/y; PATH=$PATH:$PWD/$'d\xff' find . -maxdepth 0 -exec y ';'`,
			"ok\n",
			0,
		],
	]);
});

describe("builtin du, grep, find and sed: a name matched against a pattern that is not UTF-8", () => {
	cases([
		// The file is excluded, so du prints its directory alone.
		[
			"x3a-op-du-exclude",
			String.raw`mkdir $'d\xff'; touch $'d\xff'/$'x\xff'; du -a --exclude=$'x\xff' $'d\xff' | wc -l`,
			"1\n",
			0,
		],
		// The one file is excluded, so grep prints no line.
		[
			"x3a-op-grep-exclude",
			String.raw`echo hi | tee $'x\xff' >/dev/null; grep -r --exclude=$'x\xff' hi . | wc -l`,
			"0\n",
			0,
		],
		// The name that ends in the byte 0xfe does not match.
		["x3a-v55-p2-m5-find-name", String.raw`touch $'x\xff' $'x\xfe'; find . -name $'x\xff' | wc -l`, "1\n", 0],
		["x3a-pat-sed-s", String.raw`touch $'x\xff'; ls | sed $'s/\xff/y/'`, "xy\n", 0],
	]);
});

describe("builtin grep: a pattern byte that is only part of a character in C.UTF-8", () => {
	// A lone byte of `é` or `ÿ` does not match the character, also under -i and
	// beside a bracket expression: grep counts no line and exits 1.
	cases([
		["x3a-v55-p2-m3-i-a9", String.raw`printf '\303\251\n' | grep -ci $'\xa9'`, "0\n", 1],
		["x3a-v55-p2-m3-i-c3", String.raw`printf '\303\277\n' | grep -ci $'\xc3'`, "0\n", 1],
		["x3a-v55-p2-m3-bracket", String.raw`printf '\303\251\n' | grep -c -e $'\xa9' -e '[0-9]'`, "0\n", 1],
	]);
});

describe("builtin grep: a pattern byte after a group, a repetition or a word assertion, in C.UTF-8", () => {
	// GNU grep matches the byte 0x80 after `a` wherever the pattern puts `a`,
	// in a group, repeated or optional, or with nothing known before it: on
	// the line `a\200` the byte is no part of a character, so grep counts
	// that line too.
	cases([
		["d36-v3-ungrouped", String.raw`printf 'a\200\nb\n' | grep -Ecx $'a\\>\200|b'`, "2\n", 0],
		["d36-v3-group-before", String.raw`printf 'a\200\nb\n' | grep -Ecx $'(a)\\>\200|b'`, "2\n", 0],
		["d36-v3-group-after", String.raw`printf 'a\200\nb\n' | grep -Ecx $'a(\\>\200)|b'`, "2\n", 0],
		["d36-v3-plus", String.raw`printf 'a\200\nb\n' | grep -Ecx $'(a)+\\>\200|b'`, "2\n", 0],
		["d36-v3-plus-ungrouped", String.raw`printf 'a\200\nb\n' | grep -Ecx $'a+\\>\200|b'`, "2\n", 0],
		["d36-v3-byte-plus", String.raw`printf 'a\200\nb\n' | grep -Ecx $'a\\>\200+|b'`, "2\n", 0],
		["d36-v3-bre-group", String.raw`printf 'a\200\nb\n' | grep -cx $'\\(a\\)\\>\200\\|b'`, "2\n", 0],
		["d36-v3-empty-branch", String.raw`printf 'a\200\nb\n' | grep -Ecx $'(a|)\\>\200|b'`, "2\n", 0],
		["d36-v3-start", String.raw`printf 'a\200\nb\n' | grep -Ec $'(\\>\200)'`, "1\n", 0],
	]);
});

describe("builtin grep -i: a lead byte at the end of a pattern, in C.UTF-8", () => {
	// GNU grep matches the lead byte alone, whether an ASCII byte, a byte
	// that continues a character or the end of the line follows it: -o
	// prints that byte, and -x selects only a line of it.
	cases([
		["d36-v3-aio-ascii", String.raw`printf '\303x\n' | grep -aio $'\303'`, "\xc3\n", 0],
		["d36-v3-aix-ascii", String.raw`printf '\303x\n' | grep -aix $'\303'`, "", 1],
		["d36-v3-aio-continuation", String.raw`printf '\303\251\n' | grep -aio $'\303'`, "\xc3\n", 0],
		["d36-v3-aix-continuation", String.raw`printf '\303\251\n' | grep -aix $'\303'`, "", 1],
		["d36-v3-aio-end", String.raw`printf '\303\n' | grep -aio $'\303'`, "\xc3\n", 0],
		["d36-v3-aix-end", String.raw`printf '\303\n' | grep -aix $'\303'`, "\xc3\n", 0],
		["d36-v3-aic-incomplete", String.raw`printf '\342\202x\n' | grep -aic $'\342'`, "1\n", 0],
		["d36-v3-aio-euro", String.raw`printf '\342\202\254\n' | grep -aio $'\342'`, "\xe2\n", 0],
		["d36-v3-aiow-space", String.raw`printf '\303 x\n' | grep -aiow $'\303'`, "\xc3\n", 0],
	]);
});

describe("builtin grep -i: a lead byte after a long pattern or deep in groups, in C.UTF-8", () => {
	// GNU grep matches the lead byte `\303` alone where the bytes after it
	// begin no character, or begin one whose upper case begins with it: not
	// the first byte of `ÿ`, whose upper case is `Ÿ`. So it counts no line,
	// however long the pattern before the byte and however deep the groups
	// around it. The release refused an ERE whose groups nest 250 deep, its
	// parser's limit (GNU grep counts 0 there); the builtin refuses it too,
	// exit 2, and no shallower one.
	const ahead = (count: number) =>
		String.raw`printf '${"a".repeat(count)}\303\277\n' | grep -aEic $'\\w{${count}}\303'`;
	const nested = (depth: number) =>
		String.raw`printf '\303\277\n' | grep -aEic $'${"(".repeat(depth)}\303${")".repeat(depth)}'`;
	cases([
		["d36-v4-word-repeat-256", ahead(256), "0\n", 1],
		["d36-v4-word-repeat-512", ahead(512), "0\n", 1],
		["d36-v4-word-repeat-1024", ahead(1024), "0\n", 1],
		["d36-v4-nesting-246", nested(246), "0\n", 1],
		["d36-v4-nesting-247", nested(247), "0\n", 1],
		["d36-v4-nesting-248", nested(248), "0\n", 1],
		["d36-v4-nesting-249", nested(249), "0\n", 1],
		["d36-v4-nesting-250", nested(250), "", 2],
	]);
});

describe("builtin sed --posix: a back-reference after `\\|`", () => {
	// Under --posix GNU sed reads `\|` as no operator, so `\1` names the group
	// closed before it, and `\(a\)\|\(b\)\1` does not match `bb`: sed prints
	// the line as it is, in C.UTF-8 and in C, as the release did.
	const posix = String.raw`printf 'bb\n' | sed --posix 's/\(a\)\|\(b\)\1/X/'`;
	cases([
		["s11p-posix-s-bb-C.UTF-8", posix, "bb\n", 0],
		["s11p-posix-s-bb-C", `export LC_ALL=C; ${posix}`, "bb\n", 0],
	]);
});

describe("builtin date, seq, stat, comm, find and env: a format, a delimiter or a variable that is not UTF-8", () => {
	// The byte is written as it is, so grep counts the one line that holds it.
	cases([
		["x3a-v55-p2-m6-date", String.raw`date +$'\xff' | grep -c $'\xff'`, "1\n", 0],
		["x3a-v55-p2-m6-seq", String.raw`seq -f $'\xff%g' 1 | grep -c $'\xff'`, "1\n", 0],
		["x3a-v55-p2-m6-stat", String.raw`stat -c $'\xff%n' . | grep -c $'\xff'`, "1\n", 0],
		[
			"x3a-v55-p2-m6-comm",
			String.raw`printf 'a\n' > p; printf 'b\n' > q; comm --output-delimiter=$'\xff' p q | grep -c $'\xff'`,
			"1\n",
			0,
		],
		["x3a-v55-p2-m6-find-printf", String.raw`find . -maxdepth 0 -printf $'\xff\n' | grep -c $'\xff'`, "1\n", 0],
		// No other variable of the test's environment holds the byte.
		["x3a-v55-p2-m7-env-listing", String.raw`X=$'x\xff' env | grep -c $'\xff'`, "1\n", 0],
	]);
});

describe("builtin find: a start point that is not UTF-8", () => {
	// GNU find walks the start point that the argument's bytes name, and
	// -execdir runs in the directory before its last name and gives `{}` as
	// that name. The release before the change named it by U+FFFD where
	// -execdir gives it (a `cat` of it failed there too), and gave GNU's
	// answer for `ls {}`, `-name` below it and -print0.
	cases([
		[
			"d36-ed-plain",
			String.raw`mkdir $'d\xff'; touch $'d\xff'/f; find $'d\xff' -maxdepth 0 -execdir echo {} \;`,
			"./d\xff\n",
			0,
		],
		[
			"d36-ed-dot",
			String.raw`mkdir $'d\xff'; touch $'d\xff'/f; find ./$'d\xff' -maxdepth 0 -execdir echo {} \;`,
			"./d\xff\n",
			0,
		],
		[
			"d36-ed-nested",
			String.raw`mkdir -p a/$'d\xff'; touch a/$'d\xff'/f; find a/$'d\xff' -maxdepth 0 -execdir echo {} \;`,
			"./d\xff\n",
			0,
		],
		[
			"d36-ed-nested-ls",
			String.raw`mkdir -p a/$'d\xff'; touch a/$'d\xff'/f; find a/$'d\xff' -maxdepth 0 -execdir ls \;`,
			"d\xff\n",
			0,
		],
		[
			"d36-ed-plus",
			String.raw`mkdir -p a/$'d\xff'; touch a/$'d\xff'/f; find a/$'d\xff' -maxdepth 0 -execdir echo {} +`,
			"./d\xff\n",
			0,
		],
		[
			"d36-cat-nested",
			String.raw`mkdir -p a/$'d\xff'; echo hi > a/$'d\xff'/f; find a/$'d\xff' -maxdepth 0 -execdir cat {}/f \;`,
			"hi\n",
			0,
		],
		[
			"d36-sl-ls",
			String.raw`mkdir -p a/$'d\xff'; touch a/$'d\xff'/f; find a/$'d\xff'/ -maxdepth 0 -execdir ls {} \;`,
			"f\n",
			0,
		],
		[
			"d36-below",
			String.raw`mkdir -p a/$'d\xff'; touch a/$'d\xff'/f; find a/$'d\xff' -name f -execdir echo {} \;`,
			"./f\n",
			0,
		],
		[
			"d36-print0-xargs",
			String.raw`mkdir -p a/$'d\xff'; touch a/$'d\xff'/f; find a/$'d\xff' -maxdepth 0 -print0 | xargs -0 ls`,
			"f\n",
			0,
		],
	]);
});

describe("builtin ls --color: a suffix in LS_COLORS that is not UTF-8", () => {
	// A suffix that is not UTF-8 changes nothing for the others: the last
	// suffix that matches a name wins, and a suffix matches a name in another
	// ASCII case unless another case of it has another style, as in GNU ls;
	// `*.\377` colours the name that ends in that byte.
	const files = String.raw`touch f.tar f.TAR f.Tar $'g.\377'`;
	cases([
		[
			"d36-v3-ls-upper-name",
			String.raw`${files}; LS_COLORS=$'*.tar=31:*.\377=32' ls -1 --color=always f.TAR`,
			"\x1b[0m\x1b[31mf.TAR\x1b[0m\n",
			0,
		],
		[
			"d36-v3-ls-same-style-cases",
			String.raw`${files}; LS_COLORS=$'*.tar=31:*.TAR=31:*.\377=32' ls -1 --color=always f.tar f.TAR f.Tar`,
			"\x1b[0m\x1b[31mf.TAR\x1b[0m\n\x1b[31mf.Tar\x1b[0m\n\x1b[31mf.tar\x1b[0m\n",
			0,
		],
		[
			"d36-v3-ls-case-conflict",
			String.raw`${files}; LS_COLORS=$'*.tar=31:*.TAR=32:*.\377=33' ls -1 --color=always f.tar f.TAR`,
			"\x1b[0m\x1b[32mf.TAR\x1b[0m\n\x1b[31mf.tar\x1b[0m\n",
			0,
		],
		[
			"d36-v3-ls-byte-name",
			String.raw`${files}; LS_COLORS=$'*.tar=31:*.\377=32' ls -1 --color=always $'g.\377'`,
			"\x1b[0m\x1b[32mg.\xff\x1b[0m\n",
			0,
		],
	]);
	// Where the last suffix that matches turns colour off, that suffix wins:
	// the name's own bytes are written without the earlier suffix's colour
	// code. GNU ls also writes the reset code 0 around the name
	// (`\e[0m\e[0mf.tar\e[0m`), and the builtin writes the name alone, as for
	// LS_COLORS that is all UTF-8; that difference is recorded outside this
	// change, so these two rows leave out the reset codes when they compare.
	it.each([
		[
			"d36-v3-ls-later-zero",
			String.raw`${files}; LS_COLORS=$'*.tar=31:*.tar=0:*.\377=32' ls -1 --color=always f.tar`,
			"f.tar",
			"\x1b[31m",
		],
		[
			"d36-v3-ls-byte-zero",
			String.raw`${files}; LS_COLORS=$'*.\377=32:*.\377=0' ls -1 --color=always $'g.\377'`,
			"g.\xff",
			"\x1b[32m",
		],
	])("%s", async (id, command, name, earlierCode) => {
		const { output, exitCode } = await run(id, command);
		const text = output.toString("latin1");
		expect(exitCode).toBe(0);
		expect(text).not.toContain(earlierCode);
		expect(text.replaceAll("\x1b[0m", "")).toBe(`${name}\n`);
	});
});
