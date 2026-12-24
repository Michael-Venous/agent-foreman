import { ProviderDriverKind, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeConversationNotFoundError,
} from "./Adapters/ClaudeAdapterV2.ts";
import { nativeSessionLoadFailed } from "./ProviderTurnStartService.ts";

describe("nativeSessionLoadFailed for Claude resume recovery", () => {
  it("recognizes ClaudeConversationNotFoundError wrapped inside Cause and ProviderAdapterTurnStartError", () => {
    const inner = new ClaudeAgentSdkQueryRunnerError({
      method: "fromAsyncIterable",
      cause: new ClaudeConversationNotFoundError({
        cause: new Error("No conversation found with session ID: 0bb98bab-b5e8-4f07-aa5f-b02ed18fb8fd"),
      }),
    });
    const protocolErr = new ProviderAdapter.ProviderAdapterProtocolError({
      driver: ProviderDriverKind.make("claudeAgent"),
      detail: "Claude provider query ended before the turn could start.",
      cause: Cause.fail(inner),
    });
    const startErr = new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      providerThreadId: ProviderThreadId.make("pt-1"),
      runId: RunId.make("run-1"),
      cause: protocolErr,
    });

    expect(nativeSessionLoadFailed(startErr)).toBe(true);
    expect(nativeSessionLoadFailed(protocolErr)).toBe(true);
    expect(nativeSessionLoadFailed(inner)).toBe(true);
  });

  it("does not misclassify ordinary protocol errors as missing native sessions", () => {
    const ordinary = new ProviderAdapter.ProviderAdapterProtocolError({
      driver: ProviderDriverKind.make("claudeAgent"),
      detail: "Unexpected exit",
      cause: new Error("rate limit exceeded"),
    });
    expect(nativeSessionLoadFailed(ordinary)).toBe(false);
  });
});
