// Another file uses the store without spelling its prefix.
import { SqlSessionStorage } from "./sql-session-storage";

export function describe(): string {
	return `${SqlSessionStorage.name} keeps its sessions in a SQL database`;
}
