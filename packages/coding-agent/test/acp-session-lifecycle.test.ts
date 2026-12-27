/**
 * What an ACP client gets when it reopens a stored session, asks for a shorter one, or runs a plugin
 * that fails. Sessions come from the factory `omp acp` uses and are stored on disk, because where a
 * session reopens, what its plugins hear and what a damaged file answers are all decided there.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Api } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { getAgentDir, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, PromptResponse, RequestError, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const API: Api = "test-acp-session-lifecycle";
const PROVIDER = "lifecycle";

/** A request the model got: which model, and the conversation it was sent. */
interface ModelRequest {
	model: string;
	text: string;
}

/** What a plugin saw in one session event, and whether it could write to the session there. */
interface Heard {
	event: string;
	session: string;
	cwd: string;
	wrote: boolean;
}

interface Host {
	agent: AcpAgent;
	/** Sessions the agent asked its factory for. */
	created(): number;
	/** Methods of the notifications the client received. */
	notified: string[];
	prompt(sessionId: string, text: string): Promise<PromptResponse>;
}

interface World {
	dirA: string;
	dirB: string;
	requests: ModelRequest[];
	/** Answers a model request, with text or by calling a tool; `answer` by default. */
	respond: (text: string) => string | { callTool: string } | Promise<string>;
	/** Starts an agent over the same stored sessions, as a new `omp acp` process does. */
	start(options?: { plugin?: (pi: ExtensionAPI) => void; pluginPaths?: string[]; sessionDir?: string }): Host;
	/** The file that holds the session. */
	fileOf(sessionId: string): Promise<string>;
	join(...parts: string[]): string;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createWorld(config = ""): Promise<World> {
	const temp = await TempDir.create("@acp-session-lifecycle-");
	const previousAgentDir = getAgentDir();
	const agentDir = temp.join("agent");
	const dirA = temp.join("dir-a");
	const dirB = temp.join("dir-b");
	await Promise.all([dirA, dirB].map(dir => fs.mkdir(dir, { recursive: true })));
	await Bun.write(temp.join("agent", "config.yml"), config);
	setAgentDir(agentDir);

	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
	const requests: ModelRequest[] = [];
	const world: World = {
		dirA,
		dirB,
		requests,
		respond: () => "answer",
		start: ({ plugin, pluginPaths, sessionDir } = {}) => {
			let created = 0;
			const factory = createAcpSessionFactory({
				baseOptions: {
					agentDir,
					model: modelRegistry.find(PROVIDER, "model-a"),
					disableExtensionDiscovery: true,
					extensions: plugin ? [plugin] : [],
					additionalExtensionPaths: pluginPaths,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					rules: [],
					enableLsp: false,
					skipPythonPreflight: true,
				},
				settings,
				sessionDir,
				authStorage,
				modelRegistry,
				parsedArgs: { invalidFlagValues: [] },
				rawArgs: [],
				createSession: createAgentSession,
			});
			const notified: string[] = [];
			const connection = {
				sessionUpdate: async () => void notified.push("session/update"),
				extNotification: async (method: string) => void notified.push(method),
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const agent = new AcpAgent(connection, async (cwd, options) => {
				created++;
				return await factory(cwd, options);
			});
			cleanups.push(() => agent.dispose());
			return {
				agent,
				created: () => created,
				notified,
				prompt: (sessionId, text) =>
					withTimeout(
						agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
						10_000,
						`session/prompt "${text}" was never answered`,
					),
			};
		},
		fileOf: async sessionId => {
			const files = await findSessionFiles(sessionId);
			expect(files).toHaveLength(1);
			return files[0];
		},
		join: (...parts) => temp.join(...parts),
	};
	const model = {
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1024,
	};
	modelRegistry.registerProvider(PROVIDER, {
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "test-key",
		api: API,
		models: [
			{ ...model, id: "model-a", name: "Model A" },
			{ ...model, id: "model-b", name: "Model B" },
		],
		streamSimple: (requested, context, options) => {
			const text = JSON.stringify(context.messages);
			requests.push({ model: requested.id, text });
			const stream = new AssistantMessageEventStream();
			const answer = (reply: string) => ({
				...createAssistantMessage(reply),
				api: API,
				provider: PROVIDER,
				model: requested.id,
			});
			options?.signal?.addEventListener("abort", () => {
				const error = { ...answer(""), stopReason: "aborted" as const, errorMessage: "Request was aborted" };
				stream.push({ type: "error", reason: "aborted", error });
			});
			void (async () => {
				const reply = await world.respond(text);
				if (typeof reply !== "string") {
					const call = { type: "toolCall" as const, id: "call-1", name: reply.callTool, arguments: {} };
					const message = { ...answer(""), content: [call], stopReason: "toolUse" as const };
					stream.push({ type: "start", partial: message });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
					stream.push({ type: "done", reason: "toolUse", message });
					return;
				}
				const message = answer(reply);
				stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: message });
				stream.push({ type: "done", reason: "stop", message });
			})();
			return stream;
		},
	});
	const settings = await Settings.loadIsolated({ cwd: dirA, agentDir });
	const releaseEffects = bindEffects(settings);
	cleanups.push(async () => {
		releaseEffects();
		settings.cancelPendingSaves();
		AgentStorage.close();
		closeSessionIndex();
		authStorage.close();
		setAgentDir(previousAgentDir);
		await temp.remove();
	});
	return world;
}

/** A plugin that notes each session event, and tries to write its claim into the session in each one. */
function recorder(heard: Heard[]): (pi: ExtensionAPI) => void {
	return pi => {
		const note = (event: string, ctx: ExtensionContext): void => {
			let wrote = true;
			try {
				pi.appendEntry("claim", { heard: heard.length });
			} catch {
				wrote = false;
			}
			heard.push({ event, session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, wrote });
		};
		pi.on("session_before_switch", (event, ctx) => note(event.type, ctx));
		pi.on("session_switch", (event, ctx) => note(event.type, ctx));
		pi.on("session_start", (event, ctx) => note(event.type, ctx));
		pi.on("session_shutdown", (event, ctx) => note(event.type, ctx));
	};
}

/** A session stored in `dirA` with one answered prompt, whose agent has exited. */
async function storeSession(world: World): Promise<string> {
	const host = world.start();
	const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
	await host.prompt(sessionId, "first life");
	await host.agent.dispose();
	return sessionId;
}

function currentModel(response: { configOptions?: SessionConfigOption[] | null }): unknown {
	const option = response.configOptions?.find(candidate => candidate.id === "model");
	return option?.type === "select" ? option.currentValue : undefined;
}

async function refusal(answer: Promise<unknown>): Promise<RequestError | undefined> {
	return await answer.then(
		() => undefined,
		(error: RequestError) => error,
	);
}

describe("reopening a stored session", () => {
	it("starts a plugin once, in the stored session, where its writes land", async () => {
		// A plugin keeps its claim on the session as an entry it writes at `session_start`. When the
		// load reached it as a switch in a runtime that was not ready, the write threw and the claim
		// did not survive a restart.
		const world = await createWorld();
		const sessionId = await storeSession(world);

		const heard: Heard[] = [];
		const host = world.start({ plugin: recorder(heard) });
		await host.agent.loadSession({ sessionId, cwd: world.dirA, mcpServers: [] });
		expect(heard).toEqual([{ event: "session_start", session: sessionId, cwd: world.dirA, wrote: true }]);

		await host.agent.dispose();
		const stored = Bun.JSONL.parse(await Bun.file(await world.fileOf(sessionId)).text()) as Array<
			Record<string, unknown>
		>;
		expect(stored).toContainEqual(expect.objectContaining({ customType: "claim", data: { heard: 0 } }));
	});

	it("works in the directory and under the model the request names", async () => {
		// An agent started again on another machine gets another directory than its session was stored
		// in. The load failed as "cancelled" there, and the saved model overrode the one its host chose.
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const file = await world.fileOf(sessionId);

		const heard: Heard[] = [];
		const elsewhere = world.start({ plugin: recorder(heard) });
		const resumed = await elsewhere.agent.resumeSession({
			sessionId,
			cwd: world.dirB,
			mcpServers: [],
			_meta: { omp: { model: `${PROVIDER}/model-b` } },
		});
		expect(heard).toEqual([{ event: "session_start", session: sessionId, cwd: world.dirB, wrote: true }]);
		expect(currentModel(resumed)).toBe(`${PROVIDER}/model-b`);
		await elsewhere.prompt(sessionId, "second life");
		const request = world.requests.find(({ text }) => text.includes("second life"));
		expect(request?.model).toBe("model-b");
		expect(request?.text).toContain("first life");
		await elsewhere.agent.dispose();

		// The file stays with the directory it was recorded in, so that one can still reopen it; the
		// model chosen above is now the saved one, and wins over the agent's default.
		expect(await world.fileOf(sessionId)).toBe(file);
		const home = world.start({ plugin: recorder(heard) });
		const reloaded = await home.agent.loadSession({ sessionId, cwd: world.dirA, mcpServers: [] });
		expect(heard.at(-1)).toMatchObject({ event: "session_start", cwd: world.dirA });
		expect(currentModel(reloaded)).toBe(`${PROVIDER}/model-b`);
	});

	it("applies the model a request names to a session that is already open", async () => {
		const world = await createWorld();
		const host = world.start();
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		const resumed = await host.agent.resumeSession({
			sessionId,
			cwd: world.dirA,
			mcpServers: [],
			_meta: { omp: { model: `${PROVIDER}/model-b` } },
		});
		expect(currentModel(resumed)).toBe(`${PROVIDER}/model-b`);
	});

	it("refuses a model it does not have, rather than reopen under another", async () => {
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const host = world.start();
		const reopen = (model: unknown) =>
			host.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [], _meta: { omp: { model } } });

		expect((await refusal(reopen(`${PROVIDER}/model-z`)))?.code).toBe(-32602);
		expect((await refusal(reopen(7)))?.code).toBe(-32602);
		expect(currentModel(await reopen(`${PROVIDER}/model-a`))).toBe(`${PROVIDER}/model-a`);
	});

	it("names a saved model that is gone, and opens the session under another one", async () => {
		// Answered as unreadable, the session of an agent whose model was withdrawn would be given up while it is whole.
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const file = await world.fileOf(sessionId);
		await Bun.write(file, (await Bun.file(file).text()).replaceAll("model-a", "model-gone"));
		const host = world.start();
		const reopen = { sessionId, cwd: world.dirA, mcpServers: [] };

		expect(await refusal(host.agent.resumeSession(reopen))).toMatchObject({
			code: -32603,
			data: { reason: "model_unavailable", model: `${PROVIDER}/model-gone` },
		});

		await host.agent.resumeSession({ ...reopen, _meta: { omp: { model: `${PROVIDER}/model-b` } } });
		await host.prompt(sessionId, "second life");
		expect(world.requests.at(-1)).toMatchObject({ model: "model-b", text: expect.stringContaining("first life") });
	});

	it("says a session it does not hold is unknown, whichever request names it, and opens none in its place", async () => {
		// A client that works from a recorded ID must tell "gone" from any other failure.
		const world = await createWorld();
		const { agent, created } = world.start();
		const sessionId = Bun.randomUUIDv7();
		const reopen = { sessionId, cwd: world.dirA, mcpServers: [] };
		const requests: Array<[method: string, answer: Promise<unknown>]> = [
			["session/load", agent.loadSession(reopen)],
			["session/resume", agent.resumeSession(reopen)],
			["session/fork", agent.unstable_forkSession(reopen)],
			["session/prompt", agent.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] })],
			["session/set_mode", agent.setSessionMode({ sessionId, modeId: "default" })],
			["session/set_config_option", agent.setSessionConfigOption({ sessionId, configId: "mode", value: "default" })],
			["_omp/session/compact", agent.extMethod("_omp/session/compact", { sessionId })],
			["_omp/session/handoff", agent.extMethod("_omp/session/handoff", { sessionId })],
		];
		const answers = await Promise.all(
			requests.map(async ([method, answer]) => {
				const error = await refusal(answer);
				return { method, code: error?.code, data: error?.data };
			}),
		);
		expect(answers).toEqual(
			requests.map(([method]) => ({ method, code: -32002, data: { uri: sessionId, reason: "unknown_session" } })),
		);
		expect(created()).toBe(0);
	});

	it("still opens a transcript whose last record was cut off", async () => {
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const file = await world.fileOf(sessionId);
		const content = await Bun.file(file).text();
		await Bun.write(file, content.slice(0, -20));

		const host = world.start();
		await host.agent.resumeSession({ sessionId, cwd: world.dirA, mcpServers: [] });
		await host.prompt(sessionId, "second life");
		expect(world.requests.find(({ text }) => text.includes("second life"))?.text).toContain("first life");
	});

	// Read as "unknown", either file sends the client to start a new session under an ID that is
	// taken; opened as an empty session, the second one loses its ID as well.
	it.each([
		["inside its header", (content: string) => content.slice(0, content.indexOf('"cwd"') + 8)],
		["down to nothing", () => ""],
	])("says a transcript cut %s is unreadable, and leaves it as it is", async (_where, cut) => {
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const file = await world.fileOf(sessionId);
		const damaged = cut(await Bun.file(file).text());
		await Bun.write(file, damaged);

		const host = world.start();
		const refused = await refusal(host.agent.loadSession({ sessionId, cwd: world.dirA, mcpServers: [] }));
		expect(refused).toMatchObject({ code: -32603, data: { reason: "session_unreadable" } });
		expect(refused?.message).toContain("header is missing or malformed");
		expect(await Bun.file(file).text()).toBe(damaged);
	});

	it("does not call a session unknown when a fork finds its file emptied", async () => {
		// A client that reads "unknown" gives the conversation up, while its file and its ID are still there.
		const world = await createWorld();
		const sessionId = await storeSession(world);
		await Bun.write(await world.fileOf(sessionId), "");
		const { agent } = world.start();
		const refused = await refusal(agent.unstable_forkSession({ sessionId, cwd: world.dirA, mcpServers: [] }));
		expect(refused).toMatchObject({ code: -32603, data: { reason: "session_unreadable" } });
	});
});

describe("opening a session under an ID the client chose", () => {
	const CHOSEN = "019ea530-5e55-7000-8000-00000000ac01";
	const chosen = (sessionId: unknown) => ({ mcpServers: [], _meta: { omp: { sessionId } } });

	it("has that ID when its plugins start, and is resumed by it after a restart", async () => {
		// A host that registers the ID before it starts the agent has its plugins refused under any other.
		const world = await createWorld();
		const heard: Heard[] = [];
		const host = world.start({ plugin: recorder(heard) });
		const opened = await host.agent.newSession({ cwd: world.dirA, ...chosen(CHOSEN) });
		expect(opened.sessionId).toBe(CHOSEN);
		expect(heard).toEqual([{ event: "session_start", session: CHOSEN, cwd: world.dirA, wrote: true }]);
		await host.prompt(CHOSEN, "remember the word PELICAN");
		await host.agent.dispose();

		const next = world.start();
		await next.agent.resumeSession({ sessionId: CHOSEN, cwd: world.dirA, mcpServers: [] });
		await next.prompt(CHOSEN, "which word?");
		expect(world.requests.at(-1)?.text).toContain("PELICAN");
	});

	it("is refused when a stored session has the ID, and that session is left as it was", async () => {
		// Opening a second one would split the conversation, and a resume by the ID could then find either.
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const file = await world.fileOf(sessionId);
		const before = await Bun.file(file).text();
		const host = world.start();
		const error = await refusal(host.agent.newSession({ cwd: world.dirB, ...chosen(sessionId) }));
		expect(error).toMatchObject({ code: -32602, data: { reason: "session_exists" } });
		expect(await world.fileOf(sessionId)).toBe(file);
		expect(await Bun.file(file).text()).toBe(before);
	});

	it("is refused as unreadable when the ID names a stored session that is damaged", async () => {
		// The listing skips a damaged file, so the ID looks free while its conversation is still on disk.
		const world = await createWorld();
		const sessionId = await storeSession(world);
		const file = await world.fileOf(sessionId);
		await Bun.write(file, (await Bun.file(file).text()).slice(0, 40));
		const host = world.start();
		const error = await refusal(host.agent.newSession({ cwd: world.dirA, ...chosen(sessionId) }));
		expect(error).toMatchObject({ code: -32603, data: { reason: "session_unreadable" } });
		expect(await findSessionFiles(sessionId)).toEqual([file]);
	});

	it("opens one session when two requests for the same ID are in flight", async () => {
		// A client that asks again before the first answer would otherwise leave two files under one ID.
		const world = await createWorld();
		const host = world.start();
		const answers = await Promise.allSettled(
			[1, 2].map(() => host.agent.newSession({ cwd: world.dirA, ...chosen(CHOSEN) })),
		);
		const refused = answers.flatMap(answer => (answer.status === "rejected" ? [answer.reason] : []));
		expect(refused).toHaveLength(1);
		expect(refused[0]).toMatchObject({ code: -32602, data: { reason: "session_exists" } });
		expect(await findSessionFiles(CHOSEN)).toHaveLength(1);
		expect((await host.prompt(CHOSEN, "still works")).stopReason).toBe("end_turn");
	});

	it("is refused when omp stores its sessions in a directory that a resume does not search", async () => {
		// Accepted, each restart would open another empty session under the ID, and none could be resumed by it.
		const world = await createWorld();
		const sessionDir = world.join("custom");
		const host = world.start({ sessionDir });
		const error = await refusal(host.agent.newSession({ cwd: world.dirA, ...chosen(CHOSEN) }));
		expect(error?.code).toBe(-32602);
		expect(error?.message).toContain("--session-dir");
		expect(await fs.readdir(sessionDir).catch(() => [])).toEqual([]);
		// Without an ID the directory works as before.
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		expect((await host.prompt(sessionId, "hello")).stopReason).toBe("end_turn");
	});

	it("is refused while another process has the ID, and nothing is stored under it", async () => {
		// After a restart the old agent can still be alive: two that write one session would each lose the other's turns.
		const world = await createWorld();
		const storage = path.resolve(import.meta.dir, "../src/session/session-storage.ts");
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { tryAcquireSessionLease } from ${JSON.stringify(storage)};
				console.log(tryAcquireSessionLease("${CHOSEN}") ? "held" : "refused");
				await Bun.stdin.text();`,
			],
			// Named, so that the child gets the directory of the session locks, which this process set after it started.
			{ env: { ...process.env }, stdin: "pipe", stdout: "pipe" },
		);
		try {
			const { value } = await holder.stdout.getReader().read();
			expect(new TextDecoder().decode(value).trim()).toBe("held");
			const host = world.start();
			const error = await refusal(host.agent.newSession({ cwd: world.dirA, ...chosen(CHOSEN) }));
			expect(error).toMatchObject({ code: -32603, data: { reason: "session_open_elsewhere" } });
			expect(await findSessionFiles(CHOSEN)).toEqual([]);
		} finally {
			holder.kill();
			await holder.exited;
		}
	});

	it.each([
		["a number", 7],
		["a path", "../../outside"],
		["an upper-case UUID", CHOSEN.toUpperCase()],
		["an empty string", ""],
		["null", null],
	])("refuses %s as an ID and creates no session", async (_kind, sessionId) => {
		// The ID becomes part of a file name, and a stored ID is matched exactly, so a near miss is never found again.
		const world = await createWorld();
		const host = world.start();
		const error = await refusal(host.agent.newSession({ cwd: world.dirA, ...chosen(sessionId) }));
		expect(error?.code).toBe(-32602);
		expect(host.created()).toBe(0);
	});
});

describe("a plugin that fails", () => {
	/** Collects what the agent writes to stderr, where a host reads what went wrong. */
	function readStderr(lines: string[]): void {
		spyOn(process.stderr, "write").mockImplementation(chunk => {
			lines.push(String(chunk));
			return true;
		});
	}

	it("has its handler's error on stderr, and not on the wire", async () => {
		// The error reached nobody: a plugin that lost its claim at `session_start` looked healthy.
		const world = await createWorld();
		const stderr: string[] = [];
		readStderr(stderr);
		const host = world.start({
			plugin: pi =>
				pi.on("session_start", () => {
					throw new Error("claim lost");
				}),
		});
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		expect(stderr.filter(line => line.includes("claim lost"))).toEqual([
			expect.stringMatching(/<inline-0>.*session_start.*claim lost\n$/),
		]);
		await host.prompt(sessionId, "still works");
		expect(host.notified.filter(method => method !== "session/update")).toEqual([]);
	});

	it("is named on stderr when it does not load, before the others start", async () => {
		const world = await createWorld();
		const broken = world.join("broken-plugin.ts");
		await Bun.write(broken, 'export default () => {\n\tthrow new Error("no such service");\n};\n');
		const seen: string[] = [];
		readStderr(seen);
		const host = world.start({
			pluginPaths: [broken],
			plugin: pi => pi.on("session_start", () => void seen.push("session_start")),
		});
		await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		expect(seen).toEqual([expect.stringMatching(/broken-plugin\.ts.*no such service/), "session_start"]);
	});
});

describe("a plugin that stops its own turn", () => {
	it.each(["the tool's own context", "a context it kept from session_start"])(
		"can await the abort of %s inside a tool, and the prompt is answered as cancelled",
		async which => {
			// The turn waits for its tools: a tool that waits for the turn to unwind would never return, nor the prompt.
			const world = await createWorld();
			world.respond = () => ({ callTool: "stop_turn" });
			let kept: ExtensionContext | undefined;
			let returned = false;
			const host = world.start({
				plugin: pi => {
					pi.on("session_start", (_event, ctx) => {
						kept = ctx;
					});
					pi.registerTool({
						name: "stop_turn",
						label: "Stop",
						description: "Stops the turn",
						parameters: type({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx) => {
							await (which === "the tool's own context" ? ctx : kept)?.abort();
							returned = true;
							return { content: [] };
						},
					});
				},
			});
			const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
			expect((await host.prompt(sessionId, "stop yourself")).stopReason).toBe("cancelled");
			expect(returned).toBe(true);
		},
	);

	it("can await the abort in a tool_result handler, and the prompt is answered as cancelled", async () => {
		// The turn waits for the handler as it does for the tool.
		const world = await createWorld();
		world.respond = () => ({ callTool: "plain" });
		let returned = false;
		const host = world.start({
			plugin: pi => {
				pi.registerTool({
					name: "plain",
					label: "Plain",
					description: "Does nothing",
					parameters: type({}),
					execute: async () => ({ content: [{ type: "text", text: "done" }] }),
				});
				pi.on("tool_result", async (_event, ctx) => {
					await ctx.abort();
					returned = true;
				});
			},
		});
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		expect((await host.prompt(sessionId, "use the tool")).stopReason).toBe("cancelled");
		expect(returned).toBe(true);
	});

	it("still gets a promise for work that a finished tool left behind", async () => {
		// The tool no longer holds its turn up, so a watcher it started must see the later turn unwound, not still streaming.
		const world = await createWorld();
		const held = Promise.withResolvers<string>();
		cleanups.push(() => held.resolve("too late"));
		const go = Promise.withResolvers<void>();
		const seen = Promise.withResolvers<{ idle: boolean }>();
		world.respond = text =>
			text.includes("second") ? held.promise : text.includes("watching") ? "ok" : { callTool: "watch" };
		const host = world.start({
			plugin: pi =>
				pi.registerTool({
					name: "watch",
					label: "Watch",
					description: "Watches a later turn",
					parameters: type({}),
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						void go.promise.then(async () => {
							await ctx.abort();
							seen.resolve({ idle: ctx.isIdle() });
						});
						return { content: [{ type: "text", text: "watching" }] };
					},
				}),
		});
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await host.prompt(sessionId, "first");
		const requests = world.requests.length;
		const second = host.prompt(sessionId, "second");
		while (world.requests.length === requests) await Bun.sleep(5);
		go.resolve();
		expect(await withTimeout(seen.promise, 5_000, "The watcher's abort never returned")).toEqual({ idle: true });
		expect((await second).stopReason).toBe("cancelled");
	});
});

describe("a plugin that reloads the session while the agent's own turn runs", () => {
	it("ends that turn once, and the next turn gets its own start and end", async () => {
		// The reload stops the run without its usual end. A client that waits for one counts the agent busy for good.
		const world = await createWorld();
		const held = Promise.withResolvers<string>();
		cleanups.push(() => held.resolve("too late"));
		const loaded = Promise.withResolvers<ExtensionAPI>();
		const host = world.start({
			plugin: pi => {
				pi.registerCommand("reload-it", { description: "Reloads", handler: async (_args, ctx) => ctx.reload() });
				loaded.resolve(pi);
			},
		});
		await host.agent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { omp: { turnReports: true, agentTurns: true } } },
		});
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await host.prompt(sessionId, "first");
		const pi = await loaded.promise;
		const wake = (content: string) =>
			pi.sendMessage({ customType: "card", content, display: true }, { deliverAs: "steer", triggerTurn: true });
		const turns = () => host.notified.filter(method => method.startsWith("_omp/turn/")).slice(2);
		const reached = (kinds: string[]) =>
			withTimeout(
				(async () => {
					while (turns().length < kinds.length) await Bun.sleep(5);
				})(),
				5_000,
				`The client got ${JSON.stringify(turns())}, not ${JSON.stringify(kinds)}`,
			);

		world.respond = () => held.promise;
		wake("slow work");
		await reached(["_omp/turn/start"]);
		await host.prompt(sessionId, "/reload-it");
		await reached(["_omp/turn/start", "_omp/turn/end"]);

		world.respond = () => "answer";
		wake("next work");
		const whole = ["_omp/turn/start", "_omp/turn/end", "_omp/turn/start", "_omp/turn/end"];
		await reached(whole);
		expect(turns()).toEqual(whole);
	});
});

describe("a plugin whose switch is refused while the agent's own turn runs", () => {
	it("ends that turn, which the attempt stopped", async () => {
		// The session keeps its ID, so nothing else tells the client that its turn is over.
		const world = await createWorld();
		const target = await world.fileOf(await storeSession(world));
		await Bun.write(target, (await Bun.file(target).text()).replaceAll("model-a", "model-gone"));
		const held = Promise.withResolvers<string>();
		cleanups.push(() => held.resolve("too late"));
		const loaded = Promise.withResolvers<ExtensionAPI>();
		let refused = false;
		const host = world.start({
			plugin: pi => {
				pi.registerCommand("switch-it", {
					description: "Switches",
					handler: async (_args, ctx) => {
						await ctx.switchSession(target).catch(() => {
							refused = true;
						});
					},
				});
				loaded.resolve(pi);
			},
		});
		await host.agent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { omp: { turnReports: true, agentTurns: true } } },
		});
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		const pi = await loaded.promise;
		const turns = () => host.notified.filter(method => method.startsWith("_omp/turn/"));
		world.respond = () => held.promise;
		pi.sendMessage(
			{ customType: "card", content: "slow work", display: true },
			{ deliverAs: "steer", triggerTurn: true },
		);
		await withTimeout(
			(async () => {
				while (turns().length < 1) await Bun.sleep(5);
			})(),
			5_000,
			"The agent's turn never started",
		);
		await host.prompt(sessionId, "/switch-it");
		expect(refused).toBe(true);
		expect(turns()).toEqual(["_omp/turn/start", "_omp/turn/end"]);
	});
});

describe("a plugin that switches the session while the agent's own turn runs, and starts another", () => {
	it("ends the turn that the switch stopped, and reports the new one by itself", async () => {
		// Folded into the stopped turn, the new run would look like the old one ending well, which never happened.
		const world = await createWorld();
		const target = await world.fileOf(await storeSession(world));
		const held = Promise.withResolvers<string>();
		cleanups.push(() => held.resolve("too late"));
		const loaded = Promise.withResolvers<ExtensionAPI>();
		const host = world.start({
			plugin: pi => {
				pi.registerCommand("switch-it", {
					description: "Switches",
					handler: async (_args, ctx) => void (await ctx.switchSession(target)),
				});
				pi.on("session_switch", () => {
					pi.sendMessage(
						{ customType: "card", content: "new work", display: true },
						{ deliverAs: "steer", triggerTurn: true },
					);
				});
				loaded.resolve(pi);
			},
		});
		await host.agent.initialize({
			protocolVersion: 1,
			clientCapabilities: { _meta: { omp: { turnReports: true, agentTurns: true } } },
		});
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		const pi = await loaded.promise;
		const turns = () => host.notified.filter(method => method.startsWith("_omp/turn/"));
		const reached = (count: number) =>
			withTimeout(
				(async () => {
					while (turns().length < count) await Bun.sleep(5);
				})(),
				5_000,
				`The client got only ${JSON.stringify(turns())}`,
			);

		// Answered only once its start is out: a run that ends during the switch is published nowhere.
		const answered = Promise.withResolvers<string>();
		cleanups.push(() => answered.resolve("too late"));
		world.respond = text => (text.includes("new work") ? answered.promise : held.promise);
		pi.sendMessage(
			{ customType: "card", content: "slow work", display: true },
			{ deliverAs: "steer", triggerTurn: true },
		);
		await reached(1);
		const switched = host.prompt(sessionId, "/switch-it");
		await reached(3);
		answered.resolve("answer");
		await switched;
		await reached(4);
		expect(turns()).toEqual(["_omp/turn/start", "_omp/turn/end", "_omp/turn/start", "_omp/turn/end"]);
	});
});

describe("a client that asks for a shorter session", () => {
	const COMPACT = "_omp/session/compact";
	const HANDOFF = "_omp/session/handoff";
	/** Keeps only the last message as it is; a compaction or a hand-off replaces the rest. */
	const SHORT_TAIL = "compaction:\n  keepRecentTokens: 1\n";

	/** An open session with a long conversation; the model answers `reply` to a request that holds `focus`. */
	async function openLongSession(focus: string, reply: () => string | Promise<string>) {
		const world = await createWorld(SHORT_TAIL);
		world.respond = text => (text.includes(focus) ? reply() : "answer");
		const host = world.start();
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		await host.prompt(sessionId, `old work ${"detail ".repeat(2_000)}`);
		await host.prompt(sessionId, "more old work");
		return { world, host, sessionId };
	}

	it("learns that the compaction worked, and what it saved", async () => {
		const { host, sessionId } = await openLongSession("FOCUS", () => "short summary");
		const result = await host.agent.extMethod(COMPACT, { sessionId, instructions: "FOCUS on numbers" });
		expect(result).toEqual({ ok: true, tokensBefore: expect.any(Number), tokensAfter: expect.any(Number) });
		// The system prompt and the tools stay; the 2,000 words of old work go.
		expect(Number(result.tokensBefore) - Number(result.tokensAfter)).toBeGreaterThan(1_500);
	});

	it("can tell why a compaction did not happen", async () => {
		// As prompt text each of these came back as an `end_turn` with a sentence in it.
		const world = await createWorld(SHORT_TAIL);
		const veto = world.start({ plugin: pi => pi.on("session_before_compact", () => ({ cancel: true })) });
		const { sessionId } = await veto.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		expect(await veto.agent.extMethod(COMPACT, { sessionId })).toMatchObject({
			ok: false,
			skipped: true,
			error: { reason: "nothing_to_compact" },
		});

		await veto.prompt(sessionId, "first");
		await veto.prompt(sessionId, "second");
		const vetoed = await veto.agent.extMethod(COMPACT, { sessionId });
		expect(vetoed).toMatchObject({ ok: false, error: { reason: "cancelled" } });
		expect(vetoed.skipped).toBeUndefined();
	});

	it("gets the hand-off document, which then stands in for the conversation", async () => {
		const { world, host, sessionId } = await openLongSession("FOCUS", () => "THE DOCUMENT");
		expect(await host.agent.extMethod(HANDOFF, { sessionId, instructions: "FOCUS on numbers" })).toEqual({
			document: "THE DOCUMENT",
		});
		await host.prompt(sessionId, "go on");
		const next = world.requests.find(({ text }) => text.includes("go on"));
		expect(next?.text).toContain("THE DOCUMENT");
		expect(next?.text).not.toContain("old work detail");
	});

	it("gets an error, not an answer, when there is no hand-off", async () => {
		const world = await createWorld(SHORT_TAIL);
		const host = world.start();
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		const refused = await refusal(host.agent.extMethod(HANDOFF, { sessionId }));
		expect(refused).toMatchObject({ code: -32603, data: { reason: "handoff_failed" } });
		expect(refused?.message).toContain("Nothing to hand off");
	});

	it("is refused as busy while a turn runs, which goes on undisturbed", async () => {
		// A compaction aborts the run it finds, and the client's own prompt would never be answered.
		const answering = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		const { host, sessionId } = await openLongSession("SLOW", () => {
			answering.resolve();
			return release.promise;
		});
		const prompt = host.prompt(sessionId, "SLOW");
		await answering.promise;
		expect(await host.agent.extMethod(COMPACT, { sessionId })).toMatchObject({
			ok: false,
			error: { reason: "session_busy" },
		});
		expect(await refusal(host.agent.extMethod(HANDOFF, { sessionId }))).toMatchObject({
			code: -32003,
			data: { reason: "session_busy" },
		});
		release.resolve("done");
		expect((await prompt).stopReason).toBe("end_turn");
	});

	it("can stop a hand-off with session/cancel, and is told it was stopped", async () => {
		// No prompt owns the hand-off, so a cancel that looks only for a turn would let it run on.
		const generating = Promise.withResolvers<void>();
		const { host, sessionId } = await openLongSession("FOCUS", () => {
			generating.resolve();
			return Promise.withResolvers<string>().promise;
		});
		const stopped = refusal(host.agent.extMethod(HANDOFF, { sessionId, instructions: "FOCUS" }));
		await generating.promise;
		await host.agent.cancel({ sessionId });
		expect(await withTimeout(stopped, 5_000, "The hand-off was never answered")).toMatchObject({
			code: -32800,
			data: { reason: "cancelled" },
		});
	});

	it.each([COMPACT, HANDOFF])("has a malformed %s refused before it touches the session", async method => {
		const world = await createWorld();
		const host = world.start();
		const { sessionId } = await host.agent.newSession({ cwd: world.dirA, mcpServers: [] });
		const answer = (params: Record<string, unknown>) => refusal(host.agent.extMethod(method, params));
		expect((await answer({}))?.code).toBe(-32602);
		expect((await answer({ sessionId, instructions: 7 }))?.code).toBe(-32602);
		expect((await answer({ sessionId: Bun.randomUUIDv7() }))?.code).toBe(-32002);
	});
});
