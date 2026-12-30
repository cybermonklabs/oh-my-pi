/**
 * Round 14 rows: a refused artifact save is told to the reader with the output it cuts short. The result says the
 * full output was not saved, why (the error's code), and that no link recovers what it leaves out. One row per
 * caller that saves cut output:
 *
 * I2-spill: the spill of any large tool result (a seance fork's grep, its source listing refused).
 * I4-bash:  the bash tool, through the SDK's `allocateOutputArtifact`, in a real seance session.
 * I4-async: an async job's follow-up delivery.
 * I4-bang:  a user `!` command whose minimized output's original could not be saved.
 * I4-shake: shake's recovery artifact.
 *
 * G1 rows, one per tool that cuts its output and saves the rest, each through a real seance session's tool session:
 * G1-eval:     an eval run whose output sink cut the cells' output.
 * G1-browser:  a browser run whose displayed text the inline cap cut.
 * G1-computer: a computer run whose displayed text the inline cap cut.
 * G1-fetch:    a URL read cut to its head.
 * G1-gh:       a run watch whose failed-job logs the result shows only the tail of.
 * G1-ida:      an IDA `exec` whose output the inline cap cut.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Api, Model, ModelSpec, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	bashExecutionToText,
	type BashExecutionMessage,
	convertToLlm,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { formatShakeSummary } from "@oh-my-pi/pi-coding-agent/session/shake-types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import * as idaClient from "@oh-my-pi/pi-coding-agent/ida/client";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import * as tabSupervisor from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { createComputerPrelude } from "@oh-my-pi/pi-coding-agent/tools/computer";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { GithubTool } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { IdaTool } from "@oh-my-pi/pi-coding-agent/tools/ida";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import type { ForgeCliResult } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import * as scrapers from "@oh-my-pi/pi-coding-agent/web/scrapers/types";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-save-refused-"));
afterAll(() => {
	for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
		try {
			fs.chmodSync(path.join(root, entry), 0o700);
		} catch {}
	}
	fs.rmSync(root, { recursive: true, force: true });
});

/** The notice a refused save leaves, with the code it names. */
function refusalNotice(code: string): RegExp {
	return new RegExp(
		`Full output was not saved \\(artifact save refused: ${code}\\); no artifact link recovers the output this result leaves out`,
	);
}

/** Make `dir` unlistable, and prove the system refuses its listing with EACCES (UNKNOWN otherwise). */
async function refuse(dir: string): Promise<void> {
	fs.chmodSync(dir, 0o000);
	const denied = await fsp.readdir(dir).then(
		() => undefined,
		(error: NodeJS.ErrnoException) => error.code,
	);
	if (denied !== "EACCES") {
		fs.chmodSync(dir, 0o700);
		throw new Error(`UNKNOWN: mode 000 did not refuse the listing (${denied})`);
	}
}

/** An error as the file system rejects with it. */
function fsError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: refused, scandir '/sessions/store'`), { code });
}

/** A seance source transcript at `<dir>/source.jsonl` whose store holds artifact 0 and 1. */
async function seanceSource(dir: string): Promise<{ sourceFile: string; store: string }> {
	fs.mkdirSync(dir, { recursive: true });
	const sourceFile = path.join(dir, "source.jsonl");
	const timestamp = new Date().toISOString();
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id: path.basename(dir), timestamp, cwd: dir };
	const message = {
		type: "message",
		id: `${path.basename(dir)}-message`,
		parentId: null,
		timestamp,
		message: { role: "user", content: "see artifact://0 and artifact://1", timestamp: 1 },
	};
	fs.writeFileSync(sourceFile, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
	const store = sourceFile.slice(0, -".jsonl".length);
	fs.mkdirSync(store);
	fs.writeFileSync(path.join(store, "0.bash.log"), "SOURCE-0");
	fs.writeFileSync(path.join(store, "1.bash.log"), "SOURCE-1");
	return { sourceFile, store };
}

async function seanceOf(sourceFile: string, sessionFile: string): Promise<SessionManager> {
	return SessionManager.forkFrom(
		sourceFile,
		path.dirname(sourceFile),
		path.dirname(sessionFile),
		new FileSessionStorage(),
		{
			seance: true,
			suppressBreadcrumb: true,
			sessionFile,
		},
	);
}

// ---------------------------------------------------------------------------------------------------------------
// I2-spill

const MARKER = "I2-GREP-FIXTURE";
const GREP_SETTINGS = Settings.isolated({
	"tools.approvalMode": "yolo",
	"tools.artifactSpillThreshold": 4,
	"tools.artifactHeadBytes": 0,
	"tools.artifactTailBytes": 1,
});

/** What a tool result told its reader: its text, its recovery link, the bytes it left out, and its save failure. */
interface ToldResult {
	text: string;
	hint: string | null;
	omitted: number;
	artifactError: unknown;
}

async function spillingGrep(manager: SessionManager, cwd: string): Promise<ToldResult> {
	const matches = path.join(cwd, "matches.txt");
	fs.writeFileSync(
		matches,
		`${Array.from({ length: 80 }, (_, i) => `${MARKER} ${i} ${"a".repeat(130)}`).join("\n")}\n`,
	);
	const session = {
		cwd,
		hasUI: false,
		settings: GREP_SETTINGS,
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => "",
		getArtifactsDir: () => manager.getArtifactsDir(),
	} as ToolSession;
	const context = {
		sessionManager: manager,
		settings: GREP_SETTINGS,
		toolNames: ["grep"],
	} as unknown as AgentToolContext;
	const result = await wrapToolWithMetaNotice(new GrepTool(session)).execute(
		"grep",
		{ pattern: MARKER, path: matches },
		undefined,
		undefined,
		context,
	);
	const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	const truncation = result.details?.meta?.truncation;
	return {
		text,
		hint: /artifact:\/\/\d+/.exec(text)?.[0] ?? null,
		omitted: (truncation?.totalBytes ?? 0) - (truncation?.outputBytes ?? 0),
		artifactError: result.details?.meta?.artifactError,
	};
}

describe("I2-spill: a large tool result whose spill the session refused", () => {
	it("I2-spill: says the full output was not saved, why, and that no link recovers it", async () => {
		const dir = path.join(root, "i2");
		const { sourceFile, store } = await seanceSource(dir);
		const refusedFork = await seanceOf(sourceFile, path.join(dir, "fork.jsonl"));
		const controlFork = await seanceOf(sourceFile, path.join(dir, "control.jsonl"));
		try {
			// Control: a fork that can list its source spills past the source's ids and links the spill.
			const control = await spillingGrep(controlFork, dir);
			let refused: ToldResult;
			await refuse(store);
			try {
				refused = await spillingGrep(refusedFork, dir);
			} finally {
				fs.chmodSync(store, 0o700);
			}
			const observed = {
				hint: refused.hint,
				omitted: refused.omitted > 0,
				artifactError: refused.artifactError,
				told: refusalNotice("EACCES").test(refused.text),
			};
			console.log(
				"R14_I2_SPILL",
				JSON.stringify({ control: control.hint, ...observed, tail: refused.text.slice(-260) }),
			);
			expect({ hint: control.hint, artifactError: control.artifactError }).toEqual({
				hint: "artifact://2",
				artifactError: undefined,
			});
			expect(observed).toEqual({ hint: null, omitted: true, artifactError: "refused:EACCES", told: true });
		} finally {
			await Promise.all([refusedFork.close(), controlFork.close()]);
		}
	}, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// I4-bash

const FILLER = "x".repeat(240);
/** 460 lines of 251 bytes (115,460 bytes): past the bash output's inline window, so the result is cut. */
const COMMAND = `i=0; while [ $i -lt 460 ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;

interface Opened {
	session: AgentSession;
	authStorage: AuthStorage;
}
const opened: Opened[] = [];

async function openSeanceSession(
	sourceFile: string,
	name: string,
	settings: Record<string, unknown> = {},
): Promise<AgentSession> {
	const dir = path.dirname(sourceFile);
	const forked = await seanceOf(sourceFile, path.join(dir, `${name}.jsonl`));
	const authStorage = await AuthStorage.create(path.join(dir, `${name}-auth.db`));
	authStorage.keys.setRuntime("managed-primary", "test-key");
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: path.join(dir, "agent"),
		sessionManager: forked,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, path.join(dir, `${name}-models.yml`)),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"bashInterceptor.enabled": false,
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			...settings,
		}),
		model: buildModel({
			id: "r14-model",
			name: "R14 Model",
			api: `r14-${name}-${Bun.nanoseconds().toString(36)}`,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	opened.push({ session, authStorage });
	return session;
}

/** What a bash run told its reader: {@link ToldResult}'s text and save failure, its links and its artifact id. */
interface BashRun {
	text: string;
	links: string[];
	artifactId?: string;
	artifactError: unknown;
}

async function runBash(session: AgentSession, callId: string): Promise<BashRun> {
	const bash = session.getToolByName("bash");
	if (!bash) throw new Error("UNKNOWN: the session has no bash tool");
	const result = await bash.execute(callId, { command: COMMAND }, undefined, (() => {}) as never, undefined as never);
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	const details = (result.details ?? {}) as {
		meta?: { artifactError?: unknown; truncation?: { artifactId?: string } };
	};
	return {
		text,
		links: text.match(/artifact:\/\/\d+/g) ?? [],
		artifactId: details.meta?.truncation?.artifactId,
		artifactError: details.meta?.artifactError,
	};
}

describe("I4-bash: a seance session's bash run whose output artifact the session refused", () => {
	afterAll(async () => {
		for (const { session, authStorage } of opened.splice(0)) {
			await session.dispose().catch(() => {});
			authStorage.close();
		}
	});

	it("I4-bash: the result says the full output was not saved, why, and that no link recovers it", async () => {
		const { sourceFile, store } = await seanceSource(path.join(root, "i4-bash"));
		const refusedSession = await openSeanceSession(sourceFile, "refused");
		const readableSession = await openSeanceSession(sourceFile, "readable");
		// Control: a fork that can list its source links its cut output past the source's ids.
		const control = await runBash(readableSession, "r14-readable");
		let refused: Awaited<ReturnType<typeof runBash>>;
		await refuse(store);
		try {
			refused = await runBash(refusedSession, "r14-refused");
		} finally {
			fs.chmodSync(store, 0o700);
		}
		const observed = {
			links: refused.links,
			artifactId: refused.artifactId,
			artifactError: refused.artifactError,
			told: refusalNotice("EACCES").test(refused.text),
		};
		console.log(
			"R14_I4_BASH",
			JSON.stringify({ control: control.links, ...observed, tail: refused.text.slice(-400) }),
		);
		expect({ links: control.links, artifactError: control.artifactError }).toEqual({
			links: ["artifact://2"],
			artifactError: undefined,
		});
		expect(observed).toEqual({ links: [], artifactId: undefined, artifactError: "refused:EACCES", told: true });
	}, 180_000);
});

// ---------------------------------------------------------------------------------------------------------------
// I4-async

describe("I4-async: an async job's long result whose follow-up artifact the session refused", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
	});

	async function deliver(
		allocate: () => Promise<{ id?: string; path?: string }>,
		label: string,
	): Promise<string | undefined> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("UNKNOWN: no bundled anthropic model");
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const sessionManager = SessionManager.inMemory();
		vi.spyOn(sessionManager, "allocateArtifactPath").mockImplementation(allocate);
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			agentId: `Owner${label}`,
			asyncJobManager: manager,
		});
		try {
			manager.register("bash", `long ${label}`, async () => `${label}-result `.repeat(3000), {
				id: `job-${label}`,
				ownerId: `Owner${label}`,
			});
			await session.settleAsyncWork();
			return mock.calls
				.flatMap(call => call.context.messages)
				.map(message =>
					typeof message.content === "string"
						? message.content
						: message.content.map(block => (block.type === "text" ? block.text : "")).join("\n"),
				)
				.find(text => text.includes(`${label}-result`));
		} finally {
			await session.dispose();
			authStorage.close();
			AsyncJobManager.resetForTests();
		}
	}

	it("I4-async: the follow-up says the full output was not saved, why, and that no link recovers it", async () => {
		const savedDir = fs.mkdtempSync(path.join(root, "i4-async-"));
		// Control: an allocated artifact is linked from the follow-up.
		const control = await deliver(async () => ({ id: "7", path: path.join(savedDir, "7.async.log") }), "control");
		const refused = await deliver(async () => {
			throw fsError("EACCES");
		}, "refused");
		const observed = {
			linked: refused?.includes("Full output: artifact://") ?? null,
			told: refused === undefined ? null : refusalNotice("EACCES").test(refused),
		};
		console.log(
			"R14_I4_ASYNC",
			JSON.stringify({ control: control?.slice(-120), ...observed, tail: refused?.slice(-260) }),
		);
		expect(control).toContain("Full output: artifact://7");
		expect(fs.readFileSync(path.join(savedDir, "7.async.log"), "utf8")).toContain("control-result");
		expect(observed).toEqual({ linked: false, told: true });
	}, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// I4-bang

describe("I4-bang: a user `!` command whose minimized output's original the session refused", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function bang(save: () => Promise<string | undefined>, label: string): Promise<BashExecutionMessage> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("UNKNOWN: no bundled anthropic model");
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory(root);
		vi.spyOn(sessionManager, "saveArtifact").mockImplementation(save);
		// The executor's minimizer hands the original to the session; with no id it keeps the raw stream, cut to its
		// inline window.
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async (_command, options) => {
			const id = await options?.onMinimizedSave?.("ORIGINAL ".repeat(4000), {
				filter: "test",
				inputBytes: 36000,
				outputBytes: 10,
			});
			return {
				output: id ? `MINIMIZED\n[raw output: artifact://${id}]\n` : "raw tail\n",
				exitCode: 0,
				cancelled: false,
				truncated: id === undefined,
				totalLines: 4000,
				totalBytes: 36000,
				outputLines: 1,
				outputBytes: 9,
			};
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, path.join(root, `i4-bang-${label}-models.yml`)),
		});
		try {
			await session.executeBash(`bang-${label}`);
			const message = sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message] : [],
				)
				.find(found => found.command === `bang-${label}`);
			if (!message) throw new Error(`UNKNOWN: no bashExecution message recorded for bang-${label}`);
			return message;
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	it("I4-bang: the recorded command says the full output was not saved, why, and that no link recovers it", async () => {
		// Control: a saved original is linked, and nothing is said about a failed save.
		const control = await bang(async () => "5", "control");
		const refused = await bang(async () => {
			throw fsError("EACCES");
		}, "refused");
		const observed = {
			artifactError: refused.meta?.artifactError,
			told: refusalNotice("EACCES").test(bashExecutionToText(refused)),
		};
		console.log(
			"R14_I4_BANG",
			JSON.stringify({ control: control.output, ...observed, text: bashExecutionToText(refused) }),
		);
		expect({ output: control.output, artifactError: control.meta?.artifactError }).toEqual({
			output: "MINIMIZED\n[raw output: artifact://5]\n",
			artifactError: undefined,
		});
		expect(observed).toEqual({ artifactError: "refused:EACCES", told: true });
	}, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// I4-shake

describe("I4-shake: a shake whose recovery artifact the session refused", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function shake(refuseSave: boolean, label: string) {
		const dir = fs.mkdtempSync(path.join(root, `i4-shake-${label}-`));
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.create(dir, dir);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("UNKNOWN: no bundled anthropic model");
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.autoContinue": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const usage = {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const toolCallId = `call_${label}`;
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "do it" }],
			timestamp: Date.now() - 3,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [
				{ type: "text", text: "working" },
				{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "ls" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "toolUse",
			usage,
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName: "bash",
			content: [{ type: "text", text: "X".repeat(4000) }],
			isError: false,
			timestamp: Date.now() - 1,
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `newer context\n${"tail ".repeat(4_000)}` }],
			timestamp: Date.now() + 2,
		});
		if (refuseSave) {
			vi.spyOn(sessionManager, "allocateArtifactPath").mockRejectedValue(fsError("EACCES"));
			vi.spyOn(sessionManager, "saveArtifact").mockRejectedValue(fsError("EACCES"));
		}
		try {
			const result = await session.shake("elide");
			const shaken = sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "toolResult"
						? [entry.message as ToolResultMessage]
						: [],
				)
				.map(message => message.content.map(block => (block.type === "text" ? block.text : "")).join(""));
			return { result, shaken, summary: formatShakeSummary(result) };
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	it("I4-shake: the placeholder and the summary say the regions were not saved, why, and that nothing recovers them", async () => {
		// Control: a saved shake links its recovery artifact.
		const control = await shake(false, "control");
		const refused = await shake(true, "refused");
		const observed = {
			dropped: refused.result.toolResultsDropped,
			artifactId: refused.result.artifactId,
			artifactError: Reflect.get(refused.result, "artifactError"),
			placeholder: /^\[shaken ~\d+ tokens — not recoverable: artifact save refused: EACCES\]$/.test(
				refused.shaken[0] ?? "",
			),
			summary: /Not saved for recovery \(artifact save refused: EACCES\); nothing recovers them\./.test(
				refused.summary,
			),
		};
		console.log(
			"R14_I4_SHAKE",
			JSON.stringify({
				control: control.shaken[0],
				...observed,
				shaken: refused.shaken[0],
				summary: refused.summary,
			}),
		);
		expect(control.shaken[0]).toContain(`artifact://${control.result.artifactId}`);
		expect(observed).toEqual({
			dropped: 1,
			artifactId: undefined,
			artifactError: "refused:EACCES",
			placeholder: true,
			summary: true,
		});
	}, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// G1: eval, browser, computer, fetch and gh

/** The SDK's tool session of `session`: the one its tools hold, whose `allocateOutputArtifact` names a refusal. */
function toolSessionOf(session: AgentSession): ToolSession {
	const bash = session.getToolByName("bash") as unknown as { session?: ToolSession } | undefined;
	if (!bash?.session) throw new Error("UNKNOWN: the session's bash tool holds no tool session");
	return bash.session;
}

/** What a tool result told its reader: its text, its `artifact://` links, and the save failure its meta names. */
interface ToolTold {
	text: string;
	links: string[];
	artifactError: unknown;
}

function toldBy(result: { content: Array<{ type: string; text?: string }>; details?: unknown }): ToolTold {
	const text = result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
	const meta = (result.details as { meta?: { artifactError?: unknown } } | undefined)?.meta;
	return { text, links: text.match(/artifact:\/\/\d+/g) ?? [], artifactError: meta?.artifactError };
}

/** 1,500 lines of 80 bytes (121,500 bytes): past every inline window these tools keep. */
const LONG_TEXT = Array.from(
	{ length: 1500 },
	(_, i) => `g1-line-${String(i).padStart(4, "0")}-${"y".repeat(65)}`,
).join("\n");

describe("G1: eval, browser, computer, fetch and gh name a refused save of the output they cut", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		for (const { session, authStorage } of opened.splice(0)) {
			await session.dispose().catch(() => {});
			authStorage.close();
		}
	});

	/**
	 * Run `call` in a readable seance session (the control) and in one whose source store refuses its listing, and
	 * return what each told. The control links its saved output; the refused one must say why nothing was saved.
	 */
	async function controlAndRefused(
		name: string,
		call: (session: AgentSession, label: string) => Promise<ToolTold>,
	): Promise<{ control: ToolTold; refused: ToolTold }> {
		const { sourceFile, store } = await seanceSource(path.join(root, name));
		const settings = { "tools.approvalMode": "yolo", "fetch.enabled": true, "github.enabled": true };
		const readable = await openSeanceSession(sourceFile, `${name}-readable`, settings);
		const refusedSession = await openSeanceSession(sourceFile, `${name}-refused`, settings);
		const control = await call(readable, "readable");
		let refused: ToolTold;
		await refuse(store);
		try {
			refused = await call(refusedSession, "refused");
		} finally {
			fs.chmodSync(store, 0o700);
		}
		return { control, refused };
	}

	function expectTold(row: string, { control, refused }: { control: ToolTold; refused: ToolTold }): void {
		const observed = {
			links: refused.links,
			told: refusalNotice("EACCES").test(refused.text),
		};
		console.log(
			row,
			JSON.stringify({
				control: control.links,
				controlError: control.artifactError,
				...observed,
				tail: refused.text.slice(-300),
			}),
		);
		expect({ linked: control.links.length > 0, told: refusalNotice("EACCES").test(control.text) }).toEqual({
			linked: true,
			told: false,
		});
		expect(observed).toEqual({ links: [], told: true });
	}

	it("G1-eval: an eval run whose cut output the session refused to save says so, and why", async () => {
		vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async (
			_code: string,
			options: { onChunk?: (chunk: string) => void },
		) => {
			options.onChunk?.(`${LONG_TEXT}\n`);
			return {
				output: LONG_TEXT.slice(-2000),
				exitCode: 0,
				cancelled: false,
				truncated: false,
				artifactId: undefined,
				totalLines: 0,
				totalBytes: 0,
				outputLines: 0,
				outputBytes: 0,
				displayOutputs: [],
			};
		}) as never);
		const runs = await controlAndRefused("g1-eval", async (session, label) => {
			const tool = wrapToolWithMetaNotice(new EvalTool(toolSessionOf(session)));
			const result = await tool.execute(`g1-eval-${label}`, { language: "js", code: "print('g1')" });
			return toldBy(result);
		});
		expectTold("R14_G1_EVAL", runs);
		expect(runs.refused.artifactError).toBe("refused:EACCES");
	}, 180_000);

	it("G1-browser: a browser run whose cut text the session refused to save says so, and why", async () => {
		vi.spyOn(tabSupervisor, "runInTab").mockResolvedValue({
			displays: [{ type: "text", text: LONG_TEXT }],
			returnValue: undefined,
			screenshots: [],
		});
		const runs = await controlAndRefused("g1-browser", async (session, label) => {
			const toolSession = toolSessionOf(session);
			const result = await createBrowserPrelude(toolSession).invoke(
				{ action: "run", code: "return 1" },
				{ session: toolSession, toolCallId: `g1-browser-${label}` },
			);
			return toldBy(result);
		});
		expectTold("R14_G1_BROWSER", runs);
	}, 180_000);

	it("G1-computer: a computer run whose cut text the session refused to save says so, and why", async () => {
		const runs = await controlAndRefused("g1-computer", async (session, label) => {
			const toolSession = toolSessionOf(session);
			const prelude = createComputerPrelude(toolSession, () => ({
				async run() {
					return { displays: [{ type: "text", text: LONG_TEXT }], returnValue: undefined, screenshots: [] };
				},
				async capabilities() {
					return undefined;
				},
				async close() {},
			}));
			const context = { session: toolSession, toolCallId: `g1-computer-${label}` };
			try {
				return toldBy(await prelude.invoke({ action: "run", code: "return 1" }, context));
			} finally {
				await prelude.invoke({ action: "close" }, context);
			}
		});
		expectTold("R14_G1_COMPUTER", runs);
	}, 180_000);

	it("G1-fetch: a URL read cut to its head whose full output the session refused to save says so, and why", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async (requestedUrl: string) => ({
			ok: true,
			status: 200,
			finalUrl: requestedUrl,
			contentType: "text/plain",
			content: LONG_TEXT,
		}));
		const runs = await controlAndRefused("g1-fetch", async (session, label) => {
			const tool = wrapToolWithMetaNotice(new ReadTool(toolSessionOf(session)));
			return toldBy(await tool.execute(`g1-fetch-${label}`, { path: `https://example.com/g1-${label}.txt` }));
		});
		expectTold("R14_G1_FETCH", runs);
		expect(runs.refused.artifactError).toBe("refused:EACCES");
	}, 180_000);

	it("G1-gh: a run watch whose failed-job log the session refused to save says so, and why", async () => {
		mockSchedulerWaitWithClock();
		const run = {
			id: 77,
			name: "CI",
			status: "completed",
			conclusion: "failure",
			head_branch: "main",
			head_sha: "0123456789abcdef",
			html_url: "https://github.com/owner/repo/actions/runs/77",
		};
		const log: ForgeCliResult = { exitCode: 0, stdout: "G1-FIRST-LOG-LINE\nG1-LAST-LOG-LINE", stderr: "" };
		vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
			const endpoint = args.find(arg => arg.startsWith("/repos/"));
			if (endpoint?.endsWith("/actions/jobs/201/logs")) return log;
			const data =
				endpoint === "/repos/owner/repo/actions/runs/77"
					? run
					: endpoint === "/repos/owner/repo/actions/runs/77/jobs"
						? {
								total_count: 1,
								jobs: [{ id: 201, name: "failed-job-201", status: "completed", conclusion: "failure" }],
							}
						: undefined;
			if (data === undefined) throw new Error(`Unexpected gh command: ${args.join(" ")}`);
			return { exitCode: 0, stdout: JSON.stringify(data), stderr: "" };
		});
		const runs = await controlAndRefused("g1-gh", async (session, label) => {
			const result = await new GithubTool(toolSessionOf(session)).execute(`g1-gh-${label}`, {
				op: "run_watch",
				repo: "owner/repo",
				run: "77",
				tail: 1,
			});
			return toldBy(result);
		});
		expectTold("R14_G1_GH", runs);
		// The shown result leaves the log's first line out: that is what no link recovers.
		expect(runs.refused.text.includes("G1-FIRST-LOG-LINE")).toBe(false);
	}, 180_000);

	it("G1-ida: an IDA exec whose cut output the session refused to save says so, and why", async () => {
		// No IDA runs in the test: the one open database is a stand-in whose `exec` prints LONG_TEXT.
		const database = {
			id: "g1-db",
			status: { state: "open" },
			async request() {
				return { output: LONG_TEXT, value: null, error: null };
			},
		} as unknown as idaClient.IdaDatabase;
		vi.spyOn(idaClient, "listIdaDatabases").mockResolvedValue([database]);
		const runs = await controlAndRefused("g1-ida", async (session, label) => {
			const result = await new IdaTool(toolSessionOf(session)).execute(`g1-ida-${label}`, {
				action: "exec",
				code: "print('g1')",
			});
			return toldBy(result);
		});
		expectTold("R14_G1_IDA", runs);
	}, 180_000);
});
