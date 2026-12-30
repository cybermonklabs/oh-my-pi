/**
 * Tool changes on a prefix-bound GPT-6.2 session: an added tool goes as an `additional_tools` item at the end of
 * `input` and the request's `tools` keep the first request's declarations; a strict-schema refusal retries with the
 * same declarations, strict removed. Both GPT-6.2 targets run: the gateway (a models.yml provider) and
 * api.openai.com. Opus and GPT-6.1 are the control rows.
 */
import { expect } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTodoEnabled, cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	APPEND_ONLY_TARGETS,
	call,
	committedHeads,
	defaultSettings,
	expectAddedTool,
	expectPrefix,
	expectUnchangedTools,
	headToolNames,
	inventory,
	logical,
	lookupTool,
	settleSettingsChange,
	strictFallbackRow,
	strictRejection,
	toolNames,
	withoutStrict,
} from "./harness";

for (const pattern of [false, true]) {
	inventory(pattern ? "tool-added-with-pattern" : "tool-added", () => ({
		count: 3,
		async drive({ session }) {
			await session.prompt("First turn.");
			await session.refreshRpcHostTools([lookupTool(pattern)]);
			await session.prompt("After adding the tool.");
			await session.prompt("One more turn.");
		},
		assert(requests) {
			const [first, added, later] = logical(requests);
			expectAddedTool(first!, added!, "lookup_record");
			expect(
				later!.input?.filter(item => item.type === "additional_tools"),
				"added declaration repeated",
			).toHaveLength(1);
		},
	}));
}

inventory("tool-removed", () => ({
	count: 3,
	reply(_request, turn, messages) {
		return turn === 2 ? call(turn, messages, "lookup_record", { i: "Look up a record", key: "A" }) : undefined;
	},
	async drive({ session }) {
		await session.refreshRpcHostTools([lookupTool()]);
		await session.prompt("First turn.");
		await session.refreshRpcHostTools([]);
		await session.prompt("Try the removed tool.");
	},
	assert(requests, { session }) {
		const [first, removed, result] = logical(requests);
		expect(first!.tools, "the removed tool was not initially declared").toContainEqual(
			expect.objectContaining({ name: "lookup_record" }),
		);
		expect(removed!.tools, "the removed tool was no longer declared").toContainEqual(
			expect.objectContaining({ name: "lookup_record" }),
		);
		expect(
			session.messages.find(message => message.role === "toolResult" && message.toolName === "lookup_record"),
			"the removed tool call was not refused",
		).toMatchObject({ isError: true });
		expect(
			result!.input
				?.filter(item => item.type === "function_call_output")
				.map(item => JSON.stringify(item))
				.join(""),
			"refusal sent to the provider",
		).not.toContain("lookup completed");
	},
}));

inventory("tool-added-by-settings", () => ({
	count: 3,
	options: { toolNames: undefined, settings: Settings.isolated({ ...defaultSettings, "todo.enabled": false }) },
	async drive({ session, settings, setClock }) {
		await session.prompt("First turn.");
		cfgTodoEnabled.override(settings, true);
		// The SDK's settings listeners reconcile the built-in tools and propose a head refresh from a queued microtask;
		// one microtask turn lets them start, and this reconcile queues behind them.
		await Promise.resolve();
		await session.reconcileBuiltinTools();
		await session.prompt("After enabling the todo tool.");
		setClock(7);
		await session.prompt("After the hold deadline.");
	},
	assert(requests) {
		const [first, early, due] = logical(requests);
		const changed = [early!, due!].find(request => request.input?.some(item => item.type === "additional_tools"));
		if (!changed) throw new Error("Enabling todo did not append an additional_tools declaration");
		expectAddedTool(first!, changed, "todo");
	},
}));

inventory("declaration-changed", () => ({
	count: 3,
	async drive({ session, settings, setClock }) {
		await session.prompt("First turn.");
		cfgToolsMaxTimeout.override(settings, 120);
		await settleSettingsChange(session);
		await session.prompt("After changing the bash timeout.");
		setClock(7);
		await session.prompt("After the hold deadline.");
	},
	assert(requests) {
		expect(
			logical(requests)
				.flatMap(request => request.input ?? [])
				.filter(item => item.type === "additional_tools"),
			"changed declaration was re-added as a new tool",
		).toEqual([]);
	},
}));

inventory("strict-fallback", target => strictFallbackRow(target, false));

for (const { name, message, grammar } of [
	{ name: "unnamed strict-schema error", message: "mixed values for 'strict'", grammar: false },
	{ name: "compiled grammar overflow", message: "The compiled grammar is too large.", grammar: true },
]) {
	inventory(
		`first request retries without strict after ${name}`,
		() => ({
			customPrefix: true,
			modelsYml: grammar
				? models =>
						models.replace(
							"compat: {supportsDeveloperRole: true}",
							"compat: {supportsDeveloperRole: true, retryWithoutStrictOnGrammarError: true}",
						)
				: undefined,
			reply(_request, turn) {
				if (turn === 1) {
					return Response.json({ error: { type: "invalid_request_error", message } }, { status: 400 });
				}
			},
			async drive({ session }) {
				expect(committedHeads(session), "a head was recorded before the first request").toEqual([]);
				await session.prompt("First request with strict tools.");
			},
			assert(requests, { session }) {
				const [rejected, retry] = logical(requests);
				expect(rejected!.tools).toContainEqual(expect.objectContaining({ strict: true }));
				const expected = withoutStrict(rejected!);
				expectPrefix(expected, retry ?? {});
				expectPrefix(retry!, expected);
				expect(requests, "one rejected request and one retry").toHaveLength(2);
				const records = committedHeads(session);
				expect(records, "the retry's head was not recorded once").toHaveLength(1);
				expect(headToolNames(records[0]), "the recorded head's tools").toEqual(toolNames(expected));
			},
		}),
		APPEND_ONLY_TARGETS,
	);
}

for (const added of [true, false]) {
	inventory(
		added ? "strict-fallback ignores an additional tool" : "strict-fallback ignores an unknown tool",
		() => {
			const tool = lookupTool(true);
			const rejectedName = added ? tool.name : "unknown_record";
			let recordsBefore: SessionEntry[];
			// Read before the first fixture is disposed: a child restart verifies against that disposed fixture.
			let recordsAfter: SessionEntry[];
			return {
				customPrefix: true,
				reply(_request, turn) {
					return turn === 3 ? strictRejection(rejectedName) : undefined;
				},
				async drive({ session }) {
					await session.prompt("First request with strict tools.");
					if (added) await session.refreshRpcHostTools([tool]);
					await session.prompt("Before the rejected request.");
					recordsBefore = committedHeads(session);
					await session.prompt("Request rejected for a tool outside the kept declarations.");
					await session.prompt("First request after the rejection.");
					await session.prompt("Second request after the rejection.");
					recordsAfter = committedHeads(session);
				},
				restarts: added
					? [
							{
								options: {},
								async drive({ session }) {
									await session.refreshRpcHostTools([tool]);
									await session.prompt("After reopening with the additional tool.");
								},
							},
						]
					: [{ child: { prompt: "After restarting.", secret: "" } }],
				assert(requests) {
					const [first, before, rejected, ...later] = logical(requests);
					for (const [index, request] of later.entries()) {
						expectUnchangedTools(rejected!, request, `request ${index + 1} after the 400`);
					}
					expectUnchangedTools(first!, rejected!, "first request and rejected request");
					expect(later, "two more turns and a restart, with no strict fallback retry").toHaveLength(3);
					expect(rejected!.tools, "kept declarations must be strict").toContainEqual(
						expect.objectContaining({ strict: true }),
					);
					expect(rejected!.tools, "the named tool is not among the kept strict declarations").not.toContainEqual(
						expect.objectContaining({ name: rejectedName, strict: true }),
					);
					if (added) expectAddedTool(first!, before!, rejectedName);
					expect(recordsBefore, "the original head was recorded").toHaveLength(1);
					expect(recordsAfter, "the 400 must not add a head").toEqual(recordsBefore);
				},
			};
		},
		APPEND_ONLY_TARGETS,
	);
}
