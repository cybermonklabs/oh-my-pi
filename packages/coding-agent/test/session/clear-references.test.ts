import { expect, it } from "bun:test";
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

async function writeReferences(dir: TempDir, boundary: "compaction" | "reset") {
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
					richText: ["references ", { type: "image", n: 1, ref: index + 1 }, { type: "secret", id: secretId }],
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
