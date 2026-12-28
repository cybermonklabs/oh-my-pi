/**
 * Stdio language server with the fault of gopls v0.25.0: it holds what a
 * `workspace/didChangeWatchedFiles` names and answers requests from the files as they were
 * before it, until a document notification makes it read them. gopls also reads them once its
 * `watchedFileDelay` ends; this server never does, so no run can pass by being slow.
 *
 * Initialization options: `files` are the files it knows, by path below the root, and `name` is the
 * name it gives itself (`gopls`). `textDocument/rename` renames the word at the position in every known
 * file. For each file that a notice names it publishes a diagnostic whose message is the text on disk,
 * empty for a file that is gone. `fake/opened` answers with the URI of every document opened so far.
 */
import * as path from "node:path";
import { encodeMessageFrame, MessageFramer } from "../../src/jsonrpc/message-framing";
import { fileToUri, uriToFile } from "../../src/lsp/uri";

interface Message {
	id?: string | number;
	method?: string;
	params?: {
		rootPath?: string;
		initializationOptions?: { files?: string[]; name?: string };
		changes?: Array<{ uri: string }>;
		textDocument?: { uri: string; text?: string };
		contentChanges?: Array<{ text: string }>;
		position?: { line: number; character: number };
		newName?: string;
	};
}

/** The text the server answers from, by URI. */
const known = new Map<string, string>();
const open = new Set<string>();
const held = new Set<string>();
const opened: string[] = [];

function send(message: Record<string, unknown>): void {
	process.stdout.write(encodeMessageFrame({ jsonrpc: "2.0", ...message } as Parameters<typeof encodeMessageFrame>[0]));
}

async function textOnDisk(uri: string): Promise<string | undefined> {
	const file = Bun.file(uriToFile(uri));
	return (await file.exists()) ? file.text() : undefined;
}

async function readFromDisk(uri: string): Promise<void> {
	const text = await textOnDisk(uri);
	if (text === undefined) known.delete(uri);
	else known.set(uri, text);
}

async function readHeld(): Promise<void> {
	for (const uri of held) if (!open.has(uri)) await readFromDisk(uri);
	held.clear();
}

function rename(uri: string, position: { line: number; character: number }, newName: string): unknown {
	const line = known.get(uri)!.split("\n")[position.line]!;
	const word = /^\w+/.exec(line.slice(position.character))![0];
	const documentChanges = [...known].map(([file, text]) => ({
		textDocument: { uri: file, version: null },
		edits: text.split("\n").flatMap((content, row) =>
			[...content.matchAll(new RegExp(`\\b${word}\\b`, "g"))].map(match => ({
				range: {
					start: { line: row, character: match.index },
					end: { line: row, character: match.index + word.length },
				},
				newText: newName,
			})),
		),
	}));
	return { documentChanges: documentChanges.filter(change => change.edits.length > 0) };
}

async function handle({ id, method, params = {} }: Message): Promise<void> {
	const document = params.textDocument;
	switch (method) {
		case "initialize":
			for (const name of params.initializationOptions?.files ?? []) {
				const file = path.join(params.rootPath!, name);
				known.set(fileToUri(file), await Bun.file(file).text());
			}
			send({
				id,
				result: {
					capabilities: { textDocumentSync: 1, renameProvider: true },
					serverInfo: { name: params.initializationOptions?.name ?? "gopls" },
				},
			});
			return;
		case "initialized":
			send({
				id: "watch",
				method: "client/registerCapability",
				params: {
					registrations: [
						{
							id: "files",
							method: "workspace/didChangeWatchedFiles",
							registerOptions: { watchers: [{ globPattern: "**/*.go" }] },
						},
					],
				},
			});
			return;
		case "workspace/didChangeWatchedFiles":
			for (const { uri } of params.changes ?? []) {
				held.add(uri);
				const start = { line: 0, character: 0 };
				const diagnostics = [{ range: { start, end: start }, message: (await textOnDisk(uri)) ?? "" }];
				send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
			}
			return;
		case "textDocument/didOpen":
		case "textDocument/didChange":
			if (method === "textDocument/didOpen") opened.push(document!.uri);
			await readHeld();
			open.add(document!.uri);
			known.set(document!.uri, document!.text ?? params.contentChanges!.at(-1)!.text);
			return;
		case "textDocument/didSave":
		case "textDocument/didClose":
			await readHeld();
			if (method === "textDocument/didClose") {
				open.delete(document!.uri);
				await readFromDisk(document!.uri);
			}
			return;
		case "textDocument/rename":
			send({ id, result: rename(document!.uri, params.position!, params.newName!) });
			return;
		case "fake/opened":
			send({ id, result: opened });
			return;
		case "exit":
			process.exit(0);
	}
	if (id !== undefined && method !== undefined) send({ id, result: null });
}

const framer = new MessageFramer(Buffer.alloc(0));
for await (const chunk of Bun.stdin.stream()) {
	framer.push(chunk);
	for (const text of framer.drain(() => {})) await handle(JSON.parse(text) as Message);
}
process.exit(0);
