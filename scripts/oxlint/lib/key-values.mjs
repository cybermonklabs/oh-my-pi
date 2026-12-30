// Which strings an expression may hold, read from the file alone, for the omp rules that must tell a computed member
// read of a named member (`row[field]`) from any other. Not a rule: the plugin loads only `rules/<name>.mjs`.
//
// A value is the set of strings the expression may be, each a pattern of text and gaps (a gap is any text at all),
// and whether it may be something other than a string that names no member a rule asks about (a number, a boolean,
// a symbol, `null`, `undefined`). It is read FAIL CLOSED: what the file does not show is any string. So:
// - a string literal, a template literal and `+` give their text, a template's or a sum's unknown parts gaps
//   (`\`${id}:${field}\`` may be any text with a `:` in it);
// - arithmetic, comparisons, `typeof`, `++`, `Symbol(…)`, `Number(…)`, `Math.*(…)` and `.indexOf(` give no name;
// - `a ? b : c`, `a ?? b`, `a || b` and `a && b` may be either side;
// - a name is what every binding of it in the file may give it, read file-wide, not by scope: a `const`, `let` or
//   `var` its initializer, an assignment its value, a parameter its declared type, an element of `for (… of x)`
//   an element of `x` (an array literal, a name bound to one, or a declared array, tuple or set type), and the second
//   parameter of an untyped callback of `.map`, `.filter`, `.some`, `.every`, `.find`, `.findIndex`, `.findLast`,
//   `.findLastIndex` and `.flatMap` (the third of `.reduce` and `.reduceRight`) an index;
// - a declared type gives what it admits: `string` any text, a string literal type its text, a template literal type
//   its pattern, a union any member, `keyof` a type literal or interface of the file its keys, a type alias of the
//   file what it names, `typeof x` what `x` holds; number, boolean, symbol, `null`, `undefined` and `never` no name.
// Anything else is any string: a call result, a member read, a cast's operand read through its type (a cast is not
// trusted: `field as "id"` holds what `field` holds), a destructured name, a `for … in` key, an import, a parameter
// without a type, a type the file does not declare. `spells(value, names)` says which of `names` the value may be:
// `exact` the names a gap-free pattern spells, `open` whether a pattern with a gap may spell one.
import { keyName, unwrap } from "./class-members.mjs";

/** A gap in a pattern: any text. */
const GAP = null;
/** More patterns than this make the value any string. */
const MAX_PATTERNS = 64;

const value = (strings, other) => ({ strings, other });
const ANY = value([[GAP]], true);
const ANY_STRING = value([[GAP]], false);
const NO_NAME = value([], true);
const NOTHING = value([], false);
const text = s => value([[s]], false);

/** A pattern with adjacent texts merged, adjacent gaps merged and empty texts dropped. */
function normalize(parts) {
	const out = [];
	for (const part of parts) {
		if (part === "") continue;
		const last = out.at(-1);
		if (part === GAP && last === GAP) continue;
		if (part !== GAP && typeof last === "string") out[out.length - 1] = last + part;
		else out.push(part);
	}
	return out;
}

const patternKey = parts => JSON.stringify(parts);

function union(...values) {
	const seen = new Map();
	let other = false;
	for (const v of values) {
		other ||= v.other;
		for (const parts of v.strings) seen.set(patternKey(parts), parts);
	}
	if (seen.size > MAX_PATTERNS) return value([[GAP]], other);
	return value([...seen.values()], other);
}

/** The strings `v` turns into where it is made a string (a template, a sum with a string): a non-string is a gap. */
function stringified(v) {
	return value(v.other ? [...v.strings, [GAP]] : v.strings, false);
}

/** `a + b`: a number when neither side may be a string, else the concatenation of each pair with a string side. */
function sum(a, b) {
	const all = v => stringified(v).strings;
	const pairs = [];
	for (const x of a.strings) for (const y of all(b)) pairs.push(normalize([...x, ...y]));
	for (const x of all(a)) for (const y of b.strings) pairs.push(normalize([...x, ...y]));
	return union(value(pairs, a.other && b.other));
}

/** Concatenation of string values in order (a template's parts). */
function concat(values) {
	let parts = [[]];
	for (const v of values) {
		const next = [];
		for (const left of parts) for (const right of stringified(v).strings) next.push(normalize([...left, ...right]));
		parts = next;
		if (parts.length > MAX_PATTERNS) parts = [[GAP]];
	}
	return union(value(parts, false));
}

function matches(parts, name) {
	const source = parts.map(part => (part === GAP ? "[\\s\\S]*" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	return new RegExp(`^${source.join("")}$`).test(name);
}

/**
 * Which of `names` the value may spell: `exact`, the names a pattern without gaps spells; `open`, whether a pattern
 * with a gap may spell one of them (the value is then one the rule cannot read).
 */
export function spells(v, names) {
	const exact = new Set();
	let open = false;
	for (const parts of v.strings) {
		const closed = !parts.includes(GAP);
		for (const name of names) {
			if (!matches(parts, name)) continue;
			if (closed) exact.add(name);
			else open = true;
		}
	}
	return { exact, open };
}

/** The callbacks whose untyped parameter at this position is an index, by method name. */
const INDEX_PARAMETER = {
	map: 1,
	filter: 1,
	some: 1,
	every: 1,
	find: 1,
	findIndex: 1,
	findLast: 1,
	findLastIndex: 1,
	flatMap: 1,
	reduce: 2,
	reduceRight: 2,
};
const NUMBER_CALLS = new Set(["Number", "parseInt", "parseFloat", "Boolean", "Symbol", "isNaN", "isFinite"]);
const NUMBER_OBJECTS = new Set(["Math", "Number", "Symbol", "Date"]);
const NUMBER_METHODS = new Set([
	"indexOf",
	"lastIndexOf",
	"findIndex",
	"findLastIndex",
	"charCodeAt",
	"codePointAt",
	"search",
	"localeCompare",
]);
const TYPEOF_RESULTS = union(
	...["string", "number", "bigint", "boolean", "symbol", "undefined", "object", "function"].map(text),
);
const NO_NAME_TYPES = new Set([
	"TSNumberKeyword",
	"TSBigIntKeyword",
	"TSBooleanKeyword",
	"TSSymbolKeyword",
	"TSUndefinedKeyword",
	"TSNullKeyword",
	"TSVoidKeyword",
]);

/** The expression under parentheses, `x!`, `x satisfies T`, optional chains and casts (a cast's type is not trusted). */
function operand(node) {
	let current = unwrap(node);
	while (current?.type === "TSAsExpression" || current?.type === "TSTypeAssertion")
		current = unwrap(current.expression);
	return current;
}

/** The type of a type annotation node, or the type itself. */
const typeOf = node => (node?.type === "TSTypeAnnotation" ? node.typeAnnotation : node);

/**
 * A reader of the values a file's expressions may hold. Merge `visitors` into the rule's visitors; call
 * `valueOf(node)` once the walk is done (in `Program:exit`).
 */
export function keyValues() {
	/** name → the bindings that give it a value: `{ expr }`, `{ type }`, `{ elementsOf }`, `{ sumOf }`, or `{ value }` */
	const bindings = new Map();
	/** type alias name → its type; interface name → its declaration */
	const aliases = new Map();
	const interfaces = new Map();
	const bind = (name, binding) => {
		if (!bindings.has(name)) bindings.set(name, []);
		bindings.get(name).push(binding);
	};
	/** Every name a pattern binds is any value: a destructured name is not read. */
	const bindPattern = (pattern, binding) => {
		if (!pattern) return;
		if (pattern.type === "Identifier") bind(pattern.name, binding);
		else if (pattern.type === "AssignmentPattern") bindPattern(pattern.left, { value: ANY });
		else if (pattern.type === "RestElement") bindPattern(pattern.argument, { value: ANY });
		else if (pattern.type === "ArrayPattern")
			for (const element of pattern.elements) bindPattern(element, { value: ANY });
		else if (pattern.type === "ObjectPattern") {
			for (const property of pattern.properties) {
				bindPattern(property.type === "Property" ? property.value : property, { value: ANY });
			}
		}
	};
	const bindParam = (fn, param, index) => {
		const target = param.type === "TSParameterProperty" ? param.parameter : param;
		if (target?.type === "Identifier") {
			if (target.typeAnnotation) bind(target.name, { type: target.typeAnnotation });
			else bind(target.name, { value: isIndexParameter(fn, index) ? NO_NAME : ANY });
			return;
		}
		if (target?.type === "AssignmentPattern" && target.left.type === "Identifier") {
			bind(target.left.name, target.left.typeAnnotation ? { type: target.left.typeAnnotation } : { value: ANY });
			return;
		}
		bindPattern(target, { value: ANY });
	};
	const bindFunction = node => {
		node.params.forEach((param, index) => bindParam(node, param, index));
	};

	const visitors = {
		VariableDeclarator(node) {
			const declaration = node.parent;
			const loop = declaration?.parent;
			if (
				(loop?.type === "ForOfStatement" || loop?.type === "ForInStatement") &&
				loop.left === declaration &&
				node.id.type === "Identifier"
			) {
				bind(node.id.name, loop.type === "ForOfStatement" ? { elementsOf: loop.right } : { value: ANY });
				return;
			}
			if (node.id.type !== "Identifier") {
				bindPattern(node.id, { value: ANY });
				return;
			}
			if (node.init) bind(node.id.name, { expr: node.init });
			else if (node.id.typeAnnotation) bind(node.id.name, { type: node.id.typeAnnotation });
			else bind(node.id.name, { value: NO_NAME });
		},
		FunctionDeclaration(node) {
			if (node.id) bind(node.id.name, { value: ANY });
			bindFunction(node);
		},
		FunctionExpression: bindFunction,
		ArrowFunctionExpression: bindFunction,
		ClassDeclaration(node) {
			if (node.id) bind(node.id.name, { value: ANY });
		},
		CatchClause(node) {
			bindPattern(node.param, { value: ANY });
		},
		ImportSpecifier(node) {
			bind(node.local.name, { value: ANY });
		},
		ImportDefaultSpecifier(node) {
			bind(node.local.name, { value: ANY });
		},
		ImportNamespaceSpecifier(node) {
			bind(node.local.name, { value: ANY });
		},
		TSEnumDeclaration(node) {
			bind(node.id.name, { value: ANY });
		},
		TSTypeAliasDeclaration(node) {
			aliases.set(node.id.name, node.typeAnnotation);
		},
		TSInterfaceDeclaration(node) {
			interfaces.set(node.id.name, node);
		},
		AssignmentExpression(node) {
			const left = unwrap(node.left);
			if (left?.type !== "Identifier") {
				if (left?.type === "ObjectPattern" || left?.type === "ArrayPattern") bindPattern(left, { value: ANY });
				return;
			}
			if (node.operator === "=" || node.operator === "??=" || node.operator === "||=" || node.operator === "&&=") {
				bind(left.name, { expr: node.right });
			} else if (node.operator === "+=") bind(left.name, { sumOf: [left.name, node.right] });
			else bind(left.name, { value: NO_NAME });
		},
		UpdateExpression(node) {
			const argument = unwrap(node.argument);
			if (argument?.type === "Identifier") bind(argument.name, { value: NO_NAME });
		},
		ForOfStatement(node) {
			const left = unwrap(node.left);
			if (left?.type === "Identifier") bind(left.name, { elementsOf: node.right });
			else if (left?.type === "ObjectPattern" || left?.type === "ArrayPattern") bindPattern(left, { value: ANY });
		},
		ForInStatement(node) {
			const left = unwrap(node.left);
			if (left?.type === "Identifier") bind(left.name, { value: ANY });
			else if (left?.type === "ObjectPattern" || left?.type === "ArrayPattern") bindPattern(left, { value: ANY });
		},
	};

	/** name → its value; filled by `resolve` */
	let env;

	function nameValue(name) {
		if (env.has(name)) return env.get(name);
		// A name the file never binds: a global.
		if (name === "undefined" || name === "NaN" || name === "Infinity") return NO_NAME;
		return ANY;
	}

	function evaluate(node) {
		const expression = unwrap(node);
		if (!expression) return ANY;
		// `x as const` keeps x's value; any other cast is read through to its operand.
		if (expression.type === "TSAsExpression" || expression.type === "TSTypeAssertion") {
			return evaluate(expression.expression);
		}
		switch (expression.type) {
			case "Literal":
				return typeof expression.value === "string"
					? text(expression.value)
					: expression.regex
						? text(`/${expression.regex.pattern}/${expression.regex.flags}`)
						: NO_NAME;
			case "TemplateLiteral": {
				const parts = [];
				expression.quasis.forEach((quasi, i) => {
					parts.push(text(quasi.value.cooked ?? quasi.value.raw));
					if (i < expression.expressions.length) parts.push(evaluate(expression.expressions[i]));
				});
				return concat(parts);
			}
			case "BinaryExpression":
				return expression.operator === "+" ? sum(evaluate(expression.left), evaluate(expression.right)) : NO_NAME;
			case "UnaryExpression":
				return expression.operator === "typeof" ? TYPEOF_RESULTS : NO_NAME;
			case "UpdateExpression":
				return NO_NAME;
			case "LogicalExpression":
				return union(evaluate(expression.left), evaluate(expression.right));
			case "ConditionalExpression":
				return union(evaluate(expression.consequent), evaluate(expression.alternate));
			case "SequenceExpression":
				return evaluate(expression.expressions.at(-1));
			case "AssignmentExpression":
				return expression.operator === "=" ? evaluate(expression.right) : ANY;
			case "Identifier":
				return nameValue(expression.name);
			case "MemberExpression": {
				const object = operand(expression.object);
				// `Symbol.iterator` and its kind are symbols.
				return object?.type === "Identifier" && object.name === "Symbol" ? NO_NAME : ANY;
			}
			case "CallExpression": {
				const callee = operand(expression.callee);
				if (callee?.type === "Identifier") {
					if (NUMBER_CALLS.has(callee.name)) return NO_NAME;
					if (callee.name === "String") {
						return expression.arguments.length === 0 ? text("") : stringified(evaluate(expression.arguments[0]));
					}
					return ANY;
				}
				if (callee?.type === "MemberExpression") {
					const object = operand(callee.object);
					if (object?.type === "Identifier" && NUMBER_OBJECTS.has(object.name)) return NO_NAME;
					const name = callee.computed ? undefined : keyName(callee.property, false);
					if (name !== undefined && NUMBER_METHODS.has(name)) return NO_NAME;
				}
				return ANY;
			}
			default:
				return ANY;
		}
	}

	/** The values a `for (… of x)` loop gives each item. */
	function elementsOf(node, seen = new Set()) {
		const expression = operand(node);
		if (!expression) return ANY;
		if (expression.type === "ArrayExpression") {
			return union(
				NOTHING,
				...expression.elements.map(element =>
					element === null
						? NO_NAME
						: element.type === "SpreadElement"
							? elementsOf(element.argument, seen)
							: evaluate(element),
				),
			);
		}
		if (expression.type === "NewExpression") {
			const callee = operand(expression.callee);
			if (callee?.type === "Identifier" && callee.name === "Set") {
				return expression.arguments.length === 0 ? NOTHING : elementsOf(expression.arguments[0], seen);
			}
			return ANY;
		}
		if (expression.type === "Identifier") {
			const list = bindings.get(expression.name);
			if (!list || seen.has(expression.name)) return ANY;
			seen.add(expression.name);
			const values = list.map(binding => {
				if (binding.expr) return elementsOf(binding.expr, seen);
				if (binding.type) return elementType(typeOf(binding.type), new Set());
				return ANY;
			});
			seen.delete(expression.name);
			return union(NOTHING, ...values);
		}
		return ANY;
	}

	/** The values an element of a declared iterable type may hold. */
	function elementType(type, seen) {
		if (!type) return ANY;
		switch (type.type) {
			case "TSArrayType":
				return typeValue(type.elementType, seen);
			case "TSTypeOperator":
				return type.operator === "readonly" ? elementType(type.typeAnnotation, seen) : ANY;
			case "TSParenthesizedType":
				return elementType(type.typeAnnotation, seen);
			case "TSTupleType":
				return union(
					NOTHING,
					...type.elementTypes.map(element =>
						typeValue(element.elementType ?? element.typeAnnotation ?? element, seen),
					),
				);
			case "TSUnionType":
				return union(NOTHING, ...type.types.map(member => elementType(member, seen)));
			case "TSTypeReference": {
				const name = type.typeName.type === "Identifier" ? type.typeName.name : undefined;
				const argument = type.typeArguments?.params?.[0];
				if (
					argument &&
					(name === "Array" || name === "ReadonlyArray" || name === "Set" || name === "ReadonlySet")
				) {
					return typeValue(argument, seen);
				}
				if (name !== undefined && aliases.has(name) && !seen.has(name)) {
					seen.add(name);
					const result = elementType(aliases.get(name), seen);
					seen.delete(name);
					return result;
				}
				return ANY;
			}
			default:
				return ANY;
		}
	}

	/** The member names a declared type's `keyof` gives: a type literal's or an interface's own keys. */
	function keysOf(type, seen) {
		if (!type) return ANY_STRING;
		if (type.type === "TSParenthesizedType") return keysOf(type.typeAnnotation, seen);
		const members = memberList(type, seen);
		if (members === undefined) return ANY;
		const names = [];
		for (const member of members) {
			if (member.type !== "TSPropertySignature" && member.type !== "TSMethodSignature") return ANY;
			const key = keyName(member.key, member.computed);
			if (key === undefined) return ANY;
			names.push(text(key));
		}
		return union(NOTHING, ...names);
	}

	/** The members of a type literal, or of an interface of the file that extends nothing; undefined otherwise. */
	function memberList(type, seen) {
		if (type.type === "TSTypeLiteral") return type.members;
		if (type.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return undefined;
		const name = type.typeName.name;
		if (seen.has(name)) return undefined;
		if (aliases.has(name)) {
			seen.add(name);
			const members = memberList(aliases.get(name), seen);
			seen.delete(name);
			return members;
		}
		const declaration = interfaces.get(name);
		if (!declaration || (declaration.extends?.length ?? 0) > 0) return undefined;
		return declaration.body.body;
	}

	/** The values a declared type admits. */
	function typeValue(node, seen = new Set()) {
		const type = typeOf(node);
		if (!type) return ANY;
		if (NO_NAME_TYPES.has(type.type)) return NO_NAME;
		switch (type.type) {
			case "TSNeverKeyword":
				return NOTHING;
			case "TSStringKeyword":
				return ANY_STRING;
			case "TSLiteralType": {
				const literal = type.literal;
				if (literal?.type === "Literal") return typeof literal.value === "string" ? text(literal.value) : NO_NAME;
				if (literal?.type === "TemplateLiteral") return evaluate(literal);
				return NO_NAME;
			}
			case "TSTemplateLiteralType": {
				const parts = [];
				type.quasis.forEach((quasi, i) => {
					parts.push(text(quasi.value.cooked ?? quasi.value.raw));
					if (i < type.types.length) parts.push(typeValue(type.types[i], seen));
				});
				return concat(parts);
			}
			case "TSUnionType":
				return union(NOTHING, ...type.types.map(member => typeValue(member, seen)));
			case "TSIntersectionType": {
				// Each member admits every value of the intersection: a member without gaps bounds it best.
				const members = type.types.map(member => typeValue(member, seen));
				return members.find(member => !member.strings.some(parts => parts.includes(GAP))) ?? members[0];
			}
			case "TSParenthesizedType":
				return typeValue(type.typeAnnotation, seen);
			case "TSTypeOperator":
				if (type.operator === "keyof") return keysOf(type.typeAnnotation, seen);
				if (type.operator === "unique") return NO_NAME;
				return typeValue(type.typeAnnotation, seen);
			case "TSTypeQuery":
				return type.exprName?.type === "Identifier" ? nameValue(type.exprName.name) : ANY;
			case "TSTypeReference": {
				const name = type.typeName.type === "Identifier" ? type.typeName.name : undefined;
				if (name === undefined || !aliases.has(name) || seen.has(name)) return ANY;
				seen.add(name);
				const result = typeValue(aliases.get(name), seen);
				seen.delete(name);
				return result;
			}
			default:
				return ANY;
		}
	}

	function bindingValue(binding) {
		if (binding.value) return binding.value;
		if (binding.expr) return evaluate(binding.expr);
		if (binding.type) return typeValue(binding.type);
		if (binding.elementsOf) return elementsOf(binding.elementsOf);
		if (binding.sumOf) return sum(nameValue(binding.sumOf[0]), evaluate(binding.sumOf[1]));
		return ANY;
	}

	const valueKey = v => `${v.other}|${v.strings.map(patternKey).sort().join(",")}`;

	/** Every name's value: the least values its bindings agree with, found by iterating until none changes. */
	function resolve() {
		if (env) return;
		env = new Map();
		for (const name of bindings.keys()) env.set(name, NOTHING);
		for (let round = 0; ; round++) {
			let changed = false;
			for (const [name, list] of bindings) {
				const next = union(env.get(name), ...list.map(bindingValue));
				if (valueKey(next) !== valueKey(env.get(name))) {
					env.set(name, next);
					changed = true;
				}
			}
			if (!changed) return;
			if (round > 32) {
				// No fixed point in sight: every name is any value.
				for (const name of bindings.keys()) env.set(name, ANY);
				return;
			}
		}
	}

	return {
		visitors,
		/** The value `node` may hold; read it once the walk is done. */
		valueOf(node) {
			resolve();
			return evaluate(node);
		},
	};
}

/** Whether the function `fn`'s parameter at `index` is the index an array method passes its callback. */
function isIndexParameter(fn, index) {
	if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") return false;
	const call = fn.parent;
	if (call?.type !== "CallExpression" || call.arguments[0] !== fn) return false;
	const callee = unwrap(call.callee);
	if (callee?.type !== "MemberExpression" || callee.computed) return false;
	const name = keyName(callee.property, false);
	return name !== undefined && Object.hasOwn(INDEX_PARAMETER, name) && INDEX_PARAMETER[name] === index;
}
