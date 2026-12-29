import { vi } from "bun:test";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";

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
	vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementation(function (
		this: SessionMaintenance,
	) {
		const waiting = waitForCleanup.call(this);
		entered.resolve();
		void waiting.then(() => {
			admission.settled = true;
		});
		return waiting;
	});
	return admission;
}

/** Runs `hold` where a prompt's preparation waits for the memory backend's recall, an await no abort ends. */
export function duringMemoryRecall(hold: () => Promise<void>): void {
	const build = SessionTools.prototype.buildSystemPromptForAgentStart;
	vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockImplementation(async function (
		this: SessionTools,
		...args
	) {
		await hold();
		return build.apply(this, args);
	});
}
