/**
 * The `/mcp` connection wait (`row` role `omp.mcp.connecting`): the spinner and
 * its label as one muted, word-wrapped paragraph one cell in.
 */
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { spinnerFrame } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import { terminalPaddingX } from "../terminal-padding";
import { termOf } from "./fill";

/** Terminal facts of the block. */
export interface McpConnectingTerm {
	label: string;
}

defineRolePainter("row", "omp.mcp.connecting", (node, cx) => {
	const { label = "" } = termOf<McpConnectingTerm>(node);
	const paddingX = terminalPaddingX(1);
	const text = cx.theme.fg("muted", `${cx.theme.symbols.spinnerFrames[Math.floor(cx.now() / 80) % cx.theme.symbols.spinnerFrames.length]} ${label}`);
	return { rows: wrap(text, Math.max(1, cx.width - paddingX * 2)).map(row => " ".repeat(paddingX) + row) };
});
