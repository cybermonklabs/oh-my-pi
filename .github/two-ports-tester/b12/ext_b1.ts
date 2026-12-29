// ext_b1.ts: an omp extension for case B1 (scratch branch infra-8609/two-ports-tester, INFRA-8609).
//
// It sends a hidden note that starts a turn whose empty answer is accepted (`pi.sendMessage` with
// `acceptTerminalEmptyStop: true`, the option the session's sendCustomMessage reads), when the probe writes the file
// B1_TRIGGER. The scripted model answers that note with nothing, so turn recovery takes the empty answer back
// (`#discardAcceptedTerminalEmptyStop`). That recovery reads the stored branch (`storedBranchFor`) and searches it only
// after an await. The extension sees that read through the session manager the host hands it (`ctx.sessionManager`,
// typed read-only, at run time the real manager) and acts in the wait, by B1_MODE:
//   none          nothing (the plain case)
//   reply         a request and a reply equal to the empty one (a structured copy: no entry id of its own) land
//   card          a row kept out of the model's context (excludeFromContext, `b1.card`) lands on the same branch
//   precard       such a row (`b1.precard`) lands just before the recovery reads the branch (so it is in its read)
//   promptbranch  the leaf moves back to the empty answer's prompt (another branch of the same prompt), and a
//                 request, a reply equal to the empty one and a hidden row (`b1.othercard`) land there
//   otherbranch   the leaf moves back to the entry before that prompt, and a hidden row (`b1.othercard`) lands there
//   hold          the wait on the history load is held open until the probe writes B1_RELEASE (at most 25 s), so the
//                 probe can change the branch through RPC (navigate_tree, branch, switch_session) while it waits
// B1_FORM says which read the recovery makes: full (a session read whole: getBranchView), cut (a session read from
// its newest compaction on: getBranchFromCut), load (as cut, and a compaction appended at that read puts the cut
// past the reply, so the recovery loads the history first: loadHistory). Everything is written to B1_LOG.
import * as fs from "node:fs";

/** The parts of a stored entry this extension reads. */
interface Entry {
	id: string;
	type: string;
	parentId?: string | null;
	customType?: string;
	message?: { role?: string; content?: unknown };
	content?: unknown;
}

/** The session manager methods this extension calls or wraps (the run-time object behind `ctx.sessionManager`). */
interface Manager {
	isHistoryLoaded?(): boolean;
	getSessionFile?(): string | undefined;
	getLeafId(): string | null;
	branch(branchFromId: string): void;
	getBranchView(): readonly Entry[];
	getBranchFromCut(): readonly Entry[];
	loadHistory(): Promise<void>;
	appendMessage(message: unknown): string;
	appendCustomEntry(customType: string, data?: unknown): string;
	appendCompaction(summary: string, shortSummary: string | undefined, firstKeptEntryId: string, tokensBefore: number): string;
	appendCustomMessageEntry(
		customType: string,
		content: string,
		display: boolean,
		details: undefined,
		attribution: string,
		timestamp: number,
		excludeFromContext: boolean,
	): string;
}

interface Context {
	sessionManager: Manager;
}

interface Api {
	on(event: string, handler: (event: unknown, ctx: Context) => Promise<void> | void): void;
	sendMessage(message: Record<string, unknown>, options: Record<string, unknown>): Promise<void> | void;
}

const LOG = process.env.B1_LOG ?? "/dev/null";
const MODE = process.env.B1_MODE ?? "none";
const FORM = process.env.B1_FORM ?? "full";
const TRIGGER = process.env.B1_TRIGGER ?? "";
const RELEASE = process.env.B1_RELEASE ?? "";
/** Modes whose rows land in the recovery's wait, after its read. */
const LATE = ["reply", "card", "promptbranch", "otherbranch"].includes(MODE);

function log(o: Record<string, unknown>): void {
	fs.appendFileSync(LOG, `${JSON.stringify({ t: Date.now(), ...o })}\n`);
}

export default function b1(pi: Api): void {
	let sm: Manager | undefined;
	let installed = false;
	let triggered = false;
	let fired = false;
	let loadArmed = false;
	let stacksLogged = 0;
	const landed: Record<string, string> = {};

	function hiddenRow(manager: Manager, customType: string): string {
		return manager.appendCustomMessageEntry(customType, `${customType} a row the model never sees`, true, undefined, "agent", Date.now(), true);
	}

	function land(manager: Manager, via: string, branch: readonly Entry[]): void {
		const original = branch.findLast(e => e.type === "message" && e.message?.role === "assistant");
		const prompt = branch.find(e => e.id === original?.parentId);
		log({
			ev: "original",
			via,
			id: original?.id,
			promptId: prompt?.id,
			promptType: prompt?.type,
			content: original?.message?.content,
			branchLength: branch.length,
		});
		if (MODE === "promptbranch" || MODE === "otherbranch") {
			// Another branch: from the prompt itself, or from the entry before it.
			const to = MODE === "promptbranch" ? prompt?.id : prompt?.parentId;
			if (!to) {
				log({ ev: "no-original", why: "no prompt to branch from" });
				return;
			}
			manager.branch(to);
			landed.movedTo = to;
		}
		if (MODE === "reply" || MODE === "promptbranch") {
			if (!original?.message) {
				log({ ev: "no-original" });
				return;
			}
			landed.laterRequest = manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "B1-LATER-REQUEST written while the recovery waits" }],
				timestamp: Date.now(),
			});
			// A structured copy: the stored reply knows its entry id under a symbol, which the copy does not keep.
			landed.laterReply = manager.appendMessage(structuredClone(original.message));
		}
		if (MODE === "card") landed.card = hiddenRow(manager, "b1.card");
		if (MODE === "precard") landed.card = hiddenRow(manager, "b1.precard");
		if (MODE === "promptbranch" || MODE === "otherbranch") landed.card = hiddenRow(manager, "b1.othercard");
		log({ ev: "landed", via, ...landed, leaf: manager.getLeafId() });
	}

	async function hold(manager: Manager): Promise<void> {
		log({ ev: "window", leaf: manager.getLeafId() });
		const end = Date.now() + 25_000;
		while (Date.now() < end && !(RELEASE && fs.existsSync(RELEASE))) await Bun.sleep(50);
		log({ ev: "released", leaf: manager.getLeafId(), byProbe: RELEASE !== "" && fs.existsSync(RELEASE) });
	}

	/** Stacks of the first branch reads after the trigger, read when the hook never fires (names changed, say). */
	function noteStack(where: string, s: string): void {
		if (!triggered || fired || stacksLogged >= 6) return;
		stacksLogged++;
		log({ ev: "stack", where, stack: s.slice(0, 1800) });
	}

	function install(manager: Manager): void {
		log({
			ev: "session_start",
			loaded: manager.isHistoryLoaded?.(),
			file: manager.getSessionFile?.(),
			leaf: manager.getLeafId(),
		});
		if (installed) return;
		installed = true;
		// The recovery's own read of the stored branch: the names survive in the release build (keepNames).
		const fromRecovery = (s: string) => s.includes("storedBranchFor") && s.includes("discardAcceptedTerminalEmptyStop");
		const view = manager.getBranchView.bind(manager);
		manager.getBranchView = () => {
			const s = new Error().stack ?? "";
			noteStack("getBranchView", s);
			if (fired || !fromRecovery(s)) return view();
			fired = true;
			log({ ev: "read", via: "getBranchView", loaded: manager.isHistoryLoaded?.() });
			if (MODE === "precard") land(manager, "getBranchView", view());
			const branch = view();
			if (LATE) queueMicrotask(() => land(manager, "getBranchView", branch));
			return branch;
		};
		const cut = manager.getBranchFromCut.bind(manager);
		manager.getBranchFromCut = () => {
			const s = new Error().stack ?? "";
			noteStack("getBranchFromCut", s);
			if (fired || !fromRecovery(s)) return cut();
			fired = true;
			log({ ev: "read", via: "getBranchFromCut", loaded: manager.isHistoryLoaded?.() });
			if (FORM === "load") {
				if (MODE === "precard") land(manager, "getBranchFromCut", cut());
				// A compaction appended as the turn ends puts the cut past the reply: the recovery reads the history.
				const kept = manager.appendCustomEntry("b1.cut", { note: "after the turn" });
				const compaction = manager.appendCompaction("B1 summary written while the turn runs", undefined, kept, 1000);
				log({ ev: "compacted", kept, compaction });
				loadArmed = true;
				return cut();
			}
			if (MODE === "precard") land(manager, "getBranchFromCut", cut());
			const branch = cut();
			if (LATE) queueMicrotask(() => land(manager, "getBranchFromCut", branch));
			return branch;
		};
		const load = manager.loadHistory.bind(manager);
		manager.loadHistory = async () => {
			const s = new Error().stack ?? "";
			noteStack("loadHistory", s);
			const asked = loadArmed && fromRecovery(s);
			if (asked) loadArmed = false;
			await load();
			if (!asked) return;
			log({ ev: "loaded", loaded: manager.isHistoryLoaded?.() });
			if (LATE) land(manager, "loadHistory", manager.getBranchView());
			if (MODE === "hold") await hold(manager);
		};
	}

	pi.on("session_start", (_event, ctx) => {
		sm = ctx.sessionManager;
		install(sm);
		const timer = setInterval(() => {
			try {
				if (triggered || !TRIGGER || !fs.existsSync(TRIGGER)) return;
				triggered = true;
				clearInterval(timer);
				log({ ev: "trigger", leaf: sm?.getLeafId(), loaded: sm?.isHistoryLoaded?.() });
				void Promise.resolve(
					pi.sendMessage(
						{ customType: "b1.note", content: "B1-NOTE an advisor's note", display: false, attribution: "agent" },
						{ deliverAs: "nextTurn", triggerTurn: true, acceptTerminalEmptyStop: true },
					),
				).then(
					() => log({ ev: "sent" }),
					(error: unknown) => log({ ev: "send-failed", error: String(error) }),
				);
			} catch (error) {
				log({ ev: "trigger-error", error: String(error) });
			}
		}, 100);
	});
	pi.on("session_switch", (_event, ctx) => {
		log({ ev: "session_switch", file: ctx.sessionManager?.getSessionFile?.(), same: ctx.sessionManager === sm });
	});
	pi.on("message_end", event => {
		if (!event || typeof event !== "object" || !("message" in event)) return;
		const m = event.message;
		if (m && typeof m === "object" && "role" in m && m.role === "assistant") log({ ev: "assistant_end", message: m });
	});
	pi.on("agent_end", () => {
		log({ ev: "agent_end", leaf: sm?.getLeafId(), fired, landed });
	});
}
