import type { SessionManager } from "../../session/session-manager";
import type { Component } from "../../tui/component";

// The listed seal of a failed dispatch's clone, and a seal of a component, which is the component's own.
async function removeCloneSession(clone: SessionManager | undefined, block: Component): Promise<void> {
	clone?.seal();
	block.seal();
	await clone?.close();
}

export { removeCloneSession };
