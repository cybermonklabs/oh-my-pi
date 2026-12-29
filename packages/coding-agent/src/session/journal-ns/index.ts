/**
 * The journal namespace module's public contract (build plan Part D). Callers import only from here.
 */
export { admitBackupRecovery, recordBackupRecovery } from "./backup";
export {
	type BindingReceipt,
	type BindingResolution,
	type DecisionExpectation,
	resolveBinding,
	updateBindingDecision,
} from "./decision";
export type { RetireRecord } from "./decision-record";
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
export { type InitReport, initializeExistingDirectory, registerFirstInstallation } from "./init";
export { type LiveEntry, probeLiveEntries } from "./live";
export { checkLocalRootUnit, copyLocalRootUnit } from "./local-root";
export { type MoveHooks, type MoveSettlement, moveOwnedNoReplace } from "./move";
export {
	type ClassifiedEntry,
	classifyEntry,
	classifyName,
	type EntryKind,
	isProtected,
	LOCAL_ROOT_FOLDER,
	NS_DIR,
} from "./names";
export type { FileIdentity } from "./native";
export { admitOrdinaryOutput, commitOrdinaryOutput, type OutputAdmission } from "./output";
export { type ByteProof, extendProof, PROOF_BLOCK_BYTES, proofOfBytes, proofOfFile, sameProof } from "./proof";
export {
	type BackupCandidate,
	type PublishIntent,
	type PublishReceipt,
	publishAbsent,
	type RecoverExpectation,
	recoverPublishReceipt,
} from "./publish";
export {
	acquireOfflineMigration,
	type IdReservation,
	type OfflineMigration,
	probeSessionId,
	reserveSessionId,
} from "./reservation";
export { type DeleteSelection, type RetireReason, removeLifecycleMark, retireOwned, selectForDelete } from "./retire";
export { publishSpend, retireSpend, type SpendOutcome } from "./spend";
export {
	createStage,
	reapAbandonedStages,
	releaseStage,
	type SealedStage,
	type StageHandle,
	sealStage,
	sealStageSync,
} from "./stage";
export {
	acquirePreparedBinding,
	appendOwned,
	bindWriter,
	handOverWriter,
	type JournalSnapshot,
	type PreparedBinding,
	prepareWriterBinding,
	releaseWriter,
	replaceOwned,
	snapshot,
	snapshotReadOnly,
	updateTitleOwned,
	type WriterBinding,
} from "./writer";
export { resolveTreeIntents, withGatesResolving } from "./tree/file-store";
export {
	admitProducer,
	beginTreeOperation,
	certifyTreeSpend,
	checkCoverage,
	classifySlotScope,
	commitJournalMutation,
	forkTree,
	placeOrPay,
	readSettledFrontier,
	readTreeScope,
	rebindProducer,
	recordObservation,
	reserveCapture,
	resolveTreeBinding,
	retainFrontier,
	retargetTree,
	retireMark,
	sealSourceScope,
	settleProducer,
	treeStoreFor,
} from "./tree/ops";
export {
	type CaptureReservation,
	type CoverageResult,
	type LegacyCause,
	type MutationReceipt,
	type Obligation,
	type PaymentReceipt,
	type ProducerCapability,
	type ProducerRecord,
	type ProducerScope,
	type RetainedRef,
	type ScopeCertificate,
	type ScopeChainEntry,
	type SlotScope,
	type SourceScope,
	type StoreNamespace,
	TREE_TOKEN_FIELD,
	type TreeBinding,
	type TreeRecord,
	type TreeSpend,
	type TreeStore,
} from "./tree/types";
