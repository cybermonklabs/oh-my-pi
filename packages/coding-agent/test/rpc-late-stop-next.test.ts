import { expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures", "read-r7-stuck-rpc-agent.ts");

async function waitForMarker(file: string) {
	const marker = Bun.file(file);
	const deadline = performance.now() + 10_000;
	// The marker belongs to the separate RPC process and opens the next phase of this test.
	while (!(await marker.exists())) {
		if (performance.now() >= deadline) throw new Error(`fixture did not reach ${file}`);
		await Bun.sleep(20);
	}
}

// The control leg makes the fixture hand the SECOND run the FIRST run's abort signal, which the
// late stop already aborted. It must come out cancelled: that is what shows these assertions can
// see a stop reaching the next command, so the normal leg's pass is evidence.
test.each([
	["normal backend", false],
	["stale abort signal control", true],
] as const)(
	"%s: a late stop cannot reach the next bash command while the first answer is held",
	async (_name, keepPreviousSignal) => {
		using tmp = TempDir.createSync("@pi-read-r7-next-bash-");
		const directory = tmp.path();
		const client = new RpcClient({
			command: [process.execPath, fixture],
			cwd: directory,
			env: {
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				PI_R7_STALE_ABORT_SIGNAL: keepPreviousSignal ? "1" : "0",
			},
		});
		const release = path.join(directory, "let-first-answer");
		try {
			await client.start();
			let firstAnswered = false;
			const first = client.bash("printf r7-native-ended").then(result => {
				firstAnswered = true;
				return result;
			});
			void first.catch(() => undefined);
			await waitForMarker(path.join(directory, "native-ended"));
			expect(firstAnswered).toBe(false);
			const stopping = client.abortBash();
			void stopping.catch(() => undefined);
			await waitForMarker(path.join(directory, "abort-sent"));
			const second = await client.bash(": > second-ran; printf second");
			const marker = await Bun.file(path.join(directory, "second-ran")).exists();
			await Bun.write(release, "");
			await Promise.all([first, stopping]);
			console.error(
				`next bash after late stop (stale signal ${keepPreviousSignal}): status=${second.exitCode}; cancelled=${second.cancelled}; marker=${marker}; output=${JSON.stringify(second.output)}`,
			);
			if (keepPreviousSignal) {
				// The injected fault: the stop's signal reached the next command.
				expect(second.cancelled).toBe(true);
				expect(marker).toBe(false);
			} else {
				expect(second.exitCode).toBe(0);
				expect(second.cancelled).toBe(false);
				expect(marker).toBe(true);
			}
		} finally {
			await Bun.write(release, "");
			await client.stop();
		}
	},
);
