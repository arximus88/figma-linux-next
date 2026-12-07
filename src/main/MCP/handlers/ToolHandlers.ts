/**
 * ToolHandlers.ts — implementations of the MCP tools.
 *
 * One method per tool, plus the screenshot helpers and the exec() chokepoint.
 * Extracted verbatim from McpServer.ts (Phase 7 of decomposition); the only
 * change is that shared state (Figma view, logger, code-connect map, asset
 * store) is injected via ToolContext instead of read off `this`. The JSON-RPC
 * dispatcher in McpServer delegates here. No behavior change.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MCP_HOST } from "../config";
import {
  DESIGN_CONTEXT_SCRIPT,
  DESIGN_SYSTEM_RULES_SCRIPT,
  FIGJAM_SCRIPT,
  FILE_INFO_SCRIPT,
  FIND_NODES_SCRIPT,
  GENERATE_DIAGRAM_SCRIPT,
  METADATA_XML_SCRIPT,
  SCREENSHOT_SCRIPT,
  SEARCH_DESIGN_SYSTEM_QUERIES_SCRIPT,
  SEARCH_DESIGN_SYSTEM_SCRIPT,
  SET_TEXT_SCRIPT,
  TREE_SCRIPT,
  USE_FIGMA_SCRIPT,
  VARIABLE_DEFS_SCRIPT,
} from "../scripts";
import {
  checkUseFigmaSyntax,
  USE_FIGMA_CODE_SCRIPT,
  USE_FIGMA_MAX_CODE_CHARS,
  useFigmaContent,
} from "../scripts/useFigmaCode";
import {
  DESIGN_ASSETS_MAX,
  DESIGN_ASSETS_SCRIPT,
  DOWNLOAD_ASSETS_SCRIPT,
  type DownloadOptions,
  RENAME_FILE_SCRIPT,
  UPLOAD_ASSET_SCRIPT,
  WHOAMI_SCRIPT,
} from "../scripts/assets";
import {
  COMMENT_ANCHOR_SCRIPT,
  COMMENT_WRITE_SCRIPT,
  COMMENTS_LIST_SCRIPT,
  type CommentWrite,
} from "../scripts/comments";
import { LATEST_VERSION_SCRIPT, VERSION_CANVAS_SCRIPT, VERSIONS_SCRIPT } from "../scripts/history";
import { MOTION_CONTEXT_SCRIPT } from "../scripts/motion";
import {
  CODE_CONNECT_SCRIPT,
  LIBRARY_STYLES_SCRIPT,
  LIBRARY_UPDATES_SCRIPT,
  LIST_LIBRARIES_SCRIPT,
} from "../scripts/libraries";
import {
  FIGMA_AGENT_PROMPT_SCRIPT,
  FIGMA_AGENT_READ_SCRIPT,
  FIGMA_AGENT_THREADS_SCRIPT,
} from "../scripts/figmaAgent";
import {
  type EditImageArgs,
  FIGMA_AI_CREDITS_SCRIPT,
  FIGMA_AI_EDIT_IMAGE_SCRIPT,
  FIGMA_AI_GENERATE_IMAGE_SCRIPT,
} from "../scripts/figmaAi";
import {
  EDITOR_STATE_SCRIPT,
  FRAMES_PROBE_SCRIPT,
  PLUGIN_API_UNAVAILABLE_PREFIX,
} from "../scripts/helpers";
import {
  buildClientMeta,
  checkCommentTarget,
  checkMessage,
  filterComments,
  formatComments,
  messageMetaOf,
  normalizeCommentNodeId,
  normalizeComments,
  parseCommentFilters,
  readPoint,
} from "../utils/comments";
import { fileKeysOfUrl } from "../utils/fileKey";
import {
  buildFigTree,
  decodeFigKiwi,
  diffFigTrees,
  type FigTree,
  formatVersionDiff,
  formatVersionTree,
} from "../utils/figKiwi";
import {
  formatVersionsList,
  normalizeVersionCursor,
  parseVersionDateBound,
  VERSIONS_LIMIT_DEFAULT,
  VERSIONS_LIMIT_MAX,
  type VersionsScriptResult,
} from "../utils/versions";
import {
  classifyUpload,
  newUploadToken,
  UPLOAD_MAX_PER_CALL,
  UPLOAD_TTL_MS,
  type UploadTicket,
} from "../utils/uploads";
import type { AssetEntry, CodeConnectEntry, FigmaViewProvider, Logger } from "../types";
import { isElement, type MarkupNode, parseMarkup } from "../utils/markup";
import { parseMermaid } from "../utils/mermaid";
import { normalizeNodeId } from "../utils/nodeId";
import { buildReactCode, VECTOR_TAGS } from "../utils/reactCode";
import { safeStringify } from "../utils/serialize";
import { appendLogs, toolError, toolResult } from "../utils/toolResponse";
import {
  INLINE_IMAGE_MAX_BASE64,
  INLINE_MAX_EDGE,
  mib,
  SCREENSHOT_DEFAULT_EDGE,
  screenshotEdgeCap,
  screenshotGoesInline,
} from "../utils/screenshotLimits";

export interface VersionCacheEntry {
  tree: FigTree;
  rawBytes: number;
  expiresAt: number;
}

const VERSION_CACHE_MAX = 6;
const VERSION_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const VERSION_CACHE_TTL_MS = 10 * 60 * 1000;

/** Shared state the tool handlers operate on, injected by McpServer. */
export interface ToolContext {
  /** Active Figma view (guaranteed non-null: McpServer guards before dispatch). */
  viewProvider: FigmaViewProvider;
  log: Logger;
  codeConnectMap: Map<string, CodeConnectEntry>;
  assetStore: Map<string, AssetEntry>;
  /** The port the MCP server is actually bound to (may differ from the default). */
  getPort: () => number;
  /**
   * Base directory for a relative `savePath`.
   *
   * Never `process.cwd()`: in a packaged app that is wherever the launcher
   * happened to start the process (often `/`), which has nothing to do with the
   * MCP client's working directory. A relative path used to be resolved against
   * it, so the write succeeded and reported an accurate absolute `savedTo` —
   * just nowhere near where the caller was looking. Defaults to the app's
   * configured export directory.
   */
  getSaveBaseDir: () => string;
  /**
   * Whether a file written at this absolute path is visible to the host. Under
   * Flatpak `/tmp` and most of `$HOME` are private to the sandbox (#92). Absent
   * = not sandboxed, every path is.
   */
  isHostVisible?: (absPath: string) => boolean;
  /** How long a script in the page may take before the tool gives up. Tests shorten it. */
  scriptTimeoutMs?: number;
  /** upload_assets tickets, shared with the HTTP route that receives the bytes. */
  uploads?: Map<string, UploadTicket>;
  /** Decoded `.fig` snapshots for get_version_tree / get_version_diff (LRU, 10 min TTL). */
  versionCache?: Map<string, VersionCacheEntry>;
  /** The file these handlers are bound to (fileKey argument), if any. */
  fileKey?: string;
  /** How long a tool waits for Figma's editor in a tab that is still loading. Tests shorten it. */
  editorWaitMs?: number;
  /**
   * When a wait for the editor last ran out, per file ("" = the active tab),
   * shared across calls. A file whose Plugin API never comes (plugins turned
   * off by the organization) must not cost every call the full wait.
   */
  editorWaitFailures?: Map<string, number>;
}

/**
 * How long a tool waits for the editor of a tab that is still loading before
 * it reports the reason. Well under the ~30 s some MCP clients allow a call.
 */
const EDITOR_WAIT_MS = 20_000;
/** After a wait ran out, how long the next calls for that file fail at once. */
const EDITOR_WAIT_BACKOFF_MS = 2 * 60_000;

/**
 * Whether a script's answer is "this tab has no Plugin API". Scripts answer
 * as an object, as a JSON string (see DESIGN_CONTEXT_SCRIPT), or inside the
 * `{__logs, __result}` envelope of execWithLogs.
 */
export function pluginApiMissing(result: unknown): boolean {
  let value: any = result;
  if (typeof value === "string") {
    if (!value.includes(PLUGIN_API_UNAVAILABLE_PREFIX)) return false;
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  const error = value?.error ?? value?.__result?.error;
  return typeof error === "string" && error.startsWith(PLUGIN_API_UNAVAILABLE_PREFIX);
}

const DESIGN_SYSTEM_ENTITIES = new Set(["component", "variable", "style"]);

/** figma.com path segment of a new file per editor type. */
const NEW_FILE_PATHS: Record<string, string> = {
  design: "design",
  figjam: "board",
  slides: "slides",
};

/** How long download_assets / screenshot URLs stay fetchable. */
const ASSET_TTL_MS = 10 * 60 * 1000;

const ASSET_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
};

/** clientFrameworks values that mean "answer with React". */
const REACT_FRAMEWORKS = new Set([
  "react",
  "reactjs",
  "next",
  "nextjs",
  "next.js",
  "remix",
  "gatsby",
]);

/**
 * Which form get_design_context answers in. An explicit `format` wins; else
 * `clientFrameworks` (Figma's remote parameter: a comma-separated string, an
 * array is accepted too) naming React or a React framework selects the React +
 * Tailwind output. Everything else keeps the compact markup.
 */
export function designContextFormat(args: Record<string, unknown>): "markup" | "react" {
  if (args.format === "react" || args.format === "markup") return args.format;
  const frameworks = Array.isArray(args.clientFrameworks)
    ? args.clientFrameworks
    : typeof args.clientFrameworks === "string"
      ? args.clientFrameworks.split(",")
      : [];
  return frameworks.some((f) => REACT_FRAMEWORKS.has(String(f).trim().toLowerCase()))
    ? "react"
    : "markup";
}

/**
 * Validate search_design_system `queries` the way Figma's remote tool expects
 * them. Returns the cleaned list, or an error message that shows the right
 * shape (agents often pass plain strings).
 */
export function parseDesignSystemQueries(
  value: unknown,
): { entity: string; query: string }[] | string {
  const shape = 'queries must be an array of objects like {"entity":"component","query":"button"}';
  if (!Array.isArray(value) || value.length === 0) return shape;
  if (value.length > 20) return "At most 20 queries per call.";
  const out: { entity: string; query: string }[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return `${shape}; got ${JSON.stringify(item)}`;
    const { entity, query } = item as Record<string, unknown>;
    if (typeof entity !== "string" || !DESIGN_SYSTEM_ENTITIES.has(entity)) {
      return `entity must be "component", "variable" or "style"; got ${JSON.stringify(entity)}`;
    }
    if (typeof query !== "string" || !query.trim())
      return `every query needs a non-empty "query" string`;
    out.push({ entity, query: query.trim() });
  }
  return out;
}

export class ToolHandlers {
  constructor(private ctx: ToolContext) {}

  /**
   * Run a script in the active Figma tab. Single chokepoint for view access.
   *
   * Bounded: a call Figma never answers (a raster exportAsync that stalled was
   * seen live) used to hang the tool, and the MCP client with it, for good.
   * executeJavaScript cannot be cancelled, so the script may still finish in
   * the page; the caller just stops waiting and gets an error it can act on.
   */
  private async exec(script: string, timeoutMs?: number): Promise<any> {
    const first = await this.execOnce(script, timeoutMs);
    // A script that found no Plugin API returned before doing anything, so it
    // is safe to run again once the editor is there. A tab loaded in the
    // background (session restore, or a lazily restored tab an MCP call just
    // woke) gets its editor a few seconds after the first call keeps it awake:
    // measured 2026-11-13, ~2 s on a never-shown tab. Issue #90: the first
    // call used to fail with "switch to the tab", which interrupts the user.
    if (!pluginApiMissing(first)) return first;
    if (!(await this.waitForEditor())) return first;
    return this.execOnce(script, timeoutMs);
  }

  /** One bounded run of a script in the tab; rejects when Figma does not answer in time. */
  private async execOnce(script: string, timeoutMs?: number): Promise<any> {
    const ms = timeoutMs ?? this.ctx.scriptTimeoutMs ?? 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("timeout"));
      }, ms);
    });
    try {
      return await Promise.race([this.ctx.viewProvider.executeInBrowserView(script), timeout]);
    } catch (err) {
      if (!timedOut) throw err;
      throw new Error(await this.timeoutReason(ms));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Why a script got no answer. Figma's exports and library imports wait for
   * an animation frame, and the desktop stops giving a window frames while
   * the screen is locked or off (measured 2026-11-13 on GNOME 51: with the
   * session locked even the tab in front got none). utils/framePump.ts keeps
   * frames coming in that state; if they are missing all the same, saying so
   * beats "retry", which cannot help.
   */
  private async timeoutReason(ms: number): Promise<string> {
    const waited = `Figma did not answer within ${Math.round(ms / 1000)} s. `;
    let frames: unknown = true;
    try {
      frames = await Promise.race([
        this.ctx.viewProvider.executeInBrowserView(FRAMES_PROBE_SCRIPT),
        new Promise((resolve) => setTimeout(() => resolve(true), Math.min(3_000, ms))),
      ]);
    } catch {
      frames = true;
    }
    if (frames === false) {
      return (
        waited +
        "The page is getting no animation frames, which Figma's exports and library calls wait for: " +
        "the desktop is not drawing the app's window (screen locked or turned off?). Retry once the screen is on."
      );
    }
    return `${waited}The tab may still be loading or busy; retry in a moment.`;
  }

  /**
   * Wait for Figma's editor to install its Plugin API in the tab. False when
   * it will not come (view-only file, not a file page…) or did not within the
   * limit; the caller then reports the script's own diagnosis.
   */
  private async waitForEditor(): Promise<boolean> {
    const limit = this.ctx.editorWaitMs ?? EDITOR_WAIT_MS;
    const failures = this.ctx.editorWaitFailures;
    const key = this.ctx.fileKey ?? "";
    const failedAt = failures?.get(key);
    if (failedAt !== undefined && Date.now() - failedAt < EDITOR_WAIT_BACKOFF_MS) return false;
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      let state: { ready?: boolean; blocked?: boolean } | undefined;
      try {
        state = await this.execOnce(EDITOR_STATE_SCRIPT, 3_000);
      } catch {
        // The page is mid-navigation or busy: ask again.
      }
      if (state?.ready) {
        failures?.delete(key);
        return true;
      }
      if (state?.blocked) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, limit)));
    }
    failures?.set(key, Date.now());
    return false;
  }

  /**
   * Whether the tab's Figma editor has finished opening the file, asked with a
   * 3 s limit. Until it has, the page is busy loading and every request it
   * makes to figma.com waits behind that: measured on 2026-11-06, a thread
   * list took 12-20 s per call (and the page sometimes did not answer at all)
   * until window.figma appeared, then 0.3 s. Tools that talk to Figma's AI
   * back end check this first so a call fails at once with advice instead of
   * running into the client's ~30 s limit.
   */
  public async editorNotReady(): Promise<string | null> {
    let ready: unknown = null;
    try {
      ready = await this.exec("!!(window.figma && window.figma.root)", 3_000);
    } catch {
      ready = false;
    }
    if (ready) return null;
    return (
      "Figma is still opening this file: its editor has not finished loading, and until it has, " +
      "every request to Figma takes 10-20 s. Retry in a minute (a large file can take longer)."
    );
  }

  /**
   * Run a script with a print()/logs channel. The script (a self-contained IIFE
   * expression) is inlined into a wrapper that exposes a `print(...)` function in
   * its lexical scope and captures emitted lines into `__logs`. The wrapper
   * preserves the promise path (some scripts return a Promise) and always
   * resolves to a structured-clone-safe `{__logs, __result}`.
   *
   * Backward-compatible: scripts that never call print() simply return empty
   * logs. Only the new tools use this path; the 11 existing tools keep exec().
   */
  private async execWithLogs(script: string): Promise<{ result: any; logs: string[] }> {
    const wrapped = `
(function () {
  var __logs = [];
  var print = function () {
    try { __logs.push(Array.prototype.map.call(arguments, function (a) {
      return (typeof a === 'string') ? a : JSON.stringify(a); }).join(' ')); }
    catch (e) { __logs.push(String(arguments[0])); }
  };
  var __r;
  try { __r = (${script}); }
  catch (e) { return { __logs: __logs, __result: { error: e.message || String(e) } }; }
  if (__r && typeof __r.then === 'function') {
    return __r.then(function (v) { return { __logs: __logs, __result: v }; })
              .catch(function (e) { return { __logs: __logs, __result: { error: e.message || String(e) } }; });
  }
  return { __logs: __logs, __result: __r };
})()`;

    const raw = await this.exec(wrapped);
    let obj: any;
    try {
      obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (err) {
      this.ctx.log.error("Failed to parse execWithLogs result:", err);
      obj = null;
    }
    return {
      result: obj?.__result,
      logs: Array.isArray(obj?.__logs) ? obj.__logs : [],
    };
  }

  // ── Tool: get_design_context ─────────────────────────────────────────────

  public async toolGetDesignContext(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const depth = typeof args.depth === "number" ? args.depth : 10;
    const format = designContextFormat(args);

    const script = DESIGN_CONTEXT_SCRIPT(nodeId, depth, { forCode: format === "react" });
    const raw = await this.exec(script);

    // Script returns a JSON string to avoid V8 structured-clone failures over IPC
    let result: any;
    try {
      result = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return toolError(
        "Failed to deserialize design context — the Figma scene graph may contain non-serializable objects",
      );
    }

    if (result?.error) {
      return toolError(result.error);
    }

    let text =
      format === "react"
        ? await this.reactDesignContext(result, args.disableCodeConnect === true)
        : String(result?.text ?? "");
    const approxTokens = Math.round(text.length / 3.5);
    if (approxTokens > 20_000) {
      text =
        `⚠ Large response (~${(approxTokens / 1000).toFixed(1)}k tokens). ` +
        "Call get_metadata on this node and ask for its parts, or pass a smaller depth.\n\n" +
        text;
    }

    // Figma's remote tool appends a screenshot of the node unless told not to.
    // The React form follows it; the markup form stays text-only unless asked.
    const wantScreenshot =
      format === "react" ? args.excludeScreenshot !== true : args.excludeScreenshot === false;
    const target = nodeId ?? (Array.isArray(result?.targetIds) ? result.targetIds[0] : null);
    if (!wantScreenshot || !target) return toolResult(text);

    const content: { type: string; text?: string; data?: string; mimeType?: string }[] = [
      { type: "text", text },
    ];
    try {
      const shot = await this.exec(
        SCREENSHOT_SCRIPT(target, { scale: null, maxDimension: 1024, contentsOnly: false }),
      );
      if (shot?.base64) content.push({ type: "image", data: shot.base64, mimeType: "image/png" });
    } catch (err: any) {
      // The code is the answer; a screenshot that timed out must not lose it.
      this.ctx.log.warn("get_design_context: screenshot skipped:", err?.message ?? err);
    }
    return { content };
  }

  /**
   * The React + Tailwind form of a design-context result: parse the markup,
   * fetch the SVGs and images it refers to, and write the component.
   */
  private async reactDesignContext(result: any, disableCodeConnect: boolean): Promise<string> {
    const nodes = parseMarkup(String(result?.markup ?? ""));
    const svgIds: string[] = [];
    const hashes = new Set<string>();
    const walk = (list: MarkupNode[]) => {
      for (const node of list) {
        if (!isElement(node)) continue;
        if (VECTOR_TAGS.has(node.tag) && node.attrs.id) svgIds.push(node.attrs.id);
        for (const m of (node.attrs.style ?? "").matchAll(/image\([a-z]+ ([0-9a-f]+)\)/g)) {
          hashes.add(m[1]);
        }
        walk(node.children);
      }
    };
    walk(nodes);

    const svgUrls: Record<string, string> = {};
    const imageUrls: Record<string, string> = {};
    if (svgIds.length || hashes.size) {
      try {
        const assets = await this.exec(DESIGN_ASSETS_SCRIPT(svgIds, [...hashes]));
        for (const [id, svg] of Object.entries(assets?.svgs ?? {})) {
          svgUrls[id] = this.storeAsset(Buffer.from(String(svg), "utf8"), "svg");
        }
        for (const [hash, image] of Object.entries<any>(assets?.images ?? {})) {
          imageUrls[hash] = this.storeAsset(Buffer.from(image.base64, "base64"), image.format);
        }
      } catch (err: any) {
        this.ctx.log.warn("get_design_context: assets skipped:", err?.message ?? err);
      }
    }

    const { code, missingAssets } = buildReactCode({
      nodes,
      textStyleCss: result?.textStyleCss ?? {},
      svgUrls,
      imageUrls,
      codeConnect: disableCodeConnect ? undefined : this.ctx.codeConnectMap,
    });

    const notes = [
      "React + Tailwind generated from the Figma layers: a reference to adapt to this project's " +
        "components, tokens and conventions, not code to paste. Sizes are Figma's pixels; " +
        "data-node-id is the layer's id.",
    ];
    if (Object.keys(svgUrls).length || Object.keys(imageUrls).length) {
      notes.push(
        `Asset URLs are served by this app on this machine and expire in ${ASSET_TTL_MS / 60_000} minutes: download the ones you keep.`,
      );
    }
    if (missingAssets) {
      notes.push(
        `${missingAssets} vector group(s) or image fill(s) have no URL (over the cap of ${DESIGN_ASSETS_MAX.svgs} SVGs / ${DESIGN_ASSETS_MAX.images} images, or the export failed): download_assets on the layer returns them.`,
      );
    }
    const legend = String(result?.legendForCode ?? "").trim();
    return `${code}\n${notes.join("\n")}\n${legend ? `\n${legend}\n` : ""}`;
  }

  // ── Tool: get_motion_context ─────────────────────────────────────────────

  public async toolGetMotionContext(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const result = await this.exec(MOTION_CONTEXT_SCRIPT(nodeId, args.recursive === true));
    if (!result) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (result.error) return toolError(result.error);
    // Compact: a recursive read of an animated screen is mostly braces otherwise.
    return toolResult(JSON.stringify(result));
  }

  // ── Tool: get_metadata ───────────────────────────────────────────────────

  public async toolGetMetadata(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const depth = typeof args.depth === "number" ? args.depth : 8;

    const script = METADATA_XML_SCRIPT(nodeId, depth);
    const raw = await this.exec(script);

    let result: any;
    try {
      result = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return toolError("Failed to deserialize metadata response");
    }

    if (result?.error) {
      return toolError(result.error);
    }

    return toolResult(result.xml ?? "");
  }

  // ── Tool: get_file_info ──────────────────────────────────────────────────

  public async toolGetFileInfo() {
    const result = await this.exec(FILE_INFO_SCRIPT);

    if (result?.error) {
      return toolError(result.error);
    }

    return toolResult(safeStringify(result));
  }

  // ── Tool: get_screenshot ─────────────────────────────────────────────────

  public async toolGetScreenshot(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const scale = typeof args.scale === "number" ? Math.min(4, Math.max(0.01, args.scale)) : null;
    const contentsOnly = args.contentsOnly === true;
    const savePath = args.savePath ? String(args.savePath) : null;
    // Figma's remote parameter. Inline is already the default here, so only an
    // explicit false changes anything: the PNG is saved and its path returned.
    const inline =
      typeof args.enableBase64Response === "boolean" ? args.enableBase64Response : null;
    // Caps the longer edge whether or not `scale` is given, and at
    // INLINE_MAX_EDGE when the image goes back in the response (#93).
    const fullCap = screenshotEdgeCap(args.maxDimension, scale);
    const maxDimension = screenshotEdgeCap(
      args.maxDimension,
      scale,
      screenshotGoesInline(savePath, inline),
    );
    const inlineCapped = maxDimension < fullCap;
    const unseen = savePath ? this.savePathProblem(savePath) : null;
    if (unseen) return toolError(unseen);

    // Try Plugin API exportAsync first
    const script = SCREENSHOT_SCRIPT(nodeId, { scale, maxDimension, contentsOnly });
    const result = await this.exec(script);

    if (result?.error) {
      this.ctx.log.warn("Plugin API export failed:", result.error);

      // The capturePage fallback grabs the whole editor window: canvas, layers
      // panel, toolbar and all. That is a reasonable stand-in for "screenshot
      // what I'm looking at", and no substitute whatsoever for "export node X"
      // — it ignores `scale` and returns the same image for every node asked
      // for. Returning it as a success turned a batch of node exports into a
      // pile of byte-identical window captures that all reported `savedTo`.
      if (nodeId) {
        return toolError(
          `Could not export node ${nodeId}: ${result.error}. ` +
            "Screenshot not saved. Retry once the file is fully loaded, or call " +
            "get_screenshot without a nodeId to capture the visible window instead.",
        );
      }

      this.ctx.log.warn("Falling back to capturePage for the visible window");
      return this.capturePageFallback(
        savePath,
        inline,
        maxDimension,
        result.noSelection
          ? "Nothing is selected, so this is a capture of the whole window, not a node export. Select a node or pass a nodeId to export it. `scale` was not applied."
          : `${result.error}. This is a capture of the whole window, not a node export. \`scale\` was not applied.`,
      );
    }

    if (result?.base64) {
      const { width, height, original_width, original_height, requestedScale, scaleCappedBy } =
        result;
      return this.buildScreenshotResponse(
        result.base64,
        result.nodeId,
        result.nodeName,
        savePath,
        {
          width,
          height,
          original_width,
          original_height,
          scale: result.scale,
          requestedScale,
          scaleCappedBy,
          ...(inlineCapped && Math.max(width ?? 0, height ?? 0) >= maxDimension
            ? {
                note:
                  `Capped at ${INLINE_MAX_EDGE} px on the longer edge because it is sent inline ` +
                  "(Claude rejects larger images in many-image conversations). " +
                  "Pass a savePath for the full size.",
              }
            : {}),
        },
        inline,
      );
    }

    return toolError("Screenshot export returned no data");
  }

  /**
   * Build an MCP response: the image inline, or — when `savePath` was written —
   * only where it went. An agent that asks for a file reads that file; sending
   * the same PNG inline as well made it pay for the image twice (the
   * 2026-11-06 benchmark runs did exactly that). Figma's remote server likewise
   * hands large screenshots over by URL instead of inline.
   *
   * Nothing over INLINE_IMAGE_MAX_BASE64 goes inline (#93): MCP clients reject
   * responses over 16 MiB, and the agent got a transport error it could not
   * act on. Such an image is written to the export directory instead and its
   * path returned, the same as `enableBase64Response: false`.
   */
  private async buildScreenshotResponse(
    base64: string,
    nodeId: string,
    nodeName: string,
    savePath: string | null,
    extraMeta?: Record<string, unknown>,
    inline: boolean | null = null,
  ) {
    type ContentItem = { type: string; data?: string; mimeType?: string; text?: string };
    const content: ContentItem[] = [];

    const meta: Record<string, unknown> = { nodeId, nodeName, ...extraMeta };
    const tooLarge = base64.length > INLINE_IMAGE_MAX_BASE64;

    if (savePath) {
      await this.writeScreenshot(base64, savePath, meta);
    } else if (tooLarge || inline === false) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const slug = (nodeId || "window").replace(/[^A-Za-z0-9]+/g, "-");
      await this.writeScreenshot(
        base64,
        path.join("mcp-screenshots", `${stamp}-${slug}.png`),
        meta,
      );
    }

    const sendInline = !meta.savedTo || inline === true;
    if (sendInline && tooLarge) {
      return toolError(
        `The screenshot is ${mib(base64.length)} as base64, over the ${mib(INLINE_IMAGE_MAX_BASE64)} ` +
          "that can be sent inline (MCP clients reject responses over 16 MiB)" +
          (meta.saveError ? `, and it could not be saved either (${meta.saveError})` : "") +
          `. Pass a smaller maxDimension (default ${SCREENSHOT_DEFAULT_EDGE}) or a savePath.`,
      );
    }
    if (meta.savedTo && !sendInline) {
      meta.note = tooLarge
        ? `Too large to send inline (${mib(base64.length)} as base64, limit ` +
          `${mib(INLINE_IMAGE_MAX_BASE64)}), so it was saved instead: open savedTo to look at it.`
        : "Saved, not sent inline: open savedTo to look at it.";
    }
    if (sendInline) content.push({ type: "image", data: base64, mimeType: "image/png" });
    content.push({ type: "text", text: JSON.stringify(meta, null, 2) });
    return { content };
  }

  /** Write a screenshot to `savePath`; record savedTo (and resolvedFrom) or saveError in meta. */
  private async writeScreenshot(base64: string, savePath: string, meta: Record<string, unknown>) {
    // Resolving can throw too (app.getPath), so it sits inside the try: a
    // failure there is a saveError, not a failed tool call.
    let absPath = savePath;
    try {
      absPath = this.resolveSavePath(savePath);
      if (!path.isAbsolute(savePath)) {
        // Say so explicitly: the caller's idea of "here" is not the app's.
        meta.resolvedFrom = this.ctx.getSaveBaseDir();
      }
      // Async FS so a slow disk doesn't block the Electron main thread.
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
      await fs.promises.writeFile(absPath, Buffer.from(base64, "base64"));
      meta.savedTo = absPath;
      this.ctx.log.info(`get_screenshot saved ${absPath}`);
    } catch (e: any) {
      meta.saveError = `${absPath}: ${e.message}`;
      this.ctx.log.error(`get_screenshot could not write ${absPath}: ${e.message}`);
    }
  }

  /**
   * Absolute path for a requested `savePath`. A relative one resolves against
   * the app's export directory — see ToolContext.getSaveBaseDir for why not
   * `process.cwd()`.
   */
  private resolveSavePath(savePath: string): string {
    // Agents write "~/Downloads/x.png"; no shell expands it here, and resolved
    // as relative it became "<export dir>/~/Downloads/x.png".
    if (savePath === "~" || savePath.startsWith("~/")) {
      return path.join(os.homedir(), savePath.slice(1));
    }
    if (path.isAbsolute(savePath)) return savePath;
    return path.resolve(this.ctx.getSaveBaseDir(), savePath);
  }

  /**
   * Why the caller would never see a file written at `savePath`, or null.
   * Under Flatpak `/tmp/x.png` is written fine and reported as saved, but it
   * lands in the sandbox's private `/tmp`, which the host cannot see (#92).
   * Checked before any work is done: the AI tools spend credits first.
   */
  private savePathProblem(savePath: string): string | null {
    const visible = this.ctx.isHostVisible;
    if (!visible) return null;
    let absPath: string;
    try {
      absPath = this.resolveSavePath(savePath);
    } catch {
      return null; // reported as a saveError where the write happens
    }
    if (visible(absPath)) return null;
    return (
      `savePath ${absPath} is inside the Flatpak sandbox: a file written there is not ` +
      "visible outside the app (the sandbox has its own /tmp and home). Use a path in your " +
      "Downloads or Documents folder, or a relative path, which is saved under " +
      `${this.ctx.getSaveBaseDir()}.`
    );
  }

  /**
   * Fallback: Electron's capturePage on the webContents — the whole visible
   * window, not a node. Only reached when no nodeId was asked for; the result
   * is marked so a caller can tell it apart from a real node export. The
   * longer edge is capped at `maxDimension` like a node export: a window on a
   * HiDPI screen is several thousand pixels wide.
   */
  private async capturePageFallback(
    savePath: string | null,
    inline: boolean | null,
    maxDimension: number,
    degraded: string,
  ) {
    const view = this.ctx.viewProvider.getActiveTabView();
    if (!view) return toolError("No active Figma view");
    // A tab that is not in front has nothing on screen to capture
    // (capturePage rejects with UnknownVizError), and raising it would
    // interrupt the user. Say what does work instead.
    if (!view.getVisible()) {
      return toolError(
        `${degraded} The tab is in the background, so there is no window to capture either. ` +
          "Pass a nodeId: a node export works in a background tab.",
      );
    }

    let image = await view.webContents.capturePage();
    const { width, height } = image.getSize();
    const fit = maxDimension / Math.max(width, height, 1);
    if (fit < 1) {
      image = image.resize({
        width: Math.max(1, Math.round(width * fit)),
        height: Math.max(1, Math.round(height * fit)),
        quality: "good",
      });
    }
    const size = image.getSize();
    return this.buildScreenshotResponse(
      image.toPNG().toString("base64"),
      "",
      "canvas (capturePage fallback)",
      savePath,
      {
        degraded,
        width: size.width,
        height: size.height,
        original_width: width,
        original_height: height,
      },
      inline,
    );
  }

  // ── Tool: get_variable_defs ──────────────────────────────────────────────

  public async toolGetVariableDefs(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const result = await this.exec(VARIABLE_DEFS_SCRIPT(nodeId));
    if (result?.error) return toolError(result.error);
    return toolResult(String(result?.text ?? ""));
  }

  // ── Tool: get_code_connect_map ───────────────────────────────────────────

  public toolGetCodeConnectMap(args: Record<string, unknown> = {}) {
    const onlyNode = normalizeNodeId(args.nodeId);
    const label = typeof args.label === "string" && args.label ? args.label.toLowerCase() : null;
    const map: Record<string, { codeConnectSrc: string; codeConnectName: string; label?: string }> =
      {};
    for (const [nodeId, entry] of this.ctx.codeConnectMap) {
      if (onlyNode && nodeId !== onlyNode) continue;
      if (label && entry.label && entry.label.toLowerCase() !== label) continue;
      map[nodeId] = {
        codeConnectSrc: entry.codeConnectSrc,
        codeConnectName: entry.codeConnectName,
        ...(entry.label ? { label: entry.label } : {}),
      };
    }
    const count = Object.keys(map).length;

    return toolResult(
      JSON.stringify(
        {
          mappings: map,
          count,
          ...(onlyNode && count === 0
            ? { hint: "No mapping added for this node; get_code_connect reads published ones." }
            : {}),
        },
        null,
        2,
      ),
    );
  }

  // ── Tool: get_figjam ─────────────────────────────────────────────────────

  public async toolGetFigjam(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const script = FIGJAM_SCRIPT(nodeId);
    const result = await this.exec(script);

    if (result?.error) {
      return toolError(result.error);
    }

    // Try to capture screenshots of top nodes
    const screenshots: Record<string, string> = {};
    if (args.includeImagesOfNodes !== false && result.nodeIds?.length > 0) {
      for (const nid of result.nodeIds.slice(0, 5)) {
        try {
          const ssScript = SCREENSHOT_SCRIPT(nid, {
            scale: 1,
            maxDimension: 1024,
            contentsOnly: false,
          });
          const ssResult = await this.exec(ssScript);
          if (ssResult?.base64) {
            const buffer = Buffer.from(ssResult.base64, "base64");
            const assetId = `${crypto.randomUUID()}.png`;
            this.ctx.assetStore.set(assetId, { data: buffer, contentType: "image/png" });
            setTimeout(() => this.ctx.assetStore.delete(assetId), 10 * 60 * 1000);
            screenshots[nid] = `http://${MCP_HOST}:${this.ctx.getPort()}/assets/${assetId}`;
          }
        } catch {
          /* skip */
        }
      }
    }

    let xml = result.xml ?? "";
    if (Object.keys(screenshots).length > 0) {
      xml += "\n<!-- Node Screenshots -->\n";
      for (const [nid, url] of Object.entries(screenshots)) {
        xml += `<!-- node="${nid}" screenshot="${url}" -->\n`;
      }
    }

    return toolResult(xml);
  }

  // ── Tool: generate_diagram ───────────────────────────────────────────────

  public async toolGenerateDiagram(args: Record<string, unknown>) {
    const mermaid = args.mermaid as string;
    if (!mermaid) {
      return toolError("Missing required field: mermaid or mermaidSyntax (Mermaid diagram syntax)");
    }

    const { nodes, edges } = parseMermaid(mermaid);
    if (nodes.length === 0) {
      return toolError("Could not parse any nodes from the Mermaid syntax.");
    }

    const nodesWithEdges = nodes.map((n) => ({
      ...n,
      _edges: edges.filter((e) => e.from === n.id),
    }));
    const nodesJson = JSON.stringify(nodesWithEdges);
    const script = GENERATE_DIAGRAM_SCRIPT(nodesJson);
    const result = await this.exec(script);

    if (result?.error) {
      return toolError(result.error);
    }

    return toolResult(
      JSON.stringify(
        {
          success: true,
          nodesCreated: result.nodesCreated,
          connectorsCreated: result.connectorsCreated,
          message: `Created ${result.nodesCreated} nodes and ${result.connectorsCreated} connectors in FigJam.`,
        },
        null,
        2,
      ),
    );
  }

  // ── Tool: add_code_connect_map ───────────────────────────────────────────

  public toolAddCodeConnectMap(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const codeConnectSrc = args.codeConnectSrc as string;
    const codeConnectName = args.codeConnectName as string;
    const label = typeof args.label === "string" && args.label ? args.label : undefined;

    if (!nodeId || !codeConnectSrc || !codeConnectName) {
      return toolError(
        "Missing required fields: nodeId, codeConnectSrc (or source), codeConnectName (or componentName)",
      );
    }

    this.ctx.codeConnectMap.set(nodeId, { nodeId, codeConnectSrc, codeConnectName, label });
    this.ctx.log.info(
      "Code Connect mapping added:",
      nodeId,
      "→",
      codeConnectName,
      `(${codeConnectSrc})`,
    );

    return toolResult(
      JSON.stringify(
        {
          success: true,
          nodeId,
          codeConnectSrc,
          codeConnectName,
          ...(label ? { label } : {}),
          totalMappings: this.ctx.codeConnectMap.size,
        },
        null,
        2,
      ),
    );
  }

  // ── Tool: create_design_system_rules ─────────────────────────────────────

  public async toolCreateDesignSystemRules(args: Record<string, unknown>) {
    const techStack = (args.techStack as string) || "Not specified";
    const componentLibraryPath = (args.componentLibraryPath as string) || "Not specified";

    // Collect design system data from Figma
    const result = await this.exec(DESIGN_SYSTEM_RULES_SCRIPT);

    if (result?.error) {
      return toolError(result.error);
    }

    // Format as a design system rules document
    const lines: string[] = [
      `# Design System Rules — ${result.fileName}`,
      "",
      `> Auto-generated from Figma file "${result.fileName}"`,
      "",
      "## Tech Stack",
      `- Framework: ${techStack}`,
      `- Component Library: ${componentLibraryPath}`,
      "",
    ];

    // Variables/tokens
    if (result.collections?.length > 0) {
      lines.push("## Design Tokens (Variables)", "");
      for (const coll of result.collections) {
        lines.push(`### ${coll.name}`, `Modes: ${coll.modes.join(", ")}`, "");
        lines.push("| Token | Type | Values |", "|-------|------|--------|");
        for (const v of coll.variables.slice(0, 50)) {
          const values = Object.entries(v.values || {})
            .map(([mode, val]: [string, any]) => `${mode}: ${JSON.stringify(val)}`)
            .join("; ");
          lines.push(`| \`${v.name}\` | ${v.type} | ${values} |`);
        }
        lines.push("");
      }
    }

    // Styles
    if (result.styles?.length > 0) {
      lines.push("## Styles", "");
      lines.push("| Name | Type | Description |", "|------|------|-------------|");
      for (const s of result.styles.slice(0, 50)) {
        lines.push(`| \`${s.name}\` | ${s.type} | ${s.description ?? "—"} |`);
      }
      lines.push("");
    }

    // Components
    if (result.components?.length > 0) {
      lines.push("## Components", "");
      for (const comp of result.components) {
        lines.push(`- **${comp.name}** (${comp.type})`);
        if (comp.properties && Object.keys(comp.properties).length > 0) {
          for (const [propName, propDef] of Object.entries(comp.properties) as [string, any][]) {
            lines.push(`  - \`${propName}\`: ${propDef?.type ?? "unknown"}`);
          }
        }
      }
      lines.push("");
    }

    // Code Connect mappings
    if (this.ctx.codeConnectMap.size > 0) {
      lines.push("## Code Connect Mappings", "");
      lines.push("| Figma Node ID | Component | File |", "|---------------|-----------|------|");
      for (const [_, entry] of this.ctx.codeConnectMap) {
        lines.push(
          `| ${entry.nodeId} | \`${entry.codeConnectName}\` | \`${entry.codeConnectSrc}\` |`,
        );
      }
      lines.push("");
    }

    lines.push(
      "## Usage Instructions",
      "",
      "Save this file to your project's `rules/` or `.cursor/rules/` directory.",
      "Your AI coding assistant will use these rules to generate code that matches",
      "your design system's tokens, styles, and component structure.",
      "",
    );

    return toolResult(lines.join("\n"));
  }

  // ── Tool: search_design_system ──────────────────────────────────────────

  public async toolSearchDesignSystem(args: Record<string, unknown>) {
    if (args.queries !== undefined) {
      const parsed = parseDesignSystemQueries(args.queries);
      if (typeof parsed === "string") return toolError(parsed);
      const keys = Array.isArray(args.includeLibraryKeys)
        ? args.includeLibraryKeys.filter((k): k is string => typeof k === "string")
        : null;
      const result = await this.exec(
        SEARCH_DESIGN_SYSTEM_QUERIES_SCRIPT(
          JSON.stringify(parsed),
          JSON.stringify(keys?.length ? keys : null),
        ),
      );
      if (result?.error) return toolError(result.error);
      return toolResult(safeStringify(result, 0));
    }

    // Legacy single `query`: every entity, the original response shape.
    const query = (args.query as string) || "";
    if (!query)
      return toolError("Pass `queries`: [{ entity: 'component' | 'variable' | 'style', query }].");

    const result = await this.exec(SEARCH_DESIGN_SYSTEM_SCRIPT(query));
    if (result?.error) return toolError(result.error);
    return toolResult(safeStringify(result));
  }

  // ── Tool: use_figma (write) ─────────────────────────────────────────────

  public async toolUseFigma(args: Record<string, unknown>) {
    if (typeof args.code === "string") return this.runUseFigmaCode(args.code, args.description);

    const action = args.action as string;
    const params = args.params as Record<string, unknown>;
    if (!action)
      return toolError("Pass `code` (Plugin API JavaScript), or the legacy `action` + `params`.");
    if (!params) return toolError("params is required");

    const paramsJson = JSON.stringify(params);
    const result = await this.exec(USE_FIGMA_SCRIPT(action, paramsJson));
    if (result?.error) return toolError(result.error);
    return toolResult(safeStringify(result));
  }

  /** use_figma with `code`: see scripts/useFigmaCode.ts for the contract. */
  private async runUseFigmaCode(code: string, description: unknown) {
    if (!code.trim()) return toolError("code is empty");
    if (code.length > USE_FIGMA_MAX_CODE_CHARS) {
      return toolError(
        `code is ${code.length} characters; the limit is ${USE_FIGMA_MAX_CODE_CHARS}. Split the work into several calls.`,
      );
    }
    const syntaxError = checkUseFigmaSyntax(code);
    if (syntaxError) {
      return toolError(
        `SyntaxError: ${syntaxError}. Nothing was run. The code is the body of an async function: use top-level await and return, no wrapping IIFE.`,
      );
    }
    if (typeof description === "string" && description) {
      this.ctx.log.info(`use_figma: ${description.slice(0, 200)}`);
    }

    const out = await this.exec(USE_FIGMA_CODE_SCRIPT(code));
    if (!out || typeof out !== "object") {
      return toolError(
        "The Figma tab returned nothing. It may be reloading; retry once it has loaded.",
      );
    }
    if (typeof out.error === "string") {
      const parts = [out.error];
      if (out.rolledBack) {
        parts.push(
          "Any changes the script made before the error were undone; the file is as it was.",
        );
      } else if (out.note) {
        parts.push(out.note);
      }
      return toolError(parts.join(" "));
    }
    const text = out.truncated
      ? `${out.result}\n\n[truncated: the result was ${out.length} characters; return less, e.g. ids instead of whole objects]`
      : (out.result ?? "null");
    return useFigmaContent(text, out);
  }

  // ── Tool: create_new_file (write) ────────────────────────────────────────

  /**
   * A real new file, like Figma's remote create_new_file (this used to add a
   * page; use_figma with figma.createPage() does that now). The file is
   * created the way the app's own "New design file" button does it — a tab on
   * figma.com/<editor>/new — and lands in the drafts of the account's current
   * team. Figma gives it a key once the editor has saved it, which is what
   * this waits for; then it is renamed through the web app's own endpoint,
   * since figma.root.name is read-only in the page.
   */
  public async toolCreateNewFile(args: Record<string, unknown>) {
    const open = this.ctx.viewProvider.openNewFileTab?.bind(this.ctx.viewProvider);
    if (!open) return toolError("Creating files needs an app window; none is open.");
    const editorType = (args.editorType as string) || "design";
    const path = NEW_FILE_PATHS[editorType];
    if (!path)
      return toolError(`editorType must be one of ${Object.keys(NEW_FILE_PATHS).join(", ")}`);
    const fileName = String(args.fileName ?? args.name ?? "").trim();

    const url = await open(`https://www.figma.com/${path}/new`);
    const fileKey = fileKeysOfUrl(url)[0];
    if (!fileKey) return toolError(`The new file opened but has no key yet (${url}).`);

    const result: Record<string, unknown> = { fileKey, url: url.split("?")[0], editorType };
    if (fileName) {
      const renamed = await this.ctx.viewProvider.executeInBrowserView(
        RENAME_FILE_SCRIPT(fileKey, fileName),
        fileKey,
      );
      if (renamed?.ok) result.fileName = fileName;
      else result.renameError = renamed?.error ?? "rename failed";
    }
    if (args.planKey || args.projectId) {
      result.note =
        "planKey/projectId are not applied: the file is created in your drafts, like the app's New file button. Move it in Figma if needed.";
    }
    return toolResult(safeStringify(result));
  }

  // ── Tool: whoami (read) ──────────────────────────────────────────────────

  public async toolWhoami() {
    const result = await this.exec(WHOAMI_SCRIPT);
    if (!result) return toolError("The Figma tab returned nothing; it may still be loading.");
    return toolResult(safeStringify(result));
  }

  // ── Libraries and Code Connect (read) ────────────────────────────────────

  private async textTool(script: string) {
    const out = await this.exec(script);
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return toolResult(String(out.text));
  }

  public toolListLibraries() {
    return this.textTool(LIST_LIBRARIES_SCRIPT);
  }

  public toolGetLibraryStyles(args: Record<string, unknown>) {
    const library = typeof args.library === "string" ? args.library.trim() : "";
    if (!library) return toolError("library is required: a name from list_libraries");
    return this.textTool(
      LIBRARY_STYLES_SCRIPT(library, typeof args.query === "string" ? args.query.trim() : ""),
    );
  }

  public toolGetLibraryUpdates() {
    return this.textTool(LIBRARY_UPDATES_SCRIPT);
  }

  public toolGetCodeConnect(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    if (!nodeId)
      return toolError("nodeId is required: an instance or a frame containing instances");
    return this.textTool(
      CODE_CONNECT_SCRIPT(nodeId, typeof args.label === "string" && args.label ? args.label : null),
    );
  }

  // ── Figma AI tier: agent, images, credits ────────────────────────────────

  public async toolFigmaAgentPrompt(args: Record<string, unknown>) {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) return toolError("prompt is required");
    const timeoutMs =
      Math.min(
        900,
        Math.max(
          10,
          typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : AGENT_WAIT_SECONDS,
        ),
      ) * 1000;
    const nodeIds = Array.isArray(args.nodeIds)
      ? args.nodeIds.map((n) => normalizeNodeId(n)).filter((n): n is string => !!n)
      : [];
    const out = await this.exec(
      FIGMA_AGENT_PROMPT_SCRIPT({
        prompt,
        threadId: typeof args.threadId === "string" && args.threadId ? args.threadId : null,
        selectedNodeIds: nodeIds,
        title: typeof args.title === "string" && args.title ? args.title : null,
        timeoutMs,
      }),
      timeoutMs + 30_000,
    );
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return toolResult(formatAgentExchange(out));
  }

  public async toolFigmaAgentThreads() {
    const out = await this.exec(FIGMA_AGENT_THREADS_SCRIPT);
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return toolResult(String(out.text));
  }

  public async toolFigmaAgentRead(args: Record<string, unknown>) {
    const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
    if (!threadId) return toolError("threadId is required (figma_agent_threads lists them)");
    const last = typeof args.last === "number" ? args.last : 3;
    const out = await this.exec(FIGMA_AGENT_READ_SCRIPT(threadId, last));
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    const body = (out.exchanges as any[])
      .map(
        (ex, i) =>
          `── exchange ${out.total - out.exchanges.length + i + 1} of ${out.total} ──\n` +
          formatAgentExchange({ ...ex, prompt: ex.prompt }),
      )
      .join("\n\n");
    return toolResult(`Thread ${threadId}\n${body}`);
  }

  public async toolFigmaAiCredits() {
    const out = await this.exec(FIGMA_AI_CREDITS_SCRIPT);
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return toolResult(safeStringify(out, 0));
  }

  public async toolFigmaAiGenerateImage(args: Record<string, unknown>) {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) return toolError("prompt is required");
    const unseen = this.aiSavePathProblem(args.savePath);
    if (unseen) return toolError(unseen);
    const dim = (v: unknown) =>
      typeof v === "number" && v > 0 ? Math.min(4096, Math.max(64, Math.round(v))) : 1024;
    const model = typeof args.model === "string" && args.model ? args.model : DEFAULT_IMAGE_MODEL;
    const out = await this.exec(
      FIGMA_AI_GENERATE_IMAGE_SCRIPT({
        prompt,
        negativePrompt: typeof args.negativePrompt === "string" ? args.negativePrompt : null,
        width: dim(args.width),
        height: dim(args.height),
        model,
        seed: typeof args.seed === "number" ? Math.round(args.seed) : null,
        place: args.placeOnCanvas !== false,
        nodeId: normalizeNodeId(args.nodeId),
        previewMax: 512,
      }),
      180_000,
    );
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return this.aiImageResponse(out, args.savePath, prompt);
  }

  public async toolFigmaAiEditImage(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    if (!nodeId) return toolError("nodeId is required: a layer with an image fill");
    const ops = ["edit", "expand", "remove_background", "upscale", "vectorize"] as const;
    const operation = ops.find((o) => o === args.operation);
    if (!operation) return toolError(`operation must be one of ${ops.join(", ")}`);
    const unseen = this.aiSavePathProblem(args.savePath);
    if (unseen) return toolError(unseen);
    const e = (args.expand ?? {}) as Record<string, unknown>;
    const px = (v: unknown) => (typeof v === "number" && v > 0 ? Math.round(v) : 0);
    const editArgs: EditImageArgs = {
      nodeId,
      operation,
      prompt: typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : null,
      model: typeof args.model === "string" && args.model ? args.model : DEFAULT_IMAGE_MODEL,
      expand:
        operation === "expand"
          ? { top: px(e.top), right: px(e.right), bottom: px(e.bottom), left: px(e.left) }
          : null,
      scale: args.scale === 4 ? 4 : 2,
      replace: args.replace === true,
      previewMax: 512,
    };
    const out = await this.exec(FIGMA_AI_EDIT_IMAGE_SCRIPT(editArgs), 180_000);
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return this.aiImageResponse(out, args.savePath, `${operation}-${nodeId}`);
  }

  /** savePathProblem for the AI tools, whose savePath is optional and untyped. */
  private aiSavePathProblem(savePathArg: unknown): string | null {
    return typeof savePathArg === "string" && savePathArg
      ? this.savePathProblem(savePathArg)
      : null;
  }

  /** Save what Figma AI made to disk; answer with a small preview and the facts. */
  private async aiImageResponse(out: any, savePathArg: unknown, label: string) {
    const isSvg = typeof out.svg === "string";
    const slug =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "image";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const requested = typeof savePathArg === "string" && savePathArg ? savePathArg : null;
    const absPath = this.resolveSavePath(
      requested ?? path.join("figma-ai", `${stamp}-${slug}.${isSvg ? "svg" : "png"}`),
    );
    const meta: Record<string, unknown> = {
      ms: out.ms,
      model: out.model,
      placed: out.placed ?? undefined,
      creditsBefore: out.creditsBefore,
      creditsAfter: out.creditsAfter,
      creditsSpent:
        typeof out.creditsBefore === "number" && typeof out.creditsAfter === "number"
          ? out.creditsBefore - out.creditsAfter
          : undefined,
    };
    try {
      await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
      await fs.promises.writeFile(absPath, isSvg ? out.svg : Buffer.from(out.base64, "base64"));
      meta.savedTo = absPath;
    } catch (e: any) {
      meta.saveError = `${absPath}: ${e.message}`;
    }
    const content: { type: string; data?: string; mimeType?: string; text?: string }[] = [];
    if (out.preview) content.push({ type: "image", data: out.preview, mimeType: "image/jpeg" });
    content.push({ type: "text", text: safeStringify(meta, 0) });
    return { content };
  }

  // ── Tool: get_comments / get_versions (read) ─────────────────────────────

  public async toolGetComments(args: Record<string, unknown>) {
    const parsed = parseCommentFilters(args);
    if ("error" in parsed) return toolError(parsed.error);
    const { filters } = parsed;
    const out = await this.exec(COMMENTS_LIST_SCRIPT(filters.nodeId));
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    const all = normalizeComments(out.comments);
    // Figma's client takes read state from LiveGraph (CommentReadStatus:
    // allReadAt, readComments, unreadComments); the REST list has none and no
    // REST endpoint answers it (bundle, 2026-11-20). A comment that does carry
    // is_unread is honoured by the filter.
    if (filters.unreadOnly && all.length && all.every((c) => c.unread === null))
      return toolError(
        "unreadOnly: figma.com's comment list carries no read state, so unread comments cannot " +
          "be told apart here. Call again without unreadOnly.",
      );
    const result = filterComments(all, filters, { node: out.node ?? null });
    let text = formatComments(result, filters, out.names ?? {}, all.length);
    if (filters.nodeId && out.nodeError)
      text += `\nNote: ${out.nodeError} Only threads pinned to it by id were matched.`;
    return toolResult(text);
  }

  /** Every comment of the tab's file, normalized, and who is signed in. */
  private async loadComments() {
    const out = await this.exec(COMMENTS_LIST_SCRIPT(null));
    if (!out) return { error: "The Figma tab returned nothing; it may still be loading." };
    if (out.error) return { error: String(out.error) };
    return { all: normalizeComments(out.comments), me: out.me ? String(out.me) : null };
  }

  private async writeComment(req: CommentWrite) {
    const out = await this.exec(COMMENT_WRITE_SCRIPT(req));
    if (!out) return { error: "The Figma tab returned nothing; it may still be loading." };
    if (out.error) return { error: String(out.error) };
    return { meta: out.meta ?? null };
  }

  public async toolPostComment(args: Record<string, unknown>) {
    const msg = checkMessage(args.message);
    if ("error" in msg) return toolError(msg.error);
    const nodeId = normalizeCommentNodeId(args.nodeId);
    const pageId = normalizeCommentNodeId(args.pageId);
    const offset = readPoint(args.offset);
    if (offset && "error" in offset) return toolError(`offset: ${offset.error}`);
    const hasPoint = args.x !== undefined || args.y !== undefined;
    let point: { x: number; y: number } | null = null;
    if (hasPoint) {
      const p = readPoint({ x: args.x, y: args.y });
      if (!p || "error" in p) return toolError("x and y must both be numbers");
      point = p;
    }
    if (!nodeId && !point) return toolError("Pass nodeId, or x and y, for where the thread goes.");
    if (nodeId && point) return toolError("Pass nodeId (with offset) or x and y, not both.");

    const anchor = await this.exec(COMMENT_ANCHOR_SCRIPT(nodeId, pageId));
    if (!anchor) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (anchor.error) return toolError(anchor.error);
    const clientMeta = anchor.node
      ? buildClientMeta({ node: anchor.node, offset: offset as { x: number; y: number } | null })
      : buildClientMeta({ point: point!, pageId: String(anchor.pageId) });

    const out = await this.writeComment({
      method: "POST",
      suffix: "",
      stamp: true,
      body: {
        message_meta: messageMetaOf(msg.message),
        attachments: [],
        client_meta: clientMeta,
        page_id: clientMeta.page_id,
      },
    });
    if ("error" in out) return toolError(out.error);
    const id = out.meta?.id;
    return toolResult(
      safeStringify({
        threadId: id !== undefined && id !== null ? String(id) : null,
        pinnedTo: anchor.node
          ? { nodeId: anchor.node.id, name: anchor.node.name, pageId: clientMeta.page_id }
          : { x: clientMeta.x, y: clientMeta.y, pageId: clientMeta.page_id },
      }),
    );
  }

  public async toolReplyComment(args: Record<string, unknown>) {
    const msg = checkMessage(args.message);
    if ("error" in msg) return toolError(msg.error);
    const threadId =
      args.threadId === undefined || args.threadId === null ? "" : String(args.threadId);
    if (!threadId) return toolError("threadId is required");
    const loaded = await this.loadComments();
    if ("error" in loaded) return toolError(loaded.error);
    const target = checkCommentTarget(loaded.all, threadId, "reply", loaded.me);
    if ("error" in target) return toolError(target.error);
    const out = await this.writeComment({
      method: "POST",
      suffix: `/${encodeURIComponent(threadId)}`,
      stamp: true,
      body: { message_meta: messageMetaOf(msg.message), attachments: [] },
    });
    if ("error" in out) return toolError(out.error);
    const id = out.meta?.id;
    return toolResult(
      safeStringify({ threadId, replyId: id !== undefined && id !== null ? String(id) : null }),
    );
  }

  public async toolResolveComment(args: Record<string, unknown>) {
    const threadId =
      args.threadId === undefined || args.threadId === null ? "" : String(args.threadId);
    if (!threadId) return toolError("threadId is required");
    const resolve = args.resolved !== false;
    const loaded = await this.loadComments();
    if ("error" in loaded) return toolError(loaded.error);
    const target = checkCommentTarget(loaded.all, threadId, "resolve", loaded.me);
    if ("error" in target) return toolError(target.error);
    if (Boolean(target.comment.resolvedAt) === resolve)
      return toolResult(`Thread #${threadId} is already ${resolve ? "resolved" : "open"}.`);
    const out = await this.writeComment({
      method: "PUT",
      suffix: `/${encodeURIComponent(threadId)}`,
      body: { resolved_at: resolve ? "true" : "false" },
    });
    if ("error" in out) return toolError(out.error);
    return toolResult(`Thread #${threadId} ${resolve ? "resolved" : "reopened"}.`);
  }

  public async toolDeleteComment(args: Record<string, unknown>) {
    const commentId =
      args.commentId === undefined || args.commentId === null ? "" : String(args.commentId);
    if (!commentId) return toolError("commentId is required");
    const loaded = await this.loadComments();
    if ("error" in loaded) return toolError(loaded.error);
    const target = checkCommentTarget(loaded.all, commentId, "delete", loaded.me);
    if ("error" in target) return toolError(target.error);
    const out = await this.writeComment({
      method: "DELETE",
      suffix: `/${encodeURIComponent(commentId)}`,
    });
    if ("error" in out) return toolError(out.error);
    return toolResult(
      target.comment.isRoot
        ? `Thread #${commentId} deleted, with its replies.`
        : `Reply #${commentId} deleted from thread #${target.comment.threadId}.`,
    );
  }

  public async toolGetVersions(args: Record<string, unknown>) {
    const limit =
      typeof args.limit === "number"
        ? Math.min(VERSIONS_LIMIT_MAX, Math.max(1, Math.round(args.limit)))
        : VERSIONS_LIMIT_DEFAULT;
    const namedOnly = args.namedOnly === true;

    let cursor: string | null = null;
    if (args.cursor !== undefined && args.cursor !== null && args.cursor !== "") {
      if (typeof args.cursor !== "string") {
        return toolError("cursor must be a string returned as nextCursor by get_versions.");
      }
      cursor = normalizeVersionCursor(args.cursor);
      if (!cursor) {
        return toolError("Invalid version cursor — pass the exact nextCursor from get_versions.");
      }
    }

    const since = parseVersionDateBound(args.since, false);
    if (since.error) return toolError(since.error);
    const until = parseVersionDateBound(args.until, true);
    if (until.error) return toolError(until.error);
    if (since.ms !== null && until.ms !== null && since.ms > until.ms) {
      return toolError("since must be earlier than or equal to until.");
    }

    const out = (await this.exec(
      VERSIONS_SCRIPT({
        limit,
        namedOnly,
        cursor,
        sinceMs: since.ms,
        untilMs: until.ms,
      }),
    )) as VersionsScriptResult | null;
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);
    return toolResult(
      formatVersionsList(out, {
        namedOnly,
        since: typeof args.since === "string" && args.since.trim() ? args.since.trim() : undefined,
        until: typeof args.until === "string" && args.until.trim() ? args.until.trim() : undefined,
      }),
    );
  }

  private versionSweepTimer: ReturnType<typeof setTimeout> | null = null;

  private cacheKeyForVersion(fileKey: string, versionId: string, pageId: string | null): string {
    return `${fileKey}:${versionId}:${pageId ?? "*"}`;
  }

  private scheduleVersionCacheSweep(): void {
    const cache = this.ctx.versionCache;
    if (this.versionSweepTimer) {
      clearTimeout(this.versionSweepTimer);
      this.versionSweepTimer = null;
    }
    if (!cache || cache.size === 0) return;

    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of cache.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    const delay = Math.max(1000, earliest - Date.now() + 100);
    this.versionSweepTimer = setTimeout(() => {
      this.versionSweepTimer = null;
      const now = Date.now();
      for (const [k, v] of cache) {
        if (v.expiresAt <= now) cache.delete(k);
      }
      this.scheduleVersionCacheSweep();
    }, delay);
    this.versionSweepTimer.unref?.();
  }

  private readVersionCache(key: string): FigTree | null {
    const cache = this.ctx.versionCache;
    if (!cache) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      cache.delete(key);
      this.scheduleVersionCacheSweep();
      return null;
    }
    // Refresh LRU order
    cache.delete(key);
    cache.set(key, entry);
    return entry.tree;
  }

  private writeVersionCache(key: string, tree: FigTree, rawBytes: number): void {
    const cache = this.ctx.versionCache;
    if (!cache) return;
    const now = Date.now();
    for (const [k, v] of cache) {
      if (v.expiresAt < now) cache.delete(k);
    }
    cache.delete(key);
    cache.set(key, { tree, rawBytes, expiresAt: now + VERSION_CACHE_TTL_MS });

    let totalBytes = 0;
    for (const entry of cache.values()) totalBytes += entry.rawBytes;

    while (
      cache.size > VERSION_CACHE_MAX ||
      (cache.size > 1 && totalBytes > VERSION_CACHE_MAX_BYTES)
    ) {
      const oldest = cache.entries().next();
      if (oldest.done) break;
      cache.delete(oldest.value[0]);
      totalBytes -= oldest.value[1].rawBytes;
    }
    this.scheduleVersionCacheSweep();
  }

  private async loadVersionTree(
    versionId: string,
    pageId: string | null,
  ): Promise<{ tree: FigTree; fileKey: string } | { error: string }> {
    const knownKey =
      this.ctx.fileKey ?? fileKeysOfUrl(this.ctx.viewProvider.getActiveTabUrl() ?? "")[0];
    if (knownKey) {
      const hit = this.readVersionCache(this.cacheKeyForVersion(knownKey, versionId, pageId));
      if (hit) return { tree: hit, fileKey: knownKey };
    }

    const out = await this.exec(VERSION_CANVAS_SCRIPT(versionId, pageId), 60_000);
    if (!out)
      return { error: "The Figma tab returned nothing while loading the version snapshot." };
    if (out.error) return { error: String(out.error) };
    if (typeof out.base64 !== "string" || !out.fileKey) {
      return { error: `Unexpected empty snapshot for version ${versionId}.` };
    }

    try {
      const bytes = Buffer.from(out.base64, "base64");
      const decoded = decodeFigKiwi(bytes);
      const tree = buildFigTree(decoded.nodeChanges);
      this.writeVersionCache(
        this.cacheKeyForVersion(String(out.fileKey), versionId, pageId),
        tree,
        bytes.byteLength,
      );
      return { tree, fileKey: String(out.fileKey) };
    } catch (err: any) {
      return {
        error: `Failed to decode version ${versionId} snapshot: ${err?.message ?? String(err)}`,
      };
    }
  }

  public async toolGetVersionTree(args: Record<string, unknown>) {
    const versionId =
      typeof args.versionId === "string" || typeof args.versionId === "number"
        ? String(args.versionId).trim()
        : "";
    if (!versionId) return toolError("versionId is required (get one from get_versions).");

    const nodeId = normalizeNodeId(args.nodeId);
    const pageId = normalizeNodeId(args.pageId);
    const targetId = nodeId ?? pageId;
    const depth =
      typeof args.depth === "number" ? Math.min(8, Math.max(0, Math.round(args.depth))) : undefined;
    const includeDetails =
      typeof args.includeDetails === "boolean" ? args.includeDetails : undefined;

    const loaded = await this.loadVersionTree(versionId, pageId);
    if ("error" in loaded) return toolError(loaded.error);

    const text = formatVersionTree(loaded.tree, { nodeId: targetId, depth, includeDetails });
    return toolResult(`Version ${versionId}${targetId ? ` · #${targetId}` : ""}:\n${text}`);
  }

  public async toolGetVersionDiff(args: Record<string, unknown>) {
    const fromVersionId =
      typeof args.fromVersionId === "string" || typeof args.fromVersionId === "number"
        ? String(args.fromVersionId).trim()
        : "";
    if (!fromVersionId) {
      return toolError("fromVersionId is required (get version ids from get_versions).");
    }

    let toVersionId =
      typeof args.toVersionId === "string" || typeof args.toVersionId === "number"
        ? String(args.toVersionId).trim()
        : "";
    let toLabel = toVersionId;

    if (!toVersionId) {
      const latest = await this.exec(LATEST_VERSION_SCRIPT);
      if (!latest) return toolError("The Figma tab returned nothing; it may still be loading.");
      if (latest.error) return toolError(String(latest.error));
      toVersionId = String(latest.id);
      toLabel = `${toVersionId} (latest)`;
    }

    if (fromVersionId === toVersionId) {
      return toolResult(`Both versions are ${fromVersionId} — no differences.`);
    }

    const nodeId = normalizeNodeId(args.nodeId);
    const pageId = normalizeNodeId(args.pageId);
    // When pageId extracts a single page, other canvases arrive empty in the
    // snapshot — scope to pageId when no narrower nodeId was requested.
    const scopeId = nodeId ?? pageId;
    const maxChanges =
      typeof args.maxChanges === "number"
        ? Math.min(500, Math.max(1, Math.round(args.maxChanges)))
        : 100;

    const fromLoaded = await this.loadVersionTree(fromVersionId, pageId);
    if ("error" in fromLoaded) return toolError(fromLoaded.error);
    const toLoaded = await this.loadVersionTree(toVersionId, pageId);
    if ("error" in toLoaded) return toolError(toLoaded.error);

    if (scopeId && !fromLoaded.tree.byId.has(scopeId) && !toLoaded.tree.byId.has(scopeId)) {
      return toolError(`Node #${scopeId} was not found in version ${fromVersionId} or ${toLabel}.`);
    }

    const diff = diffFigTrees(fromLoaded.tree, toLoaded.tree, { nodeId: scopeId, maxChanges });
    return toolResult(formatVersionDiff(fromVersionId, toLabel, diff, scopeId));
  }

  // ── Tool: download_assets (read) ─────────────────────────────────────────

  public async toolDownloadAssets(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    if (!nodeId) return toolError("nodeId is required");
    const format = args.defaultFormat as DownloadOptions["format"] | undefined;
    if (format && !["png", "jpg", "svg", "pdf"].includes(format)) {
      return toolError("defaultFormat must be png, jpg, svg or pdf");
    }
    const scale =
      typeof args.defaultScale === "number" ? Math.min(4, Math.max(0.01, args.defaultScale)) : null;

    const out = await this.exec(DOWNLOAD_ASSETS_SCRIPT(nodeId, { format: format ?? null, scale }));
    if (!out) return toolError("The Figma tab returned nothing; it may still be loading.");
    if (out.error) return toolError(out.error);

    const store = (data: Buffer, ext: string) => this.storeAsset(data, ext);

    const response = {
      nodeId: out.nodeId,
      nodeName: out.nodeName,
      export: {
        url: store(Buffer.from(out.export.base64, "base64"), out.export.format),
        format: out.export.format,
        scale: out.export.scale,
      },
      rawImages: (out.rawImages ?? []).map((img: any) => ({
        url: store(Buffer.from(img.base64, "base64"), img.format),
        format: img.format,
        imageHash: img.imageHash,
        width: img.width,
        height: img.height,
      })),
      svgAssets: (out.svgAssets ?? []).map((svg: any) => ({
        url: store(Buffer.from(svg.svg, "utf8"), "svg"),
        format: "svg",
        nodeId: svg.nodeId,
        name: svg.name,
        width: svg.width,
        height: svg.height,
      })),
      notes: out.notes,
      expiresInSeconds: ASSET_TTL_MS / 1000,
      howToDownload: "curl -o <file> <url>; the URLs are local to this machine and expire.",
    };
    return toolResult(safeStringify(response));
  }

  /** Keep bytes for ASSET_TTL_MS and return the local URL that serves them. */
  private storeAsset(data: Buffer, ext: string): string {
    const id = `${crypto.randomUUID()}.${ext === "jpeg" ? "jpg" : ext === "original" ? "bin" : ext}`;
    this.ctx.assetStore.set(id, {
      data,
      contentType: ASSET_MIME[ext] ?? "application/octet-stream",
    });
    setTimeout(() => this.ctx.assetStore.delete(id), ASSET_TTL_MS);
    return `http://${MCP_HOST}:${this.ctx.getPort()}/assets/${id}`;
  }

  // ── Tool: upload_assets (write) ──────────────────────────────────────────

  public async toolUploadAssets(args: Record<string, unknown>) {
    if (!this.ctx.uploads) return toolError("Uploads are not available in this server.");
    const nodeIds: (string | null)[] = Array.isArray(args.nodeIds)
      ? args.nodeIds.map((id) => normalizeNodeId(id))
      : args.nodeId
        ? [normalizeNodeId(args.nodeId)]
        : [];
    const count = nodeIds.length || (typeof args.count === "number" ? Math.floor(args.count) : 1);
    if (count < 1 || count > UPLOAD_MAX_PER_CALL) {
      return toolError(`count must be between 1 and ${UPLOAD_MAX_PER_CALL}`);
    }
    if (typeof args.count === "number" && nodeIds.length && nodeIds.length !== args.count) {
      return toolError("nodeIds must have exactly `count` entries, one per upload URL");
    }
    const scaleMode = (args.scaleMode as UploadTicket["scaleMode"]) || "FILL";
    if (!["FILL", "FIT", "TILE"].includes(scaleMode))
      return toolError("scaleMode must be FILL, FIT or TILE");
    const pageId = normalizeNodeId(args.currentPageId);

    const uploads = [];
    for (let i = 0; i < count; i++) {
      const token = newUploadToken();
      const targetNodeId = nodeIds[i] ?? null;
      this.ctx.uploads.set(token, {
        fileKey: this.ctx.fileKey,
        targetNodeId,
        scaleMode,
        pageId,
        expiresAt: Date.now() + UPLOAD_TTL_MS,
      });
      uploads.push({
        url: `http://${MCP_HOST}:${this.ctx.getPort()}/upload/${token}`,
        ...(targetNodeId ? { targetNodeId } : {}),
      });
    }
    return toolResult(
      safeStringify({
        uploads,
        ...(args.batchCommit === true
          ? { batchCommit: "not supported: each URL places its asset when the POST arrives" }
          : {}),
        expiresInSeconds: UPLOAD_TTL_MS / 1000,
        howToUpload:
          "POST the raw bytes to each URL once, with the real Content-Type: " +
          "curl -X POST -H 'Content-Type: image/png' --data-binary @image.png <url>. " +
          "PNG, JPEG, GIF, WebP or SVG, up to 10 MB. The response names the node that was created or filled.",
      }),
    );
  }

  /** Place the bytes POSTed to an upload URL. Called by the HTTP route. */
  public async placeUpload(
    ticket: UploadTicket,
    contentType: string | undefined,
    body: Uint8Array,
  ) {
    const kind = classifyUpload(contentType, body);
    if (typeof kind !== "string") return { error: kind.error };
    const base64 = Buffer.from(body).toString("base64");
    const out = await this.exec(UPLOAD_ASSET_SCRIPT(base64, kind, ticket));
    return out ?? { error: "The Figma tab returned nothing; it may still be loading." };
  }

  // ── Tool: figma_find (read) ──────────────────────────────────────────────

  public async toolFigmaFind(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const opts = {
      query: typeof args.query === "string" ? args.query : null,
      type: typeof args.type === "string" ? args.type : null,
      text: typeof args.text === "string" ? args.text : null,
      limit: typeof args.limit === "number" ? args.limit : 100,
    };

    const result = await this.exec(FIND_NODES_SCRIPT(nodeId, JSON.stringify(opts)));
    if (result?.error) return toolError(result.error);
    return toolResult(safeStringify(result));
  }

  // ── Tool: figma_tree (read) ──────────────────────────────────────────────

  public async toolFigmaTree(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    const maxDepth = typeof args.maxDepth === "number" ? args.maxDepth : 5;

    const { result, logs } = await this.execWithLogs(TREE_SCRIPT(nodeId, maxDepth));
    if (result?.error) return toolError(result.error);
    return toolResult(appendLogs(result?.tree ?? "", logs));
  }

  // ── Tool: figma_text (write) ─────────────────────────────────────────────

  public async toolFigmaText(args: Record<string, unknown>) {
    const nodeId = normalizeNodeId(args.nodeId);
    if (!nodeId) return toolError("nodeId is required");
    if (typeof args.characters !== "string") return toolError("characters is required");

    const result = await this.exec(SET_TEXT_SCRIPT(nodeId, JSON.stringify(args.characters)));
    if (result?.error) return toolError(result.error);
    return toolResult(safeStringify(result));
  }
}

/** Figma AI's default image model: the one Figma's own "Make image" picks. */
const DEFAULT_IMAGE_MODEL = "gemini-3.1-flash-lite-image";

/** One agent exchange as compact text: outcome, answer, tool calls, changed nodes. */
/**
 * How long figma_agent_prompt waits by default. MCP clients give up on a call
 * after about a minute (Claude Code aborted a 5-minute agent run at ~60 s on
 * 2026-11-06, losing the answer and the credits it cost; a 40 s wait was still
 * cut off), so the tool returns the thread id well before that and the caller
 * reads the rest later.
 */
export const AGENT_WAIT_SECONDS = 20;

export function formatAgentExchange(ex: any): string {
  const lines: string[] = [];
  const head = [
    ex.threadId ? `thread ${ex.threadId}` : null,
    ex.outcome ?? ex.state ?? null,
    ex.pending ?? null,
    typeof ex.ms === "number" ? `${Math.round(ex.ms / 1000)} s` : null,
    typeof ex.credits === "number" ? `${ex.credits} credits` : null,
  ].filter(Boolean);
  if (head.length) lines.push(head.join(" · "));
  if (ex.note) lines.push(ex.note);
  if (Array.isArray(ex.codeLayerThreads) && ex.codeLayerThreads.length) {
    lines.push(
      `Code layer built in Figma Make thread ${ex.codeLayerThreads.join(", ")} (figma_agent_read shows its file edits). ` +
        "The credits above leave out the build itself, which Figma bills to Make and does not report per prompt (a Svelte screen cost about 80); compare figma_ai_credits before and after.",
    );
  }
  if (ex.prompt) lines.push(`Prompt: ${ex.prompt}`);
  if (ex.answer) lines.push(`Answer:\n${ex.answer}`);
  const calls = Array.isArray(ex.toolCalls) ? ex.toolCalls : [];
  if (calls.length) {
    lines.push(`Tool calls (${calls.length}):`);
    for (const c of calls) {
      const mark = c.ok === false ? "failed" : c.ok ? "ok" : "?";
      lines.push(
        `- ${c.tool}${c.label ? ` "${c.label}"` : ""} · ${mark}${c.code ? ` · ${c.code}` : ""}`,
      );
    }
  }
  const ch = ex.changed;
  if (ch && (ch.created?.length || ch.modified?.length || ch.deleted?.length)) {
    const part = (k: string, ids: string[]) =>
      ids?.length
        ? `${k} ${ids.length}: ${ids.slice(0, 30).join(", ")}${ids.length > 30 ? ", …" : ""}`
        : null;
    lines.push(
      `Changed nodes: ${[
        part("created", ch.created),
        part("modified", ch.modified),
        part("deleted", ch.deleted),
      ]
        .filter(Boolean)
        .join("; ")}`,
    );
  } else if (ch) {
    lines.push("Changed nodes: none");
  }
  return lines.join("\n");
}
