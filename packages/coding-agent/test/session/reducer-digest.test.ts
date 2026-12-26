import { afterEach, expect, it, vi } from "bun:test";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	registerSessionReducer,
	type SessionReducer,
	sessionReducersDigest,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "../utilities";

afterEach(() => vi.restoreAllMocks());

function countingReducer(id: string): SessionReducer<{ count: number }, number> {
	return {
		id,
		version: 1,
		scope: "path",
		retains: "the count of entries",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
	};
}

it("reads each settings function once per reducer read and hashes only when the digest's inputs change", () => {
	let limit = 1;
	let settingsReads = 0;
	const reducer = countingReducer("digest-cost.settings");
	registerSessionReducer(reducer, {
		settings: () => {
			settingsReads++;
			return { limit };
		},
	});
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	expect(session.readReducer(reducer)).toBe(1);

	const hashes = vi.spyOn(Bun.CryptoHasher.prototype, "update");
	settingsReads = 0;
	for (let read = 0; read < 20; read++) expect(session.readReducer(reducer)).toBe(1);
	expect(settingsReads).toBe(20);
	expect(hashes).not.toHaveBeenCalled();

	const before = sessionReducersDigest();
	limit = 2;
	const changed = sessionReducersDigest();
	expect(changed).not.toBe(before);
	expect(sessionReducersDigest()).toBe(changed);
	registerSessionReducer(countingReducer("digest-cost.registered"));
	expect(sessionReducersDigest()).not.toBe(changed);
});

it("follows a settings object given at registration when it changes in place", () => {
	const settings = { window: 3 };
	registerSessionReducer(countingReducer("digest-cost.object-settings"), { settings });
	const before = sessionReducersDigest();
	settings.window = 4;
	expect(sessionReducersDigest()).not.toBe(before);
});

/** A session with `compactions` compactions, each with a resume record, and turns before, between and after them. */
function compactedSession(compactions: number): SessionManager {
	const session = SessionManager.inMemory();
	for (let round = 0; round <= compactions; round++) {
		let kept = "";
		for (let turn = 0; turn < 3; turn++) {
			const id = session.appendMessage({ role: "user", content: `request ${round}.${turn}`, timestamp: Date.now() });
			if (turn === 1) kept = id;
			session.appendMessage(assistantMsg(`answer ${round}.${turn}`));
		}
		if (round < compactions) {
			const compaction = session.appendCompaction(`Summary ${round}`, undefined, kept, 1_000);
			expect((session.getEntry(compaction) as CompactionEntry).resume).toBeDefined();
		}
	}
	return session;
}

function countedSettings(id: string): { reducer: SessionReducer<{ count: number }, number>; reads: () => number } {
	let reads = 0;
	const reducer = countingReducer(id);
	registerSessionReducer(reducer, {
		settings: () => {
			reads++;
			return { limit: 1 };
		},
	});
	return { reducer, reads: () => reads };
}

it("reads each settings function once on a first read that starts from a resume record", () => {
	const { reducer, reads } = countedSettings("digest-cost.record-start");
	const session = compactedSession(1);
	const before = reads();
	expect(session.readReducer(reducer)).toBe(session.getLoadedBranch().length);
	expect(reads() - before).toBe(1);
});

it("reads each settings function once on a first read that refuses two resume records", () => {
	const { reducer, reads } = countedSettings("digest-cost.record-refused");
	const session = compactedSession(2);
	const before = reads();
	// A clock behind both records' build times refuses each after admitting it.
	expect(session.readReducer(reducer, undefined, Date.now() - 60_000)).toBe(session.getLoadedBranch().length);
	expect(reads() - before).toBe(1);
});
