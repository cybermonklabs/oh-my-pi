import { expect, it } from "bun:test";
import * as path from "node:path";
import { ts } from "ts-morph";
import { transformSource } from "./process-transform";

const sourceRoot = path.resolve(import.meta.dir, "../../../src");
const hook = "globalThis[Symbol.for('omp.resume-replay.observer')]";

async function rewritten(module: string): Promise<{ file: string; parsed: ts.SourceFile }> {
	const file = path.join(sourceRoot, module);
	const text = transformSource(await Bun.file(file).text(), file, { control: "", smoke: false });
	return { file, parsed: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) };
}

/** The calls into the observer that the rewrite put in `parsed`: those of `name`, or all of them. */
function hookCalls(parsed: ts.SourceFile, name?: string): ts.CallExpression[] {
	const found: ts.CallExpression[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) {
			const callee = node.expression.getText(parsed);
			if (name === undefined ? callee.startsWith(`${hook}.`) : callee === `${hook}.${name}`) found.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	return found;
}

function usesThis(node: ts.Node): boolean {
	if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
	return ts.forEachChild(node, usesThis) === true;
}

/** How many of `calls` lie in each named function or method, by its name. */
function byOwner(parsed: ts.SourceFile, calls: readonly ts.Node[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const call of calls) {
		let owner: ts.Node | undefined = call.parent;
		while (owner && !((ts.isFunctionDeclaration(owner) || ts.isMethodDeclaration(owner)) && owner.name))
			owner = owner.parent;
		const name =
			owner && (ts.isFunctionDeclaration(owner) || ts.isMethodDeclaration(owner)) ? owner.name!.getText(parsed) : "";
		counts[name] = (counts[name] ?? 0) + 1;
	}
	return counts;
}

/** The messages Bun's parser refuses `text` with: the parser a replay child's loader runs on each rewritten module. */
function parseErrors(text: string): string[] {
	try {
		new Bun.Transpiler({ loader: "ts" }).transformSync(text);
		return [];
	} catch (error) {
		return ((error as AggregateError).errors ?? [error]).map(item => String((item as Error).message ?? item));
	}
}

// A replay child loads each of these modules through the rewrite. A seam the rewrite cannot find, or a rewrite that
// leaves the module unparseable, ends the child before it opens the session.
it.each([
	["session/session-manager.ts", ""],
	["session/session-manager.ts", "hindsight-stream-from-zero"],
	["session/resume-record.ts", ""],
	["session/session-reducers.ts", ""],
	["hindsight/memory-transcript.ts", "hindsight-stream-from-zero"],
	["hindsight/state.ts", ""],
	["hindsight/client.ts", ""],
] as const)(
	"rewrites the head's %s (control %p) with every seam it needs, as Bun parses it",
	async (module, control) => {
		const file = path.join(sourceRoot, module);
		const source = await Bun.file(file).text();
		let text = "";
		expect(() => {
			text = transformSource(source, file, { control, smoke: false });
		}).not.toThrow();
		expect(parseErrors(text)).toEqual([]);
	},
);

// The comparison pairs the ways' entries by id. The partial way's manager appends a compaction at once; the full way's
// builds its record first and reuses the id it drew at the call. Each must take one fixed id by kind and ordinal.
it("gives a compaction one fixed id on either path, and the helper that builds its literal none", async () => {
	const { parsed } = await rewritten("session/session-manager.ts");
	const entryIds = byOwner(parsed, hookCalls(parsed, "entryId"));
	expect({
		appendCompaction: entryIds.appendCompaction ?? 0,
		appendCompactionBuilt: entryIds.appendCompactionBuilt ?? 0,
		compactionEntry: entryIds.compactionEntry ?? 0,
	}).toEqual({ appendCompaction: 1, appendCompactionBuilt: 1, compactionEntry: 0 });
	const outsideMember: string[] = [];
	for (const call of hookCalls(parsed)) {
		if (!usesThis(call)) continue;
		let owner: ts.Node | undefined = call.parent;
		while (owner && (ts.isArrowFunction(owner) || !ts.isFunctionLike(owner))) owner = owner.parent;
		if (!owner || !ts.isClassLike(owner.parent)) outsideMember.push(call.getText(parsed).slice(0, 120));
	}
	expect(outsideMember).toEqual([]);
});

// The full way's manager runs a record's build as steps across turns of the event loop, never through the synchronous
// `buildResumeRecordCandidate`; the compaction proofs read the build's begin and its end with the record.
it("puts the record build's begin and end in its steps, once", async () => {
	const { parsed } = await rewritten("session/resume-record.ts");
	expect(byOwner(parsed, hookCalls(parsed, "candidateSteps"))).toEqual({ resumeRecordCandidateSteps: 1 });
	expect(byOwner(parsed, hookCalls(parsed, "candidate"))).toEqual({ resumeRecordCandidateSteps: 1 });
	const steps = parsed.statements.find(
		(statement): statement is ts.FunctionDeclaration =>
			ts.isFunctionDeclaration(statement) && statement.name?.text === "resumeRecordCandidateSteps",
	);
	expect(
		steps?.body?.statements.map(
			statement =>
				ts.isReturnStatement(statement) &&
				statement.expression !== undefined &&
				ts.isYieldExpression(statement.expression) &&
				statement.expression.asteriskToken !== undefined &&
				statement.expression.expression?.getText(parsed).startsWith(`${hook}.candidateSteps(source,`) === true,
		),
	).toEqual([true]);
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

it.each([
	[
		"session/session-manager.ts",
		"compaction-final-section",
		/const live = this\.#entries;/,
		"const live = [...this.#entries];",
	],
	[
		"session/session-manager.ts",
		"compaction-payload",
		/async appendCompactionBuilt</,
		"async appendCompactionElsewhere<",
	],
	[
		"session/session-manager.ts",
		"candidate-prepared-attachment",
		/if \(record\) draft\.resume = record;/,
		"if (record) draft.resume = { ...record };",
	],
	["session/resume-record.ts", "compaction-journal-data", /function mutatedIds\(/, "function changedEntryIds("],
	[
		"session/resume-record.ts",
		"compaction-carried-serialization",
		/stringifyDeepJson\(carried\)/,
		"stringifyDeepJson([...carried])",
	],
	[
		"session/resume-record.ts",
		"compaction-carried-setter",
		/stringifyDeepJson\(list\)/,
		"stringifyDeepJson([...list])",
	],
	[
		"session/session-manager.ts",
		"compaction-inserted",
		/#recordEntry\(entry: SessionEntry\)/,
		"#storeEntry(entry: SessionEntry)",
	],
	["session/session-reducers.ts", "compaction-settings", /sessionReducerIdentities\(\)/, "sessionIdentityValues()"],
	[
		"session/session-manager.ts",
		"compaction-id",
		/compactionEntry\(\s*this\.#freshEntryFields\(\)/,
		"compactionEntry(this.#entryFields()",
	],
	[
		"session/session-manager.ts",
		"compaction-id-built",
		/const id = generateId\(this\.#takenIds\(\)\);/,
		"const id = generateId(new Set());",
	],
	[
		"session/session-manager.ts",
		"entry-id:labelEntry",
		/^/,
		'function labelEntry(fresh: { id: string }) {\n\treturn { type: "label", ...fresh };\n}\n',
	],
	[
		"session/resume-record.ts",
		"candidate-steps",
		/function\* resumeRecordCandidateSteps\(/,
		"function* recordCandidateSteps(",
	],
	["session/resume-record.ts", "candidate-end", /\treturn record;\n\}\n/, "\treturn { ...record };\n}\n"],
] as const)("refuses the head's %s once the text of its seam %s is gone", async (module, seam, from, to) => {
	const file = path.join(sourceRoot, module);
	const source = await Bun.file(file).text();
	const edited = source.replace(from, to);
	expect(edited).not.toBe(source);
	expect(() => transformSource(edited, file, { control: "", smoke: false })).toThrow(
		`replay-transform-seam-missing:${module}:${seam}`,
	);
});
