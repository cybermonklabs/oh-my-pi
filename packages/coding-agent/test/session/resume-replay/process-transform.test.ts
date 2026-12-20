import { expect, it } from "bun:test";
import * as path from "node:path";
import { ts } from "ts-morph";
import { transformSource } from "./process-transform";

const sourceRoot = path.resolve(import.meta.dir, "../../../src");

// A replay child loads each of these modules through the rewrite. A seam the rewrite cannot find, or a rewrite that
// leaves the module unparseable, ends the child before it opens the session.
it.each([
	["session/session-manager.ts", ""],
	["session/session-manager.ts", "hindsight-stream-from-zero"],
	["hindsight/memory-transcript.ts", "hindsight-stream-from-zero"],
	["hindsight/state.ts", ""],
	["hindsight/client.ts", ""],
] as const)("rewrites the head's %s (control %p) with every seam it needs", async (module, control) => {
	const file = path.join(sourceRoot, module);
	const rewritten = transformSource(await Bun.file(file).text(), file, { control, smoke: false });
	const { diagnostics } = ts.transpileModule(rewritten, {
		fileName: file,
		reportDiagnostics: true,
		compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
	});
	expect((diagnostics ?? []).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual(
		[],
	);
});

// A product change that moves a seam must fail the run's child, not leave the observer without its record.
it("refuses a product module whose seam is gone, and a controlled module whose control has no seam", () => {
	const client = path.join(sourceRoot, "hindsight/client.ts");
	const sent = "export class Client {\n\tasync #request(url: string) {\n\t\treturn fetch(url);\n\t}\n}\n";
	expect(() => transformSource(sent, client, { control: "", smoke: false })).not.toThrow();
	expect(() => transformSource(sent.replace("fetch(url)", "url"), client, { control: "", smoke: false })).toThrow(
		"replay-transform-seam-missing:hindsight/client.ts:client-fetch",
	);
	const transcript = path.join(sourceRoot, "hindsight/memory-transcript.ts");
	const window = "export function memoryTranscriptWindow(plan, query) {\n\treturn { entries: [] };\n}\n";
	expect(() => transformSource(window, transcript, { control: "", smoke: false })).not.toThrow();
	expect(() => transformSource(window, transcript, { control: "hindsight-stream-from-zero", smoke: false })).toThrow(
		"replay-transform-seam-missing:hindsight/memory-transcript.ts:append-stream",
	);
});
