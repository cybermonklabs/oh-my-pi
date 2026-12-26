/**
 * `url` as `fetch` reaches it: parsed as a URL (scheme and host lowercased, a default port dropped, dot segments
 * resolved) and without trailing slashes; a value that does not parse only loses its trailing slashes. Spellings that
 * reach the same endpoint give the same string, so it names the endpoint where a record or a cache key compares one.
 */
export function endpointUrl(url: string): string {
	return (URL.parse(url)?.href ?? url).replace(/\/+$/, "");
}

/**
 * {@link endpointUrl} of `url` without the parts a credential hides in: its userinfo, query and fragment. A
 * provider's key can sit in the userinfo, the part before the `@` of a URL's authority, or in the query
 * (`https://host/v1?key=...`), so a record written to a
 * session file names the endpoint by this; what such a record tells apart is the server and the path a request
 * reaches. A value that yields no host, one that does not parse or an opaque URL such as `user:key@host/v1` (read as
 * scheme `user:`), still holds those parts in its text, where the URL setters cannot reach them: they are cut from
 * the text, everything after a leading RFC 3986 `scheme://` (or from the start without one) through the last `@` (a
 * password the parser rejected can hold `/`, `?` or `@`), then everything from the first `?` or `#`, and the rest is
 * left to {@link endpointUrl}.
 */
export function endpointUrlWithoutCredentials(url: string): string {
	const parsed = URL.parse(url);
	if (!parsed?.host) return endpointUrl(url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)?.*@/s, "$1").split(/[?#]/, 1)[0]);
	parsed.username = "";
	parsed.password = "";
	parsed.search = "";
	parsed.hash = "";
	return parsed.href.replace(/\/+$/, "");
}
