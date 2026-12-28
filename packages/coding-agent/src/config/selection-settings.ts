/**
 * Selection settings (INFRA-3570 design section 5): `cfgModelRoles` and `cfgDefaultThinkingLevel` are part of the
 * session's model selection, so only a holder of a {@link SelectionSettingsWriter} writes them. The generic write
 * entry points refuse them by type, and `Settings` asserts the writer on its write path. Each holder takes its writer
 * from its own function below; an instance built by `Settings.isolated()` seeds them without a writer.
 */
import { mintSelectionWriter, type SelectionSettingsWriter } from "./registry";

export {
	isSelectionSetting,
	type LegacySelectionWrites,
	type OrdinarySetting,
	registerSelection,
	SelectionSetting,
	type SelectionSettingsWriter,
	type SelectionWriterHolder,
} from "./registry";
export type { IsolatedSettings, PlannedSelectionWrites, RoleWrite } from "./settings";

/** The session commit point's writer (`claimSelectionWriters`, `session/selection/writers.ts`). */
export function mintCommitPointWriter(): SelectionSettingsWriter {
	return mintSelectionWriter("session-commit-point");
}

/** The startup overrides' writer, before any session serves (`main.ts`). */
export function mintStartupWriter(): SelectionSettingsWriter {
	return mintSelectionWriter("startup-overrides");
}

/** A spawn's writer for its own overlay (`installRetryFallbackRole`, `session/retry-fallback-chains.ts`). */
export function mintSpawnOverlayWriter(): SelectionSettingsWriter {
	return mintSelectionWriter("spawn-overlay");
}

/** The settings mirror's writer for every write it replays on the main instance (`thread/services/settings.ts`). */
export function mintMirrorWriter(): SelectionSettingsWriter {
	return mintSelectionWriter("settings-mirror");
}

/** `omp setup`'s writer for its speech roles, which no session serves (`cli/setup-cli.ts`). */
export function mintSetupCliWriter(): SelectionSettingsWriter {
	return mintSelectionWriter("setup-cli");
}

/** `omp config set/unset`'s writer for a selection setting, which no session serves (`cli/config-cli.ts`). */
export function mintConfigCliWriter(): SelectionSettingsWriter {
	return mintSelectionWriter("config-cli");
}
