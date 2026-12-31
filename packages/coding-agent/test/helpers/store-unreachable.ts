/** The error of a store whose server is down or unreachable for now. */
export function storeUnreachable(message: string): Error {
	return Object.assign(new Error(message), { code: "ERR_POSTGRES_CONNECTION_REFUSED" });
}
