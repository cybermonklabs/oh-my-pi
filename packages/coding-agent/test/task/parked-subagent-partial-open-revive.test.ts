/**
 * A message to a parked subagent whose transcript holds a compaction with a resume record, long enough that the
 * revive's `SessionManager.open` reads it from that compaction's cut on, revives it, warm and cold, with the
 * conversation a full open of the same transcript gives.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	IRC_ROSTER_ENTRY,
	type IrcRosterRecord,
	ircRosterRecordOf,
} from "@oh-my-pi/pi-coding-agent/task/irc-roster-records";
import { localSession } from "../helpers/local-session";
import { CountingStorage } from "../session/counting-storage";
import { assistant, FullReadStorage, KiB, MiB, openFullReference, user } from "../session/resume-tail-fixture";
import { openReviveEnv, type ReviveEnv, spawnerOptions, WAKE_BODY } from "./revive-harness";

/** Text of about `bytes` bytes, distinct per `n`. */
function filler(n: number, bytes: number): string {
	const word = `pad${n} `;
	return word.repeat(Math.ceil(bytes / word.length)).slice(0, bytes);
}

/**
 * Lengthens the parked transcript at `file` past twice the first suffix window of a partial open: the entries
 * `before` appends, request and reply pairs of about 3.9 KB each until it holds `bytes`, then a compaction that keeps
 * the last 100 KB, then one more pair. Returns the bytes stored then.
 */
async function lengthenWithCompaction(
	file: string,
	cwd: string,
	before: (manager: SessionManager) => void = () => {},
	bytes = 1.25 * MiB,
): Promise<Uint8Array> {
	const manager = await SessionManager.open(file, cwd, new FullReadStorage(), { suppressBreadcrumb: true });
	before(manager);
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < bytes; n++) {
		const at = size();
		const message = n % 2 === 0 ? user(filler(n, 3800)) : assistant(filler(n, 3700), "mock", "mock-model");
		offsets.push({ id: manager.appendMessage(message), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	manager.appendMessage(user("after the compaction"));
	manager.appendMessage(assistant("noted after the compaction", "mock", "mock-model"));
	await manager.close();
	return Bun.file(file).bytes();
}

/** The conversation a full open of `stored` (every entry read, no resume record) gives at its leaf. */
async function fullOpenMessages(file: string, cwd: string, stored: Uint8Array): Promise<AgentMessage[]> {
	const reference = await openFullReference(file, cwd, stored);
	try {
		return reference.buildSessionContext().messages;
	} finally {
		await reference.close();
	}
}

describe("a message to a parked subagent whose transcript opens from its newest compaction on", () => {
	let env: ReviveEnv | undefined;

	afterEach(async () => {
		await env?.close();
		env = undefined;
	}, 30_000);

	for (const kind of ["warm", "cold"] as const) {
		it(`revives it ${kind} with the conversation of a full open`, async () => {
			env = await openReviveEnv();
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const id = `Long${kind}`;
			const spawned = await env.spawn({ ...spawnerOptions(root.toolSession), ...env.subagentInputs(id) });
			await env.park(id);
			const stored = await lengthenWithCompaction(spawned.sessionFile, env.cwd);
			const expected = await fullOpenMessages(spawned.sessionFile, env.cwd, stored);
			if (kind === "cold") env.dropWarmReviver(id);

			const partialBefore = SessionManager.transcriptLoads.partial;
			const sent = await env.ircSend(id);

			expect(sent.receipt.error).toBeUndefined();
			expect(sent.receipt.outcome).toBe("revived");
			expect(SessionManager.transcriptLoads.partial - partialBefore).toBe(1);
			const messages = localSession(AgentRegistry.global().get(id)?.session).messages;
			expect(messages.slice(0, expected.length)).toEqual(expected);
			const woken = messages[expected.length];
			expect(woken?.role === "custom" || woken?.role === "user" ? JSON.stringify(woken.content) : "").toContain(
				WAKE_BODY,
			);
		}, 120_000);
	}

	it("revives it warm past the roster record's caps without reading the history", async () => {
		env = await openReviveEnv();
		const root = env.createLiveParent();
		env.installColdReviver(root);
		const id = "LongRosters";
		const spawned = await env.spawn({ ...spawnerOptions(root.toolSession), ...env.subagentInputs(id) });
		await env.park(id);
		const spawnRecords: IrcRosterRecord[] = [];
		await lengthenWithCompaction(spawned.sessionFile, env.cwd, manager => {
			for (const entry of manager.getEntries()) {
				const record = ircRosterRecordOf(entry);
				if (record) spawnRecords.push(record);
			}
			// More blocks than the record keeps, then the spawn's own blocks again, which stay among the newest.
			for (let n = 0; n < 40; n++) {
				manager.appendCustomEntry(IRC_ROSTER_ENTRY, {
					block: `other-block-${n}`,
					roster: { peers: [], parkedCount: n, omittedCount: 0 },
				});
			}
			for (const record of spawnRecords) manager.appendCustomEntry(IRC_ROSTER_ENTRY, record);
		});
		expect(spawnRecords.length).toBeGreaterThan(0);

		const loads = { ...SessionManager.transcriptLoads };
		const revived = await env.revive(id);
		expect(SessionManager.transcriptLoads.partial - loads.partial).toBe(1);
		expect(SessionManager.transcriptLoads.history - loads.history).toBe(0);
		expect(revived.session.sessionManager.isHistoryLoaded()).toBe(false);
	}, 120_000);

	it("revives it cold from a long transcript reading less than the whole transcript", async () => {
		const counting = new CountingStorage();
		const previous = defaultSessionStorage();
		setDefaultSessionStorage(counting);
		try {
			env = await openReviveEnv();
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const id = "LongCold";
			const spawned = await env.spawn({ ...spawnerOptions(root.toolSession), ...env.subagentInputs(id) });
			await env.park(id);
			const stored = await lengthenWithCompaction(spawned.sessionFile, env.cwd, undefined, 3 * MiB);
			env.dropWarmReviver(id);
			counting.bytes.clear();
			await env.revive(id);
			// The persisted reviver's peek and the revive's open each read the head and the newest compaction's cut on.
			expect(counting.bytesOf(spawned.sessionFile)).toBeLessThan(stored.byteLength);
		} finally {
			setDefaultSessionStorage(previous);
		}
	}, 120_000);
});
