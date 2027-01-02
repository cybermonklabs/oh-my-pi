/**
 * `omp mv` of a project whose sessions a SQL store keeps: the command line.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { oneLine, omp } from "./project-move-cli-fixture";

const PACKAGE_DIR = path.join(import.meta.dir, "../..");

interface TargetModule {
	sqlStoreTarget(dsn: string, startDir: string, table?: string): unknown;
	sameStoreTarget(a: unknown, b: unknown): boolean;
}

/**
 * The store-target functions. The module is imported at run time, not by name, so on a build without it the rows
 * load and fail by their assertions instead of the file failing to load.
 */
async function targets(): Promise<TargetModule | undefined> {
	const module = (await import("@oh-my-pi/pi-coding-agent/session/project-move-sql").catch(() => undefined)) as
		| Partial<TargetModule>
		| undefined;
	return module?.sqlStoreTarget && module.sameStoreTarget ? (module as TargetModule) : undefined;
}

/** Whether connection string `a` read in directory `aDir` and `b` read in `bDir` reach the same store. */
async function same(a: string, aDir: string, b: string, bDir: string): Promise<boolean | "no module"> {
	const module = await targets();
	if (!module) return "no module";
	return module.sameStoreTarget(module.sqlStoreTarget(a, aDir), module.sqlStoreTarget(b, bDir));
}

const ATTEST_HELP =
	"Move sessions that older omp builds stored without a host scope as this host's. Use it only once every omp writing this profile runs this build or later; a false attestation moves another host's closed sessions away from it.";
const SKIP_ADMISSION =
	"Writers that skip admission (older omp builds, stores with claims: false) are not paused: a session one of them creates under the project while the move runs stays at the old directory, and rows it writes need --attest-unscoped later.";

describe("omp mv help", () => {
	it("M6 names --attest-unscoped with its false-attestation sentence and the writers the move does not pause", async () => {
		const { code, stdout, stderr } = await omp(["mv", "--help"], {}, PACKAGE_DIR);
		const help = oneLine(`${stdout}\n${stderr}`);
		expect({
			code,
			attestFlag: help.includes("--attest-unscoped"),
			attestText: help.includes(ATTEST_HELP),
			skipAdmission: help.includes(SKIP_ADMISSION),
		}).toEqual({ code: 0, attestFlag: true, attestText: true, skipAdmission: true });
	});
});

describe("omp mv store targets", () => {
	it("M4h3 the same relative SQLite path from two directories names two stores; M4h5 one file spelled three ways is one store", async () => {
		using temp = TempDir.createSync("@omp-mv-target-");
		const root = await fs.realpath(temp.path());
		const [one, two] = [path.join(root, "one"), path.join(root, "two")];
		await fs.mkdir(one);
		await fs.mkdir(two);
		await Bun.write(path.join(one, "sessions.db"), "");
		await Bun.write(path.join(two, "sessions.db"), "");
		await fs.symlink(path.join(one, "sessions.db"), path.join(root, "link.db"));
		expect({
			relativeInTwoDirs: await same("sqlite:sessions.db", one, "sqlite:sessions.db", two),
			relativeAndAbsolute: await same("sqlite:sessions.db", one, `sqlite://${path.join(one, "sessions.db")}`, two),
			throughSymlink: await same("file:link.db", root, "sqlite:sessions.db", one),
			memory: await same(":memory:", one, ":memory:", one),
			emptyPath: await same("sqlite:", one, "sqlite:", one),
			missingFile: await same("sqlite:absent.db", one, "sqlite:absent.db", one),
		}).toEqual({
			relativeInTwoDirs: false,
			relativeAndAbsolute: true,
			throughSymlink: true,
			memory: false,
			emptyPath: false,
			missingFile: false,
		});
	});

	it("M4h3 another user or query parameter names another server store; M4h5 parameter order and the default port do not", async () => {
		const dir = PACKAGE_DIR;
		const pg = "postgres://omp:one@db.example:5432/sessions?sslmode=disable&options=-csearch_path%3Da";
		const my = "mysql://omp:one@db.example/sessions?ssl=false&timezone=Z";
		expect({
			reordered: await same(
				pg,
				dir,
				"postgresql://omp:two@DB.example/sessions?options=-csearch_path%3Da&sslmode=disable",
				dir,
			),
			mysqlDefaultPort: await same(my, dir, "mariadb://omp@db.example:3306/sessions?timezone=Z&ssl=false", dir),
			otherUser: await same(
				pg,
				dir,
				"postgres://admin:one@db.example:5432/sessions?sslmode=disable&options=-csearch_path%3Da",
				dir,
			),
			otherSearchPath: await same(
				pg,
				dir,
				"postgres://omp:one@db.example:5432/sessions?sslmode=disable&options=-csearch_path%3Db",
				dir,
			),
			otherPort: await same(
				pg,
				dir,
				"postgres://omp:one@db.example:5433/sessions?sslmode=disable&options=-csearch_path%3Da",
				dir,
			),
			otherEngine: await same(my, dir, "postgres://omp:one@db.example:3306/sessions?ssl=false&timezone=Z", dir),
			noHost: await same("postgres:///sessions", dir, "postgres:///sessions", dir),
		}).toEqual({
			reordered: true,
			mysqlDefaultPort: true,
			otherUser: false,
			otherSearchPath: false,
			otherPort: false,
			otherEngine: false,
			noHost: false,
		});
	});
});
