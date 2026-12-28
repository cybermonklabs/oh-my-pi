/**
 * Part 2 types the writers name before the tree ledger exists (Part D, D.7 and D.11). The tree ledger commit holds
 * the complete set.
 */
import type { ByteProof } from "../proof";

/** One entry per enclosing scope the producer was admitted into, innermost first; equal to the child's chain at admission. */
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

/** The L4 receipt of a journal mutation; on file storage, `appendOwned`'s. */
export interface MutationReceipt {
	readonly __brand: "MutationReceipt";
	readonly key: string;
	readonly incarnation: string;
	readonly mutationId: string;
	readonly predecessor: ByteProof;
	readonly committed: ByteProof;
	readonly recordBoundary: number;
}
