/**
 * The status line's subagent-tree spend from the summaries the workers publish (`SubagentSpendTracker` with
 * `sumSubagentTreeCost`, as `InteractiveMode#subagentTreeSpend` runs them at each badge sync), against an oracle that
 * folds every stored worker journal on its own. Workers are real `SessionManager`s on file storage; their registry
 * refs are live while a session runs them, parked once it stops (an ordinary kill), swapped for a new ref on the same
 * journal (a Vibe kill), and live again on the same journal (a revive). At every sync the sum holds no journal
 * twice and never takes stale history over a writer's own total; once a writer settles, the sum is the oracle.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import {
	listTreeJournals,
	readSpendPages,
	SPEND_PAGE_PATHS,
	SubagentSpendTracker,
} from "@oh-my-pi/pi-coding-agent/modes/subagent-spend-tracker";
import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	journalIdentity,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentCostSnapshot } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import type { SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { until } from "../session/sql-session-lease-fixture";
import { assistant, usage, user } from "../session/resume-tail-fixture";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const done of cleanup.splice(0).reverse()) await done();
});

const NO_OBSERVERS: SessionObserverRegistry = Object.assign(Object.create(null), {
	getSession: () => undefined,
});

function reply(text: string, cost: number) {
	return { ...assistant(text, "anthropic", "claude-sonnet-4-5"), usage: usage(10, cost) };
}

/** The history the Agent Hub writes for a parked worker whose replies cost `cost`: with metrics, so the sum counts it. */
function hubHistory(cost: number) {
	return {
		directCost: cost,
		metrics: { tokens: 60, requests: 2, tools: 0, cost, durationMs: 0, durationKind: "unknown" as const },
	};
}

/** Every assistant reply's cost in `file`, each origin once: what a worker's journal holds, read on its own. */
function oracleOf(file: string): number {
	let total = 0;
	const origins = new Set<string>();
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const record: {
			type?: string;
			id?: string;
			copyOf?: string;
			message?: { role?: string; usage?: { cost?: { total?: number } } };
		} = JSON.parse(line);
		const cost =
			record.type === "message" && record.message?.role === "assistant"
				? record.message.usage?.cost?.total
				: undefined;
		const origin = record.copyOf ?? record.id ?? "";
		if (typeof cost !== "number" || origins.has(origin)) continue;
		origins.add(origin);
		total += cost;
	}
	return total;
}

/** A tree rooted at `<dir>/root.jsonl`, its badge's sum, and its workers. */
class Tree {
	readonly root: string;
	readonly stem: string;
	readonly storage: SessionStorage;
	readonly refs = new Map<string, AgentRef>();
	readonly sessionCosts = new WeakMap<object, AgentCostSnapshot>();
	readonly tracker: SubagentSpendTracker;
	changes = 0;

	constructor(dir: string, storage: SessionStorage = new FileSessionStorage(), root?: string) {
		this.storage = storage;
		this.root = root ?? path.join(dir, "root.jsonl");
		this.stem = this.root.slice(0, -".jsonl".length);
		fs.mkdirSync(this.stem, { recursive: true });
		if (!fs.existsSync(this.root)) fs.writeFileSync(this.root, "");
		this.tracker = new SubagentSpendTracker({
			root: this.root,
			storage: this.storage,
			onChange: () => this.changes++,
			handoffDelaysMs: [20, 60, 200],
			passFirstMs: 50,
			passMaxMs: 100,
		});
		cleanup.push(() => this.tracker.dispose());
	}

	journal(name: string): string {
		return path.join(this.stem, `${name}.jsonl`);
	}

	async worker(name: string): Promise<SessionManager> {
		const manager = await SessionManager.open(this.journal(name), "/project", this.storage, {
			suppressBreadcrumb: true,
		});
		cleanup.push(() => manager.close().catch(() => undefined));
		return manager;
	}

	/** A live ref of `name` run by `manager`. */
	live(name: string, manager: SessionManager): void {
		this.refs.set(name, {
			id: name,
			displayName: name,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "running",
			sessionFile: this.journal(name),
			session: {
				getSessionStats: () => ({
					tokens: { input: 0, output: 0, cacheWrite: 0 },
					assistantMessages: 0,
					toolCalls: 0,
				}),
				sessionManager: manager,
				dispose: async () => {},
			},
		} as unknown as AgentRef);
	}

	/** The ref of `name` parked: same object, no session (an ordinary kill), with `history` as the Hub reads it. */
	park(name: string, directCost?: number): void {
		const ref = this.refs.get(name)!;
		Reflect.set(ref, "session", null);
		Reflect.set(ref, "status", "parked");
		if (directCost !== undefined) Reflect.set(ref, "history", hubHistory(directCost));
	}

	/** A new parked ref on `name`'s journal in place of the old one (a Vibe kill swaps the ref). */
	swap(name: string, directCost?: number): void {
		this.refs.set(name, {
			id: name,
			displayName: name,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "parked",
			sessionFile: this.journal(name),
			session: null,
			...(directCost === undefined ? {} : { history: hubHistory(directCost) }),
		} as unknown as AgentRef);
	}

	/**
	 * One badge sync: what `InteractiveMode#subagentTreeSpend` sums, the journals the registry names for the tree,
	 * and those it holds exactly (a live session's own spend, or a summary whose writer settled the journal).
	 */
	sync(): { cost: number; members: Set<string>; exact: Set<string> } {
		const refs = [...this.refs.values()];
		// As `InteractiveMode` names them: the storage's own identity, from the one place every counter takes it.
		const keyOf = journalIdentity(this.storage);
		const live = new Set<string>();
		for (const ref of refs) {
			if (ref.sessionFile && ref.session && typeof ref.session.getSessionStats === "function")
				live.add(keyOf(ref.sessionFile));
		}
		this.tracker.noteLive(live);
		const members = new Set<string>();
		const summed = new Set<string>();
		let cost = sumSubagentTreeCost({
			refs,
			observers: NO_OBSERVERS,
			rootSessionFile: this.root,
			sessionCosts: this.sessionCosts,
			storage: this.storage,
			members,
			exact: summed,
			spendFor: (file, own) => this.tracker.spendFor(file, own),
		});
		for (const [file, spend] of this.tracker.summaries()) {
			const key = keyOf(file);
			if (members.has(key)) continue;
			summed.add(key);
			cost += spend;
		}
		const exact = new Set([...summed].filter(file => live.has(file) || this.tracker.exact(file)));
		return { cost, members, exact };
	}

	/** Whether every journal of the tracker's inventory, and every one the registry names, is held exactly. */
	held(sum: { members: ReadonlySet<string>; exact: ReadonlySet<string> }): boolean {
		const inventory = this.tracker.inventory;
		if (inventory === undefined) return false;
		return [...inventory, ...sum.members].every(file => sum.exact.has(file));
	}

	oracle(): number {
		return listJournals(this.stem).reduce((sum, file) => sum + oracleOf(file), 0);
	}
}

function listJournals(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listJournals(file));
		else if (entry.name.endsWith(".jsonl")) out.push(file);
	}
	return out;
}

async function settled(tree: Tree, what: string): Promise<void> {
	await until(() => tree.sync().cost === tree.oracle(), 5_000, { what });
}

describe("SubagentSpendTracker with the badge's sum", () => {
	it("counts a live worker's journal once, and hands off to its summary after an ordinary kill", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-kill-");
		const tree = new Tree(dir.path());
		const worker = await tree.worker("Worker0");
		worker.appendMessage(reply("one", 0.25));
		await worker.flush();
		tree.live("Worker0", worker);
		tree.tracker.start();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first listing" });
		const first = tree.sync();
		expect(first.cost).toBe(0.25);
		expect(tree.held(first)).toBe(true);
		// A last reply between two syncs, then the kill: the ref parks with its last live snapshot.
		worker.appendMessage(reply("two", 0.5));
		tree.park("Worker0");
		const atKill = tree.sync();
		expect(atKill.cost).toBeLessThanOrEqual(tree.oracle());
		// Until its manager settles the journal, its spend is not held exactly: the label stays.
		expect(tree.held(atKill)).toBe(false);
		await worker.close();
		await settled(tree, "the killed worker's summary after its close");
		const after = tree.sync();
		expect(after.cost).toBe(0.75);
		expect(tree.held(after)).toBe(true);
	});

	it("takes the summary over a Vibe kill's swapped ref and its stale history, and continues it on a revive", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-vibe-");
		const tree = new Tree(dir.path());
		const worker = await tree.worker("Vibe0");
		worker.appendMessage(reply("one", 0.25));
		await worker.flush();
		tree.live("Vibe0", worker);
		tree.tracker.start();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first listing" });
		expect(tree.sync().cost).toBe(0.25);
		worker.appendMessage(reply("two", 0.5));
		// The swap gives a new ref whose history (as an older park wrote it) is stale.
		tree.swap("Vibe0", 0.125);
		for (let n = 0; n < 3; n++) expect(tree.sync().cost).toBeLessThanOrEqual(tree.oracle());
		await worker.close();
		await settled(tree, "the swapped worker's summary");
		expect(tree.sync().cost).toBe(0.75);
		// Revived on the same journal: live again, its own total continues the journal's.
		const revived = await tree.worker("Vibe0");
		tree.live("Vibe0", revived);
		revived.appendMessage(reply("three", 1));
		await revived.flush();
		expect(tree.sync().cost).toBe(1.75);
		tree.park("Vibe0", 0.25);
		await revived.close();
		await settled(tree, "the revived worker's summary after its second kill");
		expect(tree.sync().cost).toBe(1.75);
	});

	it("never lets a parked ref's stale history win over the journal's summary, nor bills both", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-history-");
		const tree = new Tree(dir.path());
		const worker = await tree.worker("Parked0");
		worker.appendMessage(reply("one", 0.25));
		worker.appendMessage(reply("two", 0.5));
		await worker.close();
		// The Hub read an older history of it: 0.25.
		tree.swap("Parked0", 0.25);
		tree.tracker.start();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first listing" });
		const sum = tree.sync();
		expect(sum.cost).toBe(0.75);
		expect(tree.held(sum)).toBe(true);
	});

	it("keeps a parked ref's larger reading until its manager settles the journal, then takes the summary", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-handoff-floor-");
		const tree = new Tree(dir.path());
		const worker = await tree.worker("Handoff0");
		worker.appendMessage(reply("one", 0.25));
		await worker.flush();
		tree.live("Handoff0", worker);
		tree.tracker.start();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first listing" });
		expect(tree.sync().cost).toBe(0.25);
		// The kill parks the ref with a reading above the journal's summary: what its writer spent after the write
		// the summary holds. Until its manager settles the journal, no summary of it can hold that spend.
		tree.park("Handoff0", 0.75);
		const atKill = tree.sync();
		expect({ cost: atKill.cost, held: tree.held(atKill) }).toEqual({ cost: 0.75, held: false });
		// A real wait, as the fork-copy case below takes one: the claim is that nothing happens to the amount while
		// the handoff reads of this harness run (20, 60 and 200 ms after the park), and a read that changes nothing
		// announces nothing to await. A shorter wait weakens the check, never fails it.
		await Bun.sleep(400);
		expect(tree.sync().cost).toBe(0.75);
		// Its manager settles it: the writer's own total is the amount, and the journal is held exactly.
		await worker.close();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the settled journal" });
		expect(tree.sync().cost).toBe(0.25);
	});

	it("(d) counts a revived worker's journal once when its old parked ref and its new live ref differ in id", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-revive-ids-");
		const tree = new Tree(dir.path());
		const first = await tree.worker("Revived0");
		first.appendMessage(reply("one", 0.25));
		await first.close();
		// The parked ref of the first run, under one id, with the history the Hub read: 0.25.
		tree.refs.set("Old0", {
			id: "Old0",
			displayName: "Old0",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "parked",
			sessionFile: tree.journal("Revived0"),
			session: null,
			history: hubHistory(0.25),
		} as unknown as AgentRef);
		// Revived on the same journal under another id: its live total holds the whole journal.
		const revived = await tree.worker("Revived0");
		revived.appendMessage(reply("two", 0.5));
		await revived.flush();
		tree.live("New0", revived);
		Reflect.set(tree.refs.get("New0")!, "sessionFile", tree.journal("Revived0"));
		// Without the tracker (as cut 1 sums), and with it: the journal once.
		const plain = sumSubagentTreeCost({
			refs: [...tree.refs.values()],
			observers: NO_OBSERVERS,
			rootSessionFile: tree.root,
			sessionCosts: tree.sessionCosts,
		});
		expect(plain).toBe(0.75);
		tree.tracker.start();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first listing" });
		expect(tree.sync().cost).toBe(0.75);
		expect(tree.oracle()).toBe(0.75);
	});

	it("keeps a legacy journal unknown until a writer of this build publishes there, read again while idle", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-legacy-");
		const tree = new Tree(dir.path());
		const published = await tree.worker("Published0");
		published.appendMessage(reply("one", 0.25));
		await published.close();
		// A legacy journal: the same kind of entries, written by a writer that publishes nothing.
		const legacy = tree.journal("Legacy0");
		fs.writeFileSync(legacy, fs.readFileSync(tree.journal("Published0"), "utf8"));
		tree.tracker.start();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first listing" });
		const before = tree.sync();
		expect(before.cost).toBe(0.25);
		expect(tree.held(before)).toBe(false);
		// A writer of this build appends to it: the idle re-read finds its summary.
		const writer = await tree.worker("Legacy0");
		writer.appendMessage(reply("two", 0.5));
		await writer.close();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the next pass's read of the legacy journal" });
		expect(tree.sync().cost).toBe(tree.oracle());
		expect(tree.oracle()).toBe(0.25 + 0.25 + 0.5);
	});

	it("catches a write by a writer that publishes nothing on the next complete pass", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-external-");
		const tree = new Tree(dir.path());
		const worker = await tree.worker("Worker0");
		worker.appendMessage(reply("one", 0.25));
		await worker.close();
		tree.tracker.start();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the first pass" });
		expect(tree.sync().cost).toBe(0.25);
		// Another process (an older build) appends a reply: the summary no longer matches the bytes.
		const line = { type: "message", id: "ext00001", parentId: null, timestamp: "2026-12-25T00:00:00.000Z" };
		fs.appendFileSync(
			tree.journal("Worker0"),
			`${JSON.stringify({ ...line, message: { role: "assistant", content: [], usage: usage(1, 1) } })}\n`,
		);
		await until(() => !tree.held(tree.sync()), 5_000, { what: "the next pass to find the write" });
		expect(tree.sync().cost).toBeLessThan(tree.oracle());
	});

	it("reads every path of a failed page as unknown, never as its earlier answer", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-failed-page-");
		const storage = new HookedStorage();
		const tree = new Tree(dir.path(), storage);
		for (const name of ["Worker0", "Worker1"]) {
			const worker = await tree.worker(name);
			worker.appendMessage(reply(name, 0.25));
			await worker.close();
		}
		tree.tracker.start();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the first pass" });
		expect(tree.sync().cost).toBe(0.5);
		storage.failing = true;
		await until(() => !tree.held(tree.sync()), 5_000, { what: "a pass whose page fails" });
		expect(tree.sync().cost).toBe(0);
		storage.failing = false;
		await until(() => tree.held(tree.sync()), 5_000, { what: "the pass after the failure" });
		expect(tree.sync().cost).toBe(0.5);
	});

	it("covers the tree again after an invalidation only once a pass that started after it completed", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-invalidate-");
		const storage = new HookedStorage();
		const tree = new Tree(dir.path(), storage);
		const worker = await tree.worker("Worker0");
		worker.appendMessage(reply("one", 0.25));
		await worker.close();
		tree.tracker.start();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the first pass" });
		/** The next `readSpend` answers only once the returned `release` runs; `read` resolves when it has read. */
		const holdNext = () => {
			const hold = Promise.withResolvers<void>();
			const read = Promise.withResolvers<void>();
			storage.beforeAnswer = async () => {
				storage.beforeAnswer = undefined;
				read.resolve();
				await hold.promise;
			};
			return { read: read.promise, release: () => hold.resolve() };
		};
		// The session's provenance is lost: a pass starts and holds in its read.
		const first = holdNext();
		tree.tracker.invalidate();
		await first.read;
		expect(tree.held(tree.sync())).toBe(false);
		// Lost again while that pass runs: its listing began before, so it completes no inventory.
		const second = holdNext();
		tree.tracker.invalidate();
		first.release();
		await second.read;
		expect(tree.tracker.inventory).toBeUndefined();
		expect(tree.held(tree.sync())).toBe(false);
		second.release();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the pass after the second loss" });
		expect(tree.sync().cost).toBe(0.25);
	});

	it("keeps the label while a journal the registry parks has no summary, whatever history it holds", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-parked-legacy-");
		const tree = new Tree(dir.path());
		const published = await tree.worker("Published0");
		published.appendMessage(reply("one", 0.25));
		await published.close();
		// A journal an older build wrote, with the history the Agent Hub read for its agent: no summary covers it.
		const legacy = tree.journal("Legacy0");
		fs.writeFileSync(legacy, fs.readFileSync(tree.journal("Published0"), "utf8"));
		tree.swap("Legacy0", 0.25);
		tree.tracker.start();
		await until(() => tree.tracker.inventory !== undefined, 5_000, { what: "the first pass" });
		const sum = tree.sync();
		expect(sum.cost).toBe(0.5);
		expect(sum.members.has(legacy)).toBe(true);
		expect(tree.held(sum)).toBe(false);
		// A writer of this build publishes there: the next pass covers it.
		const writer = await tree.worker("Legacy0");
		writer.appendMessage(reply("two", 0.5));
		await writer.close();
		await until(() => tree.held(tree.sync()), 5_000, { what: "the pass after the publish" });
		expect(tree.sync().cost).toBe(tree.oracle());
	});

	it("covers a fork's tree only once the copy of its artifacts has run", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-fork-copy-");
		const storage = new FileSessionStorage();
		const source = SessionManager.create("/project", dir.path(), storage, { suppressBreadcrumb: true });
		cleanup.push(() => source.close().catch(() => undefined));
		source.appendMessage(user("start"));
		source.appendMessage(reply("one", 0.25));
		await source.ensureOnDisk();
		const sourceFile = source.getSessionFile()!;
		// The source's own worker, with its published summary.
		const worker = await SessionManager.open(
			path.join(sourceFile.slice(0, -".jsonl".length), "Worker0.jsonl"),
			"/project",
			storage,
			{ suppressBreadcrumb: true },
		);
		worker.appendMessage(reply("worked", 0.5));
		await worker.close();
		// The fork owes the copy of that tree: what the new root's tree holds now is not all it will hold.
		await source.fork();
		const forked = source.getSessionFile()!;
		expect(forked).not.toBe(sourceFile);
		const tree = new Tree(dir.path(), storage, forked);
		tree.tracker.start();
		// Several passes run in this harness (50 ms apart) and none completes an inventory while the copy is owed.
		await Bun.sleep(400);
		expect(tree.tracker.inventory).toBeUndefined();
		expect(tree.held(tree.sync())).toBe(false);
		// The copy a fork runs: the forked session copies the source's artifacts under its own lease.
		await source.copyArtifactsFrom(sourceFile);
		// The copy ends: its journals carry their summaries, and the pass it starts covers the tree.
		await until(() => tree.held(tree.sync()), 5_000, { what: "the pass after the copy" });
		expect(tree.sync().cost).toBe(0.5);
	});

	it.each([
		["the other spelling registered first", true],
		["the canonical spelling registered first", false],
	])("counts one journal once when two refs spell its path two ways (%s)", async (_what, otherFirst) => {
		using dir = TempDir.createSync("@omp-spend-spelling-");
		const tree = new Tree(dir.path());
		const worker = await tree.worker("Alpha");
		worker.appendMessage(user("go"));
		worker.appendMessage(reply("done", 4));
		await worker.flush();
		await worker.close();
		const canonical = tree.journal("Alpha");
		// One journal, two spellings of its path. Production reaches this through a ref whose `sessionFile` was given
		// as a path that resolves to the owned session rather than as its resolved form.
		const other = `${tree.stem}/sub/../Alpha.jsonl`;
		expect(path.resolve(other)).toBe(path.resolve(canonical));
		expect(other).not.toBe(canonical);
		const register = (name: string, file: string) => {
			tree.refs.set(name, {
				id: name,
				displayName: name,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				status: "parked",
				sessionFile: file,
				session: null,
				history: hubHistory(4),
			} as unknown as AgentRef);
		};
		if (otherFirst) {
			register("AlphaOther", other);
			register("Alpha", canonical);
		} else {
			register("Alpha", canonical);
			register("AlphaOther", other);
		}
		tree.tracker.start();
		await until(() => tree.tracker.inventory !== undefined, 5_000, { what: "the first complete pass" });
		const sum = tree.sync();
		// One journal, one oracle: the sum is its own bytes' total, not twice it.
		expect(oracleOf(canonical)).toBe(4);
		expect(sum.cost).toBe(4);
		// And the spelling must not cost coverage either: both spellings name one journal, held exactly.
		expect(tree.held(sum)).toBe(true);
	});

	it("keeps two keys of a key-indexed store apart even where they resolve to one path", async () => {
		using dir = TempDir.createSync("@omp-spend-keys-");
		const stem = path.join(dir.path(), "root");
		// A store that keeps a key exactly as given (`MemorySessionStorage`, as SQL and Redis do) holds two journals
		// here: one under a relative key and one under the absolute key that very relative key resolves to. They are
		// two rows and two journals, not one journal spelled twice.
		const absolute = path.join(stem, "Worker.jsonl");
		const relative = path.relative(process.cwd(), absolute);
		expect(path.isAbsolute(relative)).toBe(false);
		expect(path.resolve(relative)).toBe(absolute);
		const storage = new MemorySessionStorage();
		const line = (id: string, cost: number) =>
			`${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-12-25T00:00:00.000Z", message: { role: "assistant", content: [], usage: usage(10, cost) } })}\n`;
		await storage.writeTextAtomic(relative, line("relative", 4), { spendCost: 4 });
		await storage.writeTextAtomic(absolute, line("absolute", 7), { spendCost: 7 });
		await storage.writeTextAtomic(`${stem}.jsonl`, line("rootroot", 0.5), { spendCost: 0.5 });
		const tree = new Tree(dir.path(), storage, `${stem}.jsonl`);
		tree.tracker.start();
		await until(() => tree.tracker.inventory !== undefined, 5_000, { what: "the first complete pass" });
		// Per journal, then the total: a merge would drop one of them and read the other's spend for both.
		expect(tree.tracker.spendFor(relative, undefined)).toBe(4);
		expect(tree.tracker.spendFor(absolute, undefined)).toBe(7);
		const sum = tree.sync();
		expect(sum.cost).toBe(11);
		expect(tree.held(sum)).toBe(true);
	});

	it("never lets a late read undo a newer one", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-late-");
		const storage = new HookedStorage();
		const tree = new Tree(dir.path(), storage);
		const worker = await tree.worker("Worker0");
		worker.appendMessage(reply("one", 0.25));
		await worker.flush();
		tree.live("Worker0", worker);
		// The first pass reads 0.25 and then waits before it answers.
		const held = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		storage.beforeAnswer = async () => {
			storage.beforeAnswer = undefined;
			reading.resolve();
			await held.promise;
		};
		tree.tracker.start();
		await reading.promise;
		// Meanwhile the worker spends more and is killed; its close settles the journal and a newer read takes 0.75.
		worker.appendMessage(reply("two", 0.5));
		tree.sync();
		tree.park("Worker0");
		tree.sync();
		await worker.close();
		await until(() => tree.tracker.exact(tree.journal("Worker0")), 5_000, { what: "the settled read" });
		expect(tree.sync().cost).toBe(0.75);
		// The first pass answers now, with its older 0.25: it is dropped.
		held.resolve();
		await until(() => tree.tracker.listed !== undefined, 5_000, { what: "the first pass to end" });
		expect(tree.sync().cost).toBe(0.75);
	});
});

/** File storage whose `readSpend` can fail, or wait after it read and before it answers. */
class HookedStorage extends FileSessionStorage {
	failing = false;
	beforeAnswer: (() => Promise<void>) | undefined;
	override async readSpend(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		if (this.failing) throw new Error("injected readSpend failure");
		const answer = await super.readSpend(paths);
		await this.beforeAnswer?.();
		return answer;
	}
}

describe("bounded summary reads", () => {
	it("lists the tree and reads its summaries in pages of 100 paths, no journal byte read", async () => {
		using dir = TempDir.createSync("@omp-spend-tracker-pages-");
		const stem = path.join(dir.path(), "root");
		const root = `${stem}.jsonl`;
		fs.writeFileSync(root, "");
		const files: string[] = [];
		for (let n = 0; n < 250; n++) {
			const sub = path.join(stem, `d${n % 5}`, ...(n % 2 === 0 ? [] : [`e${n % 3}`]));
			fs.mkdirSync(sub, { recursive: true });
			files.push(path.join(sub, `W${n}.jsonl`));
		}
		// The root's own advisor transcript is billed with the root: not a journal of the tree.
		fs.mkdirSync(stem, { recursive: true });
		fs.writeFileSync(path.join(stem, "__advisor.jsonl"), "{}\n");
		const storage = new FileSessionStorage();
		for (const file of files)
			storage.writeTextSync(file, `${JSON.stringify({ type: "session", id: path.basename(file) })}\n`, {
				spendCost: 0.5,
			});
		const calls: string[][] = [];
		const reads: string[] = [];
		const watched = new Proxy(storage, {
			get(target, property) {
				const value: unknown = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (property === "readSpend") calls.push([...(args[0] as string[])]);
					else if (/^read|scan/.test(String(property))) reads.push(String(property));
					return Reflect.apply(value, target, args);
				};
			},
		});
		const listed = await listTreeJournals(watched, root);
		expect(listed.sort()).toEqual([...files].sort());
		const spend = await readSpendPages(watched, listed);
		expect([...spend.values()].every(cost => cost === 0.5)).toBe(true);
		expect(calls.map(page => page.length)).toEqual([SPEND_PAGE_PATHS, SPEND_PAGE_PATHS, 50]);
		expect(reads).toEqual([]);
	});
});
