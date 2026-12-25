/**
 * The product's `experimental-context-rollover` writer (`SessionMaintenance.runAutoCompaction` under
 * `compaction.experimentalContextManagement`) over a session the generated-session tests write directly, so a
 * rollover compaction is written, record included, as a session with that setting on writes one.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { maintenanceOver } from "./maintenance-host";

export interface RolloverWriter {
	/** Writes a rollover compaction of `session`'s branch; undefined where the writer finds nothing to roll over. */
	write(session: SessionManager): Promise<CompactionEntry | undefined>;
	close(): void;
}

/**
 * A {@link RolloverWriter} on the built-in Claude Sonnet 4.5 with a 100,000-token window, whose tools can recover a
 * rollover's state.
 */
export async function rolloverWriter(): Promise<RolloverWriter> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected the built-in Claude Sonnet 4.5");
	const model: Model = { ...bundled, contextWindow: 100_000 };
	const modelRegistry = new ModelRegistry(authStorage);
	return {
		async write(session) {
			const before = session.getEntries().length;
			const maintenance = maintenanceOver(
				session,
				model,
				modelRegistry,
				{ hasExperimentalContextRolloverTools: () => true },
				{ "compaction.experimentalContextManagement": true },
			);
			// An idle rollover: the writer's own, with no headroom warning patched into the compaction after it.
			await maintenance.runAutoCompaction("idle", false, { owner: "maintenance" });
			return session
				.getEntries()
				.slice(before)
				.find((entry): entry is CompactionEntry => entry.type === "compaction");
		},
		close: () => authStorage.close(),
	};
}
