// The repository's oxlint JS plugin, `omp` (`.oxlintrc.json` `jsPlugins`). Every `rules/<name>.mjs` is the
// rule `omp/<name>`, registered from its default export without a list: adding a rule adds its file and the
// config line that enables it. See README.md beside this file.
//
// Plain ESM with node: imports only, because oxlint runs plugins in whatever runtime starts its launcher: node in
// a CI step with node on PATH, bun's node shim in a `bun run` without one.
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Every `<name>.mjs` file directly in `rulesDir`, imported and keyed by `<name>`. A file whose default export has
 * no `create` function stops the load (oxlint then reports the plugin failed to load), so a broken rule file is
 * never a rule that silently checks nothing. A missing directory is no rules: a rule the config enables that the
 * plugin lacks is oxlint's own error.
 * @param {string} rulesDir absolute path
 * @returns {Promise<{ meta: { name: string }, rules: Record<string, { create: Function }> }>}
 */
export async function createPlugin(rulesDir) {
	const rules = {};
	const files = existsSync(rulesDir) ? readdirSync(rulesDir).filter(file => file.endsWith(".mjs")) : [];
	for (const file of files.sort()) {
		const rule = (await import(pathToFileURL(path.join(rulesDir, file)).href)).default;
		if (typeof rule?.create !== "function") {
			throw new TypeError(`omp plugin: ${path.join(rulesDir, file)} default-exports no rule (no create function)`);
		}
		rules[file.slice(0, -".mjs".length)] = rule;
	}
	return { meta: { name: "omp" }, rules };
}

export default await createPlugin(path.join(import.meta.dirname, "rules"));
