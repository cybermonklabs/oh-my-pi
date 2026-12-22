/**
 * Shared by the hashline snapshot tests: a tool session with a 64-column read cap and read
 * summaries off, a tool result's text, and an edit applied through a result's hashline header.
 */
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgReadSummarizeEnabled, cfgToolsOutputMaxColumns } from "@oh-my-pi/pi-coding-agent/tools/settings";

const HASHLINE_HEADER_LINE = /^\[([^#\r\n]+)#([0-9A-F]{4})\]$/m;
export const COLUMN_CAP = 64;

export function textOutput(result: AgentToolResult<unknown>): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

export function createSession(cwd: string, overrides: Record<string, unknown> = {}): ToolSession {
	const settings = Settings.isolated(overrides);
	cfgToolsOutputMaxColumns.set(settings, COLUMN_CAP);
	cfgReadSummarizeEnabled.set(settings, false);
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings,
		enableLsp: false,
	};
}

export function extractHeader(text: string): { header: string; tag: string; relPath: string } {
	const match = HASHLINE_HEADER_LINE.exec(text);
	if (!match) throw new Error(`no hashline header in:\n${text}`);
	const [header, relPath, tag] = match;
	return { header: header!, tag: tag!, relPath: relPath! };
}

export async function applyEditWithTag(args: {
	session: ToolSession;
	header: string;
	patchBody: string;
}): Promise<void> {
	const patchInput = `${args.header}\n${args.patchBody}`;
	await new EditTool(args.session, "hashline").execute("call-edit", { input: patchInput });
}
