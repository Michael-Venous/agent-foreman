#!/usr/bin/env node
// A text-only ACP endpoint for Agent Foreman. Never load cwd files, tools, or application prompts.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const catalog = [
  ["qwen4-35b-a3b", "Qwen 4 35B"],
  ["qwen4-35b-a3b-kv8", "Qwen 4 35B · KV8"],
  ["qwen4-35b-a3b-uncensored", "Qwen 4 35B · Uncensored"],
].map(([modelId, name]) => ({ modelId, name }));
const sessions = new Map();
const root = join(homedir(), ".local/state/agent-foreman/userdata/qwen-bare");
function file(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid session.");
  return join(root, id + ".json");
}

export function bareRequest(history, model, prompt) {
  if (!catalog.some((m) => m.modelId === model)) throw Error("Unknown Qwen model.");
  if (prompt.length !== 1 || prompt[0].type !== "text")
    throw Error("Bare Qwen requires one text message.");
  // Only the bare adapter emits this envelope. Fail closed with older Agent Foreman builds.
  const input = JSON.parse(prompt[0].text);
  if (input.kind !== "t4-bare-user" || typeof input.text !== "string" || !input.text.trim())
    throw Error("Expected bare user input.");
  const messages = history.map(({ role, content }) => {
    if (!["user", "assistant"].includes(role) || typeof content !== "string")
      throw Error("Invalid chat history.");
    return { role, content };
  });
  messages.push({ role: "user", content: input.text });
  return { model, messages, stream: true };
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}
function configuration(session) {
  return { models: { currentModelId: session.model, availableModels: catalog } };
}
async function handle(method, p) {
  if (method === "initialize")
    return {
      protocolVersion: 1,
      agentInfo: { name: "qwen-bare", version: "1.0.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, delete: {} } },
      authMethods: [],
    };
  if (method === "session/new") {
    const sessionId = randomUUID();
    const state = { model: catalog[0].modelId, history: [] };
    sessions.set(sessionId, state);
    return { sessionId, ...configuration(state) };
  }
  const id = p.sessionId;
  if (method === "session/delete") {
    sessions.get(id)?.abort?.abort();
    sessions.delete(id);
    rmSync(file(id), { force: true });
    return {};
  }
  if (method === "session/load" || method === "session/resume") {
    if (!sessions.has(id)) sessions.set(id, JSON.parse(readFileSync(file(id), "utf8")));
    return configuration(sessions.get(id));
  }
  const state = sessions.get(id);
  if (!state) throw Error("Unknown session.");
  if (method === "session/cancel") {
    state.abort?.abort();
    return {};
  }
  if (method === "session/set_model") {
    if (!catalog.some((m) => m.modelId === p.modelId)) throw Error("Unknown Qwen model.");
    state.model = p.modelId;
    return {};
  }
  if (method === "session/close") {
    state.abort?.abort();
    sessions.delete(id);
    return {};
  }
  if (method !== "session/prompt") throw Error("Unsupported method.");
  if (state.abort) throw Error("Already generating.");
  const body = bareRequest(state.history, state.model, p.prompt);
  const controller = new AbortController();
  state.abort = controller;
  try {
    const res = await fetch("http://127.0.0.1:8100/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: "error",
    }).catch(() => {
      throw Error("Local Qwen is offline. Start the Qwen server on the main PC.");
    });
    if (!res.ok || !res.body) throw Error("Local Qwen returned HTTP " + res.status);
    let text = "",
      buffer = "",
      finished = false;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const value = line.slice(5).trim();
        if (value === "[DONE]") {
          finished = true;
          continue;
        }
        const choice = JSON.parse(value).choices?.[0];
        if (choice?.finish_reason) finished = true;
        const delta = choice?.delta?.content;
        if (!delta) continue;
        text += delta;
        send({
          method: "session/update",
          params: {
            sessionId: id,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: delta },
            },
          },
        });
      }
    }
    if (!finished || !text) throw Error("Local Qwen ended without a complete response.");
    const next = {
      model: body.model,
      history: [...body.messages, { role: "assistant", content: text }],
    };
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const temp = file(id) + "." + process.pid + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      renameSync(temp, file(id));
    } finally {
      rmSync(temp, { force: true });
    }
    state.history = next.history;
    return { stopReason: "end_turn" };
  } catch (e) {
    if (controller.signal.aborted) return { stopReason: "cancelled" };
    throw e;
  } finally {
    delete state.abort;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reader = createInterface({ input: process.stdin });
  reader.on("line", (line) => {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    handle(req.method, req.params ?? {}).then(
      (result) => {
        if (req.id != null) send({ id: req.id, result });
      },
      (error) => {
        if (req.id != null) send({ id: req.id, error: { code: -32603, message: error.message } });
      },
    );
  });
  reader.on("close", () => {
    for (const s of sessions.values()) s.abort?.abort();
  });
}
