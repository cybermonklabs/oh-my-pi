/**
 * The journal namespace module's public contract (build plan Part D). Callers import only from here.
 */
export { createInitializedDirectory, type DirRole, type DomainStatus, inspectDirectory } from "./domain";
export { isRefusal, JournalNsUsageError, type NsRefusal, type Unknown } from "./errors";
export {
	type DirectoryRef,
	type FamilyRef,
	type GateTarget,
	type GateToken,
	gateCovers,
	resolveDirectory,
	resolveFamily,
	tryWithGates,
	withGatesRetrying,
} from "./gates";
export { type ClassifiedEntry, classifyEntry, classifyName, type EntryKind, isProtected, NS_DIR } from "./names";
export type { FileIdentity } from "./native";
export { type ByteProof, extendProof, PROOF_BLOCK_BYTES, proofOfBytes, proofOfFile, sameProof } from "./proof";
export {
	acquireOfflineMigration,
	type IdReservation,
	type OfflineMigration,
	probeSessionId,
	reserveSessionId,
} from "./reservation";
export {
	createStage,
	reapAbandonedStages,
	releaseStage,
	type SealedStage,
	type StageHandle,
	sealStage,
	sealStageSync,
} from "./stage";
