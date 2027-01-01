/**
 * A write that has begun is not undone by the call's abort. The call reports what it changed: a write or edit whose
 * bytes landed is not reported as aborted, and an aborted call starts no further write.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as lspWritethrough from "@oh-my-pi/pi-coding-agent/lsp/writethrough";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as fileWriteFallback from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";

const ABORT_NOTE = "Note: the call was aborted after this write had begun; the write was completed.";

type TextResult = { content: Array<{ type: string; text?: string }> };

let tmpDir: string;

function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
	const getArtifactsDir = () => path.join(tmpDir, "artifacts");
	const getSessionId = () => "session-a";
	return {
		cwd: tmpDir,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir,
		getSessionId,
		localProtocolOptions: { getArtifactsDir, getSessionId },
		settings: Settings.isolated({}),
		...overrides,
	} as ToolSession;
}

function resultText(result: TextResult): string {
	return result.content.map(part => part.text ?? "").join("\n");
}

/** The call's result, or what it rejected with. */
function settle(call: Promise<unknown>): Promise<unknown> {
	return call.then(
		result => result,
		(rejection: unknown) => rejection,
	);
}

/** Runs every queued microtask (no timer elapses), so the rest of a call's synchronous body has run. */
function drain(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Calls `onWrite` with each path a file write writes, once its bytes have landed. */
function watchFileWrites(onWrite: (destination: string) => void): void {
	const write = fileWriteFallback.writeFileWithFallback;
	spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (dst, content, file) => {
		await write(dst, content, file);
		onWrite(dst);
	});
}

beforeEach(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-write-abort-"));
});

afterEach(async () => {
	mock.restore();
	await removeWithRetries(tmpDir);
});

describe("the write tool and an abort after its write began", () => {
	it("a write on disk that the abort meets after it lands is reported as written, with the abort noted", async () => {
		const target = path.join(tmpDir, "n.md");
		await Bun.write(target, "old\n");
		const controller = new AbortController();
		watchFileWrites(destination => {
			if (destination === target) controller.abort();
		});

		const settled = await settle(
			new WriteTool(createSession()).execute(
				"landed-disk-write",
				{ path: "n.md", content: "new\n" },
				controller.signal,
			),
		);

		// The file first, so a failure shows whether the call wrote.
		expect(await Bun.file(target).text()).toBe("new\n");
		expect(controller.signal.aborted).toBe(true);
		expect(settled).not.toBeInstanceOf(Error);
		const text = resultText(settled as TextResult);
		expect(text).toContain("Successfully wrote 4 bytes to n.md");
		expect(text).toContain(ABORT_NOTE);
	});

	it("a write with LSP on that the abort meets after it lands is reported as written", async () => {
		const target = path.join(tmpDir, "n.md");
		await Bun.write(target, "old\n");
		const controller = new AbortController();
		watchFileWrites(destination => {
			if (destination === target) controller.abort();
		});

		const settled = await settle(
			new WriteTool(createSession({ enableLsp: true })).execute(
				"landed-lsp-write",
				{ path: "n.md", content: "new\n" },
				controller.signal,
			),
		);

		expect(await Bun.file(target).text()).toBe("new\n");
		expect(settled).not.toBeInstanceOf(Error);
		expect(resultText(settled as TextResult)).toContain(ABORT_NOTE);
	});

	it("a write through an ACP client that the abort meets after the client wrote is reported as written", async () => {
		const target = path.join(tmpDir, "n.md");
		await Bun.write(target, "old\n");
		const controller = new AbortController();
		const bridge: ClientBridge = {
			capabilities: { writeTextFile: true },
			writeTextFile: async ({ path: written, content }) => {
				await Bun.write(written, content);
				controller.abort();
			},
		};

		const settled = await settle(
			new WriteTool(createSession({ getClientBridge: () => bridge })).execute(
				"landed-bridge-write",
				{ path: "n.md", content: "new\n" },
				controller.signal,
			),
		);

		expect(await Bun.file(target).text()).toBe("new\n");
		expect(settled).not.toBeInstanceOf(Error);
		expect(resultText(settled as TextResult)).toContain(ABORT_NOTE);
	});

	it("a write the abort meets before it begins ends as aborted and writes nothing (control)", async () => {
		const target = path.join(tmpDir, "n.md");
		const controller = new AbortController();
		// The session's bridge lookup comes after every step that resolves the target and before
		// the write: the abort lands there.
		const session = createSession({
			getClientBridge: () => {
				controller.abort();
				return undefined;
			},
		});

		const settled = await settle(
			new WriteTool(session).execute("aborted-before-write", { path: "n.md", content: "new\n" }, controller.signal),
		);
		await drain();

		expect(settled).toBeInstanceOf(Error);
		// The call ends at the abort: the standard abort error, not the body's own check.
		expect((settled as Error).message).toStartWith("Aborted:");
		expect(existsSync(target)).toBe(false);
	});

	it("a SQLite row write the abort meets before it begins writes no row", async () => {
		const dbPath = path.join(tmpDir, "data.sqlite");
		const setup = new Database(dbPath);
		setup.run("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)");
		setup.close();
		const controller = new AbortController();
		// The plan-mode lookup is the last step before the row write: the abort lands there.
		const session = createSession({
			getPlanModeState: () => {
				controller.abort();
				return undefined;
			},
		});

		const settled = await settle(
			new WriteTool(session).execute(
				"aborted-before-row",
				{ path: `${dbPath}:users`, content: "{ name: 'Grace' }" },
				controller.signal,
			),
		);
		await drain();

		expect(controller.signal.aborted).toBe(true);
		expect(settled).toBeInstanceOf(Error);
		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 });
		} finally {
			db.close();
		}
	});

	it("an archive member write that the abort meets once its rename lands is reported as written", async () => {
		const archive = path.join(tmpDir, "bundle.tar");
		await writeArchive(archive, "tar", [["m.txt", "old"]]);
		const controller = new AbortController();
		// The member write publishes its new archive with one rename; the abort lands right after it.
		const rename = fs.rename;
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			await rename(from, to);
			if (to === archive) controller.abort();
		});

		const settled = await settle(
			new WriteTool(createSession()).execute(
				"landed-archive-member",
				{ path: `${archive}:m.txt`, content: "new" },
				controller.signal,
			),
		);

		const members = await readArchiveEntries({ path: archive, format: "tar" });
		expect(await new Response(members.get("m.txt")).text()).toBe("new");
		expect(controller.signal.aborted).toBe(true);
		expect(settled).not.toBeInstanceOf(Error);
		const text = resultText(settled as TextResult);
		expect(text).toContain("Successfully wrote 3 bytes to");
		expect(text).toContain(ABORT_NOTE);
	});
});

describe("the write tool and an abort around a conflict:// write", () => {
	const TWO_WAY = [
		"line 1",
		"<<<<<<< HEAD",
		"oldApi(x)",
		"=======",
		"newApi(x)",
		">>>>>>> feature/x",
		"line N",
		"",
	].join("\n");

	async function conflictTools(session: ToolSession) {
		const tools = await createTools(session, ["read", "write"]);
		const read = tools.find(tool => tool.name === "read");
		const write = tools.find(tool => tool.name === "write");
		if (!read || !write) throw new Error("missing read or write tool");
		return { read, write };
	}

	/** Settles once each `conflict://` handler run of the router has ended, counting the runs. */
	function watchHandlerRuns(): { runs: () => number; settled: () => Promise<unknown> } {
		const router = InternalUrlRouter.instance();
		const write = router.write.bind(router);
		const running: Promise<unknown>[] = [];
		spyOn(router, "write").mockImplementation((...args: Parameters<typeof router.write>) => {
			const run = write(...args);
			running.push(run.catch(() => {}));
			return run;
		});
		return { runs: () => running.length, settled: () => Promise.all(running) };
	}

	it("a conflict:// write that the abort meets after its handler checked the file writes nothing", async () => {
		const filePath = path.join(tmpDir, "foo.ts");
		await Bun.write(filePath, TWO_WAY);
		const controller = new AbortController();
		const session = createSession();
		const { read, write } = await conflictTools(session);
		await read.execute("read-foo", { path: "foo.ts" });
		const handler = watchHandlerRuns();
		// The handler's own check that the file exists comes before it reads and splices it.
		const exists = fs.exists;
		spyOn(fs, "exists").mockImplementation(async target => {
			const found = await exists(target);
			if (target === filePath) controller.abort();
			return found;
		});

		const settled = await settle(
			write.execute("aborted-conflict", { path: "conflict://1", content: "newApi(x);\n" }, controller.signal),
		);
		await handler.settled();

		expect(handler.runs()).toBe(1);
		expect(settled).toBeInstanceOf(Error);
		expect(await Bun.file(filePath).text()).toBe(TWO_WAY);
	});

	it("a conflict:// write that the abort meets at the plan-mode check never reaches its handler", async () => {
		const filePath = path.join(tmpDir, "foo.ts");
		await Bun.write(filePath, TWO_WAY);
		const controller = new AbortController();
		const session = createSession();
		const { read, write } = await conflictTools(session);
		await read.execute("read-foo", { path: "foo.ts" });
		const handler = watchHandlerRuns();
		// Tool construction also checks plan mode; arm the abort only for this write's guard.
		const planChecked = mock(() => {
			controller.abort();
			return undefined;
		});
		session.getPlanModeState = planChecked;
		expect(controller.signal.aborted).toBe(false);

		const settled = await settle(
			write.execute("aborted-conflict-plan", { path: "conflict://1", content: "newApi(x);\n" }, controller.signal),
		);
		// Drain the body past its awaited guard before checking that no handler started.
		await drain();
		await handler.settled();

		expect(planChecked).toHaveBeenCalled();
		expect(controller.signal.aborted).toBe(true);
		expect(handler.runs()).toBe(0);
		expect(settled).toBeInstanceOf(Error);
		expect(await Bun.file(filePath).text()).toBe(TWO_WAY);
	});

	it("a conflict://* write that the abort meets after its first file is reported, naming the file not written", async () => {
		const first = path.join(tmpDir, "a.ts");
		const second = path.join(tmpDir, "b.ts");
		await Bun.write(first, TWO_WAY);
		await Bun.write(second, TWO_WAY);
		const controller = new AbortController();
		const session = createSession();
		const { read, write } = await conflictTools(session);
		await read.execute("read-a", { path: "a.ts" });
		await read.execute("read-b", { path: "b.ts" });
		// The second file's existence check comes after the first file is written.
		const exists = fs.exists;
		spyOn(fs, "exists").mockImplementation(async target => {
			const found = await exists(target);
			if (target === second) controller.abort();
			return found;
		});

		const settled = await settle(
			write.execute("aborted-conflict-all", { path: "conflict://*", content: "@theirs" }, controller.signal),
		);

		expect(await Bun.file(first).text()).toBe("line 1\nnewApi(x)\nline N\n");
		expect(await Bun.file(second).text()).toBe(TWO_WAY);
		expect(settled).not.toBeInstanceOf(Error);
		const text = resultText(settled as TextResult);
		expect(text).toContain("a.ts: 1 conflict");
		expect(text).toContain("b.ts: 1 conflict (not written: the call was aborted)");
		expect(text).toContain(ABORT_NOTE);
	});

	it("a conflict://* write keeps a post-write failure when aborted before the next file", async () => {
		const first = path.join(tmpDir, "a.ts");
		const second = path.join(tmpDir, "b.ts");
		const overwritten = "replaced by another writer\n";
		await Bun.write(first, TWO_WAY);
		await Bun.write(second, TWO_WAY);
		const controller = new AbortController();
		const session = createSession();
		const { read, write } = await conflictTools(session);
		await read.execute("read-a", { path: "a.ts" });
		await read.execute("read-b", { path: "b.ts" });
		// Replace the real write before the resolution is verified on disk.
		const commit = lspWritethrough.writethroughNoop;
		spyOn(lspWritethrough, "writethroughNoop").mockImplementation(async (...args) => {
			const result = await commit(...args);
			if (args[0] === first) await Bun.write(first, overwritten);
			return result;
		});
		const exists = fs.exists;
		spyOn(fs, "exists").mockImplementation(async target => {
			const found = await exists(target);
			if (target === second) controller.abort();
			return found;
		});

		const settled = await settle(
			write.execute(
				"aborted-conflict-after-failure",
				{ path: "conflict://*", content: "@theirs" },
				controller.signal,
			),
		);

		expect(await Bun.file(first).text()).toBe(overwritten);
		expect(await Bun.file(second).text()).toBe(TWO_WAY);
		expect(controller.signal.aborted).toBe(true);
		expect(settled).toBeInstanceOf(Error);
		const text = (settled as Error).message;
		expect(text).toContain("Failed to resolve 2 files");
		expect(text).toContain("a.ts: 1 conflict (the file on disk does not hold the resolution after the write");
		expect(text).toContain("b.ts: 1 conflict (not written: the call was aborted)");
	});
});

describe("the edit tool and an abort while it writes", () => {
	function editSession(overrides: Partial<ToolSession> = {}): ToolSession {
		return createSession({ settings: Settings.isolated({ "edit.mode": "hashline" }), ...overrides });
	}

	/** A hashline payload that replaces line 1 of each named file, under the tag a read of it left. */
	async function hashlineInput(session: ToolSession, edits: Record<string, string>): Promise<string> {
		const sections: string[] = [];
		for (const [name, text] of Object.entries(edits)) {
			await new ReadTool(session).execute(`read-${name}`, { path: name });
			const tag = getEditStore(session).headHash(path.join(tmpDir, name));
			expect(tag).not.toBeNull();
			sections.push(`[${name}#${tag}]\nPUT 1.=1:\n+${text}\n`);
		}
		return sections.join("");
	}

	it("a two-file edit that the abort meets after its first write names that file and leaves the other", async () => {
		await Bun.write(path.join(tmpDir, "a.md"), "old a\n");
		await Bun.write(path.join(tmpDir, "b.md"), "old b\n");
		const session = editSession();
		const input = await hashlineInput(session, { "a.md": "new a", "b.md": "new b" });
		const controller = new AbortController();
		const written: string[] = [];
		watchFileWrites(destination => {
			written.push(destination);
			controller.abort();
		});

		const settled = await settle(
			new EditTool(session, "hashline").execute("two-files", { input }, controller.signal),
		);

		expect(written).toHaveLength(1);
		const [first] = written;
		const other = first === path.join(tmpDir, "a.md") ? "b.md" : "a.md";
		expect(await Bun.file(path.join(tmpDir, other)).text()).toBe(`old ${other[0]}\n`);
		expect(await Bun.file(first).text()).toBe(`new ${path.basename(first)[0]}\n`);
		expect(settled).toBeInstanceOf(ToolAbortError);
		expect((settled as Error).message).toBe(
			`Edit cancelled after changing ${path.basename(first)}; no other file was changed.`,
		);
	});

	it("an edit already aborted when it is called ends as aborted and writes nothing", async () => {
		await Bun.write(path.join(tmpDir, "a.md"), "old a\n");
		const session = editSession();
		const input = await hashlineInput(session, { "a.md": "new a" });
		const controller = new AbortController();
		controller.abort();

		const settled = await settle(new EditTool(session, "hashline").execute("aborted", { input }, controller.signal));

		expect(await Bun.file(path.join(tmpDir, "a.md")).text()).toBe("old a\n");
		expect(settled).toBeInstanceOf(Error);
	});

	it("an edit with LSP on that the abort meets after its write lands succeeds", async () => {
		const target = path.join(tmpDir, "a.md");
		await Bun.write(target, "old a\n");
		const session = editSession({ enableLsp: true });
		const input = await hashlineInput(session, { "a.md": "new a" });
		const controller = new AbortController();
		watchFileWrites(destination => {
			if (destination === target) controller.abort();
		});

		const settled = await settle(new EditTool(session, "hashline").execute("lsp-on", { input }, controller.signal));

		expect(await Bun.file(target).text()).toBe("new a\n");
		expect(controller.signal.aborted).toBe(true);
		expect(settled).not.toBeInstanceOf(Error);
		const result = settled as TextResult & { isError?: boolean };
		expect(resultText(result)).not.toContain(ToolAbortError.MESSAGE);
		expect(result.isError).not.toBe(true);
	});

	it("a bridge write that the call's abort stops reports the abort, not an empty error", async () => {
		// The session's bridge lookup aborts the call as the write begins, so the bridge route's last
		// check fails the write before the client is asked to write.
		const target = path.join(tmpDir, "n.md");
		await Bun.write(target, "old\n");
		const controller = new AbortController();
		const bridgeWrites: string[] = [];
		const bridge: ClientBridge = {
			capabilities: { writeTextFile: true },
			writeTextFile: async ({ path: written }) => {
				bridgeWrites.push(written);
			},
		};
		const session = createSession({
			settings: Settings.isolated({ "edit.enforceSeenLines": false }),
			getClientBridge: () => {
				controller.abort();
				return bridge;
			},
		});

		const result = await new EditTool(session, "replace").execute(
			"aborted-bridge-write",
			{ path: "n.md", old_string: "old", new_string: "new" },
			controller.signal,
		);

		// The file first, so a failure shows whether the call wrote.
		expect(await Bun.file(target).text()).toBe("old\n");
		expect(bridgeWrites).toEqual([]);
		expect(result.isError).toBe(true);
		expect(result.details?.errorKind).toBe("write_failed");
		expect(result.content).toEqual([{ type: "text", text: ToolAbortError.MESSAGE }]);
	});
});
