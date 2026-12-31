/**
 * `/pause` in subagent workers.
 *
 * A worker thread has a pause gate of its own, which its agent loops poll and its requests wait on. This service keeps
 * the user's part of it equal to main's, so `/pause` freezes a subagent wherever it runs. A host's own hold on main's
 * gate (a project move) stays there: it freezes the sessions of the main thread, and a worker's writers by other means.
 */
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { ThreadService } from "../services";
import { ignoreSettle, PeerCleanups, type WireCallback } from "./support";

/** Boot globals of {@link pauseThreadService}. */
interface PauseServiceGlobals {
	/** Calls `apply` with the state now, before it answers, and after every change. */
	watch(apply: WireCallback<[paused: boolean]>): void | Promise<void>;
}

const watchers = new PeerCleanups("pause");

function isPauseGlobals(value: unknown): value is PauseServiceGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "watch") === "function";
}

export const pauseThreadService: ThreadService = {
	name: "pause",

	globals(peer): PauseServiceGlobals {
		return {
			watch: apply => {
				const push = (): void => ignoreSettle(apply(agentPauseGate.userPaused));
				watchers.track(peer.threadId, agentPauseGate.onChange(push));
				push();
			},
		};
	},

	onWorkerExit(peer): void {
		watchers.release(peer.threadId);
	},

	async boot(globals: unknown): Promise<void> {
		if (!isPauseGlobals(globals)) throw new Error("pause service: malformed boot globals");
		await globals.watch(paused => {
			if (paused) agentPauseGate.pause();
			else agentPauseGate.resume();
		});
	},
};
