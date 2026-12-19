import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// ci-test-ts.ts stages the downloads tests read (scripts/stage-test-downloads.ts) with the caller's own network,
// proxy included, before any test, and only for a selection that reads them: the coding-agent tests read the
// grammars, and its browser tests (those that probe Chromium) read a Chromium. A staging that fails must end
// the run by name before a test starts: the grammar cases would fail and the browser suites cannot tell a
// missing download from a host without Chromium.

const repoRoot = path.join(import.meta.dir, "..");
const cleanups: string[] = [];
afterEach(async () => {
	for (const dir of cleanups.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const BASE_ENV = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };

interface Chunk {
	label: string;
	/** The chunk's test files, relative to its directory; empty for a whole package. */
	files: string[];
}

/** `local`'s chunks and the staging line, from a dry run of `shard` (all chunks when unset). */
async function dryRun(shard?: string): Promise<{ chunks: Chunk[]; staging: string }> {
	const proc = Bun.spawn([process.execPath, "scripts/ci-test-ts.ts", "local", "--dry-run"], {
		cwd: repoRoot,
		env: { ...BASE_ENV, HOME: os.tmpdir(), ...(shard ? { OMP_TEST_SHARD: shard } : {}) },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	expect(code).toBe(0);
	const lines = out.split("\n");
	const chunks: Chunk[] = [];
	lines.forEach((line, i) => {
		if (!line.startsWith("==> ")) return;
		const argv = (lines[i + 1] ?? "").split(" ");
		chunks.push({ label: line.slice(4), files: argv.filter(arg => /\.test\.tsx?$/.test(arg)) });
	});
	return { chunks, staging: lines.find(line => line.startsWith("staging: ")) ?? "(no staging line)" };
}

/** The shard of `count` chunks that selects chunk `index` alone. */
const alone = (index: number, count: number) => `${index + 1}/${count}`;

async function probesChromium(chunk: Chunk): Promise<boolean> {
	for (const file of chunk.files) {
		const text = await Bun.file(path.join(repoRoot, "packages/coding-agent", file)).text();
		if (/chromium-probe|ensureChromiumExecutable/.test(text)) return true;
	}
	return false;
}

describe.skipIf(process.platform !== "linux")("ci-test-ts.ts download staging", () => {
	test("stages only what the selected chunks read", async () => {
		const { chunks, staging } = await dryRun();
		expect(staging).toBe("staging: the grammars and Chromium (coding-agent tests and browser tests selected)");
		const count = chunks.length;

		const other = chunks.findIndex(chunk => !chunk.label.startsWith("packages/coding-agent"));
		expect((await dryRun(alone(other, count))).staging).toBe("staging: none (no coding-agent test selected)");

		const codingAgent = chunks.flatMap((chunk, index) =>
			chunk.label.startsWith("packages/coding-agent") && chunk.files.length > 0 ? [{ chunk, index }] : [],
		);
		let withoutBrowser: number | undefined;
		let withBrowser: number | undefined;
		for (const { chunk, index } of codingAgent) {
			if (await probesChromium(chunk)) withBrowser ??= index;
			else withoutBrowser ??= index;
		}
		expect(withoutBrowser).toBeDefined();
		expect(withBrowser).toBeDefined();
		expect((await dryRun(alone(withoutBrowser ?? -1, count))).staging).toBe(
			"staging: the grammars (no browser test selected)",
		);
		expect((await dryRun(alone(withBrowser ?? -1, count))).staging).toBe(
			"staging: the grammars and Chromium (coding-agent tests and browser tests selected)",
		);
	}, 120_000);

	test("a failed staging ends the run by name before any test", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ci-test-ts-staging-"));
		cleanups.push(home);
		const { chunks } = await dryRun();
		const codingAgent = chunks.findIndex(chunk => chunk.label.startsWith("packages/coding-agent"));
		// The planted failure: the caller's network is a proxy on a closed loopback port, so the empty home's
		// grammar download is refused. A runner that dropped the caller's proxy would stage over the open network.
		const network = {
			HTTPS_PROXY: "http://127.0.0.1:1",
			https_proxy: "http://127.0.0.1:1",
			HTTP_PROXY: "http://127.0.0.1:1",
			http_proxy: "http://127.0.0.1:1",
			ALL_PROXY: undefined,
			all_proxy: undefined,
			NO_PROXY: undefined,
			no_proxy: undefined,
		};
		const proc = Bun.spawn([process.execPath, "scripts/ci-test-ts.ts", "local", "--full"], {
			cwd: repoRoot,
			env: { ...BASE_ENV, HOME: home, OMP_TEST_SHARD: alone(codingAgent, chunks.length), ...network },
			stdout: "pipe",
			stderr: "pipe",
		});
		// A test command starting (its `==> ` header) is the failure this guards against: stop the run there.
		let started = false;
		const stdout = (async () => {
			let text = "";
			const decoder = new TextDecoder();
			for await (const chunk of proc.stdout) {
				text += decoder.decode(chunk, { stream: true });
				if (!started && /^==> /m.test(text)) {
					started = true;
					proc.kill("SIGKILL");
				}
			}
			return text;
		})();
		const [out, err, code] = await Promise.all([stdout, new Response(proc.stderr).text(), proc.exited]);
		expect({ started, code }).toEqual({ started: false, code: 1 });
		expect(`${out}${err}`).toContain("setup failure: scripts/stage-test-downloads.ts exited 1");
	}, 120_000);
});
