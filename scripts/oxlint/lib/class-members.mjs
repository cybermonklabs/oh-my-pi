// Shared helpers for omp rules that read a class member by member: which member of a named class a node sits in,
// and the names a call's callee and receiver carry. Not a rule: the plugin loads only `rules/<name>.mjs`, so a
// helper lives here.

/** The node inside TypeScript wrappers, parentheses and optional chains: `x!`, `x as T`, `(x)`, `a?.b()`. */
export function unwrap(node) {
	let current = node;
	while (
		current &&
		(current.type === "TSNonNullExpression" ||
			current.type === "TSAsExpression" ||
			current.type === "TSSatisfiesExpression" ||
			current.type === "TSTypeAssertion" ||
			current.type === "ParenthesizedExpression" ||
			current.type === "ChainExpression")
	) {
		current = current.expression;
	}
	return current;
}

/** A member key's name: `name`, `#name` for a private one, a string literal's text; undefined for a computed key. */
export function keyName(key, computed) {
	if (!key) return undefined;
	if (!computed && key.type === "Identifier") return key.name;
	if (key.type === "PrivateIdentifier") return `#${key.name}`;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	return undefined;
}

/**
 * The name a class element declares: `#name` for a private member, written `#name` or TypeScript's `private name`
 * alike, so a table that lists `#name` finds the member under either spelling; else as {@link keyName} reads it.
 */
export function elementKey(element) {
	if (!element.computed && element.key?.type === "Identifier" && element.accessibility === "private") {
		return `#${element.key.name}`;
	}
	return keyName(element.key, element.computed);
}

/** Per class body: the names it declares TypeScript-`private` under a plain key. */
const tsPrivateNames = new WeakMap();

function tsPrivateNamesOf(body) {
	let names = tsPrivateNames.get(body);
	if (!names) {
		names = new Set();
		for (const element of body.body ?? []) {
			if (!element.computed && element.key?.type === "Identifier" && element.accessibility === "private") {
				names.add(element.key.name);
			}
		}
		tsPrivateNames.set(body, names);
	}
	return names;
}

/**
 * Whether `member` reads a TypeScript-`private` member of the class it is written in: `this.name` in a member of a
 * class that declares `private name` (a function other than a method's own binds a `this` of its own, so a read in
 * one is not the class's; an arrow function keeps the method's), or `Class.name` in class `Class` that declares
 * `private static name`. The same member read off another instance (`other.name`) carries no mark of it, so it is
 * read as a public member's.
 */
function readsTsPrivate(member) {
	if (member.computed || member.property?.type !== "Identifier") return false;
	const object = unwrap(member.object);
	if (object?.type === "Identifier") {
		for (let node = member.parent; node; node = node.parent) {
			if (node.type === "ClassBody" && node.parent?.id?.name === object.name) {
				return tsPrivateNamesOf(node).has(member.property.name);
			}
		}
		return false;
	}
	if (object?.type !== "ThisExpression") return false;
	for (let node = member.parent; node; node = node.parent) {
		if (node.type === "ClassBody") return tsPrivateNamesOf(node).has(member.property.name);
		if (
			(node.type === "FunctionDeclaration" || node.type === "FunctionExpression") &&
			node.parent?.type !== "MethodDefinition"
		) {
			return false;
		}
	}
	return false;
}

/**
 * The name a member expression reads: `#name` for `x.#name`, and for a TypeScript-`private` member of the class it
 * is written in (`this.name`, `Class.name`: the same member under TypeScript's spelling, as {@link elementKey} names
 * it); else its key's name.
 */
export function memberName(member) {
	if (member?.type !== "MemberExpression") return undefined;
	if (readsTsPrivate(member)) return `#${member.property.name}`;
	return keyName(member.property, member.computed);
}

/** The member a call's callee names, `x.name(`, `x?.name(`, `x.#name(` or `x["name"](`; undefined otherwise. */
export function calledName(callee) {
	return memberName(unwrap(callee));
}

/**
 * The name of the object a call is made on: `this`, an identifier's name, or the last member's name of a member
 * chain (`this.#host.sessionManager.branch(` is made on `sessionManager`); undefined for any other receiver.
 */
export function receiverName(callee) {
	const member = unwrap(callee);
	if (member?.type !== "MemberExpression") return undefined;
	const object = unwrap(member.object);
	if (object?.type === "ThisExpression") return "this";
	if (object?.type === "Identifier") return object.name;
	if (object?.type === "MemberExpression") return memberName(object);
	return undefined;
}

/** A callee as a dotted path, `this.#recovery.discardAssistantTurn`; undefined when a part is not a plain name. */
export function calleePath(callee) {
	const node = unwrap(callee);
	if (node?.type === "ThisExpression") return "this";
	if (node?.type === "Identifier") return node.name;
	if (node?.type !== "MemberExpression") return undefined;
	const object = calleePath(node.object);
	const name = memberName(node);
	return object === undefined || name === undefined ? undefined : `${object}.${name}`;
}

/** Whether `call` is `this.#name(...)` (or `this?.#name(...)`, or `this.name(...)` for a `private name`). */
export function callsOwnPrivate(call, name) {
	const callee = unwrap(call.callee);
	return (
		callee?.type === "MemberExpression" &&
		unwrap(callee.object)?.type === "ThisExpression" &&
		memberName(callee) === `#${name}`
	);
}

const ELEMENT_TYPES = ["MethodDefinition", "PropertyDefinition", "StaticBlock"];

/**
 * Tracks the members of the classes named in `classNames` while oxlint walks a file. Each member is one record per
 * name and staticness (a getter and its setter, or the overloads of a method, share it), keyed `name` or
 * `static name`, holding the first element's node and a `facts` object for the rule to fill. `visitors` must be
 * merged into the rule's visitors (see {@link mergeVisitors}); during the walk `current(className)` is the record
 * of the member the walk is in, in the nearest enclosing class of that name (a node in a class nested inside one
 * of its members counts for that member). After the walk, `found(className)` says whether the file declared the
 * class and `members(className)` holds its records in source order.
 */
export function classMemberTracker(classNames) {
	const wanted = new Set(classNames);
	/** @type {Array<{ name: string | undefined, member: object | undefined, memberNode: unknown }>} */
	const frames = [];
	/** @type {Map<string, { node: unknown, records: Map<string, object> }>} */
	const classes = new Map();

	function enterClass(node) {
		const name = node.id?.name;
		frames.push({ name, member: undefined, memberNode: undefined });
		if (name !== undefined && wanted.has(name) && !classes.has(name)) {
			classes.set(name, { node, records: new Map() });
		}
	}
	function exitClass() {
		frames.pop();
	}
	function enterElement(node) {
		const frame = frames.at(-1);
		// An element seen while no member of the innermost class is open is one of that class's own elements: an
		// element inside one of its members belongs to a nested class, which has a frame of its own.
		if (!frame || frame.memberNode !== undefined) return;
		frame.memberNode = node;
		const declared = frame.name !== undefined ? classes.get(frame.name) : undefined;
		if (!declared) return;
		const name =
			node.type === "StaticBlock" ? "static {}" : node.kind === "constructor" ? "constructor" : elementKey(node);
		if (name === undefined) return;
		const key = node.static && node.type !== "StaticBlock" ? `static ${name}` : name;
		let record = declared.records.get(key);
		if (!record) {
			record = { key, name, static: node.static === true, node, facts: {} };
			declared.records.set(key, record);
		}
		frame.member = record;
	}
	function exitElement(node) {
		const frame = frames.at(-1);
		if (frame && frame.memberNode === node) {
			frame.memberNode = undefined;
			frame.member = undefined;
		}
	}

	const visitors = {
		ClassDeclaration: enterClass,
		"ClassDeclaration:exit": exitClass,
		ClassExpression: enterClass,
		"ClassExpression:exit": exitClass,
	};
	for (const type of ELEMENT_TYPES) {
		visitors[type] = enterElement;
		visitors[`${type}:exit`] = exitElement;
	}

	return {
		visitors,
		current(className) {
			for (let i = frames.length - 1; i >= 0; i--) {
				if (frames[i].name === className && classes.get(className)?.node !== undefined) return frames[i].member;
			}
			return undefined;
		},
		found(className) {
			return classes.has(className);
		},
		classNode(className) {
			return classes.get(className)?.node;
		},
		members(className) {
			return classes.get(className)?.records ?? new Map();
		},
	};
}

/** One visitor object from several: handlers of the same key run in the order given. */
export function mergeVisitors(...visitorSets) {
	const merged = {};
	for (const set of visitorSets) {
		for (const [key, handler] of Object.entries(set)) {
			const previous = merged[key];
			merged[key] = previous
				? node => {
						previous(node);
						handler(node);
					}
				: handler;
		}
	}
	return merged;
}
