import * as path from "node:path";
import type { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { FileSessionStorage, SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { HeldFileAdapter, type IndexedFileReads } from "./held-file-storage";
import type { ProbeRecord, WriteControl } from "./write-control";

/** Restore the exact original descriptor, including the absence of an own method. */
export function replaceProbeMethod<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): () => void {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	Object.defineProperty(target, key, {
		configurable: true,
		enumerable: descriptor?.enumerable ?? false,
		writable: true,
		value,
	});
	return () => {
		if (descriptor) Object.defineProperty(target, key, descriptor);
		else Reflect.deleteProperty(target, key);
	};
}

/**
 * The store instance a manager actually writes through. This fork's SessionManager has no storage
 * accessor, so observe the receiver of the real drain that SessionManager.flush issues.
 */
export async function captureManagerStorage(
	stores: ReadonlyArray<{ prototype: SessionStorage }>,
	manager: SessionManager,
): Promise<SessionStorage> {
	let captured: SessionStorage | undefined;
	const restores = stores.map(store => {
		const drain = store.prototype.drain;
		return replaceProbeMethod(store.prototype, "drain", function (this: SessionStorage) {
			captured ??= this;
			return drain.call(this);
		});
	});
	try {
		await manager.flush();
	} finally {
		for (const restore of restores.reverse()) restore();
	}
	if (!captured) throw new Error("Binary proof gap: SessionManager.flush never reached its storage drain");
	return captured;
}

export interface AcpFileInstrumentation {
	readonly adaptedWriters: number;
	readonly heldFullWrites: number;
	drain(): Promise<void>;
	restore(): void;
}

/** Keep ACP's actual manager and native store; defer only its selected session path. */
export async function instrumentAcpFiles(
	Base: typeof FileSessionStorage,
	Indexed: typeof IndexedSessionStorage,
	target: () => { storage: SessionStorage; file: string | undefined } | undefined,
	control: WriteControl,
	record: ProbeRecord,
): Promise<AcpFileInstrumentation> {
	const selected = target();
	if (!selected?.file || !(selected.storage instanceof Base))
		throw new Error("ACP file adapter requires the captured manager's native file storage and materialized path");
	const native = selected.storage;
	const storage: SessionStorage & IndexedFileReads = native;
	const adapter = new HeldFileAdapter(native, Indexed, control, [selected.file]);
	await adapter.indexed.initialize();
	const indexed = adapter.indexed;
	const restores: Array<() => void> = [];
	const methods: string[] = [];
	let adaptedWriters = 0;
	let heldFullWrites = 0;
	let restored = false;
	const matches = (file: string) => {
		const current = target();
		return (
			current?.storage === storage &&
			typeof current.file === "string" &&
			path.resolve(file) === path.resolve(current.file)
		);
	};
	const patch = <K extends keyof (SessionStorage & IndexedFileReads)>(
		key: K,
		value: (SessionStorage & IndexedFileReads)[K],
	) => {
		restores.push(replaceProbeMethod(storage, key, value));
		methods.push(key);
	};
	const observeFull = (file: string, body: string, form: string) => {
		if (body.includes(control.marker)) heldFullWrites++;
		if (form.includes("sync"))
			record("acp_file_sync_publication", {
				file,
				form,
				bytes: Buffer.byteLength(body),
				target: body.includes(control.marker),
				deferred: true,
			});
	};
	const openWriter = storage.openWriter;
	patch("openWriter", (file, options) => {
		if (!matches(file)) return openWriter.call(storage, file, options);
		adaptedWriters++;
		record("acp_file_writer_adapted", { file, omittedCapabilities: ["appendSync", "flushSync"] });
		return adapter.openWriter(file, options);
	});
	const writeTextSync = storage.writeTextSync;
	patch("writeTextSync", (file, body, options) => {
		if (!matches(file)) return writeTextSync.call(storage, file, body, options);
		observeFull(file, body, "full-sync");
		indexed.writeTextSync(file, body, options);
	});
	const writeLinesSync = native.writeLinesSync;
	patch("writeLinesSync", (file, lines, options) => {
		if (!matches(file)) return writeLinesSync.call(storage, file, lines, options);
		const body = Array.from(lines).join("");
		observeFull(file, body, "full-sync-lines");
		indexed.writeTextSync(file, body, options);
	});
	const writeText = storage.writeText;
	patch("writeText", (file, body) => {
		if (!matches(file)) return writeText.call(storage, file, body);
		observeFull(file, body, "full");
		return indexed.writeText(file, body);
	});
	const writeTextAtomic = storage.writeTextAtomic;
	patch("writeTextAtomic", (file, body, options) => {
		if (!matches(file)) return writeTextAtomic.call(storage, file, body, options);
		observeFull(file, body, "full-atomic");
		return adapter.writeTextAtomic(file, body, options);
	});
	const writeLinesAtomic = native.writeLinesAtomic;
	patch("writeLinesAtomic", (file, lines, options) => {
		if (!matches(file)) return writeLinesAtomic.call(storage, file, lines, options);
		const body = Array.from(lines).join("");
		observeFull(file, body, "full-atomic-lines");
		return adapter.writeTextAtomic(file, body, options);
	});
	const existsSync = storage.existsSync;
	patch("existsSync", file => (matches(file) ? indexed.existsSync(file) : existsSync.call(storage, file)));
	const exists = storage.exists;
	patch("exists", file => (matches(file) ? indexed.exists(file) : exists.call(storage, file)));
	const statSync = storage.statSync;
	patch("statSync", file => (matches(file) ? indexed.statSync(file) : statSync.call(storage, file)));
	const readText = storage.readText;
	patch("readText", file => (matches(file) ? indexed.readText(file) : readText.call(storage, file)));
	const readTextSlices = storage.readTextSlices;
	patch("readTextSlices", (file, prefix, suffix) =>
		matches(file) ? indexed.readTextSlices(file, prefix, suffix) : readTextSlices.call(storage, file, prefix, suffix),
	);
	const nativeReads = native as FileSessionStorage & IndexedFileReads;
	const indexedReads = indexed as IndexedSessionStorage & IndexedFileReads;
	const readTextFrom = nativeReads.readTextFrom;
	const indexedReadTextFrom = indexedReads.readTextFrom;
	if (readTextFrom && indexedReadTextFrom)
		patch("readTextFrom", (file, offset, maxBytes) =>
			matches(file)
				? indexedReadTextFrom.call(indexed, file, offset, maxBytes)
				: readTextFrom.call(native, file, offset, maxBytes),
		);
	const readChunks = nativeReads.readChunks;
	const indexedReadChunks = indexedReads.readChunks;
	if (readChunks && indexedReadChunks)
		patch("readChunks", (file, fromByte) =>
			matches(file) ? indexedReadChunks.call(indexed, file, fromByte) : readChunks.call(native, file, fromByte),
		);
	const updateSessionTitle = storage.updateSessionTitle;
	patch("updateSessionTitle", (file, title) =>
		matches(file) ? indexed.updateSessionTitle(file, title) : updateSessionTitle.call(storage, file, title),
	);
	const scanLines = native.scanLines;
	patch("scanLines", (file, visit) =>
		matches(file) ? indexed.scanLines(file, visit) : scanLines.call(storage, file, visit),
	);
	const unlink = storage.unlink;
	patch("unlink", file => (matches(file) ? indexed.unlink(file) : unlink.call(storage, file)));
	const rename = storage.rename;
	patch("rename", (source, destination) =>
		matches(source) || matches(destination)
			? indexed.rename(source, destination)
			: rename.call(storage, source, destination),
	);
	const deleteIf = native.deleteSessionWithArtifactsIf;
	patch("deleteSessionWithArtifactsIf", async (file, shouldDelete) => {
		const selected = matches(file);
		const deleted = await deleteIf.call(storage, file, shouldDelete);
		if (selected && deleted) await adapter.refresh([file]);
		return deleted;
	});
	const confirmWrites = (storage as SessionStorage).confirmWrites;
	patch("confirmWrites", file =>
		matches(file) ? indexed.confirmWrites(file) : (confirmWrites?.call(storage, file) ?? Promise.resolve()),
	);
	const existsConfirmedSync = (storage as SessionStorage).existsConfirmedSync;
	patch("existsConfirmedSync", file =>
		matches(file)
			? indexed.existsConfirmedSync(file)
			: (existsConfirmedSync?.call(storage, file) ?? existsSync.call(storage, file)),
	);
	patch("defersSyncPublish", true);
	const nativeDrain = storage.drain;
	const drain = async () => {
		await indexed.drain();
		await nativeDrain.call(storage);
	};
	patch("drain", drain);
	return {
		get adaptedWriters() {
			return adaptedWriters;
		},
		get heldFullWrites() {
			return heldFullWrites;
		},
		drain,
		restore() {
			if (restored) return;
			restored = true;
			for (const restore of restores.reverse()) restore();
			record("acp_file_descriptors_restored", { methods });
		},
	};
}
