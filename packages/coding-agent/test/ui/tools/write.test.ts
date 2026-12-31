import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/write";
import { writePresenter } from "../../../src/ui/tools/write";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { toolCall, toolText } from "../../helpers/tool-text";
import { plainToolRows } from "./screens";

test.each([
	{ name: "write", path: "shader.comp" },
	{ name: "read", path: "shader.GLSL" },
])("$name colors GLSL source in $path", ({ name, path }) => {
	const source = "void main() { float glow = 1.0; }";
	const call = toolCall({
		name,
		args: { path, ...(name === "write" ? { content: source } : {}) },
		result: { content: name === "read" ? [{ type: "text", text: source }] : [] },
	});
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	try {
		const row = terminal.rows().find(line => Bun.stripANSI(line).includes(source));
		if (!row) throw new Error(`Missing shader source: ${path}`);
		const offset = Bun.stripANSI(row).indexOf(source);
		expect(cellRow(row)[offset]?.fg).toBe(cellRow(theme.fg("syntaxKeyword", "void"))[0]?.fg);
	} finally {
		terminal.dispose();
	}
});

test("IRC writes paint the preset's direction arrow, receipt badge and error separator", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({
		id: "irc-1",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [],
			details: {
				message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "failed", error: "not running" }] },
			},
		},
		false,
	);
	const rows = plainToolRows(call, env);
	expect(rows).toContain(" IRC  Reviewer failed");
	expect(rows).toContain("  └─ Reviewer ⟨failed⟩ – not running");
});

// A broadcast leg whose recipient stopped running before it arrived is not sent, and it is not a failure: the card
// reads "not sent" with the reason, and draws no failure. Control: a failed leg still draws one (the row above).
test.each([
	{ shape: "with a delivered leg", delivered: true, head: " all broadcast · 1 delivered · 1 not sent" },
	{ shape: "alone", delivered: false, head: " all broadcast · not sent" },
])("a broadcast leg whose recipient stopped running reads not sent, $shape", ({ delivered, head }) => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({
		id: "irc-stopped",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Status?" },
	});
	call.setExecutionStarted();
	const stopped = {
		to: "Parked",
		outcome: "failed",
		error: "Parked parked before the broadcast reached it.",
		stopReason: "parked",
	};
	const receipts = delivered ? [{ to: "Scout", outcome: "injected" }, stopped] : [stopped];
	call.updateResult({ content: [], details: { message: { to: "all", receipts } } }, false);
	const rows = plainToolRows(call, env);
	const headRow = rows.find(line => line.includes(" IRC ")) ?? "";
	expect({
		head: headRow.slice(headRow.indexOf(" IRC ") + " IRC ".length),
		errorIcon: headRow.startsWith(""),
		failed: rows.some(line => line.includes("failed")),
		leg: rows.find(line => line.includes("Parked ⟨")),
	}).toEqual({
		head,
		errorIcon: false,
		failed: false,
		leg: `  └─ Parked ⟨not sent⟩ – ${stopped.error}`,
	});
});

// A broadcast that reached a running peer and left an idle one out: with a receipt on the card, the card still names
// the peer it left out, from the result's "Not sent to …" line.
test("a broadcast card names the peers the broadcast left out beside its receipts", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-skipped",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Status?" },
	});
	call.setExecutionStarted();
	const text =
		"Broadcast delivered to 1 of 1 peer(s).\n- Scout: injected\nNot sent to 1 idle peer(s), because a broadcast starts no agent: Reviewer.";
	call.updateResult(
		{
			content: [{ type: "text", text }],
			details: { message: { to: "all", receipts: [{ to: "Scout", outcome: "injected" }] } },
		},
		false,
	);
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).toContain("Not sent to 1 idle peer(s)");
	expect(rows).toContain("Reviewer");
	expect(rows).not.toContain("Broadcast delivered to");
});

test("default-preset broadcasts run the quote rail into the receipt branches", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-all",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Toolchain bug\nKeep proofs admitted" },
	});
	call.setExecutionStarted();
	const receipts = Array.from({ length: 9 }, (_, index) => ({ to: `Fixer${index}`, outcome: "injected" }));
	call.updateResult({ content: [], details: { message: { to: "all", receipts } } }, false);
	const rows = plainToolRows(call, env);
	const row = (text: string): string => rows.find(line => line.includes(text)) ?? "";

	const spine = row("Fixer0").indexOf("├─");
	expect(spine).not.toBe(-1);
	expect(row("Toolchain bug")[spine]).toBe("│");
	expect(row("Keep proofs admitted")[spine]).toBe("│");
	expect(row("1 more recipients").indexOf("└─")).toBe(spine);
});

test("default-preset messages without receipt branches keep the quote border", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-one",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{ content: [], details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "injected" }] } } },
		false,
	);
	expect(plainToolRows(call, env)).toContain("  ▏ Take a look");
});

test("a status-only incomplete diagnostic report remains visible on a write card", () => {
	const painted = toolText({
		name: "write",
		args: { path: "a.ts", content: "" },
		result: {
			content: [{ type: "text", text: "Successfully wrote 0 bytes" }],
			details: {
				diagnostics: {
					messages: [],
					summary: "diagnostics incomplete: biome: unusable native report",
					errored: false,
					incomplete: [{ server: "biome", reason: "unusable native report" }],
				},
			},
		},
	});
	expect(painted).toContain("diagnostics incomplete");
	expect(painted).toContain("biome: unusable native report");
});
