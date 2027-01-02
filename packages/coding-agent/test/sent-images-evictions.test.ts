import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { IMAGE_EVICTIONS_CUSTOM_TYPE, SentImages } from "@oh-my-pi/pi-coding-agent/session/sent-images";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const modelA = { provider: "p", id: "a" } as Model;
const modelB = { provider: "p", id: "b" } as Model;

function evictions(session: SessionManager, model: Model, evicted: string[]): void {
	session.appendCustomEntry(IMAGE_EVICTIONS_CUSTOM_TYPE, { model: `${model.provider}/${model.id}`, evicted });
}

function sorted(keys: Set<string>): string[] {
	return [...keys].sort();
}

/** The evictions per model as a walk over the whole branch reads them, clearing at each compaction and reset. */
function evictionsOfWholeBranch(branch: readonly SessionEntry[]): Map<string, string[]> {
	const found = new Map<string, Set<string>>();
	for (const entry of branch) {
		if (entry.type === "compaction" || entry.type === "reset_boundary") found.clear();
		if (entry.type !== "custom" || entry.customType !== IMAGE_EVICTIONS_CUSTOM_TYPE) continue;
		const data = entry.data as { model: string; evicted: string[] };
		let keys = found.get(data.model);
		if (!keys) found.set(data.model, (keys = new Set()));
		for (const key of data.evicted) keys.add(key);
	}
	return new Map([...found].map(([model, keys]) => [model, [...keys].sort()]));
}

describe("SentImages evictions kept on the branch", () => {
	it("reads the evictions since the newest compaction or reset, per model", () => {
		const session = SessionManager.inMemory();
		const sent = new SentImages({ epoch: () => 0, branch: session });
		session.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		evictions(session, modelA, ["a1", "a2"]);
		evictions(session, modelB, ["b1"]);
		evictions(session, modelA, ["a3"]);
		expect(sorted(sent.evictedFor(modelA))).toEqual(["a1", "a2", "a3"]);
		expect(sorted(sent.evictedFor(modelB))).toEqual(["b1"]);

		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		session.appendCompaction("summary", undefined, kept, 1000);
		expect(sorted(sent.evictedFor(modelA))).toEqual([]);
		evictions(session, modelA, ["a4"]);
		expect(sorted(sent.evictedFor(modelA))).toEqual(["a4"]);
		expect(sorted(sent.evictedFor(modelB))).toEqual([]);

		session.appendResetBoundary();
		expect(sorted(sent.evictedFor(modelA))).toEqual([]);
		evictions(session, modelB, ["b2"]);
		expect(sorted(sent.evictedFor(modelB))).toEqual(["b2"]);
	});

	it("reads none on a branch that ends with a compaction", () => {
		const session = SessionManager.inMemory();
		const sent = new SentImages({ epoch: () => 0, branch: session });
		evictions(session, modelA, ["a1"]);
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		session.appendCompaction("summary", undefined, kept, 1000);
		expect(sorted(sent.evictedFor(modelA))).toEqual([]);
	});

	it("reads what a walk over the whole branch reads, for random branches", () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed / 2147483648;
		};
		for (let round = 0; round < 200; round++) {
			const branch: SessionEntry[] = [];
			const length = Math.floor(random() * 40);
			for (let index = 0; index < length; index++) {
				const roll = random();
				const base = { id: `e${index}`, parentId: index === 0 ? null : `e${index - 1}`, timestamp: "" };
				if (roll < 0.1) branch.push({ ...base, type: "compaction" } as SessionEntry);
				else if (roll < 0.15) branch.push({ ...base, type: "reset_boundary" } as SessionEntry);
				else if (roll < 0.6) {
					const model = random() < 0.5 ? "p/a" : "p/b";
					const evicted = [`k${Math.floor(random() * 6)}`, `k${Math.floor(random() * 6)}`];
					branch.push({
						...base,
						type: "custom",
						customType: IMAGE_EVICTIONS_CUSTOM_TYPE,
						data: { model, evicted },
					} as SessionEntry);
				} else branch.push({ ...base, type: "custom", customType: "other", data: {} } as SessionEntry);
			}
			const sent = new SentImages({
				epoch: () => 0,
				branch: { getBranchView: () => branch, appendCustomEntry: () => "" },
			});
			const expected = evictionsOfWholeBranch(branch);
			for (const model of [modelA, modelB]) {
				expect(sorted(sent.evictedFor(model))).toEqual(expected.get(`${model.provider}/${model.id}`) ?? []);
			}
		}
	});
});
