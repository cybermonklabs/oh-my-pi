/**
 * Made-up sessions for the readers of a session's entries: every kind of entry a reader takes, in an order a seed
 * gives, with what this fork stores and upstream does not (copies of entries, patches and prunes of older ones) and
 * what makes a branch and the file differ (branches that were left behind, `/clear`). The writes go through
 * {@link SessionManager}, so an entry has the shape the product stores.
 */
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import {
	persistRetainedThrough,
	persistRetainPending,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { persistAppendClaim, persistAppendMarker } from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { messageEntryAt } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { persistRecall, persistRecallFailure } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { createTodoHudStateData, getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1);

const SCOPES = ["scope-a", "scope-b"];
const RECALL_TEXTS = ["recall one", "recall two", "recall three"];
const DIGESTS = ["d0", "d1", "d2"];
const BANKS = ["bank-a", "bank-b"];
const TOOLS = ["read", "bash", "edit"];
const MEMORY_ROOTS = ["/memory/a", "/memory/b"];

interface Rng {
	next(): number;
	int(n: number): number;
	pick<T>(list: readonly T[]): T;
}

/** mulberry32: a failing seed makes the same session again. */
function seeded(seed: number): Rng {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)]! };
}

function usage(input: number, cost: number): Usage {
	return {
		input,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + 1,
		cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function assistant(text: string, provider: string, at: number): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider,
		model: `${provider}-model`,
		content: [{ type: "text", text }],
		usage: usage(10, 0.25),
		stopReason: "stop",
		timestamp: at,
	};
}

function toolResult(
	toolName: string,
	details: unknown,
	at: number,
	toolCallId = `call-${toolName}-${at}`,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: `${toolName} done ${"output ".repeat(60)}` }],
		isError: false,
		details,
		timestamp: at,
	};
}

/** One kind of write: `at` is its time, `step` its place in the session. */
type Write = (s: SessionManager, r: Rng, step: number, at: number) => void | Promise<void>;

const user: Write = (s, _r, step, at) => {
	s.appendMessage({
		role: "user",
		content: `request ${step} ${"about the parser ".repeat(step % 7 === 0 ? 60 : 1)}`,
		timestamp: at,
	});
};
const reply: Write = (s, r, step, at) => {
	s.appendMessage(
		assistant(`answer ${step} ${"in detail ".repeat(step % 5 === 0 ? 80 : 1)}`, r.pick(["anthropic", "openai"]), at),
	);
};

/** The last `count` entries of the branch: what a retry takes back and stores again. */
function tail(s: SessionManager, count: number): SessionEntry[] {
	return s.getBranch().slice(-count);
}

const WRITES: Record<string, Write> = {
	user,
	reply,
	"user again": user,
	"reply again": reply,
	"message with atoms": (s, r, step, at) => {
		const n = 1 + r.int(3);
		s.appendMessage({
			role: "user",
			content: `look at this ${step}`,
			richText: [
				"look at ",
				{ type: r.pick(["image", "video"] as const), n, ref: n + r.int(4) } as never,
				{
					type: "paste",
					n,
					wrapped: r.next() < 0.5,
					content: ["pasted ", { type: "image", n: 1, ref: 2 + r.int(5) }],
				} as never,
				{
					type: "secret",
					id: `secret-${r.int(4)}`,
					label: "a secret",
					...(r.next() < 0.2 && { ephemeral: true }),
				} as never,
			],
			timestamp: at,
		});
	},
	"image attachment": (s, r, step) => {
		s.appendCustomMessageEntry("image-attachment", `image ${step}`, true, { ref: 1 + r.int(9) });
	},
	"skill prompt": (s, r, step) => {
		s.appendCustomMessageEntry(
			"skill-prompt",
			`skill ${step}`,
			true,
			{
				name: "a-skill",
				path: "/skills/a",
				richText: [{ type: "secret", id: `skill-secret-${r.int(3)}`, label: "x" }],
			},
			r.pick(["user", "agent"]),
		);
	},
	"tool turn": (s, r, step, at) => {
		const calls = Array.from({ length: 1 + r.int(3) }, (_unused, index) => `batch-${step}-${index}`);
		s.appendMessage({
			...assistant("", "anthropic", at),
			content: calls.map(id => ({ type: "toolCall" as const, id, name: r.pick(TOOLS), arguments: { command: id } })),
			stopReason: "toolUse",
		});
		const done = r.int(calls.length + 1);
		calls.forEach((id, index) => {
			if (index > done) return;
			s.appendCustomEntry("tool_execution_start", { toolCallId: id, toolName: "bash" });
			if (index < done) s.appendMessage(toolResult("bash", undefined, at, id));
		});
	},
	"failed reply": (s, r, step, at) => {
		s.appendMessage({
			...assistant("", "anthropic", at),
			stopReason: r.pick(["error", "aborted"]),
			errorMessage: `failed ${step}`,
		});
	},
	"cached reply": (s, r, step, at) => {
		const cached = assistant(`cached ${step}`, "anthropic", at);
		cached.usage = {
			...cached.usage,
			cacheRead: 50,
			cacheWrite: r.int(2) * 100,
			...(r.next() < 0.5 && { cttl: { ephemeral5m: 100, ephemeral1h: 0 } }),
		};
		s.appendMessage(cached);
	},
	"eval result": (s, _r, _step, at) => {
		s.appendMessage(toolResult("eval", { language: "python" }, at));
	},
	"to-do result": (s, _r, step, at) => {
		s.appendMessage(toolResult("todo", { op: "replace", phases: [{ name: `phase ${step}`, tasks: [] }] }, at));
	},
	"to-do edit": (s, r, step) => {
		s.appendCustomEntry("user_todo_edit", { phases: r.next() < 0.3 ? [] : [{ name: `edited ${step}`, tasks: [] }] });
	},
	"to-do display": (s, r) => {
		const branch = s.getBranch();
		s.appendCustomEntry(
			"todo_hud_state",
			createTodoHudStateData(branch, getLatestTodoPhasesFromEntries(branch), r.pick(["dismissed", "revealed"])),
		);
	},
	checkpoint: (s, _r, _step, at) => {
		s.appendMessage(toolResult("checkpoint", { startedAt: new Date(at).toISOString() }, at));
	},
	rewind: (s, _r, _step, at) => {
		s.appendCustomMessageEntry("rewind-report", "rewound\nReport:\ndone", false, {
			startedAt: new Date(at - 10).toISOString(),
			rewoundAt: new Date(at).toISOString(),
			report: "done",
		});
	},
	"model change": (s, r) => {
		s.appendModelChange(r.pick(["anthropic/a", "openai/b"]), r.pick([undefined, "smol", "temporary", "prewalk"]));
	},
	"router move": (s, r, _step, _at) => {
		s.appendModelChange(r.pick(["openai/f1", "google/f2"]), "fallback", {
			fallback: { from: "anthropic/a", trigger: "request-error" },
		});
	},
	"fallback served": (s, r) => {
		const change = s.getBranch().findLast(entry => entry.type === "model_change");
		s.appendCustomEntry("selector-fallback-served", { entryId: r.next() < 0.8 ? change?.id : "another" });
	},
	"fallback notice": s => {
		s.appendCustomMessageEntry("model-fallback-notice", "another model answers", false);
	},
	"thinking level": (s, r) => {
		s.appendThinkingLevelChange(r.pick(["low", "medium", "high"]));
	},
	"service tier": (s, r) => {
		s.appendServiceTierChange({ openai: r.pick(["priority", "flex"]) });
	},
	"model candidates": (s, r, step) => {
		s.appendCustomEntry(
			"model-candidates",
			r.next() < 0.8
				? {
						role: r.pick(["session:list", "default"]),
						primary: `anthropic/m${r.int(3)}`,
						chain: [`openai/c${step}`],
					}
				: { selector: `candidates ${step}` },
		);
	},
	"injected rule": (s, r) => {
		s.appendTtsrInjection([`rule-${r.int(5)}`]);
	},
	"credential pin": (s, r, step) => {
		s.appendCredentialPin(r.pick(["anthropic", "openai"]), `pin-${step}`);
	},
	"mode change": (s, r, step) => {
		const mode = r.pick(["plan", "plan_paused", "none", "goal"]);
		s.appendModeChange(
			mode,
			mode === "none" && r.next() < 0.5 ? { approvedPlanFilePath: `local://plan-${step}.md` } : undefined,
		);
	},
	"mode note": (s, r) => {
		s.appendCustomMessageEntry(r.pick(["plan-mode-context", "goal-mode-context"]), "the mode's rules", false);
	},
	"provider fallbacks": (s, r, step) => {
		s.appendCustomEntry(
			"provider-fallbacks",
			r.next() < 0.7 ? { version: 1, fallbacks: [{ step }] } : { version: 9 },
		);
	},
	cooldown: (s, r, _step, at) => {
		s.appendCustomEntry("model-cooldown", {
			route: `anthropic/r${r.int(3)}`,
			untilMs: r.next() < 0.5 ? at + 60 * DAY : at + 1000,
			cause: "rate",
			...(r.next() < 0.3 && { rateLimited: true }),
		});
	},
	"image drop": (s, r, step) => {
		s.appendCustomEntry(
			"provider-image-drop",
			r.next() < 0.9
				? { version: 1, turn: `turn-${r.int(3)}`, budget: 10 * (1 + r.int(2)), dropped: [`image-${step}`] }
				: { version: 2 },
		);
	},
	refusal: (s, r) => {
		s.appendCustomEntry("provider_refusal", {
			provider: r.pick(["anthropic", "openai"]),
			model: `m${r.int(2)}`,
			category: r.pick(["reasoning_extraction", "cyber_policy"]),
			demotedReasoningBlocks: r.int(2),
		});
	},
	"model mention": (s, r, step) => {
		s.appendCustomEntry("model_mention", {
			agent: `m${r.int(3)}`,
			selector: `anthropic/h${step % 9}`,
			name: `h ${step}`,
		});
	},
	autoresearch: (s, r, step) => {
		s.appendCustomEntry("autoresearch-control", {
			mode: r.pick(["on", "off", "clear"]),
			...(r.next() < 0.6 && { goal: `goal ${step}` }),
		});
	},
	"scheduled prompts": (s, r, step, at) => {
		s.appendCustomEntry("scheduled_prompts", {
			nextId: step,
			prompts:
				r.next() < 0.8 ? [{ id: step, text: "later", dueAt: at + DAY, createdAt: at }] : [{ id: "unreadable" }],
		});
	},
	sampling: (s, r) => {
		s.appendSamplingChange({ temperature: r.int(10) / 10 });
	},
	notebook: (s, r, step) => {
		s.appendCustomEntry("experimental_context_notes", { version: r.next() < 0.8 ? 1 : 9, text: `notes ${step}` });
	},
	"stored prompt": (s, r, step) => {
		const digest = r.pick(DIGESTS);
		const kind = r.int(4);
		s.appendCustomEntry("system-prompt", {
			digest,
			blocks: [`prompt ${step} ${"with rules ".repeat(80)}`],
			...(kind === 0 && { toolNames: [], xdevNames: [], skills: [], operatorDigest: "o" }),
			...(kind === 1 && { modelKey: `k${r.int(2)}`, reasoningBoundary: { through: step, epoch: `e${step}` } }),
			...(kind === 2 && { journalOnly: true }),
		});
		if (r.next() < 0.6) s.appendCustomEntry("system-prompt-digest", digest);
	},
	"tool definitions": (s, r, step) => {
		s.appendCustomEntry(
			"tool-definitions",
			TOOLS.slice(r.int(3)).map(name => ({ name, description: `${name} as of ${step}`, parameters: {} })),
		);
		s.appendCustomEntry("tool-definitions-digest", `tools-${step}`);
	},
	"prompt hold": (s, r, step) => {
		const digest = r.pick(DIGESTS);
		s.appendCustomEntry("system-prompt-hold", { digest, since: step, ...(r.next() < 0.3 && { toldInFull: true }) });
		if (r.next() < 0.6) {
			s.appendCustomEntry("system-prompt-held-settings", {
				digest,
				hold: `h${r.int(2)}`,
				settings: [{ id: `s${r.int(3)}`, value: step }],
			});
		}
	},
	"prompt hold end": (s, r) => {
		s.appendCustomEntry("system-prompt-hold-end", { digest: r.pick(DIGESTS) });
	},
	"memory snapshot": (s, r, step) => {
		s.appendCustomEntry(
			"memory-snapshot",
			r.next() < 0.8 ? { root: r.pick(MEMORY_ROOTS), summary: `summary ${step}`, learned: `learned ${step}` } : {},
		);
	},
	recall: (s, r) => {
		persistRecall(s, r.pick(SCOPES), { text: r.pick(RECALL_TEXTS), memories: [] });
	},
	"recall failure": (s, r, step, at) => {
		persistRecallFailure(s, r.pick(SCOPES), { at, failures: 1 + r.int(3), error: `failure ${step}` });
	},
	"recall changes": (s, r) => {
		s.appendCustomMessageEntry("memory-recall-changes", `changes ${r.int(4)}`, false, {
			scope: r.pick(SCOPES),
			memories: [],
		});
	},
	"hidden recall": (s, r) => {
		s.appendCustomMessageEntry("memory-recall", r.pick(RECALL_TEXTS), false);
	},
	"date reminder": (s, r, step) => {
		s.appendCustomEntry("date-cwd-reminder", {
			conversation: `conversation-${r.int(2)}`,
			turn: `user#${step}`,
			reminder: `Current date: 2026-12-${10 + r.int(3)}.`,
			placement: r.next() < 0.1 ? "aside" : r.pick(["prefix", "control"]),
		});
	},
	"session contract": (s, _r, step) => {
		s.appendSessionInit({
			systemPrompt: [`system ${step} ${"rule ".repeat(200)}`],
			task: `task ${step}`,
			tools: ["read"],
		});
	},
	transfer: (s, r, step) => {
		s.appendCustomMessageEntry("session-transfer", "left", true, {
			kind: r.pick(["departed", "arrived"]),
			to: `host-${step}`,
			from: "x",
		});
	},
	"side call": (s, r) => {
		const all = s.getEntries();
		if (all.length === 0) return;
		s.appendModelUsage(
			{
				purpose: "side",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: usage(5, 0.5),
				stopReason: "stop",
			},
			{ sessionId: s.getSessionId(), parentId: r.pick(all).id },
		);
	},
	"cache refresh": (s, r, _step, at) => {
		s.appendModelUsage(
			{
				purpose: "cache-refresh",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "anthropic-model",
				usage: usage(1, 0.0625),
				stopReason: "stop",
				cacheRefresh: { sentAt: at, hit: r.next() < 0.5 },
			},
			{ sessionId: s.getSessionId(), parentId: s.getLeafId() },
		);
	},
	"process exit": (s, r, _step, at) => {
		s.appendCustomEntry("session_exit", {
			reason: "end",
			kind: r.pick(["normal", "signal", "a-kind-a-later-build-writes"]),
			recordedAt: new Date(at).toISOString(),
		});
	},
	"memory saved": (s, r, _step, at) => {
		const messages = s.getEntries().filter(entry => messageEntryAt([entry], 0) !== undefined);
		if (messages.length < 3) return;
		const refused = r.next() < 0.2 ? { refused: true, firstEntryId: messages.at(-2)!.id } : undefined;
		persistRetainedThrough(s, r.pick(BANKS), messages.at(-1)!.id, at, refused);
	},
	"memory pending": (s, r, step, at) => {
		const messages = s.getEntries().filter(entry => messageEntryAt([entry], 0) !== undefined);
		if (messages.length < 2) return;
		persistRetainPending(s, {
			version: 1,
			scopeCodes: toCodes(r.pick(BANKS)),
			firstEntryCodes: toCodes(messages.at(-2)!.id),
			lastEntryCodes: toCodes(messages.at(-1)!.id),
			transcriptParts: [`window ${step}`],
			documentTime: at,
			sourceTime: at,
			sessionIdCodes: toCodes(s.getSessionId()),
		});
	},
	"memory append": (s, r, step, at) => {
		const messages = s.getEntries().filter(entry => messageEntryAt([entry], 0) !== undefined);
		if (messages.length < 2) return;
		const scopeCodes = toCodes(r.pick(BANKS));
		const documentCodes = toCodes(`document-${r.int(2)}`);
		const lastEntryCodes = toCodes(messages.at(-1)!.id);
		persistAppendClaim(s, {
			version: 1,
			scopeCodes,
			lastEntryCodes,
			documentCodes,
			operationCodes: toCodes(`operation-${step}`),
			replace: r.next() < 0.3,
			parts: [`part ${step}`],
			sourceTime: at,
			sessionIdCodes: toCodes(s.getSessionId()),
			metadata: {},
			entities: [],
		});
		if (r.next() < 0.7) {
			persistAppendMarker(s, {
				version: 1,
				scopeCodes,
				lastEntryCodes,
				documentCodes,
				lastOperationCodes: toCodes(`operation-${step}`),
				openOperationCodes: r.next() < 0.5 ? [toCodes(`operation-${step}`)] : [],
				replaceNext: r.next() < 0.2,
				refused: r.next() < 0.2,
			});
		}
	},
	"memory cursor": (s, r, step) => {
		s.appendCustomEntry("mnemopi_retain_cursor", { scope: r.pick(SCOPES), userTurns: step });
	},
	"extension state": (s, _r, step) => {
		s.appendCustomEntry("made-up.extension", { step });
		s.appendCustomMessageEntry("made-up.extension-message", `message ${step}`, true, { step });
	},
	clear: s => {
		s.appendResetBoundary();
	},
	compaction: (s, r, step) => {
		const branch = s.getBranch();
		if (branch.length < 2) return;
		const native = r.next() < 0.25;
		s.appendCompaction(
			`summary ${step}`,
			undefined,
			native ? "" : branch.at(-1 - r.int(Math.min(6, branch.length)))!.id,
			100,
			{
				...(native && {
					preserveData: {
						anthropicCompaction: { provider: "anthropic", content: "native summary", exactTail: true },
					},
					providerReplayThroughEntryId: branch.at(-1)!.id,
				}),
				...(!native && r.next() < 0.2 && { details: { kind: "experimental-context-rollover" } }),
			},
		);
	},
	/** A retry that stores the end of its branch again: the originals stay on a branch that was left behind. */
	copies: (s, r) => {
		const again = tail(s, 1 + r.int(4));
		const from = again[0]?.parentId;
		if (!from) return;
		s.branch(from);
		s.appendEntryCopies(again);
	},
	/** An elision, a retry note or a compaction's figure, set on an older entry through a patch record. */
	patch: async (s, r, step, at) => {
		const target = r.pick(s.getEntries());
		if (target?.type === "message" && (target.message.role === "assistant" || target.message.role === "toolResult")) {
			const content = [{ type: "text" as const, text: `elided ${step}` }];
			await s.patchEntries([
				{
					entryId: target.id,
					message: target.message.role === "toolResult" ? { content, prunedAt: at } : { content },
				},
			]);
		} else if (target?.type === "compaction") {
			await s.patchEntries([{ entryId: target.id, entry: { tokensAfter: step, warning: `warning ${step}` } }]);
		} else if (target?.type === "custom_message") {
			await s.patchEntries([{ entryId: target.id, entry: { content: `patched ${step}` } }]);
		}
	},
	/** A prune record, which the next open applies to the older tool result it names. */
	prune: (s, r, step, at) => {
		const results = s.getEntries().filter(entry => entry.type === "message" && entry.message.role === "toolResult");
		if (results.length === 0) return;
		s.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
			results: [{ entryId: r.pick(results).id, notice: `pruned ${step}`, prunedAt: at }],
		});
	},
	"branch left behind": (s, r) => {
		const all = s.getEntries();
		if (all.length > 0) s.branch(r.pick(all).id);
	},
	"step back": (s, r) => {
		const near = tail(s, 8);
		if (near.length > 0) s.branch(r.pick(near).id);
	},
};

/** Every kind of write, by name: a test asserts that its sessions hold each. */
export const WRITE_KINDS = Object.keys(WRITES);

/** Kinds drawn more often than once in a round, so that a branch grows before it is left. */
const OFTEN = ["user", "reply", "user", "reply", "tool turn", "user", "reply"];

const STEPS = 160;

/**
 * A session of {@link STEPS} writes in `dir`, written to its file and closed. Gives how often it made each kind of
 * write. The same `seed` gives the same writes; entry ids and entry times differ between two runs. `afterWrite` gets
 * the live session after each write.
 */
export async function madeUpSession(
	seed: number,
	dir: string,
	afterWrite: (session: SessionManager, step: number) => Promise<void>,
): Promise<Map<string, number>> {
	const r = seeded(seed);
	const session = SessionManager.create(dir, path.join(dir, `sessions-${seed}`));
	const kinds = new Map<string, number>();
	const names = [...WRITE_KINDS, ...OFTEN, ...OFTEN, ...OFTEN];
	await user(session, r, 0, START);
	await reply(session, r, 0, START + 1);
	for (let step = 1; step <= STEPS; step++) {
		const name = r.pick(names);
		await WRITES[name]!(session, r, step, START + step * 60_000);
		kinds.set(name, (kinds.get(name) ?? 0) + 1);
		await afterWrite(session, step);
	}
	await session.close();
	return kinds;
}
