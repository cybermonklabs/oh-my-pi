/**
 * A prefix-bound GPT-6.2 session blanks no tool result it has sent: not in a turn's prune, not in the idle flush, not
 * after a model switch, and not when every request is exceptional. Opus and GPT-6.1 are the control rows.
 */
import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SHAKE_DELTA_TYPE, type ShakeDelta } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { TempDir } from "@oh-my-pi/pi-utils";
import { pinSnapshotHost } from "../../helpers/snapshot-host";
import {
	APPEND_ONLY_TARGETS,
	call,
	captureRequests,
	committedHeads,
	credentialHook,
	defaultSettings,
	expectInputSequence,
	expectSequence,
	findModel,
	GPT61,
	GPT62,
	inventory,
	logical,
	ROW_TIMEOUT_MS,
	stepClockAfterNextReply,
	type Row,
	type WireRequest,
	withSession,
	writeModels,
} from "./harness";

/**
 * The tool results on the session's branch that a prune blanked: by a `prunedAt` marker, or by a prune in a
 * shake delta, which is how the stale-result pass records one.
 */
function prunedResults(session: AgentSession) {
	const branch = session.sessionManager.getBranch();
	const shaken = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== SHAKE_DELTA_TYPE) continue;
		for (const op of (entry.data as ShakeDelta).ops) if (op.kind === "prune") shaken.add(op.entryId);
	}
	return branch.filter(
		entry =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			(entry.message.prunedAt !== undefined || shaken.has(entry.id)),
	);
}

for (const idle of [false, true]) {
	inventory(idle ? "idle-flush" : "per-turn-prune", () => {
		return {
			count: idle ? 6 : 4,
			options: { settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }) },
			reply(_request, turn, messages) {
				if (turn === 1 || turn === (idle ? 3 : 2))
					return call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" });
				return undefined;
			},
			async drive(fixture) {
				const { session, dir } = fixture;
				await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
				if (!idle) {
					await session.prompt("Read the same file twice in this run.");
					await session.prompt("Continue using both read results.");
					return;
				}
				await session.prompt("Read the fixture.");
				// Keep the stale result outside the 8,000-token warm prune window.
				await session.prompt(
					`Read the fixture again.\n${"Retain this separation from the first tool result. ".repeat(1100)}`,
				);
				stepClockAfterNextReply(fixture, 91);
				await session.prompt("Check the retained results before maintenance.");
				await session.prompt("Resume after the idle flush interval.");
			},
			assert(requests, { session }) {
				const requests62 = logical(requests);
				const firstResult = requests62[1];
				const secondResult = requests62[idle ? 3 : 2];
				const later = requests62.at(-1);
				const outputs = (request: WireRequest) =>
					request.input?.filter(item => item.type === "function_call_output");
				expect(JSON.stringify(outputs(firstResult!)), "first read result was not delivered").toContain(
					"The original read result.",
				);
				expect(outputs(secondResult!), "both read calls did not return outputs").toHaveLength(2);
				expect(outputs(later!), "a read result was blanked").toEqual(outputs(secondResult!));
				expect(prunedResults(session), "a prunedAt marker was persisted").toEqual([]);
			},
		};
	});
}

// A switch away from GPT-6.2 sends a request to a model the rows treat as a control. This row checks only the
// GPT-6.2 requests around it, so it takes no control snapshot.
for (const target of APPEND_ONLY_TARGETS) {
	it(
		`a prune after a model switch keeps the kept prefix / ${target.name}`,
		async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			await writeModels(dir, target);
			const capture = captureRequests((_request, turn) =>
				turn === 1 || turn === 3
					? call(turn, false, "read", { i: "Read the fixture", path: "note.txt" })
					: undefined,
			);
			const restoreHost = pinSnapshotHost();
			try {
				await withSession(
					dir,
					target,
					{ settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }) },
					async ({ session, registry }) => {
						await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
						await session.prompt("Read the fixture.");
						await session.prompt("Read the fixture again.");
						await session.setModel(findModel(registry, GPT61));
						await session.prompt("Continue on a model that keeps no prefix.");
						await session.setModel(findModel(registry, target.model));
						await session.prompt("Return to GPT-6.2.");
						expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
						expect(
							capture.requests.map(request => request.body.model),
							"model stints",
						).toEqual([GPT62, GPT62, GPT62, GPT62, GPT61, GPT62]);
						expect(prunedResults(session), "a tool result was blanked while GPT-6.2 kept its prefix").toEqual([]);
						expectSequence(logical(capture.requests));
					},
					() => undefined,
				);
			} finally {
				capture.restore();
				restoreHost();
			}
		},
		ROW_TIMEOUT_MS,
	);
}

/** Every request carries credential tools, so every request is exceptional; the read results then sit idle. */
function everyRequestExceptional(assert: NonNullable<Row["assert"]>): Row {
	return {
		count: 6,
		customPrefix: true,
		options: {
			extensions: [credentialHook(() => true)],
			settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }),
		},
		reply(_request, turn, messages) {
			if (turn === 1 || turn === 3) return call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" });
			return undefined;
		},
		async drive(fixture) {
			const { session, dir } = fixture;
			await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
			await session.prompt("Read the fixture.");
			// Keep the stale result outside the 8,000-token warm prune window.
			await session.prompt(
				`Read the fixture again.\n${"Retain this separation from the first tool result. ".repeat(1100)}`,
			);
			stepClockAfterNextReply(fixture, 91);
			await session.prompt("Check the retained results before maintenance.");
			await session.prompt("Resume after the idle flush interval.");
		},
		assert,
	};
}

inventory(
	"every request exceptional: the idle flush blanks no tool result",
	() =>
		everyRequestExceptional((requests, { session }) => {
			expect(prunedResults(session), "a tool result was blanked while the session kept its leading items").toEqual(
				[],
			);
			expectInputSequence(logical(requests));
		}),
	APPEND_ONLY_TARGETS,
);

inventory(
	"every request exceptional: no credential request records a head",
	() =>
		everyRequestExceptional((_requests, { session }) => {
			expect(committedHeads(session), "a credential request recorded a head").toEqual([]);
		}),
	APPEND_ONLY_TARGETS,
	"release 2: the head is recorded when the credential request is sent; the requests that follow are the same as in 18.18.6",
);
