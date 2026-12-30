/**
 * Preloaded by `bun test` (bunfig.toml here and at the repository root). `PI_CONFIG_FILES` names config
 * overlays, which outrank the settings a test writes, so a developer's overlay would decide what tests
 * read. A test that exercises overlays sets the variable itself.
 */
delete process.env.PI_CONFIG_FILES;
delete Bun.env.PI_CONFIG_FILES;

// Every process a test starts is a test process too, as under `scripts/ci-test-ts.ts`: Bun loads no `.env`
// file into it, and omp's own loader (packages/utils/src/env.ts) reads none of the developer's.
process.env.PI_TEST_RUNTIME = "1";
process.env.BUN_OPTIONS = "--no-env-file";
