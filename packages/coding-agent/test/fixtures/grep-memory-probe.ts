import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";

// One grep in a fresh process: its peak resident memory and the sizes of what it returns.
const [cwd, maxColumns, searchPath = "."] = process.argv.slice(2);
const session: ToolSession = {
	cwd: cwd!,
	hasUI: false,
	getSessionFile: () => null,
	getSessionSpawns: () => "*",
	settings: Settings.isolated({ "grep.maxColumns": Number(maxColumns) }),
};
// The process's high-water mark already holds module loading, so the peak during the grep is
// sampled from the current resident size instead, against a baseline taken after a collection.
Bun.gc(true);
const baseline = process.memoryUsage().rss;
let peak = baseline;
const sampler = setInterval(() => {
	peak = Math.max(peak, process.memoryUsage().rss);
}, 2);
const result = await new GrepTool(session).execute("memory-probe", { pattern: '"kind":"needle"', path: searchPath });
peak = Math.max(peak, process.memoryUsage().rss);
clearInterval(sampler);
const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
process.stdout.write(
	JSON.stringify({
		riseKb: Math.round((peak - baseline) / 1024),
		textBytes: Buffer.byteLength(text),
		displayBytes: Buffer.byteLength(result.details?.displayContent ?? ""),
	}),
);
