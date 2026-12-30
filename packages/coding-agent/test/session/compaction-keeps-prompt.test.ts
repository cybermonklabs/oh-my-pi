/**
 * Input the session accepted stands in the transcript once, in its place, whatever interrupts its turn.
 *
 * A manual compaction can interrupt a prompt before its request went out. The model then answers it once, whatever
 * becomes of the compaction. Before, such a prompt was in no session file, and a compaction that committed also took it
 * from the model, with no word to anyone.
 *
 * A steer can go to the model while the reply before it still waits for its request capture, and is stored after that
 * reply. A compaction or an abort in that time used to drop it from the transcript.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ProviderRequestCapture } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	pendingRequestCaptures,
	ProviderRequestCaptureTurn,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";

const MODEL = buildModel({
	id: "gpt-4o-mini",
	name: "gpt-4o-mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

/** What becomes of the compaction. */
type Outcome = "succeeds" | "has nothing to compact" | "fails" | "is cancelled";
/** Where the turn that takes `SECOND` stands when the interruption starts. */
type Moment =
	| "its run has started"
	| "its credential is awaited"
	| "a listener gets its start event"
	| "its request is out";

const FILLER = "filler ".repeat(1500);
const count = (text: string, word: string): number => text.split(word).length - 1;

/** The text of an entry a model reads as input: a user message or a custom one. */
function inputText(entry: SessionEntry): string {
	const content =
		entry.type === "message" && entry.message.role === "user"
			? entry.message.content
			: entry.type === "custom_message"
				? entry.content
				: "";
	return typeof content === "string" ? content : content.map(part => (part.type === "text" ? part.text : "")).join("");
}

class Rig {
	session!: AgentSession;
	manager!: SessionManager;
	/** Bodies of the turns' own requests, without the compaction's. */
	readonly requests: string[] = [];
	/** Input messages the session's listeners saw end. */
	readonly seen: string[] = [];
	readonly #dir = TempDir.createSync("@compaction-keeps-prompt-");
	readonly #auth = createInMemoryAuthStorage();
	#credential?: { readonly asked: PromiseWithResolvers<void>; readonly given: PromiseWithResolvers<void> };
	#request?: PromiseWithResolvers<void>;
	/** Runs when the compaction asks for its summary, which then never comes. */
	onSummary?: () => void;

	private constructor(readonly outcome: Outcome) {}

	static async open(outcome: Outcome, settings: { autoContinue?: boolean } = {}): Promise<Rig> {
		const rig = new Rig(outcome);
		rig.#auth.keys.setRuntime("openai", "test-key");
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch((_input, init) => rig.#answer(init)));
		rig.manager = SessionManager.create(rig.#dir.path(), rig.#dir.path());
		({ session: rig.session } = await createAgentSession({
			cwd: rig.#dir.path(),
			agentDir: rig.#dir.path(),
			authStorage: rig.#auth,
			modelRegistry: new ModelRegistry(rig.#auth, rig.#dir.join("models.yml")),
			sessionManager: rig.manager,
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 100,
				"compaction.methodOrder": ["soft"],
				"compaction.autoContinue": settings.autoContinue ?? true,
			}),
			model: MODEL,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			getApiKey: async () => {
				const credential = rig.#credential;
				rig.#credential = undefined;
				credential?.asked.resolve();
				await credential?.given.promise;
				return "test-key";
			},
		}));
		for (const text of outcome === "has nothing to compact" ? ["EARLIER"] : ["EARLIER", "more", "again"]) {
			await rig.session.prompt(outcome === "has nothing to compact" ? text : `${text} ${FILLER}`);
			await rig.session.waitForIdle();
		}
		rig.requests.length = 0;
		rig.session.subscribe(event => {
			if (event.type !== "message_end") return;
			const { message } = event;
			if (message.role !== "user" && message.role !== "custom") return;
			rig.seen.push(
				typeof message.content === "string"
					? message.content
					: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
			);
		});
		return rig;
	}

	async #answer(init: RequestInit | undefined): Promise<Response> {
		const body = String(init?.body ?? "");
		const untilAborted = (): Promise<never> => {
			const aborted = Promise.withResolvers<never>();
			if (init?.signal?.aborted) aborted.reject(init.signal.reason);
			init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason), { once: true });
			return aborted.promise;
		};
		if (body.includes("<conversation>")) {
			if (this.outcome === "fails") return new Response('{"error":{"message":"no summary"}}', { status: 400 });
			const stop = this.outcome === "is cancelled" ? () => this.session.abortCompaction() : this.onSummary;
			if (stop) {
				const never = untilAborted();
				stop();
				return never;
			}
		} else {
			this.requests.push(body);
			const held = body.includes("SECOND") ? this.#request : undefined;
			if (held) {
				this.#request = undefined;
				held.resolve();
				return untilAborted();
			}
		}
		const chunk = {
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	}

	/**
	 * Starts `prompt`, starts a compaction (or `by`) at `moment` of its turn, runs `during` as soon as that runs, and
	 * waits for everything. Answers how the compaction ended and what the prompt returned.
	 */
	async interrupt<T>(
		moment: Moment,
		prompt: () => Promise<T>,
		steps: {
			before?: () => Promise<unknown>;
			during?: () => Promise<unknown>;
			by?: () => Promise<unknown>;
		} = {},
	): Promise<{ prompted: T; compaction: string }> {
		const credential = { asked: Promise.withResolvers<void>(), given: Promise.withResolvers<void>() };
		const reached = moment === "its credential is awaited" ? credential.asked : Promise.withResolvers<void>();
		let compacting: Promise<string> | undefined;
		const compact = () =>
			(compacting ??= (steps.by?.() ?? this.session.compact()).then(
				() => "done",
				(error: Error) => error.name,
			));
		if (moment === "its credential is awaited") this.#credential = credential;
		if (moment === "its request is out") this.#request = reached;
		const unsubscribe = this.session.subscribe(event => {
			if (moment === "its run has started" && event.type === "agent_start") reached.resolve();
			if (moment === "a listener gets its start event" && event.type === "message_start") {
				// At once: its end event is the next thing the run delivers.
				void compact();
				reached.resolve();
			}
		});
		const prompting = prompt();
		await reached.promise;
		unsubscribe();
		await steps.before?.();
		void compact();
		const during = steps.during?.();
		await nextTurn();
		credential.given.resolve();
		const prompted = await prompting;
		const compaction = await compact();
		await during;
		await this.session.waitForIdle();
		return { prompted, compaction };
	}

	/**
	 * Lets the model take `steer` while the reply before it waits for its request capture, and interrupts the turn. The
	 * capture ends right after the interruption began, or when `by` ends it.
	 */
	async interruptBehindCapture(
		steer: () => Promise<unknown>,
		by?: (endCapture: () => void) => Promise<unknown>,
		endedBy: "this" | "by" = "this",
	): Promise<{ compaction: string }> {
		const capture = Promise.withResolvers<ProviderRequestCapture>();
		const endCapture = () => capture.resolve({ status: "UNCAPTURED", reason: "fixture capture ended" });
		class HeldCapture extends ProviderRequestCaptureTurn {
			override finish(): Promise<ProviderRequestCapture> {
				return capture.promise;
			}
		}
		const unsubscribe = this.session.agent.subscribe(event => {
			if (event.type !== "message_end") return;
			if (event.message.role === "user") void steer();
			if (event.message.role !== "assistant") return;
			pendingRequestCaptures.set(event.message, new HeldCapture(this.manager, ""));
			unsubscribe();
		});
		return this.interrupt("its request is out", () => this.session.prompt("PREVIOUS"), {
			by: by && (() => by(endCapture)),
			during: async () => {
				await nextTurn();
				if (endedBy === "this") endCapture();
			},
		});
	}

	/** Position on the branch of each input entry that holds `text`. */
	entriesWith(text: string): number[] {
		return this.manager.getBranch().flatMap((entry, index) => (inputText(entry).includes(text) ? [index] : []));
	}

	/** Position on the branch of each finished reply. */
	replies(): number[] {
		return this.manager
			.getBranch()
			.flatMap((entry, index) =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop"
					? [index]
					: [],
			);
	}

	/** The context a process that opens the session file again starts with. */
	async reopened(): Promise<string> {
		const file = this.manager.getSessionFile();
		if (!file) throw new Error("the session has no file");
		await this.session.dispose();
		const again = await SessionManager.open(file);
		try {
			return JSON.stringify(again.buildSessionContext().messages);
		} finally {
			await again.close();
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		if (!this.session.isDisposed) await this.session.dispose();
		await this.manager.close();
		this.#auth.close();
		this.#dir.removeSync();
	}
}

/** The file of a new session in another project: a switch to it asks `onCwdChange`. */
async function sessionIn(project: TempDir): Promise<string> {
	const manager = SessionManager.create(project.path(), project.path());
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	await manager.close();
	if (!file) throw new Error("the session has no file");
	return file;
}

function nextTurn(): Promise<void> {
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	return turn.promise;
}

const ENDS: Record<Outcome, string> = {
	succeeds: "done",
	"has nothing to compact": "ManualCompactionNoOpError",
	fails: "ProviderHttpError",
	"is cancelled": "CompactionCancelledError",
};
const OUTCOMES = Object.keys(ENDS) as Outcome[];
const UNSENT = ["its run has started", "its credential is awaited"] as const;

describe("a prompt whose turn a manual compaction interrupts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const outcome of OUTCOMES) {
		it.each(UNSENT)(
			`is stored and answered once when the compaction ${outcome} (it starts when %s)`,
			async moment => {
				await using rig = await Rig.open(outcome);
				const { prompted, compaction } = await rig.interrupt(moment, () => rig.session.prompt("SECOND"));

				expect({ prompted, compaction }).toEqual({ prompted: true, compaction: ENDS[outcome] });
				// One request carries it, once: none left before the compaction.
				expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
				expect(rig.seen).toEqual(["SECOND"]);
				const stored = rig.entriesWith("SECOND");
				expect(stored).toHaveLength(1);
				// In its place: after every earlier turn, before the compaction and before its own reply.
				const branch = rig.manager.getBranch();
				const compactionAt = branch.findIndex(entry => entry.type === "compaction");
				expect(compactionAt === -1 ? outcome !== "succeeds" : compactionAt > stored[0]).toBe(true);
				const replies = rig.replies();
				expect(replies.filter(at => at > stored[0])).toEqual([replies.at(-1)!]);
				expect(count(await rig.reopened(), "SECOND")).toBe(1);
			},
		);

		it(`is stored once when the compaction ${outcome} after the request went out`, async () => {
			await using rig = await Rig.open(outcome);
			const { prompted, compaction } = await rig.interrupt("its request is out", () => rig.session.prompt("SECOND"));

			expect({ prompted, compaction }).toEqual({ prompted: true, compaction: ENDS[outcome] });
			// The model had it before the interruption: only a compaction that leaves a session to go on with resumes.
			const resumes = outcome === "succeeds" || outcome === "has nothing to compact";
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual(resumes ? [1, 1] : [1]);
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(count(await rig.reopened(), "SECOND")).toBe(1);
		});
	}

	it.each(["succeeds", "fails"] as const)(
		"is stored and answered once when a listener compacts at its start event (the compaction %s)",
		async outcome => {
			await using rig = await Rig.open(outcome);
			let starts = 0;
			rig.session.subscribe(event => {
				if (event.type === "message_start" && event.message.role === "user") starts++;
			});
			await rig.interrupt("a listener gets its start event", () => rig.session.prompt("SECOND"));
			expect(starts).toBe(1);
			expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			expect(rig.replies().at(-1)).toBeGreaterThan(rig.entriesWith("SECOND")[0]);
		},
	);

	it.each([true, false])("does not follow a session switch whose hook compacts (allowed: %p)", async allowed => {
		await using rig = await Rig.open("succeeds");
		using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
		const target = await sessionIn(otherProject);
		await rig.interrupt("a listener gets its start event", () => rig.session.prompt("SECOND"), {
			by: () =>
				rig.session.switchSession(target, {
					onCwdChange: async () => {
						await rig.session.compact(undefined, { suppressContinuation: true }).catch(() => {});
						return allowed;
					},
				}),
		});
		expect(rig.manager.getSessionFile() === target).toBe(allowed);
		await rig.manager.flush();
		expect(await Bun.file(target).text()).not.toContain("SECOND");
	});

	it("is answered with automatic continuation off, since the model never had it", async () => {
		await using rig = await Rig.open("succeeds", { autoContinue: false });
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"));
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(rig.replies().at(-1)).toBeGreaterThan(rig.entriesWith("SECOND")[0]);
	});

	it.each(OUTCOMES)("goes to the model ahead of a prompt sent during a compaction that %s", async outcome => {
		await using rig = await Rig.open(outcome);
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			during: () => rig.session.prompt("THIRD"),
		});
		// The later prompt takes the session, so its turn answers both.
		expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		expect(rig.requests[0].indexOf("SECOND")).toBeLessThan(rig.requests[0].indexOf("THIRD"));
		expect(rig.seen).toEqual(["SECOND", "THIRD"]);
		const context = await rig.reopened();
		expect([count(context, "SECOND"), count(context, "THIRD")]).toEqual([1, 1]);
	});

	it.each(OUTCOMES)("keeps a steer queued before a compaction that %s", async outcome => {
		await using rig = await Rig.open(outcome);
		await rig.interrupt("its credential is awaited", () => rig.session.prompt("SECOND"), {
			before: () => rig.session.steer("STEERED"),
		});
		const last = rig.requests.at(-1)!;
		expect([count(last, "SECOND"), count(last, "STEERED")]).toEqual([1, 1]);
		expect(last.indexOf("SECOND")).toBeLessThan(last.indexOf("STEERED"));
		expect(rig.seen).toEqual(["SECOND", "STEERED"]);
		const context = await rig.reopened();
		expect([count(context, "SECOND"), count(context, "STEERED")]).toEqual([1, 1]);
	});

	it.each(["user", "custom"] as const)(
		"stays stored once, unanswered, when an abort stops the compaction too (%s message)",
		async kind => {
			await using rig = await Rig.open("succeeds");
			const send = () =>
				kind === "user"
					? rig.session.prompt("SECOND")
					: rig.session.promptCustomMessage({
							customType: "probe",
							content: "SECOND",
							display: true,
							attribution: "user",
						});
			rig.onSummary = () => void rig.session.abort();
			const { compaction } = await rig.interrupt("its credential is awaited", send);
			expect(compaction).toBe("CompactionCancelledError");
			// The abort stops the turn for good; the next prompt carries what it left.
			expect(rig.requests).toEqual([]);
			expect(rig.seen).toEqual(["SECOND"]);
			expect(rig.entriesWith("SECOND")).toHaveLength(1);
			await rig.session.prompt("THIRD");
			await rig.session.waitForIdle();
			expect(rig.requests.map(body => [count(body, "SECOND"), count(body, "THIRD")])).toEqual([[1, 1]]);
		},
	);

	it.each([
		{
			name: "a tagged prompt",
			send: (session: AgentSession) => session.prompt("SECOND", { tag: "message-7" }),
		},
		{
			name: "a custom message that starts a turn",
			send: (session: AgentSession) =>
				session.promptCustomMessage({ customType: "probe", content: "SECOND", display: true, attribution: "user" }),
		},
	])("covers $name", async ({ send }) => {
		await using rig = await Rig.open("succeeds");
		await rig.interrupt("its credential is awaited", () => send(rig.session));
		expect(rig.requests.map(body => count(body, "SECOND"))).toEqual([1]);
		expect(rig.seen).toEqual(["SECOND"]);
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
		expect(count(await rig.reopened(), "SECOND")).toBe(1);
	});
});

describe("a steer the model took while the reply before it waits for its request capture", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const steers = {
		user: (session: AgentSession) => session.steer("SECOND"),
		custom: (session: AgentSession) =>
			session.sendCustomMessage(
				{ customType: "probe", content: "SECOND", display: true, attribution: "user" },
				{ deliverAs: "steer", triggerTurn: true },
			),
	};

	it.each(
		[...OUTCOMES, "an abort" as const]
			.map((interruption): { kind: keyof typeof steers; interruption: Outcome | "an abort" } => ({
				kind: "user",
				interruption,
			}))
			// A custom message is stored on a path of its own.
			.concat({ kind: "custom", interruption: "an abort" }),
	)("is stored once, after that reply ($kind message, $interruption)", async ({ kind, interruption }) => {
		const abort = interruption === "an abort";
		await using rig = await Rig.open(abort ? "succeeds" : interruption);
		const { compaction } = await rig.interruptBehindCapture(
			() => steers[kind](rig.session),
			abort ? () => rig.session.abort() : undefined,
		);

		expect(compaction).toBe(abort ? "done" : ENDS[interruption]);
		const stored = rig.entriesWith("SECOND");
		expect(stored).toHaveLength(1);
		const [previous] = rig.entriesWith("PREVIOUS");
		expect(rig.replies().filter(at => at > previous && at < stored[0])).toHaveLength(1);
		const compactionAt = rig.manager.getBranch().findIndex(entry => entry.type === "compaction");
		expect(compactionAt === -1 ? interruption !== "succeeds" : compactionAt > stored[0]).toBe(true);
		await rig.session.prompt("THIRD");
		await rig.session.waitForIdle();
		expect(count(rig.requests.at(-1)!, "SECOND")).toBe(1);
		expect(count(await rig.reopened(), "SECOND")).toBe(1);
	});

	it.each([
		{ name: "a new session", leave: (rig: Rig) => rig.session.newSession() },
		{
			name: "another branch",
			leave: (rig: Rig) => {
				const aborting = rig.session.abort();
				rig.manager.resetLeaf();
				return aborting;
			},
		},
	])("does not follow into $name", async ({ leave }) => {
		await using rig = await Rig.open("succeeds");
		await rig.interruptBehindCapture(
			() => rig.session.steer("SECOND"),
			() => leave(rig),
		);
		expect(JSON.stringify(rig.manager.buildSessionContext().messages)).not.toContain("SECOND");
	});

	it("does not hang a session switch whose hook compacts while that reply waits for the switch", async () => {
		await using rig = await Rig.open("succeeds");
		using otherProject = TempDir.createSync("@compaction-keeps-prompt-other-");
		const target = await sessionIn(otherProject);
		let compacted = false;
		await rig.interruptBehindCapture(
			() => rig.session.steer("SECOND"),
			endCapture =>
				rig.session.switchSession(target, {
					onCwdChange: async () => {
						endCapture();
						await nextTurn();
						await rig.session.compact(undefined, { suppressContinuation: true }).catch(() => {});
						compacted = true;
						return false;
					},
				}),
			"by",
		);
		expect(compacted).toBe(true);
		// The hook refused the switch, so the session it left keeps the steer.
		expect(rig.entriesWith("SECOND")).toHaveLength(1);
	});
});
