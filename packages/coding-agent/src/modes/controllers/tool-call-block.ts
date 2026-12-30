import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isReplyWrite } from "@oh-my-pi/pi-tui/chat/reply-write";
import { ToolExecutionComponent, type ToolExecutionHandle } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { createReplyWriteComponent } from "@oh-my-pi/pi-tui/prompt/interactive-context-helpers";
import { settings } from "../../config/settings";
import type { SessionManager } from "../../session/session-manager";
import type { InteractiveModeContext } from "../types";
import { cfgTerminalShowImages } from "../settings";

/** A tool call about to get its transcript block. */
export interface ToolCallBlockSpec {
	/** Renderer name (`toolRenderName`). */
	readonly name: string;
	readonly args: unknown;
	readonly tool: AgentTool | undefined;
	readonly id: string;
	/** Directory the call's relative paths resolve against. */
	readonly cwd: string;
}

/**
 * The block a tool call opens in the interactive transcript: a reply block for a built-in
 * `write` to a reply URL (`out://`, see {@link isReplyWrite}), a tool card for anything else.
 * Shared by the live event path and the transcript rebuild so both draw a call the same way.
 */
export function createToolCallBlock(ctx: InteractiveModeContext, call: ToolCallBlockSpec): ToolExecutionHandle {
	const builtIn = ctx.viewSession.hasBuiltInTool(call.name);
	if (builtIn && isReplyWrite(call.name, call.args) === true) {
		const reply = createReplyWriteComponent(ctx);
		reply.updateArgs(call.args);
		return reply;
	}
	// The session the call ran in: a bash card's replay opens its trace's whole history from its artifacts. A collab
	// guest's calls ran on the host, whose artifacts are not here.
	const sessionManager = ctx.viewSession.sessionManager;
	const component = new ToolExecutionComponent(
		call.name,
		call.args,
		{
			useBuiltInRenderer: builtIn,
			showImages: cfgTerminalShowImages.get(settings),
			artifactPath: ctx.collabGuest ? undefined : url => sessionArtifactPath(sessionManager, url),
		},
		call.tool,
		ctx.ui,
		call.cwd,
		call.id,
	);
	return component;
}

/**
 * The file of a session artifact (`artifact://<id>`, or its bare id) in `sessionManager`'s store, or null when gone;
 * rejects when the system refuses the store's read, which a replay reads again later.
 */
export function sessionArtifactPath(
	sessionManager: Pick<SessionManager, "getArtifactPath">,
	url: string,
): Promise<string | null> {
	return sessionManager.getArtifactPath(url.startsWith("artifact://") ? url.slice("artifact://".length) : url);
}
