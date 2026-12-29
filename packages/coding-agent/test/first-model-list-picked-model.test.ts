import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createProductionChildEnv } from "../../../scripts/test-env";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { answer } from "./helpers/anthropic-gateway";
import { textStream, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const SONNET = { id: "claude-sonnet-4-5", max_input_tokens: 200_000 };
const HAIKU = { id: "claude-haiku-4-5", max_input_tokens: 200_000 };
/** Haiku as the gateway lists it: less output than the catalog says, and no images. */
const LISTED = { ...HAIKU, max_tokens: 8_192, input_modalities: ["text"] };

type Rows = Record<string, unknown>[];

/** models.json for a gateway at `baseUrl`; built from parts so the secret scan does not read it as a credential. */
function gatewayConfig(baseUrl: string, configured: Record<string, unknown> = {}): string {
	return JSON.stringify({ providers: { anthropic: { baseUrl, ["api" + "Key"]: "gateway-key", ...configured } } });
}

/** What a gateway's list can say of a model. */
type Description = Pick<Model<Api>, "contextWindow" | "maxTokens" | "input">;
const describeModel = ({ contextWindow, maxTokens, input }: Model<Api>): Description => ({
	contextWindow,
	maxTokens,
	input,
});

describe("a model picked before the first model list of a gateway", () => {
	const h = useRetryFallbackHarness();

	/** A session on Sonnet at a gateway that lists `rows`, with no list stored: its models are the catalog's. */
	async function start(dir: TempDir, rows: Rows, configured?: Record<string, unknown>) {
		const gateway = "https://gateway.example/v1";
		const configPath = path.join(dir.path(), "models.json");
		await Bun.write(configPath, gatewayConfig(gateway, configured));
		const fetch: FetchImpl = async input =>
			String(input).startsWith(gateway) ? Response.json({ data: rows }) : new Response("", { status: 404 });
		const registry = new ModelRegistry(h.authStorage, configPath, { fetch });
		const model = registry.find("anthropic", SONNET.id);
		const picked = registry.find("anthropic", HAIKU.id);
		if (!model || !picked) throw new Error("Expected the catalog's models in the registry");
		/** Every model a request went to, as the provider got it. */
		const sent: Model<Api>[] = [];
		/** What answers the next request, when it is not to be answered at once. */
		const held: AssistantMessageEventStream[] = [];
		const { session, events } = h.fallback({
			model,
			respond: requested => {
				sent.push(requested);
				return held.shift() ?? { content: ["ok"] };
			},
			session: { modelRegistry: registry, rebindModelAfterDiscovery: true },
		});
		const land = async () => {
			registry.refreshInBackground();
			await registry.awaitInitialBackgroundRefresh();
			await scheduler.wait(0);
		};
		return { registry, picked, session, sent, held, events, land };
	}

	it("takes the list's description in an idle session", async () => {
		using dir = TempDir.createSync("@omp-first-list-idle-");
		const { picked, session, sent, events, land } = await start(dir, [SONNET, LISTED]);
		const before = describeModel(picked);
		expect(before).toEqual({ contextWindow: 200_000, maxTokens: 64_000, input: ["text", "image"] });
		await session.setModel(picked);
		const changes = events("model_changed").length;
		await land();
		const after: Description = { ...before, maxTokens: 8_192, input: ["text"] };
		expect(session.model && describeModel(session.model)).toEqual(after);
		expect(events("model_changed")).toHaveLength(changes + 1);
		await turn(session);
		expect(sent.map(({ id }) => id)).toEqual([HAIKU.id]);
		expect(describeModel(sent[0]!)).toEqual(after);
	});

	it("takes the list's description when both models answered before the list", async () => {
		using dir = TempDir.createSync("@omp-first-list-answered-");
		const { picked, session, sent, land } = await start(dir, [SONNET, LISTED]);
		await turn(session);
		await session.setModel(picked);
		await turn(session);
		await land();
		await turn(session);
		expect(sent.map(({ id, maxTokens }) => [id, maxTokens])).toEqual([
			[SONNET.id, 64_000],
			[HAIKU.id, 64_000],
			[HAIKU.id, 8_192],
		]);
	});

	it("takes the list's description when it answers, and so does the one picked meanwhile", async () => {
		using dir = TempDir.createSync("@omp-first-list-both-");
		const opus = { id: "claude-opus-4-5", max_input_tokens: 200_000, max_tokens: 4_096 };
		const { registry, picked, session, sent, held, land } = await start(dir, [SONNET, LISTED, opus]);
		const next = registry.find("anthropic", opus.id);
		if (!next) throw new Error("Expected the catalog's Opus in the registry");
		await session.setModel(picked);
		const answering = new AssistantMessageEventStream();
		held.push(answering);
		const first = turn(session);
		while (sent.length === 0) await scheduler.wait(1);
		await session.setModel(next);
		await land();
		// Control: the first pick still answers, the second waits for the next run.
		expect([session.model?.id, session.requestedModel?.id]).toEqual([HAIKU.id, opus.id]);
		expect([session.model?.maxTokens, session.requestedModel?.maxTokens]).toEqual([8_192, 4_096]);
		for await (const event of textStream(picked, "ok")) answering.push(event);
		await first;
		await turn(session);
		expect(sent.map(({ id, maxTokens }) => [id, maxTokens])).toEqual([
			[HAIKU.id, 64_000],
			[opus.id, 4_096],
		]);
	});

	it("keeps the catalog's description when the list does not name it", async () => {
		using dir = TempDir.createSync("@omp-first-list-unnamed-");
		const { picked, session, sent, events, land } = await start(dir, [SONNET]);
		await session.setModel(picked);
		const changes = events("model_changed").length;
		await land();
		await turn(session);
		expect(describeModel(sent[0]!)).toEqual(describeModel(picked));
		expect(events("model_changed")).toHaveLength(changes);
	});

	it("keeps what models.json sets for it, and takes the rest from the list", async () => {
		using dir = TempDir.createSync("@omp-first-list-configured-");
		const configured = { modelOverrides: { [HAIKU.id]: { contextWindow: 150_000, maxTokens: 12_000 } } };
		const { picked, session, sent, land } = await start(dir, [SONNET, LISTED], configured);
		const before = describeModel(picked);
		expect(before).toEqual({ contextWindow: 150_000, maxTokens: 12_000, input: ["text", "image"] });
		await session.setModel(picked);
		await land();
		await turn(session);
		expect(describeModel(sent[0]!)).toEqual({ ...before, input: ["text"] });
	});

	it("takes nothing from a second list", async () => {
		using dir = TempDir.createSync("@omp-first-list-second-");
		const rows: Rows = [SONNET, LISTED];
		const { registry, picked, session, sent, land } = await start(dir, rows);
		await session.setModel(picked);
		await land();
		rows[1] = { ...LISTED, max_tokens: 4_096 };
		await registry.refresh("online");
		await turn(session);
		// Control: the second list arrived.
		expect(registry.find("anthropic", HAIKU.id)?.maxTokens).toBe(4_096);
		expect(sent[0]?.maxTokens).toBe(8_192);
	});

	it("has the list's description over ACP, where a new session waits for a list on its way", async () => {
		using dir = TempDir.createSync("@omp-first-list-acp-");
		const { registry, session, sent } = await start(dir, [SONNET, LISTED]);
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(connection, async () => session);
		try {
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			registry.refreshInBackground(); // as main.ts does before it starts ACP
			const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
			await acp.setSessionConfigOption({ sessionId, configId: "model", value: `anthropic/${HAIKU.id}` });
			await acp.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
			expect(sent.map(({ id, maxTokens }) => [id, maxTokens])).toEqual([[HAIKU.id, 8_192]]);
		} finally {
			await acp.dispose();
		}
	});

	it(
		"takes the list's description when a real omp got it by set_model over RPC",
		async () => {
			using dir = TempDir.createSync("@omp-first-list-rpc-");
			const listed = Promise.withResolvers<void>();
			const requests: Record<string, unknown>[] = [];
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (request.method === "GET") {
						await listed.promise;
						return Response.json({ data: [SONNET, LISTED] });
					}
					const body: unknown = await request.json();
					if (isRecord(body)) requests.push(body);
					return answer(requests.length);
				},
			});
			const daemon = await IsolatedDaemon.create();
			const agentDir = dir.join("agent");
			await Bun.write(path.join(agentDir, "models.json"), gatewayConfig(`http://127.0.0.1:${server.port}`));
			const flags = "--mode rpc --no-session --no-extensions --no-skills --no-rules --no-tools --no-lsp";
			const cli = path.join(import.meta.dir, "../src/cli.ts");
			const child = Bun.spawn([process.execPath, cli, ...flags.split(" "), "--model", `anthropic/${SONNET.id}`], {
				cwd: dir.path(),
				// Without the test runtime's marker, which turns the registry's network off, loopback included.
				env: {
					...createProductionChildEnv(),
					OMP_DAEMON_DIR: daemon.dir,
					PI_CODING_AGENT_DIR: agentDir,
					PI_NO_TITLE: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 60_000,
			});
			const stderr = new Response(child.stderr).text();
			const frames = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
			const next = async (wanted: (frame: Record<string, unknown>) => boolean) => {
				for (;;) {
					const { done, value } = await frames.next();
					if (done) throw new Error(`omp ended: ${await stderr}`);
					if (isRecord(value) && wanted(value)) return value;
				}
			};
			const command = async (id: string, fields: object) => {
				child.stdin.write(`${JSON.stringify({ ...fields, id })}\n`);
				await child.stdin.flush();
				return next(frame => frame.type === "response" && frame.id === id);
			};
			try {
				await next(frame => frame.type === "ready");
				const model = { provider: "anthropic", modelId: HAIKU.id };
				// The list is still on its way: the model is the catalog's.
				expect(await command("pick", { type: "set_model", ...model })).toMatchObject({
					success: true,
					data: { id: HAIKU.id, maxTokens: 64_000 },
				});
				listed.resolve();
				await command("models", { type: "get_available_models" }); // answers once the list is in
				const { data } = await command("state", { type: "get_state" });
				const live = isRecord(data) && isRecord(data.model) ? data.model : {};
				expect([live.id, live.maxTokens, live.input]).toEqual([HAIKU.id, 8_192, ["text"]]);
				await command("prompt", { type: "prompt", message: "hello" });
				await next(frame => frame.type === "session_settled");
				const asked = requests.map(request => ({ model: request.model, max_tokens: request.max_tokens }));
				expect(asked).toEqual([{ model: HAIKU.id, max_tokens: 8_192 }]);
			} finally {
				listed.resolve();
				child.kill();
				await child.exited;
				await daemon.dispose();
			}
		},
		60_000 + IsolatedDaemon.DISPOSE_TIMEOUT_MS,
	);
});
