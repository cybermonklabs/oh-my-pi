/**
 * A partial census of the sites that read a provider error's code out of a response body or a stream frame, for
 * `test/error-code-census.test.ts`. It is a guard against the common shapes, not a proof that every read is found.
 *
 * What it sees: a function that reads an `error` or `code` member, directly from untyped data (`unknown`, `any`, a
 * record with a string index) or from a value cast to an anonymous shape in the same expression:
 * `body.error`, `body["code"]`, `(body as { code?: unknown }).code`, or `Reflect.get(body, "error")`. Such a function
 * counts as reading the code through the shared body reader when it calls one of {@link SHARED_READERS} (each reads
 * the code through `responseFailure`) anywhere inside it. Typed reads (an `AssistantMessageEvent`'s `error`, an
 * SDK's typed error, a cast of a thrown Error) are not counted as bodies. It reads pi-ai's sources except login and
 * usage APIs, the agent package (its compaction requests), Mnemopi (its remote completions and embeddings), and the
 * web search providers.
 *
 * What it cannot see (a read in one of these shapes escapes it):
 * - destructuring: `const { code } = body.error`;
 * - a read from a schema-decoded object: `const event = failureSchema(raw); event.error?.code`;
 * - a reader call whose result is discarded: the function is counted as reading the code if it calls the reader
 *   at all, whether or not that result reaches the error it builds;
 * - a variable cast: `const envelope = body as { error?: unknown }; envelope.error` (the cast and the read are in
 *   different expressions). Real site: `OpenAIHttpError.parseEnvelope` (`src/error/classes.ts:48`), which now
 *   takes the code through `responseErrorCode`;
 * - `in`-narrowing: `if ("error" in parsed) parsed.error.code`. Real site: `readConnectTrailerError`
 *   (`src/providers/devin.ts:944`), whose code is a Connect protocol code (`invalid_argument`, `unavailable`), not
 *   a provider refusal code.
 *
 * A gap of another kind: a failure built without reading the body at all leaves no member read to see. Real site:
 * Mnemopi's extraction client (`packages/mnemopi/src/core/extraction/client.ts`, `callApi`), which threw
 * `"<status> <statusText>"` for a failed response, so a refusal's code never reached the classifier; it now reads
 * the body through `responseErrorDetail`.
 *
 * Usage: `bun packages/ai/scripts/error-code-census.ts` prints every site it sees and whether it calls the reader.
 */
import * as path from "node:path";
import { type Node, Project, SyntaxKind, type Type } from "ts-morph";

/** The shared body reader's entry points; each reads the code through `responseFailure`. */
export const SHARED_READERS = ["responseErrorCode", "responseErrorDetail", "responseFailure"] as const;

/** Members of a body or frame whose read makes a site. */
const ERROR_MEMBERS = new Set(["error", "code"]);

/** The repository root, from this file. */
export const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

/** Source the census reads (relative to the repository root). */
export const CENSUS_ROOTS = [
	"packages/ai/src/**/*.ts",
	"packages/agent/src/**/*.ts",
	"packages/mnemopi/src/**/*.ts",
	"packages/coding-agent/src/web/search/**/*.ts",
] as const;

/**
 * Source outside the census, each with its reason: it reads no model response, or it is the reader itself.
 */
export const CENSUS_EXCLUDED: Readonly<Record<string, string>> = {
	"packages/ai/src/error/http-body.ts": "the shared body reader itself",
	"packages/ai/src/registry/oauth/": "login and token exchange: no model response",
	"packages/ai/src/usage/": "usage and quota APIs: no model response",
};

export interface ErrorSite {
	/** `file#function`, the site's stable id; `file` is relative to the repository root. */
	id: string;
	line: number;
	/** The members of a body or frame the function reads (`error`, `code`). */
	members: string[];
	/** Whether the function calls one of {@link SHARED_READERS}. */
	readsCode: boolean;
}

function isFunctionLike(node: Node): boolean {
	return (
		node.isKind(SyntaxKind.FunctionDeclaration) ||
		node.isKind(SyntaxKind.FunctionExpression) ||
		node.isKind(SyntaxKind.ArrowFunction) ||
		node.isKind(SyntaxKind.MethodDeclaration) ||
		node.isKind(SyntaxKind.Constructor) ||
		node.isKind(SyntaxKind.GetAccessor)
	);
}

/** A function's own name: its declared name, or the variable or property it is assigned to. */
function ownName(fn: Node): string | undefined {
	const declared = (fn as Node & { getName?: () => string | undefined }).getName?.();
	if (declared) return declared;
	const parent = fn.getParent();
	if (parent?.isKind(SyntaxKind.VariableDeclaration) || parent?.isKind(SyntaxKind.PropertyAssignment)) {
		return parent.getName();
	}
	return undefined;
}

/** `outer>inner` names for nested functions, `<anonymous>` where a function has none. */
function functionPath(fn: Node): string {
	const names: string[] = [];
	for (let current: Node | undefined = fn; current; current = current.getFirstAncestor(isFunctionLike)) {
		names.unshift(ownName(current) ?? "<anonymous>");
	}
	return names.join(">");
}

/** Whether `type` is an Error object (`Error` or a class or interface built on it): what a thrown error is. */
function isErrorObject(type: Type): boolean {
	if (type.isUnion()) return type.getUnionTypes().every(isErrorObject);
	if (type.getSymbol()?.getName() === "Error") return true;
	return type.getBaseTypes().some(isErrorObject);
}

/**
 * Whether `object` is a body or frame: untyped data (`unknown`, `any`, a record with a string index), or a value
 * cast to an anonymous shape (`(x as { code?: unknown }).code`), which is how untyped data is read field by field.
 * A cast of a thrown Error object reads the field its builder set, not a body, so it is no site.
 */
function isBodyRead(object: Node): boolean {
	const type = object.getType();
	if (type.isAny() || type.isUnknown() || type.getStringIndexType() !== undefined) return true;
	let inner: Node = object;
	while (inner.isKind(SyntaxKind.ParenthesizedExpression) || inner.isKind(SyntaxKind.NonNullExpression)) {
		inner = inner.getExpression();
	}
	if (!inner.isKind(SyntaxKind.AsExpression) || !type.isAnonymous()) return false;
	return !isErrorObject(inner.getExpression().getType());
}

function callsSharedReader(fn: Node): boolean {
	return fn.getDescendantsOfKind(SyntaxKind.CallExpression).some(call => {
		const callee = call.getExpression().getText().split(".").pop() ?? "";
		return (SHARED_READERS as readonly string[]).includes(callee);
	});
}

function excluded(relative: string): boolean {
	return Object.keys(CENSUS_EXCLUDED).some(prefix => relative.startsWith(prefix));
}

/** Every site in the census, sorted by id. */
export function findErrorSites(repoRoot = REPO_ROOT): ErrorSite[] {
	const project = new Project({ tsConfigFilePath: path.join(repoRoot, "packages/ai/tsconfig.json") });
	for (const root of CENSUS_ROOTS) project.addSourceFilesAtPaths(path.join(repoRoot, root));
	project.resolveSourceFileDependencies();
	const sites = new Map<Node, ErrorSite>();
	const note = (node: Node, member: string, relative: string): void => {
		const fn = node.getFirstAncestor(isFunctionLike);
		if (!fn) return;
		let site = sites.get(fn);
		if (!site) {
			site = {
				id: `${relative}#${functionPath(fn)}`,
				line: fn.getStartLineNumber(),
				members: [],
				readsCode: callsSharedReader(fn),
			};
			sites.set(fn, site);
		}
		if (!site.members.includes(member)) site.members.push(member);
	};
	const inCensus = (filePath: string): boolean =>
		CENSUS_ROOTS.some(root => filePath.includes(`/${root.split("/**")[0]}/`));
	for (const file of project.getSourceFiles()) {
		if (!inCensus(file.getFilePath())) continue;
		const relative = path.relative(repoRoot, file.getFilePath());
		if (excluded(relative)) continue;
		for (const access of file.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
			const member = access.getName();
			if (ERROR_MEMBERS.has(member) && isBodyRead(access.getExpression())) note(access, member, relative);
		}
		for (const access of file.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)) {
			const key = access.getArgumentExpression();
			if (!key?.isKind(SyntaxKind.StringLiteral)) continue;
			const member = key.getLiteralValue();
			if (ERROR_MEMBERS.has(member) && isBodyRead(access.getExpression())) note(access, member, relative);
		}
		for (const call of file.getDescendantsOfKind(SyntaxKind.CallExpression)) {
			if (call.getExpression().getText() !== "Reflect.get") continue;
			const key = call.getArguments()[1];
			if (!key?.isKind(SyntaxKind.StringLiteral)) continue;
			const member = key.getLiteralValue();
			if (ERROR_MEMBERS.has(member)) note(call, member, relative);
		}
	}
	return [...sites.values()].sort((a, b) => a.id.localeCompare(b.id));
}

if (import.meta.main) {
	for (const site of findErrorSites()) {
		console.log(`${site.readsCode ? "ok  " : "MISS"} ${site.id} (line ${site.line}; ${site.members.join(", ")})`);
	}
}
