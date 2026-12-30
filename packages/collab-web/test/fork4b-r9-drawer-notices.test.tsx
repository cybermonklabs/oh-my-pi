/**
 * What the AgentDrawer shows under the transcript (`TranscriptNotices`): the ids the poll loop reports with
 * `onUnrestored`, rows that keep the fields of records naming a later entry with their id because the transcript is
 * too long to read again, and a terminal read error. The loop's side is in
 * `packages/coding-agent/test/collab/fork4b-r8-drawer-projected-windows.test.ts`.
 */
import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "./transcript-dom-shim";
import * as drawer from "../src/components/agents/AgentDrawer";

type NoticesProps = { fetchError: string | null; unrestored: readonly string[] };

/** The markup of the drawer's notices; a drawer without them fails the row by name. */
function notices(props: NoticesProps): string {
	const Notices = (drawer as { TranscriptNotices?: (props: NoticesProps) => ReactNode }).TranscriptNotices;
	if (!Notices) throw new Error("the drawer shows no notices under its transcript");
	return renderToStaticMarkup(<Notices {...props} />);
}

describe("the drawer's notices under the transcript", () => {
	it("names on screen the rows left with the fields of records naming a later entry", () => {
		const html = notices({ fetchError: null, unrestored: ["result", "other"] });
		expect(html).toContain('role="status"');
		expect(html).toContain(
			"entries result, other show changes made to a later entry with the same id: the transcript is too long to read again",
		);
	});

	it("shows nothing with no such row and no read error", () => {
		expect(notices({ fetchError: null, unrestored: [] })).toBe("");
	});

	it("shows a terminal read error as before, beside the rows left", () => {
		const html = notices({ fetchError: "boom", unrestored: ["result"] });
		expect(html).toContain('role="alert"');
		expect(html).toContain("transcript unavailable: boom");
		expect(html).toContain("entries result show changes");
	});
});
