import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
	headlessSlashCommandHost,
	listUserInputBuiltinCommands,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

/**
 * Real RPC mode (`BRIDGE_HEADLESS=1`: `--no-ui`) with a scripted model and a bridge extension. Each command
 * appends what it found as one JSON line to `bridge-results.jsonl` in the working directory:
 * - `/bridge <text>`: the `pi.sendUserInput(<text>)` result;
 * - `/bridge-builtins`: each built-in's `terminalOnly` mark from `listUserInputBuiltinCommands()`;
 * - `/bridge-check`: {@link check} for this session's extension;
 * - `/bridge-child`: {@link check} for the extension of a second session in this process, wired as the task
 *   executor wires a subagent's;
 * - `/bridge-print`: {@link check} for this session's extension, then for a second session wired as print mode
 *   wires its own, then for this session's extension again once that session is disposed.
 */
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));

const HOST_FEATURE_INPUTS = [
	"/goal show",
	"/guided-goal ship the release",
	"/loop 3 check the build",
	"/plan off",
	"/live status",
];

function report(value: unknown): void {
	fs.appendFileSync(path.join(process.cwd(), "bridge-results.jsonl"), `${JSON.stringify(value)}\n`);
}

function marks(): Record<string, boolean> {
	return Object.fromEntries(listUserInputBuiltinCommands().map(command => [command.name, command.terminalOnly]));
}

/** The marks an extension reads, and the answer `pi.sendUserInput` gives each host-feature input. */
async function check(pi: ExtensionAPI) {
	const listed = marks();
	const answers = [];
	for (const text of HOST_FEATURE_INPUTS) answers.push({ text, result: await pi.sendUserInput(text) });
	return { listed, answers };
}

async function createSession(name: string, factory: ExtensionFactory): Promise<AgentSession> {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, process.cwd(), new EventBus(), runtime, name);
	const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: createMockModel({ handler: { content: ["ok"] } }).stream,
	});
	return new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, "title.icons": "boring" }),
		modelRegistry,
		extensionRunner,
	});
}

/** A second session in this process, its extension's API, and {@link check} run in that extension's scope. */
async function secondSession(name: string) {
	let api: ExtensionAPI | undefined;
	const session = await createSession(name, pi => {
		api = pi;
	});
	if (!api) throw new Error(`${name} extension factory did not run`);
	const runner = session.extensionRunner!;
	const secondApi = api;
	return { session, check: () => runner.runScoped(() => check(secondApi)) };
}

const reportErrors = {
	reportSendError: (_action: string, error: Error) => report({ error: error.message }),
	reportRuntimeError: (error: { error: string }) => report({ error: error.error }),
};

const session = await createSession("bridge", pi => {
	pi.registerCommand("bridge", {
		handler: async args => {
			report(await pi.sendUserInput(args));
		},
	});
	pi.registerCommand("bridge-builtins", {
		handler: async () => {
			report(marks());
		},
	});
	pi.registerCommand("bridge-check", {
		handler: async () => {
			report(await check(pi));
		},
	});
	pi.registerCommand("bridge-child", {
		handler: async () => {
			const child = await secondSession("child");
			await initializeExtensions(child.session, reportErrors);
			report(await child.check());
			await child.session.dispose();
		},
	});
	pi.registerCommand("bridge-print", {
		handler: async () => {
			const printed = await secondSession("printed");
			await initializeExtensions(printed.session, {
				...reportErrors,
				slashCommandHost: headlessSlashCommandHost(printed.session),
			});
			report(await check(pi));
			report(await printed.check());
			await printed.session.dispose();
			report(await check(pi));
		},
	});
});
await runRpcMode(session, { headless: Bun.env.BRIDGE_HEADLESS === "1" });
