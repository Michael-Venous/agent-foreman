import { expect, it, vi } from "vite-plus/test";

import { openMediaInNewTab, readMediaPng } from "./mediaContent";

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens a new tab synchronously before resolving an async URL and closes it on failure", async () => {
  const click = vi.fn();
  const append = vi.fn();
  const close = vi.fn();
  const replace = vi.fn();
  const createdLink = { href: "", rel: "", click };
  const fakeTab = {
    opener: {} as unknown,
    document: {
      body: { append },
      createElement: vi.fn(() => createdLink),
    },
    location: { replace },
    close,
  };
  const open = vi.fn(() => fakeTab);
  vi.stubGlobal("window", {
    open,
    location: { href: "https://app.test/thread/1", protocol: "https:" },
  });
  try {
    let openedBeforeResolve = false;
    await openMediaInNewTab(async () => {
      openedBeforeResolve = open.mock.calls.length === 1;
      return "/api/assets/signed-token";
    });
    expect(openedBeforeResolve).toBe(true);
    expect(fakeTab.opener).toBeNull();
    expect(createdLink.href).toBe("https://app.test/api/assets/signed-token");
    expect(createdLink.rel).toBe("noreferrer");
    expect(click).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();

    await expect(
      openMediaInNewTab(async () => {
        throw new Error("mint failed");
      }),
    ).rejects.toThrow("mint failed");
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("converts data URLs to blob URLs when opening in a new tab", async () => {
  const replace = vi.fn();
  const close = vi.fn();
  const fakeTab = { opener: {} as unknown, location: { replace }, close };
  const open = vi.fn(() => fakeTab);
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:inline-png");
  vi.stubGlobal("window", { open, location: { href: "https://app.test/", protocol: "https:" } });
  try {
    const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;
    await openMediaInNewTab(async () => src);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledWith("blob:inline-png");
    expect(close).not.toHaveBeenCalled();
  } finally {
    createObjectURL.mockRestore();
    vi.unstubAllGlobals();
  }
});
