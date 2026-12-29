// seed.ts: writes stored sessions into the private SQLite store through SqlSessionStorage of the tree SEED_TREE (the
// store's own write path; the program under test then reads the rows as it reads any stored session).
//   bun seed.ts dotdot <db> <A session file> <none|sib|up>
//       Writes a session B: a copy of A's transcript under a new session id, at a key that
//         none: <A's session dir>/../zz-outside/B.jsonl resolved (no `..` in the key; the control),
//         sib:  <A without .jsonl>/../B.jsonl                   (`..` climbs back to A's own session directory),
//         up:   <A without .jsonl>/../../zz-outside/B.jsonl     (`..` climbs above A's session directory).
//       Prints the key on stdout, as `KEY <key>`.
//   bun seed.ts scale <db> <A session file> <N>
//       Writes N other sessions (A's header version, one turn each) and one subagent transcript under each, in ten
//       other project directories beside A's session directory. Prints `SEEDED <rows>`.
import * as path from "node:path";
import { SQL } from "bun";

const [mode, db, a, arg] = process.argv.slice(2);
// The tree is chosen at run time (the tree under test, or the source tree for the published binary): no static import.
const { SqlSessionStorage } = await import(
	path.join(process.env.SEED_TREE!, "packages/coding-agent/src/session/sql-session-storage.ts")
);
const client = new SQL(`sqlite://${db}`);
const storage = await SqlSessionStorage.create({ client });
const text: string = await storage.readText(a);
const header = JSON.parse(text.split("\n").find(line => line.includes('"type":"session"')) ?? "{}") as {
	id?: string;
	version?: number;
};
if (!header.id) throw new Error(`no session header in ${a}`);

if (mode === "dotdot") {
	const stem = a.slice(0, -".jsonl".length);
	const key =
		arg === "up"
			? `${stem}/../../zz-outside/B.jsonl`
			: arg === "sib"
				? `${stem}/../B.jsonl`
				: path.resolve(path.dirname(a), "..", "zz-outside", "B.jsonl");
	await storage.writeText(key, text.split(header.id).join(crypto.randomUUID()));
	await storage.drain();
	console.log(`KEY ${key}`);
} else if (mode === "scale") {
	const root = path.dirname(path.dirname(a));
	const timestamp = new Date().toISOString();
	const transcript = (sid: string, prompt: string) =>
		`${[
			JSON.stringify({ type: "session", version: header.version, id: sid, timestamp, cwd: "/tmp" }),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: 1 },
			}),
			JSON.stringify({
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp,
				message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2 },
			}),
		].join("\n")}\n`;
	let rows = 0;
	for (let i = 0; i < Number(arg); i++) {
		const id = crypto.randomUUID();
		const file = path.join(root, `--other-project-${i % 10}--`, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
		await storage.writeText(file, transcript(id, `other session ${i}`));
		await storage.writeText(path.join(file.slice(0, -".jsonl".length), "Worker.jsonl"), transcript(crypto.randomUUID(), `worker ${i}`));
		rows += 2;
	}
	await storage.drain();
	console.log(`SEEDED ${rows}`);
} else {
	throw new Error("usage: seed.ts dotdot <db> <A> <none|sib|up> | scale <db> <A> <N>");
}
await storage.close?.();
await client.end();
