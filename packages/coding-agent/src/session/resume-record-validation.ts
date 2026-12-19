import { isRecord } from "@oh-my-pi/pi-utils";
import { carryRulesDigest } from "./cold-entry-policy";
import { RESUME_ID_SET_BYTES, RESUME_RECORD_VERSION, type ResumeIdSet, type ResumeRecord } from "./session-entries";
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
	const { entryCount, cutEntryId, ids, carried } = record;
	if (!isCount(entryCount)) return undefined;
	if (typeof cutEntryId !== "string" || cutEntryId === "") return undefined;
	if (ids !== undefined && !isIdSetOf(ids, entryCount)) return undefined;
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

/**
 * The filter `bits` holds ({@link ResumeIdSet.bits}): its base64 as `Buffer` writes it, of zstd that decompresses to
 * {@link RESUME_ID_SET_BYTES} bytes. Throws for any other text.
 */
export function decodeResumeIdSetBits(bits: string): Uint8Array {
	const compressed = Buffer.from(bits, "base64");
	if (compressed.toString("base64") !== bits) throw new Error("A resume record's id set bits are not base64");
	const filter = Bun.zstdDecompressSync(compressed);
	if (filter.length !== RESUME_ID_SET_BYTES) {
		throw new Error(`A resume record's id set holds ${filter.length} bytes, not ${RESUME_ID_SET_BYTES}`);
	}
	return filter;
}

/**
 * One filter of {@link RESUME_ID_SET_BYTES} that counts every entry. The earlier layout, a list of doubling filters
 * (`{ hashes, bitsPerId, filters }`), holds no `bits` text, so a record of it is refused.
 */
function isIdSetOf(value: unknown, entryCount: number): value is ResumeIdSet {
	if (!isRecord(value) || value.count !== entryCount || typeof value.bits !== "string") return false;
	try {
		decodeResumeIdSetBits(value.bits);
		return true;
	} catch {
		return false;
	}
}
