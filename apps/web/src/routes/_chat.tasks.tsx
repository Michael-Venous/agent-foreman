import { createFileRoute } from "@tanstack/react-router";

import { TasksPage } from "../components/foreman/Goals";

export const Route = createFileRoute("/_chat/tasks")({
  component: TasksPage,
});
