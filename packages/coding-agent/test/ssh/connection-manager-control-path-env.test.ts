/**
 * connection-manager-control-path.test.ts points OMP_CONFIG_ROOT at its own temporary directory while it loads the
 * connection manager. Without --isolate, the test files of one `bun test` share one process, so a value it left
 * there would move the config root of every file after it. Each case runs that file in a child `bun test`, loaded
 * by a file of the case's own as the file before it, and the case's file records OMP_CONFIG_ROOT and omp's config
 * root (getConfigRootDir) before that load and again when its own test runs, after that file's tests.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const SSH_TEST = path.join(import.meta.dir, "connection-manager-control-path.test.ts");
// The file that SSH_TEST, a file of this directory, loads for "@oh-my-pi/pi-utils": the same module, so the case's
// file reads the config root the SSH test's own calls set.
const PI_UTILS = Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir);
const PRELOAD = path.join(import.meta.dir, "../../../../scripts/test-preload.ts");

interface ConfigRoot {
	env: string | null;
	root: string;
}

/**
 * Removes bun's summary lines ("3 pass", "Ran 4 tests across 1 file") from the child's output: a runner that reads
 * the last summary in this file's log would take them for this file's own counts.
 */
function withoutSummary(output: string): string {
	return output
		.split("\n")
		.filter(line => !/^\s*\d+ (pass|fail|skip|todo|expect\(\) calls?)\b|^Ran \d+ tests? across/.test(line))
		.join("\n");
}

describe.skipIf(process.platform === "win32")("connection-manager-control-path.test.ts and the next file", () => {
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "ssh-config-root-"));
		await fs.mkdir(path.join(directory, "home"));
		await Bun.write(path.join(directory, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(PRELOAD)}]\n`);
	});

	afterEach(async () => {
		await removeWithRetries(directory);
	});

	/**
	 * Runs the SSH test and then a test of the case's own in one child `bun test`. With `unset`, the case's file
	 * removes OMP_CONFIG_ROOT (which the preload sets) before the SSH test loads.
	 */
	async function nextFileSees(unset: boolean): Promise<{ before: ConfigRoot; after: ConfigRoot }> {
		const observed = path.join(directory, "observed.json");
		const file = path.join(directory, "next.test.ts");
		await Bun.write(
			file,
			`import * as fs from "node:fs";
import { test } from "bun:test";
import { getConfigRootDir, refreshDirsFromEnv } from ${JSON.stringify(PI_UTILS)};
${unset ? "delete process.env.OMP_CONFIG_ROOT;\nrefreshDirsFromEnv();" : ""}
const read = () => ({ env: process.env.OMP_CONFIG_ROOT ?? null, root: getConfigRootDir() });
const before = read();
await import(${JSON.stringify(SSH_TEST)});
test("records the config root the next file sees", () => {
	fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ before, after: read() }));
});
`,
		);
		// HOME is a directory of the case's own: with OMP_CONFIG_ROOT unset, omp's config root is under it. The
		// guard in the child is off; this file's own guard covers what the child does.
		const child = Bun.spawn([process.execPath, "test", file], {
			cwd: directory,
			env: { ...process.env, HOME: path.join(directory, "home"), OMP_TEST_TEMP_GUARD: "0" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const observedFile = Bun.file(observed);
		if (code !== 0 || !(await observedFile.exists())) {
			throw new Error(
				`the child bun test exited ${code} and recorded ${(await observedFile.exists()) ? "" : "no "}config root:\n${withoutSummary(stdout + stderr)}`,
			);
		}
		return observedFile.json();
	}

	it("leaves the next file the config root it had", async () => {
		const { before, after } = await nextFileSees(false);
		expect(before.env).toBeString();
		expect(after).toEqual(before);
	}, 30_000);

	it("leaves OMP_CONFIG_ROOT unset for the next file when it was unset", async () => {
		const { before, after } = await nextFileSees(true);
		expect(before.env).toBeNull();
		expect(before.root).toBe(path.join(directory, "home", ".omp"));
		expect(after).toEqual(before);
	}, 30_000);
});
