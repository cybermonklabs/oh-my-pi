import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, type CustomTool, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ObservedPromptCacheEntry } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-status";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { reloadOverlay } from "./helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	withoutCacheControl,
	textOf,
} from "./helpers/anthropic-gateway";

/**
 * What one process builds its prompt from: a context file whose text differs between runs, the operator's role text,
 * and the `--config` overlay its settings load (long cache retention without one).
 */
interface ProcessInputs extends Pick<
	CreateAgentSessionOptions,
	| "systemPrompt"
	| "systemPromptRequestSwitches"
	| "systemPromptTemplate"
	| "customSystemPrompt"
	| "toolNames"
	| "mcpTools"
> {
	agentsMd: string;
	appendSystemPrompt: string;
	overlay?: string;
	inlineToolDescriptors?: "on" | "off" | "auto";
	intentTracing?: boolean;
}

interface ProcessRun {
	requests: MessagesRequest[];
	sessionFile: string;
	/** The `system-prompt-digest` records on the branch when the process exits. */
	promptDigests: unknown[];
	/** The prompt-cache entry the transcript left, as the process judged it before its first request. */
	cacheEntryAtStart: ObservedPromptCacheEntry | undefined;
	storedPrompts: Record<string, unknown>[];
}

const ROLE = "You review the parser changes of this repository.";

const PROBE_DESCRIPTION = "Look up the committed prompt's paired-state fixture.";
const PROBE: CustomTool = {
	name: "mcp__paired_lookup",
	label: "paired/lookup",
	description: PROBE_DESCRIPTION,
	parameters: type({ query: "string" }),
	loadMode: "essential",
	mcpServerName: "paired",
	mcpToolName: "lookup",
	async execute() {
		return { content: [{ type: "text", text: "Fixture lookup result" }] };
	},
};

/** An overlay that asks for the one-hour cache entries every reply writes. */
const OVERLAY = "providers:\n  cacheRetention: long\n";

const MINUTE_MS = 60_000;

/** The real clock, read before any test moves it. */
const realNow = Date.now.bind(Date);

/** Moves the clock `offsetMs` ahead of real time from now on. */
function setClock(offsetMs: number): void {
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
}

/**
 * The system prompt `request` carries, exactly: the text of each of its `system` blocks, one per prompt block (a fixed
 * string prompt is one block, an array one block per element), joined by a line break. {@link textOf} ends each text
 * block with a line break of its own, so it cannot compare a whole prompt.
 */
function systemTextOf(request: MessagesRequest | undefined): string {
	const system = request?.system;
	if (!Array.isArray(system)) throw new Error("Expected the request's system blocks");
	return system
		.map(block => {
			if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
				throw new Error("Expected a text block in the request's system prompt");
			}
			return block.text;
		})
		.join("\n");
}

describe("system prompt of a resumed session", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one): runs `startup` as the process's own startup
	 * steps would before any prompt, sends each prompt, then exits.
	 */
	async function runProcess(
		tempDir: TempDir,
		inputs: ProcessInputs,
		prompts: string[],
		sessionFile?: string,
		startup?: (session: AgentSession, sessionManager: SessionManager, settings: Settings) => Promise<void>,
	): Promise<ProcessRun> {
		// Each reply writes the prompt cache, so a reopened transcript says what its newest reply left there.
		const { requests, restore: restoreFetch } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const settings = inputs.overlay
			? await Settings.loadIsolated({ cwd: tempDir.path(), agentDir: tempDir.path(), configFiles: [inputs.overlay] })
			: Settings.isolated({
					"providers.cacheRetention": "long",
					...(inputs.inlineToolDescriptors !== undefined && {
						inlineToolDescriptors: inputs.inlineToolDescriptors,
					}),
					...(inputs.intentTracing !== undefined && { "tools.intentTracing": inputs.intentTracing }),
				});
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model,
			appendSystemPrompt: inputs.appendSystemPrompt,
			systemPrompt: inputs.systemPrompt,
			systemPromptRequestSwitches: inputs.systemPromptRequestSwitches,
			systemPromptTemplate: inputs.systemPromptTemplate,
			customSystemPrompt: inputs.customSystemPrompt,
			toolNames: inputs.toolNames,
			mcpTools: inputs.mcpTools,
			contextFiles: [{ path: tempDir.join("AGENTS.md"), content: inputs.agentsMd }],
			skills: [],
		});
		try {
			await startup?.(session, sessionManager, settings);
			const cacheEntryAtStart = session.observedPromptCacheEntry();
			for (const text of prompts) await session.prompt(text);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			const promptDigests = sessionManager
				.getBranchView()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === "system-prompt-digest" ? [entry.data] : [],
				);
			const storedPrompts = sessionManager
				.getBranchView()
				.flatMap(entry =>
					entry.type === "custom" && entry.customType === "system-prompt" && isRecord(entry.data)
						? [entry.data]
						: [],
				);
			return { requests, sessionFile: file, promptDigests, cacheEntryAtStart, storedPrompts };
		} finally {
			await session.dispose();
			authStorage.close();
			restoreFetch();
		}
	}

	function pairedInputs(overrides: Partial<ProcessInputs> = {}): ProcessInputs {
		return {
			agentsMd: "Build with make.",
			appendSystemPrompt: ROLE,
			inlineToolDescriptors: "off",
			intentTracing: false,
			toolNames: ["read"],
			mcpTools: [PROBE],
			...overrides,
		};
	}

	/** Appends an older-format record without removing its conversation, notices or earlier metadata. */
	function appendLegacyPrompt(
		manager: SessionManager,
		reads: Array<{ id: string; value?: unknown }>,
	): Record<string, unknown> {
		const entry = manager
			.getBranchView()
			.findLast(item => item.type === "custom" && item.customType === "system-prompt");
		if (entry?.type !== "custom" || !isRecord(entry.data) || !Array.isArray(entry.data.toolCommandNames)) {
			throw new Error("Expected the SDK request's stored prompt and tool-command metadata");
		}
		const data = entry.data;
		const legacy: Record<string, unknown> = {
			...data,
			xdevNames: data.toolCommandNames,
			settingsRead: [
				...(Array.isArray(data.settingsRead)
					? data.settingsRead.filter(
							record =>
								isRecord(record) &&
								record.id !== "inlineToolDescriptors" &&
								record.id !== "tools.intentTracing",
						)
					: []),
				...reads,
			],
		};
		delete legacy.toolCommandNames;
		delete legacy.requestSwitches;
		manager.appendCustomEntry("system-prompt", legacy);
		return legacy;
	}

	/** Checks what a real provider request can read, rather than the SDK's copied config fields. */
	function expectPairedRequest(request: MessagesRequest | undefined, pruned: boolean, intent: boolean): void {
		const tool = request?.tools?.find(item => item.name === PROBE.name);
		if (!request || !tool || !isRecord(tool.input_schema) || !isRecord(tool.input_schema.properties)) {
			throw new Error("Expected the paired lookup tool on the provider request");
		}
		expect(Object.hasOwn(tool.input_schema.properties, "i")).toBe(intent);
		const wireDescription = tool.description ?? "";
		expect(wireDescription === "").toBe(pruned);
		expect(wireDescription.includes(PROBE_DESCRIPTION) || textOf(request.system).includes(PROBE_DESCRIPTION)).toBe(
			true,
		);
	}

	it.each<["on" | "off", boolean]>([
		["on", true],
		["on", false],
		["off", true],
		["off", false],
	])(
		"reuses a provable legacy inline=%s intent=%p pair instead of fresh settings",
		async (inline, intent) => {
			using dir = TempDir.createSync("@pi-resume-legacy-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const inputs = pairedInputs({ inlineToolDescriptors: inline, intentTracing: intent });
			const live = await runProcess(dir, inputs, [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				appendLegacyPrompt(manager, [
					{ id: "inlineToolDescriptors", value: inline },
					{ id: "tools.intentTracing", value: intent },
				]);
			});
			const resumed = await runProcess(
				dir,
				pairedInputs({
					agentsMd: "Build with ninja.",
					inlineToolDescriptors: inline === "on" ? "off" : "on",
					intentTracing: !intent,
				}),
				["after legacy resume"],
				live.sessionFile,
			);
			expectPairedRequest(live.requests[0], inline === "on", intent);
			expectPairedRequest(resumed.requests[0], inline === "on", intent);
			expect(continuesCachedPrompt(live.requests[0]!, resumed.requests[0]!)).toBe(true);
			expect(resumed.promptDigests).toEqual(live.promptDigests);
			expect(textOf(resumed.requests[0]?.messages)).toContain("before legacy resume");
		},
		60_000,
	);

	it.each<[string, Array<{ id: string; value?: unknown }>]>([
		[
			"auto without a bound render model",
			[
				{ id: "inlineToolDescriptors", value: "auto" },
				{ id: "tools.intentTracing", value: false },
			],
		],
		["missing intent", [{ id: "inlineToolDescriptors", value: "off" }]],
		[
			"conflicting reads",
			[
				{ id: "inlineToolDescriptors", value: "off" },
				{ id: "inlineToolDescriptors", value: "on" },
				{ id: "tools.intentTracing", value: false },
			],
		],
	])(
		"refreshes ambiguous legacy metadata (%s), then reuses the committed decisions",
		async (_label, reads) => {
			using dir = TempDir.createSync("@pi-resume-unknown-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			let legacy: Record<string, unknown> | undefined;
			const live = await runProcess(dir, pairedInputs(), [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				legacy = appendLegacyPrompt(manager, reads);
			});
			if (!legacy) throw new Error("Expected the appended legacy prompt record");
			const debug = vi.spyOn(logger, "debug");
			const refreshed = await runProcess(
				dir,
				pairedInputs({ agentsMd: "Build with ninja.", inlineToolDescriptors: "on", intentTracing: true }),
				["refresh the ambiguous record"],
				live.sessionFile,
			);
			expect(textOf(refreshed.requests[0]?.system)).toContain("Build with ninja.");
			expect(textOf(refreshed.requests[0]?.system)).not.toContain("Build with make.");
			expectPairedRequest(refreshed.requests[0], true, true);
			expect(refreshed.storedPrompts).toContainEqual(legacy);
			expect(refreshed.storedPrompts.at(-1)?.requestSwitches).toEqual({
				pruneToolDescriptions: true,
				intentTracing: true,
			});
			expect(textOf(refreshed.requests[0]?.messages)).toContain("before legacy resume");
			expect(debug).toHaveBeenCalledWith(
				"Kept freshly rendered prompt because stored request switches are unknown",
				expect.objectContaining({
					reason: "Missing or ambiguous original pruneToolDescriptions/intentTracing metadata",
				}),
			);
			debug.mockClear();
			const reused = await runProcess(
				dir,
				pairedInputs({ agentsMd: "Build with cargo.", inlineToolDescriptors: "off", intentTracing: false }),
				["reuse the refreshed decisions"],
				refreshed.sessionFile,
			);
			expectPairedRequest(reused.requests[0], true, true);
			expect(continuesCachedPrompt(refreshed.requests[0]!, reused.requests[0]!)).toBe(true);
			expect(reused.promptDigests).toEqual(refreshed.promptDigests);
			expect(
				debug.mock.calls.some(
					([message]) => message === "Kept freshly rendered prompt because stored request switches are unknown",
				),
			).toBe(false);
		},
		60_000,
	);

	it.each<string | string[]>([
		"Fixed paired-state operator instructions.",
		["Fixed paired-state operator instructions.", "Keep the second fixed block."],
	])(
		"preserves fixed prompt %j on unknown-pair refresh and subsequent same-text reuse",
		async systemPrompt => {
			using dir = TempDir.createSync("@pi-resume-fixed-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(dir, pairedInputs({ systemPrompt }), [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				appendLegacyPrompt(manager, [
					{ id: "inlineToolDescriptors", value: "auto" },
					{ id: "tools.intentTracing", value: false },
				]);
			});
			const refreshed = await runProcess(
				dir,
				pairedInputs({ systemPrompt, inlineToolDescriptors: "on", intentTracing: true }),
				["refresh a fixed prompt without a generated inventory"],
				live.sessionFile,
			);
			expect(systemTextOf(refreshed.requests[0])).toBe(
				Array.isArray(systemPrompt) ? systemPrompt.join("\n") : systemPrompt,
			);
			expectPairedRequest(refreshed.requests[0], false, true);
			expect(refreshed.storedPrompts.at(-1)?.requestSwitches).toEqual({
				pruneToolDescriptions: false,
				intentTracing: true,
			});
			const reused = await runProcess(
				dir,
				pairedInputs({ systemPrompt, inlineToolDescriptors: "on", intentTracing: false }),
				["same prompt bytes, use the recorded hidden intent decision"],
				refreshed.sessionFile,
			);
			expectPairedRequest(reused.requests[0], false, true);
			expect(continuesCachedPrompt(refreshed.requests[0]!, reused.requests[0]!)).toBe(true);
			expect(reused.promptDigests).toEqual(refreshed.promptDigests);
		},
		60_000,
	);

	it.each<[string, Partial<ProcessInputs>, boolean]>([
		["custom template without inventory", { systemPromptTemplate: "Custom paired-state template." }, false],
		[
			"custom template with inventory",
			{
				systemPromptTemplate: "Custom paired-state template.\n{{toolInventory}}",
			},
			true,
		],
		["custom SYSTEM.md source", { customSystemPrompt: "Custom paired-state SYSTEM.md instructions." }, false],
	])(
		"keeps the %s when ambiguous legacy flags require a refresh",
		async (_label, custom, pruned) => {
			using dir = TempDir.createSync("@pi-resume-custom-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const live = await runProcess(dir, pairedInputs(custom), [], undefined, async (session, manager) => {
				await session.prompt("before legacy resume");
				appendLegacyPrompt(manager, []);
			});
			const refreshed = await runProcess(
				dir,
				pairedInputs({ ...custom, inlineToolDescriptors: "on", intentTracing: true }),
				["refresh without replacing the operator's custom prompt source"],
				live.sessionFile,
			);
			const marker = custom.customSystemPrompt ?? "Custom paired-state template.";
			expect(textOf(refreshed.requests[0]?.system)).toContain(marker);
			expectPairedRequest(refreshed.requests[0], pruned, true);
		},
		60_000,
	);

	it("keeps an opaque callback's replacement prompt and its required wire descriptions on resume", async () => {
		using dir = TempDir.createSync("@pi-resume-callback-pair-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const systemPrompt = () => ["Callback paired-state instructions."];
		const live = await runProcess(dir, pairedInputs({ systemPrompt }), ["before callback resume"]);
		const resumed = await runProcess(
			dir,
			pairedInputs({ systemPrompt, inlineToolDescriptors: "on", intentTracing: true }),
			["after callback resume"],
			live.sessionFile,
		);
		expect(systemTextOf(resumed.requests[0])).toBe("Callback paired-state instructions.");
		expectPairedRequest(resumed.requests[0], false, true);
		expect(textOf(resumed.requests[0]?.messages)).toContain("before callback resume");
	}, 60_000);

	it.each([true, false])(
		"uses the copied pair %p instead of a new fixed-prompt session's opposite settings",
		async enabled => {
			using dir = TempDir.createSync("@pi-fixed-copy-pair-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const captured: { copy?: Pick<ProcessInputs, "systemPrompt" | "systemPromptRequestSwitches"> } = {};
			const live = await runProcess(
				dir,
				pairedInputs({ inlineToolDescriptors: enabled ? "on" : "off", intentTracing: enabled }),
				[],
				undefined,
				async session => {
					await session.prompt("render and send the original prompt");
					captured.copy = {
						systemPrompt: [...session.baseSystemPrompt],
						systemPromptRequestSwitches: {
							pruneToolDescriptions: session.agent.pruneToolDescriptions,
							intentTracing: session.agent.intentTracing,
						},
					};
				},
			);
			const copy = captured.copy;
			if (!copy) throw new Error("Expected the original request's fixed-copy metadata");
			const copied = await runProcess(
				dir,
				pairedInputs({ inlineToolDescriptors: enabled ? "off" : "on", intentTracing: !enabled, ...copy }),
				["send the captured fixed prompt"],
			);
			expectPairedRequest(live.requests[0], enabled, enabled);
			expectPairedRequest(copied.requests[0], enabled, enabled);
			expect(withoutCacheControl(copied.requests[0]?.tools)).toBe(withoutCacheControl(live.requests[0]?.tools));
			expect(withoutCacheControl(copied.requests[0]?.system)).toBe(withoutCacheControl(live.requests[0]?.system));
		},
		60_000,
	);

	it("continues the transcript's cached prompt after a restart that builds another system prompt", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE }, [
			"first",
			"second",
		]);
		// The context file changed while no process ran: the new process's own build differs.
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["third"],
			live.sessionFile,
		);

		const lastBefore = live.requests.at(-1);
		if (!lastBefore) throw new Error("Expected the first process's requests");
		expect(withoutCacheControl(resumed.requests[0]?.system)).toBe(withoutCacheControl(lastBefore.system));
		expect(continuesCachedPrompt(lastBefore, resumed.requests[0]!)).toBe(true);
		// The cache status reads the transcript's entry as one the next request still reads.
		expect(resumed.cacheEntryAtStart).toMatchObject({ inferred: true });
		expect(resumed.cacheEntryAtStart?.change).toBeUndefined();
		// The resumed reply was produced under the recorded prompt, so nothing new is recorded for it.
		expect(resumed.promptDigests).toEqual(live.promptDigests);
	}, 30_000);

	/**
	 * A CLI process's extension tools register after the session is built, as a tool-set apply. `eval`'s
	 * description lists the tools a cell can call, so the tool definitions follow the set too.
	 */
	const registerExtensionTools = (session: AgentSession) =>
		session.setActiveToolPresentation(["read", "bash", "eval"], []);

	it("keeps the transcript's cached prompt through a startup rebuild that changes nothing of its own", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			["first"],
			undefined,
			registerExtensionTools,
		);
		// Then, before the first request, an extension's startup skill discovery (or a memory backend) rebuilds the
		// prompt from the inputs the process started with.
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["second"],
			live.sessionFile,
			async session => {
				await registerExtensionTools(session);
				await session.refreshBaseSystemPrompt();
			},
		);

		const lastBefore = live.requests.at(-1);
		if (!lastBefore) throw new Error("Expected the first process's requests");
		expect(continuesCachedPrompt(lastBefore, resumed.requests[0]!)).toBe(true);
		expect(resumed.promptDigests).toEqual(live.promptDigests);
	}, 30_000);

	it("sends a startup rebuild that changes the prompt, such as an added workspace directory", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		await Bun.write(tempDir.join("added-workspace-root/README.md"), "A second root.\n");
		const live = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: ROLE },
			["first"],
			undefined,
			registerExtensionTools,
		);
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with ninja.", appendSystemPrompt: ROLE },
			["second"],
			live.sessionFile,
			async (session, sessionManager) => {
				await registerExtensionTools(session);
				// `/add-dir` before the first prompt.
				await sessionManager.addWorkspaceDirectory(tempDir.join("added-workspace-root"));
				await session.refreshBaseSystemPrompt();
			},
		);

		const system = withoutCacheControl(resumed.requests[0]?.system);
		expect(system).toContain("added-workspace-root");
		expect(system).toContain("Build with ninja.");
	}, 30_000);

	it("builds the system prompt afresh when the operator's appended prompt changed", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE }, ["first"]);
		const newRole = "You write the lexer of this repository.";
		const resumed = await runProcess(
			tempDir,
			{ agentsMd: "Build with make.", appendSystemPrompt: newRole },
			["second"],
			live.sessionFile,
		);

		const system = withoutCacheControl(resumed.requests[0]?.system);
		expect(system).toContain(newRole);
		expect(system).not.toContain(ROLE);
	}, 30_000);

	// The stored prompt is kept for the transcript's live cache entry, but what this process's own build would change
	// (here a context file edited between the processes) waits at most five minutes, however often calls keep the
	// entry warm; a further restart does not start the five minutes again.
	it("sends this process's own build at the first request five minutes after the restore, a restart included", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, { agentsMd: "Build with make.", appendSystemPrompt: ROLE }, ["first"]);
		const inputs = { agentsMd: "Build with ninja.", appendSystemPrompt: ROLE };
		// A call every minute keeps the one-hour entry warm.
		const callEveryMinute = (from: number, to: number) => async (session: AgentSession) => {
			for (let minute = from; minute <= to; minute++) {
				setClock(minute * MINUTE_MS);
				await session.prompt(`a call at minute ${minute}`);
			}
		};
		const restored = await runProcess(tempDir, inputs, [], live.sessionFile, callEveryMinute(0, 2));
		const restarted = await runProcess(tempDir, inputs, [], live.sessionFile, callEveryMinute(3, 5));

		const stored = withoutCacheControl(live.requests[0]?.system);
		const sent = [...restored.requests, ...restarted.requests].map(request => withoutCacheControl(request.system));
		expect(sent).toHaveLength(6);
		expect(sent.slice(0, 5)).toEqual(Array<string>(5).fill(stored));
		expect(sent[5]).toContain("Build with ninja.");
		expect(sent[5]).not.toContain("Build with make.");
	}, 30_000);

	// A settings change held on the bound prompt when the first process stopped is still withheld by the prompt the
	// resumed process restores: it goes out five minutes after the change, not five minutes after the restart.
	it("sends a settings change held before a restart at the first request five minutes after the change", async () => {
		using tempDir = TempDir.createSync("@pi-resume-system-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, OVERLAY);
		const inputs = { agentsMd: "Build with make.", appendSystemPrompt: ROLE, overlay };
		const live = await runProcess(tempDir, inputs, [], undefined, async (session, _sessionManager, settings) => {
			await session.prompt("first");
			await reloadOverlay({ session, settings, overlay }, `${OVERLAY}personality: pragmatic\n`);
			await session.prompt("second");
		});
		// What a process started on the changed settings sends.
		const fresh = await runProcess(tempDir, inputs, ["a fresh session"]);

		setClock(3 * MINUTE_MS);
		const resumed = await runProcess(tempDir, inputs, [], live.sessionFile, async session => {
			await session.prompt("three minutes after the change");
			setClock(5 * MINUTE_MS);
			await session.prompt("five minutes after the change");
		});

		const bound = withoutCacheControl(live.requests[0]?.system);
		// Precondition: the first process held the change on its bound prompt.
		expect(withoutCacheControl(live.requests[1]?.system)).toBe(bound);
		const [beforeBound, atBound] = resumed.requests.map(request => withoutCacheControl(request.system));
		expect(beforeBound).toBe(bound);
		expect(atBound).toBe(withoutCacheControl(fresh.requests[0]?.system));
	}, 60_000);
});
