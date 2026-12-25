import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

// The guard replaces process-wide functions for good, so it runs in a process of its own. The check sets a refusing
// proxy, and no NO_PROXY or no_proxy, in each spawned subprocess's environment only; the guarded process refuses
// other addresses itself.
it("gives a spawned subprocess the refusing proxy and no NO_PROXY, posts what it gave, and refuses a foreign fetch", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-network-guard-"));
	scratch.push(dir);
	const script = path.join(dir, "guarded.ts");
	// An unset variable prints empty; the guarded process hands both NO_PROXY spellings to the subprocess as `*`.
	const command = 'printf "%s|%s|%s" "$HTTPS_PROXY" "$NO_PROXY" "$no_proxy"';
	await Bun.write(
		script,
		`import { installNetworkGuard } from ${JSON.stringify(path.join(import.meta.dir, "network-guard.ts"))};
const spawns = [];
const refusals = [];
installNetworkGuard({
	allowed: [],
	refusingProxy: "http://127.0.0.1:9",
	onRefusal: (kind, target) => refusals.push([kind, target]),
	onSpawn: spawn => spawns.push(spawn),
});
const child = Bun.spawnSync(["sh", "-c", ${JSON.stringify(command)}], {
	env: { PATH: process.env.PATH, NO_PROXY: "*", no_proxy: "*" },
});
let fetched = "sent";
try {
	await fetch("http://198.51.100.1:80/");
} catch (error) {
	fetched = error.message;
}
console.log(JSON.stringify({ spawns, seen: child.stdout.toString(), refusals, fetched }));
`,
	);
	const guarded = Bun.spawn([process.execPath, "--no-env-file", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	const [output, exitCode] = await Promise.all([new Response(guarded.stdout).text(), guarded.exited]);
	expect(exitCode).toBe(0);
	const proxy = "http://127.0.0.1:9";
	expect(JSON.parse(output)).toEqual({
		spawns: [
			{
				argv: ["sh", "-c", command],
				proxy: {
					HTTP_PROXY: proxy,
					HTTPS_PROXY: proxy,
					ALL_PROXY: proxy,
					http_proxy: proxy,
					https_proxy: proxy,
					all_proxy: proxy,
				},
				noProxy: false,
			},
		],
		seen: `${proxy}||`,
		refusals: [["fetch", "http://198.51.100.1"]],
		fetched: "replay-network-refused",
	});
}, 60_000);
