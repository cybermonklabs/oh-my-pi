import { logger } from "@oh-my-pi/pi-utils";

import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { CostGateApi, CostLedger } from "../session/cost-gate";
import { runSharpshooterConsolidation, sharpshooterNextConsolidationAt } from "./consolidate";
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
	getSessionProvider?: () => string | undefined;
	/** The holder session's journal, which its pass's model usage is billed to. */
	usageLedger?: CostLedger;
	/** The holder session's cost gate; a capped holder's pass sends nothing. */
	costGate?: () => CostGateApi | undefined;
}

interface SchedulerEntry {
	timer: NodeJS.Timeout;
	/** Live holders, oldest first; the pass works for the first. */
	holders: SchedulerHolder[];
	/** Aborted with the last disposal, so a pass held for `/pause` is not sent for sessions that are gone. */
	stopped: AbortController;
}

const schedulers = new Map<string, SchedulerEntry>();

/**
 * Starts (or joins) the consolidation timer of the project bank `options.cwd` names. Sessions of one bank share one
 * timer; each tick works for the oldest session still holding it, so the pass sends with that session's id and
 * credentials, bills that session's journal and reads that session's cap: once it crossed `session.maxCost`, the tick
 * sends nothing, and a session released or capped during the tick's disk read gets no pass (the next tick works for
 * the oldest holder then). Returns the holder's release; the timer stops with its last holder.
 */
export function startSharpshooterScheduler(options: SchedulerHolder): () => void {
	const bankDir = sharpshooterBankDir(options.agentDir, options.cwd);
	const holder: SchedulerHolder = { ...options };
	const existing = schedulers.get(bankDir);
	if (existing) {
		existing.holders.push(holder);
		return createDisposer(bankDir, existing, holder);
	}

	const stopped = new AbortController();
	const holders = [holder];
	const tick = async (): Promise<void> => {
		const current = holders[0];
		if (!current) return;
		const capped = (): boolean => {
			if (!current.costGate?.()?.check()) return false;
			logger.debug("sharpshooter scheduler tick skipped: the session's cost cap is reached", {
				sessionId: current.sessionId,
			});
			return true;
		};
		try {
			if (capped()) return;
			const [depth, state] = await Promise.all([
				sharpshooterQueueDepth(current.agentDir, current.cwd),
				readSharpshooterState(current.agentDir, current.cwd),
			]);
			// Read again after the disk read: the session may have been released, or crossed its cap, while it ran.
			const holds = (): boolean => holders.includes(current);
			if (!holds() || capped()) return;
			const intervalMinutes = cfgSharpshooterIntervalMinutes.get(current.settings);
			const due = Date.now() >= sharpshooterNextConsolidationAt(state, intervalMinutes);
			if (depth === 0 && !due) return;
			await runSharpshooterConsolidation({ ...current, holds, signal: stopped.signal });
		} catch (error) {
			logger.debug("sharpshooter scheduler tick failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const timer = setInterval(() => void tick(), SCHEDULER_TICK_MS);
	timer.unref();
	const entry: SchedulerEntry = { timer, holders, stopped };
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
		entry.stopped.abort(new Error("Sharpshooter scheduler stopped"));
		schedulers.delete(bankDir);
	};
}
