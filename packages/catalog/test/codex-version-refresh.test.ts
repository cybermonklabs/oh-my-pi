import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const CATALOG = path.join(import.meta.dir, "..");
const HOUR_MS = 60 * 60 * 1000;

/**
 * Runs `body` in a process of its own, since the version is resolved once in a process and `bun test` turns its refresh
 * off. `body` sees `cacheName()`, `wireVersion()` and `requests`, the URLs fetched so far; its value comes back.
 */
async function inOwnProcess(record: { version: string; ageMs: number } | undefined, body: string): Promise<unknown> {
	using agentDir = TempDir.createSync("@omp-codex-version-");
	const file = path.join(agentDir.path(), "codex-client-version.json");
	if (record) {
		await Bun.write(file, JSON.stringify({ version: record.version, checkedAt: Date.now() - record.ageMs }));
	}
	const script = `
		const requests = [];
		globalThis.fetch = async url => {
			requests.push(String(url));
			return Response.json({ version: "999.2.0" });
		};
		const { resolveModelCacheProviderId } = await import(${JSON.stringify(path.join(CATALOG, "src/provider-models/cache-provider-id.ts"))});
		const { __awaitCodexClientVersionRefreshForTests, getCodexClientVersion } = await import(${JSON.stringify(path.join(CATALOG, "src/wire/codex-version.ts"))});
		const cacheName = () => resolveModelCacheProviderId("openai-codex");
		const wireVersion = () => getCodexClientVersion();
		const value = await (async () => { ${body} })();
		console.log(JSON.stringify(value));
	`;
	const { NODE_ENV: _mode, PI_AI_CODEX_CLIENT_VERSION: _pin, ...env } = process.env;
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: CATALOG,
		env: { ...env, PI_CODING_AGENT_DIR: agentDir.path() },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	const stored = await fs.readFile(file, "utf8").catch(() => undefined);
	return { ...JSON.parse(stdout), stored: stored === undefined ? undefined : JSON.parse(stored).version };
}

const NPM = "https://registry.npmjs.org/@openai/codex/latest";
/** Waits until the background refresh, if one started, has written its record. */
const SETTLE = "await __awaitCodexClientVersionRefreshForTests();";

describe("the Codex client version's refresh", () => {
	// If this regresses, every omp process asks npm for a Codex version, also one that uses no Codex.
	it("is not started by the model cache's name, which reads the recorded version", async () => {
		expect(
			await inOwnProcess(
				{ version: "999.1.0", ageMs: 7 * HOUR_MS },
				`const name = cacheName(); ${SETTLE} return { name, requests };`,
			),
		).toEqual({ name: "openai-codex:models-v2:999.1.0", requests: [], stored: "999.1.0" });
		const missing = await inOwnProcess(undefined, `cacheName(); ${SETTLE} return { requests };`);
		expect(missing).toEqual({ requests: [], stored: undefined });
	});

	it("is started once by a read for the wire, also after the cache's name was read, and moves no version mid-process", async () => {
		expect(
			await inOwnProcess(
				{ version: "999.1.0", ageMs: 7 * HOUR_MS },
				`cacheName(); const first = wireVersion(); ${SETTLE} return { first, second: wireVersion(), name: cacheName(), requests };`,
			),
		).toEqual({
			first: "999.1.0",
			second: "999.1.0",
			name: "openai-codex:models-v2:999.1.0",
			requests: [NPM],
			stored: "999.2.0",
		});
	});

	it("is not started for a record younger than the interval", async () => {
		expect(
			await inOwnProcess({ version: "999.1.0", ageMs: HOUR_MS }, `wireVersion(); ${SETTLE} return { requests };`),
		).toEqual({ requests: [], stored: "999.1.0" });
	});
});
