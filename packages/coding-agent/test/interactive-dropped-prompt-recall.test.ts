/**
 * A prompt sent with the follow-up key comes back with Up with the images its chips stand for, as a
 * prompt sent with Enter does: also one queued during compaction and a skill.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { pressKey } from "./helpers/mode-terminal";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const PROMPT = "explain the build";
const IMAGE = { type: "image", mimeType: "image/png", data: "AAAA" } as const;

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
