/**
 * Gating row: a single-session CLI process (one top-level session that binds the process state, as `omp` in a
 * terminal, `omp -p` and an ACP server's one session run) revives, tears down and keeps parked records exactly as the
 * shipping release does. Each case resumes a session whose transcript tree holds a parked worker, revives the worker
 * the way the host's extension agent actions do while the other scans of that tree run (the Agent Hub's, a history
 * read's, an agent:// read's), then ends the session the way the host ends it. This file runs unchanged on the
 * shipping release's tree and on the candidate's: every expected value is the shipping release's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createExtensionAgentActions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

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
