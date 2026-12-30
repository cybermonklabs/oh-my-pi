/**
 * Preloaded into every Worker a test starts (`scripts/test-child-env-defaults.ts`). The Worker's
 * `process.env` is the environment the test gave it, without the names the test preload removed;
 * this makes it the default of the Worker's own children and Workers as well.
 */
import { installChildEnvDefaults } from "./test-child-env-defaults";

installChildEnvDefaults({ ...process.env });
