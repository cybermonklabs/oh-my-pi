import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionIdError } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionPaths from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useSessionHarness } from "./helpers/agent-session-9";
import { assistant, useTempAgentDir } from "./helpers/session-dirs-3";

const OLD_ID = "019ea530-5e55-7000-8000-00000000f001";
const NEW_ID = "019ea530-5e55-7000-8000-00000000f002";

/** Refuse the real claim after preflight succeeds, without changing read-only availability probes. */
class ContendedStorage extends FileSessionStorage {
	refusedId: string | undefined;
	readonly attempts: string[] = [];
	readonly released: string[] = [];

	override claimSession(
		sessionId: string,
		sessionFile: string,
		options?: { draftCwd?: string; draftDirectories?: readonly string[] },
	): (() => void) | null {
		this.attempts.push(sessionId);
		if (sessionId === this.refusedId) return null;
		const release = super.claimSession(sessionId, sessionFile, options);
		if (!release) return null;
		return () => {
			this.released.push(sessionId);
			release();
		};
	}
}

describe("explicit new-session claim transactions", () => {
	useTempAgentDir("omp-new-session-claim-");
	const h = useSessionHarness();

	it("keeps a live RPC conversation, lease and subscriptions when the claim fails after preflight", async () => {
		const cwd = h.dir.join("project");
		fs.mkdirSync(cwd);
		const storage = new ContendedStorage();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage, { sessionId: OLD_ID });
		let beforeSwitch = 0;
		const extensions = await h.extensions(pi => {
			pi.on("session_before_switch", () => {
				// This hook is reached only after the actual availability check accepted the new id.
				beforeSwitch++;
				storage.refusedId = NEW_ID;
			});
		}, manager);
		const requests: string[] = [];
		const { session, agent } = h.create({
			sessionManager: manager,
			extensionRunner: extensions,
			mock: {
				handler: async context => {
					requests.push(JSON.stringify(context.messages));
					return { content: [requests.length === 1 ? "old answer" : "answer after refusal"], stopReason: "stop" };
				},
			},
		});
		await session.prompt("keep this conversation");
		await agent.waitForIdle();
		await session.settleInFlightMessagePersistence();
		await manager.flush();
		const oldFile = manager.getSessionFile();
		if (!oldFile) throw new Error("Expected the old conversation's persisted file");
		const artifactId = await manager.saveArtifact("keep this artifact");
		if (!artifactId) throw new Error("Expected the old conversation's artifact");
		const artifactPath = await manager.getArtifactPath(artifactId);
		if (!artifactPath) throw new Error("Expected the old artifact path");
		const oldBytes = await Bun.file(oldFile).text();
		const oldEntries = [...manager.getEntries()];
		const oldMessages = [...session.messages];
		const oldFiles = fs.readdirSync(cwd, { recursive: true }).sort();
		const events: string[] = [];
		const unsubscribe = session.subscribe(event => events.push(event.type));
		const breadcrumb = vi.spyOn(sessionPaths, "writeTerminalBreadcrumb");
		try {
			await expect(
				handleRpcSessionChange(session, { type: "new_session", sessionId: NEW_ID }),
			).rejects.toMatchObject({
				name: "SessionIdError",
				message: `Session id ${NEW_ID} is already in use.`,
			});
			expect(beforeSwitch).toBe(1);
			expect(storage.attempts.filter(id => id === NEW_ID)).toHaveLength(1);
			expect(storage.released).not.toContain(OLD_ID);
			expect(isSessionLeaseHeld(OLD_ID)).toBe(true);
			expect(isSessionLeaseHeld(NEW_ID)).toBe(false);
			expect(session.sessionId).toBe(OLD_ID);
			expect(session.sessionFile).toBe(oldFile);
			expect(session.messages).toEqual(oldMessages);
			expect(manager.getEntries()).toEqual(oldEntries);
			expect(await Bun.file(oldFile).text()).toBe(oldBytes);
			expect(await manager.getArtifactPath(artifactId)).toBe(artifactPath);
			expect(await Bun.file(artifactPath).text()).toBe("keep this artifact");
			expect(fs.readdirSync(cwd, { recursive: true }).sort()).toEqual(oldFiles);
			expect(breadcrumb).not.toHaveBeenCalled();
			expect(requests).toHaveLength(1);
			expect(session.isSessionTransitioning).toBe(false);

			await session.prompt("continue after the refused change");
			await agent.waitForIdle();
			await session.settleInFlightMessagePersistence();
			await manager.flush();
			expect(requests).toHaveLength(2);
			expect(requests[1]).toContain("keep this conversation");
			expect(requests[1]).toContain("old answer");
			expect(requests[1]).toContain("continue after the refused change");
			expect(events).toContain("message_end");
			expect(events).toContain("agent_end");
			expect(session.sessionId).toBe(OLD_ID);
			expect(session.sessionFile).toBe(oldFile);
			expect(await Bun.file(oldFile).text()).toContain("answer after refusal");
			expect(storage.released).not.toContain(OLD_ID);
		} finally {
			breadcrumb.mockRestore();
			unsubscribe();
		}
	});

	it("leaves the durable manager and its ownership untouched when a direct newSession claim loses the race", async () => {
		const storage = new ContendedStorage();
		const cwd = h.dir.path();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage, { sessionId: OLD_ID });
		h.defer(() => manager.close());
		manager.appendMessage({ role: "user", content: "previous prompt", timestamp: 1 });
		manager.appendMessage(assistant([{ type: "text", text: "previous reply" }]));
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const bytes = await Bun.file(file).text();
		const entries = [...manager.getEntries()];
		await manager.assertSessionIdAvailable(NEW_ID);
		storage.refusedId = NEW_ID;
		const breadcrumb = vi.spyOn(sessionPaths, "writeTerminalBreadcrumb");
		try {
			await expect(manager.newSession({ sessionId: NEW_ID })).rejects.toBeInstanceOf(SessionIdError);
			expect(manager.getSessionId()).toBe(OLD_ID);
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.getEntries()).toEqual(entries);
			expect(await Bun.file(file).text()).toBe(bytes);
			expect(storage.released).not.toContain(OLD_ID);
			expect(isSessionLeaseHeld(OLD_ID)).toBe(true);
			expect(breadcrumb).not.toHaveBeenCalled();
			manager.appendMessage({ role: "user", content: "still writable", timestamp: 2 });
			await manager.flush();
			expect(manager.getSessionId()).toBe(OLD_ID);
			expect(manager.getSessionFile()).toBe(file);
			expect(await Bun.file(file).text()).toContain("still writable");
		} finally {
			breadcrumb.mockRestore();
		}
	});

	it("releases an abandoned reservation and transfers a committed one without re-claiming the new id", async () => {
		const storage = new ContendedStorage();
		const cwd = h.dir.path();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage, { sessionId: OLD_ID });
		h.defer(() => manager.close());
		{
			using abandoned = manager.reserveNewSessionId({ sessionId: NEW_ID });
			if (!abandoned) throw new Error("Expected a persistent new-id reservation");
			expect(manager.getSessionFile()).not.toBe(abandoned.sessionFile);
			expect(isSessionLeaseHeld(NEW_ID)).toBe(true);
			expect(isSessionLeaseHeld(OLD_ID)).toBe(true);
			expect(manager.getSessionId()).toBe(OLD_ID);
		}
		expect(isSessionLeaseHeld(NEW_ID)).toBe(false);
		using reservation = manager.reserveNewSessionId({ sessionId: NEW_ID });
		if (!reservation) throw new Error("Expected a persistent new-id reservation");
		// A consumed reservation must not attempt acquisition again after the caller's teardown.
		storage.refusedId = NEW_ID;
		await manager.newSession({ sessionId: NEW_ID }, reservation);
		expect(manager.getSessionId()).toBe(NEW_ID);
		expect(manager.getSessionFile()).toBe(reservation.sessionFile);
		expect(manager.getHeader()?.timestamp).toBe(reservation.timestamp);
		expect(storage.attempts.filter(id => id === NEW_ID)).toHaveLength(2);
		expect(isSessionLeaseHeld(OLD_ID)).toBe(false);
		expect(isSessionLeaseHeld(NEW_ID)).toBe(true);
		await manager.close();
		expect(isSessionLeaseHeld(NEW_ID)).toBe(false);
	});

	it("opens no session, and so takes no claim, once a dispose has overtaken it", async () => {
		const cwd = h.dir.join("overtaken");
		fs.mkdirSync(cwd);
		const storage = new ContendedStorage();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
		const { session } = h.create({ sessionManager: manager, mock: { handler: { content: ["answer"] } } });
		await session.prompt("first");
		await session.waitForIdle();
		await manager.flush();
		const id = manager.getSessionId();
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const flush = manager.flush.bind(manager);
		vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
			reached.resolve();
			await released.promise;
			return flush();
		});
		const opened = session.newSession().then(
			() => "opened",
			(error: Error) => error.message,
		);
		await reached.promise;
		await session.dispose();
		released.resolve();

		const outcome = await opened;
		expect(new Set(storage.attempts)).toEqual(new Set([id]));
		expect({ outcome, id: manager.getSessionId(), held: isSessionLeaseHeld(id) }).toEqual({
			outcome: "Agent session is closed.",
			id,
			held: false,
		});
	});
});
