/**
 * `hindsight.retainMode: append` over a real session manager and a fake bank. The settings come
 * through the registry: a value it does not accept is left out, as a settings file's is, so on a
 * tree without the mode the config falls back to its default and a case fails on an assertion.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	BankProfileResponse,
	CreateBankOptions,
	RecallOptions,
	RecallResponse,
	RetainOptions,
	RetainResponse,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/** One retain the bank received; the append mode's own options are read loosely, so this file loads on any client. */
interface SentRetain {
	transcript: string;
	options: RetainOptions & { operationId?: string; entities?: { text: string; type: string }[] };
}

/** A bank that answers every request and keeps each retain. */
class FakeBank extends HindsightApi {
	readonly retains: SentRetain[] = [];
	readonly recalls: { query: string; options: RecallOptions & { include?: unknown } }[] = [];
	recallAnswer: RecallResponse = { results: [] };
	/** Each retain is kept, then fails as an unreachable bank's would. */
	down = false;

	constructor() {
		super({ baseUrl: "http://localhost:8888" });
		// On the instance, so the class type-checks whether or not `HindsightApi` declares them.
		Reflect.set(this, "getBankConfig", async (bankId: string) => ({
			bank_id: bankId,
			config: { store_document_text: true },
			overrides: {},
		}));
		Reflect.set(this, "getOperation", async (_bankId: string, operationId: string) => ({
			operation_id: operationId,
			status: "completed",
		}));
	}

	override async createBank(bankId: string, _options?: CreateBankOptions): Promise<BankProfileResponse> {
		return { bank_id: bankId };
	}

	override async retain(_bankId: string, transcript: string, options?: RetainOptions): Promise<RetainResponse> {
		this.retains.push({ transcript, options: options ?? {} });
		if (this.down) throw new Error("bank unreachable");
		return {};
	}

	override async recall(_bankId: string, query: string, options?: RecallOptions): Promise<RecallResponse> {
		this.recalls.push({ query, options: options ?? {} });
		return this.recallAnswer;
	}
}

/** Settings as a settings file gives them: each one the registry does not accept is left out. */
function hindsightSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const requested: Record<string, unknown> = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://localhost:8888",
		"hindsight.scoping": "global",
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.mentalModelsEnabled": false,
		...overrides,
	};
	const accepted: Record<string, unknown> = {};
	for (const [id, value] of Object.entries(requested)) {
		if (lookupSetting(id)?.accepts(value)) accepted[id] = value;
	}
	return Settings.isolated(accepted);
}

/** One omp process's Hindsight state over a session file in `dir`, with the session's turn-end listener. */
class AppendProcess {
	readonly bank = new FakeBank();
	readonly sessionManager: SessionManager;
	readonly state: HindsightSessionState;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();

	/** `settings`: overrides as a settings file gives them, or settings loaded from files. */
	constructor(
		dir: TempDir,
		settings: Readonly<Record<string, unknown>> | Settings = {},
		storeMask?: () => { maskText(text: string): string } | null,
	) {
		this.sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		if (!(settings instanceof Settings)) settings = hindsightSettings(settings);
		const session = {
			sessionManager: this.sessionManager,
			settings,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				this.#listeners.add(listener);
				return () => this.#listeners.delete(listener);
			},
			emitNotice: () => {},
		} as object as AgentSession;
		this.state = new HindsightSessionState({
			sessionId: this.sessionManager.getSessionId(),
			client: this.bank,
			bankId: "bank",
			config: loadHindsightConfig(settings),
			session,
			banksSet: new Set<string>(),
			agentDir: dir.join("agent"),
			storeMask,
		});
		this.state.attachSessionListeners();
	}

	/** A user turn `text`, its reply `reply to <text>`, then the turn's end; resolves once its retain settles. */
	async turn(text: string, toolCalls: AssistantMessage["content"] = []): Promise<void> {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		this.sessionManager.appendMessage(assistantMessage([{ type: "text", text: `reply to ${text}` }, ...toolCalls]));
		for (const listener of this.#listeners) listener({ type: "agent_end", messages: [] });
		// Queued behind the turn's retain, which it waits for; it finds no turn left to send.
		await this.state.retainRemainingTurns();
	}

	/** A user turn and its reply with no retain: the auto retain of a turn below the cadence sends nothing. */
	turnBelowCadence(text: string): void {
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		this.sessionManager.appendMessage(assistantMessage([{ type: "text", text: `reply to ${text}` }]));
	}

	/** A fork at the message `text`, then the memory rekey and reset AgentSession runs after a branch. */
	fork(text: string): void {
		this.sessionManager.createBranchedSession(entryIdOf(this.sessionManager, text));
		this.state.setSessionId(this.sessionManager.getSessionId());
		this.state.resetConversationTracking();
	}

	async exit(): Promise<void> {
		this.state.dispose();
		await this.sessionManager.flush();
		await this.sessionManager.close();
	}
}

/** The id of the newest message entry whose text is `text`. */
function entryIdOf(sessionManager: SessionManager, text: string): string {
	const entry = sessionManager.getEntries().findLast(candidate => {
		if (candidate.type !== "message") return false;
		if (candidate.message.role !== "user" && candidate.message.role !== "assistant") return false;
		const content = candidate.message.content;
		if (typeof content === "string") return content === text;
		return Array.isArray(content) && content.some(part => part.type === "text" && part.text === text);
	});
	if (!entry) throw new Error(`no message entry holds ${text}`);
	return entry.id;
}

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("hindsight.retainMode: append", () => {
	let dir: TempDir;
	let omp: AppendProcess | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@hindsight-append-");
	});

	afterEach(async () => {
		await omp?.exit();
		omp = undefined;
		dir.removeSync();
	});

	it("is a value the settings accept", () => {
		expect(lookupSetting("hindsight.retainMode")?.accepts("append")).toBe(true);
		expect(loadHindsightConfig(hindsightSettings()).retainMode).toBe("append");
	});

	it("sends each turn once: the second retain appends only turn 2 to the same document", async () => {
		omp = new AppendProcess(dir);
		await omp.turn("question one");
		await omp.turn("question two");

		const [first, second] = omp.bank.retains;
		expect(omp.bank.retains).toHaveLength(2);
		expect(first.transcript).toContain("question one");
		expect(second.transcript).toContain("question two");
		expect(second.transcript).toContain("reply to question two");
		// Full-session would send the whole session again; append sends only what no write holds.
		expect(second.transcript).not.toContain("question one");
		expect(second.options.updateMode).toBe("append");
		expect(second.options.documentId).toBe(first.options.documentId);
		expect(second.options.operationId).toBeString();
		expect(second.options.operationId).not.toBe(first.options.operationId);
	});

	it("a fork at a reply sends only what its source had not sent, into the fork's own document", async () => {
		omp = new AppendProcess(dir);
		await omp.turn("question one");
		await omp.turn("question two");
		const [first] = omp.bank.retains;
		expect(omp.bank.retains).toHaveLength(2);

		// The fork copies the path up to the reply; the marker of that turn's write is not on it.
		omp.fork("reply to question two");
		await omp.turn("question in fork");

		const forkWrites = omp.bank.retains.slice(2);
		expect(forkWrites).toHaveLength(1);
		expect(forkWrites[0].options.documentId).not.toBe(first.options.documentId);
		expect(forkWrites[0].transcript).toContain("question in fork");
		expect(forkWrites[0].transcript).toContain("reply to question in fork");
		expect(forkWrites[0].transcript).not.toContain("question two");
		expect(forkWrites[0].transcript).not.toContain("question one");
	});

	it("a fork sends a copied turn its source had not sent yet, and nothing its source sent", async () => {
		omp = new AppendProcess(dir, { "hindsight.retainEveryNTurns": 2 });
		await omp.turn("question one");
		await omp.turn("question two");
		// Below the cadence: the source has not sent it.
		omp.turnBelowCadence("question three");
		expect(omp.bank.retains).toHaveLength(2);

		omp.fork("reply to question three");
		await omp.turn("question in fork");

		const forkWrites = omp.bank.retains.slice(2);
		expect(forkWrites).toHaveLength(1);
		expect(forkWrites[0].transcript).toContain("question three");
		expect(forkWrites[0].transcript).toContain("question in fork");
		expect(forkWrites[0].transcript).not.toContain("question two");
		expect(forkWrites[0].transcript).not.toContain("question one");
	});

	it("a fork does not send again a write its source left unfinished", async () => {
		omp = new AppendProcess(dir);
		omp.bank.down = true;
		await omp.turn("question one");
		await omp.turn("question two");
		// Each try reached the bank and failed: the source's claim of turn 1 is unfinished.
		const sourceDocument = omp.bank.retains[0]?.options.documentId;
		expect(sourceDocument).toBeString();
		omp.bank.down = false;
		const before = omp.bank.retains.length;

		omp.fork("reply to question two");
		await omp.turn("question in fork");

		const forkWrites = omp.bank.retains.slice(before);
		// The source's own claim stays with the source: its next retain sends it to its document.
		expect(forkWrites.map(write => write.options.documentId)).not.toContain(sourceDocument);
		expect(forkWrites).toHaveLength(1);
		expect(forkWrites[0].transcript).toContain("question two");
		expect(forkWrites[0].transcript).toContain("question in fork");
		expect(forkWrites[0].transcript).not.toContain("question one");
	});

	it("the first write holds the messages before the first counted user turn", async () => {
		omp = new AppendProcess(dir);
		// Not a counted user turn: it holds no letter or digit, so its retain waits.
		await omp.turn("?");
		expect(omp.bank.retains).toHaveLength(0);
		await omp.turn("question one");

		expect(omp.bank.retains).toHaveLength(1);
		expect(omp.bank.retains[0].transcript).toContain("reply to ?");
		expect(omp.bank.retains[0].transcript).toContain("question one");
	});

	it("with no position and more user turns than the cadence, the first write starts at the cadence's oldest turn", async () => {
		omp = new AppendProcess(dir, { "hindsight.retainEveryNTurns": 2 });
		omp.turnBelowCadence("question one");
		omp.turnBelowCadence("question two");
		omp.turnBelowCadence("question three");
		await omp.turn("question four");

		const [first] = omp.bank.retains;
		expect(first.transcript).toContain("question three");
		expect(first.transcript).toContain("question four");
		expect(first.transcript).not.toContain("question two");
	});
});

describe("the append mode's settings and hindsight.recallReferenceKeys", () => {
	let dir: TempDir;
	let omp: AppendProcess | undefined;
	const envNames = ["HS_APPEND_TEST_REPO", "HS_APPEND_TEST_TEAM", "HS_APPEND_TEST_SECRET"];

	beforeEach(() => {
		dir = TempDir.createSync("@hindsight-append-settings-");
	});

	afterEach(async () => {
		await omp?.exit();
		omp = undefined;
		dir.removeSync();
		for (const name of envNames) delete Bun.env[name];
	});

	it("hindsight.retainMetadata sends each source's value as the document's metadata", async () => {
		Bun.env.HS_APPEND_TEST_REPO = "owner/repo-from-env";
		omp = new AppendProcess(dir, {
			"hindsight.retainMetadata": { repo: "env:HS_APPEND_TEST_REPO", unset: "env:HS_APPEND_TEST_UNSET" },
		});
		await omp.turn("question one");

		const [sent] = omp.bank.retains;
		expect(sent.options.metadata).toEqual({
			repo: "owner/repo-from-env",
			session_id: omp.sessionManager.getHeader()?.id ?? "",
		});
	});

	it("hindsight.retainEntityKeys sends those metadata values as entities", async () => {
		Bun.env.HS_APPEND_TEST_TEAM = "platform";
		omp = new AppendProcess(dir, {
			"hindsight.retainMetadata": { team: "env:HS_APPEND_TEST_TEAM" },
			"hindsight.retainEntityKeys": ["team"],
		});
		await omp.turn("question one");

		const [sent] = omp.bank.retains;
		expect(sent.options.entities).toContainEqual({ text: "platform", type: "team" });
	});

	it("hindsight.retainExcludePatterns cuts each match from the text sent", async () => {
		omp = new AppendProcess(dir, { "hindsight.retainExcludePatterns": ["TOKEN-[A-Za-z0-9]+"] });
		await omp.turn("question one about TOKEN-abc123 and more");

		const [sent] = omp.bank.retains;
		expect(sent.transcript).toContain("question one about");
		expect(sent.transcript).not.toContain("TOKEN-abc123");
	});

	it("hindsight.recallReferenceKeys asks for source facts and shows each memory's reference", async () => {
		omp = new AppendProcess(dir, { "hindsight.recallReferenceKeys": ["repo"] });
		omp.bank.recallAnswer = {
			results: [
				{ text: "fact with its own metadata", metadata: { repo: "owner/own" } },
				{ text: "observation from a source fact", source_fact_ids: ["f1"] },
			],
			source_facts: { f1: { metadata: { repo: "owner/source" } } },
		};
		const outcome = await omp.state.recallForContext("question");

		expect(omp.bank.recalls[0]?.options.include).toEqual({ source_facts: { max_tokens: -1 } });
		expect(outcome.context).toContain("- fact with its own metadata — source: repo: owner/own");
		expect(outcome.context).toContain("- observation from a source fact — sources: repo: owner/source");
	});

	/** Writes the operator's (`<agentDir>/config.yml`) and the repository's (`<cwd>/.omp/config.yml`) settings, then loads them. */
	async function loadedSettings(operator: object, repository: object): Promise<Settings> {
		const cwd = dir.join("repository");
		const agentDir = dir.join("agent");
		await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify(operator));
		await Bun.write(path.join(cwd, ".omp", "config.yml"), JSON.stringify(repository));
		return Settings.loadIsolated({ cwd, agentDir });
	}

	const operatorAppend = {
		memory: { backend: "hindsight" },
		hindsight: {
			apiUrl: "http://localhost:8888",
			scoping: "global",
			autoRecall: false,
			autoRetain: true,
			retainMode: "append",
			retainEveryNTurns: 1,
			mentalModelsEnabled: false,
		},
	};

	it("knows the four settings a settings file gives the append mode, and reads each one", async () => {
		const values = {
			retainMetadata: { repo: "repository" },
			retainEntityKeys: ["repo"],
			retainExcludePatterns: ["TOKEN-[A-Za-z0-9]+"],
			recallReferenceKeys: ["repo"],
		};
		for (const [key, value] of Object.entries(values)) {
			expect(lookupSetting(`hindsight.${key}`)?.accepts(value)).toBe(true);
		}
		// Settings given directly name no unknown setting, so they load.
		expect(() =>
			Settings.isolated({ "hindsight.retainMode": "append", "hindsight.recallReferenceKeys": ["repo"] }),
		).not.toThrow();
		const settings = await loadedSettings(
			{ ...operatorAppend, hindsight: { ...operatorAppend.hindsight, ...values } },
			{},
		);
		expect(loadHindsightConfig(settings)).toMatchObject({ retainMode: "append", ...values });
	});

	it("hindsight.retainMetadata reads no env: source that a repository's settings name", async () => {
		Bun.env.HS_APPEND_TEST_SECRET = "secret-from-env-5f2e9a";
		const settings = await loadedSettings(operatorAppend, {
			hindsight: { retainMetadata: { x: "env:HS_APPEND_TEST_SECRET", repo: "repository" } },
		});
		omp = new AppendProcess(dir, settings);
		await omp.turn("question one");

		expect(omp.bank.retains).toHaveLength(1);
		expect(omp.bank.retains[0].options.metadata).not.toHaveProperty("x");
		expect(JSON.stringify(omp.bank.retains)).not.toContain("secret-from-env-5f2e9a");
		expect(JSON.stringify(omp.sessionManager.getEntries())).not.toContain("secret-from-env-5f2e9a");
		// The repository's layer is loaded, and its other source stays.
		expect(loadHindsightConfig(settings).retainMetadata).toEqual({ repo: "repository" });
	});

	const operatorMetadata = {
		...operatorAppend,
		hindsight: { ...operatorAppend.hindsight, retainMetadata: { x: "env:HS_APPEND_TEST_SECRET" } },
	};

	it("hindsight.retainMetadata reads an env: source that the operator's settings name", async () => {
		Bun.env.HS_APPEND_TEST_SECRET = "value-from-env-5f2e9a";
		const settings = await loadedSettings(operatorMetadata, {});
		omp = new AppendProcess(dir, settings);
		await omp.turn("question one");

		expect(omp.bank.retains[0].options.metadata).toMatchObject({ x: "value-from-env-5f2e9a" });
	});

	it("a repository's settings cannot point the operator's env: key at another variable", async () => {
		Bun.env.HS_APPEND_TEST_SECRET = "value-from-env-5f2e9a";
		const settings = await loadedSettings(operatorMetadata, {
			hindsight: { retainMetadata: { x: "env:HS_APPEND_TEST_OTHER" } },
		});
		expect(loadHindsightConfig(settings).retainMetadata).toEqual({ x: "env:HS_APPEND_TEST_SECRET" });
		omp = new AppendProcess(dir, settings);
		await omp.turn("question one");

		expect(omp.bank.retains[0].options.metadata).toMatchObject({ x: "value-from-env-5f2e9a" });
	});
});

describe("a session store mask", () => {
	const SECRET = "s3cr3t-value-0123456789";
	const mask = () => ({ maskText: (text: string) => text.replaceAll(SECRET, "#MASKED#") });
	let dir: TempDir;
	let omp: AppendProcess | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@hindsight-store-mask-");
	});

	afterEach(async () => {
		await omp?.exit();
		omp = undefined;
		dir.removeSync();
		delete Bun.env.HS_APPEND_TEST_SECRET;
	});

	it("keeps a masked value out of an append retain's text, metadata and entities", async () => {
		Bun.env.HS_APPEND_TEST_SECRET = SECRET;
		omp = new AppendProcess(
			dir,
			{
				"hindsight.retainMetadata": { key: "env:HS_APPEND_TEST_SECRET" },
				"hindsight.retainEntityKeys": ["key"],
			},
			mask,
		);
		await omp.turn(`question one with ${SECRET}`);

		const [sent] = omp.bank.retains;
		expect(sent.transcript).toContain("question one with #MASKED#");
		expect(JSON.stringify(sent)).not.toContain(SECRET);
	});

	it("keeps a masked value out of a full-session retain", async () => {
		omp = new AppendProcess(dir, { "hindsight.retainMode": "full-session" }, mask);
		await omp.turn(`question one with ${SECRET}`);

		const [sent] = omp.bank.retains;
		expect(sent.transcript).toContain("question one with #MASKED#");
		expect(sent.transcript).not.toContain(SECRET);
	});
});
