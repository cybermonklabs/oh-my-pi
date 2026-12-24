/**
 * The model a memory stage runs on, from its role: a role whose only match is another provider's copy without
 * credentials never runs on that copy; the role's `retry.fallbackChains` entry with credentials serves, and with
 * none the session's model does, as for any role that names no model.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveMemoryModel } from "@oh-my-pi/pi-coding-agent/memories";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";

describe("a memory stage's model", () => {
	/** A kilo row named `openai/<id>` for an id the bundled `openai` catalog lacks: another provider's flat id. */
	const flat = getBundledModels("kilo").find(
		model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
	);
	if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
	const entry = getBundledModels("openai").find(model => model.id.startsWith("gpt-") && !/[:@]/.test(model.id))!;
	const sessionModel = getBundledModels("openai").find(model => model.id.startsWith("gpt-") && model.id !== entry.id)!;
	const key = (model: Model | undefined) => (model ? `${model.provider}/${model.id}` : undefined);

	/** The model the `default` role set to `role` gives a memory stage, `openai` keyed and listing its other models. */
	const memoryModel = (role: string, chain: string[] | undefined) =>
		withoutAmbientCredentials(async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-memory-model-"));
			const authStorage = createInMemoryAuthStorage();
			try {
				authStorage.keys.setRuntime("openai", "openai-key");
				const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
					fetch: async () => new Response("", { status: 404 }),
				});
				const settings = Settings.isolated({
					modelRoles: { default: role },
					...(chain ? { "retry.fallbackChains": { default: chain } } : {}),
				});
				return key(
					await resolveMemoryModel({
						modelRegistry,
						session: { settings, model: sessionModel },
						fallbackRole: "default",
					}),
				);
			} finally {
				authStorage.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

	it("runs on the role's chain entry where its only match is refused", async () => {
		expect(await memoryModel(flat.id, [key(entry)!])).toBe(key(entry));
	});

	it("never runs on the refused copy where the role has no chain", async () => {
		expect(await memoryModel(flat.id, undefined)).toBe(key(sessionModel));
	});

	it("runs on the role's own model where it resolves", async () => {
		// The control: a role naming a keyed model outright.
		expect(await memoryModel(key(entry)!, undefined)).toBe(key(entry));
	});
});
