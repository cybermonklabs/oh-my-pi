/**
 * gopls v0.25.0 holds a `workspace/didChangeWatchedFiles` for a while (`watchedFileDelay`, 50 ms) and
 * answers the requests that arrive meanwhile from the files as they were before it, so a rename or a
 * code action writes its edits at positions of the old text. A document notification makes it apply
 * what it holds, so the first request after such a notice goes out behind the opening and closing of
 * one changed file.
 *
 * Delete this module once every gopls we support holds https://go.dev/cl/865513, which makes gopls do
 * this by itself.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import { FileChangeType, type LspJsonRpcNotification, type LspJsonRpcRequest, type LspJsonRpcResponse } from "./types";
import { uriToFile } from "./uri";
import { ChangeParams, WATCHED_FILES_METHOD } from "./watched-files";

const DocumentParams = type({ textDocument: { uri: "string" } });

/** The files gopls may still hold, for whoever writes to its process: the client, or the daemon that hosts it. */
export class HeldFileChanges {
	/** Files named by notices that no document notification followed, with their last change. */
	readonly #held: Map<string, FileChangeType>;
	readonly #open = new Set<string>();

	constructor(held: Iterable<[string, FileChangeType]> = []) {
		this.#held = new Map(held);
	}

	/** A tracker for the server that gave `initializeResult`, or undefined when that is not gopls. */
	static for(initializeResult: unknown, held?: Iterable<[string, FileChangeType]>): HeldFileChanges | undefined {
		const info = isRecord(initializeResult) ? initializeResult.serverInfo : undefined;
		return isRecord(info) && info.name === "gopls" ? new HeldFileChanges(held) : undefined;
	}

	/** What a daemon that takes the running server over passes to {@link for}. */
	snapshot(): Array<[string, FileChangeType]> {
		return [...this.#held];
	}

	/** What to write right before `message`. Call it once for each message, in the order of the writes. */
	before(message: LspJsonRpcRequest | LspJsonRpcNotification | LspJsonRpcResponse): LspJsonRpcNotification[] {
		if (!("method" in message)) return [];
		switch (message.method) {
			case WATCHED_FILES_METHOD: {
				const params = ChangeParams(message.params);
				if (params instanceof type.errors) return [];
				for (const change of params.changes) this.#held.set(change.uri, change.type);
				return [];
			}
			case "textDocument/didOpen":
			case "textDocument/didClose": {
				const params = DocumentParams(message.params);
				if (params instanceof type.errors) return [];
				if (message.method === "textDocument/didOpen") this.#open.add(params.textDocument.uri);
				else this.#open.delete(params.textDocument.uri);
				this.#held.clear();
				return [];
			}
			case "textDocument/didChange":
			case "textDocument/didSave":
				this.#held.clear();
				return [];
		}
		return "id" in message && message.method !== "shutdown" ? this.#release() : [];
	}

	/** Opens and closes one held file. An open one may not be opened again, and gopls takes its text from the document. */
	#release(): LspJsonRpcNotification[] {
		const closed = [...this.#held].filter(([uri]) => !this.#open.has(uri));
		this.#held.clear();
		const [uri] = closed.find(([, change]) => change !== FileChangeType.Deleted) ?? closed[0] ?? [];
		if (uri === undefined) return [];
		const textDocument = { uri, version: 1, ...readDocument(uriToFile(uri)) };
		return [
			{ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument } },
			{ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } },
		];
	}
}

/**
 * The text gopls reads for `file` once it is closed again, so that opening it changes nothing. A file that
 * is gone opens as an empty text file, which gopls does not take for Go. Synchronous, since no other
 * message may be written between the look at what is held and the messages that release it.
 */
function readDocument(file: string): { languageId: string; text: string } {
	try {
		if (fs.statSync(file).isFile()) return { languageId: languageOf(file), text: fs.readFileSync(file, "utf8") };
	} catch {
		// Gone, or as unreadable for gopls.
	}
	return { languageId: "plaintext", text: "" };
}

/** The ids by which gopls tells Go files and the files of a module apart. */
function languageOf(file: string): string {
	const name = path.basename(file);
	if (name.endsWith(".go")) return "go";
	return name === "go.mod" || name === "go.sum" || name === "go.work" ? name : "plaintext";
}
