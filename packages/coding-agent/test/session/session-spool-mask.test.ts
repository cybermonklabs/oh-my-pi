/**
 * With session store masking on, the line a manager hands to the session storage thread's spool
 * (`SessionManager.#spoolEntry` -> `SessionWriterHandle.accept`) must hold what the line it writes to the store
 * holds. The spool's copy is what a takeover writes when the worker dies before its own append lands
 * (`session/storage-thread-spool.ts` `settle`), so an unmasked copy puts the held value in the store in clear text.
 *
 * Control (first assertion of each case): the store's own line is masked, which shows the mask is on in this run.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionWriterEntry,
	type SessionWriterHandle,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const VALUE = "zq9-synthetic-service-4821";
const NOW = 1_700_000_000_000;

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-20250514",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		stopReason: "stop",
		timestamp: NOW,
	};
}

/** A writer handle whose every accept calls `accept`, as a subagent worker's client of the storage thread issues one. */
function handle(
	accept: (entries: readonly SessionWriterEntry[], head: string | undefined) => boolean,
): SessionWriterHandle {
	return { id: "handle", accept: (_path, entries, head) => accept(entries, head), detach: () => {} };
}

/** A manager on a store that spools every entry, as a subagent worker's client of the storage thread does. */
async function spoolRun(): Promise<{ stored: string; spooled: string[]; prefix: string[] }> {
	const tmp = TempDir.createSync("@omp-spool-mask-");
	try {
		const cwd = tmp.join("project");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(tmp.join("agent"), { recursive: true });
		const mask = new storeMask.SessionStoreMasker({
			env: () => ({ SERVICE_API_KEY: VALUE }),
			agentDir: tmp.join("agent"),
		}).snapshot(cwd);
		const spy = spyOn(SessionManager.prototype, "storeMask").mockReturnValue(mask);
		try {
			const spooled: string[] = [];
			const prefix: string[] = [];
			// The worker's client of the storage thread offers this member; a manager that sees it spools every entry.
			const storage: SessionStorage = Object.assign(new FileSessionStorage(), {
				attachWriter: () =>
					handle((entries, head) => {
						for (const entry of entries) spooled.push(entry.line);
						if (head !== undefined) prefix.push(head);
						return true;
					}),
			});

			const manager = SessionManager.create(cwd, tmp.join("sessions"), storage);
			manager.appendMessage({ role: "user", content: [{ type: "text", text: `go ${VALUE}` }], timestamp: NOW });
			manager.appendMessage(assistant(`before ${VALUE} after`));
			await manager.flush();
			await storage.drain();

			const file = manager.getSessionFile();
			expect(file).toBeDefined();
			const stored = await Bun.file(String(file)).text();
			await manager.close();
			return { stored, spooled, prefix };
		} finally {
			spy.mockRestore();
		}
	} finally {
		await tmp.remove();
	}
}

it("hands the storage thread's spool the masked line, as it writes to the store", async () => {
	const { stored, spooled, prefix } = await spoolRun();
	// Control: the mask is on in this run, so the store's own copy does not hold the value.
	expect({ where: "stored", holdsValue: stored.includes(VALUE) }).toEqual({ where: "stored", holdsValue: false });
	// The instrument saw something: entries reached the spool.
	expect(spooled.length).toBeGreaterThan(0);
	// The spool's copy, which a takeover writes, must not hold the value either.
	expect({
		where: "spooled",
		lines: spooled.length > 0,
		holdsValue: spooled.some(line => line.includes(VALUE)),
	}).toEqual({ where: "spooled", lines: true, holdsValue: false });
	// The prefix a takeover writes before them is masked too.
	expect({
		where: "prefix",
		lines: prefix.length > 0,
		holdsValue: prefix.some(line => line.includes(VALUE)),
	}).toEqual({ where: "prefix", lines: true, holdsValue: false });
}, 60_000);

it("spools the bytes the store write wrote, line for line", async () => {
	const { stored, spooled, prefix } = await spoolRun();
	// Every spooled line is a line of the stored transcript: the takeover writes the same bytes.
	const storedLines = new Set(stored.split("\n").filter(line => line.length > 0));
	const missing = spooled.filter(line => !storedLines.has(line.replace(/\n$/, "")));
	expect({ spooled: spooled.length, missing }).toEqual({ spooled: spooled.length, missing: [] });
	const prefixMissing = prefix
		.flatMap(head => head.split("\n").filter(line => line.length > 0))
		.filter(line => !storedLines.has(line));
	expect({ prefix: prefix.length, missing: prefixMissing }).toEqual({ prefix: prefix.length, missing: [] });
}, 60_000);

// The thread's receipt: a spool that refuses an entry because another client dropped its session holds nothing of the
// call. Before the fix the manager took the call as accepted, so nothing said the entry is kept by no stored session,
// and the next entry went without the title slot and header the thread then lacks. Control: the accepted call sends
// the prefix once.
it("tells its observers when the thread refuses a spooled entry, and sends the prefix again after the refusal", async () => {
	const tmp = TempDir.createSync("@omp-spool-receipt-");
	try {
		const heads: Array<string | undefined> = [];
		let accept = true;
		const storage: SessionStorage = Object.assign(new FileSessionStorage(), {
			attachWriter: () =>
				handle((_entries, head) => {
					heads.push(head === undefined ? undefined : "prefix");
					return accept;
				}),
		});
		const manager = SessionManager.create(tmp.join("project"), tmp.join("sessions"), storage);
		const errors: string[] = [];
		const unsubscribe = manager.onPersistenceError(error => errors.push(error.message));
		try {
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "first" }], timestamp: NOW });
			manager.appendMessage(assistant("accepted"));
			accept = false;
			manager.appendMessage(assistant("refused"));
			accept = true;
			manager.appendMessage(assistant("after"));
			await manager.flush();
			const file = String(manager.getSessionFile());
			expect({
				heads: heads.slice(-3),
				told: errors.filter(message => message.includes(`The session store dropped ${file}`)).length,
			}).toEqual({ heads: [undefined, undefined, "prefix"], told: 1 });
		} finally {
			unsubscribe();
			await manager.close();
		}
	} finally {
		await tmp.remove();
	}
}, 60_000);
