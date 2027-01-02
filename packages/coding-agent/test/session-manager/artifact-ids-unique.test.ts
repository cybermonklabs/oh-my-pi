import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { copyLocalArtifacts, listLocalFiles } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { spillFileName, TempDir } from "@oh-my-pi/pi-utils";

function spillRecordPath(localRoot: string): string {
	return path.join(path.dirname(localRoot), `.${path.basename(localRoot)}.spills`);
}

async function recordedSpillIds(localRoot: string): Promise<Set<string>> {
	try {
		const text = await fs.readFile(spillRecordPath(localRoot), "utf8");
		return new Set(text.split("\n").filter(line => line.length > 0));
	} catch {
		return new Set();
	}
}

const NEW_ID = /^[0-9a-z]{9}-[0-9a-z]{13}$/;

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function spilledResult(artifactId: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "the head and tail of a long output" }],
		isError: false,
		details: { meta: { truncation: { direction: "middle", truncatedBy: "bytes", artifactId } } },
		timestamp: Date.now(),
	} as ToolResultMessage;
}

async function movedWithoutFiles(dir: string, naming: "link" | "field"): Promise<string> {
	const source = SessionManager.create(dir, dir, new FileSessionStorage());
	source.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
	if (naming === "link") source.appendMessage(assistant("Full output: local://0.log"));
	else source.appendMessage(spilledResult("0"));
	source.appendMessage(assistant("done"));
	await source.flush();
	const file = source.getSessionFile()!;
	await source.close();
	await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
	return file;
}

describe("artifact ids of a session moved without its artifact files", () => {
	it.each(["link", "field"] as const)(
		"gives new output a new id, not the one the transcript's %s names",
		async naming => {
			using tempDir = TempDir.createSync("@omp-artifact-ids-unique-");
			const file = await movedWithoutFiles(tempDir.path(), naming);
			const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				const id = await session.saveArtifact("new output");
				expect(id).not.toBe("0");
				expect(id).toMatch(NEW_ID);
				expect(await Bun.file((await session.getArtifactPath(id!))!).text()).toBe("new output");
				expect(await session.getArtifactPath("0")).toBeNull();
			} finally {
				await session.close();
			}
		},
	);
});

it("does not reuse a spill id in an empty restored root under the same clock reading in a new process", async () => {
	using dir = TempDir.createSync("@omp-artifact-ids-unique-");
	const artifactsModule = path.resolve(import.meta.dir, "../../src/session/artifacts.ts");
	const clock = dir.join("clock.ts");
	const driver = dir.join("spill.ts");
	await Bun.write(clock, "Date.now = () => Date.UTC(2026, 11, 25); Math.random = () => 0.5;");
	await Bun.write(
		driver,
		`import { ArtifactManager } from ${JSON.stringify(artifactsModule)};
const manager = new ArtifactManager(process.argv[2], null);
console.log(await manager.save("new output"));`,
	);
	const original = dir.join("original");
	const restored = dir.join("restored");
	const run = (root: string) => {
		const child = Bun.spawnSync([process.execPath, "--preload", clock, driver, root], {
			cwd: dir.path(),
			timeout: 15_000,
		});
		if (child.exitCode !== 0) throw new Error(child.stderr.toString());
		return child.stdout.toString().trim();
	};
	const id = run(original);
	const newId = run(restored);
	expect(newId).not.toBe(id);
	const reopened = new ArtifactManager(restored, null);
	expect(await reopened.getPath(id)).toBeNull();
	expect(await Bun.file((await reopened.getPath(newId))!).text()).toBe("new output");
});

describe("ArtifactManager", () => {
	it("claims each id's file before content lands, and draws again while an id names an existing file", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-unique-");
		const drawn = ["0mjlwa3k2-q7z0x4m1p9b2c", "0mjlwa3k2-q7z0x4m1p9b2c", "0mjlwa3k2-q7z0x4m1p9b2d"];
		const manager = new ArtifactManager(tempDir.join("local"), null, undefined, () => drawn.shift()!);
		const first = await manager.allocatePath();
		expect(first.id).toBe("0mjlwa3k2-q7z0x4m1p9b2c");
		expect(await Bun.file(first.path).exists()).toBe(true);
		expect(await manager.save("second")).toBe("0mjlwa3k2-q7z0x4m1p9b2d");
		expect(await Bun.file(first.path).text()).toBe("");
	});

	it("gives up after 16 ids that each name an existing file", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-unique-");
		const root = tempDir.join("local");
		const taken = path.join(root, "0mjlwa3k2-q7z0x4m1p9b2c.log");
		await Bun.write(taken, "taken");
		let draws = 0;
		const manager = new ArtifactManager(root, null, undefined, () => {
			if (++draws > 16) throw new Error("Allocation exceeded the retry limit");
			return "0mjlwa3k2-q7z0x4m1p9b2c";
		});
		await expect(manager.save("new")).rejects.toThrow("No free artifact id");
		expect(draws).toBe(16);
		expect(await Bun.file(taken).text()).toBe("taken");
	});

	it("names each id it wrote in the directory's record, and keeps an artifact whose record could not be written", async () => {
		using dir = TempDir.createSync("@omp-artifact-record-");
		const root = dir.join("local");
		const manager = new ArtifactManager(root, null);
		const first = await manager.save("one");
		const second = await manager.save("two");
		expect((await fs.readFile(spillRecordPath(root), "utf8")).split("\n").filter(Boolean)).toEqual([first, second]);

		await fs.rm(spillRecordPath(root));
		await fs.mkdir(spillRecordPath(root));
		const third = await manager.save("three");
		expect(await manager.exists(third)).toBe(true);
		expect(await Bun.file((await manager.getPath(third))!).text()).toBe("three");
		expect(await recordedSpillIds(root)).toEqual(new Set());
	});

	it("records an id it saves after a record whose last line was cut short", async () => {
		using dir = TempDir.createSync("@omp-artifact-record-");
		const root = dir.join("local");
		await Bun.write(spillRecordPath(root), "0mjlwa3k2-q7z0");
		const manager = new ArtifactManager(root, null);
		const id = await manager.save("output");
		expect((await recordedSpillIds(root)).has(id)).toBe(true);
	});

	it("gives a session and the clone it hands its journal to different ids", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-unique-");
		const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
		session.appendMessage(assistant("done"));
		await session.flush();
		const clone = session.cloneCurrentSession();
		try {
			const ids = await Promise.all([
				session.saveArtifact("host"),
				clone.saveArtifact("clone"),
				session.saveArtifact("host again"),
			]);
			expect(new Set(ids).size).toBe(3);
			for (const id of ids) expect(id).toMatch(NEW_ID);
		} finally {
			await clone.close();
			await session.close();
		}
	});
});

it("copies a user's files in a folder named local inside the local:// root, a .spills file among them", async () => {
	using dir = TempDir.createSync("@omp-artifact-ids-unique-");
	const source = dir.join("source");
	const destination = dir.join("destination");
	const nested = path.join("local", "research", "local");
	const tagged = "0mjlwa3k2-q7z0x4m1p9b2c.log";
	await Bun.write(`${source}.jsonl`, "{}\n");
	await Bun.write(path.join(source, nested, ".spills"), "user notes\n");
	await Bun.write(path.join(source, nested, tagged), "research log");

	await copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`);

	expect(await Bun.file(path.join(destination, nested, ".spills")).text()).toBe("user notes\n");
	expect(await Bun.file(path.join(destination, nested, tagged)).text()).toBe("research log");
});

const USER_SPILLS_FILE = "Project notes\nSecond line without a newline";

async function sessionWithUserSpillsFile(dir: TempDir) {
	const session = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
	session.appendMessage(assistant("done"));
	await session.flush();
	const localRoot = path.join(session.getArtifactsDir()!, "local");
	await Bun.write(path.join(localRoot, ".spills"), USER_SPILLS_FILE);
	return { session, localRoot };
}

describe("a user's local://.spills file", () => {
	it("keeps its bytes and stays listed when the session saves a new spill", async () => {
		using dir = TempDir.createSync("@omp-artifact-ids-unique-");
		const { session, localRoot } = await sessionWithUserSpillsFile(dir);
		try {
			const id = await session.saveArtifact("new output");
			expect(await Bun.file((await session.getArtifactPath(id!))!).text()).toBe("new output");
			expect(await Bun.file(path.join(localRoot, ".spills")).text()).toBe(USER_SPILLS_FILE);
			const listed = await listLocalFiles({ getArtifactsDir: () => session.getArtifactsDir() });
			expect(listed.map(entry => entry.name)).toContain(".spills");
		} finally {
			await session.close();
		}
	});

	it("is copied byte for byte with the session's files and with its local:// root", async () => {
		using dir = TempDir.createSync("@omp-artifact-ids-unique-");
		const { session, localRoot } = await sessionWithUserSpillsFile(dir);
		try {
			const id = await session.saveArtifact("new output");
			await copySessionArtifacts(session.getSessionFile()!, dir.join("copy.jsonl"));
			expect(await Bun.file(dir.join("copy", "local", ".spills")).text()).toBe(USER_SPILLS_FILE);
			expect(await Bun.file(dir.join("copy", "local", spillFileName(id!))).text()).toBe("new output");
			const handedOff = dir.join("handed-off", "local");
			await copyLocalArtifacts(localRoot, handedOff);
			expect(await Bun.file(path.join(handedOff, ".spills")).text()).toBe(USER_SPILLS_FILE);
			expect(await Bun.file(path.join(handedOff, spillFileName(id!))).text()).toBe("new output");
		} finally {
			await session.close();
		}
	});
});
