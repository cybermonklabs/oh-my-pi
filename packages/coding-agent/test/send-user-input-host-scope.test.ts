/**
 * `listUserInputBuiltinCommands()` answers for the session whose extension calls it: a bridge extension that reads
 * it in its factory, in a command, or in a subagent's session gets the marks its own `pi.sendUserInput` relay
 * answers by, in the real `omp --mode rpc` process and in `omp acp`'s own session factory.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { listUserInputBuiltinCommands } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import type { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { awaitJsonlRecords, readJsonlRecords } from "./helpers/jsonl-records";

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts");
const SRC = path.resolve(import.meta.dir, "../src");

/** One input per host-feature built-in. */
const HOST_FEATURE_INPUTS: Record<string, string> = {
	goal: "/goal show",
	"guided-goal": "/guided-goal ship the release",
	loop: "/loop off",
	plan: "/plan off",
	live: "/live status",
};

type Marks = Record<string, boolean>;

/** The host-feature built-ins' `terminalOnly` marks where the caller reads them. */
function hostFeatureMarks(): Marks {
	return Object.fromEntries(
		listUserInputBuiltinCommands()
			.filter(command => command.name in HOST_FEATURE_INPUTS)
			.map(command => [command.name, command.terminalOnly]),
	);
}

/** Whether `pi.sendUserInput` answers each host-feature built-in terminal-only. */
async function relayRefusals(pi: ExtensionAPI): Promise<Marks> {
	const refused: Marks = {};
	for (const [name, text] of Object.entries(HOST_FEATURE_INPUTS)) {
		refused[name] = (await pi.sendUserInput(text)).handled === "terminal-only";
	}
	return refused;
}

/**
 * An extension that records its factory-time marks, the marks its `pi.events` listener reads for an event its factory
 * emits, and the marks and relay answers of each `/bridge-check`. It leaves out `/guided-goal`, whose relay, where it
 * runs, starts a model turn the CLI cannot answer offline.
 */
const BRIDGE_EXTENSION = `
import * as fs from "node:fs";
import * as path from "node:path";
import { listUserInputBuiltinCommands } from ${JSON.stringify(path.join(SRC, "extensibility/extensions/send-user-input-handler.ts"))};
const { "guided-goal": _guided, ...INPUTS } = ${JSON.stringify(HOST_FEATURE_INPUTS)};
const marks = () => Object.fromEntries(
	listUserInputBuiltinCommands().filter(command => command.name in INPUTS).map(command => [command.name, command.terminalOnly]),
);
const record = value => fs.appendFileSync(path.join(process.cwd(), "bridge-results.jsonl"), JSON.stringify(value) + "\\n");
export default function bridge(pi) {
	record({ at: "factory", listed: marks() });
	const token = crypto.randomUUID();
	pi.events.on("bridge-ready", data => {
		if (data === token) record({ at: "listener", listed: marks() });
	});
	pi.events.emit("bridge-ready", token);
	pi.registerCommand("bridge-check", {
		handler: async () => {
			const listed = marks();
			const refused = {};
			for (const [name, text] of Object.entries(INPUTS)) {
				refused[name] = (await pi.sendUserInput(text)).handled === "terminal-only";
			}
			record({ at: "command", listed, refused });
		},
	});
}
`;

interface BridgeRecord {
	at: "factory" | "listener" | "command";
	listed: Marks;
	refused?: Marks;
}

type Frame = Record<string, unknown>;

/** Runs `omp --mode rpc` (`--no-ui` when `headless`) with the bridge extension, isolated under `temp`. */
function spawnRpc(temp: TempDir, extensionPath: string, headless: boolean) {
	return Bun.spawn(
		[
			process.execPath,
			CLI,
			"--trusted-extension",
			extensionPath,
			"--mode",
			"rpc",
			...(headless ? ["--no-ui"] : []),
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{
			cwd: temp.path(),
			env: {
				PATH: Bun.env.PATH,
				HOME: temp.join("home"),
				PI_CODING_AGENT_DIR: temp.join("agent"),
				XDG_CONFIG_HOME: temp.join("config"),
				XDG_DATA_HOME: temp.join("data"),
				XDG_CACHE_HOME: temp.join("cache"),
				CI: "true",
				PI_NO_TITLE: "1",
				PI_TEST_RUNTIME: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 40_000,
		},
	);
}

/**
 * Sends each RPC command once the previous one is answered; then, as the extension writes its records after the
 * prompt's response, waits until `until(records, before)` holds, `before` being the records when the command went out.
 */
async function driveRpc(
	temp: TempDir,
	headless: boolean,
	steps: Array<{ command: Frame; until?: (records: BridgeRecord[], before: BridgeRecord[]) => boolean }>,
): Promise<BridgeRecord[]> {
	const extensionPath = temp.join("bridge.ts");
	const resultsPath = temp.join("bridge-results.jsonl");
	await Bun.write(extensionPath, BRIDGE_EXTENSION);
	await fs.mkdir(temp.join("agent"), { recursive: true });
	await Bun.write(temp.join("agent", "config.yml"), JSON.stringify({ task: { crossInstance: false } }));
	const child = spawnRpc(temp, extensionPath, headless);
	const stderr = new Response(child.stderr).text();
	const waiters = new Map<string, PromiseWithResolvers<Frame>>();
	const reader = (async () => {
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (isRecord(frame) && frame.type === "response") waiters.get(String(frame.id))?.resolve(frame);
		}
		const error = new Error(`RPC child stdout ended: ${await stderr}`);
		for (const waiter of waiters.values()) waiter.reject(error);
	})();
	try {
		for (const [index, step] of steps.entries()) {
			const id = `s${index}`;
			const waiter = Promise.withResolvers<Frame>();
			waiters.set(id, waiter);
			const before = await readJsonlRecords<BridgeRecord>(resultsPath);
			child.stdin.write(`${JSON.stringify({ ...step.command, id })}\n`);
			await child.stdin.flush();
			const response = await waiter.promise;
			if (response.success !== true) {
				throw new Error(`RPC ${JSON.stringify(step.command)} failed: ${JSON.stringify(response)}`);
			}
			const until = step.until;
			if (until) await awaitJsonlRecords<BridgeRecord>(resultsPath, records => until(records, before));
		}
		return await readJsonlRecords<BridgeRecord>(resultsPath);
	} finally {
		child.stdin.end();
		child.kill();
		await child.exited;
		await reader;
	}
}

describe("listUserInputBuiltinCommands in `omp --mode rpc`", () => {
	it.each([false, true])(
		"gives the extension's factory and its pi.events listener, before and after new_session and /reload, the marks its relay answers by (--no-ui: %p)",
		async headless => {
			await using temp = await TempDir.create("send-user-input-host-scope-rpc-");
			const count = (records: BridgeRecord[], at: BridgeRecord["at"]) =>
				records.filter(record => record.at === at).length;
			const checked = (records: BridgeRecord[], before: BridgeRecord[]) =>
				count(records, "command") > count(before, "command");
			const records = await driveRpc(temp, headless, [
				{ command: { type: "prompt", message: "/bridge-check" }, until: checked },
				{ command: { type: "new_session" } },
				{ command: { type: "prompt", message: "/bridge-check" }, until: checked },
				{
					command: { type: "prompt", message: "/reload" },
					until: (records, before) => count(records, "factory") > count(before, "factory"),
				},
				{ command: { type: "prompt", message: "/bridge-check" }, until: checked },
			]);

			const checks = records.filter(record => record.at === "command");
			const relay = checks[0]!.refused!;
			expect(relay).toMatchObject({ loop: true, plan: headless, live: false });
			expect(checks.map(record => [record.listed, record.refused])).toEqual(checks.map(() => [relay, relay]));
			const factoryReads = records.filter(record => record.at === "factory");
			const listenerReads = records.filter(record => record.at === "listener");
			expect(factoryReads.length).toBeGreaterThan(1);
			expect(listenerReads.length).toBe(factoryReads.length);
			expect([...factoryReads, ...listenerReads].map(record => record.listed)).toEqual(
				[...factoryReads, ...listenerReads].map(() => relay),
			);
		},
		60_000,
	);
});

describe("listUserInputBuiltinCommands in `omp acp`", () => {
	const teardowns: Array<() => Promise<void>> = [];
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const teardown of teardowns.splice(0)) await teardown();
		for (const session of sessions.splice(0)) {
			if (!session.isDisposed) await session.dispose();
		}
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** A bridge extension: its API and the marks its factory read. */
	function bridgeExtension(): { factory: ExtensionFactory; api: () => ExtensionAPI; factoryMarks: Marks[] } {
		let api: ExtensionAPI | undefined;
		const factoryMarks: Marks[] = [];
		return {
			factory: pi => {
				api = pi;
				factoryMarks.push(hostFeatureMarks());
			},
			api: () => {
				if (!api) throw new Error("bridge extension factory did not run");
				return api;
			},
			factoryMarks,
		};
	}

	/** Extension code of `session` reading the marks and sending each input through `pi`. */
	async function check(session: AgentSession, pi: ExtensionAPI): Promise<{ listed: Marks; refused: Marks }> {
		const runner = session.extensionRunner;
		if (!runner) throw new Error("expected an extension runner");
		return runner.runScoped(async () => ({ listed: hostFeatureMarks(), refused: await relayRefusals(pi) }));
	}

	/**
	 * Opens one session through `omp acp`'s own factory ({@link createAcpSessionFactory}) over an in-process
	 * connection, with a bridge extension; `openSubagent` opens a second session wired as the task executor wires a
	 * subagent's, with a bridge extension of its own.
	 */
	async function openAcpSession(temp: TempDir) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
		const settings = Settings.isolated({ "compaction.enabled": false });
		const bridge = bridgeExtension();
		const opened: AgentSession[] = [];
		const sessionOptions = {
			agentDir: temp.path(),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		};
		const createSession = createAcpSessionFactory({
			baseOptions: { ...sessionOptions, extensions: [bridge.factory] },
			settings,
			sessionDir: temp.join("sessions"),
			authStorage,
			modelRegistry,
			parsedArgs: { invalidFlagValues: [] },
			rawArgs: [],
			createSession: async createOptions => {
				const created = await createAgentSession(createOptions);
				sessions.push(created.session);
				opened.push(created.session);
				return created;
			},
		});
		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const client = new ClientSideConnection(() => ({}) as Client, {
			writable: clientToAgent.writable,
			readable: agentToClient.readable,
		});
		let acp: AcpAgent | undefined;
		const server = createAcpConnection(
			{ writable: agentToClient.writable, readable: clientToAgent.readable },
			createSession,
			undefined,
			created => {
				acp = created;
			},
		);
		teardowns.push(async () => {
			await acp?.dispose();
			await Promise.allSettled([clientToAgent.writable.close(), agentToClient.writable.close()]);
			await Promise.allSettled([client.closed, server.closed]);
			authStorage.close();
		});
		await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
		await client.newSession({ cwd: temp.path(), mcpServers: [] });
		const [session] = opened;
		if (!session) throw new Error("Expected the ACP session factory to open a session");
		return {
			session,
			bridge,
			openSubagent: async () => {
				const childBridge = bridgeExtension();
				const { session: child } = await createAgentSession({
					...sessionOptions,
					cwd: temp.path(),
					sessionManager: SessionManager.inMemory(temp.path()),
					authStorage,
					modelRegistry,
					settings: await settings.cloneForCwd(temp.path()),
					extensions: [childBridge.factory],
				});
				sessions.push(child);
				await initializeExtensions(child, {
					reportSendError: (_action, error) => {
						throw error;
					},
					reportRuntimeError: error => {
						throw new Error(error.error);
					},
				});
				return { session: child, bridge: childBridge };
			},
		};
	}

	const ACP_RELAY = { goal: true, "guided-goal": true, loop: true, plan: false, live: true };
	const ALL_REFUSED = { goal: true, "guided-goal": true, loop: true, plan: true, live: true };

	it("gives a session's extension, from its factory on, the marks ACP's relay answers by", async () => {
		await using temp = await TempDir.create("send-user-input-host-scope-acp-");
		const { session, bridge } = await openAcpSession(temp);

		expect(await check(session, bridge.api())).toEqual({ listed: ACP_RELAY, refused: ACP_RELAY });
		expect(bridge.factoryMarks).toEqual([ACP_RELAY]);
	}, 30_000);

	it("gives a subagent's extension in an ACP process the marks of its own relay, which runs no host feature", async () => {
		await using temp = await TempDir.create("send-user-input-host-scope-acp-child-");
		const acp = await openAcpSession(temp);
		const child = await acp.openSubagent();

		expect(await check(child.session, child.bridge.api())).toEqual({ listed: ALL_REFUSED, refused: ALL_REFUSED });
		expect(child.bridge.factoryMarks).toEqual([ALL_REFUSED]);
		expect((await check(acp.session, acp.bridge.api())).listed).toEqual(ACP_RELAY);
	}, 30_000);
});
