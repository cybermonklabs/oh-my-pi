import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

/** Commands shared by source and binary RPC hosts; no workspace value imports. */
export function registerProbeCommands(pi: ExtensionAPI): void {
	pi.registerCommand("own-user", {
		handler: async () => {
			await pi.sendUserMessage("extension owned failure");
		},
	});
	pi.registerCommand("own-custom", {
		handler: async () => {
			pi.sendMessage(
				{ customType: "extension-own-turn", content: "extension owned failure", display: true },
				{ triggerTurn: true },
			);
		},
	});
	pi.registerCommand("own-queue", {
		handler: async (_args, ctx) => {
			await pi.sendUserMessage("extension queued", { deliverAs: "followUp" });
			ctx.ui.notify("extension queued");
		},
	});
	pi.registerCommand("local", {
		handler: async (_args, ctx) => {
			ctx.ui.notify("local complete");
		},
	});
}
