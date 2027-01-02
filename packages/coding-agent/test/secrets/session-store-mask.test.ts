import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { AUTH_BROKER_BEARER_REDACTION } from "@oh-my-pi/pi-ai/auth-broker/credential-file-bearers";
import { buildSecretObfuscator, collectEnvSecrets } from "@oh-my-pi/pi-coding-agent/secrets";
import { obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { loadSecretsFile } from "@oh-my-pi/pi-coding-agent/secrets/secrets-file";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import * as storeMatcher from "@oh-my-pi/pi-coding-agent/secrets/session-store-matcher";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { StreamPaintEncoder } from "@oh-my-pi/pi-coding-agent/stream/paint-encoder";
import { StreamRedactor } from "@oh-my-pi/pi-coding-agent/stream/redactor";
import { __saveDirsForTests, isRecord, logger, setAgentDir } from "@oh-my-pi/pi-utils";
import { failNextReads, plainYml, settledClock, sourceReadWarnings, YML_MARKER } from "../helpers/masker-sources";
import { restoreEnvValue } from "../helpers/settings-test-state";

const MODULE_PATH = path.join(import.meta.dir, "../../src/secrets/session-store-mask.ts");
const ENV_VALUE = "alpha-bravo-charlie-1234";
const FILE_VALUE = "file-held-value-5678";
const MINUTE = 60_000;

let root: string;
let cwd: string;
let agentDir: string;
let projectYml: string;
let globalYml: string;
let clock: number;

beforeEach(async () => {
	root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "session-store-masking-"));
	cwd = path.join(root, "project");
	agentDir = path.join(root, "agent");
	projectYml = path.join(cwd, ".omp", "secrets.yml");
	globalYml = path.join(agentDir, "secrets.yml");
	await fs.promises.mkdir(path.join(cwd, ".omp"), { recursive: true });
	await fs.promises.mkdir(agentDir, { recursive: true });
	clock = 1_000_000;
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.promises.rm(root, { recursive: true, force: true });
});

function maskerFor(env: Record<string, string>): storeMask.SessionStoreMasker {
	return new storeMask.SessionStoreMasker({ env: () => env, agentDir, now: () => clock });
}

async function writeFile(name: string, content: string): Promise<string> {
	const filePath = path.join(root, name);
	await Bun.write(filePath, content);
	return filePath;
}

/** Lets the masker's "handed out in this synchronous run" flag clear. */
async function nextRun(): Promise<void> {
	await Promise.resolve();
}

const ENV_MARKER = "[REDACTED:env:SERVICE_API_KEY]";
const FILE_MARKER = "[REDACTED:file:EXAMPLE_TOKEN_FILE]";
const NOW = 1_700_000_000_000;

/** `text` as JSON text holds it. */
function jsonEscaped(text: string): string {
	return JSON.stringify(text).slice(1, -1);
}

/**
 * `chars` characters of JSON lines about `word`. Its quotes, spaces and line ends each take several
 * pattern characters once escaped, so a pattern that held it whole would pass the 1,048,576
 * characters the engine accepts long before the text passes the 1 MiB a `_FILE` may hold.
 */
function jsonLines(chars: number, word: string): string {
	const lines: string[] = [];
	for (let row = 0, length = 0; length < chars; row++) {
		const line = JSON.stringify({ row, note: `${word} lantern orchard`, places: ["meadow", "harbor"] });
		lines.push(line);
		length += line.length + 1;
	}
	const text = lines.join("\n").slice(0, chars);
	// A `_FILE` value is trimmed: it must not end in white space.
	return /\s$/.test(text) ? `${text.slice(0, -1)}x` : text;
}

interface MaskedSession {
	manager: SessionManager;
	/** The persistence errors the session reported. */
	errors: Error[];
}

/**
 * A file-backed session in `cwd` whose writes take their mask from `masker`, as the manager of a
 * session with the setting on takes it from the process masker.
 */
async function sessionMaskedBy(masker: storeMask.SessionStoreMasker): Promise<MaskedSession> {
	spyOn(storeMask, "processSessionStoreMasker").mockReturnValue(masker);
	const manager = SessionManager.create(cwd, path.join(root, "sessions"), new FileSessionStorage());
	manager.setStoreMasking({ enabled: () => true, agentDir });
	const errors: Error[] = [];
	manager.onPersistenceError(error => errors.push(error));
	await manager.ensureOnDisk();
	return { manager, errors };
}

/** The content of each message the session file of `manager` holds, in file order. */
async function storedContents(manager: SessionManager): Promise<string[]> {
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const contents: string[] = [];
	for (const record of Bun.JSONL.parse(await Bun.file(file).text())) {
		if (isRecord(record) && isRecord(record.message) && typeof record.message.content === "string") {
			contents.push(record.message.content);
		}
	}
	return contents;
}

/** The details of each call of `spy`, a spy on a `logger` method, whose message is `message`. */
function loggedDetails(spy: { mock: { calls: unknown[][] } }, message: string): unknown[] {
	return spy.mock.calls.filter(call => call[0] === message).map(call => call[1]);
}

describe("SessionStoreMasker sources", () => {
	it("replaces each source's value with a marker that names the source", async () => {
		const tokenFile = await writeFile("token.txt", FILE_VALUE);
		await Bun.write(
			projectYml,
			[
				"- type: plain",
				"  content: project-plain-value-90",
				"  friendlyName: build cache",
				"- type: regex",
				"  content: 'order-[0-9]{6}'",
			].join("\n"),
		);
		await Bun.write(globalYml, plainYml("global-plain-value-12"));
		const mask = maskerFor({ SERVICE_API_KEY: ENV_VALUE, EXAMPLE_TOKEN_FILE: tokenFile }).snapshot(cwd);

		const text = [ENV_VALUE, FILE_VALUE, "project-plain-value-90", "order-123456", "global-plain-value-12"].join(" ");
		expect(mask.maskText(text)).toBe(
			[
				"[REDACTED:env:SERVICE_API_KEY]",
				"[REDACTED:file:EXAMPLE_TOKEN_FILE]",
				"[REDACTED:secrets.yml:BUILDCACHE]",
				"[REDACTED:secrets.yml:project#2]",
				"[REDACTED:secrets.yml:global#1]",
			].join(" "),
		);
	});

	it("holds a secret-named variable only at 8 characters or more", () => {
		const belowFloor = "abcdefg";
		const atFloor = "abcdefgh";
		const mask = maskerFor({ SERVICE_API_KEY: belowFloor, EXAMPLE_API_KEY: atFloor }).snapshot(cwd);
		expect(mask.maskText("abcdefg abcdefgh")).toBe("abcdefg [REDACTED:env:EXAMPLE_API_KEY]");
	});

	it("leaves out git config keys and the askpass helper", () => {
		const gitKey = "http.extraheader";
		const askpass = "/usr/local/bin/askpass-helper";
		const urlPart = "key-url-pass-word-55";
		const env = {
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: gitKey,
			GIT_CONFIG_KEY_1: "postgres" + "://app:" + urlPart + "@db.invalid/x",
			SSH_ASKPASS: askpass,
			EXAMPLE_API_KEY: ENV_VALUE,
		};
		const mask = maskerFor(env).snapshot(cwd);
		const text = `${gitKey} ${askpass} ${urlPart}`;
		expect(mask.maskText(text)).toBe(text);
		expect(mask.sources).toEqual([{ kind: "env", name: "EXAMPLE_API_KEY" }]);
	});

	it("masks a _FILE value whose file ends in a newline", async () => {
		const tokenFile = await writeFile("token.txt", `${FILE_VALUE}\n`);
		const mask = maskerFor({ EXAMPLE_TOKEN_FILE: tokenFile }).snapshot(cwd);
		expect(mask.maskText(`auth ${FILE_VALUE} done`)).toBe("auth [REDACTED:file:EXAMPLE_TOKEN_FILE] done");
	});

	it("masks the bare broker bearer from its credential JSON before saving text", async () => {
		const url = "https://fixture-broker.example";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: FILE_VALUE }));
		await fs.promises.chmod(file, 0o600);
		const mask = maskerFor({ OMP_AUTH_BROKER_TOKEN_FILE: file }).snapshot(cwd);
		expect(mask.maskText(`${url} Authorization: Bearer ${FILE_VALUE}`)).toBe(
			`${url} Authorization: Bearer [REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]`,
		);
	});

	it("masks both broker bearers immediately after file rotation", async () => {
		const url = "https://fixture-broker.example";
		const next = "file-newer-value-7890";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: FILE_VALUE }));
		const masker = maskerFor({ OMP_AUTH_BROKER_TOKEN_FILE: file });
		const marker = "[REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]";
		expect(masker.snapshot(cwd).maskText(FILE_VALUE)).toBe(marker);
		const replacement = await writeFile("credential.next", JSON.stringify({ url, token: next }));
		await fs.promises.rename(replacement, file);
		expect(masker.snapshot(cwd).maskText(`${FILE_VALUE} ${next}`)).toBe(`${marker} ${marker}`);
	});

	it("obfuscates the bare broker bearer before provider calls", async () => {
		const url = "https://fixture-broker.example";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: FILE_VALUE }));
		await fs.promises.chmod(file, 0o600);
		const saved = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
		try {
			process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
			const entries = collectEnvSecrets().filter(entry => entry.content === FILE_VALUE);
			const sent = new SecretObfuscator(entries).obfuscate(`${url} Authorization: Bearer ${FILE_VALUE}`);
			expect(sent).not.toContain(FILE_VALUE);
			expect(sent).toStartWith(`${url} Authorization: Bearer `);
		} finally {
			restoreEnvValue("OMP_AUTH_BROKER_TOKEN_FILE", saved);
		}
	});

	it("follows a symbolic link to the _FILE target", async () => {
		const target = await writeFile("target.txt", FILE_VALUE);
		const link = path.join(root, "link.txt");
		fs.symlinkSync(target, link);
		const mask = maskerFor({ EXAMPLE_TOKEN_FILE: link }).snapshot(cwd);
		expect(mask.maskText(FILE_VALUE)).toBe("[REDACTED:file:EXAMPLE_TOKEN_FILE]");
	});

	it("skips a directory, a file over 1 MiB and a short file, and still reads the other files", async () => {
		const directory = path.join(root, "directory");
		await fs.promises.mkdir(directory);
		const env = {
			DIRECTORY_FILE: directory,
			OVERSIZED_FILE: await writeFile("oversized.txt", "b".repeat(1024 * 1024 + 1)),
			SHORT_FILE: await writeFile("short.txt", "short\n"),
			SERVICE_FILE: await writeFile("service.txt", FILE_VALUE),
		};
		expect(maskerFor(env).snapshot(cwd).sources).toEqual([{ kind: "file", name: "SERVICE_FILE" }]);
	});

	it.skipIf(process.getuid?.() === 0)("skips an unreadable file and still reads the other files", async () => {
		const locked = await writeFile("locked.txt", "locked-file-value-31");
		fs.chmodSync(locked, 0o000);
		const env = { LOCKED_FILE: locked, SERVICE_FILE: await writeFile("service.txt", FILE_VALUE) };
		const mask = maskerFor(env).snapshot(cwd);
		expect(mask.sources).toEqual([{ kind: "file", name: "SERVICE_FILE" }]);
		expect(mask.maskText("locked-file-value-31")).toBe("locked-file-value-31");
	});

	// A FIFO with no writer blocks a plain open in the kernel, where no timer in
	// this process can reach it, so the probe runs in a child the spawn timeout
	// kills: a regression fails here instead of hanging the suite.
	it.skipIf(process.platform === "win32")(
		"skips a FIFO without blocking",
		async () => {
			const fifo = path.join(root, "pipe");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const serviceFile = await writeFile("service.txt", FILE_VALUE);
			const probe = await writeFile(
				"probe.ts",
				[
					`import { SessionStoreMasker } from ${JSON.stringify(MODULE_PATH)};`,
					"const [fifo, serviceFile, dir] = process.argv.slice(2);",
					"const env = { PIPE_FILE: fifo, SERVICE_FILE: serviceFile };",
					"const masker = new SessionStoreMasker({ env: () => env, agentDir: dir });",
					"process.stdout.write(JSON.stringify(masker.snapshot(dir).sources));",
				].join("\n"),
			);
			const child = Bun.spawn([process.execPath, probe, fifo, serviceFile, root], {
				stdout: "pipe",
				stderr: "ignore",
				env: { ...process.env, PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: agentDir },
				timeout: 15_000,
				killSignal: "SIGKILL",
			});
			const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toEqual([{ kind: "file", name: "SERVICE_FILE" }]);
		},
		20_000,
	);

	it("masks the password of a connection URL inside a _FILE's content", async () => {
		const inFile = "pass-word-in-file-42";
		const dsnFile = await writeFile("dsn.txt", `# primary\n${"postgres" + "://app:" + inFile + "@db.invalid/x"}\n`);
		const mask = maskerFor({ SERVICE_DSN_FILE: dsnFile }).snapshot(cwd);
		expect(mask.maskText(`retrying with ${inFile}`)).toBe("retrying with [REDACTED:file:SERVICE_DSN_FILE]");
	});
});

describe("SessionStoreMasker refresh", () => {
	it("keeps masking a rotated file's old value once the refresh reads the new one", async () => {
		const tokenFile = await writeFile("token.txt", "first-file-value-1111");
		const masker = maskerFor({ EXAMPLE_TOKEN_FILE: tokenFile });
		masker.snapshot(cwd);
		await Bun.write(tokenFile, "second-file-value-22222");
		await nextRun();
		clock += MINUTE;
		expect(masker.snapshot(cwd).maskText("first-file-value-1111 second-file-value-22222")).toBe(
			"[REDACTED:file:EXAMPLE_TOKEN_FILE] [REDACTED:file:EXAMPLE_TOKEN_FILE]",
		);
	});

	it.skipIf(process.getuid?.() === 0)(
		"reads a secrets.yml again at the next refresh once a permission fix makes it readable",
		async () => {
			const value = "project-plain-value-90";
			await Bun.write(projectYml, plainYml(value));
			fs.chmodSync(projectYml, 0o000);
			const masker = maskerFor({});
			expect(masker.snapshot(cwd).maskText(value)).toBe(value);
			// The ctime moves in clock ticks: repeat the fix until it shows there, as a later fix would.
			const lockedCtime = fs.statSync(projectYml, { bigint: true }).ctimeNs;
			do {
				fs.chmodSync(projectYml, 0o600);
			} while (fs.statSync(projectYml, { bigint: true }).ctimeNs === lockedCtime);
			await nextRun();
			clock += MINUTE;
			expect(masker.snapshot(cwd).maskText(value)).toBe("[REDACTED:secrets.yml:project#1]");
		},
	);

	it("picks up a variable set after the build at the first refresh a minute later, outside the current run", async () => {
		const late = "late-secret-value-333";
		const env: Record<string, string> = {};
		const masker = maskerFor(env);
		masker.snapshot(cwd);
		env.SERVICE_API_KEY = late;
		await nextRun();

		clock += MINUTE - 1;
		expect(masker.snapshot(cwd).maskText(late)).toBe(late);
		// Same synchronous run as the call above: no refresh even though the minute has passed.
		clock += 1;
		expect(masker.snapshot(cwd).maskText(late)).toBe(late);

		await nextRun();
		expect(masker.snapshot(cwd).maskText(late)).toBe("[REDACTED:env:SERVICE_API_KEY]");
	});
});

describe("SessionStoreMask matching", () => {
	it("masks a value that contains another whole, with the longer value's marker", async () => {
		const inner = "inner-pass-word-77";
		const url = "postgres" + "://app:" + inner + "@db.invalid/x";
		await Bun.write(projectYml, ["- type: plain", `  content: '${url}'`, "  friendlyName: primary dsn"].join("\n"));
		const mask = maskerFor({ SERVICE_DSN: url }).snapshot(cwd);
		expect(mask.maskText(`dsn=${url} pw=${inner}`)).toBe(
			"dsn=[REDACTED:secrets.yml:PRIMARYDSN] pw=[REDACTED:env:SERVICE_DSN]",
		);
	});

	it("masks a multi-line _FILE value as written and inside JSON text, where it is escaped", async () => {
		const value = 'first line of the "held" file\nsecond line of the held file';
		const escaped = JSON.stringify(value).slice(1, -1);
		const marker = "[REDACTED:file:EXAMPLE_KEY_FILE]";
		const mask = maskerFor({ EXAMPLE_KEY_FILE: await writeFile("key.txt", `${value}\n`) }).snapshot(cwd);
		expect(mask.maskText(`key: ${value}.`)).toBe(`key: ${marker}.`);

		const json = mask.maskText(JSON.stringify({ report: `deploy with ${value}`, lines: [value] }, null, 2));
		expect(JSON.parse(json)).toEqual({ report: `deploy with ${marker}`, lines: [marker] });
		expect([json.includes(value), json.includes(escaped)]).toEqual([false, false]);
	});

	it("is idempotent with a broad secrets.yml regex over text that holds markers and values", async () => {
		await Bun.write(projectYml, ["- type: regex", "  content: '[A-Za-z0-9_]{8,}'"].join("\n"));
		const mask = maskerFor({ SERVICE_API_KEY: ENV_VALUE }).snapshot(cwd);
		// The regex matches "REDACTED" and the variable name, yet exact markers stay as they are.
		expect(mask.maskText(`[REDACTED:env:#1] identifier_long ${ENV_VALUE}`)).toBe(
			"[REDACTED:env:#1] [REDACTED:secrets.yml:project#1] [REDACTED:env:#1]",
		);
		const inputs = [
			`key ${ENV_VALUE} and identifier_long_word`,
			"[REDACTED:env:#1] then longidentifier [REDACTED:secrets.yml:project#1]",
			`[REDACTED:${ENV_VALUE}] [REDACTED:env:SERVICE_API_KEY]`,
			"nested [REDACTED:secrets.yml:[REDACTED:env:#1]] tail_identifier",
		];
		for (const input of inputs) {
			const once = mask.maskText(input);
			expect(once).not.toContain(ENV_VALUE);
			expect(mask.maskText(once)).toBe(once);
		}
	});

	it("masks a value inside text shaped like a marker", () => {
		const mask = maskerFor({ SERVICE_API_KEY: ENV_VALUE }).snapshot(cwd);
		expect(mask.maskText(`[REDACTED:${ENV_VALUE}]`)).toBe("[REDACTED:[REDACTED:env:SERVICE_API_KEY]]");
	});

	it("labels a source by its index when its name would show a held value", async () => {
		await Bun.write(
			projectYml,
			[
				"- type: plain",
				"  content: PLUTOVALUE42",
				"  friendlyName: plutovalue42",
				"- type: plain",
				"  mode: replace",
				"  content: API",
			].join("\n"),
		);
		const mask = maskerFor({ SERVICE_API_KEY: ENV_VALUE }).snapshot(cwd);
		expect(mask.maskText(`PLUTOVALUE42 ${ENV_VALUE}`)).toBe("[REDACTED:secrets.yml:project#1] [REDACTED:env:#1]");
		expect(mask.sources).toEqual([
			{ kind: "env", name: "#1" },
			{ kind: "secrets.yml", name: "project#1" },
			{ kind: "secrets.yml", name: "project#2" },
		]);
	});

	it("skips a secrets.yml that is not an array and an invalid entry while the other sources still mask", async () => {
		await Bun.write(projectYml, "content: not-a-list-value-1\n");
		await Bun.write(
			globalYml,
			[
				"- type: other",
				"  content: invalid-entry-value-2",
				"- type: plain",
				"  content: global-plain-value-12",
			].join("\n"),
		);
		const mask = maskerFor({ SERVICE_API_KEY: ENV_VALUE }).snapshot(cwd);
		expect(mask.maskText(`not-a-list-value-1 invalid-entry-value-2 global-plain-value-12 ${ENV_VALUE}`)).toBe(
			"not-a-list-value-1 invalid-entry-value-2 [REDACTED:secrets.yml:global#2] [REDACTED:env:SERVICE_API_KEY]",
		);
	});
});

it("applies the ordinary journal mask to journal-only prompt blocks", async () => {
	const { manager, errors } = await sessionMaskedBy(maskerFor({ SERVICE_API_KEY: ENV_VALUE }));
	try {
		manager.appendCustomEntry("system-prompt", {
			digest: "d1",
			blocks: [`Use ${ENV_VALUE}`, "Keep α"],
			journalOnly: true,
		});
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const journal = await Bun.file(file).text();
		expect(journal.includes(ENV_VALUE)).toBe(false);
		const entry = Bun.JSONL.parse(journal).find(row => isRecord(row) && row.customType === "system-prompt");
		expect(entry).toMatchObject({
			data: { digest: "d1", blocks: [`Use ${ENV_MARKER}`, "Keep α"], journalOnly: true },
		});
		expect(errors).toEqual([]);
	} finally {
		await manager.close();
	}
});

describe("K22: a held value set past the pattern size the engine accepts", () => {
	/**
	 * Whether `text` becomes `expected` when `masker` masks it and when a session write under file
	 * storage stores it, and how many errors that session reported. Booleans and a count, so a
	 * failure prints no value.
	 */
	async function maskedAs(
		masker: storeMask.SessionStoreMasker,
		text: string,
		expected: string,
	): Promise<{ direct: boolean; stored: boolean; errors: number }> {
		const direct = masker.snapshot(cwd).maskText(text) === expected;
		const { manager, errors } = await sessionMaskedBy(masker);
		manager.appendMessage({ role: "user", content: text, timestamp: NOW });
		const contents = await storedContents(manager);
		await manager.close();
		return { direct, stored: contents.length === 1 && contents[0] === expected, errors: errors.length };
	}

	it("K22 (a): masks a _FILE value of 700,000 characters and an env value, as written and as JSON text holds them", async () => {
		const fileValue = jsonLines(700_000, "alpha");
		const masker = maskerFor({
			EXAMPLE_TOKEN_FILE: await writeFile("large.txt", fileValue),
			SERVICE_API_KEY: ENV_VALUE,
		});
		const text = [fileValue, jsonEscaped(fileValue), ENV_VALUE].join("\n");
		const expected = [FILE_MARKER, FILE_MARKER, ENV_MARKER].join("\n");
		expect(await maskedAs(masker, text, expected)).toEqual({ direct: true, stored: true, errors: 0 });
	}, 60_000);

	it("K22 (b): masks each of 4,000 env values of 300 characters, as written and as JSON text holds them", async () => {
		const env: Record<string, string> = {};
		const values: string[] = [];
		const markers: string[] = [];
		for (let n = 0; n < 4_000; n++) {
			const value = `${`"row ${n}" ${"meadow harbor lantern orchard ".repeat(10)}`.slice(0, 299)}.`;
			env[`SERVICE_${n}_TOKEN`] = value;
			values.push(value);
			markers.push(`[REDACTED:env:SERVICE_${n}_TOKEN]`);
		}
		const text = [...values, ...values.map(jsonEscaped)].join("\n");
		const expected = [...markers, ...markers].join("\n");
		expect(await maskedAs(maskerFor(env), text, expected)).toEqual({ direct: true, stored: true, errors: 0 });
	}, 60_000);

	it("K22 (c): masks a _FILE value that grows past that size at the next refresh, and the value it held before", async () => {
		const before = "first-file-value-1111";
		const tokenFile = await writeFile("growing.txt", before);
		const masker = maskerFor({ EXAMPLE_TOKEN_FILE: tokenFile });
		expect(masker.snapshot(cwd).maskText(before)).toBe(FILE_MARKER);

		const grown = jsonLines(700_000, "bravo");
		await Bun.write(tokenFile, grown);
		await nextRun();
		clock += MINUTE;
		const text = [before, grown, jsonEscaped(grown)].join("\n");
		const expected = [FILE_MARKER, FILE_MARKER, FILE_MARKER].join("\n");
		expect(await maskedAs(masker, text, expected)).toEqual({ direct: true, stored: true, errors: 0 });
	}, 60_000);
});

describe("K23: a refresh whose read of a source fails", () => {
	it("K23: keeps masking what it holds, logs the source and the cause, and reads the source again at the next refresh", async () => {
		// Each rotation changes the value's length, so it always changes the file's stat.
		const [ymlBefore, ymlAfter] = ["yml-held-value-A1", "yml-held-value-A22"];
		const [fileBefore, fileAfter] = ["file-held-value-B1", "file-held-value-B22"];
		const tokenFile = await writeFile("rotating.txt", fileBefore);
		await Bun.write(projectYml, plainYml(ymlBefore));
		// Each read comes after both files have settled, so a read that succeeds keeps their stamps.
		clock = settledClock([tokenFile, projectYml]);
		const masker = maskerFor({ EXAMPLE_TOKEN_FILE: tokenFile });
		const text = [ymlBefore, fileBefore, ymlAfter, fileAfter].join(" ");
		const beforeRotation = [YML_MARKER, FILE_MARKER, ymlAfter, fileAfter].join(" ");
		expect(masker.snapshot(cwd).maskText(text)).toBe(beforeRotation);

		// Both rotate, and the next read of each fails in a way that leaves the file's stat as it is.
		await Bun.write(projectYml, plainYml(ymlAfter));
		await Bun.write(tokenFile, fileAfter);
		const pending = failNextReads([projectYml, tokenFile]);
		const warnings = sourceReadWarnings();
		await nextRun();
		// The rotated files have settled too: a stamp the failed read kept would hold at the next refresh.
		clock = Math.max(clock + MINUTE, settledClock([tokenFile, projectYml]));
		// The write goes on under what the masker held.
		expect(masker.snapshot(cwd).maskText(text)).toBe(beforeRotation);
		expect(pending.size).toBe(0);

		// Neither file has changed since the rotation: each is read again because its read had failed.
		await nextRun();
		clock += MINUTE;
		expect(masker.snapshot(cwd).maskText(text)).toBe([YML_MARKER, FILE_MARKER, YML_MARKER, FILE_MARKER].join(" "));
		expect(warnings()).toEqual([
			{ kind: "file", source: "EXAMPLE_TOKEN_FILE", cause: "EIO" },
			{ kind: "secrets.yml", source: projectYml, cause: "EIO" },
		]);
	});

	it("K23 (same tick): reads again a source rotated to a value of the same length in the clock tick of its last read, after the read that follows fails", async () => {
		const [ymlBefore, ymlAfter] = ["yml-held-value-A1", "yml-held-value-A2"];
		const [fileBefore, fileAfter] = ["file-held-value-B1", "file-held-value-B2"];
		const tokenFile = await writeFile("rotating.txt", fileBefore);
		await Bun.write(projectYml, plainYml(ymlBefore));
		const files = [tokenFile, projectYml];
		// Each stat the masker takes of either file is the one its first read saw: the stat a rewrite of
		// the same length leaves when it falls in the tick of the filesystem's clock that read fell in.
		const realStatSync = fs.statSync;
		const firstSeen = new Map<string, fs.BigIntStats>();
		spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
			const stat = realStatSync(file, options);
			if (typeof file !== "string" || !files.includes(file)) return stat;
			if (!firstSeen.has(file)) firstSeen.set(file, stat as fs.BigIntStats);
			return firstSeen.get(file);
		}) as typeof fs.statSync);
		// The first read comes in the millisecond of the files' last change, as it does right after the writes.
		clock = Math.max(...files.map(file => Number(realStatSync(file, { bigint: true }).ctimeNs / 1_000_000n)));
		const masker = maskerFor({ EXAMPLE_TOKEN_FILE: tokenFile });
		const text = [ymlBefore, fileBefore, ymlAfter, fileAfter].join(" ");
		const beforeRotation = [YML_MARKER, FILE_MARKER, ymlAfter, fileAfter].join(" ");
		expect(masker.snapshot(cwd).maskText(text)).toBe(beforeRotation);

		// Both rotate in that tick, and the next read of each fails in a way that leaves the file's stat as it is.
		await Bun.write(projectYml, plainYml(ymlAfter));
		await Bun.write(tokenFile, fileAfter);
		const pending = failNextReads(files);
		const warnings = sourceReadWarnings();
		await nextRun();
		clock += MINUTE;
		expect(masker.snapshot(cwd).maskText(text)).toBe(beforeRotation);
		expect(pending.size).toBe(0);

		await nextRun();
		clock += MINUTE;
		expect(masker.snapshot(cwd).maskText(text)).toBe([YML_MARKER, FILE_MARKER, YML_MARKER, FILE_MARKER].join(" "));
		expect(warnings()).toEqual([
			{ kind: "file", source: "EXAMPLE_TOKEN_FILE", cause: "EIO" },
			{ kind: "secrets.yml", source: projectYml, cause: "EIO" },
		]);
	});
});

describe("K32: a source rewritten in the clock tick of its read", () => {
	it("K32: reads again a file a same-size rewrite left with the stat its read saw, until a read 2 s after its last change keeps its stamp", async () => {
		const ymlValues = ["yml-held-value-C1", "yml-held-value-C2", "yml-held-value-C3"];
		const fileValues = ["file-held-value-D1", "file-held-value-D2", "file-held-value-D3"];
		const tokenFile = await writeFile("same-tick.txt", fileValues[0]);
		await Bun.write(projectYml, plainYml(ymlValues[0]));
		const files = [tokenFile, projectYml];
		// The stat each read sees: both files as one tick of the filesystem's clock left them, so a
		// rewrite of the same size in that tick leaves the stat as it is.
		const realStatSync = fs.statSync;
		const frozen = new Map<string, fs.BigIntStats>();
		const freezeAt = (tickMs: number): void => {
			const tickNs = BigInt(tickMs) * 1_000_000n;
			for (const file of files) {
				const real = realStatSync(file, { bigint: true });
				const times = { mtimeNs: tickNs, ctimeNs: tickNs, mtimeMs: BigInt(tickMs), ctimeMs: BigInt(tickMs) };
				frozen.set(file, Object.assign(Object.create(Object.getPrototypeOf(real)), real, times));
			}
		};
		spyOn(fs, "statSync").mockImplementation(
			((file: fs.PathLike, options?: fs.StatSyncOptions) =>
				(typeof file === "string" ? frozen.get(file) : undefined) ??
				realStatSync(file, options)) as typeof fs.statSync,
		);
		const opens = spyOn(fs, "openSync");
		/** The test's files the masker opened since call `start` of `openSync`. */
		const openedSince = (start: number): string[] =>
			opens.mock.calls
				.slice(start)
				.map(call => String(call[0]))
				.filter(file => files.includes(file))
				.sort();
		const text = [0, 1, 2].flatMap(i => [ymlValues[i], fileValues[i]]).join(" ");
		/** `text` masked by a masker that holds the first `held` values of each source. */
		const masked = (held: number): string =>
			[0, 1, 2].flatMap(i => (i < held ? [YML_MARKER, FILE_MARKER] : [ymlValues[i], fileValues[i]])).join(" ");
		const tick = Number(realStatSync(projectYml, { bigint: true }).ctimeNs / 1_000_000n);
		freezeAt(tick);
		const masker = maskerFor({ EXAMPLE_TOKEN_FILE: tokenFile });

		// The first read comes 1,999 ms after the tick: too soon to keep either stamp.
		clock = tick + 1_999;
		let start = opens.mock.calls.length;
		expect(masker.snapshot(cwd).maskText(text)).toBe(masked(1));
		expect(openedSince(start)).toEqual([...files].sort());

		// Both rotate within that tick, so each still has the stat the read saw: each is read again.
		await Bun.write(projectYml, plainYml(ymlValues[1]));
		await Bun.write(tokenFile, fileValues[1]);
		await nextRun();
		clock += MINUTE;
		start = opens.mock.calls.length;
		expect(masker.snapshot(cwd).maskText(text)).toBe(masked(2));
		expect(openedSince(start)).toEqual([...files].sort());

		// Both rotate in a later tick, and the next read comes exactly 2,000 ms after it: it keeps both stamps.
		await Bun.write(projectYml, plainYml(ymlValues[2]));
		await Bun.write(tokenFile, fileValues[2]);
		freezeAt(clock + MINUTE - 2_000);
		await nextRun();
		clock += MINUTE;
		start = opens.mock.calls.length;
		expect(masker.snapshot(cwd).maskText(text)).toBe(masked(3));
		expect(openedSince(start)).toEqual([...files].sort());

		// Settled by that read: the next refresh opens neither file.
		await nextRun();
		clock += MINUTE;
		start = opens.mock.calls.length;
		expect(masker.snapshot(cwd).maskText(text)).toBe(masked(3));
		expect(openedSince(start)).toEqual([]);
	});
});

describe("a broker credential rewritten in place in the clock tick of its read", () => {
	const url = "https://fixture-broker.example";
	// One length, so the rewrite leaves the file's size as the reader saw it.
	const first = "alphaSameTickBearer0001";
	const next = "bravoSameTickBearer0002";

	/** Linux updates ctime on rewrites, so stub stat to model two equal-size writes in one filesystem tick. */
	async function credentialRewrittenInTick(): Promise<{ file: string; rewrite: () => Promise<void> }> {
		const file = await writeFile("credential.json", JSON.stringify({ url, token: first }));
		await fs.promises.chmod(file, 0o600);
		const realStatSync = fs.statSync;
		const stamp = realStatSync(file, { bigint: true });
		spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) =>
			target === file ? stamp : realStatSync(target, options)) as typeof fs.statSync);
		const rewrite = async (): Promise<void> => {
			await Bun.write(file, JSON.stringify({ url, token: next }));
			const real = realStatSync(file, { bigint: true });
			// The fixture must not turn the rewrite into a replacement-file race.
			expect([real.dev, real.ino, real.size]).toEqual([stamp.dev, stamp.ino, stamp.size]);
		};
		return { file, rewrite };
	}

	it("masks the rewritten bearer at the next write", async () => {
		const { file, rewrite } = await credentialRewrittenInTick();
		const masker = maskerFor({ OMP_AUTH_BROKER_TOKEN_FILE: file });
		const marker = "[REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]";
		expect(masker.snapshot(cwd).maskText(`before ${first}`)).toBe(`before ${marker}`);

		await rewrite();
		expect(masker.snapshot(cwd).maskText(`after ${first} ${next}`)).toBe(`after ${marker} ${marker}`);
	});

	it("the provider obfuscator masks the rewritten bearer", async () => {
		const { file, rewrite } = await credentialRewrittenInTick();
		const saved = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
		try {
			process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
			const obfuscator = await buildSecretObfuscator({ cwd, agentDir, keyDir: agentDir, includeScanner: true });
			const before: Context = { messages: [{ role: "user", content: `before ${first}`, timestamp: 1 }] };
			expect(JSON.stringify(obfuscateProviderContext(obfuscator, before))).not.toContain(first);

			await rewrite();
			const after: Context = { messages: [{ role: "user", content: `after ${next}`, timestamp: 2 }] };
			expect(JSON.stringify(obfuscateProviderContext(obfuscator, after))).not.toContain(next);
		} finally {
			restoreEnvValue("OMP_AUTH_BROKER_TOKEN_FILE", saved);
		}
	});

	it("the stream redactor masks the rewritten bearer", async () => {
		const { file, rewrite } = await credentialRewrittenInTick();
		const saved = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
		const size = { columns: 40, rows: 1 };
		const paint = (row: string) => ({
			history: [],
			viewport: [row],
			reset: false,
			alt: false,
			cursor: null,
			...size,
		});
		try {
			process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
			const encoder = new StreamPaintEncoder(size, await StreamRedactor.load(cwd, []));
			encoder.push(paint(`first ${first}`));
			expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["first ••••••"] }]);

			await rewrite();
			encoder.push(paint(`next ${next}`));
			expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["next ••••••"] }]);
		} finally {
			restoreEnvValue("OMP_AUTH_BROKER_TOKEN_FILE", saved);
		}
	});
});

describe("the broker credential file with secrets.maskSessionStore off", () => {
	const url = "https://fixture-broker.example";
	const BEARER_MARKER = "[REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]";

	/** Runs `run` with `env` set in the process environment, as a launcher exports it. */
	async function withProcessEnv(env: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
		const saved = Object.entries(env).map(([name]) => [name, process.env[name]] as const);
		try {
			for (const [name, value] of Object.entries(env)) restoreEnvValue(name, value);
			await run();
		} finally {
			for (const [name, value] of saved) restoreEnvValue(name, value);
		}
	}

	/** A session manager whose session has `secrets.maskSessionStore` off. */
	function unmaskedManager(): SessionManager {
		const manager = SessionManager.create(cwd, path.join(root, "sessions"), new FileSessionStorage());
		manager.setStoreMasking({ enabled: () => false, agentDir });
		return manager;
	}

	it("keeps the accepted bearer out of the session file, and stores other secrets as written", async () => {
		const file = await writeFile("credential.json", JSON.stringify({ url, token: FILE_VALUE }));
		await fs.promises.chmod(file, 0o600);
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file, SERVICE_API_KEY: ENV_VALUE }, async () => {
			const manager = unmaskedManager();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: `Bearer ${FILE_VALUE} key ${ENV_VALUE}`, timestamp: NOW });
			const contents = await storedContents(manager);
			await manager.close();
			expect(contents).toEqual([`Bearer ${BEARER_MARKER} key ${ENV_VALUE}`]);
			expect(errors).toEqual([]);
		});
	});

	it("masks each bearer the file has held, and nothing while no credential file is set", async () => {
		const next = "file-rotated-value-9012";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: FILE_VALUE }));
		await fs.promises.chmod(file, 0o600);
		const manager = unmaskedManager();
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			expect(manager.storeMask()?.maskText(FILE_VALUE)).toBe(BEARER_MARKER);
			await Bun.write(file, JSON.stringify({ url, token: next }));
			expect(manager.storeMask()?.maskText(`${FILE_VALUE} ${next}`)).toBe(`${BEARER_MARKER} ${BEARER_MARKER}`);
		});
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: undefined }, async () => {
			expect(manager.storeMask()).toBeNull();
		});
		await manager.close();
	});

	it("masks a bearer with a quote and a backslash in its nested JSON and percent-encoded forms, with the setting off and on", async () => {
		const quoted = 'store"Quoted\\Bearer06';
		const file = await writeFile("credential.json", JSON.stringify({ url, token: quoted }));
		await fs.promises.chmod(file, 0o600);
		const escaped = JSON.stringify(quoted).slice(1, -1);
		const nested = JSON.stringify(escaped).slice(1, -1);
		const encoded = encodeURIComponent(quoted);
		const lowered = encoded.replace(/%[0-9A-F]{2}/g, escape => escape.toLowerCase());
		const forms = [quoted, escaped, nested, encoded, lowered];
		const text = `nested ${nested} url ?t=${encoded} and ${lowered} end`;
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const manager = unmaskedManager();
			const stored = [
				manager.storeMask()?.maskText(text) ?? text,
				maskerFor({ OMP_AUTH_BROKER_TOKEN_FILE: file }).snapshot(cwd).maskText(text),
			];
			await manager.close();
			for (const masked of stored) {
				expect(forms.filter(form => masked.includes(form))).toEqual([]);
				expect(masked).toEndWith(" end");
			}
		});
	});

	it("keeps a bearer that holds marker text out of the stored text, beside a marker too", async () => {
		const inMarker = "REDACTED:file";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: inMarker }));
		await fs.promises.chmod(file, 0o600);
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const manager = unmaskedManager();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: `Bearer ${inMarker} and [${inMarker}:x]`, timestamp: NOW });
			const contents = await storedContents(manager);
			await manager.close();
			const marker = `[${AUTH_BROKER_BEARER_REDACTION}:OMP_AUTH_BROKER_TOKEN_FILE]`;
			expect(contents).toEqual([`Bearer ${marker} and [${marker}:x]`]);
			expect(errors).toEqual([]);
		});
	});

	it("stores every write after one that quotes a bearer inside every marker, also after the bearer changes", async () => {
		const inMarkers = "REDACTED";
		const next = "file-rotated-value-9012";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: inMarkers }));
		await fs.promises.chmod(file, 0o600);
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const manager = unmaskedManager();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: "first clean", timestamp: NOW });
			await manager.flush();
			manager.appendMessage({ role: "user", content: `Bearer ${inMarkers}`, timestamp: NOW });
			await manager.flush();
			manager.appendMessage({ role: "user", content: "second clean", timestamp: NOW });
			await manager.flush();
			await Bun.write(file, JSON.stringify({ url, token: next }));
			manager.appendMessage({ role: "user", content: `third clean, then ${next}`, timestamp: NOW });
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			await manager.close();
			if (!sessionFile) throw new Error("Expected a session file");
			const stored = await Bun.file(sessionFile).text();
			const marker = `[${AUTH_BROKER_BEARER_REDACTION}:file:OMP_AUTH_BROKER_TOKEN_FILE]`;
			const contents = stored
				.split("\n")
				.filter(line => line.length > 0)
				.map(line => JSON.parse(line) as { type?: string; message?: { content?: unknown } })
				.filter(entry => entry.type === "message")
				.map(entry => entry.message?.content);
			expect(contents).toEqual(["first clean", `Bearer ${marker}`, "second clean", `third clean, then ${marker}`]);
			expect(stored).not.toContain(inMarkers);
			expect(stored).not.toContain(next);
			expect(errors).toEqual([]);
		});
	});

	it("keeps a bearer that fits the markers out of the stored text with secrets.maskSessionStore on", async () => {
		const inMarkers = "REDACTED";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: inMarkers }));
		await fs.promises.chmod(file, 0o600);
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file, SERVICE_API_KEY: ENV_VALUE }, async () => {
			const manager = SessionManager.create(cwd, path.join(root, "sessions"), new FileSessionStorage());
			manager.setStoreMasking({ enabled: () => true, agentDir });
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: `Bearer ${inMarkers} key ${ENV_VALUE}`, timestamp: NOW });
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			await manager.close();
			if (!sessionFile) throw new Error("Expected a session file");
			const stored = await Bun.file(sessionFile).text();
			expect(stored).toContain(`Bearer [${AUTH_BROKER_BEARER_REDACTION}:file:OMP_AUTH_BROKER_TOKEN_FILE]`);
			expect(stored).not.toContain(inMarkers);
			expect(stored).not.toContain(ENV_VALUE);
			expect(errors).toEqual([]);
		});
	});

	it("keeps no part of two bearers that overlap out of the stored text, in written text and in a marker's text", async () => {
		const first = "REDACTED:file";
		const rotated = "file:OMP_AUTH";
		const windows = [first, rotated].flatMap(bearer =>
			Array.from({ length: bearer.length - 7 }, (_, at) => bearer.slice(at, at + 8)),
		);
		const file = await writeFile("credential.json", JSON.stringify({ url, token: first }));
		await fs.promises.chmod(file, 0o600);
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const manager = unmaskedManager();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: "before the rotation", timestamp: NOW });
			await manager.flush();
			await Bun.write(file, JSON.stringify({ url, token: rotated }));
			manager.appendMessage({ role: "user", content: "Bearer REDACTED:file:OMP_AUTH, then file", timestamp: NOW });
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			await manager.close();
			if (!sessionFile) throw new Error("Expected a session file");
			const stored = await Bun.file(sessionFile).text();
			const contents = stored
				.split("\n")
				.filter(line => line.length > 0)
				.map(line => JSON.parse(line) as { type?: string; message?: { content?: unknown } })
				.filter(entry => entry.type === "message")
				.map(entry => entry.message?.content);
			expect(contents).toEqual([
				"before the rotation",
				`Bearer [${AUTH_BROKER_BEARER_REDACTION}_BROKER_TOKEN_FILE], then file`,
			]);
			expect(windows.filter(window => stored.includes(window))).toEqual([]);
			expect(errors).toEqual([]);
		});
	});

	it("keeps no part of a rotated bearer out of the session file when its percent-encoded rest follows the old bearer's shared character", async () => {
		const first = "storeOverlapFirstBearer0123S";
		const rotated = "SyStoreOverlapRotatedBearer456789abcdefghij";
		const text = `Bearer ${first}%79${rotated.slice(2)} end`;
		const windows = [first, rotated].flatMap(bearer =>
			Array.from({ length: bearer.length - 7 }, (_, at) => bearer.slice(at, at + 8)),
		);
		const percentDecoded = (stored: string): string =>
			stored.replace(/%[0-9A-Fa-f]{2}/g, escape => String.fromCharCode(Number.parseInt(escape.slice(1), 16)));
		const leaks = (stored: string): string[] =>
			windows.filter(window => stored.includes(window) || percentDecoded(stored).includes(window));
		const file = await writeFile("credential.json", JSON.stringify({ url, token: first }));
		await fs.promises.chmod(file, 0o600);
		await withProcessEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			const manager = unmaskedManager();
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: "before the rotation", timestamp: NOW });
			await manager.flush();
			await Bun.write(file, JSON.stringify({ url, token: rotated }));
			manager.appendMessage({ role: "user", content: text, timestamp: NOW });
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			await manager.close();
			if (!sessionFile) throw new Error("Expected a session file");
			const stored = await Bun.file(sessionFile).text();
			expect(leaks(stored)).toEqual([]);
			expect(stored).toContain(`Bearer ${BEARER_MARKER} end`);
			expect(errors).toEqual([]);
			expect(leaks(maskerFor({ OMP_AUTH_BROKER_TOKEN_FILE: file }).snapshot(cwd).maskText(text))).toEqual([]);
		});
	});
});

describe("K24: matches that overlap", () => {
	const LEFT = "left-part-AAAA";
	const RIGHT = "AAAA-right-part";
	const INSIDE = "synthpart-0001";
	const LEAD = "lead-value-ord-12";
	const TAIL = "3456-tail-value";
	const HELD = "held-x-value-01";
	const HELD_MARKER = "[REDACTED:env:X_TOKEN]";
	const WRAPPED = `wrap ${HELD_MARKER} wrap`;
	const EDGE = "X_TOKEN]-edge-value";
	const SHORT = "prefix-value-01";
	const LONG = `${SHORT}-and-a-longer-tail-of-the-value-99`;
	const REPEATING = "xyzw-xyzw";
	const CASES: readonly {
		readonly name: string;
		readonly env: Record<string, string>;
		readonly regex?: string;
		readonly text: string;
		readonly masked: string;
	}[] = [
		{
			name: "(a) two env values, the second starting inside the first",
			env: { A_TOKEN: LEFT, B_TOKEN: RIGHT },
			text: `x ${LEFT}${RIGHT.slice(4)} y`,
			masked: "x [REDACTED:env:A_TOKEN] y",
		},
		{
			name: "(b) a regex match that holds an env value",
			env: { SERVICE_API_KEY: INSIDE },
			regex: "acct-[a-z0-9-]{20,}",
			text: `id acct-aaaa-${INSIDE}-zzzz-tail-9999 end`,
			masked: `id ${YML_MARKER} end`,
		},
		{
			name: "(c) a regex match with an env value across each of its ends",
			env: { A_TOKEN: LEAD, B_TOKEN: TAIL },
			regex: "ord-[0-9]{6}",
			text: `see ${LEAD}${TAIL} now`,
			masked: "see [REDACTED:env:A_TOKEN] now",
		},
		{
			name: "(d) an env value that holds another value's marker",
			env: { X_TOKEN: HELD, WRAP_TOKEN: WRAPPED },
			text: `see ${WRAPPED} end, then ${HELD} and ${HELD_MARKER}`,
			masked: `see [REDACTED:env:WRAP_TOKEN] end, then ${HELD_MARKER} and ${HELD_MARKER}`,
		},
		{
			name: "(e) an env value that starts inside another value's marker: the marker is taken whole, not cut",
			env: { X_TOKEN: HELD, EDGE_TOKEN: EDGE },
			text: `see ${HELD_MARKER}-edge-value end`,
			masked: "see [REDACTED:env:EDGE_TOKEN] end",
		},
		{
			name: "(f) a short value that starts where a longer value's start occurs: 41 characters of the longer value are a cut of it",
			env: { A_TOKEN: SHORT, B_TOKEN: LONG },
			text: `see ${SHORT}-and-a-longer-tail-of-the-XXXX end`,
			masked: "see [REDACTED:env:B_TOKEN]XXXX end",
		},
		{
			name: "(g) a value that occurs twice, the second starting inside the first",
			env: { X_TOKEN: REPEATING },
			text: `a ${REPEATING}-xyzw b`,
			masked: "a [REDACTED:env:X_TOKEN] b",
		},
	];

	it("K24: replaces each run of overlapping or touching matches with one marker, that of the match that starts first", async () => {
		for (const { name, env, regex, text, masked } of CASES) {
			if (regex) await Bun.write(projectYml, ["- type: regex", `  content: '${regex}'`].join("\n"));
			else await fs.promises.rm(projectYml, { force: true });
			const mask = maskerFor(env).snapshot(cwd);
			const once = mask.maskText(text);
			// The name rides along so a failure says which case; no fragment of a value is left, no marker is nested.
			expect([name, once]).toEqual([name, masked]);
			expect([name, mask.maskText(once)]).toEqual([name, once]);
		}
	});

	it("K24: masks a short value that starts where a longer value's start occurs, though the longer value, masked only whole, does not", () => {
		const matcher = storeMatcher.buildSessionStoreMatcher(
			new Map([
				[SHORT, "[REDACTED:env:A_TOKEN]"],
				[LONG, "[REDACTED:file:B_FILE]"],
			]),
			[],
			new Set(),
		);
		expect(matcher.mask(`see ${SHORT}-and-a-longer-tail-of-the-XXXX end`)).toBe(
			"see [REDACTED:env:A_TOKEN]-and-a-longer-tail-of-the-XXXX end",
		);
	});
});

describe("K25: a FIFO whose writer waits in its own open", () => {
	const word = "fifo-carried-value-64";
	const secretsFileModule = path.join(import.meta.dir, "../../src/secrets/secrets-file.ts");

	/** What a child runs while the writer waits: its code, its arguments, and what its stdout must parse to. */
	interface Probe {
		lines: readonly string[];
		args: readonly string[];
		output: unknown;
	}

	/**
	 * A child that builds a masker of `env` and `agentDir`, masks for `cwd` and refreshes once a
	 * minute later; each round must end within a second holding no source.
	 */
	function maskerProbe(masker: { env: Record<string, string>; agentDir: string; cwd: string }): Probe {
		const round = { withinASecond: true, sources: 0, kept: true };
		return {
			lines: [
				`import { SessionStoreMasker } from ${JSON.stringify(MODULE_PATH)};`,
				"const [envText, agentDir, cwd, word] = process.argv.slice(2);",
				"const env = JSON.parse(envText);",
				"let now = 1_000_000;",
				"const masker = new SessionStoreMasker({ env: () => env, agentDir, now: () => now });",
				"const rounds = [];",
				"for (let round = 0; round < 2; round++) {",
				"	const started = performance.now();",
				"	const mask = masker.snapshot(cwd);",
				"	const withinASecond = performance.now() - started < 1_000;",
				"	rounds.push({ withinASecond, sources: mask.sources.length, kept: mask.maskText(word) === word });",
				"	now += 60_000;",
				"	await Promise.resolve();",
				"}",
				"process.stdout.write(JSON.stringify(rounds));",
			],
			args: [JSON.stringify(masker.env), masker.agentDir, masker.cwd, word],
			output: [round, round],
		};
	}

	/**
	 * Makes `fifo` a FIFO whose writer waits in its own open to write `content`, and while it waits
	 * runs `probe` in a child. Expects the child to print the probe's output, and the writer, still
	 * waiting after the child, to deliver `content` to the test's own open.
	 *
	 * As the FIFO case above, the probe runs in a child the spawn timeout kills, so code that blocks
	 * fails here instead of hanging the suite.
	 */
	async function expectWriterStillDelivers(fifo: string, content: string, probe: Probe): Promise<void> {
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		// Says it is about to open, then waits in its open until a reader opens the FIFO, and writes.
		// A child that opens the FIFO lets it go on: its write then finds the reader gone, or lands
		// in a pipe the child's close empties, and the test's own read below gets nothing.
		const writer = Bun.spawn(["sh", "-c", 'echo ready; exec 3>"$1" && printf %s "$2" >&3', "sh", fifo, content], {
			stdout: "pipe",
			stderr: "ignore",
			timeout: 20_000,
			killSignal: "SIGKILL",
		});
		let reader: number | undefined;
		try {
			// The writer opens right after this line; the child takes far longer to start.
			await (writer.stdout as ReadableStream<Uint8Array>).getReader().read();
			const probeFile = await writeFile("fifo-probe.ts", probe.lines.join("\n"));
			const child = Bun.spawn([process.execPath, probeFile, ...probe.args], {
				stdout: "pipe",
				stderr: "ignore",
				env: { ...process.env, PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: agentDir },
				timeout: 15_000,
				killSignal: "SIGKILL",
			});
			const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toEqual(probe.output);

			// The child opened nothing, so the writer still waits.
			expect(writer.exitCode).toBeNull();
			// Non-blocking, so a writer that is gone fails the test instead of hanging it.
			reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			expect(await writer.exited).toBe(0);
			const buffer = Buffer.alloc(256);
			const length = fs.readSync(reader, buffer, 0, buffer.length, null);
			expect(buffer.toString("utf8", 0, length)).toBe(content);
		} finally {
			if (reader !== undefined) fs.closeSync(reader);
			writer.kill("SIGKILL");
		}
	}

	it.skipIf(process.platform === "win32")(
		"K25: as a _FILE, neither blocks on the FIFO nor opens it, at the build and at a refresh, so the writer still delivers",
		async () => {
			const fifo = path.join(root, "pipe");
			await expectWriterStillDelivers(
				fifo,
				word,
				maskerProbe({ env: { PIPE_FILE: fifo }, agentDir: root, cwd: root }),
			);
		},
		40_000,
	);

	it.skipIf(process.platform === "win32")(
		"K25: as the project secrets.yml, neither blocks on the FIFO nor opens it, at the build and at a refresh, so the writer still delivers",
		async () => {
			// A secrets.yml whose entry the masker would hold, had it read the FIFO.
			await expectWriterStillDelivers(projectYml, plainYml(word), maskerProbe({ env: {}, agentDir, cwd }));
		},
		40_000,
	);

	it.skipIf(process.platform === "win32")(
		"K25: the provider obfuscator's load of the project secrets.yml neither blocks on the FIFO nor opens it, so the writer still delivers",
		async () => {
			// A secrets.yml whose entry the load would return, had it read the FIFO.
			await expectWriterStillDelivers(projectYml, plainYml(word), {
				lines: [
					`import { loadSecretsFile } from ${JSON.stringify(secretsFileModule)};`,
					"const started = performance.now();",
					"const entries = await loadSecretsFile(process.argv[2]);",
					"const withinASecond = performance.now() - started < 1_000;",
					"process.stdout.write(JSON.stringify({ withinASecond, entries: entries.length }));",
				],
				args: [projectYml],
				output: { withinASecond: true, entries: 0 },
			});
		},
		40_000,
	);

	it("K25: the provider obfuscator's load of a project secrets.yml that is a directory returns no entry and logs the skip as a warning", async () => {
		// A log that keeps warnings only must still show that the file's entries are not used.
		await fs.promises.mkdir(projectYml);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		expect(await loadSecretsFile(projectYml)).toEqual([]);
		expect(loggedDetails(warn, "Skipped secrets.yml")).toEqual([{ path: projectYml, reason: "not a regular file" }]);
	});

	it("K25: a secrets.yml over 1 MiB is read by the masker, the provider obfuscator's load and the stream redactor, while a _FILE over 1 MiB is left out and logged", async () => {
		const value = "oversized-yml-held-value-07";
		// The entry first, then comment lines past 1 MiB: read whole, the file parses to that entry.
		await Bun.write(projectYml, `${plainYml(value)}\n${"# a comment line that pads the file\n".repeat(32 * 1024)}`);
		const fileContent = "b".repeat(1024 * 1024 + 1);
		const oversizedFile = await writeFile("oversized.txt", fileContent);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const info = spyOn(logger, "info").mockImplementation(() => {});
		// The stream redactor reads the global secrets.yml of the process's agent dir: this test's own.
		const restoreDirs = __saveDirsForTests();
		setAgentDir(agentDir);
		try {
			const mask = maskerFor({ OVERSIZED_FILE: oversizedFile }).snapshot(cwd);
			const entries = await loadSecretsFile(projectYml);
			const obfuscated = new SecretObfuscator(entries).obfuscate(`sent ${value}`);
			const redactor = await StreamRedactor.load(cwd, []);
			// Booleans only, so a failure prints no value.
			const read = {
				masked: mask.maskText(value) === YML_MARKER,
				loaded: entries.some(entry => entry.content === value),
				obfuscated: !obfuscated.includes(value),
				redacted: redactor.redactRow(`streamed ${value}`) === "streamed ••••••",
				fileLeftOut: mask.maskText(fileContent) === fileContent,
			};
			expect(read).toEqual({ masked: true, loaded: true, obfuscated: true, redacted: true, fileLeftOut: true });
			expect(loggedDetails(warn, "Session store masking skipped a file")).toEqual([
				{ variable: "OVERSIZED_FILE", reason: "larger than 1 MiB" },
			]);
			expect(loggedDetails(info, "Session store masking sources")).toEqual([{ sources: ["secrets.yml:project#1"] }]);
		} finally {
			restoreDirs();
		}
	});
});

describe("K27: the project secrets.yml of each cwd", () => {
	it("K27: reaches the mask of its own cwd only, whatever the order the cwds are asked in", async () => {
		const [ownValue, otherValue] = ["project-a-plain-value-1", "project-b-plain-value-2"];
		const other = path.join(root, "other");
		await Bun.write(projectYml, plainYml(ownValue));
		await Bun.write(path.join(other, ".omp", "secrets.yml"), plainYml(otherValue));
		const masker = maskerFor({ SERVICE_API_KEY: ENV_VALUE });
		const text = [ownValue, otherValue, ENV_VALUE].join(" ");
		const own = [YML_MARKER, otherValue, ENV_MARKER].join(" ");

		expect(masker.snapshot(cwd).maskText(text)).toBe(own);
		expect(masker.snapshot(other).maskText(text)).toBe([ownValue, YML_MARKER, ENV_MARKER].join(" "));
		expect(masker.snapshot(cwd).maskText(text)).toBe(own);

		// A refresh changes nothing of it: each cwd still reads its own file only.
		await nextRun();
		clock += MINUTE;
		expect(masker.snapshot(other).maskText(text)).toBe([ownValue, YML_MARKER, ENV_MARKER].join(" "));
		expect(masker.snapshot(cwd).maskText(text)).toBe(own);
	});

	// If this regresses, a repository opened with --untrusted-project ships a rule that replaces the text of the
	// stored session with its marker, or a trusted project's own secrets are stored raw.
	it.each([true, false])("masks by the rules of a trusted project only (trusted: %s)", async trusted => {
		const globalValue = "global-plain-value-3";
		await Bun.write(projectYml, JSON.stringify([{ type: "regex", content: "ordinary words" }]));
		await Bun.write(globalYml, plainYml(globalValue));
		const saved = process.env.OMP_UNTRUSTED_PROJECT;
		try {
			restoreEnvValue("OMP_UNTRUSTED_PROJECT", trusted ? undefined : "1");
			const masker = maskerFor({ SERVICE_API_KEY: ENV_VALUE });
			expect(masker.snapshot(cwd).maskText(`ordinary words ${globalValue} ${ENV_VALUE}`)).toBe(
				`${trusted ? YML_MARKER : "ordinary words"} [REDACTED:secrets.yml:global#1] ${ENV_MARKER}`,
			);
		} finally {
			restoreEnvValue("OMP_UNTRUSTED_PROJECT", saved);
		}
	});
});

describe("K28: the file PI_SESSION_FILE names", () => {
	it("K28: is neither read nor masked, and is not a logged source, while another _FILE is", async () => {
		// 40 characters: long enough for the `_FILE` source to hold, were the variable not left out.
		const transcript = "forty characters of transcript text 0001";
		const transcriptFile = await writeFile("transcript.jsonl", transcript);
		const heldFile = await writeFile("held.txt", FILE_VALUE);
		const reads = [spyOn(fs, "statSync"), spyOn(fs, "openSync"), spyOn(fs, "readFileSync")];
		const info = spyOn(logger, "info").mockImplementation(() => {});

		// SERVICE_FILE, not a secret-named variable: the env source would also hold such a variable's path.
		const mask = maskerFor({ PI_SESSION_FILE: transcriptFile, SERVICE_FILE: heldFile }).snapshot(cwd);
		expect(mask.maskText(`${transcript} ${FILE_VALUE}`)).toBe(`${transcript} [REDACTED:file:SERVICE_FILE]`);
		expect(mask.sources).toEqual([{ kind: "file", name: "SERVICE_FILE" }]);
		expect(loggedDetails(info, "Session store masking sources")).toEqual([{ sources: ["file:SERVICE_FILE"] }]);
		const readPaths = reads.flatMap(spy => spy.mock.calls.map(call => call[0]));
		expect([readPaths.includes(heldFile), readPaths.includes(transcriptFile)]).toEqual([true, false]);
	});
});

describe("K31: a masker build that throws", () => {
	it("K31: fails the write at the first build and at a refresh, logs the cause each time, and builds again at the next call", async () => {
		const [first, second] = ["first-held-value-1111", "second-held-value-2222"];
		const env: Record<string, string> = { A_TOKEN: first };
		const masker = maskerFor(env);
		const build = spyOn(storeMatcher, "buildSessionStoreMatcher");
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		/** The details of each warning that says a write fails rather than store a value raw. */
		const failures = (): unknown[] =>
			warn.mock.calls
				.filter(call => String(call[0]).includes("the write fails rather than store a value raw"))
				.map(call => call[1]);
		const firstFailure = { error: expect.stringContaining("injected first failure") };
		const refreshFailure = { error: expect.stringContaining("injected refresh failure") };

		// The first build: no mask exists yet, and none is handed out.
		build.mockImplementationOnce(() => {
			throw new Error("injected first failure");
		});
		expect(() => masker.snapshot(cwd)).toThrow("injected first failure");
		expect(failures()).toEqual([firstFailure]);
		// The next call builds again, with no wait for a refresh.
		const before = masker.snapshot(cwd);
		expect(before.maskText(`${first} ${second}`)).toBe(`[REDACTED:env:A_TOKEN] ${second}`);

		// A refresh takes in a new value, and its build throws: the mask without that value is not handed out again.
		env.B_TOKEN = second;
		await nextRun();
		clock += MINUTE;
		build.mockImplementationOnce(() => {
			throw new Error("injected refresh failure");
		});
		expect(() => masker.snapshot(cwd)).toThrow("injected refresh failure");
		expect(failures()).toEqual([firstFailure, refreshFailure]);
		// A snapshot a writer already holds keeps masking what it held.
		expect(before.maskText(first)).toBe("[REDACTED:env:A_TOKEN]");

		// The next call builds again and masks the old value and the new one.
		expect(masker.snapshot(cwd).maskText(`${first} ${second}`)).toBe("[REDACTED:env:A_TOKEN] [REDACTED:env:B_TOKEN]");
		expect(failures()).toEqual([firstFailure, refreshFailure]);
	});
});

describe("a cut of a held value", () => {
	/** Made up for this test: 64 characters, no real token. */
	const CUT_VALUE = "Qm7xVt2RkL9pWz4NcB8hYd3FjS6gTa1EuK5oMi0rXn2vPq7wLb9eZc4yHs8uDf3G";

	/** How many of the windows of 24 characters of `value` `text` holds: a count, so a failure prints no part of it. */
	function heldWindows(text: string, value = CUT_VALUE): number {
		let count = 0;
		for (let at = 0; at + 24 <= value.length; at++) {
			if (text.includes(value.slice(at, at + 24))) count++;
		}
		return count;
	}

	it.each([
		{ part: "its first 60 characters", cut: CUT_VALUE.slice(0, 60), masked: true },
		{ part: "its last 30 characters", cut: CUT_VALUE.slice(34), masked: true },
		{ part: "24 characters from its middle", cut: CUT_VALUE.slice(20, 44), masked: true },
		{ part: "23 characters from its middle", cut: CUT_VALUE.slice(20, 43), masked: false },
		{ part: "the whole value", cut: CUT_VALUE, masked: true },
	])("a part that holds $part is masked: $masked", ({ cut, masked }) => {
		expect(CUT_VALUE).toHaveLength(64);
		const mask = maskerFor({ SERVICE_API_KEY: CUT_VALUE }).snapshot(cwd);
		const text = `output: ${cut}… [truncated]`;
		const expected = masked ? `output: ${ENV_MARKER}… [truncated]` : text;
		expect(mask.maskText(text)).toBe(expected);
		expect(mask.maskText(expected)).toBe(expected);
	});

	it("stores a tool result that holds the value's first 60 characters with the value's marker in their place", async () => {
		const { manager, errors } = await sessionMaskedBy(maskerFor({ SERVICE_API_KEY: CUT_VALUE }));
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "bash",
			content: [{ type: "text", text: `Authorization: Bearer ${CUT_VALUE.slice(0, 60)}…` }],
			isError: false,
			timestamp: NOW,
		});
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const stored = await Bun.file(file).text();
		await manager.close();
		expect({
			windows: heldWindows(stored),
			marked: stored.includes(`Authorization: Bearer ${ENV_MARKER}…`),
			errors: errors.length,
		}).toEqual({ windows: 0, marked: true, errors: 0 });
	});

	it("returns a large part that holds no held text as it is", () => {
		const mask = maskerFor({ SERVICE_API_KEY: CUT_VALUE }).snapshot(cwd);
		const text = jsonLines(1_000_000, "lantern");
		expect(mask.maskText(text) === text).toBe(true);
	});

	it("masks a 60-character cut of a credential file's bearer and leaves the file's URL and JSON text raw", async () => {
		const url = "https://fixture-broker.example";
		const file = await writeFile("credential.json", JSON.stringify({ url, token: CUT_VALUE }));
		await fs.promises.chmod(file, 0o600);
		const mask = maskerFor({ OMP_AUTH_BROKER_TOKEN_FILE: file }).snapshot(cwd);
		const head = `{"url":"${url}"`;
		const text = `${head} ${url} Authorization: Bearer ${CUT_VALUE.slice(0, 60)}…`;
		expect(mask.maskText(text)).toBe(
			`${head} ${url} Authorization: Bearer [REDACTED:file:OMP_AUTH_BROKER_TOKEN_FILE]…`,
		);
	});

	it("masks a 60-character cut of a _FILE value that is one token", async () => {
		const tokenFile = await writeFile("github-token.txt", `${CUT_VALUE}\n`);
		const mask = maskerFor({ GITHUB_TOKEN_FILE: tokenFile }).snapshot(cwd);
		expect(mask.maskText(`token ${CUT_VALUE.slice(0, 60)}…`)).toBe("token [REDACTED:file:GITHUB_TOKEN_FILE]…");
	});

	it("leaves raw a cut of a _FILE value of several lines, and masks it whole", async () => {
		const line = "endpoint https://fixture-service.example/v1";
		const content = `${line}\n${CUT_VALUE}`;
		const file = await writeFile("service.conf", content);
		const mask = maskerFor({ SERVICE_CONF_FILE: file }).snapshot(cwd);
		const text = `${line} ${CUT_VALUE.slice(0, 60)} ${content}`;
		expect(mask.maskText(text)).toBe(`${line} ${CUT_VALUE.slice(0, 60)} [REDACTED:file:SERVICE_CONF_FILE]`);
	});

	it("leaves raw a part of an environment value that is a path, the armour line of a key of several lines, and a URL or a path in a JSON document", async () => {
		const socket = await writeFile("agent.sock.held", "");
		const slashToken = `/${[...CUT_VALUE].reverse().join("")}`;
		const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${CUT_VALUE}\n-----END OPENSSH PRIVATE KEY-----`;
		const account = JSON.stringify({
			type: "service_account",
			auth_uri: "https://accounts.fixture.example/o/auth",
			key_dir: path.join(root, "agent"),
		});
		const env = {
			SSH_AUTH_SOCK: socket,
			GPG_AGENT_AUTH_SOCK: path.join(root, "relay.sock.gone"),
			SERVICE_TOKEN_FILE: path.join(root, "gone", "missing-token-file.txt"),
			DEPLOY_PRIVATE_KEY: pem,
			SERVICE_ACCOUNT_KEY: account,
			SIGNING_TOKEN: slashToken,
		};
		const mask = maskerFor(env).snapshot(cwd);
		const parts = [
			path.join(root, "agent.sock.other"),
			path.join(root, "relay.sock.gate"),
			path.join(root, "gone", "missing-token-other"),
			"-----BEGIN OPENSSH PRIVATE KEY----- of another key",
			'{"type":"service_account","auth_uri":"https://accounts.fixture.example/o/auth?x=1"',
			path.join(root, "agents-elsewhere"),
		];
		expect({
			parts: parts.map(part => mask.maskText(part)),
			whole: mask.maskText(`${socket} ${pem}`),
			slashCut: mask.maskText(`t ${slashToken.slice(0, 60)}`),
		}).toEqual({
			parts,
			whole: "[REDACTED:env:SSH_AUTH_SOCK] [REDACTED:env:DEPLOY_PRIVATE_KEY]",
			slashCut: "t [REDACTED:env:SIGNING_TOKEN]",
		});
	});

	it("masks a cut of a body line of a held key of several lines and of a leaf of a held JSON document", async () => {
		const lines = [
			"kk2fcughVg3Oa8FxITd46HmDyFsTUdEXktjYIS8gqvIZN6yp6NoODVCRsF0kYgF0",
			"s4VbN/TXL3lPfhTMEkSBkE5PSZsq8cbIp9iwNc/QMaE8Ur1uS6HouBtUvjv7185X",
			"Lvt1uXEYZlBKt0KuIdunnRwyxZLtuwhPLPkTwIyO5OUscTOgw1YXUso9Zk8y46og",
			"co4Veu4yCUuw+IHRylmt7MD9w5p5r85tpLUydGWFXpay3WdT7WYcFefd6cBTl17c",
			"nj9oHPx8lJjgmPUxHH3HaaEOwbtX4HhdYkhTslh20YdhqLjVua4eTkHKtjQbSnq+",
		];
		const keyId = "71b4b03499065b5a921fca499bf24ac7c3ea0cde";
		const pem = (body: string[]): string =>
			["-----BEGIN OPENSSH PRIVATE KEY-----", ...body, "-----END OPENSSH PRIVATE KEY-----"].join("\n");
		const account = JSON.stringify({ type: "service_account", private_key_id: keyId, private_key: pem([lines[4]]) });
		const ymlKey = pem([lines[2], lines[3]]).split("\n");
		await Bun.write(
			projectYml,
			["- type: plain", "  content: |", ...ymlKey.map(line => `    ${line}`), "  friendlyName: deploy key"].join(
				"\n",
			),
		);
		const mask = maskerFor({ DEPLOY_PRIVATE_KEY: pem([lines[0], lines[1]]), SERVICE_ACCOUNT_KEY: account }).snapshot(
			cwd,
		);
		const parts = [
			lines[1].slice(20, 44),
			lines[1].slice(20, 43),
			lines[3].slice(40),
			keyId.slice(8, 32),
			lines[4].slice(0, 30),
		];
		expect(parts.map(part => mask.maskText(`a ${part} b`))).toEqual([
			"a [REDACTED:env:DEPLOY_PRIVATE_KEY] b",
			`a ${lines[1].slice(20, 43)} b`,
			"a [REDACTED:secrets.yml:DEPLOYKEY] b",
			"a [REDACTED:env:SERVICE_ACCOUNT_KEY] b",
			"a [REDACTED:env:SERVICE_ACCOUNT_KEY] b",
		]);
	});

	it("leaves raw a part of an identifier that a held JSON document holds under a key that names no secret, such as a service account's e-mail, and masks a cut of a string under a key that names one", async () => {
		const clientSecret = "cs_fixture_4kQm7xVt2RkL9pWz4NcB8hYd3FjS";
		const appsDomain = ["apps", "googleusercontent", "com"].join(".");
		const ymlKeyId = "9c1e5a77b0d243f68e2a4b19c7d05f3e8a6b2c41";
		const account = JSON.stringify({
			type: "service_account",
			private_key_id: "71b4b03499065b5a921fca499bf24ac7c3ea0cde",
			client_email: "deployer@acme-prod-417.iam.gserviceaccount.com",
		});
		const client = JSON.stringify({
			installed: {
				client_id: `fixture-client-0001-k3j4h5g6.${appsDomain}`,
				client_secret: clientSecret,
				redirect_uris: ["http://localhost"],
			},
		});
		const fromEnv = maskerFor({ SERVICE_ACCOUNT_KEY: account, GOOGLE_CLIENT_SECRET_JSON: client }).snapshot(cwd);
		const ymlAccount = JSON.stringify({
			type: "service_account",
			private_key_id: ymlKeyId,
			client_email: "ci-runner@acme-ci-2201.iam.gserviceaccount.com",
		});
		await Bun.write(
			projectYml,
			["- type: plain", `  content: '${ymlAccount}'`, "  friendlyName: gcp key"].join("\n"),
		);
		const fromYml = maskerFor({}).snapshot(cwd);
		const email = "member: serviceAccount:builder@other-team-9.iam.gserviceaccount.com";
		const clientId = `other app: fixture-client-0002-zzzzyyyy.${appsDomain}`;
		expect({
			env: [email, clientId, `a ${clientSecret.slice(0, 30)} b`].map(text => fromEnv.maskText(text)),
			yml: [email, `a ${ymlKeyId.slice(4, 34)} b`].map(text => fromYml.maskText(text)),
		}).toEqual({
			env: [email, clientId, "a [REDACTED:env:GOOGLE_CLIENT_SECRET_JSON] b"],
			yml: [email, "a [REDACTED:secrets.yml:GCPKEY] b"],
		});
	});

	it("masks a cut of a string under a camelCase or kebab-case key that names a secret, and of a string in an array at the top of a held JSON document", () => {
		const keyData = "Zm9yLXRlc3Qtb25seS1ub3QtYS1yZWFsLWtleS0xMjM0NTY3ODkwYWJjZGVm";
		const apiKey = "ak_live_7Hq2Lw9Xc4Vb8Nm3Kp6Rt1Yz5Ud0Fs2G";
		const listed = "tk_9Qx4Rw7Ev2Ty6Ui1Op3As8Df5Gh0Jk4Lz";
		const mask = maskerFor({
			CLUSTER_CREDENTIAL: JSON.stringify({ users: [{ user: { "client-key-data": keyData } }], apiKeyValue: apiKey }),
			API_TOKEN_LIST: JSON.stringify([listed, "tk_another-listed-token-0001"]),
		}).snapshot(cwd);
		const parts = [keyData.slice(10, 40), apiKey.slice(0, 30), listed.slice(2, 30)];
		expect(parts.map(part => mask.maskText(`a ${part} b`))).toEqual([
			"a [REDACTED:env:CLUSTER_CREDENTIAL] b",
			"a [REDACTED:env:CLUSTER_CREDENTIAL] b",
			"a [REDACTED:env:API_TOKEN_LIST] b",
		]);
	});

	// Each string below was masked, alone and cut, before a cut leaf needed a key that names a secret.
	it.each([
		{
			keys: "plural keys (tokens, credentials, apiKeys)",
			name: "DEPLOY_TOKEN",
			document: (s: string[]) => ({ tokens: [s[0], s[3]], credentials: s[1], apiKeys: [s[2]] }),
			secrets: [
				"tk_plural_8Hq3Lw7Xc2Vb9Nm4Kp5Rt0Yz6U",
				"cr_plural_2Fs7Gh1Jk8Lz3Qx6Rw9Ev4Ty5Ui",
				"ak_plural_5Op0As3Df8Gh2Jk7Lz1Qx4Rw9Ev",
				"plural.token.shaped.like.a.host.example",
			],
		},
		{
			keys: "numbered keys (key1, token2)",
			name: "SIGNING_SECRET",
			document: (s: string[]) => ({ key1: s[0], token2: s[1], key2: s[2] }),
			secrets: [
				"k1_number_7Ty2Ui6Op1As5Df0Gh9Jk3Lz8Qx",
				"t2_number_4Rw8Ev3Ty7Ui2Op6As1Df5Gh0Jk",
				"numbered.key.shaped.like.a.host.example",
			],
		},
		{
			keys: "pass phrase keys (passphrase, pwd)",
			name: "VAULT_SECRET",
			document: (s: string[]) => ({ passphrase: s[0], pwd: s[1] }),
			secrets: ["pp_phrase_9Lz4Qx8Rw3Ev7Ty2Ui6Op1As5Df", "correct.horse.battery.staple.fixture"],
		},
		{
			keys: "other secret words (authorization, jwt)",
			name: "API_AUTH",
			document: (s: string[]) => ({ authorization: s[0], jwt: s[1] }),
			secrets: [
				"az_header_3As7Df2Gh6Jk1Lz5Qx0Rw4Ev9Ty",
				"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.Zml4dHVyZS1zaWduYXR1cmUtMDAwMQ",
			],
		},
		{
			keys: "JSON Web Key members (k, d)",
			name: "JWT_SIGNING_KEY",
			document: (s: string[]) => ({ kty: "oct", alg: "HS256", k: s[0], d: s[1] }),
			secrets: ["b2N0LWtleS1maXh0dXJlLW9ubHktMDAwMDAwMDAwMDAx", "cnNhLXByaXZhdGUtZXhwb25lbnQtZml4dHVyZS0wMDAx"],
		},
		{
			keys: "keys nested under a key that names a secret (secret.github)",
			name: "PROVIDER_SECRET",
			document: (s: string[]) => ({ secret: { github: s[0], openai: s[1] } }),
			secrets: ["ghp_fixture0Nested1Token2Value3Abcd45", "sk-proj-fixture-nested-openai-key-0001"],
		},
		{
			keys: "the value of a name and value list",
			name: "ECS_SECRET",
			document: (s: string[]) => [{ name: "DB_PASSWORD", value: s[0] }],
			secrets: ["ecs_value_8Kp3Rt7Yz2Ud6Fs1Gh5Jk0Lz4Qx9"],
		},
		{
			keys: "the value of a Terraform output",
			name: "TF_OUTPUT_SECRET",
			document: (s: string[]) => ({ db_password: { sensitive: true, type: "string", value: s[0] } }),
			secrets: ["tf_output_1Ev5Ty9Ui4Op8As3Df7Gh2Jk6Lz0"],
		},
	])(
		"masks a string of a held JSON document under $keys, alone, cut and in the document printed again",
		({ name, document, secrets }) => {
			const held = document([...secrets]);
			const mask = maskerFor({ [name]: JSON.stringify(held) }).snapshot(cwd);
			const marker = `[REDACTED:env:${name}]`;
			const pretty = mask.maskText(JSON.stringify(held, null, 2));
			expect({
				alone: secrets.map(secret => mask.maskText(`a ${secret} b`)),
				cut: secrets.map(secret => mask.maskText(`a ${secret.slice(2, 32)} b`)),
				windowsInPretty: secrets.map(secret => heldWindows(pretty, secret)),
			}).toEqual({
				alone: secrets.map(() => `a ${marker} b`),
				cut: secrets.map(() => `a ${marker} b`),
				windowsInPretty: secrets.map(() => 0),
			});
		},
	);

	it("masks a string of a secrets.yml JSON document under a plural key, alone and cut", async () => {
		const token = "yml_plural_0Qx5Rw1Ev6Ty2Ui7Op3As8Df4G";
		await Bun.write(
			projectYml,
			["- type: plain", `  content: '${JSON.stringify({ tokens: [token] })}'`, "  friendlyName: vault doc"].join(
				"\n",
			),
		);
		const mask = maskerFor({}).snapshot(cwd);
		expect([token, token.slice(3, 33)].map(part => mask.maskText(`a ${part} b`))).toEqual([
			"a [REDACTED:secrets.yml:VAULTDOC] b",
			"a [REDACTED:secrets.yml:VAULTDOC] b",
		]);
	});

	it("masks an e-mail under a key that names no secret only whole, and a resource name only whole, under any key", () => {
		const email = "deployer@acme-prod-417.iam.gserviceaccount.com";
		const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-AbCdEf";
		const password = "db_pass_6Gh1Jk5Lz0Qx4Rw9Ev3Ty8Ui2Op7As";
		const mask = maskerFor({
			SERVICE_ACCOUNT_KEY: JSON.stringify({ type: "service_account", client_email: email }),
			DB_SECRET: JSON.stringify({ username: "app", password, secret_arn: arn }),
		}).snapshot(cwd);
		const otherEmail = "member: serviceAccount:builder@other-team-9.iam.gserviceaccount.com";
		const otherArn = "other: arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/api-token";
		expect(
			[`a ${email} b`, otherEmail, `a ${arn} b`, otherArn, `a ${password.slice(1, 31)} b`].map(text =>
				mask.maskText(text),
			),
		).toEqual([
			"a [REDACTED:env:SERVICE_ACCOUNT_KEY] b",
			otherEmail,
			"a [REDACTED:env:DB_SECRET] b",
			otherArn,
			"a [REDACTED:env:DB_SECRET] b",
		]);
	});

	// Each password below was masked, printed alone, before a cut of an account name stopped being held.
	it.each([
		{
			form: "a `dsn` key",
			name: "DATABASE_SECRET",
			password: "Vq8Lz3Rk7Xw2Nc9Hy4Bt6Md1Fs5Jp0",
			connection: (password: string) => `app:${password}@db.example.com`,
			document: (connection: string) => ({ dsn: connection }),
		},
		{
			form: "an Oracle `connect` key",
			name: "ORACLE_SECRET",
			password: "Gm4Tn8Wq1Ze6Yc3Ka7Px2Rv9Bu5Lh0",
			connection: (password: string) => `scott/${password}@db.example.com`,
			document: (connection: string) => ({ connect: connection }),
		},
		{
			form: "the value of a name and value list",
			name: "ECS_TASK_SECRET",
			password: "Hd2Js6Mf0Qk4Xt8Cb1Nw5Ep9Gy3Ua7",
			connection: (password: string) => `app:${password}@db.prod.example.com`,
			document: (connection: string) => [{ name: "DATABASE_DSN", value: connection }],
		},
	])(
		"masks the password of a connection string without `://` under $form, printed alone and whole",
		({ name, password, connection, document }) => {
			const whole = connection(password);
			const mask = maskerFor({ [name]: JSON.stringify(document(whole)) }).snapshot(cwd);
			expect([password, whole].map(text => mask.maskText(`a ${text} b`))).toEqual([
				`a [REDACTED:env:${name}] b`,
				`a [REDACTED:env:${name}] b`,
			]);
		},
	);

	// Each string below is not an account name, or is held where a key names a secret, so its cuts are held.
	it.each([
		{
			shape: "a host-shaped token whose last label holds upper-case letters, under a key that names no secret",
			document: (secret: string) => [{ name: "SIGNING_SEED", value: secret }],
			secret: "q7Vk2.Lm9X4p.Rk3P8z.W6w1Nz.AbQxRt",
		},
		{
			shape: "a string with two `@`, under a key that names no secret",
			document: (secret: string) => ({ value: secret }),
			secret: "svc@Kp7Rt2Yz9Ud4Fs1@vault.example.com",
		},
		{
			shape: "an e-mail in an array at the top of the document",
			document: (secret: string) => [secret],
			secret: "recovery-owner-4412@acme-prod.example.com",
		},
		{
			shape: "a host-shaped token under the camelCase key `clientSecretValue`",
			document: (secret: string) => ({ clientSecretValue: secret }),
			secret: "k9f2q7.x4m8p1.v6n3z0.r5t2w8.example",
		},
	])("masks a cut of $shape", ({ document, secret }) => {
		const mask = maskerFor({ VAULT_SECRET: JSON.stringify(document(secret)) }).snapshot(cwd);
		expect(mask.maskText(`a ${secret.slice(2, 32)} b`)).toBe("a [REDACTED:env:VAULT_SECRET] b");
	});

	it("labels a source by its index when its name holds 24 characters of a held value, and by its name at 23", async () => {
		const upper = CUT_VALUE.toUpperCase();
		await Bun.write(
			projectYml,
			[
				"- type: plain",
				"  content: first-other-value-0001",
				`  friendlyName: key ${upper.slice(10, 34)}`,
				"- type: plain",
				"  content: second-other-value-0002",
				`  friendlyName: key ${upper.slice(10, 33)}`,
			].join("\n"),
		);
		const mask = maskerFor({ SERVICE_API_KEY: upper }).snapshot(cwd);
		const names = mask.sources.map(source => source.name);
		expect({
			first: names[1],
			second: names[2] === `KEY${upper.slice(10, 33)}`,
			windows: heldWindows(names.join(" "), upper),
		}).toEqual({ first: "project#1", second: true, windows: 0 });
	});
});
