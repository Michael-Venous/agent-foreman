import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SystemsPage } from "./Systems";
import "~/index.css";

vi.mock("~/state/entities", () => ({ useVisibleThreadShells: () => [] }));
vi.mock("~/state/environments", () => ({ usePrimaryEnvironmentId: () => "env-1" }));
vi.mock("../sidebar/mainAppLocation", () => ({ useCloseAppModal: () => () => {} }));
vi.mock("./nodeGraphApi", () => ({
  pollJson: (url: string, _ms: number, receive: (v: unknown) => void) => {
    receive(
      url.endsWith("/resources")
        ? {
            devices: [
              {
                id: "colab",
                given: "“RainFlow optical checks” (Showcase)",
                notebook: { state: "closed", at: 10000 },
                holder: null,
                waiting: [],
              },
              { id: "4060", given: null, holder: null, waiting: [] },
              { id: "3080", given: "“Diagnostic”", personal: 123, holder: null, waiting: [] },
            ],
            remote: null,
            coverage: { colab: { percent: 2.5, count: 3, gap: 296.5, estimates: 0 } },
          }
        : { canManage: false, metrics: {} },
    );
    return () => {};
  },
  requestJson: vi.fn(),
}));

it("distinguishes a board grant without a job from an unassigned device and a personal hold", async () => {
  await using screen = await render(<SystemsPage />, { router: "/systems" });
  await expect.element(page.getByText("Notebook GPU slot")).toBeVisible();
  expect(document.body.innerText.match(/Unreserved/g)).toHaveLength(1);
  expect(document.body.innerText).toContain("Assigned · no job");
  expect(document.body.innerText).toContain("RainFlow optical checks");
  expect(document.body.innerText).toContain("Yours");
  expect(document.body.innerText).toContain("Runtime closed");
  expect(document.body.innerText).toContain("2.5% reserved");
});
