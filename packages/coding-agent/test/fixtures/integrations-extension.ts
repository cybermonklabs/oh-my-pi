import type { ExtensionAPI, SessionReducer } from "@oh-my-pi/pi-coding-agent";

/** Counts deliveries without carrying their raw bodies. */
export const threadCountReducer: SessionReducer<{ count: number }, number> = {
	id: "fixture.thread-deliveries",
	version: 1,
	scope: "file",
	retains: "the number of thread-probe deliveries",
	init: () => ({ count: 0 }),
	step(state, entry) {
		if (entry.type === "custom" && entry.customType === "thread-probe-delivery") state.count++;
	},
	read: state => state.count,
	validate: (state): state is { count: number } =>
		typeof state === "object" && state !== null && "count" in state && Number.isSafeInteger(state.count),
};

/** Registers a command named after the thread that ran the factory. */
export default function threadProbeExtension(pi: ExtensionAPI): void {
	pi.registerCarryRule("thread-probe-delivery", "none");
	pi.registerSessionReducer(threadCountReducer);
	pi.registerCommand(`thread-${Bun.isMainThread ? "main" : "worker"}`, {
		description: "Reports which thread bound this extension",
		handler: async () => {},
	});
}
