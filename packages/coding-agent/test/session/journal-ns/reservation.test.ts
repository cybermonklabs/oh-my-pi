/**
 * Session-ID reservation, the reservation anchor and slot leases (design N1, N.3-N.4): build plan Task 4.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	createInitializedDirectory,
	type FamilyRef,
	isRefusal,
	probeSessionId,
	reserveSessionId,
	resolveDirectory,
	resolveFamily,
	tryWithGates,
} from "../../../src/session/journal-ns";
import {
	anchorRefusal,
	provisionCommand,
	resolveReservationAnchor,
	TEST_RESERVATION_ANCHOR_ENV,
} from "../../../src/session/journal-ns/anchor";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import { idKeyFor } from "../../../src/session/journal-ns/reservation";
import { acquireSlotLease, type SlotLease } from "../../../src/session/journal-ns/slots";
import {
	makeTestAnchor,
	runNsChildSync,
	spawnNsChild,
	testAnchor,
	type TmpDomain,
	tmpDomain,
	withTestAnchor,
} from "../../helpers/journal-ns";

function family(target: string): FamilyRef {
	const resolved = resolveFamily(target, "mutate");
	if (isRefusal(resolved)) throw new Error(`${target} did not resolve: ${JSON.stringify(resolved)}`);
	return resolved;
}

function slotLease(target: string): SlotLease {
	const fam = family(target);
	const lease = tryWithGates([fam], gates => acquireSlotLease(gates, fam));
	if (isRefusal(lease)) throw new Error(`no slot lease at ${target}: ${JSON.stringify(lease)}`);
	return lease;
}

/**
 * In another process: what a reservation of `id` and the slot lease of `target` answer, released at once. A probe: it
 * stages and publishes nothing, and it reports the slot's answer after a refused ID too, since the rows compare the
 * two answers.
 */
function childTries(id: string, target: string, env: Record<string, string | undefined> = {}): unknown[] {
	return runNsChildSync(
		`
const reservation = ns.reserveSessionId(${JSON.stringify(id)});
say(ns.isRefusal(reservation) ? reservation : "reserved");
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const lease = ns.isRefusal(fam) ? fam : ns.tryWithGates([fam], gates => nsSlots.acquireSlotLease(gates, fam));
say(ns.isRefusal(lease) ? lease : "leased");`,
		env,
	);
}

function childProbe(id: string): unknown {
	return runNsChildSync(`say(ns.probeSessionId(${JSON.stringify(id)}));`)[0];
}

function idRecords(anchor: string, id: string): string[] {
	return fs.readdirSync(path.join(anchor, "ids")).filter(name => name.startsWith(`${idKeyFor(id)}.`));
}

describe("journal-ns ID reservation and slot leases", () => {
	let scratch: TmpDomain;

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		scratch.remove();
	});

	it("two processes with different configured state roots cannot hold the same binding", async () => {
		const target = path.join(scratch.dir, "shared.jsonl");
		const release = path.join(scratch.root, "release");
		const stateRoot = (name: string) => {
			const root = path.join(scratch.root, name);
			fs.mkdirSync(path.join(root, "home"), { recursive: true });
			return { PI_CODING_AGENT_DIR: path.join(root, "agent"), HOME: path.join(root, "home") };
		};
		const holder = spawnNsChild(
			`
const reservation = reserveOrStop("shared-session");
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const lease = ns.tryWithGates([fam], gates => nsSlots.acquireSlotLease(gates, fam));
say(["reserved", ns.isRefusal(lease) ? lease : "leased"]);
holdUntilFile(${JSON.stringify(release)});`,
			stateRoot("first"),
		);
		try {
			expect(await holder.next()).toEqual(["reserved", "leased"]);
			expect(childTries("shared-session", target, stateRoot("second"))).toEqual([
				{ kind: "busy", path: expect.stringContaining(path.join("ids", "shared-session.")) },
				{ kind: "busy", path: target },
			]);
		} finally {
			fs.writeFileSync(release, "");
			expect(await holder.finish()).toBe(0);
		}
		// Control: once the holder exits, the second state root takes both.
		expect(childTries("shared-session", target, stateRoot("second"))).toEqual(["reserved", "leased"]);
	});

	it("same ID refuses a second filename in another process even when both slots are free", async () => {
		const release = path.join(scratch.root, "release");
		const holder = spawnNsChild(`
const reservation = ns.reserveSessionId("one-id");
say(ns.isRefusal(reservation) ? reservation : "reserved");
holdUntilFile(${JSON.stringify(release)});`);
		try {
			expect(await holder.next()).toBe("reserved");
			// Neither filename's slot is held; the ID is.
			expect(childTries("one-id", path.join(scratch.dir, "second-name.jsonl"))).toEqual([
				{ kind: "busy", path: expect.stringContaining("one-id.") },
				"leased",
			]);
			expect(reserveSessionId("one-id")).toMatchObject({ kind: "busy" });
			// Control: another ID in the same anchor is free.
			expect(childTries("another-id", path.join(scratch.dir, "third-name.jsonl"))).toEqual(["reserved", "leased"]);
		} finally {
			fs.writeFileSync(release, "");
			expect(await holder.finish()).toBe(0);
		}
		expect(idRecords(testAnchor(), "one-id")).toHaveLength(1);
	});

	it("a reservation waits out another process's hold of the anchor gate and never reads a stuck gate as a held ID", async () => {
		const anchor = testAnchor();
		const release = path.join(scratch.root, "release");
		// The holder keeps the anchor's gate for 1.5 s on its own clock (this process is blocked inside the reservation).
		const brief = spawnNsChild(`
const handle = nsNative.journalNsNative().openDirectory(${JSON.stringify(anchor)});
say(handle.tryLockGate() ? "holding" : "not held");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
handle.close();`);
		const waited = `waited-${randomUUID()}`;
		try {
			expect(await brief.next()).toBe("holding");
			const reservation = reserveSessionId(waited);
			expect(isRefusal(reservation) ? reservation : { held: reservation.held }).toEqual({ held: true });
			if (!isRefusal(reservation)) reservation.release();
		} finally {
			expect(await brief.finish()).toBe(0);
		}
		// A gate held past the wait is not an answer about the ID: lock-domain-unavailable, never busy.
		__setJournalNsHooksForTests({ anchorGateWaitMs: () => 300 });
		const stuck = spawnNsChild(`
const handle = nsNative.journalNsNative().openDirectory(${JSON.stringify(anchor)});
say(handle.tryLockGate() ? "holding" : "not held");
holdUntilFile(${JSON.stringify(release)});
handle.close();`);
		const blocked = `blocked-${randomUUID()}`;
		try {
			expect(await stuck.next()).toBe("holding");
			expect(reserveSessionId(blocked)).toMatchObject({
				kind: "lock-domain-unavailable",
				reason: "the reservation anchor's gate stayed held for 300 ms; the ID's state is unknown",
			});
		} finally {
			fs.writeFileSync(release, "");
			expect(await stuck.finish()).toBe(0);
		}
		// Control: with the gate free, the same ID reserves.
		const control = reserveSessionId(blocked);
		expect(isRefusal(control) ? control : { held: control.held }).toEqual({ held: true });
		if (!isRefusal(control)) control.release();
	});

	it("same-process reuse is refcounted and handover keeps one mutation token", () => {
		const first = reserveSessionId("counted");
		const second = reserveSessionId("counted");
		if (isRefusal(first) || isRefusal(second)) throw new Error("reservation refused");
		expect([first.held, second.held]).toEqual([true, true]);
		expect(childProbe("counted")).toBe("held");
		first.release();
		first.release();
		expect([first.held, second.held]).toEqual([false, true]);
		expect(childProbe("counted")).toBe("held");
		second.release();
		expect(childProbe("counted")).toBe("free");
		expect(idRecords(testAnchor(), "counted")).toHaveLength(1);

		const target = path.join(scratch.dir, "handed.jsonl");
		const lease = slotLease(target);
		const next = lease.handOver();
		expect([lease.held, next.held]).toEqual([false, true]);
		expect(() => lease.handOver()).toThrow();
		// The lease itself never left this process: another process is busy throughout.
		expect(childTries("other", target)[1]).toEqual({ kind: "busy", path: target });
		lease.release();
		expect(childTries("other", target)[1]).toEqual({ kind: "busy", path: target });
		// One process holds one token: a second acquisition here is busy too.
		const fam = family(target);
		expect(tryWithGates([fam], gates => acquireSlotLease(gates, fam))).toEqual({ kind: "busy", path: target });
		next.release();
		expect(childTries("other", target)[1]).toBe("leased");
	});

	it("probe answers held, free for a never-allocated ID, unknown for an established record now missing", async () => {
		const release = path.join(scratch.root, "release");
		const holder = spawnNsChild(`
say(ns.isRefusal(ns.reserveSessionId("probed-held")) ? "refused" : "reserved");
holdUntilFile(${JSON.stringify(release)});`);
		try {
			expect(await holder.next()).toBe("reserved");
			expect(probeSessionId("probed-held")).toBe("held");
		} finally {
			fs.writeFileSync(release, "");
			expect(await holder.finish()).toBe(0);
		}
		expect(probeSessionId("probed-held")).toBe("free");
		expect(probeSessionId("never-allocated")).toBe("free");

		const gone = reserveSessionId("probed-missing");
		if (isRefusal(gone)) throw new Error("reservation refused");
		gone.release();
		const anchor = testAnchor();
		for (const record of idRecords(anchor, "probed-missing")) fs.unlinkSync(path.join(anchor, "ids", record));
		expect(probeSessionId("probed-missing")).toBe("unknown");
		// A missing established record is never a new first use.
		expect(reserveSessionId("probed-missing")).toMatchObject({
			kind: "lock-domain-unavailable",
			reason: expect.stringContaining("missing"),
		});
		expect(idRecords(anchor, "probed-missing")).toEqual([]);
	});

	// Owner and mode are POSIX: a host without them (Windows) has no 0755 to set and no uid to differ.
	it.skipIf(process.getuid === undefined)(
		"an anchor with mode 0755 or another owner answers unknown and refuses",
		() => {
			const anchor = makeTestAnchor();
			const target = path.join(scratch.dir, "a.jsonl");
			try {
				fs.chmodSync(anchor, 0o755);
				withTestAnchor(anchor, () => {
					expect(probeSessionId("loose")).toBe("unknown");
					expect(reserveSessionId("loose")).toMatchObject({
						kind: "lock-domain-unavailable",
						dir: anchor,
						reason: "the session reservation anchor is insecure-mode",
						rerun: expect.stringContaining(`sudo install -d -m 0700 -o ${process.getuid?.()} ${anchor}`),
					});
					expect(acquireOfflineMigration()).toMatchObject({ kind: "lock-domain-unavailable", dir: anchor });
				});
				fs.chmodSync(anchor, 0o700);
				withTestAnchor(anchor, () => {
					expect(probeSessionId("loose")).toBe("free");
					// Another account's directory: the stat seam reports a foreign owner.
					__setJournalNsNativeForTests({
						anchorStat: file => {
							const stat = defaultJournalNsNative.anchorStat(file);
							return (
								stat && Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: stat.uid + 1 })
							);
						},
					});
					expect(probeSessionId("loose")).toBe("unknown");
					expect(reserveSessionId("loose")).toMatchObject({
						kind: "lock-domain-unavailable",
						reason: "the session reservation anchor is wrong-owner",
					});
					expect(createInitializedDirectory(path.join(scratch.root, "fresh"), "sessions")).toMatchObject({
						kind: "lock-domain-unavailable",
					});
				});
				// The directories activated against the default test anchor refuse mutation under an unusable anchor too.
				expect(resolveFamily(target, "mutate")).toMatchObject({ kind: "lock-domain-unavailable" });
				__setJournalNsNativeForTests(undefined);
				expect(resolveFamily(target, "mutate")).toMatchObject({ __brand: "FamilyRef" });
			} finally {
				fs.rmSync(anchor, { recursive: true, force: true });
			}
		},
	);

	it("the online path never creates an anchor", () => {
		const missing = path.join(scratch.root, "no-anchor", "session-locks");
		withTestAnchor(missing, () => {
			expect(probeSessionId("x")).toBe("unknown");
			// The command the platform runs, derived here and not read back from the module.
			const account = process.getuid === undefined ? os.userInfo().username : String(process.getuid());
			const rerun =
				process.platform === "win32"
					? `mkdir "${missing}" && icacls "${missing}" /inheritance:r /grant:r "${account}:(OI)(CI)F"` +
						" && omp session init-file-storage --apply"
					: `sudo install -d -m 0700 -o ${account} ${missing} && omp session init-file-storage --apply`;
			expect(reserveSessionId("x")).toEqual({
				kind: "lock-domain-unavailable",
				dir: missing,
				reason: "the session reservation anchor is missing",
				rerun,
			});
			expect(createInitializedDirectory(path.join(scratch.root, "fresh"), "sessions")).toMatchObject({
				kind: "lock-domain-unavailable",
				dir: missing,
			});
		});
		expect(fs.existsSync(path.join(scratch.root, "no-anchor"))).toBe(false);
		expect(fs.existsSync(path.join(scratch.root, "fresh"))).toBe(false);

		// A provisioned anchor that no offline migration activated is not activated online either.
		const provisioned = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-unactivated-"));
		try {
			fs.chmodSync(provisioned, 0o700);
			withTestAnchor(provisioned, () => {
				expect(reserveSessionId("x")).toMatchObject({
					kind: "lock-domain-unavailable",
					reason: "the session reservation anchor is not activated",
				});
				expect(probeSessionId("x")).toBe("unknown");
			});
			expect(fs.readdirSync(provisioned)).toEqual([]);
		} finally {
			fs.rmSync(provisioned, { recursive: true, force: true });
		}
	});

	it("a directory activated against one anchor refuses a process using another", () => {
		const target = path.join(scratch.dir, "a.jsonl");
		const other = makeTestAnchor();
		try {
			withTestAnchor(other, () => {
				const expected = {
					kind: "lock-domain-unavailable",
					dir: scratch.dir,
					reason: `the directory was activated against another session reservation anchor than ${other}`,
				};
				expect(resolveFamily(target, "mutate")).toMatchObject(expected);
				expect(resolveDirectory(scratch.dir, "mutate")).toMatchObject(expected);
				expect(resolveFamily(target, "read")).toMatchObject({ __brand: "FamilyRef" });
				expect(
					runNsChildSync(`say(ns.resolveFamily(${JSON.stringify(target)}, "mutate"));`, {
						[TEST_RESERVATION_ANCHOR_ENV]: other,
					}),
				).toEqual([expect.objectContaining(expected)]);
			});
			// Control: the anchor it was activated against.
			expect(resolveFamily(target, "mutate")).toMatchObject({ __brand: "FamilyRef" });
		} finally {
			fs.rmSync(other, { recursive: true, force: true });
		}
	});

	it("the offline migration lock is exclusive, and activation happens once", () => {
		const anchor = testAnchor();
		const registry = fs.readFileSync(path.join(anchor, "registry"), "utf8");
		const migration = acquireOfflineMigration();
		if (isRefusal(migration)) throw new Error(JSON.stringify(migration));
		try {
			expect(runNsChildSync(`say(ns.acquireOfflineMigration());`)).toEqual([
				{ kind: "busy", path: path.join(anchor, "migration.lease") },
			]);
		} finally {
			migration.release();
		}
		expect(runNsChildSync(`const m = ns.acquireOfflineMigration(); say(ns.isRefusal(m) ? m : "held");`)).toEqual([
			"held",
		]);
		expect(fs.readFileSync(path.join(anchor, "registry"), "utf8")).toBe(registry);
	});

	it("resolves the test anchor on a host with no POSIX account, and still reads what the path is", () => {
		const getuid = process.getuid;
		const file = path.join(scratch.root, "anchor-is-a-file");
		fs.writeFileSync(file, "");
		const absent = path.join(scratch.root, "anchor-is-absent");
		let anchor: string | undefined;
		try {
			// Windows gives no getuid: there is no owner and no mode to read, and the user name is the account.
			delete (process as { getuid?: () => number }).getuid;
			const made = makeTestAnchor();
			anchor = made;
			withTestAnchor(made, () => {
				expect(resolveReservationAnchor()).toEqual({
					path: made,
					account: os.userInfo().username,
					state: "ok",
				});
				// Every row of this suite starts here: a reservation the host grants and releases.
				const held = reserveSessionId("no-account-host");
				if (isRefusal(held)) throw new Error(JSON.stringify(held));
				held.release();
			});
			// What the path shows is still read: a file is no anchor, and an absent one is missing.
			withTestAnchor(file, () => expect(resolveReservationAnchor().state).toBe("insecure-mode"));
			withTestAnchor(absent, () => expect(resolveReservationAnchor().state).toBe("missing"));
		} finally {
			if (getuid) process.getuid = getuid;
			if (anchor) fs.rmSync(anchor, { recursive: true, force: true });
		}
		// Control: with the account back, the same directory reports the owner the host has.
		if (getuid) expect(resolveReservationAnchor().account).toBe(String(getuid.call(process)));
	});

	it("names the provisioning command its platform runs, and no command where there is no anchor", () => {
		const unix = { path: "/var/lib/omp/session-locks/1000", account: "1000", state: "missing" } as const;
		expect(provisionCommand(unix, "linux")).toBe(
			"sudo install -d -m 0700 -o 1000 /var/lib/omp/session-locks/1000 && omp session init-file-storage --apply",
		);
		const dir = "C:\\ProgramData\\omp\\session-locks\\S-1-5-21-7-8-9-1001";
		const windows = { path: dir, account: "S-1-5-21-7-8-9-1001", state: "missing" } as const;
		expect(provisionCommand(windows, "win32")).toBe(
			`mkdir "${dir}" && icacls "${dir}" /inheritance:r /grant:r "*S-1-5-21-7-8-9-1001:(OI)(CI)F"` +
				" && omp session init-file-storage --apply",
		);
		// A user name, not a SID: icacls names it without the asterisk.
		expect(provisionCommand({ ...windows, account: "runneradmin" }, "win32")).toContain(
			'/grant:r "runneradmin:(OI)(CI)F"',
		);
		// A platform that names no anchor location: the refusal says so and carries no command to run.
		expect(anchorRefusal({ path: "", account: "S-1-5-21-7-8-9-1001", state: "unsupported" })).toEqual({
			kind: "lock-domain-unavailable",
			dir: "",
			reason: "this platform names no session reservation anchor",
		});
		// Control: an anchor with a location carries one.
		expect(anchorRefusal(unix)).toMatchObject({ rerun: expect.stringContaining(unix.path) });
	});

	it("outside the Bun test runtime the test anchor variable is ignored", () => {
		const env = { PI_TEST_RUNTIME: undefined, NODE_ENV: undefined, BUN_ENV: undefined };
		const [resolved] = runNsChildSync(`say(nsAnchor.resolveReservationAnchor().path);`, env);
		expect(resolved).toBe(defaultJournalNsNative.reservationAnchor().path);
		expect(resolved).not.toBe(testAnchor());
		// Control: the same child inside the test runtime uses the variable.
		expect(runNsChildSync(`say(nsAnchor.resolveReservationAnchor().path);`, { PI_TEST_RUNTIME: "1" })).toEqual([
			testAnchor(),
		]);
	});
});
