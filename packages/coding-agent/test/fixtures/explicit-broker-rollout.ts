import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, ipcEndpoint, IpcServer } from "@oh-my-pi/pi-natives";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint, probeBrokerEndpoint } from "../../src/launch/paths";
import { DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV, type DaemonOperation } from "../../src/launch/protocol";

const [scenario, root] = process.argv.slice(2);
if (!root) throw new Error("Expected fixture root");
const project = path.join(root, "project");
const runtimeDir = path.join(root, "explicit");
const currentDir = path.join(runtimeDir, "clean-env-v1");
const oldEndpoint = ipcEndpoint(runtimeDir, "broker");
const boundEndpoint = daemonBrokerEndpoint(runtimeDir);
const backingEndpoint = ipcEndpoint(runtimeDir, "backing");
const unversionedEndpoint = ipcEndpoint(currentDir, "broker");
const redirect = ipcEndpoint(currentDir, "broker-clean-env-v1");
const token = "legacy-test-token";
await fs.mkdir(project);
await fs.mkdir(currentDir, { recursive: true });
for (const location of [runtimeDir, currentDir]) await Bun.write(path.join(location, "broker.token"), token);
const legacy = Bun.spawn(
	[process.execPath, "--no-env-file", new URL("./legacy-daemon-broker.ts", import.meta.url).pathname],
	{
		env: {
			...Bun.env,
			[DAEMON_RUNTIME_DIR_ENV]: runtimeDir,
			[DAEMON_PROJECT_DIR_ENV]: project,
			FIXTURE_BROKER_OWNER: "legacy",
		},
		stdout: "ignore",
		stderr: "inherit",
	},
);
let socket: IpcConnection | undefined;
let response: PromiseWithResolvers<unknown> | undefined;
let link: string | undefined;
let client: DaemonBrokerClient | undefined;
let proxy: IpcServer | undefined;
const proxySockets = new Set<IpcConnection>();
try {
	const deadline = performance.now() + 10_000;
	while ((await probeBrokerEndpoint(boundEndpoint)) !== "live") {
		if (legacy.exitCode !== null || performance.now() > deadline) throw new Error("Legacy broker did not listen");
		await Bun.sleep(30);
	}
	await fs.rename(boundEndpoint, backingEndpoint);
	proxy = await IpcServer.listen(oldEndpoint, { framing: "lines" }, front => {
		proxySockets.add(front);
		void IpcConnection.connect(backingEndpoint, { framing: "lines", timeoutMs: 1_000 }).then(
			back => {
				proxySockets.add(back);
				front.start(
					line => back.send(line),
					() => back.destroy(),
				);
				back.start(
					line => {
						const response = JSON.parse(line);
						if (response.result?.op === "ping") delete response.result.environmentContract;
						front.send(JSON.stringify(response));
					},
					() => front.destroy(),
				);
			},
			() => front.destroy(),
		);
	});
	socket = await IpcConnection.connect(oldEndpoint, { framing: "lines", timeoutMs: 1_000 });
	socket.start(
		line => {
			const message = JSON.parse(line);
			if (message.ok) response?.resolve(message.result);
			else response?.reject(new Error(message.error));
		},
		() => response?.reject(new Error("Legacy connection closed")),
	);
	const old = async (operation: DaemonOperation) => {
		response = Promise.withResolvers<unknown>();
		socket!.send(JSON.stringify({ id: crypto.randomUUID(), token, operation }));
		return response.promise;
	};
	const controlBefore = (await old({ op: "ping" })) as { op: string };
	await old({
		op: "start",
		spec: {
			name: "legacy-only",
			application: process.execPath,
			args: ["--no-env-file", "-e", "setTimeout(() => {}, 30_000)"],
			cwd: project,
			env: {},
			pty: false,
			persist: false,
			detached: false,
			restart: "no",
		},
	});
	link = scenario === "redirect" ? redirect : unversionedEndpoint;
	await fs.symlink(oldEndpoint, link);
	if (scenario === "redirect") {
		// 2843b467 still uses the explicit directory itself. Exercise its actual socket, too.
		const parentSocket = ipcEndpoint(runtimeDir, "broker-clean-env-v1");
		await fs.symlink(oldEndpoint, parentSocket);
	}
	client = await createDaemonBrokerClient(project, { runtimeDir, idleGraceMs: 1_000 });
	let connect: string;
	let records: string | undefined;
	try {
		const list = await client.request({ op: "list" });
		connect = list.op;
		if (list.op === "list") records = list.daemons.map(daemon => daemon.name).join(",");
	} catch (error) {
		connect = error instanceof Error ? error.message : String(error);
	}
	const controlAfter = (await old({ op: "list" })) as { daemons: { name: string }[] };
	if (scenario === "rollout" && records === "") await client.request({ op: "shutdown" });
	await old({ op: "shutdown" });
	await legacy.exited;
	console.log(
		JSON.stringify({
			before: controlBefore.op,
			after: controlAfter.daemons.map(daemon => daemon.name).join(","),
			connect,
			records,
		}),
	);
} finally {
	client?.close();
	socket?.destroy();
	legacy.kill();
	await legacy.exited;
	for (const connection of proxySockets) connection.destroy();
	await proxy?.close();
	await fs.unlink(backingEndpoint).catch(() => undefined);
	if (link) await fs.unlink(link).catch(() => undefined);
	if (scenario === "redirect") await fs.unlink(ipcEndpoint(runtimeDir, "broker-clean-env-v1")).catch(() => undefined);
}
