import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { streamSimple, withAuth } from "@oh-my-pi/pi-ai";
import { clearGitLabDuoDirectAccessCache } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import { type GitLabDuoWorkflowOptions, streamGitLabDuoWorkflow } from "@oh-my-pi/pi-ai/providers/gitlab-duo-workflow";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Api, Context, Model, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createSendCredentialSource } from "@oh-my-pi/pi-utils";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okChatCompletionStream,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
type Mode = "limited" | "unlimited" | "static" | "runtime" | "caller";
type Restart = "approval" | "timeout" | "step" | "generic" | "action" | "closed";
interface Wire {
	kind: string;
	key: string;
	headers: Headers;
	body?: Record<string, unknown>;
}
interface BackendPlan {
	gate?: string;
	pages?: boolean;
	projectNamespace?: boolean;
	restart?: Restart;
	service?: boolean;
	resume?: "closed" | "timeout" | "error" | "stalled" | "success";
	unchangedSource?: boolean;
}

function sse(events: Record<string, unknown>[]): Response {
	return new Response(
		events.map(event => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function anthropic(): Response {
	return sse([
		{
			type: "message_start",
			message: {
				id: "m",
				type: "message",
				role: "assistant",
				content: [],
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

function responses(): Response {
	return sse([
		{ type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { id: "m", type: "message", role: "assistant", content: [] },
		},
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				id: "m",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok", annotations: [] }],
			},
		},
		{
			type: "response.completed",
			response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
		},
	]);
}

describe("GitLab command key runtime consumers", () => {
	let dir: string;
	let source: KeySource;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	const servers: { stop(closeActiveConnections?: boolean): Promise<void> }[] = [];
	const sessions: Map<string, ProviderSessionState>[] = [];

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-gitlab-"));
		source = keySource(dir);
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		for (const map of sessions.splice(0)) for (const session of map.values()) session.close();
		for (const server of servers.splice(0)) await server.stop(true);
		vi.restoreAllMocks();
		clearConfigValueCache();
		clearGitLabDuoDirectAccessCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function expire(value = source.token(2)): void {
		source.emit(value);
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function configured(
		provider: string,
		id: string,
		api: Api,
		baseUrl: string,
		mode: Mode = "limited",
	): Promise<Model> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl,
						apiKey: mode === "static" ? source.token(1) : `!${source.command}`,
						...(mode === "unlimited" || mode === "static" ? {} : { apiKeyMaxAgeSeconds: 2 }),
						headers: { "X-Dynamic": `!${source.command}`, "X-Literal": source.token(1) },
						models: [{ id, name: "GitLab fixture" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find(provider, id);
		if (!model) throw new Error(`Missing configured GitLab model: ${registry.getError()}`);
		if (mode === "runtime") storage.keys.setRuntime(provider, "runtime-key");
		return buildModel({ ...model, api, compat: model.compatConfig });
	}

	function backend(plan: BackendPlan = {}) {
		const wire: Wire[] = [];
		const frames: Record<string, unknown>[] = [];
		let socketCount = 0;
		let creates = 0;
		let armed = true;
		let rejectCached = false;
		const stopped = Promise.withResolvers<void>();
		const server = Bun.serve<{ index: number }>({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request, server) {
				const url = new URL(request.url);
				const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
				if (request.headers.get("upgrade") === "websocket") {
					wire.push({ kind: "socket", key, headers: request.headers });
					if (server.upgrade(request, { data: { index: socketCount++ } })) return;
					return new Response("upgrade failed", { status: 400 });
				}
				const body =
					request.method === "POST" || request.method === "PUT" || request.method === "PATCH"
						? ((await request.json()) as Record<string, unknown>)
						: undefined;
				let kind = "unknown";
				let answer: Response;
				if (url.pathname.endsWith("/direct_access")) {
					kind = "direct";
					if (rejectCached) {
						rejectCached = false;
						expire();
						answer = Response.json({ message: "namespace revoked" }, { status: 403 });
					} else {
						const token = key === source.token(2) ? "derived-2" : "derived-1";
						answer = Response.json(
							plan.service
								? {
										duo_workflow_service: {
											token,
											base_url: server.url.origin,
											headers: { "x-service": token },
										},
									}
								: { gitlab_rails: { token } },
						);
					}
				} else if (url.pathname.endsWith("/workflows") && request.method === "POST") {
					kind = "create";
					answer = Response.json({ id: `workflow-${++creates}` });
				} else if (request.method === "PATCH") {
					kind = "stop";
					answer = Response.json({});
					stopped.resolve();
				} else if (url.pathname === "/api/graphql") {
					if (String(body?.query).includes("ProjectRootNamespace")) {
						kind = "namespace-graphql";
						answer = Response.json({ data: { project: { rootAncestor: { id: "gid://gitlab/Group/42" } } } });
					} else {
						kind = "models";
						answer = Response.json({
							data: {
								aiChatAvailableModels: {
									defaultModel: { name: "Claude", ref: "claude_sonnet_4_6_vertex" },
									selectableModels: [],
								},
							},
						});
					}
				} else if (request.method === "PUT") {
					kind = "settings";
					answer = Response.json({});
				} else if (url.pathname === "/api/v4/groups") {
					kind = `group-page-${url.searchParams.get("page")}`;
					answer = Response.json(plan.pages && kind === "group-page-1" ? [] : [{ id: 42, full_path: "group" }], {
						headers: plan.pages && kind === "group-page-1" ? { "x-next-page": "2" } : {},
					});
				} else if (url.pathname.endsWith("/groups/42/projects")) {
					kind = "group-project";
					answer = Response.json([], { status: 200 });
				} else if (url.pathname === "/api/v4/projects") {
					kind = "membership-project";
					answer = Response.json([{ id: 7, path_with_namespace: "group/project" }]);
				} else if (url.pathname.startsWith("/api/v4/projects/")) {
					kind = "project";
					answer = Response.json({
						id: 7,
						path_with_namespace: "group/project",
						...(plan.projectNamespace ? { namespace: { id: 43 } } : { root_namespace_id: 42 }),
					});
				} else if (url.pathname === "/api/v4/groups/42") {
					kind = "group";
					answer = Response.json({ id: 42, full_path: "group" });
				} else answer = new Response("not found", { status: 404 });
				wire.push({ kind, key, headers: request.headers, body });
				if (armed && kind === plan.gate) {
					armed = false;
					expire();
				}
				return answer;
			},
			websocket: {
				message(ws, message) {
					const frame = JSON.parse(String(message)) as Record<string, unknown>;
					frames.push(frame);
					if (ws.data.index === 0 && plan.resume && frame.actionResponse) {
						expire();
						if (plan.resume === "closed") {
							ws.close();
							return;
						}
						if (plan.resume === "timeout") return;
						if (plan.resume === "error") {
							ws.send(JSON.stringify({ runMCPTool: { name: "read", args: { path: "file" } } }));
						} else if (plan.resume === "success") {
							ws.send(JSON.stringify({ status: "INPUT_REQUIRED" }));
						} else {
							ws.send(
								JSON.stringify({
									newCheckpoint: { checkpoint: JSON.stringify({ channel_values: { ui_chat_log: [] } }) },
									requestID: "tool-2",
									runMCPTool: { name: "read", args: { path: "file" } },
								}),
							);
						}
						return;
					}
					if (ws.data.index === 0 && plan.restart) {
						if (plan.restart !== "action" && plan.restart !== "closed")
							expire(plan.unchangedSource ? source.token(1) : source.token(2));
						if (plan.restart === "timeout") return;
						if (plan.restart === "closed") {
							expire();
							ws.close();
							return;
						}
						if (plan.restart === "action") {
							ws.send(
								JSON.stringify({
									newCheckpoint: { checkpoint: JSON.stringify({ channel_values: { ui_chat_log: [] } }) },
									requestID: "tool-1",
									runMCPTool: { name: "read", args: { path: "file" } },
								}),
							);
							return;
						}
						ws.send(
							JSON.stringify(
								plan.restart === "approval"
									? { status: "PLAN_APPROVAL_REQUIRED" }
									: {
											status: "FAILED",
											error:
												plan.restart === "step"
													? "The workflow reached its maximum step limit and could not complete."
													: "There was an error processing your request in the Duo Agent Platform, please contact support if the issue persists.",
										},
							),
						);
					} else ws.send(JSON.stringify({ status: "INPUT_REQUIRED" }));
				},
			},
		});
		servers.push(server);
		return {
			baseUrl: server.url.origin,
			wire,
			frames,
			stopped: stopped.promise,
			rejectCached: () => {
				rejectCached = true;
			},
		};
	}

	async function workflow(
		model: Model,
		options: Omit<GitLabDuoWorkflowOptions, "apiKey"> = {},
		requestContext = context,
		rereadFails: () => boolean = () => false,
	) {
		return withAuth(registry.resolver(model), async (apiKey, rereadApiKey) => {
			const reread =
				rereadApiKey &&
				(async (signal?: AbortSignal | null) => {
					if (rereadFails()) throw new Error("key command timed out");
					return rereadApiKey(signal);
				});
			const source = createSendCredentialSource({ admitted: apiKey, reread });
			return streamGitLabDuoWorkflow(model as Model<"gitlab-duo-agent">, requestContext, {
				apiKey,
				sendCredential: source && { source, derive: key => ({ apiKey: key, patch: {} }) },
				cwd: dir,
				...options,
			}).result();
		});
	}

	/** Fails the next key reread once `armed` turns true. */
	function failOnce(armed: () => boolean): () => boolean {
		let failed = false;
		return () => {
			if (failed || !armed()) return false;
			failed = true;
			return true;
		};
	}

	function requestKind(input: string | URL | Request, init?: RequestInit): string {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init?.method ?? "GET";
		if (method === "PUT") return "settings";
		if (url.pathname.endsWith("/groups/42/projects")) return "group-project";
		if (url.pathname === "/api/v4/projects") return "membership-project";
		if (url.pathname.startsWith("/api/v4/projects/")) return "project";
		if (url.pathname === "/api/graphql") return "models";
		if (url.pathname === "/api/v4/groups") return `group-page-${url.searchParams.get("page")}`;
		return method;
	}

	/** A raw fetch whose `kind` requests reject as a transport failure does. */
	function breakingFetch(kind: string): FetchImpl {
		return async (input, init) => {
			if (requestKind(input, init) === kind) throw new TypeError("fetch failed");
			return fetch(input, init);
		};
	}

	for (const [family, id, api, answer] of [
		["Anthropic", "duo-chat-sonnet-4-6", "anthropic-messages", anthropic],
		["chat", "duo-chat-gpt-5-1", "openai-completions", okChatCompletionStream],
		["Responses", "duo-chat-gpt-5-codex", "openai-responses", responses],
	] as const) {
		for (const mode of ["limited", "unlimited", "static", "runtime", "caller"] as const) {
			test(`proxy ${family} ${mode}: retry converts the current source and preserves caller headers`, async () => {
				const sent: Headers[] = [];
				const exchanges: string[] = [];
				const server = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					fetch(request) {
						const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
						if (new URL(request.url).pathname.endsWith("/direct_access")) {
							exchanges.push(key);
							return Response.json({
								token: key === source.token(2) ? "derived-2" : "derived-1",
								headers: { "x-derived": key === source.token(2) ? "second" : "first" },
							});
						}
						sent.push(request.headers);
						if (sent.length === 1) {
							expire();
							return Response.json(
								{ error: { type: "rate_limit_error", message: "Too many requests" } },
								{ status: 429, headers: { "retry-after": "0" } },
							);
						}
						return answer();
					},
				});
				servers.push(server);
				const model = await configured("gitlab-duo", id, api, server.url.origin, mode);
				const fetchLocal = (input: string | URL | Request, init?: RequestInit) => {
					const url = new URL(String(input));
					return fetch(new URL(url.pathname + url.search, server.url), init);
				};
				const result = await streamSimple(model, context, {
					apiKey: registry.resolver(model),
					fetch: fetchLocal,
					providerRetryWait: async () => {},
					headers: {
						"X-Caller": source.token(1),
						...(mode === "caller" ? { Authorization: `Bearer ${source.token(1)}`, "x-derived": "caller" } : {}),
					},
				}).result();
				const refresh = mode === "limited" || mode === "caller";
				expect(sent.map(headers => headers.get("authorization"))).toEqual(
					mode === "caller" && family !== "Anthropic"
						? [`Bearer ${source.token(1)}`, `Bearer ${source.token(1)}`]
						: ["Bearer derived-1", refresh ? "Bearer derived-2" : "Bearer derived-1"],
				);
				expect(sent.map(headers => headers.get("x-derived"))).toEqual(
					mode === "caller" ? ["caller", "caller"] : ["first", refresh ? "second" : "first"],
				);
				expect(sent.map(headers => headers.get("x-dynamic"))).toEqual([
					source.token(1),
					refresh ? source.token(2) : source.token(1),
				]);
				expect(sent.map(headers => headers.get("x-literal"))).toEqual([source.token(1), source.token(1)]);
				expect(sent.map(headers => headers.get("x-caller"))).toEqual([source.token(1), source.token(1)]);
				expect(exchanges).toEqual(
					mode === "runtime" ? ["runtime-key"] : refresh ? [source.token(1), source.token(2)] : [source.token(1)],
				);
				expect(result.stopReason).not.toBe("error");
				expect(result.content.find(block => block.type === "text")).toMatchObject({ type: "text", text: "ok" });
			});
		}
	}

	for (const [target, gate, project] of [
		["settings", "group", false],
		["group-project", "settings", false],
		["membership-project", "group-project", false],
		["project", "settings", true],
		["direct", "membership-project", false],
		["create", "direct", false],
		["models", "create", false],
		["socket", "models", false],
	] as const) {
		test(`workflow ${target}: setup send resolves after the preceding request lasts 3 s`, async () => {
			const server = backend({ gate });
			const model = await configured(
				"gitlab-duo-agent",
				"claude_sonnet_4_6_vertex",
				"gitlab-duo-agent",
				server.baseUrl,
			);
			const result = await workflow(model, {
				rootNamespaceId: "42",
				...(project ? { projectPath: "group/project" } : {}),
			});
			expect(server.wire.find(row => row.kind === gate)?.key).toBe(source.token(1));
			expect(server.wire.find(row => row.kind === target)?.key).toBe(
				target === "socket" ? "derived-2" : source.token(2),
			);
			expect(server.wire.filter(row => row.kind === "create")).toHaveLength(1);
			expect(result.stopReason).toBe("stop");
		});
	}

	for (const [name, plan, options, target] of [
		["group pagination", { pages: true, gate: "group-page-1" }, {}, "group-page-2"],
		[
			"project GraphQL fallback",
			{ projectNamespace: true, gate: "project" },
			{ projectPath: "group/project" },
			"namespace-graphql",
		],
	] as const) {
		test(`workflow ${name}: catalog discovery sends current raw GitLab key`, async () => {
			const server = backend(plan);
			const model = await configured(
				"gitlab-duo-agent",
				"claude_sonnet_4_6_vertex",
				"gitlab-duo-agent",
				server.baseUrl,
			);
			const result = await workflow(model, options);
			expect(server.wire.find(row => row.kind === target)?.key).toBe(source.token(2));
			expect(result.stopReason).toBe("stop");
		});
	}

	for (const restart of ["approval", "timeout", "step", "generic"] as const) {
		for (const service of [false, true]) {
			test(`workflow ${restart} ${service ? "service" : "Rails"}: new handshake refreshes derived credentials without losing workflow ownership`, async () => {
				const server = backend({ restart, service });
				const model = await configured(
					"gitlab-duo-agent",
					"claude_sonnet_4_6_vertex",
					"gitlab-duo-agent",
					server.baseUrl,
				);
				const result = await workflow(model, {
					rootNamespaceId: "42",
					...(restart === "timeout" ? { idleTimeoutMs: 1_000 } : {}),
				});
				expect(server.wire.filter(row => row.kind === "socket").map(row => row.key)).toEqual([
					"derived-1",
					"derived-2",
				]);
				if (service)
					expect(
						server.wire.filter(row => row.kind === "socket").map(row => row.headers.get("x-service")),
					).toEqual(["derived-1", "derived-2"]);
				const starts = server.frames.map(frame => (frame.startRequest as Record<string, unknown>)?.workflowID);
				expect(starts).toEqual(["workflow-1", restart === "approval" ? "workflow-1" : "workflow-2"]);
				if (restart !== "approval") {
					expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
					expect(server.wire.filter(row => row.kind === "create").map(row => row.key)).toEqual([
						source.token(1),
						source.token(2),
					]);
				}
				expect(result.stopReason).toBe("stop");
			});
		}
	}

	test("workflow cached namespace failure rediscovers with the current source", async () => {
		const server = backend();
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		await workflow(model);
		server.rejectCached();
		const result = await workflow(model);
		expect(server.wire.filter(row => row.kind === "group-page-1").map(row => row.key)).toEqual([
			source.token(1),
			source.token(2),
		]);
		expect(result.stopReason).toBe("stop");
	});

	test("workflow delayed disposal stops the active server workflow with a fresh source", async () => {
		const server = backend({ restart: "action" });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const providerSessionState = new Map<string, ProviderSessionState>();
		sessions.push(providerSessionState);
		const result = await workflow(model, { rootNamespaceId: "42", providerSessionState });
		expect(result.stopReason).toBe("toolUse");
		expire();
		for (const session of providerSessionState.values()) session.close();
		await server.stopped;
		expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
		expect(server.wire.filter(row => row.kind === "socket")).toHaveLength(1);
	});

	test("workflow aborted delayed disposal detaches only stop credential resolution", async () => {
		const server = backend({ restart: "action" });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const providerSessionState = new Map<string, ProviderSessionState>();
		sessions.push(providerSessionState);
		const controller = new AbortController();
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			signal: controller.signal,
			cwd: dir,
			providerSessionState,
		}).result();
		expect(result.stopReason).toBe("toolUse");
		expire();
		controller.abort();
		for (const session of providerSessionState.values()) session.close();
		await server.stopped;
		expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
		expect(server.wire.filter(row => row.kind === "socket")).toHaveLength(1);
	});

	test("workflow dropped socket cleanup sends the new source", async () => {
		const server = backend({ restart: "closed" });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		await workflow(model, { rootNamespaceId: "42" });
		await server.stopped;
		expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
	});

	for (const resume of ["closed", "timeout", "error", "stalled", "success"] as const) {
		test(`workflow resumed ${resume}: keyless result frames do not retain a stale stop credential`, async () => {
			const server = backend({ restart: "action", resume });
			const model = await configured(
				"gitlab-duo-agent",
				"claude_sonnet_4_6_vertex",
				"gitlab-duo-agent",
				server.baseUrl,
			);
			const providerSessionState = new Map<string, ProviderSessionState>();
			sessions.push(providerSessionState);
			const first = await workflow(model, { rootNamespaceId: "42", providerSessionState });
			expect(first.stopReason).toBe("toolUse");
			const continued: Context = {
				messages: [
					...context.messages,
					first,
					{
						role: "toolResult",
						toolCallId: "tool-1",
						toolName: "read",
						content: [{ type: "text", text: "file contents" }],
						isError: false,
						timestamp: 1,
					},
				],
			};
			const result = await workflow(
				model,
				{
					rootNamespaceId: "42",
					providerSessionState,
					...(resume === "timeout" ? { idleTimeoutMs: 1_000 } : {}),
				},
				continued,
			);
			expect(server.frames[1]).toMatchObject({ actionResponse: { requestID: "tool-1" } });
			if (resume === "success") {
				expect(server.wire.filter(row => row.kind === "stop")).toEqual([]);
				expect(server.wire.filter(row => row.kind === "socket").map(row => row.key)).toEqual(["derived-1"]);
			} else {
				await server.stopped;
				expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
				if (resume === "stalled") {
					expect(server.wire.filter(row => row.kind === "socket").map(row => row.key)).toEqual([
						"derived-1",
						"derived-2",
					]);
					expect(server.wire.filter(row => row.kind === "create").map(row => row.key)).toEqual([
						source.token(1),
						source.token(2),
					]);
				}
			}
			expect(result.stopReason).toBe(resume === "error" ? "error" : "stop");
		});
	}

	test("workflow hard goal rejection stops its newly created workflow using the current source", async () => {
		const server = backend({ gate: "models" });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const result = await workflow(
			model,
			{ rootNamespaceId: "42" },
			{
				messages: [{ role: "user", content: "x".repeat(2_000_001), timestamp: 0 }],
			},
		);
		await server.stopped;
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("prompt is too long");
		expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
		expect(server.wire.filter(row => row.kind === "socket")).toEqual([]);
	});

	test("workflow unchanged command output preserves server-issued connection credentials", async () => {
		const server = backend({ restart: "approval", unchangedSource: true });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const result = await workflow(model, { rootNamespaceId: "42" });
		expect(server.wire.filter(row => row.kind === "socket").map(row => row.key)).toEqual(["derived-1", "derived-1"]);
		expect(server.wire.filter(row => row.kind === "direct")).toHaveLength(1);
		expect(source.runs()).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	test("workflow caller-owned token remains unchanged on new handshakes", async () => {
		const server = backend({ restart: "step" });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const result = await workflow(model, { rootNamespaceId: "42", workflowToken: source.token(1) });
		expect(server.wire.filter(row => row.kind === "socket").map(row => row.key)).toEqual([
			source.token(1),
			source.token(1),
		]);
		expect(server.wire.filter(row => row.kind === "direct")).toEqual([]);
		expect(server.wire.find(row => row.kind === "stop")?.key).toBe(source.token(2));
		expect(result.stopReason).toBe("stop");
	});

	for (const mode of ["unlimited", "static", "runtime"] as const) {
		test(`workflow ${mode}: repeated sends preserve selected credentials`, async () => {
			const server = backend({ restart: "step" });
			const model = await configured(
				"gitlab-duo-agent",
				"claude_sonnet_4_6_vertex",
				"gitlab-duo-agent",
				server.baseUrl,
				mode,
			);
			const result = await workflow(model, { rootNamespaceId: "42" });
			expect(server.wire.filter(row => row.kind !== "socket").map(row => row.key)).toEqual(
				server.wire
					.filter(row => row.kind !== "socket")
					.map(() => (mode === "runtime" ? "runtime-key" : source.token(1))),
			);
			expect(server.wire.filter(row => row.kind === "direct")).toHaveLength(1);
			expect(server.wire.filter(row => row.kind === "socket").map(row => row.key)).toEqual([
				"derived-1",
				"derived-1",
			]);
			expect(result.stopReason).toBe("stop");
		});
	}

	test("proxy wrong model is rejected before any credential-bearing request", async () => {
		const server = backend();
		const model = await configured("gitlab-duo", "not-a-GitLab-model", "openai-completions", server.baseUrl);
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: (input, init) => fetch(new URL(new URL(String(input)).pathname, server.baseUrl), init),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Unsupported GitLab Duo model");
		expect(server.wire).toEqual([]);
	});
	test("workflow C4 (REST): one request sent twice through the transport carries the old key, then the new one", async () => {
		const server = backend();
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const transport = transportFetch(model, fetch);
		const twice: FetchImpl = async (input, init) => {
			if (requestKind(input, init) !== "models") return transport(input, init);
			await (await transport(input, init)).arrayBuffer();
			expire();
			return transport(input, init);
		};
		for (const stamp of Object.getOwnPropertySymbols(transport)) {
			Object.defineProperty(twice, stamp, Object.getOwnPropertyDescriptor(transport, stamp)!);
		}
		const result = await workflow(model, { rootNamespaceId: "42", fetch: twice });
		const models = server.wire.filter(row => row.kind === "models");
		expect(models.map(row => row.key)).toEqual([source.token(1), source.token(2)]);
		const rest = models.map(row =>
			JSON.stringify([[...row.headers].filter(([name]) => name !== "authorization"), row.body]),
		);
		expect(rest[1]).toBe(rest[0]);
		expect(result.stopReason).toBe("stop");
	});

	test("workflow stop at the finally site swallows a credential preparation failure: the run's own error surfaces", async () => {
		const server = backend();
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		let refused = false;
		const result = await workflow(
			model,
			{
				rootNamespaceId: "42",
				webSocketFactory: () => {
					refused = true;
					throw new Error("socket refused");
				},
			},
			context,
			failOnce(() => refused),
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("socket refused");
		expect(server.wire.filter(row => row.kind === "create")).toHaveLength(1);
		expect(server.wire.filter(row => row.kind === "stop")).toEqual([]);
	});

	test("workflow stop at the restart site swallows a credential preparation failure, as it swallows any stop failure", async () => {
		const server = backend({ restart: "timeout" });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const result = await workflow(
			model,
			{ rootNamespaceId: "42", idleTimeoutMs: 1_000 },
			context,
			failOnce(() => server.wire.some(row => row.kind === "socket")),
		);
		expect(result.stopReason).toBe("stop");
		expect(server.wire.filter(row => row.kind === "stop")).toEqual([]);
		expect(server.wire.filter(row => row.kind === "create")).toHaveLength(2);
	});

	for (const row of [
		{ name: "settings check", options: {}, kind: "settings" },
		{ name: "project discovery", options: { rootNamespaceId: "42" }, kind: "group-project" },
		{
			name: "numeric project lookup",
			options: { rootNamespaceId: "42", projectPath: "group/project" },
			kind: "project",
		},
		{ name: "models lookup", options: { rootNamespaceId: "42" }, kind: "models", after: "POST" },
	] as const) {
		test(`workflow ${row.name}: a credential failure fails the call; a transport failure is suppressed as today`, async () => {
			const server = backend();
			const model = await configured(
				"gitlab-duo-agent",
				"claude_sonnet_4_6_vertex",
				"gitlab-duo-agent",
				server.baseUrl,
			);
			const after = "after" in row ? row.after : undefined;
			const failed = await workflow(
				model,
				row.options,
				context,
				failOnce(() => after === undefined || server.wire.some(sent => sent.kind === "create")),
			);
			expect(failed.stopReason).toBe("error");
			expect(failed.errorMessage).toContain("key command timed out");
			expect(server.wire.filter(sent => sent.kind === "socket")).toEqual([]);
			clearGitLabDuoDirectAccessCache();
			const tolerated = await workflow(model, { ...row.options, fetch: breakingFetch(row.kind) });
			expect(tolerated.stopReason).toBe("stop");
		});
	}

	test("workflow cached namespace setup: a credential failure fails the call without rediscovery", async () => {
		const server = backend();
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		await workflow(model);
		const before = server.wire.length;
		const result = await workflow(
			model,
			{},
			context,
			failOnce(() => true),
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("key command timed out");
		expect(server.wire.slice(before).filter(row => row.kind.startsWith("group-page"))).toEqual([]);
	});

	test("workflow runtime namespace resolution keeps a credential failure; a discovery failure is still replaced", async () => {
		const server = backend({ pages: true });
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const failed = await workflow(
			model,
			{},
			context,
			failOnce(() => true),
		);
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("key command timed out");
		expect(failed.errorMessage).not.toContain("runtime namespace resolution failed");
		const replaced = await workflow(model, { fetch: breakingFetch("group-page-2") });
		expect(replaced.stopReason).toBe("error");
		expect(replaced.errorMessage).toContain("runtime namespace resolution failed");
	});

	// A goal past the soft byte budget makes the terminal catch relabel a failure as a context overflow.
	const oversizedGoal: Context = { messages: [{ role: "user", content: "x".repeat(1_200_000), timestamp: 0 }] };

	for (const overflow of [false, true]) {
		test(`workflow terminal catch${overflow ? " with an oversized goal" : ""}: a credential failure keeps its bit and its own message`, async () => {
			const server = backend();
			const model = await configured(
				"gitlab-duo-agent",
				"claude_sonnet_4_6_vertex",
				"gitlab-duo-agent",
				server.baseUrl,
			);
			const result = await workflow(
				model,
				{ rootNamespaceId: "42" },
				overflow ? oversizedGoal : context,
				failOnce(() => server.wire.some(row => row.kind === "models")),
			);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("key command timed out");
			expect(result.errorMessage).not.toContain("prompt is too long");
			expect(AIError.is(result.errorId ?? 0, AIError.Flag.CredentialPreparation)).toBe(true);
			expect(server.wire.filter(row => row.kind === "socket")).toEqual([]);
		});
	}

	test("workflow terminal catch with an oversized goal: an unmarked failure is still reported as the goal overflow", async () => {
		const server = backend();
		const model = await configured(
			"gitlab-duo-agent",
			"claude_sonnet_4_6_vertex",
			"gitlab-duo-agent",
			server.baseUrl,
		);
		const result = await workflow(
			model,
			{
				rootNamespaceId: "42",
				webSocketFactory: () => {
					throw new Error("socket refused");
				},
			},
			oversizedGoal,
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("prompt is too long");
		expect(AIError.is(result.errorId ?? 0, AIError.Flag.CredentialPreparation)).toBe(false);
	});
});
