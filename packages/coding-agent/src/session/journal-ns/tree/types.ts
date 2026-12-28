/**
 * The tree ledger's records (design Part 2: I, L, L1, L4, C, C1, E; build plan Part D.11). A tree is a store
 * namespace, an opaque tree ID and a current root binding; its `TreeRecord` says what the tree owes, who may still
 * write into it and which immutable bytes each obligation keeps.
 */
import type { Unknown } from "../errors";
import type { ByteProof } from "../proof";

/** The store a tree lives in: the actual namespace, never a client object or a path spelling (design I). */
export type StoreNamespace =
	| { readonly kind: "file"; readonly dir: { readonly volume: string; readonly fileId: string } }
	| { readonly kind: "memory"; readonly map: object }
	| {
			readonly kind: "sqlite" | "postgres" | "mysql";
			readonly database: string;
			readonly schema?: string;
			readonly table: string;
	  }
	| { readonly kind: "redis"; readonly database: string; readonly prefix: string };

/** An opaque handle on one store's tree ledger; the adapters behind it are internal. */
export interface TreeStore {
	readonly namespace: StoreNamespace;
}

/** The header field the manager writes on new roots and preserves on rewrite (L). */
export const TREE_TOKEN_FIELD = "treeId";

export type LegacyCause =
	| { readonly kind: "no-mark" }
	| {
			readonly kind: "uncopied-mark";
			readonly markPath: string;
			readonly sourcePath?: string;
			readonly cause?: string;
			readonly copyId?: string;
	  }
	| { readonly kind: "process-hold-lost" }
	| { readonly kind: "empty-occupant"; readonly path: string };

export interface RetainedRef {
	readonly objectId: string;
	readonly originKey: string;
	readonly incarnation: string;
	readonly recordBoundary: number;
	readonly proof: ByteProof;
}

export interface SourceScope {
	readonly scopeId: string;
	readonly source: {
		readonly namespace: StoreNamespace;
		readonly rootKey: string;
		readonly prefixes: readonly string[];
		readonly exactKeys: readonly string[];
	};
	readonly operationId: string;
	readonly epoch: number;
	readonly state: "open" | "sealed" | "unreadable" | "legacy-unknown";
}

export type ProducerState = "admitted" | "rebinding" | "rebound" | "settled" | "cancelled" | "revoked";

export interface ProducerRecord {
	readonly producerId: string;
	readonly childKey: string;
	readonly epoch: number;
	readonly capabilityId: string;
	/** Enclosing root keys, innermost first: the declared ancestor association. */
	readonly chain: readonly string[];
	readonly state: ProducerState;
	readonly frontier?: RetainedRef;
	/** For "rebinding": the preparing move's operation ID and the producer's source child key. */
	readonly operationId?: string;
	readonly fromChildKey?: string;
}

export interface PaymentReceipt {
	readonly targetKey: string;
	readonly targetIncarnation: string;
	readonly coverage: ByteProof;
	readonly treeRevision: number;
}

export interface Obligation {
	readonly obligationId: string;
	readonly originSlot: string;
	readonly sourceKey: string;
	readonly sourceIncarnation?: string;
	readonly frontier?: RetainedRef;
	readonly destinationRoute: string;
	readonly ancestors: readonly string[];
	readonly status: "pending" | "blocked" | "divergent" | "paid";
	readonly paidBy?: PaymentReceipt;
	readonly cause?: string;
	readonly retainedPaths: readonly string[];
	/** The placement's producer ID once admitted; recovery re-admits with it (L1.1 lost acknowledgement). */
	readonly producerId?: string;
}

export type TreeOperationKind = "copy" | "carry" | "fork" | "move" | "restore" | "unpack";

export interface TreeRecord {
	readonly format: "omp-tree/1";
	readonly treeId: string;
	readonly revision: number;
	readonly root: { readonly key: string; readonly incarnation: string; readonly bindingRevision: number };
	readonly redirects: readonly { readonly fromKey: string; readonly toKey: string; readonly moveId: string }[];
	readonly legacy: { readonly state: "none" | "legacy-unknown"; readonly causes: readonly LegacyCause[] };
	readonly epochs: readonly { readonly epoch: number; readonly state: "open" | "sealed"; readonly rootKey: string }[];
	readonly scopes: readonly SourceScope[];
	readonly producers: readonly ProducerRecord[];
	readonly obligations: readonly Obligation[];
	readonly operations: readonly {
		readonly operationId: string;
		readonly kind: TreeOperationKind;
		readonly state: "pending" | "settled" | "refused";
	}[];
}

export interface TreeBinding {
	readonly store: TreeStore;
	readonly rootKey: string;
	readonly record: TreeRecord;
}

export interface ScopeCertificate {
	readonly kind: "certified";
	readonly treeRevision: number;
	readonly members: readonly {
		readonly key: string;
		readonly form: "live" | "archive";
		readonly sessionId?: string;
	}[];
	readonly unreadable: readonly string[];
}

/** One entry per enclosing scope the producer was admitted into, innermost first; the child's chain at admission. */
export interface ProducerScope {
	readonly treeId: string;
	readonly rootKey: string;
	readonly epoch: number;
	readonly revision: number;
}

export interface ProducerCapability {
	readonly __brand: "ProducerCapability";
	readonly producerId: string;
	readonly capabilityId: string;
	readonly childKey: string;
	readonly scopes: readonly ProducerScope[];
}

export interface CaptureReservation {
	readonly __brand: "CaptureReservation";
	readonly sourceKey: string;
	readonly incarnation: string;
	readonly version: ByteProof;
}

/** The storage-produced L4 witness of one committed mutation (D.7, D.11). */
export interface MutationReceipt {
	readonly __brand: "MutationReceipt";
	readonly key: string;
	readonly incarnation: string;
	readonly mutationId: string;
	readonly predecessor: ByteProof;
	readonly committed: ByteProof;
	readonly recordBoundary: number;
}

export type CoverageResult =
	| { readonly kind: "covered"; readonly proof: PaymentReceipt }
	| { readonly kind: "short"; readonly missingFromRecord: number }
	| { readonly kind: "divergent"; readonly reason: string }
	| Unknown;

export type TreeSpend =
	| {
			readonly kind: "exact";
			readonly total: number;
			readonly treeRevision: number;
			readonly journals: readonly { readonly key: string; readonly cost: number }[];
	  }
	| { readonly kind: "partial"; readonly subtotal: number; readonly missing: readonly string[] }
	| { readonly kind: "unknown"; readonly missing: readonly string[] };

/** An enclosing scope of a target, innermost first; `treeId` absent: the root has no record yet. */
export interface ScopeChainEntry {
	readonly rootKey: string;
	readonly treeId?: string;
}

/**
 * Whether a slot is a managed child (D.6): decided from the physical route (file) or the exact key spelling (keyed).
 * The chain is a candidate list only; authority comes from the tree records' declared producer entries.
 */
export type SlotScope =
	| { readonly kind: "standalone" }
	| {
			readonly kind: "managed-child";
			readonly childKey: string;
			readonly store: TreeStore;
			readonly chain: readonly ScopeChainEntry[];
	  };

/**
 * The capability state the module writes into a child slot: its decision record on file, its receipt row or key on
 * keyed stores. The append path reads it in its own commit (L1.4).
 */
export interface CapabilityState {
	readonly producerId: string;
	readonly capabilityId: string;
	readonly state: ProducerState | "sealed-epoch";
	/** For "rebinding": the move that prepared it. */
	readonly operationId?: string;
}
