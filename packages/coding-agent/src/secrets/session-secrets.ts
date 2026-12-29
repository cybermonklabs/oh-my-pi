import type { RichTextAtom } from "@oh-my-pi/pi-wire";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { collectSecretIdsFromRichText } from "../atoms/transform";
import { readSkillPromptDetails, SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import type { Settings } from "../config/settings";
import type { SessionEntry } from "../session/session-entries";
import type { SessionReducer } from "../session/session-reducers";
import { buildSecretObfuscator, getSecretPlaceholderKey } from "./index";
import { SECRET_ID_RE } from "./id";
import { type NamedSecretEntry, SecretObfuscator } from "./obfuscator";
import { cfgSecretsEnabled, isSecretsPasteEnabled, isSecretsScannerEnabled } from "./settings";
import { UserSecretStore } from "./store";

/**
 * The saved secret ids `entry` references: a user message's rich text, or a user-invoked skill prompt's. Undefined,
 * not an empty list, for an entry that can reference none: a fold steps every entry of the session.
 */
function referencedSecretIds(entry: SessionEntry): Iterable<string> | undefined {
	if (entry.type === "message") {
		const message = entry.message;
		return message.role === "user" && message.richText ? collectSecretIdsFromRichText(message.richText) : undefined;
	}
	if (
		entry.type !== "custom_message" ||
		entry.customType !== SKILL_PROMPT_MESSAGE_TYPE ||
		entry.attribution !== "user"
	) {
		return undefined;
	}
	const details = readSkillPromptDetails(entry.details);
	const ids = new Set<string>();
	for (const rich of [details?.richText, details?.argsRichText]) {
		if (rich) for (const id of collectSecretIdsFromRichText(rich)) ids.add(id);
	}
	return ids;
}

/** State of {@link secretIdsReducer}: each saved secret id in the order the branch first references it. */
interface SecretIdsState {
	ids: string[];
}

/**
 * The saved secret ids the branch references, in the order first referenced: the ones {@link SessionSecrets.load}
 * authorizes, so a session read from its newest compaction on reads no older entry for them.
 */
export const secretIdsReducer: SessionReducer<SecretIdsState, string[]> = {
	id: "core.secret-ids",
	version: 1,
	scope: "path",
	retains: "each saved secret id the branch's user messages and user-invoked skill prompts reference",
	init: () => ({ ids: [] }),
	step(state, entry) {
		const ids = referencedSecretIds(entry);
		if (ids) for (const id of ids) if (!state.ids.includes(id)) state.ids.push(id);
	},
	read: state => [...state.ids],
	validate: (state): state is SecretIdsState =>
		isRecord(state) && Array.isArray(state.ids) && state.ids.every(id => typeof id === "string"),
};

/** A session's authorized values, independent of all other sessions using the same store. */
export class SessionSecrets {
	#obfuscator: SecretObfuscator | undefined;
	#store: Promise<UserSecretStore> | undefined;
	#closed = false;
	#ephemeralIndex = 0;
	#pending = Promise.resolve();

	constructor(
		readonly settings: Settings,
		readonly agentDir: string,
		readonly cwd: () => string,
		readonly keyDir?: string,
		initial?: SecretObfuscator,
		readonly extraProjectDirs?: readonly string[],
	) {
		this.#obfuscator = initial;
	}

	/** The registry for the active transcript; its values never go over the session mirror. */
	get obfuscator(): SecretObfuscator | undefined {
		return this.#obfuscator;
	}

	/** Open the local vault on demand, sharing its connection across this session's UI and prompt paths. */
	get store(): Promise<UserSecretStore> {
		if (this.#closed) throw new Error("This session is closed");
		return (this.#store ??= UserSecretStore.open(this.agentDir).catch(error => {
			this.#store = undefined;
			throw error;
		}));
	}

	/**
	 * Build a new transcript's registry using only its authorized references (`referenced`, from
	 * {@link secretIdsReducer}) and explicit parent grants.
	 */
	async load(referenced: readonly string[], inherited: readonly NamedSecretEntry[] = []): Promise<void> {
		await this.#serialize(async () => {
			const named = new Map(inherited.map(entry => [entry.id, entry]));
			if (!this.enabled) {
				this.restore(undefined);
				return;
			}
			const ids = referenced.filter(id => !named.has(id));
			if (ids.length > 0) {
				try {
					const store = await this.store;
					for (const id of ids) {
						const value = store.get(id);
						if (value !== undefined) named.set(id, { id, value, ephemeral: false });
					}
				} catch {
					logger.warn("Saved secrets could not be opened for this session");
				}
			}
			this.restore(await this.#build([...named.values()]));
		});
	}

	/** Preserve the departing scope only if a session switch rolls back. */
	restore(obfuscator: SecretObfuscator | undefined): void {
		if (this.#closed) return;
		this.#obfuscator = obfuscator;
		this.#ephemeralIndex = 0;
		for (const entry of obfuscator?.getNamedSecrets() ?? []) {
			this.#ephemeralIndex = Math.max(this.#ephemeralIndex, entry.n ?? 0);
		}
	}

	/** Rebuild scanner policy without changing the user-authorized set. */
	async reconfigure(): Promise<void> {
		await this.#serialize(async () => {
			if (!this.enabled) {
				this.#obfuscator?.setObfuscating(false);
				return;
			}
			this.#obfuscator = await this.#build(this.#obfuscator?.getNamedSecrets() ?? []);
		});
	}

	/** Whether new user-provided references can be introduced into the active session. */
	get enabled(): boolean {
		return isSecretsPasteEnabled(cfgSecretsEnabled.get(this.settings));
	}

	/** Register an explicit user grant without importing any other values from the local vault. */
	register(
		id: string,
		value: string,
		options?: { ephemeral?: boolean },
	): Promise<{ id: string; n?: number; placeholder: string }> {
		return this.#serialize(() => this.#register(id, value, options?.ephemeral === true));
	}

	async #register(
		id: string,
		value: string,
		ephemeral: boolean,
	): Promise<{ id: string; n?: number; placeholder: string }> {
		if (!this.enabled) throw new Error("Secret protection is disabled");
		const existing = this.atom(id);
		const n = ephemeral ? (existing?.n ?? ++this.#ephemeralIndex) : undefined;
		const entry = { id, value, ephemeral, n };
		const current = this.#obfuscator;
		if (!current?.obfuscates()) {
			const named = current?.getNamedSecrets().filter(secret => secret.id !== id) ?? [];
			named.push(entry);
			this.#obfuscator = await this.#build(named);
		} else if (current.getNamedSecrets().length === 0) {
			await getSecretPlaceholderKey(this.keyDir);
		}
		const obfuscator = this.#obfuscator;
		if (!obfuscator || this.#closed) throw new Error("Secret protection could not be initialized");
		const placeholder = obfuscator.registerNamedSecret(id, value, entry);
		return { id, n, placeholder };
	}

	/** A value-free reference to an active ID, if authorized. */
	atom(id: string): Extract<RichTextAtom, { type: "secret" }> | undefined {
		const info = this.#obfuscator?.describeNamedSecret(id);
		return info ? { type: "secret", id, n: info.n, ephemeral: info.ephemeral } : undefined;
	}

	/** Resolve an explicit mention against this session first, decrypting just that row on a miss. */
	async activate(id: string): Promise<Extract<RichTextAtom, { type: "secret" }> | undefined> {
		if (!this.enabled || !SECRET_ID_RE.test(id)) return undefined;
		const registered = this.atom(id);
		if (registered) return registered;
		return this.#serialize(async () => {
			const existing = this.atom(id);
			if (existing) return existing;
			const value = (await this.store).get(id);
			if (value === undefined) return undefined;
			await this.#register(id, value, false);
			return this.atom(id);
		});
	}

	/** Close the lazily opened connection, even if opening was still in flight. */
	dispose(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#obfuscator = undefined;
		void this.#store?.then(
			store => store.close(),
			() => {},
		);
		this.#store = undefined;
	}

	async #build(namedSecrets: readonly NamedSecretEntry[]): Promise<SecretObfuscator | undefined> {
		return buildSecretObfuscator({
			cwd: this.cwd(),
			agentDir: this.agentDir,
			keyDir: this.keyDir,
			includeScanner: isSecretsScannerEnabled(cfgSecretsEnabled.get(this.settings)),
			namedSecrets,
			extraProjectDirs: this.extraProjectDirs,
		});
	}

	#serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#pending.then(() => {
			if (this.#closed) throw new Error("This session is closed");
			return operation();
		});
		this.#pending = result.then(
			() => {},
			() => {},
		);
		return result;
	}
}
