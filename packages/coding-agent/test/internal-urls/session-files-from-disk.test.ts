import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { registerArtifactsDir, sessionFilesFromDisk } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("sessionFilesFromDisk", () => {
	it("resolves a repeated id to the caller's preferred dir even when its copy is nested deeper", async () => {
		using tempDir = TempDir.createSync("@session-files-");
		const preferred = path.join(tempDir.path(), "preferred");
		const registered = path.join(tempDir.path(), "registered");
		// The registered copy is top-level, so its listing lands first; the preferred dir still wins.
		const deepPreferred = path.join(preferred, "a", "b", "c", "Worker.jsonl");
		await Bun.write(deepPreferred, "");
		await Bun.write(path.join(registered, "Worker.jsonl"), "");
		cleanups.push(registerArtifactsDir(registered));

		const found = await sessionFilesFromDisk(preferred);

		expect(found.get("Worker")).toBe(deepPreferred);
	});

	it("can restrict an artifacts scan without narrowing ordinary history discovery", async () => {
		using tempDir = TempDir.createSync("@session-preferred-");
		const preferred = tempDir.join("preferred");
		const registered = tempDir.join("registered");
		const source = path.join(preferred, "Worker.jsonl");
		const sourceText = `${JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "preferred-session",
			timestamp: "2026-10-01T00:00:00.000Z",
			cwd: tempDir.path(),
		})}\n`;
		const unrelated = path.join(registered, "UnrelatedOnly.jsonl");
		const twins = [path.join(preferred, "a", "Twin.jsonl"), path.join(preferred, "b", "Twin.jsonl")];
		for (const file of [source, path.join(registered, "Worker.jsonl"), unrelated, ...twins]) {
			await Bun.write(file, sourceText);
		}
		cleanups.push(registerArtifactsDir(registered));
		const storage = new FileSessionStorage();

		expect((await sessionFilesFromDisk(preferred, { storage })).get("UnrelatedOnly")).toBe(unrelated);
		const preferredOnly = await sessionFilesFromDisk(preferred, { onlyPreferred: true, storage });
		expect(preferredOnly.has("UnrelatedOnly")).toBe(false);
		const candidates = await sessionFilesFromDisk(preferred, {
			onlyPreferred: true,
			preserveDuplicates: true,
			storage,
		});
		expect(candidates.get("Twin")?.toSorted()).toEqual(twins.toSorted());
		expect(candidates.has("UnrelatedOnly")).toBe(false);
		for (const file of [source, unrelated, ...twins]) expect(await Bun.file(file).text()).toBe(sourceText);
	});
});
