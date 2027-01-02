import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { AuthStorage as BrokerAuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	AUTH_BROKER_BEARER_REJECTED_HEADER,
	AUTH_BROKER_CLIENT_VERSION_HEADER,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { printableEvent } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { stringifyJsonLine, TempDir } from "@oh-my-pi/pi-utils";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { saveEnv } from "./helpers/t-coding-agen-41";

const API_SOURCE = "omp-test/auth-broker-live-session-rotation";
const PROVIDER = "live-rotation-provider";
const OLD_BEARER = "rotation-old-live-session-bearer";
const PROVIDER_MASK = "[auth_broker_token_redacted]";
/**
 * The tool's output in a JSON event or telemetry content, which masks each object in one walk: each bearer takes its
 * own alias, in the order the bearers are held in, so the longer new bearer takes the plain mask.
 */
const WALKED_TOOL_OUTPUT = "was [auth_broker_token_redacted#2], now [auth_broker_token_redacted]";
const STORE_MARKER = "[REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]";
/** The event types whose `--mode json` lines carry tool output or transcript messages. */
const PRINTED_CONTENT_EVENTS = ["tool_execution_end", "message_start", "message_end", "turn_end", "agent_end"];
const BROKER_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_TOKEN_FILE",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;

/** One request to the broker, as the broker answered it. */
interface BrokerAnswer {
	readonly path: string;
	readonly bearer: string | null;
	readonly status: number;
	/** Sent by the session's broker client, which names its version; the rotation's own probes do not. */
	readonly session: boolean;
	/** Sent after the rotation command returned. A response can complete later than one sent after it. */
	readonly sentAfterRotation: boolean;
}

describe("a live session through an auth broker bearer rotation", () => {
	let tempDir: TempDir;
	let restoreEnv: () => void;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeEach(() => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-auth-broker-live-session-");
		restoreEnv = saveEnv(BROKER_ENV);
		for (const key of BROKER_ENV) delete process.env[key];
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
		registerMockApi(API_SOURCE);
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		unregisterCustomApis(API_SOURCE);
		vi.restoreAllMocks();
		restoreEnv();
		AgentStorage.close();
		tempDir.removeSync();
	});

	/**
	 * Stops waiting with an error naming `what` when `check` is not true within 5 s. A real broker rereads its
	 * digest file on its own 500 ms timer and the session's stream reconnects over a socket, so no fake clock can
	 * drive them: the test polls for each state it needs.
	 */
	async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (!(await check())) {
			if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
			await Bun.sleep(25);
		}
	}

	it("rotates with one command: the session sends the new bearer with no failed request, the old one is refused, and neither reaches provider requests, the stored session, JSON events or telemetry", async () => {
		const agentDir = tempDir.join("agent");
		const digests = tempDir.join("bearer-digests");
		const clientFile = tempDir.join("client.json");
		const digest = (token: string) => Bun.SHA256.hash(token, "hex");

		await fs.writeFile(digests, `${digest(OLD_BEARER)}\n`, { mode: 0o600 });
		const brokerStore = await SqliteAuthCredentialStore.open(tempDir.join("broker.db"));
		await brokerStore.saveApiKey(PROVIDER, "key-before-rotation");
		const brokerStorage = new BrokerAuthStorage(brokerStore);
		await brokerStorage.credentials.reload();
		const broker = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: digests,
			disableRefresher: true,
		});
		cleanups.push(async () => {
			await broker.close();
			brokerStorage.close();
			brokerStore.close();
		});

		const realFetch = globalThis.fetch;
		const brokerOrigin = new URL(broker.url).origin;
		const answers: BrokerAnswer[] = [];
		let rotated = false;
		spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
			const sentAfterRotation = rotated;
			const response = await realFetch(input, init);
			if (url.origin === brokerOrigin) {
				answers.push({
					path: url.pathname,
					bearer: headers.get("authorization"),
					status: response.status,
					session: headers.has(AUTH_BROKER_CLIENT_VERSION_HEADER),
					sentAfterRotation,
				});
			}
			return response;
		}) as typeof fetch);
		const probe = async (token: string) => {
			const response = await realFetch(`${broker.url}/v1/snapshot`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			await response.body?.cancel();
			return response;
		};
		const openedStreams = (token: string) =>
			answers.filter(
				answer =>
					answer.session &&
					answer.path === "/v1/snapshot/stream" &&
					answer.bearer === `Bearer ${token}` &&
					answer.status === 200,
			).length;

		await fs.writeFile(clientFile, JSON.stringify({ url: broker.url, token: OLD_BEARER }), { mode: 0o600 });
		process.env.OMP_AUTH_BROKER_TOKEN_FILE = clientFile;
		const authStorage: AuthStorage = await sdk.discoverAuthStorage(agentDir);
		cleanups.push(() => authStorage.close());
		await until(() => openedStreams(OLD_BEARER) === 1, "the session's snapshot stream");

		const model = createMockModel({ provider: PROVIDER });
		model.push({ content: ["ready"] });
		model.push({
			content: [{ type: "toolCall", name: "bash", arguments: { command: "cat broker-history.log" } }],
		});
		model.push({ content: ["done"] });
		let newBearer = "";
		const execute = vi.spyOn(BashTool.prototype, "execute").mockImplementation(async () => ({
			content: [{ type: "text", text: `was ${OLD_BEARER}, now ${newBearer}` }],
		}));
		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		vi.spyOn(registry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : undefined,
		);
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(registry, "getAll").mockReturnValue([model]);
		const cwd = tempDir.join("project");
		await fs.mkdir(cwd, { recursive: true });
		const exporter = new InMemorySpanExporter();
		const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer(
			"live-rotation",
		);
		const { session } = await sdk.createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.create(cwd, tempDir.join("sessions")),
			authStorage,
			modelRegistry: registry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"bashInterceptor.enabled": false,
				"tools.commands": false,
				"task.isolation.enabled": false,
				"task.speculativeLaunch": false,
			}),
			model,
			toolNames: ["bash"],
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			telemetry: { tracer, captureMessageContent: "full" },
		});
		const live: AgentSession = session;
		cleanups.push(() => live.dispose());

		await live.prompt("before the rotation");
		expect(model.calls.map(call => call.options?.apiKey)).toEqual(["key-before-rotation"]);

		const stdout = spyOn(process.stdout, "write").mockReturnValue(true);
		try {
			await runAuthBrokerCommand({
				action: "token",
				flags: { rotate: true, bearerDigestsFile: digests, clientFile, json: true },
			});
			rotated = true;
			expect(JSON.parse(stdout.mock.calls.map(([text]) => String(text)).join(""))).toEqual({
				ok: true,
				url: broker.url,
				clientFile,
				bearerDigestsFile: digests,
			});
		} finally {
			stdout.mockRestore();
		}
		const published = (await Bun.file(clientFile).json()) as { url: string; token: string };
		newBearer = published.token;
		expect(published.url).toBe(broker.url);
		expect(newBearer).not.toBe(OLD_BEARER);
		expect((await fs.stat(clientFile)).mode & 0o777).toBe(0o600);
		expect(await Bun.file(digests).text()).toBe(`${digest(newBearer)}\n`);
		const refused = await probe(OLD_BEARER);
		expect(refused.status).toBe(401);
		expect(refused.headers.get(AUTH_BROKER_BEARER_REJECTED_HEADER)).toBe("1");
		expect((await probe(newBearer)).status).toBe(200);

		await until(() => openedStreams(newBearer) >= 1, "the session's stream to reopen with the new bearer");
		await brokerStorage.credentials.upsert("live-rotation-added", { type: "api_key", key: "key-after-rotation" });
		await until(async () => {
			await authStorage.credentials.poll();
			return (await authStorage.keys.get("live-rotation-added")) === "key-after-rotation";
		}, "the session to receive a change through its new stream");

		const printed: Array<{ readonly type: string; readonly line: string }> = [];
		const unsubscribe = live.subscribe(event => {
			printed.push({ type: event.type, line: stringifyJsonLine(printableEvent(event)) });
		});
		await live.prompt("after the rotation");
		unsubscribe();
		await live.sessionManager.flush();
		await authStorage.credentials.upsert("live-rotation-written", { type: "api_key", key: "written-after-rotation" });
		await brokerStorage.credentials.reload();
		expect(await brokerStorage.keys.get("live-rotation-written")).toBe("written-after-rotation");

		expect(execute).toHaveBeenCalledTimes(1);
		expect(model.calls.map(call => call.options?.apiKey)).toEqual([
			"key-before-rotation",
			"key-before-rotation",
			"key-before-rotation",
		]);
		const sessionAnswers = answers.filter(answer => answer.session);
		expect(sessionAnswers.filter(answer => answer.status >= 400)).toEqual([]);
		const afterRotation = sessionAnswers.filter(answer => answer.sentAfterRotation);
		expect(afterRotation.filter(answer => answer.bearer !== `Bearer ${newBearer}`)).toEqual([]);
		expect(afterRotation.map(answer => answer.path)).toContain("/v1/credential");
		expect(sessionAnswers.filter(answer => answer.bearer === `Bearer ${OLD_BEARER}`).length).toBeGreaterThan(0);

		const toolResult = model.calls[2]?.context.messages.find(message => message.role === "toolResult");
		expect(toolResult).toMatchObject({
			content: [{ type: "text", text: `was ${PROVIDER_MASK}, now ${PROVIDER_MASK}` }],
		});
		for (const { context } of model.calls) {
			const sent = JSON.stringify(context);
			expect(sent).not.toContain(OLD_BEARER);
			expect(sent).not.toContain(newBearer);
		}

		const printedContent = printed.filter(({ type }) => PRINTED_CONTENT_EVENTS.includes(type));
		expect(new Set(printedContent.map(({ type }) => type))).toEqual(new Set(PRINTED_CONTENT_EVENTS));
		for (const { line } of printedContent) {
			expect(line).not.toContain(OLD_BEARER);
			expect(line).not.toContain(newBearer);
		}
		expect(printed.find(({ type }) => type === "tool_execution_end")?.line).toContain(WALKED_TOOL_OUTPUT);

		const telemetryContent = exporter
			.getFinishedSpans()
			.flatMap(span => [span.attributes["gen_ai.input.messages"], span.attributes["gen_ai.tool.call.result"]])
			.filter(value => typeof value === "string");
		expect(telemetryContent.filter(value => value.includes(WALKED_TOOL_OUTPUT))).toHaveLength(2);
		for (const value of telemetryContent) {
			expect(value).not.toContain(OLD_BEARER);
			expect(value).not.toContain(newBearer);
		}

		const stored = await Bun.file(live.sessionFile!).text();
		expect(stored).not.toContain(OLD_BEARER);
		expect(stored).not.toContain(newBearer);
		expect(stored).toContain(`was ${STORE_MARKER}, now ${STORE_MARKER}`);
	}, 30_000);
});
