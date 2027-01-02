import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SystemsPage } from "./Systems";
import "~/index.css";

const mocks = vi.hoisted(() => ({
  resources: null as unknown,
  systems: null as unknown,
  requestJson: vi.fn(),
}));

vi.mock("~/state/entities", () => ({ useVisibleThreadShells: () => [] }));
vi.mock("~/state/environments", () => ({ usePrimaryEnvironmentId: () => "env-1" }));
vi.mock("../sidebar/mainAppLocation", () => ({ useCloseAppModal: () => () => {} }));
vi.mock("./nodeGraphApi", () => ({
  pollJson: (url: string, _ms: number, receive: (v: unknown) => void) => {
    receive(url.endsWith("/resources") ? mocks.resources : mocks.systems);
    return () => {};
  },
  requestJson: (...args: unknown[]) => mocks.requestJson(...args),
}));

afterEach(() => {
  mocks.requestJson.mockReset();
});

it("distinguishes a board grant without a job from an unassigned device and a personal hold", async () => {
  mocks.resources = {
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
  };
  mocks.systems = { canManage: false, metrics: {} };

  await using screen = await render(<SystemsPage />, { router: "/systems" });
  await expect.element(page.getByText("Notebook GPU slot")).toBeVisible();
  expect(document.body.innerText.match(/Unreserved/g)).toHaveLength(1);
  expect(document.body.innerText).toContain("Assigned · no job");
  expect(document.body.innerText).toContain("RainFlow optical checks");
  expect(document.body.innerText).toContain("Yours");
  expect(document.body.innerText).toContain("Runtime closed");
  expect(document.body.innerText).toContain("2.5% reserved");
});

it("renders separate GPU and VRAM meters accurately, fleet summary counts, and singular job count", async () => {
  const eta = Date.now() + 10 * 60_000;
  mocks.resources = {
    at: Date.now(),
    devices: [
      {
        id: "3090",
        utilization: 0,
        temperature: 53,
        used: 2662,
        total: 24576,
        given: "“Bake and render the nebula film” (Design the nebula film)",
        holder: {
          lease: "lease-1",
          contact: "t-1",
          session: "Design the nebula film",
          task: "Resolve Step R6a: blind-review polish pass and 4K inspection stills",
          eta,
          borrowed: false,
        },
        waiting: [],
      },
      {
        id: "4060",
        utilization: 0,
        temperature: 51,
        used: 102,
        total: 16384,
        given: "“Venous 3D • Topic 01 automotive comparisons (Films 02 & 03)” (Venous 3D)",
        holder: null,
        waiting: [],
      },
      {
        id: "3080",
        given: "“Venous 3D • Topic 01 automotive comparisons (Films 02 & 03)” (Venous 3D)",
        holder: null,
        waiting: [],
      },
      { id: "7600", given: null, holder: null, waiting: [] },
      { id: "5060", given: null, holder: null, waiting: [] },
      { id: "mac", given: null, holder: null, waiting: [] },
      { id: "laptop", given: null, holder: null, waiting: [] },
      { id: "colab", given: null, notebook: null, holder: null, waiting: [] },
    ],
    remote: null,
    coverage: {
      "3090": { percent: 61.7, count: 29, gap: 81.4, estimates: 1 },
      "4060": { percent: 62, count: 26, gap: 55.2, estimates: 0 },
      "3080": { percent: 35.8, count: 27, gap: 69.7, estimates: 1 },
      "7600": { percent: 34.6, count: 20, gap: 103.5, estimates: 0 },
      "5060": { percent: 72.6, count: 15, gap: 27.5, estimates: 0 },
      mac: { percent: 17.2, count: 33, gap: 121.4, estimates: 0 },
      laptop: { percent: 4.3, count: 11, gap: 157.3, estimates: 0 },
      colab: { percent: 40.4, count: 1, gap: 214.4, estimates: 0 },
    },
  };
  mocks.systems = {
    canManage: true,
    metrics: {
      main: { cpu: 43, ram: 30720, capacity: 63590 },
      render: {
        cpu: 1,
        ram: 2458,
        capacity: 47923,
        cards: { "3080": { utilization: 0, temperature: 36, used: 0, total: 12288 } },
      },
      worker: {
        cpu: 1,
        ram: 2458,
        capacity: 30925,
        cards: { "5060": { utilization: 0, temperature: 33, used: 102, total: 16282 } },
      },
      mac: { cpu: 1, ram: 7066, capacity: 16384, gpu: 0 },
      laptop: { cpu: 11, ram: 7168, capacity: 16077, gpu: 0 },
    },
  };

  await using screen = await render(<SystemsPage />, { router: "/systems" });
  await expect.element(page.getByText("3090 Ti")).toBeVisible();

  const gpuBar = page.getByRole("progressbar", { name: "3090 Ti GPU utilization" });
  const vramBar = page.getByRole("progressbar", { name: "3090 Ti VRAM usage" });
  await expect.element(gpuBar).toHaveAttribute("aria-valuenow", "0");
  await expect.element(vramBar).toHaveAttribute("aria-valuenow", "11");

  await expect.element(page.getByText("1 active")).toBeVisible();
  await expect.element(page.getByText("2 assigned")).toBeVisible();
  await expect.element(page.getByText("5 free")).toBeVisible();
  expect(document.body.innerText).toContain("· 1 job ·");
  expect(document.body.innerText).not.toContain("· 1 jobs");
  await expect.element(page.getByRole("button", { name: "Reserve 3090 Ti" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Request stop on 3090 Ti" })).toBeVisible();
});
