/**
 * `node:util/types` checks used by the browser bundles of the dashboard and pi-utils JSON helpers.
 * Bun's browser target gives that module no exports, so client-bundle.ts resolves it here.
 * Boxed checks call the type's own valueOf to read its internal slot, including across realms
 * or after prototype changes. The depth check skips proxies when the host can detect them.
 */

function hasSlot(value: unknown, valueOf: (this: unknown) => unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	try {
		valueOf.call(value);
		return true;
	} catch {
		return false;
	}
}

export function isNumberObject(value: unknown): boolean {
	return hasSlot(value, Number.prototype.valueOf);
}

export function isStringObject(value: unknown): boolean {
	return hasSlot(value, String.prototype.valueOf);
}

export function isBooleanObject(value: unknown): boolean {
	return hasSlot(value, Boolean.prototype.valueOf);
}

export function isBigIntObject(value: unknown): boolean {
	return hasSlot(value, BigInt.prototype.valueOf);
}

/** Browsers cannot distinguish a proxy from its target, so the depth check walks it as the target. */
export function isProxy(_value: unknown): boolean {
	return false;
}
