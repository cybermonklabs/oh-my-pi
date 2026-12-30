import type { ToolSession } from "./index";

interface SessionWithRepeatReadTracker extends ToolSession {
	tracker?: Map<string, number>;
}

// The listed casts of this file: one more than LISTED_CASTS counts in appendRepeatReadHint, and none in
// ReadTool.#executeSpeculativeRead, which it lists.
export function appendRepeatReadHint(session: ToolSession): void {
	const holder = session as SessionWithRepeatReadTracker;
	const again = session as SessionWithRepeatReadTracker;
	holder.tracker ??= again.tracker;
}
