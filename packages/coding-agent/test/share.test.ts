import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage, TextContent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { DEEP_JSON_LEVELS, nestsDeeperThan, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../ai/test/helpers/deep-nesting";
import type { SessionData } from "../src/export/html";
import {
	buildShareSnapshot,
	normalizeShareServerUrl,
	SERVER_MAX_SEALED_BYTES,
	sealToFit,
	shareSession,
} from "../src/export/share";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { SYSTEM_PROMPT_CUSTOM_TYPE, systemPromptDigest } from "../src/session/append-only-system-prompt";
import { isColdEntry } from "../src/session/cold-entries";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "../src/session/exit-diagnostics";
import {
	CURRENT_SESSION_VERSION,
	RESUME_RECORD_VERSION,
	type SessionEntry,
	type SessionHeader,
	type SessionInitEntry,
} from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { SqlSessionStorage } from "../src/session/sql-session-storage";
import type { SubagentSpawnSpec } from "../src/task/spawn-spec";
import { generateSession, KiB } from "./session/resume-tail-fixture";

const IV_LENGTH = 12;
const TEST_MAX_SEALED_BYTES = 4_000;
const CLI_ENTRY = path.join(import.meta.dir, "..", "src", "cli.ts");

async function makeKey(): Promise<CryptoKey> {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Mirror of share-loader.js: AES-GCM open + gunzip + parse. */
async function open(key: CryptoKey, sealed: Uint8Array<ArrayBuffer>): Promise<SessionData> {
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: sealed.subarray(0, IV_LENGTH) },
		key,
		sealed.subarray(IV_LENGTH),
	);
	return JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(plain))));
}

const timestamp = "2026-06-12T00:00:00.000Z";

function entry(id: string, fields: object, parentId: string | null = null): SessionEntry {
	return { id, parentId, timestamp, ...fields } as SessionEntry;
}

function message(id: string, payload: object, parentId: string | null = null): SessionEntry {
	return entry(id, { type: "message", message: { timestamp: 1, ...payload } }, parentId);
}

function messageEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return message(id, { role: "user", content: [{ type: "text", text }] }, parentId);
}

function sessionData(entries: SessionEntry[], leafId: string, header: Partial<SessionHeader> = {}): SessionData {
	return { header: { type: "session", version: 3, id: "t", timestamp, cwd: "/tmp", ...header }, entries, leafId };
}

function manager(data: SessionData): SessionManager {
	return {
		getHeader: () => data.header,
		getEntries: () => data.entries,
		getLeafId: () => data.leafId,
		resolveReadOnlyImages: async <T extends object>(values: T[]): Promise<T[]> => values,
	} as SessionManager;
}

function snapshot(entries: SessionEntry[], obfuscator?: SecretObfuscator, header?: Partial<SessionHeader>): string {
	const data = sessionData(entries, entries.at(-1)!.id, header);
	return JSON.stringify(buildShareSnapshot(manager(data), { obfuscator }));
}

function plain(content: string, friendlyName?: string) {
	return { type: "plain" as const, content, friendlyName };
}

function redactor(secret: string): SecretObfuscator {
	return new SecretObfuscator([plain(secret)]);
}

function bashMessage(fields: object, parentId: string | null = null): SessionEntry {
	return message(
		"bash",
		{
			role: "bashExecution",
			command: "cat token.txt",
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			...fields,
		},
		parentId,
	);
}

function assistant(content: object[], fields: object = {}): SessionEntry {
	return message("a1", {
		role: "assistant",
		api: "openai-completions",
		provider: "openrouter",
		model: "google/gemini-3-pro-preview",
		stopReason: "toolUse",
		content,
		...fields,
	});
}

function titleChange(title: string, previousTitle: string, trigger: string): SessionEntry {
	return entry("title-1", { type: "title_change", source: "user", title, previousTitle, trigger });
}

/** Incompressible filler so gzip cannot absorb the payload. */
function randomHex(words: number): string {
	return Array.from(crypto.getRandomValues(new Uint32Array(words)), v => v.toString(16)).join("");
}

describe("sealToFit", () => {
	test("round-trips losslessly when under budget", async () => {
		const key = await makeKey();
		const data = sessionData([messageEntry("e1", null, "hello"), messageEntry("e2", "e1", "world")], "e2");

		const { sealed, truncated } = await sealToFit(key, data, SERVER_MAX_SEALED_BYTES);

		expect(truncated).toBe(false);
		expect(await open(key, sealed)).toEqual(data);
	});

	test("trims oversized text into budget without dropping entries", async () => {
		const key = await makeKey();
		const data = sessionData(
			[messageEntry("e1", null, "keep me"), messageEntry("e2", "e1", randomHex(10_000))],
			"e2",
		);

		const { sealed, truncated } = await sealToFit(key, data, TEST_MAX_SEALED_BYTES);

		expect(truncated).toBe(true);
		expect(sealed.byteLength).toBeLessThanOrEqual(TEST_MAX_SEALED_BYTES);
		const opened = await open(key, sealed);
		expect(opened.entries).toHaveLength(2);
		expect(opened.leafId).toBe("e2");
		expect(JSON.stringify(opened)).toContain("keep me");
		expect(JSON.stringify(opened)).toContain("…[truncated for share]");
	});

	test("replaces large inline images with placeholders before trimming text", async () => {
		const key = await makeKey();
		const image = message("img", {
			role: "user",
			content: [
				{ type: "text", text: "see screenshot" },
				{ type: "image", data: randomHex(2_000), mimeType: "image/png" },
			],
		});
		const data = sessionData([image], "img");

		const { sealed, truncated } = await sealToFit(key, data, TEST_MAX_SEALED_BYTES);

		expect(truncated).toBe(true);
		const flat = JSON.stringify(await open(key, sealed));
		expect(flat).toContain("[image omitted from share]");
		expect(flat).toContain("see screenshot");
	});

	// `JSON.stringify` takes seconds past about 25,000 levels, and the share writes the entry at each attempt to fit it.
	test("writes a value nested past DEEP_JSON_LEVELS without a JSON.stringify attempt, at every trim", async () => {
		const key = await makeKey();
		const details = nestedChain({ leaf: "bottom" }, DEEP_JSON_LEVELS + 1);
		const result = { role: "toolResult", toolCallId: "call-1", toolName: "inspect", details, isError: false };
		const data = sessionData(
			[message("r1", { ...result, content: [{ type: "text", text: randomHex(10_000) }] })],
			"r1",
		);
		const stringify = vi.spyOn(JSON, "stringify");
		let deepCalls: number;
		try {
			expect((await sealToFit(key, data, TEST_MAX_SEALED_BYTES)).truncated).toBe(true);
			expect(stringify).toHaveBeenCalled();
			deepCalls = stringify.mock.calls.filter(([value]) => nestsDeeperThan(value, DEEP_JSON_LEVELS)).length;
		} finally {
			stringify.mockRestore();
		}

		expect(deepCalls).toBe(0);
	});

	// JSON.stringify gives out at 40,000 levels and structuredClone with it; a recursive trim at about 22,800.
	test("trims a snapshot holding a tool result nested deeper than JSON.stringify recurses, and keeps the source whole", async () => {
		const key = await makeKey();
		const image = randomHex(2_000);
		const text = randomHex(10_000);
		const entry = {
			type: "message",
			id: "r1",
			parentId: null,
			timestamp: "2026-06-12T00:00:00.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [
					{ type: "text", text },
					{ type: "image", data: image, mimeType: "image/png" },
				],
				details: nestedChain({ leaf: "bottom" }),
				isError: false,
				timestamp: 1,
			},
		} as unknown as SessionEntry;
		const data = sessionData([entry], "r1");

		const { sealed, truncated } = await sealToFit(key, data, TEST_MAX_SEALED_BYTES);

		expect(truncated).toBe(true);
		expect(sealed.byteLength).toBeLessThanOrEqual(TEST_MAX_SEALED_BYTES);
		const opened = (await open(key, sealed)).entries[0] as Extract<SessionEntry, { type: "message" }>;
		const message = opened.message as ToolResultMessage;
		const trimmed = (message.content[0] as TextContent).text;
		expect(trimmed.startsWith(text.slice(0, 512))).toBe(true);
		expect(trimmed.endsWith("\n…[truncated for share]")).toBe(true);
		expect(trimmed.length).toBeLessThan(text.length);
		expect(message.content[1]).toEqual({ type: "text", text: "[image omitted from share]" });
		expect(nestingOf(message.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		// The trim works on its own copy: the session's entry keeps its text, its image and its details.
		const source = (entry as Extract<SessionEntry, { type: "message" }>).message as ToolResultMessage;
		expect(source.content).toEqual([
			{ type: "text", text },
			{ type: "image", data: image, mimeType: "image/png" },
		]);
		expect(nestingOf(source.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
	}, 20_000);

	// A tool result's `details` can be an object that writes itself through `toJSON` (a class instance a tool
	// returned); the depth check reads no `toJSON`, so the seal must still write what one returns past
	// `JSON.stringify`'s 40,000 levels.
	test("seals a tool result whose details write a value nested 50,000 levels through toJSON", async () => {
		const key = await makeKey();
		const entry = {
			type: "message",
			id: "r1",
			parentId: null,
			timestamp: "2026-06-12T00:00:00.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [{ type: "text", text: "ok" }],
				details: { toJSON: () => nestedChain({ leaf: "bottom" }) },
				isError: false,
				timestamp: 1,
			},
		} as unknown as SessionEntry;

		const { sealed, truncated } = await sealToFit(key, sessionData([entry], "r1"), SERVER_MAX_SEALED_BYTES);

		expect(truncated).toBe(false);
		const opened = (await open(key, sealed)).entries[0] as Extract<SessionEntry, { type: "message" }>;
		expect(nestingOf((opened.message as ToolResultMessage).details)).toEqual({
			levels: DEEP_LEVELS,
			bottom: { leaf: "bottom" },
		});
	}, 30_000);
});

describe("buildShareSnapshot", () => {
	test.each(["plain", "obfuscated"])(
		"omits persisted Responses reasoning provenance from the %s snapshot and sealed upload",
		async mode => {
			using dir = TempDir.createSync("@omp-share-reasoning-epoch-");
			const file = path.join(dir.path(), "session.jsonl");
			const timestamp = "2026-06-12T00:00:00.000Z";
			const epoch = "sk-test-local-reasoning-epoch-DO-NOT-SHARE";
			const boundaryEpoch = "sk-test-local-reasoning-boundary-DO-NOT-SHARE";
			const header: SessionHeader = {
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "reasoning-epoch",
				timestamp,
				cwd: dir.path(),
			};
			const entry: SessionEntry = {
				type: "message",
				id: "e1",
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "visible answer" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-test",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					responsesReasoningEpoch: epoch,
					timestamp: 1,
				},
			};
			const blocks = ["saved system prompt"];
			const promptData = { modelKey: "openai/gpt-test", blocks, digest: systemPromptDigest(blocks) };
			const promptEntry: SessionEntry = {
				type: "custom",
				customType: SYSTEM_PROMPT_CUSTOM_TYPE,
				id: "e2",
				parentId: entry.id,
				timestamp,
				data: { ...promptData, reasoningBoundary: { through: 1, epoch: boundaryEpoch } },
			};
			await Bun.write(file, `${[header, entry, promptEntry].map(record => JSON.stringify(record)).join("\n")}\n`);
			const sm = await SessionManager.open(file);
			const { server, uploads, base } = shareServer();
			try {
				const persisted = await Bun.file(file).text();
				expect(persisted).toContain(epoch);
				expect(persisted).toContain(boundaryEpoch);
				expect(sm.getEntries()).toMatchObject([entry, promptEntry]);
				const obfuscator =
					mode === "obfuscated"
						? new SecretObfuscator([{ type: "plain", content: "unrelated-secret" }])
						: undefined;
				const snapshot = buildShareSnapshot(sm, { obfuscator });
				expect(sm.getEntries()).toMatchObject([entry, promptEntry]);
				const result = await shareSession(sm, { serverUrl: base, obfuscator });
				expect(uploads).toHaveLength(1);
				const uploaded = await decodeUpload(result.url, uploads[0]!);
				expect(result.truncated).toBe(false);
				for (const shared of [snapshot, uploaded]) {
					const serialized = JSON.stringify(shared);
					expect(serialized).not.toContain(epoch);
					expect(serialized).not.toContain("responsesReasoningEpoch");
					expect(serialized).not.toContain(boundaryEpoch);
					expect(serialized).not.toContain("reasoningBoundary");
					expect(shared.entries).toMatchObject([
						{ id: entry.id, message: { role: "assistant", content: [{ type: "text", text: "visible answer" }] } },
						{
							id: promptEntry.id,
							customType: SYSTEM_PROMPT_CUSTOM_TYPE,
							...(mode === "plain" ? { data: promptData } : {}),
						},
					]);
				}
				expect(sm.getEntries()).toMatchObject([entry, promptEntry]);
				expect(await Bun.file(file).text()).toBe(persisted);
			} finally {
				server.stop(true);
				await sm.close();
			}
		},
	);

	test("redacts text, header paths, bookmark labels and file mentions without editing the source", () => {
		const secret = "shareleak-ABCDE";
		const entries = [
			entry("bookmark", { type: "label", targetId: "file", label: `bookmark ${secret}` }),
			message("file", { role: "fileMention", files: [{ path: `/home/${secret}/.env`, content: `KEY=${secret}` }] }),
			messageEntry("user", "file", `the token is ${secret}, keep safe`),
		];
		const header = { cwd: `/home/${secret}/proj`, previousSessionFiles: [`/home/${secret}/old/session.jsonl`] };
		const source = JSON.stringify({ entries, header });
		const flat = snapshot(entries, redactor(secret), header);
		expect(flat).not.toContain(secret);
		expect(flat).toContain("/.env");
		expect(flat).toContain("the token is");
		expect(JSON.stringify({ entries, header })).toBe(source);
		expect(snapshot(entries, undefined, header)).toContain(secret);
	});

	test("drops revival-only work-pool yield items from a subagent's session_init", () => {
		const init = entry("si", {
			type: "session_init",
			systemPrompt: ["base"],
			task: "work",
			tools: ["yield"],
			workPoolYieldItems: [{ id: "pool-revival-only", index: 0 }],
		});
		expect(snapshot([init], redactor("unrelated-secret"))).not.toContain("workPoolYieldItems");
		expect(init).toHaveProperty("workPoolYieldItems");
	});

	test("drops the revival-only resume record of a compaction", () => {
		const secret = "resumeleak-ABCDE";
		const compaction = entry("c0", {
			type: "compaction",
			summary: "what came before",
			resume: {
				version: RESUME_RECORD_VERSION,
				sessionId: "t",
				rules: "none",
				storeMaskRules: "off",
				reducers: {},
				builtAt: 0,
				entryCount: 1,
				cutEntryId: "c0",
				carried: [{ entry: messageEntry("u0", null, `the token is ${secret}`), onPath: true }],
			},
		});
		const flat = snapshot([compaction, messageEntry("u1", "c0", "after the cut")], redactor(secret));
		expect(flat).not.toContain(secret);
		expect(flat).not.toContain('"resume"');
		expect(flat).toContain("what came before");
		expect(compaction).toHaveProperty("resume");
	});

	test("drops what a side request of a usage entry was sent and answered, and keeps its usage", () => {
		const secret = "usageleak-ABCDE";
		const usage = entry("usage", {
			type: "model_usage",
			purpose: "title",
			api: "openai-completions",
			provider: "openrouter",
			model: "google/gemini-3-pro-preview",
			stopReason: "endTurn",
			usage: { input: 11, output: 3 },
			errorMessage: `refused: ${secret}`,
			completion: { prompt: `name this: ${secret}`, reply: `about ${secret}` },
			judgment: { state: "abc", answers: { q1: { answer: secret } } },
		});
		const flat = snapshot([messageEntry("u1", null, "hello"), usage], redactor(secret));
		expect(flat).not.toContain(secret);
		expect(flat).not.toContain('"completion"');
		expect(flat).not.toContain('"judgment"');
		expect(flat).toContain('"input":11');
		expect(flat).toContain("refused:");
		expect(usage).toHaveProperty("completion");
	});

	// Every field a reader of the share redaction found carrying conversation text, and one that
	// nobody knows: the last pass masks the text of each, whatever the cases before it know.
	test("masks the text of every field, named or not", () => {
		const marks = {
			fallbackReason: "fallbackleak-AAAAA",
			richText: "richtextleak-BBBBB",
			parentIrc: "ircleak-CCCCC",
			stopDetails: "stopleak-DDDDD",
			retryNote: "retryleak-EEEEE",
			abortMessage: "abortleak-FFFFF",
			inputTransform: "transformleak-GGGGG",
			compactionWarning: "warningleak-HHHHH",
			retainedPrompt: "retainedleak-IIIII",
			toolMeta: "toolmetaleak-JJJJJ",
			buildLabel: "buildlabelleak-KKKKK",
			toolDescription: "tooldescleak-LLLLL",
			unknownField: "unknownleak-MMMMM",
			unknownArguments: "unknownargsleak-OOOOO",
		};
		const entries: SessionEntry[] = [
			entry("mc", {
				type: "model_change",
				model: "anthropic/claude-sonnet-4-5",
				fallback: { from: "openai/gpt-5", trigger: "request-error", reason: `429 from ${marks.fallbackReason}` },
			}),
			message("rich", { role: "user", content: [{ type: "text", text: "hi" }], richText: [marks.richText] }),
			message("irc", { role: "user", content: [], parentIrc: { body: marks.parentIrc, from: "peer" } }),
			assistant([], {
				stopDetails: { explanation: marks.stopDetails },
				retryRecovery: { note: marks.retryNote },
				toolCallAbortMessages: { "call-1": marks.abortMessage },
				inputTransformations: [{ note: marks.inputTransform }],
			}),
			entry("comp", { type: "compaction", summary: "kept", warning: marks.compactionWarning }),
			message("summ", {
				role: "compactionSummary",
				summary: "kept",
				retainedPrompts: [{ type: "text", text: marks.retainedPrompt }],
			}),
			message("tool", {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "computer",
				isError: false,
				content: [{ type: "text", text: "ok" }],
				providerMetadata: { acknowledgedSafetyChecks: [{ id: "check-1", message: marks.toolMeta }] },
			}),
			message("dev", {
				role: "developer",
				content: "set up",
				additionalTools: [{ name: "probe", description: marks.toolDescription, parameters: {} }],
			}),
			entry("labelled", { type: "reset_boundary", runtime: { version: "1", label: marks.buildLabel } }),
			entry("odd", {
				type: "an_entry_type_nobody_knows",
				nest: { deeper: { note: marks.unknownField, arguments: { note: marks.unknownArguments } } },
			}),
		];
		const flat = snapshot(entries, new SecretObfuscator(Object.values(marks).map(mark => plain(mark))));
		const leaked = Object.entries(marks).flatMap(([field, mark]) => (flat.includes(mark) ? [field] : []));
		expect(leaked).toEqual([]);
		expect(flat).toContain('"id":"odd"');
		expect(flat).toContain('"type":"an_entry_type_nobody_knows"');
		expect(flat).toContain('"toolCallId":"call-1"');
	});

	// The keys the transcript is linked by are left standing wherever they are, so a secret written
	// into a field of such a name, at any depth, is uploaded as it stands. The keys hold ids, a type,
	// a role and a date, and nothing a session writes puts conversation text in one.
	test("leaves a linking key standing, whatever holds it", () => {
		const secret = "linkingkeyleak-NNNNN";
		const odd = entry("odd", { type: "a_type_nobody_knows", nest: { id: secret, note: secret } });
		const flat = snapshot([odd], redactor(secret));
		expect(flat).toContain(`"id":"${secret}"`);
		expect(flat).not.toContain(`"note":"${secret}"`);
		// Tool arguments are masked where the message is redacted, so a key of a linking name inside
		// them is masked there, not left standing by this list.
		const call = assistant([{ type: "toolCall", id: "c1", name: "read", arguments: { id: secret, path: secret } }]);
		expect(snapshot([call], redactor(secret))).not.toContain(secret);
	});

	// A reader of this change put secrets in an assistant's `inputTransformations`, whose records
	// take any field and any `type`: a name every object inherits, and a record that only calls
	// itself an image or a tool call, must not be read as the structure they imitate.
	test("masks a field that imitates a linking name or a content block", () => {
		const secret = "imitationleak-PPPPP";
		const call = assistant(
			[{ type: "toolCall", id: "c1", name: "read", arguments: { type: "image", note: secret } }],
			{
				inputTransformations: [
					{ type: "rewrite", toString: secret, constructor: secret, hasOwnProperty: secret, reason: secret },
					{ type: "image", reason: secret },
					{ type: "toolCall", arguments: { note: secret } },
				],
			},
		);
		const flat = snapshot([messageEntry("u1", null, "hello"), call], redactor(secret));
		expect(flat).not.toContain(secret);
	});

	test("keeps the bytes of an image block and the arguments of a tool call as they are", () => {
		const secret = "keptbytesleak-QQQQQ";
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
		const picture = message("img", {
			role: "user",
			content: [
				{ type: "image", data, mimeType: "image/png" },
				{ type: "text", text: `about ${secret}` },
			],
		});
		const flat = snapshot([picture], redactor(secret));
		expect(flat).toContain(data);
		expect(flat).not.toContain(secret);
	});

	// A `custom_message` entry holds its blocks in its own `content`, not under `message`. Its image
	// bytes must leave the share as they are: a regex that matches inside base64 would break the
	// picture, which the published release does not do.
	test("keeps the bytes of an image in a custom_message entry", () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
		const secret = "custompictureleak-SSSSS";
		// A `custom_message` entry has no `message`; the helpers above build message entries only.
		const entry = {
			id: "cm1",
			parentId: null,
			timestamp: "2026-06-12T00:00:00.000Z",
			type: "custom_message",
			customType: "note",
			display: true,
			content: [
				{ type: "image", data, mimeType: "image/png" },
				{ type: "text", text: `about ${secret}` },
			],
		} satisfies Record<string, unknown> as unknown as SessionEntry;
		const obfuscator = new SecretObfuscator([
			plain(secret),
			{ type: "regex" as const, content: "[A-Za-z0-9+/]{24,}" },
		]);
		const flat = snapshot([entry], obfuscator);
		expect(flat).toContain(data);
		expect(flat).not.toContain(secret);
	});

	test("masks already masked text to itself, for every kind of secret", () => {
		const obfuscator = new SecretObfuscator([
			plain("plainsecret-ABCDE"),
			plain("namedsecret-FGHIJ", "FRIENDLY"),
			{ type: "plain", content: "replacedsecret-KLMNO", mode: "replace" },
			{ type: "regex", content: "tok_[a-z0-9]+" },
		]);
		const text = "plainsecret-ABCDE, namedsecret-FGHIJ, replacedsecret-KLMNO, tok_abc123";
		const fallback = { from: "n", trigger: "request-error", reason: text };
		const once = snapshot(
			[messageEntry("u1", null, text), entry("mc", { type: "model_change", model: "m", fallback }, "u1")],
			obfuscator,
		);
		for (const secret of text.split(", ")) expect(once).not.toContain(secret);
		expect(JSON.stringify(buildShareSnapshot(manager(JSON.parse(once) as SessionData), { obfuscator }))).toBe(once);
	});

	test("leaves unlisted fields without a secret as they are, and a share with no secret to hide", () => {
		const fallback = { from: "n", trigger: "request-error", reason: "429 Too Many Requests" };
		const entries = [
			messageEntry("u1", null, "nothing to hide"),
			entry("mc", { type: "model_change", model: "m", fallback }, "u1"),
		];
		const untouched = snapshot(entries);
		expect(untouched).toContain("429 Too Many Requests");
		expect(snapshot(entries, new SecretObfuscator([]))).toBe(untouched);
		expect(snapshot(entries, redactor("a-secret-nobody-wrote"))).toBe(untouched);
	});

	test("drops private revival recipes and source paths from a shared session_init", () => {
		const contextMarker = "spawncontext-QWERTY";
		const planMarker = "spawnplan-ASDFG";
		const sourcePathMarker = "private-source-path-ZXCV";
		const spawnSpec: SubagentSpawnSpec = {
			v: 1,
			model: "anthropic/claude-sonnet-4-5",
			thinkingLevel: null,
			perCallModel: false,
			settings: { layers: { global: {}, overrides: {}, derived: false } },
			tools: { mountedToolNames: [], keepTodo: false, customTools: [] },
			policy: { cwd: "/work" },
			identity: { agentId: "Child" },
			prompt: {
				id: "Child",
				agentSystemPrompt: "agent prompt",
				context: `shared background ${contextMarker}`,
				planReference: `the plan ${planMarker}`,
				planReferencePath: "local://PLAN.md",
				worktree: "",
				cwd: "/work",
				structured: true,
				outputSchemaOverridesAgent: false,
				ircEnabled: false,
			},
			wake: { agent: { name: "task", description: "", source: "bundled" } },
		};
		const init: SessionInitEntry = {
			type: "session_init",
			id: "si",
			parentId: null,
			timestamp: "2026-10-04T00:00:00.000Z",
			systemPrompt: ["base"],
			systemPromptSources: [
				{
					id: "rules",
					kind: "instruction-files",
					label: "rules",
					path: `/${sourcePathMarker}/rules.md`,
					block: 0,
					start: 0,
					end: 4,
				},
			],
			task: "work",
			tools: ["read"],
			agent: "task",
		};
		const shared = (entry: SessionInitEntry) => {
			const sm = {
				getHeader: () => sessionData([], "x").header,
				getEntries: () => [entry],
				getLeafId: () => "si",
			} as unknown as SessionManager;
			// Redaction runs only when the obfuscator holds a secret.
			const obfuscator = new SecretObfuscator([{ type: "plain", content: "unrelated-secret-ZXCV" }]);
			return JSON.parse(JSON.stringify(buildShareSnapshot(sm, { obfuscator }))) as SessionData;
		};

		const snapshot = shared({
			...init,
			spawnSpec,
			heldChangeBase: {
				systemPrompt: [`held prompt ${contextMarker}`],
				systemPromptSources: init.systemPromptSources,
				settings: [{ id: "personality", value: planMarker }],
			},
		});
		const flat = JSON.stringify(snapshot);

		expect(flat).not.toContain(contextMarker);
		expect(flat).not.toContain(planMarker);
		expect(snapshot.entries[0]).not.toHaveProperty("spawnSpec");
		expect(snapshot.entries[0]).not.toHaveProperty("heldChangeBase");
		expect(flat).not.toContain(sourcePathMarker);
		expect(snapshot).toEqual(shared(init));
	});

	test("redacts the live build a subagent parked with as it redacts its system prompt", () => {
		const secret = "livebuildleak-QWERTY";
		const init: SessionInitEntry = {
			type: "session_init",
			id: "si",
			parentId: null,
			timestamp: "2026-12-01T00:00:00.000Z",
			systemPrompt: [`stored prompt ${secret}`],
			task: "work",
			tools: ["read"],
			livePromptBuild: { promptDigest: "5d2a9c0e41b7f3a8", build: [`live build ${secret}`] },
		};
		const sm = {
			getHeader: () => sessionData([], "x").header,
			getEntries: () => [init],
			getLeafId: () => "si",
		} as unknown as SessionManager;
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);

		const snapshot = JSON.parse(JSON.stringify(buildShareSnapshot(sm, { obfuscator }))) as SessionData;
		const shared = snapshot.entries[0] as SessionInitEntry;

		expect(JSON.stringify(snapshot)).not.toContain(secret);
		// Each block keeps what the system prompt's keeps, and the digest is no prompt text.
		expect(shared.livePromptBuild?.build[0]?.startsWith("live build ")).toBe(true);
		expect(shared.systemPrompt[0]?.startsWith("stored prompt ")).toBe(true);
		expect(shared.livePromptBuild?.promptDigest).toBe("5d2a9c0e41b7f3a8");
		expect(JSON.stringify(init)).toContain(secret);
	});

	test("redacts tool calls, errors, and bash metadata and drops opaque provider replay", () => {
		const secret = "asst-secret-ABCDE";
		const entries = [
			assistant(
				[
					{ type: "text", text: `answer ${secret}` },
					{
						type: "toolCall",
						id: "c1",
						name: "read",
						arguments: { path: `/x/${secret}` },
						intent: `intent ${secret}`,
						rawBlock: `raw ${secret}`,
					},
					{
						type: "anthropicServerTool",
						block: {
							type: "server_tool_use",
							id: "srvtoolu_1",
							name: "web_search",
							input: { query: `find ${secret}` },
						},
					},
					{
						type: "anthropicServerTool",
						block: {
							type: "web_search_tool_result",
							tool_use_id: "srvtoolu_1",
							content: [{ type: "web_search_result", encrypted_content: "ENCRYPTED_SERVER_RESULT" }],
						},
					},
				],
				{
					errorMessage: `boom ${secret}`,
					providerPayload: { type: "openaiResponsesHistory", items: [{ note: "OPAQUE_REPLAY" }] },
				},
			),
			bashMessage(
				{
					command: `echo ${secret}`,
					output: `out ${secret}`,
					meta: {
						source: { type: "path", value: `/home/${secret}/log` },
						diagnostics: { summary: `diag ${secret}`, messages: [`msg ${secret}`] },
						minimized: { filter: `lint-${secret}`, inputBytes: 1960, outputBytes: 27, artifactId: "2" },
					},
				},
				"a1",
			),
		];
		const source = JSON.stringify(entries);
		const flat = snapshot(entries, redactor(secret));
		for (const forbidden of [secret, "OPAQUE_REPLAY", "ENCRYPTED_SERVER_RESULT"])
			expect(flat).not.toContain(forbidden);
		expect(JSON.stringify(entries)).toBe(source);
	});

	test("redacts shown error text and drops older sessions' separate classification text", () => {
		const secret = "share-error-secret";
		const entries = [
			message("a1", {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: `400 key ${secret} rejected`,
				errorDisplayMessage: `400 key ${secret} rejected\nraw-http-request=/home/${secret}/dump.json`,
				errorClassificationMessage: `400 key ${secret} rejected`,
			}),
		];
		const flat = snapshot(entries, redactor(secret));
		expect(flat).not.toContain(secret);
		expect(flat).not.toContain("errorClassificationMessage");
		expect(flat).toContain("raw-http-request=");
	});

	test("strips reasoning_details from thinking and tool calls but preserves Gemini signatures", () => {
		const secret = "share-details-secret-ABCDE";
		const gemini = JSON.stringify({ perCall: { google: { thought_signature: "gemini-call-signature" } } });
		const encrypted = JSON.stringify({
			perCall: { type: "reasoning.encrypted", id: "call_1", data: "encrypted-blob", index: 1 },
		});
		const flat = snapshot(
			[
				assistant([
					{
						type: "thinking",
						thinking: `Use ${secret} now.`,
						thinkingSignature: JSON.stringify({
							reasoningDetails: [{ type: "reasoning.text", text: `Use ${secret} now.`, index: 0 }],
							field: "reasoning",
						}),
					},
					{ type: "toolCall", id: "call_1", name: "get_weather", arguments: {}, thoughtSignature: encrypted },
					{ type: "toolCall", id: "call_2", name: "get_weather", arguments: {}, thoughtSignature: gemini },
				]),
			],
			redactor(secret),
		);
		expect(flat).not.toContain(secret);
		expect(flat).not.toContain("encrypted-blob");
		expect(flat).toContain('"thinkingSignature":"reasoning"');
		expect(flat).toContain(JSON.stringify(gemini));
	});

	test("redacts and pre-scans all title-change fields and the bash minimizer filter", () => {
		const names = ["title", "previous", "trigger", "filter"];
		const secrets = names.map(name => `PLAIN_${name.toUpperCase()}`);
		const friendly = names.map(name => `TOK${name.toUpperCase()}ABC`);
		const [title, previousTitle, trigger, filter] = names.map(name => `tok_${name}_abc`);
		const entries = [
			titleChange(title, previousTitle, trigger),
			bashMessage(
				{
					meta: { minimized: { filter, inputBytes: 1960, outputBytes: 27, artifactId: "2" } },
				},
				"title-1",
			),
		];
		const source = JSON.stringify(entries);
		const flat = snapshot(
			entries,
			new SecretObfuscator([
				...secrets.map((secret, i) => plain(secret, friendly[i])),
				...names.map(name => ({ type: "regex" as const, content: `tok_${name}_[a-z]+` })),
			]),
			{ title: secrets.join(" ") },
		);
		for (const forbidden of [title, previousTitle, trigger, filter, ...friendly])
			expect(flat).not.toContain(forbidden);
		expect(flat).toContain('"inputBytes":1960');
		expect(flat).toContain('"artifactId":"2"');
		expect(JSON.stringify(entries)).toBe(source);
	});

	const plainSecret = "OTHERSECRET";
	const friendlyName = "TOKABC123";
	const regexSecret = "tok_abc123";
	const imageData = `binary noise ${regexSecret} more noise`;

	test.each([
		{
			field: "later bash output",
			entry: bashMessage({ output: `token is ${regexSecret}` }),
			collision: true,
			retained: false,
		},
		{
			field: "raw image bytes",
			entry: message("img", { role: "user", content: [{ type: "image", data: imageData, mimeType: "image/png" }] }),
			collision: false,
			retained: true,
		},
		{
			field: "opaque replay",
			entry: assistant([], { providerPayload: { items: [{ note: regexSecret }] } }),
			collision: false,
			retained: false,
		},
		{
			field: "image-shaped tool arguments",
			entry: assistant([
				{ type: "toolCall", id: "c", name: "read", arguments: { type: "image", value: regexSecret } },
			]),
			collision: true,
			retained: false,
		},
	])("pre-scans $field only when redacting it", ({ entry, collision, retained }) => {
		const obfuscator = new SecretObfuscator([
			plain(plainSecret, friendlyName),
			{ type: "regex", content: "tok_[a-z0-9]+" },
		]);
		const flat = snapshot([entry], obfuscator, { title: `investigating ${plainSecret}` });
		expect(flat).not.toContain(plainSecret);
		if (retained) expect(flat).toContain(imageData);
		else expect(flat).not.toContain(regexSecret);
		if (collision) {
			expect(flat).not.toContain(`${friendlyName}_`);
			const recovered = obfuscator.deobfuscate(flat);
			expect(recovered).toContain(plainSecret);
			expect(recovered).toContain(regexSecret);
			expect(obfuscator.deobfuscate(recovered)).toBe(recovered);
		} else {
			expect(flat).toContain(`${friendlyName}_`);
		}
	});

	test("redacts a regex secret at the bottom of tool arguments nested deeper than a recursive walk reaches", () => {
		const regexSecret = "tok_abc123";
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-06-12T00:00:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "inspect", arguments: nestedChain({ leaf: regexSecret }) },
					],
					timestamp: 1,
				},
			} as unknown as SessionEntry,
		];
		const sm = {
			getHeader: () => sessionData([], "x").header,
			getEntries: () => entries,
			getLeafId: () => "a1",
		} as unknown as SessionManager;
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "tok_[a-z0-9]+" }]);

		const snapshot = buildShareSnapshot(sm, { obfuscator });

		const message = snapshot.entries[0] as Extract<SessionEntry, { type: "message" }>;
		const call = (message.message as AssistantMessage).content[0] as ToolCall;
		const hidden = obfuscator.obfuscate(regexSecret);
		expect(nestingOf(call.arguments)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: hidden } });
		expect(hidden).not.toContain(regexSecret);
	});
});

describe("normalizeShareServerUrl", () => {
	test("strips trailing slashes and falls back to the default", () => {
		expect(normalizeShareServerUrl("https://my.omp.sh/s/")).toBe("https://my.omp.sh/s");
		expect(normalizeShareServerUrl("https://example.com/s///")).toBe("https://example.com/s");
		expect(normalizeShareServerUrl(undefined)).toBe("https://my.omp.sh/s");
		expect(normalizeShareServerUrl("   ")).toBe("https://my.omp.sh/s");
	});
});

function shareServer() {
	const uploads: Uint8Array<ArrayBuffer>[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			uploads.push(new Uint8Array(await request.arrayBuffer()));
			return Response.json({ id: "blobshareid01" });
		},
	});
	return { server, uploads, base: `http://localhost:${server.port}` };
}

async function decodeUpload(url: string, uploaded: Uint8Array<ArrayBuffer>): Promise<SessionData> {
	const key = await crypto.subtle.importKey("raw", Buffer.from(url.split("#")[1], "base64url"), "AES-GCM", false, [
		"decrypt",
	]);
	return open(key, uploaded);
}

describe("shareSession", () => {
	test("omits persisted cache-routing keys from sealed uploads regardless of secret redaction", async () => {
		using tempDir = TempDir.createSync("@omp-share-cache-keys-");
		const file = tempDir.join("session.jsonl");
		const data = sessionData([messageEntry("e1", null, "share me")], "e1", {
			id: "child-session",
			cwd: tempDir.path(),
			providerPromptCacheKey: "private-explicit-affinity",
			taskPromptCacheKey: "private-parent-provider-session:reviewer",
		});
		const persisted = `${[data.header, ...data.entries].map(entry => JSON.stringify(entry)).join("\n")}\n`;
		await Bun.write(file, persisted);
		const sm = await SessionManager.open(file);
		const { server, uploads, base } = shareServer();
		try {
			for (const obfuscator of [redactor("unrelated-secret"), undefined]) {
				const result = await shareSession(sm, { serverUrl: base, obfuscator });
				const opened = await decodeUpload(result.url, uploads.pop()!);
				expect(opened.header?.taskPromptCacheKey).toBeUndefined();
				expect(opened.header?.providerPromptCacheKey).toBeUndefined();
				expect(JSON.stringify(opened)).not.toContain("private-");
				expect(opened.header?.id).toBe(data.header!.id);
				expect(opened.leafId).toBe("e1");
				expect(opened.entries).toEqual(sm.getEntries());
			}
			expect(sm.getHeader()).toMatchObject(data.header!);
			expect(await Bun.file(file).text()).toBe(persisted);
		} finally {
			server.stop(true);
			await sm.close();
		}
	});

	test("uploads every entry of a session read from its newest compaction on", async () => {
		using tempDir = TempDir.createSync("@omp-share-partial-");
		const { file } = await generateSession(tempDir.path(), 1300 * KiB, { lastBefore: 100 * KiB });
		const sm = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const { server, uploads, base } = shareServer();
		try {
			expect(sm.isHistoryLoaded()).toBe(false);
			const result = await shareSession(sm, { serverUrl: base });
			const { entries } = await decodeUpload(result.url, uploads[0]!);
			expect(entries[0]?.parentId).toBeNull();
			expect(entries.map(entry => entry.id)).toEqual(sm.getEntries().map(entry => entry.id));
		} finally {
			server.stop(true);
			await sm.close();
		}
	});

	test("uploads nothing when another session replaces the shared one while its older entries are read", async () => {
		using tempDir = TempDir.createSync("@omp-share-replaced-");
		const { file } = await generateSession(tempDir.path(), 1300 * KiB, { lastBefore: 100 * KiB });
		const other = tempDir.join("other.jsonl");
		const data = sessionData([messageEntry("e1", null, "of the other session")], "e1", {
			id: "other-session",
			cwd: tempDir.path(),
		});
		await Bun.write(other, `${[data.header, ...data.entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const sm = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const { server, uploads, base } = shareServer();
		const load = sm.loadHistory.bind(sm);
		using _load = vi.spyOn(sm, "loadHistory").mockImplementation(async reason => {
			const loading = load(reason);
			await sm.setSessionFile(other);
			await loading;
		});
		try {
			expect(sm.isHistoryLoaded()).toBe(false);
			await expect(shareSession(sm, { serverUrl: base })).rejects.toThrow(
				"The session changed before it was shared.",
			);
			expect(sm.getSessionId()).toBe("other-session");
			expect(uploads).toEqual([]);
		} finally {
			server.stop(true);
			await sm.close();
		}
	});

	test("default store uploads a decryptable snapshot and uses the server-issued share ID", async () => {
		const entries = [messageEntry("e1", null, "share me"), messageEntry("e2", "e1", "second")];
		const { server, uploads, base } = shareServer();
		try {
			const result = await shareSession(manager(sessionData(entries, "e2")), { serverUrl: base });
			expect(result.method).toBe("server");
			expect(result.gistUrl).toBeUndefined();
			expect(result.url.split("#")[0]).toBe(`${base}/blobshareid01`);
			expect(uploads).toHaveLength(1);
			expect((await decodeUpload(result.url, uploads[0])).entries).toEqual(entries);
		} finally {
			server.stop(true);
		}
	});

	test("uploads a session holding a tool result nested deeper than JSON.stringify recurses", async () => {
		const deep = {
			type: "message",
			id: "r1",
			parentId: "e1",
			timestamp: "2026-06-12T00:00:00.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "inspect",
				content: [{ type: "text", text: "inspected" }],
				details: nestedChain({ leaf: "bottom" }),
				isError: false,
				timestamp: 1,
			},
		} as unknown as SessionEntry;
		const entries = [messageEntry("e1", null, "share me"), deep];
		const sm = {
			getHeader: () => sessionData([], "x").header,
			getEntries: () => entries,
			getLeafId: () => "r1",
			resolveReadOnlyImages: async <T extends object>(values: T[]): Promise<T[]> => values,
		} as unknown as SessionManager;
		let uploaded: Uint8Array<ArrayBuffer> | undefined;
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				uploaded = new Uint8Array(await req.arrayBuffer());
				return Response.json({ id: "deepshareid01" });
			},
		});
		try {
			const result = await shareSession(sm, { serverUrl: `http://localhost:${server.port}` });

			expect(result.truncated).toBe(false);
			if (!uploaded) throw new Error("Share server received no upload");
			const key = await crypto.subtle.importKey(
				"raw",
				Buffer.from(result.url.split("#")[1], "base64url"),
				"AES-GCM",
				false,
				["decrypt"],
			);
			const opened = await open(key, uploaded);
			expect(opened.entries[0]).toEqual(entries[0]);
			const message = (opened.entries[1] as Extract<SessionEntry, { type: "message" }>).message as ToolResultMessage;
			expect(message.content).toEqual([{ type: "text", text: "inspected" }]);
			expect(nestingOf(message.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		} finally {
			server.stop(true);
		}
	}, 20_000);
});

describe("share command", () => {
	test("rejects a missing path without creating or uploading a session", async () => {
		using tempDir = TempDir.createSync("@omp-share-missing-");
		const sessionArg = "./ghost.jsonl";
		const missingSession = path.join(tempDir.path(), "ghost.jsonl");
		const proc = Bun.spawn([process.execPath, CLI_ENTRY, "share", sessionArg], {
			cwd: tempDir.path(),
			env: {
				...process.env,
				NO_COLOR: "1",
				PI_CODING_AGENT_DIR: path.join(tempDir.path(), "agent"),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);

		expect(exitCode).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toBe(`Session "${sessionArg}" not found.\n`);
		expect(await Bun.file(missingSession).exists()).toBe(false);
	});

	test("shares a session the configured SQL storage holds", async () => {
		using tempDir = TempDir.createSync("@omp-share-sql-");
		let uploaded: Uint8Array<ArrayBuffer> | null = null;
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				uploaded = new Uint8Array(await req.arrayBuffer());
				return Response.json({ id: "sqlshareid001" });
			},
		});
		try {
			const agentDir = path.join(tempDir.path(), "agent");
			await Bun.write(path.join(agentDir, "config.yml"), `share:\n  serverUrl: http://localhost:${server.port}\n`);
			// What `session.storage: sql` reads: the database named by the connection-string file.
			const database = `sqlite://${path.join(tempDir.path(), "sessions.db")}`;
			const dsnFile = path.join(tempDir.path(), "dsn");
			await Bun.write(dsnFile, `${database}\n`);
			const sessionFile = path.join(tempDir.path(), "sessions/--project--/2026-10-04T00-00-00-000Z_sql-share.jsonl");
			const client = new SQL(database);
			const storage = await SqlSessionStorage.create({ client });
			const header = {
				type: "session",
				version: 3,
				id: "sql-share",
				timestamp: "2026-10-04T00:00:00.000Z",
				cwd: tempDir.path(),
			};
			const entry = messageEntry("u1", null, "only in the table");
			await storage.writeText(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
			await client.end();

			const proc = Bun.spawn([process.execPath, CLI_ENTRY, "share", sessionFile], {
				cwd: tempDir.path(),
				env: {
					...process.env,
					NO_COLOR: "1",
					PI_CODING_AGENT_DIR: agentDir,
					OMP_SESSION_STORAGE: "sql",
					OMP_SESSION_SQL_DSN_FILE: dsnFile,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);

			expect(exitCode, stderr).toBe(0);
			const keyText = stdout.match(/#(\S+)/)?.[1] ?? "";
			const key = await crypto.subtle.importKey("raw", Buffer.from(keyText, "base64url"), "AES-GCM", false, [
				"decrypt",
			]);
			const opened = await open(key, uploaded as unknown as Uint8Array<ArrayBuffer>);
			expect(JSON.stringify(opened)).toContain("only in the table");
		} finally {
			server.stop(true);
		}
	}, 30_000);
});

describe("buildShareSnapshot over cold entries", () => {
	/** Tool start markers before the cut of a compaction, so a session opened with its cold store holds them cold. */
	async function writeSessionWithColdMarkers(dir: string, secret: string): Promise<string> {
		const timestamp = "2026-06-12T00:00:00.000Z";
		const file = path.join(dir, "session.jsonl");
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "cold",
			timestamp,
			cwd: dir,
		};
		const ids = ["x1", "x2", "x3", "u1", "c1"];
		const entries = ids.map((id, index) => {
			const parentId = index === 0 ? null : ids[index - 1]!;
			if (id === "u1") return messageEntry(id, parentId, "the token is in the markers");
			if (id === "c1") {
				return {
					type: "compaction",
					id,
					parentId,
					timestamp,
					summary: "done",
					firstKeptEntryId: "u1",
					tokensBefore: 10,
				};
			}
			return {
				type: "custom",
				id,
				parentId,
				timestamp,
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: {
					toolCallId: `call_${id}`,
					toolName: "bash",
					args: { command: `echo ${secret} ${"x".repeat(512)}` },
				},
			};
		});
		await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
		return file;
	}

	function openSession(file: string, coldStore: boolean): Promise<SessionManager> {
		return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });
	}

	// Regression: a share with secrets masked reads back from the cold store, and resolves, the record of
	// every cold extension entry only to drop its `data`, which costs a read and parse per entry on each share.
	test("drops a cold custom entry's data without reading its record, and shares what a whole entry gives", async () => {
		using dir = TempDir.createSync("@omp-share-cold-");
		const secret = "hunter2-XYZZY";
		const file = await writeSessionWithColdMarkers(dir.path(), secret);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const cold = await openSession(file, true);
		const whole = await openSession(file, false);
		try {
			const markers = cold.getEntries().filter(entry => entry.type === "custom");
			expect(markers.map(entry => isColdEntry(entry))).toEqual([true, true, true]);
			const readsBefore = cold.coldStoreStats().materializations;

			const snapshot = buildShareSnapshot(cold, { obfuscator });

			expect(cold.coldStoreStats().materializations).toBe(readsBefore);
			expect(JSON.stringify(snapshot)).toBe(JSON.stringify(buildShareSnapshot(whole, { obfuscator })));
			expect(JSON.stringify(snapshot)).not.toContain(secret);
		} finally {
			await cold.close();
			await whole.close();
		}
	});

	// Regression: a share with secrets masked reads back from the cold store, and resolves, the record of
	// every older compaction, branch summary and custom message whose kept text is short, only to drop
	// its details or preserved data, which costs a read and parse per entry on each share.
	test("drops the details of cold summaries and custom messages without reading their records", async () => {
		using dir = TempDir.createSync("@omp-share-cold-");
		const secret = "hunter2-XYZZY";
		const timestamp = "2026-06-12T00:00:00.000Z";
		const dropped = { notes: [`${secret} ${"x".repeat(2048)}`] };
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "cold",
			timestamp,
			cwd: dir.path(),
		};
		// Only the three kinds lie before the cut: a cold message's content is read back whatever its size.
		const entries = [
			{
				type: "custom_message",
				id: "m0",
				parentId: null,
				timestamp,
				customType: "note",
				content: "short",
				display: true,
				details: dropped,
			},
			{
				type: "branch_summary",
				id: "b0",
				parentId: "m0",
				timestamp,
				fromId: "m0",
				summary: "left",
				details: dropped,
			},
			{
				type: "compaction",
				id: "c0",
				parentId: "b0",
				timestamp,
				summary: "done",
				firstKeptEntryId: "b0",
				tokensBefore: 10,
				details: dropped,
				preserveData: dropped,
			},
			messageEntry("u1", "c0", "the token is in the details"),
			{
				type: "compaction",
				id: "c1",
				parentId: "u1",
				timestamp,
				summary: "done",
				firstKeptEntryId: "u1",
				tokensBefore: 10,
			},
		];
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const cold = await openSession(file, true);
		const whole = await openSession(file, false);
		try {
			expect(["c0", "b0", "m0"].map(id => isColdEntry(cold.getEntry(id)!))).toEqual([true, true, true]);
			const readsBefore = cold.coldStoreStats().materializations;

			const snapshot = buildShareSnapshot(cold, { obfuscator });

			expect(cold.coldStoreStats().materializations).toBe(readsBefore);
			expect(JSON.stringify(snapshot)).toBe(JSON.stringify(buildShareSnapshot(whole, { obfuscator })));
			expect(JSON.stringify(snapshot)).not.toContain(secret);
		} finally {
			await cold.close();
			await whole.close();
		}
	});
});
