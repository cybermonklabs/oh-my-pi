// Which expressions of a file hold an object of one kind (a session manager, the IRC bus, a job manager), for the
// omp rules that key a call on the type of its receiver. Not a rule: the plugin loads only `rules/<name>.mjs`.
//
// oxlint gives a JS plugin no type information, so the type is read from the file itself. An expression holds the
// kind when it is:
// - a name or a property (the last name of a member chain) that `names` matches, other than a listed type itself
//   (`SessionManager.open(` is a static call, not a call on a manager);
// - a name, a property, a function or a method declared with a listed type (`journal: SessionManager`,
//   `get bus(): IrcBus`), a listed type imported under another name included;
// - a name or a property given such an expression (`const journal = destination.manager`, `this.#bus = bus`,
//   `const { manager: journal } = destination`), through any number of steps;
// - `new <Type>(…)`, or a call of a listed type's static member (`IrcBus.global()`, `SessionManager.open(…)`);
// - a call of a member that `calls` (optional) names, on any receiver (`manager.getJob(id)` for a job row);
// - `a ?? b`, `a || b` or `c ? a : b` when one side holds it, and `await a`;
// - with `elements` (optional), an element of one that holds it: `for (const job of jobs)`, `jobs[i]`, and a
//   parameter declared without a type of a callback handed to a call on it (`jobs.map(job => …)`).
// What it cannot see: an object that reaches a name through a call whose result type the file does not declare
// (`store.load(info)`); without `elements`, a callback's parameter declared without a type
// (`managers.forEach(m => …)`) and an element of a collection (`managers[0]`); and a type the file names through a
// generic (`Promise<SessionManager>`). Names are read file-wide, not by scope.
import { keyName, unwrap } from "./class-members.mjs";

/** Whether the type annotation (or type) `node` names one of `types`, alone or in a union or intersection. */
function namesType(node, types) {
	const type = node?.type === "TSTypeAnnotation" ? node.typeAnnotation : node;
	if (!type) return false;
	if (type.type === "TSTypeReference") {
		const name = type.typeName;
		if (name.type === "Identifier") return types.has(name.name);
		return name.type === "TSQualifiedName" && types.has(name.right.name);
	}
	if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
		return type.types.some(member => namesType(member, types));
	}
	return type.type === "TSTypeOperator" && namesType(type.typeAnnotation, types);
}

/** The property name a member expression reads (`a.b`, `a?.b`, `a.#b`, `a["b"]`); undefined otherwise. */
function propertyName(node) {
	return node?.type === "MemberExpression" ? keyName(node.property, node.computed) : undefined;
}

/**
 * A tracker for one kind of object. `types` are the type names that declare it, `names` (optional) the names an
 * expression that holds it ends with, `calls` (optional) the members whose calls return it, and `elements` whether
 * an element of an expression that holds it holds it too (a collection of the kind). Merge `visitors` into the
 * rule's visitors; call `holds(expression)` once the walk is done (in `Program:exit`).
 */
export function receiverTracker({ types, names = /(?!)/, calls = [], elements = false }) {
	const callNames = new Set(calls);
	const typeNames = new Set(types);
	/** [kind, name, annotation]: a name, property, function or method declared with a type */
	const declared = [];
	/** [kind, name, expression]: a name or property given an expression */
	const given = [];
	const held = { name: new Set(), prop: new Set(), fn: new Set(), method: new Set() };
	let resolved = false;

	const giveFunction = (name, fn) => {
		if (fn?.returnType) declared.push(["fn", name, fn.returnType]);
	};

	const visitors = {
		ImportSpecifier(node) {
			const imported = node.imported?.name ?? node.imported?.value;
			if (typeNames.has(imported)) typeNames.add(node.local.name);
		},
		Identifier(node) {
			if (node.typeAnnotation) declared.push(["name", node.name, node.typeAnnotation]);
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
			if (!node.init) return;
			if (node.id.type === "Identifier") {
				given.push(["name", node.id.name, node.init]);
				const init = unwrap(node.init);
				if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") {
					giveFunction(node.id.name, init);
				}
				return;
			}
			if (node.id.type !== "ObjectPattern") return;
			for (const property of node.id.properties) {
				if (property.type !== "Property") continue;
				const key = keyName(property.key, property.computed);
				const target = property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
				if (key === undefined || target?.type !== "Identifier") continue;
				// `const { manager: journal } = destination` gives `journal` what `destination.manager` holds.
				given.push([
					"name",
					target.name,
					{ type: "MemberExpression", object: node.init, property: property.key, computed: property.computed },
				]);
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

	function holdsNow(expression) {
		let node = unwrap(expression);
		while (node?.type === "AwaitExpression") node = unwrap(node.argument);
		if (!node) return false;
		switch (node.type) {
			case "Identifier":
				if (typeNames.has(node.name)) return false;
				return names.test(node.name) || held.name.has(node.name);
			case "MemberExpression": {
				const key = propertyName(node);
				if (key !== undefined) return names.test(key) || held.prop.has(key);
				// `jobs[i]`: an element of a collection that holds the kind.
				return elements && node.computed && holdsNow(node.object);
			}
			case "ElementOf":
				return holdsNow(node.argument);
			case "ConditionalExpression":
				return holdsNow(node.consequent) || holdsNow(node.alternate);
			case "LogicalExpression":
				return holdsNow(node.left) || holdsNow(node.right);
			case "NewExpression": {
				const callee = unwrap(node.callee);
				return callee?.type === "Identifier" && typeNames.has(callee.name);
			}
			case "CallExpression": {
				const callee = unwrap(node.callee);
				if (callee?.type === "Identifier") return held.fn.has(callee.name);
				if (callee?.type !== "MemberExpression") return false;
				const object = unwrap(callee.object);
				if (object?.type === "Identifier" && typeNames.has(object.name)) return true;
				const key = propertyName(callee);
				return key !== undefined && (held.method.has(key) || callNames.has(key));
			}
			default:
				return false;
		}
	}

	function resolve() {
		if (resolved) return;
		resolved = true;
		for (const [kind, name, annotation] of declared) {
			if (namesType(annotation, typeNames)) held[kind].add(name);
		}
		for (let changed = true; changed;) {
			changed = false;
			for (const [kind, name, expression] of given) {
				if (!held[kind].has(name) && holdsNow(expression)) {
					held[kind].add(name);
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
			return holdsNow(expression);
		},
	};
}
