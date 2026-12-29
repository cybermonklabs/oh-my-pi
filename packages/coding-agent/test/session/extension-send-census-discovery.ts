/**
 * The source reading behind the extension send census (extension-send-census.test.ts). It parses the source with
 * `@babel/parser`, a dependency this package already declares and loads in `src/` (the legacy extension loader and the
 * eval import rewriter); the workspace's `typescript` is the 7.x native compiler, which has no JavaScript compiler API.
 *
 * The reading follows a send and its record under every local name they take: a local initialized or assigned from
 * one, a destructuring of one, an array or object literal holding one, a value computed from one (except the result
 * of a callee whose declared return type is a boolean, a number, a string or nothing), a callback parameter of a call
 * that carries one, and a closure that captures one. It follows a local alias of a session field the same way, so
 * `const queue = this.#x; queue.push(record)` is a call of `this.#x.push`.
 */
import { parse } from "@babel/parser";
import type * as t from "@babel/types";

/** Parses a TypeScript module. */
function parseTypeScript(source: string): t.File {
	return parse(source, { sourceType: "module", plugins: ["typescript", "explicitResourceManagement"] });
}

/** Keys that hold types, positions or comments: never code the reading walks. */
const NOT_CODE: Record<string, true> = {
	type: true,
	start: true,
	end: true,
	loc: true,
	range: true,
	extra: true,
	leadingComments: true,
	trailingComments: true,
	innerComments: true,
	typeAnnotation: true,
	returnType: true,
	typeParameters: true,
	typeArguments: true,
	superTypeParameters: true,
	decorators: true,
	predicate: true,
};

function isNode(value: unknown): value is t.Node {
	return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

function childrenOf(node: t.Node): t.Node[] {
	const children: t.Node[] = [];
	for (const [key, value] of Object.entries(node)) {
		if (Object.hasOwn(NOT_CODE, key)) continue;
		if (Array.isArray(value)) {
			for (const item of value) if (isNode(item)) children.push(item);
		} else if (isNode(value)) children.push(value);
	}
	return children;
}

type FunctionNode = t.Function;

function isFunction(node: t.Node | null | undefined): node is FunctionNode {
	return (
		node?.type === "FunctionExpression" ||
		node?.type === "ArrowFunctionExpression" ||
		node?.type === "FunctionDeclaration" ||
		node?.type === "ObjectMethod" ||
		node?.type === "ClassMethod" ||
		node?.type === "ClassPrivateMethod"
	);
}

type MemberNode = t.MemberExpression | t.OptionalMemberExpression;

function isMember(node: t.Node): node is MemberNode {
	return node.type === "MemberExpression" || node.type === "OptionalMemberExpression";
}

type CallNode = t.CallExpression | t.OptionalCallExpression | t.NewExpression;

/** The expression a TypeScript wrapper, an `await` or a parenthesis holds. */
function unwrap(node: t.Node): t.Node {
	switch (node.type) {
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSNonNullExpression":
		case "TSTypeAssertion":
		case "TSInstantiationExpression":
		case "ParenthesizedExpression":
			return unwrap(node.expression);
		case "AwaitExpression":
			return node.argument ? unwrap(node.argument) : node;
		default:
			return node;
	}
}

function propertyName(node: t.Node): string {
	if (node.type === "PrivateName") return `#${node.id.name}`;
	if (node.type === "Identifier") return node.name;
	if (node.type === "StringLiteral") return node.value;
	return "?";
}

/** One local name: where it is declared, and what it is known to hold. */
interface Binding {
	readonly name: string;
	/** The function whose body declares it. */
	readonly owner: t.Node;
	/** It holds a send, a record, or something carrying one: each alias step from the subject to it. */
	subject?: readonly string[];
	/** It names a session field: `this.#irc` for `const irc = this.#irc`, with the alias steps to it. */
	field?: { readonly target: string; readonly via: readonly string[] };
	/** It names a local function, so a call of it hands its arguments to these parameters. */
	fn?: FunctionNode;
}

class Scope {
	readonly #names = new Map<string, Binding>();
	constructor(
		readonly parent: Scope | undefined,
		readonly owner: t.Node,
	) {}
	declare(binding: Binding): void {
		this.#names.set(binding.name, binding);
	}
	lookup(name: string): Binding | undefined {
		return this.#names.get(name) ?? this.parent?.lookup(name);
	}
}

/** Where a site is, and how a send or a record reached it. */
export interface Site {
	line: number;
	/** The alias steps of the send or record the site carries, from the subject to the name the site uses. */
	record: readonly string[];
	/** The alias steps of the session field the site reaches through a local name. */
	field: readonly string[];
}

/** A call anywhere in a class member, its callee rendered through local aliases of session fields. */
export interface CallSite {
	member: string;
	/** `this.#irc.queueAside`, `normalizeCustomMessagePayload`, `new Error`, `held.push`. */
	callee: string;
	node: CallNode;
	/** The function the call runs in: the member's own, or a closure inside it. */
	owner: t.Node;
	line: number;
	/** How the call carries a send or a record: undefined when it carries none. */
	carries?: readonly string[];
	/** The alias steps of a session field its callee reaches through a local name. */
	field: readonly string[];
}

/** A write of a send or a record into a member, `this.#x = record`, or into a name no local declares. */
interface WriteSite {
	member: string;
	/** `this.#x`, `this.#x[]`, `outcome.claimed`, `moduleQueue`. */
	target: string;
	node: t.AssignmentExpression;
	owner: t.Node;
	line: number;
	carries: readonly string[];
	field: readonly string[];
}

/** What a reading of the send path found: each site key with the places it occurs. */
export interface SendPathSites {
	/** `${member}: ${callee}`: every call that takes a send or a record, a closure holding one, or is made on one. */
	calls: Map<string, Site[]>;
	/** `${member}: ${target}`: every write of one into anything other than a local name. */
	writes: Map<string, Site[]>;
	/** `${member}: ${callee or target} -> return false|true|nothing|value`, `-> throw` or `-> end`. */
	exits: Map<string, Site[]>;
	/** Each followed member, with the indexes of the parameters a send path call hands a subject to. */
	followed: Map<string, number[]>;
}

/** What the send path reading starts from. */
export interface SendPathSpec {
	/** The member every send enters at, and the indexes of its parameters that hold the send's payload. */
	entry: { member: string; params: number[] };
	/** The members the reading follows when the send path hands one of them a send or a record. */
	followed: readonly string[];
	/** Callees whose result is a send: `this.#extensionSends.receive`. */
	sendSources: readonly string[];
	/** Whether a call key decides the send's fate, so an exit after it is accounted for by it. A write always does. */
	isAccounting(callKey: string): boolean;
}

/** One reading of a class in a module. */
export class ClassReading {
	/** Every member with code, by name: methods, accessors, the constructor and initialized properties. */
	readonly members = new Map<string, t.Node[]>();
	readonly #source: string;
	readonly #bindings = new Map<t.Node, Binding>();
	readonly #captures = new Map<t.Node, Set<Binding>>();
	#sendSources: ReadonlySet<string> = new Set();
	#followed: ReadonlySet<string> = new Set();
	readonly #seeds = new Map<string, Map<number, readonly string[]>>();
	#changed = false;
	#member = "";
	#functions: t.Node[] = [];
	#calls: CallSite[] = [];
	#writes: WriteSite[] = [];

	constructor(source: string, className: string) {
		this.#source = source;
		const declaration = parseTypeScript(source)
			.program.body.map(statement =>
				statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
					? statement.declaration
					: statement,
			)
			.find(
				(statement): statement is t.ClassDeclaration =>
					statement?.type === "ClassDeclaration" && statement.id?.name === className,
			);
		if (!declaration) throw new Error(`No class ${className} in the source`);
		for (const element of declaration.body.body) {
			let name: string | undefined;
			if (element.type === "ClassMethod" || element.type === "ClassPrivateMethod") {
				name = element.kind === "constructor" ? "constructor" : propertyName(element.key);
			} else if ((element.type === "ClassProperty" || element.type === "ClassPrivateProperty") && element.value) {
				name = propertyName(element.key);
			}
			if (name === undefined) continue;
			const list = this.members.get(name) ?? [];
			list.push(element);
			this.members.set(name, list);
		}
	}

	/** Every call in `member`, its callee rendered through local aliases of session fields. */
	callsIn(member: string): CallSite[] {
		const nodes = this.members.get(member);
		if (!nodes) throw new Error(`${member} is gone from the source`);
		const calls: CallSite[] = [];
		for (const node of nodes) {
			this.#settle(() => this.#walkMember(member, node));
			calls.push(...this.#calls);
		}
		return calls;
	}

	/** The string literals of the union type `member` declares its parameter `name` with: `"aside" | "steer"`. */
	parameterLiterals(member: string, name: string): string[] {
		for (const node of this.members.get(member) ?? []) {
			if (!isFunction(node)) continue;
			for (const parameter of node.params) {
				const declared = parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
				if (declared.type !== "Identifier" || declared.name !== name) continue;
				const annotation = declared.typeAnnotation;
				if (annotation?.type !== "TSTypeAnnotation") return [];
				const type = annotation.typeAnnotation;
				return (type.type === "TSUnionType" ? type.types : [type]).flatMap(member =>
					member.type === "TSLiteralType" && member.literal.type === "StringLiteral" ? [member.literal.value] : [],
				);
			}
		}
		return [];
	}

	/** Every call, write and exit of the send path: the entry member and each member it hands a subject to. */
	sendPath(spec: SendPathSpec): SendPathSites {
		this.#sendSources = new Set(spec.sendSources);
		this.#followed = new Set([spec.entry.member, ...spec.followed]);
		this.#seeds.clear();
		this.#seeds.set(spec.entry.member, new Map(spec.entry.params.map(index => [index, []])));
		const roots = new Map<string, FunctionNode>();
		for (const member of this.#followed) {
			const root = this.members.get(member)?.find(isFunction);
			if (!root) throw new Error(`${member} is gone from the send path: the census cannot read it`);
			roots.set(member, root);
		}
		const found = new Map<string, { calls: CallSite[]; writes: WriteSite[] }>();
		this.#settle(() => {
			for (const [member, root] of roots) {
				if (!this.#seeds.has(member)) continue;
				this.#walkMember(member, root);
				found.set(member, { calls: this.#calls, writes: this.#writes });
			}
		});
		const sites: SendPathSites = { calls: new Map(), writes: new Map(), exits: new Map(), followed: new Map() };
		const add = (map: Map<string, Site[]>, key: string, site: Site): void => {
			const list = map.get(key) ?? [];
			list.push(site);
			map.set(key, list);
		};
		for (const [member, root] of roots) {
			const seeds = this.#seeds.get(member);
			if (!seeds) {
				throw new Error(`${member} is followed, but no call of the send path hands it a send or its record`);
			}
			sites.followed.set(member, [...seeds.keys()].sort());
			const { calls, writes } = found.get(member)!;
			const accounting: { key: string; node: t.Node; owner: t.Node; site: Site }[] = [];
			for (const call of calls) {
				if (!call.carries) continue;
				const key = `${member}: ${call.callee}`;
				const site = { line: call.line, record: call.carries, field: call.field };
				add(sites.calls, key, site);
				if (spec.isAccounting(key)) accounting.push({ key: call.callee, node: call.node, owner: call.owner, site });
			}
			for (const write of writes) {
				const site = { line: write.line, record: write.carries, field: write.field };
				add(sites.writes, `${member}: ${write.target}`, site);
				accounting.push({ key: write.target, node: write.node, owner: write.owner, site });
			}
			for (const exit of exitsOf(root, accounting)) {
				add(sites.exits, `${member}: ${exit.by?.key ?? "?"} -> ${exit.kind}`, {
					line: exit.line,
					record: exit.by?.site.record ?? [],
					field: exit.by?.site.field ?? [],
				});
			}
		}
		return sites;
	}

	/** Runs `walk` until a pass learns nothing new about any binding or seed. */
	#settle(walk: () => void): void {
		for (let pass = 0; ; pass++) {
			if (pass > 50) throw new Error("The alias reading did not settle in 50 passes");
			this.#changed = false;
			walk();
			if (!this.#changed) return;
		}
	}

	#walkMember(member: string, node: t.Node): void {
		this.#member = member;
		this.#calls = [];
		this.#writes = [];
		this.#functions = [];
		const scope = new Scope(undefined, node);
		if (isFunction(node)) {
			this.#visitFunction(node, scope, this.#seeds.get(member));
		} else if ((node.type === "ClassProperty" || node.type === "ClassPrivateProperty") && node.value) {
			this.#functions.push(node);
			this.#visit(node.value, scope);
			this.#functions.pop();
		}
	}

	#text(node: t.Node): string {
		const text = this.#source.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, " ");
		return text.length > 60 ? `${text.slice(0, 59)}…` : text;
	}

	#line(node: t.Node): number {
		return node.loc?.start.line ?? 0;
	}

	#bindingFor(id: t.Identifier, owner: t.Node): Binding {
		let binding = this.#bindings.get(id);
		if (!binding) {
			binding = { name: id.name, owner };
			this.#bindings.set(id, binding);
		}
		return binding;
	}

	#markSubject(binding: Binding, via: readonly string[]): void {
		if (binding.subject) return;
		binding.subject = via;
		this.#changed = true;
	}

	#markField(binding: Binding, field: { target: string; via: readonly string[] }): void {
		if (binding.field) return;
		binding.field = field;
		this.#changed = true;
	}

	/** The identifiers a pattern declares or assigns. */
	#patternIds(pattern: t.Node): t.Identifier[] {
		switch (pattern.type) {
			case "Identifier":
				return [pattern];
			case "AssignmentPattern":
				return this.#patternIds(pattern.left);
			case "RestElement":
				return this.#patternIds(pattern.argument);
			case "ArrayPattern":
				return pattern.elements.flatMap(element => (element ? this.#patternIds(element) : []));
			case "ObjectPattern":
				return pattern.properties.flatMap(property =>
					property.type === "RestElement" ? this.#patternIds(property) : this.#patternIds(property.value),
				);
			case "TSParameterProperty":
				return this.#patternIds(pattern.parameter);
			default:
				return [];
		}
	}

	/** The member expressions a destructuring assignment writes. */
	#patternMembers(pattern: t.Node): MemberNode[] {
		if (isMember(pattern)) return [pattern];
		switch (pattern.type) {
			case "AssignmentPattern":
				return this.#patternMembers(pattern.left);
			case "RestElement":
				return this.#patternMembers(pattern.argument);
			case "ArrayPattern":
				return pattern.elements.flatMap(element => (element ? this.#patternMembers(element) : []));
			case "ObjectPattern":
				return pattern.properties.flatMap(property =>
					property.type === "RestElement" ? this.#patternMembers(property) : this.#patternMembers(property.value),
				);
			default:
				return [];
		}
	}

	#declare(pattern: t.Node, scope: Scope): void {
		for (const id of this.#patternIds(pattern)) scope.declare(this.#bindingFor(id, scope.owner));
	}

	/** Declares a block's `const`, `let`, function and class names before its statements run. */
	#hoist(statements: readonly t.Node[], scope: Scope): void {
		for (const statement of statements) {
			if (statement.type === "VariableDeclaration") {
				for (const declarator of statement.declarations) this.#declare(declarator.id, scope);
			} else if (statement.type === "FunctionDeclaration" && statement.id) {
				const binding = this.#bindingFor(statement.id, scope.owner);
				binding.fn = statement;
				scope.declare(binding);
			} else if (statement.type === "ClassDeclaration" && statement.id) {
				scope.declare(this.#bindingFor(statement.id, scope.owner));
			}
		}
	}

	/** `this.#x` for an expression that names a session field, directly or through a local alias. */
	#fieldOf(node: t.Node, scope: Scope): { target: string; via: readonly string[] } | undefined {
		const inner = unwrap(node);
		if (inner.type === "Identifier") return scope.lookup(inner.name)?.field;
		if (inner.type === "ConditionalExpression") {
			return this.#fieldOf(inner.consequent, scope) ?? this.#fieldOf(inner.alternate, scope);
		}
		if (inner.type === "LogicalExpression")
			return this.#fieldOf(inner.left, scope) ?? this.#fieldOf(inner.right, scope);
		if (!isMember(inner)) return undefined;
		let root: t.Node = inner;
		while (isMember(root)) root = unwrap(root.object);
		if (root.type === "ThisExpression") return { target: this.#render(inner, scope), via: [] };
		if (root.type === "Identifier") {
			const field = scope.lookup(root.name)?.field;
			if (field) return { target: this.#render(inner, scope), via: field.via };
		}
		return undefined;
	}

	/** The alias steps of the session field a callee or a write target reaches through a local name. */
	#fieldVia(node: t.Node, scope: Scope): readonly string[] {
		let root: t.Node = node;
		while (isMember(root)) root = unwrap(root.object);
		return root.type === "Identifier" ? (scope.lookup(root.name)?.field?.via ?? []) : [];
	}

	/** A callee or a write target as text, with each local alias of a session field replaced by the field. */
	#render(node: t.Node, scope: Scope): string {
		switch (node.type) {
			case "ThisExpression":
				return "this";
			case "Super":
				return "super";
			case "Identifier":
				return scope.lookup(node.name)?.field?.target ?? node.name;
			case "MemberExpression":
			case "OptionalMemberExpression": {
				const object = this.#render(node.object, scope);
				if (node.computed) return `${object}[]`;
				return `${object}${node.optional ? "?." : "."}${propertyName(node.property)}`;
			}
			case "CallExpression":
			case "OptionalCallExpression":
				return `${this.#render(node.callee, scope)}()`;
			case "TSAsExpression":
			case "TSSatisfiesExpression":
			case "TSNonNullExpression":
			case "TSTypeAssertion":
			case "TSInstantiationExpression":
			case "ParenthesizedExpression":
				return this.#render(node.expression, scope);
			default:
				return `<${node.type}>`;
		}
	}

	/**
	 * How `node` carries a send or a record, or undefined. Conservative: a value computed from one, a part of one, and
	 * a closure that captures one all carry it; a comparison, a `typeof` or a template text does not.
	 */
	#carries(node: t.Node | null | undefined, scope: Scope): readonly string[] | undefined {
		if (!node) return undefined;
		switch (node.type) {
			case "Identifier":
				return scope.lookup(node.name)?.subject;
			case "MemberExpression":
			case "OptionalMemberExpression":
				return this.#carries(node.object, scope);
			case "CallExpression":
			case "OptionalCallExpression":
			case "NewExpression": {
				const callee = node.callee;
				if (callee.type === "V8IntrinsicIdentifier") return undefined;
				if (this.#sendSources.has(this.#render(callee, scope))) return [];
				// A boolean, a number, a string or nothing cannot hold a record: the callee's declared type says so.
				const fn =
					isMember(callee) && callee.object.type === "ThisExpression" && !callee.computed
						? this.members.get(propertyName(callee.property))?.find(isFunction)
						: callee.type === "Identifier"
							? scope.lookup(callee.name)?.fn
							: undefined;
				const declared = fn && isFunction(fn) ? fn.returnType : undefined;
				if (declared?.type === "TSTypeAnnotation" && isPrimitiveType(declared.typeAnnotation)) return undefined;
				const fromCallee = isMember(callee) ? this.#carries(callee.object, scope) : this.#carries(callee, scope);
				if (fromCallee) return fromCallee;
				for (const argument of node.arguments) {
					const via = this.#carries(argument.type === "SpreadElement" ? argument.argument : argument, scope);
					if (via) return via;
				}
				return undefined;
			}
			case "AwaitExpression":
				return this.#carries(node.argument, scope);
			case "TSAsExpression":
			case "TSSatisfiesExpression":
			case "TSNonNullExpression":
			case "TSTypeAssertion":
			case "TSInstantiationExpression":
			case "ParenthesizedExpression":
				return this.#carries(node.expression, scope);
			case "ConditionalExpression":
				return this.#carries(node.consequent, scope) ?? this.#carries(node.alternate, scope);
			case "LogicalExpression":
				return this.#carries(node.left, scope) ?? this.#carries(node.right, scope);
			case "SequenceExpression":
				return this.#carries(node.expressions.at(-1), scope);
			case "AssignmentExpression":
				return this.#carries(node.right, scope);
			case "SpreadElement":
				return this.#carries(node.argument, scope);
			case "ArrayExpression":
				for (const element of node.elements) {
					const via = this.#carries(element, scope);
					if (via) return via;
				}
				return undefined;
			case "ObjectExpression":
				for (const property of node.properties) {
					const via =
						property.type === "ObjectProperty"
							? this.#carries(property.value, scope)
							: property.type === "SpreadElement"
								? this.#carries(property.argument, scope)
								: this.#carries(property, scope);
					if (via) return via;
				}
				return undefined;
			case "ArrowFunctionExpression":
			case "FunctionExpression":
			case "ObjectMethod":
				for (const binding of this.#captures.get(node) ?? []) {
					if (binding.subject) {
						return [...binding.subject, `the closure at line ${this.#line(node)} captures ${binding.name}`];
					}
				}
				return undefined;
			default:
				return undefined;
		}
	}

	/** `target = value`, a declarator or an assignment to local names: each name takes what the value holds. */
	#flow(target: t.Node, value: t.Node, scope: Scope): void {
		const ids = this.#patternIds(target);
		if (ids.length === 0) return;
		const step = `${target.type === "Identifier" ? target.name : this.#text(target)} = ${this.#text(value)} (line ${this.#line(target)})`;
		const via = this.#carries(value, scope);
		const field = target.type === "Identifier" ? this.#fieldOf(value, scope) : undefined;
		for (const id of ids) {
			const binding = scope.lookup(id.name);
			if (!binding) continue;
			if (via) this.#markSubject(binding, [...via, step]);
			if (field) this.#markField(binding, { target: field.target, via: [...field.via, step] });
			const fn = unwrap(value);
			if (target.type === "Identifier" && isFunction(fn)) binding.fn = fn;
		}
	}

	/** Marks the parameters of `fn` at the indexes `vias` carries a subject for. */
	#seedParameters(fn: FunctionNode, vias: readonly (readonly string[] | undefined)[], step: string): void {
		fn.params.forEach((parameter, index) => {
			const via =
				parameter.type === "RestElement"
					? vias.slice(index).find(candidate => candidate !== undefined)
					: vias[index];
			if (!via) return;
			for (const id of this.#patternIds(parameter)) {
				this.#markSubject(this.#bindingFor(id, fn), [...via, `${id.name} = ${step}`]);
			}
		});
	}

	/** A call hands what it carries on: to callback parameters, a local function's parameters, a followed member. */
	#seedCall(node: CallNode, scope: Scope): void {
		const callee = node.callee;
		if (callee.type === "V8IntrinsicIdentifier") return;
		const vias = node.arguments.map(argument =>
			this.#carries(argument.type === "SpreadElement" ? argument.argument : argument, scope),
		);
		const objectVia = isMember(callee) ? this.#carries(callee.object, scope) : undefined;
		const carried = objectVia ?? vias.find(via => via !== undefined);
		const line = this.#line(node);
		if (carried) {
			for (const argument of node.arguments) {
				if (!isFunction(argument)) continue;
				this.#seedParameters(
					argument,
					argument.params.map(() => carried),
					`a callback parameter of ${this.#render(callee, scope)}(…) (line ${line})`,
				);
			}
		}
		if (callee.type === "Identifier") {
			const fn = scope.lookup(callee.name)?.fn;
			if (fn) this.#seedParameters(fn, vias, `an argument of ${callee.name}(…) (line ${line})`);
		}
		if (isMember(callee) && callee.object.type === "ThisExpression" && !callee.computed) {
			const name = propertyName(callee.property);
			if (!this.#followed.has(name)) return;
			const seeds = this.#seeds.get(name) ?? new Map<number, readonly string[]>();
			vias.forEach((via, index) => {
				if (!via || seeds.has(index)) return;
				seeds.set(index, []);
				this.#changed = true;
			});
			this.#seeds.set(name, seeds);
		}
	}

	#recordCall(node: CallNode, scope: Scope): void {
		const callee = node.callee;
		if (callee.type === "V8IntrinsicIdentifier") return;
		let carries: readonly string[] | undefined;
		for (const argument of node.arguments) {
			carries ??= this.#carries(argument.type === "SpreadElement" ? argument.argument : argument, scope);
		}
		carries ??= isMember(callee) ? this.#carries(callee.object, scope) : this.#carries(callee, scope);
		this.#calls.push({
			member: this.#member,
			callee: `${node.type === "NewExpression" ? "new " : ""}${this.#render(callee, scope)}`,
			node,
			owner: this.#functions.at(-1)!,
			line: this.#line(node),
			carries,
			field: this.#fieldVia(callee, scope),
		});
	}

	#recordWrite(
		target: MemberNode | t.Identifier,
		node: t.AssignmentExpression,
		via: readonly string[],
		scope: Scope,
	): void {
		this.#writes.push({
			member: this.#member,
			target: this.#render(target, scope),
			node,
			owner: this.#functions.at(-1)!,
			line: this.#line(node),
			carries: via,
			field: this.#fieldVia(target, scope),
		});
	}

	#assign(node: t.AssignmentExpression, scope: Scope): void {
		const via = this.#carries(node.right, scope);
		const left = node.left;
		if (left.type === "Identifier") {
			if (scope.lookup(left.name)) this.#flow(left, node.right, scope);
			// A name no local declares: module state, which outlives the call.
			else if (via) this.#recordWrite(left, node, via, scope);
			return;
		}
		if (isMember(left)) {
			if (!via) return;
			this.#recordWrite(left, node, via, scope);
			// A local container that now holds a record carries it from here.
			let root: t.Node = left;
			while (isMember(root)) root = unwrap(root.object);
			if (root.type === "Identifier") {
				const binding = scope.lookup(root.name);
				if (binding && !binding.field) {
					this.#markSubject(binding, [
						...via,
						`${this.#text(left)} = ${this.#text(node.right)} (line ${this.#line(node)})`,
					]);
				}
			}
			return;
		}
		this.#flow(left, node.right, scope);
		if (via) for (const member of this.#patternMembers(left)) this.#recordWrite(member, node, via, scope);
	}

	#reference(id: t.Identifier, scope: Scope): void {
		const binding = scope.lookup(id.name);
		if (!binding) return;
		for (let at = this.#functions.length - 1; at >= 0 && this.#functions[at] !== binding.owner; at--) {
			const fn = this.#functions[at]!;
			let captured = this.#captures.get(fn);
			if (!captured) {
				captured = new Set();
				this.#captures.set(fn, captured);
			}
			if (!captured.has(binding)) {
				captured.add(binding);
				this.#changed = true;
			}
		}
	}

	#visitFunction(fn: FunctionNode, outer: Scope, seeds?: Map<number, readonly string[]>): void {
		const scope = new Scope(outer, fn);
		for (const parameter of fn.params) {
			this.#declare(parameter, scope);
			// A default value runs in the function.
			if (parameter.type === "AssignmentPattern") this.#visit(parameter.right, scope);
		}
		if (seeds) {
			this.#seedParameters(
				fn,
				fn.params.map((_, index) => seeds.get(index)),
				"the argument the send path hands it",
			);
		}
		this.#functions.push(fn);
		this.#visit(fn.body, scope);
		this.#functions.pop();
	}

	#visitTarget(target: t.Node, scope: Scope): void {
		if (target.type === "Identifier") return;
		if (isMember(target)) {
			this.#visit(target.object, scope);
			if (target.computed) this.#visit(target.property, scope);
			return;
		}
		for (const member of this.#patternMembers(target)) this.#visitTarget(member, scope);
	}

	#visit(node: t.Node | null | undefined, scope: Scope): void {
		if (!node) return;
		switch (node.type) {
			case "FunctionExpression":
			case "ArrowFunctionExpression":
			case "ObjectMethod":
			case "ClassMethod":
			case "ClassPrivateMethod":
				this.#visitFunction(node, scope);
				return;
			case "FunctionDeclaration":
				this.#visitFunction(node, scope);
				return;
			case "BlockStatement":
			case "StaticBlock": {
				const inner = new Scope(scope, scope.owner);
				this.#hoist(node.body, inner);
				for (const statement of node.body) this.#visit(statement, inner);
				return;
			}
			case "SwitchStatement": {
				this.#visit(node.discriminant, scope);
				const inner = new Scope(scope, scope.owner);
				this.#hoist(
					node.cases.flatMap(entry => entry.consequent),
					inner,
				);
				for (const entry of node.cases) {
					this.#visit(entry.test, inner);
					for (const statement of entry.consequent) this.#visit(statement, inner);
				}
				return;
			}
			case "ForStatement": {
				const inner = new Scope(scope, scope.owner);
				if (node.init?.type === "VariableDeclaration") this.#hoist([node.init], inner);
				this.#visit(node.init, inner);
				this.#visit(node.test, inner);
				this.#visit(node.update, inner);
				this.#visit(node.body, inner);
				return;
			}
			case "ForInStatement":
			case "ForOfStatement": {
				const inner = new Scope(scope, scope.owner);
				this.#visit(node.right, scope);
				const left = node.left.type === "VariableDeclaration" ? node.left.declarations[0]!.id : node.left;
				if (node.left.type === "VariableDeclaration") this.#hoist([node.left], inner);
				else this.#visitTarget(left, scope);
				if (node.type === "ForOfStatement") {
					const via = this.#carries(node.right, scope);
					if (via) {
						const step = `${this.#text(left)} of ${this.#text(node.right)} (line ${this.#line(node)})`;
						for (const id of this.#patternIds(left)) {
							const binding = inner.lookup(id.name);
							if (binding) this.#markSubject(binding, [...via, step]);
						}
					}
				}
				this.#visit(node.body, inner);
				return;
			}
			case "CatchClause": {
				const inner = new Scope(scope, scope.owner);
				if (node.param) this.#declare(node.param, inner);
				this.#visit(node.body, inner);
				return;
			}
			case "VariableDeclarator":
				// A default value inside a pattern is code too.
				for (const child of childrenOf(node.id))
					if (child.type === "AssignmentPattern") this.#visit(child.right, scope);
				if (!node.init) return;
				this.#visit(node.init, scope);
				if (!scope.lookup(this.#patternIds(node.id)[0]?.name ?? "")) this.#declare(node.id, scope);
				this.#flow(node.id, node.init, scope);
				return;
			case "AssignmentExpression":
				this.#visitTarget(node.left, scope);
				this.#visit(node.right, scope);
				if (["=", "||=", "&&=", "??="].includes(node.operator)) this.#assign(node, scope);
				return;
			case "CallExpression":
			case "OptionalCallExpression":
			case "NewExpression":
				this.#visit(node.callee, scope);
				this.#seedCall(node, scope);
				for (const argument of node.arguments) this.#visit(argument, scope);
				this.#recordCall(node, scope);
				return;
			case "MemberExpression":
			case "OptionalMemberExpression":
				this.#visit(node.object, scope);
				if (node.computed) this.#visit(node.property, scope);
				return;
			case "ObjectProperty":
				if (node.computed) this.#visit(node.key, scope);
				this.#visit(node.value, scope);
				return;
			case "ClassProperty":
			case "ClassPrivateProperty":
				if (node.type === "ClassProperty" && node.computed) this.#visit(node.key, scope);
				this.#visit(node.value, scope);
				return;
			case "Identifier":
				this.#reference(node, scope);
				return;
			case "PrivateName":
			case "BreakStatement":
			case "ContinueStatement":
				return;
			case "LabeledStatement":
				this.#visit(node.body, scope);
				return;
			default:
				for (const child of childrenOf(node)) this.#visit(child, scope);
		}
	}
}

/** Whether a declared type holds only primitives: a boolean, a number, a string, nothing, or a promise of one. */
function isPrimitiveType(type: t.Node): boolean {
	switch (type.type) {
		case "TSBooleanKeyword":
		case "TSNumberKeyword":
		case "TSStringKeyword":
		case "TSBigIntKeyword":
		case "TSVoidKeyword":
		case "TSUndefinedKeyword":
		case "TSNullKeyword":
		case "TSNeverKeyword":
		case "TSLiteralType":
			return true;
		case "TSUnionType":
			return type.types.every(isPrimitiveType);
		case "TSParenthesizedType":
			return isPrimitiveType(type.typeAnnotation);
		case "TSTypeReference": {
			const [awaited, ...rest] = type.typeParameters?.params ?? [];
			return (
				type.typeName.type === "Identifier" &&
				type.typeName.name === "Promise" &&
				awaited !== undefined &&
				rest.length === 0 &&
				isPrimitiveType(awaited)
			);
		}
		default:
			return false;
	}
}

/** Whether control can leave `node` at its end: `break` and `continue` leave it too. */
function completes(node: t.Node): boolean {
	switch (node.type) {
		case "ReturnStatement":
		case "ThrowStatement":
			return false;
		case "BlockStatement":
			return node.body.every(completes);
		case "IfStatement":
			return completes(node.consequent) || !node.alternate || completes(node.alternate);
		case "TryStatement":
			if (node.finalizer && !completes(node.finalizer)) return false;
			return completes(node.block) || (node.handler ? completes(node.handler.body) : false);
		case "SwitchStatement":
			return (
				!node.cases.some(entry => entry.test === null) ||
				node.cases.some(entry => entry.consequent.every(completes))
			);
		case "LabeledStatement":
			return completes(node.body);
		default:
			return true;
	}
}

interface Accounting {
	key: string;
	node: t.Node;
	owner: t.Node;
	site: Site;
}

/**
 * Every exit of `root` — each `return` and `throw` of its own body, and its end when control can reach it — with
 * the accounting site that runs last before it on the way there: in the exit's own expression first, then in the
 * statements before it that control can leave normally, then in the heads of the statements around it. A site in a
 * branch that returns, or inside a closure, never runs before the exit, so it never accounts for one.
 */
function exitsOf(
	root: FunctionNode,
	accounting: readonly Accounting[],
): { kind: string; line: number; by?: Accounting }[] {
	const parents = new Map<t.Node, t.Node>();
	const index = (node: t.Node): void => {
		for (const child of childrenOf(node)) {
			parents.set(child, node);
			index(child);
		}
	};
	index(root);
	const own = accounting.filter(site => site.owner === root);
	const within = (node: t.Node | null | undefined): Accounting[] =>
		node ? own.filter(site => site.node.start! >= node.start! && site.node.end! <= node.end!) : [];
	const reachable = (node: t.Node): Accounting[] => {
		switch (node.type) {
			case "ReturnStatement":
			case "ThrowStatement":
				return [];
			case "BlockStatement":
				return node.body.flatMap(reachable);
			case "IfStatement":
				return [
					...within(node.test),
					...(completes(node.consequent) ? reachable(node.consequent) : []),
					...(node.alternate && completes(node.alternate) ? reachable(node.alternate) : []),
				];
			case "SwitchStatement":
				return [
					...within(node.discriminant),
					...node.cases.flatMap(entry =>
						entry.consequent.every(completes) ? entry.consequent.flatMap(reachable) : [],
					),
				];
			case "TryStatement":
				return [
					...(completes(node.block) ? reachable(node.block) : []),
					...(node.handler && completes(node.handler.body)
						? [...within(node.block), ...reachable(node.handler.body)]
						: []),
					...(node.finalizer ? reachable(node.finalizer) : []),
				];
			case "LabeledStatement":
				return reachable(node.body);
			default:
				return within(node);
		}
	};
	// The site that finishes last runs last: a call finishes after its arguments, so the outer of two nested calls.
	const last = (sites: readonly Accounting[]): Accounting | undefined =>
		sites.reduce<Accounting | undefined>(
			(best, site) =>
				!best ||
				site.node.end! > best.node.end! ||
				(site.node.end === best.node.end && site.node.start! < best.node.start!)
					? site
					: best,
			undefined,
		);
	const before = (list: readonly t.Node[], at: number): Accounting | undefined => {
		for (let i = at - 1; i >= 0; i--) {
			const found = last(reachable(list[i]!));
			if (found) return found;
		}
		return undefined;
	};
	const classify = (exit: t.Node): Accounting | undefined => {
		if (exit.type === "ReturnStatement" || exit.type === "ThrowStatement") {
			const found = last(within(exit.argument));
			if (found) return found;
		}
		let child = exit;
		for (let parent = parents.get(child); parent && parent !== root; child = parent, parent = parents.get(child)) {
			let found: Accounting | undefined;
			switch (parent.type) {
				case "BlockStatement":
					found = before(parent.body, parent.body.indexOf(child as t.Statement));
					break;
				case "SwitchCase":
					found = before(parent.consequent, parent.consequent.indexOf(child as t.Statement));
					break;
				case "IfStatement":
					found = last(within(parent.test));
					break;
				case "SwitchStatement":
					found = last(within(parent.discriminant));
					break;
				case "TryStatement":
					found =
						child === parent.handler
							? last(within(parent.block))
							: child === parent.finalizer
								? last([...within(parent.block), ...within(parent.handler)])
								: undefined;
					break;
				case "ForStatement":
					found = last([...within(parent.init), ...within(parent.test)]);
					break;
				case "ForOfStatement":
				case "ForInStatement":
					found = last(within(parent.right));
					break;
				case "WhileStatement":
				case "DoWhileStatement":
					found = last(within(parent.test));
					break;
			}
			if (found) return found;
		}
		return undefined;
	};
	const exits: { kind: string; line: number; by?: Accounting }[] = [];
	const ownerOf = (node: t.Node): t.Node | undefined => {
		let at = parents.get(node);
		while (at && !isFunction(at)) at = parents.get(at);
		return at;
	};
	const collect = (node: t.Node): void => {
		if ((node.type === "ReturnStatement" || node.type === "ThrowStatement") && ownerOf(node) === root) {
			const kind =
				node.type === "ThrowStatement"
					? "throw"
					: !node.argument
						? "return nothing"
						: node.argument.type === "BooleanLiteral"
							? `return ${node.argument.value}`
							: "return value";
			exits.push({ kind, line: node.loc?.start.line ?? 0, by: classify(node) });
		}
		for (const child of childrenOf(node)) if (!isFunction(child)) collect(child);
	};
	if (root.body.type !== "BlockStatement") return exits;
	collect(root.body);
	if (completes(root.body)) {
		exits.push({
			kind: "end",
			line: root.body.loc?.end.line ?? 0,
			by: before(root.body.body, root.body.body.length),
		});
	}
	return exits;
}

/** Every string literal in a call's arguments, in source order: a conditional's two arms both count. */
export function stringArguments(call: CallSite): string[] {
	const literals: string[] = [];
	const walk = (node: t.Node): void => {
		if (node.type === "StringLiteral") literals.push(node.value);
		for (const child of childrenOf(node)) walk(child);
	};
	for (const argument of call.node.arguments) walk(argument);
	return literals;
}

/** The title of every `it(…)` row a test module declares with literal text. */
export function rowTitles(testSource: string): string[] {
	const titles: string[] = [];
	const walk = (node: t.Node): void => {
		if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "it") {
			const title = node.arguments[0];
			if (title?.type === "StringLiteral") titles.push(title.value);
			else if (title?.type === "TemplateLiteral" && title.expressions.length === 0) {
				titles.push(title.quasis.map(quasi => quasi.value.cooked ?? "").join(""));
			}
		}
		for (const child of childrenOf(node)) walk(child);
	};
	walk(parseTypeScript(testSource).program);
	return titles;
}
