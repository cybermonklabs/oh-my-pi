import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { pendingArtifactCopyInto } from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { spillUrl, TempDir } from "@oh-my-pi/pi-utils";

// A session's transcript can name spills its `local/` directory lacks: it was moved without them, branched, forked, or
// moved off its journal. Each test below names spill ids in a session whose files for them are gone, makes new spills,
// and checks that no new spill took a named id and that every named link opens nothing rather than the new output.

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

/** The ids 0 to 6, as an older omp numbered a session's first seven spills. */
const NUMBERED = ["0", "1", "2", "3", "4", "5", "6"];

/** A session on disk whose one user message holds `text` and whose directory does not exist. */
async function sessionNaming(dir: string, text: string): Promise<{ file: string; sessionId: string }> {
	const source = SessionManager.create(dir, dir, new FileSessionStorage());
	await source.ensureOnDisk();
	source.appendMessage({ role: "user", content: `existing output: ${text}`, timestamp: Date.now() });
	await source.flush();
	const file = source.getSessionFile();
	if (!file) throw new Error("Expected a persistent session file");
	const sessionId = source.getSessionId();
	await source.close();
	await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
	return { file, sessionId };
}

/**
 * That none of `ids` is a spill `session` gave, and that each named link opens no file at all (the named output is
 * gone; it must not be replaced by new output).
 */
async function expectNoneTaken(session: SessionManager, given: string[], named: string[]): Promise<void> {
	for (const id of given) expect(named).not.toContain(id);
	for (const id of named) expect(await session.getArtifactPath(id)).toBeNull();
}

describe("spill ids of a session moved without its spill files", () => {
	it.each([
		{ form: "a spilled result's artifactId field", naming: () => spilledResult("6") },
		{ form: "local://<id>.log links", naming: () => assistant(NUMBERED.map(id => `local://${id}.log`).join("\n")) },
		{ form: "an older omp's artifact:// link", naming: () => assistant("Full output: artifact://6") },
	])("gives no new spill an id an older omp's transcript names in $form", async ({ naming }) => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		await session.ensureOnDisk();
		session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
		session.appendMessage(naming());
		await session.flush();
		const sessionFile = session.getSessionFile()!;
		await session.close();
		await fs.rm(sessionFile.slice(0, -".jsonl".length), { recursive: true, force: true });

		const moved = await SessionManager.open(sessionFile, tempDir.path());
		try {
			const given: string[] = [];
			for (let i = 0; i < NUMBERED.length + 1; i++) given.push((await moved.saveArtifact(`new output ${i}`))!);
			await expectNoneTaken(moved, given, NUMBERED);
			expect(new Set(given).size).toBe(given.length);
		} finally {
			await moved.close();
		}
	});

	it("reads an older link as not found once the session was resumed without its files and spilled again", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		await session.ensureOnDisk();
		session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
		const links: string[] = [];
		for (const output of ["first output", "second output"])
			links.push(spillUrl((await session.saveArtifact(output))!));
		session.appendMessage(assistant(links.join("\n")));
		await session.flush();
		const file = session.getSessionFile()!;
		const read = (manager: SessionManager, link: string) =>
			new ReadTool({
				cwd: tempDir.path(),
				hasUI: false,
				getSessionFile: () => manager.getSessionFile() ?? null,
				getSessionId: () => manager.getSessionId(),
				getSessionSpawns: () => "*",
				getArtifactsDir: () => manager.getArtifactsDir(),
				settings: Settings.isolated({}),
			}).execute("read", { path: link });
		expect(JSON.stringify(await read(session, links[0]!))).toContain("first output");
		await session.close();
		await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });

		const resumed = await SessionManager.open(file, tempDir.path());
		try {
			const link = spillUrl((await resumed.saveArtifact("another output"))!);
			for (const older of links) await expect(read(resumed, older)).rejects.toThrow("not found");
			expect(JSON.stringify(await read(resumed, link))).toContain("another output");
		} finally {
			await resumed.close();
		}
	});

	it("gives a session another process spilled in, moved without its files, no id that process gave", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const writer = path.join(tempDir.path(), "writer.ts");
		const sessionModule = path.resolve(import.meta.dir, "../../src/session/session-manager.ts");
		await Bun.write(
			writer,
			`import { SessionManager } from ${JSON.stringify(sessionModule)};
const session = SessionManager.create(process.argv[2], process.argv[2]);
await session.ensureOnDisk();
session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
const ids = [];
for (let i = 0; i < 7; i++) ids.push(await session.saveArtifact("output " + i));
session.appendMessage({ role: "user", content: ids.map(id => "Full output: local://" + id + ".log").join("\\n"), timestamp: Date.now() });
await session.flush();
const file = session.getSessionFile();
await session.close();
console.log(JSON.stringify({ file, ids }));
`,
		);
		const child = Bun.spawnSync([process.execPath, writer, tempDir.path()], { cwd: tempDir.path() });
		if (child.exitCode !== 0) throw new Error(`writer failed: ${child.stderr.toString()}`);
		const { file, ids } = JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) as {
			file: string;
			ids: string[];
		};
		expect(ids).toHaveLength(7);
		await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });

		const moved = await SessionManager.open(file, tempDir.path());
		try {
			const given: string[] = [];
			for (let i = 0; i < ids.length + 1; i++) given.push((await moved.saveArtifact(`new output ${i}`))!);
			await expectNoneTaken(moved, given, ids);
		} finally {
			await moved.close();
		}
	}, 60_000);
});

describe("spill ids a session holds in an entry JSON.stringify refuses", () => {
	it("spills from a session not on disk that holds a bigint, and takes no id its transcript names", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		try {
			session.appendMessage({ role: "user", content: "Please read local://0.log", timestamp: Date.now() });
			session.appendCustomEntry("extension-state", { count: 2n });
			const id = await session.saveArtifact("first output");
			expect(id).toBeDefined();
			await expectNoneTaken(session, [id!], ["0"]);
			expect(await Bun.file((await session.getArtifactPath(id!))!).text()).toBe("first output");
		} finally {
			await session.close();
		}
	});
});

describe("spill ids of a session that moves off its journal during its first spill", () => {
	/** Refuses the session's claim, so a rewrite moves it off to a sibling journal. */
	function leaseLostStore(sessionId: string): FileSessionStorage {
		return new (class extends FileSessionStorage {
			override claimSession(
				id: string,
				sessionFile: string,
				options?: Parameters<FileSessionStorage["claimSession"]>[2],
			) {
				return id === sessionId ? null : super.claimSession(id, sessionFile, options);
			}
		})();
	}

	it("gives neither the spill the move overtakes nor the next one an id the transcript names, and opens both in the sibling", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file, sessionId } = await sessionNaming(tempDir.path(), "local://0.log");
		const manager = await SessionManager.open(file, tempDir.path(), leaseLostStore(sessionId), {
			suppressBreadcrumb: true,
		});
		const oldRoot = path.join(file.slice(0, -".jsonl".length), "local");
		// Hold the first spill at its exclusive create in the old root until the move has finished.
		const atCreate = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realOpen = fs.open;
		const open = spyOn(fs, "open").mockImplementation((async (target: Parameters<typeof fs.open>[0], ...rest) => {
			if (rest[0] === "wx" && path.dirname(String(target)) === oldRoot) {
				atCreate.resolve();
				await release.promise;
			}
			return realOpen(target, ...(rest as [string]));
		}) as typeof fs.open);
		// A move copies the old root once the old manager's running saves settle (`ArtifactManager.settled`). Note
		// when it asks, so the test can go on once the copy either waits for the held spill or has run without it.
		const asked = Promise.withResolvers<void>();
		const realSettled = ArtifactManager.prototype.settled as ArtifactManager["settled"] | undefined;
		const settled =
			realSettled &&
			spyOn(ArtifactManager.prototype, "settled").mockImplementation(function (this: ArtifactManager) {
				asked.resolve();
				return realSettled.call(this);
			});
		try {
			const saving = manager.saveArtifact("output the move overtakes");
			await Promise.race([
				atCreate.promise,
				saving.then(id => Promise.reject(new Error(`gave ${id} before its create`))),
			]);
			await manager.rewriteEntries();
			const sibling = manager.getSessionFile()!;
			expect(sibling).not.toBe(file);
			expect(await Bun.file(sibling).text()).toContain("local://0.log");
			const copy = pendingArtifactCopyInto(sibling);
			expect(copy).toBeDefined();
			let copied = false;
			void copy!.then(() => {
				copied = true;
			});
			// Either the move asked the old manager to settle first, or its copy finished on its own and passed the
			// held spill by.
			await Promise.race([asked.promise, copy]);
			expect(copied).toBe(false);
			release.resolve();
			const overtaken = (await saving)!;
			await copy;
			const next = (await manager.saveArtifact("next output"))!;
			expect(next).not.toBe(overtaken);
			await expectNoneTaken(manager, [overtaken, next], ["0"]);
			const siblingRoot = path.join(sibling.slice(0, -".jsonl".length), "local");
			// Both spills open in the session the move goes on in: by id, and by the link the save returned.
			for (const [id, text] of [
				[overtaken, "output the move overtakes"],
				[next, "next output"],
			] as const) {
				expect(await manager.getArtifactPath(id)).toBe(path.join(siblingRoot, `${id}.log`));
				const linked = resolveLocalUrlToPath(`local://${id}.log`, {
					getArtifactsDir: () => manager.getArtifactsDir(),
					getSessionId: () => manager.getSessionId(),
				});
				expect(await Bun.file(linked).text()).toBe(text);
			}
		} finally {
			release.resolve();
			open.mockRestore();
			settled?.mockRestore();
			await manager.close();
		}
	});
});

describe("spill ids a journal names in JSON-escaped text", () => {
	it("takes no id a link whose slashes the journal escapes names", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const { file } = await sessionNaming(tempDir.path(), "local://0.log");
		const text = await Bun.file(file).text();
		expect(text).toContain("local://0.log");
		await Bun.write(file, text.replaceAll("local://0.log", "local:\\/\\/0.log"));
		const session = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(JSON.stringify(session.getBranchView())).toContain("local://0.log");
			const id = (await session.saveArtifact("new output"))!;
			await expectNoneTaken(session, [id], ["0"]);
		} finally {
			await session.close();
		}
	});
});

describe("spill ids of a restored subagent that adopts its parent's spill manager", () => {
	it("gives the subagent's next spill no id its own journal names", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const parent = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		const childDir = path.join(tempDir.path(), "child");
		await fs.mkdir(childDir, { recursive: true });
		const { file: childFile } = await sessionNaming(childDir, "local://0.log");
		const child = await SessionManager.open(childFile, childDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			parent.appendMessage({ role: "user", content: "run the task", timestamp: Date.now() });
			parent.appendMessage(assistant("running it"));
			await parent.flush();
			child.adoptArtifactManager(parent.getArtifactManager());
			const childSpill = (await child.saveArtifact("child output"))!;
			const parentSpill = (await parent.saveArtifact("parent output"))!;
			expect(parentSpill).not.toBe(childSpill);
			await expectNoneTaken(child, [childSpill, parentSpill], ["0"]);
		} finally {
			await child.close();
			await parent.close();
		}
	});
});

describe("spill links of a session an older omp saved", () => {
	it("still open their files: numbered local:// links and numbered artifactId fields", async () => {
		using tempDir = TempDir.createSync("@omp-artifact-ids-past-transcript-");
		const session = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage());
		await session.ensureOnDisk();
		session.appendMessage({ role: "user", content: "run it", timestamp: Date.now() });
		session.appendMessage(assistant("Full output: local://3.log"));
		session.appendMessage(spilledResult("5"));
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();
		// The files an older omp wrote for those spills.
		const local = path.join(file.slice(0, -".jsonl".length), "local");
		await fs.mkdir(local, { recursive: true });
		await Bun.write(path.join(local, "3.log"), "old output 3");
		await Bun.write(path.join(local, "5.log"), "old output 5");

		const reopened = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const options = {
				getArtifactsDir: () => reopened.getArtifactsDir(),
				getSessionId: () => reopened.getSessionId(),
			};
			expect(await Bun.file(resolveLocalUrlToPath("local://3.log", options)).text()).toBe("old output 3");
			expect(await Bun.file((await reopened.getArtifactPath("3"))!).text()).toBe("old output 3");
			expect(await Bun.file((await reopened.getArtifactPath("5"))!).text()).toBe("old output 5");
			const id = (await reopened.saveArtifact("new output"))!;
			expect(["3", "5"]).not.toContain(id);
			expect(await Bun.file((await reopened.getArtifactPath("3"))!).text()).toBe("old output 3");
			expect(await Bun.file((await reopened.getArtifactPath(id))!).text()).toBe("new output");
		} finally {
			await reopened.close();
		}
	});
});
