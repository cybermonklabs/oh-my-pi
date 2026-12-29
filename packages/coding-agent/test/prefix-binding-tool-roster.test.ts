import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { createPrefixBindingModel, createUnboundModel } from "./helpers/Ucodingagen19";

function createTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

interface TestSession {
	session: AgentSession;
	contexts: Message[][];
	systemPrompts: string[][];
	promptCacheKeys: (string | undefined)[];
	rebuild: Mock<(toolNames: string[]) => Promise<string>>;
	/** Changes a non-roster prompt input (e.g. a model switch), so the next rebuild breaks the prefix anyway. */
	changePromptInputs: () => void;
}

interface SessionOptions {
	beforeAgentStartSystemPrompt?: string[];
	sessionManager?: SessionManager;
	/** Runs after a request captured its prompt, before its reply starts. */
	beforeRequest?: () => Promise<void>;
	/** Prompt-cache key inherited from the session a fork was taken from. */
	forkPromptCacheKey?: string;
	/** Digest of the operator inputs, as the SDK passes it. */
	operatorPromptDigest?: string;
}

function newSession(model: Model, options: SessionOptions = {}): TestSession {
	const read = createTool("read");
	const bash = createTool("bash");
	const toolRegistry = new Map<string, AgentTool>([
		[read.name, read],
		[bash.name, bash],
	]);
	// Each reply comes from the session's model and writes the prompt cache, as a Claude reply does, so a resumed
	// transcript has a cache entry to keep.
	const reply = { content: ["ok"], usage: { cacheWrite: 100 } };
	const mock = createMockModel({ id: model.id, provider: model.provider, responses: [reply, reply] });
	const contexts: Message[][] = [];
	const systemPrompts: string[][] = [];
	const promptCacheKeys: (string | undefined)[] = [];
	let promptInputs = "";
	const rebuilder = {
		async rebuildSystemPrompt(toolNames: string[]): Promise<string> {
			return `tools:${toolNames.join(",")}${promptInputs}`;
		},
	};
	const rebuild = vi.spyOn(rebuilder, "rebuildSystemPrompt");
	const agent = new Agent({
		getApiKey: () => "test-key",
		promptCacheKey: options.forkPromptCacheKey,
		initialState: {
			model,
			systemPrompt: ["initial"],
			tools: [read],
			// A resumed session restores the transcript before it is constructed (sdk.ts).
			messages: options.sessionManager ? options.sessionManager.buildSessionContext().messages : [],
		},
		convertToLlm,
		streamFn: async (requestModel, context, streamOptions) => {
			contexts.push([...context.messages]);
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			promptCacheKeys.push(streamOptions?.promptCacheKey);
			await options.beforeRequest?.();
			return mock.stream(requestModel, context, streamOptions);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			isUsingOAuth: () => false,
			getAvailable: () => [model],
			selectorSuppression: () => undefined,
		} as never,
		toolRegistry,
		builtInToolNames: ["read", "bash"],
		providerPromptCacheKeySource: options.forkPromptCacheKey ? "fork" : undefined,
		extensionRunner: options.beforeAgentStartSystemPrompt
			? ({
					emitBeforeAgentStart: async () => ({ systemPrompt: options.beforeAgentStartSystemPrompt }),
					emit: async () => undefined,
					hasHandlers: () => false,
				} as unknown as ExtensionRunner)
			: undefined,
		rebuildSystemPrompt: async toolNames => ({
			systemPrompt: [await rebuilder.rebuildSystemPrompt(toolNames)],
		}),
		operatorPromptDigest: options.operatorPromptDigest,
	});
	return {
		session,
		contexts,
		systemPrompts,
		promptCacheKeys,
		rebuild,
		changePromptInputs: () => {
			promptInputs = ";changed";
		},
	};
}

function providerText(messages: Message[]): string {
	return messages
		.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
		)
		.join("\n");
}

describe("prefix-bound tool roster changes", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});

	const READ = ["read"];
	const BOTH = ["read", "bash"];

	function fixture(options: SessionOptions = {}, model: Model = createPrefixBindingModel()) {
		const harness = newSession(model, options);
		sessions.push(harness.session);
		return harness;
	}

	async function firstTurn(options?: SessionOptions) {
		const harness = fixture(options);
		await roster(harness, READ);
		await harness.session.prompt("first");
		return harness;
	}

	function roster(harness: TestSession, tools = BOTH): Promise<void> {
		return harness.session.setActiveToolPresentation(tools, []);
	}

	function notices(harness: TestSession) {
		return harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
	}

	function requestText(harness: TestSession, index = 1): string {
		return providerText(harness.contexts[index]);
	}

	it.each(["user", "agent"] as const)(
		"freezes the prompt and ships one hidden notice to a %s-attributed turn",
		async attribution => {
			const harness = await firstTurn();
			const before = harness.rebuild.mock.calls.length;
			await roster(harness);
			expect(harness.rebuild).toHaveBeenCalledTimes(before);
			await harness.session.prompt("second", { attribution });
			expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
			expect(notices(harness)).toMatchObject([
				{ details: { added: ["bash"], removed: [] }, display: false, attribution: "agent" },
			]);
			expect(requestText(harness)).toContain("Now available: bash.");
			expect(requestText(harness).match(/Tool availability changed\./g)).toHaveLength(1);
		},
	);

	it.each([true, false])("rebuilds the roster before a bound turn or after an unbound one (bound=%s)", async bound => {
		const harness = fixture({}, bound ? createPrefixBindingModel() : createUnboundModel());
		await roster(harness, READ);
		if (!bound) await harness.session.prompt("first");
		await roster(harness);
		expect(harness.session.agent.state.systemPrompt).toEqual(["tools:read,bash"]);
	});

	describe("after a resume", () => {
		/** Transcript of a process that sent its first turn with `toolNames` active. */
		async function liveTranscript(
			toolNames = ["read", "bash"],
			operatorPromptDigest?: string,
		): Promise<{
			sessionManager: SessionManager;
			replyEntryId: string;
			systemPrompt: string[];
		}> {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager, operatorPromptDigest });
			await roster(live, toolNames);
			await live.session.prompt("first");
			const reply = sessionManager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("live turn persisted no reply");
			return { sessionManager, replyEntryId: reply.id, systemPrompt: live.systemPrompts[0]! };
		}

		async function resume(sessionManager: SessionManager, options: SessionOptions = {}) {
			const harness = fixture({ ...options, sessionManager });
			await roster(harness, READ);
			return harness;
		}

		it.each([undefined, "parent-cache-key"])(
			"restores the late roster before the first request (fork key=%s)",
			async forkPromptCacheKey => {
				const transcript = await liveTranscript();
				const resumed = await resume(transcript.sessionManager, { forkPromptCacheKey });
				await roster(resumed);
				await resumed.session.prompt("second");
				expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
				expect(requestText(resumed, 0)).not.toContain("Tool availability changed.");
				if (forkPromptCacheKey) expect(resumed.promptCacheKeys[0]).toBe(forkPromptCacheKey);
			},
		);

		it("keeps the prompt frozen after a resumed request when /tree returns to the restored reply", async () => {
			const transcript = await liveTranscript();
			const resumed = await resume(transcript.sessionManager);
			await resumed.session.prompt("second");
			// The restored reply is the newest again, but this process already sent its prompt.
			await resumed.session.navigateTree(transcript.replyEntryId);

			await roster(resumed);
			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(requestText(resumed, 1)).toContain("Tool availability changed.");
		});

		it("freezes a roster rebuild that finishes after the first resumed request", async () => {
			const transcript = await liveTranscript();
			const resumed = await resume(transcript.sessionManager);
			// A background roster change (e.g. an MCP refresh) starts its rebuild
			// before the first request and finishes after that request was sent.
			const rebuildGate = Promise.withResolvers<void>();
			resumed.rebuild.mockImplementationOnce(async toolNames => {
				await rebuildGate.promise;
				return `tools:${toolNames.join(",")}`;
			});
			const rosterChange = roster(resumed);
			await resumed.session.prompt("second");
			rebuildGate.resolve();
			await rosterChange;

			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(requestText(resumed, 1)).toContain("Tool availability changed.");
		});

		it("freezes a roster rebuild that commits after the first resumed request captured its prompt", async () => {
			const transcript = await liveTranscript();
			let lateRegistration: Promise<void> | undefined;
			const resumed = await resume(transcript.sessionManager, {
				// Provider setup (credentials, a Bedrock round trip) runs between the
				// prompt capture and the reply; a tool registers meanwhile.
				beforeRequest: async () => {
					lateRegistration ??= roster(resumed);
					await lateRegistration;
				},
			});
			await resumed.session.prompt("second");

			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(requestText(resumed, 1)).toContain("Tool availability changed.");
		});

		it("keeps the transcript's prompt when a tool installed since that run registers late", async () => {
			const transcript = await liveTranscript(["read"]);
			const resumed = await resume(transcript.sessionManager);
			await roster(resumed);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(requestText(resumed, 0)).toContain("Now available: bash.");
		});

		it("keeps the transcript's prompt when a late tool was frozen out mid-conversation", async () => {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager });
			await roster(live, READ);
			await live.session.prompt("first");
			await roster(live);
			await live.session.prompt("second");
			const resumed = await resume(sessionManager);
			await roster(resumed);

			await resumed.session.prompt("third");

			expect(live.systemPrompts[1]).toEqual(["tools:read"]);
			expect(resumed.systemPrompts[0]).toEqual(live.systemPrompts[1]);
		});

		it.each([
			{
				path: "a before-model-call gate stops it",
				stopBeforeDispatch: (session: AgentSession) => {
					session.agent.addBeforeModelCall(() => ({ stop: true, reason: "gated" }));
				},
			},
			{
				path: "its credential lookup fails",
				stopBeforeDispatch: (session: AgentSession) => {
					session.agent.getApiKey = () => {
						throw new Error("no credentials");
					};
				},
			},
		])(
			"keeps the transcript's prompt when a call captured a newer prompt but $path",
			async ({ stopBeforeDispatch }) => {
				const sessionManager = SessionManager.inMemory();
				const live = fixture({ sessionManager });
				await roster(live, READ);
				await live.session.prompt("first");
				// A forced refresh moves the base to a prompt no reply was produced under.
				await roster(live);
				await live.session.refreshBaseSystemPrompt();
				stopBeforeDispatch(live.session);
				await live.session.prompt("second").catch(() => undefined);
				const resumed = await resume(sessionManager);
				await roster(resumed);

				await resumed.session.prompt("third");

				expect(live.systemPrompts).toEqual([["tools:read"]]);
				expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
				expect(requestText(resumed, 0)).toContain("Now available: bash.");
			},
		);

		it("keeps the startup prompt for a transcript recorded without a prompt digest", async () => {
			const transcript = await liveTranscript();
			// Transcripts written before prompt digests were recorded hold only the messages.
			const sessionManager = SessionManager.inMemory();
			for (const entry of transcript.sessionManager.getEntries()) {
				if (entry.type !== "message") continue;
				const { message } = entry;
				if (message.role === "user" || message.role === "assistant") sessionManager.appendMessage(message);
			}
			const resumed = await resume(sessionManager);
			await roster(resumed);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
			expect(requestText(resumed, 0)).toContain("Now available: bash.");
		});

		describe("whose process builds another prompt from the same operator inputs", () => {
			const operatorPromptDigest = "operator-inputs";

			it("keeps the stored prompt through a tool that registers late", async () => {
				const transcript = await liveTranscript(["read", "bash"], operatorPromptDigest);
				const resumed = fixture({ sessionManager: transcript.sessionManager, operatorPromptDigest });
				resumed.changePromptInputs();
				await roster(resumed, ["read"]);
				await roster(resumed, ["read", "bash"]);

				await resumed.session.prompt("second");

				expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
				expect(requestText(resumed, 0)).not.toContain("Tool availability changed.");
			});

			it("sends the fresh build when a tool the stored prompt lists is gone", async () => {
				const transcript = await liveTranscript(["read", "bash"], operatorPromptDigest);
				const resumed = fixture({ sessionManager: transcript.sessionManager, operatorPromptDigest });
				await roster(resumed, ["read"]);

				await resumed.session.prompt("second");

				expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
				expect(requestText(resumed, 0)).not.toContain("Tool availability changed.");
			});
		});

		/**
		 * The release check runs in a process of its own with concurrent JIT compilation off: in a process
		 * that has warmed the session code, an optimizing-JIT plan on a background thread can keep the reply
		 * reachable, so a collection there says little about what the disposed session holds.
		 */
		async function probeRestoredReply(reference: "dropped" | "held"): Promise<boolean> {
			const child = Bun.spawn(
				[process.execPath, path.join(import.meta.dir, "fixtures/restored-reply-release-probe.ts"), reference],
				{
					cwd: path.join(import.meta.dir, "../../.."),
					env: { ...process.env, BUN_JSC_useConcurrentJIT: "0" },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			const result = JSON.parse(stdout) as { collected: boolean; transcriptEntries: number };
			expect(result.transcriptEntries).toBeGreaterThan(0);
			return result.collected;
		}

		it("releases the restored reply when disposed before its first request", async () => {
			expect(await probeRestoredReply("dropped")).toBe(true);
		}, 30_000);

		it("keeps a restored reply something else still holds (control)", async () => {
			expect(await probeRestoredReply("held")).toBe(false);
		}, 30_000);
	});

	it.each([
		{ timing: "before prompt", changed: false, override: false },
		{ timing: "before prompt", changed: true, override: false },
		{ timing: "during maintenance", changed: true, override: false },
		{ timing: "before prompt", changed: true, override: true },
		{ timing: "during maintenance", changed: true, override: true },
	])(
		"handles a roster rebuild $timing (changed=$changed, override=$override)",
		async ({ timing, changed, override }) => {
			const turnPrompt = override ? ["per-turn override prompt"] : undefined;
			const harness = await firstTurn({ beforeAgentStartSystemPrompt: turnPrompt });
			await roster(harness);
			const refresh = async () => {
				if (changed) harness.changePromptInputs();
				await harness.session.refreshBaseSystemPrompt();
			};
			if (timing === "during maintenance")
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(refresh);
			else await refresh();
			await harness.session.prompt("second");
			const hidden = !changed || override;
			expect(harness.systemPrompts[1]).toEqual(
				turnPrompt ?? (changed ? ["tools:read,bash;changed"] : harness.systemPrompts[0]),
			);
			expect(notices(harness)).toHaveLength(hidden ? 1 : 0);
			if (hidden) expect(requestText(harness)).toContain("Now available: bash.");
			else expect(requestText(harness)).not.toContain("Tool availability changed.");
		},
	);

	it.each(["direct", "follow-up"] as const)("reports the tool roster hidden by a staged %s override", async origin => {
		const override = ["private absolute override"];
		const harness = newSession(createUnboundModel(), { beforeAgentStartSystemPrompt: override });
		const { session, contexts } = harness;
		sessions.push(session);
		await session.setActiveToolPresentation(["read", "bash"], []);
		await session.refreshBaseSystemPrompt();
		expect(session.systemPrompt.join("\n")).toContain("tools:read,bash");
		if (origin === "direct") {
			await sendSessionUserInput(session, "use the available tools", { tag: "staged-roster" });
		} else {
			session.agent.followUp({
				role: "user",
				content: "use the available tools",
				tag: "staged-roster",
				timestamp: 1,
			});
			await session.agent.continue();
		}
		await session.waitForIdle();
		expect(harness.systemPrompts).toEqual([override]);
		const wire = providerText(contexts[0]);
		expect(wire.match(/Now available: bash\./g)).toHaveLength(1);
		const notice = wire.indexOf("Now available: bash.");
		const input = wire.indexOf("use the available tools");
		expect(input).toBeGreaterThanOrEqual(0);
		expect(origin === "direct" ? notice < input : notice > input).toBe(true);
	});

	it.each(["native", "tagged"] as const)("delivers a roster change during %s pre-prompt maintenance", async origin => {
		const harness = await firstTurn();

		// The tool list changes mid-maintenance (e.g. an MCP refresh landing during
		// the await). The roster notice carries no context-budget risk, so it must
		// ship this turn alongside the schema change rather than deferring — a
		// deferred notice would leave the wire tool list and stated availability out
		// of sync, the same divergence as the original bug.
		const rosterChangeDuringMaintenance = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementationOnce(async () => {
				await roster(harness);
			});

		if (origin === "tagged") {
			expect(await sendSessionUserInput(harness.session, "second", { tag: "late-roster" })).toEqual({
				handled: "prompt",
			});
		} else {
			await harness.session.prompt("second");
		}

		expect(rosterChangeDuringMaintenance).toHaveBeenCalledTimes(1);
		expect(notices(harness)).toHaveLength(1);
		expect(requestText(harness, 1)).toContain("Now available: bash.");
	});

	it("announces a frozen removal after a rebuild absorbed a pending addition", async () => {
		const harness = await firstTurn();

		await roster(harness);
		harness.changePromptInputs();
		await harness.session.refreshBaseSystemPrompt();
		await roster(harness, READ);

		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual(["tools:read,bash;changed"]);
		expect(notices(harness)).toHaveLength(1);
		expect(notices(harness)[0]).toMatchObject({
			details: { added: [], removed: ["bash"] },
		});
		expect(requestText(harness, 1)).toContain("No longer available: bash.");
	});
});
