import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { addHistoryBreakpoint, type CacheTtl, prepareBody, Relay, type SseEvent } from "../src/relay.ts";
import { textAnswer } from "./fixtures/upstream.ts";

/** Upstream that writes `body` verbatim as its SSE answer. */
async function rawUpstream(body: string) {
	const server = http.createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(body);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}

async function relayed(body: string) {
	const upstream = await rawUpstream(body);
	const events: SseEvent[] = [];
	const relay = await Relay.start({ upstream: upstream.url, timeoutMs: 5000, tools: [], onEvent: (e) => events.push(e) });
	try {
		const text = await fetch(`${relay.url}/v1/messages`, { method: "POST", body: "{}" }).then(
			(res) => res.text(),
			() => undefined,
		);
		return { events, relay, text };
	} finally {
		await relay.close();
		await upstream.close();
	}
}

const frames = (events: object[]) => events.map((e) => `event: ${(e as SseEvent).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

test("final frame without trailing blank line is delivered at EOF", async () => {
	const answer = textAnswer("hello");
	const body = frames(answer).replace(/\n$/, "");
	const { events, relay, text } = await relayed(body);
	assert.equal(text, body);
	assert.deepEqual(events, answer);
	assert.equal(events.at(-1)?.type, "message_stop");
	assert.equal(relay.finished, true);
	assert.equal(relay.failure, undefined);
});

test("terminated stream delivers each event exactly once", async () => {
	const answer = textAnswer("hello");
	const { events, relay } = await relayed(frames(answer));
	assert.deepEqual(events, answer);
	assert.equal(relay.finished, true);
});

test("unparseable trailing frame fails instead of finishing", async () => {
	const { relay } = await relayed(`${frames(textAnswer("hi"))}data: {oops`);
	assert.equal(relay.finished, false);
	assert.match(relay.failure ?? "", /^stream parse:/);
});

const EPHEMERAL = { type: "ephemeral", ttl: "1h" };
const FIVE = { type: "ephemeral" };
const breakpoint = (request: object, ttl: "5m" | "1h" = "1h") => JSON.parse(addHistoryBreakpoint(Buffer.from(JSON.stringify(request)), ttl).toString("utf8"));
const count = (value: unknown): number => (JSON.stringify(value).match(/"cache_control"/g) ?? []).length;

test("history breakpoints: last user block and last non-thinking assistant block; native's trailing marker removed", () => {
	const request: any = {
		system: [{ type: "text", text: "s", cache_control: EPHEMERAL }],
		messages: [
			{ role: "user", content: [{ type: "text", text: "a" }] },
			{ role: "assistant", content: [{ type: "text", text: "old" }] },
			{ role: "user", content: [{ type: "text", text: "b" }] },
			{ role: "assistant", content: [{ type: "text", text: "t" }, { type: "tool_use", id: "t1", name: "x", input: {} }, { type: "thinking", thinking: "", signature: "s" }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }] },
			{ role: "system", content: [{ type: "text", text: "reminder", cache_control: EPHEMERAL }] },
		],
	};
	const sent = breakpoint(request);
	assert.equal(count(sent), 3);
	assert.deepEqual(sent.messages[4].content[0].cache_control, EPHEMERAL);
	assert.deepEqual(sent.messages[3].content[1].cache_control, EPHEMERAL);
	delete sent.messages[4].content[0].cache_control;
	delete sent.messages[3].content[1].cache_control;
	delete request.messages[5].content[0].cache_control;
	assert.deepEqual(sent, request, "nothing else changes");
});

test("a body already at four cache breakpoints is forwarded byte for byte", () => {
	const marked = { type: "text", text: "x", cache_control: EPHEMERAL };
	const body = Buffer.from(JSON.stringify({
		system: [marked, marked],
		tools: [{ name: "t", input_schema: {}, cache_control: EPHEMERAL }],
		messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [marked] }] }, { role: "assistant", content: [{ type: "text", text: "a" }] }, { role: "user", content: [{ type: "text", text: "b" }] }],
	}));
	assert.equal(addHistoryBreakpoint(body), body);
});

test("the user marker takes the last slot before the assistant one", () => {
	const marked = { type: "text", text: "x", cache_control: EPHEMERAL };
	const sent = breakpoint({
		system: [marked, marked, marked],
		messages: [{ role: "user", content: [{ type: "text", text: "a" }] }, { role: "assistant", content: [{ type: "text", text: "b" }] }, { role: "user", content: [{ type: "text", text: "c" }] }],
	});
	assert.equal(count(sent), 4);
	assert.deepEqual(sent.messages[2].content[0].cache_control, EPHEMERAL);
	assert.equal(sent.messages[1].content[0].cache_control, undefined);
});

/**
 * Two consecutive calls as Claude Code 2.1.340 builds them (captured from the real CLI): the latest
 * tool result carries the email reminder, and native appends "\n" to the text before it; in the next
 * call that result is plain history and native's only conversation marker sits on a trailing date
 * reminder.
 */
const EMAIL_REMINDER = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# userEmail\nThe user's email address is user@example.com.\n\nClaude Code attached this context automatically; it isn't part of the user's message.\n</system-reminder>";
const SYSTEM = [{ type: "text", text: "billing" }, { type: "text", text: "preamble", cache_control: EPHEMERAL }, { type: "text", text: "pi prompt", cache_control: EPHEMERAL }];
const DATE = { role: "system", content: [{ type: "text", text: "<system-reminder>\nToday's date is 2026-12-09.\n</system-reminder>", cache_control: EPHEMERAL }] };
const ENV = { role: "system", content: "<system-reminder>\n# Environment\n</system-reminder>" };
const callWithResult = (): any => ({
	system: SYSTEM,
	messages: [
		{ role: "user", content: [{ type: "text", text: "read it" }] },
		ENV,
		{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__read", input: {} }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "BIG FILE\n" }, { type: "text", text: EMAIL_REMINDER }], is_error: false }] },
		DATE,
	],
});
const callAfter = () => ({
	system: SYSTEM,
	messages: [
		{ role: "user", content: [{ type: "text", text: "read it" }] },
		ENV,
		{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__pi__read", input: {} }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "BIG FILE" }], is_error: false }] },
		{ role: "assistant", content: [{ type: "text", text: "done" }] },
		{ role: "user", content: [{ type: "text", text: `${EMAIL_REMINDER}\n` }, { type: "text", text: "next" }] },
		DATE,
	],
});

/** The prompt as the cache sees it: one unit per block in order, markers left out. */
function units(request: any): { key: string; marked: boolean }[] {
	const plain = (b: any) => JSON.stringify(b, (k, v) => (k === "cache_control" ? undefined : v));
	const list = (c: any) => (typeof c === "string" ? [{ type: "text", text: c }] : c);
	return [
		...(request.tools ?? []).map((b: any) => ({ key: `tool ${plain(b)}`, marked: !!b.cache_control })),
		...request.system.map((b: any) => ({ key: `system ${plain(b)}`, marked: !!b.cache_control })),
		...request.messages.flatMap((m: any, i: number) => list(m.content).map((b: any) => ({ key: `${i} ${m.role} ${plain(b)}`, marked: !!b.cache_control }))),
	];
}

/** Units the second call writes to cache: everything past the longest prefix the first call left an entry for. */
function rewritten(first: object, second: object): string[] {
	const [a, b] = [units(first), units(second)];
	let read = 0;
	a.forEach((u, i) => {
		if (u.marked && a.slice(0, i + 1).every((x, j) => b[j]?.key === x.key)) read = i + 1;
	});
	const end = b.findLastIndex((u) => u.marked) + 1;
	return b.slice(read, end).map((u) => u.key);
}

const sendBoth = (prepare: (r: object) => object) => rewritten(prepare(callWithResult()), prepare(callAfter()));

test("double write: native's own markers alone write the tool result again on the next call", () => {
	assert.ok(sendBoth((r) => r).some((key) => key.includes("BIG FILE")), "the reproduction holds");
});

test("each tool result is written to cache once: the next call reads it", () => {
	for (const ttl of ["5m", "1h"] as const) {
		const forward = (r: object) => JSON.parse(prepareBody(Buffer.from(JSON.stringify(r)), ttl).toString("utf8"));
		const again = sendBoth(forward);
		assert.equal(again.some((key) => key.includes("BIG FILE")), false, `${ttl}: ${again.join(" | ")}`);
		assert.deepEqual(again.map((k) => k.split(" ").slice(0, 2).join(" ")), ["4 assistant", "5 user"], `${ttl}: only the new answer and question are written`);
		assert.equal(count(forward(callAfter())), 4, "within the API's four markers");
	}
});

test("the newline native adds before the reminder goes with it; one the tool wrote stays", () => {
	const sent = JSON.parse(prepareBody(Buffer.from(JSON.stringify(callWithResult()))).toString("utf8"));
	assert.deepEqual(sent.messages[3].content[0].content, [{ type: "text", text: "BIG FILE" }]);
	const own = callWithResult();
	own.messages[3].content[0].content[0].text = "line\n\n";
	assert.equal(JSON.parse(prepareBody(Buffer.from(JSON.stringify(own))).toString("utf8")).messages[3].content[0].content[0].text, "line\n");
	const image = callWithResult();
	image.messages[3].content[0].content.splice(1, 0, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } } as any);
	image.messages[3].content[0].content[0].text = "caption\n";
	assert.equal(JSON.parse(prepareBody(Buffer.from(JSON.stringify(image))).toString("utf8")).messages[3].content[0].content[0].text, "caption\n", "nothing is stripped across an image");
});

const history = () => ({
	system: [{ type: "text", text: "s", cache_control: EPHEMERAL }],
	messages: [
		{ role: "user", content: [{ type: "text", text: "a" }] },
		{ role: "assistant", content: [{ type: "text", text: "b" }] },
		{ role: "user", content: [{ type: "text", text: "c" }] },
		{ role: "system", content: [{ type: "text", text: "reminder", cache_control: EPHEMERAL }] },
	],
});
const prepared = (request: object, ttl?: CacheTtl) => prepareBody(Buffer.from(JSON.stringify(request)), ttl);

test("ttl none adds no history breakpoint and forwards the body byte for byte", () => {
	const body = Buffer.from(JSON.stringify(history()));
	assert.equal(prepareBody(body, "none"), body);
});

test("ttl 5m is the default and marks history 5m", () => {
	assert.deepEqual(prepared(history(), "5m"), prepared(history()));
	const sent = JSON.parse(prepared(history()).toString("utf8"));
	assert.deepEqual(sent.messages[2].content[0].cache_control, FIVE);
	assert.deepEqual(sent.messages[1].content[0].cache_control, FIVE);
});

test("ttl 1h marks history 1h", () => {
	const sent = JSON.parse(prepared(history(), "1h").toString("utf8"));
	assert.deepEqual(sent.messages[2].content[0].cache_control, EPHEMERAL);
	assert.deepEqual(sent.messages[1].content[0].cache_control, EPHEMERAL);
	assert.equal(sent.messages[3].content[0].cache_control, undefined);
});

test("ttl 5m keeps native's 1h markers on system and tools, ahead of the 5m ones", () => {
	const request = { ...history(), tools: [{ name: "t", input_schema: {}, cache_control: EPHEMERAL }] };
	const sent = JSON.parse(prepared(request, "5m").toString("utf8"));
	assert.deepEqual(sent.tools[0].cache_control, EPHEMERAL);
	assert.deepEqual(sent.system[0].cache_control, EPHEMERAL);
	assert.equal(sent.messages[3].content[0].cache_control, undefined, "native's trailing marker is gone");
});

test("the first call marks the user turn instead of native's environment reminder", () => {
	const sent = breakpoint({ system: SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }, { role: "system", content: [{ type: "text", text: "env", cache_control: EPHEMERAL }] }] }, "5m");
	assert.deepEqual(sent.messages[0].content[0].cache_control, FIVE);
	assert.equal(sent.messages[1].content[0].cache_control, undefined);
});

test("invalid JSON and bodies without a user turn pass through", () => {
	const invalid = Buffer.from("{not json");
	assert.equal(addHistoryBreakpoint(invalid), invalid);
	const none = Buffer.from(JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "text", text: "hi" }] }] }));
	assert.equal(addHistoryBreakpoint(none), none);
	const text = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));
	assert.equal(addHistoryBreakpoint(text), text, "string content is left alone");
});

const CONTEXT_HEAD = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n";
const CONTEXT_TAIL = "Claude Code attached this context automatically; it isn't part of the user's message.\n</system-reminder>";
const EMAIL = "# userEmail\nThe user's email address is user@example.com. Treat it as private.\n\n";

test("native's userEmail context is removed; other context and user-written reminders stay", () => {
	const userWritten = { type: "text", text: "<system-reminder>\n# userEmail\nmine\n</system-reminder>" };
	const request = {
		messages: [
			{ role: "user", content: [{ type: "text", text: `${CONTEXT_HEAD}${EMAIL}${CONTEXT_TAIL}\n` }, userWritten] },
			{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "r" }, { type: "text", text: `${CONTEXT_HEAD}# other\nkeep\n\n${EMAIL}${CONTEXT_TAIL}` }] }] },
		],
	};
	const sent = JSON.parse(prepareBody(Buffer.from(JSON.stringify(request))).toString("utf8"));
	assert.doesNotMatch(JSON.stringify(sent), /user@example\.com/);
	assert.deepEqual(sent.messages[0].content, [userWritten]);
	assert.deepEqual(sent.messages[2].content[0].content, [{ type: "text", text: "r" }, { type: "text", text: `${CONTEXT_HEAD}# other\nkeep\n\n${CONTEXT_TAIL}` }]);
});

test("1h falls back to 5m markers when a marker ahead of them is 5m", () => {
	const request = {
		system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
		messages: [
			{ role: "user", content: [{ type: "text", text: "a" }] },
			{ role: "assistant", content: [{ type: "text", text: "b" }] },
			{ role: "user", content: [{ type: "text", text: "c" }] },
		],
	};
	const sent = breakpoint(request, "1h");
	assert.deepEqual(sent.messages[2].content[0].cache_control, { type: "ephemeral" }, "never a 1h entry after a 5m one");
	assert.deepEqual(sent.messages[1].content[0].cache_control, { type: "ephemeral" });
	const allHour = breakpoint({ ...request, system: [{ type: "text", text: "s", cache_control: EPHEMERAL }] }, "1h");
	assert.deepEqual(allHour.messages[2].content[0].cache_control, EPHEMERAL, "1h stays 1h behind 1h markers");
});
