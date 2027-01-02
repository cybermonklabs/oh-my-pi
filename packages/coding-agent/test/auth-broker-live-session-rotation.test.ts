import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { AuthStorage as BrokerAuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { AUTH_BROKER_BEARER_REJECTED_HEADER, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { TempDir } from "@oh-my-pi/pi-utils";
import { saveEnv } from "./helpers/t-coding-agen-41";

const API_SOURCE = "omp-test/auth-broker-live-session-rotation";
const PROVIDER = "live-rotation-provider";
const OLD_BEARER = "rotation-old-live-session-bearer";
const NEW_BEARER = "rotation-new-live-session-bearer";
const PROVIDER_MASK = "[auth_broker_token_redacted]";
const STORE_MARKER = "[REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]";
const BROKER_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_TOKEN_FILE",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;

/** One request the session's broker client made, as the broker answered it. */
interface BrokerAnswer {
	readonly path: string;
	readonly bearer: string | null;
	readonly status: number;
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

	it("sends the new bearer, is refused the old one, and keeps both out of provider requests and the stored session", async () => {
		const agentDir = tempDir.join("agent");
		const digests = tempDir.join("bearer-digests");
		const clientFile = tempDir.join("client.json");
		const publishDigests = async (...tokens: string[]) => {
			await Bun.write(`${digests}.new`, tokens.map(token => Bun.SHA256.hash(token, "hex")).join("\n"));
			await fs.rename(`${digests}.new`, digests);
		};
		const publishClient = async (url: string, token: string) => {
			await fs.writeFile(`${clientFile}.new`, JSON.stringify({ url, token }), { mode: 0o600 });
			await fs.rename(`${clientFile}.new`, clientFile);
		};

		await publishDigests(OLD_BEARER);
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
		spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const response = await realFetch(input, init);
			if (url.origin === brokerOrigin) {
				answers.push({
					path: url.pathname,
					bearer: new Headers(init?.headers).get("authorization"),
					status: response.status,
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
					answer.path === "/v1/snapshot/stream" && answer.bearer === `Bearer ${token}` && answer.status === 200,
			).length;

		await publishClient(broker.url, OLD_BEARER);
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
		const execute = vi
			.spyOn(BashTool.prototype, "execute")
			.mockResolvedValue({ content: [{ type: "text", text: `was ${OLD_BEARER}, now ${NEW_BEARER}` }] });
		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		vi.spyOn(registry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : undefined,
		);
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(registry, "getAll").mockReturnValue([model]);
		const cwd = tempDir.join("project");
		await fs.mkdir(cwd, { recursive: true });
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
		});
		const live: AgentSession = session;
		cleanups.push(() => live.dispose());

		await live.prompt("before the rotation");
		expect(model.calls.map(call => call.options?.apiKey)).toEqual(["key-before-rotation"]);

		await publishDigests(OLD_BEARER, NEW_BEARER);
		await until(async () => (await probe(NEW_BEARER)).status === 200, "the broker to accept the new bearer");
		await publishClient(broker.url, NEW_BEARER);
		const switchedAt = answers.length;
		await publishDigests(NEW_BEARER);
		await until(async () => (await probe(OLD_BEARER)).status === 401, "the broker to retire the old bearer");
		const refused = await probe(OLD_BEARER);
		expect(refused.status).toBe(401);
		expect(refused.headers.get(AUTH_BROKER_BEARER_REJECTED_HEADER)).toBe("1");

		await until(() => openedStreams(NEW_BEARER) >= 1, "the session's stream to reopen with the new bearer");
		await brokerStorage.credentials.upsert("live-rotation-added", { type: "api_key", key: "key-after-rotation" });
		await until(async () => {
			await authStorage.credentials.poll();
			return (await authStorage.keys.get("live-rotation-added")) === "key-after-rotation";
		}, "the session to receive a change through its new stream");

		await live.prompt("after the rotation");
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
		const afterSwitch = answers.slice(switchedAt);
		expect(afterSwitch.filter(answer => answer.bearer !== `Bearer ${NEW_BEARER}` || answer.status >= 400)).toEqual(
			[],
		);
		expect(afterSwitch.map(answer => answer.path)).toEqual(
			expect.arrayContaining(["/v1/snapshot/stream", "/v1/credential"]),
		);

		const toolResult = model.calls[2]?.context.messages.find(message => message.role === "toolResult");
		expect(toolResult).toMatchObject({
			content: [{ type: "text", text: `was ${PROVIDER_MASK}, now ${PROVIDER_MASK}` }],
		});
		for (const { context } of model.calls) {
			const sent = JSON.stringify(context);
			expect(sent).not.toContain(OLD_BEARER);
			expect(sent).not.toContain(NEW_BEARER);
		}

		const stored = await Bun.file(live.sessionFile!).text();
		expect(stored).not.toContain(OLD_BEARER);
		expect(stored).not.toContain(NEW_BEARER);
		expect(stored).toContain(`was ${STORE_MARKER}, now ${STORE_MARKER}`);
	}, 30_000);
});
