// The store's StoreError, imported from the store module.
import { StoreError } from "./sql-session-storage";

export function refuse(): Error {
	return new StoreError("SqlSessionStorage: an error of the store's own StoreError, authored in another file");
}
