import assert from "node:assert/strict";
import { countTokens, MessageCounter } from "@oh-my-pi/pi-natives";
import { Tokenizer } from "../../src/tokenizer";
import { createAssistantMessage } from "../helpers";

// Observe the actual counter in this subprocess. Bun's test mode makes Tokenizer
// use byte estimates, which do not use the fragment cache.
let cachedTextBytes = -1;
let nativeCalls = 0;
const count = MessageCounter.prototype.count;
MessageCounter.prototype.count = function (this: MessageCounter, ...args: Parameters<MessageCounter["count"]>) {
	const tokens = count.apply(this, args);
	cachedTextBytes = this.cachedTextBytes;
	nativeCalls++;
	return tokens;
};

const tokenizer = new Tokenizer();
const stable = "Stable text from an earlier block. ".repeat(128);
for (let i = 0; i < 256; i++) {
	const content = `${i}: ${stable}`;
	const message = { role: "user" as const, content, timestamp: i };
	const tokens = countTokens(content, tokenizer.encoding);
	assert.equal(tokenizer.countMessage(message), tokens);
	assert.equal(tokenizer.countMessage(message), tokens);
}
assert.equal(nativeCalls, 256, "settled messages should reuse their estimates");
assert.equal(cachedTextBytes, 0, "the native counter retained text from settled messages");

const stream = createAssistantMessage([{ type: "text", text: stable }]);
let previousTokens = 0;
const stableBytes = Buffer.byteLength(stable, "utf16le");
for (let i = 1; i <= 8; i++) {
	const changing = " New word".repeat(i);
	stream.content = [
		{ type: "text", text: stable },
		{ type: "text", text: changing },
	];
	const tokens = tokenizer.countMessage(stream);
	assert.equal(tokens, countTokens([stable, changing], tokenizer.encoding));
	assert.ok(tokens > previousTokens, "the count should include each new chunk");
	assert.equal(cachedTextBytes, stableBytes, "the stream should cache one copy of its stable block");
	previousTokens = tokens;
}
assert.equal(nativeCalls, 264, "stream snapshots should each reach the native counter");

const errored = createAssistantMessage([{ type: "text", text: stable }], "error");
new Tokenizer().countMessage(errored);
assert.equal(nativeCalls, 265, "the errored message should reach the native counter");
assert.equal(cachedTextBytes, stableBytes, "errored messages should cache reusable text");

const latest = createAssistantMessage([{ type: "text", text: stable }]);
latest.usage.input = 1;
latest.usage.totalTokens = 1;
new Tokenizer().countLatestTurn(latest);
assert.equal(nativeCalls, 266, "the latest turn should reach the native counter");
assert.equal(cachedTextBytes, stableBytes, "the latest turn should cache reusable text");

const counter = new MessageCounter({
	image: () => 0,
	frame: () => 0,
	demote: () => undefined,
	keepsThinking: () => false,
	json: JSON.stringify,
});
const inner = { role: "user", content: stable };
const outer = {
	role: "user",
	get content() {
		counter.count(inner);
		return `${stable} outer`;
	},
};
counter.count(outer, undefined, false);
assert.equal(counter.cachedTextBytes, stableBytes, "the nested count should cache only its own text");
const next = { role: "user", content: `${stable} next` };
counter.count(next);
assert.ok(counter.cachedTextBytes > stableBytes, "the next count should use the default cache policy");
