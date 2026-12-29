import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type IpcConnection, ipcEndpoint, IpcServer } from "@oh-my-pi/pi-natives";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { closeDaemonClients, daemonClientForProject } from "../../src/launch/client";
import { encodeMessageFrame, MessageFramer } from "../../src/jsonrpc/message-framing";
import { daemonRuntimeDir, probeBrokerEndpoint } from "../../src/launch/paths";
import { getOrCreateClient, holdSharedLsp, shutdownAll } from "../../src/lsp/client";
import { LSP_MUX_PROJECT_DIR_ENV, LSP_MUX_SOCKET_ENV, LSP_MUX_WORKER_ARG } from "../../src/lsp/mux/protocol";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import { readEnvFile } from "../helpers/session-exported-env";

const [scenario, root] = process.argv.slice(2);
if (!root) throw new Error("Expected a fixture directory");
const project = path.join(root, "project");
await fs.mkdir(project);
const serverFixture = path.join(import.meta.dir, "fake-lsp-env-server.ts");
const extension = path.join(root, "export.ts");
await Bun.write(extension, 'export default () => { process.env.PI_TEST_SESSION_EXPORTED_ID = "starter"; };');
const loaded = await loadExtensions([extension], project);
if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));

const hold = holdSharedLsp(true);
let oldMux: Bun.Subprocess | undefined;
let listener: IpcServer | undefined;
const sockets = new Set<IpcConnection>();
let rejectedPings = 0;
let legacyConnects = 0;
let fixtureConnections = 0;
try {
	if (scenario === "legacy" || scenario === "redirect") {
		const runtime = daemonRuntimeDir(project);
		await fs.mkdir(runtime, { recursive: true });
		listener = await IpcServer.listen(ipcEndpoint(runtime, "lsp-mux"), { framing: "raw" }, socket => {
			const current = scenario === "redirect" && fixtureConnections === 0;
			fixtureConnections++;
			sockets.add(socket);
			const framer = new MessageFramer(Buffer.alloc(0));
			socket.startRaw(
				chunk => {
					framer.push(chunk);
					for (const frame of framer.drain(() => {})) {
						const request = JSON.parse(frame);
						if (request.method === "omp/muxPing") {
							if (!current) rejectedPings++;
							socket.send(
								encodeMessageFrame({
									jsonrpc: "2.0",
									id: request.id,
									result: current ? "pong:clean-env-v1" : "pong",
								}),
							);
						} else if (request.method === "omp/muxConnect") {
							legacyConnects++;
							socket.send(
								encodeMessageFrame({
									jsonrpc: "2.0",
									id: request.id,
									error: { code: -32601, message: "Legacy fixture received a connect" },
								}),
							);
						}
					}
				},
				() => sockets.delete(socket),
			);
		});
	} else if (scenario === "rollout" || scenario === "dirty-mux") {
		const key = Bun.hash.wyhash(project).toString(16).padStart(16, "0");
		const oldDir = scenario === "dirty-mux" ? daemonRuntimeDir(project) : path.join(root, "run", "daemons", key);
		await fs.mkdir(oldDir, { recursive: true });
		const endpoint = ipcEndpoint(oldDir, "lsp-mux");
		const spawn = resolveWorkerSpawnCmd(LSP_MUX_WORKER_ARG);
		oldMux = Bun.spawn(spawn.cmd, {
			cwd: spawn.cwd,
			env: {
				...process.env,
				[LSP_MUX_SOCKET_ENV]: endpoint,
				[LSP_MUX_PROJECT_DIR_ENV]: project,
				PI_TEST_SESSION_EXPORTED_ID: scenario === "dirty-mux" ? "dirty-mux" : "legacy-mux",
				...(scenario === "dirty-mux" ? { OMP_SESSION_ENV_NAMES: "PI_TEST_SESSION_EXPORTED_ID" } : {}),
			},
			stdout: "ignore",
			stderr: "inherit",
		});
		const deadline = performance.now() + 15_000;
		while ((await probeBrokerEndpoint(endpoint)) !== "live") {
			if (oldMux.exitCode !== null || performance.now() > deadline) throw new Error("Old mux fixture did not start");
			await Bun.sleep(30);
		}
	}
	const client = await getOrCreateClient(
		{ command: process.execPath, args: ["run", serverFixture], fileTypes: [".ts"], rootMarkers: [] },
		project,
	);
	const env = await readEnvFile(path.join(project, "lsp-server-env.json"), 15_000);
	process.stdout.write(
		JSON.stringify({
			HOME: env.HOME,
			PI_TEST_SESSION_EXPORTED_ID: env.PI_TEST_SESSION_EXPORTED_ID,
			SHARED: String(client.proc.sharedMux === true),
			OLD_MUX_LIVE: oldMux ? String(oldMux.exitCode === null) : undefined,
			REJECTED_PINGS: String(rejectedPings),
			LEGACY_CONNECTS: String(legacyConnects),
		}),
	);
} finally {
	hold.release();
	await shutdownAll();
	for (const socket of sockets) socket.destroy();
	await listener?.close();
	const broker = await daemonClientForProject(project);
	await broker.request({ op: "shutdown" }).catch(() => undefined);
	await closeDaemonClients();
	oldMux?.kill();
	await oldMux?.exited;
}
