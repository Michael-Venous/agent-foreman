import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import {
  ForemanNodeGraphStore,
  type NodeAnnotation,
  type NodeJunction,
} from "./NodeGraphStore.ts";

const storeByPath = new Map<string, ForemanNodeGraphStore>();

function getStore(stateDir: string): ForemanNodeGraphStore {
  const dbPath = join(stateDir, "foreman-node-graph.sqlite");
  let store = storeByPath.get(dbPath);
  if (!store) {
    store = new ForemanNodeGraphStore(dbPath);
    storeByPath.set(dbPath, store);
  }
  return store;
}

const requireAuthenticatedSession = Effect.fn("foreman.nodeGraph.auth")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* serverAuth.authenticateHttpRequest(request);
});

const readJsonBody = Effect.fn("foreman.nodeGraph.body")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
});

function jsonOk(payload: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(payload, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function handleRoute<A>(
  run: (store: ForemanNodeGraphStore, body: Record<string, unknown>, url: URL) => A,
) {
  return Effect.gen(function* () {
    yield* requireAuthenticatedSession();
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://127.0.0.1");
    const body = request.method === "GET" ? {} : yield* readJsonBody();
    const store = getStore(config.stateDir);
    const result = run(store, body, url);
    return jsonOk(result);
  }).pipe(
    Effect.catch((error) => {
      const tag =
        error && typeof error === "object" && "_tag" in error
          ? String((error as { _tag?: unknown })._tag)
          : "";
      if (tag.includes("Credential") || tag.includes("Auth")) {
        return Effect.succeed(jsonOk({ error: "Unauthorized" }, 401));
      }
      const message = error instanceof Error ? error.message : String(error);
      return Effect.succeed(jsonOk({ error: message }, 400));
    }),
  );
}

export const layerForemanNodeGraphRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/api/foreman/node-graph",
    handleRoute((store, _body, url) => store.getSnapshot(url.searchParams.get("workspaceId"))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/nodes",
    handleRoute((store, body) =>
      store.addNode(String(body.nodeId ?? ""), {
        workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
        x: typeof body.x === "number" ? body.x : null,
        y: typeof body.y === "number" ? body.y : null,
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/nodes/remove",
    handleRoute((store, body) =>
      store.removeNodes(
        Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [],
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/layout",
    handleRoute((store, body) =>
      store.setLayout(
        (body.positions as Record<string, { x: number; y: number }>) ?? {},
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/edges",
    handleRoute((store, body) =>
      store.connectEdge(String(body.owner ?? ""), String(body.child ?? ""), {
        workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
        via: typeof body.via === "string" ? body.via : null,
        createdBy: typeof body.createdBy === "string" ? body.createdBy : "user",
      }),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/edges/remove",
    handleRoute((store, body) =>
      store.disconnectEdge(
        String(body.child ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/junctions",
    handleRoute((store, body) =>
      store.upsertJunction(
        body.junction as NodeJunction,
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/junctions/delete",
    handleRoute((store, body) =>
      store.deleteJunction(
        String(body.id ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/annotations",
    handleRoute((store, body) =>
      store.upsertAnnotation(
        body.annotation as NodeAnnotation,
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/annotations/delete",
    handleRoute((store, body) =>
      store.deleteAnnotation(
        String(body.id ?? ""),
        typeof body.workspaceId === "string" ? body.workspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces",
    handleRoute((store, body) =>
      store.createWorkspace(
        String(body.name ?? ""),
        typeof body.cloneFromWorkspaceId === "string" ? body.cloneFromWorkspaceId : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces/activate",
    handleRoute((store, body) => store.activateWorkspace(String(body.id ?? ""))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces/rename",
    handleRoute((store, body) => store.renameWorkspace(String(body.id ?? ""), String(body.name ?? ""))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/workspaces/delete",
    handleRoute((store, body) => store.deleteWorkspace(String(body.id ?? ""))),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/freeze",
    handleRoute((store, body) =>
      store.setFrozen(
        String(body.nodeId ?? ""),
        Boolean(body.frozen),
        typeof body.reason === "string" ? body.reason : null,
      ),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/link",
    handleRoute((store, body) =>
      store.linkLegacyNode(String(body.nodeId ?? ""), String(body.threadId ?? "")),
    ),
  ),
  HttpRouter.add(
    "POST",
    "/api/foreman/node-graph/import-hapi",
    handleRoute((store, body) => {
      const result = store.importFromHapiDb(
        typeof body.hapiDbPath === "string" ? body.hapiDbPath : undefined,
      );
      return { result, snapshot: store.getSnapshot() };
    }),
  ),
);
