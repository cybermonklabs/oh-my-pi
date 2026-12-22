import { describe, expect, it } from "bun:test";
import { endpointUrlWithoutCredentials } from "@oh-my-pi/pi-coding-agent/utils/endpoint-url";

describe("endpointUrlWithoutCredentials", () => {
	it.each([
		["http://u:p@host:99999", "http://host:99999"],
		["u:p@host/x", "host/x"],
		["http://u:p@[bad", "http://[bad"],
		["http://user:p/w@[bad", "http://[bad"],
		["http://u:p?@[bad", "http://[bad"],
		["http://u@x@[bad", "http://[bad"],
		["u@p://x@[bad", "[bad"],
	])("drops the userinfo of %p, which yields no host", (url, endpoint) => {
		expect(endpointUrlWithoutCredentials(url)).toBe(endpoint);
	});

	it.each([
		["http://host:99999/v1?key=tok", "http://host:99999/v1"],
		["http://host:99999/v1#tok", "http://host:99999/v1"],
	])("drops the query and fragment of %p, which yields no host", (url, endpoint) => {
		expect(endpointUrlWithoutCredentials(url)).toBe(endpoint);
	});

	it("keeps an `@` in the path of a URL that parses with a host", () => {
		expect(endpointUrlWithoutCredentials("http://host:9999/a@b?key=tok")).toBe("http://host:9999/a@b");
	});
});
