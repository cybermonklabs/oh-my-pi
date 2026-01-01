import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "bash-rpc-agent.ts");

/** The RPC agent's pid: the one process that runs the fixture in `directory`. */
function agentPid(directory: string): number {
	const real = fs.realpathSync(directory);
	const found: number[] = [];
	for (const entry of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			if (fs.readlinkSync(`/proc/${entry}/cwd`) !== real) continue;
			if (!fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").includes("bash-rpc-agent.ts")) continue;
			found.push(Number(entry));
		} catch {
			// The process ended, or it is not ours to read.
		}
	}
	if (found.length !== 1) throw new Error(`expected one RPC agent in ${real}, found ${JSON.stringify(found)}`);
	return found[0]!;
}

/** The process's anonymous resident memory in KiB (`RssAnon`). */
function rssAnonKiB(pid: number): number {
	const line = fs
		.readFileSync(`/proc/${pid}/status`, "utf8")
		.split("\n")
		.find(l => l.startsWith("RssAnon:"));
	if (!line) throw new Error(`/proc/${pid}/status has no RssAnon line`);
	return Number.parseInt(line.slice("RssAnon:".length), 10);
}

/** `RssAnon` of `pid` every 100 ms for `ms`, in order. */
async function rssReadings(pid: number, ms: number): Promise<number[]> {
	const readings: number[] = [];
	const end = performance.now() + ms;
	while (performance.now() < end) {
		readings.push(rssAnonKiB(pid));
		await Bun.sleep(100);
	}
	return readings;
}

async function waitForFile(file: string, ms: number): Promise<void> {
	const end = performance.now() + ms;
	while (!fs.existsSync(file)) {
		if (performance.now() > end) throw new Error(`${file} did not appear within ${ms} ms`);
		await Bun.sleep(20);
	}
}

// The field case (2026-12-29): `abort_bash` answered success while `read x < /dev/zero` ran on and its
// memory grew for hours. The answer now comes once the run has ended.
describe.skipIf(process.platform !== "linux")("RPC abort_bash answers once the run has stopped", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-rpc-abort-bash-"));
		client = new RpcClient({
			command: [process.execPath, FIXTURE],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", PI_TEST_RUN_ENDS: path.join(directory, "run-ends") },
		});
	});

	afterEach(async () => {
		// Bind this test's resources before awaiting: a stop that outlives the
		// hook timeout resumes after the next beforeEach has reassigned both.
		const ownClient = client;
		const ownDirectory = directory;
		await ownClient.stop();
		await removeWithRetries(ownDirectory);
	});

	test("read x < /dev/zero: abort_bash after 3 s, then memory stays flat and the next command runs", async () => {
		await client.start();
		const pid = agentPid(directory);
		const runEnds = path.join(directory, "run-ends");
		const endsSoFar = (): number =>
			fs.existsSync(runEnds) ? fs.readFileSync(runEnds, "utf8").split("\n").length - 1 : 0;
		const running = client.bash("read x < /dev/zero");
		// Real time on purpose: the field read ran in a real agent process for seconds before the cancel.
		await Bun.sleep(3_000);
		const endsBefore = endsSoFar();
		const sent = performance.now();
		await client.abortBash();
		const answeredMs = performance.now() - sent;
		// The read's native run must have settled before the answer: an answer that comes first (the
		// field defect's shape, whatever the run does next) fails here.
		const endsAtAnswer = endsSoFar();
		const readings = await rssReadings(pid, 2_000);
		const growthKiB = Math.max(...readings) - readings[0]!;
		const result = await running;
		const next = await client.bash("printf next");
		console.error(
			`read x < /dev/zero: abort_bash answered ${answeredMs.toFixed(1)} ms after it was sent; ` +
				`RssAnon from the answer on ${readings[0]}..${Math.max(...readings)} KiB in ${readings.length} readings over 2 s; ` +
				`cancelled ${result.cancelled}; native run ends before the abort ${endsBefore}, at the answer ${endsAtAnswer}; ` +
				`next command output ${JSON.stringify(next.output)}`,
		);
		expect(endsBefore).toBe(0);
		expect(endsAtAnswer).toBe(1);
		expect(result.cancelled).toBe(true);
		expect(growthKiB).toBeLessThan(16 * 1024);
		expect(next.output).toBe("next");
	}, 60_000);

	test("the answer waits for a run whose TERM trap takes 0.5 s to end it", async () => {
		await client.start();
		const ready = path.join(directory, "ready");
		const stopped = path.join(directory, "stopped");
		// The bash result reads as a stopped command too (Esc and a turn's abort show it): it also waits for the run.
		const running = client
			.bash("trap 'sleep 0.5; : > stopped; exit 3' TERM; : > ready; read x < /dev/zero")
			.then(result => ({ result, stoppedAtResult: fs.existsSync(stopped) }));
		await waitForFile(ready, 20_000);
		const sent = performance.now();
		await client.abortBash();
		const answeredMs = performance.now() - sent;
		// The trap writes the file last, just before its `exit` ends the run.
		const stoppedAtAnswer = fs.existsSync(stopped);
		const { result, stoppedAtResult } = await running;
		const next = await client.bash("printf next");
		console.error(
			`trapped read: abort_bash answered ${answeredMs.toFixed(1)} ms after it was sent; ` +
				`the trap's file ${stoppedAtAnswer ? "existed" : "did NOT exist"} at the answer and ${stoppedAtResult ? "existed" : "did NOT exist"} at the bash result; cancelled ${result.cancelled}; ` +
				`next command output ${JSON.stringify(next.output)}`,
		);
		expect(stoppedAtAnswer).toBe(true);
		expect(stoppedAtResult).toBe(true);
		expect(result.cancelled).toBe(true);
		expect(next.output).toBe("next");
	}, 60_000);
});
