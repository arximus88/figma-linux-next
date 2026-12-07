/**
 * Version history scripts (#102): list versions with cursor/date pagination,
 * fetch a historical version's `.fig` (`fig-kiwi`) snapshot, and look up the
 * latest version id.
 *
 * Verified live against figma.com with cookie session (no Plugin API needed,
 * so every tool works in view-only files and Dev Mode too):
 * - GET /api/versions/<key>?page_size=<=50 → { meta: { versions }, pagination: { next_page, prev_page } }
 * - GET /version/<id>/canvas?fk=<key>&fv=<fv>[&nodes_to_extract=<pageId>]
 *   → 302 to signed S3 `.fig` (`fig-kiwi`) binary. The signed URL is never
 *   returned to callers.
 */

import { VERSIONS_MAX_PAGES, VERSIONS_PAGE_SIZE_MAX } from "../utils/versions";

const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
/** Live schema version observed on 2026-12-07; used only if the bundler probe misses. */
const FALLBACK_FV = "106";

const FILE_KEY = `
    const options = window.INITIAL_OPTIONS;
    const fileKey = (window.figma && window.figma.fileKey) ||
      (options && options.editing_file && options.editing_file.key) ||
      (location.pathname.match(/^\\/(?:design|file|board|slides|proto)\\/([0-9a-zA-Z]+)/) || [])[1];
    if (!fileKey) return { error: "The active tab is not a Figma file (" + location.pathname + ")." };
    const getJson = async function (url) {
      const res = await fetch(url, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
      if (!res.ok) throw new Error('figma.com answered ' + res.status + ' for ' + url.split('?')[0]);
      return res.json();
    };
`;

const TO_BASE64 = `
    const toBase64 = function (bytes) {
      let s = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) {
        s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      }
      return btoa(s);
    };
`;

const RESOLVE_FV = `
    const resolveFv = function () {
      if (window.__flnFv) return window.__flnFv;
      try {
        const chunks = window.rspackChunk_figma_web_bundler;
        if (chunks && typeof chunks.push === 'function') {
          let req = null;
          chunks.push([[Math.random()], {}, function (r) { req = r; }]);
          if (req && req.m) {
            const hasFvSetter = function (s) {
              return s.indexOf('searchParams.set("fv"') !== -1 || s.indexOf("searchParams.set('fv'") !== -1;
            };
            for (const id of Object.keys(req.m)) {
              let src;
              try { src = String(req.m[id]); } catch (e) { continue; }
              if (!hasFvSetter(src)) continue;
              try {
                const mod = req(id);
                for (const k of Object.keys(mod || {})) {
                  const fn = mod[k];
                  if (typeof fn !== 'function') continue;
                  // Only invoke the URL-builder export itself — sibling exports in
                  // the same module can be fetch wrappers that fire network requests.
                  let fnSrc = '';
                  try { fnSrc = String(fn); } catch (e) {}
                  if (!hasFvSetter(fnSrc)) continue;
                  try {
                    const out = fn('https://www.figma.com/version/0/canvas?fk=x');
                    let fv = null;
                    if (typeof out === 'string') {
                      fv = new URL(out, 'https://www.figma.com').searchParams.get('fv');
                    } else if (out && typeof out === 'object') {
                      if (out.fileVersion != null) fv = String(out.fileVersion);
                      else if (typeof out.url === 'string') {
                        fv = new URL(out.url, 'https://www.figma.com').searchParams.get('fv');
                      }
                    }
                    if (fv) {
                      window.__flnFv = fv;
                      return fv;
                    }
                  } catch (e) {}
                }
              } catch (e) {}
            }
          }
        }
      } catch (e) {}
      return ${JSON.stringify(FALLBACK_FV)};
    };
`;

export interface VersionsScriptOptions {
  limit: number;
  namedOnly: boolean;
  cursor: string | null;
  sinceMs: number | null;
  untilMs: number | null;
}

export const VERSIONS_SCRIPT = (opts: VersionsScriptOptions) => `
(async function() {
  try {
    ${FILE_KEY}
    const limit = ${opts.limit};
    const namedOnly = ${opts.namedOnly};
    const sinceMs = ${opts.sinceMs === null ? "null" : opts.sinceMs};
    const untilMs = ${opts.untilMs === null ? "null" : opts.untilMs};
    const cursor = ${JSON.stringify(opts.cursor)};
    const filtered = namedOnly || sinceMs !== null || untilMs !== null;
    const pageSize = filtered ? ${VERSIONS_PAGE_SIZE_MAX} : Math.min(${VERSIONS_PAGE_SIZE_MAX}, limit);
    const maxPages = ${VERSIONS_MAX_PAGES};

    let url;
    let skipAfter = null;
    if (cursor) {
      const parsed = new URL(cursor, 'https://www.figma.com');
      if (parsed.pathname !== '/api/versions/' + fileKey) {
        return { error: 'Cursor belongs to a different file; call get_versions without cursor for this file.' };
      }
      skipAfter = parsed.searchParams.get('fln_after');
      if (skipAfter !== null) parsed.searchParams.delete('fln_after');
      url = parsed.pathname + parsed.search;
    } else {
      url = '/api/versions/' + fileKey + '?page_size=' + pageSize;
    }

    const matched = [];
    const seen = new Set();
    let totalScanned = 0;
    let pagesFetched = 0;
    let nextPage = null;

    while (url && pagesFetched < maxPages && matched.length < limit) {
      const currentPageUrl = url;
      const body = await getJson(url);
      pagesFetched++;
      const pageVersions = (body && body.meta && body.meta.versions) || [];
      nextPage = (body && body.pagination && body.pagination.next_page) || null;
      let hitOlderThanSince = false;

      let startIndex = 0;
      if (skipAfter !== null) {
        const idx = pageVersions.findIndex(function (v) { return v && String(v.id) === skipAfter; });
        if (idx !== -1) startIndex = idx + 1;
        skipAfter = null;
      }

      for (let i = startIndex; i < pageVersions.length; i++) {
        const v = pageVersions[i];
        if (!v || seen.has(v.id)) continue;
        seen.add(v.id);
        totalScanned++;

        const ts = v.created_at ? Date.parse(v.created_at) : NaN;
        if (untilMs !== null && Number.isFinite(ts) && ts > untilMs) continue;
        if (sinceMs !== null && Number.isFinite(ts) && ts < sinceMs) {
          hitOlderThanSince = true;
          nextPage = null;
          break;
        }
        if (namedOnly && !v.label && !v.description) continue;

        matched.push({
          id: String(v.id),
          created_at: v.created_at || null,
          label: v.label || null,
          description: v.description || null,
          view: v.view || null,
          user: v.user ? { handle: v.user.handle || null } : null,
        });
        if (matched.length >= limit) {
          if (i < pageVersions.length - 1) {
            const resumeUrl = new URL(currentPageUrl, 'https://www.figma.com');
            resumeUrl.searchParams.set('fln_after', String(v.id));
            nextPage = resumeUrl.pathname + resumeUrl.search;
          }
          break;
        }
      }

      if (hitOlderThanSince || matched.length >= limit || !nextPage || pageVersions.length === 0) {
        break;
      }
      const nextParsed = new URL(nextPage, 'https://www.figma.com');
      if (nextParsed.pathname !== '/api/versions/' + fileKey) {
        nextPage = null;
        break;
      }
      url = nextParsed.pathname + nextParsed.search;
    }

    return {
      fileKey: fileKey,
      versions: matched,
      totalScanned: totalScanned,
      pagesFetched: pagesFetched,
      nextPage: nextPage,
    };
  } catch (e) {
    return { error: e.message || String(e) };
  }
})()
`;

export const LATEST_VERSION_SCRIPT = `
(async function() {
  try {
    ${FILE_KEY}
    const body = await getJson('/api/versions/' + fileKey + '?page_size=1');
    const first = body && body.meta && body.meta.versions && body.meta.versions[0];
    if (!first || !first.id) return { error: 'No versions found for this file.' };
    return {
      fileKey: fileKey,
      id: String(first.id),
      created_at: first.created_at || null,
      label: first.label || null,
    };
  } catch (e) {
    return { error: e.message || String(e) };
  }
})()
`;

export const VERSION_CANVAS_SCRIPT = (versionId: string, pageId: string | null) => `
(async function() {
  try {
    ${FILE_KEY}
    ${TO_BASE64}
    ${RESOLVE_FV}
    const versionId = ${JSON.stringify(versionId)};
    const pageId = ${JSON.stringify(pageId)};
    const fv = resolveFv();
    let path = '/version/' + encodeURIComponent(versionId) + '/canvas?fk=' + encodeURIComponent(fileKey) + '&fv=' + encodeURIComponent(fv);
    if (pageId) path += '&nodes_to_extract=' + encodeURIComponent(pageId);

    const res = await fetch(path, { credentials: 'include' });
    if (!res.ok) {
      return { error: 'figma.com answered ' + res.status + ' when loading version ' + versionId + '.' };
    }
    const rawLen = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
    const contentLength = rawLen ? Number(rawLen) : NaN;
    if (Number.isFinite(contentLength) && contentLength > ${MAX_SNAPSHOT_BYTES}) {
      return {
        error: 'Version ' + versionId + ' snapshot is ' + (contentLength / (1024 * 1024)).toFixed(1) + ' MiB (exceeds 32 MiB limit). Pass pageId to extract a single page.',
      };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > ${MAX_SNAPSHOT_BYTES}) {
      return {
        error: 'Version ' + versionId + ' snapshot is ' + (buf.byteLength / (1024 * 1024)).toFixed(1) + ' MiB (exceeds 32 MiB limit). Pass pageId to extract a single page.',
      };
    }
    return {
      fileKey: fileKey,
      versionId: versionId,
      byteLength: buf.byteLength,
      base64: toBase64(buf),
    };
  } catch (e) {
    return { error: e.message || String(e) };
  }
})()
`;
