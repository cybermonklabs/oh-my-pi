// An omp extension for the test of 84e6630aa6e0: `/lt-pos <out.json>` writes what the status line's tree segment reads
// and what the index cost since the last call. `getTreePosition` is not in the readonly type the extension context
// declares, so it is read off the object at runtime; when it is not there the file says UNKNOWN and the probe reports
// that, rather than an empty position. The same for the index: when no insert was counted, the figures say UNKNOWN,
// because then this extension holds another copy of the module than the session does.
import * as fs from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { SessionEntryIndex } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const costs: number[] = [];
let patched = "UNKNOWN: no insert was counted";
const index = SessionEntryIndex as unknown as { prototype?: { insert?: (...a: unknown[]) => unknown } };
const insert = index.prototype?.insert;
if (typeof insert === "function" && index.prototype) {
	index.prototype.insert = function (this: unknown, ...args: unknown[]) {
		const began = performance.now();
		try {
			return insert.apply(this, args);
		} finally {
			costs.push(performance.now() - began);
			patched = "counted";
		}
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("lt-pos", {
		description: "Write the leaf's place in the session tree and the cost of the inserts since the last call",
		handler: async (args, ctx) => {
			const manager = ctx.sessionManager as unknown as {
				getTreePosition?: () => { branch?: { index: number; count: number }; ahead: number } | undefined;
				getLeafId?: () => string | null;
				getEntries?: () => unknown[];
			};
			const had = costs.splice(0, costs.length);
			const out = {
				read: typeof manager.getTreePosition === "function" ? "getTreePosition" : "UNKNOWN: the session manager has no getTreePosition",
				position: typeof manager.getTreePosition === "function" ? (manager.getTreePosition() ?? null) : null,
				leaf: manager.getLeafId?.() ?? null,
				entries: manager.getEntries?.().length ?? null,
				index: patched === "counted" ? { inserts: had.length, "most ms": Number(Math.max(0, ...had).toFixed(3)), "all ms": Number(had.reduce((a, b) => a + b, 0).toFixed(3)) } : patched,
			};
			fs.writeFileSync(args.trim(), JSON.stringify(out));
		},
	});
}
