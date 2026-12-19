/**
 * `core.model-context` keeps the newest rollover request after `/clear` whole while its JSON, without its link to the
 * entry before it, is at most `ROLLOVER_REQUEST_KEPT_BYTES`, and a stub of its place past that. The entry alone decides
 * it, so a record built on the previous record stores what a record built from every entry stores, whatever rollover
 * compactions were folded after a stub, and none is refused. A rollover compaction's context that recovers a stubbed
 * request reads every entry; one that recovers a request kept whole reads the record.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	buildSessionContext,
	type ModelContextState,
	modelContextReducer,
	ROLLOVER_REQUEST_KEPT_BYTES,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { foldSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { builtAnew, expectReadOrFence, foldThroughRecords, seeded, watchRefusals } from "./reducer-chain";
import { resumeRead } from "./reducer-readers";
import { assistant, MiB, openFullReference, user } from "./resume-tail-fixture";

const ROLLOVER = { details: { kind: "experimental-context-rollover" } };
/** A request whose JSON passes the kept size: about 20 KB. */
const LARGE = `the long task ${"word ".repeat(4000)}`;
const SMALL = "the short task";

const opened: SessionManager[] = [];
afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
});

describe("a rollover compaction's request in a session read from its newest compaction on", () => {
	/**
	 * `request`, padding replies past 1.25 MiB, then a rollover compaction that keeps the last step and recovers the
	 * request from before its cut, and a reply: opened partially, and fully as the reference.
	 */
	async function openBoth(dir: string, request: string) {
		const s = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		s.appendModelChange("anthropic/claude-opus-5-5");
		await s.ensureOnDisk();
		const file = s.getSessionFile()!;
		s.appendMessage(user(request));
		const stat = new FileSessionStorage();
		for (let n = 0; stat.statSync(file).size < 1.25 * MiB; n++) {
			s.appendMessage(assistant(`step ${n} ${"pad ".repeat(2000)}`, "anthropic"));
		}
		const kept = s.appendMessage(assistant("the last step", "anthropic"));
		s.appendCompaction("summary of the steps", undefined, kept, 1000, ROLLOVER);
		s.appendMessage(assistant("after the rollover", "anthropic"));
		await s.close();
		const bytes = await Bun.file(file).bytes();
		const partial = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		const full = await openFullReference(file, dir, bytes);
		opened.push(partial, full);
		expect(partial.isHistoryLoaded()).toBe(false);
		const reference = full.buildSessionContext();
		expect(reference.messages.some(message => message.role === "user" && message.content === request)).toBe(true);
		return { partial, reference };
	}

	it("reads a request of at most ROLLOVER_REQUEST_KEPT_BYTES from the record, without the history", async () => {
		using dir = TempDir.createSync("@omp-rollover-small-");
		const { partial, reference } = await openBoth(dir.path(), SMALL);
		expect(partial.buildSessionContext()).toEqual(reference);
		expect(partial.isHistoryLoaded()).toBe(false);
	}, 60_000);

	it("throws past the bound for a larger request, and the read then loads the history and answers in full, counted", async () => {
		using dir = TempDir.createSync("@omp-rollover-large-");
		const { partial, reference } = await openBoth(dir.path(), LARGE);
		let thrown: unknown;
		try {
			partial.buildSessionContext();
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SessionHistoryNotLoadedError);
		expect((thrown as SessionHistoryNotLoadedError).pastBound).toBe(true);
		const reason = (thrown as Error).message;
		expect(reason).toMatch(/read core\.model-context \(compaction \w+ recovers a request from before the cut\)/);
		const before = SessionManager.historyFallbacks[reason] ?? 0;
		expect(await partial.withHistory(() => partial.buildSessionContext())).toEqual(reference);
		expect(partial.isHistoryLoaded()).toBe(true);
		expect(SessionManager.historyFallbacks[reason]).toBe(before + 1);
	}, 60_000);
});

describe("the size a bound keeps a rollover request whole at", () => {
	it("keeps a request whose JSON without its parent link is ROLLOVER_REQUEST_KEPT_BYTES whole, and one byte more as a stub", () => {
		for (const [extra, parentId] of [
			[0, null],
			[0, "a1b2c3d4e5f60718"],
			[1, null],
			[1, "a1b2c3d4"],
		] as const) {
			const request = (content: string): SessionEntry => ({
				type: "message",
				id: "0000cafe",
				parentId,
				timestamp: "2026-11-01T00:00:00.000Z",
				message: { role: "user", content, timestamp: 1 },
			});
			const empty = Buffer.byteLength(JSON.stringify({ ...request(""), parentId: null }));
			const entry = request("x".repeat(ROLLOVER_REQUEST_KEPT_BYTES - empty + extra));
			expect(Buffer.byteLength(JSON.stringify({ ...entry, parentId: null }))).toBe(
				ROLLOVER_REQUEST_KEPT_BYTES + extra,
			);
			const state = modelContextReducer.init();
			for (const item of parentId === null ? [entry] : [{ ...entry, id: parentId, parentId: null }, entry]) {
				modelContextReducer.step(state, item as SessionEntry, { onPath: true });
			}
			const kept = modelContextReducer.bound!(state, 0).path.find(item => item.id === "0000cafe")!;
			expect({ extra, parentId, type: kept.type }).toEqual({
				extra,
				parentId,
				type: extra === 0 ? "message" : "custom",
			});
		}
	});
});

describe("records built through rollover compactions folded after the request", () => {
	for (const [name, request] of [
		["a stubbed request", LARGE],
		["a request kept whole", SMALL],
	] as const) {
		it(`builds each record on the previous one for ${name}, none refused, and reads equal the full read`, () => {
			const watch = watchRefusals();
			try {
				const s = SessionManager.inMemory();
				s.appendModelChange("anthropic/claude-opus-5-5");
				s.appendMessage(user(request));
				for (let n = 0; n < 6; n++) {
					s.appendMessage(assistant(`step ${n}`, "anthropic"));
					const kept = s.appendMessage(assistant(`kept ${n}`, "anthropic"));
					const id = s.appendCompaction(`summary ${n}`, undefined, kept, 10, n === 0 ? undefined : ROLLOVER);
					const compaction = s.getEntry(id) as CompactionEntry;
					expect(compaction.resume).toBeDefined();
					expect(watch.refused, `compaction ${n}`).toEqual([]);
					expect(compaction.resume!.reducers.states[modelContextReducer.id]).toBe(
						builtAnew(s, compaction).reducers.states[modelContextReducer.id],
					);
					const path = s.getBranch();
					expect(resumeRead(s, id, modelContextReducer, undefined)).toEqual({
						answer: buildSessionContext([...path], path.at(-1)!.id),
						fenced: request === LARGE && n > 0,
					});
				}
			} finally {
				watch.restore();
			}
		}, 60_000);
	}

	it("store what a record built from every entry stores at every cut, and every read equals the full read or fences", () => {
		const seen = { stubbed: 0, whole: 0, fenced: 0, reads: 0, clears: 0 };
		for (let seed = 1; seed <= 12; seed++) {
			const random = seeded(seed);
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-opus-5-5");
			let lastStep: string | undefined;
			for (let step = 0; step < 90; step++) {
				const roll = random();
				if (roll < 0.15) s.appendMessage(user(random() < 0.5 ? `${LARGE} ${step}` : `${SMALL} ${step}`));
				else if (roll < 0.7) lastStep = s.appendMessage(assistant(`step ${step}`, "anthropic"));
				else if (roll < 0.75) s.appendThinkingLevelChange(random() < 0.5 ? "high" : "low");
				else if (roll < 0.95 && lastStep) {
					s.appendCompaction(`summary ${step}`, undefined, lastStep, 10, random() < 0.6 ? ROLLOVER : undefined);
				} else if (roll >= 0.95) {
					s.appendResetBoundary();
					seen.clears++;
				}
			}
			const path = s.getBranch();
			const cuts = path.map((_, index) => index).filter(index => index > 0 && random() < 0.12);
			const { stored } = foldThroughRecords(modelContextReducer, path, cuts, (state, folded) => {
				const prefix = path.slice(0, folded);
				seen.reads++;
				const fenced = expectReadOrFence(
					() => modelContextReducer.read(state, 0, undefined),
					() =>
						modelContextReducer.read(
							foldSessionReducer(modelContextReducer, prefix, prefix, undefined) as ModelContextState,
							0,
							undefined,
						),
					buildSessionContext(prefix, prefix.at(-1)!.id),
					`seed ${seed} after entry ${folded}`,
				);
				if (fenced) seen.fenced++;
			});
			for (const state of stored) {
				for (const entry of state.path) {
					if (entry.type === "custom" && entry.customType === "resume-rollover-request") seen.stubbed++;
					else if (entry.type === "message" && entry.message.role === "user") seen.whole++;
				}
			}
		}
		for (const count of Object.values(seen)) expect(count).toBeGreaterThan(0);
		console.log(`MODEL_CONTEXT_CHAIN ${JSON.stringify(seen)}`);
	}, 60_000);
});
