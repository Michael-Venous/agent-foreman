import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { join } from "node:path";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import { blocks, openNeeds } from "@t3tools/shared/goalNeeds";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { GoalStore } from "./GoalStore.ts";
import { layerPushRoutes } from "./NodeGraphHttp.ts";
import { asks, GRACE_MS, makePush, type PushMessage } from "./PushNotifications.ts";
import { encrypt, readTarget, vapidHeader, vapidKeys } from "./webPush.ts";

const browser = (name: string, host = "fcm.googleapis.com") => {
  const ecdh = createECDH("prime256v1");
  return {
    endpoint: `https://${host}/send/${name}`,
    keys: {
      p256dh: ecdh.generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
};

let dir: string;
let store: GoalStore;
let now: number;
let answers: Map<string, number>;
let sent: Array<{ readonly to: string } & PushMessage>;
let push: ReturnType<typeof makePush>;
let goalId: string;
let taskId: string;

const start = () =>
  makePush({
    publicKey: "key",
    store: store.push,
    goals: () => store.listGoals({ finished: 30 }),
    now: () => now,
    send: async (to, message) => {
      const name = to.endpoint.split("/").at(-1)!;
      const status = answers.get(name) ?? 201;
      if (status < 300) sent.push({ to: name, ...message });
      return status;
    },
  });
const ask = (more: Partial<Parameters<GoalStore["addItem"]>[0]> = {}) =>
  store.addItem({ goalId, taskId, kind: "question", text: "Which price fits?", ...more });
const after = async (ms: number) => {
  now += ms;
  return push.check();
};
/** Seen once, and then again when the wait is over. */
const pastGrace = async () => {
  await push.check();
  return after(GRACE_MS);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "push-"));
  store = new GoalStore(join(dir, "goals.sqlite"));
  now = 1_000_000;
  answers = new Map();
  sent = [];
  goalId = store.createGoal({ managerId: "m", title: "Shop", result: "Live" }).id;
  store.updateGoal(goalId, { status: "active" });
  taskId = store.createTask(goalId, { title: "Prices", brief: "Set them" }).id;
  store.updateTask(taskId, { status: "working" });
  push = start();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("what is sent", () => {
  it("sends a question once to each browser, after the wait", async () => {
    push.subscribe(browser("phone"));
    push.subscribe(browser("laptop"));
    const item = ask();
    await push.check();
    await after(GRACE_MS - 1);
    expect(sent).toEqual([]);
    await after(1);
    expect(sent.toSorted((a, b) => a.to.localeCompare(b.to))).toEqual([
      { to: "laptop", type: "ask", check: item.id },
      { to: "phone", type: "ask", check: item.id },
    ]);
    await after(GRACE_MS);
    // A restart remembers what it sent.
    push = start();
    await pastGrace();
    expect(sent).toHaveLength(2);
  });

  it("stays silent about a question that is gone within the wait", async () => {
    push.subscribe(browser("phone"));
    const item = ask();
    await push.check();
    now += GRACE_MS / 2;
    store.closeItem(item.id, "10");
    await push.check();
    await pastGrace();
    expect(sent).toEqual([]);
  });

  it("never sends previews, finished results, manager questions or a paused goal", async () => {
    push.subscribe(browser("phone"));
    ask({ kind: "look" });
    ask({ kind: "leftover" });
    ask({ forManager: true });
    const done = store.createGoal({ managerId: "m", title: "Reel", result: "Live" }).id;
    store.updateGoal(done, { status: "done", seen: false, finishedAt: now });
    const paused = store.createGoal({ managerId: "m", title: "Poster", result: "Up" }).id;
    store.addItem({ goalId: paused, taskId: null, kind: "question", text: "Which?" });
    store.updateGoal(paused, { status: "paused" });
    await pastGrace();
    expect(sent).toEqual([]);
  });

  it("does not repeat what already waited when the browser signed up", async () => {
    const item = ask();
    push.subscribe(browser("phone"));
    await pastGrace();
    store.closeItem(item.id, "10");
    await push.check();
    expect(sent).toEqual([]);
  });

  it("holds no title, text or project", async () => {
    push.subscribe(browser("phone"));
    ask();
    await pastGrace();
    expect(Object.keys(sent[0]!).toSorted()).toEqual(["check", "to", "type"]);
  });

  it("tells a task's second result apart from its first", async () => {
    push.subscribe(browser("phone"));
    store.updateTask(taskId, { status: "gate" });
    await pastGrace();
    store.updateTask(taskId, { status: "working" });
    await push.check();
    store.updateTask(taskId, { status: "gate" });
    await pastGrace();
    expect(sent.map((s) => [s.type, s.check])).toEqual([
      ["ask", taskId],
      ["close", taskId],
      ["ask", taskId],
    ]);
  });
});

describe("what is taken back", () => {
  it("closes a settled question once, but never on Safari", async () => {
    push.subscribe(browser("phone", "web.push.apple.com"));
    push.subscribe(browser("laptop"));
    const item = ask();
    await pastGrace();
    sent = [];
    store.closeItem(item.id, "10");
    await push.check();
    await push.check();
    expect(sent).toEqual([{ to: "laptop", type: "close", check: item.id }]);
  });

  it("closes the question of a deleted goal", async () => {
    push.subscribe(browser("phone"));
    ask();
    await pastGrace();
    store.deleteGoal(goalId);
    await push.check();
    expect(sent.map((s) => s.type)).toEqual(["ask", "close"]);
  });
});

describe("browsers that do not answer", () => {
  for (const status of [404, 410])
    it(`forgets one after ${status} and still reaches the others`, async () => {
      const gone = browser("gone");
      push.subscribe(gone);
      push.subscribe(browser("phone"));
      answers.set("gone", status);
      ask();
      expect(await pastGrace()).toEqual([]);
      expect(push.has(gone.endpoint)).toBe(false);
      expect(store.push.sent()).toHaveLength(1);
      expect(sent.map((s) => s.to)).toEqual(["phone"]);
    });

  it("tries again later when the service is down", async () => {
    push.subscribe(browser("phone"));
    answers.set("phone", 503);
    ask();
    expect(await pastGrace()).toHaveLength(1);
    answers.clear();
    expect(await after(30_000)).toEqual([]);
    expect(sent).toEqual([]);
    await after(30_000);
    expect(sent).toHaveLength(1);
  });

  it("only accepts the browsers' own push services", () => {
    const refused = (endpoint: string) => push.subscribe({ ...browser("x"), endpoint });
    expect(refused("http://fcm.googleapis.com/a")).toBe(false);
    expect(refused("https://127.0.0.1/a")).toBe(false);
    expect(refused("https://fcm.googleapis.com.evil.example/a")).toBe(false);
    expect(refused("https://fcm.googleapis.com:8443/a")).toBe(false);
    expect(push.subscribe({ ...browser("x"), keys: { p256dh: "AAAA", auth: "AAAA" } })).toBe(false);
    expect(push.subscribe(null)).toBe(false);
    expect(readTarget(browser("x", "updates.push.services.mozilla.com"))).not.toBeNull();
  });
});

it("agrees with the board on what holds work up", () => {
  ask();
  ask({ kind: "look", holdUntil: now });
  ask({ kind: "look" });
  store.updateTask(taskId, { status: "gate" });
  // As the browser gets it, over the wire.
  const board = JSON.parse(JSON.stringify(store.listGoals({ finished: 30 }))) as ReturnType<
    GoalStore["listGoals"]
  >;
  const onBoard = board.flatMap(openNeeds).filter(blocks);
  expect(onBoard).toHaveLength(3);
  expect([...asks(store.listGoals({ finished: 30 })).values()]).toEqual(onBoard.map((n) => n.key));
});

describe("the message itself", () => {
  it("encrypts as RFC 8291 says", () => {
    // All of these are printed in the RFC's appendix A.
    const b = (value: string) => Buffer.from(value, "base64url");
    const browserValues = [
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      "BTBZMqHH6r4Tts7J_aSIgg",
    ] as const;
    expect(
      encrypt(
        "When I grow up, I want to be a watermelon",
        {
          p256dh: browserValues[0],
          auth: browserValues[1],
        },
        {
          salt: b("DGv6ra1nlYgDCS1FRnbzlw"),
          secret: b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
        },
      ).toString("base64url"),
    ).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("signs for that push service only, and says nothing about the owner", () => {
    const keys = vapidKeys(randomBytes(32));
    const header = vapidHeader(keys, "https://fcm.googleapis.com/send/a", 0);
    const [, head, body, signature] = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=/.exec(header)!;
    expect(JSON.parse(Buffer.from(body!, "base64url").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 43_200,
      sub: "https://example.com",
    });
    const key = { key: createPublicKey(keys.privateKey), dsaEncoding: "ieee-p1363" } as const;
    expect(
      verify("sha256", Buffer.from(`${head}.${body}`), key, Buffer.from(signature!, "base64url")),
    ).toBe(true);
    expect(header.endsWith(`k=${keys.publicKey}`)).toBe(true);
  });
});

describe("the routes", () => {
  const call = async (scopes: readonly string[] | null, method: "GET" | "POST") => {
    const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth, {
      authenticateHttpRequest: () =>
        scopes
          ? Effect.succeed({ scopes } as never)
          : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError() as never),
    });
    const { handler, dispose } = HttpRouter.toWebHandler(
      layerPushRoutes.pipe(Layer.provideMerge(auth)) as never,
    ) as { handler: (request: Request) => Promise<Response>; dispose: () => Promise<void> };
    try {
      return await handler(
        new Request("http://localhost/api/foreman/push", {
          method,
          ...(method === "POST"
            ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "subscribe", subscription: browser("phone") }),
              }
            : {}),
        }),
      );
    } finally {
      await dispose();
    }
  };

  for (const method of ["GET", "POST"] as const)
    it(`refuses ${method} without the owner's session`, async () => {
      expect((await call(null, method)).status).toBe(401);
      const reader = await call([AuthOrchestrationReadScope], method);
      expect(await reader.json()).toEqual({ error: "Owner access required." });
      expect(reader.status).toBe(400);
      // The owner gets past it, to a service that isn't running here.
      const owner = await call([AuthOrchestrationOperateScope], method);
      expect(await owner.json()).toEqual({ error: "Notifications are not available." });
    });
});
