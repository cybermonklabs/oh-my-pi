/**
 * Esc on a turn the model has not answered yet (no text, no reasoning, no tool call) withdraws
 * the turn instead of leaving an empty reply: the prompt goes back into the composer and the
 * branch no longer carries it, so resending cannot duplicate it. What the person types or attaches
 * while that happens stays behind the prompt. Only when nothing else goes on: a message the stop
 * records (input an extension or another agent queued), a pending aside, a job the session owns, a
 * `!` command or a result waiting for delivery keeps the turn, stopped the ordinary way, and
 * reaches the model once.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const PROMPT = "explain the build";

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the escape restore");
		await Bun.sleep(5);
	}
}

interface Turn {
	h: ModeHarness;
	model: MockModel;
}

/**
 * A mode whose request after `earlier` answered ones never answers (the abort cancels it) and whose later
 * ones do; `files` go in its cwd, with `jobs` the session is the main agent, the owner of that
 * manager's jobs, and `extension` is loaded into its extension runner.
 */
async function openMode(
	options: {
		files?: Record<string, string>;
		jobs?: AsyncJobManager;
		earlier?: number;
		extension?: ExtensionFactory;
	} = {},
): Promise<Turn> {
	const answered = (count: number) => Array.from({ length: count }, (_, i) => ({ content: [`answered ${i + 1}`] }));
	const model = createMockModel({
		responses: [...answered(options.earlier ?? 0), { delayMs: 60_000, content: ["late"] }, ...answered(4)],
	});
	const jobs = options.jobs;
	const runtime = new ExtensionRuntime();
	const extension =
		options.extension &&
		(await loadExtensionFromFactory(options.extension, process.cwd(), new EventBus(), runtime, "test-extension"));
	const h = await createModeHarness({
		setup: async ({ dir, authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
			for (const [name, text] of Object.entries(options.files ?? {})) await Bun.write(path.join(dir, name), text);
		},
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		session: ({ dir, modelRegistry, sessionManager }) => ({
			...(jobs && { agentId: MAIN_AGENT_ID, asyncJobManager: jobs }),
			...(extension && {
				extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
			}),
		}),
		startTerminal: true,
		terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
	});
	await h.mode.init({ suppressWelcomeIntro: true });
	// As startup does: until the first render, the replay draws an idle message, not its events.
	await h.mode.renderInitialMessages({ preserveExistingChat: true });
	return { h, model };
}

/** Send `prompt` and wait until its request is out; the model does not answer it. */
async function submitUnanswered({ h, model }: Turn, prompt = PROMPT): Promise<void> {
	const before = model.calls.length;
	h.mode.composer.setText(prompt);
	h.mode.composer.submit();
	await until(() => model.calls.length === before + 1);
}

async function unansweredTurn(prompt = PROMPT, files: Record<string, string> = {}): Promise<Turn> {
	const turn = await openMode({ files });
	await submitUnanswered(turn, prompt);
	return turn;
}

/**
 * Press Esc on the unanswered turn and wait until the take-back or the stop it starts has settled.
 * True when Esc tried the take-back; false when it made the ordinary stop at once.
 */
async function escape(h: ModeHarness): Promise<boolean> {
	const restore = vi.spyOn(SelectorController.prototype, "restoreUnstartedTurn");
	pressKey(h.mode.shell, "escape");
	const tried = restore.mock.calls.length > 0;
	await restore.mock.results[0]?.value;
	restore.mockRestore();
	await until(() => !h.session.isStreaming);
	await h.session.waitForIdle();
	await h.term.settle();
	return tried;
}

/** Send `text` as the next prompt and return the request it made, serialized. */
async function nextRequest(h: ModeHarness, model: MockModel, text = "next prompt"): Promise<string> {
	const before = model.calls.length;
	h.mode.composer.setText(text);
	h.mode.composer.submit();
	await until(() => model.calls.length === before + 1);
	await h.session.waitForIdle();
	return JSON.stringify(model.calls.at(-1)!.context.messages);
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

/** The branch's user turns as `role: text`, custom messages as `custom/type: text`. */
function branchMessages(h: ModeHarness): string[] {
	return h.session.sessionManager.getBranch().flatMap(entry => {
		if (entry.type === "custom_message") return [`custom/${entry.customType}: ${String(entry.content)}`];
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join("");
		return [`user: ${text}`];
	});
}

/** The stop kept the turn: the prompt and the message stay, once each, and the editor gets nothing back. */
async function expectKept(h: ModeHarness, model: MockModel, line: string, text: string): Promise<void> {
	expect(model.calls).toHaveLength(1);
	expect(h.mode.composer.text()).toBe("");
	expect(branchMessages(h)).toEqual([`user: ${PROMPT}`, line]);
	expect(occurrences(transcriptText(h.mode.shell), text)).toBe(1);
	const request = await nextRequest(h, model);
	expect(occurrences(request, text)).toBe(1);
	expect(occurrences(request, PROMPT)).toBe(1);
	expect(occurrences(request, "next prompt")).toBe(1);
}

describe("Esc before the model answers", () => {
	it("withdraws the turn and returns its prompt to the editor", async () => {
		// The first token never arrives: the request sits in the mock's delay until the abort.
		const model = createMockModel({ responses: [{ delayMs: 60_000, content: ["late"] }] });
		const h = await createModeHarness({
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
			startTerminal: true,
			terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
		});
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			h.mode.composer.setText(PROMPT);
			h.mode.composer.submit();
			await until(() => model.calls.length === 1);

			pressKey(h.mode.shell, "escape");
			await until(() => h.mode.composer.text() === PROMPT);
			await h.term.settle();

			expect(h.mode.composer.text()).toBe(PROMPT);
			const branch = h.session.sessionManager.getBranch();
			expect(branch.some(entry => entry.type === "message" && entry.message.role === "user")).toBe(false);
			expect(transcriptText(h.mode.shell)).not.toContain(PROMPT);
		} finally {
			await h.dispose();
		}
	});

	for (const context of ["kept", "compacted"] as const) {
		it(`stops only the approval turn after a silently aborted plan proposal (${context} context)`, async () => {
			const model = createMockModel({
				responses: [{ content: ["finished work"] }, { delayMs: 60_000, content: ["late"] }],
			});
			const h = await createModeHarness({
				setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
				agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
				startTerminal: true,
				terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
			});
			try {
				await h.mode.init({ suppressWelcomeIntro: true });
				await h.session.prompt(PROMPT);
				await h.session.waitForIdle();
				const proposal = createAssistantMessage("");
				proposal.content = [];
				proposal.stopReason = "aborted";
				h.session.sessionManager.appendMessage(proposal);
				// Compaction leaves the typed prompt on the branch but not in the model's context.
				if (context === "kept") h.session.agent.appendMessage(proposal);
				else h.session.agent.replaceMessages([]);
				const before = h.session.sessionManager.getBranch().map(entry => entry.id);

				const approval = h.session.prompt("Plan approved", { synthetic: true });
				await until(() => model.calls.length === 2);
				pressKey(h.mode.shell, "escape");
				await approval;
				await h.session.waitForIdle();
				await h.term.settle();

				const after = h.session.sessionManager.getBranch().map(entry => entry.id);
				expect(after.slice(0, before.length)).toEqual(before);
				expect(h.mode.composer.text()).toBe("");
			} finally {
				await h.dispose();
			}
		});
	}

	it("leaves a turn that already reasoned to the ordinary abort", async () => {
		const h = await createModeHarness({});
		try {
			h.session.agent.state.isStreaming = true;
			h.session.agent.state.messages.push({ role: "user", content: "keep going", timestamp: Date.now() });
			const assistant = createAssistantMessage("");
			assistant.content = [{ type: "thinking", thinking: "weighing the options" }];
			h.session.agent.state.messages.push(assistant);

			expect(h.mode.restoreUnstartedTurn()).toBe(false);
		} finally {
			await h.dispose();
		}
	});
});

describe("Esc before the model answers, with a message waiting behind the prompt", () => {
	it("keeps input an extension forwarded with a tag, and sends it with the next request", async () => {
		const { h, model } = await unansweredTurn();
		try {
			expect(await sendSessionUserInput(h.session, "forwarded message", { tag: "bridge-msg-1" })).toEqual({
				handled: "prompt",
			});
			expect(await escape(h)).toBe(false);

			const tagged = h.session.sessionManager
				.getBranch()
				.filter(e => e.type === "message" && e.message.role === "user" && e.message.tag === "bridge-msg-1");
			expect(tagged).toHaveLength(1);
			await expectKept(h, model, "user: forwarded message", "forwarded message");
		} finally {
			await h.dispose();
		}
	});

	it("keeps a visible message another agent queued, and sends it with the next request", async () => {
		const { h, model } = await unansweredTurn();
		try {
			await h.session.sendCustomMessage(
				{ customType: "peer-card", content: "note from a peer", display: true, attribution: "agent" },
				{ deliverAs: "steer" },
			);
			expect(await escape(h)).toBe(false);

			await expectKept(h, model, "custom/peer-card: note from a peer", "note from a peer");
		} finally {
			await h.dispose();
		}
	});

	it("keeps a message an extension queued for the next turn, and sends it with the next request", async () => {
		const { h, model } = await unansweredTurn();
		try {
			await h.session.sendCustomMessage(
				{ customType: "ext-context", content: "context for the next turn", display: true, attribution: "agent" },
				{ deliverAs: "nextTurn" },
			);
			expect(await escape(h)).toBe(false);

			expect(h.mode.composer.text()).toBe("");
			const request = await nextRequest(h, model);
			expect(occurrences(request, "context for the next turn")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps a message that arrives as the run stops, and sends it with the next request", async () => {
		const { h, model } = await unansweredTurn();
		try {
			// A listener of the stopped run's end sends a card: it lands after the stop began, before the rewind.
			let sends = 0;
			h.session.subscribe(event => {
				if (event.type !== "agent_end" || sends++ > 0) return;
				void h.session.sendCustomMessage(
					{ customType: "peer-card", content: "card as the run stopped", display: true, attribution: "agent" },
					{ deliverAs: "steer" },
				);
			});
			expect(await escape(h)).toBe(true);

			expect(sends).toBe(1);
			await expectKept(h, model, "custom/peer-card: card as the run stopped", "card as the run stopped");
		} finally {
			await h.dispose();
		}
	});

	it("returns the person's own queued message to the editor with the prompt", async () => {
		const { h, model } = await unansweredTurn();
		try {
			h.mode.composer.setText("typed while waiting");
			h.mode.composer.submit();
			await until(() => h.session.queuedMessageCount === 1);
			expect(await escape(h)).toBe(true);

			expect(h.mode.composer.text()).toBe(`${PROMPT}\ntyped while waiting`);
			expect(branchMessages(h)).toEqual([]);
			expect(transcriptText(h.mode.shell)).not.toContain(PROMPT);
			expect(model.calls).toHaveLength(1);
		} finally {
			await h.dispose();
		}
	});

	it("withdraws a turn whose own request put entries after the prompt", async () => {
		const prompt = `${PROMPT} in @notes.md`;
		const { h, model } = await unansweredTurn(prompt, { "notes.md": "the notes body" });
		try {
			const roles = h.session.sessionManager
				.getBranch()
				.flatMap(e => (e.type === "message" ? [e.message.role] : []));
			expect(roles).toEqual(["user", "fileMention"]);
			expect(await escape(h)).toBe(true);

			expect(h.mode.composer.text()).toBe(prompt);
			expect(h.session.sessionManager.getBranch().filter(e => e.type === "message")).toEqual([]);
			const request = await nextRequest(h, model, prompt);
			expect(occurrences(request, PROMPT)).toBe(1);
			expect(occurrences(request, "the notes body")).toBe(1);
		} finally {
			await h.dispose();
		}
	});
});

/** Run `body` on a mode whose session owns the jobs of a real manager; `gate` holds a job open until resolved. */
async function withJobs(
	earlier: number,
	body: (turn: Turn, jobs: AsyncJobManager, gate: PromiseWithResolvers<string>) => Promise<void>,
): Promise<void> {
	const jobs = new AsyncJobManager({});
	const gate = Promise.withResolvers<string>();
	const turn = await openMode({ jobs, earlier });
	try {
		await body(turn, jobs, gate);
	} finally {
		gate.resolve("done");
		await turn.h.dispose();
		jobs.cancelAll();
		await jobs.dispose();
	}
}

const onBranch = (h: ModeHarness, text: string): boolean =>
	JSON.stringify(h.session.sessionManager.getBranch()).includes(text);

/** How many `!` results on the live branch carry `output`. */
const bashResults = (h: ModeHarness, output: string): number =>
	h.session.sessionManager
		.getBranch()
		.filter(e => e.type === "message" && e.message.role === "bashExecution" && JSON.stringify(e).includes(output))
		.length;

describe("Esc before the model answers, with work of the session still going on", () => {
	it("leaves a running background job alone; its result reaches a later request once", () =>
		withJobs(0, async (turn, jobs, gate) => {
			const { h, model } = turn;
			const jobId = jobs.register("bash", "sleep 150", async () => await gate.promise, { ownerId: MAIN_AGENT_ID });
			await submitUnanswered(turn);
			expect(await escape(h)).toBe(false);

			expect(jobs.getJob(jobId)?.status).toBe("running");
			expect(h.mode.composer.text()).toBe("");
			gate.resolve("job output 42");
			await until(() => onBranch(h, "job output 42"));
			await h.session.waitForIdle();
			const request = await nextRequest(h, model);
			expect(occurrences(request, "job output 42")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		}));

	it("keeps a finished job's result that waits for delivery; it reaches a request once", () =>
		withJobs(0, async (turn, jobs, gate) => {
			const { h, model } = turn;
			jobs.register("bash", "sleep 150", async () => await gate.promise, { ownerId: MAIN_AGENT_ID });
			await submitUnanswered(turn);
			gate.resolve("job output 7");
			await until(() => h.session.yieldQueue.hasDeliverable("async-result"));
			expect(await escape(h)).toBe(false);

			expect(h.mode.composer.text()).toBe("");
			await until(() => onBranch(h, "job output 7"));
			await h.session.waitForIdle();
			const request = await nextRequest(h, model);
			expect(occurrences(request, "job output 7")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		}));

	it("still takes the prompt back after a job delivered in an earlier turn, and keeps that job's row", () =>
		withJobs(1, async (turn, jobs) => {
			const { h, model } = turn;
			const jobId = jobs.register("bash", "date -u", async () => "job output 9", { ownerId: MAIN_AGENT_ID });
			// The result wakes a turn of its own, answered before the prompt is sent.
			await until(() => model.calls.length === 1 && onBranch(h, "job output 9"));
			await h.session.waitForIdle();
			await submitUnanswered(turn);
			expect(await escape(h)).toBe(true);

			expect(h.mode.composer.text()).toBe(PROMPT);
			expect(branchMessages(h)).not.toContain(`user: ${PROMPT}`);
			expect(jobs.getJob(jobId)?.status).toBe("completed");
			expect(jobs.getJob(jobId)?.resultText).toContain("job output 9");
		}));

	it("keeps a service's notice that waits for delivery; it reaches a request once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			h.session.queueServiceNotify({
				lines: ["ERROR service notice"],
				omitted: 0,
				stopped: false,
				id: "web",
				type: "service",
				pattern: "ERROR",
				owner: h.session.sessionManager.getSessionId(),
				running: () => true,
			});
			expect(await escape(h)).toBe(false);

			expect(h.mode.composer.text()).toBe("");
			await until(() => onBranch(h, "ERROR service notice"));
			await h.session.waitForIdle();
			const request = await nextRequest(h, model);
			expect(occurrences(request, "ERROR service notice")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps the result of a `!` command that ended while the turn waited; it reaches a request once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			// The output differs from the command text, so only the result can match it.
			h.mode.composer.setText("!printf 'bang-%s-%s' ended 41");
			pressKey(h.mode.shell, "enter");
			await until(() => h.session.hasPendingBashMessages && !h.session.isBashRunning);
			const tried = await escape(h);

			expect(h.mode.composer.text()).toBe("");
			const request = await nextRequest(h, model);
			expect(bashResults(h, "bang-ended-41")).toBe(1);
			expect(occurrences(request, "bang-ended-41")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
			expect(tried).toBe(false);
		} finally {
			await h.dispose();
		}
	});

	it("keeps the row of a `!` command still running at the press, which the stop cancels; it reaches a request once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			h.mode.composer.setText("!sleep 30 && printf 'bang-%s' running-53");
			pressKey(h.mode.shell, "enter");
			await until(() => h.session.isBashRunning);
			const tried = await escape(h);
			await until(() => !h.session.isBashRunning);

			expect(h.mode.composer.text()).toBe("");
			const request = await nextRequest(h, model);
			expect(bashResults(h, "running-53")).toBe(1);
			expect(occurrences(request, "running-53")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
			expect(tried).toBe(false);
		} finally {
			await h.dispose();
		}
	});
});

const aside = (content: string) => ({
	customType: "peer-aside",
	content,
	display: true,
	attribution: "agent" as const,
});

/** Run `send` once, right after the stop signal, while the stopped run still streams its unwind. */
function duringUnwind(h: ModeHarness, send: () => Promise<unknown>): () => boolean {
	const agent = h.session.agent;
	const abort = agent.abort.bind(agent);
	let sent = false;
	vi.spyOn(agent, "abort").mockImplementation((...args: Parameters<typeof agent.abort>) => {
		const result = abort(...args);
		if (!sent) {
			sent = true;
			void send();
		}
		return result;
	});
	return () => sent;
}

describe("Esc before the model answers, with an aside or a message arriving", () => {
	it("keeps a pending aside; the turn it asks for carries it once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			await h.session.sendCustomMessage(aside("aside from a peer"), { deliverAs: "aside", triggerTurn: true });
			expect(await escape(h)).toBe(false);

			expect(h.mode.composer.text()).toBe("");
			await until(() => model.calls.length === 2);
			await h.session.waitForIdle();
			const request = JSON.stringify(model.calls[1]!.context.messages);
			expect(occurrences(request, "aside from a peer")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
			expect(occurrences(await nextRequest(h, model), "aside from a peer")).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps a pending aside and input queued behind it; each reaches the model once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			await h.session.sendCustomMessage(aside("aside from a peer"), { deliverAs: "aside", triggerTurn: true });
			expect(await sendSessionUserInput(h.session, "forwarded message", { tag: "bridge-msg-2" })).toEqual({
				handled: "prompt",
			});
			expect(await escape(h)).toBe(false);

			expect(h.mode.composer.text()).toBe("");
			await until(() => model.calls.length >= 2);
			await h.session.waitForIdle();
			expect(occurrences(JSON.stringify(model.calls[1]!.context.messages), "aside from a peer")).toBe(1);
			const request = await nextRequest(h, model);
			expect(occurrences(request, "aside from a peer")).toBe(1);
			expect(occurrences(request, "forwarded message")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps an aside that arrives as the run stops; the turn it asks for carries it once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			let sent = false;
			h.session.subscribe(event => {
				if (event.type !== "agent_end" || sent) return;
				sent = true;
				void h.session.sendCustomMessage(aside("aside as the run stopped"), {
					deliverAs: "aside",
					triggerTurn: true,
				});
			});
			expect(await escape(h)).toBe(true);

			expect(sent).toBe(true);
			expect(h.mode.composer.text()).toBe("");
			await until(() => model.calls.length === 2);
			await h.session.waitForIdle();
			const request = await nextRequest(h, model);
			expect(occurrences(request, "aside as the run stopped")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps an aside sent while the stopped run unwinds; the turn it asks for carries it once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			const sent = duringUnwind(h, () =>
				h.session.sendCustomMessage(aside("aside while the run unwinds"), {
					deliverAs: "aside",
					triggerTurn: true,
				}),
			);
			expect(await escape(h)).toBe(true);

			expect(sent()).toBe(true);
			expect(h.mode.composer.text()).toBe("");
			await until(() => model.calls.length === 2);
			await h.session.waitForIdle();
			const request = await nextRequest(h, model);
			expect(occurrences(request, "aside while the run unwinds")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps a message queued while the stopped run unwinds, and delivers it once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			const sent = duringUnwind(h, () =>
				h.session.sendCustomMessage(
					{ customType: "peer-card", content: "card while the run unwinds", display: true, attribution: "agent" },
					{ deliverAs: "steer" },
				),
			);
			expect(await escape(h)).toBe(true);

			expect(sent()).toBe(true);
			expect(h.mode.composer.text()).toBe("");
			const request = await nextRequest(h, model);
			expect(occurrences(request, "card while the run unwinds")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});

	it("keeps a message the person sends while the stopped run unwinds, and delivers it once", async () => {
		const { h, model } = await unansweredTurn();
		try {
			const sent = duringUnwind(h, () => h.session.steer("sent while it unwinds"));
			expect(await escape(h)).toBe(true);

			expect(sent()).toBe(true);
			await until(() => onBranch(h, "sent while it unwinds"));
			await h.session.waitForIdle();
			const request = await nextRequest(h, model);
			expect(occurrences(request, "sent while it unwinds")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(1);
		} finally {
			await h.dispose();
		}
	});
});

const IMAGE = { type: "image", mimeType: "image/png", data: "AAAA" } as const;

describe("Esc before the model answers, with the editor changed while the prompt comes back", () => {
	it("keeps text typed while the stopped run unwinds, behind the prompt", async () => {
		const { h } = await unansweredTurn();
		try {
			const typed = duringUnwind(h, async () => h.mode.composer.insertText("typed during the stop"));
			expect(await escape(h)).toBe(true);

			expect(typed()).toBe(true);
			expect(h.mode.composer.text()).toBe(`${PROMPT}\ntyped during the stop`);
		} finally {
			await h.dispose();
		}
	});

	it("keeps text typed while the transcript is drawn again, behind the prompt", async () => {
		const { h } = await unansweredTurn();
		try {
			const render = h.mode.renderInitialMessages.bind(h.mode);
			let renders = 0;
			vi.spyOn(h.mode, "renderInitialMessages").mockImplementation(async (...args) => {
				if (renders++ === 0) h.mode.composer.insertText("typed during the redraw");
				return render(...args);
			});
			expect(await escape(h)).toBe(true);

			expect(renders).toBeGreaterThan(0);
			expect(h.mode.composer.text()).toBe(`${PROMPT}\ntyped during the redraw`);
		} finally {
			await h.dispose();
		}
	});

	it("keeps an image attached while the branch moves, behind the prompt", async () => {
		const { h } = await unansweredTurn();
		try {
			const navigate = h.session.navigateTree.bind(h.session);
			let attached = false;
			vi.spyOn(h.session, "navigateTree").mockImplementation((...args) => {
				if (!attached) h.mode.composer.attachImage(IMAGE);
				attached = true;
				return navigate(...args);
			});
			expect(await escape(h)).toBe(true);

			expect(attached).toBe(true);
			expect(h.mode.composer.text().startsWith(PROMPT)).toBe(true);
			expect(h.mode.composer.pendingImages).toHaveLength(1);
		} finally {
			await h.dispose();
		}
	});

	it("leaves typed text as it is when no prompt comes back", async () => {
		const { h } = await unansweredTurn();
		try {
			const navigate = h.session.navigateTree.bind(h.session);
			vi.spyOn(h.session, "navigateTree").mockImplementation(async (...args) => ({
				...(await navigate(...args)),
				editorText: undefined,
				editorRichText: undefined,
				editorImages: undefined,
			}));
			const typed = duringUnwind(h, async () => h.mode.composer.insertText("typed during the stop"));
			expect(await escape(h)).toBe(true);

			expect(typed()).toBe(true);
			expect(h.mode.composer.text()).toBe("typed during the stop");
		} finally {
			await h.dispose();
		}
	});

	it("sends text submitted while the transcript is drawn again once, and returns the prompt", async () => {
		const { h, model } = await unansweredTurn();
		try {
			const render = h.mode.renderInitialMessages.bind(h.mode);
			let renders = 0;
			vi.spyOn(h.mode, "renderInitialMessages").mockImplementation(async (...args) => {
				if (renders++ === 0) {
					h.mode.composer.setText("sent during the redraw");
					h.mode.composer.submit();
				}
				return render(...args);
			});
			expect(await escape(h)).toBe(true);
			await until(() => model.calls.length === 2);
			await h.session.waitForIdle();

			expect(h.mode.composer.text()).toBe(PROMPT);
			const request = JSON.stringify(model.calls[1]!.context.messages);
			expect(occurrences(request, "sent during the redraw")).toBe(1);
			expect(occurrences(request, PROMPT)).toBe(0);
		} finally {
			await h.dispose();
		}
	});
});

describe("Esc before the model answers, with a message arriving while an extension prepares the move", () => {
	it("keeps a message that arrives during the tree hook, and delivers it once", async () => {
		const opened = Promise.withResolvers<ModeHarness["session"]>();
		let sending: Promise<unknown> | undefined;
		const turn = await openMode({
			extension: pi => {
				pi.on("session_before_tree", async () => {
					const session = await opened.promise;
					sending ??= session.sendCustomMessage(
						{
							customType: "peer-card",
							content: "card during the tree hook",
							display: true,
							attribution: "agent",
						},
						{ deliverAs: "steer" },
					);
					// The card is recorded while the hook holds the move.
					await sending;
				});
			},
		});
		const { h, model } = turn;
		opened.resolve(h.session);
		try {
			await submitUnanswered(turn);
			expect(await escape(h)).toBe(true);
			await sending;

			expect(sending).toBeDefined();
			await expectKept(h, model, "custom/peer-card: card during the tree hook", "card during the tree hook");
		} finally {
			await h.dispose();
		}
	});
});

describe("Esc before the prompt reaches the branch, with new text in the editor", () => {
	it("puts the dropped prompt in front of text typed while it waited", async () => {
		const { h } = await openMode();
		try {
			// The prompt's setup waits on its key lookup; Esc drops it there, before the branch has it.
			const lookup = Promise.withResolvers<void>();
			const getApiKey = h.modelRegistry.getApiKey.bind(h.modelRegistry);
			const held = vi.spyOn(h.modelRegistry, "getApiKey").mockImplementation(async (...args) => {
				await lookup.promise;
				return getApiKey(...args);
			});
			const dropped = vi.spyOn(h.mode, "restoreDroppedPrompt");
			h.mode.composer.setText(PROMPT);
			h.mode.composer.submit();
			await until(() => held.mock.calls.length > 0);
			h.mode.composer.insertText("typed while it waits");
			pressKey(h.mode.shell, "escape");
			lookup.resolve();
			await until(() => dropped.mock.calls.length > 0);
			await h.session.waitForIdle();

			expect(h.mode.composer.text()).toBe(`${PROMPT}\ntyped while it waits`);
			expect(branchMessages(h)).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("puts a dropped prompt and its image in front of the text and image typed meanwhile", async () => {
		const { h } = await openMode();
		try {
			h.mode.composer.insertText("typed while it waits");
			h.mode.composer.attachImage(IMAGE);
			h.mode.restoreDroppedPrompt({ text: PROMPT, images: [{ ...IMAGE, data: "BBBB" }] });

			expect(h.mode.composer.text().startsWith(`${PROMPT}\ntyped while it waits`)).toBe(true);
			expect(h.mode.composer.pendingImages.map(image => image.data)).toEqual(["BBBB", "AAAA"]);
		} finally {
			await h.dispose();
		}
	});

	it("puts a dropped prompt and its follow-ups in front of the text typed meanwhile", async () => {
		const { h } = await openMode();
		try {
			h.mode.composer.insertText("typed while it waits");
			h.mode.restoreDroppedPrompt({ text: PROMPT, followUps: ["first follow-up", "second follow-up"] });

			const text = h.mode.composer.text();
			const order = [PROMPT, "first follow-up", "second follow-up", "\ntyped while it waits"].map(part => {
				expect(occurrences(text, part)).toBe(1);
				return text.indexOf(part);
			});
			expect(order).toEqual(order.toSorted((a, b) => a - b));
			expect(text.endsWith("\ntyped while it waits")).toBe(true);
		} finally {
			await h.dispose();
		}
	});
});
