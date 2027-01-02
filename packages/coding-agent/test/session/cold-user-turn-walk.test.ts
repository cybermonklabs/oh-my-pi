/**
 * A new prompt marks the entries back to the previous request as holding a user turn. A long session run by
 * agents holds thousands of custom messages since its last request; each is cold, and its `content` and `details`
 * live in the store. The walk asks each whether it is a user's request, and a cold one says no from its mark.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { BTW_INJECT_MESSAGE_TYPE, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { CURRENT_SESSION_VERSION, type CustomMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isUserRequestEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BODY = "x".repeat(4096);
/** Custom messages since the last request: more than the eight records a store keeps parsed. */
const NOTICES = 48;

function usage() {
	return {
		input: 10,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 20,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * A session whose last request `u1` is followed by {@link NOTICES} custom messages agents sent (IRC messages and job
 * notices), then a reply, and a compaction that keeps from that reply: the custom messages go cold at open.
 */
function sessionText(cwd: string): string {
	const lines: object[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: path.basename(cwd), timestamp: TIMESTAMP, cwd },
	];
	let parentId: string | null = null;
	const add = (type: string, id: string, fields: object) => {
		lines.push({ type, id, parentId, timestamp: TIMESTAMP, ...fields });
		parentId = id;
	};
	const reply = (id: string) =>
		add("message", id, {
			message: {
				role: "assistant",
				content: [{ type: "text", text: `${id} ${BODY}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: usage(),
				stopReason: "stop",
				timestamp: 2,
			},
		});
	add("message", "u1", {
		message: { role: "user", content: [{ type: "text", text: "start" }], attribution: "user", timestamp: 1 },
	});
	reply("a1");
	for (let n = 1; n <= NOTICES; n++) {
		add("custom_message", `m${n}`, {
			customType: n % 2 === 0 ? "irc:incoming" : "async-notify",
			content: `notice ${n} ${BODY}`,
			display: true,
			details: { from: "peer", fromParent: n % 4 === 0 },
			attribution: "agent",
		});
	}
	reply("a2");
	add("compaction", "c1", { summary: `c1 ${BODY}`, firstKeptEntryId: "a2", tokensBefore: 1000 });
	reply("a3");
	return lines.map(line => `${JSON.stringify(line)}\n`).join("");
}

describe("a new prompt reads no record of the cold custom messages before it", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it("appends a prompt after many cold custom messages agents sent without reading one back", async () => {
		const dir = TempDir.createSync("@omp-cold-user-turn-walk-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "sessions", "session.jsonl");
		await Bun.write(file, sessionText(dir.path()));
		const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		const notices = Array.from({ length: NOTICES }, (_, index) => manager.getEntry(`m${index + 1}`)!);
		expect(notices.filter(entry => !isColdEntry(entry))).toEqual([]);

		const before = manager.coldStoreStats().materializations;
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "next" }],
			attribution: "user",
			timestamp: 3,
		});
		expect(manager.coldStoreStats().materializations - before).toBe(0);
		// The notices are still cold, so the count above could see a read of each.
		expect(notices.filter(entry => !isColdEntry(entry))).toEqual([]);
	});

	it("answers each cold custom message as the whole one does, reading a record only for a request", () => {
		using dir = TempDir.createSync("@omp-cold-user-request-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const message = (customType: string, attribution: "user" | "agent", content: unknown = BODY) =>
				({
					type: "custom_message",
					id: "message",
					parentId: null,
					timestamp: TIMESTAMP,
					customType,
					content,
					display: true,
					details: { fromParent: true },
					attribution,
				}) as CustomMessageEntry;
			const builds: { name: string; build: () => CustomMessageEntry; request: boolean }[] = [
				{ name: "an IRC message", build: () => message("irc:incoming", "agent"), request: false },
				{ name: "a job notice", build: () => message("async-notify", "agent"), request: false },
				{
					name: "an agent's skill prompt",
					build: () => message(SKILL_PROMPT_MESSAGE_TYPE, "agent"),
					request: false,
				},
				{ name: "a user's skill prompt", build: () => message(SKILL_PROMPT_MESSAGE_TYPE, "user"), request: true },
				{ name: "a collab peer's prompt", build: () => message(COLLAB_PROMPT_MESSAGE_TYPE, "user"), request: true },
				{ name: "a user's side question", build: () => message(BTW_INJECT_MESSAGE_TYPE, "user"), request: true },
				{
					name: "a collab peer's prompt whose content cannot be sent",
					build: () => message(COLLAB_PROMPT_MESSAGE_TYPE, "user", { text: BODY }),
					request: false,
				},
			];
			for (const { name, build, request } of builds) {
				const whole = build();
				const cold = build();
				expect(
					convertToColdEntry(cold, () => store, { imagesExternalized: true }),
					name,
				).toBe(true);
				const before = store.materializations;
				expect(isUserRequestEntry(whole), name).toBe(request);
				expect(isUserRequestEntry(cold), name).toBe(request);
				// Only an entry the mark says opens a user turn reads its record, to check its content.
				const opens = isUserRequestEntry({ ...whole, content: "" } as CustomMessageEntry);
				expect({ name, reads: store.materializations - before }).toEqual({ name, reads: opens ? 1 : 0 });
			}
		} finally {
			store.close();
		}
	});
});
