import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ipcEndpoint, IpcServer } from "@oh-my-pi/pi-natives";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { executePython } from "../../src/eval/py/executor";
import { disposePyToolBridge } from "../../src/eval/py/tool-bridge";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { closeDaemonClients, daemonClientForProject } from "../../src/launch/client";
import { daemonBrokerEndpoint, daemonRuntimeDir, probeBrokerEndpoint } from "../../src/launch/paths";
import { DAEMON_BROKER_WORKER_ARG, DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";
import { startService } from "../../src/launch/services";
import { AuthStorage } from "../../src/session/auth-storage";
import { BashRunner } from "../../src/session/bash-runner";
import { SessionManager } from "../../src/session/session-manager";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { readEnvFile } from "../helpers/session-exported-env";
import { quotePosixArgv } from "../../src/utils/shell-quote";

const [scenario, root] = process.argv.slice(2);
if (!root) throw new Error("Expected a fixture directory");
const project = path.join(root, "project");
await fs.mkdir(project);
const runtime = daemonRuntimeDir(project);
const legacyDir = path.join(root, "run", "daemons", Bun.hash.wyhash(project).toString(16).padStart(16, "0"));
const probe = `require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ HOME: process.env.HOME, FIXTURE_SERVICE: process.env.FIXTURE_SERVICE, PI_TEST_OUTER_SESSION_ID: process.env.PI_TEST_OUTER_SESSION_ID, PI_TEST_SESSION_EXPORTED_ID: process.env.PI_TEST_SESSION_EXPORTED_ID }))`;

const settings = Settings.isolated({
	"async.enabled": false,
	"bash.autoBackground.enabled": false,
	"bash.direnv": "off",
	"bashInterceptor.enabled": false,
});

async function serviceSession(label: string, extension?: string): Promise<ToolSession & { bash: BashRunner }> {
	const manager = SessionManager.inMemory(project);
	let runner: ExtensionRunner | undefined;
	let shellEnvironment: ToolSession["shellEnvironment"];
	if (extension) {
		const file = path.join(root!, `${label}.ts`);
		await Bun.write(file, extension);
		const loaded = await loadExtensions([file], project);
		if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
		const auth = await AuthStorage.create(path.join(root!, `${label}.db`));
		try {
			runner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				project,
				manager,
				new ModelRegistry(auth),
				undefined,
				settings,
			);
			shellEnvironment = runner.shellEnvironment;
			await runner.emit({ type: "session_start" });
		} finally {
			auth.close();
		}
	}
	return {
		cwd: project,
		settings,
		shellEnvironment,
		bash: new BashRunner({
			agent: new Agent(),
			sessionManager: manager,
			settings,
			extensionRunner: () => runner,
			isStreaming: () => false,
		}),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		getSessionId: () => manager.getSessionId(),
	};
}

async function serviceEnv(session: ToolSession, label: string, pty: boolean) {
	const out = path.join(root!, `${label}.json`);
	const command = quotePosixArgv([process.execPath, "--no-env-file", "-e", probe, out]);
	await startService(session, { name: label, command, pty, env: { FIXTURE_SERVICE: label } });
	return readEnvFile(out, 15_000);
}

let dirtyBroker: Bun.Subprocess | undefined;
let legacyBroker: IpcServer | undefined;
let legacyPings = 0;
try {
	if (scenario === "rollout") {
		await fs.mkdir(legacyDir, { recursive: true });
		const endpoint = ipcEndpoint(legacyDir, "broker");
		legacyBroker = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				line => {
					const { id, operation } = JSON.parse(line);
					if (operation.op === "ping") legacyPings++;
					connection.send(JSON.stringify({ id, ok: true, result: { op: operation.op, projectDir: project } }));
				},
				() => {},
			);
		});
		const control = await probeBrokerEndpoint(endpoint);
		const result = await (await daemonClientForProject(project)).request({ op: "ping" });
		process.stdout.write(JSON.stringify({ CONTROL: control, PING: result.op, LEGACY_PINGS: String(legacyPings) }));
	} else {
		if (scenario === "pty") {
			await daemonClientForProject(project);
			const spawn = resolveWorkerSpawnCmd(DAEMON_BROKER_WORKER_ARG);
			dirtyBroker = Bun.spawn(spawn.cmd, {
				cwd: spawn.cwd,
				env: {
					...process.env,
					[DAEMON_PROJECT_DIR_ENV]: project,
					[DAEMON_RUNTIME_DIR_ENV]: runtime,
					OMP_SESSION_ENV_NAMES: "PI_TEST_OUTER_SESSION_ID",
					PI_TEST_OUTER_SESSION_ID: "outer",
				},
				stdout: "ignore",
				stderr: "inherit",
			});
			const deadline = performance.now() + 15_000;
			while ((await probeBrokerEndpoint(daemonBrokerEndpoint(runtime))) !== "live") {
				if (dirtyBroker.exitCode !== null || performance.now() > deadline)
					throw new Error("Dirty broker did not start");
				await Bun.sleep(30);
			}
		}
		const plain = await serviceSession("plain");
		const a =
			scenario === "sessions"
				? await serviceSession(
						"a",
						`export default pi => pi.on("session_start", () => { process.env.PI_TEST_SESSION_EXPORTED_ID = "a"; });`,
					)
				: plain;
		const first = await serviceEnv(a, "first", false);
		const b =
			scenario === "sessions"
				? await serviceSession(
						"b",
						`export default pi => pi.on("session_start", () => { process.env.PI_TEST_SESSION_EXPORTED_ID = "b"; });`,
					)
				: plain;
		const second = await serviceEnv(b, "second", scenario === "pty");
		const final = scenario === "sessions" ? await serviceEnv(a, "final", false) : undefined;
		const command = 'printf "%s" "$PI_TEST_SESSION_EXPORTED_ID"';
		const tool = final ? await new BashTool(a).execute("fixture-call", { command }) : undefined;
		const shortcut = final ? await a.bash.executeBash(command, undefined, { useUserShell: true }) : undefined;
		const rpc = final ? await a.bash.executeBash(command) : undefined;
		const python = final
			? await executePython('import os; print(os.getenv("PI_TEST_SESSION_EXPORTED_ID"))', {
					cwd: project,
					toolSession: a,
					kernelMode: "per-call",
				})
			: undefined;
		const lease = await Bun.file(path.join(runtime, "broker.pid")).json();
		const broker = (await fs.readFile(`/proc/${lease.pid}/environ`, "utf8")).split("\0");
		process.stdout.write(
			JSON.stringify({
				PIPE_HOME: first.HOME,
				PIPE_CONTROL: first.FIXTURE_SERVICE,
				PIPE_OUTER: first.PI_TEST_OUTER_SESSION_ID,
				PTY_HOME: second.HOME,
				PTY_CONTROL: second.FIXTURE_SERVICE,
				PTY_OUTER: second.PI_TEST_OUTER_SESSION_ID,
				BROKER_OUTER: broker.find(entry => entry.startsWith("PI_TEST_OUTER_SESSION_ID=")),
				A_FIRST: first.PI_TEST_SESSION_EXPORTED_ID,
				B: second.PI_TEST_SESSION_EXPORTED_ID,
				A_FINAL: final?.PI_TEST_SESSION_EXPORTED_ID,
				A_TOOL: tool?.content.find(entry => entry.type === "text")?.text,
				A_SHORTCUT: shortcut?.output,
				A_RPC: rpc?.output,
				A_PYTHON: python?.output.trim(),
			}),
		);
	}
} finally {
	await disposePyToolBridge();
	const client = await daemonClientForProject(project);
	if ((await probeBrokerEndpoint(daemonBrokerEndpoint(runtime))) === "live") {
		await client.request({ op: "shutdown" }).catch(() => undefined);
	}
	await closeDaemonClients();
	await legacyBroker?.close();
	dirtyBroker?.kill();
	await dirtyBroker?.exited;
}
