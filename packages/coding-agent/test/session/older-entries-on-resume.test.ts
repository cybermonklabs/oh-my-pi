/**
 * What a resumed session takes over from entries before its newest compaction's cut, whose bodies the open leaves in
 * the cold store: the secrets it may use, the wire ids it must not give out again and the to-do list come from its own
 * branch, a route's cooldown from any branch of the file. The session's other branch, which was left, names a secret,
 * a higher wire id and a newer to-do list of its own. An extension reads all of those entries as soon as it starts.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { UserSecretStore } from "@oh-my-pi/pi-coding-agent/secrets/store";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { MODEL_COOLDOWN_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { type SessionEntry, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { openTestSqlClient } from "../helpers/sql-session-storage";
import {
	assistant,
	generateSession,
	KiB,
	MiB,
	type OpenedSession,
	openAgentSession,
	user,
} from "./resume-tail-fixture";

const COOLED_ROUTE = "anthropic/claude-sonnet-4-6";
const COOLED_UNTIL = Date.now() + 60 * 60_000;

function ask(session: SessionManager, text: string, richText: readonly RichTextPart[]): string {
	return session.appendMessage({ ...user(text), richText });
}

function skill(session: SessionManager, attribution: "user" | "agent", secretId: string): void {
	const details = { name: "review", path: "/skills/review", argsRichText: [{ type: "secret", id: secretId }] };
	session.appendCustomMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, "follow the review skill", true, details, attribution);
}

async function writeSession(dir: string): Promise<string> {
	const session = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	session.appendModelChange("anthropic/claude-opus-5-5");
	const first = ask(session, "compare the attachments", [
		"compare ",
		{ type: "image", n: 1, ref: 3 },
		" with ",
		{ type: "video", n: 1, ref: 2 },
		" and ",
		{ type: "paste", n: 1, ref: 4, wrapped: true, content: ["notes for ", { type: "secret", id: "deploy-token" }] },
	]);
	skill(session, "user", "review-key");
	skill(session, "agent", "agent-key");
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
		phases: [
			{
				name: "Build",
				tasks: [
					// A status since removed, which a session written before still holds.
					{ content: "Wire setup", status: "blocked" },
					{ content: "Ship it", status: "pending" },
				],
			},
		],
	});
	const taken = session.appendMessage(assistant("compared", "anthropic"));

	session.branch(first);
	ask(session, "the request that was left", [
		{ type: "image", n: 1, ref: 9 },
		{ type: "secret", id: "left-token" },
	]);
	session.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
		phases: [{ name: "Left", tasks: [{ content: "Left behind", status: "pending" }] }],
	});
	session.appendCustomEntry(MODEL_COOLDOWN_ENTRY_TYPE, {
		route: COOLED_ROUTE,
		untilMs: COOLED_UNTIL,
		cause: "rate limited",
		rateLimited: true,
	});

	session.branch(taken);
	const kept = session.appendMessage(user("go on"));
	session.appendMessage(assistant("done", "anthropic"));
	session.appendCompaction("summary", undefined, kept, 1000);
	session.appendMessage(user("after the compaction"));
	session.appendMessage(assistant("answered", "anthropic"));
	await session.close();
	return session.getSessionFile()!;
}

/** `check` on the session of {@link writeSession}, resumed in a new `AgentSession`. */
async function resumed(check: (opened: OpenedSession, dir: string) => Promise<void> | void): Promise<void> {
	using dir = TempDir.createSync("@omp-older-entries-on-resume-");
	const file = await writeSession(dir.path());
	const store = await UserSecretStore.open(dir.path());
	try {
		for (const id of ["deploy-token", "review-key", "agent-key", "left-token"]) store.set(id, `the value of ${id}`);
	} finally {
		store.close();
	}
	const opened = await openAgentSession(file, dir.path(), new FileSessionStorage());
	try {
		await check(opened, dir.path());
	} finally {
		await opened.close();
	}
}

describe("a resumed session with a compaction and a branch that was left", () => {
	it(
		"may use the saved secrets its own requests and user-invoked skills name, and no others",
		() =>
			resumed(({ session }) => {
				const granted = session.obfuscator?.getNamedSecrets().map(({ id }) => id);
				expect(granted?.sort()).toEqual(["deploy-token", "review-key"]);
			}),
		60_000,
	);

	it(
		"numbers the next image, video and attachment past the wire ids its branch bound",
		() =>
			resumed(async ({ session }) => {
				await session.prompt("compare again", {
					richText: [
						"compare again ",
						{ type: "image", n: 1 },
						" with ",
						{ type: "video", n: 1 },
						" and ",
						{ type: "paste", n: 1, wrapped: true, content: "the newer notes" },
					],
				});
				const sent = session.messages.findLast(message => message.role === "user");
				if (sent?.role !== "user") throw new Error("Expected the submitted request");
				const refs = sent.richText?.flatMap(part =>
					typeof part !== "string" && (part.type === "image" || part.type === "video" || part.type === "paste")
						? [`${part.type} ${part.ref}`]
						: [],
				);
				expect(refs).toEqual(["image 4", "video 3", "paste 5"]);
			}),
		60_000,
	);

	it(
		"shows and changes its branch's to-do list through /todo, a task saved as blocked now pending",
		() =>
			resumed(async ({ session, manager }, dir) => {
				const output: string[] = [];
				const run = (command: string) =>
					executeAcpBuiltinSlashCommand(command, {
						session,
						sessionManager: manager,
						settings: session.settings,
						cwd: dir,
						output: text => {
							output.push(text);
						},
						refreshCommands: () => {},
						reloadPlugins: async () => {},
					});
				await run("/todo");
				await run("/todo done Wire setup");
				await run("/todo");
				expect(output[0]).toBe("# Build\n- [ ] Wire setup\n- [ ] Ship it");
				expect(output.at(-1)).toContain("- [x] Wire setup");
			}),
		60_000,
	);

	it(
		"keeps a route cooling that a turn on the left branch recorded",
		() =>
			resumed(({ session }) => {
				expect(session.modelRegistry.selectorSuppression(COOLED_ROUTE)).toMatchObject({
					untilMs: COOLED_UNTIL,
					cause: "rate limited",
					rateLimited: true,
				});
			}),
		60_000,
	);
});

/** Where a test keeps its session. */
const STORES: Record<string, (dir: string) => Promise<{ storage: SessionStorage; close(): Promise<void> }>> = {
	"file storage": async () => ({ storage: new FileSessionStorage(), close: async () => {} }),
	"SQLite SQL storage": async dir => {
		const client = openTestSqlClient(`sqlite://${path.join(dir, "sessions.db")}`);
		return { storage: await SqlSessionStorage.create({ client }), close: () => client.close() };
	},
};

/** Where an entry stands and what it says, the same of a stored line and of the entry a load makes of it. */
function placeAndText(entry: SessionEntry) {
	let text: unknown;
	if (entry.type === "message" && "content" in entry.message) text = entry.message.content;
	else if (entry.type === "compaction") text = entry.summary;
	return { id: entry.id, parentId: entry.parentId, type: entry.type, text };
}

describe("an extension's session_start hook in a resumed session", () => {
	for (const [name, open] of Object.entries(STORES)) {
		// If this regresses, a plugin that keeps a record of the session from its start records only its end.
		it(`reads every entry of a long compacted session, whole, from ${name}`, async () => {
			using dir = TempDir.createSync("@omp-session-start-entries-");
			const generated = await generateSession(dir.join("generated"), 1.25 * MiB, { lastBefore: 300 * KiB });
			const text = await Bun.file(generated.file).text();
			const stored = text
				.split("\n")
				.filter(line => line !== "")
				.map(line => JSON.parse(line) as { type: string })
				.filter(line => line.type !== "session" && line.type !== "title")
				.map(line => placeAndText(line as SessionEntry));
			expect(stored.length).toBeGreaterThan(300);
			const store = await open(dir.path());
			try {
				const file = dir.join("sessions", path.basename(generated.file));
				await store.storage.writeText(file, text);
				let atStart: ReturnType<typeof placeAndText>[] | undefined;
				const hook: ExtensionFactory = pi => {
					pi.on("session_start", (_event, ctx) => {
						atStart = ctx.sessionManager.getEntries().map(placeAndText);
					});
				};
				const opened = await openAgentSession(file, dir.path(), store.storage, { extensions: [hook] });
				try {
					expect(opened.manager.coldStoreStats().coldEntries).toBeGreaterThan(stored.length / 2);
					const errors: unknown[] = [];
					await initializeExtensions(opened.session, {
						reportSendError: (_action, error) => errors.push(error),
						reportRuntimeError: error => errors.push(error),
					});
					expect(errors).toEqual([]);
					// The session writes its own entries behind the stored ones as it opens.
					expect(atStart?.slice(0, stored.length)).toEqual(stored);
				} finally {
					await opened.close();
				}
			} finally {
				await store.close();
			}
		}, 60_000);
	}
});
