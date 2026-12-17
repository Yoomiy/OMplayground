import { afterEach, expect, it, vi } from "vitest";
import { lazyImportWithRetry } from "./lazyImport";

const failure = new TypeError("Failed to fetch dynamically imported module: /assets/play-old.js");
const load = () => Promise.reject(failure);

function browser(src = "/assets/index-new.js") {
  const reload = vi.fn();
  const confirm = vi.fn(() => true);
  const sessionStorage = { getItem: vi.fn(), setItem: vi.fn() };
  const fetch = vi.fn(async () => new Response("<html/>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  }));
  vi.stubGlobal("window", { location: { reload, href: "/play" }, confirm, sessionStorage, setTimeout });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("document", { querySelector: () => ({ src: "/assets/index-old.js" }) });
  vi.stubGlobal("DOMParser", class {
    parseFromString() {
      return { querySelector: () => ({ getAttribute: () => src }) };
    }
  });
  return { reload, confirm, sessionStorage, fetch };
}

afterEach(() => { vi.unstubAllGlobals(); });

it("retries transient imports before checking the deployment", async () => {
  const { fetch } = browser();
  const loader = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue("ok");
  expect(await lazyImportWithRetry(loader)).toBe("ok");
  await expect(lazyImportWithRetry(() => Promise.reject(new Error("render failed")), 0)).rejects.toThrow("render failed");
  expect(fetch).not.toHaveBeenCalled();
});

it("shares a build check and guards against reloading into the same target again", async () => {
  const { reload, sessionStorage, fetch } = browser();
  await Promise.allSettled([lazyImportWithRetry(load, 0), lazyImportWithRetry(load, 0)]);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/", expect.objectContaining({ cache: "no-store" }));
  expect(sessionStorage.setItem).toHaveBeenCalledWith("playground:chunk-reload:index-new.js", "1");
  sessionStorage.getItem.mockReturnValue("1");
  await expect(lazyImportWithRetry(load, 0)).rejects.toBe(failure);
  expect(reload).toHaveBeenCalledTimes(1);
});

it.each(["/assets/index-old.js", "https://other.example/assets/index-new.js", ""])(
  "does not prompt for an unchanged or invalid entry %s", async (src) => {
    const { confirm } = browser(src);
    await expect(lazyImportWithRetry(load, 0)).rejects.toBe(failure);
    expect(confirm).not.toHaveBeenCalled();
  },
);

it("preserves the original error on decline, blocked storage or network failure", async () => {
  const { confirm, sessionStorage, fetch, reload } = browser();
  confirm.mockReturnValueOnce(false);
  await expect(lazyImportWithRetry(load, 0)).rejects.toBe(failure);
  expect(sessionStorage.setItem).not.toHaveBeenCalled();
  sessionStorage.setItem.mockImplementationOnce(() => { throw new Error("quota"); });
  await expect(lazyImportWithRetry(load, 0)).rejects.toBe(failure);
  fetch.mockRejectedValueOnce(new Error("offline"));
  await expect(lazyImportWithRetry(load, 0)).rejects.toBe(failure);
  expect(reload).not.toHaveBeenCalled();
});

it("does not retry or prompt after leaving the game", async () => {
  const { fetch, confirm } = browser();
  const abort = new AbortController();
  const loader = vi.fn(load);
  const result = lazyImportWithRetry(loader, 1, { signal: abort.signal });
  abort.abort();
  await expect(result).rejects.toBe(failure);
  expect(loader).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});
