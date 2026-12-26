/**
 * Run one row of `../fixtures/fifo-nested.test.ts` in a nested `bun test` of its own.
 *
 * Those rows need BOTH a runner and a process to themselves: `spyOn` is the runner's, and a
 * module namespace binding (`fs.openSync`, `fs.fstatSync`) cannot be replaced without it, while
 * what they exercise moves fd 2 or can block a synchronous syscall and would take the parent
 * runner with it. A nested runner is both at once.
 *
 * FD 2 OF THE CHILD IS A FILE, not a pipe: the stderr guard saves the current fd 2 by opening
 * `/dev/fd/2`, which Linux refuses for a socket, and a piped child stderr is one here — a child
 * given a pipe reports the guard inert for a reason that has nothing to do with the row.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const NESTED_FILE = path.join(import.meta.dir, "..", "fixtures", "fifo-nested.test.ts");
/** Each row is a handful of syscalls; this bound separates a blocked one from a slow machine. */
const NESTED_TIMEOUT_MS = 30_000;

/**
 * Whether the rows of the nested file whose names contain `pattern` all passed. A child the
 * bound killed, one that matched no row, and one that failed all answer `false`; the reason is
 * printed, since a caller only sees the boolean.
 */
export function runNested(pattern: string): boolean {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "fifo-nested-run-"));
	const errPath = path.join(work, "stderr.log");
	const errFd = fs.openSync(errPath, "a");
	try {
		const proc = Bun.spawnSync(
			[process.execPath, "test", "--timeout", "20000", NESTED_FILE, "--test-name-pattern", pattern],
			{
				cwd: path.resolve(import.meta.dir, "..", ".."),
				env: { ...Bun.env, FIFO_NESTED_ROWS: "1", TMPDIR: work },
				stdout: "pipe",
				stderr: errFd,
				timeout: NESTED_TIMEOUT_MS,
			},
		);
		const stdout = proc.stdout.toString();
		const stderr = fs.readFileSync(errPath, "utf8");
		// A child the bound killed has no exit code of its own. Bun leaves `signalCode` UNSET on
		// a normal exit rather than null, so the exit code is what tells the two apart. The
		// nested runner prints its summary on stderr, which is the file above.
		if (proc.exitCode === null) {
			console.error(`nested row ${pattern}: blocked, killed at ${NESTED_TIMEOUT_MS} ms\n${stderr}`);
			return false;
		}
		// A pattern that matched nothing exits 0 with no row run: an empty set is not a pass.
		if (!/ (\d+) pass/.test(stderr) || / 0 pass/.test(stderr)) {
			console.error(`nested row ${pattern}: no row ran\n${stderr}`);
			return false;
		}
		if (proc.exitCode !== 0) {
			console.error(`nested row ${pattern}: exited ${proc.exitCode}\n${stderr}\n${stdout}`);
			return false;
		}
		return true;
	} finally {
		fs.closeSync(errFd);
		fs.rmSync(work, { recursive: true, force: true });
	}
}
