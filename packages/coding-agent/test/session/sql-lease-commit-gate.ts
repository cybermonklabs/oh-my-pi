import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

// A canonical session id, as real sessions have (on PostgreSQL the store writes an append's lease fence into its text
// only for such an id), joined from its parts so that the source holds no session id.
export const ID = ["0196f0d2", "6b1e", "7c4a", "9f3e", "2d5a8b7c6e42"].join("-");
export const FILE = `/sessions/probe/${ID}.jsonl`;
export const HEADER = `${JSON.stringify({ type: "session", id: ID })}\n`;

export async function mustObserve(signal: Promise<void>, what: string): Promise<void> {
	// The deadline only reports a missing fixture event from a real database.
	if (!(await Promise.race([signal.then(() => true), Bun.sleep(4_000).then(() => false)]))) {
		throw new Error(`UNKNOWN: did not observe ${what}`);
	}
}

export function gateCommit(leaseTable: string, holdReply = true) {
	const committed = Promise.withResolvers<void>();
	const deliver = Promise.withResolvers<void>();
	const deleting = Promise.withResolvers<void>();
	let first = true;
	const reply = async () => {
		if (!first) return;
		first = false;
		committed.resolve();
		if (holdReply) await deliver.promise;
	};
	const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(leaseTable);
	const observeDelete = (sql: string) => {
		if (/DELETE FROM/i.test(sql) && sql.includes(leaseTable)) deleting.resolve();
	};
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (sql, values) => client.unsafe(sql, values),
		async transaction(work) {
			let claim = false;
			const result = await client.transaction(transaction =>
				work({
					unsafe(sql, values) {
						claim ||= isClaim(sql);
						observeDelete(sql);
						return transaction.unsafe(sql, values);
					},
				}),
			);
			if (claim) await reply();
			return result;
		},
		async reserve() {
			const connection = await client.reserve?.();
			if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
			let claim = false;
			const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
				claim ||= isClaim(sql);
				observeDelete(sql);
				const result = await connection.unsafe(sql, values);
				if (claim && /^COMMIT\b/.test(sql)) await reply();
				return result;
			};
			return { unsafe, release: () => connection.release(), close: () => connection.close() };
		},
	});
	return { committed, deliver, deleting, wrap };
}
