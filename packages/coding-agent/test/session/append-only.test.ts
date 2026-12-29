import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import * as capabilities from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgDefaultThinkingLevel,
	cfgPersonality,
	cfgProvidersCacheWarming,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { refreshAgentDiscovery } from "@oh-my-pi/pi-coding-agent/task";
import { cfgComputerEnabled, cfgTodoEnabled, cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { type } from "@oh-my-pi/omptype";
import { isRecord, isStringList, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import type { RestartInput, RestartResult } from "../fixtures/append-only-restart-process";
import {
	answer as messagesAnswer,
	GATEWAY,
	gatewaySessionOptions,
	heldOpen,
	textOf,
	toolCallAnswer,
} from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import {
	apiOpenAIModelsYml,
	appendOnlyGatewayModelsYml,
	continuesResponsesPrefix,
	firstResponsesDifference,
	type GatewayRequest,
	OPENAI_BASE_URL,
	RESPONSES_GATEWAY_BASE_URL,
	type ResponsesInputItem,
	responsesTextAnswer,
	responsesToolCallAnswer,
} from "../helpers/openai-gateway";
import { pinSnapshotHost } from "../helpers/snapshot-host";
import { type HeldWarmerTimer, holdWarmerTimer } from "../helpers/warmer-timer";

const MINUTE = 60_000;
const GPT62 = "gpt-6.2-sol";
const GPT61 = "gpt-6.1-sol";
const OPUS = "claude-opus-5-5";
const PRAGMATIC = "Pragmatic, direct senior engineer";
const TARGETS = [
	{ name: "gpt-6.2-sol gateway", model: GPT62, direct: false },
	{ name: "gpt-6.2-sol api.openai.com", model: GPT62, direct: true },
	{ name: OPUS, model: OPUS, direct: false },
	{ name: GPT61, model: GPT61, direct: false },
] as const;
type Target = (typeof TARGETS)[number];
const APPEND_ONLY_TARGETS = TARGETS.filter(target => target.model === GPT62);

interface WireRequest extends GatewayRequest {
	model: string;
	previous_response_id?: string;
	tool_choice?: unknown;
}

interface RecordedRequest {
	body: WireRequest;
	logical: WireRequest;
	compact: boolean;
}

type Reply = (request: WireRequest, turn: number, messages: boolean) => Response | Promise<Response> | undefined;

/** Both routes are needed when a single session changes providers. Reconstruct deltas from emitted SSE output. */
function captureRequests(reply?: Reply) {
	const requests: RecordedRequest[] = [];
	const anchors = new Map<string, ResponsesInputItem[]>();
	const errors: string[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			const address = String(url);
			if (address === new URL(OPENAI_BASE_URL).origin && init?.method === "HEAD") return new Response(null);
			const messages = address === `${GATEWAY}/v1/messages`;
			const responses = [OPENAI_BASE_URL, RESPONSES_GATEWAY_BASE_URL].some(base => address === `${base}/responses`);
			const compact = [OPENAI_BASE_URL, RESPONSES_GATEWAY_BASE_URL].some(
				base => address === `${base}/responses/compact`,
			);
			if (!messages && !responses && !compact) {
				errors.push(address);
				throw new Error(`Unexpected request to ${address}`);
			}
			const body = JSON.parse(requestBodyText(init) ?? "{}") as WireRequest;
			const anchor = body.previous_response_id && anchors.get(body.previous_response_id);
			if (body.previous_response_id && !anchor) {
				errors.push(`Unknown response anchor ${body.previous_response_id}`);
				throw new Error(errors.at(-1));
			}
			const logical = anchor ? { ...body, input: [...anchor, ...(body.input ?? [])] } : body;
			requests.push({ body, logical, compact });
			if (compact)
				return Response.json({ output: [{ type: "compaction", encrypted_content: "fixture-compaction" }] });
			const turn = requests.length;
			const response =
				(await reply?.(body, turn, messages)) ??
				(messages
					? messagesAnswer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" })
					: responsesTextAnswer(turn, `seen ${turn}`));
			if (responses && address === `${OPENAI_BASE_URL}/responses` && response.ok) {
				// A delta is anchored to the prior logical input and the native items that reply generated.
				const stream = await response.clone().text();
				const output: ResponsesInputItem[] = [];
				for (const frame of stream.split("\n\n")) {
					if (!frame.startsWith("data: {")) continue;
					const event = JSON.parse(frame.slice(6));
					if (event.type === "response.output_item.done") {
						// Response IDs and lifecycle status cannot be replayed as these input types.
						const { id: _id, status: _status, ...item } = event.item;
						output.push(item);
					}
					if (event.type === "response.completed") {
						anchors.set(event.response.id, [...(logical.input ?? []), ...output]);
					}
				}
			}
			return response;
		}),
	);
	return { requests, errors, restore: () => spy.mockRestore() };
}

async function writeModels(dir: TempDir, target: Target, customize?: Row["modelsYml"]): Promise<void> {
	// Leave the platform transport default in charge of chaining, rather than inheriting the gateway's opt-out.
	const models = target.direct
		? apiOpenAIModelsYml().replace("    compat:\n      statefulResponses: false\n", "")
		: appendOnlyGatewayModelsYml();
	await Bun.write(dir.join("models.yml"), customize ? customize(models) : models);
}

function findModel(registry: ModelRegistry, id: string): Model {
	const model = registry.find(id === OPUS ? "anthropic" : "openai", id);
	if (!model) throw new Error(`Missing model ${id}`);
	return model;
}

interface SessionFixture {
	session: AgentSession;
	settings: Settings;
	registry: ModelRegistry;
	dir: TempDir;
	setClock(minutes: number): void;
}

async function withSession(
	dir: TempDir,
	target: Target,
	options: CreateAgentSessionOptions,
	steps: (fixture: SessionFixture) => Promise<void>,
	setClock: SessionFixture["setClock"],
	bindPrompt = false,
): Promise<void> {
	const authStorage = createInMemoryAuthStorage();
	const registry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const settings = options.settings ?? Settings.isolated(defaultSettings);
	try {
		const model = findModel(registry, target.model);
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			toolNames: ["read", "bash"],
			contextFiles: [{ path: dir.join("AGENTS.md"), content: "Check the build output." }],
			skills: [],
			...options,
			authStorage,
			modelRegistry: registry,
			settings,
			// Catalog rows check classification. These rows need the prompt writer even before that rule exists.
			model:
				bindPrompt && target.model === GPT62 && model.thinking
					? { ...model, thinking: { ...model.thinking, prefixBinding: true } }
					: model,
		});
		try {
			await steps({ session, settings, registry, dir, setClock });
		} finally {
			await session.dispose();
		}
	} finally {
		authStorage.close();
	}
}

const defaultSettings = {
	"providers.cacheRetention": "long",
	"compaction.enabled": false,
	"compaction.supersedeReads": false,
	"compaction.dropUseless": false,
	"retry.enabled": false,
	"features.unexpectedStopDetection": "none",
} as const;

type RestartStep = {
	before?(sessionFile: string, setClock: SessionFixture["setClock"]): Promise<void>;
} & (
	| {
			options: CreateAgentSessionOptions | (() => Promise<CreateAgentSessionOptions>);
			drive(fixture: SessionFixture): Promise<void>;
	  }
	| { child: Pick<RestartInput, "appendSystemPrompt" | "prompt" | "secret"> }
);

interface Row {
	modelsYml?(models: string): string;
	options?: CreateAgentSessionOptions;
	drive(fixture: SessionFixture): Promise<void>;
	reopen?: {
		options: CreateAgentSessionOptions;
		drive(fixture: SessionFixture): Promise<void>;
	};
	reply?: Reply;
	restarts?: RestartStep[];
	secret?: string;
	bindPrompt?: boolean;
	assert?(requests: RecordedRequest[], fixture: SessionFixture): void;
	/** Rows with an explicit boundary or retry compare their own request pairs. */
	customPrefix?: boolean;
	/** Omit when the row needs to check bytes before rejecting an extra request. */
	count?: number;
}

function inventory(
	name: string,
	scenario: (target: Target, dir: TempDir) => Row,
	targets: readonly Target[] = TARGETS,
): void {
	for (const target of targets) {
		it(`${name} / ${target.name}`, async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			const row = scenario(target, dir);
			await writeModels(dir, target, row.modelsYml);
			const capture = captureRequests(row.reply);
			const realNow = Date.now.bind(Date);
			const clock = vi.spyOn(Date, "now");
			const setClock = (minutes: number) => clock.mockImplementation(() => realNow() + minutes * MINUTE);
			const previousSecret = process.env.INVENTORY_SERVICE_API_KEY;
			if (row.secret) process.env.INVENTORY_SERVICE_API_KEY = row.secret;
			const restoreHost = pinSnapshotHost();
			try {
				const verify = async (fixture: SessionFixture) => {
					expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
					const { requests } = capture;
					if (row.count !== undefined) {
						expect(
							requests.map(request => request.body.model),
							"request count or routing differs",
						).toHaveLength(row.count);
					}
					const primary = requests.filter(request => !request.compact && request.body.model === GPT62);
					const controls = requests.filter(request => request.body.model !== GPT62);
					if (controls.length) {
						for (const { body } of controls) {
							expect(body.input?.some(item => item.type === "additional_tools") ?? false).toBe(false);
						}
						await expectControlSnapshot(controls, fixture);
					}
					if (target.model === GPT62) {
						expect(primary.length, "no main request used GPT-6.2").toBeGreaterThan(0);
						if (target.direct && name === "effort-change") {
							expect(
								primary.some(request => request.body.previous_response_id),
								"platform requests did not chain",
							).toBe(true);
						}
						if (!row.customPrefix) expectSequence(primary.map(request => request.logical));
						row.assert?.(requests, fixture);
					}
				};
				let sessionFile: string | undefined;
				let firstSession: SessionFixture | undefined;
				await withSession(
					dir,
					target,
					row.options ?? {},
					async fixture => {
						firstSession = fixture;
						await row.drive(fixture);
						if (!row.reopen && !row.restarts) {
							await verify(fixture);
							return;
						}
						await fixture.session.sessionManager.flush();
						sessionFile = fixture.session.sessionManager.getSessionFile();
					},
					setClock,
					row.bindPrompt,
				);
				if (row.reopen) {
					if (!sessionFile) throw new Error("Expected a persisted session to reopen in this process");
					const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
					const reopened = row.reopen;
					await withSession(
						dir,
						target,
						{ ...reopened.options, sessionManager: manager },
						async fixture => {
							await reopened.drive(fixture);
							await verify(fixture);
						},
						setClock,
					);
				}
				if (row.restarts) {
					if (!sessionFile || !firstSession) throw new Error("Expected a persisted session to restart");
					for (const [index, step] of row.restarts.entries()) {
						const last = index === row.restarts.length - 1;
						await step.before?.(sessionFile, setClock);
						if ("child" in step) {
							const run = await restartInChild(dir, target, sessionFile, capture.requests.length, step.child);
							capture.requests.push(...run.requests.map(body => ({ body, logical: body, compact: false })));
							// Child rows read the transcript from disk; the first fixture supplies their snapshot identity.
							if (last) await verify(firstSession);
							continue;
						}
						const options = typeof step.options === "function" ? await step.options() : step.options;
						const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
						await withSession(
							dir,
							target,
							{ ...options, sessionManager: manager },
							async fixture => {
								await step.drive(fixture);
								await manager.flush();
								if (last) await verify(fixture);
							},
							setClock,
							row.bindPrompt,
						);
					}
				}
			} finally {
				if (row.secret) {
					if (previousSecret === undefined) delete process.env.INVENTORY_SERVICE_API_KEY;
					else process.env.INVENTORY_SERVICE_API_KEY = previousSecret;
				}
				clock.mockRestore();
				capture.restore();
				restoreHost();
			}
		}, 60_000);
	}
}

async function restartInChild(
	dir: TempDir,
	target: Target,
	sessionFile: string,
	turnOffset: number,
	step: Pick<RestartInput, "appendSystemPrompt" | "prompt" | "secret">,
): Promise<RestartResult> {
	const out = dir.join("restart-request.json");
	const input: RestartInput = {
		cwd: dir.path(),
		model: target.model,
		direct: target.direct,
		sessionFile,
		turnOffset,
		out,
		settings: { ...defaultSettings, "secrets.maskSessionStore": true },
		...step,
	};
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../fixtures/append-only-restart-process.ts"),
			JSON.stringify(input),
		],
		{
			cwd: dir.path(),
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				TMPDIR: process.env.TMPDIR,
				TZ: "UTC",
				PI_TEST_RUNTIME: "1",
			},
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	if (exitCode !== 0) throw new Error(`The restart process exited with ${exitCode}: ${stderr}`);
	return (await Bun.file(out).json()) as RestartResult;
}

function normalizeBody(body: WireRequest, { dir, session }: SessionFixture): string {
	// Only machine/run identities are replaced: workspace paths, session/cache keys, generated IDs, and dates.
	return JSON.stringify(body, (key, value: unknown) => {
		if (key === "prompt_cache_key" || key === "user" || key === "safety_identifier") return "<key>";
		if (typeof value !== "string") return value;
		return value
			.replaceAll(dir.path(), "<workspace>")
			.replaceAll(session.sessionManager.getSessionId(), "<session>")
			.replace(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?\b/g, "<date>");
	});
}

/** A field's path in a request, one segment per key or index, so a key holding a `.` names no other field. */
type ProsePosition = readonly (string | number)[];

/**
 * Masks the words of authored prose but keeps whether they change: each position (such as `system[0]` or one tool's
 * schema description) numbers the distinct texts a case sends there, in the order it sends them. A wording change
 * compares equal, while a text that changes between two requests of one case, such as a system prompt rebuilt
 * mid-session, shows as a new number at that position only. An empty string stays empty.
 */
class AuthoredProse {
	#positions = new Map<string, Map<string, number>>();

	mask(position: ProsePosition, value: unknown): unknown {
		if (typeof value !== "string" || value.length === 0) return value;
		const key = JSON.stringify(position);
		let texts = this.#positions.get(key);
		if (texts === undefined) {
			texts = new Map();
			this.#positions.set(key, texts);
		}
		let number = texts.get(value);
		if (number === undefined) {
			number = texts.size + 1;
			texts.set(value, number);
		}
		return `<authored prose ${number}>`;
	}
}

/** A longer string is projected as its digest and length, which still names the field that changed. */
const PROJECTED_STRING_CHARS = 48;

function projectedDigest(text: string): string {
	return `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16)} (${text.length} chars)`;
}

/** Both wire shapes carry an instruction as one string or as content parts, each part's words in its `text`. */
function maskedInstruction(content: unknown, prose: AuthoredProse, position: ProsePosition): unknown {
	if (!Array.isArray(content)) return prose.mask(position, content);
	return content.map((part, index) =>
		isRecord(part) && "text" in part ? { ...part, text: prose.mask([...position, index], part.text) } : part,
	);
}

// JSON Schema keywords whose values are subschemas. A `description` anywhere else is data, not prose: a parameter
// named `description`, or a literal under `const`, `enum`, `default` or `examples`.
const SUBSCHEMA_MAPS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
]);
const SUBSCHEMA_LISTS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const SUBSCHEMAS = new Set([
	"items",
	"additionalProperties",
	"additionalItems",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"propertyNames",
	"unevaluatedItems",
	"unevaluatedProperties",
	"contentSchema",
]);

function maskedSchema(schema: unknown, prose: AuthoredProse, position: ProsePosition): unknown {
	if (!isRecord(schema)) return schema;
	return Object.fromEntries(
		Object.entries(schema).map(([key, field]) => {
			const at = [...position, key];
			if (key === "description") return [key, prose.mask(at, field)];
			if (SUBSCHEMA_MAPS.has(key) && isRecord(field)) {
				return [
					key,
					Object.fromEntries(
						Object.entries(field).map(([name, value]) => [name, maskedSchema(value, prose, [...at, name])]),
					),
				];
			}
			if (SUBSCHEMA_LISTS.has(key) && Array.isArray(field)) {
				return [key, field.map((value, index) => maskedSchema(value, prose, [...at, index]))];
			}
			if (SUBSCHEMAS.has(key)) {
				return [
					key,
					Array.isArray(field)
						? field.map((value, index) => maskedSchema(value, prose, [...at, index]))
						: maskedSchema(field, prose, at),
				];
			}
			return [key, field];
		}),
	);
}

/** Fields a request sets on a tool beside its definition: they stay on the request's own entry. */
const TOOL_PLACEMENT = new Set(["name", "type", "cache_control", "defer_loading"]);

function maskedToolDefinition(
	tool: Record<string, unknown>,
	name: string,
	prose: AuthoredProse,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(tool)
			.filter(([key]) => !TOOL_PLACEMENT.has(key))
			.map(([key, field]) => {
				const at = ["tools", name, key];
				if (key === "description") return [key, prose.mask(at, field)];
				return [key, key === "input_schema" || key === "parameters" ? maskedSchema(field, prose, at) : field];
			}),
	);
}

function projectedStrings(value: unknown): unknown {
	if (typeof value === "string") return value.length > PROJECTED_STRING_CHARS ? projectedDigest(value) : value;
	if (Array.isArray(value)) return value.map(projectedStrings);
	if (!isRecord(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, projectedStrings(field)]));
}

/**
 * Each request repeats the same tools, so a snapshot keeps each distinct definition once, readable, under its tool's
 * name (a second definition under one name gets a numbered key) and a request names that key.
 */
function toolDefinitionKey(definitions: Record<string, unknown>, name: string, definition: unknown): string {
	const json = JSON.stringify(definition);
	for (let n = 1; ; n++) {
		const key = n === 1 ? name : `${name} (${n})`;
		if (!Object.hasOwn(definitions, key)) {
			definitions[key] = definition;
			return key;
		}
		if (JSON.stringify(definitions[key]) === json) return key;
	}
}

/**
 * A control request with the prose the source writes into it masked (system and developer instruction text, tool
 * and schema descriptions) and every other field kept, so a wording change compares equal while a moved cache
 * breakpoint or a changed parameter schema does not, and the snapshot diff shows the field that moved.
 */
function controlProjection(json: string, definitions: Record<string, unknown>, prose: AuthoredProse): unknown {
	const { tools, ...body } = JSON.parse(json) as Record<string, unknown>;
	const instruction = (field: string) => (item: unknown, index: number) =>
		isRecord(item) && (item.role === "system" || item.role === "developer") && "content" in item
			? { ...item, content: maskedInstruction(item.content, prose, [field, index]) }
			: item;
	const masked: Record<string, unknown> = { ...body };
	if ("system" in body) masked.system = maskedInstruction(body.system, prose, ["system"]);
	if ("instructions" in body) masked.instructions = prose.mask(["instructions"], body.instructions);
	if (Array.isArray(body.messages)) masked.messages = body.messages.map(instruction("messages"));
	if (Array.isArray(body.input)) masked.input = body.input.map(instruction("input"));
	const projected = projectedStrings(masked) as Record<string, unknown>;
	if (tools === undefined) return projected;
	projected.tools = !Array.isArray(tools)
		? projectedStrings(tools)
		: tools.map(tool => {
				if (!isRecord(tool) || typeof tool.name !== "string") return projectedStrings(tool);
				const definition = projectedStrings(maskedToolDefinition(tool, tool.name, prose));
				return {
					...Object.fromEntries(Object.entries(tool).filter(([key]) => TOOL_PLACEMENT.has(key))),
					definition: toolDefinitionKey(definitions, tool.name, definition),
				};
			});
	return projected;
}

async function expectControlSnapshot(controls: RecordedRequest[], fixture: SessionFixture): Promise<void> {
	const bodies = controls.map(request => normalizeBody(request.body, fixture));
	const toolDefinitions: Record<string, unknown> = {};
	const prose = new AuthoredProse();
	const requests = controls.map(({ body }, index) => ({
		tools: body.tools?.flatMap(tool => (isRecord(tool) && typeof tool.name === "string" ? [tool.name] : [])) ?? [],
		...(body.messages
			? {
					systemBlocks: Array.isArray(body.system) ? body.system.length : Number(body.system !== undefined),
					messages: body.messages.map(message => message.role),
				}
			: { input: body.input?.map(item => [item.type, item.role].filter(Boolean).join("/")) ?? [] }),
		request: controlProjection(bodies[index]!, toolDefinitions, prose),
	}));
	try {
		expect({ toolDefinitions, requests }).toMatchSnapshot();
	} catch (cause) {
		// Keep the normalized JSON and its projection after fixture cleanup, to diff the field the snapshot names.
		const diagnosticDir = await TempDir.create("@pi-append-only-snapshot-");
		await Promise.all([
			Bun.write(diagnosticDir.join("tool-definitions.json"), JSON.stringify(toolDefinitions, null, 2)),
			...bodies.flatMap((body, index) => [
				Bun.write(diagnosticDir.join(`request-${index + 1}.json`), body),
				Bun.write(
					diagnosticDir.join(`projection-${index + 1}.json`),
					JSON.stringify(requests[index]!.request, null, 2),
				),
			]),
		]);
		throw new Error(
			`Request snapshot differs. Normalized bodies and projections in request order: ${diagnosticDir.path()}\n${cause}`,
			{
				cause,
			},
		);
	}
}

function expectUnchangedTools(earlier: WireRequest, later: WireRequest, label: string): void {
	expect(firstResponsesDifference({ tools: earlier.tools }, { tools: later.tools }), label).toBeUndefined();
}

function expectPrefix(earlier: GatewayRequest, later: GatewayRequest): void {
	expect({
		continues: continuesResponsesPrefix(earlier, later),
		difference: firstResponsesDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

function expectSequence(requests: GatewayRequest[]): void {
	for (const [i, request] of requests.entries()) {
		if (i > 0) expectPrefix(requests[i - 1]!, request);
	}
}

function tail(before: GatewayRequest, after: GatewayRequest): ResponsesInputItem[] {
	return (after.input ?? []).slice(before.input?.length ?? 0);
}

function wireNotices(before: GatewayRequest, after: GatewayRequest): ResponsesInputItem[] {
	return tail(before, after).filter(item => item.role === "developer");
}

function customTypes(session: AgentSession): string[] {
	return session.messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
}

function expectPromptChange(
	before: GatewayRequest,
	after: GatewayRequest,
	session: AgentSession,
	...parts: string[]
): void {
	const appended = tail(before, after);
	const notices = appended.filter(item => item.role === "developer");
	expect(notices.length, `number of appended developer items for ${parts.join(", ")}`).toBe(1);
	for (const part of parts) expect(textOf(notices), "appended developer text").toContain(part);
	expect(appended.indexOf(notices[0]!), "the prompt-change item must precede the new user turn").toBeLessThan(
		appended.findLastIndex(item => item.role === "user"),
	);
	expect(
		session.messages.filter(message => message.role === "custom" && message.customType === "system-prompt-change"),
		"hidden prompt-change records",
	).toMatchObject([{ display: false }]);
}

function logical(requests: RecordedRequest[]): WireRequest[] {
	return requests.filter(request => !request.compact && request.body.model === GPT62).map(request => request.logical);
}

async function changePersonality({ session, settings }: SessionFixture): Promise<void> {
	const previous = cfgPersonality.get(settings);
	cfgPersonality.override(settings, "pragmatic");
	await session.refreshBaseSystemPrompt(undefined, { settingsChange: [{ setting: cfgPersonality, previous }] });
}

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
	assert(requests, { session }) {
		const [first, changed, due, lapsed] = logical(requests);
		expectPromptChange(first!, changed!, session, PRAGMATIC);
		expect(wireNotices(changed!, due!), "extra developer item at hold deadline").toEqual([]);
		expect(wireNotices(due!, lapsed!), "extra developer item after lapse").toEqual([]);
		expect(customTypes(session)).not.toContain("settings-notice");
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
	assert(requests, { session }) {
		const [first, changed] = logical(requests);
		expectPromptChange(first!, changed!, session, "Check the release checklist.");
	},
}));

inventory("forced-rebuild /add-dir", (_target, dir) => ({
	count: 3,
	async drive({ session }) {
		await session.prompt("First turn.");
		const added = dir.join("added-workspace");
		await fs.mkdir(added);
		await session.sessionManager.addWorkspaceDirectory(added);
		await session.refreshBaseSystemPrompt();
		await session.prompt("After adding a directory.");
		await session.prompt("One more turn.");
	},
	assert(requests, { session }) {
		const [first, changed] = logical(requests);
		expectPromptChange(first!, changed!, session, "added-workspace");
	},
}));

const GUIDE = "<guide>Check the parser before editing.</guide>";
const CHANGED_GUIDE = "<guide>Check the renderer before editing.</guide>";
for (const kind of ["a", "b", "b2", "c", "d"] as const) {
	inventory(`extension-prompt (${kind})`, () => {
		let guide: string | undefined = GUIDE;
		let starts = 0;
		// Resolved by the next request. A turn an idle delivery (an IRC message, a job result) wakes starts once the
		// delivery window closes, and runs before_agent_start with reason `wake` before its request, so `starts` counts
		// it; its request shows that the turn was sent.
		let nextRequest: PromiseWithResolvers<void> | undefined;
		const firstSent = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				starts++;
				if (guide !== undefined) return { systemPrompt: [...event.systemPrompt, guide] };
			});
		};
		return {
			count: kind === "b2" ? 3 : 2,
			options: { extensions: [extension] },
			reply(_request, turn, messages) {
				nextRequest?.resolve();
				if (kind !== "b" || turn !== 1) return undefined;
				firstSent.resolve();
				return heldOpen(
					messages ? messagesAnswer(turn, { cacheWriteTokens: 100 }) : responsesTextAnswer(turn, "seen 1"),
					releaseFirst.promise,
				);
			},
			async drive({ session }) {
				if (kind === "b") {
					const run = session.prompt("First turn.");
					try {
						await firstSent.promise;
						await session.followUp("Continue this run.", undefined, { synthetic: true });
					} finally {
						releaseFirst.resolve();
						await run;
					}
					await session.waitForIdle();
					return;
				}
				await session.prompt("First turn.");
				if (kind === "a") guide = CHANGED_GUIDE;
				if (kind === "c") guide = undefined;
				if (kind === "b2") {
					await session.refreshBaseSystemPrompt();
					// An idle delivery starts its turn once the base's delivery window closes
					// (`IDLE_DELIVERY_WINDOW_MS`, src/session/agent-session.ts:793), so wait for that turn's request.
					const woken = (nextRequest = Promise.withResolvers<void>());
					await session.deliverIrcMessage({
						id: "wake-1",
						from: "Peer",
						to: MAIN_AGENT_ID,
						body: "Check the run.",
						ts: Date.now(),
					});
					await withTimeout(woken.promise, 8_000, "The IRC message started no turn");
					await session.waitForRunEnd();
					const jobs = session.asyncJobManager;
					if (!jobs) throw new Error("Expected the session job manager");
					await session.refreshBaseSystemPrompt();
					const resumed = (nextRequest = Promise.withResolvers<void>());
					jobs.register("bash", "build", async () => "build passed", { id: "job-1", ownerId: MAIN_AGENT_ID });
					// The base replaced `settleAsyncWork()` (upstream 0730879325b); these are its steps, as the base's
					// test/agent-session-async-delivery.test.ts `settleOwnedJobs` takes them, with the result's turn.
					await jobs.waitForOwnerJobs(MAIN_AGENT_ID, { excludeSuppressed: true });
					await jobs.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
					await withTimeout(resumed.promise, 8_000, "The job result started no turn");
					await session.waitForRunEnd();
					return;
				}
				await session.prompt("Second turn.");
			},
			assert(requests, { session }) {
				const [first, second, third] = logical(requests);
				expect(textOf(first!.input), "the first request lacks the hook's guide").toContain(GUIDE);
				expect(starts, "before_agent_start ran the wrong number of times").toBe(
					kind === "b" ? 1 : kind === "b2" ? 3 : 2,
				);
				if (kind === "a") expectPromptChange(first!, second!, session, "Check the renderer before editing.");
				else if (kind === "c") expectPromptChange(first!, second!, session, "guide", "removed");
				else {
					expect(wireNotices(first!, second!), "unexpected developer item for the same hook output").toEqual([]);
					if (third) expect(wireNotices(second!, third), "background delivery added a developer item").toEqual([]);
				}
			},
		};
	});
}

function lookupTool(pattern = false): AgentTool {
	return {
		name: "lookup_record",
		label: "Look up record",
		description: "Find a record by its key.",
		parameters: type({ i: "string", key: pattern ? /^[A-Z]+$/ : "string" }),
		async execute() {
			return { content: [{ type: "text", text: "lookup completed" }], details: undefined };
		},
	};
}

function expectAddedTool(before: GatewayRequest, after: GatewayRequest, name: string): void {
	const added = tail(before, after).filter(item => item.type === "additional_tools");
	expect(added, `appended declaration for ${name}`).toMatchObject([{ role: "developer", tools: [{ name }] }]);
	expect(JSON.stringify(added), "additional tool must not request strict decoding or carry pattern").not.toMatch(
		/"(?:strict|pattern)":/,
	);
}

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

function call(turn: number, messages: boolean, name: string, args: { i: string; [key: string]: unknown }): Response {
	return messages
		? toolCallAnswer(turn, name, args, { cacheWriteTokens: 100 })
		: responsesToolCallAnswer(turn, name, args);
}

/**
 * Moves the clock `minutes` ahead once the next reply has arrived, before its turn's maintenance runs: maintenance
 * measures idle time from the newest message. Never while a request waits for its reply: a clock step there spends
 * that request's first-event budget, and the provider sends the request again.
 */
function stepClockAfterNextReply({ session, setClock }: SessionFixture, minutes: number): void {
	const stop = session.subscribe(event => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		stop();
		setClock(minutes);
	});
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
		await session.reconcileBuiltinTools({ settingsChange: [{ setting: cfgTodoEnabled, previous: false }] });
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
		const previous = cfgToolsMaxTimeout.get(settings);
		cfgToolsMaxTimeout.override(settings, 120);
		await session.holdToolDeclarationChange([{ setting: cfgToolsMaxTimeout, previous }]);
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

for (const idle of [false, true]) {
	inventory(idle ? "idle-flush" : "per-turn-prune", () => {
		return {
			count: idle ? 6 : 4,
			options: { settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }) },
			reply(_request, turn, messages) {
				if (turn === 1 || turn === (idle ? 3 : 2))
					return call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" });
				return undefined;
			},
			async drive(fixture) {
				const { session, dir } = fixture;
				await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
				if (!idle) {
					await session.prompt("Read the same file twice in this run.");
					await session.prompt("Continue using both read results.");
					return;
				}
				await session.prompt("Read the fixture.");
				// Keep the stale result outside the 8,000-token warm prune window.
				await session.prompt(
					`Read the fixture again.\n${"Retain this separation from the first tool result. ".repeat(1100)}`,
				);
				stepClockAfterNextReply(fixture, 91);
				await session.prompt("Check the retained results before maintenance.");
				await session.prompt("Resume after the idle flush interval.");
			},
			assert(requests, { session }) {
				const requests62 = logical(requests);
				const firstResult = requests62[1];
				const secondResult = requests62[idle ? 3 : 2];
				const later = requests62.at(-1);
				const outputs = (request: WireRequest) =>
					request.input?.filter(item => item.type === "function_call_output");
				expect(JSON.stringify(outputs(firstResult!)), "first read result was not delivered").toContain(
					"The original read result.",
				);
				expect(outputs(secondResult!), "both read calls did not return outputs").toHaveLength(2);
				expect(outputs(later!), "a read result was blanked").toEqual(outputs(secondResult!));
				expect(
					session.sessionManager
						.getBranch()
						.filter(
							entry =>
								entry.type === "message" &&
								entry.message.role === "toolResult" &&
								entry.message.prunedAt !== undefined,
						),
					"a prunedAt marker was persisted",
				).toEqual([]);
			},
		};
	});
}

for (const off of [false, true]) {
	inventory(off ? "thinking-off" : "effort-change", () => ({
		count: 3,
		async drive({ session }) {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("First turn at high effort.");
			session.setThinkingLevel(off ? ThinkingLevel.Off : ThinkingLevel.Low);
			await session.prompt("After adjusting effort.");
			await session.prompt("One more turn.");
		},
		assert(requests) {
			const [first, changed, later] = logical(requests);
			expect(first!.reasoning, "baseline effort").toMatchObject({ effort: "high" });
			expect(
				tail(first!, changed!).filter(item => item.type === "configuration_update"),
				"effort update at the tail",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			expect(
				later!.input?.filter(item => item.type === "configuration_update"),
				"effort update was dropped or repeated",
			).toHaveLength(1);
			if (off)
				expect(JSON.stringify(requests), "Off sent a none effort or Juice item").not.toMatch(
					/"effort":"none"|Juice:/,
				);
		},
	}));
}

function withoutStrict(request: WireRequest): WireRequest {
	return {
		...request,
		tools: request.tools?.map(tool =>
			isRecord(tool) ? Object.fromEntries(Object.entries(tool).filter(([key]) => key !== "strict")) : tool,
		),
	};
}

function strictFallbackRow(target: Target, restart: boolean): Row {
	return {
		count: (target.model === OPUS ? 4 : 5) + Number(restart),
		customPrefix: true,
		reply(request, turn, messages) {
			if (turn !== 3 || messages) return undefined;
			const tool = request.tools?.find(tool => isRecord(tool) && tool.strict === true);
			if (!isRecord(tool)) throw new Error("The rejected request did not have a strict tool");
			return Response.json(
				{ error: { message: `Invalid schema for function '${tool.name}': strict mode unsupported` } },
				{ status: 400 },
			);
		},
		async drive({ session }) {
			await session.prompt("First request with strict tools.");
			await session.refreshRpcHostTools([lookupTool(true)]);
			await session.prompt("Request with the new tool.");
			await session.prompt("Request rejected for its strict tools.");
			await session.prompt("Request after the fallback.");
		},
		restarts: restart
			? [
					{
						options: {},
						async drive({ session }) {
							await session.refreshRpcHostTools([lookupTool(true)]);
							await session.prompt("Request after restarting.");
						},
					},
				]
			: undefined,
		assert(requests) {
			const [first, added, rejected, retry, later, resumed] = logical(requests);
			const loose = withoutStrict(first!);
			if (resumed) expectPrefix({ ...later!, tools: loose.tools }, resumed);
			expect(
				first!.tools?.some(tool => isRecord(tool) && tool.strict === true),
				"first request has no strict declaration",
			).toBe(true);
			expectSequence([first!, added!, rejected!]);
			expectAddedTool(first!, added!, "lookup_record");
			expectPrefix({ ...rejected!, tools: loose.tools }, retry!);
			expectPrefix(retry!, { ...rejected!, tools: loose.tools });
			expectPrefix(retry!, later!);
			const { input: _input, previous_response_id: _anchor, ...rejectedBody } = rejected!;
			const { input: _retryInput, previous_response_id: _retryAnchor, ...retryBody } = retry!;
			expect(retryBody, "retry changed request fields other than strict declarations").toEqual({
				...rejectedBody,
				tools: loose.tools,
			});
		},
	};
}

inventory("strict-fallback", target => strictFallbackRow(target, false));
inventory("strict-fallback restart", target => strictFallbackRow(target, true));

function responsePrefixRecords(session: AgentSession) {
	return session.sessionManager
		.getBranch()
		.filter(entry => entry.type === "custom" && entry.customType === "openai-responses-prefix");
}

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
				expect(responsePrefixRecords(session)).toHaveLength(0);
				await session.prompt("First request with strict tools.");
			},
			assert(requests, { session }) {
				const [rejected, retry] = logical(requests);
				expect(rejected!.tools).toContainEqual(expect.objectContaining({ strict: true }));
				const expected = withoutStrict(rejected!);
				expectPrefix(expected, retry ?? {});
				expectPrefix(retry!, expected);
				expect(requests, "one rejected request and one retry").toHaveLength(2);
				const records = responsePrefixRecords(session);
				expect(records).toHaveLength(1);
				expect(records[0]).toMatchObject({ data: { tools: expected.tools } });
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
					if (turn !== 3) return undefined;
					return Response.json(
						{ error: { message: `Invalid schema for function '${rejectedName}': strict mode unsupported` } },
						{ status: 400 },
					);
				},
				async drive({ session }) {
					await session.prompt("First request with strict tools.");
					if (added) await session.refreshRpcHostTools([tool]);
					await session.prompt("Before the rejected request.");
					recordsBefore = responsePrefixRecords(session);
					await session.prompt("Request rejected for a tool outside the kept declarations.");
					await session.prompt("First request after the rejection.");
					await session.prompt("Second request after the rejection.");
					recordsAfter = responsePrefixRecords(session);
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
					expect(recordsBefore, "the original prefix was recorded").toHaveLength(1);
					expect(recordsAfter, "the 400 must not add a prefix record").toEqual(recordsBefore);
				},
			};
		},
		APPEND_ONLY_TARGETS,
	);
}

/** An 11-second cache entry, refreshed one second after each request, and an extension that always decides to warm it. */
function cacheWarmingFixture(): Pick<Row, "bindPrompt" | "modelsYml" | "options"> {
	const extension: ExtensionFactory = pi => {
		pi.on("cache_warming_decision", () => ({ action: "warm" }));
	};
	return {
		bindPrompt: true,
		modelsYml: models =>
			models.replace(
				"        name: GPT-6.2 Sol\n",
				"        name: GPT-6.2 Sol\n        promptCache: {short: 11, long: 11}\n",
			),
		options: {
			extensions: [extension],
			settings: Settings.isolated({ ...defaultSettings, "providers.cacheWarming": "off" }),
		},
	};
}

/**
 * Stops the session's clock and holds the warmer's refresh timer from here on, so the refresh goes out when the row
 * fires it: an event loop that stalls cannot age the 11-second entry past the lifetime a refresh needs left.
 */
function holdCacheWarming(session: AgentSession): HeldWarmerTimer {
	const now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return holdWarmerTimer(session);
}

inventory(
	"cache warmer replays the tools recorded by strict fallback",
	() => {
		let recordsAfterMain: SessionEntry[];
		let replayRefusals = 0;
		return {
			...cacheWarmingFixture(),
			customPrefix: true,
			reply(request, turn) {
				if (turn === 1 || turn === 3) return undefined;
				const tool = request.tools?.find(tool => isRecord(tool) && tool.strict === true);
				if (!isRecord(tool)) return undefined;
				if (turn >= 4) replayRefusals++;
				return Response.json(
					{ error: { message: `Invalid schema for function '${tool.name}': strict mode unsupported` } },
					{ status: 400 },
				);
			},
			async drive({ session, settings }) {
				await session.prompt("Record the initial strict declarations.");
				const replay = Promise.withResolvers<void>();
				const unsubscribe = session.subscribe(event => {
					if (event.type === "cache_warming_end") replay.resolve();
				});
				using refreshTimer = holdCacheWarming(session);
				try {
					cfgProvidersCacheWarming.override(settings, "idle");
					await session.prompt("Reject a kept strict declaration.");
					recordsAfterMain = responsePrefixRecords(session);
					refreshTimer.fire();
					await withTimeout(replay.promise, 8_000, "Warmer did not finish its replay");
				} finally {
					unsubscribe();
				}
			},
			assert(requests, { session }) {
				const [first, rejected, retry, replay] = logical(requests);
				expect(first!.tools).toContainEqual(expect.objectContaining({ strict: true }));
				expectPrefix(first!, rejected!);
				const expected = withoutStrict(rejected!);
				expectPrefix(expected, retry ?? {});
				expectPrefix(retry!, expected);
				expectPrefix(retry!, replay ?? {});
				expectPrefix(replay!, retry!);
				expect(replayRefusals, "no warmer attempt was refused").toBe(0);
				expect(requests, "one main fallback and one replay, with no replay retry").toHaveLength(4);
				expect(recordsAfterMain).toHaveLength(2);
				expect(recordsAfterMain.at(-1)).toMatchObject({ data: { tools: expected.tools } });
				expect(responsePrefixRecords(session), "warmer did not add a prefix record").toEqual(recordsAfterMain);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

inventory(
	"cache warmer replays the kept prefix",
	() => {
		const replayed = Promise.withResolvers<void>();
		return {
			...cacheWarmingFixture(),
			count: 3,
			customPrefix: true,
			reply(_request, turn) {
				if (turn === 3) replayed.resolve();
				return undefined;
			},
			async drive({ session, settings }) {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("Before adding a tool and changing effort.");
				await session.refreshRpcHostTools([lookupTool()]);
				session.setThinkingLevel(ThinkingLevel.Low);
				cfgProvidersCacheWarming.override(settings, "idle");
				using refreshTimer = holdCacheWarming(session);
				await session.prompt("After adding the tool and changing effort.");
				refreshTimer.fire();
				try {
					await withTimeout(replayed.promise, 8_000, "Warmer did not send a replay");
				} catch (cause) {
					throw new Error(`Warmer status: ${JSON.stringify(session.cacheWarmingStatus)}`, { cause });
				}
			},
			assert(requests) {
				const [first, main, replay] = logical(requests);
				expectPrefix(main!, replay!);
				expectPrefix(first!, main!);
				expectAddedTool(first!, main!, "lookup_record");
				expect(first!.reasoning, "initial effort").toMatchObject({ effort: "high" });
				expect(tail(first!, main!).filter(item => item.type === "configuration_update")).toEqual([
					{ type: "configuration_update", reasoning: { effort: "low" } },
				]);
			},
		};
	},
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

for (const target of APPEND_ONLY_TARGETS) {
	it(`model-switch rebuild committed across fallback / ${target.name}`, async () => {
		using dir = TempDir.createSync("@pi-append-only-hop-render-");
		await writeModels(dir, target);
		const capture = captureRequests((_request, turn) =>
			turn === 1
				? Response.json(
						{ error: { code: "overloaded_error", message: "Service unavailable: overloaded" } },
						{ status: 503, headers: { "x-should-retry": "false" } },
					)
				: undefined,
		);
		const loadCapability = capabilities.loadCapability;
		const waiting = Promise.withResolvers<void>();
		const switched = Promise.withResolvers<void>();
		let armed = false;
		const discovery = vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
			if (id === "system-prompt" && armed) {
				armed = false;
				waiting.resolve();
				await switched.promise;
			}
			return await loadCapability(id, options);
		});
		try {
			await withSession(
				dir,
				target,
				{
					settings: Settings.isolated({
						...defaultSettings,
						"retry.enabled": true,
						"retry.modelFallback": true,
						"retry.maxRetries": 1,
						"retry.baseDelayMs": 1,
						"retry.fallbackChains": { default: [`openai/${GPT61}`] },
					}),
				},
				async ({ session }) => {
					await session.runToolRegistryMutation(async () => undefined);
					const unsubscribe = session.subscribe(event => {
						if (event.type === "model_changed" && session.model?.id === GPT61) switched.resolve();
					});
					// Discovery runs after the render has read GPT-6.2's Model line. Hold that render until the hop writes
					// GPT-6.1, then let it commit ahead of the hop's prompt sync in the tool-registry queue.
					armed = true;
					const rebuild = session.refreshBaseSystemPrompt();
					try {
						await withTimeout(waiting.promise, 10_000, "The rebuild did not reach system-prompt discovery");
						await session.prompt("Trigger the configured fallback while the rebuild waits.");
						await rebuild;
						expect(capture.errors).toEqual([]);
						expect(capture.requests.map(request => request.body.model)).toEqual([GPT62, GPT61]);
						const hopped = capture.requests[1]!.logical;
						const system = textOf([hopped.instructions, hopped.input?.filter(item => item.role === "developer")]);
						// This hop changes the append-only layout, so it shares no cached prefix and must name GPT-6.1.
						expect(/- Model: (\S+)/.exec(system)?.[1]).toBe(`openai/${GPT61}`);
					} finally {
						switched.resolve();
						await rebuild;
						unsubscribe();
					}
				},
				() => undefined,
			);
		} finally {
			switched.resolve();
			discovery.mockRestore();
			capture.restore();
		}
	}, 30_000);
}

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

inventory(
	"effort waits for compaction without configuration_update",
	() => ({
		count: 5,
		customPrefix: true,
		bindPrompt: true,
		modelsYml: models =>
			models.replace(
				"compat: {supportsDeveloperRole: true}",
				"compat: {supportsDeveloperRole: true, supportsConfigurationUpdate: false}",
			),
		options: {
			settings: Settings.isolated({
				...defaultSettings,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote"],
				"compaction.remoteStreamingV2Enabled": false,
			}),
		},
		async drive({ session }) {
			expect(session.model?.compat).toMatchObject({ supportsConfigurationUpdate: false });
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Before changing effort.");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("After changing effort.");
			await session.prompt("One more turn before compaction.");
			await session.compact();
			await session.prompt("After compaction.");
		},
		assert(requests) {
			const [first, changed, later, after] = logical(requests);
			expect(first!.reasoning, "initial effort").toMatchObject({ effort: "high" });
			expectPrefix({ reasoning: first!.reasoning }, { reasoning: changed!.reasoning });
			expectPrefix(first!, changed!);
			expectPrefix(changed!, later!);
			expect(requests.at(-2)?.compact, "compaction must precede the new effort").toBe(true);
			expect(after!.reasoning, "effort after compaction").toMatchObject({ effort: "low" });
			for (const request of requests) {
				expect(request.body.input?.some(item => item.type === "configuration_update") ?? false).toBe(false);
			}
		},
	}),
	APPEND_ONLY_TARGETS,
);

// missingContextNotices at the base: tool roster, tool command mount, instruction section (absent on this base),
// eval prelude, session agent, task agent, per-call model, skill, and settings.
const noticeKinds = [
	{ type: "tool-roster-notice", marker: "Now available: lookup_record", promptText: false },
	{ type: "tool-command-mount-notice", marker: "Tool command inventory changed.", promptText: false },
	{ type: "instruction-section-notice", marker: "Review the changed instructions.", promptText: true },
	{ type: "eval-prelude-notice", marker: "help://eval/computer", promptText: false },
	{ type: "session-agent-notice", marker: "m1", promptText: false },
	{ type: "task-agent-notice", marker: "Reviews test reports.", promptText: false },
	{ type: "per-call-model-notice", marker: "approved-reader", promptText: false },
	{ type: "skill-notice", marker: "Review the release checklist.", promptText: true },
	{ type: "settings-notice", marker: PRAGMATIC, promptText: true },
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
						await session.reloadSkills();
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
				if (kind.promptText) {
					expectPromptChange(first!, changed!, session, kind.marker);
					expect(customTypes(session), "old prompt-text notice was not replaced").not.toContain(kind.type);
				} else {
					expect(customTypes(session), "non-prompt-text notice is missing from session").toContain(kind.type);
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

// FX2 creates its restored prompt state at session construction. Reopen the same
// transcript within this process to exercise it without launching a new process.
for (const name of ["fx2-lapse-release", "fx2-released-notices", "fx2-one-message"] as const) {
	const lapse = name !== "fx2-one-message";
	inventory(name, () => ({
		count: lapse ? 3 : 2,
		options: { appendSystemPrompt: "# Rules\nRun the parser tests.\n\n# Review\nCheck output text." },
		async drive({ session }) {
			await session.prompt("Before changing sections.");
		},
		reopen: {
			options: { appendSystemPrompt: "# Rules\nRun the renderer tests.\n\n# Review\nCheck output images." },
			async drive({ session, setClock }) {
				await session.prompt("After changing two sections.");
				if (lapse) {
					setClock(70);
					await session.prompt("After the cache entry lapses.");
				}
			},
		},
		assert(requests, { session }) {
			const [first, told, later] = logical(requests);
			expectPromptChange(first!, told!, session, "Run the renderer tests.", "Check output images.");
			expect(textOf(told!.input), "old instruction section notices duplicated the change").not.toContain(
				'<system-notice id="instruction-section">',
			);
			if (later && name === "fx2-released-notices") {
				expect(textOf(later.input), "the earlier changed section was dropped").toContain("Run the renderer tests.");
			}
		},
	}));
}

function restartPrompt(prompt: string, options: Extract<RestartStep, { drive: unknown }>["options"] = {}): RestartStep {
	return {
		options,
		async drive({ session }) {
			await session.prompt(prompt);
		},
	};
}

const FIRST_APPEND = "# Rules\nRun the parser tests.\n\n# Review\nCheck output text.";
const NEXT_APPEND = "# Rules\nRun the renderer tests.\n\n# Review\nCheck output text.";

async function readOverlay(dir: TempDir): Promise<Settings> {
	return Settings.loadReadOnly({
		cwd: dir.path(),
		agentDir: dir.path(),
		configFiles: [dir.join("overlay.yml")],
		overrides: defaultSettings,
	});
}

/** A missing developer notice still has a first difference, even when the old prefix is intact. */
function expectRestartNotice(
	before: WireRequest,
	after: WireRequest,
	fixture: SessionFixture,
	...parts: string[]
): void {
	const appended = tail(before, after);
	const at = appended.findIndex(item => item.role === "developer" || parts.every(part => textOf(item).includes(part)));
	const index =
		before.input!.length +
		(at < 0
			? Math.max(
					0,
					appended.findLastIndex(item => item.role === "user"),
				)
			: at);
	const item = after.input?.[index];
	const expected = { ...after, input: [...(after.input ?? []).slice(0, index), { ...item, role: "developer" }] };
	expect(firstResponsesDifference(expected, after), "role of the appended prompt-change item").toBeUndefined();
	expectPromptChange(before, after, fixture.session, ...parts);
}

for (const kind of ["lapse", "appended-text", "setting", "held-due"] as const) {
	inventory(`restart-${kind}`, (_target, dir) => {
		const setting = kind === "setting" || kind === "held-due";
		const held = kind === "held-due";
		const contextFiles = [{ path: dir.join("AGENTS.md"), content: "Check the test report before editing." }];
		return {
			count: 2,
			bindPrompt: true,
			options: kind === "appended-text" ? { appendSystemPrompt: FIRST_APPEND } : {},
			async drive(fixture) {
				await fixture.session.prompt("Before restarting.");
				if (held) await changePersonality(fixture);
			},
			restarts: [
				{
					async before(_file, setClock) {
						setClock(kind === "lapse" ? 1500 : held ? 7 : 1);
						if (setting) await Bun.write(dir.join("overlay.yml"), "personality: pragmatic\n");
					},
					async options() {
						if (setting) return { settings: await readOverlay(dir) };
						if (kind === "lapse") return { contextFiles };
						return { appendSystemPrompt: NEXT_APPEND };
					},
					async drive({ session }) {
						await session.prompt("After restarting.");
					},
				},
			],
			assert(requests, fixture) {
				const [before, after] = logical(requests);
				expectRestartNotice(
					before!,
					after!,
					fixture,
					...(kind === "lapse"
						? ["AGENTS.md", contextFiles[0]!.content]
						: setting
							? [PRAGMATIC]
							: ["Rules", "Run the renderer tests."]),
				);
			},
		};
	});
}

for (const kind of ["tool-added", "tool-removed", "declaration-changed"] as const) {
	inventory(`restart-${kind}`, () => {
		const original = lookupTool();
		const added = { ...lookupTool(), name: "inspect_record", description: "Inspect a record's status." };
		const active =
			kind === "tool-added"
				? [original]
				: kind === "tool-removed"
					? [added]
					: [{ ...original, description: "Find a record by its new identifier." }, added];
		return {
			count: 3,
			customPrefix: true,
			async drive({ session }) {
				if (kind !== "tool-added") await session.refreshRpcHostTools([original]);
				await session.prompt("Before the tool change.");
				await session.refreshRpcHostTools(active);
				await session.prompt("After the tool change.");
			},
			restarts: [
				{
					options: {},
					async drive({ session }) {
						await session.refreshRpcHostTools(active);
						await session.prompt("After restarting with the changed tools.");
					},
				},
			],
			assert(requests) {
				const [first, before, after] = logical(requests);
				expectPrefix({ ...before!, tools: first!.tools }, after!);
				expectAddedTool(first!, before!, kind === "tool-added" ? original.name : added.name);
				const additions = (body: WireRequest) => body.input?.filter(item => item.type === "additional_tools");
				expect(additions(after!), "additional tool declarations at restart").toEqual(additions(before!));
			},
		};
	});
}

async function keepLegacyMessages(sessionFile: string): Promise<void> {
	const [header, ...entries] = parseSessionContent(await Bun.file(sessionFile).text()).entries;
	if (header?.type !== "session") throw new Error("Expected the session writer's header");
	// Keep the real turn from the session writer. Re-link only messages, dropping all prompt, tool and effort metadata.
	let parentId: string | null = null;
	const messages = entries
		.filter(entry => entry.type === "message")
		.map(entry => {
			const linked = { ...entry, parentId };
			parentId = entry.id;
			return linked;
		});
	await Bun.write(sessionFile, [header, ...messages].map(entry => JSON.stringify(entry)).join("\n") + "\n");
}

inventory("restart-no-record", (_target, dir) => {
	const startup = async (appendSystemPrompt: string): Promise<CreateAgentSessionOptions> => {
		const settings = await readOverlay(dir);
		const thinkingLevel = cfgDefaultThinkingLevel.get(settings) as ThinkingLevel;
		return { settings, thinkingLevel, appendSystemPrompt, toolNames: ["read", "edit"] };
	};
	return {
		count: 4,
		customPrefix: true,
		options: {
			appendSystemPrompt: "# Rules\nUse the old layout.",
			thinkingLevel: ThinkingLevel.Medium,
			toolNames: ["read"],
		},
		async drive({ session }) {
			await session.prompt("Legacy turn.");
		},
		restarts: [
			{
				...restartPrompt("First start on the new release.", () => startup(FIRST_APPEND)),
				async before(sessionFile) {
					await keepLegacyMessages(sessionFile);
					await Bun.write(dir.join("overlay.yml"), "defaultThinkingLevel: high\n");
				},
			},
			restartPrompt("Second start with no changes.", () => startup(FIRST_APPEND)),
			{
				...restartPrompt("Third start with changes.", () => startup(NEXT_APPEND)),
				async before() {
					await Bun.write(dir.join("overlay.yml"), "defaultThinkingLevel: low\n");
				},
			},
		],
		assert(requests, fixture) {
			const [legacy, first, second, third] = logical(requests);
			expect(
				textOf(first!.input?.filter(item => item.role === "developer")),
				"first start builds the current system prompt",
			).toContain("Run the parser tests.");
			expect(first!.reasoning, "first start uses the current effort").toMatchObject({ effort: "high" });
			// With `bash` off, the base presents its special tool `report_issue` top-level (src/tools/special-tools.ts:5-11,
			// registered while Auto QA is on, the default: src/tools/resolve.ts:248, src/tools/registry.ts:1022-1034,
			// src/sdk.ts:5606-5618).
			expect(
				first!.tools?.map(tool => isRecord(tool) && tool.name),
				"first start declares the current tools",
			).toEqual(["read", "edit", "report_issue"]);
			expect(
				legacy!.tools?.map(tool => isRecord(tool) && tool.name),
				"legacy tool declaration",
			).toEqual(["read", "report_issue"]);
			expectPrefix(first!, second!);
			expectPrefix(second!, third!);
			expectRestartNotice(second!, third!, fixture, "Rules", "Run the renderer tests.");
			expect(
				tail(second!, third!).filter(item => item.type === "configuration_update"),
				"effort update at third start",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
		},
	};
});

for (const off of [false, true]) {
	inventory(off ? "thinking-off restart" : "effort-restart", () => ({
		count: 3,
		customPrefix: true,
		options: { thinkingLevel: ThinkingLevel.High },
		async drive({ session }) {
			await session.prompt("Before adjusting effort.");
			session.setThinkingLevel(off ? ThinkingLevel.Off : ThinkingLevel.Low);
			await session.prompt("After adjusting effort.");
		},
		restarts: [restartPrompt("After restarting.")],
		assert(requests) {
			const [first, before, after] = logical(requests);
			expect(first!.reasoning, "initial reasoning").toMatchObject({ effort: "high" });
			expect(
				tail(first!, before!).filter(item => item.type === "configuration_update"),
				"pre-restart effort update",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			expectPrefix({ ...before!, reasoning: first!.reasoning }, after!);
			expect(
				after!.input?.filter(item => item.type === "configuration_update"),
				"effort update must not repeat",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			if (off)
				expect(JSON.stringify(after), "Off sent a none effort or Juice item").not.toMatch(/"effort":"none"|Juice:/);
		},
	}));
}

const MASK_VALUE = "zq9-synthetic-restart-key-4821";
const MASK_MARKER = "[REDACTED:env:INVENTORY_SERVICE_API_KEY]";
const SAFE_REPLY = "The fixture answer is complete.";
type MaskCase = "tool-result" | "text" | "arguments" | "reasoning-summary" | "prompt";

async function maskedAssistantReply(
	kind: "text" | "reasoning-summary",
	turn: number,
	messages: boolean,
): Promise<Response> {
	const secretText = `The fixture key is ${MASK_VALUE}.`;
	const text = kind === "text" ? secretText : SAFE_REPLY;
	const response = messages
		? messagesAnswer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" })
		: responsesTextAnswer(turn, text);
	let stream = await response.text();
	if (messages) stream = stream.replace(`seen ${turn}`, text);
	if (kind === "reasoning-summary") {
		if (messages) {
			const thinking = [
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: secretText } },
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "signature_delta", signature: "fixture-signature" },
				},
				{ type: "content_block_stop", index: 0 },
			]
				.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
				.join("");
			stream = stream
				.replaceAll('"index":0', '"index":1')
				.replace("event: content_block_start", `${thinking}event: content_block_start`);
		} else {
			const item = { type: "reasoning", id: `rs_${turn}`, encrypted_content: "fixture-encrypted-reasoning" };
			const thinking = [
				{ type: "response.output_item.added", output_index: 0, item: { ...item, summary: [] } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...item, summary: [{ type: "summary_text", text: secretText }] },
				},
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			stream = thinking + stream.replaceAll('"output_index":0', '"output_index":1');
		}
	}
	return new Response(stream, { headers: response.headers });
}

for (const kind of ["tool-result", "text", "arguments", "reasoning-summary", "prompt"] satisfies MaskCase[]) {
	inventory(`restart-masked-secret ${kind}`, (_target, dir) => {
		const tool = kind === "tool-result" || kind === "arguments";
		const appendSystemPrompt =
			kind === "prompt" ? `# Fixture credentials\nThe fixture key is ${MASK_VALUE}.` : undefined;
		const beforeCount = kind === "prompt" ? 1 : 2;
		let stored: SessionEntry[];
		const child = { appendSystemPrompt, secret: MASK_VALUE };
		return {
			count: beforeCount + 2,
			customPrefix: true,
			secret: MASK_VALUE,
			bindPrompt: kind === "prompt",
			options: {
				appendSystemPrompt,
				settings: Settings.isolated({ ...defaultSettings, "secrets.maskSessionStore": true }),
			},
			reply(_request, turn, messages) {
				if (turn !== 1) return undefined;
				if (tool) {
					return call(turn, messages, "read", {
						path: "fixture.txt",
						i: kind === "arguments" ? MASK_VALUE : "Read the fixture",
					});
				}
				if (kind === "text" || kind === "reasoning-summary") return maskedAssistantReply(kind, turn, messages);
				return undefined;
			},
			async drive({ session }) {
				if (tool)
					await Bun.write(dir.join("fixture.txt"), kind === "tool-result" ? MASK_VALUE : "Safe fixture contents.");
				await session.prompt("First turn.");
				if (!tool && kind !== "prompt") await session.prompt("Replay the first reply while still running.");
			},
			restarts: [
				{
					async before(file) {
						const jsonl = await Bun.file(file).text();
						stored = parseSessionContent(jsonl).entries.filter(entry => entry.type !== "session");
						if (kind !== "prompt") {
							expect(jsonl.includes(MASK_MARKER), "session record contains the marker").toBe(true);
							expect(jsonl.includes(MASK_VALUE), "session record contains the live value").toBe(false);
						}
					},
					child: { ...child, prompt: "After the first restart." },
				},
				{ child: { ...child, prompt: "After the second restart." } },
			],
			assert(requests) {
				const [first, next] = logical(requests).slice(-2);
				const [live] = logical(requests).slice(beforeCount - 1, beforeCount);
				expect(JSON.stringify(live).includes(MASK_VALUE), "live request contained the fixture key").toBe(true);
				if (kind === "prompt") {
					const record = stored.find(entry => entry.type === "custom" && entry.customType === "system-prompt");
					if (record?.type !== "custom" || !isRecord(record.data) || !Array.isArray(record.data.blocks)) {
						throw new Error("Expected a stored system-prompt record");
					}
					const blocks = (record.data.blocks as string[]).filter(block => block.trim().length > 0);
					expect(blocks.join("\n"), "masked section in the stored prompt").toContain(MASK_MARKER);
					const expected = blocks.map(content => ({ role: "developer", content }));
					expectPrefix({ ...live!, input: expected }, first!);
				} else {
					const messages = stored.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
					const assistant = messages.find(message => message.role === "assistant");
					if (!assistant || assistant.role !== "assistant") throw new Error("Expected a stored assistant reply");
					if (kind !== "tool-result")
						expect(assistant.providerPayload, "native payload of the masked reply").toBeUndefined();
					const input = first!.input ?? [];
					if (kind === "tool-result") {
						const result = messages.find(message => message.role === "toolResult");
						const output = input.find(item => item.type === "function_call_output");
						const text = result?.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
						expect(text).toContain(MASK_MARKER);
						expect(isRecord(output) && output.output, "tool output from the stored result").toBe(text);
					} else if (kind === "arguments") {
						const block = assistant.content.find(block => block.type === "toolCall");
						const wire = input.find(item => item.type === "function_call");
						if (!block) throw new Error("Expected a tool call in the stored reply");
						const args = JSON.stringify(block.arguments);
						expect(args).toContain(MASK_MARKER);
						expect(isRecord(wire) && wire.arguments, "arguments from the stored function call").toBe(args);
						expect(wire, "the restored call must not reuse the native item id").not.toHaveProperty("id");
					} else {
						const block = assistant.content.find(block => block.type === "text");
						const wire = input.find(item => item.type === "message" && item.role === "assistant");
						expect(wire?.content, "assistant text from the stored reply").toEqual([
							{ type: "output_text", text: block?.text, annotations: [] },
						]);
						if (kind === "text") {
							expect(block?.text).toContain(MASK_MARKER);
							expect(block?.textSignature).toBeUndefined();
							expect(wire, "the restored reply must not reuse its text signature").not.toHaveProperty("id");
						} else {
							const thinking = assistant.content.find(block => block.type === "thinking");
							expect(thinking?.thinking).toContain(MASK_MARKER);
							expect(thinking?.thinkingSignature).toBeUndefined();
							// Responses does not send an unsigned reasoning summary. The stored text block still replays.
							expect(input.some(item => item.type === "reasoning")).toBe(false);
						}
					}
				}
				expect(JSON.stringify(first).includes(MASK_VALUE), "replay leaked the live value").toBe(false);
				expect(wireNotices(live!, first!), "no developer notice for a store-masked section").toEqual([]);
				expectPrefix(first!, next!);
			},
		};
	});
}

/** What an accepted append-only request leaves in the session: its kept fields and its leading developer items. */
function appendOnlyRecords(session: AgentSession): SessionEntry[] {
	return session.sessionManager
		.getBranch()
		.filter(
			entry =>
				entry.type === "custom" &&
				(entry.customType === "openai-responses-prefix" ||
					(entry.customType === "system-prompt" && !(isRecord(entry.data) && entry.data.journalOnly === true))),
		);
}

function toolNames(request: WireRequest): unknown[] {
	return (request.tools ?? []).map(tool => (isRecord(tool) ? tool.name : undefined));
}

/** The system prompt blocks a full request sends ahead of its transcript. */
function leadingDeveloperTexts(request: WireRequest): unknown[] {
	const input = request.input ?? [];
	const end = input.findIndex(
		item => item.type !== undefined || item.role !== "developer" || typeof item.content !== "string",
	);
	return input.slice(0, end < 0 ? input.length : end).map(item => item.content);
}

/** R2: after an exceptional request, no earlier input item changes. Each request's input begins with the one before. */
function expectInputSequence(requests: WireRequest[]): void {
	for (const [index, request] of requests.entries()) {
		if (index === 0) continue;
		expect(
			firstResponsesDifference({ input: requests[index - 1]!.input }, { input: request.input }),
			`request ${index + 1} changed an input item of request ${index}`,
		).toBeUndefined();
	}
}

const EFFORT_LOW = { type: "configuration_update", reasoning: { effort: "low" } };
const MCP_CREDENTIAL = "fixture-mcp-credential-5108";
const MCP_SERVER = { type: "mcp", server_label: "records", server_url: "https://mcp.example.test/mcp" };

/** A `before_provider_request` hook adds a credential-bearing MCP declaration to the requests `exceptional` marks. */
function credentialRow(tool: Record<string, unknown>, exceptionalFirst: boolean, effortChange = false): Row {
	let exceptional = exceptionalFirst;
	let recordsBefore: SessionEntry[] = [];
	let recordsAfterException: SessionEntry[] = [];
	const extension: ExtensionFactory = pi => {
		pi.on("before_provider_request", event => {
			if (!exceptional) return undefined;
			const payload = event.payload as WireRequest;
			return { ...payload, tools: [...(payload.tools ?? []), tool] };
		});
	};
	return {
		count: 3,
		customPrefix: true,
		options: { extensions: [extension] },
		async drive({ session }) {
			if (effortChange) session.setThinkingLevel(ThinkingLevel.High);
			if (!exceptionalFirst) {
				await session.prompt("Ordinary request before the credential.");
				recordsBefore = responsePrefixRecords(session);
				exceptional = true;
				if (effortChange) session.setThinkingLevel(ThinkingLevel.Low);
			}
			await session.prompt("Request whose tools carry an MCP credential.");
			exceptional = false;
			recordsAfterException = responsePrefixRecords(session);
			if (exceptionalFirst) recordsBefore = recordsAfterException;
			await session.prompt("Ordinary request after the credential.");
			if (exceptionalFirst) await session.prompt("Another ordinary request.");
		},
		assert(requests, { session }) {
			const sent = logical(requests);
			const credential = sent[exceptionalFirst ? 0 : 1]!;
			expectInputSequence(sent);
			expect(credential.tools, "the credential request sends the hook's tools, not the kept ones").toContainEqual(
				tool,
			);
			expect(JSON.stringify(session.sessionManager.getBranch()), "the session stored the credential").not.toContain(
				MCP_CREDENTIAL,
			);
			if (exceptionalFirst) {
				const [, established, kept] = sent;
				expect(recordsBefore, "the credential request recorded a prefix").toEqual([]);
				expect(established!.tools, "the first ordinary request establishes its own tools").not.toContainEqual(tool);
				const records = responsePrefixRecords(session);
				expect(records, "only the ordinary request records").toHaveLength(1);
				expect(records[0]).toMatchObject({ data: { tools: established!.tools } });
				expectPrefix(established!, kept!);
			} else {
				const [first, , after] = sent;
				expect(recordsBefore, "the first request keeps a prefix").toHaveLength(1);
				expect(recordsAfterException, "the credential request changed the records").toEqual(recordsBefore);
				expectPrefix(first!, after!);
				if (effortChange) {
					expect(credential.reasoning, "the credential request sends its effort in reasoning").toMatchObject({
						effort: "low",
					});
					expect(tail(credential, after!), "the next request places the effort update").toContainEqual(EFFORT_LOW);
				}
			}
		},
	};
}

inventory(
	"credential tools: ordinary, exceptional, ordinary",
	() => credentialRow({ ...MCP_SERVER, authorization: MCP_CREDENTIAL }, false),
	APPEND_ONLY_TARGETS,
);
inventory(
	"credential tools: exceptional first",
	() => credentialRow({ ...MCP_SERVER, headers: { Authorization: `Bearer ${MCP_CREDENTIAL}` } }, true),
	APPEND_ONLY_TARGETS,
);
inventory(
	"credential tools: effort changes on the exceptional request",
	() => credentialRow({ ...MCP_SERVER, authorization: MCP_CREDENTIAL }, false, true),
	APPEND_ONLY_TARGETS,
);

/** A forced named tool on a host that takes only string `tool_choice` values. */
function namedChoiceRow(exceptionalFirst: boolean, effortChange = false): Row {
	const forcedTurn = exceptionalFirst ? 1 : effortChange ? 3 : 2;
	let recordsBefore: SessionEntry[] = [];
	return {
		count: forcedTurn + 2,
		customPrefix: true,
		modelsYml: models =>
			models.replace(
				"compat: {supportsDeveloperRole: true}",
				"compat: {supportsDeveloperRole: true, supportsNamedToolChoice: false}",
			),
		reply(_request, turn) {
			if (turn !== forcedTurn) return undefined;
			return responsesToolCallAnswer(turn, "read", { i: "Read the fixture", path: "note.txt" });
		},
		async drive({ session, dir }) {
			if (effortChange) session.setThinkingLevel(ThinkingLevel.High);
			expect(session.model?.compat).toMatchObject({ supportsNamedToolChoice: false });
			await Bun.write(dir.join("note.txt"), "The fixture note.\n");
			if (!exceptionalFirst) {
				await session.prompt("Ordinary request before the forced tool.");
				if (effortChange) {
					session.setThinkingLevel(ThinkingLevel.Low);
					await session.prompt("Ordinary request after an effort change.");
					session.setThinkingLevel(ThinkingLevel.High);
				}
				recordsBefore = responsePrefixRecords(session);
			}
			session.setForcedToolChoice("read");
			await session.prompt("Read the fixture with the forced tool.");
			await session.prompt("Ordinary request after the forced tool.");
		},
		assert(requests, { session }) {
			const sent = logical(requests);
			const forced = sent[forcedTurn - 1]!;
			expectInputSequence(sent);
			expect(forced.tool_choice, "a string-only host forces the tool as required").toBe("required");
			expect(toolNames(forced), "the forced request declares only the named tool").toEqual(["read"]);
			if (exceptionalFirst) {
				const [, established, kept] = sent;
				expect(toolNames(established!), "the first ordinary request establishes the whole catalogue").toContain(
					"bash",
				);
				const records = responsePrefixRecords(session);
				expect(records, "only the ordinary request records").toHaveLength(1);
				expect(records[0]).toMatchObject({ data: { tools: established!.tools } });
				expectPrefix(established!, kept!);
			} else {
				const [before, result, after] = sent.slice(forcedTurn - 2).filter(request => request !== forced);
				const records = responsePrefixRecords(session);
				expect(records.slice(0, recordsBefore.length), "the forced request changed the records").toEqual(
					recordsBefore,
				);
				// Only the ordinary request after the forced one records, and only for an effort change.
				expect(records, "the forced request recorded a prefix").toHaveLength(
					recordsBefore.length + Number(effortChange),
				);
				expectPrefix(before!, result!);
				expectPrefix(result!, after!);
				if (effortChange) {
					expect(forced.reasoning, "the forced request sends its effort in reasoning").toMatchObject({
						effort: "high",
					});
				}
			}
		},
	};
}

inventory(
	"named tool choice on a string-only host: ordinary, exceptional, ordinary",
	() => namedChoiceRow(false),
	APPEND_ONLY_TARGETS,
);
inventory(
	"named tool choice on a string-only host: exceptional first",
	() => namedChoiceRow(true),
	APPEND_ONLY_TARGETS,
);
inventory(
	"named tool choice on a string-only host: effort changes around the exceptional request",
	() => namedChoiceRow(false, true),
	APPEND_ONLY_TARGETS,
);

inventory(
	"a 200 whose first event rejects the request records nothing",
	() => {
		let recordsAfterRejection: SessionEntry[] = [];
		return {
			count: 3,
			customPrefix: true,
			reply(_request, turn) {
				if (turn !== 1) return undefined;
				const rejection = {
					type: "error",
					code: "invalid_request_error",
					message: "Invalid value for 'text.format'.",
					param: "text.format",
					sequence_number: 0,
				};
				return new Response(`data: ${JSON.stringify(rejection)}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			},
			async drive({ session }) {
				await session.prompt("Request rejected in its stream.");
				recordsAfterRejection = appendOnlyRecords(session);
				await session.prompt("First accepted request.");
				await session.prompt("Second accepted request.");
			},
			assert(requests, { session }) {
				const [, accepted, later] = logical(requests);
				expect(recordsAfterRejection, "the rejected request left a record").toEqual([]);
				const records = responsePrefixRecords(session);
				expect(records, "the accepted request records once").toHaveLength(1);
				expect(records[0]).toMatchObject({ data: { tools: accepted!.tools, reasoning: accepted!.reasoning } });
				expectPrefix(accepted!, later!);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A switch away from GPT-6.2 sends a request to a model the rows treat as a control. This row checks only the
// GPT-6.2 requests around it, so it takes no control snapshot.
for (const target of APPEND_ONLY_TARGETS) {
	it(`a prune after a model switch keeps the kept prefix / ${target.name}`, async () => {
		using dir = TempDir.createSync("@pi-append-only-");
		await writeModels(dir, target);
		const capture = captureRequests((_request, turn) =>
			turn === 1 || turn === 3 ? call(turn, false, "read", { i: "Read the fixture", path: "note.txt" }) : undefined,
		);
		const restoreHost = pinSnapshotHost();
		try {
			await withSession(
				dir,
				target,
				{ settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }) },
				async ({ session, registry }) => {
					await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
					await session.prompt("Read the fixture.");
					await session.prompt("Read the fixture again.");
					await session.setModel(findModel(registry, GPT61));
					await session.prompt("Continue on a model that keeps no prefix.");
					await session.setModel(findModel(registry, target.model));
					await session.prompt("Return to GPT-6.2.");
					expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
					expect(
						capture.requests.map(request => request.body.model),
						"model stints",
					).toEqual([GPT62, GPT62, GPT62, GPT62, GPT61, GPT62]);
					expect(
						session.sessionManager
							.getBranch()
							.filter(
								entry =>
									entry.type === "message" &&
									entry.message.role === "toolResult" &&
									entry.message.prunedAt !== undefined,
							),
						"a tool result was blanked while GPT-6.2 kept its prefix",
					).toEqual([]);
					expectSequence(logical(capture.requests));
				},
				() => undefined,
			);
		} finally {
			capture.restore();
			restoreHost();
		}
	}, 60_000);
}

/** A GPT-6.2 system prompt record: its id, its blocks' text, and only a weak reference to its blocks. */
interface WeakPromptRecord {
	id: string;
	texts: string[];
	blocks: WeakRef<string[]>;
}

/**
 * Each GPT-6.2 system prompt record on the branch but those `skip` names, keeping no strong reference to its blocks. A
 * skipped record's data are not read, so a cold one is not read back from the store.
 */
function weakPromptRecords(session: AgentSession, skip: ReadonlySet<string> = new Set()): WeakPromptRecord[] {
	const records: WeakPromptRecord[] = [];
	for (const entry of session.sessionManager.getBranch()) {
		if (skip.has(entry.id)) continue;
		if (entry.type !== "custom" || entry.customType !== "system-prompt" || !isRecord(entry.data)) continue;
		const { modelKey, blocks } = entry.data;
		if (typeof modelKey === "string" && isStringList(blocks)) {
			records.push({ id: entry.id, texts: [...blocks], blocks: new WeakRef(blocks) });
		}
	}
	return records;
}

// The production transition: two GPT-6.2 requests warm the session's append-only prompt scan, a
// switch to a model that keeps no prefix serves a turn, and a real manual compaction makes the stored prompt records
// cold. From the compaction to the collection check nothing reads the scan: no turn, no return to GPT-6.2, no prune.
// Each setting decides which prune passes a turn runs.
const PRUNE_SETTINGS = [
	{ name: "auto-compaction and stale-read prunes off", settings: {} },
	{ name: "compaction.supersedeReads", settings: { "compaction.supersedeReads": true } },
	{ name: "compaction.enabled", settings: { "compaction.enabled": true } },
] as const;

for (const target of APPEND_ONLY_TARGETS) {
	for (const { name, settings } of PRUNE_SETTINGS) {
		it(`a compaction after leaving GPT-6.2 releases its stored prompt blocks before any later turn (${name}) / ${target.name}`, async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			await writeModels(dir, target);
			const capture = captureRequests();
			const restoreHost = pinSnapshotHost();
			try {
				await withSession(
					dir,
					target,
					{
						settings: Settings.isolated({
							...defaultSettings,
							// The real manual compaction, by the remote method the gateway answers, puts the earlier turns
							// before its cut.
							"compaction.keepRecentTokens": 1,
							"compaction.methodOrder": ["remote"],
							"compaction.remoteStreamingV2Enabled": false,
							...settings,
						}),
					},
					async fixture => {
						const { session, registry } = fixture;
						const manager = session.sessionManager;
						// A model switch and a personality change each rebuild the prompt in the background; a no-op
						// mutation queued behind that rebuild settles it before the next prompt.
						const settle = () => session.runToolRegistryMutation(async () => undefined);
						await session.prompt("First on GPT-6.2.");
						await session.prompt("Second on GPT-6.2.");
						await manager.flush();
						const records = weakPromptRecords(session);
						expect(records, "GPT-6.2 recorded no system prompt").not.toEqual([]);
						// The second request led with the recorded blocks: the scan found the record.
						const warmed = logical(capture.requests).at(-1)!;
						for (const record of records) {
							expect(leadingDeveloperTexts(warmed), "the second request's leading items").toEqual(record.texts);
						}
						await session.setModel(findModel(registry, GPT61));
						await settle();
						await session.prompt("Third on a model that keeps no prefix.");
						await session.compact();
						await manager.flush();
						for (const record of records) {
							expect(
								isColdEntry(manager.getEntry(record.id)!),
								"the compaction left a prompt record whole",
							).toBe(true);
						}
						for (const record of records) {
							expect(
								await collected(record.blocks, COLLECT_DEADLINE_MS),
								"a cold record's prompt blocks stayed in memory",
							).toBe(true);
						}
						// Back on GPT-6.2 with a changed build: the request leads with it, not the earlier epoch's record.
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
							expect(textOf(record.texts), "the earlier epoch's record").not.toContain(PRAGMATIC);
						}
						const recorded = weakPromptRecords(session, new Set(records.map(record => record.id)));
						expect([back], "the new epoch's record of what the request sent").toEqual(
							recorded.map(record => record.texts),
						);
					},
					() => undefined,
				);
			} finally {
				capture.restore();
				restoreHost();
			}
		}, 90_000);
	}
}

// A branch into a new session (`createBranchedSession`) and a new session (`newSession`, which empties the entry set)
// each replace the manager's entry set: the GPT-6.2 prompt records are in no entry set the manager holds, so no cold
// conversion reaches them, and only a scan could keep their blocks. From the replacement to the collection check nothing
// reads either append-only scan: no turn, no return to GPT-6.2, no prune, no compaction.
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
		it(`${name} releases the stored prompt blocks it leaves behind before any later turn / ${target.name}`, async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			await writeModels(dir, target);
			const capture = captureRequests();
			const restoreHost = pinSnapshotHost();
			try {
				await withSession(
					dir,
					target,
					{},
					async fixture => {
						const { session, registry } = fixture;
						const manager = session.sessionManager;
						// A model switch and a personality change each rebuild the prompt in the background; a no-op
						// mutation queued behind that rebuild settles it before the next prompt.
						const settle = () => session.runToolRegistryMutation(async () => undefined);
						// Each GPT-6.2 request reads both append-only scans: the system prompt's and the Responses prefix's.
						await session.prompt("First on GPT-6.2.");
						await session.prompt("Second on GPT-6.2.");
						await manager.flush();
						const records = weakPromptRecords(session);
						expect(records, "GPT-6.2 recorded no system prompt").not.toEqual([]);
						// The second request led with the recorded blocks: the scan found the record.
						const warmed = logical(capture.requests).at(-1)!;
						for (const record of records) {
							expect(leadingDeveloperTexts(warmed), "the second request's leading items").toEqual(record.texts);
						}
						await session.setModel(findModel(registry, GPT61));
						await settle();
						await session.prompt("Third on a model that keeps no prefix.");
						// The switch's committed rebuild scanned the branch for stored prompts; a prompt cache read, as a
						// status line makes between turns, folds it into the prompt cache scan. Neither scan may keep the
						// branch the session leaves.
						session.promptCacheExpiresAt();
						await leave(session);
						const entryIds = manager.getEntries().map(entry => entry.id);
						for (const record of records) {
							expect(entryIds, "the new session holds a prompt record it left behind").not.toContain(record.id);
						}
						for (const record of records) {
							expect(
								await collected(record.blocks, COLLECT_DEADLINE_MS),
								"a prompt record the session left behind kept its blocks in memory",
							).toBe(true);
						}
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
							expect(textOf(record.texts), "a record the session left behind").not.toContain(PRAGMATIC);
						}
						expect([back], "the new session's record of what the request sent").toEqual(
							weakPromptRecords(session).map(record => record.texts),
						);
					},
					() => undefined,
				);
			} finally {
				capture.restore();
				restoreHost();
			}
		}, 90_000);
	}
}

inventory(
	"payload hook edits the leading developer item",
	() => {
		let edits = 0;
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as WireRequest;
				const [lead, ...rest] = payload.input ?? [];
				if (lead?.role !== "developer" || typeof lead.content !== "string") return undefined;
				edits++;
				return { ...payload, input: [{ ...lead, content: `${lead.content}\n\nHook edit ${edits}.` }, ...rest] };
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.prompt("Second turn.");
				await session.prompt("Third turn.");
			},
			assert(requests, { session }) {
				const [first, ...later] = logical(requests);
				expect(textOf(first!.input?.[0]), "the hook edited the first request").toContain("Hook edit 1.");
				for (const [index, request] of later.entries()) {
					expect(request.input?.[0], `request ${index + 2} replaced the kept developer item`).toEqual(
						first!.input?.[0],
					);
				}
				const prompts = session.sessionManager
					.getBranch()
					.flatMap(entry =>
						entry.type === "custom" &&
						entry.customType === "system-prompt" &&
						!(isRecord(entry.data) && entry.data.journalOnly === true)
							? [entry.data]
							: [],
					);
				expect(prompts, "the recorded system prompt is the one the first request sent").toMatchObject([
					{ blocks: leadingDeveloperTexts(first!) },
				]);
				expectSequence([first!, ...later]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

inventory(
	"payload hook removes the leading developer items",
	() => {
		let remove = true;
		let recordsAfterRemoval: SessionEntry[] = [];
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				if (!remove) return undefined;
				const payload = event.payload as WireRequest;
				const input = payload.input ?? [];
				return { ...payload, input: input.slice(leadingDeveloperTexts(payload).length) };
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("Request whose hook removes the system prompt.");
				recordsAfterRemoval = appendOnlyRecords(session);
				remove = false;
				await session.prompt("First request with the system prompt.");
				await session.prompt("Second request with the system prompt.");
			},
			assert(requests, { session }) {
				const [removed, established, later] = logical(requests);
				expect(leadingDeveloperTexts(removed!), "the hook removed the system prompt").toEqual([]);
				expect(recordsAfterRemoval, "the request without its system prompt left a record").toEqual([]);
				const records = responsePrefixRecords(session);
				expect(records, "the next request establishes the prefix").toHaveLength(1);
				expect(records[0]).toMatchObject({ data: { tools: established!.tools } });
				expectPrefix(established!, later!);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// Delta requests carry no leading items, so the rows on how a full request's leading items go out run on the gateway.
const FULL_REQUEST_TARGETS = APPEND_ONLY_TARGETS.filter(target => !target.direct);

/** A `before_provider_request` hook that adds a credential-bearing MCP declaration while `exceptional()` holds. */
function credentialHook(exceptional: () => boolean): ExtensionFactory {
	return pi => {
		pi.on("before_provider_request", event => {
			if (!exceptional()) return undefined;
			const payload = event.payload as WireRequest;
			return { ...payload, tools: [...(payload.tools ?? []), { ...MCP_SERVER, authorization: MCP_CREDENTIAL }] };
		});
	};
}

inventory(
	"credential tools: a prompt change after an exceptional first request",
	() => {
		let exceptional = true;
		return {
			count: 2,
			customPrefix: true,
			options: { extensions: [credentialHook(() => exceptional)] },
			async drive(fixture) {
				await fixture.session.prompt("Request whose tools carry an MCP credential.");
				exceptional = false;
				await changePersonality(fixture);
				await fixture.session.prompt("After the prompt change.");
			},
			assert(requests, { session }) {
				const [credential, changed] = logical(requests);
				expectInputSequence([credential!, changed!]);
				expectPromptChange(credential!, changed!, session, PRAGMATIC);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

inventory(
	"named tool choice on a string-only host: a prompt change after an exceptional first request",
	() => ({
		count: 3,
		customPrefix: true,
		modelsYml: models =>
			models.replace(
				"compat: {supportsDeveloperRole: true}",
				"compat: {supportsDeveloperRole: true, supportsNamedToolChoice: false}",
			),
		reply(_request, turn) {
			if (turn === 1) return responsesToolCallAnswer(turn, "read", { i: "Read the fixture", path: "note.txt" });
			// The request after the tool result is rejected, so no ordinary request is accepted before the change.
			if (turn === 2) {
				return Response.json(
					{ error: { type: "invalid_request_error", message: "Invalid value." } },
					{ status: 400 },
				);
			}
		},
		async drive(fixture) {
			const { session, dir } = fixture;
			await Bun.write(dir.join("note.txt"), "The fixture note.\n");
			session.setForcedToolChoice("read");
			await session.prompt("Read the fixture with the forced tool.");
			await changePersonality(fixture);
			await session.prompt("After the prompt change.");
		},
		assert(requests, { session }) {
			const sent = logical(requests);
			expect(sent[0]!.tool_choice, "the first request is the exceptional one").toBe("required");
			expectInputSequence(sent);
			expectPromptChange(sent[1]!, sent[2]!, session, PRAGMATIC);
		},
	}),
	APPEND_ONLY_TARGETS,
);

inventory(
	"every request exceptional: the idle flush blanks no tool result",
	() => {
		return {
			count: 6,
			customPrefix: true,
			options: {
				extensions: [credentialHook(() => true)],
				settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }),
			},
			reply(_request, turn, messages) {
				if (turn === 1 || turn === 3)
					return call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" });
				return undefined;
			},
			async drive(fixture) {
				const { session, dir } = fixture;
				await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
				await session.prompt("Read the fixture.");
				// Keep the stale result outside the 8,000-token warm prune window.
				await session.prompt(
					`Read the fixture again.\n${"Retain this separation from the first tool result. ".repeat(1100)}`,
				);
				stepClockAfterNextReply(fixture, 91);
				await session.prompt("Check the retained results before maintenance.");
				await session.prompt("Resume after the idle flush interval.");
			},
			assert(requests, { session }) {
				expect(responsePrefixRecords(session), "a credential request kept a prefix").toEqual([]);
				expect(
					session.sessionManager
						.getBranch()
						.filter(
							entry =>
								entry.type === "message" &&
								entry.message.role === "toolResult" &&
								entry.message.prunedAt !== undefined,
						),
					"a tool result was blanked while the session kept its leading items",
				).toEqual([]);
				expectInputSequence(logical(requests));
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

/** A hook that leaves the first request alone and rewrites every later one with `rewrite`. */
function laterRequestsHook(rewrite: (input: ResponsesInputItem[]) => ResponsesInputItem[]): ExtensionFactory {
	let requests = 0;
	return pi => {
		pi.on("before_provider_request", event => {
			if (++requests === 1) return undefined;
			const payload = event.payload as WireRequest;
			return { ...payload, input: rewrite(payload.input ?? []) };
		});
	};
}

inventory(
	"payload hook sends the kept developer items in the explicit message form",
	() => ({
		count: 3,
		customPrefix: true,
		options: {
			extensions: [
				laterRequestsHook(input =>
					input.map(item =>
						item.type === undefined && item.role === "developer" && typeof item.content === "string"
							? { type: "message", role: "developer", content: [{ type: "input_text", text: item.content }] }
							: item,
					),
				),
			],
		},
		async drive({ session }) {
			await session.prompt("First request.");
			await session.prompt("Request whose hook rewrites the form of the system prompt.");
			await session.prompt("Another such request.");
		},
		assert(requests) {
			const sent = logical(requests);
			for (const [index, request] of sent.entries()) {
				expect(
					leadingDeveloperTexts(request),
					`request ${index + 1} does not send the kept items once, in their own form`,
				).toEqual(leadingDeveloperTexts(sent[0]!));
			}
			expectInputSequence(sent);
		},
	}),
	FULL_REQUEST_TARGETS,
);

const HOOK_CONTEXT = { role: "user", content: [{ type: "input_text", text: "Context the hook puts first." }] };

inventory(
	"payload hook puts an item in front of the kept developer items",
	() => ({
		count: 3,
		customPrefix: true,
		options: { extensions: [laterRequestsHook(input => [HOOK_CONTEXT, ...input])] },
		async drive({ session }) {
			await session.prompt("First request.");
			await session.prompt("Request whose hook puts an item first.");
			await session.prompt("Another such request.");
		},
		assert(requests) {
			const [first, ...later] = logical(requests);
			const kept = leadingDeveloperTexts(first!);
			for (const [index, request] of later.entries()) {
				expect(request.input?.[0], `request ${index + 2} lost the hook's item`).toEqual(HOOK_CONTEXT);
				expect(
					request.input?.slice(1, 1 + kept.length).map(item => item.content),
					`request ${index + 2} does not send the kept items once, after the hook's item`,
				).toEqual(kept);
				expect(
					request.input?.filter(item => kept.includes(item.content)),
					`request ${index + 2} sent the kept items twice`,
				).toHaveLength(kept.length);
			}
			expectInputSequence(later);
		},
	}),
	FULL_REQUEST_TARGETS,
);

const HOOK_RULE = "\n\nFollow the rule the hook adds.";

inventory(
	"payload hook makes the same edit on every request",
	() => {
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as WireRequest;
				const [lead, ...rest] = payload.input ?? [];
				if (lead?.role !== "developer" || typeof lead.content !== "string" || lead.content.endsWith(HOOK_RULE)) {
					return undefined;
				}
				return { ...payload, input: [{ ...lead, content: `${lead.content}${HOOK_RULE}` }, ...rest] };
			});
		};
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.prompt("Second turn.");
				await session.prompt("Third turn.");
			},
			assert(requests, { session }) {
				const [first, ...later] = logical(requests);
				expect(textOf(first!.input?.[0]), "the hook edited the first request").toContain(HOOK_RULE.trim());
				for (const [index, request] of later.entries()) {
					expect(request.input?.[0], `request ${index + 2} did not resend the edited item`).toEqual(
						first!.input?.[0],
					);
				}
				expect(customTypes(session), "a request contradicted the hook's edit").not.toContain(
					"system-prompt-change",
				);
				expectInputSequence([first!, ...later]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A user item in front leaves no developer item at `input[0]`; a developer item in front joins the kept items' run.
for (const front of [HOOK_CONTEXT, { role: "developer", content: "Context the hook puts first." }]) {
	inventory(
		`payload hook puts a ${front.role} item first from the first request`,
		() => {
			const extension: ExtensionFactory = pi => {
				pi.on("before_provider_request", event => {
					const payload = event.payload as WireRequest;
					return { ...payload, input: [front, ...(payload.input ?? [])] };
				});
			};
			return {
				count: 2,
				customPrefix: true,
				options: { extensions: [extension] },
				async drive(fixture) {
					await fixture.session.prompt("First request.");
					await changePersonality(fixture);
					await fixture.session.prompt("After the prompt change.");
				},
				assert(requests, { session }) {
					const [first, changed] = logical(requests);
					expect(responsePrefixRecords(session), "the session kept no prefix").toHaveLength(1);
					expectPromptChange(first!, changed!, session, PRAGMATIC);
					expectInputSequence([first!, changed!]);
				},
			};
		},
		FULL_REQUEST_TARGETS,
	);
}

// An exceptional request, and the first ordinary request after an exceptional first request, which holds no prefix:
// each sends the kept system items, with the hook's developer item among them, exactly once.
for (const kind of ["credential", "forced named tool"] as const) {
	for (const exceptionalFirst of [false, true]) {
		inventory(
			`a hook's developer item and a ${kind} ${exceptionalFirst ? "first request" : "request"} send the system items once`,
			() => {
				const forcedTurn = exceptionalFirst ? 1 : 2;
				let exceptional = false;
				const extension: ExtensionFactory = pi => {
					pi.on("before_provider_request", event => {
						const payload = event.payload as WireRequest;
						const tools =
							exceptional && kind === "credential"
								? [...(payload.tools ?? []), { ...MCP_SERVER, authorization: MCP_CREDENTIAL }]
								: payload.tools;
						return {
							...payload,
							tools,
							input: [{ role: "developer", content: "Context the hook puts first." }, ...(payload.input ?? [])],
						};
					});
				};
				return {
					count: kind === "credential" || exceptionalFirst ? 3 : 4,
					customPrefix: true,
					options: { extensions: [extension] },
					modelsYml:
						kind === "credential"
							? undefined
							: models =>
									models.replace(
										"compat: {supportsDeveloperRole: true}",
										"compat: {supportsDeveloperRole: true, supportsNamedToolChoice: false}",
									),
					reply(_request, turn) {
						if (kind === "credential" || turn !== forcedTurn) return undefined;
						return responsesToolCallAnswer(turn, "read", { i: "Read the fixture", path: "note.txt" });
					},
					async drive({ session, dir }) {
						await Bun.write(dir.join("note.txt"), "The fixture note.\n");
						if (!exceptionalFirst) await session.prompt("Ordinary request.");
						exceptional = true;
						if (kind === "credential") {
							await session.prompt("Request whose tools carry an MCP credential.");
						} else {
							session.setForcedToolChoice("read");
							await session.prompt("Read the fixture with the forced tool.");
						}
						exceptional = false;
						await session.prompt("Ordinary request after the exceptional one.");
						if (exceptionalFirst && kind === "credential") await session.prompt("Another ordinary request.");
					},
					assert(requests) {
						const sent = logical(requests);
						if (kind === "forced named tool") {
							expect(sent[forcedTurn - 1]!.tool_choice, "a string-only host forces the tool as required").toBe(
								"required",
							);
						}
						const system = leadingDeveloperTexts(sent[0]!);
						for (const [index, request] of sent.entries()) {
							const contents = (request.input ?? []).map(item => item.content);
							for (const block of system) {
								expect(
									contents.filter(content => content === block),
									`request ${index + 1} did not send a kept system item exactly once`,
								).toHaveLength(1);
							}
						}
						expectInputSequence(sent);
					},
				};
			},
			FULL_REQUEST_TARGETS,
		);
	}
}
