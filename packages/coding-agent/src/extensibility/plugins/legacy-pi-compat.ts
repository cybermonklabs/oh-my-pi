// oxlint-disable-next-line typescript/triple-slash-reference -- legacy virtual module declarations.
/// <reference path="./legacy-pi-virtual-modules.d.ts" />

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import { types } from "node:util";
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

/**
 * What a module computes where the scan cannot read it, which a load helper checks at run time: the specifier of an
 * `import()` or `require()` that is no string literal, or the key of a computed read on the global object (`global`).
 * The source range of that argument or key.
 */
interface ComputedOperand {
	readonly kind: "import" | "require" | "global";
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
// A module's own binding of one of the global object's names: that name is no longer the global object there.
const GLOBAL_BINDING = 1 << 3;
const GLOBAL_THIS_BINDING = 1 << 4;
const SELF_BINDING = 1 << 5;
const WINDOW_BINDING = 1 << 6;

interface StructuralAstNode {
	readonly type: string;
	readonly [key: string]: unknown;
}

interface BindingScope {
	readonly parent: BindingScope | null;
	readonly ownsVarBindings: boolean;
	bindings: number;
	// Every name the scope binds, for the names no bit tracks ({@link scopeHasName}).
	readonly names: Set<string>;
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
		case "global":
			return GLOBAL_BINDING;
		case "globalThis":
			return GLOBAL_THIS_BINDING;
		case "self":
			return SELF_BINDING;
		case "window":
			return WINDOW_BINDING;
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
				scope.names.add(String(node.name));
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

	// An ambient declaration (`declare const require: …`) and a type-only import bind no name at run time.
	if (node.type === "ImportDeclaration" && node.importKind !== "type") {
		const specifiers = nodeArray(node, "specifiers");
		if (specifiers) {
			for (const value of specifiers) {
				const specifier = asAstNode(value);
				if (specifier && specifier.importKind !== "type") addPatternBindings(scope, specifier.local);
			}
		}
	} else if (node.type === "TSImportEqualsDeclaration") {
		addPatternBindings(scope, node.id);
	} else if ((node.type === "TSEnumDeclaration" || node.type === "TSModuleDeclaration") && node.declare !== true) {
		if (asAstNode(node.id)?.type === "Identifier") addPatternBindings(scope, node.id);
	} else if (node.type === "VariableDeclaration" && node.declare !== true) {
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
						names: new Set(),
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

/** Whether `scope` or a scope around it binds `name`. */
function scopeHasName(scope: BindingScope, name: string): boolean {
	let current: BindingScope | null = scope;
	while (current) {
		if (current.names.has(name)) return true;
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

function collectExtensionSpecifierReferences(
	source: string,
	importerPath: string,
	ast: ParseResult = parseExtensionSource(source, importerPath),
): ExtensionSpecifierReference[] {
	const references: ExtensionSpecifierReference[] = [];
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
			if (specifier?.type === "ImportNamespaceSpecifier") {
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
			if (callee?.type === "Import") {
				record("import", nodeArgument(node, 0));
			} else if (isIdentifier(callee, "require") && !scopeHasBinding(scope, REQUIRE_BINDING)) {
				record("require", nodeArgument(node, 0));
			} else if (isCreateRequireInvocation(callee, createRequireBindings, moduleNamespaceBindings)) {
				// `createRequire(base)(spec)` — pin the invoked bare dependency so it
				// loads without a runtime `node_modules` lookup. Relative specifiers
				// resolve against `base`, which is not rewritten, so restrict to bare.
				const argument = nodeArgument(node, 0);
				if (
					argument?.type === "StringLiteral" &&
					typeof argument.value === "string" &&
					isBareExtensionDependencySpecifier(argument.value)
				) {
					record("require", argument);
				}
			}
		}
	}
	return references;
}

/**
 * The built-in modules a graph module may name while a load of its graph stays reusable: ones that read nothing from
 * outside the process, besides `fs` and `fs/promises`, which are the graph module's tracked ones
 * ({@link trackedFsSpecifier}). Any other built-in (`child_process`, `worker_threads`, `module`, `vm`, `http`, `net`,
 * `sqlite`, `bun`, `bun:*`, one a later Bun adds) makes each load of the graph evaluate it again: see
 * {@link collectUnseenIo}.
 */
const IO_FREE_BUILTIN_MODULES: ReadonlySet<string> = new Set([
	"assert",
	"assert/strict",
	"async_hooks",
	"buffer",
	"console",
	"constants",
	"crypto",
	"diagnostics_channel",
	"events",
	"fs",
	"fs/promises",
	"os",
	"path",
	"path/posix",
	"path/win32",
	"perf_hooks",
	"process",
	"punycode",
	"querystring",
	"stream",
	"stream/consumers",
	"stream/promises",
	"stream/web",
	"string_decoder",
	"timers",
	"timers/promises",
	"tty",
	"url",
	"util",
	"util/types",
	"zlib",
]);

/** Globals that read files, the network or other processes where no tracked fs sees it, or that run code from text. */
const UNSEEN_IO_GLOBALS: ReadonlySet<string> = new Set([
	"Bun",
	"EventSource",
	"WebSocket",
	"Worker",
	"XMLHttpRequest",
	"createRequire",
	"eval",
	"fetch",
	"getBuiltinModule",
]);

/** Properties of `process` that load a binding, an addon or a module past the graph. */
const UNSEEN_IO_PROCESS_PROPERTIES: ReadonlySet<string> = new Set([
	"_linkedBinding",
	"binding",
	"dlopen",
	"getBuiltinModule",
	"mainModule",
]);

/** The specifiers of the built-in module that is `process`. */
const PROCESS_MODULE_SPECIFIERS: ReadonlySet<string> = new Set(["process", "node:process"]);

/**
 * The global object's names. Where a module binds one itself (`const globalThis = …`, a parameter `self`), the name is
 * that binding there, not the global object ({@link unshadowedGlobalReferences}). A read on the global object by a
 * computed key (`globalThis[key]`) may reach any global, so the key it reads is checked when it runs
 * ({@link globalObjectKey}).
 */
const GLOBAL_OBJECT_NAMES: ReadonlySet<string> = new Set(["global", "globalThis", "self", "window"]);

/**
 * The globals a computed read on the global object may not reach for its load to stay reusable: each one the scan
 * marks when a module names it ({@link collectUnseenIo}), the globals whose properties or calls it checks (`Function`,
 * `process`, `require`, `module`), and the global object itself, read by its own name.
 */
const UNSEEN_IO_GLOBAL_KEYS: ReadonlySet<string> = new Set([
	...UNSEEN_IO_GLOBALS,
	"Function",
	"process",
	"require",
	"module",
	...GLOBAL_OBJECT_NAMES,
]);

/**
 * The names a module may use with no binding of its own that read no property of the global object: the CommonJS
 * wrapper's parameters, a function's `arguments`, and the constants `undefined`, `NaN` and `Infinity`.
 */
const NO_GLOBAL_READ_NAMES: ReadonlySet<string> = new Set([
	"Infinity",
	"NaN",
	"__dirname",
	"__filename",
	"arguments",
	"exports",
	"module",
	"require",
	"undefined",
]);

/**
 * The properties of `import.meta` a module may read while its load stays reusable: its own location, and `env`, which
 * is `process.env` (whose reads are not seen). Any other (`require`, `resolve`, one a later Bun adds) may load past the
 * graph.
 */
const IMPORT_META_SEEN_PROPERTIES: ReadonlySet<string> = new Set([
	"dir",
	"dirname",
	"env",
	"file",
	"filename",
	"main",
	"path",
	"url",
]);

/**
 * The properties of the CommonJS `module` a module may use while its load stays reusable: its own exports and
 * location. Any other (`require`, `parent`, `children`, `constructor`) reaches other modules.
 */
const MODULE_SEEN_PROPERTIES: ReadonlySet<string> = new Set(["exports", "filename", "id", "loaded", "path", "paths"]);

/** Operators whose operands are only compared, or tested for a key: `x === process`, `"fetch" in globalThis`. */
const COMPARISON_OPERATORS: ReadonlySet<string> = new Set(["==", "!=", "===", "!==", "instanceof", "in"]);

/** The calls that write properties of their first argument: `Object.defineProperty(Array.prototype, …)`. */
const PROPERTY_WRITE_CALLS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["Object", new Set(["assign", "defineProperties", "defineProperty", "setPrototypeOf"])],
	["Reflect", new Set(["defineProperty", "deleteProperty", "set", "setPrototypeOf"])],
]);

/**
 * The names on the host's global object when this module loads: the built-ins (`Array`, `JSON`, `console`, `Bun`,
 * `process`) and what the host put there. A write to one (`fetch = …`) or to a property of one
 * (`Array.prototype.x = …`) writes state every extension reads.
 */
const HOST_GLOBAL_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(globalThis));

/** Expressions that give their `expression` and only state its type: `(globalThis as T)[key]` reads the global object. */
const TYPE_ASSERTION_TYPES: ReadonlySet<string> = new Set([
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSNonNullExpression",
	"TSTypeAssertion",
	"ParenthesizedExpression",
]);

/** `node` without the type assertions around it ({@link TYPE_ASSERTION_TYPES}). */
function withoutTypeAssertions(node: StructuralAstNode | null): StructuralAstNode | null {
	let current = node;
	while (current && TYPE_ASSERTION_TYPES.has(current.type)) current = asAstNode(current.expression);
	return current;
}

/** Keys under which a TypeScript node holds types only, which run nothing. */
const TYPE_ONLY_KEYS: ReadonlySet<string> = new Set([
	"implements",
	"returnType",
	"superTypeParameters",
	"typeAnnotation",
	"typeArguments",
	"typeParameters",
]);

/** The built-in module `specifier` names that is not I/O-free ({@link IO_FREE_BUILTIN_MODULES}); `null` for any other. */
function unseenIoBuiltin(specifier: string): string | null {
	if (specifier === "bun" || specifier.startsWith("bun:")) return specifier;
	const name = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
	if (!specifier.startsWith("node:") && !isBuiltin(specifier)) return null;
	return IO_FREE_BUILTIN_MODULES.has(name) ? null : specifier;
}

/** The name a member access reads when it is static (`a.b`, `a["b"]`); `null` for a computed one. */
function staticMemberName(node: StructuralAstNode): string | null {
	const property = asAstNode(node.property);
	if (node.computed !== true) return property?.type === "Identifier" ? String(property.name) : null;
	return property?.type === "StringLiteral" ? String(property.value) : null;
}

function isMemberNode(node: StructuralAstNode | null): node is StructuralAstNode {
	return node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression";
}

/** The nodes whose string is a module specifier, an import or export name, or a type: no key a call takes. */
const NAME_STRING_PARENTS: ReadonlySet<string> = new Set([
	"DeclareModule",
	"ExportAllDeclaration",
	"ExportNamedDeclaration",
	"ExportSpecifier",
	"ImportAttribute",
	"ImportDeclaration",
	"ImportSpecifier",
	"TSExternalModuleReference",
	"TSImportType",
	"TSLiteralType",
	"TSModuleDeclaration",
]);

/**
 * Whether string `node` (a literal, or a template with no expression) is `constructor` where a call may take it as a
 * key (`Reflect.get(fn, "constructor")`, `Object.getOwnPropertyDescriptor(fn, "constructor")`): not a static member's
 * key, which the member check reads; not a property key; not compared or tested; not a module specifier or a type.
 */
function constructorKeyString(node: StructuralAstNode, parent: StructuralAstNode | null, key: string | null): boolean {
	let value: unknown;
	if (node.type === "StringLiteral") value = node.value;
	else {
		const quasis = nodeArray(node, "quasis");
		if ((nodeArray(node, "expressions")?.length ?? 0) > 0 || quasis?.length !== 1) return false;
		value = (asAstNode(quasis[0])?.value as { cooked?: unknown } | undefined)?.cooked;
	}
	if (value !== "constructor" || !parent) return value === "constructor";
	if (node.type === "StringLiteral" && isMemberNode(parent) && key === "property") return false;
	if (key === "key") return false;
	if (parent.type === "BinaryExpression" && COMPARISON_OPERATORS.has(String(parent.operator))) return false;
	if (parent.type === "SwitchCase" && key === "test") return false;
	return !NAME_STRING_PARENTS.has(parent.type);
}

/** The object a member chain starts from, through type assertions: `globalThis` for `(globalThis as T).a.b`. */
function memberRoot(node: StructuralAstNode | null): StructuralAstNode | null {
	let current = withoutTypeAssertions(node);
	while (isMemberNode(current)) current = withoutTypeAssertions(asAstNode(current.object));
	return current;
}

/** The name an import or export specifier gives (`a` or `"a"`). */
function moduleExportName(node: StructuralAstNode | null): string | null {
	if (node?.type === "Identifier") return String(node.name);
	if (node?.type === "StringLiteral") return String(node.value);
	return null;
}

/** The string literal a call's first argument is, through type assertions; `null` for any other argument. */
function literalArgument(node: StructuralAstNode | null): StructuralAstNode | null {
	const argument = withoutTypeAssertions(nodeArgument(node, 0));
	return argument?.type === "StringLiteral" && typeof argument.value === "string" ? argument : null;
}

/** Whether `node` is a `require()` of a string literal that names `process`. */
function isProcessRequire(node: StructuralAstNode | null): boolean {
	return (
		node?.type === "CallExpression" &&
		isIdentifier(asAstNode(node.callee), "require") &&
		PROCESS_MODULE_SPECIFIERS.has(String(literalArgument(node)?.value))
	);
}

/**
 * The keys an object pattern takes (`{ a, "b": c }`), or `null` when it takes keys the scan cannot read: a computed
 * key or a rest element.
 */
function destructuredKeys(pattern: StructuralAstNode): string[] | null {
	const keys: string[] = [];
	for (const value of nodeArray(pattern, "properties") ?? []) {
		const property = asAstNode(value);
		if (property?.type !== "ObjectProperty") return null;
		const key = asAstNode(property.key);
		if (property.computed !== true && key?.type === "Identifier") keys.push(String(key.name));
		else if (key?.type === "StringLiteral") keys.push(String(key.value));
		else return null;
	}
	return keys;
}

/** Adds each identifier `pattern` binds (a declaration's, a parameter's) to `into`; a default value binds none. */
function addBindingIdentifiers(into: Set<StructuralAstNode>, pattern: unknown): void {
	const stack: unknown[] = [pattern];
	while (stack.length > 0) {
		const node = asAstNode(stack.pop());
		if (!node) continue;
		switch (node.type) {
			case "Identifier":
				into.add(node);
				break;
			case "AssignmentPattern":
				stack.push(node.left);
				break;
			case "RestElement":
				stack.push(node.argument);
				break;
			case "ArrayPattern":
				stack.push(...(nodeArray(node, "elements") ?? []));
				break;
			case "ObjectPattern":
				for (const value of nodeArray(node, "properties") ?? []) {
					const property = asAstNode(value);
					if (property) stack.push(property.type === "RestElement" ? property.argument : property.value);
				}
				break;
			case "TSParameterProperty":
				stack.push(node.parameter);
				break;
		}
	}
}

/**
 * Adds what an assignment target writes (an identifier, a member, each one a pattern writes) to `into`, through type
 * assertions; a default value writes none.
 */
function addWriteTargets(into: Set<StructuralAstNode>, target: unknown): void {
	const stack: unknown[] = [target];
	while (stack.length > 0) {
		const node = withoutTypeAssertions(asAstNode(stack.pop()));
		if (!node) continue;
		if (node.type === "Identifier" || node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
			into.add(node);
			continue;
		}
		switch (node.type) {
			case "AssignmentPattern":
				stack.push(node.left);
				break;
			case "RestElement":
				stack.push(node.argument);
				break;
			case "ArrayPattern":
				stack.push(...(nodeArray(node, "elements") ?? []));
				break;
			case "ObjectPattern":
				for (const value of nodeArray(node, "properties") ?? []) {
					const property = asAstNode(value);
					if (property) stack.push(property.type === "RestElement" ? property.argument : property.value);
				}
				break;
		}
	}
}

/**
 * The identifiers of `ast` that name the global object (`global`, `globalThis`, `self`, `window`) or the CommonJS
 * `module`, each where no binding of the module hides it ({@link scopeHasBinding}); every identifier no binding of
 * the module names where it stands (`free`: a global's name, or no reference at all, as a property key is); and the
 * names a module binds to `require()` of `process` (`const proc = require("node:process")`), wherever it declares
 * them.
 */
function scanBindings(ast: ParseResult): {
	readonly unshadowed: ReadonlySet<StructuralAstNode>;
	readonly free: ReadonlySet<StructuralAstNode>;
	readonly processRequireAliases: ReadonlySet<string>;
} {
	const unshadowed = new Set<StructuralAstNode>();
	const free = new Set<StructuralAstNode>();
	const processRequireAliases = new Set<string>();
	const select = (node: StructuralAstNode): boolean =>
		node.type === "VariableDeclarator" || node.type === "Identifier";
	for (const { node, scope } of collectScopedAstNodes(ast, select)) {
		if (node.type === "Identifier") {
			const name = String(node.name);
			if (scopeHasName(scope, name)) continue;
			free.add(node);
			if (GLOBAL_OBJECT_NAMES.has(name) || name === "module") unshadowed.add(node);
			continue;
		}
		const id = asAstNode(node.id);
		if (id?.type === "Identifier" && isProcessRequire(withoutTypeAssertions(asAstNode(node.init)))) {
			processRequireAliases.add(String(id.name));
		}
	}
	return { unshadowed, free, processRequireAliases };
}

/** How a value is used where it stands: by its parent and key, through type assertions. */
type ValueUse = "member" | "tested" | "destructured" | "written" | "value";

/** The object pattern a value at (`parent`, `key`) is destructured by (`const { a } = value`), or `null`. */
function destructuringPattern(parent: StructuralAstNode | null, key: string | null): StructuralAstNode | null {
	if (!parent) return null;
	let pattern: StructuralAstNode | null = null;
	if (parent.type === "VariableDeclarator" && key === "init") pattern = asAstNode(parent.id);
	else if ((parent.type === "AssignmentExpression" || parent.type === "AssignmentPattern") && key === "right") {
		pattern = withoutTypeAssertions(asAstNode(parent.left));
	}
	return pattern?.type === "ObjectPattern" ? pattern : null;
}

/**
 * The use of `node` at (`parent`, `key`): the object of a member (whose own check reads it), only tested (`typeof`,
 * `!`, a comparison, a condition), destructured by an object pattern, written (an assignment target), or used as a
 * value, which may hand it anywhere.
 */
function valueUse(
	node: StructuralAstNode,
	parent: StructuralAstNode | null,
	key: string | null,
	writeTargets: ReadonlySet<StructuralAstNode>,
): ValueUse {
	if (!parent) return "value";
	if (isMemberNode(parent) && key === "object") return "member";
	if (parent.type === "UnaryExpression" && (parent.operator === "typeof" || parent.operator === "!")) return "tested";
	if (parent.type === "BinaryExpression" && COMPARISON_OPERATORS.has(String(parent.operator))) return "tested";
	if (
		key === "test" &&
		(parent.type === "IfStatement" ||
			parent.type === "ConditionalExpression" ||
			parent.type === "WhileStatement" ||
			parent.type === "DoWhileStatement")
	) {
		return "tested";
	}
	if (destructuringPattern(parent, key)) return "destructured";
	if (writeTargets.has(node)) return "written";
	return "value";
}

/**
 * What a module's source does that reads where no tracked fs of the graph sees it, read off its syntax (comments and
 * strings do not count); its first write to state on the global object; and what it computes that a load helper
 * checks when it runs ({@link ComputedOperand}). A type assertion is seen through: `(globalThis as T).Bun` names `Bun`.
 *
 * `reason` names the first use of I/O no tracked fs sees, or is `null`:
 * - a global that does I/O or runs text as code ({@link UNSEEN_IO_GLOBALS}), named anywhere, a module's own binding
 *   of the name included, or a static key of an object pattern (`const { fetch: f } = anything`);
 * - `Function` called, constructed, used as a value, or by `call`, `apply`, `bind` or a computed key; a function's
 *   `.constructor` (or `["constructor"]`) other than compared, tested, assigned, or read for its `name` or
 *   `prototype`; a `constructor` key taken by an object pattern (`const { constructor: make } = fn`), and the string
 *   `constructor` anywhere a call may take it as a key (`Reflect.get(fn, "constructor")`): any but a member's key, a
 *   property key, a compared or tested string, a module specifier and a type;
 * - `process` (any binding of the name, a default or namespace import of `process` or `node:process`, a `require()`
 *   of it, the global object's `process`): a property that loads past the graph ({@link UNSEEN_IO_PROCESS_PROPERTIES})
 *   by a static key, a named import or a destructured key; any computed key; a destructuring with a computed key or a
 *   rest element; or `process` used as a value;
 * - `import.meta` read for a property not in {@link IMPORT_META_SEEN_PROPERTIES}, by a computed key, by a
 *   destructuring that takes another key, or used as a value; an `import()` of `process`;
 * - `require` used as a value, or any property of it but `require.main` compared;
 * - the CommonJS `module` (where the module does not bind the name) read for a property not in
 *   {@link MODULE_SEEN_PROPERTIES}, by a computed key, or used as a value;
 * - the global object (each of its names where the module does not bind it): read for a global this list names
 *   (`Function`, `require`, `module`, its own names) by a static key; destructured for one, by a computed key or by a
 *   rest element; or used as a value (`const realm = self`, `Reflect.get(self, key)`);
 * - a built-in module that is not I/O-free ({@link unseenIoBuiltin}) and a host package's I/O
 *   ({@link unseenIoHostImport});
 * - a computed `import()`, and a spread argument of an `import()` or `require()`.
 * A read on the global object by a computed key is no use: the key it reads is checked when it runs
 * ({@link globalObjectKey}).
 *
 * `globalWrite` names the first write of state on the global object, or is `null`: an assignment, update, `delete` or
 * pattern target whose member chain starts at the global object, at `process`, or at a name no binding of the module
 * names where it stands (a global's: `Array.prototype.x = 1`, `bus.version = 2` for a global another extension
 * made), or that is one such name, but the CommonJS wrapper's names ({@link NO_GLOBAL_READ_NAMES}); a call of
 * `Object` or `Reflect` that writes its first argument's properties ({@link PROPERTY_WRITE_CALLS}) on one; a method
 * call on an object the global object holds (`globalThis.bus.emit()`), or on a global by its bare name that the
 * host's global object did not have when this module loaded (`bus.emit()`, not `console.log()`:
 * {@link HOST_GLOBAL_NAMES}); and the global object used as a value. A write through an alias (`const bus =
 * globalThis.bus; bus.x = 1`) or through a call's result or argument is not seen.
 *
 * `globalReads` names each property of the global object the module reads by a static name: a member of the global
 * object (`globalThis.bus`, `self["bus"]`), a key of a destructuring of it (`const { bus } = globalThis`), or a name
 * no binding of the module names where it stands (`bus`), but the global object's own names and the CommonJS
 * wrapper's ({@link NO_GLOBAL_READ_NAMES}). A target only written (`globalThis.bus = …`, a pattern target, `delete`)
 * is no read; an update or a compound assignment (`??=`) is. A load checks each such property when it settles and
 * when a later load would reuse it ({@link ExtensionGraphReads}).
 */
function collectUnseenIo(
	ast: ParseResult,
	references: readonly ExtensionSpecifierReference[],
): {
	readonly reason: string | null;
	readonly globalWrite: string | null;
	readonly globalReads: string[];
	readonly computedCalls: ComputedOperand[];
} {
	let reason: string | null = null;
	const note = (what: string): void => {
		reason ??= what;
	};
	let globalWrite: string | null = null;
	const write = (what: string): void => {
		globalWrite ??= what;
	};
	// The source literal of each type-only import or export, which loads nothing.
	const typeOnlySources = new Set<number>();
	// The names each import or export of a static specifier takes, by the specifier's source position; `null` takes
	// them all (a namespace, a default import, `export *`); a specifier with no entry is taken whole too.
	const importedNames = new Map<number, readonly string[] | null>();
	const { unshadowed, free, processRequireAliases } = scanBindings(ast);
	// The names a module imports `process` as (`import proc from "node:process"`, `import * as proc from …`).
	const processAliases = new Set(processRequireAliases);
	const program = asAstNode(ast.program);
	for (const value of program ? (nodeArray(program, "body") ?? []) : []) {
		const statement = asAstNode(value);
		if (statement?.type !== "ImportDeclaration" || statement.importKind === "type") continue;
		if (!PROCESS_MODULE_SPECIFIERS.has(String(asAstNode(statement.source)?.value))) continue;
		for (const specifierValue of nodeArray(statement, "specifiers") ?? []) {
			const specifier = asAstNode(specifierValue);
			const local = asAstNode(specifier?.local);
			if (!specifier || specifier.importKind === "type" || local?.type !== "Identifier") continue;
			const imported =
				specifier.type === "ImportSpecifier" ? moduleExportName(asAstNode(specifier.imported)) : "default";
			if (imported === "default" || specifier.type === "ImportNamespaceSpecifier") {
				processAliases.add(String(local.name));
			} else if (imported === null || UNSEEN_IO_PROCESS_PROPERTIES.has(imported)) {
				note(`process.${imported}`);
			}
		}
	}
	const isGlobalObject = (node: StructuralAstNode | null): boolean =>
		node?.type === "Identifier" && GLOBAL_OBJECT_NAMES.has(String(node.name)) && unshadowed.has(node);
	const isModuleObject = (node: StructuralAstNode | null): boolean =>
		node !== null && isIdentifier(node, "module") && unshadowed.has(node);
	// `process` itself, not through type assertions: the node whose use the scan reads.
	const isProcessValue = (node: StructuralAstNode | null): boolean => {
		if (node?.type === "Identifier") return node.name === "process" || processAliases.has(String(node.name));
		if (isProcessRequire(node)) return true;
		if (!isMemberNode(node)) return false;
		const name = staticMemberName(node);
		const object = withoutTypeAssertions(asAstNode(node.object));
		if (name === "process") return isGlobalObject(object);
		return name === "default" && object?.type === "Identifier" && processAliases.has(String(object.name));
	};
	const isProcessObject = (node: StructuralAstNode | null): boolean => isProcessValue(withoutTypeAssertions(node));
	// Whether a member chain starting at `root` holds state on the global object: a name of it, `process`, a global.
	const holdsGlobalState = (root: StructuralAstNode | null): string | null => {
		if (isGlobalObject(root) || isProcessObject(root)) {
			return root?.type === "Identifier" ? String(root.name) : "process";
		}
		if (root?.type !== "Identifier") return null;
		const name = String(root.name);
		return free.has(root) && !GLOBAL_OBJECT_NAMES.has(name) && !NO_GLOBAL_READ_NAMES.has(name) ? name : null;
	};
	// A global another extension made, by its bare name: a method call on it may change its state.
	const madeGlobal = (root: StructuralAstNode | null): string | null => {
		const name = holdsGlobalState(root);
		return root?.type === "Identifier" && name !== null && !HOST_GLOBAL_NAMES.has(name) ? name : null;
	};
	const writeTargets = new Set<StructuralAstNode>();
	const bindingIdentifiers = new Set<StructuralAstNode>();
	const computedCalls: ComputedOperand[] = [];
	const globalReads = new Set<string>();
	// Whether `node`, at `parent`, is only written: an update or a compound assignment reads it first.
	const onlyWritten = (node: StructuralAstNode, parent: StructuralAstNode | null): boolean =>
		writeTargets.has(node) &&
		parent?.type !== "UpdateExpression" &&
		!(parent?.type === "AssignmentExpression" && parent.operator !== "=");
	const computed = (kind: "import" | "require", argument: StructuralAstNode | null): void => {
		if (!argument || argument.type === "StringLiteral") return;
		// A spread argument is no specifier a load helper can take.
		if (argument.type === "SpreadElement") {
			note(`a spread ${kind}()`);
			return;
		}
		// A CommonJS graph module's computed `require()` is the graph's own ({@link seeGraphRequire}); the fingerprint
		// marks an ES module's one, which is not ({@link extensionGraphFingerprint}).
		if (kind === "import") note("a computed import()");
		if (typeof argument.start === "number" && typeof argument.end === "number") {
			computedCalls.push({ kind, start: argument.start, end: argument.end });
		}
	};
	const literalImport = (argument: StructuralAstNode | null): void => {
		if (argument?.type === "StringLiteral" && PROCESS_MODULE_SPECIFIERS.has(String(argument.value))) {
			note(`an import() of ${String(argument.value)}`);
		}
	};
	const sourceNames = (source: unknown, names: readonly string[] | null): void => {
		const literal = asAstNode(source);
		if (typeof literal?.start === "number") importedNames.set(literal.start, names);
	};
	// `process`, `import.meta` or the CommonJS `module`, used at (`parent`, `key`): `allowed` tells a key it may take.
	const checkUse = (
		what: string,
		node: StructuralAstNode,
		parent: StructuralAstNode | null,
		key: string | null,
		allowed: (name: string) => boolean,
	): void => {
		const use = valueUse(node, parent, key, writeTargets);
		if (use === "member" || use === "tested") return;
		if (use === "destructured") {
			const keys = destructuredKeys(destructuringPattern(parent, key)!);
			if (keys === null) note(`${what} destructured by a computed key or a rest element`);
			else {
				const taken = keys.find(name => !allowed(name));
				if (taken !== undefined) note(`${what}.${taken}`);
			}
			return;
		}
		note(`${what} used as a value`);
	};
	const stack: Array<{ node: StructuralAstNode; parent: StructuralAstNode | null; key: string | null }> = [];
	if (program) stack.push({ node: program, parent: null, key: null });
	while (stack.length > 0) {
		// `parent` and `key` place the node through type assertions: `(process as T)[key]` is a member of `process`.
		const { node, parent, key } = stack.pop()!;
		// A name that is no reference: a static member's property, an object or class key, an import or export name,
		// a namespace's name, a label.
		const nameOnly =
			node.type === "Identifier" &&
			((isMemberNode(parent) && key === "property" && parent.computed !== true) ||
				(key === "key" && parent?.computed !== true) ||
				parent?.type === "ImportSpecifier" ||
				parent?.type === "ImportDefaultSpecifier" ||
				parent?.type === "ImportNamespaceSpecifier" ||
				parent?.type === "ExportSpecifier" ||
				parent?.type === "TSModuleDeclaration" ||
				key === "label");
		switch (node.type) {
			case "TSInterfaceDeclaration":
			case "TSTypeAliasDeclaration":
			case "TSDeclareFunction":
				continue;
			case "TSModuleDeclaration":
			case "VariableDeclaration":
			case "ClassDeclaration":
				// An ambient declaration (`declare global { … }`, `declare const self: T`) runs nothing.
				if (node.declare === true) continue;
				if (node.type === "ClassDeclaration") addBindingIdentifiers(bindingIdentifiers, node.id);
				break;
			case "ImportDeclaration":
			case "ExportNamedDeclaration":
			case "ExportAllDeclaration": {
				if (node.importKind === "type" || node.exportKind === "type") {
					const source = asAstNode(node.source);
					if (typeof source?.start === "number") typeOnlySources.add(source.start);
					continue;
				}
				// A re-export of `process` hands what it loads to modules that import it by another name.
				const reexportsProcess =
					node.type !== "ImportDeclaration" &&
					PROCESS_MODULE_SPECIFIERS.has(String(asAstNode(node.source)?.value));
				if (node.type === "ExportAllDeclaration") {
					if (reexportsProcess) note("a re-export of process");
					break;
				}
				let names: string[] | null = [];
				for (const value of nodeArray(node, "specifiers") ?? []) {
					const specifier = asAstNode(value);
					if (!specifier || specifier.importKind === "type" || specifier.exportKind === "type") continue;
					const name =
						specifier.type === "ImportSpecifier"
							? moduleExportName(asAstNode(specifier.imported))
							: specifier.type === "ExportSpecifier"
								? moduleExportName(asAstNode(specifier.local))
								: null;
					if (name === null) {
						names = null;
						break;
					}
					names.push(name);
				}
				if (reexportsProcess && (names === null || names.some(name => UNSEEN_IO_PROCESS_PROPERTIES.has(name)))) {
					note("a re-export of process");
				}
				sourceNames(node.source, names);
				break;
			}
			case "VariableDeclarator": {
				addBindingIdentifiers(bindingIdentifiers, node.id);
				// `const { a } = require("x")` and `const { a } = await import("x")` take only `a` of "x".
				const id = asAstNode(node.id);
				let init = withoutTypeAssertions(asAstNode(node.init));
				if (init?.type === "AwaitExpression") init = withoutTypeAssertions(asAstNode(init.argument));
				const required =
					init?.type === "CallExpression" &&
					(isIdentifier(asAstNode(init.callee), "require") || asAstNode(init.callee)?.type === "Import");
				const literal =
					init?.type === "ImportExpression" ? asAstNode(init.source) : required ? literalArgument(init) : null;
				if (id?.type === "ObjectPattern" && literal?.type === "StringLiteral") {
					sourceNames(literal, destructuredKeys(id));
				}
				break;
			}
			case "FunctionDeclaration":
			case "FunctionExpression":
			case "ArrowFunctionExpression":
			case "ObjectMethod":
			case "ClassMethod":
			case "ClassPrivateMethod":
			case "TSDeclareMethod":
				addBindingIdentifiers(bindingIdentifiers, node.id);
				for (const parameter of nodeArray(node, "params") ?? []) {
					addBindingIdentifiers(bindingIdentifiers, parameter);
				}
				break;
			case "ClassExpression":
				addBindingIdentifiers(bindingIdentifiers, node.id);
				break;
			case "CatchClause":
				addBindingIdentifiers(bindingIdentifiers, node.param);
				break;
			case "AssignmentExpression":
				addWriteTargets(writeTargets, node.left);
				break;
			case "UpdateExpression":
				addWriteTargets(writeTargets, node.argument);
				break;
			case "UnaryExpression":
				if (node.operator === "delete") addWriteTargets(writeTargets, node.argument);
				break;
			case "ForInStatement":
			case "ForOfStatement":
				if (asAstNode(node.left)?.type !== "VariableDeclaration") addWriteTargets(writeTargets, node.left);
				break;
			case "ObjectPattern":
				for (const value of nodeArray(node, "properties") ?? []) {
					const property = asAstNode(value);
					const propertyKey = property?.type === "ObjectProperty" ? asAstNode(property.key) : null;
					const name = moduleExportName(propertyKey);
					if (name === "constructor" && (property?.computed !== true || propertyKey?.type === "StringLiteral")) {
						note("a destructured constructor");
					} else if (name !== null && property?.computed !== true && UNSEEN_IO_GLOBALS.has(name)) {
						note(`a destructured ${name}`);
					}
				}
				break;
			case "StringLiteral":
			case "TemplateLiteral":
				if (constructorKeyString(node, parent, key)) note("a constructor key");
				break;
			case "ImportExpression":
				computed("import", asAstNode(node.source));
				literalImport(asAstNode(node.source));
				break;
			case "CallExpression": {
				const callee = withoutTypeAssertions(asAstNode(node.callee));
				if (callee?.type === "Import") {
					computed("import", nodeArgument(node, 0));
					literalImport(nodeArgument(node, 0));
				} else if (isIdentifier(callee, "require")) computed("require", nodeArgument(node, 0));
				if (isMemberNode(callee)) {
					const object = withoutTypeAssertions(asAstNode(callee.object));
					const writes = object?.type === "Identifier" ? PROPERTY_WRITE_CALLS.get(String(object.name)) : undefined;
					const method = staticMemberName(callee);
					if (writes && method !== null && writes.has(method)) {
						const target = holdsGlobalState(memberRoot(nodeArgument(node, 0)));
						if (target !== null) write(`${String(object?.name)}.${method} on ${target}`);
					}
					if (isMemberNode(object)) {
						const target = memberRoot(object);
						const made = madeGlobal(target);
						if (isGlobalObject(target)) write(`a method call on an object ${String(target?.name)} holds`);
						else if (made !== null) write(`a method call on an object the global ${made} holds`);
					} else {
						const made = madeGlobal(object);
						if (made !== null) write(`a method call on the global ${made}`);
					}
				}
				break;
			}
			case "MemberExpression":
			case "OptionalMemberExpression": {
				const name = staticMemberName(node);
				// A key the scan cannot read: `a[key]`, not `a["b"]` or `a.#b`.
				const computedKey = node.computed === true && name === null;
				const object = withoutTypeAssertions(asAstNode(node.object));
				if (writeTargets.has(node)) {
					const target = holdsGlobalState(memberRoot(node));
					if (target !== null) write(`a write to a property of ${target}`);
				}
				if (isProcessObject(object)) {
					if (computedKey) note("a computed member of process");
					else if (name !== null && UNSEEN_IO_PROCESS_PROPERTIES.has(name)) note(`process.${name}`);
				} else if (
					isMemberNode(object) &&
					staticMemberName(object) === "process" &&
					name !== null &&
					UNSEEN_IO_PROCESS_PROPERTIES.has(name)
				) {
					note(`process.${name}`);
				}
				if (object && isModuleObject(object)) {
					if (computedKey) note("a computed member of module");
					else if (name !== null && !MODULE_SEEN_PROPERTIES.has(name)) note(`module.${name}`);
				}
				if (object?.type === "MetaProperty" && isIdentifier(asAstNode(object.meta), "import")) {
					if (computedKey) note("a computed member of import.meta");
					else if (name !== null && !IMPORT_META_SEEN_PROPERTIES.has(name)) note(`import.meta.${name}`);
				}
				if (isIdentifier(object, "require")) {
					const compared = name === "main" && valueUse(node, parent, key, writeTargets) === "tested";
					if (!compared) note(computedKey ? "a computed member of require" : `require.${name}`);
				}
				if (isIdentifier(object, "Function")) {
					if (computedKey) note("a computed member of Function");
					else if (name === "call" || name === "apply" || name === "bind") note(`Function.${name}`);
				}
				if (name === "constructor") {
					const use = valueUse(node, parent, key, writeTargets);
					const read = use === "member" && parent ? staticMemberName(parent) : null;
					if (use !== "tested" && use !== "written" && read !== "name" && read !== "prototype") {
						note("a function's constructor");
					}
				}
				if (isGlobalObject(object)) {
					const property = asAstNode(node.property);
					if (name !== null) {
						if (
							UNSEEN_IO_GLOBALS.has(name) ||
							name === "Function" ||
							name === "require" ||
							name === "module" ||
							GLOBAL_OBJECT_NAMES.has(name)
						) {
							note(`${String(object?.name)}.${name}`);
						} else if (!onlyWritten(node, parent)) globalReads.add(name);
					} else if (typeof property?.start === "number" && typeof property.end === "number") {
						computedCalls.push({ kind: "global", start: property.start, end: property.end });
					} else {
						note(`a computed read on ${String(object?.name)}`);
					}
				}
				break;
			}
			case "MetaProperty":
				if (isIdentifier(asAstNode(node.meta), "import") && isIdentifier(asAstNode(node.property), "meta")) {
					checkUse("import.meta", node, parent, key, name => IMPORT_META_SEEN_PROPERTIES.has(name));
				}
				continue;
			case "Identifier": {
				if (nameOnly) break;
				const name = String(node.name);
				if (UNSEEN_IO_GLOBALS.has(name)) note(name);
				// A binding the module declares is no use of what the name names elsewhere.
				if (bindingIdentifiers.has(node)) break;
				if (
					free.has(node) &&
					!GLOBAL_OBJECT_NAMES.has(name) &&
					!NO_GLOBAL_READ_NAMES.has(name) &&
					!onlyWritten(node, parent)
				) {
					globalReads.add(name);
				}
				if (
					writeTargets.has(node) &&
					free.has(node) &&
					!GLOBAL_OBJECT_NAMES.has(name) &&
					!NO_GLOBAL_READ_NAMES.has(name)
				) {
					write(`an assignment to the global ${name}`);
				}
				const callee = (parent?.type === "CallExpression" || parent?.type === "NewExpression") && key === "callee";
				if (name === "Function") {
					const use = valueUse(node, parent, key, writeTargets);
					if (callee) note("Function");
					else if (use !== "member" && use !== "tested") note("Function used as a value");
				} else if (name === "require") {
					const use = valueUse(node, parent, key, writeTargets);
					if (!callee && use !== "member" && use !== "tested") note("require used as a value");
				} else if (isModuleObject(node)) {
					checkUse("module", node, parent, key, property => MODULE_SEEN_PROPERTIES.has(property));
				} else if (isGlobalObject(node)) {
					const use = valueUse(node, parent, key, writeTargets);
					if (use === "destructured") {
						const keys = destructuredKeys(destructuringPattern(parent, key)!);
						const taken = keys?.find(property => UNSEEN_IO_GLOBAL_KEYS.has(property));
						if (keys === null) note(`${name} destructured by a computed key or a rest element`);
						else if (taken !== undefined) note(`${name}.${taken}`);
						else for (const property of keys) globalReads.add(property);
					} else if (use !== "member" && use !== "tested") {
						note(`${name} used as a value`);
						write(`${name} used as a value`);
					}
				}
				break;
			}
		}
		if (!nameOnly && isProcessValue(node) && !bindingIdentifiers.has(node)) {
			const declaresAlias =
				node.type === "CallExpression" &&
				parent?.type === "VariableDeclarator" &&
				key === "init" &&
				asAstNode(parent.id)?.type === "Identifier";
			if (!declaresAlias) checkUse("process", node, parent, key, name => !UNSEEN_IO_PROCESS_PROPERTIES.has(name));
		}
		for (const childKey in node) {
			if (isAstMetadataKey(childKey) || TYPE_ONLY_KEYS.has(childKey)) continue;
			// A type assertion's expression stands where the assertion does.
			const through = TYPE_ASSERTION_TYPES.has(node.type) && childKey === "expression";
			const childParent = through ? parent : node;
			const childKeyAt = through ? key : childKey;
			const value = node[childKey];
			if (Array.isArray(value)) {
				for (let index = value.length - 1; index >= 0; index--) {
					const child = asAstNode(value[index]);
					if (child) stack.push({ node: child, parent: childParent, key: childKeyAt });
				}
			} else {
				const child = asAstNode(value);
				if (child) stack.push({ node: child, parent: childParent, key: childKeyAt });
			}
		}
	}
	for (const reference of references) {
		if (typeOnlySources.has(reference.start)) continue;
		const builtin = unseenIoBuiltin(reference.specifier);
		if (builtin) note(`the built-in module ${builtin}`);
		const names = importedNames.has(reference.start) ? importedNames.get(reference.start)! : null;
		const host = unseenIoHostImport(reference.specifier, names);
		if (host) note(host);
	}
	computedCalls.sort((left, right) => left.start - right.start);
	return { reason, globalWrite, globalReads: [...globalReads].sort(), computedCalls };
}

// 7: a row holds the properties of the global object the module reads by a static name (`global_reads`), which a
// load checks to reuse an earlier one ({@link ExtensionGraphReads}). Code that reads rows of 6 would check none of
// them.
const EXTENSION_PARSE_CACHE_SCHEMA_VERSION = 7;
const CREATE_EXTENSION_PARSE_CACHE_TABLE =
	"CREATE TABLE IF NOT EXISTS extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL, unseen_io TEXT, global_write TEXT, global_reads TEXT NOT NULL, computed_calls TEXT NOT NULL)";
const EXTENSION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const EXTENSION_PARSE_CACHE_MAX_ENTRIES = 10_000;

interface ExtensionSourceAnalysis {
	readonly sourceType: "script" | "module";
	readonly references: readonly ExtensionSpecifierReference[];
	/** Script source with an unshadowed `require(...)`, `exports`, or `module.exports` use. Always false for modules. */
	readonly hasCommonJsSyntax: boolean;
	/** The first use of I/O no tracked fs sees, named ({@link collectUnseenIo}); `null` when there is none. */
	readonly unseenIo: string | null;
	/** The first write of state on the global object, named ({@link collectUnseenIo}); `null` when there is none. */
	readonly globalWrite: string | null;
	/** The properties of the global object it reads by a static name ({@link collectUnseenIo}). */
	readonly globalReads: readonly string[];
	/** What the module computes that a load helper checks when it runs, by source position. */
	readonly computedCalls: readonly ComputedOperand[];
}

interface ExtensionParseCacheRow {
	source_type: "script" | "module";
	references: string;
	commonjs_syntax: number;
	unseen_io: string | null;
	global_write: string | null;
	global_reads: string;
	computed_calls: string;
}

let extensionParseCacheDb: Database | null | undefined;
const extensionSourceAnalysisCache = new Map<string, ExtensionSourceAnalysis>();

function extensionParseCacheKey(source: string, importerPath: string): string {
	return `${EXTENSION_PARSE_CACHE_SCHEMA_VERSION}:${path.extname(importerPath).toLowerCase()}:${Bun.hash(source).toString(16)}`;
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
		const references = JSON.parse(row.references) as unknown;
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
			)
		) {
			return null;
		}
		const computedCalls = JSON.parse(row.computed_calls) as unknown;
		const globalReads = JSON.parse(row.global_reads) as unknown;
		if (!Array.isArray(globalReads) || !globalReads.every(name => typeof name === "string")) return null;
		if (
			(row.unseen_io !== null && typeof row.unseen_io !== "string") ||
			(row.global_write !== null && typeof row.global_write !== "string") ||
			!Array.isArray(computedCalls) ||
			!computedCalls.every(
				call =>
					call &&
					typeof call === "object" &&
					(call.kind === "import" || call.kind === "require" || call.kind === "global") &&
					typeof call.start === "number" &&
					typeof call.end === "number",
			)
		) {
			return null;
		}
		return {
			sourceType: row.source_type,
			references: references as ExtensionSpecifierReference[],
			hasCommonJsSyntax: row.commonjs_syntax === 1,
			unseenIo: row.unseen_io,
			globalWrite: row.global_write,
			globalReads: globalReads as string[],
			computedCalls: computedCalls as ComputedOperand[],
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
			db.run(
				"INSERT OR REPLACE INTO extension_parse_cache (cache_key, source_type, [references], commonjs_syntax, unseen_io, global_write, global_reads, computed_calls) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[
					cacheKey,
					analysis.sourceType,
					JSON.stringify(analysis.references),
					analysis.hasCommonJsSyntax ? 1 : 0,
					analysis.unseenIo,
					analysis.globalWrite,
					JSON.stringify(analysis.globalReads),
					JSON.stringify(analysis.computedCalls),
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
				"SELECT source_type, [references], commonjs_syntax, unseen_io, global_write, global_reads, computed_calls FROM extension_parse_cache WHERE cache_key = ?",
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
	const references = collectExtensionSpecifierReferences(source, importerPath, ast);
	const { reason: unseenIo, globalWrite, globalReads, computedCalls } = collectUnseenIo(ast, references);
	const analysis: ExtensionSourceAnalysis = {
		sourceType,
		references,
		unseenIo,
		globalWrite,
		globalReads,
		computedCalls,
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

/** Text put around a source range: a call of a load helper around a computed specifier ({@link computedCallWraps}). */
interface SourceWrap {
	readonly start: number;
	readonly end: number;
	readonly before: string;
	readonly after: string;
}

function applySpecifierReplacements(
	source: string,
	replacements: ReadonlyArray<ExtensionSpecifierReference & { readonly replacement: string }>,
	wraps: readonly SourceWrap[] = [],
): string {
	const edits = [
		...replacements.map(({ start, end, replacement }) => ({ start, end, text: JSON.stringify(replacement) })),
		...wraps.flatMap(({ start, end, before, after }) => [
			{ start, end: start, text: before },
			{ start: end, end, text: after },
		]),
	];
	let rewritten = source;
	for (const edit of edits.sort((left, right) => right.start - left.start || right.end - left.end)) {
		rewritten = `${rewritten.slice(0, edit.start)}${edit.text}${rewritten.slice(edit.end)}`;
	}
	return rewritten;
}

/**
 * The wraps that route `analysis`'s computed `import()` calls (and, with `requires`, its computed `require()` calls)
 * and the keys of its computed reads on the global object, of graph module `importerPath`, through the load helpers
 * on `globalThis` ({@link dynamicImportSpecifier}, {@link computedRequireSpecifier}, {@link globalObjectKey}). A wrap
 * calls the helper by its bare name, which reaches it where a module binds `globalThis` itself, and puts the operand in
 * parentheses, so a comma expression (`globalThis[(a, b)]`, `self[a, b]`, `import((a, b))`) stays one argument.
 */
function computedCallWraps(analysis: ExtensionSourceAnalysis, importerPath: string, requires: boolean): SourceWrap[] {
	const wraps: SourceWrap[] = [];
	for (const { kind, start, end } of analysis.computedCalls) {
		if (kind === "require" && !requires) continue;
		const helper =
			kind === "import"
				? DYNAMIC_IMPORT_GLOBAL
				: kind === "require"
					? COMPUTED_REQUIRE_GLOBAL
					: GLOBAL_OBJECT_KEY_GLOBAL;
		wraps.push({ start, end, before: `${helper}((`, after: `), ${JSON.stringify(importerPath)})` });
	}
	return wraps;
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

/**
 * The host packages whose exports do I/O no tracked fs sees: `pi-natives` and `pi-utils`, by any of the scopes in
 * {@link PI_SCOPE_ALIASES}, and any subpath.
 */
const PI_HOST_IO_PACKAGE = new RegExp(`^@(?:${PI_SCOPE_ALTERNATION})/(pi-natives|pi-utils)(?:/(.+))?$`);

/**
 * The exports of the root of `pi-utils` a module may import while its load stays reusable: ones that read no file, no
 * process, no network and no environment. Every other export is I/O: each function and object export of its modules
 * `dirs`, `env` (with `test-runtime` and `worker-host`), `executable`, `file-lock`, `peek-file`, `pid`,
 * `process-name`, `runtime-install`, `stderr-guard`, `temp`, `tls-fetch` and `which`, but for their constants,
 * `MAIN_CONFIG_FILENAMES` and `WhichCachePolicy`; the `logger` namespace, whose functions read the environment
 * (`PI_TIMING`, `OMP_LOG_LEVEL`, `PI_DEBUG_STARTUP`) and the working directory as they run; the `postmortem`,
 * `procmgr` and `ptree` namespaces, and `ptree`'s `AbortError`, `ChildProcess`, `Exception` and `NonZeroExitError`;
 * `sqlite` but for `annotateSqliteError`, `isSqliteBusyError` and `isSqliteCorruptionError`; `isProbablyBinary`,
 * `isProbablyBinarySync`, `fetchWithRetry`, `readImageMetadata`, `readImageMetadataSync`, `expandTilde` and
 * `getEditorConfigFormatting`; and any export a later `pi-utils` adds until it is listed here.
 */
const PI_UTILS_IO_FREE_EXPORTS: ReadonlySet<string> = new Set([
	"adjustHsv",
	"annotateSqliteError",
	"APP_NAME",
	"APP_URL",
	"asRecord",
	"asStrictBytes",
	"AsyncDrain",
	"base64ImageDataFailureReason",
	"BINARY_SNIFF_BYTES",
	"buildPathTree",
	"classifyJsonPrefix",
	"cloneJsonTree",
	"colorLuma",
	"compareVersions",
	"ConcatSink",
	"CONFIG_DIR_NAME",
	"ContainerPairPath",
	"ContainerPath",
	"countNewlines",
	"currentLoopPhase",
	"decodeBase64ImageData",
	"DEEP_JSON_LEVELS",
	"DEFAULT_TAB_WIDTH",
	"escapeXmlAttribute",
	"escapeXmlText",
	"EVENT_LOOP_SLICE_MS",
	"extractHttpStatusFromError",
	"extractMermaidBlocks",
	"extractRetryHint",
	"formatAge",
	"formatBytes",
	"formatCount",
	"formatDuration",
	"formatGroupedPaths",
	"formatNumber",
	"formatPercent",
	"FrontmatterError",
	"hasFsCode",
	"hexToHsv",
	"hexToOklch",
	"hexToRgb",
	"hslToHex",
	"hsvToHex",
	"hsvToRgb",
	"hueDistance",
	"IMAGE_METADATA_HEADER_BYTES",
	"IncomingArray",
	"IncomingDoc",
	"IncomingFeed",
	"IncomingJson",
	"IncomingJsonError",
	"IncomingObject",
	"IncomingString",
	"INDENTED_JSON_LEVELS",
	"isEacces",
	"isEexist",
	"isEisdir",
	"isEnoent",
	"isEnotdir",
	"isEnotempty",
	"isFsError",
	"isFullyQualifiedPath",
	"isJsonRecord",
	"isNonNullObject",
	"isProbablyBinaryHeader",
	"isRecord",
	"isRetryableError",
	"isRetryableStatus",
	"isSqliteBusyError",
	"isSqliteCorruptionError",
	"isStackOverflow",
	"isStringList",
	"isUnexpectedSocketCloseMessage",
	"isUrlLikePath",
	"jsonContainerEnd",
	"jsonDeepEquals",
	"MAIN_CONFIG_FILENAMES",
	"mapInSlices",
	"materializeString",
	"mathBlockAt",
	"mathBlockCloserIndex",
	"mathBlockInContext",
	"mathBlockMayCloseAt",
	"mathBlockOpenerAt",
	"MathBlockScan",
	"mathOpenerAt",
	"mathSpanAt",
	"mathSpanInContext",
	"MathSpans",
	"mathStartIndex",
	"MAX_TAB_WIDTH",
	"MAX_TIMER_DELAY_MS",
	"MIN_BUN_VERSION",
	"MIN_TAB_WIDTH",
	"nestsDeeperThan",
	"nextSlice",
	"normalizeFrontmatterKeys",
	"normalizePremiumRequests",
	"oklabDistance",
	"oklchCusp",
	"oklchToHex",
	"once",
	"paletteToRgb",
	"parseFrontmatter",
	"parseHeifImageMimeType",
	"parseImageMetadata",
	"parseJsonBytesInSlices",
	"parseJsonlLenient",
	"parseJsonWithRepair",
	"parseStreamingJson",
	"parseStreamingJsonThrottled",
	"pluralize",
	"popLoopPhase",
	"prompt",
	"pushLoopPhase",
	"readJsonInSlices",
	"readJsonl",
	"readLines",
	"readSseEvents",
	"readSseJson",
	"readSseJsonOrText",
	"relativeLuminance",
	"renderMermaidAscii",
	"renderMermaidAsciiSafe",
	"repairJson",
	"rescannedMembers",
	"resetLoopPhaseWindow",
	"rgbToHex",
	"rgbToHsv",
	"runInSlices",
	"runNested",
	"runToCompletion",
	"sanitizeText",
	"sanitizeTextDeep",
	"Serial",
	"shiftHue",
	"sleepLong",
	"sleepUntil",
	"sliceExpired",
	"slugify",
	"Snowflake",
	"stableStringifyJson",
	"STREAMING_JSON_PARSE_MIN_GROWTH",
	"stringifyDeepJson",
	"stringifyJson",
	"stringifyJsonIteratively",
	"stringifyYamlConfig",
	"stringProperty",
	"stripWindowsExtendedLengthPathPrefix",
	"structuredCloneDeep",
	"structuredCloneJSON",
	"SUPPORTED_IMAGE_MIME_TYPES",
	"takeLoopPhaseAttribution",
	"toError",
	"truncate",
	"tryParseJson",
	"untilAborted",
	"USER_AGENT",
	"VERSION",
	"visitJsonlValueRanges",
	"walkPathTree",
	"WhichCachePolicy",
	"windowsPathToWslMount",
	"withLoopPhase",
	"withTimeout",
	"WORKER_HOST_SELECTOR_PREFIX",
]);

/**
 * The modules of `pi-utils` a module may import by subpath (`@oh-my-pi/pi-utils/format`) while its load stays
 * reusable: ones none of whose exports does I/O. Any other subpath (`dirs`, `env`, `sqlite`, `ar`, a later one) is I/O.
 */
const PI_UTILS_IO_FREE_MODULES: ReadonlySet<string> = new Set([
	"abortable",
	"async",
	"bytes",
	"color",
	"dates",
	"dom",
	"entry-patches",
	"event-loop-slice",
	"format",
	"frontmatter",
	"fs-error",
	"headers",
	"incoming-json",
	"json",
	"json-clone",
	"json-lexer",
	"json-parse",
	"loop-phase",
	"lru",
	"marked",
	"marked-list",
	"materialize-string",
	"math-delimiters",
	"mermaid-ascii",
	"nested-walk",
	"path-tree",
	"prompt",
	"readability",
	"ring",
	"sanitize-text",
	"slugify",
	"snowflake",
	"stream",
	"template",
	"timing-buffer",
	"turndown",
	"type-guards",
	"version",
	"vterm",
	"weak-value-map",
	"xml",
	"yaml-config",
]);

/**
 * The host package I/O an import, export or `require()` of `specifier` takes, named, or `null`: `names` are the
 * exports it takes, `null` for all of them. Any import of `pi-natives` (native file, process, terminal and clipboard
 * access); a `pi-utils` subpath whose module is not in {@link PI_UTILS_IO_FREE_MODULES}; and an import of the root of
 * `pi-utils` that takes all of it or an export not in {@link PI_UTILS_IO_FREE_EXPORTS}. A host package's code is
 * the host's, the same across reloads; what its I/O reads is not, and no tracked fs sees it.
 */
function unseenIoHostImport(specifier: string, names: readonly string[] | null): string | null {
	const match = PI_HOST_IO_PACKAGE.exec(specifier);
	if (!match) return null;
	const [, packageName, subpath] = match;
	if (packageName === "pi-natives") return `the host package ${specifier}`;
	if (subpath !== undefined) {
		return PI_UTILS_IO_FREE_MODULES.has(subpath.replace(/\.(?:js|ts)$/, "")) ? null : `the host module ${specifier}`;
	}
	if (names === null) return `all of the host package ${specifier}`;
	const name = names.find(exported => !PI_UTILS_IO_FREE_EXPORTS.has(exported));
	return name === undefined ? null : `${name} from ${specifier}`;
}

/** Test seam: the exports and subpath modules of `pi-utils` whose import leaves a load reusable. */
export function __piUtilsIoFreeListsForTests(): {
	readonly exports: ReadonlySet<string>;
	readonly modules: ReadonlySet<string>;
} {
	return { exports: PI_UTILS_IO_FREE_EXPORTS, modules: PI_UTILS_IO_FREE_MODULES };
}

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

/**
 * Rewrite the extension-owned specifiers OMP must host-resolve — legacy
 * `@(scope)/pi-*`, bare TypeBox packages, package `imports` aliases like
 * `#src/*`, and extension-local bare dependencies — to absolute `file://` URLs
 * or compiled-mode virtual specifiers. Relative siblings and built-in modules
 * are left untouched so Bun resolves them from the extension's real on-disk
 * location.
 *
 * When `mtimeTag` is provided, extension-owned relative graph specifiers
 * (`./`/`../`) and, by default, resolved package `#alias/*` and extension-local
 * bare deps also carry a `?mtime=<tag>` cache-bust so Bun rekeys them on
 * same-process reloads. `resolvedImportMtimeTag` can disable the tag for
 * resolved package and bare ESM imports inside third-party dependencies, whose
 * transitive ESM imports retain a query-free importer path for Bun's runtime
 * `node_modules` resolution. An alias or bare import of a data file (JSON
 * settings, a text asset), which imports nothing, always carries `mtimeTag`, as
 * a relative one does, so a reload reads its current bytes. Host package
 * rewrites (legacy `@(scope)/pi-*`, TypeBox shim) always emit `file://` URLs
 * because they resolve to in-process host code that never changes between
 * reloads.
 */
async function rewriteLegacyExtensionSource(
	source: string,
	importerPath: string,
	mtimeTag: string | null = null,
	resolvedImportMtimeTag: string | null = mtimeTag,
): Promise<string> {
	// Compiled mode completes the override map from the build-supplied module
	// keys on first use; every rewrite path must see the full map.
	await ensureLegacyPiOverridesReady();
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const references = analysis.references;
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	const importTag = (target: string): string | null =>
		isReloadableDataFile(target) ? mtimeTag : resolvedImportMtimeTag;
	for (const reference of references) {
		if (reference.kind !== "import") continue;

		const specifier = reference.specifier;
		let replacement: string | null = trackedFsSpecifier(specifier, importerPath);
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
			const resolved =
				packageImportPath(specifier, await resolvePackageImportSpecifier(specifier, importerPath)) ??
				(await resolvePackageImportDataFile(specifier, importerPath));
			if (resolved) replacement = toGraphImportSpecifier(resolved, importTag(resolved));
		}
		if (!replacement && isBareExtensionDependencySpecifier(specifier)) {
			const resolved = await resolveExtensionBareDependency(specifier, importerPath);
			if (resolved) replacement = toGraphImportSpecifier(resolved, importTag(resolved));
		}
		if (!replacement && /^\.\.?\//.test(specifier) && !specifier.includes("?")) {
			replacement = relativeImportReplacement(specifier, importerPath, mtimeTag);
		}
		if (replacement && replacement !== specifier) {
			replacements.push({ ...reference, replacement });
		}
	}
	// Resolve `require()` targets against the original source rather than the
	// import-rewritten text: the rewrite embeds a per-load `?mtime=` tag, which
	// would give every load a fresh parse-cache key and force a Babel reparse.
	// Import and require references never overlap, so one pass applies both.
	replacements.push(...(await collectExtensionSpecifierReplacements(source, importerPath)));
	return applySpecifierReplacements(source, replacements, computedCallWraps(analysis, importerPath, true));
}

/** Test seam for compiled-binary legacy extension source rewriting. */
export async function __rewriteLegacyExtensionSourceForTests(
	source: string,
	importerPath: string,
	mtimeTag: string | null = null,
	resolvedImportMtimeTag: string | null = mtimeTag,
): Promise<string> {
	return rewriteLegacyExtensionSource(source, importerPath, mtimeTag, resolvedImportMtimeTag);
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
	return `${stripWindowsExtendedLengthPathPrefix(resolvedPath)}?mtime=${mtimeTag}`;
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

/** A file an import reads as data: no source module, and no native addon, which a process loads once. */
function isReloadableDataFile(p: string): boolean {
	return !hasSourceModuleExtension(p) && path.extname(p).toLowerCase() !== ".node";
}

/**
 * The data file a package `imports` alias (`#…`) selects for an `import`, as Bun resolves it from `importerPath`
 * (with the `import` condition), as it is now ({@link currentTarget}); null when the alias selects a module, a native
 * addon or nothing. The extension's own alias resolution keeps source modules only.
 */
async function resolvePackageImportDataFile(specifier: string, importerPath: string): Promise<string | null> {
	let resolved: string;
	try {
		resolved = Bun.resolveSync(specifier, path.dirname(importerPath));
	} catch {
		return null;
	}
	if (!path.isAbsolute(resolved)) return null;
	const current = currentTarget(await packageImportCandidates(specifier, importerPath), resolved);
	return isReloadableDataFile(current) ? current : null;
}

/** The extensions Bun tries after a path that names no file. */
const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".json", ".node"] as const;

/**
 * The files path `base` may name when Bun resolves it to `resolved`: `base` itself, `base` with an extension
 * (`resolved`'s first), `base` with its own extension swapped for `resolved`'s (a `.js` import of a `.ts` file), and
 * `resolved`'s name in directory `base` (an index file).
 */
function resolutionCandidates(base: string, resolved: string): string[] {
	const extension = path.extname(resolved);
	const candidates = [base, `${base}${extension}`, ...RESOLVE_EXTENSIONS.map(other => `${base}${other}`)];
	const ownExtension = path.extname(base);
	if (ownExtension) candidates.push(`${base.slice(0, -ownExtension.length)}${extension}`);
	candidates.push(path.join(base, path.basename(resolved)));
	return [...new Set(candidates)];
}

/**
 * The file one of `candidates` names now, where Bun resolves that candidate to `resolved`: the candidate's real
 * path. Bun keeps the target of each symbolic link it followed for the life of the process, so after a link on a
 * path moves, Bun still resolves the path to the old target; the real path reads the link as it is now. `resolved`
 * itself when no candidate is a file Bun resolves to it.
 */
function currentTarget(candidates: readonly string[], resolved: string): string {
	for (const candidate of candidates) {
		try {
			if (!fs.statSync(candidate).isFile()) continue;
			if (Bun.resolveSync(candidate, path.dirname(candidate)) !== resolved) continue;
			return fs.realpathSync(candidate);
		} catch {
			// A candidate that is missing, or that Bun cannot resolve, is not the file.
		}
	}
	return resolved;
}

/** The file relative or absolute specifier `specifier` of `importerPath` names now, where Bun resolves it to `resolved`. */
function currentRelativeTarget(specifier: string, importerPath: string, resolved: string): string {
	if (!path.isAbsolute(resolved) || specifier.includes("?")) return resolved;
	return currentTarget(resolutionCandidates(path.resolve(path.dirname(importerPath), specifier), resolved), resolved);
}

/**
 * The file the package `imports` alias `specifier` of `importerPath` selects with `conditions`, read from the
 * package manifest as it is now: the one candidate {@link currentTarget} needs. Empty when the manifest selects none.
 */
async function packageImportCandidates(
	specifier: string,
	importerPath: string,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): Promise<string[]> {
	const packageRoot = await findPackageRoot(importerPath);
	const imports = packageRoot ? await readPackageImports(packageRoot) : null;
	if (!packageRoot || !imports) return [];
	const match = Object.hasOwn(imports, specifier)
		? { target: imports[specifier], wildcard: null }
		: matchPackagePattern(specifier, imports);
	if (!match) return [];
	const target = selectPackageImportTarget(match.target, conditions);
	if (typeof target !== "string" || !target.startsWith("./")) return [];
	return [path.resolve(packageRoot, match.wildcard === null ? target : target.replaceAll("*", match.wildcard))];
}

/**
 * What relative import `specifier` of `importerPath` becomes in a load tagged `mtimeTag`: the file it names now, by
 * its real path, where Bun would resolve it to another file (a symbolic link on its path moved since Bun followed
 * it: {@link currentTarget}); otherwise the specifier, tagged. `null` to leave it as it is.
 */
function relativeImportReplacement(specifier: string, importerPath: string, mtimeTag: string | null): string | null {
	const tagged = mtimeTag ? `${specifier}?mtime=${mtimeTag}` : null;
	let resolved: string;
	try {
		resolved = Bun.resolveSync(specifier, path.dirname(importerPath));
	} catch {
		return tagged;
	}
	const current = currentRelativeTarget(specifier, importerPath, resolved);
	return current === resolved ? tagged : toGraphImportSpecifier(current, mtimeTag);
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

async function resolvePackageImportSpecifier(
	specifier: string,
	importerPath: string,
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
		const target = selectPackageImportTarget(imports[specifier]);
		return typeof target === "string" ? resolvePackageTarget(packageRoot, target, null) : target;
	}

	const match = matchPackagePattern(specifier, imports);
	if (!match) return null;
	const target = selectPackageImportTarget(match.target);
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

	/**
	 * Read `modulePath`'s bytes once. Its source for this walk is their decoding, which equals what {@link read} would
	 * return; a failed read fails both.
	 */
	readBytes(modulePath: string): Promise<Uint8Array> {
		const bytes = Bun.file(modulePath).bytes();
		this.#sources.set(
			modulePath,
			bytes.then(value => new TextDecoder().decode(value)),
		);
		return bytes;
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
	if (modulePath === entryRealPath) return isCommonJsEntry(sources, entryRealPath);
	return isCommonJsModulePath(sources, modulePath, sourceType, inheritedKind);
}

/**
 * Whether extension entry `entryRealPath` runs as CommonJS. A `.cjs` or `.cts` entry does. A `.js` or `.jsx` entry
 * does only when its own source is unambiguously CommonJS, as Bun runs such a file: a script (no `import` or `export`)
 * that uses `require`, `exports` or `module.exports`, in a package not declared `"type": "module"`. Any other entry,
 * one in a package declared `"type": "commonjs"` included, runs as an ES module: no importer gives an entry its kind.
 */
async function isCommonJsEntry(sources: ExtensionGraphSources, entryRealPath: string): Promise<boolean> {
	const extension = path.extname(entryRealPath).toLowerCase();
	if (extension === ".cjs" || extension === ".cts") return true;
	if (extension !== ".js" && extension !== ".jsx") return false;
	if (!(await sources.analyze(entryRealPath)).hasCommonJsSyntax) return false;
	const packageRoot = await findPackageRoot(entryRealPath);
	return (packageRoot ? await readPackageManifest(packageRoot) : null)?.type !== "module";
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
	const trackedFs = trackedFsSpecifier(specifier, importerPath);
	if (trackedFs) return trackedFs;
	if (specifier.startsWith(".")) {
		return sources
			? sources.resolveRelativeRequire(specifier, importerPath)
			: resolveRelativeCommonJsRequire(specifier, importerPath);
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
 * Resolve the CommonJS graph specifiers that cannot resolve from the bridge's
 * generated function: bare `require()` calls and, for graph-owned CommonJS
 * sources, import specifiers. Resolved targets are retained for synchronous
 * lazy hydration after load-time source caches clear.
 */
async function collectExtensionSpecifierReplacements(
	source: string,
	importerPath: string,
	rewriteImports = false,
	/** The walk that read `source` for `importerPath`; its analysis memo is keyed by path. */
	sources?: ExtensionGraphSources,
): Promise<Array<ExtensionSpecifierReference & { replacement: string }>> {
	const { references } = sources
		? await sources.analyze(importerPath)
		: getExtensionSourceAnalysis(source, importerPath);
	const resolvedSpecifierTargets = new Map<string, string>();
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	for (const reference of references) {
		let resolved: string | null = null;
		if (reference.kind === "require") {
			resolved = await resolveExtensionCommonJsRequire(reference.specifier, importerPath, sources);
		} else if (rewriteImports) {
			if (builtinFsFlavor(reference.specifier)) {
				resolved = trackedFsSpecifier(reference.specifier, importerPath);
			} else if (reference.specifier.startsWith(".")) {
				const candidate = currentRelativeTarget(
					reference.specifier,
					importerPath,
					Bun.resolveSync(reference.specifier, path.dirname(importerPath)),
				);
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
		const replacement = stripWindowsExtendedLengthPathPrefix(resolved).replaceAll("\\", "/");
		resolvedSpecifierTargets.set(`${reference.kind}\0${reference.specifier}`, replacement);
		replacements.push({ ...reference, replacement });
	}
	extensionSynchronousSpecifierTargets.set(importerPath, resolvedSpecifierTargets);
	return replacements;
}

function rewriteExtensionSpecifiersFromCache(source: string, importerPath: string): string {
	const resolvedSpecifierTargets = extensionSynchronousSpecifierTargets.get(importerPath);
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	for (const reference of analysis.references) {
		const replacement = resolvedSpecifierTargets?.get(`${reference.kind}\0${reference.specifier}`);
		if (replacement) {
			replacements.push({ ...reference, replacement });
		}
	}
	return applySpecifierReplacements(source, replacements, computedCallWraps(analysis, importerPath, false));
}

/**
 * Whether a module's source contains a bare require that resolves to a native
 * `.node` addon — i.e. a napi-rs style loader that must be hooked into the
 * extension graph so {@link collectExtensionSpecifierReplacements} can pin its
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
// the previous load.
const extensionGraphHookModules = new Map<string, Set<string>>();
const extensionGraphCacheBustResolvedImportModules = new Map<string, Set<string>>();
const commonJsFallbackModulePaths = new Map<string, string>();
const extensionSynchronousSpecifierTargets = new Map<string, Map<string, string>>();
const synchronousModuleSources = new Map<string, string>();
// The ESM/TS dependency sources each reloading load's graph walk read, by the
// load's `?mtime=` tag and module path. Every async hook serves a tagged import
// from here, whichever load installed it, so a module that an earlier load or
// another extension's graph already hooked is still read from disk once per
// load. A load drops its tag once its import settles.
const taggedLoadSources = new Map<string, Map<string, string>>();
// The entry each reloading load imports, by the load's `?mtime=` tag: see
// {@link TaggedEntry}.
const taggedEntries = new Map<string, TaggedEntry>();
const commonJsGraphModulePaths = new Set<string>();
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
/** The `globalThis` key of {@link dynamicImportSpecifier}, which a graph module's computed `import()` calls. */
const DYNAMIC_IMPORT_GLOBAL = "__ompLegacyPiDynamicImport";
/** The `globalThis` key of {@link computedRequireSpecifier}, which an ES graph module's computed `require()` calls. */
const COMPUTED_REQUIRE_GLOBAL = "__ompLegacyPiComputedRequire";
/** The `globalThis` key of {@link globalObjectKey}, which a graph module's computed read on the global object calls. */
const GLOBAL_OBJECT_KEY_GLOBAL = "__ompLegacyPiGlobalObjectKey";

/** A graph-owned CommonJS module's executable source, run as if it were file `filename`. */
interface GraphCommonJsDefinition {
	readonly source: string;
	readonly filename: string;
	readonly dirname: string;
}

const commonJsModuleDefinitions = new Map<string, GraphCommonJsDefinition>();
const commonJsModuleCache = new Map<
	string,
	{
		exports: unknown;
		filename: string;
		id: string;
		path: string;
		require: NodeJS.Require;
		loaded: boolean;
	}
>();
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

function evaluateGraphCommonJs(modulePath: string): unknown {
	const cached = commonJsModuleCache.get(modulePath);
	if (cached) {
		return cached.exports;
	}
	let definition = commonJsModuleDefinitions.get(modulePath);
	if (!definition && commonJsGraphModulePaths.has(modulePath)) {
		const targetPath = commonJsFallbackModulePaths.get(modulePath) ?? modulePath;
		const source = rewriteExtensionSpecifiersFromCache(fs.readFileSync(targetPath, "utf8"), modulePath);
		prepareGraphCommonJsDefinition(modulePath, source, targetPath);
		definition = commonJsModuleDefinitions.get(modulePath);
	}
	if (!definition) {
		throw new Error(`Missing graph-owned CommonJS definition: ${modulePath}`);
	}
	return executeGraphCommonJs(modulePath, definition);
}

/**
 * Run `definition` as a new module for `modulePath`, cached under that path so cycles and later `require()` calls
 * reach the same `module.exports`.
 */
function executeGraphCommonJs(modulePath: string, definition: GraphCommonJsDefinition): unknown {
	const nativeRequire = createRequire(definition.filename);
	const module = {
		exports: {},
		filename: definition.filename,
		id: definition.filename,
		path: definition.dirname,
		require: nativeRequire,
		loaded: false,
	};
	commonJsModuleCache.set(modulePath, module);
	const graphRequire: NodeJS.Require = Object.assign(
		(specifier: string) => {
			const trackedFs = trackedFsRequire(specifier, modulePath);
			if (trackedFs) return trackedFs;
			if (isBundledVirtualSpecifier(specifier)) {
				const moduleKey = specifier.slice(BUNDLED_VIRTUAL_SCHEME.length);
				const bundledModule = loadedBundledModules[moduleKey];
				if (!bundledModule) {
					throw new Error(`Missing bundled CommonJS host module: ${moduleKey}`);
				}
				return bundledModule;
			}
			const bunResolved = nativeRequire.resolve(specifier);
			// Bun resolves a path through a symbolic link that moved to the link's old target: the file the
			// specifier names now is required by its real path instead.
			const resolved = specifier.startsWith(".")
				? currentRelativeTarget(specifier, definition.filename, bunResolved)
				: bunResolved;
			let graphPath = resolved;
			try {
				graphPath = fs.realpathSync(resolved);
			} catch {
				// Builtins and virtual modules have no filesystem realpath.
			}
			if (commonJsGraphModulePaths.has(graphPath)) return evaluateGraphCommonJs(graphPath);
			if (path.isAbsolute(resolved)) {
				seeGraphRequire(modulePath, specifier, [resolved, graphPath], nativeRequire.cache);
			} else if (unseenIoBuiltin(specifier) !== null) {
				// A built-in a computed path names, which the walk did not see.
				for (const reads of graphReadsByModule.get(modulePath) ?? []) reads.untrack();
			}
			return nativeRequire(resolved === bunResolved ? specifier : resolved);
		},
		{
			resolve: nativeRequire.resolve,
			cache: getCommonJsRequireCache(nativeRequire.cache),
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		},
	);
	module.require = graphRequire;
	const execute = new Function("exports", "require", "module", "__filename", "__dirname", definition.source);
	try {
		execute.call(module.exports, module.exports, graphRequire, module, definition.filename, definition.dirname);
		module.loaded = true;
		return module.exports;
	} catch (error) {
		commonJsModuleCache.delete(modulePath);
		throw error;
	}
}

/** The namespace Bun's object loader exposes for a CommonJS `module.exports`: `default` plus its own string keys. */
function graphCommonJsNamespace(moduleExports: unknown): Record<string, unknown> {
	const moduleNamespace: Record<string, unknown> = Object.create(null);
	moduleNamespace.default = moduleExports;
	if ((typeof moduleExports === "object" && moduleExports !== null) || typeof moduleExports === "function") {
		for (const key of Object.getOwnPropertyNames(moduleExports)) {
			if (key !== "default") {
				moduleNamespace[key] = Reflect.get(moduleExports, key);
			}
		}
	}
	return moduleNamespace;
}

/** How a load's walk prepared its entry: source to rewrite, source already rewritten, or a CommonJS definition. */
type TaggedEntryForm =
	| { readonly kind: "esm"; readonly source: string }
	| { readonly kind: "synchronous"; readonly source: string }
	| { readonly kind: "commonjs"; readonly definition: GraphCommonJsDefinition };

/**
 * The entry module one reloading load imports, as that load's own walk read and prepared it, under the load's
 * `?mtime=` tag. Every graph hook serves that tagged path from here before it consults path-wide state or the disk,
 * whichever load installed the hook and whatever kind of module the hook was installed for. Overlapping loads of one
 * entry, and a hook an older graph left on the path, therefore cannot run other bytes than its `bytes`: the module
 * hash names exactly the entry code that ran.
 */
class TaggedEntry {
	readonly path: string;
	/** The entry's bytes as the walk read them, once; the form below is derived from them. */
	readonly bytes: Uint8Array;
	readonly #form: TaggedEntryForm;
	#served = false;

	constructor(entryPath: string, bytes: Uint8Array, form: TaggedEntryForm) {
		this.path = entryPath;
		this.bytes = bytes;
		this.#form = form;
	}

	/** Whether a hook loaded the entry from this record. */
	get served(): boolean {
		return this.#served;
	}

	serve(tag: string): Bun.OnLoadResult | Promise<Bun.OnLoadResult> {
		this.#served = true;
		const form = this.#form;
		switch (form.kind) {
			case "commonjs":
				return {
					exports: graphCommonJsNamespace(executeGraphCommonJs(this.path, form.definition)),
					loader: "object",
				};
			case "synchronous":
				return { contents: form.source, loader: getLoader(this.path) };
			case "esm":
				return rewriteLegacyExtensionSource(form.source, this.path, tag, tag).then(contents => ({
					contents,
					loader: getLoader(this.path),
				}));
		}
	}
}

/** The load result for hook request `requestPath` when it names a reloading load's entry; otherwise `undefined`. */
function serveTaggedEntry(requestPath: string): Bun.OnLoadResult | Promise<Bun.OnLoadResult> {
	const queryIndex = requestPath.indexOf("?mtime=");
	if (queryIndex < 0) return undefined;
	const tag = requestPath.slice(queryIndex + "?mtime=".length);
	const entry = taggedEntries.get(tag);
	return entry?.path === requestPath.slice(0, queryIndex) ? entry.serve(tag) : undefined;
}

/**
 * Register {@link evaluateGraphCommonJs} as the graph-owned CommonJS require
 * bridge on `globalThis`, first-wins.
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
	for (const [key, helper] of [
		[COMMONJS_REQUIRE_GLOBAL, evaluateGraphCommonJs],
		[DYNAMIC_IMPORT_GLOBAL, dynamicImportSpecifier],
		[COMPUTED_REQUIRE_GLOBAL, computedRequireSpecifier],
		[GLOBAL_OBJECT_KEY_GLOBAL, globalObjectKey],
	] as const) {
		if (!Reflect.get(globalThis, key)) Reflect.set(globalThis, key, helper);
	}
}

/** The file path a computed specifier names, when it is a path (relative, absolute, `file:`); otherwise `null`. */
function computedSpecifierPath(specifier: unknown, importerPath: string): string | null {
	const text = specifier instanceof URL ? specifier.href : typeof specifier === "string" ? specifier : null;
	if (text === null) return null;
	if (text.startsWith("file:")) {
		try {
			return url.fileURLToPath(text);
		} catch {
			return null;
		}
	}
	if (text.startsWith("./") || text.startsWith("../") || path.isAbsolute(text)) {
		return path.resolve(path.dirname(importerPath), text);
	}
	return null;
}

/**
 * The specifier a computed `import()` of graph module `importerPath` imports `specifier` by. Each reloading load whose
 * graph has the module is left unseen: the walk did not find what the import loads, so no later load can tell
 * whether it reads the same. A path (relative, absolute, `file:`) becomes the file it names now
 * ({@link currentTarget}), under the newest such load's reload tag, so each load imports that file afresh, as a static
 * import of a data file is; any other specifier is left to Bun. A module that file imports is Bun's cached one.
 */
function dynamicImportSpecifier(specifier: unknown, importerPath: string): unknown {
	let tag: string | null = null;
	for (const reads of graphReadsByModule.get(importerPath) ?? []) {
		reads.untrack();
		tag = reads.tag;
	}
	const file = computedSpecifierPath(specifier, importerPath);
	if (file === null) return specifier;
	let resolved: string;
	try {
		resolved = Bun.resolveSync(file, path.dirname(file));
	} catch {
		return specifier;
	}
	return toGraphImportSpecifier(currentTarget(resolutionCandidates(file, resolved), resolved), tag);
}

/**
 * The path a computed `require()` of ES graph module `importerPath` requires `specifier` by: the file it names now
 * ({@link currentTarget}). Each reloading load whose graph has the module is left unseen, and keeps the file to drop
 * from the require cache when the graph is evaluated again ({@link ExtensionGraphReads.requireOutside}). A specifier
 * that resolves to no file is left to Bun.
 */
function computedRequireSpecifier(specifier: unknown, importerPath: string): unknown {
	const readers = graphReadsByModule.get(importerPath) ?? [];
	for (const reads of readers) reads.untrack();
	if (typeof specifier !== "string") return specifier;
	let resolved: string;
	try {
		resolved = createRequire(importerPath).resolve(specifier);
	} catch {
		return specifier;
	}
	if (!path.isAbsolute(resolved)) return specifier;
	const file = computedSpecifierPath(specifier, importerPath);
	const current = file === null ? resolved : currentTarget(resolutionCandidates(file, resolved), resolved);
	for (const reads of readers) reads.requireOutside([resolved, current]);
	return current;
}

/**
 * The property key a computed read on the global object in graph module `importerPath` reads by `key`, converted once,
 * as the read itself converts it. A global the scan marks when a module names it ({@link UNSEEN_IO_GLOBAL_KEYS}) leaves
 * each reloading load whose graph has the module unseen, as a static reference does; a symbol or any other name reads
 * state kept there, which each such load still evaluating records, to see when it changes
 * ({@link ExtensionGraphReads.readGlobal}).
 */
function globalObjectKey(key: unknown, importerPath: string): PropertyKey {
	const [propertyKey] = Reflect.ownKeys({ [key as PropertyKey]: undefined });
	const unseen = typeof propertyKey === "string" && UNSEEN_IO_GLOBAL_KEYS.has(propertyKey);
	for (const reads of graphReadsByModule.get(importerPath) ?? []) {
		if (unseen) reads.untrack();
		else reads.readGlobal(propertyKey!);
	}
	return propertyKey!;
}

ensureGraphCommonJsRequireRegistered();

let legacyPiLoadTag = 0;

function nextLegacyPiLoadTag(): string {
	legacyPiLoadTag = Math.max(legacyPiLoadTag + 1, Date.now());
	return String(legacyPiLoadTag);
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

interface ExtensionModuleGraph {
	readonly modules: Map<string, string>;
	/**
	 * The source each CommonJS and synchronous module of `modules` was read with, before the walk rewrote it (spelling
	 * a `require()` it resolved as the path it resolves to): the specifiers as the module wrote them.
	 */
	readonly readSources: Map<string, string>;
	/** The entry's bytes, read once; `modules` holds its source from them. `undefined` when the walk could not read it. */
	readonly entryBytes: Uint8Array | undefined;
	readonly cacheBustResolvedImportModules: Set<string>;
	readonly commonJsPaths: Set<string>;
	readonly synchronousSourcePaths: Set<string>;
}

/**
 * Walk the extension's import graph starting at `entryRealPath`, returning the
 * realpath of every reachable source module OMP must rewrite at load time.
 * Relative imports, package `imports` aliases, and ESM bare dependencies are
 * graph-owned recursively because compiled Bun cannot resolve runtime
 * `node_modules` from those modules. Graph-owned CommonJS modules also own
 * their relative and bare CommonJS descendants, which are evaluated by the
 * synchronous bridge. Resolved ESM imports inside third-party dependencies
 * omit the reload tag so their importer paths stay query-free.
 */
async function collectExtensionModules(entryRealPath: string): Promise<ExtensionModuleGraph> {
	const modules = new Map<string, string>();
	const commonJsPaths = new Set<string>();
	const synchronousSourcePaths = new Set<string>();
	const queuedCacheBustResolvedImports = new Map<string, boolean>([[entryRealPath, true]]);
	const queuedModuleKinds = new Map<string, ExtensionModuleKind>([[entryRealPath, "esm"]]);
	const queuedEsmBranchPaths = new Set<string>();
	const sources = new ExtensionGraphSources();
	let entryBytes: Uint8Array | undefined;
	try {
		entryBytes = await sources.readBytes(entryRealPath);
	} catch {
		// The walk below skips an entry it cannot read, as it skips any module.
	}
	const queue: Array<{
		file: string;
		cacheBustResolvedImports: boolean;
		moduleKind?: ExtensionModuleKind;
		esmBranch?: boolean;
	}> = [{ file: entryRealPath, cacheBustResolvedImports: true, moduleKind: "esm" }];
	while (queue.length > 0) {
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
						: currentRelativeTarget(specifier, file, Bun.resolveSync(specifier, dir));
					if (candidate && hasSourceModuleExtension(candidate)) {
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
							resolved = await realpathOrSelf(candidate);
							resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
							resolvedEsmBranch = !targetIsCommonJs && esmBranch;
							requiresSynchronousSourceHook = isRequired && !targetIsCommonJs;
						}
					}
				} else if (specifier.startsWith("#")) {
					const candidate = packageImportPath(specifier, await resolvePackageImportSpecifier(specifier, file));
					if (candidate) {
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
							resolved = candidate;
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
					if (isHookableEntry && dependencyEntry && (!isRequired || (sourceIsCommonJs && isCommonJsEntry))) {
						resolved = await realpathOrSelf(dependencyEntry);
					} else if (isHookableEntry && dependencyEntry && isRequired && !isCommonJsEntry) {
						resolved = await realpathOrSelf(dependencyEntry);
						requiresSynchronousSourceHook = true;
					} else if (isHookableEntry && dependencyEntry && isRequired) {
						requiresNativeAddonRewrite = await moduleRequiresNativeAddon(dependencyEntry);
						if (requiresNativeAddonRewrite) {
							resolved = await realpathOrSelf(dependencyEntry);
						}
					}
					if (resolved) {
						resolvedModuleKind = isCommonJsEntry ? "commonjs" : "esm";
						resolvedEsmBranch = selectedEsmBranch && !isCommonJsEntry;
					}
					nextCacheBustResolvedImports = false;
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
	const readSources = new Map<string, string>();
	for (const [modulePath, source] of modules) {
		if (commonJsPaths.has(modulePath) || synchronousSourcePaths.has(modulePath)) readSources.set(modulePath, source);
		if (commonJsPaths.has(modulePath)) {
			// A CommonJS module's `require()` is the graph's own ({@link executeGraphCommonJs}); its computed
			// `import()` calls go through the load helper.
			modules.set(
				modulePath,
				applySpecifierReplacements(
					source,
					await collectExtensionSpecifierReplacements(source, modulePath, true, sources),
					computedCallWraps(await sources.analyze(modulePath), modulePath, false),
				),
			);
		} else if (synchronousSourcePaths.has(modulePath)) {
			modules.set(modulePath, await rewriteLegacyExtensionSource(source, modulePath));
		}
	}
	return {
		modules,
		readSources,
		entryBytes: modules.has(entryRealPath) ? entryBytes : undefined,
		commonJsPaths,
		synchronousSourcePaths,
		cacheBustResolvedImportModules: new Set(
			[...queuedCacheBustResolvedImports]
				.filter(([modulePath, enabled]) => enabled && modules.has(modulePath))
				.map(([modulePath]) => modulePath),
		),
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

/** The executable definition of CommonJS `source`, run as if it were file `targetPath`. */
function graphCommonJsDefinition(source: string, targetPath: string): GraphCommonJsDefinition {
	let commonJsSource = source;
	if (commonJsSource.startsWith("#!")) {
		const firstLineEnd = commonJsSource.indexOf("\n");
		commonJsSource = firstLineEnd === -1 ? "" : commonJsSource.slice(firstLineEnd + 1);
	}

	const executableSource = targetPath.endsWith(".cts")
		? commonJsTypeScriptTranspiler.transformSync(commonJsSource)
		: commonJsSource;
	return { source: executableSource, filename: targetPath, dirname: path.dirname(targetPath) };
}

/**
 * Register executable source with the shared CommonJS evaluator, which gives
 * ESM imports and sibling `require()` calls the same `module.exports` value and
 * cycle-aware cache.
 */
function prepareGraphCommonJsDefinition(modulePath: string, source: string, targetPath = modulePath): void {
	commonJsModuleDefinitions.set(modulePath, graphCommonJsDefinition(source, targetPath));
	commonJsModuleCache.delete(modulePath);
}

/**
 * Linkedom's canvas bridge uses its bundled fallback because OMP does not ship
 * native canvas.
 */
async function prepareGraphCommonJsModule(modulePath: string, source: string): Promise<void> {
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
	prepareGraphCommonJsDefinition(modulePath, executableSource, targetPath);
}

/**
 * Install exact-path load hooks for the current extension graph. ESM/TS source
 * retains the async rewrite path. Graph-owned CommonJS modules use Bun's
 * synchronous object loader backed by the shared evaluator; native-addon
 * loaders stay synchronous because Bun rejects `require()` targets backed by
 * async `onLoad` callbacks.
 */
async function installExtensionGraphHook(
	entryRealPath: string,
	modules: Map<string, string>,
	commonJsPaths: Set<string>,
	synchronousSourcePaths: ReadonlySet<string>,
	cacheBustResolvedImportModules: ReadonlySet<string>,
): Promise<{ asyncModules: Map<string, string> }> {
	const asyncModules = new Map<string, string>();
	for (const [modulePath, source] of modules) {
		if (commonJsPaths.has(modulePath) || synchronousSourcePaths.has(modulePath)) {
			continue;
		}
		asyncModules.set(modulePath, source);
	}

	if (asyncModules.size > 0) {
		const alternation = [...asyncModules.keys()].map(value => RegExp.escape(value)).join("|");
		const filter = new RegExp(`^(?:${alternation})(?:\\?mtime=\\d+)?$`);
		const hookId = Bun.hash(`${entryRealPath}\0async\0${[...asyncModules.keys()].join("\0")}`).toString(36);
		Bun.plugin({
			name: `omp:legacy-pi-ext:${hookId}`,
			setup(build) {
				build.onLoad({ filter, namespace: "file" }, args => {
					const entry = serveTaggedEntry(args.path);
					if (entry !== undefined) return entry;
					const queryIndex = args.path.indexOf("?mtime=");
					const sourcePath = queryIndex >= 0 ? args.path.slice(0, queryIndex) : args.path;
					const mtimeTag = queryIndex >= 0 ? args.path.slice(queryIndex + "?mtime=".length) : null;
					// A later reload can upgrade this module to synchronous loading (a
					// new `require()` edge reaches it) without re-registering hooks:
					// this filter keeps matching and `require()` rejects async onLoad
					// results, so serve the pre-rewritten synchronous source inline.
					// `ensureExtensionGraphHook` refreshes it on every (re)load.
					const synchronousSource = synchronousModuleSources.get(sourcePath);
					if (synchronousSource !== undefined) {
						return { contents: synchronousSource, loader: getLoader(sourcePath) };
					}
					const loadSources = mtimeTag === null ? undefined : taggedLoadSources.get(mtimeTag);
					const cached = loadSources?.get(sourcePath) ?? asyncModules.get(sourcePath);
					const resolvedImportMtimeTag = cacheBustResolvedImportModules.has(sourcePath) ? mtimeTag : null;
					return (async () => {
						let raw: string;
						if (cached !== undefined) {
							// consume-once: preserves ?mtime edit-pickup for re-imports
							loadSources?.delete(sourcePath);
							asyncModules.delete(sourcePath);
							raw = cached;
						} else {
							raw = await Bun.file(sourcePath).text();
						}
						return {
							contents: await rewriteLegacyExtensionSource(raw, sourcePath, mtimeTag, resolvedImportMtimeTag),
							loader: getLoader(sourcePath),
						};
					})();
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
					const entry = serveTaggedEntry(args.path);
					if (entry !== undefined) return entry;
					const queryIndex = args.path.indexOf("?mtime=");
					const sourcePath = queryIndex >= 0 ? args.path.slice(0, queryIndex) : args.path;
					return { exports: graphCommonJsNamespace(evaluateGraphCommonJs(sourcePath)), loader: "object" };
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
					const entry = serveTaggedEntry(args.path);
					if (entry !== undefined) return entry;
					const queryIndex = args.path.indexOf("?mtime=");
					const sourcePath = queryIndex >= 0 ? args.path.slice(0, queryIndex) : args.path;
					const source = synchronousModuleSources.get(sourcePath);
					if (source === undefined) {
						throw new Error(`Missing pre-rewritten synchronous extension source: ${sourcePath}`);
					}
					return { contents: source, loader: getLoader(sourcePath) };
				});
			},
		});
	}
	return { asyncModules };
}

/**
 * Ensure every module of `graph`, the extension's currently reachable source
 * graph, has a load-time rewrite hook. The entry graph can grow across reloads,
 * so each call registers hooks for paths not covered by earlier loads.
 *
 * When `loadTag` names a reloading load (its `?mtime=` tag), the walk's ESM/TS
 * dependency sources are kept under that tag for every async hook to serve,
 * including hooks earlier loads installed, and the entry is kept as a
 * {@link TaggedEntry} that every graph hook serves.
 *
 * Returns that entry (none without a tag, or when the walk could not read the
 * entry), and a `clear()` that drops cached sources the initial load did not
 * consume.
 */
async function ensureExtensionGraphHook(
	entryRealPath: string,
	graph: ExtensionModuleGraph,
	loadTag: string | null,
): Promise<{ entry: TaggedEntry | undefined; clear(): void }> {
	installTrackedFsPlugin();
	const {
		modules: currentModules,
		entryBytes,
		commonJsPaths,
		cacheBustResolvedImportModules: discoveredCacheBustModules,
		synchronousSourcePaths,
	} = graph;
	let cacheBustResolvedImportModules = extensionGraphCacheBustResolvedImportModules.get(entryRealPath);
	if (!cacheBustResolvedImportModules) {
		cacheBustResolvedImportModules = new Set<string>();
		extensionGraphCacheBustResolvedImportModules.set(entryRealPath, cacheBustResolvedImportModules);
	}
	for (const modulePath of discoveredCacheBustModules) {
		cacheBustResolvedImportModules.add(modulePath);
	}
	// The form this load serves its entry in, decided from this walk alone: a
	// path-wide map can hold another load's form by the time the import runs.
	let entrySynchronousSource: string | undefined;
	for (const [modulePath, source] of currentModules) {
		if (commonJsPaths.has(modulePath)) {
			await prepareGraphCommonJsModule(modulePath, source);
		}
		if (synchronousSourcePaths.has(modulePath)) {
			synchronousModuleSources.set(modulePath, source);
		} else if (synchronousModuleSources.has(modulePath)) {
			// The path lost its require() edges on this walk, but the permanent
			// hooks installed while it was synchronous still serve it from this
			// map — keep the pre-rewritten bytes fresh instead of serving the
			// stale snapshot from the walk that flagged it.
			const rewritten = await rewriteLegacyExtensionSource(source, modulePath);
			synchronousModuleSources.set(modulePath, rewritten);
			if (modulePath === entryRealPath) entrySynchronousSource = rewritten;
		}
	}
	const entrySource = currentModules.get(entryRealPath);
	let entry: TaggedEntry | undefined;
	if (loadTag !== null && entryBytes !== undefined && entrySource !== undefined) {
		// The entry runs its own bytes: no dependency substitution (such as
		// linkedom's canvas fallback) applies to it.
		const form: TaggedEntryForm = commonJsPaths.has(entryRealPath)
			? { kind: "commonjs", definition: graphCommonJsDefinition(entrySource, entryRealPath) }
			: synchronousSourcePaths.has(entryRealPath)
				? { kind: "synchronous", source: entrySource }
				: entrySynchronousSource !== undefined
					? { kind: "synchronous", source: entrySynchronousSource }
					: { kind: "esm", source: entrySource };
		entry = new TaggedEntry(entryRealPath, entryBytes, form);
	}
	let hookedModules = extensionGraphHookModules.get(entryRealPath);
	if (!hookedModules) {
		hookedModules = new Set<string>();
		extensionGraphHookModules.set(entryRealPath, hookedModules);
	}

	const pendingModules = new Map<string, string>();
	const pendingCommonJsPaths = new Set<string>();
	const pendingSynchronousSourcePaths = new Set<string>();
	for (const [modulePath, source] of currentModules) {
		if (!hookedModules.has(modulePath)) {
			pendingModules.set(modulePath, source);
			if (commonJsPaths.has(modulePath)) {
				pendingCommonJsPaths.add(modulePath);
			}
			if (synchronousSourcePaths.has(modulePath)) {
				pendingSynchronousSourcePaths.add(modulePath);
			}
		}
	}
	const loadSources = new Map<string, string>();
	for (const [modulePath, source] of currentModules) {
		if (modulePath !== entryRealPath && !commonJsPaths.has(modulePath) && !synchronousSourcePaths.has(modulePath)) {
			loadSources.set(modulePath, source);
		}
	}

	let asyncModules = new Map<string, string>();
	if (pendingModules.size > 0) {
		({ asyncModules } = await installExtensionGraphHook(
			entryRealPath,
			pendingModules,
			pendingCommonJsPaths,
			pendingSynchronousSourcePaths,
			cacheBustResolvedImportModules,
		));
		for (const modulePath of pendingModules.keys()) {
			hookedModules.add(modulePath);
		}
	}
	if (loadTag !== null) {
		taggedLoadSources.set(loadTag, loadSources);
		if (entry) taggedEntries.set(loadTag, entry);
	}
	return {
		entry,
		clear() {
			if (loadTag !== null) {
				taggedLoadSources.delete(loadTag);
				taggedEntries.delete(loadTag);
			}
			asyncModules.clear();
			for (const modulePath of commonJsPaths) {
				commonJsModuleDefinitions.delete(modulePath);
				commonJsModuleCache.delete(modulePath);
			}
		},
	};
}

/** The scheme of the fs module a graph module imports or requires for built-in fs: {@link trackedFsSpecifier}. */
const TRACKED_FS_SCHEME = "omp-legacy-pi-fs:";
const TRACKED_FS_NAMESPACE = "omp-legacy-pi-fs";

type TrackedFsFlavor = "fs" | "promises";

type FsFunction = (...args: unknown[]) => unknown;

/** The fs module built-in `specifier` names (`fs` or `fs/promises`, with or without `node:`); `null` for any other. */
function builtinFsFlavor(specifier: string): TrackedFsFlavor | null {
	const name = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
	return name === "fs" ? "fs" : name === "fs/promises" ? "promises" : null;
}

/**
 * What graph module `importerPath` imports or requires for built-in fs specifier `specifier`: its own fs module
 * ({@link trackedFsModules}), which {@link installTrackedFsPlugin} serves. `null` for any other specifier.
 */
function trackedFsSpecifier(specifier: string, importerPath: string): string | null {
	const flavor = builtinFsFlavor(specifier);
	return flavor && `${TRACKED_FS_SCHEME}${flavor}:${encodeURIComponent(importerPath)}`;
}

/** The fs module graph CommonJS module `modulePath` gets for `specifier`: a built-in fs name or its tracked one. */
function trackedFsRequire(specifier: string, modulePath: string): object | null {
	const flavor = specifier.startsWith(TRACKED_FS_SCHEME)
		? (specifier.slice(TRACKED_FS_SCHEME.length, specifier.indexOf(":", TRACKED_FS_SCHEME.length)) as TrackedFsFlavor)
		: builtinFsFlavor(specifier);
	return flavor && trackedFsModules(modulePath)[flavor];
}

/** The `node:fs` object `require("fs")` gives, mutable: a graph module's fs is this one, as without tracking. */
const nodeFs = createRequire(import.meta.url)("node:fs") as typeof fs;

/** `util.promisify`'s key for a function's own promise form, which `fs.exists` has. */
const PROMISIFY_CUSTOM = Symbol.for("nodejs.util.promisify.custom");

/**
 * The fs functions that read a file, a directory listing, a link or a file's status, each with the synchronous
 * function that reads the same again: {@link ExtensionGraphReads} sees a read through one as that call and the digest
 * of its result.
 */
const FS_READS: Readonly<Record<TrackedFsFlavor, Readonly<Record<string, string>>>> = {
	fs: {
		readFileSync: "readFileSync",
		readFile: "readFileSync",
		existsSync: "existsSync",
		exists: "existsSync",
		statSync: "statSync",
		stat: "statSync",
		lstatSync: "lstatSync",
		lstat: "lstatSync",
		readdirSync: "readdirSync",
		readdir: "readdirSync",
		accessSync: "accessSync",
		access: "accessSync",
		realpathSync: "realpathSync",
		realpath: "realpathSync",
		readlinkSync: "readlinkSync",
		readlink: "readlinkSync",
	},
	promises: {
		readFile: "readFileSync",
		exists: "existsSync",
		stat: "statSync",
		lstat: "lstatSync",
		readdir: "readdirSync",
		access: "accessSync",
		realpath: "realpathSync",
		readlink: "readlinkSync",
	},
};

/**
 * The fs functions that read nothing a module gets back: they write, create, remove, close or watch. A call of one
 * leaves the load's record as it is. A call of any other fs function makes the record unseen ({@link fsCallKind}):
 * one that reads through a descriptor, a stream or a directory handle, `glob`, `statfs`, `copyFile`, `cp`, and a
 * function a later Bun adds or code sets on the fs.
 */
const FS_NON_READS: Readonly<Record<TrackedFsFlavor, ReadonlySet<string>>> = {
	fs: new Set([
		"Dirent",
		"Stats",
		"WriteStream",
		"appendFile",
		"appendFileSync",
		"chmod",
		"chmodSync",
		"chown",
		"chownSync",
		"close",
		"closeSync",
		"createWriteStream",
		"fchmod",
		"fchmodSync",
		"fchown",
		"fchownSync",
		"fdatasync",
		"fdatasyncSync",
		"fsync",
		"fsyncSync",
		"ftruncate",
		"ftruncateSync",
		"futimes",
		"futimesSync",
		"lchmod",
		"lchmodSync",
		"lchown",
		"lchownSync",
		"link",
		"linkSync",
		"lutimes",
		"lutimesSync",
		"mkdir",
		"mkdirSync",
		"mkdtemp",
		"mkdtempDisposableSync",
		"mkdtempSync",
		"rename",
		"renameSync",
		"rm",
		"rmSync",
		"rmdir",
		"rmdirSync",
		"symlink",
		"symlinkSync",
		"truncate",
		"truncateSync",
		"unlink",
		"unlinkSync",
		"unwatchFile",
		"utimes",
		"utimesSync",
		"watch",
		"watchFile",
		"write",
		"writeFile",
		"writeFileSync",
		"writeSync",
		"writev",
		"writevSync",
	]),
	promises: new Set([
		"appendFile",
		"chmod",
		"chown",
		"close",
		"fchmod",
		"fchown",
		"fdatasync",
		"fsync",
		"ftruncate",
		"futimes",
		"lchmod",
		"lchown",
		"link",
		"lutimes",
		"mkdir",
		"mkdtemp",
		"mkdtempDisposable",
		"rename",
		"rm",
		"rmdir",
		"symlink",
		"truncate",
		"unlink",
		"utimes",
		"watch",
		"write",
		"writeFile",
		"writev",
	]),
};

/** How a read function returns what it read: as its result, to a callback, or through a promise. */
type FsCallForm = "sync" | "callback" | "promise";

/** What one call of a tracked fs function is to a load's record: see {@link fsCallKind}. */
type FsCallKind =
	| { readonly kind: "read"; readonly again: string; readonly form: FsCallForm }
	| { readonly kind: "non-read" }
	| { readonly kind: "unseen" };

/**
 * What a call of fs function `name` of `flavor`, or of the function at `members` on it (`realpathSync.native`,
 * `exists[util.promisify.custom]`), is to a load's record: a read the record digests ({@link FS_READS}, both forms of
 * `realpath.native`, the promise form of `exists`), a non-read ({@link FS_NON_READS}), or a call no later call
 * repeats, which leaves the record unseen. Any function in neither list is the last kind.
 */
function fsCallKind(flavor: TrackedFsFlavor, name: PropertyKey, members: readonly PropertyKey[]): FsCallKind {
	if (typeof name !== "string" || members.length > 1) return { kind: "unseen" };
	if (members.length === 1) {
		const [member] = members;
		if (flavor === "fs" && member === "native" && (name === "realpathSync" || name === "realpath")) {
			return { kind: "read", again: "realpathSync.native", form: name === "realpathSync" ? "sync" : "callback" };
		}
		if (flavor === "fs" && name === "exists" && member === PROMISIFY_CUSTOM) {
			return { kind: "read", again: "existsSync", form: "promise" };
		}
		return { kind: "unseen" };
	}
	const again = Object.hasOwn(FS_READS[flavor], name) ? FS_READS[flavor][name] : undefined;
	if (again !== undefined) {
		const form = flavor === "promises" ? "promise" : name.endsWith("Sync") ? "sync" : "callback";
		return { kind: "read", again, form };
	}
	return FS_NON_READS[flavor].has(name) ? { kind: "non-read" } : { kind: "unseen" };
}

/** One read as a later call repeats it: `key` names the call, `again` makes it now and gives its digest. */
interface FsRead {
	readonly key: string;
	readonly again: () => string | undefined;
}

/** `value` hashed with SHA-256, labelled text or bytes. */
function contentDigest(value: string | ArrayBufferView): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(typeof value === "string" ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
	return `${typeof value === "string" ? "text" : "bytes"} ${hasher.digest("hex")}`;
}

/** A failed read as its digest: the error's code, or its message. */
function fsFailureDigest(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return `failed ${typeof code === "string" ? code : error instanceof Error ? error.message : String(error)}`;
}

/** One entry of a directory listing (a name, a `Buffer` name, a `Dirent`) as text; `undefined` for another shape. */
function fsListingEntry(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry;
	if (entry instanceof Uint8Array) return Buffer.from(entry).toString("hex");
	const dirent = entry as fs.Dirent | null;
	if (typeof dirent?.isFile !== "function") return undefined;
	const parent = String(Reflect.get(dirent, "parentPath") ?? "");
	return `${parent}/${dirent.name} ${dirent.isFile()} ${dirent.isDirectory()} ${dirent.isSymbolicLink()}`;
}

/**
 * The fields of a file status a digest holds: each one a status gives (`bigint` ones too), but its access time, which
 * the reads that check a record change themselves.
 */
const FS_STATUS_FIELDS = [
	"dev",
	"ino",
	"mode",
	"nlink",
	"uid",
	"gid",
	"rdev",
	"size",
	"blksize",
	"blocks",
	"mtimeMs",
	"ctimeMs",
	"birthtimeMs",
	"mtimeNs",
	"ctimeNs",
	"birthtimeNs",
] as const;

/**
 * What a read gave as its digest: content as its hash, a listing as the hash of its entries, a status as every field
 * of it ({@link FS_STATUS_FIELDS}). `undefined` for a result of no shape a read gives, which no digest repeats.
 */
function fsReadDigest(value: unknown): string | undefined {
	if (value === undefined || typeof value === "boolean") return String(value);
	if (typeof value === "string" || ArrayBuffer.isView(value)) return contentDigest(value);
	if (Array.isArray(value)) {
		const entries = value.map(fsListingEntry);
		return entries.includes(undefined) ? undefined : contentDigest(entries.join("\0"));
	}
	const status = value as fs.Stats | null;
	if (typeof status?.isFile !== "function") return undefined;
	return `status ${FS_STATUS_FIELDS.map(field => String(Reflect.get(status, field))).join(" ")}`;
}

/** The process's own fs function at dotted path `name` (`realpathSync.native`), with the object it is a member of. */
function nodeFsFunction(name: string): { readonly fn: FsFunction; readonly self: unknown } {
	let self: unknown = nodeFs;
	let fn: unknown = nodeFs;
	for (const key of name.split(".")) {
		self = fn;
		fn = Reflect.get(fn as object, key);
	}
	return { fn: fn as FsFunction, self };
}

/**
 * The read synchronous fs function `again` (a dotted path, as `realpathSync.native`) makes with `args` (a path, then
 * options), as a call that repeats it. `null` when the read names no path a later call can name again (a descriptor).
 */
function fsRead(again: string, args: readonly unknown[]): FsRead | null {
	const [target, ...options] = args;
	let file: string;
	if (typeof target === "string") file = target;
	else if (target instanceof URL && target.protocol === "file:") file = url.fileURLToPath(target);
	else if (target instanceof Uint8Array) file = Buffer.from(target).toString();
	else return null;
	let optionsKey: string;
	try {
		optionsKey = JSON.stringify(options);
	} catch {
		return null;
	}
	return {
		key: `${again}\0${file}\0${optionsKey}`,
		again: () => {
			try {
				const { fn, self } = nodeFsFunction(again);
				return fsReadDigest(Reflect.apply(fn, self, [file, ...options]));
			} catch (error) {
				return fsFailureDigest(error);
			}
		},
	};
}

/** Each graph module's fs modules, by the module's path: see {@link trackedFsModules}. */
const trackedFsByModule = new Map<string, Readonly<Record<TrackedFsFlavor, object>>>();

/**
 * The `node:fs` and `node:fs/promises` of graph module `modulePath`: the process's own, but a call of a function of
 * one, or of a function on such a function, is a call of each reloading load whose graph has the module
 * ({@link ExtensionGraphReads}): a read it digests, a non-read, or a call that leaves it unseen ({@link fsCallKind}).
 * A property a module sets on one, as `graceful-fs` does, is set on the process's own.
 */
function trackedFsModules(modulePath: string): Readonly<Record<TrackedFsFlavor, object>> {
	let modules = trackedFsByModule.get(modulePath);
	if (!modules) {
		const promises = trackedFsObject(nodeFs.promises, "promises", modulePath);
		modules = { fs: trackedFsObject(nodeFs, "fs", modulePath, promises), promises };
		trackedFsByModule.set(modulePath, modules);
	}
	return modules;
}

function trackedFsObject(real: object, flavor: TrackedFsFlavor, modulePath: string, promises?: object): object {
	const wrappers = new Map<PropertyKey, unknown>();
	const get = (key: PropertyKey): unknown => {
		if (key === "promises" && promises) return promises;
		const value: unknown = Reflect.get(real, key);
		// The module as its own `default` (Bun's is a copy of it) is this tracked module too.
		if (value === real || (key === "default" && typeof value === "object" && value !== null)) return tracked;
		if (typeof value !== "function") return value;
		let wrapper = wrappers.get(key);
		if (!wrapper) {
			wrapper = trackedFsFunction(real, flavor, key, [], modulePath);
			wrappers.set(key, wrapper);
		}
		return wrapper;
	};
	// A target of its own: the proxy reports each property of `real` as configurable, which only an object without
	// that property may.
	const tracked: object = new Proxy(Object.create(null) as object, {
		get: (_target, key) => get(key),
		set: (_target, key, value) => Reflect.set(real, key, value),
		has: (_target, key) => Reflect.has(real, key),
		ownKeys: () => Reflect.ownKeys(real),
		getOwnPropertyDescriptor: (_target, key) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(real, key);
			return (
				descriptor && { configurable: true, enumerable: descriptor.enumerable, writable: true, value: get(key) }
			);
		},
		defineProperty: (_target, key, descriptor) => Reflect.defineProperty(real, key, descriptor),
		deleteProperty: (_target, key) => Reflect.deleteProperty(real, key),
		getPrototypeOf: () => Reflect.getPrototypeOf(real),
	});
	return tracked;
}

/**
 * Fs function `name` of `real`, or the function at `members` on it, as a proxy of itself: a call reaches the function
 * `real` holds then, as itself, and is a call of each load whose graph has `modulePath` ({@link fsCallKind}). Each
 * function the function holds as its own (`realpathSync.native`, `exists[util.promisify.custom]`) is such a proxy too;
 * one it inherits (`call`, `bind`) calls this proxy.
 */
function trackedFsFunction(
	real: object,
	flavor: TrackedFsFlavor,
	name: PropertyKey,
	members: readonly PropertyKey[],
	modulePath: string,
): FsFunction {
	const kind = fsCallKind(flavor, name, members);
	const current = (): { readonly fn: FsFunction; readonly self: unknown } => {
		let self: unknown = real;
		let fn: unknown = Reflect.get(real, name);
		for (const member of members) {
			self = fn;
			fn = Reflect.get(fn as object, member);
		}
		return { fn: fn as FsFunction, self };
	};
	const call = (args: unknown[]): unknown => {
		const { fn, self } = current();
		return Reflect.apply(fn, self, args);
	};
	const memberProxies = new Map<PropertyKey, unknown>();
	const member = (target: FsFunction, key: PropertyKey, value: unknown): unknown => {
		const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
		if (typeof value !== "function" || !descriptor || (!descriptor.configurable && descriptor.writable !== true)) {
			return value;
		}
		let proxy = memberProxies.get(key);
		if (!proxy) {
			proxy = trackedFsFunction(real, flavor, name, [...members, key], modulePath);
			memberProxies.set(key, proxy);
		}
		return proxy;
	};
	const proxy: FsFunction = new Proxy(current().fn, {
		apply: (_target, _thisArg, args: unknown[]) => trackedFsCall(kind, call, args, modulePath, name === "exists"),
		construct: (_target, args: unknown[], newTarget) => {
			const { fn } = current();
			if (kind.kind !== "non-read") {
				for (const reads of graphReadsByModule.get(modulePath) ?? []) reads.untrack();
			}
			return Reflect.construct(fn, args, newTarget === proxy ? fn : newTarget);
		},
		get: (target, key) => member(target, key, Reflect.get(target, key)),
		getOwnPropertyDescriptor: (target, key) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
			if (!descriptor || !("value" in descriptor) || !descriptor.configurable) return descriptor;
			return { ...descriptor, value: member(target, key, descriptor.value) };
		},
	});
	return proxy;
}

/**
 * Calls a tracked fs function of `kind` with `args` (`call` makes the call): for each reloading load whose graph has
 * `modulePath`, a read is the read the call makes and the digest of what it gave, and any other call but a non-read
 * leaves the load unseen. `callsBackAnswer` marks `fs.exists`, whose callback gets its answer alone.
 */
function trackedFsCall(
	kind: FsCallKind,
	call: (args: unknown[]) => unknown,
	args: unknown[],
	modulePath: string,
	callsBackAnswer: boolean,
): unknown {
	const readers = graphReadsByModule.get(modulePath);
	if (!readers || kind.kind === "non-read") return call(args);
	const callback = kind.kind === "read" && kind.form === "callback" ? args.at(-1) : undefined;
	const read = kind.kind === "read" && fsRead(kind.again, typeof callback === "function" ? args.slice(0, -1) : args);
	if (!read || kind.kind !== "read") {
		for (const reads of readers) reads.untrack();
		return call(args);
	}
	const done = beginReads(readers);
	if (typeof callback === "function") {
		return call([
			...args.slice(0, -1),
			function (this: unknown, ...results: unknown[]): unknown {
				const [first, value] = results;
				done(read, callsBackAnswer ? fsReadDigest(first) : first ? fsFailureDigest(first) : fsReadDigest(value));
				return Reflect.apply(callback as FsFunction, this, results);
			},
		]);
	}
	let result: unknown;
	try {
		result = call(args);
	} catch (error) {
		done(read, fsFailureDigest(error));
		throw error;
	}
	if (kind.form !== "promise") {
		done(read, fsReadDigest(result));
		return result;
	}
	return (result as Promise<unknown>).then(
		value => {
			done(read, fsReadDigest(value));
			return value;
		},
		(error: unknown) => {
			done(read, fsFailureDigest(error));
			throw error;
		},
	);
}

/** The ESM namespace of tracked fs `module`: each property as a named export, and `module` as the default. */
function trackedFsNamespace(module: object): Record<string, unknown> {
	const namespace: Record<string, unknown> = Object.create(null);
	for (const key of Object.getOwnPropertyNames(module)) {
		if (key !== "default") namespace[key] = Reflect.get(module, key);
	}
	namespace.default = module;
	return namespace;
}

let isTrackedFsPluginInstalled = false;

/** Serves each {@link trackedFsSpecifier} as its graph module's fs, to an `import` and a `require()` alike. */
function installTrackedFsPlugin(): void {
	if (isTrackedFsPluginInstalled) return;
	isTrackedFsPluginInstalled = true;
	Bun.plugin({
		name: "omp:legacy-pi-fs",
		setup(build) {
			build.onResolve({ filter: /^omp-legacy-pi-fs:/, namespace: "file" }, args => ({
				path: args.path.slice(TRACKED_FS_SCHEME.length),
				namespace: TRACKED_FS_NAMESPACE,
			}));
			build.onLoad({ filter: /.*/, namespace: TRACKED_FS_NAMESPACE }, args => {
				const separator = args.path.indexOf(":");
				const flavor = args.path.slice(0, separator) as TrackedFsFlavor;
				const module = trackedFsModules(decodeURIComponent(args.path.slice(separator + 1)))[flavor];
				return { exports: trackedFsNamespace(module), loader: "object" };
			});
		},
	});
}

/** The records of the loads whose graph has each module, by the module's path: a read the module makes is theirs. */
const graphReadsByModule = new Map<string, Set<ExtensionGraphReads>>();

/** Starts a read for each of `readers`: the result ends it with what it read. */
function beginReads(readers: ReadonlySet<ExtensionGraphReads>): (read: FsRead, digest: string | undefined) => void {
	const ends = [...readers].map(reads => reads.begin());
	return (read, digest) => {
		for (const end of ends) end(read, digest);
	};
}

/**
 * Graph CommonJS module `modulePath` requires `files` (the file's resolved and real paths), which is no module of the
 * graph, through `specifier`; `cache` is the require cache. A file the walk resolved the require to (a module the host
 * keeps) is the graph's. For each reloading load whose graph has the module, a data file is a read of its bytes
 * ({@link ExtensionGraphReads.requireData}), and any other file is required outside the graph
 * ({@link ExtensionGraphReads.requireOutside}). Nothing is evicted here, during the load or after it settled: the next
 * load that evaluates the graph again does that, before it starts.
 */
function seeGraphRequire(
	modulePath: string,
	specifier: string,
	files: readonly string[],
	cache: NodeJS.Dict<NodeJS.Module>,
): void {
	const readers = graphReadsByModule.get(modulePath);
	if (!readers) return;
	const walked = extensionSynchronousSpecifierTargets.get(modulePath);
	if ([...(walked?.values() ?? [])].includes(specifier)) return;
	const file = files.at(-1);
	if (file === undefined || !isReloadableDataFile(file)) {
		for (const reads of readers) reads.requireOutside(files);
		return;
	}
	const read: FsRead = {
		key: `require\0${file}`,
		again: () => {
			try {
				return contentDigest(nodeFs.readFileSync(file));
			} catch (error) {
				return fsFailureDigest(error);
			}
		},
	};
	// A file the cache holds already is what an earlier require read, which this digest need not match.
	const cached = files.some(required => cache[required] !== undefined);
	for (const reads of readers) reads.requireData(files, read, cached);
}

/** A property of the global object as a load left it: absent, or its value or accessors. */
interface GlobalProperty {
	readonly present: boolean;
	readonly value: unknown;
	readonly get: unknown;
	readonly set: unknown;
}

function readGlobalProperty(key: PropertyKey): GlobalProperty {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
	return { present: descriptor !== undefined, value: descriptor?.value, get: descriptor?.get, set: descriptor?.set };
}

/** The built-ins a value of plain data may hold whole: none holds code a use runs ({@link isPlainData}). */
const DATA_LEAF_PROTOTYPES: ReadonlySet<object> = new Set([
	ArrayBuffer.prototype,
	DataView.prototype,
	Date.prototype,
	Promise.prototype,
	RegExp.prototype,
	SharedArrayBuffer.prototype,
	WeakMap.prototype,
	WeakRef.prototype,
	WeakSet.prototype,
]);

/** How many values {@link isPlainData} looks at before it gives up. */
const PLAIN_DATA_LIMIT = 10_000;

/**
 * Whether `value` is plain data: a primitive; an object (of `Object.prototype` or none), an array, a `Map` or a `Set`
 * that holds only plain data, in data properties; or a built-in that holds no code ({@link DATA_LEAF_PROTOTYPES}, a
 * typed array). A function, a proxy, an accessor property, an instance of any other class, or more than
 * {@link PLAIN_DATA_LIMIT} values is not: a use of it runs code that can read anything, again each time, while the
 * object stays the same.
 */
function isPlainData(root: unknown): boolean {
	const seen = new Set<object>();
	const stack: unknown[] = [root];
	let budget = PLAIN_DATA_LIMIT;
	while (stack.length > 0) {
		if (budget-- === 0) return false;
		const value = stack.pop();
		if (value === null || (typeof value !== "object" && typeof value !== "function")) continue;
		if (typeof value === "function" || types.isProxy(value)) return false;
		if (seen.has(value)) continue;
		seen.add(value);
		const prototype: unknown = Object.getPrototypeOf(value);
		if (ArrayBuffer.isView(value) || DATA_LEAF_PROTOTYPES.has(prototype as object)) continue;
		if (prototype === Map.prototype) {
			for (const [key, held] of value as Map<unknown, unknown>) stack.push(key, held);
		} else if (prototype === Set.prototype) {
			for (const held of value as Set<unknown>) stack.push(held);
		} else if (prototype === Array.prototype) {
			if ((value as unknown[]).length > budget) return false;
		} else if (prototype !== Object.prototype && prototype !== null) {
			return false;
		}
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
			if (descriptor.get !== undefined || descriptor.set !== undefined) return false;
			stack.push(descriptor.value);
		}
	}
	return true;
}

/**
 * Whether a later load may compare global property `key`, as `property` holds it, to decide whether to reuse a load
 * that read it: it is absent; it is a name the host's global object had when this module loaded
 * ({@link HOST_GLOBAL_NAMES}), compared by identity, with each write to what it holds counted as another extension's
 * ({@link globalStateGeneration}); or it holds plain data ({@link isPlainData}), compared by identity too. An
 * accessor, and a value that is not plain data, can give something else on the next use with nothing changed that a
 * comparison sees.
 */
function comparableGlobal(key: PropertyKey, property: GlobalProperty): boolean {
	if (!property.present) return true;
	if (typeof key === "string" && HOST_GLOBAL_NAMES.has(key)) return true;
	if (property.get !== undefined || property.set !== undefined) return false;
	return isPlainData(property.value);
}

/**
 * What one reloading load's graph read, for a later load of the same graph to decide whether it may reuse the load:
 * each read a module of the graph made through its fs ({@link trackedFsModules}), as a call that repeats it and the
 * digest of what it gave, and each property of the global object it read, by a static name a module names
 * ({@link collectUnseenIo}) or by a computed key while it evaluated ({@link readGlobal}), as the load left it. Reuse is
 * the exception: the load is unseen, and no load reuses it, when its graph does I/O no tracked fs sees
 * ({@link collectUnseenIo}, set from the fingerprint), when a module calls an fs function that is neither a known read
 * nor a known non-read ({@link fsCallKind}), makes a read no call repeats (through a descriptor, a stream, a directory
 * handle), makes a computed `import()` or `require()`, requires a file outside the graph that is no data file of it
 * ({@link requireOutside}), starts a read after the load settled, or read a global property no later load can compare
 * ({@link comparableGlobal}).
 */
class ExtensionGraphReads {
	/** The reload tag the load imports its graph under. */
	readonly tag: string;
	readonly #modules: readonly string[];
	readonly #dataFiles: ReadonlySet<string>;
	readonly #required = new Set<string>();
	readonly #reads = new Map<string, { readonly again: () => string | undefined; readonly digest: string }>();
	// Each global property the load read: a static name a module of the graph names, or a computed key the load read
	// while it evaluated; `null` until the load settles.
	readonly #globals = new Map<PropertyKey, GlobalProperty | null>();
	#running = 0;
	#settled = false;
	#unseen: boolean;

	constructor(
		modules: Iterable<string>,
		options: {
			readonly tag: string;
			readonly unseen: boolean;
			readonly dataFiles: Iterable<string>;
			readonly globals: Iterable<PropertyKey>;
		},
	) {
		this.tag = options.tag;
		this.#modules = [...modules];
		this.#unseen = options.unseen;
		this.#dataFiles = new Set(options.dataFiles);
		for (const key of options.globals) this.#globals.set(key, null);
		for (const modulePath of this.#modules) {
			let readers = graphReadsByModule.get(modulePath);
			if (!readers) {
				readers = new Set();
				graphReadsByModule.set(modulePath, readers);
			}
			readers.add(this);
		}
	}

	/** Starts a read: the result ends it with what it read. A read starting after the load settled is unseen. */
	begin(): (read: FsRead, digest: string | undefined) => void {
		if (this.#settled) {
			this.#unseen = true;
			return () => {};
		}
		this.#running++;
		return (read, digest) => {
			this.#running--;
			const seen = this.#reads.get(read.key);
			if (digest === undefined || (seen !== undefined && seen.digest !== digest)) this.#unseen = true;
			else this.#reads.set(read.key, { again: read.again, digest });
		};
	}

	/** The load read what no later call repeats. */
	untrack(): void {
		this.#unseen = true;
	}

	/**
	 * A module of the graph read the global object's property `key` by a computed key, before the load settled: state
	 * an extension or the host keeps there. The property as the load leaves it is kept when it settles, as a property
	 * a module reads by a static name is: a later write to it (by the host, or by an extension's load) keeps a load of
	 * this graph from reusing this one, and one no later load can compare ({@link comparableGlobal}) leaves the load
	 * unseen. A read after the load settled (in a call the extension's code makes later) is no part of the load.
	 */
	readGlobal(key: PropertyKey): void {
		if (!this.#settled && !this.#globals.has(key)) this.#globals.set(key, null);
	}

	/**
	 * A module of the graph required a file outside it, by `files` (its paths). A data file the graph requires
	 * ({@link extensionGraphFingerprint}) is the graph's: its bytes are in the fingerprint. Any other leaves the load
	 * unseen, and is kept: the next load that evaluates the graph drops it from the require cache when it is a data file
	 * ({@link forgetRequiredDataFiles}).
	 */
	requireOutside(files: readonly string[]): void {
		if (files.some(file => this.#dataFiles.has(file))) return;
		this.#unseen = true;
		for (const file of files) this.#required.add(file);
	}

	/**
	 * A module of the graph required data file `files` (its paths) outside the walk, by a path it computed: a read of
	 * its bytes (`read`), kept to drop from the require cache when the graph is evaluated again. A data file the graph
	 * requires ({@link extensionGraphFingerprint}) is the graph's already. A require that gets what the cache held
	 * (`cached`) before this load read it, or that starts after the load settled, read nothing a digest repeats.
	 */
	requireData(files: readonly string[], read: FsRead, cached: boolean): void {
		if (files.some(file => this.#dataFiles.has(file))) return;
		for (const file of files) this.#required.add(file);
		if (this.#reads.has(read.key)) return;
		if (cached) this.#unseen = true;
		else this.begin()(read, read.again());
	}

	/** The files a module of the graph required outside it: see {@link requireOutside}. */
	get required(): ReadonlySet<string> {
		return this.#required;
	}

	/**
	 * The load settled: a read starting later is unseen, and each global property it read is kept as it is now. A
	 * property no later load can compare ({@link comparableGlobal}) leaves the load unseen.
	 */
	settle(): void {
		this.#settled = true;
		for (const key of this.#globals.keys()) {
			const property = readGlobalProperty(key);
			if (!comparableGlobal(key, property)) this.#unseen = true;
			this.#globals.set(key, property);
		}
	}

	/** The load is no longer the one a later load may reuse: reads stop reaching this record. */
	close(): void {
		for (const modulePath of this.#modules) {
			const readers = graphReadsByModule.get(modulePath);
			readers?.delete(this);
			if (readers?.size === 0) graphReadsByModule.delete(modulePath);
		}
	}

	/**
	 * Whether a load of the same graph may reuse this one: every read was seen, has ended, and reads the same now, and
	 * each global property the load read is as the load left it. A load still evaluating keeps no global properties
	 * yet: a concurrent load shares it.
	 */
	get current(): boolean {
		if (this.#unseen || this.#running > 0) return false;
		for (const { again, digest } of this.#reads.values()) {
			if (again() !== digest) return false;
		}
		for (const [key, kept] of this.#globals) {
			if (kept === null) continue;
			const now = readGlobalProperty(key);
			if (
				now.present !== kept.present ||
				!Object.is(now.value, kept.value) ||
				!Object.is(now.get, kept.get) ||
				!Object.is(now.set, kept.set)
			) {
				return false;
			}
		}
		return true;
	}

	/** Whether no load may reuse this one for a read it could not repeat ({@link current}): it does unseen I/O. */
	get unseen(): boolean {
		return this.#unseen;
	}

	/**
	 * Whether a file the load read through a tracked fs reads otherwise now: a change of what the graph evaluates. A
	 * load that is only unseen, or whose global properties changed, has not changed in this sense.
	 */
	get changed(): boolean {
		if (this.#unseen || this.#running > 0) return false;
		for (const { again, digest } of this.#reads.values()) {
			if (again() !== digest) return true;
		}
		return false;
	}
}

/**
 * The last load of each entry with `reload` (by its real path): the fingerprint of the module graph it evaluated, the
 * namespace it gave with the entry bytes it ran, what its graph read, and the {@link globalStateGeneration} it
 * evaluated in. Bun keeps every module it evaluates for the life of the process, a `?mtime=` import being a module of
 * its own, and nothing unloads one. So a load whose graph is unchanged, finds every file that load read as it read it
 * ({@link ExtensionGraphReads}), and finds no other extension's global state changed since, returns this load:
 * evaluating it again for each session that loads the extension (an isolated subagent's, a revived one's in another
 * directory) would keep one more copy of every module of the graph, and of its state, each time.
 */
const reloadedExtensionGraphs = new Map<
	string,
	{ fingerprint: string; globalState: number; load: Promise<ReloadedLegacyPiModule>; reads: ExtensionGraphReads }
>();

/**
 * How many times an extension that writes state on the global object (a module of its graph has a `globalWrite`,
 * {@link collectUnseenIo}) was evaluated again for what it may write: its fingerprint differs from its last load's, a
 * file that load read reads otherwise now ({@link ExtensionGraphReads.changed}), or that load did I/O no tracked fs
 * sees, which may give it other state to write ({@link ExtensionGraphReads.unseen}). Each such evaluation may leave
 * other state there, which any extension may read by a static name, so no load of any entry evaluated before it is
 * reused. The count moves once before that evaluation starts and once when it settles, so a load that evaluated while
 * it ran (and read what the writer had not yet written) is not reused either. The writer's own load keeps the count
 * it settled at, unless another such evaluation moved the count while it ran. An extension's first load, a load
 * evaluated again only because this count moved, and a load that only a changed global property made evaluate again
 * write no new count: two extensions that write the global object do not evaluate each other again without end. An
 * unseen writer moves the count at each of its loads, so every other extension evaluates again after it, as each
 * load did before the reuse. So an extension that read a global before another extension's first load wrote it, or
 * that another writer rewrote only because this count moved, keeps what it read, unless it read that global by a
 * name the load compares ({@link ExtensionGraphReads}).
 */
let globalStateGeneration = 0;

/**
 * What a load of `graph` evaluates, hashed: equal exactly when a load would run the same code on the same data. Each
 * path is the file it names now: a module's and a data file's real path, as the walk and {@link currentTarget} read it,
 * so a moved symbolic link changes the hash.
 * - Each module's path and the text the load runs for it. A module the load rewrites (an ESM one, whose `onLoad` hook
 *   rewrites it as it is imported) is hashed as that rewrite gives it, which spells out the file each package
 *   `imports` alias (`#…`), bare dependency and `require()` of it resolves to: one that resolves elsewhere changes
 *   the hash even when both targets stay in the graph with the same sources. A CommonJS or synchronous module is held
 *   rewritten already; its specifiers are read from the source the walk read (`readSources`).
 * - The file each specifier resolves to.
 * - The path and bytes of each file a relative, alias or bare dependency specifier resolves to that is no module of
 *   the graph and no native addon: JSON settings, a text asset, any file Bun reads itself. Each specifier resolves as
 *   the load resolves it: a `require()` with the `require` condition and a CommonJS lookup, an `import` with the
 *   `import` condition, so a package (or `imports` alias) whose conditions select different files is hashed by the
 *   file its caller gets. An edit to one evaluates the graph again, which imports a relative one and a bare
 *   dependency's again under its reload tag, and requires the data files in `requiredDataFiles` afresh
 *   ({@link forgetRequiredDataFiles}), although no source changed.
 * - The entry's bytes, which the load runs (`entryBytes`).
 * A rewrite, a parse or a read that fails is hashed as that failure, so a graph the load cannot run never matches one
 * it ran. Every field is hashed as its label, its byte length and its bytes. `unseen` names the first I/O of the graph
 * no tracked fs sees: a use {@link collectUnseenIo} finds, an ES module's computed `require()`, a module that does
 * not parse, or a source module or native addon the graph requires outside itself. `globalWrite` names the first write
 * of state on the global object a module of the graph makes, and `globalReads` the properties of the global object
 * its modules read by a static name ({@link collectUnseenIo}).
 */
async function extensionGraphFingerprint(graph: {
	readonly modules: ReadonlyMap<string, string>;
	readonly readSources: ReadonlyMap<string, string>;
	readonly commonJsPaths: ReadonlySet<string>;
	readonly synchronousSourcePaths: ReadonlySet<string>;
	readonly entryBytes?: Uint8Array;
}): Promise<{
	readonly digest: string;
	/** The data files a module of the graph requires, by their resolved and real paths. */
	readonly requiredDataFiles: readonly string[];
	/** The first I/O of the graph no tracked fs sees, named; `null` when there is none. */
	readonly unseen: string | null;
	/** The first write of state on the global object a module of the graph makes, named; `null` when there is none. */
	readonly globalWrite: string | null;
	/** The properties of the global object a module of the graph reads by a static name. */
	readonly globalReads: readonly string[];
}> {
	const hasher = new Bun.CryptoHasher("sha256");
	const utf8 = new TextEncoder();
	const field = (label: string, value: string | Uint8Array): void => {
		const bytes = typeof value === "string" ? utf8.encode(value) : value;
		hasher.update(`${label}\0${bytes.byteLength}\0`);
		hasher.update(bytes);
	};
	const failure = (error: unknown): string => `\0failed: ${error instanceof Error ? error.message : String(error)}`;
	const dataFiles = new Set<string>();
	const requiredDataFiles = new Set<string>();
	let unseen: string | null = null;
	let globalWrite: string | null = null;
	const globalReads = new Set<string>();
	for (const modulePath of [...graph.modules.keys()].sort()) {
		const source = graph.modules.get(modulePath)!;
		let loaded: string;
		if (graph.commonJsPaths.has(modulePath) || graph.synchronousSourcePaths.has(modulePath)) loaded = source;
		else {
			try {
				loaded = await rewriteLegacyExtensionSource(source, modulePath);
			} catch (error) {
				loaded = `${source}${failure(error)}`;
			}
		}
		field(`module ${modulePath}`, loaded);
		let references: readonly ExtensionSpecifierReference[];
		try {
			// The specifiers as the module wrote them: a CommonJS module is held rewritten.
			const analysis = getExtensionSourceAnalysis(graph.readSources.get(modulePath) ?? source, modulePath);
			references = analysis.references;
			if (analysis.unseenIo !== null) unseen ??= `${modulePath} uses ${analysis.unseenIo}`;
			if (analysis.globalWrite !== null) globalWrite ??= `${modulePath} makes ${analysis.globalWrite}`;
			for (const name of analysis.globalReads) globalReads.add(name);
			if (!graph.commonJsPaths.has(modulePath) && analysis.computedCalls.some(call => call.kind === "require")) {
				unseen ??= `${modulePath} uses a computed require()`;
			}
		} catch (error) {
			field(`references ${modulePath}`, failure(error));
			unseen ??= `${modulePath} does not parse`;
			continue;
		}
		for (const { kind, specifier } of references) {
			// A host package (a legacy `pi-*` name, TypeBox) is the host's code, the same across reloads.
			if (remapLegacyPiSpecifier(specifier) || specifier === "typebox" || specifier === "@sinclair/typebox")
				continue;
			const label = `${kind} ${modulePath} ${specifier}`;
			// What Bun itself resolves the specifier to, with the condition of the reference's kind.
			const resolveAsBun = (): string =>
				kind === "require"
					? createRequire(modulePath).resolve(specifier)
					: Bun.resolveSync(specifier, path.dirname(modulePath));
			let resolved: string | null;
			let target: string | null;
			try {
				if (specifier.startsWith(".")) resolved = currentRelativeTarget(specifier, modulePath, resolveAsBun());
				else if (specifier.startsWith("#")) {
					// An alias to a source module is the graph's; one to a data file is left to Bun, which resolves it
					// with the caller's condition, as the file it names now.
					resolved = packageImportPath(specifier, await resolvePackageImportSpecifier(specifier, modulePath));
					if (resolved === null) {
						const bunResolved = resolveAsBun();
						const conditions =
							kind === "require" ? SUPPORTED_PACKAGE_REQUIRE_CONDITIONS : SUPPORTED_PACKAGE_IMPORT_CONDITIONS;
						resolved = path.isAbsolute(bunResolved)
							? currentTarget(await packageImportCandidates(specifier, modulePath, conditions), bunResolved)
							: bunResolved;
					}
				} else {
					resolved =
						kind === "require"
							? await resolveExtensionBareRequire(specifier, modulePath)
							: await resolveExtensionBareDependency(specifier, modulePath);
				}
				target = resolved === null ? null : await realpathOrSelf(resolved);
			} catch (error) {
				field(label, failure(error));
				continue;
			}
			// Not a file of the extension (a built-in, a name that resolves nowhere): the load reports it itself.
			if (resolved === null || target === null) continue;
			field(`resolves ${label}`, target);
			if (graph.modules.has(target)) continue;
			if (!isReloadableDataFile(target)) {
				// A source module or a native addon the graph requires outside itself runs where no read is seen.
				if (kind === "require") unseen ??= `${modulePath} requires ${target} outside the graph`;
				continue;
			}
			dataFiles.add(target);
			if (kind === "require") requiredDataFiles.add(resolved).add(target);
		}
	}
	for (const dataFile of [...dataFiles].sort()) {
		try {
			field(`data ${dataFile}`, await Bun.file(dataFile).bytes());
		} catch (error) {
			field(`data ${dataFile}`, failure(error));
		}
	}
	if (graph.entryBytes) field("entry bytes", graph.entryBytes);
	return {
		digest: hasher.digest("hex"),
		requiredDataFiles: [...requiredDataFiles].sort(),
		unseen,
		globalWrite,
		globalReads: [...globalReads].sort(),
	};
}

/**
 * Drops the data files among `files` (the files the graph requires that are no module of it) from the process's
 * `require` cache, so a load that evaluates the graph again reads each of them afresh: a `require()` caches whatever
 * it loads by the file's path alone (JSON, TOML, YAML, text, Markdown, any other file), where an `import` carries the
 * load's reload tag and so is a module of its own each load. Without this, a graph evaluated again for an edited file
 * it requires gets what it read first. A holder of the old value keeps it, as after a Node reload. A source module
 * stays, which another live extension may hold, and so does a native addon (`.node`), which a process cannot unload.
 */
function forgetRequiredDataFiles(entryRealPath: string, files: Iterable<string>): void {
	const cache = createRequire(entryRealPath).cache;
	for (const file of files) {
		if (isReloadableDataFile(file)) delete cache[file];
	}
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
 * With `reload` (the default, through {@link reloadLegacyPiModule}), a call
 * evaluates the module graph again when a module of it, the target one of its
 * imports resolves to, a data file it imports, or a file its last load read
 * changed since the entry's last load, or when that load did I/O no tracked fs
 * saw, so an edited extension (or asset) is picked up; an unchanged graph whose
 * reads were all seen gives the namespace of that load, so a process keeps one
 * evaluation of each version of such an extension however many sessions load
 * it. With `reload: false`
 * the entry and its relative imports keep their plain paths, so Bun evaluates
 * them once per process and every importer shares them, as a native `import()`
 * would.
 */
export async function loadLegacyPiModule(resolvedPath: string, options: { reload?: boolean } = {}): Promise<unknown> {
	if (options.reload !== false) return (await reloadLegacyPiModule(resolvedPath)).module;
	const entryRealPath = await resolveLegacyPiEntry(resolvedPath);
	const graph = await ensureExtensionGraphHook(entryRealPath, await collectExtensionModules(entryRealPath), null);
	try {
		return await import(legacyPiEntrySpecifier(entryRealPath));
	} finally {
		graph.clear();
	}
}

/** A reloaded legacy Pi module, with the entry bytes it ran. */
export interface ReloadedLegacyPiModule {
	readonly module: unknown;
	/**
	 * The entry's bytes as this load read them, once. The entry ran from exactly these bytes, whatever other load or
	 * edit happened meanwhile. `undefined` when the load could not read the entry from disk (a compiled-in module).
	 */
	readonly entryBytes: Uint8Array | undefined;
}

/**
 * Load a legacy Pi extension module with `reload` (see {@link loadLegacyPiModule}) and return the entry bytes it ran,
 * so a caller can hash exactly the entry code that ran without reading the file a second time. The graph is
 * evaluated again only when what it evaluates changed since the entry's last load ({@link extensionGraphFingerprint}),
 * or a file that load read reads otherwise now or was read unseen ({@link ExtensionGraphReads}); otherwise this
 * returns that load. It is evaluated again too when an extension that writes state on the global object was evaluated
 * again since that load because it changed or does unseen I/O ({@link globalStateGeneration}), or when a global
 * property that load read, by a static name or a computed key, changed ({@link ExtensionGraphReads}).
 *
 * @throws When the entry was not loaded from the bytes this load read, which no graph hook should allow.
 */
export async function reloadLegacyPiModule(resolvedPath: string): Promise<ReloadedLegacyPiModule> {
	// Each load resolves every path afresh, so a moved symbolic link or a new package file is seen.
	clearLegacyPiResolutionCaches();
	const entryRealPath = await resolveLegacyPiEntry(resolvedPath);
	const graph = await collectExtensionModules(entryRealPath);
	// An entry the walk could not read (a bundled virtual one) has no fingerprint: it is evaluated again, as before.
	if (!graph.modules.has(entryRealPath)) return importReloadedGraph(entryRealPath, graph, nextLegacyPiLoadTag());
	const {
		digest: fingerprint,
		requiredDataFiles,
		unseen,
		globalWrite,
		globalReads,
	} = await extensionGraphFingerprint(graph);
	const last = reloadedExtensionGraphs.get(entryRealPath);
	if (last?.fingerprint === fingerprint && last.globalState === globalStateGeneration && last.reads.current) {
		return last.load;
	}
	// An extension that writes the global object, evaluated again for what it may write, may leave other state there.
	let bumped: number | null = null;
	if (
		globalWrite !== null &&
		last !== undefined &&
		(last.fingerprint !== fingerprint || last.reads.unseen || last.reads.changed)
	) {
		bumped = ++globalStateGeneration;
	}
	// The one place a load evicts: before it evaluates the graph again, and only the data files this graph requires,
	// as the walk found them and as the last evaluation required them outside it.
	forgetRequiredDataFiles(entryRealPath, [...requiredDataFiles, ...(last?.reads.required ?? [])]);
	last?.reads.close();
	const loadTag = nextLegacyPiLoadTag();
	// Watching before the import starts, so every read the evaluation makes is the load's.
	const reads = new ExtensionGraphReads(graph.modules.keys(), {
		tag: loadTag,
		unseen: unseen !== null,
		dataFiles: requiredDataFiles,
		globals: globalReads,
	});
	// Recorded before the import settles, so concurrent loads of the same graph (a batch of isolated subagents
	// starting together) share this one evaluation.
	const load = importReloadedGraph(entryRealPath, graph, loadTag);
	reloadedExtensionGraphs.set(entryRealPath, { fingerprint, globalState: globalStateGeneration, load, reads });
	// The load settled: each global it read is kept as it is now. A writer's evaluation moves the count again, for a
	// load that evaluated while it ran; its own load keeps the new count unless another writer moved it meanwhile.
	const settled = (): void => {
		reads.settle();
		if (bumped === null) return;
		const unmoved = globalStateGeneration === bumped;
		globalStateGeneration++;
		const entry = reloadedExtensionGraphs.get(entryRealPath);
		if (unmoved && entry?.load === load) entry.globalState = globalStateGeneration;
	};
	load.then(settled, () => {
		settled();
		// A failed load is not kept, so the next load imports the graph again.
		if (reloadedExtensionGraphs.get(entryRealPath)?.load === load) {
			reads.close();
			reloadedExtensionGraphs.delete(entryRealPath);
		}
	});
	return load;
}

/**
 * Installs `graph`'s load hooks and imports its entry as a new module tagged `loadTag`, from the entry bytes the walk
 * read.
 */
async function importReloadedGraph(
	entryRealPath: string,
	graph: ExtensionModuleGraph,
	loadTag: string,
): Promise<ReloadedLegacyPiModule> {
	const hooked = await ensureExtensionGraphHook(entryRealPath, graph, loadTag);
	try {
		// Dynamic import is required: legacy extension entry paths are user/plugin supplied at runtime.
		const module: unknown = await import(`${legacyPiEntrySpecifier(entryRealPath)}?mtime=${loadTag}`);
		if (hooked.entry && !hooked.entry.served) {
			throw new Error(`Extension entry ${entryRealPath} did not load from the bytes this load read`);
		}
		return { module, entryBytes: hooked.entry?.bytes };
	} finally {
		// Drop whatever the initial import didn't consume: graph modules only
		// reached by lazy dynamic imports must be read from disk at their actual
		// import time, not served from this load-time snapshot.
		hooked.clear();
	}
}

/** The real path of entry `resolvedPath`, once it is known Bun can import it and the host overrides are ready. */
async function resolveLegacyPiEntry(resolvedPath: string): Promise<string> {
	// Bun reports the realpath of a loaded module to `onLoad` and exposes it as
	// `import.meta.url`. Resolve symlinks here too (macOS `/var`→`/private/var`,
	// `bun link`/pnpm installs) so the rewrite filter matches the path Bun
	// actually hands the hook.
	const entryRealPath = await realpathOrSelf(path.resolve(resolvedPath));
	// The entry is imported by its real path, so that is the one Bun must read.
	if (!isBundledVirtualSpecifier(entryRealPath)) {
		await assertBunCanImport(entryRealPath);
		assertBunResolvesEntry(entryRealPath);
	}
	await ensureLegacyPiOverridesReady();
	return entryRealPath;
}

/**
 * Make Bun resolve entry `entryRealPath` to that file. Bun keeps a directory's listing from its first lookup there,
 * and resolves a `.js`, `.jsx`, `.mjs` or `.cjs` path that listing lacks to its TypeScript sibling: a `same.js`
 * written beside an imported `same.ts` would run `same.ts`. A lookup there that finds nothing makes Bun read the
 * directory again, so one is made when the entry resolves elsewhere. An entry Bun cannot find is left for the import
 * to report.
 *
 * @throws When Bun resolves the entry to another file even after reading its directory again.
 */
function assertBunResolvesEntry(entryRealPath: string): void {
	const specifier = legacyPiEntrySpecifier(entryRealPath);
	const directory = path.dirname(specifier);
	if (bunResolvesToItself(specifier, directory)) return;
	try {
		Bun.resolveSync(`./.omp-entry-lookup-${crypto.randomUUID()}`, directory);
	} catch {
		// The miss is the point: Bun has read the directory again.
	}
	if (bunResolvesToItself(specifier, directory)) return;
	throw new Error(`Bun resolves extension entry ${entryRealPath} to ${Bun.resolveSync(specifier, directory)}`);
}

/**
 * Whether Bun resolves file path `specifier` from `directory` to that path (by its real path, for another spelling of
 * it), or finds nothing there. A path, not an inode, names the module Bun loads: a hard link to a sibling shares the
 * sibling's inode and is still another module.
 */
function bunResolvesToItself(specifier: string, directory: string): boolean {
	let resolved: string;
	try {
		resolved = Bun.resolveSync(specifier, directory);
	} catch {
		return true;
	}
	if (resolved === specifier) return true;
	try {
		return fs.realpathSync(resolved) === fs.realpathSync(specifier);
	} catch {
		return false;
	}
}

/**
 * The specifier that imports entry `entryRealPath`. Dynamic import is required: legacy extension entry paths are
 * user/plugin supplied at runtime. The raw filesystem path makes Bun key a `?mtime` suffix as part of the module
 * identity (on Windows too); Bun ignores query strings on `file://` specifiers, which would serve stale edited source.
 */
function legacyPiEntrySpecifier(entryRealPath: string): string {
	return isBundledVirtualSpecifier(entryRealPath)
		? toImportSpecifier(entryRealPath)
		: stripWindowsExtendedLengthPathPrefix(entryRealPath);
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
