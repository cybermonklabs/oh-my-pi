/**
 * A record built on the previous record equals the record built from every entry where a later entry needs what the
 * previous record's bound dropped. A record left out for its size marks its compaction, and a later compaction skips
 * its build only while the record it would build from every entry cannot fit, but for the growth a mark of the
 * selection or the reducer states waits for.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	MEMORY_RECALL_MESSAGE_TYPE,
	persistRecall,
	recallReducer,
} from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import * as resumeRecordModule from "@oh-my-pi/pi-coding-agent/session/resume-record";
import {
	buildResumeRecordCandidate,
	type ResumeRecordSource,
	recordWithinCap,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState, registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { plainYml } from "../helpers/masker-sources";

const NOW = Date.parse("2026-12-18T00:00:00Z");

afterEach(() => {
	setSystemTime();
	resetSettingsForTest();
});

function user(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

function compact(session: SessionManager, summary: string): CompactionEntry {
	return session.getEntry(
		session.appendCompaction(summary, undefined, user(session, `kept ${summary}`), 10),
	) as CompactionEntry;
}

/** A newest rule over the keys an entry's `data.keys` lists, each entry in force until its `data.until`. */
function registerMultiKeyRule(): void {
	registerCarryRule("composition.multi-key", {
		rule: "newest",
		key: entry => {
			const data = entry.type === "custom" ? entry.data : undefined;
			if (typeof data !== "object" || data === null || !("keys" in data) || !Array.isArray(data.keys)) return [];
			return data.keys.filter((key): key is string => typeof key === "string");
		},
		untilField: "until",
	});
}

/** An `all` rule that takes a `composition.accepted` message only while its text starts "active:". */
function registerAcceptedRule(): void {
	registerCarryRule("composition.accepted", {
		rule: "all",
		accepts: entry =>
			entry.type === "custom_message" && typeof entry.content === "string" && entry.content.startsWith("active:"),
	});
}

/**
 * A reducer whose state keeps the body of the newest `composition.state` entry, so a large one passes the cap; the
 * entries themselves are not copied, so only the states can pass it.
 */
function registerBigStateReducer(): void {
	registerCarryRule("composition.state", "none");
	registerSessionReducer<{ body: string }, string, void>({
		id: "composition.big-state",
		version: 1,
		scope: "file",
		retains: "the body of the newest composition.state entry",
		init: () => ({ body: "" }),
		step: (state, entry) => {
			if (entry.type !== "custom" || entry.customType !== "composition.state") return;
			const body = isRecord(entry.data) ? entry.data.body : undefined;
			state.body = typeof body === "string" ? body : "";
		},
		read: state => state.body,
		validate: (state): state is { body: string } => isRecord(state) && typeof state.body === "string",
	});
}

/** A session written to a file, as the writer stores one: images as blob references, patches as records of their own. */
async function fileSession(dir: TempDir): Promise<SessionManager> {
	const session = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await session.ensureOnDisk();
	return session;
}

/**
 * Writes `rules` as the secrets.yml of `agentDir` and moves the clock past the masker's refresh, which reads its
 * sources no more than once a minute.
 */
async function maskRules(agentDir: TempDir, rules: string): Promise<void> {
	await Bun.write(agentDir.join("secrets.yml"), rules);
	await Promise.resolve();
	setSystemTime(new Date(Date.now() + 60_001));
}

/** A secrets.yml rule that masks every run of 16 hex digits or more. */
const HEX_RULE = "- type: regex\n  content: '[0-9a-f]{16,}'";

/** Whether a compaction built its record or a mark of its own, rather than copying an earlier mark. */
function built(compaction: CompactionEntry): boolean {
	return compaction.resume !== undefined || compaction.resumeLeftOut?.compactionId === compaction.id;
}

/** What two builds of a record must agree on: its entry count, the ids of its copies and its decoded states. */
function shape(record: ResumeRecord | undefined) {
	return (
		record && {
			entryCount: record.entryCount,
			carried: record.carried.map(item => item.entry.id),
			states: Object.fromEntries(
				Object.keys(record.reducers.states).map(id => [id, decodeReducerState(record.reducers, id)]),
			),
		}
	);
}

/** mulberry32: a fixed sequence in [0, 1) for each seed. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The base64 text of 300,000 fixed random bytes: a reducer state of it stays past the cap once encoded. */
const STATE_BODY = (() => {
	const next = seeded(7);
	return Buffer.from(Array.from({ length: 300_000 }, () => Math.floor(next() * 256))).toString("base64");
})();

/** What a build of `compaction`'s record at `now` reads from every entry before it, without their records or marks. */
function fromEveryEntry(session: SessionManager, compaction: CompactionEntry, now: number): ResumeRecordSource {
	const all = session.getEntries();
	const entries = all.slice(0, all.indexOf(compaction)).map(entry => {
		if (entry.type !== "compaction") return entry;
		const { resume: _resume, resumeLeftOut: _leftOut, ...rest } = entry;
		return rest as SessionEntry;
	});
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	return {
		sessionId: session.getSessionId(),
		entries,
		path: session.getBranch(compaction.parentId!).map(entry => byId.get(entry.id)!),
		compaction,
		now,
		copy: structuredClone,
	};
}

/** The record of `compaction` built from every entry before it, at the build time of its own record. */
function builtAnew(session: SessionManager, compaction: CompactionEntry) {
	return buildResumeRecordCandidate(fromEveryEntry(session, compaction, compaction.resume!.builtAt))!;
}

describe("a record built on the previous record", () => {
	it("equals one built from every entry where a hidden recall message repeats a recall text the bound trimmed", () => {
		setSystemTime(new Date(NOW));
		const session = SessionManager.inMemory();
		persistRecall(session, "bank", { text: "old recall", memories: [] });
		user(session, "after old");
		persistRecall(session, "bank", { text: "new recall", memories: [] });
		user(session, "after new");
		expect(compact(session, "first").resume).toBeDefined();
		session.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, "old recall", false);
		const second = compact(session, "second");
		const composed = decodeReducerState(second.resume!.reducers, recallReducer.id);
		const whole = decodeReducerState(builtAnew(session, second).reducers, recallReducer.id);
		expect(composed).toEqual(whole);
		expect(composed).toMatchObject({ scopes: { bank: { hidden: { text: "old recall" } } } });
	});

	it("equals one built from every entry where a Mnemopi cursor arrives late and widens the retain window", async () => {
		setSystemTime(new Date(NOW));
		using dir = TempDir.createSync("@omp-record-composition-");
		await Settings.init({
			agentDir: dir.path(),
			inMemory: true,
			overrides: { "memory.backend": "mnemopi", "mnemopi.retainEveryNTurns": 10 },
		});
		const session = SessionManager.inMemory();
		for (let turn = 1; turn <= 21; turn++) user(session, `turn ${turn}`);
		expect(compact(session, "first").resume).toBeDefined();
		// A retain that captured the transcript at turn 8 appends its cursor only now.
		session.appendCustomEntry(MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE, { scope: "bank", userTurns: 8 });
		const second = compact(session, "second");
		const composed = decodeReducerState(second.resume!.reducers, memoryTranscriptReducer.id);
		const whole = decodeReducerState(builtAnew(session, second).reducers, memoryTranscriptReducer.id);
		expect(composed).toEqual(whole);
	});
});

describe("a record left out for its size", () => {
	it("is built again once a copy it counted stops being in force", () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.expiring", "all", { maxAgeMs: 1000 });
		const session = SessionManager.inMemory();
		session.appendCustomEntry("composition.expiring", { body: "x".repeat(270_000) });
		const first = compact(session, "first");
		expect(first.resume).toBeUndefined();
		expect(first.resumeLeftOut?.retryAt).toBe(NOW + 1000);
		setSystemTime(new Date(NOW + 500));
		const early = compact(session, "early");
		expect(early.resume).toBeUndefined();
		expect(early.resumeLeftOut).toEqual(first.resumeLeftOut);
		setSystemTime(new Date(NOW + 2000));
		const later = compact(session, "later");
		expect(later.resume).toBeDefined();
		expect(later.resume!.carried).toEqual([]);
	});

	it("takes no retry time from a boundary carried after its expiry", () => {
		setSystemTime(new Date(NOW));
		registerMultiKeyRule();
		const session = SessionManager.inMemory();
		// The first entry is the newest of key "b" and in force for an hour; the second, already expired, is the newest of
		// key "a" the first also names, so the record carries it as that key's boundary.
		session.appendCustomEntry("composition.multi-key", { keys: ["a", "b"], until: NOW + 3_600_000 });
		session.appendCustomEntry("composition.multi-key", { keys: ["a"], until: NOW - 1000, body: "x".repeat(270_000) });
		const first = compact(session, "first");
		expect(first.resume).toBeUndefined();
		expect(first.resumeLeftOut?.retryAt).toBe(NOW + 3_600_000);
		const second = compact(session, "second");
		const third = compact(session, "third");
		expect([second.resumeLeftOut?.compactionId, third.resumeLeftOut?.compactionId]).toEqual([first.id, first.id]);
	});

	it("counts a boundary's bytes until the copy that keeps it goes out of force", () => {
		setSystemTime(new Date(NOW));
		registerMultiKeyRule();
		const session = SessionManager.inMemory();
		// The first entry keeps the expired second one as the boundary of key "a" for ten days; the third, small, goes
		// out of force in an hour, which leaves the boundary carried and the record past the cap.
		session.appendCustomEntry("composition.multi-key", { keys: ["a", "b"], until: NOW + 10 * 86_400_000 });
		session.appendCustomEntry("composition.multi-key", { keys: ["a"], until: NOW - 1000, body: "x".repeat(270_000) });
		session.appendCustomEntry("composition.multi-key", { keys: ["c"], until: NOW + 3_600_000 });
		const first = compact(session, "first");
		expect(first.resume).toBeUndefined();
		expect(first.resumeLeftOut?.retryAt).toBe(NOW + 10 * 86_400_000);
	});

	it("builds again only once the copies it counted would fit, while copies written faster than they expire keep it past the cap", () => {
		const minute = 60_000;
		registerCarryRule("composition.timed", "all", { maxAgeMs: 60 * minute });
		const session = SessionManager.inMemory();
		let compactions = 0;
		let builds = 0;
		for (let at = 1; at <= 240; at++) {
			setSystemTime(new Date(NOW + at * minute));
			session.appendCustomEntry("composition.timed", { at, body: "x".repeat(30_000) });
			user(session, `turn ${at}`);
			if (at % 5 !== 0) continue;
			const compaction = compact(session, `${at}`);
			compactions++;
			if (built(compaction)) builds++;
		}
		// Eight copies fit the cap and nine do not, so a build that counts an hour of copies waits until all but the
		// newest eight of them are out of force: about once an hour, where the soonest single expiry builds again at
		// nearly every compaction.
		expect(compactions).toBe(48);
		expect(builds).toBeLessThanOrEqual(7);
	});

	it("measures a copy a patch made smaller as the writer copies it, so its mark can lift", async () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.expiring-prefix", "all", { maxAgeMs: 1000 });
		registerCarryRule("composition.permanent", "all");
		using dir = TempDir.createSync("@omp-composition-patched-");
		const session = await fileSession(dir);
		try {
			user(session, "seed");
			for (let n = 0; n < 2; n++) {
				session.appendCustomEntry("composition.expiring-prefix", { body: "x".repeat(140_000) });
			}
			const permanent = session.appendCustomMessageEntry("composition.permanent", "p".repeat(300_000), false);
			await session.flush();
			// The patch leaves the entry's stored line 300,000 characters long, where its copy holds five.
			await session.patchEntries([{ entryId: permanent, entry: { content: "short" } }]);
			const first = compact(session, "first");
			expect(first.resume).toBeUndefined();
			expect(first.resumeLeftOut).toMatchObject({ cause: "copies", retryAt: NOW + 1000 });
			setSystemTime(new Date(NOW + 2000));
			expect(compact(session, "second").resume).toBeDefined();
		} finally {
			await session.close();
		}
	});

	it("measures a copy whose mask changed as the mask writes it, so its mark can lift", async () => {
		using dir = TempDir.createSync("@omp-composition-masked-");
		setSystemTime(new Date(NOW));
		await Settings.init({ agentDir: dir.path(), inMemory: true, overrides: { "secrets.maskSessionStore": true } });
		const secret = plainYml("synthetic-composition-secret-517204");
		await maskRules(dir, secret);
		registerCarryRule("composition.expiring-masked", "all", { maxAgeMs: 10 * 60_000 });
		registerCarryRule("composition.permanent", "all");
		const writer = await fileSession(dir);
		writer.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		const written = Date.now();
		for (let n = 0; n < 2; n++) {
			writer.appendCustomEntry("composition.expiring-masked", { body: "x".repeat(140_000) });
		}
		writer.appendCustomMessageEntry("composition.permanent", "0123456789abcdef".repeat(20_000), false);
		await writer.flush();
		const file = writer.getSessionFile()!;
		await writer.close();
		// The rule comes after the line was written: the line holds 320,000 digits that the mask now hides. A session
		// that reads the file back finds that line changed, and the others as they were.
		await maskRules(dir, `${secret}\n${HEX_RULE}`);
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		session.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		try {
			if (!session.isHistoryLoaded()) await session.loadHistory();
			const first = compact(session, "first");
			expect(first.resume).toBeUndefined();
			expect(first.resumeLeftOut).toMatchObject({ cause: "copies", retryAt: written + 10 * 60_000 });
			expect(compact(session, "second").resumeLeftOut?.compactionId).toBe(first.id);
			// Once the large copies are out of force the mark lifts; the changed mask still keeps the record out.
			setSystemTime(new Date(written + 10 * 60_000));
			const third = compact(session, "third");
			expect(third.resumeLeftOut).toBeUndefined();
			expect(third.resume).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	it("asks whether the mask changed a copy only until the first that it did", async () => {
		using dir = TempDir.createSync("@omp-composition-mask-once-");
		setSystemTime(new Date(NOW));
		await Settings.init({ agentDir: dir.path(), inMemory: true, overrides: { "secrets.maskSessionStore": true } });
		const secret = plainYml("synthetic-composition-secret-517204");
		await maskRules(dir, secret);
		const writer = await fileSession(dir);
		writer.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		// A type no rule names is carried wherever it lies: five copies whose digits a later rule hides.
		for (let n = 0; n < 5; n++)
			writer.appendCustomEntry("composition.digits", { body: "0123456789abcdef".repeat(10) });
		await writer.flush();
		const file = writer.getSessionFile()!;
		await writer.close();
		await maskRules(dir, `${secret}\n${HEX_RULE}`);
		const session = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		session.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
		try {
			if (!session.isHistoryLoaded()) await session.loadHistory();
			const omissions = () => Object.values(SessionManager.storeMaskRecordOmissions).reduce((sum, n) => sum + n, 0);
			const before = omissions();
			// The session warns of and counts each refusal it answers; one build refuses once.
			expect(compact(session, "first").resume).toBeUndefined();
			expect(omissions() - before).toBe(1);
		} finally {
			await session.close();
		}
	});

	it("measures a previous record's copy as the writer copies it, with an image as its blob reference", async () => {
		setSystemTime(new Date(NOW));
		using dir = TempDir.createSync("@omp-composition-held-image-");
		const session = await fileSession(dir);
		try {
			// A type no rule names is carried wherever it lies; the entry holds 400,000 characters of image data.
			session.appendCustomMessageEntry(
				"composition.image-notice",
				[
					{ type: "text", text: "a screenshot" },
					{ type: "image", data: Buffer.alloc(300_000, 7).toString("base64"), mimeType: "image/png" },
				],
				true,
			);
			user(session, "after the image");
			expect(compact(session, "first").resume).toBeDefined();
			user(session, "after the first compaction");
			expect(compact(session, "second").resume).toBeDefined();
		} finally {
			await session.close();
		}
	});

	it("builds again past the cap of the reducer states only as the session doubles", () => {
		setSystemTime(new Date(NOW));
		registerBigStateReducer();
		const session = SessionManager.inMemory();
		session.appendCustomEntry("composition.state", { body: STATE_BODY });
		let builds = 0;
		for (let turn = 1; turn <= 400; turn++) {
			user(session, `turn ${turn} ${"t".repeat(2_000)}`);
			if (turn % 4 !== 0) continue;
			const compaction = compact(session, `${turn}`);
			expect(compaction.resumeLeftOut?.cause).toBe("states");
			if (built(compaction)) builds++;
		}
		// Every entry can change the states; each build waits for the session to add what the one before read.
		expect(builds).toBeLessThanOrEqual(Math.log2(session.getEntries().length) + 2);
	});

	it("builds again past the cap of keyed copies only as the session doubles", () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.keyed", "newest", { key: "key" });
		const session = SessionManager.inMemory();
		let marked = 0;
		let builds = 0;
		for (let turn = 1; turn <= 400; turn++) {
			// A new key each turn: the newest copies only grow, and each new entry is one that could replace a copy.
			session.appendCustomEntry("composition.keyed", { key: `k${turn}`, body: "k".repeat(3_000) });
			if (turn % 4 !== 0) continue;
			const compaction = compact(session, `${turn}`);
			const mark = compaction.resumeLeftOut;
			if (!mark) continue;
			marked++;
			// The first build past the cap can be the states' with the copies just under it; later ones are the copies'.
			expect(["selection", "states"]).toContain(mark.cause);
			if (built(compaction)) builds++;
		}
		expect(marked).toBeGreaterThan(50);
		expect(builds).toBeLessThanOrEqual(Math.log2(session.getEntries().length) + 2);
	});

	it("keeps a mark of the copies across patch and prune records that change no copy it counts", async () => {
		setSystemTime(new Date(NOW));
		registerCarryRule("composition.expiring-held", "all", { maxAgeMs: 10 * 60_000 });
		registerCarryRule("composition.permanent", "all");
		using dir = TempDir.createSync("@omp-composition-uncarried-");
		const session = await fileSession(dir);
		try {
			for (let n = 0; n < 2; n++) {
				session.appendCustomEntry("composition.expiring-held", { body: "x".repeat(140_000) });
			}
			const permanent = session.appendCustomMessageEntry("composition.permanent", "a small copy", false);
			const asked = user(session, "a question");
			const result = session.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "a result" }],
				isError: false,
				timestamp: Date.now(),
			});
			const first = compact(session, "first");
			expect(first.resumeLeftOut?.cause).toBe("copies");
			await session.patchEntries([{ entryId: asked, message: { content: "a patched question" } }]);
			session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
				results: [{ entryId: result, notice: "pruned", prunedAt: Date.now() }],
			});
			expect(compact(session, "second").resumeLeftOut?.compactionId).toBe(first.id);
			// A patch of a copy the mark counted can make the record smaller: the next compaction builds again.
			await session.patchEntries([{ entryId: permanent, entry: { content: "patched" } }]);
			expect(built(compact(session, "third"))).toBe(true);
		} finally {
			await session.close();
		}
	});

	it("lifts a mark of the copies when a patch makes a counted copy one its rule no longer accepts", async () => {
		setSystemTime(new Date(NOW));
		registerAcceptedRule();
		const session = SessionManager.inMemory();
		const target = session.appendCustomMessageEntry("composition.accepted", `active:${"x".repeat(300_000)}`, false);
		const first = compact(session, "first");
		expect(first.resumeLeftOut?.cause).toBe("copies");
		// After the patch the rule takes the entry no more, so the record carries no copy of it.
		await session.patchEntries([{ entryId: target, entry: { content: "closed" } }]);
		expect(compact(session, "second").resume).toBeDefined();
	});

	it("over 400 generated sessions, skips a build only where the record from every entry cannot fit", async () => {
		const minute = 60_000;
		registerCarryRule("composition.expiring-large", "all", { maxAgeMs: 30 * minute });
		registerCarryRule("composition.permanent", "all");
		registerAcceptedRule();
		registerMultiKeyRule();
		registerBigStateReducer();
		using settingsDir = TempDir.createSync("@omp-composition-generated-");
		setSystemTime(new Date(NOW));
		await Settings.init({
			agentDir: settingsDir.path(),
			inMemory: true,
			overrides: { "secrets.maskSessionStore": true },
		});
		const secret = plainYml("synthetic-composition-secret-517204");
		// The truth at each compaction: the record a build from every entry gives, with no mark and no cap, through
		// the writer's own copy, which stores images as blob references and masks what the mask hides.
		const build = resumeRecordModule.buildResumeRecord;
		const captured: { whole?: ResumeRecord; truth?: ResumeRecord } = {};
		const spy = spyOn(resumeRecordModule, "buildResumeRecord").mockImplementation(source => {
			captured.whole = buildResumeRecordCandidate(source, undefined, true);
			captured.truth = captured.whole && recordWithinCap(captured.whole);
			return build(source);
		});
		const failures: string[] = [];
		const cases = {
			skipped: 0,
			skippedInGrowthWindow: 0,
			rebuiltAfterMark: 0,
			markedWithExpiredBoundary: 0,
			patchedBeforeOverflow: 0,
			patchedAfterOverflow: 0,
			patchedOutOfItsRule: 0,
			keptAcrossUncarriedChange: 0,
			markedPastChangedMask: 0,
			carriedImage: 0,
			refused: 0,
			copies: 0,
			selection: 0,
			states: 0,
		};
		try {
			for (let seed = 1; seed <= 400 && failures.length < 12; seed++) {
				const next = seeded(seed);
				setSystemTime(new Date(NOW + seed * 86_400_000));
				// Each session reads mask sources of its own, so a rule an earlier session added never hides its text.
				using agentDir = TempDir.createSync("@omp-composition-masks-");
				await maskRules(agentDir, secret);
				using dir = TempDir.createSync("@omp-composition-seed-");
				const session = await fileSession(dir);
				session.setStoreMasking({ enabled: () => true, agentDir: agentDir.path() });
				const permanents: string[] = [];
				const accepted = new Set<string>();
				const large: string[] = [];
				const asked: string[] = [];
				const results: string[] = [];
				let hexWritten = false;
				let masked = false;
				let overflowed = false;
				let readPastCap = 0;
				// What the entries since the compaction that holds the newest record or mark can do to the record, by
				// the test's own account.
				const unchanged = () => ({ patchedCopy: false, newest: false, uncarriedChange: false, maskChange: false });
				let since = unchanged();
				for (let step = 1; step <= 60; step++) {
					setSystemTime(new Date(Date.now() + Math.floor(next() * 5 * minute)));
					const roll = next();
					if (roll < 0.1) {
						// Two large copies in force pass the cap; one alone does not.
						session.appendCustomEntry("composition.expiring-large", { step, body: "x".repeat(140_000) });
					} else if (roll < 0.17) {
						// A newest copy of one or two keys, some already expired, so that a copy naming both keys
						// carries an expired newest one of the other key as its boundary.
						const keys = next() < 0.5 ? ["k1", "k2"] : [next() < 0.5 ? "k1" : "k2"];
						const until = Date.now() + Math.floor((next() - 0.3) * 20 * minute);
						const body = next() < 0.5 ? "x".repeat(140_000) : "";
						session.appendCustomEntry("composition.multi-key", { step, keys, until, body });
						since.newest = true;
					} else if (roll < 0.21) {
						// A permanent copy, at times of 320,000 hex digits, which passes the cap alone: a patch that
						// shrinks it, or a later mask rule that hides it, decides whether the record can fit again.
						// Half are of a rule that takes only an entry that starts "active:", which a patch can end.
						const hex = next() < 0.5;
						hexWritten ||= hex && !masked;
						const body = hex ? "0123456789abcdef".repeat(20_000) : `permanent ${step}`;
						const taken = next() < 0.5;
						const id = taken
							? session.appendCustomMessageEntry("composition.accepted", `active:${body}`, false)
							: session.appendCustomMessageEntry("composition.permanent", body, false);
						permanents.push(id);
						if (taken) accepted.add(id);
						if (hex) large.push(id);
					} else if (roll < 0.25 && permanents.length > 0) {
						// Most patches shrink a large copy, the newest first, so that the copies can fit again.
						const target =
							large.length > 0 && next() < 0.8
								? large.pop()!
								: permanents[Math.floor(next() * permanents.length)]!;
						// The entry's line is on disk first, as a patch of an older entry finds it: the line keeps its
						// length, and only the copy shrinks.
						await session.flush();
						const content = accepted.has(target) ? `closed ${step}` : `patched ${step}`;
						await session.patchEntries([{ entryId: target, entry: { content } }]);
						since.patchedCopy = true;
						if (accepted.has(target)) cases.patchedOutOfItsRule++;
						if (overflowed) cases.patchedAfterOverflow++;
						else cases.patchedBeforeOverflow++;
					} else if (roll < 0.28 && asked.length > 0) {
						const target = asked[Math.floor(next() * asked.length)]!;
						await session.patchEntries([{ entryId: target, message: { content: `patched ${step}` } }]);
						since.uncarriedChange = true;
					} else if (roll < 0.31 && results.length > 0) {
						const target = results[Math.floor(next() * results.length)]!;
						session.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
							results: [{ entryId: target, notice: "pruned", prunedAt: Date.now() }],
						});
						since.uncarriedChange = true;
					} else if (roll < 0.33) {
						// A type no rule names, carried wherever it lies: its image goes to a blob.
						session.appendCustomMessageEntry(
							"composition.image-notice",
							[
								{ type: "text", text: `image ${step}` },
								{ type: "image", data: Buffer.alloc(150_000, step).toString("base64"), mimeType: "image/png" },
							],
							true,
						);
					} else if (roll < 0.35) {
						// One state in three passes the cap; the others bring the states back under it.
						const body = next() < 1 / 3 ? STATE_BODY : "";
						session.appendCustomEntry("composition.state", { step, body });
					} else if (roll < 0.36 && !masked) {
						await maskRules(agentDir, `${secret}\n${HEX_RULE}`);
						masked = true;
						since.maskChange = true;
					} else if (roll < 0.55) {
						asked.push(user(session, `turn ${step}`));
					} else if (roll < 0.62) {
						results.push(
							session.appendMessage({
								role: "toolResult",
								toolCallId: `call-${step}`,
								toolName: "read",
								content: [{ type: "text", text: `result ${step}` }],
								isError: false,
								timestamp: Date.now(),
							}),
						);
					} else if (roll < 0.8) {
						session.appendCustomEntry("composition.small", { step });
					} else {
						const holder = session
							.getBranch()
							.findLast(
								entry =>
									entry.type === "compaction" &&
									(entry.resume !== undefined || entry.resumeLeftOut !== undefined),
							) as CompactionEntry | undefined;
						const before = holder?.resume ? undefined : holder?.resumeLeftOut;
						Object.assign(captured, { whole: undefined, truth: undefined });
						const compaction = compact(session, `${step}`);
						const mark = compaction.resumeLeftOut;
						const at = `seed ${seed} step ${step}`;
						const { whole, truth } = captured;
						const fits = truth !== undefined;
						if (compaction.resume) {
							if (!Bun.deepEquals(shape(compaction.resume), shape(truth))) {
								failures.push(`${at}: a record other than the one built from every entry`);
							}
							if (before) cases.rebuiltAfterMark++;
							const image = compaction.resume.carried.some(
								({ entry }) =>
									entry.type === "custom_message" && entry.customType === "composition.image-notice",
							);
							if (image) cases.carriedImage++;
						} else if (mark && mark.compactionId !== compaction.id) {
							cases.skipped++;
							if (since.uncarriedChange) cases.keptAcrossUncarriedChange++;
							if (fits) {
								// A mark of the selection or the states may skip a record that fits only until the
								// session has grown by what the mark's build read.
								if (mark.cause === "copies" || mark.grownBytes! >= mark.readBytes!) {
									failures.push(`${at}: skipped a record that fits, under a mark of the ${mark.cause}`);
								} else cases.skippedInGrowthWindow++;
							}
						} else if (mark) {
							overflowed = true;
							cases[mark.cause]++;
							if (fits) failures.push(`${at}: marked a record that fits`);
							if (mark.retryAt !== undefined && mark.retryAt <= Date.now()) {
								failures.push(`${at}: a mark whose retry time is not after its build`);
							}
							if (mark.cause !== "copies") readPastCap += mark.readBytes!;
							if (masked && hexWritten) cases.markedPastChangedMask++;
							// A build past the cap before the earlier mark's retry time follows an entry that can make
							// the record smaller under that mark's cause, or a change of the mask rules.
							if (before && (before.retryAt === undefined || Date.now() < before.retryAt)) {
								const shrinkable =
									since.maskChange ||
									since.patchedCopy ||
									(before.cause === "selection" && since.newest) ||
									before.cause === "states";
								if (!shrinkable) failures.push(`${at}: built past the cap with nothing to shrink it`);
							}
							const expiredBoundary = whole?.carried.some(({ entry }) => {
								const data = entry.type === "custom" ? (entry.data as { until?: unknown }) : undefined;
								return (
									entry.type === "custom" &&
									entry.customType === "composition.multi-key" &&
									typeof data?.until === "number" &&
									data.until <= Date.now()
								);
							});
							if (expiredBoundary) cases.markedWithExpiredBoundary++;
						} else {
							// Neither a record nor a mark: a changed mask refuses it, as it refuses the truth.
							if (whole !== undefined) failures.push(`${at}: left out a record the truth builds`);
							cases.refused++;
						}
						if (compaction.resume || mark) since = unchanged();
					}
				}
				await session.flush();
				const sessionBytes = fs.statSync(session.getSessionFile()!).size;
				// Each build past the cap of the selection or the states reads at least twice what the one before
				// read, so together they read no more than a few times the session.
				if (readPastCap > 4 * sessionBytes) {
					failures.push(`seed ${seed}: builds past the cap read ${readPastCap} bytes of ${sessionBytes}`);
				}
				await session.close();
			}
		} finally {
			spy.mockRestore();
		}
		console.log("SIZE_MARK_CASES", JSON.stringify(cases));
		expect(failures).toEqual([]);
		// The generator makes each case it checks.
		expect(Object.entries(cases).filter(([, count]) => count === 0)).toEqual([]);
	}, 600_000);
});
