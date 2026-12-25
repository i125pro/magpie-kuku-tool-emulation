// SPDX-License-Identifier: AGPL-3.0-only
// Offline verification of the tool-emulation layer (lib/tool-emulation.mjs).
import { emulateBody, parseToolCalls, withToolEmulation, flattenToolHistory } from "../lib/tool-emulation.mjs";
import { buildPrompt } from "../lib/chat.mjs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.error("FAIL:", m); } };
const tools = [
  { type: "function", function: { name: "read_file", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "run_cmd", description: "run a command", parameters: { type: "object", properties: { cmd: { type: "string" } } } } },
];

// fake chatResponse: enforces the plugin's own guards (tools / tool history) then replies
function fakeChat({ stream, reply, rawSse }) {
  return async (body) => {
    const prompt = buildPrompt(body);            // throws if tools or tool history leaked
    if (stream) {
      const sse = rawSse ?? [
        `data: ${JSON.stringify({ id: "c1", model: "auto", created: 1, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
        ...reply.match(/[\s\S]{1,7}/g).map(t => `data: ${JSON.stringify({ id: "c1", model: "auto", created: 1, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })}\n\n`),
        `data: ${JSON.stringify({ id: "c1", model: "auto", created: 1, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
    }
    return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "auto", choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }] });
  };
}

// 1. request side: tools stripped, prompt injected, buildPrompt accepts it
{
  const body = { model: "auto", stream: false, tools, tool_choice: "auto", parallel_tool_calls: true, messages: [{ role: "system", content: "you are a coder" }, { role: "user", content: "read a.txt" }] };
  const { body: up, hadTools } = emulateBody(body);
  ok(hadTools === true, "1 hadTools");
  ok(up.tools === undefined && up.tool_choice === undefined && up.parallel_tool_calls === undefined, "1 tool fields stripped");
  ok(up.messages[0].role === "system" && up.messages[0].content.includes("read_file") && up.messages[0].content.includes("run_cmd"), "1 prompt lists tools");
  ok(up.messages[1].role === "system" && up.messages[1].content === "you are a coder", "1 original system kept");
  let threw = false; try { buildPrompt(up); } catch { threw = true; }
  ok(!threw, "1 buildPrompt accepts emulated body");
  ok(body.tools !== undefined, "1 original body not mutated");
}

// 2. non-stream: markers -> tool_calls
{
  const reply = 'let me look\n<<<TOOL_CALL>>>\n{"name":"read_file","arguments":{"path":"a.txt"}}\n<<<END_TOOL_CALL>>>';
  const res = await withToolEmulation({ model: "auto", stream: false, tools, messages: [{ role: "user", content: "read a.txt" }] }, fakeChat({ stream: false, reply }));
  const json = await res.json();
  const msg = json.choices[0].message;
  ok(res.status === 200 && msg.tool_calls?.length === 1, "2 one tool_call");
  ok(msg.tool_calls[0].function.name === "read_file" && JSON.parse(msg.tool_calls[0].function.arguments).path === "a.txt", "2 name+args");
  ok(json.choices[0].finish_reason === "tool_calls", "2 finish_reason");
  ok(msg.content === "let me look", "2 leading text kept as content");
}

// 3. stream: SSE -> tool_calls deltas
{
  const reply = '<<<TOOL_CALL>>>{"name":"read_file","arguments":{"path":"b.txt"}}<<<END_TOOL_CALL>>>';
  const res = await withToolEmulation({ model: "auto", stream: true, tools, messages: [{ role: "user", content: "read b" }] }, fakeChat({ stream: true, reply }));
  ok((res.headers.get("content-type") || "").includes("text/event-stream"), "3 sse content-type");
  const raw = await res.text();
  const frames = raw.split("\n").filter(l => l.startsWith("data:") && l !== "data: [DONE]").map(l => JSON.parse(l.slice(5)));
  const tc = frames.find(f => f.choices?.[0]?.delta?.tool_calls);
  ok(!!tc, "3 tool_calls delta present");
  ok(tc && tc.choices[0].delta.tool_calls[0].index === 0 && tc.choices[0].delta.tool_calls[0].function.name === "read_file", "3 delta index/name");
  ok(JSON.parse(tc.choices[0].delta.tool_calls[0].function.arguments).path === "b.txt", "3 delta args");
  const last = frames[frames.length - 1];
  ok(last.choices?.[0]?.finish_reason === "tool_calls", "3 finish tool_calls");
  ok(raw.trim().endsWith("data: [DONE]"), "3 DONE sentinel");
  ok(!raw.includes("TOOL_CALL"), "3 markers never leak to the agent");
}

// 4. stream, tools present but plain text reply: content preserved, finish stop
{
  const res = await withToolEmulation({ model: "auto", stream: true, tools, messages: [{ role: "user", content: "hi" }] }, fakeChat({ stream: true, reply: "你好，有什么可以帮你？" }));
  const raw = await res.text();
  const frames = raw.split("\n").filter(l => l.startsWith("data:") && l !== "data: [DONE]").map(l => JSON.parse(l.slice(5)));
  const text = frames.map(f => f.choices?.[0]?.delta?.content || "").join("");
  ok(text === "你好，有什么可以帮你？", "4 full text reassembled");
  ok(frames[frames.length - 1].choices?.[0]?.finish_reason === "stop", "4 finish stop");
  ok(!frames.some(f => f.choices?.[0]?.delta?.tool_calls), "4 no tool_calls");
}

// 5. multi-turn: assistant tool_calls + tool result history must pass buildPrompt
{
  const history = [
    { role: "user", content: "read a.txt then summarize" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "file body: hello" },
  ];
  const { body: up } = emulateBody({ model: "auto", stream: true, tools, messages: history });
  let prompt; let threw = false;
  try { prompt = buildPrompt(up); } catch (e) { threw = true; console.error(e); }
  ok(!threw, "5 buildPrompt accepts tool history");
  ok(up.messages.every(m => m.role !== "tool"), "5 no role:tool left");
  ok(up.messages[2].content.includes("<<<TOOL_CALL>>>") && up.messages[2].content.includes("read_file"), "5 assistant call re-rendered as marker block");
  ok(up.messages[3].role === "user" && up.messages[3].content.includes("file body: hello"), "5 tool result became user text");
  ok(prompt.includes("file body: hello"), "5 prompt carries result");
  // second round reply is plain text after the tool result
  const res = await withToolEmulation({ model: "auto", stream: true, tools, messages: history }, fakeChat({ stream: true, reply: "总结：hello" }));
  const raw = await res.text();
  ok(raw.includes("总结：hello"), "5 second round text");
}

// 6. parallel calls in one reply
{
  const reply = '<<<TOOL_CALL>>>{"name":"read_file","arguments":{"path":"a"}}<<<END_TOOL_CALL>>>\n<<<TOOL_CALL>>>{"name":"run_cmd","arguments":{"cmd":"dir"}}<<<END_TOOL_CALL>>>';
  const res = await withToolEmulation({ model: "auto", stream: false, tools, messages: [{ role: "user", content: "go" }] }, fakeChat({ stream: false, reply }));
  const json = await res.json();
  ok(json.choices[0].message.tool_calls.length === 2, "6 two calls");
  ok(json.choices[0].message.tool_calls[1].function.name === "run_cmd", "6 second call name");
  ok(json.choices[0].message.content === null, "6 empty content is null");
}

// 7. stream error frame is passed through, not turned into a fake success
{
  const rawSse = `data: ${JSON.stringify({ error: { type: "upstream_error", message: "库库对话流失败或中断，请重试" } })}\n\ndata: [DONE]\n\n`;
  const res = await withToolEmulation({ model: "auto", stream: true, tools, messages: [{ role: "user", content: "x" }] }, fakeChat({ stream: true, rawSse }));
  const raw = await res.text();
  ok(raw.includes("upstream_error") && !raw.includes("finish_reason\":\"stop"), "7 error frame preserved, no fake stop");
}

// 8. no tools: body and response untouched
{
  const body = { model: "auto", stream: false, messages: [{ role: "user", content: "hi" }] };
  const { body: up, hadTools } = emulateBody(body);
  ok(hadTools === false && up === body, "8 body identity");
  const res = await withToolEmulation(body, fakeChat({ stream: false, reply: "hello" }));
  const json = await res.json();
  ok(json.choices[0].message.content === "hello" && !json.choices[0].message.tool_calls, "8 pass-through");
}

// 9. malformed block stays text
{
  const r = parseToolCalls("a <<<TOOL_CALL>>> not json <<<END_TOOL_CALL>>> b");
  ok(r.calls.length === 0 && r.text.includes("not json"), "9 invalid json left as text");
  const f = parseToolCalls("<<<TOOL_CALL>>>\n```json\n{\"name\":\"x\",\"arguments\":\"{\\\"k\\\":1}\"}\n```\n<<<END_TOOL_CALL>>>");
  ok(f.calls.length === 1 && f.calls[0].name === "x" && JSON.parse(f.calls[0].arguments).k === 1, "9 fenced json + stringified args");
}

// 10. flatten keeps plain messages intact
{
  const out = flattenToolHistory([{ role: "system", content: "s" }, { role: "user", content: "u" }, { role: "assistant", content: "a" }]);
  ok(out.length === 3 && out[2].content === "a", "10 plain history untouched");
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
