import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ts } from "ts-morph";
import { ModelCycleModel } from "../../src/ui/dock/model-cycle";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const root = path.resolve(import.meta.dir, "../../../..");
const reviewed = {
	"packages/coding-agent/src/daemon/client.ts": [
		"The daemon is a passive server whose project units are counted in its ledger.",
		"Waits to restore passive daemon subscriptions. The reconnect counts once it starts.",
	],
	"packages/coding-agent/src/dap/session.ts": [
		"Only closes idle or terminated debug adapter sessions.",
		"Only reflects adapter exit in the debugger's session status.",
	],
	"packages/coding-agent/src/lsp/client.ts": ["Only checks for idle language servers to close."],
	"packages/coding-agent/src/mcp/host/endpoint.ts": ["Only waits to close an idle MCP peer."],
	"packages/coding-agent/src/session/sql-session-storage.ts": [
		"The scheduled heartbeat maintains storage leases; SQL requests count once they run.",
	],
	"packages/coding-agent/src/thread/subagent-worker.ts": ["SubagentWorker counts this worker until its close event."],
	"packages/coding-agent/src/ui/dock/model-cycle.tsx": ["Only clears the model-cycle display."],
	"packages/coding-agent/src/ui/dock/working.tsx": ["Only repaints the working status label and retry countdown."],
	"packages/coding-agent/src/ui/transcript/shell-viz-state.ts": ["Only advances the shell trace replay display."],
	"packages/tui/src/driver/index.ts": [
		"Only delays image display while the terminal enables its image protocol.",
		"Only watches the terminal output buffer for a disconnected display.",
	],
	"packages/tui/src/native/connection.ts": ["Only schedules terminal protocol handshakes and repaints."],
	"packages/tui/src/term/backend.ts": [
		"Only advances the terminal animation clock.",
		"Only re-arms a terminal animation tick.",
		"Only repaints a terminal frame.",
	],
	"packages/utils/src/logger.ts": ["Only starts retention for diagnostic log files."],
	"packages/utils/src/logger/rotating-file.ts": ["Only flushes buffered diagnostic log records."],
};

function expressionName(expression: ts.Expression): string | undefined {
	if (ts.isIdentifier(expression)) return expression.text;
	if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
	if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) {
		return expression.argumentExpression.text;
	}
	return undefined;
}

function exclusions(file: string, text: string): string[] {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const names = new Set(["housekeeping"]);
	const reasons: string[] = [];
	function visit(node: ts.Node): void {
		if (ts.isImportSpecifier(node) && node.propertyName?.text === "housekeeping") names.add(node.name.text);
		if (ts.isCallExpression(node) && names.has(expressionName(node.expression) ?? "")) {
			const reason = node.arguments[1];
			const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
			if (!reason || !ts.isStringLiteralLike(reason) || !reason.text.trim() || /[\r\n]/.test(reason.text)) {
				throw new Error(`${file}:${line} needs a one-line literal housekeeping reason`);
			}
			reasons.push(reason.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return reasons.sort();
}

it("lists every source exclusion beside its housekeeping reason", () => {
	const glob = new Bun.Glob("packages/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
	const files = Array.from(glob.scanSync({ cwd: root, onlyFiles: true, dot: true })).sort();
	expect(files.length).toBeGreaterThan(0);
	const observed: Record<string, string[]> = {};
	for (const file of files) {
		const source = readFileSync(path.join(root, file), "utf-8");
		if (!source.includes("housekeeping")) continue;
		const reasons = exclusions(file, source);
		if (reasons.length > 0) observed[file] = reasons;
	}
	expect(observed).toEqual(reviewed);
});

it("removes an extension's timer and cron job from the reading when marked as housekeeping", async () => {
	await using kit = new LeanSessionKit("@pi-housekeeping-", { keys: ["openai"] });
	const session = await kit.startAfterModelDiscovery({ extensions: [() => {}] });
	const ctx = session.extensionRunner?.createContext();
	if (!ctx) throw new Error("Missing the owner extension context");
	await kit.disposeSessions();
	const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };
	expect(ctx.pendingWork()).toEqual(idle);
	using timer = setInterval(() => {}, 60_000).unref();
	using cron = Bun.cron("@yearly", () => {}).unref();
	const before = ctx.pendingWork();
	expect(before.turnRunning).toBe(true);
	expect(before.earliestWakeup).not.toBeNull();
	expect(() => ctx.housekeeping(timer, "")).toThrow("Housekeeping requires a reason");
	expect(ctx.pendingWork()).toEqual(before);
	expect(ctx.housekeeping(timer, "Only refreshes the fixture display.")).toBe(timer);
	expect(ctx.pendingWork()).toEqual({ ...idle, turnRunning: true });
	expect(ctx.housekeeping(cron, "Only refreshes the fixture display.")).toBe(cron);
	expect(ctx.pendingWork()).toEqual(idle);
});

it("can suspend while the terminal model-cycle display is waiting to clear", async () => {
	await using kit = new LeanSessionKit("@pi-terminal-housekeeping-", { keys: ["openai"] });
	const session = await kit.startAfterModelDiscovery();
	const modelCycle = new ModelCycleModel();
	try {
		modelCycle.show(["default", "fast"], 1);
		expect(modelCycle.track.peek()).toEqual({ segments: ["default", "fast"], active: 1 });
		expect(session.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
	} finally {
		modelCycle.clear();
	}
});
