import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mcpConnectingBlock } from "../../../src/modes/controllers/mcp-blocks";

describe("mcpConnectingBlock", () => {
	it("wraps a long server name one cell in and gives way to the outcome", () => {
		const theme = loadThemeSync("dark");
		setCurrentTheme(theme);
		const status = signal<string | undefined>(undefined);
		const term = createTestTerminal(() => ({ dock: mcpConnectingBlock("a server with a long name", status) }), {
			columns: 24,
			rows: 8,
			theme,
			spinnerInterval: 0,
		});
		const shown = () => term.screen().filter(row => row !== "");
		try {
			const frame = theme.symbols.spinnerFrames[0];
			expect(shown()).toEqual([` ${frame} Connecting to "a`, " server with a long", ' name"...']);
			status.set('Connected to "a server"');
			term.render();
			expect(shown()).toEqual([' Connected to "a', ' server"']);
		} finally {
			term.dispose();
		}
	});
});
