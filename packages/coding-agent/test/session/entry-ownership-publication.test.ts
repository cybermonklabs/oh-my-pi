import { expect, it, spyOn } from "bun:test";
import {
	invalidateMessageCache,
	messageEstimateVersion,
	notifyMessageCacheInvalidators,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SessionObserverBeforePublication } from "@oh-my-pi/pi-utils/session-publication";
import type { SessionEntryDraft } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, onSessionWriterRelease } from "../../src/session/session-storage";

async function readRows(manager: SessionManager, storage: FileSessionStorage) {
	await manager.ensureOnDisk();
	await manager.flush();
	return (await storage.readText(manager.getSessionFile()!))
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
}

it("rejects an unreadable getter before admission and persists a retry", async () => {
	using dir = TempDir.createSync("@omp-unreadable-session-payload-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const cause = new Error("report is not ready");
	let ready = false;
	class Report {
		constructor() {
			Object.defineProperty(this, "value", {
				enumerable: true,
				get() {
					if (!ready) throw cause;
					return "ready at flush";
				},
			});
		}
	}
	const report = new Report();
	const leaf = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const seen: string[] = [];
	manager.onEntryAppended = entry => seen.push(entry.id);
	try {
		const count = manager.getEntries().length;
		let id: string | undefined;
		let error: unknown;
		try {
			id = manager.appendCustomEntry("report", report);
		} catch (thrown) {
			error = thrown;
		}
		expect(id).toBeUndefined();
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).cause).toBe(cause);
		expect((error as Error).message).toContain("data.value");
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getEntries()).toHaveLength(count);
		expect(seen).toEqual([]);
		ready = true;
		const good = manager.appendCustomEntry("unrelated", "good");
		const reopened = await (async () => {
			await readRows(manager, storage);
			return SessionManager.open(manager.getSessionFile()!, dir.path(), storage, { suppressBreadcrumb: true });
		})();
		try {
			expect(reopened.getEntry(good)).toMatchObject({ data: "good" });
		} finally {
			await reopened.close();
		}
		const retry = manager.appendCustomEntry("report", report);
		expect((await readRows(manager, storage)).find(row => row.id === retry).data).toEqual({
			value: "ready at flush",
		});
	} finally {
		ready = true;
		await manager.close().catch(() => undefined);
	}
});

it("rejects a throwing serializer while preparing a later replacement field", async () => {
	using dir = TempDir.createSync("@omp-session-edit-preparation-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const firstId = manager.appendMessage({ role: "user", content: "held first", timestamp: 1 });
	const secondId = manager.appendCustomEntry("second", { value: "held second" });
	await manager.ensureOnDisk();
	const first = manager.getEntry(firstId);
	const second = manager.getEntry(secondId);
	if (first?.type !== "message" || first.message.role !== "user" || second?.type !== "custom") {
		throw new Error("missing held entries");
	}
	const originalBody = await storage.readText(manager.getSessionFile()!);
	const revision = manager.bodyRevision;
	const version = messageEstimateVersion(first.message);
	const cause = new Error("replacement serialization failed");
	let reads = 0;
	class Unwritable {
		toJSON() {
			reads++;
			throw cause;
		}
	}
	const delivered: string[] = [];
	manager.onEntryAppended = row => delivered.push(row.id);
	const stop = registerMessageCacheInvalidator(message => {
		if (message === first.message) delivered.push("first message");
	});
	try {
		let failure: unknown;
		try {
			manager.replaceEntryBodies([
				{ ...first, message: { ...first.message, content: "first replacement" } },
				{ ...second, data: { nested: new Unwritable() } },
			]);
		} catch (error) {
			failure = error;
		}
		expect(reads).toBe(1);
		expect(first.message.content).toBe("held first");
		expect(second.data).toEqual({ value: "held second" });
		expect(manager.bodyRevision).toBe(revision);
		expect(messageEstimateVersion(first.message)).toBe(version);
		expect(manager.getLeafId()).toBe(secondId);
		expect(delivered).toEqual([]);
		await manager.flush();
		expect(await storage.readText(manager.getSessionFile()!)).toBe(originalBody);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).cause).toBe(cause);
		expect((failure as Error).message).toContain("data.nested");
	} finally {
		stop();
		await manager.close();
	}
});

it("preserves inherited and own Date behavior and holder keys", async () => {
	class ReportDate extends Date {
		override toISOString(): string {
			return "fixture-iso";
		}
	}
	class SimpleDate extends Date {}
	class Keyed {
		#label = "private";
		toJSON(key: string) {
			return { label: this.#label, key, toJSON: () => "must not run" };
		}
	}
	const own = new Date(0);
	own.toISOString = () => "own-iso";
	const keyed = new Keyed();
	const payload = {
		subclass: new ReportDate(0),
		own,
		stock: new Date(0),
		inherited: new SimpleDate(0),
		first: keyed,
		second: keyed,
		array: [keyed],
		plain: { toJSON: (key: string) => `plain:${key}` },
	};
	using dir = TempDir.createSync("@omp-session-date-behavior-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	try {
		const id = manager.appendCustomEntry("date-behavior", payload);
		const row = (await readRows(manager, storage)).find(row => row.id === id);
		expect(row.data).toEqual({
			subclass: "fixture-iso",
			own: "own-iso",
			stock: "1970-01-01T00:00:00.000Z",
			inherited: "1970-01-01T00:00:00.000Z",
			first: { label: "private", key: "first" },
			second: { label: "private", key: "second" },
			array: [{ label: "private", key: "0" }],
			plain: "plain:plain",
		});
	} finally {
		await manager.close();
	}
});

function customData(entry: SessionEntryDraft): object {
	if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") throw new Error("missing draft");
	return entry.data;
}

it("merges distinct Symbol keys by identity alongside their display string", () => {
	const first = Symbol("x");
	const second = Symbol("x");
	const manager = SessionManager.inMemory();
	const id = manager.appendCustomEntry("symbols", { [first]: 1, [second]: 2, "Symbol(x)": 3 });
	manager.updateEntryBody(id, outer => {
		Reflect.set(customData(outer), first, 10);
		Reflect.set(customData(outer), "Symbol(x)", 30);
		Reflect.set(outer, first, 100);
		manager.updateEntryBody(id, inner => void Reflect.set(customData(inner), second, 20));
	});
	const entry = manager.getEntry(id)!;
	if (entry.type !== "custom") throw new Error("missing entry");
	expect(Object.getOwnPropertyDescriptor(entry, first)?.value).toBe(100);
	const data = entry.data as object;
	expect([Reflect.get(data, first), Reflect.get(data, second), Reflect.get(data, "Symbol(x)")]).toEqual([10, 20, 30]);
});

it("rejects unsupported draft descriptors before comparing values or invoking accessors", () => {
	const hidden = Symbol("hidden");
	const manager = SessionManager.inMemory();
	const id = manager.appendCustomEntry("descriptors", { before: 1, inner: 2 });
	const revision = manager.bodyRevision;
	let getterCalls = 0;
	expect(() =>
		manager.updateEntryBody(id, outer => {
			const data = customData(outer);
			Reflect.set(data, "before", 10);
			Object.defineProperty(data, hidden, { value: 3, configurable: true });
			Object.defineProperty(data, "inner", {
				get() {
					getterCalls++;
					return 2;
				},
				enumerable: true,
				configurable: true,
			});
		}),
	).toThrow(`Conflicting session entry edit for ${id} at data.`);
	expect(getterCalls).toBe(0);
	expect(manager.bodyRevision).toBe(revision);
	expect(manager.getEntry(id)).toMatchObject({ data: { before: 1, inner: 2 } });
});

it("abandons a throwing editor and retains its independent inner commit", () => {
	const manager = SessionManager.inMemory();
	const id = manager.appendCustomEntry("editor", { outer: 1, inner: 2 });
	const revision = manager.bodyRevision;
	expect(() =>
		manager.updateEntryBody(id, draft => {
			Reflect.set(customData(draft), "outer", 10);
			manager.updateEntryBody(id, inner => void Reflect.set(customData(inner), "inner", 20));
			throw new Error("editor rejected");
		}),
	).toThrow("editor rejected");
	expect(manager.getEntry(id)).toMatchObject({ data: { outer: 1, inner: 20 } });
	expect(manager.bodyRevision).toBe(revision + 1);
});

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "old turn" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "fixture",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 2,
};

it("admits and selects the reuse row before its repair observer appends", async () => {
	using dir = TempDir.createSync("@omp-session-usage-reuse-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const original = manager.appendMessage(assistant);
	manager.updateEntryBody(original, draft => {
		if (draft.type !== "message" || draft.message.role !== "assistant") throw new Error("missing assistant draft");
		Reflect.deleteProperty(draft.message.usage, "cost");
	});
	const entry = manager.getEntry(original)!;
	if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("missing assistant");
	const hooks: string[] = [];
	manager.onEntryAppended = record => hooks.push(record.id);
	const seen: (string | null)[] = [];
	let nested: string | undefined;
	const unsubscribe = registerMessageCacheInvalidator(message => {
		if (message !== entry.message) return;
		seen.push(manager.getLeafId());
		nested = manager.appendMessage({ role: "user", content: "from repair observer", timestamp: 3 });
	});
	try {
		const reuse = manager.appendMessage(entry.message);
		expect(seen).toEqual([reuse]);
		expect(nested).toBeDefined();
		expect(manager.getEntry(nested!)?.parentId).toBe(reuse);
		expect(manager.getLeafId()).toBe(nested!);
		expect(hooks).toEqual([reuse, nested!]);
		await readRows(manager, storage);
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path(), storage, {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getBranch().map(record => record.id)).toEqual([original, reuse, nested!]);
		} finally {
			await reopened.close();
		}
	} finally {
		unsubscribe();
		await manager.close();
	}
});

it("warns for each failed cache eviction and keeps later observers and reads current", async () => {
	using dir = TempDir.createSync("@omp-session-observer-warn-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const id = manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	await manager.ensureOnDisk();
	const entry = manager.getEntry(id)!;
	if (entry.type !== "message" || entry.message.role !== "user") throw new Error("missing user");
	const message = entry.message;
	const start = messageEstimateVersion(message);
	const stale = message.content;
	let memo = { version: start, value: stale };
	const readMemo = () => {
		const version = messageEstimateVersion(message);
		if (memo.version !== version) memo = { version, value: message.content };
		return memo.value;
	};
	const seen: unknown[][] = [];
	const cause = new Error("fixture eviction failed");
	const warn = spyOn(logger, "warn");
	let inner: Promise<void> | undefined;
	const unsubscribe = [
		registerMessageCacheInvalidator(edited => {
			if (edited === message && message.content === "outer")
				inner = manager.patchEntries([{ entryId: id, message: { content: "inner" } }]);
		}),
		registerMessageCacheInvalidator(edited => {
			if (edited === message) throw cause;
		}),
		registerMessageCacheInvalidator(edited => {
			if (edited === message) seen.push([messageEstimateVersion(message) - start, readMemo(), message.content]);
		}),
	];
	try {
		await manager.patchEntries([{ entryId: id, message: { content: "outer" } }]);
		await inner;
		expect(seen).toEqual([
			[2, "inner", "inner"],
			[2, "inner", "inner"],
		]);
		expect(stale).toBe("start");
		expect(warn.mock.calls.filter(([label]) => label === "Session message cache observer failed")).toEqual([
			["Session message cache observer failed", { error: cause }],
			["Session message cache observer failed", { error: cause }],
		]);
		const patches = (await readRows(manager, storage)).filter(row => row.customType === "entry_patch");
		expect(patches.map(row => row.data.patches[0].message.content)).toEqual(["outer", "inner"]);
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path(), storage, {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getEntry(id)).toMatchObject({ message: { content: "inner" } });
		} finally {
			await reopened.close();
		}
	} finally {
		for (const dispose of unsubscribe) dispose();
		warn.mockRestore();
		await manager.close();
	}
});

it("delivers to later cache invalidators when a supplied error reporter throws", () => {
	const message = { role: "user" as const, content: "fixture", timestamp: 1 };
	const failure = new Error("invalidator failed");
	const reporterFailure = new Error("reporter failed");
	const reported: unknown[] = [];
	const delivered: unknown[] = [];
	const unsubscribe = [
		registerMessageCacheInvalidator(received => {
			if (received === message) throw failure;
		}),
		registerMessageCacheInvalidator(received => {
			if (received === message) delivered.push(received);
		}),
	];
	try {
		let thrown: unknown;
		try {
			notifyMessageCacheInvalidators(message, error => {
				reported.push(error);
				throw reporterFailure;
			});
		} catch (error) {
			thrown = error;
		}
		expect(reported).toHaveLength(1);
		expect(reported[0]).toBe(failure);
		expect(thrown).toBe(reporterFailure);
		expect(delivered).toEqual([message]);
	} finally {
		for (const dispose of unsubscribe) dispose();
	}
});

it("propagates a cache invalidator publication violation immediately", () => {
	const message = { role: "user" as const, content: "fixture", timestamp: 1 };
	const violation = new SessionObserverBeforePublication("fixture publication violation");
	const delivered: unknown[] = [];
	const unsubscribe = [
		registerMessageCacheInvalidator(received => {
			if (received === message) throw violation;
		}),
		registerMessageCacheInvalidator(received => {
			if (received === message) delivered.push(received);
		}),
	];
	try {
		let thrown: unknown;
		try {
			invalidateMessageCache(message);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(violation);
		expect(delivered).toEqual([]);
	} finally {
		for (const dispose of unsubscribe) dispose();
	}
});

function throwUncoercible(): never {
	throw Object.create(null);
}

it("warns and continues file change observers after an uncoercible throw", async () => {
	using dir = TempDir.createSync("@omp-file-observer-warning-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const delivered: Array<string | undefined> = [];
	const unsubscribe = [
		manager.onSessionFileChanged(throwUncoercible),
		manager.onSessionFileChanged(() => delivered.push(manager.getSessionFile())),
	];
	const warn = spyOn(logger, "warn");
	try {
		await manager.newSession();
		expect(delivered).toEqual([manager.getSessionFile()]);
		expect(warn.mock.calls.filter(([label]) => label === "Session persistence observer failed")).toHaveLength(1);
	} finally {
		for (const dispose of unsubscribe) dispose();
		warn.mockRestore();
		await manager.close();
	}
});

it("warns and continues session name observers after an uncoercible throw", async () => {
	const manager = SessionManager.inMemory();
	const delivered: string[] = [];
	const unsubscribe = [
		manager.onSessionNameChanged(throwUncoercible),
		manager.onSessionNameChanged(() => delivered.push(manager.getSessionName()!)),
	];
	const warn = spyOn(logger, "warn");
	try {
		await manager.setSessionName("new name", "user");
		expect(delivered).toEqual(["new name"]);
		expect(
			warn.mock.calls.filter(([label]) => label === "SessionManager: session name change hook failed"),
		).toHaveLength(1);
	} finally {
		for (const dispose of unsubscribe) dispose();
		warn.mockRestore();
		await manager.close();
	}
});

it("warns and continues append hooks after an uncoercible throw", async () => {
	using dir = TempDir.createSync("@omp-append-hook-warning-");
	const manager = SessionManager.create(dir.path(), dir.path());
	await manager.ensureOnDisk();
	const delivered: string[] = [];
	const warn = spyOn(logger, "warn");
	manager.onEntryAppended = entry => {
		if (entry.type === "custom" && entry.customType === "first") throwUncoercible();
		delivered.push(entry.id);
	};
	try {
		const second = await manager.appendEntriesAtomically(() => {
			manager.appendCustomEntry("first");
			return manager.appendCustomEntry("second");
		});
		expect(delivered).toEqual([second]);
		expect(warn.mock.calls.filter(([label]) => label === "collab entry hook failed")).toHaveLength(1);
	} finally {
		warn.mockRestore();
		await manager.close();
	}
});

it("warns and continues writer-release listeners after an uncoercible throw", () => {
	using dir = TempDir.createSync("@omp-writer-observer-warning-");
	const file = dir.join("journal.jsonl");
	const release = new FileSessionStorage().claimSession(crypto.randomUUID(), file, { writer: true });
	expect(release).toBeFunction();
	const delivered: Array<string | undefined> = [];
	const unsubscribe = [
		onSessionWriterRelease(before => {
			if (before === file) throwUncoercible();
		}),
		onSessionWriterRelease(before => {
			if (before === file) delivered.push(before);
		}),
	];
	const warn = spyOn(logger, "warn");
	try {
		release!();
		expect(delivered).toEqual([file]);
		expect(warn.mock.calls.filter(([label]) => label === "Session writer change listener failed")).toHaveLength(1);
	} finally {
		for (const dispose of unsubscribe) dispose();
		warn.mockRestore();
	}
});

it("rejects a throwing enumerable Symbol accessor before journal admission", async () => {
	using dir = TempDir.createSync("@omp-symbol-accessor-rejection-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const before = manager.appendCustomEntry("baseline", "stable");
	const key = Symbol("unreadable");
	const cause = new Error("Symbol value unavailable");
	const input = Object.defineProperty({ text: "unadmitted row" }, key, {
		enumerable: true,
		get() {
			throw cause;
		},
	});
	const delivered: string[] = [];
	manager.onEntryAppended = entry => delivered.push(entry.id);
	try {
		let caught: unknown;
		try {
			manager.appendCustomEntry("symbol accessor", input);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect((caught as Error).cause).toBe(cause);
		expect((caught as Error).message).toContain("data.Symbol(unreadable)");
		expect(manager.getLeafId()).toBe(before);
		expect(manager.getEntries().map(entry => entry.id)).toEqual([before]);
		expect(delivered).toEqual([]);
		const rows = await readRows(manager, storage);
		expect(rows.find(row => row.id === before)?.data).toBe("stable");
		expect(rows.some(row => row.customType === "symbol accessor")).toBe(false);
	} finally {
		await manager.close();
	}
});
