import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { COMMITTED_HEAD_CUSTOM_TYPE, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type PersistedHead, persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import type { RestartInput, RestartResult } from "../../fixtures/append-only-restart-process";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import {
	answer as messagesAnswer,
	GATEWAY,
	gatewaySessionOptions,
	textOf,
	toolCallAnswer,
} from "../../helpers/anthropic-gateway";
import { asGlobalFetch } from "../../helpers/fetch-mock";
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
} from "../../helpers/openai-gateway";
import { pinSnapshotHost } from "../../helpers/snapshot-host";

export const MINUTE = 60_000;
export const GPT62 = "gpt-6.2-sol";
export const GPT61 = "gpt-6.1-sol";
export const OPUS = "claude-opus-5-5";
export const PRAGMATIC = "Pragmatic, direct senior engineer";
export const TARGETS = [
	{ name: "gpt-6.2-sol gateway", model: GPT62, direct: false },
	{ name: "gpt-6.2-sol api.openai.com", model: GPT62, direct: true },
	{ name: OPUS, model: OPUS, direct: false },
	{ name: GPT61, model: GPT61, direct: false },
] as const;
export type Target = (typeof TARGETS)[number];
export const APPEND_ONLY_TARGETS = TARGETS.filter(target => target.model === GPT62);
/** Delta requests carry no leading items, so the rows on how a full request's leading items go out run on the gateway. */
export const FULL_REQUEST_TARGETS = APPEND_ONLY_TARGETS.filter(target => !target.direct);

/** A session's turns run on a loaded machine; the scripted replies themselves arrive at once. */
export const ROW_TIMEOUT_MS = 120_000;

export interface WireRequest extends GatewayRequest {
	model: string;
	previous_response_id?: string;
	tool_choice?: unknown;
}

export interface RecordedRequest {
	body: WireRequest;
	logical: WireRequest;
	compact: boolean;
}

export type Reply = (request: WireRequest, turn: number, messages: boolean) => Response | Promise<Response> | undefined;

/** The requests a {@link captureRequests} spy recorded, the routes it refused, and the real `fetch` back. */
export interface CapturedRequests {
	requests: RecordedRequest[];
	errors: string[];
	restore(): void;
}

/** Both routes are needed when a single session changes providers. Reconstruct deltas from emitted SSE output. */
export function captureRequests(reply?: Reply): CapturedRequests {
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

export async function writeModels(dir: TempDir, target: Target, customize?: Row["modelsYml"]): Promise<void> {
	// Leave the platform transport default in charge of chaining, rather than inheriting the gateway's opt-out.
	const models = target.direct
		? apiOpenAIModelsYml().replace("    compat:\n      statefulResponses: false\n", "")
		: appendOnlyGatewayModelsYml();
	await Bun.write(dir.join("models.yml"), customize ? customize(models) : models);
}

export function findModel(registry: ModelRegistry, id: string): Model {
	const model = registry.find(id === OPUS ? "anthropic" : "openai", id);
	if (!model) throw new Error(`Missing model ${id}`);
	return model;
}

export interface SessionFixture {
	session: AgentSession;
	settings: Settings;
	registry: ModelRegistry;
	dir: TempDir;
	setClock(minutes: number): void;
}

export async function withSession(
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
			// Catalog rows check classification. These rows need a prefix-bound GPT-6.2 whatever the catalog says.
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

export const defaultSettings = {
	"providers.cacheRetention": "long",
	"compaction.enabled": false,
	"compaction.supersedeReads": false,
	"compaction.dropUseless": false,
	"retry.enabled": false,
	"features.unexpectedStopDetection": "none",
} as const;

export type RestartStep = {
	before?(sessionFile: string, setClock: SessionFixture["setClock"]): Promise<void>;
} & (
	| {
			options: CreateAgentSessionOptions | (() => Promise<CreateAgentSessionOptions>);
			drive(fixture: SessionFixture): Promise<void>;
	  }
	| { child: Pick<RestartInput, "appendSystemPrompt" | "prompt" | "secret"> }
);

export interface Row {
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

/**
 * Registers `name` once per target. A row given `releaseTwo`, the reason this release does not meet it, runs as
 * `it.failing`: it stays green while it fails, and turns the run red once it passes, so the mark comes off with the fix.
 */
export function inventory(
	name: string,
	scenario: (target: Target, dir: TempDir) => Row,
	targets: readonly Target[] = TARGETS,
	releaseTwo?: `release 2: ${string}`,
): void {
	const register = releaseTwo === undefined ? it : it.failing;
	for (const target of targets) {
		register(
			`${name} / ${target.name}`,
			async () => {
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
			},
			ROW_TIMEOUT_MS,
		);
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
		// The session store's secret mask, as a deployment sets it, where the step has a secret to mask.
		settings: step.secret ? { ...defaultSettings, "secrets.maskSessionStore": true } : defaultSettings,
		...step,
	};
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../../fixtures/append-only-restart-process.ts"),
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

export function expectUnchangedTools(earlier: WireRequest, later: WireRequest, label: string): void {
	expect(firstResponsesDifference({ tools: earlier.tools }, { tools: later.tools }), label).toBeUndefined();
}

export function expectPrefix(earlier: GatewayRequest, later: GatewayRequest): void {
	expect({
		continues: continuesResponsesPrefix(earlier, later),
		difference: firstResponsesDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

export function expectSequence(requests: GatewayRequest[]): void {
	for (const [i, request] of requests.entries()) {
		if (i > 0) expectPrefix(requests[i - 1]!, request);
	}
}

export function tail(before: GatewayRequest, after: GatewayRequest): ResponsesInputItem[] {
	return (after.input ?? []).slice(before.input?.length ?? 0);
}

export function wireNotices(before: GatewayRequest, after: GatewayRequest): ResponsesInputItem[] {
	return tail(before, after).filter(item => item.role === "developer");
}

export function customTypes(session: AgentSession): string[] {
	return session.messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
}

/**
 * A prompt change goes as ONE `developer` item appended after the earlier input, ahead of the new user turn, and
 * carries each of `parts`.
 */
export function expectPromptChange(before: GatewayRequest, after: GatewayRequest, ...parts: string[]): void {
	const appended = tail(before, after);
	const notices = appended.filter(item => item.role === "developer");
	expect(notices.length, `number of appended developer items for ${parts.join(", ")}`).toBe(1);
	for (const part of parts) expect(textOf(notices), "appended developer text").toContain(part);
	expect(appended.indexOf(notices[0]!), "the prompt-change item must precede the new user turn").toBeLessThan(
		appended.findLastIndex(item => item.role === "user"),
	);
}

export function logical(requests: RecordedRequest[]): WireRequest[] {
	return requests.filter(request => !request.compact && request.body.model === GPT62).map(request => request.logical);
}

/**
 * Settles a settings change as the SDK applies one: its settings listener proposes a head refresh from a queued
 * microtask; one microtask turn lets that proposal start, and the explicit proposal here queues behind it, so the
 * change has folded, or is held for a warm cache, before the next prompt.
 */
export async function settleSettingsChange(session: AgentSession): Promise<void> {
	await Promise.resolve();
	await session.proposeHeadRefresh();
}

export async function changePersonality({ session, settings }: SessionFixture): Promise<void> {
	cfgPersonality.override(settings, "pragmatic");
	await settleSettingsChange(session);
}

export const GUIDE = "<guide>Check the parser before editing.</guide>";
export const CHANGED_GUIDE = "<guide>Check the renderer before editing.</guide>";

export function lookupTool(pattern = false): AgentTool {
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

export function expectAddedTool(before: GatewayRequest, after: GatewayRequest, name: string): void {
	const added = tail(before, after).filter(item => item.type === "additional_tools");
	expect(added, `appended declaration for ${name}`).toMatchObject([{ role: "developer", tools: [{ name }] }]);
	expect(JSON.stringify(added), "additional tool must not request strict decoding or carry pattern").not.toMatch(
		/"(?:strict|pattern)":/,
	);
}

export function call(
	turn: number,
	messages: boolean,
	name: string,
	args: { i: string; [key: string]: unknown },
): Response {
	return messages
		? toolCallAnswer(turn, name, args, { cacheWriteTokens: 100 })
		: responsesToolCallAnswer(turn, name, args);
}

/**
 * Moves the clock `minutes` ahead once the next reply has arrived, before its turn's maintenance runs: maintenance
 * measures idle time from the newest message. Never while a request waits for its reply: a clock step there spends
 * that request's first-event budget, and the provider sends the request again.
 */
export function stepClockAfterNextReply({ session, setClock }: SessionFixture, minutes: number): void {
	const stop = session.subscribe(event => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		stop();
		setClock(minutes);
	});
}

export function withoutStrict(request: WireRequest): WireRequest {
	return {
		...request,
		tools: request.tools?.map(tool =>
			isRecord(tool) ? Object.fromEntries(Object.entries(tool).filter(([key]) => key !== "strict")) : tool,
		),
	};
}

export function strictRejection(name: unknown): Response {
	return Response.json(
		{ error: { message: `Invalid schema for function '${name}': strict mode unsupported` } },
		{ status: 400 },
	);
}

/** A strict-schema refusal of the third request's kept declarations, and with `restart` a start after it. */
export function strictFallbackRow(target: Target, restart: boolean): Row {
	return {
		count: (target.model === OPUS ? 4 : 5) + Number(restart),
		customPrefix: true,
		reply(request, turn, messages) {
			if (turn !== 3 || messages) return undefined;
			const tool = request.tools?.find(tool => isRecord(tool) && tool.strict === true);
			if (!isRecord(tool)) throw new Error("The rejected request did not have a strict tool");
			return strictRejection(tool.name);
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

/**
 * The `committed-head` entries on the session's branch for GPT-6.2: upstream's record of the system prompt and tools
 * a request to that model sends.
 */
export function committedHeads(session: AgentSession): SessionEntry[] {
	return committedHeadEntries(session.sessionManager.getBranch());
}

/** The GPT-6.2 `committed-head` entries among `entries`. */
export function committedHeadEntries(entries: readonly SessionEntry[]): SessionEntry[] {
	return entries.filter(
		entry =>
			entry.type === "custom" &&
			entry.customType === COMMITTED_HEAD_CUSTOM_TYPE &&
			persistedHeadOf(entry.data)?.modelKey.split("\u0000")[1] === GPT62,
	);
}

/** A committed head as the rows compare it with a request, whose texts they read as `unknown`. */
export type RecordedHead = Omit<PersistedHead, "systemPrompt"> & { systemPrompt: unknown[] };

/** The head a GPT-6.2 `committed-head` entry carries. */
export function headOf(entry: SessionEntry | undefined): RecordedHead {
	const head = entry?.type === "custom" ? persistedHeadOf(entry.data) : undefined;
	if (!head) throw new Error("Expected a committed-head entry");
	return head;
}

/** The names of the tools a committed head declares. */
export function headToolNames(entry: SessionEntry | undefined): unknown[] {
	return (headOf(entry).wire?.tools ?? []).map(tool => tool.name);
}

export function toolNames(request: WireRequest): unknown[] {
	return (request.tools ?? []).map(tool => (isRecord(tool) ? tool.name : undefined));
}

/**
 * The system prompt blocks a full request sends ahead of its transcript: each leading `developer` item's text, sent as
 * a string or, on a host that marks the prompt's cache head, as the one `input_text` part that carries the breakpoint.
 * An item a hook rewrote to the explicit `message` form ends the run.
 */
export function leadingDeveloperTexts(request: WireRequest): unknown[] {
	const texts: unknown[] = [];
	for (const item of request.input ?? []) {
		if (item.type !== undefined || item.role !== "developer") break;
		const [part, ...rest] = Array.isArray(item.content) ? item.content : [];
		if (typeof item.content === "string") texts.push(item.content);
		else if (isRecord(part) && part.type === "input_text" && rest.length === 0) texts.push(part.text);
		else break;
	}
	return texts;
}

/** R2: after an exceptional request, no earlier input item changes. Each request's input begins with the one before. */
export function expectInputSequence(requests: WireRequest[]): void {
	for (const [index, request] of requests.entries()) {
		if (index === 0) continue;
		expect(
			firstResponsesDifference({ input: requests[index - 1]!.input }, { input: request.input }),
			`request ${index + 1} changed an input item of request ${index}`,
		).toBeUndefined();
	}
}

export function restartPrompt(
	prompt: string,
	options: Extract<RestartStep, { drive: unknown }>["options"] = {},
): RestartStep {
	return {
		options,
		async drive({ session }) {
			await session.prompt(prompt);
		},
	};
}

export const FIRST_APPEND = "# Rules\nRun the parser tests.\n\n# Review\nCheck output text.";
export const NEXT_APPEND = "# Rules\nRun the renderer tests.\n\n# Review\nCheck output text.";

export async function readOverlay(dir: TempDir): Promise<Settings> {
	return Settings.loadReadOnly({
		cwd: dir.path(),
		agentDir: dir.path(),
		configFiles: [dir.join("overlay.yml")],
		overrides: defaultSettings,
	});
}

/** A missing developer notice still has a first difference, even when the old prefix is intact. */
export function expectRestartNotice(before: WireRequest, after: WireRequest, ...parts: string[]): void {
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
	expectPromptChange(before, after, ...parts);
}

export const EFFORT_LOW = { type: "configuration_update", reasoning: { effort: "low" } };
export const MCP_CREDENTIAL = "fixture-mcp-credential-5108";
export const MCP_SERVER = { type: "mcp", server_label: "records", server_url: "https://mcp.example.test/mcp" };

/** A `before_provider_request` hook that adds a credential-bearing MCP declaration while `exceptional()` holds. */
export function credentialHook(exceptional: () => boolean): ExtensionFactory {
	return pi => {
		pi.on("before_provider_request", event => {
			if (!exceptional()) return undefined;
			const payload = event.payload as WireRequest;
			return { ...payload, tools: [...(payload.tools ?? []), { ...MCP_SERVER, authorization: MCP_CREDENTIAL }] };
		});
	};
}

/** The models.yml of a host that takes only string `tool_choice` values. */
export function stringOnlyToolChoice(models: string): string {
	return models.replace(
		"compat: {supportsDeveloperRole: true}",
		"compat: {supportsDeveloperRole: true, supportsNamedToolChoice: false}",
	);
}

/** A switch away from GPT-6.2 and back, run outside {@link inventory}: the rows read only GPT-6.2's requests. */
export async function withSwitchingSession(
	target: Target,
	settings: Record<string, unknown>,
	reply: Reply | undefined,
	steps: (fixture: SessionFixture, capture: CapturedRequests) => Promise<void>,
	options: CreateAgentSessionOptions = {},
): Promise<void> {
	using dir = TempDir.createSync("@pi-append-only-");
	await writeModels(dir, target);
	const capture = captureRequests(reply);
	const restoreHost = pinSnapshotHost();
	try {
		await withSession(
			dir,
			target,
			{ ...options, settings: Settings.isolated({ ...defaultSettings, ...settings }) },
			fixture => steps(fixture, capture),
			() => undefined,
		);
	} finally {
		capture.restore();
		restoreHost();
	}
}
