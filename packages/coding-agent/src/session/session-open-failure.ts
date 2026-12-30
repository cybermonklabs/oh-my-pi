/**
 * The refusal a database that could not be opened is met with: the variable or setting and the path it named,
 * then the driver's code, the SQLSTATE when a server answered, and MySQL's error number, in that order
 * ({@link driverLabels}); never the connection string, and never the driver's own sentence. When the store itself
 * refused (a {@link StoreError}: a table it may not make, a lock syntax the server refuses), the store's own
 * message follows, since this repository wrote it and it names the reason no code does; the type says so, never
 * the text. Such a refusal names the codes of the client error it was caused by, when its cause is one.
 *
 * That sentence is the driver's, the pooler's or a wrapped client's words, and such a text can quote the
 * connection string it tried, password and all; on a real server it names the login at least. So it is in no
 * message: the code, the SQLSTATE and the error number already tell a refused connection, a login the server does
 * not know and a password it rejects apart (Bun gives every server refusal one code, `ERR_POSTGRES_SERVER_ERROR`
 * or `ERR_MYSQL_SERVER_ERROR`, and the SQLSTATE says which: 57P03 starting up, 53300 no connection slot left,
 * 28P01 a password it rejects; MySQL sends many refusals under 42000, and the number says which: 1049 an unknown
 * database, 1044 no right on it). The driver's error is the refusal's cause, as a {@link SqlDriverError}, which
 * holds it where no printer of a cause chain reads.
 *
 * `./session-storage-config` refuses with it at start-up, and the session storage thread refuses with it for a
 * store opened on its first use (`./storage-thread-entry`): the error a caller reads is the same class with the
 * same words whether the store is on the storage thread or on the thread that opened it. It crosses the thread
 * boundary as data — its class, its message and the driver's codes (`./storage-thread-errors`) — and is rebuilt
 * on the receiving thread as the same class with the same message.
 *
 * The same sentence is the description a store may repeat in a message of its own, RETURNED beside the refusal
 * ({@link SessionOpenRefusal}), so a first use is refused in the words a start-up is.
 */
import { SessionOpenRefusal } from "./indexed-session-storage";
import { driverLabels, isHeldClientError, SqlDriverError } from "./session-storage";
import { SessionStorageConfigError } from "./session-storage-errors";
import { StoreError } from "./sql-session-storage";

/** The refusal for `err`, with the words this repository wrote for it (see the module doc). */
export function sessionOpenFailure(source: string, dsnFile: string, err: unknown): SessionOpenRefusal {
	const driver = SqlDriverError.of(err);
	const opening = `${source} names ${dsnFile}, but the session database could not be opened`;
	// The store's own refusal holds no code itself: the client error it was caused by, held, has them.
	const codes = err instanceof StoreError && isHeldClientError(driver.cause) ? driver.cause : driver;
	const named = driverLabels(codes);
	const coded = named.length > 0 ? `${opening} (${named})` : opening;
	const words = err instanceof StoreError ? `${coded}: ${err.message}` : coded;
	return new SessionOpenRefusal(new SessionStorageConfigError(words, { cause: driver }), words);
}
