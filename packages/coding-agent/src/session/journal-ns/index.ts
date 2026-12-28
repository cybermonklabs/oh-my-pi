/**
 * The journal namespace module's public contract (build plan Part D). Callers import only from here.
 */
export { createInitializedDirectory, type DirRole, type DomainStatus, inspectDirectory } from "./domain";
export { isRefusal, JournalNsUsageError, type NsRefusal, type Unknown } from "./errors";
export { type FamilyRef, type GateToken, gateCovers, resolveFamily, tryWithGates, withGatesRetrying } from "./gates";
export { type ClassifiedEntry, classifyEntry, classifyName, type EntryKind, isProtected, NS_DIR } from "./names";
export type { FileIdentity } from "./native";
export { type ByteProof, extendProof, PROOF_BLOCK_BYTES, proofOfBytes, proofOfFile, sameProof } from "./proof";
