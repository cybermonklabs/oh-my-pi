import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getTerminalId } from "@oh-my-pi/pi-tui";
import { getTerminalSessionsDir } from "@oh-my-pi/pi-utils";

import { heldIds, installFullDisk, storedIds } from "../helpers/refusing-session-stores";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { makeAssistantMessage } from "./helpers";

const JSONL_SUFFIX = ".jsonl";

/** Synchronously seed the per-terminal breadcrumb (write is otherwise fire-and-forget). */
function writeBreadcrumb(cwd: string, sessionFile: string): void {
	const terminalId = getTerminalId();
	if (!terminalId) throw new Error("Expected a terminal id for breadcrumb test");
	const dir = getTerminalSessionsDir();
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, terminalId), `${cwd}\n${sessionFile}\n`);
}

/** Materialize a subagent session file under the parent's artifacts dir (`<parent>/<id>.jsonl`). */
async function writeSubagentSession(parentFile: string, agentId: string, userText: string): Promise<string> {
	const artifactsDir = parentFile.slice(0, -JSONL_SUFFIX.length);
	fs.mkdirSync(artifactsDir, { recursive: true });
	const subFile = path.join(artifactsDir, `${agentId}.jsonl`);
	// Subagents open in the parent's TTY; suppression is what keeps them off the breadcrumb.
	const sub = await SessionManager.open(subFile, undefined, undefined, {
		initialCwd: path.dirname(parentFile),
		suppressBreadcrumb: true,
		parentSession: parentFile,
	});
	sub.appendMessage({ role: "user", content: userText, timestamp: 2 });
	sub.appendMessage(makeAssistantMessage());
	await sub.flush();
	await sub.close();
	return subFile;
}

describe("SessionManager subagent breadcrumb isolation", () => {
	let testAgentDir: string;
	let cwd: string;
	let cleanup: AsyncDisposableStack;

	beforeEach(async () => {
		cleanup = new AsyncDisposableStack();
		for (const key of ["TMUX_PANE", "ZELLIJ_PANE_ID", "OMP_SESSION_EXCLUSIVE"]) {
			const value = process.env[key];
			cleanup.defer(() => restoreEnvValue(key, value));
		}
		// Deterministic, non-TTY terminal id, even inside a Zellij pane.
		process.env.TMUX_PANE = "%subagent-breadcrumb-test";
		delete process.env.ZELLIJ_PANE_ID;
		delete process.env.OMP_SESSION_EXCLUSIVE;
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-subagent-crumb-"));
		cleanup.defer(() => fsp.rm(testAgentDir, { recursive: true, force: true }));
		useAgentDir(cleanup, testAgentDir);
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		setDefaultSessionStorage(new FileSessionStorage());
		cleanup.defer(() => vi.restoreAllMocks());
		cwd = path.join(testAgentDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
	});

	afterEach(async () => {
		await cleanup.disposeAsync();
	});

	async function createParentSession(): Promise<string> {
		const main = SessionManager.create(cwd);
		main.appendMessage({ role: "user", content: "main work", timestamp: 1 });
		main.appendMessage(makeAssistantMessage());
		await main.flush();
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected persisted parent session file");
		await main.close();
		return mainFile;
	}

	it("keeps --continue on the parent when a subagent opens in the same terminal", async () => {
		const mainFile = await createParentSession();
		writeBreadcrumb(cwd, mainFile);

		// A subagent opening its own session must not clobber the terminal breadcrumb.
		await writeSubagentSession(mainFile, "Worker", "subagent work");

		const crumb = await readTerminalBreadcrumbEntry();
		expect(crumb?.sessionFile).toBe(mainFile);

		const resumed = await SessionManager.continueRecent(cwd);
		try {
			expect(resumed.getSessionFile()).toBe(path.resolve(mainFile));
			const dump = JSON.stringify(resumed.getEntries());
			expect(dump).toContain("main work");
			expect(dump).not.toContain("subagent work");
		} finally {
			await resumed.close();
		}
	});

	it("records the parent file only when opening a fresh subagent session", async () => {
		const mainFile = await createParentSession();
		const subFile = await writeSubagentSession(mainFile, "HeaderWorker", "subagent work");

		const freshHeader = JSON.parse((await Bun.file(subFile).text()).split("\n")[1] ?? "null") as {
			parentSession?: string;
		};
		expect(freshHeader.parentSession).toBe(mainFile);

		const resumed = await SessionManager.open(subFile, undefined, undefined, {
			parentSession: `${mainFile}.replacement`,
		});
		try {
			expect(resumed.getHeader()?.parentSession).toBe(mainFile);
		} finally {
			await resumed.close();
		}
	});

	it("omits parentSession when a fresh child has no persisted parent", async () => {
		const childFile = path.join(testAgentDir, "memory-parent-child.jsonl");
		const child = await SessionManager.open(childFile, undefined, undefined, {
			initialCwd: cwd,
			parentSession: undefined,
		});
		try {
			expect(child.getHeader()?.parentSession).toBeUndefined();
		} finally {
			await child.close();
		}
	});

	it("recovers a stale breadcrumb that points inside a subagent artifacts dir", async () => {
		const mainFile = await createParentSession();
		const subFile = await writeSubagentSession(mainFile, "Worker", "subagent work");

		// Simulate a pre-fix poisoned breadcrumb pointing at the subagent transcript.
		writeBreadcrumb(cwd, subFile);

		const resumed = await SessionManager.continueRecent(cwd);
		try {
			// Redirected up to the interactive root rather than resuming the subagent.
			expect(resumed.getSessionFile()).toBe(path.resolve(mainFile));
			const dump = JSON.stringify(resumed.getEntries());
			expect(dump).toContain("main work");
			expect(dump).not.toContain("subagent work");
		} finally {
			await resumed.close();
		}
	});

	it("falls back to the older conversation after a held first save is sent and then deleted", async () => {
		const olderFile = await createParentSession();
		const sessionDir = path.dirname(olderFile);
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		const manager = SessionManager.create(cwd, sessionDir, storage);
		cleanup.defer(() => manager.releaseRetainedEntries());
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the unpublished session file");
		expect(await readTerminalBreadcrumbEntry()).toMatchObject({
			cwd,
			sessionFile,
			exists: false,
			fresh: true,
		});
		const disk = installFullDisk(file => file === sessionFile);
		manager.appendMessage({ role: "user", content: "the held conversation", timestamp: 3 });
		manager.appendMessage(makeAssistantMessage());
		const ids = heldIds(manager);
		manager.seal();
		await expect(manager.close()).rejects.toThrow("ENOSPC");
		expect(disk.refused).toBeGreaterThan(0);
		expect(disk.attempts).toContain(sessionFile);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(manager.holdsTranscript()).toBe(true);
		expect(heldIds(manager)).toEqual(ids);

		disk.full = false;
		// This writer drains the same store without replacing the breadcrumb or entering its continuation bucket.
		const trigger = SessionManager.create(cwd, path.join(testAgentDir, "trigger-sessions"), storage, {
			suppressBreadcrumb: true,
		});
		try {
			trigger.appendMessage(makeAssistantMessage());
		} finally {
			await trigger.close();
		}
		expect(storedIds(await Bun.file(sessionFile).text())).toEqual(ids);
		expect(manager.holdsTranscript()).toBe(false);
		expect(manager.getEntries()).toEqual([]);
		expect(await readTerminalBreadcrumbEntry()).toMatchObject({
			cwd,
			sessionFile,
			exists: true,
			fresh: false,
		});

		await fsp.unlink(sessionFile);
		const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
		try {
			expect(resumed.getSessionFile()).toBe(olderFile);
			const dump = JSON.stringify(resumed.getEntries());
			expect(dump).toContain("main work");
			expect(dump).not.toContain("the held conversation");
		} finally {
			await resumed.close();
		}
	});

	it("keeps --continue on a newer conversation when a held first save is sent later", async () => {
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		const sessionDir = path.join(testAgentDir, "sessions");
		const manager = SessionManager.create(cwd, sessionDir, storage);
		cleanup.defer(() => manager.releaseRetainedEntries());
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the unpublished session file");
		const disk = installFullDisk(file => file === sessionFile);
		manager.appendMessage({ role: "user", content: "the held conversation", timestamp: 3 });
		manager.appendMessage(makeAssistantMessage());
		const ids = heldIds(manager);
		manager.seal();
		await expect(manager.close()).rejects.toThrow("ENOSPC");
		expect(disk.refused).toBeGreaterThan(0);
		expect(disk.attempts).toContain(sessionFile);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(manager.holdsTranscript()).toBe(true);
		expect(heldIds(manager)).toEqual(ids);

		const refusedBeforeNewer = disk.refused;
		const newer = SessionManager.create(cwd, sessionDir, storage);
		const newerFile = newer.getSessionFile();
		if (!newerFile) throw new Error("Expected the newer session file");
		try {
			newer.appendMessage({ role: "user", content: "the newer conversation", timestamp: 4 });
			newer.appendMessage(makeAssistantMessage());
		} finally {
			await newer.close();
		}
		expect(disk.refused).toBeGreaterThan(refusedBeforeNewer);
		expect(manager.holdsTranscript()).toBe(true);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(await readTerminalBreadcrumbEntry()).toMatchObject({
			cwd,
			sessionFile: newerFile,
			exists: true,
			fresh: false,
		});

		disk.full = false;
		const trigger = SessionManager.create(cwd, path.join(testAgentDir, "trigger-sessions"), storage, {
			suppressBreadcrumb: true,
		});
		try {
			trigger.appendMessage(makeAssistantMessage());
		} finally {
			await trigger.close();
		}
		expect(storedIds(await Bun.file(sessionFile).text())).toEqual(ids);
		expect(manager.holdsTranscript()).toBe(false);
		expect(manager.getEntries()).toEqual([]);
		expect(await readTerminalBreadcrumbEntry()).toMatchObject({
			cwd,
			sessionFile: newerFile,
			exists: true,
			fresh: false,
		});

		const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
		try {
			expect(resumed.getSessionFile()).toBe(newerFile);
			const dump = JSON.stringify(resumed.getEntries());
			expect(dump).toContain("the newer conversation");
			expect(dump).not.toContain("the held conversation");
		} finally {
			await resumed.close();
		}
	});

	it("keeps --continue empty when a held first save is sent after a newer lazy session starts", async () => {
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		const sessionDir = path.join(testAgentDir, "sessions");
		const manager = SessionManager.create(cwd, sessionDir, storage);
		cleanup.defer(() => manager.releaseRetainedEntries());
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the unpublished session file");
		const disk = installFullDisk(file => file === sessionFile);
		manager.appendMessage({ role: "user", content: "the held conversation", timestamp: 3 });
		manager.appendMessage(makeAssistantMessage());
		const ids = heldIds(manager);
		manager.seal();
		await expect(manager.close()).rejects.toThrow("ENOSPC");
		expect(disk.refused).toBeGreaterThan(0);
		expect(disk.attempts).toContain(sessionFile);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
		expect(manager.holdsTranscript()).toBe(true);
		expect(heldIds(manager)).toEqual(ids);

		const newer = SessionManager.create(cwd, sessionDir, storage);
		const newerFile = newer.getSessionFile();
		if (!newerFile) throw new Error("Expected the newer lazy session file");
		try {
			expect(await readTerminalBreadcrumbEntry()).toMatchObject({
				cwd,
				sessionFile: newerFile,
				exists: false,
				fresh: true,
			});
			disk.full = false;
			const trigger = SessionManager.create(cwd, path.join(testAgentDir, "trigger-sessions"), storage, {
				suppressBreadcrumb: true,
			});
			try {
				trigger.appendMessage(makeAssistantMessage());
			} finally {
				await trigger.close();
			}
			expect(storedIds(await Bun.file(sessionFile).text())).toEqual(ids);
			expect(manager.holdsTranscript()).toBe(false);
			expect(manager.getEntries()).toEqual([]);
			expect(await readTerminalBreadcrumbEntry()).toMatchObject({
				cwd,
				sessionFile: newerFile,
				exists: false,
				fresh: true,
			});

			const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
			try {
				expect(resumed.getSessionFile()).not.toBe(sessionFile);
				expect(resumed.getEntries()).toEqual([]);
			} finally {
				await resumed.close();
			}
		} finally {
			await newer.close();
		}
	});

	it("does not --continue an older conversation after an unpublished sibling's writes fail", async () => {
		const olderFile = await createParentSession();
		const sessionDir = path.dirname(olderFile);
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		const manager = SessionManager.create(cwd, sessionDir, storage);
		const initialFile = manager.getSessionFile();
		if (!initialFile) throw new Error("Expected the initial unpublished session file");
		const loss: { notify?: () => void } = {};
		const claim = storage.claimSession.bind(storage);
		vi.spyOn(storage, "claimSession").mockImplementation((id, file, options) => {
			const release = claim(id, file, options);
			if (file === initialFile) loss.notify = options?.onLost;
			return release;
		});

		try {
			manager.claimForWriting();
			manager.appendMessage({ role: "user", content: "the unpublished conversation", timestamp: 3 });
			const disk = installFullDisk(file => file.startsWith(sessionDir + path.sep));
			disk.dirs = false;
			if (!loss.notify) throw new Error("Expected the writer claim's loss callback");
			// The storage's loss notification moves the still-lazy session, before its first publish.
			loss.notify();
			const siblingFile = manager.getSessionFile();
			if (!siblingFile) throw new Error("Expected the ownership recovery sibling");
			expect(siblingFile).not.toBe(initialFile);
			manager.appendMessage(makeAssistantMessage());
			manager.seal();
			await expect(manager.close()).rejects.toThrow("ENOSPC");
			expect(disk.attempts).toContain(siblingFile);
			expect(fs.existsSync(siblingFile)).toBe(false);

			expect(await readTerminalBreadcrumbEntry()).toMatchObject({
				sessionFile: siblingFile,
				exists: false,
				fresh: true,
			});
			const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
			try {
				expect(resumed.getSessionFile()).not.toBe(olderFile);
				expect(resumed.getEntries()).toEqual([]);
			} finally {
				await resumed.close();
			}
		} finally {
			manager.seal();
			await manager.close().catch(() => undefined);
			manager.releaseRetainedEntries();
		}
	});
});
