/**
 * Another writer commits a patch to entries this session holds: an elide pass replaces a note that held a secret, a
 * prune pass blanks a tool result's body, a retry saga records the recovery of a failed reply, a patch removes a
 * reply's tool call. A request is prepared from history that holds every patch committed before it: the prompt's
 * first request and the request after a tool call during which the patch came carry neither removed value. A patch
 * that removes a tool call leaves the live messages as a reload builds them. A reshape of the live messages changes
 * only the patched entries and their carriers: the failed reply turn recovery keeps and its continue reminder stay.
 * A context build that fails after the write leaves the patch pending, and a reshape that a holder of the older live
 * messages puts back is redone. Each case runs on file storage and on SQL storage that claims sessions (SQLite, and
 * PostgreSQL and MySQL where the run provides them); the other writer is a second bun process: on file storage one
 * that takes no lease and appends its records by hand, on SQL storage one whose storage claims nothing.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai/types";
import { getLeftOutTurns } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { CONTINUE_REMINDER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const SQL_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/sql-session-storage.ts");
const ENTRY_PATCHES_MODULE = path.join(import.meta.dir, "../../src/session/entry-patches.ts");

const REVOKED_NOTE = "SYNTHETIC_REVOKED_SECRET_K8FZ";
const RESULT = "SYNTHETIC_REMOVED_TOOL_BODY_X7FR";
const FAILED_G = "SEED FAILED G";
/** A retry saga's recovery of a failed reply: the context leaves the reply out. */
const RECOVERY = {
	kind: "auto-retry",
	status: "recovered",
	attempt: 1,
	recoveredAt: "2026-12-25T00:00:00.000Z",
	recovery: "plain",
	note: "recovered",
};
const model = {
	...getBundledModel("openai", "gpt-4o-mini")!,
	api: "openai-completions",
} as Model<"openai-completions">;
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const SEED_CALL = { type: "toolCall", name: "probe_tool", id: "call_seed", arguments: {} } as const;
/** The tool call the failed reply made, with `failedCall`, and its result's text. */
const FAILED_CALL = { type: "toolCall", name: "probe_tool", id: "call_failed", arguments: {} } as const;
const FAILED_CALL_RESULT = "FAILED_CALL_RESULT";
const encoder = new TextEncoder();

/** The key the probe's requests carry: the provider they reach is a fetch stub. */
function probeApiKey(): string {
	return "test-key";
}

type Backend = { name: string; adapter: "file" | SqlSessionStorageAdapter; url?: string };
const backends: Backend[] = [
	{ name: "file storage", adapter: "file" },
	{ name: "SQLite storage", adapter: "sqlite" },
	...(process.env.OMP_TEST_SQL_POSTGRES_URL
		? [{ name: "PostgreSQL storage", adapter: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL }]
		: []),
	...(process.env.OMP_TEST_SQL_MYSQL_URL
		? [{ name: "MySQL storage", adapter: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL }]
		: []),
];

/**
 * What the other writer commits: entry patches, and a prune record of tool results. With `unbreak`, it first drops
 * the line a writer broke off (see `seedAndResume`), so its own write is an append, not a whole rewrite. With
 * `rewrite`, it rewrites the journal whole instead: by hand, the stored text with each `replace` pair's first value
 * replaced by its second and, with `swap`, the two lines holding its two values swapped, written over the journal,
 * or, on SQL storage, by a session manager that patches and then calls
 * `rewriteEntries`, which writes the patch's effect into the entry's own line. With `probe`, it appends a record that
 * changes no entry (after the hand rewrite, when there is one).
 */
interface Commit {
	patches: unknown[];
	prune?: { results: { entryId: string; notice: string; prunedAt: number }[] };
	unbreak?: boolean;
	rewrite?: { replace: [string, string][]; swap?: [string, string]; by: "hand" | "manager" };
	probe?: boolean;
}

/**
 * The other writer, a second bun process. On file storage it takes no lease and appends its records by hand after
 * the journal's last line; on SQL storage it opens the session through a storage that claims nothing.
 */
function writerScript(): string {
	return [
		'import * as fs from "node:fs";',
		'import * as path from "node:path";',
		'import { SQL } from "bun";',
		`import { toEntryPatchData } from ${JSON.stringify(ENTRY_PATCHES_MODULE)};`,
		`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
		`import { SqlSessionStorage } from ${JSON.stringify(SQL_STORAGE_MODULE)};`,
		"const work = JSON.parse(process.argv[2]);",
		"const rewrite = work.commit.rewrite;",
		"const replaced = text => {",
		"	for (const [from, to] of rewrite.replace) {",
		"		if (!text.includes(from)) throw new Error(`The journal does not hold ${from}`);",
		"		text = text.replaceAll(from, to);",
		"	}",
		"	if (rewrite.swap) {",
		'		const lines = text.split("\\n");',
		"		const [a, b] = rewrite.swap.map(marker => lines.findIndex(line => line.includes(marker)));",
		'		if (a < 0 || b < 0) throw new Error("The journal does not hold both lines to swap");',
		"		[lines[a], lines[b]] = [lines[b], lines[a]];",
		'		text = lines.join("\\n");',
		"	}",
		"	return text;",
		"};",
		"const record = (fields, parentId) => ({",
		"	...fields,",
		'	id: crypto.randomUUID().replaceAll("-", "").slice(0, 8),',
		"	parentId,",
		"	timestamp: new Date().toISOString(),",
		"});",
		"/** The rewritten text, with the probe record after its last line when asked. */",
		"const handRewritten = text => {",
		"	let next = replaced(text);",
		'	const last = JSON.parse(next.trimEnd().split("\\n").at(-1)).id;',
		'	if (work.commit.probe) next += JSON.stringify(record({ type: "custom", customType: "probe", data: {} }, last)) + "\\n";',
		"	return next;",
		"};",
		"if (work.adapter === 'file') {",
		"	if (rewrite) {",
		'		fs.writeFileSync(work.file, handRewritten(fs.readFileSync(work.file, "utf8")));',
		"	} else {",
		"		if (work.commit.unbreak) {",
		'			const kept = fs.readFileSync(work.file, "utf8").split("\\n").filter(line => !line.includes(\'"id":"broken0\'));',
		'			fs.writeFileSync(work.file, kept.join("\\n"));',
		"		}",
		'		const text = fs.readFileSync(work.file, "utf8");',
		'		let parentId = JSON.parse(text.trimEnd().split("\\n").at(-1)).id;',
		"		const lines = [];",
		"		const append = fields => {",
		'			const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);',
		"			lines.push(JSON.stringify({ ...fields, id, parentId, timestamp: new Date().toISOString() }));",
		"			parentId = id;",
		"		};",
		'		if (work.commit.probe) append({ type: "custom", customType: "probe", data: {} });',
		'		else append({ type: "custom", customType: "entry_patch", data: toEntryPatchData(work.commit.patches) });',
		'		if (work.commit.prune) append({ type: "custom", customType: "tool_result_prune", data: work.commit.prune });',
		'		fs.appendFileSync(work.file, lines.join("\\n") + "\\n");',
		"	}",
		"} else {",
		"	const client = new SQL(work.url);",
		"	const storage = await SqlSessionStorage.create({ client, table: work.table, adapter: work.adapter, claims: false });",
		"	if (rewrite?.by === 'hand') {",
		"		await storage.writeText(work.file, handRewritten(await storage.readText(work.file)));",
		"		await storage.drain();",
		"	} else {",
		"		if (work.commit.unbreak) {",
		"			const text = await storage.readText(work.file);",
		'			await storage.writeText(work.file, text.split("\\n").filter(line => !line.includes(\'"id":"broken0\')).join("\\n"));',
		"			await storage.drain();",
		"		}",
		"		const manager = await SessionManager.open(work.file, path.dirname(work.file), storage, { suppressBreadcrumb: true, throwIfMissing: true });",
		"		await manager.patchEntries(work.commit.patches);",
		'		if (work.commit.prune) manager.appendCustomEntry("tool_result_prune", work.commit.prune);',
		'		if (work.commit.probe) manager.appendCustomEntry("probe", {});',
		"		if (rewrite) await manager.rewriteEntries();",
		"		await manager.flush();",
		"		await storage.drain();",
		'		if (manager.getSessionFile() !== work.file) throw new Error("The writer changed the session key");',
		"		await manager.close();",
		"	}",
		"	await client.end();",
		"}",
		"process.stdout.write(JSON.stringify({ pid: process.pid }));",
	].join("\n");
}

function delta(value: Record<string, unknown>, finishReason: string | null = null): Uint8Array {
	const chunk = { id: "chatcmpl-probe", object: "chat.completion.chunk", created: 0, model: model.id };
	return encoder.encode(
		`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: value, finish_reason: finishReason }] })}\n\n`,
	);
}

/** The text of the left-out turns the messages carry. */
function carriedTextsOf(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		(getLeftOutTurns(message) ?? []).flatMap(turn =>
			"content" in turn && Array.isArray(turn.content)
				? turn.content.flatMap(part => (part.type === "text" ? [part.text] : []))
				: [],
		),
	);
}

/** The roles and text of each message, in order. */
function shapeOf(messages: readonly AgentMessage[]): string[] {
	return messages.map(message => {
		if (!("content" in message)) return message.role;
		const content = message.content;
		const text =
			typeof content === "string"
				? content
				: content
						.map(part => (part.type === "text" ? part.text : part.type === "toolCall" ? `[${part.id}]` : ""))
						.join("");
		return `${message.role}:${text}`;
	});
}

for (const backend of backends) {
	describe(`a patch another writer committed before a prompt (${backend.name})`, () => {
		let settingsState: SettingsTestState | undefined;
		let dir: TempDir;
		let client: SQL | undefined;
		let storage: SessionStorage;
		let table: string;
		let url: string | undefined;
		let auth: AuthStorage;
		let live: AgentSession | undefined;

		beforeEach(async () => {
			settingsState = beginSettingsTest();
			dir = TempDir.createSync("@omp-foreign-patch-request-");
			setAgentDir(dir.join("agent"));
			table = `omp_patch_${process.pid}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
			url = backend.adapter === "sqlite" ? `sqlite:${dir.join("sessions.db")}` : backend.url;
			client = url ? new SQL(url) : undefined;
			storage =
				backend.adapter === "file"
					? new FileSessionStorage()
					: await SqlSessionStorage.create({ client: client!, table, adapter: backend.adapter, claims: true });
			auth = await AuthStorage.create(dir.join("auth.db"));
			auth.keys.setRuntime("openai", "test-key");
		});

		afterEach(async () => {
			await live?.dispose();
			live = undefined;
			auth.close();
			await storage.drain();
			if (client) {
				await dropSessionStoreTables(client, table);
				await client.end();
			}
			restoreSettingsTestState(settingsState);
			settingsState = undefined;
			dir.removeSync();
		});

		/**
		 * A session with an answered tool call, a note that holds a secret and a failed reply the context carries on
		 * the prompt before it; this session resumes it. With `synthetic`, the tool call's result is a placeholder
		 * for a call that never ran, as an aborted turn leaves one; with `emptyResult`, its text is empty. With
		 * `failedCall`, the failed reply made a tool call, which a result answers; with `labels`, the note has those
		 * labels, one record each, in that order.
		 */
		async function seedAndResume(
			options: {
				synthetic?: boolean;
				malformed?: boolean;
				emptyResult?: boolean;
				failedCall?: boolean;
				labels?: string[];
			} = {},
		): Promise<{
			file: string;
			manager: SessionManager;
			call: string;
			result: string;
			done: string;
			note: string;
			failed: string;
		}> {
			const creator = SessionManager.create(dir.path(), path.join(getSessionsDir(), "--probe--"), storage);
			await creator.ensureOnDisk();
			const user = (content: string) => creator.appendMessage({ role: "user", content, timestamp: Date.now() });
			const reply = (
				text: string,
				stopReason: AssistantMessage["stopReason"],
				tool = false,
				call: typeof SEED_CALL | typeof FAILED_CALL = SEED_CALL,
			) =>
				creator.appendMessage({
					role: "assistant",
					content: [{ type: "text", text }, ...(tool ? [call] : [])],
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
					usage,
					stopReason,
					...(stopReason === "error" ? { errorMessage: "seed failure" } : {}),
				});
			user("seed tool input");
			const call = reply("seed calling the tool", "toolUse", true);
			const result = creator.appendMessage({
				role: "toolResult",
				toolCallId: SEED_CALL.id,
				toolName: SEED_CALL.name,
				content: [{ type: "text", text: options.emptyResult ? "" : RESULT }],
				isError: options.synthetic === true,
				...(options.synthetic ? { details: { __synthetic: true, source: "assistant_stop_aborted" } } : {}),
				timestamp: Date.now(),
			});
			const done = reply("seed tool complete", "stop");
			const note = creator.appendCustomMessageEntry("secret_note", REVOKED_NOTE, true);
			for (const label of options.labels ?? []) creator.appendLabelChange(note, label);
			user("seed failed input");
			const failed = reply(FAILED_G, "error", options.failedCall === true, FAILED_CALL);
			if (options.failedCall) {
				creator.appendMessage({
					role: "toolResult",
					toolCallId: FAILED_CALL.id,
					toolName: FAILED_CALL.name,
					content: [{ type: "text", text: FAILED_CALL_RESULT }],
					isError: false,
					timestamp: Date.now(),
				});
			}
			user("seed completed input");
			reply("seed completed reply", "stop");
			await creator.flush();
			const file = creator.getSessionFile()!;
			await creator.close();
			await storage.drain();
			if (options.malformed) {
				// A line a writer broke off mid-record: the resume tolerates it and requires a whole rewrite.
				const lines = (await storage.readText(file)).trimEnd().split("\n");
				lines.splice(lines.length - 2, 0, '{"type":"message","id":"broken0');
				await storage.writeText(file, `${lines.join("\n")}\n`);
				await storage.drain();
			}
			const manager = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			manager.claimForWriting();
			return { file, manager, call, result, done, note, failed };
		}

		/** The other writer commits `commit` to `file` and exits. */
		async function commitElsewhere(file: string, commit: Commit): Promise<number> {
			const script = path.join(dir.path(), "writer.ts");
			await Bun.write(script, writerScript());
			const work = { adapter: backend.adapter, url, table, file, commit };
			const child = Bun.spawn([process.execPath, script, JSON.stringify(work)], {
				stdout: "pipe",
				stderr: "pipe",
				env: process.env,
			});
			const [exit, out, err] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			if (exit !== 0) throw new Error(`The other writer failed (${exit}): ${err}`);
			return type({ pid: "number" }).assert(JSON.parse(out)).pid;
		}

		/** A session over `manager` whose provider is `fetchProbe`; `overrides` are settings on top of the probe's own. */
		function session(
			manager: SessionManager,
			fetchProbe: typeof fetch,
			onTool: () => Promise<void> = async () => {},
			overrides: Record<string, unknown> = {},
		): AgentSession {
			const streamFn: StreamFn = (activeModel, context, options) =>
				streamOpenAICompletions(activeModel as Model<"openai-completions">, context, {
					...options,
					apiKey: probeApiKey(),
					fetch: fetchProbe,
				});
			const tool: AgentTool = {
				name: "probe_tool",
				label: "Probe",
				description: "A tool of the probe",
				parameters: type({}),
				execute: async () => {
					await onTool();
					return { content: [{ type: "text", text: "LIVE_TOOL_RESULT" }] };
				},
			};
			const agent = new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				streamFn,
				initialState: { model, systemPrompt: ["Probe"], tools: [tool] },
			});
			live = new AgentSession({
				agent,
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...overrides }),
				modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
			});
			agent.replaceMessages(manager.buildSessionContext().messages);
			return live;
		}

		/**
		 * A provider that answers request `n` with `script[n]`: `TOOL` a call of the probe tool, any other text a reply
		 * that ends the turn. The request bodies it was sent, serialized.
		 */
		function probe(script: readonly string[]): { fetchProbe: typeof fetch; payloads: string[] } {
			const payloads: string[] = [];
			const fetchProbe = (async (_input: unknown, init?: RequestInit) => {
				if (typeof init?.body !== "string") throw new Error("The provider did not serialize the request");
				const answer = script[payloads.length] ?? "RUN_COMPLETE";
				payloads.push(init.body);
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							if (answer === "TOOL") {
								const call = { index: 0, id: "call_live", type: "function" };
								const fn = { name: "probe_tool", arguments: "{}" };
								controller.enqueue(delta({ tool_calls: [{ ...call, function: fn }] }));
								controller.enqueue(delta({}, "tool_calls"));
							} else {
								controller.enqueue(delta({ role: "assistant", content: answer }));
								controller.enqueue(delta({}, "stop"));
							}
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}) as typeof fetch;
			return { fetchProbe, payloads };
		}

		it.each([
			{ journal: "its journal", malformed: false },
			{ journal: "a journal whose resume tolerated a malformed record", malformed: true },
		])(
			"sends the prompt's first request without the values the patch removed, on $journal",
			async ({ malformed }) => {
				const { file, manager, result, note } = await seedAndResume({ malformed });
				const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
				const agentSession = session(manager, fetchProbe);
				// Conversions an earlier request kept, by message: the request after the patch must not reuse them.
				convertToLlm(agentSession.messages);
				const writer = await commitElsewhere(file, {
					patches: [{ entryId: note, entry: { content: "SAFE_NOTE" } }],
					prune: { results: [{ entryId: result, notice: "SAFE_PRUNE_NOTICE", prunedAt: Date.now() }] },
					// This session's resume tolerated the broken line; the other writer, which drops it, only appends.
					unbreak: malformed,
				});

				await agentSession.prompt("first prompt after the other writer's commit");
				await agentSession.waitForIdle();

				const first = payloads[0] ?? "";
				expect({
					otherProcess: writer !== process.pid,
					sameJournal: manager.getSessionFile() === file,
					requests: payloads.length,
					secret: first.includes(REVOKED_NOTE),
					result: first.includes(RESULT),
					safeNote: first.includes("SAFE_NOTE"),
					pruneNotice: first.includes("SAFE_PRUNE_NOTICE"),
				}).toEqual({
					otherProcess: true,
					sameJournal: true,
					requests: 1,
					secret: false,
					result: false,
					safeNote: true,
					pruneNotice: true,
				});
			},
			60_000,
		);

		it("replaces a frozen live copy of a patched note, so the requests carry the patch", async () => {
			const { file, manager, note } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE", "RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			// A holder of the live messages froze the note's copy.
			const frozen = agentSession.messages.find(
				message => message.role === "custom" && message.customType === "secret_note",
			);
			if (!frozen) throw new Error("Expected the note's copy in the live messages");
			Object.freeze(frozen);
			await commitElsewhere(file, { patches: [{ entryId: note, entry: { content: "SAFE_NOTE" } }] });

			await agentSession.prompt("first prompt after the patch");
			await agentSession.waitForIdle();
			await agentSession.prompt("second prompt after the patch");
			await agentSession.waitForIdle();

			expect({
				requests: payloads.length,
				secret: payloads.map(payload => payload.includes(REVOKED_NOTE)),
				safeNote: payloads.map(payload => payload.includes("SAFE_NOTE")),
				frozenStillLive: agentSession.messages.includes(frozen),
			}).toEqual({ requests: 2, secret: [false, false], safeNote: [true, true], frozenStillLive: false });
		}, 60_000);

		it("sends a tool result as a patch of its prune time alone changed it, though an earlier request converted it", async () => {
			const { file, manager, result } = await seedAndResume({ emptyResult: true });
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			const stored = manager.getEntries().find(entry => entry.id === result);
			if (stored?.type !== "message") throw new Error("Expected the tool result's entry");
			// The live messages share the stored tool result, and an earlier request kept its conversion.
			const shared = agentSession.messages.includes(stored.message);
			const before = JSON.stringify(convertToLlm(agentSession.messages));
			// A pruned result's text blocks go out as one, "[Output truncated]" for an empty one.
			await commitElsewhere(file, { patches: [{ entryId: result, message: { prunedAt: Date.now() } }] });

			await agentSession.prompt("first prompt after the prune time patch");
			await agentSession.waitForIdle();

			expect({
				shared,
				truncatedBefore: before.includes("[Output truncated]"),
				requests: payloads.length,
				truncated: (payloads[0] ?? "").includes("[Output truncated]"),
			}).toEqual({ shared: true, truncatedBefore: false, requests: 1, truncated: true });
		}, 60_000);

		it("sends no request while the journal another writer changed cannot be read", async () => {
			const { file, manager, note } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE", "RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			// This session's input is written before the other writer commits, so the first read of the journal after
			// the commit is the check before the request (a write of this session's that met the change first would
			// recover through its own read).
			const input: AgentMessage = { role: "user", content: "a request after the patch", timestamp: Date.now() };
			manager.appendMessage(input);
			agentSession.agent.appendMessage(input);
			await manager.flush();
			await storage.drain();
			await commitElsewhere(file, { patches: [{ entryId: note, entry: { content: "SAFE_NOTE" } }] });
			// Every read of the journal's bytes fails until that check returns; the stored size still reads, so the
			// change is known.
			let unreadable = true;
			let failedReads = 0;
			const failWhileUnreadable =
				<A extends unknown[], R>(read: (...args: A) => R) =>
				(...args: A): R => {
					if (unreadable) {
						failedReads++;
						throw new Error("SYNTHETIC UNREADABLE JOURNAL");
					}
					return read(...args);
				};
			for (const name of ["readTextRangeSync", "readTextRefreshingCapped", "readChunks"] as const) {
				const read = storage[name]?.bind(storage);
				if (read)
					spyOn(storage, name).mockImplementation(failWhileUnreadable(read as (...args: unknown[]) => never));
			}
			const takeIn = manager.takeInForeignWrites.bind(manager);
			let checks = 0;
			spyOn(manager, "takeInForeignWrites").mockImplementation(async () => {
				checks++;
				try {
					return await takeIn();
				} finally {
					unreadable = false;
				}
			});

			// The request for the input already written: nothing of this session's is written before the check.
			await agentSession.agent.continue().catch(() => undefined);
			await agentSession.waitForIdle();
			const requestsWhileUnread = payloads.length;
			await agentSession.prompt("prompt once it can be read");
			await agentSession.waitForIdle();

			expect({
				checked: checks > 0,
				failedReads: failedReads > 0,
				requestsWhileUnread,
				sameJournal: manager.getSessionFile() === file,
				secret: payloads.map(payload => payload.includes(REVOKED_NOTE)),
				safeNote: payloads.map(payload => payload.includes("SAFE_NOTE")),
			}).toEqual({
				checked: true,
				failedReads: true,
				requestsWhileUnread: 0,
				sameJournal: true,
				secret: [false],
				safeNote: [true],
			});
		}, 60_000);

		it.each([
			{ result: "a tool's result", synthetic: false },
			{ result: "a placeholder for a call that never ran", synthetic: true },
		])(
			"gives the live messages a reload's replay of a reply the patch removed the call from, and $result",
			async ({ synthetic }) => {
				const { file, manager, call } = await seedAndResume({ synthetic });
				const agentSession = session(manager, (async () => {
					throw new Error("No request is made");
				}) as unknown as typeof fetch);
				const before = shapeOf(agentSession.messages);
				await commitElsewhere(file, {
					patches: [{ entryId: call, message: { content: [{ type: "text", text: "seed calling the tool" }] } }],
				});

				manager.appendCustomEntry("probe", {});
				await manager.flush();
				const liveShape = shapeOf(agentSession.messages);
				const reloaded = await SessionManager.open(file, path.dirname(file), storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				const reloadShape = shapeOf(reloaded.buildSessionContext().messages);
				await reloaded.close();

				expect({
					sameJournal: manager.getSessionFile() === file,
					callBefore: before.includes(`assistant:seed calling the tool[${SEED_CALL.id}]`),
					resultBefore: before.includes(`toolResult:${RESULT}`),
					live: liveShape,
				}).toEqual({ sameJournal: true, callBefore: true, resultBefore: true, live: reloadShape });
				expect({
					callAfter: liveShape.some(line => line.includes(`[${SEED_CALL.id}]`)),
					// A reload keeps a tool's own result and leaves out a placeholder whose call no reply holds.
					resultAfter: liveShape.includes(`toolResult:${RESULT}`),
				}).toEqual({ callAfter: false, resultAfter: !synthetic });
			},
			60_000,
		);

		it.each([
			{ also: "alone", failedCall: false },
			{ also: "with the tool result its call has, which one carrier carried with it", failedCall: true },
		])(
			"puts back a failed reply a continuation patch keeps, as a reload does, $also",
			async ({ failedCall }) => {
				const { file, manager, failed } = await seedAndResume({ failedCall });
				const agentSession = session(manager, (async () => {
					throw new Error("No request is made");
				}) as unknown as typeof fetch);
				const before = { shape: shapeOf(agentSession.messages), carried: carriedTextsOf(agentSession.messages) };
				await commitElsewhere(file, { patches: [{ entryId: failed, message: { continued: true } }] });

				manager.appendCustomEntry("probe", {});
				await manager.flush();
				const liveShape = shapeOf(agentSession.messages);
				const reloaded = await SessionManager.open(file, path.dirname(file), storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				const reloadShape = shapeOf(reloaded.buildSessionContext().messages);
				await reloaded.close();

				expect({
					sameJournal: manager.getSessionFile() === file,
					ownBefore: before.shape.includes(`assistant:${FAILED_G}`),
					carriedBefore: before.carried.includes(FAILED_G),
					live: liveShape,
					carried: carriedTextsOf(agentSession.messages).includes(FAILED_G),
				}).toEqual({
					sameJournal: true,
					ownBefore: false,
					carriedBefore: true,
					live: reloadShape,
					carried: false,
				});
				expect(liveShape).toContain(`assistant:${FAILED_G}${failedCall ? `[${FAILED_CALL.id}]` : ""}`);
				if (failedCall) expect(liveShape).toContain(`toolResult:${FAILED_CALL_RESULT}`);
			},
			60_000,
		);

		it.each([
			{
				name: "a content patch of an earlier failed reply (control)",
				patch: "G content",
				takenInBy: "an idle write",
			},
			{ name: "a retry recovery an idle write takes in", patch: "G recovery", takenInBy: "an idle write" },
			{ name: "a retry recovery the reminder's own write takes in", patch: "G recovery", takenInBy: "the reminder" },
			{ name: "a content patch of the reply being continued", patch: "F content", takenInBy: "an idle write" },
		])(
			"keeps the failed reply turn recovery kept, and its continue reminder, with $name",
			async ({ patch: patching, takenInBy }) => {
				const { file, manager, failed } = await seedAndResume();
				const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
				const agentSession = session(manager, fetchProbe);
				// Turn recovery keeps a failed turn and continues it: its prompt, the failed reply and the continue reminder
				// are in the live messages and in the session.
				const keptPrompt: AgentMessage = { role: "user", content: "MARK_KEPT_PROMPT", timestamp: Date.now() };
				manager.appendMessage(keptPrompt);
				agentSession.agent.appendMessage(keptPrompt);
				const kept: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "PARTIAL F" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
					usage,
					stopReason: "error",
					errorMessage: "stream failed",
				};
				const keptId = manager.appendMessage(kept);
				agentSession.agent.appendMessage(kept);
				const reminder: CustomMessage = {
					role: "custom",
					customType: CONTINUE_REMINDER_MESSAGE_TYPE,
					content: "MARK_CONTINUE_REMINDER",
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				};
				const patch =
					patching === "G recovery"
						? { entryId: failed, message: { retryRecovery: RECOVERY } }
						: patching === "G content"
							? { entryId: failed, message: { content: [{ type: "text", text: "PATCHED G" }] } }
							: { entryId: keptId, message: { content: [{ type: "text", text: "PATCHED F" }] } };
				if (takenInBy === "an idle write") {
					manager.appendCustomMessage(reminder);
					agentSession.agent.appendMessage(reminder);
					await manager.flush();
					await commitElsewhere(file, { patches: [patch] });
					manager.appendCustomEntry("probe", {});
					await manager.flush();
				} else {
					await manager.flush();
					await commitElsewhere(file, { patches: [patch] });
					manager.appendCustomMessage(reminder);
					agentSession.agent.appendMessage(reminder);
				}

				await agentSession.agent.continue();
				await agentSession.agent.waitForIdle();
				await agentSession.waitForIdle();

				const first = payloads[0] ?? "";
				expect({
					requests: payloads.length,
					partial: first.includes(patching === "F content" ? "PATCHED F" : "PARTIAL F"),
					stalePartial: patching === "F content" && first.includes("PARTIAL F"),
					reminder: first.includes("MARK_CONTINUE_REMINDER"),
					staleG: first.includes(FAILED_G),
					patchedG: first.includes("PATCHED G"),
				}).toEqual({
					requests: 1,
					partial: true,
					stalePartial: false,
					reminder: true,
					// An unpatched G stays carried on its prompt.
					staleG: patching === "F content",
					patchedG: patching === "G content",
				});
			},
			60_000,
		);

		it("keeps a recovery pending when the context build fails after the write that took it in", async () => {
			const { file, manager, failed } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			await commitElsewhere(file, { patches: [{ entryId: failed, message: { retryRecovery: RECOVERY } }] });
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => {
				unhandled.push(reason);
			};
			process.on("unhandledRejection", onUnhandled);
			let failing = false;
			const build = manager.buildSessionContext.bind(manager);
			spyOn(manager, "buildSessionContext").mockImplementation(options => {
				if (failing) throw new Error("SYNTHETIC CONTEXT FAILURE");
				return build(options);
			});
			let carriedWhileFailing: string[];
			try {
				manager.appendCustomEntry("probe", {});
				// What runs after the write returns cannot build the session's context.
				failing = true;
				await Bun.sleep(0);
				await manager.flush();
				await Bun.sleep(10);
				carriedWhileFailing = carriedTextsOf(agentSession.messages);
				failing = false;
				await agentSession.prompt("prompt after the failed build");
				await agentSession.waitForIdle();
			} finally {
				process.off("unhandledRejection", onUnhandled);
			}
			expect({
				unhandled: unhandled.length,
				carriedWhileFailing: carriedWhileFailing.includes(FAILED_G),
				staleG: (payloads[0] ?? "").includes(FAILED_G),
			}).toEqual({ unhandled: 0, carriedWhileFailing: true, staleG: false });
		}, 60_000);

		it("redoes a reshape that a holder of the older live messages put back", async () => {
			const { file, manager, failed } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			// A retry captures the live messages before its own write takes the patch in.
			const captured = [...agentSession.messages];
			await commitElsewhere(file, { patches: [{ entryId: failed, message: { retryRecovery: RECOVERY } }] });
			manager.appendCustomEntry("probe", {});
			await manager.flush();
			await Bun.sleep(0);
			const reshaped = !carriedTextsOf(agentSession.messages).includes(FAILED_G);
			agentSession.agent.replaceMessages(captured);

			await agentSession.prompt("prompt after the older messages came back");
			await agentSession.waitForIdle();

			expect({ reshaped, staleG: (payloads[0] ?? "").includes(FAILED_G) }).toEqual({
				reshaped: true,
				staleG: false,
			});
		}, 60_000);

		it("carries a patch another writer committed during a tool call into the next request", async () => {
			const { file, manager, note } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["TOOL", "RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe, async () => {
				await commitElsewhere(file, { patches: [{ entryId: note, entry: { content: "SAFE_NOTE" } }] });
			});

			await agentSession.prompt("prompt whose tool call another writer patches during");
			await agentSession.waitForIdle();

			expect({
				sameJournal: manager.getSessionFile() === file,
				requests: payloads.length,
				secret: payloads.map(payload => payload.includes(REVOKED_NOTE)),
				safeNote: payloads.map(payload => payload.includes("SAFE_NOTE")),
			}).toEqual({ sameJournal: true, requests: 2, secret: [true, false], safeNote: [false, true] });
		}, 60_000);

		if (backend.adapter === "file") {
			it.each([
				{ patch: false, frozen: false },
				{ patch: true, frozen: false },
				{ patch: true, frozen: true },
			])(
				"sends the pending continue reminder another process patched to the continuation (patch: $patch, frozen: $frozen)",
				async ({ patch, frozen }) => {
					const { file, manager } = await seedAndResume();
					const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
					const agentSession = session(manager, fetchProbe);
					const original = "PENDING_CONTINUE_OLD_MARKER";
					const replacement = "PENDING_CONTINUE_NEW_MARKER";
					const input: AgentMessage = { role: "user", content: "continue fixture input", timestamp: Date.now() };
					const failure: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "LIVE_PARTIAL_ANSWER" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage,
						stopReason: "error",
						errorMessage: "fixture interruption",
						timestamp: Date.now(),
					};
					const reminder: CustomMessage = {
						role: "custom",
						content: original,
						customType: CONTINUE_REMINDER_MESSAGE_TYPE,
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					};
					manager.appendMessage(input);
					manager.appendMessage(failure);
					const id = manager.appendCustomMessage(reminder);
					agentSession.agent.appendMessage(input);
					agentSession.agent.appendMessage(failure);
					agentSession.agent.appendMessage(reminder);
					if (frozen) Object.freeze(reminder);
					await manager.flush();
					// A context built now leaves the pending reminder out: no build hands out a replacement.
					const leftOutOfBuild = !JSON.stringify(manager.buildSessionContext().messages).includes(original);
					if (patch) await commitElsewhere(file, { patches: [{ entryId: id, entry: { content: replacement } }] });

					await agentSession.agent.continue();
					await agentSession.waitForIdle();

					const sent = payloads[0] ?? "";
					expect({
						leftOutOfBuild,
						requests: payloads.length,
						partial: sent.includes("LIVE_PARTIAL_ANSWER"),
						old: sent.includes(original),
						replacement: sent.includes(replacement),
					}).toEqual({ leftOutOfBuild: true, requests: 1, partial: true, old: !patch, replacement: patch });
				},
				60_000,
			);
		}

		if (backend.adapter !== "file") {
			it("reads the stored size before each request while it holds a writer claim, and not without one", async () => {
				const { file, manager } = await seedAndResume();
				const reads = spyOn(storage, "readStoredSize");
				const readsOf = async (target: SessionManager): Promise<number> => {
					const before = reads.mock.calls.length;
					await target.takeInForeignWrites();
					return reads.mock.calls.length - before;
				};
				// The seed claimed the session for writing: a writer that takes no claim can still write it.
				const claimed = [await readsOf(manager), await readsOf(manager)];
				await manager.close();
				// Opened and not claimed, as an SDK caller's store without claims holds a session: not read.
				const unclaimed = await SessionManager.open(file, path.dirname(file), storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				const withoutClaim = await readsOf(unclaimed);
				await unclaimed.close();
				expect({ claimed, withoutClaim }).toEqual({ claimed: [1, 1], withoutClaim: 0 });
			}, 60_000);
		}

		it("makes its request when one read of the stored size fails and nothing changed", async () => {
			const { manager } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			const name = storage.readStoredSize ? "readStoredSize" : "statSync";
			const target = storage as unknown as Record<string, (...args: unknown[]) => unknown>;
			const read = target[name]!.bind(storage);
			let failed = 0;
			spyOn(target, name).mockImplementation((...args: unknown[]) => {
				if (failed === 0) {
					failed++;
					throw Object.assign(new Error("SYNTHETIC SIZE READ FAILURE"), { code: "EIO" });
				}
				return read(...args);
			});

			await agentSession.prompt("prompt while one size read fails");
			await agentSession.waitForIdle();

			expect({
				failed,
				requests: payloads.length,
				outcome: agentSession.getLastAssistantMessage()?.stopReason,
			}).toEqual({ failed: 1, requests: 1, outcome: "stop" });
		}, 60_000);

		it("builds nothing again for another writer's patch of a stored no-reasoning variant alone", async () => {
			const creator = SessionManager.create(dir.path(), path.join(getSessionsDir(), "--variant--"), storage);
			await creator.ensureOnDisk();
			// Turns enough before the compaction's cut that file storage resumes from that compaction on.
			const older = "older turn ".repeat(6 * 1024);
			for (let turn = 0; turn < 64; turn++) {
				creator.appendMessage({ role: "user", content: `${turn}: ${older}`, timestamp: Date.now() });
			}
			const keptId = creator.appendMessage({ role: "user", content: "seed kept prompt", timestamp: Date.now() });
			// A text-only archive, and a no-reasoning variant of it whose rendered part shows the summary it was built from.
			const archiveText = "¶ai: SEED ARCHIVE";
			const slot = { frames: [], totalChars: archiveText.length, truncatedChars: 0, text: archiveText };
			const variantText = snapcompact.archiveTextWithoutThinking(slot);
			const variant = {
				renderedSummary: "VARIANT",
				summary: snapcompact.viewSummary("SEED SUMMARY", "VARIANT", true),
				archive: {
					frames: [],
					totalChars: variantText.length,
					truncatedChars: 0,
					text: variantText,
					textHead: variantText,
				},
			};
			const compactionId = creator.appendCompaction("SEED SUMMARY", "Earlier work.", keptId, 100, {
				preserveData: { [snapcompact.PRESERVE_KEY]: slot },
			});
			creator.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "seed kept reply" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				usage,
				stopReason: "stop",
			});
			await creator.flush();
			const file = creator.getSessionFile()!;
			await creator.close();
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			manager.claimForWriting();
			const historyLoadedBefore = manager.isHistoryLoaded();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			const summaryOf = () => agentSession.messages.find(message => message.role === "compactionSummary");
			const summary = summaryOf();
			await commitElsewhere(file, {
				patches: [
					{
						entryId: compactionId,
						entry: {
							preserveData: { [snapcompact.PRESERVE_KEY]: { ...slot, withoutThinking: variant } },
						},
					},
				],
			});

			await agentSession.prompt("prompt after the other writer's variant");
			await agentSession.waitForIdle();

			const compaction = manager.getEntry(compactionId);
			expect({
				requests: payloads.length,
				takenIn: compaction?.type === "compaction" && JSON.stringify(compaction.preserveData).includes("VARIANT"),
				// No reload replay put the context's summary in place of the one the session started with.
				sameSummary: summary !== undefined && summaryOf() === summary,
			}).toEqual({ requests: 1, takenIn: true, sameSummary: true });
			// File storage reads the other writer's record by its bytes alone, and nothing reads the older entries. SQL
			// storage reads a deferred-publish journal whole, the older entries included.
			if (backend.adapter === "file") {
				expect({ historyLoadedBefore, historyLoaded: manager.isHistoryLoaded() }).toEqual({
					historyLoadedBefore: false,
					historyLoaded: false,
				});
			}
		}, 60_000);

		it.each([{ side: "a compaction" }, { side: "a handoff" }, { side: "a tree navigation's summary" }])(
			"prepares $side's request from history that holds another writer's patch",
			async ({ side }) => {
				const { file, manager, note, call } = await seedAndResume();
				const { fetchProbe, payloads } = probe([]);
				// A compaction or handoff that keeps one token summarizes the seeded turns.
				const agentSession = session(manager, fetchProbe, undefined, {
					"compaction.keepRecentTokens": 1,
					"compaction.methodOrder": ["soft"],
				});
				// What each side request is prepared from, taken where it would go to the provider.
				const prepared: unknown[] = [];
				spyOn(compactionModule, "compact").mockImplementation(async preparation => {
					prepared.push(preparation);
					return {
						summary: "SIDE SUMMARY",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					};
				});
				spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async context => {
					prepared.push(context);
					return "## Goal\nContinue";
				});
				spyOn(compactionModule, "generateBranchSummary").mockImplementation(async entries => {
					prepared.push(entries);
					return { summary: "BRANCH SUMMARY" };
				});
				await commitElsewhere(file, { patches: [{ entryId: note, entry: { content: "SAFE_NOTE" } }] });

				if (side === "a compaction") await agentSession.compact();
				else if (side === "a handoff") await agentSession.handoff();
				// Back to the tool call: the branch it leaves, the note on it, is summarized.
				else await agentSession.navigateTree(call, { summarize: true });

				const input = JSON.stringify(prepared);
				expect({
					prepared: prepared.length,
					providerRequests: payloads.length,
					old: input.includes(REVOKED_NOTE),
					safe: input.includes("SAFE_NOTE"),
				}).toEqual({ prepared: 1, providerRequests: 0, old: false, safe: true });
			},
			60_000,
		);

		/** The text of the note as the live messages hold it. */
		function liveNoteOf(agentSession: AgentSession): unknown {
			const note = agentSession.messages.find(
				message => message.role === "custom" && message.customType === "secret_note",
			);
			return note && "content" in note ? note.content : undefined;
		}

		/** The text blocks of the message entry `id` holds. */
		function textOfEntry(manager: SessionManager, id: string): string[] {
			const entry = manager.getEntries().find(candidate => candidate.id === id);
			if (entry?.type !== "message" || !("content" in entry.message)) return [];
			const content = entry.message.content;
			if (typeof content === "string") return [content];
			return content.flatMap(part => (part.type === "text" ? [part.text] : []));
		}

		/** `elidedOutputTokens` of the message entry `id` holds. */
		function elidedOf(manager: SessionManager, id: string): unknown {
			const entry = manager.getEntries().find(candidate => candidate.id === id);
			return entry?.type === "message" && "elidedOutputTokens" in entry.message
				? entry.message.elidedOutputTokens
				: undefined;
		}

		const rewriters = backend.adapter === "file" ? (["hand"] as const) : (["hand", "manager"] as const);
		it.each(rewriters.map(by => ({ by })))(
			"takes in a note another writer rewrote in place ($by), for the first request, the live messages and the journal",
			async ({ by }) => {
				const { file, manager, note } = await seedAndResume();
				const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
				const agentSession = session(manager, fetchProbe);
				convertToLlm(agentSession.messages);
				const leaf = manager.getLeafId();
				const writer = await commitElsewhere(file, {
					patches: by === "manager" ? [{ entryId: note, entry: { content: "SAFE_NOTE" } }] : [],
					rewrite: { replace: [[REVOKED_NOTE, "SAFE_NOTE"]], by },
				});

				await agentSession.prompt("first prompt after the rewrite");
				await agentSession.waitForIdle();
				await manager.flush();
				await storage.drain();

				const first = payloads[0] ?? "";
				const prompted = manager
					.getEntries()
					.find(
						entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							JSON.stringify(entry.message.content).includes("first prompt after the rewrite"),
					);
				const journal = await storage.readText(file);
				expect({
					otherProcess: writer !== process.pid,
					sameJournal: manager.getSessionFile() === file,
					requests: payloads.length,
					oldSent: first.includes(REVOKED_NOTE),
					newSent: first.includes("SAFE_NOTE"),
					liveNote: liveNoteOf(agentSession),
					promptParent: prompted?.parentId,
					journalOld: journal.includes(REVOKED_NOTE),
					journalNew: journal.includes("SAFE_NOTE"),
				}).toEqual({
					otherProcess: true,
					sameJournal: true,
					requests: 1,
					oldSent: false,
					newSent: true,
					liveNote: "SAFE_NOTE",
					promptParent: leaf,
					journalOld: false,
					journalNew: true,
				});
			},
			60_000,
		);

		it.each(
			backend.adapter === "file"
				? ["append-only", "resized-rewrite", "same-boundary-rewrite", "retired-entry"]
				: ["retired-entry"],
		)(
			"sends only journal records visible to the foreign-write reader (%s)",
			async scenario => {
				const { file, manager, note } = await seedAndResume();
				const { fetchProbe, payloads } = probe(["RUN_COMPLETE", "RUN_COMPLETE"]);
				const agentSession = session(manager, fetchProbe);
				convertToLlm(agentSession.messages);
				const oldMarker = REVOKED_NOTE;
				const sameLength = "REPLACEMENT".padEnd(oldMarker.length + 5, "_");
				expect(sameLength.length - oldMarker.length).toBe(" tool".length);
				expect(sameLength).not.toBe(oldMarker);
				const newMarker = scenario === "same-boundary-rewrite" ? sameLength : "VISIBLE_NOTE_REPLACEMENT";
				const original = await storage.readText(file);
				const lastOriginalLine = original.trimEnd().split("\n").at(-1)!;
				const noteLine = original.split("\n").find(line => line.includes(oldMarker));
				if (!noteLine) throw new Error("Seeded note line missing");
				expect(lastOriginalLine).not.toContain(oldMarker);
				const record = JSON.parse(noteLine) as { id: string; parentId: string | null; timestamp: string };
				expect(record.id).toBe(note);
				const retired = JSON.stringify({
					type: "custom",
					customType: "retired_note",
					data: {},
					id: record.id,
					parentId: record.parentId,
					timestamp: record.timestamp,
				});
				const commit: Commit = {
					patches: [],
					probe: scenario === "append-only" || scenario === "same-boundary-rewrite",
				};
				if (scenario === "retired-entry") commit.rewrite = { replace: [[noteLine, retired]], by: "hand" };
				else if (scenario === "same-boundary-rewrite") {
					commit.rewrite = {
						replace: [
							[oldMarker, newMarker],
							["seed tool input", "seed input"],
						],
						by: "hand",
					};
				} else if (scenario !== "append-only") commit.rewrite = { replace: [[oldMarker, newMarker]], by: "hand" };
				const writer = await commitElsewhere(file, commit);
				const landed = await storage.readText(file);
				const offset = original.indexOf(lastOriginalLine);
				const boundarySame = landed.slice(offset, offset + lastOriginalLine.length) === lastOriginalLine;
				if (scenario === "same-boundary-rewrite") {
					expect(boundarySame).toBe(true);
					expect(landed.slice(offset + lastOriginalLine.length + 1).trim()).toContain('"customType":"probe"');
				}
				expect(Buffer.byteLength(landed)).not.toBe(Buffer.byteLength(original));
				expect(writer).not.toBe(process.pid);
				const observedDiskMarker =
					scenario === "append-only" ? oldMarker : scenario === "retired-entry" ? null : newMarker;
				if (observedDiskMarker) expect(landed).toContain(observedDiskMarker);
				await agentSession.prompt("First request after the second writer.");
				await agentSession.waitForIdle();
				await agentSession.prompt("Second request after the second writer.");
				await agentSession.waitForIdle();
				await manager.flush();
				const reloaded = await SessionManager.open(file, path.dirname(file), storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				try {
					const diskContext = JSON.stringify(reloaded.buildSessionContext().messages);
					const flags = (raw: string) => ({ old: raw.includes(oldMarker), replacement: raw.includes(newMarker) });
					const evidence = {
						scenario,
						writer,
						reader: process.pid,
						boundarySame,
						originalBytes: Buffer.byteLength(original),
						landedBytes: Buffer.byteLength(landed),
						actualEntry: manager.getEntry(note)?.type,
						expectedEntry: reloaded.getEntry(note)?.type,
						live: flags(JSON.stringify(agentSession.messages)),
						disk: flags(diskContext),
						requests: payloads.map(flags),
					};
					const expected = {
						old: scenario === "append-only",
						replacement: scenario !== "append-only" && scenario !== "retired-entry",
					};
					expect(evidence.disk).toEqual(expected);
					expect(evidence.actualEntry).toBe(evidence.expectedEntry);
					// A cancelling-length rewrite leaves the frontier where an ordinary append would leave it.
					const requestExpected =
						scenario === "same-boundary-rewrite" ? { old: true, replacement: false } : expected;
					expect(evidence.requests).toEqual([requestExpected, requestExpected]);
					expect(evidence.live).toEqual(requestExpected);
				} finally {
					await reloaded.close();
				}
			},
			60_000,
		);

		it.each([
			{ result: "a synthetic result", synthetic: true },
			{ result: "a real result", synthetic: false },
		])(
			"replays a retired assistant with $result during the next request",
			async ({ synthetic }) => {
				const { file, manager, call } = await seedAndResume({ synthetic });
				const reply = "seed calling the tool";
				const { fetchProbe, payloads } = probe(["TOOL", "RUN_COMPLETE"]);
				const agentSession = session(manager, fetchProbe, async () => {
					const text = await storage.readText(file);
					const line = text.split("\n").find(line => line.includes(`"id":"${call}"`));
					if (!line) throw new Error("Expected the assistant with the original tool call");
					const { id, parentId, timestamp } = JSON.parse(line) as {
						id: string;
						parentId: string | null;
						timestamp: string;
					};
					const metadata = JSON.stringify({
						type: "custom",
						customType: "retired_reply",
						id,
						parentId,
						timestamp,
					});
					await commitElsewhere(file, { patches: [], rewrite: { replace: [[line, metadata]], by: "hand" } });
				});

				await agentSession.prompt("Run the tool while another writer retires its old reply.");
				await agentSession.waitForIdle();
				await manager.flush();
				expect(manager.getEntry(call)?.type).toBe("custom");
				expect(payloads).toHaveLength(2);
				expect(payloads.map(payload => payload.includes(reply))).toEqual([true, false]);
				expect(payloads.map(payload => payload.includes(RESULT))).toEqual([true, !synthetic]);
				expect(payloads[1]).toContain("LIVE_TOOL_RESULT");
				expect(shapeOf(agentSession.messages).includes(`toolResult:${RESULT}`)).toBe(!synthetic);
			},
			60_000,
		);

		it("keeps the foreign note when a prepared patch loses the publish race", async () => {
			const { file, manager, note } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			const safe = "FOREIGN_COMMITTED_VALUE";
			const prepared = "PREPARED_STALE_VALUE";
			let foreignPid: number | undefined;
			const patchEntries = manager.patchEntries.bind(manager);
			spyOn(manager, "patchEntries").mockImplementationOnce(async patches => {
				// The ordinary method receives the prepared value only after the conditional caller has chosen it.
				expect(patches).toEqual([{ entryId: note, entry: { content: prepared } }]);
				foreignPid = await commitElsewhere(file, { patches: [{ entryId: note, entry: { content: safe } }] });
				await patchEntries(patches);
			});
			await manager.patchEntriesWith(() => [{ entryId: note, entry: { content: prepared } }]);
			await manager.flush();
			await storage.drain();
			await agentSession.prompt("Observe the conditional patch result.");
			await agentSession.waitForIdle();
			await manager.flush();
			const reopened = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			try {
				const observed = (current: SessionManager) => {
					const entry = current.getEntry(note);
					return entry?.type === "custom_message" ? entry.content : entry?.type;
				};
				const request = payloads[0] ?? "";
				const evidence = {
					adapter: backend.adapter,
					foreignPid,
					readerPid: process.pid,
					requests: payloads.length,
					sameJournal: manager.getSessionFile() === file,
					active: observed(manager),
					durable: observed(reopened),
					safe: request.includes(safe),
					stale: request.includes(prepared),
				};
				expect(foreignPid).not.toBe(process.pid);
				expect({
					active: evidence.active,
					durable: evidence.durable,
					safe: evidence.safe,
					stale: evidence.stale,
					requests: evidence.requests,
					sameJournal: evidence.sameJournal,
				}).toEqual({
					active: safe,
					durable: safe,
					safe: true,
					stale: false,
					requests: 1,
					sameJournal: true,
				});
			} finally {
				await reopened.close();
			}
		}, 60_000);

		it.skipIf(backend.adapter !== "file")(
			"keeps sending after an unmergeable inline-edit rewrite moves to a sibling",
			async () => {
				const { file, manager } = await seedAndResume();
				const localReply = "REPLY KEPT AFTER LOCAL SHAKE";
				const foreignReply = "REWRITE KEPT IN THE ORIGINAL JOURNAL";
				const thinking = "Reasoning removed by the local shake.";
				manager.appendMessage({ role: "user", content: "Seed the reply to shake.", timestamp: Date.now() });
				manager.appendMessage({
					role: "assistant",
					content: [
						{ type: "thinking", thinking },
						{ type: "text", text: localReply },
					],
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
					usage,
					stopReason: "stop",
				});
				await manager.flush();
				const { fetchProbe, payloads } = probe(["RUN_COMPLETE", "RUN_COMPLETE"]);
				const agentSession = session(manager, fetchProbe);
				const rewrite = manager.rewriteEntries.bind(manager);
				spyOn(manager, "rewriteEntries").mockImplementationOnce(async () => {
					await commitElsewhere(file, {
						patches: [],
						rewrite: { replace: [[localReply, foreignReply]], by: "hand" },
					});
					await rewrite();
				});
				expect((await agentSession.shake("thinking")).thinkingBlocksDropped).toBe(1);
				const sibling = manager.getSessionFile()!;
				expect(sibling).not.toBe(file);
				for (const prompt of ["first after the sibling move", "second after the sibling move"]) {
					await agentSession.prompt(prompt);
					await agentSession.waitForIdle();
				}
				await manager.flush();
				expect(payloads).toHaveLength(2);
				expect(payloads.every(payload => payload.includes(foreignReply))).toBe(true);
				const original = await storage.readText(file);
				expect(original).toContain(foreignReply);
				expect(original).toContain(thinking);
				const writtenSibling = await storage.readText(sibling);
				expect(writtenSibling).not.toContain(thinking);
				expect(writtenSibling).toContain("second after the sibling move");
			},
			60_000,
		);

		it("keeps this session's patch of a reply's other field when another writer rewrote the reply's text", async () => {
			const { file, manager, done } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			await manager.patchEntries([{ entryId: done, message: { elidedOutputTokens: 7 } }]);
			await manager.flush();
			await storage.drain();
			await commitElsewhere(file, {
				patches: [],
				rewrite: { replace: [["seed tool complete", "SEED TOOL REWRITTEN"]], by: "hand" },
			});

			await agentSession.prompt("prompt after the reply's rewrite");
			await agentSession.waitForIdle();

			const first = payloads[0] ?? "";
			expect({
				text: textOfEntry(manager, done),
				elided: elidedOf(manager, done),
				newSent: first.includes("SEED TOOL REWRITTEN"),
				oldSent: first.includes("seed tool complete"),
			}).toEqual({ text: ["SEED TOOL REWRITTEN"], elided: 7, newSent: true, oldSent: false });
		}, 60_000);

		it("lets this session's later patch stand over the other writer's earlier one, as a reload after its write does", async () => {
			const { file, manager, note } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			// The other writer's record lands first; this session, which has not read it, patches the same field.
			await commitElsewhere(file, { patches: [{ entryId: note, entry: { content: "THEIRS_NOTE" } }] });
			await manager.patchEntries([{ entryId: note, entry: { content: "OWN_NOTE" } }]);
			await manager.flush();
			await storage.drain();

			await agentSession.prompt("prompt after both patches");
			await agentSession.waitForIdle();
			await manager.flush();
			await storage.drain();

			const first = payloads[0] ?? "";
			const reopened = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			const reloaded = reopened.getEntries().find(entry => entry.id === note);
			await reopened.close();
			expect({
				liveNote: liveNoteOf(agentSession),
				ownSent: first.includes("OWN_NOTE"),
				theirsSent: first.includes("THEIRS_NOTE"),
				reloaded: reloaded?.type === "custom_message" ? reloaded.content : undefined,
			}).toEqual({ liveNote: "OWN_NOTE", ownSent: true, theirsSent: false, reloaded: "OWN_NOTE" });
		}, 60_000);

		it("takes in a shared patch record the other writer retargeted: the former target goes back to its line", async () => {
			const { file, manager, call, done } = await seedAndResume();
			const { fetchProbe } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			await manager.patchEntries([{ entryId: done, message: { elidedOutputTokens: 9 } }]);
			await manager.flush();
			await storage.drain();
			// The record's target id is replaced in its own line (the ids are as long as each other), and a value
			// before it grows, so the stored size changes with nothing appended.
			await commitElsewhere(file, {
				patches: [],
				rewrite: {
					replace: [
						[`"entryId":"${done}"`, `"entryId":"${call}"`],
						["seed tool input", "seed tool input, rewritten"],
					],
					by: "hand",
				},
			});

			await agentSession.prompt("prompt after the retargeted record");
			await agentSession.waitForIdle();

			expect({ former: elidedOf(manager, done), retargeted: elidedOf(manager, call) }).toEqual({
				former: undefined,
				retargeted: 9,
			});
		}, 60_000);

		it("applies the other writer's patch and its later prune of one tool result in journal order, as a load does", async () => {
			const { file, manager, result } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			// In the file the patch comes first, then the prune: the later prune wins (design 2, journal order).
			await commitElsewhere(file, {
				patches: [{ entryId: result, message: { content: [{ type: "text", text: "PATCHED_RESULT" }] } }],
				prune: { results: [{ entryId: result, notice: "PRUNE_NOTICE", prunedAt: Date.now() }] },
			});

			await agentSession.prompt("prompt after the prune and the patch");
			await agentSession.waitForIdle();

			const first = payloads[0] ?? "";
			expect({
				patched: first.includes("PATCHED_RESULT"),
				notice: first.includes("PRUNE_NOTICE"),
				original: first.includes(RESULT),
			}).toEqual({ patched: false, notice: true, original: false });
		}, 60_000);

		it("takes in a label another writer rewrote in place", async () => {
			const { file, manager, note } = await seedAndResume({ labels: ["OLD_LABEL"] });
			const { fetchProbe } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			await commitElsewhere(file, {
				patches: [],
				rewrite: { replace: [["OLD_LABEL", "RENAMED_LABEL"]], by: "hand" },
			});

			await agentSession.prompt("prompt after the label's rewrite");
			await agentSession.waitForIdle();

			expect(manager.getLabel(note)).toBe("RENAMED_LABEL");
		}, 60_000);

		it("folds an in-place title record from the title the manager held before the rewrite", async () => {
			const { file, manager } = await seedAndResume();
			try {
				await manager.setSessionName("Earlier user title", "user");
				await manager.setSessionName("Current user title", "user");
				await manager.flush();
				const before = manager.getSessionName();
				await commitElsewhere(file, {
					patches: [],
					rewrite: {
						replace: [
							[
								'"title":"Current user title","source":"user","previousTitle":"Earlier user title"',
								'"title":"Rewritten automatic title","source":"auto","previousTitle":"Earlier user title"',
							],
						],
						by: "hand",
					},
				});

				const tookIn = await manager.takeInForeignWrites();
				await manager.flush();
				const reopened = await SessionManager.open(file, path.dirname(file), storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				try {
					expect({ before, tookIn, live: manager.getSessionName(), reopened: reopened.getSessionName() }).toEqual({
						before: "Current user title",
						tookIn: true,
						live: "Earlier user title",
						reopened: "Earlier user title",
					});
				} finally {
					await reopened.close();
				}
			} finally {
				await manager.close();
			}
		}, 60_000);

		it("gives the label a reload gives when another writer swapped two label records of one entry", async () => {
			const { file, manager, note } = await seedAndResume({ labels: ["LABEL_FIRST", "LABEL_LAST"] });
			const { fetchProbe } = probe(["RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			const before = manager.getLabel(note);
			// The later record now comes first in the file, so a load gives the other one; the first label grows, so
			// the stored size changes with nothing appended.
			await commitElsewhere(file, {
				patches: [],
				rewrite: {
					replace: [['"label":"LABEL_FIRST"', '"label":"LABEL_FIRST_GROWN"']],
					swap: ['"label":"LABEL_FIRST_GROWN"', '"label":"LABEL_LAST"'],
					by: "hand",
				},
			});

			await agentSession.prompt("prompt after the swap");
			await agentSession.waitForIdle();
			await manager.flush();
			await storage.drain();
			const reopened = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			const reloaded = reopened.getLabel(note);

			expect({ before, live: manager.getLabel(note), reloaded }).toEqual({
				before: "LABEL_LAST",
				live: "LABEL_FIRST_GROWN",
				reloaded: "LABEL_FIRST_GROWN",
			});
		}, 60_000);

		it.skipIf(backend.adapter !== "file")(
			"takes in another writer's plain append by its bytes alone, with no whole read or write",
			async () => {
				const { file, manager } = await seedAndResume();
				const sizeBefore = storage.statSync(file).size;
				await commitElsewhere(file, { patches: [], probe: true });
				const appended = storage.statSync(file).size - sizeBefore;
				const ranges: number[] = [];
				const readRange = storage.readTextRangeSync!.bind(storage);
				spyOn(storage, "readTextRangeSync").mockImplementation((at: string, start: number, end: number) => {
					ranges.push(end - start);
					return readRange(at, start, end);
				});
				let wholeReads = 0;
				for (const name of ["readText", "readTextSync", "readChunks", "readTextFrom"] as const) {
					const read = (storage as unknown as Record<string, (...args: unknown[]) => unknown>)[name]?.bind(
						storage,
					);
					if (!read) continue;
					spyOn(storage as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(
						(...args: unknown[]) => {
							wholeReads++;
							return read(...args);
						},
					);
				}
				let wholeWrites = 0;
				for (const name of ["writeTextSync", "writeLinesSync", "writeTextAtomic", "writeLinesAtomic"] as const) {
					const write = (storage as unknown as Record<string, (...args: unknown[]) => unknown>)[name]?.bind(
						storage,
					);
					if (!write) continue;
					spyOn(storage as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(
						(...args: unknown[]) => {
							wholeWrites++;
							return write(...args);
						},
					);
				}

				manager.appendCustomEntry("local_probe", {});
				await manager.flush();

				expect({
					probes: manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "probe")
						.length,
					// Bounded reads only: the head, which names the session; the frontier's last line, which proves it is
					// where this session wrote it; the appended bytes.
					reads: ranges.length,
					appendedRead: ranges.includes(appended),
					wholeReads,
					wholeWrites,
				}).toEqual({ probes: 1, reads: 3, appendedRead: true, wholeReads: 0, wholeWrites: 0 });
			},
			60_000,
		);

		it("names no entry when the other writer only appends, before and after a take-in", async () => {
			const { file, manager, note } = await seedAndResume();
			const { fetchProbe, payloads } = probe(["RUN_COMPLETE", "RUN_COMPLETE", "RUN_COMPLETE"]);
			const agentSession = session(manager, fetchProbe);
			const named: string[] = [];
			manager.onForeignEntryPatches(ids => named.push(...ids));

			await commitElsewhere(file, { patches: [], probe: true });
			await agentSession.prompt("first prompt");
			await agentSession.waitForIdle();
			const afterAppend = [...named];
			await commitElsewhere(file, {
				patches: [],
				rewrite: { replace: [[REVOKED_NOTE, "SAFE_NOTE"]], by: "hand" },
			});
			await agentSession.prompt("second prompt");
			await agentSession.waitForIdle();
			const afterRewrite = [...named];
			await commitElsewhere(file, { patches: [], probe: true });
			await agentSession.prompt("third prompt");
			await agentSession.waitForIdle();

			expect({
				afterAppend,
				rewriteNamesNote: afterRewrite.includes(note),
				afterSecondAppend: named.slice(afterRewrite.length),
				firstOld: (payloads[0] ?? "").includes(REVOKED_NOTE),
				secondNew: (payloads[1] ?? "").includes("SAFE_NOTE"),
				probes: manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "probe")
					.length,
			}).toEqual({
				afterAppend: [],
				rewriteNamesNote: true,
				afterSecondAppend: [],
				firstOld: true,
				secondNew: true,
				probes: 2,
			});
		}, 60_000);
	});
}
