/**
 * Physical slots and the long writer lease (design N.3, N.4).
 *
 * A slot is allocated once, under its directory's gate, when the registry has never allocated its key: its lease
 * record is created exclusively and registered before anyone may take the lease. Afterwards the record is reopened
 * without `O_CREAT` and must be the registered file. The lease is a native lock on that record, so a killed holder
 * frees it, and a second holder, in this process or another, is `busy`. In one process the lease carries one
 * mutation token, which a same-process handover moves without releasing the lease.
 */
import { allocateSlot } from "./decision-record";
import {
	type GatedDomain,
	gatePrimitiveRefusal,
	leaseRecordPath,
	type SlotRecord,
	sameIdentity,
	unavailable,
	verifyEstablishedLease,
} from "./domain";
import { errorCode, ioRefusal, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { domainUnderGate, type FamilyRef, type GateToken } from "./gates";
import { type FileIdentity, journalNsNative, type NsLeaseHandle } from "./native";

export interface SlotLease {
	readonly __brand: "SlotLease";
	readonly family: FamilyRef;
	readonly slot: SlotRecord;
	/** True while this handle holds the slot's one mutation token. */
	readonly held: boolean;
	/** Same-process handover at a drain boundary: the lease stays held and the token moves to the returned handle. */
	handOver(): SlotLease;
	/** Release the lease if this handle holds the token; idempotent. */
	release(): void;
}

/** The Windows mutex name of a slot's lease: the directory identity and the slot ID, never a path spelling. */
export function slotWindowsKey(dir: FileIdentity, slot: SlotRecord): string {
	return `omp-ns-slot-${dir.volume}-${dir.fileId}-${slot.slotId}`;
}

/**
 * The slot `slotKey` selects in a gated domain: the established one (its lease record verified), else a first
 * allocation, which is permitted only because the verified registry has never allocated the key.
 */
export function ensureSlot(domain: GatedDomain, slotKey: string): SlotRecord | NsRefusal {
	const established = domain.slots.get(slotKey);
	if (!established) return allocateSlot(domain, slotKey);
	return verifyEstablishedLease(domain, established) ?? established;
}

function leaseHandle(family: FamilyRef, slot: SlotRecord, lease: NsLeaseHandle): SlotLease {
	let token = true;
	let released = false;
	const handle: SlotLease = {
		__brand: "SlotLease",
		family,
		slot,
		get held() {
			return token && !released;
		},
		handOver() {
			if (!token || released) throw new JournalNsUsageError("a slot lease handed over or released cannot hand over");
			token = false;
			return leaseHandle(family, slot, lease);
		},
		release() {
			if (!token || released) return;
			released = true;
			lease.unlock();
			lease.close();
		},
	};
	return handle;
}

/**
 * Under a gate covering `family`: allocate its slot if the registry never allocated it, open the slot's lease record
 * without creating it, verify it is the registered file and take the long lease without waiting. Another holder is
 * `busy`; a missing or substituted record is `lock-domain-unavailable`.
 */
export function acquireSlotLease(gates: GateToken, family: FamilyRef): SlotLease | NsRefusal {
	const domain = domainUnderGate(gates, family);
	const slot = ensureSlot(domain, family.slotKey);
	if (isRefusal(slot)) return slot;
	const file = leaseRecordPath(domain.dir, slot);
	let lease: NsLeaseHandle;
	try {
		lease = journalNsNative().openLease(file, slotWindowsKey(domain.identity, slot));
	} catch (error) {
		if (errorCode(error) === "ENOENT")
			return unavailable(domain.dir, `the established lease record ${file} is missing`);
		return ioRefusal(file, error);
	}
	if (!sameIdentity(lease, slot.lease)) {
		lease.close();
		return unavailable(domain.dir, `the established lease record ${file} was substituted`);
	}
	let acquired: boolean;
	try {
		acquired = lease.tryLock();
	} catch (error) {
		lease.close();
		return gatePrimitiveRefusal(file, error);
	}
	if (!acquired) {
		lease.close();
		return { kind: "busy", path: family.path };
	}
	return leaseHandle(family, slot, lease);
}

/** Whether a slot's lease is held, without taking it. */
export function probeSlotLease(domain: GatedDomain, slot: SlotRecord): "held" | "free" | "absent" {
	return journalNsNative().probeLease(leaseRecordPath(domain.dir, slot), slotWindowsKey(domain.identity, slot));
}
