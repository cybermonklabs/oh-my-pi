/**
 * Every request a guarded model call sends reads the model-call guards in the step of its send.
 *
 * A guarded entry (`guardModelRequest`, `guardModelCall`) reads the guards when its call starts. The call can then
 * wait (a key resolution, configured headers, a target lookup, an `onPayload` hook) before it sends, and a guard that
 * starts refusing during that wait (a session's cost cap crossed by other spend) must hold the send. So each send
 * reads the guards again in the step that sends it.
 *
 * The entries census lists every guarded entry in the workspace's packages and how its sends read the guards, so a
 * new entry fails it until it is named here. The senders census parses the packages' sources and names every send
 * site by itself (a POST literal in any letter case, or a send whose method or target it cannot read), as a model
 * request or not, and requires each model site to read a guard on its own send path, but the known bypasses it names
 * with their owner or reason: a new site, an unreadable one, or a model site that reads no guard fails it. The send
 * rows run each request-style entry of pi-ai, and a chat call with no dispatch hold, with a guard that starts refusing
 * while the key resolves (or in the payload hook): no POST goes out, and the call ends held with the guard's reason.
 * Each control resolves the key with the guard open: a POST goes out. A provider's retry never sends a held request,
 * also when the hold's reason reads as a transient failure.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as BabelNode from "@babel/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { clearCustomApis, registerCustomApi } from "../src/api-registry";
import type { ApiKey, ApiKeyResolver } from "../src/auth-retry";
import { embed } from "../src/embeddings";
import * as AIError from "../src/error";
import { generateImage } from "../src/images";
import {
	addModelCallGuard,
	assertModelCallAllowed,
	guardedFetch,
	guardModelCall,
	ModelCallRefusedError,
	requestMethod,
} from "../src/model-call-guard";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { rerank } from "../src/rerank";
import { synthesizeSpeech } from "../src/speech";
import { stream, streamSimple } from "../src/stream";
import type { Api, Context, FetchImpl, Model, StreamOptions } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";
import { fetchAuthorizedAtWire, transportFetch, withTransportFetch } from "../src/utils/transport-fetch";
import { submitVideo } from "../src/video";
import { factoryModel, WORKOS_TOKEN } from "./helpers/factory-droid";

const REPO = path.resolve(import.meta.dir, "../../..");
const HELD = "Held while the call waited (test).";

/**
 * Each guarded entry in `packages/<name>/src`, by file, with the number of entries the file holds and how their sends
 * read the guards in the step of each send.
 */
const ENTRIES: Record<string, { entries: number; sends: string }> = {
	"packages/agent/src/compaction/compaction-v2-streaming.ts": {
		entries: 1,
		sends: "assertModelCallAllowed right before fetchImpl, or the transport fetch with the caller's hold",
	},
	"packages/agent/src/compaction/openai.ts": {
		entries: 2,
		sends: "assertModelCallAllowed right before fetchImpl, or the transport fetch with the caller's hold",
	},
	"packages/ai/src/embeddings/index.ts": { entries: 1, sends: "guardedFetch (row: embed)" },
	"packages/ai/src/images/index.ts": { entries: 1, sends: "guardedFetch in each image client (rows: generateImage)" },
	"packages/ai/src/judgment/native.ts": { entries: 1, sends: "assertModelCallAllowed in the dispatch step" },
	"packages/ai/src/rerank/index.ts": { entries: 1, sends: "guardedFetch (row: rerank)" },
	"packages/ai/src/speech/index.ts": { entries: 1, sends: "guardedFetch in postSpeechRequest (rows: speech)" },
	"packages/ai/src/stream.ts": { entries: 2, sends: "the transport fetch, every POST (row: chat with no hold)" },
	"packages/ai/src/video/index.ts": { entries: 1, sends: "guardedFetch (row: submitVideo)" },
	"packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts": { entries: 1, sends: "the transport fetch" },
	"packages/coding-agent/src/web/search/providers/codex.ts": { entries: 1, sends: "guardedFetch" },
	"packages/coding-agent/src/web/search/providers/gemini.ts": {
		entries: 2,
		sends: "guardedRequestUrl, read by fetchWithRetry in the step of each attempt (no prepareInit)",
	},
	"packages/coding-agent/src/web/search/providers/openai.ts": { entries: 1, sends: "guardedFetch" },
	"packages/coding-agent/src/web/search/providers/openrouter.ts": { entries: 1, sends: "guardedFetch" },
	"packages/coding-agent/src/web/search/providers/perplexity.ts": { entries: 2, sends: "the transport fetch" },
	"packages/mnemopi/src/core/embeddings.ts": {
		entries: 1,
		sends: "guardedRequestUrl in fetchWithRetry's attempt step, and fetchBehindHold after a hold",
	},
	"packages/mnemopi/src/core/local-llm.ts": {
		entries: 1,
		sends: "guardedRequestUrl in fetchWithRetry's attempt step, and fetchBehindHold after a hold",
	},
};

/**
 * The session's send point (`sendModelRequest`, `ticketedFetch`), from the commit point's own change. With it in the
 * tree, the web search providers and the legacy shim send through it and hold no guarded entry of their own, and it
 * holds two: `sendModelRequest`, and `sendProviderStream`, through which its three provider streams (OpenAI
 * Responses, OpenAI Chat Completions, Anthropic Messages) send. {@link SEND_POINT_ENTRIES} replaces theirs. Without it,
 * {@link ENTRIES} is the whole table. The census takes the table that fits the tree by whether this file exists, and
 * nothing in between passes: a tree that has the send point and still has an entry it moves, or lacks one it adds,
 * fails.
 */
const SEND_POINT = "packages/coding-agent/src/session/provider-send.ts";
const SEND_POINT_ENTRIES: { moves: string[]; entries: Record<string, { entries: number; sends: string }> } = {
	moves: [
		"packages/coding-agent/src/extensibility/legacy-pi-ai-shim.ts",
		"packages/coding-agent/src/web/search/providers/codex.ts",
		"packages/coding-agent/src/web/search/providers/gemini.ts",
		"packages/coding-agent/src/web/search/providers/openai.ts",
		"packages/coding-agent/src/web/search/providers/openrouter.ts",
		"packages/coding-agent/src/web/search/providers/perplexity.ts",
	],
	entries: {
		[SEND_POINT]: {
			entries: 2,
			sends: "ticketedFetch for sendModelRequest (the web search providers), the transport fetch with the ticket's hold for the provider streams (sendProviderStream)",
		},
	},
};

/** The guarded entries the tree under `root` should hold, by file: with the send point's, when it has the send point. */
function expectedEntries(root: string): Record<string, number> {
	const table = fs.existsSync(path.join(root, SEND_POINT))
		? {
				...Object.fromEntries(Object.entries(ENTRIES).filter(([file]) => !SEND_POINT_ENTRIES.moves.includes(file))),
				...SEND_POINT_ENTRIES.entries,
			}
		: ENTRIES;
	return Object.fromEntries(
		Object.entries(table)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([file, { entries }]) => [file, entries]),
	);
}

function guardedEntries(root = REPO): Record<string, number> {
	const found: Record<string, number> = {};
	const packages = path.join(root, "packages");
	for (const name of fs.readdirSync(packages)) {
		const src = path.join(packages, name, "src");
		if (!fs.existsSync(src)) continue;
		for (const relative of fs.readdirSync(src, { recursive: true }) as string[]) {
			if (!/\.(ts|tsx)$/.test(relative) || relative.endsWith(".d.ts")) continue;
			const text = fs.readFileSync(path.join(src, relative), "utf8");
			let count = 0;
			for (const line of text.split("\n")) {
				if (/^\s*(\*|\/\/|\/\*)/.test(line) || /^\s*export function guardModel/.test(line)) continue;
				count += line.match(/\bguardModel(Request|Call)\(/g)?.length ?? 0;
			}
			if (count > 0) found[`packages/${name}/src/${relative.split(path.sep).join("/")}`] = count;
		}
	}
	return found;
}

it("census: every guarded model-call entry of the workspace is named with how its sends read the guards", () => {
	const found = guardedEntries();
	// A census that found nothing read nothing: it must see the entries this file is known to hold.
	expect(found["packages/ai/src/stream.ts"]).toBe(2);
	expect(found).toEqual(expectedEntries(REPO));
});

/**
 * The senders census reads every TypeScript file of `packages/<name>/src` with `@babel/parser`, with no text
 * prefilter, and finds each send site by itself: an object literal whose `method` is `"POST"` in any letter case, or
 * a write of it to an object's `method` after the object is built (`x.method`, `x["method"]`, a key the file binds to
 * `"method"`, `Reflect.set`, `Object.defineProperty`, or a `+=` that joins the method the object holds to a value the
 * census reads). Two sites on one line are two. A site whose method or target the census cannot read is unreadable,
 * because a method the census cannot read counts as a POST: a `method` it cannot resolve to a literal, a POST under a
 * key built at run time, a key built at run time or a spread that can carry a method into an init, a value built at
 * run time written into an init under a key built at run time or copied into one, a `+=` onto `method` that can end a
 * POST and that the census cannot fold, or an `import()` of a path built at run time. A sender whose callers give the method names them (`callers`),
 * and the census reads the method of each call as a site of the caller. Every site, readable or not, is named below
 * with its function, an unreadable one with why the census cannot read it (`unreadable`); a site the table does not
 * name fails the census, and so does a file the parser cannot read.
 *
 * A model site must read the guards in the step that sends. A read covers a site only where it still holds then:
 * - A deferred read ({@link DEFERRED_GUARDS}) wraps the sender or its URL, so it runs at each send through that
 *   wrapper: it covers a site in the function that made it, or in any function inside that one, when every path
 *   there to the sender passes it. A use of the sender it wraps, or of options that hold that sender, other than in
 *   the read's own call, is a path that skips it, and the read then covers nothing.
 * - A call is a guard read only when its callee is the guard function: a name the file imports from the module that
 *   defines it ({@link GUARD_MODULES}), a member of a namespace import of that module, or the module's own
 *   declaration. A local function, a parameter or an import from anywhere else that carries the same name reads no
 *   guard.
 * - An immediate read ({@link IMMEDIATE_GUARDS}) runs where it is written and has answered by the time anything it
 *   does not itself send happens: it covers a site in its own innermost function alone. A send in a callback, a
 *   deferred closure or a later branch is a step of its own, and the outer read is no cover for it.
 * - A site may instead name a `via` (`file#function`): the function that reads the guards for its send, in this file
 *   or another. The census parses that function and checks it, and takes a claim from no one: the named function
 *   covers the site only when it makes a deferred read, so the read is still open when the send goes out, and every
 *   path through it to the sender passes that read, and every sender each value it returns can reach is a deferred
 *   read's. A function whose only read is immediate, that returns a sender of its caller's, the global `fetch`, a
 *   closure that sends through anything else (its callee, `Reflect.apply`'s target, a parameter fed a sender by a
 *   callback's call, a call of its name or a default, an array entry or what an entry spreads, a getter's return), a
 *   proxy of a sender, an assignment of one, or a value the census cannot follow, or that hands the sender on past its
 *   read on some path, covers nothing.
 *
 * A census that read no file, read fewer files than it listed, found no site, or read no call of a sender whose callers
 * give the method is UNKNOWN and fails.
 *
 * Limits: an object with a key no fetch init has is not read as an init, so a send through an untyped wrapper that also
 * takes other keys is outside it; a spread or a built key is read as a hidden method only in a call that can be a send
 * (named for one, or with a URL first), or in an object the file types as a `RequestInit` or hands to a fetch by name;
 * options that hold a sender are followed into a function of their own file by its bare name, and a use the census
 * cannot follow counts as a path that skips the read; a returned value is followed through the names of its own file
 * alone, and a name from anywhere else counts as a sender no read wraps, but the result of a call is followed only into
 * a function of the file the call names, and the result of any other call (an import's, a member's, a parameter's)
 * counts as no sender, as does a construction other than `new Proxy(...)` (a proxy counts as a sender when its target
 * is one or its handler is anything but an empty object literal); a returned closure's callee is followed as a
 * returned value is, so its call of an import or of a global the census does not list counts as a send; a function
 * inside the closure is read as handed only what the call that takes it as an argument holds (the call's callee and
 * its other arguments) or what a call of a name bound to it passes, so one stored or returned and called elsewhere is
 * handed nothing, a call's result there holds only what its arguments hold, and a default inside a destructured
 * parameter is not read; a member set on an object literal after it is declared is not followed; the deferred reads'
 * bodies are taken from their own rows, which hold what each does; and a guard read in the sending step is not proven
 * to guard the fetch the site sends through.
 * The send rows below run the request entries end to end.
 */
/**
 * A guard read that wraps the sender or its URL, so it runs again in the step of each send made through it: the
 * transport fetch (every POST it sends), a guarded fetch or request URL, or the send point's model request and request
 * URL (`sendModelRequest`, which hands the request a fetch that reads them, and `ticketedRequestUrl`, which reads them
 * with the ticket before each attempt). The send point's names are in the tree only with the commit point's change.
 */
const DEFERRED_GUARDS = new Set([
	"transportFetch",
	"withTransportFetch",
	"guardedFetch",
	"guardedRequestUrl",
	"sendModelRequest",
	"ticketedRequestUrl",
]);

/** A guard read that answers where it is written: it covers the sends of its own step, and no later one. */
const IMMEDIATE_GUARDS = new Set([
	"assertModelCallAllowed",
	"heldModelCall",
	"modelCallHoldReason",
	"guardModelRequest",
]);

/** Every call the census reads as a guard read. */
const GUARD_READS = new Set([...DEFERRED_GUARDS, ...IMMEDIATE_GUARDS]);

/**
 * The module that defines each guard read. A call reads a guard only when its callee is that function: a name the file
 * imports from that module, a member of a namespace import of it, or the module's own declaration. A function of the
 * same name anywhere else, a parameter, a local or a member of any other object reads none.
 */
const GUARD_MODULES = new Map([
	["transportFetch", "packages/ai/src/utils/transport-fetch"],
	["withTransportFetch", "packages/ai/src/utils/transport-fetch"],
	["guardedFetch", "packages/ai/src/model-call-guard"],
	["guardedRequestUrl", "packages/ai/src/model-call-guard"],
	["sendModelRequest", "packages/coding-agent/src/session/provider-send"],
	["ticketedRequestUrl", "packages/coding-agent/src/session/provider-send"],
	["assertModelCallAllowed", "packages/ai/src/model-call-guard"],
	["heldModelCall", "packages/ai/src/model-call-guard"],
	["modelCallHoldReason", "packages/ai/src/model-call-guard"],
	["guardModelRequest", "packages/ai/src/model-call-guard"],
]);

/**
 * Globals whose calls hand a request on to no sender: a function returned as a sender may call them with it.
 * `Reflect.apply(f, self, args)` does hand it on, to `f`: the census reads it as the call of `f` it makes, not as a
 * call of `Reflect`.
 */
const NO_SENDER_GLOBALS = new Set([
	"Array",
	"Boolean",
	"JSON",
	"Number",
	"Object",
	"Promise",
	"Reflect",
	"String",
	"URL",
	"console",
	"decodeURIComponent",
	"encodeURIComponent",
	"structuredClone",
]);

/** The keys a fetch init may name. An object of only these keys whose `method` the census cannot read may be a send's. */
const INIT_KEYS = new Set([
	"method",
	"headers",
	"body",
	"signal",
	"redirect",
	"keepalive",
	"credentials",
	"mode",
	"cache",
	"referrer",
	"referrerPolicy",
	"integrity",
	"duplex",
	"dispatcher",
	"proxy",
	"tls",
	"verbose",
	"decompress",
	"unix",
	"window",
	"priority",
]);

/** How a send site's request is classed: a model's billed work, other traffic, or no send (a request dump). */
type SiteClass = { model: string; via?: string } | { notModel: string } | { notSend: string };
/**
 * A send site of a file, in source order. `in` is the innermost named function that holds it. A site whose method or
 * target the census cannot read is a finding unless it is named here with `unreadable`: why the census cannot read
 * it, and what its method can be. The names of those sites are the census's allow list. A site whose method is its
 * caller's names `callers` instead of trusting them: the census reads the method each call passes as a site of the
 * caller's (`name` is then a function of the file, or a private method `#name` its class calls on `this`). A model
 * site reads a guard in the step of its send, or names a `via` (`file#function`) the census checks.
 */
type Site = { in: string; unreadable?: string; callers?: CallerMethod } & SiteClass;

/** A send site the census found. */
interface FoundSite {
	file: string;
	in: string;
	line: number;
	unreadable: boolean;
	/** The guard read that still holds at this send, if any. */
	guard: string | undefined;
}

/** What the parse of one file yields. */
interface ParsedFile {
	sites: FoundSite[];
	/**
	 * Each named function that makes a deferred guard read, so a send it hands out reads the guards in its own step.
	 * A function whose only read is immediate is not here: its read has answered before anything it returns sends.
	 */
	deferredGuardFunctions: string[];
	/**
	 * Each named function some returned value of which can reach a sender no deferred read wraps: a caller's sender,
	 * the global `fetch`, a function it returns that sends through anything else, or a value the census cannot follow.
	 */
	bareSenderFunctions: string[];
	/**
	 * Each named function that uses the sender a deferred guard read wraps, or an object that holds it, other than in
	 * that read's own call: on that path the sender goes on unread, so the read covers none of its sends.
	 */
	unguardedForwardFunctions: string[];
	/** The calls this file makes to each sender whose caller gives the method, by `file#name`. */
	liftedCalls: Record<string, number>;
}

/** A reference a file makes: the path it names (`a.b` as `["a", "b"]`), its node and parent, the functions around it. */
interface Reference {
	path: string[];
	node: BabelNode.Node;
	parent: BabelNode.Node | undefined;
	functions: FunctionNode[];
}

/** A sender a deferred guard read wraps, by its path, with the expression of the guard's call that names it. */
interface WrappedSender {
	path: string[];
	node?: BabelNode.Node;
}

type FunctionNode =
	| BabelNode.FunctionDeclaration
	| BabelNode.FunctionExpression
	| BabelNode.ArrowFunctionExpression
	| BabelNode.ObjectMethod
	| BabelNode.ClassMethod
	| BabelNode.ClassPrivateMethod;

function isNode(value: unknown): value is BabelNode.Node {
	return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

function isFunction(node: BabelNode.Node): node is FunctionNode {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression" ||
		node.type === "ObjectMethod" ||
		node.type === "ClassMethod" ||
		node.type === "ClassPrivateMethod"
	);
}

function children(node: BabelNode.Node): BabelNode.Node[] {
	const out: BabelNode.Node[] = [];
	for (const [key, value] of Object.entries(node)) {
		if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
		for (const item of Array.isArray(value) ? value : [value]) if (isNode(item)) out.push(item);
	}
	return out;
}

function keyName(key: BabelNode.Node | null | undefined): string | undefined {
	if (key?.type === "Identifier") return key.name;
	if (key?.type === "StringLiteral") return key.value;
	if (key?.type === "PrivateName") return `#${key.id.name}`;
	return undefined;
}

function literal(node: BabelNode.Node | null | undefined): string | undefined {
	if (node?.type === "StringLiteral") return node.value;
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
		return node.quasis[0]?.value.cooked ?? undefined;
	if (node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression") return literal(node.expression);
	return undefined;
}

function functionName(fn: FunctionNode, parent: BabelNode.Node | undefined): string | undefined {
	if (fn.type === "ObjectMethod" || fn.type === "ClassMethod" || fn.type === "ClassPrivateMethod")
		return keyName(fn.key);
	if (fn.type !== "ArrowFunctionExpression" && fn.id) return fn.id.name;
	if (parent?.type === "VariableDeclarator") return keyName(parent.id);
	if (
		parent?.type === "ObjectProperty" ||
		parent?.type === "ClassProperty" ||
		parent?.type === "ClassPrivateProperty"
	) {
		return keyName(parent.key);
	}
	if (parent?.type === "AssignmentExpression") {
		return parent.left.type === "MemberExpression" ? keyName(parent.left.property) : keyName(parent.left);
	}
	return undefined;
}

function calleeName(callee: BabelNode.Node): string | undefined {
	if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression")
		return keyName(callee.property);
	return keyName(callee);
}

/** Adds the nodes that declare the names of a binding pattern to `out`. */
function bindingNodes(pattern: BabelNode.Node | null | undefined, out: Set<BabelNode.Node>): void {
	if (pattern?.type === "Identifier") out.add(pattern);
	else if (pattern?.type === "AssignmentPattern") bindingNodes(pattern.left, out);
	else if (pattern?.type === "RestElement") bindingNodes(pattern.argument, out);
	else if (pattern?.type === "TSParameterProperty") bindingNodes(pattern.parameter, out);
	else if (pattern?.type === "ArrayPattern") for (const item of pattern.elements) bindingNodes(item, out);
	else if (pattern?.type === "ObjectPattern") {
		for (const property of pattern.properties)
			bindingNodes(property.type === "RestElement" ? property : property.value, out);
	}
}

/** Adds the names a binding pattern declares to `out`. */
function boundNames(pattern: BabelNode.Node | null | undefined, out: string[]): void {
	const nodes = new Set<BabelNode.Node>();
	bindingNodes(pattern, nodes);
	for (const node of nodes) if (node.type === "Identifier") out.push(node.name);
}

/** The type wrappers that hold a value: a name under one of them is read as a value. */
const TS_VALUES = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion", "TSInstantiationExpression"]);

/**
 * Whether `node` is a whole reference read as a value: a name, `this`, or a member path on one, that is not part of a
 * longer path, a binding (`bindings`), a key, a label, or a name in a type.
 */
function isReference(node: BabelNode.Node, parent: BabelNode.Node | undefined, bindings: Set<BabelNode.Node>): boolean {
	if (
		node.type !== "Identifier" &&
		node.type !== "ThisExpression" &&
		node.type !== "MemberExpression" &&
		node.type !== "OptionalMemberExpression" &&
		node.type !== "TSNonNullExpression"
	) {
		return false;
	}
	if ((parent?.type === "MemberExpression" || parent?.type === "OptionalMemberExpression") && parent.object === node) {
		return false;
	}
	if (parent?.type === "TSNonNullExpression") return false;
	if (node.type !== "Identifier" || parent === undefined) return true;
	if (bindings.has(node)) return false;
	const holder = parent as { key?: unknown; property?: unknown; id?: unknown; label?: unknown; computed?: boolean };
	if ((holder.key === node || holder.property === node) && !holder.computed) return false;
	if (holder.id === node || holder.label === node) return false;
	if (parent.type.startsWith("TS")) return TS_VALUES.has(parent.type);
	return !parent.type.endsWith("Specifier") && parent.type !== "MetaProperty";
}

/**
 * What each name of the file holds when the whole file binds it once, by a `const`: the string of a literal (a
 * `method` written as that name reads as the literal), or an object literal (a spread of that name adds no key the
 * census does not see where the object is written). A name bound more than once (a parameter, another scope) is not
 * read.
 */
function fileConstants(program: BabelNode.Node): {
	strings: Map<string, string>;
	objects: Map<string, BabelNode.ObjectExpression>;
} {
	const values = new Map<string, string | BabelNode.ObjectExpression | undefined>();
	const count = new Map<string, number>();
	const bind = (names: string[], value?: string | BabelNode.ObjectExpression) => {
		for (const name of names) {
			count.set(name, (count.get(name) ?? 0) + 1);
			values.set(name, value);
		}
	};
	const visit = (node: BabelNode.Node) => {
		const names: string[] = [];
		if (node.type === "VariableDeclaration") {
			for (const declarator of node.declarations) {
				const declared: string[] = [];
				boundNames(declarator.id, declared);
				const init = declarator.init;
				const value =
					node.kind !== "const" || declared.length !== 1 || declarator.id.type !== "Identifier"
						? undefined
						: init?.type === "ObjectExpression"
							? init
							: literal(init);
				bind(declared, value);
			}
		} else if (isFunction(node)) {
			for (const param of node.params) boundNames(param, names);
			if (node.type === "FunctionDeclaration" && node.id) names.push(node.id.name);
		} else if (node.type === "CatchClause") boundNames(node.param, names);
		else if (
			node.type === "ImportSpecifier" ||
			node.type === "ImportDefaultSpecifier" ||
			node.type === "ImportNamespaceSpecifier"
		) {
			names.push(node.local.name);
		} else if (node.type === "ClassDeclaration" && node.id) names.push(node.id.name);
		bind(names);
		for (const child of children(node)) visit(child);
	};
	visit(program);
	const strings = new Map<string, string>();
	const objects = new Map<string, BabelNode.ObjectExpression>();
	for (const [name, value] of values) {
		if (count.get(name) !== 1 || value === undefined) continue;
		if (typeof value === "string") strings.set(name, value);
		else objects.set(name, value);
	}
	return { strings, objects };
}

/** The names a call goes by when it is a fetch, whose second argument is the request's init. */
const FETCH_NAMES = new Set(["fetch", "fetchImpl", "#fetch"]);

/**
 * The keys that make an object a request's init and not just any options bag: an init that names one of these and
 * takes the rest from a spread may take its method from the spread.
 */
const SEND_KEYS = new Set([
	"headers",
	"body",
	"signal",
	"redirect",
	"keepalive",
	"credentials",
	"duplex",
	"dispatcher",
	"referrer",
	"referrerPolicy",
	"integrity",
	"unix",
	"proxy",
	"tls",
	"decompress",
]);

/**
 * A sender whose method is its caller's: the census reads the method each call passes, in argument `argument` (the
 * argument itself, or its `key` when the argument is an options object), as if each call were a site of its own.
 */
interface CallerMethod {
	argument: number;
	key?: string;
}

/** A function of `file` named `name` (`#name` for a private method) whose callers give its method. */
interface LiftedSender extends CallerMethod {
	file: string;
	name: string;
}

interface ParseOptions {
	/** The senders whose callers the census reads. */
	lifted?: readonly LiftedSender[];
	/** Each workspace package's name, with the directory of its sources (`packages/<name>/src`). */
	packages?: ReadonlyMap<string, string>;
}

/** The workspace file an import of `specifier` from `file` names, without its extension: `undefined` outside it. */
function importedFile(
	file: string,
	specifier: string,
	packages: ReadonlyMap<string, string> | undefined,
): string | undefined {
	let target: string | undefined;
	if (specifier.startsWith(".")) target = path.posix.join(path.posix.dirname(file), specifier);
	else {
		for (const [name, src] of packages ?? []) {
			if (specifier === name) target = `${src}/index`;
			else if (specifier.startsWith(`${name}/`)) target = `${src}/${specifier.slice(name.length + 1)}`;
		}
	}
	return target?.replace(/\.(ts|tsx|js)$/, "").replace(/\/index$/, "");
}

/**
 * The send sites of one file, the functions whose deferred guard read is still open when a send they hand out goes
 * out, the functions that hand a sender back bare, and the functions with a path that hands the sender a deferred
 * read wraps on unread.
 *
 * A site is an object literal whose `method` is `"POST"` in any letter case (a literal, a `const` of the file that
 * holds one, a choice between such values, or a join of strings the census reads), or a write of that to an object's
 * `method` after it is built (through a member, a key the census reads, `Reflect.set`, `Object.defineProperty`, or a
 * `+=` onto the method a `const` object holds); each is a site by itself, so two on one line are two. A site is
 * unreadable when the census cannot read what it sends: a `+=` onto `method` it cannot fold that can end a POST; a
 * `method` it cannot resolve, in an object whose every key an init names or in a write to `method`; a POST under a key
 * built at run time; an object handed to a call after its first argument that has a key built at run time, or names an
 * init key and takes the rest from a spread that can carry a method; an object the file types as a `RequestInit` (or
 * binds to a name it types so, or hands to a fetch) with a key built at run time or such a spread; a value the census
 * cannot read written into such an init under a key built at run time, or copied into it by `Object.assign`; an
 * `import()` of a path built at run time; or a call of a sender whose caller gives the method
 * ({@link ParseOptions.lifted}) that passes one the census cannot read, or a use of that sender other than a call. A
 * call of such a sender that passes a POST is a site of its own.
 *
 * A guard read covers a site when it still holds at the send: a deferred read covers the function that made it and
 * every function inside it, unless a path there hands its sender on unread; an immediate read covers only sends
 * written in the same innermost function. A call is a guard read only when its callee is bound to the guard: imported
 * from the guard's module ({@link GUARD_MODULES}), a member of a namespace import of it, or that module's own
 * declaration.
 */
function parseSites(file: string, program: BabelNode.Node, options: ParseOptions = {}): ParsedFile {
	const constants = fileConstants(program);
	const read = (node: BabelNode.Node): string | undefined =>
		literal(node) ?? (node.type === "Identifier" ? constants.strings.get(node.name) : undefined);
	/** The object literal `node` is, through a name the file binds to one. */
	const asObject = (node: BabelNode.Node): BabelNode.ObjectExpression | undefined => {
		if (node.type === "ObjectExpression") return node;
		if (node.type === "Identifier") return constants.objects.get(node.name);
		if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") return asObject(node.expression);
		return undefined;
	};
	/** Every method `node` can be, or `undefined` when one of them cannot be read. */
	const methods = (node: BabelNode.Node): string[] | undefined => {
		const value = read(node);
		if (value !== undefined) return [value];
		const either = (a: BabelNode.Node, b: BabelNode.Node) => {
			const left = methods(a);
			const right = methods(b);
			return left && right ? [...left, ...right] : undefined;
		};
		if (node.type === "ConditionalExpression") return either(node.consequent, node.alternate);
		if (node.type === "LogicalExpression" && node.operator !== "&&") return either(node.left, node.right);
		// A method joined from strings the census reads: `"PO" + "ST"`, or a template whose every part it reads.
		if (node.type === "BinaryExpression" && node.operator === "+") return joined([node.left, node.right]);
		if (node.type === "TemplateLiteral") {
			const parts: (BabelNode.Node | string | null)[] = [];
			node.quasis.forEach((quasi, index) => {
				parts.push(quasi.value.cooked ?? null);
				const expression = node.expressions[index];
				if (expression) parts.push(expression);
			});
			return joined(parts);
		}
		if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") return methods(node.expression);
		return undefined;
	};
	/** Every string `parts` can join to, or `undefined` when the census cannot read a part, or they join too many ways. */
	const joined = (parts: readonly (BabelNode.Node | string | null)[]): string[] | undefined => {
		let out = [""];
		for (const part of parts) {
			const values = part === null ? undefined : typeof part === "string" ? [part] : methods(part);
			if (values === undefined) return undefined;
			out = out.flatMap(prefix => values.map(value => prefix + value));
			if (out.length > 64) return undefined;
		}
		return out;
	};
	/** Every method the object a `const` of the file binds names before it is written, or `undefined`. */
	const heldMethods = (target: BabelNode.Node): string[] | undefined => {
		const object = asObject(target);
		if (object === undefined) return undefined;
		const keys = hiddenKeys(object);
		if (keys.computed || keys.spread) return undefined;
		let own: BabelNode.ObjectProperty | undefined;
		for (const property of object.properties) {
			if (property.type === "ObjectProperty" && propertyKey(property) === "method") own = property;
		}
		return own ? methods(own.value) : undefined;
	};
	/** `"post"` for a POST, `"other"` for a method that is not, `"unreadable"` when the census cannot tell. */
	const methodOf = (node: BabelNode.Node): "post" | "other" | "unreadable" => {
		const values = methods(node);
		if (values === undefined) return "unreadable";
		return values.some(value => value.toUpperCase() === "POST") ? "post" : "other";
	};
	/** The key a member or a property names: a computed one read as a literal, a `const` of the file, or a number. */
	const keyOf = (key: BabelNode.Node, computed: boolean): string | undefined => {
		if (!computed) return keyName(key);
		return key.type === "NumericLiteral" ? String(key.value) : read(key);
	};
	/** The key a property names, reading a computed key the file binds to one literal. */
	const propertyKey = (property: BabelNode.ObjectProperty | BabelNode.ObjectMethod): string | undefined =>
		keyOf(property.key, property.computed);
	/** An object a fetch init may be: every key it names (a literal one, or a spread) is one an init names. */
	const initLike = (node: BabelNode.Node | undefined | null): node is BabelNode.ObjectExpression =>
		node?.type === "ObjectExpression" &&
		node.properties.every(property => {
			if (property.type === "SpreadElement") return true;
			const key = propertyKey(property);
			return key !== undefined && INIT_KEYS.has(key);
		});
	/** Every object a spread can hold, or `undefined` when the census cannot see them: it can then carry any key. */
	const spreadObjects = (node: BabelNode.Node): BabelNode.ObjectExpression[] | undefined => {
		const object = asObject(node);
		if (object) return [object];
		const both = (a: BabelNode.Node, b: BabelNode.Node) => {
			const left = spreadObjects(a);
			const right = spreadObjects(b);
			return left && right ? [...left, ...right] : undefined;
		};
		if (node.type === "ConditionalExpression") return both(node.consequent, node.alternate);
		if (node.type === "LogicalExpression") {
			return node.operator === "&&" ? spreadObjects(node.right) : both(node.left, node.right);
		}
		return undefined;
	};
	/** Whether the object's method comes from a key built at run time, or a spread after its own last `method`. */
	const hiddenKeys = (
		node: BabelNode.ObjectExpression,
		seen = new Set<BabelNode.Node>(),
	): { computed: boolean; spread: boolean; sendKey: boolean } => {
		let computed = false;
		let spread = false;
		let sendKey = false;
		if (seen.has(node)) return { computed, spread, sendKey };
		seen.add(node);
		for (const property of node.properties) {
			if (property.type === "SpreadElement") {
				const objects = spreadObjects(property.argument);
				if (objects === undefined) {
					spread = true;
					continue;
				}
				for (const object of objects) {
					const inner = hiddenKeys(object, seen);
					computed ||= inner.computed;
					spread ||= inner.spread;
					sendKey ||= inner.sendKey;
					if (object.properties.some(own => own.type !== "SpreadElement" && propertyKey(own) === "method")) {
						spread = false;
					}
				}
				continue;
			}
			const key = propertyKey(property);
			if (key === undefined) computed = true;
			else if (key === "method") spread = false;
			else if (SEND_KEYS.has(key)) sendKey = true;
		}
		return { computed, spread, sendKey };
	};
	/** A call that can be a send: its callee is named for one, or its first argument is a request's target. */
	const sends = (call: BabelNode.CallExpression | BabelNode.OptionalCallExpression | BabelNode.NewExpression) => {
		const name = calleeName(call.callee) ?? "";
		if (/fetch|request|send|dispatch|post|upload|download/i.test(name)) return true;
		const target = call.arguments[0];
		if (target === undefined) return false;
		if (target.type === "NewExpression" && calleeName(target.callee) === "URL") return true;
		if (target.type === "Identifier") return /^(url|uri|input|href|endpoint|target|address)$/i.test(target.name);
		if (target.type === "MemberExpression" && !target.computed) {
			return /^(url|uri|href|endpoint|target|address)$/i.test(keyName(target.property) ?? "");
		}
		const text = literal(target) ?? (target.type === "TemplateLiteral" ? target.quasis[0]?.value.cooked : undefined);
		return text !== undefined && /^(https?:|wss?:|\/)/.test(text);
	};
	/**
	 * Whether a type is a request's init: a type named `…RequestInit`, a union or an intersection with one, or a
	 * generic over one (`Omit<RequestInit, "signal">`). A type taken from one (`RequestInit["headers"]`) is not.
	 */
	const namesInit = (type: BabelNode.Node | null | undefined): boolean => {
		if (type?.type === "TSTypeAnnotation" || type?.type === "TSParenthesizedType")
			return namesInit(type.typeAnnotation);
		if (type?.type === "TSUnionType" || type?.type === "TSIntersectionType") return type.types.some(namesInit);
		if (type?.type !== "TSTypeReference") return false;
		if (type.typeName.type === "Identifier" && type.typeName.name.endsWith("RequestInit")) return true;
		return type.typeParameters?.params.some(namesInit) ?? false;
	};
	// The names the file binds to a request's init: typed as one, or handed as the init of a `fetch` (a call by that
	// name, `fetchImpl` or `#fetch`) or of a `new Request`. Read once, when a rule first asks.
	let initNames: Set<string> | undefined;
	const bindInits = (node: BabelNode.Node, names: Set<string>) => {
		if (node.type === "Identifier" && namesInit(node.typeAnnotation)) names.add(node.name);
		if (
			node.type === "VariableDeclarator" &&
			node.id.type === "Identifier" &&
			(node.init?.type === "TSAsExpression" || node.init?.type === "TSSatisfiesExpression") &&
			namesInit(node.init.typeAnnotation)
		) {
			names.add(node.id.name);
		}
		if (node.type === "CallExpression" || node.type === "OptionalCallExpression" || node.type === "NewExpression") {
			const init = node.arguments[1];
			const name = calleeName(node.callee) ?? "";
			const fetches = node.type === "NewExpression" ? name === "Request" : FETCH_NAMES.has(name);
			if (init?.type === "Identifier" && fetches) names.add(init.name);
		}
		for (const child of children(node)) bindInits(child, names);
	};
	/** Whether `target` is a name the file binds to a request's init. */
	const initTarget = (target: BabelNode.Node) => {
		if (target.type !== "Identifier") return false;
		if (initNames === undefined) {
			initNames = new Set();
			bindInits(program, initNames);
		}
		return initNames.has(target.name);
	};
	/**
	 * An object handed to a call that can be a send, after its first argument as a fetch init is, whose readable keys
	 * are all keys an init names, and whose method a key built at run time, or a spread beside an init key, can supply.
	 */
	const hiddenMethod = (node: BabelNode.Node, parent: BabelNode.Node | undefined): boolean => {
		if (node.type !== "ObjectExpression") return false;
		if (
			parent?.type !== "CallExpression" &&
			parent?.type !== "OptionalCallExpression" &&
			parent?.type !== "NewExpression"
		) {
			return false;
		}
		if (parent.arguments.indexOf(node) < 1 || !sends(parent)) return false;
		for (const property of node.properties) {
			if (property.type === "SpreadElement") continue;
			const key = propertyKey(property);
			if (key !== undefined && !INIT_KEYS.has(key)) return false;
		}
		const { computed, spread, sendKey } = hiddenKeys(node);
		return computed || (spread && sendKey);
	};
	/**
	 * An object literal typed as a request's init, or bound to a name that holds one, with a key built at run time or
	 * a spread that can supply its method.
	 */
	const initTyped = (node: BabelNode.Node, parent: BabelNode.Node | undefined): boolean => {
		if (node.type !== "ObjectExpression") return false;
		const cast = parent?.type === "TSAsExpression" || parent?.type === "TSSatisfiesExpression";
		if (!cast && !(parent?.type === "VariableDeclarator" && parent.init === node)) return false;
		const { computed, spread } = hiddenKeys(node);
		if (!computed && !spread) return false;
		return cast ? namesInit(parent.typeAnnotation) : parent?.type === "VariableDeclarator" && initTarget(parent.id);
	};
	/** Whether an object `Object.assign` copies from can carry a method the census cannot read. */
	const hides = (source: BabelNode.Node): boolean => {
		const objects = source.type === "SpreadElement" ? undefined : spreadObjects(source);
		return (
			objects === undefined ||
			objects.some(object => {
				const { computed, spread } = hiddenKeys(object);
				return computed || spread;
			})
		);
	};
	/** The value a property descriptor writes: `unreadable` when the census cannot read it, or it has an accessor. */
	const described = (descriptor: BabelNode.Node | undefined): BabelNode.Node | "unreadable" | undefined => {
		const object = descriptor && asObject(descriptor);
		if (!object) return "unreadable";
		let value: BabelNode.Node | undefined;
		for (const property of object.properties) {
			const key = property.type === "SpreadElement" ? undefined : propertyKey(property);
			if (key === "value" && property.type === "ObjectProperty") value = property.value;
			else if (key === undefined || key === "get" || key === "set") return "unreadable";
		}
		return value;
	};
	/** The path a reference names: `a.b` as `["a", "b"]`, `this.a` as `["this", "a"]`, a key built at run time as `*`. */
	const referencePath = (node: BabelNode.Node): string[] | undefined => {
		if (node.type === "Identifier") return [node.name];
		if (node.type === "ThisExpression") return ["this"];
		if (node.type === "TSNonNullExpression") return referencePath(node.expression);
		if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return undefined;
		const object = referencePath(node.object);
		return object && [...object, keyOf(node.property, node.computed) ?? "*"];
	};
	/**
	 * The senders a deferred guard read wraps: a guarded or transport fetch wraps its second argument (the global
	 * `fetch` when it has none), the send point's model request its fourth, and `withTransportFetch` the `fetch` of the
	 * options its second argument is. Each choice an argument can be (`??`, `||`, `?:`) is a sender. A URL guard wraps
	 * none.
	 */
	const wrappedSenders = (name: string, call: BabelNode.CallExpression | BabelNode.OptionalCallExpression) => {
		const options = name === "withTransportFetch";
		const index =
			name === "sendModelRequest"
				? 3
				: options || name === "guardedFetch" || name === "transportFetch"
					? 1
					: undefined;
		if (index === undefined) return [];
		const argument = call.arguments[index];
		if (argument === undefined) return options ? [] : [{ path: ["fetch"] }];
		const senders: WrappedSender[] = [];
		const leaves = (node: BabelNode.Node, bag: boolean) => {
			if (node.type === "LogicalExpression") {
				if (node.operator !== "&&") leaves(node.left, bag);
				leaves(node.right, bag);
			} else if (node.type === "ConditionalExpression") {
				leaves(node.consequent, bag);
				leaves(node.alternate, bag);
			} else if (
				node.type === "TSAsExpression" ||
				node.type === "TSSatisfiesExpression" ||
				node.type === "ParenthesizedExpression"
			) {
				leaves(node.expression, bag);
			} else if (bag && node.type === "ObjectExpression") {
				let given = false;
				for (const property of node.properties) {
					if (property.type === "SpreadElement") leaves(property.argument, true);
					else if (property.type === "ObjectProperty" && propertyKey(property) === "fetch") {
						given = true;
						leaves(property.value, false);
					}
				}
				// Options with no fetch of their own: the read wraps the global `fetch`.
				if (!given) senders.push({ path: ["fetch"] });
			} else if (
				(node.type === "Identifier" && node.name === "undefined") ||
				node.type === "NullLiteral" ||
				(node.type === "UnaryExpression" && node.operator === "void")
			) {
				// No sender: the read wraps the global `fetch`.
				senders.push({ path: ["fetch"] });
			} else {
				const path = referencePath(node);
				if (path) senders.push({ path: bag ? [...path, "fetch"] : path, node });
			}
		};
		leaves(argument, options);
		return senders;
	};
	/** Each reference the file makes, by the name its path starts with. */
	const references = (): Map<string, Reference[]> => {
		const out = new Map<string, Reference[]>();
		const bindings = new Set<BabelNode.Node>();
		const visit = (node: BabelNode.Node, parent: BabelNode.Node | undefined, functions: FunctionNode[]) => {
			if (isFunction(node)) {
				functions = [...functions, node];
				for (const param of node.params) bindingNodes(param, bindings);
			} else if (node.type === "VariableDeclarator") bindingNodes(node.id, bindings);
			else if (node.type === "CatchClause") bindingNodes(node.param, bindings);
			else if (
				node.type === "AssignmentExpression" ||
				node.type === "ForOfStatement" ||
				node.type === "ForInStatement"
			) {
				bindingNodes(node.left, bindings);
			}
			const path = isReference(node, parent, bindings) ? referencePath(node) : undefined;
			if (path?.[0] !== undefined)
				out.set(path[0], [...(out.get(path[0]) ?? []), { path, node, parent, functions }]);
			for (const child of children(node)) visit(child, node, functions);
		};
		visit(program, undefined, []);
		return out;
	};

	// The senders whose callers give the method, as this file can name them: by their own name or `this.<name>` in
	// their own file, by the name a named import binds, or as a member of a namespace import.
	const bound = new Map<string, LiftedSender>();
	const onThis = new Map<string, LiftedSender>();
	const namespaces = new Map<string, LiftedSender[]>();
	const own = file.replace(/\.(ts|tsx)$/, "").replace(/\/index$/, "");
	for (const sender of options.lifted ?? []) {
		if (sender.file.replace(/\.(ts|tsx)$/, "").replace(/\/index$/, "") !== own) continue;
		if (sender.name.startsWith("#")) onThis.set(sender.name, sender);
		else bound.set(sender.name, sender);
	}
	if (program.type === "Program") {
		for (const statement of program.body) {
			if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
			const from = importedFile(file, statement.source.value, options.packages);
			const senders = (options.lifted ?? []).filter(
				sender =>
					!sender.name.startsWith("#") && sender.file.replace(/\.(ts|tsx)$/, "").replace(/\/index$/, "") === from,
			);
			if (senders.length === 0) continue;
			for (const specifier of statement.specifiers) {
				if (specifier.type === "ImportNamespaceSpecifier") namespaces.set(specifier.local.name, senders);
				else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
					const sender = senders.find(candidate => candidate.name === keyName(specifier.imported));
					if (sender) bound.set(specifier.local.name, sender);
				}
			}
		}
	}
	/** The lifted sender `callee` names, if any. */
	const liftedCallee = (callee: BabelNode.Node): LiftedSender | undefined => {
		if (callee.type === "Identifier") return bound.get(callee.name);
		if (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") return undefined;
		if (callee.computed) return undefined;
		const name = keyName(callee.property);
		if (name === undefined) return undefined;
		if (callee.object.type === "ThisExpression") return onThis.get(name);
		if (callee.object.type === "Identifier")
			return namespaces.get(callee.object.name)?.find(sender => sender.name === name);
		return undefined;
	};
	const liftedCalls = new Map<string, number>();

	// The guard reads this file can call: each name it imports from the module that defines the read, each namespace
	// import of such a module, and the reads the file itself defines.
	const importedGuards = new Map<string, string>();
	const guardNamespaces = new Map<string, string>();
	const ownGuards = new Set<string>();
	if (program.type === "Program") {
		for (const statement of program.body) {
			if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
				const from = importedFile(file, statement.source.value, options.packages);
				if (from === undefined) continue;
				for (const specifier of statement.specifiers) {
					if (specifier.type === "ImportNamespaceSpecifier") guardNamespaces.set(specifier.local.name, from);
					else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
						const name = keyName(specifier.imported);
						if (name !== undefined && GUARD_MODULES.get(name) === from)
							importedGuards.set(specifier.local.name, name);
					}
				}
				continue;
			}
			const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
			const declared: string[] = [];
			if (declaration?.type === "FunctionDeclaration" && declaration.id) declared.push(declaration.id.name);
			else if (declaration?.type === "VariableDeclaration") {
				for (const declarator of declaration.declarations) boundNames(declarator.id, declared);
			}
			for (const name of declared) if (GUARD_MODULES.get(name) === own) ownGuards.add(name);
		}
	}
	/** The names a function binds itself: its parameters, and what it declares outside the functions inside it. */
	const scopes = new WeakMap<FunctionNode, Set<string>>();
	const scopeNames = (fn: FunctionNode): Set<string> => {
		const known = scopes.get(fn);
		if (known) return known;
		const bound: string[] = [];
		for (const param of fn.params) boundNames(param, bound);
		const visit = (node: BabelNode.Node) => {
			if (node.type === "VariableDeclarator") boundNames(node.id, bound);
			else if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id) {
				bound.push(node.id.name);
			} else if (node.type === "CatchClause") boundNames(node.param, bound);
			if (isFunction(node)) return;
			for (const child of children(node)) visit(child);
		};
		visit(fn.body);
		const names = new Set(bound);
		scopes.set(fn, names);
		return names;
	};
	// The names a block, a `catch` clause, a `for` head, a `switch` or a namespace outside every function binds, with
	// the span each holds in: a guard's name read in that span is that binding, not the guard. A namespace binds what it
	// exports (`export const`, `export function`), what it aliases (`import x = N.y`) and the namespaces it holds, as
	// it binds its own declarations; a namespace declared again beside it merges with it, so each of its blocks binds
	// what any of them exports.
	const blockBindings: { start: number; end: number; names: Set<string> }[] = [];
	const declaredIn = (statements: readonly BabelNode.Node[], out: string[]) => {
		for (const each of statements) {
			const statement = each.type === "ExportNamedDeclaration" && each.declaration ? each.declaration : each;
			if (statement.type === "VariableDeclaration") {
				for (const declarator of statement.declarations) boundNames(declarator.id, out);
			} else if (
				(statement.type === "FunctionDeclaration" ||
					statement.type === "ClassDeclaration" ||
					statement.type === "TSImportEqualsDeclaration") &&
				statement.id
			) {
				out.push(statement.id.name);
			} else if (statement.type === "TSModuleDeclaration" && statement.id.type === "Identifier") {
				out.push(statement.id.name);
			}
		}
	};
	const mergeNamespaces = (statements: readonly BabelNode.Node[]) => {
		const blocks = new Map<string, BabelNode.TSModuleBlock[]>();
		for (const each of statements) {
			const statement = each.type === "ExportNamedDeclaration" && each.declaration ? each.declaration : each;
			if (
				statement.type === "TSModuleDeclaration" &&
				statement.id.type === "Identifier" &&
				statement.body.type === "TSModuleBlock"
			) {
				blocks.set(statement.id.name, [...(blocks.get(statement.id.name) ?? []), statement.body]);
			}
		}
		for (const group of blocks.values()) {
			if (group.length < 2) continue;
			const exported: string[] = [];
			for (const block of group) {
				const exports = block.body.filter(
					statement =>
						statement.type === "ExportNamedDeclaration" ||
						(statement.type === "TSImportEqualsDeclaration" && statement.isExport),
				);
				declaredIn(exports, exported);
			}
			if (exported.length === 0) continue;
			for (const block of group)
				blockBindings.push({ start: block.start ?? 0, end: block.end ?? 0, names: new Set(exported) });
		}
	};
	const visitBlocks = (node: BabelNode.Node) => {
		if (isFunction(node)) return;
		const bound: string[] = [];
		if (node.type === "BlockStatement" || node.type === "StaticBlock" || node.type === "TSModuleBlock") {
			declaredIn(node.body, bound);
			mergeNamespaces(node.body);
		} else if (node.type === "SwitchStatement")
			declaredIn(
				node.cases.flatMap(each => each.consequent),
				bound,
			);
		else if (node.type === "CatchClause") boundNames(node.param, bound);
		else if (node.type === "ForStatement" && node.init) declaredIn([node.init], bound);
		else if (node.type === "ForInStatement" || node.type === "ForOfStatement") declaredIn([node.left], bound);
		if (bound.length > 0) blockBindings.push({ start: node.start ?? 0, end: node.end ?? 0, names: new Set(bound) });
		for (const child of children(node)) visitBlocks(child);
	};
	if (program.type === "Program") {
		mergeNamespaces(program.body);
		for (const statement of program.body) visitBlocks(statement);
	}
	/** Whether a block outside every function around `at` binds `name` where `at` reads it. */
	const blockBound = (name: string, at: BabelNode.Node) =>
		blockBindings.some(
			scope => scope.names.has(name) && (at.start ?? -1) >= scope.start && (at.end ?? Infinity) <= scope.end,
		);
	/** The guard read a callee is, by what its name is bound to; `undefined` for any other function. */
	const guardName = (callee: BabelNode.Node, functions: readonly FunctionNode[]): string | undefined => {
		const local = (name: string) => functions.some(fn => scopeNames(fn).has(name)) || blockBound(name, callee);
		if (callee.type === "Identifier") {
			const name = importedGuards.get(callee.name) ?? (ownGuards.has(callee.name) ? callee.name : undefined);
			return name === undefined || !GUARD_READS.has(name) || local(callee.name) ? undefined : name;
		}
		if (
			(callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
			!callee.computed &&
			callee.object.type === "Identifier"
		) {
			const name = keyName(callee.property);
			const from = guardNamespaces.get(callee.object.name);
			if (
				name !== undefined &&
				GUARD_READS.has(name) &&
				from !== undefined &&
				GUARD_MODULES.get(name) === from &&
				!local(callee.object.name)
			) {
				return name;
			}
		}
		return undefined;
	};

	const found: { node: BabelNode.Node; unreadable: boolean; functions: FunctionNode[]; names: string[] }[] = [];
	const sited = new Set<BabelNode.Node>();
	const guards: {
		name: string;
		deferred: boolean;
		function: FunctionNode | undefined;
		functions: FunctionNode[];
		names: string[];
		senders: WrappedSender[];
		forwarded: boolean;
	}[] = [];
	/** The expressions of the deferred guard reads' own calls that name the senders they wrap. */
	const wrapped = new Set<BabelNode.Node>();
	/** The name of each named function, and the functions a call by a bare name can reach, by that name. */
	const functionNames = new Map<FunctionNode, string>();
	const callable = new Map<string, FunctionNode[]>();
	/** Each named function of the file, with the functions around it (outermost first, itself last). */
	const namedFunctions: { node: FunctionNode; name: string; chain: FunctionNode[] }[] = [];
	/** Each call that reads a guard, by the read. */
	const guardCalls = new Map<BabelNode.Node, string>();
	const walk = (
		node: BabelNode.Node,
		parent: BabelNode.Node | undefined,
		functions: FunctionNode[],
		names: string[],
		fn: { name?: string; params: string[] },
	) => {
		if (isFunction(node)) {
			functions = [...functions, node];
			const name = functionName(node, parent);
			if (name) {
				names = [...names, name];
				functionNames.set(node, name);
				if (
					node.type === "FunctionDeclaration" ||
					(parent?.type === "VariableDeclarator" && parent.init === node)
				) {
					callable.set(name, [...(callable.get(name) ?? []), node]);
				}
			}
			fn = { name, params: [] };
			for (const param of node.params) boundNames(param, fn.params);
			if (name) namedFunctions.push({ node, name, chain: functions });
		}
		const site = (unreadable: boolean, at: BabelNode.Node = node) => {
			if (sited.has(at)) return;
			sited.add(at);
			found.push({ node: at, unreadable, functions, names });
		};
		/**
		 * A write of `value` to the key `key` of `target` after the object is built (`key` is `undefined` when it is
		 * built at run time): a site when the key is `method`, or when it can be and the value is a POST, or the
		 * target is a request's init.
		 */
		const writes = (
			target: BabelNode.Node,
			key: string | undefined,
			value: BabelNode.Node | "unreadable" | undefined,
		) => {
			if (value === undefined) return;
			const method = value === "unreadable" ? "unreadable" : methodOf(value);
			if (method === "other") return;
			if (key === "method") site(method === "unreadable");
			else if (key === undefined && (method === "post" || initTarget(target))) site(true);
		};
		/**
		 * `+=` of `value` onto the key `key` of `target`: the method it leaves is what the key held joined to `value`.
		 * What it held is read from the object a `const` of the file binds. A join that is a POST is a site; one the
		 * census cannot read is an unreadable site unless no value of `value` can end a POST.
		 */
		const appends = (target: BabelNode.Node, key: string | undefined, value: BabelNode.Node) => {
			if (key !== undefined && key !== "method") return;
			const tails = methods(value);
			const endsPost = tails === undefined || tails.some(tail => "post".endsWith(tail.toLowerCase()));
			if (key === undefined) {
				if (endsPost) writes(target, key, "unreadable");
				return;
			}
			const held = heldMethods(target);
			const joins = held && tails && held.flatMap(head => tails.map(tail => head + tail));
			if (joins?.some(join => join.toUpperCase() === "POST")) site(false);
			else if (endsPost) site(true);
		};
		if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
			const name = guardName(node.callee, functions);
			if (name !== undefined) {
				guardCalls.set(node, name);
				const deferred = DEFERRED_GUARDS.has(name);
				const senders: WrappedSender[] = deferred ? wrappedSenders(name, node) : [];
				for (const sender of senders) if (sender.node) wrapped.add(sender.node);
				guards.push({ name, deferred, function: functions.at(-1), functions, names, senders, forwarded: false });
			}
			if (node.callee.type === "Import" && literal(node.arguments[0]) === undefined) site(true);
			const sender = liftedCallee(node.callee);
			if (sender) {
				const key = `${sender.file}#${sender.name}`;
				liftedCalls.set(key, (liftedCalls.get(key) ?? 0) + 1);
				const argument = node.arguments[sender.argument];
				if (argument === undefined) {
					// No argument: the sender's own default method, which the census read where the sender is.
				} else if (argument.type === "SpreadElement" || argument.type === "ArgumentPlaceholder")
					site(true, argument);
				else if (sender.key === undefined) {
					const method = methodOf(argument);
					if (method !== "other") site(method === "unreadable", argument);
				} else {
					// The options object the call passes, written in the call or bound by a `const` of the file.
					const object = asObject(argument);
					const keys = object && hiddenKeys(object);
					const given = object?.properties.find(
						(property): property is BabelNode.ObjectProperty =>
							property.type === "ObjectProperty" && propertyKey(property) === sender.key,
					);
					const method = given ? methodOf(given.value) : "other";
					if (!object || keys?.computed || keys?.spread) site(true, argument);
					else if (given && method !== "other") site(method === "unreadable", given);
				}
			}
		}
		// A sender whose caller gives the method, used other than in a call: the census cannot follow where it goes.
		const escapes =
			(node.type === "Identifier" &&
				bound.has(node.name) &&
				!(
					((parent?.type === "CallExpression" || parent?.type === "OptionalCallExpression") &&
						parent.callee === node) ||
					((parent?.type === "MemberExpression" || parent?.type === "OptionalMemberExpression") &&
						parent.property === node &&
						!parent.computed) ||
					((parent?.type === "ObjectProperty" ||
						parent?.type === "ObjectMethod" ||
						parent?.type === "ClassMethod") &&
						parent.key === node &&
						!parent.computed) ||
					parent?.type === "ImportSpecifier" ||
					parent?.type === "ImportDefaultSpecifier" ||
					parent?.type === "TSTypeQuery" ||
					parent?.type === "TSQualifiedName" ||
					(parent?.type === "FunctionDeclaration" && parent.id === node) ||
					(parent?.type === "VariableDeclarator" && parent.id === node)
				)) ||
			((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
				node.object.type === "ThisExpression" &&
				!node.computed &&
				onThis.has(keyName(node.property) ?? "") &&
				!(
					(parent?.type === "CallExpression" || parent?.type === "OptionalCallExpression") &&
					parent.callee === node
				));
		if (escapes) site(true);
		if (node.type === "ImportExpression" && literal(node.source) === undefined) site(true);
		if (node.type === "ObjectProperty" && propertyKey(node) === "method") {
			const method = methodOf(node.value);
			if (method === "post") site(false);
			else if (method === "unreadable" && initLike(parent)) site(true);
		}
		// A POST under a key built at run time can be the method: what that object sends nobody can read. The site is
		// the object, so a built key the object's other rules also read is one site.
		if (
			node.type === "ObjectProperty" &&
			node.computed &&
			propertyKey(node) === undefined &&
			methodOf(node.value) === "post"
		) {
			site(true, parent);
		}
		// A key built at run time can be `method`, and a spread can carry one: the init sends what nobody can read.
		if (hiddenMethod(node, parent) || initTyped(node, parent)) site(true);
		// A method written after the init is built: through a member, `Reflect.set` or `Object.defineProperty`, or copied
		// in by an `Object.assign` from an object the census cannot read.
		if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") {
			const key = keyOf(node.left.property, node.left.computed);
			if (node.operator === "+=") appends(node.left.object, key, node.right);
			else if (
				node.operator === "=" ||
				node.operator === "||=" ||
				node.operator === "&&=" ||
				node.operator === "??="
			) {
				writes(node.left.object, key, node.right);
			}
		}
		if (
			(node.type === "CallExpression" || node.type === "OptionalCallExpression") &&
			node.callee.type === "MemberExpression" &&
			node.callee.object.type === "Identifier" &&
			!node.callee.computed
		) {
			const call = `${node.callee.object.name}.${keyName(node.callee.property)}`;
			const [target, key, value] = node.arguments;
			if (call === "Reflect.set" && target && key && value) writes(target, keyOf(key, true), value);
			else if (call === "Object.defineProperty" && target && key) writes(target, keyOf(key, true), described(value));
			else if (call === "Object.assign" && target && initTarget(target) && node.arguments.slice(1).some(hides)) {
				site(true);
			}
		}
		for (const child of children(node)) walk(child, node, functions, names, fn);
	};
	walk(program, undefined, [], [], { params: [] });

	// What a named function hands back: each sender its returned values can reach. A returned value is followed
	// through `?:`, `??`, `||`, `&&`, casts, `await` and `.bind`; through each value its name is given in the scope that
	// binds it; into a function of the file a call names by its bare name; and into a function it returns, whose every
	// call that hands on one of its own parameters (the request its caller sends), or whose callee is a sender as a
	// returned value is, sends through its callee, which must be a deferred read's result. The global `fetch`, a
	// parameter, a member, `this`, and a name the census cannot follow (an import, a name given by a pattern, a name
	// nothing binds) are senders no read wraps. A name declared without a type and given an object, an array or a
	// literal holds no sender: TypeScript keeps it to that type. A call's result is no sender, but a deferred read's
	// (which wraps it) or a function's of the file (which is followed).
	type Scope = FunctionNode | BabelNode.Program;
	const chains = new Map<FunctionNode, FunctionNode[]>();
	for (const { node, chain } of namedFunctions) chains.set(node, chain);
	const topNames = new Set<string>();
	if (program.type === "Program") {
		for (const statement of program.body) {
			const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
			if (
				(declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") &&
				declaration.id
			) {
				topNames.add(declaration.id.name);
			} else if (declaration?.type === "VariableDeclaration") {
				const names: string[] = [];
				for (const declarator of declaration.declarations) boundNames(declarator.id, names);
				for (const name of names) topNames.add(name);
			} else if (statement.type === "ImportDeclaration") {
				for (const specifier of statement.specifiers) topNames.add(specifier.local.name);
			}
		}
	}
	const NO_FUNCTION = new Set([
		"NewExpression",
		"ObjectExpression",
		"ArrayExpression",
		"StringLiteral",
		"NumericLiteral",
		"BooleanLiteral",
		"NullLiteral",
		"BigIntLiteral",
		"RegExpLiteral",
		"TemplateLiteral",
	]);
	/**
	 * Every value `name` is given in `scope`, the scope that binds it: `opaque` when one of them is out of the census's
	 * sight (a pattern, an import, a loop's binding), `fixed` when a declaration without a type gives it a value that
	 * is no function.
	 */
	const bindings = new Map<Scope, Map<string, { values: BabelNode.Node[]; opaque: boolean; fixed: boolean }>>();
	const valuesOf = (name: string, scope: Scope) => {
		const known = bindings.get(scope)?.get(name);
		if (known) return known;
		const values: BabelNode.Node[] = [];
		let opaque = false;
		let fixed = false;
		const named = (pattern: BabelNode.Node | null | undefined) => {
			const names: string[] = [];
			boundNames(pattern, names);
			return names.includes(name);
		};
		const visit = (node: BabelNode.Node) => {
			if (node !== scope && isFunction(node) && scopeNames(node).has(name)) return;
			if (node.type === "VariableDeclarator") {
				if (node.id.type === "Identifier" && node.id.name === name) {
					if (node.init) values.push(node.init);
					if (node.init && !node.id.typeAnnotation && NO_FUNCTION.has(node.init.type)) fixed = true;
				} else if (node.id.type !== "Identifier" && named(node.id)) opaque = true;
			} else if (node.type === "FunctionDeclaration" && node.id?.name === name) values.push(node);
			else if (node.type === "AssignmentExpression") {
				if (node.left.type === "Identifier" && node.left.name === name) {
					if (node.operator === "=") values.push(node.right);
					else opaque = true;
				} else if (node.left.type !== "Identifier" && node.left.type !== "MemberExpression" && named(node.left)) {
					opaque = true;
				}
			} else if ((node.type === "ForOfStatement" || node.type === "ForInStatement") && named(node.left))
				opaque = true;
			else if (node.type === "CatchClause" && named(node.param)) opaque = true;
			else if (
				(node.type === "ImportSpecifier" ||
					node.type === "ImportDefaultSpecifier" ||
					node.type === "ImportNamespaceSpecifier") &&
				node.local.name === name
			) {
				opaque = true;
			}
			for (const child of children(node)) visit(child);
		};
		visit(scope.type === "Program" ? scope : scope.body);
		const bound = { values, opaque, fixed };
		if (!bindings.has(scope)) bindings.set(scope, new Map());
		bindings.get(scope)?.set(name, bound);
		return bound;
	};
	/** The scope of `chain` (innermost first) that binds `name`, the file's own, or `undefined`. */
	const scopeOf = (name: string, chain: readonly FunctionNode[]): Scope | undefined => {
		for (const fn of chain) if (scopeNames(fn).has(name)) return fn;
		return program.type === "Program" && topNames.has(name) ? program : undefined;
	};
	const deferredCall = (node: BabelNode.Node) => DEFERRED_GUARDS.has(guardCalls.get(node) ?? "");
	const paramNames = (fn: FunctionNode) => {
		const names: string[] = [];
		for (const param of fn.params) boundNames(param, names);
		return names;
	};
	const returnedValues = (fn: FunctionNode): BabelNode.Node[] => {
		if (fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement") return [fn.body];
		const out: BabelNode.Node[] = [];
		const visit = (node: BabelNode.Node) => {
			if (node.type === "ReturnStatement" && node.argument) out.push(node.argument);
			if (isFunction(node)) return;
			for (const child of children(node)) visit(child);
		};
		visit(fn.body);
		return out;
	};
	/**
	 * Whether a function the caller sends through hands the request to a callee that is not a deferred read's result,
	 * or calls a sender, whatever its arguments.
	 */
	const checking = new Set<FunctionNode>();
	const sendsUnguarded = (fn: FunctionNode, chain: readonly FunctionNode[]): boolean => {
		// A function read again while it is read (a sender that calls itself) adds no path of its own.
		if (checking.has(fn)) return false;
		checking.add(fn);
		try {
			const request = paramNames(fn);
			const outerParams = chain.flatMap(paramNames);
			const handed = (argument: BabelNode.Node) =>
				(argument.type === "Identifier" && request.includes(argument.name)) ||
				(argument.type === "SpreadElement" &&
					argument.argument.type === "Identifier" &&
					request.includes(argument.argument.name));
			const guarded = (callee: BabelNode.Node, inner: readonly FunctionNode[]): boolean => {
				if (deferredCall(callee)) return true;
				let root: BabelNode.Node = callee;
				while (root.type === "MemberExpression" || root.type === "OptionalMemberExpression") root = root.object;
				if (root.type === "Identifier" && NO_SENDER_GLOBALS.has(root.name) && !scopeOf(root.name, inner))
					return true;
				if (callee.type !== "Identifier") return false;
				const scope = scopeOf(callee.name, inner);
				if (scope === undefined) return false;
				const bound = valuesOf(callee.name, scope);
				return !bound.opaque && bound.values.length > 0 && bound.values.every(deferredCall);
			};
			// What each function inside this one is handed: a call that takes it as an argument (a callback, as in
			// `.then(f => ...)`), and a call of a name bound to it (`const go = s => ...; go(secondary)`).
			type Feed = BabelNode.CallExpression | BabelNode.OptionalCallExpression;
			const feeds = new Map<FunctionNode, { call: Feed; callback: boolean }[]>();
			const feed = (node: BabelNode.Node, inner: readonly FunctionNode[]) => {
				if (isFunction(node)) inner = [node, ...inner];
				if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
					const call = node;
					const add = (target: BabelNode.Node, callback: boolean) => {
						if (isFunction(target)) feeds.set(target, [...(feeds.get(target) ?? []), { call, callback }]);
					};
					for (const argument of call.arguments) add(argument, true);
					const callee = call.callee;
					const scope = callee.type === "Identifier" ? scopeOf(callee.name, inner) : undefined;
					if (callee.type === "Identifier" && scope !== undefined)
						for (const value of valuesOf(callee.name, scope).values) add(value, false);
				}
				for (const child of children(node)) feed(child, inner);
			};
			feed(fn.body, [fn, ...chain]);
			/**
			 * Whether a value handed to a function may be a sender: a value that reaches one, a spread or array entry
			 * that holds one, a member of a value that holds one, or a call's result where an argument holds one
			 * (`Promise.resolve(secondary)`). A deferred read's result holds none.
			 */
			const holds = (node: BabelNode.Node, around: readonly FunctionNode[]): boolean => {
				switch (node.type) {
					case "SpreadElement":
						return holds(node.argument, around);
					case "ArrayExpression":
						return node.elements.some(element => element !== null && holds(element, around));
					case "MemberExpression":
					case "OptionalMemberExpression":
						return holds(node.object, around);
					case "CallExpression":
					case "OptionalCallExpression":
						return !deferredCall(node) && node.arguments.some(argument => holds(argument, around));
					default:
						return reaches(node, outerParams, around, new Set());
				}
			};
			/**
			 * Whether a parameter `name` of `scope` may be a sender. This function's own parameters are the request,
			 * and no sender, but where a plain default holds one. A parameter of a function inside it holds what that
			 * function is handed too: a callback, what its call's callee and other arguments hold; a function called
			 * by a name, the argument in its place, or every one from there for a rest parameter or after a spread.
			 */
			const fed = (scope: FunctionNode, name: string, inner: readonly FunctionNode[]): boolean => {
				const outer = inner.slice(inner.indexOf(scope));
				const index = scope.params.findIndex(param => {
					const names: string[] = [];
					boundNames(param, names);
					return names.includes(name);
				});
				const param = scope.params[index];
				// `s = secondary`: what the parameter holds when the caller passes none.
				if (
					param?.type === "AssignmentPattern" &&
					param.left.type === "Identifier" &&
					param.left.name === name &&
					holds(param.right, outer)
				) {
					return true;
				}
				if (scope === fn) return false;
				const around = outer.slice(1);
				return (feeds.get(scope) ?? []).some(({ call, callback }) => {
					if (callback)
						return (
							holds(call.callee, around) ||
							call.arguments.some(argument => argument !== scope && holds(argument, around))
						);
					const spread = call.arguments.findIndex(argument => argument.type === "SpreadElement");
					const from = spread >= 0 && spread <= index ? spread : index;
					const given =
						param?.type === "RestElement" || from < index
							? call.arguments.slice(from)
							: call.arguments.slice(index, index + 1);
					return given.some(argument => holds(argument, around));
				});
			};
			// A callee that is a sender, or a member of one: a sender handed to a function around this one (its
			// parameter); a name of this function, of one around it or of the file whose values reach a sender as a
			// returned value's do (`const s = secondary`, `const impl = fetchImpl ?? fetch`, a `let` assigned later,
			// `secondary.bind(x)`) or that the census cannot follow (an import, a pattern's, one nothing binds); an object
			// literal that holds one in a value, a getter's return or a method that sends, or an array literal that holds
			// one in an entry, bound here or at the file's top level; a parameter fed one ({@link fed}); or `this`.
			// Called here, it takes the request whatever the arguments: `s(String(url), { ...init })` sends as
			// `secondary(url, init)` does.
			const sendingCallee = (callee: BabelNode.Node, inner: readonly FunctionNode[]): boolean => {
				let root: BabelNode.Node = callee;
				while (root.type === "MemberExpression" || root.type === "OptionalMemberExpression") root = root.object;
				if (root.type !== "Identifier") return reaches(root, outerParams, inner, new Set());
				const scope = scopeOf(root.name, inner);
				if (scope === undefined) return reaches(root, outerParams, inner, new Set());
				const top = scope.type === "Program";
				if (!top && !chain.includes(scope) && paramNames(scope).includes(root.name))
					return fed(scope, root.name, inner);
				if (root !== callee) {
					// A literal at the file's top level is read from no function around this one.
					const outer = top ? [] : inner.slice(inner.indexOf(scope));
					for (let value of valuesOf(root.name, scope).values) {
						while (
							value.type === "TSAsExpression" ||
							value.type === "TSSatisfiesExpression" ||
							value.type === "TSNonNullExpression" ||
							value.type === "ParenthesizedExpression"
						) {
							value = value.expression;
						}
						const reached = (entry: BabelNode.Node) => reaches(entry, outerParams, outer, new Set());
						// An object literal holds a sender in a value that reaches one, a getter that returns one, a
						// method that sends, or a spread; an array literal in an entry (or what an entry spreads) that
						// reaches one.
						if (
							(value.type === "ObjectExpression" &&
								value.properties.some(
									property =>
										property.type === "SpreadElement" ||
										(property.type === "ObjectMethod" &&
											(sendsUnguarded(property, outer) ||
												(property.kind === "get" &&
													returnedValues(property).some(returned =>
														reaches(returned, outerParams, [property, ...outer], new Set()),
													)))) ||
										(property.type === "ObjectProperty" && reached(property.value)),
								)) ||
							(value.type === "ArrayExpression" &&
								value.elements.some(
									element =>
										element !== null &&
										reached(element.type === "SpreadElement" ? element.argument : element),
								))
						) {
							return true;
						}
					}
				}
				return reaches(root, outerParams, inner, new Set());
			};
			/** The callee a call runs: `Reflect.apply(f, self, args)` runs `f`; any other call runs its own callee. */
			const applied = (node: BabelNode.CallExpression | BabelNode.OptionalCallExpression) => {
				const callee = node.callee;
				const [target] = node.arguments;
				const reflected =
					(callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
					callee.object.type === "Identifier" &&
					callee.object.name === "Reflect" &&
					keyName(callee.property) === "apply";
				return reflected && target !== undefined ? target : callee;
			};
			// A call that reads a guard is no send: its result wraps the sender, or it answers where it is written.
			const visit = (node: BabelNode.Node, inner: readonly FunctionNode[]): boolean => {
				if (isFunction(node)) inner = [node, ...inner];
				if ((node.type === "CallExpression" || node.type === "OptionalCallExpression") && !guardCalls.has(node)) {
					const callee = applied(node);
					if ((node.arguments.some(handed) || sendingCallee(callee, inner)) && !guarded(callee, inner))
						return true;
				}
				return children(node).some(child => visit(child, inner));
			};
			return visit(fn.body, [fn, ...chain]);
		} finally {
			checking.delete(fn);
		}
	};
	const reaches = (
		node: BabelNode.Node,
		params: readonly string[],
		chain: readonly FunctionNode[],
		seen: Set<BabelNode.Node>,
	): boolean => {
		if (seen.has(node)) return false;
		seen.add(node);
		const next = (value: BabelNode.Node) => reaches(value, params, chain, seen);
		switch (node.type) {
			case "ConditionalExpression":
				return next(node.consequent) || next(node.alternate);
			case "LogicalExpression":
				return (node.operator !== "&&" && next(node.left)) || next(node.right);
			case "TSAsExpression":
			case "TSSatisfiesExpression":
			case "TSNonNullExpression":
			case "TSTypeAssertion":
			case "ParenthesizedExpression":
				return next(node.expression);
			case "AwaitExpression":
				return next(node.argument);
			case "SequenceExpression": {
				const last = node.expressions.at(-1);
				return last !== undefined && next(last);
			}
			case "CallExpression":
			case "OptionalCallExpression": {
				if (deferredCall(node)) return false;
				// `x.bind(...)` is `x` with its `this` and leading arguments fixed.
				const callee = node.callee;
				if (
					(callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
					!callee.computed &&
					callee.property.type === "Identifier" &&
					callee.property.name === "bind"
				) {
					return next(callee.object);
				}
				const [target, ...others] = callee.type === "Identifier" ? (callable.get(callee.name) ?? []) : [];
				return target !== undefined && others.length === 0 && handsBare(target, seen);
			}
			case "ThisExpression":
				return true;
			case "AssignmentExpression":
				// `(s = secondary)` is the value it assigns.
				return next(node.right);
			case "NewExpression": {
				// A proxy calls its target, unless a trap of its handler takes the call: a proxy of a sender, or one with
				// a handler that is not an empty object literal, counts as a sender. Any other construction is no sender.
				const [target, handler] = node.arguments;
				if (node.callee.type !== "Identifier" || node.callee.name !== "Proxy") return false;
				if (target !== undefined && next(target)) return true;
				return handler !== undefined && !(handler.type === "ObjectExpression" && handler.properties.length === 0);
			}
			case "Identifier": {
				if (params.includes(node.name)) return true;
				const scope = scopeOf(node.name, chain);
				if (scope === undefined) return node.name !== "undefined";
				const bound = valuesOf(node.name, scope);
				if (bound.fixed) return false;
				const outer = scope.type === "Program" ? [] : chain.slice(chain.indexOf(scope));
				return bound.opaque || bound.values.some(value => reaches(value, params, outer, seen));
			}
			case "MemberExpression":
			case "OptionalMemberExpression":
				return true;
			case "ArrowFunctionExpression":
			case "FunctionExpression":
			case "FunctionDeclaration":
				return sendsUnguarded(node, chain);
			default:
				return false;
		}
	};
	/** Whether some value `fn` returns reaches a sender no deferred read wraps. */
	const handsBare = (fn: FunctionNode, seen: Set<BabelNode.Node>): boolean => {
		if (seen.has(fn)) return false;
		seen.add(fn);
		const chain = [...(chains.get(fn) ?? [fn])].reverse();
		return returnedValues(fn).some(value => reaches(value, paramNames(fn), chain, seen));
	};
	// Read when a via asks: the census of every file needs only its sites.
	let bareSenders: string[] | undefined;
	const bareSenderFunctions = () =>
		(bareSenders ??= [
			...new Set(namedFunctions.filter(({ node }) => handsBare(node, new Set())).map(({ name }) => name)),
		]);

	// A deferred read covers the sends made through what it wraps. Any other use of the sender it wraps, or of an
	// object that holds that sender, in a function that holds the read is a path on which the sender goes on unread:
	// the read then covers no send, and no function around it covers a send as a via.
	const unguardedForwards = new Set<string>();
	const wrapping = guards.filter(guard => guard.senders.length > 0);
	if (wrapping.length > 0) {
		const refs = references();
		/**
		 * Whether a reference hands `sender` on unread: it is the sender, a member of it, or an object that holds it,
		 * other than in a deferred read's own call. An object that holds the sender, handed to a function of this file
		 * by its bare name, is followed into it; handed anywhere else, it is a forward.
		 */
		const forwards = (ref: Reference, sender: string[], seen: ReadonlySet<string>): boolean => {
			if (wrapped.has(ref.node)) return false;
			for (let index = 0; index < Math.min(ref.path.length, sender.length); index++) {
				const [a, b] = [ref.path[index], sender[index]];
				if (a !== b && a !== "*" && b !== "*") return false;
			}
			if (ref.path.length >= sender.length) return true;
			const call = ref.parent;
			if (
				(call?.type === "CallExpression" ||
					call?.type === "OptionalCallExpression" ||
					call?.type === "NewExpression") &&
				call.callee.type === "Identifier"
			) {
				const index = call.arguments.findIndex(argument => argument === ref.node);
				const [target, ...others] = callable.get(call.callee.name) ?? [];
				if (index >= 0 && target && others.length === 0) {
					return carries(target, index, sender.slice(ref.path.length), seen);
				}
			}
			return true;
		};
		/** Whether function `fn` hands on unread the sender its parameter `index` holds at the path `rest`. */
		const carries = (fn: FunctionNode, index: number, rest: string[], seen: ReadonlySet<string>): boolean => {
			const key = `${fn.start}:${index}:${rest.join(".")}`;
			// A cycle: the uses on it are the ones being read.
			if (seen.has(key)) return false;
			const last = fn.params.at(-1);
			const param = fn.params[index] ?? (last?.type === "RestElement" ? last : undefined);
			if (param === undefined) return false;
			const holder = param.type === "AssignmentPattern" ? param.left : param;
			if (holder.type !== "Identifier") return true;
			const next = new Set(seen).add(key);
			return (refs.get(holder.name) ?? []).some(
				ref => ref.functions.includes(fn) && forwards(ref, [holder.name, ...rest], next),
			);
		};
		for (const guard of wrapping) {
			for (const sender of guard.senders) {
				for (const ref of refs.get(sender.path[0] ?? "") ?? []) {
					const shared = guard.functions.filter(fn => ref.functions.includes(fn));
					if (shared.length === 0 || !forwards(ref, sender.path, new Set())) continue;
					guard.forwarded = true;
					for (const fn of shared) {
						const name = functionNames.get(fn);
						if (name !== undefined) unguardedForwards.add(name);
					}
				}
			}
		}
	}
	return {
		sites: found.map(({ node, unreadable, functions, names }) => ({
			file,
			in: names.at(-1) ?? "<top level>",
			line: node.loc?.start.line ?? 0,
			unreadable,
			guard: guards.find(guard =>
				guard.deferred
					? !guard.forwarded &&
						(guard.function === undefined ? functions.length === 0 : functions.includes(guard.function))
					: guard.function === functions.at(-1),
			)?.name,
		})),
		deferredGuardFunctions: [...new Set(guards.filter(guard => guard.deferred).flatMap(guard => guard.names))],
		get bareSenderFunctions() {
			return bareSenderFunctions();
		},
		unguardedForwardFunctions: [...unguardedForwards],
		liftedCalls: Object.fromEntries(liftedCalls),
	};
}

/** Each TypeScript source file of `packages/<name>/src` under `root`. */
function sourceFiles(root: string): string[] {
	const files: string[] = [];
	const packages = path.join(root, "packages");
	if (!fs.existsSync(packages)) return files;
	for (const name of fs.readdirSync(packages).sort()) {
		const src = path.join(packages, name, "src");
		if (!fs.existsSync(src)) continue;
		for (const relative of (fs.readdirSync(src, { recursive: true }) as string[]).sort()) {
			if (!/\.(ts|tsx)$/.test(relative) || relative.endsWith(".d.ts")) continue;
			files.push(`packages/${name}/src/${relative.split(path.sep).join("/")}`);
		}
	}
	return files;
}

/**
 * `@babel/parser` reads the sources for the census. It is loaded here instead of imported at the top of this file:
 * a parser this package cannot resolve then fails the census rows by itself, with a message that names it, and every
 * other row of the file still runs. It is a dev dependency of this package, so `bun install` makes it resolvable.
 */
type ParseSource = typeof import("@babel/parser").parse;
let parseSource: ParseSource | undefined;
let parserError: string | undefined;

/** The parser's package. A row of this file names one that does not exist, to see the census rows fail without it. */
const PARSER_PACKAGE = process.env.PI_TEST_SENDERS_CENSUS_PARSER ?? "@babel/parser";

beforeAll(async () => {
	try {
		parseSource = ((await import(PARSER_PACKAGE)) as typeof import("@babel/parser")).parse;
	} catch (error) {
		parserError = `UNKNOWN: the senders census could not load ${PARSER_PACKAGE} from ${import.meta.dir}: ${
			error instanceof Error ? error.message : String(error)
		}. It is a dev dependency of @oh-my-pi/pi-ai; run bun install.`;
	}
});

/** The parser, or UNKNOWN: a census that cannot parse has read nothing, and says so. */
function parser(): ParseSource {
	if (parseSource === undefined) {
		throw new Error(parserError ?? "UNKNOWN: the senders census ran before @babel/parser was loaded");
	}
	return parseSource;
}

/** Parses `text` as the TypeScript of `file` (with JSX for `.tsx`). */
function parseText(file: string, text: string): BabelNode.Node {
	return parser()(text, {
		sourceType: "module",
		plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
	}).program;
}

/** Parses `file` under `root` as TypeScript (with JSX for `.tsx`). */
function parseFile(root: string, file: string): BabelNode.Node {
	return parseText(file, fs.readFileSync(path.join(root, file), "utf8"));
}

interface Census {
	/** The number of source files the census listed. */
	files: number;
	sites: FoundSite[];
	/** Each file the parser could not read, with its error: the census cannot say what it sends. */
	unparsed: string[];
	/** Each listed file the census did not read at all: it knows nothing about what these send. */
	skipped: string[];
	/** The calls the census read of each sender whose callers give the method, by `file#function`. */
	liftedCalls: Record<string, number>;
}

/** Each workspace package's name in `package.json`, with the directory of its sources. */
function packageSources(root: string): Map<string, string> {
	const sources = new Map<string, string>();
	const packages = path.join(root, "packages");
	if (!fs.existsSync(packages)) return sources;
	for (const name of fs.readdirSync(packages).sort()) {
		const manifest = path.join(packages, name, "package.json");
		if (!fs.existsSync(manifest) || !fs.existsSync(path.join(packages, name, "src"))) continue;
		const declared = JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: string };
		if (declared.name) sources.set(declared.name, `packages/${name}/src`);
	}
	return sources;
}

/** The senders of `senders` whose method each caller gives, for {@link ParseOptions.lifted}. */
function liftedSenders(senders: Record<string, Site[]>): LiftedSender[] {
	return Object.entries(senders).flatMap(([file, sites]) =>
		sites.flatMap(site => (site.callers ? [{ file, name: site.in, ...site.callers }] : [])),
	);
}

/**
 * The send sites of every source file under `root`. Every listed file is parsed: no text filter stands between the
 * census and a file, because a file can write `method` in a spelling a text filter does not match (an escape, a
 * computed key) and still send a POST. A file the census does not read lands in `skipped`, which is UNKNOWN.
 */
function senderCensus(root: string, senders: Record<string, Site[]> = SENDERS): Census {
	const files = sourceFiles(root);
	const sites: FoundSite[] = [];
	const unparsed: string[] = [];
	const reads = new Set<string>();
	const liftedCalls: Record<string, number> = {};
	const options: ParseOptions = { lifted: liftedSenders(senders), packages: packageSources(root) };
	for (const file of files) {
		try {
			const parsed = parseSites(file, parseFile(root, file), options);
			sites.push(...parsed.sites);
			for (const [sender, calls] of Object.entries(parsed.liftedCalls)) {
				liftedCalls[sender] = (liftedCalls[sender] ?? 0) + calls;
			}
		} catch (error) {
			if (parseSource === undefined) throw error;
			unparsed.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
		reads.add(file);
	}
	return { files: files.length, sites, unparsed, skipped: files.filter(file => !reads.has(file)), liftedCalls };
}

/**
 * A census that enumerated nothing is UNKNOWN, never a pass: it throws when it read no source file, when it skipped a
 * file it listed, when it found no site in the files it parsed, or when it read no call of a sender whose callers give
 * the method (a claim that the callers set it, with no caller read, is unchecked). The skip check comes before the
 * site check, so a scan that read part of the workspace cannot pass on the sites of the part it did read.
 */
function readCensus(root: string, senders: Record<string, Site[]> = SENDERS): Census {
	const census = senderCensus(root, senders);
	if (census.files === 0) throw new Error(`UNKNOWN: the senders census read no source file under ${root}/packages`);
	if (census.skipped.length > 0) {
		throw new Error(
			`UNKNOWN: the senders census listed ${census.files} files under ${root} and read ${
				census.files - census.skipped.length
			}; it says nothing about ${census.skipped.length}: ${census.skipped.slice(0, 5).join(", ")}`,
		);
	}
	if (census.sites.length === 0 && census.unparsed.length === 0) {
		throw new Error(`UNKNOWN: the senders census found no send site in the ${census.files} files under ${root}`);
	}
	const listed = new Set(sourceFiles(root));
	const unread = liftedSenders(senders)
		.map(sender => `${sender.file}#${sender.name}`)
		.filter(sender => listed.has(sender.split("#")[0] ?? "") && !census.liftedCalls[sender]);
	if (unread.length > 0) {
		throw new Error(
			`UNKNOWN: the senders census read no call of ${unread.join(", ")}, whose callers give the method`,
		);
	}
	return census;
}

/** Each file's sites in source order: a site's function, with " (unreadable)" when the census cannot read it. */
function siteNames(
	sites: readonly { file: string; in: string; unreadable?: string | boolean }[],
): Record<string, string[]> {
	const names: Record<string, string[]> = {};
	for (const site of sites) (names[site.file] ??= []).push(site.unreadable ? `${site.in} (unreadable)` : site.in);
	return names;
}

/** The sites `senders` names, each with its file. */
function namedSites(senders: Record<string, Site[]>): { file: string; in: string; unreadable?: string }[] {
	return Object.entries(senders).flatMap(([file, sites]) => sites.map(site => ({ file, ...site })));
}

/**
 * The model sites of `senders`, as `file#function`, whose send reads no guard that still holds when it goes out:
 * none in the step of the send itself, and none in the function its `via` names. A site the census did not find in
 * its place reads none.
 *
 * A `via` is a claim the census checks, in this file or another: the named function covers the site only when it
 * makes a deferred guard read (one that runs again for each send through what it hands out), no value it returns can
 * reach a sender no deferred read wraps (a caller's sender, the global `fetch`, a function that sends through
 * anything else, a value the census cannot follow), and no path through it hands the sender that read wraps on unread.
 * A function the census cannot read covers nothing.
 */
function bypasses(root: string, senders: Record<string, Site[]>, census: Census): string[] {
	const parsedFiles = new Map<string, ParsedFile | undefined>();
	const packages = packageSources(root);
	const viaReads = (via: string) => {
		const [file, name] = via.split("#");
		if (file === undefined || name === undefined) return false;
		if (!parsedFiles.has(file)) {
			try {
				parsedFiles.set(file, parseSites(file, parseFile(root, file), { packages }));
			} catch {
				parsedFiles.set(file, undefined);
			}
		}
		const parsed = parsedFiles.get(file);
		return (
			parsed !== undefined &&
			parsed.deferredGuardFunctions.includes(name) &&
			!parsed.bareSenderFunctions.includes(name) &&
			!parsed.unguardedForwardFunctions.includes(name)
		);
	};
	const found = new Map<string, FoundSite[]>();
	for (const site of census.sites) found.set(site.file, [...(found.get(site.file) ?? []), site]);
	const open: string[] = [];
	for (const [file, sites] of Object.entries(senders)) {
		sites.forEach((site, index) => {
			if (!("model" in site)) return;
			const at = found.get(file)?.[index];
			if (at?.in === site.in && at.guard !== undefined) return;
			if (site.via !== undefined && viaReads(site.via)) return;
			open.push(`${file}#${site.in}`);
		});
	}
	return open.sort();
}

const DUMP = "a request dump for the debug log, not a send";
const STREAM = "packages/ai/src/stream.ts#streamDispatch";

/** Each send site of `packages/<name>/src`, by file, in source order. */
const SENDERS: Record<string, Site[]> = {
	"packages/agent/src/compaction/compaction-v2-streaming.ts": [
		{
			in: "attemptCompactionV2Streaming",
			model: "remote V2 compaction POST to the Responses endpoint: assertModelCallAllowed right before fetchImpl (and the caller's transport fetch)",
		},
	],
	"packages/agent/src/compaction/openai.ts": [
		{
			in: "sendOpenAiRemoteCompaction",
			model: "remote compaction to /responses and /chat/completions: assertModelCallAllowed inside the dispatchWhenOpen send step; transportFetch",
		},
		{
			in: "postRemoteCompaction",
			model: "remote compaction to /responses and /chat/completions: assertModelCallAllowed inside the dispatchWhenOpen send step; transportFetch",
		},
	],
	"packages/agent/src/proxy.ts": [
		{ in: "streamProxy", model: "proxy /api/stream relaying a whole chat turn; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/ai/src/auth-broker/client.ts": [
		{ in: "reportClientUsage", notModel: "auth broker API (credentials, usage)" },
		{ in: "notifyUsageStale", notModel: "auth broker API (credentials, usage)" },
		{ in: "refreshCredential", notModel: "auth broker API (credentials, usage)" },
		{ in: "disableCredential", notModel: "auth broker API (credentials, usage)" },
		{ in: "uploadCredential", notModel: "auth broker API (credentials, usage)" },
		{ in: "upsertCredentialBlock", notModel: "auth broker API (credentials, usage)" },
		{
			in: "#request",
			callers: { argument: 0 },
			unreadable: "the call's `method` parameter (`GET`, `POST` or `DELETE`), passed on to #fetchRaw",
			notModel: "auth broker API (credentials, usage); its callers' method",
		},
		{
			in: "#fetchRaw",
			callers: { argument: 0 },
			unreadable: "the call's `method` parameter (`GET`, `POST` or `DELETE`), to the broker's own base URL",
			notModel: "auth broker API (credentials, usage); its callers' method",
		},
	],
	"packages/ai/src/auth-gateway/stdio.ts": [
		{
			in: "parseRequest",
			unreadable: "a stdio frame's `method` field, for a Request the gateway's own router answers",
			notSend: "the init of a stdio frame's request to the gateway's own handler",
		},
		{
			in: "parseRequest",
			unreadable: "a stdio frame's `method` field, for a Request the gateway's own router answers",
			notSend: "the init of a stdio frame's request to the gateway's own handler",
		},
	],
	"packages/ai/src/embeddings/openai-embeddings.ts": [
		{ in: "embedOpenAI", model: "OpenAI/OpenRouter-compatible /embeddings: guardedFetch" },
	],
	"packages/ai/src/images/factory-droid.ts": [
		{
			in: "generateFactoryDroidImage",
			model: "Factory proxy /generate, /images/generations, /images/edits: guardedFetch",
		},
		{
			in: "generateFactoryDroidImage",
			model: "Factory proxy /generate, /images/generations, /images/edits: guardedFetch",
		},
	],
	"packages/ai/src/images/google-antigravity.ts": [
		{
			in: "generateAntigravityImage",
			model: "Antigravity v1internal:streamGenerateContent image request: guardedFetch",
		},
	],
	"packages/ai/src/images/google-generative-ai.ts": [
		{ in: "generateGoogleImage", model: "Gemini models/<id>:generateContent image request: guardedFetch" },
	],
	"packages/ai/src/images/openai-hosted.ts": [
		{ in: "generateHostedImage", model: "OpenAI /responses carrying the image_generation tool: guardedFetch" },
	],
	"packages/ai/src/images/shared.ts": [
		{ in: "postJson", model: "shared image JSON and multipart posts: guardedFetch" },
		{ in: "postMultipart", model: "shared image JSON and multipart posts: guardedFetch" },
	],
	"packages/ai/src/judgment/native.ts": [
		{
			in: "#attempt",
			model: "native judgment endpoint, one POST per attempt: assertModelCallAllowed in the dispatch step",
		},
	],
	"packages/ai/src/model-call-guard.ts": [
		{
			in: "requestMethod",
			unreadable: "the method a caller's fetch call names, for a Request built only to read it",
			notSend: "a Request the runtime normalizes the method on; it is never sent",
		},
	],
	"packages/ai/src/providers/amazon-bedrock.ts": [
		{
			in: "authorize",
			model: "Bedrock invoke-with-response-stream and converse-stream: guardedRequestUrl read by fetchWithRetry each attempt",
		},
		{
			in: "sendBedrockRequest",
			model: "Bedrock invoke-with-response-stream and converse-stream: guardedRequestUrl read by fetchWithRetry each attempt",
		},
		{ in: "prepareBedrockAnthropicCompactionRequest", notSend: DUMP },
		{ in: "streamBedrock", notSend: DUMP },
	],
	"packages/ai/src/providers/anthropic-client.ts": [
		{
			in: "#fetchOnce",
			unreadable: "the HTTP client's `method` parameter; the caller's fetch sends the request",
			model: "Anthropic HTTP client send, its caller's method: options.fetch, the transport fetch",
			via: STREAM,
		},
	],
	"packages/ai/src/providers/anthropic-user-profiles.ts": [
		{
			in: "#request",
			callers: { argument: 0 },
			unreadable:
				"the caller's options with headers added; the method is the call's `method` parameter (`GET` or `POST`)",
			notModel: "Anthropic user profiles API",
		},
		{ in: "createUserProfile", notModel: "Anthropic user profiles API" },
		{ in: "updateUserProfile", notModel: "Anthropic user profiles API" },
		{ in: "createEnrollmentUrl", notModel: "Anthropic user profiles API" },
	],
	"packages/ai/src/providers/anthropic.ts": [
		{
			in: "wrapFetchForCch",
			unreadable: "the caller's `init.method`, passed on with the attested body",
			model: "OAuth billing attestation of the Messages request; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
		// The `rawRequestDump` the debug log shows; the request itself goes out through the SDK client's #fetchOnce.
		{ in: "prepareParams", notSend: DUMP },
		{ in: "streamAnthropicOnce", notSend: DUMP },
	],
	"packages/ai/src/providers/aws-credentials.ts": [
		{ in: "stsAssumeRole", notModel: "STS AssumeRole and SSO OIDC token" },
		{ in: "stsAssumeRole", notModel: "STS AssumeRole and SSO OIDC token" },
		{ in: "refreshSsoToken", notModel: "STS AssumeRole and SSO OIDC token" },
		{ in: "assumeRoleWithWebIdentity", notModel: "STS AssumeRole and SSO OIDC token" },
	],
	"packages/ai/src/providers/azure-openai-responses.ts": [{ in: "streamAzureOpenAIResponsesOnce", notSend: DUMP }],
	"packages/ai/src/providers/bedrock-mantle.ts": [
		{
			in: "signedFetch",
			unreadable: "the caller's `init.method`, signed and passed on to the caller's fetch",
			model: "Bedrock Mantle SigV4 signer, its caller's method: options.fetch, the transport fetch",
			via: STREAM,
		},
		{
			in: "signedFetch",
			unreadable: "the caller's `init.method`, signed and passed on to the caller's fetch",
			model: "Bedrock Mantle SigV4 signer, its caller's method: options.fetch, the transport fetch",
			via: STREAM,
		},
		{
			in: "authenticatedFetch",
			unreadable: "the caller's `init.method`, passed on with a bearer header",
			model: "Bedrock Mantle bearer-token fetch; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/providers/cursor.ts": [
		{
			in: "sendAppend",
			model: "Cursor HTTP/1 bidi append: the transport fetch its caller builds",
			via: "packages/ai/src/providers/cursor.ts#streamCursorWithWireMode",
		},
		{
			in: "run",
			model: "Cursor HTTP/1 run stream: the transport fetch its caller builds",
			via: "packages/ai/src/providers/cursor.ts#streamCursorWithWireMode",
		},
		{
			in: "streamCursorWithWireMode",
			model: "Cursor RunSSE and BidiAppend Connect frames: transportFetch; assertModelCallAllowed before each run",
		},
	],
	"packages/ai/src/providers/devin.ts": [
		{
			in: "heldFetch",
			unreadable: "the caller's `init.method`, passed on under the stream watchdog's signal",
			model: "Devin turn fetch under the stream watchdog; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
		{
			in: "streamDevin",
			model: "GetChatMessage turn and AssignModel router; it sends through options.fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
		{
			in: "fetchDevinAuthMetadata",
			model: "GetChatMessage turn and AssignModel router; it sends through options.fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
		{
			in: "assignDevinModel",
			model: "GetChatMessage turn and AssignModel router; it sends through options.fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/providers/factory-droid/gemini.ts": [
		{
			in: "streamFactoryDroidGemini",
			model: "Factory Droid Gemini /generate SSE turn; it sends through options.fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/providers/github-copilot-headers.ts": [
		{
			in: "wrapFetchForCopilotFallback",
			unreadable: "the caller's `init.method`, retried with another integration id",
			model: "Copilot integration-id retry of the request; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
		{
			in: "wrapFetchForCopilotFallback",
			unreadable: "the caller's `init.method`, retried with another integration id",
			model: "Copilot integration-id retry of the request; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/providers/gitlab-duo-workflow.ts": [
		{
			in: "fetchGitLabDuoWorkflowAvailableModels",
			notModel: "GraphQL models, direct_access token, workflow creation",
		},
		{
			in: "requestGitLabDuoWorkflowDirectAccess",
			notModel: "GraphQL models, direct_access token, workflow creation",
		},
		{ in: "createGitLabDuoWorkflow", notModel: "GraphQL models, direct_access token, workflow creation" },
	],
	"packages/ai/src/providers/gitlab-duo.ts": [
		{ in: "getDirectAccessToken", notModel: "GitLab third_party_agents direct_access token mint" },
	],
	"packages/ai/src/providers/google-auth.ts": [
		{ in: "postForToken", notModel: "Google OAuth token exchange and IAM impersonation" },
		{ in: "resolveAccessTokenUncached", notModel: "Google OAuth token exchange and IAM impersonation" },
	],
	"packages/ai/src/providers/google-gemini-cli.ts": [
		{
			in: "streamGoogleGeminiCli",
			model: "Code Assist v1internal:streamGenerateContent and its resend: guardedRequestUrl in fetchWithRetry; assertModelCallAllowed before the resend",
		},
		{
			in: "streamGoogleGeminiCli",
			model: "Code Assist v1internal:streamGenerateContent and its resend: guardedRequestUrl in fetchWithRetry; assertModelCallAllowed before the resend",
		},
		{
			in: "streamGoogleGeminiCli",
			model: "Code Assist v1internal:streamGenerateContent and its resend: guardedRequestUrl in fetchWithRetry; assertModelCallAllowed before the resend",
		},
	],
	"packages/ai/src/providers/google-shared.ts": [
		{ in: "streamGoogleGenAI", notSend: DUMP },
		{
			in: "openStreamAt",
			model: "Gemini and Vertex streamGenerateContent, regional and global: assertModelCallAllowed right before fetchImpl (transport fetch)",
		},
	],
	"packages/ai/src/providers/ollama.ts": [
		{ in: "streamOllamaOnce", model: "Ollama /api/chat: guardedRequestUrl read by fetchWithRetry each attempt" },
		{ in: "streamOllamaOnce", model: "Ollama /api/chat: guardedRequestUrl read by fetchWithRetry each attempt" },
	],
	"packages/ai/src/providers/openai-codex-responses.ts": [
		{ in: "createCodexRequestContext", notSend: DUMP },
		{ in: "streamOpenAICodexResponses", notSend: DUMP },
		{
			in: "openCodexSseEventStream",
			model: "Codex /responses over HTTP and WebSocket frames: guardedRequestUrl in fetchWithRetry; assertModelCallAllowed per frame",
		},
	],
	"packages/ai/src/providers/openai-completions.ts": [{ in: "createCompletionsStream", notSend: DUMP }],
	"packages/ai/src/providers/openai-responses.ts": [{ in: "streamOpenAIResponsesOnce", notSend: DUMP }],
	"packages/ai/src/providers/pi-native-client.ts": [
		{
			in: "streamPiNative",
			model: "pi auth-gateway /v1/pi/stream inference request; it sends through options.fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/providers/responses-websocket-connection.ts": [
		{ in: "streamRequest", notSend: "the debug record of a websocket send, not an HTTP request" },
	],
	"packages/ai/src/registry/api-key-validation.ts": [
		{
			in: "validateOpenAICompatibleApiKey",
			model: "one-token ping to /chat/completions and /v1/messages; reads no guard (KNOWN_BYPASSES)",
		},
		{
			in: "validateAnthropicCompatibleApiKey",
			model: "one-token ping to /chat/completions and /v1/messages; reads no guard (KNOWN_BYPASSES)",
		},
	],
	"packages/ai/src/registry/engine/common.ts": [
		{ in: "postTokenRequest", notModel: "declared OAuth token and device-auth posts" },
	],
	"packages/ai/src/registry/oauth/cursor.ts": [
		{ in: "refreshCursorToken", notModel: "Cursor token refresh and account-profile RPC" },
		{ in: "cursorConnectRequest", notModel: "Cursor token refresh and account-profile RPC" },
	],
	"packages/ai/src/registry/oauth/devin-windsurf.ts": [
		{ in: "exchangeWindsurfCode", notModel: "PKCE authorization-code exchange" },
	],
	"packages/ai/src/registry/oauth/github-copilot.ts": [
		{ in: "startDeviceFlow", notModel: "device code, access token, model-policy enablement" },
		{ in: "pollForGitHubAccessToken", notModel: "device code, access token, model-policy enablement" },
		{ in: "enableGitHubCopilotModel", notModel: "device code, access token, model-policy enablement" },
	],
	"packages/ai/src/registry/oauth/google-antigravity.ts": [
		{
			in: "requestCloudCodeAssist",
			callers: { argument: 0, key: "method" },
			unreadable: "the call's `method` parameter, to the Cloud Code Assist onboarding endpoint",
			notModel: "Cloud Code Assist onboarding at login",
		},
		{
			in: "requestCloudCodeAssist",
			unreadable: "the call's `method` parameter, to the Cloud Code Assist onboarding endpoint",
			notModel: "Cloud Code Assist onboarding at login",
		},
		{ in: "postLoadCodeAssist", notModel: "loadCodeAssist and onboardUser provisioning" },
		{ in: "onboardUser", notModel: "loadCodeAssist and onboardUser provisioning" },
	],
	"packages/ai/src/registry/oauth/google-gemini-cli.ts": [
		{ in: "discoverProject", notModel: "loadCodeAssist and onboardUser provisioning" },
		{ in: "discoverProject", notModel: "loadCodeAssist and onboardUser provisioning" },
	],
	"packages/ai/src/registry/oauth/google-oauth-shared.ts": [
		{
			in: "oauthFetch",
			unreadable: "the caller's `init.method`, passed on with a login timeout signal",
			notModel: "Google OAuth provisioning at login",
		},
	],
	"packages/ai/src/registry/oauth/kilo.ts": [{ in: "loginKilo", notModel: "device-auth code creation" }],
	"packages/ai/src/registry/oauth/mistral-vibe.ts": [
		{ in: "post", notModel: "console sign-in, poll and API-key exchange" },
	],
	"packages/ai/src/registry/oauth/muse-code.ts": [
		{ in: "requestMuseCodeKey", notModel: "Muse Code API-key exchange" },
	],
	"packages/ai/src/registry/oauth/openai-codex.ts": [
		{ in: "exchangeCodeForToken", notModel: "OAuth token and device-code endpoints" },
		{ in: "loginOpenAICodexDevice", notModel: "OAuth token and device-code endpoints" },
		{ in: "loginOpenAICodexDevice", notModel: "OAuth token and device-code endpoints" },
	],
	"packages/ai/src/registry/oauth/perplexity.ts": [
		{
			in: "request",
			unreadable: "the caller's `init.method`, passed on with the login's cookies",
			notModel: "Perplexity email login",
		},
		{ in: "httpEmailLogin", notModel: "Perplexity email, OTP and TOTP sign-in" },
		{ in: "httpEmailLogin", notModel: "Perplexity email, OTP and TOTP sign-in" },
		{ in: "httpEmailLogin", notModel: "Perplexity email, OTP and TOTP sign-in" },
	],
	"packages/ai/src/registry/oauth/snowflake.ts": [
		{ in: "exchangeToken", notModel: "Snowflake oauth token request and refresh" },
		{ in: "refreshSnowflakeToken", notModel: "Snowflake oauth token request and refresh" },
	],
	"packages/ai/src/registry/oauth/xiaomi.ts": [
		{
			in: "validateXiaomiApiKey",
			model: "one-token ping to /chat/completions per region; reads no guard (KNOWN_BYPASSES)",
		},
	],
	"packages/ai/src/registry/oauth/zai.ts": [{ in: "postJson", notModel: "Z.ai business login and API-key creation" }],
	"packages/ai/src/rerank/openrouter-rerank.ts": [
		{ in: "rerankOpenRouter", model: "OpenRouter-compatible /rerank: guardedFetch" },
	],
	"packages/ai/src/speech/transport.ts": [
		{ in: "postSpeechRequest", model: "speech synthesis under the model's base URL: guardedFetch" },
	],
	"packages/ai/src/stream.ts": [
		{
			in: "vertexFetch",
			unreadable: "the caller's `init.method`, or the rewritten request's own; a POST when neither says",
			model: "Vertex rawPredict rewrite, its caller's method: options.fetch, the transport fetch",
			via: STREAM,
		},
	],
	"packages/ai/src/transcription/openai-transcriptions.ts": [
		{ in: "transcribeOpenAI", model: "/audio/transcriptions multipart request; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/ai/src/usage/alibaba-token-plan.ts": [
		{ in: "fetchAlibabaTokenPlanUsage", notModel: "Alibaba console usage gateway" },
	],
	"packages/ai/src/usage/claude-reset.ts": [
		{ in: "consumeClaudeResetCredit", notModel: "Anthropic organization reset_rate_limits" },
	],
	"packages/ai/src/usage/devin.ts": [{ in: "fetchDevinUsage", notModel: "Devin GetUserStatus RPC" }],
	"packages/ai/src/usage/gemini.ts": [
		{ in: "loadCodeAssist", notModel: "loadCodeAssist and retrieveUserQuota" },
		{ in: "fetchQuota", notModel: "loadCodeAssist and retrieveUserQuota" },
	],
	"packages/ai/src/usage/google-antigravity.ts": [
		{ in: "fetchAntigravityEndpoint", notModel: "Antigravity quota and usage endpoints" },
	],
	"packages/ai/src/usage/openai-codex-reset.ts": [
		{ in: "consumeCodexResetCredit", notModel: "Codex reset-credit consume" },
	],
	"packages/ai/src/utils/openai-http.ts": [
		{
			in: "postOpenAIStream",
			model: "shared OpenAI-compatible SSE post, chat and responses: guardedRequestUrl read by fetchWithRetry each attempt",
		},
	],
	"packages/ai/src/utils/proxy.ts": [
		{
			in: "withProxyInit",
			unreadable: "the caller's `init.method`, carried into the init that names the proxy",
			notSend: "builds an init for its caller to send",
		},
	],
	"packages/ai/src/utils/request-compression.ts": [
		{
			in: "wrapped",
			unreadable: "the caller's `init.method`, passed on with the body compressed",
			model: "request body compression of a provider request; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/utils/transport-fetch.ts": [
		{
			in: "unreported",
			unreadable: "the caller's `init.method`, passed on with the dispatch report turned off",
			model: "held setup traffic that reports no dispatch; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
		{
			in: "fetchAuthorizedAtWire",
			unreadable: "the caller's `init.method`, passed on with the wire authorization on the init",
			model: "a provider request authorized where it leaves; it sends through the caller's fetch, the transport fetch stream() gives it",
			via: STREAM,
		},
	],
	"packages/ai/src/video/openrouter-video.ts": [
		{
			in: "authenticatedFetch",
			unreadable: "the caller's `init.method`, passed on with the key's header",
			model: "OpenRouter video job requests: guardedFetch in the same function reads the guards at each send",
		},
		{
			in: "submitOpenRouterVideo",
			model: "OpenRouter video submit: authenticatedFetch, a guardedFetch",
			via: "packages/ai/src/video/openrouter-video.ts#authenticatedFetch",
		},
	],
	"packages/catalog/src/discovery/antigravity.ts": [
		{ in: "fetchAntigravityDiscoveryResponse", notModel: "fetchAvailableModels discovery" },
	],
	"packages/catalog/src/discovery/cursor.ts": [{ in: "fetchCursorUnary", notModel: "Cursor model-catalog unary RPC" }],
	"packages/catalog/src/discovery/devin.ts": [{ in: "fetchDevinModels", notModel: "GetCliModelConfigs catalog RPC" }],
	"packages/catalog/src/discovery/gemini-cli.ts": [
		{ in: "fetchGeminiCliQuotaModels", notModel: "retrieveUserQuota and loadCodeAssist discovery" },
		{ in: "loadProjectId", notModel: "retrieveUserQuota and loadCodeAssist discovery" },
	],
	"packages/catalog/src/discovery/gitlab-duo-workflow.ts": [
		{ in: "postGraphQL", notModel: "GitLab GraphQL model-availability discovery" },
	],
	"packages/catalog/src/provider-models/ollama.ts": [
		{ in: "fetchShowMetadata", notModel: "Ollama cloud /api/show model metadata" },
	],
	"packages/catalog/src/provider-models/openai-compat.ts": [
		{ in: "fetchOllamaShowMetadata", notModel: "Ollama native /api/show model metadata" },
	],
	"packages/coding-agent/src/blob-broker/broker.ts": [
		{
			in: "purge",
			unreadable: "the purge plan's `action.method`, to the blob host the plan names",
			notModel: "blob host purge action",
		},
	],
	"packages/coding-agent/src/blob-broker/daemon.ts": [
		{
			in: "fetchUnix",
			unreadable: "the caller's `init.method`, to the blob daemon's unix socket",
			notModel: "blob broker daemon on a local unix socket",
		},
		{ in: "queryBlobBrokerDoctor", notModel: "the local blob-broker daemon over a unix socket" },
		{ in: "queryBlobBrokerProbe", notModel: "the local blob-broker daemon over a unix socket" },
		{ in: "queryBlobBrokerPurge", notModel: "the local blob-broker daemon over a unix socket" },
		{ in: "ensureBlob", notModel: "the local blob-broker daemon over a unix socket" },
		{ in: "ensureBlob", notModel: "the local blob-broker daemon over a unix socket" },
		{ in: "ensureLazy", notModel: "the local blob-broker daemon over a unix socket" },
		{ in: "smokeTestBlobBroker", notModel: "the local blob-broker daemon over a unix socket" },
	],
	"packages/coding-agent/src/blob-broker/provider-files-anthropic.ts": [
		{ in: "upload", notModel: "Anthropic Files API upload" },
	],
	"packages/coding-agent/src/blob-broker/provider-files-gemini.ts": [
		{ in: "upload", notModel: "Gemini Files upload start and finalize" },
		{ in: "upload", notModel: "Gemini Files upload start and finalize" },
	],
	"packages/coding-agent/src/blob-broker/provider-files-openai.ts": [
		{ in: "upload", notModel: "OpenAI Files API upload" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-anonymous.ts": [
		{ in: "uploadTextUrl", notModel: "anonymous file hosts" },
		{ in: "formDelete", notModel: "anonymous file hosts" },
		{ in: "upload", notModel: "anonymous file hosts" },
		{ in: "upload", notModel: "anonymous file hosts" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-cloud-drives.ts": [
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
		{ in: "upload", notModel: "Dropbox, OneDrive, Google Drive, Box, Pushbullet" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-discord.ts": [
		{ in: "upload", notModel: "Discord webhook file upload" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-image-hosts.ts": [
		{ in: "upload", notModel: "image hosts" },
		{ in: "upload", notModel: "image hosts" },
		{ in: "upload", notModel: "image hosts" },
		{ in: "upload", notModel: "image hosts" },
		{ in: "upload", notModel: "image hosts" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-legacy.ts": [
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
		{ in: "upload", notModel: "legacy ShareX-style file hosts" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-object-storage.ts": [
		{ in: "upload", notModel: "Google Cloud Storage and Backblaze B2" },
		{ in: "b2Json", notModel: "Backblaze B2 API" },
		{ in: "upload", notModel: "Google Cloud Storage and Backblaze B2" },
		{ in: "upload", notModel: "Google Cloud Storage and Backblaze B2" },
	],
	"packages/coding-agent/src/blob-broker/uploaders-self-hosted.ts": [
		{ in: "upload", notModel: "self-hosted upload servers" },
		{ in: "upload", notModel: "self-hosted upload servers" },
		{ in: "upload", notModel: "self-hosted upload servers" },
		{ in: "upload", notModel: "self-hosted upload servers" },
	],
	"packages/coding-agent/src/cli/auth-gateway-stdio.ts": [
		{
			in: "send",
			unreadable: "the incoming frame's own method, replayed to the gateway's router",
			notSend: "a request to the gateway's own handler; the handler's model calls are their own sites",
		},
	],
	"packages/coding-agent/src/cli/update-cli.ts": [
		{
			in: "resolveUpdateTargetFromPath",
			unreadable: "an install method (`bun`, `npm`), not a request",
			notSend: "an install method",
		},
	],
	"packages/coding-agent/src/config/model-discovery.ts": [
		{ in: "discoverOllamaModelMetadata", notModel: "Ollama /api/show discovery probe" },
	],
	"packages/coding-agent/src/eval/js/shared/local-module-loader.ts": [
		{
			in: "#ensureExternalModule",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports an eval cell's module by path",
		},
	],
	"packages/coding-agent/src/eval/js/shared/runtime.ts": [
		{
			in: "__omp_import__",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports an eval cell's module by path",
		},
		{
			in: "__omp_import__",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports an eval cell's module by path",
		},
		{
			in: "__omp_import_from__",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports an eval cell's module by path",
		},
		{
			in: "__omp_import_from__",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports an eval cell's module by path",
		},
	],
	"packages/coding-agent/src/export/custom-share.ts": [
		{
			in: "loadCustomShare",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports the user's share script",
		},
	],
	"packages/coding-agent/src/export/share.ts": [
		{ in: "uploadToServer", notModel: "share server sealed-session upload" },
	],
	"packages/coding-agent/src/extensibility/custom-commands/loader.ts": [
		{
			in: "loadCommandModule",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports a user command module",
		},
	],
	"packages/coding-agent/src/extensibility/hooks/loader.ts": [
		{
			in: "loadHook",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports a user hook module",
		},
	],
	"packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts": [
		{
			in: "resolveExtensionCommonJsRequire",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports a legacy extension module",
		},
		{
			in: "loadLegacyPiModule",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports a legacy extension module",
		},
		{
			in: "loadLegacyPiModule",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports a legacy extension module",
		},
	],
	"packages/coding-agent/src/hindsight/client.ts": [
		{ in: "retain", notModel: "Hindsight memory server API" },
		{ in: "retainBatch", notModel: "Hindsight memory server API" },
		{ in: "recall", notModel: "Hindsight memory server API" },
		{ in: "reflect", notModel: "Hindsight memory server API" },
		{ in: "createMentalModel", notModel: "Hindsight memory server API" },
		{ in: "refreshMentalModel", notModel: "Hindsight memory server API" },
		{
			in: "#request",
			callers: { argument: 0 },
			unreadable: "the call's `method` parameter, to the Hindsight server's base URL",
			notModel: "Hindsight memory server API",
		},
	],
	"packages/coding-agent/src/live/openai-transport.ts": [
		{ in: "#signal", model: "GPT-Live /live/sessions realtime session; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/coding-agent/src/live/transport.ts": [
		{ in: "#signalWithAccess", model: "Codex /codex/realtime/calls live signaling; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/coding-agent/src/mcp/json-rpc.ts": [{ in: "callMCP", notModel: "MCP server JSON-RPC request" }],
	"packages/coding-agent/src/mcp/oauth-flow.ts": [
		{ in: "exchangeToken", notModel: "OAuth token exchange and client registration" },
		{ in: "#tryRegisterClient", notModel: "OAuth token exchange and client registration" },
		{ in: "refreshMCPOAuthToken", notModel: "OAuth token exchange and client registration" },
	],
	"packages/coding-agent/src/mcp/smithery-auth.ts": [
		{ in: "createSmitheryCliAuthSession", notModel: "Smithery CLI auth session" },
	],
	"packages/coding-agent/src/mcp/transports/header-policy.ts": [
		{
			in: "mcpFetch",
			unreadable: "the caller's `init.method`, passed on with the merged MCP headers",
			notModel: "MCP server requests under the header policy",
		},
		{
			in: "mcpFetch",
			unreadable: "the caller's `init.method`, passed on with the merged MCP headers",
			notModel: "MCP server requests under the header policy",
		},
	],
	"packages/coding-agent/src/mcp/transports/http.ts": [
		{ in: "#executeRequest", notModel: "MCP streamable-HTTP messages" },
		{ in: "#sendServerResponse", notModel: "MCP streamable-HTTP messages" },
		{ in: "#sendServerResponse", notModel: "MCP streamable-HTTP messages" },
		{ in: "#sendNotification", notModel: "MCP streamable-HTTP messages" },
	],
	"packages/coding-agent/src/mcp/transports/sse.ts": [
		{ in: "#postJson", notModel: "MCP SSE message endpoint" },
		{ in: "#postJson", notModel: "MCP SSE message endpoint" },
	],
	"packages/coding-agent/src/modes/acp/acp-agent.ts": [
		{
			in: "#assertPersistedSessions",
			unreadable: "the JSON-RPC method name in an error's data, not a request",
			notSend: "the data of a JSON-RPC error",
		},
	],
	"packages/coding-agent/src/security/cloud.ts": [
		{
			in: "#request",
			callers: { argument: 1, key: "method" },
			unreadable: "the call's `options.method`, GET when it names none, to the Codex Security base URL",
			notModel: "Codex Security cloud API",
		},
		{ in: "startScan", notModel: "Codex Security scan configurations" },
	],
	"packages/coding-agent/src/session/request-capture-objects.ts": [
		{ in: "#put", notModel: "Google Cloud Storage capture upload" },
	],
	"packages/coding-agent/src/session/session-maintenance.ts": [
		{
			in: "#armedSpeculationValid",
			unreadable: "the compaction method of a summary message, not a request",
			notSend: "a compaction method",
		},
		{
			in: "#compactionReducesContext",
			unreadable: "the compaction method of a summary message, not a request",
			notSend: "a compaction method",
		},
	],
	"packages/coding-agent/src/session/session-storage-config.ts": [
		{
			in: "resolveModuleSessionStorage",
			unreadable: "imports a module by a path built at run time, so the census cannot name the target",
			notSend: "imports the user's session storage module",
		},
	],
	"packages/coding-agent/src/skillshare/client.ts": [
		{ in: "yank", notModel: "skillshare API" },
		{ in: "deprecate", notModel: "skillshare API" },
		{ in: "createToken", notModel: "skillshare API" },
		{ in: "importSkill", notModel: "skillshare API" },
		{
			in: "#json",
			callers: { argument: 0 },
			unreadable: "the call's `method` parameter, passed on to #fetch",
			notModel: "skillshare API",
		},
		{
			in: "#fetch",
			callers: { argument: 0 },
			unreadable: "the call's `method` parameter, to the skillshare registry's base URL",
			notModel: "skillshare API",
		},
	],
	"packages/coding-agent/src/spotlight/client.ts": [
		{ in: "rank", model: "Spotlight ranking judgment, priced per call; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/coding-agent/src/stream/clip-upload.ts": [{ in: "uploadClip", notModel: "omp stream server clip upload" }],
	"packages/coding-agent/src/thread/services/model-registry-mirror.ts": [
		{
			in: "workerFetch",
			unreadable: "the relayed wire request's method, as the other thread sent it",
			model: "relays a stream's fetch to the other thread: the stream's transport fetch reads the guards first",
			via: STREAM,
		},
	],
	"packages/coding-agent/src/tools/report-tool-issue.ts": [{ in: "postBatch", notModel: "grievance telemetry batch" }],
	"packages/coding-agent/src/web/firecrawl.ts": [{ in: "scrapeWithFirecrawl", notModel: "Firecrawl /scrape reader" }],
	"packages/coding-agent/src/web/kagi.ts": [{ in: "searchWithKagi", notModel: "Kagi search API" }],
	"packages/coding-agent/src/web/parallel.ts": [
		{ in: "searchWithParallel", notModel: "Parallel.ai search and extract" },
		{ in: "extractWithParallel", notModel: "Parallel.ai search and extract" },
	],
	"packages/coding-agent/src/web/scrapers/sourcegraph.ts": [{ in: "fetchGraphql", notModel: "Sourcegraph GraphQL" }],
	"packages/coding-agent/src/web/scrapers/types.ts": [
		{
			in: "loadPage",
			callers: { argument: 1, key: "method" },
			unreadable:
				"the caller's `options.method`, GET when it names none, to any URL the caller gives: the census reads the method of each call instead",
			notModel: "web page load of a scraper",
		},
	],
	"packages/coding-agent/src/web/scrapers/vscode-marketplace.ts": [
		{ in: "handleVscodeMarketplace", notModel: "VS Code Marketplace query" },
	],
	"packages/coding-agent/src/web/search/providers/anthropic.ts": [
		{
			in: "callSearch",
			model: "Anthropic Messages with the hosted web_search tool; reads no guard (KNOWN_BYPASSES)",
		},
	],
	"packages/coding-agent/src/web/search/providers/browser-page.ts": [
		{
			in: "fetchHtmlPage",
			unreadable: "the caller's `options.init` method, for a page a search result names",
			notModel: "web page load for a browser-backed search result",
		},
	],
	"packages/coding-agent/src/web/search/providers/codex.ts": [
		{
			in: "callCodexSearch",
			model: "Codex Responses with the hosted web_search tool: options.fetch, the guardedFetch runSearch gives it",
			via: "packages/coding-agent/src/web/search/providers/codex.ts#runSearch",
		},
	],
	"packages/coding-agent/src/web/search/providers/deepseek.ts": [
		{ in: "callDeepSeekSearch", notModel: "DeepSeek search engine API, no model" },
	],
	"packages/coding-agent/src/web/search/providers/duckduckgo.ts": [
		{ in: "callDuckDuckGoHtml", notModel: "DuckDuckGo HTML form" },
	],
	"packages/coding-agent/src/web/search/providers/exa.ts": [
		{ in: "callExaSearch", notModel: "Exa search API and Exa MCP" },
		{ in: "callExaMcpSearch", notModel: "Exa search API and Exa MCP" },
	],
	"packages/coding-agent/src/web/search/providers/firecrawl.ts": [
		{ in: "callFirecrawlSearch", notModel: "Firecrawl search API" },
	],
	"packages/coding-agent/src/web/search/providers/gemini.ts": [
		{ in: "callGeminiSearch", model: "Gemini grounded search: guardedRequestUrl" },
		{ in: "callGeminiDeveloperSearch", model: "Gemini grounded search: guardedRequestUrl" },
	],
	"packages/coding-agent/src/web/search/providers/keenable.ts": [
		{ in: "callKeenableSearch", notModel: "Keenable search API" },
	],
	"packages/coding-agent/src/web/search/providers/kimi.ts": [
		{ in: "callKimiSearch", notModel: "Kimi Code search API, no model" },
	],
	"packages/coding-agent/src/web/search/providers/ollama.ts": [
		{ in: "callOllamaSearch", notModel: "Ollama hosted web_search API, no model" },
	],
	"packages/coding-agent/src/web/search/providers/openai.ts": [
		{ in: "searchOpenAIResponses", model: "OpenAI Responses with the hosted web_search tool: guardedFetch" },
	],
	"packages/coding-agent/src/web/search/providers/openrouter.ts": [
		{ in: "searchOpenRouterGrounded", model: "OpenRouter chat with the web plugin: guardedFetch" },
	],
	"packages/coding-agent/src/web/search/providers/parallel.ts": [
		{ in: "searchWithAuthStorage", notModel: "Parallel.ai search API" },
	],
	"packages/coding-agent/src/web/search/providers/perplexity.ts": [
		{ in: "callPerplexityAsk", model: "Perplexity consumer ask endpoint; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/coding-agent/src/web/search/providers/startpage.ts": [
		{ in: "callStartpageHtml", notModel: "Startpage HTML form" },
	],
	"packages/coding-agent/src/web/search/providers/synthetic.ts": [
		{ in: "callSyntheticSearch", notModel: "Synthetic search API" },
	],
	"packages/coding-agent/src/web/search/providers/tavily.ts": [
		{ in: "callTavilySearch", notModel: "Tavily search API" },
	],
	"packages/coding-agent/src/web/search/providers/xai.ts": [
		{ in: "postXAIResponses", model: "xAI Responses with hosted search tools; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/coding-agent/src/web/search/providers/zai.ts": [
		{ in: "postZaiMcp", notModel: "Z.AI MCP web_search tool call" },
	],
	"packages/metaharness/src/runner.ts": [
		{
			in: "fetch",
			unreadable: "the proxied request's own method, to 127.0.0.1",
			notModel: "metaharness server routes",
		},
	],
	"packages/metaharness/src/web/app.tsx": [
		{ in: "AddArmForm", notModel: "metaharness own API" },
		{ in: "RunsPage", notModel: "metaharness own API" },
		{ in: "RunsPage", notModel: "metaharness own API" },
		{ in: "LaunchForm", notModel: "metaharness own API" },
	],
	"packages/mnemopi/src/core/embeddings.ts": [
		{ in: "embedApiBatch", model: "configured /embeddings endpoint: guardedRequestUrl" },
	],
	"packages/mnemopi/src/core/extraction/client.ts": [
		{ in: "callApi", model: "configured /chat/completions fact extraction; reads no guard (KNOWN_BYPASSES)" },
	],
	"packages/mnemopi/src/core/local-llm.ts": [
		{ in: "callRemoteLlm", model: "configured /chat/completions summarisation: guardedRequestUrl" },
	],
	"packages/mnemopi/src/core/patterns.ts": [
		{
			in: "constructor",
			unreadable: "a compression method on a record, not a request",
			notSend: "a compression method",
		},
	],
	"packages/stats/src/client/api.ts": [
		{ in: "closeDashboard", notModel: "omp stats server API" },
		{ in: "requestSync", notModel: "omp stats server API" },
		{ in: "startFrustrationRun", notModel: "omp stats server API" },
		{ in: "cancelFrustrationRun", notModel: "omp stats server API" },
	],
	"packages/utils/src/acp/transport.ts": [
		{
			in: "methodNotFound",
			unreadable: "the JSON-RPC method name in an error's data, not a request",
			notSend: "the data of a JSON-RPC error",
		},
	],
	"packages/utils/src/fetch-retry.ts": [
		{
			in: "sendFollowingRedirects",
			unreadable: "the caller's `init.method`, sent again to a redirect's target",
			model: "each send and redirect hop of a request its caller hands it: it follows each redirect itself, and each hop is a new call of the caller's fetch after the caller's `beforeHop`. Its callers read the guards on each hop: fetchWithRetry reads its function `url` (the guarded senders' guardedRequestUrl or ticketedRequestUrl) before each hop, followingRedirects sends each hop through the send step again (its guard read included), and each model site that reads the guards right before it sends reads them again in its `beforeHop`; the redirect census checks each one",
		},
	],
	"packages/utils/src/tls-fetch.ts": [
		{
			in: "withExtraCaInit",
			unreadable: "the caller's `init.method`, carried into the init that names the extra CA",
			notSend: "builds an init for its caller to send",
		},
	],
};

const KEY_CHECK = "a credential check at login, outside every session: a ping to a model the provider names";
/** A send that reads the session's cost gate, which is no guard read of the census, with the row that holds it. */
const unguardedAdmit = (row: string) =>
	`INFRA-3570/unguarded-model-senders-sami (97cef2b3): reads the session's cost gate (CostGateApi.admit) before each send; the row ${row} holds it at run time`;
const LIVE_ROW = (provider: "openai" | "codex") =>
	`"a session at its cap opens no call: the start rejects with CostCapError and nothing is signaled" (live/cost-cap.test.ts, ${provider})`;
/** The rows of search-ticketed-fetch.test.ts that hold a web search's POST to its send point's ticket. */
const searchRows = (provider: string) =>
	`the rows "sends nothing when its ticket is refused" and "sends once with its no-conversation ticket" of "${provider} web search through the send point" (search-ticketed-fetch.test.ts) hold it at run time`;

/**
 * A model site (`file#function`) whose send reads no guard at this commit, with the member that gives it one, or why
 * it reads none. The census names each one it still finds, and fails on any other: a new site that reads no guard is
 * a finding, and a listed one that starts reading them is kept until this list drops it. Where the census cannot see
 * the member's guard, the entry names the row that holds the send at run time.
 */
const KNOWN_BYPASSES: Record<string, string> = {
	"packages/agent/src/proxy.ts#streamProxy":
		'INFRA-3570/unguarded-model-senders-sami (97cef2b3): assertModelCallAllowed in the callback that sends, which the census takes as a step apart from the function that builds the POST; the row "sends nothing when the cap is crossed after the call started, before it leaves" (packages/agent/test/proxy-cost-cap-guard.test.ts) holds it at run time',
	"packages/ai/src/registry/api-key-validation.ts#validateAnthropicCompatibleApiKey": `${KEY_CHECK}; one token`,
	"packages/ai/src/registry/api-key-validation.ts#validateOpenAICompatibleApiKey": `${KEY_CHECK}; one token unless its caller sets maxTokens`,
	"packages/ai/src/registry/oauth/xiaomi.ts#validateXiaomiApiKey": `${KEY_CHECK}; one token, one ping per regional endpoint it tries`,
	"packages/ai/src/transcription/openai-transcriptions.ts#transcribeOpenAI":
		'reads no guard itself; its session caller (stt/stt-controller.ts) sends through the send point\'s sendTranscription (INFRA-3570/wip-compose-unguarded-census-sendpoint), whose ticket reads the model-call guards, the cooldown included, in the step that sends, and gives it the fetch that reads the cost cap there (INFRA-3570/unguarded-model-senders-sami); the rows "a capped session transcribes nothing and warns with the cap\'s message" and "a cap crossed during the credential wait holds the POST (401 replay: %s)" (stt-cost-cap.test.ts) hold the cap at run time',
	"packages/coding-agent/src/live/openai-transport.ts##signal": unguardedAdmit(LIVE_ROW("openai")),
	"packages/coding-agent/src/live/transport.ts##signalWithAccess": unguardedAdmit(LIVE_ROW("codex")),
	"packages/coding-agent/src/spotlight/client.ts#rank": unguardedAdmit(
		`"a capped session's ranking sends nothing and rejects with CostCapError" (spotlight/cost-cap.test.ts)`,
	),
	"packages/coding-agent/src/web/search/providers/anthropic.ts#callSearch": `INFRA-3570/wip-compose-fix-post-commit-switch: from 3c9e0fe1 the POST goes out through sendModelRequest, whose callback hands its ticketed fetch to callSearch; callSearch takes the fetch as a parameter, with the global \`fetch\` as default, and the census does not follow a sender handed in; ${searchRows("anthropic")}`,
	"packages/coding-agent/src/web/search/providers/perplexity.ts#callPerplexityAsk": `INFRA-3570/wip-compose-fix-post-commit-switch: the POST goes out through ticketedFetch, whose read the census does not take as a guard read; at 3c9e0fe1 the consumer ask endpoint still sent one POST after the scoped guard refused (ticketedFetch with no model, 20261229T115728Z-3c9e0fe1-c483); from 379911ab it hands ticketedFetch the ask model, and the row "holds the ask request while the Perplexity route cools down (cooling %p)" (web/search/perplexity.test.ts) holds it at run time`,
	"packages/coding-agent/src/web/search/providers/xai.ts#postXAIResponses": `INFRA-3570/wip-compose-fix-post-commit-switch: from 3c9e0fe1 the POST goes out through sendModelRequest, whose callback hands its ticketed fetch to callXAIResponses and on to postXAIResponses; postXAIResponses takes the fetch as a required parameter, and the census does not follow a sender handed in; ${searchRows("xAI")}`,
	"packages/mnemopi/src/core/extraction/client.ts#callApi":
		"INFRA-3570/unguarded-model-senders-sami (97cef2b3: assertModelCallAllowed in the send step, a read the census sees in a tree that has it); the row \"a capped session's extraction sends nothing and rejects with the cap's reason, with no retry or fallback\" (packages/mnemopi/test/extraction-client-cost-cap.test.ts) holds it at run time",
	"packages/utils/src/fetch-retry.ts#sendFollowingRedirects":
		"reads no guard itself: each hop is a new call of its caller's fetch after its caller's `beforeHop`, reads through parameters that the census does not take as guard reads. The redirect census checks each caller: fetchWithRetry hands it a hop read of its function `url` (guardedRequestUrl or ticketedRequestUrl), the four send steps hand it themselves through followingRedirects, and the eight model sites that read the guards right before a fetch hand it a hop read of the guards (rows: the redirect census of this file, packages/utils/test/fetch-retry.test.ts and the redirect tables of cost-cap-each-attempt.test.ts)",
};

const CENSUS_TIMEOUT = 120_000;

describe("senders census", () => {
	let census: Census | undefined;
	const workspace = () => (census ??= readCensus(REPO));

	it(
		"every send site of the workspace's packages is named, readable or not",
		() => {
			const { sites, unparsed } = workspace();
			expect(unparsed).toEqual([]);
			// A control the census must see: the bare literal POST of a known sender.
			expect(siteNames(sites)["packages/coding-agent/src/web/search/providers/anthropic.ts"]).toEqual([
				"callSearch",
			]);
			expect(siteNames(sites)).toEqual(siteNames(namedSites(SENDERS)));
		},
		CENSUS_TIMEOUT,
	);

	it(
		"each model site reads the model-call guards on its own send path, but a known bypass",
		() => {
			const open = bypasses(REPO, SENDERS, workspace());
			for (const site of open)
				console.log(`census: reads no guard: ${site}: ${KNOWN_BYPASSES[site] ?? "NOT LISTED"}`);
			if (open.length === 0) console.log("census: no model site bypasses the guards");
			expect(open.filter(site => KNOWN_BYPASSES[site] === undefined)).toEqual([]);
		},
		CENSUS_TIMEOUT,
	);
});

// The redirect census. A send that reads the model-call guards in its own step holds that send, but native fetch
// follows a redirect inside the one call: a 307 or 308 sends the POST again, after a cost cap that closed meanwhile,
// and no read sees it. pi-utils' follower makes each hop a send of its own: `followingRedirects(step)` sends each hop
// through `step` again, and `sendFollowingRedirects(fetch, url, init, beforeHop)` runs `beforeHop` before each hop. The
// census reads each immediate guard read whose own function sends (`redirectReads`), and each send there must follow
// its redirects through the follower; `fetchWithRetry` must read its function `url` before each hop it follows. What it
// does not read: a send in another function than the read's (a helper the step calls), `fetchWithRetry` with a plain
// URL (no caller after an immediate read has one; each hands it guardedRequestUrl or ticketedRequestUrl), and whether a
// hop read acts on the guard's answer (`modelCallHoldReason` alone reads one). The planted row below holds what each
// kind of send does.

/** The modules a file takes pi-utils' redirect follower from: `@oh-my-pi/pi-utils`, or the follower's own file. */
const FOLLOWER_MODULES = new Set(["packages/utils/src", "packages/utils/src/fetch-retry"]);
/** The follower's own file, which also holds `fetchWithRetry`. */
const FOLLOWER_FILE = "packages/utils/src/fetch-retry.ts";
/** The follower: a send step's wrapper (`followingRedirects`) and one send's follower (`sendFollowingRedirects`). */
const FOLLOWERS = new Set(["followingRedirects", "sendFollowingRedirects"]);

/**
 * How a send in the step of an immediate guard read follows a redirect: `step` when a function around the read is
 * handed to `followingRedirects` (each hop runs the whole step again); `hop read` when the send is
 * `sendFollowingRedirects` with a fourth argument, written in the call, that makes an immediate guard read;
 * `unfollowed` when its init is an object literal whose last word on `redirect` is `"manual"` or `"error"`; `deferred`
 * when it sends through a deferred guard read's own result (`guardedFetch(model, fetch)(url, init)`: that read's step
 * follows); and `native` for any other: native fetch sends the hop inside the call, past the read.
 */
type RedirectFollow = "step" | "hop read" | "unfollowed" | "deferred" | "native";

interface RedirectCensus {
	/** The number of source files the census listed. */
	files: number;
	/** Each file the parser could not read, with its error. */
	unparsed: string[];
	/**
	 * Each immediate guard read whose own function also sends, by `file#function` (the innermost named function around
	 * the read, as a site's `in`), with how the sends of that function follow a redirect.
	 */
	reads: Record<string, RedirectFollow[]>;
	/** Each `file#function` of a named function around a read of {@link reads}, the outer ones too. */
	found: string[];
	/** The line and callee of each `native` send of a read of {@link reads}. */
	natives: Record<string, string[]>;
	/**
	 * Whether `fetchWithRetry` sends through `sendFollowingRedirects` with a hop read of its function `url`; `undefined`
	 * when the census found no `fetchWithRetry` in {@link FOLLOWER_FILE}.
	 */
	fetchWithRetry: boolean | undefined;
}

/** An expression without the casts and parentheses around it. */
function unwrapped(node: BabelNode.Node): BabelNode.Node {
	return node.type === "TSAsExpression" ||
		node.type === "TSSatisfiesExpression" ||
		node.type === "TSNonNullExpression" ||
		node.type === "TSTypeAssertion" ||
		node.type === "ParenthesizedExpression"
		? unwrapped(node.expression)
		: node;
}

/**
 * The immediate guard reads of one file whose own innermost function also sends, with how those sends follow a
 * redirect, and, in {@link FOLLOWER_FILE}, whether `fetchWithRetry` reads its function `url` before each hop.
 *
 * A guard read ({@link IMMEDIATE_GUARDS}, and {@link DEFERRED_GUARDS} for a send through a deferred read's result) and
 * the follower are bound as the senders census binds a guard read: a name the file imports from the module that
 * defines it, a member of a namespace import of that module, or that module's own top-level declaration; a name a
 * function around the call binds is not. A send is a call, in the read's own innermost function, of: a fetch (a callee
 * named in {@link FETCH_NAMES} or ending in `fetch`, or a choice between callees, `options.fetch ?? fetch`); the bound
 * `sendFollowingRedirects`; a deferred read's own result; or a callee handed the request a function around it takes as
 * a fetch does (its first argument is the first parameter of a function whose second parameter is named `init` or typed
 * as a `…RequestInit`: the transport step's `base(input, wireInit)`). A call of a guard read or of `followingRedirects`
 * is no send. A function handed to `followingRedirects` is its argument, or the function a `const` of the scope that
 * binds the argument's name gives it, when that is the name's one binding there.
 */
function redirectReads(
	file: string,
	program: BabelNode.Node,
	packages: ReadonlyMap<string, string>,
): Omit<RedirectCensus, "files" | "unparsed" | "fetchWithRetry"> & { fetchWithRetry?: boolean } {
	const own = file.replace(/\.(ts|tsx)$/, "").replace(/\/index$/, "");
	const imports = new Map<string, { from: string; name: string }>();
	const namespaces = new Map<string, string>();
	const declared = new Set<string>();
	if (program.type === "Program") {
		for (const statement of program.body) {
			if (statement.type === "ImportDeclaration") {
				if (statement.importKind === "type") continue;
				const from = importedFile(file, statement.source.value, packages);
				if (from === undefined) continue;
				for (const specifier of statement.specifiers) {
					if (specifier.type === "ImportNamespaceSpecifier") namespaces.set(specifier.local.name, from);
					else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
						const name = keyName(specifier.imported);
						if (name !== undefined) imports.set(specifier.local.name, { from, name });
					}
				}
				continue;
			}
			const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
			if (declaration?.type === "FunctionDeclaration" && declaration.id) declared.add(declaration.id.name);
			else if (declaration?.type === "VariableDeclaration") {
				const names: string[] = [];
				for (const declarator of declaration.declarations) boundNames(declarator.id, names);
				for (const name of names) declared.add(name);
			}
		}
	}
	/** Whether module `from` defines `name` as a guard read or as the follower. */
	const defines = (from: string, name: string) =>
		GUARD_MODULES.get(name) === from || (FOLLOWERS.has(name) && FOLLOWER_MODULES.has(from));
	const scopes = new WeakMap<FunctionNode, Set<string>>();
	/** The names a function binds itself: its parameters, and what it declares outside the functions inside it. */
	const scopeNames = (fn: FunctionNode): Set<string> => {
		const known = scopes.get(fn);
		if (known) return known;
		const names: string[] = [];
		for (const param of fn.params) boundNames(param, names);
		const visit = (node: BabelNode.Node) => {
			if (node.type === "VariableDeclarator") boundNames(node.id, names);
			else if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id) {
				names.push(node.id.name);
			} else if (node.type === "CatchClause") boundNames(node.param, names);
			if (isFunction(node)) return;
			for (const child of children(node)) visit(child);
		};
		visit(fn.body);
		const bound = new Set(names);
		scopes.set(fn, bound);
		return bound;
	};
	/** The guard read or follower `callee` is, by what its name is bound to; `undefined` for any other callee. */
	const bound = (callee: BabelNode.Node, chain: readonly FunctionNode[]): string | undefined => {
		const local = (name: string) => chain.some(fn => scopeNames(fn).has(name));
		if (callee.type === "Identifier") {
			if (local(callee.name)) return undefined;
			const imported = imports.get(callee.name);
			if (imported) return defines(imported.from, imported.name) ? imported.name : undefined;
			return declared.has(callee.name) && defines(own, callee.name) ? callee.name : undefined;
		}
		if (
			(callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
			!callee.computed &&
			callee.object.type === "Identifier" &&
			!local(callee.object.name)
		) {
			const name = keyName(callee.property);
			const from = namespaces.get(callee.object.name);
			if (name !== undefined && from !== undefined && defines(from, name)) return name;
		}
		return undefined;
	};

	type Call = {
		node: BabelNode.CallExpression | BabelNode.OptionalCallExpression;
		chain: FunctionNode[];
		names: string[];
	};
	/** Each call, by its innermost function (`undefined` outside every function). */
	const calls = new Map<FunctionNode | undefined, Call[]>();
	const reads: Call[] = [];
	const followerCalls: Call[] = [];
	const walk = (node: BabelNode.Node, parent: BabelNode.Node | undefined, chain: FunctionNode[], names: string[]) => {
		if (isFunction(node)) {
			chain = [...chain, node];
			const name = functionName(node, parent);
			if (name) names = [...names, name];
		}
		if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
			const call = { node, chain, names };
			calls.set(chain.at(-1), [...(calls.get(chain.at(-1)) ?? []), call]);
			const name = bound(node.callee, chain);
			if (name !== undefined && IMMEDIATE_GUARDS.has(name)) reads.push(call);
			if (name === "followingRedirects") followerCalls.push(call);
		}
		for (const child of children(node)) walk(child, node, chain, names);
	};
	walk(program, undefined, [], []);

	/** The function a `const` of `scope` (a function, or the file) gives `name`, when that is its one binding there. */
	const constFunction = (scope: BabelNode.Node, name: string): FunctionNode | undefined => {
		const values: (BabelNode.Node | undefined)[] = [];
		const visit = (node: BabelNode.Node) => {
			if (node.type === "VariableDeclaration") {
				for (const declarator of node.declarations) {
					const names: string[] = [];
					boundNames(declarator.id, names);
					if (!names.includes(name)) continue;
					const init = declarator.init ? unwrapped(declarator.init) : undefined;
					values.push(node.kind === "const" && declarator.id.type === "Identifier" ? init : undefined);
				}
			} else if (
				(node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") &&
				node.id?.name === name
			) {
				values.push(undefined);
			}
			if (node !== scope && isFunction(node)) return;
			for (const child of children(node)) visit(child);
		};
		if (isFunction(scope)) {
			const params: string[] = [];
			for (const param of scope.params) boundNames(param, params);
			if (params.includes(name)) return undefined;
			visit(scope.body);
		} else visit(scope);
		const [value, ...others] = values;
		return value !== undefined && others.length === 0 && isFunction(value) ? value : undefined;
	};
	const followed = new Set<FunctionNode>();
	for (const { node, chain } of followerCalls) {
		const argument = node.arguments[0] && unwrapped(node.arguments[0]);
		if (argument === undefined) continue;
		if (isFunction(argument)) followed.add(argument);
		else if (argument.type === "Identifier") {
			const scope = [...chain].reverse().find(fn => scopeNames(fn).has(argument.name));
			const step = constFunction(scope ?? program, argument.name);
			if (step) followed.add(step);
		}
	}

	/** Whether `callee` is a fetch by its name, or a choice of callees with one (`options.fetch ?? fetch`). */
	const fetchNamed = (callee: BabelNode.Node): boolean => {
		const node = unwrapped(callee);
		if (node.type === "LogicalExpression") return fetchNamed(node.left) || fetchNamed(node.right);
		if (node.type === "ConditionalExpression") return fetchNamed(node.consequent) || fetchNamed(node.alternate);
		if (node.type !== "Identifier" && node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") {
			return false;
		}
		const name = calleeName(node) ?? "";
		return FETCH_NAMES.has(name) || /fetch$/i.test(name);
	};
	/** Whether `fn` takes a request as a fetch does: its second parameter is named `init`, or typed a `…RequestInit`. */
	const takesRequest = (fn: FunctionNode): boolean => {
		const param = fn.params[1];
		const second = param?.type === "AssignmentPattern" ? param.left : param;
		if (second?.type !== "Identifier") return false;
		const annotation = second.typeAnnotation;
		const type = annotation?.type === "TSTypeAnnotation" ? annotation.typeAnnotation : undefined;
		return (
			second.name === "init" ||
			(type?.type === "TSTypeReference" &&
				type.typeName.type === "Identifier" &&
				type.typeName.name.endsWith("RequestInit"))
		);
	};
	/** Whether an init is an object literal whose last word on `redirect` is `"manual"` or `"error"`. */
	const unfollowed = (init: BabelNode.Node | undefined): boolean => {
		const object = init && unwrapped(init);
		if (object?.type !== "ObjectExpression") return false;
		let redirect: string | undefined;
		for (const property of object.properties) {
			if (property.type === "SpreadElement" || property.computed) redirect = undefined;
			else if (keyName(property.key) === "redirect") {
				redirect = property.type === "ObjectProperty" ? literal(property.value) : undefined;
			}
		}
		return redirect === "manual" || redirect === "error";
	};
	/** Whether a hop argument is a function written in the call that makes an immediate guard read. */
	const hopRead = (hop: BabelNode.Node | undefined, chain: readonly FunctionNode[]): boolean => {
		const fn = hop && unwrapped(hop);
		if (fn === undefined || !isFunction(fn)) return false;
		const inner = [...chain, fn];
		const visit = (node: BabelNode.Node): boolean =>
			((node.type === "CallExpression" || node.type === "OptionalCallExpression") &&
				IMMEDIATE_GUARDS.has(bound(node.callee, inner) ?? "")) ||
			(!isFunction(node) && children(node).some(visit));
		return visit(fn.body);
	};
	/** How a call follows a redirect when it is a send; `undefined` when it is none. */
	const sendOf = ({ node, chain }: Call): RedirectFollow | undefined => {
		const name = bound(node.callee, chain);
		if (name === "sendFollowingRedirects") return hopRead(node.arguments[3], chain) ? "hop read" : "native";
		if (name !== undefined) return undefined;
		const callee = unwrapped(node.callee);
		if (
			(callee.type === "CallExpression" || callee.type === "OptionalCallExpression") &&
			DEFERRED_GUARDS.has(bound(callee.callee, chain) ?? "")
		) {
			return "deferred";
		}
		const first = node.arguments[0];
		const handsOn =
			first?.type === "Identifier" &&
			chain.some(fn => {
				const param = fn.params[0];
				return param?.type === "Identifier" && param.name === first.name && takesRequest(fn);
			});
		if (!handsOn && !fetchNamed(callee)) return undefined;
		return unfollowed(node.arguments[1]) ? "unfollowed" : "native";
	};

	const out: Record<string, RedirectFollow[]> = {};
	const found = new Set<string>();
	const natives: Record<string, string[]> = {};
	for (const read of reads) {
		const sends = (calls.get(read.chain.at(-1)) ?? []).flatMap(call => {
			const follow = sendOf(call);
			return follow === undefined ? [] : [{ call, follow }];
		});
		if (sends.length === 0) continue;
		const stepped = read.chain.some(fn => followed.has(fn));
		const follows: RedirectFollow[] = stepped ? ["step"] : sends.map(send => send.follow);
		const name = `${file}#${read.names.at(-1) ?? "<top level>"}`;
		out[name] = [...new Set([...(out[name] ?? []), ...follows])].sort();
		for (const around of read.names) found.add(`${file}#${around}`);
		if (stepped) continue;
		for (const { call, follow } of sends) {
			if (follow !== "native") continue;
			const callee = unwrapped(call.node.callee);
			(natives[name] ??= []).push(`${call.node.loc?.start.line ?? 0}: ${calleeName(callee) ?? callee.type}`);
		}
	}

	// `fetchWithRetry` reads its function `url` before each hop: it calls `sendFollowingRedirects` with a fourth
	// argument that is (through `?:`, `??`, `||`, `&&` and casts) a function written there that names `url`.
	let fetchWithRetry: boolean | undefined;
	if (file === FOLLOWER_FILE && program.type === "Program") {
		for (const statement of program.body) {
			const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
			if (declaration?.type !== "FunctionDeclaration" || declaration.id?.name !== "fetchWithRetry") continue;
			const param = declaration.params[0];
			const url = param?.type === "Identifier" ? param.name : undefined;
			const names = (node: BabelNode.Node, parent: BabelNode.Node | undefined): boolean =>
				(node.type === "Identifier" &&
					node.name === url &&
					!(
						(parent?.type === "MemberExpression" || parent?.type === "OptionalMemberExpression") &&
						parent.property === node &&
						!parent.computed
					) &&
					!(parent?.type === "ObjectProperty" && parent.key === node && !parent.computed)) ||
				children(node).some(child => names(child, node));
			const hops = (node: BabelNode.Node): BabelNode.Node[] => {
				const value = unwrapped(node);
				if (value.type === "ConditionalExpression") return [...hops(value.consequent), ...hops(value.alternate)];
				if (value.type === "LogicalExpression") return [...hops(value.left), ...hops(value.right)];
				return [value];
			};
			fetchWithRetry = false;
			const visit = (node: BabelNode.Node, chain: FunctionNode[]) => {
				if (isFunction(node)) chain = [...chain, node];
				const hop = (node.type === "CallExpression" || node.type === "OptionalCallExpression") && node.arguments[3];
				if (
					hop &&
					(node.type === "CallExpression" || node.type === "OptionalCallExpression") &&
					bound(node.callee, chain) === "sendFollowingRedirects" &&
					hops(hop).some(
						fn =>
							isFunction(fn) &&
							!fn.params.some(each => each.type === "Identifier" && each.name === url) &&
							names(fn.body, fn),
					)
				) {
					fetchWithRetry = true;
				}
				for (const child of children(node)) visit(child, chain);
			};
			if (url !== undefined) visit(declaration.body, [declaration]);
		}
	}
	return { reads: out, found: [...found].sort(), natives, fetchWithRetry };
}

/** The redirect census of every source file under `root`. */
function redirectCensus(root: string): RedirectCensus {
	const files = sourceFiles(root);
	const packages = packageSources(root);
	const census: RedirectCensus = {
		files: files.length,
		unparsed: [],
		reads: {},
		found: [],
		natives: {},
		fetchWithRetry: undefined,
	};
	for (const file of files) {
		try {
			const parsed = redirectReads(file, parseFile(root, file), packages);
			Object.assign(census.reads, parsed.reads);
			Object.assign(census.natives, parsed.natives);
			census.found.push(...parsed.found);
			if (parsed.fetchWithRetry !== undefined) census.fetchWithRetry = parsed.fetchWithRetry;
		} catch (error) {
			if (parseSource === undefined) throw error;
			census.unparsed.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return census;
}

/**
 * The redirect bypasses of `census`: each read of {@link RedirectCensus.reads} with a `native` send, and
 * `fetchWithRetry` when it does not read its function `url` before each hop. A census that read nothing is UNKNOWN: no
 * source file, a file it could not parse, no read whose step sends, or no `fetchWithRetry`.
 */
function redirectBypasses(census: RedirectCensus): string[] {
	if (census.files === 0) throw new Error("UNKNOWN: the redirect census read no source file");
	if (census.unparsed.length > 0) {
		throw new Error(`UNKNOWN: the redirect census could not parse ${census.unparsed.slice(0, 5).join("; ")}`);
	}
	if (Object.keys(census.reads).length === 0) {
		throw new Error(
			`UNKNOWN: the redirect census found no immediate guard read whose step sends, in ${census.files} files`,
		);
	}
	if (census.fetchWithRetry === undefined) {
		throw new Error(`UNKNOWN: the redirect census found no fetchWithRetry in ${FOLLOWER_FILE}`);
	}
	const open = Object.entries(census.reads)
		.filter(([, follows]) => follows.includes("native"))
		.map(([name]) => name);
	if (!census.fetchWithRetry) open.push(`${FOLLOWER_FILE}#fetchWithRetry`);
	return open.sort();
}

/**
 * A redirect bypass (`file#function`) at this commit: an immediate guard read whose step sends a fetch that follows a
 * redirect natively, with the member that gives it the follower, or why it needs none. The census fails on any other.
 */
const KNOWN_REDIRECT_BYPASSES: Record<string, string> = {};

/**
 * What the redirect census must find, each by a named function around its read: the four send steps that read the
 * guards in the step that sends (each hop must run the step again), and the eight model sites that read them right
 * before a fetch (each hop must read them again). 6b9261c3 has each of them, with a native follow.
 */
const REDIRECT_STEPS = [
	"packages/ai/src/utils/transport-fetch.ts#buildTransportFetch",
	"packages/ai/src/model-call-guard.ts#guardedFetch",
	"packages/coding-agent/src/session/provider-send.ts#ticketedFetch",
	"packages/mnemopi/src/core/remote-dispatch.ts#fetchBehindHold",
];
const REDIRECT_SITES = [
	"packages/agent/src/compaction/compaction-v2-streaming.ts#attemptCompactionV2Streaming",
	"packages/agent/src/compaction/openai.ts#sendOpenAiRemoteCompaction",
	"packages/agent/src/compaction/openai.ts#postRemoteCompaction",
	"packages/agent/src/proxy.ts#streamProxy",
	"packages/ai/src/judgment/native.ts##attempt",
	"packages/ai/src/providers/google-gemini-cli.ts#streamGoogleGeminiCli",
	"packages/ai/src/providers/google-shared.ts#openStreamAt",
	"packages/mnemopi/src/core/extraction/client.ts#callApi",
];

/** Where a plant imports the follower from, and the shim there that re-exports the real one. */
const FOLLOWER_FROM = "../../utils/src/fetch-retry";
const FOLLOWER_SHIM: Record<string, string> = {
	"../../utils/src/fetch-retry.ts": `export * from ${JSON.stringify(path.join(REPO, FOLLOWER_FILE))};\n`,
};

/**
 * Planted senders: each reads the guard, then POSTs. Each export takes `(model, fetchImpl, url)` but `overridden`,
 * which also takes the init its spread copies. `letStep` is read by the census alone. Built when a row runs: the guard
 * module's path for a plant is declared below.
 */
const redirectPlants = (): Record<string, string> => ({
	"sender.ts": `import { assertModelCallAllowed, guardedFetch } from "${GUARDS_FROM}";
import { followingRedirects, sendFollowingRedirects } from "${FOLLOWER_FROM}";
export async function bare(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return fetchImpl(url, { method: "POST", body: "{}" });
}
export async function hopRead(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return sendFollowingRedirects(fetchImpl, url, { method: "POST", body: "{}" }, () => assertModelCallAllowed(model));
}
export async function manual(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return fetchImpl(url, { method: "POST", body: "{}", redirect: "manual" });
}
export async function deferred(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return guardedFetch(model, fetchImpl)(url, { method: "POST", body: "{}" });
}
function followedStep(model, fetchImpl) {
	const step = (input, init) => {
		assertModelCallAllowed(model);
		return fetchImpl(input, init);
	};
	return followingRedirects(step);
}
function bareStepOf(model, fetchImpl) {
	const bareStep = (input, init) => {
		assertModelCallAllowed(model);
		return fetchImpl(input, init);
	};
	return bareStep;
}
function handedOn(model, base) {
	const handOn = (input, init) => {
		assertModelCallAllowed(model);
		return base(input, init);
	};
	return handOn;
}
export const stepped = (model, fetchImpl, url) => followedStep(model, fetchImpl)(url, { method: "POST", body: "{}" });
export const bareStepped = (model, fetchImpl, url) => bareStepOf(model, fetchImpl)(url, { method: "POST", body: "{}" });
export const handed = (model, fetchImpl, url) => handedOn(model, fetchImpl)(url, { method: "POST", body: "{}" });
`,
	"lookalike.ts": `import { assertModelCallAllowed } from "${GUARDS_FROM}";
import { sendFollowingRedirects } from "${FOLLOWER_FROM}";
const followingRedirects = step => step;
function lookalike(model, fetchImpl) {
	const lookalikeStep = (input, init) => {
		assertModelCallAllowed(model);
		return fetchImpl(input, init);
	};
	return followingRedirects(lookalikeStep);
}
export const lookalikeSend = (model, fetchImpl, url) => lookalike(model, fetchImpl)(url, { method: "POST", body: "{}" });
export async function noHop(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return sendFollowingRedirects(fetchImpl, url, { method: "POST", body: "{}" });
}
export async function emptyHop(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return sendFollowingRedirects(fetchImpl, url, { method: "POST", body: "{}" }, () => {});
}
export async function followed(model, fetchImpl, url) {
	assertModelCallAllowed(model);
	return fetchImpl(url, { method: "POST", body: "{}", redirect: "follow" });
}
export async function overridden(model, fetchImpl, url, init) {
	assertModelCallAllowed(model);
	return fetchImpl(url, { redirect: "manual", ...init });
}
`,
	"reassigned.ts": `import { assertModelCallAllowed } from "${GUARDS_FROM}";
import { followingRedirects } from "${FOLLOWER_FROM}";
export function reassigned(model, fetchImpl) {
	let letStep = (input, init) => {
		assertModelCallAllowed(model);
		return fetchImpl(input, init);
	};
	return followingRedirects(letStep);
}
`,
});

describe("redirect census: a send that reads the guards in its step follows its redirects through the follower", () => {
	let census: RedirectCensus | undefined;
	const redirects = () => (census ??= redirectCensus(REPO));

	it(
		"control: it finds the four send steps and the eight model sites, each a guard read in a step that sends",
		() => {
			const { found, reads } = redirects();
			for (const [name, follows] of Object.entries(reads))
				console.log(`redirect census: ${name}: ${follows.join(", ")}`);
			expect([...REDIRECT_STEPS, ...REDIRECT_SITES].filter(name => !found.includes(name))).toEqual([]);
		},
		CENSUS_TIMEOUT,
	);

	it(
		"each guard read in a step that sends follows its redirects through the follower, but a known redirect bypass",
		() => {
			const workspace = redirects();
			const open = redirectBypasses(workspace);
			for (const name of open) {
				const natives = workspace.natives[name]?.join(", ") ?? "no hop read of its function url";
				console.log(
					`redirect census: follows natively: ${name} (${natives}): ${KNOWN_REDIRECT_BYPASSES[name] ?? "NOT LISTED"}`,
				);
			}
			if (open.length === 0)
				console.log("redirect census: every guard read's send follows its redirects through the follower");
			expect(open.filter(name => KNOWN_REDIRECT_BYPASSES[name] === undefined)).toEqual([]);
		},
		CENSUS_TIMEOUT,
	);

	it("a planted guard read before a plain POST is a redirect bypass, and the hop it lets through reaches the wire", async () => {
		await withPlanted({ ...GUARD_SHIMS, ...FOLLOWER_SHIM, ...redirectPlants() }, async (root, src) => {
			const at = (file: string, name: string) => `${PLANTED}/${file}#${name}`;
			expect(redirectCensus(root).reads).toEqual({
				[at("sender.ts", "bare")]: ["native"],
				[at("sender.ts", "hopRead")]: ["hop read"],
				[at("sender.ts", "manual")]: ["unfollowed"],
				[at("sender.ts", "deferred")]: ["deferred"],
				[at("sender.ts", "step")]: ["step"],
				[at("sender.ts", "bareStep")]: ["native"],
				[at("sender.ts", "handOn")]: ["native"],
				[at("lookalike.ts", "lookalikeStep")]: ["native"],
				[at("lookalike.ts", "noHop")]: ["native"],
				[at("lookalike.ts", "emptyHop")]: ["native"],
				[at("lookalike.ts", "followed")]: ["native"],
				[at("lookalike.ts", "overridden")]: ["native"],
				[at("reassigned.ts", "letStep")]: ["native"],
			});

			// What each plant does: the guard closes once the first POST reaches the server, which redirects it with a
			// 307. A native follow sends the POST again; the follower reads the guard before the hop, and the hop is held.
			const sender = await import(path.join(src, "sender.ts"));
			const lookalike = await import(path.join(src, "lookalike.ts"));
			const model = testModel("openai-completions");
			const received: string[] = [];
			let closed = false;
			removeGuard = addModelCallGuard({ refuse: () => (closed ? HELD : undefined) });
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					const { pathname } = new URL(request.url);
					received.push(`${request.method} ${pathname}`);
					if (request.method === "POST") closed = true;
					if (pathname !== "/first") return new Response("sent");
					return new Response(null, { status: 307, headers: { location: "/second" } });
				},
			});
			const url = new URL("/first", server.url).href;
			const plants: Record<string, () => Promise<Response>> = {
				bare: () => sender.bare(model, fetch, url),
				hopRead: () => sender.hopRead(model, fetch, url),
				manual: () => sender.manual(model, fetch, url),
				deferred: () => sender.deferred(model, fetch, url),
				stepped: () => sender.stepped(model, fetch, url),
				bareStepped: () => sender.bareStepped(model, fetch, url),
				handed: () => sender.handed(model, fetch, url),
				lookalikeSend: () => lookalike.lookalikeSend(model, fetch, url),
				noHop: () => lookalike.noHop(model, fetch, url),
				emptyHop: () => lookalike.emptyHop(model, fetch, url),
				followed: () => lookalike.followed(model, fetch, url),
				overridden: () =>
					lookalike.overridden(model, fetch, url, { method: "POST", body: "{}", redirect: "follow" }),
			};
			const wire: Record<string, string> = {};
			try {
				for (const [name, send] of Object.entries(plants)) {
					received.length = 0;
					closed = false;
					const outcome = await send().then(
						response => String(response.status),
						(error: unknown) => (error instanceof ModelCallRefusedError ? "held" : String(error)),
					);
					wire[name] = `${received.join(" + ")}: ${outcome}`;
				}
			} finally {
				await server.stop(true);
			}
			const twice = "POST /first + POST /second: 200";
			const held = "POST /first: held";
			expect(wire).toEqual({
				bare: twice,
				hopRead: held,
				manual: "POST /first: 307",
				deferred: held,
				stepped: held,
				bareStepped: twice,
				handed: twice,
				lookalikeSend: twice,
				noHop: twice,
				emptyHop: twice,
				followed: twice,
				overridden: twice,
			});
		});
	});
});

const PLANTED = "packages/planted/src";
const PLANTED_URL = "http://wire-probe.invalid/v1/chat/completions";

/**
 * The guard modules where the census looks for them in a planted tree. Each re-exports the real module, so a plant that
 * imports a guard read from it reads the real guards when it runs, and the census matches the read by that import.
 */
const GUARD_SHIMS: Record<string, string> = {
	"../../ai/src/model-call-guard.ts": `export * from ${JSON.stringify(path.join(REPO, "packages/ai/src/model-call-guard.ts"))};\n`,
	"../../ai/src/utils/transport-fetch.ts": `export * from ${JSON.stringify(path.join(REPO, "packages/ai/src/utils/transport-fetch.ts"))};\n`,
};
/** Where a plant in `packages/planted/src` imports the guard reads from. */
const GUARDS_FROM = "../../ai/src/model-call-guard";
const TRANSPORT_FROM = "../../ai/src/utils/transport-fetch";

/** Writes `files` into `packages/planted/src` of a fresh tree (a name may lead out of it), and runs `run` on that tree. */
async function withPlanted(
	files: Record<string, string>,
	run: (root: string, src: string) => void | Promise<void>,
): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-senders-census-"));
	try {
		const src = path.join(root, ...PLANTED.split("/"));
		fs.mkdirSync(src, { recursive: true });
		for (const [name, source] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(src, name)), { recursive: true });
			fs.writeFileSync(path.join(src, name), source);
		}
		await run(root, src);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

/** A fetch that records the method of each request it is given, as the wire would see it. */
function wire(): { fetch: FetchImpl; methods: string[] } {
	const methods: string[] = [];
	return {
		methods,
		fetch: async (input, init) => {
			methods.push((input instanceof Request ? new Request(input, init) : new Request(String(input), init)).method);
			return new Response();
		},
	};
}

const plantedModel = (sites: string[]): Site[] => sites.map(name => ({ in: name, model: "planted" }));

describe("senders census on planted senders", () => {
	it("control: a bare literal POST is a site, and a model site that reads no guard is a bypass", async () => {
		await withPlanted(
			{ "request.ts": `export const send = fetchImpl => fetchImpl("${PLANTED_URL}", { method: "POST" });` },
			root => {
				const census = readCensus(root);
				expect(siteNames(census.sites)).toEqual({ [`${PLANTED}/request.ts`]: ["send"] });
				expect(bypasses(root, { [`${PLANTED}/request.ts`]: plantedModel(["send"]) }, census)).toEqual([
					`${PLANTED}/request.ts#send`,
				]);
			},
		);
	});

	it("a guard read for one send does not cover a bare send in the same file", async () => {
		await withPlanted(
			{
				...GUARD_SHIMS,
				"request.ts": [
					`import { guardedFetch } from "${GUARDS_FROM}";`,
					`export const safe = (model, fetchImpl) => guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });`,
					`export const bare = fetchImpl => fetchImpl("${PLANTED_URL}", { method: "POST" });`,
				].join("\n"),
			},
			async (root, src) => {
				// What the file does: with a guard closed, the guarded send is refused, the bare one reaches the wire.
				const { safe, bare } = await import(path.join(src, "request.ts"));
				const sent = wire();
				removeGuard = addModelCallGuard({ refuse: () => HELD });
				await expect(safe(testModel("openai-completions"), sent.fetch)).rejects.toThrow(HELD);
				await bare(sent.fetch);
				expect(sent.methods).toEqual(["POST"]);
				const census = readCensus(root);
				expect(siteNames(census.sites)).toEqual({ [`${PLANTED}/request.ts`]: ["safe", "bare"] });
				expect(bypasses(root, { [`${PLANTED}/request.ts`]: plantedModel(["safe", "bare"]) }, census)).toEqual([
					`${PLANTED}/request.ts#bare`,
				]);
			},
		);
	});

	it("two sends on one line are two sites", async () => {
		await withPlanted(
			{
				"request.ts": `export const send = fetchImpl => [fetchImpl("${PLANTED_URL}", { method: "POST" }), fetchImpl("${PLANTED_URL}", { method: "POST" })];`,
			},
			async (root, src) => {
				const { send } = await import(path.join(src, "request.ts"));
				const sent = wire();
				await Promise.all(send(sent.fetch));
				expect(sent.methods).toEqual(["POST", "POST"]);
				const census = readCensus(root);
				expect(siteNames(census.sites)).toEqual({ [`${PLANTED}/request.ts`]: ["send", "send"] });
				expect(bypasses(root, { [`${PLANTED}/request.ts`]: plantedModel(["send", "send"]) }, census)).toEqual([
					`${PLANTED}/request.ts#send`,
					`${PLANTED}/request.ts#send`,
				]);
			},
		);
	});

	it("a send whose method is built at run time, loaded through a dynamic import, is an unreadable site", async () => {
		await withPlanted(
			{
				"request.ts": `export const send = async fetchImpl => (await import("./barrel")).post(fetchImpl, "${PLANTED_URL}", ["PO", "ST"].join(""));`,
				"barrel.ts": 'export { post } from "./transport";',
				"transport.ts": "export const post = (fetchImpl, url, method) => fetchImpl(url, { method });",
			},
			async (root, src) => {
				const { send } = await import(path.join(src, "request.ts"));
				const sent = wire();
				await send(sent.fetch);
				expect(sent.methods).toEqual(["POST"]);
				// The census names the send it cannot read; a table that does not name it fails the census.
				expect(siteNames(readCensus(root).sites)).toEqual({ [`${PLANTED}/transport.ts`]: ["post (unreadable)"] });
			},
		);
	});

	it("an import() of a path built at run time is an unreadable site, and a lowercase post is a site", async () => {
		await withPlanted(
			{
				"loader.ts": "export const load = (name: string) => import(`./${name}`);",
				"request.ts": `export const send = fetchImpl => fetchImpl("${PLANTED_URL}", { method: "post" });`,
			},
			root => {
				expect(siteNames(readCensus(root).sites)).toEqual({
					[`${PLANTED}/loader.ts`]: ["load (unreadable)"],
					[`${PLANTED}/request.ts`]: ["send"],
				});
			},
		);
	});

	it("a via names the function that reads the guards for the site; a via to one that reads none is a bypass", async () => {
		await withPlanted(
			{
				...GUARD_SHIMS,
				"send.ts": `export const send = fetchImpl => fetchImpl("${PLANTED_URL}", { method: "POST" });`,
				"wrap.ts": `import { guardedFetch } from "${GUARDS_FROM}";
export function guarded(model, fetchImpl) {
	return guardedFetch(model, fetchImpl);
}
export const bare = fetchImpl => fetchImpl;
`,
			},
			root => {
				const census = readCensus(root);
				const via = (name: string) => ({
					[`${PLANTED}/send.ts`]: [{ in: "send", model: "planted", via: `${PLANTED}/wrap.ts#${name}` }],
				});
				expect(bypasses(root, via("guarded"), census)).toEqual([]);
				expect(bypasses(root, via("bare"), census)).toEqual([`${PLANTED}/send.ts#send`]);
			},
		);
	});

	it("a file the parser cannot read is named, and a census that enumerated nothing is UNKNOWN", async () => {
		await withPlanted({ "broken.ts": "export const method = ;" }, root => {
			expect(readCensus(root).unparsed).toEqual([expect.stringMatching(/^packages\/planted\/src\/broken\.ts: /)]);
		});
		await withPlanted({ "quiet.ts": 'export const method = "GET";' }, root => {
			expect(() => readCensus(root)).toThrow(/^UNKNOWN: the senders census found no send site/);
		});
		const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pi-senders-census-"));
		try {
			expect(() => readCensus(empty)).toThrow(/^UNKNOWN: the senders census read no source file/);
		} finally {
			fs.rmSync(empty, { recursive: true, force: true });
		}
	});
});

// Each plant below is a sender the census used to pass: the run-time half shows the POST it sends while a guard is
// closed, the census half that the census now reports it. Each has a control the census reports either way.
const OUTER_GUARD = `import { assertModelCallAllowed } from "${GUARDS_FROM}";
export function outer(model, fetchImpl) {
	assertModelCallAllowed(model);
	return () => fetchImpl("${PLANTED_URL}", { method: "POST" });
}
export function inner(model, fetchImpl) {
	return () => {
		assertModelCallAllowed(model);
		return fetchImpl("${PLANTED_URL}", { method: "POST" });
	};
}
`;

const WRAPPED_SEND = {
	...GUARD_SHIMS,
	"send.ts": `import { wrap } from "./wrap";
export const send = (model, fetchImpl, useGuard) => wrap(model, fetchImpl, useGuard)("${PLANTED_URL}", { method: "POST" });
`,
	"wrap.ts": `import { assertModelCallAllowed, guardedFetch } from "${GUARDS_FROM}";
export function wrap(model, fetchImpl, useGuard) {
	const guarded = (input, init) => {
		assertModelCallAllowed(model);
		return fetchImpl(input, init);
	};
	return useGuard ? guarded : fetchImpl;
}
export function deferred(model, fetchImpl) {
	return guardedFetch(model, fetchImpl);
}
export function either(model, fetchImpl, useGuard) {
	return useGuard ? guardedFetch(model, fetchImpl) : fetchImpl;
}
export function early(model, fetchImpl) {
	assertModelCallAllowed(model);
	return (input, init) => fetchImpl(input, init);
}
export function escapes(model, fetchImpl, useGuard) {
	return useGuard ? guardedFetch(model, fetchImpl) : fetch;
}
export function handed(model, fetchImpl, use) {
	assertModelCallAllowed(model);
	return use(fetchImpl);
}
`,
};

/**
 * A wrapper whose deferred read wraps the sender on one branch while another branch forwards the request to the
 * sender it did not wrap (through a closure, or bare), a wrapper whose every path passes the read, and a send in the
 * wrapper's own function that takes either branch.
 */
const FORWARDED_SEND = {
	...GUARD_SHIMS,
	"send.ts": `import { branch } from "./wrap";
export const send = (model, next, guarded) => branch(model, next, guarded)("${PLANTED_URL}", { method: "POST" });
`,
	"wrap.ts": `import { guardedFetch } from "${GUARDS_FROM}";
export const branch = (model, next, guarded) =>
	guarded ? guardedFetch(model, next) : (input, init) => next(input, init);
export const direct = (model, next, guarded) => (guarded ? guardedFetch(model, next) : next);
export const deferred = (model, next) => guardedFetch(model, next);
export function sideways(model, next, keep) {
	keep(next);
	return guardedFetch(model, next);
}
`,
	"inline.ts": `import { guardedFetch } from "${GUARDS_FROM}";
export function inline(model, next, guarded) {
	const send = guarded ? guardedFetch(model, next) : next;
	return send("${PLANTED_URL}", { method: "POST" });
}
`,
};

/**
 * Wrappers that hand a provider the options its fetch is in: through `withTransportFetch` on every path, bare on one
 * path, to a function of the same file that reads another option, and to one that takes the fetch out.
 */
const OPTIONS_SEND = {
	...GUARD_SHIMS,
	"send.ts": `export const provider = (model, options) => options.fetch("${PLANTED_URL}", { method: "POST" });\n`,
	"wrap.ts": `import { withTransportFetch } from "${TRANSPORT_FROM}";
export function covered(model, options, provider) {
	return provider(model, withTransportFetch(model, options));
}
export function raw(model, options, provider, guarded) {
	return guarded ? provider(model, withTransportFetch(model, options)) : provider(model, options);
}
function labelOf(options) {
	return String(options.model);
}
export function followed(model, options, provider) {
	return provider(model, withTransportFetch(model, { ...options, label: labelOf(options) }));
}
function pick(options) {
	return { fetch: options.fetch };
}
export function picked(model, options, provider, guarded) {
	return provider(model, guarded ? withTransportFetch(model, options) : pick(options));
}
`,
};

/** A method joined from strings: the census reads a join of parts it reads, and cannot read one of parts it cannot. */
const JOINED_METHOD = `const TAIL = "ST";
export function concat(send) {
	const init: RequestInit = {};
	init.method = "PO" + TAIL;
	return send("${PLANTED_URL}", init);
}
export function template(send) {
	const init: RequestInit = {};
	init.method = \`PO\${TAIL}\`;
	return send("${PLANTED_URL}", init);
}
export function suffixed(send, tail) {
	const init: RequestInit = { method: "PO" };
	init.method += tail;
	return send("${PLANTED_URL}", init);
}
export function added(send, tail) {
	const init: RequestInit = { method: "PO" + tail };
	return send("${PLANTED_URL}", init);
}
export function other(send) {
	const init: RequestInit = { method: "GE" };
	init.method += "X";
	return send("${PLANTED_URL}", init);
}
`;

/**
 * Wrappers whose returned value the census follows through the names of their file: to a deferred read (the
 * controls), and to a closure over another sender, a function that returns a bare one, or an import.
 */
const RETURNED_SEND = {
	"send.ts": `export function send(selected) {
	return selected("${PLANTED_URL}", { method: "POST" });
}
`,
	"wrap.ts": `import { guardedFetch } from "${GUARDS_FROM}";
import { other } from "./elsewhere";
export function bound(model, primary) {
	const guarded = guardedFetch(model, primary);
	return guarded;
}
export function closed(model, primary) {
	const guarded = guardedFetch(model, primary);
	return (url, init) => guarded(url, init);
}
function wrapped(model, sender) {
	return guardedFetch(model, sender);
}
export function delegated(model, primary, secondary, first) {
	return first ? guardedFetch(model, primary) : wrapped(model, secondary);
}
export function fallback(model, primary, secondary, first) {
	const backup = (url, init) => secondary(url, init);
	return first ? guardedFetch(model, primary) : backup;
}
function bareOf(secondary) {
	return secondary;
}
export function handedOff(model, primary, secondary, first) {
	return first ? guardedFetch(model, primary) : bareOf(secondary);
}
export function imported(model, primary, first) {
	return first ? guardedFetch(model, primary) : other;
}
`,
	"elsewhere.ts": "export const other = globalThis.fetch;\n",
};

/** Sends through a guard read by its import, and through functions that carry a guard's name and read none. */
const NAMED_GUARDS = {
	"request.ts": `import { guardedFetch } from "${GUARDS_FROM}";
import { guardedFetch as checked } from "${GUARDS_FROM}";
import * as guards from "${GUARDS_FROM}";
import { guardedFetch as lookalike } from "./lookalike";
import * as alike from "./lookalike";
const helpers = { guardedFetch: (model, fetchImpl) => fetchImpl };
export const imported = (model, fetchImpl) => guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
export const renamed = (model, fetchImpl) => checked(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
export const spaced = (model, fetchImpl) => guards.guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
export const param = (model, fetchImpl, guardedFetch) => guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
export const member = (model, fetchImpl) => helpers.guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
export const elsewhere = (model, fetchImpl) => lookalike(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
export const namespace = (model, fetchImpl) => alike.guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
`,
	"lookalike.ts": "export const guardedFetch = (model, fetchImpl) => fetchImpl;\n",
};

/** A POST written into an init after the init is built, through each key the census reads. */
const WRITTEN_METHOD = `const KEY = "method";
export function plain(send) {
	const init: RequestInit = {};
	init.method = "POST";
	return send("${PLANTED_URL}", init);
}
export function bracket(send) {
	const init: RequestInit = {};
	init["method"] = "POST";
	return send("${PLANTED_URL}", init);
}
export function template(send) {
	const init: RequestInit = {};
	init[\`method\`] = "POST";
	return send("${PLANTED_URL}", init);
}
export function named(send) {
	const init: RequestInit = {};
	init[KEY] = "POST";
	return send("${PLANTED_URL}", init);
}
export function reflected(send) {
	const init: RequestInit = {};
	Reflect.set(init, "method", "POST");
	return send("${PLANTED_URL}", init);
}
export function defined(send) {
	const init: RequestInit = {};
	Object.defineProperty(init, "method", { value: "POST", enumerable: true });
	return send("${PLANTED_URL}", init);
}
`;

/**
 * Writes the census cannot read: a POST under a key built at run time, and a value built at run time written into an
 * init (typed as one, or handed to a fetch), copied or spread in, or set through `Reflect`. Each sends a POST when its
 * caller gives `method` and `POST`.
 */
const WRITTEN_UNREAD = `export function keyed(send, key) {
	const init: RequestInit = {};
	init[key] = "POST";
	return send("${PLANTED_URL}", init);
}
export function loose(send, where, key) {
	const options = {};
	options[key] = "POST";
	return send(where, options);
}
export function built(send, where, key) {
	const options = { [key]: "POST" };
	return send(where, options);
}
export function valued(send, key, value) {
	const init: RequestInit = {};
	init[key] = value;
	return send("${PLANTED_URL}", init);
}
export function handed(fetchImpl, key, value) {
	const request = {};
	request[key] = value;
	return fetchImpl("${PLANTED_URL}", request);
}
export function copied(send, extra) {
	const init: RequestInit = {};
	Object.assign(init, extra);
	return send("${PLANTED_URL}", init);
}
export function spread(send, extra) {
	const init: RequestInit = { ...extra };
	return send("${PLANTED_URL}", init);
}
export function setByKey(send, key, value) {
	const init: RequestInit = {};
	Reflect.set(init, key, value);
	return send("${PLANTED_URL}", init);
}
`;

/** Writes the census reads as no send: a GET under any key, and writes into an object that is not an init. */
const WRITTEN_QUIET = `export function other(send, key) {
	const init: RequestInit = {};
	init[key] = "GET";
	return send("${PLANTED_URL}", init);
}
export function plainGet(send) {
	const init: RequestInit = {};
	init.method = "GET";
	return send("${PLANTED_URL}", init);
}
export function table(key, value) {
	const cache = {};
	cache[key] = value;
	return cache;
}
export function merged(target, extra) {
	return Object.assign(target, extra);
}
`;

/** A page loader whose caller gives the method, as the scrapers' `loadPage` does, and two of its callers. */
const PAGE_LOADER = `export async function call(method, url, body) {
	return fetch(url, { method, body, headers: { "content-type": "application/json" } });
}
export function sendBilled(url) {
	return call("post", url, JSON.stringify({ model: "planted", messages: [] }));
}
export function readPage(url) {
	return call("GET", url);
}
`;

const pageTable = (callers: boolean): Record<string, Site[]> => ({
	[`${PLANTED}/page.ts`]: [
		{
			in: "call",
			unreadable: "the caller's method argument",
			...(callers ? { callers: { argument: 0 } } : {}),
			notModel: "planted page load",
		},
	],
});

const builtMethod = (key: string) =>
	`export const send = fetchImpl => fetchImpl("${PLANTED_URL}", {\n\t${key}: ["PO", "ST"].join(""),\n});\n`;

/** A loopback server that records each request's method, path and JSON body. */
async function withLoopback(run: (url: string, received: unknown[][]) => Promise<void>): Promise<void> {
	const received: unknown[][] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const text = await request.text();
			received.push([request.method, new URL(request.url).pathname, text ? JSON.parse(text) : undefined]);
			return Response.json({ choices: [] });
		},
	});
	try {
		await run(new URL("/v1/chat/completions", server.url).href, received);
	} finally {
		await server.stop(true);
	}
}

describe("senders census: a guard read covers only the sends of its own step", () => {
	it("an outer function's immediate read does not cover the POST its returned closure sends later", async () => {
		await withPlanted({ ...GUARD_SHIMS, "nested.ts": OUTER_GUARD }, async (root, src) => {
			const { outer, inner } = await import(path.join(src, "nested.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			// Made while the guard is open; sent after it closed: the outer read has answered long before.
			const later = outer(model, sent.fetch);
			const checked = inner(model, sent.fetch);
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			await later();
			expect(() => checked()).toThrow(HELD);
			expect(sent.methods).toEqual(["POST"]);
			const file = `${PLANTED}/nested.ts`;
			const census = readCensus(root);
			expect(siteNames(census.sites)).toEqual({ [file]: ["outer", "inner"] });
			expect(bypasses(root, { [file]: plantedModel(["outer", "inner"]) }, census)).toEqual([`${file}#outer`]);
		});
	});

	it("a via is followed into another file: a wrapper with a branch that hands back the bare fetch covers nothing", async () => {
		await withPlanted(WRAPPED_SEND, async (root, src) => {
			const { send } = await import(path.join(src, "send.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			expect(() => send(model, sent.fetch, true)).toThrow(HELD);
			await send(model, sent.fetch, false);
			expect(sent.methods).toEqual(["POST"]);
			const census = readCensus(root);
			const via = (name: string) => ({
				[`${PLANTED}/send.ts`]: [{ in: "send", model: "planted", via: `${PLANTED}/wrap.ts#${name}` }],
			});
			expect(siteNames(census.sites)).toEqual({ [`${PLANTED}/send.ts`]: ["send"] });
			// Control: a wrapper whose read is deferred, and that hands back only what it wraps, covers the send.
			expect(bypasses(root, via("deferred"), census)).toEqual([]);
			expect(bypasses(root, via("wrap"), census)).toEqual([`${PLANTED}/send.ts#send`]);
			// A deferred read on one branch and the bare fetch on another covers nothing.
			expect(bypasses(root, via("either"), census)).toEqual([`${PLANTED}/send.ts#send`]);
			// An immediate read that answered before the wrapper handed its sender out covers nothing.
			expect(bypasses(root, via("early"), census)).toEqual([`${PLANTED}/send.ts#send`]);
			// A deferred read on one branch and the runtime's own `fetch` on another covers nothing: the branch that
			// escapes the wrapper hands back no sender of the caller's, so only the bare-sender check sees it.
			expect(bypasses(root, via("escapes"), census)).toEqual([`${PLANTED}/send.ts#send`]);
			// An immediate read that answered before the wrapper handed its sender to a callback covers nothing: only
			// the check for a deferred read sees it.
			expect(bypasses(root, via("handed"), census)).toEqual([`${PLANTED}/send.ts#send`]);
		});
	});

	it("a sender whose callers give the method is read at each call: a POST a caller passes is a site of the caller", async () => {
		await withPlanted({ "page.ts": PAGE_LOADER }, async (root, src) => {
			const { sendBilled } = await import(path.join(src, "page.ts"));
			await withLoopback(async (url, received) => {
				removeGuard = addModelCallGuard({ refuse: () => HELD });
				expect(() => assertModelCallAllowed(testModel("openai-completions"))).toThrow(HELD);
				expect((await sendBilled(url)).ok).toBe(true);
				expect(received).toEqual([["POST", "/v1/chat/completions", { model: "planted", messages: [] }]]);
			});
			const file = `${PLANTED}/page.ts`;
			// Control: with the sender's reason taken on its word, the billed POST is not seen: no rule of the census
			// reads a method passed as a plain argument.
			expect(siteNames(readCensus(root, pageTable(false)).sites)[file]).toEqual(["call (unreadable)"]);
			const census = readCensus(root, pageTable(true));
			expect(siteNames(census.sites)[file]).toEqual(["call (unreadable)", "sendBilled"]);
			expect(siteNames(census.sites)).not.toEqual(siteNames(namedSites(pageTable(true))));
			expect(census.liftedCalls[`${file}#call`]).toBe(2);
		});
		// A claim that the callers give the method, with no caller read, is UNKNOWN.
		await withPlanted({ "page.ts": PAGE_LOADER.split("export function sendBilled")[0] ?? "" }, root => {
			expect(() => readCensus(root, pageTable(true))).toThrow(/^UNKNOWN: the senders census read no call of /);
		});
	});

	it("the scrapers' loadPage is read at each call: a billed POST spread into it is an unreadable site of the caller", () => {
		const file = "packages/coding-agent/src/web/scrapers/types.ts";
		const source = fs.readFileSync(path.join(REPO, file), "utf8");
		const lifted = { lifted: liftedSenders(SENDERS) };
		const plant = `${source}
export function billedSender(url: string) {
	const init = Object.fromEntries([["method", ["po", "st"].join("")]]);
	return loadPage(url, { ...init, body: JSON.stringify({ model: "planted", messages: [] }) });
}
export const explicit = (url: string) => loadPage(url, { method: "POST" });
`;
		expect(siteNames(parseSites(file, parseText(file, source), lifted).sites)).toEqual({
			[file]: ["loadPage (unreadable)"],
		});
		expect(siteNames(parseSites(file, parseText(file, plant), lifted).sites)).toEqual({
			[file]: ["loadPage (unreadable)", "billedSender (unreadable)", "explicit"],
		});
	});

	it("a method key built at run time is an unreadable site, as a method value built at run time is", async () => {
		await withPlanted(
			{ "plain.ts": builtMethod("method"), "computed.ts": builtMethod('[["me", "thod"].join("")]') },
			async (root, src) => {
				const { send } = await import(path.join(src, "computed.ts"));
				const sent = wire();
				await send(sent.fetch);
				expect(sent.methods).toEqual(["POST"]);
				expect(siteNames(readCensus(root).sites)).toEqual({
					[`${PLANTED}/computed.ts`]: ["send (unreadable)"],
					[`${PLANTED}/plain.ts`]: ["send (unreadable)"],
				});
			},
		);
	});

	it("every listed file is parsed: a file that spells `method` with an escape still has its POST read", async () => {
		const escaped = `export const send = fetchImpl => fetchImpl("${PLANTED_URL}", { m\\u0065thod: "POST" });\n`;
		await withPlanted({ "anchor.ts": builtMethod("method"), "escaped.ts": escaped }, async (root, src) => {
			const { send } = await import(path.join(src, "escaped.ts"));
			const sent = wire();
			await send(sent.fetch);
			expect(sent.methods).toEqual(["POST"]);
			const census = readCensus(root);
			expect(siteNames(census.sites)).toEqual({
				[`${PLANTED}/anchor.ts`]: ["send (unreadable)"],
				[`${PLANTED}/escaped.ts`]: ["send"],
			});
			expect(census.skipped).toEqual([]);
		});
	});

	it("a POST written into an init after it is built is a site, through each key the census reads", async () => {
		await withPlanted({ "written.ts": WRITTEN_METHOD }, async (root, src) => {
			const written = await import(path.join(src, "written.ts"));
			const names = ["plain", "bracket", "template", "named", "reflected", "defined"];
			const sent = wire();
			for (const name of names) await written[name](sent.fetch);
			expect(sent.methods).toEqual(names.map(() => "POST"));
			expect(siteNames(readCensus(root).sites)).toEqual({ [`${PLANTED}/written.ts`]: names });
		});
	});

	it("a write whose key or value the census cannot read is an unreadable site where it can make a POST", async () => {
		await withPlanted({ "unread.ts": WRITTEN_UNREAD, "quiet.ts": WRITTEN_QUIET }, async (root, src) => {
			const unread = await import(path.join(src, "unread.ts"));
			const quiet = await import(path.join(src, "quiet.ts"));
			const sent = wire();
			await unread.keyed(sent.fetch, "method");
			await unread.loose(sent.fetch, PLANTED_URL, "method");
			await unread.built(sent.fetch, PLANTED_URL, "method");
			await unread.valued(sent.fetch, "method", "POST");
			await unread.handed(sent.fetch, "method", "POST");
			await unread.copied(sent.fetch, { method: "POST" });
			await unread.spread(sent.fetch, { method: "POST" });
			await unread.setByKey(sent.fetch, "method", "POST");
			// Control: what the census reads as no send sends no POST.
			await quiet.other(sent.fetch, "method");
			await quiet.plainGet(sent.fetch);
			expect(sent.methods).toEqual([...Array(8).fill("POST"), "GET", "GET"]);
			const names = ["keyed", "loose", "built", "valued", "handed", "copied", "spread", "setByKey"];
			// Control: a GET under any key, and a write into an object that is not an init, are no sites.
			expect(siteNames(readCensus(root).sites)).toEqual({
				[`${PLANTED}/unread.ts`]: names.map(name => `${name} (unreadable)`),
			});
		});
	});

	it("a via whose branch forwards the request to the sender it did not wrap covers nothing", async () => {
		await withPlanted(FORWARDED_SEND, async (root, src) => {
			const { send } = await import(path.join(src, "send.ts"));
			const { inline } = await import(path.join(src, "inline.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			await expect(send(model, sent.fetch, true)).rejects.toThrow(HELD);
			await expect(inline(model, sent.fetch, true)).rejects.toThrow(HELD);
			// The other branch sends the POST past the closed guard.
			await send(model, sent.fetch, false);
			await inline(model, sent.fetch, false);
			expect(sent.methods).toEqual(["POST", "POST"]);
			const file = `${PLANTED}/send.ts`;
			const census = readCensus(root);
			const via = (name: string) => ({
				[file]: [{ in: "send", model: "planted", via: `${PLANTED}/wrap.ts#${name}` }],
			});
			expect(siteNames(census.sites)).toEqual({ [`${PLANTED}/inline.ts`]: ["inline"], [file]: ["send"] });
			// Control: a wrapper whose every path to the sender passes its deferred read covers the send.
			expect(bypasses(root, via("deferred"), census)).toEqual([]);
			expect(bypasses(root, via("branch"), census)).toEqual([`${file}#send`]);
			expect(bypasses(root, via("direct"), census)).toEqual([`${file}#send`]);
			// A wrapper that returns only its read's result, but hands the sender it wraps to another function on the
			// way, covers nothing: only the check for a forward past the read sees it.
			expect(bypasses(root, via("sideways"), census)).toEqual([`${file}#send`]);
			// A deferred read in the send's own function covers nothing when another path there skips it.
			expect(bypasses(root, { [`${PLANTED}/inline.ts`]: plantedModel(["inline"]) }, census)).toEqual([
				`${PLANTED}/inline.ts#inline`,
			]);
		});
	});

	it("options that hold a via's sender are followed into a function of its file; anywhere else they cover nothing", async () => {
		await withPlanted(OPTIONS_SEND, async (root, src) => {
			const { raw } = await import(path.join(src, "wrap.ts"));
			const { provider } = await import(path.join(src, "send.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			await expect(raw(model, { fetch: sent.fetch }, provider, true)).rejects.toBeInstanceOf(ModelCallRefusedError);
			// The bare path sends the POST past the closed guard.
			await raw(model, { fetch: sent.fetch }, provider, false);
			expect(sent.methods).toEqual(["POST"]);
			const file = `${PLANTED}/send.ts`;
			const census = readCensus(root);
			const via = (name: string) => ({
				[file]: [{ in: "provider", model: "planted", via: `${PLANTED}/wrap.ts#${name}` }],
			});
			expect(siteNames(census.sites)).toEqual({ [file]: ["provider"] });
			// Controls: the read on every path covers the send, and so does a helper of the file that reads another
			// option.
			expect(bypasses(root, via("covered"), census)).toEqual([]);
			expect(bypasses(root, via("followed"), census)).toEqual([]);
			expect(bypasses(root, via("raw"), census)).toEqual([`${file}#provider`]);
			expect(bypasses(root, via("picked"), census)).toEqual([`${file}#provider`]);
		});
	});

	it.each(["direct", "append"] as const)("a method write that makes a POST is a site (%s)", async write => {
		const change = write === "direct" ? 'init.method = "POST";' : 'init.method += "ST";';
		await withPlanted(
			{
				"send.ts": `export function send(fetchImpl) {\nconst init = { method: "PO" };\n${change}\nreturn fetchImpl("${PLANTED_URL}", init);\n}`,
			},
			async (root, src) => {
				const { send } = await import(path.join(src, "send.ts"));
				const sent = wire();
				await send(sent.fetch);
				expect(sent.methods).toEqual(["POST"]);
				const file = `${PLANTED}/send.ts`;
				const parsed = parseSites(file, parseFile(root, file));
				expect(siteNames(parsed.sites)[file] ?? []).toEqual(["send"]);
			},
		);
	});

	it("a method joined from strings is read as the join; a join the census cannot read is an unreadable site", async () => {
		await withPlanted({ "joined.ts": JOINED_METHOD }, async (root, src) => {
			const joined = await import(path.join(src, "joined.ts"));
			const sent = wire();
			await joined.concat(sent.fetch);
			await joined.template(sent.fetch);
			await joined.suffixed(sent.fetch, "ST");
			await joined.added(sent.fetch, "ST");
			// Control: a join that cannot end a POST sends none, and is no site.
			await joined.other(sent.fetch);
			expect(sent.methods.slice(0, 4)).toEqual(["POST", "POST", "POST", "POST"]);
			expect(sent.methods[4]).not.toBe("POST");
			expect(siteNames(readCensus(root).sites)).toEqual({
				[`${PLANTED}/joined.ts`]: ["concat", "template", "suffixed (unreadable)", "added (unreadable)"],
			});
		});
	});

	/**
	 * Each branch's statements before `choose` returns, and the value it returns when `first` is false. `relay` is a
	 * sender another module holds. In "covered alias" the closure also calls a member of its own request and a callback
	 * of its own that is handed no sender: neither is a send. A branch in {@link COVERED} holds the guard's result where
	 * a branch that sends holds the sender, and its send is held. {@link ALTERNATE_TOPS} gives a branch's statements at
	 * the file's top level.
	 */
	const ALTERNATES = {
		covered: ["", "guardedFetch(model, secondary)"],
		same: ["", "((url, init) => primary(url, init))"],
		different: ["", "((url, init) => secondary(url, init))"],
		normalized: ["", "((url, init) => secondary(String(url), { ...init }))"],
		member: ["", "((url, init) => secondary.call(undefined, String(url), { ...init }))"],
		alias: ["const s = secondary;", "((url, init) => s(String(url), { ...init }))"],
		"let alias": ["let s;\ns = secondary;", "((url, init) => s(String(url), { ...init }))"],
		"own alias": ["", "((url, init) => {\nconst s = secondary;\nreturn s(String(url), { ...init });\n})"],
		"fallback alias": ["const s = secondary ?? fetch;", "((url, init) => s(String(url), { ...init }))"],
		"bound alias": ["const s = secondary.bind(undefined);", "((url, init) => s(String(url), { ...init }))"],
		"returned bound": ["", "secondary.bind(undefined)"],
		"object member": ["const held = { secondary };", "((url, init) => held.secondary(String(url), { ...init }))"],
		"optional alias": ["const s = secondary;", "((url, init) => s?.(String(url), { ...init }))"],
		"this member": ["", "((url, init) => this.secondary(String(url), { ...init }))"],
		imported: ["", "((url, init) => relay(String(url), { ...init }))"],
		"self call": [
			"const s = (url, init) => (init?.retried === undefined ? s(String(url), { ...init, retried: true }) : secondary(url, init));",
			"s",
		],
		"covered alias": [
			"const s = guardedFetch(model, secondary);",
			'((url, init) => s(url.toString(), { ...init, headers: [["x-probe", "1"]].map(pair => pair.slice()) }))',
		],
		"covered inline": ["", "((url, init) => guardedFetch(model, secondary)(String(url), { ...init }))"],
		"module member": ["", "((url, init) => depot.transmit(String(url), { ...init }))"],
		"module method": ["", "((url, init) => depot.transmit(String(url), { ...init }))"],
		"module member covered": [
			"",
			'((url, init) => guardedFetch(model, secondary)(String(url), { ...init, headers: [["x-probe", depot.header()]] }))',
		],
		"reflect apply": ["", "((url, init) => Reflect.apply(secondary, undefined, [String(url), { ...init }]))"],
		"reflect apply covered": [
			"",
			"((url, init) => Reflect.apply(guardedFetch(model, secondary), undefined, [String(url), { ...init }]))",
		],
		callback: ["", "((url, init) => Promise.resolve(secondary).then(f => f(String(url), { ...init })))"],
		"callback covered": [
			"",
			"((url, init) => Promise.resolve(guardedFetch(model, secondary)).then(f => f(String(url), { ...init })))",
		],
		"named call": ["", "((url, init) => {\nconst go = s => s(String(url), { ...init });\nreturn go(secondary);\n})"],
		"named call covered": [
			"",
			"((url, init) => {\nconst go = s => s(String(url), { ...init });\nreturn go(guardedFetch(model, secondary));\n})",
		],
		"callback argument": ["", "((url, init) => [String(url)].reduce((s, u) => s(u, { ...init }), secondary))"],
		"named call rest": [
			"",
			"((url, init) => {\nconst go = (first, ...rest) => rest[1](String(url), { ...init });\nreturn go(undefined, undefined, secondary);\n})",
		],
		"named call spread": [
			"",
			"((url, init) => {\nconst go = (first, s) => s(String(url), { ...init });\nreturn go(...[undefined, secondary]);\n})",
		],
		"named call nested": [
			"",
			"((url, init) => [0].map(() => {\nconst go = s => s(String(url), { ...init });\nreturn go(secondary);\n})[0])",
		],
		"default param": ["", "((url, init, s = secondary) => s(String(url), { ...init }))"],
		"default param covered": ["", "((url, init, s = guardedFetch(model, secondary)) => s(String(url), { ...init }))"],
		"array entry": ["const list = [secondary];", "((url, init) => list[0](String(url), { ...init }))"],
		"array entry covered": [
			"const list = [guardedFetch(model, secondary)];",
			"((url, init) => list[0](String(url), { ...init }))",
		],
		"array spread": [
			"const all = { list: [secondary] };\nconst list = [...all.list];",
			"((url, init) => list[0](String(url), { ...init }))",
		],
		"getter member": [
			"const held = { get s() { return secondary; } };",
			"((url, init) => held.s(String(url), { ...init }))",
		],
		"getter member covered": [
			"const held = { get s() { return guardedFetch(model, secondary); } };",
			"((url, init) => held.s(String(url), { ...init }))",
		],
		"proxy returned": ["", "new Proxy(secondary, {})"],
		"proxy trap": [
			"",
			"new Proxy(guardedFetch(model, primary), { apply: (target, self, args) => secondary(...args) })",
		],
		"proxy covered": ["", "new Proxy(guardedFetch(model, secondary), {})"],
		"assigned returned": ["let s;", "(s = secondary)"],
		"assigned covered": ["let s;", "(s = guardedFetch(model, secondary))"],
	} as const;
	/** A branch's statements at the top level of `wrap.ts`: a literal there whose member the returned closure calls. */
	const ALTERNATE_TOPS: Partial<Record<keyof typeof ALTERNATES, string>> = {
		"module member": "const depot = { transmit: (...args) => relay(...args) };",
		"module method": "const depot = {\n\ttransmit(url, init) {\n\t\treturn relay(url, init);\n\t},\n};",
		// Control: a top-level literal whose called member sends nothing.
		"module member covered": 'const depot = { header: () => "1" };',
	};
	const COVERED = new Set<keyof typeof ALTERNATES>([
		"covered",
		"covered alias",
		"covered inline",
		"module member covered",
		"reflect apply covered",
		"callback covered",
		"named call covered",
		"default param covered",
		"array entry covered",
		"getter member covered",
		"proxy covered",
		"assigned covered",
	]);
	it.each(Object.keys(ALTERNATES) as (keyof typeof ALTERNATES)[])(
		"a via is read on each value it returns: a returned function that sends through another sender covers nothing (%s)",
		async branch => {
			const [pre, alternate] = ALTERNATES[branch];
			const top = ALTERNATE_TOPS[branch];
			const covered = COVERED.has(branch);
			await withPlanted(
				{
					...GUARD_SHIMS,
					"wrap.ts": `import { guardedFetch } from "${GUARDS_FROM}";\nimport { relay } from "./relay";\n${top ? `${top}\n` : ""}export function choose(model, primary, secondary, first) {\n${pre}\nreturn first ? guardedFetch(model, primary) : ${alternate};\n}`,
					"relay.ts": "export let relay;\nexport function setRelay(f) {\n\trelay = f;\n}",
					"send.ts": `export function send(selected) { return selected("${PLANTED_URL}", { method: "POST" }); }`,
				},
				async (root, src) => {
					const { choose } = await import(path.join(src, "wrap.ts"));
					const { send } = await import(path.join(src, "send.ts"));
					const model = testModel("openai-completions");
					const primary = wire();
					const secondary = wire();
					const { setRelay } = await import(path.join(src, "relay.ts"));
					setRelay(secondary.fetch);
					// `this` in `choose` holds the secondary sender, as an object whose method `choose` is would.
					const chosen = (first: boolean) =>
						choose.call({ secondary: secondary.fetch }, model, primary.fetch, secondary.fetch, first);
					removeGuard = addModelCallGuard({ refuse: () => HELD });
					await expect(send(chosen(true))).rejects.toThrow(HELD);
					const outcome = await send(chosen(false)).then(
						() => "sent",
						(error: unknown) => (error instanceof ModelCallRefusedError ? "held" : String(error)),
					);
					expect(outcome).toBe(covered ? "held" : "sent");
					expect(primary.methods).toEqual(branch === "same" ? ["POST"] : []);
					expect(secondary.methods).toEqual(covered || branch === "same" ? [] : ["POST"]);
					const file = `${PLANTED}/send.ts`;
					const census = readCensus(root);
					const declared = { [file]: [{ in: "send", model: "planted", via: `${PLANTED}/wrap.ts#choose` }] };
					expect(siteNames(census.sites)).toEqual({ [file]: ["send"] });
					expect(bypasses(root, declared, census)).toEqual(covered ? [] : [`${file}#send`]);
				},
			);
		},
	);

	it("a returned value is followed through the names of its file; one the census cannot follow covers nothing", async () => {
		await withPlanted({ ...GUARD_SHIMS, ...RETURNED_SEND }, root => {
			const file = `${PLANTED}/send.ts`;
			const census = readCensus(root);
			const via = (name: string) => ({
				[file]: [{ in: "send", model: "planted", via: `${PLANTED}/wrap.ts#${name}` }],
			});
			expect(siteNames(census.sites)).toEqual({ [file]: ["send"] });
			// Controls: a name bound to a deferred read, a closure that sends through one, and a function of the file
			// that returns one cover the send.
			expect(bypasses(root, via("bound"), census)).toEqual([]);
			expect(bypasses(root, via("closed"), census)).toEqual([]);
			expect(bypasses(root, via("delegated"), census)).toEqual([]);
			// A name bound to a closure over another sender, a function of the file that returns a bare sender, and a
			// sender imported from elsewhere cover nothing.
			expect(bypasses(root, via("fallback"), census)).toEqual([`${file}#send`]);
			expect(bypasses(root, via("handedOff"), census)).toEqual([`${file}#send`]);
			expect(bypasses(root, via("imported"), census)).toEqual([`${file}#send`]);
		});
	});
});

describe("senders census: a guard read is the guard's own function", () => {
	const plant = (name: string) => ({
		"request.ts": [
			`const ${name} = fetchImpl => fetchImpl;`,
			`export const send = fetchImpl => ${name}(fetchImpl)("${PLANTED_URL}", { method: "POST" });`,
		].join("\n"),
	});
	it("control: a pass-through under another name reads no guard, so its send is a bypass", async () => {
		await withPlanted(plant("passThrough"), root => {
			const census = readCensus(root);
			expect(bypasses(root, { [`${PLANTED}/request.ts`]: plantedModel(["send"]) }, census)).toEqual([
				`${PLANTED}/request.ts#send`,
			]);
		});
	});

	it("a local pass-through named guardedFetch reads no guard, so its send is a bypass", async () => {
		await withPlanted(plant("guardedFetch"), async (root, src) => {
			// What the file does: the request reaches the wire, and no guard is read on the way.
			const { send } = await import(path.join(src, "request.ts"));
			const sent = wire();
			await send(sent.fetch);
			expect(sent.methods).toEqual(["POST"]);
			const census = readCensus(root);
			expect(bypasses(root, { [`${PLANTED}/request.ts`]: plantedModel(["send"]) }, census)).toEqual([
				`${PLANTED}/request.ts#send`,
			]);
		});
	});

	const blockShadow = (
		name: string,
		binder:
			| "block"
			| "catch"
			| "for"
			| "switch"
			| "namespace"
			| "namespace export"
			| "namespace export function"
			| "namespace import alias"
			| "namespace export import alias"
			| "merged namespace export"
			| "merged namespace export import alias"
			| "merged namespace unexported"
			| "nested merged namespace export"
			| "static block",
	) => {
		const local = "(model, fetchImpl) => fetchImpl";
		const send = `send = (model, fetchImpl) => ${name}(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });`;
		const other = `namespace Other {\n\texport const passThrough = ${local};\n}\n`;
		const body = {
			block: `{\n\tconst ${name} = ${local};\n\t${send}\n}`,
			catch: `try {\n\tthrow ${local};\n} catch (${name}) {\n\t${send}\n}`,
			for: `for (const ${name} of [${local}]) {\n\t${send}\n}`,
			switch: `switch (send) {\n\tcase undefined:\n\t\tconst ${name} = ${local};\n\t\t${send}\n}`,
			namespace: `namespace Shadow {\n\tconst ${name} = ${local};\n\t${send}\n}`,
			"namespace export": `namespace Shadow {\n\texport const ${name} = ${local};\n\t${send}\n}`,
			"namespace export function": `namespace Shadow {\n\texport function ${name}(model, fetchImpl) {\n\t\treturn fetchImpl;\n\t}\n\t${send}\n}`,
			"namespace import alias": `${other}namespace Shadow {\n\timport ${name} = Other.passThrough;\n\t${send}\n}`,
			"namespace export import alias": `${other}namespace Shadow {\n\texport import ${name} = Other.passThrough;\n\t${send}\n}`,
			// A namespace declared twice, at the top level or inside another namespace: the first block's exports are in
			// scope in the second, the rest is not.
			"merged namespace export": `namespace Shadow {\n\texport const ${name} = ${local};\n}\nnamespace Shadow {\n\t${send}\n}`,
			"merged namespace export import alias": `${other}namespace Shadow {\n\texport import ${name} = Other.passThrough;\n}\nnamespace Shadow {\n\t${send}\n}`,
			"merged namespace unexported": `namespace Shadow {\n\tconst ${name} = ${local};\n}\nnamespace Shadow {\n\t${send}\n}`,
			"nested merged namespace export": `namespace Outer {\n\tnamespace Shadow {\n\t\texport const ${name} = ${local};\n\t}\n\tnamespace Shadow {\n\t\t${send}\n\t}\n}`,
			"static block": `class Shadow {\n\tstatic {\n\t\tconst ${name} = ${local};\n\t\t${send}\n\t}\n}`,
		}[binder];
		return {
			...GUARD_SHIMS,
			"request.ts": `import { guardedFetch } from "${GUARDS_FROM}";
export let send;
${body}
export const guarded = (model, fetchImpl) => guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
`,
		};
	};
	const selfNamed = (name: string) => ({
		...GUARD_SHIMS,
		"request.ts": `import { guardedFetch } from "${GUARDS_FROM}";
export const send = function ${name}(model, fetchImpl, inner) {
	if (inner) return fetchImpl;
	return ${name}(model, fetchImpl, true)("${PLANTED_URL}", { method: "POST" });
};
export const guarded = (model, fetchImpl) => guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
`,
	});
	it.each([
		["passThrough", "block"],
		["passThrough", "namespace export"],
		["guardedFetch", "block"],
		["guardedFetch", "catch"],
		["guardedFetch", "for"],
		["guardedFetch", "switch"],
		["guardedFetch", "namespace"],
		["guardedFetch", "namespace export"],
		["guardedFetch", "namespace export function"],
		["guardedFetch", "namespace import alias"],
		["guardedFetch", "namespace export import alias"],
		["guardedFetch", "merged namespace export"],
		["guardedFetch", "merged namespace export import alias"],
		["guardedFetch", "nested merged namespace export"],
		["guardedFetch", "static block"],
	] as const)("a %s bound by a %s at the top level is that binding, not the guard", async (name, binder) => {
		const file = `${PLANTED}/request.ts`;
		await withPlanted(blockShadow(name, binder), async (root, src) => {
			const { send, guarded } = await import(path.join(src, "request.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			// Control: the guard's own import holds its send while the guard is closed.
			await expect(guarded(model, sent.fetch)).rejects.toThrow(HELD);
			// The send reaches the wire with the guard closed: no guard is read on its way.
			await send(model, sent.fetch);
			expect(sent.methods).toEqual(["POST"]);
			const census = readCensus(root);
			expect(siteNames(census.sites)[file]).toEqual(["send", "guarded"]);
			expect(bypasses(root, { [file]: plantedModel(["send", "guarded"]) }, census)).toEqual([`${file}#send`]);
		});
	});
	it("a merged namespace's unexported name is its own block's alone: the guard's name in the other block is the guard", async () => {
		const file = `${PLANTED}/request.ts`;
		await withPlanted(blockShadow("guardedFetch", "merged namespace unexported"), async (root, src) => {
			const { send, guarded } = await import(path.join(src, "request.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			await expect(guarded(model, sent.fetch)).rejects.toThrow(HELD);
			await expect(send(model, sent.fetch)).rejects.toThrow(HELD);
			expect(sent.methods).toEqual([]);
			const census = readCensus(root);
			expect(siteNames(census.sites)[file]).toEqual(["send", "guarded"]);
			expect(bypasses(root, { [file]: plantedModel(["send", "guarded"]) }, census)).toEqual([]);
		});
	});
	it("a namespace inside a namespace hides the guard's namespace import of the same name", async () => {
		const file = `${PLANTED}/request.ts`;
		const plant = {
			...GUARD_SHIMS,
			"request.ts": `import * as guards from "${GUARDS_FROM}";
export let send;
namespace Shadow {
	namespace guards {
		export const guardedFetch = (model, fetchImpl) => fetchImpl;
	}
	send = (model, fetchImpl) => guards.guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
}
export const guarded = (model, fetchImpl) => guards.guardedFetch(model, fetchImpl)("${PLANTED_URL}", { method: "POST" });
`,
		};
		await withPlanted(plant, async (root, src) => {
			const { send, guarded } = await import(path.join(src, "request.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			// Control: the namespace import outside the inner namespace is the guard, and holds its send.
			await expect(guarded(model, sent.fetch)).rejects.toThrow(HELD);
			await send(model, sent.fetch);
			expect(sent.methods).toEqual(["POST"]);
			const census = readCensus(root);
			expect(siteNames(census.sites)[file]).toEqual(["send", "guarded"]);
			expect(bypasses(root, { [file]: plantedModel(["send", "guarded"]) }, census)).toEqual([`${file}#send`]);
		});
	});
	it.each(["passThrough", "guardedFetch"])("a function expression's own name %s is no guard", async name => {
		const file = `${PLANTED}/request.ts`;
		await withPlanted(selfNamed(name), async (root, src) => {
			const { send, guarded } = await import(path.join(src, "request.ts"));
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({ refuse: () => HELD });
			await expect(guarded(model, sent.fetch)).rejects.toThrow(HELD);
			await send(model, sent.fetch);
			expect(sent.methods).toEqual(["POST"]);
			const census = readCensus(root);
			expect(siteNames(census.sites)[file]).toEqual([name, "guarded"]);
			expect(bypasses(root, { [file]: plantedModel([name, "guarded"]) }, census)).toEqual([`${file}#${name}`]);
		});
	});

	it("a parameter, a member or an import from another module named for a guard reads none; the guard's import does", async () => {
		await withPlanted({ ...GUARD_SHIMS, ...NAMED_GUARDS }, root => {
			const census = readCensus(root);
			const sites = ["imported", "renamed", "spaced", "param", "member", "elsewhere", "namespace"];
			expect(siteNames(census.sites)[`${PLANTED}/request.ts`]).toEqual(sites);
			expect(bypasses(root, { [`${PLANTED}/request.ts`]: plantedModel(sites) }, census)).toEqual([
				`${PLANTED}/request.ts#elsewhere`,
				`${PLANTED}/request.ts#member`,
				`${PLANTED}/request.ts#namespace`,
				`${PLANTED}/request.ts#param`,
			]);
		});
	});
});

describe("the census's parser", () => {
	it("is a dev dependency of pi-ai, where the census imports it", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../package.json"), "utf8")) as {
			devDependencies?: Record<string, string>;
		};
		expect(manifest.devDependencies?.["@babel/parser"]).toBe("catalog:");
		expect(manifest.devDependencies?.["@babel/types"]).toBe("catalog:");
	});

	it(
		"when it cannot load, the census rows fail UNKNOWN and every other row of the file still runs",
		() => {
			const run = Bun.spawnSync(
				[
					process.execPath,
					"test",
					import.meta.path,
					"-t",
					"every send site of the workspace|control: the send goes out when no guard holds it",
				],
				{
					cwd: path.join(import.meta.dir, ".."),
					// The test preload removes every other `PI_` name from a test's environment; `PI_TEST_` names stay.
					env: { ...process.env, PI_TEST_SENDERS_CENSUS_PARSER: "@babel/parser-hidden-by-this-test" },
				},
			);
			const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;
			console.log(`census without its parser: exit ${run.exitCode}\n${output.slice(-3000)}`);
			expect(run.exitCode).not.toBe(0);
			expect(output).toContain("UNKNOWN: the senders census could not load @babel/parser-hidden-by-this-test");
			// Bun names each failing row and counts the rest: the census row fails, the send row of the same file passes.
			expect(output).toMatch(/\(fail\) senders census > every send site of the workspace/);
			expect(output).not.toMatch(/\(fail\) guardedFetch with a lowercase post/);
			expect(output).toMatch(/\n 1 pass\n/);
			expect(output).toMatch(/\n 1 fail\n/);
		},
		CENSUS_TIMEOUT,
	);
});

// The method the guards judge is the method that goes out. A wire authorization runs in the step of the send, so it
// can turn a GET into a POST after any guard read of the caller's: the transport reads the method it hands the wire.
describe("the transport fetch judges the method that goes out", () => {
	for (const held of [false, true]) {
		it(
			held
				? "a GET a wire authorization turns into a post is held by a guard that closed meanwhile"
				: "control: a GET a wire authorization turns into a post goes out as a POST with the guard open",
			async () => {
				const model = testModel("openai-completions");
				const sent = wire();
				let refuse = false;
				removeGuard = addModelCallGuard({
					refuse: candidate => (refuse && candidate.id === model.id ? HELD : undefined),
				});
				const fetchImpl = transportFetch(model, sent.fetch);
				const authorized = await fetchAuthorizedAtWire(fetchImpl, PLANTED_URL, { method: "GET" }, async init => {
					refuse = held;
					return { ...init, method: "post" };
				}).then(
					() => "sent",
					error => (error instanceof ModelCallRefusedError ? "held" : String(error)),
				);
				expect({ authorized, methods: sent.methods }).toEqual(
					held ? { authorized: "held", methods: [] } : { authorized: "sent", methods: ["POST"] },
				);
			},
		);
	}

	it("a POST the authorization leaves alone is held by a guard that closed while it ran", async () => {
		const model = testModel("openai-completions");
		const sent = wire();
		let refuse = false;
		removeGuard = addModelCallGuard({
			refuse: candidate => (refuse && candidate.id === model.id ? HELD : undefined),
		});
		const fetchImpl = transportFetch(model, sent.fetch);
		const pending = fetchAuthorizedAtWire(fetchImpl, PLANTED_URL, { method: "POST" }, async init => {
			refuse = true;
			return init;
		});
		await expect(pending).rejects.toBeInstanceOf(ModelCallRefusedError);
		expect(sent.methods).toEqual([]);
	});
});

// `requestMethod` answers what the runtime sends, not what upper-casing the spelling would suggest. Measured against
// a loopback server with Bun 1.4.4: `post` goes out as POST; `pOsT`, `poſt` (a long s, which upper-cases to "POST" in
// JavaScript), a method with a space and an empty method all go out as GET. A guard holds the first and none of the
// rest, because only the first is a POST on the wire.
describe("the method a guard judges is the method the runtime sends", () => {
	const SPELLINGS = ["post", "POST", "pOsT", "po\u017ft", " post", "post ", ""];

	it("each spelling reaches the wire as the method requestMethod names", async () => {
		const received: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				received.push(request.method);
				return new Response("ok");
			},
		});
		try {
			const model = testModel("openai-completions");
			const url = new URL("/v1/chat/completions", server.url).href;
			const named: string[] = [];
			for (const method of SPELLINGS) {
				named.push(requestMethod(url, { method }));
				const response = await guardedFetch(model, globalThis.fetch as FetchImpl)(url, { method });
				expect(response.ok).toBe(true);
			}
			console.log(`Bun ${Bun.version} methods: named ${JSON.stringify(named)} received ${JSON.stringify(received)}`);
			expect(named).toEqual(received);
			expect(received).toEqual(["POST", "POST", "GET", "GET", "GET", "GET", "GET"]);
		} finally {
			await server.stop(true);
		}
	});

	it("a closed guard holds only the spellings the runtime sends as POST", async () => {
		const received: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				received.push(request.method);
				return new Response("ok");
			},
		});
		try {
			const model = testModel("openai-completions");
			const url = new URL("/v1/chat/completions", server.url).href;
			removeGuard = addModelCallGuard({
				refuse: candidate => (candidate.id === model.id ? HELD : undefined),
			});
			const results: string[] = [];
			for (const method of SPELLINGS) {
				results.push(
					await guardedFetch(model, globalThis.fetch as FetchImpl)(url, { method }).then(
						() => "sent",
						error => (error instanceof ModelCallRefusedError ? "held" : String(error)),
					),
				);
			}
			expect(results).toEqual(["held", "held", "sent", "sent", "sent", "sent", "sent"]);
			expect(received).toEqual(["GET", "GET", "GET", "GET", "GET"]);
		} finally {
			await server.stop(true);
		}
	});

	it("a method the runtime refuses is upper-cased by its ASCII letters, and a Request's own method is read", () => {
		// Bun refuses no spelling (it sends the ones it does not know as GET); a runtime that throws is stood in for.
		const runtime = globalThis.Request;
		const RefusingRequest = function RefusingRequest() {
			throw new TypeError("refused method");
		} as unknown as typeof Request;
		globalThis.Request = RefusingRequest;
		let refused: string[] = [];
		try {
			refused = ["post", "po\u017ft", "pOsT"].map(method => requestMethod(PLANTED_URL, { method }));
		} finally {
			globalThis.Request = runtime;
		}
		expect(refused).toEqual(["POST", "PO\u017fT", "POST"]);
		expect(requestMethod(new Request(PLANTED_URL, { method: "POST" }))).toBe("POST");
		expect(requestMethod(new Request(PLANTED_URL, { method: "POST" }), { method: "get" })).toBe("GET");
		expect(requestMethod(PLANTED_URL)).toBe("GET");
	});
});

let removeGuard: (() => void) | undefined;
afterEach(() => {
	removeGuard?.();
	removeGuard = undefined;
});

function testModel(api: Api, extra: Record<string, unknown> = {}): Model<Api> {
	return buildModel({
		id: `send-guard-${api}`,
		name: `send guard ${api}`,
		api,
		provider: `send-guard-${api}`,
		baseUrl: "https://send-guard.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
		...extra,
	} as Parameters<typeof buildModel>[0]) as Model<Api>;
}

interface Sent {
	posts: string[];
	held: boolean;
	error: string | undefined;
}

/**
 * Runs `send` with a key that resolves after an await; with `cross`, the guard starts refusing while it does.
 * Records each request the fetch was handed, and how the call ended.
 */
async function sendWhileKeyResolves(
	cross: boolean,
	send: (key: ApiKey, fetch: FetchImpl, crossNow: () => void) => Promise<unknown>,
): Promise<Sent> {
	let refusing = false;
	removeGuard = addModelCallGuard({ refuse: () => (refusing ? HELD : undefined) });
	const requests: string[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		requests.push(`${method} ${input instanceof Request ? input.url : String(input)}`);
		return new Response(JSON.stringify({ error: { message: "send-guard test endpoint" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	};
	const crossNow = () => {
		if (cross) refusing = true;
	};
	const key: ApiKey = async () => {
		await Promise.resolve();
		crossNow();
		return JSON.stringify({ token: "send-guard-token", projectId: "send-guard-project" });
	};
	let outcome: unknown;
	try {
		const result = await send(key, fetch, crossNow);
		outcome = result && typeof result === "object" && "errorMessage" in result ? result : "settled";
	} catch (error) {
		outcome = error;
	}
	const error =
		outcome instanceof Error
			? outcome.message
			: outcome && typeof outcome === "object" && "errorMessage" in outcome
				? String(outcome.errorMessage)
				: undefined;
	return {
		posts: requests.filter(request => request.startsWith("POST")),
		held: AIError.isHeldModelCall(outcome),
		error,
	};
}

const SENDS: Array<[string, (key: ApiKey, fetch: FetchImpl, crossNow: () => void) => Promise<unknown>]> = [
	[
		"embed (openai-embeddings)",
		(key, fetch) =>
			embed(
				testModel("openai-embeddings", { kind: "embedding", maxTokens: null }),
				{ input: "a vector", encodingFormat: "float" },
				{ apiKey: key, fetch },
			),
	],
	[
		"rerank (openrouter-rerank)",
		(key, fetch) =>
			rerank(
				testModel("openrouter-rerank", { kind: "rerank", maxTokens: null }),
				{ query: "q", documents: ["a"] },
				{ apiKey: key, fetch },
			),
	],
	[
		"speech (openai-speech)",
		(key, fetch) =>
			synthesizeSpeech(testModel("openai-speech"), { text: "words", format: "mp3" }, { apiKey: key, fetch }),
	],
	[
		"speech (xai-tts)",
		(key, fetch) => synthesizeSpeech(testModel("xai-tts"), { text: "words", format: "mp3" }, { apiKey: key, fetch }),
	],
	[
		"submitVideo (openrouter-video)",
		(key, fetch) =>
			submitVideo(
				testModel("openrouter-video", { kind: "video", maxTokens: null }),
				{ prompt: "a clip" },
				{
					apiKey: key,
					fetch,
				},
			),
	],
	...(["openai-images", "openrouter-images", "google-generative-ai", "google-gemini-cli"] as const).map(
		api =>
			[
				`generateImage (${api})`,
				(key: ApiKey, fetch: FetchImpl) =>
					generateImage(testModel(api, { kind: "image" }), { prompt: "a picture" }, { apiKey: key, fetch }),
			] as [string, (key: ApiKey, fetch: FetchImpl, crossNow: () => void) => Promise<unknown>],
	),
	[
		"generateImage (factory-droid-agent)",
		// A Factory image model of the registry, and the WorkOS token its route reads, after the row's key wait.
		(key, fetch) =>
			generateImage(
				factoryModel("gpt-image-2.5-flare"),
				{ prompt: "a picture" },
				{
					apiKey: async context => {
						await (key as ApiKeyResolver)(context);
						return WORKOS_TOKEN;
					},
					fetch,
				},
			),
	],
	[
		"generateImage (openai-responses, hosted)",
		(key, fetch) =>
			generateImage(
				testModel("openai-responses", { kind: "image" }),
				{ prompt: "a picture" },
				{
					apiKey: key,
					fetch,
					carrier: testModel("openai-responses"),
				},
			),
	],
	[
		"chat with no dispatch hold (openai-completions; the guard starts refusing in the payload hook)",
		(_key, fetch, crossNow) =>
			streamSimple(
				testModel("openai-completions"),
				{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
				{
					apiKey: "send-guard-key",
					fetch,
					onPayload: async () => {
						await Promise.resolve();
						crossNow();
						return undefined;
					},
				},
			).result(),
	],
];

describe("a send reads the model-call guards in its own step", () => {
	it.each(SENDS)("%s: a guard that starts refusing while the call waits holds the send", async (_name, send) => {
		expect(await sendWhileKeyResolves(true, send)).toEqual({ posts: [], held: true, error: HELD });
	});

	it.each(SENDS)("control, %s: with the guard open, a POST goes out", async (_name, send) => {
		const sent = await sendWhileKeyResolves(false, send);
		expect(sent.held).toBe(false);
		expect(sent.posts.length).toBeGreaterThan(0);
	});
});

const UNHELD_API = "send-guard-unheld-stream";

/**
 * Runs one `stream` call through a custom API that waits, as a key or header resolution does, and then POSTs through
 * the fetch the call gave it; with `close`, a guard starts refusing during that wait. Answers how the POST ended and
 * what the caller's fetch was handed.
 */
async function streamThroughCustomApi(
	close: boolean,
	extra: Partial<StreamOptions> = {},
): Promise<{ outcome: string; posts: string[] }> {
	const posts: string[] = [];
	const recording: FetchImpl = Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			posts.push(`${init?.method ?? "GET"} ${String(input)}`);
			return new Response("{}", { status: 200 });
		},
		{ preconnect: fetch.preconnect },
	);
	const started = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const outcome = Promise.withResolvers<string>();
	registerCustomApi(UNHELD_API, (_model, _context, options) => {
		const events = new AssistantMessageEventStream();
		void (async () => {
			started.resolve();
			await waiting.promise;
			try {
				await (options?.fetch ?? recording)(PLANTED_URL, { method: "POST", body: "{}" });
				outcome.resolve("sent");
			} catch (error) {
				outcome.resolve(error instanceof ModelCallRefusedError ? "held" : `error: ${String(error)}`);
			}
		})();
		return events;
	});
	const context: Context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };
	void stream(testModel(UNHELD_API as Api), context, { fetch: recording, ...extra } as StreamOptions);
	await started.promise;
	if (close) removeGuard = addModelCallGuard({ refuse: () => HELD });
	waiting.resolve();
	return { outcome: await outcome.promise, posts };
}

// `withTransportFetch` is the only read in front of the provider for a stream call that passes no `beforeDispatch`
// and no `wrapTransport`; the census takes it by name, and these rows hold what it does.
describe("a stream call with no hold and no transport wrapper reads the guards in the step of its POST", () => {
	afterEach(() => clearCustomApis());

	it("a guard that starts refusing while the call waits holds its POST", async () => {
		expect(await streamThroughCustomApi(true)).toEqual({ outcome: "held", posts: [] });
	});

	it("control: with no guard, the POST goes out", async () => {
		expect(await streamThroughCustomApi(false)).toEqual({ outcome: "sent", posts: [`POST ${PLANTED_URL}`] });
	});

	it("control: a held call (a no-op beforeDispatch) is held by a guard that closed while it waited", async () => {
		const hold = Object.assign(() => {}, {});
		expect(await streamThroughCustomApi(true, { beforeDispatch: hold } as Partial<StreamOptions>)).toEqual({
			outcome: "held",
			posts: [],
		});
	});
});

describe("a provider retry never sends a held request", () => {
	// The replay-safe stream retry decides from the failed reply's text and status; a hold whose reason reads as a
	// transient failure ("Provider is overloaded") is still the hold's. The control's reason reads as no failure at all.
	for (const reason of ["Held by the test guard", "Provider is overloaded"]) {
		it(`a POST held after the payload hook ends the call held, with no retry wait and no POST: ${reason}`, async () => {
			let payloads = 0;
			let retryWaits = 0;
			let posts = 0;
			let closed = false;
			removeGuard = addModelCallGuard({ refuse: () => (closed ? reason : undefined) });
			const model = testModel("openai-completions");
			const message = await guardModelCall(model, () =>
				streamOpenAICompletions(
					model as Model<"openai-completions">,
					{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
					{
						apiKey: "send-guard-key",
						onPayload: async () => {
							if (++payloads === 1) closed = true;
							return undefined;
						},
						// A retry would wait here, and the guard reopens: a retry's POST would go out.
						providerRetryWait: async () => {
							retryWaits++;
							closed = false;
						},
						fetch: async () => {
							posts++;
							return Response.json({ error: { message: "send-guard test endpoint" } }, { status: 400 });
						},
					},
				),
			).result();
			expect({
				payloads,
				retryWaits,
				posts,
				held: message.heldByModelCallGuard,
				reason: message.errorMessage,
			}).toEqual({
				payloads: 1,
				retryWaits: 0,
				posts: 0,
				held: true,
				reason,
			});
		});
	}
});

// `fetch` sends a `post` as a POST: a request-style send whose method is spelled in lower case reads the guards in its
// send step like an upper-case one.
describe("guardedFetch with a lowercase post", () => {
	for (const held of [false, true]) {
		it(held ? "a send a guard holds is not made" : "control: the send goes out when no guard holds it", async () => {
			const model = testModel("openai-completions");
			const sent = wire();
			removeGuard = addModelCallGuard({
				refuse: candidate => (held && candidate.id === model.id ? HELD : undefined),
			});
			const pending = guardedFetch(model, sent.fetch)("https://send-guard.invalid/v1/chat/completions", {
				method: "post",
			});
			if (held) await expect(pending).rejects.toBeInstanceOf(ModelCallRefusedError);
			else expect((await pending).ok).toBe(true);
			expect(sent.methods).toEqual(held ? [] : ["POST"]);
		});
	}
});
