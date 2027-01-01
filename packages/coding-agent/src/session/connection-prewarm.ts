/**
 * Connection warm-ups a session starts on its own: the HTTP `HEAD` to the active model's host and the Codex
 * websocket. A paused process opens no provider connection, and a warm-up deferred to the resume would only race the
 * turn it was meant to speed up for the same socket, so while the pause gate is engaged a session skips them.
 */
import { agentPauseGate, type DispatchHold } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { prewarmModelConnection } from "@oh-my-pi/pi-ai/providers/connection-prewarm";

/** Fire-and-forget HTTP warm-up of `model`'s host, skipped also when a pause lands while the request is prepared. */
export function prewarmUnlessPaused(model: Model<Api>): void {
	if (!agentPauseGate.paused) void prewarmModelConnection(model, { skipIf: () => agentPauseGate.paused });
}

/** The Codex websocket warm-up's `beforeDispatch`: a pause that landed since it began fails it. */
export const codexPrewarmHold: DispatchHold = () => {
	if (agentPauseGate.paused) throw new Error("Connection prewarm skipped while paused");
};
