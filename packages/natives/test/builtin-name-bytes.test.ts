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
