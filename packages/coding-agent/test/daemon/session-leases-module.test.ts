import { expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";
import type { ModuleClient, ModuleContext, ModuleTunnel } from "../../src/daemon/module";
import { SessionLeasesModule } from "../../src/daemon/modules/session-leases";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import type { MoveControl, SessionOwnerInfo } from "../../src/session/move-control";

// Different RPC connections can legitimately have the same PID and advertised session.
// Their PIDs never name a live process, so a dropped connection releases its claims; low PIDs are kernel threads on Linux.
const writer: ModuleClient = { connectionId: "writer", pid: 2 ** 31 - 1, session: "a", build: "test" };
const other: ModuleClient = { ...writer, connectionId: "other" };
const cli: ModuleClient = { ...writer, connectionId: "cli", pid: 2 ** 31 - 2 };
// A writer in this test process stands for a live owner.
const live: ModuleClient = { connectionId: "live", pid: process.pid, build: "test" };
const profile = "/sessions";
const paths = [
	{ from: "/old", to: "/new" },
	{ from: "/old/journals", to: "/new/bucket" },
];

interface Packet {
	id: string;
	control: MoveControl;
}

class ListenerTunnel implements ModuleTunnel {
	readonly packets: Packet[] = [];
	readonly client: ModuleClient;
	#enqueue!: (packet: Packet) => void;
	readonly #reader = new ReadableStream<Packet>({
		start: c => {
			this.#enqueue = packet => c.enqueue(packet);
		},
	}).getReader();
	#onClose?: () => void;

	constructor(owner: ModuleClient) {
		this.client = { ...owner, connectionId: crypto.randomUUID() };
	}

	start(_onData: (chunk: Uint8Array) => void, onClose: () => void): void {
		this.#onClose = onClose;
	}

	send(data: string): boolean {
		const packet: Packet = JSON.parse(data);
		this.packets.push(packet);
		this.#enqueue(packet);
		return true;
	}

	async next(phase: MoveControl["phase"]): Promise<Packet> {
		const { value } = await this.#reader.read();
		expect(value?.control.phase).toBe(phase);
		return value!;
	}

	async drained(): Promise<void> {}

	close(): void {
		this.#onClose?.();
	}
}

function fixture(options?: { ackTimeoutMs?: number; graceMs?: number }) {
	const module = new SessionLeasesModule(options);
	const ctx = {} as ModuleContext;
	const room = module.open(ctx, { client: cli, unitId: "room", key: "room", scope: GLOBAL_SCOPE, params: {} });
	const call = (client: ModuleClient, method: string, params: object) => module.call(ctx, method, params, client);
	async function listen(client: ModuleClient) {
		const channel = (await call(client, "listen", {})) as string;
		const tunnel = new ListenerTunnel(client);
		await room.attach(tunnel, channel);
		return tunnel;
	}
	const claim = (client: ModuleClient, id: string, live = false) =>
		call(client, "claim", {
			profile,
			key: `session:${id}`,
			session: live
				? { id, file: `/old/journals/${id}`, cwd: "/old", directories: ["/older", "/old/src"] }
				: undefined,
		});
	async function begin(client = cli) {
		return (await call(client, "beginMove", { profile })) as { token: string; owners: SessionOwnerInfo[] };
	}
	const ack = (client: ModuleClient, p: Packet, error?: string) => call(client, "ack", { id: p.id, error });
	return { call, module, room, listen, claim, begin, ack };
}

it("holds session IDs globally but limits reentry and release to the granted connection and profile", async () => {
	const f = fixture();
	const key = "session:a";
	expect(await f.claim(writer, "a")).toBe(true);
	expect(await f.claim(writer, "a")).toBe(true);
	expect(await f.claim(other, "a")).toBe(false);
	expect(await f.call(other, "claim", { profile: "/other", key })).toBe(false);
	expect(await f.call(writer, "claim", { profile: "/other", key })).toBe(false);
	await f.call(writer, "release", { profile: "/other", key });
	await f.call(other, "release", { profile, key });
	await f.call(writer, "release", { profile, key });
	expect(await f.call(cli, "probe", { profile, ids: ["absent", "a", ""] })).toEqual([false, true, false]);
	expect(await f.claim(other, "a")).toBe(false);
	f.module.disconnected(writer);
	expect(await f.claim(other, "a")).toBe(true);
	f.module.disconnected(writer);
	expect(await f.claim(cli, "a")).toBe(false);
	expect(await f.call(cli, "probe", { profile: "/other", ids: ["a"] })).toEqual([true]);
	await f.call(other, "release", { profile, key });
	expect(await f.call(cli, "claim", { profile: "/other", key })).toBe(true);
});

it("updates the granting owner's move metadata without reacquiring and keeps in-flight snapshots stable", async () => {
	const f = fixture();
	const key = "session:a";
	const session = { id: "a", file: "/external/a", cwd: "/updated", directories: ["/src"] };
	await f.claim(writer, "a", true);
	await expect(f.call(other, "updateOwner", { profile, key, session })).rejects.toThrow("this connection");
	await expect(f.call(writer, "updateOwner", { profile: "/other", key, session })).rejects.toThrow("this connection");
	await f.call(writer, "updateOwner", { profile, key, session });
	const move = await f.begin();
	expect(move.owners).toEqual([session]);
	const changed = { ...session, cwd: "/elsewhere" };
	await expect(f.call(writer, "updateOwner", { profile, key, session: changed })).rejects.toThrow(
		"during a project move",
	);
	await expect(f.call(writer, "claim", { profile, key, session: changed })).rejects.toThrow("during a project move");
	expect(await f.call(writer, "claim", { profile, key, session })).toBe(true);
	await f.call(writer, "release", { profile, key });
	await f.call(cli, "endMove", { token: move.token });
	await f.call(writer, "release", { profile, key });
	expect(await f.claim(other, "a")).toBe(true);
});

it("allows disjoint profile moves but reserves selected free IDs across both, and foreign ownership refuses freeze", async () => {
	const f = fixture();
	const foreign = "/other";
	const owned = { key: "session:foreign", profile: foreign };
	expect(await f.call(writer, "claim", owned)).toBe(true);
	const first = await f.begin();
	const second = (await f.call(other, "beginMove", { profile: foreign })) as { token: string };
	await f.call(cli, "freeze", { token: first.token, ids: ["external"] });
	await f.call(other, "freeze", { token: second.token, ids: ["unrelated"] });
	await expect(f.call(other, "claim", { profile: foreign, key: "session:external" })).rejects.toThrow("in progress");
	await expect(f.call(other, "freeze", { token: second.token, ids: ["external"] })).rejects.toThrow("in progress");
	await f.call(other, "endMove", second);
	await expect(f.call(cli, "freeze", { token: first.token, ids: ["foreign"] })).rejects.toThrow("owned by profile");
	await f.call(cli, "endMove", { token: first.token });
	expect(await f.call(other, "claim", { profile: foreign, key: "session:external" })).toBe(true);
	const publish = "publish:/external/journal.jsonl";
	expect(await f.call(other, "claim", { profile: foreign, key: publish })).toBe(true);
	expect(await f.call(writer, "claim", { profile, key: publish })).toBe(false);
});

it("rejects expired, stolen-pid and replayed channel invitations without releasing the RPC connection's keys", async () => {
	const f = fixture();
	await f.claim(writer, "a", true);
	const stale = (await f.call(writer, "listen", {})) as string;
	const channel = (await f.call(writer, "listen", {})) as string;
	expect(() => f.room.attach(new ListenerTunnel(writer), stale)).toThrow("Invalid session listener channel");
	expect(() => f.room.attach(new ListenerTunnel(cli), channel)).toThrow("Invalid session listener channel");
	const first = new ListenerTunnel(writer);
	await f.room.attach(first, channel);
	expect(() => f.room.attach(new ListenerTunnel(writer), channel)).toThrow("Invalid session listener channel");
	const current = await f.listen(writer);
	first.close();
	f.module.disconnected(first.client);
	const { token } = await f.begin();
	const freeze = f.call(cli, "freeze", { token, ids: ["a"] });
	await f.ack(writer, await current.next("freeze"));
	await freeze;
	expect(await f.call(cli, "probe", { profile, ids: ["a"] })).toEqual([true]);
});

it("fences new session writers, allows draining, and requires every phase ACK on the original connection", async () => {
	const f = fixture();
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	await f.claim(writer, "b", true);
	const { token, owners } = await f.begin();
	expect(owners.map(s => s.id)).toEqual(["a", "b"]);
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await expect(f.claim(other, "free")).rejects.toThrow("in progress");
	await expect(f.call(other, "endMove", { token })).rejects.toThrow("this connection");
	expect(await f.call(other, "claim", { profile, key: "publish:/old/journals/a" })).toBe(true);
	expect(await f.claim(cli, "free")).toBe(true);
	expect(await f.claim(cli, "a")).toBe(false);
	const first = f.call(cli, "freeze", { token, ids: ["free", "a", "a"] });
	const freeze = await tunnel.next("freeze");
	expect(freeze.control).toEqual({ phase: "freeze", token, ids: ["a"] });
	await expect(f.ack(other, freeze)).rejects.toThrow("this connection");
	await expect(f.call(cli, "publishing", { token })).rejects.toThrow("awaiting");
	await f.ack(writer, freeze);
	await first;
	const second = f.call(cli, "freeze", { token, ids: ["a", "b", "absent"] });
	const extra = await tunnel.next("freeze");
	expect(extra.control).toEqual({ phase: "freeze", token, ids: ["b"] });
	await f.ack(writer, extra);
	await second;
	await f.call(cli, "publishing", { token });
	const moved = f.call(cli, "moved", { token, paths });
	const adoption = await tunnel.next("moved");
	expect(adoption.control).toEqual({ phase: "moved", token, paths });
	await expect(f.call(cli, "endMove", { token })).rejects.toThrow("awaiting");
	await f.ack(writer, adoption);
	await moved;
	const finish = f.call(cli, "endMove", { token });
	const thaw = await tunnel.next("thaw");
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await f.ack(writer, thaw);
	await finish;
	expect((await f.begin(other)).owners).toEqual(
		["a", "b"].map(id => ({
			id,
			file: `/new/bucket/${id}`,
			cwd: "/new",
			directories: ["/older", "/new/src"],
		})),
	);
});

it("refuses an uncooperative holder and undoes earlier incremental freezes before reporting failure", async () => {
	const f = fixture();
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	await f.claim(other, "gc");
	const { token } = await f.begin();
	const freeze = f.call(cli, "freeze", { token, ids: ["a"] });
	await f.ack(writer, await tunnel.next("freeze"));
	await freeze;
	const refused = rejectionOf(f.call(cli, "freeze", { token, ids: ["gc"] }));
	await f.ack(writer, await tunnel.next("thaw"));
	expect(await refused).toMatchObject({ message: expect.stringContaining("Cannot freeze session gc") });
	await expect(f.call(cli, "publishing", { token })).rejects.toThrow("Cannot freeze session gc");
	await f.call(cli, "endMove", { token });
	expect(await f.claim(cli, "a")).toBe(false);
});

it("bounds a missing freeze ACK and does not release the fence while undo is unconfirmed", async () => {
	const f = fixture({ ackTimeoutMs: 30 });
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	const { token } = await f.begin();
	const failure = rejectionOf(f.call(cli, "freeze", { token, ids: ["a"] }));
	const expired = await tunnel.next("freeze");
	const thaw = await tunnel.next("thaw");
	await expect(f.ack(writer, expired)).rejects.toThrow("expired ACK");
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await f.ack(writer, thaw);
	expect(await failure).toMatchObject({ message: expect.stringContaining("ACK freeze: ACK timed out") });
});

it("a disconnected freezing writer aborts before publication and undoes surviving writers' freezes", async () => {
	const f = fixture();
	const a = await f.listen(writer);
	const b = await f.listen(other);
	await f.claim(writer, "a", true);
	await f.claim(other, "b", true);
	const { token } = await f.begin();
	const failure = rejectionOf(f.call(cli, "freeze", { token, ids: ["a", "b"] }));
	await f.ack(writer, await a.next("freeze"));
	await b.next("freeze");
	f.module.disconnected(other);
	await f.ack(writer, await a.next("thaw"));
	expect(await failure).toMatchObject({ message: expect.stringContaining("disconnected") });
	await expect(f.call(cli, "publishing", { token })).rejects.toThrow("disconnected");
	expect(await f.call(cli, "probe", { profile, ids: ["a", "b"] })).toEqual([true, true]);
	await f.call(cli, "endMove", { token });
	expect(await f.call(cli, "probe", { profile, ids: ["a", "b"] })).toEqual([true, false]);
});

async function frozen() {
	const f = fixture();
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	const { token } = await f.begin();
	const freeze = f.call(cli, "freeze", { token, ids: ["a"] });
	await f.ack(writer, await tunnel.next("freeze"));
	await freeze;
	return { f, tunnel, token };
}

it("coordinator disconnect before publication thaws and holds the fence until the writer confirms", async () => {
	const { f, tunnel } = await frozen();
	f.module.disconnected(cli);
	const thaw = await tunnel.next("thaw");
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await f.ack(writer, thaw);
	await setImmediate();
	expect((await f.begin(other)).owners[0].file).toBe("/old/journals/a");
});

it("coordinator disconnect during publication without known paths leaves writers paused and reports indeterminate", async () => {
	const { f, tunnel, token } = await frozen();
	await f.call(cli, "publishing", { token });
	f.module.disconnected(cli);
	await expect(f.begin(other)).rejects.toThrow("indeterminate");
	await expect(f.claim(other, "new")).rejects.toThrow("indeterminate");
	expect(tunnel.packets.map(p => p.control.phase)).toEqual(["freeze"]);
});

it("does not report adoption success when a frozen writer disappeared during publication", async () => {
	const { f, token } = await frozen();
	await f.call(cli, "publishing", { token });
	f.module.disconnected(writer);
	await expect(f.call(cli, "moved", { token, paths })).rejects.toThrow("before confirming its committed paths");
	await expect(f.call(cli, "endMove", { token })).rejects.toThrow("before confirming its committed paths");
});

it("confirmed rollback can thaw the old paths after publication was announced, but cleanup must be acknowledged", async () => {
	const { f, token, tunnel } = await frozen();
	await f.call(cli, "publishing", { token });
	const failure = rejectionOf(f.call(cli, "endMove", { token }));
	await f.ack(writer, await tunnel.next("thaw"), "cannot thaw");
	expect(await failure).toMatchObject({ message: expect.stringContaining("cannot thaw") });
	await expect(f.begin(other)).rejects.toThrow("in progress");
	f.module.disconnected(cli);
	await f.ack(writer, await tunnel.next("thaw"));
	await setImmediate();
	expect((await f.begin(other)).owners[0].file).toBe("/old/journals/a");
});

it("orphaned committed publication retries failed adoption before thawing", async () => {
	const { f, tunnel, token } = await frozen();
	await f.call(cli, "publishing", { token });
	const failure = rejectionOf(f.call(cli, "moved", { token, paths }));
	const first = await tunnel.next("moved");
	f.module.disconnected(cli);
	await f.ack(writer, first, "cannot adopt");
	expect(await failure).toMatchObject({ message: expect.stringContaining("cannot adopt") });
	const retry = await tunnel.next("moved");
	expect(retry.control).toEqual(first.control);
	await f.ack(writer, retry);
	const thaw = await tunnel.next("thaw");
	await expect(f.begin(other)).rejects.toThrow("indeterminate");
	await f.ack(writer, thaw);
	await setImmediate();
	expect((await f.begin(other)).owners[0].file).toBe("/new/bucket/a");
});

it("keeps a lost connection's claims for its live process alone until the grace ends, and frees an exited process's", async () => {
	const f = fixture({ graceMs: 1_000 });
	const child = Bun.spawn(["true"]);
	await child.exited;
	const exited: ModuleClient = { connectionId: "exited", pid: child.pid, build: "test" };
	for (const id of ["a", "b"]) expect(await f.claim(live, id, true)).toBe(true);
	expect(await f.claim(exited, "c")).toBe(true);
	f.module.disconnected(live);
	f.module.disconnected(exited);
	expect(await f.call(cli, "probe", { profile, ids: ["a", "b", "c"] })).toEqual([true, true, false]);
	expect(await f.claim(cli, "a")).toBe(false);
	// A move must not count on a writer that is reconnecting.
	const { token, owners } = await f.begin();
	expect(owners.map(owner => owner.id).sort()).toEqual(["a", "b"]);
	await expect(f.call(cli, "freeze", { token, ids: ["a"] })).rejects.toThrow("no move listener");
	await f.call(cli, "endMove", { token });
	expect(await f.claim({ ...live, connectionId: "reconnected" }, "a")).toBe(true);
	setSystemTime(Date.now() + 2_000);
	try {
		// "a" belongs to the new connection now; "b" was never taken back.
		expect(await f.claim(cli, "a")).toBe(false);
		expect(await f.claim(cli, "b")).toBe(true);
	} finally {
		setSystemTime();
	}
});

it("hands live claims to the next daemon image for their process to take back, once", async () => {
	using dir = TempDir.createSync("omp-session-leases-");
	const context = { stateDir: dir.path() } as ModuleContext;
	const before = fixture();
	await before.module.init(context);
	expect(await before.claim(live, "a", true)).toBe(true);
	await before.module.dispose();
	const after = fixture();
	await after.module.init(context);
	expect(await after.call(cli, "probe", { profile, ids: ["a"] })).toEqual([true]);
	expect(await after.claim(cli, "a")).toBe(false);
	expect(await after.claim(live, "a")).toBe(true);
	// The handoff is consumed: a later image starts without it.
	const later = fixture();
	await later.module.init(context);
	expect(await later.call(cli, "probe", { profile, ids: ["a"] })).toEqual([false]);
});

/** The value a call answered, or the text it was refused with. */
async function outcome(promise: Promise<unknown>): Promise<{ value: unknown } | { error: string }> {
	try {
		return { value: await promise };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

it("K11 a rename reservation lists both files until its own settle; another id never clears it", async () => {
	const f = fixture();
	const key = "session:a";
	const src = "/old/journals/a";
	const dst = "/old/journals/renamed";
	const later = "/old/journals/renamed-again";
	const reserve = (client: ModuleClient, file: string, reservation: string) =>
		outcome(f.call(client, "reserveOwnerFile", { profile, key, file, reservation }));
	const settle = (client: ModuleClient, file: string, reservation: string) =>
		outcome(f.call(client, "settleOwnerFile", { profile, key, file, reservation }));
	async function owners() {
		const move = await f.begin();
		await f.call(cli, "endMove", { token: move.token });
		return move.owners;
	}
	const info = (file: string, pending?: { file: string; reservation: string }) => ({
		id: "a",
		file,
		cwd: "/old",
		directories: ["/older", "/old/src"],
		...(pending && { pending }),
	});
	expect(await f.claim(live, "a", true)).toBe(true);
	expect(await f.claim(live, "b", true)).toBe(true);

	expect(await reserve(live, dst, "r1")).toEqual({ value: true });
	expect(await owners()).toContainEqual(info(src, { file: dst, reservation: "r1" }));
	// Only the claim's own connection reserves, and only one reservation of a claim is pending at a time.
	expect(await reserve({ ...live, connectionId: "elsewhere" }, later, "r2")).toEqual({
		error: expect.stringContaining("this connection"),
	});
	expect(await reserve(live, later, "r2")).toEqual({ error: expect.stringContaining("pending") });
	// No reservation is made while a move fences any profile.
	const move = await f.begin();
	expect(
		await outcome(f.call(live, "reserveOwnerFile", { profile, key: "session:b", file: later, reservation: "rb" })),
	).toEqual({ error: expect.stringContaining("during a project move") });
	await f.call(cli, "endMove", { token: move.token });

	// A settle applies only the pending reservation's id.
	expect(await settle(live, src, "r0")).toEqual({ value: "stale" });
	expect(await owners()).toContainEqual(info(src, { file: dst, reservation: "r1" }));
	expect(await settle(live, dst, "r1")).toEqual({ value: "applied" });
	expect(await owners()).toContainEqual(info(dst));
	expect(await settle(live, dst, "r1")).toEqual({ value: "already" });

	// An old retry, or any other id, leaves a newer reservation pending.
	expect(await reserve(live, later, "r2")).toEqual({ value: true });
	expect(await settle(live, dst, "r1")).toEqual({ value: "already" });
	expect(await settle(live, later, "r9")).toEqual({ value: "stale" });
	expect(await owners()).toContainEqual(info(dst, { file: later, reservation: "r2" }));

	// The claiming process takes its claim back on a new connection: the daemon's pending reservation stays.
	f.module.disconnected(live);
	const back = { ...live, connectionId: "back" };
	expect(await f.call(back, "claim", { profile, key, session: info(dst) })).toBe(true);
	expect(await owners()).toContainEqual(info(dst, { file: later, reservation: "r2" }));
	expect(await settle(back, later, "r2")).toEqual({ value: "applied" });
	expect(await owners()).toContainEqual(info(later));
});

/** A SQL store's owner information for session `id` under the sessions directory `dir`. */
function sqlOwner(dir: string, id: string): SessionOwnerInfo {
	return { id, file: path.join(dir, "--old--", `${id}.jsonl`), cwd: "/old", store: "sqlite", scope: "a".repeat(32) };
}

/** The move authority's saved state for the sessions directory `dir`, or undefined when there is none. */
function savedAuthority(
	dir: string,
): { registrations: Record<string, unknown>[]; moves: Record<string, unknown>[] } | undefined {
	try {
		const file = path.join(process.env.OMP_TEST_HOST_STATE_DIR || dir, ".move-authority.json");
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function writeMarker(dir: string, content: string): void {
	fs.writeFileSync(path.join(dir, ".project-move-incomplete.json"), content);
}

/** The first `phase` packet the tunnel got after its first `seen` packets, or undefined once `ms` passed. */
async function packetAfter(
	tunnel: ListenerTunnel,
	phase: MoveControl["phase"],
	seen: number,
	ms = 2_000,
): Promise<Packet | undefined> {
	const deadline = Date.now() + ms;
	for (;;) {
		const packet = tunnel.packets.slice(seen).find(p => p.control.phase === phase);
		if (packet || Date.now() >= deadline) return packet;
		await Bun.sleep(5);
	}
}

/** The phases sent to `tunnel` after its first `seen` packets, once nothing more is due. */
async function sentAfter(tunnel: ListenerTunnel, seen: number): Promise<MoveControl["phase"][]> {
	await Bun.sleep(100);
	return tunnel.packets.slice(seen).map(p => p.control.phase);
}

/** A module whose sessions directory is a real directory, as a SQL store's is: its move authority lives there. */
function authorityFixture(dir: string) {
	const f = fixture();
	const register = (client: ModuleClient, id: string, session = sqlOwner(dir, id)) =>
		outcome(f.call(client, "claim", { profile: dir, key: `session:${id}`, scoped: true, session }));
	const begin = async (client = cli, params: object = {}) =>
		(await f.call(client, "beginMove", { profile: dir, durable: true, ...params })) as {
			token: string;
			owners: SessionOwnerInfo[];
		};
	const resume = (client: ModuleClient, token: string) =>
		outcome(f.call(client, "resumeMove", { profile: dir, token }));
	return { ...f, register, begin, resume, [Symbol.asyncDispose]: () => f.module.dispose() };
}

/** A durable move of `f`'s directory that froze `writerClient`'s session "a". */
async function frozenIn(f: ReturnType<typeof authorityFixture>, writerClient: ModuleClient = live) {
	const tunnel = await f.listen(writerClient);
	await f.register(writerClient, "a");
	const { token } = await f.begin();
	const freeze = outcome(f.call(cli, "freeze", { token, ids: ["a"] }));
	await f.ack(writerClient, await tunnel.next("freeze"));
	await freeze;
	return { tunnel, token };
}

function subdir(root: string, name: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	return dir;
}

const INTERRUPTED = "A previous OMP project move was interrupted; run omp mv --recover";

it("K1 a SQL registration, its rename reservation and its settled id are saved before each answer", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	const key = "session:a";
	const dst = path.join(dir, "--old--", "renamed.jsonl");
	const saved = () => savedAuthority(dir)?.registrations.find(r => r.key === key);
	const seen: Record<string, unknown> = {};
	{
		await using f = authorityFixture(dir);
		seen.claimed = await f.register(live, "a");
		seen.afterClaim = saved();
		seen.reserved = await outcome(
			f.call(live, "reserveOwnerFile", { profile: dir, key, file: dst, reservation: "r1" }),
		);
		seen.afterReserve = (saved()?.session as SessionOwnerInfo | undefined)?.pending;
		seen.settled = await outcome(
			f.call(live, "settleOwnerFile", { profile: dir, key, file: dst, reservation: "r1" }),
		);
		const afterSettle = saved();
		seen.afterSettle = afterSettle && {
			file: (afterSettle.session as SessionOwnerInfo).file,
			settled: afterSettle.settled,
		};
	}
	// A daemon started later holds the registration for its process alone.
	await using g = authorityFixture(dir);
	const back = { ...live, connectionId: "back" };
	seen.probe = await outcome(g.call(cli, "probe", { profile: dir, ids: ["a"] }));
	seen.stolen = await g.register(cli, "a");
	seen.back = await g.register(back, "a");
	seen.released = await outcome(g.call(back, "release", { profile: dir, key }));
	seen.afterRelease = saved();
	expect(seen).toEqual({
		claimed: { value: true },
		afterClaim: { key, profile: dir, pid: process.pid, startedAt: expect.any(Number), session: sqlOwner(dir, "a") },
		reserved: { value: true },
		afterReserve: { file: dst, reservation: "r1" },
		settled: { value: "applied" },
		afterSettle: { file: dst, settled: { file: dst, reservation: "r1" } },
		probe: { value: [true] },
		stolen: { value: false },
		back: { value: true },
		released: { value: undefined },
		afterRelease: undefined,
	});
});

it("K2 a durable move saves a writer before it sends the writer's freeze, and the freeze offers recovery", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	await using f = authorityFixture(dir);
	const tunnel = await f.listen(live);
	await f.register(live, "a");
	const { token } = await f.begin();
	const freeze = outcome(f.call(cli, "freeze", { token, ids: ["a"] }));
	const sent = await tunnel.next("freeze");
	const saved = savedAuthority(dir)?.moves.find(m => m.token === token)?.participants;
	await f.ack(live, sent);
	expect({ saved, control: sent.control, freeze: await freeze }).toEqual({
		saved: [{ pid: process.pid, startedAt: expect.any(Number), ids: ["a"], adopted: false }],
		control: { phase: "freeze", token, ids: ["a"], recover: true },
		freeze: { value: undefined },
	});
});

it("K3 a lost coordinator's committed move, or its preparing move the marker names, keeps the fence and frozen writer", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const seen: Record<string, unknown> = {};
	{
		const dir = subdir(tmp.path(), "committed");
		await using f = authorityFixture(dir);
		const { tunnel, token } = await frozenIn(f);
		await f.call(cli, "publishing", { token });
		const moved = outcome(f.call(cli, "moved", { token, paths }));
		await f.ack(live, await tunnel.next("moved"));
		await moved;
		const before = tunnel.packets.length;
		f.module.disconnected(cli);
		seen.committed = { sent: await sentAfter(tunnel, before), begin: await outcome(f.begin(other)) };
	}
	{
		const dir = subdir(tmp.path(), "named");
		await using f = authorityFixture(dir);
		const { tunnel, token } = await frozenIn(f);
		// The coordinator wrote the marker, then stopped before it published anything.
		writeMarker(dir, JSON.stringify({ token }));
		const before = tunnel.packets.length;
		f.module.disconnected(cli);
		seen.named = { sent: await sentAfter(tunnel, before), begin: await outcome(f.begin(other)) };
	}
	for (const marker of ["none", "another move"]) {
		const dir = subdir(tmp.path(), marker.replace(" ", "-"));
		await using f = authorityFixture(dir);
		const { tunnel } = await frozenIn(f);
		if (marker !== "none") writeMarker(dir, JSON.stringify({ token: "another-token" }));
		const before = tunnel.packets.length;
		f.module.disconnected(cli);
		const thaw = await packetAfter(tunnel, "thaw", before);
		if (thaw) await f.ack(live, thaw);
		await setImmediate();
		const begin = await outcome(f.begin(other));
		seen[marker] = { thawed: thaw !== undefined, begun: "value" in begin };
	}
	expect(seen).toEqual({
		committed: { sent: [], begin: { error: expect.stringContaining("indeterminate") } },
		named: { sent: [], begin: { error: expect.stringContaining("in progress") } },
		none: { thawed: true, begun: true },
		"another move": { thawed: true, begun: true },
	});
}, 15_000);

it("K3 a restored move keeps its fence and frozen writer until resumeMove; one no marker names thaws its writer", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const back = { ...live, connectionId: "back" };
	const resumer = { ...cli, connectionId: "resumer" };
	const seen: Record<string, unknown> = {};
	for (const phase of ["publishing", "committed", "preparing"] as const) {
		const dir = subdir(tmp.path(), phase);
		{
			await using f = authorityFixture(dir);
			const { tunnel, token } = await frozenIn(f);
			if (phase === "preparing") writeMarker(dir, JSON.stringify({ token }));
			if (phase !== "preparing") await f.call(cli, "publishing", { token });
			if (phase === "committed") {
				const moved = outcome(f.call(cli, "moved", { token, paths }));
				await f.ack(live, await tunnel.next("moved"));
				await moved;
			}
		}
		// A daemon started after the crash: the writer comes back on a new connection, with the paths it adopted.
		await using g = authorityFixture(dir);
		const tunnel = await g.listen(back);
		const adopted = phase === "committed" ? { ...sqlOwner(dir, "a"), cwd: "/new" } : sqlOwner(dir, "a");
		const claimed = await g.register(back, "a", adopted);
		const kept = await sentAfter(tunnel, 0);
		const fenced = await outcome(g.begin(other));
		const token = savedAuthority(dir)?.moves[0]?.token as string;
		const resumed = await g.resume(resumer, token);
		const ended = outcome(g.call(resumer, "endMove", { token }));
		const thaw = await packetAfter(tunnel, "thaw", 0);
		if (thaw) await g.ack(back, thaw);
		seen[phase] = {
			claimed,
			kept,
			fenced: "error" in fenced,
			resumed,
			thawed: thaw !== undefined,
			ended: await ended,
		};
	}
	{
		const dir = subdir(tmp.path(), "unnamed");
		{
			await using f = authorityFixture(dir);
			await frozenIn(f);
		}
		await using g = authorityFixture(dir);
		const tunnel = await g.listen(back);
		const claimed = await g.register(back, "a");
		const thaw = await packetAfter(tunnel, "thaw", 0);
		if (thaw) await g.ack(back, thaw);
		await setImmediate();
		const begin = await outcome(g.begin(other));
		seen.unnamed = { claimed, thawed: thaw !== undefined, begun: "value" in begin };
	}
	const resumedAs = (phase: string) => ({
		claimed: { value: true },
		kept: [],
		fenced: true,
		resumed: { value: { phase } },
		thawed: true,
		ended: { value: undefined },
	});
	expect(seen).toEqual({
		publishing: resumedAs("publishing"),
		committed: resumedAs("committed"),
		preparing: resumedAs("preparing"),
		unnamed: { claimed: { value: true }, thawed: true, begun: true },
	});
}, 15_000);

it("K4 under a restored fence only the saved writer's process gets its session back", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	// The writer also holds a file journal's claim, which is not saved: the saved move still names it.
	const fileSession = { profile: dir, key: "session:f", session: { id: "f", file: path.join(dir, "f.jsonl") } };
	{
		await using f = authorityFixture(dir);
		const tunnel = await f.listen(live);
		await f.register(live, "a");
		await f.call(live, "claim", fileSession);
		const { token } = await f.begin();
		const freeze = outcome(f.call(cli, "freeze", { token, ids: ["a", "f"] }));
		await f.ack(live, await tunnel.next("freeze"));
		await freeze;
		await f.call(cli, "publishing", { token });
	}
	await using g = authorityFixture(dir);
	const back = { ...live, connectionId: "back" };
	const seen = {
		otherProcess: await g.register(cli, "a"),
		otherProcessFile: await outcome(g.call(cli, "claim", fileSession)),
		newSession: await g.register(cli, "new"),
		writer: await g.register(back, "a"),
		writerFile: await outcome(g.call(back, "claim", fileSession)),
	};
	expect(seen).toEqual({
		otherProcess: { error: expect.stringContaining("indeterminate") },
		otherProcessFile: { error: expect.stringContaining("indeterminate") },
		newSession: { error: expect.stringContaining("indeterminate") },
		writer: { value: true },
		writerFile: { value: true },
	});
});

it("K5 resumeMove answers a kept move's phase once its coordinator is gone, and the outcome of one that ended", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const seen: Record<string, unknown> = {};
	{
		const dir = subdir(tmp.path(), "ended");
		await using f = authorityFixture(dir);
		const finished = await f.begin();
		await f.call(cli, "publishing", { token: finished.token });
		await f.call(cli, "moved", { token: finished.token, paths });
		await f.call(cli, "endMove", { token: finished.token });
		seen.finished = await f.resume(other, finished.token);
		const aborted = await f.begin();
		await f.call(cli, "endMove", { token: aborted.token });
		seen.aborted = await f.resume(other, aborted.token);
		seen.unknown = await f.resume(other, "no-such-move");
	}
	{
		const dir = subdir(tmp.path(), "running");
		await using f = authorityFixture(dir);
		const coordinator: ModuleClient = { connectionId: "coordinator", pid: process.pid, build: "test" };
		const { token } = await f.begin(coordinator);
		await f.call(coordinator, "publishing", { token });
		f.module.disconnected(coordinator);
		seen.coordinatorRuns = await f.resume(other, token);
	}
	{
		const dir = subdir(tmp.path(), "resumed");
		await using f = authorityFixture(dir);
		const { token } = await f.begin();
		await f.call(cli, "publishing", { token });
		f.module.disconnected(cli);
		seen.first = await f.resume({ ...other, connectionId: "resumer-1" }, token);
		seen.second = await f.resume({ ...other, connectionId: "resumer-2" }, token);
	}
	expect(seen).toEqual({
		finished: { value: { state: "finished" } },
		aborted: { value: { state: "aborted" } },
		unknown: { value: { state: "unknown" } },
		coordinatorRuns: { error: expect.stringContaining("still running") },
		first: { value: { phase: "publishing" } },
		second: { error: expect.stringContaining("connected coordinator") },
	});
});

it("K6 a restored publishing move does not thaw its writer when the writer comes back", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	{
		await using f = authorityFixture(dir);
		const { token } = await frozenIn(f);
		await f.call(cli, "publishing", { token });
	}
	await using g = authorityFixture(dir);
	const back = { ...live, connectionId: "back" };
	const tunnel = await g.listen(back);
	await g.register(back, "a");
	expect({ sent: await sentAfter(tunnel, 0), fence: await outcome(g.begin(other)) }).toEqual({
		sent: [],
		fence: { error: expect.stringContaining("indeterminate") },
	});
});

it("K7 a move fences every spelling in also; a second daemon cannot take the move authority", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = subdir(tmp.path(), "sessions");
	const spelling = path.join(tmp.path(), "link");
	fs.symlinkSync(dir, spelling);
	await using f = authorityFixture(dir);
	const { token } = await f.begin(cli, { also: [spelling] });
	const seen: Record<string, unknown> = {
		claim: await outcome(f.call(other, "claim", { profile: spelling, key: "session:new" })),
		begin: await outcome(f.call(other, "beginMove", { profile: spelling })),
	};
	await f.call(cli, "endMove", { token });
	seen.afterEnd = await outcome(f.call(other, "claim", { profile: spelling, key: "session:new" }));
	await using g = authorityFixture(dir);
	seen.secondRegistration = await g.register(live, "b");
	seen.secondDurableMove = await outcome(g.begin(cli));
	expect(seen).toEqual({
		claim: { error: expect.stringContaining("in progress") },
		begin: { error: expect.stringContaining("in progress") },
		afterEnd: { value: true },
		secondRegistration: { error: expect.stringContaining("move authority") },
		secondDurableMove: { error: expect.stringContaining("move authority") },
	});
});

it("K8 moved sent again with the same maps reaches only the writers that did not adopt them", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	await using f = authorityFixture(dir);
	const second: ModuleClient = { connectionId: "second", pid: process.pid, build: "test" };
	const a = await f.listen(live);
	const b = await f.listen(second);
	await f.register(live, "a");
	await f.register(second, "b");
	const { token } = await f.begin();
	const freeze = outcome(f.call(cli, "freeze", { token, ids: ["a", "b"] }));
	await f.ack(live, await a.next("freeze"));
	await f.ack(second, await b.next("freeze"));
	await freeze;
	await f.call(cli, "publishing", { token });
	const keys = [{ from: sqlOwner(dir, "a").file, to: path.join(dir, "--new--", "a.jsonl") }];
	const first = outcome(f.call(cli, "moved", { token, paths, keys }));
	const toA = await a.next("moved");
	await f.ack(live, toA);
	await f.ack(second, await b.next("moved"), "cannot adopt");
	const seen: Record<string, unknown> = { first: await first, control: toA.control };
	seen.otherMaps = await outcome(f.call(cli, "moved", { token, paths: paths.slice(0, 1), keys }));
	const [sentA, sentB] = [a.packets.length, b.packets.length];
	const again = outcome(f.call(cli, "moved", { token, paths, keys }));
	const retry = await packetAfter(b, "moved", sentB);
	if (retry) await f.ack(second, retry);
	seen.again = await again;
	seen.retried = [a.packets.length - sentA, b.packets.length - sentB];
	const end = outcome(f.call(cli, "endMove", { token }));
	for (const [tunnel, client] of [
		[a, live],
		[b, second],
	] as const) {
		const thaw = await packetAfter(tunnel, "thaw", 0);
		if (thaw) await f.ack(client, thaw);
	}
	seen.end = await end;
	const next = await outcome(f.begin(other));
	seen.owners =
		"value" in next
			? (next.value as { owners: SessionOwnerInfo[] }).owners.map(({ id, file, cwd }) => ({ id, file, cwd }))
			: next;
	expect(seen).toEqual({
		first: { error: expect.stringContaining("cannot adopt") },
		control: { phase: "moved", token, paths, keys },
		otherMaps: { error: "Move is already committed" },
		again: { value: undefined },
		retried: [0, 1],
		end: { value: undefined },
		owners: [
			{ id: "a", file: keys[0].to, cwd: "/new" },
			{ id: "b", file: sqlOwner(dir, "b").file, cwd: "/new" },
		],
	});
}, 15_000);

it("K9 confirmMove is true only for the current fence in publishing, asked from the coordinator's process", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	await using f = authorityFixture(dir);
	const confirm = (client: ModuleClient, token: string, at = dir) =>
		outcome(f.call(client, "confirmMove", { profile: at, token }));
	const { token } = await f.begin();
	const seen: Record<string, unknown> = { preparing: await confirm(cli, token) };
	await f.call(cli, "publishing", { token });
	seen.coordinator = await confirm(cli, token);
	seen.sameProcess = await confirm({ ...cli, connectionId: "store-bridge" }, token);
	seen.otherToken = await confirm(cli, "another-token");
	seen.otherProcess = await confirm(writer, token);
	seen.otherProfile = await confirm(cli, token, "/other");
	expect(seen).toEqual({
		preparing: { value: false },
		coordinator: { value: true },
		sameProcess: { value: true },
		otherToken: { value: false },
		otherProcess: { value: false },
		otherProfile: { value: false },
	});
});

it("K10 a finished move's tombstone refuses beginMove while the marker names it, also after a restart", async () => {
	using tmp = TempDir.createSync("omp-move-authority-");
	const dir = tmp.path();
	let token = "";
	const tombstone = () => savedAuthority(dir)?.moves.find(m => m.token === token)?.state;
	const seen: Record<string, unknown> = {};
	{
		await using f = authorityFixture(dir);
		({ token } = await f.begin());
		await f.call(cli, "publishing", { token });
		await f.call(cli, "moved", { token, paths });
		writeMarker(dir, JSON.stringify({ token }));
		await f.call(cli, "endMove", { token });
		seen.named = await outcome(f.begin(other));
		seen.kept = tombstone();
	}
	await using g = authorityFixture(dir);
	seen.restarted = await outcome(g.begin(other));
	seen.keptAfterRestart = tombstone();
	writeMarker(dir, "{ not json");
	seen.unreadable = await outcome(g.begin(other));
	seen.keptUnreadable = tombstone();
	fs.rmSync(path.join(dir, ".project-move-incomplete.json"));
	seen.begun = "value" in (await outcome(g.begin(other)));
	seen.dropped = tombstone();
	expect(seen).toEqual({
		named: { error: INTERRUPTED },
		kept: "finished",
		restarted: { error: INTERRUPTED },
		keptAfterRestart: "finished",
		unreadable: { error: INTERRUPTED },
		keptUnreadable: "finished",
		begun: true,
		dropped: undefined,
	});
});
