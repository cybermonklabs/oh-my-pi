/**
 * Session switches can be requested while an earlier one is pending (e.g. while its owner is asked whether to
 * change directory); a refused switch restores the session it started from. Overlapping switches must leave a
 * state one of them chose, and a message must reach only the live session's transcript, once, without hanging.
 * A transition that fails must leave the session it started from live and saved.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { createTestSession, disposeTestSessions, harnessDir, onDispose } from "./helpers/t-agent-session-7";

const BODY = "which files do you own?";
/** A 1x1 PNG, so a message carries an image whose normalization a test can hold. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const NOTED = { handler: { content: ["noted"] } };

afterEach(async () => {
	await disposeTestSessions();
	AsyncJobManager.resetForTests();
});

function createSession(): AgentSession {
	return createTestSession({ mock: NOTED, sessionManager: "persisted", agent: { convertToLlm } }).session;
}

function mentions(session: Pick<AgentSession, "messages">, text: string): number {
	return session.messages.filter(message => JSON.stringify(message).includes(text)).length;
}

function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return Promise.race([promise.catch(() => {}).then(() => true), Bun.sleep(ms).then(() => false)]);
}

/** Writes a one-message session file, in the harness directory or (`elsewhere`) in a directory of its own. */
async function createSessionFile(name: string, elsewhere = false): Promise<string> {
	const cwd = elsewhere ? harnessDir().join(`${name}-cwd`) : harnessDir().path();
	await fs.mkdir(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, harnessDir().join(`${name}-sessions`));
	manager.appendMessage({ role: "user", content: `${name} session`, timestamp: Date.now() });
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	await manager.close();
	return file;
}

type RefusedSwitch = { refuse(): void; done: Promise<boolean> };

/** Starts a switch to a session in another directory and holds it until its owner refuses the move. */
async function startRefusedSwitch(target: AgentSession, name: string): Promise<RefusedSwitch> {
	const file = await createSessionFile(name, true);
	const asked = Promise.withResolvers<void>();
	const refused = Promise.withResolvers<void>();
	const done = target.switchSession(file, {
		onCwdChange: async () => {
			asked.resolve();
			await refused.promise;
			return false;
		},
	});
	onDispose(() => refused.resolve());
	// A switch queued behind another one has not asked yet; it asks once it runs.
	await Promise.race([asked.promise, Bun.sleep(200)]);
	return { refuse: () => refused.resolve(), done };
}

/** Runs `start` during the first session-switch reconciliation only; resolves with its result. */
function onFirstReconcile<T>(target: AgentSession, start: () => Promise<T>): Promise<T> {
	const started = Promise.withResolvers<T>();
	target.setSessionSwitchReconciler(async () => {
		target.setSessionSwitchReconciler(null);
		started.resolve(await start());
	});
	return started.promise;
}

describe("overlapping session switches", () => {
	it.each(["01", "10", "012", "021", "102", "120", "201", "210"])(
		"leaves the original session live holding an aside sent before overlapping refused switches, once (refusals %s)",
		async refusals => {
			const order = [...refusals].map(Number);
			const target = createSession();
			const originalSessionId = target.sessionManager.getSessionId();
			// The aside's image normalization is held, so it is still being admitted while the switches start.
			const normalizing = Promise.withResolvers<void>();
			const normalized = Promise.withResolvers<void>();
			onDispose(() => normalized.resolve());
			spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
				normalizing.resolve();
				await normalized.promise;
				return images;
			});
			const image = { type: "image" as const, data: PIXEL_PNG, mimeType: "image/png" };
			const content = [{ type: "text" as const, text: BODY }, image];
			const message = { customType: "test-plugin", content, display: false };
			const delivery = target.sendCustomMessage(message, { deliverAs: "aside" });
			await normalizing.promise;
			const switches: RefusedSwitch[] = [];
			for (const index of order.keys()) switches.push(await startRefusedSwitch(target, `switch-${index}`));
			// The owner refuses in this order; a switch queued behind another asks only once that one ends.
			for (const index of order) switches[index]!.refuse();
			expect(await Promise.all(switches.map(pending => pending.done))).toEqual(order.map(() => false));
			normalized.resolve();
			// The aside's admission must finish; it ran into a spin on the session generation instead.
			expect(await settlesWithin(delivery, 5_000)).toBe(true);
			await target.waitForIdle();
			// An idle aside joins the next turn: run one so the transcript shows where it went.
			await target.prompt("go on");
			await target.waitForIdle();
			expect(target.sessionManager.getSessionId()).toBe(originalSessionId);
			expect(mentions(target, BODY)).toBe(1);
		},
		30_000,
	);

	it.each<[string, (target: AgentSession) => Promise<RefusedSwitch>]>([
		["a switch pending when it was requested", target => startRefusedSwitch(target, "other")],
		[
			"an unawaited nested switch an accepted transition left pending",
			async target => {
				const nested = onFirstReconcile(target, () => startRefusedSwitch(target, "nested"));
				expect(await target.switchSession(await createSessionFile("outer"))).toBe(true);
				return nested;
			},
		],
		[
			"a grandchild switch a nested transition left pending",
			async target => {
				const grandchild = Promise.withResolvers<RefusedSwitch>();
				let reconciled = 0;
				target.setSessionSwitchReconciler(async () => {
					reconciled++;
					// The outer switch awaits a nested middle switch; that one starts a grandchild and does not await it.
					if (reconciled === 1) await target.switchSession(await createSessionFile("middle"));
					else if (reconciled === 2) grandchild.resolve(await startRefusedSwitch(target, "grandchild"));
				});
				expect(await target.switchSession(await createSessionFile("outer"))).toBe(true);
				return grandchild.promise;
			},
		],
	])(
		"keeps a new session (and waits for transitions) queued behind %s, and live once that switch is refused",
		async (_, startPending) => {
			const target = createSession();
			const pending = await startPending(target);
			const previousFile = target.sessionManager.getSessionFile();
			const starting = target.newSession();
			// The transition is in progress from the request on, and a wait spans the ones queued behind it.
			expect(target.isSessionTransitioning).toBe(true);
			const waiting = target.waitForSessionTransition();
			expect(await settlesWithin(starting, 500)).toBe(false);
			pending.refuse();
			expect(await pending.done).toBe(false);
			await waiting;
			expect(target.isSessionTransitioning).toBe(false);
			expect(await starting).toBe(true);
			const newSessionFile = target.sessionManager.getSessionFile();

			// The new session was asked for after the switch: the switch's refusal must not undo it.
			expect(newSessionFile).not.toBe(previousFile);
			await target.prompt("after the refusal");
			await target.waitForIdle();
			expect(target.sessionManager.getSessionFile()).toBe(newSessionFile);
			expect(mentions(target, "after the refusal")).toBe(1);
		},
		30_000,
	);

	it("drops an aside sent before a transition whose unawaited nested switch is refused after it commits", async () => {
		const target = createSession();
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		onDispose(() => normalized.resolve());
		spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
			normalizing.resolve();
			await normalized.promise;
			return images;
		});
		const delivery = target.sendCustomMessage(
			{
				customType: "test-plugin",
				content: [
					{ type: "text", text: BODY },
					{ type: "image", data: PIXEL_PNG, mimeType: "image/png" },
				],
				display: false,
			},
			{ deliverAs: "aside" },
		);
		await normalizing.promise;
		const nested = onFirstReconcile(target, () => startRefusedSwitch(target, "nested"));
		const file = await createSessionFile("outer");
		expect(await target.switchSession(file)).toBe(true);
		const pending = await nested;
		pending.refuse();
		expect(await pending.done).toBe(false);
		normalized.resolve();
		expect(await delivery).toBe(false);
		await target.waitForIdle();
		await target.prompt("go on");
		await target.waitForIdle();
		expect(target.sessionManager.getSessionFile()).toBe(file);
		expect(mentions(target, BODY)).toBe(0);
	}, 30_000);

	it("runs a transition that calls back into its session through another session's transition", async () => {
		const outer = createSession();
		const other = createSession();
		const breakCycle = Promise.withResolvers<void>();
		onDispose(() => breakCycle.resolve());
		void onFirstReconcile(outer, () => other.newSession());
		// The other session's transition resets the outer session's context, from inside both transitions.
		const reset = onFirstReconcile(other, () =>
			Promise.race([outer.resetSessionContext().then(() => "reset"), breakCycle.promise]),
		);
		const file = await createSessionFile("ancestor", true);
		expect(await settlesWithin(outer.switchSession(file, { onCwdChange: async () => true }), 10_000)).toBe(true);
		expect(await reset).toBe("reset");
	}, 30_000);

	it("leaves the accepted switch's session live when two nested switches it started are refused in turn", async () => {
		const target = createSession();
		const nested = onFirstReconcile(target, async () => [
			await startRefusedSwitch(target, "sibling-b"),
			await startRefusedSwitch(target, "sibling-c"),
		]);
		const file = await createSessionFile("accepted");
		const outer = target.switchSession(file);
		for (const pending of await nested) {
			pending.refuse();
			expect(await pending.done).toBe(false);
		}
		expect(await outer).toBe(true);
		await target.waitForSessionTransition();
		await target.prompt("after the refusals");
		await target.waitForIdle();
		expect(mentions(target, "after the refusals")).toBe(1);
		expect(target.sessionManager.getSessionFile()).toBe(file);
	}, 30_000);

	it("never runs a transition still queued when its session is disposed", async () => {
		const target = createSession();
		const sessionFile = target.sessionManager.getSessionFile();
		const pending = await startRefusedSwitch(target, "held");
		const starting = target.newSession();
		// It rejects once the refused switch ends, which can be while dispose() still awaits the session file's close:
		// observe the rejection now, so the event loop does not report it as unhandled before the assertion below.
		void starting.catch(() => {});
		const disposing = target.dispose();
		pending.refuse();
		await Promise.allSettled([pending.done, disposing]);
		await expect(starting).rejects.toThrow("disposed before this session transition could run");
		expect(target.sessionManager.getSessionFile()).toBe(sessionFile);
	}, 30_000);
});

it.each<[string, (session: AgentSession) => Promise<unknown>]>([
	["/new", session => session.newSession()],
	["switch to another session", async session => session.switchSession(await createSessionFile("other"))],
])("continues and saves the conversation that stays when the flush fails in a %s", async (_, transition) => {
	const { session, mock } = createTestSession({ mock: NOTED, sessionManager: "persisted", agent: { convertToLlm } });
	await session.prompt("before the failure");
	await session.waitForIdle();
	const file = session.sessionFile!;
	spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("no space left on device"));

	await expect(transition(session)).rejects.toThrow("no space left on device");
	await session.prompt("after the failure");
	await session.waitForIdle();
	await session.sessionManager.flush();

	expect(session.sessionFile).toBe(file);
	const saved = (await SessionManager.open(file)).buildSessionContext();
	expect(saved.messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
	expect(mentions(saved, "after the failure")).toBe(1);
	expect(mentions(mock.calls.at(-1)!.context, "before the failure")).toBe(1);
});
