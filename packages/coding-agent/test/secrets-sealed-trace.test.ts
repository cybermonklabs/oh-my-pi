/**
 * A live bash run publishes its whole shell trace (up to 20,000 journal records) with every trace poll and every
 * preview update, and the secret boundary redacts each publication. Each frame's lists are sealed as they are read
 * (`sealToolDetailList`), and a frame's history names the run it keeps from the previous frame's. So a redaction
 * pass skips a list it found clean under the current secret registry, and in a new history the kept run of a
 * history it found clean; it reads only the records that are new. These tests hold the two sides of that: a later
 * pass no longer reads every record of the trace, and its output stays exactly the output of a full walk.
 */
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	deobfuscateToolArguments,
	obfuscateToolArguments,
	obfuscateToolResult,
	redactToolResult,
	type SealedListRun,
	sealToolDetail,
	sealToolDetailList,
} from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { type SecretEntry, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";

/** The boundary `sdk.ts` gives tools when the session has secrets. */
function secretBoundary(obfuscator: SecretObfuscator) {
	return {
		prepareArguments: (args: Record<string, unknown>) => deobfuscateToolArguments(obfuscator, args),
		sanitizeArguments: (args: Record<string, unknown>) =>
			obfuscator.withOutputRedaction(() => obfuscateToolArguments(obfuscator, args)),
		transformResult: (result: AgentToolResult<unknown>) =>
			obfuscator.withOutputRedaction(() => obfuscateToolResult(obfuscator, result)),
		deliverUpdate: (update: AgentToolResult<unknown>, _name: string, deliver: (update: unknown) => void) =>
			deliver(obfuscator.withOutputRedaction(() => redactToolResult(obfuscator, update)).result),
		sanitizeText: (text: string) => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
	};
}

/**
 * Runs `pass` and returns its result with the number of `WeakMap` lookups it made. A pass that reads a record makes
 * at least one (the record's clean mark); one that skips the record as part of a clean run makes none for it.
 */
function countLookups<T>(pass: () => T): { value: T; lookups: number } {
	const prototype = WeakMap.prototype as { get: (this: WeakMap<WeakKey, unknown>, key: WeakKey) => unknown };
	const original = prototype.get;
	let lookups = 0;
	prototype.get = function (this: WeakMap<WeakKey, unknown>, key: WeakKey) {
		lookups++;
		return original.call(this, key);
	};
	try {
		return { value: pass(), lookups };
	} finally {
		prototype.get = original;
	}
}

describe("live shell trace redaction", () => {
	it("reads only the new records of a long trace on each update", async () => {
		const obfuscator = new SecretObfuscator(
			[{ type: "plain", content: "configured-secret-value-0001", mode: "obfuscate" }],
			"fixed-test-key",
		);
		const boundary = secretBoundary(obfuscator);
		let scanned = 0;
		const collect = obfuscator.collectTextForObfuscation.bind(obfuscator);
		obfuscator.collectTextForObfuscation = (text, shared) => {
			scanned++;
			return collect(text, shared);
		};
		// Lookups each trace poll pass made, against the journal records its frame held.
		const polls: Array<{ records: number; running: boolean; lookups: number }> = [];
		const transformResult = boundary.transformResult;
		boundary.transformResult = result => {
			const trace = result.details as { history?: unknown[]; status?: number } | undefined;
			if (!trace?.history) return transformResult(result);
			const { value, lookups } = countLookups(() => transformResult(result));
			polls.push({ records: trace.history.length, running: trace.status === undefined, lookups });
			return value;
		};
		const manager = new AsyncJobManager({});
		const session = {
			cwd: os.tmpdir(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings: Settings.isolated(),
			asyncJobManager: manager,
		} as unknown as ToolSession;
		// Strings each update's delivery pass read, against the journal records its trace held. A trace without a
		// `status` is a live frame; the settled one is read once, in full, from the finished run.
		const walks: Array<{ records: number; running: boolean; scanned: number }> = [];
		try {
			await new BashTool(session).execute(
				"call-long-trace",
				{
					command:
						'for i in $(seq 1 1000); do echo "line $i of ordinary output"; done; for j in 1 2 3 4 5 6 7 8; do echo "tick $j"; sleep 0.15; done',
				},
				undefined,
				update => {
					const before = scanned;
					boundary.deliverUpdate(update as AgentToolResult<unknown>, "bash", () => {});
					const trace = (update.details as { trace?: { history?: unknown[]; status?: number } } | undefined)
						?.trace;
					walks.push({
						records: trace?.history?.length ?? 0,
						running: trace !== undefined && trace.status === undefined,
						scanned: scanned - before,
					});
				},
				{ toolSecrets: boundary } as unknown as AgentToolContext,
			);
		} finally {
			await manager.dispose();
		}
		const long = walks.filter(walk => walk.running && walk.records >= 2000);
		// The run produced deliveries of a long live trace at all; without them the bound below proves nothing.
		expect(long.length).toBeGreaterThan(2);
		// A full walk reads every key and string of each record, about fourteen per record. A delivery follows the
		// trace poll's own pass over the same frame, so it reads the update's top level, not the records.
		expect(Math.max(...long.map(walk => walk.scanned / walk.records))).toBeLessThan(1);
		// Live poll passes while the command ticks: each frame adds a few records to a long journal. (The settled
		// frame is the run's whole final snapshot, read in full once.)
		const ticking = polls.filter(
			(poll, index) =>
				index > 0 && poll.running && poll.records >= 2000 && poll.records - polls[index - 1]!.records < 50,
		);
		expect(ticking.length).toBeGreaterThan(2);
		// A pass that looks up each record makes a lookup per record or more; reading only new ones makes far fewer.
		expect(Math.max(...ticking.map(poll => poll.lookups / poll.records))).toBeLessThan(0.25);
	}, 60_000);
});

/** Deterministic random numbers (mulberry32), so a failing seed replays. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const CONFIGURED = "configured-secret-alpha-0001";
const NAMED = ["named-secret-beta-0002", "named-secret-gamma-0003", "named-secret-delta-0004"];
const TOKEN = /tok_[a-z0-9]{8,}/;
/** Words no registry in these tests redacts. */
const CLEAN = ["ordinary", "src/app.ts", "build ok", "", "tok_", "ef56gh78"];
const WORDS = [
	...CLEAN,
	"$$NOT_A_PLACEHOLDER:L$$",
	"tok_ab12cd34ef",
	CONFIGURED,
	...NAMED,
	`prefix ${NAMED[0]} suffix`,
];

function entries(): SecretEntry[] {
	return [
		{ type: "plain", content: CONFIGURED, mode: "obfuscate" },
		{ type: "regex", content: TOKEN.source, mode: "obfuscate" },
	];
}

/**
 * Two sessions whose registries differ; each is a pair of identical obfuscators, one redacting the sealed trace and
 * one redacting an unsealed copy of the same records, fed the same operations in the same order.
 */
function sessionPair(key: string) {
	return { sealed: new SecretObfuscator(entries(), key), full: new SecretObfuscator(entries(), key) };
}

describe("sealed trace records", () => {
	it("are frozen with everything under them, and a record holding an accessor is not", () => {
		const record = { kind: "Output", text: "a", argv: ["x", { deep: "y" }] };
		expect(sealToolDetail(record)).toBe(true);
		expect(Object.isFrozen(record)).toBe(true);
		expect(Object.isFrozen(record.argv[1])).toBe(true);
		const accessor = {
			get text() {
				return "varies";
			},
		};
		expect(sealToolDetail({ nested: accessor })).toBe(false);
		expect(Object.isFrozen(accessor)).toBe(false);
		expect(sealToolDetail({ at: new Uint8Array(1) })).toBe(false);
	});

	it("make a frozen copy of a list, kept as it is once sealed, and unsealed when an item cannot be", () => {
		const items = [{ a: "x" }, { b: "y" }];
		const list = sealToolDetailList(items);
		expect(list).not.toBe(items);
		expect(list).toEqual(items);
		expect(Object.isFrozen(list) && Object.isFrozen(items[0])).toBe(true);
		expect(Object.isFrozen(items)).toBe(false);
		expect(sealToolDetailList(list)).toBe(list);
		const holding = sealToolDetailList([{ at: new Uint8Array(1) }]);
		expect(Object.isFrozen(holding)).toBe(false);
		expect(sealToolDetailList(holding)).not.toBe(holding);
	});

	it("skip the run a list keeps from an earlier list found clean, and only a run of the same items", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: CONFIGURED, mode: "obfuscate" }], "unit-key");
		const redact = (history: unknown[]) =>
			obfuscator.withOutputRedaction(() => redactToolResult(obfuscator, { content: [], details: { history } }))
				.result.details;
		const records = Array.from({ length: 5000 }, (_, i) => ({ seq: i, kind: "Output", text: `line ${i}` }));
		const first = sealToolDetailList(records);
		redact(first);
		// The journal evicts two records from the front and adds one.
		const next = [...first.slice(2), { seq: 5000, kind: "Output", text: "line 5000" }];
		const kept: SealedListRun<(typeof records)[number]> = { list: first, start: 2, count: 4998 };
		expect(countLookups(() => redact(sealToolDetailList(next, kept))).lookups).toBeLessThan(50);
		// Control: the same records without the run are looked up one by one, and the count shows it.
		expect(countLookups(() => redact(sealToolDetailList(next))).lookups).toBeGreaterThan(4998);
		// A claimed run that holds another object is not trusted: the secret in that object is redacted.
		const forged = next.slice();
		forged[100] = { seq: 102, kind: "Output", text: CONFIGURED };
		const redacted = JSON.stringify(redact(sealToolDetailList(forged, kept)));
		expect(redacted).not.toContain(CONFIGURED);
		expect(redacted).toContain("line 5000");
		// So is a run longer than the earlier list holds.
		const long = [...first, { seq: 5001, kind: "Output", text: CONFIGURED }];
		expect(JSON.stringify(redact(sealToolDetailList(long, { list: first, start: 0, count: 5001 })))).not.toContain(
			CONFIGURED,
		);
	});

	it.each([1, 2, 3, 4, 5, 6])("redact exactly as a full walk does (seed %i)", seed => {
		const next = random(seed);
		const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
		// Seeds 1 to 3 mostly write clean records, so most frames keep a clean run; seeds 4 to 6 often write secrets.
		// A frame holds about 300 words, so at these rates about two in three frames of seeds 1 to 3 are clean.
		const dirt = seed <= 3 ? 0.0005 : 0.3;
		const named = seed <= 3 ? 0.001 : 0.01;
		const word = (): string => {
			const roll = next();
			return roll < dirt ? pick(WORDS) : roll < dirt + named ? pick(NAMED) : pick(CLEAN);
		};
		const sessions = [sessionPair("session-one-key"), sessionPair("session-two-key")];
		sessions[1]!.sealed.registerNamedSecret("other", "second-session-only-secret");
		sessions[1]!.full.registerNamedSecret("other", "second-session-only-secret");
		let current = 0;
		const registered = [new Set<string>(), new Set<string>(["second-session-only-secret"])];
		let seq = 0;
		const record = (): Record<string, unknown> => ({
			seq: ++seq,
			t_ns: seq * 1000,
			kind: pick(["Output", "CmdExpanded", "CmdEnd"]),
			text: word(),
			argv: [word(), word()],
			// A secret can be a key, as a variable name or a file name can be.
			env: { [word() || "empty"]: word() },
		});
		// Like the native journal: a bounded window that evicts from the front. It is short, so a record holding a
		// secret leaves it within a few dozen steps and later frames can keep a clean run again.
		const WINDOW = 30;
		const history: Record<string, unknown>[] = [];
		const append = (item: Record<string, unknown>) => {
			history.push(item);
			if (history.length > WINDOW) history.splice(0, history.length - WINDOW);
		};
		for (let i = 0; i < 24; i++) append(record());
		// Sealed as the trace reader seals each frame: the list, and every record in it.
		let list = sealToolDetailList(history);
		let skipped = 0;

		for (let step = 0; step < 300; step++) {
			const roll = next();
			const both = sessions[current]!;
			if (roll < 0.35) {
				for (let n = 1 + Math.floor(next() * 3); n > 0; n--) append(record());
			} else if (roll < 0.47) {
				// Output that grows arrives as a new record in the last one's place.
				const last = history.pop()!;
				append({ ...last, seq: ++seq, text: `${last.text}${word()}` });
			} else if (roll < 0.52) {
				if (history.length > 4) history.splice(0, 1 + Math.floor(next() * 3));
			} else if (roll < 0.6) {
				const value = pick(NAMED);
				const id = `n${NAMED.indexOf(value)}`;
				if (registered[current]!.has(value)) {
					both.sealed.removeNamedSecret(id);
					both.full.removeNamedSecret(id);
					registered[current]!.delete(value);
				} else {
					both.sealed.registerNamedSecret(id, value);
					both.full.registerNamedSecret(id, value);
					registered[current]!.add(value);
				}
			} else if (roll < 0.66) {
				const on = next() < 0.5;
				both.sealed.setObfuscating(on);
				both.full.setObfuscating(on);
			} else if (roll < 0.74) {
				current = 1 - current;
			}

			const { sealed, full } = sessions[current]!;
			const publish = (obfuscator: SecretObfuscator, trace: unknown): { json: string; lookups: number } => {
				// The trace poll's pass, then the delivery of the update that carries its result.
				const { value: polled, lookups } = countLookups(
					() =>
						obfuscator.withOutputRedaction(() => redactToolResult(obfuscator, { content: [], details: trace }))
							.result.details,
				);
				const delivered = obfuscator.withOutputRedaction(() =>
					redactToolResult(obfuscator, {
						content: [{ type: "text", text: String(history.at(-1)?.text ?? "") }],
						details: { job: "bash-1", trace: polled },
					}),
				).result;
				return { json: JSON.stringify({ polled, delivered }), lookups };
			};
			// A new frame's list only when the records changed: between frames the same list is published again.
			let fresh = false;
			if (list.length !== history.length || list.some((item, index) => item !== history[index])) {
				// As the trace reader builds a frame: the previous list's run this history keeps, at its start.
				const start = history.length ? list.indexOf(history[0]!) : -1;
				let count = 0;
				while (start >= 0 && count < history.length && list[start + count] === history[count]) count++;
				// Now and then claim more than the run: the claim is checked, not trusted.
				const claimed = next() < 0.2 ? history.length : count;
				list = sealToolDetailList(history, start >= 0 && claimed > 0 ? { list, start, count: claimed } : undefined);
				fresh = true;
			}
			const frame = (items: unknown[]) => ({
				v: 1,
				seq,
				t_ns: seq * 1000,
				script: "run it",
				units: [],
				history: items,
			});
			const fromSealed = publish(sealed, frame(list));
			const fromFull = publish(full, frame(structuredClone(history)));
			expect(fromSealed.json).toBe(fromFull.json);
			for (const secret of [CONFIGURED, ...registered[current]!]) expect(fromSealed.json).not.toContain(secret);
			expect(fromSealed.json).not.toMatch(TOKEN);
			// A pass that looks up each record makes a lookup per record or more.
			if (fresh && history.length >= 20 && fromSealed.lookups < history.length) skipped++;
		}
		// The comparison above covered frames whose pass skipped a kept run, not only passes that read every record.
		if (seed <= 3) expect(skipped).toBeGreaterThan(10);
	});
});
