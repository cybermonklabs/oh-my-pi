import { describe, expect, it } from "bun:test";
import { FORK_CONFLICT_CUSTOM_TYPE, projectWithheld } from "@oh-my-pi/pi-utils/session-reader-projection";

const disputed = {
	type: "message",
	id: "m1",
	parentId: null,
	timestamp: "2026-11-01T00:00:00.000Z",
	message: { role: "user", content: "the disputed request" },
};
const conflict = {
	type: "custom",
	customType: FORK_CONFLICT_CUSTOM_TYPE,
	id: "c1",
	parentId: "m1",
	timestamp: "2026-11-01T00:00:00.000Z",
	data: { conflictId: "k1", entryId: "m1", journal: { path: "/left.jsonl", sessionId: "left" }, linePosition: 0 },
};

describe("a custom entry of a kind the projection does not know, while a conflict is open", () => {
	it("is kept as it is where its data names no withheld entry", () => {
		const notes = {
			type: "custom",
			customType: "experimental_context_notes",
			id: "n1",
			parentId: "c1",
			timestamp: "2026-11-01T00:00:00.000Z",
			data: { version: 1, text: "the notebook" },
		};
		expect(projectWithheld([disputed, conflict, notes])[2]).toBe(notes);
	});

	it("is withheld where its data names a withheld entry", () => {
		const record = {
			type: "custom",
			customType: "test.unknown-record",
			id: "r1",
			parentId: "c1",
			timestamp: "2026-11-01T00:00:00.000Z",
			data: { targets: [{ entryId: "m1", copy: "the disputed request" }] },
		};
		expect(projectWithheld([disputed, conflict, record])[2]).toEqual({
			id: "r1",
			parentId: "c1",
			timestamp: "2026-11-01T00:00:00.000Z",
			type: "custom",
			customType: "test.unknown-record",
			data: { withheld: "Record withheld because its target could not be resolved." },
		});
	});
});
