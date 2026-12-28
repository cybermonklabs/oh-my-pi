// Which expressions of a file hold an object of one kind (a session manager, the IRC bus, a job manager), for the
// omp rules that key a call on the type of its receiver. Not a rule: the plugin loads only `rules/<name>.mjs`.
//
// oxlint gives a JS plugin no type information, so the type is read from the file itself. An expression holds the
// kind when it is:
// - a name or a property (the last name of a member chain) that `names` matches, other than a listed type itself
//   (`SessionManager.open(` is a static call, not a call on a manager);
// - a name, a property, a function or a method declared with a type that mentions a listed type anywhere: alone, in
//   a union or an intersection, as a type argument at any depth (`Pick<SessionManager, "branch">`,
//   `Promise<Omit<IrcBus, "x">>`), an array's element, a member of a type literal, a function type's parameter or
//   result, or through a type alias, an interface (its `extends` and its members), a class's `extends` and
//   `implements`, or a type parameter's constraint or default of the file, to any depth (`journal: Journal` with
//   `type Journal = Pick<SessionManager, "branch">`); a listed type imported under another name included;
// - a name or a property given such an expression (`const journal = destination.manager`, `this.#bus = bus`,
//   `const { manager: journal } = destination`), through any number of steps;
// - `new <Type>(…)`, or a call of a listed type's static member (`IrcBus.global()`, `SessionManager.open(…)`);
// - a call of a member that `calls` (optional) names, on any receiver (`manager.getJob(id)` for a job row);
// - `a ?? b`, `a || b` or `c ? a : b` when one side holds it, and `await a`;
// - with `elements` (optional), an element of one that holds it: `for (const job of jobs)`, `jobs[i]`, and a
//   parameter declared without a type of a callback handed to a call on it (`jobs.map(job => …)`).
// A type the file cannot show to name no listed type is `unresolved(expression)`: one whose value may be a type
// imported from another file (`journal: SessionJournal`, `bus: Pick<ImportedBus, "send">`, `Journal | undefined`),
// `typeof x`, `import("…")` or `any`, itself or through a union, an intersection, a type argument, an element, an
// alias or an interface's `extends` (a member of a type literal or an interface is not the value). A rule reports a
// guarded call on such a receiver: the type may be the kind. `others` names the types of other files a rule knows
// are not the kind, each with why.
// With `exact`, a type holds the kind only when it is a listed type, alone or in a union or intersection: for a rule
// whose receiver of the kind is exempt from a check, so a wider match would hide a call.
// What it cannot see: an object that reaches a name through a call whose result type the file does not declare
// (`store.load(info)`); without `elements`, a callback's parameter declared without a type
// (`managers.forEach(m => …)`) and an element of a collection (`managers[0]`); and a type that holds the kind by its
// shape alone, naming no listed type (`journal: { branch(id: string): void }`). Names are read file-wide, not by
// scope.
import { keyName, unwrap } from "./class-members.mjs";

/** Whether the type annotation (or type) `node` is one of `types`, alone or in a union or intersection. */
function isType(node, types) {
	const type = node?.type === "TSTypeAnnotation" ? node.typeAnnotation : node;
	if (!type) return false;
	if (type.type === "TSTypeReference") {
		const name = type.typeName;
		if (name.type === "Identifier") return types.has(name.name);
		return name.type === "TSQualifiedName" && types.has(name.right.name);
	}
	if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
		return type.types.some(member => isType(member, types));
	}
	return type.type === "TSTypeOperator" && isType(type.typeAnnotation, types);
}

/** The keys of a node that are no child of it. */
const NOT_CHILDREN = new Set(["parent", "range", "loc", "start", "end"]);

/** The child nodes of `node`, any key. */
function childrenOf(node) {
	const children = [];
	for (const key of Object.keys(node)) {
		if (NOT_CHILDREN.has(key)) continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) if (typeof item?.type === "string") children.push(item);
		} else if (typeof value?.type === "string") children.push(value);
	}
	return children;
}

/** The first name of a type name or an entity (`a` of `a.b.c`). */
function rootName(name) {
	let node = name;
	while (node?.type === "TSQualifiedName") node = node.left;
	while (node?.type === "MemberExpression") node = node.object;
	return node?.type === "Identifier" ? node.name : undefined;
}

/** The last name of a type name (`c` of `a.b.c`). */
function lastName(name) {
	if (name?.type === "Identifier") return name.name;
	if (name?.type === "TSQualifiedName") return name.right.name;
	return undefined;
}

/** The parts of a type its value may be: a part that is the kind makes the whole the kind. */
function valueParts(type) {
	switch (type.type) {
		case "TSTypeAnnotation":
		case "TSParenthesizedType":
		case "TSOptionalType":
		case "TSRestType":
			return [type.typeAnnotation];
		case "TSTypeOperator":
			return type.operator === "keyof" ? [] : [type.typeAnnotation];
		case "TSUnionType":
		case "TSIntersectionType":
			return type.types;
		case "TSArrayType":
			return [type.elementType];
		case "TSTupleType":
			return type.elementTypes;
		case "TSNamedTupleMember":
			return [type.elementType];
		case "TSIndexedAccessType":
			return [type.objectType];
		case "TSConditionalType":
			return [type.trueType, type.falseType];
		case "TSTypeAliasDeclaration":
			return [type.typeAnnotation];
		case "TSInterfaceDeclaration":
			return type.extends ?? [];
		case "TSTypeParameter":
			return [type.constraint, type.default];
		case "TSTypeReference":
		case "TSInterfaceHeritage":
		case "TSClassImplements":
			return (type.typeArguments ?? type.typeParameters)?.params ?? [];
		default:
			return [];
	}
}

/**
 * What a type reads as against `types`. `mentions` when a listed type is named anywhere in it: a type argument at
 * any depth, an array's element, a member of a type literal or an interface, a function type's parameter or result,
 * through the file's own declarations. Else `unresolved`: the first part its value may be (itself, a member of a
 * union or an intersection, a type argument, an element, what an alias or an interface's `extends` names) that the
 * file cannot show: a type imported from another file, `typeof x`, `import("…")`, `any`. `follow(name)` reads a
 * type the file declares, `{ mentions, unresolved }` (undefined for a name it does not); a name the file neither
 * declares nor imports (`imported`) is a global (`Pick`, `Promise`, `Record`), whose type arguments are read like
 * any others; a name of `others` is a type the rule knows is not the kind.
 */
function readType(node, types, follow, imported, others) {
	/** the listed type, the file's declaration or the import a reference names */
	const referenced = current => {
		const name = current.typeName ?? current.expression;
		if (types.has(lastName(name) ?? rootName(name))) return { mentions: true };
		if (others.has(lastName(name) ?? rootName(name))) return {};
		const root = rootName(name);
		const declared = root === undefined ? undefined : follow(root);
		// `Namespace.Type` of the file's own namespace: the rule reads no namespace's members.
		if (declared && name?.type !== "Identifier") return { unresolved: current };
		if (declared) return declared;
		return root !== undefined && imported.has(root) ? { unresolved: current } : {};
	};
	const isReference = current =>
		current.type === "TSTypeReference" ||
		current.type === "TSInterfaceHeritage" ||
		current.type === "TSClassImplements";
	const mentions = current => {
		if (!current) return false;
		if (isReference(current) && referenced(current).mentions) return true;
		return childrenOf(current).some(mentions);
	};
	const unresolved = current => {
		if (!current) return undefined;
		if (current.type === "TSTypeQuery") return others.has(rootName(current.exprName)) ? undefined : current;
		if (current.type === "TSImportType" || current.type === "TSAnyKeyword") return current;
		if (isReference(current)) {
			const found = referenced(current).unresolved;
			if (found) return found;
		}
		for (const part of valueParts(current)) {
			const found = unresolved(part);
			if (found) return found;
		}
		return undefined;
	};
	if (mentions(node)) return { mentions: true };
	return { unresolved: unresolved(node) };
}

/** The property name a member expression reads (`a.b`, `a?.b`, `a.#b`, `a["b"]`); undefined otherwise. */
function propertyName(node) {
	return node?.type === "MemberExpression" ? keyName(node.property, node.computed) : undefined;
}

/** The casts that give an expression a type: `x as T`, `<T>x`. */
const CASTS = new Set(["TSAsExpression", "TSTypeAssertion"]);
/** The wrappers that keep an expression's value and type: `x!`, `x satisfies T`, `(x)`, `a?.b`. */
const WRAPPERS = new Set([
	"TSNonNullExpression",
	"TSSatisfiesExpression",
	"ParenthesizedExpression",
	"ChainExpression",
]);

/**
 * A tracker for one kind of object. `types` are the type names that declare it, `names` (optional) the names an
 * expression that holds it ends with, `calls` (optional) the members whose calls return it, `elements` whether an
 * element of an expression that holds it holds it too (a collection of the kind), `exact` whether only a listed type
 * itself declares it (not a type that mentions one), and `others` (optional) the names of types of other files the
 * rule knows are not the kind, each with why (a type the file cannot show is otherwise unresolved). Merge `visitors`
 * into the rule's visitors; call `holds(expression)` and `unresolved(expression)` once the walk is done (in
 * `Program:exit`).
 */
export function receiverTracker({ types, names = /(?!)/, calls = [], elements = false, exact = false, others = {} }) {
	const callNames = new Set(calls);
	const typeNames = new Set(types);
	const otherNames = new Set(Object.keys(others));
	/** [kind, name, annotation]: a name, property, function or method declared with a type */
	const declared = [];
	/** [kind, name, expression]: a name or property given an expression */
	const given = [];
	/** the file's own type declarations by name, each the nodes a reference to it reads */
	const local = new Map();
	/** the names the file imports */
	const importedNames = new Set();
	const held = { name: new Set(), prop: new Set(), fn: new Set(), method: new Set() };
	/** what is declared with a type the file cannot show to mention no listed type, with that part of the type */
	const unread = { name: new Map(), prop: new Map(), fn: new Map(), method: new Map() };
	let resolved = false;

	const giveFunction = (name, fn) => {
		if (fn?.returnType) declared.push(["fn", name, fn.returnType]);
	};
	const declareType = (name, ...nodes) => {
		if (!name) return;
		if (!local.has(name)) local.set(name, []);
		local.get(name).push(...nodes.filter(Boolean));
	};
	const declareClass = node => {
		// A class is the kind through what it extends and implements; its members are its own.
		const superClass = node.superClass;
		const heritage =
			superClass?.type === "Identifier" || superClass?.type === "MemberExpression"
				? {
						type: "TSTypeReference",
						typeName: superClass,
						typeArguments: node.superTypeArguments ?? node.superTypeParameters,
					}
				: undefined;
		declareType(node.id?.name, heritage, ...(node.implements ?? []));
	};
	/** each type the file declares, read once: in progress while it is read, so a cycle reads as nothing */
	const readLocal = new Map();
	const follow = name => {
		if (!local.has(name)) return undefined;
		if (!readLocal.has(name)) {
			readLocal.set(name, {});
			let read = {};
			for (const declaration of local.get(name)) {
				const next = readType(declaration, typeNames, follow, importedNames, otherNames);
				if (next.mentions) {
					read = next;
					break;
				}
				read = { unresolved: read.unresolved ?? next.unresolved };
			}
			readLocal.set(name, read);
		}
		return readLocal.get(name);
	};
	const readAnnotation = annotation =>
		exact
			? { mentions: isType(annotation, typeNames) }
			: readType(annotation, typeNames, follow, importedNames, otherNames);

	const visitors = {
		ImportSpecifier(node) {
			const imported = node.imported?.name ?? node.imported?.value;
			if (typeNames.has(imported)) typeNames.add(node.local.name);
			else importedNames.add(node.local.name);
		},
		ImportDefaultSpecifier(node) {
			importedNames.add(node.local.name);
		},
		ImportNamespaceSpecifier(node) {
			importedNames.add(node.local.name);
		},
		TSImportEqualsDeclaration(node) {
			importedNames.add(node.id.name);
		},
		TSTypeAliasDeclaration(node) {
			declareType(node.id.name, node);
		},
		TSInterfaceDeclaration(node) {
			declareType(node.id.name, node);
		},
		TSTypeParameter(node) {
			declareType(typeof node.name === "string" ? node.name : node.name?.name, node);
		},
		TSEnumDeclaration(node) {
			declareType(node.id.name);
		},
		TSModuleDeclaration(node) {
			if (node.id?.type === "Identifier") declareType(node.id.name);
		},
		ClassDeclaration: declareClass,
		ClassExpression: declareClass,
		Identifier(node) {
			if (node.typeAnnotation) declared.push(["name", node.name, node.typeAnnotation]);
		},
		ObjectPattern(node) {
			// `const { manager: journal } = destination` gives `journal` what `destination.manager` holds, and a
			// typed pattern (`({ journal }: { journal: SessionManager })`) what its member is declared with.
			const declarator =
				node.parent?.type === "VariableDeclarator" && node.parent.id === node ? node.parent : undefined;
			for (const property of node.properties) {
				if (property.type !== "Property") continue;
				const key = keyName(property.key, property.computed);
				const target = property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
				if (key === undefined || target?.type !== "Identifier") continue;
				given.push([
					"name",
					target.name,
					{
						type: "MemberExpression",
						object: declarator?.init,
						property: property.key,
						computed: property.computed,
					},
				]);
			}
		},
		TSParameterProperty(node) {
			const parameter = node.parameter?.type === "AssignmentPattern" ? node.parameter.left : node.parameter;
			if (parameter?.type === "Identifier" && parameter.typeAnnotation) {
				declared.push(["prop", parameter.name, parameter.typeAnnotation]);
			}
		},
		PropertyDefinition(node) {
			const key = keyName(node.key, node.computed);
			if (key === undefined) return;
			if (node.typeAnnotation) declared.push(["prop", key, node.typeAnnotation]);
			if (node.value) given.push(["prop", key, node.value]);
		},
		TSPropertySignature(node) {
			const key = keyName(node.key, node.computed);
			if (key !== undefined && node.typeAnnotation) declared.push(["prop", key, node.typeAnnotation]);
		},
		MethodDefinition(node) {
			const key = keyName(node.key, node.computed);
			if (key === undefined || !node.value?.returnType) return;
			// A getter is read as a property (`this.journal`), a method as a call (`this.journal()`).
			declared.push([node.kind === "get" ? "prop" : "method", key, node.value.returnType]);
		},
		TSMethodSignature(node) {
			const key = keyName(node.key, node.computed);
			if (key !== undefined && node.returnType) declared.push(["method", key, node.returnType]);
		},
		FunctionDeclaration(node) {
			if (node.id) giveFunction(node.id.name, node);
		},
		VariableDeclarator(node) {
			if (!node.init || node.id.type !== "Identifier") return;
			given.push(["name", node.id.name, node.init]);
			const init = unwrap(node.init);
			if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") {
				giveFunction(node.id.name, init);
			}
		},
		AssignmentExpression(node) {
			if (node.operator !== "=" && node.operator !== "??=" && node.operator !== "||=") return;
			const left = unwrap(node.left);
			if (left?.type === "Identifier") given.push(["name", left.name, node.right]);
			else {
				const key = propertyName(left);
				if (key !== undefined) given.push(["prop", key, node.right]);
			}
		},
	};
	if (elements) {
		/** An untyped parameter of a callback handed to a call on `receiver` is given an element of it. */
		const giveCallbackParams = node => {
			const call = node.parent;
			if (call?.type !== "CallExpression" || !call.arguments.includes(node)) return;
			const callee = unwrap(call.callee);
			if (callee?.type !== "MemberExpression") return;
			for (const param of node.params) {
				const target = param.type === "AssignmentPattern" ? param.left : param;
				if (target?.type === "Identifier" && !target.typeAnnotation) {
					given.push(["name", target.name, { type: "ElementOf", argument: callee.object }]);
				}
			}
		};
		visitors.ArrowFunctionExpression = giveCallbackParams;
		visitors.FunctionExpression = giveCallbackParams;
		visitors.ForOfStatement = node => {
			const declaration = node.left;
			const id = declaration?.type === "VariableDeclaration" ? declaration.declarations[0]?.id : unwrap(declaration);
			if (id?.type === "Identifier") given.push(["name", id.name, { type: "ElementOf", argument: node.right }]);
		};
	}

	/**
	 * What `expression` reads as by `table` (`held`: whether it holds the kind; `unread`: the part of its type the
	 * file cannot show, or undefined), by its name, the property it reads, the call it makes or its cast.
	 */
	function lookup(table, expression) {
		const has = (set, key) => (table === held ? set.has(key) : set.get(key));
		let node = expression;
		// Each wrapper in turn: a cast that mentions a listed type holds the kind; one the file cannot show is unread.
		while (node) {
			if (CASTS.has(node.type)) {
				const read = exact ? {} : readAnnotation(node.typeAnnotation);
				if (read.mentions) return table === held;
				if (table === unread && read.unresolved) return read.unresolved;
				node = node.expression;
			} else if (WRAPPERS.has(node.type)) node = node.expression;
			else if (node.type === "AwaitExpression") node = node.argument;
			else break;
		}
		if (!node) return undefined;
		switch (node.type) {
			case "Identifier":
				if (typeNames.has(node.name)) return undefined;
				if (table === held && names.test(node.name)) return true;
				return has(table.name, node.name);
			case "MemberExpression": {
				const key = propertyName(node);
				if (key !== undefined) return (table === held && names.test(key)) || has(table.prop, key);
				// `jobs[i]`: an element of a collection that holds the kind.
				return elements && node.computed ? lookup(table, node.object) : undefined;
			}
			case "ElementOf":
				return lookup(table, node.argument);
			case "ConditionalExpression":
				return lookup(table, node.consequent) || lookup(table, node.alternate);
			case "LogicalExpression":
				return lookup(table, node.left) || lookup(table, node.right);
			case "NewExpression": {
				const callee = unwrap(node.callee);
				return table === held && callee?.type === "Identifier" && typeNames.has(callee.name);
			}
			case "CallExpression": {
				const callee = unwrap(node.callee);
				if (callee?.type === "Identifier") return has(table.fn, callee.name);
				if (callee?.type !== "MemberExpression") return undefined;
				const object = unwrap(callee.object);
				if (table === held && object?.type === "Identifier" && typeNames.has(object.name)) return true;
				const key = propertyName(callee);
				if (key === undefined) return undefined;
				return (table === held && callNames.has(key)) || has(table.method, key);
			}
			default:
				return undefined;
		}
	}

	function resolve() {
		if (resolved) return;
		resolved = true;
		for (const [kind, name, annotation] of declared) {
			const read = readAnnotation(annotation);
			if (read.mentions) held[kind].add(name);
			else if (read.unresolved && !unread[kind].has(name)) unread[kind].set(name, read.unresolved);
		}
		for (let changed = true; changed;) {
			changed = false;
			for (const [kind, name, expression] of given) {
				if (!held[kind].has(name) && lookup(held, expression)) {
					held[kind].add(name);
					changed = true;
				}
			}
		}
		for (let changed = true; changed;) {
			changed = false;
			for (const [kind, name, expression] of given) {
				if (held[kind].has(name) || unread[kind].has(name)) continue;
				const part = lookup(unread, expression);
				if (part) {
					unread[kind].set(name, part);
					changed = true;
				}
			}
		}
	}

	return {
		visitors,
		/** Whether `expression` holds an object of the kind; read it once the walk is done. */
		holds(expression) {
			resolve();
			return Boolean(lookup(held, expression));
		},
		/**
		 * The part of the type of `expression` that the file cannot show to name no listed type (a type imported from
		 * another file, `typeof x`, `import("…")`, `any`), when it does not hold the kind; undefined otherwise.
		 */
		unresolved(expression) {
			resolve();
			return lookup(held, expression) ? undefined : lookup(unread, expression) || undefined;
		},
	};
}
