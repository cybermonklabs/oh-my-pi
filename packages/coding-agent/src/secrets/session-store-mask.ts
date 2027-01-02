import * as fs from "node:fs";
import * as path from "node:path";
import {
	AUTH_BROKER_BEARER_REDACTION,
	AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES,
	AUTH_BROKER_TOKEN_FILE_ENV,
	authBrokerFileBearer,
	findSecretRuns,
	maskAuthBrokerBearers,
	observeAuthBrokerFileBearer,
	observedAuthBrokerFileBearers,
	readAuthBrokerFileBearers,
} from "@oh-my-pi/pi-ai/auth-broker/credential-file-bearers";
import { isEnoent, isEnotdir, isFsError, isProjectTrusted, logger, toError } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { RACY_STAMP_WINDOW_MS } from "../tools/racy-stamp";
import {
	collectEnvSecretValues,
	connectionUrlPasswords,
	type Env,
	isSecretFileEnvName,
	MIN_ENV_VALUE_LENGTH,
} from "./env-secrets";
import type { SecretEntry } from "./obfuscator";
import { SECRET_ENV_PATTERNS } from "./patterns";
import { MIN_OBFUSCATE_SECRET_LEN, sanitizeSecretFriendlyName } from "./placeholder";
import { compileSecretRegex } from "./regex";
import {
	globalSecretsFilePath,
	MIB,
	parseSecretsFileText,
	projectSecretsFilePath,
	readSecretFileSync,
	type SecretFileRead,
	type UnchangedSecretFile,
} from "./secrets-file";
import {
	buildSessionStoreMatcher,
	type FoundRanges,
	MARKER_PREFIX,
	MIN_CUT_CHARS,
	type SessionStoreMatcher,
} from "./session-store-matcher";
import { cfgSecretsMaskSessionStore } from "./settings";

export type SessionStoreMaskSourceKind = "env" | "file" | "secrets.yml";

/** Where masked values come from: the kind and the label the marker shows, never a value. */
export interface SessionStoreMaskSource {
	readonly kind: SessionStoreMaskSourceKind;
	readonly name: string;
}

export interface SessionStoreMaskerOptions {
	/** Environment to read secrets and `_FILE` paths from (default: `process.env`). */
	env?: () => Env;
	/** Directory of the global secrets.yml. */
	agentDir: string;
	/**
	 * Clock for the refresh interval, and to tell a file changed just before its read (default: `Date.now`).
	 * It must give Unix-epoch milliseconds, comparable with file times: on a clock behind the files' change
	 * times every file counts as just changed, so no stamp is kept and every refresh reads every file again.
	 */
	now?: () => number;
}

interface HeldSource {
	readonly kind: SessionStoreMaskSourceKind;
	/** Preferred label. */
	readonly name: string;
	/** Index label, used when `name` would expose a held secret. */
	readonly fallback: string;
}

interface HeldRegex {
	readonly regex: RegExp;
	readonly source: HeldSource;
}

interface HeldValue {
	readonly source: HeldSource;
	/**
	 * The value as JSON text holds it: a quote, a backslash or a control character escaped. The
	 * value itself when it holds none, so a value without an escape is not kept twice.
	 */
	readonly escaped: string;
	/**
	 * Whether a run of {@link MIN_CUT_CHARS} characters or more of it is masked too: true for a token
	 * or a key, false for a value of several lines or words, a JSON document, a path, and the value of
	 * a `_FILE` variable.
	 */
	readonly cuts: boolean;
}

const REFRESH_INTERVAL_MS = 60_000;
/** The most the file a `_FILE` variable names may hold: a larger one gives no value. A secrets.yml has no bound. */
const MAX_FILE_SOURCE_BYTES = MIB;
const UNSAFE_NAME_CHARS = /[^A-Za-z0-9_.-]/g;
/** A value that is one token: one line without white space that opens no JSON object or array. */
const TOKEN_SHAPE = /^[^\s[{]\S*$/;

/**
 * Whether `value`, held from a secret source, is a token or a key, so that a run of
 * {@link MIN_CUT_CHARS} characters of it is masked too: one token in shape, and not an absolute
 * path that names something that exists or lies in a directory other than `/` that exists, as a
 * secret-named variable such as `SSH_AUTH_SOCK` can hold.
 */
function isToken(value: string): boolean {
	if (!TOKEN_SHAPE.test(value)) return false;
	if (!value.startsWith("/")) return true;
	const parent = path.dirname(value);
	try {
		return fs.statSync(parent === "/" ? value : parent, { throwIfNoEntry: false }) === undefined;
	} catch {
		return true;
	}
}

/**
 * Whether `part`, a line of a held value that is not one token, is held as a token of its own: a
 * token of at least {@link MIN_CUT_CHARS} characters that holds no `://`. A PEM armour line and a
 * line of words hold white space, so neither is.
 */
function isCutLeaf(part: string): boolean {
	return part.length >= MIN_CUT_CHARS && !part.includes("://") && isToken(part);
}

/** A host name: labels of letters, digits and inner hyphens, joined by dots, that end in a lower-case label of letters. */
const HOST_NAME = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[a-z]{2,24}$/;
/**
 * An Amazon Resource Name: `arn:`, the partition, the service, the region and the account, then the
 * resource. It names a resource, never a secret, also under a key such as `secret_arn`, and the names
 * of one account, region and service share their first run, so a cut of one masks the others.
 */
const RESOURCE_NAME = /^arn:[a-z][a-z0-9-]*:[a-z0-9-]+:[a-z0-9-]*:[a-z0-9-]*:/;
/** A pass phrase that {@link SECRET_ENV_PATTERNS} does not name, as a whole word of a key. */
const PASS_PHRASE_WORD = /(?:^|_)(?:PASSPHRASE|PASSWD|PWD)(?:_|$)/i;

/** The local part of an e-mail address: 1 to 64 letters, digits and `.`, `_`, `%`, `+` or `-`. */
const EMAIL_LOCAL_PART = /^[A-Za-z0-9._%+-]{1,64}$/;

/**
 * Whether `part`, a cut leaf of a held JSON document, names an account: an e-mail address (a local
 * part of {@link EMAIL_LOCAL_PART}, `@` and a host name) or a host name. Such names of one kind share
 * long runs (the domain of each service account e-mail, the `.apps.googleusercontent.com` of each
 * OAuth client id), so a cut of one masks the others. A connection string such as
 * `app:<password>@db.example.com` or `scott/<password>@db.example.com`, or a string with a second `@`,
 * has a character before its last `@` that a local part does not hold, so it is none.
 */
function isAccountName(part: string): boolean {
	const at = part.lastIndexOf("@");
	return (at < 0 || EMAIL_LOCAL_PART.test(part.slice(0, at))) && HOST_NAME.test(part.slice(at + 1));
}

/**
 * Whether `key`, a key of a held JSON document, names a secret: as the name of an environment
 * variable does ({@link SECRET_ENV_PATTERNS}), with the words of a camelCase, kebab-case or numbered
 * key apart, and each plural word also as its singular (`tokens`, `apiKeys`), or with a pass phrase
 * word ({@link PASS_PHRASE_WORD}).
 */
function keyNamesSecret(key: string): boolean {
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Za-z])([0-9])/g, "$1_$2")
		.split(/[^A-Za-z0-9]+/)
		.filter(word => word.length > 0);
	const joined = words.join("_");
	const singular = words.map(word => word.replace(/(?<=[A-Za-z]{3})s$/i, "")).join("_");
	return SECRET_ENV_PATTERNS.test(joined) || SECRET_ENV_PATTERNS.test(singular) || PASS_PHRASE_WORD.test(joined);
}

/**
 * The parts of `value`, a held value that is not one token, that are held as tokens of their own,
 * each with whether its cuts are held too: each of its lines that {@link isCutLeaf} takes, and of a
 * JSON document, each such line of each string the document holds. Each part is held whole. Its cuts
 * are held unless it names an account under a key that names no secret ({@link isAccountName},
 * {@link keyNamesSecret}), or is a resource name ({@link RESOURCE_NAME}).
 */
function cutLeaves(value: string): Array<[leaf: string, cuts: boolean]> {
	let document: unknown = value;
	if (/^\s*[[{]/.test(value)) {
		try {
			document = JSON.parse(value);
		} catch {
			document = value;
		}
	}
	const leaves: Array<[leaf: string, cuts: boolean]> = [];
	const pending: Array<[item: unknown, secret: boolean]> = [[document, true]];
	while (pending.length > 0) {
		const [item, secret] = pending.pop()!;
		if (typeof item === "string") {
			for (const line of item.split("\n")) {
				const part = line.trim();
				if (!isCutLeaf(part)) continue;
				leaves.push([part, !RESOURCE_NAME.test(part) && (secret || !isAccountName(part))]);
			}
		} else if (Array.isArray(item)) {
			for (const child of item) pending.push([child, secret]);
		} else if (item !== null && typeof item === "object") {
			for (const [key, child] of Object.entries(item)) pending.push([child, keyNamesSecret(key)]);
		}
	}
	return leaves;
}

/**
 * The forms of `bearers` a write with `secrets.maskSessionStore` off marks with the file's marker: as written, and
 * JSON-escaped, as JSON text (a printed JSON document, a structured yield) holds a bearer with a quote or a backslash.
 * Every other encoded form is a range the mask finds in the same pass ({@link SessionStoreMask}).
 */
function bearerForms(bearers: Iterable<string>): string[] {
	const forms = new Set<string>();
	for (const bearer of bearers) forms.add(bearer).add(JSON.stringify(bearer).slice(1, -1));
	return [...forms];
}

/**
 * An immutable set of secret values and regexes, each mapped to a marker that
 * names its source. `maskText` replaces every held value with a marker and
 * returns text it has masked as it is, so masking is idempotent.
 *
 * The auth broker credential file's bearers, which every mask holds whatever `secrets.maskSessionStore` says, are
 * found by {@link findSecretRuns} in the text the matcher reads, as written and in every encoded form it reads (JSON
 * string escapes at one or more levels, percent-encoding, JSON Pointer escapes), and the matcher replaces them in the
 * same pass as its held values: a run of matches that overlap, such as an old bearer whose last character begins a
 * rotated bearer written percent-encoded after it, becomes one marker, so no part of either stays. A form the matcher
 * holds no literal for becomes {@link AUTH_BROKER_BEARER_REDACTION}, which holds no run of printable ASCII characters
 * as long as a bearer a credential file may hold. The passes repeat until none finds a bearer, so a bearer that is
 * part of a marker's text, such as `REDACTED:file`, or forms across a marker and the text beside it, is masked too;
 * one more scan of a changed text ({@link maskAuthBrokerBearers}) is a safety net. So a stored text never holds one of
 * those bearers in any of those forms, and masking it never fails. A mask that holds such a bearer is never `empty`,
 * so no writer skips it.
 */
export class SessionStoreMask {
	readonly sources: readonly SessionStoreMaskSource[];
	readonly empty: boolean;
	readonly #matcher: SessionStoreMatcher;
	readonly #brokerBearers: readonly string[];
	readonly #bearerRanges: FoundRanges;

	constructor(
		matcher: SessionStoreMatcher,
		sources: readonly SessionStoreMaskSource[],
		empty: boolean,
		brokerBearers: Iterable<string> = [],
	) {
		this.#matcher = matcher;
		this.sources = sources;
		const bearers = [...new Set(brokerBearers)];
		this.#brokerBearers = bearers;
		this.#bearerRanges = {
			marker: AUTH_BROKER_BEARER_REDACTION,
			find: text => findSecretRuns(text, bearers).flatMap(run => run.matches),
		};
		this.empty = empty && bearers.length === 0;
	}

	/** Replace every held secret in `text` with a marker. Throws rather than return text that may hold one. */
	maskText(text: string): string {
		if (this.#brokerBearers.length === 0) return this.empty ? text : this.#matcher.mask(text);
		const masked = this.#matcher.mask(text, this.#bearerRanges);
		return masked === text ? text : maskAuthBrokerBearers(masked, this.#brokerBearers, AUTH_BROKER_BEARER_REDACTION);
	}
}

/**
 * The values and regexes of one origin: the environment with the files its `_FILE` variables name,
 * one project's secrets.yml, or the global secrets.yml. Only ever added to.
 */
class HeldSet {
	/** Counts what was added, so a snapshot knows whether it holds all of it. */
	additions = 0;
	readonly sources: HeldSource[] = [];
	readonly values = new Map<string, HeldValue>();
	/** By `<source>/<flags>`, in the order they were added. */
	readonly regexes = new Map<string, HeldRegex>();

	addSource(source: HeldSource): HeldSource {
		this.sources.push(source);
		return source;
	}

	holdValue(value: string, cuts: boolean, source: () => HeldSource): void {
		const held = this.values.get(value);
		if (held !== undefined) {
			if (cuts && !held.cuts) {
				this.values.set(value, { ...held, cuts });
				this.additions++;
			}
			return;
		}
		const escaped = JSON.stringify(value).slice(1, -1);
		this.values.set(value, { source: source(), escaped: escaped === value ? value : escaped, cuts });
		this.additions++;
	}

	holdRegex(regex: RegExp, source: () => HeldSource): void {
		const key = `${regex.source}/${regex.flags}`;
		if (this.regexes.has(key)) return;
		this.regexes.set(key, { regex, source: source() });
		this.additions++;
	}
}

/** One cwd's part of a masker. */
interface ProjectState {
	/** What the project secrets.yml of the cwd holds. */
	readonly held: HeldSet;
	/** The refresh that last checked that file. */
	round: number;
	/** A mask was handed out for the cwd. */
	served: boolean;
}

/**
 * Identity of the file `stat` describes, for change checks.
 * The ctime is part of it, so a file fixed by `chmod` or `chown` is read again.
 */
function stampOf(filePath: string, stat: fs.BigIntStats): string {
	return `${filePath}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * How long a file must have gone unchanged before its stamp is trusted: a window after git's racy-clean
 * rule, shared with the grep tool. A filesystem times a change by its clock's tick (a few milliseconds on
 * Linux, up to two seconds elsewhere), so two writes in one tick leave the same mtime and ctime, and a
 * rewrite of the same size then leaves the whole stamp as it was.
 */
const STAMP_SETTLE_NS = BigInt(RACY_STAMP_WINDOW_MS) * 1_000_000n;

/**
 * The stamp to keep for the file `stat` describes, read at `readAtMs` on the masker's clock: none when
 * its last change is less than {@link STAMP_SETTLE_NS} before the read; at exactly the window, the
 * stamp is kept. Until then, the next refresh reads it again, as git reads again a file whose index
 * entry was written in the tick of its last change. Otherwise a value rotated in the tick of the
 * read before it would never be read.
 *
 * The file's times come from the filesystem's clock and the read time from the masker's. Where the
 * filesystem's clock runs {@link STAMP_SETTLE_NS} or more behind (an NFS or SMB server, a VM share whose
 * guest clock drifted), a file just changed already counts as settled, and a same-size rewrite in the
 * tick of a read is missed as it was before this rule. git does not have this gap: it compares with the
 * index file's own mtime, from the same clock.
 */
function settledStampOf(filePath: string, stat: fs.BigIntStats, readAtMs: number): string | undefined {
	const changedNs = stat.ctimeNs > stat.mtimeNs ? stat.ctimeNs : stat.mtimeNs;
	const readAtNs = BigInt(Math.trunc(readAtMs)) * 1_000_000n;
	return changedNs + STAMP_SETTLE_NS <= readAtNs ? stampOf(filePath, stat) : undefined;
}

/** Keeps `stamp` as the stamp of `key`, or forgets the stamp of `key` when there is none to keep. */
function keepStamp(stamps: Map<string, string>, key: string, stamp: string | undefined): void {
	if (stamp === undefined) stamps.delete(key);
	else stamps.set(key, stamp);
}

function collectSafely(kind: SessionStoreMaskSourceKind, collect: () => void): void {
	try {
		collect();
	} catch (err) {
		logger.warn("Session store masking source failed", { kind, error: String(err) });
	}
}

/**
 * The matcher of `values` and `regexes`, and the sources it names: each source by its own name, or
 * by its index form when `exposed` holds it.
 */
function labelledMatcher(
	sets: readonly HeldSet[],
	naming: ReadonlySet<HeldSource>,
	values: ReadonlyMap<string, HeldValue>,
	regexes: ReadonlyMap<string, HeldRegex>,
	cuts: ReadonlySet<string>,
	exposed: ReadonlySet<HeldSource>,
): { matcher: SessionStoreMatcher; sources: SessionStoreMaskSource[]; listed: string[]; literals: number } {
	const markers = new Map<HeldSource, string>();
	const sources: SessionStoreMaskSource[] = [];
	const listed = new Set<string>();
	for (const set of sets) {
		for (const source of set.sources) {
			if (!naming.has(source)) continue;
			const name = exposed.has(source) ? source.fallback : source.name;
			markers.set(source, `${MARKER_PREFIX}${source.kind}:${name}]`);
			const id = `${source.kind}:${name}`;
			if (listed.has(id)) continue;
			listed.add(id);
			sources.push({ kind: source.kind, name });
		}
	}
	const literals = new Map<string, string>();
	for (const [value, { source }] of values) literals.set(value, markers.get(source)!);
	// JSON text (a structured yield's `<id>.md`, a printed JSON document) holds a value with a
	// quote, a backslash or a control character only escaped, so the escaped form is held too,
	// with the same marker; a held value of that text keeps its own. A marker needs no escape:
	// masked JSON stays valid.
	for (const { source, escaped } of values.values()) {
		if (!literals.has(escaped)) literals.set(escaped, markers.get(source)!);
	}
	const matcher = buildSessionStoreMatcher(
		literals,
		Array.from(regexes.values(), ({ regex, source }) => ({ regex, marker: markers.get(source)! })),
		cuts,
	);
	return { matcher, sources, listed: [...listed], literals: literals.size };
}

/**
 * Holds every secret value Oh My Pi knows — secret-named environment variables,
 * the files `_FILE` variables name, and the project and global secrets.yml — and
 * hands out {@link SessionStoreMask} snapshots of them for the cwds of a session: one
 * for each list of cwds whose project secrets.yml holds something, one shared by every other cwd.
 * Values are only ever added: a rotated secret's old value stays masked.
 */
export class SessionStoreMasker {
	readonly #env: () => Env;
	readonly #agentDir: string;
	readonly #now: () => number;
	#refreshedAt = 0;
	/** Counts the refreshes: 0 until the sources are first read. */
	#round = 0;
	/** A snapshot was handed out in the current synchronous run. */
	#handedOut = false;
	/** What the environment and the `_FILE` files hold. */
	readonly #named = new HeldSet();
	/** What the global secrets.yml holds. */
	readonly #global = new HeldSet();
	/** Each cwd's project secrets.yml, by resolved cwd. */
	readonly #projects = new Map<string, ProjectState>();
	/**
	 * The last mask of each list of cwds whose project secrets.yml holds something, and the additions of the held sets
	 * it was built from. Every cwd whose project secrets.yml holds nothing shares the mask of the empty list.
	 */
	readonly #masks = new Map<string, { mask: SessionStoreMask; additions: number }>();
	readonly #namedSources = new Map<string, HeldSource>();
	/** Env and file sources held so far, by kind: the last `#<n>` position given. */
	readonly #namedCounts = { env: 0, file: 0 };
	/** Every bearer the auth broker credential file has held, which each mask also masks after its matcher. */
	readonly #brokerBearers = new Set<string>();
	/** Stamp of each `_FILE` variable's file at its last read, by variable name. */
	readonly #fileStamps = new Map<string, string>();
	/** Stamp of each secrets.yml at its last read, by path. */
	readonly #secretsFileStamps = new Map<string, string>();
	/** Last logged reason a source gave no value, by {@link #reasonKey}. */
	readonly #loggedReasons = new Map<string, string>();

	constructor(options: SessionStoreMaskerOptions) {
		this.#env = options.env ?? (() => process.env);
		this.#agentDir = options.agentDir;
		this.#now = options.now ?? Date.now;
	}

	/**
	 * The mask for a writer in `cwds`: the environment values, the `_FILE` values, the global
	 * secrets.yml and the project secrets.yml of each of `cwds`, never that of another cwd. Every cwd
	 * whose project secrets.yml holds nothing shares one mask. A mask is built at the first call that
	 * needs it and again once a source it holds has given a new value; the sources are read again
	 * at most once a minute, never twice in one synchronous run.
	 *
	 * Throws when the mask cannot be built, so the write fails rather than store a value raw: a
	 * mask that lacks a value the masker has taken in is never returned, and the next call builds
	 * again.
	 */
	snapshot(...cwds: string[]): SessionStoreMask {
		if (this.#round === 0 || (!this.#handedOut && this.#now() - this.#refreshedAt >= REFRESH_INTERVAL_MS)) {
			this.#refreshedAt = this.#now();
			this.#round++;
			this.#collect();
		}
		// A running broker can replace this file between writes without changing its stat.
		collectSafely("file", () => {
			const value = this.#env()[AUTH_BROKER_TOKEN_FILE_ENV];
			if (!value) return;
			this.#collectFile(AUTH_BROKER_TOKEN_FILE_ENV, value);
			for (const bearer of observedAuthBrokerFileBearers(value)) {
				this.#brokerBearers.add(bearer);
				if (bearer.length >= MIN_ENV_VALUE_LENGTH)
					this.#holdNamed("file", AUTH_BROKER_TOKEN_FILE_ENV, bearer, isToken(bearer));
			}
		});
		const projects: ProjectState[] = [];
		const sets = [this.#named];
		let key = "";
		for (const dir of new Set(cwds.map(cwd => path.resolve(cwd)))) {
			const project = this.#project(dir);
			projects.push(project);
			if (project.held.additions === 0) continue;
			sets.push(project.held);
			key += `${dir}\0`;
		}
		sets.push(this.#global);
		// Each mask is built whole before it replaces the last one: after a build that throws, the
		// additions still count as not built, so the next call builds again.
		const additions = sets.reduce((sum, set) => sum + set.additions, this.#brokerBearers.size);
		let built = this.#masks.get(key);
		if (built?.additions !== additions) {
			const stage = projects.every(project => project.served) ? "refresh" : "build";
			built = { mask: this.#build(sets, stage), additions };
			this.#masks.set(key, built);
		}
		for (const project of projects) project.served = true;
		if (!this.#handedOut) {
			this.#handedOut = true;
			queueMicrotask(() => {
				this.#handedOut = false;
			});
		}
		return built.mask;
	}

	/**
	 * The part of cwd `dir`. Its file is read at once for a new cwd, then once per refresh, at the cwd's first write
	 * after it; never in an untrusted project, whose rules could overwrite any text of the stored session.
	 */
	#project(dir: string): ProjectState {
		let project = this.#projects.get(dir);
		if (project === undefined) {
			project = { held: new HeldSet(), round: 0, served: false };
			this.#projects.set(dir, project);
		}
		const { held } = project;
		if (project.round !== this.#round) {
			project.round = this.#round;
			if (isProjectTrusted()) {
				collectSafely("secrets.yml", () => this.#collectSecretsFile(projectSecretsFilePath(dir), "project", held));
			}
		}
		return project;
	}

	/** Reads the sources every cwd shares: the environment, the `_FILE` files and the global secrets.yml. */
	#collect(): void {
		let env: Env = {};
		try {
			env = this.#env();
		} catch (err) {
			logger.warn("Session store masking could not read the environment", { error: String(err) });
		}
		collectSafely("env", () => {
			for (const { name, value } of collectEnvSecretValues(env)) {
				const token = !name.endsWith("_FILE") && isToken(value);
				this.#holdNamed("env", name, value, token);
				if (token || name.endsWith("_FILE")) continue;
				for (const [leaf, cuts] of cutLeaves(value)) this.#holdNamed("env", name, leaf, cuts);
			}
		});
		collectSafely("file", () => {
			for (const [name, value] of Object.entries(env)) {
				if (value && name !== AUTH_BROKER_TOKEN_FILE_ENV && isSecretFileEnvName(name))
					this.#collectFile(name, value);
			}
		});
		collectSafely("secrets.yml", () =>
			this.#collectSecretsFile(globalSecretsFilePath(this.#agentDir), "global", this.#global),
		);
	}

	#collectFile(name: string, value: string): void {
		const filePath = path.resolve(value);
		const brokerFile = name === AUTH_BROKER_TOKEN_FILE_ENV;
		const readAt = this.#now();
		let read: SecretFileRead | UnchangedSecretFile;
		try {
			// A file whose stamp has not changed is neither opened nor read: what it gave still holds.
			read = readSecretFileSync(filePath, {
				maxBytes: brokerFile ? AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES : MAX_FILE_SOURCE_BYTES,
				unchanged: stat => !brokerFile && this.#fileStamps.get(name) === stampOf(filePath, stat),
			});
		} catch (err) {
			// Not stamped, so the next refresh tries again even when the file has not changed.
			if (isEnoent(err) || isEnotdir(err)) this.#skipFile(name, "missing");
			else this.#failedRead("file", name, err);
			return;
		}
		if ("unchanged" in read) return;
		if (!brokerFile) keepStamp(this.#fileStamps, name, settledStampOf(filePath, read.stat, readAt));
		if ("skip" in read) {
			this.#skipFile(name, read.skip, read.oversized);
			return;
		}
		const content = read.text.trim();
		if (content.length < MIN_ENV_VALUE_LENGTH) {
			this.#skipFile(name, `shorter than ${MIN_ENV_VALUE_LENGTH} characters`);
			return;
		}
		this.#loggedReasons.delete(this.#reasonKey("file", name));
		this.#holdNamed("file", name, content, isToken(content));
		if (brokerFile) {
			const bearer = authBrokerFileBearer(content);
			if (bearer !== undefined) observeAuthBrokerFileBearer(filePath, bearer);
		}
		for (const line of content.split("\n")) {
			for (const password of connectionUrlPasswords(line.trim())) {
				this.#holdNamed("file", name, password, isToken(password));
			}
		}
	}

	/** Logs once why the file of `name` gives no value: as a warning when it was skipped for its size. */
	#skipFile(name: string, reason: string, oversized = false): void {
		if (!this.#isNews(this.#reasonKey("file", name), reason)) return;
		if (oversized) logger.warn("Session store masking skipped a file", { variable: name, reason });
		else logger.debug("Session store masking skipped a file", { variable: name, reason });
	}

	/** Logs once why a secrets.yml gives no value: as a warning when it grew while it was read. */
	#skipSecretsFile(filePath: string, reason: string, oversized: boolean): void {
		if (!this.#isNews(this.#reasonKey("secrets.yml", filePath), reason)) return;
		if (oversized) logger.warn("Session store masking skipped a secrets.yml", { path: filePath, reason });
		else logger.debug("Session store masking skipped a secrets.yml", { path: filePath, reason });
	}

	/** Logs a read that failed, with its source and its cause; the values held so far stay masked. */
	#failedRead(kind: "file" | "secrets.yml", source: string, err: unknown): void {
		// The error code of a filesystem error, which names no path.
		const cause = isFsError(err) ? err.code : String(err);
		if (this.#isNews(this.#reasonKey(kind, source), `unreadable (${cause})`)) {
			logger.warn("Session store masking could not read a source", { kind, source, cause });
		}
	}

	/** The key of `source`'s last logged reason: a `_FILE` variable's name, or a secrets.yml's path. */
	#reasonKey(kind: "file" | "secrets.yml", source: string): string {
		return `${kind}:${source}`;
	}

	/** Whether `reason` differs from the last one logged under `key`: each is logged once. */
	#isNews(key: string, reason: string): boolean {
		if (this.#loggedReasons.get(key) === reason) return false;
		this.#loggedReasons.set(key, reason);
		return true;
	}

	#collectSecretsFile(filePath: string, scope: "project" | "global", held: HeldSet): void {
		const readAt = this.#now();
		let read: SecretFileRead | UnchangedSecretFile;
		try {
			// A file whose stamp has not changed is neither opened nor read: what it gave still holds.
			read = readSecretFileSync(filePath, {
				unchanged: stat => this.#secretsFileStamps.get(filePath) === stampOf(filePath, stat),
			});
		} catch (err) {
			// Not stamped, so the next refresh reads the file again even when it has not changed. A
			// missing file clears the last reason, so a reason given after it is logged again.
			if (isEnoent(err) || isEnotdir(err)) this.#loggedReasons.delete(this.#reasonKey("secrets.yml", filePath));
			else this.#failedRead("secrets.yml", filePath, err);
			return;
		}
		if ("unchanged" in read) return;
		// Stamped now that it is read or skipped, once it has settled: the same file gives the same
		// result next time, a text that does not parse included.
		keepStamp(this.#secretsFileStamps, filePath, settledStampOf(filePath, read.stat, readAt));
		if ("skip" in read) {
			this.#skipSecretsFile(filePath, read.skip, read.oversized);
			return;
		}
		this.#loggedReasons.delete(this.#reasonKey("secrets.yml", filePath));
		for (const { entry, position } of parseSecretsFileText({ path: filePath, text: read.text })) {
			this.#holdEntry(held, entry, `${scope}#${position}`);
		}
	}

	#holdEntry(held: HeldSet, entry: SecretEntry, fallback: string): void {
		const friendlyName =
			entry.friendlyName === undefined ? undefined : sanitizeSecretFriendlyName(entry.friendlyName);
		const source = (): HeldSource =>
			held.addSource({ kind: "secrets.yml", name: friendlyName ?? fallback, fallback });
		if (entry.type === "plain") {
			// Obfuscate-mode plain values below the floor are never masked by the obfuscator either.
			if (entry.mode === "replace" || entry.content.length >= MIN_OBFUSCATE_SECRET_LEN) {
				const token = isToken(entry.content);
				held.holdValue(entry.content, token, source);
				if (!token) for (const [leaf, cuts] of cutLeaves(entry.content)) held.holdValue(leaf, cuts, source);
			}
			return;
		}
		held.holdRegex(compileSecretRegex(entry.content, entry.flags), source);
	}

	#holdNamed(kind: "env" | "file", name: string, value: string, cuts: boolean): void {
		this.#named.holdValue(value, cuts, () => {
			const key = `${kind}:${name}`;
			let source = this.#namedSources.get(key);
			if (source === undefined) {
				const position = ++this.#namedCounts[kind];
				source = this.#named.addSource({
					kind,
					name: name.replace(UNSAFE_NAME_CHARS, "_"),
					fallback: `#${position}`,
				});
				this.#namedSources.set(key, source);
			}
			return source;
		});
	}

	/**
	 * A snapshot of `sets`. Throws, after one warning that names the cause, when it cannot be built:
	 * the caller's write then fails rather than store a value raw.
	 */
	#build(sets: readonly HeldSet[], stage: "build" | "refresh"): SessionStoreMask {
		try {
			return this.#assemble(sets);
		} catch (err) {
			logger.warn(`Session store masking ${stage} failed; the write fails rather than store a value raw`, {
				error: String(err),
			});
			throw new Error(
				`Session store masking ${stage} failed, so the write fails rather than store a value raw: ${toError(err).message}`,
				{ cause: err },
			);
		}
	}

	#assemble(sets: readonly HeldSet[]): SessionStoreMask {
		// The first set that holds a value or a regex names it; a source that names none is not listed.
		const values = new Map<string, HeldValue>();
		const regexes = new Map<string, HeldRegex>();
		for (const set of sets) {
			for (const [value, held] of set.values) {
				const first = values.get(value);
				if (first === undefined) values.set(value, held);
				else if (held.cuts && !first.cuts) values.set(value, { ...first, cuts: true });
			}
			for (const [key, held] of set.regexes) {
				if (!regexes.has(key)) regexes.set(key, held);
			}
		}
		const naming = new Set<HeldSource>();
		for (const { source } of values.values()) naming.add(source);
		for (const { source } of regexes.values()) naming.add(source);
		const cuts = new Set<string>();
		for (const [value, held] of values) {
			if (held.cuts) cuts.add(value).add(held.escaped);
		}
		// Labels are computed over every secret the snapshot holds, so a value added later still never shows in a marker.
		let labelled = labelledMatcher(sets, naming, values, regexes, cuts, new Set());
		const exposed = new Set<HeldSource>();
		for (const source of naming) {
			if (labelled.matcher.mask(source.name) !== source.name) exposed.add(source);
		}
		if (exposed.size > 0) labelled = labelledMatcher(sets, naming, values, regexes, cuts, exposed);
		logger.info("Session store masking sources", { sources: labelled.listed });
		return new SessionStoreMask(
			labelled.matcher,
			labelled.sources,
			labelled.literals === 0 && regexes.size === 0,
			this.#brokerBearers,
		);
	}
}

const processMaskers = new Map<string, SessionStoreMasker>();

/**
 * The process-wide masker for `agentDir`, shared by every session writer of that agent dir: one
 * masker per agent dir, a snapshot per `cwd`. Whether a writer masks is up to its session's
 * `secrets.maskSessionStore` (`SessionManager.storeMask`).
 */
export function processSessionStoreMasker(agentDir: string): SessionStoreMasker {
	let masker = processMaskers.get(agentDir);
	if (masker === undefined) {
		masker = new SessionStoreMasker({ agentDir });
		processMaskers.set(agentDir, masker);
	}
	return masker;
}

/**
 * Makes the history.db `record` write of session `owner.getSessionId()`: `write` gets `text` through
 * the mask `owner.storeMask()` gives (`text` itself while there is none). A mask that cannot be
 * built, or that fails on `text`, skips that write and logs it: it is never made with the value
 * unmasked, and a history.db write never fails the rename or the recap it serves.
 */
export function recordMaskedHistory(
	owner: { storeMask(): SessionStoreMask | null; getSessionId(): string },
	text: string,
	record: "title" | "recap",
	write: (stored: string) => void,
): void {
	let stored: string;
	try {
		stored = owner.storeMask()?.maskText(text) ?? text;
	} catch (err) {
		logger.warn("Session store masking failed; skipped a history.db write", {
			sessionId: owner.getSessionId(),
			record,
			error: toError(err).message,
		});
		return;
	}
	write(stored);
}

/** What a session binds its session manager's store masking to (`SessionManager.setStoreMasking`). */
export interface StoreMaskingBinding {
	/** The session's `secrets.maskSessionStore`, read at each write. */
	readonly enabled: () => boolean;
	/** The session's agent dir, whose secrets.yml the mask holds. */
	readonly agentDir: string;
}

/** The store masking binding of the session whose settings are `settings`: its setting and its agent dir. */
export function storeMaskingOf(settings: Settings): StoreMaskingBinding {
	return { enabled: () => cfgSecretsMaskSessionStore.get(settings), agentDir: settings.getAgentDir() };
}

/**
 * The mask a writer for `cwd` applies under `settings` now. While their `secrets.maskSessionStore` is off, it is
 * {@link brokerFileStoreMask}: only the broker credential file's bearers, or `null` without that file.
 */
export function settingsStoreMask(settings: Settings, cwd: string): SessionStoreMask | null {
	const { enabled, agentDir } = storeMaskingOf(settings);
	return enabled() ? processSessionStoreMasker(agentDir).snapshot(cwd) : brokerFileStoreMask();
}

/** The bearers {@link brokerFileStoreMask} last built its mask from, and that mask. */
let brokerFileMask: { readonly bearers: string; readonly mask: SessionStoreMask } | undefined;

/**
 * The mask of a write while `secrets.maskSessionStore` is off: every bearer the broker credential
 * file has held, read again at each write, or `null` while no credential file is set. The setting
 * governs the other sources; a launcher that uses the file keeps the bearer out of the environment,
 * and no setting stores it. As the masker does, a label that would show a held value is replaced by
 * its position. As every mask does, it masks a bearer its marker's text holds once more
 * ({@link SessionStoreMask}), so a write never fails for a bearer.
 */
export function brokerFileStoreMask(): SessionStoreMask | null {
	const bearers = [...readAuthBrokerFileBearers()];
	if (bearers.length === 0) return null;
	const key = bearers.join("\0");
	if (brokerFileMask?.bearers !== key) {
		const name = bearers.some(bearer => AUTH_BROKER_TOKEN_FILE_ENV.includes(bearer))
			? "#1"
			: AUTH_BROKER_TOKEN_FILE_ENV;
		const marker = `${MARKER_PREFIX}file:${name}]`;
		const literals = new Map<string, string>();
		for (const form of bearerForms(bearers)) literals.set(form, marker);
		const matcher = buildSessionStoreMatcher(literals, [], new Set());
		brokerFileMask = {
			bearers: key,
			mask: new SessionStoreMask(matcher, [{ kind: "file", name }], false, bearers),
		};
	}
	return brokerFileMask.mask;
}
