/**
 * tools/definitions.ts -- MCP tool schemas.
 *
 * Tool names follow public Figma MCP documentation for compatibility with
 * Claude/Cursor. WRITE_TOOLS are gated behind a settings flag. Extracted
 * verbatim from McpServer.ts (Phase 3 of decomposition); no behavior change.
 */

import type { ToolAnnotations, ToolDefinition, ToolName } from "../types";
import { COMMENT_WRITE_TOOLS, GET_COMMENTS_TOOL } from "./commentTools";
import {
  INLINE_IMAGE_MAX_BASE64,
  INLINE_MAX_EDGE,
  SCREENSHOT_DEFAULT_EDGE,
  SCREENSHOT_MAX_EDGE,
} from "../utils/screenshotLimits";

const INLINE_LIMIT_MIB = INLINE_IMAGE_MAX_BASE64 / 1024 / 1024;
import { CREATE_SESSION_TOOL, withRemoteCompat } from "./remoteCompat";

// ── Tool Definitions ───────────────────────────────────────────────────────────
// Tool names follow public Figma MCP documentation for compatibility with Claude/Cursor.

const BASE_TOOLS: ToolDefinition[] = [
  {
    name: "get_design_context",
    description:
      "Get the design context for a layer or your selection in Figma: one element per visible " +
      "layer with the CSS it needs (flex layout, sizes, colours, borders, radii, shadows, fonts), " +
      "bound variables as var(--name, value), text style names, component and variant names, " +
      "then legends defining the variables, text styles and components used (with their " +
      "descriptions). A reference to adapt to the target project, not code to paste. Repeated " +
      "instances of a component are written out once; icons collapse to <svg/> (download_assets " +
      "returns the files). When nodeId is omitted, uses the currently selected nodes. Pass a " +
      "frame, not a page: get_metadata lists a page's frames. " +
      "With clientFrameworks naming React (or format: 'react') the answer is a React component " +
      "styled with Tailwind instead, like Figma's remote get_design_context: asset URLs as " +
      "constants, data-node-id on every element, every instance written out, a screenshot " +
      "appended. " +
      "Supports Figma Design and Figma Make files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Node ID in '1:2' format. Omit to use current selection.",
        },
        depth: {
          type: "number",
          description:
            "Levels of layers to write out (default: 10). Deeper containers are cut off with a " +
            "note to call again on their id.",
        },
        format: {
          type: "string",
          enum: ["markup", "react"],
          description:
            "'markup' (default): compact markup with CSS, about half the size. 'react': a React " +
            "component with Tailwind classes. Overrides clientFrameworks.",
        },
        clientFrameworks: {
          type: "string",
          description:
            "Comma-separated frameworks of the project you are coding in (Figma's remote parameter), " +
            "e.g. 'react' or 'react,next.js'. React, Next.js, Remix or Gatsby select the React + " +
            "Tailwind output; anything else keeps the markup.",
        },
        clientLanguages: {
          type: "string",
          description:
            "Comma-separated languages of the project (Figma's remote parameter). Accepted so the " +
            "same call works on both servers; the output does not depend on it.",
        },
        excludeScreenshot: {
          type: "boolean",
          description:
            "The React output ends with a screenshot of the node; true leaves it out. The markup " +
            "output has none unless this is false.",
        },
        disableCodeConnect: {
          type: "boolean",
          description:
            "React output only: true writes mapped layers out as elements instead of the code " +
            "components registered with add_code_connect_map.",
        },
        forceCode: {
          type: "boolean",
          description:
            "Figma's remote parameter, accepted for compatibility: this server always returns the " +
            "code, with a warning on top when it is large.",
        },
      },
    },
  },
  {
    name: "get_motion_context",
    description:
      "Get the animation on a layer or your selection, like Figma's remote get_motion_context: " +
      "its keyframes per animated property (times in seconds, values, easings as CSS timing " +
      "functions, and the CSS property each one corresponds to), the animation styles applied " +
      "to it (Figma presets such as Position, Scale, Opacity, TextStagger, or the file's custom " +
      "styles) with their settings, and the timeline duration of its top-level frame. JSON, to " +
      "implement the motion in code. By default only the layer itself; recursive: true includes " +
      "every animated descendant. get_screenshot shows the resting state only. " +
      "Supports Figma Design files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Node ID in '1:2' format. Omit to use current selection.",
        },
        recursive: {
          type: "boolean",
          description:
            "Include every descendant that has keyframes or an animation style (default false).",
        },
        clientFrameworks: {
          type: "string",
          description:
            "Figma's remote parameter, accepted so the same call works on both servers; the answer does not depend on it.",
        },
        clientLanguages: {
          type: "string",
          description:
            "Figma's remote parameter, accepted so the same call works on both servers; the answer does not depend on it.",
        },
      },
    },
  },
  {
    name: "get_metadata",
    description:
      "Sparse XML outline of the document — layer IDs, types, names, positions and sizes only " +
      "(no fills, strokes or styling). Without nodeId it lists the document's pages (id + name, " +
      "the current one marked), like Figma's remote get_metadata; pass a page id (e.g. '0:1') to " +
      "outline that page, or a node id to outline that node. When something is selected, the " +
      "response starts with a 'Currently selected nodes:' block. Use the ids with " +
      "get_design_context or use_figma. Supports Figma Design files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description:
            "Page or node ID ('1:2' or '1-2'). Omit to list the pages. Do not guess an id.",
        },
        depth: {
          type: "number",
          description: "Maximum depth to traverse (default: 8).",
        },
      },
    },
  },
  {
    name: "get_file_info",
    description:
      "Returns JSON metadata about the current Figma file: file name, current page name, " +
      "page list, selection count and selected node IDs/names, and page-level statistics " +
      "(frame count, text nodes, components, instances). Does not traverse the scene graph.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_screenshot",
    description:
      "Capture a PNG of a node (nodeId), else of the selection, else of the visible window. " +
      "The image comes back inline, or — with savePath — is written to disk and only its path " +
      `is returned. An image over ${INLINE_LIMIT_MIB} MiB of base64 is never sent inline ` +
      "(MCP clients reject responses over 16 MiB): it is saved to the app's export directory " +
      `and savedTo returned instead. The longer edge never exceeds ${SCREENSHOT_MAX_EDGE} px, ` +
      `and ${INLINE_MAX_EDGE} px when the image is sent inline (pass savePath for more); ` +
      "a page is sized by the frames on it. Helps preserve layout fidelity in generated code. " +
      "Supports Figma Design, FigJam and Slides files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Node ID in '1:2' format. Omit to capture current selection.",
        },
        maxDimension: {
          type: "integer",
          minimum: 1,
          maximum: SCREENSHOT_MAX_EDGE,
          description:
            `Cap on the longer edge of the PNG in pixels (default ${SCREENSHOT_DEFAULT_EDGE}, at most ` +
            `${SCREENSHOT_MAX_EDGE} with savePath, ${INLINE_MAX_EDGE} inline; small nodes render at up to ` +
            "2x). Applies with scale too. " +
            "Raise it to inspect detail, lower it for thumbnails. The response gives width/height and " +
            "original_width/original_height.",
        },
        contentsOnly: {
          type: "boolean",
          description:
            "true renders the node in isolation, without overlapping layers that sit above it on the canvas. Default false: what the user sees.",
        },
        scale: {
          type: "number",
          description:
            "Fixed export scale (0.01–4), still capped by maxDimension if given, else by " +
            `${SCREENSHOT_MAX_EDGE} px (the response then gives requestedScale). Prefer maxDimension.`,
        },
        savePath: {
          type: "string",
          description:
            "Write the PNG here instead of returning it inline (the response gives savedTo; open that file to see it). Absolute, or relative to the app's export directory (the response says which). If the write fails the image comes back inline. Under Flatpak a path the host cannot see (such as /tmp) is rejected.",
        },
        enableBase64Response: {
          type: "boolean",
          description:
            "Inline image (default true). false saves the PNG to the export directory and returns its path; true with savePath returns both.",
        },
      },
    },
  },
  {
    name: "get_variable_defs",
    description:
      "Returns the variables and styles a layer (nodeId) or your selection uses, one per line: " +
      "the value the layer renders with (its mode, aliases followed to a colour or number), the " +
      "token an alias points at, the CSS variable from the variable's code syntax, and text " +
      "style definitions. With nothing selected and no nodeId: every local variable with its " +
      "value in each mode, and the local text styles. Supports Figma Design files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description:
            "Node ID in '1:2' format. Omit to use current selection or get all file variables.",
        },
      },
    },
  },
  {
    name: "get_code_connect_map",
    description:
      "Retrieves the mapping between Figma node IDs and their corresponding code " +
      "components in your codebase. Each entry contains codeConnectSrc (file path or URL) " +
      "and codeConnectName (component name). This mapping connects Figma design elements " +
      "directly to their React, Vue, SwiftUI, or other framework implementations, enabling " +
      "seamless design-to-code workflows. Lists the mappings added with add_code_connect_map " +
      "(get_code_connect reads the ones a library published). Supports Figma Design files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description:
            "Only the mapping of this node ('1:2' or '1-2'). Omit to list every mapping.",
        },
        codeConnectLabel: {
          type: "string",
          description:
            "Only mappings with this framework label (e.g. React), as given to add_code_connect_map.",
        },
        fileKey: {
          type: "string",
          description:
            "Accepted for compatibility with Figma's remote MCP: mappings live in this server for " +
            "the session, keyed by node id.",
        },
      },
    },
  },
  {
    name: "add_code_connect_map",
    description:
      "Adds a mapping between a Figma node ID and its corresponding code component " +
      "in your codebase. Setting up these mappings improves the output quality of " +
      "design-to-code workflows by ensuring the correct components are used for each " +
      "part of the design. Mappings persist for the current session. " +
      "Supports Figma Design files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Figma node ID in '1:2' format.",
        },
        codeConnectSrc: {
          type: "string",
          description:
            "File path or URL of the code component (e.g., 'src/components/Button.tsx').",
        },
        codeConnectName: {
          type: "string",
          description: "Name of the component in your codebase (e.g., 'Button').",
        },
        source: {
          type: "string",
          description: "Figma's remote name for codeConnectSrc; either one works.",
        },
        componentName: {
          type: "string",
          description: "Figma's remote name for codeConnectName; either one works.",
        },
        label: {
          type: "string",
          description:
            "Framework of the mapping (React, Vue, SwiftUI…); get_code_connect_map filters by it.",
        },
        fileKey: {
          type: "string",
          description:
            "Accepted for compatibility with Figma's remote MCP: mappings live in this server for " +
            "the session, keyed by node id.",
        },
      },
      required: ["nodeId"],
    },
  },
  {
    name: "create_design_system_rules",
    description:
      "Creates a rules file that provides agents with the right context to translate " +
      "Figma designs into high-quality, codebase-aware frontend code. Collects all design " +
      "tokens (variable collections with values by mode), local styles, and component " +
      "definitions from the current file. It helps ensure alignment with your design " +
      "system and tech stack. Save the result to your project's rules/ or .cursor/rules/ " +
      "directory so your agent can access it during code generation. " +
      "No file context required.",
    inputSchema: {
      type: "object",
      properties: {
        techStack: {
          type: "string",
          description:
            "Tech stack description (e.g., 'React + Tailwind CSS', 'Svelte + vanilla CSS').",
        },
        componentLibraryPath: {
          type: "string",
          description: "Path to your component library (e.g., 'src/components/ui').",
        },
      },
    },
  },
  {
    name: "get_figjam",
    description:
      "Converts FigJam diagrams (such as app architecture workflows) to XML format. " +
      "Returns metadata for FigJam nodes including layer IDs, names, types, positions, " +
      "sizes, text content of stickies and shapes, connector start/end node relationships, " +
      "and screenshots of top-level nodes. Similar to get_metadata but specifically for " +
      "FigJam files with FigJam-specific properties. Supports FigJam files only.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Node ID in '1:2' format. Omit to use current selection or entire page.",
        },
        includeImagesOfNodes: {
          type: "boolean",
          description: "Screenshots of the top-level nodes (default true); false saves tokens.",
        },
      },
    },
  },
  {
    name: "search_design_system",
    description:
      "Search design-system assets, Figma remote-MCP style. Pass `queries` as an array of objects, " +
      'never strings: [{"entity":"component","query":"button"},{"entity":"variable","query":"surface"}]. ' +
      "`entity` is exactly component, variable or style. Results come back in a `results` array in " +
      "the same order, each with the ids/keys needed next (component key for " +
      "importComponentByKeyAsync / importComponentSetByKeyAsync, variable id/key for binding). " +
      "Components: this file's own (every page) and the library ones it uses, then Figma's ranked " +
      "asset search over team libraries and UI kits (Simple Design System, iOS, Material…), " +
      "libraries enabled in this file first, with descriptions. Variables: this file, its enabled " +
      "team libraries and UI kits (import library ones with figma.variables.importVariableByKeyAsync). " +
      "Styles: this file only; use get_library_styles for a library's. Combine the searches " +
      "you need in one call. The legacy `query` string still searches everything locally.",
    inputSchema: {
      type: "object",
      properties: {
        queries: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              entity: { type: "string", enum: ["component", "variable", "style"] },
              query: { type: "string" },
            },
            required: ["entity", "query"],
          },
        },
        includeLibraryKeys: {
          type: "array",
          items: { type: "string" },
          description:
            "Only return library variables and components of these libraries: a name as list_libraries shows it, or a library key.",
        },
        query: {
          type: "string",
          description: "Legacy: one text query over local variables, styles and components.",
        },
        disableCodeConnect: {
          type: "boolean",
          description:
            "Figma's remote parameter, accepted for compatibility: results here never carry Code " +
            "Connect data.",
        },
      },
    },
  },
  {
    name: "figma_find",
    description:
      "Finds nodes in the current page (or under a given nodeId) matching a name " +
      "substring, node type, and/or text content. Returns a compact list of " +
      "{id, name, type, path} — far cheaper than get_design_context for locating " +
      "a node before reading or editing it. Use this to discover node IDs. " +
      "Supports Figma Design and FigJam files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Optional root node to search under. Defaults to the current page.",
        },
        query: {
          type: "string",
          description: "Case-insensitive substring matched against node names.",
        },
        type: {
          type: "string",
          description: "Node type filter, e.g. FRAME, TEXT, COMPONENT, INSTANCE (prefix match).",
        },
        text: {
          type: "string",
          description: "Substring matched against the characters of TEXT nodes.",
        },
        limit: {
          type: "number",
          description: "Maximum matches to return (default 100).",
        },
      },
      required: [],
    },
  },
  {
    name: "figma_tree",
    description:
      "Returns a compact indented text outline of the scene graph under a node " +
      "(or the current page) — one line per node as 'type name #id'. Much cheaper " +
      "than get_design_context for navigating structure. Supports Figma Design and " +
      "FigJam files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "Optional root node. Defaults to the current page.",
        },
        maxDepth: {
          type: "number",
          description: "Maximum tree depth to walk (default 5).",
        },
      },
      required: [],
    },
  },
  {
    name: "whoami",
    description:
      "Who is signed in and what the current file belongs to: user id and name, and for the " +
      "tab's file its key, name, editor type, team/org ids, whether you can edit it, and the " +
      "plan key. Useful before create_new_file and to explain a view-only file.",
    inputSchema: { type: "object", properties: {} },
  },
  GET_COMMENTS_TOOL,
  {
    name: "get_versions",
    description:
      "The file's version history, newest first: version id, date, author, and the label and " +
      "description of named versions (the rest are autosaves). Supports cursor pagination and " +
      "since/until date bounds. Pass version ids to get_version_tree or get_version_diff to " +
      "inspect a past state or binary-search when a change was introduced. Works in view-only " +
      "files and Dev Mode.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "How many versions to return (default 20, max 100).",
        },
        namedOnly: {
          type: "boolean",
          description:
            "Only versions someone named or described (walks up to 10 pages / 500 versions).",
        },
        cursor: {
          type: "string",
          description: "nextCursor from a previous get_versions call to fetch older versions.",
        },
        since: {
          type: "string",
          description: "Only versions on or after this ISO date/time (e.g. '2026-11-01').",
        },
        until: {
          type: "string",
          description: "Only versions on or before this ISO date/time (e.g. '2026-11-10').",
        },
      },
    },
  },
  {
    name: "get_version_tree",
    description:
      "Inspect a historical version's layer tree and properties (size, text, fills, strokes, " +
      "font, layout, visibility) by decoding its `.fig` snapshot in the background — never " +
      "switches the user's tab. Get versionId from get_versions. Pass nodeId to zoom into one " +
      "page or frame with full details. Works in view-only files and Dev Mode.",
    inputSchema: {
      type: "object",
      properties: {
        versionId: {
          type: "string",
          description: "Version ID from get_versions.",
        },
        nodeId: {
          type: "string",
          description:
            "Optional node ID ('12:34') to inspect its subtree with full property details.",
        },
        pageId: {
          type: "string",
          description: "Optional page ID ('0:1') to download only that page from large files.",
        },
        depth: {
          type: "integer",
          minimum: 0,
          maximum: 8,
          description: "Max tree depth (default 2 for whole file, 4 with nodeId).",
        },
        includeDetails: {
          type: "boolean",
          description:
            "Include size, fills, strokes, font, layout and text on every node (default true with nodeId).",
        },
      },
      required: ["versionId"],
    },
  },
  {
    name: "get_version_diff",
    description:
      "Compare two historical versions of the file (or a past version against the latest saved " +
      "version) and list added, removed and modified layers (name, text, size, position, fills, " +
      "strokes, radius, font, layout, visibility). Decodes `.fig` snapshots in the background " +
      "with caching — never touches the user's tab. To find when a change was introduced, call " +
      "get_versions and binary-search with get_version_diff (pass nodeId to scope to one frame). " +
      "Works in view-only files and Dev Mode.",
    inputSchema: {
      type: "object",
      properties: {
        fromVersionId: {
          type: "string",
          description: "Older version ID from get_versions.",
        },
        toVersionId: {
          type: "string",
          description:
            "Newer version ID from get_versions. Omit to compare against the latest saved version.",
        },
        nodeId: {
          type: "string",
          description:
            "Optional node ID ('12:34') to restrict the diff to that page or frame subtree.",
        },
        pageId: {
          type: "string",
          description: "Optional page ID ('0:1') to download only that page from large files.",
        },
        maxChanges: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Max changes to report (default 100, max 500).",
        },
      },
      required: ["fromVersionId"],
    },
  },
  {
    name: "list_libraries",
    description:
      "Every library you can use (team, organization and community), with which ones are " +
      "enabled in this file, their component/style/variable counts, team and file key. Library " +
      "names work wherever a library is asked for.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_library_styles",
    description:
      "The published styles of a library (colour, text, effect, grid), with keys for " +
      "importStyleByKeyAsync and descriptions. search_design_system covers this file's styles only; " +
      "use this for a library's.",
    inputSchema: {
      type: "object",
      properties: {
        library: { type: "string", description: "Library name (from list_libraries) or file key." },
        query: { type: "string", description: "Only styles whose name contains this." },
      },
      required: ["library"],
    },
  },
  {
    name: "get_library_updates",
    description:
      "Library changes this file has not accepted yet: components, component sets, styles and " +
      "variable collections with newer published versions (pages loaded so far).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_code_connect",
    description:
      "Code Connect snippets for an instance, or for the instances inside a frame: the code " +
      "component, its import and props as the design system team published them, so you reuse " +
      "the real component instead of writing new markup. Empty when the library has no " +
      "published mappings (they are published with the figma CLI; Pro plans allow one library " +
      "and framework pair).",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        label: { type: "string", description: "Framework label, e.g. React (default: all)." },
      },
      required: ["nodeId"],
    },
  },
  {
    name: "download_assets",
    description:
      "Download the assets of one node: `export` (a render of the whole node), `rawImages` (the " +
      "original images used as fills anywhere in its subtree, with their real format, max 20) and " +
      "`svgAssets` (SVGs of its vector parts such as icons and logos, max 20). Each comes as a " +
      "local URL on this server to fetch with curl; URLs expire after 10 minutes. Export " +
      "precedence: defaultFormat/defaultScale when given, else the node's own export settings, " +
      "else PNG at 1x. Use rawImages with upload_assets to move images between files.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Node ID ('1:2' or '1-2')." },
        defaultFormat: { type: "string", enum: ["png", "jpg", "svg", "pdf"] },
        defaultScale: { type: "number", minimum: 0.01, maximum: 4 },
      },
      required: ["nodeId"],
    },
  },
];

// ── Write Tool Definitions (gated by settings) ──────────────────────────────

const BASE_WRITE_TOOLS: ToolDefinition[] = [
  {
    name: "generate_diagram",
    description:
      "Generates a FigJam diagram from Mermaid syntax. Accepts Mermaid diagram definitions " +
      "and converts them into interactive FigJam shapes and connectors that can be edited " +
      "and shared. Supported diagram types: Flowchart, Gantt chart, State diagram, " +
      "Sequence diagram. You do not have to provide Mermaid syntax yourself — describe " +
      "the desired diagram in natural language and the agent will generate the appropriate " +
      "Mermaid syntax. Requires an open FigJam file.",
    inputSchema: {
      type: "object",
      properties: {
        mermaid: {
          type: "string",
          description:
            "Mermaid diagram syntax (e.g., 'graph TD; A[Start]-->B{Decision}; B-->|Yes|C[End];').",
        },
        mermaidSyntax: {
          type: "string",
          description: "Figma's remote name for mermaid; pass one of the two.",
        },
        name: {
          type: "string",
          description:
            "Figma's remote parameter, accepted for compatibility: the diagram goes into the open " +
            "FigJam file, which keeps its name.",
        },
      },
    },
  },
  {
    name: "use_figma",
    description:
      "Create, edit, inspect or delete anything in a Figma file by running JavaScript against " +
      "the Figma Plugin API — the same contract as Figma's remote use_figma tool, so its " +
      "figma-use skill applies. `code` is the BODY of an async function: `figma` is in scope, " +
      "use top-level `await` and `return` (the returned value, JSON-serialized, is the only " +
      "output; console.log is not returned; nodes come back as {id, name, type}). Do not wrap " +
      "it in an IIFE and do not call figma.closePlugin(). Atomic: if the script throws, the " +
      "changes it made are undone and the error says so. On success the whole script is one " +
      "undo step for the user. Return the ids of every node you create or change. Examples: " +
      "`const c = await figma.importComponentByKeyAsync(key); const i = c.createInstance(); " +
      "return { createdNodeIds: [i.id] };` — load fonts with `await figma.loadFontAsync(...)` " +
      "before editing text; switch pages with `await figma.setCurrentPageAsync(page)`. " +
      "Runs in the tab showing `fileKey`, or the active tab when omitted. " +
      "Legacy form: `action` + `params` (create_frame, create_text, create_rectangle, " +
      "update_node, delete_node, set_variable, reparent_node) still works. " +
      "⚠ This is a WRITE tool that modifies the file.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          maxLength: 50000,
          description:
            "JavaScript to execute, the body of an async function with `figma` (Plugin API) in scope. Use `return` for output.",
        },
        description: {
          type: "string",
          maxLength: 2000,
          description: "A concise description of what the code aims to do (logged).",
        },
        action: {
          type: "string",
          description: "Legacy: one fixed action instead of `code`.",
          enum: [
            "create_frame",
            "create_text",
            "create_rectangle",
            "update_node",
            "delete_node",
            "set_variable",
            "reparent_node",
          ],
        },
        params: {
          type: "object",
          description:
            "Legacy: parameters for `action`. " +
            "create_frame: name, width, height, x, y, fills, strokes, strokeWeight, strokeAlign, cornerRadius, parentNodeId, layoutMode, padding*, itemSpacing, *AxisAlignItems, *AxisSizingMode. " +
            "create_rectangle: name, width, height, x, y, fills, strokes, strokeWeight, strokeAlign, cornerRadius, parentNodeId. " +
            "create_text: name, characters, fontFamily, fontStyle, fontSize, fills, x, y, parentNodeId. " +
            "update_node: nodeId plus any of the above, characters, opacity, visible. " +
            "delete_node: nodeId. reparent_node: nodeId, parentNodeId. " +
            "set_variable: name, collectionName, resolvedType (COLOR/FLOAT/STRING/BOOLEAN), value.",
        },
      },
    },
  },
  {
    name: "create_new_file",
    description:
      "Create a new Figma file and open it in a tab, like Figma's remote create_new_file. It is " +
      "created the way the app's New file button does it, in your drafts, and named `fileName`. " +
      "Returns the new fileKey and URL; pass the fileKey to use_figma and the other tools. " +
      "(This tool used to add a page to the current file; for that, use use_figma with " +
      "`figma.createPage()`.) ⚠ WRITE tool.",
    inputSchema: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "Name for the new file." },
        editorType: {
          type: "string",
          enum: ["design", "figjam", "slides"],
          description: "Default design.",
        },
        planKey: {
          type: "string",
          description: "Accepted for compatibility; the file goes to your drafts.",
        },
        projectId: { type: "string", description: "Accepted for compatibility; not applied." },
      },
      required: ["fileName"],
    },
  },
  {
    name: "upload_assets",
    description:
      "Upload images or SVGs into a Figma file. Call with `count` to get that many single-use " +
      "upload URLs on this server, then POST the raw bytes to each with the right Content-Type " +
      "(image/png, image/jpeg, image/gif, image/webp, image/svg+xml; max 10 MB). With `nodeIds` " +
      "(one per URL, same order) a raster image becomes the fill of that existing node " +
      "(`scaleMode` FILL/FIT/TILE); otherwise a rectangle of the image's size is placed on " +
      "`currentPageId` (or the current page) right of the existing content. SVGs become editable " +
      "vector nodes. Each POST answers with the node it created or filled. URLs expire in 10 " +
      "minutes. ⚠ WRITE tool.",
    inputSchema: {
      type: "object",
      properties: {
        count: {
          type: "integer",
          minimum: 1,
          maximum: 60,
          description: "Number of upload URLs (default 1).",
        },
        nodeIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 60,
          description: "Existing nodes to fill, one per upload URL. Length must equal count.",
        },
        nodeId: { type: "string", description: "Deprecated: one target node; use nodeIds." },
        scaleMode: { type: "string", enum: ["FILL", "FIT", "TILE"], description: "Default FILL." },
        currentPageId: { type: "string", description: "Page to place new image frames on." },
        batchCommit: {
          type: "boolean",
          description:
            "Figma's remote parameter, accepted for compatibility: each upload URL places its " +
            "asset when its bytes arrive, so there is no commitUrl to call.",
        },
      },
    },
  },
  {
    name: "figma_text",
    description:
      "Sets the text content of an existing TEXT node, automatically loading the " +
      "node's font(s) first (handles mixed fonts across segments). Safer and more " +
      "token-efficient than use_figma update_node for the common 'edit text' case. " +
      "⚠ This is a WRITE tool that modifies the file.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: {
          type: "string",
          description: "ID of the TEXT node to edit.",
        },
        characters: {
          type: "string",
          description: "New text content.",
        },
      },
      required: ["nodeId", "characters"],
    },
  },
  ...COMMENT_WRITE_TOOLS,
];

// ── fileKey on every tool ─────────────────────────────────────────────────────

/**
 * Figma's remote MCP addresses files by `fileKey`. Here it is optional: given,
 * the tool runs in the open tab showing that file (an error if none does);
 * omitted, it runs in the active tab as before. A pasted figma.com URL works too.
 */
const FILE_KEY_PROPERTY = {
  type: "string",
  description:
    "Key of the Figma file to act on (the id in figma.com/design/<fileKey>/…; a full file URL also works). " +
    "The file must be open in a tab of the app; the tab may be in the background or not loaded yet " +
    "(it is loaded where it is and never brought to the front). Omit to use the active tab.",
};

/** Tools that never touch a file: code-connect bookkeeping lives in the server. */
const NO_FILE_TOOLS = new Set(["get_code_connect_map", "add_code_connect_map"]);

// What each tool does to the user's file, as MCP annotations. A Record over
// every ToolName, so a new tool does not compile until it says. Mirrors how
// Figma's remote server labels the same tools: reads are read-only, tools that
// only add (a node, a file, a diagram) carry no hint beyond destructive=false,
// tools that can change or delete existing layers are destructive, and the
// ones that send prompts to a generative model are open-world.
const READ: ToolAnnotations = { readOnlyHint: true };
const ADDS: ToolAnnotations = { readOnlyHint: false, destructiveHint: false };
const CHANGES: ToolAnnotations = { readOnlyHint: false, destructiveHint: true };

export const TOOL_ANNOTATIONS: Record<ToolName, ToolAnnotations> = {
  get_design_context: READ,
  get_metadata: READ,
  get_file_info: READ,
  get_screenshot: READ,
  get_motion_context: READ,
  get_variable_defs: READ,
  get_code_connect_map: READ,
  // Kept in the server's memory for the session; the file is not touched.
  add_code_connect_map: ADDS,
  create_design_system_rules: READ,
  get_figjam: READ,
  generate_diagram: ADDS,
  search_design_system: READ,
  figma_find: READ,
  figma_tree: READ,
  whoami: READ,
  get_comments: READ,
  // Comments are not layers: posting adds, resolving can be undone with
  // resolved: false, deleting cannot.
  post_comment: ADDS,
  reply_comment: ADDS,
  resolve_comment: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  delete_comment: CHANGES,
  get_versions: READ,
  get_version_tree: READ,
  get_version_diff: READ,
  list_libraries: READ,
  get_library_styles: READ,
  get_library_updates: READ,
  get_code_connect: READ,
  download_assets: READ,
  use_figma: CHANGES,
  create_new_file: ADDS,
  upload_assets: ADDS,
  figma_text: CHANGES,
  // Figma's agent runs its own code in the file: it can edit or delete layers.
  figma_agent_prompt: { ...CHANGES, openWorldHint: true },
  figma_agent_threads: READ,
  figma_agent_read: READ,
  figma_ai_credits: READ,
  figma_ai_generate_image: { ...ADDS, openWorldHint: true },
  // replace: true swaps the source layer's image fill.
  figma_ai_edit_image: { ...CHANGES, openWorldHint: true },
};

function withFileKey(tools: ToolDefinition[]): ToolDefinition[] {
  return tools
    .map((t) => ({ ...t, annotations: TOOL_ANNOTATIONS[t.name as ToolName] }))
    .map((tool) =>
      NO_FILE_TOOLS.has(tool.name)
        ? tool
        : {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...(tool.inputSchema.properties as Record<string, unknown> | undefined),
                fileKey: FILE_KEY_PROPERTY,
              },
            },
          },
    );
}

export const TOOLS: ToolDefinition[] = withRemoteCompat(withFileKey(BASE_TOOLS), [
  CREATE_SESSION_TOOL,
]);
export const WRITE_TOOLS: ToolDefinition[] = withRemoteCompat(withFileKey(BASE_WRITE_TOOLS));

/**
 * The third tier: Figma's own AI (its agent, image generation, credits). They
 * spend the user's Figma AI credits, so they sit behind their own switch.
 */
const BASE_AI_TOOLS: ToolDefinition[] = [
  {
    name: "figma_agent_prompt",
    description:
      "Give Figma's own AI agent (the editor's Agents tab) a task in the file and wait for it to " +
      "finish. It reads and edits the file itself with Figma's internal tools and design " +
      "knowledge. Use it as a sub-agent: hand it a self-contained task (include any code, " +
      "copy or specs it needs in the prompt; it cannot see your files), then check its work " +
      "with get_design_context or get_screenshot. Returns the thread id, outcome, the agent's " +
      "answer, the tools it ran, the nodes it created/modified/deleted and the credits spent. " +
      "Pass threadId to continue a conversation. Spends Figma AI credits (a few per prompt, " +
      "more for long tasks). Design work takes minutes: the call returns after timeoutSeconds " +
      "with the thread id and outcome 'still running' while the agent keeps working; then " +
      "call figma_agent_read with that id until the outcome is done. A code layer is built " +
      "by a second agent (Figma Make) after the answer: the exchange says 'code layer still " +
      "building' until it is ready, and names the Make thread, whose file edits " +
      "figma_agent_read can show.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The task, in plain language." },
        threadId: {
          type: "string",
          description: "Continue this thread instead of starting a new one.",
        },
        nodeIds: {
          type: "array",
          items: { type: "string" },
          description: "Layers to attach to the prompt, as if selected.",
        },
        title: { type: "string", description: "Name for the thread, shown in Figma's Agents tab." },
        timeoutSeconds: {
          type: "number",
          description:
            "How long to wait before returning (default 20, max 900). MCP clients such as " +
            "Claude Code abort a call after about 30 seconds; raise this only if yours allows longer.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "figma_agent_threads",
    description:
      "List the Figma agent's conversation threads in the file: id, last update, title and how " +
      "the last prompt ended. Free.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "figma_agent_read",
    description:
      "Read a Figma agent thread: for each exchange the prompt, the answer, the tools the agent " +
      "ran (with their code) and the nodes it changed. Free.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        last: { type: "number", description: "How many of the latest exchanges (default 3)." },
      },
      required: ["threadId"],
    },
  },
  {
    name: "figma_ai_credits",
    description:
      "Your Figma AI credit balance on the plan of the open file: available, monthly total, " +
      "reset date, and the plan's shared pool if any. Free.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "figma_ai_generate_image",
    description:
      "Generate an image with Figma AI from a text prompt. Saves the PNG to disk (savedTo), " +
      "places it on the canvas as a rectangle with an image fill unless placeOnCanvas is false " +
      "(with nodeId it replaces that layer's image fill instead, without resizing it), " +
      "and returns a small preview, the node id, and the credits before/after. width/height " +
      "set the aspect ratio; the output is about 1024 px on the short side. Models: " +
      "gemini-3.1-flash-lite-image (default, Figma's own default), gemini-3.1-flash-image, " +
      "gpt-image-2.5-sunburst (cheapest). Spends Figma AI credits; takes about 15 s.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        negativePrompt: { type: "string", description: "What to avoid." },
        width: { type: "number", description: "Aspect width (default 1024)." },
        height: { type: "number", description: "Aspect height (default 1024)." },
        model: { type: "string" },
        seed: { type: "number" },
        placeOnCanvas: { type: "boolean", description: "Default true." },
        nodeId: {
          type: "string",
          description:
            "Put the image into this layer's image fill instead (keeps its size and scale mode).",
        },
        savePath: {
          type: "string",
          description:
            "Where to write the PNG; relative paths resolve against the export folder. Under Flatpak a path the host cannot see (such as /tmp) is rejected before anything is generated.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "figma_ai_edit_image",
    description:
      "Change an image in the file with Figma AI. nodeId is a layer with an image fill (vectorize " +
      "takes any layer). Operations: edit (needs prompt, e.g. 'make it night'), expand (outpaint " +
      "by expand {top,right,bottom,left} px; the image must have no transparency), " +
      "remove_background, upscale (2x or 4x via scale, source 16-2048 px), vectorize (to SVG, " +
      "placed as vector layers). The result goes next to the source, or replaces its fill " +
      "with replace: true, and is saved to disk. Returns a preview, the node id and credits " +
      "before/after. Spends Figma AI credits.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        operation: {
          type: "string",
          enum: ["edit", "expand", "remove_background", "upscale", "vectorize"],
        },
        prompt: { type: "string", description: "For edit." },
        expand: {
          type: "object",
          properties: {
            top: { type: "number" },
            right: { type: "number" },
            bottom: { type: "number" },
            left: { type: "number" },
          },
        },
        scale: { type: "number", enum: [2, 4], description: "For upscale (default 2)." },
        model: { type: "string", description: "For edit; same models as figma_ai_generate_image." },
        replace: {
          type: "boolean",
          description: "Replace the source's image fill (default false).",
        },
        savePath: { type: "string" },
      },
      required: ["nodeId", "operation"],
    },
  },
];
export const AI_TOOLS: ToolDefinition[] = withRemoteCompat(withFileKey(BASE_AI_TOOLS));

/** Every tool by tier, name and description only: what the settings page lists. */
export function mcpToolList(): Types.McpToolList {
  const brief = (tools: ToolDefinition[]) =>
    tools.map(({ name, description }) => ({ name, description }));
  return { read: brief(TOOLS), write: brief(WRITE_TOOLS), ai: brief(AI_TOOLS) };
}
