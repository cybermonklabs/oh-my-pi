import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";

export interface SourceRevision {
	head: string;
	parents: string[];
	upstreamMain: string | null;
}

export interface SqlSiblingApplicability {
	backend: "SqlSessionStorage/postgres";
	revision: SourceRevision;
	sourceRoot: string;
	eligible: boolean;
	reason: string;
	factory: string;
	files: Array<{ path: string; state: "present" | "absent"; sha256?: string; reviewedSha256: string }>;
	routes: Array<{ source: string; gate: string; conclusion: string }>;
}

// Only these exact reviewed implementations authorize the automatic-repair exclusion.
// An absent file is recorded, not read from another workspace or cited as evidence.
const REVIEWED_SOURCES: Record<string, string> = {
	"session-manager.ts": "d89feaf700f0914196c48a1eb5995147a629eb837eaacec7346bd27785dae565",
	"sql-session-storage.ts": "48274c63769eab6e87e5c213807af75ecc39705011804cabc34e9da6c0aedf2f",
	"indexed-session-storage.ts": "64fe86732334a248b62d5cd5aa7c3c44323e3a180bc597a71f81e91a7c05dda0",
	"live-project-move.ts": "cb187d56612312ecaa420e5bac338ceae7ddce744a85cf32a471bb3ee9a55a3a",
};
const GATES =
	/claimSession|acquireSessionClaim|defersSyncPublish|#sessionOwnedElsewhere|#conflictedSessionFile|#recoverFromWriteConflict|#moveOffSessionFile|new SqlSessionStorage|extends IndexedSessionStorage|freezeProjectJournal|adoptProjectJournal/;

export async function captureSqlSiblingApplicability(
	root: string,
	revision: SourceRevision,
): Promise<SqlSiblingApplicability> {
	const files: SqlSiblingApplicability["files"] = [];
	const observed: Array<{ source: string; gate: string }> = [];
	for (const [name, reviewedSha256] of Object.entries(REVIEWED_SOURCES)) {
		const relative = `packages/coding-agent/src/session/${name}`;
		let text: string;
		try {
			text = await Bun.file(path.join(root, relative)).text();
		} catch (error) {
			if (!isEnoent(error)) throw error;
			files.push({ path: relative, state: "absent", reviewedSha256 });
			continue;
		}
		files.push({
			path: relative,
			state: "present",
			reviewedSha256,
			sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
		});
		for (const [index, line] of text.split("\n").entries()) {
			if (GATES.test(line)) observed.push({ source: `${relative}:${index + 1}`, gate: line.trim() });
		}
	}
	const eligible = files.every(file =>
		file.state === "present"
			? file.sha256 === file.reviewedSha256
			: path.basename(file.path) === "live-project-move.ts",
	);
	return {
		backend: "SqlSessionStorage/postgres",
		revision,
		sourceRoot: path.resolve(root),
		eligible,
		reason: eligible
			? "The reviewed concrete deferred SQL factory has no claimSession; ownership repair requires that claim, and every conflict-repair route returns through the defersSyncPublish gate. No native automatic sibling-repair route is reachable"
			: "The tested revision differs from the reviewed automatic sibling-route inventory; this evidence does not authorize not_applicable. Drive its native route or obtain a revision-specific source review",
		factory:
			"The tested host constructs its own SqlSessionStorage.create({client, adapter: postgres, table}); binary mode also requests the CLI's native claims option. Only the real SQL client is gated",
		files,
		routes: observed.map(gate => ({
			...gate,
			conclusion: eligible
				? "Actual gate in the fingerprint-matched reviewed implementation"
				: "Actual source observation only; not an automatic-repair exclusion",
		})),
	};
}
