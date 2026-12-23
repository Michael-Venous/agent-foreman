import { createFileRoute } from "@tanstack/react-router";

import { SystemsPage } from "../components/foreman/Systems";

export const Route = createFileRoute("/_chat/systems")({
  component: SystemsPage,
});
