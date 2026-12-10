import { vi } from "bun:test";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";

/** Fails memory repairs as a broken repair does, once or until the spy is restored. */
export function failNextMemoryRepair({ once }: { once: boolean }): void {
	const refresh = SessionTools.prototype.refreshBaseSystemPrompt;
	let failing = true;
	vi.spyOn(SessionTools.prototype, "refreshBaseSystemPrompt").mockImplementation(
		function (this: SessionTools, commitIf, options) {
			if (!options?.memoryRepair || !failing) return refresh.call(this, commitIf, options);
			if (once) failing = false;
			return Promise.reject(new Error("socket hang up"));
		},
	);
}
