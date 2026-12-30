import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	messageEstimateVersion,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { entryRepresentation, guardedEntryAdmissions, transcriptMessageKey } from "../../src/session/entry-ownership";
import { wrapSteeringForModel } from "../../src/session/messages";
import type { CustomEntry, SessionEntryDraft } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "../../src/session/session-storage";
import { memoryWindowStore } from "../helpers/memory-window-store";

let admittedBefore: number;
beforeEach(() => {
	admittedBefore = guardedEntryAdmissions();
});
afterEach(() => {
	if (Bun.env.PI_TEST_SESSION_ENTRY_GUARD === "1") expect(guardedEntryAdmissions()).toBeGreaterThan(admittedBefore);
});

it("detaches a tool result from the caller at admission", () => {
	const manager = SessionManager.inMemory();
	const text = { type: "text" as const, text: "recorded" };
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [text],
		isError: false,
		timestamp: 1,
	};
	const id = manager.appendMessage(result);
	text.text = "changed via input alias";
	result.content.length = 0;
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("missing tool result");
	expect(entry.message.content).toEqual([{ type: "text", text: "recorded" }]);
	expect(transcriptMessageKey(entry.message)).toBe(transcriptMessageKey(result));
	expect(transcriptMessageKey(manager.buildSessionContext({ transcript: true }).messages[0]!)).toBe(
		transcriptMessageKey(result),
	);
});

it("detaches a verbatim replicated record without replaying its patch", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	const message = { content: "changed by patch" };
	const record: CustomEntry = {
		type: "custom",
		id: "foreign-patch",
		parentId: id,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: "entry_patch",
		data: { patches: [{ entryId: id, message }] },
	};
	manager.ingestReplicatedEntry(record);
	const recorded = structuredClone(record);
	message.content = "changed via input alias";
	expect(manager.getEntry(record.id)).toEqual(recorded);
	expect(manager.getEntry(id)).toMatchObject({ message: { content: "before" } });
});

it("publishes a replica patch before the append listener sees its record", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
	const start = manager.bodyRevision;
	const seen: unknown[] = [];
	manager.onEntryAppended = record => {
		seen.push([record.id, entry.message.role === "user" && entry.message.content, manager.bodyRevision]);
	};
	expect(
		manager.replayReplicatedEntry({
			type: "custom",
			id: "guest-patch",
			parentId: id,
			timestamp: new Date(0).toISOString(),
			customType: "entry_patch",
			data: { patches: [{ entryId: id, message: { content: "replicated" } }] },
		}),
	).toBe(true);
	expect(seen).toEqual([["guest-patch", "replicated", start + 1]]);
	if (Bun.env.PI_TEST_SESSION_ENTRY_GUARD === "1") {
		expect(() => Reflect.set(manager.getEntry("guest-patch")!, "data", null)).toThrow("stored session entry");
	}
});

it("detaches mutable built-ins when installing and reading custom data", () => {
	const manager = SessionManager.inMemory();
	const payload = {
		map: new Map([["key", { n: 1 }]]),
		set: new Set(["original"]),
		date: new Date("2026-01-01T00:00:00.000Z"),
		bytes: new Uint8Array([1, 2]),
		buffer: Uint8Array.of(3).buffer,
		view: new DataView(Uint8Array.of(4).buffer),
		shared: new SharedArrayBuffer(1),
		pattern: /hello/g,
		link: new URL("https://example.invalid/original"),
		boxed: Object("boxed"),
	};
	new Uint8Array(payload.shared)[0] = 5;
	payload.pattern.lastIndex = 2;
	const id = manager.appendCustomEntry("built-ins", payload);
	payload.map.get("key")!.n = 9;
	payload.set.add("input alias");
	payload.date.setUTCFullYear(2027);
	payload.bytes[0] = 9;
	new Uint8Array(payload.buffer)[0] = 9;
	payload.view.setInt8(0, 9);
	new Uint8Array(payload.shared)[0] = 9;
	payload.pattern.lastIndex = 9;
	payload.link.pathname = "/caller";
	payload.boxed.extra = "caller";

	const entry = manager.getEntry(id);
	if (entry?.type !== "custom") throw new Error("missing custom entry");
	const view = entry.data as typeof payload;
	view.map.get("key")!.n = 10;
	view.set.add("read alias");
	view.date.setUTCFullYear(2028);
	view.bytes[0] = 10;
	new Uint8Array(view.buffer)[0] = 10;
	view.view.setInt8(0, 10);
	new Uint8Array(view.shared)[0] = 10;
	view.pattern.lastIndex = 10;
	view.link.pathname = "/reader";
	view.boxed.extra = "reader";

	expect(view.map.get("key")).toEqual({ n: 1 });
	expect(view.set).toEqual(new Set(["original"]));
	expect(view.date.getUTCFullYear()).toBe(2026);
	expect([...view.bytes]).toEqual([1, 2]);
	expect(new Uint8Array(view.buffer)[0]).toBe(3);
	expect(view.view.getInt8(0)).toBe(4);
	expect(new Uint8Array(view.shared)[0]).toBe(5);
	expect(view.pattern.lastIndex).toBe(2);
	expect(view.link.pathname).toBe("/original");
	expect(String(view.boxed)).toBe("boxed");
	expect(view.boxed.extra).toBeUndefined();
});

class PrivateFieldReport {
	#data = { text: "original" };

	change(): void {
		this.#data.text = "changed";
	}

	toJSON(key: string) {
		return { key, data: this.#data };
	}
}

class PrivateMethodReport {
	#text(): string {
		return "from method";
	}

	toJSON() {
		return this.#text();
	}
}

class BrandCheckedReport {
	#brand = true;

	toJSON() {
		return { branded: #brand in this, value: #brand in this && this.#brand };
	}
}

it("stores branded class serializers in their journal form without keeping aliases", async () => {
	using dir = TempDir.createSync("@omp-owned-branded-payload-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	try {
		const field = new PrivateFieldReport();
		const payload = { left: field, right: field, method: new PrivateMethodReport(), brand: new BrandCheckedReport() };
		const expected = {
			left: { key: "left", data: { text: "original" } },
			right: { key: "right", data: { text: "original" } },
			method: "from method",
			brand: { branded: true, value: true },
		};
		expect(JSON.parse(JSON.stringify(payload))).toEqual(expected);
		const id = manager.appendCustomEntry("branded-payload", payload);
		field.change();
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		const entries = (await storage.readText(file))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(entries.find(entry => entry.id === id)?.data).toEqual(expected);
		const held = manager.getEntry(id);
		if (held?.type !== "custom") throw new Error("Expected a held custom entry");
		expect(JSON.parse(JSON.stringify(held.data))).toEqual(expected);
	} finally {
		await manager.close();
	}
});

it("preserves class serializers that override built-in behavior", async () => {
	class ReportDate extends Date {
		#label = "date label";
		override toJSON() {
			return this.#label;
		}
	}
	class ReportMap extends Map<string, string> {
		#label = "map label";
		toJSON() {
			return this.#label;
		}
	}
	class ReportArray extends Array<string> {
		#label = "array label";
		toJSON() {
			return this.#label;
		}
	}
	using dir = TempDir.createSync("@omp-owned-built-in-subclass-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	try {
		const data = { date: new ReportDate(0), map: new ReportMap(), array: new ReportArray() };
		const expected = JSON.parse(JSON.stringify(data));
		expect(expected).toEqual({ date: "date label", map: "map label", array: "array label" });
		const id = manager.appendCustomEntry("class-report", data);
		await manager.ensureOnDisk();
		await manager.flush();
		const rows = (await storage.readText(manager.getSessionFile()!))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(rows.find(row => row.id === id)?.data).toEqual(expected);
	} finally {
		await manager.close();
	}
});

it("keeps stored class payloads independent of later prototype replacement", () => {
	class Report {
		text = "original";

		toJSON() {
			return { text: this.text };
		}
	}
	class PlainReport {
		text = "plain";
	}
	const manager = SessionManager.inMemory();
	const id = manager.appendCustomEntry("class-report", { withSerializer: new Report(), plain: new PlainReport() });
	const held = manager.getEntry(id);
	if (held?.type !== "custom") throw new Error("Expected a held report");
	const before = JSON.stringify(held.data);
	const revision = manager.bodyRevision;
	Report.prototype.toJSON = () => ({ text: "changed" });
	Object.defineProperty(PlainReport.prototype, "toJSON", { value: () => ({ text: "added" }) });
	expect(before).toBe('{"withSerializer":{"text":"original"},"plain":{"text":"plain"}}');
	expect(JSON.stringify(held.data)).toBe(before);
	expect(manager.bodyRevision).toBe(revision);
});

it("rejects a class serializer error before admitting an entry", () => {
	class BrokenReport {
		toJSON() {
			throw new Error("Cannot serialize report");
		}
	}
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
	expect(() => manager.appendCustomEntry("class-report", new BrokenReport())).toThrow("Cannot serialize report");
	expect(manager.getEntries().map(entry => entry.id)).toEqual([id]);
});

it("preserves journal message identity in production context builds", async () => {
	const manager = SessionManager.inMemory();
	const entries = ["first", "second", "third"].map((content, timestamp) => {
		const entry = manager.getEntry(manager.appendMessage({ role: "user", content, timestamp }));
		if (entry?.type !== "message") throw new Error("Expected a stored user message");
		return entry;
	});
	const ownership = await import("../../src/session/entry-ownership");
	const snapshot = spyOn(ownership, "snapshotEntryValue");
	const guarded = Bun.env.PI_TEST_SESSION_ENTRY_GUARD === "1";
	try {
		for (const transcript of [false, true]) {
			const { messages } = manager.buildSessionContext({ transcript });
			expect(messages).toHaveLength(entries.length);
			for (const [index, entry] of entries.entries()) {
				expect(Object.is(messages[index], entry.message)).toBe(!guarded);
			}
		}
		if (guarded) expect(snapshot.mock.calls.length).toBeGreaterThanOrEqual(entries.length * 2);
		else expect(snapshot).not.toHaveBeenCalled();
	} finally {
		snapshot.mockRestore();
	}
});

it("notifies after the complete patch is visible and the body revision advances", async () => {
	const manager = SessionManager.inMemory();
	const first = manager.appendMessage({ role: "user", content: "before first", timestamp: 1 });
	const second = manager.appendMessage({ role: "user", content: "b", steering: true, timestamp: 2 });
	const entry = manager.getEntry(first);
	const other = manager.getEntry(second);
	if (entry?.type !== "message" || other?.type !== "message") throw new Error("Expected both held messages");
	const tokenizer = new Tokenizer();
	const before = messageEstimateVersion(other.message);
	const original = manager.bodyRevision;
	const replacement = "b".repeat(3100);
	expect(tokenizer.countMessage(other.message)).toBe(1);
	const steering = [other.message as UserMessage];
	const warmWrapper = wrapSteeringForModel(steering)[0];
	let observedWrapper: AgentMessage | undefined;
	const observed: unknown[] = [];
	const unsubscribe = registerMessageCacheInvalidator(message => {
		if (message !== entry.message) return;
		observedWrapper = wrapSteeringForModel(steering)[0];
		observed.push([
			message.role === "user" && message.content,
			other.message.role === "user" && other.message.content === replacement,
			messageEstimateVersion(message),
			messageEstimateVersion(other.message) - before,
			tokenizer.countMessage(other.message),
			manager.bodyRevision,
			manager.getEntries().some(entry => entry.type === "custom" && entry.customType === "entry_patch"),
		]);
	});
	try {
		await manager.patchEntries([
			{ entryId: first, message: { content: "after first" } },
			{ entryId: second, message: { content: replacement } },
		]);
	} finally {
		unsubscribe();
	}
	expect(observed).toEqual([["after first", true, 1, 1, 775, original + 1, true]]);
	expect(tokenizer.countMessage(other.message)).toBe(775);
	if (observedWrapper?.role !== "user" || typeof observedWrapper.content !== "string") {
		throw new Error("Expected the observer to wrap the edited steering text");
	}
	expect(observedWrapper.content).toContain(replacement);
	expect(Object.is(observedWrapper, warmWrapper)).toBe(false);
	expect(Object.is(observedWrapper, wrapSteeringForModel(steering)[0])).toBe(true);
	expect(messageEstimateVersion(entry.message)).toBe(1);
	expect(Object.getOwnPropertySymbols(entry.message)).toEqual([]);
});

it("leaves both bodies and revisions untouched when the second descriptor cannot be written", async () => {
	const manager = SessionManager.inMemory();
	const firstId = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const secondId = manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
	const first = manager.getEntry(firstId);
	const second = manager.getEntry(secondId);
	if (
		first?.type !== "message" ||
		first.message.role !== "user" ||
		second?.type !== "message" ||
		second.message.role !== "user"
	) {
		throw new Error("Expected two held user turns");
	}
	Object.freeze(entryRepresentation(second.message));
	const body = manager.bodyRevision;
	const version = messageEstimateVersion(first.message);
	await expect(
		manager.patchEntries([
			{ entryId: firstId, message: { content: "changed first" } },
			{ entryId: secondId, message: { content: "changed second" } },
		]),
	).rejects.toThrow("Cannot edit session entry field content");
	expect(first.message.content).toBe("first");
	expect(second.message.content).toBe("second");
	expect(manager.bodyRevision).toBe(body);
	expect(messageEstimateVersion(first.message)).toBe(version);
});

for (const kind of ["file", "sqlite"] as const) {
	it(`reopens reentrant patches in memory commit order on ${kind}`, async () => {
		using dir = TempDir.createSync("@omp-owned-patch-order-");
		const store = await memoryWindowStore(kind, kind, { claims: false });
		const manager = SessionManager.create(dir.path(), path.dirname(store.target), store.storage);
		try {
			const id = manager.appendMessage({ role: "user", content: "initial", timestamp: 1 });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const held = manager.getEntry(id);
			if (held?.type !== "message" || held.message.role !== "user") throw new Error("Expected the held user");
			const observed: unknown[] = [];
			const appended: string[] = [];
			manager.onEntryAppended = entry => {
				if (entry.type === "custom" && entry.customType === "entry_patch") appended.push(entry.id);
			};
			let inner: Promise<void> | undefined;
			const unsubscribe = registerMessageCacheInvalidator(message => {
				if (message !== held.message || message.role !== "user") return;
				observed.push(message.content);
				if (message.content === "outer") {
					inner = manager.patchEntries([{ entryId: id, message: { content: "inner" } }]);
				}
			});
			try {
				await manager.patchEntries([{ entryId: id, message: { content: "outer" } }]);
				if (!inner) throw new Error("The outer notification did not run the inner patch");
				await inner;
			} finally {
				unsubscribe();
			}
			expect(observed).toEqual(["outer", "inner"]);
			expect(held.message.content).toBe("inner");
			await manager.close();
			const reopened = await SessionManager.open(file, dir.path(), store.storage, { suppressBreadcrumb: true });
			try {
				const entry = reopened.getEntry(id);
				if (entry?.type !== "message" || entry.message.role !== "user") {
					throw new Error("Expected to reopen the persisted user");
				}
				expect(entry.message.content).toBe(held.message.content);
				const records = (await store.storage.readText(file))
					.trim()
					.split("\n")
					.map(line => JSON.parse(line));
				const patches = records.filter(record => record.customType === "entry_patch");
				expect(patches.map(record => record.data.patches[0].message.content)).toEqual(["outer", "inner"]);
				expect(appended).toEqual(patches.map(record => record.id));
			} finally {
				await reopened.close();
			}
		} finally {
			await manager.close();
			await store.close();
		}
	});
}

it("reopens the committed patch even when a cache observer throws", async () => {
	using dir = TempDir.createSync("@omp-owned-throwing-observer-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	try {
		const id = manager.appendMessage({ role: "user", content: "initial", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const held = manager.getEntry(id);
		if (held?.type !== "message" || held.message.role !== "user") throw new Error("Expected the held user");
		const attempted: string[] = [];
		const failing = registerMessageCacheInvalidator(message => {
			if (message !== held.message) return;
			attempted.push("throwing");
			throw new Error("fixture cache observer failure");
		});
		const nonCoercible = registerMessageCacheInvalidator(message => {
			if (message !== held.message) return;
			attempted.push("non-coercible");
			throw Object.create(null);
		});
		const next = registerMessageCacheInvalidator(message => {
			if (message === held.message) attempted.push("later");
		});
		try {
			await manager.patchEntries([{ entryId: id, message: { content: "committed" } }]);
		} finally {
			next();
			nonCoercible();
			failing();
		}
		expect(held.message.content).toBe("committed");
		await manager.close();
		const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			const entry = reopened.getEntry(id);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected the reopened user");
			expect(entry.message.content).toBe(held.message.content);
			expect(attempted).toEqual(["throwing", "non-coercible", "later"]);
		} finally {
			await reopened.close();
		}
	} finally {
		await manager.close();
	}
});

it("drops a patch whose new content equals the stored value", async () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "same" }],
		timestamp: 1,
	});
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error("missing message");
	const before = manager.bodyRevision;
	const version = messageEstimateVersion(entry.message);

	await manager.patchEntries([{ entryId: id, message: { content: [{ type: "text", text: "same" }] } }]);

	expect(manager.bodyRevision).toBe(before);
	expect(messageEstimateVersion(entry.message)).toBe(version);
	expect(manager.getEntries().map(entry => entry.id)).toEqual([id]);
});

function editTextBlock(draft: SessionEntryDraft, index: number, text: string): void {
	if (draft.type !== "message" || draft.message.role !== "user" || typeof draft.message.content === "string") {
		throw new Error("Expected a user message with text blocks");
	}
	const block = draft.message.content[index];
	if (block?.type !== "text") throw new Error("Expected a text block");
	block.text = text;
}

it("merges nested body edits to different text blocks", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
		],
		timestamp: 1,
	});
	const result = manager.updateEntryBody(id, outer => {
		editTextBlock(outer, 0, "outer");
		manager.updateEntryBody(id, inner => editTextBlock(inner, 1, "inner"));
		return "edited";
	});
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
		throw new Error("Expected the held message with text blocks");
	}
	expect(result).toBe("edited");
	expect(entry.message.content.map(block => block.type === "text" && block.text)).toEqual(["outer", "inner"]);
});

it("rejects an outer draft conflict and preserves the committed inner edit", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({ role: "user", content: [{ type: "text", text: "start" }], timestamp: 1 });
	const before = manager.bodyRevision;
	expect(() =>
		manager.updateEntryBody(id, outer => {
			editTextBlock(outer, 0, "outer");
			manager.updateEntryBody(id, inner => editTextBlock(inner, 0, "inner"));
		}),
	).toThrow("message.content.0.text");
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string") {
		throw new Error("Expected the held message with text blocks");
	}
	const block = entry.message.content[0];
	expect(block?.type === "text" && block.text).toBe("inner");
	expect(manager.bodyRevision).toBe(before + 1);
});

it("rejects an edit to a block deleted by the inner draft", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
		],
		timestamp: 1,
	});
	const before = manager.bodyRevision;
	expect(() =>
		manager.updateEntryBody(id, outer => {
			editTextBlock(outer, 0, "outer");
			manager.updateEntryBody(id, inner => {
				if (
					inner.type !== "message" ||
					inner.message.role !== "user" ||
					typeof inner.message.content === "string"
				) {
					throw new Error("Expected a user message with text blocks");
				}
				inner.message.content.splice(0, 1);
			});
		}),
	).toThrow("message.content");
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected the held user message");
	expect(entry.message.content).toEqual([{ type: "text", text: "two" }]);
	expect(manager.bodyRevision).toBe(before + 1);
});

for (const growth of ["outer", "inner"] as const) {
	it(`rejects ${growth} array growth against an element edit and reopens the inner commit`, async () => {
		using dir = TempDir.createSync("@omp-owned-array-growth-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const original = { type: "text", text: "original" } as const;
		const appended = { type: "text", text: "appended" } as const;
		const edited = { type: "text", text: "inner" } as const;
		const expectedInner = growth === "inner" ? [original, appended] : [edited];

		function grow(draft: SessionEntryDraft): void {
			if (draft.type !== "message" || draft.message.role !== "user" || typeof draft.message.content === "string") {
				throw new Error("Expected a user message with text blocks");
			}
			draft.message.content.push(appended);
		}

		try {
			const id = manager.appendMessage({ role: "user", content: [original], timestamp: 1 });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const before = manager.bodyRevision;
			expect(() =>
				manager.updateEntryBody(id, outer => {
					if (growth === "outer") grow(outer);
					else editTextBlock(outer, 0, "outer");
					manager.updateEntryBody(id, inner => {
						if (growth === "inner") grow(inner);
						else editTextBlock(inner, 0, "inner");
					});
				}),
			).toThrow(new Error(`Conflicting session entry edit for ${id} at message.content`));
			const held = manager.getEntry(id);
			if (held?.type !== "message" || held.message.role !== "user")
				throw new Error("Expected the held user message");
			expect(held.message.content).toEqual(expectedInner);
			expect(manager.bodyRevision).toBe(before + 1);
			await manager.rewriteEntries();
			await manager.close();
			const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			try {
				const entry = reopened.getEntry(id);
				if (entry?.type !== "message" || entry.message.role !== "user")
					throw new Error("Expected the reopened user message");
				expect(entry.message.content).toEqual(expectedInner);
			} finally {
				await reopened.close();
			}
		} finally {
			await manager.close();
		}
	});
}

it("merges disjoint edits from three nested body callbacks", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
			{ type: "text", text: "three" },
		],
		timestamp: 1,
	});
	const before = manager.bodyRevision;
	manager.updateEntryBody(id, outer => {
		editTextBlock(outer, 0, "outer");
		manager.updateEntryBody(id, middle => {
			editTextBlock(middle, 1, "middle");
			manager.updateEntryBody(id, inner => editTextBlock(inner, 2, "inner"));
		});
	});
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected the held user message");
	expect(entry.message.content).toEqual([
		{ type: "text", text: "outer" },
		{ type: "text", text: "middle" },
		{ type: "text", text: "inner" },
	]);
	expect(manager.bodyRevision).toBe(before + 3);
});

it("seals guarded hot, cloned, appended, and nested entry views", () => {
	if (Bun.env.PI_TEST_SESSION_ENTRY_GUARD !== "1") return;
	const manager = SessionManager.inMemory();
	const observed: object[] = [];
	manager.onEntryAppended = entry => observed.push(entry);
	const id = manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "stored" }],
		timestamp: 1,
	});
	const clone = manager.cloneCurrentSession({ persist: false });
	const entries = [manager.getEntry(id), manager.getBranch()[0], manager.getEntries()[0], clone.getEntry(id)];
	expect(observed).toHaveLength(1);
	for (const entry of [...entries, observed[0]]) {
		if (!entry || !("type" in entry) || entry.type !== "message" || !("message" in entry)) {
			throw new Error("guarded fixture admitted no message");
		}
		const message = entry.message as { content: [object] };
		const nested = message.content[0];
		expect(() => Reflect.set(entry, "parentId", "bad")).toThrow("stored session entry");
		expect(() => Reflect.deleteProperty(message, "content")).toThrow("stored session entry");
		expect(() => Object.defineProperty(nested, "text", { value: "bad" })).toThrow("stored session entry");
		expect(() => Reflect.setPrototypeOf(nested, null)).toThrow("stored session entry");
		const descriptor = Object.getOwnPropertyDescriptor(message, "content");
		expect(() => Reflect.set(descriptor?.value[0], "text", "bad")).toThrow("stored session entry");
	}
});

function assistant(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "reply" }],
		api: "openai-responses",
		provider: "github-copilot",
		model: "fixture",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

it("repairs usage on a managed reply before notifying its reuse", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage(assistant());
	manager.updateEntryBody(id, draft => {
		if (draft.type !== "message" || draft.message.role !== "assistant") throw new Error("missing reply");
		Reflect.deleteProperty(draft.message.usage, "totalTokens");
	});
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("missing reply");
	expect(entry.message.usage.totalTokens).toBeUndefined();
	const before = manager.bodyRevision;
	const message = entry.message;
	const seen: Array<[number, number]> = [];
	manager.onEntryAppended = () => seen.push([message.usage.totalTokens, manager.bodyRevision]);

	manager.appendMessage(message);

	expect(seen).toEqual([[3, before + 1]]);
});

it("repairs incomplete captured usage before indexing it on restore", () => {
	const source = SessionManager.inMemory();
	const id = source.appendMessage(assistant());
	source.updateEntryBody(id, draft => {
		if (draft.type !== "message" || draft.message.role !== "assistant") throw new Error("missing reply");
		Reflect.deleteProperty(draft.message.usage, "cost");
	});
	const entry = source.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("missing reply");
	const reply = entry.message;
	expect(reply.usage.cost).toBeUndefined();
	const restored = SessionManager.inMemory();
	const before = restored.bodyRevision;
	const seen: Array<[number, number, number]> = [];
	const unsubscribe = registerMessageCacheInvalidator(message => {
		if (message === reply) {
			seen.push([reply.usage.cost?.total, restored.bodyRevision, restored.getUsageStatistics().totalTokens]);
		}
	});
	try {
		restored.restoreState(source.captureState());
		expect(restored.getEntry(id)).toBe(entry);
		expect(seen).toEqual([[0, before + 1, 3]]);
	} finally {
		unsubscribe();
	}
});

it("finishes restoring the captured leaf and provenance before observers see usage repair", () => {
	const source = SessionManager.inMemory();
	const first = source.appendMessage({ role: "user", content: "selected earlier", timestamp: 1 });
	const replyId = source.appendMessage(assistant());
	source.updateEntryBody(replyId, draft => {
		if (draft.type !== "message" || draft.message.role !== "assistant")
			throw new Error("Expected the captured reply");
		Reflect.deleteProperty(draft.message.usage, "cost");
	});
	const reply = source.getEntry(replyId);
	if (reply?.type !== "message") throw new Error("Expected a held reply");
	const capture = source.captureState();
	const restored = SessionManager.inMemory();
	const before = restored.captureState();
	expect(before.provenance).not.toBe(capture.provenance);
	let seen: object | undefined;
	const unsubscribe = registerMessageCacheInvalidator(message => {
		if (message !== reply.message) return;
		const view = restored.captureState();
		seen = { leaf: restored.getLeafId(), provenanceRestored: view.provenance === capture.provenance };
	});
	try {
		restored.restoreState({ ...capture, leafId: first });
		expect(restored.getLeafId()).toBe(first);
		expect(seen).toEqual({ leaf: first, provenanceRestored: true });
	} finally {
		unsubscribe();
	}
});

it("detaches caller entries when restoring a supplied snapshot list", () => {
	const restored = SessionManager.inMemory();
	const entry = {
		type: "message" as const,
		id: "a1",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: { role: "user" as const, content: "captured", timestamp: 1 },
	};
	restored.restoreState({ ...restored.captureState(), entries: [entry], leafId: entry.id });
	entry.message.content = "overwritten through the snapshot input";
	expect(restored.getEntry(entry.id)).toMatchObject({ message: { content: "captured" } });
});

it("invalidates the replaced reply after committing replay sanitization", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendMessage({
		...assistant(),
		providerPayload: { type: "openaiResponsesHistory", items: [] },
	});
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("missing reply");
	const previous = entry.message;
	const before = manager.bodyRevision;
	const seen: unknown[] = [];
	const unsubscribe = registerMessageCacheInvalidator(message => {
		if (message !== previous) return;
		const next = manager.getEntry(id);
		seen.push([
			next?.type === "message" && next.message.role === "assistant" && next.message.providerPayload,
			manager.bodyRevision,
		]);
	});
	try {
		expect(manager.sanitizeLoadedOpenAIResponsesReplayMetadata()).toBe(true);
	} finally {
		unsubscribe();
	}
	expect(seen).toEqual([[undefined, before + 1]]);
});

class FailingAtomicStorage extends MemorySessionStorage {
	readonly started = Promise.withResolvers<void>();
	readonly resume = Promise.withResolvers<void>();
	failNext = false;

	override async writeTextAtomic(...args: Parameters<MemorySessionStorage["writeTextAtomic"]>): Promise<void> {
		if (!this.failNext) return super.writeTextAtomic(...args);
		this.failNext = false;
		this.started.resolve();
		await this.resume.promise;
		throw new Error("atomic write failed");
	}
}

it("reindexes a held clone's children when rollback relinks an off-branch entry", async () => {
	const dir = TempDir.createSync("@omp-owned-relinks-");
	const storage = new FailingAtomicStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const replica = SessionManager.inMemory();
	let clone: SessionManager | undefined;
	try {
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		await manager.ensureOnDisk();
		storage.failNext = true;
		let staged = "";
		const pending = manager.appendEntriesAtomically(() => {
			staged = manager.appendCustomEntry("staged");
		});
		await storage.started.promise;
		const kept = manager.appendCustomEntry("retained");
		for (const customType of ["first duplicate", "second duplicate"]) {
			manager.ingestReplicatedEntry({
				type: "custom",
				id: "duplicate",
				parentId: staged,
				timestamp: new Date(0).toISOString(),
				customType,
			});
		}
		clone = manager.cloneCurrentSession({ persist: false });
		clone.branch(kept);
		expect(clone.getBranch().map(entry => entry.id)).toEqual([root, staged, kept]);
		expect(clone.getChildren(staged).map(entry => entry.id)).toContain(kept);
		const rootEntry = manager.getEntry(root);
		const keptEntry = manager.getEntry(kept);
		if (!rootEntry || !keptEntry) throw new Error("Expected the root and retained entries");
		replica.ingestReplicatedEntry(rootEntry);
		replica.ingestReplicatedEntry(keptEntry);
		const replicaEntry = replica.getEntry(kept);
		const replicaBranch = replica.getBranchView();
		expect(replicaEntry).not.toBe(keptEntry);
		expect(replicaBranch.map(entry => entry.id)).toEqual([kept]);

		storage.resume.resolve();
		await expect(pending).rejects.toThrow("atomic write failed");

		expect(clone.getEntry(kept)?.parentId).toBe(root);
		expect(clone.getBranch().map(entry => entry.id)).toEqual([root, kept]);
		expect(clone.getChildren(root).map(entry => entry.id)).toContain(kept);
		expect(
			clone
				.getChildren(root)
				.flatMap(entry => (entry.type === "custom" && entry.id === "duplicate" ? [entry.customType] : [])),
		).toEqual(["first duplicate", "second duplicate"]);
		expect(clone.getChildren(staged).map(entry => entry.id)).not.toContain(kept);
		expect(replica.getEntry(kept)).toBe(replicaEntry);
		expect(replicaEntry?.parentId).toBe(staged);
		expect(replica.getBranchView()).toBe(replicaBranch);
		const successor = replica.appendCustomEntry("replica successor");
		expect(replicaBranch.map(entry => entry.id)).toEqual([kept, successor]);
	} finally {
		storage.resume.resolve();
		await clone?.close();
		await replica.close();
		await manager.close();
		dir.removeSync();
	}
});
