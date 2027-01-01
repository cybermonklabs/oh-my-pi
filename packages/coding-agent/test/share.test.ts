import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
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
import * as storeMask from "../src/secrets/session-store-mask";
import { isColdEntry } from "../src/session/cold-entries";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "../src/session/exit-diagnostics";
import type { SessionEntry, SessionHeader } from "../src/session/session-entries";
import { maskSessionEntry } from "../src/session/session-entry-mask";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { SqlSessionStorage } from "../src/session/sql-session-storage";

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
		storeMask: () => null,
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

/** Where `value` holds `text`: the keys that lead to each such string, joined by dots. */
function placesOf(text: string, value: unknown, at = ""): string[] {
	if (typeof value === "string") return value.includes(text) ? [at] : [];
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, item]) => placesOf(text, item, at ? `${at}.${key}` : key));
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
			deepCalls = stringify.mock.calls.filter(([value]) => nestsDeeperThan(value, DEEP_JSON_LEVELS)).length;
		} finally {
			stringify.mockRestore();
		}

		expect(deepCalls).toBe(0);
	});

	// JSON.stringify gives out at 40,000 levels and structuredClone with it; a recursive trim at about 22,800.
	test("trims a snapshot holding a tool result nested deeper than JSON.stringify recurses, and keeps the source whole", async () => {
		const key = await makeKey();
		const content = [
			{ type: "text", text: randomHex(10_000) },
			{ type: "image", data: randomHex(2_000), mimeType: "image/png" },
		];
		const details = nestedChain({ leaf: "bottom" });
		const result = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "inspect",
			content,
			details,
			isError: false,
		};
		const source = structuredClone(content);

		const { sealed, truncated } = await sealToFit(
			key,
			sessionData([message("r1", result)], "r1"),
			TEST_MAX_SEALED_BYTES,
		);

		expect(truncated).toBe(true);
		expect(sealed.byteLength).toBeLessThanOrEqual(TEST_MAX_SEALED_BYTES);
		const opened = (await open(key, sealed)).entries[0] as Extract<SessionEntry, { type: "message" }>;
		const shared = opened.message as ToolResultMessage;
		const text = (shared.content[0] as TextContent).text;
		expect(text.startsWith(source[0]!.text!.slice(0, 512))).toBe(true);
		expect(text.endsWith("\n…[truncated for share]")).toBe(true);
		expect(shared.content[1]).toEqual({ type: "text", text: "[image omitted from share]" });
		expect(nestingOf(shared.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		expect(content).toEqual(source);
		expect(nestingOf(details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
	}, 20_000);

	// A tool result's `details` can be an object that writes itself through `toJSON` (a class instance a tool
	// returned); the depth check reads no `toJSON`, so the seal must still write what one returns past
	// `JSON.stringify`'s 40,000 levels.
	test("seals a tool result whose details write a value nested 50,000 levels through toJSON", async () => {
		const key = await makeKey();
		const details = { toJSON: () => nestedChain({ leaf: "bottom" }) };
		const result = { role: "toolResult", toolCallId: "call-1", toolName: "inspect", details, isError: false };
		const data = sessionData([message("r1", { ...result, content: [{ type: "text", text: "ok" }] })], "r1");

		const { sealed, truncated } = await sealToFit(key, data, SERVER_MAX_SEALED_BYTES);

		expect(truncated).toBe(false);
		const opened = (await open(key, sealed)).entries[0] as Extract<SessionEntry, { type: "message" }>;
		expect(nestingOf((opened.message as ToolResultMessage).details)).toEqual({
			levels: DEEP_LEVELS,
			bottom: { leaf: "bottom" },
		});
	}, 30_000);
});

describe("buildShareSnapshot", () => {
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

	test("drops the revival state and the source paths of a subagent's session_init", () => {
		const secrets = ["spawncontext-QWERTY", "held-setting-ASDFG", "live-build-ZXCVB", "private-source-path-HJKL"];
		const init = {
			type: "session_init",
			systemPrompt: ["base"],
			task: "work",
			tools: ["read"],
			agent: "task",
		};
		const revived = entry("si", {
			...init,
			spawnSpec: { v: 1, prompt: { context: secrets[0] } },
			heldChangeBase: { systemPrompt: ["held"], settings: [{ id: "personality", value: secrets[1] }] },
			livePromptBuild: { promptDigest: "5d2a9c0e41b7f3a8", build: [secrets[2]] },
			systemPromptSources: [{ id: "rules", kind: "instruction-files", path: `/${secrets[3]}/rules.md`, block: 0 }],
		});
		// Redaction runs only when the obfuscator holds a secret.
		const obfuscator = redactor("unrelated-secret");
		const flat = snapshot([revived], obfuscator);
		expect(secrets.filter(secret => flat.includes(secret))).toEqual([]);
		expect(flat).toBe(snapshot([entry("si", init)], obfuscator));
		expect(placesOf(secrets[0]!, revived)).toEqual(["spawnSpec.prompt.context"]);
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

	// If this regresses, a share uploads a path or an address that the stored session must keep to stay usable.
	test("masks a held secret in a workspace path and in the provider's reason for rewriting input", async () => {
		const held = "synthetic-private-path-627581";
		const sm = SessionManager.inMemory("/tmp/project");
		await sm.setAdditionalDirectories([`/tmp/work-${held}`]);
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `check ${held}` }],
			inputTransformations: [{ type: "rewrite", path: "messages[0]", reason: `trimmed ${held}` }],
		} as unknown as AssistantMessage);

		const { header, entries } = buildShareSnapshot(sm, { obfuscator: redactor(held) });

		expect(placesOf(held, { header, entries })).toEqual([]);
		expect(header?.additionalDirectories?.[0]).toStartWith("/tmp/work-");
		expect(JSON.stringify(entries)).toContain('"reason":"trimmed ');
		expect(placesOf(held, { header: sm.getHeader(), entries: sm.getEntries() })).toEqual([
			"header.additionalDirectories.0",
			"entries.0.message.content.0.text",
			"entries.0.message.inputTransformations.0.reason",
		]);
	});

	// Each field the stored session keeps as written has to be decided for a share, which another person reads.
	test("masks the fields a stored session keeps, but for those its viewer finds and tells entries by", () => {
		const held = "value-in-a-kept-field";
		const fields = (...names: string[]) => Object.fromEntries(names.map(name => [name, held]));
		const says = (role: string, payload: object) => ({
			type: "message",
			message: { role, content: [], ...payload },
		});
		const records: Record<string, object> = {
			header: {
				type: "session",
				version: 3,
				...fields(
					"id",
					"timestamp",
					"titleSource",
					"cwd",
					"parentSession",
					"continuationOf",
					"origin",
					"forkTrigger",
				),
				...fields("forkedAt", "branchOf", "inheritedThroughEntryId", "requestCaptureStop"),
				...fields("requestCaptureDestination"),
				additionalDirectories: [held],
			},
			any: {
				type: "reset_boundary",
				...fields("id", "parentId", "timestamp", "activeLeafId", "copyOf"),
				runtime: fields("version", "commit", "branch", "diff"),
			},
			usage: {
				type: "model_usage",
				...fields("purpose", "role", "api", "provider", "model", "stopReason"),
				judgment: fields("state"),
			},
			thinking: { type: "thinking_level_change", ...fields("thinkingLevel", "configured") },
			model: { type: "model_change", ...fields("model", "role"), fallback: fields("from", "trigger") },
			tier: { type: "service_tier_change", serviceTier: fields("openai", "anthropic", "google", "devin") },
			compaction: {
				type: "compaction",
				...fields("firstKeptEntryId", "method", "providerReplayThroughEntryId"),
				preserveData: {
					anthropicCompaction: {
						...fields("type", "provider", "model", "signature", "encryptedContent"),
						toolChanges: [{ type: held, tool: fields("type", "name"), opaque: { any: held } }],
					},
				},
			},
			branch: { type: "branch_summary", ...fields("fromId") },
			custom: { type: "custom", ...fields("customType") },
			customMessage: { type: "custom_message", content: [], ...fields("customType", "attribution", "tag") },
			label: { type: "label", ...fields("targetId") },
			title: { type: "title_change", ...fields("source") },
			rules: { type: "ttsr_injection", injectedRules: [held] },
			account: { type: "credential_pin", ...fields("provider", "hash") },
			init: {
				type: "session_init",
				...fields("agent", "modelRole", "resolvedModel", "perCallModelIdentity", "perCallThinkingLevel"),
				...fields("outputSchemaMode", "spawns", "advisor", "parentToolCallId"),
				tools: [held],
				mountedTools: [held],
				skills: [held],
				hiddenSkills: [held],
				retryFallback: { primary: held, chain: [held] },
				systemPromptSources: [fields("kind")],
			},
			mode: { type: "mode_change", ...fields("mode") },
			user: says("user", fields("timestamp", "attribution", "tag")),
			assistant: says("assistant", {
				...fields("api", "provider", "model", "responseId", "requestId", "upstreamProvider", "upstreamModel"),
				...fields("serviceTier", "stopReason"),
				disabledFeatures: [held],
				stopDetails: fields("type", "category"),
				retryRecovery: {
					...fields("kind", "status", "recovery", "recoveredAt"),
					supersededBy: fields("responseId", "provider", "model"),
				},
				requestControls: {
					tools: { declared: [held], deferred: [held], active: [held] },
					effort: fields("topLevel", "tail"),
				},
				requestCapture: fields("status", "turnId", "manifest", "reason"),
				inputTransformations: [fields("type", "path", "reason")],
				content: [
					{ type: "thinking", ...fields("itemId", "thinkingSignature") },
					{ type: "text", ...fields("textSignature") },
					{
						type: "toolCall",
						...fields("id", "name", "customWireName", "namespace", "thoughtSignature"),
						providerMetadata: {
							...fields("type", "providerItemId"),
							actions: [{ ...fields("type", "button"), keys: [held] }],
							pendingSafetyChecks: [fields("id", "code")],
						},
					},
					{ type: "redactedThinking", ...fields("data") },
					{ type: "fallback", from: fields("model"), to: fields("model") },
					{ type: "image", ...fields("mimeType", "detail", "url"), providerFile: fields("provider", "id", "uri") },
				],
				providerPayload: { type: "cursorHistory", ...fields("wireRoute", "digest") },
			}),
			result: says("toolResult", {
				...fields("toolCallId", "toolName", "attribution"),
				providerMetadata: { type: held, screenshot: fields("type", "file_id") },
			}),
			extension: says("custom", fields("customType", "attribution", "tag")),
			hook: says("hookMessage", fields("customType", "attribution", "tag")),
			left: says("branchSummary", fields("fromId")),
			summary: says("compactionSummary", fields("method")),
			bash: says("bashExecution", {
				meta: {
					artifactError: held,
					truncation: fields("direction", "truncatedBy", "artifactId"),
					source: fields("type"),
					limits: { columnTruncated: fields("unit", "artifactId", "selectorBase") },
					minimized: fields("artifactId"),
				},
			}),
			mention: says("fileMention", { files: [fields("skippedReason")] }),
		};
		const mask = new storeMask.SessionStoreMasker({
			env: () => ({ SERVICE_API_KEY: held }),
			agentDir: "/nonexistent/agent",
		}).snapshot("/tmp");
		const source = structuredClone(records);

		const stored = Object.fromEntries(Object.entries(records).map(([name, r]) => [name, maskSessionEntry(r, mask)]));
		const { header, ...entries } = records;
		const shared = buildShareSnapshot({
			getHeader: () => header,
			getEntries: () => Object.values(entries),
			getLeafId: () => null,
			storeMask: () => mask,
		} as unknown as SessionManager);

		expect(stored).toEqual(records);
		const names = Object.keys(entries);
		const read = Object.fromEntries(shared.entries.map((each, index) => [names[index], each]));
		expect(placesOf(held, { header: shared.header, ...read })).toEqual([
			"header.id",
			"header.timestamp",
			"any.id",
			"any.parentId",
			"any.timestamp",
			"custom.customType",
			"customMessage.customType",
			"label.targetId",
			"user.message.timestamp",
			"assistant.message.content.2.id",
			"result.message.toolCallId",
			"extension.message.customType",
			"hook.message.customType",
		]);
		expect(records).toEqual(source);
	});

	test("leaves a linking key standing at its own place only", () => {
		const secret = "linkingkeyleak-NNNNN";
		const odd = entry(secret, { type: "a_type_nobody_knows", nest: { id: secret, type: secret, note: secret } });
		const call = assistant([{ type: "toolCall", id: secret, name: "read", arguments: { id: secret, path: secret } }]);
		const shared = JSON.parse(snapshot([odd, call], redactor(secret))) as SessionData;
		expect(placesOf(secret, shared.entries)).toEqual(["0.id", "1.message.content.0.id"]);
	});

	// An assistant's `inputTransformations` take any field and any `type`: a name every object inherits, and a
	// record that only calls itself an image or a tool call, must not be read as the structure they imitate.
	test("masks a field that imitates a linking name or a content block", () => {
		const secret = "imitationleak-PPPPP";
		const call = assistant(
			[{ type: "toolCall", id: "c1", name: "read", arguments: { type: "image", note: secret } }],
			{
				inputTransformations: [
					{ type: "rewrite", toString: secret, constructor: secret, hasOwnProperty: secret, reason: secret },
					{ type: "image", reason: secret, data: secret },
					{ type: "toolCall", arguments: { note: secret } },
				],
			},
		);
		const flat = snapshot([messageEntry("u1", null, "hello"), call], redactor(secret));
		expect(flat).not.toContain(secret);
	});

	// A rule that matches inside base64 would break the picture. A `custom_message` entry holds its blocks in its own
	// `content`, not under `message`.
	test("keeps the bytes of an image, in a message and in a custom_message entry", () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
		const secret = "keptbytesleak-QQQQQ";
		const content = [
			{ type: "image", data, mimeType: "image/png" },
			{ type: "text", text: `about ${secret}` },
		];
		const obfuscator = new SecretObfuscator([plain(secret), { type: "regex", content: "[A-Za-z0-9+/]{24,}" }]);
		for (const picture of [
			message("img", { role: "user", content }),
			entry("cm1", { type: "custom_message", customType: "note", display: true, content }),
		]) {
			const flat = snapshot([picture], obfuscator);
			expect(flat).toContain(`"data":"${data}","mimeType":"image/png"`);
			expect(flat).not.toContain(secret);
		}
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

	test("redacts every text of an error: the shown one, and the provider's own", () => {
		const secret = "share-error-secret";
		const failed = message("a1", {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: `400 key ${secret} rejected`,
			errorDisplayMessage: `400 key ${secret} rejected\nraw-http-request=/home/${secret}/dump.json`,
			errorClassificationMessage: `400 key ${secret} rejected`,
		});
		const flat = snapshot([failed], redactor(secret));
		expect(flat).not.toContain(secret);
		expect(flat).toContain("raw-http-request=");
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
		const call = assistant([
			{ type: "toolCall", id: "call-1", name: "inspect", arguments: nestedChain({ leaf: regexSecret }) },
		]);
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "tok_[a-z0-9]+" }]);

		const shared = buildShareSnapshot(manager(sessionData([call], "a1")), { obfuscator });

		const { message } = shared.entries[0] as Extract<SessionEntry, { type: "message" }>;
		const { arguments: masked } = (message as AssistantMessage).content[0] as ToolCall;
		const hidden = obfuscator.obfuscate(regexSecret);
		expect(nestingOf(masked)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: hidden } });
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
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// If this regresses, a share uploads a secret that the session store holds only as a marker (an environment value,
	// which `secrets.enabled: auto` gives no obfuscator), or a pasted one in a field the typed redaction does not name.
	test.each([true, false])(
		"uploads no held secret, whatever field holds it (share.redactSecrets: %s)",
		async redact => {
			const stored = "synthetic-environment-value-5521";
			const pasted = "synthetic-pasted-value-8834";
			const image = { type: "image" as const, data: Buffer.alloc(600, 7).toString("base64"), mimeType: "image/png" };
			spyOn(storeMask, "processSessionStoreMasker").mockReturnValue(
				new storeMask.SessionStoreMasker({
					env: () => ({ SERVICE_API_KEY: stored }),
					agentDir: "/nonexistent/agent",
				}),
			);
			const sm = SessionManager.inMemory("/tmp");
			sm.setStoreMasking({ enabled: () => true, agentDir: "/nonexistent/agent" });
			const id = sm.appendMessage({
				role: "user",
				content: [{ type: "text", text: `deploy with ${stored} and ${pasted}` }, image],
				parentIrc: { from: "worker", body: `use ${stored} or ${pasted}` },
				timestamp: 1,
			});
			const live = JSON.stringify(sm.getEntries());
			const { server, uploads, base } = shareServer();
			try {
				const result = await shareSession(sm, {
					serverUrl: base,
					obfuscator: redact ? redactor(pasted) : undefined,
				});
				const opened = await decodeUpload(result.url, uploads[0]);
				const text = JSON.stringify(opened);

				expect({
					stored: text.includes(stored),
					markers: text.split("[REDACTED:env:SERVICE_API_KEY]").length - 1,
					pasted: text.includes(pasted),
				}).toEqual({ stored: false, markers: 2, pasted: !redact });
				expect(opened.entries).toMatchObject([
					{ id, message: { role: "user", content: [{ type: "text" }, image], parentIrc: { from: "worker" } } },
				]);
				expect(JSON.stringify(sm.getEntries())).toBe(live);
			} finally {
				server.stop(true);
				await sm.close();
			}
		},
	);

	test("omits persisted cache-routing keys from sealed uploads regardless of secret redaction", async () => {
		using tempDir = TempDir.createSync("omp-share-cache-keys-");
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

	// If this regresses, sharing a long session needs several copies of all its text and images in memory at once.
	test("writes a session entry by entry at every attempt to fit it, and builds no copy of the whole", async () => {
		const secret = "long-session-secret-ABCDE";
		const entries = Array.from({ length: 40 }, (_, index) =>
			messageEntry(`e${index}`, index === 0 ? null : `e${index - 1}`, `${secret} ${randomHex(12_000)}`),
		);
		const entrySize = JSON.stringify(entries[0]).length;
		const resolvedTogether = new Set<number>();
		const sm = {
			...manager(sessionData(entries, "e39")),
			resolveReadOnlyImages: async <T extends object>(values: T[]): Promise<T[]> => {
				resolvedTogether.add(values.length);
				return values;
			},
		} as SessionManager;
		const { server, uploads, base } = shareServer();
		const stringify = spyOn(JSON, "stringify");
		const encode = spyOn(TextEncoder.prototype, "encode");
		const clone = spyOn(globalThis, "structuredClone");
		try {
			const shared = await shareSession(sm, { serverUrl: base, obfuscator: redactor(secret) });
			const written = stringify.mock.results.map(result => String(result.value).length);
			const encoded = encode.mock.calls.map(([text]) => text?.length ?? 0);
			const cloned = clone.mock.calls.map(([value]) => value);
			vi.restoreAllMocks();
			const copied = cloned.map(value => JSON.stringify(value).length);

			expect(shared.truncated).toBe(true);
			expect(Math.max(...written, ...encoded, ...copied)).toBeLessThan(2 * entrySize);
			expect([...resolvedTogether]).toEqual([1]);
			const opened = await decodeUpload(shared.url, uploads[0]!);
			expect(opened.entries.map(each => each.id)).toEqual(entries.map(each => each.id));
			expect(JSON.stringify(opened)).not.toContain(secret);
		} finally {
			server.stop(true);
		}
	});

	// If this regresses, a secret removed while a long session is being shared is uploaded with the entries still to come.
	test.each<[string, (obfuscator: SecretObfuscator) => void]>([
		["a secret is removed", obfuscator => obfuscator.removeNamedSecret("mine")],
		["a secret gets another value", obfuscator => obfuscator.registerNamedSecret("mine", "its-next-value-ABCDE")],
		["redaction is switched off", obfuscator => obfuscator.setObfuscating(false)],
	])("uploads nothing when %s between two entries", async (_name, change) => {
		const secret = "named-session-secret-ABCDE";
		const entries = [messageEntry("e0", null, secret), messageEntry("e1", "e0", secret)];
		for (let at = 1; at <= 3 * entries.length; at++) {
			const obfuscator = new SecretObfuscator([]);
			obfuscator.registerNamedSecret("mine", secret);
			let resolved = 0;
			const sm = {
				...manager(sessionData(entries, "e1")),
				resolveReadOnlyImages: async <T extends object>(values: T[]): Promise<T[]> => {
					if (++resolved === at) change(obfuscator);
					return values;
				},
			} as SessionManager;
			const { server, uploads, base } = shareServer();
			try {
				await expect(shareSession(sm, { serverUrl: base, obfuscator })).rejects.toThrow("nothing was uploaded");
				expect({ resolved: resolved >= at, uploads }).toEqual({ resolved: true, uploads: [] });
			} finally {
				server.stop(true);
			}
		}
	});

	test("masks every entry as the session store masks when the share begins", async () => {
		const stored = "synthetic-environment-value-5521";
		const mask = new storeMask.SessionStoreMasker({
			env: () => ({ SERVICE_API_KEY: stored }),
			agentDir: "/nonexistent/agent",
		}).snapshot("/tmp");
		let reads = 0;
		const sm = {
			...manager(sessionData([messageEntry("e0", null, stored), messageEntry("e1", "e0", stored)], "e1")),
			storeMask: () => (reads++ === 0 ? mask : null),
		} as SessionManager;
		const { server, uploads, base } = shareServer();
		try {
			const shared = await shareSession(sm, { serverUrl: base });
			expect(JSON.stringify(await decodeUpload(shared.url, uploads[0]!))).not.toContain(stored);
		} finally {
			server.stop(true);
		}
	});

	// If this regresses, the text beside a placeholder goes out although it is secret together with the placeholder's value.
	test("redacts a secret whose first half stands as a placeholder that only a later entry explains", async () => {
		const rules = ["acct_[0-9]{8}", "acct_[0-9]{8}:[a-z]{12}"].map(content => ({ type: "regex" as const, content }));
		const key = "one-key-for-both-sessions-0123456789";
		const placeholder = new SecretObfuscator(rules, key).obfuscate("acct_12345678");
		expect(placeholder).not.toContain("12345678");
		const entries = [
			messageEntry("e0", null, `login with ${placeholder}:abcdefghijkl please`),
			messageEntry("e1", "e0", "the account is acct_12345678"),
		];
		const { server, uploads, base } = shareServer();
		try {
			const shared = await shareSession(manager(sessionData(entries, "e1")), {
				serverUrl: base,
				obfuscator: new SecretObfuscator(rules, key),
			});
			const text = JSON.stringify(await decodeUpload(shared.url, uploads[0]!));
			expect(text).toContain("login with ");
			expect(text).not.toMatch(/abcdefghijkl|12345678/);
		} finally {
			server.stop(true);
		}
	});

	test("uploads a session holding a tool result nested deeper than JSON.stringify recurses", async () => {
		const details = nestedChain({ leaf: "bottom" });
		const content = [{ type: "text", text: "inspected" }];
		const result = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "inspect",
			content,
			details,
			isError: false,
		};
		const first = messageEntry("e1", null, "share me");
		const { server, uploads, base } = shareServer();
		try {
			const shared = await shareSession(manager(sessionData([first, message("r1", result, "e1")], "r1")), {
				serverUrl: base,
			});

			expect(shared.truncated).toBe(false);
			const opened = await decodeUpload(shared.url, uploads[0]!);
			expect(opened.entries[0]).toEqual(first);
			const uploaded = (opened.entries[1] as Extract<SessionEntry, { type: "message" }>)
				.message as ToolResultMessage;
			expect(uploaded.content).toEqual([{ type: "text", text: "inspected" }]);
			expect(nestingOf(uploaded.details)).toEqual({ levels: DEEP_LEVELS, bottom: { leaf: "bottom" } });
		} finally {
			server.stop(true);
		}
	}, 20_000);
});

describe("share command", () => {
	test("rejects a missing path without creating or uploading a session", async () => {
		using tempDir = TempDir.createSync("omp-share-missing-");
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
		using tempDir = TempDir.createSync("omp-share-sql-");
		const { server, uploads, base } = shareServer();
		try {
			const agentDir = path.join(tempDir.path(), "agent");
			await Bun.write(path.join(agentDir, "config.yml"), `share:\n  serverUrl: ${base}\n`);
			// What `session.storage: sql` reads: the database named by the connection-string file.
			const database = `sqlite://${path.join(tempDir.path(), "sessions.db")}`;
			const dsnFile = path.join(tempDir.path(), "dsn");
			await Bun.write(dsnFile, `${database}\n`);
			const sessionFile = path.join(tempDir.path(), "sessions/--project--/2026-10-04T00-00-00-000Z_sql-share.jsonl");
			const client = new SQL(database);
			const storage = await SqlSessionStorage.create({ client });
			const entries = [messageEntry("u1", null, "only in the table")];
			const { header } = sessionData(entries, "u1", { id: "sql-share", cwd: tempDir.path() });
			await storage.writeText(sessionFile, `${[header, ...entries].map(line => JSON.stringify(line)).join("\n")}\n`);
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
			const url = stdout.match(/\S+#\S+/)?.[0] ?? "";
			expect(JSON.stringify(await decodeUpload(url, uploads[0]!))).toContain("only in the table");
		} finally {
			server.stop(true);
		}
	}, 30_000);
});

// A redacted share throws the opaque state of an entry away. Reading it back from the cold store first costs a read and
// a parse for each older entry on every share.
describe("a redacted share over cold entries", () => {
	const secret = "hunter2-XYZZY";
	const bulk = { notes: [`${secret} ${"x".repeat(2048)}`] };
	const cut = (id: string, parentId: string, firstKeptEntryId: string, fields: object = {}) =>
		entry(id, { type: "compaction", summary: "done", firstKeptEntryId, tokensBefore: 10, ...fields }, parentId);
	const started = (id: string, parentId: string | null) =>
		entry(id, { type: "custom", customType: TOOL_EXECUTION_START_CUSTOM_TYPE, data: bulk }, parentId);

	test.each([
		{
			of: "custom entries",
			cold: ["x1", "x2"],
			entries: [
				started("x1", null),
				started("x2", "x1"),
				messageEntry("u1", "x2", "the token is in the markers"),
				cut("c1", "u1", "u1"),
			],
		},
		{
			of: "summaries and custom messages",
			cold: ["m0", "b0", "c0"],
			entries: [
				entry("m0", { type: "custom_message", customType: "note", content: "short", display: true, details: bulk }),
				entry("b0", { type: "branch_summary", fromId: "m0", summary: "left", details: bulk }, "m0"),
				cut("c0", "b0", "b0", { details: bulk, preserveData: bulk }),
				messageEntry("u1", "c0", "the token is in the details"),
				cut("c1", "u1", "u1"),
			],
		},
	])("leaves the dropped state of $of unread, and shares what whole entries give", async ({ cold, entries }) => {
		using dir = TempDir.createSync("omp-share-cold-");
		const file = path.join(dir.path(), "session.jsonl");
		const { header } = sessionData([...entries], "c1", { cwd: dir.path() });
		await Bun.write(file, [header, ...entries].map(line => `${JSON.stringify(line)}\n`).join(""));
		const opened = (coldStore: boolean) =>
			SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true, coldStore });
		const coldSession = await opened(true);
		const whole = await opened(false);
		const { server, uploads, base } = shareServer();
		try {
			const obfuscator = redactor(secret);
			expect(cold.map(id => isColdEntry(coldSession.getEntry(id)!))).toEqual(cold.map(() => true));
			const readsBefore = coldSession.coldStoreStats().materializations;

			const shared = JSON.stringify(buildShareSnapshot(coldSession, { obfuscator }));
			const { url } = await shareSession(coldSession, { serverUrl: base, obfuscator });

			expect(coldSession.coldStoreStats().materializations).toBe(readsBefore);
			expect(shared).toBe(JSON.stringify(buildShareSnapshot(whole, { obfuscator })));
			expect(JSON.stringify(await decodeUpload(url, uploads[0]!))).toBe(shared);
			expect(shared).not.toContain(secret);
		} finally {
			server.stop(true);
			await coldSession.close();
			await whole.close();
		}
	});
});
