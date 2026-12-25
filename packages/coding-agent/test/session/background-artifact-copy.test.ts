import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { LocalProtocolOptions } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { materializeImageChipLinks } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { spillUrl, TempDir } from "@oh-my-pi/pi-utils";
import { createInputContext } from "../helpers/tcodingagen16";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

afterEach(() => {
	vi.restoreAllMocks();
});

/** File storage whose lease on one session id another process took over. */
class LostLeaseStorage extends FileSessionStorage {
	lost: string | undefined;
	sessionClaimLost(sessionId: string): boolean {
		return sessionId === this.lost;
	}
}

/** Whether `a` and `b` name one directory, through any symlink. */
function sameDir(a: string, b: string): boolean {
	const real = (dir: string) => {
		try {
			return fs.realpathSync(dir);
		} catch {
			return path.resolve(dir);
		}
	};
	return real(a) === real(b);
}

/**
 * Holds `fs.promises.cp` out of the real directory `source` until `release()`, and releases it too, after `onWait`, as
 * soon as {@link ArtifactManager.copySettled} is asked about `waitedOn`, which only a reader that waits for the copy
 * does (1dd2b0cb has no `copySettled`).
 */
function holdCopyOutOf(source: string, waitedOn: () => string | null, onWait?: () => void): { release(): void } {
	const hold = Promise.withResolvers<void>();
	const cp = fs.promises.cp;
	vi.spyOn(fs.promises, "cp").mockImplementation(async (...args: Parameters<typeof cp>) => {
		if (String(args[0]) === source) await hold.promise;
		return cp.apply(fs.promises, args);
	});
	if (typeof ArtifactManager.copySettled === "function") {
		const copySettled = ArtifactManager.copySettled.bind(ArtifactManager);
		vi.spyOn(ArtifactManager, "copySettled").mockImplementation(dir => {
			const watched = waitedOn();
			if (watched && sameDir(dir, watched)) {
				onWait?.();
				hold.resolve();
			}
			return copySettled(dir);
		});
	}
	return { release: () => hold.resolve() };
}

/** Read `url` through the router at the `local://` root `options` name, as the session's tools do. */
function readLocal(options: LocalProtocolOptions, url: string): Promise<unknown> {
	return InternalUrlRouter.instance()
		.resolve(url, { localProtocolOptions: options })
		.then(
			resource => resource.content,
			(error: unknown) => String(error),
		);
}

/** The `local://` mapping of `manager`'s current session. */
function sessionOptions(manager: SessionManager): LocalProtocolOptions {
	return { getArtifactsDir: () => manager.getArtifactsDir(), getSessionId: () => manager.getSessionId() };
}

/** A persisted session holding one spill and a user message citing it, which a branch copies. */
async function sessionWithSpill(root: string, storage?: FileSessionStorage) {
	const manager = SessionManager.create(root, path.join(root, "sessions"), storage);
	const spillId = await manager.saveArtifact("cited bytes");
	if (spillId === undefined) throw new Error("Expected a persisted spill");
	const cut = manager.appendMessage({ role: "user", content: spillUrl(spillId), timestamp: Date.now() });
	await manager.flush();
	return { manager, spillId, cut, source: fs.realpathSync(manager.getArtifactsDir()!) };
}

it("moves a branch whose artifact copy has not landed with the spills that copy brings", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-move-");
	const storage = new LostLeaseStorage();
	const manager = SessionManager.create(tempDir.path(), tempDir.path(), storage);
	let hold: { release(): void } | undefined;
	try {
		const spillId = await manager.saveArtifact("cited bytes");
		if (spillId === undefined) throw new Error("Expected a persisted spill");
		const cut = manager.appendMessage({ role: "user", content: spillUrl(spillId), timestamp: Date.now() });
		await manager.flush();
		let branched: string | null = null;
		hold = holdCopyOutOf(fs.realpathSync(manager.getArtifactsDir()!), () => branched);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();

		// The lease on the branch is lost: the next write moves the session to a new file, copying the branch's
		// artifacts. That copy waits for the branch's own copy, which ends the hold; one that does not wait copies
		// the branch's directory while it is still empty.
		storage.lost = manager.getSessionId();
		await manager.rewriteEntries();
		const moved = manager.getArtifactsDir();
		expect(moved).not.toBe(branched);
		await manager.flush();
		hold.release();

		const kept = await manager.getArtifactPath(spillId);
		expect(kept).not.toBeNull();
		expect(await Bun.file(kept!).text()).toBe("cited bytes");
	} finally {
		hold?.release();
		await manager.close();
	}
});

/** An assistant reply that cost `cost`. */
function reply(cost: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		},
	};
}

/** Writes a transcript of `messages`, each the child of the one before. */
async function writeTranscript(file: string, cwd: string, messages: object[]): Promise<void> {
	const timestamp = new Date().toISOString();
	const lines = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: Bun.randomUUIDv7(), timestamp, cwd },
		...messages.map((message, i) => ({
			type: "message",
			id: `e${i}`,
			parentId: i === 0 ? null : `e${i - 1}`,
			timestamp,
			message,
		})),
	];
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

it("counts the subagents of a branch whose artifact copy has not landed once it has", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-hydrate-");
	const root = path.join(tempDir.path(), "sessions", "root.jsonl");
	await writeTranscript(root, tempDir.path(), [
		{ role: "user", content: "first", timestamp: 1 },
		reply(0),
		{ role: "user", content: "second", timestamp: 2 },
		reply(0),
	]);
	// The root's subagent `Worker`, which spent 0.25; nothing has registered it yet.
	await writeTranscript(path.join(tempDir.path(), "sessions", "root", "Worker.jsonl"), tempDir.path(), [
		{ role: "user", content: "work", timestamp: 1 },
		reply(0.25),
	]);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: await SessionManager.open(root),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
	let hold: { release(): void } | undefined;
	try {
		hold = holdCopyOutOf(fs.realpathSync(path.join(tempDir.path(), "sessions", "root")), () =>
			session.sessionManager.getArtifactsDir(),
		);
		await session.branch("e2");
		expect(session.sessionFile).not.toBe(root);

		// The scan of the branch's subagents waits for the copy that brings them, which ends the hold; one that does
		// not wait scans the branch's directory while it is still empty.
		await session.hydratePersistedSubagents();
		hold.release();
		await session.sessionManager.flush();

		expect(session.getSubagentTreeSpend().cost).toBeCloseTo(0.25, 10);
	} finally {
		hold?.release();
		await session.dispose();
		authStorage.close();
	}
});

it("moves a branch on request, after its artifact copy has landed, with the spills that copy brings", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-move-to-");
	const { manager, spillId, cut, source } = await sessionWithSpill(tempDir.path());
	let hold: { release(): void } | undefined;
	try {
		let branched: string | null = null;
		hold = holdCopyOutOf(source, () => branched);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();

		// The move waits for the branch's copy, which ends the hold; one that does not wait moves the branch's
		// directory while it is still empty, and the copy lands at the old path.
		await manager.moveTo(path.join(tempDir.path(), "elsewhere"), path.join(tempDir.path(), "moved"));
		hold.release();
		await manager.flush();

		expect(manager.getArtifactsDir()).not.toBe(branched);
		expect(await readLocal(sessionOptions(manager), spillUrl(spillId))).toBe("cited bytes");
	} finally {
		hold?.release();
		await manager.close();
	}
});

it("forks a branch whose artifact copy has not landed, through a symlink to its journal, with the spills it brings", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-fork-link-");
	const { manager, spillId, cut, source } = await sessionWithSpill(tempDir.path());
	let hold: { release(): void } | undefined;
	let forked: SessionManager | undefined;
	try {
		let branched: string | null = null;
		hold = holdCopyOutOf(source, () => branched);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();
		const link = path.join(tempDir.path(), "links", "branch.jsonl");
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(manager.getSessionFile()!, link);

		// The fork's copy reads the branch's directory under its real name: it waits for the branch's copy into it,
		// which ends the hold. One that looks the copy up under the link's name copies the directory while empty.
		forked = await SessionManager.forkFrom(link, tempDir.path(), path.join(tempDir.path(), "forks"), undefined, {
			suppressBreadcrumb: true,
		});
		hold.release();

		const kept = await forked.getArtifactPath(spillId);
		expect(kept).not.toBeNull();
		expect(await Bun.file(kept!).text()).toBe("cited bytes");
	} finally {
		hold?.release();
		await forked?.close();
		await manager.close();
	}
});

it("reads a local:// link from the session whose copy it waited for, though the caller moved on meanwhile", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-switch-");
	const { manager, spillId, cut, source } = await sessionWithSpill(tempDir.path());
	const other = path.join(tempDir.path(), "other");
	await Bun.write(path.join(other, "local", `${spillId}.log`), "another session's spill");
	let hold: { release(): void } | undefined;
	try {
		let branched: string | null = null;
		let current: string | null = null;
		// The caller switches to another session while the read waits for the branch's copy.
		hold = holdCopyOutOf(
			source,
			() => branched,
			() => {
				current = other;
			},
		);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();
		current = branched;

		const read = await readLocal({ getArtifactsDir: () => current, getSessionId: () => "caller" }, spillUrl(spillId));
		hold.release();

		expect(read).toBe("cited bytes");
	} finally {
		hold?.release();
		await manager.close();
	}
});

it("completes local:// paths with the spills a branch's pending copy brings", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-complete-");
	const { manager, spillId, cut, source } = await sessionWithSpill(tempDir.path());
	let hold: { release(): void } | undefined;
	try {
		let branched: string | null = null;
		hold = holdCopyOutOf(source, () => branched);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();

		const completions = await InternalUrlRouter.instance().complete("local", "", {
			localProtocolOptions: sessionOptions(manager),
		});
		hold.release();

		expect((completions ?? []).map(completion => completion.value)).toContain(`${spillId}.log`);
	} finally {
		hold?.release();
		await manager.close();
	}
});

it("opens a pasted image's chip on the original bytes a branch's pending copy brings", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-chip-");
	const { manager, cut, source } = await sessionWithSpill(tempDir.path());
	await Bun.write(path.join(manager.getArtifactsDir()!, "local", "pasted.png"), "original bytes");
	let hold: { release(): void } | undefined;
	try {
		let branched: string | null = null;
		hold = holdCopyOutOf(source, () => branched);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();
		const blobs: string[] = [];
		const putBlob = manager.putBlob.bind(manager);
		vi.spyOn(manager, "putBlob").mockImplementation((data, options) => {
			blobs.push(data.toString());
			return putBlob(data, options);
		});
		const image = tagImageAttachmentSource(
			{ type: "image", data: Buffer.from("resized payload").toBase64(), mimeType: "image/png" },
			"local://pasted.png",
			"image",
		);

		await materializeImageChipLinks([image], manager);
		hold.release();

		expect(blobs).toEqual(["original bytes"]);
	} finally {
		hold?.release();
		await manager.close();
	}
});

it("opens a pasted image's chip from the session whose copy it waited for, though the caller moved on meanwhile", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-chip-switch-");
	const { manager, cut, source } = await sessionWithSpill(tempDir.path());
	await Bun.write(path.join(manager.getArtifactsDir()!, "local", "pasted.png"), "original bytes");
	const other = path.join(tempDir.path(), "other");
	await Bun.write(path.join(other, "local", "pasted.png"), "another session's image");
	let hold: { release(): void } | undefined;
	try {
		let branched: string | null = null;
		let current: string | null = null;
		// The caller switches to another session while the chip waits for the branch's copy.
		hold = holdCopyOutOf(
			source,
			() => branched,
			() => {
				current = other;
			},
		);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();
		current = branched;
		const blobs: string[] = [];
		const putBlob = manager.putBlob.bind(manager);
		const caller = {
			putBlob: (data: Buffer, options?: Parameters<typeof putBlob>[1]) => {
				blobs.push(data.toString());
				return putBlob(data, options);
			},
			putBlobSync: manager.putBlobSync.bind(manager),
			getArtifactsDir: () => current,
			getSessionId: () => "caller",
		};
		const image = tagImageAttachmentSource(
			{ type: "image", data: Buffer.from("resized payload").toBase64(), mimeType: "image/png" },
			"local://pasted.png",
			"image",
		);

		await materializeImageChipLinks([image], caller);
		hold.release();

		expect(blobs).toEqual(["original bytes"]);
	} finally {
		hold?.release();
		await manager.close();
	}
});

it("names a large paste after the pastes a branch's pending copy brings, so it takes no inherited name", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-paste-");
	const { manager, spillId, cut, source } = await sessionWithSpill(tempDir.path());
	await Bun.write(path.join(manager.getArtifactsDir()!, "local", "paste-1.md"), "inherited paste");
	let hold: { release(): void } | undefined;
	try {
		let branched: string | null = null;
		hold = holdCopyOutOf(source, () => branched);
		manager.createBranchedSession(cut, { copyArtifacts: true });
		branched = manager.getArtifactsDir();
		const t = createInputContext({
			ctx: {
				settings: Settings.isolated({ "paste.largeMenuThreshold": 1 }),
				showHookSelector: vi.fn(async () => "Attach as local file"),
			},
		});
		Object.assign(t.fn.sessionManager, {
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
		});
		const insertText = vi.spyOn(t.editor, "insertText");

		await new InputController(t.ctx).presentLargePasteMenu("new paste", 1);
		hold.release();
		// The spill manager waits for the copy: once it answers, the copy has landed.
		await manager.getArtifactPath(spillId);

		expect(insertText).toHaveBeenCalledWith("local://paste-2.md ");
		expect(await readLocal(sessionOptions(manager), "local://paste-1.md")).toBe("inherited paste");
		expect(await readLocal(sessionOptions(manager), "local://paste-2.md")).toBe("new paste");
	} finally {
		hold?.release();
		await manager.close();
	}
});

it("links a large paste only into the session it was saved in, though the session changed while the copy landed", async () => {
	using tempDir = TempDir.createSync("@omp-copy-then-paste-switch-");
	const { manager, cut, source } = await sessionWithSpill(tempDir.path());
	await Bun.write(path.join(manager.getArtifactsDir()!, "local", "paste-1.md"), "inherited paste");
	// The session the composer moves to while the paste waits for the copy, holding a paste of its own.
	const other = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "other-sessions"));
	await Bun.write(path.join(other.getArtifactsDir()!, "local", "paste-2.md"), "another session's paste");
	other.appendMessage({ role: "user", content: "elsewhere", timestamp: Date.now() });
	await other.flush();
	const otherFile = other.getSessionFile()!;
	await other.close();
	const hold = Promise.withResolvers<void>();
	try {
		const cp = fs.promises.cp;
		vi.spyOn(fs.promises, "cp").mockImplementation(async (...args: Parameters<typeof cp>) => {
			if (String(args[0]) === source) await hold.promise;
			return cp.apply(fs.promises, args);
		});
		manager.createBranchedSession(cut, { copyArtifacts: true });
		const branched = manager.getArtifactsDir()!;
		// The paste's wait for the branch's copy ends once the composer's session has moved to the other journal.
		if (typeof ArtifactManager.copySettled === "function") {
			const copySettled = ArtifactManager.copySettled.bind(ArtifactManager);
			vi.spyOn(ArtifactManager, "copySettled").mockImplementation(dir => {
				if (!sameDir(dir, branched)) return copySettled(dir);
				const switching = manager.setSessionFile(otherFile);
				hold.resolve();
				return Promise.all([copySettled(dir), switching]).then(() => undefined);
			});
		}
		const t = createInputContext({
			ctx: {
				settings: Settings.isolated({ "paste.largeMenuThreshold": 1 }),
				showHookSelector: vi.fn(async () => "Attach as local file"),
			},
		});
		Object.assign(t.fn.sessionManager, {
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
		});
		const insertText = vi.spyOn(t.editor, "insertText");
		const insertTextAttachment = vi.spyOn(t.editor, "insertTextAttachment");

		await new InputController(t.ctx).presentLargePasteMenu("new paste", 1);
		hold.resolve();

		// Whatever the composer got opens the new paste in the session it now sends to.
		const link = insertText.mock.calls.map(([text]) => text).find(text => text.startsWith("local://"));
		if (link) expect(await readLocal(sessionOptions(manager), link.trim())).toBe("new paste");
		else expect(insertTextAttachment).toHaveBeenCalledWith("new paste");
	} finally {
		hold.resolve();
		await manager.close();
	}
});

it("starts a branch of a reopened session from the spend its subagents' transcripts record", async () => {
	using tempDir = TempDir.createSync("@omp-branch-cold-spend-");
	const root = path.join(tempDir.path(), "sessions", "root.jsonl");
	await writeTranscript(root, tempDir.path(), [
		{ role: "user", content: "first", timestamp: 1 },
		reply(0),
		{ role: "user", content: "second", timestamp: 2 },
		reply(0),
	]);
	await writeTranscript(path.join(tempDir.path(), "sessions", "root", "ColdWorker.jsonl"), tempDir.path(), [
		{ role: "user", content: "work", timestamp: 1 },
		reply(0.25),
	]);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: await SessionManager.open(root),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
	try {
		// Nothing has scanned the reopened session's subagents yet.
		expect(session.getSubagentTreeSpend().cost).toBe(0);

		await session.branch("e2");
		await session.sessionManager.flush();
		await session.hydratePersistedSubagents();

		expect(session.getSubagentTreeSpend().cost).toBeCloseTo(0.25, 10);
		// All of it was spent before the branch.
		expect(session.sessionManager.getForkBaseline()?.subagents ?? 0).toBeCloseTo(0.25, 10);
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
