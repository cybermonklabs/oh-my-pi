import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { liveAfterGc } from "../helpers/gc";
import { makeAssistantMessage } from "./helpers";

// Firecrawl `SearchData` carries a non-enumerable `data` getter that throws; JSON.stringify never reads it and neither may persistence.
it("persists tool result details with a throwing hidden getter, and every later entry", async () => {
	const details = { web: [{ url: "https://example.com", title: "Example" }] };
	Object.defineProperty(details, "data", {
		get() {
			throw new Error("SearchData has no '.data'");
		},
	});
	const storage = new MemorySessionStorage();
	const session = SessionManager.create("/work", "/sessions", storage);
	session.appendMessage({ role: "user", content: "search", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	session.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "firecrawl_search",
		content: [{ type: "text", text: "results" }],
		details,
		isError: false,
		timestamp: 2,
	});
	session.appendMessage({ role: "user", content: "after the search", timestamp: 3 });
	await session.flush();

	const messages = storage
		.readTextSync(session.getSessionFile()!)
		.trim()
		.split("\n")
		.map(line => JSON.parse(line))
		.filter(line => line.type === "message")
		.map(line => line.message);
	expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
	expect(messages[2].details).toEqual({ web: [{ url: "https://example.com", title: "Example" }] });
});

/** A session whose next entries append immediately to its file. */
function sessionWithFile(storage: MemorySessionStorage): SessionManager {
	const session = SessionManager.create("/work", "/sessions", storage);
	session.appendMessage({ role: "user", content: "start", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	return session;
}

/** Persisted custom fields without manager-assigned metadata. */
function storedCustomEntries(session: SessionManager, storage: MemorySessionStorage): unknown[] {
	const sessionFile = session.getSessionFile();
	if (!sessionFile) throw new Error("Expected a session file");
	return storage
		.readTextSync(sessionFile)
		.trim()
		.split("\n")
		.map(line => JSON.parse(line))
		.filter(line => line.type === "custom")
		.map(({ id: _id, parentId: _parentId, timestamp: _timestamp, runtime: _runtime, ...fields }) => fields);
}

describe("persistence getter reads", () => {
	it("writes a getter's first answer into an entry the walk rebuilds, reading it once", async () => {
		const storage = new MemorySessionStorage();
		const session = sessionWithFile(storage);
		let reads = 0;
		session.appendCustomEntry("counter", {
			get a() {
				return ++reads;
			},
			jsonlEvents: [],
		});
		await session.flush();

		expect({ entries: storedCustomEntries(session, storage), reads }).toEqual({
			entries: [{ type: "custom", customType: "counter", data: { a: 1 } }],
			reads: 1,
		});
	});

	it("writes the first answer of a getter below the top level, reading it once", async () => {
		const shapes = {
			"on the entry's scan path": (counter: object) => ({
				data: { items: [counter] },
				written: { items: [{ a: 1, events: {} }] },
			}),
			"after the scan stopped": (counter: object) => ({
				data: { dropped: { jsonlEvents: [] }, items: [counter] },
				written: { dropped: {}, items: [{ a: 1, events: {} }] },
			}),
		};
		for (const [where, shape] of Object.entries(shapes)) {
			const storage = new MemorySessionStorage();
			const session = sessionWithFile(storage);
			let reads = 0;
			const { data, written } = shape({
				get a() {
					return ++reads;
				},
				events: { jsonlEvents: [] },
			});
			session.appendCustomEntry("counter", data);
			await session.flush();

			expect({ where, entries: storedCustomEntries(session, storage), reads }).toEqual({
				where,
				entries: [{ type: "custom", customType: "counter", data: written }],
				reads: 1,
			});
		}
	});
});

describe("persistence scans a getter interrupts", () => {
	it("writes each entry's own fields when a getter persists another session's entry", async () => {
		const outerStorage = new MemorySessionStorage();
		const innerStorage = new MemorySessionStorage();
		const outer = sessionWithFile(outerStorage);
		const inner = sessionWithFile(innerStorage);
		let reads = 0;
		outer.appendCustomEntry("outer", {
			before: { note: "outer before" },
			get nested() {
				reads++;
				inner.appendCustomEntry("inner", { before: { note: "inner before" }, dropped: { jsonlEvents: [] } });
				return { note: "outer nested" };
			},
			dropped: { jsonlEvents: [] },
		});
		await outer.flush();
		await inner.flush();

		expect({
			outer: storedCustomEntries(outer, outerStorage),
			inner: storedCustomEntries(inner, innerStorage),
			reads,
		}).toEqual({
			outer: [
				{
					type: "custom",
					customType: "outer",
					data: { before: { note: "outer before" }, nested: { note: "outer nested" }, dropped: {} },
				},
			],
			inner: [{ type: "custom", customType: "inner", data: { before: { note: "inner before" }, dropped: {} } }],
			reads: 1,
		});
	});

	it("releases a failed scan's reads and starts the next entry with an empty trail", async () => {
		const failing = sessionWithFile(new MemorySessionStorage());
		const failures: Error[] = [];
		failing.onPersistenceError(error => failures.push(error));
		const thrown: Error[] = [];
		const read: WeakRef<object>[] = [];
		const data = {};
		for (let index = 0; index < 8; index++) {
			Object.defineProperty(data, `field${index}`, {
				enumerable: true,
				get() {
					const value = { index };
					read.push(new WeakRef(value));
					return value;
				},
			});
		}
		Object.defineProperty(data, "broken", {
			enumerable: true,
			get() {
				const error = new Error("broken getter");
				thrown.push(error);
				throw error;
			},
		});
		failing.appendCustomEntry("broken", data);

		// The JSON retry reads again, but the write reports the scan's original error.
		expect(failures).toHaveLength(1);
		expect(failures[0]).toBe(thrown[0]);
		expect(await liveAfterGc(read)).toBeLessThanOrEqual(1);

		const storage = new MemorySessionStorage();
		const next = sessionWithFile(storage);
		next.appendCustomEntry("next", { before: { note: "next before" }, dropped: { jsonlEvents: [] } });
		await next.flush();
		expect(storedCustomEntries(next, storage)).toEqual([
			{ type: "custom", customType: "next", data: { before: { note: "next before" }, dropped: {} } },
		]);
	});
});

describe("an entry the write rebuilds", () => {
	it("reads a getter in an unchanged sibling once and writes its first answer", async () => {
		const shapes = {
			"before a dropped jsonlEvents": (kept: object) => ({
				data: { kept, jsonlEvents: [] },
				written: { kept: { a: 1 } },
			}),
			"after a dropped jsonlEvents": (kept: object) => ({
				data: { jsonlEvents: [], kept },
				written: { kept: { a: 1 } },
			}),
			"before a field holding a dropped jsonlEvents": (kept: object) => ({
				data: { kept, dropped: { jsonlEvents: [] } },
				written: { kept: { a: 1 }, dropped: {} },
			}),
		};
		for (const [where, shape] of Object.entries(shapes)) {
			const storage = new MemorySessionStorage();
			const session = sessionWithFile(storage);
			let reads = 0;
			const { data, written } = shape({
				get a() {
					return ++reads;
				},
			});
			session.appendCustomEntry("kept", data);
			await session.flush();

			expect({ where, entries: storedCustomEntries(session, storage), reads }).toEqual({
				where,
				entries: [{ type: "custom", customType: "kept", data: written }],
				reads: 1,
			});
		}
	});

	it("keeps fields under their own keys when a getter changes the object's keys", async () => {
		const notice = "\n\n[Session persistence truncated large content]";
		const shapes = {
			"deletes an earlier key beside an oversized string": (count: () => number) => {
				const data: Record<string, unknown> = { a: "a" };
				Object.defineProperty(data, "b", {
					enumerable: true,
					configurable: true,
					get() {
						delete data.a;
						return `b${count()}`;
					},
				});
				data.d = "x".repeat(600_000);
				return { data, written: { b: "b1", d: "500000 characters, cut" } };
			},
			"deletes an earlier key beside a dropped jsonlEvents": (count: () => number) => {
				const data: Record<string, unknown> = { a: "a" };
				Object.defineProperty(data, "b", {
					enumerable: true,
					configurable: true,
					get() {
						delete data.a;
						return `b${count()}`;
					},
				});
				data.d = { jsonlEvents: [{ type: "event" }] };
				return { data, written: { b: "b1", d: {} } };
			},
			"adds an integer key": (count: () => number) => {
				const data: Record<string, unknown> = {};
				Object.defineProperty(data, "a", {
					enumerable: true,
					configurable: true,
					get() {
						data[0] = "zero";
						return `a${count()}`;
					},
				});
				data.d = { jsonlEvents: [] };
				return { data, written: { 0: "zero", a: "a1", d: {} } };
			},
		};
		const shortened = (_key: string, field: unknown): unknown =>
			typeof field === "string" && field.length > 1_000
				? `${field.length} characters${field.endsWith(notice) ? ", cut" : ""}`
				: field;
		for (const [where, shape] of Object.entries(shapes)) {
			const storage = new MemorySessionStorage();
			const session = sessionWithFile(storage);
			let reads = 0;
			const { data, written } = shape(() => ++reads);
			session.appendCustomEntry("keys", data);
			await session.flush();

			const entries = JSON.parse(JSON.stringify(storedCustomEntries(session, storage), shortened));
			expect({ where, entries, reads }).toEqual({
				where,
				entries: [{ type: "custom", customType: "keys", data: written }],
				reads: 1,
			});
		}
	});
});
