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
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { getTerminalSessionsDir } from "@oh-my-pi/pi-utils";

import { heldIds, installFullDisk, storedIds } from "../helpers/refusing-session-stores";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { makeAssistantMessage } from "./helpers";

/** Synchronously seed the per-terminal breadcrumb (write is otherwise fire-and-forget). */
function writeBreadcrumb(cwd: string, sessionFile: string): void {
	const terminalId = getTerminalId();
	if (!terminalId) throw new Error("Expected a terminal id for breadcrumb test");
	fs.mkdirSync(getTerminalSessionsDir(), { recursive: true });
	fs.writeFileSync(path.join(getTerminalSessionsDir(), terminalId), `${cwd}\n${sessionFile}\n`);
}

async function writeSession(session: SessionManager, content: string): Promise<void> {
	session.appendMessage({ role: "user", content, timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	await session.close();
}

describe("SessionManager subagent breadcrumb isolation", () => {
	let testAgentDir: string;
	let cwd: string;
	let mainFile: string;
	let subFile: string;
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
		cleanup.defer(() => void vi.restoreAllMocks());
		cwd = path.join(testAgentDir, "project");
		fs.mkdirSync(cwd, { recursive: true });

		const main = SessionManager.create(cwd);
		mainFile = main.getSessionFile()!;
		await writeSession(main, "main work");
		writeBreadcrumb(cwd, mainFile);
		// Subagent sessions live in `<parent>/<id>.jsonl`, open in the parent's TTY, and rely on suppression.
		const artifactsDir = mainFile.slice(0, -".jsonl".length);
		fs.mkdirSync(artifactsDir, { recursive: true });
		subFile = path.join(artifactsDir, "Worker.jsonl");
		const sub = await SessionManager.open(subFile, undefined, undefined, {
			initialCwd: path.dirname(mainFile),
			suppressBreadcrumb: true,
			parentSession: mainFile,
		});
		await writeSession(sub, "subagent work");
	});

	afterEach(async () => {
		await cleanup.disposeAsync();
	});

	it("keeps --continue on the parent, recovering a stale breadcrumb inside a subagent artifacts dir", async () => {
		expect((await readTerminalBreadcrumbEntry())?.sessionFile).toBe(mainFile);
		for (const crumb of [mainFile, subFile]) {
			writeBreadcrumb(cwd, crumb);
			const resumed = await SessionManager.continueRecent(cwd);
			const dump = JSON.stringify(resumed.getEntries());
			await resumed.close();
			expect(resumed.getSessionFile()).toBe(path.resolve(mainFile));
			expect(dump).toContain("main work");
			expect(dump).not.toContain("subagent work");
		}
	});

	it("records the parent only when opening a fresh child, omitting it when there is none", async () => {
		expect(JSON.parse((await Bun.file(subFile).text()).split("\n")[1]).parentSession).toBe(mainFile);
		const resumed = await SessionManager.open(subFile, undefined, undefined, { parentSession: `${mainFile}.x` });
		const orphanFile = path.join(testAgentDir, "orphan.jsonl");
		const orphan = await SessionManager.open(orphanFile, undefined, undefined, { initialCwd: cwd });
		await Promise.all([resumed.close(), orphan.close()]);
		expect(resumed.getHeader()?.parentSession).toBe(mainFile);
		expect(orphan.getHeader()?.parentSession).toBeUndefined();
	});

	it("falls back to the older conversation after a held first save is sent and then deleted", async () => {
		// The parent session beforeEach wrote holds "main work": the older conversation.
		const olderFile = mainFile;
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
		const olderFile = mainFile;
		const sessionDir = path.dirname(olderFile);
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		// The claim of a new session's file is taken when it is created, so the spy sees it from before.
		const lost = new Map<string, () => void>();
		const claim = storage.claimSession.bind(storage);
		vi.spyOn(storage, "claimSession").mockImplementation((id, file, options) => {
			const release = claim(id, file, options);
			if (options?.onLost) lost.set(file, options.onLost);
			return release;
		});
		const manager = SessionManager.create(cwd, sessionDir, storage);
		const initialFile = manager.getSessionFile();
		if (!initialFile) throw new Error("Expected the initial unpublished session file");
		const loss: { notify?: () => void } = {};

		try {
			manager.claimForWriting();
			manager.appendMessage({ role: "user", content: "the unpublished conversation", timestamp: 3 });
			const disk = installFullDisk(file => file.startsWith(sessionDir + path.sep));
			disk.dirs = false;
			loss.notify = lost.get(initialFile);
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
