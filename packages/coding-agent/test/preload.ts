// First: marks every child a test spawns as a test child (preload-test-runtime.ts).
import "./preload-test-runtime";

/**
 * Preloaded by `bun test` (bunfig.toml here and at the repository root). `PI_CONFIG_FILES` names config
 * overlays, which outrank the settings a test writes, so a developer's overlay would decide what tests
 * read. A test that exercises overlays sets the variable itself.
 */
delete process.env.PI_CONFIG_FILES;
delete Bun.env.PI_CONFIG_FILES;
