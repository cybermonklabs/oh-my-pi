// Change tracking probe (INFRA-8609, scratch): writes every tool call of this process, subagents' too, to TRACK_OUT.
//   start {id, tool, args, at}
//   end   {id, tool, at, isError, text, details}   text and details as the tool returned them
import * as fs from "node:fs";

interface ToolEvent {
	toolCallId: string;
	toolName: string;
	args?: unknown;
	result?: unknown;
	isError?: boolean;
}
interface ProbeApi {
	on(event: "tool_execution_start" | "tool_execution_end", handler: (event: ToolEvent) => void): void;
}

export default function trackProbe(pi: ProbeApi) {
	const out = process.env.TRACK_OUT;
	if (!out) return;
	const write = (r: Record<string, unknown>) =>
		fs.appendFileSync(out, `${JSON.stringify({ at: performance.timeOrigin + performance.now(), pid: process.pid, ...r })}\n`);
	pi.on("tool_execution_start", e => write({ kind: "start", id: e.toolCallId, tool: e.toolName, args: e.args }));
	pi.on("tool_execution_end", e => {
		const result = (e.result ?? {}) as { content?: { type: string; text?: string }[]; details?: Record<string, unknown> };
		const { trace: _trace, ...details } = result.details ?? {};
		write({
			kind: "end",
			id: e.toolCallId,
			tool: e.toolName,
			isError: e.isError,
			text: (result.content ?? []).map(c => c.text ?? "").join("\n"),
			details,
		});
	});
}
