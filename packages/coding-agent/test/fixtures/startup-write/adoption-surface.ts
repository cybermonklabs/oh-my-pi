import * as path from "node:path";
import type { SourceRevision } from "./sql-applicability";

export interface SourceSurfaceEvidence {
	revision: SourceRevision;
	sourceRoot: string;
	searched: string[];
	files: Array<{ path: string; sha256: string }>;
	hits: Array<{ symbol: string; path: string; line: number; text: string }>;
	absentFiles: string[];
	reason: string;
}

/** Inspect the supplied exact-revision tree, never the driver's source tree. */
export async function searchAdoptionSurface(root: string, revision: SourceRevision): Promise<SourceSurfaceEvidence> {
	const relativeRoot = "packages/coding-agent/src";
	const directory = path.join(root, relativeRoot);
	const namedFiles = ["session/live-project-move.ts", "commands/project-move.ts", "commands/mv.ts"];
	const patterns = [
		{ symbol: "applyMoveControl", pattern: /\bapplyMoveControl\b/ },
		{ symbol: "adoptProjectJournal", pattern: /\badoptProjectJournal\b/ },
		{ symbol: "mv command", pattern: /(?:name\s*:\s*["']mv["']|commands\/mv|command\(\s*["']mv["'])/ },
	];
	const files: SourceSurfaceEvidence["files"] = [];
	const hits: SourceSurfaceEvidence["hits"] = [];
	const present = new Set<string>();
	for await (const relative of new Bun.Glob("**/*.ts").scan({ cwd: directory, onlyFiles: true })) {
		present.add(relative);
		const text = await Bun.file(path.join(directory, relative)).text();
		const file = path.posix.join(relativeRoot, relative);
		files.push({ path: file, sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex") });
		if (["live-project-move.ts", "project-move.ts"].includes(path.basename(relative)))
			hits.push({ symbol: path.basename(relative), path: file, line: 1, text: "file present" });
		for (const [index, line] of text.split("\n").entries()) {
			for (const { symbol, pattern } of patterns) {
				if (pattern.test(line)) hits.push({ symbol, path: file, line: index + 1, text: line.trim() });
			}
		}
	}
	if (!files.length)
		throw new Error(`No TypeScript source files found under ${directory}; adoption reachability is unknown`);
	return {
		revision,
		sourceRoot: path.resolve(root),
		searched: ["applyMoveControl", "adoptProjectJournal", "live-project-move.ts", "project-move.ts", "mv command"],
		files,
		hits,
		absentFiles: namedFiles.filter(file => !present.has(file)).map(file => path.posix.join(relativeRoot, file)),
		reason: hits.length
			? "Adoption-related production code exists at the supplied revision; its real route must be driven"
			: "All searched adoption symbols, files and mv command registrations are absent from the supplied binary revision",
	};
}

/** A setter definition in agent-core alone cannot make the host's recovery reachable. */
export async function searchHeaderRecoverySurface(
	root: string,
	revision: SourceRevision,
): Promise<SourceSurfaceEvidence> {
	const relativeRoot = "packages/coding-agent/src";
	const directory = path.join(root, relativeRoot);
	const files: SourceSurfaceEvidence["files"] = [];
	const hits: SourceSurfaceEvidence["hits"] = [];
	const patterns = [
		{
			symbol: "setAssistantMessageEventInterceptor production caller",
			pattern: /\.\s*setAssistantMessageEventInterceptor\s*\(/g,
		},
		{
			symbol: "header-runaway recovery",
			pattern: /\b(?:new\s+\w*HeaderRunaway\w*|(?:this\.)?#?\w*[Hh]eaderRunaway\w*\s*\()/g,
		},
	];
	for await (const relative of new Bun.Glob("**/*.ts").scan({ cwd: directory, onlyFiles: true })) {
		const text = await Bun.file(path.join(directory, relative)).text();
		const file = path.posix.join(relativeRoot, relative);
		files.push({ path: file, sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex") });
		const lines = text.split("\n");
		for (const { symbol, pattern } of patterns) {
			for (const match of text.matchAll(pattern)) {
				const line = text.slice(0, match.index).split("\n").length;
				hits.push({ symbol, path: file, line, text: lines[line - 1].trim() });
			}
		}
	}
	if (!files.length)
		throw new Error(`No TypeScript source files found under ${directory}; header recovery reachability is unknown`);
	return {
		revision,
		sourceRoot: path.resolve(root),
		searched: patterns.map(({ symbol }) => symbol),
		files,
		hits,
		absentFiles: [],
		reason: hits.length
			? "Header recovery or its assistant interceptor caller exists at the supplied revision; its real route must be driven"
			: "No production assistant interceptor caller or header-runaway recovery exists in the supplied binary revision",
	};
}
