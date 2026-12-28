import { isRecord } from "@oh-my-pi/pi-utils";
import { carryRulesDigest } from "./cold-entry-policy";
import { RESUME_RECORD_VERSION, type ResumeRecord } from "./session-entries";
import { validReducerSnapshot } from "./session-reducers";

/** Structural admission may precede extension binding; reducer reads always use strict validation. */
export interface ResumeRecordValidation {
	readonly rules?: string;
	readonly deferDeclarations?: boolean;
}

/** Validate the persisted record before either its builder or a reducer consumes it. */
export function validatedResumeRecord(
	record: unknown,
	sessionId?: string,
	expected?: ResumeRecordValidation,
): ResumeRecord | undefined {
	if (!isRecord(record) || record.version !== RESUME_RECORD_VERSION) return undefined;
	if (typeof record.sessionId !== "string" || (sessionId !== undefined && record.sessionId !== sessionId)) {
		return undefined;
	}
	if (typeof record.rules !== "string" || !Number.isFinite(record.builtAt)) return undefined;
	if (
		record.storeMaskRules !== "off" &&
		(typeof record.storeMaskRules !== "string" || !/^on:[0-9a-f]{64}$/.test(record.storeMaskRules))
	) {
		return undefined;
	}
	if (expected?.deferDeclarations) {
		if (
			!isRecord(record.reducers) ||
			typeof record.reducers.digest !== "string" ||
			!isRecord(record.reducers.states) ||
			!Object.values(record.reducers.states).every(state => typeof state === "string")
		)
			return undefined;
	} else if (
		record.rules !== (expected?.rules ?? carryRulesDigest()) ||
		!validReducerSnapshot(record.reducers, true)
	) {
		return undefined;
	}
	const { entryCount, cutEntryId, ids, carried, invalidSummaries } = record;
	if (!isCount(entryCount)) return undefined;
	if (typeof cutEntryId !== "string" || cutEntryId === "") return undefined;
	if (ids !== undefined && !isIdSetOf(ids, entryCount)) return undefined;
	if (
		invalidSummaries !== undefined &&
		(!Array.isArray(invalidSummaries) || !invalidSummaries.every(id => typeof id === "string"))
	) {
		return undefined;
	}
	if (!Array.isArray(carried)) return undefined;
	for (const item of carried) {
		if (!isRecord(item) || !isRecord(item.entry) || typeof item.onPath !== "boolean") return undefined;
		if (typeof item.entry.id !== "string" || typeof item.entry.type !== "string") return undefined;
	}
	return record as unknown as ResumeRecord;
}

function isCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** The filters must hold their declared bits and count every entry. */
function isIdSetOf(value: unknown, entryCount: number): boolean {
	if (!isRecord(value) || !Array.isArray(value.filters)) return false;
	const { hashes, bitsPerId, filters } = value;
	if (!Number.isSafeInteger(hashes) || (hashes as number) < 1 || (hashes as number) > 32) return false;
	if (!Number.isSafeInteger(bitsPerId) || (bitsPerId as number) < 1) return false;
	let counted = 0;
	for (const filter of filters) {
		if (!isRecord(filter) || !Number.isSafeInteger(filter.capacity) || typeof filter.bits !== "string") return false;
		const capacity = filter.capacity as number;
		const bits = capacity * (bitsPerId as number);
		if (capacity < 1 || bits % 8 !== 0 || !isCount(filter.count) || filter.count > capacity) return false;
		if (Buffer.from(filter.bits, "base64").length !== bits / 8) return false;
		counted += filter.count;
	}
	return counted === entryCount;
}
