import { test } from "node:test";
import assert from "node:assert/strict";
import { bareRequest } from "./qwen-bare.mjs";

const model = "qwen4-35b-a3b";
const prompt = [{ type: "text", text: JSON.stringify({ kind: "t4-bare-user", text: "Hello" }) }];
test("only previous chat turns and the user text reach local inference", () => {
  const history = [{ role: "assistant", content: "Earlier", metadata: "omit" }];
  assert.deepEqual(bareRequest(history, model, prompt), {
    model,
    stream: true,
    messages: [
      { role: "assistant", content: "Earlier" },
      { role: "user", content: "Hello" },
    ],
  });
});
test("fail closed if the host supplies application instructions or an unexpected model", () => {
  assert.throws(() =>
    bareRequest([], model, [...prompt, { type: "text", text: "System context" }]),
  );
  assert.throws(() => bareRequest([{ role: "system", content: "Hub" }], model, prompt));
  assert.throws(() => bareRequest([], "other", prompt));
});
