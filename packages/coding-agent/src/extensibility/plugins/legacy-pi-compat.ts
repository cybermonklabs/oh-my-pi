// oxlint-disable-next-line typescript/triple-slash-reference -- legacy virtual module declarations.
/// <reference path="./legacy-pi-virtual-modules.d.ts" />

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import NativeNodeModule, { createRequire, isBuiltin } from "node:module";
import * as NodeModuleNamespace from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import {
	isModuleNamespaceObject,
	isNativeError,
	isProxy,
	isRegExp,
	isStringObject,
	isTypedArray,
} from "node:util/types";
import { SourceTextModule } from "node:vm";
import type { ParseResult, ParserPlugin } from "@babel/parser";
import type * as BabelParser from "@babel/parser";
import {
	getLegacyPiExtensionCacheDbPath,
	isCompiledBinary,
	isEnoent,
	isEnotdir,
	isRecord,
	isStringList,
	logger,
	openSqliteDatabaseSync,
	stripWindowsExtendedLengthPathPrefix,
} from "@oh-my-pi/pi-utils";
import { registerPluginCacheInvalidator } from "../../discovery/helpers";
import { assertBunCanImport } from "../module-path";
import {
	bunLoader,
	type Contents,
	type ImportSite,
	type LoadTable,
	nativeOnlyResolveHook,
	type OwnedLoad,
	type OwnedStep,
	ownHook,
	type Resolved,
	type ResolveMode,
	type TableAnswer,
} from "./bun-loader";
import { compileCommonJsBody } from "./native-compile";
import {
	parseFirstWinsJsonc,
	STARTUP_COMPILER_OPTIONS,
	type StartupCompilerOptions,
	type StartupLoader,
	startupTranspiler,
} from "./startup-tsconfig";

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
	/**
	 * The `type` import attribute that the source spells for an import, where
	 * it names an interpretation by which Bun runs no code of the file
	 * ({@link NATIVE_ASSET_TYPES}): a native asset reach, which no walk follows
	 * as an edge, and whose rewrite gives Bun the file under the load's key for
	 * a typed import ({@link typedImportKey}).
	 */
	readonly assetType?: string;
	/**
	 * An `import()` whose options only run time reads: the call chooses whether
	 * Bun runs the file or reads it as an asset ({@link importWithRuntimeOptions}).
	 */
	readonly runtimeImport?: RuntimeImportSpans;
	/**
	 * An `import()` call, `import.source()` or `import.defer()`: Bun parses
	 * its file when the call runs, not when the importer loads.
	 */
	readonly dynamic?: true;
}

/** The spans of an `import()` call and of its options argument. */
interface RuntimeImportSpans {
	readonly call: SourceSpan;
	readonly options: SourceSpan;
}

/** A runtime-routed import: computed source, or builtin acquisition with options. */
interface ComputedImportSpans {
	readonly call: SourceSpan;
	readonly source: SourceSpan;
	readonly options: SourceSpan | null;
}

/**
 * The `type` import attribute values whose interpretation by Bun runs no code
 * of the file: its asset loaders, and `napi`, which Bun's `import()` refuses
 * with its own error. Any other value (`bytes`, `js`, one Bun does not know)
 * leaves the import a code import.
 */
const NATIVE_ASSET_TYPES: ReadonlySet<string> = new Set([
	"json",
	"jsonc",
	"toml",
	"yaml",
	"xml",
	"md",
	"text",
	"file",
	"sqlite",
	"css",
	"html",
	"wasm",
	"napi",
]);

/** A specifier of a builtin module, which no import attribute makes a file. */
function isBuiltinSpecifier(specifier: string): boolean {
	return isBuiltin(specifier) || specifier.startsWith("bun:");
}

/**
 * The native asset type that an import of `source` whose `type` attribute is
 * `type` reads its file as ({@link NATIVE_ASSET_TYPES}); none for code, and
 * none for a builtin, which an attribute leaves the module it is.
 */
function nativeAssetType(type: string | undefined, source: StructuralAstNode | null): string | undefined {
	return type !== undefined &&
		NATIVE_ASSET_TYPES.has(type) &&
		source?.type === "StringLiteral" &&
		typeof source.value === "string" &&
		!isBuiltinSpecifier(source.value)
		? type
		: undefined;
}

/** The native asset type of an import declaration or an `export … from` (`with { type: "text" }`). */
function declarationAssetType(node: StructuralAstNode): string | undefined {
	for (const value of nodeArray(node, "attributes") ?? nodeArray(node, "assertions") ?? []) {
		const attribute = asAstNode(value);
		const attributeValue = asAstNode(attribute?.value);
		if (
			moduleExportName(asAstNode(attribute?.key)) === "type" &&
			attributeValue?.type === "StringLiteral" &&
			typeof attributeValue.value === "string"
		) {
			return nativeAssetType(attributeValue.value, asAstNode(node.source));
		}
	}
	return undefined;
}

/**
 * The properties of an object literal by key, where the source fixes what a
 * read of each gives: each a plain `key: value` whose key is an identifier or
 * a string other than `__proto__`, with no spread, method, accessor or
 * computed key. Null where run time decides.
 */
function literalProperties(node: StructuralAstNode | null): Map<string, StructuralAstNode> | null {
	if (node?.type !== "ObjectExpression") return null;
	const properties = new Map<string, StructuralAstNode>();
	for (const value of nodeArray(node, "properties") ?? []) {
		const property = asAstNode(value);
		const key =
			property?.type === "ObjectProperty" && property.computed !== true
				? moduleExportName(asAstNode(property.key))
				: null;
		const propertyValue = asAstNode(property?.value);
		if (key === null || key === "__proto__" || !propertyValue) return null;
		properties.set(key, propertyValue);
	}
	return properties;
}

/**
 * The `type` attribute of an `import()` whose options the source spells as
 * literals ({@link literalProperties}) with string attribute values:
 * undefined where they give none, and null where only run time can tell (an
 * identifier, a spread, a getter, a value that is no string literal).
 */
function literalImportType(options: StructuralAstNode): string | undefined | null {
	const properties = literalProperties(options);
	if (!properties) return null;
	const attributesNode = properties.get("with");
	if (!attributesNode) return undefined;
	const attributes = literalProperties(attributesNode);
	if (!attributes) return null;
	let type: string | undefined;
	for (const [key, value] of attributes) {
		if (value.type !== "StringLiteral" || typeof value.value !== "string") return null;
		if (key === "type") type = value.value;
	}
	return type;
}

/** A TypeScript file extension, which Babel parses with its TypeScript plugin and Bun runs type-erased. */
function isTypeScriptExtension(extension: string): boolean {
	return extension === ".ts" || extension === ".mts" || extension === ".cts" || extension === ".tsx";
}

/**
 * Where the interpreter line (`#!`) of extension source starts: at offset 0,
 * or at 1 after a leading BOM, which `fs.readFileSync` keeps and
 * `Bun.file().text()` drops. Bun reads both texts as the same file. -1 when
 * the source has none.
 */
function interpreterLineStart(source: string): number {
	const start = source.charCodeAt(0) === 0xfeff ? 1 : 0;
	return source.startsWith("#!", start) ? start : -1;
}

/**
 * The text Babel analyzes for `source`. Babel reads an interpreter line only
 * at offset 0, so after a kept BOM the `#!` becomes `//`: a line comment of
 * the same UTF-16 length, which keeps every offset and line break of the
 * original. Every edit and served body uses the original, never this view.
 */
function parserInput(source: string): string {
	return interpreterLineStart(source) === 1 ? `\ufeff//${source.slice(3)}` : source;
}

/** The preparation failure of an extension file that does not parse: its physical path and the parser's cause. */
function extensionSourceError(importerPath: string, cause: unknown): Error {
	return new Error(
		`Failed to parse extension source for dependency rewriting: ${importerPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
		{ cause },
	);
}

/** The Babel plugins with which an extension file at `importerPath` is read. */
function parserPlugins(importerPath: string): ParserPlugin[] {
	const extension = path.extname(importerPath).toLowerCase();
	const plugins: ParserPlugin[] = ["decorators-legacy", "explicitResourceManagement"];
	if (isTypeScriptExtension(extension)) {
		plugins.push("typescript");
	}
	// Bun loads `.js` as it loads `.jsx`; `.mjs` and `.cjs` hold no JSX.
	if (extension === ".js" || extension === ".jsx" || extension === ".tsx") {
		plugins.push("jsx");
	}
	return plugins;
}

/**
 * Parse extension source as Babel reads the file ({@link parserInput}). Babel
 * records a top-level return, `new.target` or `super` outside a function, an
 * import or export below the top level and an export of an undeclared name
 * as recoverable errors, which {@link collectParserDiagnostics} qualifies by
 * the context the file runs in. A `script` parse reads the top level with
 * script scope rules.
 */
function parseExtensionSource(
	source: string,
	importerPath: string,
	sourceType: "unambiguous" | "script" = "unambiguous",
): ParseResult {
	// Installing specifier hooks needs no parser; only an analysis does.
	const { parse: parseBabel }: typeof BabelParser = require("@babel/parser");
	try {
		return parseBabel(parserInput(source), {
			sourceType,
			allowAwaitOutsideFunction: true,
			errorRecovery: true,
			plugins: parserPlugins(importerPath),
		});
	} catch (error) {
		throw extensionSourceError(importerPath, error);
	}
}

interface StructuralAstNode {
	readonly type: string;
	readonly [key: string]: unknown;
}

interface BindingScope {
	readonly parent: BindingScope | null;
	readonly ownsVarBindings: boolean;
	/** An arrow function's, which has no `arguments` of its own. */
	readonly arrow: boolean;
	/** Every name the scope declares, as Babel binds it, when the walk resolves names ({@link collectScopedAstNodes}). */
	readonly names: Set<string> | undefined;
	/**
	 * The names of {@link names} that a declaration binds at run time too: not
	 * one that only an ambient declaration or a type-only import declares
	 * ({@link declaresValue}).
	 */
	readonly valueNames: Set<string> | undefined;
}

interface ScopedAstNode {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope;
	readonly order: number;
	/** The node that holds this one, under `parentKey`; null for the root. */
	readonly parent: StructuralAstNode | null;
	readonly parentKey: string | null;
	/**
	 * Inside a binding or assignment pattern, where a name is written, not read
	 * ({@link isPatternChild}); a walk without names leaves it false.
	 */
	readonly inPattern: boolean;
}

interface ScopeWalkItem {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope | null;
	readonly parent: StructuralAstNode | null;
	readonly parentKey: string | null;
	readonly inPattern: boolean;
}

/** Whether a node's child under `key` is in a binding or assignment pattern, given whether the node is. */
function isPatternChild(node: StructuralAstNode, key: string, nodeInPattern: boolean): boolean {
	switch (node.type) {
		case "ObjectPattern":
			return key === "properties";
		case "ArrayPattern":
			return key === "elements";
		case "RestElement":
			return key === "argument";
		case "AssignmentPattern":
			return key === "left";
		case "ObjectProperty":
			return nodeInPattern && key === "value";
		default:
			return false;
	}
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

/** Call `visit` with each identifier name that a binding or assignment `pattern` writes. */
function forEachPatternName(pattern: unknown, visit: (name: string) => void): void {
	const stack: unknown[] = [pattern];
	while (stack.length > 0) {
		const node = asAstNode(stack.pop());
		if (!node) continue;
		switch (node.type) {
			case "Identifier":
				if (typeof node.name === "string") visit(node.name);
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

function addPatternBindings(scope: BindingScope, pattern: unknown, erased = false): void {
	forEachPatternName(pattern, name => {
		scope.names?.add(name);
		if (!erased) scope.valueNames?.add(name);
	});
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
	if (node.type === "BlockStatement") {
		if (parent && isFunctionScopeNode(parent) && parentKey === "body") {
			return functionHasParameterExpressions(parent) ? 2 : 0;
		}
		return 1;
	}
	return 0;
}

/** Default values and computed pattern keys run before the function body's var environment exists. */
function functionHasParameterExpressions(node: StructuralAstNode): boolean {
	const pending = [...(nodeArray(node, "params") ?? [])];
	while (pending.length) {
		const parameter = asAstNode(pending.pop());
		if (!parameter) continue;
		if (parameter.type === "AssignmentPattern" || parameter.computed === true) return true;
		if (parameter.type === "ObjectPattern") pending.push(...(nodeArray(parameter, "properties") ?? []));
		else if (parameter.type === "ArrayPattern") pending.push(...(nodeArray(parameter, "elements") ?? []));
		else if (parameter.type === "ObjectProperty") pending.push(parameter.value);
		else if (parameter.type === "RestElement") pending.push(parameter.argument);
		else if (parameter.type === "TSParameterProperty") pending.push(parameter.parameter);
	}
	return false;
}

function nearestVarScope(scope: BindingScope): BindingScope {
	let current = scope;
	while (!current.ownsVarBindings && current.parent) current = current.parent;
	return current;
}

/** The scope whose `arguments` an identifier in `scope` reads: the nearest function's that is no arrow, or the program's. */
function argumentsScopeOf(scope: BindingScope): BindingScope {
	let current = scope;
	while ((!current.ownsVarBindings || current.arrow) && current.parent) current = current.parent;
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

/**
 * Whether a declaration binds a value at run time: TypeScript erases its
 * ambient declarations (`declare const`) and type-only imports, whose names
 * Babel still binds.
 */
function declaresValue(node: StructuralAstNode): boolean {
	return node.declare !== true && node.importKind !== "type" && node.importKind !== "typeof";
}

/** A namespace with executable declarations emits a value; an ambient or type-only namespace does not. */
function namespaceEmitsValue(node: StructuralAstNode): boolean {
	if (node.declare === true || node.global === true) return false;
	const body = asAstNode(node.body);
	if (body?.type === "TSModuleDeclaration") return namespaceEmitsValue(body);
	return (
		(body &&
			nodeArray(body, "body")?.some(value => {
				let statement = asAstNode(value);
				if (statement?.type === "ExportNamedDeclaration") statement = asAstNode(statement.declaration);
				if (!statement || statement.declare === true) return false;
				if (statement.type === "TSModuleDeclaration") return namespaceEmitsValue(statement);
				return (
					statement.type !== "EmptyStatement" &&
					(!statement.type.startsWith("TS") ||
						statement.type === "TSEnumDeclaration" ||
						statement.type === "TSImportEqualsDeclaration")
				);
			})) === true
	);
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
	// Babel does not bind enum or namespace names, but their emitted values
	// still shadow wrapper names in the runtime kind and capability analyses.
	if (
		(node.type === "TSEnumDeclaration" && node.declare !== true) ||
		(node.type === "TSModuleDeclaration" && namespaceEmitsValue(node))
	) {
		forEachPatternName(node.id, name => scope.valueNames?.add(name));
	}
	const erased = !declaresValue(node);

	if (node.type === "ImportDeclaration") {
		const specifiers = nodeArray(node, "specifiers");
		if (specifiers) {
			for (const value of specifiers) {
				const specifier = asAstNode(value);
				if (specifier) addPatternBindings(scope, specifier.local, erased || !declaresValue(specifier));
			}
		}
	} else if (node.type === "TSImportEqualsDeclaration") {
		addPatternBindings(scope, node.id, erased);
	} else if (node.type === "VariableDeclaration") {
		const target = node.kind === "var" ? nearestVarScope(scope) : scope;
		const declarations = nodeArray(node, "declarations");
		if (declarations) {
			for (const value of declarations) {
				const declaration = asAstNode(value);
				if (declaration) addPatternBindings(target, declaration.id, erased);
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
 * With `trackNames`, each scope also lists every name it declares, so that
 * {@link bindingScopeOf} resolves an identifier to its declaration, and each
 * node tells whether it is inside a pattern.
 */
function collectScopedAstNodes(
	root: unknown,
	select: (node: StructuralAstNode) => boolean,
	trackNames = false,
): ScopedAstNode[] {
	const rootNode = asAstNode(root);
	if (!rootNode) return [];

	const selected: ScopedAstNode[] = [];
	const stack: ScopeWalkItem[] = [{ node: rootNode, scope: null, parent: null, parentKey: null, inPattern: false }];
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
						arrow:
							item.node.type === "ArrowFunctionExpression" ||
							(item.node.type === "BlockStatement" && item.parent?.type === "ArrowFunctionExpression"),
						names: trackNames ? new Set() : undefined,
						valueNames: trackNames ? new Set() : undefined,
					};
		if (activeScope) {
			registerScopeBindings(item.node, activeScope);
			if (select(item.node)) {
				selected.push({
					node: item.node,
					scope: activeScope,
					order,
					parent: item.parent,
					parentKey: item.parentKey,
					inPattern: item.inPattern,
				});
			}
		}
		order++;

		for (const key in item.node) {
			if (isAstMetadataKey(key)) continue;
			const childScope = activeScope ? scopeForChild(item.node, key, item.scope, activeScope) : null;
			const childInPattern = trackNames && isPatternChild(item.node, key, item.inPattern);
			const value = item.node[key];
			if (Array.isArray(value)) {
				for (const element of value) {
					const child = asAstNode(element);
					if (child) {
						stack.push({
							node: child,
							scope: childScope,
							parent: item.node,
							parentKey: key,
							inPattern: childInPattern,
						});
					}
				}
			} else {
				const child = asAstNode(value);
				if (child) {
					stack.push({
						node: child,
						scope: childScope,
						parent: item.node,
						parentKey: key,
						inPattern: childInPattern,
					});
				}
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

/**
 * The scope whose declaration of `name` an identifier in `scope` refers to;
 * null for a global. `declared` names the set of each scope to read: `names`,
 * as Babel binds the file, or `valueNames`, as the file runs, where no erased
 * declaration binds a name.
 */
function bindingScopeOf(scope: BindingScope, name: string, declared: "names" | "valueNames"): BindingScope | null {
	for (let current: BindingScope | null = scope; current; current = current.parent) {
		if (current[declared]?.has(name)) return current;
	}
	return null;
}

/** A member read, `o.p` or `o?.p`; the analysis reads an optional chain as its plain form. */
function isMemberNode(node: StructuralAstNode | null): boolean {
	return node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression";
}

/** A call, `f(x)` or `f?.(x)`; the analysis reads an optional chain as its plain form. */
function isCallNode(node: StructuralAstNode | null): boolean {
	return node?.type === "CallExpression" || node?.type === "OptionalCallExpression";
}

/**
 * The nodes the specifier analysis reads: the program, whose scope holds the
 * module's own top-level names; those that hold a specifier or an export; the
 * declarations and writes from which {@link RequireSources} follows a
 * `require` function to where it comes from; the identifiers, `import.meta`
 * and `.require` members through which a `require` function can leave the
 * analysis ({@link ExtensionSourceReferences.escapesRequire}); and the JSX
 * that a CommonJS body needs transformed ({@link ExtensionSourceReferences.hasJsx}).
 */
function isSpecifierAnalysisNode(node: StructuralAstNode): boolean {
	switch (node.type) {
		case "Program":
		case "ImportDeclaration":
		case "ExportNamedDeclaration":
		case "ExportDefaultDeclaration":
		case "ExportAllDeclaration":
		case "ImportExpression":
		case "TSImportEqualsDeclaration":
		case "CallExpression":
		case "OptionalCallExpression":
		case "VariableDeclaration":
		case "AssignmentExpression":
		case "UpdateExpression":
		case "ForInStatement":
		case "ForOfStatement":
		case "Identifier":
		case "MetaProperty":
		case "JSXElement":
		case "JSXFragment":
			return true;
		case "MemberExpression":
		case "OptionalMemberExpression": {
			const name = staticMemberPropertyName(node);
			return name === "require" || name === "createRequire";
		}
		default:
			return false;
	}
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

/** A TypeScript expression that wraps a value and erases to it: `x as T`, `x satisfies T`, `x!`, `<T>x` and `f<T>`. */
function isErasedValueWrapper(type: unknown): boolean {
	switch (type) {
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSNonNullExpression":
		case "TSTypeAssertion":
		case "TSInstantiationExpression":
			return true;
		default:
			return false;
	}
}

/** The expression inside every erased TypeScript wrapper around `node`: the value that runs. */
function erasedValue(node: StructuralAstNode | null): StructuralAstNode | null {
	let value = node;
	while (value && isErasedValueWrapper(value.type)) value = asAstNode(value.expression);
	return value;
}

/** Whether a node type holds a value: no TypeScript node does, except those that wrap a value expression. */
function isValueHolderType(type: unknown): boolean {
	return (
		isErasedValueWrapper(type) || type === "TSExportAssignment" || typeof type !== "string" || !type.startsWith("TS")
	);
}

/**
 * Whether an identifier reads a value: not a property or key name, a declared
 * or written name (a pattern's included), a label, an import or export name,
 * or a name in a type.
 */
function isValueReference({ parent, parentKey, inPattern }: ScopedAstNode): boolean {
	if (!parent || inPattern) return false;
	switch (parentKey) {
		case "property":
			return isMemberNode(parent) && parent.computed === true;
		case "key":
			return parent.computed === true;
		case "id":
		case "params":
		case "param":
		case "label":
		case "imported":
		case "exported":
		case "meta":
			return false;
		case "local":
			return parent.type === "ExportSpecifier";
		case "left":
			return (
				parent.type !== "AssignmentExpression" &&
				parent.type !== "AssignmentPattern" &&
				parent.type !== "ForInStatement" &&
				parent.type !== "ForOfStatement"
			);
		case "argument":
			return parent.type !== "UpdateExpression";
	}
	return isValueHolderType(parent.type);
}

/**
 * Whether a value, held by `parent` under `parentKey`, is only tested or read
 * through: `typeof`, a comparison, or a member read other than `call`, `apply`
 * or `bind` (`require.resolve`, `require.cache`, `import.meta.url`).
 */
function isOnlyInspected(parent: StructuralAstNode | null, parentKey: string | null): boolean {
	switch (parent?.type) {
		case "UnaryExpression":
			return parent.operator === "typeof";
		case "BinaryExpression":
			return (
				parent.operator === "===" ||
				parent.operator === "!==" ||
				parent.operator === "==" ||
				parent.operator === "!="
			);
		case "MemberExpression":
		case "OptionalMemberExpression": {
			if (parentKey !== "object") return false;
			const name = staticMemberPropertyName(parent);
			return name !== null && name !== "call" && name !== "apply" && name !== "bind";
		}
		default:
			return false;
	}
}

function isImportMeta(node: StructuralAstNode | null): boolean {
	return (
		node?.type === "MetaProperty" &&
		isIdentifier(asAstNode(node.meta), "import") &&
		isIdentifier(asAstNode(node.property), "meta")
	);
}

/** A span of extension source text. */
interface SourceSpan {
	readonly start: number;
	readonly end: number;
}

/**
 * How a CommonJS body spells an original `import.meta` form, or a top-level
 * `this` ({@link collectCommonJsMetaSpans}).
 */
type CommonJsMetaForm = "meta" | "main" | "notMain" | "this";

/** A span of original source that a CommonJS body spells as Bun prints a CommonJS file. */
interface CommonJsMetaSpan extends SourceSpan {
	readonly form: CommonJsMetaForm;
}

/**
 * The parameter names of Bun's CommonJS wrapper. The loader's `new Function`
 * wrapper takes them as they are: Bun never renames one when the body declares
 * the same name, so a declaration in the body merges or collides with it as it
 * does in Bun. A body whose original source holds `import.meta` takes a sixth,
 * {@link COMMONJS_IMPORT_META_PARAMETER}.
 */
const COMMONJS_WRAPPER_PARAMETERS = ["exports", "require", "module", "__filename", "__dirname"] as const;

/** The sixth parameter of Bun's CommonJS wrapper, which holds the file's native `ImportMeta`. */
const COMMONJS_IMPORT_META_PARAMETER = "$Bun_import_meta";

/** What a CommonJS body spells in place of each form, through the fixed wrapper parameter names. */
const COMMONJS_META_TEXT: Readonly<Record<CommonJsMetaForm, string>> = {
	meta: COMMONJS_IMPORT_META_PARAMETER,
	main: "(require.main == module)",
	notMain: "(require.main != module)",
	this: "null",
};

/** `import.meta.main`, which a CommonJS body reads as whether its module is the process's main module. */
function isImportMetaMain(node: StructuralAstNode | null): boolean {
	return (
		node?.type === "MemberExpression" &&
		node.computed !== true &&
		isIdentifier(asAstNode(node.property), "main") &&
		isImportMeta(asAstNode(node.object))
	);
}

/**
 * Whether a node's child under `key` has a `this` of its own: the parameters
 * and body of a function other than an arrow, a class field's value, and a
 * static block. A method's computed key and its decorators read the outer `this`.
 */
function bindsOwnThis(node: StructuralAstNode, key: string): boolean {
	switch (node.type) {
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ObjectMethod":
		case "ClassMethod":
		case "ClassPrivateMethod":
		case "TSDeclareFunction":
		case "TSDeclareMethod":
			return key !== "key" && key !== "decorators";
		case "ClassProperty":
		case "ClassPrivateProperty":
		case "ClassAccessorProperty":
			return key === "value";
		case "StaticBlock":
			return key === "body";
		default:
			return false;
	}
}

/**
 * Whether a node's child under `key` is written, not read, given whether the
 * node is and whether the child is in a pattern: the left side of an
 * assignment or of a `for…in` or `for…of`, the operand of an update, a target
 * in a pattern, or the value in an erased TypeScript wrapper of a target.
 */
function isWriteTargetChild(node: StructuralAstNode, key: string, nodeIsTarget: boolean, inPattern: boolean): boolean {
	if (inPattern) return true;
	switch (node.type) {
		case "AssignmentExpression":
		case "ForInStatement":
		case "ForOfStatement":
			return key === "left";
		case "UpdateExpression":
			return key === "argument";
		default:
			return nodeIsTarget && key === "expression" && isErasedValueWrapper(node.type);
	}
}

interface CommonJsMetaWalkItem {
	readonly node: StructuralAstNode;
	/** Inside a function other than an arrow, a class field's value or a static block ({@link bindsOwnThis}). */
	readonly thisNested: boolean;
	/** Written, not read ({@link isWriteTargetChild}). */
	readonly target: boolean;
	readonly inPattern: boolean;
	/** The operand of `delete`. */
	readonly deleted: boolean;
	/** Inside a type query (`typeof this.x` in a type), which TypeScript erases. */
	readonly inType: boolean;
}

/**
 * The spans of original source that a CommonJS body whose source holds
 * `import.meta` spells as Bun prints such a file: `import.meta.main` and
 * `!import.meta.main` as `require.main == module` and `require.main != module`,
 * every other read of `import.meta` as `$Bun_import_meta`, and every top-level
 * `this` (in no function but an arrow, no class field's value and no static
 * block) as `null`, since `import.meta` gives the file ES module syntax. A
 * written `import.meta` stays as it is, so that its native `SyntaxError` stands.
 */
function collectCommonJsMetaSpans(ast: ParseResult): CommonJsMetaSpan[] {
	const spans: CommonJsMetaSpan[] = [];
	const record = (node: StructuralAstNode, form: CommonJsMetaForm): void => {
		if (typeof node.start === "number" && typeof node.end === "number") {
			spans.push({ start: node.start, end: node.end, form });
		}
	};
	const stack: CommonJsMetaWalkItem[] = [];
	const root = asAstNode(ast);
	if (root) {
		stack.push({ node: root, thisNested: false, target: false, inPattern: false, deleted: false, inType: false });
	}
	while (stack.length > 0) {
		const item = stack.pop();
		if (!item) continue;
		const { node } = item;
		if (!item.inType) {
			if (node.type === "UnaryExpression" && node.operator === "!" && isImportMetaMain(asAstNode(node.argument))) {
				record(node, "notMain");
				continue;
			}
			if (!item.target && !item.deleted && isImportMetaMain(node)) {
				record(node, "main");
				continue;
			}
			if (isImportMeta(node)) {
				if (!item.target) record(node, "meta");
				continue;
			}
			if (node.type === "ThisExpression") {
				if (!item.thisNested) record(node, "this");
				continue;
			}
		}
		for (const key in node) {
			if (isAstMetadataKey(key)) continue;
			const value = node[key];
			if (typeof value !== "object" || value === null) continue;
			const inPattern = isPatternChild(node, key, item.inPattern);
			const child = {
				thisNested: item.thisNested || bindsOwnThis(node, key),
				target: isWriteTargetChild(node, key, item.target, inPattern),
				inPattern,
				deleted: node.type === "UnaryExpression" && node.operator === "delete" && key === "argument",
				inType: item.inType || node.type === "TSTypeQuery",
			};
			if (Array.isArray(value)) {
				for (const element of value) {
					const childNode = asAstNode(element);
					if (childNode) stack.push({ node: childNode, ...child });
				}
			} else {
				const childNode = asAstNode(value);
				if (childNode) stack.push({ node: childNode, ...child });
			}
		}
	}
	return spans;
}

/** Original-source edits for CJS metadata, lexical this, and an already wrapped Bun bundle. */
function commonJsMetaEdits({
	commonJsMetaSpans,
	kindFacts,
}: Pick<ExtensionSourceAnalysis, "commonJsMetaSpans" | "kindFacts">): SourceEdit[] {
	const edits: SourceEdit[] = commonJsMetaSpans.map(({ start, end, form }) => ({
		start,
		end,
		text: COMMONJS_META_TEXT[form],
	}));
	if (kindFacts.commonJsWrapper) {
		edits.push(
			...wrapEdits(kindFacts.commonJsWrapper, "(", ").call(this, exports, require, module, __filename, __dirname)"),
		);
	}
	return edits;
}

/** `node:module` or its unprefixed name. */
function isNodeModuleName(value: unknown): boolean {
	return value === "node:module" || value === "module";
}

function isNodeModuleSpecifier(node: StructuralAstNode | null): boolean {
	return node?.type === "StringLiteral" && isNodeModuleName(node.value);
}

/**
 * The function a call invokes and the first argument it passes it: `f(x)`,
 * `f.call(thisArg, x)` or `f.apply(thisArg, [x])`, each in its optional-chain
 * form too.
 */
function invokedWith(call: StructuralAstNode): {
	readonly invoked: StructuralAstNode | null;
	readonly argument: StructuralAstNode | null;
} {
	const callee = asAstNode(call.callee);
	const method = callee && isMemberNode(callee) ? staticMemberPropertyName(callee) : null;
	if (method === "call") return { invoked: asAstNode(callee?.object), argument: nodeArgument(call, 1) };
	if (method === "apply") {
		const list = nodeArgument(call, 1);
		const first = list?.type === "ArrayExpression" ? nodeArray(list, "elements")?.[0] : null;
		return { invoked: asAstNode(callee?.object), argument: asAstNode(first) };
	}
	return { invoked: callee, argument: nodeArgument(call, 0) };
}

/** A call or `new` over one argument, as `fileURLToPath(import.meta.url)` is: that argument; else the node. */
function callArgumentOrSelf(node: StructuralAstNode | null): StructuralAstNode | null {
	return node?.type === "CallExpression" || node?.type === "NewExpression" ? nodeArgument(node, 0) : node;
}

/**
 * Whether a call is a direct `eval`: `eval(…)`, parenthesized too or behind a
 * TypeScript wrapper that erases (`(eval as Function)(…)`), whatever binding
 * the name resolves to, since a call through a local `eval` that holds the
 * global one is direct as well. Its code runs in the caller's scope, so it can
 * call any `require` function that the scope holds, with any specifier.
 * `eval?.(…)`, `(0, eval)(…)` and `new Function` run their code in the global
 * scope, where Bun gives no `require`: a `require` reaches that code only when
 * the file passes it in or stores it there, which the analysis sees.
 */
function isDirectEval(call: StructuralAstNode): boolean {
	if (call.type !== "CallExpression") return false;
	return isIdentifier(erasedValue(asAstNode(call.callee)), "eval");
}

/**
 * The namespace object of another file, which a namespace import binds. No
 * export name spells it: a module can export a binding as `"*"`.
 */
const NAMESPACE_OBJECT = Symbol("namespaceObject");

/** An import of another file: its specifier, and the export it takes. */
interface ImportedName {
	readonly source: string;
	readonly name: string;
}

/** What an import of another file binds: one of its exports, or its {@link NAMESPACE_OBJECT}. */
type ImportBinding = ImportedName | { readonly source: string; readonly name: typeof NAMESPACE_OBJECT };

/**
 * What the analysis knows a value of a source file to be, as it follows a
 * `require` function to where it comes from: the `node:module` module object
 * (`module`), its `createRequire`, a `require` function that resolves from the
 * file itself (`require`: the CommonJS wrapper's, `module.require`, Bun's
 * `import.meta.require` and `require` global, or what `createRequire` returns
 * for the file's own location), one that resolves from another base
 * (`foreignRequire`), or the file's own location (`location`).
 */
type RequireSource =
	| "module"
	| "createRequire"
	| "require"
	| "foreignRequire"
	| "location"
	| "process"
	| "builtinGetter";

/** A value written to a binding, evaluated in `scope`; with `member`, the binding takes that member of it. */
interface BindingWrite {
	readonly value: StructuralAstNode;
	readonly scope: BindingScope;
	readonly member?: "createRequire" | "getBuiltinModule";
}

/** What the analysis knows of one binding: one name declared in one scope. */
interface BindingSource {
	/** What an import of a supported builtin binds; nothing writes an import. */
	imported?: RequireSource;
	/** The import of another file that binds it. */
	importedFrom?: ImportBinding;
	/** Declared by a variable declaration, so {@link writes} are all its values. */
	declared: boolean;
	readonly writes: BindingWrite[];
	/** Written in a way the analysis does not follow: `+=`, `++`, destructuring, a loop. */
	opaque: boolean;
	/** What every write agrees the binding is, once computed; null when they disagree or one is unknown. */
	resolved?: RequireSource | null;
	/** The import that every transparent alias write agrees on. */
	aliasOf?: ImportBinding | null;
}

/**
 * Follows the `require` functions of one source file to where they come from,
 * over the scopes of one walk with names ({@link collectScopedAstNodes}). An
 * identifier means what its declaration says: an import of `node:module`, or a
 * variable that its initialiser and every assignment agree on. A parameter, a
 * function declaration, or a variable that one write leaves unknown means
 * nothing, so a local function named `require` or `createRequire` is never
 * taken for Node's. An erased TypeScript wrapper ({@link isErasedValueWrapper})
 * means what it wraps. It reads the file as Babel binds it, where an ambient
 * `declare var require` or a type-only import shadows the global, or, at run
 * time, as Bun runs it, where TypeScript has erased both.
 */
class RequireSources {
	readonly #bindings = new Map<BindingScope, Map<string, BindingSource>>();
	readonly #atRunTime: boolean;

	constructor(atRunTime: boolean) {
		this.#atRunTime = atRunTime;
	}

	/** Record what a selected declaration or write ({@link isSpecifierAnalysisNode}) gives its bindings. */
	declare(node: StructuralAstNode, scope: BindingScope): void {
		if (this.#atRunTime && !declaresValue(node)) return;
		switch (node.type) {
			case "ImportDeclaration": {
				const source = asAstNode(node.source);
				if (source?.type !== "StringLiteral" || typeof source.value !== "string") return;
				// A native asset import binds the file's value, never a function of it.
				if (declarationAssetType(node) !== undefined) return;
				const fromNodeModule = isNodeModuleSpecifier(source);
				for (const value of nodeArray(node, "specifiers") ?? []) {
					const specifier = asAstNode(value);
					const local = asAstNode(specifier?.local);
					if (!specifier || (this.#atRunTime && !declaresValue(specifier))) continue;
					if (local?.type !== "Identifier" || typeof local.name !== "string") continue;
					const name =
						specifier?.type === "ImportNamespaceSpecifier"
							? NAMESPACE_OBJECT
							: specifier?.type === "ImportDefaultSpecifier"
								? "default"
								: moduleExportName(asAstNode(specifier?.imported));
					if (name === null) continue;
					if ((source.value === "node:process" || source.value === "process") && name === "default") {
						this.#binding(scope, local.name).imported = "process";
					} else if (!fromNodeModule) {
						this.#binding(scope, local.name).importedFrom = { source: source.value, name };
					} else if (name === NAMESPACE_OBJECT || name === "default") {
						// A default import of `node:module` is the module object, as a namespace import is.
						this.#binding(scope, local.name).imported = "module";
					} else if (name === "createRequire") {
						this.#binding(scope, local.name).imported = "createRequire";
					}
				}
				return;
			}
			case "TSImportEqualsDeclaration": {
				// `import nodeModule = require("node:module")`
				const id = asAstNode(node.id);
				const reference = asAstNode(node.moduleReference);
				if (
					id?.type === "Identifier" &&
					typeof id.name === "string" &&
					reference?.type === "TSExternalModuleReference" &&
					isNodeModuleSpecifier(asAstNode(reference.expression))
				) {
					this.#binding(scope, id.name).imported = "module";
				}
				return;
			}
			case "VariableDeclaration": {
				const target = node.kind === "var" ? nearestVarScope(scope) : scope;
				for (const value of nodeArray(node, "declarations") ?? []) {
					const declarator = asAstNode(value);
					const id = asAstNode(declarator?.id);
					const init = asAstNode(declarator?.init);
					if (id?.type === "Identifier" && typeof id.name === "string") {
						const binding = this.#binding(target, id.name);
						binding.declared = true;
						if (init) binding.writes.push({ value: init, scope });
					} else if (id) {
						this.#destructure(id, init, scope, target);
					}
				}
				return;
			}
			case "AssignmentExpression": {
				const left = asAstNode(node.left);
				const right = asAstNode(node.right);
				if (node.operator === "=" && left?.type === "Identifier" && typeof left.name === "string" && right) {
					const bindingScope = this.#scopeOf(scope, left.name);
					if (bindingScope) this.#binding(bindingScope, left.name).writes.push({ value: right, scope });
				} else {
					this.#makeOpaque(left, scope);
				}
				return;
			}
			case "UpdateExpression":
				this.#makeOpaque(asAstNode(node.argument), scope);
				return;
			case "ForInStatement":
			case "ForOfStatement": {
				// The loop writes each key or element to its left side.
				const left = asAstNode(node.left);
				if (left?.type !== "VariableDeclaration") {
					this.#makeOpaque(left, scope);
					return;
				}
				const target = left.kind === "var" ? nearestVarScope(scope) : scope;
				for (const value of nodeArray(left, "declarations") ?? []) {
					forEachPatternName(asAstNode(value)?.id, name => {
						this.#binding(target, name).opaque = true;
					});
				}
				return;
			}
		}
	}

	/** What `node`, evaluated in `scope`, is; null when the analysis cannot tell. */
	of(node: StructuralAstNode | null, scope: BindingScope): RequireSource | null {
		if (node && isErasedValueWrapper(node.type)) return this.of(asAstNode(node.expression), scope);
		switch (node?.type) {
			case "Identifier": {
				if (typeof node.name !== "string") return null;
				const bindingScope = this.#scopeOf(scope, node.name);
				if (bindingScope) {
					const binding = this.#bindings.get(bindingScope)?.get(node.name);
					return binding ? this.#sourceOf(binding) : null;
				}
				// Bun supplies these globals only where the original source reads them.
				return node.name === "require"
					? "require"
					: node.name === "__filename"
						? "location"
						: node.name === "process"
							? "process"
							: null;
			}
			case "MemberExpression":
			case "OptionalMemberExpression": {
				const object = erasedValue(asAstNode(node.object));
				const name = staticMemberPropertyName(node);
				if (name === "process" && isIdentifier(object, "globalThis") && !this.#scopeOf(scope, "globalThis")) {
					return "process";
				}
				if (
					this.of(object, scope) === "process" &&
					(name === "getBuiltinModule" || (node.computed === true && name === null))
				) {
					return "builtinGetter";
				}
				if (isImportMeta(object)) {
					// `url`, `filename` and Bun's `path` are the module's own location;
					// Bun's `import.meta.require` resolves from it.
					return name === "url" || name === "filename" || name === "path"
						? "location"
						: name === "require"
							? "require"
							: null;
				}
				if (name === "require") {
					// The CommonJS wrapper's `module.require`.
					return isIdentifier(object, "module") && !this.#scopeOf(scope, "module") ? "require" : null;
				}
				// The default export of `node:module`, and its `Module`, are the module object.
				if (name === "default" || name === "Module") return this.of(object, scope) === "module" ? "module" : null;
				return name === "createRequire" && this.of(object, scope) === "module" ? "createRequire" : null;
			}
			case "CallExpression":
			case "OptionalCallExpression": {
				const { invoked, argument } = invokedWith(node);
				const callee = this.of(invoked, scope);
				if (callee === "builtinGetter" && isNodeModuleSpecifier(argument)) return "module";
				if (callee === "createRequire") return this.isOwnBase(argument, scope) ? "require" : "foreignRequire";
				return (callee === "require" || callee === "foreignRequire") && isNodeModuleSpecifier(argument)
					? "module"
					: null;
			}
			case "AwaitExpression": {
				// `await import("node:module")`
				const argument = asAstNode(node.argument);
				const specifier =
					argument?.type === "ImportExpression"
						? asAstNode(argument.source)
						: argument?.type === "CallExpression" && asAstNode(argument.callee)?.type === "Import"
							? nodeArgument(argument, 0)
							: null;
				return isNodeModuleSpecifier(specifier) ? "module" : null;
			}
			default:
				return null;
		}
	}

	/**
	 * Whether a `createRequire` base is the file itself: its own location
	 * (`import.meta.url`, `import.meta.filename`, Bun's `import.meta.path`, a
	 * global `__filename`, or a variable that holds one), or one call or `new`
	 * over it (`fileURLToPath(import.meta.url)`, `new URL(import.meta.url)`).
	 */
	isOwnBase(node: StructuralAstNode | null, scope: BindingScope): boolean {
		return this.of(callArgumentOrSelf(node), scope) === "location";
	}

	/**
	 * The names that can hold a `require` function, `node:module`'s
	 * `createRequire` or `node:module` itself: the global `require`, and each
	 * binding the analysis follows to one.
	 */
	followedNames(): Set<string> {
		const names = new Set(["require"]);
		for (const scopeBindings of this.#bindings.values()) {
			for (const [name, binding] of scopeBindings) {
				const source = this.#sourceOf(binding);
				if (source !== null && source !== "location" && source !== "process" && source !== "builtinGetter") {
					names.add(name);
				}
			}
		}
		return names;
	}

	/**
	 * The import of another file that a called function comes from: an imported
	 * name (a default import takes `default`), or a member of a namespace import;
	 * never a namespace object itself.
	 */
	importOf(node: StructuralAstNode | null, scope: BindingScope): ImportedName | null {
		const imported = this.#importedFrom(node, scope);
		return imported && imported.name !== NAMESPACE_OBJECT ? imported : null;
	}

	#importedFrom(node: StructuralAstNode | null, scope: BindingScope): ImportBinding | undefined {
		if (node && isErasedValueWrapper(node.type)) return this.#importedFrom(asAstNode(node.expression), scope);
		if (node && isMemberNode(node)) {
			const name = staticMemberPropertyName(node);
			const namespace = this.#importedFrom(asAstNode(node.object), scope);
			return name !== null && namespace?.name === NAMESPACE_OBJECT ? { source: namespace.source, name } : undefined;
		}
		if (node?.type !== "Identifier" || typeof node.name !== "string") return undefined;
		const bindingScope = this.#scopeOf(scope, node.name);
		const binding = bindingScope ? this.#bindings.get(bindingScope)?.get(node.name) : undefined;
		if (!binding) return undefined;
		if (binding.importedFrom) return binding.importedFrom;
		if (!binding.declared || binding.opaque || binding.writes.length === 0) return undefined;
		if (binding.aliasOf !== undefined) return binding.aliasOf ?? undefined;
		binding.aliasOf = null;
		let agreed: ImportBinding | undefined;
		for (const write of binding.writes) {
			const imported = write.member ? undefined : this.#importedFrom(write.value, write.scope);
			if (!imported || (agreed && (agreed.source !== imported.source || agreed.name !== imported.name))) {
				return undefined;
			}
			agreed = imported;
		}
		binding.aliasOf = agreed ?? null;
		return agreed;
	}

	/** The scope whose declaration of `name` an identifier in `scope` refers to, in this reading. */
	#scopeOf(scope: BindingScope, name: string): BindingScope | null {
		return bindingScopeOf(scope, name, this.#atRunTime ? "valueNames" : "names");
	}

	#binding(scope: BindingScope, name: string): BindingSource {
		let scopeBindings = this.#bindings.get(scope);
		if (!scopeBindings) {
			scopeBindings = new Map();
			this.#bindings.set(scope, scopeBindings);
		}
		let binding = scopeBindings.get(name);
		if (!binding) {
			binding = { declared: false, writes: [], opaque: false };
			scopeBindings.set(name, binding);
		}
		return binding;
	}

	#makeOpaque(pattern: StructuralAstNode | null, scope: BindingScope): void {
		forEachPatternName(pattern, name => {
			const bindingScope = this.#scopeOf(scope, name);
			if (bindingScope) this.#binding(bindingScope, name).opaque = true;
		});
	}

	/**
	 * A destructuring declaration: `{ createRequire }` or `{ createRequire: name }`
	 * takes that member of the initialiser; every other name it declares is opaque.
	 */
	#destructure(
		pattern: StructuralAstNode,
		init: StructuralAstNode | null,
		scope: BindingScope,
		target: BindingScope,
	): void {
		const properties = pattern.type === "ObjectPattern" ? nodeArray(pattern, "properties") : null;
		for (const value of properties ?? [pattern]) {
			const property = asAstNode(value);
			const binds = property?.type === "ObjectProperty" ? asAstNode(property.value) : property;
			const key = property?.type === "ObjectProperty" && property.computed !== true ? asAstNode(property.key) : null;
			const local = binds?.type === "AssignmentPattern" ? asAstNode(binds.left) : binds;
			const member = moduleExportName(key);
			if (
				init &&
				(member === "createRequire" || member === "getBuiltinModule") &&
				local?.type === "Identifier" &&
				typeof local.name === "string"
			) {
				const binding = this.#binding(target, local.name);
				binding.declared = true;
				binding.writes.push({ value: init, scope, member });
			} else {
				forEachPatternName(binds, name => {
					this.#binding(target, name).opaque = true;
				});
			}
		}
	}

	#sourceOf(binding: BindingSource): RequireSource | null {
		if (binding.imported) return binding.imported;
		if (!binding.declared || binding.opaque || binding.writes.length === 0) return null;
		if (binding.resolved !== undefined) return binding.resolved;
		// A write that leads back to this binding reads it as unknown.
		binding.resolved = null;
		let agreed = this.#written(binding.writes[0]);
		for (let index = 1; agreed !== null && index < binding.writes.length; index++) {
			if (this.#written(binding.writes[index]) !== agreed) agreed = null;
		}
		binding.resolved = agreed;
		return agreed;
	}

	#written({ value, scope, member }: BindingWrite): RequireSource | null {
		const source = this.of(value, scope);
		if (member === "createRequire") return source === "module" ? "createRequire" : null;
		if (member === "getBuiltinModule") return source === "process" ? "builtinGetter" : null;
		if (source) return source;
		// A location alias may wrap the location itself in one call, but a
		// chain of aliases does not stretch that one-call allowance.
		const location = callArgumentOrSelf(value);
		const isLocation =
			location?.type === "Identifier"
				? location.name === "__filename" && !this.#scopeOf(scope, "__filename")
				: this.of(location, scope) === "location";
		return isLocation ? "location" : null;
	}
}

/** A call with a literal specifier through a function that the module imports from another file. */
interface ImportedCallReference extends ImportedName {
	readonly specifier: string;
	readonly start: number;
	readonly end: number;
}

/** A name the module exports from another file: `export { imported as name } from "source"`, or an imported name it exports. */
interface ReexportReference {
	readonly name: string;
	readonly source: string;
	readonly imported: string;
}

/** The name an import or export specifier spells: an identifier, or a string literal (`"a-b"`). */
function moduleExportName(node: StructuralAstNode | null): string | null {
	if (node?.type === "Identifier" && typeof node.name === "string") return node.name;
	return node?.type === "StringLiteral" && typeof node.value === "string" ? node.value : null;
}

/** A specifier the host serves itself: a legacy `@(scope)/pi-*` package, or TypeBox. */
function isHostServedSpecifier(specifier: string): boolean {
	return remapLegacyPiSpecifier(specifier) !== null || TYPEBOX_SPECIFIER_FILTER.test(specifier);
}

/** An import specifier that can name a graph file: relative, absolute, `file:`, `#imports`, or a package the host does not serve. */
function isGraphFileSpecifier(specifier: string): boolean {
	return (
		(specifier.startsWith(".") ||
			specifier.startsWith("#") ||
			isAbsoluteOrFileUrlSpecifier(specifier) ||
			isBareExtensionDependencySpecifier(specifier)) &&
		!isHostServedSpecifier(specifier)
	);
}

/**
 * A value of `node:module`'s `createRequire`, or of `node:module` itself, that
 * leaves the module's own calls (passed, stored where the analysis does not
 * follow it, returned or exported), which a tagged rewrite binds to its load
 * ({@link bindFactories}).
 */
interface FactoryValueSpan extends SourceSpan {
	readonly factory: "createRequire" | "module";
	/** The value of a shorthand property (`{ createRequire }`), whose key the rewrite must keep. */
	readonly shorthand: boolean;
}

/**
 * The callee of a call of `node:module`'s `createRequire`, which a rewrite
 * binds ({@link bindFactories}), and whether the call's base is another file
 * than the module itself ({@link RequireSources.isOwnBase}).
 */
interface CreateRequireCallee extends SourceSpan {
	readonly foreignBase: boolean;
}

interface ExtensionSourceReferences {
	readonly references: readonly ExtensionSpecifierReference[];
	/** The callee of each call of `node:module`'s `createRequire`, whatever its base. */
	readonly createRequireCallees: readonly CreateRequireCallee[];
	readonly factoryValues: readonly FactoryValueSpan[];
	/** The names the module exports a `require` function under that resolves from the module itself. */
	readonly exportedRequires: readonly string[];
	/** Runtime-routed imports preserve options without adding computed discovery edges. */
	readonly computedImports: readonly ComputedImportSpans[];
	/** Calls through the listed process builtin getter acquisitions. */
	readonly builtinGetterCalls: readonly SourceSpan[];
	/** Each name the module exports from another graph file. */
	readonly reexports: readonly ReexportReference[];
	/** The specifier of each `export * from` of another graph file. */
	readonly starReexports: readonly string[];
	/** With a star re-export, every other name the module exports itself, which no `export *` overrides. */
	readonly localExports: readonly string[];
	/**
	 * Each call with a literal specifier through an imported name or namespace
	 * member of another file: a `require()` when that file exports the name as
	 * a graph file's own `require` ({@link resolveImportedRequires}).
	 */
	readonly importedCalls: readonly ImportedCallReference[];
	/**
	 * Each legacy `@(scope)/pi-*` specifier that a call through a `createRequire`
	 * of another base, called at once or stored, names as a literal. It adds no
	 * edge and no pin: the walk only loads its host module
	 * ({@link primeLegacyPiRequire}), so that the call finds the module in a
	 * bundled omp, where it is served only once loaded ({@link graphRequireCall}).
	 */
	readonly hostRequires: readonly string[];
	/**
	 * A `require` function of the module, or an object that carries one
	 * (`import.meta`, the CommonJS wrapper's `module` and `arguments`,
	 * `node:module`, its `createRequire`), reaches code that the analysis does
	 * not follow: a call it records no specifier for (`(0, require)(…)`, a
	 * specifier that is not a literal, a `createRequire` of another base), a
	 * value it stores, passes, returns or exports, a re-export of `node:module`,
	 * an `import("node:module")`, or a direct `eval` ({@link isDirectEval}),
	 * whose code can call any of them. It preserves the whole-graph tag
	 * policy; ownership itself applies to every context key.
	 */
	readonly escapesRequire: boolean;
	/**
	 * The original source holds an `import.meta` anywhere: read, written,
	 * unused, unreachable or in code that a transform erases. Bun gives such a
	 * file ES module syntax, and its CommonJS wrapper a sixth parameter,
	 * `$Bun_import_meta`, whatever later folding or removal leaves of it.
	 */
	readonly hasImportMeta: boolean;
	/**
	 * With {@link hasImportMeta}, what a CommonJS body spells in place of each
	 * original form ({@link collectCommonJsMetaSpans}).
	 */
	readonly commonJsMetaSpans: readonly CommonJsMetaSpan[];
	/**
	 * The module's directive prologue holds `"use strict"`, spelled without an
	 * escape. A transform of a CommonJS body drops the prologue, so the
	 * transformed body states it again ({@link prepareGraphCommonJsDefinition}).
	 */
	readonly strictDirective: boolean;
	/** The source holds a JSX element or fragment, which a JavaScript CommonJS body runs only transformed. */
	readonly hasJsx: boolean;
}

/**
 * The specifiers of a source file: each import, and each `require()` through a
 * function that {@link RequireSources} follows to the file itself (whatever
 * the local name holding it, called directly or with `.call`/`.apply`), but
 * none through a `createRequire` of another base, whose targets resolve from
 * that base at run time ({@link bindGraphCreateRequire}), except the legacy
 * host packages such a call names, whose modules the walk loads; every
 * `createRequire` call, and whether its base is another file; the names the
 * file exports its own `require` under, and those it exports from another
 * file; the calls through functions it imports, which may be another file's;
 * and whether one of its `require` functions leaves the analysis.
 */
function collectExtensionSpecifierReferences(ast: ParseResult): ExtensionSourceReferences {
	const references: ExtensionSpecifierReference[] = [];
	const createRequireCallees: CreateRequireCallee[] = [];
	const exportedRequires: string[] = [];
	const reexports: ReexportReference[] = [];
	const starReexports: string[] = [];
	const localExports: string[] = [];
	const importedCalls: ImportedCallReference[] = [];
	const computedImports: ComputedImportSpans[] = [];
	const builtinGetterCalls: SourceSpan[] = [];
	const hostRequires: string[] = [];
	let exportsForeignRequire = false;
	// The module re-exports `node:module`, or imports it with `import()`: its
	// `createRequire` reaches code the analysis does not follow.
	let leavesNodeModule = false;
	// The function each recorded `require()` invokes: those calls leave no `require` unfollowed.
	const recordedCallees = new Set<StructuralAstNode>();
	// The local name of each specifier of an `export … from`, which names an
	// export of that other module, not a binding of this one.
	const reexportedLocals = new Set<StructuralAstNode>();
	const record = (
		kind: ExtensionSpecifierReference["kind"],
		literal: unknown,
		assetType?: string,
		runtimeImport?: RuntimeImportSpans,
		dynamic?: true,
	): boolean => {
		const node = asAstNode(literal);
		if (
			node?.type === "StringLiteral" &&
			typeof node.value === "string" &&
			typeof node.start === "number" &&
			typeof node.end === "number"
		) {
			references.push({
				kind,
				specifier: node.value,
				start: node.start,
				end: node.end,
				...(assetType === undefined ? {} : { assetType }),
				...(runtimeImport ? { runtimeImport } : {}),
				...(dynamic ? { dynamic } : {}),
			});
			return true;
		}
		return false;
	};
	// An `import()`: literal options fix its mode; options that only run time
	// reads leave a code reference of a file, whose mode the call chooses.
	const recordImportCall = (
		call: StructuralAstNode,
		source: StructuralAstNode | null,
		options: StructuralAstNode | null,
	): void => {
		if (
			source &&
			(source.type !== "StringLiteral" || (options !== null && isNodeModuleSpecifier(source))) &&
			typeof call.start === "number" &&
			typeof call.end === "number" &&
			typeof source.start === "number" &&
			typeof source.end === "number" &&
			(!options ||
				(options.type !== "SpreadElement" && typeof options.start === "number" && typeof options.end === "number"))
		) {
			computedImports.push({
				call: { start: call.start, end: call.end },
				source: { start: source.start, end: source.end },
				options: options ? { start: options.start as number, end: options.end as number } : null,
			});
			return;
		}
		const type = options ? literalImportType(options) : undefined;
		if (type !== null) {
			record("import", source, nativeAssetType(type, source), undefined, true);
			return;
		}
		const namesFile =
			source?.type === "StringLiteral" && typeof source.value === "string" && !isBuiltinSpecifier(source.value);
		const spans =
			namesFile &&
			options !== null &&
			options.type !== "SpreadElement" &&
			typeof call.start === "number" &&
			typeof call.end === "number" &&
			typeof options.start === "number" &&
			typeof options.end === "number"
				? { call: { start: call.start, end: call.end }, options: { start: options.start, end: options.end } }
				: undefined;
		record("import", source, undefined, spans, true);
	};
	const nodes = collectScopedAstNodes(ast, isSpecifierAnalysisNode, true);
	// Discovery and the rewrite read the file as Babel binds it: an ambient
	// `declare var require` or a type-only import shadows the global, so a call
	// through it is not recorded. What runs reads it as Bun runs it, where both
	// are erased: the forwarder for the module's own `require`, and the escape
	// pass, for which a use of such a `require` is a use of Bun's.
	const requireSources = new RequireSources(false);
	const runtimeSources = new RequireSources(true);
	for (const { node, scope } of nodes) {
		requireSources.declare(node, scope);
		runtimeSources.declare(node, scope);
	}
	for (const { node, scope } of nodes) {
		switch (node.type) {
			case "ExportNamedDeclaration": {
				// A native asset re-export exports the file's value, never a `require` of it.
				const assetType = declarationAssetType(node);
				record("import", node.source, assetType);
				const from = asAstNode(node.source);
				if (isNodeModuleSpecifier(from)) leavesNodeModule = true;
				if (from?.type === "StringLiteral" && typeof from.value === "string") {
					// `export { imported as name } from "source"`; `export * as name from` names its own.
					for (const value of nodeArray(node, "specifiers") ?? []) {
						const specifier = asAstNode(value);
						const local = asAstNode(specifier?.local);
						if (local) reexportedLocals.add(local);
						const name = moduleExportName(asAstNode(specifier?.exported));
						const imported = moduleExportName(local);
						if (name === null) continue;
						if (
							specifier?.type === "ExportSpecifier" &&
							imported !== null &&
							assetType === undefined &&
							isGraphFileSpecifier(from.value)
						) {
							reexports.push({ name, source: from.value, imported });
						} else {
							localExports.push(name);
						}
					}
					break;
				}
				// The module's own exports: a name bound to a `require` that resolves
				// from the module, a name it imported from another file, or another.
				const declaration = asAstNode(node.declaration);
				if (declaration?.type === "VariableDeclaration") {
					for (const value of nodeArray(declaration, "declarations") ?? []) {
						const id = asAstNode(asAstNode(value)?.id);
						const idSource = id?.type === "Identifier" ? requireSources.of(id, scope) : null;
						if (idSource === "require" && typeof id?.name === "string") {
							exportedRequires.push(id.name);
						} else {
							// A `require` of another base leaves the analysis with the export.
							if (idSource === "foreignRequire") exportsForeignRequire = true;
							forEachPatternName(id, name => localExports.push(name));
						}
					}
				} else {
					const id = asAstNode(declaration?.id);
					if (id?.type === "Identifier" && typeof id.name === "string") localExports.push(id.name);
				}
				for (const value of nodeArray(node, "specifiers") ?? []) {
					const specifier = asAstNode(value);
					const name = moduleExportName(asAstNode(specifier?.exported));
					const local = asAstNode(specifier?.local);
					if (specifier?.type !== "ExportSpecifier" || name === null) continue;
					const imported = requireSources.importOf(local, scope);
					if (requireSources.of(local, scope) === "require") {
						exportedRequires.push(name);
					} else if (imported && isGraphFileSpecifier(imported.source)) {
						reexports.push({ name, source: imported.source, imported: imported.name });
					} else {
						localExports.push(name);
					}
				}
				break;
			}
			case "ExportDefaultDeclaration": {
				const declaration = asAstNode(node.declaration);
				const imported = requireSources.importOf(declaration, scope);
				if (requireSources.of(declaration, scope) === "require") {
					exportedRequires.push("default");
				} else if (imported && isGraphFileSpecifier(imported.source)) {
					reexports.push({ name: "default", source: imported.source, imported: imported.name });
				}
				break;
			}
			case "ExportAllDeclaration": {
				const assetType = declarationAssetType(node);
				record("import", node.source, assetType);
				const from = asAstNode(node.source);
				if (isNodeModuleSpecifier(from)) leavesNodeModule = true;
				const name = moduleExportName(asAstNode(node.exported));
				if (name !== null) {
					localExports.push(name);
				} else if (
					assetType === undefined &&
					from?.type === "StringLiteral" &&
					typeof from.value === "string" &&
					isGraphFileSpecifier(from.value)
				) {
					starReexports.push(from.value);
				}
				break;
			}
			case "ImportDeclaration":
				record("import", node.source, declarationAssetType(node));
				break;
			case "ImportExpression":
				// `import.source()` and `import.defer()` take no import attributes.
				if (node.phase) record("import", node.source, undefined, undefined, true);
				else recordImportCall(node, asAstNode(node.source), asAstNode(node.options));
				if (isNodeModuleSpecifier(asAstNode(node.source))) leavesNodeModule = true;
				break;
			case "TSImportEqualsDeclaration": {
				const moduleReference = asAstNode(node.moduleReference);
				if (moduleReference?.type === "TSExternalModuleReference") {
					record("require", moduleReference.expression);
				}
				break;
			}
			case "CallExpression":
			case "OptionalCallExpression": {
				if (asAstNode(node.callee)?.type === "Import") {
					recordImportCall(node, nodeArgument(node, 0), nodeArgument(node, 1));
					if (isNodeModuleSpecifier(nodeArgument(node, 0))) leavesNodeModule = true;
					break;
				}
				const { invoked, argument } = invokedWith(node);
				const invokedSource = requireSources.of(invoked, scope);
				if (invokedSource === "require") {
					if (record("require", argument) && invoked) recordedCallees.add(invoked);
				} else if (invokedSource === "foreignRequire") {
					// A call through a `require` of another base adds no edge and
					// leaves the analysis; only a legacy host package it names is kept,
					// for the walk to load its module.
					if (
						argument?.type === "StringLiteral" &&
						typeof argument.value === "string" &&
						remapLegacyPiSpecifier(argument.value) !== null
					) {
						hostRequires.push(argument.value);
					}
				} else if (invokedSource === "createRequire") {
					// Whatever its base: a rewrite binds the `require` it returns, a
					// tagged one to its load ({@link bindFactories}).
					if (invoked && typeof invoked.start === "number" && typeof invoked.end === "number") {
						createRequireCallees.push({
							start: invoked.start,
							end: invoked.end,
							foreignBase: !requireSources.isOwnBase(argument, scope),
						});
						recordedCallees.add(invoked);
					}
				} else if (
					argument?.type === "StringLiteral" &&
					typeof argument.value === "string" &&
					typeof argument.start === "number" &&
					typeof argument.end === "number"
				) {
					// A function of another graph file, which the host serves none of.
					const imported = requireSources.importOf(invoked, scope);
					if (imported && isGraphFileSpecifier(imported.source)) {
						importedCalls.push({
							...imported,
							specifier: argument.value,
							start: argument.start,
							end: argument.end,
						});
					}
				}
				break;
			}
		}
	}
	const followedNames = runtimeSources.followedNames();
	const factoryValues: FactoryValueSpan[] = [];
	let escapesRequire = exportedRequires.length > 0 || exportsForeignRequire || leavesNodeModule;
	for (const scoped of nodes) {
		const { node, scope, parent, parentKey } = scoped;
		switch (node.type) {
			case "MetaProperty":
				// `import.meta` carries `import.meta.require`.
				if (isImportMeta(node) && !isOnlyInspected(parent, parentKey)) escapesRequire = true;
				continue;
			case "Identifier": {
				if (typeof node.name !== "string" || reexportedLocals.has(node)) continue;
				// The CommonJS wrapper's `module`, and its `arguments` outside every
				// function but arrows, carry its `require`.
				const isHolder =
					(node.name === "module" || (node.name === "arguments" && argumentsScopeOf(scope).parent === null)) &&
					!bindingScopeOf(scope, node.name, "valueNames");
				if ((!isHolder && !followedNames.has(node.name)) || !isValueReference(scoped)) continue;
				if (isHolder) {
					if (!isOnlyInspected(parent, parentKey)) escapesRequire = true;
					continue;
				}
				break;
			}
			case "MemberExpression":
			case "OptionalMemberExpression":
				break;
			case "CallExpression":
			case "OptionalCallExpression":
				// A direct `eval` can call any `require` function in its scope. Its
				// string is not read for specifiers: a file that only it reaches
				// stays outside the graph.
				if (
					runtimeSources.of(invokedWith(node).invoked, scope) === "builtinGetter" &&
					typeof node.start === "number" &&
					typeof node.end === "number"
				) {
					builtinGetterCalls.push({ start: node.start, end: node.end });
				}
				if (isDirectEval(node)) escapesRequire = true;
				break;
			default:
				continue;
		}
		const source = runtimeSources.of(node, scope);
		if (source === null || source === "location" || source === "process" || source === "builtinGetter") continue;
		if (recordedCallees.has(node) || isOnlyInspected(parent, parentKey)) continue;
		// A value written to a variable that the analysis follows, whose own uses it reads.
		const followedTarget =
			parent?.type === "VariableDeclarator" && parentKey === "init"
				? asAstNode(parent.id)
				: parent?.type === "AssignmentExpression" && parentKey === "right" && parent.operator === "="
					? asAstNode(parent.left)
					: null;
		if (followedTarget && runtimeSources.of(followedTarget, scope) === source) continue;
		escapesRequire = true;
		// A factory that leaves the module's own calls: a tagged rewrite binds it
		// to the load where it stands, which an export specifier's name cannot.
		if (
			(source === "createRequire" || source === "module") &&
			!isCallNode(node) &&
			parent?.type !== "ExportSpecifier" &&
			typeof node.start === "number" &&
			typeof node.end === "number"
		) {
			factoryValues.push({
				start: node.start,
				end: node.end,
				factory: source,
				shorthand: parent?.type === "ObjectProperty" && parent.shorthand === true,
			});
		}
	}
	const hasImportMeta = nodes.some(({ node }) => isImportMeta(node));
	return {
		references,
		createRequireCallees,
		factoryValues,
		exportedRequires,
		computedImports,
		builtinGetterCalls,
		reexports,
		starReexports,
		localExports: starReexports.length > 0 ? localExports : [],
		importedCalls,
		hostRequires,
		escapesRequire,
		hasImportMeta,
		commonJsMetaSpans: hasImportMeta ? collectCommonJsMetaSpans(ast) : [],
		strictDirective: ast.program.directives.some(directive => directive.value.value === "use strict"),
		hasJsx: nodes.some(({ node }) => node.type === "JSXElement" || node.type === "JSXFragment"),
	};
}

const COMMON_JS_NAMES = ["require", "exports", "module", "__filename", "__dirname"] as const;
type CommonJsName = (typeof COMMON_JS_NAMES)[number];
type KindUseRole = "read" | "typeof" | "write" | "update" | "pattern";

interface KindNameUse {
	readonly name: CommonJsName;
	readonly binding: "ambient" | "module-var" | "local" | "erased";
	readonly role: KindUseRole;
	readonly consumed: boolean;
	readonly guarded: boolean;
	readonly live: boolean;
}

interface KindImport {
	readonly typeOnly: boolean;
	readonly bare: boolean;
	readonly used: boolean;
	/** Local value names, including a possible classic JSX factory or fragment. */
	readonly names: readonly string[];
}

/** Original syntax only. No package, reach, environment or compiler-setting verdict is cached here. */
interface ExtensionKindFacts {
	readonly esExport: boolean;
	readonly commonJsExport: boolean;
	readonly commonJsImport: boolean;
	readonly importDeclaration: boolean;
	readonly imports: readonly KindImport[];
	readonly dynamicImport: boolean;
	readonly importMeta: boolean;
	readonly topLevelAwait: boolean;
	readonly topLevelThis: boolean;
	readonly withStatement: boolean;
	readonly topLevelReturn: boolean;
	readonly strictDirective: boolean;
	readonly hasJsx: boolean;
	/** Bun's pre-parser empty-file shortcut, not general JavaScript whitespace. */
	readonly nativeEmpty: boolean;
	readonly moduleShadows: readonly string[];
	readonly ambientUses: readonly KindNameUse[];
	readonly deadMarker: boolean;
	readonly namedCommonJsExports: boolean;
	readonly deoptimizedCommonJsExports: boolean;
	readonly shebang: boolean;
	readonly pragma: "none" | "bun" | "commonjs";
	/** The original function expression of a pre-wrapped CommonJS bundle. */
	readonly commonJsWrapper: SourceSpan | null;
	/**
	 * The verbatim text of each comment that holds `@jsx`, in source order: the
	 * comments in which Bun's JSX transform looks for its pragmas.
	 */
	readonly jsxComments: readonly string[];
}

function isCommonJsName(name: unknown): name is CommonJsName {
	return typeof name === "string" && COMMON_JS_NAMES.some(candidate => candidate === name);
}

interface KindNodeContext {
	readonly runtime: boolean;
	readonly live: boolean;
	readonly guarded: boolean;
	readonly thisNested: boolean;
	readonly functionNested: boolean;
}

/**
 * Only the observed literal branches are dead here. In particular this does
 * not fold environment checks or discard code after a return or throw.
 */
function kindNodeContext(
	scoped: ScopedAstNode,
	nodes: ReadonlyMap<StructuralAstNode, ScopedAstNode>,
	contexts: ReadonlyMap<StructuralAstNode, KindNodeContext>,
): KindNodeContext {
	let runtime = scoped.node.declare !== true;
	let live = true;
	let guarded = false;
	let thisNested = false;
	let functionNested = false;
	for (let child: ScopedAstNode | undefined = scoped; child?.parent; child = nodes.get(child.parent)) {
		const parent = child.parent;
		const key = child.parentKey;
		if (
			parent.declare === true ||
			key === "typeAnnotation" ||
			key === "typeParameters" ||
			key === "typeArguments" ||
			key === "returnType" ||
			key === "implements" ||
			(parent.type.startsWith("TS") &&
				!(isErasedValueWrapper(parent.type) && key === "expression") &&
				parent.type !== "TSExportAssignment" &&
				parent.type !== "TSEnumDeclaration" &&
				parent.type !== "TSEnumMember" &&
				parent.type !== "TSModuleDeclaration" &&
				parent.type !== "TSModuleBlock" &&
				parent.type !== "TSParameterProperty" &&
				parent.type !== "TSImportEqualsDeclaration")
		) {
			runtime = false;
		}
		if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
			const test = asAstNode(parent.test);
			if (key === "consequent" && test?.type === "BooleanLiteral" && test.value === false) live = false;
			if (key !== "test" && test?.type !== "BooleanLiteral") guarded = true;
		}
		if (parent.type === "LogicalExpression" && key === "right") {
			const left = asAstNode(parent.left);
			if (parent.operator === "&&" && left?.type === "BooleanLiteral" && left.value === false) live = false;
			if (left?.type !== "BooleanLiteral") guarded = true;
		}
		if (key !== null && bindsOwnThis(parent, key)) thisNested = true;
		if (isFunctionScopeNode(parent) && key !== "key" && key !== "decorators") functionNested = true;
		const outer = contexts.get(parent);
		if (outer) {
			runtime &&= outer.runtime;
			live &&= outer.live;
			guarded ||= outer.guarded;
			thisNested ||= outer.thisNested;
			functionNested ||= outer.functionNested;
			break;
		}
	}
	return { runtime, live, guarded, thisNested, functionNested };
}

/** A kind use includes writes and assignment patterns, unlike specifier value-reference discovery. */
function kindUseRole(scoped: ScopedAstNode, nodes: ReadonlyMap<StructuralAstNode, ScopedAstNode>): KindUseRole | null {
	let child = scoped;
	while (child.parent) {
		const parent = child.parent;
		const key = child.parentKey;
		if (
			(parent.type === "ObjectProperty" && key === "value" && child.inPattern) ||
			parent.type === "ObjectPattern" ||
			parent.type === "ArrayPattern" ||
			(parent.type === "RestElement" && key === "argument") ||
			(parent.type === "AssignmentPattern" && key === "left") ||
			(isErasedValueWrapper(parent.type) && key === "expression")
		) {
			const next = nodes.get(parent);
			if (!next) return null;
			child = next;
			continue;
		}
		if (
			key === "left" &&
			(parent.type === "AssignmentExpression" ||
				parent.type === "ForInStatement" ||
				parent.type === "ForOfStatement")
		) {
			return child === scoped ? "write" : "pattern";
		}
		if (parent.type === "UpdateExpression" && key === "argument") return "update";
		if (!isValueReference(child)) return null;
		return parent.type === "UnaryExpression" && parent.operator === "typeof" ? "typeof" : "read";
	}
	return null;
}

/** Follow only value-preserving/discarding expression containers, not arbitrary execution flow. */
function kindValueIsConsumed(scoped: ScopedAstNode, nodes: ReadonlyMap<StructuralAstNode, ScopedAstNode>): boolean {
	for (let child: ScopedAstNode | undefined = scoped; child?.parent; child = nodes.get(child.parent)) {
		const parent = child.parent;
		if (parent.type === "ExpressionStatement") return false;
		if (parent.type === "UnaryExpression") {
			if (parent.operator === "void") return false;
			if (parent.operator === "typeof") continue;
			return true;
		}
		if (parent.type === "ObjectProperty" && child.parentKey === "value") continue;
		if (parent.type === "ObjectExpression") continue;
		if (isErasedValueWrapper(parent.type) && child.parentKey === "expression") continue;
		if (parent.type === "SequenceExpression") {
			if (asAstNode(nodeArray(parent, "expressions")?.at(-1)) !== child.node) return false;
			continue;
		}
		return true;
	}
	return true;
}

const NATIVE_EMPTY_SOURCE = /^[\n\r ]*$/;

/** The accepted characters are ASCII, so their character and UTF-8 byte counts agree. */
function isNativeEmptySource(source: string): boolean {
	return source.length < 33 && NATIVE_EMPTY_SOURCE.test(source);
}

/** Record a value use of `name` in `scope` under the scope that binds it, if any. */
function recordRuntimeUse(runtimeUses: Map<BindingScope, Set<string>>, scope: BindingScope, name: string): void {
	const binding = bindingScopeOf(scope, name, "valueNames");
	if (!binding) return;
	let uses = runtimeUses.get(binding);
	if (!uses) runtimeUses.set(binding, (uses = new Set()));
	uses.add(name);
}

function collectExtensionKindFacts(
	source: string,
	ast: ParseResult,
	references: ExtensionSourceReferences,
): ExtensionKindFacts {
	const scopedNodes = collectScopedAstNodes(ast, () => true, true);
	const nodes = new Map(scopedNodes.map(scoped => [scoped.node, scoped]));
	const program = scopedNodes.find(({ node }) => node.type === "Program");
	const moduleScope = program?.scope;
	const moduleVars = new Set<string>();
	const otherModuleBindings = new Set<string>();
	const runtimeUses = new Map<BindingScope, Set<string>>();
	const contexts = new Map<StructuralAstNode, KindNodeContext>();
	const contextOf = (scoped: ScopedAstNode): KindNodeContext => {
		let context = contexts.get(scoped.node);
		if (!context) {
			context = kindNodeContext(scoped, nodes, contexts);
			contexts.set(scoped.node, context);
		}
		return context;
	};
	// Distinguish the two native wrapper var merges from lexical, function,
	// class, pattern and emitted TypeScript bindings in the same scope.
	for (const scoped of scopedNodes) {
		const { node, scope } = scoped;
		if (!contextOf(scoped).runtime) continue;
		if (node.type === "VariableDeclaration") {
			const target = node.kind === "var" ? nearestVarScope(scope) : scope;
			if (target !== moduleScope) continue;
			for (const value of nodeArray(node, "declarations") ?? []) {
				const id = asAstNode(asAstNode(value)?.id);
				forEachPatternName(id, name => {
					if (node.kind === "var" && id?.type === "Identifier") moduleVars.add(name);
					else otherModuleBindings.add(name);
				});
			}
		} else if (
			(isFunctionDeclarationNode(node) || node.type === "ClassDeclaration") &&
			scope.parent === moduleScope
		) {
			forEachPatternName(node.id, name => otherModuleBindings.add(name));
		} else if (
			scope === moduleScope &&
			(node.type === "TSEnumDeclaration" ||
				node.type === "TSModuleDeclaration" ||
				node.type === "TSImportEqualsDeclaration")
		) {
			forEachPatternName(node.id, name => otherModuleBindings.add(name));
		}
		if (node.type === "Identifier" && typeof node.name === "string" && kindUseRole(scoped, nodes) !== null) {
			recordRuntimeUse(runtimeUses, scope, node.name);
		}
		if (
			node.type === "JSXIdentifier" &&
			typeof node.name === "string" &&
			((scoped.parentKey === "name" &&
				(scoped.parent?.type === "JSXOpeningElement" || scoped.parent?.type === "JSXClosingElement") &&
				node.name[0]?.toUpperCase() === node.name[0]) ||
				(scoped.parent?.type === "JSXMemberExpression" && scoped.parentKey === "object"))
		) {
			recordRuntimeUse(runtimeUses, scope, node.name);
		}
	}
	const imports: KindImport[] = [];
	const ambientUses: KindNameUse[] = [];
	const ambientUseKeys = new Set<string>();
	let esExport = false;
	let commonJsExport = false;
	let commonJsImport = false;
	let importDeclaration = false;
	let dynamicImport = false;
	let topLevelAwait = false;
	let topLevelThis = false;
	let withStatement = false;
	let topLevelReturn = false;
	let deadMarker = false;
	let namedCommonJsExports = false;
	let deoptimizedCommonJsExports = false;
	for (const scoped of scopedNodes) {
		const { node, scope, parent, parentKey } = scoped;
		const context = contextOf(scoped);
		if (
			scope === moduleScope &&
			(node.type === "ExportNamedDeclaration" ||
				node.type === "ExportDefaultDeclaration" ||
				node.type === "ExportAllDeclaration")
		) {
			esExport = true;
		}
		if (node.type === "ImportDeclaration") {
			importDeclaration = true;
			const specifiers = nodeArray(node, "specifiers") ?? [];
			const names: string[] = [];
			for (const value of specifiers) {
				const specifier = asAstNode(value);
				const local = asAstNode(specifier?.local);
				if (specifier && declaresValue(specifier) && typeof local?.name === "string") names.push(local.name);
			}
			imports.push({
				typeOnly: !declaresValue(node) || (specifiers.length > 0 && names.length === 0),
				bare: specifiers.length === 0,
				used: names.some(name => runtimeUses.get(scope)?.has(name)),
				names,
			});
		}
		if (!context.runtime) continue;
		if (node.type === "TSExportAssignment") commonJsExport = true;
		if (
			node.type === "TSImportEqualsDeclaration" &&
			declaresValue(node) &&
			asAstNode(node.moduleReference)?.type === "TSExternalModuleReference"
		) {
			const id = asAstNode(node.id);
			if (typeof id?.name === "string" && runtimeUses.get(scope)?.has(id.name)) commonJsImport = true;
		}
		if (
			node.type === "ImportExpression" ||
			(node.type === "CallExpression" && asAstNode(node.callee)?.type === "Import")
		) {
			dynamicImport = true;
		}
		if (
			!context.functionNested &&
			(node.type === "AwaitExpression" ||
				(node.type === "ForOfStatement" && node.await === true) ||
				(node.type === "VariableDeclaration" && node.kind === "await using"))
		) {
			topLevelAwait = true;
		}
		if (node.type === "ReturnStatement" && !context.functionNested) topLevelReturn = true;
		if (node.type === "WithStatement") withStatement = true;
		if (node.type === "ThisExpression" && !context.thisNested && context.live) topLevelThis = true;
		if (node.type !== "Identifier" || !isCommonJsName(node.name)) continue;
		const role = kindUseRole(scoped, nodes);
		if (role === null) continue;
		const binding = bindingScopeOf(scope, node.name, "valueNames");
		const mergedVar = binding === moduleScope && moduleVars.has(node.name) && !otherModuleBindings.has(node.name);
		const use: KindNameUse = {
			name: node.name,
			binding: binding
				? mergedVar
					? "module-var"
					: "local"
				: bindingScopeOf(scope, node.name, "names")
					? "erased"
					: "ambient",
			role,
			consumed: kindValueIsConsumed(scoped, nodes),
			guarded: context.guarded,
			live: context.live,
		};
		// Each distinct use once: every reader asks only whether some use matches.
		const useKey = `${use.name}:${use.binding}:${use.role}:${use.consumed}:${use.guarded}:${use.live}`;
		if (!ambientUseKeys.has(useKey)) {
			ambientUseKeys.add(useKey);
			ambientUses.push(use);
		}
		if (!context.live && use.binding !== "local") deadMarker = true;
		if (use.binding === "local" || !context.live) continue;
		if ((node.name === "exports" || node.name === "module") && isMemberNode(parent) && parentKey === "object") {
			const name = parent && staticMemberPropertyName(parent);
			if (node.name === "exports" && name !== null) namedCommonJsExports = true;
			else if (node.name === "exports" || name !== "exports") deoptimizedCommonJsExports = true;
			const memberParent = (parent && nodes.get(parent)?.parent) ?? null;
			if (isCallNode(memberParent) || memberParent?.type === "TaggedTemplateExpression") {
				deoptimizedCommonJsExports = true;
			}
		} else if (node.name === "exports" || node.name === "module") {
			if (use.consumed || role !== "read") deoptimizedCommonJsExports = true;
		}
	}
	const first = asAstNode(ast.program.body[0]);
	// The original file's interpreter line, which Babel's view of a kept BOM
	// reads as a comment ({@link parserInput}), is no comment of the file.
	const interpreter = interpreterLineStart(source);
	let pragma: ExtensionKindFacts["pragma"] = "none";
	for (const comment of ast.comments ?? []) {
		if (comment.start === interpreter) continue;
		if (first && typeof first.start === "number" && (comment.end ?? 0) > first.start) continue;
		if (!/^\s*@bun(?:\s|$)/.test(comment.value)) continue;
		pragma = /(?:^|\s)@bun-cjs(?:\s|$)/.test(comment.value) ? "commonjs" : "bun";
		break;
	}
	const jsxComments: string[] = [];
	for (const comment of ast.comments ?? []) {
		if (comment.start === interpreter || typeof comment.start !== "number" || typeof comment.end !== "number") {
			continue;
		}
		const text = source.slice(comment.start, comment.end);
		if (text.includes("@jsx")) jsxComments.push(text);
	}
	const expression = first?.type === "ExpressionStatement" ? asAstNode(first.expression) : null;
	const commonJsWrapper =
		pragma === "commonjs" &&
		expression?.type === "FunctionExpression" &&
		typeof expression.start === "number" &&
		typeof expression.end === "number"
			? { start: expression.start, end: expression.end }
			: null;
	return {
		esExport,
		commonJsExport,
		commonJsImport,
		importDeclaration,
		imports,
		dynamicImport,
		importMeta: references.hasImportMeta,
		topLevelAwait,
		topLevelThis,
		withStatement,
		topLevelReturn,
		strictDirective: references.strictDirective,
		hasJsx: references.hasJsx,
		nativeEmpty: isNativeEmptySource(source),
		moduleShadows: COMMON_JS_NAMES.filter(name => moduleScope?.valueNames?.has(name)),
		ambientUses,
		deadMarker,
		namedCommonJsExports,
		deoptimizedCommonJsExports,
		shebang: interpreter !== -1,
		pragma,
		commonJsWrapper,
		jsxComments,
	};
}

/** Validate the syntax facts at either cache boundary; no absent field receives a guessed value. */
function isExtensionKindFacts(value: unknown, source: string): value is ExtensionKindFacts {
	if (!isRecord(value)) return false;
	for (const field of [
		"esExport",
		"commonJsExport",
		"commonJsImport",
		"importDeclaration",
		"dynamicImport",
		"importMeta",
		"topLevelAwait",
		"topLevelThis",
		"withStatement",
		"topLevelReturn",
		"strictDirective",
		"hasJsx",
		"nativeEmpty",
		"deadMarker",
		"namedCommonJsExports",
		"deoptimizedCommonJsExports",
		"shebang",
	] as const) {
		if (typeof value[field] !== "boolean") return false;
	}
	if (value.nativeEmpty !== isNativeEmptySource(source) || value.shebang !== (interpreterLineStart(source) !== -1)) {
		return false;
	}
	return (
		isStringList(value.moduleShadows) &&
		value.moduleShadows.every(isCommonJsName) &&
		Array.isArray(value.imports) &&
		value.imports.every(
			record =>
				isRecord(record) &&
				typeof record.typeOnly === "boolean" &&
				typeof record.bare === "boolean" &&
				typeof record.used === "boolean" &&
				isStringList(record.names),
		) &&
		Array.isArray(value.ambientUses) &&
		value.ambientUses.every(
			use =>
				isRecord(use) &&
				isCommonJsName(use.name) &&
				(use.binding === "ambient" ||
					use.binding === "module-var" ||
					use.binding === "local" ||
					use.binding === "erased") &&
				(use.role === "read" ||
					use.role === "typeof" ||
					use.role === "write" ||
					use.role === "update" ||
					use.role === "pattern") &&
				typeof use.consumed === "boolean" &&
				typeof use.guarded === "boolean" &&
				typeof use.live === "boolean",
		) &&
		(value.pragma === "none" || value.pragma === "bun" || value.pragma === "commonjs") &&
		(value.commonJsWrapper === null ||
			(value.pragma === "commonjs" &&
				isRecord(value.commonJsWrapper) &&
				Number.isSafeInteger(value.commonJsWrapper.start) &&
				Number.isSafeInteger(value.commonJsWrapper.end) &&
				typeof value.commonJsWrapper.start === "number" &&
				value.commonJsWrapper.start >= 0 &&
				typeof value.commonJsWrapper.end === "number" &&
				value.commonJsWrapper.end > value.commonJsWrapper.start &&
				value.commonJsWrapper.end <= source.length)) &&
		isJsxComments(value.jsxComments, source)
	);
}

/**
 * Whether `value` lists comment texts as {@link collectExtensionKindFacts}
 * lists them for `source`: strings that hold `@jsx`, each found in the source
 * after the one before it.
 */
function isJsxComments(value: unknown, source: string): boolean {
	if (!isStringList(value)) return false;
	let from = 0;
	for (const text of value) {
		if (!text.includes("@jsx")) return false;
		const at = source.indexOf(text, from);
		if (at === -1) return false;
		from = at + text.length;
	}
	return true;
}

/**
 * A syntax error class of extension source, which Babel reports or the
 * TypeScript checks below find. Whether it makes a file invalid depends on
 * the context the file runs in ({@link PARSER_DIAGNOSTICS}).
 */
type ParserDiagnosticCategory =
	| "redeclaration"
	| "moduleRedeclaration"
	| "constInitializer"
	| "duplicateConstructor"
	| "duplicateDefaultExport"
	| "nestedModuleDeclaration"
	| "super"
	| "undeclaredExport"
	| "newTarget"
	| "return";

/** A source-only parser fact: its class and the UTF-16 offset of the original source where the parser reports it. */
interface ParserDiagnostic {
	readonly category: ParserDiagnosticCategory;
	readonly at: number;
}

/**
 * The text of a diagnostic, and where its code is valid: nowhere; in a
 * CommonJS wrapper, the function body in which native Bun runs a CommonJS
 * file; or in TypeScript, where Bun erases an export that names no value.
 */
interface ParserDiagnosticClass {
	readonly text: string;
	readonly validIn: "nowhere" | "commonjs" | "typescript";
}

/** A module-scope redeclaration is a var/function pair that script scope allows, as a function body does. */
const PARSER_DIAGNOSTICS: Readonly<Record<ParserDiagnosticCategory, ParserDiagnosticClass>> = {
	redeclaration: { text: "A name is declared twice in one scope", validIn: "nowhere" },
	moduleRedeclaration: { text: "A name is declared twice in the module scope", validIn: "commonjs" },
	constInitializer: { text: "A declaration has no initializer", validIn: "nowhere" },
	duplicateConstructor: { text: "A class has more than one constructor", validIn: "nowhere" },
	duplicateDefaultExport: { text: "The module has more than one default export", validIn: "nowhere" },
	nestedModuleDeclaration: { text: "An import or export declaration is not at the top level", validIn: "nowhere" },
	super: { text: "'super' is used outside a method", validIn: "nowhere" },
	undeclaredExport: { text: "An export names a binding that the module does not declare", validIn: "typescript" },
	newTarget: { text: "'new.target' is used outside a function", validIn: "commonjs" },
	return: { text: "A 'return' statement is outside a function", validIn: "commonjs" },
};

/**
 * The diagnostic category of each Babel reason code, looked up by the code a
 * parse error carries; {@link collectParserDiagnostics} splits a redeclaration.
 */
const PARSER_DIAGNOSTIC_REASONS = new Map<string, ParserDiagnosticCategory>([
	["VarRedeclaration", "redeclaration"],
	["DeclarationMissingInitializer", "constInitializer"],
	["DuplicateConstructor", "duplicateConstructor"],
	["DuplicateDefaultExport", "duplicateDefaultExport"],
	["UnexpectedImportExport", "nestedModuleDeclaration"],
	["SuperNotAllowed", "super"],
	["UnexpectedSuper", "super"],
	["ModuleExportUndefined", "undeclaredExport"],
	["UnexpectedNewTarget", "newTarget"],
	["IllegalReturn", "return"],
]);

/**
 * The diagnostics of `ast`, the unambiguous parse of `source`. Babel's
 * module-scope parse also reports a top-level var/function pair; a script
 * parse, which a source with such a redeclaration gets, tells that apart. A
 * source that no script parse reads keeps each redeclaration invalid in every
 * context. Babel's TypeScript plugin checks no duplicate constructor or
 * default export: overload signatures and type-only defaults do not count.
 */
function collectParserDiagnostics(source: string, importerPath: string, ast: ParseResult): ParserDiagnostic[] {
	const diagnostics: ParserDiagnostic[] = [];
	let scriptRedeclarations: Set<number> | null | undefined;
	for (const error of ast.errors ?? []) {
		let category = PARSER_DIAGNOSTIC_REASONS.get(error.reasonCode);
		if (category === undefined) continue;
		if (category === "redeclaration") {
			if (scriptRedeclarations === undefined) {
				try {
					scriptRedeclarations = new Set();
					for (const scriptError of parseExtensionSource(source, importerPath, "script").errors ?? []) {
						if (scriptError.reasonCode === "VarRedeclaration") scriptRedeclarations.add(scriptError.loc.index);
					}
				} catch {
					scriptRedeclarations = null;
				}
			}
			if (scriptRedeclarations !== null && !scriptRedeclarations.has(error.loc.index)) {
				category = "moduleRedeclaration";
			}
		}
		diagnostics.push({ category, at: error.loc.index });
	}
	if (isTypeScriptExtension(path.extname(importerPath).toLowerCase())) {
		let defaults = 0;
		for (const value of ast.program.body) {
			const node = asAstNode(value);
			const declaration = asAstNode(node?.declaration);
			if (
				node?.type !== "ExportDefaultDeclaration" ||
				declaration?.type === "TSDeclareFunction" ||
				declaration?.type === "TSInterfaceDeclaration"
			) {
				continue;
			}
			defaults++;
			if (defaults > 1 && typeof node.start === "number") {
				diagnostics.push({ category: "duplicateDefaultExport", at: node.start });
			}
		}
		for (const { node } of collectScopedAstNodes(ast, candidate => candidate.type === "ClassBody")) {
			let constructors = 0;
			for (const value of nodeArray(node, "body") ?? []) {
				const member = asAstNode(value);
				if (member?.type !== "ClassMethod" || member.kind !== "constructor") continue;
				constructors++;
				if (constructors > 1 && typeof member.start === "number") {
					diagnostics.push({ category: "duplicateConstructor", at: member.start });
				}
			}
		}
	}
	return diagnostics.sort((left, right) => left.at - right.at);
}

/** Validate the diagnostics at either cache boundary; a malformed record makes the row cold-parse. */
function isParserDiagnostics(value: unknown, source: string): value is readonly ParserDiagnostic[] {
	return (
		Array.isArray(value) &&
		value.every(
			diagnostic =>
				isRecord(diagnostic) &&
				typeof diagnostic.category === "string" &&
				Object.hasOwn(PARSER_DIAGNOSTICS, diagnostic.category) &&
				typeof diagnostic.at === "number" &&
				Number.isSafeInteger(diagnostic.at) &&
				diagnostic.at >= 0 &&
				diagnostic.at <= source.length,
		)
	);
}

/** The parser cause of a diagnostic: a SyntaxError at its line and column of `source`, as Babel reports one. */
function parserDiagnosticError(source: string, { category, at }: ParserDiagnostic): SyntaxError {
	const lines = source.slice(0, at).split(/\r\n?|[\n\u2028\u2029]/);
	return new SyntaxError(`${PARSER_DIAGNOSTICS[category].text} (${lines.length}:${lines.at(-1)?.length ?? 0})`);
}

const EXTENSION_PARSE_CACHE_SCHEMA_VERSION = 3;
// Part of every cache key, raised by one whenever what the analysis records
// for the same source changes (a field, or what one means), so that an
// analysis cached under an earlier rule is never read back. Unlike the schema
// version, it keeps the table, its columns and the rows that other omp
// versions sharing the cache still read under their own keys. The
// `references` column stores every field of {@link ExtensionSourceReferences}.
const EXTENSION_SOURCE_ANALYSIS_REVISION = 12;
const CREATE_EXTENSION_PARSE_CACHE_TABLE =
	"CREATE TABLE IF NOT EXISTS extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)";
const EXTENSION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const EXTENSION_PARSE_CACHE_MAX_ENTRIES = 10_000;

interface ExtensionSourceAnalysis extends ExtensionSourceReferences {
	readonly sourceType: "script" | "module";
	readonly kindFacts: ExtensionKindFacts;
	/** Source-only parser facts; the walk decides validity from them and each file's final context. */
	readonly parserDiagnostics: readonly ParserDiagnostic[];
}

interface ExtensionParseCacheRow {
	source_type: "script" | "module";
	references: string;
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

/**
 * Whether every span that `analysis` stores is a span of `source`: safe
 * integers with `0 <= start <= end <= source.length`, an empty span included;
 * the literal and the options of an `import()` inside its call; and no two
 * spans crossing, since each is the range of one node of the source's syntax
 * tree, and two nodes of one tree are nested or apart.
 */
function hasSourceSpans(analysis: ExtensionSourceAnalysis, source: string): boolean {
	const spans: SourceSpan[] = [
		...analysis.createRequireCallees,
		...analysis.factoryValues,
		...analysis.builtinGetterCalls,
		...analysis.importedCalls,
		...analysis.commonJsMetaSpans,
	];
	if (analysis.kindFacts.commonJsWrapper) spans.push(analysis.kindFacts.commonJsWrapper);
	const within = (inner: SourceSpan, outer: SourceSpan): boolean =>
		outer.start <= inner.start && inner.end <= outer.end;
	for (const reference of analysis.references) {
		spans.push(reference);
		const { runtimeImport } = reference;
		if (!runtimeImport) continue;
		if (!within(reference, runtimeImport.call) || !within(runtimeImport.options, runtimeImport.call)) return false;
		spans.push(runtimeImport.call, runtimeImport.options);
	}
	for (const { call, source: specifier, options } of analysis.computedImports) {
		if (!within(specifier, call) || (options !== null && !within(options, call))) return false;
		spans.push(call, specifier);
		if (options) spans.push(options);
	}
	if (
		!spans.every(
			({ start, end }) =>
				Number.isSafeInteger(start) &&
				Number.isSafeInteger(end) &&
				start >= 0 &&
				start <= end &&
				end <= source.length,
		)
	) {
		return false;
	}
	spans.sort((left, right) => left.start - right.start || right.end - left.end);
	const holderEnds: number[] = [];
	for (const { start, end } of spans) {
		let innermost = holderEnds.at(-1);
		while (innermost !== undefined && innermost <= start) {
			holderEnds.pop();
			innermost = holderEnds.at(-1);
		}
		if (innermost !== undefined && end > innermost) return false;
		holderEnds.push(end);
	}
	return true;
}

/**
 * Whether an analysis of `source` that either cache holds, SQLite or memory,
 * is one that the producer gives `source`; the caller evicts one that is not
 * and parses the source again.
 */
function isAdmissibleAnalysis(analysis: ExtensionSourceAnalysis, source: string): boolean {
	return (
		isExtensionKindFacts(analysis.kindFacts, source) &&
		analysis.kindFacts.importMeta === analysis.hasImportMeta &&
		analysis.kindFacts.strictDirective === analysis.strictDirective &&
		analysis.kindFacts.hasJsx === analysis.hasJsx &&
		isParserDiagnostics(analysis.parserDiagnostics, source) &&
		hasSourceSpans(analysis, source)
	);
}

function parseCachedAnalysis(row: ExtensionParseCacheRow, source: string): ExtensionSourceAnalysis | null {
	try {
		if (row.source_type !== "script" && row.source_type !== "module") return null;
		const stored = JSON.parse(row.references) as unknown;
		if (!isRecord(stored)) return null;
		const {
			references,
			createRequireCallees,
			factoryValues,
			exportedRequires,
			computedImports,
			builtinGetterCalls,
			reexports,
			starReexports,
			localExports,
			importedCalls,
			hostRequires,
			escapesRequire,
			hasImportMeta,
			commonJsMetaSpans,
			strictDirective,
			hasJsx,
			kindFacts,
			parserDiagnostics,
		} = stored;
		const isSpan = (value: unknown): boolean =>
			isRecord(value) && typeof value.start === "number" && typeof value.end === "number";
		if (
			!Array.isArray(references) ||
			!references.every(
				reference =>
					isSpan(reference) &&
					(reference.kind === "import" || reference.kind === "require") &&
					typeof reference.specifier === "string" &&
					(reference.assetType === undefined ||
						(typeof reference.assetType === "string" && NATIVE_ASSET_TYPES.has(reference.assetType))) &&
					(reference.runtimeImport === undefined ||
						(isRecord(reference.runtimeImport) &&
							isSpan(reference.runtimeImport.call) &&
							isSpan(reference.runtimeImport.options))) &&
					(reference.dynamic === undefined || reference.dynamic === true),
			) ||
			!Array.isArray(createRequireCallees) ||
			!createRequireCallees.every(callee => isSpan(callee) && typeof callee.foreignBase === "boolean") ||
			!Array.isArray(factoryValues) ||
			!factoryValues.every(
				value =>
					isSpan(value) &&
					(value.factory === "createRequire" || value.factory === "module") &&
					typeof value.shorthand === "boolean",
			) ||
			!Array.isArray(computedImports) ||
			!computedImports.every(
				value =>
					isRecord(value) &&
					isSpan(value.call) &&
					isSpan(value.source) &&
					(value.options === null || isSpan(value.options)),
			) ||
			!Array.isArray(builtinGetterCalls) ||
			!builtinGetterCalls.every(isSpan) ||
			!isStringList(exportedRequires) ||
			!Array.isArray(reexports) ||
			!reexports.every(
				reexport =>
					isRecord(reexport) &&
					typeof reexport.name === "string" &&
					typeof reexport.source === "string" &&
					typeof reexport.imported === "string",
			) ||
			!isStringList(starReexports) ||
			!isStringList(localExports) ||
			!Array.isArray(importedCalls) ||
			!importedCalls.every(
				call =>
					isSpan(call) &&
					typeof call.source === "string" &&
					typeof call.name === "string" &&
					typeof call.specifier === "string",
			) ||
			!isStringList(hostRequires) ||
			typeof escapesRequire !== "boolean" ||
			typeof hasImportMeta !== "boolean" ||
			!Array.isArray(commonJsMetaSpans) ||
			!commonJsMetaSpans.every(
				span => isSpan(span) && typeof span.form === "string" && Object.hasOwn(COMMONJS_META_TEXT, span.form),
			) ||
			typeof strictDirective !== "boolean" ||
			typeof hasJsx !== "boolean"
		) {
			return null;
		}
		const analysis: ExtensionSourceAnalysis = {
			sourceType: row.source_type,
			references: references as ExtensionSpecifierReference[],
			createRequireCallees: createRequireCallees as CreateRequireCallee[],
			factoryValues: factoryValues as FactoryValueSpan[],
			exportedRequires,
			reexports: reexports as ReexportReference[],
			starReexports,
			localExports,
			importedCalls: importedCalls as ImportedCallReference[],
			computedImports: computedImports as ComputedImportSpans[],
			builtinGetterCalls: builtinGetterCalls as SourceSpan[],
			hostRequires,
			escapesRequire,
			hasImportMeta,
			commonJsMetaSpans: commonJsMetaSpans as CommonJsMetaSpan[],
			strictDirective,
			hasJsx,
			// Both are validated with the rest of the analysis below.
			kindFacts: kindFacts as ExtensionKindFacts,
			parserDiagnostics: parserDiagnostics as ParserDiagnostic[],
		};
		return isAdmissibleAnalysis(analysis, source) ? analysis : null;
	} catch {
		return null;
	}
}

function writeExtensionSourceAnalysis(cacheKey: string, analysis: ExtensionSourceAnalysis): void {
	void Promise.resolve()
		.then(() => {
			const db = getExtensionParseCacheDb();
			if (!db) return;
			// Retain the legacy columns for builds sharing this schema; only
			// the validated original-source facts decide kind in this build.
			const { sourceType, ...stored } = analysis;
			db.run(
				"INSERT OR REPLACE INTO extension_parse_cache (cache_key, source_type, [references], commonjs_syntax) VALUES (?, ?, ?, ?)",
				[
					cacheKey,
					sourceType,
					JSON.stringify(stored),
					analysis.kindFacts.ambientUses.some(isLiveCommonJsUse) ? 1 : 0,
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
	if (memoryCached && isAdmissibleAnalysis(memoryCached, source)) return memoryCached;
	if (memoryCached) extensionSourceAnalysisCache.delete(cacheKey);

	const db = getExtensionParseCacheDb();
	try {
		const row = db
			?.query<ExtensionParseCacheRow, [string]>(
				"SELECT source_type, [references] FROM extension_parse_cache WHERE cache_key = ?",
			)
			.get(cacheKey);
		if (row) {
			const cached = parseCachedAnalysis(row, source);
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
	const references = collectExtensionSpecifierReferences(ast);
	const kindFacts = collectExtensionKindFacts(source, ast, references);
	const analysis: ExtensionSourceAnalysis = {
		sourceType: ast.program.sourceType,
		...references,
		kindFacts,
		parserDiagnostics: collectParserDiagnostics(source, importerPath, ast),
		commonJsMetaSpans:
			!references.hasImportMeta &&
			kindFacts.topLevelThis &&
			(kindFacts.importDeclaration || kindFacts.esExport || kindFacts.topLevelAwait)
				? collectCommonJsMetaSpans(ast)
				: references.commonJsMetaSpans,
	};
	extensionSourceAnalysisCache.set(cacheKey, analysis);
	writeExtensionSourceAnalysis(cacheKey, analysis);
	return analysis;
}

/**
 * An edit of CommonJS source: `text` in place of `start`–`end`, or, when the
 * span is empty, inserted at `start`. A replacement only ever stands for a
 * string literal, an `import()` up to its options argument
 * ({@link runtimeImportEdits}), or an `import.meta` form or top-level `this`
 * ({@link commonJsMetaEdits}), which hold no other edit; a wrap is two
 * insertions ({@link wrapEdits}), so each edit inside the span it wraps still
 * applies there.
 */
interface SourceEdit extends SourceSpan {
	readonly text: string;
	/** Where an insertion falls among the insertions at its position ({@link compareSourceEdits}). */
	readonly insertion?: { readonly phase: number; readonly rank: number };
}

// The phases of the insertions at one position: the closings of the wraps
// that end there, then the openings of those that start there.
const CLOSING_INSERTION = 0;
const OPENING_INSERTION = 1;

/** The edit that writes `specifier` as a string literal in place of the one at `span`. */
function specifierEdit({ start, end }: SourceSpan, specifier: string): SourceEdit {
	return { start, end, text: JSON.stringify(specifier) };
}

/**
 * The edits that wrap `span` in `open` and `close`: an outer wrap opens before
 * an inner one that starts where it does, and closes after an inner one that
 * ends where it does.
 */
function wrapEdits(span: SourceSpan, open: string, close: string): SourceEdit[] {
	return [
		{ start: span.start, end: span.start, text: open, insertion: { phase: OPENING_INSERTION, rank: -span.end } },
		{ start: span.end, end: span.end, text: close, insertion: { phase: CLOSING_INSERTION, rank: -span.start } },
	];
}

/** Source order; at one position, each insertion by its phase and rank, then the replacement that starts there. */
function compareSourceEdits(left: SourceEdit, right: SourceEdit): number {
	if (left.start !== right.start) return left.start - right.start;
	if (!left.insertion || !right.insertion) return Number(!left.insertion) - Number(!right.insertion);
	return left.insertion.phase - right.insertion.phase || left.insertion.rank - right.insertion.rank;
}

/**
 * Apply `edits` to `source` in one pass, in source order
 * ({@link compareSourceEdits}): every edit writes into the original text, so
 * no edit copies or shifts another. Two wraps of one span nest in the order
 * they were made. An edit that starts inside a replacement is a defect of the
 * rewrite, and throws instead of garbling the module.
 */
function applySourceEdits(source: string, edits: readonly SourceEdit[]): string {
	const ordered = edits
		.map((edit, index) => ({ edit, index }))
		.sort(
			(left, right) =>
				compareSourceEdits(left.edit, right.edit) ||
				(left.edit.insertion?.phase === CLOSING_INSERTION ? right.index - left.index : left.index - right.index),
		);
	let rewritten = "";
	let cursor = 0;
	for (const { edit } of ordered) {
		if (edit.start < cursor) {
			throw new Error(`omp:legacy-pi-shim: overlapping source edits at offset ${edit.start}`);
		}
		rewritten += source.slice(cursor, edit.start) + edit.text;
		cursor = edit.end;
	}
	return rewritten + source.slice(cursor);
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
const nodePackageRootCache = new Map<string, string | null>();
const packageManifestCache = new Map<string, Record<string, unknown>>();
const bareDependencyResolutionCache = new Map<string, string | null>();
const bareRequireResolutionCache = new Map<string, string | null>();
const realpathCache = new Map<string, string>();
const nativeAddonResolutionCache = new Map<string, string | null>();
const nativeAddonRequireScanCache = new Map<string, Promise<boolean>>();
let canonicalHostRoots: ReadonlySet<string> | undefined;

/**
 * The advisory lookups that have failed in this process: a package manifest
 * that could not be read or parsed as an object, a workspace scan that threw,
 * and the realpath of a path that did not exist. No cache keeps a failed
 * answer, nor an answer worked out while one failed ({@link cacheUnlessFailed}):
 * a later lookup reads the input again and sees its repair.
 */
let failedAdvisoryLookups = 0;

/** `compute()`, kept in `cache` under `key` only when no advisory lookup failed while it ran. */
function cacheUnlessFailed<T>(cache: Map<string, T>, key: string, compute: () => T): T {
	const failures = failedAdvisoryLookups;
	const value = compute();
	if (failedAdvisoryLookups === failures) cache.set(key, value);
	return value;
}

function clearLegacyPiResolutionCaches(): void {
	resolvedSpecifierFallbacks.clear();
	packageRootCache.clear();
	nodePackageRootCache.clear();
	packageManifestCache.clear();
	bareDependencyResolutionCache.clear();
	bareRequireResolutionCache.clear();
	nativeAddonResolutionCache.clear();
	nativeAddonRequireScanCache.clear();
	realpathCache.clear();
	canonicalHostRoots = undefined;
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

const TAGGED_LOAD_QUERY = "mtime";
const CONTEXT_LOAD_QUERY = "omp-context";

/** A context's builtin module adapter, separate from all code keys. */
const NODE_MODULE_QUERY = "omp-node-module";

/** Code keys name exactly one prepared context. */
const LOAD_KEY_QUERY = new RegExp(`\\?(?:${TAGGED_LOAD_QUERY}|${CONTEXT_LOAD_QUERY})=(\\d+)$`);

function withLoadKey(value: string, tag: string | null, contextRank?: string): string {
	return tag
		? `${value}?${TAGGED_LOAD_QUERY}=${tag}`
		: contextRank
			? `${value}?${CONTEXT_LOAD_QUERY}=${contextRank}`
			: value;
}

/**
 * The key under which `load` gives a typed import of the file at the real
 * path `target` the file's own asset, which Bun serves for a typed request of
 * a key without asking the load: a graph file's own key in the load, and any
 * other file's `P?mtime=<rank>` in a default load or `P?omp-context=<rank>` in
 * a `reload: false` load, so that every typed import of the file in the load
 * shares one asset of each type, a reload reads the file as it is then, and
 * each load keeps its own. Null for a file outside the graph whose real path
 * holds `?`: such a file keeps Bun's own resolution and loading in every reach.
 */
function typedImportKey(load: LegacyPiLoad, target: string): string | null {
	if (load.graph.modules.has(target)) return loadRecordKey(load, target);
	if (target.includes("?")) return null;
	const physical = stripWindowsExtendedLengthPathPrefix(target);
	return load.mode === "default" ? withLoadKey(physical, load.rank) : withLoadKey(physical, null, load.rank);
}

/** A physical asset target is separate from code discovery, whatever its extension. */
function isNativeAssetTarget(resolvedPath: string): boolean {
	return path.isAbsolute(resolvedPath) && !isBundledVirtualSpecifier(resolvedPath);
}

function nativeAssetTarget(
	specifier: string,
	importerPath: string,
	resolvedGraphImport?: string | null,
): string | null {
	if (isBuiltinSpecifier(specifier) || isHostServedSpecifier(specifier)) return null;
	try {
		const resolved =
			(resolvedGraphImport === undefined ? resolveGraphImport(specifier, importerPath) : resolvedGraphImport) ??
			Bun.resolveSync(
				specifier.startsWith("file:") ? url.fileURLToPath(specifier) : specifier,
				path.dirname(importerPath),
			);
		return isNativeAssetTarget(resolved) ? realpathOrSelf(resolved) : null;
	} catch {
		// Unresolvable here: Bun reports it when the import runs.
		return null;
	}
}

/**
 * The text that replaces an `import()` whose options only run time reads, up
 * to its options argument, which stays in place with its own edits
 * ({@link runtimeImportEdits}): a call of {@link importWithRuntimeOptions}
 * with the code specifier that the rewrite gives the import, the file, the
 * importer's load rank, and a function whose `import()` stays in the module,
 * so that Bun resolves the code specifier from the module.
 */
function runtimeImportPrefix(codeSpecifier: string, assetPath: string, rank: string): string {
	const args = [codeSpecifier, stripWindowsExtendedLengthPathPrefix(assetPath), rank].map(value =>
		JSON.stringify(value),
	);
	return `globalThis.${IMPORT_WITH_OPTIONS_GLOBAL}(${args.join(", ")}, (specifier, options) => import(specifier, options), (`;
}

/** The edits that write `prefix` ({@link runtimeImportPrefix}) in place of an `import()` up to its options argument, and close the call after it. */
function runtimeImportEdits({ call, options }: RuntimeImportSpans, prefix: string): SourceEdit[] {
	return [
		{ start: call.start, end: options.start, text: prefix },
		{ start: options.end, end: call.end, text: "))" },
	];
}

/** Decode the owner before consulting any graph, kind or rewrite facts. */
function splitLoadKey(value: string): {
	sourcePath: string;
	rank: string | null;
} {
	const match = LOAD_KEY_QUERY.exec(value);
	return match
		? {
				sourcePath: value.slice(0, match.index),
				rank: match[1],
			}
		: { sourcePath: value, rank: null };
}

/** A relative specifier (`.`, `..`, `./…`, `../…`), which carries its importer's tag. */
const RELATIVE_SPECIFIER = /^\.\.?(?:\/|$)/;

/** Immutable target-key policy for one CommonJS rewrite in its load. */
interface GraphSpecifierTags {
	resolved(kind: ExtensionSpecifierReference["kind"], resolvedPath: string): string | null;
	readonly context: LegacyPiLoad;
}

function contextRankFor(tags: GraphSpecifierTags, resolvedPath: string): string | undefined {
	return tags.context.graph.modules.has(realpathOrSelf(resolvedPath)) ? tags.context.rank : undefined;
}

function graphSpecifierTags(load: LegacyPiLoad): GraphSpecifierTags {
	return {
		resolved: (_kind, target) => (load.taggedModules.has(realpathOrSelf(target)) ? load.rank : null),
		context: load,
	};
}

/**
 * What a rewrite binds: the module's imports of `node:module`, its
 * `createRequire` calls, and its `createRequire` and `node:module` values.
 */
type FactoryBindings = Pick<
	ExtensionSourceAnalysis,
	"references" | "createRequireCallees" | "factoryValues" | "computedImports" | "builtinGetterCalls"
>;

/**
 * The original-source facts that shape a CommonJS definition: its wrapper
 * ({@link CommonJsDefinition}) and its transform ({@link prepareGraphCommonJsDefinition}).
 */
type CommonJsFlags = Pick<ExtensionSourceAnalysis, "hasImportMeta" | "strictDirective" | "hasJsx" | "kindFacts">;

/** What a CommonJS rewrite reads of its module's analysis: what it binds, and how its body spells `import.meta`. */
type CommonJsBindings = FactoryBindings & CommonJsFlags & Pick<ExtensionSourceAnalysis, "commonJsMetaSpans">;

/**
 * Bind only listed acquisitions at their value boundary. Generated strings
 * and values supplied by opaque code are not inspected or globally patched.
 */
function bindFactories(
	source: string,
	importerPath: string,
	{ references, createRequireCallees, factoryValues, computedImports, builtinGetterCalls }: FactoryBindings,
	tag: string,
): SourceEdit[] {
	const tagLiteral = JSON.stringify(tag);
	const edits: SourceEdit[] = [];
	for (const reference of references) {
		if (reference.kind === "import" && isNodeModuleName(reference.specifier)) {
			edits.push(specifierEdit(reference, nodeModuleSource(importerPath, tag)));
		}
	}
	for (const callee of createRequireCallees) {
		edits.push(...wrapEdits(callee, `globalThis.${BIND_CREATE_REQUIRE_GLOBAL}(`, `, ${tagLiteral})`));
	}
	for (const value of factoryValues) {
		const binder = value.factory === "createRequire" ? BIND_CREATE_REQUIRE_GLOBAL : BIND_NODE_MODULE_GLOBAL;
		// A shorthand property keeps its key: its value is an identifier, which holds no other edit.
		const key = value.shorthand ? `${source.slice(value.start, value.end)}: ` : "";
		edits.push(...wrapEdits(value, `${key}(globalThis.${binder}(`, `, ${tagLiteral}))`));
	}
	for (const call of builtinGetterCalls) {
		edits.push(...wrapEdits(call, `globalThis.${BIND_NODE_MODULE_GLOBAL}(`, `, ${tagLiteral})`));
	}
	for (const { call, source: expression, options } of computedImports) {
		const prefix = `globalThis.${IMPORT_COMPUTED_GLOBAL}(${tagLiteral}, ${JSON.stringify(importerPath)}, (specifier, options) => import(specifier, options), (`;
		edits.push({ start: call.start, end: expression.start, text: prefix });
		if (options) {
			edits.push(
				{ start: expression.end, end: options.start, text: "), (" },
				{ start: options.end, end: call.end, text: "))" },
			);
		} else {
			edits.push({ start: expression.end, end: call.end, text: "))" });
		}
	}
	return edits;
}

/** Import a builtin module adapter without changing the physical resolution base. */
function nodeModuleSource(importerPath: string, tag: string): string {
	return `${stripWindowsExtendedLengthPathPrefix(importerPath)}?${NODE_MODULE_QUERY}=${tag}`;
}

/**
 * The `node:module` adapter of the context rank in `servedPath`:
 * every native export, with `createRequire`, `Module` and the default from
 * that owner's module object ({@link loadNodeModule}).
 */
function serveNodeModuleSource(servedPath: string): { contents: string; loader: "js" } {
	const tag = servedPath.slice(servedPath.lastIndexOf("=") + 1);
	return {
		contents: [
			'import * as nativeModule from "node:module";',
			`const bound = globalThis.${BIND_NODE_MODULE_GLOBAL}(nativeModule.default, ${JSON.stringify(tag)});`,
			'export * from "node:module";',
			"export const createRequire = bound.createRequire;",
			"export const Module = bound;",
			"export default bound;",
		].join("\n"),
		loader: "js",
	};
}

let isNodeModuleHookInstalled = false;

/** Install the builtin module adapter hook once. */
function installNodeModuleHook(): void {
	if (isNodeModuleHookInstalled) return;
	isNodeModuleHookInstalled = true;
	// The loader's own hook, so that holding it leaves the module type of host
	// code's imports as it is without the loader.
	Bun.plugin({
		name: "omp:legacy-pi-node-module",
		setup(build) {
			build.onLoad(
				{ filter: new RegExp(`\\?${NODE_MODULE_QUERY}=\\d+$`), namespace: "file" },
				ownHook(args => serveNodeModuleSource(args.path)),
			);
		},
	});
}

/** Bun ignores file-URL queries, so contextual records always use raw paths. */
function toGraphImportSpecifier(resolvedPath: string, tag: string | null, contextRank?: string): string {
	if (isBundledVirtualSpecifier(resolvedPath)) return resolvedPath;
	const physical = stripWindowsExtendedLengthPathPrefix(contextRank ? realpathOrSelf(resolvedPath) : resolvedPath);
	return tag || contextRank ? withLoadKey(physical, tag, contextRank) : url.pathToFileURL(physical).href;
}

function hasSourceModuleExtension(p: string): boolean {
	const ext = path.extname(p).toLowerCase();
	return (SOURCE_MODULE_EXTENSIONS as readonly string[]).includes(ext);
}

function resolveSourceModuleFile(basePath: string): string | null {
	try {
		const stats = fs.statSync(basePath);
		if (stats.isFile()) {
			// Non-source files (JSON, WASM, text assets, etc.) bypass the on-load
			// rewrite hook so Bun's native loaders handle them; our hook would
			// otherwise pass them through `getLoader()` which falls back to `js`.
			return hasSourceModuleExtension(basePath) ? realpathOrSelf(basePath) : null;
		}
		if (stats.isDirectory()) {
			for (const extension of SOURCE_MODULE_EXTENSIONS) {
				const resolved = resolveSourceModuleFile(path.join(basePath, `index${extension}`));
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
		const resolved = resolveSourceModuleFile(`${basePath}${extension}`);
		if (resolved) return resolved;
	}
	return null;
}

function resolveRelativeCommonJsRequire(specifier: string, importerPath: string): string | null {
	const candidate = path.resolve(path.dirname(importerPath), specifier);
	try {
		const stats = fs.statSync(candidate);
		if (stats.isDirectory()) {
			const manifest = readPackageManifest(candidate);
			if (typeof manifest?.main === "string") {
				const main = resolveSourceModuleFile(path.resolve(candidate, manifest.main));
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

function resolvePackageSourceTarget(packageRoot: string, targetPath: string): string | null {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate)) {
		return null;
	}
	const resolved = resolveSourceModuleFile(candidate);
	if (!resolved) {
		return null;
	}
	return isPathInsideRoot(realpathOrSelf(packageRoot), resolved) ? resolved : null;
}

function resolvePackageFileTarget(packageRoot: string, targetPath: string): string | null {
	const candidate = path.resolve(targetPath);
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate) || !fs.existsSync(candidate)) {
		return null;
	}
	const resolved = realpathOrSelf(candidate);
	return isPathInsideRoot(realpathOrSelf(packageRoot), resolved) ? resolved : null;
}

function findPackageRoot(importerPath: string): string | null {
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
		if (fs.existsSync(path.join(dir, "package.json"))) {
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

/**
 * Identify the running host by its actual resolutions' real package roots.
 * A vendored same-name package, including a nested package, is not the host.
 */
function isCanonicalHostFile(modulePath: string): boolean {
	if (isBundledVirtualSpecifier(modulePath)) return false;
	if (!canonicalHostRoots) {
		const roots = new Set<string>();
		const add = (resolved: string) => {
			if (isBundledVirtualSpecifier(resolved) || !path.isAbsolute(resolved)) return;
			const root = findPackageRoot(realpathOrSelf(resolved));
			if (root) roots.add(realpathOrSelf(root));
		};
		for (const name of PI_PACKAGE_NAMES) {
			try {
				add(getResolvedSpecifier(`${CANONICAL_PI_SCOPE}/${name}`));
			} catch {
				// Compiled hosts can have virtual packages only.
			}
		}
		for (const resolved of Object.values(legacyPiPackageRootOverrides)) add(resolved);
		if (TYPEBOX_SHIM_PATH) add(TYPEBOX_SHIM_PATH);
		canonicalHostRoots = roots;
	}
	const root = findPackageRoot(realpathOrSelf(modulePath));
	return root !== null && canonicalHostRoots.has(realpathOrSelf(root));
}

function readPackageImports(packageRoot: string): Record<string, unknown> | null {
	const pkg = readPackageManifest(packageRoot);
	return pkg && isRecord(pkg.imports) ? pkg.imports : null;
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

function resolvePackageTarget(packageRoot: string, target: string, wildcard: string | null): string | null {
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
 * {@link SUPPORTED_PACKAGE_REQUIRE_CONDITIONS} for a `require()`. The exact
 * key, else the most specific pattern, decides: a `null` target there excludes
 * the alias ({@link PACKAGE_IMPORT_EXCLUDED}), and no broader pattern applies.
 */
function resolvePackageImportSpecifier(
	specifier: string,
	importerPath: string,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): PackageImportResolution {
	if (!specifier.startsWith("#")) {
		return null;
	}

	const packageRoot = findPackageRoot(importerPath);
	if (!packageRoot) {
		return null;
	}

	const imports = readPackageImports(packageRoot);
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

/**
 * The file of a package import. An alias that no entry matches and one that
 * its map excludes both have none: the loader leaves either edge as written,
 * for Bun to resolve and refuse when it runs, and resolves later edges as usual.
 */
function packageImportPath(resolution: PackageImportResolution): string | null {
	return resolution === PACKAGE_IMPORT_EXCLUDED ? null : resolution;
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

function findNodePackageRoot(packageName: string, importerPath: string): string | null {
	const cacheKey = `${packageName}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nodePackageRootCache.get(cacheKey);
	if (cached !== undefined) return cached;
	return cacheUnlessFailed(nodePackageRootCache, cacheKey, () =>
		findNodePackageRootUncached(packageName, importerPath),
	);
}

function findNodePackageRootUncached(packageName: string, importerPath: string): string | null {
	let dir = path.dirname(importerPath);
	while (true) {
		const candidate = path.join(dir, "node_modules", packageName);
		if (fs.existsSync(path.join(candidate, "package.json"))) {
			return candidate;
		}
		const workspaceMember = findWorkspaceMemberPackageRoot(dir, packageName);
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
function findWorkspaceMemberPackageRoot(dir: string, packageName: string): string | null {
	if (!fs.existsSync(path.join(dir, "package.json"))) {
		return null;
	}
	const manifest = readPackageManifest(dir);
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
		let matches: string[];
		try {
			matches = [...new Bun.Glob(path.join(pattern, "package.json")).scanSync({ cwd: dir, onlyFiles: true })];
		} catch {
			// A pattern that Bun refuses to scan, such as one holding a NUL byte,
			// names no member: the search goes on to the installed ancestors.
			failedAdvisoryLookups++;
			continue;
		}
		for (const match of matches) {
			const memberRoot = path.dirname(path.join(dir, match));
			const memberManifest = readPackageManifest(memberRoot);
			if (memberManifest?.name === packageName) {
				return memberRoot;
			}
		}
	}
	return null;
}

/** A value of {@link parseFirstWinsJsonc} with each object a plain object, as `JSON.parse` makes one. */
function plainJsonValue(value: unknown): unknown {
	if (value instanceof Map) return Object.fromEntries(Array.from(value, ([key, item]) => [key, plainJsonValue(item)]));
	return Array.isArray(value) ? value.map(plainJsonValue) : value;
}

/**
 * The `package.json` of `packageRoot` as Bun reads a manifest: JSON with
 * comments, trailing commas and a leading BOM, in which a repeated key keeps
 * its first value ({@link parseFirstWinsJsonc}), taken only when it is an
 * object. A file that cannot be read, or holds no object, gives none, which
 * is not remembered: a later read sees its repair.
 */
function readPackageManifest(packageRoot: string): Record<string, unknown> | null {
	const cached = packageManifestCache.get(packageRoot);
	if (cached) return cached;
	let parsed: unknown;
	try {
		parsed = plainJsonValue(parseFirstWinsJsonc(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")));
	} catch {
		parsed = undefined;
	}
	if (!isRecord(parsed)) {
		failedAdvisoryLookups++;
		return null;
	}
	packageManifestCache.set(packageRoot, parsed);
	return parsed;
}

/**
 * The text of a file as Bun's own read gives it (`Bun.file().text()`), read
 * synchronously: without the leading BOM that `fs.readFileSync` keeps.
 */
function readSourceSync(filePath: string): string {
	const source = fs.readFileSync(filePath, "utf8");
	return source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
}

type ExtensionModuleKind = "commonjs" | "esm";

/**
 * Per-walk memo of source text, analysis, and relative `require()` resolution.
 * Every edge into a module asks for its CommonJS verdict, and every extensionless
 * `require("./x")` probes up to nine paths; without this each edge repeated the
 * reads, hashes, and stats. Scoped to a single walk so reloads still see edits.
 * The walk reads each file once (`read`); a synchronous rewrite during the load
 * takes the text the walk read (`readSync`, `analyzeSync`) instead of reading
 * it again. It also keeps what the walk asks of a file more than once: where
 * an export of a `require` leads ({@link requireExportOrigin}), and the
 * CommonJS `require()` targets that the ownership probe walks
 * ({@link commonJsFilesReachingGraph}).
 */
class ExtensionGraphSources {
	readonly #reads = new Map<string, Promise<string>>();
	readonly #texts = new Map<string, string>();
	readonly #analyses = new Map<string, Promise<ExtensionSourceAnalysis>>();
	readonly #relativeRequires = new Map<string, string | null>();
	readonly #requireExportOrigins = new Map<string, RequireExportOrigin | null>();
	readonly #requireTargets = new Map<string, Promise<readonly string[]>>();
	readonly #commonJsVerdicts = new Map<string, Promise<boolean>>();

	resolveRelativeRequire(specifier: string, importerPath: string): string | null {
		const key = path.resolve(path.dirname(importerPath), specifier);
		const cached = this.#relativeRequires.get(key);
		if (cached !== undefined) return cached;
		const resolved = resolveRelativeCommonJsRequire(specifier, importerPath);
		this.#relativeRequires.set(key, resolved);
		return resolved;
	}

	read(modulePath: string): Promise<string> {
		let source = this.#reads.get(modulePath);
		if (!source) {
			const text = this.#texts.get(modulePath);
			source =
				text !== undefined
					? Promise.resolve(text)
					: Bun.file(modulePath)
							.text()
							.then(read => {
								this.#texts.set(modulePath, read);
								return read;
							});
			this.#reads.set(modulePath, source);
		}
		return source;
	}

	/** The text the walk read, or, when it read none, the file as it is now as Bun reads it ({@link readSourceSync}). */
	readSync(modulePath: string): string {
		let text = this.#texts.get(modulePath);
		if (text === undefined) {
			text = readSourceSync(modulePath);
			this.#texts.set(modulePath, text);
		}
		return text;
	}

	analyze(modulePath: string): Promise<ExtensionSourceAnalysis> {
		let analysis = this.#analyses.get(modulePath);
		if (!analysis) {
			analysis = this.read(modulePath).then(source => getExtensionSourceAnalysis(source, modulePath));
			this.#analyses.set(modulePath, analysis);
		}
		return analysis;
	}

	/** The analysis of {@link readSync}, for a synchronous rewrite. */
	analyzeSync(modulePath: string): ExtensionSourceAnalysis {
		return getExtensionSourceAnalysis(this.readSync(modulePath), modulePath);
	}

	/**
	 * {@link resolveRequireExport} of `name` from `exporterPath`, started afresh:
	 * a function of the texts this walk read, so one answer serves every
	 * importer of the walk and every rewrite that reads its texts.
	 */
	requireExportOrigin(exporterPath: string, name: string): RequireExportOrigin | null {
		const key = `${exporterPath}\0${name}`;
		let origin = this.#requireExportOrigins.get(key);
		if (origin === undefined) {
			origin = resolveRequireExport(exporterPath, name, this, new Set());
			this.#requireExportOrigins.set(key, origin);
		}
		return origin;
	}

	/** The source files that the `require()` calls of `modulePath` resolve to, except those the host serves. */
	requireTargets(modulePath: string): Promise<readonly string[]> {
		let targets = this.#requireTargets.get(modulePath);
		if (!targets) {
			targets = this.#resolveRequireTargets(modulePath);
			this.#requireTargets.set(modulePath, targets);
		}
		return targets;
	}

	async #resolveRequireTargets(modulePath: string): Promise<readonly string[]> {
		let references: readonly ExtensionSpecifierReference[];
		try {
			references = (await this.analyze(modulePath)).references;
		} catch (error) {
			if (isEnoent(error) || isEnotdir(error)) return [];
			throw error;
		}
		const targets: string[] = [];
		for (const { kind, specifier } of references) {
			if (kind !== "require" || isHostServedSpecifier(specifier)) continue;
			let target: string | null;
			try {
				target = resolveExtensionCommonJsRequire(specifier, modulePath, this);
			} catch {
				continue;
			}
			if (target && hasSourceModuleExtension(target)) targets.push(realpathOrSelf(target));
		}
		return targets;
	}

	/** Whether a file that CommonJS requires is CommonJS itself ({@link isCommonJsModulePath}). */
	isRequiredCommonJs(modulePath: string): Promise<boolean> {
		let verdict = this.#commonJsVerdicts.get(modulePath);
		if (!verdict) {
			verdict = isCommonJsModulePath(this, modulePath, "commonjs", "require");
			this.#commonJsVerdicts.set(modulePath, verdict);
		}
		return verdict;
	}
}

type NativeModuleReach = "import" | "require" | "entry";

/** Whether Bun retains a use of a wrapper name after the observed unused-expression rules. */
function isLiveCommonJsUse(use: KindNameUse): boolean {
	if (!use.live || use.binding === "local") return false;
	if (use.role === "write" || use.role === "update" || use.role === "pattern") return true;
	if (use.role === "typeof") return use.consumed;
	return (
		use.consumed || use.guarded || use.name === "require" || use.name === "__filename" || use.name === "__dirname"
	);
}

/** Original syntax that decides a file's kind, without which {@link nativeModuleKind} leaves a file kind-open. */
function hasDecidingKindFact(facts: ExtensionKindFacts): boolean {
	return (
		facts.esExport ||
		facts.commonJsExport ||
		facts.commonJsImport ||
		facts.importDeclaration ||
		facts.importMeta ||
		facts.topLevelAwait ||
		facts.topLevelThis ||
		facts.withStatement ||
		facts.topLevelReturn ||
		facts.strictDirective ||
		facts.moduleShadows.length > 0 ||
		facts.deadMarker ||
		facts.shebang ||
		facts.pragma !== "none" ||
		facts.ambientUses.some(isLiveCommonJsUse)
	);
}

interface NativeKindContext {
	readonly extension: string;
	readonly packageType: "module" | "commonjs" | undefined;
	readonly reach: NativeModuleReach;
	readonly compilerOptions: StartupCompilerOptions;
}

/**
 * Bun 1.4.5's runtime case table, before ownership and the deterministic walk
 * merge. An undefined answer is reserved for kind-open .js/.jsx source.
 * Runtime TS imports depend on original uses and the startup JSX factory,
 * never on transpiled text. Native runtime parsing fixes
 * preserve_unused_imports_ts=false (bundler/transpiler.rs:1464-1505), even
 * when a tsconfig spells verbatimModuleSyntax.
 */
function nativeModuleKind(
	facts: ExtensionKindFacts,
	{ extension, packageType, reach, compilerOptions }: NativeKindContext,
): ExtensionModuleKind | undefined {
	// Bun returns an empty parse result for these bytes before any kind rule
	// (bundler/transpiler.rs:1420-1431). Its empty AST is no CommonJS module
	// (ast/ast_result.rs:110-147, runtime/jsc_hooks.rs:3058-3059), so the file
	// is an ES module with no exports in every package and for every reach,
	// and a require gets its namespace. An empty .cjs or .cts body is the one
	// exception, Bun's synthetic CommonJS `(function(){})`
	// (runtime/jsc_hooks.rs:2873-2885), and the rules below decide it.
	if (facts.nativeEmpty && extension !== ".cjs" && extension !== ".cts") return "esm";
	const typescript = isTypeScriptExtension(extension);
	const classicJsx = compilerOptions.jsx === "react" || compilerOptions.jsx === "classic";
	const factoryPath = compilerOptions.jsxFactory ?? "React";
	const fragmentPath = compilerOptions.jsxFragmentFactory ?? "React";
	const factoryDot = factoryPath.indexOf(".");
	const fragmentDot = fragmentPath.indexOf(".");
	const factory = factoryDot < 0 ? factoryPath : factoryPath.slice(0, factoryDot);
	const fragment = fragmentDot < 0 ? fragmentPath : fragmentPath.slice(0, fragmentDot);
	const runtimeImport = facts.imports.some(
		record =>
			!record.typeOnly &&
			(record.bare ||
				!typescript ||
				record.used ||
				(facts.hasJsx && classicJsx && record.names.some(name => name === factory || name === fragment))),
	);
	// The runtime parser deoptimizes mixed named/CommonJS exports. They keep
	// their ES bindings and their native errors, not a successful CJS wrapper.
	if (facts.esExport && (facts.namedCommonJsExports || facts.deoptimizedCommonJsExports)) return "esm";
	if (facts.esExport || facts.topLevelAwait || runtimeImport) return "esm";
	if (facts.commonJsExport || facts.commonJsImport) return "commonjs";
	const esSyntax = facts.esExport || facts.importDeclaration || facts.importMeta || facts.topLevelAwait;
	if (
		facts.commonJsWrapper !== null ||
		facts.ambientUses.some(
			use =>
				isLiveCommonJsUse(use) &&
				(use.name === "module" || use.name === "exports") &&
				(use.binding !== "module-var" || !esSyntax),
		)
	) {
		return "commonjs";
	}
	if (!esSyntax && (facts.topLevelThis || facts.withStatement)) return "commonjs";
	// A synchronous require supplies suffix hints before the fallback uses of
	// require, __filename and __dirname. Only module/exports force a wrapper.
	const forcedEsm = reach === "require" && (extension === ".mjs" || extension === ".mts");
	const ignorePackage = reach === "require" && (extension === ".jsx" || extension === ".tsx");
	const hint = ignorePackage ? undefined : packageType;
	if (facts.strictDirective && !facts.importDeclaration && !facts.importMeta && !forcedEsm && hint !== "module") {
		return "commonjs";
	}
	// A strict directive plus import.meta selects CJS only without a package
	// hint (the NK-ES/meta-strict fixture cells); with a hint, import.meta wins.
	if (facts.strictDirective && facts.importMeta && !facts.importDeclaration && hint === undefined && !forcedEsm) {
		return "commonjs";
	}
	if (facts.importMeta || facts.importDeclaration) return "esm";
	if (forcedEsm) return "esm";
	if (reach === "require" && (extension === ".cjs" || extension === ".cts")) return "commonjs";
	if (hint === "module") return "esm";
	if (hint === "commonjs") return "commonjs";
	if (facts.ambientUses.some(use => isLiveCommonJsUse(use) && use.binding !== "module-var")) return "commonjs";
	if ((extension === ".js" || extension === ".jsx") && packageType === undefined && !hasDecidingKindFact(facts)) {
		return undefined;
	}
	return "esm";
}

/**
 * The `type` of the `package.json` nearest `modulePath` that parses as an
 * object, which need not name a package: Bun reads it for the file's module
 * kind, and for whether a CommonJS file's `__esModule` marker counts
 * ({@link commonJsNamespace}). A nearer manifest that cannot be read or
 * parsed, or holds no object, is passed over; a parsed object with no `type`,
 * or another value, is still the boundary and gives none.
 */
function nearestPackageType(modulePath: string): "module" | "commonjs" | undefined {
	let root = findPackageRoot(modulePath);
	while (root !== null) {
		const manifest = readPackageManifest(root);
		if (manifest) return manifest.type === "module" || manifest.type === "commonjs" ? manifest.type : undefined;
		root = path.dirname(root) === root ? null : findPackageRoot(root);
	}
	return undefined;
}

/** A contextual source decision, with no runtime key or other load's record as an input. */
async function ownModuleKind(
	sources: ExtensionGraphSources,
	modulePath: string,
	reach: NativeModuleReach = "import",
): Promise<ExtensionModuleKind | undefined> {
	return nativeModuleKind((await sources.analyze(modulePath)).kindFacts, {
		extension: path.extname(modulePath).toLowerCase(),
		packageType: nearestPackageType(modulePath),
		reach,
		compilerOptions: STARTUP_COMPILER_OPTIONS,
	});
}

async function isCommonJsModulePath(
	sources: ExtensionGraphSources,
	modulePath: string,
	inheritedKind?: ExtensionModuleKind,
	reach: NativeModuleReach = "import",
): Promise<boolean> {
	const ownKind = await ownModuleKind(sources, modulePath, reach);
	if (ownKind) {
		return ownKind === "commonjs";
	}
	if (inheritedKind) {
		return inheritedKind === "commonjs";
	}
	const packageRoot = findPackageRoot(modulePath);
	const manifest = packageRoot ? readPackageManifest(packageRoot) : null;
	const declaredModuleEntry =
		packageRoot && typeof manifest?.module === "string"
			? resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, manifest.module))
			: null;
	return !declaredModuleEntry || path.resolve(modulePath) !== path.resolve(declaredModuleEntry);
}

async function isGraphOwnedCommonJsModule(
	sources: ExtensionGraphSources,
	modulePath: string,
	entryRealPath: string,
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	if (modulePath !== entryRealPath) {
		// The queue already merged each edge's contextual candidate. Do not
		// replace that result with the reach mode of whichever edge ran last.
		return inheritedKind ? inheritedKind === "commonjs" : isCommonJsModulePath(sources, modulePath);
	}
	return (await ownModuleKind(sources, modulePath, "entry")) === "commonjs";
}

function resolveNodePackageExport(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
	conditions: ReadonlySet<string> = SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
): string | null {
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

/**
 * The target of a package root with no `exports` map, or of a subpath below
 * it, for a static import or a literal `import()` in a graph file. Where the
 * manifest has both a `module` and a `main` field, the root takes `module`
 * first, then `main`, then `index`, where native Bun takes `main` (see
 * "Differences from native Bun" in `docs/extension-loading.md`). Any other
 * root takes Bun's own target ({@link resolveNativePackageRoot}).
 */
function resolveNodePackageFallback(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
): string | null {
	if (subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, subpath));
	}
	if (typeof manifest.module !== "string" || typeof manifest.main !== "string") {
		return resolveNativePackageRoot(packageRoot, manifest);
	}
	for (const field of ["module", "main"]) {
		const target = manifest[field];
		if (typeof target === "string") {
			const resolved = resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, target));
			if (resolved) return resolved;
		}
	}
	return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
}

/**
 * Which target an import of a package root with no `exports` map takes. A
 * static import or a literal `import()` in a graph file takes `module` first
 * where the manifest has both `module` and `main` (`"module-first"`,
 * {@link resolveNodePackageFallback}; see "Differences from native Bun" in
 * `docs/extension-loading.md`). A computed `import()` takes the target Bun
 * itself takes at run time (`"native"`, {@link resolveNativePackageRoot}).
 */
type PackageRootTarget = "module-first" | "native";

/**
 * The target that Bun gives an import of a package root with no `exports`
 * map at run time, where its resolver has `prefer_module_field = false`
 * (runtime/jsc_hooks.rs:462). Where `module` resolves, Bun gives `main` if
 * that resolves, `index` if the manifest has no `main`, and `module` only
 * when neither does; else `main`, then `index`
 * (resolver/resolver.rs:5714-5853).
 */
function resolveNativePackageRoot(packageRoot: string, manifest: Record<string, unknown>): string | null {
	const fieldTarget = (field: string): string | null => {
		const target = manifest[field];
		return typeof target === "string" && target !== ""
			? resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, target))
			: null;
	};
	const indexTarget = (): string | null => resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
	const moduleTarget = fieldTarget("module");
	if (moduleTarget === null) return fieldTarget("main") ?? indexTarget();
	return (typeof manifest.main === "string" ? fieldTarget("main") : indexTarget()) ?? moduleTarget;
}

function resolveNodePackageDependency(
	specifier: string,
	importerPath: string,
	rootTarget: PackageRootTarget,
): string | null {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = readPackageManifest(packageRoot);
	if (!manifest) return null;
	if (Object.hasOwn(manifest, "exports")) return resolveNodePackageExport(packageRoot, parsed.subpath, manifest);
	return rootTarget === "native" && !parsed.subpath
		? resolveNativePackageRoot(packageRoot, manifest)
		: resolveNodePackageFallback(packageRoot, parsed.subpath, manifest);
}

function resolveNodePackageRequire(specifier: string, importerPath: string): string | null {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = readPackageManifest(packageRoot);
	if (!manifest) return null;

	if (Object.hasOwn(manifest, "exports")) {
		return resolveNodePackageExport(packageRoot, parsed.subpath, manifest, SUPPORTED_PACKAGE_REQUIRE_CONDITIONS);
	}
	if (parsed.subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, parsed.subpath));
	}
	const main = manifest.main;
	return typeof main === "string"
		? resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, main))
		: resolvePackageSourceTarget(packageRoot, path.join(packageRoot, "index"));
}

function validateResolvedBarePackagePath(specifier: string, importerPath: string, resolvedPath: string): string | null {
	const parsed = splitBarePackageSpecifier(specifier);
	const packageRoot = parsed ? findNodePackageRoot(parsed.name, importerPath) : null;
	return packageRoot ? resolvePackageFileTarget(packageRoot, resolvedPath) : null;
}

function isSelectedNoTypeEsmPackageBranch(specifier: string, importerPath: string, resolvedPath: string): boolean {
	const parsed = splitBarePackageSpecifier(specifier);
	const packageRoot = parsed ? findNodePackageRoot(parsed.name, importerPath) : null;
	const manifest = packageRoot ? readPackageManifest(packageRoot) : null;
	if (!packageRoot || !manifest || manifest.type !== undefined) {
		return false;
	}
	if (parsed?.subpath === null && typeof manifest.module === "string") {
		const moduleEntry = resolvePackageSourceTarget(packageRoot, path.resolve(packageRoot, manifest.module));
		if (moduleEntry && path.resolve(moduleEntry) === path.resolve(resolvedPath)) {
			return true;
		}
	}
	if (!Object.hasOwn(manifest, "exports")) {
		return false;
	}
	const importTarget = resolveNodePackageExport(packageRoot, parsed?.subpath ?? null, manifest);
	const requireTarget = resolveNodePackageExport(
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

function resolveExtensionBareDependency(
	specifier: string,
	importerPath: string,
	rootTarget: PackageRootTarget = "module-first",
): string | null {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	// Each root target keeps its own answer: a computed import() must not get
	// the `module` target that a static import of the same package cached.
	const cacheKey = `${rootTarget}\0${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareDependencyResolutionCache.get(cacheKey);
	if (cached !== undefined) return cached;
	return cacheUnlessFailed(bareDependencyResolutionCache, cacheKey, () =>
		resolveExtensionBareDependencyUncached(specifier, importerPath, rootTarget),
	);
}

function resolveExtensionBareDependencyUncached(
	specifier: string,
	importerPath: string,
	rootTarget: PackageRootTarget,
): string | null {
	// Resolve against the runtime package manifest first. Besides working in a
	// compiled binary, this preserves the package's ESM `import` condition when
	// the absolute target is later loaded outside normal package resolution.
	const packageResolved = resolveNodePackageDependency(specifier, importerPath, rootTarget);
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
function resolveExtensionNativeAddon(specifier: string, importerPath: string): string | null {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nativeAddonResolutionCache.get(cacheKey);
	if (cached !== undefined) return cached;
	return cacheUnlessFailed(nativeAddonResolutionCache, cacheKey, () =>
		resolveExtensionNativeAddonUncached(specifier, importerPath),
	);
}

function resolveExtensionNativeAddonUncached(specifier: string, importerPath: string): string | null {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;

	let target: string | null = null;
	if (parsed.subpath !== null) {
		target = parsed.subpath.endsWith(NATIVE_ADDON_EXTENSION) ? path.join(packageRoot, parsed.subpath) : null;
	} else {
		const manifest = readPackageManifest(packageRoot);
		const main = manifest?.main;
		target =
			typeof main === "string" && main.endsWith(NATIVE_ADDON_EXTENSION) ? path.resolve(packageRoot, main) : null;
	}
	if (!target) {
		return null;
	}
	return resolvePackageFileTarget(packageRoot, target);
}

function resolveExtensionBareRequire(specifier: string, importerPath: string): string | null {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareRequireResolutionCache.get(cacheKey);
	if (cached !== undefined) return cached;
	return cacheUnlessFailed(bareRequireResolutionCache, cacheKey, () =>
		resolveExtensionBareRequireUncached(specifier, importerPath),
	);
}

function resolveExtensionBareRequireUncached(specifier: string, importerPath: string): string | null {
	const nativeAddon = resolveExtensionNativeAddon(specifier, importerPath);
	if (nativeAddon) {
		return nativeAddon;
	}
	const packageResolved = resolveNodePackageRequire(specifier, importerPath);
	if (packageResolved) {
		return realpathOrSelf(packageResolved);
	}
	try {
		const resolved = createRequire(importerPath).resolve(specifier);
		return resolved === specifier || resolved.startsWith("node:") || resolved.startsWith("bun:")
			? null
			: validateResolvedBarePackagePath(specifier, importerPath, resolved);
	} catch {
		return null;
	}
}

function resolveExtensionCommonJsRequire(
	specifier: string,
	importerPath: string,
	sources?: ExtensionGraphSources,
): string | null {
	if (specifier.startsWith("file:") && isAbsoluteOrFileUrlSpecifier(specifier)) {
		let filePath: string;
		try {
			filePath = url.fileURLToPath(specifier);
		} catch {
			return null;
		}
		return resolveExtensionCommonJsRequire(filePath, importerPath, sources);
	}
	if (specifier.startsWith(".") || isAbsoluteOrFileUrlSpecifier(specifier)) {
		return sources
			? sources.resolveRelativeRequire(specifier, importerPath)
			: resolveRelativeCommonJsRequire(specifier, importerPath);
	}
	if (specifier.startsWith("#")) {
		// Pinned like a relative require, so the load can tag the target; an
		// alias its map excludes stays as written, for Bun to refuse when it runs.
		const resolution = resolvePackageImportSpecifier(specifier, importerPath, SUPPORTED_PACKAGE_REQUIRE_CONDITIONS);
		return typeof resolution === "string" ? resolution : null;
	}
	const remappedSpecifier = remapLegacyPiSpecifier(specifier);
	if (remappedSpecifier) {
		try {
			const resolved = resolveCanonicalPiSpecifier(remappedSpecifier);
			// A bundled host module serves a pinned `require()` only once loaded
			// ({@link primeLegacyPiRequire}); else the call stays as written, for
			// the native `require()` and the specifier hooks.
			return isBundledVirtualSpecifier(resolved) &&
				!(resolved.slice(BUNDLED_VIRTUAL_SCHEME.length) in loadedBundledModules)
				? null
				: resolved;
		} catch {
			// A malformed compiled registry can still fall through to an
			// extension-installed legacy peer dependency.
		}
	}
	return resolveExtensionBareRequire(specifier, importerPath);
}

/**
 * Load the host module that a legacy `@(scope)/pi-*` `require()` resolves to,
 * before the load's graph runs. Object-loader callbacks evaluate CommonJS
 * during module linking, before sibling ESM imports execute, and a bundled host
 * module is only in the CommonJS bridge's registry once loaded, so the
 * synchronous `require()` of a graph file needs each one loaded already.
 */
async function primeLegacyPiRequire(specifier: string): Promise<void> {
	const remappedSpecifier = remapLegacyPiSpecifier(specifier);
	if (!remappedSpecifier) return;
	let resolved: string;
	try {
		resolved = resolveCanonicalPiSpecifier(remappedSpecifier);
	} catch {
		// The extension's own legacy peer dependency serves it instead.
		return;
	}
	if (isBundledVirtualSpecifier(resolved)) {
		await loadBundledModule(resolved.slice(BUNDLED_VIRTUAL_SCHEME.length));
	} else {
		await import(toImportSpecifier(resolved));
	}
}

/** Imports and requires use the same context key, with native physical bases. */
function toGraphRequireSpecifier(resolvedPath: string, tag: string | null, contextRank?: string): string {
	return withLoadKey(stripWindowsExtendedLengthPathPrefix(resolvedPath).replaceAll("\\", "/"), tag, contextRank);
}

/** A specifier reference and the file the loader resolved it to, before any load tags it. */
interface ResolvedSpecifierReference extends ExtensionSpecifierReference {
	readonly resolved: string;
}

/** A specifier reference of a module, with the file its specifier resolves from when that is another one. */
interface BasedSpecifierReference extends ExtensionSpecifierReference {
	/** The file whose own `require` the call goes through ({@link resolveImportedRequires}). */
	readonly base?: string;
	/** The files that re-export that `require` on the way from the import to `base`. */
	readonly via?: readonly string[];
}

/** A literal absolute path or `file:` URL with no query or fragment. */
function isAbsoluteOrFileUrlSpecifier(specifier: string): boolean {
	return (
		!specifier.includes("?") &&
		!specifier.includes("#") &&
		(specifier.startsWith("file:") || path.isAbsolute(specifier))
	);
}

/** The source file of a literal absolute or `file:` URL import, or null when it cannot resolve. */
function resolveAbsoluteOrFileUrlImport(specifier: string, importerPath: string): string | null {
	try {
		const filePath = specifier.startsWith("file:") ? url.fileURLToPath(specifier) : specifier;
		const candidate = Bun.resolveSync(filePath, path.dirname(importerPath));
		return hasSourceModuleExtension(candidate) ? realpathOrSelf(candidate) : null;
	} catch {
		return null;
	}
}

/**
 * The source file that an import of `importerPath` resolves to, as the graph's
 * imports resolve; `rootTarget` picks the target of a package root with no
 * `exports` map ({@link PackageRootTarget}).
 */
function resolveGraphImport(
	specifier: string,
	importerPath: string,
	rootTarget: PackageRootTarget = "module-first",
): string | null {
	if (specifier.startsWith(".")) {
		try {
			const candidate = Bun.resolveSync(specifier, path.dirname(importerPath));
			return hasSourceModuleExtension(candidate) ? realpathOrSelf(candidate) : null;
		} catch {
			// A compiled binary's `Bun.resolveSync` can fail for a file on disk.
			return resolveSourceModuleFile(path.resolve(path.dirname(importerPath), specifier));
		}
	}
	if (specifier.startsWith("#")) {
		return packageImportPath(resolvePackageImportSpecifier(specifier, importerPath));
	}
	if (isAbsoluteOrFileUrlSpecifier(specifier)) {
		return resolveAbsoluteOrFileUrlImport(specifier, importerPath);
	}
	return resolveExtensionBareDependency(specifier, importerPath, rootTarget);
}

/** The graph file whose own `require` an export is, and the files that re-export it on the way there. */
interface RequireExportOrigin {
	readonly path: string;
	readonly via: readonly string[];
}

/**
 * Follow the export `name` of `exporterPath` to the graph file whose own
 * `require` it is ({@link ExtensionSourceAnalysis.exportedRequires}): through
 * named re-exports, imported names the file exports, and `export *` for a name
 * the file does not export itself, each file and name once (`seen`). Null when
 * it leads to no such `require`.
 */
function resolveRequireExport(
	exporterPath: string,
	name: string,
	sources: ExtensionGraphSources | undefined,
	seen: Set<string>,
): RequireExportOrigin | null {
	const key = `${exporterPath}\0${name}`;
	if (seen.has(key)) return null;
	seen.add(key);
	let analysis: ExtensionSourceAnalysis;
	try {
		analysis = sources
			? sources.analyzeSync(exporterPath)
			: getExtensionSourceAnalysis(readSourceSync(exporterPath), exporterPath);
	} catch {
		// Unreadable here: the import reports it when it runs.
		return null;
	}
	if (analysis.exportedRequires.includes(name)) return { path: exporterPath, via: [] };
	const named = analysis.reexports.find(reexport => reexport.name === name);
	if (!named && (name === "default" || analysis.localExports.includes(name))) return null;
	const followed = named ? [named.source] : analysis.starReexports;
	const imported = named?.imported ?? name;
	for (const source of followed) {
		let target: string | null;
		try {
			target = resolveGraphImport(source, exporterPath);
		} catch {
			continue;
		}
		if (!target) continue;
		const origin = resolveRequireExport(realpathOrSelf(target), imported, sources, seen);
		if (origin) return { path: origin.path, via: [exporterPath, ...origin.via] };
	}
	return null;
}

/**
 * The calls of a module through a `require` that a graph file exports as its
 * own, imported directly or through re-exports ({@link resolveRequireExport}),
 * as `require` references whose specifier resolves from that file, their
 * `base`.
 */
function resolveImportedRequires(
	importedCalls: readonly ImportedCallReference[],
	importerPath: string,
	sources?: ExtensionGraphSources,
): Array<BasedSpecifierReference & { readonly base: string }> {
	const requires: Array<BasedSpecifierReference & { readonly base: string }> = [];
	if (importedCalls.length === 0) return requires;
	const origins = new Map<string, RequireExportOrigin | null>();
	for (const { source, name, specifier, start, end } of importedCalls) {
		const key = `${source}\0${name}`;
		let origin = origins.get(key);
		if (origin === undefined) {
			try {
				const exporter = resolveGraphImport(source, importerPath);
				const exporterPath = exporter ? realpathOrSelf(exporter) : null;
				origin =
					exporterPath === null
						? null
						: sources
							? sources.requireExportOrigin(exporterPath, name)
							: resolveRequireExport(exporterPath, name, undefined, new Set());
			} catch {
				// An import that does not resolve here reports itself when it runs.
				origin = null;
			}
			origins.set(key, origin);
		}
		if (origin) requires.push({ kind: "require", specifier, start, end, base: origin.path, via: origin.via });
	}
	return requires;
}

/** A module's references, with its calls through another graph file's `require` ({@link resolveImportedRequires}). */
function referencesWithImportedRequires(
	analysis: Pick<ExtensionSourceAnalysis, "references" | "importedCalls">,
	importerPath: string,
	sources?: ExtensionGraphSources,
): readonly BasedSpecifierReference[] {
	const importedRequires = resolveImportedRequires(analysis.importedCalls, importerPath, sources);
	return importedRequires.length === 0 ? analysis.references : [...analysis.references, ...importedRequires];
}

/**
 * Resolve the graph specifiers that cannot resolve from the bridge's generated
 * function: relative, absolute, `#imports` and bare `require()` calls, including those
 * through another graph file's `require`, and, for graph-owned CommonJS
 * sources, import specifiers, also of a target that is no source file.
 */
function resolveExtensionSpecifierTargets(
	analysis: Pick<ExtensionSourceAnalysis, "references" | "importedCalls">,
	importerPath: string,
	rewriteImports = false,
	/** The walk that read the analysed source for `importerPath`, whose memo holds the files it reaches. */
	sources?: ExtensionGraphSources,
): ResolvedSpecifierReference[] {
	const resolvedReferences: ResolvedSpecifierReference[] = [];
	for (const reference of referencesWithImportedRequires(analysis, importerPath, sources)) {
		let resolved: string | null = null;
		if (reference.kind === "require") {
			resolved = resolveExtensionCommonJsRequire(reference.specifier, reference.base ?? importerPath, sources);
		} else if (rewriteImports) {
			resolved = resolveGraphImport(reference.specifier, importerPath);
			if (resolved === null) {
				const asset = nativeAssetTarget(reference.specifier, importerPath, null);
				if (asset !== null && !hasSourceModuleExtension(asset)) resolved = asset;
			}
		}
		if (!resolved) continue;
		resolvedReferences.push({ ...reference, resolved });
	}
	return resolvedReferences;
}

/**
 * Pin literal reaches by target, independently of their importing file's key
 * family. A target outside the graph whose real path holds `?` keeps Bun's own
 * resolution: a `require()` keeps its written specifier, and an `import()`
 * names the file by its URL, whose `%3F` Bun does not cut as it cuts a path at
 * its first `?`. A relative `import()` of a file that is no source file, from
 * a file that the load tags, gets the key that a typed import of the file
 * gets, as an ES graph file's import gets it ({@link resolveImportInLoad}).
 */
function pinSpecifiers(
	references: readonly ResolvedSpecifierReference[],
	importerPath: string,
	tags: GraphSpecifierTags,
): SpecifierPin[] {
	const load = tags.context;
	const pins: SpecifierPin[] = [];
	for (const reference of references) {
		const physical = isNativeAssetTarget(reference.resolved) ? realpathOrSelf(reference.resolved) : null;
		if (reference.assetType !== undefined && physical !== null) {
			const replacement = typedImportKey(load, physical) ?? toImportSpecifier(physical);
			pins.push({ key: specifierTargetKey(reference), replacement, edits: [specifierEdit(reference, replacement)] });
			continue;
		}
		const outsideAtQuestion = physical !== null && physical.includes("?") && !load.graph.modules.has(physical);
		const tag = tags.resolved(reference.kind, reference.resolved);
		const rank = contextRankFor(tags, reference.resolved);
		const keepsSpecifier =
			(isAbsoluteOrFileUrlSpecifier(reference.specifier) && !tag && !rank) ||
			(outsideAtQuestion && reference.kind === "require");
		const assetKey =
			reference.kind === "import" &&
			physical !== null &&
			!hasSourceModuleExtension(physical) &&
			RELATIVE_SPECIFIER.test(reference.specifier) &&
			!reference.specifier.includes("?") &&
			load.taggedModules.has(importerPath)
				? typedImportKey(load, physical)
				: null;
		const code = keepsSpecifier
			? reference.specifier
			: outsideAtQuestion
				? toImportSpecifier(reference.resolved)
				: (assetKey ?? toGraphRequireSpecifier(reference.resolved, tag, rank));
		if (reference.runtimeImport && physical !== null) {
			const replacement = runtimeImportPrefix(code, physical, load.rank);
			pins.push({
				key: specifierTargetKey(reference, RUNTIME_IMPORT_MODE),
				replacement,
				edits: runtimeImportEdits(reference.runtimeImport, replacement),
			});
		} else if (!keepsSpecifier) {
			pins.push({ key: specifierTargetKey(reference), replacement: code, edits: [specifierEdit(reference, code)] });
		}
	}
	return pins;
}

/** A pinned reference: its edits, and the replacement that its `specifierTargets` key keeps for a rebuild ({@link specifierTargetKey}). */
interface SpecifierPin {
	readonly key: string;
	readonly replacement: string;
	readonly edits: readonly SourceEdit[];
}

/** The mode of an `import()` whose pin chooses its key at run time ({@link runtimeImportPrefix}); no asset type is spelled so. */
const RUNTIME_IMPORT_MODE = "runtime";

/**
 * The key of a reference in a CommonJS module's `specifierTargets`: its kind,
 * its mode (a native asset type, {@link RUNTIME_IMPORT_MODE}, or none for
 * code) and its specifier, so that each mode of one specifier keeps its own
 * target.
 */
function specifierTargetKey(reference: ExtensionSpecifierReference, mode = reference.assetType ?? ""): string {
	return `${reference.kind}\0${mode}\0${reference.specifier}`;
}

/** A CommonJS module's executable body: its source, and the original-source facts that shape its wrapper. */
interface CommonJsBody {
	readonly source: string;
	readonly flags: CommonJsFlags;
}

/** A graph-owned CommonJS module's executable source, with its specifiers pinned. */
interface PinnedCommonJsSource extends CommonJsBody {
	/** The pinned targets, which rebuild the definition from disk after its load clears it. */
	readonly specifierTargets: Map<string, string>;
}

/**
 * Pin every resolved specifier of a graph-owned CommonJS module, tagged as
 * `tags` tags it, bind its `node:module` and `createRequire` to the load, and
 * spell its original `import.meta` forms and top-level `this` as Bun prints a
 * CommonJS file ({@link commonJsMetaEdits}).
 */
function pinGraphCommonJsSource(
	source: string,
	modulePath: string,
	references: readonly ResolvedSpecifierReference[],
	bindings: CommonJsBindings,
	tags: GraphSpecifierTags,
): PinnedCommonJsSource {
	const pins = pinSpecifiers(references, modulePath, tags);
	return {
		source: applySourceEdits(source, [
			...pins.flatMap(pin => pin.edits),
			...bindFactories(source, modulePath, bindings, tags.context.rank),
			...commonJsMetaEdits(bindings),
		]),
		flags: bindings,
		specifierTargets: new Map(pins.map(pin => [pin.key, pin.replacement])),
	};
}

/**
 * Rebuild a lazy CommonJS body without replacing its context's pinned targets,
 * spelling its `import.meta` forms as {@link pinGraphCommonJsSource} does, with
 * the facts of the source it reads.
 */
function rewriteExtensionSpecifiersFromCache(
	source: string,
	importerPath: string,
	metadata: CommonJsModuleMetadata,
	tag: string,
): CommonJsBody {
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const edits = bindFactories(source, importerPath, analysis, tag);
	edits.push(...commonJsMetaEdits(analysis));
	for (const reference of analysis.references) {
		const runtimeImport = reference.runtimeImport;
		const wrapped =
			runtimeImport && metadata.specifierTargets.get(specifierTargetKey(reference, RUNTIME_IMPORT_MODE));
		if (runtimeImport && wrapped) {
			edits.push(...runtimeImportEdits(runtimeImport, wrapped));
			continue;
		}
		const replacement = metadata.specifierTargets.get(specifierTargetKey(reference));
		if (replacement) {
			edits.push(specifierEdit(reference, replacement));
		}
	}
	return {
		source: edits.length === 0 ? source : applySourceEdits(source, edits),
		flags: analysis,
	};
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
	const failures = failedAdvisoryLookups;
	let requires = false;
	for (const reference of getExtensionSourceAnalysis(source, modulePath).references) {
		if (reference.kind === "require" && resolveExtensionNativeAddon(reference.specifier, modulePath)) {
			requires = true;
			break;
		}
	}
	// An answer worked out while a lookup failed is not kept ({@link cacheUnlessFailed}).
	if (failedAdvisoryLookups !== failures) nativeAddonRequireScanCache.delete(modulePath);
	return requires;
}

// Every graph file of the kept loads: its non-host plain paths are the plain
// table's, and a load's key of one outside that load's own graph reaches its
// plain record ({@link servePlainPathRecord}).
const keptGraphModules = new Set<string>();
// Owned requires may reread an in-flight load's walk text. The table's
// own-text path consumes its key's entry; settlement clears entries left by
// owned requires or by deciding user hooks.
const pendingGraphSources = new Map<string, ExtensionGraphSources>();
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
const BIND_CREATE_REQUIRE_GLOBAL = "__ompLegacyPiBindCreateRequire";
const BIND_NODE_MODULE_GLOBAL = "__ompLegacyPiBindNodeModule";
const IMPORT_WITH_OPTIONS_GLOBAL = "__ompLegacyPiImportWithOptions";
const IMPORT_COMPUTED_GLOBAL = "__ompLegacyPiImportComputed";

interface CommonJsDefinition {
	readonly source: string;
	readonly filename: string;
	readonly dirname: string;
	/**
	 * The original source holds `import.meta`: the wrapper takes six parameters
	 * and six arguments, the sixth the evaluation's native `ImportMeta`; else five.
	 */
	readonly hasImportMeta: boolean;
}

/** Metadata belongs to one context; dropping its body preserves the target facts. */
interface CommonJsModuleMetadata {
	readonly key: string;
	targetPath: string;
	readonly specifierTargets: Map<string, string>;
	/** Saved independently of the prepared body, which evaluation releases. */
	nativeEmpty: boolean;
	definition?: CommonJsDefinition;
}

interface CommonJsContext {
	readonly modules: Map<string, CommonJsModuleMetadata>;
	readonly cache: Map<string, NodeJS.Module>;
	readonly evaluating: Set<string>;
	/**
	 * What the body of a file threw when an import ran it. Bun keeps the failed
	 * evaluation of a module that an import reached: every later import or
	 * `require` of the file throws that same value, and no body runs again.
	 */
	readonly rejected: Map<string, unknown>;
}

function createCommonJsContext(): CommonJsContext {
	return { modules: new Map(), cache: new Map(), evaluating: new Set(), rejected: new Map() };
}

/** Final, per-walk facts. No other context can replace a file's kind or class. */
interface GraphFiles {
	readonly modules: ReadonlySet<string>;
	readonly commonJs: ReadonlySet<string>;
	readonly own: ReadonlySet<string>;
}

// These ledgers govern only plain paths, never the identity of a graph record.
const esOwnModules = new Set<string>();
const packageDependencyModules = new Set<string>();
/**
 * The load that {@link unownedRecordKey} sent each plain path to while the
 * path had no record: a record that appears at the path afterwards is not the
 * path's own.
 */
const unownedRecordSelections = new Map<string, LegacyPiLoad>();
const plainPathCommonJsRecords = new Map<string, NodeJS.Module | undefined>();
const keptCommonJsPlainPaths = new Set<string>();
const plainPathAliases = new Map<string, LegacyPiLoad>();
/**
 * Plain paths whose record Bun's own load made for an import in a load's own
 * text, outside that load's graph ({@link noteOwnImportFallback}): the record
 * belongs to the importing file, so code that no load owns keeps getting the
 * selected load's record ({@link unownedRecordKey}).
 */
const ownImportPlainRecords = new Set<string>();
let bunRequireCache: NodeJS.Require["cache"] | undefined;

function bunRequireCacheOf(): NodeJS.Require["cache"] {
	bunRequireCache ??= createRequire(import.meta.url).cache;
	return bunRequireCache;
}

/** Default shape belongs to a record key, including while its TLA is pending. */
const servedDefaultExports = new Map<string, boolean>();

function loadRecordKey(load: LegacyPiLoad, sourcePath: string): string {
	const physical = realpathOrSelf(sourcePath);
	return toGraphImportSpecifier(physical, load.taggedModules.has(physical) ? load.rank : null, load.rank);
}

function plainPathRecord(realPath: string): NodeJS.Module | undefined {
	return isBundledVirtualSpecifier(realPath)
		? undefined
		: bunRequireCacheOf()[stripWindowsExtendedLengthPathPrefix(realPath)];
}

/**
 * Whether `record` is the unloaded CommonJS record of a `require` in progress,
 * which Bun lists before it asks the hook for that path's source
 * (js/builtins/CommonJS.ts:84-87). An import lists none.
 */
function isUnloadedRequireRecord(record: NodeJS.Module | undefined): record is NodeJS.Module & { loaded: false } {
	return record !== undefined && !isEsModuleRecord(record) && record.loaded === false;
}

/**
 * The plain-path record that existed before this hook call. The unloaded
 * record of a `require` in progress ({@link isUnloadedRequireRecord}) is the
 * one being served, not a holder.
 */
function priorPlainPathRecord(realPath: string): NodeJS.Module | undefined {
	const record = plainPathRecord(realPath);
	return isUnloadedRequireRecord(record) ? undefined : record;
}

/** Only callers which own the plain-key transition may delete or replace it. */
function setPlainPathRecord(realPath: string, record: NodeJS.Module | undefined): void {
	if (isBundledVirtualSpecifier(realPath) || isCanonicalHostFile(realPath)) return;
	const key = stripWindowsExtendedLengthPathPrefix(realPath);
	servedDefaultExports.delete(key);
	unownedRecordSelections.delete(realPath);
	plainPathAliases.delete(realPath);
	ownImportPlainRecords.delete(realPath);
	if (record) bunRequireCacheOf()[key] = record;
	else delete bunRequireCacheOf()[key];
}

function isEsModuleRecord(record: NodeJS.Module | undefined): boolean {
	return Object.prototype.toString.call(record?.exports) === "[object Module]";
}

function isCommonJsPlainPathRecord(record: NodeJS.Module | undefined): boolean {
	return !!record && !isEsModuleRecord(record);
}

function dropPlainPathRecord(realPath: string): void {
	plainPathCommonJsRecords.set(realPath, undefined);
	keptCommonJsPlainPaths.delete(realPath);
	setPlainPathRecord(realPath, undefined);
}

/**
 * Native CJS holders keep their exact record. During a tagging flight only,
 * the plain path's cache entry is a record whose exports are the tagging
 * load's own value: an unowned import or `require` binds the tagging load's key
 * ({@link unownedRecordKey}), so only code that reads `require.cache` itself
 * reads this record. The getter delays execution until that read, and also
 * follows reassignment. Dropping a selection that changed never removes a
 * context's own record, nor a record that a load's own import made
 * ({@link ownImportPlainRecords}).
 */
function reconcilePlainRecords(paths: Iterable<string>): void {
	for (const realPath of paths) {
		if (isCanonicalHostFile(realPath)) continue;
		const selected = packageDependencyModules.has(realPath) ? undefined : selectUnownedLoad(realPath);
		const previous = unownedRecordSelections.get(realPath);
		if (previous && previous !== selected) {
			if (ownImportPlainRecords.has(realPath)) unownedRecordSelections.delete(realPath);
			else setPlainPathRecord(realPath, undefined);
		}
		const original = plainPathCommonJsRecords.get(realPath);
		if (!original || packageDependencyModules.has(realPath)) continue;
		const tagging = inFlightLoadTagging(realPath);
		const alias = plainPathAliases.get(realPath);
		if (!tagging) {
			if (alias || !plainPathRecord(realPath)) setPlainPathRecord(realPath, original);
		} else if (alias !== tagging) {
			const requireSelected = graphRequireCall(createRequire(realPath), tagging);
			const record = {
				...original,
				get exports(): unknown {
					return requireSelected(realPath);
				},
			};
			setPlainPathRecord(realPath, record);
			plainPathAliases.set(realPath, tagging);
		}
	}
}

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
	const hides = (key: string | symbol): boolean => {
		if (typeof key !== "string") return false;
		const alias = plainPathAliases.get(key);
		if (alias) return !alias.graph.commonJs.has(key);
		const { sourcePath, rank } = splitLoadKey(key);
		const owner = rank ? legacyPiLoads.get(rank) : undefined;
		if (owner?.graph.modules.has(sourcePath)) return !owner.graph.commonJs.has(sourcePath);
		return isEsModuleRecord(cache[key]);
	};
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
 * The prototype of every graph CommonJS file's `require`, made once: an object
 * over Bun's own `require` prototype that holds only a `cache` accessor. Its
 * getter gives the view of {@link getCommonJsRequireCache}. Its setter is Bun's
 * own, which gives the assigned function an own `cache`, as Bun does for its
 * own `require`; deleting that property shows the view again. Bun's getters of
 * `extensions` and `main`, on the prototype below, give the same values for
 * any receiver.
 */
let commonJsRequirePrototype: object | undefined;

function getCommonJsRequirePrototype(nativeRequire: NodeJS.Require): object {
	if (commonJsRequirePrototype) return commonJsRequirePrototype;
	const nativePrototype: object = Object.getPrototypeOf(nativeRequire);
	const cache = getCommonJsRequireCache(nativeRequire.cache);
	const prototype: object = Object.create(nativePrototype, {
		cache: {
			get: () => cache,
			set: Reflect.getOwnPropertyDescriptor(nativePrototype, "cache")?.set,
			enumerable: true,
			configurable: true,
		},
	});
	commonJsRequirePrototype = prototype;
	return prototype;
}

// Captured once, when this module initializes, so that no later change of
// these globals reaches `mintNativeImportMeta`, `setNativeImportMetaRequire`
// or the body that `evaluateGraphCommonJs` binds.
const promiseThen = Promise.prototype.then;
const peekPromise = Bun.peek;
const peekStatus = Bun.peek.status;
const functionBind = Function.prototype.bind;
/**
 * Bun's own setter of `require` on the prototype that every `ImportMeta` of
 * this global shares, found through this module's own `import.meta`. Bun keeps
 * `require` on that prototype, which `Object.getPrototypeOf` reports as null,
 * so only `__lookupSetter__`, which walks the stored prototype, reaches it.
 */
const importMetaRequireSetter: unknown = Reflect.apply(Reflect.get(Object.prototype, "__lookupSetter__"), import.meta, [
	"require",
]);

/**
 * A function that serves each call through `call`, laid out as Bun lays out
 * `import.meta.require`: a bound function named `bound require`, of length 1,
 * which ignores its receiver, with the own members of `nativeRequire`, Bun's
 * own require function of the same file, and its prototype unless `prototype`
 * is given. Each call makes a new function: the `require` of a CommonJS file's
 * `import.meta` is not its wrapper's `require`.
 */
function requireOfNativeLayout(
	nativeRequire: NodeJS.Require,
	call: (specifier: string, ...rest: unknown[]) => unknown,
	prototype: object = Object.getPrototypeOf(nativeRequire),
): NodeJS.Require {
	// A method takes the name of its key. Read through `layout`, it keeps the
	// name `require`, so the bound function is named `bound require`.
	const layout = {
		require(specifier: string, ...rest: unknown[]): unknown {
			return call(specifier, ...rest);
		},
	};
	const owned = layout.require.bind(undefined);
	for (const key of Reflect.ownKeys(nativeRequire)) {
		if (key === "length" || key === "name") continue;
		const descriptor = Reflect.getOwnPropertyDescriptor(nativeRequire, key);
		if (descriptor) Reflect.defineProperty(owned, key, descriptor);
	}
	Object.setPrototypeOf(owned, prototype);
	return owned as NodeJS.Require;
}

/**
 * Give `meta`, an `ImportMeta` that Bun created, `owned` as its `require`
 * through Bun's own setter of that property ({@link importMetaRequireSetter}).
 * An assignment would add an own property, since `meta` reports a null
 * prototype; the setter adds none.
 */
function setNativeImportMetaRequire(meta: ImportMeta, owned: NodeJS.Require): void {
	if (typeof importMetaRequireSetter !== "function") {
		throw new Error("omp:legacy-pi-shim: Bun's import.meta has no require setter");
	}
	Reflect.apply(importMetaRequireSetter, meta, [owned]);
}

/**
 * Mint the native `ImportMeta` of one CommonJS evaluation of the record
 * `contextKey`: the `import.meta` that Bun creates, as it creates one for every
 * module, for a `node:vm` module with that identifier, whose `require` is then
 * the record's own, `metaGraphRequire`, given through Bun's own setter
 * ({@link setNativeImportMetaRequire}). It runs synchronously: an evaluation
 * of that module that has not fulfilled when it returns throws, its rejection
 * handled before any microtask runs.
 */
function mintNativeImportMeta(contextKey: string, metaGraphRequire: NodeJS.Require): ImportMeta {
	let meta: ImportMeta | undefined;
	// No `context`: the global of a context gives a module no native `import.meta`.
	const carrier = new SourceTextModule("export default import.meta;", {
		identifier: contextKey,
		initializeImportMeta(value) {
			meta = value;
		},
	});
	carrier.linkRequests([]);
	carrier.instantiate();
	const settled = carrier.evaluate();
	const status = peekStatus(settled);
	if (status !== "fulfilled") {
		void promiseThen.call(settled, undefined, () => undefined);
		if (status === "rejected") throw peekPromise(settled);
		throw new Error(`omp:legacy-pi-shim: the import.meta of ${contextKey} did not settle synchronously`);
	}
	if (!meta) throw new Error(`omp:legacy-pi-shim: Bun delivered no import.meta for ${contextKey}`);
	setNativeImportMetaRequire(meta, metaGraphRequire);
	return meta;
}

/**
 * One CommonJS evaluation per context. Cache before executing for partial
 * cycles; a throw removes only that context's failed attempt. Bun reports
 * loaded=true inside both bodies of a cycle, including require entry.
 *
 * A body that throws runs again on the next reach, as Bun's `require` runs
 * it again. When an import ran it (`imported`), the context keeps what it
 * threw ({@link CommonJsContext.rejected}) and every later reach throws that
 * value. A failure before the body runs, in a rebuild's read or in compiling
 * the body, is not kept: Bun reads and parses the file again on the next reach.
 */
function evaluateGraphCommonJs(
	modulePath: string,
	owner: LegacyPiLoad,
	imported = false,
	attribution?: OwnedLoad,
): unknown {
	const context = owner.commonJs;
	const cached = context.cache.get(modulePath);
	if (cached) {
		if (!attribution) return cached.exports;
		const result = attribution.cachedCommonJS(cached);
		publishGraphCommonJsRecord(owner, modulePath);
		return result;
	}
	if (context.rejected.has(modulePath)) throw context.rejected.get(modulePath);
	const metadata = context.modules.get(modulePath);
	if (!metadata) throw new Error(`Missing graph-owned CommonJS definition: ${loadRecordKey(owner, modulePath)}`);
	if (attribution) {
		const loader = bunLoader();
		let bodyEntered = false;
		let compilingLoader = getLoader(metadata.targetPath);
		const compileGraph = (module: NodeJS.Module): (() => void) => {
			const filename = metadata.targetPath;
			const dirname = path.dirname(filename);
			const source = readSourceSync(filename);
			const nativeRequire = createRequire(filename);
			const ownedRequire = graphRequireCall(createRequire(metadata.key), owner);
			const graphRequire = requireOfNativeLayout(
				nativeRequire,
				ownedRequire,
				getCommonJsRequirePrototype(nativeRequire),
			);
			const compiled = compileCommonJsBody({
				key: metadata.key,
				source,
				loader: compilingLoader,
				wrapper: loader.moduleWrapper(),
			});
			if (compiled.text === null) throw new Error(`Missing native CommonJS text identity: ${metadata.key}`);
			recordLoadText(owner, metadata.key, compiled.text, source, compilingLoader);
			module.filename = filename;
			module.id = filename;
			module.path = dirname;
			module.require = graphRequire;
			context.cache.set(modulePath, module);
			context.evaluating.add(modulePath);
			bodyEntered = true;
			const exports = module.exports;
			// A bound function adds no frame to a stack trace, where a wrapper that
			// calls the body would add one to every require.
			if (compiled.argumentCount === 6) {
				const meta = mintNativeImportMeta(metadata.key, requireOfNativeLayout(nativeRequire, ownedRequire));
				return Reflect.apply(functionBind, compiled.fn, [
					exports,
					exports,
					graphRequire,
					module,
					filename,
					dirname,
					meta,
				]);
			}
			return Reflect.apply(functionBind, compiled.fn, [exports, exports, graphRequire, module, filename, dirname]);
		};
		const listed = bunRequireCacheOf()[metadata.key];
		try {
			if (isUnloadedRequireRecord(listed)) return attribution.firstCommonJS(listed, compileGraph(listed));
			return attribution.requireUnderKey(metadata.key, (type, referrer): OwnedStep => {
				const step = loader.requireStep(modulePath, type, referrer);
				if (type !== undefined || "decision" in step || "handler" in step) return step;
				return {
					loader: step.loader,
					evaluate: module => {
						compilingLoader = step.loader as JavaScriptLoader;
						return compileGraph(module);
					},
				};
			});
		} catch (error) {
			// The body runs inside Bun's call of the bound function, so its throw
			// first reaches code of this module here.
			if (bodyEntered) context.cache.delete(modulePath);
			throw error;
		} finally {
			if (bodyEntered) {
				context.evaluating.delete(modulePath);
				delete metadata.definition;
			}
		}
	}
	let { definition } = metadata;
	if (!definition) {
		const targetPath = metadata.targetPath;
		const body = rewriteExtensionSpecifiersFromCache(readSourceSync(targetPath), modulePath, metadata, owner.rank);
		definition = prepareGraphCommonJsDefinition(metadata, body, targetPath);
	}
	const nativeRequire = createRequire(definition.filename);
	// Bun names the base of an owned require in a missing module's require
	// stack, so the base is the record's key; its user hooks get the key's
	// plain path, since Bun cuts an importer's query before they run.
	const ownedRequire = graphRequireCall(createRequire(metadata.key), owner);
	const graphRequire = requireOfNativeLayout(nativeRequire, ownedRequire, getCommonJsRequirePrototype(nativeRequire));
	// A require of the key in progress holds its unloaded module there: the body
	// runs with that module, so a cycle's require of the key, which Bun serves
	// from that module, sees what the body has filled so far, as natively. With
	// nothing there, the body's own module goes there before the body runs, so
	// that a cycle's owned require is served from it rather than making another
	// (bun:loader's `requireWithOwner` keeps a module that `loadKey`'s own load
	// put there when its evaluation started).
	const cache = bunRequireCacheOf();
	const listed = cache[metadata.key];
	const module: NodeJS.Module = isUnloadedRequireRecord(listed) ? listed : new NativeNodeModule(metadata.key);
	const placed = !listed;
	if (placed) cache[metadata.key] = module;
	module.filename = definition.filename;
	module.id = definition.filename;
	module.path = definition.dirname;
	module.require = graphRequire;
	module.loaded = true;
	context.cache.set(modulePath, module);
	context.evaluating.add(modulePath);
	let bodyRuns = false;
	try {
		const execute = definition.hasImportMeta
			? new Function(...COMMONJS_WRAPPER_PARAMETERS, COMMONJS_IMPORT_META_PARAMETER, definition.source)
			: new Function(...COMMONJS_WRAPPER_PARAMETERS, definition.source);
		const { filename, dirname } = definition;
		if (definition.hasImportMeta) {
			// The sixth argument, which Bun passes only to a file with `import.meta`.
			const meta = mintNativeImportMeta(metadata.key, requireOfNativeLayout(nativeRequire, ownedRequire));
			bodyRuns = true;
			execute.call(module.exports, module.exports, graphRequire, module, filename, dirname, meta);
		} else {
			bodyRuns = true;
			execute.call(module.exports, module.exports, graphRequire, module, filename, dirname);
		}
		return module.exports;
	} catch (error) {
		context.cache.delete(modulePath);
		// Bun drops the module of a CommonJS file whose evaluation threw from its
		// require map, so the next reach runs the file again.
		if (placed && cache[metadata.key] === module) delete cache[metadata.key];
		if (bodyRuns && imported) context.rejected.set(modulePath, error);
		throw error;
	} finally {
		context.evaluating.delete(modulePath);
		delete metadata.definition;
	}
}

/** Public bridge registration stays first-wins across host module instances. */
function evaluateGraphCommonJsByPath(modulePath: string): unknown {
	const { sourcePath, rank } = splitLoadKey(modulePath);
	const owner = rank ? legacyPiLoads.get(rank) : selectUnownedLoad(sourcePath);
	if (!owner || !owner.graph.commonJs.has(sourcePath)) return createRequire(sourcePath)(sourcePath);
	return evaluateGraphCommonJs(sourcePath, owner);
}

/** The bundled host module of `omp-legacy-pi-bundled:<key>`, loaded before the graph runs ({@link primeLegacyPiRequire}). */
function bundledCommonJsHostModule(specifier: string): BundledModule {
	const moduleKey = specifier.slice(BUNDLED_VIRTUAL_SCHEME.length);
	const bundledModule = loadedBundledModules[moduleKey];
	if (!bundledModule) {
		throw new Error(`Missing bundled CommonJS host module: ${moduleKey}`);
	}
	return bundledModule;
}

/**
 * The target that the loader's own resolver finds for `specifier` from
 * `basePath`, as it finds a pinned `require()` target
 * ({@link resolveExtensionCommonJsRequire}): the realpath of a relative,
 * `#imports` or bare specifier's file, or the virtual specifier of a bundled
 * host module once loaded. Null for any other specifier, or one it does not
 * resolve.
 */
function resolveFromBase(specifier: string, basePath: string): string | null {
	if (!specifier.startsWith(".") && !specifier.startsWith("#") && !isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}
	let resolved: string | null;
	try {
		resolved = resolveExtensionCommonJsRequire(specifier, basePath);
	} catch {
		// Unresolvable here: native resolution reports it.
		return null;
	}
	return resolved !== null && path.isAbsolute(resolved) ? realpathOrSelf(resolved) : resolved;
}

/**
 * Give the owner's key of a graph CommonJS file the context's own record once
 * the context no longer evaluates the file, as Bun's key of a CommonJS file
 * holds its CommonJS record as soon as the file has run. The evaluator puts
 * the body's module there when it finds the key empty
 * ({@link evaluateGraphCommonJs}), so this puts it back only where user code
 * emptied the key since. A value under the key stays: a Bun module, which a
 * load table's answer then fills ({@link commonJsAnswer}), or any other value,
 * which that answer replaces with a new module. Bun's `require.cache` answers
 * the read of an empty key whose import has run with a stored module of that
 * import's namespace, as it answers any native read of it, so a later
 * `require` gets the namespace, as native Bun's does after the same steps.
 */
function publishGraphCommonJsRecord(load: LegacyPiLoad, graphPath: string): void {
	const module = load.commonJs.cache.get(graphPath);
	if (!module || load.commonJs.evaluating.has(graphPath)) return;
	const key = load.commonJs.modules.get(graphPath)?.key ?? loadRecordKey(load, graphPath);
	const cache = bunRequireCacheOf();
	if (!cache[key]) cache[key] = module;
}

/**
 * Every call form of an owned function closes over one prepared context.
 * Bun resolves its request as that load's, once, from the function's own base
 * ({@link requireOwned}). A bundled host module comes from the registry once
 * loaded, and the load's `node:module` and other builtins as Bun gives them.
 */
function graphRequireCall(nativeRequire: NodeJS.Require, load: LegacyPiLoad | undefined) {
	return (specifier: string, ...rest: unknown[]): unknown => {
		if (typeof specifier !== "string") return nativeRequire(specifier);
		if (isBundledVirtualSpecifier(specifier)) return bundledCommonJsHostModule(specifier);
		if (!load) return nativeRequire(specifier);
		if (isNodeModuleName(specifier)) return loadNodeModule(nativeRequire(specifier), load);
		if (isBuiltinSpecifier(specifier)) return nativeRequire(specifier);
		const hostCopy = hostCopyKey(specifier);
		if (
			hostCopy !== null &&
			isBundledVirtualSpecifier(hostCopy) &&
			hostCopy.slice(BUNDLED_VIRTUAL_SCHEME.length) in loadedBundledModules
		) {
			return bundledCommonJsHostModule(hostCopy);
		}
		return requireOwned(load, nativeRequire, specifier, rest);
	};
}

/**
 * Bun's `require` of `specifier` through `nativeRequire`, owned by `load`: the
 * user's resolve hooks, the load's `table.resolve` ({@link resolveForLoad}) and
 * Bun's own resolution, once, from that function's base. A file of a load goes
 * to its graph CommonJS evaluator, or is served under its key as Bun's own
 * `require` serves it ({@link requireUnderKeyOf}); any other target continues
 * as Bun's own `require` continues.
 */
function requireOwned(
	load: LegacyPiLoad,
	nativeRequire: NodeJS.Require,
	specifier: string,
	rest: readonly unknown[],
): unknown {
	const loadKey = (key: string, attribution: OwnedLoad): unknown => {
		const { sourcePath, rank } = splitLoadKey(key);
		const owner = rank === null ? undefined : legacyPiLoads.get(rank);
		if (!owner?.graph.commonJs.has(sourcePath)) return requireUnderKeyOf(key, sourcePath, owner, attribution);
		return evaluateGraphCommonJs(sourcePath, owner, false, attribution);
	};
	return Reflect.apply(bunLoader().requireWithOwner, undefined, [
		load.ownerKey,
		nativeRequire,
		specifier,
		loadKey,
		...rest,
	]);
}

/** Typed requests and hook/handler steps keep Bun's selection; only untyped loader steps may use graph ES text. */
function requireUnderKeyOf(
	key: string,
	sourcePath: string,
	owner: LegacyPiLoad | undefined,
	attribution: OwnedLoad,
): unknown {
	const loader = bunLoader();
	return attribution.requireUnderKey(key, (type, referrer): OwnedStep => {
		const step = loader.requireStep(sourcePath, type, referrer);
		if (type !== undefined || "decision" in step || "handler" in step) return step;
		const answer =
			owner?.graph.modules.has(sourcePath) &&
			!owner.graph.commonJs.has(sourcePath) &&
			!isEsModuleRecord(bunRequireCacheOf()[key])
				? esModuleAnswer(sourcePath, pendingGraphSources.get(key))
				: null;
		return answer ? { decision: answer } : step;
	});
}

/** Only the actual builtin value is adapted; lookalike user objects pass through. */
const loadNodeModules = new WeakMap<LegacyPiLoad, object>();

function loadNodeModule(value: unknown, owner: LegacyPiLoad): unknown {
	if (value !== NativeNodeModule) return value;
	let bound = loadNodeModules.get(owner);
	if (!bound) {
		const createRequireOfLoad = bindGraphCreateRequire(createRequire, owner.rank);
		const proxy: object = new Proxy(NativeNodeModule, {
			get: (target, key, receiver) => {
				if (key === "createRequire") return createRequireOfLoad;
				const member: unknown = Reflect.get(target, key, receiver);
				return member === NativeNodeModule ? proxy : member;
			},
		});
		bound = proxy;
		loadNodeModules.set(owner, bound);
	}
	return bound;
}

/** Bind a listed builtin acquisition, never an opaque external acquisition. */
function bindNodeModule(nativeModule: unknown, rank: string): unknown {
	const owner = legacyPiLoads.get(rank);
	return owner ? loadNodeModule(nativeModule, owner) : nativeModule;
}

/**
 * The file that a `createRequire` base names, as Node reads it: an absolute
 * path or a `file:` URL, and for a directory (a trailing separator) a file in
 * it, as Node's own `noop.js`. Undefined for a base that names no file, whose
 * `require` resolves natively.
 */
function createRequireBasePath(base: string | URL): string | undefined {
	let filePath: string;
	try {
		filePath = typeof base === "string" && path.isAbsolute(base) ? base : url.fileURLToPath(base);
	} catch {
		return undefined;
	}
	return /[\\/]$/.test(filePath) ? path.join(filePath, "noop.js") : filePath;
}

/** The factories that {@link bindGraphCreateRequire} made: a factory keeps the load it was bound to. */
const boundCreateRequires = new WeakSet<typeof createRequire>();

/** Preserve the factory's base and native members while binding its returned capability. */
function bindGraphCreateRequire(nativeCreateRequire: typeof createRequire, tag: string): typeof createRequire {
	if (boundCreateRequires.has(nativeCreateRequire)) return nativeCreateRequire;
	const factory: typeof createRequire = base => {
		const nativeRequire = nativeCreateRequire(base);
		const load = legacyPiLoads.get(tag);
		const basePath = createRequireBasePath(base);
		const resolve = Object.assign(
			(request: string, options?: { paths?: string[] | undefined }): string =>
				(options === undefined && basePath !== undefined ? resolveFromBase(request, basePath) : null) ??
				nativeRequire.resolve(request, options),
			{ paths: (request: string) => nativeRequire.resolve.paths(request) },
		);
		return Object.assign(graphRequireCall(nativeRequire, load), {
			resolve,
			cache: nativeRequire.cache,
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		});
	};
	boundCreateRequires.add(factory);
	return factory;
}

/**
 * The `require` of the module of `load` at `modulePath`, which `table.require`
 * gives for its key: an ES module's lexical `require` and `import.meta.require`,
 * laid out as Bun lays out `import.meta.require` ({@link requireOfNativeLayout}).
 * No owner lookup depends on a later walk or an unowned selector.
 */
function loadBoundRequire(modulePath: string, load: LegacyPiLoad): NodeJS.Require {
	const nativeRequire = createRequire(modulePath);
	return requireOfNativeLayout(nativeRequire, graphRequireCall(nativeRequire, load));
}

/**
 * An `import()` of a graph module whose options only run time reads
 * ({@link ExtensionSpecifierReference.runtimeImport}). It reads the options
 * once, as Bun's `import()` does: their `with`, then its own keys, the
 * descriptor of each string key, and each enumerable key's value in order up
 * to the first that is no string. It then imports through the module's own
 * `import()` (`load`), with a copy of what it read: for a `type` that
 * {@link NATIVE_ASSET_TYPES} holds, the key of `assetPath` for a typed import
 * in the load of `rank` ({@link typedImportKey}), or the file's URL where the
 * load makes no such key; else `codeSpecifier`, so that code keeps the record
 * of the module's other imports of the file. Bun checks the copy as it checks
 * options, so it refuses invalid options with its own error, and no getter of
 * the options runs twice.
 */
function importWithRuntimeOptions(
	codeSpecifier: string,
	assetPath: string,
	rank: string | null,
	load: (specifier: string, options?: unknown) => Promise<unknown>,
	options: unknown,
): Promise<unknown> {
	try {
		// Bun reads nothing of options that are no object, and refuses all but `undefined`.
		if (!isObjectValue(options)) return load(codeSpecifier, options);
		const attributes: unknown = Reflect.get(options, "with");
		if (attributes === undefined) return load(codeSpecifier);
		if (!isObjectValue(attributes)) return load(codeSpecifier, { with: attributes });
		const keys = Reflect.ownKeys(attributes).filter(
			(key): key is string =>
				typeof key === "string" && Reflect.getOwnPropertyDescriptor(attributes, key)?.enumerable === true,
		);
		const read: Record<string, unknown> = Object.create(null);
		for (const key of keys) {
			const value: unknown = Reflect.get(attributes, key);
			read[key] = value;
			if (typeof value !== "string") return load(codeSpecifier, { with: read });
		}
		const type = read.type;
		if (typeof type !== "string" || !NATIVE_ASSET_TYPES.has(type)) return load(codeSpecifier, { with: read });
		const owner = rank === null ? undefined : legacyPiLoads.get(rank);
		const key = owner ? typedImportKey(owner, assetPath) : null;
		return load(key ?? toImportSpecifier(assetPath), { with: read });
	} catch (error) {
		return Promise.reject(error);
	}
}

/**
 * The file that Bun's `import()` loads for `specifier` in the CommonJS file at
 * `importerPath`, found by Bun's resolver from that file's directory and from
 * no other place. Where Bun cannot resolve it there, this throws Bun's own
 * error for it, which names the file by `importerKey`, its key in the load,
 * as Bun's messages name each file that the loader serves.
 */
function resolveFromCommonJsFile(specifier: string, importerPath: string, importerKey: string): string {
	const directory = path.dirname(importerPath);
	try {
		return Bun.resolveSync(specifier, directory);
	} catch (error) {
		// That error names the directory, as Bun names whatever it resolves
		// from. Asked from the key, it names the key; it reads the key as a
		// directory, so that call only supplies the error, and an answer from it
		// is never taken. A relative path that climbs out of that directory can
		// find from the key a file that the file's own directory does not (`../x`
		// beside the file), so it is asked next for the path that the specifier
		// names from the directory, which does not resolve either.
		const candidates = specifier.startsWith(".") ? [specifier, path.resolve(directory, specifier)] : [specifier];
		let named: unknown = error;
		for (const candidate of candidates) {
			try {
				Bun.resolveSync(candidate, importerKey);
			} catch (keyedError) {
				named = keyedError;
				break;
			}
		}
		throw named;
	}
}

/**
 * Evaluate the original specifier and options once. A computed reach adds no
 * graph edge, but a known target still uses the originating context's key.
 * A package root with no `exports` map resolves as Bun resolves it at run
 * time ({@link resolveNativePackageRoot}), where a static import or a literal
 * `import()` of a root with both `module` and `main` takes `module` first.
 * In a CommonJS graph file, a relative, `#imports`, absolute, `file:` or bare
 * specifier whose target is outside the graph resolves from that file's own
 * directory, as Bun's `import()` there resolves it, and imports that file by
 * its plain URL ({@link resolveFromCommonJsFile}). Where it does not resolve
 * there, the options are read once, in Bun's order
 * ({@link importWithRuntimeOptions}): a value that a getter throws rejects the
 * import as it is; else Bun checks the copy, refuses invalid options with its
 * own TypeError, and leaves the resolution error for valid ones.
 * A TypeBox specifier, and a legacy `@(scope)/pi-*` specifier whose canonical
 * target is outside the graph, import the host's surface as a load's table
 * gives it ({@link hostCopyKey}): the target's file URL, or its bundled virtual
 * specifier as it is, which no load tags or keys, so that both reaches get one
 * module. Bun's resolve hook
 * does not see this `import()`. A legacy specifier with no host surface goes
 * to native import as written.
 * Native import validates the options, or the copy of them, and supplies
 * unsupported errors.
 */
function importComputed(
	rank: string,
	importerPath: string,
	nativeImport: (specifier: string, options?: unknown) => Promise<unknown>,
	specifier: unknown,
	options?: unknown,
): Promise<unknown> {
	try {
		const text = `${specifier}`;
		const owner = legacyPiLoads.get(rank);
		if (!owner) return nativeImport(text, options);
		if (isNodeModuleName(text)) {
			// Validate the original builtin import first. Its attributes must
			// not reinterpret the adapter's physical file as an asset.
			return nativeImport(text, options).then(() => nativeImport(nodeModuleSource(importerPath, rank)));
		}
		if (isBuiltinSpecifier(text)) return nativeImport(text, options);
		if (TYPEBOX_SHIM_PATH && TYPEBOX_SPECIFIER_FILTER.test(text)) {
			return nativeImport(toImportSpecifier(TYPEBOX_SHIM_PATH), options);
		}
		let resolved: string | null = null;
		let canonicalTarget: string | null = null;
		try {
			const remapped = remapLegacyPiSpecifier(text);
			if (remapped) {
				resolved = canonicalTarget = resolveCanonicalPiSpecifier(remapped);
			} else {
				resolved = resolveGraphImport(text, importerPath, "native");
				resolved ??= nativeAssetTarget(text, importerPath, resolved);
			}
		} catch {
			// Native import reports resolution failures, with its own error.
		}
		let physical = resolved === null ? null : realpathOrSelf(resolved);
		let code = text;
		if (physical !== null && owner.graph.modules.has(physical)) {
			code = loadRecordKey(owner, physical);
		} else if (canonicalTarget !== null) {
			// The static rewrite keys no host target outside the graph: it imports
			// the target's file URL, or its bundled virtual specifier as it is, and
			// the options go to native import once, as written.
			return nativeImport(toImportSpecifier(canonicalTarget), options);
		} else if (
			owner.graph.commonJs.has(importerPath) &&
			!isHostServedSpecifier(text) &&
			(text.startsWith(".") ||
				text.startsWith("#") ||
				text.startsWith("file:") ||
				path.isAbsolute(text) ||
				isBareExtensionDependencySpecifier(text))
		) {
			// A CommonJS body runs in a function that the loader compiles, whose
			// own `import()` resolves from the loader's module. Resolve from the
			// file's directory alone instead, not with the loader's own answer,
			// which can come from elsewhere (a workspace member), and import the
			// target by its plain URL, Bun's own record of it.
			let target: string;
			try {
				target = resolveFromCommonJsFile(text, importerPath, loadRecordKey(owner, importerPath));
			} catch (error) {
				// Bun reads and checks an import's options before it resolves the
				// specifier. Read them once, in Bun's order (`importWithRuntimeOptions`):
				// a value that a getter throws rejects the import as it is. Bun then
				// checks the copy, for a path below the CommonJS file, which cannot
				// exist: it refuses invalid options with its own TypeError, which
				// wins; any other refusal leaves the resolution error.
				const check = path.join(importerPath, "options-check.mjs");
				return importWithRuntimeOptions(
					toImportSpecifier(check),
					check,
					null,
					(checked, copy) =>
						nativeImport(checked, copy).then(
							() => {
								throw error;
							},
							(optionsError: unknown) => {
								throw optionsError instanceof TypeError ? optionsError : error;
							},
						),
					options,
				);
			}
			physical = path.isAbsolute(target) ? realpathOrSelf(target) : null;
			code =
				physical === null
					? target
					: owner.graph.modules.has(physical)
						? loadRecordKey(owner, physical)
						: toImportSpecifier(target);
		} else if (physical === null) {
			return nativeImport(text, options);
		}
		if (physical !== null && isNativeAssetTarget(physical)) {
			return importWithRuntimeOptions(code, physical, owner.rank, nativeImport, options);
		}
		return nativeImport(code, options);
	} catch (error) {
		return Promise.reject(error);
	}
}

/**
 * Register {@link evaluateGraphCommonJsByPath} as the graph-owned CommonJS require
 * bridge, {@link bindGraphCreateRequire} for rewritten `createRequire` calls
 * and values, {@link bindNodeModule} for rewritten `node:module` values,
 * {@link importWithRuntimeOptions} for an `import()` whose options only run
 * time reads, and {@link importComputed} for a computed `import()`, on
 * `globalThis`, first-wins: a slot that already holds a value keeps it. Only
 * the CommonJS rewrite calls them.
 */
function registerBridgesAsOwner(): void {
	const bridges: ReadonlyArray<readonly [string, unknown]> = [
		[COMMONJS_REQUIRE_GLOBAL, evaluateGraphCommonJsByPath],
		[BIND_CREATE_REQUIRE_GLOBAL, bindGraphCreateRequire],
		[BIND_NODE_MODULE_GLOBAL, bindNodeModule],
		[IMPORT_WITH_OPTIONS_GLOBAL, importWithRuntimeOptions],
		[IMPORT_COMPUTED_GLOBAL, importComputed],
	];
	for (const [key, bridge] of bridges) {
		if (!Reflect.get(globalThis, key)) Reflect.set(globalThis, key, bridge);
	}
}

/** The public load and install operations of the first loader record in a realm ({@link claimLoaderOwner}). */
interface LegacyPiLoaderOwner {
	loadLegacyPiModule(resolvedPath: string, options?: { reload?: boolean }): Promise<unknown>;
	installLegacyPiSpecifierShim(): void;
	ensureGraphCommonJsRequireRegistered(): void;
}

const LOADER_OWNER = Symbol.for("omp.legacyPiLoader.owner");

/**
 * One realm can hold two records of this module: a source-link install
 * evaluates its `src/` copy beside the host bundle. The first record to run
 * this puts its operations in the slot; a later record finds them and calls
 * them for every public load and install, before any work of its own. Ranks,
 * the canonical memo, retained contexts, in-flight and eligible selectors,
 * per-context CommonJS state, hook and source publication, hook and shim
 * flags, plain and native record ledgers, builtin adapters and default-shape
 * and cache views therefore exist once, in the first record, whose operations
 * the five bridges also hold. Each record keeps its own advisory parse and
 * resolution caches.
 */
function claimLoaderOwner(): LegacyPiLoaderOwner {
	const holder = globalThis as { [LOADER_OWNER]?: LegacyPiLoaderOwner };
	holder[LOADER_OWNER] ??= {
		loadLegacyPiModule: loadAsOwner,
		installLegacyPiSpecifierShim: installShimAsOwner,
		ensureGraphCommonJsRequireRegistered: registerBridgesAsOwner,
	};
	return holder[LOADER_OWNER];
}

const loaderOwner = claimLoaderOwner();

/**
 * Fill each empty bridge slot with the first loader record's operation
 * ({@link registerBridgesAsOwner}). A slot that already holds a value, the
 * first record's or a host's, keeps it.
 */
export function ensureGraphCommonJsRequireRegistered(): void {
	loaderOwner.ensureGraphCommonJsRequireRegistered();
}

ensureGraphCommonJsRequireRegistered();

let legacyPiLoadTag = 0;

function nextLegacyPiLoadTag(): string {
	legacyPiLoadTag = Math.max(legacyPiLoadTag + 1, Date.now());
	return String(legacyPiLoadTag);
}

/**
 * Every call creates a context, except repeated canonical reload:false calls.
 * Only prepared contexts enter this table. Metadata stays for late owned calls;
 * source bodies and unused preparation snapshots do not.
 */
interface LegacyPiLoad {
	readonly rank: string;
	readonly mode: "default" | "memo";
	readonly taggedModules: ReadonlySet<string>;
	readonly graph: GraphFiles;
	readonly commonJs: CommonJsContext;
	/** A key under the load's own query, by which an owned `require` names its load to Bun ({@link requireOwned}). */
	readonly ownerKey: string;
	/** What the load's table keeps of each text that Bun runs under each of its keys, by text number ({@link recordLoadText}). */
	readonly texts: Map<string, Map<number, LoadText>>;
}

/** What a load's table keeps of one text that Bun runs under one of its keys. */
interface LoadText {
	/** The stack-trace positions of the text's owned `process.getBuiltinModule` calls. */
	readonly builtinCalls: ReadonlySet<string>;
	/** The stack-trace positions of the text's literal `import()` calls of a bare or `#imports` specifier. */
	readonly packageCalls: ReadonlySet<string>;
	/** The bare and `#imports` specifiers that the text imports statically. */
	readonly packageImports: ReadonlySet<string>;
}

const legacyPiLoads = new Map<string, LegacyPiLoad>();
const earliestLoadByPath = new Map<string, LegacyPiLoad>();
const memoLegacyPiLoads = new Map<string, Promise<unknown>>();
const inFlightLegacyPiLoads = new Set<LegacyPiLoad>();

/**
 * The host copy of a host-served specifier (a legacy `@(scope)/pi-*` package or
 * TypeBox): the key of the record that every importer of it binds, its bundled
 * virtual module or its file. Null for any other specifier, and for one whose
 * host surface does not resolve, which an installed peer then serves.
 */
function hostCopyKey(specifier: string): string | null {
	let resolved: string | null = null;
	const remapped = remapLegacyPiSpecifier(specifier);
	if (remapped) {
		try {
			resolved = resolveCanonicalPiSpecifier(remapped);
		} catch {
			// No host surface: an installed peer serves the specifier.
		}
	}
	if (!resolved && TYPEBOX_SHIM_PATH && TYPEBOX_SPECIFIER_FILTER.test(specifier)) resolved = TYPEBOX_SHIM_PATH;
	if (!resolved) return null;
	return isBundledVirtualSpecifier(resolved) ? resolved : realpathOrSelf(resolved);
}

/**
 * The key of `target` in `load` when the load's graph holds it, else `target`
 * itself; null for a target outside the graph whose real path holds `?`, which
 * keeps Bun's own resolution.
 */
function keyInLoad(load: LegacyPiLoad, target: string): string | null {
	if (load.graph.modules.has(target)) return loadRecordKey(load, target);
	return target.includes("?") ? null : target;
}

function keyed(key: string | null): Resolved | null {
	return key === null ? null : { key };
}

/**
 * The answer for the host copy `hostCopy` of a host-served specifier: its
 * bundled virtual module, its key in `load` where the load's graph holds it,
 * else the file; no answer for a file whose real path holds `?`, which keeps
 * Bun's own resolution of the specifier.
 */
function hostCopyAnswer(hostCopy: string, load: LegacyPiLoad | null): { key: string } | null {
	if (isBundledVirtualSpecifier(hostCopy)) return { key: hostCopy };
	if (load?.graph.modules.has(hostCopy)) return { key: loadRecordKey(load, hostCopy) };
	return hostCopy.includes("?") ? null : { key: hostCopy };
}

/** Test seam: the plain table's answer for the host copy `hostCopy` ({@link hostCopyAnswer}). */
export function __hostCopyAnswerForTests(hostCopy: string): { key: string } | null {
	return hostCopyAnswer(hostCopy, null);
}

/**
 * Whether `specifier` is, character for character, a key that `load` makes for
 * a file: a graph file's key in the load, or another file's key for a typed
 * import ({@link typedImportKey}). The loader writes such keys into the texts
 * it pins and passes them to `import()`; such a key names its file also where
 * the file's path holds `?`, which a resolution of it would cut at that `?`.
 */
function isKeyOfLoad(load: LegacyPiLoad, specifier: string): boolean {
	const { sourcePath, rank } = splitLoadKey(specifier);
	return (
		rank === load.rank &&
		path.isAbsolute(sourcePath) &&
		typedImportKey(load, realpathOrSelf(sourcePath)) === specifier
	);
}

/**
 * `table.resolve` of `load`: where an import in the own text of one of its
 * modules goes, or, for an owned `require` ({@link requireOwned}), where that
 * `require` goes, once the user's resolve hooks answered `user`; `mode` is the
 * request's own, which Bun gives with each call, and `site` an `import()`'s
 * place in the text Bun runs. A key the load made gets itself, a graph file of
 * the load its key, a host-served package its host copy, a typed import the
 * load's key for it ({@link typedImportKey}), `node:module` the load's own and
 * an owned `require` of a file outside the graph the record that a `require`
 * of its plain path from code that no load owns binds
 * ({@link unownedRequireAnswer}); null is Bun's own resolution.
 */
function resolveForLoad(
	load: LegacyPiLoad,
	specifier: string,
	referrer: string,
	type: string | null,
	user: string | null,
	mode: ResolveMode,
	site: ImportSite | null,
): Resolved | null {
	const importerPath = realpathOrSelf(splitLoadKey(referrer).sourcePath);
	if (user !== null) {
		const target = realpathOrSelf(user);
		if (load.graph.modules.has(target)) return { key: loadRecordKey(load, target) };
		return mode === "require" ? unownedRequireAnswer(target) : null;
	}
	if (isKeyOfLoad(load, specifier)) return { key: specifier };
	if (isNodeModuleName(specifier)) return type === null ? { boundModule: true } : null;
	if (isBuiltinSpecifier(specifier)) return null;
	const hostCopy = hostCopyKey(specifier);
	if (hostCopy !== null) return hostCopyAnswer(hostCopy, load);
	return mode === "require"
		? resolveRequireInLoad(load, specifier, importerPath)
		: resolveImportInLoad(load, specifier, importerPath, type, site);
}

/**
 * The key of the graph file that an import of `importerPath` in `load` reaches,
 * as the graph's imports resolve. A `type` of a native asset gives the load's
 * key for a typed import of the file ({@link typedImportKey}). A bare or
 * `#imports` target outside the graph keeps the loader's own resolution, and a
 * relative or absolute one Bun's own ({@link noteOwnImportFallback}); a
 * relative non-source target of an import with any other type, and of an
 * untyped import from a tagged importer, gets the key that a typed import of
 * it gets. A package root with no `exports` map gets its `module`
 * target for an `import()` whose site is a literal call of the text that Bun
 * numbered at that site, and for a static import, which has no site, of the
 * importer's newest text; any other import gets its native target.
 */
function resolveImportInLoad(
	load: LegacyPiLoad,
	specifier: string,
	importerPath: string,
	type: string | null,
	site: ImportSite | null,
): Resolved | null {
	if (type !== null && NATIVE_ASSET_TYPES.has(type)) {
		const target = nativeAssetTarget(specifier, importerPath);
		if (target) return keyed(typedImportKey(load, target));
	}
	if (specifier.startsWith("#") || isBareExtensionDependencySpecifier(specifier)) {
		const texts = load.texts.get(loadRecordKey(load, importerPath));
		const literal =
			site === null
				? newestLoadText(texts)?.packageImports.has(specifier) === true
				: texts?.get(site.text)?.packageCalls.has(`${site.line}:${site.column}`) === true;
		const target = resolveGraphImport(specifier, importerPath, literal ? "module-first" : "native");
		if (target === null) return null;
		const physical = realpathOrSelf(target);
		if (!load.graph.modules.has(physical)) noteOwnImportFallback(physical);
		return keyed(keyInLoad(load, physical));
	}
	if (RELATIVE_SPECIFIER.test(specifier) && !specifier.includes("?")) {
		const target = resolveGraphImport(specifier, importerPath);
		if (target !== null) {
			if (load.graph.modules.has(target)) return { key: loadRecordKey(load, target) };
			noteOwnImportFallback(target);
			return null;
		}
		if (type === null && !load.taggedModules.has(importerPath)) return null;
		try {
			const asset = Bun.resolveSync(specifier, path.dirname(importerPath));
			return hasSourceModuleExtension(asset) ? null : keyed(typedImportKey(load, realpathOrSelf(asset)));
		} catch {
			return null;
		}
	}
	if (isAbsoluteOrFileUrlSpecifier(specifier)) {
		const target = resolveAbsoluteOrFileUrlImport(specifier, importerPath);
		if (target === null) return null;
		if (load.graph.modules.has(target)) return { key: loadRecordKey(load, target) };
		noteOwnImportFallback(target);
		return null;
	}
	return null;
}

/**
 * Note `target`, a file outside the graph of a load whose own text imports it,
 * where the plain table holds it and no record of its plain path exists yet:
 * the import leaves it to Bun's own load, whose record belongs to the importing
 * file ({@link ownImportPlainRecords}).
 */
function noteOwnImportFallback(target: string): void {
	if (keptGraphModules.has(target) && !isCanonicalHostFile(target) && priorPlainPathRecord(target) === undefined) {
		ownImportPlainRecords.add(target);
	}
}

/**
 * The key of the graph file that an owned `require` from `basePath` in `load`
 * reaches, as the loader resolves a `require()` target
 * ({@link resolveExtensionCommonJsRequire}); for a target outside the graph,
 * the record that a `require` of its plain path from code that no load owns
 * binds ({@link unownedRequireAnswer}). A key the load pinned never gets here
 * ({@link isKeyOfLoad}), and the loader splits no other specifier.
 */
function resolveRequireInLoad(load: LegacyPiLoad, specifier: string, basePath: string): Resolved | null {
	let target: string | null;
	try {
		target = resolveExtensionCommonJsRequire(specifier, basePath);
	} catch {
		return null;
	}
	if (target === null || !path.isAbsolute(target)) return null;
	const physical = realpathOrSelf(target);
	return load.graph.modules.has(physical) ? { key: loadRecordKey(load, physical) } : unownedRequireAnswer(physical);
}

/**
 * Where an owned `require` of `target`, a file outside its load's graph, goes:
 * Bun's own `require` asks the plain table's `record` only for a `require` that
 * no load owns, so this answers the key that `record` gives for a path the
 * plain table holds ({@link unownedRecordKey}), and null, Bun's own load of
 * the path, for any other.
 */
function unownedRequireAnswer(target: string): Resolved | null {
	return keptGraphModules.has(target) && !isCanonicalHostFile(target) ? unownedRecordKey(target) : null;
}

/**
 * `table.load` of `load`: a user hook's decision as it is; a graph CommonJS
 * file through its evaluator; a key of the load for another load's graph file
 * its plain record; an ES graph file that Bun could compile as CommonJS, the
 * file as an ES module ({@link esModuleAnswer}); an ES graph file of the load in
 * flight whose file no longer holds the text its walk read, that text
 * ({@link pendingGraphSources}); null, Bun's read of the file's own text, for
 * the rest.
 */
function loadForLoad(load: LegacyPiLoad, key: string, user: Contents | null, text: number): TableAnswer | null {
	if (user !== null) {
		if ("contents" in user) {
			// Bun runs a hook's code with the path's own loader where it names none.
			const loader = user.loader ?? getLoader(splitLoadKey(key).sourcePath);
			if (isJavaScriptLoader(loader)) {
				const source = typeof user.contents === "string" ? user.contents : new TextDecoder().decode(user.contents);
				recordLoadText(load, key, text, source, loader);
			}
		}
		return user;
	}
	const served = servedGraphModule(key);
	if (!load.graph.modules.has(served.sourcePath)) {
		return keptGraphModules.has(served.sourcePath) ? servePlainPathRecord(served) : null;
	}
	if (load.graph.commonJs.has(served.sourcePath)) {
		// A require of the key in progress holds its unloaded record there, and a
		// body that throws under a require runs again on the next one.
		return serveGraphCommonJsModule(served, load, !isUnloadedRequireRecord(bunRequireCacheOf()[key]));
	}
	const walk = pendingGraphSources.get(key);
	pendingGraphSources.delete(key);
	const answer = esModuleAnswer(served.sourcePath, walk);
	if (answer) recordLoadText(load, key, text, answer.contents, answer.loader);
	return answer;
}

/**
 * A pending load's walk text, else the file's current text, for a load's ES
 * graph file. One `export {};` line keeps the ES kind when Bun's require or
 * import would compile the text as CommonJS. Null lets Bun type and compile
 * its own read when no line is needed and disk holds the same text. Text Bun
 * cannot parse is served unchanged; an unreadable file after settlement gives
 * null.
 */
function esModuleAnswer(
	sourcePath: string,
	walk: ExtensionGraphSources | undefined,
): { contents: string; loader: JavaScriptLoader } | null {
	let source: string;
	if (walk) {
		source = walk.readSync(sourcePath);
	} else {
		try {
			source = readSourceSync(sourcePath);
		} catch {
			return null;
		}
	}
	const loader = getLoader(sourcePath);
	let needsLine: boolean;
	try {
		const facts = getExtensionSourceAnalysis(source, sourcePath).kindFacts;
		const context = {
			extension: path.extname(sourcePath).toLowerCase(),
			packageType: nearestPackageType(sourcePath),
			compilerOptions: STARTUP_COMPILER_OPTIONS,
		};
		// Bun's import and require decide the kinds of some extensions by different rules.
		needsLine =
			nativeModuleKind(facts, { ...context, reach: "require" }) === "commonjs" ||
			nativeModuleKind(facts, { ...context, reach: "import" }) === "commonjs";
	} catch {
		// Bun can accept syntax Babel rejects, and the line changes nothing for ES text.
		needsLine = true;
	}
	if (needsLine) {
		try {
			exportScanner(loader).scan(source);
		} catch {
			return { contents: source, loader };
		}
		return { contents: `${source}\nexport {};\n`, loader };
	}
	if (!walk) return null;
	try {
		if (readSourceSync(sourcePath) === source) return null;
	} catch {
		// A file that is gone or unreadable now still has the walk's text.
	}
	return { contents: source, loader };
}

/** The loaders of JavaScript-family texts, and an extension whose Babel syntax ({@link parserPlugins}) each reads. */
const LOADER_PARSE_EXTENSIONS = { js: ".mjs", jsx: ".jsx", ts: ".ts", tsx: ".tsx" } as const;

type JavaScriptLoader = keyof typeof LOADER_PARSE_EXTENSIONS;

function isJavaScriptLoader(loader: string): loader is JavaScriptLoader {
	return Object.hasOwn(LOADER_PARSE_EXTENSIONS, loader);
}

/**
 * Keep what `load`'s table needs of text number `text` of `key`, the text Bun
 * runs with `loader`: the positions of its owned calls and of its literal
 * `import()` calls of a package, the packages it imports statically, and its
 * default shape.
 */
function recordLoadText(
	load: LegacyPiLoad,
	key: string,
	text: number,
	source: string,
	loader: JavaScriptLoader = getLoader(splitLoadKey(key).sourcePath),
): void {
	const { sourcePath } = splitLoadKey(key);
	// Babel reads a file's syntax from its extension, so a text that Bun
	// compiles with another loader than its path's is read as a path of that
	// loader's extension.
	const parsePath = getLoader(sourcePath) === loader ? sourcePath : `${sourcePath}${LOADER_PARSE_EXTENSIONS[loader]}`;
	let analysis: ExtensionSourceAnalysis | null = null;
	try {
		analysis = getExtensionSourceAnalysis(source, parsePath);
	} catch {
		// Bun reports the text's own syntax error, and the text runs nothing.
	}
	let texts = load.texts.get(key);
	if (!texts) {
		texts = new Map();
		load.texts.set(key, texts);
	}
	texts.set(
		text,
		analysis
			? {
					builtinCalls: ownedCallSites(source, parsePath, analysis.builtinGetterCalls),
					...packageImportsOf(source, parsePath, analysis),
				}
			: { builtinCalls: new Set(), packageCalls: new Set(), packageImports: new Set() },
	);
	if (!servedDefaultExports.has(key)) {
		try {
			servedDefaultExports.set(key, exportsDefault(sourcePath, source, loader));
		} catch {
			// Bun reports the compilation error; no default shape is published.
		}
	}
}

/** The text that Bun numbered last among `texts`, whose static imports Bun links. */
function newestLoadText(texts: ReadonlyMap<number, LoadText> | undefined): LoadText | undefined {
	let newest: number | undefined;
	for (const text of texts?.keys() ?? []) {
		if (newest === undefined || text > newest) newest = text;
	}
	return newest === undefined ? undefined : texts?.get(newest);
}

/**
 * The `line:column` that a stack trace shows for code at `offset` of
 * `source`: a 1-based line and a 1-based column in UTF-16 units of the file's
 * text, which a byte-order mark does not move.
 */
function stackTracePosition(source: string, offset: number): string {
	let line = 1;
	let lineStart = source.charCodeAt(0) === 0xfeff ? 1 : 0;
	for (const lineBreak of source.slice(0, offset).matchAll(/\r\n?|[\n\u2028\u2029]/g)) {
		line++;
		lineStart = lineBreak.index + lineBreak[0].length;
	}
	return `${line}:${offset - lineStart + 1}`;
}

/**
 * The `line:column` that a stack trace shows for each owned call of `source`:
 * JavaScriptCore puts a call's position at its `(`, which Bun maps back through
 * its transpile's source map to the segment before it ({@link calleeSegmentOffset}).
 */
function ownedCallSites(source: string, importerPath: string, calls: readonly SourceSpan[]): Set<string> {
	const sites = new Set<string>();
	if (calls.length === 0) return sites;
	const { parseExpression }: typeof BabelParser = require("@babel/parser");
	const plugins = parserPlugins(importerPath);
	for (const call of calls) {
		let parsed: StructuralAstNode | null;
		try {
			parsed = asAstNode(parseExpression(source.slice(call.start, call.end), { plugins, errorRecovery: true }));
		} catch {
			continue;
		}
		const callee = parsed && isCallNode(parsed) ? asAstNode(parsed.callee) : null;
		const segment = callee ? calleeSegmentOffset(callee) : null;
		if (segment === null) continue;
		sites.add(stackTracePosition(source, call.start + segment));
	}
	return sites;
}

/**
 * The stack-trace positions of the literal `import()` calls of a bare or
 * `#imports` specifier in each text that {@link packageImportsOf} read, by the
 * key of the text's analysis ({@link extensionParseCacheKey}), so that the
 * same text under the same syntax is parsed for them once.
 */
const packageCallSites = new Map<string, ReadonlySet<string>>();

/**
 * The bare and `#imports` imports of `source`, read as a file at `parsePath`
 * and analysed as `analysis`: the stack-trace position of each literal
 * `import()` call, and the specifiers of its static imports. JavaScriptCore
 * puts an `import()` call's position at its `(`, which Bun maps back to the
 * call's `import` keyword, where the parser starts the call.
 */
function packageImportsOf(
	source: string,
	parsePath: string,
	analysis: ExtensionSourceAnalysis,
): Pick<LoadText, "packageCalls" | "packageImports"> {
	const packageImports = new Set<string>();
	const literalStarts = new Set<number>();
	for (const { kind, specifier, start, dynamic } of analysis.references) {
		if (kind !== "import" || (!specifier.startsWith("#") && !isBareExtensionDependencySpecifier(specifier))) continue;
		if (dynamic) literalStarts.add(start);
		else packageImports.add(specifier);
	}
	if (literalStarts.size === 0) return { packageCalls: new Set(), packageImports };
	const cacheKey = extensionParseCacheKey(source, parsePath);
	let packageCalls = packageCallSites.get(cacheKey);
	if (!packageCalls) {
		const calls = new Set<string>();
		// The stored analysis keeps each literal's span, not its call's.
		const importCalls = collectScopedAstNodes(
			parseExtensionSource(source, parsePath),
			node =>
				node.type === "ImportExpression" ||
				(node.type === "CallExpression" && asAstNode(node.callee)?.type === "Import"),
		);
		for (const { node } of importCalls) {
			const literal = asAstNode(node.type === "ImportExpression" ? node.source : nodeArgument(node, 0));
			if (typeof node.start === "number" && typeof literal?.start === "number" && literalStarts.has(literal.start)) {
				calls.add(stackTracePosition(source, node.start));
			}
		}
		packageCalls = calls;
		packageCallSites.set(cacheKey, packageCalls);
	}
	return { packageCalls, packageImports };
}

/**
 * Where the last source-map segment that Bun's printer writes for `callee`
 * starts: its last name, string key or identifier, inside every erased
 * TypeScript wrapper, or for a computed key the last segment of the key, which
 * is the closing parenthesis, bracket or brace of a call, an array or an object.
 */
function calleeSegmentOffset(callee: StructuralAstNode): number | null {
	let node: StructuralAstNode | null = callee;
	while (node) {
		switch (node.type) {
			case "MemberExpression":
			case "OptionalMemberExpression":
				if (node.computed !== true) {
					const property = asAstNode(node.property);
					return typeof property?.start === "number" ? property.start : null;
				}
				node = asAstNode(node.property);
				continue;
			case "CallExpression":
			case "OptionalCallExpression":
			case "NewExpression":
			case "ArrayExpression":
			case "ObjectExpression":
				return typeof node.end === "number" ? node.end - 1 : null;
			case "TemplateLiteral": {
				const last = asAstNode(nodeArray(node, "expressions")?.at(-1));
				if (!last) return typeof node.start === "number" ? node.start : null;
				node = last;
				continue;
			}
			case "BinaryExpression":
			case "LogicalExpression":
			case "AssignmentExpression":
				node = asAstNode(node.right);
				continue;
			case "ConditionalExpression":
				node = asAstNode(node.alternate);
				continue;
			case "SequenceExpression":
				node = asAstNode(nodeArray(node, "expressions")?.at(-1));
				continue;
			case "UnaryExpression":
				node = asAstNode(node.argument);
				continue;
			default:
				if (isErasedValueWrapper(node.type) || node.type === "ParenthesizedExpression") {
					node = asAstNode(node.expression);
					continue;
				}
				return typeof node.start === "number" ? node.start : null;
		}
	}
	return null;
}

/**
 * The load's own `node:module`, its table's `boundModule`: every export of
 * Bun's, with `createRequire`, `Module` and the default export the load's
 * ({@link loadNodeModule}), the one object that its CommonJS bodies' `require`
 * of `module` gives too.
 */
function boundModuleOf(load: LegacyPiLoad): Record<string, unknown> {
	const bound = loadNodeModule(NativeNodeModule, load) as typeof NativeNodeModule;
	const record: Record<string, unknown> = {
		...NodeModuleNamespace,
		createRequire: bound.createRequire,
		default: bound,
	};
	if (Object.hasOwn(record, "Module")) record.Module = bound;
	return record;
}

/**
 * Register the table through which Bun serves `load`'s modules under its keys.
 * The realm keeps every published load, so no table is dropped.
 */
function registerLoadTable(load: LegacyPiLoad): void {
	const table: LoadTable = {
		queries: [`${TAGGED_LOAD_QUERY}=${load.rank}`, `${CONTEXT_LOAD_QUERY}=${load.rank}`],
		boundModule: boundModuleOf(load),
		resolve: (specifier, referrer, type, user, mode, site) =>
			resolveForLoad(load, specifier, referrer, type, user, mode, site),
		load: (key, user, text) => loadForLoad(load, key, user, text),
		require: key => loadBoundRequire(splitLoadKey(key).sourcePath, load),
		compiled: (key, text, source, ...reach) =>
			recordLoadText(load, key, text, source, reach[0] === "compile" ? undefined : reach[1]),
		keyOf: filePath => {
			const physical = realpathOrSelf(filePath);
			return load.graph.modules.has(physical) ? loadRecordKey(load, physical) : null;
		},
		builtin: (key, text, line, column) =>
			load.texts.get(key)?.get(text)?.builtinCalls.has(`${line}:${column}`) === true,
	};
	bunLoader().registerLoad(table);
}

/**
 * Install the realm's plain table for the non-host plain paths of every kept
 * load's graph. Before the user's `onLoad` hooks, an import or `require` of a
 * plain path binds the key of the record that R1's rule for unowned calls
 * selects ({@link unownedRecordKey}), so those hooks run once, for that key;
 * a path that keeps a record of its own, or that no load selects, gets Bun's
 * own load. An import or `require` from a plain path gets the key itself
 * where it names a key that a kept load made, and the host copy of a
 * host-served package, the same file for either mode, so the request's mode
 * decides nothing here.
 */
function installPlainTable(): void {
	const paths = new Set<string>();
	for (const modulePath of keptGraphModules) {
		if (!isCanonicalHostFile(modulePath)) paths.add(modulePath);
	}
	bunLoader().setPlainTable({
		paths,
		record: plainPath => unownedRecordKey(plainPath),
		// `PlainTable` requires `load`, though Bun never asks it of a table that defines `record`; this answer is
		// the one Bun gives with no table.
		load: (_plainPath, user) => user,
		resolve: (specifier, _referrer, _type, user) => {
			if (user !== null) return null;
			const owner = servedGraphModule(specifier).load;
			if (owner && isKeyOfLoad(owner, specifier)) return { key: specifier };
			const hostCopy = hostCopyKey(specifier);
			return hostCopy === null ? null : hostCopyAnswer(hostCopy, null);
		},
	});
}

interface ServedGraphModule {
	readonly servedPath: string;
	readonly sourcePath: string;
	readonly rank: string | null;
	readonly load: LegacyPiLoad | undefined;
}

function servedGraphModule(servedPath: string): ServedGraphModule {
	const { sourcePath, rank } = splitLoadKey(servedPath);
	return { servedPath, sourcePath, rank, load: rank === null ? undefined : legacyPiLoads.get(rank) };
}

/** Both selection branches exclude preparations which have not published. */
function inFlightLoadTagging(modulePath: string): LegacyPiLoad | undefined {
	let first: LegacyPiLoad | undefined;
	for (const load of inFlightLegacyPiLoads) {
		if (load.taggedModules.has(modulePath) && (!first || Number(load.rank) < Number(first.rank))) first = load;
	}
	return first;
}

function selectUnownedLoad(modulePath: string): LegacyPiLoad | undefined {
	if (isCanonicalHostFile(modulePath) || packageDependencyModules.has(modulePath)) return undefined;
	const tagging = inFlightLoadTagging(modulePath);
	if (tagging) return tagging;
	return earliestLoadByPath.get(modulePath);
}

/**
 * Resolve symlinks in a path, falling back to the input if realpath fails.
 * Only a resolved path is remembered: a missing path, which keeps its own
 * spelling, is resolved again next time, as it may exist then.
 */
function realpathOrSelf(p: string): string {
	const cached = realpathCache.get(p);
	if (cached !== undefined) return cached;
	let resolved: string;
	try {
		resolved = fs.realpathSync.native(p);
	} catch {
		failedAdvisoryLookups++;
		return p;
	}
	realpathCache.set(p, resolved);
	// A real path is its own real path.
	if (resolved !== p) realpathCache.set(resolved, resolved);
	return resolved;
}

/** Raw CommonJS preparation facts; each context pins them under its own rank. */
interface GraphCommonJsModule {
	readonly references: readonly ResolvedSpecifierReference[];
	readonly bindings: CommonJsBindings;
}

interface ExtensionModuleGraph {
	/** Raw walk-time text, held only through preparation and entry import. */
	readonly modules: Map<string, string>;
	readonly commonJsModules: Map<string, GraphCommonJsModule>;
	/** The files a tagged load of this graph tags ({@link taggedGraphModules}). */
	readonly taggedModules: Set<string>;
	/** Immutable file sets without source bodies. */
	readonly files: GraphFiles;
	/** The walk's memo, holding the source it read for each module. */
	readonly sources: ExtensionGraphSources;
	/**
	 * The preparation failure of a file whose top-level return native Bun
	 * refuses itself while the entry loads; it names that file on Bun's own
	 * refusal ({@link loadLegacyPiModule}).
	 */
	readonly nativeRefusal: Error | null;
}

/**
 * Discovery and tag closure may use synthetic edges. Only a resolve edge
 * originating in the resolving file can extend a relative/# own path.
 */
interface ExtensionGraphEdge {
	readonly target: string;
	readonly kind: ExtensionSpecifierReference["kind"];
	readonly spelling: "relative" | "imports" | "absolute" | "file" | "package";
	readonly purpose: "resolve" | "call" | "reexport";
	/** Through an `import()` call ({@link ExtensionSpecifierReference.dynamic}), which Bun follows only when it runs. */
	readonly dynamic: boolean;
}

/** Own membership is the relative/# least fixed point, not a traversal flag. */
function extensionOwnModules(
	entryRealPath: string,
	modules: ReadonlyMap<string, string>,
	edges: ReadonlyMap<string, readonly ExtensionGraphEdge[]>,
): Set<string> {
	const own = new Set<string>();
	const pending = [entryRealPath];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (own.has(file) || !modules.has(file)) continue;
		own.add(file);
		for (const edge of edges.get(file) ?? []) {
			if (edge.purpose === "resolve" && (edge.spelling === "relative" || edge.spelling === "imports")) {
				pending.push(edge.target);
			}
		}
	}
	return own;
}

/**
 * Keep target-based tag closure separate from own membership. Seed from
 * relative imports, known requires and own importers, then include importers
 * of tagged files. An escaping require retains the existing whole-graph tag
 * policy. Other files still get distinct context keys, never shared records.
 */
function taggedGraphModules(
	entryRealPath: string,
	modules: ReadonlyMap<string, string>,
	edges: ReadonlyMap<string, readonly ExtensionGraphEdge[]>,
	own: ReadonlySet<string>,
	escaping: ReadonlySet<string>,
): Set<string> {
	for (const file of escaping) {
		if (modules.has(file)) return new Set(modules.keys());
	}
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
			if (edge.kind === "require" || edge.spelling === "relative" || own.has(importer)) {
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
 * The CommonJS files on a `require()` path from `packageEntry`, a CommonJS file
 * that an ESM module of the graph requires, to a module of the graph
 * (`isGraphModule`). Bun would load such files natively, once for the process,
 * and their `require()` of the graph module would then belong to no load;
 * owning them gives each load its own evaluation. The walk follows the
 * `require()` edges of CommonJS files across package roots (a hoisted
 * dependency is a sibling package), each file once. A file on no such path is
 * left out and stays native. Empty when `packageEntry` reaches no graph module.
 */
async function commonJsFilesReachingGraph(
	packageEntry: string,
	isGraphModule: (modulePath: string) => boolean,
	sources: ExtensionGraphSources,
): Promise<Set<string>> {
	const reaching = new Set<string>();
	const requirers = new Map<string, string[]>();
	const seen = new Set([packageEntry]);
	const pending = [packageEntry];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		// The host serves its own packages and TypeBox, as the graph walk does.
		for (const targetPath of await sources.requireTargets(file)) {
			if (isGraphModule(targetPath)) {
				reaching.add(file);
				continue;
			}
			if (isCanonicalHostFile(targetPath)) continue;
			const targetRequirers = requirers.get(targetPath);
			if (targetRequirers) {
				targetRequirers.push(file);
			} else {
				requirers.set(targetPath, [file]);
			}
			if (seen.has(targetPath)) continue;
			seen.add(targetPath);
			try {
				if (await sources.isRequiredCommonJs(targetPath)) pending.push(targetPath);
			} catch (error) {
				if (!isEnoent(error) && !isEnotdir(error)) throw error;
			}
		}
	}
	// A file that requires a file on a path to the graph is on such a path too.
	const upward = [...reaching];
	for (let file = upward.pop(); file !== undefined; file = upward.pop()) {
		for (const requirer of requirers.get(file) ?? []) {
			if (reaching.has(requirer)) continue;
			reaching.add(requirer);
			upward.push(requirer);
		}
	}
	return reaching;
}

/**
 * Reject invalid graph source before the walk's graph publishes: each parser
 * diagnostic of a file ({@link PARSER_DIAGNOSTICS}) in the context of its
 * final kind. A runtime-options-only reach may read its file as an asset,
 * which no diagnostic decides. Native Bun refuses a top-level return itself,
 * with its BuildMessage or JSC's SyntaxError by the file's ES syntax, when it
 * parses the file while the entry loads: the entry, a file a static import
 * or `require()` reaches from it. That refusal stays the load's error, and
 * the returned failure names the file on it. A file that only `import()`
 * calls reach, Bun parses after the load; preparation rejects it, as it
 * rejects every other invalid file.
 */
async function rejectInvalidGraphSources(
	entryRealPath: string,
	modules: ReadonlyMap<string, string>,
	edges: ReadonlyMap<string, readonly ExtensionGraphEdge[]>,
	commonJsPaths: ReadonlySet<string>,
	runtimeImportOnly: ReadonlyMap<string, boolean>,
	sources: ExtensionGraphSources,
): Promise<Error | null> {
	let nativeRefusal: Error | null = null;
	let loadReached: Set<string> | undefined;
	for (const [modulePath, source] of modules) {
		if (runtimeImportOnly.get(modulePath) === true) continue;
		const { parserDiagnostics } = await sources.analyze(modulePath);
		if (parserDiagnostics.length === 0) continue;
		// A kind-open file that the loader runs as CommonJS has no native
		// wrapper: native Bun runs it as an ES module.
		const commonJsWrapper =
			commonJsPaths.has(modulePath) &&
			((await ownModuleKind(sources, modulePath, "require")) === "commonjs" ||
				(await ownModuleKind(sources, modulePath, "import")) === "commonjs");
		const typescript = isTypeScriptExtension(path.extname(modulePath).toLowerCase());
		for (const diagnostic of parserDiagnostics) {
			const { validIn } = PARSER_DIAGNOSTICS[diagnostic.category];
			if ((validIn === "commonjs" && commonJsWrapper) || (validIn === "typescript" && typescript)) continue;
			const failure = extensionSourceError(modulePath, parserDiagnosticError(source, diagnostic));
			if (diagnostic.category !== "return") throw failure;
			if (!loadReached) {
				loadReached = new Set();
				const pending = [entryRealPath];
				for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
					if (loadReached.has(file) || !modules.has(file)) continue;
					loadReached.add(file);
					for (const edge of edges.get(file) ?? []) {
						if (!edge.dynamic) pending.push(edge.target);
					}
				}
			}
			if (!loadReached.has(modulePath)) throw failure;
			nativeRefusal ??= failure;
		}
	}
	return nativeRefusal;
}

/**
 * Discover literal reaches privately. Resolution origin, own reachability,
 * kind merging and tag closure are separate facts. Potential host reaches
 * wait until relative/# ownership converges, including CJS package closure.
 * Nothing from this walk is visible to runtime selection before publication.
 */
async function collectExtensionModules(entryRealPath: string): Promise<ExtensionModuleGraph> {
	const modules = new Map<string, string>();
	const commonJsPaths = new Set<string>();
	const escapingRequires = new Set<string>();
	const edges = new Map<string, ExtensionGraphEdge[]>();
	const borrowedEdges = new Map<string, Array<readonly [string, ExtensionGraphEdge]>>();
	const pendingHosts = new Map<
		string,
		Array<{ readonly target: string; readonly origin: string; readonly qualifies: boolean; commit(): Promise<void> }>
	>();
	const queuedModuleKinds = new Map<string, ExtensionModuleKind>([[entryRealPath, "esm"]]);
	const queuedEsmBranchPaths = new Set<string>();
	const queuedRuntimeImportOnly = new Map<string, boolean>([[entryRealPath, false]]);
	const sources = new ExtensionGraphSources();
	const unownedCommonJsRequires = new Set<string>();
	const reachingCommonJs = new Set<string>();
	const queue = [entryRealPath];
	const isGraphModule = (target: string): boolean => modules.has(target) || reachingCommonJs.has(target);
	const queueTarget = (
		target: string,
		kind: ExtensionModuleKind | undefined,
		esmBranch: boolean,
		runtimeOnly: boolean,
	): void => {
		queuedRuntimeImportOnly.set(target, (queuedRuntimeImportOnly.get(target) ?? true) && runtimeOnly);
		const previous = queuedModuleKinds.get(target);
		const mergedBranch = queuedEsmBranchPaths.has(target) || esmBranch;
		const mergedKind =
			previous && kind && previous !== kind ? (mergedBranch ? "esm" : "commonjs") : (previous ?? kind);
		if (mergedKind) queuedModuleKinds.set(target, mergedKind);
		if (mergedBranch) queuedEsmBranchPaths.add(target);
		if (modules.has(target) && previous !== mergedKind) {
			modules.delete(target);
			commonJsPaths.delete(target);
		}
		if (!modules.has(target)) queue.push(target);
	};
	const mergedEdges = (): ReadonlyMap<string, readonly ExtensionGraphEdge[]> => {
		let merged: Map<string, ExtensionGraphEdge[]> | undefined;
		for (const borrowed of borrowedEdges.values()) {
			if (!borrowed.length) continue;
			if (!merged) {
				merged = new Map();
				for (const [from, outgoing] of edges) merged.set(from, [...outgoing]);
			}
			for (const [from, edge] of borrowed) {
				const outgoing = merged.get(from);
				if (outgoing) outgoing.push(edge);
				else merged.set(from, [edge]);
			}
		}
		return merged ?? edges;
	};
	const admitOwnedHostFiles = async (): Promise<boolean> => {
		if (pendingHosts.size === 0) return false;
		const own = extensionOwnModules(entryRealPath, modules, mergedEdges());
		let admitted = false;
		for (const [caller, pending] of pendingHosts) {
			const remaining: typeof pending = [];
			for (const reach of pending) {
				if (!modules.has(reach.target) && !(reach.qualifies && own.has(reach.origin))) {
					remaining.push(reach);
					continue;
				}
				await reach.commit();
				admitted = true;
			}
			if (remaining.length) pendingHosts.set(caller, remaining);
			else pendingHosts.delete(caller);
		}
		return admitted;
	};
	const queueCommonJsPackagesReachingGraph = async (): Promise<boolean> => {
		let queued = false;
		for (const packageEntry of unownedCommonJsRequires) {
			if (!isGraphModule(packageEntry)) {
				const reaching = await commonJsFilesReachingGraph(packageEntry, isGraphModule, sources);
				if (!reaching.has(packageEntry)) continue;
				for (const file of reaching) reachingCommonJs.add(file);
			}
			unownedCommonJsRequires.delete(packageEntry);
			if (!modules.has(packageEntry)) {
				queueTarget(packageEntry, "commonjs", false, false);
				queued = true;
			}
		}
		return queued;
	};
	while (queue.length || (await admitOwnedHostFiles()) || (await queueCommonJsPackagesReachingGraph())) {
		const file = queue.pop();
		if (!file || modules.has(file)) continue;
		let source: string;
		try {
			source = await sources.read(file);
		} catch (error) {
			if (isEnoent(error) || isEnotdir(error)) continue;
			throw error;
		}
		let analysis: ExtensionSourceAnalysis;
		try {
			analysis = await sources.analyze(file);
		} catch (error) {
			// A runtime-options-only reach may read non-code as an asset.
			if (
				queuedRuntimeImportOnly.get(file) === true &&
				error instanceof Error &&
				error.cause instanceof SyntaxError
			) {
				continue;
			}
			throw error;
		}
		modules.set(file, source);
		const outgoing: ExtensionGraphEdge[] = [];
		const borrowed: Array<readonly [string, ExtensionGraphEdge]> = [];
		edges.set(file, outgoing);
		borrowedEdges.set(file, borrowed);
		pendingHosts.delete(file);
		if (analysis.escapesRequire) escapingRequires.add(file);
		const sourceIsCommonJs = await isGraphOwnedCommonJsModule(
			sources,
			file,
			entryRealPath,
			queuedModuleKinds.get(file),
		);
		if (sourceIsCommonJs) commonJsPaths.add(file);
		const esmBranch = queuedEsmBranchPaths.has(file);
		const ownsOnlyReachingCommonJs = reachingCommonJs.has(file);
		const references = referencesWithImportedRequires(analysis, file, sources);
		for (const { kind, specifier } of references) {
			if (kind === "require") await primeLegacyPiRequire(specifier);
		}
		for (const specifier of analysis.hostRequires) await primeLegacyPiRequire(specifier);
		for (const reference of references) {
			if (reference.assetType !== undefined || isHostServedSpecifier(reference.specifier)) continue;
			const specifier = reference.specifier;
			const origin = reference.base ?? file;
			const isRequired = reference.kind === "require";
			let candidate: string | null = null;
			let spelling: ExtensionGraphEdge["spelling"];
			try {
				if (RELATIVE_SPECIFIER.test(specifier)) {
					spelling = "relative";
					candidate = isRequired
						? sources.resolveRelativeRequire(specifier, origin)
						: resolveGraphImport(specifier, file);
				} else if (specifier.startsWith("#")) {
					spelling = "imports";
					candidate = packageImportPath(
						resolvePackageImportSpecifier(
							specifier,
							origin,
							isRequired ? SUPPORTED_PACKAGE_REQUIRE_CONDITIONS : SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
						),
					);
				} else if (isAbsoluteOrFileUrlSpecifier(specifier)) {
					spelling = specifier.startsWith("file:") ? "file" : "absolute";
					candidate = isRequired
						? resolveExtensionCommonJsRequire(specifier, origin, sources)
						: resolveAbsoluteOrFileUrlImport(specifier, file);
				} else if (isBareExtensionDependencySpecifier(specifier)) {
					spelling = "package";
					candidate = isRequired
						? resolveExtensionBareRequire(specifier, origin)
						: resolveExtensionBareDependency(specifier, file);
				} else {
					continue;
				}
			} catch {
				// An unresolved specifier keeps Bun's runtime error.
				continue;
			}
			if (!candidate || !hasSourceModuleExtension(candidate)) continue;
			const target = realpathOrSelf(candidate);
			const edge: ExtensionGraphEdge = {
				target,
				kind: reference.kind,
				spelling,
				purpose: reference.base ? "call" : "resolve",
				dynamic: reference.dynamic === true,
			};
			const recordEdges = (): void => {
				outgoing.push(edge);
				if (reference.base) borrowed.push([origin, { ...edge, purpose: "resolve" }]);
				for (const reexporter of reference.via ?? []) {
					borrowed.push([reexporter, { ...edge, purpose: "reexport" }]);
				}
			};
			const runtimeOnly = reference.runtimeImport !== undefined;
			const selectedEsmBranch =
				spelling === "package" && !isRequired && isSelectedNoTypeEsmPackageBranch(specifier, file, target);
			let inheritedTargetKind: ExtensionModuleKind | undefined;
			if (isRequired || spelling !== "package") {
				if (sourceIsCommonJs) inheritedTargetKind = "commonjs";
				else if (!isRequired && esmBranch) inheritedTargetKind = "esm";
			} else if (selectedEsmBranch) {
				inheritedTargetKind = "esm";
			}
			if (isCanonicalHostFile(target) && !modules.has(target)) {
				const pending = pendingHosts.get(file) ?? [];
				pending.push({
					target,
					origin,
					qualifies: spelling === "relative" || spelling === "imports",
					async commit() {
						// Do not parse a host file before ownership admits this
						// reach. Its actual acquisition mode still decides kind.
						let commonJs: boolean;
						try {
							commonJs = await isCommonJsModulePath(
								sources,
								target,
								inheritedTargetKind,
								isRequired ? "require" : "import",
							);
						} catch (error) {
							if (isEnoent(error) || isEnotdir(error)) return;
							if (runtimeOnly && error instanceof Error && error.cause instanceof SyntaxError) {
								recordEdges();
								queueTarget(target, undefined, false, true);
								return;
							}
							throw error;
						}
						recordEdges();
						queueTarget(target, commonJs ? "commonjs" : "esm", esmBranch, runtimeOnly);
					},
				});
				pendingHosts.set(file, pending);
				continue;
			}
			let targetIsCommonJs: boolean;
			try {
				targetIsCommonJs = await isCommonJsModulePath(
					sources,
					target,
					inheritedTargetKind,
					isRequired ? "require" : "import",
				);
			} catch (error) {
				if (isEnoent(error) || isEnotdir(error)) continue;
				if (runtimeOnly && error instanceof Error && error.cause instanceof SyntaxError) {
					queueTarget(target, undefined, false, true);
					continue;
				}
				throw error;
			}
			// An ES file's require of a CommonJS file stays native, as Bun's own,
			// unless the file reaches a graph file ({@link commonJsFilesReachingGraph}).
			// Two reaches are outside that exception: a relative require, which
			// discovers an extension-own file, and a non-package reach through
			// another graph file's exported require, whose target and child closure
			// stay in the graph, as a package dependency unless an own path reaches it.
			const ownsCommonJsTarget =
				(sourceIsCommonJs || spelling === "relative" || (reference.base !== undefined && spelling !== "package")) &&
				(!ownsOnlyReachingCommonJs || isGraphModule(target));
			const needsNativeAddonRewrite =
				isRequired && targetIsCommonJs && !ownsCommonJsTarget && (await moduleRequiresNativeAddon(target));
			recordEdges();
			if (!isRequired || !targetIsCommonJs || ownsCommonJsTarget || needsNativeAddonRewrite) {
				queueTarget(
					target,
					targetIsCommonJs ? "commonjs" : "esm",
					!targetIsCommonJs && (spelling === "package" ? selectedEsmBranch : esmBranch),
					runtimeOnly,
				);
			} else {
				unownedCommonJsRequires.add(target);
			}
		}
	}
	const nativeRefusal = await rejectInvalidGraphSources(
		entryRealPath,
		modules,
		edges,
		commonJsPaths,
		queuedRuntimeImportOnly,
		sources,
	);
	const finalEdges = mergedEdges();
	const own = extensionOwnModules(entryRealPath, modules, finalEdges);
	const files: GraphFiles = { modules: new Set(modules.keys()), commonJs: commonJsPaths, own };
	const commonJsModules = new Map<string, GraphCommonJsModule>();
	for (const modulePath of commonJsPaths) {
		const analysis = await sources.analyze(modulePath);
		commonJsModules.set(modulePath, {
			references: resolveExtensionSpecifierTargets(analysis, modulePath, true, sources),
			bindings: analysis,
		});
	}
	return {
		modules,
		commonJsModules,
		taggedModules: taggedGraphModules(entryRealPath, modules, finalEdges, own, escapingRequires),
		files,
		sources,
		nativeRefusal,
	};
}

/**
 * The loader with which Bun turns a CommonJS body of `targetPath` into the
 * JavaScript that `new Function` runs, as Bun loads its extension: every
 * TypeScript body, and a JavaScript one that holds JSX. Null for a body that
 * runs as it is.
 */
function commonJsTransformLoader(targetPath: string, { hasJsx }: CommonJsFlags): StartupLoader | null {
	switch (path.extname(targetPath)) {
		case ".ts":
		case ".mts":
		case ".cts":
			return "ts";
		case ".tsx":
			return "tsx";
		case ".js":
		case ".jsx":
			return hasJsx ? "jsx" : null;
		default:
			return null;
	}
}

/**
 * Prepare executable source in the module's metadata for the shared CommonJS
 * evaluator, which gives ESM imports and sibling `require()` calls the same
 * `module.exports` value and cycle-aware cache within its context, with the
 * original-source facts that shape its wrapper. An evaluation the context
 * already holds stays ({@link CommonJsContext}).
 *
 * A body that needs a transform takes this process's startup JSX and
 * TypeScript settings ({@link startupTranspiler}). The automatic JSX runtime's
 * import stays in the body, where `new Function` rejects it as Bun rejects it
 * in its own CommonJS wrapper. The transform drops the directive prologue, so
 * the body states an original `"use strict"` again.
 */
function prepareGraphCommonJsDefinition(
	metadata: CommonJsModuleMetadata,
	{ source, flags }: CommonJsBody,
	targetPath: string,
): CommonJsDefinition {
	// A function body holds no interpreter line, which Bun's read of the file
	// keeps at offset 0 ({@link interpreterLineStart}).
	let commonJsSource = source;
	const interpreter = interpreterLineStart(source);
	if (interpreter !== -1) {
		const lineEnd = source.indexOf("\n", interpreter);
		commonJsSource = lineEnd === -1 ? "" : source.slice(lineEnd + 1);
	}

	const loader = commonJsTransformLoader(targetPath, flags);
	let executableSource = commonJsSource;
	if (loader !== null) {
		executableSource = startupTranspiler(loader).transformSync(commonJsSource);
		if (flags.strictDirective) executableSource = `"use strict";\n${executableSource}`;
	}
	const sourceURL = metadata.key.replace(/[\r\n\u2028\u2029]/g, character => encodeURIComponent(character));
	const definition = {
		source: `${executableSource}\n//# sourceURL=${sourceURL}`,
		filename: targetPath,
		dirname: path.dirname(targetPath),
		hasImportMeta: flags.hasImportMeta,
	};
	metadata.definition = definition;
	metadata.nativeEmpty = flags.kindFacts.nativeEmpty;
	return definition;
}

/**
 * Linkedom's canvas bridge uses its bundled fallback because OMP does not ship
 * native canvas; the fallback's body spells its own `import.meta` forms.
 */
async function prepareGraphCommonJsModule(
	metadata: CommonJsModuleMetadata,
	modulePath: string,
	pinned: CommonJsBody,
): Promise<CommonJsDefinition> {
	const packageRoot = findPackageRoot(modulePath);
	const manifest = packageRoot ? readPackageManifest(packageRoot) : null;
	const packageRelativePath = packageRoot ? path.relative(packageRoot, modulePath).split(path.sep).join("/") : null;
	let targetPath = modulePath;
	let body = pinned;
	if (packageRoot && manifest?.name === "linkedom" && packageRelativePath === "commonjs/canvas.cjs") {
		targetPath = path.join(packageRoot, "commonjs", "canvas-shim.cjs");
		metadata.targetPath = targetPath;
		const source = await Bun.file(targetPath).text();
		const analysis = getExtensionSourceAnalysis(source, targetPath);
		body = {
			source: applySourceEdits(source, commonJsMetaEdits(analysis)),
			flags: analysis,
		};
	}
	return prepareGraphCommonJsDefinition(metadata, body, targetPath);
}

/** The transpilers that scan a module's exports, by loader ({@link exportsDefault}). */
const exportScanners = new Map<string, Bun.Transpiler>();

function exportScanner(loader: JavaScriptLoader): Bun.Transpiler {
	let scanner = exportScanners.get(loader);
	if (!scanner) {
		scanner = new Bun.Transpiler({ loader });
		exportScanners.set(loader, scanner);
	}
	return scanner;
}

/**
 * Whether each source that {@link exportsDefault} scanned has a default
 * export, by the loader that scanned it and the key of the source's analysis
 * ({@link extensionParseCacheKey}). The same text under the same loader and
 * extension is scanned once. A reload that serves it again under a new tag
 * scans nothing. A scan that throws records nothing.
 */
const sourceDefaultExports = new Map<string, boolean>();

/** Whether `source`, a version of the module at `modulePath` that Bun compiles with `loader`, has a default export. */
function exportsDefault(modulePath: string, source: string, loader: JavaScriptLoader = getLoader(modulePath)): boolean {
	const cacheKey = `${loader}:${extensionParseCacheKey(source, modulePath)}`;
	const cached = sourceDefaultExports.get(cacheKey);
	if (cached !== undefined) return cached;
	const hasDefault = exportScanner(loader).scan(source).exports.includes("default");
	sourceDefaultExports.set(cacheKey, hasDefault);
	return hasDefault;
}

/**
 * The default shape of the record `key` of `sourcePath`, from that record's
 * own facts, never another context's source: an ES record's namespace; a
 * context's CommonJS record, which has the default that Bun gives a CommonJS
 * module unless its body is native-empty ({@link serveGraphCommonJsModule});
 * another loaded CommonJS record; the shape of the text Bun compiled under the
 * key ({@link recordLoadText}); the text an in-flight load's walk read for the
 * key ({@link pendingGraphSources}); else the file as it is now, which Bun
 * reads for the key. Undefined when that file cannot be read or scanned: no
 * valid shape exists, and the import of the record fails as Bun fails it.
 */
function recordExportsDefault(sourcePath: string, key: string): boolean | undefined {
	const record = bunRequireCacheOf()[key];
	if (record && isEsModuleRecord(record)) return "default" in record.exports;
	const { rank } = splitLoadKey(key);
	const commonJs = rank === null ? undefined : legacyPiLoads.get(rank)?.commonJs.modules.get(sourcePath);
	if (commonJs) return !commonJs.nativeEmpty;
	if (record && !isUnloadedRequireRecord(record)) return true;
	const served = servedDefaultExports.get(key);
	if (served !== undefined) return served;
	const walk = pendingGraphSources.get(key);
	try {
		return exportsDefault(sourcePath, walk ? walk.readSync(sourcePath) : readSourceSync(sourcePath));
	} catch {
		return undefined;
	}
}

/** Re-export native live bindings and TLA state without evaluating another copy of the file. */
function serveReexport(
	served: ServedGraphModule,
	target: string,
	targetCacheKey = target,
): { contents: string; loader: "js" } {
	const hasDefault = recordExportsDefault(served.sourcePath, targetCacheKey);
	if (hasDefault !== undefined && !servedDefaultExports.has(served.servedPath)) {
		servedDefaultExports.set(served.servedPath, hasDefault);
	}
	const key = JSON.stringify(target);
	return {
		contents: `export * from ${key};${hasDefault ? `\nexport { default } from ${key};` : ""}`,
		loader: "js",
	};
}

/** Whether `value` is an object or a function: a value that a `WeakMap` can key. */
function isObjectValue(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** A canonical array index, which Bun keeps in an object's indexed storage when it is below 2^32 - 1. */
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/**
 * Whether Bun finds a truthy `__esModule` marker on `moduleExports`
 * (jsc/bindings/JSCommonJSModule.cpp:1118-1133): a data property, own or
 * inherited, whose value is a primitive that converts to true. Bun looks
 * without running a getter or a Proxy trap: an accessor is no marker, a Proxy
 * ends the search, and a module namespace object shows no property.
 */
function hasEsModuleMarker(moduleExports: object): boolean {
	for (let holder: object | null = moduleExports; holder !== null; holder = Reflect.getPrototypeOf(holder)) {
		if (isProxy(holder)) return false;
		if (isModuleNamespaceObject(holder)) continue;
		const marker = Reflect.getOwnPropertyDescriptor(holder, "__esModule");
		if (marker) return "value" in marker && !isObjectValue(marker.value) && Boolean(marker.value);
	}
	return false;
}

/**
 * Whether Bun lists the properties of `value` from its structure
 * (`canPerformFastEnumeration`, jsc/bindings/JSCommonJSModule.cpp:93-108): an
 * object whose own properties no class computes, with no accessor, array
 * index or own `__proto__` property. A function, an array, a typed array, an
 * error, a regular expression and a String object compute their own. An
 * object that the engine keeps as an uncacheable dictionary, which JavaScript
 * cannot observe, counts as walkable here.
 */
function hasWalkableStructure(value: object): boolean {
	if (
		typeof value === "function" ||
		Array.isArray(value) ||
		isTypedArray(value) ||
		isNativeError(value) ||
		isRegExp(value) ||
		isStringObject(value)
	) {
		return false;
	}
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
		if (key === "__proto__" || (descriptor !== undefined && !("value" in descriptor))) return false;
		if (typeof key === "string" && ARRAY_INDEX.test(key) && Number(key) < 0xffffffff) return false;
	}
	return true;
}

/**
 * Copy the named exports that Bun lists for CommonJS `moduleExports`
 * (jsc/bindings/JSCommonJSModule.cpp:1141-1250): every own string name but
 * `skipped`, which is the marker's name for exports with an `__esModule`
 * marker and `default` for exports without one. A walkable object
 * ({@link hasWalkableStructure}) gives each own data property, enumerable or
 * not, `constructor` included, without running a getter. Any other gives
 * each own name but `constructor` whose descriptor `listed` accepts, read
 * through its getter; a getter that throws gives `undefined`.
 */
function copyCommonJsExports(
	moduleExports: object,
	moduleNamespace: Record<string, unknown>,
	skipped: "__esModule" | "default",
	listed: (descriptor: PropertyDescriptor) => boolean,
): void {
	const walkable = hasWalkableStructure(moduleExports);
	for (const key of Object.getOwnPropertyNames(moduleExports)) {
		if (key === skipped) continue;
		if (walkable) {
			moduleNamespace[key] = Reflect.getOwnPropertyDescriptor(moduleExports, key)?.value;
			continue;
		}
		if (key === "constructor") continue;
		const descriptor = Reflect.getOwnPropertyDescriptor(moduleExports, key);
		if (!descriptor || !listed(descriptor)) continue;
		try {
			moduleNamespace[key] = Reflect.get(moduleExports, key);
		} catch {
			moduleNamespace[key] = undefined;
		}
	}
}

/**
 * The names and values of the namespace that an import of a CommonJS file at
 * `modulePath` gets, as Bun gives them for its `module.exports`,
 * `moduleExports`. A native empty parse result contributes no exports. Exports
 * with an `__esModule` marker ({@link hasEsModuleMarker}) give an ES module's
 * names ({@link copyCommonJsExports}), with the whole `module.exports` as the
 * default only when they hold no `default` of their own
 * (jsc/bindings/JSCommonJSModule.cpp:1253-1256), unless the `package.json`
 * nearest the file has `"type": "module"`: Bun then ignores the marker
 * (jsc/bindings/JSCommonJSModule.cpp:1268,1513,1593,1645;
 * runtime/jsc_hooks.rs:2942-2991,3194-3236). Otherwise `module.exports` is
 * the default export, and its own names but `default` are named ones, as Bun
 * lists exports with no marker (jsc/bindings/JSCommonJSModule.cpp:1199-1250),
 * with two departures that the comment at that branch names.
 */
function commonJsNamespace(moduleExports: unknown, modulePath: string, nativeEmpty = false): Record<string, unknown> {
	const moduleNamespace: Record<string, unknown> = Object.create(null);
	if (nativeEmpty) return moduleNamespace;
	if (
		isObjectValue(moduleExports) &&
		hasEsModuleMarker(moduleExports) &&
		nearestPackageType(modulePath) !== "module"
	) {
		// Bun takes only enumerable names of exports it cannot walk
		// (`DontEnumPropertiesMode::Exclude`, jsc/bindings/JSCommonJSModule.cpp:1157-1158).
		copyCommonJsExports(moduleExports, moduleNamespace, "__esModule", descriptor => descriptor.enumerable === true);
		if (!Object.hasOwn(moduleNamespace, "default")) moduleNamespace.default = moduleExports;
		return moduleNamespace;
	}
	moduleNamespace.default = moduleExports;
	// Exports with no marker follow pinned Bun
	// (src/jsc/bindings/JSCommonJSModule.cpp:1199-1250):
	//
	//     } else if (canPerformFastEnumeration(structure)) {
	//         exports->structure()->forEachProperty(vm, [&](const PropertyTableEntry& entry) -> bool {
	//             auto key = entry.key();
	//             if (key->isSymbol() || key == vm.propertyNames->defaultKeyword)
	//                 return true;
	//
	//             JSValue value = exports->getDirect(entry.offset());
	//
	//             exportNames.append(Identifier::fromUid(vm, key));
	//             exportValues.append(value);
	//             return true;
	//         });
	//     } else {
	//         JSC::PropertyNameArrayBuilder properties(vm, JSC::PropertyNameMode::Strings, JSC::PrivateSymbolMode::Exclude);
	//         exports->methodTable()->getOwnPropertyNames(exports, globalObject, properties, DontEnumPropertiesMode::Include);
	//         RETURN_IF_EXCEPTION(scope, );
	//
	//         for (auto property : properties) {
	//             if (property.isEmpty() || property.isNull() || property == vm.propertyNames->defaultKeyword || property.isPrivateName() || property.isSymbol()) [[unlikely]]
	//                 continue;
	//
	//             // ignore constructor
	//             if (property == vm.propertyNames->constructor)
	//                 continue;
	//
	//             JSC::PropertySlot slot(exports, PropertySlot::InternalMethodType::Get);
	//             auto has = exports->getPropertySlot(globalObject, property, slot);
	//             RETURN_IF_EXCEPTION(scope, );
	//             if (!has) continue;
	//
	//             if (slot.attributes() & PropertyAttribute::DontEnum) {
	//                 // Allow DontEnum properties which are not getter/setters
	//                 // https://github.com/oven-sh/bun/issues/4432
	//                 if (!(slot.isValue() || slot.isCustom())) {
	//                     continue;
	//                 }
	//             }
	//
	//             exportNames.append(property);
	//
	//             JSValue getterResult = slot.getValue(globalObject, property);
	//
	//             // If it throws, we keep them in the exports list, but mark it as undefined
	//             // This is consistent with what Node.js does.
	//             if (scope.exception()) [[unlikely]] {
	//                 (void)scope.tryClearException();
	//                 getterResult = jsUndefined();
	//             }
	//
	//             exportValues.append(getterResult);
	//         }
	//     }
	//
	// Two departures from these lines as JavaScript reads them:
	// - An own getter that is not enumerable stays a named export, with the
	//   value it returns, or `undefined` if it throws, so no import throws.
	//   Bun leaves it out at :1229-1235, and a static named import of it fails
	//   there with a SyntaxError; the loader keeps it, on purpose, so that an
	//   extension whose named import of such a getter loads today keeps loading.
	// - A Proxy is never walked. Its lookup at :1224-1226 runs the `get` trap,
	//   so the slot shows no accessor: each own name of the target but
	//   `default` and `constructor` is listed, a non-enumerable accessor too,
	//   with the trap's value. A trap that throws fails the import there, before
	//   :1243-1246 could clear it.
	if (isObjectValue(moduleExports)) {
		if (isProxy(moduleExports)) {
			for (const key of Object.getOwnPropertyNames(moduleExports)) {
				if (key !== "default" && key !== "constructor") moduleNamespace[key] = Reflect.get(moduleExports, key);
			}
		} else {
			// Bun takes non-enumerable names too and then leaves out a
			// non-enumerable accessor (:1213,1229-1235). The first departure keeps
			// one that has a getter; one with no getter stays out, as in Bun.
			copyCommonJsExports(
				moduleExports,
				moduleNamespace,
				"default",
				descriptor => descriptor.enumerable === true || "value" in descriptor || descriptor.get !== undefined,
			);
		}
	}
	return moduleNamespace;
}

/**
 * One CommonJS record under `key` whose `module.exports` is `moduleExports`,
 * whichever request comes first: a `require` gets the record's
 * `module.exports`, and an import gets an ES namespace of exactly the names and
 * values that `names` gives for it. Bun reads a names object once, when it
 * makes an import's record, never at the answer or at a `require`
 * ({@link TableAnswer}), and only through the module that its require map then
 * holds for `key`, where that module holds this answer's names
 * (`JSCommonJSModule::toSyntheticSource`). So `names` runs then, on that
 * module's `module.exports` as it stands, also where user code assigned it
 * after a `require`, and its getters run then, as for a native import. The
 * names object goes to Bun alone.
 */
function commonJsAnswer(
	key: string,
	moduleExports: unknown,
	names: (moduleExports: unknown) => Record<string, unknown>,
): TableAnswer {
	let derived: Record<string, unknown> | undefined;
	const read = (): Record<string, unknown> => {
		derived ??= names(bunRequireCacheOf()[key]?.exports);
		return derived;
	};
	// The target stays empty and extensible, and `names()` gives configurable
	// data properties, so the traps keep the Proxy invariants: they may report
	// properties that the target lacks, and the target has none they must report.
	const namespace = new Proxy(Object.create(null) as Record<string, unknown>, {
		ownKeys: () => Reflect.ownKeys(read()),
		getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(read(), key),
		get: (_target, key) => Reflect.get(read(), key),
		has: (_target, key) => Reflect.has(read(), key),
	});
	return { loader: "commonjs", exports: moduleExports, namespace };
}

/**
 * A body that throws stays failed when an import reached it (`imported`,
 * {@link evaluateGraphCommonJs}): a serve of the owner's own key with no
 * `require` in progress ({@link isUnloadedRequireRecord}).
 * A foreign key that borrows the owner's record keeps no failure. Once the
 * file has run, the owner's key holds its CommonJS record before the import
 * resolves ({@link publishGraphCommonJsRecord}).
 */
function serveGraphCommonJsModule(served: ServedGraphModule, owner: LegacyPiLoad, imported: boolean): TableAnswer {
	const moduleExports = evaluateGraphCommonJs(served.sourcePath, owner, imported);
	publishGraphCommonJsRecord(owner, served.sourcePath);
	// Bun returns an empty parse result before kind parsing for these exact
	// bytes (bundler/transpiler.rs:1420-1430). Keep the CJS record and require
	// value, but no default in the namespace that an import gets.
	const nativeEmpty = owner.commonJs.modules.get(served.sourcePath)?.nativeEmpty === true;
	return commonJsAnswer(served.servedPath, moduleExports, current =>
		commonJsNamespace(current, served.sourcePath, nativeEmpty),
	);
}

/**
 * Unknown keyed reaches use the plain record, without adopting it into a
 * context; where there is none, the record of the load that R1's rule for
 * unowned calls selects, which the plain table's `record` answer gives code
 * outside every load without making a plain-path record ({@link unownedRecordKey}).
 */
function servePlainPathRecord(served: ServedGraphModule) {
	const record = priorPlainPathRecord(served.sourcePath);
	if (record && isCommonJsPlainPathRecord(record)) {
		// Bun's own import of the path reads the file, and bytes that Bun parses
		// as empty give it no names, as in {@link serveGraphCommonJsModule}.
		let nativeEmpty = false;
		try {
			nativeEmpty = isNativeEmptySource(readSourceSync(served.sourcePath));
		} catch {
			// A file that is gone keeps the record's names.
		}
		return commonJsAnswer(served.servedPath, record.exports, current =>
			commonJsNamespace(current, served.sourcePath, nativeEmpty),
		);
	}
	if (!record) {
		const selected = selectUnownedLoad(served.sourcePath);
		if (selected?.graph.commonJs.has(served.sourcePath)) return serveGraphCommonJsModule(served, selected, false);
		if (selected) return serveReexport(served, loadRecordKey(selected, served.sourcePath));
	}
	return serveReexport(served, toImportSpecifier(served.sourcePath), served.sourcePath);
}

/**
 * The key of the record that R1's rule for unowned calls selects for a reach
 * of `plainPath`, which Bun binds for an import and a `require` alike: during
 * a tagging flight, the tagging load's record ({@link reconcilePlainRecords}).
 * Null where the path keeps a record of its own: one that exists, unless it
 * appeared after a selection ({@link unownedRecordSelections}) or a load's own
 * import made it ({@link ownImportPlainRecords}), the package-dependency
 * exception's, or Bun's own load where no load selects the path.
 */
function unownedRecordKey(plainPath: string): { key: string } | null {
	const alias = plainPathAliases.get(plainPath);
	if (alias) return { key: loadRecordKey(alias, plainPath) };
	const record = plainPathRecord(plainPath);
	const existing = isUnloadedRequireRecord(record) ? undefined : record;
	if (existing && !unownedRecordSelections.has(plainPath) && !ownImportPlainRecords.has(plainPath)) return null;
	const selected = selectUnownedLoad(plainPath);
	if (!selected) return null;
	if (!existing) unownedRecordSelections.set(plainPath, selected);
	return { key: loadRecordKey(selected, plainPath) };
}

/** A prepared, published load; `nativeRefusal` is {@link ExtensionModuleGraph.nativeRefusal}. */
interface PreparedLegacyPiLoad {
	readonly load: LegacyPiLoad;
	readonly nativeRefusal: Error | null;
	clear(): void;
}

/**
 * Prepare in private, then publish graph, classification, kinds, CJS
 * definitions and the load's table in one synchronous step after the final await.
 */
async function prepareLegacyPiLoad(
	entryRealPath: string,
	rank: string,
	mode: LegacyPiLoad["mode"],
): Promise<PreparedLegacyPiLoad> {
	installNodeModuleHook();
	const graph = await collectExtensionModules(entryRealPath);
	const { modules, commonJsModules, files } = graph;
	const ownKinds = new Map<string, ExtensionModuleKind | undefined>();
	for (const modulePath of modules.keys()) {
		if (!commonJsModules.has(modulePath)) {
			const ownKind = await ownModuleKind(graph.sources, modulePath);
			ownKinds.set(modulePath, ownKind === undefined ? undefined : "esm");
		}
	}
	const load: LegacyPiLoad = {
		rank,
		mode,
		taggedModules: mode === "default" ? graph.taggedModules : new Set<string>(),
		graph: files,
		commonJs: createCommonJsContext(),
		ownerKey: withLoadKey(stripWindowsExtendedLengthPathPrefix(entryRealPath), null, rank),
		texts: new Map(),
	};
	for (const [modulePath, { references, bindings }] of commonJsModules) {
		const pinned = pinGraphCommonJsSource(
			modules.get(modulePath)!,
			modulePath,
			references,
			bindings,
			graphSpecifierTags(load),
		);
		const metadata: CommonJsModuleMetadata = {
			key: loadRecordKey(load, modulePath),
			targetPath: modulePath,
			specifierTargets: pinned.specifierTargets,
			nativeEmpty: bindings.kindFacts.nativeEmpty,
		};
		load.commonJs.modules.set(modulePath, metadata);
		await prepareGraphCommonJsModule(metadata, modulePath, pinned);
	}
	// No preparation await follows this point.
	registerLoadTable(load);
	let plainPathAdded = false;
	for (const modulePath of modules.keys()) {
		if (keptGraphModules.has(modulePath)) continue;
		keptGraphModules.add(modulePath);
		plainPathAdded ||= !isCanonicalHostFile(modulePath);
	}
	if (plainPathAdded) installPlainTable();
	legacyPiLoads.set(rank, load);
	for (const modulePath of files.modules) {
		const earliest = earliestLoadByPath.get(modulePath);
		if (!earliest || Number(load.rank) < Number(earliest.rank)) earliestLoadByPath.set(modulePath, load);
		if (isCanonicalHostFile(modulePath)) continue;
		if (files.commonJs.has(modulePath) && !plainPathCommonJsRecords.has(modulePath)) {
			const record = plainPathRecord(modulePath);
			plainPathCommonJsRecords.set(
				modulePath,
				!unownedRecordSelections.has(modulePath) && !isEsModuleRecord(record) ? record : undefined,
			);
		}
	}
	for (const modulePath of files.modules) {
		if (isCanonicalHostFile(modulePath) || files.commonJs.has(modulePath)) continue;
		const ownKind = ownKinds.get(modulePath);
		if (!files.own.has(modulePath)) {
			// A kind-open file can retain a qualifying CJS holder. A later
			// edit to real ES syntax makes that CJS record obsolete.
			if (ownKind === undefined && keptCommonJsPlainPaths.has(modulePath)) continue;
			if (keptCommonJsPlainPaths.has(modulePath)) dropPlainPathRecord(modulePath);
			packageDependencyModules.add(modulePath);
			if (unownedRecordSelections.has(modulePath)) setPlainPathRecord(modulePath, undefined);
			continue;
		}
		if (esOwnModules.has(modulePath)) continue;
		esOwnModules.add(modulePath);
		if (packageDependencyModules.has(modulePath)) continue;
		const record = plainPathCommonJsRecords.get(modulePath) ?? plainPathRecord(modulePath);
		if (ownKind !== "esm" && isCommonJsPlainPathRecord(record) && plainPathCommonJsRecords.has(modulePath)) {
			plainPathCommonJsRecords.set(modulePath, record);
			keptCommonJsPlainPaths.add(modulePath);
			unownedRecordSelections.delete(modulePath);
		} else {
			dropPlainPathRecord(modulePath);
		}
	}
	const pendingKeys: string[] = [];
	for (const modulePath of files.modules) {
		if (files.commonJs.has(modulePath)) continue;
		const key = loadRecordKey(load, modulePath);
		pendingGraphSources.set(key, graph.sources);
		pendingKeys.push(key);
	}
	inFlightLegacyPiLoads.add(load);
	reconcilePlainRecords(files.modules);
	return {
		load,
		nativeRefusal: graph.nativeRefusal,
		clear() {
			for (const key of pendingKeys) pendingGraphSources.delete(key);
			for (const metadata of load.commonJs.modules.values()) delete metadata.definition;
			inFlightLegacyPiLoads.delete(load);
			reconcilePlainRecords(load.graph.modules);
		},
	};
}

/**
 * Load in place with one record of every graph file per context, including
 * package dependencies. A default call creates a fresh context; reload:false
 * calls for one real entry reuse one walk and one import, while each caller
 * can still invoke the exported factory with its own session API.
 *
 * Code keys are P?mtime=<rank> or P?omp-context=<rank>, visible in cache keys,
 * import.meta.url and diagnostics. Bun serves them through the load's table
 * ({@link registerLoadTable}), and runs each ES file's own text. Physical path
 * aliases and resolution bases do not change. A native preload remains
 * separate, with its original bindings. The first ES-own transition removes
 * its plain cache key except for host native records, reserved ES package
 * records and qualifying CJS records; existing holders retain removed records.
 *
 * Only the listed source-visible builtin acquisitions are bound. Fresh
 * factories acquired by generated or opaque outside code stay native.
 * A typed import gets the file's own asset under the load's key for it
 * ({@link typedImportKey}): a graph file's key, and any other file's
 * P?mtime=<rank> or, in a reload:false load, P?omp-context=<rank>.
 *
 * A graph file whose real path holds `?` is keyed, shown and resolved by its
 * real path, since Bun splits a key that a load made at its load query; an
 * entry whose real path holds `?` is still refused. Bun's own resolve call
 * for an import from such a file shows a user's `onResolve` hook the file's
 * real path as importer, but the loader's own `Bun.resolveSync` calls from
 * the file's directory, in its walk and in `table.resolve`, show the hook
 * that directory cut at its first `?`, as Bun cuts every importer that is no
 * key a load made.
 *
 * On a Bun build without the `bun:loader` capabilities every load is refused
 * ({@link bunLoader}). Every record of this module loads through the realm's
 * first record ({@link claimLoaderOwner}).
 */
export function loadLegacyPiModule(resolvedPath: string, options: { reload?: boolean } = {}): Promise<unknown> {
	return loaderOwner.loadLegacyPiModule(resolvedPath, options);
}

/** {@link loadLegacyPiModule} in the record that owns the realm's loads. */
async function loadAsOwner(resolvedPath: string, options: { reload?: boolean } = {}): Promise<unknown> {
	bunLoader();
	const entryRealPath = realpathOrSelf(path.resolve(resolvedPath));
	const mode = options.reload === false ? "memo" : "default";
	// Explicit calls always preflight, including a memo hit; failures consume no rank.
	const preflight = async (): Promise<void> => {
		if (!isBundledVirtualSpecifier(entryRealPath)) await assertBunCanImport(entryRealPath);
		await ensureLegacyPiOverridesReady();
	};
	const run = async (evict?: () => void): Promise<unknown> => {
		const rank = nextLegacyPiLoadTag();
		let prepared: PreparedLegacyPiLoad;
		try {
			prepared = await prepareLegacyPiLoad(entryRealPath, rank, mode);
		} catch (error) {
			evict?.();
			throw error;
		}
		try {
			// The extension entry is selected by the caller at runtime.
			return await import(loadRecordKey(prepared.load, entryRealPath));
		} catch (error) {
			// JSC's own refusal of a top-level return names no file: it keeps its
			// class and message, and its cause names the file and the parser cause.
			if (prepared.nativeRefusal && error instanceof SyntaxError && error.cause === undefined) {
				error.cause = prepared.nativeRefusal;
			}
			// A load whose walk found no entry file holds no record, and native
			// loading keeps no failure to find a file: a later call loads again.
			if (!prepared.load.graph.modules.has(entryRealPath)) evict?.();
			throw error;
		} finally {
			// Every other import or evaluation failure keeps native caching.
			// Unused bodies do not stay for lazy code.
			prepared.clear();
		}
	};
	if (mode === "default") {
		await preflight();
		return run();
	}
	// A call joins the canonical load that exists when it starts, even when
	// that load fails and is evicted while this call preflights.
	const joined = memoLegacyPiLoads.get(entryRealPath);
	if (joined) {
		await preflight();
		return joined;
	}
	// The load exists from its first call's start, so a call that starts while
	// this one preflights or prepares joins it and gets its one outcome.
	const result = Promise.withResolvers<unknown>();
	memoLegacyPiLoads.set(entryRealPath, result.promise);
	const evict = (): void => {
		if (memoLegacyPiLoads.get(entryRealPath) === result.promise) memoLegacyPiLoads.delete(entryRealPath);
	};
	void preflight()
		.then(
			() => run(evict),
			error => {
				evict();
				throw error;
			},
		)
		.then(result.resolve, result.reject);
	return result.promise;
}

function getLoader(path: string): "js" | "jsx" | "ts" | "tsx" {
	if (path.endsWith(".tsx")) {
		return "tsx";
	}
	if (path.endsWith(".js") || path.endsWith(".jsx")) {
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

/** Install the specifier shim once in the realm, through its first loader record ({@link claimLoaderOwner}). */
export function installLegacyPiSpecifierShim(): void {
	loaderOwner.installLegacyPiSpecifierShim();
}

function installShimAsOwner(): void {
	if (isLegacyPiSpecifierShimInstalled) {
		return;
	}
	isLegacyPiSpecifierShimInstalled = true;

	Bun.plugin({
		name: "omp:legacy-pi-shim",
		setup(build) {
			// A load's table and the plain table map these specifiers to the host copy
			// after the user's hooks, so Bun skips these two for the requests they route.
			build.onResolve(
				{ filter: LEGACY_PI_SPECIFIER_FILTER, namespace: "file" },
				nativeOnlyResolveHook(resolveLegacyPiSpecifier),
			);
			build.onResolve(
				{ filter: TYPEBOX_SPECIFIER_FILTER, namespace: "file" },
				nativeOnlyResolveHook(resolveTypeBoxSpecifier),
			);
			// The rest are the loader's own hooks, so that holding them leaves the
			// module type of host code's imports as it is without the loader.
			build.onResolve(
				{ filter: /^omp-legacy-pi-bundled:.+$/, namespace: "file" },
				ownHook(args => resolveBundledVirtualSpecifier(args.path)),
			);
			build.onResolve(
				{ filter: /^omp-legacy-pi-host:.+$/, namespace: "file" },
				ownHook(args => resolveBundledVirtualSpecifier(args.path, BUNDLED_HOST_NAMESPACE)),
			);
			build.onResolve(
				{ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE },
				ownHook(args =>
					resolveBundledVirtualSpecifier(
						args.path,
						args.path.startsWith(BUNDLED_HOST_SCHEME) ? BUNDLED_HOST_NAMESPACE : BUNDLED_VIRTUAL_NAMESPACE,
					),
				),
			);
			build.onResolve(
				{ filter: /.*/, namespace: BUNDLED_HOST_NAMESPACE },
				ownHook(args => resolveBundledVirtualSpecifier(args.path, BUNDLED_HOST_NAMESPACE)),
			);
			build.onLoad(
				{ filter: /.*/, namespace: BUNDLED_HOST_NAMESPACE },
				ownHook(async args => ({
					exports: await loadBundledModule(args.path),
					loader: "object",
				})),
			);
			build.onLoad(
				{ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE },
				ownHook(async args => {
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
				}),
			);
		},
	});
}

/** Test seam: clears the memoized canonical specifier resolutions. */
export function __resetLegacyPiResolutionCache(): void {
	clearLegacyPiResolutionCaches();
}
