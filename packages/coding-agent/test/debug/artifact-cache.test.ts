import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearArtifactCache, getArtifactCacheStats } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

afterEach(cleanupTempDirs);

const DAY_MS = 86_400_000;

async function age(target: string, days: number): Promise<void> {
	const when = new Date(Date.now() - days * DAY_MS);
	await fs.utimes(target, when, when);
}

/** `<root>/<project>/<session>.jsonl` plus its artifact dir holding one 5-byte file; every entry backdated by `days`. */
async function session(root: string, project: string, name: string, days: number): Promise<string> {
	const artifacts = path.join(root, project, name);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(`${artifacts}.jsonl`, "{}\n");
	await Bun.write(path.join(artifacts, "bash-1.log"), "hello");
	await age(path.join(artifacts, "bash-1.log"), days);
	await age(`${artifacts}.jsonl`, days);
	await age(artifacts, days);
	return artifacts;
}

const exists = (target: string) =>
	fs.stat(target).then(
		() => true,
		() => false,
	);

describe("artifact cache", () => {
	it("removes stale artifact dirs but keeps transcripts and project folders", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const stale = await session(root, "-old-project", "stale", 60);
		const fresh = await session(root, "-old-project", "fresh", 1);
		await age(path.join(root, "-old-project"), 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(stale)).toBe(false);
		expect(await exists(`${stale}.jsonl`)).toBe(true);
		expect(await exists(fresh)).toBe(true);
		expect(await exists(`${fresh}.jsonl`)).toBe(true);
	});

	it("keeps artifacts of a session whose transcript was written recently", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const resumed = await session(root, "-project", "resumed", 60);
		await age(`${resumed}.jsonl`, 0);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 0 });
		expect(await exists(path.join(resumed, "bash-1.log"))).toBe(true);
	});

	it("reports artifact dirs, not transcripts, in the stats", async () => {
		const root = await tempDir("omp-artifact-cache-");
		await session(root, "-a", "one", 40);
		await session(root, "-b", "two", 2);
		await Bun.write(path.join(root, "-b", "no-artifacts.jsonl"), "{}\n".repeat(100));

		const stats = await getArtifactCacheStats(root);
		expect(stats.count).toBe(2);
		expect(stats.totalSize).toBe(10);
		expect(Date.now() - (stats.oldestDate?.getTime() ?? 0)).toBeGreaterThan(39 * DAY_MS);
	});

	/**
	 * Clearing a stale session removes only its current and legacy tool-output spills
	 * and keeps every other file.
	 */
	it("removes only current and legacy tool-output spills from a stale session", async () => {
		const root = await tempDir("omp-artifact-cache-");
		const project = path.join(root, "-project");
		const stale = path.join(project, "stale");
		const transcriptName = "stale.jsonl";
		const transcript = path.join(project, transcriptName);
		const transcriptContent = '{"id":"stale"}\n';
		const local = path.join(stale, "local");
		const currentSpill = path.join(local, "1.log");
		const legacySpill = path.join(stale, "2.bash.log");
		const keptFiles = Object.entries({
			"Explore.jsonl": '{"id":"Explore"}\n',
			"Explore/Explore.Helper.jsonl": '{"id":"Explore.Helper"}\n',
			"Explore/Explore.Helper.md": "Nested subagent output\n",
			"draft.txt": "Unsent prompt",
			"btw-history/entry-1.json": '{"question":"Side question"}',
			"local/PLAN.md": "Session plan\n",
			"local/paste-1.md": "Pasted text\n",
			"handoff-2026-10-01T10-00-00-000Z.md": "Saved handoff\n",
			"local/notes.log": "Session notes\n",
		});
		await Bun.write(transcript, transcriptContent);
		for (const [name, content] of keptFiles) {
			await Bun.write(path.join(stale, name), content);
		}
		await Bun.write(currentSpill, "Current tool output");
		await Bun.write(legacySpill, "Legacy tool output");

		for (const [name] of keptFiles) {
			await age(path.join(stale, name), 60);
		}
		await age(currentSpill, 60);
		await age(legacySpill, 60);
		await age(path.join(stale, "btw-history"), 60);
		await age(path.join(stale, "Explore"), 60);
		await age(local, 60);
		await age(project, 60);
		await age(root, 60);
		await age(transcript, 60);
		await age(stale, 60);

		const result = await clearArtifactCache(root, 30);

		for (const [name, content] of keptFiles) {
			const file = path.join(stale, name);
			expect(await exists(file), name).toBe(true);
			expect(await Bun.file(file).text(), name).toBe(content);
		}
		expect(await exists(transcript), transcriptName).toBe(true);
		expect(await Bun.file(transcript).text(), transcriptName).toBe(transcriptContent);
		expect(await exists(currentSpill)).toBe(false);
		expect(await exists(legacySpill)).toBe(false);
		expect(await exists(local)).toBe(true);
		expect(await exists(stale)).toBe(true);
		expect(result).toEqual({ removed: 2 });
	});
});
