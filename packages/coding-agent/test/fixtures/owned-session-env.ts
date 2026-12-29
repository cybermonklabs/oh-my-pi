import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts, setJsEvalWorkerFactoriesForTests } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { discoverAndLoadMCPTools } from "../../src/mcp/loader";
import { AuthStorage } from "../../src/session/auth-storage";
import { BashRunner } from "../../src/session/bash-runner";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { quotePosixArgv } from "../../src/utils/shell-quote";

const [scenario, fixtureDir] = process.argv.slice(2);
if (!fixtureDir) throw new Error("Expected a fixture directory");
const cwd = fixtureDir;
const settings = Settings.isolated({ "bash.direnv": "off", "bash.autoBackground.enabled": false });
const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
const registry = new ModelRegistry(auth);
const workerKey = "FIXTURE_SESSION_WORKER";
const hookKey = "FIXTURE_HOOK_RETURN";
const hookWrite = "FIXTURE_HOOK_WRITE";
const bunKey = "FIXTURE_BUN_ALIAS";

async function makeSession(label: string, extension: string) {
	const file = path.join(cwd, `${label}.ts`);
	await Bun.write(file, extension);
	const loaded = await loadExtensions([file], cwd);
	if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
	const manager = SessionManager.inMemory(cwd);
	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, manager, registry, undefined, settings);
	const bash = new BashRunner({
		agent: new Agent(),
		sessionManager: manager,
		settings,
		extensionRunner: () => runner,
		isStreaming: () => false,
	});
	const session: ToolSession = {
		cwd,
		settings,
		hasUI: false,
		get shellEnvironment() {
			return runner.shellEnvironment;
		},
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		getSessionId: () => manager.getSessionId(),
	};
	await runner.emit({ type: "session_start" });
	return { session, manager, runner, bash };
}

const nestedCommand = (key: string) =>
	quotePosixArgv([
		process.execPath,
		"--no-env-file",
		"-e",
		`import { brokerEnvFromParent } from ${JSON.stringify(new URL("../../src/subprocess/worker-client.ts", import.meta.url).pathname)};
	const key = ${JSON.stringify(key)};
	console.log(JSON.stringify({ shell: process.env[key], names: process.env.OMP_SESSION_ENV_NAMES, shared: brokerEnvFromParent({})[key] ?? "clean" }));`,
	]);

try {
	if (scenario === "shell-hook") {
		const a = await makeSession(
			"a",
			`export default pi => pi.registerTool({
			name: "bash", label: "Bash", description: "fixture", parameters: { type: "object", properties: {} },
			execute() { throw new Error("Expected the user Bash hook"); },
			shellEnv() { process.env.${hookWrite} = "owned-A"; return { ${hookKey}: "returned-A" }; },
		});`,
		);
		const b = await makeSession("b", "export default () => {};");
		const result = await a.bash.executeBash(nestedCommand(hookKey), undefined, { useUserShell: true });
		const own = await a.bash.executeBash(`printf '%s' "$${hookWrite}"`);
		const other = await b.bash.executeBash(`printf '%s' "$${hookWrite}"`);
		console.log(
			JSON.stringify({
				...JSON.parse(result.output),
				own: own.output,
				other: other.output,
				host: process.env[hookWrite],
			}),
		);
	} else if (scenario === "bun-env") {
		const a = await makeSession("a", `export default () => { Bun.env.${bunKey} = "a"; };`);
		const b = await makeSession("b", `export default () => { globalThis.Bun["env"].${bunKey} = "b"; };`);
		const same = await a.bash.executeBash(nestedCommand(bunKey));
		const other = await b.bash.executeBash(`printf '%s' "$${bunKey}"`);
		console.log(JSON.stringify({ ...JSON.parse(same.output), other: other.output, host: Bun.env[bunKey] }));
	} else if (scenario === "late-switch") {
		const gate = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<string>();
		Object.assign(globalThis, { fixtureGate: gate, fixtureFinished: finished });
		const { manager, runner, bash } = await makeSession(
			"a",
			`export default pi => {
			pi.on("session_start", () => {
				process.env.${workerKey} = "a";
				process.env.FIXTURE_A_ONLY = "a-only";
				void globalThis.fixtureGate.promise.then(() => {
					process.env.${workerKey} = "late-a";
					globalThis.fixtureFinished.resolve(process.env.${workerKey});
				});
			});
			pi.on("session_switch", () => { process.env.${workerKey} = "b"; });
		};`,
		);
		const command = `printf '%s:%s' "$${workerKey}" "$FIXTURE_A_ONLY"`;
		const before = await bash.executeBash(command);
		await manager.newSession();
		await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		const switched = await bash.executeBash(command);
		gate.resolve();
		const delayed = await finished.promise;
		const after = await bash.executeBash(command);
		console.log(JSON.stringify({ before: before.output, switched: switched.output, delayed, after: after.output }));
	} else if (scenario === "worker-thread") {
		const { session, manager } = await makeSession("a", `export default () => { process.env.${workerKey} = "a"; };`);
		let attempts = 0;
		const restore = setJsEvalWorkerFactoriesForTests({
			spawnProcess() {
				attempts++;
				throw new Error("exercise the real Bun Worker fallback");
			},
		});
		try {
			const result = await executeJs(
				`return (env("${workerKey}") ?? "missing") + ":" + env("HOME") + ":" + (env("__PI_NATIVES_DIR_HANDOFF") ?? "none");`,
				{ cwd, sessionId: manager.getSessionId(), session },
			);
			console.log(JSON.stringify({ output: result.output.trim(), attempts: String(attempts) }));
		} finally {
			restore();
		}
	} else if (scenario === "workers") {
		const a = await makeSession("a", `export default () => { process.env.${workerKey} = "a"; };`);
		const b = await makeSession("b", `export default () => { process.env.${workerKey} = "b"; };`);
		const jsResults = await Promise.all(
			[a, b].map(({ session, manager }) =>
				executeJs(`return (env("${workerKey}") ?? "missing") + ":" + env("HOME");`, {
					cwd,
					sessionId: manager.getSessionId(),
					session,
				}),
			),
		);
		const server = new URL("./session-owned-mcp.ts", import.meta.url).pathname;
		await Bun.write(
			path.join(cwd, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					fixture: {
						command: process.execPath,
						args: ["--no-env-file", server],
						env: { FIXTURE_MCP_CONTROL: "explicit" },
					},
				},
			}),
		);
		const mcpResults = await Promise.all(
			[a, b].map(({ session }) =>
				discoverAndLoadMCPTools(cwd, {
					cacheStorage: null,
					getSessionEnvironment: () => session.shellEnvironment,
				}),
			),
		);
		try {
			for (const { manager } of mcpResults) await manager.waitForStartup(10_000);
			const describe = (version: string | undefined) => version?.split(":") ?? [];
			const first = mcpResults.map(({ manager, errors }) => {
				const connection = manager.getConnection("fixture");
				if (!connection) throw new Error(JSON.stringify(errors));
				return describe(connection.serverInfo.version);
			});
			const reconnected = await mcpResults[0]!.manager.reconnectServer("fixture", { manual: true });
			const restart = describe(reconnected?.serverInfo.version);
			console.log(
				JSON.stringify({
					jsA: jsResults[0]?.output.trim(),
					jsB: jsResults[1]?.output.trim(),
					mcpA: first[0]?.slice(0, 2).join(":"),
					mcpB: first[1]?.slice(0, 2).join(":"),
					reconnect: restart.slice(0, 2).join(":"),
					replaced: String(first[0]?.[2] !== restart[2] && !!restart[2]),
				}),
			);
		} finally {
			await Promise.all(mcpResults.map(({ manager }) => manager.disconnectAll()));
		}
	} else {
		throw new Error(`Unknown fixture ${scenario}`);
	}
} finally {
	await disposeAllVmContexts();
	auth.close();
}
