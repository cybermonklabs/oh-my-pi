// oxlint-disable-next-line typescript/triple-slash-reference -- legacy virtual module declarations.
/// <reference path="./legacy-pi-virtual-modules.d.ts" />

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import type { ParseResult, ParserPlugin } from "@babel/parser";
import type * as BabelParser from "@babel/parser";
import {
	getLegacyPiExtensionCacheDbPath,
	isCompiledBinary,
	isRecord,
	logger,
	openSqliteDatabaseSync,
	stripWindowsExtendedLengthPathPrefix,
} from "@oh-my-pi/pi-utils";
import { registerPluginCacheInvalidator } from "../../discovery/helpers";
import { assertBunCanImport } from "../module-path";

const USE_BUNDLED_PI_MODULES = isCompiledBinary() || Boolean(process.env.PI_BUNDLED);

// === Bundled host modules (issue #3423) ===
//
// Bun 1.3.14 stopped exposing `--compile` extras through any filesystem-style
// API: `fs.existsSync`, `Bun.file().exists()`, `Bun.resolveSync`, and even
// `import("/$bunfs/...")` / `import("file:///$bunfs/...")` all fail for the
// embedded entries. Bun.plugin `onResolve` also no longer fires for transitive
// imports inside runtime-loaded extensions.
//
// Compiled binaries and npm bundles retain lazy loaders for host packages and
// serve requested surfaces through `omp-legacy-pi-bundled:<key>` synthetic modules.
// `scripts/legacy-pi-virtual-module.ts` derives literal dynamic-import edges
// from current package exports inside a Bun build plugin: no generated source
// or duplicate key list exists on disk. Deferring each host module evaluation
// avoids cycles with an extension-loading command that is itself in the
// retained package graph.
const BUNDLED_VIRTUAL_SCHEME = "omp-legacy-pi-bundled:";
const BUNDLED_VIRTUAL_NAMESPACE = "omp-legacy-pi-bundled";
const BUNDLED_HOST_NAMESPACE = "omp-legacy-pi-host";
const BUNDLED_HOST_SCHEME = `${BUNDLED_HOST_NAMESPACE}:`;
const TYPEBOX_BUNDLED_MODULE_KEY = "typebox";

type BundledModule = Readonly<Record<string, unknown>>;
type BundledModuleLoaders = Readonly<Record<string, () => Promise<BundledModule>>>;

interface LegacyPiResolveResult {
	path: string;
	namespace?: string;
}

interface BundledVirtualResolveResult {
	path: string;
	namespace: typeof BUNDLED_VIRTUAL_NAMESPACE | typeof BUNDLED_HOST_NAMESPACE;
}

interface ExtensionSpecifierReference {
	readonly kind: "import" | "require";
	readonly specifier: string;
	readonly start: number;
	readonly end: number;
}

function parseExtensionSource(source: string, importerPath: string): ParseResult {
	// Installing specifier hooks needs no parser; only a real source rewrite does.
	const { parse: parseBabel }: typeof BabelParser = require("@babel/parser");
	const extension = path.extname(importerPath).toLowerCase();
	const plugins: ParserPlugin[] = ["decorators-legacy", "explicitResourceManagement"];
	if (extension === ".ts" || extension === ".mts" || extension === ".cts" || extension === ".tsx") {
		plugins.push("typescript");
	}
	if (extension === ".jsx" || extension === ".tsx") {
		plugins.push("jsx");
	}

	try {
		return parseBabel(source, {
			sourceType: "unambiguous",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
			allowImportExportEverywhere: true,
			allowNewTargetOutsideFunction: true,
			allowSuperOutsideMethod: true,
			allowUndeclaredExports: true,
			errorRecovery: true,
			plugins,
		});
	} catch (error) {
		throw new Error(
			`Failed to parse extension source for dependency rewriting: ${importerPath}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

const REQUIRE_BINDING = 1 << 0;
const EXPORTS_BINDING = 1 << 1;
const MODULE_BINDING = 1 << 2;

interface StructuralAstNode {
	readonly type: string;
	readonly [key: string]: unknown;
}

interface BindingScope {
	readonly parent: BindingScope | null;
	readonly ownsVarBindings: boolean;
	bindings: number;
}

interface ScopedAstNode {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope;
	readonly order: number;
}

interface ScopeWalkItem {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope | null;
	readonly parent: StructuralAstNode | null;
	readonly parentKey: string | null;
}

function asAstNode(value: unknown): StructuralAstNode | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const candidate = value as { readonly type?: unknown };
	return typeof candidate.type === "string" ? (candidate as StructuralAstNode) : null;
}

function nodeArray(node: StructuralAstNode, key: string): readonly unknown[] | null {
	const value = node[key];
	return Array.isArray(value) ? value : null;
}

function nodeArgument(node: StructuralAstNode | null, index: number): StructuralAstNode | null {
	if (!node) return null;
	const values = nodeArray(node, "arguments");
	return values ? asAstNode(values[index]) : null;
}

function isIdentifier(node: StructuralAstNode | null, name: string): boolean {
	return node?.type === "Identifier" && node.name === name;
}

function trackedBinding(name: unknown): number {
	switch (name) {
		case "require":
			return REQUIRE_BINDING;
		case "exports":
			return EXPORTS_BINDING;
		case "module":
			return MODULE_BINDING;
		default:
			return 0;
	}
}

function addPatternBindings(scope: BindingScope, pattern: unknown): void {
	const stack: unknown[] = [pattern];
	while (stack.length > 0) {
		const node = asAstNode(stack.pop());
		if (!node) continue;
		switch (node.type) {
			case "Identifier":
				scope.bindings |= trackedBinding(node.name);
				break;
			case "AssignmentPattern":
				stack.push(node.left);
				break;
			case "RestElement":
				stack.push(node.argument);
				break;
			case "ArrayPattern": {
				const elements = nodeArray(node, "elements");
				if (elements) stack.push(...elements);
				break;
			}
			case "ObjectPattern": {
				const properties = nodeArray(node, "properties");
				if (!properties) break;
				for (const value of properties) {
					const property = asAstNode(value);
					if (!property) continue;
					stack.push(property.type === "RestElement" ? property.argument : property.value);
				}
				break;
			}
			case "TSParameterProperty":
				stack.push(node.parameter);
				break;
		}
	}
}

function isFunctionScopeNode(node: StructuralAstNode): boolean {
	switch (node.type) {
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
		case "ObjectMethod":
		case "ClassMethod":
		case "ClassPrivateMethod":
		case "TSDeclareFunction":
		case "TSDeclareMethod":
		case "DeclareFunction":
			return true;
		default:
			return false;
	}
}

function isFunctionDeclarationNode(node: StructuralAstNode): boolean {
	return node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction" || node.type === "DeclareFunction";
}

function isClassScopeNode(node: StructuralAstNode): boolean {
	return node.type === "ClassDeclaration" || node.type === "ClassExpression";
}

function scopeKind(node: StructuralAstNode, parent: StructuralAstNode | null, parentKey: string | null): 0 | 1 | 2 {
	if (
		node.type === "Program" ||
		isFunctionScopeNode(node) ||
		node.type === "StaticBlock" ||
		node.type === "TSModuleBlock"
	) {
		return 2;
	}
	if (
		isClassScopeNode(node) ||
		node.type === "CatchClause" ||
		node.type === "ForStatement" ||
		node.type === "ForInStatement" ||
		node.type === "ForOfStatement" ||
		node.type === "SwitchStatement"
	) {
		return 1;
	}
	if (node.type === "BlockStatement" && !(parent && isFunctionScopeNode(parent) && parentKey === "body")) {
		return 1;
	}
	return 0;
}

function nearestVarScope(scope: BindingScope): BindingScope {
	let current = scope;
	while (!current.ownsVarBindings && current.parent) current = current.parent;
	return current;
}

function registerOuterDeclaration(node: StructuralAstNode, scope: BindingScope | null): void {
	if (!scope) return;
	if (
		(isFunctionDeclarationNode(node) && node.type !== "TSDeclareFunction" && node.type !== "DeclareFunction") ||
		(node.type === "ClassDeclaration" && node.declare !== true)
	) {
		addPatternBindings(scope, node.id);
	}
}

function registerScopeBindings(node: StructuralAstNode, scope: BindingScope): void {
	if (isFunctionScopeNode(node)) {
		addPatternBindings(scope, node.id);
		const parameters = nodeArray(node, "params");
		if (parameters) {
			for (const parameter of parameters) addPatternBindings(scope, parameter);
		}
	}
	if (isClassScopeNode(node)) addPatternBindings(scope, node.id);
	if (node.type === "CatchClause") addPatternBindings(scope, node.param);

	if (node.type === "ImportDeclaration") {
		const specifiers = nodeArray(node, "specifiers");
		if (specifiers) {
			for (const value of specifiers) {
				const specifier = asAstNode(value);
				if (specifier) addPatternBindings(scope, specifier.local);
			}
		}
	} else if (node.type === "TSImportEqualsDeclaration") {
		addPatternBindings(scope, node.id);
	} else if (node.type === "VariableDeclaration") {
		const target = node.kind === "var" ? nearestVarScope(scope) : scope;
		const declarations = nodeArray(node, "declarations");
		if (declarations) {
			for (const value of declarations) {
				const declaration = asAstNode(value);
				if (declaration) addPatternBindings(target, declaration.id);
			}
		}
	}
}

function isAstMetadataKey(key: string): boolean {
	switch (key) {
		case "loc":
		case "extra":
		case "range":
		case "comments":
		case "tokens":
		case "errors":
		case "leadingComments":
		case "trailingComments":
		case "innerComments":
		case "parent":
		case "parentPath":
		case "scope":
		case "hub":
			return true;
		default:
			return false;
	}
}

function scopeForChild(
	node: StructuralAstNode,
	key: string,
	outerScope: BindingScope | null,
	nodeScope: BindingScope,
): BindingScope {
	if (node.type === "SwitchStatement" && key === "discriminant") {
		return outerScope ?? nodeScope;
	}
	if (isFunctionScopeNode(node) && (key === "key" || key === "decorators")) {
		return outerScope ?? nodeScope;
	}
	if (isClassScopeNode(node) && key === "decorators") {
		return outerScope ?? nodeScope;
	}
	return nodeScope;
}

/**
 * Builds only the lexical information needed by legacy extension rewriting.
 * Scope frames are fully populated before selected nodes are returned, so
 * hoisted and TDZ bindings behave independently of textual declaration order.
 */
function collectScopedAstNodes(root: unknown, select: (node: StructuralAstNode) => boolean): ScopedAstNode[] {
	const rootNode = asAstNode(root);
	if (!rootNode) return [];

	const selected: ScopedAstNode[] = [];
	const stack: ScopeWalkItem[] = [{ node: rootNode, scope: null, parent: null, parentKey: null }];
	const seen = new WeakSet<object>();
	let order = 0;
	while (stack.length > 0) {
		const item = stack.pop();
		if (!item || seen.has(item.node)) continue;
		seen.add(item.node);

		registerOuterDeclaration(item.node, item.scope);
		const kind = scopeKind(item.node, item.parent, item.parentKey);
		const activeScope: BindingScope | null =
			kind === 0
				? item.scope
				: {
						parent: item.scope,
						ownsVarBindings: kind === 2,
						bindings: 0,
					};
		if (activeScope) {
			registerScopeBindings(item.node, activeScope);
			if (select(item.node)) selected.push({ node: item.node, scope: activeScope, order });
		}
		order++;

		for (const key in item.node) {
			if (isAstMetadataKey(key)) continue;
			const childScope = activeScope ? scopeForChild(item.node, key, item.scope, activeScope) : null;
			const value = item.node[key];
			if (Array.isArray(value)) {
				for (const element of value) {
					const child = asAstNode(element);
					if (child) stack.push({ node: child, scope: childScope, parent: item.node, parentKey: key });
				}
			} else {
				const child = asAstNode(value);
				if (child) stack.push({ node: child, scope: childScope, parent: item.node, parentKey: key });
			}
		}
	}

	selected.sort((left, right) => {
		const leftStart = typeof left.node.start === "number" ? left.node.start : Number.MAX_SAFE_INTEGER;
		const rightStart = typeof right.node.start === "number" ? right.node.start : Number.MAX_SAFE_INTEGER;
		return leftStart - rightStart || left.order - right.order;
	});
	return selected;
}

function scopeHasBinding(scope: BindingScope, binding: number): boolean {
	let current: BindingScope | null = scope;
	while (current) {
		if ((current.bindings & binding) !== 0) return true;
		current = current.parent;
	}
	return false;
}

function isSpecifierReferenceNode(node: StructuralAstNode): boolean {
	switch (node.type) {
		case "ImportDeclaration":
		case "ExportNamedDeclaration":
		case "ExportAllDeclaration":
		case "ImportExpression":
		case "TSImportEqualsDeclaration":
		case "CallExpression":
			return true;
		default:
			return false;
	}
}

function isUncomputedMember(node: StructuralAstNode | null, objectName: string, propertyName: string): boolean {
	if (node?.type !== "MemberExpression" || node.computed === true) return false;
	return isIdentifier(asAstNode(node.object), objectName) && isIdentifier(asAstNode(node.property), propertyName);
}

function isUnshadowedExportsTarget(node: StructuralAstNode | null, scope: BindingScope): boolean {
	return (
		(isIdentifier(node, "exports") && !scopeHasBinding(scope, EXPORTS_BINDING)) ||
		(isUncomputedMember(node, "module", "exports") && !scopeHasBinding(scope, MODULE_BINDING))
	);
}

function isGlobalRequireCall(node: StructuralAstNode | null, scope: BindingScope): boolean {
	return (
		node?.type === "CallExpression" &&
		isIdentifier(asAstNode(node.callee), "require") &&
		!scopeHasBinding(scope, REQUIRE_BINDING)
	);
}

/**
 * Whether `node` is a `createRequire(...)` factory call imported from
 * `node:module` (or its `module` alias).
 */
function isCreateRequireInvocation(
	node: StructuralAstNode | null,
	createRequireBindings: ReadonlySet<string>,
	moduleNamespaceBindings: ReadonlySet<string>,
): boolean {
	if (node?.type !== "CallExpression") return false;
	const callee = asAstNode(node.callee);
	if (callee?.type === "Identifier" && typeof callee.name === "string") {
		return createRequireBindings.has(callee.name);
	}
	if (callee?.type !== "MemberExpression" || staticMemberPropertyName(callee) !== "createRequire") return false;
	const object = asAstNode(callee.object);
	return object?.type === "Identifier" && typeof object.name === "string" && moduleNamespaceBindings.has(object.name);
}

function staticMemberPropertyName(node: StructuralAstNode): string | null {
	const property = asAstNode(node.property);
	if (node.computed !== true && property?.type === "Identifier" && typeof property.name === "string") {
		return property.name;
	}
	if (node.computed === true && property?.type === "StringLiteral" && typeof property.value === "string") {
		return property.value;
	}
	return null;
}

/** A span of extension source text. */
interface SourceSpan {
	readonly start: number;
	readonly end: number;
}

/** `import.meta.url`, `import.meta.filename` or `__filename`: the module's own location. */
function isOwnModuleLocation(node: StructuralAstNode | null): boolean {
	if (isIdentifier(node, "__filename")) return true;
	if (node?.type !== "MemberExpression") return false;
	const object = asAstNode(node.object);
	const name = staticMemberPropertyName(node);
	return (
		object?.type === "MetaProperty" &&
		isIdentifier(asAstNode(object.meta), "import") &&
		isIdentifier(asAstNode(object.property), "meta") &&
		(name === "url" || name === "filename")
	);
}

/**
 * Whether a `createRequire` base is the module itself: its own location, or one
 * call or `new` over it (`fileURLToPath(import.meta.url)`, `new URL(import.meta.url)`).
 */
function isOwnModuleBase(node: StructuralAstNode | null): boolean {
	if (node?.type === "CallExpression" || node?.type === "NewExpression") {
		return isOwnModuleLocation(nodeArgument(node, 0));
	}
	return isOwnModuleLocation(node);
}

interface ExtensionSourceReferences {
	readonly references: ExtensionSpecifierReference[];
	/** The callee of each `createRequire` call whose base is the module itself. */
	readonly ownCreateRequireCallees: SourceSpan[];
}

function collectExtensionSpecifierReferences(
	source: string,
	importerPath: string,
	ast: ParseResult = parseExtensionSource(source, importerPath),
): ExtensionSourceReferences {
	const references: ExtensionSpecifierReference[] = [];
	const ownCreateRequireCallees: SourceSpan[] = [];
	const record = (kind: ExtensionSpecifierReference["kind"], literal: unknown): void => {
		const node = asAstNode(literal);
		if (
			node?.type === "StringLiteral" &&
			typeof node.value === "string" &&
			typeof node.start === "number" &&
			typeof node.end === "number"
		) {
			references.push({ kind, specifier: node.value, start: node.start, end: node.end });
		}
	};
	const createRequireBindings = new Set<string>();
	const moduleNamespaceBindings = new Set<string>();
	for (const { node } of collectScopedAstNodes(ast, candidate => candidate.type === "ImportDeclaration")) {
		const source = asAstNode(node.source);
		if (source?.type !== "StringLiteral" || (source.value !== "node:module" && source.value !== "module")) continue;
		for (const value of Array.isArray(node.specifiers) ? node.specifiers : []) {
			const specifier = asAstNode(value);
			const local = asAstNode(specifier?.local);
			if (local?.type !== "Identifier" || typeof local.name !== "string") continue;
			// A default import of `node:module` is the module object, as a namespace import is.
			if (specifier?.type === "ImportNamespaceSpecifier" || specifier?.type === "ImportDefaultSpecifier") {
				moduleNamespaceBindings.add(local.name);
			} else if (specifier?.type === "ImportSpecifier") {
				const imported = asAstNode(specifier.imported);
				if (
					(imported?.type === "Identifier" && imported.name === "createRequire") ||
					(imported?.type === "StringLiteral" && imported.value === "createRequire")
				) {
					createRequireBindings.add(local.name);
				}
			}
		}
	}
	for (const { node, scope } of collectScopedAstNodes(ast, isSpecifierReferenceNode)) {
		if (
			node.type === "ImportDeclaration" ||
			node.type === "ExportNamedDeclaration" ||
			node.type === "ExportAllDeclaration"
		) {
			record("import", node.source);
		} else if (node.type === "ImportExpression") {
			record("import", node.source);
		} else if (node.type === "TSImportEqualsDeclaration") {
			const moduleReference = asAstNode(node.moduleReference);
			if (moduleReference?.type === "TSExternalModuleReference") {
				record("require", moduleReference.expression);
			}
		} else if (node.type === "CallExpression") {
			const callee = asAstNode(node.callee);
			if (
				isCreateRequireInvocation(node, createRequireBindings, moduleNamespaceBindings) &&
				isOwnModuleBase(nodeArgument(node, 0)) &&
				typeof callee?.start === "number" &&
				typeof callee.end === "number"
			) {
				ownCreateRequireCallees.push({ start: callee.start, end: callee.end });
			}
			if (callee?.type === "Import") {
				record("import", nodeArgument(node, 0));
			} else if (isIdentifier(callee, "require") && !scopeHasBinding(scope, REQUIRE_BINDING)) {
				record("require", nodeArgument(node, 0));
			} else if (isCreateRequireInvocation(callee, createRequireBindings, moduleNamespaceBindings)) {
				// `createRequire(base)(spec)` — pin the invoked bare dependency so it
				// loads without a runtime `node_modules` lookup, and a package
				// `imports` alias when `base` is the module itself, whose package then
				// holds the alias. Relative specifiers resolve against `base`, which
				// is not rewritten, so they stay as written.
				const argument = nodeArgument(node, 0);
				if (
					argument?.type === "StringLiteral" &&
					typeof argument.value === "string" &&
					(isBareExtensionDependencySpecifier(argument.value) ||
						(argument.value.startsWith("#") && isOwnModuleBase(nodeArgument(callee, 0))))
				) {
					record("require", argument);
				}
			}
		}
	}
	return { references, ownCreateRequireCallees };
}

const EXTENSION_PARSE_CACHE_SCHEMA_VERSION = 3;
// Part of every cache key: a change to what the analysis records for the same
// source moves it, so an analysis cached under an earlier rule is never read
// back. Unlike the schema version, it keeps the table, its columns and the rows
// that other omp versions sharing the cache still read under their own keys.
// Revision 1 records `createRequire` calls bound to the module itself, and their
// `#imports` targets (keys before it had no revision).
const EXTENSION_SOURCE_ANALYSIS_REVISION = 1;
const CREATE_EXTENSION_PARSE_CACHE_TABLE =
	"CREATE TABLE IF NOT EXISTS extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)";
const EXTENSION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const EXTENSION_PARSE_CACHE_MAX_ENTRIES = 10_000;

interface ExtensionSourceAnalysis {
	readonly sourceType: "script" | "module";
	readonly references: readonly ExtensionSpecifierReference[];
	/** The callee of each `createRequire` call whose base is the module itself. */
	readonly ownCreateRequireCallees: readonly SourceSpan[];
	/** Script source with an unshadowed `require(...)`, `exports`, or `module.exports` use. Always false for modules. */
	readonly hasCommonJsSyntax: boolean;
}

interface ExtensionParseCacheRow {
	source_type: "script" | "module";
	references: string;
	commonjs_syntax: number;
}

let extensionParseCacheDb: Database | null | undefined;
const extensionSourceAnalysisCache = new Map<string, ExtensionSourceAnalysis>();

function extensionParseCacheKey(source: string, importerPath: string): string {
	return `${EXTENSION_PARSE_CACHE_SCHEMA_VERSION}:${EXTENSION_SOURCE_ANALYSIS_REVISION}:${path.extname(importerPath).toLowerCase()}:${Bun.hash(source).toString(16)}`;
}

function getExtensionParseCacheDb(): Database | null {
	if (extensionParseCacheDb !== undefined) return extensionParseCacheDb;
	try {
		const cachePath = getLegacyPiExtensionCacheDbPath();
		try {
			if (fs.statSync(cachePath).size > EXTENSION_PARSE_CACHE_MAX_BYTES) {
				// Remove the full WAL set, not just the main db. A leftover
				// `-wal`/`-shm` pair still owned by a concurrent omp process is
				// adopted by this fresh connection; when that `-wal` has
				// uncheckpointed frames (the normal case while another omp is
				// writing its own cache entries), `journal_mode=WAL` fails with
				// SQLITE_IOERR — disabling the parse cache for the whole process
				// and forcing a reparse of every extension on startup. See #9549.
				for (const suffix of ["", "-wal", "-shm"]) {
					fs.rmSync(`${cachePath}${suffix}`, { force: true });
				}
			}
		} catch {
			// A missing or unreadable cache is a cold cache.
		}
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		// `openSqliteDatabaseSync` installs the lock shim before the open (#15586), so a process that
		// loads legacy extensions without the CLI entry (an SDK host, a test child) locks this cache as
		// the other omp processes sharing it do, and it sets the busy handler before any lock-taking
		// statement (incl. `PRAGMA journal_mode=WAL`, which takes an exclusive lock during WAL
		// recovery; #2421). WAL + synchronous=NORMAL avoids the per-entry journal create/delete + fsync
		// churn that serialized this cache behind concurrent omp startups and blocked the event loop
		// for ~20s (#9549).
		const db = openSqliteDatabaseSync(cachePath, db => {
			db.run("PRAGMA journal_mode=WAL");
			db.run("PRAGMA synchronous=NORMAL");
			const schemaVersion = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
			if (schemaVersion === EXTENSION_PARSE_CACHE_SCHEMA_VERSION) {
				db.run(CREATE_EXTENSION_PARSE_CACHE_TABLE);
			} else {
				db.transaction(() => {
					db.run("DROP TABLE IF EXISTS extension_parse_cache");
					db.run(CREATE_EXTENSION_PARSE_CACHE_TABLE);
					db.run(`PRAGMA user_version = ${EXTENSION_PARSE_CACHE_SCHEMA_VERSION}`);
				})();
			}
			return db;
		});
		extensionParseCacheDb = db;
		return db;
	} catch (error) {
		logger.debug("legacy Pi extension parse cache unavailable", {
			error: error instanceof Error ? error.message : String(error),
		});
		extensionParseCacheDb = null;
		return null;
	}
}

/**
 * Test seam: whether the extension parse cache opened successfully. Exercises
 * the real eviction + open path, including full WAL-set cleanup on oversized
 * caches (#9549).
 */
export function __isExtensionParseCacheAvailableForTests(): boolean {
	return getExtensionParseCacheDb() !== null;
}

/**
 * Test seam: close the process-wide extension parse cache connection so the
 * next analysis reopens it at the then-current cache path. Tests that
 * relocate the home/cache root must call this before deleting that root:
 * Windows refuses to remove a directory holding an open SQLite db/WAL set.
 */
export function __closeExtensionParseCacheForTests(): void {
	extensionParseCacheDb?.close();
	extensionParseCacheDb = undefined;
}

function parseCachedAnalysis(row: ExtensionParseCacheRow): ExtensionSourceAnalysis | null {
	try {
		if (row.source_type !== "script" && row.source_type !== "module") return null;
		const stored = JSON.parse(row.references) as unknown;
		if (!isRecord(stored)) return null;
		const { references, ownCreateRequireCallees } = stored;
		if (
			!Array.isArray(references) ||
			!references.every(
				reference =>
					reference &&
					typeof reference === "object" &&
					(reference.kind === "import" || reference.kind === "require") &&
					typeof reference.specifier === "string" &&
					typeof reference.start === "number" &&
					typeof reference.end === "number",
			) ||
			!Array.isArray(ownCreateRequireCallees) ||
			!ownCreateRequireCallees.every(
				span => span && typeof span === "object" && typeof span.start === "number" && typeof span.end === "number",
			)
		) {
			return null;
		}
		return {
			sourceType: row.source_type,
			references: references as ExtensionSpecifierReference[],
			ownCreateRequireCallees: ownCreateRequireCallees as SourceSpan[],
			hasCommonJsSyntax: row.commonjs_syntax === 1,
		};
	} catch {
		return null;
	}
}

function writeExtensionSourceAnalysis(cacheKey: string, analysis: ExtensionSourceAnalysis): void {
	void Promise.resolve()
		.then(() => {
			const db = getExtensionParseCacheDb();
			if (!db) return;
			// The `references` column holds both recorded lists of the analysis.
			db.run(
				"INSERT OR REPLACE INTO extension_parse_cache (cache_key, source_type, [references], commonjs_syntax) VALUES (?, ?, ?, ?)",
				[
					cacheKey,
					analysis.sourceType,
					JSON.stringify({
						references: analysis.references,
						ownCreateRequireCallees: analysis.ownCreateRequireCallees,
					}),
					analysis.hasCommonJsSyntax ? 1 : 0,
				],
			);
			const count =
				db.query<{ count: number }, []>("SELECT count(*) AS count FROM extension_parse_cache").get()?.count ?? 0;
			if (count > EXTENSION_PARSE_CACHE_MAX_ENTRIES) {
				db.run("DELETE FROM extension_parse_cache");
			}
		})
		.catch(error => {
			logger.debug("legacy Pi extension parse cache write failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
}

function getExtensionSourceAnalysis(source: string, importerPath: string): ExtensionSourceAnalysis {
	const cacheKey = extensionParseCacheKey(source, importerPath);
	const memoryCached = extensionSourceAnalysisCache.get(cacheKey);
	if (memoryCached) return memoryCached;

	const db = getExtensionParseCacheDb();
	try {
		const row = db
			?.query<ExtensionParseCacheRow, [string]>(
				"SELECT source_type, [references], commonjs_syntax FROM extension_parse_cache WHERE cache_key = ?",
			)
			.get(cacheKey);
		if (row) {
			const cached = parseCachedAnalysis(row);
			if (cached) {
				extensionSourceAnalysisCache.set(cacheKey, cached);
				return cached;
			}
		}
	} catch (error) {
		logger.debug("legacy Pi extension parse cache read failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const ast = parseExtensionSource(source, importerPath);
	const sourceType = ast.program.sourceType;
	const analysis: ExtensionSourceAnalysis = {
		sourceType,
		...collectExtensionSpecifierReferences(source, importerPath, ast),
		hasCommonJsSyntax:
			sourceType === "script" &&
			collectScopedAstNodes(ast, node => node.type === "CallExpression" || node.type === "MemberExpression").some(
				({ node, scope }) => {
					if (isGlobalRequireCall(node, scope)) return true;
					if (node.type !== "MemberExpression") return false;
					return (
						isUnshadowedExportsTarget(node, scope) || isUnshadowedExportsTarget(asAstNode(node.object), scope)
					);
				},
			),
	};
	extensionSourceAnalysisCache.set(cacheKey, analysis);
	writeExtensionSourceAnalysis(cacheKey, analysis);
	return analysis;
}

/**
 * Replace source spans from the end backwards: a specifier replacement writes a
 * string literal, a `raw` one writes code as given.
 */
function applySpecifierReplacements(
	source: string,
	replacements: ReadonlyArray<SourceSpan & { readonly replacement: string; readonly raw?: boolean }>,
): string {
	let rewritten = source;
	for (const reference of [...replacements].sort((left, right) => right.start - left.start)) {
		const text = reference.raw ? reference.replacement : JSON.stringify(reference.replacement);
		rewritten = `${rewritten.slice(0, reference.start)}${text}${rewritten.slice(reference.end)}`;
	}
	return rewritten;
}

const loadedBundledModules: Record<string, BundledModule> = {};
let bundledModuleLoadersPromise: Promise<BundledModuleLoaders> | null = null;

/** Load the build-supplied registry without evaluating unrelated host modules. */
function ensureBundledModuleLoadersLoaded(): Promise<BundledModuleLoaders> {
	if (!USE_BUNDLED_PI_MODULES) {
		return Promise.reject(new Error("omp:legacy-pi-shim: bundled modules are only available in bundled mode"));
	}
	if (!bundledModuleLoadersPromise) {
		// This virtual module exists only in compiled/npm builds; source mode cannot import it statically.
		bundledModuleLoadersPromise = import("omp-legacy-pi-modules").then(module => module.BUNDLED_PI_MODULE_LOADERS);
	}
	return bundledModuleLoadersPromise;
}

async function loadBundledModule(moduleKey: string): Promise<BundledModule> {
	const existing = loadedBundledModules[moduleKey];
	if (existing) return existing;
	const loaders = await ensureBundledModuleLoadersLoaded();
	const loader = loaders[moduleKey];
	if (!loader) {
		throw new Error(`omp:legacy-pi-shim: no bundled module registered for ${moduleKey}`);
	}
	const module = await loader();
	loadedBundledModules[moduleKey] = module;
	return module;
}

function bundledModuleVirtualSpecifier(moduleKey: string): string {
	return `${BUNDLED_VIRTUAL_SCHEME}${moduleKey}`;
}

function isBundledVirtualSpecifier(value: string): boolean {
	return value.startsWith(BUNDLED_VIRTUAL_SCHEME);
}

function toLegacyPiResolveResult(resolvedPath: string): LegacyPiResolveResult {
	if (isBundledVirtualSpecifier(resolvedPath)) {
		const registryKey = resolvedPath.slice(BUNDLED_VIRTUAL_SCHEME.length);
		return { path: registryKey, namespace: BUNDLED_VIRTUAL_NAMESPACE };
	}
	return { path: resolvedPath };
}

/** Maps a bundled virtual specifier or registry key to Bun's plugin namespace shape. */
function resolveBundledVirtualSpecifier(
	specifier: string,
	namespace: BundledVirtualResolveResult["namespace"] = BUNDLED_VIRTUAL_NAMESPACE,
): BundledVirtualResolveResult {
	const scheme = `${namespace}:`;
	const registryKey = specifier.startsWith(scheme) ? specifier.slice(scheme.length) : specifier;
	if (!registryKey) {
		throw new Error("omp:legacy-pi-shim: bundled virtual specifier has no registry key");
	}
	return { path: registryKey, namespace };
}

// Canonical scope for in-process pi packages. Plugins published against any of
// the aliased scopes below (mariozechner's original publish, earendil-works'
// fork, or the canonical @oh-my-pi scope itself) are remapped to this scope and
// resolved against the bundled copy that ships inside the omp binary. This
// keeps plugins running against the exact runtime state of the host (single
// module registry, single tool registry, etc.) regardless of which historical
// scope name they happened to declare in their peerDependencies.
const CANONICAL_PI_SCOPE = "@oh-my-pi";

// Scopes that have historically been used to publish (or alias) internal host
// packages. `@oh-my-pi` is intentionally included so direct
// canonical imports still pass through the same host-bundled package resolution
// path instead of pulling a duplicate copy from plugin node_modules.
const PI_SCOPE_ALIASES = ["oh-my-pi", "mariozechner", "earendil-works"] as const;

// Internal host package basenames bundled inside the omp binary.
const PI_PACKAGE_NAMES = [
	"pi-agent-core",
	"pi-ai",
	"pi-catalog",
	"pi-coding-agent",
	"pi-natives",
	"pi-tui",
	"pi-utils",
] as const;

const PI_SCOPE_ALTERNATION = PI_SCOPE_ALIASES.join("|");
const PI_PACKAGE_ALTERNATION = PI_PACKAGE_NAMES.join("|");

// Upstream `@mariozechner/*` packages exposed a few subpaths at the package
// root that we relocated under a different folder. Each entry rewrites
// `<pkg>/<from>` → `<pkg>/<to>` after the scope has been canonicalised, so
// plugins importing the upstream layout still resolve to a real file in our
// bundled copy. Entries ending in `/` rewrite the whole subtree; add new
// `pkg/from -> pkg/to` pairs whenever an upstream-only subpath breaks resolution.
const PI_SUBPATH_REMAPS: ReadonlyMap<string, string> = new Map<string, string>([
	["pi-ai/utils/oauth", "pi-ai/oauth"],
	["pi-ai/utils/oauth/", "pi-ai/oauth/"],
	["pi-ai/compat", "pi-ai"],
]);

function remapLegacyPiSubpath(rest: string): string {
	const exact = PI_SUBPATH_REMAPS.get(rest);
	if (exact) {
		return exact;
	}

	for (const [from, to] of PI_SUBPATH_REMAPS) {
		if (from.endsWith("/") && rest.startsWith(from)) {
			return `${to}${rest.slice(from.length)}`;
		}
	}

	return rest;
}

const LEGACY_PI_SPECIFIER_FILTER = new RegExp(`^@(?:${PI_SCOPE_ALTERNATION})/(?:${PI_PACKAGE_ALTERNATION})(?:/.*)?$`);
const resolvedSpecifierFallbacks = new Map<string, string>();
const SOURCE_MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const SUPPORTED_PACKAGE_IMPORT_CONDITIONS = new Set(["bun", "node", "import", "default"]);
const SUPPORTED_PACKAGE_REQUIRE_CONDITIONS = new Set(["bun", "node", "require", "default"]);
const packageRootCache = new Map<string, string | null>();
const packageImportsCache = new Map<string, Record<string, unknown> | null>();
const nodePackageRootCache = new Map<string, Promise<string | null>>();
const packageManifestCache = new Map<string, Promise<Record<string, unknown> | null>>();
const bareDependencyResolutionCache = new Map<string, Promise<string | null>>();
const bareRequireResolutionCache = new Map<string, Promise<string | null>>();
const realpathCache = new Map<string, Promise<string>>();
const nativeAddonResolutionCache = new Map<string, Promise<string | null>>();
const nativeAddonRequireScanCache = new Map<string, Promise<boolean>>();

function clearLegacyPiResolutionCaches(): void {
	resolvedSpecifierFallbacks.clear();
	packageRootCache.clear();
	packageImportsCache.clear();
	nodePackageRootCache.clear();
	packageManifestCache.clear();
	bareDependencyResolutionCache.clear();
	bareRequireResolutionCache.clear();
	nativeAddonResolutionCache.clear();
	nativeAddonRequireScanCache.clear();
	realpathCache.clear();
}

registerPluginCacheInvalidator(clearLegacyPiResolutionCaches);
const PACKAGE_IMPORT_EXCLUDED = Symbol("packageImportExcluded");

// Extensions importing TypeBox directly are redirected to omptype's TypeBox
// facade, keeping legacy builders while producing callable omptype schemas at
// the tool wire boundary. Submodules such as `@sinclair/typebox/compiler` are
// intentionally not remapped: plugins relying on those TypeBox-only APIs must
// vendor TypeBox directly.
const TYPEBOX_SPECIFIER_FILTER = /^(?:@sinclair\/typebox|typebox)$/;

// Compat-shim path resolution. In compiled-binary mode every bundled surface
// is served through the `omp-legacy-pi-bundled:` virtual namespace (see the
// bundled-module block above) — bunfs paths are unreachable on Bun 1.3.14+, so the
// pre-#3423 helpers that derived `/$bunfs/root/...` paths from
// `import.meta.dir` are gone. Dev / source-link / installed-package modes
// still need a real filesystem path for the source shims, which
// `sourceShimPath` computes either from the npm prebuilt `dist/cli.js`
// bundle (`PI_BUNDLED=true`) or directly from the monorepo source tree.

/**
 * Compute the package root for the npm prebuilt `dist/cli.js` bundle.
 *
 * `bundle-dist.ts` defines `process.env.PI_BUNDLED="true"`; after bundling,
 * `import.meta.dir` points at `<package>/dist`. Do not resolve the package via
 * bare `@oh-my-pi/pi-coding-agent` here: from a global install Bun can pick an
 * older cache entry, recreating mixed-runtime plugin loading.
 */
export function __computeBundledSelfPackageRoot(metaDir: string, pathImpl: typeof path = path): string {
	const normalizedMetaDir = pathImpl.normalize(metaDir);
	if (pathImpl.basename(normalizedMetaDir) === "dist") {
		return pathImpl.resolve(metaDir, "..");
	}

	const pluginsDirSuffix = pathImpl.join("src", "extensibility", "plugins");
	if (normalizedMetaDir.endsWith(pluginsDirSuffix)) {
		return pathImpl.resolve(metaDir, "..", "..", "..");
	}

	return pathImpl.resolve(metaDir);
}

function resolveBundledSelfPackageRoot(): string | undefined {
	if (!process.env.PI_BUNDLED) return undefined;
	return __computeBundledSelfPackageRoot(import.meta.dir);
}

const BUNDLED_SELF_PACKAGE_ROOT = resolveBundledSelfPackageRoot();

function sourceShimPath(file: string): string {
	return BUNDLED_SELF_PACKAGE_ROOT
		? path.join(BUNDLED_SELF_PACKAGE_ROOT, "src", "extensibility", file)
		: path.resolve(import.meta.dir, "..", file);
}

/**
 * Resolve the coding-agent compatibility surface that composes omptype's
 * TypeBox facade with legacy `Type.Unsafe`, then drop the remap when that
 * entrypoint is missing.
 *
 * In compiled binaries and npm bundles the surface is served through the
 * `omp-legacy-pi-bundled:` virtual namespace (issue #3423). Dev and source SDK
 * imports use the shipped source module.
 *
 * Exported for tests; production callers use `TYPEBOX_SHIM_PATH`.
 */
export function __resolveTypeBoxShimPath(
	useBundledModules: boolean,
	sourcePath: string,
	pathExistsSync: (p: string) => boolean = fs.existsSync,
): string | null {
	if (useBundledModules) {
		return bundledModuleVirtualSpecifier(TYPEBOX_BUNDLED_MODULE_KEY);
	}
	return pathExistsSync(sourcePath) ? sourcePath : null;
}

const TYPEBOX_SHIM_PATH = __resolveTypeBoxShimPath(USE_BUNDLED_PI_MODULES, sourceShimPath("legacy-typebox.ts"));

// Legacy extensions historically imported `Type` (and `Static`/`TSchema`) from
// the package root of `@(scope)/pi-ai`. pi-ai 15.1.0 removed the runtime `Type`
// export (see `packages/ai/CHANGELOG.md`), so the bare canonical specifier no
// longer satisfies those imports. The override below redirects only the bare
// pi-ai package root onto a sibling shim that re-exports the canonical surface
// plus the borrowed `Type` runtime from the omptype TypeBox facade. Subpath
// imports such as `@oh-my-pi/pi-ai/oauth` continue to resolve directly
// against the bundled pi-ai package.
const LEGACY_PI_AI_SHIM_PATH = USE_BUNDLED_PI_MODULES
	? bundledModuleVirtualSpecifier(`${CANONICAL_PI_SCOPE}/pi-ai`)
	: sourceShimPath("legacy-pi-ai-shim.ts");

// The coding-agent's own `./src/index.ts` cannot be listed as an extra
// `bun --compile` entrypoint alongside the CLI entry without breaking binary
// startup (issue #1474 follow-up). In compiled binaries and npm bundles the
// legacy `@(scope)/pi-coding-agent` root therefore resolves through the bundled
// module shim; in dev / source-link / source SDK mode it points at the sibling
// source shim whose distinct file path avoids the #1474 collision
// while still re-exporting the canonical package surface.
const LEGACY_PI_CODING_AGENT_SHIM_PATH = USE_BUNDLED_PI_MODULES
	? bundledModuleVirtualSpecifier(`${CANONICAL_PI_SCOPE}/pi-coding-agent`)
	: sourceShimPath("legacy-pi-coding-agent-shim.ts");

// Legacy pi-tui exported `decodeKittyPrintable` from its package root. The
// canonical TUI replaced it with the broader `decodePrintableKey`; route only
// legacy root imports through a sibling shim that preserves the old name.
const LEGACY_PI_TUI_SHIM_PATH = USE_BUNDLED_PI_MODULES
	? bundledModuleVirtualSpecifier(`${CANONICAL_PI_SCOPE}/pi-tui`)
	: sourceShimPath("legacy-pi-tui-shim.ts");

// Package-root overrides. Shim entries (`pi-ai`, `pi-coding-agent`, `pi-tui`)
// always replace the canonical surface so legacy helpers stay reachable. The
// other bundled host packages (`pi-agent-core`, `pi-natives`, `pi-utils`) are
// added in compiled binaries and npm bundles to route extensions onto the
// in-process module instance — in dev / source-link / source SDK mode the
// canonical specifier resolves cleanly through `Bun.resolveSync`; hardcoding a
// source-tree path would miss installs where bundled packages live at
// `node_modules/@oh-my-pi/pi-*`.
//
// Bundled entries are `omp-legacy-pi-bundled:<key>` specifiers handed to the
// synthetic onLoad in `installLegacyPiSpecifierShim()`. Filesystem-shaped
// overrides are still validated against on-disk presence so a missing dev-mode
// shim falls through to `getResolvedSpecifier`.

/**
 * Drop overrides whose filesystem targets are missing so they can fall
 * through to the canonical-resolution path. Virtual `omp-legacy-pi-bundled:`
 * entries always pass because live bundled module references are the source of
 * truth.
 *
 * `pathExistsSync` defaults to `fs.existsSync`; tests inject a stub to
 * simulate the missing-entrypoint failure mode without touching the real FS.
 */
export function __validateLegacyPiPackageRootOverrides(
	candidates: Record<string, string>,
	pathExistsSync: (p: string) => boolean = fs.existsSync,
): Record<string, string> {
	const valid: Record<string, string> = {};
	for (const key in candidates) {
		const candidate = candidates[key];
		if (candidate && (isBundledVirtualSpecifier(candidate) || pathExistsSync(candidate))) {
			valid[key] = candidate;
		}
	}
	return valid;
}

/**
 * Compute the override map keyed by every canonical specifier the host serves
 * directly: the pi-ai / pi-coding-agent roots (compat shims that re-attach
 * legacy helpers) plus, in bundled mode, every build-supplied module key.
 * Subpath coverage stops `@(scope)/pi-ai/oauth` and friends from falling
 * through to the extension's absent peer install.
 */
export function __buildLegacyPiPackageRootOverrides(
	useBundledModules: boolean,
	bundledModuleKeys: Iterable<string> = [],
): Record<string, string> {
	const candidates: Record<string, string> = {
		[`${CANONICAL_PI_SCOPE}/pi-ai`]: LEGACY_PI_AI_SHIM_PATH,
		[`${CANONICAL_PI_SCOPE}/pi-coding-agent`]: LEGACY_PI_CODING_AGENT_SHIM_PATH,
		[`${CANONICAL_PI_SCOPE}/pi-tui`]: LEGACY_PI_TUI_SHIM_PATH,
	};
	if (useBundledModules) {
		for (const key of bundledModuleKeys) {
			// Shim-bearing roots already map to their compat surfaces; TypeBox
			// has a dedicated TYPEBOX_SHIM_PATH route.
			if (key in candidates || key === TYPEBOX_BUNDLED_MODULE_KEY) continue;
			candidates[key] = bundledModuleVirtualSpecifier(key);
		}
	}
	return __validateLegacyPiPackageRootOverrides(candidates);
}

// Seeded with compat roots at module init; first bundled extension load adds
// every key supplied by the in-memory build module.
let legacyPiPackageRootOverrides = __buildLegacyPiPackageRootOverrides(USE_BUNDLED_PI_MODULES);
let legacyPiOverridesReadyPromise: Promise<void> | null = null;

/** Complete bundled-mode overrides from the lazy host-module registry. */
function ensureLegacyPiOverridesReady(): Promise<void> {
	if (!USE_BUNDLED_PI_MODULES) {
		return Promise.resolve();
	}
	if (!legacyPiOverridesReadyPromise) {
		legacyPiOverridesReadyPromise = ensureBundledModuleLoadersLoaded().then(loaders => {
			legacyPiPackageRootOverrides = __buildLegacyPiPackageRootOverrides(true, Object.keys(loaders));
		});
	}
	return legacyPiOverridesReadyPromise;
}

let isLegacyPiSpecifierShimInstalled = false;

function remapLegacyPiSpecifier(specifier: string): string | null {
	if (!LEGACY_PI_SPECIFIER_FILTER.test(specifier)) {
		return null;
	}
	const slashIdx = specifier.indexOf("/", 1);
	// Filter guarantees a slash exists, but guard anyway to keep the type narrow.
	if (slashIdx === -1) {
		return null;
	}
	const rest = specifier.slice(slashIdx + 1);
	const remappedSubpath = remapLegacyPiSubpath(rest);
	return `${CANONICAL_PI_SCOPE}/${remappedSubpath}`;
}

function getResolvedSpecifier(specifier: string): string {
	const cached = resolvedSpecifierFallbacks.get(specifier);
	if (cached) {
		return cached;
	}

	const resolved = Bun.resolveSync(specifier, import.meta.dir);
	resolvedSpecifierFallbacks.set(specifier, resolved);
	return resolved;
}

/**
 * Resolve a canonical `@oh-my-pi/*` specifier to a filesystem path, preferring
 * a bundled compat shim when one is registered for the package root.
 *
 * Falls back to `getResolvedSpecifier` (which may throw under compiled binary
 * mode); callers handle that the same way they would for non-overridden
 * specifiers.
 */
function resolveCanonicalPiSpecifier(remappedSpecifier: string): string {
	const override = legacyPiPackageRootOverrides[remappedSpecifier];
	if (override) {
		return override;
	}
	return getResolvedSpecifier(remappedSpecifier);
}

function toImportSpecifier(resolvedPath: string): string {
	// Virtual `omp-legacy-pi-bundled:` specifiers are served by the synthetic
	// onLoad in `installLegacyPiSpecifierShim()`; wrapping them as `file://`
	// would corrupt the scheme.
	if (isBundledVirtualSpecifier(resolvedPath)) {
		return resolvedPath;
	}
	return url.pathToFileURL(stripWindowsExtendedLengthPathPrefix(resolvedPath)).href;
}

const LOAD_TAG_QUERY = /\?mtime=(\d+)$/;

/** `value` with the `?mtime=<tag>` cache-bust of a load, or as it is when there is no tag. */
function withLoadTag(value: string, tag: string | null): string {
	return tag ? `${value}?mtime=${tag}` : value;
}

/** Split a served graph path or a pinned specifier into its path and the `?mtime=` tag of the load it is for. */
function splitLoadTag(value: string): { sourcePath: string; tag: string | null } {
	const match = LOAD_TAG_QUERY.exec(value);
	return match ? { sourcePath: value.slice(0, match.index), tag: match[1] ?? null } : { sourcePath: value, tag: null };
}

/** A relative specifier (`.`, `..`, `./…`, `../…`), which carries its importer's tag. */
const RELATIVE_SPECIFIER = /^\.\.?(?:\/|$)/;

/**
 * Which `?mtime=<tag>` cache-bust each rewritten graph specifier carries; null
 * leaves the specifier plain.
 */
interface GraphSpecifierTags {
	/** The tag of a relative import: the importer's own, as the importer is tagged. */
	readonly relative: string | null;
	/** The tag of an import or `require()` that resolves to `resolvedPath`. */
	resolved(kind: ExtensionSpecifierReference["kind"], resolvedPath: string): string | null;
}

const UNTAGGED_SPECIFIERS: GraphSpecifierTags = { relative: null, resolved: () => null };

/**
 * Bind each `createRequire` call whose base is the module itself to the load
 * whose tag the module carries, so that a graph file the returned `require()`
 * reaches gets that load's record ({@link bindGraphCreateRequire}). An untagged
 * module belongs to no one load, so its calls stay native.
 */
function bindOwnCreateRequireCalls(
	source: string,
	callees: readonly SourceSpan[],
	tag: string | null,
): Array<SourceSpan & { replacement: string; raw: true }> {
	if (!tag) return [];
	return callees.map(({ start, end }) => ({
		start,
		end,
		raw: true,
		replacement: `globalThis.${BIND_CREATE_REQUIRE_GLOBAL}(${source.slice(start, end)}, ${JSON.stringify(tag)})`,
	}));
}

/**
 * Rewrite the extension-owned specifiers OMP must host-resolve — legacy
 * `@(scope)/pi-*`, bare TypeBox packages, package `imports` aliases like
 * `#src/*`, and extension-local bare dependencies — to absolute `file://` URLs
 * or compiled-mode virtual specifiers. Relative siblings and built-in modules
 * are left untouched so Bun resolves them from the extension's real on-disk
 * location.
 *
 * `tags` adds the `?mtime=<tag>` cache-bust that makes Bun rekey a graph module
 * on a same-process reload: on relative graph specifiers (`./`/`../`) and on
 * resolved package `#alias/*` imports, extension-local bare deps and pinned
 * `require()` targets. A load's rewrite ({@link LegacyPiLoad}) tags a resolved
 * target only when the load tags that file, so every importer of one file in
 * one load writes the same specifier, while files that no import tags (the
 * transitive ESM imports of third-party dependencies) keep a query-free path for
 * Bun's runtime `node_modules` resolution. Host package rewrites (legacy
 * `@(scope)/pi-*`, TypeBox shim) always emit `file://` URLs because they resolve
 * to in-process host code that never changes between reloads. A tagged rewrite
 * also binds the module's own `createRequire` calls to its load
 * ({@link bindOwnCreateRequireCalls}).
 */
async function rewriteLegacyExtensionSource(
	source: string,
	importerPath: string,
	tags: GraphSpecifierTags = UNTAGGED_SPECIFIERS,
	/** The walk that read `source` for `importerPath`, when `source` is that text. */
	sources?: ExtensionGraphSources,
): Promise<string> {
	// Compiled mode completes the override map from the build-supplied module
	// keys on first use; every rewrite path must see the full map.
	await ensureLegacyPiOverridesReady();
	const { references, ownCreateRequireCallees } = sources
		? await sources.analyze(importerPath)
		: getExtensionSourceAnalysis(source, importerPath);
	const replacements: Array<SourceSpan & { replacement: string; raw?: boolean }> = [];
	for (const reference of references) {
		if (reference.kind !== "import") continue;

		const specifier = reference.specifier;
		let replacement: string | null = null;
		const remappedSpecifier = remapLegacyPiSpecifier(specifier);
		if (remappedSpecifier) {
			try {
				replacement = toImportSpecifier(resolveCanonicalPiSpecifier(remappedSpecifier));
			} catch {
				// Compiled fallback may be absent from a malformed build. Continue to
				// the extension's on-disk peer dependency resolution below.
			}
		}
		if (!replacement && TYPEBOX_SHIM_PATH && (specifier === "typebox" || specifier === "@sinclair/typebox")) {
			replacement = toImportSpecifier(TYPEBOX_SHIM_PATH);
		}
		if (!replacement && specifier.startsWith("#")) {
			const resolved = packageImportPath(specifier, await resolvePackageImportSpecifier(specifier, importerPath));
			if (resolved) replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved));
		}
		if (!replacement && isBareExtensionDependencySpecifier(specifier)) {
			const resolved = await resolveExtensionBareDependency(specifier, importerPath);
			if (resolved) replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved));
		}
		if (!replacement && tags.relative && RELATIVE_SPECIFIER.test(specifier) && !specifier.includes("?")) {
			if (specifier === "." || specifier === "..") {
				// A directory's index: pin the file it resolves to, which the load
				// tags as it tags every other import of that file.
				try {
					const resolved = await realpathOrSelf(Bun.resolveSync(specifier, path.dirname(importerPath)));
					if (hasSourceModuleExtension(resolved)) {
						replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved));
					}
				} catch {
					// Unresolvable here: Bun reports it when the import runs.
				}
			} else {
				replacement = withLoadTag(specifier, tags.relative);
			}
		}
		if (replacement && replacement !== specifier) {
			replacements.push({ ...reference, replacement });
		}
	}
	// Resolve `require()` targets against the original source rather than the
	// import-rewritten text: the rewrite embeds a per-load `?mtime=` tag, which
	// would give every load a fresh parse-cache key and force a Babel reparse.
	// Import and require references never overlap, so one pass applies both.
	replacements.push(
		...pinSpecifiers(await resolveExtensionSpecifierTargets(source, importerPath, false, sources), tags),
		...bindOwnCreateRequireCalls(source, ownCreateRequireCallees, tags.relative),
	);
	return applySpecifierReplacements(source, replacements);
}

/**
 * Test seam for compiled-binary legacy extension source rewriting. It tags by
 * importer: relative imports carry `mtimeTag` and every resolved import carries
 * `resolvedImportMtimeTag`; pinned `require()` targets stay plain.
 */
export async function __rewriteLegacyExtensionSourceForTests(
	source: string,
	importerPath: string,
	mtimeTag: string | null = null,
	resolvedImportMtimeTag: string | null = mtimeTag,
): Promise<string> {
	return rewriteLegacyExtensionSource(source, importerPath, {
		relative: mtimeTag,
		resolved: kind => (kind === "import" ? resolvedImportMtimeTag : null),
	});
}

/**
 * Build the import specifier for a graph-resolved absolute path. Emits a bare
 * filesystem path with an optional `?mtime=<tag>` (Bun keys query strings for
 * bare-path specifiers on POSIX and Windows alike), so same-process extension
 * reloads pick up edits to package-alias (`#foo/*`) and extension-local bare
 * deps. Untagged paths keep the `file://` form; bundled virtual specifiers
 * pass through unchanged. Bun ignores queries on `file://` URLs, so a tagged
 * specifier must never use that form.
 */
function toGraphImportSpecifier(resolvedPath: string, mtimeTag: string | null): string {
	if (isBundledVirtualSpecifier(resolvedPath)) {
		return resolvedPath;
	}
	if (!mtimeTag) {
		return url.pathToFileURL(stripWindowsExtendedLengthPathPrefix(resolvedPath)).href;
	}
	return withLoadTag(stripWindowsExtendedLengthPathPrefix(resolvedPath), mtimeTag);
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.promises.stat(p);
		return true;
	} catch {
		return false;
	}
}

function hasSourceModuleExtension(p: string): boolean {
	const ext = path.extname(p).toLowerCase();
	return (SOURCE_MODULE_EXTENSIONS as readonly string[]).includes(ext);
}

async function resolveSourceModuleFile(basePath: string): Promise<string | null> {
	try {
		const stats = await fs.promises.stat(basePath);
		if (stats.isFile()) {
			// Non-source files (JSON, WASM, text assets, etc.) bypass the on-load
			// rewrite hook so Bun's native loaders handle them; our hook would
			// otherwise pass them through `getLoader()` which falls back to `js`.
			return hasSourceModuleExtension(basePath) ? realpathOrSelf(basePath) : null;
		}
		if (stats.isDirectory()) {
			for (const extension of SOURCE_MODULE_EXTENSIONS) {
				const resolved = await resolveSourceModuleFile(path.join(basePath, `index${extension}`));
				if (resolved) return resolved;
			}
		}
	} catch {
		// Fall through to extension candidates below.
	}

	if (path.extname(basePath)) {
		return null;
	}

	for (const extension of SOURCE_MODULE_EXTENSIONS) {
		const resolved = await resolveSourceModuleFile(`${basePath}${extension}`);
		if (resolved) return resolved;
	}
	return null;
}

async function resolveRelativeCommonJsRequire(specifier: string, importerPath: string): Promise<string | null> {
	const candidate = path.resolve(path.dirname(importerPath), specifier);
	try {
		const stats = await fs.promises.stat(candidate);
		if (stats.isDirectory()) {
			const manifest = await readPackageManifest(candidate);
			if (typeof manifest?.main === "string") {
				const main = await resolveSourceModuleFile(path.resolve(candidate, manifest.main));
				if (main) return main;
			}
		}
	} catch {
		// Missing candidates fall through to extension and index resolution.
	}
	return resolveSourceModuleFile(candidate);
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
	const relative = path.relative(rootPath, candidatePath);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function resolvePackageSourceTarget(packageRoot: string, targetPath: string): Promise<string | null> {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate)) {
		return null;
	}
	const resolved = await resolveSourceModuleFile(candidate);
	if (!resolved) {
		return null;
	}
	const realPackageRoot = await realpathOrSelf(packageRoot);
	return isPathInsideRoot(realPackageRoot, resolved) ? resolved : null;
}

async function resolvePackageFileTarget(packageRoot: string, targetPath: string): Promise<string | null> {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate) || !(await pathExists(candidate))) {
		return null;
	}
	const [realPackageRoot, resolved] = await Promise.all([realpathOrSelf(packageRoot), realpathOrSelf(candidate)]);
	return isPathInsideRoot(realPackageRoot, resolved) ? resolved : null;
}

async function findPackageRoot(importerPath: string): Promise<string | null> {
	// Every directory walked through shares the answer, so cache them all:
	// sibling files deep inside one package then resolve with a single lookup.
	const visited: string[] = [];
	let dir = path.dirname(importerPath);
	let root: string | null;
	while (true) {
		const cached = packageRootCache.get(dir);
		if (cached !== undefined) {
			root = cached;
			break;
		}
		visited.push(dir);
		if (await pathExists(path.join(dir, "package.json"))) {
			root = dir;
			break;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			root = null;
			break;
		}
		dir = parent;
	}
	for (const visitedDir of visited) packageRootCache.set(visitedDir, root);
	return root;
}

async function readPackageImports(packageRoot: string): Promise<Record<string, unknown> | null> {
	const cached = packageImportsCache.get(packageRoot);
	if (cached !== undefined) {
		return cached;
	}

	let imports: Record<string, unknown> | null = null;
	try {
		const pkg = await Bun.file(path.join(packageRoot, "package.json")).json();
		if (isRecord(pkg) && isRecord(pkg.imports)) {
			imports = pkg.imports;
		}
	} catch {
		imports = null;
	}
	packageImportsCache.set(packageRoot, imports);
	return imports;
}

type PackageImportTargetSelection = string | typeof PACKAGE_IMPORT_EXCLUDED | null;

function selectPackageImportTarget(
	entry: unknown,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): PackageImportTargetSelection {
	if (entry === null) {
		return PACKAGE_IMPORT_EXCLUDED;
	}
	if (typeof entry === "string") {
		return entry;
	}
	if (Array.isArray(entry)) {
		for (const item of entry) {
			const target = selectPackageImportTarget(item, conditions);
			if (target !== null) return target;
		}
		return null;
	}
	if (!isRecord(entry)) {
		return null;
	}
	for (const [condition, value] of Object.entries(entry)) {
		if (!conditions.has(condition)) {
			continue;
		}
		const target = selectPackageImportTarget(value, conditions);
		if (target !== null) return target;
	}
	return null;
}

async function resolvePackageTarget(
	packageRoot: string,
	target: string,
	wildcard: string | null,
): Promise<string | null> {
	if (!target.startsWith("./")) {
		return null;
	}
	const substituted = wildcard === null ? target : target.replaceAll("*", wildcard);
	return resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, substituted));
}
type PackageImportResolution = string | typeof PACKAGE_IMPORT_EXCLUDED | null;

function matchPackagePattern(
	specifier: string,
	entries: Record<string, unknown>,
): { target: unknown; wildcard: string } | null {
	let bestKey: string | undefined;
	let bestPrefixLength = -1;
	for (const key in entries) {
		const star = key.indexOf("*");
		if (star === -1) continue;
		const prefix = key.slice(0, star);
		const suffix = key.slice(star + 1);
		if (
			specifier.length < prefix.length + suffix.length ||
			!specifier.startsWith(prefix) ||
			!specifier.endsWith(suffix)
		) {
			continue;
		}
		if (
			bestKey === undefined ||
			star > bestPrefixLength ||
			(star === bestPrefixLength && key.length > bestKey.length)
		) {
			bestKey = key;
			bestPrefixLength = star;
		}
	}
	if (bestKey === undefined) return null;
	return {
		target: entries[bestKey],
		wildcard: specifier.slice(bestPrefixLength, specifier.length - (bestKey.length - bestPrefixLength - 1)),
	};
}

/**
 * Resolve a package `imports` alias (`#src/*`) from the importer's package.
 * `conditions` picks the branch of a conditional entry: an import's by default,
 * {@link SUPPORTED_PACKAGE_REQUIRE_CONDITIONS} for a `require()`.
 */
async function resolvePackageImportSpecifier(
	specifier: string,
	importerPath: string,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): Promise<PackageImportResolution> {
	if (!specifier.startsWith("#")) {
		return null;
	}

	const packageRoot = await findPackageRoot(importerPath);
	if (!packageRoot) {
		return null;
	}

	const imports = await readPackageImports(packageRoot);
	if (!imports) {
		return null;
	}

	if (Object.hasOwn(imports, specifier)) {
		const target = selectPackageImportTarget(imports[specifier], conditions);
		return typeof target === "string" ? resolvePackageTarget(packageRoot, target, null) : target;
	}

	const match = matchPackagePattern(specifier, imports);
	if (!match) return null;
	const target = selectPackageImportTarget(match.target, conditions);
	return typeof target === "string" ? resolvePackageTarget(packageRoot, target, match.wildcard) : target;
}
function packageImportPath(specifier: string, resolution: PackageImportResolution): string | null {
	if (resolution === PACKAGE_IMPORT_EXCLUDED) {
		throw new Error(`Package import "${specifier}" is excluded by its package imports map`);
	}
	return resolution;
}

function isBareExtensionDependencySpecifier(specifier: string): boolean {
	if (
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("#") ||
		specifier.startsWith("node:") ||
		specifier.startsWith("bun:") ||
		/^[a-z][a-z0-9+.-]*:/i.test(specifier)
	) {
		return false;
	}
	const packageName = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
	return Boolean(packageName && !isBuiltin(specifier));
}

interface BarePackageSpecifier {
	readonly name: string;
	readonly subpath: string | null;
}

function splitBarePackageSpecifier(specifier: string): BarePackageSpecifier | null {
	const parts = specifier.split("/");
	if (specifier.startsWith("@")) {
		const [scope, name, ...rest] = parts;
		if (!scope || !name) return null;
		return { name: `${scope}/${name}`, subpath: rest.length > 0 ? rest.join("/") : null };
	}
	const [name, ...rest] = parts;
	if (!name) return null;
	return { name, subpath: rest.length > 0 ? rest.join("/") : null };
}

async function findNodePackageRoot(packageName: string, importerPath: string): Promise<string | null> {
	const cacheKey = `${packageName}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nodePackageRootCache.get(cacheKey);
	if (cached) return cached;

	const promise = findNodePackageRootUncached(packageName, importerPath);
	nodePackageRootCache.set(cacheKey, promise);
	return promise;
}

async function findNodePackageRootUncached(packageName: string, importerPath: string): Promise<string | null> {
	let dir = path.dirname(importerPath);
	while (true) {
		const candidate = path.join(dir, "node_modules", packageName);
		if (await pathExists(path.join(candidate, "package.json"))) {
			return candidate;
		}
		const workspaceMember = await findWorkspaceMemberPackageRoot(dir, packageName);
		if (workspaceMember) {
			return workspaceMember;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

/**
 * Resolve `packageName` as a workspace member when `dir` is a workspace root.
 *
 * An installed git dependency of a monorepo plugin contains the full
 * workspace tree but no node_modules links: `bun install` materializes a git
 * dependency's regular npm dependencies into the host tree and skips its
 * `workspace:*` / `file:` edges. Bare imports between workspace siblings
 * therefore never resolve through the node_modules walk above. When a
 * directory on that walk declares `workspaces` (array form or the yarn-style
 * `{ packages: [...] }` object), scan the member manifests for the requested
 * package name. node_modules candidates at the same level win, so an
 * explicitly installed copy still shadows the workspace member.
 */
async function findWorkspaceMemberPackageRoot(dir: string, packageName: string): Promise<string | null> {
	if (!(await pathExists(path.join(dir, "package.json")))) {
		return null;
	}
	const manifest = await readPackageManifest(dir);
	const rawWorkspaces = manifest?.workspaces;
	const patterns = Array.isArray(rawWorkspaces)
		? rawWorkspaces
		: isRecord(rawWorkspaces) && Array.isArray(rawWorkspaces.packages)
			? rawWorkspaces.packages
			: null;
	if (!patterns) {
		return null;
	}
	for (const pattern of patterns) {
		if (typeof pattern !== "string" || pattern.startsWith("!")) {
			continue;
		}
		const glob = new Bun.Glob(path.join(pattern, "package.json"));
		for await (const match of glob.scan({ cwd: dir, onlyFiles: true })) {
			const memberRoot = path.dirname(path.join(dir, match));
			const memberManifest = await readPackageManifest(memberRoot);
			if (memberManifest?.name === packageName) {
				return memberRoot;
			}
		}
	}
	return null;
}

async function readPackageManifest(packageRoot: string): Promise<Record<string, unknown> | null> {
	const cached = packageManifestCache.get(packageRoot);
	if (cached) return cached;

	const promise = readPackageManifestUncached(packageRoot);
	packageManifestCache.set(packageRoot, promise);
	return promise;
}

async function readPackageManifestUncached(packageRoot: string): Promise<Record<string, unknown> | null> {
	try {
		const manifest = await Bun.file(path.join(packageRoot, "package.json")).json();
		return isRecord(manifest) ? manifest : null;
	} catch {
		return null;
	}
}

type ExtensionModuleKind = "commonjs" | "esm";

/**
 * Per-walk memo of source text, analysis, and relative `require()` resolution.
 * Every edge into a module asks for its CommonJS verdict, and every extensionless
 * `require("./x")` probes up to nine paths; without this each edge repeated the
 * reads, hashes, and stats. Scoped to a single walk so reloads still see edits.
 */
class ExtensionGraphSources {
	readonly #sources = new Map<string, Promise<string>>();
	readonly #analyses = new Map<string, Promise<ExtensionSourceAnalysis>>();
	readonly #relativeRequires = new Map<string, Promise<string | null>>();

	resolveRelativeRequire(specifier: string, importerPath: string): Promise<string | null> {
		const key = path.resolve(path.dirname(importerPath), specifier);
		let resolved = this.#relativeRequires.get(key);
		if (!resolved) {
			resolved = resolveRelativeCommonJsRequire(specifier, importerPath);
			this.#relativeRequires.set(key, resolved);
		}
		return resolved;
	}

	read(modulePath: string): Promise<string> {
		let source = this.#sources.get(modulePath);
		if (!source) {
			source = Bun.file(modulePath).text();
			this.#sources.set(modulePath, source);
		}
		return source;
	}

	analyze(modulePath: string): Promise<ExtensionSourceAnalysis> {
		let analysis = this.#analyses.get(modulePath);
		if (!analysis) {
			analysis = this.read(modulePath).then(source => getExtensionSourceAnalysis(source, modulePath));
			this.#analyses.set(modulePath, analysis);
		}
		return analysis;
	}
}

async function isCommonJsModulePath(
	sources: ExtensionGraphSources,
	modulePath: string,
	sourceType?: "script" | "module",
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	const extension = path.extname(modulePath).toLowerCase();
	if (extension === ".cjs" || extension === ".cts") {
		return true;
	}
	if (extension !== ".js" && extension !== ".jsx") {
		return false;
	}

	const packageRoot = await findPackageRoot(modulePath);
	const manifest = packageRoot ? await readPackageManifest(packageRoot) : null;
	if (manifest?.type === "module") {
		return false;
	}
	if (manifest?.type === "commonjs") {
		return true;
	}
	// A caller-supplied `module` verdict is final; any other outcome needs the
	// cached analysis (source type plus CommonJS syntax), so read the file once.
	if (sourceType === "module") {
		return false;
	}
	const analysis = await sources.analyze(modulePath);
	if ((sourceType ?? analysis.sourceType) === "module") {
		return false;
	}
	if (analysis.hasCommonJsSyntax) {
		return true;
	}
	if (inheritedKind) {
		return inheritedKind === "commonjs";
	}
	const declaredModuleEntry =
		packageRoot && typeof manifest?.module === "string"
			? await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, manifest.module))
			: null;
	return !declaredModuleEntry || path.resolve(modulePath) !== path.resolve(declaredModuleEntry);
}

async function isGraphOwnedCommonJsModule(
	sources: ExtensionGraphSources,
	modulePath: string,
	entryRealPath: string,
	sourceType?: "script" | "module",
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	const extension = path.extname(modulePath).toLowerCase();
	if (modulePath === entryRealPath && extension !== ".cjs" && extension !== ".cts") {
		return false;
	}
	return isCommonJsModulePath(sources, modulePath, sourceType, inheritedKind);
}

async function resolveNodePackageExport(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): Promise<string | null> {
	const exportsField = manifest.exports;
	const rootTarget = subpath === null ? selectPackageImportTarget(exportsField, conditions) : null;
	if (rootTarget !== null && rootTarget !== PACKAGE_IMPORT_EXCLUDED) {
		return resolvePackageTarget(packageRoot, rootTarget, null);
	}
	if (!isRecord(exportsField)) {
		return null;
	}

	const exactKey = subpath === null ? "." : `./${subpath}`;
	if (Object.hasOwn(exportsField, exactKey)) {
		const exactTarget = selectPackageImportTarget(exportsField[exactKey], conditions);
		return exactTarget !== null && exactTarget !== PACKAGE_IMPORT_EXCLUDED
			? resolvePackageTarget(packageRoot, exactTarget, null)
			: null;
	}

	if (subpath === null) return null;
	const match = matchPackagePattern(exactKey, exportsField);
	if (!match) return null;
	const target = selectPackageImportTarget(match.target, conditions);
	return typeof target === "string" ? resolvePackageTarget(packageRoot, target, match.wildcard) : null;
}

async function resolveNodePackageFallback(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
): Promise<string | null> {
	if (subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, subpath));
	}
	for (const field of ["module", "main"]) {
		const target = manifest[field];
		if (typeof target === "string") {
			const resolved = await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, target));
			if (resolved) return resolved;
		}
	}
	return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
}

async function resolveNodePackageDependency(specifier: string, importerPath: string): Promise<string | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = await findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = await readPackageManifest(packageRoot);
	if (!manifest) return null;
	return Object.hasOwn(manifest, "exports")
		? resolveNodePackageExport(packageRoot, parsed.subpath, manifest)
		: resolveNodePackageFallback(packageRoot, parsed.subpath, manifest);
}

async function resolveNodePackageRequire(specifier: string, importerPath: string): Promise<string | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = await findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = await readPackageManifest(packageRoot);
	if (!manifest) return null;

	if (Object.hasOwn(manifest, "exports")) {
		return resolveNodePackageExport(packageRoot, parsed.subpath, manifest, SUPPORTED_PACKAGE_REQUIRE_CONDITIONS);
	}
	if (parsed.subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, parsed.subpath));
	}
	const main = manifest.main;
	return typeof main === "string"
		? await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, main))
		: await resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
}

async function validateResolvedBarePackagePath(
	specifier: string,
	importerPath: string,
	resolvedPath: string,
): Promise<string | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	const packageRoot = parsed ? await findNodePackageRoot(parsed.name, importerPath) : null;
	return packageRoot ? resolvePackageFileTarget(packageRoot, resolvedPath) : null;
}

async function isSelectedNoTypeEsmPackageBranch(
	specifier: string,
	importerPath: string,
	resolvedPath: string,
): Promise<boolean> {
	const parsed = splitBarePackageSpecifier(specifier);
	const packageRoot = parsed ? await findNodePackageRoot(parsed.name, importerPath) : null;
	const manifest = packageRoot ? await readPackageManifest(packageRoot) : null;
	if (!packageRoot || !manifest || manifest.type !== undefined) {
		return false;
	}
	if (parsed?.subpath === null && typeof manifest.module === "string") {
		const moduleEntry = await resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, manifest.module));
		if (moduleEntry && path.resolve(moduleEntry) === path.resolve(resolvedPath)) {
			return true;
		}
	}
	if (!Object.hasOwn(manifest, "exports")) {
		return false;
	}
	const importTarget = await resolveNodePackageExport(packageRoot, parsed?.subpath ?? null, manifest);
	const requireTarget = await resolveNodePackageExport(
		packageRoot,
		parsed?.subpath ?? null,
		manifest,
		SUPPORTED_PACKAGE_REQUIRE_CONDITIONS,
	);
	return Boolean(
		importTarget &&
		path.resolve(importTarget) === path.resolve(resolvedPath) &&
		(!requireTarget || path.resolve(requireTarget) !== path.resolve(importTarget)),
	);
}

async function resolveExtensionBareDependency(specifier: string, importerPath: string): Promise<string | null> {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareDependencyResolutionCache.get(cacheKey);
	if (cached) return cached;

	const promise = resolveExtensionBareDependencyUncached(specifier, importerPath);
	bareDependencyResolutionCache.set(cacheKey, promise);
	return promise;
}

async function resolveExtensionBareDependencyUncached(specifier: string, importerPath: string): Promise<string | null> {
	// Resolve against the runtime package manifest first. Besides working in a
	// compiled binary, this preserves the package's ESM `import` condition when
	// the absolute target is later loaded outside normal package resolution.
	const packageResolved = await resolveNodePackageDependency(specifier, importerPath);
	if (packageResolved) {
		return packageResolved;
	}
	try {
		const resolved = Bun.resolveSync(specifier, path.dirname(importerPath));
		if (resolved && resolved !== specifier && !resolved.startsWith("node:") && !resolved.startsWith("bun:")) {
			return validateResolvedBarePackagePath(specifier, importerPath, resolved);
		}
	} catch {
		// Compiled binaries do not reliably resolve runtime extension node_modules.
	}
	return null;
}

const NATIVE_ADDON_EXTENSION = ".node";

/**
 * Resolve a bare specifier whose target is a native `.node` addon — either a
 * package subpath ending in `.node`, or a package whose `main` points at an
 * addon (the napi-rs per-platform package convention, e.g.
 * `@yuuang/ffi-rs-darwin-arm64` → `ffi-rs.darwin-arm64.node`). Returns the
 * addon's absolute realpath, or null when the specifier is not a native addon.
 */
async function resolveExtensionNativeAddon(specifier: string, importerPath: string): Promise<string | null> {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nativeAddonResolutionCache.get(cacheKey);
	if (cached) return cached;

	const promise = resolveExtensionNativeAddonUncached(specifier, importerPath);
	nativeAddonResolutionCache.set(cacheKey, promise);
	return promise;
}

async function resolveExtensionNativeAddonUncached(specifier: string, importerPath: string): Promise<string | null> {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = await findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;

	let target: string | null = null;
	if (parsed.subpath !== null) {
		target = parsed.subpath.endsWith(NATIVE_ADDON_EXTENSION) ? path.join(packageRoot, parsed.subpath) : null;
	} else {
		const manifest = await readPackageManifest(packageRoot);
		const main = manifest?.main;
		target =
			typeof main === "string" && main.endsWith(NATIVE_ADDON_EXTENSION) ? path.resolve(packageRoot, main) : null;
	}
	if (!target) {
		return null;
	}
	return resolvePackageFileTarget(packageRoot, target);
}

async function resolveExtensionBareRequire(specifier: string, importerPath: string): Promise<string | null> {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareRequireResolutionCache.get(cacheKey);
	if (cached) return cached;

	const resolution = (async () => {
		const nativeAddon = await resolveExtensionNativeAddon(specifier, importerPath);
		if (nativeAddon) {
			return nativeAddon;
		}
		const packageResolved = await resolveNodePackageRequire(specifier, importerPath);
		if (packageResolved) {
			return realpathOrSelf(packageResolved);
		}
		try {
			const resolved = createRequire(importerPath).resolve(specifier);
			return resolved === specifier || resolved.startsWith("node:") || resolved.startsWith("bun:")
				? null
				: await validateResolvedBarePackagePath(specifier, importerPath, resolved);
		} catch {
			return null;
		}
	})();
	bareRequireResolutionCache.set(cacheKey, resolution);
	return resolution;
}

async function resolveExtensionCommonJsRequire(
	specifier: string,
	importerPath: string,
	sources?: ExtensionGraphSources,
): Promise<string | null> {
	if (specifier.startsWith(".")) {
		return sources
			? sources.resolveRelativeRequire(specifier, importerPath)
			: resolveRelativeCommonJsRequire(specifier, importerPath);
	}
	if (specifier.startsWith("#")) {
		// Pinned like a relative require, so the load can tag the target; an
		// alias its map excludes stays as written, for Bun to refuse when it runs.
		const resolution = await resolvePackageImportSpecifier(
			specifier,
			importerPath,
			SUPPORTED_PACKAGE_REQUIRE_CONDITIONS,
		);
		return typeof resolution === "string" ? resolution : null;
	}
	const remappedSpecifier = remapLegacyPiSpecifier(specifier);
	if (remappedSpecifier) {
		let resolved: string | null = null;
		try {
			resolved = resolveCanonicalPiSpecifier(remappedSpecifier);
		} catch {
			// A malformed compiled registry can still fall through to an
			// extension-installed legacy peer dependency.
		}
		if (resolved) {
			if (isBundledVirtualSpecifier(resolved)) {
				const moduleKey = resolved.slice(BUNDLED_VIRTUAL_SCHEME.length);
				if (!(moduleKey in loadedBundledModules)) {
					await loadBundledModule(moduleKey);
				}
			} else {
				// Object-loader callbacks evaluate CommonJS during module linking,
				// before sibling ESM imports execute. Prime host-owned ESM shims so
				// the synchronous evaluator can require their namespace.
				await import(toImportSpecifier(resolved));
			}
			return resolved;
		}
	}
	return resolveExtensionBareRequire(specifier, importerPath);
}

/**
 * A resolved target as a pinned `require()` and a CommonJS definition's import
 * take it: a bare path with `/` separators, plus the load's `?mtime=<tag>` when
 * the load tags the file. Bun's `require("/x.ts?mtime=<tag>")` returns the module
 * record of `import("/x.ts?mtime=<tag>")`, so both share one record.
 */
function toGraphRequireSpecifier(resolvedPath: string, mtimeTag: string | null): string {
	return withLoadTag(stripWindowsExtendedLengthPathPrefix(resolvedPath).replaceAll("\\", "/"), mtimeTag);
}

/** A specifier reference and the file the loader resolved it to, before any load tags it. */
interface ResolvedSpecifierReference extends ExtensionSpecifierReference {
	readonly resolved: string;
}

/**
 * Resolve the graph specifiers that cannot resolve from the bridge's generated
 * function: relative, `#imports` and bare `require()` calls and, for
 * graph-owned CommonJS sources, import specifiers.
 */
async function resolveExtensionSpecifierTargets(
	source: string,
	importerPath: string,
	rewriteImports = false,
	/** The walk that read `source` for `importerPath`; its analysis memo is keyed by path. */
	sources?: ExtensionGraphSources,
): Promise<ResolvedSpecifierReference[]> {
	const { references } = sources
		? await sources.analyze(importerPath)
		: getExtensionSourceAnalysis(source, importerPath);
	const resolvedReferences: ResolvedSpecifierReference[] = [];
	for (const reference of references) {
		let resolved: string | null = null;
		if (reference.kind === "require") {
			resolved = await resolveExtensionCommonJsRequire(reference.specifier, importerPath, sources);
		} else if (rewriteImports) {
			if (reference.specifier.startsWith(".")) {
				const candidate = Bun.resolveSync(reference.specifier, path.dirname(importerPath));
				resolved = hasSourceModuleExtension(candidate) ? await realpathOrSelf(candidate) : null;
			} else if (reference.specifier.startsWith("#")) {
				resolved = packageImportPath(
					reference.specifier,
					await resolvePackageImportSpecifier(reference.specifier, importerPath),
				);
			} else {
				resolved = await resolveExtensionBareDependency(reference.specifier, importerPath);
			}
		}
		if (!resolved) continue;
		resolvedReferences.push({ ...reference, resolved });
	}
	return resolvedReferences;
}

/**
 * The replacements that pin resolved references, each tagged as `tags` tags
 * its target, so a `require()` gets the module record of the importer's load's
 * imports of the file.
 */
function pinSpecifiers(
	references: readonly ResolvedSpecifierReference[],
	tags: GraphSpecifierTags,
): Array<ExtensionSpecifierReference & { replacement: string }> {
	return references.map(reference => ({
		...reference,
		replacement: toGraphRequireSpecifier(reference.resolved, tags.resolved(reference.kind, reference.resolved)),
	}));
}

/** The key of a specifier in a CommonJS module's `specifierTargets`. */
function specifierTargetKey(reference: ExtensionSpecifierReference): string {
	return `${reference.kind}\0${reference.specifier}`;
}

/** A graph-owned CommonJS module's executable source, with its specifiers pinned. */
interface PinnedCommonJsSource {
	readonly source: string;
	/** The pinned targets, which rebuild the definition from disk after its load clears it. */
	readonly specifierTargets: Map<string, string>;
}

/**
 * Pin every resolved specifier of a graph-owned CommonJS module, tagged as
 * `tags` tags it, and bind its own `createRequire` calls to the load.
 */
function pinGraphCommonJsSource(
	source: string,
	references: readonly ResolvedSpecifierReference[],
	ownCreateRequireCallees: readonly SourceSpan[],
	tags: GraphSpecifierTags,
): PinnedCommonJsSource {
	const replacements = pinSpecifiers(references, tags);
	return {
		source: applySpecifierReplacements(source, [
			...replacements,
			...bindOwnCreateRequireCalls(source, ownCreateRequireCallees, tags.relative),
		]),
		specifierTargets: new Map(replacements.map(reference => [specifierTargetKey(reference), reference.replacement])),
	};
}

/**
 * Rebuild a CommonJS definition from disk for `context`, from the targets its
 * load pinned; `tag` is that load's, which binds its own `createRequire` calls.
 */
function rewriteExtensionSpecifiersFromCache(
	source: string,
	importerPath: string,
	context: CommonJsContext,
	tag: string | null,
): string {
	const { references, ownCreateRequireCallees } = getExtensionSourceAnalysis(source, importerPath);
	const resolvedSpecifierTargets = context.specifierTargets.get(importerPath);
	const replacements: Array<SourceSpan & { replacement: string; raw?: boolean }> = [
		...bindOwnCreateRequireCalls(source, ownCreateRequireCallees, tag),
	];
	if (resolvedSpecifierTargets) {
		for (const reference of references) {
			const replacement = resolvedSpecifierTargets.get(specifierTargetKey(reference));
			if (replacement) {
				replacements.push({ ...reference, replacement });
			}
		}
	}
	return replacements.length === 0 ? source : applySpecifierReplacements(source, replacements);
}

/**
 * Whether a module's source contains a bare require that resolves to a native
 * `.node` addon — i.e. a napi-rs style loader that must be hooked into the
 * extension graph so {@link resolveExtensionSpecifierTargets} can pin its
 * platform-package requires to absolute paths.
 */
async function moduleRequiresNativeAddon(modulePath: string): Promise<boolean> {
	const cached = nativeAddonRequireScanCache.get(modulePath);
	if (cached) return cached;

	const promise = moduleRequiresNativeAddonUncached(modulePath);
	nativeAddonRequireScanCache.set(modulePath, promise);
	return promise;
}

async function moduleRequiresNativeAddonUncached(modulePath: string): Promise<boolean> {
	let source: string;
	try {
		source = await Bun.file(modulePath).text();
	} catch {
		return false;
	}
	for (const reference of getExtensionSourceAnalysis(source, modulePath).references) {
		if (reference.kind === "require" && (await resolveExtensionNativeAddon(reference.specifier, modulePath))) {
			return true;
		}
	}
	return false;
}

// Source modules in an extension graph are discovered from parsed static,
// dynamic, re-export, and direct CommonJS require specifiers. Parsing keeps
// import-looking text in strings, templates, regex literals, and comments out
// of dependency resolution.

// Extension source realpaths already covered by an installed load-time hook for
// each entry. `Bun.plugin()` registrations are process-global and permanent, so
// reloads install supplemental hooks only for modules added to the graph since
// the previous load. The hooks hold no load's state: each finds the load whose
// tag the path it serves carries (`legacyPiLoads`).
const extensionGraphHookModules = new Map<string, Set<string>>();
const commonJsFallbackModulePaths = new Map<string, string>();
// Pre-rewritten synchronous sources of untagged records; a load's tagged records
// read the load's own (`LegacyPiLoad.synchronousSources`).
const synchronousModuleSources = new Map<string, string>();
// Walk-time sources that an async `onLoad` reads once instead of the disk, keyed
// by the path it serves (`<realpath>` or `<realpath>?mtime=<tag>`). Each load
// deletes its keys when its import settles.
const pendingGraphSources = new Map<string, string>();
const commonJsGraphModulePaths = new Set<string>();
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
const BIND_CREATE_REQUIRE_GLOBAL = "__ompLegacyPiBindCreateRequire";

interface CommonJsDefinition {
	readonly source: string;
	readonly filename: string;
	readonly dirname: string;
}

interface CommonJsModuleRecord {
	exports: unknown;
	filename: string;
	id: string;
	path: string;
	require: NodeJS.Require;
	loaded: boolean;
}

/**
 * The CommonJS definitions and evaluations that share one cache: those of one
 * load's tagged files (`LegacyPiLoad.commonJs`), or those of every untagged
 * import or `require()` that no in-flight load claims (`untaggedCommonJs`).
 * Definitions embed their load's tagged targets.
 */
interface CommonJsContext {
	readonly definitions: Map<string, CommonJsDefinition>;
	/** Each module's resolved specifier targets, which rebuild its definition from disk after its load clears it. */
	readonly specifierTargets: Map<string, Map<string, string>>;
	readonly cache: Map<string, CommonJsModuleRecord>;
}

function createCommonJsContext(): CommonJsContext {
	return { definitions: new Map(), specifierTargets: new Map(), cache: new Map() };
}

const untaggedCommonJs = createCommonJsContext();
const commonJsTypeScriptTranspiler = new Bun.Transpiler({ loader: "ts" });

/**
 * Node-compatible `require.cache` for graph-owned CommonJS: Bun's process-wide
 * cache without its ES module entries.
 *
 * Bun also lists ES modules there, and deleting one of those keys drops the
 * module from the ES module registry: assigning the entry back does not restore
 * it. Packages that clear the cache to load a fresh copy (`stealthy-require`,
 * used by `request-promise`) then make the next dynamic import re-evaluate host
 * modules, splitting singletons such as `settings` between two copies (#15799).
 * Node's cache holds only CommonJS modules, so hiding the ES module entries
 * keeps such packages working without unloading the host.
 */
let commonJsRequireCache: NodeJS.Dict<NodeJS.Module> | undefined;

function getCommonJsRequireCache(cache: NodeJS.Dict<NodeJS.Module>): NodeJS.Dict<NodeJS.Module> {
	if (commonJsRequireCache) return commonJsRequireCache;
	// An ES module's cache entry exposes its namespace object as `exports`.
	const hides = (key: string | symbol): boolean =>
		typeof key === "string" && Object.prototype.toString.call(cache[key]?.exports) === "[object Module]";
	commonJsRequireCache = new Proxy(cache, {
		get: (target, key, receiver) => (hides(key) ? undefined : Reflect.get(target, key, receiver)),
		has: (target, key) => !hides(key) && Reflect.has(target, key),
		ownKeys: target => Reflect.ownKeys(target).filter(key => !hides(key)),
		getOwnPropertyDescriptor: (target, key) =>
			hides(key) ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
		deleteProperty: (target, key) => hides(key) || Reflect.deleteProperty(target, key),
	});
	return commonJsRequireCache;
}

/**
 * Evaluate a graph-owned CommonJS module once per context: in `load`'s when
 * that load tags the file; else, as for an untagged import or `require()`, in
 * the one in-flight load that tags it ({@link inFlightLoadTagging}); else in the
 * untagged context. Every import or `require()` of a file in one load (an
 * import's `onLoad`, a sibling's `require()`, a `require()` from outside the
 * graph) gets the same context, so the file keeps one evaluation and one
 * `module.exports` per load.
 */
function evaluateGraphCommonJs(modulePath: string, load?: LegacyPiLoad): unknown {
	const owner = load?.taggedModules.has(modulePath) ? load : inFlightLoadTagging(modulePath);
	const context = owner?.commonJs ?? untaggedCommonJs;
	const cached = context.cache.get(modulePath);
	if (cached) {
		return cached.exports;
	}
	let definition = context.definitions.get(modulePath);
	if (!definition && commonJsGraphModulePaths.has(modulePath)) {
		const targetPath = commonJsFallbackModulePaths.get(modulePath) ?? modulePath;
		const source = rewriteExtensionSpecifiersFromCache(
			fs.readFileSync(targetPath, "utf8"),
			modulePath,
			context,
			owner?.tag ?? null,
		);
		definition = prepareGraphCommonJsDefinition(context, modulePath, source, targetPath);
	}
	if (!definition) {
		throw new Error(`Missing graph-owned CommonJS definition: ${modulePath}`);
	}

	const nativeRequire = createRequire(definition.filename);
	const module: CommonJsModuleRecord = {
		exports: {},
		filename: definition.filename,
		id: definition.filename,
		path: definition.dirname,
		require: nativeRequire,
		loaded: false,
	};
	context.cache.set(modulePath, module);
	const graphRequire: NodeJS.Require = Object.assign(graphRequireCall(nativeRequire, owner), {
		resolve: nativeRequire.resolve,
		cache: getCommonJsRequireCache(nativeRequire.cache),
		extensions: nativeRequire.extensions,
		main: nativeRequire.main,
	});
	module.require = graphRequire;
	const execute = new Function("exports", "require", "module", "__filename", "__dirname", definition.source);
	try {
		execute.call(module.exports, module.exports, graphRequire, module, definition.filename, definition.dirname);
		module.loaded = true;
		return module.exports;
	} catch (error) {
		context.cache.delete(modulePath);
		throw error;
	}
}

/**
 * A `require()` call for code of `load`: a graph CommonJS file goes to its
 * evaluation in the load's context, a file the load tags to its tagged record
 * (whether or not the specifier was pinned), and every other target to
 * `nativeRequire` as written.
 */
function graphRequireCall(nativeRequire: NodeJS.Require, load: LegacyPiLoad | undefined) {
	return (specifier: string): unknown => {
		if (isBundledVirtualSpecifier(specifier)) {
			const moduleKey = specifier.slice(BUNDLED_VIRTUAL_SCHEME.length);
			const bundledModule = loadedBundledModules[moduleKey];
			if (!bundledModule) {
				throw new Error(`Missing bundled CommonJS host module: ${moduleKey}`);
			}
			return bundledModule;
		}
		const resolved = nativeRequire.resolve(splitLoadTag(specifier).sourcePath);
		let graphPath = resolved;
		try {
			graphPath = fs.realpathSync(resolved);
		} catch {
			// Builtins and virtual modules have no filesystem realpath.
		}
		if (commonJsGraphModulePaths.has(graphPath)) {
			return evaluateGraphCommonJs(graphPath, load);
		}
		const targetLoad = load?.taggedModules.has(graphPath) ? load : undefined;
		return nativeRequire(targetLoad ? toGraphRequireSpecifier(graphPath, targetLoad.tag) : specifier);
	};
}

/**
 * Bind a graph module's own `createRequire` to the load whose tag its rewrite
 * carries ({@link bindOwnCreateRequireCalls}). The `require()` it returns
 * resolves as the native one does and keeps its `resolve`, `cache`,
 * `extensions` and `main`; it gives a graph file the load's record, as the
 * load's imports and the CommonJS bridge do, and leaves every other target to
 * the native `require()`.
 */
function bindGraphCreateRequire(nativeCreateRequire: typeof createRequire, tag: string): typeof createRequire {
	return base => {
		const nativeRequire = nativeCreateRequire(base);
		return Object.assign(graphRequireCall(nativeRequire, legacyPiLoads.get(tag)), {
			resolve: nativeRequire.resolve,
			cache: nativeRequire.cache,
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		});
	};
}

/**
 * Register {@link evaluateGraphCommonJs} as the graph-owned CommonJS require
 * bridge, and {@link bindGraphCreateRequire} for rewritten `createRequire`
 * calls, on `globalThis`, first-wins.
 *
 * On source-link installs the `@(scope)/pi-coding-agent` root shim is served
 * from `src/`, so an extension import can evaluate a second instance of this
 * module with empty graph state. An unconditional set would let that empty
 * instance clobber the host bundle's populated bridge and break transitive
 * CommonJS resolution (#6449); guarding preserves the first (host-owned)
 * registration. Idempotent: a subsequent call with a value already present is a
 * no-op.
 */
export function ensureGraphCommonJsRequireRegistered(): void {
	if (!Reflect.get(globalThis, COMMONJS_REQUIRE_GLOBAL)) {
		Reflect.set(globalThis, COMMONJS_REQUIRE_GLOBAL, evaluateGraphCommonJs);
	}
	if (!Reflect.get(globalThis, BIND_CREATE_REQUIRE_GLOBAL)) {
		Reflect.set(globalThis, BIND_CREATE_REQUIRE_GLOBAL, bindGraphCreateRequire);
	}
}

ensureGraphCommonJsRequireRegistered();

let legacyPiLoadTag = 0;

function nextLegacyPiLoadTag(): string {
	legacyPiLoadTag = Math.max(legacyPiLoadTag + 1, Date.now());
	return String(legacyPiLoadTag);
}

/**
 * One tagged `loadLegacyPiModule` call. Its tag is unique in the process
 * (`nextLegacyPiLoadTag`), and `taggedModules` are the graph files that every
 * import and `require()` of the load reaches under that tag
 * (`taggedGraphModules`). Each `onLoad` and the CommonJS bridge find the load by
 * the tag in the path they serve, never by the entry whose hook serves it: the
 * hooks are process-wide, each filter matches any load of its paths, and
 * `loadExtensions` imports entries concurrently. Only an untagged import or
 * `require()` of a CommonJS file, which names no load, falls back to
 * {@link inFlightLoadTagging}.
 */
interface LegacyPiLoad {
	readonly tag: string;
	readonly taggedModules: ReadonlySet<string>;
	readonly specifierTags: GraphSpecifierTags;
	/** Pre-rewritten synchronous sources of the load's tagged records. */
	readonly synchronousSources: Map<string, string>;
	/** CommonJS definitions and evaluations of the load's tagged files. */
	readonly commonJs: CommonJsContext;
}

/**
 * Every tagged load of this module instance, by tag. A load stays after its
 * import settles: Bun keeps every module record for the life of the process, so
 * a module of the load can run a lazy `import()` or `require()` of a graph file
 * under the load's tag at any later time, and that `onLoad` still needs the
 * files the load tags, its synchronous sources, its CommonJS targets and the
 * CommonJS files it already evaluated, which it must not evaluate again. Its
 * walk-time sources and CommonJS definitions are dropped when its import
 * settles; what stays is small beside the module records of the load that Bun
 * keeps.
 */
const legacyPiLoads = new Map<string, LegacyPiLoad>();

/** A graph path as an `onLoad` serves it. */
interface ServedGraphModule {
	/** The path Bun hands `onLoad`: the realpath, plus the `?mtime=<tag>` of the load that imports it. */
	readonly servedPath: string;
	readonly sourcePath: string;
	readonly tag: string | null;
	/** The load the tag names; none for an untagged path, or a tag no load of this module instance made. */
	readonly load: LegacyPiLoad | undefined;
}

function servedGraphModule(servedPath: string): ServedGraphModule {
	const { sourcePath, tag } = splitLoadTag(servedPath);
	return { servedPath, sourcePath, tag, load: tag === null ? undefined : legacyPiLoads.get(tag) };
}

/** The pre-rewritten synchronous source of a served path: its load's for a tagged path, else the shared one. */
function synchronousSourceFor(served: ServedGraphModule): string | undefined {
	return served.load
		? served.load.synchronousSources.get(served.sourcePath)
		: synchronousModuleSources.get(served.sourcePath);
}

/** The tagged loads between their preparation and the `clear()` after their import. */
const inFlightLegacyPiLoads = new Set<LegacyPiLoad>();

/**
 * The load that an untagged import or `require()` of a CommonJS graph file
 * belongs to. With the graph's own `require()` calls tagged or bound to their
 * load, what is left comes from code outside every graph file (host code, or a
 * `require` function from outside the graph) or from an untagged module. While
 * one in-flight load tags the file, it shares that load's evaluation. With two
 * or more, it takes the one of the load that started first (smallest tag),
 * evaluating it there if needed, so it never makes an evaluation of its own.
 * With none, it keeps the untagged context.
 */
function inFlightLoadTagging(modulePath: string): LegacyPiLoad | undefined {
	let first: LegacyPiLoad | undefined;
	for (const load of inFlightLegacyPiLoads) {
		if (load.taggedModules.has(modulePath) && (!first || Number(load.tag) < Number(first.tag))) {
			first = load;
		}
	}
	return first;
}

/** Resolve symlinks in a path, falling back to the input if realpath fails. */
async function realpathOrSelf(p: string): Promise<string> {
	const cached = realpathCache.get(p);
	if (cached) return cached;

	const promise = realpathOrSelfUncached(p);
	realpathCache.set(p, promise);
	return promise;
}

async function realpathOrSelfUncached(p: string): Promise<string> {
	try {
		return await fs.promises.realpath(p);
	} catch {
		return p;
	}
}

/** A graph-owned CommonJS module: its resolved specifiers and its untagged pinned source. */
interface GraphCommonJsModule {
	readonly references: readonly ResolvedSpecifierReference[];
	readonly ownCreateRequireCallees: readonly SourceSpan[];
	readonly untagged: PinnedCommonJsSource;
}

interface ExtensionModuleGraph {
	/** Each module's source, with CommonJS and synchronous sources pre-rewritten untagged. */
	readonly modules: Map<string, string>;
	readonly commonJsModules: Map<string, GraphCommonJsModule>;
	readonly synchronousSourcePaths: Set<string>;
	/** The files a tagged load of this graph tags ({@link taggedGraphModules}). */
	readonly taggedModules: Set<string>;
	/** The walk's memo, holding the source it read for each module. */
	readonly sources: ExtensionGraphSources;
}

/** A resolved reference from one graph module to a source module. */
interface ExtensionGraphEdge {
	readonly target: string;
	readonly kind: ExtensionSpecifierReference["kind"];
	/** A {@link RELATIVE_SPECIFIER}; otherwise a resolved `#imports` or package-name one. */
	readonly relative: boolean;
}

/**
 * The graph files that a tagged load tags, so that each one gets one module
 * record (and one CommonJS evaluation) per load, however it is imported or
 * required.
 *
 * The seed is the entry and every file an import tags by the importer's rules:
 * a relative import carries a tagged importer's tag, and a resolved `#imports`
 * or package-name import carries it from an importer that `cacheBust` marks
 * (the entry, and files reached from it through relative and `#imports`
 * specifiers only). Every importer or requirer of a tagged file then joins,
 * until none does: a file loaded untagged has no tag to write, and Bun keeps
 * its untagged record for the process, so its import of a tagged file would
 * make a second record, and a reload would keep the first load's copy. Each
 * rewrite then tags by target: every import or `require()` of a file in the set
 * carries the tag. A file that nothing tags stays untagged and keeps a
 * query-free path.
 */
function taggedGraphModules(
	entryRealPath: string,
	modules: ReadonlyMap<string, string>,
	edges: ReadonlyMap<string, readonly ExtensionGraphEdge[]>,
	cacheBust: ReadonlyMap<string, boolean>,
): Set<string> {
	const importers = new Map<string, string[]>();
	const seeded = new Map<string, string[]>();
	for (const [importer, outgoing] of edges) {
		for (const edge of outgoing) {
			// An edge the walk does not own may lead outside the graph.
			if (!modules.has(edge.target)) continue;
			let targetImporters = importers.get(edge.target);
			if (!targetImporters) {
				targetImporters = [];
				importers.set(edge.target, targetImporters);
			}
			targetImporters.push(importer);
			if (edge.kind === "import" && (edge.relative || cacheBust.get(importer) === true)) {
				let targets = seeded.get(importer);
				if (!targets) {
					targets = [];
					seeded.set(importer, targets);
				}
				targets.push(edge.target);
			}
		}
	}
	const tagged = new Set<string>();
	const pending = [entryRealPath];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (tagged.has(file)) continue;
		tagged.add(file);
		pending.push(...(seeded.get(file) ?? []), ...(importers.get(file) ?? []));
	}
	return tagged;
}

/**
 * Whether the CommonJS files of a package that an ESM module of the graph
 * requires reach a module of the graph by `require()`. Bun would load such a
 * package natively, once for the process, and its `require()` of the graph file
 * would then belong to no load; owning it gives each load its own evaluation.
 * The walk follows the package's own CommonJS files from `packageEntry`; a file
 * of another package counts only when the graph has it.
 */
async function commonJsPackageReachesGraph(
	packageEntry: string,
	modules: ReadonlyMap<string, string>,
	sources: ExtensionGraphSources,
): Promise<boolean> {
	const packageRoot = await findPackageRoot(packageEntry);
	const seen = new Set([packageEntry]);
	const pending = [packageEntry];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		let references: readonly ExtensionSpecifierReference[];
		try {
			references = (await sources.analyze(file)).references;
		} catch {
			continue;
		}
		for (const reference of references) {
			if (reference.kind !== "require" || remapLegacyPiSpecifier(reference.specifier)) continue;
			let target: string | null;
			try {
				target = await resolveExtensionCommonJsRequire(reference.specifier, file, sources);
			} catch {
				continue;
			}
			if (!target || !hasSourceModuleExtension(target)) continue;
			const targetPath = await realpathOrSelf(target);
			if (modules.has(targetPath)) return true;
			if (seen.has(targetPath)) continue;
			seen.add(targetPath);
			if (
				packageRoot &&
				isPathInsideRoot(packageRoot, targetPath) &&
				(await isCommonJsModulePath(sources, targetPath, undefined, "commonjs"))
			) {
				pending.push(targetPath);
			}
		}
	}
	return false;
}

/**
 * Walk the extension's import graph starting at `entryRealPath`, returning the
 * realpath of every reachable source module OMP must rewrite at load time.
 * Relative imports, package `imports` aliases, and ESM bare dependencies are
 * graph-owned recursively because compiled Bun cannot resolve runtime
 * `node_modules` from those modules. Graph-owned CommonJS modules also own
 * their relative and bare CommonJS descendants, which are evaluated by the
 * synchronous bridge. A CommonJS package that an ESM module requires stays
 * native unless its CommonJS files reach the graph
 * ({@link commonJsPackageReachesGraph}); then the walk owns it too. The walk
 * records every resolved reference between graph modules, from which
 * {@link taggedGraphModules} finds the files a tagged load tags; files inside
 * third-party dependencies that nothing tags keep query-free importer paths.
 */
async function collectExtensionModules(entryRealPath: string): Promise<ExtensionModuleGraph> {
	const modules = new Map<string, string>();
	const commonJsPaths = new Set<string>();
	const synchronousSourcePaths = new Set<string>();
	const edges = new Map<string, ExtensionGraphEdge[]>();
	const queuedCacheBustResolvedImports = new Map<string, boolean>([[entryRealPath, true]]);
	const queuedModuleKinds = new Map<string, ExtensionModuleKind>([[entryRealPath, "esm"]]);
	const queuedEsmBranchPaths = new Set<string>();
	const sources = new ExtensionGraphSources();
	// CommonJS packages that ESM modules of the graph require, which the walk
	// does not own yet, with the cache-bust flag their requirers would pass on.
	const unownedCommonJsRequires = new Map<string, boolean>();
	const queue: Array<{
		file: string;
		cacheBustResolvedImports: boolean;
		moduleKind?: ExtensionModuleKind;
		esmBranch?: boolean;
	}> = [{ file: entryRealPath, cacheBustResolvedImports: true, moduleKind: "esm" }];
	// When the queue runs dry, own each such package whose CommonJS files now
	// reach the graph, and walk on from it; owning one can let another reach.
	const queueCommonJsPackagesReachingGraph = async (): Promise<boolean> => {
		let queued = false;
		for (const [packageEntry, cacheBust] of unownedCommonJsRequires) {
			if (!modules.has(packageEntry) && !(await commonJsPackageReachesGraph(packageEntry, modules, sources))) {
				continue;
			}
			unownedCommonJsRequires.delete(packageEntry);
			if (modules.has(packageEntry)) continue;
			queuedCacheBustResolvedImports.set(
				packageEntry,
				(queuedCacheBustResolvedImports.get(packageEntry) ?? false) || cacheBust,
			);
			queuedModuleKinds.set(packageEntry, "commonjs");
			queue.push({ file: packageEntry, cacheBustResolvedImports: cacheBust, moduleKind: "commonjs" });
			queued = true;
		}
		return queued;
	};
	while (queue.length > 0 || (await queueCommonJsPackagesReachingGraph())) {
		const item = queue.pop();
		if (!item) {
			continue;
		}
		const file = item.file;
		const cacheBustResolvedImports = queuedCacheBustResolvedImports.get(file) ?? item.cacheBustResolvedImports;
		const inheritedModuleKind = queuedModuleKinds.get(file) ?? item.moduleKind;
		const esmBranch = queuedEsmBranchPaths.has(file) || item.esmBranch === true;
		if (modules.has(file)) {
			continue;
		}
		let source: string;
		try {
			source = await sources.read(file);
		} catch {
			continue;
		}
		modules.set(file, source);
		// A file walked again (its kind changed) records its references afresh.
		const outgoing: ExtensionGraphEdge[] = [];
		edges.set(file, outgoing);
		const analysis = await sources.analyze(file);
		const sourceIsCommonJs = await isGraphOwnedCommonJsModule(
			sources,
			file,
			entryRealPath,
			analysis.sourceType,
			inheritedModuleKind,
		);
		if (sourceIsCommonJs) {
			commonJsPaths.add(file);
			commonJsGraphModulePaths.add(file);
		}
		const dir = path.dirname(file);
		const references = analysis.references;
		for (const reference of references) {
			const specifier = reference.specifier;
			try {
				let resolved: string | null = null;
				// The source module this reference leads to, whether or not the walk
				// owns it through this edge (an ESM `require()` of CommonJS it does
				// not): it links the importer or requirer to a file that may be tagged.
				let edgeTarget: string | null = null;
				let nextCacheBustResolvedImports = cacheBustResolvedImports;
				let resolvedModuleKind: ExtensionModuleKind | undefined;
				let resolvedEsmBranch = false;
				let requiresNativeAddonRewrite = false;
				let requiresSynchronousSourceHook = false;
				let synchronousSourceUpgraded = false;
				const isRequired = reference.kind === "require";
				if (specifier.startsWith(".")) {
					const candidate = isRequired
						? await sources.resolveRelativeRequire(specifier, file)
						: Bun.resolveSync(specifier, dir);
					if (candidate && hasSourceModuleExtension(candidate)) {
						edgeTarget = await realpathOrSelf(candidate);
						const inheritedTargetKind = isRequired
							? sourceIsCommonJs
								? "commonjs"
								: undefined
							: sourceIsCommonJs
								? "commonjs"
								: esmBranch
									? "esm"
									: undefined;
						const targetIsCommonJs = await isCommonJsModulePath(
							sources,
							candidate,
							undefined,
							inheritedTargetKind,
						);
						const isCommonJsDescendant = isRequired && sourceIsCommonJs && targetIsCommonJs;
						requiresNativeAddonRewrite =
							isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(candidate));
						if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
							resolved = edgeTarget;
							resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
							resolvedEsmBranch = !targetIsCommonJs && esmBranch;
							requiresSynchronousSourceHook = isRequired && !targetIsCommonJs;
						}
					}
				} else if (specifier.startsWith("#")) {
					// A `require()` takes the entry's `require` branch, as its pinned
					// rewrite does (`resolveExtensionCommonJsRequire`).
					const candidate = packageImportPath(
						specifier,
						await resolvePackageImportSpecifier(
							specifier,
							file,
							isRequired ? SUPPORTED_PACKAGE_REQUIRE_CONDITIONS : SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
						),
					);
					if (candidate) {
						edgeTarget = candidate;
						const inheritedTargetKind = isRequired
							? sourceIsCommonJs
								? "commonjs"
								: undefined
							: sourceIsCommonJs
								? "commonjs"
								: esmBranch
									? "esm"
									: undefined;
						const targetIsCommonJs = await isCommonJsModulePath(
							sources,
							candidate,
							undefined,
							inheritedTargetKind,
						);
						const isCommonJsDescendant = isRequired && sourceIsCommonJs && targetIsCommonJs;
						requiresNativeAddonRewrite =
							isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(candidate));
						if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
							resolved = edgeTarget;
							resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
							resolvedEsmBranch = !targetIsCommonJs && esmBranch;
							requiresSynchronousSourceHook = isRequired && !targetIsCommonJs;
						}
					}
				} else if (
					isBareExtensionDependencySpecifier(specifier) &&
					!remapLegacyPiSpecifier(specifier) &&
					specifier !== "typebox" &&
					specifier !== "@sinclair/typebox"
				) {
					const dependencyEntry = isRequired
						? await resolveExtensionBareRequire(specifier, file)
						: await resolveExtensionBareDependency(specifier, file);
					const isHookableEntry = Boolean(dependencyEntry && hasSourceModuleExtension(dependencyEntry));
					const selectedEsmBranch =
						!isRequired &&
						isHookableEntry &&
						dependencyEntry !== null &&
						(await isSelectedNoTypeEsmPackageBranch(specifier, file, dependencyEntry));
					const inheritedTargetKind = isRequired
						? sourceIsCommonJs
							? "commonjs"
							: undefined
						: selectedEsmBranch
							? "esm"
							: undefined;
					const isCommonJsEntry =
						isHookableEntry && dependencyEntry
							? await isCommonJsModulePath(sources, dependencyEntry, undefined, inheritedTargetKind)
							: false;
					if (isHookableEntry && dependencyEntry) {
						edgeTarget = await realpathOrSelf(dependencyEntry);
						if (!isRequired || (sourceIsCommonJs && isCommonJsEntry)) {
							resolved = edgeTarget;
						} else if (!isCommonJsEntry) {
							resolved = edgeTarget;
							requiresSynchronousSourceHook = true;
						} else {
							requiresNativeAddonRewrite = await moduleRequiresNativeAddon(dependencyEntry);
							if (requiresNativeAddonRewrite) {
								resolved = edgeTarget;
							}
						}
					}
					if (resolved) {
						resolvedModuleKind = isCommonJsEntry ? "commonjs" : "esm";
						resolvedEsmBranch = selectedEsmBranch && !isCommonJsEntry;
					}
					nextCacheBustResolvedImports = false;
				}
				if (edgeTarget && !resolved && isRequired) {
					unownedCommonJsRequires.set(
						edgeTarget,
						(unownedCommonJsRequires.get(edgeTarget) ?? false) || nextCacheBustResolvedImports,
					);
				}
				if (edgeTarget) {
					outgoing.push({
						target: edgeTarget,
						kind: reference.kind,
						relative: RELATIVE_SPECIFIER.test(specifier),
					});
				}
				if (
					resolved &&
					(requiresNativeAddonRewrite ||
						requiresSynchronousSourceHook ||
						(synchronousSourcePaths.has(file) && resolvedModuleKind === "esm"))
				) {
					synchronousSourceUpgraded = !synchronousSourcePaths.has(resolved);
					synchronousSourcePaths.add(resolved);
				}
				if (resolved) {
					const queuedCacheBust = queuedCacheBustResolvedImports.get(resolved) ?? false;
					const mergedCacheBust = queuedCacheBust || nextCacheBustResolvedImports;
					queuedCacheBustResolvedImports.set(resolved, mergedCacheBust);
					const queuedModuleKind = queuedModuleKinds.get(resolved);
					const mergedEsmBranch = queuedEsmBranchPaths.has(resolved) || resolvedEsmBranch;
					const mergedModuleKind =
						queuedModuleKind && resolvedModuleKind && queuedModuleKind !== resolvedModuleKind
							? mergedEsmBranch
								? "esm"
								: "commonjs"
							: (queuedModuleKind ?? resolvedModuleKind);
					if (mergedModuleKind) {
						queuedModuleKinds.set(resolved, mergedModuleKind);
					}
					if (mergedEsmBranch) {
						queuedEsmBranchPaths.add(resolved);
					}
					if (modules.has(resolved) && (queuedModuleKind !== mergedModuleKind || synchronousSourceUpgraded)) {
						modules.delete(resolved);
						commonJsPaths.delete(resolved);
					}
					if (!modules.has(resolved)) {
						queue.push({
							file: resolved,
							cacheBustResolvedImports: mergedCacheBust,
							moduleKind: mergedModuleKind,
							esmBranch: resolvedEsmBranch,
						});
					}
				}
			} catch {
				// Unresolvable import (e.g. a type-only path); skip it.
			}
		}
	}
	const commonJsModules = new Map<string, GraphCommonJsModule>();
	for (const [modulePath, source] of modules) {
		if (commonJsPaths.has(modulePath)) {
			const references = await resolveExtensionSpecifierTargets(source, modulePath, true, sources);
			const { ownCreateRequireCallees } = await sources.analyze(modulePath);
			const untagged = pinGraphCommonJsSource(source, references, ownCreateRequireCallees, UNTAGGED_SPECIFIERS);
			commonJsModules.set(modulePath, { references, ownCreateRequireCallees, untagged });
			modules.set(modulePath, untagged.source);
		} else if (synchronousSourcePaths.has(modulePath)) {
			modules.set(modulePath, await rewriteLegacyExtensionSource(source, modulePath, UNTAGGED_SPECIFIERS, sources));
		}
	}
	return {
		modules,
		commonJsModules,
		synchronousSourcePaths,
		taggedModules: taggedGraphModules(entryRealPath, modules, edges, queuedCacheBustResolvedImports),
		sources,
	};
}

/** Test seam for compiled-binary dependency graph discovery and rewriting. */
export async function __collectLegacyPiExtensionSourcesForTests(
	entryPath: string,
): Promise<ReadonlyMap<string, string>> {
	const entryRealPath = await realpathOrSelf(path.resolve(entryPath));
	const graph = await collectExtensionModules(entryRealPath);
	return graph.modules;
}

/**
 * Register executable source with the shared CommonJS evaluator, which gives
 * ESM imports and sibling `require()` calls the same `module.exports` value and
 * cycle-aware cache within `context`.
 */
function prepareGraphCommonJsDefinition(
	context: CommonJsContext,
	modulePath: string,
	source: string,
	targetPath = modulePath,
): CommonJsDefinition {
	let commonJsSource = source;
	if (commonJsSource.startsWith("#!")) {
		const firstLineEnd = commonJsSource.indexOf("\n");
		commonJsSource = firstLineEnd === -1 ? "" : commonJsSource.slice(firstLineEnd + 1);
	}

	const executableSource = targetPath.endsWith(".cts")
		? commonJsTypeScriptTranspiler.transformSync(commonJsSource)
		: commonJsSource;
	const definition = { source: executableSource, filename: targetPath, dirname: path.dirname(targetPath) };
	context.definitions.set(modulePath, definition);
	context.cache.delete(modulePath);
	return definition;
}

/**
 * Linkedom's canvas bridge uses its bundled fallback because OMP does not ship
 * native canvas.
 */
async function prepareGraphCommonJsModule(
	context: CommonJsContext,
	modulePath: string,
	source: string,
): Promise<CommonJsDefinition> {
	const packageRoot = await findPackageRoot(modulePath);
	const manifest = packageRoot ? await readPackageManifest(packageRoot) : null;
	const packageRelativePath = packageRoot ? path.relative(packageRoot, modulePath).split(path.sep).join("/") : null;
	let targetPath = modulePath;
	let executableSource = source;
	if (packageRoot && manifest?.name === "linkedom" && packageRelativePath === "commonjs/canvas.cjs") {
		targetPath = path.join(packageRoot, "commonjs", "canvas-shim.cjs");
		commonJsFallbackModulePaths.set(modulePath, targetPath);
		executableSource = await Bun.file(targetPath).text();
	}
	return prepareGraphCommonJsDefinition(context, modulePath, executableSource, targetPath);
}

/**
 * Rewrite an async graph module for the load whose tag its served path carries.
 * The first read of the path in that load takes the walk's copy; any later one
 * (a lazy import after the load) reads the file as it is at import time.
 */
async function rewriteGraphSourceModule(served: ServedGraphModule) {
	// consume-once: preserves ?mtime edit-pickup for re-imports
	const pending = pendingGraphSources.get(served.servedPath);
	pendingGraphSources.delete(served.servedPath);
	const raw = pending ?? (await Bun.file(served.sourcePath).text());
	// A tag that no load of this module instance made keeps the importer's
	// rules: relative imports carry the tag, resolved ones stay plain.
	const tags: GraphSpecifierTags =
		served.load?.specifierTags ??
		(served.tag === null ? UNTAGGED_SPECIFIERS : { relative: served.tag, resolved: () => null });
	return {
		contents: await rewriteLegacyExtensionSource(raw, served.sourcePath, tags),
		loader: getLoader(served.sourcePath),
	};
}

/**
 * Install exact-path load hooks for the current extension graph. ESM/TS source
 * retains the async rewrite path. Graph-owned CommonJS modules use Bun's
 * synchronous object loader backed by the shared evaluator; native-addon
 * loaders stay synchronous because Bun rejects `require()` targets backed by
 * async `onLoad` callbacks. Each hook serves any load of its paths, so it reads
 * the state of the load whose tag the served path carries.
 */
function installExtensionGraphHook(
	entryRealPath: string,
	modulePaths: ReadonlySet<string>,
	commonJsPaths: ReadonlySet<string>,
	synchronousSourcePaths: ReadonlySet<string>,
): void {
	const asyncModulePaths = [...modulePaths].filter(
		modulePath => !commonJsPaths.has(modulePath) && !synchronousSourcePaths.has(modulePath),
	);

	if (asyncModulePaths.length > 0) {
		const alternation = asyncModulePaths.map(value => RegExp.escape(value)).join("|");
		const filter = new RegExp(`^(?:${alternation})(?:\\?mtime=\\d+)?$`);
		const hookId = Bun.hash(`${entryRealPath}\0async\0${asyncModulePaths.join("\0")}`).toString(36);
		Bun.plugin({
			name: `omp:legacy-pi-ext:${hookId}`,
			setup(build) {
				build.onLoad({ filter, namespace: "file" }, args => {
					const served = servedGraphModule(args.path);
					// A later reload can upgrade this module to synchronous loading (a
					// new `require()` edge reaches it) without re-registering hooks:
					// this filter keeps matching and `require()` rejects async onLoad
					// results, so serve the pre-rewritten synchronous source inline.
					// `ensureExtensionGraphHook` writes it on every (re)load: the
					// load's own for its tagged records, the shared one for untagged.
					const synchronousSource = synchronousSourceFor(served);
					if (synchronousSource !== undefined) {
						return { contents: synchronousSource, loader: getLoader(served.sourcePath) };
					}
					return rewriteGraphSourceModule(served);
				});
			},
		});
	}

	if (commonJsPaths.size > 0) {
		const alternation = [...commonJsPaths].map(value => RegExp.escape(value)).join("|");
		const filter = new RegExp(`^(?:${alternation})(?:\\?mtime=\\d+)?$`);
		const hookId = Bun.hash(`${entryRealPath}\0commonjs\0${[...commonJsPaths].join("\0")}`).toString(36);
		Bun.plugin({
			name: `omp:legacy-pi-ext:${hookId}`,
			setup(build) {
				build.onLoad({ filter, namespace: "file" }, args => {
					const served = servedGraphModule(args.path);
					const moduleExports = evaluateGraphCommonJs(served.sourcePath, served.load);
					const moduleNamespace: Record<string, unknown> = Object.create(null);
					moduleNamespace.default = moduleExports;
					if (
						(typeof moduleExports === "object" && moduleExports !== null) ||
						typeof moduleExports === "function"
					) {
						for (const key of Object.getOwnPropertyNames(moduleExports)) {
							if (key !== "default") {
								moduleNamespace[key] = Reflect.get(moduleExports, key);
							}
						}
					}
					return { exports: moduleNamespace, loader: "object" };
				});
			},
		});
	}

	if (synchronousSourcePaths.size > 0) {
		const alternation = [...synchronousSourcePaths].map(value => RegExp.escape(value)).join("|");
		const filter = new RegExp(`^(?:${alternation})(?:\\?mtime=\\d+)?$`);
		const hookId = Bun.hash(`${entryRealPath}\0sync-source\0${[...synchronousSourcePaths].join("\0")}`).toString(36);
		Bun.plugin({
			name: `omp:legacy-pi-ext:${hookId}`,
			setup(build) {
				build.onLoad({ filter, namespace: "file" }, args => {
					const served = servedGraphModule(args.path);
					const source = synchronousSourceFor(served);
					if (source !== undefined) {
						return { contents: source, loader: getLoader(served.sourcePath) };
					}
					// A load that requires nothing at this path imports it through a
					// filter an earlier walk (or another entry's) installed: an import
					// takes the async rewrite.
					if (served.load) {
						return rewriteGraphSourceModule(served);
					}
					throw new Error(`Missing pre-rewritten synchronous extension source: ${served.sourcePath}`);
				});
			},
		});
	}
}

/**
 * Ensure every currently reachable extension source module has a load-time
 * rewrite hook, and prepare one load of the graph. The entry graph can grow
 * across reloads, so each call collects the current graph and registers hooks
 * for paths not covered by earlier loads. A tagged load (`tag`) gets its own
 * pre-rewritten synchronous sources and CommonJS definitions, which carry its
 * tag on each target it tags, and is registered under its tag before its
 * import, so concurrent loads never read each other's.
 *
 * Returns a handle that drops what only the load's import reads, the walk's
 * sources that import did not consume and the load-time CommonJS definitions,
 * and ends the load's time in flight.
 */
async function ensureExtensionGraphHook(entryRealPath: string, tag: string | null): Promise<{ clear(): void }> {
	const graph = await collectExtensionModules(entryRealPath);
	const { modules: currentModules, commonJsModules, synchronousSourcePaths, taggedModules } = graph;
	const load: LegacyPiLoad | undefined =
		tag === null
			? undefined
			: {
					tag,
					taggedModules,
					specifierTags: {
						relative: tag,
						resolved: (_kind, resolvedPath) => (taggedModules.has(resolvedPath) ? tag : null),
					},
					synchronousSources: new Map(),
					commonJs: createCommonJsContext(),
				};
	// Each CommonJS module gets the shared untagged definition, and the load's
	// own when the load tags the module.
	for (const [modulePath, { references, ownCreateRequireCallees, untagged }] of commonJsModules) {
		untaggedCommonJs.specifierTargets.set(modulePath, untagged.specifierTargets);
		const untaggedDefinition = await prepareGraphCommonJsModule(untaggedCommonJs, modulePath, untagged.source);
		if (!load?.taggedModules.has(modulePath)) continue;
		const pinned = pinGraphCommonJsSource(
			await graph.sources.read(modulePath),
			references,
			ownCreateRequireCallees,
			load.specifierTags,
		);
		load.commonJs.specifierTargets.set(modulePath, pinned.specifierTargets);
		if (pinned.source === untagged.source) {
			// No target carries the tag: the definition is the same, and each
			// context keeps its own cache of evaluations.
			load.commonJs.definitions.set(modulePath, untaggedDefinition);
		} else {
			await prepareGraphCommonJsModule(load.commonJs, modulePath, pinned.source);
		}
		if (synchronousSourcePaths.has(modulePath)) {
			load.synchronousSources.set(modulePath, pinned.source);
		}
	}
	for (const [modulePath, source] of currentModules) {
		const isSynchronous = synchronousSourcePaths.has(modulePath);
		if (isSynchronous) {
			synchronousModuleSources.set(modulePath, source);
		} else if (synchronousModuleSources.has(modulePath)) {
			// The path lost its require() edges on this walk, but the permanent
			// hooks installed while it was synchronous still serve it from this
			// map — keep the pre-rewritten bytes fresh instead of serving the
			// stale snapshot from the walk that flagged it.
			synchronousModuleSources.set(modulePath, await rewriteLegacyExtensionSource(source, modulePath));
		}
		if (isSynchronous && !commonJsModules.has(modulePath) && load?.taggedModules.has(modulePath)) {
			// The load's own copy, from the source the walk read: every target the
			// load tags carries its tag.
			load.synchronousSources.set(
				modulePath,
				await rewriteLegacyExtensionSource(
					await graph.sources.read(modulePath),
					modulePath,
					load.specifierTags,
					graph.sources,
				),
			);
		}
	}
	let hookedModules = extensionGraphHookModules.get(entryRealPath);
	if (!hookedModules) {
		hookedModules = new Set<string>();
		extensionGraphHookModules.set(entryRealPath, hookedModules);
	}

	const pendingModules = new Set<string>();
	const pendingCommonJsPaths = new Set<string>();
	const pendingSynchronousSourcePaths = new Set<string>();
	for (const modulePath of currentModules.keys()) {
		if (!hookedModules.has(modulePath)) {
			pendingModules.add(modulePath);
			if (commonJsModules.has(modulePath)) {
				pendingCommonJsPaths.add(modulePath);
			}
			if (synchronousSourcePaths.has(modulePath)) {
				pendingSynchronousSourcePaths.add(modulePath);
			}
		}
	}
	if (pendingModules.size > 0) {
		installExtensionGraphHook(entryRealPath, pendingModules, pendingCommonJsPaths, pendingSynchronousSourcePaths);
		for (const modulePath of pendingModules) {
			hookedModules.add(modulePath);
		}
	}
	// Each async module's walk-time source waits for the first `onLoad` of the
	// path this load imports it under, so the import reads each file once.
	const pendingKeys: string[] = [];
	for (const [modulePath, source] of currentModules) {
		if (commonJsModules.has(modulePath) || synchronousSourcePaths.has(modulePath)) continue;
		const key = withLoadTag(modulePath, load?.taggedModules.has(modulePath) ? load.tag : null);
		pendingGraphSources.set(key, source);
		pendingKeys.push(key);
	}
	if (load) {
		legacyPiLoads.set(load.tag, load);
		inFlightLegacyPiLoads.add(load);
	}
	return {
		clear() {
			for (const key of pendingKeys) {
				pendingGraphSources.delete(key);
			}
			for (const modulePath of commonJsModules.keys()) {
				untaggedCommonJs.definitions.delete(modulePath);
				untaggedCommonJs.cache.delete(modulePath);
			}
			if (load) {
				inFlightLegacyPiLoads.delete(load);
				// The load's evaluations stay with it: an `import()` or `require()`
				// under its tag after this gets the same `module.exports`. A module
				// it never evaluated is rebuilt from disk then.
				load.commonJs.definitions.clear();
			}
		},
	};
}

/**
 * Load a legacy Pi extension module from its real on-disk location.
 *
 * The extension runs in place, so its `import.meta.url` is the real source file
 * and `__dirname`-relative `readFileSync` asset loads (HTML/CSS bundled next to
 * the entry) resolve exactly as they do under the original Pi runtime — no
 * temp-directory mirroring and no asset copying. Graph-scoped `onLoad` hooks
 * rewrite ESM/TS sources and expose evaluated CommonJS namespaces directly.
 *
 * Each call re-evaluates the module graph so an edited extension is picked up
 * (`reload`, the default): the entry and the files the load tags
 * ({@link taggedGraphModules}) are imported under a `?mtime=<tag>` unique to the
 * call, and every import or `require()` of such a file in the load carries it,
 * so each source file has one module record per load. With `reload: false` the
 * entry and its relative imports keep their plain paths, so Bun evaluates them
 * once per process and every importer shares them, as a native `import()` would.
 */
export async function loadLegacyPiModule(resolvedPath: string, options: { reload?: boolean } = {}): Promise<unknown> {
	// Bun reports the realpath of a loaded module to `onLoad` and exposes it as
	// `import.meta.url`. Resolve symlinks here too (macOS `/var`→`/private/var`,
	// `bun link`/pnpm installs) so the rewrite filter matches the path Bun
	// actually hands the hook.
	const entryRealPath = await realpathOrSelf(path.resolve(resolvedPath));
	// The entry is imported by its real path, so that is the one Bun must read.
	if (!isBundledVirtualSpecifier(entryRealPath)) await assertBunCanImport(entryRealPath);
	await ensureLegacyPiOverridesReady();
	// The tag comes before the graph's preparation: the load's pre-rewritten
	// sources and CommonJS definitions embed it.
	const tag = options.reload === false ? null : nextLegacyPiLoadTag();
	const preparedLoad = await ensureExtensionGraphHook(entryRealPath, tag);
	try {
		// Dynamic import is required: legacy extension entry paths are user/plugin supplied at runtime.
		// Use the raw filesystem path so Bun keys the `?mtime` suffix as part of
		// the module identity (on Windows too); Bun ignores query strings on
		// `file://` specifiers, which would serve stale edited source.
		const entrySpecifier = isBundledVirtualSpecifier(entryRealPath)
			? toImportSpecifier(entryRealPath)
			: stripWindowsExtendedLengthPathPrefix(entryRealPath);
		return await import(withLoadTag(entrySpecifier, tag));
	} finally {
		// Drop what only this import reads: graph modules only reached by lazy
		// dynamic imports must be read from disk at their actual import time,
		// not served from this load-time snapshot.
		preparedLoad.clear();
	}
}

function getLoader(path: string): "js" | "jsx" | "ts" | "tsx" {
	if (path.endsWith(".tsx")) {
		return "tsx";
	}
	if (path.endsWith(".jsx")) {
		return "jsx";
	}
	if (path.endsWith(".ts") || path.endsWith(".mts") || path.endsWith(".cts")) {
		return "ts";
	}
	return "js";
}

// Set while `resolveLegacyPiSpecifier` is resolving. Every `Bun.resolveSync`
// below targets a specifier this same hook matches, so Bun re-enters the hook
// synchronously; the nested call must decline or it recurses.
let isResolvingLegacyPiSpecifier = false;

function resolveLegacyPiSpecifier(args: { path: string; importer: string }): LegacyPiResolveResult | undefined {
	// A nested call comes from our own `Bun.resolveSync`: decline so Bun resolves
	// natively from the directory that call chose (the host location first, so
	// canonical imports keep landing on the host copy, not a plugin-local one).
	if (isResolvingLegacyPiSpecifier) {
		return undefined;
	}
	const remappedSpecifier = remapLegacyPiSpecifier(args.path);
	if (!remappedSpecifier) {
		return undefined;
	}

	isResolvingLegacyPiSpecifier = true;
	try {
		const resolved = resolveRemappedLegacyPiSpecifier(remappedSpecifier, args);
		// A canonical specifier that remaps to itself and already resolves to the
		// same host file from its importer (host code, e.g. `/login` requiring
		// `@oh-my-pi/pi-ai/index.js`) has nothing to rewrite: decline and let Bun
		// resolve it natively. Answering it anyway breaks `require()` on Bun
		// 1.3.x, which reads the returned path back as `file:<path>` and, on
		// source-link/dev installs, recurses into `NameTooLong reading
		// "file:file:…"` (#12293). Importers whose native resolution differs (a
		// plugin-local copy) still get the host path.
		if (resolved && !resolved.namespace && remappedSpecifier === args.path) {
			try {
				if (Bun.resolveSync(args.path, path.dirname(args.importer)) === resolved.path) {
					return undefined;
				}
			} catch {
				// Unresolvable from the importer: keep the host answer.
			}
		}
		return resolved;
	} finally {
		isResolvingLegacyPiSpecifier = false;
	}
}

function resolveRemappedLegacyPiSpecifier(
	remappedSpecifier: string,
	args: { path: string; importer: string },
): LegacyPiResolveResult | undefined {
	// Primary: resolve the canonical @oh-my-pi/* specifier from the host binary
	// location. Works in dev mode and in source-link installs.
	try {
		return toLegacyPiResolveResult(resolveCanonicalPiSpecifier(remappedSpecifier));
	} catch {
		// Fallback for compiled binary mode: the bundled packages live inside
		// /$bunfs/root and aren't reachable by filesystem resolution. Prefer the
		// canonical specifier against the importing file's directory when the
		// plugin installed @oh-my-pi peer deps, then try the original legacy
		// specifier for plugins that still vendor only @mariozechner or
		// @earendil-works peer deps.
		const importerDir = path.dirname(args.importer);
		try {
			return toLegacyPiResolveResult(Bun.resolveSync(remappedSpecifier, importerDir));
		} catch {
			try {
				return toLegacyPiResolveResult(Bun.resolveSync(args.path, importerDir));
			} catch {
				return undefined;
			}
		}
	}
}

function resolveTypeBoxSpecifier(): LegacyPiResolveResult | undefined {
	return TYPEBOX_SHIM_PATH ? toLegacyPiResolveResult(TYPEBOX_SHIM_PATH) : undefined;
}

export function installLegacyPiSpecifierShim(): void {
	if (isLegacyPiSpecifierShimInstalled) {
		return;
	}
	isLegacyPiSpecifierShimInstalled = true;

	Bun.plugin({
		name: "omp:legacy-pi-shim",
		setup(build) {
			build.onResolve({ filter: LEGACY_PI_SPECIFIER_FILTER, namespace: "file" }, resolveLegacyPiSpecifier);
			build.onResolve({ filter: TYPEBOX_SPECIFIER_FILTER, namespace: "file" }, resolveTypeBoxSpecifier);
			build.onResolve({ filter: /^omp-legacy-pi-bundled:.+$/, namespace: "file" }, args =>
				resolveBundledVirtualSpecifier(args.path),
			);
			build.onResolve({ filter: /^omp-legacy-pi-host:.+$/, namespace: "file" }, args =>
				resolveBundledVirtualSpecifier(args.path, BUNDLED_HOST_NAMESPACE),
			);
			build.onResolve({ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE }, args =>
				resolveBundledVirtualSpecifier(
					args.path,
					args.path.startsWith(BUNDLED_HOST_SCHEME) ? BUNDLED_HOST_NAMESPACE : BUNDLED_VIRTUAL_NAMESPACE,
				),
			);
			build.onResolve({ filter: /.*/, namespace: BUNDLED_HOST_NAMESPACE }, args =>
				resolveBundledVirtualSpecifier(args.path, BUNDLED_HOST_NAMESPACE),
			);
			build.onLoad({ filter: /.*/, namespace: BUNDLED_HOST_NAMESPACE }, async args => ({
				exports: await loadBundledModule(args.path),
				loader: "object",
			}));
			build.onLoad({ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE }, async args => {
				const module = await loadBundledModule(args.path);
				if (!Object.hasOwn(module, "theme") || typeof module.bindTheme !== "function") {
					return { exports: module, loader: "object" };
				}
				// Object modules snapshot values. Keep theme as a genuine ESM
				// binding, mirrored at assignment time before UI notifications.
				const host = JSON.stringify(`${BUNDLED_HOST_SCHEME}${args.path}`);
				return {
					contents: [
						`export * from ${host};`,
						`import { bindTheme } from ${host};`,
						"export let theme;",
						"bindTheme(value => { theme = value; });",
						...(Object.hasOwn(module, "default") ? [`export { default } from ${host};`] : []),
					].join("\n"),
					loader: "js",
				};
			});
		},
	});
}

/** Test seam: clears the memoized canonical specifier resolutions. */
export function __resetLegacyPiResolutionCache(): void {
	clearLegacyPiResolutionCaches();
}
