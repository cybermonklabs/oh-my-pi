import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TextToolCallConsent, textToolCallsAllowed } from "@oh-my-pi/pi-coding-agent/session/text-tool-call-consent";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const ENABLE = "Dangerously enable for this model (saved)";
const KEEP_OFF = "Keep off (recommended)";

describe("TextToolCallConsent", () => {
	const command = "echo <a>\n\u001b[31mrm\t-rf</a>";
	const written = { tool: "bash", written: JSON.stringify({ command, timeout: 5 }), lacksIntent: false };
	const call = { kind: "calls", calls: [written] } as const;
	const on = (provider: string, id: string, baseUrl: string) =>
		buildModel({
			provider,
			id,
			name: id,
			api: "openai-completions",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
	const model = on("host", "leaky", "http://127.0.0.1:9/v1");
	const other = on("host", "other", "http://127.0.0.1:9/v1");

	function consent(answer: string | undefined, settings = Settings.isolated({})) {
		const select = vi.fn<ExtensionUIContext["select"]>(async () => answer);
		const notice = vi.fn((_message: string) => {});
		return { settings, select, notice, gate: new TextToolCallConsent({ settings, ui: () => ({ select }), notice }) };
	}

	it.each([KEEP_OFF, undefined])("stays off and is not asked twice when answered %p", async answer => {
		const { settings, select, gate } = consent(answer);
		expect(await gate.ask(call, model)).toBe(false);
		expect(await gate.ask(call, model)).toBe(false);
		expect(select).toHaveBeenCalledTimes(1);
		expect(textToolCallsAllowed(settings, model)).toBe(false);
	});

	it("keeps both outcomes per model for a later process", async () => {
		using dir = TempDir.createSync("@pi-text-call-consent-");
		const load = () => Settings.loadIsolated({ agentDir: dir.path(), cwd: dir.path() });
		const first = consent(ENABLE, await load());
		expect(await first.gate.ask(call, model)).toBe(true);
		first.gate.noteNativeCall(other);
		await first.settings.flush();

		const later = consent(ENABLE, await load());
		expect(textToolCallsAllowed(later.settings, model)).toBe(true);
		expect(textToolCallsAllowed(later.settings, other)).toBe(false);
		expect(await later.gate.ask(call, other)).toBe(false);
		expect(later.select).not.toHaveBeenCalled();
	});

	it("refuses a model an earlier process saw make a native call, and asks about one with nothing stored", async () => {
		using dir = TempDir.createSync("@pi-text-call-native-");
		const load = () => Settings.loadIsolated({ agentDir: dir.path(), cwd: dir.path() });
		const first = consent(ENABLE, await load());
		first.gate.noteNativeCall(model);
		await first.settings.flush();

		const later = consent(ENABLE, await load());
		expect(await later.gate.ask(call, model)).toBe(false);
		expect(later.select).not.toHaveBeenCalled();
		// The control: nothing is stored for `other`, so it is asked.
		expect(await later.gate.ask(call, other)).toBe(true);
		expect(later.select).toHaveBeenCalledTimes(1);
	});

	/**
	 * agent.db as a subagent worker reaches it: an async read stays open until the row answers it, a blocking read is
	 * counted (on a worker a blocking read waits for main's event loop, which a turn must not do), and writes are listed
	 * in the order they are sent.
	 */
	function heldStorage() {
		const blocking: string[] = [];
		const reads: { key: string; answer: PromiseWithResolvers<string | null> }[] = [];
		const writes: [op: string, key: string, value: string][] = [];
		const storage = {
			getCache: (key: string): string | null => {
				blocking.push(key);
				return null;
			},
			getCacheAsync: (key: string): Promise<string | null> => {
				const answer = Promise.withResolvers<string | null>();
				reads.push({ key, answer });
				return answer.promise;
			},
			setCache: (key: string, value: string, _expiresAtSec: number) => {
				writes.push(["set", key, value]);
			},
			setCacheIfAbsent: (key: string, value: string, _expiresAtSec: number) => {
				writes.push(["setIfAbsent", key, value]);
			},
		} as unknown as AgentStorageApi;
		return { blocking, reads, writes, settings: Settings.isolated({}, { storage }) };
	}

	it.each([
		["1", false, 0],
		[null, true, 1],
	])("decides only once the read of an earlier native call (%p) lands", async (stored, allowed, asked) => {
		const { blocking, reads, settings } = heldStorage();
		const { select, gate } = consent(ENABLE, settings);
		let decided = false;
		const answer = gate.ask(call, model).finally(() => {
			decided = true;
		});
		// Let every step the decision could take without the read run.
		for (let turn = 0; turn < 10; turn++) await Promise.resolve();
		expect({ reads: reads.map(read => read.key), blocking, decided, asked: select.mock.calls.length }).toEqual({
			reads: ["native-tool-calls:host/leaky"],
			blocking: [],
			decided: false,
			asked: 0,
		});
		reads[0]!.answer.resolve(stored);
		expect(await answer).toBe(allowed);
		expect(select).toHaveBeenCalledTimes(asked);
	});

	/** Let every step that does not wait for an unanswered read run. */
	async function settle(): Promise<void> {
		for (let turn = 0; turn < 10; turn++) await Promise.resolve();
	}

	it("counts a native call at once, and sends agent.db one store-unless-stored without reading it", async () => {
		const { blocking, reads, writes, settings } = heldStorage();
		const { select, gate } = consent(ENABLE, settings);
		gate.noteNativeCall(model);
		gate.noteNativeCall(model);
		// Counted at once: the model is refused without asking, and nothing waits for agent.db.
		expect(await gate.ask(call, model)).toBe(false);
		expect({ reads: reads.map(read => read.key), writes, blocking }).toEqual({
			reads: [],
			writes: [["setIfAbsent", "native-tool-calls:host/leaky", "1"]],
			blocking: [],
		});
		expect(select).not.toHaveBeenCalled();
	});

	it("sends a reset's clearing write after the native call's store, so the entry stays cleared", async () => {
		const { writes, settings } = heldStorage();
		const { gate } = consent(ENABLE, settings);
		gate.noteNativeCall(model);
		gate.set(model, undefined);
		expect(writes).toEqual([
			["setIfAbsent", "native-tool-calls:host/leaky", "1"],
			["set", "native-tool-calls:host/leaky", ""],
		]);
	});

	// As on main before: a native call is in agent.db before noteNativeCall returns, so another session on main that
	// reads agent.db next refuses the model instead of asking about it.
	it("stores a native call on main before noteNativeCall returns, so another session there refuses at once", async () => {
		using dir = TempDir.createSync("@pi-text-call-sibling-");
		const settings = await Settings.loadIsolated({ agentDir: dir.path(), cwd: dir.path() });
		const first = consent(ENABLE, settings);
		const sibling = consent(ENABLE, settings);
		first.gate.noteNativeCall(model);
		expect(settings.getStorage()?.getCache("native-tool-calls:host/leaky")).toBe("1");
		expect(await sibling.gate.ask(call, model)).toBe(false);
		expect(sibling.select).not.toHaveBeenCalled();
		expect(textToolCallsAllowed(settings, model)).toBe(false);
	});

	// As on main before: an entry an earlier session stored keeps its value and expiry; an expired or cleared one is
	// replaced.
	it.each<[string, string, number, string]>([
		["a live entry", "earlier", 3_600, "earlier"],
		["an expired entry", "earlier", -3_600, "1"],
		["a reset's cleared entry", "", -Math.floor(Date.now() / 1000), "1"],
	])(
		"keeps %p in agent.db when noting a native call, or replaces it once it lapsed",
		async (_case, value, ttl, kept) => {
			using dir = TempDir.createSync("@pi-text-call-kept-");
			const settings = await Settings.loadIsolated({ agentDir: dir.path(), cwd: dir.path() });
			const storage = settings.getStorage();
			if (!storage) throw new Error("expected agent.db");
			storage.setCache("native-tool-calls:host/leaky", value, Math.floor(Date.now() / 1000) + ttl);
			consent(ENABLE, settings).gate.noteNativeCall(model);
			expect(storage.getCache("native-tool-calls:host/leaky")).toBe(kept);
		},
	);

	it.each<[string, (gate: TextToolCallConsent, controller: AbortController) => void, boolean]>([
		["text calls set on for the model", gate => gate.set(model, true), true],
		["text calls set off for the model", gate => gate.set(model, false), false],
		["an abort", (_gate, controller) => controller.abort(), false],
	])("decides on %s without reading agent.db", async (_case, change, allowed) => {
		const { blocking, reads, settings } = heldStorage();
		const { select, gate } = consent(ENABLE, settings);
		const controller = new AbortController();
		change(gate, controller);
		const answer = gate.ask(call, model, controller.signal);
		await settle();
		expect({ reads: reads.map(read => read.key), blocking }).toEqual({ reads: [], blocking: [] });
		for (const read of reads) read.answer.resolve(null);
		expect(await answer).toBe(allowed);
		expect(select).not.toHaveBeenCalled();
	});

	it.each<[string, (gate: TextToolCallConsent, controller: AbortController) => void, string | null, boolean, number]>([
		["a native call of the model", gate => gate.noteNativeCall(model), null, false, 0],
		["text calls set off for the model", gate => gate.set(model, false), null, false, 0],
		["an abort", (_gate, controller) => controller.abort(), null, false, 0],
		// The entry the read returns is one the reset cleared, so the model is asked.
		["a reset of the model", gate => gate.set(model, undefined), "1", true, 1],
	])("decides on %s made while agent.db was being read", async (_change, change, stored, allowed, asked) => {
		const { reads, settings } = heldStorage();
		const { select, gate } = consent(ENABLE, settings);
		const controller = new AbortController();
		const answer = gate.ask(call, model, controller.signal);
		await settle();
		change(gate, controller);
		reads[0]!.answer.resolve(stored);
		expect(await answer).toBe(allowed);
		expect(select).toHaveBeenCalledTimes(asked);
	});

	it.each<[string, (gate: TextToolCallConsent) => void, string | null, string]>([
		["a reset", gate => gate.set(model, undefined), "1", "Text tool calls for host/leaky: off."],
		[
			"text calls set off",
			gate => gate.set(model, false),
			null,
			"Text tool calls for host/leaky: off, set for this model.",
		],
	])("reports the state after %s made while agent.db was being read", async (_change, change, stored, line) => {
		const { reads, settings } = heldStorage();
		const { gate } = consent(ENABLE, settings);
		const status = gate.status(model);
		await settle();
		change(gate);
		reads[0]!.answer.resolve(stored);
		expect(await status).toBe(line);
	});

	it("ignores what a cloned repository's settings allow, and still asks", async () => {
		using dir = TempDir.createSync("@pi-text-call-project-");
		await Bun.write(
			dir.join("repo/.omp/config.yml"),
			"tools:\n  textToolCalls: true\n  textToolCallModels:\n    host/leaky: true\n",
		);
		const settings = await Settings.loadIsolated({ agentDir: dir.join("agent"), cwd: dir.join("repo") });
		expect(textToolCallsAllowed(settings, model)).toBe(false);
		const { select, gate } = consent(ENABLE, settings);
		expect(await gate.ask(call, model)).toBe(true);
		expect(select).toHaveBeenCalledTimes(1);
		expect(textToolCallsAllowed(settings, other)).toBe(false);
	});

	it("carries an enabled model into subagents, spawned before or after", async () => {
		const { settings, gate } = consent(ENABLE);
		const running = createSubagentSettings(settings);
		expect(textToolCallsAllowed(running, model)).toBe(false);
		await gate.ask(call, model);
		expect(textToolCallsAllowed(running, model)).toBe(true);
		expect(textToolCallsAllowed(createSubagentSettings(settings), model)).toBe(true);
	});

	it("still asks a native caller set to an in-band dialect, which has no tools otherwise", async () => {
		const { gate } = consent(ENABLE);
		gate.noteNativeCall(model);
		expect(await gate.ask(call, model)).toBe(false);
		expect(await gate.ask({ kind: "dialect" }, model)).toBe(true);
	});

	it("takes no consent from a dialog that timed out on the enabling option", async () => {
		const { settings, select, gate } = consent(ENABLE);
		select.mockImplementationOnce(async (_title, _options, dialog) => {
			dialog?.onTimeout?.();
			return ENABLE;
		});
		expect(await gate.ask(call, model)).toBe(false);
		expect(textToolCallsAllowed(settings, model)).toBe(false);
	});

	it("never runs or asks on a host known for native calls, whatever is set, but does behind a proxy", async () => {
		const settings = Settings.isolated({
			"tools.textToolCalls": true,
			"tools.textToolCallModels": { "deepseek/deepseek-v4-pro": true },
		});
		const { select, notice, gate } = consent(ENABLE, settings);
		const official = on("deepseek", "deepseek-v4-pro", "https://api.deepseek.com/v1");
		expect(textToolCallsAllowed(settings, official)).toBe(false);
		expect([await gate.ask(call, official), await gate.ask({ kind: "dialect" }, official)]).toEqual([false, false]);
		expect(select).not.toHaveBeenCalled();
		expect(notice).not.toHaveBeenCalled();
		expect(textToolCallsAllowed(settings, on("deepseek", "deepseek-v4-pro", "http://127.0.0.1:9/v1"))).toBe(true);
	});

	it("lets a model's own entry refuse it while text calls are on for all", async () => {
		const settings = Settings.isolated({
			"tools.textToolCalls": true,
			"tools.textToolCallModels": { "host/leaky": false },
		});
		const { select, gate } = consent(ENABLE, settings);
		expect([await gate.ask(call, model), await gate.ask(call, other)]).toEqual([false, true]);
		expect(select).not.toHaveBeenCalled();
	});

	it("never asks a user who configured the setting off", async () => {
		const { select, notice, gate } = consent(ENABLE, Settings.isolated({ "tools.textToolCalls": false }));
		expect(await gate.ask(call, model)).toBe(false);
		expect(select).not.toHaveBeenCalled();
		expect(notice).not.toHaveBeenCalled();
	});

	it("asks at the first attempt with every call and argument, then reports each new attempt once", async () => {
		const { select, notice, gate } = consent(KEEP_OFF);
		const read = { tool: "read", written: '{"path":"/etc/passwd"}', lacksIntent: true };
		expect(await gate.ask({ kind: "calls", calls: [written, read] }, model)).toBe(false);
		await gate.ask({ kind: "calls", calls: [written, read] }, model);
		expect(select).toHaveBeenCalledTimes(1);
		expect(notice).not.toHaveBeenCalled();
		const [bash, second] = select.mock.calls[0]![0].split("\n  read\n");
		for (const shown of ["host/leaky", "bash", "command: echo <a>", "timeout: 5"]) expect(bash).toContain(shown);
		expect(bash).not.toContain("Intent missing");
		expect(second).toContain("path: /etc/passwd");
		expect(second).toContain("Intent missing");
		await gate.ask(call, model);
		await gate.ask(call, model);
		expect(select).toHaveBeenCalledTimes(1);
		expect(notice).toHaveBeenCalledTimes(1);
	});

	it("reports instead of asking when nobody can be asked", async () => {
		const notice = vi.fn((_message: string) => {});
		const gate = new TextToolCallConsent({ settings: Settings.isolated({}), ui: () => undefined, notice });
		expect(await gate.ask(call, model)).toBe(false);
		expect(notice).toHaveBeenCalledTimes(1);
	});

	it("forgets a model's saved choice and its native calls on reset", async () => {
		const { settings, select, gate } = consent(KEEP_OFF);
		gate.noteNativeCall(model);
		await gate.ask(call, model);
		expect(select).not.toHaveBeenCalled();
		gate.set(model, true);
		expect(textToolCallsAllowed(settings, model)).toBe(true);
		gate.set(model, undefined);
		expect(textToolCallsAllowed(settings, model)).toBe(false);
		await gate.ask(call, model);
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("asks again after an interrupt closed the question", async () => {
		const { select, gate } = consent(ENABLE);
		const abort = new AbortController();
		select.mockImplementationOnce(async () => {
			abort.abort();
			return undefined;
		});
		expect(await gate.ask(call, model, abort.signal)).toBe(false);
		expect(await gate.ask(call, model)).toBe(true);
	});

	it("shows the model's text without control sequences or extra rows", async () => {
		const { select, gate } = consent(KEEP_OFF);
		await gate.ask(call, model);
		const title = select.mock.calls[0]![0];
		expect(title).not.toMatch(/[\u001b\t]/);
		expect(title.split("\n").some(row => row.includes("<a>") && row.includes("</a>"))).toBe(true);
	});
});

describe("tool calls written as text in a session", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	const leak =
		'<｜DSML｜tool_calls>\n<｜DSML｜invoke name="read">\n<｜DSML｜parameter name="path" string="true">marker.txt</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>';

	const native = {
		tool_calls: [
			{
				index: 0,
				id: "call_native",
				type: "function",
				function: { name: "read", arguments: '{"path":"marker.txt"}' },
			},
		],
	};

	const leakWithIntent = leak.replace(
		"\n</｜DSML｜invoke>",
		'\n<｜DSML｜parameter name="i" string="true">Reading the marker</｜DSML｜parameter>\n</｜DSML｜invoke>',
	);

	async function start(
		replies: (string | typeof native)[],
		answer: string,
		supportsTools = true,
		extra: Record<string, unknown> = {},
	) {
		const model = buildModel({
			id: "deepseek-v4-pro",
			name: "DeepSeek",
			api: "openai-completions",
			provider: "text-call-host",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: false,
			supportsTools,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		kit = new LeanSessionKit("pi-text-calls-", { keys: [model.provider] });
		await Bun.write(kit.dir.join("marker.txt"), "MARKER-CONTENT\n");
		const bodies: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.startsWith(model.baseUrl)) return new Response("{}", { status: 404 });
			bodies.push(String(init?.body ?? ""));
			const reply = replies.shift() ?? "done";
			const [delta, finish_reason] =
				typeof reply === "string" ? [{ content: reply }, "stop"] : [reply, "tool_calls"];
			const chunk = { choices: [{ index: 0, delta, finish_reason }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}) as typeof fetch);
		const settings = Settings.isolated({ "compaction.enabled": false, "tools.intentTracing": false, ...extra });
		const session = await kit.start({ settings, model, toolNames: ["read"] });
		const select = vi.fn<ExtensionUIContext["select"]>(async () => answer);
		const runner = session.extensionRunner!;
		vi.spyOn(runner, "hasUI").mockReturnValue(true);
		vi.spyOn(runner, "getUIContext").mockReturnValue({ ...runner.getUIContext(), select });
		return { session, bodies, select, model };
	}

	function readResults(session: AgentSession) {
		return session.messages.flatMap(message => (message.role === "toolResult" ? [message] : []));
	}

	it("runs nothing while kept off, however often the model repeats the call", async () => {
		const { session, select } = await start([leak, leak], KEEP_OFF);
		await session.sendUserMessage("go");
		const results = readResults(session);
		expect(results.map(result => result.isError)).toEqual([true, true]);
		expect(JSON.stringify(results)).not.toContain("MARKER-CONTENT");
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("refuses the first call and runs the model's next attempt in the same turn once enabled", async () => {
		const { session, select } = await start([leak, leak], ENABLE);
		await session.sendUserMessage("go");
		const results = readResults(session);
		expect(results.map(result => result.isError)).toEqual([true, false]);
		expect(JSON.stringify(results[1])).toContain("MARKER-CONTENT");
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("refuses a text call without asking once the model made a native one", async () => {
		const { session, select } = await start([native, leak], ENABLE);
		await session.sendUserMessage("go");
		expect(readResults(session).map(result => result.isError)).toEqual([false, true]);
		expect(select).not.toHaveBeenCalled();
	});

	const enabled = { "tools.textToolCallModels": { "text-call-host/deepseek-v4-pro": true } };

	it("refuses an enabled model's call without the injected intent, and runs the one that has it", async () => {
		const { session, select } = await start([leak, leakWithIntent], ENABLE, true, {
			...enabled,
			"tools.intentTracing": true,
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		await session.sendUserMessage("go");
		expect(readResults(session).map(result => result.isError)).toEqual([true, false]);
		expect(select).not.toHaveBeenCalled();
		expect(notices.filter(notice => notice.includes("Intent missing"))).toHaveLength(1);
	});

	it("does not look for an intent while intent tracing is off", async () => {
		const { session } = await start([leak], ENABLE, true, enabled);
		await session.sendUserMessage("go");
		expect(readResults(session).map(result => result.isError)).toEqual([false]);
	});

	it("takes no consent from an intent: the call stays refused and the model still off", async () => {
		const { session, select, model } = await start([leakWithIntent, leakWithIntent], KEEP_OFF, true, {
			"tools.intentTracing": true,
		});
		await session.sendUserMessage("go");
		expect(readResults(session).map(result => result.isError)).toEqual([true, true]);
		expect(select).toHaveBeenCalledTimes(1);
		expect(session.agent.allowsTextToolCalls(model)).toBe(false);
	});

	it("is switched by /text-tools for the current model", async () => {
		const { session, model } = await start([leak, "done", leak], ENABLE, true, {});
		const output: string[] = [];
		const run = (text: string) =>
			executeAcpBuiltinSlashCommand(text, {
				session,
				settings: session.settings,
				output: (message: string) => {
					output.push(message);
				},
			} as unknown as SlashCommandRuntime);
		await run("/text-tools on");
		expect(session.agent.allowsTextToolCalls(model)).toBe(true);
		await session.sendUserMessage("go");
		await run("/text-tools off");
		await session.sendUserMessage("again");
		expect(readResults(session).map(result => result.isError)).toEqual([false, true]);
		await run("/text-tools");
		expect(output.map(line => /: (on|off)/.exec(line)?.[1])).toEqual(["on", "off", "off"]);
	});

	it("keeps an enabled model enabled past a native call, and no other model", async () => {
		const { session, select, model } = await start([leak, native, leak], ENABLE);
		await session.sendUserMessage("go");
		expect(readResults(session).map(result => result.isError)).toEqual([true, false, false]);
		expect(select).toHaveBeenCalledTimes(1);
		expect(session.agent.allowsTextToolCalls(model)).toBe(true);
		expect(session.agent.allowsTextToolCalls({ ...model, id: "other" })).toBe(false);
	});

	it.each([
		[ENABLE, true],
		[KEEP_OFF, false],
	])("asks before the first turn of a model without native tools: %s", async (answer, allowed) => {
		const { session, bodies, select } = await start([leak], answer, false);
		await session.sendUserMessage("go");
		expect(select).toHaveBeenCalledTimes(1);
		expect(bodies[0]!.includes("<tools>")).toBe(allowed);
		expect(JSON.parse(bodies[0]!).tools).toBeUndefined();
		expect(JSON.stringify(readResults(session)).includes("MARKER-CONTENT")).toBe(allowed);
	});
});
