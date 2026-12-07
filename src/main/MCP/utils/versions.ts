/**
 * versions.ts — cursor validation, date bounds and formatting for `get_versions` (#102).
 *
 * Figma's `/api/versions/<fileKey>` returns `pagination.next_page` as a full URL
 * with opaque `after`/`secondary_after` cursors (dates with spaces, not ISO).
 * Validating it back to a relative `/api/versions/<fileKey>?...` path keeps the
 * cursor strictly scoped to the same file on www.figma.com.
 */

export const VERSIONS_LIMIT_DEFAULT = 20;
export const VERSIONS_LIMIT_MAX = 100;
/** Figma caps page_size at 50 even when asked for more. */
export const VERSIONS_PAGE_SIZE_MAX = 50;
/** Hard cap on pages walked for one call (10 × 50 = 500 versions). */
export const VERSIONS_MAX_PAGES = 10;

export interface RawVersionEntry {
  id: string;
  created_at?: string;
  label?: string | null;
  description?: string | null;
  view?: string | null;
  user?: { handle?: string } | null;
}

export interface VersionsScriptResult {
  fileKey: string;
  versions: RawVersionEntry[];
  totalScanned: number;
  pagesFetched: number;
  nextPage: string | null;
  error?: string;
}

/**
 * Validate an opaque `cursor` (either a full `https://www.figma.com/api/versions/...`
 * URL or a relative `/api/versions/...` path) and return the relative path+query.
 * Returns null if the cursor is malformed or points elsewhere.
 */
export function normalizeVersionCursor(cursor: string, fileKey?: string): string | null {
  const trimmed = cursor.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://www.figma.com");
  } catch {
    return null;
  }
  if (parsed.origin !== "https://www.figma.com") return null;
  const match = parsed.pathname.match(/^\/api\/versions\/([0-9a-zA-Z]+)$/);
  if (!match) return null;
  if (fileKey && match[1] !== fileKey) return null;
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Parse a `since` or `until` ISO date/datetime filter to epoch milliseconds.
 * A date-only `until` ("2026-11-05") includes that entire UTC day.
 */
export function parseVersionDateBound(
  raw: unknown,
  endOfDay = false,
): { ms: number | null; error?: string } {
  if (raw === undefined || raw === null || raw === "") return { ms: null };
  if (typeof raw !== "string") {
    return { ms: null, error: "Date filter must be an ISO date string (e.g. '2026-11-01')." };
  }
  const s = raw.trim();
  let normalized: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    normalized = `${s}${endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"}`;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    // Datetime without timezone suffix — treat as UTC consistently with date-only strings.
    normalized = `${s.replace(" ", "T")}Z`;
  } else {
    normalized = s;
  }
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) {
    return { ms: null, error: `Invalid date "${raw}" — use ISO format like '2026-11-01'.` };
  }
  return { ms };
}

function formatDay(iso?: string): string {
  return iso ? String(iso).replace("T", " ").slice(0, 16) : "?";
}

export function formatVersionsList(
  result: VersionsScriptResult,
  opts: { namedOnly: boolean; since?: string; until?: string },
): string {
  const nextCursor = result.nextPage
    ? normalizeVersionCursor(result.nextPage, result.fileKey)
    : null;
  const filters: string[] = [];
  if (opts.namedOnly) filters.push("named only");
  if (opts.since) filters.push(`since ${opts.since}`);
  if (opts.until) filters.push(`until ${opts.until}`);
  const filterNote = filters.length > 0 ? `, ${filters.join(", ")}` : "";

  if (result.versions.length === 0) {
    const base = opts.namedOnly
      ? "No named versions of this file"
      : "No versions of this file matched";
    const more = nextCursor
      ? `\nOlder versions exist beyond the ${result.totalScanned} scanned. Pass cursor: ${JSON.stringify(nextCursor)} to continue.`
      : "";
    return `${base} (${result.totalScanned} scanned${filterNote}).${more}`;
  }

  const lines = result.versions.map((v) => {
    const who = v.user?.handle || "?";
    const desc = v.description ? String(v.description).replace(/\s+/g, " ").slice(0, 300) : "";
    const what =
      v.label || desc
        ? `${v.label ? `"${v.label}"` : ""}${desc ? `${v.label ? " — " : ""}${desc}` : ""}`
        : "autosave";
    const copyTag = v.view === "file_copy" ? " (copy)" : "";
    return `- ${v.id} · ${formatDay(v.created_at)} · ${who} · ${what}${copyTag}`;
  });

  const header = `Versions of this file, newest first (${lines.length} shown, ${result.totalScanned} scanned${filterNote}):`;
  const footer = nextCursor ? `\nnextCursor: ${nextCursor}` : "";
  return `${header}\n${lines.join("\n")}${footer}`;
}
