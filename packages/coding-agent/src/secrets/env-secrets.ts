/** Minimum env var value length to consider as a secret. */
export const MIN_ENV_VALUE_LENGTH = 8;

/** The words that make a variable's name a secret's, each followed by `_` or the end of the name. */
const SECRET_ENV_NAME_WORDS = "KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|OAUTH";

/** Env var name patterns that indicate secret values. */
const SECRET_ENV_PATTERNS = new RegExp(`(?:${SECRET_ENV_NAME_WORDS})(?:_|$)`, "i");

/** Variables that hold configuration rather than secrets, though `GIT_CONFIG_KEY_<n>` and `SSH_ASKPASS` match the name rule. */
const NON_SECRET_ENV_NAMES_SOURCE = "GIT_CONFIG_KEY_\\d+|SSH_ASKPASS";
const NON_SECRET_ENV_NAMES = new RegExp(`^(?:${NON_SECRET_ENV_NAMES_SOURCE})$`);

/**
 * A lookbehind body: the text before an assigned value, for a variable name that `name` (a regex
 * source) matches. It is `NAME=` where a name can start, or a dotenv line's `NAME = ` with blanks
 * around `=`, after the line's indentation and an optional `export`. A line starts the text or
 * follows a line feed, a carriage return or a NUL. Blanks count only at the start of a line, as the
 * dotenv parser reads them, so `const API_TOKEN = "label"` in source code is no assignment.
 */
export function assignmentStartSource(name: string): string {
	return `(?:(?<![A-Za-z0-9_])${name}=|(?<![^\\n\\r\\0])[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*)`;
}

/** A name the name rule takes for a secret's, in upper case, less the names that hold a location or configuration. */
const SECRET_ENV_ASSIGNMENT_NAME =
	"(?![A-Z0-9_]*_(?:FILE|PATH|DIR|URL)[ \\t]*=)" +
	`(?!(?:${NON_SECRET_ENV_NAMES_SOURCE})[ \\t]*=)` +
	`(?:[A-Z_][A-Z0-9_]*)?(?:${SECRET_ENV_NAME_WORDS})(?:_[A-Z0-9_]*)?`;

/** Characters that cannot start a value: a shell expansion, a marker, a structure, a placeholder. */
const NOT_A_VALUE_START = "$[{(<";

/**
 * A value between `quote`s: it runs to the closing quote or the end of the line, and a backslash
 * escapes the next character, so `\"` does not end a `"` value. It is preceded by `quote`.
 */
function quotedValueSource(quote: string): string {
	const any = `[^\\0\\n\\r\\\\${quote}]`;
	const escaped = "\\\\[^\\0\\n\\r]";
	return (
		`(?<=${quote})(?:[^\\s\\0\\\\${quote}${NOT_A_VALUE_START}]|${escaped})` +
		`(?:${any}|${escaped}){${MIN_ENV_VALUE_LENGTH - 1},}`
	);
}

/**
 * The value of an assignment to a variable named as a secret, in text such as a `/proc/<pid>/environ`
 * dump, `env` output or a `.env` file: `NAME=value`, `NAME='value'`, `NAME="value"`, ``NAME=`value` ``,
 * and on a line of its own `NAME = value` with blanks around `=` and an optional `export` (see
 * {@link assignmentStartSource}). NAME is an upper-case variable name that the name rule takes for a
 * secret's. A name that ends in `_FILE`, `_PATH`, `_DIR` or `_URL` holds a location, not a secret,
 * and stays readable, as do the names the rule leaves out. An unquoted value runs to a NUL, white
 * space or a quote; a quoted one to its closing quote or the end of the line, blanks and other quotes
 * included (an unclosed quote runs to the end of the line). A value holds at least
 * {@link MIN_ENV_VALUE_LENGTH} characters; one that starts with white space, `$`, `[`, `{`, `(` or
 * `<` (a shell expansion, a marker, a structure) is not a value. The match is the value alone, so the
 * name, the `=`, the blanks and the quotes stay readable. The source holds names and character classes
 * only, never a value.
 */
export const SECRET_ENV_ASSIGNMENT_SOURCE =
	`(?:(?<=${assignmentStartSource(SECRET_ENV_ASSIGNMENT_NAME)})` +
	`[^\\s\\0"'\`${NOT_A_VALUE_START}][^\\s\\0"'\`]{${MIN_ENV_VALUE_LENGTH - 1},}` +
	`|(?<=${assignmentStartSource(SECRET_ENV_ASSIGNMENT_NAME)}["'\`])` +
	`(?:${quotedValueSource('"')}|${quotedValueSource("'")}|${quotedValueSource("`")}))`;

/** Words one of which text holds wherever {@link SECRET_ENV_ASSIGNMENT_SOURCE} matches in it, as they are written there. */
export const SECRET_ENV_ASSIGNMENT_WORDS: readonly string[] = [
	"KEY",
	"SECRET",
	"TOKEN",
	"PASS",
	"AUTH",
	"CREDENTIAL",
	"PRIVATE",
];

/**
 * `_FILE` variables whose file holds no credential. Under file storage `PI_SESSION_FILE` names the
 * session transcript: it changes every minute, and a whole transcript never occurs verbatim in a row.
 */
const NON_SECRET_FILE_ENV_NAMES = /^PI_SESSION_FILE$/;

/** Extracts the password group from a connection URL that carries a user and password before its host. */
const CONNECTION_URL_PASSWORD_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/:@?#\s]*:([^/?#\s]+)@/i;

/** A read-only view of environment variables, such as `process.env`. */
export type Env = Readonly<Record<string, string | undefined>>;

/** A secret-looking environment value and the variable that holds it. */
export interface EnvSecretValue {
	name: string;
	value: string;
}

/**
 * The password of a connection-URL value and its percent-decoded form, each
 * only when at least {@link MIN_ENV_VALUE_LENGTH} characters long.
 */
export function connectionUrlPasswords(value: string): string[] {
	const match = CONNECTION_URL_PASSWORD_RE.exec(value);
	if (!match) return [];
	const password = match[1];
	const passwords: string[] = [];
	if (password.length >= MIN_ENV_VALUE_LENGTH) passwords.push(password);
	try {
		const decoded = decodeURIComponent(password);
		if (decoded !== password && decoded.length >= MIN_ENV_VALUE_LENGTH) passwords.push(decoded);
	} catch {
		// Malformed percent-encoding — only the raw password applies.
	}
	return passwords;
}

/** Whether `name` is a `_FILE` variable whose file may hold a secret. */
export function isSecretFileEnvName(name: string): boolean {
	return name.endsWith("_FILE") && !NON_SECRET_FILE_ENV_NAMES.test(name);
}

/** Collect environment values that look like secrets, deduplicated by value (the first variable wins). */
export function collectEnvSecretValues(env: Env): EnvSecretValue[] {
	const values: EnvSecretValue[] = [];
	const seen = new Set<string>();
	const add = (name: string, value: string): void => {
		if (seen.has(value)) return;
		seen.add(value);
		values.push({ name, value });
	};
	const candidates = Object.entries(env).filter(([name]) => !NON_SECRET_ENV_NAMES.test(name));
	for (const [name, value] of candidates) {
		if (value && value.length >= MIN_ENV_VALUE_LENGTH && SECRET_ENV_PATTERNS.test(name)) add(name, value);
	}
	// Second pass: extract passwords embedded in connection-URL values,
	// regardless of the variable name.
	for (const [name, value] of candidates) {
		if (!value) continue;
		for (const password of connectionUrlPasswords(value)) add(name, password);
	}
	return values;
}
