/**
 * The `omp` plugin's loader (scripts/oxlint/omp-plugin.mjs, `createPlugin`): every `<name>.mjs` in a rules
 * directory is the rule `omp/<name>` with no list naming it, and a file there that is no rule stops oxlint
 * instead of becoming a rule that checks nothing. Each case runs real oxlint on a plugin over a rules
 * directory the test plants from scripts/oxlint/fixtures/omp-plugin.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FIXTURES, OMP_PLUGIN, runOxlint } from "./oxlint";

const PLANTS = path.join(FIXTURES, "omp-plugin");

/** A plugin file in `dir` whose rules are the `rules` fixture files, copied into `dir/rules`, loaded by the real `createPlugin`. */
async function plantPlugin(dir: TempDir, rules: string[]): Promise<string> {
	for (const rule of rules) await Bun.write(dir.join("rules", rule), Bun.file(path.join(PLANTS, rule)));
	const plugin = dir.join("plugin.mjs");
	await Bun.write(
		plugin,
		`import { createPlugin } from ${JSON.stringify(pathToFileURL(OMP_PLUGIN).href)};\n` +
			`export default await createPlugin(${JSON.stringify(dir.join("rules"))});\n`,
	);
	return plugin;
}

describe("omp oxlint plugin loader", () => {
	it("registers a rules directory's file as omp/<file name> without any list naming it", async () => {
		using dir = TempDir.createSync("@omp-plugin-loader-");
		const plugin = await plantPlugin(dir, ["planted-call.mjs"]);

		const findings = await runOxlint({
			root: path.join(PLANTS, "tree"),
			plugin,
			rules: { "omp/planted-call": "error" },
		});

		expect(findings.map(({ rule, file, line }) => ({ rule, file, line }))).toEqual([
			{ rule: "omp/planted-call", file: "target.ts", line: 5 },
		]);
	});

	it("stops oxlint, naming the file, when a rules directory's file default-exports no rule", async () => {
		using dir = TempDir.createSync("@omp-plugin-loader-");
		const plugin = await plantPlugin(dir, ["planted-call.mjs", "not-a-rule.mjs"]);

		const run = runOxlint({ root: path.join(PLANTS, "tree"), plugin, rules: { "omp/planted-call": "error" } });

		await expect(run).rejects.toThrow(/not-a-rule\.mjs/);
	});
});
