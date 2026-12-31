import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures", "bash-rpc-agent.ts");

function rpcPid(directory: string): number {
	const cwd = fs.realpathSync(directory);
	const processes = fs
		.readdirSync("/proc")
		.filter(entry => /^\d+$/.test(entry))
		.filter(entry => {
			try {
				return (
					fs.readlinkSync(`/proc/${entry}/cwd`) === cwd &&
					fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(fixture)
				);
			} catch {
				return false;
			}
		});
	expect(processes).toHaveLength(1);
	return Number(processes[0]);
}

function cpuTicks(pid: number): number {
	const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	const fields = stat
		.slice(stat.lastIndexOf(")") + 2)
		.trim()
		.split(/\s+/);
	const ticks = Number(fields[11]) + Number(fields[12]);
	expect(Number.isFinite(ticks)).toBe(true);
	return ticks;
}

async function sampleCpu(pid: number): Promise<number> {
	const before = cpuTicks(pid);
	// CPU ticks are kernel clock ticks, so measuring them needs a real sample interval.
	await Bun.sleep(500);
	return cpuTicks(pid) - before;
}

async function waitForFile(file: string) {
	const deadline = performance.now() + 10_000;
	while (!fs.existsSync(file)) {
		if (performance.now() > deadline) throw new Error(`run did not reach ${file}`);
		await Bun.sleep(20);
	}
}

test.skipIf(process.platform !== "linux")(
	"a successful RPC abort cannot leave a shell driver consuming CPU",
	async () => {
		using tmp = TempDir.createSync("@pi-native-stop-confirm-");
		const directory = tmp.path();
		const client = new RpcClient({
			command: [process.execPath, fixture],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		try {
			await client.start();
			const pid = rpcPid(directory);
			expect((await client.bash("printf warmup")).output).toBe("warmup");
			const idle = await sampleCpu(pid);
			const run = client.bash(": > ready; read x < /dev/zero");
			void run.catch(() => undefined);
			await waitForFile(path.join(directory, "ready"));
			const reading = await sampleCpu(pid);
			expect(reading).toBeGreaterThan(idle + 8);
			const start = performance.now();
			let rpcSuccess = true;
			try {
				await client.abortBash();
			} catch (error) {
				if (!(error instanceof Error) || !("code" in error) || error.code !== "stop_unconfirmed") throw error;
				rpcSuccess = false;
			}
			const responseMs = performance.now() - start;
			const after = await sampleCpu(pid);
			const result = await run;
			console.error(
				`idle=${idle} ticks; active=${reading}; after reply=${after}; RPC success=${rpcSuccess}; reply=${responseMs.toFixed(0)}ms; result.cancelled=${result.cancelled}`,
			);
			if (rpcSuccess) expect(after).toBeLessThan(idle + 8);
		} finally {
			await client.stop();
		}
	},
);
