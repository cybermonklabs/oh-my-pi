/**
 * Gating row: a single-session CLI process (one top-level session that binds the process state, as `omp` in a
 * terminal, `omp -p` and an ACP server's one session run) revives, tears down and keeps parked records exactly as the
 * shipping release does. Each case resumes a session whose transcript tree holds a parked worker, revives the worker
 * the way the host's extension agent actions do while the other scans of that tree run (the Agent Hub's, a history
 * read's, an agent:// read's), then ends the session the way the host ends it. This file runs unchanged on the
 * shipping release's tree and on the candidate's: every expected value is the shipping release's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeSessionQuietly } from "@oh-my-pi/pi-coding-agent/main";
import * as embedClient from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createExtensionAgentActions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createSessionTeardown } from "@oh-my-pi/pi-coding-agent/modes/session-teardown";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as titleClient from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { postmortem, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";

/**
 * How the process ends its one session and wires its extension agent actions. `terminal-ownerless`: a terminal whose
 * extension host passes no root owner to its agent actions, as the shipping release's terminal and ACP hosts do.
 */
type Host = "terminal" | "terminal-ownerless" | "acp" | "print";

interface Outcome {
	revival: string;
	sameRecordThroughScans: boolean;
	generationThroughScans: number;
	adoptedAfterRevival: boolean;
	revivedDisposalsAtEnd: number;
	workerAtEnd: string;
	printExit?: number;
}

function workerTranscript(): string {
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "worker",
		timestamp: "2026-12-19T00:00:00.000Z",
		cwd: "/tmp",
	};
	const init = {
		type: "session_init",
		id: "si",
		parentId: null,
		timestamp: "2026-12-19T00:00:01.000Z",
		systemPrompt: "work",
		task: "work",
		tools: ["read"],
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(init)}\n`;
}

describe("a single-session CLI process, as the shipping release runs it", () => {
	const tempDirs: string[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});

	/** A resumed top-level session (defaults: the global registry, process state bound) whose tree holds `Worker`. */
	async function resumeWithParkedWorker(): Promise<{ session: AgentSession; sessionFile: string }> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-single-session-parity-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled anthropic model");
		const initial = SessionManager.create(cwd, path.join(agentDir, "sessions"));
		initial.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		await initial.flush();
		const sessionFile = initial.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await initial.close();
		await Bun.write(path.join(sessionFile.slice(0, -".jsonl".length), "Worker.jsonl"), workerTranscript());
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRegistry,
			sessionManager: await SessionManager.open(sessionFile, path.dirname(sessionFile)),
			model,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		return { session, sessionFile };
	}

	async function run(host: Host): Promise<Outcome> {
		const { session, sessionFile } = await resumeWithParkedWorker();
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		let revivedDisposals = 0;
		const revived = {
			dispose: async () => {
				revivedDisposals++;
			},
		} as unknown as AgentSession;
		const factoryGate = Promise.withResolvers<void>();
		const factoryEntered = Promise.withResolvers<void>();
		const factory = async () => {
			factoryEntered.resolve();
			await factoryGate.promise;
			return async () => revived;
		};
		// Each host's own wiring of the extension agent actions: the terminal and `omp -p` revive through the global
		// cold-revive factory, an ACP server through its session's own.
		const scope = {
			scopeAgentId: session.getAgentId() ?? MAIN_AGENT_ID,
			getScopeSessionFile: () => session.sessionManager?.getSessionFile?.() ?? null,
		};
		if (host !== "terminal-ownerless") {
			Object.assign(scope, { getScopeRootOwner: () => session.getAgentRootOwner?.() });
		}
		if (host === "acp") {
			Object.assign(scope, { reviverFactory: factory, idleTtlMs: 0 });
		} else {
			lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
		}
		const actions = createExtensionAgentActions(scope);

		try {
			const revival = actions.agentsEnsureLive("Worker", { parentSessionFile: sessionFile }).then(
				() => "revived",
				(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
			);
			await factoryEntered.promise;
			const restored = registry.get("Worker");
			// The other scans of this tree while the revival is prepared.
			const owner = session.getAgentRootOwner?.();
			await registerPersistedSubagents(registry, sessionFile, {
				storage: session.sessionManager.getStorage(),
				rootOwner: owner,
			});
			await ensurePersistedRoster(registry, sessionFile, session.sessionManager.getStorage(), owner);
			await ensurePersistedRoster(registry, sessionFile, undefined, owner);
			const afterScans = registry.get("Worker");
			factoryGate.resolve();
			const outcome = await revival;
			const adopted = lifecycle.has("Worker");

			let printExit: number | undefined;
			if (host === "print") {
				// A print run that sends the model nothing: what matters here is its end, the process exit.
				printExit = await runPrintMode(session, { mode: "text", messages: [] });
			} else if (host === "acp") {
				// An ACP server ends its session with a stop.
				await session.dispose({ ownedJobsEnd: "stop" });
			} else {
				await session.dispose();
			}

			const worker = registry.get("Worker");
			return {
				revival: outcome,
				sameRecordThroughScans: restored !== undefined && afterScans === restored,
				generationThroughScans: (afterScans?.generation ?? 0) - (restored?.generation ?? 0),
				adoptedAfterRevival: adopted,
				revivedDisposalsAtEnd: revivedDisposals,
				workerAtEnd: worker ? worker.status : "unregistered",
				...(printExit === undefined ? {} : { printExit }),
			};
		} finally {
			factoryGate.resolve();
			await session.dispose();
		}
	}

	it("terminal: revives the parked worker through the scans and ends it at the process exit", async () => {
		expect(await run("terminal")).toEqual(SHIPPING.terminal);
	}, 60_000);

	it("terminal whose extension host passes no owner: revives the parked worker through the scans and ends it at the process exit", async () => {
		expect(await run("terminal-ownerless")).toEqual(SHIPPING["terminal-ownerless"]);
	}, 60_000);

	it("ACP: revives the parked worker through the scans and ends it when the session closes", async () => {
		expect(await run("acp")).toEqual(SHIPPING.acp);
	}, 60_000);

	it("print: revives the parked worker through the scans and ends it at the print run's exit", async () => {
		expect(await run("print")).toEqual(SHIPPING.print);
	}, 60_000);
});

/**
 * How the process ends with a helper session live, and what the helper is: `scan-inside` an unbound helper (the
 * security scan as the shipping release ran it) whose close the host's dispose starts; `generator-outlives` an unbound
 * helper (the Agent Hub generator) closed after the host's exit; `leaked-bound` a session that binds process state
 * (one the legacy extension shim made) that never closes; `print-full` the print path (`runPrintMode`, then main's
 * second close) with an unbound helper live; `acp-runner` the standalone ACP runner's teardown with two records and an
 * unbound helper live; `rpc-eof` an RPC-mode process, its stdin ended, with an unbound helper live
 * (`fixtures/process-exit-parity-rpc-agent.ts`).
 */
type ExitCase = "scan-inside" | "generator-outlives" | "leaked-bound" | "print-full" | "acp-runner" | "rpc-eof";

describe("a single-session CLI process with a helper session live at its exit, as the shipping release runs it", () => {
	const tempDirs: string[] = [];
	const open: AgentSession[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let trace: string[];
	let host: AgentSession | undefined;
	/** The ACP runner's second record. */
	let secondRecord: AgentSession | undefined;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		trace = [];
		host = undefined;
		secondRecord = undefined;
		// The trace: the lifecycle teardown, the host's and the helper's own dispose, each model client's drop.
		const lifecycleDispose = AgentLifecycleManager.prototype.dispose;
		vi.spyOn(AgentLifecycleManager.prototype, "dispose").mockImplementation(function (
			this: AgentLifecycleManager,
			...args: Parameters<AgentLifecycleManager["dispose"]>
		) {
			trace.push("lifecycle");
			return lifecycleDispose.apply(this, args);
		});
		const sessionDispose = AgentSession.prototype.dispose;
		vi.spyOn(AgentSession.prototype, "dispose").mockImplementation(function (
			this: AgentSession,
			...args: Parameters<AgentSession["dispose"]>
		) {
			trace.push(this === host ? "session" : this === secondRecord ? "session2" : "helper");
			return sessionDispose.apply(this, args);
		});
		const tiny = titleClient.shutdownTinyTitleClient;
		vi.spyOn(titleClient, "shutdownTinyTitleClient").mockImplementation(async () => {
			trace.push("tiny");
			await tiny();
		});
		const embed = embedClient.shutdownMnemopiEmbedClient;
		vi.spyOn(embedClient, "shutdownMnemopiEmbedClient").mockImplementation(async () => {
			trace.push("embed");
			await embed();
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of open.splice(0).reverse()) await session.dispose({ ownedJobsEnd: "stop" }).catch(() => {});
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});

	async function start(options: { bind?: boolean; agentId?: string } = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-single-session-exit-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled anthropic model");
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRegistry,
			sessionManager: SessionManager.create(cwd, path.join(agentDir, "sessions")),
			model,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			...(options.bind === false ? { bindProcessState: false } : {}),
			...(options.agentId ? { agentId: options.agentId } : {}),
		});
		open.push(session);
		return session;
	}

	/** A finished worker of the host's tree that the global lifecycle holds; its dispose shows in the trace. */
	function adoptWorker(session: AgentSession): void {
		const worker = {
			dispose: async (options?: { ownedJobsEnd?: string }) => {
				trace.push(`worker:${options?.ownedJobsEnd ?? "default"}`);
			},
		} as unknown as AgentSession;
		const ref = AgentRegistry.global().register({
			id: "Worker",
			displayName: "task",
			kind: "sub",
			parentId: session.getAgentId() ?? MAIN_AGENT_ID,
			rootOwner: session.getAgentRootOwner?.(),
			session: worker,
			status: "idle",
		});
		AgentLifecycleManager.global().adopt("Worker", { idleTtlMs: 0 }, ref);
	}

	/** The terminal's teardown as InteractiveMode builds it, ending `session` as the process exit. */
	function terminalTeardown(session: AgentSession) {
		const exit = (reason?: postmortem.Reason) => ({
			reason,
			keepTranscriptAfterFailedClose: true,
			processExit: true,
		});
		return createSessionTeardown({
			reserveDispose: (reason?: postmortem.Reason) => session.reserveDispose(exit(reason)),
			getDraftText: () => "",
			beginDispose: () => session.beginDispose(),
			saveDraft: async () => {},
			disposeSession: async (reason?: postmortem.Reason, reservation?: { start(): Promise<void> }) => {
				await (reservation ? reservation.start() : session.dispose(exit(reason)));
			},
		} as Parameters<typeof createSessionTeardown>[0]);
	}

	/** RPC mode in its own process, as `omp --mode rpc` runs: its stdin ends, and it exits as it does. */
	async function runRpc(): Promise<string[]> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-single-session-rpc-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const tracePath = path.join(tempDir, "trace.txt");
		fs.writeFileSync(tracePath, "");
		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "..", "fixtures", "process-exit-parity-rpc-agent.ts")],
			{
				cwd: tempDir,
				env: {
					PATH: Bun.env.PATH,
					HOME: path.join(tempDir, "home"),
					PI_CODING_AGENT_DIR: path.join(tempDir, "agent"),
					XDG_CONFIG_HOME: path.join(tempDir, "config"),
					XDG_DATA_HOME: path.join(tempDir, "data"),
					XDG_CACHE_HOME: path.join(tempDir, "cache"),
					CI: "true",
					PI_NO_TITLE: "1",
					PARITY_TRACE: tracePath,
					// The runner's private temporary, transpiler-cache and session-owners directories, when it has them.
					...Object.fromEntries(
						(["TMPDIR", "BUN_RUNTIME_TRANSPILER_CACHE_PATH", "PI_TEST_SESSION_OWNERS_DIR"] as const).flatMap(
							name => (Bun.env[name] ? [[name, Bun.env[name]]] : []),
						),
					),
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		try {
			const decoder = new TextDecoder();
			let output = "";
			const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
			while (!output.includes('"type":"ready"')) {
				const { value, done } = await reader.read();
				if (done)
					throw new Error(`The RPC agent ended before it was ready: ${await new Response(child.stderr).text()}`);
				output += decoder.decode(value);
			}
			// Keep draining stdout, so the agent never writes into a full pipe.
			void (async () => {
				while (!(await reader.read()).done) {}
			})().catch(() => {});
			child.stdin.end();
			await child.exited;
		} finally {
			child.kill();
			await child.exited;
		}
		return fs.readFileSync(tracePath, "utf8").split("\n").filter(Boolean);
	}

	async function run(exitCase: ExitCase): Promise<string[]> {
		if (exitCase === "rpc-eof") return await runRpc();
		const main = await start();
		host = main;
		adoptWorker(main);
		if (exitCase === "scan-inside") {
			const scan = await start({ bind: false, agentId: "Security-scan" });
			let scanClose: Promise<void> | undefined;
			main.addDisposer(() => {
				scanClose = scan.dispose({ ownedJobsEnd: "stop" });
			});
			await terminalTeardown(main)();
			await scanClose;
		} else if (exitCase === "generator-outlives") {
			const generator = await start({ bind: false, agentId: "AgentsHub-generator" });
			await terminalTeardown(main)();
			await generator.dispose();
		} else if (exitCase === "leaked-bound") {
			await start({ agentId: "Shim-session" });
			await terminalTeardown(main)();
		} else if (exitCase === "print-full") {
			await start({ bind: false, agentId: "AgentsHub-generator" });
			await runPrintMode(main, { mode: "text", messages: [], processExit: true } as Parameters<
				typeof runPrintMode
			>[1]);
			await disposeSessionQuietly(main);
		} else {
			await start({ bind: false, agentId: "Security-scan" });
			const second = await start();
			secondRecord = second;
			const connection = {
				sessionUpdate: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const acp = new AcpAgent(connection, async () => second, main, { processExit: true } as ConstructorParameters<
				typeof AcpAgent
			>[3]);
			// The runner's second record, a session a client opened.
			await acp.newSession({ cwd: second.sessionManager.getCwd(), mcpServers: [] });
			await acp.dispose(postmortem.Reason.EXIT);
		}
		return [...trace];
	}

	for (const exitCase of [
		"scan-inside",
		"generator-outlives",
		"leaked-bound",
		"print-full",
		"acp-runner",
		"rpc-eof",
	] as const) {
		it(`${exitCase}: ends the process as the shipping release does`, async () => {
			expect(await run(exitCase)).toEqual(SHIPPING_EXIT[exitCase]);
		}, 60_000);
	}
});

/** The shipping release's traces (v18.18.6-sami.20261218-232750, hotfix 4), observed by running this file there. */
const SHIPPING_EXIT: Record<ExitCase, string[]> = {
	"scan-inside": ["helper", "lifecycle", "worker:shutdown", "session", "tiny", "embed"],
	"generator-outlives": ["lifecycle", "worker:shutdown", "session", "tiny", "embed", "helper"],
	"leaked-bound": ["lifecycle", "worker:shutdown", "session", "tiny", "embed"],
	"print-full": ["lifecycle", "worker:shutdown", "session", "tiny", "embed", "lifecycle", "session"],
	"acp-runner": ["lifecycle", "worker:shutdown", "session2", "tiny", "embed", "lifecycle", "session", "tiny", "embed"],
	"rpc-eof": ["lifecycle", "worker:shutdown", "session", "tiny", "embed", "lifecycle", "session"],
};

/** What a process leaves behind, as a person sees it: its exit code, each model client's drops, journal closes, files. */
interface EndState {
	exitCode: number;
	drops: Record<"tiny" | "embed", number>;
	journalCloses: number;
	files: string[];
}

/** The relative paths under `root`, but for `skip` paths, with the session's random parts replaced, sorted. */
function filesUnder(root: string, skip: readonly string[]): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (skip.includes(full)) continue;
			if (entry.isDirectory()) walk(full);
			else out.push(path.relative(root, full));
		}
	};
	walk(root);
	return out.map(file => file.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{14,}/gi, "<id>").replace(/\d+/g, "N")).sort();
}

describe("an `omp -p` process that a SIGTERM ends while its provider request is in flight", () => {
	// The build joins the signal's close and the run's own close into one, so it tears the lifecycle down and disposes
	// the session fewer times than the shipping release did (design Rule 7, the single-session gate's exception). This
	// case shows the calls it leaves out changed nothing a person sees.
	it.skipIf(process.platform === "win32")(
		"leaves the end state the shipping release leaves",
		async () => {
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `omp-single-session-print-signal-${Snowflake.next()}-`));
			try {
				const tracePath = path.join(tempDir, "trace.txt");
				fs.writeFileSync(tracePath, "");
				const child = Bun.spawn(
					[process.execPath, path.join(import.meta.dir, "..", "fixtures", "process-exit-parity-print-signal.ts")],
					{
						cwd: tempDir,
						env: {
							PATH: Bun.env.PATH,
							HOME: path.join(tempDir, "home"),
							PI_CODING_AGENT_DIR: path.join(tempDir, "agent"),
							XDG_CONFIG_HOME: path.join(tempDir, "config"),
							XDG_DATA_HOME: path.join(tempDir, "data"),
							XDG_CACHE_HOME: path.join(tempDir, "cache"),
							XDG_STATE_HOME: path.join(tempDir, "state"),
							CI: "true",
							PI_NO_TITLE: "1",
							PARITY_TRACE: tracePath,
							...Object.fromEntries(
								(["BUN_RUNTIME_TRANSPILER_CACHE_PATH", "PI_TEST_SESSION_OWNERS_DIR"] as const).flatMap(name =>
									Bun.env[name] ? [[name, Bun.env[name]]] : [],
								),
							),
							TMPDIR: path.join(tempDir, "tmp"),
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				fs.mkdirSync(path.join(tempDir, "tmp"), { recursive: true });
				const [exitCode] = await Promise.all([child.exited, new Response(child.stdout).text()]);
				const events = fs.readFileSync(tracePath, "utf8").split("\n").filter(Boolean);
				const count = (event: string) => events.filter(line => line === event).length;
				const state: EndState = {
					exitCode,
					drops: { tiny: count("tiny"), embed: count("embed") },
					journalCloses: count("journal-close"),
					// The process's own temporary directory and Bun's transpiler cache are not what it leaves for a person.
					files: filesUnder(tempDir, [path.join(tempDir, "tmp"), path.join(tempDir, "cache", "bun")]),
				};
				expect(state).toEqual(SHIPPING_PRINT_SIGNAL);
			} finally {
				removeSyncWithRetries(tempDir);
			}
		},
		60_000,
	);
});

/** The shipping release's end state (v18.18.6-sami.20261218-232750, hotfix 4), observed by running this case there. */
const SHIPPING_PRINT_SIGNAL: EndState = {
	exitCode: 143,
	drops: { tiny: 1, embed: 1 },
	journalCloses: 1,
	files: [
		"agent/models.db",
		"agent/sessions/.N-N-NTN-N-N-NZ_<id>.jsonl.lock.os",
		"agent/sessions/N-N-NTN-N-N-NZ_<id>.jsonl",
		"home/.omp/logs/omp.N-N-N.N.log",
		"trace.txt",
	],
};

/** The shipping release's outcomes (v18.18.6-sami.20261218-232750, hotfix 4), observed by running this file there. */
const SHIPPING: Record<Host, Outcome> = {
	terminal: {
		revival: "revived",
		sameRecordThroughScans: true,
		generationThroughScans: 0,
		adoptedAfterRevival: true,
		revivedDisposalsAtEnd: 1,
		workerAtEnd: "unregistered",
	},
	"terminal-ownerless": {
		revival: "revived",
		sameRecordThroughScans: true,
		generationThroughScans: 0,
		adoptedAfterRevival: true,
		revivedDisposalsAtEnd: 1,
		workerAtEnd: "unregistered",
	},
	acp: {
		revival: "revived",
		sameRecordThroughScans: true,
		generationThroughScans: 0,
		adoptedAfterRevival: true,
		revivedDisposalsAtEnd: 1,
		workerAtEnd: "unregistered",
	},
	print: {
		revival: "revived",
		sameRecordThroughScans: true,
		generationThroughScans: 0,
		adoptedAfterRevival: true,
		revivedDisposalsAtEnd: 1,
		workerAtEnd: "unregistered",
		printExit: 0,
	},
};
