/**
 * The seeder's first step, run in a clean environment whose HOME is the
 * fixture's own (see `seed.ts`): the seeding tree's own
 * `SqlSessionStorage.create({ createTable: true })` makes the tables, then
 * the role's sessions, and a few sessions of one other project, are written
 * through the store API, the way the session manager writes them: a full
 * write of the title slot and header, a batch, then one append per line. Each
 * session has subagent files (`<stem>/<Agent>.jsonl`, some nested), some an
 * advisor file, some a blob reference, and each directory one `current.jsonl`.
 *
 * Usage (from seed.ts): bun seed-store.ts <spec.json>; prints one JSON line.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SQL } from "bun";
import type * as StoreModule from "../../src/session/sql-session-storage";

export interface SeedStoreSpec {
	tree: string;
	dsn: string;
	roleCwd: string;
	roleDir: string;
	roleSessions: number;
	otherCwd: string;
	otherDir: string;
	otherSessions: number;
}

export interface SeedStoreResult {
	roleFiles: number;
	otherFiles: number;
	roleStored: { id: string; path: string };
	otherStored: { id: string; path: string };
	roleCurrent: { id: string; path: string };
	blobs: number;
}

const MODEL = "harness/harness-model";
const AGENT_NAMES = ["Explorer", "Reviewer", "Planner", "Builder", "Tester", "Scout"];
const RUNTIME = { version: "seed", commit: "seed" };

function entryId(): string {
	return crypto.getRandomValues(new Uint8Array(4)).reduce((hex, byte) => hex + byte.toString(16).padStart(2, "0"), "");
}

function fileTime(ms: number): string {
	return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

/** The 256-byte title slot a session file starts with. */
function titleSlot(at: string): string {
	const unpadded = JSON.stringify({ type: "title", v: 1, title: "", updatedAt: at, pad: "" });
	return `${JSON.stringify({ type: "title", v: 1, title: "", updatedAt: at, pad: " ".repeat(255 - unpadded.length) })}\n`;
}

/** The lines of one transcript after its header: the head batch, then one line per append. */
function transcript(options: {
	at: number;
	user: string;
	assistant: string;
	toolCall?: { agent: string; blob?: string };
}): { batch: string[]; appends: string[] } {
	let parent: string | null = null;
	const line = (entry: Record<string, unknown>) => {
		const id = entryId();
		const text = JSON.stringify({
			...entry,
			id,
			parentId: parent,
			timestamp: new Date(options.at).toISOString(),
			runtime: RUNTIME,
		});
		parent = id;
		return `${text}\n`;
	};
	const batch = [
		line({ type: "model_change", model: MODEL, resolvedModelIsFallback: false }),
		line({ type: "thinking_level_change", thinkingLevel: "off" }),
	];
	const appends = [
		line({
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: options.user }],
				attribution: "user",
				timestamp: options.at,
			},
		}),
	];
	if (options.toolCall) {
		const callId = `call_${entryId()}`;
		appends.push(
			line({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: callId,
							name: "task",
							arguments: { agent: "task", tasks: [{ name: options.toolCall.agent, task: options.user }] },
						},
					],
					provider: "harness",
					model: "harness-model",
					stopReason: "toolUse",
					timestamp: options.at,
				},
			}),
			line({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "task",
					content: [
						{
							type: "text",
							text: `Spawned agent \`${options.toolCall.agent}\`.${options.toolCall.blob ? ` Screenshot blob:sha256:${options.toolCall.blob}` : ""}`,
						},
					],
					isError: false,
					timestamp: options.at,
				},
			}),
		);
	}
	appends.push(
		line({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: options.assistant }],
				provider: "harness",
				model: "harness-model",
				stopReason: "stop",
				timestamp: options.at,
			},
		}),
		line({ type: "custom", customType: "session_exit", data: { reason: "dispose", kind: "normal" } }),
	);
	return { batch, appends };
}

async function writeSession(
	storage: StoreModule.SqlSessionStorage,
	file: string,
	header: Record<string, unknown>,
	lines: { batch: string[]; appends: string[] },
): Promise<void> {
	const at = String(header.timestamp);
	await storage.writeTextAtomic(file, `${titleSlot(at)}${JSON.stringify(header)}\n`);
	const writer = storage.openWriter(file);
	// The indexed store's writer has appendSync: lines queued together go to the backend as one batch.
	for (const line of lines.batch) {
		if (!writer.appendSync) throw new Error("the store's writer has no appendSync");
		writer.appendSync(line);
	}
	await writer.flush();
	for (const line of lines.appends) await writer.append(line);
	await writer.close();
}

/** One session with its subagents (some nested) and, for some, an advisor; returns the files written. */
async function writeSessionTree(
	storage: StoreModule.SqlSessionStorage,
	options: { file: string; id: string; cwd: string; at: number; index: number; blob?: string },
): Promise<number> {
	const { file, id, cwd, at, index } = options;
	const agents = 1 + (index % 2);
	const first = AGENT_NAMES[index % AGENT_NAMES.length];
	const header = { type: "session", version: 3, id, timestamp: new Date(at).toISOString(), cwd };
	await writeSession(
		storage,
		file,
		header,
		transcript({
			at,
			user: `Role turn ${index}: look at the build and report what fails.`,
			assistant: `Turn ${index} done: the build passes after the fix in the parser.`,
			toolCall: { agent: first, blob: options.blob },
		}),
	);
	const stem = file.slice(0, -".jsonl".length);
	let files = 1;
	for (let a = 0; a < agents; a++) {
		const agent = AGENT_NAMES[(index + a) % AGENT_NAMES.length];
		const childAt = at + 1000 * (a + 1);
		const childFile = path.join(stem, `${agent}.jsonl`);
		const childHeader = {
			type: "session",
			version: 3,
			id: Bun.randomUUIDv7("hex", childAt),
			timestamp: new Date(childAt).toISOString(),
			cwd,
			parentSession: file,
		};
		await writeSession(
			storage,
			childFile,
			childHeader,
			transcript({ at: childAt, user: `Subtask of turn ${index}.`, assistant: "done" }),
		);
		files++;
		if (index % 4 === 0 && a === 0) {
			const nestedAt = childAt + 500;
			const nestedFile = path.join(stem, agent, `${agent}.Helper.jsonl`);
			const nestedHeader = {
				type: "session",
				version: 3,
				id: Bun.randomUUIDv7("hex", nestedAt),
				timestamp: new Date(nestedAt).toISOString(),
				cwd,
				parentSession: childFile,
			};
			await writeSession(
				storage,
				nestedFile,
				nestedHeader,
				transcript({ at: nestedAt, user: "Nested subtask.", assistant: "done" }),
			);
			files++;
		}
	}
	if (index % 5 === 0) {
		const advisorAt = at + 200;
		const advisorHeader = {
			type: "session",
			version: 3,
			id: Bun.randomUUIDv7("hex", advisorAt),
			timestamp: new Date(advisorAt).toISOString(),
			cwd,
		};
		await writeSession(
			storage,
			path.join(stem, "__advisor.jsonl"),
			advisorHeader,
			transcript({ at: advisorAt, user: "Review the turn.", assistant: "No issue; continue." }),
		);
		files++;
	}
	return files;
}

/** Sessions of one project directory: `count` named sessions (newest last) and one `current.jsonl`. */
async function writeProject(
	storage: StoreModule.SqlSessionStorage,
	client: SQL,
	options: { dir: string; cwd: string; count: number; endMs: number; blobEvery: number },
): Promise<{
	files: number;
	newest: { id: string; path: string };
	current: { id: string; path: string };
	blobs: number;
}> {
	let files = 0;
	let blobs = 0;
	let newest = { id: "", path: "" };
	const stepMs = 37 * 60 * 1000;
	for (let i = 0; i < options.count; i++) {
		const at = options.endMs - (options.count - i) * stepMs;
		const id = Bun.randomUUIDv7("hex", at);
		const file = path.join(options.dir, `${fileTime(at)}_${id}.jsonl`);
		let blob: string | undefined;
		if (i % options.blobEvery === 0) {
			const bytes = Buffer.from(`harness blob ${id} `.repeat(16));
			blob = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
			await client.unsafe(
				"INSERT INTO public.omp_session_files_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES ($1, $2, $3, 'image/png', $4) ON CONFLICT (sha256) DO NOTHING",
				[blob, bytes, bytes.length, at],
			);
			blobs++;
		}
		files += await writeSessionTree(storage, { file, id, cwd: options.cwd, at, index: i, blob });
		newest = { id, path: file };
	}
	// A session resumed by path keeps writing current.jsonl: a file with no id in its name.
	const currentAt = options.endMs - 5 * 60 * 1000;
	const currentId = Bun.randomUUIDv7("hex", currentAt);
	const currentFile = path.join(options.dir, "current.jsonl");
	files += await writeSessionTree(storage, {
		file: currentFile,
		id: currentId,
		cwd: options.cwd,
		at: currentAt,
		index: options.count + 1,
	});
	return { files, newest, current: { id: currentId, path: currentFile }, blobs };
}

export async function seedStore(spec: SeedStoreSpec): Promise<SeedStoreResult> {
	// The seeding tree is a parameter: its own store makes the tables, so the module path is chosen at run time.
	const module = (await import(
		path.join(spec.tree, "packages/coding-agent/src/session/sql-session-storage.ts")
	)) as typeof StoreModule;
	const client = new SQL(spec.dsn, { max: 2, idleTimeout: 5 });
	try {
		const storage = await module.SqlSessionStorage.create({ client, createTable: true, claims: false });
		const now = Date.now();
		const role = await writeProject(storage, client, {
			dir: spec.roleDir,
			cwd: spec.roleCwd,
			count: spec.roleSessions,
			endMs: now - 60 * 60 * 1000,
			blobEvery: 10,
		});
		const other = await writeProject(storage, client, {
			dir: spec.otherDir,
			cwd: spec.otherCwd,
			count: spec.otherSessions,
			endMs: now - 3 * 60 * 60 * 1000,
			blobEvery: 7,
		});
		await storage.drain();
		return {
			roleFiles: role.files,
			otherFiles: other.files,
			roleStored: role.newest,
			otherStored: other.newest,
			roleCurrent: role.current,
			blobs: role.blobs + other.blobs,
		};
	} finally {
		await client.close();
	}
}

if (import.meta.main) {
	const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8")) as SeedStoreSpec;
	const result = await seedStore(spec);
	process.stdout.write(`${JSON.stringify(result)}\n`);
	process.exit(0);
}
