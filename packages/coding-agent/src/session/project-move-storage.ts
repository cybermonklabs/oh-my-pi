/**
 * The storage check `omp mv` makes before it changes anything. A move rewrites session files and this machine's
 * indexes, never the rows of a SQL session store, which stay keyed by the old directory. So the move refuses when a
 * session started in any directory it rebases would keep its transcript in a SQL store, and when it cannot tell.
 *
 * The check decides from configuration alone: it reads files, and opens no database, log or store. For each
 * directory it reads what a launch there reads, with the same precedence and trust:
 * - the environment: the mover's own as its launcher gave it, then the directory's `.env` and OMP's own `.env`
 *   files; for a start-up through Bun's runtime, first the dotenv files Bun autoloads, as it loads and expands
 *   them (`launchEnvsFor`, `bunAutoloadedEnv`). `OMP_SESSION_STORAGE` and `OMP_SESSION_SQL_DSN_FILE` there outrank
 *   every setting;
 * - the profile's `config.yml` (or `config.yaml`), else its legacy `settings.json`, which a launch would migrate
 *   into `config.yml` and this check only reads;
 * - the directory's own `.omp/settings.json` and `.omp/config.yml` (in a trusted project, not the home directory),
 *   left out where `disabledProviders` turns off the `native` provider that reads them;
 * - the `PI_CONFIG_FILES` overlays, with relative paths resolved against the directory as a launch there resolves
 *   them, then the `omp mv --config` overlays.
 * An `OMP_SESSION_STORAGE` the launcher gave decides for every directory at once, as no `.env` or setting outranks
 * it. A settings file that exists but cannot be read or parsed leaves the storage undecided, which refuses too.
 *
 * The directories are the move's roots, each directory under the tree that holds its own `.omp` or dotenv file, and
 * the directories under it that hold neither: a launch in one of those reads no project file, so one stands for all
 * of them, unless a relative `PI_CONFIG_FILES` entry makes each read its own overlay. The walk follows no symbolic
 * link, does not enter `.git`, `node_modules`, `.omp` or a directory it may not list, and gives up, refusing, past
 * {@link MAX_WALKED_DIRECTORIES}. In a virtual move the tree is already at the destination; its files, and those of
 * a source made again, count for the old paths.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	getAgentDir,
	isEnoent,
	isProjectTrusted,
	isRecord,
	MAIN_CONFIG_FILENAMES,
	normalizePathForComparison,
} from "@oh-my-pi/pi-utils";
import { explicitEnv, launchEnvsFor } from "@oh-my-pi/pi-utils/env";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { JSONC, YAML } from "bun";
import { configOverlayPaths, readConfigOverlay } from "../config/config-overlays";
import { resolvePathScopedStrings } from "../config/path-scope";
import { mapWithConcurrencyLimit } from "../task/parallel";
import {
	nameSqlStore,
	SESSION_SQL_DSN_FILE_ENV,
	SESSION_STORAGE_ENV,
	SessionStorageConfigError,
	SessionStorageUnsupportedError,
	type SqlStoreName,
	sessionSqlDsnFile,
	sessionStorageKind,
} from "./session-storage-kind";

/** The most directories the walk for nested project settings lists before it gives up. */
export const MAX_WALKED_DIRECTORIES = 50_000;

/** `.env` or `.env.<anything>`: a dotenv file a launch in its directory may read. */
function isDotenvName(name: string): boolean {
	return name === ".env" || name.startsWith(".env.");
}

/** Directories the walk does not enter: a repository's objects, installed packages, and OMP's config directories. */
const UNWALKED: Record<string, true> = { ".git": true, node_modules: true, ".omp": true };

/** The discovery provider that reads a project's `.omp/settings.json` and `.omp/config.yml` (`discovery/builtin.ts`). */
const NATIVE_PROVIDER = "native";

/** A store named when `OMP_SESSION_STORAGE` says `sql` and nothing readable names its connection-string file. */
const UNNAMED_STORE: SqlStoreName = { kind: "SQL", label: "no connection-string file is named" };

type RawSettings = Record<string, unknown>;

/**
 * A project move refused because sessions started under it are rows in a SQL store: each row is keyed by its path
 * under the old directory, and a move rewrites session files and this machine's indexes, never those rows.
 */
export class SqlSessionMoveUnsupportedError extends SessionStorageUnsupportedError {
	/** The directory whose sessions the store keeps. */
	readonly directory: string;
	readonly store: SqlStoreName;

	constructor(directory: string, store: SqlStoreName) {
		super(
			`SQL-stored sessions cannot be moved in this build: sessions started in ${directory} are kept in ${store.kind} (${store.label}), and a move would leave their rows under the old directory. Nothing was moved.`,
		);
		this.name = "SqlSessionMoveUnsupportedError";
		this.directory = directory;
		this.store = store;
	}
}

export interface MoveStorageCheck {
	/** The directories the move rebases: the source's real path, then the path as given when it differs. */
	roots: readonly string[];
	/**
	 * Where the old tree's files may be now: the source; for a virtual move, whose caller already moved the tree, the
	 * destination and, when it exists again, the source. Each is read as the old tree.
	 */
	trees: readonly string[];
	/** `omp mv --config` overlays, absolute, merged after `PI_CONFIG_FILES`. */
	configFiles?: readonly string[];
}

/**
 * Refuse a move that would leave SQL-stored sessions behind; see the module doc for what it reads.
 *
 * @throws SqlSessionMoveUnsupportedError when a session started in a directory the move rebases would be kept in a
 * SQL store.
 * @throws SessionStorageConfigError when the storage of such a directory cannot be told.
 */
export async function assertMoveKeepsNoSqlSessions({
	roots,
	trees,
	configFiles = [],
}: MoveStorageCheck): Promise<void> {
	const explicit = explicitEnv();
	const reader = new StorageReader(configFiles);
	const explicitKind = explicit[SESSION_STORAGE_ENV]?.trim();
	if (explicitKind) {
		if (sessionStorageKind(explicitKind, undefined) === "file") return;
		throw new SqlSessionMoveUnsupportedError(roots[0], (await reader.storeFor(roots[0], trees[0])) ?? UNNAMED_STORE);
	}
	for (const treeAt of trees) {
		const { scoped, bare } = await walkTree(treeAt);
		// A launch in a directory without its own `.omp` or dotenv file reads no project file: one such directory
		// stands for all of them, unless relative overlay paths make each read its own overlays.
		const checked = ["", ...scoped];
		if (bare.length > 0) {
			const shared = launchEnvsFor(path.join(treeAt, bare[0]));
			checked.push(...(shared.some(overlaysDifferByDirectory) ? bare : bare.slice(0, 1)));
		}
		for (const root of roots) {
			for (const relative of checked) {
				const directory = path.join(root, relative);
				const store = await reader.storeFor(directory, path.join(treeAt, relative));
				if (store) throw new SqlSessionMoveUnsupportedError(directory, store);
			}
		}
	}
}

function undecided(detail: string): SessionStorageConfigError {
	return new SessionStorageConfigError(
		`cannot tell whether sessions under the directory are kept in a SQL store: ${detail}. Nothing was moved.`,
	);
}

function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException).code ?? String(error);
}

/** The settings mapping in `file`, `undefined` when there is no such file, `{}` when it is empty. */
async function readSettingsFile(file: string, format: "yaml" | "json" | "jsonc"): Promise<RawSettings | undefined> {
	let text: string;
	try {
		text = await fs.promises.readFile(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw undecided(`${file} could not be read (${errorCode(error)})`);
	}
	if (!text.trim()) return {};
	let parsed: unknown;
	try {
		parsed = format === "yaml" ? YAML.parse(text) : format === "json" ? JSON.parse(text) : JSONC.parse(text);
	} catch {
		throw undecided(`${file} is not valid ${format === "yaml" ? "YAML" : "JSON"}`);
	}
	if (parsed === null || parsed === undefined) return {};
	if (!isRecord(parsed)) throw undecided(`${file} does not hold a mapping`);
	return parsed;
}

/** `over` merged onto `base` as the settings layers merge: records key by key, anything else replaced. */
function merge(base: RawSettings, over: RawSettings): RawSettings {
	const result: RawSettings = { ...base };
	for (const [key, value] of Object.entries(over)) {
		if (value === undefined) continue;
		const lower = result[key];
		result[key] = isRecord(value) && isRecord(lower) ? merge(lower, value) : value;
	}
	return result;
}

/** The value at `segments`; `null` counts as unset, as it does for a setting. */
function valueAt(settings: RawSettings, segments: readonly string[]): unknown {
	let current: unknown = settings;
	for (const segment of segments) {
		if (!isRecord(current)) return undefined;
		current = current[segment];
	}
	return current ?? undefined;
}

/**
 * A project file's settings as a launch merges them: a value that is not a mapping where `session` or `session.sql`
 * names a group of settings is left out (`dropSettingsGroupShadows`), so the profile's value shows through.
 */
function withoutGroupShadows(settings: RawSettings): RawSettings {
	const session = settings.session;
	if (session === undefined) return settings;
	if (!isRecord(session)) {
		const { session: _dropped, ...rest } = settings;
		return rest;
	}
	if (session.sql === undefined || isRecord(session.sql)) return settings;
	const { sql: _dropped, ...sessionRest } = session;
	return { ...settings, session: sessionRest };
}

/** Reads, with caches shared across directories, where sessions started in a directory are kept. */
class StorageReader {
	readonly #configFiles: readonly string[];
	readonly #home = normalizePathForComparison(os.homedir());
	#profile: Promise<RawSettings> | undefined;
	readonly #overlays = new Map<string, Promise<RawSettings>>();

	constructor(configFiles: readonly string[]) {
		this.#configFiles = configFiles;
	}

	/**
	 * The SQL store sessions started in `directory` (its own files now at `at`) are kept in, or `undefined` for files:
	 * SQL when the compiled binary's start-up or a start-up through Bun's runtime, which also autoloads the
	 * directory's other dotenv files, would keep them in a store.
	 */
	async storeFor(directory: string, at: string): Promise<SqlStoreName | undefined> {
		const [compiled, viaBun] = launchEnvsFor(at);
		const store = await this.#storeIn(directory, at, compiled);
		if (store || Bun.deepEquals(compiled, viaBun)) return store;
		return this.#storeIn(directory, at, viaBun);
	}

	async #storeIn(directory: string, at: string, env: Record<string, string>): Promise<SqlStoreName | undefined> {
		const envKind = env[SESSION_STORAGE_ENV]?.trim();
		if (envKind) {
			if (sessionStorageKind(envKind, undefined) === "file") return undefined;
			// The variable decides; the settings can only name the store, so settings that cannot be read name none.
			const configured = await this.#settings(directory, at, env).then(
				settings => valueAt(settings, ["session", "sql", "dsnFile"]),
				() => undefined,
			);
			return nameStore(sessionSqlDsnFile(env[SESSION_SQL_DSN_FILE_ENV], configured), at);
		}
		const settings = await this.#settings(directory, at, env);
		let kind: "file" | "sql";
		try {
			kind = sessionStorageKind(undefined, valueAt(settings, ["session", "storage"]));
		} catch (error) {
			throw undecided(`for ${directory}, ${(error as Error).message}`);
		}
		if (kind === "file") return undefined;
		const named = sessionSqlDsnFile(env[SESSION_SQL_DSN_FILE_ENV], valueAt(settings, ["session", "sql", "dsnFile"]));
		return nameStore(named, at);
	}

	/** The profile, project and overlay layers merged for a launch in `directory`. */
	async #settings(directory: string, at: string, env: Record<string, string>): Promise<RawSettings> {
		this.#profile ??= this.#readProfile();
		const [profile, project, overlay] = await Promise.all([
			this.#profile,
			this.#readProject(directory, at, env),
			this.#readOverlays(directory, env),
		]);
		const all = merge(merge(profile, project), overlay);
		const disabled = valueAt(all, ["disabledProviders"]);
		const nativeOff =
			Array.isArray(disabled) &&
			resolvePathScopedStrings(disabled, "providers", directory).includes(NATIVE_PROVIDER);
		return nativeOff ? merge(profile, overlay) : all;
	}

	async #readProfile(): Promise<RawSettings> {
		const agentDir = getAgentDir();
		for (const name of MAIN_CONFIG_FILENAMES) {
			const settings = await readSettingsFile(path.join(agentDir, name), "yaml");
			if (settings) return settings;
		}
		// With no main config a launch migrates the legacy settings.json into one. agent.db's settings table, which
		// the launch migrates too, predates session storage and holds no storage setting.
		return (await readSettingsFile(path.join(agentDir, "settings.json"), "jsonc")) ?? {};
	}

	async #readProject(directory: string, at: string, env: Record<string, string>): Promise<RawSettings> {
		if (!isProjectTrusted(env) || normalizePathForComparison(directory) === this.#home) return {};
		const configDir = path.join(at, ".omp");
		let entries: string[];
		try {
			entries = await fs.promises.readdir(configDir);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return {};
			throw undecided(`${configDir} could not be listed (${errorCode(error)})`);
		}
		if (entries.length === 0) return {};
		const [json, yaml] = await Promise.all([
			readSettingsFile(path.join(configDir, "settings.json"), "json"),
			readSettingsFile(path.join(configDir, "config.yml"), "yaml"),
		]);
		return merge(withoutGroupShadows(json ?? {}), withoutGroupShadows(yaml ?? {}));
	}

	async #readOverlays(directory: string, env: Record<string, string>): Promise<RawSettings> {
		let merged: RawSettings = {};
		for (const file of configOverlayPaths(directory, this.#configFiles, env)) {
			let overlay = this.#overlays.get(file);
			if (!overlay) {
				overlay = readConfigOverlay(file).catch((error: unknown) => {
					throw undecided((error as Error).message);
				});
				this.#overlays.set(file, overlay);
			}
			merged = merge(merged, await overlay);
		}
		return merged;
	}
}

/** The store `named` names, read from its connection-string file (relative to `at`, the launch directory). */
async function nameStore(named: { dsnFile: string } | undefined, at: string): Promise<SqlStoreName> {
	if (!named) return UNNAMED_STORE;
	let dsn = "";
	try {
		dsn = (await Bun.file(path.resolve(at, named.dsnFile)).text()).trim();
	} catch {
		// The store is still SQL; the label then names the file.
	}
	return nameSqlStore(dsn, named.dsnFile);
}

/** The directories under a tree, relative to it, split by whether a launch there reads files of their own. */
interface WalkedTree {
	/** Directories that hold their own `.omp` or dotenv file. */
	scoped: string[];
	/** Every other directory under the tree: a launch there reads no project file, only the shared inputs. */
	bare: string[];
}

/**
 * The directories under `root`, relative to it; see the module doc for the walk's bounds.
 *
 * @throws SessionStorageConfigError past {@link MAX_WALKED_DIRECTORIES}, or on a listing error other than a missing
 * directory or a denied one.
 */
async function walkTree(root: string): Promise<WalkedTree> {
	const walked: WalkedTree = { scoped: [], bare: [] };
	let level = [""];
	let listed = 0;
	while (level.length > 0) {
		listed += level.length;
		if (listed > MAX_WALKED_DIRECTORIES) {
			throw new SessionStorageConfigError(
				`cannot check ${root} for project settings in its subdirectories: it holds more than ${MAX_WALKED_DIRECTORIES} directories outside .git, node_modules and .omp. Set ${SESSION_STORAGE_ENV}=file for this move if no session under it is kept in a SQL store. Nothing was moved.`,
			);
		}
		const { results } = await mapWithConcurrencyLimit(level, 32, async relative => {
			try {
				return await fs.promises.readdir(path.join(root, relative), { withFileTypes: true });
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") return [];
				throw undecided(`${path.join(root, relative)} could not be listed (${errorCode(error)})`);
			}
		});
		const next: string[] = [];
		for (const [index, relative] of level.entries()) {
			const entries = results[index] ?? [];
			if (relative) {
				const own = entries.some(entry => entry.name === ".omp" || isDotenvName(entry.name));
				(own ? walked.scoped : walked.bare).push(relative);
			}
			for (const entry of entries) {
				if (entry.isDirectory() && !Object.hasOwn(UNWALKED, entry.name)) next.push(path.join(relative, entry.name));
			}
		}
		level = next;
	}
	walked.scoped.sort();
	walked.bare.sort();
	return walked;
}

/**
 * Whether `env`'s `PI_CONFIG_FILES` names an overlay relative to the launch directory, so that launches in two
 * directories read different overlays. In an untrusted project relative paths resolve against the agent directory.
 */
function overlaysDifferByDirectory(env: Record<string, string>): boolean {
	if (!isProjectTrusted(env)) return false;
	const listed = env.PI_CONFIG_FILES?.split(path.delimiter).filter(Boolean) ?? [];
	return listed.some(file => !path.isAbsolute(expandTilde(file)));
}
