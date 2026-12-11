import { createFileRoute } from "@tanstack/react-router";

import { NodeGraphPage } from "../components/foreman/NodeGraphPage";

export const Route = createFileRoute("/_chat/graph")({
  component: NodeGraphPage,
});
