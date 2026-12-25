// SPDX-License-Identifier: AGPL-3.0-only
// Tool-call emulation for 库库 AI (kuku.baidu.com).
//
// The web backend only accepts plain text, and lib/chat.mjs refuses any request
// that carries OpenAI `tools` (or a history containing `tool_calls` / role
// "tool") with HTTP 400 "尚不支持原生工具调用". Agents always send tools, so
// without this layer every agent turn fails.
//
// REQUEST  : strip tools fields, rewrite tool history into plain text, prepend a
//            system instruction describing the tools + the JSON protocol.
// RESPONSE : parse <<<TOOL_CALL>>>...<<<END_TOOL_CALL>>> blocks out of the model
//            text and turn them back into real OpenAI tool_calls (whole or SSE).

const OPEN = "<<<TOOL_CALL>>>";
const CLOSE = "<<<END_TOOL_CALL>>>";

// The instruction prepended as a system message. Lists every tool with its JSON
// schema and the exact output protocol.
export function toolSystemPrompt(tools) {
  const defs = tools.map((t) => {
    const fn = t?.function || t;
    return {
      name: fn?.name,
      description: fn?.description || "",
      parameters: fn?.parameters || { type: "object", properties: {} },
    };
  });
  return [
    "You can call the following tools. To call one, output ONLY a block of the form:",
    OPEN,
    '{"name": "<tool name>", "arguments": { ... }}',
    CLOSE,
    "You may put several such blocks to call several tools. After the closing marker, stop and wait for the tool results.",
    "If you do not need a tool, reply normally with no markers.",
    "",
    "Tools (JSON Schema):",
    JSON.stringify(defs),
  ].join("\n");
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("\n");
  }
  return "";
}

function callBlock(tc) {
  const fn = tc?.function ?? tc ?? {};
  let args = fn.arguments ?? {};
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { /* keep the raw string */ }
  }
  return `${OPEN}\n${JSON.stringify({ name: fn.name, arguments: args })}\n${CLOSE}`;
}

// Rewrite OpenAI tool history into plain user/assistant text that the Kuku
// backend accepts. An assistant tool call is written back in the same marker
// format the model is asked to produce, so it doubles as an in-context example.
export function flattenToolHistory(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "tool" || m.role === "function") {
      const label = m.name || m.tool_call_id || "";
      out.push({ role: "user", content: `[工具执行结果${label ? ` ${label}` : ""}]\n${textOf(m.content)}` });
      continue;
    }
    const { tool_calls, function_call, ...rest } = m;
    if (m.role === "assistant" && (tool_calls?.length || function_call)) {
      const calls = tool_calls?.length ? tool_calls : [{ function: function_call }];
      const blocks = calls.map(callBlock).join("\n");
      const text = textOf(m.content).trim();
      out.push({ ...rest, role: "assistant", content: text ? `${text}\n\n${blocks}` : blocks });
      continue;
    }
    out.push(rest);
  }
  return out;
}

// Strip tool fields and inject the protocol prompt. Returns { body, hadTools }.
// When there are no tools the original body is returned untouched.
export function emulateBody(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return { body, hadTools: false };
  const tools = Array.isArray(body.tools) ? body.tools
    : Array.isArray(body.functions) ? body.functions.map((f) => ({ type: "function", function: f }))
    : null;
  if (!tools || !tools.length) return { body, hadTools: false };

  const { tools: _tools, tool_choice: _choice, parallel_tool_calls: _parallel,
    functions: _functions, function_call: _functionCall, ...rest } = body;
  const messages = flattenToolHistory(body.messages);
  messages.unshift({ role: "system", content: toolSystemPrompt(tools) });
  return { body: { ...rest, messages }, hadTools: true };
}

// Parse the model's full text for tool-call blocks.
// Returns { text, calls: [{ name, arguments }] } where text is what remains.
// A block whose content is not valid JSON (or has no tool name) is kept as text.
export function parseToolCalls(text) {
  const calls = [];
  const src = typeof text === "string" ? text : "";
  let out = "", pos = 0, guard = 0;
  while (guard++ < 64) {
    const a = src.indexOf(OPEN, pos);
    if (a === -1) break;
    const b = src.indexOf(CLOSE, a + OPEN.length);
    if (b === -1) break;
    const inner = src.slice(a + OPEN.length, b).trim()
      .replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    let call = null;
    try {
      const obj = JSON.parse(inner);
      const name = obj.name || obj.tool || obj.function?.name;
      let args = obj.arguments ?? obj.args ?? obj.parameters ?? obj.function?.arguments ?? {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* keep string */ } }
      if (name) call = { name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
    } catch { /* not valid JSON inside the markers; leave it as ordinary text */ }
    if (call) { out += src.slice(pos, a); calls.push(call); }
    else out += src.slice(pos, b + CLOSE.length);
    pos = b + CLOSE.length;
  }
  out += src.slice(pos);
  return { text: out.trim(), calls };
}

// Non-streaming: turn a Chat Completions JSON reply into one with tool_calls.
export function rewriteWholeResponse(json) {
  const choice = json?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== "string") return json;
  const { text, calls } = parseToolCalls(content);
  if (!calls.length) return json;
  json.choices[0].message = {
    role: "assistant",
    content: text || null,
    tool_calls: calls.map((c, i) => ({
      id: "call_" + Math.random().toString(36).slice(2, 10) + i,
      type: "function",
      function: { name: c.name, arguments: c.arguments },
    })),
  };
  json.choices[0].finish_reason = "tool_calls";
  return json;
}

// Streaming: buffer the whole upstream SSE, then re-emit OpenAI chunks. Text is
// buffered because a tool call can only be recognised once the text is complete.
export async function rewriteStreamResponse(upstreamResp) {
  const raw = await upstreamResp.text();
  let fullText = "";
  let errorFrame = null;
  let id = "chatcmpl-emulated";
  let model = "";
  let created = Math.floor(Date.now() / 1000);
  let finishReason = "stop";

  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const data = t.slice(5).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      if (j.error) { errorFrame = j; continue; }
      id = j.id || id; model = j.model || model; created = j.created || created;
      const d = j.choices?.[0]?.delta;
      if (typeof d?.content === "string") fullText += d.content;
      if (j.choices?.[0]?.finish_reason) finishReason = j.choices[0].finish_reason;
    } catch { /* ignore keep-alive or malformed frame */ }
  }

  const enc = new TextEncoder();
  const chunks = [];
  const push = (obj) => chunks.push("data: " + JSON.stringify(obj) + "\n\n");
  const base = (delta, finish = null) => ({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const done = () => chunks.push("data: [DONE]\n\n");
  const respond = () => new Response(enc.encode(chunks.join("")), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  });

  if (errorFrame) { push(errorFrame); done(); return respond(); }

  const { text, calls } = parseToolCalls(fullText);
  if (!calls.length) {
    push(base({ role: "assistant", content: fullText }));
    push(base({}, finishReason));
    done();
    return respond();
  }

  push(base(text ? { role: "assistant", content: text } : { role: "assistant" }));
  calls.forEach((c, i) => {
    push(base({
      tool_calls: [{
        index: i,
        id: "call_" + Math.random().toString(36).slice(2, 10) + i,
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      }],
    }));
  });
  push(base({}, "tool_calls"));
  done();
  return respond();
}

// Wrap one chat call: emulate tools on the request, decode tool calls from the
// reply. `callChat(body)` is the plugin's own chatResponse.
export async function withToolEmulation(body, callChat) {
  const { body: upstreamBody, hadTools } = emulateBody(body);
  const res = await callChat(upstreamBody);
  if (!hadTools || !res?.ok) return res;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/event-stream")) return rewriteStreamResponse(res);
  let json;
  try { json = await res.clone().json(); } catch { return res; }
  const out = rewriteWholeResponse(json);
  if (!out?.choices?.[0]?.message?.tool_calls?.length) return res;
  return Response.json(out, { status: res.status });
}
