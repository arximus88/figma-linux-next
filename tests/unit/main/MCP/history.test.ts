/**
 * Version history scripts & formatting (#102): pagination across multiple pages,
 * cursor safety validation, date range bounds, and canvas snapshot fetching.
 */

import { describe, expect, it } from "bun:test";

import {
  LATEST_VERSION_SCRIPT,
  VERSION_CANVAS_SCRIPT,
  VERSIONS_SCRIPT,
} from "Main/MCP/scripts/history";
import {
  formatVersionsList,
  normalizeVersionCursor,
  parseVersionDateBound,
} from "Main/MCP/utils/versions";

function page(routes: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const window: any = {
    INITIAL_OPTIONS: { editing_file: { key: "FILEKEY" } },
    figma: {
      getNodeByIdAsync: async (id: string) => (id === "1:2" ? { name: "Card" } : null),
    },
    ...extra,
  };
  const fetch = async (url: string) => {
    asked.push(url);
    const body = routes[url];
    if (body instanceof Uint8Array) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
      };
    }
    return {
      ok: body !== undefined,
      status: body === undefined ? 404 : 200,
      json: async () => body,
    };
  };
  const location = { pathname: "/design/FILEKEY/x" };
  const run = (script: string) =>
    new Function("window", "fetch", "location", `return (${script});`)(window, fetch, location);
  return { run, asked };
}

describe("get_versions", () => {
  const PAGE1 = {
    meta: {
      versions: [
        {
          id: "3",
          created_at: "2026-11-05T19:45:22Z",
          user: { handle: "Borys" },
          label: null,
          description: null,
          view: "file_multiplayer",
        },
        {
          id: "2",
          created_at: "2026-11-04T08:00:00Z",
          user: { handle: "Anna" },
          label: "Handoff",
          description: "Ready\nfor dev",
          view: "file_multiplayer",
        },
      ],
    },
    pagination: {
      next_page:
        "https://www.figma.com/api/versions/FILEKEY?page_size=2&column=date&secondary_column=default&after=2026-11-04%2008%3A00%3A00%20UTC&secondary_after=2",
    },
  };

  const PAGE2 = {
    meta: {
      versions: [
        {
          id: "1",
          created_at: "2026-11-01T08:00:00Z",
          user: { handle: "Anna" },
          label: "Initial",
          description: null as string | null,
          view: "file_copy",
        },
      ],
    },
    pagination: {},
  };

  it("lists versions newest first, includes nextCursor, and tags file_copy", async () => {
    const { run } = page({ "/api/versions/FILEKEY?page_size=2": PAGE1 });
    const raw = await run(
      VERSIONS_SCRIPT({ limit: 2, namedOnly: false, cursor: null, sinceMs: null, untilMs: null }),
    );
    const text = formatVersionsList(raw, { namedOnly: false });
    expect(text).toContain("Versions of this file, newest first (2 shown, 2 scanned):");
    expect(text).toContain("- 3 · 2026-11-05 19:45 · Borys · autosave");
    expect(text).toContain('- 2 · 2026-11-04 08:00 · Anna · "Handoff" — Ready for dev');
    expect(text).toContain("nextCursor: /api/versions/FILEKEY?page_size=2");
  });

  it("walks across pages using next_page when namedOnly filters out autosaves", async () => {
    const nextRel =
      "/api/versions/FILEKEY?page_size=2&column=date&secondary_column=default&after=2026-11-04%2008%3A00%3A00%20UTC&secondary_after=2";
    const { run, asked } = page({
      "/api/versions/FILEKEY?page_size=50": PAGE1,
      [nextRel]: PAGE2,
    });
    const raw = await run(
      VERSIONS_SCRIPT({ limit: 20, namedOnly: true, cursor: null, sinceMs: null, untilMs: null }),
    );
    expect(asked).toEqual(["/api/versions/FILEKEY?page_size=50", nextRel]);
    const text = formatVersionsList(raw, { namedOnly: true });
    expect(text).toContain('- 2 · 2026-11-04 08:00 · Anna · "Handoff" — Ready for dev');
    expect(text).toContain('- 1 · 2026-11-01 08:00 · Anna · "Initial" (copy)');
    expect(text).not.toContain("nextCursor:");
  });

  it("resumes from a previous cursor and rejects cursors for another file", async () => {
    const nextRel =
      "/api/versions/FILEKEY?page_size=2&column=date&secondary_column=default&after=2026-11-04%2008%3A00%3A00%20UTC&secondary_after=2";
    const { run } = page({ [nextRel]: PAGE2 });
    const raw = await run(
      VERSIONS_SCRIPT({
        limit: 10,
        namedOnly: false,
        cursor: nextRel,
        sinceMs: null,
        untilMs: null,
      }),
    );
    expect(raw.versions.map((v: any) => v.id)).toEqual(["1"]);

    const wrong = await run(
      VERSIONS_SCRIPT({
        limit: 10,
        namedOnly: false,
        cursor: "/api/versions/OTHERKEY?page_size=10",
        sinceMs: null,
        untilMs: null,
      }),
    );
    expect(wrong.error).toContain("different file");
  });

  it("filters by since/until date bounds and stops once older than since", async () => {
    const nextRel =
      "/api/versions/FILEKEY?page_size=2&column=date&secondary_column=default&after=2026-11-04%2008%3A00%3A00%20UTC&secondary_after=2";
    const { run, asked } = page({
      "/api/versions/FILEKEY?page_size=50": PAGE1,
      [nextRel]: PAGE2,
    });
    const since = parseVersionDateBound("2026-11-05", false);
    const raw = await run(
      VERSIONS_SCRIPT({
        limit: 20,
        namedOnly: false,
        cursor: null,
        sinceMs: since.ms,
        untilMs: null,
      }),
    );
    // Page 1 already had an entry from 2026-11-04 (< since), so page 2 is never fetched.
    expect(asked).toEqual(["/api/versions/FILEKEY?page_size=50"]);
    expect(raw.versions.map((v: any) => v.id)).toEqual(["3"]);
    expect(raw.nextPage).toBeNull();
  });

  it("resumes mid-page via fln_after without dropping remaining versions on that page", async () => {
    const bigPage1 = {
      meta: {
        versions: [
          {
            id: "5",
            created_at: "2026-11-05T10:00:00Z",
            label: "v5",
            description: null as string | null,
            user: { handle: "A" },
          },
          {
            id: "4",
            created_at: "2026-11-04T10:00:00Z",
            label: "v4",
            description: null,
            user: { handle: "A" },
          },
          {
            id: "3",
            created_at: "2026-11-03T10:00:00Z",
            label: "v3",
            description: null,
            user: { handle: "A" },
          },
          {
            id: "2",
            created_at: "2026-11-02T10:00:00Z",
            label: "v2",
            description: null,
            user: { handle: "A" },
          },
        ],
      },
      pagination: {
        next_page: "https://www.figma.com/api/versions/FILEKEY?page_size=50&after=p2",
      },
    };
    const bigPage2 = {
      meta: {
        versions: [
          {
            id: "1",
            created_at: "2026-11-01T10:00:00Z",
            label: "v1",
            description: null as string | null,
            user: { handle: "A" },
          },
        ],
      },
      pagination: {},
    };
    const { run } = page({
      "/api/versions/FILEKEY?page_size=50": bigPage1,
      "/api/versions/FILEKEY?page_size=50&after=p2": bigPage2,
    });

    const first = await run(
      VERSIONS_SCRIPT({ limit: 2, namedOnly: true, cursor: null, sinceMs: null, untilMs: null }),
    );
    expect(first.versions.map((v: any) => v.id)).toEqual(["5", "4"]);
    expect(first.nextPage).toBe("/api/versions/FILEKEY?page_size=50&fln_after=4");

    const second = await run(
      VERSIONS_SCRIPT({
        limit: 2,
        namedOnly: true,
        cursor: normalizeVersionCursor(first.nextPage, "FILEKEY"),
        sinceMs: null,
        untilMs: null,
      }),
    );
    expect(second.versions.map((v: any) => v.id)).toEqual(["3", "2"]);
    expect(second.nextPage).toBe(
      "https://www.figma.com/api/versions/FILEKEY?page_size=50&after=p2",
    );

    const third = await run(
      VERSIONS_SCRIPT({
        limit: 2,
        namedOnly: true,
        cursor: normalizeVersionCursor(second.nextPage, "FILEKEY"),
        sinceMs: null,
        untilMs: null,
      }),
    );
    expect(third.versions.map((v: any) => v.id)).toEqual(["1"]);
    expect(third.nextPage).toBeNull();
  });

  it("finds the file key in the URL when the page has no editing_file or window.figma", async () => {
    const { run, asked } = page(
      { "/api/versions/FILEKEY?page_size=1": PAGE1 },
      { INITIAL_OPTIONS: {}, figma: undefined },
    );
    const out = await run(LATEST_VERSION_SCRIPT);
    expect(asked).toEqual(["/api/versions/FILEKEY?page_size=1"]);
    expect(out.id).toBe("3");
  });
});

describe("normalizeVersionCursor & parseVersionDateBound", () => {
  it("accepts only www.figma.com /api/versions/<key> cursors", () => {
    expect(
      normalizeVersionCursor(
        "https://www.figma.com/api/versions/ABC123?page_size=30&after=x",
        "ABC123",
      ),
    ).toBe("/api/versions/ABC123?page_size=30&after=x");
    expect(normalizeVersionCursor("https://evil.example/api/versions/ABC123")).toBeNull();
    expect(normalizeVersionCursor("/api/other/ABC123")).toBeNull();
    expect(normalizeVersionCursor("/api/versions/OTHER?page=2", "ABC123")).toBeNull();
  });

  it("parses date-only bounds to start/end of UTC day, treats zoneless datetimes as UTC, and rejects garbage", () => {
    expect(parseVersionDateBound("2026-11-05", false).ms).toBe(
      Date.parse("2026-11-05T00:00:00.000Z"),
    );
    expect(parseVersionDateBound("2026-11-05", true).ms).toBe(
      Date.parse("2026-11-05T23:59:59.999Z"),
    );
    expect(parseVersionDateBound("2026-11-05T12:30:00", false).ms).toBe(
      Date.parse("2026-11-05T12:30:00Z"),
    );
    expect(parseVersionDateBound("not-a-date").error).toContain("Invalid date");
  });
});

describe("VERSION_CANVAS_SCRIPT", () => {
  it("resolves fv from Figma's { url, fileVersion } export without calling sibling fetch wrappers", async () => {
    const sampleBytes = new Uint8Array([102, 105, 103, 45, 107, 105, 119, 105]); // "fig-kiwi"
    let siblingCalled = false;
    const addFv = Object.assign((u: string) => ({ url: `${u}&fv=109`, fileVersion: 109 }), {
      toString: () =>
        'function(u){var x=new URL(u);x.searchParams.set("fv","109");return {url:x.toString(),fileVersion:109}}',
    });
    const siblingFetch = Object.assign(
      () => {
        siblingCalled = true;
        return Promise.resolve();
      },
      { toString: () => "function(u){return fetch(u)}" },
    );
    const req: any = (id: string) =>
      id === "fvMod"
        ? {
            n: siblingFetch,
            P: addFv,
          }
        : {};
    req.m = {
      fvMod: {
        toString: () =>
          'function(u){var x=new URL(u);x.searchParams.set("fv","109");return {url:x.toString(),fileVersion:109}}',
      },
    };
    const { run, asked } = page(
      { "/version/999/canvas?fk=FILEKEY&fv=109&nodes_to_extract=0%3A1": sampleBytes },
      {
        rspackChunk_figma_web_bundler: {
          push: (chunk: any[]) => chunk[2](req),
        },
      },
    );

    const out = await run(VERSION_CANVAS_SCRIPT("999", "0:1"));
    expect(siblingCalled).toBe(false);
    expect(asked).toEqual(["/version/999/canvas?fk=FILEKEY&fv=109&nodes_to_extract=0%3A1"]);
    expect(out.fileKey).toBe("FILEKEY");
    expect(out.byteLength).toBe(8);
    expect(Buffer.from(out.base64, "base64").toString("ascii")).toBe("fig-kiwi");
  });
});
