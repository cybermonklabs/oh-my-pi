/**
 * A prompt the session drops before dispatch (Esc while its key lookup waits, a refused preflight)
 * comes back into an empty editor of the main view. Over a draft typed meanwhile, or in a worker's
 * view, the editor is left alone: a typed prompt is in the input history already, one nobody typed
 * goes there for this session only, and a status line says that it was not sent and where Up brings
 * it back. The input history keeps a prompt sent with the follow-up key with its images, and its
 * chips with their pictures.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AttachmentLoad } from "@oh-my-pi/pi-coding-agent/ui/composer/attachments";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const PROMPT = "explain the build";
const IMAGE = { type: "image", mimeType: "image/png", data: "AAAA" } as const;
const OTHER_IMAGE = { type: "image", mimeType: "image/png", data: "BBBB" } as const;
const MAIN_STATUS = "Prompt not sent. It is in the input history: empty the editor and press Up.";
const WORKER_STATUS = "Main prompt not sent. In the main view, empty the editor and press Up.";

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the request");
		await Bun.sleep(5);
	}
}

interface Turn {
	h: ModeHarness;
	model: MockModel;
}

const open: Turn[] = [];
afterEach(async () => {
	for (const { h } of open.splice(0)) await h.dispose();
});

const answered = (count: number): MockHandler[] =>
	Array.from({ length: count }, (_, i) => ({ content: [`answered ${i + 1}`] }));

async function openMode(responses: MockHandler[] = answered(4)): Promise<Turn> {
	const model = createMockModel({ responses });
	const h = await createModeHarness({
		setup: async ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		startTerminal: true,
		terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
	});
	open.push({ h, model });
	await h.mode.init({ suppressWelcomeIntro: true });
	await h.mode.renderInitialMessages({ preserveExistingChat: true });
	return { h, model };
}

/** The editor as the person sees it: its text and the images its chips stand for. */
const editor = (h: ModeHarness) => ({
	text: h.mode.composer.text(),
	images: h.mode.composer.pendingImages.map(image => image.data),
});

/** The last request's user message: its text and the image blocks it carries. */
function lastUser(model: MockModel): { text: string; images: string[] } {
	const user = model.calls.at(-1)!.context.messages.findLast(message => message.role === "user")!;
	const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
	return {
		text: content.map(part => (part.type === "text" ? part.text : "")).join(""),
		images: content.flatMap(part => (part.type === "image" ? [part.data] : [])),
	};
}

/**
 * Send {@link PROMPT} with an image by Enter, hold its key lookup, press Esc, run `meanwhile`,
 * then let the lookup go on; returns once the session dropped the prompt.
 */
async function dropAfterEsc(h: ModeHarness, meanwhile: () => unknown | Promise<unknown>): Promise<void> {
	const lookup = Promise.withResolvers<void>();
	const getApiKey = h.modelRegistry.getApiKey.bind(h.modelRegistry);
	const held = vi.spyOn(h.modelRegistry, "getApiKey").mockImplementation(async (...args) => {
		await lookup.promise;
		return getApiKey(...args);
	});
	const dropped = vi.spyOn(h.mode, "restoreDroppedPrompt");
	try {
		h.mode.composer.setText(PROMPT);
		h.mode.composer.attachImage(IMAGE);
		h.mode.composer.submit();
		await until(() => held.mock.calls.length > 0);
		pressKey(h.mode.shell, "escape");
		await meanwhile();
		lookup.resolve();
		await until(() => dropped.mock.calls.length > 0);
		await h.session.waitForIdle();
		await h.term.settle();
	} finally {
		lookup.resolve();
		held.mockRestore();
		dropped.mockRestore();
	}
}

/** Register a running worker agent beside the main session; returns its model. */
function registerWorker(h: ModeHarness): MockModel {
	const worker = createMockModel({ responses: [{ content: ["worker answered"] }] });
	const child = new AgentSession({
		agent: new Agent({
			initialState: { model: h.model, systemPrompt: ["Test"], tools: [], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: worker.stream,
		}),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: h.modelRegistry,
	});
	const registry = AgentRegistry.global();
	registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: "Main",
		session: child,
		status: "running",
	});
	const dispose = h.dispose.bind(h);
	h.dispose = async () => {
		if (h.mode.focusedAgentId) await h.mode.unfocusSession();
		registry.unregister("Worker");
		await child.dispose();
		await dispose();
	};
	return worker;
}

/** Send the editor with Enter and wait for the answer. */
async function enter({ h, model }: Turn): Promise<void> {
	const before = model.calls.length;
	h.mode.composer.submit();
	await until(() => model.calls.length === before + 1);
	await h.session.waitForIdle();
}

describe("a prompt sent with the follow-up key comes back with Up with its image", () => {
	it("sends the image again after Up", async () => {
		const turn = await openMode();
		const { h, model } = turn;
		h.mode.composer.setText(PROMPT);
		h.mode.composer.attachImage(IMAGE);
		pressKey(h.mode.shell, "ctrl+q");
		await until(() => model.calls.length === 1);
		await h.session.waitForIdle();
		expect(lastUser(model).images).toEqual([IMAGE.data]);

		pressKey(h.mode.shell, "up");
		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
		await enter(turn);
		expect(lastUser(model)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
	});

	it("sends the image again after Up, for a prompt the follow-up key queued behind a running turn", async () => {
		const running = Promise.withResolvers<void>();
		const turn = await openMode([
			async () => {
				await running.promise;
				return { content: ["first answered"] };
			},
			...answered(3),
		]);
		const { h, model } = turn;
		// The running turn comes from the session, so the follow-up is the only prompt in the history.
		const first = h.session.prompt("start the work");
		await until(() => model.calls.length === 1 && h.session.isStreaming);
		h.mode.composer.setText(PROMPT);
		h.mode.composer.attachImage(IMAGE);
		pressKey(h.mode.shell, "ctrl+q");
		await until(() => h.session.getQueuedMessages().followUp.length === 1);
		running.resolve();
		await first;
		await until(() => model.calls.some(call => JSON.stringify(call.context.messages.at(-1)).includes(PROMPT)));
		await h.session.waitForIdle();

		pressKey(h.mode.shell, "up");
		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
		await enter(turn);
		expect(lastUser(model)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
	});

	it("brings back the chip with its picture, which a new paste and two undos give back", async () => {
		const turn = await openMode();
		const { h, model } = turn;
		h.mode.composer.setText(PROMPT);
		h.mode.composer.attachImage(IMAGE);
		pressKey(h.mode.shell, "ctrl+q");
		await until(() => model.calls.length === 1);
		await h.session.waitForIdle();
		pressKey(h.mode.shell, "up");
		const chipImages = () => h.mode.composer.chips().map(chip => chip.image?.data);

		expect(chipImages()).toEqual([IMAGE.data]);
		h.mode.composer.setCursor(h.mode.composer.chips()[0]!.to);
		pressKey(h.mode.shell, "backspace");
		h.mode.composer.attachImage(OTHER_IMAGE);
		h.mode.composer.undo();
		h.mode.composer.undo();
		expect(chipImages()).toEqual([IMAGE.data]);
		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
	});

	it("brings back the image of a prompt the follow-up key sent to a worker", async () => {
		const { h } = await openMode();
		const worker = registerWorker(h);
		await h.mode.focusAgentSession("Worker");
		h.mode.composer.setText(PROMPT);
		h.mode.composer.attachImage(IMAGE);
		pressKey(h.mode.shell, "ctrl+q");
		await until(() => worker.calls.length === 1);
		pressKey(h.mode.shell, "up");

		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
	});

	it("brings back the image of a prompt the follow-up key queued during compaction", async () => {
		const { h } = await openMode();
		Object.defineProperty(h.session, "isCompacting", { get: () => true, configurable: true });
		h.mode.composer.setText(PROMPT);
		h.mode.composer.attachImage(IMAGE);
		pressKey(h.mode.shell, "ctrl+q");
		await until(() => h.mode.compactionQueuedMessages.length === 1);
		h.mode.composer.setText("");

		pressKey(h.mode.shell, "up");
		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
	});

	it("brings back the image of a skill sent with the follow-up key", async () => {
		const { h, model } = await openMode();
		const filePath = path.join(h.dir, "probe.md");
		await Bun.write(filePath, "---\nname: probe\n---\nDescribe the picture.\n");
		h.mode.skillCommands.set("skill:probe", {
			name: "probe",
			description: "",
			filePath,
			baseDir: h.dir,
			source: "test",
		});
		h.mode.composer.setText("/skill:probe look ");
		h.mode.composer.attachImage(IMAGE);
		pressKey(h.mode.shell, "ctrl+q");
		await until(() => model.calls.length === 1);
		await h.session.waitForIdle();

		pressKey(h.mode.shell, "up");
		expect(editor(h)).toEqual({ text: expect.stringContaining("/skill:probe look"), images: [IMAGE.data] });
	});
});

describe("a prompt the session drops before sending it", () => {
	it("returns to an empty editor of the main view, as before", async () => {
		const { h } = await openMode();
		await dropAfterEsc(h, () => {});

		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
		expect(transcriptText(h.mode.shell)).not.toContain("not sent");
	});

	it("leaves text typed meanwhile alone, says so, and Up brings the prompt back with its image", async () => {
		const turn = await openMode();
		const { h, model } = turn;
		await dropAfterEsc(h, () => h.mode.composer.insertText("new text"));

		expect(editor(h)).toEqual({ text: "new text", images: [] });
		expect(transcriptText(h.mode.shell)).toContain(MAIN_STATUS);
		await enter(turn);
		expect(lastUser(model)).toEqual({ text: "new text", images: [] });
		pressKey(h.mode.shell, "up");
		pressKey(h.mode.shell, "up");
		expect(editor(h)).toEqual({ text: expect.stringContaining(PROMPT), images: [IMAGE.data] });
	});

	it("keeps the reason it was refused readable beside the status line", async () => {
		const { h } = await openMode();
		h.mode.composer.setText("new text");
		h.mode.restoreDroppedPrompt({ text: PROMPT, richText: [PROMPT], reason: "Session cost cap reached" });
		await h.term.settle();

		expect(editor(h)).toEqual({ text: "new text", images: [] });
		const transcript = transcriptText(h.mode.shell);
		expect(transcript).toContain("Session cost cap reached");
		expect(transcript).toContain(MAIN_STATUS);
	});

	describe("while a worker is in view", () => {
		async function withWorker(draft: string): Promise<{ turn: Turn; worker: MockModel }> {
			const turn = await openMode();
			const { h } = turn;
			const worker = registerWorker(h);
			await dropAfterEsc(h, async () => {
				await h.mode.focusAgentSession("Worker");
				if (draft) h.mode.composer.setText(draft);
			});
			expect(h.mode.focusedAgentId).toBe("Worker");
			return { turn, worker };
		}

		it("keeps the main prompt out of the worker's empty draft and says where Up brings it back", async () => {
			const { turn } = await withWorker("");

			expect(editor(turn.h)).toEqual({ text: "", images: [] });
			expect(transcriptText(turn.h.mode.shell)).toContain(WORKER_STATUS);
		});

		it("leaves the worker's draft alone, says where Up brings the prompt back, and the worker gets its draft only", async () => {
			const { turn, worker } = await withWorker("worker draft");

			expect(editor(turn.h)).toEqual({ text: "worker draft", images: [] });
			expect(transcriptText(turn.h.mode.shell)).toContain(WORKER_STATUS);
			turn.h.mode.composer.submit();
			await until(() => worker.calls.length === 1);
			expect(lastUser(worker)).toEqual({ text: "worker draft", images: [] });
		});

		it("keeps a prompt nobody typed in the input history, where Up in the main view finds it", async () => {
			const { turn } = await withWorker("");
			const { h } = turn;
			h.mode.restoreDroppedPrompt({ text: "check CI" });
			await h.term.settle();

			expect(editor(h)).toEqual({ text: "", images: [] });
			expect(transcriptText(h.mode.shell)).toContain(WORKER_STATUS);
			await h.mode.unfocusSession();
			pressKey(h.mode.shell, "up");
			expect(h.mode.composer.text()).toBe("check CI");
		});
	});

	it("keeps a scheduled prompt it cannot give back in the input history, and says so", async () => {
		const { h } = await openMode();
		vi.spyOn(h.modelRegistry, "getApiKey").mockResolvedValue(undefined);
		const dropped = vi.spyOn(h.mode, "restoreDroppedPrompt");
		h.mode.composer.setText("new text");
		h.session.scheduledPrompts.add("scheduled check", Date.now());
		h.session.scheduledPrompts.start();
		await until(() => dropped.mock.calls.some(([prompt]) => prompt.text === "scheduled check"));
		await h.term.settle();

		expect(editor(h)).toEqual({ text: "new text", images: [] });
		expect(transcriptText(h.mode.shell)).toContain(MAIN_STATUS);
		h.mode.composer.setText("");
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe("scheduled check");
	});

	const secrets: [string, DroppedPrompt][] = [
		["the prompt", { text: "/login code-123" }],
		["a follow-up", { text: "check CI", followUps: ["/login code-123"] }],
		[
			"a follow-up with its document",
			{ text: "check CI", followUps: [{ text: "/login x", richText: ["/login x"] }] },
		],
	];
	it.each(secrets)("keeps a prompt with a secret in %s out of the input history", async (_where, dropped) => {
		const { h } = await openMode();
		h.mode.composer.addToHistory("earlier");
		h.mode.composer.setText("new text");
		h.mode.restoreDroppedPrompt(dropped);
		await h.term.settle();

		const transcript = transcriptText(h.mode.shell);
		expect(transcript).toContain("Prompt not sent.");
		expect(transcript).not.toContain("input history");
		h.mode.composer.setText("");
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe("earlier");
	});

	it("puts a prompt nobody typed first in the input history, though its text stands further back", async () => {
		const { h } = await openMode();
		for (const text of ["check CI", "other one", "newest one"]) h.mode.composer.addToHistory(text);
		h.mode.composer.setText("new text");
		h.mode.restoreDroppedPrompt({ text: "check CI" });
		await h.term.settle();

		expect(transcriptText(h.mode.shell)).toContain(MAIN_STATUS);
		h.mode.composer.setText("");
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe("check CI");
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe("newest one");
	});

	it("keeps a prompt nobody typed and its follow-ups as one entry, and one without text not at all", async () => {
		const { h } = await openMode();
		h.mode.composer.addToHistory("earlier");
		h.mode.composer.setText("new text");
		h.mode.restoreDroppedPrompt({ text: "", images: [{ ...IMAGE }] });
		await h.term.settle();
		expect(transcriptText(h.mode.shell)).not.toContain("input history");
		h.mode.restoreDroppedPrompt({
			text: "check CI",
			followUps: ["then deploy", { text: "see", richText: ["see"], images: [{ ...OTHER_IMAGE }] }],
		});
		await h.term.settle();

		expect(transcriptText(h.mode.shell)).toContain(MAIN_STATUS);
		h.mode.composer.setText("");
		pressKey(h.mode.shell, "up");
		expect(editor(h)).toEqual({
			text: expect.stringMatching(/check CI[^]*then deploy[^]*see/),
			images: [OTHER_IMAGE.data],
		});
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe("earlier");
	});

	it("keeps Up and Down on their way through the input history when a prompt nobody typed arrives", async () => {
		const { h } = await openMode();
		for (const text of ["e0", "e1", "e2"]) h.mode.composer.addToHistory(text);
		pressKey(h.mode.shell, "up");
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe("e1");
		h.mode.restoreDroppedPrompt({ text: "check CI" });
		await h.term.settle();

		const walk = (key: string) => {
			pressKey(h.mode.shell, key);
			return h.mode.composer.text();
		};
		expect([walk("down"), walk("down"), walk("down")]).toEqual(["e2", "check CI", ""]);
		expect([walk("up"), walk("up"), walk("up"), walk("up")]).toEqual(["check CI", "e2", "e1", "e0"]);
	});

	it("does not save a prompt nobody typed to the history store", async () => {
		const { h } = await openMode();
		const saved = vi.spyOn(h.mode.historyStorage!, "add");
		const retry = "curl -H 'Authorization: Bearer sk-live-123'";
		h.mode.composer.setText("new text");
		h.mode.restoreDroppedPrompt({ text: retry });
		await h.term.settle();

		expect(saved).not.toHaveBeenCalled();
		h.mode.composer.setText("");
		pressKey(h.mode.shell, "up");
		expect(h.mode.composer.text()).toBe(retry);
	});

	describe("when its key lookup fails", () => {
		/** Send the draft `write` makes ("old draft") by `key`, fail its key lookup after `typed` went into the editor. */
		async function failedLookup(
			key: "Enter" | "the follow-up key",
			typed: string,
			write: (h: ModeHarness) => void = h => h.mode.composer.setText("old draft"),
		): Promise<ModeHarness> {
			const { h } = await openMode();
			h.mode.composer.addToHistory("earlier");
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(h.modelRegistry, "getApiKey").mockImplementation(async () => {
				reached.resolve();
				await release.promise;
				return undefined;
			});
			write(h);
			if (key === "Enter") h.mode.composer.submit();
			else pressKey(h.mode.shell, "ctrl+q");
			await reached.promise;
			if (typed) h.mode.composer.setText(typed);
			release.resolve();
			await until(() => transcriptText(h.mode.shell).includes("No API key"));
			await h.session.waitForIdle();
			await h.term.settle();
			return h;
		}

		for (const key of ["Enter", "the follow-up key"] as const) {
			it(`hands a prompt sent with ${key} back to an empty editor once`, async () => {
				const h = await failedLookup(key, "");

				expect(h.mode.composer.text().match(/old draft/g)).toHaveLength(1);
				expect(transcriptText(h.mode.shell)).toContain("No API key");
			});

			it(`leaves text typed after ${key} alone and says the prompt is in the input history`, async () => {
				const h = await failedLookup(key, "new draft");

				expect(editor(h)).toEqual({ text: "new draft", images: [] });
				const transcript = transcriptText(h.mode.shell);
				expect(transcript).toContain("No API key");
				expect(transcript).toContain(MAIN_STATUS);
				h.mode.composer.setText("");
				pressKey(h.mode.shell, "up");
				expect(h.mode.composer.text()).toBe("old draft");
				pressKey(h.mode.shell, "up");
				expect(h.mode.composer.text()).toBe("earlier");
			});
		}

		it("hands a prompt sent with /queue and the follow-up key back to an empty editor once", async () => {
			const h = await failedLookup("the follow-up key", "", h => h.mode.composer.setText("/queue old draft"));

			expect(h.mode.composer.text().match(/old draft/g)).toHaveLength(1);
			expect(transcriptText(h.mode.shell)).toContain("No API key");
		});

		it("adds nothing for a typed /queue list, so Up gives the command first", async () => {
			const command = "/queue 1. first\n2. second\n3. third";
			const h = await failedLookup("the follow-up key", "new draft", h => h.mode.composer.setText(command));

			expect(editor(h)).toEqual({ text: "new draft", images: [] });
			expect(transcriptText(h.mode.shell)).toContain(MAIN_STATUS);
			h.mode.composer.setText("");
			pressKey(h.mode.shell, "up");
			expect(h.mode.composer.text()).toBe(command);
			pressKey(h.mode.shell, "up");
			expect(h.mode.composer.text()).toBe("earlier");
		});

		it("keeps one entry for an Enter prompt whose image chips are renumbered on the way", async () => {
			let sent: ReturnType<typeof editor> | undefined;
			const h = await failedLookup("Enter", "new draft", h => {
				h.mode.composer.setText("see ");
				h.mode.composer.attachImage(IMAGE);
				h.mode.composer.attachImage(OTHER_IMAGE);
				h.mode.composer.setCursor(h.mode.composer.chips()[0]!.to);
				pressKey(h.mode.shell, "backspace");
				sent = editor(h);
			});

			expect(sent?.images).toEqual([IMAGE.data, OTHER_IMAGE.data]);
			h.mode.composer.setText("");
			pressKey(h.mode.shell, "up");
			expect(editor(h)).toEqual(sent!);
			pressKey(h.mode.shell, "up");
			expect(h.mode.composer.text()).toBe("earlier");
		});
	});

	it("still sends an Enter held for an image that loads after the drop", async () => {
		const turn = await openMode();
		const { h, model } = turn;
		let loading: AttachmentLoad | undefined;
		await dropAfterEsc(h, () => {
			h.mode.composer.setText("new draft ");
			loading = h.mode.composer.beginAttachment("image");
			h.mode.composer.submit();
		});
		loading!.land(IMAGE, { w: 1, h: 1 }, undefined);
		await until(() => model.calls.length === 1);
		await h.session.waitForIdle();

		expect(lastUser(model)).toEqual({ text: expect.stringContaining("new draft"), images: [IMAGE.data] });
	});
});
