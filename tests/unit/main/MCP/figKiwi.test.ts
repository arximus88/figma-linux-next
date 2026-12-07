import { describe, expect, it } from "bun:test";
import * as zlib from "node:zlib";

import {
  buildFigTree,
  decodeFigKiwi,
  diffFigTrees,
  formatVersionDiff,
  formatVersionTree,
} from "Main/MCP/utils/figKiwi";
import { ToolHandlers, type VersionCacheEntry } from "Main/MCP/handlers/ToolHandlers";

// ── Minimal Kiwi binary encoder for synthetic `.fig` test fixtures ───────────

class ByteWriter {
  private bytes: number[] = [];

  writeByte(b: number) {
    this.bytes.push(b & 0xff);
  }
  writeVarUint(v: number) {
    let n = v >>> 0;
    while (true) {
      const byte = n & 127;
      n >>>= 7;
      if (n === 0) {
        this.writeByte(byte);
        break;
      }
      this.writeByte(byte | 128);
    }
  }
  writeVarInt(v: number) {
    const zigzag = ((v << 1) ^ (v >> 31)) >>> 0;
    this.writeVarUint(zigzag);
  }
  writeVarFloat(v: number) {
    const buf = new ArrayBuffer(4);
    new Float32Array(buf)[0] = v;
    let bits = new Uint32Array(buf)[0];
    bits = ((bits >>> 23) | (bits << 9)) >>> 0;
    if ((bits & 255) === 0) {
      this.writeByte(0);
      return;
    }
    this.writeByte(bits & 255);
    this.writeByte((bits >>> 8) & 255);
    this.writeByte((bits >>> 16) & 255);
    this.writeByte((bits >>> 24) & 255);
  }
  writeString(s: string) {
    for (const b of new TextEncoder().encode(s)) this.writeByte(b);
    this.writeByte(0);
  }
  toUint8Array(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

interface FixtureNode {
  sessionID: number;
  localID: number;
  parent?: [number, number];
  position?: string;
  phase?: number; // 0 = CREATED, 1 = REMOVED
  type: number; // 0=DOCUMENT, 1=CANVAS, 2=FRAME, 3=TEXT
  name: string;
  visible?: boolean;
  opacity?: number;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  text?: string;
  fillHex?: [number, number, number];
}

/** Build a real `fig-kiwi` binary matching Figma's schema layout (deflate or zstd). */
function buildSyntheticFig(
  nodes: FixtureNode[],
  compression: "deflate" | "zstd" = "deflate",
): Uint8Array {
  // Schema definitions:
  // 0: enum NodePhase { CREATED=0, REMOVED=1 }
  // 1: enum NodeType { DOCUMENT=0, CANVAS=1, FRAME=2, TEXT=3 }
  // 2: struct GUID { uint sessionID=1; uint localID=2; }
  // 3: struct ParentIndex { GUID guid=1; string position=2; }
  // 4: struct Vector { float x=1; float y=2; }
  // 5: struct Matrix { float m00=1; float m01=2; float m02=3; float m10=4; float m11=5; float m12=6; }
  // 6: struct Color { float r=1; float g=2; float b=3; float a=4; }
  // 7: enum PaintType { SOLID=0 }
  // 8: message Paint { PaintType type=1; Color color=2; float opacity=3; bool visible=4; }
  // 9: message TextData { string characters=1; }
  // 10: message NodeChange { ... }
  // 11: message Message { NodeChange[] nodeChanges=4; }
  const s = new ByteWriter();
  const def = (name: string, kind: number, fields: Array<[string, number, boolean, number]>) => {
    s.writeString(name);
    s.writeByte(kind);
    s.writeVarUint(fields.length);
    for (const [fn, typeId, isArray, val] of fields) {
      s.writeString(fn);
      s.writeVarInt(typeId);
      s.writeByte(isArray ? 1 : 0);
      s.writeVarUint(val);
    }
  };

  s.writeVarUint(12);
  def("NodePhase", 0, [
    ["CREATED", 0, false, 0],
    ["REMOVED", 0, false, 1],
  ]);
  def("NodeType", 0, [
    ["DOCUMENT", 0, false, 0],
    ["CANVAS", 0, false, 1],
    ["FRAME", 0, false, 2],
    ["TEXT", 0, false, 3],
  ]);
  def("GUID", 1, [
    ["sessionID", -4, false, 1],
    ["localID", -4, false, 2],
  ]);
  def("ParentIndex", 1, [
    ["guid", 2, false, 1],
    ["position", -6, false, 2],
  ]);
  def("Vector", 1, [
    ["x", -5, false, 1],
    ["y", -5, false, 2],
  ]);
  def("Matrix", 1, [
    ["m00", -5, false, 1],
    ["m01", -5, false, 2],
    ["m02", -5, false, 3],
    ["m10", -5, false, 4],
    ["m11", -5, false, 5],
    ["m12", -5, false, 6],
  ]);
  def("Color", 1, [
    ["r", -5, false, 1],
    ["g", -5, false, 2],
    ["b", -5, false, 3],
    ["a", -5, false, 4],
  ]);
  def("PaintType", 0, [["SOLID", 0, false, 0]]);
  def("Paint", 2, [
    ["type", 7, false, 1],
    ["color", 6, false, 2],
    ["opacity", -5, false, 3],
    ["visible", -1, false, 4],
  ]);
  def("TextData", 2, [["characters", -6, false, 1]]);
  def("NodeChange", 2, [
    ["guid", 2, false, 1],
    ["phase", 0, false, 2],
    ["parentIndex", 3, false, 3],
    ["type", 1, false, 4],
    ["name", -6, false, 5],
    ["visible", -1, false, 6],
    ["opacity", -5, false, 7],
    ["size", 4, false, 8],
    ["transform", 5, false, 9],
    ["textData", 9, false, 10],
    ["fillPaints", 8, true, 11],
  ]);
  def("Message", 2, [["nodeChanges", 10, true, 4]]);

  // Encode Message
  const d = new ByteWriter();
  d.writeVarUint(4); // nodeChanges
  d.writeVarUint(nodes.length);
  for (const n of nodes) {
    d.writeVarUint(1); // guid
    d.writeVarUint(n.sessionID);
    d.writeVarUint(n.localID);
    d.writeVarUint(2); // phase
    d.writeVarUint(n.phase ?? 0);
    if (n.parent) {
      d.writeVarUint(3); // parentIndex
      d.writeVarUint(n.parent[0]);
      d.writeVarUint(n.parent[1]);
      d.writeString(n.position ?? "!");
    }
    d.writeVarUint(4); // type
    d.writeVarUint(n.type);
    d.writeVarUint(5); // name
    d.writeString(n.name);
    if (n.visible !== undefined) {
      d.writeVarUint(6);
      d.writeByte(n.visible ? 1 : 0);
    }
    if (n.opacity !== undefined) {
      d.writeVarUint(7);
      d.writeVarFloat(n.opacity);
    }
    if (n.width !== undefined && n.height !== undefined) {
      d.writeVarUint(8);
      d.writeVarFloat(n.width);
      d.writeVarFloat(n.height);
    }
    if (n.x !== undefined && n.y !== undefined) {
      d.writeVarUint(9);
      d.writeVarFloat(1);
      d.writeVarFloat(0);
      d.writeVarFloat(n.x);
      d.writeVarFloat(0);
      d.writeVarFloat(1);
      d.writeVarFloat(n.y);
    }
    if (n.text !== undefined) {
      d.writeVarUint(10);
      d.writeVarUint(1);
      d.writeString(n.text);
      d.writeVarUint(0);
    }
    if (n.fillHex) {
      d.writeVarUint(11);
      d.writeVarUint(1); // 1 paint
      d.writeVarUint(1); // type = SOLID
      d.writeVarUint(0);
      d.writeVarUint(2); // color
      d.writeVarFloat(n.fillHex[0] / 255);
      d.writeVarFloat(n.fillHex[1] / 255);
      d.writeVarFloat(n.fillHex[2] / 255);
      d.writeVarFloat(1);
      d.writeVarUint(3); // opacity
      d.writeVarFloat(1);
      d.writeVarUint(4); // visible
      d.writeByte(1);
      d.writeVarUint(0);
    }
    d.writeVarUint(0); // end NodeChange
  }
  d.writeVarUint(0); // end Message

  const compress = (raw: Uint8Array) =>
    compression === "zstd" ? zlib.zstdCompressSync(raw) : zlib.deflateRawSync(raw);
  const c0 = compress(s.toUint8Array());
  const c1 = compress(d.toUint8Array());

  const total = 12 + 4 + c0.length + 4 + c1.length;
  const out = new Uint8Array(total);
  out.set(new TextEncoder().encode("fig-kiwi"), 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 106, true);
  view.setUint32(12, c0.length, true);
  out.set(c0, 16);
  view.setUint32(16 + c0.length, c1.length, true);
  out.set(c1, 20 + c0.length);
  return out;
}

describe("figKiwi decoder, tree builder & diff", () => {
  const V1: FixtureNode[] = [
    { sessionID: 0, localID: 0, type: 0, name: "Document" },
    { sessionID: 0, localID: 1, parent: [0, 0], position: "!", type: 1, name: "Home" },
    {
      sessionID: 1,
      localID: 2,
      parent: [0, 1],
      position: "!",
      type: 2,
      name: "Header",
      width: 1440,
      height: 80,
      x: 0,
      y: 0,
      fillHex: [255, 255, 255],
    },
    {
      sessionID: 1,
      localID: 3,
      parent: [1, 2],
      position: "!",
      type: 3,
      name: "Title",
      text: "Welcome",
      width: 200,
      height: 32,
      x: 24,
      y: 24,
    },
    {
      sessionID: 1,
      localID: 99,
      parent: [0, 1],
      position: "~",
      phase: 1, // REMOVED — must be ignored
      type: 2,
      name: "Ghost",
    },
  ];

  const V2: FixtureNode[] = [
    { sessionID: 0, localID: 0, type: 0, name: "Document" },
    { sessionID: 0, localID: 1, parent: [0, 0], position: "!", type: 1, name: "Home" },
    {
      sessionID: 1,
      localID: 2,
      parent: [0, 1],
      position: "!",
      type: 2,
      name: "Header",
      width: 1440,
      height: 96, // changed height
      x: 0,
      y: 0,
      fillHex: [17, 34, 51], // changed color #112233
    },
    {
      sessionID: 1,
      localID: 3,
      parent: [1, 2],
      position: "!",
      type: 3,
      name: "Title",
      text: "Hello World", // changed text
      width: 200,
      height: 32,
      x: 24,
      y: 24,
    },
    {
      sessionID: 1,
      localID: 4,
      parent: [1, 2],
      position: '"',
      type: 2,
      name: "CTA Button",
      width: 120,
      height: 40,
      x: 1200,
      y: 28,
    },
    {
      sessionID: 1,
      localID: 5,
      parent: [1, 4],
      position: "!",
      type: 3,
      name: "CTA Label",
      text: "Sign up",
    },
  ];

  for (const compression of ["deflate", "zstd"] as const) {
    it(`decodes ${compression}-compressed fig-kiwi and builds the sorted tree without REMOVED nodes`, () => {
      const bytes = buildSyntheticFig(V1, compression);
      const decoded = decodeFigKiwi(bytes);
      expect(decoded.prelude).toBe("fig-kiwi");
      expect(decoded.formatVersion).toBe(106);

      const tree = buildFigTree(decoded.nodeChanges);
      expect(tree.byId.has("1:99")).toBe(false);
      expect(tree.pathOf("1:3")).toBe("Home / Header / Title");

      const outline = formatVersionTree(tree, { nodeId: "1:2", depth: 4, includeDetails: true });
      expect(outline).toContain("FRAME Header #1:2 [1440×80 · fill:#ffffff]");
      expect(outline).toContain('TEXT Title #1:3 [200×32 · "Welcome"]');
    });
  }

  it("computes compact structural diffs and collapses newly added subtrees", () => {
    const t1 = buildFigTree(decodeFigKiwi(buildSyntheticFig(V1, "deflate")).nodeChanges);
    const t2 = buildFigTree(decodeFigKiwi(buildSyntheticFig(V2, "zstd")).nodeChanges);

    const diff = diffFigTrees(t1, t2);
    expect(diff.totalAdded).toBe(1); // CTA Button (CTA Label collapsed as +1 descendant)
    expect(diff.totalRemoved).toBe(0);
    expect(diff.totalModified).toBe(2); // Header & Title

    const report = formatVersionDiff("v1", "v2", diff);
    expect(report).toContain("Diff v1 → v2: +1 added, -0 removed, ~2 modified");
    expect(report).toContain("+ FRAME Home / Header / CTA Button #1:4 [120×40] (+1 descendants)");
    expect(report).toContain("size: 1440×80 → 1440×96");
    expect(report).toContain("fills: #ffffff → #112233");
    expect(report).toContain('text: "Welcome" → "Hello World"');
  });

  it("detects swapped IMAGE fills via image hash and preserves sibling order in scoped diffs", () => {
    const t1 = buildFigTree([
      { guid: { sessionID: 0, localID: 0 }, type: "DOCUMENT", name: "Doc" },
      {
        guid: { sessionID: 0, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" },
        type: "CANVAS",
        name: "Page",
      },
      {
        guid: { sessionID: 1, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "!" },
        type: "RECTANGLE",
        name: "Photo",
        fillPaints: [
          {
            type: "IMAGE",
            visible: true,
            image: { hash: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0x01]) },
          },
        ],
      },
    ]);
    const t2 = buildFigTree([
      { guid: { sessionID: 0, localID: 0 }, type: "DOCUMENT", name: "Doc" },
      {
        guid: { sessionID: 0, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" },
        type: "CANVAS",
        name: "Page",
      },
      {
        guid: { sessionID: 1, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "!" },
        type: "RECTANGLE",
        name: "Photo",
        fillPaints: [
          {
            type: "IMAGE",
            visible: true,
            image: { hash: new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x02]) },
          },
        ],
      },
      {
        guid: { sessionID: 1, localID: 2 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: '"' },
        type: "FRAME",
        name: "FirstAdded",
      },
      {
        guid: { sessionID: 1, localID: 3 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "#" },
        type: "FRAME",
        name: "SecondAdded",
      },
    ]);

    const diff = diffFigTrees(t1, t2, { nodeId: "0:1" });
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0].changes).toEqual(["fills: image:aabbccdd → image:11223344"]);
    expect(diff.added.map((a) => a.id)).toEqual(["1:2", "1:3"]);
  });

  it("caches decoded version snapshots in ToolHandlers across repeated diff/tree calls", async () => {
    const v1Base64 = Buffer.from(buildSyntheticFig(V1, "zstd")).toString("base64");
    const v2Base64 = Buffer.from(buildSyntheticFig(V2, "zstd")).toString("base64");
    let execCalls = 0;

    const versionCache = new Map<string, VersionCacheEntry>();
    const fileKey = "FILEKEY1234567890abcd";
    const handlers = new ToolHandlers({
      viewProvider: {
        executeInBrowserView: async (script: string) => {
          execCalls++;
          if (script.includes('"v1"')) {
            return { fileKey, versionId: "v1", byteLength: 100, base64: v1Base64 };
          }
          return { fileKey, versionId: "v2", byteLength: 100, base64: v2Base64 };
        },
        getActiveTabView: () => null,
        getActiveTabUrl: () => `https://www.figma.com/design/${fileKey}/Demo`,
      },
      log: { info() {}, warn() {}, error() {}, debug() {} },
      codeConnectMap: new Map(),
      assetStore: new Map(),
      versionCache,
      getPort: () => 3845,
      getSaveBaseDir: () => "/tmp",
    });

    const first = (await handlers.toolGetVersionDiff({
      fromVersionId: "v1",
      toVersionId: "v2",
    })) as any;
    expect(first.isError).toBeUndefined();
    expect(first.content[0].text).toContain("+1 added, -0 removed, ~2 modified");
    expect(execCalls).toBe(2);

    // Calling get_version_tree on cached v2 hits the cache (0 extra downloads!)
    const second = (await handlers.toolGetVersionTree({
      versionId: "v2",
      nodeId: "1:2",
    })) as any;
    expect(second.content[0].text).toContain('TEXT Title #1:3 [200×32 · "Hello World"]');
    expect(execCalls).toBe(2);

    // Asking to diff a nodeId absent from both versions returns a clear error
    const missing = (await handlers.toolGetVersionDiff({
      fromVersionId: "v1",
      toVersionId: "v2",
      nodeId: "999:999",
    })) as any;
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("999:999");
  });

  it("reports reordered common children and flattens newlines in node names", () => {
    const t1 = buildFigTree([
      { guid: { sessionID: 0, localID: 0 }, type: "DOCUMENT", name: "Doc" },
      {
        guid: { sessionID: 0, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" },
        type: "CANVAS",
        name: "Line1\nLine2",
      },
      {
        guid: { sessionID: 1, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "!" },
        type: "FRAME",
        name: "First",
      },
      {
        guid: { sessionID: 1, localID: 2 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: '"' },
        type: "FRAME",
        name: "Second",
      },
    ]);
    const t2 = buildFigTree([
      { guid: { sessionID: 0, localID: 0 }, type: "DOCUMENT", name: "Doc" },
      {
        guid: { sessionID: 0, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" },
        type: "CANVAS",
        name: "Line1\nLine2",
      },
      {
        guid: { sessionID: 1, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "#" },
        type: "FRAME",
        name: "First",
      },
      {
        guid: { sessionID: 1, localID: 2 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "!" },
        type: "FRAME",
        name: "Second",
      },
    ]);

    expect(formatVersionTree(t1)).toContain("CANVAS Line1 Line2 #0:1");
    const diff = diffFigTrees(t1, t2);
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0].id).toBe("0:1");
    expect(diff.modified[0].changes).toEqual(["children reordered"]);
  });
});
