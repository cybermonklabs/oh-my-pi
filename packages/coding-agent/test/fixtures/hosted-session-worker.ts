/**
 * Worker fixture that hosts a real session, as a subagent worker does: every thread service over a real link,
 * so the session's registry is a proxy of main's and main mirrors the session through its publisher. The probe
 * opens a session on a journal here and runs its transitions.
 */
import * as path from "node:path";
import { type MessagePort, parentPort } from "node:worker_threads";
// As the subagent entry does: this thread's log records go to main (the logger service requires it).
import "../../src/thread/worker-log-install";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "../../src/sdk";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createAgentSession } from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface HostedSessionProbe {
	/** Open the main agent's session on `sessionFile`, in `cwd`. */
	open(sessionFile: string, cwd: string): Promise<void>;
	/** The session's switch to `sessionFile`. */
	switchTo(sessionFile: string): Promise<boolean>;
	/** The session's switch to `sessionFile` with the agent emitting `text` while the switch runs. */
	switchWithEvent(sessionFile: string, text: string): Promise<boolean>;
	/** The session's `/new`; resolves with the new journal. */
	startNew(): Promise<string | undefined>;
	/** The session's `/move` to `cwd`, its journal into `sessionDir`; resolves with the moved journal. */
	move(cwd: string, sessionDir: string): Promise<string | undefined>;
	/** A note the session gets as a steer with no turn, as pi-envoy sends its notices. */
	note(text: string): Promise<void>;
	close(): Promise<void>;
}

function isTestGlobals(value: unknown): value is { ready(probe: HostedSessionProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

let session: AgentSession | undefined;
/** Set by {@link HostedSessionProbe.switchWithEvent}; the next `session_switch` hook emits it, once. */
let eventInSwitchHook: string | undefined;

function opened(): AgentSession {
	if (!session) throw new Error("hosted session fixture: no session is open");
	return session;
}

const probe: HostedSessionProbe = {
	async open(sessionFile, cwd) {
		const authStorage = createInMemoryAuthStorage();
		const sessionManager = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			new FileSessionStorage(),
			{
				suppressBreadcrumb: true,
				throwIfMissing: true,
			},
		);
		({ session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
			sessionManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			extensions: [
				pi => {
					pi.on("session_switch", async () => {
						const content = eventInSwitchHook;
						if (content === undefined) return;
						eventInSwitchHook = undefined;
						opened().agent.emitExternalEvent({
							type: "message_end",
							message: createAssistantMessage(content),
						});
					});
				},
			],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		}));
	},
	switchTo: sessionFile => opened().switchSession(sessionFile),
	async switchWithEvent(sessionFile, text) {
		eventInSwitchHook = text;
		const result = await opened().switchSession(sessionFile);
		if (eventInSwitchHook !== undefined) throw new Error("the session_switch hook never emitted the event");
		return result;
	},
	async startNew() {
		await opened().newSession();
		return opened().sessionFile;
	},
	async move(cwd, sessionDir) {
		await opened().moveSession(cwd, sessionDir);
		return opened().sessionFile;
	},
	async note(text) {
		await opened().sendCustomMessage(
			{ customType: "probe-note", content: text, display: true },
			{ deliverAs: "steer", triggerTurn: false },
		);
	},
	async close() {
		await session?.dispose();
		session = undefined;
	},
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");
port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "hosted-session-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	for (const service of THREAD_SERVICES) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of THREAD_SERVICES) await service.boot?.(globals[service.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("hosted session fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
