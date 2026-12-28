// The store module with no factory: its StoreError writes no prefix, and the listed helper is missing.
class StoreError extends Error {}

export function refuse(): Error {
	return new StoreError("a refusal");
}
