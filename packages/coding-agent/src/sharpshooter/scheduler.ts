import { logger } from "@oh-my-pi/pi-utils";

import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { CostGateApi } from "../session/cost-gate";
import { runSharpshooterConsolidation } from "./consolidate";
import { readSharpshooterState, sharpshooterBankDir } from "./paths";
import { sharpshooterQueueDepth } from "./queue";

import { cfgSharpshooterIntervalMinutes } from "./settings";

const SCHEDULER_TICK_MS = 60_000;

/** A session that holds a bank's scheduler: the pass runs for it, with its settings, credentials and cap. */
interface SchedulerHolder {
	agentDir: string;
	cwd: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
	/** The holder session's cost gate; a capped holder's pass sends nothing. */
	costGate?: () => CostGateApi | undefined;
}

interface SchedulerEntry {
	timer: NodeJS.Timeout;
	/** Live holders, oldest first; the pass works for the first. */
	holders: SchedulerHolder[];
}

const schedulers = new Map<string, SchedulerEntry>();

/**
 * Starts (or joins) the consolidation timer of the project bank `options.cwd` names. Sessions of one bank share one
 * timer; each tick works for the oldest session still holding it, so the pass sends with that session's id and
 * credentials and reads that session's cap: once it crossed `session.maxCost`, the tick sends nothing. Returns the
 * holder's release; the timer stops with its last holder.
 */
export function startSharpshooterScheduler(options: SchedulerHolder): () => void {
	const bankDir = sharpshooterBankDir(options.agentDir, options.cwd);
	const holder: SchedulerHolder = { ...options };
	const existing = schedulers.get(bankDir);
	if (existing) {
		existing.holders.push(holder);
		return createDisposer(bankDir, existing, holder);
	}

	const holders = [holder];
	const tick = async (): Promise<void> => {
		const current = holders[0];
		if (!current) return;
		try {
			const refusal = current.costGate?.()?.check();
			if (refusal) {
				logger.debug("sharpshooter scheduler tick skipped: the session's cost cap is reached", {
					sessionId: current.sessionId,
				});
				return;
			}
			const [depth, state] = await Promise.all([
				sharpshooterQueueDepth(current.agentDir, current.cwd),
				readSharpshooterState(current.agentDir, current.cwd),
			]);
			const intervalMinutes = cfgSharpshooterIntervalMinutes.get(current.settings);
			const due = Date.now() - state.lastConsolidatedAt >= intervalMinutes * 60_000;
			if (depth === 0 && !due) return;
			await runSharpshooterConsolidation(current);
		} catch (error) {
			logger.debug("sharpshooter scheduler tick failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const timer = setInterval(() => void tick(), SCHEDULER_TICK_MS);
	timer.unref();
	const entry: SchedulerEntry = { timer, holders };
	schedulers.set(bankDir, entry);
	void tick();
	return createDisposer(bankDir, entry, holder);
}

function createDisposer(bankDir: string, entry: SchedulerEntry, holder: SchedulerHolder): () => void {
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		const index = entry.holders.indexOf(holder);
		if (index >= 0) entry.holders.splice(index, 1);
		if (entry.holders.length > 0 || schedulers.get(bankDir) !== entry) return;
		clearInterval(entry.timer);
		schedulers.delete(bankDir);
	};
}
