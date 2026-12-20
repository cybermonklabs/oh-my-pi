import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelsConfigFile } from "../../../src/config/models-config";
import { replayModelChanges, replayPresentedModel, writeReplayModelsConfig } from "./process-runner";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

it("writes a models.yml the product loads from a descriptor holding a resolver-only compat value, and probes the whole descriptor", async () => {
	const bundled = getBundledModel("google", "gemini-2.5-flash");
	if (!bundled) throw new Error("fixture-model-missing");
	// The resolver gives a Google host `toolStrictMode: "mixed"`, which the models.yml schema does not accept.
	const recorded = { ...bundled, compat: { ...bundled.compat, toolStrictMode: "mixed" } } as Model;
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-models-config-"));
	scratch.push(dir);
	const file = path.join(dir, "models.yml");
	expect(await writeReplayModelsConfig(file, recorded)).toEqual(["toolStrictMode"]);
	const config = ModelsConfigFile.relocate(file);
	config.invalidate();
	const loaded = config.tryLoad();
	expect(loaded.status).toBe("ok");
	const written = loaded.value?.providers?.[recorded.provider]?.models?.[0];
	const { toolStrictMode: _refused, ...kept } = recorded.compat as Record<string, unknown>;
	expect(written?.compat).toEqual(kept);
	// The probe compares the child's model with the recorded descriptor, not with what the file kept.
	expect(replayModelChanges(replayPresentedModel(recorded), recorded)).toEqual([]);
	expect(
		replayModelChanges(
			{ ...replayPresentedModel(recorded), contextWindow: (recorded.contextWindow ?? 0) + 1 },
			recorded,
		),
	).toEqual(["contextWindow"]);
});
