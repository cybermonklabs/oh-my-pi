import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { publishReplayFile } from "./publish";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

// The services host publishes its addresses and the runner each command while another process polls the file and
// parses what it reads; a torn read fails the services' start or kills the child.
it("gives a reader in another process each published text whole, the first one into a missing file too", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-publish-"));
	scratch.push(dir);
	const file = path.join(dir, "addresses.json");
	const ready = path.join(dir, "ready");
	const stop = path.join(dir, "stop");
	const texts = [
		JSON.stringify({ version: 1 }),
		JSON.stringify({ version: 1, listener: "http://127.0.0.1:1", padding: "x".repeat(4096) }),
		JSON.stringify({ version: 1, listener: "http://127.0.0.1:2", padding: "y".repeat(512) }),
	];
	const reader = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const fs = require("node:fs");
const { PUBLISHED_FILE: file, READY_FILE: ready, STOP_FILE: stop } = process.env;
const texts = new Set(JSON.parse(process.env.PUBLISHED_TEXTS));
const until = Date.now() + 50_000;
let reads = 0;
const torn = [];
fs.writeFileSync(ready, "");
while (!fs.existsSync(stop) && Date.now() < until) {
	let text;
	try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
	reads++;
	let whole = texts.has(text);
	try { JSON.parse(text); } catch { whole = false; }
	if (!whole && torn.length < 3) torn.push(text.length + " bytes ending " + JSON.stringify(text.slice(-24)));
}
console.log(JSON.stringify({ reads, torn }));`,
		],
		{
			env: {
				...process.env,
				PUBLISHED_FILE: file,
				PUBLISHED_TEXTS: JSON.stringify(texts),
				READY_FILE: ready,
				STOP_FILE: stop,
			},
			stdin: "ignore",
			stdout: "pipe",
		},
	);
	try {
		const until = performance.now() + 10_000;
		while (!(await Bun.file(ready).exists())) {
			if (reader.exitCode !== null || performance.now() >= until) throw new Error("replay-publish-reader-not-ready");
			await Bun.sleep(10);
		}
		for (let round = 0; round < 1000; round++) {
			await fs.rm(file, { force: true });
			for (const text of texts) publishReplayFile(file, text);
		}
		await Bun.write(stop, "");
		const output = new Response(reader.stdout).text();
		expect(await Promise.race([reader.exited, Bun.sleep(10_000).then(() => "running")])).toBe(0);
		const result = JSON.parse(await output) as { reads: number; torn: string[] };
		expect(result.reads).toBeGreaterThan(0);
		expect(result.torn).toEqual([]);
		expect(await Bun.file(file).text()).toBe(texts.at(-1)!);
	} finally {
		reader.kill("SIGKILL");
		await reader.exited;
	}
}, 60_000);
