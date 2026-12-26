/**
 * Converts an eval turn whose message writes, through its own `toJSON`, content without the eval call, while the
 * content it holds keeps a cyclic block, and posts what the readers of its marks answer: of the cold entry, of a copy,
 * and of its fields as the cold accessors read them back. Run in a worker, so a test can stop a conversion that never
 * ends.
 */
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, copyColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { assistantToolCallContent, isEvalActivityEntry } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import type { SessionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";

declare const self: Worker;

const BODY = "x".repeat(4096);

function answers(entry: SessionEntry) {
	if (entry.type !== "message") throw new Error("Expected a message entry");
	return {
		evalCall: isEvalActivityEntry(entry),
		toolCalls: assistantToolCallContent(entry).filter(block => block?.type === "toolCall"),
	};
}

const loop: Record<string, unknown> = { type: "text", text: BODY };
loop.self = loop;
const message = {
	role: "assistant",
	content: [{ type: "text", text: BODY }, loop, { type: "toolCall", id: "call-1", name: "eval", arguments: {} }],
	timestamp: 1,
	toJSON: () => ({ role: "assistant", content: [{ type: "text", text: BODY }], timestamp: 1 }),
};
const entry = {
	id: "call",
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	type: "message",
	message,
} as unknown as SessionMessageEntry;

using dir = TempDir.createSync("@omp-cold-mark-cycle-");
const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
try {
	const converted = convertToColdEntry(entry, () => store);
	const stored = answers({ ...entry, message: { ...entry.message } } as SessionEntry);
	self.postMessage({ converted, cold: answers(entry), copy: answers(copyColdEntry(entry)), stored });
} finally {
	store.close();
}
