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
	/** The holder session's lifetime: its hold ends when this aborts, as when it is released. */
	signal?: AbortSignal;
}

/** A holder as the bank's timer keeps it: its hold's lifetime and the passes started for it. */
interface HeldBy {
	holder: SchedulerHolder;
	/** Aborted when the hold ends: the passes for this holder end with it. */
	owner: AbortController;
	/** What each pass for this holder is bounded by: the hold and the session's own lifetime. */
	signal: AbortSignal;
	passes: Set<Promise<unknown>>;
}

interface SchedulerEntry {
	timer: NodeJS.Timeout;
	/** Live holders, oldest first; the pass works for the first. */
	holders: HeldBy[];
}

const schedulers = new Map<string, SchedulerEntry>();

/**
 * Starts (or joins) the consolidation timer of the project bank `options.cwd` names. Sessions of one bank share one
 * timer; each tick works for the oldest session still holding it, so the pass sends with that session's id and
 * credentials, bills that session's journal and reads that session's cap: once it crossed `session.maxCost`, the tick
 * sends nothing, and a session released or capped during the tick's disk read gets no pass (the next tick works for
 * the oldest holder then). A pass lives as long as the hold it works for: when that holder is released, or its
 * session's `signal` aborts, the pass ends, and what it already spent is charged to that holder's journal. Returns the
 * holder's release, which settles once the passes started for that holder have ended; the timer stops with its last
 * holder.
 */
export function startSharpshooterScheduler(options: SchedulerHolder): () => Promise<void> {
	const bankDir = sharpshooterBankDir(options.agentDir, options.cwd);
	const owner = new AbortController();
	const held: HeldBy = {
		holder: { ...options },
		owner,
		signal: options.signal ? AbortSignal.any([owner.signal, options.signal]) : owner.signal,
		passes: new Set(),
	};
	const existing = schedulers.get(bankDir);
	if (existing) {
		existing.holders.push(held);
		return createDisposer(bankDir, existing, held);
	}

	const holders = [held];
	const tick = async (): Promise<void> => {
		const current = holders[0];
		if (!current) return;
		const { holder } = current;
		const capped = (): boolean => {
			if (!holder.costGate?.()?.check()) return false;
			logger.debug("sharpshooter scheduler tick skipped: the session's cost cap is reached", {
				sessionId: holder.sessionId,
			});
			return true;
		};
		try {
			if (capped()) return;
			const [depth, state] = await Promise.all([
				sharpshooterQueueDepth(holder.agentDir, holder.cwd),
				readSharpshooterState(holder.agentDir, holder.cwd),
			]);
			// Read again after the disk read: the session may have been released, or crossed its cap, while it ran.
			const holds = (): boolean => holders.includes(current);
			if (!holds() || capped()) return;
			const intervalMinutes = cfgSharpshooterIntervalMinutes.get(holder.settings);
			const due = Date.now() >= sharpshooterNextConsolidationAt(state, intervalMinutes);
			if (depth === 0 && !due) return;
			const pass = runSharpshooterConsolidation({ ...holder, holds, signal: current.signal });
			current.passes.add(pass);
			try {
				await pass;
			} finally {
				current.passes.delete(pass);
			}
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
	const release = createDisposer(bankDir, entry, held);
	void tick();
	return release;
}

function createDisposer(bankDir: string, entry: SchedulerEntry, held: HeldBy): () => Promise<void> {
	let disposed = false;
	const release = (): Promise<void> => {
		if (!disposed) {
			disposed = true;
			held.holder.signal?.removeEventListener("abort", onSessionEnd);
			const index = entry.holders.indexOf(held);
			if (index >= 0) entry.holders.splice(index, 1);
			held.owner.abort(new Error("The session that held the Sharpshooter scheduler released it"));
			if (entry.holders.length === 0 && schedulers.get(bankDir) === entry) {
				clearInterval(entry.timer);
				schedulers.delete(bankDir);
			}
		}
		return Promise.allSettled(held.passes).then(() => undefined);
	};
	const onSessionEnd = (): void => void release();
	if (held.holder.signal?.aborted) void release();
	else held.holder.signal?.addEventListener("abort", onSessionEnd, { once: true });
	return release;
}
