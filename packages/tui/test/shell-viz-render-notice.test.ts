/**
 * The message of a shell presentation joins several notices (the replay notice, then the load notice). At a narrow
 * width it wraps, so each notice stays whole on screen; nothing cuts it to the width. The message heads the replay: a
 * replay of trimmed history whose message does not name the cut follows it with the generic trimmed warning, and one
 * whose message names the cut (`Replay starts ...`, `Replay skips ...`) shows that exact count first and the warning
 * only under the rows.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import type { ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { defaultShellVizPreferences } from "../src/tools/shell-viz";
import { renderShellVisualization } from "../src/tools/shell-viz-render";
import { getThemeByName, type Theme } from "../src/theme";

const JOURNAL = "Replay starts after 10,013 events the trace journal dropped at its limit of 20,000 events";
const TIMEOUT = "the rest of the history (artifact://314) did not load within 10s";
const SKIP = "Replay skips 8,616 events the trace artifact dropped at its limit of 256 KiB";
const TRIMMED = "Replay history/output trimmed to retained limits";

let theme: Theme;

beforeAll(async () => {
	const dark = await getThemeByName("dark");
	if (!dark) throw new Error("Missing dark theme");
	theme = dark;
});

function presentation(fields: { message?: string; cursor?: number; trimmed?: boolean }): ShellVizPresentation {
	return {
		preferences: { ...defaultShellVizPreferences(), cursor: fields.cursor },
		rows: [],
		original: [],
		output: "",
		executing: false,
		watches: [],
		timeline: { length: 10, cursor: fields.cursor ?? 10, elapsedNs: 0, durationNs: 0, trimmed: fields.trimmed },
		message: fields.message,
	};
}

/** The rendered lines at `width`, without styling. */
function rendered(shown: ShellVizPresentation, width: number): string[] {
	return renderShellVisualization(shown, theme, width, false).map(line => Bun.stripANSI(line));
}

describe("renderShellVisualization", () => {
	it("wraps a message past the width so each notice it joins stays whole", () => {
		const message = `${JOURNAL} · ${TIMEOUT}`;
		const lines = rendered(presentation({ message, cursor: 0 }), 80);
		expect(lines.length).toBeGreaterThan(1);
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
		const joined = lines.join(" ").replace(/\s+/g, " ");
		expect(joined).toContain(JOURNAL);
		expect(joined).toContain(TIMEOUT);
		// Wide enough, it is one line, as before.
		expect(rendered(presentation({ message, cursor: 0 }), 400)[0]).toBe(message);
	});

	it("follows a trimmed replay's message with the trimmed warning when the message does not name the cut", () => {
		// The presentations have no rows, so each draws its message, its head warning and the warning under the rows.
		expect(rendered(presentation({ cursor: 0, trimmed: true }), 120)).toEqual([TRIMMED, TRIMMED]);
		const loading = "Loading the rest of the history";
		expect(rendered(presentation({ message: loading, cursor: 0, trimmed: true }), 120)).toEqual([
			loading,
			TRIMMED,
			TRIMMED,
		]);
		// A message naming the cut is the head; the run's end, with no replay position, is not a replay.
		expect(rendered(presentation({ message: JOURNAL, cursor: 0, trimmed: true }), 120)).toEqual([JOURNAL, TRIMMED]);
		expect(rendered(presentation({ trimmed: true }), 120)).toEqual([TRIMMED]);
		expect(rendered(presentation({ cursor: 0 }), 120)).toEqual([]);
	});

	it("at 80 columns puts a capped artifact's exact skip count before the generic trimmed warning", () => {
		const lines = rendered(presentation({ message: SKIP, cursor: 0, trimmed: true }), 80);
		expect(lines[0]).toMatch(/^Replay skips 8,616 events /);
		expect(lines.indexOf(TRIMMED)).toBeGreaterThan(0);
		expect(lines.join(" ").replace(/\s+/g, " ")).toContain(SKIP);
		// The warning comes once, under the rows: the skip names the cut.
		expect(lines.filter(line => line === TRIMMED)).toHaveLength(1);
		expect(lines[lines.length - 1]).toBe(TRIMMED);
	});
});
