#!/usr/bin/env node
"use strict";

const http = require("http");
const https = require("https");
const { Transform } = require("stream");
const { URL } = require("url");

const UPSTREAM = "https://api.deepseek.com/v1/chat/completions";
const PORT = Number(process.env.DEEPSEEK_PORT || 3000);

let _n = 0;
const uid = () => `${Date.now().toString(36)}${(++_n).toString(36)}`;
const ts = () => Math.floor(Date.now() / 1000);
const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---- model ----
const MODEL_MAP = {
  "gpt-5.4-nano": "deepseek-v4-flash", "gpt-5.4-mini": "deepseek-v4-pro",
  "gpt-5.4": "deepseek-v4-pro", "gpt-5.5": "deepseek-v4-pro",
  "claude-opus-4.6": "deepseek-v4-pro", "claude-opus-4.7": "deepseek-v4-pro",
  "gemini-3.1-pro": "deepseek-v4-pro",
};
function normModel(m) {
  if (!m) return "deepseek-v4-pro";
  const lo = m.toLowerCase();
  for (const [k, v] of Object.entries(MODEL_MAP)) if (lo.includes(k)) return v;
  return m;
}

// ---- text extraction ----
function contentToStr(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter(x => x.type === "text" || x.type === "input_text").map(x => x.text || "").join("");
  return String(c ?? "");
}
// ---- Responses -> Chat request ----
function responsesToChatRequest(body) {
  const out = { model: normModel(body.model), messages: [] };
  if (body.instructions) out.messages.push({ role: "system", content: body.instructions });

  const inputs = Array.isArray(body.input) ? body.input : [{ role: "user", content: body.input ?? "" }];
  let pending = null;
  const validIds = new Set();

  const flush = () => {
    if (!pending) return;
    if (pending.tcs.length || pending.content) {
      const m = { role: "assistant" };
      if (pending.content) m.content = pending.content;
      if (pending.tcs.length) m.tool_calls = pending.tcs;
      out.messages.push(m);
    }
    pending = null;
  };

  for (const item of inputs) {
    if (!item || typeof item !== "object") continue;

    if (item.type === "function_call") {
      if (!pending) pending = { content: null, tcs: [] };
      const id = item.call_id || item.id || `call_${uid()}`;
      validIds.add(id);
      pending.tcs.push({ id, type: "function", function: { name: item.name || "", arguments: item.arguments || "" } });
      continue;
    }

    if (item.type === "function_call_output") {
      flush();
      const id = item.call_id || item.id;
      if (id && validIds.has(id)) out.messages.push({ role: "tool", tool_call_id: id, content: item.output ?? "" });
      continue;
    }

    if (!item.role) continue;
    flush();

    const role = (item.role === "developer" || item.role === "system") ? "system" : item.role;
    let content = contentToStr(item.content);
    if (content) content = content.replace(/<thought>[\s\S]*?<\/thought>/g, "").trim();

    if (role === "assistant" && !content && !(Array.isArray(item.tool_calls) && item.tool_calls.length)) continue;

    const msg = { role };
    if (content) msg.content = content;

    if (Array.isArray(item.tool_calls) && item.tool_calls.length) {
      msg.tool_calls = item.tool_calls
        .filter(tc => tc && (tc.type === "function" || !tc.type || tc.type === "function_call"))
        .map(tc => {
          const id = tc.id || tc.call_id || tc.tool_call_id || `call_${uid()}`;
          validIds.add(id);
          return {
            id, type: "function",
            function: tc.function || { name: tc.name || "", arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments || {}) },
          };
        });
    }

    out.messages.push(msg);
  }
  flush();

  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (body.stop !== undefined) out.stop = body.stop;
  if (body.max_output_tokens !== undefined) out.max_tokens = body.max_output_tokens;
  if (body.stream !== undefined) out.stream = body.stream;
  if (body.presence_penalty !== undefined) out.presence_penalty = body.presence_penalty;
  if (body.frequency_penalty !== undefined) out.frequency_penalty = body.frequency_penalty;

  if (body.tools?.length) {
    out.tools = body.tools
      .filter(t => t.type === "function")
      .map(t => ({ type: "function", function: { name: t.name || t.function?.name, description: t.description ?? t.function?.description ?? "", parameters: t.parameters ?? t.function?.parameters ?? {}, strict: t.strict ?? t.function?.strict } }));
  }
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    out.tool_choice = typeof tc === "string" ? tc : tc?.type === "function" ? { type: "function", function: { name: tc.name || tc.function?.name } } : tc;
  }
  const fmt = body.text?.format;
  if (fmt?.type === "json_schema" && fmt.json_schema) {
    out.response_format = { type: "json_schema", json_schema: { name: fmt.json_schema.name || "json_response", description: fmt.json_schema.description, schema: fmt.json_schema.schema || fmt.json_schema, strict: fmt.json_schema.strict ?? false } };
  } else if (fmt?.type === "json_object") {
    out.response_format = { type: "json_object" };
  }
  out.thinking = { type: "disabled" };
  return out;
}
// ---- shared response base ----
function buildResponseBase(requestBody, overrides = {}) {
  return {
    id: overrides.id,
    object: "response",
    created_at: overrides.created_at ?? ts(),
    status: overrides.status ?? "completed",
    stop_reason: overrides.stop_reason ?? "end_turn",
    instructions: requestBody.instructions ?? null,
    max_output_tokens: requestBody.max_output_tokens ?? null,
    model: overrides.model ?? requestBody.model ?? null,
    output: overrides.output ?? [],
    output_text: overrides.output_text ?? "",
    parallel_tool_calls: requestBody.parallel_tool_calls ?? true,
    previous_response_id: requestBody.previous_response_id ?? null,
    reasoning: { effort: requestBody.reasoning?.effort ?? null, summary: null },
    store: requestBody.store ?? true,
    temperature: requestBody.temperature ?? null,
    text: requestBody.text ?? null,
    tool_choice: requestBody.tool_choice ?? null,
    tools: requestBody.tools || [],
    top_p: requestBody.top_p ?? null,
    truncation: requestBody.truncation ?? null,
    usage: overrides.usage ?? null,
    user: requestBody.user ?? null,
    metadata: requestBody.metadata || {},
  };
}

function buildUsage(u) {
  if (!u) return null;
  return {
    input_tokens: u.prompt_tokens ?? 0,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: u.completion_tokens ?? 0,
    output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: u.total_tokens ?? 0,
  };
}

// ---- Chat -> Responses (non-streaming) ----
const FINISH_MAP = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_calls" };

function chatToResponsesResponse(r, requestBody) {
  const choice = r.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const output = [];

  for (const tc of msg.tool_calls ?? []) {
    output.push({ id: tc.id, type: "function_call", status: "completed", call_id: tc.id, name: tc.function?.name || "", arguments: tc.function?.arguments || "" });
  }
  const txt = msg.content || "";
  if (txt || !output.length) output.push({ id: `msg_${uid()}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: txt, annotations: [] }] });

  return buildResponseBase(requestBody, {
    id: r.id ?? `resp_${uid()}`,
    model: r.model ?? requestBody.model,
    output, output_text: txt,
    stop_reason: FINISH_MAP[choice.finish_reason] ?? "end_turn",
    usage: buildUsage(r.usage),
  });
}
// ---- SSE stream transform ----
function createSSETransform(requestBody, respId, model) {
  let sent = false, txtIdx = -1, txtId = null, txtAcc = "", nxt = 0;
  const tcs = new Map();
  let usage = null, buf = "";

  return new Transform({
    transform(chunk, _enc, cb) {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const l of lines) { const o = parse(l); if (o) this.push(o); }
      cb();
    },
    flush(cb) {
      if (buf.trim()) { const o = parse(buf); if (o) this.push(o); }
      const out = [];
      for (const [, v] of tcs) out[v.oi] = { id: v.id, type: "function_call", status: "completed", call_id: v.id, name: v.nm, arguments: v.ab };
      this.push(sse({ type: "response.completed", response: buildResponseBase(requestBody, { id: respId, model, status: "completed", output: out.filter(Boolean), output_text: txtAcc, usage: buildUsage(usage) }) }) + "data: [DONE]\n\n");
      cb();
    },
  });

  function parse(line) {
    if (!line.startsWith("data: ")) return null;
    const raw = line.slice(6).trim();
    if (raw === "[DONE]") return null;
    let c; try { c = JSON.parse(raw); } catch { return null; }
    if (c.usage) usage = c.usage;

    const d = c.choices?.[0]?.delta ?? {};
    const fin = c.choices?.[0]?.finish_reason;
    const parts = [];

    if (!sent) {
      sent = true;
      const b = buildResponseBase(requestBody, { id: respId, model, status: "in_progress", output: [], usage: null });
      parts.push(sse({ type: "response.created", response: b }), sse({ type: "response.in_progress", response: b }));
    }

    const cd = (d.reasoning_content || "") + (d.content || "");
    if (cd) {
      if (txtIdx === -1) {
        txtIdx = nxt++; txtId = `msg_${uid()}`;
        parts.push(
          sse({ type: "response.output_item.added", output_index: txtIdx, item: { id: txtId, type: "message", role: "assistant", status: "in_progress", content: [] } }),
          sse({ type: "response.content_part.added", output_index: txtIdx, item_id: txtId, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
        );
      }
      txtAcc += cd;
      parts.push(sse({ type: "response.output_text.delta", output_index: txtIdx, item_id: txtId, content_index: 0, delta: cd }));
    }

    for (const tc of d.tool_calls ?? []) {
      const k = String(tc.index);
      if (tc.id) {
        if (txtIdx !== -1) {
          const dc = [{ type: "output_text", text: txtAcc, annotations: [] }];
          parts.push(
            sse({ type: "response.output_text.done", output_index: txtIdx, item_id: txtId, content_index: 0, text: txtAcc }),
            sse({ type: "response.content_part.done", output_index: txtIdx, item_id: txtId, content_index: 0, part: { type: "output_text", text: txtAcc, annotations: [] } }),
            sse({ type: "response.output_item.done", output_index: txtIdx, item: { id: txtId, type: "message", role: "assistant", content: dc } }),
          );
          txtAcc = ""; txtIdx = -1; txtId = null;
        }
        const oi = nxt++, nm = tc.function?.name ?? "";
        tcs.set(k, { id: tc.id, nm, ab: "", oi });
        parts.push(sse({ type: "response.output_item.added", output_index: oi, item: { id: tc.id, type: "function_call", status: "in_progress", call_id: tc.id, name: nm, arguments: "" } }));
      }
      if (tc.function?.arguments) {
        const s = tcs.get(k);
        if (s) { s.ab += tc.function.arguments; parts.push(sse({ type: "response.function_call_arguments.delta", output_index: s.oi, item_id: s.id, call_id: s.id, delta: tc.function.arguments })); }
      }
    }

    if (fin) {
      if (txtIdx !== -1) {
        const dc = [{ type: "output_text", text: txtAcc, annotations: [] }];
        parts.push(
          sse({ type: "response.output_text.done", output_index: txtIdx, item_id: txtId, content_index: 0, text: txtAcc }),
          sse({ type: "response.content_part.done", output_index: txtIdx, item_id: txtId, content_index: 0, part: { type: "output_text", text: txtAcc, annotations: [] } }),
          sse({ type: "response.output_item.done", output_index: txtIdx, item: { id: txtId, type: "message", role: "assistant", content: dc } }),
        );
        txtAcc = ""; txtIdx = -1; txtId = null;
      }
      for (const [, v] of tcs) {
        parts.push(
          sse({ type: "response.function_call_arguments.done", output_index: v.oi, item_id: v.id, call_id: v.id, name: v.nm, arguments: v.ab }),
          sse({ type: "response.output_item.done", output_index: v.oi, item: { id: v.id, type: "function_call", status: "completed", call_id: v.id, name: v.nm, arguments: v.ab } }),
        );
      }
      tcs.clear();
    }
    return parts.length ? parts.join("") : null;
  }
}
// ---- upstream ----
function callUpstream(payload, isStream, apiKey) {
  return new Promise((resolve, reject) => {
    const u = new URL(UPSTREAM);
    const body = JSON.stringify(payload);
    const r = https.request({
      method: "POST", hostname: u.hostname, path: u.pathname + u.search,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Authorization: apiKey },
      timeout: 180000,
    }, res => {
      if (res.statusCode !== 200) {
        let b = ""; res.on("data", d => b += d); res.on("end", () => { let e; try { e = JSON.parse(b); } catch { e = { error: { message: b } }; } reject({ response: { status: res.statusCode, data: e } }); });
        return;
      }
      if (isStream) return resolve({ status: 200, stream: res });
      let b = ""; res.on("data", d => b += d); res.on("end", () => { try { resolve({ status: 200, data: JSON.parse(b) }); } catch { reject(new Error("Invalid upstream response")); } });
    });
    r.on("timeout", () => { r.destroy(); reject(new Error("Request timeout")); });
    r.on("error", reject);
    r.write(body); r.end();
  });
}

// ---- JSON body parser ----
function parseJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function jsonRes(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// ---- server ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // Health
  if (req.method === "GET" && url.pathname === "/health") {
    jsonRes(res, 200, { status: "ok" });
    return;
  }

  // Auth
  const apiKey = req.headers.authorization;
  if (!apiKey) { jsonRes(res, 401, { error: { message: "Missing API key.", type: "configuration_error" } }); return; }

  try {
    // Only POST supported
    if (req.method !== "POST") { jsonRes(res, 405, { error: { message: "Method not allowed" } }); return; }

    const body = await parseJson(req);

    // ---- /v1/chat/completions (passthrough) ----
    if (url.pathname === "/v1/chat/completions") {
      if (!body.model) { jsonRes(res, 400, { error: { message: "model is required.", type: "invalid_request_error" } }); return; }
      body.model = normModel(body.model);

      try {
        const up = await callUpstream(body, !!body.stream, apiKey);
        if (body.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive" });
          up.stream.pipe(res);
          res.on("close", () => { if (!up.stream.destroyed) up.stream.destroy(); });
          return;
        }
        jsonRes(res, 200, up.data);
      } catch (e) {
        jsonRes(res, e.response?.status || 500, e.response?.data || { error: { message: e.message || "Request failed", type: "upstream_error" } });
      }
      return;
    }

    // ---- /v1/responses ----
    if (url.pathname === "/v1/responses") {
      const cp = responsesToChatRequest(body);
      if (!cp.model) { jsonRes(res, 400, { error: { message: "model is required.", type: "invalid_request_error" } }); return; }
      if (!cp.messages.length) { jsonRes(res, 400, { error: { message: "input is required.", type: "invalid_request_error" } }); return; }

      log("REQ", { model: cp.model, stream: !!cp.stream, tools: cp.tools?.length ?? 0 });

      try {
        let up;
        try { up = await callUpstream(cp, !!cp.stream, apiKey); }
        catch (e) { log("ERR upstream", e.message); jsonRes(res, e.response?.status || 502, e.response?.data || { error: { message: `Upstream error: ${e.message}`, type: "upstream_error" } }); return; }

        if (up.status !== 200) { log("ERR", up.status); jsonRes(res, up.status, up.data); return; }

        if (cp.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "x-accel-buffering": "no", "Connection": "keep-alive" });
          const xf = createSSETransform(body, `resp_${uid()}`, cp.model);
          up.stream.pipe(xf).pipe(res);
          up.stream.on("error", e => { log("STREAM ERR", e.message); if (!res.writableEnded) res.end(); });
          res.on("close", () => { if (!up.stream.destroyed) up.stream.destroy(); });
          return;
        }

        const resp = chatToResponsesResponse(up.data, body);
        log("RES", { id: resp.id, stop_reason: resp.stop_reason });
        jsonRes(res, 200, resp);
      } catch (err) {
        log("ERR", err.message);
        jsonRes(res, 500, { error: { message: err.message || "Internal error", type: "upstream_error" } });
      }
      return;
    }

    jsonRes(res, 404, { error: { message: "Not found" } });
  } catch (err) {
    log("ERR", err.message);
    jsonRes(res, 500, { error: { message: err.message || "Internal error", type: "upstream_error" } });
  }
});

server.listen(PORT, () => log(`ready http://localhost:${PORT}  -> ${UPSTREAM}`));
