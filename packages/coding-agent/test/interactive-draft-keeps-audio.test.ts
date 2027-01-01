/**
 * A message that goes back into the editor keeps the audio recorded with it: the draft holds the audio in a
 * slot, the audio chip names that slot, and Enter sends the audio once more. Images and their links come back
 * as before. A message sent through `=>` or typed during compaction reaches the model with its audio once, and a
 * command that cannot send a recording gives it back instead of running without it.
 */
import * as path from "node:path";
import { describe, expect, it, vi } from "bun:test";
import type { AudioContent, ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { pressKey } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";
import { interactiveFixture } from "./helpers/ucodingagen25";

/** A 16 kHz mono WAV holding one silent sample. */
const AUDIO: AudioContent = {
	type: "audio",
	mimeType: "audio/wav",
	data: "UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==",
};
const OTHER_AUDIO: AudioContent = { ...AUDIO, data: `${AUDIO.data.slice(0, -4)}AQA=` };
const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
const OTHER_IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAA=" };
const PROMPT = "describe the recording";

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the editor");
		await Bun.sleep(5);
	}
}

interface Turn {
	h: ModeHarness;
	model: MockModel;
}

/** A started mode whose model answers with `responses` in order. */
async function openMode(responses: MockHandler[], sessionSettings?: Record<string, unknown>): Promise<Turn> {
	const model = createMockModel({ responses });
	const h = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		...(sessionSettings && { session: () => ({ settings: Settings.isolated(sessionSettings) }) }),
		startTerminal: true,
		terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
	});
	await h.mode.init({ suppressWelcomeIntro: true });
	await h.mode.renderInitialMessages({ preserveExistingChat: true });
	return { h, model };
}

/** The first request never gets an answer before the abort; later ones do. */
const UNANSWERED: MockHandler[] = [{ delayMs: 60_000, content: ["late"] }, { content: ["answered"] }];

/** Type `text`, attach `audio`, press Enter. */
function send(h: ModeHarness, text: string, audio?: AudioContent): void {
	h.mode.composer.setText(text);
	if (audio) h.mode.composer.attachAudio(audio);
	h.mode.composer.submit();
}

/** The audio the editor holds, and the slot each audio chip of the draft names. */
function draftAudio(h: ModeHarness): { audios: string[]; chips: number[] } {
	const { composer } = h.mode;
	return {
		audios: composer.pendingAudios.map(audio => audio.data),
		chips: composer.richText().flatMap(part => (typeof part !== "string" && part.type === "audio" ? [part.n] : [])),
	};
}

/** Press Esc and wait until the take-back or stop it started has settled. */
async function escape(h: ModeHarness): Promise<void> {
	const restore = vi.spyOn(SelectorController.prototype, "restoreUnstartedTurn");
	pressKey(h.mode.shell, "escape");
	await restore.mock.results[0]?.value;
	restore.mockRestore();
	await until(() => !h.session.isStreaming);
	await h.session.waitForIdle();
	await h.term.settle();
}

/** Press Enter on the draft as it is; the audio of the user message that this records, and of the request. */
async function enter({ h, model }: Turn): Promise<{ recorded: string[]; requested: string[] }> {
	const before = model.calls.length;
	h.mode.composer.submit();
	await until(() => model.calls.length === before + 1);
	await h.session.waitForIdle();
	const last = h.session.sessionManager
		.getBranch()
		.findLast(entry => entry.type === "message" && entry.message.role === "user");
	const message = last?.type === "message" && last.message.role === "user" ? last.message : undefined;
	const audioOf = (content: UserMessage["content"] | undefined) =>
		typeof content === "string" || !content
			? []
			: content.flatMap(part => (part.type === "audio" ? [part.data] : []));
	const request = model.calls.at(-1)!.context.messages.filter(entry => entry.role === "user");
	return {
		recorded: audioOf(message?.content),
		requested: request.flatMap(entry => audioOf(entry.content as UserMessage["content"])),
	};
}

/** The instance behind the mode's turn actions (Edit, Retry). */
async function selectorOf(h: ModeHarness): Promise<SelectorController> {
	let selector: SelectorController | undefined;
	const spy = vi.spyOn(SelectorController.prototype, "showUserMessageSelector").mockImplementation(async function (
		this: SelectorController,
	) {
		selector = this;
	});
	await h.mode.showUserMessageSelector();
	spy.mockRestore();
	return selector!;
}

describe("a prompt taken back by Esc keeps its audio", () => {
	it("returns the audio of a prompt the model has not answered, and Enter sends it once", async () => {
		const turn = await openMode(UNANSWERED);
		const { h, model } = turn;
		try {
			send(h, PROMPT, AUDIO);
			await until(() => model.calls.length === 1);
			await escape(h);

			expect(h.mode.composer.text().startsWith(PROMPT)).toBe(true);
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
			expect(await enter(turn)).toEqual({ recorded: [AUDIO.data], requested: [AUDIO.data] });
		} finally {
			await h.dispose();
		}
	});

	it("returns its audio and the audio of the person's message queued behind it, in that order", async () => {
		const turn = await openMode(UNANSWERED);
		const { h, model } = turn;
		try {
			send(h, PROMPT, AUDIO);
			await until(() => model.calls.length === 1);
			send(h, "queued prompt", OTHER_AUDIO);
			await until(() => h.session.queuedMessageCount === 1);
			await escape(h);

			expect(h.mode.composer.text()).toContain("queued prompt");
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data, OTHER_AUDIO.data], chips: [1, 2] });
			const both = [AUDIO.data, OTHER_AUDIO.data];
			expect(await enter(turn)).toEqual({ recorded: both, requested: both });
		} finally {
			await h.dispose();
		}
	});

	it("returns a queued message's audio when Esc stops the turn the ordinary way", async () => {
		const turn = await openMode(UNANSWERED);
		const { h, model } = turn;
		try {
			send(h, PROMPT);
			await until(() => model.calls.length === 1);
			send(h, "queued prompt", AUDIO);
			await until(() => h.session.queuedMessageCount === 1);
			// As when the turn already answered or other work goes on: no take-back.
			vi.spyOn(h.mode, "restoreUnstartedTurn").mockReturnValue(false);
			await escape(h);

			expect(h.mode.composer.text()).toStartWith("queued prompt");
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
			expect(await enter(turn)).toEqual({ recorded: [AUDIO.data], requested: [AUDIO.data] });
		} finally {
			await h.dispose();
		}
	});
});

describe("a queued message taken back keeps its audio", () => {
	it("returns the audio with Alt+Up, and Enter sends it once after the turn ends", async () => {
		const gate = Promise.withResolvers<void>();
		const first: MockHandler = async () => {
			await gate.promise;
			return { content: ["first answer"] };
		};
		const turn = await openMode([first, { content: ["answered"] }]);
		const { h, model } = turn;
		try {
			send(h, PROMPT);
			await until(() => model.calls.length === 1);
			send(h, "queued prompt", AUDIO);
			await until(() => h.session.queuedMessageCount === 1);
			pressKey(h.mode.shell, "alt+up");

			expect(h.session.queuedMessageCount).toBe(0);
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
			gate.resolve();
			await h.session.waitForIdle();
			expect(await enter(turn)).toEqual({ recorded: [AUDIO.data], requested: [AUDIO.data] });
		} finally {
			gate.resolve();
			await h.dispose();
		}
	});
});

describe("a recorded prompt taken back keeps its audio", () => {
	it("returns the audio with Edit on an answered turn, and Enter sends it once", async () => {
		const turn = await openMode([{ content: ["answered"] }, { content: ["again"] }]);
		const { h, model } = turn;
		try {
			send(h, PROMPT, AUDIO);
			await until(() => model.calls.length === 1);
			await h.session.waitForIdle();
			const prompt = h.session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			const at = prompt?.type === "message" ? prompt.message.timestamp : 0;
			await (await selectorOf(h)).runTurnAction("edit", { role: "user", at });

			expect(h.mode.composer.text().startsWith(PROMPT)).toBe(true);
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
			expect(await enter(turn)).toEqual({ recorded: [AUDIO.data], requested: [AUDIO.data] });
		} finally {
			await h.dispose();
		}
	});

	it("returns the audio with Edit before the prompt reached the session", async () => {
		const { h } = await openMode([{ content: ["answered"] }]);
		try {
			const submission = h.mode.startPendingSubmission({
				text: PROMPT,
				richText: [PROMPT, " ", { type: "audio", n: 1 }],
				audios: [AUDIO],
			});
			await (await selectorOf(h)).runTurnAction("edit", { role: "user", at: submission.submittedAt! }, submission);

			expect(h.mode.composer.text().startsWith(PROMPT)).toBe(true);
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
		} finally {
			await h.dispose();
		}
	});
});

describe("a prompt that never reached the session keeps its audio", () => {
	it("returns a cancelled submission's audio ahead of audio attached since Enter", async () => {
		const turn = await openMode([{ content: ["answered"] }]);
		const { h } = turn;
		try {
			h.mode.startPendingSubmission({
				text: PROMPT,
				richText: [PROMPT, " ", { type: "audio", n: 1 }],
				audios: [AUDIO],
			});
			h.mode.composer.setText("added ");
			h.mode.composer.attachAudio(OTHER_AUDIO);
			expect(h.mode.cancelPendingSubmission()).toBe(true);

			expect(h.mode.composer.text()).toContain("added");
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data, OTHER_AUDIO.data], chips: [1, 2] });
			expect(await enter(turn)).toEqual({
				recorded: [AUDIO.data, OTHER_AUDIO.data],
				requested: [AUDIO.data, OTHER_AUDIO.data],
			});
		} finally {
			await h.dispose();
		}
	});

	it("returns the audio of a prompt the session refuses over its cost cap", async () => {
		const { h, model } = await openMode([{ content: ["answered"] }], { "session.maxCost": 1 });
		try {
			h.session.costGate.record(1.2);
			send(h, PROMPT, AUDIO);
			await until(() => h.mode.composer.text().startsWith(PROMPT));

			expect(model.calls).toHaveLength(0);
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
		} finally {
			await h.dispose();
		}
	});

	it("returns the audio of a dropped prompt's unsent follow-ups after its own", async () => {
		const { h } = await openMode([{ content: ["answered"] }]);
		try {
			h.mode.restoreDroppedPrompt({
				text: PROMPT,
				richText: [PROMPT, " ", { type: "audio", n: 1 }],
				audios: [AUDIO],
				followUps: [
					{ text: "then this", richText: ["then this ", { type: "audio", n: 1 }], audios: [OTHER_AUDIO] },
				],
			});

			expect(h.mode.composer.text()).toContain("then this");
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data, OTHER_AUDIO.data], chips: [1, 2] });
		} finally {
			await h.dispose();
		}
	});

	it("returns a dropped prompt's audio ahead of the audio of a draft typed meanwhile", async () => {
		const turn = await openMode([{ content: ["answered"] }]);
		const { h } = turn;
		try {
			h.mode.composer.setText("typed meanwhile ");
			h.mode.composer.attachAudio(OTHER_AUDIO);
			h.mode.restoreDroppedPrompt({
				text: PROMPT,
				richText: [PROMPT, " ", { type: "audio", n: 1 }],
				audios: [AUDIO],
			});

			expect(h.mode.composer.text().startsWith(PROMPT)).toBe(true);
			expect(h.mode.composer.text()).toContain("typed meanwhile");
			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data, OTHER_AUDIO.data], chips: [1, 2] });
			const both = [AUDIO.data, OTHER_AUDIO.data];
			expect(await enter(turn)).toEqual({ recorded: both, requested: both });
		} finally {
			await h.dispose();
		}
	});
});

describe("images and their links come back as before", () => {
	it("keeps the draft's image and its link first, the queued message's image after it", async () => {
		const gate = Promise.withResolvers<void>();
		const first: MockHandler = async () => {
			await gate.promise;
			return { content: ["first answer"] };
		};
		const { h, model } = await openMode([first]);
		try {
			send(h, PROMPT);
			await until(() => model.calls.length === 1);
			h.mode.composer.setText("queued prompt ");
			h.mode.composer.attachImage(OTHER_IMAGE);
			h.mode.composer.submit();
			await until(() => h.session.queuedMessageCount === 1);
			h.mode.composer.setText("typed since ");
			h.mode.composer.attachImage(IMAGE, { link: "/tmp/typed.png" });
			pressKey(h.mode.shell, "alt+up");

			const { composer } = h.mode;
			expect(composer.pendingImages.map(image => image.data)).toEqual([IMAGE.data, OTHER_IMAGE.data]);
			expect(composer.pendingImageLinks).toEqual(["/tmp/typed.png", undefined]);
			const chips = composer
				.richText()
				.flatMap(part => (typeof part !== "string" && part.type === "image" ? [part.n] : []));
			expect(chips).toEqual([2, 1]);
			expect(composer.pendingAudios).toEqual([]);
		} finally {
			gate.resolve();
			await h.dispose();
		}
	});
});

describe("the rewind page keeps a picked prompt's audio", () => {
	const fixture = interactiveFixture("pi-draft-audio-rewind-");

	it("returns the audio of the prompt it drops", async () => {
		const manager = fixture.session.sessionManager;
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "go " }, AUDIO],
			richText: ["go ", { type: "audio", n: 1 }],
			timestamp: 1,
		});
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		await using ui = await nativeShell(fixture.mode.shell);
		await fixture.mode.showUserMessageSelector();
		ui.type("\x1b[A");
		ui.type("\r");
		await until(() => fixture.mode.composer.text().startsWith("go"));

		const { composer } = fixture.mode;
		expect(composer.pendingAudios.map(audio => audio.data)).toEqual([AUDIO.data]);
		expect(
			composer.richText().flatMap(part => (typeof part !== "string" && part.type === "audio" ? [part.n] : [])),
		).toEqual([1]);
	});
});

/** The audio and images of every user message in the model's latest request. */
function lastRequest(model: MockModel): { audios: string[]; images: string[] } {
	const users = model.calls.at(-1)!.context.messages.filter(entry => entry.role === "user");
	const parts = users.flatMap(entry => {
		const content = entry.content as UserMessage["content"];
		return typeof content === "string" ? [] : content;
	});
	return {
		audios: parts.flatMap(part => (part.type === "audio" ? [part.data] : [])),
		images: parts.flatMap(part => (part.type === "image" ? [part.data] : [])),
	};
}

/** Type `text`, attach `attachment`, press Enter. */
function sendWith(h: ModeHarness, text: string, attachment: AudioContent | ImageContent): void {
	h.mode.composer.setText(text);
	if (attachment.type === "audio") h.mode.composer.attachAudio(attachment);
	else h.mode.composer.attachImage(attachment);
	h.mode.composer.submit();
}

/** Send `text` with `attachment` through `=>` while a turn runs; the request that delivers it once the turn ends. */
async function queueBehindTurn(attachment: AudioContent | ImageContent) {
	const gate = Promise.withResolvers<void>();
	const first: MockHandler = async () => {
		await gate.promise;
		return { content: ["first answer"] };
	};
	const { h, model } = await openMode([first, { content: ["answered"] }]);
	try {
		send(h, "start");
		await until(() => model.calls.length === 1);
		sendWith(h, `=> ${PROMPT} `, attachment);
		await until(() => h.session.queuedMessageCount === 1);
		gate.resolve();
		await until(() => model.calls.length === 2);
		await h.session.waitForIdle();
		return lastRequest(model);
	} finally {
		gate.resolve();
		await h.dispose();
	}
}

/** Send `text` with `attachment` while the session compacts; the request that delivers it once compaction ends. */
async function queueBehindCompaction(attachment: AudioContent | ImageContent) {
	const { h, model } = await openMode([{ content: ["answered"] }]);
	try {
		Object.defineProperty(h.session, "isCompacting", { configurable: true, get: () => true });
		sendWith(h, `${PROMPT} `, attachment);
		await until(() => h.mode.compactionQueuedMessages.length === 1);
		Reflect.deleteProperty(h.session, "isCompacting");
		await h.mode.flushCompactionQueue();
		await until(() => model.calls.length === 1);
		await h.session.waitForIdle();
		return lastRequest(model);
	} finally {
		await h.dispose();
	}
}

describe("a message sent through a queue reaches the model with its audio", () => {
	it("sends a `=>` message's audio once when the turn it waited behind ends", async () => {
		expect(await queueBehindTurn(AUDIO)).toEqual({ audios: [AUDIO.data], images: [] });
	});

	it("sends a `=>` message's audio once when nothing runs", async () => {
		const { h, model } = await openMode([{ content: ["answered"] }]);
		try {
			send(h, `=> ${PROMPT} `, AUDIO);
			await until(() => model.calls.length === 1);
			await h.session.waitForIdle();
			expect(lastRequest(model)).toEqual({ audios: [AUDIO.data], images: [] });
		} finally {
			await h.dispose();
		}
	});

	it("returns a `=>` message with its audio to the editor when the session refuses to queue it", async () => {
		const gate = Promise.withResolvers<void>();
		const first: MockHandler = async () => {
			await gate.promise;
			return { content: ["first answer"] };
		};
		const { h, model } = await openMode([first]);
		try {
			send(h, "start");
			await until(() => model.calls.length === 1);
			const refuse = vi.spyOn(h.session, "followUp").mockRejectedValue(new Error("refused"));
			send(h, `=> ${PROMPT} `, AUDIO);
			await until(() => refuse.mock.calls.length === 1 && h.mode.composer.text().includes(PROMPT));
			refuse.mockRestore();

			expect(draftAudio(h)).toEqual({ audios: [AUDIO.data], chips: [1] });
		} finally {
			gate.resolve();
			await h.dispose();
		}
	});

	it("sends the audio of a message typed during compaction once when compaction ends", async () => {
		expect(await queueBehindCompaction(AUDIO)).toEqual({ audios: [AUDIO.data], images: [] });
	});
});

describe("images on the same queues arrive as before", () => {
	it("sends a `=>` message's image and a message's image typed during compaction once", async () => {
		expect(await queueBehindTurn(IMAGE)).toEqual({ audios: [], images: [IMAGE.data] });
		expect(await queueBehindCompaction(IMAGE)).toEqual({ audios: [], images: [IMAGE.data] });
	});
});

/** Register `/skill:probe`, a skill whose file says what it does. */
async function addSkill(h: ModeHarness): Promise<void> {
	const filePath = path.join(h.dir, "probe.md");
	await Bun.write(filePath, "---\nname: probe\n---\nSay what you hear.\n");
	h.mode.skillCommands.set("skill:probe", {
		name: "probe",
		description: "",
		filePath,
		baseDir: h.dir,
		source: "test",
	});
}

/** Press Enter on `text` with `audio`; what the model, the compaction queue, the editor and the status line got. */
async function submitCommand({ h, model }: Turn, text: string, audio?: AudioContent) {
	const warn = vi.spyOn(h.mode, "showWarning");
	send(h, text, audio);
	await until(
		() => model.calls.length > 0 || h.mode.compactionQueuedMessages.length > 0 || h.mode.composer.text() !== "",
	);
	await h.session.waitForIdle();
	const warnings = warn.mock.calls.map(([message]) => message);
	warn.mockRestore();
	return {
		sent: model.calls.length + h.mode.compactionQueuedMessages.length,
		draft: h.mode.composer.text(),
		...draftAudio(h),
		warnings,
	};
}

describe("a command that cannot send a recording gives it back", () => {
	/** Nothing sent or queued; the draft as shown keeps its recording; the status line names the command. */
	const refused = (shown: RegExp, command: string) => ({
		sent: 0,
		draft: expect.stringMatching(shown),
		audios: [AUDIO.data],
		chips: [1],
		warnings: [`${command} takes text only; remove the recording to run it`],
	});

	it.each([
		["a skill", "/skill:probe listen ", /^\S* ?probe listen /, "/skill:probe", false],
		["`/queue`", "/queue listen ", /^\/queue listen /, "/queue", false],
		["a skill behind `=>`", "=> /skill:probe listen ", /^=> \S* ?probe listen /, "/skill:probe", false],
		["a skill typed during compaction", "/skill:probe listen ", /^\S* ?probe listen /, "/skill:probe", true],
	])("refuses %s with a recording at Enter and keeps the draft", async (_, text, shown, command, compacting) => {
		const turn = await openMode([{ content: ["answered"] }]);
		try {
			await addSkill(turn.h);
			if (compacting) Object.defineProperty(turn.h.session, "isCompacting", { configurable: true, get: () => true });
			expect(await submitCommand(turn, text, AUDIO)).toEqual(refused(shown, command));
		} finally {
			await turn.h.dispose();
		}
	});

	it.each([
		["a skill", "/skill:probe listen"],
		["`/queue`", "/queue listen"],
	])("runs %s without a recording as before", async (_, text) => {
		const turn = await openMode([{ content: ["answered"] }]);
		try {
			await addSkill(turn.h);
			const outcome = await submitCommand(turn, text);
			expect(outcome).toMatchObject({ sent: 1, audios: [], warnings: [] });
		} finally {
			await turn.h.dispose();
		}
	});

	it("sends the recording with the prompt `/force` passes on, as before", async () => {
		const turn = await openMode([{ content: ["answered"] }]);
		try {
			// The harness starts no tools; the session takes the forced one as a real session would.
			vi.spyOn(turn.h.session, "setForcedToolChoice").mockImplementation(() => {});
			expect(await submitCommand(turn, "/force:read listen ", AUDIO)).toMatchObject({ sent: 1, warnings: [] });
			expect(lastRequest(turn.model)).toEqual({ audios: [AUDIO.data], images: [] });
		} finally {
			await turn.h.dispose();
		}
	});
});
