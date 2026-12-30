import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";
import ts from "typescript";

assert.equal(ts.version, "5.9.3", "Use the pinned TypeScript 5.9.3 JavaScript compiler API");
export const sourceRoots = ["packages/coding-agent/src", "packages/tui/src"];

const collectionWords =
	/(?:listeners?|watchers?|observers?|subscribers?|callbacks?|handlers?|hooks?|fallbacks?|stages|cleanups?|teardowns?|unsubscribers?|middlewares?|providers?|presenters?|filters?|resolvers?|consumers?)/i;
const invokeWords =
	/^(?:call|apply|run|invoke|emit|dispatch|notify|publish|handle|send|on[A-Z]\w*|unsubscribe|dispose|close|abort|execute|process)$/;
const iteration = new Set([
	"forEach",
	"map",
	"flatMap",
	"reduce",
	"reduceRight",
	"some",
	"every",
	"find",
	"findLast",
	"filter",
]);
const joins = new Set(["all", "allSettled", "any", "race"]);
const copies = new Set([
	"from",
	"slice",
	"concat",
	"values",
	"keys",
	"entries",
	"get",
	"filter",
	"toArray",
	"sort",
	"reverse",
	"toSorted",
	"toReversed",
]);
const nonDispatch = new Set([
	"add",
	"set",
	"get",
	"has",
	"delete",
	"clear",
	"push",
	"pop",
	"shift",
	"splice",
	"sort",
	"slice",
	"includes",
	"keys",
	"values",
	"entries",
]);

function filesUnder(root, directory) {
	return fs
		.readdirSync(path.join(root, directory), { withFileTypes: true })
		.sort((a, b) => a.name.localeCompare(b.name))
		.flatMap(entry => {
			const file = path.posix.join(directory, entry.name);
			if (entry.isDirectory()) return filesUnder(root, file);
			return entry.isFile() && /(?<!\.d)\.tsx?$/.test(entry.name) ? [file] : [];
		});
}

export async function collect(root) {
	const sources = new Map();
	for (const directory of sourceRoots) {
		if (!fs.statSync(path.join(root, directory), { throwIfNoEntry: false })?.isDirectory()) {
			throw new Error(`source root unavailable: ${directory} (under ${root})`);
		}
		const files = filesUnder(root, directory);
		assert(files.length, `no TypeScript sources in ${directory} (under ${root})`);
		for (const file of files) sources.set(file, fs.readFileSync(path.join(root, file), "utf8"));
	}
	// Keep each top-level source directory in one program so its imported declarations stay visible.
	const groups = new Map();
	const order = new Map();
	for (const entry of sources) {
		const file = entry[0].split(path.sep).join("/");
		const directory = file
			.split("/")
			.slice(0, Math.min(4, file.split("/").length - 1))
			.join("/");
		const group = groups.get(directory) ?? { entries: [], size: 0 };
		group.entries.push(entry);
		group.size += entry[1].length;
		groups.set(directory, group);
		order.set(file, order.size);
	}
	const partitions = Array.from({ length: 4 }, () => ({ groups: [], size: 0 }));
	for (const group of [...groups.values()].sort((a, b) => b.size - a.size)) {
		const partition = partitions.reduce((smallest, next) => (next.size < smallest.size ? next : smallest));
		partition.groups.push(group.entries);
		partition.size += group.size;
	}
	const results = [];
	for (const partition of partitions) {
		if (!partition.groups.length) continue;
		const worker = new Worker(new URL(import.meta.url), { workerData: partition.groups });
		results.push(
			new Promise((resolve, reject) => {
				worker.once("message", resolve);
				worker.once("error", reject);
				worker.once("exit", status =>
					reject(new Error(`listener census worker exited before returning an inventory (${status})`)),
				);
			}),
		);
	}
	const batches = await Promise.all(results);
	const stats = batches[0].stats;
	for (const batch of batches.slice(1)) for (const key of Object.keys(stats)) stats[key] += batch.stats[key];
	const sites = batches.flatMap(batch => batch.sites);
	sites.sort((a, b) => order.get(a.file) - order.get(b.file));
	return { stats, sites };
}

export function scanSources(sources) {
	return scanPrograms([sources]);
}

function scanPrograms(programs) {
	const sites = [];
	const stats = { files: 0, loops: 0, iterations: 0, joins: 0, delegationSites: 0 };
	for (const sources of programs) scanBatch(sources, sites, stats);
	const occurrences = new Map();
	for (const site of sites) {
		const key = `${site.file} :: ${site.owner} :: ${site.collection}`;
		const group = occurrences.get(normalizeId(key)) ?? new Map();
		const previous = group.get(site.fingerprint);
		if (previous)
			throw new Error(`${site.file}:${site.line}: ambiguous candidates: ${key} (also at line ${previous.line})`);
		group.set(site.fingerprint, site);
		occurrences.set(normalizeId(key), group);
		site.id = group.size === 1 ? key : `${key} #${group.size}`;
	}
	return { stats, sites };
}

function scanBatch(sources, sites, stats) {
	const options = { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.Latest };
	const host = ts.createCompilerHost(options);
	host.getSourceFile = (file, languageVersion) => {
		const text = sources.get(file);
		return text === undefined ? undefined : ts.createSourceFile(file, text, languageVersion, true);
	};
	const program = ts.createProgram([...sources.keys()], options, host);
	const checker = program.getTypeChecker();
	for (const file of sources.keys()) {
		const source = program.getSourceFile(file);
		assert(source, `source unavailable: ${file}`);
		assert(
			!source.parseDiagnostics.length,
			`could not parse ${file}: ${ts.flattenDiagnosticMessageText(source.parseDiagnostics[0]?.messageText ?? "", " ")}`,
		);
		stats.files++;
		scanFile(source, checker, file.split(path.sep).join("/"), sites, stats);
	}
}

export function normalizeId(id) {
	const lexer = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, id);
	const tokens = [];
	for (let kind = lexer.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = lexer.scan()) {
		tokens.push(lexer.getTokenText());
	}
	return JSON.stringify(tokens);
}

function scanFile(source, checker, file, sites, stats) {
	const text = node => node.getText(source).replace(/\s+/g, " ");
	const symbols = new WeakMap();
	function symbol(node) {
		if (!symbols.has(node)) symbols.set(node, checker.getSymbolAtLocation(node));
		return symbols.get(node);
	}
	const declarations = node => symbol(node)?.declarations ?? [];
	const location = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
	const member = expr => (ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined);
	const isFunction = node => ts.isFunctionLike(node) || ts.isClassLike(node);
	const helperNames = new Set();
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			statement.moduleSpecifier.text !== "@oh-my-pi/pi-utils/listener-failures"
		)
			continue;
		const named = statement.importClause?.namedBindings;
		if (!named || !ts.isNamedImports(named)) continue;
		for (const decl of named.elements)
			if ((decl.propertyName ?? decl.name).text === "notifyObservers") helperNames.add(decl.name.text);
	}
	const knownDispatch = name =>
		Boolean(
			name &&
			(invokeWords.test(name) ||
				/^#?(?:notify|dispatch|publish|broadcast|emit)[A-Z]/.test(name) ||
				/(?:Handler|Listeners|Observers|Callback|Fallback|Watcher|Subscriber)s?(?:WithTimeout)?$/.test(name)),
		);

	function explore(node, visit, withinFunctions = false) {
		if (!node) return;
		visit(node);
		if (withinFunctions || !isFunction(node)) ts.forEachChild(node, child => explore(child, visit, withinFunctions));
	}

	function bindings(name, items) {
		if (ts.isIdentifier(name)) {
			const item = symbol(name);
			if (item) items.add(item);
		} else if (ts.isBindingPattern(name)) {
			for (const element of name.elements) if (ts.isBindingElement(element)) bindings(element.name, items);
		}
	}

	function depends(node, items, seen = new Set()) {
		if (!node) return false;
		if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
			const item = symbol(node);
			if (!item || seen.has(item)) return false;
			if (items.has(item)) return true;
			seen.add(item);
			for (const decl of item.declarations ?? []) {
				if (
					(ts.isVariableDeclaration(decl) || ts.isBindingElement(decl)) &&
					decl.initializer &&
					depends(decl.initializer, items, seen)
				)
					return true;
			}
			return false;
		}
		if (isFunction(node)) return false;
		return Boolean(ts.forEachChild(node, child => depends(child, items, seen) || undefined));
	}

	function origins(node, seen = new Set()) {
		if (!node) return [];
		if (ts.isIdentifier(node)) {
			const item = symbol(node);
			if (item && !seen.has(item)) {
				seen.add(item);
				for (const decl of item.declarations ?? []) {
					if (ts.isVariableDeclaration(decl) && decl.initializer && decl.getSourceFile() === source) {
						return [node, ...origins(decl.initializer, seen)];
					}
				}
			}
		}
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			copies.has(node.expression.name.text)
		) {
			return [
				node,
				...origins(node.expression.expression, seen),
				...node.arguments.flatMap(arg => origins(arg, seen)),
			];
		}
		if (ts.isArrayLiteralExpression(node)) {
			return [
				node,
				...node.elements.flatMap(value => origins(ts.isSpreadElement(value) ? value.expression : value, seen)),
			];
		}
		return [node];
	}

	function callbackCollection(expr) {
		if (!expr) return false;
		if (origins(expr).some(value => collectionWords.test(text(value)))) return true;
		const named = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
		return declarations(named).some(decl => {
			const type = decl.type?.getText(source) ?? "";
			const init = decl.initializer;
			const argumentsText =
				init?.getSourceFile() === source ? init.typeArguments?.map(arg => text(arg)).join(" ") : "";
			return /=>|(?:Listener|Observer|Handler|Subscriber|Callback|Hook)\b/.test(`${type} ${argumentsText}`);
		});
	}

	function calleeIsCallback(callee, items, likely) {
		if (ts.isIdentifier(callee)) return depends(callee, items);
		if (ts.isElementAccessExpression(callee)) return depends(callee, items);
		if (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee) || ts.isAsExpression(callee)) {
			return calleeIsCallback(callee.expression, items, likely);
		}
		if (!ts.isPropertyAccessExpression(callee) || !depends(callee.expression, items)) return false;
		return (likely && !nonDispatch.has(callee.name.text)) || knownDispatch(callee.name.text);
	}

	function callsIn(body, items, collection, depth = 0) {
		if (!items.size) return [];
		const invocations = [];
		const likely = callbackCollection(collection);
		explore(body, node => {
			if (!ts.isCallExpression(node)) return;
			const callee = node.expression;
			if (calleeIsCallback(callee, items, likely)) {
				invocations.push({ node, delegated: false });
				return;
			}
			const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.text;
			const wrapsCall =
				/^(?:#?run(?:Scoped)?|with[A-Z]\w*|then|catch|finally|queueMicrotask|setImmediate|setTimeout)$/.test(
					method,
				);
			if (wrapsCall && depth < 2) {
				const inner = node.arguments.flatMap(arg =>
					ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)
						? callsIn(arg.body, items, collection, depth + 1)
						: [],
				);
				if (inner.length) {
					invocations.push({ node, delegated: true });
					return;
				}
			}
			const positions = node.arguments.flatMap((arg, index) => (depends(arg, items) ? [index] : []));
			if (!positions.length) return;
			const called = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
			if (knownDispatch(called.text)) {
				if (likely || /(?:Handler|Listener|Callback|Observer|Fallback|Subscriber)/.test(called.text)) {
					invocations.push({ node, delegated: true });
					return;
				}
			}
			if (depth >= 2) return;
			for (const decl of declarations(called)) {
				const fn = ts.isVariableDeclaration(decl) ? decl.initializer : decl;
				if (!fn || !ts.isFunctionLike(fn) || fn.getSourceFile() !== source || !fn.body) continue;
				const formals = new Set();
				for (const position of positions)
					if (fn.parameters[position]) bindings(fn.parameters[position].name, formals);
				const inner = callsIn(fn.body, formals, collection, depth + 1);
				if (inner.length) {
					invocations.push({
						node,
						delegated: true,
						through: inner.flatMap(call => [tokens(call.node), ...(call.through ?? [])]),
					});
					break;
				}
			}
		});
		return invocations;
	}

	function enclosing(node) {
		const names = [];
		for (let at = node.parent; at && at !== source; at = at.parent) {
			if (ts.isFunctionDeclaration(at) || ts.isClassLike(at) || ts.isMethodDeclaration(at) || ts.isAccessor(at)) {
				if (at.name) names.unshift(text(at.name));
			} else if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
				if (ts.isVariableDeclaration(at.parent) || ts.isPropertyDeclaration(at.parent))
					names.unshift(text(at.parent.name));
			}
		}
		return names.join(".") || "<module>";
	}

	function tokens(node) {
		if (ts.isJSDoc(node) || node.kind === ts.SyntaxKind.EndOfFileToken) return [];
		const children = node.getChildren(source);
		return children.length ? children.flatMap(tokens) : [node.getText(source)];
	}

	function context(node) {
		const parts = [];
		for (let child = node, at = node.parent; at && at !== source; child = at, at = at.parent) {
			if (ts.isIfStatement(at)) parts.push([at.thenStatement === child ? "then" : "else", tokens(at.expression)]);
			if (ts.isCaseClause(at)) parts.push(["case", tokens(at.expression)]);
			if (ts.isDefaultClause(at)) parts.push(["default"]);
			if (ts.isTryStatement(at))
				parts.push([at.tryBlock === child ? "try" : at.catchClause === child ? "catch" : "finally"]);
			if (isFunction(at)) {
				if (ts.isCallExpression(at.parent)) {
					parts.push(["callback", tokens(at.parent.expression), at.parent.arguments.indexOf(at)]);
				}
				break;
			}
		}
		return parts;
	}

	function add(node, shape, collection, calls, details = "", helper, quiet = false) {
		const line = location(node);
		const nodes = origins(collection);
		const value = nodes.map(text);
		const family = value[0] || details;
		const related = [...new Set(calls.map(({ node: call }) => `${location(call)}: ${text(call).slice(0, 190)}`))];
		const exceptions = new Set();
		for (const { node: call } of calls) {
			for (let at = call.parent; at && at !== source; at = at.parent) {
				if (ts.isTryStatement(at) && at.catchClause && call.pos >= at.tryBlock.pos && call.end <= at.tryBlock.end) {
					exceptions.add(`${location(at.catchClause)}: ${text(at.catchClause).slice(0, 340)}`);
					break;
				}
				if (isFunction(at) && at !== node) break;
			}
		}
		const invocation = calls.flatMap(call => [tokens(call.node), ...(call.through ?? [])]);
		const fingerprint = createHash("sha256")
			.update(
				JSON.stringify([
					shape,
					collection ? tokens(collection) : details,
					nodes.slice(1).map(tokens),
					tokens(node),
					invocation,
					context(node),
					calls.map(call => context(call.node)),
					helper,
					quiet,
				]),
			)
			.digest("hex");
		sites.push({
			file,
			line,
			collection: family,
			aliases: value.slice(1, 7),
			owner: enclosing(node),
			shape,
			calls: related,
			catches: [...exceptions],
			details,
			source: text(node).slice(0, 410),
			fingerprint,
			helper,
			quiet,
		});
	}

	function highOrder(node, joinShape, joinNode) {
		if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
		const method = node.expression.name.text;
		if (!iteration.has(method) || (joinShape && method !== "map" && method !== "flatMap")) return;
		stats.iterations++;
		const collection = node.expression.expression;
		const callback = node.arguments[0];
		if (!callback) return;
		let calls = [];
		if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
			const args = new Set();
			if (callback.parameters[0]) bindings(callback.parameters[0].name, args);
			if ((method === "reduce" || method === "reduceRight") && callback.parameters[1])
				bindings(callback.parameters[1].name, args);
			calls = callsIn(callback.body, args, collection);
		} else if (callbackCollection(collection)) {
			calls = [{ node: callback, delegated: true }];
		}
		if (!calls.length) return;
		add(joinNode ?? node, joinShape ?? method, collection, calls);
	}

	const joined = new Map();
	const joinedCollections = new Map();
	function mapInputs(node, seen = new Set()) {
		if (ts.isCallExpression(node) && ["map", "flatMap"].includes(member(node.expression))) return [node];
		if (ts.isArrayLiteralExpression(node)) {
			return node.elements.flatMap(element =>
				mapInputs(ts.isSpreadElement(element) ? element.expression : element, seen),
			);
		}
		if (ts.isIdentifier(node) && !seen.has(node.text)) {
			seen.add(node.text);
			return declarations(node).flatMap(decl =>
				ts.isVariableDeclaration(decl) && decl.initializer ? mapInputs(decl.initializer, seen) : [],
			);
		}
		return [];
	}
	explore(
		source,
		node => {
			if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
			const { expression: receiver, name } = node.expression;
			if (!ts.isIdentifier(receiver) || receiver.text !== "Promise" || !joins.has(name.text)) return;
			stats.joins++;
			for (const input of node.arguments.flatMap(value => mapInputs(value))) joined.set(input, node);
			for (const input of node.arguments) {
				if (ts.isIdentifier(input) && symbol(input)) {
					joinedCollections.set(symbol(input), node);
				}
			}
		},
		true,
	);
	const deferredDelegates = [];
	function usesExternalEmitter(receiver) {
		if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
			for (let at = receiver.parent; at && at !== source; at = at.parent) {
				if (ts.isClassLike(at)) {
					return (at.heritageClauses ?? []).some(clause =>
						clause.types.some(type => /(?:^|\.)EventEmitter$/.test(text(type.expression))),
					);
				}
			}
		}
		return declarations(ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver).some(
			decl =>
				decl.initializer &&
				ts.isNewExpression(decl.initializer) &&
				/(?:^|\.)EventEmitter$/.test(text(decl.initializer.expression)),
		);
	}
	function isObserverHelper(callee) {
		if (!ts.isIdentifier(callee) || !helperNames.has(callee.text)) return false;
		return declarations(callee).some(
			decl =>
				ts.isImportSpecifier(decl) &&
				(decl.propertyName ?? decl.name).text === "notifyObservers" &&
				decl.parent.parent.parent.moduleSpecifier.text === "@oh-my-pi/pi-utils/listener-failures",
		);
	}

	function visit(node) {
		if (
			ts.isForOfStatement(node) ||
			ts.isForInStatement(node) ||
			ts.isForStatement(node) ||
			ts.isWhileStatement(node) ||
			ts.isDoStatement(node)
		) {
			stats.loops++;
			const vars = new Set();
			if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
				for (const decl of node.initializer.declarations) bindings(decl.name, vars);
			} else if (node.initializer && ts.isIdentifier(node.initializer)) bindings(node.initializer, vars);
			const collection =
				ts.isForOfStatement(node) || ts.isForInStatement(node)
					? node.expression
					: (node.condition ?? node.expression);
			if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
				explore(node.statement, inner => {
					if (
						ts.isVariableDeclaration(inner) &&
						inner.initializer &&
						/\.(?:shift|pop|next)\(/.test(text(inner.initializer))
					)
						bindings(inner.name, vars);
				});
			}
			const calls = callsIn(node.statement, vars, collection);
			if (calls.length) {
				const joinedCall = calls.find(({ node: call }) => {
					const parent = call.parent;
					return (
						ts.isCallExpression(parent) &&
						ts.isPropertyAccessExpression(parent.expression) &&
						parent.expression.name.text === "push" &&
						joinedCollections.has(symbol(parent.expression.expression))
					);
				})?.node.parent;
				const awaited = calls.some(call => ts.isAwaitExpression(call.node.parent));
				const shape = joinedCall
					? "promise join"
					: calls.every(call => call.delegated)
						? "delegated"
						: awaited
							? "serial await"
							: "sync loop";
				add(node, shape, collection, calls);
			}
		} else if (ts.isCallExpression(node) && node.arguments.length && isObserverHelper(node.expression)) {
			stats.delegationSites++;
			add(
				node,
				"delegated",
				node.arguments[0],
				[{ node }],
				"",
				"notifyObservers",
				node.arguments[2]?.kind === ts.SyntaxKind.NullKeyword,
			);
		} else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const what = node.expression.name.text;
			const receiver = node.expression.expression;
			const join = joined.get(node);
			highOrder(node, join && "promise join", join);
			if (ts.isIdentifier(receiver) && receiver.text === "Promise" && joins.has(what)) {
				for (const argument of node.arguments) {
					if (
						/Registrations|HandlerPromises|ListenerPromises|ObserverPromises/.test(
							origins(argument).map(text).join(" "),
						)
					) {
						add(node, "promise join", argument, [], "Settles previously started registered callbacks.");
					}
				}
			}
			const stdinAdapter = what === "#notifyInputObservers" && receiver.kind === ts.SyntaxKind.ThisKeyword;
			if ((what === "emit" || stdinAdapter) && usesExternalEmitter(receiver)) {
				stats.delegationSites++;
				add(
					node,
					"delegated",
					undefined,
					[{ node }],
					`EventEmitter ${node.arguments[0] ? text(node.arguments[0]) : "(dynamic event)"}`,
					stdinAdapter ? what : undefined,
				);
			} else if (
				what === "dispatchEvent" ||
				(what === "emit" && /(?:emitter|bus|channel|events)$/i.test(text(receiver)))
			) {
				deferredDelegates.push([node, receiver]);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	const byOwner = new Map();
	for (const [call, receiver] of deferredDelegates) {
		const owner = enclosing(call);
		const entries = byOwner.get(owner) ?? [];
		entries.push([call, receiver]);
		byOwner.set(owner, entries);
	}
	for (const [owner, entries] of byOwner) {
		if (entries.length < 2 && !/(?:emit|notify|dispatch|publish|fanOut)/i.test(owner)) continue;
		stats.delegationSites++;
		add(
			entries[0][0],
			"delegated",
			undefined,
			entries.map(([node]) => ({ node })),
			[...new Set(entries.map(([, receiver]) => text(receiver)))].join(", "),
		);
	}
}

if (!isMainThread) parentPort.postMessage(scanPrograms(workerData.map(entries => new Map(entries))));
