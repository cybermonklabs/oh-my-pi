/**
 * An extension reloads when anything it evaluates has changed, and a module it imports for its data — the JSON
 * settings beside it, a table, a text asset — is part of that. The reload decision reads the graph's fingerprint,
 * so a data module left out of the fingerprint keeps the previous evaluation and the extension goes on running
 * with settings nobody has on disk any more.
 */
import { expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { TempDir } from "@oh-my-pi/pi-utils";

it("reloads an extension when only its relative JSON settings changed", async () => {
	using tmp = TempDir.createSync("@omp-extension-json-reload-");
	const entry = path.join(tmp.path(), "extension.ts");
	const settings = path.join(tmp.path(), "settings.json");
	await writeFile(entry, 'import settings from "./settings.json"; export const value = settings.value;');
	await writeFile(settings, JSON.stringify({ value: "first" }));
	expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "first" });

	await writeFile(settings, JSON.stringify({ value: "second" }));
	expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "second" });
});

it("reloads an extension when a JSON module behind a relative import changed", async () => {
	using tmp = TempDir.createSync("@omp-extension-json-deep-reload-");
	const entry = path.join(tmp.path(), "extension.ts");
	const helper = path.join(tmp.path(), "helper.ts");
	const settings = path.join(tmp.path(), "settings.json");
	await writeFile(entry, 'export { value } from "./helper";');
	await writeFile(helper, 'import settings from "./settings.json"; export const value = settings.value;');
	await writeFile(settings, JSON.stringify({ value: "first" }));
	expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "first" });

	await writeFile(settings, JSON.stringify({ value: "second" }));
	expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "second" });
});

it("evaluates an unchanged extension once, data module and all", async () => {
	// The control for the rows above: the fingerprint must still hold a graph equal, so a load that changed
	// nothing gives the evaluation the last one made rather than a second copy of the whole graph.
	using tmp = TempDir.createSync("@omp-extension-json-stable-");
	const entry = path.join(tmp.path(), "extension.ts");
	const settings = path.join(tmp.path(), "settings.json");
	await writeFile(
		entry,
		'import settings from "./settings.json"; export const value = settings.value; export const stamp = {};',
	);
	await writeFile(settings, JSON.stringify({ value: "first" }));
	const first = (await loadLegacyPiModule(entry)) as { value: string; stamp: object };
	const second = (await loadLegacyPiModule(entry)) as { value: string; stamp: object };
	expect(second.stamp).toBe(first.stamp);
	expect(second.value).toBe("first");
});
