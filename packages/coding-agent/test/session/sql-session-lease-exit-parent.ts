/**
 * The process that starts `sql-session-lease-exit-child.ts` in `sql-session-lease-exit.test.ts`'s parent-death row,
 * so that the test can kill it with SIGKILL and watch what the child does. It starts the child as that test does
 * (stdin a pipe this process holds and never writes to) with this process's own stdout and stderr, prints
 * `child <pid>`, and then waits. argv[2] is the child's JSON argument. It ends when its own stdin ends, so that it
 * does not outlive the test either.
 */
import * as path from "node:path";

const child = Bun.spawn(
	[process.execPath, path.join(import.meta.dir, "sql-session-lease-exit-child.ts"), process.argv[2] ?? "{}"],
	{
		stdin: "pipe",
		stdout: "inherit",
		stderr: "inherit",
	},
);
process.stdout.write(`child ${child.pid}\n`);
await Bun.stdin.text();
process.exit(0);
