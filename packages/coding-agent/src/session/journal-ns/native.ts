/**
 * The native layer the module stands on (`crates/pi-natives/src/journal_ns/`), behind one typed interface so tests can
 * count or fail a primitive: a gate whose lock call is counted, a gate primitive that reports `ENOLCK`, a metadata
 * read whose bytes are counted.
 */
import * as fs from "node:fs";
import {
	NsDirectory,
	type NsIdentity,
	NsLease,
	nsIdentity,
	nsRenameNoReplace,
	nsReservationAnchor,
	type NsReservationAnchor,
} from "@oh-my-pi/pi-natives";

/** A physical object's identity: device and inode on Unix, volume and file ID on Windows, as decimal strings. */
export interface FileIdentity {
	readonly volume: string;
	readonly fileId: string;
}

/** A directory opened by handle; its identity comes from the handle. */
export interface NsDirectoryHandle extends FileIdentity {
	/** `true` = acquired, `false` = contention; throws with `code` ENOLCK/EOPNOTSUPP/EACCES when unavailable. */
	tryLockGate(): boolean;
	unlockGate(): void;
	close(): void;
}

/** A long lease on an existing record file. */
export interface NsLeaseHandle extends FileIdentity {
	tryLock(): boolean;
	unlock(): void;
	close(): void;
}

export interface JournalNsNative {
	/** Open `path` following symlinks in every component; throws with `code` ENOENT, ENOTDIR, EACCES, …. */
	openDirectory(path: string): NsDirectoryHandle;
	/** Identity of `path`; `follow = false` reports a final symlink itself; `null` when nothing is there. */
	identity(path: string, follow: boolean): NsIdentity | null;
	/** Never replaces; throws with `code` EEXIST, EXDEV, ENOTSUP. */
	renameNoReplace(from: string, to: string): void;
	/** A hard link from a sealed stage, the publication fallback; never replaces (`EEXIST`). */
	link(from: string, to: string): void;
	/** Open an existing record without creating it or following a final symlink. */
	openLease(path: string, windowsKey: string): NsLeaseHandle;
	probeLease(path: string, windowsKey: string): "held" | "free" | "absent";
	reservationAnchor(): NsReservationAnchor;
	/** `lstat` of a test reservation anchor (the Bun test runtime's override path only); `undefined` when absent. */
	anchorStat(path: string): fs.Stats | undefined;
	/** A positioned read of the module's own metadata (the allocation log), as `fs.readSync`. */
	readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
}

export const defaultJournalNsNative: JournalNsNative = {
	openDirectory: path => NsDirectory.open(path),
	identity: (path, follow) => nsIdentity(path, follow),
	renameNoReplace: (from, to) => nsRenameNoReplace(from, to),
	link: (from, to) => fs.linkSync(from, to),
	openLease: (path, windowsKey) => NsLease.openExisting(path, windowsKey),
	probeLease: (path, windowsKey) => NsLease.probe(path, windowsKey),
	reservationAnchor: () => nsReservationAnchor(),
	anchorStat: path => fs.lstatSync(path, { throwIfNoEntry: false }),
	readSync: (fd, buffer, offset, length, position) => fs.readSync(fd, buffer, offset, length, position),
};

let current: JournalNsNative = defaultJournalNsNative;

/** The native layer every module primitive calls. */
export function journalNsNative(): JournalNsNative {
	return current;
}

/**
 * Tests only: replace some primitives (each override may call `defaultJournalNsNative`); `undefined` restores the
 * real layer.
 */
export function __setJournalNsNativeForTests(overrides: Partial<JournalNsNative> | undefined): void {
	current = overrides ? { ...defaultJournalNsNative, ...overrides } : defaultJournalNsNative;
}
