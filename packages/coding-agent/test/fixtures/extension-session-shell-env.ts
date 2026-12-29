import * as path from "node:path";
import { getShellConfig } from "@oh-my-pi/pi-utils/procmgr";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type { ExtensionAgentIdentity } from "../../src/extensibility/extensions/types";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { quotePosixArgv } from "../../src/utils/shell-quote";

const name = "PI_TEST_SESSION_SCOPED_ENV";
const subagent: ExtensionAgentIdentity = { kind: "sub", id: "0-Task", name: "task", depth: 1, parentId: "Main" };
const [scenario, dir] = process.argv.slice(2);
if (!dir) throw new Error("Expected a fixture directory");
const settings = await Settings.init({ inMemory: true, cwd: dir });
const auth = await AuthStorage.create(path.join(dir, "auth.db"));
const registry = new ModelRegistry(auth);
const extensionPath = path.join(dir, "fixture.ts");
const startup =
	scenario === "factory"
		? `process.env.${name} = "factory";`
		: `
	const exportId = (_, ctx) => { process.env.${name} = ctx.sessionManager.getSessionId(); };
	pi.on("session_start", exportId);
	pi.on("session_switch", exportId);
`;
await Bun.write(extensionPath, `export default function(pi) { ${startup} }`);

async function session(agent?: ExtensionAgentIdentity) {
	const manager = SessionManager.inMemory(dir);
	const loaded = await loadExtensions([extensionPath], dir!);
	if (loaded.errors.length) throw new Error(JSON.stringify(loaded.errors));
	const runner = new ExtensionRunner(
		loaded.extensions,
		loaded.runtime,
		dir!,
		manager,
		registry,
		undefined,
		settings,
		undefined,
		undefined,
		agent,
	);
	return { manager, runner };
}

try {
	const initially = scenario === "factory" ? undefined : getShellConfig().env[name];
	const { manager, runner } = await session();
	async function run(command: string, owner = runner): Promise<string> {
		const result = await executeBash(command, {
			cwd: dir,
			timeout: 10_000,
			settings,
			shellEnvironment: owner.shellEnvironment,
			sessionKey: manager.getSessionId(),
		});
		if (result.exitCode !== 0) throw new Error(result.output);
		return result.output;
	}
	const readValue = `printf '%s' "$${name}"`;
	const nested = new URL("../../src/subprocess/worker-client.ts", import.meta.url).pathname;
	const nestedOutput = `import {brokerEnvFromParent} from ${JSON.stringify(nested)}; process.stdout.write(brokerEnvFromParent({})[${JSON.stringify(name)}] ?? "clean");`;
	if (scenario !== "factory") await runner.emit({ type: "session_start" });
	const firstId = manager.getSessionId();
	const first = await run(readValue);
	const names = await run("printf '%s' \"$OMP_SESSION_ENV_NAMES\"");
	let persistent: string | undefined;
	let secondId: string | undefined;
	if (scenario === "switch") {
		await manager.newSession();
		await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		secondId = manager.getSessionId();
	} else if (scenario === "persistent") {
		await run("export PI_TEST_PERSISTENT_MARK=kept");
		await runner.emit({ type: "session_start" });
		persistent = await run("printf '%s' \"$PI_TEST_PERSISTENT_MARK\"");
	} else if (scenario === "subagent") {
		const child = await session(subagent);
		await child.runner.emit({ type: "session_start" });
		await run("true", child.runner);
	}
	const final = await run(readValue);
	const nestedResult =
		scenario === "factory"
			? await run(quotePosixArgv([process.execPath, "--no-env-file", "-e", nestedOutput]))
			: undefined;
	process.stdout.write(
		JSON.stringify({ initially, firstId, first, names, secondId, persistent, final, nestedResult }),
	);
} finally {
	auth.close();
}
