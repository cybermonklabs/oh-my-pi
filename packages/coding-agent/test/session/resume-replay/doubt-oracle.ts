export interface ReplayEntity {
	type: string;
	text: string;
}

export interface ReplayMemoryQuery {
	scope?: string;
	documentId?: string;
	metadataOnly?: boolean;
	documentText?: boolean;
	documentEntities?: boolean;
	append?: { everyNTurns: number; options?: unknown };
	retain?: unknown;
	completing?: { pendingEntryId: string; lastEntryId: string };
	documentRequest?: { replace: boolean; parts: readonly string[]; entities: readonly ReplayEntity[]; before?: string };
}

export type ReplayDoubtCause =
	| "written-doubt"
	| "pending-doubt"
	| "accepted-doubt"
	| "unsettled-claims"
	| "refused-covered"
	| "request-before-union";

export interface ReplayDoubtSnapshot {
	claims: number;
	firstId: string | null;
	lastId: string | null;
	pending: { id: string; operation: string; claim: number; doubtful: boolean }[];
	retainedRefusals: string[];
	accepted: boolean;
	acceptedUnsure: boolean;
	acceptedDoubt: number;
	unsettled: number;
	refusedCovered: number;
	union: { id: string; claims: number } | null;
	replaceNext: boolean;
	openOperations: string[];
}

export interface ReplayDoubtAssessment {
	causes: ReplayDoubtCause[];
	claimStream: boolean;
	firstClaimId: string | null;
	unionId: string | null;
	claim: number | null;
}

interface Claim {
	id: string;
	operation: string;
	claim: number;
	doubtful: boolean;
	parts: string[];
	entities: ReplayEntity[];
}

interface DocumentHistory {
	claims: Claim[];
	ids: Set<string>;
	pending: Claim[];
	refused: Set<string>;
	retained: string[];
	filter: Uint8Array;
	accepted: boolean;
	acceptedUnsure: boolean;
	acceptedDoubt: number;
	unsettled: number;
	refusedCovered: number;
	union: { id: string; claims: number } | null;
	replaceNext: boolean;
	openOperations: string[];
}

export function replayObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function replayCodes(value: unknown): string {
	if (!Array.isArray(value) || !value.every(code => Number.isInteger(code) && code >= 0 && code <= 0xffff)) {
		throw new Error("invalid-replay-code-units");
	}
	let result = "";
	for (let at = 0; at < value.length; at += 8192) result += String.fromCharCode(...value.slice(at, at + 8192));
	return result;
}

function strings(value: unknown): string[] {
	if (!Array.isArray(value) || !value.every(part => typeof part === "string")) throw new Error("invalid-replay-parts");
	return value;
}

function entities(value: unknown): ReplayEntity[] {
	if (!Array.isArray(value)) throw new Error("invalid-replay-entities");
	return value.map(entity => {
		const item = replayObject(entity);
		if (typeof item?.type !== "string" || typeof item.text !== "string") throw new Error("invalid-replay-entity");
		return { type: item.type, text: item.text };
	});
}

function positions(value: string, bits: number): number[] {
	const digest = new Uint8Array(new Bun.CryptoHasher("sha256").update(value).digest());
	return Array.from({ length: 7 }, (_, index) => ((digest[2 * index]! << 8) | digest[2 * index + 1]!) % bits);
}

export function replayFilterContains(filter: string | Uint8Array, value: string, bits: number): boolean {
	const bytes = typeof filter === "string" ? Buffer.from(filter, "base64") : filter;
	if (bytes.length * 8 !== bits) throw new Error("invalid-replay-filter");
	return positions(value, bits).every(bit => (bytes[bit >>> 3]! & (1 << (bit & 7))) !== 0);
}

function newDocument(): DocumentHistory {
	return {
		claims: [],
		ids: new Set(),
		pending: [],
		refused: new Set(),
		retained: [],
		filter: new Uint8Array(4096),
		accepted: false,
		acceptedUnsure: false,
		acceptedDoubt: 0,
		unsettled: 0,
		refusedCovered: 0,
		union: null,
		replaceNext: false,
		openOperations: [],
	};
}

function touch(document: DocumentHistory, operation: string): void {
	const at = document.retained.indexOf(operation);
	if (at !== -1) document.retained.splice(at, 1);
	document.retained.push(operation);
	if (document.retained.length <= 16) return;
	const dropped = document.retained.shift()!;
	for (const bit of positions(dropped, 32768)) document.filter[bit >>> 3]! |= 1 << (bit & 7);
}

export class ReplayDoubtOracle {
	#scopes = new Map<string, Map<string, DocumentHistory>>();
	#retainBodies: boolean;

	constructor(options: { retainBodies?: boolean } = {}) {
		this.#retainBodies = options.retainBodies ?? true;
	}

	#document(scope: string, documentId: string): DocumentHistory {
		let documents = this.#scopes.get(scope);
		if (!documents) this.#scopes.set(scope, (documents = new Map()));
		let document = documents.get(documentId);
		if (!document) documents.set(documentId, (document = newDocument()));
		return document;
	}

	step(entry: unknown): void {
		const item = replayObject(entry);
		if (
			item?.type !== "custom" ||
			(item.customType !== "hindsight_append_pending" && item.customType !== "hindsight_append")
		)
			return;
		const data = replayObject(item.data);
		if (typeof item.id !== "string" || data?.version !== 1) throw new Error("invalid-replay-document-record");
		const scope = replayCodes(data.scopeCodes);
		const documentId = replayCodes(data.documentCodes);
		const document = this.#document(scope, documentId);
		if (item.customType === "hindsight_append_pending") {
			const operation = replayCodes(data.operationCodes);
			const parts = strings(data.parts);
			const ownEntities = entities(data.entities);
			const claim: Claim = {
				id: item.id,
				operation,
				claim: document.claims.length + 1,
				doubtful: replayFilterContains(document.filter, operation, 32768),
				parts: this.#retainBodies ? [...parts] : [],
				entities: this.#retainBodies ? ownEntities : [],
			};
			if (document.ids.has(item.id)) throw new Error("duplicate-replay-claim");
			document.ids.add(item.id);
			document.claims.push(claim);
			if (document.retained.includes(operation)) touch(document, operation);
			else document.pending.push(claim);
			return;
		}
		if (
			typeof data.refused !== "boolean" ||
			typeof data.replaceNext !== "boolean" ||
			!Array.isArray(data.openOperationCodes)
		) {
			throw new Error("invalid-replay-marker");
		}
		if ((data.entities === undefined) !== (data.entityClaims === undefined)) throw new Error("invalid-replay-union");
		if (data.entities !== undefined) {
			entities(data.entities);
			if (
				!Number.isSafeInteger(data.entityClaims) ||
				(data.entityClaims as number) < 0 ||
				(data.entityClaims as number) > document.claims.length
			) {
				throw new Error("invalid-replay-union-coverage");
			}
		}
		const operation = replayCodes(data.lastOperationCodes);
		const settled = document.pending.filter(claim => claim.operation === operation);
		document.pending = document.pending.filter(claim => claim.operation !== operation);
		const newest = settled.reduce((last, claim) => Math.max(last, claim.claim), 0);
		if (data.refused) {
			document.refused.add(operation);
			touch(document, operation);
			if (settled.length === 0) {
				document.refusedCovered = Math.max(document.refusedCovered, document.claims.length);
				if (document.accepted) document.acceptedUnsure = true;
			} else if (document.union && newest <= document.union.claims) {
				document.refusedCovered = Math.max(document.refusedCovered, newest);
			}
		} else if (settled.length > 0) {
			if (settled.some(claim => !claim.doubtful)) document.acceptedUnsure = false;
			else if (!document.accepted) document.acceptedUnsure = true;
			document.accepted = true;
			if (data.entities === undefined && newest > (document.union?.claims ?? 0))
				document.unsettled = Math.max(document.unsettled, newest);
		}
		if (typeof data.entityClaims === "number" && (!document.union || data.entityClaims >= document.union.claims)) {
			document.union = { id: item.id, claims: data.entityClaims };
			if (document.unsettled <= data.entityClaims) document.unsettled = 0;
			if (document.refusedCovered <= data.entityClaims) document.refusedCovered = 0;
			if (document.acceptedDoubt < data.entityClaims) document.acceptedDoubt = 0;
		}
		if (!data.refused) {
			for (const claim of settled)
				if (claim.doubtful) document.acceptedDoubt = Math.max(document.acceptedDoubt, claim.claim);
		}
		document.replaceNext = data.replaceNext;
		document.openOperations = data.openOperationCodes.map(replayCodes);
	}

	snapshot(scope: string, documentId: string): ReplayDoubtSnapshot {
		const document = this.#document(scope, documentId);
		return {
			claims: document.claims.length,
			firstId: document.claims[0]?.id ?? null,
			lastId: document.claims.at(-1)?.id ?? null,
			pending: document.pending.map(({ id, operation, claim, doubtful }) => ({ id, operation, claim, doubtful })),
			retainedRefusals: [...document.retained],
			accepted: document.accepted,
			acceptedUnsure: document.acceptedUnsure,
			acceptedDoubt: document.acceptedDoubt,
			unsettled: document.unsettled,
			refusedCovered: document.refusedCovered,
			union: document.union && { ...document.union },
			replaceNext: document.replaceNext,
			openOperations: [...document.openOperations],
		};
	}

	assess(query: ReplayMemoryQuery): ReplayDoubtAssessment {
		if (query.scope === undefined || query.documentId === undefined)
			return { causes: [], claimStream: false, firstClaimId: null, unionId: null, claim: null };
		const document = this.#document(query.scope, query.documentId);
		const causes: ReplayDoubtCause[] = [];
		const sure = document.pending.some(claim => !claim.doubtful) || (document.accepted && !document.acceptedUnsure);
		if (!sure && (document.pending.some(claim => claim.doubtful) || document.acceptedUnsure))
			causes.push("written-doubt");
		const before = query.documentRequest?.before;
		const boundedClaim =
			before === undefined
				? document.claims.length + 1
				: (document.pending.find(claim => claim.id === before)?.claim ??
					(document.claims.at(-1)?.id === before ? document.claims.length : null));
		const replace =
			query.documentText === true && (query.documentRequest?.replace ?? true) && document.claims.length > 0;
		if (query.documentEntities && !replace && document.claims.length > 0) {
			if (document.unsettled > 0) causes.push("unsettled-claims");
			if (document.refusedCovered > 0) causes.push("refused-covered");
			if (document.pending.some(claim => claim.doubtful)) causes.push("pending-doubt");
			if (document.acceptedDoubt > 0) causes.push("accepted-doubt");
			if (boundedClaim === null || (document.union?.claims ?? 0) >= boundedClaim)
				causes.push("request-before-union");
		}
		return {
			causes,
			claimStream: replace || causes.includes("refused-covered") || causes.includes("request-before-union"),
			firstClaimId: document.claims[0]?.id ?? null,
			unionId: document.union?.id ?? null,
			claim: boundedClaim,
		};
	}

	request(query: ReplayMemoryQuery): { written: boolean; text: string; entities: ReplayEntity[]; claim: number } {
		if (!this.#retainBodies) throw new Error("replay-request-bodies-not-retained");
		if (query.scope === undefined || query.documentId === undefined) throw new Error("missing-replay-document-query");
		const document = this.#document(query.scope, query.documentId);
		const before = query.documentRequest?.before;
		const index =
			before === undefined ? document.claims.length : document.claims.findIndex(claim => claim.id === before);
		if (index < 0) throw new Error("unknown-replay-request-claim");
		const kept = document.claims.slice(0, index).filter(claim => !document.refused.has(claim.operation));
		const request = query.documentRequest;
		const text =
			request?.replace === false
				? request.parts.join("")
				: [...kept.map(claim => claim.parts.join("")), request?.parts.join("") ?? ""]
						.filter(part => part !== "")
						.join("\n\n");
		const unique = new Map<string, ReplayEntity>();
		for (const entity of [...kept.flatMap(claim => claim.entities), ...(request?.entities ?? [])]) {
			const key = JSON.stringify([entity.type, entity.text]);
			if (!unique.has(key)) unique.set(key, { ...entity });
		}
		return {
			written: document.claims.some(claim => !document.refused.has(claim.operation)),
			text,
			entities: [...unique.values()],
			claim: index + 1,
		};
	}
}
