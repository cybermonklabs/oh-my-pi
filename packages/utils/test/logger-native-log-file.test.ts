import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The addon's own log record (the PTY descriptor warning) goes to the part omp's logger writes: under a named
// profile, under an explicit config root, and after a size rotation, not to `~/.omp/logs/omp.<day>.<pid>.log`.
const probe = path.join(import.meta.dir, "fixtures", "pty-log-target-probe.ts");
const homes: string[] = [];

afterEach(() => {
	for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

// Every file under `home` named as an omp log part, with the messages of its records; found by walking the whole
// home, so a record written anywhere under it is seen.
function logParts(home: string): Map<string, string[]> {
	const parts = new Map<string, string[]>();
	for (const entry of fs.readdirSync(home, { recursive: true, encoding: "utf8" })) {
		const file = path.join(home, entry);
		if (!/^omp\.\d{4}-\d{2}-\d{2}\.\d+\.log(?:\.\d+)?$/.test(path.basename(entry))) continue;
		if (!fs.statSync(file).isFile()) continue;
		const messages: string[] = [];
		for (const line of fs.readFileSync(file, "utf8").split("\n")) {
			if (line.length === 0) continue;
			const record: unknown = JSON.parse(line);
			const message = typeof record === "object" && record !== null ? Reflect.get(record, "message") : undefined;
			if (typeof message === "string") messages.push(message);
		}
		parts.set(entry, messages);
	}
	return parts;
}

async function run(
	mode: string,
	env: (home: string) => Record<string, string> = () => ({}),
): Promise<{ home: string; live: string; warning: string | null; output: string; warned: Record<string, string[]> }> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pty-log-target-"));
	homes.push(home);
	const child = Bun.spawn([process.execPath, probe, mode], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			HOME: home,
			PI_CONFIG_DIR: ".omp",
			PI_CODING_AGENT_DIR: "",
			// The real logger, not a test child's: its file is in this home.
			PI_TEST_RUNTIME: "0",
			OMP_CONFIG_ROOT: "",
			OMP_PROFILE: "",
			PI_PROFILE: "",
			OMP_LOG_LEVEL: "",
			XDG_STATE_HOME: path.join(home, "xdg-state"),
			TZ: "UTC",
			...env(home),
		},
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	expect(code, `${mode}\n${stderr}\n${stdout}`).toBe(0);
	const line = /^RESULTS:(.*)$/m.exec(stdout)?.[1];
	if (!line) throw new Error(`${mode}: no result line\n${stderr}\n${stdout}`);
	const results = JSON.parse(line) as { live: string; warning: string | null; output: string };
	// Each part that holds a descriptor warning, with its messages.
	const warned: Record<string, string[]> = {};
	for (const [part, messages] of logParts(home)) {
		if (messages.some(message => message.startsWith("pi-natives: warning:"))) warned[part] = messages;
	}
	return { home, ...results, warned };
}

const counted = expect.stringMatching(/^pi-natives: warning: .* at or above 128 without close-on-exec/);

describe.skipIf(process.platform !== "linux")("the addon's PTY warning record", () => {
	for (const [title, mode, env, logs] of [
		["control: is in the default profile's log", "default", () => ({}), ".omp/logs"],
		["is in a named profile's log", "profile", () => ({ OMP_PROFILE: "r7" }), ".omp/profiles/r7/logs"],
		[
			"is in an explicit config root's log",
			"config-root",
			(home: string) => ({ OMP_CONFIG_ROOT: path.join(home, ".alt-config") }),
			".alt-config/logs",
		],
	] as const) {
		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			title,
			async () => {
				const { home, live, warning, output, warned } = await run(mode, env);
				expect({ output, warning }).toEqual({ output: "inherited", warning: counted });
				expect(path.dirname(path.relative(home, live))).toBe(logs);
				expect(warned).toEqual({ [path.relative(home, live)]: ["native log control", counted] });
			},
			20_000,
		);
	}

	// Needs this PR's rust; PR CI loads the published natives leaf.
	it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
		"is in the part the logger writes after it rotated past 10 MiB",
		async () => {
			const { home, live, warning, warned } = await run("rotated");
			expect(warning).toEqual(counted);
			expect(path.relative(home, live)).toMatch(/^\.omp\/logs\/omp\.\d{4}-\d{2}-\d{2}\.\d+\.log\.1$/);
			// The new part opens with the record naming the part before it; the warning follows the control.
			expect(warned).toEqual({
				[path.relative(home, live)]: expect.arrayContaining(["native log control", counted]),
			});
			expect(warned[path.relative(home, live)]?.slice(-2)).toEqual(["native log control", counted]);
		},
		30_000,
	);
});
