/**
 * The message of a shell presentation joins several notices (the replay notice, then the load notice). At a narrow
 * width it wraps, so each notice stays whole on screen; nothing cuts it to the width. A replay of trimmed history whose
 * message does not name the cut heads it with the trimmed warning.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import type { ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { defaultShellVizPreferences } from "../src/tools/shell-viz";
import { renderShellVisualization } from "../src/tools/shell-viz-render";
import { getThemeByName, type Theme } from "../src/theme";

const JOURNAL = "Replay starts after 10,013 events the trace journal dropped at its limit of 20,000 events";
const TIMEOUT = "the rest of the history (artifact://314) did not load within 10s";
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

	it("heads a replay of trimmed history with the trimmed warning when its message does not name the cut", () => {
		// The presentations have no rows, so each draws its head, its message and the warning under the rows only.
		expect(rendered(presentation({ cursor: 0, trimmed: true }), 120)).toEqual([TRIMMED, TRIMMED]);
		const loading = "Loading the rest of the history";
		expect(rendered(presentation({ message: loading, cursor: 0, trimmed: true }), 120)).toEqual([
			TRIMMED,
			loading,
			TRIMMED,
		]);
		// A message naming the cut is the head; the run's end, with no replay position, is not a replay.
		expect(rendered(presentation({ message: JOURNAL, cursor: 0, trimmed: true }), 120)).toEqual([JOURNAL, TRIMMED]);
		expect(rendered(presentation({ trimmed: true }), 120)).toEqual([TRIMMED]);
		expect(rendered(presentation({ cursor: 0 }), 120)).toEqual([]);
	});
});
