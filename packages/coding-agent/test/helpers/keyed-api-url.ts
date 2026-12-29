/** `hindsight.apiUrl` for the test server with a key in its userinfo and in its query. */
export function keyedApiUrl(user: string, password: string, key: string): string {
	const url = new URL("http://localhost:8888/");
	url.username = user;
	url.password = password;
	url.searchParams.set("key", key);
	return url.href;
}
