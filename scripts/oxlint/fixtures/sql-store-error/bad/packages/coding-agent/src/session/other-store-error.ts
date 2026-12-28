// Planted: a StoreError that is not the store module's, declared at the top level of another file.
export class StoreError extends Error {}

export function refuse(): Error {
	return new StoreError("SqlSessionStorage: the top-level StoreError of another file");
}
