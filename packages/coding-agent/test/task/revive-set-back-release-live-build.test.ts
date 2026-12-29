/**
 * A process restores its transcript's stored prompt for a setting held on it, set back since, while the context file
 * it reads went X → Z, and its request's instruction-section notice gives Z: before the held change is due, with the
 * stored prompt still kept, or at the set-back release, which keeps the stored bytes as the base. A `/tan` clone of it
 * sends a copy of those bytes and reads its sections' live texts from the parent's live build, given beside them. The
 * clone parks when its work is done, and a cold revive sends the prompt the clone parked with, a copy of the same
 * bytes, on a transcript that holds the notice of Z. The revive reads the live build the clone parked with beside that
 * prompt (`session_init.livePromptBuild`, with the digest of the base it stands beside), as the clone read its
 * parent's, so its request tells no section reverted and gives Z.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, RELOAD_CALLS, reloadOverlay } from "../helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	withoutCacheControl,
} from "../helpers/anthropic-gateway";
import { localSession } from "../helpers/local-session";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { editSessionRecords } from "./revive-harness";

const MINUTE_MS = 60_000;
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const ROLE = "You review the parser changes of this repository.";

const START_TOOL = "fixture_lookup";
const startTool: sdk.ExtensionFactory = pi => {
	pi.registerTool({
		name: START_TOOL,
		label: "Fixture lookup",
		description: "Looks up a fixture row.",
		parameters: type({}),
		defaultInactive: true,
		async execute() {
			return { content: [{ type: "text", text: "found" }] };
		},
	});
	pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), START_TOOL]));
};

function storedEval(request: MessagesRequest | undefined) {
	const declaration = request?.tools?.find(tool => tool.name === "eval");
	if (!declaration) throw new Error("Expected an eval declaration");
	return declaration;
}

function evalToolInventory(request: MessagesRequest | undefined): string | undefined {
	return storedEval(request).description?.match(/^Session tool names: .+$/m)?.[0];
}

/** The overlay sessions start under: one-hour cache entries, background jobs on, and subagents that stay until parked. */
const INITIAL = [
	"providers:\n  cacheRetention: long",
	"modelRoles:\n  default: anthropic/claude-opus-5-5",
	"async:\n  enabled: true",
	"marketplace:\n  autoUpdate: off",
	"compaction:\n  enabled: false",
	"retry:\n  enabled: false",
	"todo:\n  enabled: false",
	"advisor:\n  enabled: false",
	"",
].join("\n");

/** {@link INITIAL} with the personality and recursion cap held fixed across all processes. */
function withPersonality(personality: string, maxRecursionDepth: number): string {
	return `${INITIAL}task:\n  enableLsp: false\n  agentIdleTtlMs: 0\n  maxRecursionDepth: ${maxRecursionDepth}\npersonality: ${personality}\n`;
}

/** The real clock, read before the test moves it. */
const realNow = Date.now.bind(Date);

function setClock(offsetMs: number): void {
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
}

describe("a cold revive of a /tan clone of a session on the stored prompt kept for a set-back setting", () => {
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;
	const cleanups: (() => Promise<void> | void)[] = [];

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-revive-set-back-live-build-"));
		const home = path.join(root, "home");
		await fs.mkdir(path.join(home, "work"), { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		await Bun.write(path.join(root, "models.yml"), gatewayModelsYml());
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	/**
	 * The parent's first prompt at minute 3, while its stored prompt is kept, or at minute 6, when `released`, where its
	 * held change is due; then `/tan`, the clone parking when done, and the clone's cold revive a minute later. Gives
	 * the requests and the clone's parked `session_init`.
	 */
	async function parkAndRevive(
		released: boolean,
		{
			withStartTool = false,
			omitSpawns = false,
			maxRecursionDepth = 1,
		}: { withStartTool?: boolean; omitSpawns?: boolean; maxRecursionDepth?: number } = {},
	) {
		const cwd = path.join(root, "home", "work");
		const agentDir = path.join(root, "home", ".omp", "agent");
		const overlay = path.join(root, "overlay.yml");
		await Bun.write(overlay, withPersonality("default", maxRecursionDepth));
		let requested = Promise.withResolvers<void>();
		const gateway = mockGatewayFetch(turn => {
			requested.resolve();
			return answer(turn, { cacheWriteTokens: 100 });
		});
		cleanups.push(() => gateway.restore());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		/**
		 * One process on the session file (a new session without one), its settings loaded from the overlay and its
		 * context file `agentsMd`: runs `steps`, then exits. Gives the session file.
		 */
		const runProcess = async (
			agentsMd: string,
			sessionFile: string | undefined,
			steps: (session: AgentSession, settings: Settings) => Promise<void>,
		): Promise<string> => {
			const settings = await Settings.loadIsolated({ cwd, agentDir, configFiles: [overlay] });
			const sessionManager = sessionFile
				? await SessionManager.open(sessionFile)
				: SessionManager.create(cwd, path.join(root, "sessions"));
			const { session } = await sdk.createAgentSession({
				cwd,
				agentDir,
				authStorage,
				modelRegistry,
				model,
				settings,
				sessionManager,
				disableExtensionDiscovery: true,
				extensions: withStartTool ? [startTool] : undefined,
				skills: [],
				contextFiles: [{ path: path.join(cwd, "AGENTS.md"), content: agentsMd }],
				appendSystemPrompt: ROLE,
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: withStartTool ? ["read", "eval"] : ["read"],
			});
			try {
				if (withStartTool) {
					expect(session.getEnabledToolNames()).not.toContain(START_TOOL);
					await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
					expect(session.getEnabledToolNames()).toContain(START_TOOL);
				}
				await steps(session, settings);
				const file = sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a persisted session");
				return file;
			} finally {
				await session.dispose();
			}
		};

		// The first process builds the stored prompt and holds a `personality` change on it at minute 0; the setting goes
		// back, and the context file changes, while no process runs.
		setClock(0);
		const sessionFile = await runProcess("Build with make.", undefined, async (session, settings) => {
			await session.prompt("first");
			await reloadOverlay(
				{ session, settings, overlay },
				withPersonality("pragmatic", maxRecursionDepth),
				RELOAD_CALLS,
			);
			setClock(MINUTE_MS);
			await session.prompt("after the change");
		});
		await Bun.write(overlay, withPersonality("default", maxRecursionDepth));
		// The parent starts at minute 2 and restores the stored prompt for the held setting. After its first prompt,
		// `/tan`, run as its background job runs it: the clone parks when done.
		setClock(2 * MINUTE_MS);
		const promptedAt = released ? 6 : 3;
		let cloneId: string | undefined;
		let parentRequests = 0;
		let withheld: string[] | undefined;
		let preparedExtensions: AgentSession["preparedExtensions"];
		let cloneRestoresParent = false;
		await runProcess("Build with bazel.", sessionFile, async (parent, settings) => {
			preparedExtensions = parent.preparedExtensions;
			setClock(promptedAt * MINUTE_MS);
			await parent.prompt("after the resume");
			parentRequests = gateway.requests.length;
			withheld = parent.withheldPromptBuild;
			const realCreate = sdk.createAgentSession;
			const create = vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
				cloneId = options?.agentId;
				cloneRestoresParent = options?.tanParent === parent;
				return realCreate(options);
			});
			const manager = parent.asyncJobManager;
			if (!manager) throw new Error("Missing async job manager");
			let runJob: (() => Promise<unknown>) | undefined;
			const register = vi.spyOn(manager, "register").mockImplementation((_type, _label, run) => {
				runJob = () =>
					run({
						jobId: "tan-test",
						signal: new AbortController().signal,
						reportProgress: async () => {},
						markRunning: () => {},
					});
				return "tan-test";
			});
			// `/tan` names the clone with the small title model before it forks; as U's controller tests do, the title
			// comes back empty without a request, so the gateway's next request is the clone's.
			const title = vi.spyOn(parent, "generateTitle").mockResolvedValue(null);
			const context = {
				session: parent,
				sessionManager: parent.sessionManager,
				showHookConfirm: async () => true,
				rebuildChatFromMessages: () => {},
				settings,
				showError: (message: string) => {
					throw new Error(message);
				},
				showWarning: () => {},
				showStatus: () => {},
			} as unknown as InteractiveModeContext;
			try {
				await new TanCommandController(context).start("Check the build tool");
				if (!runJob) throw new Error("Tan did not register its job");
				await runJob();
			} finally {
				create.mockRestore();
				register.mockRestore();
				title.mockRestore();
			}
		});
		if (!cloneId) throw new Error("Expected the /tan clone's id");

		// A restarted process revives the parked clone cold, a minute later.
		setClock((promptedAt + 1) * MINUTE_MS);
		const settings = await Settings.loadIsolated({ cwd, agentDir, configFiles: [overlay] });
		const owner = {
			sessionManager: {
				getCwd: () => cwd,
				getArtifactManager: () => undefined,
				getSessionId: () => "root-session",
			},
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			preparedExtensions,
		} as unknown as AgentSession;
		const ref = AgentRegistry.global().get(cloneId);
		if (!ref?.sessionFile) throw new Error(`${cloneId} is not registered with its session file`);
		if (omitSpawns) {
			// Emulate a transcript written before /tan recorded its spawn policy.
			const edited = await editSessionRecords(ref.sessionFile, record => {
				if (record.type !== "session_init" || !Object.hasOwn(record, "spawns")) return false;
				delete record.spawns;
				return true;
			});
			expect(edited).toBeGreaterThan(0);
		}
		const parked = (await SessionManager.peekSessionInit(ref.sessionFile))?.init;
		const reviver = await createPersistedSubagentReviverFactory({
			session: owner,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
		})(ref);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
		const revived = localSession(await reviver(ref));
		cleanups.push(() => revived.dispose());
		const before = gateway.requests.length;
		requested = Promise.withResolvers<void>();
		await revived.deliverIrcMessage({ id: "irc-wake", from: "Main", to: cloneId, body: "one more", ts: before });
		await requested.promise;
		await revived.agent.waitForIdle();

		const stored = withoutCacheControl(gateway.requests[0]?.system);
		const parentRequest = gateway.requests[parentRequests - 1];
		const cloneRequest = gateway.requests[parentRequests];
		const woken = gateway.requests[before];
		if (!parentRequest || !cloneRequest || !woken) {
			throw new Error("Expected the parent's, the clone's and the revive's requests");
		}
		return {
			cwd,
			stored,
			withheld,
			parentRequest,
			cloneRequest,
			woken,
			parked,
			cloneRestoresParent,
			opening: gateway.requests[0],
		};
	}

	it("declares the stored eval tools in the /tan controller's first request while the parent holds its base", async () => {
		const { opening, stored, parentRequest, cloneRequest, cloneRestoresParent } = await parkAndRevive(false, {
			withStartTool: true,
		});
		expect(cloneRestoresParent).toBe(true);
		expect(evalToolInventory(opening)?.slice("Session tool names: ".length, -1).split(", ")).toContain(START_TOOL);
		expect(withoutCacheControl(parentRequest.system)).toBe(stored);
		expect(withoutCacheControl(cloneRequest.system)).toBe(stored);
		expect(withoutCacheControl(storedEval(parentRequest))).toBe(withoutCacheControl(storedEval(opening)));
		expect(withoutCacheControl(storedEval(cloneRequest))).toBe(withoutCacheControl(storedEval(opening)));
	}, 60_000);

	it("declares the parked eval tools in the first cold-revive request", async () => {
		const { opening, stored, cloneRequest, woken, parked } = await parkAndRevive(false, {
			withStartTool: true,
			maxRecursionDepth: 2,
		});
		expect(parked?.spawns).toBe("*");
		expect(parked?.tools).toContain(START_TOOL);
		const inventory = evalToolInventory(opening);
		expect(inventory?.slice("Session tool names: ".length, -1).split(", ")).toContain(START_TOOL);
		expect(withoutCacheControl(woken.system)).toBe(stored);
		expect(storedEval(woken).description).toContain("Subagents have separate kernels.");
		expect(evalToolInventory(woken)).toBe(evalToolInventory(cloneRequest));
		expect(evalToolInventory(woken)).toBe(inventory);
		expect(storedEval(woken).input_schema).toEqual(storedEval(cloneRequest).input_schema);
		expect(instructionSectionNotices(woken)).toEqual(instructionSectionNotices(cloneRequest));
	}, 60_000);

	it("a cold-revived clone's eval description and first request's tools equal the parked clone's", async () => {
		const { cloneRequest, woken, parked } = await parkAndRevive(false, {
			withStartTool: true,
			maxRecursionDepth: 2,
		});
		const cloneEval = storedEval(cloneRequest).description;
		expect(cloneEval).toContain("Subagents have separate kernels.");
		expect(storedEval(woken).description).toBe(cloneEval);
		expect(withoutCacheControl(woken.tools)).toBe(withoutCacheControl(cloneRequest.tools));
		expect(parked?.spawns).toBe("*");
	}, 60_000);

	it("does not advertise spawning on a cold revive of a clone whose record has no spawns field", async () => {
		const { cloneRequest, woken, parked } = await parkAndRevive(false, {
			withStartTool: true,
			omitSpawns: true,
			maxRecursionDepth: 2,
		});
		expect(parked?.spawns).toBeUndefined();
		expect(storedEval(cloneRequest).description).toContain("Subagents have separate kernels.");
		expect(storedEval(woken).description).not.toContain("Subagents have separate kernels.");
		expect(evalToolInventory(woken)).toBe(evalToolInventory(cloneRequest));
	}, 60_000);

	it("does not advertise spawning at the cold-revived depth limit even with a persisted wildcard policy", async () => {
		const { cloneRequest, woken, parked } = await parkAndRevive(false, {
			withStartTool: true,
			maxRecursionDepth: 1,
		});
		expect(parked?.spawns).toBe("*");
		expect(storedEval(cloneRequest).description).toContain("Subagents have separate kernels.");
		expect(storedEval(woken).description).not.toContain("Subagents have separate kernels.");
		expect(evalToolInventory(woken)).toBe(evalToolInventory(cloneRequest));
	}, 60_000);

	for (const released of [false, true]) {
		const when = released ? "after the parent's set-back release" : "while the parent's set-back prompt is kept";
		it(`tells no section reverted and gives the context file's live text, for a clone taken ${when}`, async () => {
			const { cwd, stored, withheld, parentRequest, cloneRequest, woken, parked } = await parkAndRevive(released);
			// Preconditions: the parent sent the stored bytes, kept (the build that goes out with its change, its held
			// setting set back) or released with its bytes kept, and its notice gave the file's new text; the clone sent a
			// copy of those bytes with no notice of its own.
			expect(withoutCacheControl(parentRequest.system)).toBe(stored);
			if (released) expect(withheld).toBeUndefined();
			else expect(withheld?.join("\n")).toContain("Build with make.");
			const parentNotices = instructionSectionNotices(parentRequest);
			expect(parentNotices).toHaveLength(1);
			expect(parentNotices[0]).toContain(path.join(cwd, "AGENTS.md"));
			expect(parentNotices[0]).toContain("Build with bazel.");
			expect(withoutCacheControl(cloneRequest.system)).toBe(stored);
			expect(instructionSectionNotices(cloneRequest)).toEqual(parentNotices);
			// The revive sends the same bytes, tells no section reverted, and gives the file's live text.
			expect(withoutCacheControl(woken.system)).toBe(stored);
			const wokenNotices = instructionSectionNotices(woken);
			for (const notice of wokenNotices) expect(notice).not.toContain("applies as your system prompt gives it");
			expect(wokenNotices).toEqual(parentNotices);
			// It read the live build the clone parked with, beside the prompt it replays, keyed on that prompt's digest.
			expect(parked?.livePromptBuild?.build.join("\n")).toContain("Build with bazel.");
			expect(parked?.livePromptBuild?.promptDigest).toMatch(/^[0-9a-f]+$/);
		}, 60_000);
	}
});
