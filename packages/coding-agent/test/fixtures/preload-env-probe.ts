/**
 * Run as `bun test <this file>` by `test/preload-env.test.ts`. Prints which of the variables named in
 * `PRELOAD_PROBE_NAMES` this test process sees (`test`), which an ordinary Bun child it starts without an `env` sees
 * (`child`), and which a Bun child that loads no env file sees (`passedOn`): Bun gives a child started without an
 * `env` the environment the test process started with, which native code reads too, and a Bun child also loads the
 * env files of its directory itself. Names only, never values. With `PRELOAD_PROBE_KILL` set to a signal name, the
 * run then sends that signal to itself.
 */
import { test } from "bun:test";

const REPORT_SEEN =
	"const names = (process.env.PRELOAD_PROBE_NAMES ?? '').split(',').filter(Boolean);" +
	"console.log(JSON.stringify(names.filter(name => process.env[name] !== undefined)));";

function childSees(args: string[]): string[] {
	return JSON.parse(Bun.spawnSync([process.execPath, ...args, "-e", REPORT_SEEN]).stdout.toString());
}

test("reports the named variables this test process and its children see", () => {
	const names = (process.env.PRELOAD_PROBE_NAMES ?? "").split(",").filter(Boolean);
	const seen = {
		test: names.filter(name => process.env[name] !== undefined || Bun.env[name] !== undefined),
		child: childSees([]),
		passedOn: childSees(["--no-env-file"]),
	};
	console.log(`PRELOAD_PROBE ${JSON.stringify(seen)}`);
	const signal = process.env.PRELOAD_PROBE_KILL;
	if (signal) process.kill(process.pid, signal as NodeJS.Signals);
});
