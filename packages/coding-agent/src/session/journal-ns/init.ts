/**
 * Offline initialization of an existing directory (design N1, W1.2), under the offline migration lock: the registry
 * is recorded `initializing` first, every verified legacy journal gets its first installation against its pinned
 * descriptor and exact byte evidence (its bytes never change), and the directory becomes `ready` only when every
 * journal is registered. An entry that cannot be verified keeps the whole directory `initializing`, read-only to
 * writers. A rerun resumes the same inventory: a slot already registered with matching evidence is kept as it is.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { activeAnchor } from "./anchor";
import { type BindingReceipt, bindingReceiptOf, nameState } from "./decision";
import { type DecisionRecord, newId, readDecision, writeDecision } from "./decision-record";
import {
	createExclusive,
	type DirRole,
	domainLog,
	fsyncDirectory,
	type GatedDomain,
	gatePrimitiveRefusal,
	identityOfStat,
	type LoadedDomain,
	loadDomain,
	NS_FORMAT,
	NS_SUBDIRS,
	O_NOFOLLOW,
	probeNamePolicy,
	type Registry,
	readAllocationLog,
	sameIdentity,
	unavailable,
} from "./domain";
import { describeRefusal, errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { pauseSync, resolveFamily } from "./gates";
import { headerSessionId } from "./header";
import { journalNsHooks } from "./hooks";
import { classifyNameUnder, localRootRefusal, NS_DIR, nsPath, slotKeyFor } from "./names";
import { type FileIdentity, journalNsNative, type NsDirectoryHandle } from "./native";
import { type ByteProof, proofOfFile, sameProof } from "./proof";
import { isLiveMigration, type OfflineMigration } from "./reservation";
import { ensureSlot } from "./slots";

export interface InitReport {
	readonly dir: string;
	readonly state: "ready" | "initializing";
	readonly registered: readonly string[];
	readonly blocked: readonly { readonly path: string; readonly reason: string }[];
}

function changed(file: string, reason: string): NsRefusal {
	return { kind: "changed", path: file, reason };
}

/**
 * Run `body` under `dir`'s own gate for the offline migration. Unlike a gated commit it admits an `initializing`
 * registry (the migration writes into it); `domain` is present when the directory has a registry of its own.
 */
function withMigrationGate<T>(
	dir: string,
	body: (domain: GatedDomain | undefined, identity: FileIdentity, loaded: LoadedDomain) => T | NsRefusal,
): T | NsRefusal {
	const native = journalNsNative();
	let handle: NsDirectoryHandle;
	try {
		handle = native.openDirectory(dir);
	} catch (error) {
		return ioRefusal(dir, error);
	}
	try {
		let acquired = false;
		for (let attempt = 0; attempt < 250 && !acquired; attempt++) {
			if (attempt > 0) pauseSync(2);
			try {
				acquired = handle.tryLockGate();
			} catch (error) {
				return gatePrimitiveRefusal(dir, error);
			}
		}
		if (!acquired) return { kind: "busy", path: dir };
		const identity = { volume: handle.volume, fileId: handle.fileId };
		const routed = native.identity(dir, true);
		if (!routed || !sameIdentity(routed, identity)) return changed(dir, "the directory was replaced");
		const loaded = loadDomain(dir, identity);
		if (!loaded.registry) return body(undefined, identity, loaded);
		const view = readAllocationLog(domainLog(dir, identity, loaded.registry));
		if (isRefusal(view)) return view;
		return body({ ...view, dir, identity, registry: loaded.registry }, identity, loaded);
	} finally {
		handle.close();
	}
}

/** A legacy journal pinned under the migration gate for its proof. */
interface LegacyPin {
	readonly fd: number;
	readonly identity: FileIdentity;
	readonly length: number;
	readonly slotKey: string;
}

/** Under the migration gate: `file` is a regular journal-kind file of a registered directory; it is pinned. */
function pinLegacy(domain: GatedDomain | undefined, file: string): LegacyPin | NsRefusal {
	const dir = path.dirname(file);
	if (!domain) {
		return { kind: "lock-domain-unavailable", dir, reason: "the directory has no registry; initialize it first" };
	}
	const { registry } = domain;
	const name = path.basename(file);
	const slotKey = slotKeyFor(name, registry.namePolicy, file);
	if (isRefusal(slotKey)) return slotKey;
	if (classifyNameUnder(name, registry.namePolicy, registry.customJournals).kind !== "journal") {
		return { kind: "unsupported", path: file, reason: "only a journal gets a first installation" };
	}
	let leaf: fs.Stats | undefined;
	try {
		leaf = fs.lstatSync(file, { throwIfNoEntry: false });
	} catch (error) {
		return ioRefusal(file, error);
	}
	if (!leaf) return changed(file, "the journal is absent");
	if (leaf.isSymbolicLink())
		return { kind: "unsupported", path: file, reason: "a leaf link is registered through its referent" };
	if (!leaf.isFile()) return { kind: "unsupported", path: file, reason: "the journal is not a regular file" };
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(file, error);
	}
	const stat = fs.fstatSync(fd, { bigint: true });
	return { fd, identity: identityOfStat(stat), length: Number(stat.size), slotKey };
}

/** Under the migration gate again: the pinned file is still at its name, and its slot takes this first installation. */
function commitFirstInstallation(
	domain: GatedDomain | undefined,
	file: string,
	pin: LegacyPin,
	sessionId: string,
	proof: ByteProof,
): DecisionRecord | NsRefusal {
	if (!domain) return { kind: "lock-domain-unavailable", dir: path.dirname(file), reason: "the registry disappeared" };
	const name = nameState(file);
	if (isRefusal(name)) return name;
	if (!name.present || !name.regular || !sameIdentity(name.identity, pin.identity) || name.size !== pin.length) {
		return changed(file, "the journal changed while it was proved");
	}
	const slot = ensureSlot(domain, pin.slotKey);
	if (isRefusal(slot)) return slot;
	const record = readDecision(domain, slot);
	if (isRefusal(record)) return record;
	const installed = record.installation;
	if (record.disposition === "active" && installed && sameIdentity(installed.identity, pin.identity)) {
		// A rerun resumes the same inventory entry: matching evidence keeps the recorded installation.
		const matches =
			sameProof(installed.proof, proof) && record.version !== undefined && sameProof(record.version, proof);
		return matches && record.sessionId === sessionId
			? record
			: changed(file, "the registered installation has other evidence");
	}
	if (record.disposition !== "vacant") return changed(file, `the slot is already ${record.disposition}`);
	const operationId = newId();
	return writeDecision(
		domain,
		slot,
		record,
		{
			disposition: "active",
			sessionId,
			incarnation: newId(),
			installation: { id: newId(), kind: "journal", reason: "first-installation", identity: pin.identity, proof },
			version: proof,
		},
		operationId,
		journalNsHooks().afterDecisionCommit,
	);
}

/**
 * N1 / W1.2: record a verified legacy journal's first installation without changing its bytes, under the held
 * offline migration lock. The file is pinned under the directory's gate, its proof streamed outside the gate, its
 * header must name `sessionId`, and the record is committed after the pin is revalidated. A slot already registered
 * with the same evidence returns its receipt (an interrupted run resumes).
 */
export async function registerFirstInstallation(
	migration: OfflineMigration,
	file: string,
	sessionId: string,
): Promise<BindingReceipt | NsRefusal> {
	if (!isLiveMigration(migration))
		throw new JournalNsUsageError("a first installation needs the held offline migration lock");
	const abs = path.resolve(file);
	const dir = path.dirname(abs);
	const pin = withMigrationGate(dir, domain => pinLegacy(domain, abs));
	if (isRefusal(pin)) return pin;
	try {
		let proof: ByteProof;
		try {
			proof = await proofOfFile(pin.fd, pin.length);
		} catch (error) {
			return ioRefusal(abs, error);
		}
		const header = headerSessionId(pin.fd, pin.length, abs, "journal");
		if (isRefusal(header)) return header;
		if (header !== sessionId) return changed(abs, `the journal is session ${header}, not ${sessionId}`);
		const record = withMigrationGate(dir, domain => commitFirstInstallation(domain, abs, pin, sessionId, proof));
		if (isRefusal(record)) return record;
		const family = resolveFamily(abs, "read");
		if (isRefusal(family)) return family;
		return bindingReceiptOf(family, record);
	} finally {
		fs.closeSync(pin.fd);
	}
}

/** Create `dir` exclusively, or accept the existing directory when it is what an interrupted run created. */
function mkdirOrAdopt(dir: string): void {
	try {
		fs.mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		if (errorCode(error) !== "EEXIST" || !fs.lstatSync(dir).isDirectory()) throw error;
	}
}

/**
 * Under the migration gate of a directory with no registry: `.omp-ns/` with its subdirectories and an empty
 * allocation log (parts an interrupted run left are adopted only when they are what this writes), then the registry,
 * recorded `initializing` and published without replacement.
 */
function writeInitializingRegistry(
	dir: string,
	identity: FileIdentity,
	role: DirRole,
	customJournals: readonly string[],
): "initializing" | NsRefusal {
	const anchor = activeAnchor();
	if ("kind" in anchor) return anchor;
	try {
		mkdirOrAdopt(path.join(dir, NS_DIR));
		for (const sub of NS_SUBDIRS) mkdirOrAdopt(nsPath(dir, sub));
		const logPath = nsPath(dir, "allocations");
		let allocationLog: FileIdentity;
		try {
			allocationLog = createExclusive(logPath, "");
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			const stat = fs.lstatSync(logPath, { bigint: true });
			if (!stat.isFile() || stat.size !== 0n) {
				return {
					kind: "lock-domain-unavailable",
					dir,
					reason: "an interrupted initialization left a non-empty allocation log",
				};
			}
			allocationLog = identityOfStat(stat);
		}
		const registry: Registry = {
			format: NS_FORMAT,
			registryId: randomBytes(16).toString("hex"),
			dir: identity,
			role,
			namePolicy: probeNamePolicy(dir),
			state: "initializing",
			allocationLog,
			customJournals,
			reservation: { anchor: anchor.identity, account: anchor.anchor.account },
		};
		const staged = nsPath(dir, "tmp", `registry.${randomBytes(8).toString("hex")}`);
		createExclusive(staged, `${JSON.stringify(registry)}\n`);
		journalNsNative().renameNoReplace(staged, nsPath(dir, "registry"));
		fsyncDirectory(path.join(dir, NS_DIR));
		fsyncDirectory(dir);
		return "initializing";
	} catch (error) {
		return ioRefusal(dir, error);
	}
}

/** Under the migration gate: the registry, now complete, replaced by its `ready` successor. */
function markReady(dir: string, loaded: LoadedDomain): "ready" | NsRefusal {
	const registry = loaded.registry;
	if (!registry) return { kind: "lock-domain-unavailable", dir, reason: "the registry disappeared" };
	try {
		const staged = nsPath(dir, "tmp", `registry.${randomBytes(8).toString("hex")}`);
		createExclusive(staged, `${JSON.stringify({ ...registry, state: "ready" })}\n`);
		fs.renameSync(staged, nsPath(dir, "registry"));
		fsyncDirectory(path.join(dir, NS_DIR));
		return "ready";
	} catch (error) {
		return ioRefusal(dir, error);
	}
}

/** The session ID a legacy journal's header names, read from a pinned descriptor. */
function legacySessionId(file: string): string | NsRefusal {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (error) {
		return ioRefusal(file, error);
	}
	try {
		return headerSessionId(fd, Number(fs.fstatSync(fd, { bigint: true }).size), file, "journal");
	} finally {
		fs.closeSync(fd);
	}
}

/** A journal-kind entry of the inventory: not a link, a leaf link, or a link reported with its reason. */
type InventoryEntry = "not-a-link" | "leaf-link" | { readonly path: string; readonly reason: string };

/**
 * How the inventory takes the journal-kind entry `file` of `dir`. A leaf link is registered through its referent, in
 * the referent's own directory, and only with proof that the referent is a regular file that is there when it is
 * read. A dangling link, a link to a link, a link to anything that is not a regular journal, a link that cannot be
 * followed (a cycle) and a referent removed while the entry is read cannot be proved: each is reported with its
 * reason, never skipped and never thrown. An alias the inventory cannot use is never dropped: a usable directory is
 * `ready` only when nothing is reported.
 */
function inventoryEntry(dir: string, file: string): InventoryEntry {
	const reported = (reason: string) => ({ path: file, reason });
	let entry: fs.Stats | undefined;
	try {
		entry = fs.lstatSync(file, { throwIfNoEntry: false });
	} catch (error) {
		return reported(`the journal entry cannot be read (${errorCode(error) ?? "error"})`);
	}
	if (!entry?.isSymbolicLink()) return "not-a-link";
	let target: string;
	try {
		target = fs.readlinkSync(file);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return reported("a journal link removed during the inventory");
		return reported(`the journal link cannot be read (${code ?? "error"})`);
	}
	let referent: fs.Stats | undefined;
	try {
		if (!fs.statSync(file, { throwIfNoEntry: false })) return reported("a dangling journal link");
		referent = fs.lstatSync(path.resolve(dir, target), { throwIfNoEntry: false });
	} catch (error) {
		return reported(`the journal link cannot be followed (${errorCode(error) ?? "error"})`);
	}
	// The referent's own entry, not the one the link's `stat` followed: a target removed between the two reads, a
	// directory and every other kind are reported here, so no entry is taken as a journal another directory registers
	// without proof that it is one.
	if (!referent) return reported("the journal link's target went while the link was read");
	if (referent.isSymbolicLink()) return reported("a link to a link cannot be proved");
	if (!referent.isFile()) return reported("the journal link's target is not a regular journal");
	return "leaf-link";
}

/**
 * N1 offline initialization of an existing directory under the held migration lock. The registry is recorded
 * `initializing` (or an interrupted run's is resumed), every journal-kind entry gets its first installation, and the
 * registry becomes `ready` only when none is blocked. A blocked entry (an unreadable legacy header, a link that cannot
 * be proved, a changed file) is reported and keeps the directory `initializing`: read-only to writers until a rerun
 * completes it. A ready directory is validated, never reset.
 */
export async function initializeExistingDirectory(
	dir: string,
	role: DirRole,
	migration: OfflineMigration,
	customJournals?: readonly string[],
): Promise<InitReport | NsRefusal> {
	if (!isLiveMigration(migration))
		throw new JournalNsUsageError("initialization needs the held offline migration lock");
	const abs = path.resolve(dir);
	// D.2: a local root is one opaque unit; no primitive classifies or writes inside it.
	const unit = localRootRefusal(abs, abs);
	if (unit) return unit;
	const custom = (customJournals ?? []).map(name => (path.isAbsolute(name) ? path.basename(name) : name));
	const started = withMigrationGate(abs, (_domain, identity, loaded) => {
		const { registry, status } = loaded;
		if (registry) {
			if (registry.role !== role) return changed(abs, `the directory is registered with role ${registry.role}`);
			return registry.state;
		}
		// An interrupted run left `.omp-ns/` without a registry: the run resumes. Any other state is not ours to reset.
		const interrupted =
			status.state === "initializing" &&
			fs.lstatSync(path.join(abs, NS_DIR), { throwIfNoEntry: false })?.isDirectory() === true &&
			fs.lstatSync(nsPath(abs, "registry"), { throwIfNoEntry: false }) === undefined;
		if (status.state !== "uninitialized" && !interrupted) {
			return {
				kind: "lock-domain-unavailable",
				dir: abs,
				reason: status.problem ?? `the directory is ${status.state}`,
			};
		}
		return writeInitializingRegistry(abs, identity, role, custom);
	});
	if (isRefusal(started)) return started;
	if (started === "ready") {
		// A rerun on a ready directory validates it: a journal outside the completed inventory, and a link the first
		// pass would report, are reported.
		const outside = withMigrationGate(abs, domain => {
			if (!domain) return unavailable(abs, "the registry disappeared");
			let names: string[];
			try {
				names = fs.readdirSync(abs);
			} catch (error) {
				return ioRefusal(abs, error);
			}
			const { namePolicy, customJournals } = domain.registry;
			return names.sort().flatMap(name => {
				if (name === NS_DIR || classifyNameUnder(name, namePolicy, customJournals).kind !== "journal") return [];
				const file = path.join(abs, name);
				const entry = inventoryEntry(abs, file);
				if (entry === "leaf-link") return [];
				if (entry !== "not-a-link") return [entry];
				const key = slotKeyFor(name, namePolicy, file);
				if (isRefusal(key)) {
					return [{ path: file, reason: `a journal whose name selects no slot (${describeRefusal(key)})` }];
				}
				if (domain.slots.has(key)) return [];
				return [{ path: file, reason: "a journal outside the completed inventory" }];
			});
		});
		if (isRefusal(outside)) return outside;
		return { dir: abs, state: "ready", registered: [], blocked: outside };
	}
	const policy = withMigrationGate<Registry>(
		abs,
		domain => domain?.registry ?? unavailable(abs, "the registry disappeared"),
	);
	if (isRefusal(policy)) return policy;
	let names: string[];
	try {
		names = fs.readdirSync(abs);
	} catch (error) {
		return ioRefusal(abs, error);
	}
	const registered: string[] = [];
	const blocked: { path: string; reason: string }[] = [];
	for (const name of names.sort()) {
		if (name === NS_DIR) continue;
		if (classifyNameUnder(name, policy.namePolicy, policy.customJournals).kind !== "journal") continue;
		const file = path.join(abs, name);
		const entry = inventoryEntry(abs, file);
		if (entry === "leaf-link") continue;
		if (entry !== "not-a-link") {
			blocked.push(entry);
			continue;
		}
		const sessionId = legacySessionId(file);
		if (isRefusal(sessionId)) {
			blocked.push({ path: file, reason: "reason" in sessionId ? sessionId.reason : describeRefusal(sessionId) });
			continue;
		}
		const receipt = await registerFirstInstallation(migration, file, sessionId);
		if (isRefusal(receipt))
			blocked.push({ path: file, reason: "reason" in receipt ? receipt.reason : describeRefusal(receipt) });
		else registered.push(file);
	}
	if (blocked.length > 0) return { dir: abs, state: "initializing", registered, blocked };
	const ready = withMigrationGate(abs, (_domain, _identity, loaded) => markReady(abs, loaded));
	if (isRefusal(ready)) return ready;
	return { dir: abs, state: "ready", registered, blocked };
}
