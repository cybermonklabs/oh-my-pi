import { expect, it, spyOn } from "bun:test";
import { branchReferences } from "@oh-my-pi/pi-coding-agent/atoms/branch-references";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const BODY = "x".repeat(4096);
const HISTORY_COUNT = 200;
const REFERENCES = {
	atomRefs: { image: 200, video: 0, audio: 0, attachment: 0 },
	secretIds: ["skill-secret", "first-secret", "second-secret"],
};

async function writeReferences(dir: TempDir, boundary: "compaction" | "reset", richHistory = true) {
	const writer = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const olderIds: string[] = [];
	try {
		olderIds.push(
			writer.appendCustomMessageEntry(
				"skill-prompt",
				BODY,
				true,
				{
					name: "example",
					path: dir.join("SKILL.md"),
					lineCount: 1,
					richText: ["Use ", { type: "secret", id: "skill-secret" }],
				},
				"user",
			),
		);
		for (let index = 0; index < HISTORY_COUNT; index++) {
			const secretId = index % 2 === 0 ? "first-secret" : "second-secret";
			olderIds.push(
				writer.appendMessage({
					role: "user",
					content: `history ${index} ${BODY}`,
					richText: richHistory
						? ["references ", { type: "image", n: 1, ref: index + 1 }, { type: "secret", id: secretId }]
						: undefined,
					timestamp: index,
				}),
			);
		}
		if (boundary === "reset") writer.appendResetBoundary();
		const kept = writer.appendMessage({ role: "user", content: "kept request", timestamp: HISTORY_COUNT });
		if (boundary === "compaction") writer.appendCompaction("History summary", undefined, kept, 1000);
		await writer.ensureOnDisk();
		const file = writer.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return { file, olderIds };
	} finally {
		await writer.close();
	}
}

async function expectColdReferences(boundary: "compaction" | "reset"): Promise<void> {
	await using dir = await TempDir.create("branch-references-");
	const { file, olderIds } = await writeReferences(dir, boundary);
	const open = (coldStore: boolean) =>
		SessionManager.open(file, undefined, new FileSessionStorage(), {
			coldStore,
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
	const cold = await open(true);
	try {
		const coldIds = cold
			.getBranchView()
			.filter(isColdEntry)
			.map(entry => entry.id);
		expect(coldIds).toEqual(olderIds);
		expect(cold.coldStoreStats().materializations).toBe(0);

		expect(branchReferences(cold)).toEqual(REFERENCES);
		expect(cold.coldStoreStats().materializations).toBe(0);
	} finally {
		await cold.close();
	}
	const whole = await open(false);
	const expected = branchReferences(whole);
	await whole.close();
	expect(expected).toEqual(REFERENCES);
}

// Compaction already puts these messages in the store, so this case can catch a missing mark independently of reset cooling.
it("reads compacted branch references without materializing history", async () => {
	await expectColdReferences("compaction");
});

it("reads cleared branch references without materializing history", async () => {
	await expectColdReferences("reset");
});

it("walks cleared messages that carry no rich text without inspecting their message descriptors", async () => {
	await using dir = await TempDir.create("plain-branch-references-");
	const { file } = await writeReferences(dir, "reset", false);
	const cold = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		const messages = new Set(cold.getBranchView().filter(entry => entry.type === "message" && isColdEntry(entry)));
		expect(messages.size).toBe(HISTORY_COUNT);
		const descriptor = spyOn(Object, "getOwnPropertyDescriptor");
		try {
			expect(branchReferences(cold)).toEqual({
				atomRefs: { image: 0, video: 0, audio: 0, attachment: 0 },
				secretIds: ["skill-secret"],
			});
			expect(
				descriptor.mock.calls.filter(([target, key]) => key === "message" && messages.has(target)),
			).toHaveLength(0);
		} finally {
			descriptor.mockRestore();
		}
		expect(cold.coldStoreStats().materializations).toBe(0);
	} finally {
		await cold.close();
	}
});

it("reads a replaced cold message's references without reading its former body or probing the proxy", async () => {
	await using dir = await TempDir.create("replaced-branch-references-");
	const { file, olderIds } = await writeReferences(dir, "reset");
	const cold = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		const entry = cold.getEntry(olderIds.at(-1) ?? "");
		if (entry?.type !== "message" || !isColdEntry(entry)) throw new Error("Expected the last cold message");
		const replacement = new Proxy(
			{
				role: "user",
				content: "new message",
				richText: ["references ", { type: "image", n: 1, ref: 201 }, { type: "secret", id: "new-secret" }],
				timestamp: HISTORY_COUNT,
			},
			{
				has() {
					throw new Error("The branch walk must not probe a replacement proxy");
				},
			},
		);
		Object.defineProperty(entry, "message", {
			value: replacement,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		expect(branchReferences(cold)).toEqual({
			atomRefs: { image: 201, video: 0, audio: 0, attachment: 0 },
			secretIds: ["skill-secret", "first-secret", "second-secret", "new-secret"],
		});
		expect(cold.coldStoreStats().materializations).toBe(0);
	} finally {
		await cold.close();
	}
});
