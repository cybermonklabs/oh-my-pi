/**
 * Replay follows journal order (design 2: an entry's effective value applies its journal's records "in that
 * journal's order"): a later `tool_result_prune` wins over an earlier `entry_patch` of the same tool result, in the
 * manager and in the read-only transcript, and a later patch still wins over an earlier prune.
 */
import { expect, it } from "bun:test";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const PATCH = "patched tool output the later prune blanks";
const PRUNED = "later prune notice";
const LATER_PATCH = "tool output a patch after the prune sets";

type Order = "prune only" | "patch then prune" | "prune then patch";

for (const order of ["prune only", "patch then prune", "prune then patch"] as Order[]) {
	it(`replays the tool result's records in journal order on both readers (${order})`, async () => {
		using dir = TempDir.createSync("@omp-fork4b-r5-prune-order-");
		const storage = new FileSessionStorage();
		const file = dir.join("session.jsonl");
		const date = new Date();
		const at = date.getTime();
		const timestamp = date.toISOString();
		const result: SessionMessageEntry = {
			type: "message",
			id: "result",
			parentId: "call",
			timestamp,
			message: {
				role: "toolResult",
				toolCallId: "tool-use",
				toolName: "read",
				isError: false,
				timestamp: at + 1,
				content: [{ type: "text", text: "original tool result" }],
			},
		};
		const records: FileEntry[] = [
			{
				type: "session",
				id: "01a1f900-0000-7000-8000-0000000000d1",
				version: CURRENT_SESSION_VERSION,
				cwd: dir.path(),
				timestamp,
			},
			{
				type: "message",
				id: "prompt",
				parentId: null,
				timestamp,
				message: { role: "user", content: "visible prompt", timestamp: at },
			},
			{
				type: "message",
				id: "call",
				parentId: "prompt",
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tool-use", name: "read", arguments: { path: "fixture" } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: at,
				},
			},
			result,
		];
		const patch = (id: string, text: string): FileEntry => ({
			type: "custom",
			customType: "entry_patch",
			id,
			parentId: records.at(-1)!.id,
			timestamp,
			data: { patches: [{ entryId: result.id, message: { content: [{ type: "text", text }] } }] },
		});
		if (order === "patch then prune") records.push(patch("older-edit", PATCH));
		records.push({
			type: "custom",
			customType: "tool_result_prune",
			id: "prune",
			parentId: records.at(-1)!.id,
			timestamp,
			data: { results: [{ entryId: result.id, notice: PRUNED, prunedAt: at + 2 }] },
		});
		if (order === "prune then patch") records.push(patch("later-edit", LATER_PATCH));
		await storage.writeText(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		const expected = order === "prune then patch" ? LATER_PATCH : PRUNED;
		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			const saved = manager.getEntry(result.id);
			expect(saved?.type).toBe("message");
			const display = await loadSessionMessagesReadOnly(file, storage);
			const toolResult = display.find(message => message.role === "toolResult");
			expect(toolResult?.role).toBe("toolResult");
			expect({
				manager: JSON.stringify(saved).includes(expected),
				readOnly: JSON.stringify(toolResult).includes(expected),
				managerPatch: JSON.stringify(saved).includes(PATCH),
				readOnlyPatch: JSON.stringify(toolResult).includes(PATCH),
			}).toEqual({ manager: true, readOnly: true, managerPatch: false, readOnlyPatch: false });
		} finally {
			await manager.close();
		}
	});
}
