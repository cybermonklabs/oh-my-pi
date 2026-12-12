import * as fs from "node:fs";
import { isEnoent, isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";
import { isPermissionDeniedError, writeFileWithFallback } from "../tools/file-write-fallback";
import {
	beginPendingDiskWrite,
	endPendingDiskWrite,
	FileChangeType,
	getActiveOrPendingClient,
	getOrCreateClient,
	notifyWorkspaceWatchedFiles,
	reconcileOpenFilesFromDisk,
	sendRequest,
} from "./client";
import { isBiomeServer } from "./clients";
import { getConfig, getServersForFile } from "./config";
import {
	captureDiagnosticVersions,
	captureOpenFileVersions,
	DIAGNOSTICS_PIPELINE_GRACE_MS,
	deferredDiagnosticsWaitMs,
	formatContent,
	getDiagnosticsForFile,
	INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	limitDiagnosticMessages,
	type ServerVersionMap,
	unreportedSummary,
} from "./diagnostics";
import { type FileDiagnosticsResult, FileFormatResult } from "@oh-my-pi/pi-tui/tools/lsp";
import { notifyFileSaved, splitServers, syncFileContent } from "./servers";
import type { LspClient, ServerConfig } from "./types";
import type { LspSession } from "./session";
import { summarizeDiagnosticMessages } from "./utils";

const TSSERVER_REQUEST_COMMAND = "typescript.tsserverRequest";

function supportsTsserverRequest(capabilities: unknown): boolean {
	if (!isRecord(capabilities)) return false;
	const executeCommandProvider = capabilities.executeCommandProvider;
	if (!isRecord(executeCommandProvider)) return false;
	const commands = executeCommandProvider.commands;
	return Array.isArray(commands) && commands.includes(TSSERVER_REQUEST_COMMAND);
}

/**
 * Force tsserver to observe a created path before `didOpen` can pin a cached
 * missing-module resolution. The advertised command is specific to
 * typescript-language-server; every other server proceeds without a barrier.
 */
async function reloadTypeScriptProjectsAfterCreate(
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	{ createMissing = true }: { createMissing?: boolean } = {},
): Promise<void> {
	await Promise.all(
		servers.map(async ([, serverConfig]) => {
			let client: LspClient | undefined;
			try {
				client = createMissing
					? await getOrCreateClient(serverConfig, cwd, undefined, signal)
					: await getActiveOrPendingClient(serverConfig, cwd, signal);
			} catch {
				signal?.throwIfAborted();
				return;
			}
			if (!client) return;
			if (!supportsTsserverRequest(client.serverCapabilities)) return;
			const response = await sendRequest(
				client,
				"workspace/executeCommand",
				{
					command: TSSERVER_REQUEST_COMMAND,
					arguments: [
						"reloadProjects",
						{},
						{ executionTarget: 0, expectsResult: true, isAsync: false, lowPriority: false },
					],
				},
				signal,
			);
			if (isRecord(response) && response.success === false) {
				throw new Error("typescript-language-server rejected reloadProjects after a file create");
			}
		}),
	);
}

/** Options for creating the LSP writethrough callback */
export interface WritethroughOptions {
	/** Whether to format the file using LSP after writing */
	enableFormat?: boolean;
	/** Whether to get LSP diagnostics after writing */
	enableDiagnostics?: boolean;
	/** Called when diagnostics arrive after the main timeout. */
	onDeferredDiagnostics?: (diagnostics: FileDiagnosticsResult) => void;
	/** Signal to cancel a pending deferred diagnostics fetch. */
	deferredSignal?: AbortSignal;
	/** Transform diagnostics before surfacing them after a successful fetch. */
	transformDiagnostics?: (absPath: string, result: FileDiagnosticsResult) => FileDiagnosticsResult;
	/** `lsp.requestTimeout` in seconds; raises the late-diagnostics wait for slow (cold-starting) servers. */
	requestTimeoutSec?: number;
	lspSession?: LspSession;
}

/** Internal resolved form of {@link WritethroughOptions} that the writethrough machinery operates on. */
type ResolvedWritethroughOptions = {
	enableFormat: boolean;
	enableDiagnostics: boolean;
	transformDiagnostics?: (absPath: string, result: FileDiagnosticsResult) => FileDiagnosticsResult;
	/** Per-server wait budget (ms) for diagnostics delivered late through the deferred channel. */
	deferredWaitMs: number;
	lspSession?: LspSession;
};

/** Per-file deferred LSP diagnostics wiring for {@link WritethroughCallback}. */
export type WritethroughDeferredHandle = {
	onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => void;
	signal: AbortSignal;
	finalize: (pending: boolean) => void;
};

export interface WritethroughResult {
	diagnostics?: FileDiagnosticsResult;
	finalContent: string;
	/** A formatter-only placeholder must not cancel a handed-off fetch. */
	diagnosticsDeferred?: boolean;
}

/** Callback type for the LSP writethrough */
export type WritethroughCallback = (
	dst: string,
	content: string,
	signal?: AbortSignal,
	file?: BunFile,
	batch?: LspWritethroughBatchRequest,
	getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
) => Promise<WritethroughResult>;

/** No-op writethrough callback */
export async function writethroughNoop(
	dst: string,
	content: string,
	_signal?: AbortSignal,
	file?: BunFile,
	_batch?: LspWritethroughBatchRequest,
	_getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
): Promise<WritethroughResult> {
	await writeFileWithFallback(dst, content, file);
	return { finalContent: content };
}

interface PendingWritethrough {
	dst: string;
	file?: BunFile;
	changeType: FileChangeType;
	/**
	 * The bytes this entry committed. The flush prefers a fresh read of `dst` so
	 * post-processing sees whatever else in the batch touched the file, and falls
	 * back to these when that read is denied.
	 */
	content: string;
}

interface RunLspWritethroughOptions {
	contentAlreadyWritten?: boolean;
}

interface LspWritethroughBatchRequest {
	id: string;
	flush: boolean;
}

interface LspWritethroughBatchState {
	entries: Map<string, PendingWritethrough>;
	options: ResolvedWritethroughOptions;
}

const writethroughBatches = new Map<string, LspWritethroughBatchState>();

function getOrCreateWritethroughBatch(id: string, options: ResolvedWritethroughOptions): LspWritethroughBatchState {
	const existing = writethroughBatches.get(id);
	if (existing) {
		existing.options.enableFormat ||= options.enableFormat;
		existing.options.enableDiagnostics ||= options.enableDiagnostics;
		existing.options.transformDiagnostics ??= options.transformDiagnostics;
		existing.options.deferredWaitMs = Math.max(existing.options.deferredWaitMs, options.deferredWaitMs);
		return existing;
	}
	const batch: LspWritethroughBatchState = {
		entries: new Map<string, PendingWritethrough>(),
		options: { ...options },
	};
	writethroughBatches.set(id, batch);
	return batch;
}

export async function flushLspWritethroughBatch(
	id: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<FileDiagnosticsResult | undefined> {
	const state = writethroughBatches.get(id);
	if (!state) {
		return undefined;
	}
	writethroughBatches.delete(id);
	return (await flushWritethroughBatch(Array.from(state.entries.values()), "", cwd, state.options, signal))
		.diagnostics;
}

function mergeDiagnostics(
	results: Array<FileDiagnosticsResult | undefined>,
	options: ResolvedWritethroughOptions,
): FileDiagnosticsResult | undefined {
	const messages: string[] = [];
	const servers = new Set<string>();
	let hasResults = false;
	let hasFormatter = false;
	let formatted = false;
	let hasFailed = false;
	let hasUnsupported = false;
	const unreported = new Set<string>();
	const incomplete: NonNullable<FileDiagnosticsResult["incomplete"]> = [];

	for (const result of results) {
		if (!result) continue;
		hasResults = true;
		if (result.server) {
			for (const server of result.server.split(",")) {
				const trimmed = server.trim();
				if (trimmed) {
					servers.add(trimmed);
				}
			}
		}
		if (result.messages.length > 0) {
			messages.push(...result.messages);
		}
		for (const server of result.unreported ?? []) unreported.add(server);
		incomplete.push(...(result.incomplete ?? []));
		if (result.formatter !== undefined) {
			hasFormatter = true;
			if (result.formatter === FileFormatResult.FORMATTED) {
				formatted = true;
			} else if (result.formatter === FileFormatResult.FAILED) {
				hasFailed = true;
			} else if (result.formatter === FileFormatResult.UNSUPPORTED) {
				hasUnsupported = true;
			}
		}
	}

	if (!hasResults && !hasFormatter) {
		return undefined;
	}

	let summary = options.enableDiagnostics ? "no issues" : "OK";
	let errored = false;
	let limitedMessages = messages;
	if (messages.length > 0) {
		const summaryInfo = summarizeDiagnosticMessages(messages);
		summary = summaryInfo.summary;
		errored = summaryInfo.errored;
		limitedMessages = limitDiagnosticMessages(messages);
	}
	if (unreported.size > 0 || incomplete.length > 0) {
		summary = unreportedSummary(Array.from(unreported), messages.length > 0 ? summary : undefined, incomplete);
	}
	// Priority: FAILED > FORMATTED > UNCHANGED > UNSUPPORTED
	const formatter = hasFormatter
		? hasFailed
			? FileFormatResult.FAILED
			: formatted
				? FileFormatResult.FORMATTED
				: hasUnsupported && !formatted
					? FileFormatResult.UNSUPPORTED
					: FileFormatResult.UNCHANGED
		: undefined;

	return {
		server: servers.size > 0 ? Array.from(servers).join(", ") : undefined,
		messages: limitedMessages,
		summary,
		errored,
		unreported: unreported.size > 0 ? Array.from(unreported) : undefined,
		incomplete: incomplete.length > 0 ? incomplete : undefined,
		formatter,
	};
}

async function scheduleDeferredDiagnosticsFetch(args: {
	dst: string;
	cwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	waitMs: number;
	signal: AbortSignal;
	callback: (diagnostics: FileDiagnosticsResult) => void;
	lspSession?: LspSession;
}): Promise<void> {
	try {
		const deferredTimeout = AbortSignal.timeout(Math.max(25_000, args.waitMs + DIAGNOSTICS_PIPELINE_GRACE_MS));
		const combined = AbortSignal.any([args.signal, deferredTimeout]);
		const diagnostics = await getDiagnosticsForFile(args.dst, args.cwd, args.servers, {
			lspSession: args.lspSession,
			signal: combined,
			minVersions: args.minVersions,
			expectedDocumentVersions: args.expectedDocumentVersions,
			timeoutMs: args.waitMs,
		});
		if (diagnostics === undefined) return;
		args.callback(diagnostics);
	} catch {
		// getDiagnosticsForFile retains each selected server's failure outcome.
	}
}

/**
 * Fetch post-write diagnostics without making the edit/write block on a slow
 * language server.
 *
 * Blocks inline only briefly ({@link INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS}) for a
 * fresh result. Freshness is enforced by the pre-edit `minVersions` baseline:
 * exact document-version matches return immediately, and unversioned/mismatched
 * publishes must settle with no newer publish before inline acceptance. If
 * nothing fresh arrives in the inline window and a deferred
 * channel is available, the in-flight fetch is handed off to deliver late via
 * `onDeferredDiagnostics`, and the fetch result records that handoff so the
 * tool result can return promptly. Without a deferred channel, it blocks for
 * the standard budget and returns diagnostics inline.
 */
async function fetchDiagnosticsWithDeferral(args: {
	dst: string;
	cwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	transformDiagnostics?: ResolvedWritethroughOptions["transformDiagnostics"];
	deferredWaitMs: number;
	deferred?: { onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => void; signal: AbortSignal };
	signal?: AbortSignal;
	lspSession?: LspSession;
}): Promise<{ diagnostics?: FileDiagnosticsResult; deferred: boolean }> {
	const {
		dst,
		cwd,
		servers,
		minVersions,
		expectedDocumentVersions,
		transformDiagnostics,
		deferredWaitMs,
		deferred,
		signal,
	} = args;
	const apply = (diagnostics: FileDiagnosticsResult | undefined) =>
		diagnostics && transformDiagnostics ? transformDiagnostics(dst, diagnostics) : diagnostics;
	if (!deferred) {
		const diagnostics = await getDiagnosticsForFile(dst, cwd, servers, {
			signal,
			minVersions,
			expectedDocumentVersions,
			lspSession: args.lspSession,
		});
		return { diagnostics: apply(diagnostics), deferred: false };
	}

	// The tool signal continues to own its deferred native work. Each server's
	// pipeline supplies the deadline, and the session owns orderly teardown.
	const fetchPromise = getDiagnosticsForFile(dst, cwd, servers, {
		signal: signal ? AbortSignal.any([signal, deferred.signal]) : deferred.signal,
		minVersions,
		expectedDocumentVersions,
		timeoutMs: deferredWaitMs,
		lspSession: args.lspSession,
	});
	const INLINE_TIMEOUT = Symbol("inline-diagnostics-timeout");
	const raced = await Promise.race([
		fetchPromise,
		Bun.sleep(INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS).then(() => INLINE_TIMEOUT),
	]);
	if (raced !== INLINE_TIMEOUT) {
		return { diagnostics: apply(raced as FileDiagnosticsResult | undefined), deferred: false };
	}
	// Incomplete-only and cancelled results belong to the affected deferred
	// channel too. The coordinator checks freshness before touching the ledger.
	void fetchPromise
		.then(diagnostics => {
			if (diagnostics) deferred.onDeferredDiagnostics(diagnostics);
		})
		.catch(() => {});
	return { deferred: true };
}

async function runLspWritethrough(
	dst: string,
	content: string,
	cwd: string,
	options: ResolvedWritethroughOptions,
	changeType: FileChangeType,
	signal?: AbortSignal,
	file?: BunFile,
	deferred?: {
		onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => void;
		signal: AbortSignal;
	},
	runOptions?: RunLspWritethroughOptions,
): Promise<WritethroughResult> {
	const { enableFormat, enableDiagnostics } = options;
	const contentAlreadyWritten = runOptions?.contentAlreadyWritten ?? false;

	let finalContent = content;
	// Bytes this operation has committed to disk; `undefined` until they land
	// there (the caller already wrote `content` when `contentAlreadyWritten`).
	let diskContent = contentAlreadyWritten ? content : undefined;
	const writeContent = async (value: string) => {
		await writeFileWithFallback(dst, value, file);
		diskContent = value;
	};
	/** Commit {@link finalContent} unless those exact bytes are already on disk. */
	const commitWrite = async () => {
		if (diskContent !== finalContent) await writeContent(finalContent);
	};
	let writeNotified = false;
	const notifyWriteCommitted = async (notifySignal: AbortSignal | undefined = signal) => {
		if (writeNotified) return;
		writeNotified = true;
		try {
			await notifyWorkspaceWatchedFiles(cwd, [{ filePath: dst, type: changeType }], notifySignal);
		} catch (error) {
			if (notifySignal?.aborted && !signal?.aborted) {
				// The operation budget died mid-notify while the caller is still
				// live: allow the post-write retry below to re-announce with the
				// caller's signal (didChangeWatchedFiles is idempotent).
				writeNotified = false;
				return;
			}
			throw error;
		}
	};
	if (!enableFormat && !enableDiagnostics) {
		await commitWrite();
		await notifyWriteCommitted();
		return { finalContent, diagnostics: undefined };
	}

	const config = getConfig(cwd);
	const servers = getServersForFile(config, dst);

	if (servers.length === 0) {
		await commitWrite();
		await notifyWriteCommitted();
		return { finalContent, diagnostics: undefined };
	}
	const { lspServers, customLinterServers } = splitServers(servers);
	// A Biome entry selected only for target discovery has no resolved executable: it
	// still reports diagnostics (and their incomplete status), but it must not take
	// formatting away from a usable formatter.
	const customFormatters = customLinterServers.filter(
		([, serverConfig]) => !isBiomeServer(serverConfig) || serverConfig.resolvedCommand !== undefined,
	);
	const useCustomFormatter = enableFormat && customFormatters.length > 0;

	// Capture diagnostic versions BEFORE syncing to detect stale diagnostics
	// Bound client creation by the writethrough budget: a hung/broken server
	// must not add its full init wait (30s default) to every edit.
	const minVersionsPromise = enableDiagnostics ? captureDiagnosticVersions(cwd, servers, 5_000, signal) : undefined;
	let minVersions = useCustomFormatter ? undefined : await minVersionsPromise;
	let expectedDocumentVersions: ServerVersionMap | undefined;

	let formatter: FileFormatResult | undefined;
	let diagnosticsDeferred = false;
	let diagnostics: FileDiagnosticsResult | undefined;
	let timedOut = false;
	let synced = false;
	let operationSignal: AbortSignal | undefined;
	// The overlay leads disk from the first sync below until the write commits;
	// bar disk-reconciliation for the file so a concurrent semantic query cannot
	// revert the server to pre-write content.
	beginPendingDiskWrite(dst);
	try {
		const timeoutSignal = AbortSignal.timeout(5_000);
		timeoutSignal.addEventListener(
			"abort",
			() => {
				timedOut = true;
			},
			{ once: true },
		);
		operationSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		await untilAborted(operationSignal, async () => {
			if (enableDiagnostics) {
				// The target overlay leads disk until commit; reconcile only other
				// open documents before computing diagnostics for the new content.
				await Promise.all(
					lspServers.map(async ([, serverConfig]) => {
						const client = await getActiveOrPendingClient(serverConfig, cwd, operationSignal);
						if (client) await reconcileOpenFilesFromDisk(client, operationSignal);
					}),
				);
			}
			if (useCustomFormatter) {
				// Custom linters operate on on-disk input; the shared pre-write also
				// supports implementations that inspect the file before formatting.
				if (diskContent !== content) await writeContent(content);
				const [formattedContent, capturedVersions] = await Promise.all([
					formatContent(dst, content, cwd, customFormatters, operationSignal, options.lspSession),
					minVersionsPromise,
				]);
				finalContent = formattedContent.content;
				minVersions = capturedVersions;
				if (formattedContent.failed) {
					formatter = FileFormatResult.FAILED;
				} else if (formattedContent.unsupported) {
					formatter = FileFormatResult.UNSUPPORTED;
				} else {
					formatter = finalContent !== content ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED;
				}
				await commitWrite();
				await notifyWriteCommitted(operationSignal);
				if (changeType === FileChangeType.Created) {
					await reloadTypeScriptProjectsAfterCreate(cwd, lspServers, operationSignal, {
						createMissing: enableDiagnostics,
					});
				}
				await syncFileContent(dst, finalContent, cwd, lspServers, operationSignal, enableDiagnostics);
			} else {
				// Created paths must exist before their first `didOpen`. tsserver also
				// needs an acknowledged project reload: on delayed filesystem watchers
				// (notably macOS FSEvents), opening immediately after the write pins the
				// dependent's cached missing-module resolution indefinitely.
				if (changeType === FileChangeType.Created) {
					await commitWrite();
					await notifyWriteCommitted(operationSignal);
					await reloadTypeScriptProjectsAfterCreate(cwd, lspServers, operationSignal);
				}

				// 1. Sync original content to LSP servers
				await syncFileContent(dst, content, cwd, lspServers, operationSignal);

				// 2. Format in-memory via LSP
				if (enableFormat) {
					const formatted = await formatContent(
						dst,
						content,
						cwd,
						lspServers,
						operationSignal,
						options.lspSession,
					);
					finalContent = formatted.content;
					if (formatted.failed) {
						formatter = FileFormatResult.FAILED;
					} else if (formatted.unsupported) {
						formatter = FileFormatResult.UNSUPPORTED;
					} else {
						formatter = finalContent !== content ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED;
					}
				}

				// 3. If formatted, sync formatted content to LSP servers
				if (finalContent !== content) {
					await syncFileContent(dst, finalContent, cwd, lspServers, operationSignal);
				}

				// 4. Write to disk. A formatter-altered body is the only thing left to
				// commit when the create already landed above.
				await commitWrite();
				await notifyWriteCommitted(operationSignal);
			}

			if (enableDiagnostics) {
				expectedDocumentVersions = await captureOpenFileVersions(dst, cwd, lspServers, operationSignal);
			}

			// 5. Notify saved to LSP servers
			await notifyFileSaved(dst, cwd, lspServers, operationSignal, !useCustomFormatter || enableDiagnostics);
		});
		synced = true;
	} catch {
		// A fallback scan must not race the bytes that this operation commits.
		await commitWrite();
		await notifyWriteCommitted();
		if (timedOut) {
			formatter = undefined;
			diagnostics = undefined;
			if (deferred && !deferred.signal.aborted && enableDiagnostics) {
				diagnosticsDeferred = true;
				void scheduleDeferredDiagnosticsFetch({
					dst,
					cwd,
					servers,
					minVersions,
					expectedDocumentVersions,
					waitMs: options.deferredWaitMs,
					signal: signal ? AbortSignal.any([signal, deferred.signal]) : deferred.signal,
					callback: deferred.onDeferredDiagnostics,
					lspSession: options.lspSession,
				});
			}
		}
	} finally {
		endPendingDiskWrite(dst);
	}

	if (synced && enableDiagnostics) {
		const fetched = await fetchDiagnosticsWithDeferral({
			dst,
			cwd,
			servers,
			minVersions,
			expectedDocumentVersions,
			transformDiagnostics: options.transformDiagnostics,
			deferredWaitMs: options.deferredWaitMs,
			deferred,
			signal,
			lspSession: options.lspSession,
		});
		diagnostics = fetched.diagnostics;
		diagnosticsDeferred = fetched.deferred;
	}

	if (formatter !== undefined) {
		// Carries the formatter result. With diagnostics requested, none arrived in time
		// (or they come later through the deferred channel): do not vouch for the file.
		const unreported = enableDiagnostics ? servers.map(([name]) => name) : undefined;
		diagnostics ??= {
			server: servers.map(([name]) => name).join(", "),
			messages: [],
			summary: unreported ? unreportedSummary(unreported) : "OK",
			errored: false,
			unreported,
		};
		diagnostics.formatter = formatter;
	}

	const result: WritethroughResult = { finalContent, diagnostics };
	if (diagnosticsDeferred) result.diagnosticsDeferred = true;
	return result;
}

async function flushWritethroughBatch(
	batch: PendingWritethrough[],
	requestedDst: string | undefined,
	cwd: string,
	options: ResolvedWritethroughOptions,
	signal?: AbortSignal,
	getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
): Promise<WritethroughResult> {
	if (batch.length === 0) {
		return { finalContent: "" };
	}
	const results: Array<FileDiagnosticsResult | undefined> = [];
	const finalContents = new Map<string, string>();
	for (const entry of batch) {
		const bundle = getDeferred?.(entry.dst);
		let diag: WritethroughResult | undefined;
		try {
			let content: string;
			try {
				content = await fs.promises.readFile(entry.dst, "utf8");
			} catch (error) {
				if (isEnoent(error)) continue;
				// A brokered write may deny read-back even after the write succeeds.
				// Keep the committed request content as the source for diagnostics.
				if (!isPermissionDeniedError(error)) throw error;
				content = entry.content;
			}
			const deferredInner =
				bundle &&
				({
					onDeferredDiagnostics: bundle.onDeferredDiagnostics,
					signal: bundle.signal,
				} as const);
			diag = await runLspWritethrough(
				entry.dst,
				content,
				cwd,
				options,
				entry.changeType,
				signal,
				entry.file,
				deferredInner,
				{ contentAlreadyWritten: true },
			);
			finalContents.set(entry.dst, diag.finalContent);
			results.push(diag.diagnostics);
		} finally {
			bundle?.finalize(diag?.diagnosticsDeferred === true);
		}
	}
	const finalContent = requestedDst
		? (finalContents.get(requestedDst) ?? batch.find(entry => entry.dst === requestedDst)?.content ?? "")
		: "";
	return {
		finalContent,
		diagnostics: mergeDiagnostics(results, options),
	};
}

/** Create a writethrough callback for LSP aware write operations */
export function createLspWritethrough(cwd: string, options?: WritethroughOptions): WritethroughCallback {
	const resolvedOptions: ResolvedWritethroughOptions = {
		enableFormat: options?.enableFormat ?? false,
		enableDiagnostics: options?.enableDiagnostics ?? false,
		transformDiagnostics: options?.transformDiagnostics,
		deferredWaitMs: deferredDiagnosticsWaitMs(options?.requestTimeoutSec),
		lspSession: options?.lspSession,
	};
	return async (
		dst: string,
		content: string,
		signal?: AbortSignal,
		file?: BunFile,
		batch?: LspWritethroughBatchRequest,
		getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
	) => {
		const changeType = (await Bun.file(dst).exists()) ? FileChangeType.Changed : FileChangeType.Created;
		if (!batch) {
			const bundle = getDeferred?.(dst);
			const deferredInner =
				bundle &&
				({
					onDeferredDiagnostics: bundle.onDeferredDiagnostics,
					signal: bundle.signal,
				} as const);
			let diagnostics: WritethroughResult | undefined;
			try {
				diagnostics = await runLspWritethrough(
					dst,
					content,
					cwd,
					resolvedOptions,
					changeType,
					signal,
					file,
					deferredInner,
				);
				return diagnostics;
			} finally {
				bundle?.finalize(diagnostics?.diagnosticsDeferred === true);
			}
		}

		// File commits are never deferred: the batch owns only LSP post-processing,
		// so a later flush cannot replay an obsolete whole-file snapshot.
		try {
			await writethroughNoop(dst, content, signal, file);
		} catch (error) {
			if (batch.flush) {
				const pending = writethroughBatches.get(batch.id);
				if (pending) {
					writethroughBatches.delete(batch.id);
					try {
						await flushWritethroughBatch(
							Array.from(pending.entries.values()),
							"",
							cwd,
							pending.options,
							signal,
							getDeferred,
						);
					} catch (flushError) {
						logger.warn("Failed to flush pending LSP batch after final write failure", {
							batchId: batch.id,
							error: flushError instanceof Error ? flushError.message : String(flushError),
						});
					}
				}
			}
			throw error;
		}

		const state = getOrCreateWritethroughBatch(batch.id, resolvedOptions);
		state.entries.set(dst, { dst, file, changeType, content });
		if (!batch.flush) return { finalContent: content };
		writethroughBatches.delete(batch.id);
		const result = await flushWritethroughBatch(
			Array.from(state.entries.values()),
			dst,
			cwd,
			state.options,
			signal,
			getDeferred,
		);
		return result;
	};
}
