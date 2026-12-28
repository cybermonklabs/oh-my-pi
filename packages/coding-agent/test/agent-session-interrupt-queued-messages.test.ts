/**
 * Contract: an editor-restoring interrupt (`clearQueue({ forInterrupt: true })` + user-interrupt abort)
 * hands back only what the person typed; visible messages others queued are recorded without starting
 * a turn and go to the model with the next turn; hidden queued context is discarded. A quit while a
 * turn is on its way, from its input's admission until the turn sends it, ends that input as the
 * interrupt does, on a shutdown too: the input's own call hands a person's prompt back with its
 * follow-ups, and no request leaves the quit session.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockModel, MockResponse, MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { AgentSessionDisposeOptions, DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { postmortem } from "@oh-my-pi/pi-utils";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	holdApiKey,
	type TestSession,
} from "./helpers/t-agent-session-7";

const IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};

afterEach(disposeTestSessions);

const createSession = (responses: MockResponseSource) => createTestSession({ responses, agent: { convertToLlm } });

/** The first turn stays open (a 60 s mock delay the abort cancels) so messages can queue behind it. */
async function startParked(tail: MockResponse[] = []) {
	const started = Promise.withResolvers<void>();
	const harness = createSession([
		() => {
			started.resolve();
			return { content: ["working"], delayMs: 60_000 };
		},
		...tail,
	]);
	const running = harness.session.prompt("first task");
	await started.promise;
	return { ...harness, running };
}

/** Interrupt the parked turn; nothing stays queued and no further model call starts. */
async function interrupt(session: AgentSession, mock: MockModel, running: Promise<unknown>) {
	const restored = session.clearQueue({ forInterrupt: true });
	await session.abort({ reason: USER_INTERRUPT_LABEL });
	await session.waitForIdle();
	await running.catch(() => {});
	expect(session.agent.hasQueuedMessages()).toBe(false);
	expect(mock.calls).toHaveLength(1);
	return restored;
}

/** Persisted transcript entries as `role[/customType]: text`. */
function transcript(sessionManager: SessionManager): string[] {
	return sessionManager.getBranch().flatMap(entry => {
		if (entry.type === "custom_message") {
			const { content } = entry;
			const text =
				typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join("");
			return [`custom/${entry.customType}: ${text}`];
		}
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join("");
		return [`user: ${text}`];
	});
}

/** Each needle appears in the serialized `value`, after the previous one. */
function expectInOrder(value: unknown, ...needles: string[]) {
	const text = JSON.stringify(value);
	let at = -1;
	for (const needle of needles) {
		const next = text.indexOf(needle, at + 1);
		expect(next).toBeGreaterThan(at);
		at = next;
	}
}

const peerCard = (content: string) => ({ customType: "peer-card", content, display: true });

describe("AgentSession editor-restoring interrupt", () => {
	it("records queued extension messages without resuming, and sends them with the next turn", async () => {
		const { session, sessionManager, mock, running } = await startParked([{ content: ["answered"] }]);
		await session.sendCustomMessage(peerCard("first peer card"), { deliverAs: "steer", triggerTurn: true });
		await session.sendCustomMessage(peerCard("second peer card"), { deliverAs: "followUp" });

		expect(await interrupt(session, mock, running)).toEqual({ steering: [], followUp: [] });
		expect(transcript(sessionManager)).toEqual([
			"user: first task",
			"custom/peer-card: first peer card",
			"custom/peer-card: second peer card",
		]);

		await session.prompt("next prompt");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expectInOrder(mock.calls[1]!.context.messages, "first peer card", "second peer card", "next prompt");
	});

	it("records the messages ahead of a prompt that another source started while the interrupt settled", async () => {
		const { session, sessionManager, mock, running } = await startParked([
			{ content: ["answered"] },
			{ content: ["never seen"] },
		]);
		await session.sendCustomMessage(peerCard("withdrawn peer card"), { deliverAs: "followUp" });

		// After the stopped run settles, and before the abort records what it withdrew, a new prompt
		// is admitted and held in setup (agent not yet streaming).
		const setup = holdApiKey(session.modelRegistry);
		const agentWaitForIdle = session.agent.waitForIdle.bind(session.agent);
		let next: Promise<boolean> | undefined;
		session.agent.waitForIdle = async () => {
			session.agent.waitForIdle = agentWaitForIdle;
			await agentWaitForIdle();
			await running.catch(() => {});
			expect(session.isStreaming).toBe(false);
			next = session.prompt("next prompt");
			await setup.reached;
			expect(session.isStreaming).toBe(true);
			expect(session.agent.state.isStreaming).toBe(false);
		};

		session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });

		expect(session.agent.state.isStreaming).toBe(false);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(transcript(sessionManager)).toEqual(["user: first task", "custom/peer-card: withdrawn peer card"]);

		setup.release();
		expect(await next).toBe(true);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expectInOrder(mock.calls[1]!.context.messages, "withdrawn peer card", "next prompt");
		expect(transcript(sessionManager)).toEqual([
			"user: first task",
			"custom/peer-card: withdrawn peer card",
			"user: next prompt",
		]);
	});

	it("hands back each typed message separately and keeps an agent-attributed prompt as its own message", async () => {
		const { session, sessionManager, mock, running } = await startParked();
		await session.prompt("typed steer", { streamingBehavior: "steer", images: [IMAGE] });
		await session.sendUserMessage("notice from a bridge", { deliverAs: "steer", attribution: "agent" });
		await session.prompt("typed follow-up", { streamingBehavior: "followUp" });

		const restored = await interrupt(session, mock, running);

		expect(restored.steering).toHaveLength(1);
		expect(restored.steering[0]!.text).toBe("typed steer");
		expect(restored.steering[0]!.images).toHaveLength(1);
		expect(restored.followUp).toEqual([
			{ text: "typed follow-up", images: undefined, richText: ["typed follow-up"] },
		]);
		const recorded = session.agent.state.messages.filter(
			message => message.role === "user" && JSON.stringify(message.content).includes("notice from a bridge"),
		);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({ role: "user", attribution: "agent" });
		expect(transcript(sessionManager)).toEqual(["user: first task", "user: notice from a bridge"]);
	});

	it("records an agent prompt with the hidden companion queued for it, and drops a restored prompt's companion", async () => {
		const { session, sessionManager, mock, running } = await startParked();
		// The queue shape #queueUserMessage publishes: each prompt's hidden companion right before it.
		for (const attribution of ["user", "agent"] as const) {
			const label = attribution === "user" ? "typed" : "agent";
			session.agent.steer({
				role: "custom",
				customType: "ultrathink-notice",
				content: `notice for the ${label} prompt`,
				display: false,
				attribution: "user",
				timestamp: Date.now(),
			});
			session.agent.steer({
				role: "user",
				content: [{ type: "text", text: `${label} prompt` }],
				steering: true,
				attribution,
				timestamp: Date.now(),
			});
		}

		const restored = await interrupt(session, mock, running);

		expect(restored.steering).toEqual([{ text: "typed prompt", images: undefined, richText: ["typed prompt"] }]);
		expect(transcript(sessionManager)).toEqual([
			"user: first task",
			"custom/ultrathink-notice: notice for the agent prompt",
			"user: agent prompt",
		]);
	});

	it("records an extension message the run already took for its next model call exactly once", async () => {
		const { session, sessionManager, mock } = createSession([
			{ content: ["first reply"] },
			{ content: ["never seen"] },
		]);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		// Queued during the first call; the loop dequeues it for the second call, held here before recording.
		const removeGate = session.agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) {
				await session.sendCustomMessage(peerCard("withdrawn peer card"), { deliverAs: "steer" });
				return;
			}
			reached.resolve();
			await release.promise;
		});
		const ends: AgentMessage[][] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") ends.push(event.messages);
		});
		const running = session.prompt("first task");
		await reached.promise;
		expect(session.agent.hasQueuedMessages()).toBe(false);

		const restored = session.clearQueue({ forInterrupt: true });
		const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await aborting;
		await running.catch(() => {});
		removeGate();

		expect(restored).toEqual({ steering: [], followUp: [] });
		expect(transcript(sessionManager).filter(line => line.includes("withdrawn peer card"))).toEqual([
			"custom/peer-card: withdrawn peer card",
		]);
		expect(ends.flat().filter(message => JSON.stringify(message).includes("withdrawn peer card"))).toEqual([]);
		expect(mock.calls).toHaveLength(1);
	});

	it("discards hidden queued context instead of recording it", async () => {
		const { session, sessionManager, mock, running } = await startParked();
		await session.sendCustomMessage(
			{ customType: "hidden-context", content: "hidden context", display: false },
			{ deliverAs: "steer" },
		);
		await session.followUp("hidden directive", undefined, { synthetic: true });

		await interrupt(session, mock, running);

		expect(transcript(sessionManager)).toEqual(["user: first task"]);
		expect(JSON.stringify(session.agent.state.messages)).not.toMatch(/hidden (context|directive)/);
	});

	it("records input an extension forwarded with a tag intact instead of merging it into the editor", async () => {
		const { session, sessionManager, mock, running } = await startParked();

		// What pi.sendUserInput queues while the agent streams: a user turn carrying the bridge's tag.
		await session.prompt("forwarded message", { streamingBehavior: "steer", tag: "bridge-msg-1" });
		await session.prompt("typed here", { streamingBehavior: "steer" });

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await running.catch(() => {});

		// Only the person's own typing goes back to the editor ...
		expect(restored).toEqual({
			steering: [{ text: "typed here", images: undefined, richText: ["typed here"] }],
			followUp: [],
		});
		// ... the forwarded input is recorded once with its tag, live and persisted, so the bridge finds it,
		expect(
			session.agent.state.messages.filter(message => message.role === "user" && message.tag === "bridge-msg-1"),
		).toMatchObject([{ content: [{ type: "text", text: "forwarded message" }] }]);
		expect(
			sessionManager
				.getBranch()
				.filter(
					entry =>
						entry.type === "message" && entry.message.role === "user" && entry.message.tag === "bridge-msg-1",
				),
		).toHaveLength(1);
		expect(transcript(sessionManager)).toEqual(["user: first task", "user: forwarded message"]);
		// and the stopped run does not resume on it.
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(mock.calls).toHaveLength(1);
	});

	it("records a tagged skill prompt an extension forwarded instead of handing it to the editor", async () => {
		const { session, sessionManager, running } = await startParked();

		// What pi.sendUserInput("/skill:demo …", { tag }) queues while the agent streams.
		await session.promptCustomMessage(
			{
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "skill body",
				display: true,
				attribution: "user",
				tag: "bridge-msg-2",
			},
			{ streamingBehavior: "steer", queueChipText: "/skill:demo" },
		);

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await running.catch(() => {});

		expect(restored).toEqual({ steering: [], followUp: [] });
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.tag === "bridge-msg-2"),
		).toMatchObject([{ customType: SKILL_PROMPT_MESSAGE_TYPE }]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("never hands tagged input back as text: Alt+Up, RPC take and a plain clear leave it queued with its tag", async () => {
		const { session, mock, running } = await startParked([{ content: ["answered"] }]);

		await session.prompt("typed here", { streamingBehavior: "steer" });
		// Tagged input as #queueUserMessage publishes it: its hidden companion right before it.
		session.agent.steer({
			role: "custom",
			customType: "ultrathink-notice",
			content: "notice for the forwarded message",
			display: false,
			attribution: "user",
			timestamp: Date.now(),
		});
		await session.prompt("forwarded message", { streamingBehavior: "steer", tag: "bridge-msg-3" });
		const queuedTagged = (): AgentMessage[] =>
			session.agent.peekSteeringQueue().filter(message => message.role === "user" && message.tag === "bridge-msg-3");

		// The chip stays visible ...
		expect(session.getQueuedMessages().steering).toEqual(["typed here", "forwarded message"]);
		// ... but Alt+Up steps over it to the typed message, then finds nothing else to restore,
		expect(session.popLastQueuedMessage()).toEqual({
			text: "typed here",
			images: undefined,
			richText: ["typed here"],
			queue: "steering",
		});
		expect(session.popLastQueuedMessage()).toBeUndefined();
		// RPC take/remove does not match it,
		expect(session.takeQueuedMessage("forwarded message", "steering")).toBeUndefined();
		// and a plain clear restores nothing of it and keeps it with its companion.
		await session.prompt("typed again", { streamingBehavior: "steer" });
		expect(session.clearQueue()).toEqual({
			steering: [{ text: "typed again", images: undefined, richText: ["typed again"] }],
			followUp: [],
		});
		expect(queuedTagged()).toHaveLength(1);
		expect(session.agent.peekSteeringQueue().map(message => message.role)).toEqual(["custom", "user"]);

		// The run goes on and delivers it with its tag and companion (an internal abort hands the
		// stranded queue to a fresh turn).
		await session.abort();
		await session.waitForIdle();
		await running.catch(() => {});
		const delivered = session.agent.state.messages;
		const taggedIndex = delivered.findIndex(message => message.role === "user" && message.tag === "bridge-msg-3");
		expect(taggedIndex).toBeGreaterThan(0);
		expect(delivered[taggedIndex - 1]).toMatchObject({ role: "custom", customType: "ultrathink-notice" });
		expect(mock.calls).toHaveLength(2);
	});
});

/**
 * A persisted session with one answered turn whose next input is held until `release()`: in its preparation by a
 * `before_agent_start` handler (the extension runner stops waiting for it once the setup aborts), or by an await that
 * no abort ends, as a memory backend's can be (with `fail`, that await then throws); before its preparation begins,
 * while its admission waits for the startup-deferred extensions or its images (a follow-up's too) are normalized; or by
 * `/green`, a custom command that returns `commandPrompt` once released. With `streaming`, a second turn streams until
 * the quit when the input comes, so the input goes to the queue. With `holdShutdown`, a `session_shutdown` handler
 * holds the dispose.
 */
interface HeldPreparation extends TestSession {
	/** Settles once the next preparation is held. */
	preparing: Promise<void>;
	release: () => void;
	/** Settles once a `session_shutdown` handler holds the dispose (with `holdShutdown`). */
	shuttingDown: Promise<void>;
	releaseShutdown: () => void;
	/** What the session handed back to the host, in order. */
	handedBack: DroppedPrompt[];
	/** The streaming turn's prompt (with `streaming`). */
	running?: Promise<unknown>;
	/** Settles once a second turn streams: the `streaming` one, or one the test starts itself. */
	streams: Promise<void>;
}

async function holdNextPreparation(
	options: {
		hold?: "handler" | "backend" | "images" | "extensions" | "command";
		fail?: boolean;
		commandPrompt?: string;
		streaming?: boolean;
		holdShutdown?: boolean;
	} = {},
): Promise<HeldPreparation> {
	const holdBy = options.hold ?? "handler";
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const shuttingDown = Promise.withResolvers<void>();
	const shutdown = Promise.withResolvers<void>();
	const streaming = Promise.withResolvers<void>();
	if (!options.holdShutdown) shutdown.resolve();
	let hold = false;
	const holdOnce = async (): Promise<void> => {
		if (!hold) return;
		hold = false;
		preparing.resolve();
		await release.promise;
	};
	const green: LoadedCustomCommand = {
		path: "green",
		resolvedPath: "green",
		source: "bundled",
		command: {
			name: "green",
			description: "Returns a prompt once released",
			execute: async () => {
				await holdOnce();
				return options.commandPrompt;
			},
		},
	};
	const harness = await createExtensionSession(
		pi => {
			if (holdBy === "handler") pi.on("before_agent_start", holdOnce);
			pi.on("session_shutdown", async () => {
				shuttingDown.resolve();
				await shutdown.promise;
			});
		},
		{
			sessionManager: "persisted",
			responses: [
				{ content: ["answered"] },
				() => {
					streaming.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
			agent: { convertToLlm },
			config: holdBy === "command" ? { customCommands: [green] } : undefined,
		},
	);
	if (holdBy === "backend") {
		const applyPendingPrompt = harness.session.applyPendingPrompt.bind(harness.session);
		vi.spyOn(harness.session, "applyPendingPrompt").mockImplementation(async reason => {
			if (reason === "stored prompt first request" && hold) {
				await holdOnce();
				if (options.fail) throw new Error("the recall backend failed");
			}
			return applyPendingPrompt(reason);
		});
	}
	if (holdBy === "images") {
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.length) await holdOnce();
			return images;
		});
	}
	const handedBack: DroppedPrompt[] = [];
	harness.session.setPromptDropped(prompt => handedBack.push(prompt));
	await harness.session.prompt("first task");
	let running: Promise<unknown> | undefined;
	if (options.streaming) {
		running = harness.session.prompt("running task").catch(() => false);
		await streaming.promise;
	}
	if (holdBy === "extensions") harness.session.setDeferredExtensionLoader(holdOnce);
	hold = true;
	return {
		...harness,
		preparing: preparing.promise,
		release: () => release.resolve(),
		shuttingDown: shuttingDown.promise,
		releaseShutdown: () => shutdown.resolve(),
		handedBack,
		running,
		streams: streaming.promise,
	};
}

/**
 * Disposes the session while `started`'s preparation is held, and lets it go on only once the quit is done. Returns
 * the transcript the quit saved, and what the host got back once `started` returned: the input's own call ends it.
 */
async function quitDuringPreparation(
	held: HeldPreparation,
	started: Promise<unknown>,
	options?: AgentSessionDisposeOptions,
): Promise<{ transcript: string[]; handedBack: DroppedPrompt[] }> {
	await held.preparing;
	const file = held.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	await held.session.dispose(options);
	held.release();
	await started;
	await held.running;
	const saved = await SessionManager.open(file);
	try {
		return { transcript: transcript(saved), handedBack: held.handedBack };
	} finally {
		await saved.close();
	}
}

/** A hand-back as `{ text, followUps }`, each follow-up by its text. */
const typed = (prompt: DroppedPrompt) => ({
	text: prompt.text,
	followUps: (prompt.followUps ?? []).map(item => (typeof item === "string" ? item : item.text)),
});

const SIGTERM = { quit: "a SIGTERM", options: { reason: postmortem.Reason.SIGTERM } };
const PLAIN_QUIT = { quit: "a plain quit", options: undefined };
const SIGINT = { quit: "a SIGINT", options: { reason: postmortem.Reason.SIGINT } };
const QUITS: Array<{ quit: string; options: AgentSessionDisposeOptions | undefined }> = [SIGTERM, PLAIN_QUIT];

describe("AgentSession quit during a turn's preparation", () => {
	afterEach(() => vi.restoreAllMocks());

	// Every quit, a shutdown's included, ends the prompt as Esc does: nothing records a prompt that never reached its
	// turn.
	it.each([...QUITS, SIGINT])(
		"hands a typed prompt and its follow-up back, as Esc does, when $quit cuts off its preparation",
		async ({ options }) => {
			const held = await holdNextPreparation();

			const quit = await quitDuringPreparation(
				held,
				held.session.prompt("typed first", { followUps: ["typed second"] }),
				options,
			);

			expect({
				transcript: quit.transcript,
				handedBack: quit.handedBack.map(typed),
				requests: held.mock.calls.length,
			}).toEqual({
				transcript: ["user: first task"],
				handedBack: [{ text: "typed first", followUps: ["typed second"] }],
				requests: 1,
			});
		},
	);

	it.each(QUITS)(
		"hands a typed prompt back when an await no abort ends holds its preparation until after $quit",
		async ({ options }) => {
			const held = await holdNextPreparation({ hold: "backend" });

			const quit = await quitDuringPreparation(held, held.session.prompt("typed while quitting"), options);

			expect({
				transcript: quit.transcript,
				handedBack: quit.handedBack.map(typed),
				requests: held.mock.calls.length,
			}).toEqual({
				transcript: ["user: first task"],
				handedBack: [{ text: "typed while quitting", followUps: [] }],
				requests: 1,
			});
		},
	);

	it("hands back a typed prompt a SIGTERM cuts off, when its first preparation gives up while session_shutdown runs", async () => {
		const held = await holdNextPreparation({ holdShutdown: true });
		const file = held.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		const prompting = held.session.prompt("typed while quitting");
		await held.preparing;

		// The dispose has begun but has not ended the session's turns yet: `session_shutdown` holds it.
		const disposed = held.session.dispose({ reason: postmortem.Reason.SIGTERM });
		await held.shuttingDown;
		held.release();
		await prompting;
		const handedBackBeforeTheShutdownEnds = held.handedBack.map(typed);
		held.releaseShutdown();
		await disposed;
		const saved = await SessionManager.open(file);
		try {
			expect({ transcript: transcript(saved), handedBack: handedBackBeforeTheShutdownEnds }).toEqual({
				transcript: ["user: first task"],
				handedBack: [{ text: "typed while quitting", followUps: [] }],
			});
		} finally {
			await saved.close();
		}
	});

	// The dispose's abort ends the preparation the handler holds, so the message stays without a turn while the
	// session can still record it.
	it.each(QUITS)(
		"records a turn-triggering message without a turn, as Esc does, when $quit cuts off its preparation",
		async ({ options }) => {
			const held = await holdNextPreparation();
			const sent = held.session.sendCustomMessage(peerCard("card while quitting"), { triggerTurn: true });

			const quit = await quitDuringPreparation(held, sent, options);

			expect({ transcript: quit.transcript, sent: await sent, requests: held.mock.calls.length }).toEqual({
				transcript: ["user: first task", "custom/peer-card: card while quitting"],
				sent: false,
				requests: 1,
			});
		},
	);

	// Before its turn's preparation begins, a prompt waits for the startup-deferred extensions, its follow-ups'
	// preparation and its images' normalization. A quit there ends it as one during the preparation does.
	it.each(
		(
			[
				{ stage: "the startup-deferred extensions", hold: "extensions", images: false, followUp: false },
				{ stage: "its follow-up's preparation", hold: "images", images: false, followUp: true },
				{ stage: "its images' normalization", hold: "images", images: true, followUp: false },
			] as const
		).flatMap(stage => QUITS.map(quit => ({ ...stage, ...quit }))),
	)(
		"hands back a typed prompt $quit cuts off while it waits for $stage",
		async ({ hold, images, followUp, options }) => {
			const held = await holdNextPreparation({ hold });

			const quit = await quitDuringPreparation(
				held,
				held.session.prompt("typed while quitting", {
					...(images && { images: [IMAGE] }),
					...(followUp && { followUps: [{ text: "typed second", richText: ["typed second"], images: [IMAGE] }] }),
				}),
				options,
			);

			expect({
				transcript: quit.transcript,
				handedBack: quit.handedBack.map(typed),
				requests: held.mock.calls.length,
			}).toEqual({
				transcript: ["user: first task"],
				handedBack: [{ text: "typed while quitting", followUps: followUp ? ["typed second"] : [] }],
				requests: 1,
			});
		},
	);

	it.each(QUITS)(
		"sends no request for a turn-triggering message whose images are normalized until after $quit",
		async ({ options }) => {
			const held = await holdNextPreparation({ hold: "images" });
			const sent = held.session.sendCustomMessage(
				{ customType: "peer-card", content: [{ type: "text", text: "card while quitting" }, IMAGE], display: true },
				{ triggerTurn: true },
			);

			await quitDuringPreparation(held, sent, options);

			expect({ sent: await sent, requests: held.mock.calls.length }).toEqual({ sent: false, requests: 1 });
		},
	);

	// The prompt's own path gives it up while `session_shutdown` holds the dispose: it hands the prompt and its
	// follow-ups back once.
	it.each(
		[
			{ ends: "throws", fail: true },
			{ ends: "is refused under throwOnDrop", fail: false },
		].flatMap(path => QUITS.map(quit => ({ ...path, ...quit }))),
	)(
		"hands a typed prompt and its follow-ups back once when its setup $ends while session_shutdown holds $quit",
		async ({ fail, options }) => {
			const held = await holdNextPreparation({ hold: fail ? "backend" : "handler", fail, holdShutdown: true });
			const file = held.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session file");
			const prompting = held.session
				.prompt("typed first", { followUps: ["typed second"], throwOnDrop: !fail })
				.catch(() => false);
			await held.preparing;

			const disposed = held.session.dispose(options);
			await held.shuttingDown;
			held.release();
			await prompting;
			held.releaseShutdown();
			await disposed;

			const reopened = await SessionManager.open(file);
			try {
				expect({
					transcript: transcript(reopened),
					handedBack: held.handedBack.map(typed),
					requests: held.mock.calls.length,
				}).toEqual({
					transcript: ["user: first task"],
					handedBack: [{ text: "typed first", followUps: ["typed second"] }],
					requests: 1,
				});
			} finally {
				await reopened.close();
			}
		},
	);

	const skill = {
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: "skill body",
		display: true,
		attribution: "user" as const,
	};
	// Esc hands back no skill invocation sent without follow-ups; a quit hands back none either.
	it.each(
		[
			{
				list: "with a follow-up",
				followUps: ["typed second"],
				handedBack: [{ text: "/skill:demo", followUps: ["typed second"] }],
			},
			{ list: "alone", followUps: undefined, handedBack: [] },
		].flatMap(list => QUITS.map(quit => ({ ...list, ...quit }))),
	)(
		"ends a person's skill invocation $list as Esc does when $quit cuts off its preparation held by a backend",
		async ({ options, followUps, handedBack }) => {
			const held = await holdNextPreparation({ hold: "backend" });

			const quit = await quitDuringPreparation(
				held,
				held.session.promptCustomMessage(skill, { queueChipText: "/skill:demo", followUps }).catch(() => false),
				options,
			);

			expect({
				transcript: quit.transcript,
				handedBack: quit.handedBack.map(typed),
				requests: held.mock.calls.length,
			}).toEqual({ transcript: ["user: first task"], handedBack, requests: 1 });
		},
	);

	// A turn streams, so the input goes to the queue; its images are still being normalized for that queue when the quit
	// comes, and the normalization ends only after it. The queue takes no input once the session is disposing, so the
	// input's own call hands it back with its follow-up, and nothing is queued into the closed session.
	const queuedIntents = {
		"a typed prompt": (session: AgentSession) =>
			session.prompt("typed while quitting", {
				streamingBehavior: "followUp",
				images: [IMAGE],
				followUps: ["typed second"],
			}),
		"a person's skill": (session: AgentSession) =>
			session
				.promptCustomMessage(
					{ ...skill, content: [{ type: "text", text: "skill body" }, IMAGE] },
					{ streamingBehavior: "followUp", queueChipText: "/skill:demo", followUps: ["typed second"] },
				)
				.catch(() => false),
	};
	it.each(
		(
			[
				{ input: "a typed prompt", text: "typed while quitting" },
				{ input: "a person's skill", text: "/skill:demo" },
			] as const
		).flatMap(input => QUITS.map(quit => ({ ...input, ...quit }))),
	)(
		"hands $input back with its follow-up when $quit cuts off its queue preparation behind a streaming turn",
		async ({ input, text, options }) => {
			const held = await holdNextPreparation({ hold: "images", streaming: true });

			const quit = await quitDuringPreparation(held, queuedIntents[input](held.session), options);

			expect({
				transcript: quit.transcript,
				handedBack: quit.handedBack.map(typed),
				queued: held.agent.hasQueuedMessages(),
				requests: held.mock.calls.length,
			}).toEqual({
				transcript: ["user: first task", "user: running task"],
				handedBack: [{ text, followUps: ["typed second"] }],
				queued: false,
				requests: 2,
			});
		},
	);

	// A person's skill sent without follow-ups, as the skill command sends one, goes to a streaming turn's queue: at once,
	// or by the re-check that finds the turn streaming once its images are normalized. The normalization ends after a
	// quit began, while `session_shutdown` still holds it and the turn could still take the skill. The queue takes no
	// input once the session is disposing, so the skill's own call hands it back once, as Esc does, and does not report
	// it taken.
	it.each(
		(["the queue", "the re-check after its images"] as const).flatMap(caller =>
			QUITS.map(quit => ({ caller, ...quit })),
		),
	)(
		"hands back a person's skill sent alone that $quit refuses at $caller while session_shutdown holds the quit",
		async ({ caller, options }) => {
			const queuedAtOnce = caller === "the queue";
			const held = await holdNextPreparation({ hold: "images", streaming: queuedAtOnce, holdShutdown: true });
			const file = held.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session file");
			const sent = held.session
				.promptCustomMessage(
					{ ...skill, content: [{ type: "text", text: "skill body" }, IMAGE] },
					{ streamingBehavior: "followUp", queueChipText: "/skill:demo" },
				)
				.catch(() => false);
			await held.preparing;
			const running = queuedAtOnce ? held.running : held.session.prompt("running task").catch(() => false);
			await held.streams;

			const disposed = held.session.dispose(options);
			await held.shuttingDown;
			held.release();
			const taken = await sent;
			held.releaseShutdown();
			await disposed;
			await running;

			const saved = await SessionManager.open(file);
			try {
				expect({
					taken,
					handedBack: held.handedBack.map(typed),
					transcript: transcript(saved),
					requests: held.mock.calls.length,
					skillSent: held.mock.calls.some(call => JSON.stringify(call.context.messages).includes("skill body")),
				}).toEqual({
					taken: false,
					handedBack: [{ text: "/skill:demo", followUps: [] }],
					transcript: ["user: first task", "user: running task"],
					requests: 2,
					skillSent: false,
				});
			} finally {
				await saved.close();
			}
		},
	);

	it("hands back the documents a person submitted with a prompt and its follow-up a SIGTERM cuts off before their preparation", async () => {
		const held = await holdNextPreparation({ hold: "extensions" });
		const paste = (n: number, content: string) => ({ type: "paste" as const, n, wrapped: true, content: [content] });
		const submitted = {
			text: "typed first [paste #1]",
			richText: ["typed first ", paste(1, "first body")],
			followUps: [{ text: "typed second [paste #2]", richText: ["typed second ", paste(2, "second body")] }],
		};

		const quit = await quitDuringPreparation(
			held,
			held.session.prompt(submitted.text, { richText: submitted.richText, followUps: submitted.followUps }),
			{ reason: postmortem.Reason.SIGTERM },
		);

		expect({
			transcript: quit.transcript,
			handedBack: quit.handedBack.map(({ text, richText, followUps }) => ({ text, richText, followUps })),
		}).toEqual({ transcript: ["user: first task"], handedBack: [submitted] });
	});

	// The prompt a local command returns would start its turn only after the quit: it goes back to the host with the
	// follow-ups held while the command ran, and no request goes out.
	it.each(QUITS)(
		"hands back a command's prompt with its follow-up when $quit comes while the command runs",
		async ({ options }) => {
			const held = await holdNextPreparation({ hold: "command", commandPrompt: "the prompt /green made" });

			const quit = await quitDuringPreparation(
				held,
				held.session.prompt("/green", { followUps: ["typed second"] }),
				options,
			);

			expect({
				transcript: quit.transcript,
				handedBack: quit.handedBack.map(typed),
				requests: held.mock.calls.length,
			}).toEqual({
				transcript: ["user: first task"],
				handedBack: [{ text: "/green", followUps: ["typed second"] }],
				requests: 1,
			});
		},
	);
});
