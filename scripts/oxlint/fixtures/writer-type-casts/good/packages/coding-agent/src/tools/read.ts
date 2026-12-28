import type { ToolSession } from "./index";

interface SessionWithRepeatReadTracker extends ToolSession {
	tracker?: Map<string, number>;
}

// The listed casts of this file, as many as LISTED_CASTS counts in each member.
export function appendRepeatReadHint(session: ToolSession): void {
	const holder = session as SessionWithRepeatReadTracker;
	holder.tracker ??= new Map();
}

export class ReadTool {
	constructor(readonly session: ToolSession) {}

	#executeSpeculativeRead(): ToolSession {
		return Object.create(this.session) as ToolSession;
	}
}
