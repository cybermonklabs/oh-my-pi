import type { RichTextAtom } from "@oh-my-pi/pi-wire";
import { logger } from "@oh-my-pi/pi-utils";
import { collectSecretIdsFromRichText } from "../atoms/transform";
import { readSkillPromptDetails, SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import type { Settings } from "../config/settings";
import type { SessionEntry } from "../session/session-entries";
import { buildSecretObfuscator, getSecretPlaceholderKey } from "./index";
import { SECRET_ID_RE } from "./id";
import { type NamedSecretEntry, SecretObfuscator } from "./obfuscator";
import { cfgSecretsEnabled, isSecretsPasteEnabled, isSecretsScannerEnabled } from "./settings";
import { UserSecretStore } from "./store";

/**
 * The saved secret ids the user-invoked skill prompt `entry` references. Undefined, not an empty list, for any other
 * entry: a walk asks every entry of the branch.
 */
export function skillPromptSecretIds(entry: SessionEntry): Iterable<string> | undefined {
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
		/** Projects besides the session cwd's whose `.omp/secrets.yml` every registry this session builds loads. */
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

	/** Build a new transcript's registry using only the ids its branch references and explicit parent grants. */
	async load(referenced: readonly string[], inherited: readonly NamedSecretEntry[] = []): Promise<void> {
		await this.#serialize(async () => {
			const named = new Map(inherited.map(entry => [entry.id, entry]));
			if (!this.enabled) {
				// As `reconfigure` does when switched off: placeholders already handed out keep resolving,
				// nothing new is obfuscated, and no references are read from the branch.
				if (named.size === 0) {
					this.restore(undefined);
					return;
				}
				const obfuscator = await this.#build([...named.values()]);
				obfuscator?.setObfuscating(false);
				this.restore(obfuscator);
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
		assertCurrent?: () => void,
	): Promise<{ id: string; n?: number; placeholder: string }> {
		assertCurrent?.();
		if (!this.enabled) throw new Error("Secret protection is disabled");
		const existing = this.atom(id);
		const n = ephemeral ? (existing?.n ?? ++this.#ephemeralIndex) : undefined;
		const entry = { id, value, ephemeral, n };
		const current = this.#obfuscator;
		if (!current?.obfuscates()) {
			const named = current?.getNamedSecrets().filter(secret => secret.id !== id) ?? [];
			named.push(entry);
			const built = await this.#build(named);
			assertCurrent?.();
			this.#obfuscator = built;
		} else if (current.getNamedSecrets().length === 0) {
			await getSecretPlaceholderKey(this.keyDir);
		}
		assertCurrent?.();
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
	async activate(
		id: string,
		isCurrent: () => boolean = () => true,
	): Promise<Extract<RichTextAtom, { type: "secret" }> | undefined> {
		if (!isCurrent() || !this.enabled || !SECRET_ID_RE.test(id)) return undefined;
		const registered = this.atom(id);
		if (registered) return registered;
		return this.#serialize(async () => {
			if (!isCurrent()) return undefined;
			const existing = this.atom(id);
			if (existing) return existing;
			const value = (await this.store).get(id);
			if (value === undefined || !isCurrent()) return undefined;
			await this.#register(id, value, false, () => {
				if (!isCurrent())
					throw new DOMException("The session changed while activating a saved secret.", "AbortError");
			});
			return this.atom(id);
		});
	}

	/**
	 * Close the lazily opened connection, even if opening was still in flight. The registry stays: what outlasts the
	 * session, or uses it again, still sends its values masked.
	 */
	dispose(): void {
		if (this.#closed) return;
		this.#closed = true;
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
