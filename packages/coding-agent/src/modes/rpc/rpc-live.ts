/**
 * GPT live voice sessions for RPC mode: binds a {@link LiveSessionController} to the
 * RPC AgentSession (so delegated work runs with the host's tools) and forwards its
 * callbacks as unsolicited `live_*` frames.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { toError } from "@oh-my-pi/pi-utils";
import { LiveSessionController, type LiveSessionControllerOptions } from "../../live/controller";
import { LIVE_VOICE_MODELS } from "../../live/models";
import { resolveLiveVoice } from "../../live/settings";
import type { AgentSession } from "../../session/agent-session";
import type { LiveCallStatus, SlashCommandLiveHost } from "../../slash-commands/types";
import { RPC_LEVELS_INTERVAL_MS, RpcLevelsThrottle } from "./rpc-levels-throttle";
import type { RpcLiveFrame } from "./rpc-types";

/** The controller surface the RPC bridge drives. */
export type RpcLiveSession = Pick<LiveSessionController, "start" | "stop" | "toggleMute" | "muted" | "sdpAnswer">;

/** Builds the controller for one live session; tests substitute a fake. */
export type RpcLiveSessionFactory = (options: LiveSessionControllerOptions) => RpcLiveSession;

/** `live_start` / `live_connect` parameters. */
export interface RpcLiveStartOptions {
	voice?: string;
	instructions?: string;
	/** Caller-owned WebRTC offer (`live_connect`); the result then carries the SDP answer. */
	sdpOffer?: string;
}

/**
 * A started live session: the voice requested (absent: the service's own), plus the SDP answer for an `sdpOffer`
 * session.
 */
export interface RpcLiveStartResult {
	voice?: string;
	sdpAnswer?: string;
}

/** Visible assistant text: text blocks only, no thinking or tool calls. Shared with interactive mode. */
export function extractVisibleAssistantText(message: AssistantMessage): string {
	let text = "";
	for (const content of message.content) {
		if (content.type === "text") text += content.text;
	}
	return text.trim();
}

/** What {@link RpcLiveBridge.status} says of a session beyond its controller's state. */
interface RpcLiveCall {
	provider: string | undefined;
	voice: string | undefined;
	since: Date;
	open: boolean;
}

/** Owns at most one live session for an RPC server: the one its `live_*` commands and a typed `/live` drive. */
export class RpcLiveBridge implements SlashCommandLiveHost {
	readonly #session: AgentSession;
	readonly #output: (frame: RpcLiveFrame) => void;
	readonly #createSession: RpcLiveSessionFactory;
	readonly #levels: RpcLevelsThrottle<{ input: number; output: number }>;
	readonly #startRefusal: () => string | undefined;

	/** Set from construction until the controller has fully stopped (connecting, active, closing). */
	#controller: RpcLiveSession | undefined;
	#closing: Promise<void> | undefined;
	/** Set and cleared with {@link #controller}. */
	#call: RpcLiveCall | undefined;
	/** The latest session a caller of {@link stop} ended: its start fails for no other reason. */
	#stopRequested: RpcLiveSession | undefined;

	/** @param startRefusal why the host cannot start a session now, read at every start; undefined when it can */
	constructor(
		session: AgentSession,
		output: (frame: RpcLiveFrame) => void,
		createSession: RpcLiveSessionFactory = options => new LiveSessionController(options),
		levelsIntervalMs = RPC_LEVELS_INTERVAL_MS,
		startRefusal: () => string | undefined = () => undefined,
	) {
		this.#session = session;
		this.#output = output;
		this.#createSession = createSession;
		this.#startRefusal = startRefusal;
		this.#levels = new RpcLevelsThrottle(levelsIntervalMs, ({ input, output }) =>
			this.#output({ type: "live_levels", input, output }),
		);
	}

	/** Whether a session is connecting, active, or closing. */
	get active(): boolean {
		return this.#controller !== undefined;
	}

	/** Connects a live session and resolves once it is recording (or, with `sdpOffer`, once the call is signaled). */
	async start(options: RpcLiveStartOptions = {}): Promise<RpcLiveStartResult> {
		const refusal = this.#startRefusal();
		if (refusal) throw new Error(refusal);
		if (this.#controller) throw new Error("A live session is already active");
		const voice = resolveLiveVoice(this.#session.settings, options.voice);
		const call: RpcLiveCall = { provider: undefined, voice, since: new Date(), open: false };
		let terminated = false;
		const controller = this.#createSession({
			session: this.#session,
			extractAssistantText: extractVisibleAssistantText,
			voice,
			instructions: options.instructions,
			sdpOffer: options.sdpOffer,
			callbacks: {
				onPhase: phase => this.#output({ type: "live_phase", phase }),
				onLevels: (input, output) => {
					if (!terminated) this.#levels.queue({ input, output });
				},
				onTranscript: transcript => {
					if (!transcript) return;
					this.#output({
						type: "live_transcript",
						role: transcript.role,
						turn: transcript.turn,
						text: transcript.text,
						final: transcript.final,
					});
				},
				onTerminal: error => {
					if (terminated) return;
					terminated = true;
					this.#levels.flush();
					this.#output(error ? { type: "live_end", error: error.message } : { type: "live_end" });
					this.#retire(controller);
				},
				onVoiceModel: model => {
					call.provider = LIVE_VOICE_MODELS[model].provider;
				},
			},
		});
		this.#controller = controller;
		this.#call = call;
		try {
			await controller.start();
		} catch (cause) {
			await this.#retire(controller);
			throw toError(cause);
		}
		call.open = true;
		if (options.sdpOffer === undefined) return { voice };
		const sdpAnswer = controller.sdpAnswer;
		if (sdpAnswer === undefined) {
			await this.#retire(controller);
			throw new Error("The live session stopped before its SDP answer was available");
		}
		return { voice, sdpAnswer };
	}

	async open(): Promise<LiveCallStatus> {
		const starting = this.start();
		const controller = this.#controller;
		try {
			await starting;
		} catch (cause) {
			if (!controller || this.#stopRequested !== controller) throw cause;
		}
		return this.status();
	}

	status(): LiveCallStatus {
		const controller = this.#controller;
		const call = this.#call;
		if (!controller || !call || this.#closing) return { state: "off" };
		const { provider, voice, since } = call;
		return { state: call.open ? "open" : "starting", provider, voice, since, muted: controller.muted };
	}

	/** Stops the active session; resolves once it has stopped. No-op without one. */
	async stop(): Promise<void> {
		const controller = this.#controller;
		if (!controller) return;
		this.#stopRequested = controller;
		await this.#retire(controller);
	}

	/** Sets (or toggles when omitted) microphone mute. */
	setMuted(muted?: boolean): { muted: boolean } {
		const controller = this.#controller;
		if (!controller || this.#closing) throw new Error("No live session is active");
		if (muted === undefined || muted !== controller.muted) controller.toggleMute();
		return { muted: controller.muted };
	}

	/** Stops `controller` and releases the slot once it has fully stopped. Idempotent. */
	#retire(controller: RpcLiveSession): Promise<void> {
		if (this.#controller !== controller) return Promise.resolve();
		this.#closing ??= controller.stop().finally(() => {
			if (this.#controller !== controller) return;
			this.#controller = undefined;
			this.#call = undefined;
			this.#closing = undefined;
			// Levels never follow `live_end`.
			this.#levels.cancel();
		});
		return this.#closing;
	}
}
