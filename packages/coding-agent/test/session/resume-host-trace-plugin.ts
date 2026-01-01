import * as path from "node:path";
import type { BunPlugin } from "bun";

/** Fail closed if an integrated source no longer has the actual operation this test wraps. */
function replaceOne(source: string, before: string, after: string, file: string): string {
	const at = source.indexOf(before);
	if (at === -1 || source.indexOf(before, at + before.length) !== -1) {
		throw new Error(`Resume host trace cannot identify one real operation in ${file}: ${before}`);
	}
	return source.slice(0, at) + after + source.slice(at + before.length);
}

/** The real pre-hook admission and history load of a session-identity broadcast (`ExtensionRunner.#emitTo`). */
const PRE_HOOK_ADMISSION = [
	"\t\tif (SESSION_IDENTITY_EVENTS[event.type]) await this.sessionManager.admitHistory?.();",
	"\t\t// Hooks can claim resources or accept messages. Load first; never replay a hook after a fence.",
	"\t\tif (",
	"\t\t\tSESSION_IDENTITY_EVENTS[event.type] &&",
	"\t\t\tthis.sessionManager.isHistoryLoaded?.() === false &&",
	"\t\t\textensions.some(",
	"\t\t\t\text => ext.handlers.has(event.type) && !ext.sessionReducerIds?.size && !ext.readsNoSessionHistory,",
	"\t\t\t)",
	"\t\t) {",
	'\t\t\tawait this.sessionManager.loadHistory("extension hook without a reducer");',
	"\t\t}",
].join("\n");
const STARTUP_READY = "\t\tif (this.#startupReady) return this.#beforeEventDelivery?.(type);";
const BROADCAST_HANDLER =
	"\t\t\t\t\tconst handlerResult = await this.#runHandlerWithTimeout(handler, event, ctx, ext, timeoutMs);";
const BROADCAST_END = "\t\t\tif (turns) for (const turn of turns.values()) turn.release();\n\t\t}";
const HISTORY_READ_END = [
	"\t\t});",
	"\t\t// A confirmation of an append in flight counts entries from the cut: let those settle before the counts move.",
].join("\n");

export interface ResumeHostTracePluginOptions {
	/**
	 * Build the late-admission negative control instead: one deliberate ordering mutation on the same integrated
	 * source. The main runner's first `session_start` broadcast delays both admission guards until after its first
	 * real handler settles. The pending prompt apply still runs; the actual history load is held before its splice.
	 */
	readonly lateAdmission?: boolean;
}

/**
 * Only the dedicated proof build/preload uses this plugin. Ordinary source and release builds
 * have no trace branches, environment options, added SDK exports or substituted implementations.
 */
export function createResumeHostTracePlugin(options: ResumeHostTracePluginOptions = {}): BunPlugin {
	const lateAdmission = options.lateAdmission === true;
	const packageRoot = path.resolve(import.meta.dir, "../..");
	const helper = JSON.stringify(path.join(import.meta.dir, "resume-host-trace.ts"));
	const files: Record<string, (source: string, file: string) => string> = {
		"session/session-manager.ts": (source, file) => {
			let code = replaceOne(
				source,
				"\t\tif (internal.awaitPendingAppends) await SessionManager.#pendingAppends.get(path.resolve(filePath));",
				"\t\tinstrumentResumeHostStorage(storage);\n\t\tif (internal.awaitPendingAppends) await SessionManager.#pendingAppends.get(path.resolve(filePath));",
				file,
			);
			code = replaceOne(
				code,
				"\t\t\t\topened: { probedCwd, sessionDir, initialCwd: options?.initialCwd },\n\t\t\t});\n\t\t} catch (error) {\n\t\t\tmanager.#releaseHeldPaths();\n\t\t\tthrow error;\n\t\t}\n\t\treturn manager;\n\t}",
				"\t\t\t\topened: { probedCwd, sessionDir, initialCwd: options?.initialCwd },\n\t\t\t});\n\t\t} catch (error) {\n\t\t\tmanager.#releaseHeldPaths();\n\t\t\tthrow error;\n\t\t}\n\t\tbindResumeHostManager(manager, filePath);\n\t\treturn manager;\n\t}",
				file,
			);
			const imports = ["instrumentResumeHostStorage", "bindResumeHostManager", "installResumeHostManager"];
			if (lateAdmission) {
				// The prefix is read and built; the splice that makes it visible waits for the control's release.
				code = replaceOne(
					code,
					HISTORY_READ_END,
					HISTORY_READ_END.replace("\n", "\n\t\tawait resumeHostLateHold(this);\n"),
					file,
				);
				imports.push("resumeHostLateHold");
			}
			return `import { ${imports.join(", ")} } from ${helper};\n${code}\ninstallResumeHostManager(SessionManager);\n`;
		},
		"session/session-storage.ts": source =>
			`import { instrumentResumeHostStorage } from ${helper};\n${source}\ninstrumentResumeHostStorage(FileSessionStorage.prototype);\n`,
		"session/indexed-session-storage.ts": (source, file) => {
			const before = [
				"\t\tif (backend.readChunks) {",
				"\t\t\tthis.readChunks = chunkReads(",
				"\t\t\t\t(path, fromByte) => this.#readChunks(path, fromByte),",
				"\t\t\t\t(path, fromByte, maxBytes) => this.#readStoredChunks(path, fromByte, maxBytes),",
				"\t\t\t);",
				"\t\t\tthis.readChunksWithHead = (path, fromByte, headBytes) =>",
				"\t\t\t\tthis.#readStoredChunks(path, fromByte, undefined, byteLimit(headBytes));",
				"\t\t}",
			].join("\n");
			const code = replaceOne(source, before, `${before}\n\t\tinstrumentResumeHostStorage(this);`, file);
			return `import { instrumentResumeHostStorage } from ${helper};\n${code}`;
		},
		"sdk.ts": (source, file) => {
			let code = replaceOne(
				source,
				"\t\tawait sessionManager.admitHistory();\n\t\t// Deferred extensions append to the forwarded lists after the session",
				'\t\tawait sessionManager.admitHistory();\n\t\tbindResumeHostManager(sessionManager);\n\t\tresumeHostEvent(sessionManager, { event: "admission" });\n\t\t// Deferred extensions append to the forwarded lists after the session',
				file,
			);
			code = replaceOne(
				code,
				"return await extensionRunner.emitBeforeProviderRequest(payload, model, signal);",
				'const result = await extensionRunner.emitBeforeProviderRequest(payload, model, signal);\n\t\t\tresumeHostEvent(sessionManager, { event: "provider.request" });\n\t\t\treturn result;',
				file,
			);
			code = replaceOne(
				code,
				"await tool.onSession(event, createCustomToolContext(ctx));",
				'await resumeHostHandler(ctx.sessionManager as SessionManager, "tool.onSession", sourcePaths?.get(tool.name) ?? tool.name, () => tool.onSession!(event, createCustomToolContext(ctx)));',
				file,
			);
			code = replaceOne(
				code,
				"onSession: tool.onSession ? (event, ctx) => tool.onSession?.(event, createCustomToolContext(ctx)) : undefined,",
				'onSession: tool.onSession ? (event, ctx) => resumeHostHandler(ctx.sessionManager as SessionManager, "tool.onSession", sourcePath ?? tool.name, () => tool.onSession?.(event, createCustomToolContext(ctx))) : undefined,',
				file,
			);
			return `import { bindResumeHostManager, resumeHostEvent, resumeHostHandler } from ${helper};\n${code}`;
		},
		"extensibility/extensions/runner.ts": (source, file) => {
			let code = replaceOne(
				source,
				"handler(event, handlerContext),",
				"resumeHostHandler(this.sessionManager, event.type, ext.resolvedPath, () => handler(event, handlerContext)),",
				file,
			);
			code = replaceOne(
				code,
				"await this.runScoped(() => handler(event, ctx));",
				"await this.runScoped(() => resumeHostHandler(this.sessionManager, event.type, owner.resolvedPath, () => handler(event, ctx)));",
				file,
			);
			const imports = ["resumeHostHandler"];
			if (lateAdmission) {
				// Delay the real pre-hook load, and bypass the shared gate's admission while that load is held.
				code = replaceOne(
					code,
					PRE_HOOK_ADMISSION,
					`\t\tlet resumeHostLate = await resumeHostLateAdmission(this.sessionManager, event.type, this.agent.kind, async () => {\n${PRE_HOOK_ADMISSION}\n\t\t});`,
					file,
				);
				code = replaceOne(
					code,
					STARTUP_READY,
					"\t\tif (resumeHostAdmissionIsLate(this.sessionManager) || this.#startupReady) return this.#beforeEventDelivery?.(type);",
					file,
				);
				code = replaceOne(
					code,
					BROADCAST_HANDLER,
					`${BROADCAST_HANDLER}\n\t\t\t\t\tif (resumeHostLate) {\n\t\t\t\t\t\tconst late = resumeHostLate;\n\t\t\t\t\t\tresumeHostLate = undefined;\n\t\t\t\t\t\tawait late.complete();\n\t\t\t\t\t}`,
					file,
				);
				code = replaceOne(
					code,
					BROADCAST_END,
					"\t\t\tif (turns) for (const turn of turns.values()) turn.release();\n\t\t\tresumeHostLate?.release();\n\t\t}\n\t\tif (resumeHostLate) await resumeHostLate.complete();",
					file,
				);
				imports.push("resumeHostLateAdmission", "resumeHostAdmissionIsLate");
			}
			return `import { ${imports.join(", ")} } from ${helper};\n${code}`;
		},
		"session/sql-session-storage.ts": (source, file) => {
			let code = replaceOne(
				source,
				"this.#q.readFull, { path }))) as ContentRow[];",
				'this.#q.readFull, { path }))) as ContentRow[];\n\t\tresumeHostPartRows(path, 0, 0);\n\t\tfor (const row of rows) if (rowNumber(row.kind) !== 0) resumeHostPartRows(path, 1, Buffer.byteLength(row.content, "utf8"));',
				file,
			);
			code = replaceOne(
				code,
				"\t\t)) as SliceRow[];",
				'\t\t)) as SliceRow[];\n\t\tresumeHostPartRows(path, 0, 0, "head");\n\t\tresumeHostPartRows(path, 0, 0, "suffix");\n\t\tfor (const row of rows) {\n\t\t\tconst kind = rowNumber(row.kind);\n\t\t\tif (kind === 1) resumeHostPartRows(path, 1, row.head?.byteLength ?? 0, "head");\n\t\t\telse if (kind === 2) resumeHostPartRows(path, 1, row.tail?.byteLength ?? 0, "suffix");\n\t\t}',
				file,
			);
			code = replaceOne(
				code,
				")) as ReadFromRow[];",
				")) as ReadFromRow[];\n\t\tresumeHostPartRows(path, 0, 0);\n\t\tfor (const row of rows) if (rowNumber(row.kind) !== 0) resumeHostPartRows(path, 1, row.bytes?.byteLength ?? 0);",
				file,
			);
			code = replaceOne(
				code,
				"})) as ChunksStartRow[];",
				"})) as ChunksStartRow[];\n\t\tresumeHostPartRows(path, 0, 0);",
				file,
			);
			// A page returns each part's bytes within it (`bytes`), a slice of the part or all of it, or on PostgreSQL a
			// part it holds whole as its text (`content`): count what came back.
			code = replaceOne(
				code,
				"this.#readChunksOne(pass, this.#q.readParts, { path, first, from, reach, end, ...anchor, ...last }),\n\t\t\t)) as PartRow[];",
				'this.#readChunksOne(pass, this.#q.readParts, { path, first, from, reach, end, ...anchor, ...last }),\n\t\t\t)) as PartRow[];\n\t\t\tresumeHostPartRows(path, slices.length, slices.reduce((sum, slice) => sum + (slice.bytes?.byteLength ?? Buffer.byteLength(slice.content ?? "")), 0));',
				file,
			);
			return `import { resumeHostPartRows } from ${helper};\n${code}`;
		},
	};
	const transforms = new Map(
		Object.entries(files).map(([file, transform]) => [path.join(packageRoot, "src", file), transform]),
	);
	// Match only the transformed sources: Bun's runtime plugin rejects an onLoad that declines a matched module.
	const filter = new RegExp(`^(?:${[...transforms.keys()].map(file => RegExp.escape(file)).join("|")})$`);
	return {
		name: lateAdmission ? "resume-host-late-admission-control" : "resume-host-real-operations",
		target: "bun",
		setup(build) {
			build.onLoad({ filter }, async args => {
				const transform = transforms.get(args.path)!;
				return { contents: transform(await Bun.file(args.path).text(), args.path), loader: "ts" };
			});
		},
	};
}
