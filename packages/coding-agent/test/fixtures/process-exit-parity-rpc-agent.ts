/**
 * An `omp --mode rpc` process for the single-session parity row: one top-level session that binds the process state,
 * an unbound helper session live beside it (the security scan as the shipping release ran it), and a finished worker
 * of the host's tree in the global agent lifecycle. RPC mode then serves the session until stdin ends, and exits as it
 * does. Each teardown step appends one line to the file `PARITY_TRACE` names: the lifecycle teardown, the worker's
 * dispose and its kind, the host's and the helper's own dispose, and each model client's drop.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";

const tracePath = process.env.PARITY_TRACE;
if (!tracePath) throw new Error("PARITY_TRACE is required");
const trace = (event: string): void => fs.appendFileSync(tracePath, `${event}\n`);

let host: AgentSession | undefined;
const lifecycleDispose = AgentLifecycleManager.prototype.dispose;
AgentLifecycleManager.prototype.dispose = function (
	this: AgentLifecycleManager,
	...args: Parameters<AgentLifecycleManager["dispose"]>
) {
	trace("lifecycle");
	return lifecycleDispose.apply(this, args);
};
const sessionDispose = AgentSession.prototype.dispose;
AgentSession.prototype.dispose = function (this: AgentSession, ...args: Parameters<AgentSession["dispose"]>) {
	trace(this === host ? "session" : "helper");
	return sessionDispose.apply(this, args);
};
const tinyTerminate = tinyTitleClient.terminate.bind(tinyTitleClient);
tinyTitleClient.terminate = async () => {
	trace("tiny");
	await tinyTerminate();
};
const embedTerminate = mnemopiEmbedClient.terminate.bind(mnemopiEmbedClient);
mnemopiEmbedClient.terminate = async () => {
	trace("embed");
	await embedTerminate();
};

const cwd = process.cwd();
const agentDir = path.join(cwd, "agent");
const authStorage = await AuthStorage.create(":memory:");
const modelRegistry = new ModelRegistry(authStorage);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected the bundled anthropic model");

async function start(options: { bind?: boolean; agentId?: string } = {}): Promise<AgentSession> {
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRegistry,
		sessionManager: SessionManager.create(cwd, path.join(agentDir, "sessions")),
		model,
		settings: Settings.isolated(),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		...(options.bind === false ? { bindProcessState: false } : {}),
		...(options.agentId ? { agentId: options.agentId } : {}),
	});
	return session;
}

host = await start();
await start({ bind: false, agentId: "Security-scan" });
const worker = {
	dispose: async (options?: { ownedJobsEnd?: string }) => {
		trace(`worker:${options?.ownedJobsEnd ?? "default"}`);
	},
} as unknown as AgentSession;
const ref = AgentRegistry.global().register({
	id: "Worker",
	displayName: "task",
	kind: "sub",
	parentId: host.getAgentId() ?? MAIN_AGENT_ID,
	rootOwner: host.getAgentRootOwner?.(),
	session: worker,
	status: "idle",
});
AgentLifecycleManager.global().adopt("Worker", { idleTtlMs: 0 }, ref);
await runRpcMode(host);
