/**
 * Session switches can be requested while an earlier one is still pending (for example while its
 * owner is asked whether to change directory). A switch that is refused restores the session it
 * started from. Overlapping switches must still leave the session in a state one of them chose,
 * and a message sent to a session must reach that session's transcript only, once, if it is the
 * session left live, and must never hang the process. A transition requested from inside a
 * running transition of the same session (its reconciler, also through another session's
 * transition) is refused at once: it neither runs beside the one that owns the session nor waits
 * for it.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";
import { bounded, outcomeOf } from "./helpers/transition-journals";

const BODY = "which files do you own?";
/** A 1x1 PNG, so a message carries an image whose normalization a test can hold. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** The text the model is sent for `message`. */
function messageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

describe("overlapping session switches", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-overlapping-switches-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		for (const created of sessions.splice(0)) await created.dispose();
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
	});

	function createSession(): AgentSession {
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			handler: () => ({ content: ["noted"] }),
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.create(
				tempDir.path(),
				path.join(tempDir.path(), `sessions-${sessions.length}`),
			),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map(),
		});
		sessions.push(created);
		return created;
	}

	/** Writes a one-message session `<name> session` for `cwd` under `<name>-sessions` and returns its file. */
	async function sessionFileIn(cwd: string, name: string): Promise<string> {
		const manager = SessionManager.create(cwd, path.join(tempDir.path(), `${name}-sessions`));
		manager.appendMessage({ role: "user", content: `${name} session`, timestamp: Date.now() });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		await manager.close();
		if (!file) throw new Error("Expected target session file");
		return file;
	}

	interface RefusedSwitch {
		/** Lets the owner refuse the switch, now or as soon as the switch asks. */
		refuse(): void;
		/** The switch's outcome. */
		done: Promise<boolean>;
	}

	/** Starts a switch to a session in another directory and holds it until its owner refuses the move. */
	async function startRefusedSwitch(target: AgentSession, name: string): Promise<RefusedSwitch> {
		const targetCwd = path.join(tempDir.path(), `${name}-cwd`);
		await fs.mkdir(targetCwd, { recursive: true });
		const file = await sessionFileIn(targetCwd, name);
		const asked = Promise.withResolvers<void>();
		const refused = Promise.withResolvers<void>();
		const switching = target.switchSession(file, {
			onCwdChange: async () => {
				asked.resolve();
				await refused.promise;
				return false;
			},
		});
		// A switch queued behind another one has not asked yet; it asks once it runs.
		await Promise.race([asked.promise, Bun.sleep(200)]);
		return { refuse: () => refused.resolve(), done: switching };
	}

	/** Sends an aside whose image normalization is held, so it is still being admitted while switches start. */
	function sendHeldAside(target: AgentSession) {
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
			normalizing.resolve();
			await normalized.promise;
			return images;
		});
		let settled = false;
		const delivery = target
			.sendCustomMessage(
				{
					customType: "test-plugin",
					content: [
						{ type: "text", text: BODY },
						{ type: "image", data: PIXEL_PNG, mimeType: "image/png" },
					],
					display: false,
				},
				{ deliverAs: "aside" },
			)
			.finally(() => {
				settled = true;
			});
		return {
			delivery,
			normalizing: normalizing.promise,
			release: () => normalized.resolve(),
			settled: () => settled,
		};
	}

	it.each([
		{ order: [0, 1], label: "01" },
		{ order: [1, 0], label: "10" },
	])(
		"delivers an aside sent before two overlapping refused switches into its own session, once (refusals $label)",
		async ({ order }) => {
			const target = createSession();
			const originalSessionId = target.sessionManager.getSessionId();
			const aside = sendHeldAside(target);
			const switches: RefusedSwitch[] = [];
			try {
				await aside.normalizing;
				switches.push(await startRefusedSwitch(target, "first"));
				switches.push(await startRefusedSwitch(target, "second"));
				// The owner refuses in this order; a switch queued behind another asks only once that one ends.
				for (const index of order) switches[index]!.refuse();
				expect(await Promise.all(switches.map(pending => pending.done))).toEqual([false, false]);
				aside.release();
				// The aside's admission must finish; it ran into a spin on the session generation instead.
				await Promise.race([aside.delivery, Bun.sleep(5_000)]);
				expect(aside.settled()).toBe(true);
				await target.waitForIdle();
				// An idle aside joins the next turn: run one so the transcript shows where it went.
				await target.prompt("go on");
				await target.waitForIdle();

				// Both switches were refused: the original session is the live one, and it holds the aside once.
				expect(target.sessionManager.getSessionId()).toBe(originalSessionId);
				expect(target.messages.filter(message => messageText(message).includes(BODY))).toHaveLength(1);
			} finally {
				aside.release();
				for (const pending of switches) pending.refuse();
				await Promise.allSettled(switches.map(pending => pending.done));
			}
		},
		30_000,
	);

	it.each([
		{ order: [0, 1, 2], label: "012" },
		{ order: [0, 2, 1], label: "021" },
		{ order: [1, 0, 2], label: "102" },
		{ order: [1, 2, 0], label: "120" },
		{ order: [2, 0, 1], label: "201" },
		{ order: [2, 1, 0], label: "210" },
	])(
		"leaves the original session live with the aside once after three refused switches (refusals $label)",
		async ({ order }) => {
			const target = createSession();
			const originalSessionId = target.sessionManager.getSessionId();
			const aside = sendHeldAside(target);
			const switches: RefusedSwitch[] = [];
			try {
				await aside.normalizing;
				for (const name of ["outer", "middle", "inner"]) switches.push(await startRefusedSwitch(target, name));
				for (const index of order) switches[index]!.refuse();
				expect(await Promise.all(switches.map(pending => pending.done))).toEqual([false, false, false]);
				aside.release();
				await Promise.race([aside.delivery, Bun.sleep(5_000)]);
				expect(aside.settled()).toBe(true);
				await target.waitForIdle();

				await target.prompt("go on");
				await target.waitForIdle();
				expect(target.sessionManager.getSessionId()).toBe(originalSessionId);
				expect(target.messages.filter(message => messageText(message).includes(BODY))).toHaveLength(1);
			} finally {
				aside.release();
				for (const pending of switches) pending.refuse();
				await Promise.allSettled(switches.map(pending => pending.done));
			}
		},
		30_000,
	);

	it("keeps a new session started while a switch is pending when that switch is refused", async () => {
		const target = createSession();
		const originalSessionId = target.sessionManager.getSessionId();
		let pending: RefusedSwitch | undefined;
		let starting: Promise<boolean> | undefined;
		try {
			pending = await startRefusedSwitch(target, "other");
			starting = target.newSession();
			await Bun.sleep(200);
			pending.refuse();
			expect(await pending.done).toBe(false);
			expect(await starting).toBe(true);
			await target.waitForSessionTransition();

			// The new session was asked for after the switch: the switch's refusal must not undo it.
			expect(target.sessionManager.getSessionId()).not.toBe(originalSessionId);
			await target.prompt("hello");
			await target.waitForIdle();
			expect(target.messages.some(message => messageText(message).includes("hello"))).toBe(true);
		} finally {
			pending?.refuse();
			await Promise.allSettled([pending?.done, starting]);
		}
	}, 30_000);

	it("reports a transition as in progress from the moment it is requested until it and the ones queued after it settle", async () => {
		const target = createSession();
		const first = await startRefusedSwitch(target, "first");
		let second: RefusedSwitch | undefined;
		try {
			// A new session requested now is in progress at once, though it waits for the switch.
			second = await startRefusedSwitch(target, "second");
			expect(target.isSessionTransitioning).toBe(true);
			let waitFinished = false;
			const waiting = target.waitForSessionTransition().then(() => {
				waitFinished = true;
			});
			first.refuse();
			expect(await first.done).toBe(false);
			// The second switch now runs and waits for its owner: the wait must still be pending.
			await Bun.sleep(300);
			expect(waitFinished).toBe(false);
			expect(target.isSessionTransitioning).toBe(true);
			second.refuse();
			expect(await second.done).toBe(false);
			await waiting;
			expect(target.isSessionTransitioning).toBe(false);
		} finally {
			first.refuse();
			second?.refuse();
			await Promise.allSettled([first.done, second?.done]);
		}
	}, 30_000);

	it("refuses a transition that calls back into its session through another session's transition", async () => {
		const outer = createSession();
		const other = createSession();
		let reset: Promise<string> | undefined;
		outer.setSessionSwitchReconciler(async () => {
			await other.newSession();
		});
		other.setSessionSwitchReconciler(async () => {
			// The other session's transition resets the outer session's context, from inside both transitions.
			reset ??= outcomeOf(outer.resetSessionContext());
			await bounded(reset);
		});
		const targetCwd = path.join(tempDir.path(), "ancestor-cwd");
		await fs.mkdir(targetCwd, { recursive: true });
		const file = await sessionFileIn(targetCwd, "ancestor");
		const switching = bounded(outcomeOf(outer.switchSession(file, { onCwdChange: async () => true })));
		expect({ switching: await switching, reset: await reset, file: outer.sessionManager.getSessionFile() }).toEqual({
			switching: "ran: true",
			reset: "refused",
			file,
		});
	}, 30_000);

	it("refuses a switch its transition's reconciler starts without awaiting it, and runs a new session requested later", async () => {
		const target = createSession();
		let nested: Promise<string> | undefined;
		target.setSessionSwitchReconciler(async () => {
			// Started from the outer switch and not awaited: it fails at once instead of outliving the outer switch.
			nested ??= outcomeOf(target.switchSession(path.join(tempDir.path(), "nested.jsonl")));
		});
		const file = await sessionFileIn(target.sessionManager.getCwd(), "outer");
		expect(await target.switchSession(file)).toBe(true);
		expect(await nested).toBe("refused");
		// No transition is pending now: a new session requested after the switch runs at once.
		expect(target.isSessionTransitioning).toBe(false);
		expect(await target.newSession()).toBe(true);
		expect(target.sessionManager.getSessionFile()).not.toBe(file);
	}, 30_000);

	it("drops an aside sent before a transition whose reconciler's unawaited switch is refused", async () => {
		const target = createSession();
		let nested: Promise<string> | undefined;
		target.setSessionSwitchReconciler(async () => {
			nested ??= outcomeOf(target.switchSession(path.join(tempDir.path(), "nested.jsonl")));
		});
		const file = await sessionFileIn(target.sessionManager.getCwd(), "outer");
		const aside = sendHeldAside(target);
		try {
			await aside.normalizing;
			expect(await target.switchSession(file)).toBe(true);
			expect(await nested).toBe("refused");
			aside.release();
			// The aside's admission must finish, and claims no turn; it ran into a spin on the session
			// generation instead, which starves every timer, the test's own timeout included.
			expect(await aside.delivery).toBe(false);
			await target.waitForIdle();

			// The aside was sent to the session the outer switch replaced, so it went with that session.
			await target.prompt("go on");
			await target.waitForIdle();
			expect(target.sessionManager.getSessionFile()).toBe(file);
			expect(target.messages.filter(message => messageText(message).includes(BODY))).toHaveLength(0);
		} finally {
			aside.release();
			await Promise.allSettled([nested, aside.delivery]);
		}
	}, 30_000);

	it("leaves the accepted switch's session live when two switches its reconciler starts are refused", async () => {
		const target = createSession();
		const nested: Promise<string>[] = [];
		target.setSessionSwitchReconciler(async () => {
			if (nested.length > 0) return;
			// Started from the outer switch and not awaited: two siblings, each refused at once.
			nested.push(outcomeOf(target.switchSession(path.join(tempDir.path(), "sibling-b.jsonl"))));
			nested.push(outcomeOf(target.switchSession(path.join(tempDir.path(), "sibling-c.jsonl"))));
		});
		const file = await sessionFileIn(target.sessionManager.getCwd(), "accepted");
		expect(await target.switchSession(file)).toBe(true);
		expect(await Promise.all(nested)).toEqual(["refused", "refused"]);
		expect(target.isSessionTransitioning).toBe(false);

		// Both nested switches were refused: the accepted switch's session is live and gets the next message.
		expect(target.sessionManager.getSessionFile()).toBe(file);
		await target.prompt("after the refusals");
		await target.waitForIdle();
		expect(target.messages.some(message => messageText(message).includes("after the refusals"))).toBe(true);
		expect(target.sessionManager.getSessionFile()).toBe(file);
	}, 30_000);

	it("refuses a switch the reconciler awaits, so it starts no grandchild, and runs a new session requested later", async () => {
		const target = createSession();
		const cwd = target.sessionManager.getCwd();
		const outerFile = await sessionFileIn(cwd, "outer");
		const middleFile = await sessionFileIn(cwd, "middle");
		const middle: string[] = [];
		let reconciled = 0;
		target.setSessionSwitchReconciler(async () => {
			reconciled++;
			// The outer switch awaits a nested middle switch: it is refused at once instead of waiting for the
			// outer switch, which waits for it.
			if (reconciled === 1) middle.push(await bounded(outcomeOf(target.switchSession(middleFile))));
		});
		expect(await bounded(outcomeOf(target.switchSession(outerFile)))).toBe("ran: true");
		expect({ middle, reconciled, file: target.sessionManager.getSessionFile() }).toEqual({
			middle: ["refused"],
			reconciled: 1,
			file: outerFile,
		});
		// A new session requested now runs at once: nothing the outer switch started is pending.
		expect(await target.newSession()).toBe(true);
		const newSessionFile = target.sessionManager.getSessionFile();
		expect(newSessionFile).not.toBe(middleFile);
		await target.prompt("after the refusal");
		await target.waitForIdle();
		expect(target.sessionManager.getSessionFile()).toBe(newSessionFile);
		expect(target.messages.some(message => messageText(message).includes("after the refusal"))).toBe(true);
	}, 30_000);

	it("never runs a transition still queued when its session is disposed", async () => {
		const target = createSession();
		const sessionFile = target.sessionManager.getSessionFile();
		const pending = await startRefusedSwitch(target, "held");
		// Read at once: the refusal comes while the test still waits for the dispose.
		const starting = outcomeOf(target.newSession());
		const disposing = target.dispose();
		// The new session is refused once the held switch settles, while the dispose still runs: observe the refusal
		// now, or bun fails the test with it as an unhandled rejection before the test reads it below.
		void starting.catch(() => {});
		pending.refuse();
		await Promise.allSettled([pending.done, disposing]);
		expect(await starting).toBe("failed: The session was disposed before this session transition could run.");
		expect(target.sessionManager.getSessionFile()).toBe(sessionFile);
	}, 30_000);
});
