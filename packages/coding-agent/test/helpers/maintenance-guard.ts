import { vi } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";

/** A prompt's passage through the maintenance wait every prompt setup takes (`waitForMaintenanceCleanup`). */
export interface PromptAdmission {
	/** Resolves when a prompt reaches the wait. */
	entered: Promise<void>;
	/** True once the wait has let that prompt through. */
	settled: boolean;
}

/**
 * Watch prompts reach and leave the maintenance wait. A prompt the wait lets through settles within a microtask of
 * entering it, so `settled` still false a few microtasks after `entered` means a compaction or handoff parked it.
 */
export function watchPromptAdmission(): PromptAdmission {
	const entered = Promise.withResolvers<void>();
	const admission: PromptAdmission = { entered: entered.promise, settled: false };
	const waitForCleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
	vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(
		function (this: SessionMaintenance) {
			const waiting = waitForCleanup.call(this);
			entered.resolve();
			void waiting.then(() => {
				admission.settled = true;
			});
			return waiting;
		},
	);
	return admission;
}

/** A stored-prompt apply held open by {@link gateStoredPromptApply}. */
export interface GatedStoredPromptApply {
	/** Resolves when the first apply starts. */
	applying: Promise<void>;
	/** Let every apply held so far, and every later one, run. */
	release(): void;
}

/**
 * Hold `session`'s stored-prompt apply open until `release()`, as a resumed session's range read from disk does
 * (every caller meanwhile waits for the same apply). Records each apply's label in `order` as `apply <label>`
 * when it starts and `applied` when it ends.
 */
export function gateStoredPromptApply(session: AgentSession, order: string[] = []): GatedStoredPromptApply {
	const applying = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const apply = session.applyPendingPrompt.bind(session);
	vi.spyOn(session, "applyPendingPrompt").mockImplementation(async label => {
		order.push(`apply ${label}`);
		applying.resolve();
		await gate.promise;
		await apply(label);
		order.push("applied");
	});
	return { applying: applying.promise, release: () => gate.resolve() };
}
