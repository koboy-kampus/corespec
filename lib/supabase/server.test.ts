import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * createSupabase() must wait for the dynamic render stage (io()) before the
 * client exists: the client reads the clock as soon as it's made (see the
 * comment on createSupabase).
 */

const calls: string[] = [];

vi.mock("next/cache", () => ({
  io: vi.fn(async () => {
    calls.push("io");
  }),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => {
    calls.push("cookies");
    return { getAll: () => [], set: () => {} };
  }),
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => {
    calls.push("createServerClient");
    return {};
  }),
}));

beforeEach(() => {
  calls.length = 0;
  vi.unstubAllEnvs();
});

describe("createSupabase", () => {
  it("waits for io() before reading cookies and creating the client", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://abcdefgh.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
    const { createSupabase } = await import("./server");
    expect(await createSupabase()).not.toBeNull();
    expect(calls).toEqual(["io", "cookies", "createServerClient"]);
  });

  it("does nothing when accounts aren't configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "");
    const { createSupabase } = await import("./server");
    expect(await createSupabase()).toBeNull();
    expect(calls).toEqual([]);
  });
});
