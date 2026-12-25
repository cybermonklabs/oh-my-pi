import { ts } from "ts-morph";

const hook = "globalThis[Symbol.for('omp.resume-replay.observer')]";

export const COMPACTION_FINAL_SECTION_SEAMS: Readonly<Record<string, readonly string[]>> = {
	"session/session-manager.ts": ["compaction-final-section", "compaction-payload", "compaction-inserted"],
	"session/resume-record.ts": [
		"compaction-journal-data",
		"compaction-carried-serialization",
		"compaction-carried-setter",
	],
	"session/session-reducers.ts": ["compaction-settings", "compaction-fold-exposure"],
};

export function transformCompactionFinalSection(source: string, file: string): { source: string; seams: string[] } {
	const module = file.split("/").slice(-2).join("/");
	if (!(module in COMPACTION_FINAL_SECTION_SEAMS)) return { source, seams: [] };
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const edits: { start: number; end: number; text: string }[] = [];
	const seams: string[] = [];
	const insert = (start: number, text: string): void => {
		edits.push({ start, end: start, text });
	};
	const visit = (node: ts.Node): void => {
		if (module === "session/session-manager.ts" && ts.isMethodDeclaration(node) && node.body) {
			if (node.name.getText(parsed) === "appendCompactionBuilt") {
				const fallback = node.body.statements[0];
				if (
					fallback &&
					ts.isIfStatement(fallback) &&
					fallback.expression.getText(parsed) === "this.#history || this.#released || this.#entriesReleased" &&
					ts.isBlock(fallback.thenStatement) &&
					fallback.thenStatement.statements.length === 1 &&
					ts.isReturnStatement(fallback.thenStatement.statements[0]) &&
					fallback.thenStatement.statements[0].expression?.getText(parsed) ===
						"this.appendCompaction(summary, shortSummary, firstKeptEntryId, tokensBefore, options)"
				) {
					insert(fallback.end, `\noptions = ${hook}.compactionPayload(options);\n`);
					seams.push("compaction-payload");
				}
			}
			if (node.name.getText(parsed) === "#recordEntry") {
				const inserted = (child: ts.Node): void => {
					if (
						ts.isExpressionStatement(child) &&
						child.expression.getText(parsed) === "this.#entries.push(entry)"
					) {
						insert(child.end, `\n${hook}.compactionInserted(entry.type);\n`);
						seams.push("compaction-inserted");
					}
					ts.forEachChild(child, inserted);
				};
				inserted(node.body);
			}
			if (node.name.getText(parsed) === "#recordFirst") {
				const final = (child: ts.Node): void => {
					if (
						ts.isVariableStatement(child) &&
						child.getText(parsed) === "const live = this.#entries;" &&
						ts.isBlock(child.parent) &&
						ts.isTryStatement(child.parent.parent) &&
						child.parent.parent.tryBlock === child.parent
					) {
						insert(child.getStart(parsed), `try {\n${hook}.compactionFinalSection(true);\n`);
						insert(child.parent.end - 1, `\n} finally { ${hook}.compactionFinalSection(false); }\n`);
						seams.push("compaction-final-section");
					}
					ts.forEachChild(child, final);
				};
				final(node.body);
			}
		}
		if (
			module === "session/resume-record.ts" &&
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "mutatedIds" &&
			node.body
		) {
			insert(node.body.statements.pos, `\nentry = ${hook}.compactionJournalEntry(entry);\n`);
			seams.push("compaction-journal-data");
		}
		if (
			module === "session/resume-record.ts" &&
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "holdResumeRecord" &&
			node.body
		) {
			const serialize = (child: ts.Node): void => {
				if (ts.isCallExpression(child) && child.expression.getText(parsed) === "stringifyDeepJson") {
					const value = child.arguments[0];
					const name = value?.getText(parsed);
					if (value && (name === "carried" || name === "list")) {
						insert(value.getStart(parsed), `${hook}.compactionSerialization(`);
						insert(value.end, `,"carried")`);
						seams.push(name === "carried" ? "compaction-carried-serialization" : "compaction-carried-setter");
					}
				}
				ts.forEachChild(child, serialize);
			};
			serialize(node.body);
		}
		if (
			module === "session/session-reducers.ts" &&
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "foldSessionReducerSteps" &&
			node.body
		) {
			const expose = (child: ts.Node): void => {
				if (
					ts.isCallExpression(child) &&
					child.expression.getText(parsed) === "reducer.step" &&
					child.arguments[1]?.getText(parsed) === "entry"
				) {
					const entry = child.arguments[1]!;
					insert(entry.getStart(parsed), `${hook}.compactionExposed(`);
					insert(entry.end, ")");
					seams.push("compaction-fold-exposure");
				}
				ts.forEachChild(child, expose);
			};
			expose(node.body);
		}
		if (
			module === "session/session-reducers.ts" &&
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "sessionReducerIdentities"
		) {
			const settings = (child: ts.Node): void => {
				if (ts.isPropertyAssignment(child) && child.name.getText(parsed) === "settings") {
					edits.push({
						start: child.initializer.getStart(parsed),
						end: child.initializer.end,
						text: `${hook}.compactionSettings(id,()=>(${child.initializer.getText(parsed)}))`,
					});
					seams.push("compaction-settings");
				}
				ts.forEachChild(child, settings);
			};
			settings(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end))
		source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
	return { source, seams };
}

export function requireCompactionFinalSectionSeams(file: string, seams: readonly string[]): void {
	const module = file.split("/").slice(-2).join("/");
	const required = COMPACTION_FINAL_SECTION_SEAMS[module] ?? [];
	for (const seam of required)
		if (!seams.includes(seam)) throw new Error(`replay-transform-seam-missing:${module}:${seam}`);
}
