import { expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures", "read-r7-stuck-rpc-agent.ts");

async function waitForMarker(file: string) {
	const marker = Bun.file(file);
	const deadline = performance.now() + 10_000;
	// Observe a file written by the separate RPC process before issuing either abort.
	while (!(await marker.exists())) {
		if (performance.now() >= deadline) throw new Error(`native start not observed: ${file}`);
		await Bun.sleep(20);
	}
}

test("both pipelined abort_bash responses use one stop bound", async () => {
	using tmp = TempDir.createSync("@pi-read-r7-rpc-queue-");
	const directory = tmp.path();
	const client = new RpcClient({
		command: [process.execPath, fixture],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		// Control: the same requests succeed when no shell is running.
		await Promise.all([client.abortBash(), client.abortBash(), client.getState()]);
		const running = client.bash("hold-reader-r7");
		void running.catch(() => undefined);
		await waitForMarker(path.join(directory, "ready"));

		const started = performance.now();
		const [first, second] = [1, 2].map(() =>
			client.abortBash().then(
				() => ({ code: "success", elapsed: performance.now() - started }),
				(error: { code?: string }) => ({ code: error.code, elapsed: performance.now() - started }),
			),
		);
		const [firstReply, secondReply, stateAt] = await Promise.all([
			first,
			second,
			client.getState().then(() => performance.now() - started),
		]);
		console.error(
			`abort replies: ${firstReply!.code} at ${firstReply!.elapsed.toFixed(0)} ms, ${secondReply!.code} at ${secondReply!.elapsed.toFixed(0)} ms; get_state at ${stateAt.toFixed(0)} ms`,
		);
		expect(firstReply!.code).toBe("stop_unconfirmed");
		expect(secondReply!.code).toBe("stop_unconfirmed");
		expect(Math.abs(secondReply!.elapsed - firstReply!.elapsed)).toBeLessThan(2_500);
	} finally {
		await client.stop();
	}
});

test.skipIf(process.platform !== "linux")("general RPC abort waits for a manual bash command's TERM trap", async () => {
	using tmp = TempDir.createSync("@pi-read-r7-general-abort-");
	const directory = tmp.path();
	const client = new RpcClient({
		command: [process.execPath, fixture],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		const ready = path.join(directory, "general-abort-ready");
		const stopped = Bun.file(path.join(directory, "general-abort-stopped"));
		const running = client.bash(
			"trap 'sleep 0.5; : > general-abort-stopped; exit 3' TERM; : > general-abort-ready; read x < /dev/zero",
		);
		void running.catch(() => undefined);
		await waitForMarker(ready);
		const started = performance.now();
		await client.abort();
		const elapsed = performance.now() - started;
		const stoppedAtAnswer = await stopped.exists();
		const result = await running;
		const stoppedAtResult = await stopped.exists();
		console.error(
			`general abort answered in ${elapsed.toFixed(0)} ms; trap marker at answer=${stoppedAtAnswer}; at bash result=${stoppedAtResult}; bash cancelled=${result.cancelled}`,
		);
		expect(result.cancelled).toBe(true);
		expect(stoppedAtResult).toBe(true);
		expect(stoppedAtAnswer).toBe(true);
	} finally {
		await client.stop();
	}
});
