import { expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures", "read-r7-stuck-rpc-agent.ts");

async function waitForMarker(file: string) {
	const marker = Bun.file(file);
	const deadline = performance.now() + 15_000;
	while (!(await marker.exists())) {
		if (performance.now() >= deadline) throw new Error(`fixture did not reach ${file}`);
		await Bun.sleep(20);
	}
}

function requireUnconfirmed(error: unknown): void {
	expect(error).toMatchObject({ code: "stop_unconfirmed" });
}

test("a queued abort_bash cannot reach a later bash frame", async () => {
	using tmp = TempDir.createSync("@pi-read-r7-queued-abort-");
	const directory = tmp.path();
	const client = new RpcClient({
		command: [process.execPath, fixture],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	const release = path.join(directory, "allow-new-exit");
	try {
		await client.start();
		const first = client.bash("hold-reader-r7");
		void first.catch(() => undefined);
		await waitForMarker(path.join(directory, "ready"));
		const firstAbort = client.abortBash().catch(requireUnconfirmed);
		await waitForMarker(path.join(directory, "abort-sent"));
		const queuedAbort = client.abortBash().catch(requireUnconfirmed);
		const newBash = client.bash(": > new-ready; while [[ ! -f allow-new-exit ]]; do sleep 0.05; done; : > newer-ran");
		void newBash.catch(() => undefined);
		await waitForMarker(path.join(directory, "new-ready"));
		await Promise.all([firstAbort, queuedAbort]);
		await Bun.write(release, "");
		const result = await newBash;
		const finished = await Bun.file(path.join(directory, "newer-ran")).exists();
		console.error(
			`bash after two older stops: status=${result.exitCode}; cancelled=${result.cancelled}; marker=${finished}`,
		);
		expect(result).toMatchObject({ cancelled: false, exitCode: 0 });
		expect(finished).toBe(true);
	} finally {
		await Bun.write(release, "");
		await client.stop();
	}
});
