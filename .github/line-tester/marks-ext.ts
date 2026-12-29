// An omp extension for the test of the fork marks (INFRA-8609).
//
// `/lt-pos <file> place|no` writes the leaf, its place in the tree (what the status line's tree segment reads), the
// entries appended since the last call and what they cost. Whether the command's own text lands as an entry is not
// assumed: it would stand in the next call's `added`, and the probe prints that.
//
// `/lt-go <entry>` moves the leaf as the `/tree` selector does, for the run in a real terminal.
// `/lt-branch <file> <entry> <n>` appends n user messages under <entry> while the leaf stays where it is, with
// `appendMessageToBranch`. omp calls that for a bash run and for an answered `ask`; here it carries a user message.
//
// The session manager an extension sees is typed read-only, and `getTreePosition`, `appendMessage` and
// `appendMessageToBranch` are not in that type, so the object is read through one named cast with this reason. When a
// member is missing at runtime, the file says UNKNOWN rather than nothing.
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { SessionEntryIndex } from "@oh-my-pi/pi-coding-agent/session/session-manager";

interface Entry {
	id: string;
	type: string;
	message?: { role: string };
}

interface Manager {
	getTreePosition?: () => unknown;
	getLeafId: () => string | null;
	getEntries: () => Entry[];
	appendMessage?: (...args: unknown[]) => unknown;
	appendMessageToBranch?: (message: unknown, parentId: string | null, options?: unknown) => string;
}

let index: [string, number][] = [];
let append: [string, number][] = [];
let before: number | undefined;
let wrapped = false;
const ms = (began: number) => Number((performance.now() - began).toFixed(3));
// Unchecked: the extension context's type hides the members above; each use checks the member at runtime.
const asManager = (ctx: ExtensionContext): Manager => ctx.sessionManager as unknown as Manager;

const proto = SessionEntryIndex.prototype as unknown as { insert: (entry: Entry, ...rest: unknown[]) => unknown };
const insert = proto.insert;
proto.insert = function (this: unknown, entry: Entry, ...rest: unknown[]) {
	const began = performance.now();
	const result = insert.call(this, entry, ...rest);
	index.push([entry.message?.role ?? entry.type, ms(began)]);
	return result;
};

/** Times `appendMessage` where the session manager's class defines it. */
function wrap(manager: Manager): void {
	wrapped = true;
	let owner: object | null = manager;
	while (owner && !Object.hasOwn(owner, "appendMessage")) owner = Object.getPrototypeOf(owner) as object | null;
	if (!owner) return;
	const target = owner as Manager;
	const original = target.appendMessage;
	if (!original) return;
	target.appendMessage = function (this: unknown, message: unknown, ...rest: unknown[]) {
		const began = performance.now();
		const result = original.call(this, message, ...rest);
		const role = message && typeof message === "object" && "role" in message ? String(message.role) : "?";
		append.push([role, ms(began)]);
		return result;
	};
}

function place(manager: Manager): unknown {
	return typeof manager.getTreePosition === "function" ? (manager.getTreePosition() ?? null) : "UNKNOWN: no getTreePosition";
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("lt-pos", {
		description: "Write the leaf's place in the session tree and what the appends since the last call cost",
		handler: async (args, ctx) => {
			const [file, ask] = args.trim().split(/\s+/);
			const manager = asManager(ctx);
			if (!wrapped) wrap(manager);
			const entries = manager.getEntries();
			const out = {
				read: typeof manager.getTreePosition === "function" ? "ok" : "UNKNOWN: the session manager has no getTreePosition",
				place: ask === "place" ? place(manager) : "not asked",
				leaf: manager.getLeafId(),
				entries: entries.length,
				added: before === undefined ? [] : entries.slice(before).map(x => ({ id: x.id, kind: x.message?.role ?? x.type })),
				cost: { inserts: index.length, index, append },
			};
			before = entries.length;
			index = [];
			append = [];
			fs.writeFileSync(`${file}.part`, JSON.stringify(out));
			fs.renameSync(`${file}.part`, file);
		},
	});

	pi.registerCommand("lt-go", {
		description: "Move the leaf to an entry, as the /tree selector does",
		handler: async (args, ctx) => {
			await ctx.navigateTree(args.trim());
		},
	});

	pi.registerCommand("lt-branch", {
		description: "Append user messages under an entry while the leaf stays where it is",
		handler: async (args, ctx) => {
			const [file, parent, howMany] = args.trim().split(/\s+/);
			const manager = asManager(ctx);
			const times: number[] = [];
			const leaf = manager.getLeafId();
			let error = "";
			if (typeof manager.appendMessageToBranch !== "function") error = "UNKNOWN: the session manager has no appendMessageToBranch";
			else {
				for (let i = 0; i < Number(howMany); i++) {
					const began = performance.now();
					manager.appendMessageToBranch({ role: "user", content: [{ type: "text", text: `beside the branch ${i}` }], timestamp: Date.now() }, parent);
					times.push(ms(began));
				}
			}
			const out = { read: error || "ok", parent, times, leaf, left: manager.getLeafId(), place: place(manager) };
			fs.writeFileSync(`${file}.part`, JSON.stringify(out));
			fs.renameSync(`${file}.part`, file);
		},
	});
}
