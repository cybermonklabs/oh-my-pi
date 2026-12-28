/**
 * The journal namespace module's public contract (build plan Part D). Callers import only from here.
 */
export { isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
export { type ClassifiedEntry, classifyEntry, classifyName, type EntryKind, isProtected, NS_DIR } from "./names";
export { type ByteProof, extendProof, PROOF_BLOCK_BYTES, proofOfBytes, proofOfFile, sameProof } from "./proof";
