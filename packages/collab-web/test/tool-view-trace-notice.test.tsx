/**
 * The HTML export draws a bash result through `ToolView`. When the result's stored trace starts mid-run, the card's
 * replay names what came before its first event (`shellTraceReplayNotice`); the export shows the same notice with the
 * output, so its reader knows the trace is not the whole run. The events a settled result's live journal saved to the
 * trace artifact do not replay from it, and a trace artifact that could not be saved is named, as on the card.
 */
import { describe, expect, it } from "bun:test";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolView } from "../src/tool-render/ToolView";

/** A valid stored trace with no history, carrying `fields`. */
function trace(fields: Partial<ShellTrace>): ShellTrace {
	return { v: 1, seq: 1, t_ns: 0, script: "known-command-marker", units: [], ...fields };
}

/** The exported card of a bash call whose result carries `details`; `running` while the live collab view runs it. */
function exported(details: Record<string, unknown>, running?: boolean): string {
	const result = { content: [{ type: "text" as const, text: "known-output-marker" }], details };
	return renderToStaticMarkup(
		<ToolView name="bash" defaultOpen running={running} args={{ command: "known-command-marker" }} result={result} />,
	);
}

describe("ToolView of a bash result whose trace starts mid-run", () => {
	it("shows the journal's drops by limit", () => {
		const html = exported({
			traceArtifact: "artifact://314",
			trace: trace({
				historyTruncated: true,
				historyDropped: [{ limit: "events", max: "20000", events: "10013" }],
			}),
		});
		expect(html).toContain("known-command-marker");
		expect(html).toContain("known-output-marker");
		expect(html).toContain(
			"Replay starts after 10,013 events the trace journal dropped at its limit of 20,000 events",
		);
	});

	it("shows the preview's cut with the journal's drops", () => {
		const html = exported({
			trace: trace({
				historyTruncated: true,
				historyDropped: [{ limit: "outputBytes", max: "2097152", events: "2811" }],
				historyCut: "389",
			}),
		});
		expect(html).toContain(
			"Replay starts after 3,200 events: 2,811 the trace journal dropped at its limit of 2 MiB of output, and 389 this result&#x27;s preview left out",
		);
	});

	it("shows a preview's cut alone, and nothing for a whole trace", () => {
		expect(exported({ trace: trace({ historyTruncated: true, historyCut: "19703" }) })).toContain(
			"Replay starts after 19,703 events this result&#x27;s preview left out",
		);
		expect(exported({ trace: trace({}) })).not.toContain("Replay starts");
		expect(exported({})).not.toContain("Replay starts");
	});

	it("says a settled result cannot replay the events its live journal saved, and a running one replays them", () => {
		const details = { trace: trace({ historyTruncated: true, historySpilled: "47015" }) };
		const saved = "Replay starts after 47,015 events the trace journal saved to the run&#x27;s trace artifact";
		const settled = exported(details);
		expect(settled).toContain(`${saved}, which this result cannot replay`);
		expect(settled).not.toContain("they replay once the run ends");
		expect(exported(details, true)).toContain(`${saved}; they replay once the run ends`);
	});

	it("names a trace artifact that could not be saved", () => {
		const html = exported({
			traceArtifactError: "trace index: No space left on device (os error 28)",
			trace: trace({ historyTruncated: true, historyDropped: [{ limit: "events", max: "20000", events: "413" }] }),
		});
		expect(html).toContain("Replay starts after 413 events the trace journal dropped at its limit of 20,000 events");
		expect(html).toContain(
			"The run&#x27;s trace artifact could not be saved: trace index: No space left on device (os error 28)",
		);
		expect(exported({ trace: trace({}) })).not.toContain("could not be saved");
	});
});
