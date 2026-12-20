import type { TextContent } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "../../../src/session/session-entries";
import type { HeldPosition, PositionSnapshot, ReplayLine, ReplayPositionReader } from "./contracts";

interface ScopeRecord {
	id: string;
	namedId: string;
	held: boolean;
	role: "marker" | "pending";
	order: number;
}
interface ScopeRoles {
	marker?: ScopeRecord;
	pending?: ScopeRecord;
	records: ScopeRecord[];
}

export function replayCodeUnits(value: unknown): string | undefined {
	if (!Array.isArray(value) || !value.every(unit => Number.isInteger(unit) && unit >= 0 && unit <= 65535))
		return undefined;
	let text = "";
	for (let start = 0; start < value.length; start += 8192)
		text += String.fromCharCode(...value.slice(start, start + 8192));
	return text;
}

export function replayScopeRecord(
	entry: SessionEntry,
): { scope: string; namedId: string; role: "marker" | "pending" } | undefined {
	if (entry.type !== "custom" || typeof entry.data !== "object" || entry.data === null) return undefined;
	const data = entry.data as Record<string, unknown>;
	if (data.version !== 1) return undefined;
	const retain = entry.customType === "hindsight_retain";
	const marker = retain || entry.customType === "hindsight_append";
	const pending = entry.customType === "hindsight_retain_pending" || entry.customType === "hindsight_append_pending";
	if (!marker && !pending) return undefined;
	const scope = Object.hasOwn(data, "scopeCodes")
		? replayCodeUnits(data.scopeCodes)
		: retain && typeof data.scope === "string"
			? data.scope
			: undefined;
	const namedId = Object.hasOwn(data, "lastEntryCodes")
		? replayCodeUnits(data.lastEntryCodes)
		: retain && typeof data.lastEntryId === "string"
			? data.lastEntryId
			: undefined;
	if (scope === undefined || namedId === undefined) throw new Error("Invalid replay scope record encoding");
	return { scope, namedId, role: marker ? "marker" : "pending" };
}

export class ReplayPositionOracle implements ReplayPositionReader {
	readonly #lines = new Map<string, ReplayLine>();
	readonly #scopes = new Map<string, ScopeRoles>();
	#newestMessage: string | undefined;
	#newestUserText: string | undefined;
	#newestAssistantText: string | undefined;
	#order = 0;

	step(entry: SessionEntry, line: ReplayLine): void {
		if (line.id !== entry.id || this.#lines.has(entry.id))
			throw new Error("Replay position line identity is invalid");
		if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) {
			this.#newestMessage = entry.id;
			const content = entry.message.content;
			const blocks: ReadonlyArray<{ type: string }> | string = content;
			const text =
				typeof blocks === "string"
					? blocks
					: blocks
							.filter((block): block is TextContent => block.type === "text")
							.map(block => block.text)
							.join("\n");
			if (/[\p{L}\p{N}]/u.test(text)) {
				if (entry.message.role === "user") this.#newestUserText = entry.id;
				else this.#newestAssistantText = entry.id;
			}
		}
		const record = replayScopeRecord(entry);
		if (record) {
			let held = record.role === "marker" && record.namedId === "";
			if (record.namedId !== "" && this.#lines.has(record.namedId)) {
				held ||=
					record.namedId === this.#newestMessage ||
					record.namedId === this.#newestUserText ||
					record.namedId === this.#newestAssistantText;
				for (const roles of this.#scopes.values()) {
					held ||= roles.marker?.held === true && roles.marker.namedId === record.namedId;
					held ||= roles.pending?.held === true && roles.pending.namedId === record.namedId;
				}
			}
			const roles = this.#scopes.get(record.scope) ?? { records: [] };
			const next: ScopeRecord = {
				id: entry.id,
				namedId: record.namedId,
				role: record.role,
				held,
				order: this.#order,
			};
			roles[record.role] = next;
			roles.records.push(next);
			this.#scopes.set(record.scope, roles);
		}
		this.#lines.set(entry.id, { ...line });
		this.#order++;
	}

	snapshot(scope: string): PositionSnapshot {
		const roles = this.#scopes.get(scope);
		let rawPosition: PositionSnapshot["rawPosition"] = { kind: "none" };
		let newestCountedPendingId: string | null = null;
		let unfinishedId: string | null = null;
		let afterMarker = true;
		for (let index = (roles?.records.length ?? 0) - 1; index >= 0; index--) {
			const record = roles!.records[index]!;
			if (record.role === "marker") {
				afterMarker = false;
				if (rawPosition.kind === "none") {
					if (record.namedId === "") rawPosition = { kind: "start" };
					else if (this.#lines.has(record.namedId)) rawPosition = { kind: "entry", id: record.namedId };
				}
			} else if (this.#lines.has(record.namedId)) {
				newestCountedPendingId ??= record.id;
				if (afterMarker) unfinishedId ??= record.id;
			}
		}
		const marker = roles?.marker;
		const pending = roles?.pending;
		let position: HeldPosition = { kind: "none" };
		const unknown = marker && !marker.held ? marker : pending && !pending.held ? pending : undefined;
		if (unknown) position = { kind: "unknown", recordId: unknown.id, namedId: unknown.namedId, role: unknown.role };
		else if (marker?.namedId === "") position = { kind: "start" };
		else if (marker?.held)
			position = { kind: "entry", id: marker.namedId, line: { ...this.#lines.get(marker.namedId)! } };
		const latest = !marker ? pending : !pending || marker.order > pending.order ? marker : pending;
		return {
			position,
			rawPosition,
			markerId: marker?.id ?? null,
			pendingId: pending?.id ?? null,
			unfinishedId,
			markerUnknown: marker !== undefined && !marker.held,
			pendingUnknown: pending !== undefined && !pending.held,
			newestCountedPendingId,
			...(latest && {
				latestRecord: { id: latest.id, namedId: latest.namedId, held: latest.held, role: latest.role },
			}),
		};
	}
}
