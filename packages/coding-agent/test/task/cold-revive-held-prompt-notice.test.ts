/**
 * A cold revive does not tell a subagent that a held prompt change was undone.
 *
 * A subagent's first process sends prompt H. A later process renders prompt P, keeps H in the system prompt for its
 * warm cache entry, and tells P in a hidden notice over H. Its model calls still run on H, so the stored contract
 * (`session_init`) keeps H. A cold revive then builds the session from that contract, and its first turn must not
 * carry a second notice that holds H: the model was told P, and nothing took P back.
 */
import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { TempDir } from "@oh-my-pi/pi-utils";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
} from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { localSession } from "../helpers/local-session";

const ID = "Worker";
const MODEL = "anthropic/claude-opus-5-5";
const PROMPT_CHANGE_NOTICE = '<system-notice id="system-prompt-change">';
const HELD = "You check the parser.\n\n# Rules\nBuild with make.";
const CHANGED = "You check the parser.\n\n# Rules\nBuild with ninja.";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	AgentRegistry.global().unregister(ID);
});

/** Each prompt-change notice the messages of `request` carry, as its whole text block, oldest first. */
function promptChangeNotices(request: MessagesRequest): string[] {
	const notices: string[] = [];
	const visit = (value: unknown): void => {
		if (typeof value === "string") {
			if (value.trimStart().startsWith(PROMPT_CHANGE_NOTICE)) notices.push(value);
		} else if (Array.isArray(value)) {
			for (const item of value) visit(item);
		} else if (typeof value === "object" && value !== null) {
			if ("text" in value && typeof value.text === "string") visit(value.text);
			else if ("content" in value) visit(value.content);
		}
	};
	visit(request.messages);
	return notices;
}

/** Records each request the gateway gets; each reply writes the one-hour cache entry, so the next process finds it warm. */
function recordRequests(): MessagesRequest[] {
	const requests: MessagesRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (String(input) !== `${GATEWAY}/v1/messages`) throw new Error(`Unexpected request to ${String(input)}`);
			requests.push(JSON.parse(requestBodyText(init) ?? "{}") as MessagesRequest);
			return answer(requests.length, { cacheWriteTokens: 100, cacheWriteTtl: "1h" });
		}),
	);
	return requests;
}

interface Fixture {
	dir: TempDir;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settings: Settings;
	file: string;
}

/** One process of the subagent on its transcript: its prompt is `block`, and it takes one turn. */
async function runProcess(fixture: Fixture, block: string, text: string, first: boolean): Promise<void> {
	const sessionManager = await SessionManager.open(fixture.file, undefined, undefined, {
		initialCwd: fixture.dir.path(),
		parentSession: fixture.dir.join("parent.jsonl"),
		suppressBreadcrumb: true,
	});
	const { session } = await createAgentSession({
		...gatewaySessionOptions(fixture.dir),
		sessionManager,
		authStorage: fixture.authStorage,
		modelRegistry: fixture.modelRegistry,
		settings: fixture.settings,
		model: fixture.modelRegistry.find("anthropic", "claude-opus-5-5"),
		toolNames: ["read"],
		systemPrompt: () => [block],
		skills: [],
		contextFiles: [],
	});
	try {
		// The contract a spawn stores, as the executor writes it after the session is built.
		if (first) {
			sessionManager.appendSessionInit({
				systemPrompt: session.agent.state.systemPrompt,
				task: "Check the parser.",
				tools: session.getEnabledToolNames(),
				resolvedModel: MODEL,
			});
		}
		await session.prompt(text);
	} finally {
		await session.dispose();
	}
}

/** Cold-revives the subagent from its transcript, as a killed or parked agent comes back, and takes one turn. */
async function reviveAndPrompt(fixture: Fixture): Promise<void> {
	const ref = AgentRegistry.global().register({
		id: ID,
		displayName: ID,
		kind: "sub",
		parentId: "Main",
		status: "parked",
		session: null,
		sessionFile: fixture.file,
	});
	const root = {
		sessionManager: {
			getCwd: () => fixture.dir.path(),
			getArtifactManager: () => undefined,
			getSessionId: () => "root-session",
			getStorage: () => new FileSessionStorage(),
		},
		sessionFile: fixture.dir.join("parent.jsonl"),
		effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		getSessionAgents: () => [],
	} as unknown as AgentSession;
	const reviver = await createPersistedSubagentReviverFactory({
		session: root,
		authStorage: fixture.authStorage,
		modelRegistry: fixture.modelRegistry,
		settings: fixture.settings,
		enableLsp: false,
	})(ref);
	if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
	const session = localSession(await reviver(ref));
	try {
		await session.prompt("third");
	} finally {
		await session.dispose();
	}
}

it("tells a cold-revived subagent no notice that takes back the prompt change it was told", async () => {
	const dir = TempDir.createSync("@pi-revive-held-notice-");
	cleanups.push(() => dir.removeSync());
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	const fixture: Fixture = {
		dir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
		settings: Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": false }),
		file: path.join(dir.join("parent"), `${ID}.jsonl`),
	};
	const requests = recordRequests();

	await runProcess(fixture, HELD, "first", true);
	await runProcess(fixture, CHANGED, "second", false);
	const [, changed] = requests;
	if (!changed) throw new Error("Expected the second process's request");
	// Precondition: the second process keeps H for its warm cache entry and tells P.
	expect(JSON.stringify(changed.system)).toContain("Build with make.");
	const told = promptChangeNotices(changed);
	expect(told).toHaveLength(1);
	expect(told[0]).toContain("Build with ninja.");

	await reviveAndPrompt(fixture);
	const revived = requests.at(-1);
	if (!revived || requests.length !== 3) throw new Error("Expected one request from the revived subagent");
	expect(promptChangeNotices(revived)).toEqual(told);
}, 60_000);
