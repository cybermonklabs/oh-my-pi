import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { startBroker } from "./helpers";

it("spawns a complete daemon environment without a broker-only value", async () => {
	await using dir = await TempDir.create("@daemon-env-");
	const cwd = dir.path();
	const runtime = dir.join("broker");
	const client = await createDaemonBrokerClient(cwd, { runtimeDir: runtime });
	const broker = await startBroker(client, cwd, runtime);
	const key = "OMP_TEST_BROKER_ONLY";
	const previous = process.env[key];
	process.env[key] = "from-broker";
	try {
		const spec = {
			application: process.execPath,
			args: [
				"--no-env-file",
				"-e",
				`console.log([process.env.${key} ?? 'absent', process.env.OMP_TEST_DAEMON_OVERLAY, ...(process.stdout.isTTY ? [process.env.TERM ?? 'absent'] : [])].join(':'))`,
			],
			env: { OMP_TEST_DAEMON_OVERLAY: "from-spec" },
			cwd,
			pty: false,
			restart: "no",
			persist: false,
			detached: false,
		} as const;
		for (const [name, extra, expected] of [
			["legacy", {}, "from-broker:from-spec"],
			["complete", { envMode: "complete" }, "absent:from-spec"],
			["legacy-pty", { pty: true }, "from-broker:from-spec:xterm-256color"],
			["complete-pty", { pty: true, envMode: "complete" }, "absent:from-spec:xterm-256color"],
			[
				"complete-pty-override",
				{ pty: true, envMode: "complete", env: { ...spec.env, TERM: "vt100" } },
				"absent:from-spec:vt100",
			],
		] as const) {
			const started = await client.request({ op: "start", spec: { ...spec, ...extra, name, args: [...spec.args] } });
			expect(started.op).toBe("start");
			await client.request({ op: "wait", name, for: "exit", timeoutMs: 5_000 });
			const logs = await client.request({
				op: "logs",
				name,
				lines: 10,
				head: false,
				follow: false,
				timeoutMs: 1_000,
			});
			if (logs.op !== "logs") throw new Error(`Unexpected broker response ${logs.op}`);
			expect(logs.text.trim()).toBe(expected);
		}
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
		await client.request({ op: "shutdown" });
		client.close();
		await broker.finished;
	}
}, 20_000);
