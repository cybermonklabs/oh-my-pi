import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

function createPrefixBindingModel(): Model<"anthropic-messages"> {
	return buildModel({
		id: "claude-fable-5-1",
		name: "Claude Fable 5.1",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
}

function createModel(): Model<"openai-responses"> {
	return buildModel({
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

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

function newSession(
	model: Model,
	options: {
		beforeAgentStartSystemPrompt?: string[];
		sessionManager?: SessionManager;
		/** Runs after a request captured its prompt, before its reply starts. */
		beforeRequest?: () => Promise<void>;
		/** Prompt-cache key inherited from the session a fork was taken from. */
		forkPromptCacheKey?: string;
		/** Digest of the operator's prompt inputs, as `createAgentSession` passes it. */
		operatorPromptDigest?: string;
	} = {},
): TestSession {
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
			selectorSuppression: () => undefined,
			// No cooldown runs: a run's route, prepared and committed through the commit point, holds until none ends.
			earliestCooldownEnd: () => Number.POSITIVE_INFINITY,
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

	it("freezes the prompt after a prefix-bound turn", async () => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");
		const promptBeforeRosterChange = [...harness.session.agent.state.systemPrompt];
		const rebuildsBeforeRosterChange = harness.rebuild.mock.calls.length;

		await harness.session.setActiveToolPresentation(["read", "bash"], []);

		expect(harness.rebuild).toHaveBeenCalledTimes(rebuildsBeforeRosterChange);
		expect(harness.session.agent.state.systemPrompt).toEqual(promptBeforeRosterChange);
	});

	// Subagent task prompts are direct user-role prompts attributed to the parent agent.
	for (const attribution of ["user", "agent"] as const) {
		it(`delivers one hidden roster notice with the next ${attribution}-attributed prompt`, async () => {
			const harness = newSession(createPrefixBindingModel());
			sessions.push(harness.session);
			await harness.session.setActiveToolPresentation(["read"], []);
			await harness.session.prompt("first");
			await harness.session.setActiveToolPresentation(["read", "bash"], []);

			await harness.session.prompt("second", { attribution });

			const notices = harness.session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-roster-notice",
			);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatchObject({
				details: { added: ["bash"], removed: [] },
				display: false,
				attribution: "agent",
			});
			const secondRequest = providerText(harness.contexts[1]);
			expect(secondRequest).toContain("Tool availability changed.");
			expect(secondRequest).toContain("Now available: bash.");
			expect(secondRequest.match(/Tool availability changed\./g)).toHaveLength(1);
		});
	}

	it("rebuilds a prefix-bound prompt when the roster changes before the first turn", async () => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		const rebuildsBeforeRosterChange = harness.rebuild.mock.calls.length;

		await harness.session.setActiveToolPresentation(["read", "bash"], []);

		expect(harness.rebuild).toHaveBeenCalledTimes(rebuildsBeforeRosterChange + 1);
		expect(harness.session.agent.state.systemPrompt).toEqual(["tools:read,bash"]);
	});

	describe("after a resume", () => {
		/** A transcript a live session writes to storage, for a later process to resume. */
		interface StoredTranscript {
			storage: MemorySessionStorage;
			sessionManager: SessionManager;
		}

		function storedTranscript(): StoredTranscript {
			const storage = new MemorySessionStorage();
			const sessionManager = SessionManager.create("/cwd", "/sessions", storage, { suppressBreadcrumb: true });
			return { storage, sessionManager };
		}

		/**
		 * Resumes the transcript `live` wrote, as a new process does: once `live` has ended, through a manager of
		 * its own opened from the stored file (`createAgentSession` takes one manager per session, and a session's
		 * commit point serves only its own).
		 */
		async function resume(transcript: StoredTranscript, live: AgentSession): Promise<SessionManager> {
			const file = transcript.sessionManager.getSessionFile();
			if (!file) throw new Error("the live session stored no transcript");
			await live.dispose();
			return SessionManager.open(file, "/sessions", transcript.storage, { suppressBreadcrumb: true });
		}

		/** Transcript of a process that sent its first turn with `toolNames` active, opened for a resume. */
		async function liveTranscript(
			toolNames = ["read", "bash"],
			operatorPromptDigest?: string,
		): Promise<{
			sessionManager: SessionManager;
			replyEntryId: string;
			systemPrompt: string[];
		}> {
			const transcript = storedTranscript();
			const { sessionManager } = transcript;
			const live = newSession(createPrefixBindingModel(), { sessionManager, operatorPromptDigest });
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(toolNames, []);
			await live.session.prompt("first");
			const reply = sessionManager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("live turn persisted no reply");
			return {
				sessionManager: await resume(transcript, live.session),
				replyEntryId: reply.id,
				systemPrompt: live.systemPrompts[0]!,
			};
		}

		it("sends the first request with the prompt the transcript was sent with when a tool registers late", async () => {
			const transcript = await liveTranscript();
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
			sessions.push(resumed.session);
			// The new process builds its startup prompt before a lazily registered
			// tool (an extension or MCP server) joins, then that tool registers
			// before the first request.
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(providerText(resumed.contexts[0])).not.toContain("Tool availability changed.");
		});

		it("keeps a fork's inherited prompt-cache key when the late rebuild restores the transcript's prompt", async () => {
			const transcript = await liveTranscript();
			const resumed = newSession(createPrefixBindingModel(), {
				sessionManager: transcript.sessionManager,
				forkPromptCacheKey: "parent-cache-key",
			});
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(resumed.promptCacheKeys[0]).toBe("parent-cache-key");
		});

		it("keeps the prompt frozen after a resumed request when /tree returns to the restored reply", async () => {
			const transcript = await liveTranscript();
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.prompt("second");
			// The restored reply is the newest again, but this process already sent its prompt.
			await resumed.session.navigateTree(transcript.replyEntryId);

			await resumed.session.setActiveToolPresentation(["read", "bash"], []);
			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(providerText(resumed.contexts[1])).toContain("Tool availability changed.");
		});

		it("freezes a roster rebuild that finishes after the first resumed request", async () => {
			const transcript = await liveTranscript();
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			// A background roster change (e.g. an MCP refresh) starts its rebuild
			// before the first request and finishes after that request was sent.
			const rebuildGate = Promise.withResolvers<void>();
			resumed.rebuild.mockImplementationOnce(async toolNames => {
				await rebuildGate.promise;
				return `tools:${toolNames.join(",")}`;
			});
			const rosterChange = resumed.session.setActiveToolPresentation(["read", "bash"], []);
			await resumed.session.prompt("second");
			rebuildGate.resolve();
			await rosterChange;

			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(providerText(resumed.contexts[1])).toContain("Tool availability changed.");
		});

		it("freezes a roster rebuild that commits after the first resumed request captured its prompt", async () => {
			const transcript = await liveTranscript();
			let lateRegistration: Promise<void> | undefined;
			const resumed = newSession(createPrefixBindingModel(), {
				sessionManager: transcript.sessionManager,
				// Provider setup (credentials, a Bedrock round trip) runs between the
				// prompt capture and the reply; a tool registers meanwhile.
				beforeRequest: async () => {
					lateRegistration ??= resumed.session.setActiveToolPresentation(["read", "bash"], []);
					await lateRegistration;
				},
			});
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.prompt("second");

			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(providerText(resumed.contexts[1])).toContain("Tool availability changed.");
		});

		it("keeps the transcript's prompt when a tool installed since that run registers late", async () => {
			const transcript = await liveTranscript(["read"]);
			const resumed = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
		});

		it("keeps the transcript's prompt when a late tool was frozen out mid-conversation", async () => {
			const transcript = storedTranscript();
			const live = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
			sessions.push(live.session);
			await live.session.setActiveToolPresentation(["read"], []);
			await live.session.prompt("first");
			await live.session.setActiveToolPresentation(["read", "bash"], []);
			await live.session.prompt("second");
			const resumed = newSession(createPrefixBindingModel(), {
				sessionManager: await resume(transcript, live.session),
			});
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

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
				const transcript = storedTranscript();
				const live = newSession(createPrefixBindingModel(), { sessionManager: transcript.sessionManager });
				sessions.push(live.session);
				await live.session.setActiveToolPresentation(["read"], []);
				await live.session.prompt("first");
				// A forced refresh moves the base to a prompt no reply was produced under.
				await live.session.setActiveToolPresentation(["read", "bash"], []);
				await live.session.refreshBaseSystemPrompt();
				stopBeforeDispatch(live.session);
				await live.session.prompt("second").catch(() => undefined);
				const resumed = newSession(createPrefixBindingModel(), {
					sessionManager: await resume(transcript, live.session),
				});
				sessions.push(resumed.session);
				await resumed.session.setActiveToolPresentation(["read"], []);
				await resumed.session.setActiveToolPresentation(["read", "bash"], []);

				await resumed.session.prompt("third");

				expect(live.systemPrompts).toEqual([["tools:read"]]);
				expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
				expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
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
			const resumed = newSession(createPrefixBindingModel(), { sessionManager });
			sessions.push(resumed.session);
			await resumed.session.setActiveToolPresentation(["read"], []);
			await resumed.session.setActiveToolPresentation(["read", "bash"], []);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
			expect(providerText(resumed.contexts[0])).toContain("Now available: bash.");
		});

		describe("whose process builds another prompt from the same operator inputs", () => {
			const operatorPromptDigest = "operator-inputs";

			it("keeps the transcript's stored prompt through a tool that registers late", async () => {
				const transcript = await liveTranscript(["read", "bash"], operatorPromptDigest);
				const resumed = newSession(createPrefixBindingModel(), {
					sessionManager: transcript.sessionManager,
					operatorPromptDigest,
				});
				sessions.push(resumed.session);
				// A skill description or context file renders otherwise in this process.
				resumed.changePromptInputs();
				await resumed.session.setActiveToolPresentation(["read"], []);
				await resumed.session.setActiveToolPresentation(["read", "bash"], []);

				await resumed.session.prompt("second");

				expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
				expect(providerText(resumed.contexts[0])).not.toContain("Tool availability changed.");
			});

			it("sends this process's own build at the first request when a tool the stored prompt lists is gone", async () => {
				const transcript = await liveTranscript(["read", "bash"], operatorPromptDigest);
				const resumed = newSession(createPrefixBindingModel(), {
					sessionManager: transcript.sessionManager,
					operatorPromptDigest,
				});
				sessions.push(resumed.session);
				await resumed.session.setActiveToolPresentation(["read"], []);

				await resumed.session.prompt("second");

				// The first request declares other tools than the transcript's last one, so it reads none of the cache
				// entry the stored prompt was kept for: this process's own build goes out, with nothing to announce.
				expect(resumed.systemPrompts[0]).toEqual(["tools:read"]);
				expect(providerText(resumed.contexts[0])).not.toContain("Tool availability changed.");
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

	it("keeps rebuilding roster changes for models without prefix binding", async () => {
		const harness = newSession(createModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");
		const rebuildsBeforeRosterChange = harness.rebuild.mock.calls.length;

		await harness.session.setActiveToolPresentation(["read", "bash"], []);

		expect(harness.rebuild).toHaveBeenCalledTimes(rebuildsBeforeRosterChange + 1);
		expect(harness.session.agent.state.systemPrompt).toEqual(["tools:read,bash"]);
	});

	it("drops a pending roster notice once the base prompt is rebuilt afterward", async () => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		// A prefix-bound roster change freezes the prompt and queues a hidden delta.
		await harness.session.setActiveToolPresentation(["read", "bash"], []);
		// A later full rebuild that changes the prompt anyway (e.g. the model-cycle
		// round trip's syncAfterModelChange) re-renders the complete roster,
		// subsuming the queued delta.
		harness.changePromptInputs();
		await harness.session.refreshBaseSystemPrompt();

		await harness.session.prompt("second");

		const notices = harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
		expect(notices).toHaveLength(0);
		const secondRequest = providerText(harness.contexts[1]);
		expect(secondRequest).not.toContain("Tool availability changed.");
		expect(harness.session.agent.state.systemPrompt).toEqual(["tools:read,bash;changed"]);
	});

	it("keeps a pending roster change out of the prompt across a rebuild that changes nothing else", async () => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		await harness.session.setActiveToolPresentation(["read", "bash"], []);
		// e.g. a body-only skill update: re-rendering the bound roster reproduces the prompt.
		await harness.session.refreshBaseSystemPrompt();

		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
		expect(providerText(harness.contexts[1])).toContain("Now available: bash.");
	});

	it("does not ship a roster notice when a rebuild clears the delta during pre-prompt compaction", async () => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		// A prefix-bound roster change freezes the prompt and queues a hidden delta
		// that survives to the next prompt (no rebuild behind it).
		await harness.session.setActiveToolPresentation(["read", "bash"], []);

		// The pre-prompt maintenance pass can rebuild the base prompt mid-prompt
		// (context promotion switches the model -> syncAfterModelChange, or a
		// summary compaction), which re-renders the complete roster and clears the
		// queued delta. The roster notice is consumed after that pass, so it must
		// see the cleared delta and emit nothing — the outgoing request must never
		// carry both a rebuilt roster and a contradicting notice.
		const rebuildDuringCompaction = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementation(async () => {
				harness.changePromptInputs();
				await harness.session.refreshBaseSystemPrompt();
			});

		await harness.session.prompt("second");

		expect(rebuildDuringCompaction).toHaveBeenCalledTimes(1);
		const notices = harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
		expect(notices).toHaveLength(0);
		const secondRequest = providerText(harness.contexts[1]);
		expect(secondRequest).not.toContain("Tool availability changed.");
	});

	it("keeps the roster notice when a turn override hides the rebuilt base", async () => {
		const override = ["per-turn override prompt"];
		const harness = newSession(createPrefixBindingModel(), { beforeAgentStartSystemPrompt: override });
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		// A prefix-bound roster change freezes the prompt and queues a hidden delta.
		await harness.session.setActiveToolPresentation(["read", "bash"], []);

		// A before_agent_start override is active for the turn, so a mid-prompt
		// rebuild (here a promotion/summary rebuild) re-renders the base but never
		// puts it on the wire — the override stays. The queued delta must survive
		// that rebuild so the notice remains the only channel carrying the change.
		const rebuildDuringCompaction = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementation(async () => {
				harness.changePromptInputs();
				await harness.session.refreshBaseSystemPrompt();
			});

		await harness.session.prompt("second");

		expect(rebuildDuringCompaction).toHaveBeenCalledTimes(1);
		// The provider saw the override, not the rebuilt roster.
		expect(harness.systemPrompts[1]).toEqual(override);
		// So the notice must still be delivered.
		const notices = harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
		expect(notices).toHaveLength(1);
		expect(providerText(harness.contexts[1])).toContain("Now available: bash.");
	});

	it.each(["direct", "follow-up"] as const)("reports the tool roster hidden by a staged %s override", async origin => {
		const override = ["private absolute override"];
		const harness = newSession(createModel(), { beforeAgentStartSystemPrompt: override });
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

	it("keeps the roster notice when a rebuild precedes a turn override", async () => {
		const override = ["per-turn override prompt"];
		const harness = newSession(createPrefixBindingModel(), { beforeAgentStartSystemPrompt: override });
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		// A prefix-bound roster change freezes the prompt and queues a hidden delta.
		await harness.session.setActiveToolPresentation(["read", "bash"], []);
		// A rebuild happens while no override is registered yet — modelling a memory
		// backend's beforeAgentStartPrompt refresh, which runs inside
		// buildSystemPromptForAgentStart before emitBeforeAgentStart sets the
		// per-turn override. The rebuilt base must not clear the delta outright: the
		// override registered moments later hides that base from the wire.
		harness.changePromptInputs();
		await harness.session.refreshBaseSystemPrompt();

		await harness.session.prompt("second");

		// The override hid the rebuilt base, so the provider never saw the roster there.
		expect(harness.systemPrompts[1]).toEqual(override);
		// The notice is the only channel carrying the change, so it must survive.
		const notices = harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
		expect(notices).toHaveLength(1);
		expect(providerText(harness.contexts[1])).toContain("Now available: bash.");
	});

	it.each(["native", "tagged"] as const)("delivers a roster change during %s pre-prompt maintenance", async origin => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		// The tool list changes mid-maintenance (e.g. an MCP refresh landing during
		// the await). The roster notice carries no context-budget risk, so it must
		// ship this turn alongside the schema change rather than deferring — a
		// deferred notice would leave the wire tool list and stated availability out
		// of sync, the same divergence as the original bug.
		const rosterChangeDuringMaintenance = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementationOnce(async () => {
				await harness.session.setActiveToolPresentation(["read", "bash"], []);
			});

		if (origin === "tagged") {
			expect(await sendSessionUserInput(harness.session, "second", { tag: "late-roster" })).toEqual({
				handled: "prompt",
			});
		} else {
			await harness.session.prompt("second");
		}

		expect(rosterChangeDuringMaintenance).toHaveBeenCalledTimes(1);
		const notices = harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
		expect(notices).toHaveLength(1);
		expect(providerText(harness.contexts[1])).toContain("Now available: bash.");
	});

	it("announces a frozen removal after a rebuild absorbed a pending addition", async () => {
		const harness = newSession(createPrefixBindingModel());
		sessions.push(harness.session);
		await harness.session.setActiveToolPresentation(["read"], []);
		await harness.session.prompt("first");

		await harness.session.setActiveToolPresentation(["read", "bash"], []);
		harness.changePromptInputs();
		await harness.session.refreshBaseSystemPrompt();
		await harness.session.setActiveToolPresentation(["read"], []);

		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual(["tools:read,bash;changed"]);
		const notices = harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatchObject({
			details: { added: [], removed: ["bash"] },
		});
		expect(providerText(harness.contexts[1])).toContain("No longer available: bash.");
	});
});
