import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildSkillPromptMessage, renderSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { dispatchRpcSkillPrompt, tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	type RpcSkillCommandSession,
	resolveRpcSkillInvocation,
	runRpcSkillCommand,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-skill-invocation";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import {
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { removeWithRetries, Snowflake, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createDropTestSession, startLater, WAIT_MS } from "./helpers/rpc-prompt-drop";

afterEach(() => {
	vi.restoreAllMocks();
});

const skillPromptBuilder = {
	buildUserSkillPrompt: buildSkillPromptMessage,
	renderUserSkillPrompt: (skill, input, body) => renderSkillPromptMessage(skill, input, body),
} satisfies Pick<RpcSkillCommandSession, "buildUserSkillPrompt" | "renderUserSkillPrompt">;

describe("tryRunRpcSkillCommand", () => {
	test("dispatches registered /skill commands as skill prompt messages", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		let options:
			| { streamingBehavior?: "steer" | "followUp" | "aside"; queueChipText?: string; origin?: "outside" | "inside" }
			| undefined;

		const handled = await tryRunRpcSkillCommand(
			{
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage(nextMessage: typeof message, nextOptions?: typeof options) {
					message = nextMessage;
					options = nextOptions;
					return true;
				},
			},
			"/skill:reviewer focus on risks",
		);

		expect(handled).toEqual({ agentInvoked: true });
		expect(message?.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(message?.content).toContain("Review the supplied code carefully.");
		expect(message?.content).toContain(`[Skill directory: ${dir}]`);
		expect(message?.content).toContain("focus on risks");
		expect(message?.display).toBe(true);
		expect(message?.attribution).toBe("user");
		expect(options).toEqual({
			streamingBehavior: "steer",
			queueChipText: "/skill:reviewer focus on risks",
			origin: "outside",
		});

		await removeWithRetries(dir);
	});

	test("honors the RPC prompt streaming behavior for registered /skill commands", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let options: { streamingBehavior?: "steer" | "followUp" | "aside"; origin?: "outside" | "inside" } | undefined;
		try {
			const handled = await tryRunRpcSkillCommand(
				{
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage(nextMessage, nextOptions) {
						expect(nextMessage.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
						options = nextOptions;
						return true;
					},
				},
				"/skill:reviewer wait for the current turn",
				"followUp",
			);

			expect(handled).toEqual({ agentInvoked: true });
			expect(options?.streamingBehavior).toBe("followUp");
			// An RPC client's `/skill:` command is input from outside the session: it ends a cyber-policy hold.
			expect(options?.origin).toBe("outside");
		} finally {
			await removeWithRetries(dir);
		}
	});

	test("preserves attached images in skill prompt messages", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		const image = { type: "image" as const, data: "fake-png", mimeType: "image/png" };

		try {
			const handled = await tryRunRpcSkillCommand(
				{
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage(nextMessage) {
						message = nextMessage;
						return true;
					},
				},
				"/skill:reviewer inspect screenshot",
				"steer",
				[image],
			);

			expect(handled).toEqual({ agentInvoked: true });
			expect(message?.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
			expect(Array.isArray(message?.content)).toBe(true);
			expect(message?.content).toEqual([
				{ type: "text", text: expect.stringContaining("Review the supplied code carefully.") },
				image,
			]);
		} finally {
			await removeWithRetries(dir);
		}
	});

	test("ignores unknown skill commands so normal prompt handling can continue", async () => {
		const handled = await tryRunRpcSkillCommand(
			{
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [],
				async promptCustomMessage() {
					throw new Error("should not dispatch unknown skills");
				},
			},
			"/skill:missing",
		);

		expect(handled).toBe(false);
	});

	test("does not steal builtin slash-command arguments that mention registered skills", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		let dispatched = false;
		try {
			const handled = await tryRunRpcSkillCommand(
				{
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage() {
						dispatched = true;
						return true;
					},
				},
				"/compact /skill:reviewer",
			);

			expect(handled).toBe(false);
			expect(dispatched).toBe(false);
		} finally {
			await removeWithRetries(dir);
		}
	});
});

async function settleUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(1);
	}
	if (!condition()) throw new Error("condition not met while settling");
}

/** Prompt-result plumbing for an idle session that discards frames. */
function promptResultsFor(id: string) {
	const results = new RpcPromptResults(
		{ isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0, hasPendingAsyncWork: () => false },
		() => {},
	);
	return { ticket: results.begin(id), results };
}

describe("dispatchRpcSkillPrompt", () => {
	test("answers the prompt command once admitted, before the skill dispatch completes", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(
			skillPath,
			"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code carefully.\n",
		);

		const dispatchGate = Promise.withResolvers<void>();
		let promptCustomMessageCalls = 0;
		let origin: string | undefined;
		const result = await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-1"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage(_message, options) {
					promptCustomMessageCalls += 1;
					origin = options?.origin;
					options?.onPromptAdmitted?.();
					await dispatchGate.promise;
					return true;
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});

		// The answer waits for admission (onPromptAdmitted, above) but not for the
		// rest of the dispatch pipeline: with the gate still closed, awaiting the
		// pipeline (usage preflight, compaction, provider calls) would hang this
		// call forever — it returns once admitted regardless.
		expect(result).toEqual({ agentInvoked: true });

		dispatchGate.resolve();
		await settleUntil(() => promptCustomMessageCalls === 1);
		expect(promptCustomMessageCalls).toBe(1);
		// An RPC client's `/skill:` command is input from outside the session: it ends a cyber-policy hold.
		expect(origin).toBe("outside");

		await removeWithRetries(dir);
	});

	test("does not answer before admission, unlike the pre-fix immediate ack", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		const admissionGate = Promise.withResolvers<void>();
		const promptCustomMessageCalled = Promise.withResolvers<void>();
		let settled = false;
		const resultPromise = dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-1b"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage(_message, options) {
					promptCustomMessageCalled.resolve();
					await admissionGate.promise;
					options?.onPromptAdmitted?.();
					return true;
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});
		void resultPromise.then(() => {
			settled = true;
		});

		// Wait past the real SKILL.md read (I/O, not just a microtask) so the
		// dispatch pipeline has actually reached admission, then flush pending
		// microtasks: resultPromise is still blocked on admissionGate, which
		// only resolve() below can release.
		await promptCustomMessageCalled.promise;
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(settled).toBe(false);

		admissionGate.resolve();
		expect(await resultPromise).toEqual({ agentInvoked: true });

		await removeWithRetries(dir);
	});

	test("returns null for non-skill messages", async () => {
		const result = await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-2"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [],
				async promptCustomMessage() {
					return true;
				},
			},
			message: "just a normal prompt",
			streamingBehavior: undefined,
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});
		expect(result).toBeNull();
	});

	test("a late dispatch failure surfaces through onError, not the answer", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		const errors: Error[] = [];
		await dispatchRpcSkillPrompt({
			...promptResultsFor("cmd-3"),
			session: {
				...skillPromptBuilder,
				skillsSettings: { enableSkillCommands: true },
				skills: [
					{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
				],
				async promptCustomMessage() {
					throw new Error("dispatch pipeline exploded");
				},
			},
			message: "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: error => errors.push(error),
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});

		await settleUntil(() => errors.length === 1);
		expect(errors.map(error => error.message)).toEqual(["dispatch pipeline exploded"]);

		await removeWithRetries(dir);
	});

	test("rejects before answering when the skill file cannot be read", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const missingSkillPath = path.join(dir, "SKILL.md");

		let promptCustomMessageCalls = 0;
		await expect(
			dispatchRpcSkillPrompt({
				...promptResultsFor("cmd-4"),
				session: {
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: missingSkillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage() {
						promptCustomMessageCalls += 1;
						return true;
					},
				},
				message: "/skill:reviewer go",
				streamingBehavior: undefined,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			}),
		).rejects.toThrow();
		expect(promptCustomMessageCalls).toBe(0);

		await removeWithRetries(dir);
	});

	test.each([
		{ name: "reports aborted when a real skill prompt is dropped during turn setup", withImage: false },
		{ name: "reports aborted when a real skill prompt is dropped during image preparation", withImage: true },
	])(
		"$name",
		async ({ withImage }) => {
			await using dir = await TempDir.create("@omp-rpc-skill-drop-");
			const skillPath = path.join(dir.path(), "SKILL.md");
			await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");
			await using harness = createDropTestSession([
				async () => {
					await laterTurn.wait();
					return { content: ["Later"] };
				},
			]);
			const { session, modelRegistry, mock: model } = harness;
			const laterTurn = harness.hold();
			const hold = harness.hold();
			if (withImage) {
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
					if (images?.length) await hold.wait();
					return images;
				});
			} else {
				const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
				vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async (...args) => {
					await hold.wait();
					return getApiKey(...args);
				});
			}
			const frames: object[] = [];
			const reported = Promise.withResolvers<void>();
			const results = new RpcPromptResults(session, frame => {
				frames.push(frame);
				reported.resolve();
			});
			harness.onDispose(session.subscribe(event => results.observe(event)));
			const response = dispatchRpcSkillPrompt({
				ticket: results.begin("cmd"),
				results,
				session: {
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir.path(),
							source: "project",
						},
					],
					promptCustomMessage: session.promptCustomMessage.bind(session),
				},
				message: "/skill:reviewer go",
				streamingBehavior: undefined,
				images: withImage ? [{ type: "image", data: "fake-png", mimeType: "image/png" }] : undefined,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			}).then(data => {
				frames.push({ type: "response", id: "cmd", data });
			});
			await withTimeout(hold.reached, WAIT_MS, "Skill did not reach the hold");
			if (withImage) {
				expect(frames).toEqual([]);
			} else {
				await withTimeout(response, WAIT_MS, "Skill was not admitted before turn setup");
			}
			await withTimeout(session.abort({ reason: USER_INTERRUPT_LABEL }), WAIT_MS, "Abort did not finish");
			const later = await startLater(session);
			hold.release();
			await withTimeout(response, WAIT_MS, "No skill command response after the drop");
			laterTurn.release();
			await withTimeout(later.done, WAIT_MS, "Q did not finish");
			await withTimeout(reported.promise, WAIT_MS, "No skill prompt_result");
			const flushed = Promise.withResolvers<void>();
			setImmediate(flushed.resolve);
			await withTimeout(flushed.promise, WAIT_MS, "Result did not flush");

			expect(model.calls).toHaveLength(1);
			expect(frames).toEqual([
				{ type: "response", id: "cmd", data: { agentInvoked: true } },
				expect.objectContaining({ type: "prompt_result", id: "cmd", agentInvoked: true, status: "aborted" }),
			]);
		},
		45_000,
	);

	test("forwards attached images to promptCustomMessage", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		let message: Pick<CustomMessage, "attribution" | "content" | "customType" | "details" | "display"> | undefined;
		const image = { type: "image" as const, data: "fake-png", mimeType: "image/png" };

		try {
			const result = await dispatchRpcSkillPrompt({
				...promptResultsFor("cmd-img"),
				session: {
					...skillPromptBuilder,
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: dir,
							source: "project",
						},
					],
					async promptCustomMessage(nextMessage, options) {
						message = nextMessage;
						options?.onPromptAdmitted?.();
						return true;
					},
				},
				message: "/skill:reviewer go",
				streamingBehavior: undefined,
				onError: () => {},
				extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
				images: [image],
			});

			expect(result).toEqual({ agentInvoked: true });
			expect(Array.isArray(message?.content)).toBe(true);
			expect(message?.content).toEqual([{ type: "text", text: expect.stringContaining("Body.") }, image]);
		} finally {
			await removeWithRetries(dir);
		}
	});
});

describe("runRpcSkillCommand", () => {
	test("passes onPromptQueued to promptCustomMessage", async () => {
		// A regression leaves a queued skill prompt untracked: when the host takes it back, it never reports.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
		const skillPath = path.join(dir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nBody.\n");

		let options: { onPromptQueued?: unknown } | undefined;
		const session: RpcSkillCommandSession = {
			...skillPromptBuilder,
			skillsSettings: { enableSkillCommands: true },
			skills: [
				{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" },
			],
			async promptCustomMessage(_message, nextOptions) {
				options = nextOptions;
				return true;
			},
		};
		try {
			const invocation = resolveRpcSkillInvocation(session, "/skill:reviewer go");
			const onPromptQueued = () => {};
			await runRpcSkillCommand(session, invocation!, { streamingBehavior: "followUp", onPromptQueued });
			expect(options?.onPromptQueued).toBe(onPromptQueued);
		} finally {
			await removeWithRetries(dir);
		}
	});
});
