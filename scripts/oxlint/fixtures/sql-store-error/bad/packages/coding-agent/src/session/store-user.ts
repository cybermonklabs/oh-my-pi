// Planted: StoreError imported from a module that is not the store's.
import { StoreError } from "./other-store-error";

export function refuse(): Error {
	return new StoreError("SqlSessionStorage: StoreError imported from another module");
}
