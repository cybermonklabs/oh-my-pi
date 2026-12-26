import { expect, it } from "bun:test";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";

const URL = process.env.OMP_TEST_REDIS_URL;
const A = "01a1f600-0000-7000-8000-00000000000a";
const B = "01a1f600-0000-7000-8000-00000000000b";
const P = "/sessions/project/current.jsonl";
const Q = "/sessions/elsewhere/moved.jsonl";
const header = (id: string) => `${JSON.stringify({ type: "session", id })}\n`;

async function fixture(run: (admin: RedisClient, prefix: string) => Promise<void>) {
	const admin = new RedisClient(URL!);
	const prefix = `redis-session-id-index-consistency:${crypto.randomUUID()}:`;
	try {
		await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
		await run(admin, prefix);
	} finally {
		await cleanupRedisPrefix(admin, prefix);
	}
}

it.skipIf(!URL)("a refused rewrite followed by a successful move keeps the stored header's id reachable", async () => {
	await fixture(async (admin, prefix) => {
		const original = await RedisSessionStorage.create({ client: admin, prefix });
		await original.writeText(P, header(A));
		const moverClient = new RedisClient(URL!);
		const user = `idxconsistency_${crypto.randomUUID().replaceAll("-", "")}`;
		const secret = crypto.randomUUID();
		await admin.send("ACL", ["SETUSER", user, "on", `>${secret}`, "~*", "+@all", "-set"]);
		const url = new globalThis.URL(URL!);
		url.username = user;
		url.password = secret;
		const refusedClient = new RedisClient(url.toString());
		try {
			const refused = await RedisSessionStorage.create({ client: refusedClient, prefix });
			let error = "";
			await refused.writeText(P, header(B)).catch(e => {
				error = String(e);
			});
			await refused.drain().catch(() => {});
			expect(error).not.toBe("");
			expect(await admin.get(`${prefix}file:${P}`)).toBe(header(A));
			const afterFailure = await admin.hgetall(`${prefix}ids`);
			const mover = await RedisSessionStorage.create({ client: moverClient, prefix });
			await mover.rename(P, Q);
			await mover.drain();
			const found = (await mover.findPathsById(A))?.map(r => r.path);
			const rows = await admin.hgetall(`${prefix}ids`);
			console.log(
				"REFUSAL_MOVE",
				JSON.stringify({ error, afterFailure, rows, body: await admin.get(`${prefix}file:${Q}`), found }),
			);
			expect(await admin.get(`${prefix}file:${Q}`)).toBe(header(A));
			expect(found).toEqual([Q]);
			expect(rows).toEqual({ [Q]: A });
		} finally {
			refusedClient.close();
			moverClient.close();
			await admin.send("ACL", ["DELUSER", user]);
		}
	});
});

it.skipIf(!URL)("full writes, split appends and fill apply JSON.parse's refusal to malformed JSON", async () => {
	await fixture(async (admin, prefix) => {
		const storage = await RedisSessionStorage.create({ client: admin, prefix });
		const line = header(A).slice(0, -1);
		const bodies = [
			["trailing NUL", `${line}\0\n`],
			["leading vertical tab", `\v${line}\n`],
			["leading form feed", `\f${line}\n`],
			["trailing vertical tab", `${line}\v\n`],
			["trailing form feed", `${line}\f\n`],
			["NUL then empty object", `${line}\0{}\n`],
		];
		const differences: unknown[] = [];
		for (let n = 0; n < bodies.length; n++) {
			const [name, body] = bodies[n];
			expect(() => JSON.parse(body)).toThrow();
			const paths = [0, 1, 2].map(i => `${P}.${n}.${i}`);
			await storage.writeText(paths[0], body);
			// Changed: a store loads no path when it opens, and openWriter is synchronous: load its path first.
			await storage.load({ paths: [paths[1]] });
			const writer = storage.openWriter(paths[1]);
			await writer.append(body.slice(0, -1));
			await writer.append("\n");
			await writer.close();
			const beforeFill = await Promise.all(paths.slice(0, 2).map(path => admin.hget(`${prefix}ids`, path)));
			await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
			await admin.set(`${prefix}file:${paths[2]}`, body);
			await admin.hset(`${prefix}meta`, paths[2], "1");
			await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
			const ids = [...beforeFill, await admin.hget(`${prefix}ids`, paths[2])];
			for (let i = 0; i < ids.length; i++) {
				if (ids[i] !== null) differences.push({ name, way: ["full", "append", "fill"][i], id: ids[i] });
			}
		}
		console.log("JSON_REFUSAL", JSON.stringify(differences));
		expect(differences).toEqual([]);
	});
});

// Changed: one rule gives a header nested more than 1,000 levels deep no row on every path (cjson's cap, which
// storedSessionHeader takes too), so the 1,100-level body gets none anywhere, and a body nested 1,000 levels deep,
// at the cap, gets its row on all three.
for (const [levels, row] of [
	[1100, false],
	[999, true],
] as const) {
	it.skipIf(!URL)(
		`a valid header nested ${levels + 1} levels deep gets the same row on full write, split append and fill`,
		async () => {
			await fixture(async (admin, prefix) => {
				const storage = await RedisSessionStorage.create({ client: admin, prefix });
				const body = `{"type":"session","id":"${A}","extra":${"[".repeat(levels)}0${"]".repeat(levels)}}\n`;
				expect(JSON.parse(body).id).toBe(A);
				await storage.writeText(P, body);
				// Changed: a store loads no path when it opens, and openWriter is synchronous: load its path first.
				await storage.load({ paths: [Q] });
				const writer = storage.openWriter(Q);
				await writer.append(body.slice(0, -1));
				await writer.append("\n");
				await writer.close();
				const beforeFill = await Promise.all([P, Q].map(path => admin.hget(`${prefix}ids`, path)));
				const old = `${P}.old`;
				await RedisSessionStorage.disablePathIndex({ client: admin, prefix });
				await admin.set(`${prefix}file:${old}`, body);
				await admin.hset(`${prefix}meta`, old, "1");
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
				const fillRow = await admin.hget(`${prefix}ids`, old);
				const rows = await admin.hgetall(`${prefix}ids`);
				console.log("DEEP_HEADER", levels + 1, JSON.stringify({ beforeFill, fillRow, rows }));
				expect({ beforeFill, fillRow, rows }).toEqual(
					row
						? { beforeFill: [A, A], fillRow: A, rows: { [P]: A, [Q]: A, [old]: A } }
						: { beforeFill: [null, null], fillRow: null, rows: {} },
				);
			});
		},
	);
}
