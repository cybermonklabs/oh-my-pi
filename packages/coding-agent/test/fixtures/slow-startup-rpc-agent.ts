import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import type { RpcLiveSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-live";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC startup with one `session_start` handler that blocks and starts no turn. It reports on stderr when it returned,
// and the `input` handler whether it saw that return, so a test can order frames and turns against the startup.
const handlerMs = Number(process.env.OMP_STARTUP_HANDLER_MS ?? "8000");
/** How long the fake live session takes to connect; 0 connects at once. */
const liveStartMs = Number(process.env.OMP_LIVE_START_MS ?? "0");
/** Whether the `session_start` handler calls `pi.shutdown()` before it blocks; it reports the request on stderr. */
const shutdownDuringStartup = process.env.OMP_SHUTDOWN_DURING_STARTUP === "1";
/** Whether startup also waits for a form the host answers. */
const startupDialog = process.env.OMP_STARTUP_DIALOG === "1";
/** How long a `session_before_switch` handler holds a `new_session`; 0 registers none. */
const sessionChangeMs = Number(process.env.OMP_SESSION_CHANGE_MS ?? "0");
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const sessionManager = SessionManager.inMemory(process.cwd());
const runtime = new ExtensionRuntime();
let sessionStartReturned = false;
const extension = await loadExtensionFromFactory(
	pi => {
		pi.on("session_start", async (_event, ctx) => {
			if (shutdownDuringStartup) {
				ctx.shutdown();
				process.stderr.write(`startup-shutdown-requested ${Date.now()}\n`);
			}
			await Bun.sleep(handlerMs);
			if (startupDialog) {
				// RPC mode's UI context always provides formDialog.
				ctx.ui.notify(JSON.stringify((await ctx.ui.formDialog!("<form><input name='trust'></form>"))?.data));
			}
			process.stderr.write(`startup-handler-returned ${Date.now()}\n`);
			sessionStartReturned = true;
			return undefined;
		});
		pi.on("input", () => {
			const order = sessionStartReturned ? "after" : "before";
			process.stderr.write(`input-handler-ran ${order}-session-start ${Date.now()}\n`);
			return undefined;
		});
		if (sessionChangeMs > 0) {
			pi.on("session_before_switch", async () => {
				await Bun.sleep(sessionChangeMs);
				return undefined;
			});
		}
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"slow-startup",
);
const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
const mock = createMockModel({ handler: { content: ["ok"] } });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
	extensionRunner,
});

/** Stands in for the live controller, which needs an audio device and realtime credentials. */
class FakeLiveSession implements RpcLiveSession {
	muted = false;
	#stopped: Promise<void> | undefined;
	constructor(readonly options: LiveSessionControllerOptions) {}

	get sdpAnswer(): string | undefined {
		return this.options.sdpOffer === undefined ? undefined : `answer to ${this.options.sdpOffer}`;
	}

	async start(): Promise<void> {
		if (liveStartMs > 0) {
			// As in the real controller, a stop that arrives while the connect runs cancels it.
			this.options.callbacks.onPhase("connecting");
			await Bun.sleep(liveStartMs);
			if (this.#stopped) throw new Error("The live session stopped while connecting.");
		}
		this.options.callbacks.onPhase("listening");
	}

	toggleMute(): void {
		this.muted = !this.muted;
	}

	stop(): Promise<void> {
		// `onTerminal` retires the bridge, which stops the controller again.
		this.#stopped ??= (async () => {
			this.options.callbacks.onTerminal();
		})();
		return this.#stopped;
	}
}

await runRpcMode(session, { createLiveSession: options => new FakeLiveSession(options) });
