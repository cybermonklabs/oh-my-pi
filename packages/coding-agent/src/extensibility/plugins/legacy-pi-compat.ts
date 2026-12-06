// oxlint-disable-next-line typescript/triple-slash-reference -- legacy virtual module declarations.
/// <reference path="./legacy-pi-virtual-modules.d.ts" />

import { Database } from "bun:sqlite";
import type { OnLoadCallback } from "bun";
import * as fs from "node:fs";
import NativeNodeModule, { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import type { ParseResult, ParserPlugin } from "@babel/parser";
import type * as BabelParser from "@babel/parser";
import {
	getDbBusyTimeoutMs,
	getLegacyPiExtensionCacheDbPath,
	isCompiledBinary,
	isRecord,
	logger,
	relativePathWithinNormalizedRoot,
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
const TYPEBOX_BUNDLED_MODULE_KEY = "typebox";

type BundledModule = Readonly<Record<string, unknown>>;
type BundledModuleLoaders = Readonly<Record<string, () => Promise<BundledModule>>>;

interface LegacyPiResolveResult {
	path: string;
	namespace?: string;
}

interface BundledVirtualResolveResult {
	path: string;
	namespace: typeof BUNDLED_VIRTUAL_NAMESPACE;
}

interface ExtensionSpecifierReference {
	readonly kind: "import" | "require";
	readonly specifier: string;
	readonly start: number;
	readonly end: number;
}

/** Specifier of a `@jsxImportSource` pragma comment; offsets span the specifier text alone. */
interface JsxImportSourcePragma {
	readonly specifier: string;
	readonly start: number;
	readonly end: number;
}

/** A range of source text. */
interface SourceSpan {
	readonly start: number;
	readonly end: number;
}

/**
 * Replacement text for a source range; an insertion when `start` is `end`. An
 * insertion that opens or closes a wrapper names the span it wraps (`around`):
 * the opening stands at the span's start, the closing at its end
 * ({@link applySourceEdits}).
 */
interface SourceEdit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
	readonly around?: SourceSpan;
}

function parseExtensionSource(source: string, importerPath: string): ParseResult {
	// Installing specifier hooks needs no parser; only a real source rewrite does.
	const { parse: parseBabel }: typeof BabelParser = require("@babel/parser");
	const extension = path.extname(importerPath).toLowerCase();
	const plugins: ParserPlugin[] = ["decorators-legacy"];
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
	/** The tracked names the scope binds as Babel reads the source, ambient declarations and type-only imports included. */
	bindings: number;
	/**
	 * Every name the scope declares a value under, when the walk resolves names
	 * ({@link collectScopedAstNodes}): Bun erases an ambient declaration or a
	 * type-only import, so neither declares one ({@link declaresValue}).
	 */
	readonly names: Set<string> | undefined;
}

interface ScopedAstNode {
	readonly node: StructuralAstNode;
	readonly scope: BindingScope;
	readonly order: number;
	/** The node that holds this one, under `parentKey`; null for the root. */
	readonly parent: StructuralAstNode | null;
	readonly parentKey: string | null;
	/** Inside a binding or assignment pattern, where a name is written, not read ({@link isPatternChild}). */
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

/** Bind each name of `pattern` in `scope`; `isValue` false for a declaration Bun erases ({@link declaresValue}). */
function addPatternBindings(scope: BindingScope, pattern: unknown, isValue = true): void {
	forEachPatternName(pattern, name => {
		scope.bindings |= trackedBinding(name);
		if (isValue) scope.names?.add(name);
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
 * Whether a declaration declares a value at run time: Bun erases TypeScript's
 * ambient declarations (`declare const`, `declare class`) and type-only
 * imports, though Babel binds their names as it would a value's.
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

	const isValue = declaresValue(node);
	if (node.type === "ImportDeclaration") {
		const specifiers = nodeArray(node, "specifiers");
		if (specifiers) {
			for (const value of specifiers) {
				const specifier = asAstNode(value);
				if (specifier) addPatternBindings(scope, specifier.local, isValue && declaresValue(specifier));
			}
		}
	} else if (node.type === "TSImportEqualsDeclaration") {
		addPatternBindings(scope, node.id, isValue);
	} else if (node.type === "VariableDeclaration") {
		const target = node.kind === "var" ? nearestVarScope(scope) : scope;
		const declarations = nodeArray(node, "declarations");
		if (declarations) {
			for (const value of declarations) {
				const declaration = asAstNode(value);
				if (declaration) addPatternBindings(target, declaration.id, isValue);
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
 * {@link bindingScopeOf} resolves an identifier to its declaration.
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
			const childInPattern = isPatternChild(item.node, key, item.inPattern);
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

/** The scope whose declaration of `name` an identifier in `scope` refers to; null for a global. */
function bindingScopeOf(scope: BindingScope, name: string): BindingScope | null {
	for (let current: BindingScope | null = scope; current; current = current.parent) {
		if (current.names?.has(name)) return current;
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

/** Whether a node type holds a value: no TypeScript node does, except those that wrap a value expression. */
function isValueHolderType(type: unknown): boolean {
	switch (type) {
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSNonNullExpression":
		case "TSTypeAssertion":
		case "TSInstantiationExpression":
		case "TSExportAssignment":
			return true;
		default:
			return typeof type !== "string" || !type.startsWith("TS");
	}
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
			return (
				(parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") &&
				parent.computed === true
			);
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
	while (
		callee?.type === "TSAsExpression" ||
		callee?.type === "TSSatisfiesExpression" ||
		callee?.type === "TSNonNullExpression" ||
		callee?.type === "TSTypeAssertion" ||
		callee?.type === "TSInstantiationExpression"
	) {
		callee = asAstNode(callee.expression);
	}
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
	/**
	 * What every write agrees the binding is, once computed, in the source as
	 * written and as Bun runs it ({@link RequireSources.of}); null when they
	 * disagree or one is unknown.
	 */
	resolved?: RequireSource | null;
	resolvedAtRunTime?: RequireSource | null;
}

/**
 * Whether the nearest binding of `require` around `scope` is one that Babel
 * binds and Bun erases: an ambient declaration (`declare const require`) or a
 * type-only import ({@link declaresValue}).
 */
function isErasedRequire(scope: BindingScope): boolean {
	for (let current: BindingScope | null = scope; current; current = current.parent) {
		if (current.names?.has("require")) return false;
		if ((current.bindings & REQUIRE_BINDING) !== 0) return true;
	}
	return false;
}

/**
 * Follows the `require` functions of one source file to where they come from,
 * over the scopes of one walk with names ({@link collectScopedAstNodes}). An
 * identifier means what its declaration says: an import of `node:module`, or a
 * variable that its initialiser and every assignment agree on. A parameter, a
 * function declaration, or a variable that one write leaves unknown means
 * nothing, so a local function named `require` or `createRequire` is never
 * taken for Node's.
 *
 * It reads the source as written, which static discovery and the rewrite
 * follow, or as Bun runs it (`atRunTime`), which the escape analysis follows.
 * The two differ in a `require` that an ambient declaration or a type-only
 * import binds: as written it shadows the global, so a call through it is
 * nobody's to record or pin; Bun erases the declaration, so at run time it is
 * Bun's `require`.
 */
class RequireSources {
	readonly #bindings = new Map<BindingScope, Map<string, BindingSource>>();

	/** Record what a selected declaration or write ({@link isSpecifierAnalysisNode}) gives its bindings. */
	declare(node: StructuralAstNode, scope: BindingScope): void {
		// An ambient declaration or a type-only import binds no value.
		if (!declaresValue(node)) return;
		switch (node.type) {
			case "ImportDeclaration": {
				const source = asAstNode(node.source);
				if (source?.type !== "StringLiteral" || typeof source.value !== "string") return;
				const fromNodeModule = isNodeModuleSpecifier(source);
				for (const value of nodeArray(node, "specifiers") ?? []) {
					const specifier = asAstNode(value);
					const local = asAstNode(specifier?.local);
					if (!specifier || !declaresValue(specifier)) continue;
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
					const bindingScope = bindingScopeOf(scope, left.name);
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

	/** What `node`, evaluated in `scope`, is, as written or as Bun runs it (`atRunTime`); null when the analysis cannot tell. */
	of(node: StructuralAstNode | null, scope: BindingScope, atRunTime = false): RequireSource | null {
		switch (node?.type) {
			case "Identifier": {
				if (typeof node.name !== "string") return null;
				// As written, an ambient declaration or a type-only import of `require` shadows the global.
				if (!atRunTime && node.name === "require" && isErasedRequire(scope)) return null;
				const bindingScope = bindingScopeOf(scope, node.name);
				if (bindingScope) {
					const binding = this.#bindings.get(bindingScope)?.get(node.name);
					return binding ? this.#sourceOf(binding, atRunTime) : null;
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
					return isIdentifier(object, "module") && !bindingScopeOf(scope, "module") ? "require" : null;
				}
				// The default export of `node:module`, and its `Module`, are the module object.
				if (name === "default" || name === "Module") {
					return this.of(object, scope, atRunTime) === "module" ? "module" : null;
				}
				return name === "createRequire" && this.of(object, scope, atRunTime) === "module" ? "createRequire" : null;
			}
			case "CallExpression":
			case "OptionalCallExpression": {
				const { invoked, argument } = invokedWith(node);
				// `process.getBuiltinModule("node:module")`
				if (
					isUncomputedMember(invoked, "process", "getBuiltinModule") &&
					!bindingScopeOf(scope, "process") &&
					isNodeModuleSpecifier(argument)
				) {
					return "module";
				}
				const callee = this.of(invoked, scope, atRunTime);
				if (callee === "createRequire") {
					return this.isOwnBase(argument, scope, atRunTime) ? "require" : "foreignRequire";
				}
				return (callee === "require" || callee === "foreignRequire") && isNodeModuleSpecifier(argument)
					? "module"
					: null;
			}
			case "AwaitExpression": {
				// `await import("node:module")`
				const argument = asAstNode(node.argument);
				const specifier = argument?.type === "ImportExpression" ? asAstNode(argument.source) : null;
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
	isOwnBase(node: StructuralAstNode | null, scope: BindingScope, atRunTime = false): boolean {
		return this.of(callArgumentOrSelf(node), scope, atRunTime) === "location";
	}

	/**
	 * The names that can hold a `require` function, `node:module`'s
	 * `createRequire` or `node:module` itself as Bun runs the source: the
	 * global `require`, and each binding the analysis follows to one.
	 */
	followedNames(): Set<string> {
		const names = new Set(["require"]);
		for (const scopeBindings of this.#bindings.values()) {
			for (const [name, binding] of scopeBindings) {
				const source = this.#sourceOf(binding, true);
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
		const bindingScope = bindingScopeOf(scope, node.name);
		return bindingScope ? this.#bindings.get(bindingScope)?.get(node.name)?.importedFrom : undefined;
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
			const bindingScope = bindingScopeOf(scope, name);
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

	#sourceOf(binding: BindingSource, atRunTime: boolean): RequireSource | null {
		if (binding.imported) return binding.imported;
		if (!binding.declared || binding.opaque || binding.writes.length === 0) return null;
		const memo = atRunTime ? "resolvedAtRunTime" : "resolved";
		const resolved = binding[memo];
		if (resolved !== undefined) return resolved;
		// A write that leads back to this binding reads it as unknown.
		binding[memo] = null;
		let agreed = this.#written(binding.writes[0], atRunTime);
		for (let index = 1; agreed !== null && index < binding.writes.length; index++) {
			if (this.#written(binding.writes[index], atRunTime) !== agreed) agreed = null;
		}
		binding[memo] = agreed;
		return agreed;
	}

	#written({ value, scope, member }: BindingWrite, atRunTime: boolean): RequireSource | null {
		const source = this.of(value, scope, atRunTime);
		if (member) return source === "module" ? "createRequire" : null;
		if (source) return source;
		// A variable holds the location when its value is the location, or one
		// call over the location itself, not over another variable: a chain of
		// variables never stretches the one call that {@link isOwnBase} allows.
		const location = callArgumentOrSelf(value);
		const isLocation =
			location?.type === "Identifier"
				? location.name === "__filename" && !bindingScopeOf(scope, "__filename")
				: this.of(location, scope, atRunTime) === "location";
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

/** An import specifier that can name a graph file: relative, `#imports`, or a package the host does not serve. */
function isGraphFileSpecifier(specifier: string): boolean {
	return (
		(specifier.startsWith(".") || specifier.startsWith("#") || isBareExtensionDependencySpecifier(specifier)) &&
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
	/** The module declares a top-level `require` value of its own, which Bun keeps: an ambient declaration or a type-only import declares none. */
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
 * and whether one of its `require` functions leaves the analysis. `nodes`
 * come from one walk with names and hold every node that
 * {@link isSpecifierAnalysisNode} selects.
 */
function collectExtensionSpecifierReferences(nodes: readonly ScopedAstNode[]): ExtensionSourceReferences {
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
	const record = (kind: ExtensionSpecifierReference["kind"], literal: unknown): boolean => {
		const node = asAstNode(literal);
		if (
			node?.type === "StringLiteral" &&
			typeof node.value === "string" &&
			typeof node.start === "number" &&
			typeof node.end === "number"
		) {
			references.push({ kind, specifier: node.value, start: node.start, end: node.end });
			return true;
		}
		return false;
	};
	const requireSources = new RequireSources();
	for (const { node, scope } of nodes) requireSources.declare(node, scope);
	for (const { node, scope } of nodes) {
		switch (node.type) {
			case "ExportNamedDeclaration": {
				record("import", node.source);
				const from = asAstNode(node.source);
				if (isNodeModuleSpecifier(from)) leavesNodeModule = true;
				if (from?.type === "StringLiteral" && typeof from.value === "string") {
					// `export { imported as name } from "source"`; `export * as name from` names its own.
					for (const value of nodeArray(node, "specifiers") ?? []) {
						const specifier = asAstNode(value);
						const name = moduleExportName(asAstNode(specifier?.exported));
						const imported = moduleExportName(asAstNode(specifier?.local));
						if (name === null) continue;
						if (specifier?.type === "ExportSpecifier" && imported !== null && isGraphFileSpecifier(from.value)) {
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
				record("import", node.source);
				const from = asAstNode(node.source);
				if (isNodeModuleSpecifier(from)) leavesNodeModule = true;
				const name = moduleExportName(asAstNode(node.exported));
				if (name !== null) {
					localExports.push(name);
				} else if (
					from?.type === "StringLiteral" &&
					typeof from.value === "string" &&
					isGraphFileSpecifier(from.value)
				) {
					starReexports.push(from.value);
				}
				break;
			}
			case "Program":
				declaresRequire = scope.names?.has("require") === true;
				break;
			case "ImportDeclaration":
				record("import", node.source);
				break;
			case "ImportExpression":
				record("import", node.source);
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
	const followedNames = requireSources.followedNames();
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
				if (typeof node.name !== "string") continue;
				// The CommonJS wrapper's `module`, and its `arguments` outside every
				// function but arrows, carry its `require`.
				const isHolder =
					(node.name === "module" || (node.name === "arguments" && argumentsScopeOf(scope).parent === null)) &&
					!bindingScopeOf(scope, node.name);
				if ((!isHolder && !followedNames.has(node.name)) || !isValueReference(scoped)) continue;
				if (isHolder) {
					if (!isOnlyInspected(parent, parentKey)) escapesRequire = true;
					continue;
				}
				break;
			}
			case "MemberExpression":
			case "OptionalMemberExpression":
				// A script's walk also selects every other member, for its CommonJS syntax.
				if (!isSpecifierAnalysisNode(node)) continue;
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
		// As Bun runs the module: an ambient declaration or a type-only import of
		// `require` is erased, so a use of that `require` is a use of Bun's.
		const source = requireSources.of(node, scope, true);
		if (source === null || source === "location") continue;
		if (recordedCallees.has(node) || isOnlyInspected(parent, parentKey)) continue;
		// A value written to a variable that the analysis follows, whose own uses it reads.
		const followedTarget =
			parent?.type === "VariableDeclarator" && parentKey === "init"
				? asAstNode(parent.id)
				: parent?.type === "AssignmentExpression" && parentKey === "right" && parent.operator === "="
					? asAstNode(parent.left)
					: null;
		if (followedTarget && requireSources.of(followedTarget, scope, true) === source) continue;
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

// A negative test only, not a JS parser: every dependency syntax we rewrite
// contains one of these strings (or a Unicode escape in a require identifier).
// False positives, including occurrences in comments, take the normal AST path.
const POSSIBLE_EXTENSION_REFERENCE = /import|from|require|@jsxImportSource|\\u/;

const JSX_IMPORT_SOURCE_PRAGMA = /@jsxImportSource\s+(\S+)/g;

/**
 * Collect the `@jsxImportSource` pragmas Bun reads when transpiling JSX. Bun honors them in any
 * comment, so every match is recorded; the runtime import it injects from them never passes
 * through the specifier rewrite in {@link rewriteLegacyExtensionSource}.
 */
function collectJsxImportSourcePragmas(ast: ParseResult): JsxImportSourcePragma[] {
	const pragmas: JsxImportSourcePragma[] = [];
	for (const comment of ast.comments ?? []) {
		if (typeof comment.start !== "number") continue;
		// Both `//` and `/*` open the comment two characters before its value.
		const valueStart = comment.start + 2;
		for (const match of comment.value.matchAll(JSX_IMPORT_SOURCE_PRAGMA)) {
			const specifier = match[1];
			const start = valueStart + match.index + match[0].length - specifier.length;
			pragmas.push({ specifier, start, end: start + specifier.length });
		}
	}
	return pragmas;
}

const EXTENSION_PARSE_CACHE_SCHEMA_VERSION = 4;
// Part of every cache key: a change to what the analysis records for the same
// source, a field or what one means, moves it, so an analysis cached under an
// earlier rule is never read back. Unlike the schema version, it keeps the table,
// its columns and the rows that other omp versions sharing the cache still read
// under their own keys. The `references` column stores every field of
// {@link ExtensionSourceReferences}.
// Revision 1 records `createRequire` calls bound to the module itself, and their
// `#imports` targets (keys before it had no revision). Revision 2 records the
// calls through a stored `createRequire`, only factories imported from
// `node:module`, its `createRequire` and `node:module` values and
// `import.meta.require` reads, its exports and imported calls, and whether a
// `require` of the module leaves the analysis. Revision 3 records no reference
// for a call through a `createRequire` of another base, only each legacy host
// package such a call names (`hostRequires`), and marks each `createRequire`
// call whose base is another file. Revision 4 counts a direct `eval` as a
// `require` of the module that leaves the analysis (`escapesRequire`).
const EXTENSION_SOURCE_ANALYSIS_REVISION = 4;
const CREATE_EXTENSION_PARSE_CACHE_TABLE =
	"CREATE TABLE IF NOT EXISTS extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, [references] TEXT NOT NULL, jsx_import_sources TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL)";
const EXTENSION_PARSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const EXTENSION_PARSE_CACHE_MAX_ENTRIES = 10_000;

interface ExtensionSourceAnalysis extends ExtensionSourceReferences {
	readonly sourceType: "script" | "module";
	readonly jsxImportSources: readonly JsxImportSourcePragma[];
	/** Script source with an unshadowed `require(...)`, `exports`, or `module.exports` use. Always false for modules. */
	readonly hasCommonJsSyntax: boolean;
}

interface ExtensionParseCacheRow {
	source_type: "script" | "module";
	references: string;
	jsx_import_sources: string;
	commonjs_syntax: number;
}

let extensionParseCacheDb: Database | null | undefined;
const extensionSourceAnalysisCache = new Map<string, ExtensionSourceAnalysis>();

function extensionParseCacheKey(source: string, importerPath: string): string {
	return `${EXTENSION_PARSE_CACHE_SCHEMA_VERSION}:${EXTENSION_SOURCE_ANALYSIS_REVISION}:${path.extname(importerPath).toLowerCase()}:${Bun.hash(source).toString(16)}`;
}

/**
 * Close the process-wide parse cache so the next load reopens it under the then-current home. Tests
 * that point the home at a temp dir need this on Windows, where an open database blocks removing it.
 */
export function closeExtensionParseCacheForTests(): void {
	extensionParseCacheDb?.close();
	extensionParseCacheDb = undefined;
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
		const db = new Database(cachePath, { create: true });
		// Install the busy handler BEFORE any lock-taking statement (incl.
		// `PRAGMA journal_mode=WAL`, which takes an exclusive lock during WAL
		// recovery). See #2421. WAL + synchronous=NORMAL avoids the per-entry
		// journal create/delete + fsync churn that serialized this cache behind
		// concurrent omp startups and blocked the event loop for ~20s (#9549).
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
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
		const jsxImportSources = JSON.parse(row.jsx_import_sources) as unknown;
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
		const isNameList = (value: unknown): value is string[] =>
			Array.isArray(value) && value.every(name => typeof name === "string");
		if (
			!Array.isArray(references) ||
			!references.every(
				reference => isSourceSpan(reference) && (reference.kind === "import" || reference.kind === "require"),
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
			!isNameList(exportedRequires) ||
			!Array.isArray(reexports) ||
			!reexports.every(
				reexport =>
					isRecord(reexport) &&
					typeof reexport.name === "string" &&
					typeof reexport.source === "string" &&
					typeof reexport.imported === "string",
			) ||
			!isNameList(starReexports) ||
			!isNameList(localExports) ||
			!Array.isArray(importedCalls) ||
			!importedCalls.every(
				call =>
					isSpan(call) &&
					typeof call.source === "string" &&
					typeof call.name === "string" &&
					typeof call.specifier === "string",
			) ||
			!isNameList(hostRequires) ||
			typeof declaresRequire !== "boolean" ||
			typeof escapesRequire !== "boolean" ||
			!Array.isArray(jsxImportSources) ||
			!jsxImportSources.every(isSourceSpan)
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
			jsxImportSources: jsxImportSources as JsxImportSourcePragma[],
			hasCommonJsSyntax: row.commonjs_syntax === 1,
		};
	} catch {
		return null;
	}
}

function isSourceSpan(value: unknown): value is JsxImportSourcePragma & Record<string, unknown> {
	return (
		isRecord(value) &&
		typeof value.specifier === "string" &&
		typeof value.start === "number" &&
		typeof value.end === "number"
	);
}

function writeExtensionSourceAnalysis(cacheKey: string, analysis: ExtensionSourceAnalysis): void {
	void Promise.resolve()
		.then(() => {
			const db = getExtensionParseCacheDb();
			if (!db) return;
			db.run(
				"INSERT OR REPLACE INTO extension_parse_cache (cache_key, source_type, [references], jsx_import_sources, commonjs_syntax) VALUES (?, ?, ?, ?, ?)",
				[
					cacheKey,
					analysis.sourceType,
					// The `references` column holds every recorded list of the analysis.
					JSON.stringify({
						references: analysis.references,
						createRequireCallees: analysis.createRequireCallees,
						factoryValues: analysis.factoryValues,
						importMetaRequires: analysis.importMetaRequires,
						exportedRequires: analysis.exportedRequires,
						reexports: analysis.reexports,
						starReexports: analysis.starReexports,
						localExports: analysis.localExports,
						importedCalls: analysis.importedCalls,
						hostRequires: analysis.hostRequires,
						declaresRequire: analysis.declaresRequire,
						escapesRequire: analysis.escapesRequire,
					}),
					JSON.stringify(analysis.jsxImportSources),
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
				"SELECT source_type, [references], jsx_import_sources, commonjs_syntax FROM extension_parse_cache WHERE cache_key = ?",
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
	const nodes = collectScopedAstNodes(
		ast,
		node => isSpecifierAnalysisNode(node) || (sourceType === "script" && node.type === "MemberExpression"),
		true,
	);
	const analysis: ExtensionSourceAnalysis = {
		sourceType,
		...collectExtensionSpecifierReferences(nodes),
		jsxImportSources: collectJsxImportSourcePragmas(ast),
		hasCommonJsSyntax:
			sourceType === "script" &&
			nodes.some(({ node, scope }) => {
				if (isGlobalRequireCall(node, scope)) return true;
				if (node.type !== "MemberExpression") return false;
				return isUnshadowedExportsTarget(node, scope) || isUnshadowedExportsTarget(asAstNode(node.object), scope);
			}),
	};
	extensionSourceAnalysisCache.set(cacheKey, analysis);
	writeExtensionSourceAnalysis(cacheKey, analysis);
	return analysis;
}

function toSpecifierEdit(reference: ExtensionSpecifierReference & { readonly replacement: string }): SourceEdit {
	return { start: reference.start, end: reference.end, text: JSON.stringify(reference.replacement) };
}

/**
 * Apply `edits` to `source` from left to right. The edits at one position go
 * in this order: the closings of wrappers that end there, the innermost first;
 * the openings of those that start there, the outermost first; then the
 * replacement that starts there. A wrapper is two insertions, so each edit
 * inside its span applies as it would without the wrapper. A replacement holds
 * no other edit: each is a string literal, an `import.meta.require` member or
 * a `@jsxImportSource` pragma's value, and only a comment inside such a member
 * can hold an edit (a pragma's), which the member's replacement removes with
 * the comment.
 */
function applySourceEdits(source: string, edits: readonly SourceEdit[]): string {
	// 0: a wrapper's closing, 1: a wrapper's opening, 2: a replacement.
	const side = (edit: SourceEdit): number => (!edit.around ? 2 : edit.around.start === edit.start ? 1 : 0);
	const ordered = [...edits].sort((left, right) => {
		const order = left.start - right.start || side(left) - side(right);
		if (order !== 0 || !left.around || !right.around) return order;
		// Two openings: the outermost (latest end) first; two closings: the innermost (latest start) first.
		return left.around.start === left.start
			? right.around.end - left.around.end
			: right.around.start - left.around.start;
	});
	let rewritten = "";
	let copied = 0;
	for (const edit of ordered) {
		// Text a replacement already took.
		if (edit.start < copied) continue;
		rewritten += source.slice(copied, edit.start) + edit.text;
		copied = edit.end;
	}
	return rewritten + source.slice(copied);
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
function resolveBundledVirtualSpecifier(specifier: string): BundledVirtualResolveResult {
	const registryKey = specifier.startsWith(BUNDLED_VIRTUAL_SCHEME)
		? specifier.slice(BUNDLED_VIRTUAL_SCHEME.length)
		: specifier;
	if (!registryKey) {
		throw new Error("omp:legacy-pi-shim: bundled virtual specifier has no registry key");
	}
	return { path: registryKey, namespace: BUNDLED_VIRTUAL_NAMESPACE };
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
	"omptype",
] as const;

/**
 * Upstream pi-tui under a foreign scope: its component API is gone (`@oh-my-pi/pi-tui` is the
 * reactive rewrite), so an extension importing it cannot load. {@link assertNoPiTuiImport} names
 * the replacement instead of aliasing the import onto a package with another API.
 */
const PI_TUI_SPECIFIER = new RegExp(
	`^@(?:${PI_SCOPE_ALIASES.filter(scope => scope !== "oh-my-pi").join("|")})/pi-tui(?:/.*)?$`,
);

/** Docs section describing the pi-tui → pi-tui migration. */
export const PI_TUI_MIGRATION_DOC = "docs/extensions.md#migrating-from-pi-tui";

/**
 * An extension module imports upstream pi-tui, or an `@oh-my-pi/pi-tui` subpath of the old API the
 * host package no longer provides, either way an API omp no longer has.
 */
export class PiTuiImportError extends Error {
	constructor(
		readonly specifier: string,
		readonly importerPath: string,
	) {
		super(
			`${importerPath} imports "${specifier}", which omp no longer provides: its component API was ` +
				`replaced by the reactive @oh-my-pi/pi-tui. Return pi-tui nodes (JSX from "@oh-my-pi/pi-tui") or a { render(width): string[] } ` +
				`rows object from renderers, ctx.ui.custom and ctx.ui.setWidget; replace ctx.ui.setEditorComponent ` +
				`with the ctx.ui.composer hooks; import Theme types from "@oh-my-pi/pi-coding-agent". ` +
				`See ${PI_TUI_MIGRATION_DOC}.`,
		);
		this.name = "PiTuiImportError";
	}
}

/** Throw {@link PiTuiImportError} when `specifier` names upstream pi-tui. */
function assertNoPiTuiImport(specifier: string, importerPath: string): void {
	if (PI_TUI_SPECIFIER.test(specifier)) throw new PiTuiImportError(specifier, importerPath);
}

const HOST_PI_TUI_SUBPATH_PREFIX = `${CANONICAL_PI_SCOPE}/pi-tui/`;

/**
 * Throw {@link PiTuiImportError} when the host failed to resolve `remappedSpecifier`, an
 * `@oh-my-pi/pi-tui` subpath. Falling through to the extension's own resolution would load an
 * alternate (old-API) pi-tui copy or surface a raw resolver error naming an unrelated package.
 */
function assertHostPiTuiSubpathResolved(remappedSpecifier: string, specifier: string, importerPath: string): void {
	if (remappedSpecifier.startsWith(HOST_PI_TUI_SUBPATH_PREFIX)) throw new PiTuiImportError(specifier, importerPath);
}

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
	// Helpers the old pi-tui carried that are no part of the UI: they kept their exports and moved.
	["pi-tui/thinking", "pi-coding-agent/thinking/levels"],
	["pi-tui/fuzzy", "pi-coding-agent/utils/fuzzy"],
	["pi-tui/lang-from-path", "pi-coding-agent/utils/lang-from-path"],
	["pi-tui/ttyid", "pi-coding-agent/utils/ttyid"],
	["pi-tui/vim", "pi-coding-agent/ui/composer/vim"],
	["pi-tui/loop-sampler", "pi-tui/diag/loop-sampler"],
	["pi-tui/loop-watchdog", "pi-tui/diag/loop-watchdog"],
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

// Package-root overrides. Shim entries (`pi-ai`, `pi-coding-agent`)
// always replace the canonical surface so legacy helpers stay reachable. The
// other bundled host packages (`pi-agent-core`, `pi-natives`, `pi-tui`, `pi-utils`) are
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
	/** The load the rewrite serves, which owns the module's `require` ({@link bindModuleRequire}). */
	readonly load?: string;
}

const UNTAGGED_SPECIFIERS: GraphSpecifierTags = { relative: null, resolved: () => null };

/**
 * What a rewrite binds: the module's imports of `node:module`, its
 * `createRequire` calls, and its `createRequire` and `node:module` values.
 */
type FactoryBindings = Pick<ExtensionSourceAnalysis, "references" | "createRequireCallees" | "factoryValues">;

/**
 * Bind the module's `node:module` and its `createRequire` to the load whose
 * tag the module carries, so that a graph file that a `require` made from
 * them reaches gets that load's record: each import, re-export or `import()`
 * of `node:module` takes the load's `node:module` ({@link nodeModuleSource}),
 * and each `createRequire` call, whatever its base, and each `createRequire`
 * or `node:module` value that leaves the module's own calls goes through
 * {@link bindGraphCreateRequire} or {@link bindNodeModule}. Each such wrapper
 * is an insertion before its span and one after it, so an edit inside the span
 * (an `import.meta.require` read, a `node:module` specifier) applies within it
 * ({@link applySourceEdits}). An untagged module belongs to no one load, so
 * its `node:module` and its values stay native, and only each `createRequire`
 * call of another base is wrapped, with no tag: the `require` it returns
 * resolves from that base as the loader resolves, where native resolution
 * fails inside a compiled omp (#7728), and reaches no load's records.
 */
function bindFactories(
	source: string,
	importerPath: string,
	{ references, createRequireCallees, factoryValues }: FactoryBindings,
	tag: string | null,
): SourceEdit[] {
	if (!tag) {
		return createRequireCallees
			.filter(callee => callee.foreignBase)
			.flatMap(around => [
				{ start: around.start, end: around.start, text: `globalThis.${BIND_CREATE_REQUIRE_GLOBAL}(`, around },
				{ start: around.end, end: around.end, text: ")", around },
			]);
	}
	const tagLiteral = JSON.stringify(tag);
	const edits: SourceEdit[] = [];
	for (const reference of references) {
		if (reference.kind === "import" && isNodeModuleName(reference.specifier)) {
			edits.push(toSpecifierEdit({ ...reference, replacement: nodeModuleSource(importerPath, tag) }));
		}
	}
	for (const around of createRequireCallees) {
		edits.push(
			{ start: around.start, end: around.start, text: `globalThis.${BIND_CREATE_REQUIRE_GLOBAL}(`, around },
			{ start: around.end, end: around.end, text: `, ${tagLiteral})`, around },
		);
	}
	for (const { start, end, factory, shorthand } of factoryValues) {
		const around = { start, end };
		const binder = factory === "createRequire" ? BIND_CREATE_REQUIRE_GLOBAL : BIND_NODE_MODULE_GLOBAL;
		// A shorthand property (`{ createRequire }`) keeps its key: the identifier the value is.
		const key = shorthand ? `${source.slice(start, end)}: ` : "";
		edits.push(
			{ start, end: start, text: `${key}(globalThis.${binder}(`, around },
			{ start: end, end, text: `, ${tagLiteral}))`, around },
		);
	}
	return edits;
}

/** The query of the load's `node:module` ({@link nodeModuleSource}). */
const NODE_MODULE_QUERY = "omp-node-module";

/**
 * The specifier by which a module of the load whose tag is `tag` imports
 * `node:module`: the module's own path with a query that a load-time hook
 * serves as the load's `node:module` ({@link serveNodeModuleSource}).
 */
function nodeModuleSource(importerPath: string, tag: string): string {
	return `${stripWindowsExtendedLengthPathPrefix(importerPath)}?${NODE_MODULE_QUERY}=${tag}`;
}

/**
 * The load's `node:module`, for the tag in `servedPath`: every native export,
 * with `createRequire`, `Module` and the default from the load's module object
 * ({@link loadNodeModule}).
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

/** Install the hook that serves each load's `node:module` ({@link serveNodeModuleSource}), once. */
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

/** The hoisted function by which a tagged ES module reaches its load's `require` ({@link bindModuleRequire}). */
const MODULE_REQUIRE_FORWARDER = "__ompLegacyPiRequire";

/**
 * Make Bun's `require` and `import.meta.require` of an ES module the load's.
 * In front of the module's first line (after a byte-order mark and a
 * hashbang), so no line moves, the rewrite declares a hoisted function that
 * forwards each call, with its `this` and arguments, to the load's `require`
 * ({@link loadBoundRequire}), built on the first call and kept; and, for a
 * module with no top-level `require` of its own, a hoisted `require` that
 * forwards to it. Being hoisted, both answer a call that comes before the
 * module's body runs, as a function of the module that another module of an
 * import cycle calls does. A statement then builds the load's `require`, if no
 * call has, gives the forwarders its `resolve`, `cache`, `extensions` and
 * `main`, and sets `import.meta.require` to the forwarder. Each read of the
 * module's own `import.meta.require` takes the forwarder too, so it is the
 * load's before the body runs. Every call keeps its text, and a file of the
 * load's graph that any call reaches, whatever its form or specifier, gets the
 * load's record; a nested `require` shadows the module's as any binding does.
 */
function bindModuleRequire(
	source: string,
	modulePath: string,
	tag: string,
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
		// Opens around the whole module, so it stands before every wrapper that opens where it does.
		{ start: at, end: at, text: `${lineBreak}${statement} `, around: { start: at, end: Number.POSITIVE_INFINITY } },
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
 * on a same-process reload: on relative graph specifiers (`.`, `..`, `./`, `../`)
 * and on resolved package `#alias/*` imports, extension-local bare deps and
 * pinned `require()` targets. A load's rewrite ({@link LegacyPiLoad}) tags a
 * resolved target only when the load tags that file, so every importer of one
 * file in one load writes the same specifier, while files that no import tags
 * (the transitive ESM imports of third-party dependencies) keep a query-free
 * path for Bun's runtime `node_modules` resolution. Host package rewrites
 * (legacy `@(scope)/pi-*`, TypeBox shim) always emit `file://` URLs because they
 * resolve to in-process host code that never changes between reloads. A tagged
 * rewrite also binds the module's `createRequire` calls and values to its load,
 * and an untagged one its `createRequire` calls of another base to no load
 * ({@link bindFactories}); a load's rewrite binds the module's `require`
 * ({@link bindModuleRequire}).
 *
 * Synchronous, so that an `onLoad` callback serves every graph module at once
 * (Bun refuses to `require()` a module an asynchronous callback served). The
 * bundled-mode override map must be complete first
 * ({@link ensureLegacyPiOverridesReady}), as it is once a load has started.
 */
function rewriteLegacyExtensionSource(
	source: string,
	importerPath: string,
	tags: GraphSpecifierTags = UNTAGGED_SPECIFIERS,
	/** The walk that read `source` for `importerPath`, whose memo holds the files it reaches. */
	sources?: ExtensionGraphSources,
): string {
	if (sources?.isPlainLeafEntry(importerPath, source)) return source;
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const replacements: Array<ExtensionSpecifierReference & { replacement: string }> = [];
	for (const reference of analysis.references) {
		assertNoPiTuiImport(reference.specifier, importerPath);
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
				assertHostPiTuiSubpathResolved(remappedSpecifier, specifier, importerPath);
			}
		}
		if (!replacement && TYPEBOX_SHIM_PATH && (specifier === "typebox" || specifier === "@sinclair/typebox")) {
			replacement = toImportSpecifier(TYPEBOX_SHIM_PATH);
		}
		if (!replacement && specifier.startsWith("#")) {
			const resolved = packageImportPath(specifier, resolvePackageImportSpecifier(specifier, importerPath));
			if (resolved) replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved));
		}
		if (!replacement && isBareExtensionDependencySpecifier(specifier)) {
			const resolved = resolveExtensionBareDependency(specifier, importerPath);
			if (resolved) replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved));
		}
		if (!replacement && tags.relative && RELATIVE_SPECIFIER.test(specifier) && !specifier.includes("?")) {
			if (specifier === "." || specifier === "..") {
				// A directory's index: pin the file it resolves to, which the load
				// tags as it tags every other import of that file.
				try {
					const resolved = resolveRelativeImportSource(specifier, importerPath, sources);
					if (resolved) replacement = toGraphImportSpecifier(resolved, tags.resolved("import", resolved));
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
	// import-rewritten text: the rewrite embeds the load's `?mtime=` tag, which
	// changes on every same-process reload and would force a Babel reparse.
	// Import and require references never overlap, so one pass applies both.
	replacements.push(...pinSpecifiers(resolveExtensionSpecifierTargets(analysis, importerPath, false, sources), tags));
	return applySourceEdits(source, [
		...replacements.map(toSpecifierEdit),
		...jsxImportSourceEdits(analysis.jsxImportSources),
		...bindFactories(source, importerPath, analysis, tags.relative),
		...(tags.load ? bindModuleRequire(source, importerPath, tags.load, analysis) : []),
	]);
}

/**
 * Point `@jsxImportSource` pragmas naming a host package at its bundled module. Bun appends
 * `/jsx-runtime` (or `/jsx-dev-runtime`) to the pragma value and imports the result while it
 * transpiles, after this rewrite, and compiled binaries fire no resolve hook for that import.
 * A bundled virtual specifier keeps resolving with the suffix appended; source mode needs no
 * edit because `installLegacyPiSpecifierShim()` still resolves the injected import there.
 */
function jsxImportSourceEdits(pragmas: readonly JsxImportSourcePragma[]): SourceEdit[] {
	const edits: SourceEdit[] = [];
	for (const pragma of pragmas) {
		const remappedSpecifier = remapLegacyPiSpecifier(pragma.specifier);
		const host = remappedSpecifier ? legacyPiPackageRootOverrides[remappedSpecifier] : undefined;
		if (host && isBundledVirtualSpecifier(host)) {
			edits.push({ start: pragma.start, end: pragma.end, text: host });
		}
	}
	return edits;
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

function pathExists(p: string): boolean {
	try {
		fs.statSync(p);
		return true;
	} catch {
		return false;
	}
}

function hasSourceModuleExtension(p: string): boolean {
	const ext = path.extname(p).toLowerCase();
	return (SOURCE_MODULE_EXTENSIONS as readonly string[]).includes(ext);
}

function resolveSourceModuleFile(basePath: string, preferDirectoryMain = false): string | null {
	try {
		const stats = fs.statSync(basePath);
		if (stats.isFile()) {
			// Non-source files (JSON, WASM, text assets, etc.) bypass the on-load
			// rewrite hook so Bun's native loaders handle them; our hook would
			// otherwise pass them through `getLoader()` which falls back to `js`.
			return hasSourceModuleExtension(basePath) ? realpathOrSelf(basePath) : null;
		}
		if (stats.isDirectory()) {
			if (preferDirectoryMain) {
				const manifest = readPackageManifest(basePath);
				if (typeof manifest?.main === "string") {
					const main = resolveSourceModuleFile(path.resolve(basePath, manifest.main));
					if (main) return main;
				}
			}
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

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
	return relativePathWithinNormalizedRoot(rootPath, candidatePath) !== null;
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
	if (!isPathInsideRoot(path.resolve(packageRoot), candidate) || !pathExists(candidate)) {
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
		if (pathExists(path.join(dir, "package.json"))) {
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
		if (pathExists(path.join(candidate, "package.json"))) {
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
	if (!pathExists(path.join(dir, "package.json"))) {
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
 * Per-walk memo of source text, analysis, and relative import/require resolution.
 * Every edge into a module asks for its CommonJS verdict, and every extensionless
 * `require("./x")` probes up to nine paths; without this each edge repeated the
 * reads, hashes, and stats. Scoped to a single walk so reloads still see edits.
 * The walk reads each file once (`read`); a synchronous rewrite during the load
 * analyses each other file it follows from the text the walk read (`readSync`,
 * `analyzeSync`) instead of reading it again. It also keeps what the walk asks
 * of a file more than once: where an export of a `require` leads
 * ({@link requireExportOrigin}), and the CommonJS `require()` targets that the
 * ownership probe walks ({@link commonJsFilesReachingGraph}).
 */
class ExtensionGraphSources {
	readonly #reads = new Map<string, Promise<string>>();
	readonly #texts = new Map<string, string>();
	readonly #analyses = new Map<string, Promise<ExtensionSourceAnalysis>>();
	readonly #relativeRequires = new Map<string, string | null>();
	readonly #relativeImports = new Map<string, string>();
	readonly #requireExportOrigins = new Map<string, RequireExportOrigin | null>();
	readonly #requireTargets = new Map<string, Promise<readonly string[]>>();
	readonly #commonJsVerdicts = new Map<string, Promise<boolean>>();

	constructor(readonly plainEntry?: string) {}

	// Only the entry is necessarily compiled now. Helpers may be lazy, and
	// tagged reloads must still walk and validate the full edited graph.
	isPlainLeafEntry(modulePath: string, source: string): boolean {
		return this.plainEntry === modulePath && !POSSIBLE_EXTENSION_REFERENCE.test(source);
	}

	resolveRelativeImport(specifier: string, dir: string): string {
		const key = `${dir}\0${specifier}`;
		let resolved = this.#relativeImports.get(key);
		if (resolved === undefined) {
			resolved = Bun.resolveSync(specifier, dir);
			this.#relativeImports.set(key, resolved);
		}
		return resolved;
	}

	resolveRelativeRequire(specifier: string, importerPath: string): string | null {
		const key = path.resolve(path.dirname(importerPath), specifier);
		const cached = this.#relativeRequires.get(key);
		if (cached !== undefined) return cached;
		const resolved = resolveSourceModuleFile(key, true);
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

	const packageRoot = findPackageRoot(modulePath);
	const manifest = packageRoot ? readPackageManifest(packageRoot) : null;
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

/** The installed package a bare specifier names, as seen from `importerPath`: its root, manifest and subpath. */
function findNodePackage(
	specifier: string,
	importerPath: string,
): { packageRoot: string; manifest: Record<string, unknown>; subpath: string | null } | null {
	const parsed = splitBarePackageSpecifier(specifier);
	if (!parsed) return null;
	const packageRoot = findNodePackageRoot(parsed.name, importerPath);
	if (!packageRoot) return null;
	const manifest = readPackageManifest(packageRoot);
	if (!manifest) return null;
	return { packageRoot, manifest, subpath: parsed.subpath };
}

function resolveNodePackageDependency(specifier: string, importerPath: string): string | null {
	const found = findNodePackage(specifier, importerPath);
	if (!found) return null;
	const { packageRoot, manifest, subpath } = found;
	return Object.hasOwn(manifest, "exports")
		? resolveNodePackageExport(packageRoot, subpath, manifest)
		: resolveNodePackageFallback(packageRoot, subpath, manifest);
}

function resolveNodePackageRequire(specifier: string, importerPath: string): string | null {
	const found = findNodePackage(specifier, importerPath);
	if (!found) return null;
	const { packageRoot, manifest, subpath } = found;

	if (Object.hasOwn(manifest, "exports")) {
		return resolveNodePackageExport(packageRoot, subpath, manifest, SUPPORTED_PACKAGE_REQUIRE_CONDITIONS);
	}
	if (subpath) {
		return resolvePackageSourceTarget(packageRoot, path.join(packageRoot, subpath));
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
		return packageResolved;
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
	if (specifier.startsWith(".")) {
		return sources
			? sources.resolveRelativeRequire(specifier, importerPath)
			: resolveSourceModuleFile(path.resolve(path.dirname(importerPath), specifier), true);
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
			assertHostPiTuiSubpathResolved(remappedSpecifier, specifier, importerPath);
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

/** The realpath of the source module a relative import resolves to; null for any other file (JSON, assets). */
function resolveRelativeImportSource(
	specifier: string,
	importerPath: string,
	sources?: ExtensionGraphSources,
): string | null {
	const dir = path.dirname(importerPath);
	const candidate = sources ? sources.resolveRelativeImport(specifier, dir) : Bun.resolveSync(specifier, dir);
	return hasSourceModuleExtension(candidate) ? realpathOrSelf(candidate) : null;
}

/** A specifier reference of a module, with the file its specifier resolves from when that is another one. */
interface BasedSpecifierReference extends ExtensionSpecifierReference {
	/** The file whose own `require` the call goes through ({@link resolveImportedRequires}). */
	readonly base?: string;
	/** The files that re-export that `require` on the way from the import to `base`. */
	readonly via?: readonly string[];
}

/** The source file that an import of `importerPath` resolves to, as the graph's imports resolve. */
function resolveGraphImport(specifier: string, importerPath: string, sources?: ExtensionGraphSources): string | null {
	if (specifier.startsWith(".")) {
		return resolveRelativeImportSource(specifier, importerPath, sources);
	}
	if (specifier.startsWith("#")) {
		return packageImportPath(specifier, resolvePackageImportSpecifier(specifier, importerPath));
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
			target = resolveGraphImport(source, exporterPath, sources);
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
				const exporter = resolveGraphImport(source, importerPath, sources);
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
 * function: relative, `#imports` and bare `require()` calls, including those
 * through another graph file's `require`, and, for graph-owned CommonJS
 * sources, import specifiers.
 */
function resolveExtensionSpecifierTargets(
	analysis: Pick<ExtensionSourceAnalysis, "references" | "importedCalls">,
	importerPath: string,
	rewriteImports: boolean,
	sources?: ExtensionGraphSources,
): ResolvedSpecifierReference[] {
	const resolvedReferences: ResolvedSpecifierReference[] = [];
	for (const reference of referencesWithImportedRequires(analysis, importerPath, sources)) {
		let resolved: string | null = null;
		if (reference.kind === "require") {
			resolved = resolveExtensionCommonJsRequire(reference.specifier, reference.base ?? importerPath, sources);
		} else if (rewriteImports) {
			resolved = resolveGraphImport(reference.specifier, importerPath, sources);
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
 * `tags` tags it, and bind its `node:module` and `createRequire` to the load.
 */
function pinGraphCommonJsSource(
	source: string,
	modulePath: string,
	references: readonly ResolvedSpecifierReference[],
	bindings: FactoryBindings,
	tags: GraphSpecifierTags,
): PinnedCommonJsSource {
	const replacements = pinSpecifiers(references, tags);
	return {
		source: applySourceEdits(source, [
			...replacements.map(toSpecifierEdit),
			...bindFactories(source, modulePath, bindings, tags.relative),
		]),
		specifierTargets: new Map(replacements.map(reference => [specifierTargetKey(reference), reference.replacement])),
	};
}

/**
 * Rebuild a CommonJS definition from disk for `context`, from the targets its
 * load pinned; `tag` is that load's, which binds its `node:module` and
 * `createRequire`.
 */
function rewriteExtensionSpecifiersFromCache(
	source: string,
	importerPath: string,
	context: CommonJsContext,
	tag: string | null,
): string {
	const analysis = getExtensionSourceAnalysis(source, importerPath);
	const resolvedSpecifierTargets = context.specifierTargets.get(importerPath);
	const edits = bindFactories(source, importerPath, analysis, tag);
	if (resolvedSpecifierTargets) {
		for (const reference of analysis.references) {
			const replacement = resolvedSpecifierTargets.get(specifierTargetKey(reference));
			if (replacement) {
				edits.push(toSpecifierEdit({ ...reference, replacement }));
			}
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
async function moduleRequiresNativeAddon(sources: ExtensionGraphSources, modulePath: string): Promise<boolean> {
	const cached = nativeAddonRequireScanCache.get(modulePath);
	if (cached) return cached;

	const promise = moduleRequiresNativeAddonUncached(sources, modulePath);
	nativeAddonRequireScanCache.set(modulePath, promise);
	return promise;
}

async function moduleRequiresNativeAddonUncached(sources: ExtensionGraphSources, modulePath: string): Promise<boolean> {
	try {
		await sources.read(modulePath);
	} catch {
		return false;
	}
	for (const reference of (await sources.analyze(modulePath)).references) {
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
// the previous load. Each hook reads the state of the load whose tag the path
// it serves carries (`legacyPiLoads`).
const extensionGraphHookModules = new Map<string, Set<string>>();
const commonJsFallbackModulePaths = new Map<string, string>();
const COMMONJS_REQUIRE_GLOBAL = "__ompLegacyPiRequireGraphModule";
const BIND_CREATE_REQUIRE_GLOBAL = "__ompLegacyPiBindCreateRequire";
const LOAD_REQUIRE_GLOBAL = "__ompLegacyPiLoadRequire";
const BIND_NODE_MODULE_GLOBAL = "__ompLegacyPiBindNodeModule";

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
 * load's tagged files (`LegacyPiLoad.commonJs`), or the untagged ones
 * (`untaggedCommonJs`), one stable context for the process. A reach under a
 * load's tag, and a `require` of a load that tags the file, use that load's
 * context. A reach by the file's plain path (an untagged import, or a
 * `require()` that no load owns: host code, a native `require` of the path,
 * the bridge on `globalThis`) and every `require` that the loader builds for
 * code whose load does not tag the file use the untagged context. No other
 * reach takes a load's context, even while the load is in flight, so a file
 * that both contexts execute has two records, each evaluated once.
 * Definitions embed their load's tagged targets. An evaluation stays for the
 * life of the process: a load's, because a function of the load can require
 * the file at any later time; an untagged one, because the untagged import
 * records it backs and the untagged files that require it stay too, and Bun
 * evaluates none of them again, so evaluating the file again would give a
 * later `require()` another copy than theirs.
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

/**
 * For each untagged CommonJS module, the CommonJS files of the graph of the
 * walk that last prepared it ({@link ensureExtensionGraphHook}), which the
 * `require` of its untagged evaluation takes as its load's graph
 * ({@link graphRequireCall}): that record names no load, and every load that
 * reaches the module untagged shares it. The walk holds the module and every
 * file its literal `require()` calls reach; a `reload: false` load, whose
 * modules are all untagged, prepares each one from its own walk, so a target
 * that only another load's graph holds goes to the native `require`.
 */
const untaggedCommonJsGraphs = new Map<string, ReadonlySet<string>>();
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
 * Evaluate a graph-owned CommonJS module once per context: in the context of
 * `owner`, a load that tags the file, or with no owner in the untagged
 * context ({@link CommonJsContext}). Every reach of a file in one load (an
 * import's `onLoad`, a sibling's `require()`, any `require` the load owns)
 * gets the same context, so the file keeps one evaluation and one
 * `module.exports` per load. The bridge on `globalThis`, whose caller brings
 * only a path, passes no owner. The module's own `require` belongs to the
 * graph whose record it makes: the owner load's, or, for an untagged record,
 * the graph of the walk that prepared the module ({@link untaggedCommonJsGraphs}).
 */
function evaluateGraphCommonJs(modulePath: string, owner?: LegacyPiLoad): unknown {
	const context = owner?.commonJs ?? untaggedCommonJs;
	const cached = context.cache.get(modulePath);
	if (cached) {
		return cached.exports;
	}
	const graphCommonJs = owner ? owner.commonJsModules : untaggedCommonJsGraphs.get(modulePath);
	let definition = context.definitions.get(modulePath);
	if (!definition && graphCommonJs?.has(modulePath)) {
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
	const graphRequire: NodeJS.Require = Object.assign(graphRequireCall(nativeRequire, owner, graphCommonJs), {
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
 * A `require()` call for code of `load`, whose graph's CommonJS files are
 * `graphCommonJs`: the load's own, or, for code of an untagged CommonJS
 * record, those of the walk that prepared it ({@link untaggedCommonJsGraphs}).
 * The target is the file that `nativeRequire` resolves the specifier to; for
 * a `require` that a `createRequire` returned, whose base names `basePath`, it
 * is the file the loader's own resolver finds from that base, as for a pinned
 * `require()` ({@link resolveFromBase}): the file that native resolution from
 * that base selects, also where native resolution fails inside a compiled omp
 * (#7728). A CommonJS file of that graph goes to its evaluation in the load's
 * context when the load tags it, else in the untagged one, whose records the
 * untagged imports of the graph share, and never in another in-flight load's
 * ({@link evaluateGraphCommonJs}); a file the load tags to its tagged record
 * (whether or not the specifier was pinned), `node:module` to the module
 * whose `createRequire` is the load's ({@link loadNodeModule}), and every
 * other target, a file that only another load's graph holds included, to
 * `nativeRequire`: by the path the loader resolved, else as written. A
 * specifier that neither resolves goes to `nativeRequire` as written, for its
 * native error, or for a host package that the specifier hooks serve.
 */
function graphRequireCall(
	nativeRequire: NodeJS.Require,
	load: LegacyPiLoad | undefined,
	graphCommonJs: ReadonlySet<string> | undefined,
	basePath?: string,
) {
	return (specifier: string): unknown => {
		if (isBundledVirtualSpecifier(specifier)) return bundledCommonJsHostModule(specifier);
		if (load && isNodeModuleName(specifier)) {
			return loadNodeModule(nativeRequire(specifier), load);
		}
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
		if (graphCommonJs?.has(graphPath)) {
			return evaluateGraphCommonJs(graphPath, load?.taggedModules.has(graphPath) ? load : undefined);
		}
		if (load?.taggedModules.has(graphPath)) {
			return nativeRequire(toGraphRequireSpecifier(graphPath, load.tag));
		}
		return nativeRequire(loaderResolved ?? specifier);
	};
}

// The `node:module` object of each load ({@link loadNodeModule}).
const loadNodeModules = new WeakMap<LegacyPiLoad, object>();

/**
 * The `node:module` object of `load` in place of the native one, which
 * `require("node:module")`, `require("module")` and the default import all
 * give: a Proxy whose `createRequire` makes `require` functions of the load,
 * whatever their base ({@link bindGraphCreateRequire}), and whose
 * self-reference `Module` is the Proxy too, so that a graph file's
 * `createRequire` is the load's however the file reaches it. Every other
 * member is the native one. Any other value comes back as it is: an ES
 * namespace of `node:module` in a tagged file is already the load's
 * ({@link nodeModuleSource}).
 */
function loadNodeModule(value: unknown, load: LegacyPiLoad): unknown {
	if (value !== NativeNodeModule) return value;
	let bound = loadNodeModules.get(load);
	if (!bound) {
		const createRequireOfLoad = bindGraphCreateRequire(createRequire, load.tag);
		const proxy: object = new Proxy(NativeNodeModule, {
			get: (target, key, receiver) => {
				if (key === "createRequire") return createRequireOfLoad;
				const member: unknown = Reflect.get(target, key, receiver);
				return member === NativeNodeModule ? proxy : member;
			},
		});
		bound = proxy;
		loadNodeModules.set(load, bound);
	}
	return bound;
}

/** A `node:module` value that a tagged rewrite binds ({@link bindFactories}): the load's, for the load the tag names. */
function bindNodeModule(nativeModule: unknown, tag: string): unknown {
	const load = legacyPiLoads.get(tag);
	return load ? loadNodeModule(nativeModule, load) : nativeModule;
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
 * ({@link bindFactories}): to the load whose tag the module's rewrite carries,
 * or, with no tag (an untagged module's call of another base), to no load.
 * The `require()` it returns resolves from its base as the loader resolves a
 * pinned `require()` ({@link graphRequireCall}), and so does its `resolve`,
 * which returns what the call loads: the loader's target from the base, else
 * the native resolution as written, which throws the native error. It keeps
 * the native one's `resolve.paths`, `cache`, `extensions` and `main`, and a
 * `resolve` with options resolves natively. With a load, it gives a file the
 * load tags the load's record, and a CommonJS file of the load's graph that
 * the load does not tag the untagged record, as the load's imports do; every
 * other target goes to the native `require()`.
 */
function bindGraphCreateRequire(nativeCreateRequire: typeof createRequire, tag?: string): typeof createRequire {
	return base => {
		const nativeRequire = nativeCreateRequire(base);
		const load = tag === undefined ? undefined : legacyPiLoads.get(tag);
		const basePath = createRequireBasePath(base);
		const resolve = Object.assign(
			(request: string, options?: { paths?: string[] | undefined }): string =>
				(options === undefined && basePath !== undefined ? resolveFromBase(request, basePath) : null) ??
				nativeRequire.resolve(request, options),
			{ paths: (request: string) => nativeRequire.resolve.paths(request) },
		);
		return Object.assign(graphRequireCall(nativeRequire, load, load?.commonJsModules, basePath), {
			resolve,
			cache: nativeRequire.cache,
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		});
	};
}

/**
 * The `require` of a tagged ES module of the graph ({@link bindModuleRequire}):
 * a native `require` made for the module's own path, bound to the load whose
 * tag the module carries. It and each of the module's forwarders take the
 * native one's `resolve`, `cache`, `extensions` and `main`.
 */
function loadBoundRequire(modulePath: string, tag: string, ...forwarders: object[]): NodeJS.Require {
	const nativeRequire = createRequire(modulePath);
	const load = legacyPiLoads.get(tag);
	const members = {
		resolve: nativeRequire.resolve,
		cache: nativeRequire.cache,
		extensions: nativeRequire.extensions,
		main: nativeRequire.main,
	};
	for (const forwarder of forwarders) Object.assign(forwarder, members);
	return Object.assign(graphRequireCall(nativeRequire, load, load?.commonJsModules), members);
}

/**
 * Register {@link evaluateGraphCommonJs} as the graph-owned CommonJS require
 * bridge, {@link bindGraphCreateRequire} for rewritten `createRequire` calls
 * and values, {@link bindNodeModule} for rewritten `node:module` values, and
 * {@link loadBoundRequire} for an ES module's own `require`, on `globalThis`,
 * first-wins.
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
		[COMMONJS_REQUIRE_GLOBAL, evaluateGraphCommonJs],
		[BIND_CREATE_REQUIRE_GLOBAL, bindGraphCreateRequire],
		[LOAD_REQUIRE_GLOBAL, loadBoundRequire],
		[BIND_NODE_MODULE_GLOBAL, bindNodeModule],
	];
	for (const [key, bridge] of bridges) {
		if (!Reflect.get(globalThis, key)) Reflect.set(globalThis, key, bridge);
	}
}

ensureGraphCommonJsRequireRegistered();

declare global {
	/**
	 * Process-wide load counts per entry realpath, behind {@link nextLegacyPiLoadTag}.
	 * Kept on `globalThis` for the reason {@link ensureGraphCommonJsRequireRegistered}
	 * is: a second instance of this module must continue the host's counts, or it
	 * would reissue a tag the host already used and get the host's evaluated graph.
	 */
	var __ompLegacyPiLoadCounts: Map<string, number> | undefined;
}

/**
 * Build the `?mtime=` tag for one {@link loadLegacyPiModule} call: the entry
 * path's hash followed by how many times this process has loaded that entry.
 *
 * Every call in a process gets a tag no earlier call used, so Bun evaluates the
 * graph again and picks up edits. The tag never reads the clock: a new process
 * that loads unchanged files emits the same rewritten sources, so Bun's runtime
 * transpiler cache, which is keyed by source text and never evicted, serves them
 * instead of storing another copy of every rewritten module on each launch.
 */
function nextLegacyPiLoadTag(entryRealPath: string): string {
	const counts = (globalThis.__ompLegacyPiLoadCounts ??= new Map<string, number>());
	const count = (counts.get(entryRealPath) ?? 0) + 1;
	counts.set(entryRealPath, count);
	// The fixed-width hash keeps the tag digits-only (the graph hooks match
	// `\?mtime=\d+`) and unambiguous, and keeps one entry's graph apart from
	// another's when both import the same file.
	return `${Bun.hash(entryRealPath).toString().padStart(20, "0")}${count}`;
}

/**
 * One tagged {@link loadLegacyPiModule} call. Its tag is unique in the process
 * ({@link nextLegacyPiLoadTag}), and `taggedModules` are the graph files that
 * every import and `require()` of the load reaches under that tag
 * ({@link taggedGraphModules}). Each `onLoad` and the CommonJS bridge find the
 * load by the tag in the path they serve, never by the entry whose hook serves
 * it: the hooks are process-wide, each filter matches any load of its paths,
 * and `loadExtensions` imports entries concurrently. A reach of a CommonJS file
 * that names no load that tags it, an untagged path at its `onLoad` or a call
 * of the bridge, uses the untagged context, never an in-flight load's
 * ({@link CommonJsContext}).
 */
interface LegacyPiLoad {
	readonly tag: string;
	readonly taggedModules: ReadonlySet<string>;
	/**
	 * The CommonJS files of the load's graph: an owned `require` of the load
	 * evaluates one of them in the load's records, and leaves a file that only
	 * another load's graph holds to the native `require` ({@link graphRequireCall}).
	 */
	readonly commonJsModules: ReadonlySet<string>;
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
 * evaluated, which it must not evaluate again. Its CommonJS definitions are
 * dropped when its import settles; what stays is small beside the module
 * records of the load that Bun keeps.
 */
const legacyPiLoads = new Map<string, LegacyPiLoad>();

/** A graph path as an `onLoad` serves it: the realpath, plus the `?mtime=<tag>` of the load that imports it. */
interface ServedGraphModule {
	readonly sourcePath: string;
	readonly tag: string | null;
	/** The load the tag names; none for an untagged path, or a tag no load of this module instance made. */
	readonly load: LegacyPiLoad | undefined;
}

function servedGraphModule(servedPath: string): ServedGraphModule {
	const { sourcePath, tag } = splitLoadTag(servedPath);
	return { sourcePath, tag, load: tag === null ? undefined : legacyPiLoads.get(tag) };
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
 * third-party dependencies that nothing tags keep query-free importer paths.
 */
async function collectExtensionModules(
	entryRealPath: string,
	sources: ExtensionGraphSources,
): Promise<ExtensionModuleGraph> {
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
		// Tools often use only their injected API. Bun will compile this entry;
		// there are no edges for the graph walker or rewriter to prepare.
		if (sources.isPlainLeafEntry(file, source)) continue;
		// A file walked again (its kind changed) records its references afresh.
		const outgoing: ExtensionGraphEdge[] = [];
		edges.set(file, outgoing);
		const analysis = await sources.analyze(file);
		if (analysis.escapesRequire) escapingRequires.add(file);
		const sourceIsCommonJs = await isGraphOwnedCommonJsModule(
			sources,
			file,
			entryRealPath,
			analysis.sourceType,
			inheritedModuleKind,
		);
		if (sourceIsCommonJs) commonJsPaths.add(file);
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
			const specifier = reference.specifier;
			assertNoPiTuiImport(specifier, file);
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
				// A relative or `#` package-import target in the extension's own sources.
				let localCandidate: string | null = null;
				if (specifier.startsWith(".")) {
					const candidate = isRequired
						? sources.resolveRelativeRequire(specifier, base)
						: sources.resolveRelativeImport(specifier, dir);
					if (candidate && hasSourceModuleExtension(candidate)) localCandidate = candidate;
				} else if (specifier.startsWith("#")) {
					// A `require()` takes the package's `require` branch, as its pinned
					// rewrite does (`resolveExtensionCommonJsRequire`).
					localCandidate = packageImportPath(
						specifier,
						resolvePackageImportSpecifier(
							specifier,
							base,
							isRequired ? SUPPORTED_PACKAGE_REQUIRE_CONDITIONS : SUPPORTED_PACKAGE_IMPORT_CONDITIONS,
						),
					);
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
						// Both bare resolvers already canonicalized the package target.
						edgeTarget = dependencyEntry;
						if (!isRequired || !isCommonJsEntry || ownsCommonJsTarget(dependencyEntry)) {
							resolved = dependencyEntry;
						} else {
							requiresNativeAddonRewrite = await moduleRequiresNativeAddon(sources, dependencyEntry);
							if (requiresNativeAddonRewrite) resolved = dependencyEntry;
						}
					}
					if (resolved) {
						resolvedModuleKind = isCommonJsEntry ? "commonjs" : "esm";
						resolvedEsmBranch = selectedEsmBranch && !isCommonJsEntry;
					}
					nextCacheBustResolvedImports = false;
				}
				if (localCandidate) {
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
						localCandidate,
						undefined,
						inheritedTargetKind,
					);
					// The manual require resolver already returns the realpath; package-import targets are final.
					edgeTarget = isRequired || !specifier.startsWith(".") ? localCandidate : realpathOrSelf(localCandidate);
					const isCommonJsDescendant = isRequired && targetIsCommonJs && ownsCommonJsTarget(edgeTarget);
					requiresNativeAddonRewrite =
						isRequired && !isCommonJsDescendant && (await moduleRequiresNativeAddon(sources, localCandidate));
					if (!isRequired || isCommonJsDescendant || requiresNativeAddonRewrite || !targetIsCommonJs) {
						resolved = edgeTarget;
						resolvedModuleKind = targetIsCommonJs ? "commonjs" : "esm";
						resolvedEsmBranch = !targetIsCommonJs && esmBranch;
					}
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
	const commonJsModules = new Map<string, GraphCommonJsModule>();
	for (const [modulePath, source] of modules) {
		if (commonJsPaths.has(modulePath)) {
			const analysis = await sources.analyze(modulePath);
			const references = resolveExtensionSpecifierTargets(analysis, modulePath, true, sources);
			const untagged = pinGraphCommonJsSource(source, modulePath, references, analysis, UNTAGGED_SPECIFIERS);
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
	const sources = new ExtensionGraphSources();
	const graph = await collectExtensionModules(entryRealPath, sources);
	const served = new Map<string, string>();
	for (const [modulePath, source] of graph.modules) {
		served.set(
			modulePath,
			graph.commonJsModules.has(modulePath)
				? source
				: rewriteLegacyExtensionSource(source, modulePath, UNTAGGED_SPECIFIERS, sources),
		);
	}
	return served;
}

/**
 * Register executable source with the shared CommonJS evaluator, which gives
 * ESM imports and sibling `require()` calls the same `module.exports` value and
 * cycle-aware cache within `context`. An evaluation `context` already holds
 * stays ({@link CommonJsContext}).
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
	const definition: CommonJsDefinition = {
		source: executableSource,
		filename: targetPath,
		dirname: path.dirname(targetPath),
	};
	context.definitions.set(modulePath, definition);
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
	return prepareGraphCommonJsDefinition(context, modulePath, executableSource, targetPath);
}

/**
 * The source of an ES module of the graph, served at once: Bun refuses to
 * `require()` a module that an asynchronous `onLoad` callback served, even
 * after its import completed, so every load-owned `require` of a graph module
 * needs this callback to be synchronous. A top-level `await` still runs, as
 * any import evaluates it. The rewrite, for the load whose tag the served path
 * carries, of `cached`, the walk's copy of the file read with `sources`, or
 * else of the file as it is now (a lazy import after the load, a reload), so a
 * later import still reads its edits.
 */
function serveGraphSourceModule(served: ServedGraphModule, cached?: string, sources?: ExtensionGraphSources) {
	const raw = cached ?? fs.readFileSync(served.sourcePath, "utf8");
	// A tag that no load of this module instance made keeps the importer's
	// rules: relative imports carry the tag, resolved ones stay plain.
	const tags: GraphSpecifierTags =
		served.load?.specifierTags ??
		(served.tag === null ? UNTAGGED_SPECIFIERS : { relative: served.tag, resolved: () => null });
	return {
		contents: rewriteLegacyExtensionSource(raw, served.sourcePath, tags, sources),
		loader: getLoader(served.sourcePath),
	};
}

/**
 * Registers a process-global `onLoad` hook for exactly `paths` (with or without
 * a `?mtime=` cache-bust query), named uniquely per entry, hook kind and path set.
 */
function registerGraphLoadHook(
	entryRealPath: string,
	kind: string,
	paths: readonly string[],
	onLoad: OnLoadCallback,
): void {
	const alternation = paths.map(value => RegExp.escape(value)).join("|");
	const filter = new RegExp(`^(?:${alternation})(?:\\?mtime=\\d+)?$`);
	const hookId = Bun.hash(`${entryRealPath}\0${kind}\0${paths.join("\0")}`).toString(36);
	Bun.plugin({
		name: `omp:legacy-pi-ext:${hookId}`,
		setup(build) {
			build.onLoad({ filter, namespace: "file" }, onLoad);
		},
	});
}

/**
 * Install exact-path load hooks for the current extension graph. ES modules
 * are served at once by {@link serveGraphSourceModule}. Graph-owned CommonJS
 * modules use Bun's synchronous object loader backed by the shared evaluator.
 * Each hook serves any load of its paths, so it reads the state of the load
 * whose tag the served path carries.
 */
function installExtensionGraphHook(
	entryRealPath: string,
	modules: Map<string, string>,
	commonJsPaths: Set<string>,
	initialSources: ExtensionGraphSources | undefined,
): () => void {
	const esModules = new Map<string, string>();
	for (const [modulePath, source] of modules) {
		if (!commonJsPaths.has(modulePath)) esModules.set(modulePath, source);
	}

	if (esModules.size > 0) {
		registerGraphLoadHook(entryRealPath, "esm", [...esModules.keys()], args => {
			const served = servedGraphModule(args.path);
			const cached = esModules.get(served.sourcePath);
			if (cached === undefined) return serveGraphSourceModule(served);
			// consume-once: preserves ?mtime edit-pickup for re-imports
			esModules.delete(served.sourcePath);
			return serveGraphSourceModule(served, cached, initialSources);
		});
	}

	if (commonJsPaths.size > 0) {
		registerGraphLoadHook(entryRealPath, "commonjs", [...commonJsPaths], args => {
			const served = servedGraphModule(args.path);
			// A plain path, or a tag whose load does not tag the file, takes the
			// untagged context, never an in-flight load's ({@link CommonJsContext}).
			const moduleExports = evaluateGraphCommonJs(
				served.sourcePath,
				served.load?.taggedModules.has(served.sourcePath) ? served.load : undefined,
			);
			const moduleNamespace: Record<string, unknown> = Object.create(null);
			moduleNamespace.default = moduleExports;
			if ((typeof moduleExports === "object" && moduleExports !== null) || typeof moduleExports === "function") {
				for (const key of Object.getOwnPropertyNames(moduleExports)) {
					if (key !== "default") {
						moduleNamespace[key] = Reflect.get(moduleExports, key);
					}
				}
			}
			return { exports: moduleNamespace, loader: "object" };
		});
	}
	return () => {
		esModules.clear();
		// The permanent hook must neither retain the walk nor reuse it on a late import.
		initialSources = undefined;
	};
}

/**
 * Ensure every currently reachable extension source module has a load-time
 * rewrite hook, and prepare one load of the graph. The entry graph can grow
 * across reloads, so each call collects the current graph and registers hooks
 * for paths not covered by earlier loads. A `reload` load gets its own tag
 * ({@link nextLegacyPiLoadTag}) and CommonJS definitions, which carry the tag
 * on each target it tags, and is registered under its tag before its import,
 * so concurrent loads never read each other's.
 *
 * Returns the load's tag (null without `reload`) and a handle that drops what
 * only the load's import reads: the cached sources that import did not consume
 * and the load-time CommonJS definitions. Every CommonJS evaluation stays
 * ({@link CommonJsContext}).
 */
async function ensureExtensionGraphHook(
	entryRealPath: string,
	reload: boolean,
): Promise<{ readonly tag: string | null; clear(): void }> {
	installNodeModuleHook();
	// The tag comes before the walk: the load's CommonJS definitions embed it.
	const tag = reload ? nextLegacyPiLoadTag(entryRealPath) : null;
	// The CommonJS bridge still needs its definitions even when there are no edges.
	const plainEntry = reload || /\.(?:cjs|cts)$/i.test(entryRealPath) ? undefined : entryRealPath;
	const sources = new ExtensionGraphSources(plainEntry);
	const {
		modules: currentModules,
		commonJsModules,
		taggedModules,
	} = await collectExtensionModules(entryRealPath, sources);
	// The graph's CommonJS files, apart from the walk's sources, which the load drops.
	const graphCommonJs: ReadonlySet<string> = new Set(commonJsModules.keys());
	const load: LegacyPiLoad | undefined =
		tag === null
			? undefined
			: {
					tag,
					taggedModules,
					commonJsModules: graphCommonJs,
					specifierTags: {
						relative: tag,
						resolved: (_kind, resolvedPath) => (taggedModules.has(resolvedPath) ? tag : null),
						load: tag,
					},
					commonJs: createCommonJsContext(),
				};
	// Each CommonJS module gets the shared untagged definition, and the load's
	// own when the load tags the module.
	for (const [modulePath, { references, bindings, untagged }] of commonJsModules) {
		untaggedCommonJs.specifierTargets.set(modulePath, untagged.specifierTargets);
		untaggedCommonJsGraphs.set(modulePath, graphCommonJs);
		const untaggedDefinition = await prepareGraphCommonJsModule(untaggedCommonJs, modulePath, untagged.source);
		if (!load?.taggedModules.has(modulePath)) continue;
		const pinned = pinGraphCommonJsSource(
			await sources.read(modulePath),
			modulePath,
			references,
			bindings,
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
	}
	let hookedModules = extensionGraphHookModules.get(entryRealPath);
	if (!hookedModules) {
		hookedModules = new Set<string>();
		extensionGraphHookModules.set(entryRealPath, hookedModules);
	}

	const pendingModules = new Map<string, string>();
	const pendingCommonJsPaths = new Set<string>();
	for (const [modulePath, source] of currentModules) {
		if (!hookedModules.has(modulePath)) {
			pendingModules.set(modulePath, source);
			if (commonJsModules.has(modulePath)) {
				pendingCommonJsPaths.add(modulePath);
			}
		}
	}

	let clearInitialSources: (() => void) | undefined;
	if (pendingModules.size > 0) {
		clearInitialSources = installExtensionGraphHook(entryRealPath, pendingModules, pendingCommonJsPaths, sources);
		for (const modulePath of pendingModules.keys()) {
			hookedModules.add(modulePath);
		}
	}
	if (load) {
		legacyPiLoads.set(load.tag, load);
	}
	return {
		tag,
		clear() {
			clearInitialSources?.();
			for (const modulePath of commonJsModules.keys()) {
				untaggedCommonJs.definitions.delete(modulePath);
			}
			if (load) {
				// The load's evaluations stay with it: an `import()` or `require()`
				// under its tag after this gets the same `module.exports`. A module
				// it never evaluated is rebuilt from disk then.
				load.commonJs.definitions.clear();
			}
		},
	};
}

// Plain-path imports are shared by Bun. Share the loader work as well, keyed
// by that same identity (never cache reload-tagged evaluations or failures).
const plainModuleLoads = new Map<string, Promise<unknown>>();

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
	const entryRealPath = realpathOrSelf(path.resolve(resolvedPath));
	if (options.reload !== false) return importLegacyPiModule(entryRealPath, true);
	let load = plainModuleLoads.get(entryRealPath);
	if (!load) {
		load = importLegacyPiModule(entryRealPath, false).catch(error => {
			plainModuleLoads.delete(entryRealPath);
			throw error;
		});
		plainModuleLoads.set(entryRealPath, load);
	}
	return load;
}

async function importLegacyPiModule(entryRealPath: string, reload: boolean): Promise<unknown> {
	const preparedLoad = await logger.time("prepareModule", async () => {
		// The entry is imported by its real path, so that is the one Bun must read.
		if (!isBundledVirtualSpecifier(entryRealPath)) await assertBunCanImport(entryRealPath);
		await ensureLegacyPiOverridesReady();
		return ensureExtensionGraphHook(entryRealPath, reload);
	});
	try {
		// Dynamic import is required: legacy extension entry paths are user/plugin supplied at runtime.
		// Use the raw filesystem path so Bun keys the `?mtime` suffix as part of
		// the module identity (on Windows too); Bun ignores query strings on
		// `file://` specifiers, which would serve stale edited source.
		const entrySpecifier = isBundledVirtualSpecifier(entryRealPath)
			? toImportSpecifier(entryRealPath)
			: stripWindowsExtendedLengthPathPrefix(entryRealPath);
		return await logger.time("importModule", () => import(withLoadTag(entrySpecifier, preparedLoad.tag)));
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
			build.onResolve({ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE }, args =>
				resolveBundledVirtualSpecifier(args.path),
			);
			build.onLoad({ filter: /.*/, namespace: BUNDLED_VIRTUAL_NAMESPACE }, async args => ({
				exports: await loadBundledModule(args.path),
				loader: "object",
			}));
		},
	});
}

/** Test seam: clears the memoized canonical specifier resolutions. */
export function __resetLegacyPiResolutionCache(): void {
	clearLegacyPiResolutionCaches();
}
