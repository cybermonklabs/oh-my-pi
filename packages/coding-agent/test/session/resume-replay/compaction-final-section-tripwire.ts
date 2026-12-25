export class CompactionFinalSectionTripwire {
	readonly #sections: boolean[] = [];
	readonly #wrapped = new WeakMap<object, object>();
	readonly #originals = new WeakMap<object, object>();
	readonly #serialized = new WeakMap<object, object>();
	readonly #exposed = new WeakSet<object>();

	constructor(readonly onViolation?: (label: string) => void) {}

	enter(): void {
		this.#sections.push(true);
	}

	leave(): void {
		this.#sections.pop();
	}

	check(label: string): void {
		if (!this.#sections.includes(true)) return;
		this.onViolation?.(label);
		throw new Error(`replay-compaction-final-section-callback:${label}`);
	}

	settings<T>(id: string, read: () => T): T {
		this.check(`settings:${id}`);
		return this.payload(read(), `settings:${id}`);
	}

	inserted(): void {
		if (this.#sections.length > 0) this.#sections[this.#sections.length - 1] = false;
	}

	journalEntry<T extends { type: string; customType?: string; data?: unknown }>(entry: T): T {
		if (entry.type !== "custom") return entry;
		const guard = this;
		return new Proxy(entry, {
			get(target, key, receiver) {
				if (key === "data") {
					const label = `entry-data:${target.customType}`;
					const descriptor = Object.getOwnPropertyDescriptor(target, key);
					if (!descriptor || !("value" in descriptor)) guard.check(label);
					return guard.payload(target.data, label);
				}
				return Reflect.get(target, key, receiver);
			},
		});
	}

	expose<T>(value: T): T {
		const pending: unknown[] = [value];
		while (pending.length > 0) {
			const current = pending.pop();
			if (
				current === null ||
				(typeof current !== "object" && typeof current !== "function") ||
				this.#exposed.has(current)
			)
				continue;
			this.#exposed.add(current);
			for (const key of Reflect.ownKeys(current)) {
				const descriptor = Object.getOwnPropertyDescriptor(current, key);
				if (descriptor && "value" in descriptor) pending.push(descriptor.value);
			}
		}
		return value;
	}

	serialization<T>(value: T, label: string): T {
		return this.payload(value, label, true);
	}

	payload<T>(value: T, label: string, serialization = false): T {
		if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
		if (serialization && this.#exposed.has(value)) this.check(`exposed:${label}`);
		const cache = serialization ? this.#serialized : this.#wrapped;
		const previous = cache.get(value);
		if (previous) return previous as T;
		const guard = this;
		const shadow = typeof value === "function" ? function () {} : Array.isArray(value) ? [] : {};
		const wrapped = new Proxy(shadow, {
			get(_target, key) {
				const member = `${label}.${String(key)}`;
				let owner: object | null = value;
				let descriptor: PropertyDescriptor | undefined;
				while (owner && !(descriptor = Object.getOwnPropertyDescriptor(owner, key)))
					owner = Object.getPrototypeOf(owner);
				if (!serialization || descriptor?.get) guard.check(member);
				const result = Reflect.get(value, key, value);
				return guard.payload(result, member, serialization);
			},
			has(_target, key) {
				if (!serialization) guard.check(`${label}.${String(key)}`);
				return Reflect.has(value, key);
			},
			set(_target, key, next) {
				return Reflect.set(value, key, next, value);
			},
			deleteProperty(_target, key) {
				return Reflect.deleteProperty(value, key);
			},
			ownKeys() {
				if (!serialization) guard.check(label);
				return Reflect.ownKeys(value);
			},
			getOwnPropertyDescriptor(_target, key) {
				if (!serialization) guard.check(`${label}.${String(key)}`);
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (!descriptor) return undefined;
				return { ...descriptor, configurable: key !== "length" || !Array.isArray(value) };
			},
			getPrototypeOf() {
				if (!serialization) guard.check(label);
				return Object.getPrototypeOf(value);
			},
			apply(_target, receiver, args) {
				guard.check(label);
				const originalReceiver =
					receiver !== null && (typeof receiver === "object" || typeof receiver === "function")
						? (guard.#originals.get(receiver) ?? receiver)
						: receiver;
				const result = Reflect.apply(value as (...args: unknown[]) => unknown, originalReceiver, args);
				return serialization ? guard.payload(result, label, true) : result;
			},
		});
		cache.set(value, wrapped);
		cache.set(wrapped, wrapped);
		this.#originals.set(wrapped, value);
		return wrapped as T;
	}
}
