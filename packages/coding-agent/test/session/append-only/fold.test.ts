/**
 * A prefix-bound GPT-6.2 session folds its head (rebuilds the leading `developer` items and `tools`) only at a
 * compaction: not for a settings change, a forced rebuild, `/refresh`, a cold cache or the five-minute hold deadline,
 * and not across a model switch. Opus and GPT-6.1 are the control rows: each snapshots the bodies it sends.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { refreshAgentDiscovery } from "@oh-my-pi/pi-coding-agent/task";
import { cfgComputerEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { textOf } from "../../helpers/anthropic-gateway";
import { continuesResponsesPrefix } from "../../helpers/openai-gateway";
import {
	APPEND_ONLY_TARGETS,
	changePersonality,
	committedHeads,
	customTypes,
	defaultSettings,
	expectAddedTool,
	expectPrefix,
	expectPromptChange,
	expectSequence,
	expectUnchangedTools,
	findModel,
	GPT61,
	GPT62,
	GUIDE,
	headOf,
	inventory,
	leadingDeveloperTexts,
	logical,
	lookupTool,
	OPUS,
	PRAGMATIC,
	ROW_TIMEOUT_MS,
	tail,
	wireNotices,
	withSwitchingSession,
} from "./harness";

inventory("settings-change", () => ({
	count: 4,
	async drive(fixture) {
		const { session, setClock } = fixture;
		await session.prompt("First turn.");
		await changePersonality(fixture);
		setClock(1);
		await session.prompt("After the setting changes.");
		setClock(7);
		await session.prompt("After the hold deadline.");
		setClock(70);
		await session.prompt("After the cache expires.");
	},
	assert(requests) {
		const [first, changed, due, lapsed] = logical(requests);
		expectPromptChange(first!, changed!, PRAGMATIC);
		expect(wireNotices(changed!, due!), "extra developer item at hold deadline").toEqual([]);
		expect(wireNotices(due!, lapsed!), "extra developer item after lapse").toEqual([]);
	},
}));

inventory("forced-rebuild replaceSkills", (_target, dir) => ({
	count: 3,
	async drive({ session }) {
		await session.prompt("First turn.");
		const replace = session.skillRediscoveryHost().replaceSkills;
		if (!replace) throw new Error("Expected fixed, replaceable skills");
		await replace([
			{
				name: "release-guide",
				description: "Check the release checklist.",
				filePath: dir.join("SKILL.md"),
				baseDir: dir.path(),
				source: "project",
			},
		]);
		await session.prompt("After replacing skills.");
		await session.prompt("One more turn.");
	},
	assert(requests) {
		const [first, changed] = logical(requests);
		expectPromptChange(first!, changed!, "Check the release checklist.");
	},
}));

inventory("forced-rebuild /add-dir", (_target, dir) => ({
	count: 3,
	async drive({ session }) {
		await session.prompt("First turn.");
		const added = dir.join("added-workspace");
		await fs.mkdir(added);
		// What `/add-dir` runs.
		await session.sessionManager.addWorkspaceDirectory(added);
		await session.proposeHeadRefresh();
		await session.prompt("After adding a directory.");
		await session.prompt("One more turn.");
	},
	assert(requests) {
		const [first, changed] = logical(requests);
		expectPromptChange(first!, changed!, "added-workspace");
	},
}));

inventory("/refresh", () => ({
	count: 3,
	async drive(fixture) {
		const { session } = fixture;
		await session.prompt("First turn.");
		await changePersonality(fixture);
		// What `/refresh` (`/reload`) runs in a main session, here with no plugins to reload.
		await session.reloadAll(async () => undefined);
		await session.prompt("After /refresh.");
		await session.prompt("One more turn.");
	},
	assert(requests) {
		const [first, refreshed, later] = logical(requests);
		expectPromptChange(first!, refreshed!, PRAGMATIC);
		expect(wireNotices(refreshed!, later!), "extra developer item after /refresh").toEqual([]);
	},
}));

inventory(
	"context.applyToolChangesImmediately where no tool change is carried",
	() => ({
		count: 3,
		modelsYml: models =>
			models.replaceAll(
				"compat: {supportsDeveloperRole: true}",
				"compat: {supportsDeveloperRole: true, supportsAdditionalTools: false}",
			),
		options: {
			settings: Settings.isolated({ ...defaultSettings, "context.applyToolChangesImmediately": true }),
		},
		async drive({ session }) {
			await session.prompt("First turn.");
			await session.refreshRpcHostTools([lookupTool()]);
			await session.prompt("After adding the tool.");
			await session.prompt("One more turn.");
		},
		assert(requests) {
			const [first, changed, later] = logical(requests);
			expectUnchangedTools(first!, changed!, "the setting rewrote the declared tools");
			expectUnchangedTools(first!, later!, "the declared tools changed a turn later");
		},
	}),
	APPEND_ONLY_TARGETS,
);

inventory("model-switch Opus and GPT-6.2", target => {
	const alternate = target.model === OPUS ? GPT62 : OPUS;
	return {
		count: 4,
		async drive(fixture) {
			const { session, registry } = fixture;
			// A model switch and the personality override each rebuild the prompt in the background; a no-op
			// mutation queued behind that rebuild settles it before the next prompt, so no request races it.
			const settle = () => session.runToolRegistryMutation(async () => undefined);
			await session.setModel(findModel(registry, alternate));
			await settle();
			await session.prompt("First model stint.");
			await session.setModel(findModel(registry, target.model));
			await settle();
			await session.prompt("Second model stint.");
			await session.setModel(findModel(registry, alternate));
			await changePersonality(fixture);
			await settle();
			fixture.setClock(7);
			await session.prompt("Third model stint, with new instructions.");
			await session.setModel(findModel(registry, target.model));
			await settle();
			await session.prompt("Return to the other model.");
		},
		assert(requests) {
			expect(
				requests.map(request => request.body.model),
				"model stints",
			).toEqual([alternate, target.model, alternate, target.model]);
		},
	};
});

inventory("model-switch retry.fallbackChains", target => {
	const alternate = target.model === GPT61 ? GPT62 : GPT61;
	return {
		count: 4,
		customPrefix: true,
		options: {
			settings: Settings.isolated({
				...defaultSettings,
				"retry.enabled": true,
				"retry.modelFallback": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: [`openai/${alternate}`] },
			}),
		},
		reply(_request, turn) {
			return turn === 2
				? Response.json(
						{ error: { code: "overloaded_error", message: "Service unavailable: overloaded" } },
						{ status: 503, headers: { "x-should-retry": "false" } },
					)
				: undefined;
		},
		async drive(fixture) {
			const { session } = fixture;
			await session.prompt("First model stint.");
			await changePersonality(fixture);
			// The settings listener rebuilds the prompt in the background after the override; a no-op mutation
			// queued behind that rebuild settles it before the next prompt, so the hop never races it.
			await session.runToolRegistryMutation(async () => undefined);
			fixture.setClock(7);
			await session.prompt("Trigger the configured fallback.");
			fixture.setClock(70);
			await session.prompt("Return to the primary model.");
		},
		assert(requests) {
			expect(
				requests.map(request => request.body.model),
				"retry did not hop and return to the primary model",
			).toEqual([target.model, target.model, alternate, target.model]);
			expectSequence(logical(requests));
		},
	};
});

inventory("compaction", target => ({
	count: target.model === OPUS ? 6 : 4,
	customPrefix: true,
	options: {
		settings: Settings.isolated({
			...defaultSettings,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": [target.model === OPUS ? "soft" : "remote"],
			"compaction.remoteStreamingV2Enabled": false,
		}),
	},
	async drive(fixture) {
		const { session } = fixture;
		session.setThinkingLevel(ThinkingLevel.High);
		await session.prompt("First turn before compaction.");
		session.setThinkingLevel(ThinkingLevel.Low);
		await session.prompt("Change effort before compaction.");
		await changePersonality(fixture);
		await session.refreshRpcHostTools([lookupTool()]);
		await session.compact();
		await session.prompt("First turn after compaction.");
	},
	assert(requests) {
		const [first, effort, after] = logical(requests);
		const compact = requests.find(request => request.compact)?.body;
		if (!compact) throw new Error("No /responses/compact request was sent");
		expectPrefix(first!, effort!);
		expect(
			compact.input?.filter(item => item.type === "configuration_update"),
			"unsupported item sent to compact endpoint",
		).toEqual([]);
		expect(continuesResponsesPrefix(effort!, after!), "compaction did not start a new prefix").toBe(false);
		expect(after!.reasoning, "current effort after compaction").toMatchObject({ effort: "low" });
		expect(after!.tools, "current roster after compaction").toContainEqual(
			expect.objectContaining({ name: "lookup_record" }),
		);
		expect(
			textOf(after!.input?.filter(item => item.role === "developer")),
			"current personality after compaction",
		).toContain(PRAGMATIC);
		expect(
			after!.input?.filter(item => item.type === "configuration_update" || item.type === "additional_tools"),
			"old append records after compaction",
		).toEqual([]);
	},
}));

// Notice kinds a held change produces: tool roster, tool command mount, instruction section, eval prelude, session
// agent, task agent, per-call model, skill, and settings. `upstreamType` marks the kinds the session records under
// that custom type; the others are checked on the wire alone. The tool roster here is set before the first request,
// which then lists and declares the tool, so no roster notice is due; the row after this loop adds a tool after a
// request has gone out.
const noticeKinds = [
	{
		type: "tool-roster-notice",
		marker: "Enabled, callable once the next context refresh declares them: lookup_record",
		promptText: false,
		upstreamType: true,
	},
	{
		type: "tool-command-mount-notice",
		marker: "Tool command inventory changed.",
		promptText: false,
		upstreamType: true,
	},
	{
		type: "instruction-section-notice",
		marker: "Review the changed instructions.",
		promptText: true,
		upstreamType: false,
	},
	{ type: "eval-prelude-notice", marker: "help://eval/computer", promptText: false, upstreamType: true },
	{ type: "session-agent-notice", marker: "m1", promptText: false, upstreamType: true },
	{ type: "task-agent-notice", marker: "Reviews test reports.", promptText: false, upstreamType: false },
	{ type: "per-call-model-notice", marker: "approved-reader", promptText: false, upstreamType: false },
	{ type: "skill-notice", marker: "Review the release checklist.", promptText: true, upstreamType: true },
	{ type: "settings-notice", marker: PRAGMATIC, promptText: true, upstreamType: false },
] as const;

for (const kind of noticeKinds) {
	inventory(`notice-kinds ${kind.type}`, (_target, dir) => {
		const staleListing = kind.type === "tool-roster-notice" || kind.type === "tool-command-mount-notice";
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				// A retained catalog already announces its commands. Omit it here so this row requires a mount notice.
				if (kind.type === "tool-command-mount-notice") return { systemPrompt: [GUIDE] };
				if (staleListing) return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const settings = Settings.isolated({
			...defaultSettings,
			"computer.enabled": false,
			"browser.enabled": false,
			"task.perCallModel": "on",
		});
		return {
			count: 2,
			options: {
				settings,
				skills: kind.type === "skill-notice" ? undefined : [],
				toolNames: kind.type === "tool-command-mount-notice" ? undefined : ["read", "task", "eval"],
				extensions: [extension],
				...(kind.type === "instruction-section-notice"
					? { appendSystemPrompt: "# Review\nUse the original instructions." }
					: {}),
			},
			...(kind.type === "instruction-section-notice"
				? {
						reopen: {
							options: {
								settings,
								toolNames: ["read", "task", "eval"],
								appendSystemPrompt: "# Review\nReview the changed instructions.",
							},
							async drive({ session }) {
								await session.prompt("Turn after the instruction section changed.");
							},
						},
					}
				: {}),
			async drive(fixture) {
				const { session } = fixture;
				// The override compares its tool listing with the startup listing.
				// Set the live roster before the first send so this row tests notices, not declaration changes.
				if (staleListing) {
					const lookup = lookupTool();
					// Raw RPC AgentTools do not pass through the custom-tool adapter's discoverable default.
					if (kind.type === "tool-command-mount-notice") lookup.loadMode = "discoverable";
					await session.refreshRpcHostTools([lookup]);
					if (kind.type === "tool-command-mount-notice") {
						await session.setActiveToolPresentation(session.getEnabledToolNames(), ["lookup_record"]);
						expect(session.getMountedToolCommandNames()).toContain("lookup_record");
						expect(session.getActiveToolNames()).not.toContain("lookup_record");
					}
				}
				await session.prompt("First turn.");
				switch (kind.type) {
					case "tool-roster-notice":
					case "tool-command-mount-notice":
						break;
					case "eval-prelude-notice":
						cfgComputerEnabled.override(settings, true);
						await Promise.resolve();
						await session.runToolRegistryMutation(async () => undefined);
						break;
					case "session-agent-notice":
						break;
					case "task-agent-notice":
						await Bun.write(
							dir.join(".omp", "agents", "reviewer.md"),
							"---\nname: reviewer\ndescription: Reviews test reports.\n---\nReview the test report.\n",
						);
						await refreshAgentDiscovery(dir.path(), session.effectiveExtensionRoots);
						break;
					case "per-call-model-notice":
						settings.setModelRole("per-call-approved-reader", "anthropic/claude-opus-5-5:low");
						break;
					case "skill-notice":
						await Bun.write(
							dir.join(".omp", "skills", "release", "SKILL.md"),
							"---\nname: release\ndescription: Review the release checklist.\n---\nReview the release checklist.\n",
						);
						await session.refreshSkills();
						break;
					case "settings-notice":
						await changePersonality(fixture);
						break;
					case "instruction-section-notice":
						return;
				}
				await session.prompt(
					kind.type === "session-agent-notice"
						? "Use ^openai/gpt-6.1-sol for a review."
						: "Turn after the notice source changed.",
				);
			},
			assert(requests, { session }) {
				const [first, changed] = logical(requests);
				if (kind.type === "tool-roster-notice") {
					// Added before the first request: that request's prompt lists the tool and its tools declare it.
					expect(
						textOf(first!.input?.filter(item => item.role === "developer")),
						"the first prompt lists the added tool",
					).toContain("lookup_record");
					expect(first!.tools, "the first request declares the added tool").toContainEqual(
						expect.objectContaining({ name: "lookup_record" }),
					);
					expect(customTypes(session), "a roster notice for a tool already declared").not.toContain(kind.type);
					return;
				}
				if (kind.promptText) {
					expectPromptChange(first!, changed!, kind.marker);
					if (kind.upstreamType) {
						expect(customTypes(session), "old prompt-text notice was not replaced").not.toContain(kind.type);
					}
				} else {
					if (kind.upstreamType) {
						expect(customTypes(session), "non-prompt-text notice is missing from session").toContain(kind.type);
					}
					const items = staleListing ? (changed!.input ?? []) : tail(first!, changed!);
					expect(
						textOf(items.filter(item => item.role === "user")),
						"non-prompt-text notice is missing on the wire",
					).toContain(kind.marker);
				}
			},
		};
	});
}

// A tool added after a request has gone out. An append-only model is told at once: the next request declares the tool
// in an `additional_tools` item, so no roster notice goes out (it would say the tool is callable only once a context
// refresh declares it). The next context refresh, a compaction, declares the tool top-level.
inventory(
	"notice-kinds tool-roster-notice after the first request",
	() => ({
		customPrefix: true,
		options: {
			settings: Settings.isolated({
				...defaultSettings,
				"computer.enabled": false,
				"browser.enabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote"],
				"compaction.remoteStreamingV2Enabled": false,
			}),
			skills: [],
			toolNames: ["read", "task", "eval"],
		},
		async drive({ session }) {
			await session.prompt("First turn.");
			await session.refreshRpcHostTools([lookupTool()]);
			await session.prompt("Turn after the tool was added.");
			await session.compact();
			await session.prompt("First turn after compaction.");
		},
		assert(requests, { session }) {
			const [first, added, after] = logical(requests);
			expectAddedTool(first!, added!, "lookup_record");
			expect(
				textOf(tail(first!, added!).filter(item => item.role === "user")),
				"a roster notice for a tool the request declares",
			).not.toContain("Tool availability changed.");
			expect(customTypes(session), "a roster notice for a tool the request declares").not.toContain(
				"tool-roster-notice",
			);
			expect(after!.tools, "the compaction declares the added tool").toContainEqual(
				expect.objectContaining({ name: "lookup_record" }),
			);
		},
	}),
	APPEND_ONLY_TARGETS,
);

// The production transition: two GPT-6.2 requests, a switch to a model that keeps no prefix serves a turn, and a real
// manual compaction. Back on GPT-6.2 with a changed setting, the first request after the compaction leads with the
// current prompt, and the head the session records is the one that request sent. Each setting decides which prune
// passes a turn runs.
const PRUNE_SETTINGS = [
	{ name: "auto-compaction and stale-read prunes off", settings: {} },
	{ name: "compaction.supersedeReads", settings: { "compaction.supersedeReads": true } },
	{ name: "compaction.enabled", settings: { "compaction.enabled": true } },
] as const;

for (const target of APPEND_ONLY_TARGETS) {
	for (const { name, settings } of PRUNE_SETTINGS) {
		it(
			`a compaction after leaving GPT-6.2 leads with the current prompt and records it (${name}) / ${target.name}`,
			() =>
				withSwitchingSession(
					target,
					{
						// The real manual compaction, by the remote method the gateway answers, puts the earlier turns
						// before its cut.
						"compaction.keepRecentTokens": 1,
						"compaction.methodOrder": ["remote"],
						"compaction.remoteStreamingV2Enabled": false,
						...settings,
					},
					undefined,
					async (fixture, capture) => {
						const { session, registry } = fixture;
						const manager = session.sessionManager;
						// A model switch and a personality change each rebuild the prompt in the background; a no-op
						// mutation queued behind that rebuild settles it before the next prompt.
						const settle = () => session.runToolRegistryMutation(async () => undefined);
						await session.prompt("First on GPT-6.2.");
						await session.prompt("Second on GPT-6.2.");
						await manager.flush();
						const records = committedHeads(session);
						expect(records, "GPT-6.2 recorded no committed head").not.toEqual([]);
						// The second request led with the recorded prompt.
						const warmed = logical(capture.requests).at(-1)!;
						expect(leadingDeveloperTexts(warmed), "the second request's leading items").toEqual(
							headOf(records.at(-1)).systemPrompt,
						);
						await session.setModel(findModel(registry, GPT61));
						await settle();
						await session.prompt("Third on a model that keeps no prefix.");
						await session.compact();
						await manager.flush();
						// Back on GPT-6.2 with a changed build: the request leads with it, not the earlier epoch's head.
						await session.setModel(findModel(registry, target.model));
						await settle();
						await changePersonality(fixture);
						await settle();
						await session.prompt("Back on GPT-6.2.");
						expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
						expect(
							capture.requests.map(request => (request.compact ? "compact" : request.body.model)),
							"model stints and the compaction",
						).toEqual([GPT62, GPT62, GPT61, "compact", GPT62]);
						const back = leadingDeveloperTexts(logical(capture.requests).at(-1)!);
						expect(textOf(back), "the current build after the compaction").toContain(PRAGMATIC);
						for (const record of records) {
							expect(textOf(headOf(record).systemPrompt), "the earlier epoch's head").not.toContain(PRAGMATIC);
						}
						const recorded = committedHeads(session).filter(entry => !records.includes(entry));
						expect(
							recorded.map(entry => headOf(entry).systemPrompt).at(-1),
							"the new epoch's record of what the request sent",
						).toEqual(back);
					},
				),
			ROW_TIMEOUT_MS,
		);
	}
}

// A branch into a new session (`branch`) and a new session (`newSession`, which empties the entry set) each replace
// the manager's entry set. Back on GPT-6.2 with a changed setting, the new session's request leads with the current
// prompt and records it.
const SESSION_REPLACEMENTS = [
	{
		name: "a branch into a new session",
		leave: async (session: AgentSession) => {
			const [first] = session.getUserMessagesForBranching();
			if (!first) throw new Error("Expected a user message to branch from");
			const { cancelled } = await session.branch(first.entryId);
			expect(cancelled, "the branch into a new session was cancelled").toBe(false);
		},
	},
	{
		name: "a new session",
		leave: async (session: AgentSession) => {
			expect(await session.newSession(), "the new session was cancelled").toBe(true);
		},
	},
] as const;

for (const target of APPEND_ONLY_TARGETS) {
	for (const { name, leave } of SESSION_REPLACEMENTS) {
		it(
			`${name} leads with the current prompt and records it / ${target.name}`,
			() =>
				withSwitchingSession(target, {}, undefined, async (fixture, capture) => {
					const { session, registry } = fixture;
					const manager = session.sessionManager;
					// A model switch and a personality change each rebuild the prompt in the background; a no-op
					// mutation queued behind that rebuild settles it before the next prompt.
					const settle = () => session.runToolRegistryMutation(async () => undefined);
					await session.prompt("First on GPT-6.2.");
					await session.prompt("Second on GPT-6.2.");
					await manager.flush();
					const records = committedHeads(session);
					expect(records, "GPT-6.2 recorded no committed head").not.toEqual([]);
					// The second request led with the recorded prompt.
					const warmed = logical(capture.requests).at(-1)!;
					expect(leadingDeveloperTexts(warmed), "the second request's leading items").toEqual(
						headOf(records.at(-1)).systemPrompt,
					);
					await session.setModel(findModel(registry, GPT61));
					await settle();
					await session.prompt("Third on a model that keeps no prefix.");
					// A prompt cache read, as a status line makes between turns.
					session.getPromptCacheStatus();
					await leave(session);
					// Back on GPT-6.2 with a changed build: the new session's request leads with it and records it.
					await session.setModel(findModel(registry, target.model));
					await settle();
					await changePersonality(fixture);
					await settle();
					await session.prompt("Back on GPT-6.2 in the new session.");
					expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
					expect(
						capture.requests.map(request => request.body.model),
						"model stints",
					).toEqual([GPT62, GPT62, GPT61, GPT62]);
					const back = leadingDeveloperTexts(logical(capture.requests).at(-1)!);
					expect(textOf(back), "the current build in the new session").toContain(PRAGMATIC);
					for (const record of records) {
						expect(textOf(headOf(record).systemPrompt), "a head the session left behind").not.toContain(
							PRAGMATIC,
						);
					}
					expect(
						committedHeads(session)
							.map(entry => headOf(entry).systemPrompt)
							.at(-1),
						"the new session's record of what the request sent",
					).toEqual(back);
				}),
			ROW_TIMEOUT_MS,
		);
	}
}
