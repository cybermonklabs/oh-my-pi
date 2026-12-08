// oxlint-disable-next-line typescript/triple-slash-reference -- legacy virtual module declarations.
/// <reference path="./legacy-pi-virtual-modules.d.ts" />

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import NativeNodeModule, { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import type { ParseResult, ParserPlugin } from "@babel/parser";
import type * as BabelParser from "@babel/parser";
import {
	getLegacyPiExtensionCacheDbPath,
	isCompiledBinary,
	isRecord,
	isStringList,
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
	/**
	 * The `type` import attribute that the source spells for an import, where
	 * it names an interpretation by which Bun runs no code of the file
	 * ({@link NATIVE_ASSET_TYPES}): a native asset reach, which no walk follows
	 * as an edge, and whose rewrite gives Bun the file under a key that no
	 * source hook serves ({@link nativeAssetSpecifier}).
	 */
	readonly assetType?: string;
	/**
	 * An `import()` whose options only run time reads: the call chooses whether
	 * Bun runs the file or reads it as an asset ({@link importWithRuntimeOptions}).
	 */
	readonly runtimeImport?: RuntimeImportSpans;
}

/** The spans of an `import()` call and of its options argument. */
interface RuntimeImportSpans {
	readonly call: SourceSpan;
	readonly options: SourceSpan;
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
	/** An arrow function's, which has no `arguments` of its own. */
	readonly arrow: boolean;
	bindings: number;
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
		scope.bindings |= trackedBinding(name);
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
						arrow: item.node.type === "ArrowFunctionExpression",
						bindings: 0,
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

function scopeHasBinding(scope: BindingScope, binding: number): boolean {
	let current: BindingScope | null = scope;
	while (current) {
		if ((current.bindings & binding) !== 0) return true;
		current = current.parent;
	}
	return false;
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
 * `require` function to where it comes from; and the identifiers, `import.meta`
 * and `.require` members through which a `require` function can leave the
 * analysis ({@link ExtensionSourceReferences.escapesRequire}).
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

function isUncomputedMember(node: StructuralAstNode | null, objectName: string, propertyName: string): boolean {
	if (!node || !isMemberNode(node) || node.computed === true) return false;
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

/**
 * Whether a member node reads the module's own `import.meta.require`: not a
 * write to it, nor the operand of `typeof` or `delete`, which a tagged rewrite
 * keeps as written ({@link bindModuleRequire}).
 */
function isImportMetaRequireRead({ node, parent, parentKey, inPattern }: ScopedAstNode): boolean {
	if (staticMemberPropertyName(node) !== "require" || !isImportMeta(asAstNode(node.object)) || inPattern) return false;
	switch (parent?.type) {
		case "AssignmentExpression":
		case "ForInStatement":
		case "ForOfStatement":
			return parentKey !== "left";
		case "UnaryExpression":
			return parent.operator !== "typeof" && parent.operator !== "delete";
		case "UpdateExpression":
			return false;
		default:
			return true;
	}
}

/** A span of extension source text. */
interface SourceSpan {
	readonly start: number;
	readonly end: number;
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
	let callee = asAstNode(call.callee);
	while (callee && isErasedValueWrapper(callee.type)) callee = asAstNode(callee.expression);
	return isIdentifier(callee, "eval");
}

/** An import of another file: its specifier, and the export it takes (`*` for a namespace import). */
interface ImportedName {
	readonly source: string;
	readonly name: string;
}

/**
 * What the analysis knows a value of a source file to be, as it follows a
 * `require` function to where it comes from: the `node:module` module object
 * (`module`), its `createRequire`, a `require` function that resolves from the
 * file itself (`require`: the CommonJS wrapper's, `module.require`, Bun's
 * `import.meta.require` and `require` global, or what `createRequire` returns
 * for the file's own location), one that resolves from another base
 * (`foreignRequire`), or the file's own location (`location`).
 */
type RequireSource = "module" | "createRequire" | "require" | "foreignRequire" | "location";

/** A value written to a binding, evaluated in `scope`; with `member`, the binding takes that member of it. */
interface BindingWrite {
	readonly value: StructuralAstNode;
	readonly scope: BindingScope;
	readonly member?: "createRequire";
}

/** What the analysis knows of one binding: one name declared in one scope. */
interface BindingSource {
	/** What an import of `node:module` binds; nothing writes an import. */
	imported?: RequireSource;
	/** The import of another file that binds it. */
	importedFrom?: ImportedName;
	/** Declared by a variable declaration, so {@link writes} are all its values. */
	declared: boolean;
	readonly writes: BindingWrite[];
	/** Written in a way the analysis does not follow: `+=`, `++`, destructuring, a loop. */
	opaque: boolean;
	/** What every write agrees the binding is, once computed; null when they disagree or one is unknown. */
	resolved?: RequireSource | null;
}

/**
 * Follows the `require` functions of one source file to where they come from,
 * over the scopes of one walk with names ({@link collectScopedAstNodes}). An
 * identifier means what its declaration says: an import of `node:module`, or a
 * variable that its initialiser and every assignment agree on. A parameter, a
 * function declaration, or a variable that one write leaves unknown means
 * nothing, so a local function named `require` or `createRequire` is never
 * taken for Node's. It reads the file as Babel binds it, where an ambient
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
							? "*"
							: specifier?.type === "ImportDefaultSpecifier"
								? "default"
								: moduleExportName(asAstNode(specifier?.imported));
					if (name === null) continue;
					if (!fromNodeModule) {
						this.#binding(scope, local.name).importedFrom = { source: source.value, name };
					} else if (name === "*" || name === "default") {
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
		switch (node?.type) {
			case "Identifier": {
				if (typeof node.name !== "string") return null;
				const bindingScope = this.#scopeOf(scope, node.name);
				if (bindingScope) {
					const binding = this.#bindings.get(bindingScope)?.get(node.name);
					return binding ? this.#sourceOf(binding) : null;
				}
				// A global: the CommonJS wrapper's `require` (Bun gives ES modules one too) and `__filename`.
				return node.name === "require" ? "require" : node.name === "__filename" ? "location" : null;
			}
			case "MemberExpression":
			case "OptionalMemberExpression": {
				const object = asAstNode(node.object);
				const name = staticMemberPropertyName(node);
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
				// `process.getBuiltinModule("node:module")`
				if (
					isUncomputedMember(invoked, "process", "getBuiltinModule") &&
					!this.#scopeOf(scope, "process") &&
					isNodeModuleSpecifier(argument)
				) {
					return "module";
				}
				const callee = this.of(invoked, scope);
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
				if (source !== null && source !== "location") names.add(name);
			}
		}
		return names;
	}

	/**
	 * The import of another file that a called function comes from: an imported
	 * name (a default import takes `default`), or a member of a namespace import.
	 */
	importOf(node: StructuralAstNode | null, scope: BindingScope): ImportedName | null {
		if (node && isMemberNode(node)) {
			const name = staticMemberPropertyName(node);
			const namespace = this.#importedFrom(asAstNode(node.object), scope);
			return name !== null && namespace?.name === "*" ? { source: namespace.source, name } : null;
		}
		const importedFrom = this.#importedFrom(node, scope);
		return importedFrom && importedFrom.name !== "*" ? importedFrom : null;
	}

	#importedFrom(node: StructuralAstNode | null, scope: BindingScope): ImportedName | undefined {
		if (node?.type !== "Identifier" || typeof node.name !== "string") return undefined;
		const bindingScope = this.#scopeOf(scope, node.name);
		return bindingScope ? this.#bindings.get(bindingScope)?.get(node.name)?.importedFrom : undefined;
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
			if (
				init &&
				moduleExportName(key) === "createRequire" &&
				local?.type === "Identifier" &&
				typeof local.name === "string"
			) {
				const binding = this.#binding(target, local.name);
				binding.declared = true;
				binding.writes.push({ value: init, scope, member: "createRequire" });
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
		if (member) return source === "module" ? "createRequire" : null;
		if (source) return source;
		// A variable holds the location when its value is the location, or one
		// call over the location itself, not over another variable: a chain of
		// variables never stretches the one call that {@link isOwnBase} allows.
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
	/** Each read of the module's own `import.meta.require` ({@link isImportMetaRequireRead}). */
	readonly importMetaRequires: readonly SourceSpan[];
	/** The names the module exports a `require` function under that resolves from the module itself. */
	readonly exportedRequires: readonly string[];
	/** Each name the module exports from another graph file, which a `require` lookup follows ({@link resolveRequireExport}). */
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
	 * The module declares a top-level `require` of its own that exists at run
	 * time: not one that only an ambient declaration or a type-only import declares.
	 */
	readonly declaresRequire: boolean;
	/**
	 * A `require` function of the module, or an object that carries one
	 * (`import.meta`, the CommonJS wrapper's `module` and `arguments`,
	 * `node:module`, its `createRequire`), reaches code that the analysis does
	 * not follow: a call it records no specifier for (`(0, require)(…)`, a
	 * specifier that is not a literal, a `createRequire` of another base), a
	 * value it stores, passes, returns or exports, a re-export of `node:module`,
	 * an `import("node:module")`, or a direct `eval` ({@link isDirectEval}),
	 * whose code can call any of them. Such a module's `require` is its load's
	 * only when the load tags the module ({@link taggedGraphModules}).
	 */
	readonly escapesRequire: boolean;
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
function collectExtensionSpecifierReferences(
	source: string,
	importerPath: string,
	ast: ParseResult = parseExtensionSource(source, importerPath),
): ExtensionSourceReferences {
	const references: ExtensionSpecifierReference[] = [];
	const createRequireCallees: CreateRequireCallee[] = [];
	const exportedRequires: string[] = [];
	const reexports: ReexportReference[] = [];
	const starReexports: string[] = [];
	const localExports: string[] = [];
	const importedCalls: ImportedCallReference[] = [];
	const hostRequires: string[] = [];
	let declaresRequire = false;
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
		const type = options ? literalImportType(options) : undefined;
		if (type !== null) {
			record("import", source, nativeAssetType(type, source));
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
		record("import", source, undefined, spans);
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
			case "Program":
				declaresRequire = scope.valueNames?.has("require") === true;
				break;
			case "ImportDeclaration":
				record("import", node.source, declarationAssetType(node));
				break;
			case "ImportExpression":
				// `import.source()` and `import.defer()` take no import attributes.
				if (node.phase) record("import", node.source);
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
	const importMetaRequires: SourceSpan[] = [];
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
				if (isImportMetaRequireRead(scoped) && typeof node.start === "number" && typeof node.end === "number") {
					importMetaRequires.push({ start: node.start, end: node.end });
				}
				break;
			case "CallExpression":
			case "OptionalCallExpression":
				// A direct `eval` can call any `require` function in its scope. Its
				// string is not read for specifiers: a file that only it reaches
				// stays outside the graph.
				if (isDirectEval(node)) escapesRequire = true;
				break;
			default:
				continue;
		}
		const source = runtimeSources.of(node, scope);
		if (source === null || source === "location") continue;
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
	return {
		references,
		createRequireCallees,
		factoryValues,
		importMetaRequires,
		exportedRequires,
		reexports,
		starReexports,
		localExports: starReexports.length > 0 ? localExports : [],
		importedCalls,
		hostRequires,
		declaresRequire,
		escapesRequire,
	};
}

const EXTENSION_PARSE_CACHE_SCHEMA_VERSION = 3;
// Part of every cache key, raised by one whenever what the analysis records
// for the same source changes (a field, or what one means), so that an
// analysis cached under an earlier rule is never read back. Unlike the schema
// version, it keeps the table, its columns and the rows that other omp
// versions sharing the cache still read under their own keys. The
// `references` column stores every field of {@link ExtensionSourceReferences}.
const EXTENSION_SOURCE_ANALYSIS_REVISION = 7;
const CREATE_EXTENSION_PARSE_CACHE_TABLE =
	"CREATE TABLE IF NOT EXISTS extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)";
const EXTENSION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const EXTENSION_PARSE_CACHE_MAX_ENTRIES = 10_000;

interface ExtensionSourceAnalysis extends ExtensionSourceReferences {
	readonly sourceType: "script" | "module";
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
		const {
			references,
			createRequireCallees,
			factoryValues,
			importMetaRequires,
			exportedRequires,
			reexports,
			starReexports,
			localExports,
			importedCalls,
			hostRequires,
			declaresRequire,
			escapesRequire,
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
							isSpan(reference.runtimeImport.options))),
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
			!Array.isArray(importMetaRequires) ||
			!importMetaRequires.every(isSpan) ||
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
			typeof declaresRequire !== "boolean" ||
			typeof escapesRequire !== "boolean"
		) {
			return null;
		}
		return {
			sourceType: row.source_type,
			references: references as ExtensionSpecifierReference[],
			createRequireCallees: createRequireCallees as CreateRequireCallee[],
			factoryValues: factoryValues as FactoryValueSpan[],
			importMetaRequires: importMetaRequires as SourceSpan[],
			exportedRequires,
			reexports: reexports as ReexportReference[],
			starReexports,
			localExports,
			importedCalls: importedCalls as ImportedCallReference[],
			hostRequires,
			declaresRequire,
			escapesRequire,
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
			// The `references` column holds every other field of the analysis.
			const { sourceType, hasCommonJsSyntax, ...stored } = analysis;
			db.run(
				"INSERT OR REPLACE INTO extension_parse_cache (cache_key, source_type, [references], commonjs_syntax) VALUES (?, ?, ?, ?)",
				[cacheKey, sourceType, JSON.stringify(stored), hasCommonJsSyntax ? 1 : 0],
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
 * An edit of extension source: `text` in place of `start`–`end`, or, when the
 * span is empty, inserted at `start`. A replacement only ever stands for a
 * string literal, an `import.meta.require` read, or an `import()` up to its
 * options argument ({@link runtimeImportEdits}), which hold no other edit; a
 * wrap is two insertions ({@link wrapEdits}), so each edit inside the span it
 * wraps still applies there.
 */
interface SourceEdit extends SourceSpan {
	readonly text: string;
	/** Where an insertion falls among the insertions at its position ({@link compareSourceEdits}). */
	readonly insertion?: { readonly phase: number; readonly rank: number };
}

// The phases of the insertions at one position: the module's prologue, then
// the closings of the wraps that end there, then the openings of those that
// start there.
const PROLOGUE_INSERTION = 0;
const CLOSING_INSERTION = 1;
const OPENING_INSERTION = 2;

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
const packageManifestCache = new Map<string, Record<string, unknown> | null>();
const bareDependencyResolutionCache = new Map<string, string | null>();
const bareRequireResolutionCache = new Map<string, string | null>();
const realpathCache = new Map<string, string>();
const nativeAddonResolutionCache = new Map<string, string | null>();
const nativeAddonRequireScanCache = new Map<string, Promise<boolean>>();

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
 * The query that marks an untagged reach which a load's rewrite writes to a
 * file that the load's walk counts as an extension's own and does not hold
 * as CommonJS, or to a file whose kind is open and whose plain path holds
 * host code's CommonJS record ({@link keptCommonJsPlainPaths}), or which the
 * rewrite of an untagged record writes to an ES module whose plain path
 * re-exports a load's record or holds such a record
 * ({@link GraphSpecifierTags.marks}); an untagged reach of a CommonJS file of
 * the graph carries {@link UNTAGGED_COMMONJS_QUERY} instead. Bun keys each
 * marked path apart from the file's plain path, so the plain path then comes
 * only from code that the loader did not write, or from a load whose walk
 * counts the file as a package dependency, and a marked path always takes
 * the untagged record, of the kind that its marker names
 * ({@link servesCommonJs}).
 */
const UNTAGGED_QUERY = "omp-untagged";
/**
 * The untagged marker of a CommonJS file of a load's graph
 * ({@link UNTAGGED_QUERY}). Bun keys it apart from the ES one too, so where
 * two walks give one file two kinds, their untagged reaches of it write two
 * keys, and the hook serves each as the kind that its marker names.
 */
const UNTAGGED_COMMONJS_QUERY = "omp-untagged-commonjs";
const LOAD_TAG_QUERY = new RegExp(`\\?(?:mtime=(\\d+)|(${UNTAGGED_COMMONJS_QUERY})|${UNTAGGED_QUERY})$`);

/**
 * `value` with the `?mtime=<tag>` cache-bust of a load; with no tag, the
 * untagged marker of the kind that `mark` names, if any, else as it is.
 */
function withLoadTag(value: string, tag: string | null, mark?: ExtensionModuleKind): string {
	if (tag) return `${value}?mtime=${tag}`;
	if (!mark) return value;
	return `${value}?${mark === "commonjs" ? UNTAGGED_COMMONJS_QUERY : UNTAGGED_QUERY}`;
}

/**
 * The query of a native asset key ({@link nativeAssetSpecifier}). No source
 * hook's filter takes it ({@link installExtensionGraphHook}), so Bun reads the
 * file as the import's `type` attribute says, as it reads a file that no hook
 * serves.
 */
const NATIVE_ASSET_QUERY = "omp-native-import";

/**
 * The key by which a native asset reach of `resolvedPath` imports it as
 * `assetType`: the raw path, whose query Bun keeps (a `file:` URL loses it),
 * with the asset query of that type and the importer's load tag, so that a
 * later load reads the file as it is then.
 */
function nativeAssetSpecifier(resolvedPath: string, assetType: string, tag: string | null): string {
	const query = `${NATIVE_ASSET_QUERY}=${assetType}${tag ? `&mtime=${tag}` : ""}`;
	return `${stripWindowsExtendedLengthPathPrefix(resolvedPath)}?${query}`;
}

/** Whether a native asset key reaches `resolvedPath`: a source file, which a source hook can serve, and no bundled virtual module. */
function isNativeAssetTarget(resolvedPath: string): boolean {
	return hasSourceModuleExtension(resolvedPath) && !isBundledVirtualSpecifier(resolvedPath);
}

/** The file that a native asset key of a literal import specifier reaches ({@link isNativeAssetTarget}), if any. */
function nativeAssetTarget(specifier: string, importerPath: string): string | null {
	try {
		const resolved = resolveGraphImport(specifier, importerPath);
		return resolved && isNativeAssetTarget(resolved) ? resolved : null;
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
 * importer's load tag, and a function whose `import()` stays in the module,
 * so that Bun resolves the code specifier from the module.
 */
function runtimeImportPrefix(codeSpecifier: string, assetPath: string, tag: string | null): string {
	const args = [codeSpecifier, stripWindowsExtendedLengthPathPrefix(assetPath), tag].map(value =>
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

/**
 * Split a served graph path or a pinned specifier into its path, the `?mtime=`
 * tag of the load it is for, and the kind that its untagged marker names, if
 * it carries one.
 */
function splitLoadTag(value: string): {
	sourcePath: string;
	tag: string | null;
	mark: ExtensionModuleKind | undefined;
} {
	const match = LOAD_TAG_QUERY.exec(value);
	if (!match) return { sourcePath: value, tag: null, mark: undefined };
	const tag = match[1] ?? null;
	const mark = tag !== null ? undefined : match[2] ? "commonjs" : "esm";
	return { sourcePath: value.slice(0, match.index), tag, mark };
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
	/**
	 * The rewrite's owner key: a load's tag, or an untagged walk's scope key.
	 * It binds the module's `require` ({@link bindModuleRequire}), `node:module`
	 * and `createRequire` ({@link bindFactories}) to that owner's records.
	 * Null names no fixed owner; absent when the rewrite serves no graph.
	 */
	readonly load?: string | null;
	/**
	 * The untagged marker that a specifier of `resolvedPath` that carries no
	 * tag carries instead, if any, by the kind that it names: an import, an
	 * `export … from`, an `import()` or a pinned `require()` of a CommonJS file
	 * of a load's graph carries the CommonJS one
	 * ({@link UNTAGGED_COMMONJS_QUERY}), and one of any other file that the
	 * walk of that graph counts as an extension's own, or whose kind is open
	 * and whose plain path is host code's ({@link keptCommonJsPlainPaths}),
	 * the ES one ({@link UNTAGGED_QUERY}, {@link untaggedMarks}); so, in the
	 * untagged record that the hook serves, does one of an ES module whose
	 * plain path re-exports a load's record or is host code's
	 * ({@link untaggedRecordSpecifiers}). Absent when the rewrite serves no
	 * load.
	 */
	readonly marks?: (resolvedPath: string) => ExtensionModuleKind | undefined;
}

/**
 * Which untagged marker an untagged specifier that a load's rewrite writes
 * carries, if any: the CommonJS one ({@link UNTAGGED_COMMONJS_QUERY}) for a
 * CommonJS file of the load's graph (`isGraphCommonJs`), and the ES one
 * ({@link UNTAGGED_QUERY}) for any other file of `own`, the files that the
 * walk which prepared the module counts as an extension's own
 * ({@link GraphFiles.own}). The walk fixed `own` and the kinds of its files
 * before the load began, so the load writes one key for each file for its
 * whole life, and every load whose walk counts the file as an extension's
 * own and gives it the same kind writes the same key for its untagged record.
 */
function untaggedMarks(
	isGraphCommonJs: (resolvedPath: string) => boolean,
	own: ReadonlySet<string>,
): (resolvedPath: string) => ExtensionModuleKind | undefined {
	return resolvedPath =>
		isGraphCommonJs(resolvedPath) ? "commonjs" : own.has(realpathOrSelf(resolvedPath)) ? "esm" : undefined;
}

/**
 * The tags of an untagged graph record: no import tag, the untagged marker
 * of its kind on each CommonJS file of the graph (`isGraphCommonJs`) and
 * each file of `own` ({@link untaggedMarks}), and the walk's `scopeKey` for
 * its `require`, `node:module` and `createRequire` bindings.
 */
function untaggedLoadSpecifiers(
	isGraphCommonJs: (resolvedPath: string) => boolean,
	own: ReadonlySet<string>,
	scopeKey: string | null,
): GraphSpecifierTags {
	return { relative: null, resolved: () => null, load: scopeKey, marks: untaggedMarks(isGraphCommonJs, own) };
}

/**
 * The owner key to which a rewrite binds `node:module` and `createRequire`
 * ({@link bindFactories}): its relative imports' tag, else its load tag or
 * untagged walk's scope key.
 */
function factoryBindingTag(tags: GraphSpecifierTags): string | null | undefined {
	return tags.relative ?? tags.load;
}

/**
 * What a rewrite binds: the module's imports of `node:module`, its
 * `createRequire` calls, and its `createRequire` and `node:module` values.
 */
type FactoryBindings = Pick<ExtensionSourceAnalysis, "references" | "createRequireCallees" | "factoryValues">;

/**
 * Bind the module's `node:module` and `createRequire` to the owner whose key
 * is `tag`: a tagged load or an untagged walk's files ({@link ownerOf}).
 * Each import, re-export or `import()` of `node:module` takes the owner's
 * module object ({@link nodeModuleSource}); each `createRequire` call,
 * whatever its base, and each `createRequire` or `node:module` value that
 * leaves the module's own calls is wrapped in {@link bindGraphCreateRequire}
 * or {@link bindNodeModule} ({@link wrapEdits}), so edits inside it apply too.
 * An untagged record keeps the scope of the walk that prepared its rewrite,
 * even if another walk later prepares the same file.
 * With no owner key, only each `createRequire` call of another base is
 * wrapped. Its `require` resolves from that base as the loader resolves,
 * where native resolution fails inside a compiled omp (#7728), and reaches
 * no load's tagged records.
 */
function bindFactories(
	source: string,
	importerPath: string,
	{ references, createRequireCallees, factoryValues }: FactoryBindings,
	tag: string | null | undefined,
): SourceEdit[] {
	if (!tag) {
		return createRequireCallees
			.filter(callee => callee.foreignBase)
			.flatMap(callee => wrapEdits(callee, `globalThis.${BIND_CREATE_REQUIRE_GLOBAL}(`, ")"));
	}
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
	return edits;
}

/** The query for a tagged load's or untagged walk's `node:module` ({@link nodeModuleSource}). */
const NODE_MODULE_QUERY = "omp-node-module";

/**
 * The specifier by which a graph module imports its owner's `node:module`:
 * the module's own path with a query carrying a load tag or untagged walk
 * scope key, served by a load-time hook ({@link serveNodeModuleSource}).
 */
function nodeModuleSource(importerPath: string, tag: string): string {
	return `${stripWindowsExtendedLengthPathPrefix(importerPath)}?${NODE_MODULE_QUERY}=${tag}`;
}

/**
 * The `node:module` of the load tag or untagged walk scope key in `servedPath`:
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

/** Install the hook that serves tagged loads' and untagged walks' `node:module` ({@link serveNodeModuleSource}), once. */
function installNodeModuleHook(): void {
	if (isNodeModuleHookInstalled) return;
	isNodeModuleHookInstalled = true;
	Bun.plugin({
		name: "omp:legacy-pi-node-module",
		setup(build) {
			build.onLoad({ filter: new RegExp(`\\?${NODE_MODULE_QUERY}=\\d+$`), namespace: "file" }, args =>
				serveNodeModuleSource(args.path),
			);
		},
	});
}

/** The hoisted function by which an ES module of a load's graph reaches the load's `require` ({@link bindModuleRequire}). */
const MODULE_REQUIRE_FORWARDER = "__ompLegacyPiRequire";

/**
 * Make Bun's `require` and `import.meta.require` of an ES module its owner's:
 * for a tagged module, the load whose tag it carries; for an untagged
 * record, the walk whose scope key its rewrite carries. The latter gives
 * a CommonJS file of that graph, and a file it counts as an extension's own
 * or whose plain path re-exports a load's record, its untagged record, never
 * another load's, as the module's imports do ({@link loadBoundRequire}).
 * A null key falls back to the walk that last prepared the module.
 * In front of the module's first line (after a byte-order mark and a
 * hashbang), so no line moves, the rewrite declares a hoisted function that
 * forwards each call, with its `this` and arguments, to the load's `require`,
 * built on the first call and kept; and, for a module with no top-level
 * `require` of its own, a hoisted `require` that forwards to it. Being
 * hoisted, both answer a call that comes before the module's body runs, as a
 * function of the module that another module of an import cycle calls does.
 * A statement then builds the load's `require`, if no call has, gives the
 * forwarders its `resolve`, `cache`, `extensions` and `main`, and sets
 * `import.meta.require` to the forwarder. Each read of the module's own
 * `import.meta.require` takes the forwarder too, so it is the load's before
 * the body runs. Every call keeps its text, and a file of the load's graph
 * that any call reaches, whatever its form or specifier, gets the load's
 * record; a nested `require` shadows the module's as any binding does.
 */
function bindModuleRequire(
	source: string,
	modulePath: string,
	tag: string | null,
	{ declaresRequire, importMetaRequires }: Pick<ExtensionSourceAnalysis, "declaresRequire" | "importMetaRequires">,
): SourceEdit[] {
	let at = source.charCodeAt(0) === 0xfeff ? 1 : 0;
	let lineBreak = "";
	if (source.startsWith("#!", at)) {
		const lineEnd = source.indexOf("\n", at);
		at = lineEnd === -1 ? source.length : lineEnd + 1;
		lineBreak = lineEnd === -1 ? "\n" : "";
	}
	const bound = `${MODULE_REQUIRE_FORWARDER}Bound`;
	const forwarders = declaresRequire ? MODULE_REQUIRE_FORWARDER : `${MODULE_REQUIRE_FORWARDER}, require`;
	const build = `globalThis.${LOAD_REQUIRE_GLOBAL}(${JSON.stringify(modulePath)}, ${JSON.stringify(tag)}, ${forwarders})`;
	const statement = [
		`function ${MODULE_REQUIRE_FORWARDER}() { return (${bound} ??= ${build}).apply(this, arguments); }`,
		...(declaresRequire ? [] : [`function require() { return ${MODULE_REQUIRE_FORWARDER}.apply(this, arguments); }`]),
		`var ${bound}; ${bound} ??= ${build};`,
		`import.meta.require = ${MODULE_REQUIRE_FORWARDER};`,
	].join(" ");
	return [
		...importMetaRequires.map(({ start, end }) => ({ start, end, text: MODULE_REQUIRE_FORWARDER })),
		{
			start: at,
			end: at,
			text: `${lineBreak}${statement} `,
			insertion: { phase: PROLOGUE_INSERTION, rank: 0 },
		},
	];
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
 * `require()` targets. Literal absolute and `file:` URL imports take the
 * target's key only when the rewrite tags or marks it; otherwise they stay
 * as written. A load's rewrite ({@link LegacyPiLoad}) tags a resolved target
 * only when the load tags that file, so every importer of one file in one
 * load writes the same specifier, while files that no import tags (the
 * transitive ESM imports of package dependencies) keep a query-free path for
 * Bun's runtime `node_modules` resolution. A load's rewrite, tagged or not,
 * writes each untagged specifier of a CommonJS file of the graph or of a file
 * that the walk of the graph counts as an extension's own (an import, an
 * `export … from`, an `import()` or a pinned `require()`, relative ones of an
 * untagged module included) with the untagged marker of its kind instead
 * ({@link UNTAGGED_COMMONJS_QUERY}, {@link UNTAGGED_QUERY}), as the rewrite
 * of an untagged record does for an ES module whose plain path re-exports a
 * load's record ({@link GraphSpecifierTags.marks}), so that the file's plain
 * path is left to code the loader did not write, and to a load that leaves
 * the file untagged while its walk counts it as a package dependency. Host
 * package rewrites (legacy
 * `@(scope)/pi-*`, TypeBox shim) always emit `file://` URLs because they resolve
 * to in-process host code that never changes between reloads. A tagged rewrite
 * also binds the module's `node:module` and `createRequire` calls and values
 * to its load; an untagged graph record binds them to its walk's scope,
 * and a rewrite that serves no graph binds only `createRequire` calls of
 * another base to no owner ({@link bindFactories}). Each graph rewrite
 * binds the module's `require` too ({@link bindModuleRequire}).
 *
 * Synchronous, so that an `onLoad` callback serves every graph module at once
 * (Bun refuses to `require()` a module an asynchronous callback served). The
 * bundled-mode override map must be complete first
 * ({@link ensureLegacyPiOverridesReady}), as it is once a load has started.
 */
function rewriteLegacyExtensionSource(
	source: string,
	importerPath: string,
	tags: GraphSpecifierTags,
	/** The walk that read `source` for `importerPath`, whose memo holds the files it reaches. */
	sources?: ExtensionGraphSources,
): string {
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const edits: SourceEdit[] = [];
	for (const reference of analysis.references) {
		if (reference.kind !== "import") continue;

		const specifier = reference.specifier;
		// A native asset reach takes a key that no source hook serves, so that
		// Bun reads the file as its attribute says.
		if (reference.assetType !== undefined && !isHostServedSpecifier(specifier)) {
			const assetPath = nativeAssetTarget(specifier, importerPath);
			if (assetPath) {
				edits.push(specifierEdit(reference, nativeAssetSpecifier(assetPath, reference.assetType, tags.relative)));
				continue;
			}
		}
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
			const resolved = packageImportPath(specifier, resolvePackageImportSpecifier(specifier, importerPath));
			if (resolved) {
				replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved), tags.marks?.(resolved));
			}
		}
		if (!replacement && isBareExtensionDependencySpecifier(specifier)) {
			const resolved = resolveExtensionBareDependency(specifier, importerPath);
			if (resolved) {
				replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved), tags.marks?.(resolved));
			}
		}
		if (
			!replacement &&
			(tags.relative || tags.marks) &&
			RELATIVE_SPECIFIER.test(specifier) &&
			!specifier.includes("?")
		) {
			if (specifier === "." || specifier === "..") {
				// A directory's index: pin the file it resolves to, which the load
				// tags as it tags every other import of that file.
				try {
					const resolved = realpathOrSelf(Bun.resolveSync(specifier, path.dirname(importerPath)));
					if (hasSourceModuleExtension(resolved) && (tags.relative || tags.marks?.(resolved))) {
						replacement = toGraphImportSpecifier(
							resolved,
							tags.resolved("import", resolved),
							tags.marks?.(resolved),
						);
					}
				} catch {
					// Unresolvable here: Bun reports it when the import runs.
				}
			} else if (tags.relative) {
				replacement = withLoadTag(specifier, tags.relative);
			} else {
				// An untagged module's relative import keeps its plain path, but for
				// a file that carries an untagged marker: a CommonJS file of the
				// graph, or a file that the walk counts as an extension's own.
				try {
					const resolved = resolveGraphImport(specifier, importerPath);
					const mark = resolved ? tags.marks?.(resolved) : undefined;
					if (mark) replacement = withLoadTag(specifier, null, mark);
				} catch {
					// Unresolvable here: Bun reports it when the import runs.
				}
			}
		}
		if (!replacement && isAbsoluteOrFileUrlSpecifier(specifier)) {
			const resolved = resolveAbsoluteOrFileUrlImport(specifier, importerPath);
			if (resolved) {
				const targetTag = tags.resolved("import", resolved);
				const targetMark = tags.marks?.(resolved);
				if (targetTag || targetMark) replacement = toGraphImportSpecifier(resolved, targetTag, targetMark);
			}
		}
		const runtimeAssetPath =
			reference.runtimeImport && !isHostServedSpecifier(specifier)
				? nativeAssetTarget(specifier, importerPath)
				: null;
		if (reference.runtimeImport && runtimeAssetPath) {
			const prefix = runtimeImportPrefix(replacement ?? specifier, runtimeAssetPath, tags.relative);
			edits.push(...runtimeImportEdits(reference.runtimeImport, prefix));
		} else if (replacement && replacement !== specifier) {
			edits.push(specifierEdit(reference, replacement));
		}
	}
	// Resolve `require()` targets against the original source rather than the
	// import-rewritten text: the rewrite embeds a per-load `?mtime=` tag, which
	// would give every load a fresh parse-cache key and force a Babel reparse.
	for (const pin of pinSpecifiers(resolveExtensionSpecifierTargets(analysis, importerPath, false, sources), tags)) {
		edits.push(...pin.edits);
	}
	edits.push(...bindFactories(source, importerPath, analysis, factoryBindingTag(tags)));
	if (tags.load !== undefined) edits.push(...bindModuleRequire(source, importerPath, tags.load, analysis));
	return applySourceEdits(source, edits);
}

/**
 * Test seam for compiled-binary legacy extension source rewriting. It tags by
 * importer: relative imports carry `mtimeTag` and every resolved import carries
 * `resolvedImportMtimeTag`; pinned `require()` targets stay plain. It serves no
 * load, so it binds no module `require`.
 */
export async function __rewriteLegacyExtensionSourceForTests(
	source: string,
	importerPath: string,
	mtimeTag: string | null = null,
	resolvedImportMtimeTag: string | null = mtimeTag,
): Promise<string> {
	await ensureLegacyPiOverridesReady();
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
 * deps; with no tag, the untagged marker of `mark`'s kind, if any. Other
 * untagged paths keep the `file://` form; bundled virtual specifiers pass
 * through unchanged.
 * Bun ignores queries on `file://` URLs, so a specifier with a query must
 * never use that form.
 */
function toGraphImportSpecifier(resolvedPath: string, mtimeTag: string | null, mark?: ExtensionModuleKind): string {
	if (isBundledVirtualSpecifier(resolvedPath)) {
		return resolvedPath;
	}
	if (!mtimeTag && !mark) {
		return url.pathToFileURL(stripWindowsExtendedLengthPathPrefix(resolvedPath)).href;
	}
	return withLoadTag(stripWindowsExtendedLengthPathPrefix(resolvedPath), mtimeTag, mark);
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
 * {@link SUPPORTED_PACKAGE_REQUIRE_CONDITIONS} for a `require()`.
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

function findNodePackageRoot(packageName: string, importerPath: string): string | null {
	const cacheKey = `${packageName}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = nodePackageRootCache.get(cacheKey);
	if (cached !== undefined) return cached;
	const root = findNodePackageRootUncached(packageName, importerPath);
	nodePackageRootCache.set(cacheKey, root);
	return root;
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
		const glob = new Bun.Glob(path.join(pattern, "package.json"));
		for (const match of glob.scanSync({ cwd: dir, onlyFiles: true })) {
			const memberRoot = path.dirname(path.join(dir, match));
			const memberManifest = readPackageManifest(memberRoot);
			if (memberManifest?.name === packageName) {
				return memberRoot;
			}
		}
	}
	return null;
}

function readPackageManifest(packageRoot: string): Record<string, unknown> | null {
	const cached = packageManifestCache.get(packageRoot);
	if (cached !== undefined) return cached;
	let manifest: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
		manifest = isRecord(parsed) ? parsed : null;
	} catch {
		// An unreadable or malformed package.json gives no manifest.
	}
	packageManifestCache.set(packageRoot, manifest);
	return manifest;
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

	/** The text the walk read, or the file as it is now when the walk read none. */
	readSync(modulePath: string): string {
		let text = this.#texts.get(modulePath);
		if (text === undefined) {
			text = fs.readFileSync(modulePath, "utf8");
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
		} catch {
			return [];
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
			verdict = isCommonJsModulePath(this, modulePath, undefined, "commonjs");
			this.#commonJsVerdicts.set(modulePath, verdict);
		}
		return verdict;
	}
}

/**
 * The kind that the own facts of the source file at `modulePath` give it,
 * whatever walk reaches it: its extension (`.cjs` and `.cts` are CommonJS,
 * any other but `.js` and `.jsx` an ES module), its package's `type`, and its
 * own syntax as the walk's analysis reads it (module syntax gives an ES
 * module; a global `require()` call or an `exports` or `module.exports`
 * reference, CommonJS). None for a `.js` or `.jsx` file with neither syntax
 * in a package with no `type`: its kind is open, and each walk classes it by
 * the edge that reaches it ({@link isCommonJsModulePath}).
 */
async function ownModuleKind(
	sources: ExtensionGraphSources,
	modulePath: string,
	sourceType?: "script" | "module",
): Promise<ExtensionModuleKind | undefined> {
	const extension = path.extname(modulePath).toLowerCase();
	if (extension === ".cjs" || extension === ".cts") {
		return "commonjs";
	}
	if (extension !== ".js" && extension !== ".jsx") {
		return "esm";
	}

	const packageRoot = findPackageRoot(modulePath);
	const manifest = packageRoot ? readPackageManifest(packageRoot) : null;
	if (manifest?.type === "module") {
		return "esm";
	}
	if (manifest?.type === "commonjs") {
		return "commonjs";
	}
	// A caller-supplied `module` verdict is final; any other outcome needs the
	// cached analysis (source type plus CommonJS syntax), so read the file once.
	if (sourceType === "module") {
		return "esm";
	}
	const analysis = await sources.analyze(modulePath);
	if ((sourceType ?? analysis.sourceType) === "module") {
		return "esm";
	}
	return analysis.hasCommonJsSyntax ? "commonjs" : undefined;
}

async function isCommonJsModulePath(
	sources: ExtensionGraphSources,
	modulePath: string,
	sourceType?: "script" | "module",
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	const ownKind = await ownModuleKind(sources, modulePath, sourceType);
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
	sourceType?: "script" | "module",
	inheritedKind?: ExtensionModuleKind,
): Promise<boolean> {
	const extension = path.extname(modulePath).toLowerCase();
	if (modulePath === entryRealPath && extension !== ".cjs" && extension !== ".cts") {
		return false;
	}
	return isCommonJsModulePath(sources, modulePath, sourceType, inheritedKind);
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

function resolveNodePackageFallback(
	packageRoot: string,
	subpath: string | null,
	manifest: Record<string, unknown>,
): string | null {
	if (subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, subpath));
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

function resolveNodePackageDependency(specifier: string, importerPath: string): string | null {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = readPackageManifest(packageRoot);
	if (!manifest) return null;
	return Object.hasOwn(manifest, "exports")
		? resolveNodePackageExport(packageRoot, parsed.subpath, manifest)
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

function resolveExtensionBareDependency(specifier: string, importerPath: string): string | null {
	if (!isBareExtensionDependencySpecifier(specifier)) {
		return null;
	}

	const cacheKey = `${specifier}\0${path.resolve(path.dirname(importerPath))}`;
	const cached = bareDependencyResolutionCache.get(cacheKey);
	if (cached !== undefined) return cached;
	const resolved = resolveExtensionBareDependencyUncached(specifier, importerPath);
	bareDependencyResolutionCache.set(cacheKey, resolved);
	return resolved;
}

function resolveExtensionBareDependencyUncached(specifier: string, importerPath: string): string | null {
	// Resolve against the runtime package manifest first. Besides working in a
	// compiled binary, this preserves the package's ESM `import` condition when
	// the absolute target is later loaded outside normal package resolution.
	const packageResolved = resolveNodePackageDependency(specifier, importerPath);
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
	const resolved = resolveExtensionNativeAddonUncached(specifier, importerPath);
	nativeAddonResolutionCache.set(cacheKey, resolved);
	return resolved;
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
	const resolved = resolveExtensionBareRequireUncached(specifier, importerPath);
	bareRequireResolutionCache.set(cacheKey, resolved);
	return resolved;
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
	if (
		specifier.startsWith(".") ||
		(path.isAbsolute(specifier) && !specifier.includes("?") && !specifier.includes("#"))
	) {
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

/**
 * A resolved target as a pinned `require()` and a CommonJS definition's import
 * take it: a bare path with `/` separators, plus the load's `?mtime=<tag>` when
 * the load tags the file, else the untagged marker of `mark`'s kind, if any.
 * Bun's `require("/x.ts?mtime=<tag>")` returns the module record of
 * `import("/x.ts?mtime=<tag>")`, so both share one record.
 */
function toGraphRequireSpecifier(resolvedPath: string, mtimeTag: string | null, mark?: ExtensionModuleKind): string {
	return withLoadTag(stripWindowsExtendedLengthPathPrefix(resolvedPath).replaceAll("\\", "/"), mtimeTag, mark);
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

/** The source file that an import of `importerPath` resolves to, as the graph's imports resolve. */
function resolveGraphImport(specifier: string, importerPath: string): string | null {
	if (specifier.startsWith(".")) {
		const candidate = Bun.resolveSync(specifier, path.dirname(importerPath));
		return hasSourceModuleExtension(candidate) ? realpathOrSelf(candidate) : null;
	}
	if (specifier.startsWith("#")) {
		return packageImportPath(specifier, resolvePackageImportSpecifier(specifier, importerPath));
	}
	if (isAbsoluteOrFileUrlSpecifier(specifier)) {
		return resolveAbsoluteOrFileUrlImport(specifier, importerPath);
	}
	return resolveExtensionBareDependency(specifier, importerPath);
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
			: getExtensionSourceAnalysis(fs.readFileSync(exporterPath, "utf8"), exporterPath);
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
 * sources, import specifiers.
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
		}
		if (!resolved) continue;
		resolvedReferences.push({ ...reference, resolved });
	}
	return resolvedReferences;
}

/**
 * The pins of resolved references, each tagged as `tags` tags its target, so
 * a `require()` gets the module record of the importer's load's imports of
 * the file; an untagged one of a CommonJS file of a load's graph, or of a file
 * that the walk of that graph counts as an extension's own, carries the
 * untagged marker of its kind ({@link GraphSpecifierTags.marks}). Literal
 * absolute imports and `require()` calls, and `file:` URL imports, stay as
 * written unless the rewrite tags or marks their target. A native asset reach
 * of a source file takes its native asset key ({@link nativeAssetSpecifier}),
 * and an `import()` of one whose options only run time reads chooses its key
 * when it runs ({@link runtimeImportPrefix}).
 */
function pinSpecifiers(references: readonly ResolvedSpecifierReference[], tags: GraphSpecifierTags): SpecifierPin[] {
	const pins: SpecifierPin[] = [];
	for (const reference of references) {
		const assetPath = isNativeAssetTarget(reference.resolved) ? reference.resolved : null;
		if (reference.assetType !== undefined && assetPath) {
			const replacement = nativeAssetSpecifier(assetPath, reference.assetType, tags.relative);
			pins.push({ key: specifierTargetKey(reference), replacement, edits: [specifierEdit(reference, replacement)] });
			continue;
		}
		const tag = tags.resolved(reference.kind, reference.resolved);
		const mark = tags.marks?.(reference.resolved);
		const keepsSpecifier = isAbsoluteOrFileUrlSpecifier(reference.specifier) && !tag && !mark;
		const code = keepsSpecifier ? reference.specifier : toGraphRequireSpecifier(reference.resolved, tag, mark);
		if (reference.runtimeImport && assetPath) {
			const replacement = runtimeImportPrefix(code, assetPath, tags.relative);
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

/** A graph-owned CommonJS module's executable source, with its specifiers pinned. */
interface PinnedCommonJsSource {
	readonly source: string;
	/** The pinned targets, which rebuild the definition from disk after its load clears it. */
	readonly specifierTargets: Map<string, string>;
}

/**
 * Pin every resolved specifier of a graph-owned CommonJS module, tagged as
 * `tags` tags it, and bind its `node:module` and `createRequire` to the load.
 */
function pinGraphCommonJsSource(
	source: string,
	modulePath: string,
	references: readonly ResolvedSpecifierReference[],
	bindings: FactoryBindings,
	tags: GraphSpecifierTags,
): PinnedCommonJsSource {
	const pins = pinSpecifiers(references, tags);
	return {
		source: applySourceEdits(source, [
			...pins.flatMap(pin => pin.edits),
			...bindFactories(source, modulePath, bindings, factoryBindingTag(tags)),
		]),
		specifierTargets: new Map(pins.map(pin => [pin.key, pin.replacement])),
	};
}

/**
 * Rebuild a CommonJS definition from disk using the targets its metadata
 * pinned. `tag` is the load's tag or that metadata's untagged graph scope key,
 * which binds its `node:module` and `createRequire` ({@link bindFactories}).
 */
function rewriteExtensionSpecifiersFromCache(
	source: string,
	importerPath: string,
	metadata: CommonJsModuleMetadata,
	tag: string,
): string {
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const edits = bindFactories(source, importerPath, analysis, tag);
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
	return edits.length === 0 ? source : applySourceEdits(source, edits);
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
		if (reference.kind === "require" && resolveExtensionNativeAddon(reference.specifier, modulePath)) {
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
// The walks whose read of an ES module its `onLoad` takes once instead of the
// disk, keyed by the path it serves (`<realpath>` or `<realpath>?mtime=<tag>`);
// each walk's memo holds the text it read and the files it imports. Each load
// deletes its keys when its import settles.
const pendingGraphSources = new Map<string, ExtensionGraphSources>();
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
const BIND_CREATE_REQUIRE_GLOBAL = "__ompLegacyPiBindCreateRequire";
const LOAD_REQUIRE_GLOBAL = "__ompLegacyPiLoadRequire";
const BIND_NODE_MODULE_GLOBAL = "__ompLegacyPiBindNodeModule";
const IMPORT_WITH_OPTIONS_GLOBAL = "__ompLegacyPiImportWithOptions";

interface CommonJsDefinition {
	readonly source: string;
	readonly filename: string;
	readonly dirname: string;
}

/**
 * One CommonJS preparation's graph, pinned targets and executable definition,
 * published together. Clearing the definition drops its source text, not the
 * graph and targets needed for a later first evaluation. An ES-module walk
 * never replaces this metadata.
 */
interface CommonJsModuleMetadata {
	readonly graph: GraphFiles;
	readonly specifierTargets: Map<string, string>;
	definition?: CommonJsDefinition;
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
 * record (`untaggedCommonJs`). A `require` that a load owns uses its own
 * load's record of a known graph target: the load's context when the load
 * tags the file, else the untagged one, never another load's, even while that
 * load is in flight ({@link graphRequireCall}); so does each untagged reach
 * that a load's rewrite writes, which carries the CommonJS untagged marker
 * ({@link UNTAGGED_COMMONJS_QUERY}). A reach by the plain path, or by a tag
 * that names no load that tags the file, comes from code that the loader did
 * not write and that no load owns: it uses the record of the one in-flight
 * load that tags the file, or of the load that started first, and makes no
 * third record; with none, the untagged one ({@link evaluateGraphCommonJsByPath}),
 * or the CommonJS record of the plain path that code no load owns made
 * before, if one stands ({@link plainPathCommonJsRecords}).
 * Definitions embed their load's tagged targets. An evaluation stays for the
 * life of the process: a load's, because a function of the load can require
 * the file at any later time; an untagged one, because the untagged import
 * records it backs and the untagged files that require it stay too, and Bun
 * evaluates none of them again, so evaluating the file again would give a
 * later `require()` another copy than theirs.
 */
interface CommonJsContext {
	readonly modules: Map<string, CommonJsModuleMetadata>;
	readonly cache: Map<string, CommonJsModuleRecord>;
}

function createCommonJsContext(): CommonJsContext {
	return { modules: new Map(), cache: new Map() };
}

const untaggedCommonJs = createCommonJsContext();

/**
 * The files of one walk's graph that a `require` function of a load of it
 * reaches as graph files ({@link graphRequireCall}): every source file of the
 * graph, and its CommonJS files, which the loader evaluates; and the files
 * that the walk counts as an extension's own, which decide whether such a
 * `require` gives a file of the graph that the load leaves untagged its
 * marked key or its plain path; an ES module whose plain path re-exports a
 * load's record gets its marked key ({@link plainPathReexportsLoadRecord}).
 */
interface GraphFiles {
	/** The process-unique key that binds an untagged record's factories to this walk's files. */
	readonly scopeKey: string;
	readonly modules: ReadonlySet<string>;
	readonly commonJs: ReadonlySet<string>;
	/**
	 * The real paths of the files that this walk counts as the extension's own
	 * ({@link extensionOwnModules}), whatever another walk counted. Each load
	 * of the walk keeps this set for its whole life.
	 */
	readonly own: ReadonlySet<string>;
}

/**
 * For each module of a graph, the files of the graph of the walk that last
 * prepared it ({@link ensureExtensionGraphHook}). An ES module's untagged
 * rewrite reads them once when served, fixing its import policy and the scope
 * key of its `require`, `node:module` and `createRequire` bindings
 * ({@link untaggedRecordSpecifiers}, {@link loadBoundRequire},
 * {@link bindGraphCreateRequire}). Every load that reaches the module
 * untagged shares that record. A CommonJS evaluation instead takes its graph
 * from {@link CommonJsModuleMetadata}, so a later ES-module walk cannot
 * replace the graph that prepared its definition and targets.
 * The walk holds the module and every file its literal `require()` calls
 * reach; a `reload: false` load, whose modules are all untagged, prepares each
 * one from its own walk, so a target that only another load's graph holds goes
 * to the native `require`. This map also tells whether the last walk prepared
 * the file as CommonJS ({@link isUntaggedGraphCommonJs}).
 */
const untaggedModuleGraphs = new Map<string, GraphFiles>();

/**
 * Each retained walk's files by its untagged scope key, kept for the process
 * once an untagged record uses its bindings ({@link retainScope}): factories
 * can run after a later walk prepares the same module. This registry holds
 * no source text or walk memo.
 */
const untaggedGraphScopes = new Map<string, GraphFiles>();

/** Retain a walk's files before an untagged record uses bindings that look up its scope key. */
function retainScope(files: GraphFiles): string {
	untaggedGraphScopes.set(files.scopeKey, files);
	return files.scopeKey;
}

/** Whether `modulePath` is a CommonJS file of the graph of the walk that last prepared it ({@link untaggedModuleGraphs}). */
function isUntaggedGraphCommonJs(modulePath: string): boolean {
	return untaggedModuleGraphs.get(modulePath)?.commonJs.has(modulePath) === true;
}

/**
 * The real paths of the files that some walk counted as an extension's own
 * ({@link extensionOwnModules}), for the life of the process. A file joins
 * when the preparation of the first load whose walk counts it as its own ends
 * ({@link ensureExtensionGraphHook}), and never leaves. No walk reads this
 * set: each counts as its own only the files that its own entry reaches
 * ({@link GraphFiles.own}), so another walk can count a file here
 * as a package dependency. No load's rewrite or `require` reads it either:
 * each reads the files that its own walk counted ({@link GraphFiles.own}),
 * so a load keeps, for its whole life, the key that its walk gave each file.
 * The hook of a file's untagged keys reads it, with {@link plainPathModules}
 * ({@link untaggedKeyReexport}).
 *
 * When an ES module joins, the loader deletes the `require.cache` entry of
 * its plain path, if Bun holds one, so that the next reach of the path calls
 * the hook again and gets its re-export instead of a record that code outside
 * every graph made of the path before (host code's `require` of it). It keeps
 * the entry where a load reaches that path itself ({@link plainPathModules}),
 * and where the hook evaluated the path's record before any walk counted the
 * file as an extension's own ({@link untaggedEvaluationKeys}): a reach of the
 * path by host code, or by a shared module that a walk which counts the file
 * as a package dependency prepared. The file then joins
 * {@link plainPathModules}, and that record is its untagged record, which the
 * marked key re-exports. It keeps a CommonJS record of the path too
 * ({@link isCommonJsPlainPathRecord}) where the file's own facts do not make
 * it an ES module ({@link ownModuleKind}) and some walk holds the file as
 * CommonJS, so that the hook served the record or such a walk found Bun's own
 * one: that record stays host code's record of the path, and steps aside
 * while a load that tags the file is in flight
 * ({@link keptCommonJsPlainPaths}). A CommonJS record of a file whose own
 * facts make it an ES module is of a version before an edit gave it module
 * syntax, or Bun made it natively of a file that no walk holds as CommonJS,
 * and goes, so that host code's next reach gets the edited version. A module
 * that already bound the earlier record keeps it.
 */
const ownGraphModules = new Set<string>();

/**
 * The real paths of the ES modules whose plain path a load reaches: each ES
 * module of a walk's graph that the walk does not count as an extension's own
 * and that the walk's load leaves untagged, but one whose plain path is host
 * code's ({@link keptCommonJsPlainPaths}). That load's rewrite writes the
 * file's plain key in each untagged reach of it, and the load's owned
 * `require` of it goes to the plain path ({@link graphRequireCall}). A walk
 * adds its files before its load's import starts, and none leaves. A file
 * whose plain path's record the hook evaluated before any walk counted the
 * file as an extension's own joins too, when the first walk that does
 * prepares its load ({@link ensureExtensionGraphHook}): that record stays.
 *
 * The plain path of a file here never re-exports a load's tagged record: it
 * is an untagged record of the file, and for a file that is in
 * {@link ownGraphModules} too, it and the marked key are one record
 * ({@link untaggedEvaluationKeys}). When a file first joins, the loader
 * deletes the `require.cache` entry of its plain path if the hook served
 * that path as a re-export of a load's tagged record
 * ({@link taggedPlainPaths}), so that the next reach of the path calls the
 * hook again. Each load whose own rewrite or owned `require` writes the
 * plain key adds the file here before its import starts, so none of them
 * has reached that re-export; a module that already bound it keeps it.
 * Every other record of the path stays, one that code outside every graph
 * made before a hook served the file included (but see
 * {@link taggedPlainPaths}), and a load's plain reach shares it with that
 * code, as the untagged reaches of every load share an untagged record: such
 * a native record becomes the file's untagged record, which the marked key
 * re-exports too ({@link adoptNativePlainPathRecord}). A file here keeps its
 * `require.cache` entry when it joins {@link ownGraphModules}: the loader
 * cannot tell whether a load's reach of the path has run.
 */
const plainPathModules = new Set<string>();

/**
 * The real paths of ES modules that any walk reached only through package-name
 * edges, outside that walk's own set, even when its load tagged the file and
 * therefore did not add it to {@link plainPathModules}.
 */
const packageDependencyModules = new Set<string>();

/**
 * Which of its two untagged keys holds each file's untagged evaluation, by
 * real path: `"plain"` for its plain path, `"marked"` for its key under the
 * untagged marker ({@link UNTAGGED_QUERY}). The hook sets it, at once, the
 * first time it serves one of the two with the untagged rewrite, which
 * evaluates the file ({@link untaggedKeyReexport}); a re-export that the hook
 * serves sets nothing, and a later serve changes nothing, as when Bun runs
 * the hook again for a native `require` of a path that an import reached
 * first and keeps the import's record. The loader sets `"plain"` for a record
 * of the plain path that Bun made before any hook served the file, where it
 * keeps that record ({@link adoptNativePlainPathRecord}). For a file in both
 * {@link plainPathModules} and {@link ownGraphModules}, the other key
 * re-exports this one, so every untagged reach of the file shares one
 * record, that native one included. When a file with a `"plain"` entry first
 * joins {@link ownGraphModules}, the loader keeps the plain path's record and
 * adds the file to {@link plainPathModules} ({@link ensureExtensionGraphHook}).
 */
const untaggedEvaluationKeys = new Map<string, "plain" | "marked">();

/**
 * The real paths of the ES modules whose plain path the hook served as a
 * re-export of a load's tagged record ({@link serveOwnModulePlainPath}): a
 * reach of the path by code that no load owns while a load that tags the
 * file was in flight, after some walk counted the file as an extension's
 * own and before any load wrote its plain key. When such a file first joins
 * {@link plainPathModules}, the loader deletes that record and the entry
 * ({@link ensureExtensionGraphHook}). The hook cannot tell such a serve from
 * one whose result Bun discards: Bun runs the hook again for a native
 * `require` of a path that an import reached first, and that call finds the
 * path's `require.cache` entry as a first `require` does. So when host code
 * imports the file's plain path natively before any hook serves it, and
 * then requires it natively while the file is an extension's own and a load
 * that tags it is in flight, the file joins too, and a later walk that
 * counts the file as a package dependency deletes host code's record.
 */
const taggedPlainPaths = new Set<string>();

/** Bun's `require.cache`, one object for the process ({@link bunRequireCacheOf}). */
let bunRequireCache: NodeJS.Require["cache"] | undefined;

/** Bun's `require.cache`, which lists each ES module record too, by its key ({@link getCommonJsRequireCache}). */
function bunRequireCacheOf(): NodeJS.Require["cache"] {
	bunRequireCache ??= createRequire(import.meta.url).cache;
	return bunRequireCache;
}

/**
 * Whether the record of each served key of an ES module has a default
 * export. The key is its name in `require.cache` ({@link graphRecordKey}).
 * For a serve of the file, the entry is that of the version that the serve
 * took ({@link serveGraphSourceModule}). For a re-export, it is that of the
 * record that the re-export forwards ({@link serveReexport}). While a record
 * waits at its top-level `await`, Bun lists none of it in `require.cache`.
 * A re-export of its key then reads its exports here
 * ({@link recordExportsDefault}). The first serve of a key sets its entry. A
 * later serve changes nothing, as when Bun runs the hook again for a native
 * `require` of a path that an import reached first and keeps the import's
 * record. The entry of a plain path goes whenever the loader changes that
 * path's record ({@link setPlainPathRecord}). The entry of a tagged or marked
 * key stays for the process, as Bun keeps its record.
 */
const servedDefaultExports = new Map<string, boolean>();

/**
 * The name of the `require.cache` entry of the record of the graph file at
 * `sourcePath` that `tag` and `mark` give: the specifier of a tagged or
 * marked key ({@link toGraphImportSpecifier}), else the real path
 * ({@link plainPathRecord}).
 */
function graphRecordKey(sourcePath: string, tag: string | null, mark?: ExtensionModuleKind): string {
	return tag || mark
		? toGraphImportSpecifier(sourcePath, tag, mark)
		: stripWindowsExtendedLengthPathPrefix(realpathOrSelf(sourcePath));
}

/**
 * The `require.cache` entry of the plain path of the graph file at
 * `realPath`: a CommonJS module, or an ES module, which Bun lists there too
 * ({@link getCommonJsRequireCache}); none for a bundled virtual specifier,
 * which has no entry.
 */
function plainPathRecord(realPath: string): NodeJS.Module | undefined {
	if (isBundledVirtualSpecifier(realPath)) return undefined;
	return bunRequireCacheOf()[stripWindowsExtendedLengthPathPrefix(realPath)];
}

/**
 * Assign `record` to the `require.cache` entry of the plain path of the graph
 * file at `realPath` ({@link plainPathRecord}), or, with none, delete the
 * entry, so that the next reach of the path calls the hook: deleting an ES
 * module's entry drops its record from Bun's ES module registry, and Bun's
 * `require()` gives a CommonJS module that is assigned back. Either way the
 * path's record changes. So the loader drops what the hook recorded of
 * whether that record has a default export ({@link servedDefaultExports}).
 */
function setPlainPathRecord(realPath: string, record: NodeJS.Module | undefined): void {
	if (isBundledVirtualSpecifier(realPath)) return;
	const cache = bunRequireCacheOf();
	const key = stripWindowsExtendedLengthPathPrefix(realPath);
	servedDefaultExports.delete(key);
	if (record) {
		cache[key] = record;
	} else {
		delete cache[key];
	}
}

/**
 * Whether the plain path of the ES module at `realPath` re-exports a load's
 * record ({@link serveOwnModulePlainPath}), or holds host code's CommonJS
 * record ({@link keptCommonJsPlainPaths}): some walk counted the file as an
 * extension's own ({@link ownGraphModules}), and no load writes its plain key
 * ({@link plainPathModules}). That path is for code that no load owns, so the
 * rewrite and the `require` of an untagged record give such a file its marked
 * key instead, whatever the walk that prepared the record counted it as
 * ({@link untaggedRecordSpecifiers}, {@link graphRequireCall}). A load that
 * reaches such a record leaves the module untagged, and so the file too, as a
 * load tags every importer and requirer of a file it tags
 * ({@link taggedGraphModules}); a walk that counts the file as a package
 * dependency and leaves it untagged adds it to {@link plainPathModules},
 * unless its plain path is host code's. So the walk of each such load counts
 * the file as an extension's own, or holds a file whose kind is open and
 * whose plain path is host code's, and the marked key is the load's own key
 * for it.
 */
function plainPathReexportsLoadRecord(realPath: string): boolean {
	return ownGraphModules.has(realPath) && !plainPathModules.has(realPath);
}

/**
 * Make the record that Bun made natively of the plain path of the ES module
 * at `realPath`, before any hook served the file (host code's `import()` or
 * `require()` of the path), the file's one untagged record
 * ({@link untaggedEvaluationKeys}), as the file first joins
 * {@link plainPathModules}, or first joins {@link ownGraphModules} while in
 * it: the loader keeps the plain path's entry then. The hook sets the file's
 * key whenever it evaluates an untagged key, so an entry of the path with no
 * key set is such a native record. Once the file is in both sets, its marked
 * key re-exports that record ({@link untaggedKeyReexport}), which the plain
 * reach of a load that counts the file as a package dependency shares.
 */
function adoptNativePlainPathRecord(realPath: string): void {
	if (untaggedEvaluationKeys.has(realPath) || !plainPathRecord(realPath)) return;
	untaggedEvaluationKeys.set(realPath, "plain");
}

/**
 * Whether a `require.cache` entry is an ES module's record: Bun lists ES
 * modules there too, with their namespace object as `exports`, where a
 * CommonJS module's entry holds its `module.exports`. Bun lists the object
 * module in which the hook serves a CommonJS file ({@link serveGraphCommonJsModule})
 * the same way: {@link isCommonJsPlainPathRecord} tells the two apart.
 */
function isEsModuleRecord(record: NodeJS.Module | undefined): boolean {
	return Object.prototype.toString.call(record?.exports) === "[object Module]";
}

/**
 * The real paths of the graph files whose `module.exports` the hook served as
 * the default export of an object module ({@link serveGraphCommonJsModule}),
 * by that `module.exports`, every one it served: the namespace of such an
 * object module holds it as its default ({@link isCommonJsPlainPathRecord}).
 * One object can be the `module.exports` of several files, as it is where a
 * file's `module.exports` is what its `require()` of another file returned.
 */
const servedCommonJsExports = new WeakMap<object, Set<string>>();

/**
 * Each primitive `module.exports` that the hook served as the default export
 * of an object module, by the real path of its file, which
 * {@link servedCommonJsExports} cannot key. Every value served stays: Bun runs
 * the hook again for a native `require()` of a path that an `import()`
 * reached first and keeps the import's record, so the last value served for
 * the path need not be the one that the record Bun keeps holds.
 */
const servedCommonJsPrimitives = new Map<string, Set<unknown>>();

/**
 * Whether `record`, the `require.cache` entry of the plain path of the graph
 * file at `realPath`, is a CommonJS record: Bun's own CommonJS module, or an
 * object module in which the hook served the `module.exports` of a CommonJS
 * context of this file, whose namespace holds it as its default
 * ({@link servedCommonJsExports}, {@link servedCommonJsPrimitives}). The test
 * reads the record that Bun keeps, so a serve whose result Bun discarded
 * changes nothing: such a record holds what the hook served before. An ES
 * module whose default export is not initialized yet is an ES module's
 * record.
 */
function isCommonJsPlainPathRecord(realPath: string, record: NodeJS.Module | undefined): boolean {
	if (!record) return false;
	if (!isEsModuleRecord(record)) return true;
	const namespace: object = record.exports;
	if (!("default" in namespace)) return false;
	let moduleExports: unknown;
	try {
		moduleExports = Reflect.get(namespace, "default");
	} catch {
		// An ES module that has not reached its `export default` yet.
		return false;
	}
	return isObjectValue(moduleExports)
		? servedCommonJsExports.get(moduleExports)?.has(realPath) === true
		: servedCommonJsPrimitives.get(realPath)?.has(moduleExports) === true;
}

/**
 * The CommonJS record of the plain path of each file, by path, that the
 * loader sets aside while a load that tags the file is in flight
 * ({@link togglePlainPathCommonJsRecords}). Two kinds of record are kept:
 * - When a walk that holds the file as CommonJS first installs a hook for
 *   it, the record that `require.cache` held of its plain path, if it held a
 *   CommonJS one: Bun made it natively, as host code's `require` of the file
 *   does before any load's graph holds it. An ES module's record of the path
 *   ({@link isEsModuleRecord}) is not kept there: the hook made it for a walk
 *   that holds the file as an ES module, or Bun did when host code imported
 *   the file natively.
 * - When an ES module first joins {@link ownGraphModules}, the CommonJS
 *   record of its plain path that the loader keeps there
 *   ({@link keptCommonJsPlainPaths}).
 * The first walk that holds the file as CommonJS and installs a hook for it
 * sets its key here, with no record where it found none, so a key tells that
 * some walk holds the file as CommonJS.
 * A hook does not run for a path that `require.cache` holds, so while a load
 * that tags the file is in flight, the loader sets the record aside, and a
 * `require` that no load owns gets the load's record
 * ({@link evaluateGraphCommonJsByPath}, {@link serveOwnModulePlainPath}); when
 * the last such load ends, it assigns the record back, and that `require`
 * gets the file's first record again, as a load-owned `require` whose target
 * only another load's graph holds gets the native module. Bun keeps in its
 * ES module registry the record that the path gave while the load was in
 * flight, so an `import()` of the path then gets that load's record. Setting
 * an ES module's record aside would drop it from that registry for good
 * ({@link setPlainPathRecord}), so the next `import()` of the path would
 * evaluate the file again.
 */
const plainPathCommonJsRecords = new Map<string, NodeJS.Module | undefined>();

/**
 * As the time in flight of `load` starts (`starting`), delete from
 * `require.cache` the record ({@link plainPathCommonJsRecords}) of each file
 * that the load tags and that no other in-flight load tags
 * ({@link inFlightLoadTagging}); as it ends, assign each such record back.
 * The load's walk may hold the file as CommonJS or as an ES module. The first
 * in-flight load that tags the file sets its record aside and the last one
 * restores it, so the caller calls this before the load joins
 * {@link inFlightLegacyPiLoads} and after it leaves.
 */
function togglePlainPathCommonJsRecords(load: LegacyPiLoad, starting: boolean): void {
	for (const modulePath of load.taggedModules) {
		const record = plainPathCommonJsRecords.get(modulePath);
		if (!record || inFlightLoadTagging(modulePath)) continue;
		setPlainPathRecord(realpathOrSelf(modulePath), starting ? undefined : record);
	}
}

/**
 * The real paths of the ES modules whose plain path holds a CommonJS record
 * that host code made before any walk counted the file as an extension's
 * own, and that the loader kept when the first walk that does prepared its
 * load ({@link ensureExtensionGraphHook}): a record of the path
 * ({@link isCommonJsPlainPathRecord}) that the hook served under a walk that
 * holds the file as CommonJS, or that Bun made natively of such a file, of a
 * file whose own facts do not make it an ES module ({@link ownModuleKind}).
 * The plain path stays host code's: the record steps aside while a load that
 * tags the file is in flight ({@link plainPathCommonJsRecords}). While the
 * file's kind is open, a walk that counts it as a package dependency and
 * leaves it untagged does not add it to {@link plainPathModules}, so that no
 * load's reach deletes or shares that record; each load reaches the file by
 * its marked key, as a load whose walk counts it as an extension's own does
 * ({@link plainPathReexportsLoadRecord}), and its untagged evaluation is the
 * one under that key. Such a file has no import of its own to resolve from
 * the marked key's path. Once an edit gives the file module syntax, the
 * record is of an earlier version, and such a walk drops it
 * ({@link dropPlainPathRecord}).
 */
const keptCommonJsPlainPaths = new Set<string>();

/**
 * Delete the `require.cache` entry of the plain path of the graph file at
 * `modulePath` ({@link setPlainPathRecord}), and forget the CommonJS record of
 * that path that the loader sets aside, so that no load's end assigns it back
 * ({@link plainPathCommonJsRecords}, {@link keptCommonJsPlainPaths}).
 */
function dropPlainPathRecord(modulePath: string, realPath: string): void {
	if (plainPathCommonJsRecords.get(modulePath)) plainPathCommonJsRecords.set(modulePath, undefined);
	keptCommonJsPlainPaths.delete(realPath);
	setPlainPathRecord(realPath, undefined);
}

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
	const hides = (key: string | symbol): boolean => typeof key === "string" && isEsModuleRecord(cache[key]);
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
 * Evaluate a graph-owned CommonJS module once per context: in the context of
 * `owner`, a load that tags the file, or with no owner in the untagged
 * context. The caller chooses the context: a `require` that a load owns
 * passes its own load when that load tags the file, else none, so it uses its
 * own load's record ({@link graphRequireCall}); a path with the CommonJS
 * untagged marker ({@link UNTAGGED_COMMONJS_QUERY}), which a load's rewrite
 * wrote, passes none; a path with no tag or a tag of no load that tags the
 * file passes the in-flight load that tags it, so it makes no third record
 * ({@link evaluateGraphCommonJsByPath}).
 * Within one context the file keeps one evaluation and one `module.exports`.
 * The module's own `require` belongs to the graph whose record it makes: the
 * owner load's, or, for an untagged record, the graph kept with its CommonJS
 * definition and pinned targets ({@link CommonJsModuleMetadata}).
 */
function evaluateGraphCommonJs(modulePath: string, owner: LegacyPiLoad | undefined): unknown {
	const context = owner?.commonJs ?? untaggedCommonJs;
	const cached = context.cache.get(modulePath);
	if (cached) {
		return cached.exports;
	}
	const metadata = context.modules.get(modulePath);
	if (!metadata) {
		throw new Error(`Missing graph-owned CommonJS definition: ${modulePath}`);
	}
	const { graph } = metadata;
	let { definition } = metadata;
	if (!definition) {
		const targetPath = commonJsFallbackModulePaths.get(modulePath) ?? modulePath;
		const source = rewriteExtensionSpecifiersFromCache(
			fs.readFileSync(targetPath, "utf8"),
			modulePath,
			metadata,
			owner?.tag ?? retainScope(graph),
		);
		definition = prepareGraphCommonJsDefinition(metadata, source, targetPath);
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
	const graphRequire: NodeJS.Require = Object.assign(graphRequireCall(nativeRequire, owner, graph), {
		resolve: nativeRequire.resolve,
		cache: getCommonJsRequireCache(nativeRequire.cache),
		extensions: nativeRequire.extensions,
		main: nativeRequire.main,
	});
	module.require = graphRequire;
	const execute = new Function("exports", "require", "module", "__filename", "__dirname", definition.source);
	try {
		if (!owner) retainScope(graph);
		execute.call(module.exports, module.exports, graphRequire, module, definition.filename, definition.dirname);
		module.loaded = true;
		return module.exports;
	} catch (error) {
		context.cache.delete(modulePath);
		throw error;
	}
}

/**
 * The CommonJS module for a reach whose path carries no untagged marker: the
 * hook's serve of a CommonJS module ({@link serveGraphCommonJsModule}), whose
 * path names a load only by its tag, and the bridge on `globalThis`. In
 * `load`'s context when that load tags the file. A load's rewrite writes
 * each untagged reach with the CommonJS marker, so a path that names no
 * such load comes from code the loader did not write: host code, or another
 * `require` that no load owns, such as a native `require` of the plain path.
 * It gets the record of the one in-flight load that tags the file, or of the
 * load that started first ({@link inFlightLoadTagging}), else the untagged
 * one, and never a third record. While such a load is in flight, the loader
 * keeps the CommonJS record of the plain path that code no load owns made
 * before out of `require.cache`, so that a native `require` of the path
 * comes here too ({@link plainPathCommonJsRecords}). A `require` that the
 * loader builds for a graph file uses its own load's record instead
 * ({@link graphRequireCall}).
 */
function evaluateGraphCommonJsByPath(modulePath: string, load?: LegacyPiLoad): unknown {
	return evaluateGraphCommonJs(
		modulePath,
		load?.taggedModules.has(modulePath) ? load : inFlightLoadTagging(modulePath),
	);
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
 * A `require()` call for code of `load`, whose graph's files are `graph`: the
 * load's own, or, for code of an untagged record, those of the walk that
 * prepared its rewrite ({@link CommonJsModuleMetadata}, {@link untaggedModuleGraphs}).
 * The target is the file that `nativeRequire` resolves the specifier to; for
 * a `require` that a `createRequire` returned, whose base names `basePath`, it
 * is the file the loader's own resolver finds from that base, as for a pinned
 * `require()` ({@link resolveFromBase}): the file that native resolution from
 * that base selects, also where native resolution fails inside a compiled omp
 * (#7728). A CommonJS file of that graph goes to the load's own record of it:
 * its evaluation in the load's context when the load tags it, else in the
 * untagged one, and never in another load's, even while that load is in
 * flight and tags the file ({@link evaluateGraphCommonJs}). A file the load
 * tags goes to its tagged record (whether or not the specifier was pinned),
 * and a file of the graph that the load leaves untagged and that the walk of
 * the graph counts as an extension's own to its record under the ES untagged
 * marker, which the load's imports of it share, never to its plain path
 * ({@link GraphFiles.own}): the walk fixed that set, so the call gives such
 * a file the key that the load's rewrite gave it, also after a later walk
 * counts the file as an extension's own ({@link ownGraphModules}). An ES
 * module of the graph whose plain path re-exports a load's record, which is
 * for code that no load owns, goes to its record under the untagged marker
 * too ({@link plainPathReexportsLoadRecord}): only the `require` of an
 * untagged record meets one, as a load's walk adds each ES module that it
 * counts as a package dependency and the load leaves untagged to
 * {@link plainPathModules}. `node:module` goes to the module whose
 * `createRequire` belongs to the load or untagged walk
 * ({@link loadNodeModule}); with neither owner it stays native. Every other
 * target, including a file only another load's graph holds, goes to
 * `nativeRequire`: by the path the loader resolved, else as written.
 * A specifier that neither resolver resolves goes to
 * `nativeRequire` as written, for its native error, or for a host package
 * that the specifier hooks serve.
 */
function graphRequireCall(
	nativeRequire: NodeJS.Require,
	load: LegacyPiLoad | undefined,
	graph: GraphFiles | undefined,
	basePath?: string,
) {
	const owner = load ?? graph;
	return (specifier: string): unknown => {
		if (isBundledVirtualSpecifier(specifier)) return bundledCommonJsHostModule(specifier);
		if (owner && isNodeModuleName(specifier)) {
			return loadNodeModule(nativeRequire(specifier), owner);
		}
		// A builtin is no file, so no graph file.
		if (isBuiltin(specifier)) return nativeRequire(specifier);
		const loaderResolved = basePath === undefined ? null : resolveFromBase(specifier, basePath);
		if (loaderResolved !== null && isBundledVirtualSpecifier(loaderResolved)) {
			return bundledCommonJsHostModule(loaderResolved);
		}
		let resolved = loaderResolved;
		if (resolved === null) {
			try {
				resolved = nativeRequire.resolve(splitLoadTag(specifier).sourcePath);
			} catch {
				return nativeRequire(specifier);
			}
			// A builtin resolves to its own name: no file, so no graph file.
			if (!path.isAbsolute(resolved)) return nativeRequire(specifier);
		}
		let graphPath = resolved;
		try {
			graphPath = fs.realpathSync(resolved);
		} catch {
			// A virtual module has no filesystem realpath.
		}
		if (graph?.commonJs.has(graphPath)) {
			return evaluateGraphCommonJs(graphPath, load?.taggedModules.has(graphPath) ? load : undefined);
		}
		if (load?.taggedModules.has(graphPath)) {
			return nativeRequire(toGraphRequireSpecifier(graphPath, load.tag));
		}
		if (graph?.own.has(graphPath) || (graph?.modules.has(graphPath) && plainPathReexportsLoadRecord(graphPath))) {
			return nativeRequire(toGraphRequireSpecifier(graphPath, null, "esm"));
		}
		return nativeRequire(loaderResolved ?? specifier);
	};
}

// The `node:module` object of each tagged load or untagged walk ({@link loadNodeModule}).
const loadNodeModules = new WeakMap<LegacyPiLoad | GraphFiles, object>();

/**
 * The `node:module` object of a tagged load or untagged walk in place of the
 * native one, which `require("node:module")`, `require("module")` and the
 * default import all give: a Proxy whose `createRequire` makes `require`
 * functions bound to that owner's key, whatever their base
 * ({@link bindGraphCreateRequire}), and whose self-reference `Module` is
 * the Proxy too. Every other member is native. Any other value comes back
 * as it is: an ES namespace that the rewrite imports is already the owner's
 * ({@link nodeModuleSource}).
 */
function loadNodeModule(value: unknown, owner: LegacyPiLoad | GraphFiles): unknown {
	if (value !== NativeNodeModule) return value;
	let bound = loadNodeModules.get(owner);
	if (!bound) {
		const tag = "tag" in owner ? owner.tag : retainScope(owner);
		const createRequireOfLoad = bindGraphCreateRequire(createRequire, tag);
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

/** A rewritten `node:module` value, bound to the load or untagged walk whose key is `tag`. */
function bindNodeModule(nativeModule: unknown, tag: string): unknown {
	const { load, graph } = ownerOf(tag);
	const owner = load ?? graph;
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

/**
 * Bind a graph module's `createRequire`, whatever base it is called with
 * ({@link bindFactories}), to the owner whose key its rewrite carries: a
 * tagged load or an untagged walk's files ({@link ownerOf}). With no key,
 * a rewrite that serves no graph binds a call of another base to no owner.
 * The `require()` it returns resolves from its base as the loader resolves a
 * pinned `require()` ({@link graphRequireCall}), and so does its `resolve`,
 * which returns what the call loads: the loader's target from the base, else
 * the native resolution as written, which throws the native error. It keeps
 * the native one's `resolve.paths`, `cache`, `extensions` and `main`, and a
 * `resolve` with options resolves natively. With a load, it gives a file the
 * load tags the load's record. With either owner, a CommonJS file of the
 * graph, a file that the walk counts as an extension's own
 * ({@link GraphFiles.own}), or an ES module whose plain path re-exports a
 * load's record ({@link plainPathReexportsLoadRecord}) gets its untagged
 * record when not tagged, as the module's imports do; every other target
 * goes to the native `require()`.
 */
function bindGraphCreateRequire(nativeCreateRequire: typeof createRequire, tag?: string): typeof createRequire {
	return base => {
		const nativeRequire = nativeCreateRequire(base);
		const { load, graph } = ownerOf(tag);
		const basePath = createRequireBasePath(base);
		const resolve = Object.assign(
			(request: string, options?: { paths?: string[] | undefined }): string =>
				(options === undefined && basePath !== undefined ? resolveFromBase(request, basePath) : null) ??
				nativeRequire.resolve(request, options),
			{ paths: (request: string) => nativeRequire.resolve.paths(request) },
		);
		return Object.assign(graphRequireCall(nativeRequire, load, graph, basePath), {
			resolve,
			cache: nativeRequire.cache,
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		});
	};
}

/**
 * The `require` of an ES graph module ({@link bindModuleRequire}), made for
 * its own path and bound to the owner whose key its rewrite carries: a
 * tagged load or the untagged records of a walk ({@link ownerOf}). Only a
 * null key falls back to the walk that last prepared the module
 * ({@link untaggedModuleGraphs}).
 * It and each of the module's forwarders take the native one's `resolve`,
 * `cache`, `extensions` and `main`.
 */
function loadBoundRequire(modulePath: string, tag: string | null, ...forwarders: object[]): NodeJS.Require {
	const nativeRequire = createRequire(modulePath);
	const { load, graph } = ownerOf(tag);
	const members = {
		resolve: nativeRequire.resolve,
		cache: nativeRequire.cache,
		extensions: nativeRequire.extensions,
		main: nativeRequire.main,
	};
	for (const forwarder of forwarders) Object.assign(forwarder, members);
	return Object.assign(
		graphRequireCall(nativeRequire, load, tag === null ? untaggedModuleGraphs.get(modulePath) : graph),
		members,
	);
}

/**
 * An `import()` of a graph module whose options only run time reads
 * ({@link ExtensionSpecifierReference.runtimeImport}). It reads the options
 * once, as Bun's `import()` does: their `with`, then its own keys, the
 * descriptor of each string key, and each enumerable key's value in order up
 * to the first that is no string. It then imports through the module's own
 * `import()` (`load`), with a copy of what it read: the native asset key of
 * `assetPath` ({@link nativeAssetSpecifier}) for a `type` that
 * {@link NATIVE_ASSET_TYPES} holds, else `codeSpecifier`, so that code keeps
 * the record of the module's other imports of the file. Bun checks the copy
 * as it checks options, so it refuses invalid options with its own error, and
 * no getter of the options runs twice.
 */
function importWithRuntimeOptions(
	codeSpecifier: string,
	assetPath: string,
	tag: string | null,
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
		return typeof type === "string" && NATIVE_ASSET_TYPES.has(type)
			? load(nativeAssetSpecifier(assetPath, type, tag), { with: read })
			: load(codeSpecifier, { with: read });
	} catch (error) {
		return Promise.reject(error);
	}
}

/**
 * Register {@link evaluateGraphCommonJsByPath} as the graph-owned CommonJS require
 * bridge, {@link bindGraphCreateRequire} for rewritten `createRequire` calls
 * and values, {@link bindNodeModule} for rewritten `node:module` values,
 * {@link loadBoundRequire} for an ES module's own `require`, and
 * {@link importWithRuntimeOptions} for an `import()` whose options only run
 * time reads, on `globalThis`, first-wins.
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
	const bridges: ReadonlyArray<readonly [string, unknown]> = [
		[COMMONJS_REQUIRE_GLOBAL, evaluateGraphCommonJsByPath],
		[BIND_CREATE_REQUIRE_GLOBAL, bindGraphCreateRequire],
		[LOAD_REQUIRE_GLOBAL, loadBoundRequire],
		[BIND_NODE_MODULE_GLOBAL, bindNodeModule],
		[IMPORT_WITH_OPTIONS_GLOBAL, importWithRuntimeOptions],
	];
	for (const [key, bridge] of bridges) {
		if (!Reflect.get(globalThis, key)) Reflect.set(globalThis, key, bridge);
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
 * `loadExtensions` imports entries concurrently. Only a reach of a CommonJS
 * file by its plain path (or a tag of no load that tags it) at its `onLoad`,
 * a call of the bridge, and a reach of the plain path of an ES module that
 * some walk counted as an extension's own and whose plain key no load writes
 * ({@link serveOwnModulePlainPath}) fall back to
 * {@link inFlightLoadTagging}, as a `require` that no load owns does; a
 * `require` that a load owns, and an untagged reach that a load's rewrite
 * writes, never do.
 */
interface LegacyPiLoad {
	readonly tag: string;
	readonly taggedModules: ReadonlySet<string>;
	/**
	 * The files of the load's graph: an owned `require` of the load evaluates
	 * one of its CommonJS files in the load's records, gives one that the load
	 * leaves untagged and that its walk counts as an extension's own its
	 * untagged record, and leaves a file that only another load's graph holds
	 * to the native `require` ({@link graphRequireCall}). The load keeps the
	 * files that its walk counted as an extension's own for its whole life, as
	 * its rewrites do ({@link LegacyPiLoad.specifierTags}).
	 */
	readonly graph: GraphFiles;
	readonly specifierTags: GraphSpecifierTags;
	/** CommonJS definitions and evaluations of the load's tagged files. */
	readonly commonJs: CommonJsContext;
}

/**
 * Every tagged load of this module instance, by tag. A load stays after its
 * import settles: Bun keeps every module record for the life of the process, so
 * a module of the load can run a lazy `import()` or `require()` of a graph file
 * under the load's tag at any later time, and that `onLoad` still needs the
 * files the load tags, its CommonJS targets and the CommonJS files it already
 * evaluated, which it must not evaluate again. Its walk-time sources and
 * CommonJS definitions are dropped when its import settles; what stays is small
 * beside the module records of the load that Bun keeps.
 */
const legacyPiLoads = new Map<string, LegacyPiLoad>();

/** The tagged load or untagged walk whose immutable owner key is `key`, if any. */
function ownerOf(key: string | null | undefined): { readonly load?: LegacyPiLoad; readonly graph?: GraphFiles } {
	if (!key) return {};
	const load = legacyPiLoads.get(key);
	return load ? { load, graph: load.graph } : { graph: untaggedGraphScopes.get(key) };
}

/** A graph path as an `onLoad` serves it. */
interface ServedGraphModule {
	/**
	 * The path Bun hands `onLoad`: the realpath, plus the `?mtime=<tag>` of the
	 * load that imports it, or an untagged marker of a load's untagged reach.
	 */
	readonly servedPath: string;
	readonly sourcePath: string;
	readonly tag: string | null;
	/**
	 * The kind that the untagged marker of the path names, if it carries one:
	 * {@link UNTAGGED_QUERY} for an ES module, {@link UNTAGGED_COMMONJS_QUERY}
	 * for a CommonJS file.
	 */
	readonly mark: ExtensionModuleKind | undefined;
	/** The load the tag names; none for an untagged path, or a tag no load of this module instance made. */
	readonly load: LegacyPiLoad | undefined;
}

function servedGraphModule(servedPath: string): ServedGraphModule {
	const { sourcePath, tag, mark } = splitLoadTag(servedPath);
	return { servedPath, sourcePath, tag, mark, load: tag === null ? undefined : legacyPiLoads.get(tag) };
}

/** The tagged loads between their preparation and the `clear()` after their import. */
const inFlightLegacyPiLoads = new Set<LegacyPiLoad>();

/**
 * The load that a reach of a graph file which names no load belongs to: of a
 * CommonJS file ({@link evaluateGraphCommonJsByPath}), and of the plain path
 * of an ES module that some walk counted as an extension's own and whose
 * plain key no load writes ({@link serveOwnModulePlainPath}); the hook
 * serves such a reach as the kind that the load's graph gives the file
 * ({@link servesCommonJs}). Every `require` that the loader builds for a
 * graph file uses its own load's record, the load's context or the untagged
 * one, and so does every untagged reach that a load's rewrite writes, with an
 * untagged marker or by the plain key of a package dependency
 * ({@link plainPathModules}): neither comes here. What is left comes from
 * code that the loader did not write, outside
 * every graph file (host code, or a `require` function from outside the
 * graph, such as a native `require` of the plain path). While one in-flight
 * load tags the file, it shares that load's evaluation. With two or more, it
 * takes the one of the load that started first (smallest tag), evaluating it
 * there if needed, so it never makes a third record. With none, it keeps the
 * untagged context.
 * With `requireOwn`, only a load whose walk counts the file as an
 * extension's own can lend its record to an unowned ES plain-path reach;
 * tagging a package dependency alone does not qualify.
 */
function inFlightLoadTagging(modulePath: string, requireOwn = false): LegacyPiLoad | undefined {
	let first: LegacyPiLoad | undefined;
	const realPath = requireOwn ? realpathOrSelf(modulePath) : undefined;
	for (const load of inFlightLegacyPiLoads) {
		if (
			load.taggedModules.has(modulePath) &&
			(realPath === undefined || load.graph.own.has(realPath)) &&
			(!first || Number(load.tag) < Number(first.tag))
		) {
			first = load;
		}
	}
	return first;
}

/** Resolve symlinks in a path, falling back to the input if realpath fails. */
function realpathOrSelf(p: string): string {
	const cached = realpathCache.get(p);
	if (cached !== undefined) return cached;
	let resolved = p;
	try {
		resolved = fs.realpathSync.native(p);
	} catch {
		// A missing path keeps its own spelling.
	}
	realpathCache.set(p, resolved);
	// A real path is its own real path.
	if (resolved !== p) realpathCache.set(resolved, resolved);
	return resolved;
}

/** A graph-owned CommonJS module: its resolved specifiers and its untagged pinned source. */
interface GraphCommonJsModule {
	readonly references: readonly ResolvedSpecifierReference[];
	readonly bindings: FactoryBindings;
	readonly untagged: PinnedCommonJsSource;
}

interface ExtensionModuleGraph {
	/** Each module's source as the walk read it, with CommonJS sources pre-rewritten untagged. */
	readonly modules: Map<string, string>;
	readonly commonJsModules: Map<string, GraphCommonJsModule>;
	/** The files a tagged load of this graph tags ({@link taggedGraphModules}). */
	readonly taggedModules: Set<string>;
	/** The walk's file sets and immutable untagged owner key, without its source text. */
	readonly files: GraphFiles;
	/** The walk's memo, holding the source it read for each module. */
	readonly sources: ExtensionGraphSources;
}

/** A resolved reference from one graph module to a source module. */
interface ExtensionGraphEdge {
	readonly target: string;
	readonly kind: ExtensionSpecifierReference["kind"];
	/** A {@link RELATIVE_SPECIFIER}; otherwise a resolved `#imports`, absolute, `file:` URL or package-name one. */
	readonly relative: boolean;
	/** A package-name specifier; otherwise a relative, `#imports`, absolute or `file:` URL one. */
	readonly packageName: boolean;
}

/**
 * The files of a walk's graph that are the extension's own: each file with a
 * path from the entry using only relative, `#imports` or absolute specifiers,
 * or `file:` URLs for imports. Every other file of the graph is a package
 * dependency, a workspace package that only package-name paths reach
 * included, wherever its real path lies. The set is the least fixed point of
 * that rule over the edges the walk recorded (`edges`), so it does not depend
 * on the order in which the walk met the files, and a package-name path to a
 * file takes nothing from a qualifying path to it.
 *
 * `cacheBustResolvedImports` of {@link collectExtensionModules} follows the
 * same rule while the walk runs, but by the order it meets the files: a file
 * first walked with it off and later reached with it on gets it, while the
 * files it reaches keep the value they were queued with, as the walk does not
 * walk the file again. So a file whose value is on is the extension's own,
 * and an own file can have it off. {@link taggedGraphModules} follows each
 * relative edge from a file it tags, but a `#imports` edge only from a file
 * whose value is on, so a tagged load can leave an own file untagged; it also
 * tags package-dependency files.
 */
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
			if (!edge.packageName) pending.push(edge.target);
		}
	}
	return own;
}

/**
 * The graph files that a tagged load tags, so that each one gets one module
 * record (and one CommonJS evaluation) per load, however it is imported or
 * required, and a reload evaluates it again.
 *
 * The seed is the entry and every file an import tags by the importer's rules:
 * a relative import carries a tagged importer's tag, and a resolved `#imports`
 * or package-name import carries it from an importer that `cacheBust` marks
 * (the entry, and files reached from it through relative and `#imports`
 * specifiers only). Each target of a tagged file's `require()` joins too:
 * only a file the load tags has the load's record, and an untagged record
 * stays for the process ({@link CommonJsContext}), so a call of the load's
 * `require` after the load settles, or after a reload, would otherwise meet an
 * earlier evaluation. Every importer or requirer of a tagged file then joins,
 * until none does: a file loaded untagged has no tag to write, and Bun keeps
 * its untagged record for the process, so its import of a tagged file would
 * make a second record, and a reload would keep the first load's copy. A file
 * whose `require` leaves the analysis (`escaping`,
 * {@link ExtensionSourceReferences.escapesRequire}) can reach any file of the
 * graph at run time by a path no edge records, so a graph that holds one is
 * tagged whole. Each rewrite then tags by target: every import or `require()`
 * of a file in the set carries the tag. A file that nothing tags stays
 * untagged and keeps a query-free path; each of its `require` calls is one the
 * walk resolved, to another untagged file.
 */
function taggedGraphModules(
	entryRealPath: string,
	modules: ReadonlyMap<string, string>,
	edges: ReadonlyMap<string, readonly ExtensionGraphEdge[]>,
	cacheBust: ReadonlyMap<string, boolean>,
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
			if (edge.kind === "require" || edge.relative || cacheBust.get(importer) === true) {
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
			const targetRequirers = requirers.get(targetPath);
			if (targetRequirers) {
				targetRequirers.push(file);
			} else {
				requirers.set(targetPath, [file]);
			}
			if (seen.has(targetPath)) continue;
			seen.add(targetPath);
			if (await sources.isRequiredCommonJs(targetPath)) {
				pending.push(targetPath);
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
 * Walk the extension's import graph starting at `entryRealPath`, returning the
 * realpath of every reachable source module OMP must rewrite at load time.
 * Relative imports, package `imports` aliases, and ESM bare dependencies are
 * graph-owned recursively because compiled Bun cannot resolve runtime
 * `node_modules` from those modules. Graph-owned CommonJS modules also own
 * their relative and bare CommonJS descendants, which are evaluated by the
 * synchronous bridge. A CommonJS package that an ESM module requires stays
 * native unless its CommonJS files reach the graph
 * ({@link commonJsFilesReachingGraph}); then the walk owns the files on each
 * path that reaches it, in that package or another, and such a file owns only
 * the CommonJS files on such a path. A call through a `require` that another
 * graph file exports resolves from that file ({@link resolveImportedRequires}).
 * The walk records every resolved reference between graph modules, from which
 * {@link taggedGraphModules} finds the files a tagged load tags (an exporter
 * with the caller, each target of a tagged file's `require()`, and the whole
 * graph when a file's `require` leaves the analysis); files inside
 * package dependencies that nothing tags keep query-free importer paths.
 * The same edges give the files of the extension's own
 * ({@link extensionOwnModules}), the graph's own set
 * ({@link GraphFiles.own}), fixed before any rewrite of the graph
 * is written.
 * A native asset reach ({@link ExtensionSpecifierReference.assetType}) runs
 * no code of its file, so it adds no edge. A file that only `import()` calls
 * whose options run time reads reach, and whose syntax the parser refuses,
 * stays out of the graph: such a call may read it as an asset, and one that
 * asks for code gets Bun's own refusal.
 */
async function collectExtensionModules(entryRealPath: string): Promise<ExtensionModuleGraph> {
	const modules = new Map<string, string>();
	const commonJsPaths = new Set<string>();
	// The modules whose `require` leaves the analysis; a tagged load of a graph that holds one tags it whole.
	const escapingRequires = new Set<string>();
	const edges = new Map<string, ExtensionGraphEdge[]>();
	// The edges of calls through another graph file's exported `require`, held
	// for that exporter: the call runs its `require`, so the load tags it too.
	const exporterEdges: Array<readonly [string, ExtensionGraphEdge]> = [];
	const queuedCacheBustResolvedImports = new Map<string, boolean>([[entryRealPath, true]]);
	const queuedModuleKinds = new Map<string, ExtensionModuleKind>([[entryRealPath, "esm"]]);
	const queuedEsmBranchPaths = new Set<string>();
	// Whether only `import()` calls whose options run time reads reach each
	// queued file ({@link ExtensionSpecifierReference.runtimeImport}).
	const queuedRuntimeImportOnly = new Map<string, boolean>([[entryRealPath, false]]);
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
	// CommonJS files the walk owns only because they lie on a `require()` path
	// from such a package to the graph; each owns only the files on such a path.
	const reachingCommonJs = new Set<string>();
	const isGraphModule = (modulePath: string): boolean => modules.has(modulePath) || reachingCommonJs.has(modulePath);
	// When the queue runs dry, own each such package whose CommonJS files now
	// reach the graph, and walk on from it; owning one can let another reach.
	const queueCommonJsPackagesReachingGraph = async (): Promise<boolean> => {
		let queued = false;
		for (const [packageEntry, cacheBust] of unownedCommonJsRequires) {
			if (!isGraphModule(packageEntry)) {
				const reaching = await commonJsFilesReachingGraph(packageEntry, isGraphModule, sources);
				if (!reaching.has(packageEntry)) continue;
				for (const reachingFile of reaching) reachingCommonJs.add(reachingFile);
			}
			unownedCommonJsRequires.delete(packageEntry);
			if (modules.has(packageEntry)) continue;
			queuedCacheBustResolvedImports.set(
				packageEntry,
				(queuedCacheBustResolvedImports.get(packageEntry) ?? false) || cacheBust,
			);
			queuedModuleKinds.set(packageEntry, "commonjs");
			queuedRuntimeImportOnly.set(packageEntry, false);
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
		let analysis: ExtensionSourceAnalysis;
		try {
			analysis = await sources.analyze(file);
		} catch (error) {
			// Only run time chooses whether Bun runs the file or reads it as an
			// asset: it stays out of the graph, and Bun refuses its syntax itself
			// when a call asks for code. The parser's refusal is an `Error` whose
			// cause is its `SyntaxError` ({@link parseExtensionSource}).
			if (
				queuedRuntimeImportOnly.get(file) !== true ||
				!(error instanceof Error && error.cause instanceof SyntaxError)
			) {
				throw error;
			}
			continue;
		}
		modules.set(file, source);
		// A file walked again (its kind changed) records its references afresh.
		const outgoing: ExtensionGraphEdge[] = [];
		edges.set(file, outgoing);
		if (analysis.escapesRequire) escapingRequires.add(file);
		const sourceIsCommonJs = await isGraphOwnedCommonJsModule(
			sources,
			file,
			entryRealPath,
			analysis.sourceType,
			inheritedModuleKind,
		);
		if (sourceIsCommonJs) {
			commonJsPaths.add(file);
		}
		// A file owned only for its path to the graph leaves native each CommonJS
		// file it requires that is on no such path.
		const ownsOnlyReachingCommonJs = reachingCommonJs.has(file);
		// Whether this file owns a CommonJS target: as a graph CommonJS file, and
		// only one on a path to the graph when that is all it is owned for.
		const ownsCommonJsTarget = (target: string): boolean =>
			sourceIsCommonJs && (!ownsOnlyReachingCommonJs || isGraphModule(target));
		const dir = path.dirname(file);
		const references = referencesWithImportedRequires(analysis, file, sources);
		// Load each host module a `require()` of the file reaches, as its pin
		// needs, and as a call through a `createRequire` of another base finds it.
		for (const { kind, specifier } of references) {
			if (kind === "require") await primeLegacyPiRequire(specifier);
		}
		for (const specifier of analysis.hostRequires) await primeLegacyPiRequire(specifier);
		for (const reference of references) {
			// A native asset reach runs no code of its file.
			if (reference.assetType !== undefined) continue;
			const specifier = reference.specifier;
			// A call through another file's `require` resolves from that file.
			const base = reference.base ?? file;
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
				const isRequired = reference.kind === "require";
				if (specifier.startsWith(".")) {
					const candidate = isRequired
						? sources.resolveRelativeRequire(specifier, base)
						: Bun.resolveSync(specifier, dir);
					if (candidate && hasSourceModuleExtension(candidate)) {
						edgeTarget = realpathOrSelf(candidate);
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
						const isCommonJsDescendant = isRequired && targetIsCommonJs && ownsCommonJsTarget(edgeTarget);
						requiresNativeAddonRewrite =
							isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(candidate));
						if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
							resolved = edgeTarget;
							resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
							resolvedEsmBranch = !targetIsCommonJs && esmBranch;
						}
					}
				} else if (specifier.startsWith("#")) {
					// A `require()` takes the entry's `require` branch, as its pinned
					// rewrite does (`resolveExtensionCommonJsRequire`).
					const candidate = packageImportPath(
						specifier,
						resolvePackageImportSpecifier(
							specifier,
							base,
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
						const isCommonJsDescendant = isRequired && targetIsCommonJs && ownsCommonJsTarget(edgeTarget);
						requiresNativeAddonRewrite =
							isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(candidate));
						if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
							resolved = edgeTarget;
							resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
							resolvedEsmBranch = !targetIsCommonJs && esmBranch;
						}
					}
				} else if (isAbsoluteOrFileUrlSpecifier(specifier)) {
					const candidate = isRequired
						? path.isAbsolute(specifier)
							? resolveExtensionCommonJsRequire(specifier, base, sources)
							: null
						: resolveAbsoluteOrFileUrlImport(specifier, file);
					if (candidate && hasSourceModuleExtension(candidate)) {
						edgeTarget = realpathOrSelf(candidate);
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
						const isCommonJsDescendant = isRequired && targetIsCommonJs && ownsCommonJsTarget(edgeTarget);
						requiresNativeAddonRewrite =
							isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(candidate));
						if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
							resolved = edgeTarget;
							resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
							resolvedEsmBranch = !targetIsCommonJs && esmBranch;
						}
					}
				} else if (isBareExtensionDependencySpecifier(specifier) && !isHostServedSpecifier(specifier)) {
					const dependencyEntry = isRequired
						? resolveExtensionBareRequire(specifier, base)
						: resolveExtensionBareDependency(specifier, file);
					const isHookableEntry = Boolean(dependencyEntry && hasSourceModuleExtension(dependencyEntry));
					const selectedEsmBranch =
						!isRequired &&
						isHookableEntry &&
						dependencyEntry !== null &&
						isSelectedNoTypeEsmPackageBranch(specifier, file, dependencyEntry);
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
						edgeTarget = realpathOrSelf(dependencyEntry);
						if (!isRequired || !isCommonJsEntry || ownsCommonJsTarget(edgeTarget)) {
							resolved = edgeTarget;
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
					const edge: ExtensionGraphEdge = {
						target: edgeTarget,
						kind: reference.kind,
						relative: RELATIVE_SPECIFIER.test(specifier),
						packageName:
							!specifier.startsWith(".") &&
							!specifier.startsWith("#") &&
							!isAbsoluteOrFileUrlSpecifier(specifier),
					};
					outgoing.push(edge);
					if (reference.base) exporterEdges.push([reference.base, edge]);
					if (reference.via) {
						for (const reexporter of reference.via) exporterEdges.push([reexporter, edge]);
					}
				}
				if (resolved) {
					const queuedCacheBust = queuedCacheBustResolvedImports.get(resolved) ?? false;
					const mergedCacheBust = queuedCacheBust || nextCacheBustResolvedImports;
					queuedCacheBustResolvedImports.set(resolved, mergedCacheBust);
					queuedRuntimeImportOnly.set(
						resolved,
						(queuedRuntimeImportOnly.get(resolved) ?? true) && reference.runtimeImport !== undefined,
					);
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
					if (modules.has(resolved) && queuedModuleKind !== mergedModuleKind) {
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
	for (const [exporter, edge] of exporterEdges) {
		const outgoing = edges.get(exporter);
		if (outgoing) {
			outgoing.push(edge);
		} else {
			edges.set(exporter, [edge]);
		}
	}
	// The files that are the extension's own for every load of this walk: the
	// fixed point of its own edges, whatever another walk counted.
	const own = new Set<string>();
	for (const modulePath of extensionOwnModules(entryRealPath, modules, edges)) own.add(realpathOrSelf(modulePath));
	const files: GraphFiles = {
		modules: new Set(modules.keys()),
		commonJs: new Set(commonJsPaths),
		own,
		scopeKey: nextLegacyPiLoadTag(),
	};
	const commonJsModules = new Map<string, GraphCommonJsModule>();
	// The untagged records of a load's graph: an untagged specifier of a
	// CommonJS file of the graph or of a file of its own set carries the
	// untagged marker.
	const untaggedTags = untaggedLoadSpecifiers(target => commonJsPaths.has(target), own, files.scopeKey);
	for (const [modulePath, source] of modules) {
		const analysis = await sources.analyze(modulePath);
		if (commonJsPaths.has(modulePath)) {
			const references = resolveExtensionSpecifierTargets(analysis, modulePath, true, sources);
			const untagged = pinGraphCommonJsSource(source, modulePath, references, analysis, untaggedTags);
			commonJsModules.set(modulePath, { references, bindings: analysis, untagged });
			modules.set(modulePath, untagged.source);
		}
	}
	return {
		modules,
		commonJsModules,
		taggedModules: taggedGraphModules(
			entryRealPath,
			modules,
			edges,
			queuedCacheBustResolvedImports,
			escapingRequires,
		),
		files,
		sources,
	};
}

/**
 * Test seam for compiled-binary dependency graph discovery and rewriting: each
 * module's source as an untagged load serves it.
 */
export async function __collectLegacyPiExtensionSourcesForTests(
	entryPath: string,
): Promise<ReadonlyMap<string, string>> {
	const entryRealPath = realpathOrSelf(path.resolve(entryPath));
	await ensureLegacyPiOverridesReady();
	const graph = await collectExtensionModules(entryRealPath);
	const served = new Map<string, string>();
	const untaggedTags = untaggedLoadSpecifiers(
		target => graph.commonJsModules.has(target),
		graph.files.own,
		graph.files.scopeKey,
	);
	for (const [modulePath, source] of graph.modules) {
		served.set(
			modulePath,
			graph.commonJsModules.has(modulePath)
				? source
				: rewriteLegacyExtensionSource(source, modulePath, untaggedTags, graph.sources),
		);
	}
	return served;
}

/**
 * Prepare executable source in the module's metadata for the shared CommonJS
 * evaluator, which gives ESM imports and sibling `require()` calls the same
 * `module.exports` value and cycle-aware cache within its context. An
 * evaluation the context already holds stays ({@link CommonJsContext}).
 */
function prepareGraphCommonJsDefinition(
	metadata: CommonJsModuleMetadata,
	source: string,
	targetPath: string,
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
	metadata.definition = definition;
	return definition;
}

/**
 * Linkedom's canvas bridge uses its bundled fallback because OMP does not ship
 * native canvas.
 */
async function prepareGraphCommonJsModule(
	metadata: CommonJsModuleMetadata,
	modulePath: string,
	source: string,
): Promise<CommonJsDefinition> {
	const packageRoot = findPackageRoot(modulePath);
	const manifest = packageRoot ? readPackageManifest(packageRoot) : null;
	const packageRelativePath = packageRoot ? path.relative(packageRoot, modulePath).split(path.sep).join("/") : null;
	let targetPath = modulePath;
	let executableSource = source;
	if (packageRoot && manifest?.name === "linkedom" && packageRelativePath === "commonjs/canvas.cjs") {
		targetPath = path.join(packageRoot, "commonjs", "canvas-shim.cjs");
		commonJsFallbackModulePaths.set(modulePath, targetPath);
		executableSource = await Bun.file(targetPath).text();
	}
	return prepareGraphCommonJsDefinition(metadata, executableSource, targetPath);
}

/** The transpilers that scan a module's exports, by loader ({@link exportsDefault}). */
const exportScanners = new Map<string, Bun.Transpiler>([["ts", commonJsTypeScriptTranspiler]]);

/**
 * Whether each source that {@link exportsDefault} scanned has a default
 * export, by the loader that scanned it and the key of the source's analysis
 * ({@link extensionParseCacheKey}). The same text under the same loader and
 * extension is scanned once. A reload that serves it again under a new tag
 * scans nothing. A scan that throws records nothing.
 */
const sourceDefaultExports = new Map<string, boolean>();

/** Whether `source`, a version of the module at `modulePath`, has a default export. */
function exportsDefault(modulePath: string, source: string): boolean {
	const loader = getLoader(modulePath);
	const cacheKey = `${loader}:${extensionParseCacheKey(source, modulePath)}`;
	const cached = sourceDefaultExports.get(cacheKey);
	if (cached !== undefined) return cached;
	let scanner = exportScanners.get(loader);
	if (!scanner) {
		scanner = new Bun.Transpiler({ loader });
		exportScanners.set(loader, scanner);
	}
	const hasDefault = scanner.scan(source).exports.includes("default");
	sourceDefaultExports.set(cacheKey, hasDefault);
	return hasDefault;
}

/**
 * Whether the record that the key of the ES module at `sourcePath` that `tag`
 * and `mark` give holds, or will hold once the hook serves the key, has a
 * default export. A record that the key holds keeps the exports of the
 * version that it evaluated, which an edit since can have changed on disk:
 * Bun lists it in `require.cache`, a marked or tagged key's under the
 * specifier itself, and its namespace tells. While it waits at its top-level
 * `await`, Bun lists none, and what the hook recorded when it served the key
 * tells ({@link servedDefaultExports}). For a key that the hook has not
 * served, or whose plain-path record the loader has deleted since, what the
 * key's serve will take tells: the record of the key that an untagged key
 * will re-export ({@link untaggedReexportTarget}), else the walk's copy
 * queued for the key, which its serve takes ({@link pendingGraphSources}),
 * else the file as it is on disk now.
 */
function recordExportsDefault(sourcePath: string, tag: string | null, mark?: ExtensionModuleKind): boolean {
	const key = graphRecordKey(sourcePath, tag, mark);
	const record = tag || mark ? bunRequireCacheOf()[key] : plainPathRecord(realpathOrSelf(sourcePath));
	if (record && isEsModuleRecord(record)) return "default" in record.exports;
	const served = servedDefaultExports.get(key);
	if (served !== undefined) return served;
	const forwarded = tag === null ? untaggedReexportTarget(sourcePath, mark) : undefined;
	if (forwarded) return recordExportsDefault(sourcePath, forwarded.tag, forwarded.mark);
	const walk = pendingGraphSources.get(withLoadTag(sourcePath, tag, mark));
	return exportsDefault(sourcePath, walk ? walk.readSync(sourcePath) : fs.readFileSync(sourcePath, "utf8"));
}

/**
 * The module that the hook serves for `served`: a re-export of the key of the
 * same ES module that `tag` and `mark` give ({@link toGraphImportSpecifier}).
 * It shares that key's record and evaluates nothing of its own. It re-exports
 * the default export too, where that record has one or will have one
 * ({@link recordExportsDefault}). Bun refuses `export { default } from` a
 * module that has none. It records whether this module has a default export
 * for the key that it serves ({@link servedDefaultExports}). A re-export of
 * this one reads that while this module waits. While the re-exported record
 * waits at its top-level `await`, a `require()` of this one gets Bun's own
 * refusal of a module that waits, as a native `require()` of a waiting module
 * does. Bun keeps this re-export and does not call the hook for its key
 * again. Once the re-exported record settles, a later reach of the key gets
 * this re-export, and the file is not evaluated again.
 */
function serveReexport(
	served: ServedGraphModule,
	tag: string | null,
	mark?: ExtensionModuleKind,
): { contents: string; loader: "js" } {
	const hasDefault = recordExportsDefault(served.sourcePath, tag, mark);
	const servedKey = graphRecordKey(served.sourcePath, served.tag, served.mark);
	if (!servedDefaultExports.has(servedKey)) servedDefaultExports.set(servedKey, hasDefault);
	const key = JSON.stringify(toGraphImportSpecifier(served.sourcePath, tag, mark));
	const lines = [`export * from ${key};`];
	if (hasDefault) lines.push(`export { default } from ${key};`);
	return { contents: lines.join("\n"), loader: "js" };
}

/**
 * The plain path of an ES module that some walk counted as an extension's own
 * ({@link ownGraphModules}) and whose plain key no load writes (none in
 * {@link plainPathModules}). A load whose walk counts the file as an
 * extension's own writes each untagged reach of it with the untagged marker,
 * and so do the rewrite and the `require` of every untagged record, whichever
 * walk prepared it ({@link plainPathReexportsLoadRecord}), so the path comes
 * only from code that the loader did not write (host code, or a `require`
 * function from outside every graph). Unless any walk classified the file
 * as an ES package dependency ({@link packageDependencyModules}), it
 * re-exports the record of the in-flight load that both tags the file and
 * counts it as an extension's own, or of the first such load to start
 * ({@link inFlightLoadTagging}). A load that tags the file only as a package
 * dependency cannot lend its record. With no qualifying load, or after any
 * walk classified it as an ES package dependency, the path re-exports the
 * record under the untagged marker, shared by untagged reaches
 * ({@link serveReexport}): `tag` is the qualifying load's tag, or none
 * ({@link untaggedReexportTarget}). Only a tagged re-export joins
 * {@link taggedPlainPaths}. Bun keeps the path's record, so
 * every later reach of the path gets the record that the first one found;
 * the loader deletes a re-export of a load's record when a load whose walk
 * counts the file as a package dependency first leaves it untagged, and the
 * path then becomes an untagged record of the file
 * ({@link plainPathModules}).
 */
function serveOwnModulePlainPath(served: ServedGraphModule, tag: string | null): { contents: string; loader: "js" } {
	if (tag) taggedPlainPaths.add(realpathOrSelf(served.sourcePath));
	return serveReexport(served, tag, "esm");
}

/**
 * The key whose record an untagged key of the ES module at `sourcePath`
 * re-exports in place of the untagged rewrite, if any
 * ({@link untaggedKeyReexport}). `mark` names the untagged key's marker, none
 * for the plain path. For a file in both {@link ownGraphModules} and
 * {@link plainPathModules}, it is the other untagged key, once one of the two
 * holds the file's untagged evaluation ({@link untaggedEvaluationKeys}). For
 * the plain path of a file that some walk counted as an extension's own and
 * whose plain key no load writes, it is the key of the first in-flight
 * load that tags the file and counts it as an extension's own
 * ({@link inFlightLoadTagging}), unless any walk classified it as an ES
 * package dependency ({@link packageDependencyModules}). Otherwise it is the
 * key under the untagged marker ({@link serveOwnModulePlainPath}).
 * It changes nothing, so a re-export can read where a key leads before the
 * hook serves that key ({@link recordExportsDefault}).
 */
function untaggedReexportTarget(
	sourcePath: string,
	mark: ExtensionModuleKind | undefined,
): { readonly tag: string | null; readonly mark: ExtensionModuleKind | undefined } | undefined {
	const realPath = realpathOrSelf(sourcePath);
	if (!ownGraphModules.has(realPath)) return undefined;
	if (!plainPathModules.has(realPath)) {
		if (mark) return undefined;
		const tag = packageDependencyModules.has(realPath) ? null : (inFlightLoadTagging(sourcePath, true)?.tag ?? null);
		return { tag, mark: "esm" };
	}
	const evaluated = untaggedEvaluationKeys.get(realPath);
	if (evaluated === undefined || evaluated === (mark ? "marked" : "plain")) return undefined;
	return { tag: null, mark: evaluated === "marked" ? "esm" : undefined };
}

/**
 * What an untagged key of an ES module serves in place of the untagged
 * rewrite, if anything, and the record of which key evaluates the file
 * ({@link untaggedEvaluationKeys}), by the file's real path: a package-name
 * specifier resolves through a `node_modules` link to a path that is not one.
 * For a file that some walk counted as an extension's own and whose plain key
 * a load writes (in both {@link ownGraphModules} and
 * {@link plainPathModules}), the plain path and the marked key are one
 * untagged record: the first of the two that the hook serves gets the
 * rewrite, or a record that Bun made of the plain path before any hook served
 * the file stands ({@link adoptNativePlainPathRecord}), and the other
 * re-exports it ({@link serveReexport}), never a load's tagged record. The
 * plain path of an own file whose plain key no load writes re-exports an
 * eligible load's record, else its marked one ({@link serveOwnModulePlainPath}).
 * Every other untagged key gets the rewrite. The key that each re-export names
 * is the one that {@link untaggedReexportTarget} gives.
 */
function untaggedKeyReexport(served: ServedGraphModule): { contents: string; loader: "js" } | undefined {
	const realPath = realpathOrSelf(served.sourcePath);
	const target = untaggedReexportTarget(served.sourcePath, served.mark);
	if (target) {
		return plainPathReexportsLoadRecord(realPath)
			? serveOwnModulePlainPath(served, target.tag)
			: serveReexport(served, target.tag, target.mark);
	}
	if (!untaggedEvaluationKeys.has(realPath)) untaggedEvaluationKeys.set(realPath, served.mark ? "marked" : "plain");
	return undefined;
}

/**
 * The tags of the untagged record of `modulePath` that the hook serves
 * ({@link serveGraphSourceModule}): those of {@link untaggedLoadSpecifiers}
 * for the own set and scope key of the walk that last prepared the module,
 * read once when served ({@link untaggedModuleGraphs}), whose ES untagged marker
 * ({@link UNTAGGED_QUERY}) also goes on each file whose plain path re-exports
 * a load's record ({@link plainPathReexportsLoadRecord}) and that the walk
 * which last prepared it does not hold as CommonJS.
 */
function untaggedRecordSpecifiers(modulePath: string): GraphSpecifierTags {
	const graph = untaggedModuleGraphs.get(modulePath);
	const { marks: walkMarks, ...tags } = untaggedLoadSpecifiers(
		isUntaggedGraphCommonJs,
		graph?.own ?? new Set<string>(),
		graph ? retainScope(graph) : null,
	);
	return {
		...tags,
		marks: resolvedPath =>
			walkMarks?.(resolvedPath) ?? (plainPathReexportsLoadRecord(realpathOrSelf(resolvedPath)) ? "esm" : undefined),
	};
}

/**
 * The source of an ES module of the graph, served at once: Bun refuses to
 * `require()` a module that an asynchronous `onLoad` callback served, even
 * after its import completed, so every load-owned `require` of a graph module
 * needs this callback to be synchronous. A top-level `await` still runs, as
 * any import evaluates it. The rewrite, for the load whose tag the served path
 * carries, or, for an untagged path, for the untagged record of a load's graph
 * with the own set of the walk that last prepared the module
 * ({@link untaggedRecordSpecifiers}), of the
 * walk's copy on the path's first read in that load, or of the file as it is
 * now on any later read (a lazy import after the load, a reload, a second
 * read of the path), so a later
 * import still reads its edits. The first serve of a key records whether the
 * version that it serves has a default export ({@link servedDefaultExports}).
 * An untagged key of a file that some walk counted as an extension's own can
 * re-export another record instead ({@link untaggedKeyReexport}).
 */
function serveGraphSourceModule(served: ServedGraphModule) {
	if (served.tag === null) {
		const reexport = untaggedKeyReexport(served);
		if (reexport) return reexport;
	}
	// consume-once: preserves ?mtime edit-pickup for re-imports
	const walk = pendingGraphSources.get(served.servedPath);
	pendingGraphSources.delete(served.servedPath);
	const raw = walk ? walk.readSync(served.sourcePath) : fs.readFileSync(served.sourcePath, "utf8");
	// A tag that no load of this module instance made keeps the importer's
	// rules: relative imports carry the tag, resolved ones stay plain.
	const tags: GraphSpecifierTags =
		served.load?.specifierTags ??
		(served.tag === null
			? untaggedRecordSpecifiers(served.sourcePath)
			: { relative: served.tag, resolved: () => null });
	const contents = rewriteLegacyExtensionSource(raw, served.sourcePath, tags, walk);
	const key = graphRecordKey(served.sourcePath, served.tag, served.mark);
	if (!servedDefaultExports.has(key)) {
		try {
			servedDefaultExports.set(key, exportsDefault(served.sourcePath, raw));
		} catch {
			// Unparsable here: Bun reports it when it compiles the served
			// source, which then makes no record.
		}
	}
	return { contents, loader: getLoader(served.sourcePath) };
}

/**
 * Whether the hook serves `served` as a CommonJS module, else as an ES module.
 * Two walks can give one file two kinds: a package's `module` entry imports
 * it, and another file reaches it by its own path or requires it; a walk
 * gives its own entry the kind of an ES module unless its extension says
 * CommonJS, and another walk reaches that file by its package's
 * `"type": "commonjs"`; an edit gives it ES module syntax. Bun runs only the
 * first hook whose filter matches a path, and the hooks stay for the process
 * ({@link installExtensionGraphHook}), so that hook serves every load of the
 * file, and each walk keeps its own kinds: a path that names a load whose
 * graph holds the file takes that load's kind ({@link GraphFiles.commonJs});
 * a path under an untagged marker takes the kind that the marker names
 * ({@link UNTAGGED_COMMONJS_QUERY}), the kind that the graph whose rewrite
 * wrote the path gives the file. Any other path comes from code that the
 * loader did not write (host code, or a `require` that no load owns): it is
 * an ES module where a load reaches the file's plain path itself
 * ({@link plainPathModules}), else it takes the kind that the in-flight load
 * that tags the file gives it ({@link inFlightLoadTagging}), whose record it
 * shares, else the kind that the walk which last prepared the file gives it,
 * as its untagged record does ({@link isUntaggedGraphCommonJs}).
 */
function servesCommonJs(served: ServedGraphModule): boolean {
	const { sourcePath, load, mark } = served;
	if (load?.graph.modules.has(sourcePath)) return load.graph.commonJs.has(sourcePath);
	if (mark) return mark === "commonjs";
	if (plainPathModules.has(realpathOrSelf(sourcePath))) return false;
	const tagging = inFlightLoadTagging(sourcePath);
	return tagging ? tagging.graph.commonJs.has(sourcePath) : isUntaggedGraphCommonJs(sourcePath);
}

/** Whether `value` is an object or a function: a value that a `WeakMap` can key. */
function isObjectValue(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * A CommonJS module as Bun's synchronous object loader takes it: its
 * `module.exports` as the default export, and each of its own properties but
 * `default` as a named one.
 */
function commonJsObjectModule(moduleExports: unknown): { exports: Record<string, unknown>; loader: "object" } {
	const moduleNamespace: Record<string, unknown> = Object.create(null);
	moduleNamespace.default = moduleExports;
	if (isObjectValue(moduleExports)) {
		for (const key of Object.getOwnPropertyNames(moduleExports)) {
			if (key !== "default") {
				moduleNamespace[key] = Reflect.get(moduleExports, key);
			}
		}
	}
	return { exports: moduleNamespace, loader: "object" };
}

/**
 * A graph-owned CommonJS module as an object module, backed by the shared
 * evaluator ({@link commonJsObjectModule}). A path under the CommonJS
 * untagged marker is an untagged reach that a load's rewrite wrote: the
 * untagged record, never an in-flight load's. Any other path goes by its tag
 * or its plain path ({@link evaluateGraphCommonJsByPath}). It records the
 * `module.exports` that it serves for the file, so that a later test of the
 * plain path's `require.cache` entry tells this object module from an ES
 * module's record ({@link isCommonJsPlainPathRecord}).
 */
function serveGraphCommonJsModule(served: ServedGraphModule): { exports: Record<string, unknown>; loader: "object" } {
	const moduleExports =
		served.mark === "commonjs"
			? evaluateGraphCommonJs(served.sourcePath, undefined)
			: evaluateGraphCommonJsByPath(served.sourcePath, served.load);
	const realPath = realpathOrSelf(served.sourcePath);
	if (isObjectValue(moduleExports)) {
		let paths = servedCommonJsExports.get(moduleExports);
		if (!paths) {
			paths = new Set();
			servedCommonJsExports.set(moduleExports, paths);
		}
		paths.add(realPath);
	} else {
		let primitives = servedCommonJsPrimitives.get(realPath);
		if (!primitives) {
			primitives = new Set();
			servedCommonJsPrimitives.set(realPath, primitives);
		}
		primitives.add(moduleExports);
	}
	return commonJsObjectModule(moduleExports);
}

/**
 * The serve of a path under the tag of a load of this module instance whose
 * graph does not hold the file. A load's rewrite and its `require` give its
 * tag only to a file that its walk holds, so code that the loader did not
 * write made the path (host code, or a non-literal `import()` with the tag
 * that a tagged module's `import.meta.url` carries): it gets what the file's
 * plain path gives such code, and evaluates nothing of its own. A CommonJS
 * record of the plain path ({@link isCommonJsPlainPathRecord}) gives an
 * object module over the same `module.exports`; with no record of the path,
 * a file that its plain path serves as CommonJS ({@link servesCommonJs})
 * gives that serve; any other gives a re-export of the plain path, which
 * shares its record.
 */
function servePlainPathRecord(served: ServedGraphModule) {
	const realPath = realpathOrSelf(served.sourcePath);
	const record = plainPathRecord(realPath);
	if (record && isCommonJsPlainPathRecord(realPath, record)) {
		return commonJsObjectModule(isEsModuleRecord(record) ? Reflect.get(record.exports, "default") : record.exports);
	}
	const plainPath: ServedGraphModule = { ...served, tag: null, load: undefined };
	if (!record && servesCommonJs(plainPath)) return serveGraphCommonJsModule(plainPath);
	return serveReexport(served, null);
}

/**
 * Install one exact-path load hook for the paths of the current extension
 * graph that no earlier hook of the entry covers. Each hook serves any load
 * of its paths, so it reads the state of the load whose tag the served path
 * carries, or, for a path with an untagged marker, takes the untagged record;
 * and it serves each path as the kind that the path's load or marker gives
 * the file ({@link servesCommonJs}), whatever kind the walk that installed it
 * gave the file: an ES module at once ({@link serveGraphSourceModule}), a
 * CommonJS module through the shared evaluator
 * ({@link serveGraphCommonJsModule}). A path under the tag of a load whose
 * graph does not hold the file gets the file's plain path
 * ({@link servePlainPathRecord}).
 */
function installExtensionGraphHook(entryRealPath: string, modulePaths: ReadonlySet<string>): void {
	const alternation = [...modulePaths].map(value => RegExp.escape(value)).join("|");
	const filter = new RegExp(
		`^(?:${alternation})(?:\\?mtime=\\d+|\\?${UNTAGGED_COMMONJS_QUERY}|\\?${UNTAGGED_QUERY})?$`,
	);
	const hookId = Bun.hash(`${entryRealPath}\0${[...modulePaths].join("\0")}`).toString(36);
	Bun.plugin({
		name: `omp:legacy-pi-ext:${hookId}`,
		setup(build) {
			build.onLoad({ filter, namespace: "file" }, args => {
				const served = servedGraphModule(args.path);
				if (served.load && !served.load.graph.modules.has(served.sourcePath)) return servePlainPathRecord(served);
				return servesCommonJs(served) ? serveGraphCommonJsModule(served) : serveGraphSourceModule(served);
			});
		},
	});
}

/**
 * Ensure every currently reachable extension source module has a load-time
 * rewrite hook, and prepare one load of the graph. The entry graph can grow
 * across reloads, so each call collects the current graph and registers hooks
 * for paths not covered by earlier loads. A tagged load (`tag`) gets its own
 * CommonJS definitions, which carry its tag on each target it tags, and is
 * registered under its tag before its import, so concurrent loads never read
 * each other's.
 *
 * Returns a handle that drops what only the load's import reads, the walk's
 * sources that import did not consume and the load-time CommonJS definitions,
 * and ends the load's time in flight, and tells which untagged marker the
 * entry's untagged import carries, if any: the entry is a file that an
 * extension owns, and may be a CommonJS file ({@link untaggedMarks}). Every
 * CommonJS evaluation stays ({@link CommonJsContext}). While a tagged load is
 * in flight, the CommonJS record of the plain path of each file it tags that
 * code no load owns made stays out of `require.cache`
 * ({@link plainPathCommonJsRecords}).
 *
 * Once the hooks serve the graph, after every await of the preparation and
 * before the load's import starts, in one step, each CommonJS file publishes
 * its definition, targets and graph together ({@link CommonJsModuleMetadata}).
 * Each file also takes this walk's files for an ES untagged rewrite
 * ({@link untaggedModuleGraphs}), and each file of the walk's own set joins
 * {@link ownGraphModules}; an ES module that joins for the first time loses its
 * plain path's `require.cache` entry, unless it is in
 * {@link plainPathModules}, where a native record of the path becomes its
 * untagged record ({@link adoptNativePlainPathRecord}),
 * or the hook evaluated that path's record before
 * ({@link untaggedEvaluationKeys}), when the file joins
 * {@link plainPathModules} and that record stays as its untagged record, or
 * that record is a CommonJS one that stays host code's
 * ({@link keptCommonJsPlainPaths}): the file's own facts, as this walk's
 * analysis reads them, do not make it an ES module, and some walk holds it
 * as CommonJS. Each ES module of the graph that the walk does not count as an
 * extension's own and the load leaves untagged joins {@link plainPathModules},
 * but one whose kind is open and whose plain path is host code's, which the
 * load reaches by its marked key instead; one that joins for the first time
 * loses that entry if the hook served its plain path as a re-export of a
 * load's record ({@link taggedPlainPaths}), or if it holds host code's
 * CommonJS record of an earlier version, which an edit that gave the file
 * module syntax left there, and else a native record of the path becomes its
 * untagged record.
 */
async function ensureExtensionGraphHook(
	entryRealPath: string,
	tag: string | null,
): Promise<{ clear(): void; readonly untaggedEntryMark: ExtensionModuleKind | undefined }> {
	installNodeModuleHook();
	const graph = await collectExtensionModules(entryRealPath);
	const { modules: currentModules, commonJsModules, taggedModules, files } = graph;
	// What the own facts of each ES module of the graph say of its kind, as the
	// walk's analysis reads them, read before the one step below.
	const ownKinds = new Map<string, ExtensionModuleKind | undefined>();
	for (const modulePath of currentModules.keys()) {
		if (!commonJsModules.has(modulePath)) ownKinds.set(modulePath, await ownModuleKind(graph.sources, modulePath));
	}
	// An ES module of the graph whose kind is open and whose plain path is host
	// code's: the load reaches it by its marked key, as a file that its walk
	// counts as its own, and it does not join plainPathModules.
	const reservesPlainPath = (modulePath: string): boolean =>
		ownKinds.has(modulePath) &&
		ownKinds.get(modulePath) === undefined &&
		keptCommonJsPlainPaths.has(realpathOrSelf(modulePath));
	const walkMarks = untaggedMarks(resolvedPath => files.commonJs.has(resolvedPath), files.own);
	const marks = (resolvedPath: string): ExtensionModuleKind | undefined =>
		walkMarks(resolvedPath) ?? (reservesPlainPath(resolvedPath) ? "esm" : undefined);
	const load: LegacyPiLoad | undefined =
		tag === null
			? undefined
			: {
					tag,
					taggedModules,
					graph: files,
					specifierTags: {
						relative: tag,
						resolved: (_kind, resolvedPath) => (taggedModules.has(resolvedPath) ? tag : null),
						load: tag,
						marks,
					},
					commonJs: createCommonJsContext(),
				};
	// Each CommonJS module gets the shared untagged definition, and the load's
	// own when the load tags the module.
	const stagedUntaggedCommonJs = new Map<string, CommonJsModuleMetadata>();
	for (const [modulePath, { references, bindings, untagged }] of commonJsModules) {
		const untaggedMetadata: CommonJsModuleMetadata = { graph: files, specifierTargets: untagged.specifierTargets };
		stagedUntaggedCommonJs.set(modulePath, untaggedMetadata);
		const untaggedDefinition = await prepareGraphCommonJsModule(untaggedMetadata, modulePath, untagged.source);
		if (!load?.taggedModules.has(modulePath)) continue;
		const pinned = pinGraphCommonJsSource(
			await graph.sources.read(modulePath),
			modulePath,
			references,
			bindings,
			load.specifierTags,
		);
		const taggedMetadata: CommonJsModuleMetadata = { graph: files, specifierTargets: pinned.specifierTargets };
		load.commonJs.modules.set(modulePath, taggedMetadata);
		if (pinned.source === untagged.source) {
			// No target carries the tag: the definition is the same, and each
			// context keeps its own cache of evaluations.
			taggedMetadata.definition = untaggedDefinition;
		} else {
			await prepareGraphCommonJsModule(taggedMetadata, modulePath, pinned.source);
		}
	}
	let hookedModules = extensionGraphHookModules.get(entryRealPath);
	if (!hookedModules) {
		hookedModules = new Set<string>();
		extensionGraphHookModules.set(entryRealPath, hookedModules);
	}

	const pendingModules = new Set<string>();
	const pendingCommonJsPaths = new Set<string>();
	for (const modulePath of currentModules.keys()) {
		if (!hookedModules.has(modulePath)) {
			pendingModules.add(modulePath);
			if (commonJsModules.has(modulePath)) {
				pendingCommonJsPaths.add(modulePath);
			}
		}
	}
	if (pendingModules.size > 0) {
		// When a walk that holds a file as CommonJS first installs a hook for it,
		// a CommonJS record of it that `require.cache` holds is one that Bun made
		// natively; an ES module's record there stays out
		// ({@link plainPathCommonJsRecords}).
		for (const modulePath of pendingCommonJsPaths) {
			if (!plainPathCommonJsRecords.has(modulePath)) {
				const record = plainPathRecord(realpathOrSelf(modulePath));
				plainPathCommonJsRecords.set(modulePath, isEsModuleRecord(record) ? undefined : record);
			}
		}
		installExtensionGraphHook(entryRealPath, pendingModules);
		for (const modulePath of pendingModules) {
			hookedModules.add(modulePath);
		}
	}
	// The hooks serve every path of the graph now, so a reach of a plain path
	// whose record this deletes calls them. Each CommonJS module publishes its
	// definition, targets and graph together, separately from the latest walk
	// used for ES untagged rewrites. This and the set joins below follow every
	// preparation await, so no serve or evaluation reads a partially published walk.
	for (const [modulePath, metadata] of stagedUntaggedCommonJs) {
		untaggedCommonJs.modules.set(modulePath, metadata);
	}
	for (const modulePath of currentModules.keys()) {
		untaggedModuleGraphs.set(modulePath, files);
		const realPath = realpathOrSelf(modulePath);
		const isEsModule = !commonJsModules.has(modulePath);
		if (!files.own.has(realPath)) {
			if (isEsModule) packageDependencyModules.add(realPath);
			if (!isEsModule || load?.taggedModules.has(modulePath) || plainPathModules.has(realPath)) continue;
			if (reservesPlainPath(modulePath)) continue;
			// Host code's CommonJS record of a file that an edit has since given
			// module syntax is of an earlier version.
			if (keptCommonJsPlainPaths.has(realPath)) dropPlainPathRecord(modulePath, realPath);
			plainPathModules.add(realPath);
			if (taggedPlainPaths.delete(realPath)) setPlainPathRecord(realPath, undefined);
			adoptNativePlainPathRecord(realPath);
			continue;
		}
		if (ownGraphModules.has(realPath)) continue;
		ownGraphModules.add(realPath);
		if (!isEsModule) continue;
		if (plainPathModules.has(realPath)) {
			adoptNativePlainPathRecord(realPath);
			continue;
		}
		// The hook evaluated the plain path's record while no walk counted the
		// file as an extension's own, for host code or for a shared module that
		// a walk which counts it as a package dependency prepared: that record
		// stays as the file's untagged record, which the marked key re-exports.
		if (untaggedEvaluationKeys.get(realPath) === "plain") {
			plainPathModules.add(realPath);
			continue;
		}
		// A CommonJS record of the plain path stays as host code's record of the
		// path where the file's own facts leave it able to be CommonJS and some
		// walk holds it as CommonJS: the hook served it under such a walk, or such
		// a walk found Bun's own record, one that a load which tags the file has
		// set aside included. It steps aside while such a load is in flight, so
		// that code no load owns gets that load's record. Any other record goes:
		// a CommonJS one of a file whose own facts make it an ES module is of a
		// version before an edit gave it module syntax.
		const record = plainPathRecord(realPath) ?? plainPathCommonJsRecords.get(modulePath);
		if (
			ownKinds.get(modulePath) !== "esm" &&
			isCommonJsPlainPathRecord(realPath, record) &&
			(isEsModuleRecord(record) || plainPathCommonJsRecords.has(modulePath))
		) {
			plainPathCommonJsRecords.set(modulePath, record);
			keptCommonJsPlainPaths.add(realPath);
			continue;
		}
		dropPlainPathRecord(modulePath, realPath);
	}
	// Each ES module's walk-time source waits for the first `onLoad` of the path
	// this load imports it under, so the import reads each file once.
	const pendingKeys: string[] = [];
	for (const modulePath of currentModules.keys()) {
		if (commonJsModules.has(modulePath)) continue;
		const key = withLoadTag(modulePath, load?.taggedModules.has(modulePath) ? load.tag : null, marks(modulePath));
		pendingGraphSources.set(key, graph.sources);
		pendingKeys.push(key);
	}
	if (load) {
		legacyPiLoads.set(load.tag, load);
		togglePlainPathCommonJsRecords(load, true);
		inFlightLegacyPiLoads.add(load);
	}
	// The closure keeps the paths only: the graph's CommonJS modules hold each
	// file's rewritten source.
	const commonJsPaths = [...commonJsModules.keys()];
	return {
		untaggedEntryMark: marks(entryRealPath),
		clear() {
			for (const key of pendingKeys) {
				pendingGraphSources.delete(key);
			}
			// Drop only this walk's source text, keeping each module's graph and
			// targets for a first evaluation after its load settles.
			for (const modulePath of commonJsPaths) {
				const metadata = untaggedCommonJs.modules.get(modulePath);
				if (metadata && metadata.graph === files) delete metadata.definition;
			}
			if (load) {
				inFlightLegacyPiLoads.delete(load);
				togglePlainPathCommonJsRecords(load, false);
				// The load's evaluations stay with it: an `import()` or `require()`
				// under its tag after this gets the same `module.exports`. A module
				// it never evaluated is rebuilt from disk then.
				for (const metadata of load.commonJs.modules.values()) delete metadata.definition;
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
 * so each source file has one module record per load. With `reload: false` no
 * file carries a tag, so Bun evaluates each one once per process and every
 * load that reaches it untagged shares it, as a native `import()` would. Each
 * untagged reach that the loader writes of a CommonJS file or of a file that
 * the load's walk counts as an extension's own (the entry, and each file a
 * path of relative and `#imports` specifiers reaches from it) carries the
 * untagged marker of its kind ({@link GraphSpecifierTags.marks}): a CommonJS
 * file's `require.cache` key shows `?omp-untagged-commonjs`, and such an ES
 * module shows `?omp-untagged` in its `import.meta.url` and its stack frames,
 * unless its plain path's record came first: one that a load whose walk
 * counts it as a package dependency reached, one that the hook made before
 * any walk counted the file as an extension's own, or one that Bun made
 * before any hook served the file and that a walk which counts the file as a
 * package dependency keeps, as its plain path and the marked key are then
 * one record ({@link untaggedKeyReexport}, {@link adoptNativePlainPathRecord});
 * otherwise, where no load writes its plain key, its plain path re-exports a
 * load's record ({@link serveOwnModulePlainPath}), or keeps the CommonJS
 * record that code no load owns made of it ({@link keptCommonJsPlainPaths}).
 * A package dependency whose kind is open (a `.js` or `.jsx` file with
 * neither module nor CommonJS syntax, in a package with no `type`) and whose
 * plain path keeps such a record carries `?omp-untagged` too; every other
 * package dependency keeps its plain path.
 */
export async function loadLegacyPiModule(resolvedPath: string, options: { reload?: boolean } = {}): Promise<unknown> {
	// Bun reports the realpath of a loaded module to `onLoad` and exposes it as
	// `import.meta.url`. Resolve symlinks here too (macOS `/var`→`/private/var`,
	// `bun link`/pnpm installs) so the rewrite filter matches the path Bun
	// actually hands the hook.
	const entryRealPath = realpathOrSelf(path.resolve(resolvedPath));
	// The entry is imported by its real path, so that is the one Bun must read.
	if (!isBundledVirtualSpecifier(entryRealPath)) await assertBunCanImport(entryRealPath);
	await ensureLegacyPiOverridesReady();
	// The tag comes before the graph's preparation: the load's CommonJS
	// definitions embed it.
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
		return await import(withLoadTag(entrySpecifier, tag, preparedLoad.untaggedEntryMark));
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
