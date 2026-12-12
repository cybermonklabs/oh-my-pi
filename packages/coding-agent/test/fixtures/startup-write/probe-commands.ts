import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** Fixture-only extension-UI control; reset the supplied host, not an RPC wire command. */
export async function resetProbeSessionContext(session: AgentSession, ctx: ExtensionContext): Promise<void> {
	const resetting = session.resetSessionContext();
	ctx.ui.notify(`reset-context:barrier:${session.isStartupMessageBarrierOpen ? "open" : "closed"}`);
	const result = await resetting;
	if (result !== undefined) await session.sessionManager.flush();
	ctx.ui.notify(`reset-context:${result === undefined ? "cancelled" : "completed"}`);
}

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
