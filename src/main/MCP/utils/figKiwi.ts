/**
 * figKiwi.ts — zero-dependency decoder, tree builder and structural diff for
 * Figma's binary `.fig` (`fig-kiwi`) version snapshots (#102).
 *
 * Figma serves any historical version's canvas at
 *   GET /version/<versionId>/canvas?fk=<fileKey>&fv=<schemaVersion>
 * as a `fig-kiwi` container:
 *   - 8-byte ASCII prelude ("fig-kiwi", "fig-jam.", "fig-deck", ...)
 *   - 4-byte uint32LE format version
 *   - length-prefixed chunks (uint32LE length + compressed bytes):
 *       chunk 0: self-describing Kiwi binary schema
 *       chunk 1: Kiwi-encoded `Message` containing `nodeChanges[]`
 *
 * Chunks use raw deflate (older files) or Zstandard (newer files, magic
 * 28 b5 2f fd). Node 24+ ships both `inflateRawSync` and `zstdDecompressSync`
 * in `node:zlib`, so no external packages are required.
 */

import * as zlib from "node:zlib";

// ── Kiwi Binary Primitives ───────────────────────────────────────────────────

const TYPE_BOOL = -1;
const TYPE_BYTE = -2;
const TYPE_INT = -3;
const TYPE_UINT = -4;
const TYPE_FLOAT = -5;
const TYPE_STRING = -6;
const TYPE_INT64 = -7;
const TYPE_UINT64 = -8;

const KIND_ENUM = 0;
const KIND_STRUCT = 1;
const KIND_MESSAGE = 2;

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

const floatScratch = new ArrayBuffer(4);
const int32View = new Int32Array(floatScratch);
const float32View = new Float32Array(floatScratch);
const textDecoder = new TextDecoder("utf-8");

export interface KiwiField {
  name: string;
  typeId: number;
  isArray: boolean;
  value: number;
}

export interface KiwiDefinition {
  name: string;
  kind: number;
  fields: KiwiField[];
  fieldsByTag: Map<number, KiwiField>;
  enumByValue: Map<number, string>;
}

export interface KiwiSchema {
  definitions: KiwiDefinition[];
  byName: Map<string, KiwiDefinition>;
}

class ByteReader {
  public offset = 0;

  constructor(private readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length - this.offset;
  }

  readByte(): number {
    if (this.offset >= this.data.length) {
      throw new Error("Unexpected end of kiwi buffer");
    }
    return this.data[this.offset++];
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error("Unexpected end of kiwi buffer while reading byte array");
    }
    const slice = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readVarUint(): number {
    let value = 0;
    let shift = 0;
    while (true) {
      const byte = this.readByte();
      value |= (byte & 127) << shift;
      shift += 7;
      if ((byte & 128) === 0 || shift >= 35) {
        return value >>> 0;
      }
    }
  }

  readVarInt(): number {
    const value = this.readVarUint();
    return value & 1 ? ~(value >>> 1) : value >>> 1;
  }

  readVarUint64(): bigint {
    let value = 0n;
    let shift = 0n;
    while (true) {
      const byte = this.readByte();
      if ((byte & 128) === 0 || shift >= 56n) {
        value |= BigInt(byte) << shift;
        return value;
      }
      value |= BigInt(byte & 127) << shift;
      shift += 7n;
    }
  }

  readVarInt64(): bigint {
    const value = this.readVarUint64();
    return (value & 1n) !== 0n ? ~(value >> 1n) : value >> 1n;
  }

  /**
   * Kiwi float32: exponent is rotated into the lowest byte on write so 0.0
   * encodes as a single 0x00 byte; reverse with (bits << 23) | (bits >>> 9).
   */
  readVarFloat(): number {
    const first = this.readByte();
    if (first === 0) return 0;
    let bits = first | (this.readByte() << 8) | (this.readByte() << 16) | (this.readByte() << 24);
    bits = (bits << 23) | (bits >>> 9);
    int32View[0] = bits;
    return float32View[0];
  }

  readString(): string {
    const start = this.offset;
    while (this.offset < this.data.length && this.data[this.offset] !== 0) {
      this.offset++;
    }
    if (this.offset >= this.data.length) {
      throw new Error("Unterminated kiwi string");
    }
    const out = textDecoder.decode(this.data.subarray(start, this.offset));
    this.offset++; // consume NUL terminator
    return out;
  }
}

export function decodeBinarySchema(bytes: Uint8Array): KiwiSchema {
  const reader = new ByteReader(bytes);
  const definitionCount = reader.readVarUint();
  const definitions: KiwiDefinition[] = [];
  const byName = new Map<string, KiwiDefinition>();

  for (let i = 0; i < definitionCount; i++) {
    const name = reader.readString();
    const kind = reader.readByte();
    const fieldCount = reader.readVarUint();
    const fields: KiwiField[] = [];
    const fieldsByTag = new Map<number, KiwiField>();
    const enumByValue = new Map<number, string>();

    for (let j = 0; j < fieldCount; j++) {
      const fieldName = reader.readString();
      const typeId = reader.readVarInt();
      const isArray = reader.readByte() !== 0;
      const value = reader.readVarUint();
      const field: KiwiField = { name: fieldName, typeId, isArray, value };
      fields.push(field);
      if (kind === KIND_ENUM) {
        enumByValue.set(value, fieldName);
      } else {
        fieldsByTag.set(value, field);
      }
    }

    const def: KiwiDefinition = { name, kind, fields, fieldsByTag, enumByValue };
    definitions.push(def);
    byName.set(name, def);
  }

  return { definitions, byName };
}

function decodeType(schema: KiwiSchema, typeId: number, reader: ByteReader): unknown {
  switch (typeId) {
    case TYPE_BOOL:
      return reader.readByte() !== 0;
    case TYPE_BYTE:
      return reader.readByte();
    case TYPE_INT:
      return reader.readVarInt();
    case TYPE_UINT:
      return reader.readVarUint();
    case TYPE_FLOAT:
      return reader.readVarFloat();
    case TYPE_STRING:
      return reader.readString();
    case TYPE_INT64:
      return reader.readVarInt64();
    case TYPE_UINT64:
      return reader.readVarUint64();
    default: {
      const def = schema.definitions[typeId];
      if (!def) throw new Error(`Unknown kiwi type id ${typeId}`);
      return decodeDefinition(schema, def, reader);
    }
  }
}

function decodeFieldValue(schema: KiwiSchema, field: KiwiField, reader: ByteReader): unknown {
  if (!field.isArray) {
    return decodeType(schema, field.typeId, reader);
  }
  const length = reader.readVarUint();
  if (field.typeId === TYPE_BYTE) {
    return reader.readBytes(length);
  }
  const arr = new Array<unknown>(length);
  for (let i = 0; i < length; i++) {
    arr[i] = decodeType(schema, field.typeId, reader);
  }
  return arr;
}

function decodeDefinition(schema: KiwiSchema, def: KiwiDefinition, reader: ByteReader): unknown {
  if (def.kind === KIND_ENUM) {
    const raw = reader.readVarUint();
    return def.enumByValue.get(raw) ?? raw;
  }
  const out: Record<string, unknown> = {};
  if (def.kind === KIND_STRUCT) {
    for (const field of def.fields) {
      out[field.name] = decodeFieldValue(schema, field, reader);
    }
    return out;
  }
  if (def.kind === KIND_MESSAGE) {
    while (true) {
      const tag = reader.readVarUint();
      if (tag === 0) break;
      const field = def.fieldsByTag.get(tag);
      if (!field) {
        throw new Error(`Unknown kiwi field tag ${tag} in message ${def.name}`);
      }
      out[field.name] = decodeFieldValue(schema, field, reader);
    }
    return out;
  }
  throw new Error(`Unknown kiwi definition kind ${def.kind}`);
}

export function decodeKiwiMessage(
  schema: KiwiSchema,
  rootName: string,
  bytes: Uint8Array,
): Record<string, unknown> {
  const def = schema.byName.get(rootName);
  if (!def) {
    throw new Error(`Kiwi schema has no root definition "${rootName}"`);
  }
  const reader = new ByteReader(bytes);
  return decodeDefinition(schema, def, reader) as Record<string, unknown>;
}

// ── `fig-kiwi` Container ─────────────────────────────────────────────────────

const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;

function decompressChunk(chunk: Uint8Array): Uint8Array {
  if (
    chunk.length >= 4 &&
    chunk[0] === ZSTD_MAGIC[0] &&
    chunk[1] === ZSTD_MAGIC[1] &&
    chunk[2] === ZSTD_MAGIC[2] &&
    chunk[3] === ZSTD_MAGIC[3]
  ) {
    return new Uint8Array(
      zlib.zstdDecompressSync(chunk, { maxOutputLength: MAX_DECOMPRESSED_BYTES }),
    );
  }
  try {
    return new Uint8Array(zlib.inflateRawSync(chunk, { maxOutputLength: MAX_DECOMPRESSED_BYTES }));
  } catch (err: any) {
    if (err?.code === "ERR_BUFFER_TOO_LARGE") throw err;
    try {
      return new Uint8Array(zlib.inflateSync(chunk, { maxOutputLength: MAX_DECOMPRESSED_BYTES }));
    } catch (inflateErr: any) {
      if (inflateErr?.code === "ERR_BUFFER_TOO_LARGE") throw inflateErr;
      return chunk;
    }
  }
}

export interface DecodedFigFile {
  prelude: string;
  formatVersion: number;
  nodeChanges: RawNodeChange[];
}

export interface RawNodeChange {
  guid?: { sessionID?: number; localID?: number };
  phase?: string;
  parentIndex?: { guid?: { sessionID?: number; localID?: number }; position?: string };
  type?: string;
  name?: string;
  visible?: boolean;
  opacity?: number;
  size?: { x?: number; y?: number };
  transform?: {
    m00?: number;
    m01?: number;
    m02?: number;
    m10?: number;
    m11?: number;
    m12?: number;
  };
  cornerRadius?: number;
  textData?: { characters?: string };
  fillPaints?: RawPaint[];
  strokePaints?: RawPaint[];
  fontName?: { family?: string; style?: string };
  fontSize?: number;
  stackMode?: string;
  stackSpacing?: number;
  symbolData?: { symbolID?: { sessionID?: number; localID?: number } };
  [key: string]: unknown;
}

interface RawPaint {
  type?: string;
  visible?: boolean;
  opacity?: number;
  color?: { r?: number; g?: number; b?: number; a?: number };
  image?: { hash?: Uint8Array | number[] };
}

export function decodeFigKiwi(bytes: Uint8Array): DecodedFigFile {
  if (bytes.length < 16) {
    throw new Error("Snapshot is too small to be a fig-kiwi file");
  }
  const prelude = textDecoder.decode(bytes.subarray(0, 8));
  if (!prelude.startsWith("fig-")) {
    throw new Error(`Unexpected snapshot header "${prelude}" (expected fig-kiwi)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const formatVersion = view.getUint32(8, true);

  const chunks: Uint8Array[] = [];
  let offset = 12;
  while (offset + 4 <= bytes.length) {
    const length = view.getUint32(offset, true);
    offset += 4;
    if (offset + length > bytes.length) {
      throw new Error(`Truncated fig-kiwi chunk at offset ${offset}`);
    }
    chunks.push(bytes.subarray(offset, offset + length));
    offset += length;
  }

  if (chunks.length < 2) {
    throw new Error(`Expected at least 2 fig-kiwi chunks, got ${chunks.length}`);
  }

  const schemaBytes = decompressChunk(chunks[0]);
  const dataBytes = decompressChunk(chunks[1]);
  const schema = decodeBinarySchema(schemaBytes);
  const message = decodeKiwiMessage(schema, "Message", dataBytes);
  const nodeChanges = Array.isArray(message.nodeChanges)
    ? (message.nodeChanges as RawNodeChange[])
    : [];

  return { prelude, formatVersion, nodeChanges };
}

// ── Normalized Tree ──────────────────────────────────────────────────────────

export interface FigNode {
  id: string;
  type: string;
  name: string;
  parentId: string | null;
  position: string;
  children: string[];
  visible: boolean;
  opacity: number;
  size?: { x: number; y: number };
  pos?: { x: number; y: number };
  text?: string;
  fills?: string[];
  strokes?: string[];
  cornerRadius?: number;
  font?: string;
  layout?: string;
  symbolId?: string;
}

export interface FigTree {
  byId: Map<string, FigNode>;
  roots: string[];
  /** Human-readable ancestor path ("Page / Frame / Button"). */
  pathOf(id: string): string;
}

function formatGuid(guid?: { sessionID?: number; localID?: number }): string | null {
  if (!guid || typeof guid.sessionID !== "number" || typeof guid.localID !== "number") {
    return null;
  }
  return `${guid.sessionID}:${guid.localID}`;
}

function byteHex(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v * 255)))
    .toString(16)
    .padStart(2, "0");
}

function summarizePaint(paint: RawPaint): string | null {
  if (paint.visible === false) return null;
  const type = paint.type ?? "SOLID";
  if (type === "SOLID" && paint.color) {
    const { r = 0, g = 0, b = 0, a = 1 } = paint.color;
    const hex = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;
    const alpha = (paint.opacity ?? 1) * a;
    return alpha < 0.995 ? `${hex}/${Math.round(alpha * 100)}%` : hex;
  }
  if (type === "IMAGE" && paint.image?.hash && paint.image.hash.length >= 4) {
    let prefix = "";
    for (let i = 0; i < 4; i++) {
      prefix += (paint.image.hash[i] & 0xff).toString(16).padStart(2, "0");
    }
    return `image:${prefix}`;
  }
  return type.toLowerCase();
}

function summarizePaints(paints?: RawPaint[]): string[] | undefined {
  if (!Array.isArray(paints) || paints.length === 0) return undefined;
  const out = paints.map(summarizePaint).filter((p): p is string => p !== null);
  return out.length > 0 ? out : undefined;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function buildFigTree(nodeChanges: RawNodeChange[]): FigTree {
  const byId = new Map<string, FigNode>();

  for (const nc of nodeChanges) {
    if (nc.phase === "REMOVED") continue;
    const id = formatGuid(nc.guid);
    if (!id) continue;

    const parentId = formatGuid(nc.parentIndex?.guid);
    const position = nc.parentIndex?.position ?? "";
    const fills = summarizePaints(nc.fillPaints);
    const strokes = summarizePaints(nc.strokePaints);
    const size =
      nc.size && typeof nc.size.x === "number" && typeof nc.size.y === "number"
        ? { x: round1(nc.size.x), y: round1(nc.size.y) }
        : undefined;
    const pos =
      nc.transform && typeof nc.transform.m02 === "number" && typeof nc.transform.m12 === "number"
        ? { x: round1(nc.transform.m02), y: round1(nc.transform.m12) }
        : undefined;
    const font = nc.fontName?.family
      ? `${nc.fontName.family}${nc.fontName.style ? ` ${nc.fontName.style}` : ""}${typeof nc.fontSize === "number" ? ` ${round1(nc.fontSize)}px` : ""}`
      : undefined;
    const layout =
      nc.stackMode && nc.stackMode !== "NONE"
        ? `${nc.stackMode.toLowerCase()}${typeof nc.stackSpacing === "number" ? ` gap=${round1(nc.stackSpacing)}` : ""}`
        : undefined;
    const symbolId = formatGuid(nc.symbolData?.symbolID) ?? undefined;
    const text = typeof nc.textData?.characters === "string" ? nc.textData.characters : undefined;

    byId.set(id, {
      id,
      type: nc.type ?? "NODE",
      name: nc.name ?? "",
      parentId,
      position,
      children: [],
      visible: nc.visible !== false,
      opacity: typeof nc.opacity === "number" ? round1(nc.opacity) : 1,
      size,
      pos,
      text,
      fills,
      strokes,
      cornerRadius:
        typeof nc.cornerRadius === "number" && nc.cornerRadius > 0
          ? round1(nc.cornerRadius)
          : undefined,
      font,
      layout,
      symbolId,
    });
  }

  const roots: string[] = [];
  for (const node of byId.values()) {
    if (node.parentId && byId.has(node.parentId)) {
      byId.get(node.parentId)!.children.push(node.id);
    } else {
      roots.push(node.id);
    }
  }

  const byPos = (a: string, b: string) => {
    const pa = byId.get(a)?.position ?? "";
    const pb = byId.get(b)?.position ?? "";
    return pa < pb ? -1 : pa > pb ? 1 : a.localeCompare(b);
  };
  roots.sort(byPos);
  for (const node of byId.values()) {
    if (node.children.length > 1) node.children.sort(byPos);
  }

  const pathOf = (id: string): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur = byId.get(id);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.type !== "DOCUMENT") {
        parts.push((cur.name ? cur.name.replace(/\s+/g, " ") : "") || cur.type);
      }
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.reverse().join(" / ") || id;
  };

  return { byId, roots, pathOf };
}

// ── Tree Formatting ──────────────────────────────────────────────────────────

function clipText(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatNodeDetails(node: FigNode): string {
  const parts: string[] = [];
  if (!node.visible) parts.push("hidden");
  if (node.size && (node.size.x !== 0 || node.size.y !== 0)) {
    parts.push(`${node.size.x}×${node.size.y}`);
  }
  if (node.opacity < 1) parts.push(`opacity:${node.opacity}`);
  if (node.fills?.length) parts.push(`fill:${node.fills.join(",")}`);
  if (node.strokes?.length) parts.push(`stroke:${node.strokes.join(",")}`);
  if (node.cornerRadius) parts.push(`r:${node.cornerRadius}`);
  if (node.font) parts.push(`font:${node.font}`);
  if (node.layout) parts.push(`layout:${node.layout}`);
  if (node.text !== undefined) parts.push(`"${clipText(node.text)}"`);
  return parts.length > 0 ? ` [${parts.join(" · ")}]` : "";
}

export interface FormatTreeOptions {
  nodeId?: string | null;
  depth?: number;
  includeDetails?: boolean;
  maxNodes?: number;
}

export function formatVersionTree(tree: FigTree, opts: FormatTreeOptions = {}): string {
  const maxNodes = opts.maxNodes ?? 250;
  const maxDepth = opts.depth ?? (opts.nodeId ? 4 : 2);
  const details = opts.includeDetails ?? Boolean(opts.nodeId);

  let startIds: string[];
  if (opts.nodeId) {
    if (!tree.byId.has(opts.nodeId)) {
      return `Node ${opts.nodeId} was not found in this version.`;
    }
    startIds = [opts.nodeId];
  } else {
    startIds = tree.roots;
  }

  const lines: string[] = [];
  let emitted = 0;
  let truncated = false;

  const walk = (id: string, depth: number) => {
    if (emitted >= maxNodes) {
      truncated = true;
      return;
    }
    const node = tree.byId.get(id);
    if (!node) return;
    emitted++;
    const indent = "  ".repeat(depth);
    const cleanName = node.name ? node.name.replace(/\s+/g, " ") : "";
    const label = cleanName ? ` ${cleanName}` : "";
    const extra = details
      ? formatNodeDetails(node)
      : node.text !== undefined
        ? ` "${clipText(node.text, 50)}"`
        : !node.visible
          ? " [hidden]"
          : "";
    const childHint =
      depth >= maxDepth && node.children.length > 0 ? ` (+${node.children.length} children)` : "";
    lines.push(`${indent}${node.type}${label} #${node.id}${extra}${childHint}`);

    if (depth < maxDepth) {
      for (const childId of node.children) {
        walk(childId, depth + 1);
      }
    }
  };

  for (const rootId of startIds) {
    walk(rootId, 0);
  }

  if (truncated) {
    lines.push(`… truncated at ${maxNodes} nodes (pass nodeId or a smaller depth to narrow).`);
  }
  return lines.join("\n");
}

// ── Structural Diff ──────────────────────────────────────────────────────────

export interface NodeDiffEntry {
  id: string;
  type: string;
  path: string;
  changes: string[];
}

export interface AddedRemovedEntry {
  id: string;
  type: string;
  path: string;
  descendants: number;
  summary: string;
}

export interface VersionDiff {
  added: AddedRemovedEntry[];
  removed: AddedRemovedEntry[];
  modified: NodeDiffEntry[];
  totalAdded: number;
  totalRemoved: number;
  totalModified: number;
  truncated: boolean;
}

function collectSubtreeIds(tree: FigTree, rootId: string): Set<string> {
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    const node = tree.byId.get(id);
    if (!node) continue;
    out.add(id);
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i]);
    }
  }
  return out;
}

function countDescendants(tree: FigTree, id: string, scope: Set<string> | null): number {
  let count = 0;
  const node = tree.byId.get(id);
  if (!node) return 0;
  const stack = [...node.children];
  const seen = new Set<string>([id]);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (scope && !scope.has(cur)) continue;
    count++;
    const n = tree.byId.get(cur);
    if (n) {
      for (const c of n.children) stack.push(c);
    }
  }
  return count;
}

function arraysEqual(a?: string[], b?: string[]): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffNodeProps(before: FigNode, after: FigNode): string[] {
  const changes: string[] = [];
  if (before.name !== after.name) {
    changes.push(
      `name: "${before.name.replace(/\s+/g, " ")}" → "${after.name.replace(/\s+/g, " ")}"`,
    );
  }
  if (before.type !== after.type) {
    changes.push(`type: ${before.type} → ${after.type}`);
  }
  if (before.parentId !== after.parentId) {
    changes.push(`parent: ${before.parentId ?? "root"} → ${after.parentId ?? "root"}`);
  }
  if (before.visible !== after.visible) {
    changes.push(`visible: ${before.visible} → ${after.visible}`);
  }
  if (Math.abs(before.opacity - after.opacity) >= 0.05) {
    changes.push(`opacity: ${before.opacity} → ${after.opacity}`);
  }
  if (before.text !== after.text) {
    changes.push(
      `text: "${clipText(before.text ?? "", 60)}" → "${clipText(after.text ?? "", 60)}"`,
    );
  }
  if (
    before.size &&
    after.size &&
    (Math.abs(before.size.x - after.size.x) >= 0.5 || Math.abs(before.size.y - after.size.y) >= 0.5)
  ) {
    changes.push(`size: ${before.size.x}×${before.size.y} → ${after.size.x}×${after.size.y}`);
  }
  if (
    before.pos &&
    after.pos &&
    (Math.abs(before.pos.x - after.pos.x) >= 0.5 || Math.abs(before.pos.y - after.pos.y) >= 0.5)
  ) {
    changes.push(`pos: (${before.pos.x},${before.pos.y}) → (${after.pos.x},${after.pos.y})`);
  }
  if (!arraysEqual(before.fills, after.fills)) {
    changes.push(
      `fills: ${(before.fills ?? ["none"]).join(",")} → ${(after.fills ?? ["none"]).join(",")}`,
    );
  }
  if (!arraysEqual(before.strokes, after.strokes)) {
    changes.push(
      `strokes: ${(before.strokes ?? ["none"]).join(",")} → ${(after.strokes ?? ["none"]).join(",")}`,
    );
  }
  if ((before.cornerRadius ?? 0) !== (after.cornerRadius ?? 0)) {
    changes.push(`radius: ${before.cornerRadius ?? 0} → ${after.cornerRadius ?? 0}`);
  }
  if (before.font !== after.font) {
    changes.push(`font: ${before.font ?? "none"} → ${after.font ?? "none"}`);
  }
  if (before.layout !== after.layout) {
    changes.push(`layout: ${before.layout ?? "none"} → ${after.layout ?? "none"}`);
  }
  if (before.symbolId !== after.symbolId) {
    changes.push(`component: ${before.symbolId ?? "none"} → ${after.symbolId ?? "none"}`);
  }
  return changes;
}

export interface DiffOptions {
  nodeId?: string | null;
  maxChanges?: number;
}

export function diffFigTrees(
  fromTree: FigTree,
  toTree: FigTree,
  opts: DiffOptions = {},
): VersionDiff {
  const maxChanges = opts.maxChanges ?? 100;
  const fromScope = opts.nodeId ? collectSubtreeIds(fromTree, opts.nodeId) : null;
  const toScope = opts.nodeId ? collectSubtreeIds(toTree, opts.nodeId) : null;

  const fromIds = fromScope ?? new Set(fromTree.byId.keys());
  const toIds = toScope ?? new Set(toTree.byId.keys());

  const addedAll: AddedRemovedEntry[] = [];
  for (const id of toIds) {
    if (fromIds.has(id)) continue;
    const node = toTree.byId.get(id)!;
    // Collapse descendants whose parent was also added in this diff.
    if (node.parentId && toIds.has(node.parentId) && !fromIds.has(node.parentId)) continue;
    addedAll.push({
      id,
      type: node.type,
      path: toTree.pathOf(id),
      descendants: countDescendants(toTree, id, toScope),
      summary: formatNodeDetails(node),
    });
  }

  const removedAll: AddedRemovedEntry[] = [];
  for (const id of fromIds) {
    if (toIds.has(id)) continue;
    const node = fromTree.byId.get(id)!;
    // Collapse descendants whose parent was also removed.
    if (node.parentId && fromIds.has(node.parentId) && !toIds.has(node.parentId)) continue;
    removedAll.push({
      id,
      type: node.type,
      path: fromTree.pathOf(id),
      descendants: countDescendants(fromTree, id, fromScope),
      summary: formatNodeDetails(node),
    });
  }

  const modifiedAll: NodeDiffEntry[] = [];
  for (const id of toIds) {
    if (!fromIds.has(id)) continue;
    const before = fromTree.byId.get(id)!;
    const after = toTree.byId.get(id)!;
    const changes = diffNodeProps(before, after);
    if (before.children.length > 1 && after.children.length > 1) {
      const afterChildSet = new Set(after.children);
      const commonBefore = before.children.filter((c) => afterChildSet.has(c));
      if (commonBefore.length > 1) {
        const beforeChildSet = new Set(commonBefore);
        const commonAfter = after.children.filter((c) => beforeChildSet.has(c));
        if (!arraysEqual(commonBefore, commonAfter)) {
          changes.push("children reordered");
        }
      }
    }
    if (changes.length > 0) {
      modifiedAll.push({
        id,
        type: after.type,
        path: toTree.pathOf(id),
        changes,
      });
    }
  }

  const added: AddedRemovedEntry[] = [];
  const removed: AddedRemovedEntry[] = [];
  const modified: NodeDiffEntry[] = [];
  let budget = maxChanges;

  for (const entry of addedAll) {
    if (budget <= 0) break;
    added.push(entry);
    budget--;
  }
  for (const entry of removedAll) {
    if (budget <= 0) break;
    removed.push(entry);
    budget--;
  }
  for (const entry of modifiedAll) {
    if (budget <= 0) break;
    modified.push(entry);
    budget--;
  }

  const truncated =
    added.length < addedAll.length ||
    removed.length < removedAll.length ||
    modified.length < modifiedAll.length;

  return {
    added,
    removed,
    modified,
    totalAdded: addedAll.length,
    totalRemoved: removedAll.length,
    totalModified: modifiedAll.length,
    truncated,
  };
}

export function formatVersionDiff(
  fromLabel: string,
  toLabel: string,
  diff: VersionDiff,
  nodeId?: string | null,
): string {
  const scope = nodeId ? ` (subtree #${nodeId})` : "";
  if (diff.totalAdded === 0 && diff.totalRemoved === 0 && diff.totalModified === 0) {
    return `No structural differences between version ${fromLabel} and ${toLabel}${scope}.`;
  }

  const lines: string[] = [
    `Diff ${fromLabel} → ${toLabel}${scope}: +${diff.totalAdded} added, -${diff.totalRemoved} removed, ~${diff.totalModified} modified`,
  ];

  if (diff.added.length > 0) {
    lines.push("", "Added:");
    for (const entry of diff.added) {
      const desc = entry.descendants > 0 ? ` (+${entry.descendants} descendants)` : "";
      lines.push(`+ ${entry.type} ${entry.path} #${entry.id}${entry.summary}${desc}`);
    }
  }

  if (diff.removed.length > 0) {
    lines.push("", "Removed:");
    for (const entry of diff.removed) {
      const desc = entry.descendants > 0 ? ` (-${entry.descendants} descendants)` : "";
      lines.push(`- ${entry.type} ${entry.path} #${entry.id}${entry.summary}${desc}`);
    }
  }

  if (diff.modified.length > 0) {
    lines.push("", "Modified:");
    for (const entry of diff.modified) {
      lines.push(`~ ${entry.type} ${entry.path} #${entry.id}: ${entry.changes.join("; ")}`);
    }
  }

  if (diff.truncated) {
    lines.push(
      "",
      "… output truncated (pass nodeId to focus on one frame/page, or raise maxChanges).",
    );
  }

  return lines.join("\n");
}
