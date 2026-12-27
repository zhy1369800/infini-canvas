import {
createContext,
useCallback,
useContext,
useEffect,
useMemo,
useRef,
useState,
type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
AlertTriangle,
ArrowDown,
ArrowUp,
Camera,
Check,
ChevronDown,
ChevronUp,
Crosshair,
Clapperboard,
Copy,
Cpu,
Download,
Eye,
EyeOff,
Film,
Frame,
HelpCircle,
History,
Image as ImageIcon,
ImagePlus,
Images,
Layers,
Link2,
ListVideo,
Loader2,
Map as MapIcon,
Maximize,
Minus,
Pencil,
Play,
Plus,
Scissors,
Search,
Sparkles,
SquarePen,
StickyNote,
Trash2,
Type,
Undo2,
Unlink,
Upload,
User,
X,
} from "lucide-react";
import { bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type ImageModelPreset = ApiResponse<
  typeof api,
  "listImageModelPresets"
>["presets"][number];
type VisionModelPreset = ApiResponse<
  typeof api,
  "listVisionModelPresets"
>["presets"][number];
type ModelPresetKind = "image" | "vision";
type CanvasData = ApiResponse<typeof api, "getCanvas">;
type CanvasInfo = ApiResponse<typeof api, "listCanvases">["canvases"][number];
type CanvasNode = CanvasData["nodes"][number];
type CanvasEdge = CanvasData["edges"][number];
type ReferenceGroup = CanvasData["referenceGroups"][number];
type GenerationQueue = CanvasData["generationQueues"][number];
type QueueItem = GenerationQueue["items"][number];
type NodeVersion = ApiResponse<typeof api, "listNodeVersions">["versions"][number];
type ConsistencyCheck = NonNullable<NodeVersion["consistency"]>;
type ConsistencyStatus = ConsistencyCheck["overall"];
type GenerationPreview = ApiResponse<typeof api, "previewGeneration">;
type PreviewMode = GenerationPreview["modes"][number];
type Kind = CanvasNode["kind"];
type Meta = CanvasNode["meta"];
type TrashItem = ApiResponse<typeof api, "listTrash">["items"][number];

/** Notice callback; with a trashId it becomes a 10-second undo toast. */
type NoticeFn = (msg: string, undo?: { trashId: number }) => void;

/**
 * Full-screen image viewer （点击图片放大）: card thumbnails, the panel
 * preview and version-history thumbnails all open the same lightbox
 * through this context. The image is shown whole (object-contain,
 * never cropped); pinch / wheel / double-tap zoom, drag pans while
 * zoomed, and the close button, blank area, or Escape dismisses it.
 */
type LightboxImage = { src: string; title: string };
const ImageLightboxContext = createContext<(img: LightboxImage) => void>(() => {});
const useOpenImageLightbox = () => useContext(ImageLightboxContext);

const LIGHTBOX_MAX_SCALE = 6;

function ImageLightbox({
  image,
  onClose,
}: {
  image: LightboxImage;
  onClose: () => void;
}) {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const stageRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<{
    pointers: Map<number, { x: number; y: number }>;
    startDist: number;
    startScale: number;
    startX: number;
    startY: number;
    startMid: { x: number; y: number };
    downX: number;
    downY: number;
    downAt: number;
    moved: boolean;
    /** Press started on the blank stage (not the picture). Pointer
     * capture retargets the later click to the stage either way, so
     * blank-close must key off where the press began. */
    downOnBlank: boolean;
    lastTapAt: number;
    lastTapX: number;
    lastTapY: number;
  }>({
    pointers: new Map(),
    startDist: 1,
    startScale: 1,
    startX: 0,
    startY: 0,
    startMid: { x: 0, y: 0 },
    downX: 0,
    downY: 0,
    downAt: 0,
    moved: false,
    downOnBlank: false,
    lastTapAt: 0,
    lastTapX: 0,
    lastTapY: 0,
  });

  const clampView = useCallback((scale: number, x: number, y: number) => {
    const s = Math.min(LIGHTBOX_MAX_SCALE, Math.max(1, scale));
    if (s <= 1) return { scale: 1, x: 0, y: 0 };
    const w = window.innerWidth;
    const h = window.innerHeight;
    const maxX = (w * (s - 1)) / 2 + 40;
    const maxY = (h * (s - 1)) / 2 + 40;
    return {
      scale: s,
      x: Math.min(maxX, Math.max(-maxX, x)),
      y: Math.min(maxY, Math.max(-maxY, y)),
    };
  }, []);

  const zoomTo = useCallback(
    (scale: number, cx?: number, cy?: number) => {
      setView((v) => {
        const s = Math.min(LIGHTBOX_MAX_SCALE, Math.max(1, scale));
        if (s <= 1) return { scale: 1, x: 0, y: 0 };
        // Keep the tapped/pointed spot roughly under the finger.
        const px = (cx ?? window.innerWidth / 2) - window.innerWidth / 2;
        const py = (cy ?? window.innerHeight / 2) - window.innerHeight / 2;
        const ratio = s / v.scale;
        return clampView(s, px - (px - v.x) * ratio, py - (py - v.y) * ratio);
      });
    },
    [clampView],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Wheel zoom needs a non-passive listener so the page behind never
  // scrolls/zooms along.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setView((v) => {
        const s = Math.min(
          LIGHTBOX_MAX_SCALE,
          Math.max(1, v.scale * Math.exp(-e.deltaY * 0.0016)),
        );
        if (s <= 1) return { scale: 1, x: 0, y: 0 };
        const px = e.clientX - window.innerWidth / 2;
        const py = e.clientY - window.innerHeight / 2;
        const ratio = s / v.scale;
        return clampView(s, px - (px - v.x) * ratio, py - (py - v.y) * ratio);
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [clampView]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    g.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const pts = [...g.pointers.values()];
    g.startScale = view.scale;
    g.startX = view.x;
    g.startY = view.y;
    if (pts.length === 2) {
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      g.startDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      g.startMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      g.moved = true;
    } else if (pts.length === 1) {
      g.downOnBlank = e.target === e.currentTarget;
      g.downX = e.clientX;
      g.downY = e.clientY;
      g.downAt = Date.now();
      g.moved = false;
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g.pointers.has(e.pointerId)) return;
    g.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...g.pointers.values()];
    if (pts.length === 2) {
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scale = g.startScale * (dist / g.startDist);
      setView(
        clampView(
          scale,
          g.startX + (mid.x - g.startMid.x),
          g.startY + (mid.y - g.startMid.y),
        ),
      );
      return;
    }
    if (pts.length === 1) {
      const dx = e.clientX - g.downX;
      const dy = e.clientY - g.downY;
      if (Math.hypot(dx, dy) > 6) g.moved = true;
      if (g.moved && view.scale > 1) {
        setView(clampView(view.scale, g.startX + dx, g.startY + dy));
      }
    }
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    const wasSingle = g.pointers.size === 1;
    g.pointers.delete(e.pointerId);
    if (!wasSingle || g.moved || Date.now() - g.downAt > 350) return;
    // A tap: a second tap nearby toggles zoom (double-tap / double-click
    // via pointer events, so touch and mouse behave the same).
    const now = Date.now();
    const isDouble =
      now - g.lastTapAt < 350 &&
      Math.hypot(e.clientX - g.lastTapX, e.clientY - g.lastTapY) < 48;
    if (isDouble) {
      g.lastTapAt = 0;
      if (view.scale > 1) setView({ scale: 1, x: 0, y: 0 });
      else zoomTo(2.5, e.clientX, e.clientY);
    } else {
      g.lastTapAt = now;
      g.lastTapX = e.clientX;
      g.lastTapY = e.clientY;
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`放大查看图片：${image.title || "图片"}`}
      className="fixed inset-0 z-[100] flex flex-col bg-black text-white"
    >
      <div className="flex items-center gap-2 px-4 pb-2 pt-safe">
        <p className="min-w-0 flex-1 truncate pt-3 text-sm font-medium">
          {image.title || "图片"}
        </p>
        <span className="shrink-0 pt-3 text-xs text-white/60">
          {Math.round(view.scale * 100)}%
        </span>
        <button
          type="button"
          aria-label="缩小图片"
          disabled={view.scale <= 1}
          onClick={() => zoomTo(view.scale / 1.5)}
          className="mt-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 disabled:opacity-40"
        >
          <Minus size={18} />
        </button>
        <button
          type="button"
          aria-label="放大图片"
          disabled={view.scale >= LIGHTBOX_MAX_SCALE}
          onClick={() => zoomTo(view.scale * 1.5)}
          className="mt-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 disabled:opacity-40"
        >
          <Plus size={18} />
        </button>
        <button
          type="button"
          aria-label="关闭放大查看"
          onClick={onClose}
          className="mt-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10"
        >
          <X size={20} />
        </button>
      </div>
      <div
        ref={stageRef}
        data-lightbox-stage
        className="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden"
        style={{ cursor: view.scale > 1 ? "grab" : "zoom-in" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={() => {
          // Clicking the blank area around the picture closes; clicking
          // the picture itself only feeds double-tap zoom. (The click's
          // own target is always the stage after pointer capture, so
          // this keys off where the press began.)
          const g = gesture.current;
          if (g.downOnBlank && !g.moved) onClose();
        }}
      >
        <img
          src={image.src}
          alt={image.title || "图片"}
          draggable={false}
          className="max-h-full max-w-full object-contain"
          style={{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}
        />
      </div>
      <p className="px-4 pb-safe pt-2 text-center text-xs text-white/60">
        <span className="block pb-3">
          双指或滚轮缩放 · 双击放大/还原 · 放大后拖动平移 · 点空白处关闭
        </span>
      </p>
    </div>
  );
}

interface UndoToast {
  id: number;
  trashId: number;
  message: string;
  needsDependencyRestore?: boolean;
  busy?: boolean;
}

/**
 * Which way an image node is currently generating: 文生图 (text only) or
 * 图生图 (with reference images). The node's server status only says
 * "generating", so without this the two buttons shared one spinner and
 * clicking 图生图 made 文生图 look like it was generating too. This is
 * display state only — kept client-side (localStorage so a reload during
 * a background 图生图 still names the right mode), never written to the
 * node. "starting" = clicked, start request still in flight; "running" =
 * start request returned (built-in 图生图 continues in the background).
 * An entry clears once the node is seen generating and then leaves that
 * status, or after a grace period if it finished before the client ever
 * observed "generating" — so a fast finish/failure or a reload mid-way
 * can never leave a stuck 生成中 badge.
 */
type ImageGenMode = "text" | "image";
type ImageGenState = {
  mode: ImageGenMode;
  phase: "starting" | "running";
  at: number;
  seenGenerating?: boolean;
};
const IMAGE_GEN_MODES_KEY = "image-gen-modes-v1";

function loadImageGenModes(): Record<number, ImageGenState> {
  try {
    const raw = localStorage.getItem(IMAGE_GEN_MODES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<ImageGenState>>;
    const out: Record<number, ImageGenState> = {};
    for (const [id, entry] of Object.entries(parsed)) {
      const nodeId = Number(id);
      if (!Number.isInteger(nodeId) || nodeId <= 0) continue;
      if (entry.mode !== "text" && entry.mode !== "image") continue;
      // A generation older than a day is long over; don't resurrect it.
      if (typeof entry.at !== "number" || Date.now() - entry.at > 24 * 60 * 60 * 1000) continue;
      out[nodeId] = {
        mode: entry.mode,
        // A restored entry has no start request in flight in this
        // session: treat it as running so it clears if the generation
        // already finished while the page was away.
        phase: "running",
        at: entry.at,
        seenGenerating: entry.seenGenerating === true,
      };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Which generation request is currently in flight for a node, started
 * from either the card buttons or the detail panel. App owns this
 * registry so both surfaces show the same spinner/disabled state even
 * before the node's server status flips to "generating" (synchronous
 * preset calls, background start requests). It clears when the start
 * request settles; background generation after that is tracked by the
 * node status + ImageGenState above.
 */
type GenInFlightMode = "text" | "image" | "video";

/** Unsaved detail-panel edits for a node, shared with card generation. */
type NodeDraft = { title: string; body: string; meta: Meta };

const KIND_LABEL: Record<Kind, string> = {
  prompt: "提示词",
  reference: "参考图",
  image: "图片",
  video: "视频段",
  note: "便签",
  frame: "分组框",
  character: "人物档案",
};

const KIND_COLOR: Record<Kind, string> = {
  prompt: "var(--dim)",
  reference: "var(--amber)",
  image: "var(--accent)",
  video: "var(--cyan)",
  note: "var(--amber)",
  frame: "var(--dim)",
  character: "#a04d8c",
};

const ROLE_OPTIONS = ["锁脸", "锁服装", "锁背景", "首帧", "尾帧", "自由参考"];

/**
 * Minimap rectangle colors: one distinct hue per kind (the card dot
 * colors intentionally repeat, which would blur kinds together at
 * thumbnail size). Frame groups render as a dashed outline instead.
 */
const MINIMAP_COLOR: Record<Kind, string> = {
  prompt: "#8b6cc9",
  reference: "var(--amber)",
  image: "var(--accent)",
  video: "var(--cyan)",
  note: "#7a9e43",
  frame: "var(--dim)",
  character: "#a04d8c",
};

const KIND_ORDER: Kind[] = [
  "prompt",
  "reference",
  "character",
  "image",
  "video",
  "note",
  "frame",
];

/** Human status for search results; queue place wins over node status. */
function nodeStatusLabel(node: CanvasNode, queueItem?: QueueItem | null): string {
  if (queueItem) return queueItem.status === "running" ? "队列生成中" : "排队中";
  if (node.status === "generating") return "生成中";
  if (node.status === "failed") return "生成失败";
  if (node.status === "done") return "已有结果";
  if (node.kind === "image" || node.kind === "video") return "未生成";
  if (node.kind === "reference") return node.mediaUrl ? "已有图" : "还没图";
  if (node.kind === "character") return "人物档案";
  return "草稿";
}

/** Status words a search may use, synonyms included （未生成/失败/排队…). */
function nodeStatusSearchText(node: CanvasNode, queueItem?: QueueItem | null): string {
  if (queueItem) {
    return queueItem.status === "running"
      ? "队列生成中 生成中 排队"
      : "排队中 排队 等待生成";
  }
  if (node.status === "generating") return "生成中 正在生成";
  if (node.status === "failed") return "生成失败 失败";
  if (node.status === "done") return "已生成 已有结果 完成";
  if (node.kind === "image" || node.kind === "video") return "未生成 还没生成 草稿";
  if (node.kind === "reference") return node.mediaUrl ? "已有图 草稿" : "还没图 没图 草稿";
  if (node.kind === "character") return "人物档案 档案 人物一致性";
  return "草稿";
}

interface SearchHit {
  node: CanvasNode;
  statusLabel: string;
  snippet: string;
  /** Lower sorts first: title hit, then body hit, then type/status hit. */
  rank: number;
}

/**
 * Search the current canvas's live nodes (the canvas query already
 * excludes trash) by title, body keywords, kind label and status.
 * Whitespace-separated keywords must all match somewhere on the node.
 */
function searchNodes(
  nodes: CanvasNode[],
  queueItemByNode: Map<number, QueueItem>,
  query: string,
  kindFilter: Kind | "all",
): SearchHit[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits: SearchHit[] = [];
  for (const node of nodes) {
    if (kindFilter !== "all" && node.kind !== kindFilter) continue;
    const queueItem = queueItemByNode.get(node.id) ?? null;
    const kindText = `${KIND_LABEL[node.kind]}${node.meta.isStitchedOutput ? " 拼接成片" : ""}`;
    const fields = [
      node.title,
      node.body,
      kindText,
      nodeStatusSearchText(node, queueItem),
      node.meta.role ?? "",
      node.meta.dialogue ?? "",
      node.meta.outfit ?? "",
      node.meta.prohibitions ?? "",
    ];
    const haystack = fields.join("\n").toLowerCase();
    if (!tokens.every((t) => haystack.includes(t))) continue;

    const titleLower = node.title.toLowerCase();
    const bodyLower = node.body.toLowerCase();
    const firstToken = tokens[0] ?? "";
    let rank = 3;
    if (tokens.length === 0) rank = 4;
    else if (titleLower.includes(query.trim().toLowerCase())) rank = 0;
    else if (tokens.some((t) => titleLower.includes(t))) rank = 1;
    else if (tokens.some((t) => bodyLower.includes(t))) rank = 2;

    // Snippet: context around the first body hit, else the body's
    // opening, else what matched (type/status/role) spelled out.
    let snippet = "";
    const bodyHitAt = firstToken ? bodyLower.indexOf(firstToken) : -1;
    if (bodyHitAt >= 0) {
      const start = Math.max(0, bodyHitAt - 26);
      const end = Math.min(node.body.length, bodyHitAt + firstToken.length + 42);
      snippet = `${start > 0 ? "…" : ""}${node.body.slice(start, end).replace(/\s+/g, " ")}${end < node.body.length ? "…" : ""}`;
    } else if (node.body.trim()) {
      const flat = node.body.trim().replace(/\s+/g, " ");
      snippet = flat.length > 76 ? `${flat.slice(0, 76)}…` : flat;
    } else if (node.meta.role) {
      snippet = `锁定职责：${node.meta.role}`;
    } else {
      snippet = "（无正文）";
    }
    hits.push({ node, statusLabel: nodeStatusLabel(node, queueItem), snippet, rank });
  }
  hits.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (tokens.length === 0) {
      // Browsing with no keyword: reading order on the canvas.
      return a.node.y - b.node.y || a.node.x - b.node.x;
    }
    return (
      KIND_ORDER.indexOf(a.node.kind) - KIND_ORDER.indexOf(b.node.kind) ||
      a.node.title.localeCompare(b.node.title, "zh")
    );
  });
  return hits;
}

/** Split text around keyword hits so results can <mark> them. */
function highlightSegments(
  text: string,
  query: string,
): { text: string; hit: boolean }[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || !text) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const segments: { text: string; hit: boolean }[] = [];
  let at = 0;
  while (at < text.length) {
    let nextAt = -1;
    let nextToken = "";
    for (const token of tokens) {
      const found = lower.indexOf(token, at);
      if (found >= 0 && (nextAt < 0 || found < nextAt)) {
        nextAt = found;
        nextToken = token;
      }
    }
    if (nextAt < 0) break;
    if (nextAt > at) segments.push({ text: text.slice(at, nextAt), hit: false });
    segments.push({ text: text.slice(nextAt, nextAt + nextToken.length), hit: true });
    at = nextAt + nextToken.length;
  }
  if (at < text.length) segments.push({ text: text.slice(at), hit: false });
  return segments.length > 0 ? segments : [{ text, hit: false }];
}

/**
 * Persisted link order: edges into a node sort by sortOrder (creation
 * order as tiebreak), and reference/image edges in that order are
 * 图1、图2、图3… — the same order the server composes prompts and
 * sends references in, so panel numbering never disagrees with
 * generation.
 */
function compareEdges(a: CanvasEdge, b: CanvasEdge): number {
  return a.sortOrder - b.sortOrder || a.id - b.id;
}

function incomingFor(
  nodeId: number,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): { edge: CanvasEdge; from: CanvasNode }[] {
  return edges
    .filter((e) => e.toId === nodeId)
    .sort(compareEdges)
    .map((e) => ({ edge: e, from: nodes.find((n) => n.id === e.fromId) }))
    .filter((r): r is { edge: CanvasEdge; from: CanvasNode } => !!r.from);
}

/** Lock role as generation reads it: the reference node's own role first. */
function refRoleOf(edge: CanvasEdge, from: CanvasNode): string {
  return from.meta.role || edge.label || "自由参考";
}

function isFrameRef(edge: CanvasEdge, from: CanvasNode): boolean {
  const role = refRoleOf(edge, from);
  return role === "首帧" || role === "尾帧" || edge.label === "首帧" || edge.label === "尾帧";
}

/**
 * 人物档案 expansion, mirroring the server's effectiveRefs: the
 * target's own first/tail-frame references first, then each linked
 * profile's hung pictures in profile order (profiles in link order),
 * then the target's other direct references; the same picture reached
 * twice appears once with every source recorded. Generation buttons,
 * the 文生图 ignore confirmation and preset picture supply all read
 * this, so the client never counts or sends a different set than the
 * server assembles.
 */
interface EffectiveRefEntry {
  edge: CanvasEdge;
  from: CanvasNode;
  source: "direct" | "character";
  character?: CanvasNode;
  sourceLabel: string;
  alsoSources: string[];
}

function characterProfilesFor(
  nodeId: number,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): { edge: CanvasEdge; from: CanvasNode; refs: { edge: CanvasEdge; from: CanvasNode }[] }[] {
  return incomingFor(nodeId, nodes, edges)
    .filter((r) => r.from.kind === "character")
    .map((r) => ({
      edge: r.edge,
      from: r.from,
      refs: incomingFor(r.from.id, nodes, edges).filter(
        (h) => h.from.kind === "reference" || h.from.kind === "image",
      ),
    }));
}

function effectiveRefsFor(
  nodeId: number,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): EffectiveRefEntry[] {
  const incoming = incomingFor(nodeId, nodes, edges);
  const direct = incoming.filter(
    (r) => r.from.kind === "reference" || r.from.kind === "image",
  );
  const profiles = characterProfilesFor(nodeId, nodes, edges);
  const candidates: EffectiveRefEntry[] = [
    ...direct
      .filter((r) => isFrameRef(r.edge, r.from))
      .map((r) => ({
        ...r,
        source: "direct" as const,
        sourceLabel: "直连",
        alsoSources: [] as string[],
      })),
    ...profiles.flatMap((p) =>
      p.refs.map((r) => ({
        ...r,
        source: "character" as const,
        character: p.from,
        sourceLabel: `档案「${p.from.title || "人物档案"}」`,
        alsoSources: [] as string[],
      })),
    ),
    ...direct
      .filter((r) => !isFrameRef(r.edge, r.from))
      .map((r) => ({
        ...r,
        source: "direct" as const,
        sourceLabel: "直连",
        alsoSources: [] as string[],
      })),
  ];
  const seen = new Map<number, EffectiveRefEntry>();
  const ordered: EffectiveRefEntry[] = [];
  for (const candidate of candidates) {
    const kept = seen.get(candidate.from.id);
    if (kept) {
      if (!kept.alsoSources.includes(candidate.sourceLabel)) {
        kept.alsoSources.push(candidate.sourceLabel);
      }
      continue;
    }
    seen.set(candidate.from.id, candidate);
    ordered.push(candidate);
  }
  return ordered;
}

/**
 * 手动一致性检查 selection, mirroring the server's consistencyPlan:
 * from the effective references （人物档案 + 直连）, the 锁脸/锁服装/
 * 锁背景 pictures that have an image, at most two per item, in
 * effective order; 固定服装/禁止项 profile text can stand in for the
 * outfit/prohibitions items. The panel uses this to enable/disable
 * the button with a reason and to supply exactly the pictures the
 * server will validate — the model is called only on the click.
 */
type ConsistencyCategory = "face" | "outfit" | "background";

function consistencyCategoryOf(role: string): ConsistencyCategory | null {
  if (role.includes("锁脸")) return "face";
  if (role.includes("锁服装")) return "outfit";
  if (role.includes("锁背景")) return "background";
  return null;
}

interface ConsistencySelection {
  refs: { entry: EffectiveRefEntry; category: ConsistencyCategory }[];
  checkableCount: number;
  /** Why the button is disabled; null when the check can run. */
  blockedReason: string | null;
}

function consistencySelectionFor(
  node: CanvasNode,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): ConsistencySelection {
  const profiles = characterProfilesFor(node.id, nodes, edges);
  const perCategory = { face: 0, outfit: 0, background: 0 };
  const refs: ConsistencySelection["refs"] = [];
  let lockRefCount = 0;
  let lockRefWithoutImage = 0;
  for (const entry of effectiveRefsFor(node.id, nodes, edges)) {
    const category = consistencyCategoryOf(refRoleOf(entry.edge, entry.from));
    if (!category) continue;
    lockRefCount += 1;
    const hasImage =
      !!entry.from.mediaUrl && !!entry.from.contentType?.startsWith("image/");
    if (!hasImage) {
      lockRefWithoutImage += 1;
      continue;
    }
    if (perCategory[category] >= 2) continue;
    perCategory[category] += 1;
    refs.push({ entry, category });
  }
  const hasOutfitText = profiles.some((p) => p.from.meta.outfit?.trim());
  const hasProhibitions = profiles.some((p) => p.from.meta.prohibitions?.trim());
  const checkableCount =
    (perCategory.face > 0 ? 1 : 0) +
    (perCategory.outfit > 0 || hasOutfitText ? 1 : 0) +
    (perCategory.background > 0 ? 1 : 0) +
    (hasProhibitions ? 1 : 0);
  let blockedReason: string | null = null;
  if (node.status === "generating") {
    blockedReason = "正在生成中，等新结果保存后再检查，避免查到旧版";
  } else if (!node.mediaUrl || node.currentVersionNumber == null) {
    blockedReason = "还没有生成结果，先生成一版再检查一致性";
  } else if (
    node.kind === "video"
      ? !node.contentType?.startsWith("video/")
      : !node.contentType?.startsWith("image/")
  ) {
    blockedReason =
      node.kind === "video"
        ? "当前版不是视频文件，抽不了帧检查；换一版视频结果再检查"
        : "当前版不是图片文件，检查不了；换一版图片结果再检查";
  } else if (checkableCount === 0) {
    if (profiles.length === 0 && lockRefCount === 0) {
      blockedReason =
        "还没连人物档案，也没有锁脸/锁服装/锁背景参考图——连上档案或锁定参考图后才能比对";
    } else if (
      lockRefCount > 0 &&
      lockRefWithoutImage === lockRefCount &&
      !hasOutfitText &&
      !hasProhibitions
    ) {
      blockedReason = "锁脸/锁服装/锁背景参考图还没有图，先给参考图上传图片再检查";
    } else {
      blockedReason =
        "连入的人物档案里还没有可比对的锁脸/锁服装/锁背景图，也没写固定服装/禁止项——在档案里补上再检查";
    }
  }
  return { refs, checkableCount, blockedReason };
}

const CONSISTENCY_STATUS_LABEL: Record<ConsistencyStatus, string> = {
  consistent: "一致",
  minor: "轻微漂移",
  major: "明显不一致",
  unchecked: "未能确认",
};

function consistencyStatusClass(status: ConsistencyStatus): string {
  return status === "consistent"
    ? "bg-[var(--cyan)]/15 text-[var(--cyan)]"
    : status === "minor"
      ? "bg-[var(--amber)]/15 text-[var(--amber)]"
      : status === "major"
        ? "bg-[var(--accent)]/12 text-[var(--accent)]"
        : "bg-[var(--surface-2)] text-[var(--dim)]";
}

/**
 * Per-seam continuation for chained video segments, mirroring the
 * server: each seam separately is 一镜到底 tail-frame hand-off or
 * 智能切镜 (stored on the downstream segment; old nodes derive from
 * meta.oneTake / cutType / a linked first frame). Mixed chains are
 * normal — seam 1 can wait for a tail frame while seam 2 smart-cuts.
 */
type SeamMode = "one-take" | "first-frame" | "shot-cut";
type SeamChoice = "one-take" | "shot-cut";
type NoCutInterval = NonNullable<Meta["noCutIntervals"]>[number];

function isStitchedOutput(node: CanvasNode): boolean {
  return node.kind === "video" && node.meta.isStitchedOutput === true;
}

function seamModeFor(
  node: CanvasNode,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): SeamMode | null {
  if (node.kind !== "video" || isStitchedOutput(node)) return null;
  const incoming = incomingFor(node.id, nodes, edges);
  if (
    !incoming.some((r) => r.from.kind === "video" && !isStitchedOutput(r.from))
  )
    return null;
  const choice = seamChoiceOfMeta(node.meta);
  if (choice) return choice;
  const hasFirstFrame = effectiveRefsFor(node.id, nodes, edges).some((r) =>
    isFrameRef(r.edge, r.from),
  );
  return hasFirstFrame ? "first-frame" : "shot-cut";
}

function seamChoiceOfMeta(meta: Meta): SeamChoice | null {
  if (meta.seamMode) return meta.seamMode;
  if (meta.oneTake === true) return "one-take";
  if (meta.cutType) return "shot-cut";
  return null;
}

function isLegacyWholeOneTake(meta: Meta): boolean {
  return (
    meta.oneTake === true &&
    !meta.seamMode &&
    !(meta.noCutIntervals && meta.noCutIntervals.length > 0)
  );
}

function prevSegmentFor(
  node: CanvasNode,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): CanvasNode | null {
  return (
    incomingFor(node.id, nodes, edges).find(
      (r) => r.from.kind === "video" && !isStitchedOutput(r.from),
    )?.from ?? null
  );
}

function nextSegmentFor(
  node: CanvasNode,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): CanvasNode | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const edge of edges) {
    if (edge.fromId !== node.id || edge.label !== "接上一段") continue;
    const target = byId.get(edge.toId);
    if (target && target.kind === "video" && !isStitchedOutput(target)) {
      return target;
    }
  }
  return null;
}

function seamSourceLabel(source: CutSource | undefined | null): string {
  return source === "brief"
    ? "按原稿"
    : source === "user"
      ? "手动改定"
      : source === "model"
        ? "模型按原稿判断"
        : "旧节点推导";
}

function seamLabelForMeta(
  meta: Meta,
  seam: SeamMode | "opening" | null,
): string {
  if (seam === "one-take") return "一镜到底 · 尾帧承接";
  if (seam === "first-frame") return "首帧锁定 · 不切镜";
  if (seam === "shot-cut") {
    const type = meta.cutType ?? "hard";
    const source = meta.cutSource ?? "model";
    return `智能切镜 · ${meta.cutLabel ?? cutTypeLabel(type, source)}`;
  }
  return "首段开场";
}

/**
 * 智能分镜切镜类型， mirroring the server's cut helpers: the model
 * chooses per seam (or the brief dictates it), the preview can change
 * it, and changing it rewrites only the seam staging lines in both
 * neighbouring prompts plus the cut-state notes on their ending/
 * opening states. applySmartStoryboard re-derives the same lines
 * server-side, so preview and canvas cannot drift. 动作衔接 is not a
 * smart cut type — that is 一镜到底 tail-frame continuation.
 */
type StoryboardPlan = NonNullable<
  ApiResponse<typeof api, "planSmartStoryboard">["plan"]
>;
type StoryboardSegmentPlan = StoryboardPlan["segments"][number];
type CutType = NonNullable<StoryboardSegmentPlan["cutType"]>;
type CutSource = NonNullable<StoryboardSegmentPlan["cutSource"]>;

interface CutInfo {
  type: CutType;
  label: string;
  reason: string;
  detail: string;
  source: CutSource;
}

const CUT_TYPE_OPTIONS: { type: CutType; label: string }[] = [
  { type: "hard", label: "普通镜头切换 / 硬切" },
  { type: "similar", label: "相似衔接" },
  { type: "gaze", label: "视觉衔接（视线引导）" },
  { type: "whip", label: "甩镜转场" },
  { type: "occlusion", label: "遮挡转场" },
];

function cutTypeLabel(type: CutType, source: CutSource): string {
  if (type !== "hard") {
    return CUT_TYPE_OPTIONS.find((o) => o.type === type)?.label ?? type;
  }
  return source === "brief"
    ? "硬切（按原稿）"
    : source === "user"
      ? "硬切"
      : "普通镜头切换";
}

function cutSeamLabel(info: CutInfo): string {
  return `智能切镜 · ${info.label}`;
}

function cutInfoFromSegment(
  seg: StoryboardSegmentPlan | undefined,
): CutInfo | null {
  if (!seg?.cutType) return null;
  const source = seg.cutSource ?? "model";
  return {
    type: seg.cutType,
    label: seg.cutLabel ?? cutTypeLabel(seg.cutType, source),
    reason: seg.cutChoiceReason ?? "",
    detail: seg.cutDetail ?? "",
    source,
  };
}

/** Saved cut info on a canvas node; old nodes read as ordinary. */
function cutInfoFromNode(node: CanvasNode): CutInfo {
  const type = node.meta.cutType ?? "hard";
  const source = node.meta.cutSource ?? "model";
  return {
    type,
    label: node.meta.cutLabel ?? cutTypeLabel(type, source),
    reason:
      node.meta.cutReason ??
      (node.meta.cutType
        ? ""
        : "旧节点未记录切镜类型，按普通镜头切换显示。"),
    detail: node.meta.cutDetail ?? "",
    source,
  };
}

function stripCutConstraintLines(prompt: string): string {
  return prompt
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(承接方式：|结尾切镜准备|结尾一镜到底准备|切镜类型：|段内切镜：|无切镜区间：|景别锁定：|速度恒定（开头）：|速度恒定（结尾）：)/.test(line),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cutIncomingLine(info: CutInfo): string {
  switch (info.type) {
    case "hard":
      return info.source === "brief"
        ? "承接方式：智能切镜 · 硬切（按原稿）。直接切到新镜头、新构图继续叙事，不加模糊、遮挡或构图呼应类转场约束；靠人物、场景锚点、光线、风格和声音承接。"
        : `承接方式：智能切镜 · ${info.label}。切到新镜头、新构图继续叙事，靠人物、场景锚点、光线、风格和声音承接，不复刻上一段最后一帧的构图。`;
    case "similar":
      return `承接方式：智能切镜 · 切镜类型：相似衔接。开头以与上一段结尾相呼应的轮廓、构图或主色落点进入（呼应点：${info.detail}），让切点两侧形成匹配；只对齐呼应点，不要复刻上一段整幅画面。`;
    case "gaze":
      return `承接方式：智能切镜 · 切镜类型：视觉衔接（视线引导）。开头切到上一段主体视线所指的落点（${info.detail}），落点在画面中的位置与上一段视线方向对应，先让观众看清落点再继续本段动作。`;
    case "whip":
      return `承接方式：智能切镜 · 切镜类型：甩镜转场。开头延续上一段结尾的快速甩镜（${info.detail}），第一帧带明显运动模糊，随后迅速稳住进入本段画面；切点落在模糊帧上，不要先停稳再切。`;
    case "occlusion":
      return `承接方式：智能切镜 · 切镜类型：遮挡转场。开头先由与上一段结尾同一遮挡物占满画面（${info.detail}），随即移开露出本段画面；遮挡物移开前不要提前露出新场景。`;
  }
}

function cutOutgoingLine(info: CutInfo): string {
  switch (info.type) {
    case "hard":
      return info.source === "brief"
        ? "结尾切镜准备（硬切，按原稿）：结尾停在动作停顿处，下一段直接切入，不做转场效果。"
        : "结尾切镜准备（普通镜头切换）：结尾停在动作停顿处，下一段切到新镜头继续。";
    case "similar":
      return `结尾切镜准备（相似衔接）：结尾让${info.detail}形成明确呼应点并停住，下一段开头以相近的轮廓、构图或色彩落点承接。`;
    case "gaze":
      return `结尾切镜准备（视觉衔接）：结尾让主体视线明确指向${info.detail}并短暂停住，下一段顺着视线切到该落点。`;
    case "whip":
      return `结尾切镜准备（甩镜转场）：结尾${info.detail}快速甩镜，最后数帧形成明显运动模糊，下一段以同方向、同速度的模糊帧开头。`;
    case "occlusion":
      return `结尾切镜准备（遮挡转场）：结尾让${info.detail}贴近镜头并占满整个画面，最后停在完全遮挡状态，下一段开头由同一遮挡物移开露出新画面。`;
  }
}

interface SeamDescriptor {
  mode: SeamMode | "opening";
  cut: CutInfo | null;
}

function oneTakeIncomingLine(): string {
  return "承接方式：一镜到底，图1是上一段尾帧，本段第一帧与该图完全一致，不切镜，镜头运动连续。";
}

function oneTakeOutgoingLine(): string {
  return "结尾一镜到底准备：结尾保持同一连续镜头、不切镜，人物位置、朝向、距镜头距离、镜头高度、镜头运动方向与速度、道具状态和光线停在可冻结延续的状态；下一段第一帧与本段尾帧完全一致，从这一刻继续。";
}

// 一镜到底三层接缝前两层（景别锁定/速度恒定）， mirroring the server:
// injected per seam into one-take/first-frame segments only, ending
// half never on the last segment, handwritten equivalents not doubled.
const SHOT_SCALE_LOCK_LINE =
  "景别锁定：全程保持与首帧同一景别、同一焦段、同一机位高度和同一距镜头距离，人物占画面高度与首帧一致；开头3秒禁止拉远、变焦缩小和重新构图。原稿写了连续推近/拉远时，也只能从首帧景别缓慢连续过渡，不得跳变；其他参考图只锁各自职责，不采用它们的构图和景别。";
const CONSTANT_SPEED_OPENING_LINE =
  "速度恒定（开头）：本段第一帧起就保持与上一段结尾相同的镜头运动速度、主体运动速度和运动方向，直接以那个速度继续运动；禁止从静止或慢速加速起步，禁止开头停顿、迟疑或重新起步，开头几帧的速度不得低于上一段结尾的速度。";
const CONSTANT_SPEED_ENDING_LINE =
  "速度恒定（结尾）：本段结尾保持当前镜头运动速度和主体运动速度匀速延续到最后一帧，禁止减速、停顿和收束停住，不要为了收尾把速度降下来；最后一帧仍在以同样的速度运动，为下一段承接留出连续速度。";

function threeLayerSeamLines(args: {
  incomingContinuous: boolean;
  openingContinuous: boolean;
  outgoingContinuous: boolean;
  userText: string;
}): { head: string[]; tail: string[] } {
  const prose = args.userText
    .replace(/「[^」]*」|“[^”]*”|"[^"\n]*"/g, (m) => " ".repeat(m.length))
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(承接方式：|结尾切镜准备|结尾一镜到底准备|切镜类型：|段内切镜：|无切镜区间：|景别锁定：|速度恒定（开头）：|速度恒定（结尾）：)/.test(
          line,
        ),
    )
    .join("\n");
  const head: string[] = [];
  if (
    (args.incomingContinuous || args.openingContinuous) &&
    !/景别锁定|同一景别|保持[^。；\n]{0,10}景别|景别[^。；\n]{0,10}(一致|不变|保持)|占画面高度[^。；\n]{0,8}(一致|不变)/.test(
      prose,
    )
  ) {
    head.push(SHOT_SCALE_LOCK_LINE);
  }
  if (
    args.incomingContinuous &&
    !/速度恒定（开头）|第一帧起[^。；\n]{0,40}速度|开头[^。；\n]{0,30}(上一段|上段)结尾[^。；\n]{0,20}速度|(禁止|不要|不得)[^。；\n]{0,20}(加速起步|静止起步|慢速起步|开头停顿|开头迟疑|重新起步)|以[^。；\n]{0,12}速度继续运动|速度不得低于[^。；\n]{0,12}结尾/.test(
      prose,
    )
  ) {
    head.push(CONSTANT_SPEED_OPENING_LINE);
  }
  const tail: string[] = [];
  if (
    args.outgoingContinuous &&
    !/速度恒定（结尾）|结尾[^。；\n]{0,30}(匀速|保持[^。；\n]{0,12}速度)|(禁止|不要|不得)[^。；\n]{0,20}(减速|停顿收束|收束停住|把速度降下来)|匀速延续到最后一帧|最后一帧仍在[^。；\n]{0,16}速度/.test(
      prose,
    )
  ) {
    tail.push(CONSTANT_SPEED_ENDING_LINE);
  }
  return { head, tail };
}

function seamIncomingLine(seam: SeamDescriptor | null): string | null {
  if (!seam) return null;
  if (seam.mode === "one-take") return oneTakeIncomingLine();
  if (seam.mode === "shot-cut") {
    return cutIncomingLine(
      seam.cut ?? {
        type: "hard",
        label: "普通镜头切换",
        reason: "",
        detail: "",
        source: "model",
      },
    );
  }
  if (seam.mode === "first-frame") {
    return "承接方式：首帧锁定、不切镜。开头与指定首帧/上一段尾帧的状态一致，从那里继续。";
  }
  return null;
}

function seamOutgoingLine(seam: SeamDescriptor | null): string | null {
  if (!seam) return null;
  if (seam.mode === "one-take") return oneTakeOutgoingLine();
  if (seam.mode === "shot-cut") {
    return cutOutgoingLine(
      seam.cut ?? {
        type: "hard",
        label: "普通镜头切换",
        reason: "",
        detail: "",
        source: "model",
      },
    );
  }
  return null;
}

function applySegmentConstraints(
  prompt: string,
  args: {
    incoming: SeamDescriptor | null;
    outgoing: SeamDescriptor | null;
    internalCuts?: InternalCut[] | null;
    noCutIntervals?: NoCutInterval[] | null;
    legacyWholeOneTake?: boolean;
    hasPrevSegment?: boolean;
  },
): string {
  const body = stripCutConstraintLines(prompt);
  const incomingLine = seamIncomingLine(args.incoming);
  const outgoingLine = seamOutgoingLine(args.outgoing);
  const incomingContinuous =
    (args.incoming?.mode === "one-take" ||
      args.incoming?.mode === "first-frame") &&
    args.hasPrevSegment !== false;
  const threeLayer = threeLayerSeamLines({
    incomingContinuous,
    openingContinuous:
      !incomingContinuous &&
      (args.incoming?.mode === "one-take" ||
        args.incoming?.mode === "first-frame"),
    outgoingContinuous:
      args.outgoing?.mode === "one-take" ||
      args.outgoing?.mode === "first-frame",
    userText: prompt,
  });
  const preservedInternalLine =
    !args.internalCuts && !args.noCutIntervals && !args.legacyWholeOneTake
      ? (prompt
          .split("\n")
          .find((line) => /^\s*段内切镜：/.test(line))
          ?.trim() ?? null)
      : null;
  const internalLine =
    args.internalCuts || args.noCutIntervals
      ? args.legacyWholeOneTake
        ? null
        : internalCutsLine(args.internalCuts ?? [], args.noCutIntervals ?? [], body)
      : preservedInternalLine;
  return [
    ...(incomingLine ? [incomingLine] : []),
    ...threeLayer.head,
    ...(internalLine ? [internalLine] : []),
    body,
    ...(outgoingLine ? [outgoingLine] : []),
    ...threeLayer.tail,
  ]
    .filter(Boolean)
    .join("\n");
}

function stripCutStateNote(state: string): string {
  return state
    .replace(/（(?:切镜状态|一镜到底状态)：[^）]*）\s*$/, "")
    .trim();
}

function withCutStateNote(
  state: string,
  info: CutInfo | null,
  side: "incoming" | "outgoing",
): string {
  const base = stripCutStateNote(state);
  if (!info || info.type === "hard") return base;
  const note =
    info.type === "similar"
      ? side === "incoming"
        ? `开头以呼应上一段结尾的轮廓/构图/主色落点进入（${info.detail}）`
        : `结尾停在与下一段开头呼应的轮廓/构图/主色落点（${info.detail}）`
      : info.type === "gaze"
        ? side === "incoming"
          ? `开头切到上一段视线所指落点（${info.detail}）`
          : `结尾视线明确指向${info.detail}并停住`
        : info.type === "whip"
          ? side === "incoming"
            ? `开头延续同方向快速甩镜与运动模糊（${info.detail}）后稳住`
            : `结尾${info.detail}快速甩镜，最后数帧运动模糊`
          : side === "incoming"
            ? `开头由同一遮挡物占满画面后移开露出新画面（${info.detail}）`
            : `结尾由${info.detail}占满整个画面、完全遮挡`;
  return `${base}（切镜状态：${note}）`.slice(0, 2000);
}

function withSeamStateNote(
  state: string,
  seam: SeamDescriptor | null,
  side: "incoming" | "outgoing",
): string {
  const base = stripCutStateNote(state);
  if (!seam) return base;
  if (seam.mode === "one-take") {
    const note =
      side === "incoming"
        ? "开头与上一段尾帧完全一致，不切镜，人物位置、朝向、距镜头距离、镜头高度与道具状态从尾帧继续"
        : "结尾保持同一连续镜头到尾帧，不切镜，人物位置、朝向、距镜头距离、镜头高度、镜头运动方向与速度停在可冻结延续的状态";
    return `${base}（一镜到底状态：${note}）`.slice(0, 2000);
  }
  if (seam.mode === "shot-cut") return withCutStateNote(base, seam.cut, side);
  return base;
}

/**
 * 段内切镜， mirroring the server's internal-cut helpers: each segment
 * lists its internal cuts (beat point/type/reason/detail/source),
 * brief-written cuts win, 动作衔接 is annotatable but never
 * auto-chosen, prompts carry the injected 段内切镜/无切镜区间 line,
 * and cuts inside a no-cut interval warn and are not injected.
 */
type InternalCut = StoryboardSegmentPlan["internalCuts"][number];
type InternalCutType = InternalCut["type"];

const INTERNAL_CUT_TYPE_OPTIONS: { type: InternalCutType; label: string }[] = [
  { type: "hard", label: "普通镜头切换 / 硬切" },
  { type: "similar", label: "相似衔接" },
  { type: "gaze", label: "视觉衔接（视线引导）" },
  { type: "whip", label: "甩镜转场" },
  { type: "occlusion", label: "遮挡转场" },
  { type: "action", label: "动作衔接" },
];

function internalCutLabel(type: InternalCutType, source: CutSource): string {
  if (type !== "hard") {
    return (
      INTERNAL_CUT_TYPE_OPTIONS.find((o) => o.type === type)?.label ?? type
    );
  }
  return source === "brief"
    ? "硬切（按原稿）"
    : source === "user"
      ? "硬切"
      : "普通镜头切换";
}

function fmtCutSec(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

/** 12.5 stays 12.5, 25 stays 25 (no trailing .0). */
function fmtPct(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

/** Short anchor label for chips/summaries: 远处凉亭≤12.5% (null = none). */
function scaleAnchorLabel(cut: InternalCut): string | null {
  if (cut.scaleMaxWidthPct == null) return null;
  return `${cut.scaleSubject?.trim() || "主体"}≤${fmtPct(cut.scaleMaxWidthPct)}%`;
}

function scaleAnchorSourceLabel(source: CutSource | undefined): string {
  return source === "brief"
    ? "按原稿"
    : source === "user"
      ? "你改定"
      : "模型建议";
}

/** Injected first-frame-after-cut shot-scale constraint (mirrors server). */
function scaleAnchorConstraint(cut: InternalCut): string {
  const subject = cut.scaleSubject?.trim() || "主体";
  const pct = fmtPct(cut.scaleMaxWidthPct ?? 0);
  return `景别占比锚点（切镜后第一帧）：切镜后第一帧就按这个景别进入，${subject}宽度不超过画面宽度的${pct}%，不得切成已抵达的更近景别；该镜头内${subject}宽度始终不突破${pct}%（如需推近变大，先在预览/详情改大或清空这个锚点）`;
}

/** Handwritten equivalent in prose dedupes the injected anchor clause. */
function hasHandwrittenScaleAnchor(cut: InternalCut, prose: string): boolean {
  if (cut.scaleMaxWidthPct == null || !prose.trim()) return false;
  const subject = cut.scaleSubject?.trim() || "主体";
  const pct = fmtPct(cut.scaleMaxWidthPct);
  const mentionsSubject = subject !== "主体" && prose.includes(subject);
  const mentionsPct =
    prose.includes(`${pct}%`) || prose.includes(`百分之${pct}`);
  if (!mentionsSubject && !mentionsPct) return false;
  return /(宽度|占画面|画面宽度|画面宽)[^。；\n]{0,24}(不超过|至多|最多|以内|以下|八分之一|1\/8|≤|%|百分之)/.test(
    prose,
  );
}

/**
 * Anchor vs brief shot-scale wording tied to the cut （切到特写 vs
 * ≤25% anchor, 切到极远景 vs ≥50%): quote both sides, warn only.
 * Mirrors the server's scaleAnchorConflict.
 */
function scaleAnchorConflict(
  cut: InternalCut,
  prose: string,
): { matched: string; snippet: string } | null {
  const pct = cut.scaleMaxWidthPct;
  if (pct == null || !prose.trim()) return null;
  const subject = cut.scaleSubject?.trim() || "";
  const terms =
    pct <= 25
      ? ["特写", "中近景", "近景"]
      : pct >= 50
        ? ["极远景", "远景", "只是小点", "小点"]
        : [];
  if (terms.length === 0) return null;
  const clean = stripCutConstraintLines(prose);
  for (const term of terms) {
    let from = 0;
    for (;;) {
      const index = clean.indexOf(term, from);
      if (index < 0) break;
      from = index + term.length;
      const before = clean.slice(Math.max(0, index - 24), index);
      if (/(不要|不得|禁止|避免|不是|别)[^。；\n]{0,8}$/.test(before)) continue;
      const tiedToCut = /(切镜后|切后|切到|切入|切成|硬切到|换镜到)[^。；\n]{0,16}$/.test(
        before,
      );
      const tiedToSubject = subject.length >= 2 && before.includes(subject);
      if (!tiedToCut && !tiedToSubject) continue;
      const start = Math.max(0, index - 14);
      const end = Math.min(clean.length, index + term.length + 14);
      const core = clean.slice(start, end).replace(/\s+/g, " ").trim();
      return {
        matched: term,
        snippet: `${start > 0 ? "…" : ""}${core}${end < clean.length ? "…" : ""}`,
      };
    }
  }
  return null;
}

function internalCutConstraint(cut: InternalCut, prose = ""): string {
  const base = (() => {
    switch (cut.type) {
      case "hard":
        return cut.source === "brief"
          ? "直接硬切到新景别/新构图，不加模糊、遮挡或构图呼应类转场效果"
          : "普通镜头切换到新景别/新构图，靠人物、场景锚点、光线和声音承接";
      case "similar":
        return `切点两侧以${cut.detail}呼应（轮廓/构图/主色匹配），只对齐呼应点，不要复刻上一镜整幅画面`;
      case "gaze":
        return `切前让主体视线明确指向${cut.detail}，随即顺着视线切到该落点，落点位置与视线方向对应`;
      case "whip":
        return `切前${cut.detail}快速甩镜形成明显运动模糊，切点落在模糊帧上，下一镜以同方向模糊帧进入后迅速稳住`;
      case "occlusion":
        return `切前让${cut.detail}贴近镜头占满整个画面，在完全遮挡时切，下一镜由同一遮挡物移开露出新画面，移开前不要提前露出`;
      case "action":
        return `上一镜未完成的动作（${cut.detail}）在下一镜继续，动作方向、速度和人物位置与切前一致，不要重置姿势`;
    }
  })();
  if (cut.scaleMaxWidthPct == null || hasHandwrittenScaleAnchor(cut, prose)) {
    return base;
  }
  return `${base}；${scaleAnchorConstraint(cut)}`;
}

const CIRCLED_CUTS = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "⑪", "⑫", "⑬", "⑭", "⑮", "⑯", "⑰", "⑱", "⑲", "⑳"];

function normalizeNoCutIntervals(
  raw: NoCutInterval[] | undefined | null,
  durationSec?: number,
): NoCutInterval[] {
  if (!raw) return [];
  const cap = durationSec != null ? Math.min(durationSec, 30) : 30;
  const cleaned = raw
    .map((interval) => ({
      startSec: Math.round(Math.min(cap, Math.max(0, interval.startSec)) * 10) / 10,
      endSec: Math.round(Math.min(cap, Math.max(0, interval.endSec)) * 10) / 10,
      reason: interval.reason?.trim().slice(0, 1000) || undefined,
      source: interval.source,
    }))
    .filter((interval) => interval.endSec > interval.startSec)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: NoCutInterval[] = [];
  for (const interval of cleaned) {
    const last = merged[merged.length - 1];
    if (last && interval.startSec <= last.endSec + 0.05) {
      last.endSec = Math.max(last.endSec, interval.endSec);
      if (!last.reason && interval.reason) last.reason = interval.reason;
      if (!last.source && interval.source) last.source = interval.source;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged.slice(0, 12);
}

function noCutIntervalLabel(interval: NoCutInterval): string {
  return `${fmtCutSec(interval.startSec)}–${fmtCutSec(interval.endSec)}秒无切镜`;
}

function noCutIntervalsSummary(intervals: NoCutInterval[]): string {
  if (intervals.length === 0) return "无无切镜区间";
  return `无切镜区间${intervals.map(noCutIntervalLabel).join("、")}`;
}

function intervalContainingCut(
  cut: InternalCut,
  intervals: NoCutInterval[],
): NoCutInterval | null {
  return (
    intervals.find(
      (interval) => cut.atSec > interval.startSec && cut.atSec < interval.endSec,
    ) ?? null
  );
}

function effectiveInternalCuts(
  cuts: InternalCut[],
  intervals: NoCutInterval[],
): InternalCut[] {
  return cuts.filter((cut) => !intervalContainingCut(cut, intervals));
}

function violatingInternalCuts(
  cuts: InternalCut[],
  intervals: NoCutInterval[],
): { cut: InternalCut; interval: NoCutInterval }[] {
  return cuts.flatMap((cut) => {
    const interval = intervalContainingCut(cut, intervals);
    return interval ? [{ cut, interval }] : [];
  });
}

function ensureBoundaryNoCutInterval(
  intervals: NoCutInterval[],
  durationSec: number,
  side: "incoming" | "outgoing",
  cuts: InternalCut[],
  source: CutSource = "user",
): NoCutInterval[] {
  const duration = Math.min(durationSec, 30);
  const normalized = normalizeNoCutIntervals(intervals, duration);
  const covers =
    side === "incoming"
      ? normalized.some((i) => i.startSec <= 0.05)
      : normalized.some((i) => i.endSec >= duration - 0.05);
  if (covers) return normalized;
  const sorted = [...cuts].sort((a, b) => a.atSec - b.atSec);
  const added: NoCutInterval =
    side === "incoming"
      ? {
          startSec: 0,
          endSec: sorted.find((c) => c.atSec > 0)?.atSec ?? duration,
          reason: "一镜到底入接缝：开头与上一段尾帧连续，区间内不切镜。",
          source,
        }
      : {
          startSec: sorted.filter((c) => c.atSec < duration).at(-1)?.atSec ?? 0,
          endSec: duration,
          reason: "一镜到底出接缝：结尾与下一段首帧连续，区间内不切镜。",
          source,
        };
  return normalizeNoCutIntervals([...normalized, added], duration);
}

function internalCutsLine(
  cuts: InternalCut[],
  intervals: NoCutInterval[] = [],
  prose = "",
): string {
  const normalized = normalizeNoCutIntervals(intervals);
  const effective = effectiveInternalCuts(cuts, normalized);
  const intervalText =
    normalized.length > 0
      ? `无切镜区间：${normalized
          .map(
            (i) =>
              `${fmtCutSec(i.startSec)}–${fmtCutSec(i.endSec)}秒一镜到底，区间内不切镜，只用镜头运动（推近/拉远/摇摄/跟拍）改变景别`,
          )
          .join("；")}。`
      : "";
  if (effective.length === 0) {
    return normalized.length > 0
      ? `段内切镜：无有效切镜。${intervalText}区间外也不要切镜，本段按连续镜头生成。`
      : "段内切镜：无。本段一个镜头连续拍完，段内不切镜，只用镜头运动（推近/拉远/摇摄/跟拍）改变景别。";
  }
  const parts = effective.map(
    (cut, i) =>
      `${CIRCLED_CUTS[i] ?? `${i + 1}.`}约${fmtCutSec(cut.atSec)}秒（${cut.beatLabel}）${cut.label}：${internalCutConstraint(cut, prose)}`,
  );
  return `段内切镜：共${effective.length}次。${parts.join("；")}。${intervalText}除这${effective.length}次外段内不要再切镜。`;
}

function internalCutsSummary(
  cuts: InternalCut[],
  intervals: NoCutInterval[] = [],
): string {
  const normalized = normalizeNoCutIntervals(intervals);
  const effective = effectiveInternalCuts(cuts, normalized);
  const violating = cuts.length - effective.length;
  const base =
    effective.length === 0
      ? "无段内切镜"
      : `段内切镜${effective.length}次（${effective
          .map(
            (c) =>
              `约${fmtCutSec(c.atSec)}秒${c.label}${scaleAnchorLabel(c) ? `·景别锚点${scaleAnchorLabel(c)}` : ""}`,
          )
          .join("、")}）`;
  return [
    base,
    ...(normalized.length ? [noCutIntervalsSummary(normalized)] : []),
    ...(violating > 0 ? [`${violating}次落在无切镜区间内不注入`] : []),
  ].join(" · ");
}

/** Mirror of the server's per-segment internal-cut warnings. */
function internalCutWarningsForSegment(args: {
  segmentIndex: number;
  durationSec: number;
  cuts: InternalCut[];
  mode: "smart" | "one-take";
  outgoingCut: CutInfo | null;
  endingState: string;
  prompt: string;
  noCutIntervals?: NoCutInterval[];
  incomingSeamMode?: SeamMode | "opening" | null;
  outgoingSeamMode?: SeamMode | "opening" | null;
  legacyWholeOneTake?: boolean;
}): string[] {
  const { segmentIndex, durationSec, cuts, mode, outgoingCut } = args;
  const label = `第${segmentIndex + 1}段`;
  const warnings: string[] = [];
  const intervals = normalizeNoCutIntervals(args.noCutIntervals ?? [], durationSec);
  const violating = violatingInternalCuts(cuts, intervals);
  const effective = effectiveInternalCuts(cuts, intervals);
  const legacy =
    args.legacyWholeOneTake === true ||
    (mode === "one-take" &&
      intervals.length === 0 &&
      !args.incomingSeamMode &&
      !args.outgoingSeamMode);
  if (violating.length > 0) {
    warnings.push(
      `${label}有${violating.length}次段内切镜落在无切镜区间内（${violating
        .map(({ cut, interval }) => `约${fmtCutSec(cut.atSec)}秒${cut.label}在${noCutIntervalLabel(interval)}内`)
        .join("、")}），与一镜到底区间矛盾：区间内不切镜，这几次切镜约束不注入，生成按连续镜头走。把切镜移到区间外，或缩短/删除无切镜区间；只警告，不拦截。`,
    );
  }
  if (legacy && cuts.length > 0 && violating.length === 0) {
    warnings.push(
      `${label}段内有${cuts.length}次切镜（${cuts.map((c) => `约${fmtCutSec(c.atSec)}秒${c.label}`).join("、")}），与一镜到底矛盾：一镜到底全程不切镜、靠尾帧承接，段内切镜会断掉连续性。建议把接缝改成智能切镜，或删掉原稿里的段内切镜写法；仍确认也可以——清单只留痕警告，段内切镜约束不注入，本段按无切镜的连续镜头生成。`,
    );
  }
  if (
    args.incomingSeamMode === "one-take" &&
    !intervals.some((i) => i.startSec <= 0.05)
  ) {
    warnings.push(
      `${label}入接缝是一镜到底，但没有从0秒开始的无切镜区间：开头应与上一段尾帧连续、不切镜。补一个从0秒开始的无切镜区间，或把这个接缝改成智能切镜；只警告，不拦截。`,
    );
  }
  if (
    args.outgoingSeamMode === "one-take" &&
    !intervals.some((i) => i.endSec >= Math.min(durationSec, 30) - 0.05)
  ) {
    warnings.push(
      `${label}出接缝是一镜到底，但没有覆盖到段尾的无切镜区间：结尾应保持连续镜头到尾帧。补一个到${fmtCutSec(Math.min(durationSec, 30))}秒的无切镜区间（如后10秒无切镜），或把这个接缝改成智能切镜；只警告，不拦截。`,
    );
  }
  if (internalCutsTooDense(durationSec, effective.length)) {
    const perShot = durationSec / (effective.length + 1);
    warnings.push(
      `${label}段内切镜${effective.length}次，太密：约${fmtCutSec(durationSec)}秒里平均每镜约${perShot.toFixed(1)}秒（不足约2.5秒），动作和台词容易被挤占，生成模型还可能漏切或合并镜头。建议考虑拆段，或减少段内切镜；只警告，不拦截。`,
    );
  }
  for (const cut of effective) {
    const conflict = scaleAnchorConflict(cut, args.prompt);
    if (conflict) {
      warnings.push(
        `${label}约${fmtCutSec(cut.atSec)}秒切镜的景别占比锚点「${scaleAnchorLabel(cut)}」（${scaleAnchorSourceLabel(cut.scaleSource)}）与正文景别写法矛盾：正文写「${conflict.snippet}」（${conflict.matched}）。原稿景别优先——把锚点改到与原稿一致或清空，或改正文那处景别；只警告，不拦截、不自动改。`,
      );
    }
  }
  const last = effective[effective.length - 1];
  const outgoingSmart =
    args.outgoingSeamMode == null
      ? mode === "smart"
      : args.outgoingSeamMode === "shot-cut";
  if (outgoingSmart && last && outgoingCut && outgoingCut.type !== "hard") {
    const tailText = stripCutConstraintLines(args.prompt).slice(-360);
    const endingBase = stripCutStateNote(args.endingState);
    const cue =
      outgoingCut.type === "occlusion"
        ? /(遮挡|占满画面|遮满|贴近镜头|完全遮挡)/
        : outgoingCut.type === "whip"
          ? /(甩镜|运动模糊|动态模糊|拖影)/
          : outgoingCut.type === "similar"
            ? /(呼应|相似|轮廓|构图|主色|色彩|剪影)/
            : /(视线|目光|眼神|看向|望向|落点)/;
    const detailWord = outgoingCut.detail.replace(/[，。、\s]/g, "").slice(0, 6);
    const hasCue =
      cue.test(tailText) ||
      cue.test(endingBase) ||
      (detailWord.length >= 2 &&
        (tailText.includes(detailWord) || endingBase.includes(detailWord)));
    const tooLate = last.atSec >= durationSec - 1;
    if (!hasCue || tooLate) {
      warnings.push(
        `${label}段内最后一次切镜（约${fmtCutSec(last.atSec)}秒，${last.beatLabel}，${last.label}）可能让接缝的${outgoingCut.label}落空：${tooLate ? "末镜只剩约1秒，接缝需要的首尾状态来不及建立" : `本段结尾状态「${endingBase.slice(0, 60)}」和提示词结尾都没有写出${outgoingCut.label}需要的落点（${outgoingCut.detail}）`}。把段内末镜状态改到能配合接缝（遮挡物/甩动/呼应点/视线落点保留到段尾），或在预览里改接缝切镜类型；只警告，不自动改。`,
      );
    }
  }
  return warnings;
}

/** Staging detail for a type the user picks in the preview. */
function deriveCutDetail(
  type: CutType,
  prev: StoryboardSegmentPlan | undefined,
  seg: StoryboardSegmentPlan,
): string {
  if (type === "hard") return "";
  const around = `${prev?.endingState ?? ""}\n${prev?.prompt.slice(-400) ?? ""}\n${seg.openingState}\n${seg.prompt.slice(0, 400)}`;
  if (type === "whip") {
    return (
      around.match(/(向左|往左|向右|往右|向上|往上|向下|往下)/)?.[1] ?? "向右"
    );
  }
  if (type === "occlusion") {
    return (
      around.match(
        /(站台柱子|柱子|自动门|车门|房门|大门|门框|墙角|墙壁|大树|树干|车辆|汽车|火车|身体|肩膀|窗帘|招牌|广告牌|路牌|雨伞)/,
      )?.[1] ?? "前景遮挡物"
    );
  }
  if (type === "gaze") {
    const opening = seg.openingState
      .replace(/（切镜状态：[^）]*）\s*$/, "")
      .trim();
    return opening ? opening.slice(0, 60) : "下一段的视线落点";
  }
  const shape = around.match(
    /(圆形|圆盘|月亮|太阳|窗框|门框|拱门|剪影|绿色|蓝色|红色)/,
  )?.[1];
  return shape ? `${shape}轮廓与构图/主色` : "主体轮廓、构图或主色";
}

function descriptorFromSegment(
  seg: StoryboardSegmentPlan | undefined,
): SeamDescriptor | null {
  if (!seg) return null;
  return {
    mode: seg.seamMode,
    cut: seg.seamMode === "shot-cut" ? cutInfoFromSegment(seg) : null,
  };
}

function storyboardWarningsFor(
  segments: StoryboardSegmentPlan[],
  i: number,
  prompt: string,
  endingState: string,
): string[] {
  const s = segments[i];
  if (!s) return [];
  const outgoing = descriptorFromSegment(segments[i + 1]);
  return internalCutWarningsForSegment({
    segmentIndex: i,
    durationSec: s.durationSec,
    cuts: s.internalCuts,
    mode: s.seamMode === "one-take" ? "one-take" : "smart",
    outgoingCut: outgoing?.mode === "shot-cut" ? outgoing.cut : null,
    endingState,
    prompt,
    noCutIntervals: s.noCutIntervals,
    incomingSeamMode: s.seamMode,
    outgoingSeamMode: outgoing?.mode ?? null,
  });
}

/**
 * Change one seam's continuation in the preview （一镜到底 vs 智能切镜）:
 * both neighbouring prompts, opening/ending state notes, boundary
 * no-cut intervals and warnings follow; other seams untouched.
 */
function reviseStoryboardSeam(
  segments: StoryboardSegmentPlan[],
  index: number,
  choice: SeamChoice,
): StoryboardSegmentPlan[] {
  const seg = segments[index];
  if (!seg || index <= 0) return segments;
  if (seg.seamMode === choice) return segments;
  const prev = segments[index - 1];
  if (!prev) return segments;
  const cut: CutInfo | null =
    choice === "shot-cut"
      ? (cutInfoFromSegment(seg) ?? {
          type: "hard",
          label: "普通镜头切换",
          reason: "你在预览中把这个接缝改成智能切镜，默认普通镜头切换，可再改切镜类型。",
          detail: "",
          source: "user",
        })
      : null;
  const descriptor: SeamDescriptor = { mode: choice, cut };
  const label =
    choice === "one-take" ? "一镜到底 · 尾帧承接" : cutSeamLabel(cut as CutInfo);
  const next = segments.map((s, i) => {
    if (i === index) {
      const intervals =
        choice === "one-take"
          ? ensureBoundaryNoCutInterval(
              s.noCutIntervals,
              s.durationSec,
              "incoming",
              s.internalCuts,
              "user",
            )
          : s.noCutIntervals.filter(
              (interval) =>
                !(
                  interval.startSec <= 0.05 &&
                  interval.source !== "brief" &&
                  (interval.reason ?? "").startsWith("一镜到底入接缝")
                ),
            );
      const openingBase =
        choice === "one-take"
          ? stripCutStateNote(prev.endingState)
          : stripCutStateNote(s.openingState);
      return {
        ...s,
        seamMode: choice,
        seamLabel: label,
        seamSource: "user" as const,
        seamReason: `你在预览中把这个接缝改成${label}，前后两段提示词与无切镜区间已同步更新。`,
        cutType: cut?.type ?? null,
        cutLabel: cut?.label ?? null,
        cutChoiceReason: cut?.reason ?? null,
        cutDetail: cut?.detail ?? null,
        cutSource: cut?.source ?? null,
        noCutIntervals: intervals,
        openingState: withSeamStateNote(openingBase, descriptor, "incoming"),
      };
    }
    if (i === index - 1) {
      const intervals =
        choice === "one-take"
          ? ensureBoundaryNoCutInterval(
              s.noCutIntervals,
              s.durationSec,
              "outgoing",
              s.internalCuts,
              "user",
            )
          : s.noCutIntervals.filter(
              (interval) =>
                !(
                  interval.endSec >= s.durationSec - 0.05 &&
                  interval.source !== "brief" &&
                  (interval.reason ?? "").startsWith("一镜到底出接缝")
                ),
            );
      return {
        ...s,
        noCutIntervals: intervals,
        endingState: withSeamStateNote(s.endingState, descriptor, "outgoing"),
      };
    }
    return s;
  });
  return next.map((s, i) => {
    if (i !== index && i !== index - 1) return s;
    const prompt = applySegmentConstraints(s.prompt, {
      incoming: descriptorFromSegment(next[i]),
      outgoing: descriptorFromSegment(next[i + 1]),
      internalCuts: s.internalCuts,
      noCutIntervals: s.noCutIntervals,
      hasPrevSegment: i > 0,
    });
    const withPrompt = { ...s, prompt };
    const all = next.map((x, j) => (j === i ? withPrompt : x));
    return {
      ...withPrompt,
      internalCutWarnings: storyboardWarningsFor(all, i, prompt, s.endingState),
    };
  });
}

/**
 * Change one smart seam's cut type in the preview: both neighbouring
 * prompts and state notes follow; other seams untouched.
 */
function reviseStoryboardCut(
  segments: StoryboardSegmentPlan[],
  index: number,
  type: CutType,
): StoryboardSegmentPlan[] {
  const seg = segments[index];
  if (!seg || seg.seamMode !== "shot-cut" || seg.cutType === type) return segments;
  const prev = segments[index - 1];
  const label = cutTypeLabel(type, "user");
  const info: CutInfo = {
    type,
    label,
    reason: `你在预览中改为${label}，前后两段提示词的首尾约束已同步更新。`,
    detail: deriveCutDetail(type, prev, seg),
    source: "user",
  };
  const next = segments.map((s, i) => {
    if (i === index) {
      return {
        ...s,
        cutType: type,
        cutLabel: label,
        cutChoiceReason: info.reason,
        cutDetail: info.detail,
        cutSource: "user" as const,
        seamLabel: cutSeamLabel(info),
        openingState: withCutStateNote(s.openingState, info, "incoming"),
      };
    }
    if (i === index - 1) {
      return {
        ...s,
        endingState: withCutStateNote(s.endingState, info, "outgoing"),
      };
    }
    return s;
  });
  return next.map((s, i) => {
    if (i !== index && i !== index - 1) return s;
    const prompt = applySegmentConstraints(s.prompt, {
      incoming: descriptorFromSegment(next[i]),
      outgoing: descriptorFromSegment(next[i + 1]),
      internalCuts: s.internalCuts,
      noCutIntervals: s.noCutIntervals,
      hasPrevSegment: i > 0,
    });
    const withPrompt = { ...s, prompt };
    const all = next.map((x, j) => (j === i ? withPrompt : x));
    return {
      ...withPrompt,
      internalCutWarnings: storyboardWarningsFor(all, i, prompt, s.endingState),
    };
  });
}

/** Staging detail for an internal cut type picked in the preview. */
function deriveInternalCutDetail(
  type: InternalCutType,
  seg: StoryboardSegmentPlan,
  cut: InternalCut,
): string {
  if (type === "hard") return "";
  if (cut.type === type && cut.detail) return cut.detail;
  const around = `${cut.beatLabel}\n${seg.prompt}`;
  if (type === "whip") {
    return around.match(/(向左|往左|向右|往右|向上|往上|向下|往下)/)?.[1] ?? "向右";
  }
  if (type === "occlusion") {
    return (
      around.match(
        /(站台柱子|柱子|自动门|车门|房门|大门|门框|墙角|墙壁|大树|树干|车辆|汽车|火车|身体|肩膀|窗帘|招牌|广告牌|路牌|雨伞)/,
      )?.[1] ?? "前景遮挡物"
    );
  }
  if (type === "gaze") return cut.beatLabel.slice(0, 60) || "视线所指的落点";
  if (type === "action") return cut.beatLabel.slice(0, 60) || "未完成的动作";
  const shape = around.match(
    /(圆形|圆盘|月亮|太阳|窗框|门框|拱门|剪影|绿色|蓝色|红色)/,
  )?.[1];
  return shape ? `${shape}轮廓与构图/主色` : "主体轮廓、构图或主色";
}

/**
 * Change one internal cut's type in the preview: the segment's
 * internal-cut / no-cut-interval line and warnings follow.
 */
function reviseStoryboardInternalCut(
  segments: StoryboardSegmentPlan[],
  segmentIndex: number,
  cutIndex: number,
  type: InternalCutType,
): StoryboardSegmentPlan[] {
  const seg = segments[segmentIndex];
  const cut = seg?.internalCuts[cutIndex];
  if (!seg || !cut || cut.type === type) return segments;
  const label = internalCutLabel(type, "user");
  const internalCuts = seg.internalCuts.map((c, j) =>
    j === cutIndex
      ? {
          ...c,
          type,
          label,
          reason: `你在预览中改为${label}，段内切镜约束已同步更新。`,
          detail: deriveInternalCutDetail(type, seg, c),
          source: "user" as const,
        }
      : c,
  );
  const next = segments.map((s, i) =>
    i === segmentIndex ? { ...s, internalCuts } : s,
  );
  return next.map((s, i) => {
    if (i !== segmentIndex) return s;
    const prompt = applySegmentConstraints(s.prompt, {
      incoming: descriptorFromSegment(next[i]),
      outgoing: descriptorFromSegment(next[i + 1]),
      internalCuts,
      noCutIntervals: s.noCutIntervals,
      hasPrevSegment: i > 0,
    });
    const withPrompt = { ...s, prompt };
    const all = next.map((x, j) => (j === i ? withPrompt : x));
    return {
      ...withPrompt,
      internalCutWarnings: storyboardWarningsFor(all, i, prompt, s.endingState),
    };
  });
}

/**
 * Set/clear one internal cut's 景别占比锚点 in the preview: the
 * segment prompt's injected first-frame constraint and warnings
 * follow; clearing the percentage removes the whole anchor.
 */
function reviseStoryboardInternalCutScale(
  segments: StoryboardSegmentPlan[],
  segmentIndex: number,
  cutIndex: number,
  subject: string,
  maxWidthPct: number | null,
): StoryboardSegmentPlan[] {
  const seg = segments[segmentIndex];
  const cut = seg?.internalCuts[cutIndex];
  if (!seg || !cut) return segments;
  const internalCuts = seg.internalCuts.map((c, j) =>
    j === cutIndex
      ? maxWidthPct == null
        ? {
            ...c,
            scaleSubject: undefined,
            scaleMaxWidthPct: undefined,
            scaleSource: undefined,
            scaleReason: undefined,
          }
        : {
            ...c,
            scaleSubject: subject.trim().slice(0, 100) || "主体",
            scaleMaxWidthPct:
              Math.round(Math.min(100, Math.max(0.5, maxWidthPct)) * 10) /
              10,
            scaleSource: "user" as const,
            scaleReason: "你在预览中改定的景别占比锚点。",
          }
      : c,
  );
  const next = segments.map((s, i) =>
    i === segmentIndex ? { ...s, internalCuts } : s,
  );
  return next.map((s, i) => {
    if (i !== segmentIndex) return s;
    const prompt = applySegmentConstraints(s.prompt, {
      incoming: descriptorFromSegment(next[i]),
      outgoing: descriptorFromSegment(next[i + 1]),
      internalCuts,
      noCutIntervals: s.noCutIntervals,
      hasPrevSegment: i > 0,
    });
    const withPrompt = { ...s, prompt };
    const all = next.map((x, j) => (j === i ? withPrompt : x));
    return {
      ...withPrompt,
      internalCutWarnings: storyboardWarningsFor(all, i, prompt, s.endingState),
    };
  });
}

/**
 * 景别占比锚点 editor shared by the storyboard preview and the node
 * detail: subject + width-ceiling % for the first frame after the
 * cut. Commits on blur/Enter; 清空 removes the anchor (no injection).
 * Parents key it by the saved values so external changes remount it.
 */
function ScaleAnchorFields({
  cut,
  ariaPrefix,
  disabled,
  onCommit,
}: {
  cut: InternalCut;
  ariaPrefix: string;
  disabled?: boolean;
  onCommit: (subject: string, maxWidthPct: number | null) => void;
}) {
  const [subject, setSubject] = useState(cut.scaleSubject ?? "");
  const [pctText, setPctText] = useState(
    cut.scaleMaxWidthPct != null ? String(cut.scaleMaxWidthPct) : "",
  );
  const [error, setError] = useState<string | null>(null);
  const commit = () => {
    const trimmed = pctText.trim();
    if (!trimmed) {
      if (cut.scaleMaxWidthPct != null) onCommit(subject, null);
      setError(null);
      return;
    }
    const pct = Number(trimmed);
    if (!Number.isFinite(pct) || pct < 0.5 || pct > 100) {
      setError("占比上限要填 0.5–100 之间的百分比（如极远景填 12.5），或清空表示不设锚点。");
      return;
    }
    setError(null);
    if (
      pct === cut.scaleMaxWidthPct &&
      (subject.trim() || "主体") === (cut.scaleSubject?.trim() || "主体")
    ) {
      return;
    }
    onCommit(subject, pct);
  };
  return (
    <div className="mt-1.5 rounded-lg border border-dashed border-[var(--border)] px-2.5 py-2">
      <p className="flex flex-wrap items-center gap-1.5 text-[11px] font-semibold text-[var(--dim)]">
        景别占比锚点（切镜后第一帧）
        {cut.scaleMaxWidthPct != null ? (
          <span className="rounded-full bg-[var(--cyan)]/12 px-1.5 py-0.5 font-medium text-[var(--cyan)]">
            {scaleAnchorLabel(cut)} · {scaleAnchorSourceLabel(cut.scaleSource)}
          </span>
        ) : (
          <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 font-medium">
            未设 · 不注入
          </span>
        )}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--dim)]">
        <input
          aria-label={`${ariaPrefix}景别锚点主体`}
          value={subject}
          disabled={disabled}
          placeholder="主体，如远处凉亭"
          maxLength={100}
          onChange={(e) => setSubject(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="min-w-0 flex-1 basis-20 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--cyan)] disabled:opacity-60"
        />
        <span>宽度≤</span>
        <input
          aria-label={`${ariaPrefix}景别锚点占比上限百分比`}
          value={pctText}
          disabled={disabled}
          inputMode="decimal"
          placeholder="12.5"
          onChange={(e) => setPctText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="w-14 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--cyan)] disabled:opacity-60"
        />
        <span>% 画面宽</span>
        {cut.scaleMaxWidthPct != null && (
          <button
            type="button"
            aria-label={`${ariaPrefix}清空景别锚点`}
            disabled={disabled}
            onClick={() => {
              setSubject("");
              setPctText("");
              setError(null);
              onCommit("", null);
            }}
            className="rounded-full border border-[var(--border)] px-2.5 py-1 font-semibold text-[var(--dim)] disabled:opacity-60"
          >
            清空锚点
          </button>
        )}
      </div>
      {error ? (
        <p role="alert" className="mt-1 text-[11px] font-medium text-[var(--amber)]">
          {error}
        </p>
      ) : (
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
          {cut.scaleReason
            ? `${cut.scaleReason} `
            : ""}
          切后第一帧起主体宽度不突破上限、该镜头内不突破；留空=不设锚点、不注入。极远景常用≤12.5%（画面宽八分之一）。
        </p>
      )}
    </div>
  );
}

interface OneTakeState {
  prev: CanvasNode;
  /** Linked previous-segment tail frame with a picture, if any. */
  tail: CanvasNode | null;
  tailVersionNumber: number | null;
  prevVersionNumber: number | null;
  prevHasResult: boolean;
  /** Tail taken from another version than the previous segment's current. */
  stale: boolean;
  /** No usable tail linked yet: 等待上一段尾帧. */
  waiting: boolean;
}

/**
 * Where a 一镜到底 segment stands with its tail frame (mirrors the
 * server's tailFrameState; staleness by version number, unrecorded
 * versions are treated as usable, never guessed stale).
 */
function oneTakeStateFor(
  node: CanvasNode,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
): OneTakeState | null {
  if (node.kind !== "video" || seamModeFor(node, nodes, edges) !== "one-take") return null;
  const incoming = incomingFor(node.id, nodes, edges);
  const prev = incoming.find(
    (r) => r.from.kind === "video" && !isStitchedOutput(r.from),
  )?.from;
  if (!prev) return null;
  const tail =
    incoming.find(
      (r) =>
        (r.from.kind === "reference" || r.from.kind === "image") &&
        r.from.meta.frameOf === prev.id &&
        (r.from.meta.role === "尾帧" || r.edge.label === "首帧") &&
        !!r.from.mediaUrl &&
        !!r.from.contentType?.startsWith("image/"),
    )?.from ?? null;
  const tailVersionNumber = tail?.meta.frameVersionNumber ?? null;
  const prevVersionNumber = prev.currentVersionNumber;
  return {
    prev,
    tail,
    tailVersionNumber,
    prevVersionNumber,
    prevHasResult: !!prev.mediaUrl && !!prev.contentType?.startsWith("video/"),
    stale:
      !!tail &&
      tailVersionNumber != null &&
      prevVersionNumber != null &&
      tailVersionNumber !== prevVersionNumber,
    waiting: !tail,
  };
}

/** Card chip for a one-take segment's seam state. */
function oneTakeChipText(state: OneTakeState | null): string | null {
  if (!state) return null;
  if (state.stale) return "一镜到底 · 尾帧待更新";
  if (state.waiting)
    return state.prevHasResult
      ? "一镜到底 · 等待尾帧连入"
      : "一镜到底 · 等待上一段";
  return "一镜到底 · 尾帧承接";
}

/**
 * 分段拼接导出 chain view, mirroring the server's resolveStitchChain:
 * 接上一段 edges between video segments (拼接成片 outputs excluded),
 * resolved head→tail from any segment. Forks/merges yield several
 * candidate paths and the user must pick one; a cycle yields none and
 * blocks export until the links are tidied. The server re-validates
 * everything on export, so this view can never talk it into a bad cut.
 */
interface StitchChainView {
  /** Candidate head→tail paths through this node (empty when cyclic). */
  paths: CanvasNode[][];
  /** Human-readable fork/merge/cycle problems, empty when unambiguous. */
  issues: string[];
  cyclic: boolean;
  /** True when opened from a 拼接成片 whose source segments are gone. */
  sourceMissing: boolean;
}

function stitchChainView(
  node: CanvasNode,
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  purpose: "stitch" | "queue" = "stitch",
): StitchChainView {
  const segmentById = new Map(
    nodes
      .filter((n) => n.kind === "video" && !isStitchedOutput(n))
      .map((n) => [n.id, n]),
  );
  let anchorId = node.id;
  if (isStitchedOutput(node)) {
    const first = (node.meta.stitchedFrom ?? [])
      .map((s) => s.nodeId)
      .find((id) => segmentById.has(id));
    if (first == null) {
      return { paths: [], issues: [], cyclic: false, sourceMissing: true };
    }
    anchorId = first;
  }
  const nextOf = new Map<number, number[]>();
  const prevOf = new Map<number, number[]>();
  for (const edge of [...edges].sort((a, b) => a.id - b.id)) {
    if (edge.label !== "接上一段") continue;
    if (!segmentById.has(edge.fromId) || !segmentById.has(edge.toId)) continue;
    const next = nextOf.get(edge.fromId) ?? [];
    if (!next.includes(edge.toId)) next.push(edge.toId);
    nextOf.set(edge.fromId, next);
    const prev = prevOf.get(edge.toId) ?? [];
    if (!prev.includes(edge.fromId)) prev.push(edge.fromId);
    prevOf.set(edge.toId, prev);
  }
  const component = new Set<number>([anchorId]);
  const queue = [anchorId];
  while (queue.length > 0) {
    const id = queue.shift() as number;
    for (const other of [...(nextOf.get(id) ?? []), ...(prevOf.get(id) ?? [])]) {
      if (!component.has(other)) {
        component.add(other);
        queue.push(other);
      }
    }
  }
  const titleOf = (id: number) => segmentById.get(id)?.title || "未命名视频段";

  const state = new Map<number, "visiting" | "done">();
  const stack: number[] = [];
  let cycle: number[] | null = null;
  const visit = (id: number) => {
    if (cycle) return;
    state.set(id, "visiting");
    stack.push(id);
    for (const nextId of nextOf.get(id) ?? []) {
      if (!component.has(nextId) || cycle) continue;
      if (state.get(nextId) === "visiting") {
        cycle = [...stack.slice(stack.indexOf(nextId)), nextId];
        return;
      }
      if (!state.has(nextId)) visit(nextId);
    }
    stack.pop();
    state.set(id, "done");
  };
  for (const id of component) {
    if (!state.has(id)) visit(id);
    if (cycle) break;
  }
  if (cycle) {
    const names = (cycle as number[]).map((id) => `「${titleOf(id)}」`).join(" → ");
    return {
      paths: [],
      issues: [
        purpose === "queue"
          ? `这条链成环了：${names}。先删掉多余的「接上一段」连线，把顺序理成一条直线再排队生成。`
          : `这条链成环了：${names}。先删掉多余的「接上一段」连线，把顺序理成一条直线再拼接。`,
      ],
      cyclic: true,
      sourceMissing: false,
    };
  }

  const issues: string[] = [];
  for (const id of component) {
    const next = nextOf.get(id) ?? [];
    if (next.length > 1) {
      issues.push(
        `「${titleOf(id)}」后面分叉接了 ${next.map((n) => `「${titleOf(n)}」`).join("、")}`,
      );
    }
    const prev = prevOf.get(id) ?? [];
    if (prev.length > 1) {
      issues.push(
        `「${titleOf(id)}」前面有 ${prev.map((n) => `「${titleOf(n)}」`).join("、")} 一起接进来`,
      );
    }
  }

  // Every head→tail route through the anchor, capped for display.
  const heads = [...component].filter((id) => (prevOf.get(id)?.length ?? 0) === 0);
  const paths: CanvasNode[][] = [];
  const walk = (id: number, trail: number[]) => {
    if (paths.length >= 24) return;
    const next = nextOf.get(id) ?? [];
    if (next.length === 0) {
      if (trail.includes(anchorId)) {
        paths.push(
          trail
            .map((n) => segmentById.get(n))
            .filter((n): n is CanvasNode => !!n),
        );
      }
      return;
    }
    for (const nextId of next) walk(nextId, [...trail, nextId]);
  };
  for (const head of heads) walk(head, [head]);

  return { paths, issues, cyclic: false, sourceMissing: false };
}

type StitchSegmentState = "ready" | "missing" | "generating" | "failed";

function stitchSegmentState(node: CanvasNode): StitchSegmentState {
  if (node.status === "generating") return "generating";
  if (node.mediaUrl && node.contentType?.startsWith("video/")) return "ready";
  if (node.status === "failed") return "failed";
  return "missing";
}

function stitchSegmentStateText(node: CanvasNode): string {
  switch (stitchSegmentState(node)) {
    case "ready":
      return node.status === "failed"
        ? "已有结果（上次生成失败，拼接用当前版）"
        : "已有结果";
    case "generating":
      return "生成中";
    case "failed":
      return "生成失败 · 无当前结果";
    default:
      return "未生成";
  }
}

function segmentDownloadName(node: CanvasNode): string {
  const ext =
    node.contentType === "video/webm"
      ? "webm"
      : node.contentType === "video/quicktime"
        ? "mov"
        : "mp4";
  const clean =
    (node.title || "视频段").replace(/[\\/:*?"<>|]/g, " ").trim() || "视频段";
  return `${clean}-第${node.currentVersionNumber ?? 1}版.${ext}`;
}

/**
 * Over-30-second split reminder. One video node generates one segment of
 * at most about 30 seconds (raised from ~10s on 2026-12-20); a brief
 * stated at 30 seconds or under generates whole, but writing 60 seconds
 * into a single node does not split it (and shot-cut continuation is
 * only how segments join, not a way to fit 60 seconds into one
 * generation) — the brief just gets compressed or truncated. So scan
 * the duration setting, the title, the node's own text and any linked
 * prompt nodes for a stated duration or a timed-beat timeline running
 * past 30 seconds, and warn before generating.
 *
 * A segment already scoped by a split (meta.splitScope, e.g. 本段只演
 * 完整原稿的0-30秒） keeps the full-length original text for context, so
 * text mentions no longer warn for it — only a duration setting pushed
 * back over 30 seconds does. Old nodes keep their stored duration.
 */
const SEGMENT_LIMIT_SEC = 30;
/**
 * 段内切镜 density warning (mirrors the server): warn when the average
 * shot inside a segment runs under about 2.5s — the old ">3 cuts in
 * 10s" rule scaled by duration, so a 30s segment warns around a dozen
 * cuts. Warning only, never blocking.
 */
const MIN_PER_SHOT_SEC = 2.5;
function internalCutsTooDense(durationSec: number, cutCount: number): boolean {
  return cutCount > 0 && durationSec / (cutCount + 1) < MIN_PER_SHOT_SEC;
}

interface DurationWarning {
  /** Longest stated duration in seconds (for sizing the next segment). */
  seconds: number;
  reasons: string[];
}

function formatSec(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

/** Feedback suffix after a result is saved as a new current version. */
function versionSavedText(
  versionNumber: number | undefined,
  versionCount: number | undefined,
): string {
  if (versionNumber == null) return "";
  return versionCount != null && versionCount > 1
    ? `，已保存为第${versionNumber}版（共${versionCount}版，旧版在详情面板「版本历史」里可恢复）`
    : `，已保存为第${versionNumber}版`;
}

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9,
};

function parseChineseNumber(s: string): number | null {
  if (!s) return null;
  let total = 0;
  let rest = s;
  const hundredAt = rest.indexOf("百");
  if (hundredAt >= 0) {
    const head = rest.slice(0, hundredAt);
    total += (head ? (CN_DIGITS[head] ?? NaN) : 1) * 100;
    rest = rest.slice(hundredAt + 1);
  }
  const tenAt = rest.indexOf("十");
  if (tenAt >= 0) {
    const head = rest.slice(0, tenAt);
    total += (head ? (CN_DIGITS[head] ?? NaN) : 1) * 10;
    rest = rest.slice(tenAt + 1);
  }
  if (rest) total += CN_DIGITS[rest] ?? NaN;
  return Number.isFinite(total) && total > 0 ? total : null;
}

function parseNumberToken(token: string): number | null {
  if (/^\d/.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) ? n : null;
  }
  return parseChineseNumber(token);
}

const NUM_TOKEN = String.raw`(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百]+)`;
const UNIT_TOKEN = String.raw`(?:秒钟|秒|分钟|seconds?|secs?|s|minutes?|mins?)`;

function unitMultiplier(unit: string): number {
  return unit.startsWith("分") || unit.startsWith("min") ? 60 : 1;
}

/** True when the match sits inside 「…」/“…” quotes on its line (dialogue). */
function insideQuotes(text: string, start: number, end: number): boolean {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEndIdx = text.indexOf("\n", end);
  const lineEnd = lineEndIdx === -1 ? text.length : lineEndIdx;
  const before = text.slice(lineStart, start);
  const after = text.slice(end, lineEnd);
  const open = Math.max(before.lastIndexOf("「"), before.lastIndexOf("“"));
  if (open === -1) return false;
  const closeBefore = Math.max(before.lastIndexOf("」"), before.lastIndexOf("”"));
  return closeBefore < open && /[」”]/.test(after);
}

function scanTextForOverlong(
  rawText: string,
  sourceLabel: string,
  add: (seconds: number, reason: string) => void,
) {
  if (!rawText.trim()) return;
  // Full-width digits read the same as half-width ones.
  const text = rawText.replace(/[０-９]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0),
  );
  const consumed: [number, number][] = [];
  const overlapsConsumed = (start: number, end: number) =>
    consumed.some(([a, b]) => start < b && end > a);

  // Timed-beat ranges: 0-60秒 / 30秒到60秒 / 三十到六十秒 / 0:00-1:00.
  const rangeRe = new RegExp(
    `(${NUM_TOKEN})\\s*(${UNIT_TOKEN})?\\s*[-–—~～至到]\\s*(${NUM_TOKEN})\\s*(${UNIT_TOKEN})(?![a-z])`,
    "gi",
  );
  for (const m of text.matchAll(rangeRe)) {
    const start = m.index ?? 0;
    consumed.push([start, start + m[0].length]);
    const endVal = parseNumberToken(m[3] ?? "");
    if (endVal == null) continue;
    const endSec = endVal * unitMultiplier(m[4] ?? "秒");
    if (endSec > SEGMENT_LIMIT_SEC && !insideQuotes(text, start, start + m[0].length)) {
      add(endSec, `${sourceLabel}的分段时间轴排到了${formatSec(endSec)}秒`);
    }
  }
  const stampRangeRe = /(\d{1,2}):([0-5]\d)\s*[-–—~～至到]\s*(\d{1,2}):([0-5]\d)/g;
  for (const m of text.matchAll(stampRangeRe)) {
    const start = m.index ?? 0;
    consumed.push([start, start + m[0].length]);
    const endSec = Number(m[3]) * 60 + Number(m[4]);
    if (endSec > SEGMENT_LIMIT_SEC && Number(m[3]) <= 9) {
      add(endSec, `${sourceLabel}的分段时间轴排到了${formatSec(endSec)}秒`);
    }
  }
  // A lone beat stamp past the limit: 「0:15：她回头」.
  const stampRe = /(?:^|[\n。；;])\s*(\d{1,2}):([0-5]\d)\s*[:：]/gm;
  for (const m of text.matchAll(stampRe)) {
    const sec = Number(m[1]) * 60 + Number(m[2]);
    if (sec > SEGMENT_LIMIT_SEC && Number(m[1]) <= 9) {
      add(sec, `${sourceLabel}的时间轴排到了${formatSec(sec)}秒`);
    }
  }
  // 一分半 / 1分30秒 / 半分钟.
  const minuteHalfRe = new RegExp(`(${NUM_TOKEN})\\s*分半`, "g");
  for (const m of text.matchAll(minuteHalfRe)) {
    const v = parseNumberToken(m[1] ?? "");
    if (v != null) add(v * 60 + 30, `${sourceLabel}写了${formatSec(v * 60 + 30)}秒`);
  }
  // 半分钟 is exactly the 30s limit — whole-segment, no warning.
  const minSecRe = new RegExp(`(${NUM_TOKEN})\\s*分\\s*(${NUM_TOKEN})\\s*秒`, "g");
  for (const m of text.matchAll(minSecRe)) {
    const start = m.index ?? 0;
    consumed.push([start, start + m[0].length]);
    const mins = parseNumberToken(m[1] ?? "");
    const secs = parseNumberToken(m[2] ?? "");
    if (mins != null && secs != null) {
      const total = mins * 60 + secs;
      if (total > SEGMENT_LIMIT_SEC) add(total, `${sourceLabel}写了${formatSec(total)}秒`);
    }
  }

  // Plain stated durations: 60秒 / 六十秒 / 1分钟 / 45s, plus 超过30秒 /
  // 30秒以上 style phrasing where the number itself is the limit. A plain
  // 30秒 (or timeline ending at 30秒） is within the limit and never warns.
  const singleRe = new RegExp(
    `(超过|多于|大于)?\\s*(${NUM_TOKEN})\\s*(${UNIT_TOKEN})(?![a-z])(多|余|以上)?`,
    "gi",
  );
  for (const m of text.matchAll(singleRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsConsumed(start, end)) continue;
    const value = parseNumberToken(m[2] ?? "");
    if (value == null) continue;
    const seconds = value * unitMultiplier(m[3] ?? "秒");
    const overLimit =
      seconds > SEGMENT_LIMIT_SEC ||
      (seconds >= SEGMENT_LIMIT_SEC && (!!m[1] || !!m[4]));
    if (!overLimit) continue;
    if (insideQuotes(text, start, end)) continue;
    // 「不要生成20秒」「不是20秒」 state what to avoid, not the brief.
    const before = text.slice(Math.max(0, start - 8), start);
    if (/(不要|不是|别做|别生成|禁止|避免)\s*$/.test(before)) continue;
    // 超过30秒 gives no exact total; size the split as a full next segment.
    const sized = seconds > SEGMENT_LIMIT_SEC ? seconds : SEGMENT_LIMIT_SEC * 2;
    add(
      sized,
      m[1] || m[4]
        ? `${sourceLabel}写了超过${formatSec(seconds)}秒`
        : `${sourceLabel}写了${formatSec(seconds)}秒`,
    );
  }
}

function detectDurationWarning(input: {
  title: string;
  body: string;
  durationSec?: number;
  splitScope?: string;
  linkedPrompts: { title: string; body: string }[];
}): DurationWarning | null {
  let seconds = 0;
  const reasons: string[] = [];
  const add = (sec: number, reason: string) => {
    if (sec > seconds) seconds = sec;
    if (!reasons.includes(reason) && reasons.length < 3) reasons.push(reason);
  };
  if ((input.durationSec ?? SEGMENT_LIMIT_SEC) > SEGMENT_LIMIT_SEC) {
    add(input.durationSec ?? SEGMENT_LIMIT_SEC, `时长设置是${formatSec(input.durationSec ?? 0)}秒`);
  }
  // Already split and scoped to its slice: the original full-length text
  // stays for context and must not retrigger the reminder.
  if (!input.splitScope) {
    scanTextForOverlong(input.title, "标题", add);
    scanTextForOverlong(input.body, "这一段的提示词", add);
    for (const p of input.linkedPrompts) {
      scanTextForOverlong(p.title, `提示词「${p.title || "提示词"}」的标题`, add);
      scanTextForOverlong(p.body, `提示词「${p.title || "提示词"}」`, add);
    }
  }
  return reasons.length ? { seconds, reasons } : null;
}

interface Viewport {
  x: number;
  y: number;
  k: number;
}

interface Override {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

/**
 * Minimum rendered height for a card that has a current result.
 * Nodes created outside the canvas UI (e.g. by the agent through the
 * createNode action with default size 300×220) or shrunk by hand used
 * to squeeze the media area to zero height — header, title, chips and
 * the generate bar ate the whole card, so the generated picture only
 * showed after opening the detail panel. The floor lives in nodeGeom
 * so the card, edges, minimap, fit-view and drag/resize all agree on
 * the size actually on screen; dragging such a card persists the
 * floored height, healing the stored size. The stored node itself is
 * not rewritten just by viewing it.
 */
function mediaCardMinHeight(n: CanvasNode): number {
  if (!n.mediaUrl) return 0;
  if (n.kind === "image" || n.kind === "video") return 410;
  if (n.kind === "reference") return 390;
  return 0;
}

function nodeGeom(n: CanvasNode, overrides: Record<number, Override>) {
  const o = overrides[n.id];
  return {
    x: o?.x ?? n.x,
    y: o?.y ?? n.y,
    w: o?.w ?? n.w,
    h: Math.max(o?.h ?? n.h, mediaCardMinHeight(n)),
  };
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

/**
 * Pack one linked reference picture for a preset-model 图生图. The canvas
 * UI hands the pictures to the server action (in link order); the server
 * checks they match the linked references and makes the external request
 * itself with the stored key. Oversized pictures are re-encoded smaller
 * so the data URI stays within what interfaces accept.
 */
async function prepareReferenceImage(
  node: CanvasNode,
): Promise<{ nodeId: number; dataBase64: string; mimeType: string }> {
  if (!node.mediaUrl) throw new Error(`参考图「${node.title || "参考图"}」还没有图片`);
  const res = await fetch(node.mediaUrl);
  if (!res.ok) throw new Error(`参考图「${node.title || "参考图"}」读不出来，刷新后再试`);
  const blob = await res.blob();
  const mimeType = blob.type || node.contentType || "image/png";
  const keepAsIs =
    blob.size <= 6 * 1024 * 1024 &&
    ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType);
  if (!keepAsIs) {
    try {
      const bitmap = await createImageBitmap(blob);
      const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
      const canvasEl = document.createElement("canvas");
      canvasEl.width = Math.max(1, Math.round(bitmap.width * scale));
      canvasEl.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx2d = canvasEl.getContext("2d");
      if (!ctx2d) throw new Error("canvas unavailable");
      ctx2d.fillStyle = "#ffffff";
      ctx2d.fillRect(0, 0, canvasEl.width, canvasEl.height);
      ctx2d.drawImage(bitmap, 0, 0, canvasEl.width, canvasEl.height);
      bitmap.close();
      const jpeg = await new Promise<Blob | null>((resolve) =>
        canvasEl.toBlob(resolve, "image/jpeg", 0.92),
      );
      if (jpeg) {
        return { nodeId: node.id, dataBase64: await blobToBase64(jpeg), mimeType: "image/jpeg" };
      }
    } catch {
      // Fall through to the original bytes below.
    }
  }
  if (!mimeType.startsWith("image/")) {
    throw new Error(`参考图「${node.title || "参考图"}」不是图片，带不上图生图`);
  }
  return { nodeId: node.id, dataBase64: await blobToBase64(blob), mimeType };
}

/**
 * Pack one picture for a manual consistency check: downscaled to a
 * 1024px long edge JPEG so the vision-model call stays small — the
 * user pays quota per check, so nothing larger than needed is sent.
 */
async function prepareCheckImage(
  mediaUrl: string,
  title: string,
): Promise<{ dataBase64: string; mimeType: "image/jpeg" | "image/png" }> {
  const res = await fetch(mediaUrl);
  if (!res.ok) throw new Error(`「${title}」读不出来，刷新后再点检查`);
  const blob = await res.blob();
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    const canvasEl = document.createElement("canvas");
    canvasEl.width = Math.max(1, Math.round(bitmap.width * scale));
    canvasEl.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx2d = canvasEl.getContext("2d");
    if (!ctx2d) throw new Error("canvas unavailable");
    ctx2d.fillStyle = "#ffffff";
    ctx2d.fillRect(0, 0, canvasEl.width, canvasEl.height);
    ctx2d.drawImage(bitmap, 0, 0, canvasEl.width, canvasEl.height);
    bitmap.close();
    const jpeg = await new Promise<Blob | null>((resolve) =>
      canvasEl.toBlob(resolve, "image/jpeg", 0.85),
    );
    if (jpeg) return { dataBase64: await blobToBase64(jpeg), mimeType: "image/jpeg" };
  } catch {
    // Fall through to the original bytes below.
  }
  const mimeType = blob.type;
  if (
    (mimeType === "image/jpeg" || mimeType === "image/png") &&
    blob.size <= 4 * 1024 * 1024
  ) {
    return { dataBase64: await blobToBase64(blob), mimeType };
  }
  throw new Error(`「${title}」处理不了，换一张图再检查`);
}

type FrameKind = "first" | "current" | "last";

function waitVideoEvent(video: HTMLVideoElement, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("视频加载太慢，稍等再取帧"));
    }, 15000);
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener(event, onEvent);
      video.removeEventListener("error", onError);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("这段视频读不出来，取不了帧"));
    };
    video.addEventListener(event, onEvent);
    video.addEventListener("error", onError);
  });
}

/**
 * Capture one frame from a video URL in the browser. A throwaway video
 * element does the seeking so the visible player's position never moves.
 * timeSec = Infinity means the last frame (a hair before the end, where
 * seeking to the exact duration often lands on black).
 */
async function captureFrameAt(
  src: string,
  timeSec: number,
  maxEdge = 1920,
): Promise<{
  dataBase64: string;
  atSec: number;
  width: number;
  height: number;
  durationSec: number;
}> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  // Some browsers won't load or seek a detached video element, so park it
  // invisibly in the page while capturing.
  video.style.cssText =
    "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;";
  video.setAttribute("aria-hidden", "true");
  document.body.appendChild(video);
  // Reuse the shared cache's local copy when present:取帧 must not
  // re-download a file the players already hold.
  video.src = cachedVideoObjectUrl(src) ?? src;
  try {
    await waitVideoEvent(video, "loadedmetadata");
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const lastSafe = Math.max(0, duration - 0.1);
    const target = Number.isFinite(timeSec)
      ? Math.max(0, Math.min(timeSec, duration > 0 ? lastSafe : timeSec))
      : lastSafe;
    if (Math.abs(video.currentTime - target) > 0.01) {
      const seeked = waitVideoEvent(video, "seeked");
      video.currentTime = target;
      await seeked;
    }
    if (video.readyState < 2) await waitVideoEvent(video, "loadeddata");
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) throw new Error("这段视频还没加载出画面，稍等再取帧");
    const scale = Math.min(1, maxEdge / Math.max(vw, vh));
    const canvasEl = document.createElement("canvas");
    canvasEl.width = Math.max(1, Math.round(vw * scale));
    canvasEl.height = Math.max(1, Math.round(vh * scale));
    const ctx2d = canvasEl.getContext("2d");
    if (!ctx2d) throw new Error("浏览器不支持取帧");
    ctx2d.drawImage(video, 0, 0, canvasEl.width, canvasEl.height);
    const dataUrl = canvasEl.toDataURL("image/jpeg", 0.92);
    const dataBase64 = dataUrl.split(",")[1] ?? "";
    if (!dataBase64) throw new Error("取帧失败，再试一次");
    return {
      dataBase64,
      atSec: video.currentTime,
      width: canvasEl.width,
      height: canvasEl.height,
      durationSec: duration,
    };
  } finally {
    video.removeAttribute("src");
    video.load();
    video.remove();
  }
}

/**
 * ── Shared video cache: one download per file, every player reuses it ──
 * Generated segments are ~7MB / 10s. The same file is mounted by several
 * <video> elements at once (card cover, detail panel, version preview and
 * thumbnails, stitch/seam previews); when each streamed its own copy from
 * the blob gateway they competed for the same bandwidth — the card preview
 * played fine, then opening the detail panel cold-started a second
 * download of the same file and stuttered. So instead every player of a
 * file shares ONE background download into a local blob URL (deduplicated
 * by media URL, fetched sequentially so segments never fight each other,
 * gated by the prioritized load gate below). Playback then runs from
 * memory: no mid-play buffering, instant seeking, and reopening the
 * detail panel / switching canvases reuses the same local copy.
 *
 * Pressing play (or opening a detail preview) before the local copy is
 * ready promotes the file to the front and preempts the in-flight
 * background download of another file; playback holds with a 缓存中
 * progress badge and auto-starts from the local copy the moment it lands,
 * with a 直接播 escape so a bad network can never trap playback. If the
 * download fails or the file is too large to cache whole, playback falls
 * back to direct streaming (and other background downloads preempt so the
 * stream gets the whole pipe).
 *
 * A download must never freeze the queue: if no bytes arrive for
 * VIDEO_FETCH_STALL_MS (network stall, iOS suspending the page), the
 * attempt is aborted and retried with a Range resume from the bytes
 * already held, up to VIDEO_FETCH_MAX_ATTEMPTS. Completed files are also
 * kept in a persistent on-device cache (Cache Storage, else IndexedDB)
 * keyed by the media URL's path, so reopening the canvas plays from disk
 * instead of re-downloading every segment. Persistence is best-effort:
 * any failure there just means the in-memory behavior above.
 * (Cache core restored from the pre-d0f456d implementation, where this
 * subsystem was dropped by the cut-types snapshot, and merged with the
 * prioritized load gate that replaced it.)
 */
type VideoCacheStatus = "idle" | "queued" | "loading" | "ready" | "failed" | "direct";
type VideoCacheSnapshot = {
  status: VideoCacheStatus;
  objectUrl: string | null;
  /** 0..1 while loading, null when the size is unknown. */
  progress: number | null;
  /** A stalled/failed attempt is being retried (progress is kept). */
  retrying: boolean;
};
type VideoCacheEntry = {
  snapshot: VideoCacheSnapshot;
  /** The downloaded file itself, kept so a download click can save it
   * under its real filename without fetching the media URL again. */
  blob: Blob | null;
  listeners: Set<() => void>;
  lastUsed: number;
  /** Bytes held from an interrupted attempt, resumed via Range. */
  partial: {
    chunks: Uint8Array[];
    received: number;
    total: number;
    contentType: string;
  } | null;
  failedAt: number;
  /** Persistent-cache lookup in flight; enqueue calls merge into it. */
  hydrating: boolean;
  pendingPriority: "normal" | "front" | "now" | null;
};

const videoCache = new Map<string, VideoCacheEntry>();
const videoFetchQueue: string[] = [];
let videoFetchActive = false;
let videoFetchActiveUrl: string | null = null;
let videoFetchAbort: AbortController | null = null;
/** Why the in-flight attempt was aborted: a play press preempting it
 * (re-queue quietly) vs the stall watchdog (retry with resume). */
let videoFetchAbortReason: "preempt" | "stall" | null = null;
let videoFetchLastProgressAt = 0;
/** Monotonic token for "the user most recently asked to play this":
 * a player held waiting for its cache only auto-starts if its request
 * is still the latest, so moving on to another video never gets
 * hijacked when an earlier file finishes downloading. */
let latestPlayIntent = 0;
const MAX_CACHED_VIDEOS = 10;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
/** No bytes for this long = the attempt is frozen; abort and resume. */
const VIDEO_FETCH_STALL_MS = 12_000;
const VIDEO_FETCH_MAX_ATTEMPTS = 4;
/** A failed file may be background-retried after this long. */
const VIDEO_FETCH_FAILED_COOLDOWN_MS = 60_000;
/** Persistent on-device cache: keep at most this many whole files. */
const PERSIST_MAX_ENTRIES = 16;
const PERSIST_HYDRATE_TIMEOUT_MS = 3_000;

function videoCacheEntry(url: string): VideoCacheEntry {
  let entry = videoCache.get(url);
  if (!entry) {
    entry = {
      snapshot: { status: "idle", objectUrl: null, progress: null, retrying: false },
      blob: null,
      listeners: new Set(),
      lastUsed: Date.now(),
      partial: null,
      failedAt: 0,
      hydrating: false,
      pendingPriority: null,
    };
    videoCache.set(url, entry);
  }
  entry.lastUsed = Date.now();
  return entry;
}

function setVideoCacheSnapshot(url: string, patch: Partial<VideoCacheSnapshot>) {
  const entry = videoCacheEntry(url);
  entry.snapshot = { ...entry.snapshot, ...patch };
  entry.lastUsed = Date.now();
  for (const listener of entry.listeners) listener();
}

function cachedVideoObjectUrl(url: string): string | null {
  return videoCache.get(url)?.snapshot.objectUrl ?? null;
}

/**
 * ── Persistent on-device video cache ──────────────────────────────────
 * Keyed by origin+path: the media URL's path encodes the stored file,
 * while any signature/expiry lives in the query and may rotate between
 * sessions. Cache Storage first, IndexedDB (ArrayBuffer, not Blob, for
 * older Safari) as fallback; every operation is best-effort.
 */
const PERSIST_CACHE_NAME = "infini-canvas-videos-v1";

function persistentVideoKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

type PersistedVideoRecord = {
  key: string;
  data: ArrayBuffer;
  type: string;
  at: number;
};

let videoIdbPromise: Promise<IDBDatabase> | null = null;
function openVideoIdb(): Promise<IDBDatabase> {
  if (!videoIdbPromise) {
    videoIdbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("infini-canvas-videos", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("videos", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("indexedDB open failed"));
      request.onblocked = () => reject(new Error("indexedDB blocked"));
    });
  }
  return videoIdbPromise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexedDB request failed"));
  });
}

async function persistentVideoGet(key: string): Promise<Blob | null> {
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(PERSIST_CACHE_NAME);
      const hit = await cache.match(key);
      if (hit) return await hit.blob();
    } catch {
      // Fall through to IndexedDB.
    }
  }
  try {
    const db = await openVideoIdb();
    const record = await idbRequest<PersistedVideoRecord | undefined>(
      db.transaction("videos", "readonly").objectStore("videos").get(key),
    );
    if (record && record.data.byteLength > 0) {
      return new Blob([record.data], { type: record.type || "video/mp4" });
    }
  } catch {
    // No persistent cache in this environment; memory-only it is.
  }
  return null;
}

async function persistentVideoPut(key: string, blob: Blob): Promise<void> {
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(PERSIST_CACHE_NAME);
      // Delete first so re-putting refreshes eviction order.
      await cache.delete(key).catch(() => false);
      await cache.put(
        key,
        new Response(blob, {
          headers: { "content-type": blob.type || "video/mp4" },
        }),
      );
      const keys = await cache.keys();
      for (const stale of keys.slice(0, Math.max(0, keys.length - PERSIST_MAX_ENTRIES))) {
        await cache.delete(stale).catch(() => false);
      }
      return;
    } catch {
      // Quota or unavailable: try IndexedDB below.
    }
  }
  try {
    const db = await openVideoIdb();
    const record: PersistedVideoRecord = {
      key,
      data: await blob.arrayBuffer(),
      type: blob.type || "video/mp4",
      at: Date.now(),
    };
    await idbRequest(
      db.transaction("videos", "readwrite").objectStore("videos").put(record),
    );
    // Prune oldest beyond the cap (cursor: one record in memory at a time).
    const metas: { key: string; at: number }[] = [];
    await new Promise<void>((resolve, reject) => {
      const cursorRequest = db
        .transaction("videos", "readonly")
        .objectStore("videos")
        .openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve();
          return;
        }
        const value = cursor.value as PersistedVideoRecord;
        metas.push({ key: value.key, at: value.at });
        cursor.continue();
      };
      cursorRequest.onerror = () =>
        reject(cursorRequest.error ?? new Error("indexedDB cursor failed"));
    });
    metas.sort((a, b) => a.at - b.at);
    const excess = metas.slice(0, Math.max(0, metas.length - PERSIST_MAX_ENTRIES));
    if (excess.length > 0) {
      const store = db.transaction("videos", "readwrite").objectStore("videos");
      await Promise.all(excess.map((meta) => idbRequest(store.delete(meta.key))));
    }
  } catch {
    // Best-effort only.
  }
}

/** Look in the persistent cache before queueing a network download, so
 * reopening the canvas plays from disk. Bounded by a timeout: a hung
 * store must never delay (or block) the download path. */
async function hydrateVideoFromPersistentCache(url: string): Promise<boolean> {
  const blob = await Promise.race([
    persistentVideoGet(persistentVideoKey(url)),
    new Promise<null>((resolve) =>
      window.setTimeout(() => resolve(null), PERSIST_HYDRATE_TIMEOUT_MS),
    ),
  ]).catch(() => null);
  if (!blob || blob.size === 0 || blob.size > MAX_CACHE_BYTES) return false;
  const entry = videoCacheEntry(url);
  if (entry.snapshot.status === "ready") return true;
  entry.blob = blob;
  entry.partial = null;
  setVideoCacheSnapshot(url, {
    status: "ready",
    objectUrl: URL.createObjectURL(blob),
    progress: 1,
    retrying: false,
  });
  evictVideoCache(url);
  return true;
}

function preemptActiveVideoFetch() {
  videoFetchAbortReason = "preempt";
  videoFetchAbort?.abort();
}

function abortActiveVideoFetchAsStalled() {
  if (!videoFetchActive) return;
  videoFetchAbortReason = "stall";
  videoFetchAbort?.abort();
}

// Returning to the foreground after iOS suspended the page: if the
// in-flight download has made no progress for a while it is frozen —
// abort it so the retry/resume path takes over immediately instead of
// waiting for a throttled timer, and make sure the queue is pumping.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (
      videoFetchActive &&
      Date.now() - videoFetchLastProgressAt > VIDEO_FETCH_STALL_MS
    ) {
      abortActiveVideoFetchAsStalled();
    }
    pumpVideoFetchQueue();
  });
}

/**
 * Queue a background download. "normal" waits its turn (visible cards
 * on open, in canvas order); "front" jumps the queue but lets the
 * in-flight download finish (prefetching the next 连播 segment);
 * "now" is an explicit play press: front of the queue AND the
 * in-flight background download is aborted to give this file the
 * whole pipe (the aborted file re-queues right behind it, keeping
 * its partial bytes for a Range resume).
 */
function enqueueVideoFetch(
  url: string,
  priority: "normal" | "front" | "now" = "normal",
) {
  if (!url) return;
  const entry = videoCacheEntry(url);
  const { status } = entry.snapshot;
  if (status === "ready" || status === "direct" || status === "loading") {
    return;
  }
  if (status === "queued") {
    queueVideoFetch(url, priority);
    return;
  }
  if (status === "failed") {
    // Streaming is the fallback meanwhile; background-retry later.
    if (Date.now() - entry.failedAt < VIDEO_FETCH_FAILED_COOLDOWN_MS) return;
    queueVideoFetch(url, priority);
    return;
  }
  // idle: check the persistent on-device cache first (disk beats the
  // network queue); merge concurrent enqueue calls into one lookup,
  // remembering the strongest priority in case it misses.
  if (entry.hydrating) {
    if (
      priority === "now" ||
      (priority === "front" && entry.pendingPriority === "normal")
    ) {
      entry.pendingPriority = priority;
    }
    return;
  }
  entry.hydrating = true;
  entry.pendingPriority = priority;
  setVideoCacheSnapshot(url, { status: "queued", retrying: false });
  void hydrateVideoFromPersistentCache(url).then((hit) => {
    entry.hydrating = false;
    const pending = entry.pendingPriority ?? "normal";
    entry.pendingPriority = null;
    if (!hit && entry.snapshot.status !== "ready") {
      queueVideoFetch(url, pending);
    }
  });
}

function queueVideoFetch(url: string, priority: "normal" | "front" | "now") {
  const { status } = videoCacheEntry(url).snapshot;
  if (status === "ready" || status === "direct" || status === "loading") {
    return;
  }
  const queuedAt = videoFetchQueue.indexOf(url);
  if (queuedAt >= 0) {
    if (priority !== "normal" && queuedAt > 0) {
      videoFetchQueue.splice(queuedAt, 1);
      videoFetchQueue.unshift(url);
    }
  } else {
    if (priority !== "normal") videoFetchQueue.unshift(url);
    else videoFetchQueue.push(url);
  }
  setVideoCacheSnapshot(url, { status: "queued", retrying: false });
  if (
    priority === "now" &&
    videoFetchActiveUrl != null &&
    videoFetchActiveUrl !== url
  ) {
    preemptActiveVideoFetch();
  }
  pumpVideoFetchQueue();
}

function pumpVideoFetchQueue() {
  if (videoFetchActive) return;
  const url = videoFetchQueue.shift();
  if (!url) return;
  videoFetchActive = true;
  videoFetchActiveUrl = url;
  void loadVideoIntoCache(url).finally(() => {
    videoFetchActive = false;
    videoFetchActiveUrl = null;
    videoFetchAbort = null;
    videoFetchAbortReason = null;
    pumpVideoFetchQueue();
  });
}

/** Backoff sleep that a preempt (or the stall watchdog) can cut short. */
function sleepBeforeVideoRetry(ms: number): Promise<void> {
  const controller = new AbortController();
  videoFetchAbort = controller;
  videoFetchAbortReason = null;
  videoFetchLastProgressAt = Date.now();
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    controller.signal.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function finishVideoCacheLoad(url: string, blob: Blob) {
  const entry = videoCacheEntry(url);
  entry.partial = null;
  entry.blob = blob;
  setVideoCacheSnapshot(url, {
    status: "ready",
    objectUrl: URL.createObjectURL(blob),
    progress: 1,
    retrying: false,
  });
  void persistentVideoPut(persistentVideoKey(url), blob);
  evictVideoCache(url);
}

async function loadVideoIntoCache(url: string) {
  const entry = videoCacheEntry(url);
  setVideoCacheSnapshot(url, {
    status: "loading",
    retrying: false,
    progress:
      entry.partial && entry.partial.total > 0
        ? Math.min(1, entry.partial.received / entry.partial.total)
        : entry.snapshot.progress,
  });
  videoFetchLastProgressAt = Date.now();
  // Stall watchdog: a frozen attempt (dead network, suspended page)
  // must not block the whole queue behind it forever.
  const watchdog = window.setInterval(() => {
    if (Date.now() - videoFetchLastProgressAt > VIDEO_FETCH_STALL_MS) {
      abortActiveVideoFetchAsStalled();
    }
  }, 2_000);
  try {
    for (let attempt = 1; attempt <= VIDEO_FETCH_MAX_ATTEMPTS; attempt++) {
      const controller = new AbortController();
      videoFetchAbort = controller;
      videoFetchAbortReason = null;
      videoFetchLastProgressAt = Date.now();
      try {
        const partial = entry.partial;
        const res = await fetch(url, {
          signal: controller.signal,
          headers:
            partial && partial.received > 0
              ? { Range: `bytes=${partial.received}-` }
              : undefined,
        });
        if (res.status === 416 && partial) {
          if (partial.total > 0 && partial.received >= partial.total) {
            // We already hold the whole file.
            finishVideoCacheLoad(
              url,
              new Blob(partial.chunks as BlobPart[], {
                type: partial.contentType || "video/mp4",
              }),
            );
            return;
          }
          // Range not satisfiable and the partial is not the whole
          // file: drop it and retry from scratch.
          entry.partial = null;
          throw new Error("video fetch 416");
        }
        if (!res.ok || !res.body) throw new Error(`video fetch ${res.status}`);
        const resumed =
          res.status === 206 && partial != null && partial.received > 0;
        let total = 0;
        if (resumed && partial) {
          const rangeTotal = Number(
            res.headers.get("content-range")?.split("/")[1],
          );
          total =
            rangeTotal ||
            partial.total ||
            partial.received + (Number(res.headers.get("content-length")) || 0);
        } else {
          // Fresh download (or the server ignored Range and sent the
          // whole file): start over from byte 0.
          total = Number(res.headers.get("content-length")) || 0;
        }
        if (total > MAX_CACHE_BYTES) {
          // Too large to hold whole (long stitch exports): stream directly.
          await res.body.cancel().catch(() => {});
          entry.partial = null;
          setVideoCacheSnapshot(url, {
            status: "direct",
            progress: null,
            retrying: false,
          });
          return;
        }
        const chunks: Uint8Array[] =
          resumed && partial ? partial.chunks : [];
        let received = resumed && partial ? partial.received : 0;
        const contentType =
          res.headers.get("content-type") ||
          partial?.contentType ||
          "video/mp4";
        entry.partial = { chunks, received, total, contentType };
        const reader = res.body.getReader();
        let lastReported = total > 0 ? received / total : -1;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            received += value.byteLength;
            entry.partial.received = received;
            videoFetchLastProgressAt = Date.now();
            if (received > MAX_CACHE_BYTES) {
              await reader.cancel().catch(() => {});
              entry.partial = null;
              setVideoCacheSnapshot(url, {
                status: "direct",
                progress: null,
                retrying: false,
              });
              return;
            }
            if (total > 0) {
              const progress = Math.min(1, received / total);
              if (progress - lastReported >= 0.01) {
                lastReported = progress;
                setVideoCacheSnapshot(url, { progress });
              }
            }
          }
        }
        if (total > 0 && received < total) {
          // Truncated body: retry resumes from the bytes held.
          throw new Error("video fetch truncated");
        }
        finishVideoCacheLoad(
          url,
          new Blob(chunks as BlobPart[], { type: contentType }),
        );
        return;
      } catch {
        if (videoFetchAbortReason === "preempt") {
          // Preempted by a play press on another video: not a failure.
          // Re-queue right behind the wanted file (queue head), keeping
          // partial bytes so the restart resumes instead of restarting.
          if (!videoFetchQueue.includes(url)) {
            videoFetchQueue.splice(Math.min(1, videoFetchQueue.length), 0, url);
          }
          setVideoCacheSnapshot(url, { status: "queued", retrying: false });
          return;
        }
        if (attempt >= VIDEO_FETCH_MAX_ATTEMPTS) break;
        // Stall or network error: keep the partial bytes and retry
        // with a short backoff; progress stays where it was.
        setVideoCacheSnapshot(url, { status: "loading", retrying: true });
        await sleepBeforeVideoRetry(Math.min(4_000, 1_000 * attempt));
        if (videoFetchAbortReason === "preempt") {
          if (!videoFetchQueue.includes(url)) {
            videoFetchQueue.splice(Math.min(1, videoFetchQueue.length), 0, url);
          }
          setVideoCacheSnapshot(url, { status: "queued", retrying: false });
          return;
        }
      }
    }
    entry.failedAt = Date.now();
    setVideoCacheSnapshot(url, {
      status: "failed",
      progress: null,
      retrying: false,
    });
  } finally {
    window.clearInterval(watchdog);
  }
}

/** Keep at most MAX_CACHED_VIDEOS files in memory; never evict one a
 * mounted player is subscribed to. Evicted files stay in the
 * persistent cache and rehydrate from disk on next use. */
const MAX_CACHE_TOTAL_BYTES = 160 * 1024 * 1024;
function evictVideoCache(keepUrl: string) {
  const ready = [...videoCache.entries()]
    .filter(([, e]) => e.snapshot.status === "ready")
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  let count = ready.length;
  let bytes = ready.reduce((sum, [, e]) => sum + (e.blob?.size ?? 0), 0);
  for (const [url, entry] of ready) {
    if (count <= MAX_CACHED_VIDEOS && bytes <= MAX_CACHE_TOTAL_BYTES) break;
    if (url === keepUrl || entry.listeners.size > 0) continue;
    if (entry.snapshot.objectUrl) URL.revokeObjectURL(entry.snapshot.objectUrl);
    bytes -= entry.blob?.size ?? 0;
    count -= 1;
    entry.blob = null;
    videoCache.delete(url);
  }
}

/** Explicit retry from a player: ignore the failure cooldown. */
function retryVideoFetch(url: string) {
  const entry = videoCacheEntry(url);
  entry.failedAt = 0;
  if (entry.snapshot.status === "failed" || entry.snapshot.status === "idle") {
    queueVideoFetch(url, "now");
  } else {
    enqueueVideoFetch(url, "now");
  }
}

/** The local copy itself failed to decode: drop it so retry re-downloads. */
function dropCachedVideo(url: string) {
  const entry = videoCache.get(url);
  if (!entry) return;
  if (entry.snapshot.objectUrl) URL.revokeObjectURL(entry.snapshot.objectUrl);
  videoCache.delete(url);
}

/** Direct streaming (cache failed / file too large) gets the whole pipe:
 * abort any background download of a different file; it re-queues. */
function preemptBackgroundVideoFetch(exceptUrl: string) {
  if (videoFetchActiveUrl != null && videoFetchActiveUrl !== exceptUrl) {
    preemptActiveVideoFetch();
  }
}

/** Every mounted player, so starting one pauses the rest: a card and its
 * detail-panel copy never decode (or stream) at the same time. */
const mountedVideos = new Set<HTMLVideoElement>();
function pauseOtherVideos(except: HTMLVideoElement | null) {
  for (const video of mountedVideos) {
    if (video !== except && !video.paused) video.pause();
  }
}

function useCachedVideo(url: string): VideoCacheSnapshot {
  const [snapshot, setSnapshot] = useState<VideoCacheSnapshot>(
    () => videoCacheEntry(url).snapshot,
  );
  useEffect(() => {
    const entry = videoCacheEntry(url);
    setSnapshot(entry.snapshot);
    const listener = () => setSnapshot(entry.snapshot);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }, [url]);
  return snapshot;
}

/**
 * Prioritized video loading gate （防卡死视频缓存，仓库提交 805d97c 的规格，
 * 画布代码里此前缺失：每张卡片无条件 preload="metadata"，画布上所有视频
 * 同时抢加载，打开详情/点播放的那个反而最慢，且没有任何缓冲提示）。
 *
 * Rules: at most VIDEO_GATE_MAX_CONCURRENT background loads (card covers,
 * thumbnails) run at once; a "high" load (detail panel, version/stitch
 * preview — the video the user just opened) or an explicit play/retry
 * bypasses the queue immediately; while any video is actually playing,
 * background preloads pause so playback never competes with covers.
 * The gate decides WHEN a file's one shared download (see the cache
 * above) may start; a file already in the cache needs no slot at all.
 */
type VideoLoadPriority = "high" | "card" | "thumb";
const VIDEO_PRIORITY_RANK: Record<VideoLoadPriority, number> = {
  high: 3,
  card: 2,
  thumb: 1,
};
const VIDEO_GATE_MAX_CONCURRENT = 2;
let videoGateActiveLoads = 0;
let videoGatePlaybackHolds = 0;
let videoGateSeq = 0;
type VideoGateWaiter = {
  rank: number;
  seq: number;
  grant: () => void;
  granted: boolean;
  released: boolean;
  cancelled: boolean;
};
const videoGateQueue: VideoGateWaiter[] = [];

function pumpVideoGate() {
  videoGateQueue.sort((a, b) => b.rank - a.rank || a.seq - b.seq);
  for (;;) {
    const next = videoGateQueue[0];
    if (!next) return;
    if (
      next.rank < VIDEO_PRIORITY_RANK.high &&
      (videoGateActiveLoads >= VIDEO_GATE_MAX_CONCURRENT ||
        videoGatePlaybackHolds > 0)
    ) {
      return;
    }
    videoGateQueue.shift();
    next.granted = true;
    videoGateActiveLoads += 1;
    next.grant();
  }
}

type VideoLoadSlot = {
  /** User pressed play / retry: jump the queue and start now. */
  boost: () => void;
  /** Load finished (or gave up): free the slot for the next waiter. */
  release: () => void;
  /** Unmount / src changed before or during loading. */
  cancel: () => void;
};

function requestVideoLoadSlot(
  priority: VideoLoadPriority,
  grant: () => void,
): VideoLoadSlot {
  const waiter: VideoGateWaiter = {
    rank: VIDEO_PRIORITY_RANK[priority],
    seq: ++videoGateSeq,
    grant,
    granted: false,
    released: false,
    cancelled: false,
  };
  videoGateQueue.push(waiter);
  pumpVideoGate();
  const release = () => {
    if (waiter.granted && !waiter.released) {
      waiter.released = true;
      videoGateActiveLoads = Math.max(0, videoGateActiveLoads - 1);
      pumpVideoGate();
    }
  };
  return {
    boost: () => {
      if (waiter.granted || waiter.cancelled) return;
      const at = videoGateQueue.indexOf(waiter);
      if (at >= 0) videoGateQueue.splice(at, 1);
      waiter.granted = true;
      videoGateActiveLoads += 1;
      waiter.grant();
    },
    release,
    cancel: () => {
      waiter.cancelled = true;
      const at = videoGateQueue.indexOf(waiter);
      if (at >= 0) videoGateQueue.splice(at, 1);
      release();
    },
  };
}

/** While a video plays, background cover/thumbnail loads wait their turn. */
function holdVideoGateForPlayback(): () => void {
  videoGatePlaybackHolds += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    videoGatePlaybackHolds = Math.max(0, videoGatePlaybackHolds - 1);
    pumpVideoGate();
  };
}

type BufferedVideoPhase = "waiting" | "loading" | "ready" | "buffering" | "error";

function videoErrorText(video: HTMLVideoElement): string {
  const code = video.error?.code;
  if (code === 2) return "视频加载失败：网络中断或文件没传完，当前版还在";
  if (code === 3) return "视频加载失败：这段视频解码不了，格式可能不受支持";
  if (code === 4) return "视频加载失败：源文件不可用或格式不受支持";
  return "视频加载失败，当前版还在";
}

/**
 * Every video surface (card, detail panel, version preview/thumbnail,
 * stitch preview/thumbnail) goes through here so loading is never a
 * silent black box and no file is ever downloaded twice: card/high
 * surfaces start (or join) the file's one shared cache download through
 * the prioritized gate and then play from the local copy; thumbnails
 * never initiate a download — they use the local copy if one exists,
 * wait quietly while one is in flight, and only fall back to a native
 * metadata load when nobody has cached the file. Queued loads say
 * 排队加载中 with a play button that jumps the queue, active downloads
 * show 缓存中 with progress, mid-playback stalls show 缓冲中, and
 * failures name the reason with a 重试 button. Card covers keep their
 * native metadata frame visible while the download runs; detail /
 * version / seam previews wait for the local copy instead of
 * cold-streaming the same file a second time （直接播 escapes the wait).
 */
function BufferedVideo({
  src,
  priority,
  title,
  controls = false,
  muted = false,
  autoPlay = false,
  compact = false,
  className,
  wrapperClassName,
  ariaLabel,
  videoRef: externalVideoRef,
  onLoadedMetadata,
  onEnded,
}: {
  src: string;
  priority: VideoLoadPriority;
  title: string;
  controls?: boolean;
  muted?: boolean;
  autoPlay?: boolean;
  /** Thumbnail inside another button: icon-only overlay, no nested buttons. */
  compact?: boolean;
  className?: string;
  wrapperClassName?: string;
  ariaLabel?: string;
  videoRef?: { current: HTMLVideoElement | null };
  onLoadedMetadata?: (e: { currentTarget: HTMLVideoElement }) => void;
  onEnded?: () => void;
}) {
  const cache = useCachedVideo(src);
  const [phase, setPhase] = useState<BufferedVideoPhase>("waiting");
  const [granted, setGranted] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [verySlow, setVerySlow] = useState(false);
  const [playRequested, setPlayRequested] = useState(autoPlay);
  const [retryNonce, setRetryNonce] = useState(0);
  /** 不等缓存直接播： stream this surface now; the shared download keeps
   * going and playback swaps onto the local copy when it lands. */
  const [streamOverride, setStreamOverride] = useState(false);
  // High priority (the video the user just opened) loads at once; card
  // covers and thumbnails wait until they near the viewport.
  const [nearViewport, setNearViewport] = useState(priority === "high");
  const wrapperRef = useRef<HTMLElement | null>(null);
  const innerVideoRef = useRef<HTMLVideoElement | null>(null);
  const slotRef = useRef<VideoLoadSlot | null>(null);
  const holdReleaseRef = useRef<(() => void) | null>(null);
  const boostOnRequestRef = useRef(false);
  const phaseRef = useRef<BufferedVideoPhase>("waiting");
  const playbackRef = useRef({ time: 0, playing: false });
  const prevSrcRef = useRef(src);
  const prevPlayableRef = useRef<string | null>(null);
  const setPhaseBoth = useCallback((next: BufferedVideoPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const isThumb = priority === "thumb";
  const cacheReady = cache.status === "ready" && cache.objectUrl != null;
  const waitingForCache =
    !isThumb &&
    !streamOverride &&
    (cache.status === "idle" ||
      cache.status === "queued" ||
      cache.status === "loading");
  /** What this surface may actually play right now; null = still waiting
   * for the shared local copy (never cold-stream a duplicate). */
  const playableSrc = cacheReady
    ? cache.objectUrl
    : waitingForCache
      ? null
      : isThumb && (cache.status === "queued" || cache.status === "loading")
        ? null
        : src;
  // Card covers show the native metadata frame while the shared
  // download runs (controls stay hidden until the local copy lands, so
  // a play press goes through requestPlay's hold instead of streaming
  // against the download).
  const videoSrc =
    playableSrc ?? (priority === "card" && granted ? src : null);
  const progressPct =
    cache.progress != null ? Math.round(cache.progress * 100) : null;
  const cacheStatusText =
    cache.status === "queued"
      ? "排队缓存中"
      : progressPct != null
        ? `缓存中 ${progressPct}%`
        : "缓存中…";

  useEffect(() => {
    if (nearViewport) return;
    const el = wrapperRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [nearViewport]);

  useEffect(() => {
    if (!nearViewport) return;
    // Already local: no gate slot, no queue — this is the whole point.
    if (videoCache.get(src)?.snapshot.status === "ready") {
      setGranted(true);
      return;
    }
    setPhaseBoth("waiting");
    const slot = requestVideoLoadSlot(priority, () => {
      setGranted(true);
      // Starting the shared download is what the slot grants; a second
      // surface of the same file joins the same download, never a copy.
      if (priority !== "thumb") {
        enqueueVideoFetch(src, priority === "high" ? "now" : "normal");
      }
      if (phaseRef.current === "waiting") setPhaseBoth("loading");
    });
    slotRef.current = slot;
    if (boostOnRequestRef.current) {
      boostOnRequestRef.current = false;
      slot.boost();
    }
    return () => {
      slot.cancel();
      if (slotRef.current === slot) slotRef.current = null;
      setGranted(false);
    };
  }, [src, retryNonce, nearViewport, priority, setPhaseBoth]);

  // The local copy landed (possibly downloaded for another surface):
  // free the gate slot and show immediately, queue or not.
  useEffect(() => {
    if (!cacheReady) return;
    slotRef.current?.release();
    setGranted(true);
  }, [cacheReady]);

  // A hung load must not block the queue forever: free its slot after a
  // generous wait (the 缓冲中 overlay stays until data really arrives).
  useEffect(() => {
    if (!granted) return;
    const timer = window.setTimeout(() => slotRef.current?.release(), 25000);
    return () => window.clearTimeout(timer);
  }, [granted, retryNonce]);

  const waiting =
    (!granted && !cacheReady) || waitingForCache || phase === "buffering";
  useEffect(() => {
    if (!waiting) {
      setSlow(false);
      setVerySlow(false);
      return;
    }
    const slowTimer = window.setTimeout(() => setSlow(true), 8000);
    const verySlowTimer = window.setTimeout(() => setVerySlow(true), 30000);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(verySlowTimer);
    };
  }, [waiting, retryNonce]);

  useEffect(
    () => () => {
      holdReleaseRef.current?.();
      holdReleaseRef.current = null;
      if (innerVideoRef.current) mountedVideos.delete(innerVideoRef.current);
    },
    [],
  );

  // A different file under the same player (version restored in place):
  // reset intent; position restore below only applies to the
  // direct→local swap of the SAME file.
  useEffect(() => {
    if (prevSrcRef.current !== src) {
      prevSrcRef.current = src;
      playbackRef.current = { time: 0, playing: false };
      prevPlayableRef.current = null;
      setStreamOverride(false);
      setPlayRequested(autoPlay);
      setErrorText(null);
    }
  }, [src, autoPlay]);

  // Direct→local swap （直接播 while the download finished, or a
  // thumbnail's metadata load replaced by the local copy): keep the
  // position and playing intent across the src change.
  useEffect(() => {
    const prev = prevPlayableRef.current;
    prevPlayableRef.current = playableSrc;
    if (!prev || !playableSrc || prev === playableSrc) return;
    const video = innerVideoRef.current;
    const saved = { ...playbackRef.current };
    if (!video || saved.time <= 0.05) return;
    const restore = () => {
      video.currentTime = saved.time;
      if (saved.playing) void video.play().catch(() => undefined);
    };
    video.addEventListener("loadedmetadata", restore, { once: true });
    return () => video.removeEventListener("loadedmetadata", restore);
  }, [playableSrc]);

  const acquirePlaybackHold = () => {
    if (!holdReleaseRef.current) {
      holdReleaseRef.current = holdVideoGateForPlayback();
    }
  };
  const releasePlaybackHold = () => {
    holdReleaseRef.current?.();
    holdReleaseRef.current = null;
  };

  const requestPlay = () => {
    setPlayRequested(true);
    slotRef.current?.boost();
    // Explicit play: front of the download queue, preempting whatever
    // background download is in flight — never stream in parallel with
    // the download of this same file.
    if (!isThumb) enqueueVideoFetch(src, "now");
    const video = innerVideoRef.current;
    if (video && playableSrc && video.readyState >= 2) {
      pauseOtherVideos(video);
      void video.play().catch(() => undefined);
    }
  };

  const cancelWaiting = () => setPlayRequested(false);

  const streamNow = () => {
    setStreamOverride(true);
    setPlayRequested(true);
  };

  const retry = () => {
    releasePlaybackHold();
    setErrorText(null);
    setSlow(false);
    setVerySlow(false);
    setStreamOverride(false);
    setGranted(false);
    if (controls) setPlayRequested(true);
    if (cacheReady) {
      // The local copy itself would not decode: drop and re-download.
      dropCachedVideo(src);
      retryVideoFetch(src);
    } else if (cache.status === "failed" || cache.status === "idle") {
      retryVideoFetch(src);
    } else if (!isThumb) {
      enqueueVideoFetch(src, "now");
    }
    boostOnRequestRef.current = true;
    setRetryNonce((n) => n + 1);
  };

  const Wrapper = compact ? "span" : "div";
  const showError = phase === "error";
  const showQueueOverlay = !compact && !showError && !granted && !cacheReady;
  const showCacheOverlay =
    !compact && !showError && granted && waitingForCache && priority !== "card";
  const showBufferingOverlay =
    !compact && !showError && phase === "buffering" && playableSrc != null;
  const showCacheBadge =
    !compact && granted && waitingForCache && priority === "card";
  const playButton = controls && (
    <button
      type="button"
      aria-label={`播放「${title}」`}
      onClick={(e) => {
        e.stopPropagation();
        requestPlay();
      }}
      className="pointer-events-auto flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white"
    >
      <Play size={22} />
    </button>
  );
  const waitActions = (
    <span className="pointer-events-auto flex items-center gap-2">
      <button
        type="button"
        aria-label={`不等「${title}」缓存，直接播放`}
        title="不等缓存了，直接播；缓存会在后台继续，好了自动切到本地"
        onClick={(e) => {
          e.stopPropagation();
          streamNow();
        }}
        style={{ minHeight: 32 }}
        className="rounded-full bg-white/15 px-4 py-1 text-xs font-semibold text-white"
      >
        直接播
      </button>
      <button
        type="button"
        aria-label={`取消等待「${title}」缓存好自动播放`}
        onClick={(e) => {
          e.stopPropagation();
          cancelWaiting();
        }}
        style={{ minHeight: 32 }}
        className="rounded-full px-3 py-1 text-xs font-medium text-white/80"
      >
        取消
      </button>
    </span>
  );
  return (
    <Wrapper
      ref={(el: HTMLElement | null) => {
        wrapperRef.current = el;
      }}
      className={`relative block ${wrapperClassName ?? ""}`}
    >
      {granted && videoSrc ? (
        <video
          key={`${src}:${retryNonce}`}
          ref={(el: HTMLVideoElement | null) => {
            if (innerVideoRef.current && innerVideoRef.current !== el) {
              mountedVideos.delete(innerVideoRef.current);
            }
            innerVideoRef.current = el;
            if (el) mountedVideos.add(el);
            if (externalVideoRef) externalVideoRef.current = el;
          }}
          src={videoSrc}
          controls={controls && playableSrc != null}
          muted={muted}
          playsInline
          preload={
            playableSrc != null && (priority === "high" || playRequested)
              ? "auto"
              : "metadata"
          }
          className={className}
          aria-label={compact ? undefined : ariaLabel}
          aria-hidden={compact || undefined}
          onLoadedMetadata={(e) => {
            onLoadedMetadata?.(e);
            if (priority !== "high") {
              // Cover frame + duration are in; free the slot. Pressing
              // play re-enters 缓冲中 via onWaiting until it can play.
              slotRef.current?.release();
              if (phaseRef.current === "loading" && !playRequested) {
                setPhaseBoth("ready");
              }
            }
          }}
          onCanPlay={(e) => {
            slotRef.current?.release();
            if (
              phaseRef.current === "loading" ||
              phaseRef.current === "buffering"
            ) {
              setPhaseBoth("ready");
            }
            if (playRequested && playableSrc != null && e.currentTarget.paused) {
              pauseOtherVideos(e.currentTarget);
              void e.currentTarget.play().catch(() => undefined);
            }
          }}
          onPlay={(e) => {
            if (playableSrc == null) {
              // Cover frame only: hold for the local copy instead of
              // streaming against its download.
              e.currentTarget.pause();
              requestPlay();
              return;
            }
            pauseOtherVideos(e.currentTarget);
            slotRef.current?.boost();
            acquirePlaybackHold();
            playbackRef.current.playing = true;
            if (!cacheReady && playableSrc === src) {
              // Direct streaming fallback gets the whole pipe.
              preemptBackgroundVideoFetch(src);
            }
            if (e.currentTarget.readyState < 3) setPhaseBoth("buffering");
          }}
          onPlaying={() => {
            acquirePlaybackHold();
            playbackRef.current.playing = true;
            setPhaseBoth("ready");
          }}
          onTimeUpdate={(e) => {
            playbackRef.current.time = e.currentTarget.currentTime;
          }}
          onWaiting={() => {
            if (playRequested || !innerVideoRef.current?.paused) {
              setPhaseBoth("buffering");
            }
          }}
          onStalled={() => {
            if (phaseRef.current === "loading" || phaseRef.current === "buffering") {
              setSlow(true);
            }
          }}
          onSeeking={(e) => {
            if (e.currentTarget.readyState < 3) setPhaseBoth("buffering");
          }}
          onSeeked={(e) => {
            if (
              e.currentTarget.readyState >= 3 &&
              phaseRef.current === "buffering"
            ) {
              setPhaseBoth("ready");
            }
          }}
          onPause={(e) => {
            releasePlaybackHold();
            // A pause from the direct→local src swap (readyState drops
            // while reloading) is not the user cancelling.
            if (e.currentTarget.readyState >= 2) {
              playbackRef.current.playing = false;
              if (!waitingForCache) setPlayRequested(false);
            }
            if (phaseRef.current === "buffering") setPhaseBoth("ready");
          }}
          onEnded={() => {
            releasePlaybackHold();
            playbackRef.current.playing = false;
            setPlayRequested(false);
            setPhaseBoth("ready");
            onEnded?.();
          }}
          onError={(e) => {
            // Cover-frame metadata failing must not kill the shared
            // download still in flight behind it.
            if (playableSrc == null) return;
            releasePlaybackHold();
            slotRef.current?.release();
            setErrorText(videoErrorText(e.currentTarget));
            setPhaseBoth("error");
          }}
        />
      ) : (
        <span className="absolute inset-0 block bg-black/85" aria-hidden />
      )}
      {showCacheBadge && (
        <span className="absolute left-2 top-2 z-10 flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-full bg-black/60 py-1 pl-2.5 pr-1 text-[11px] font-medium text-white backdrop-blur-sm">
          <span className="generating-dot h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cyan)]" />
          <span role="status" className="truncate">
            {cacheStatusText}
            {cache.retrying ? " · 重试中" : ""}
            {playRequested ? "，好了自动播" : ""}
          </span>
          {playRequested && (
            <>
              <button
                type="button"
                aria-label={`不等「${title}」缓存，直接播放`}
                title="不等缓存了，直接播；缓存会在后台继续，好了自动切到本地"
                onClick={(e) => {
                  e.stopPropagation();
                  streamNow();
                }}
                style={{ minHeight: 24 }}
                className="shrink-0 rounded-full bg-white/20 px-2 py-0.5 text-[11px] font-medium text-white"
              >
                直接播
              </button>
              <button
                type="button"
                aria-label={`取消等待「${title}」缓存好自动播放`}
                onClick={(e) => {
                  e.stopPropagation();
                  cancelWaiting();
                }}
                style={{ minHeight: 24 }}
                className="shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium text-white/80"
              >
                取消
              </button>
            </>
          )}
        </span>
      )}
      {showCacheBadge && controls && !playRequested && (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
          {playButton}
        </span>
      )}
      {(showQueueOverlay || showCacheOverlay || showBufferingOverlay || showError) &&
        (compact ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 flex items-center justify-center text-white/70"
          >
            {showError ? (
              <AlertTriangle size={16} className="text-[var(--amber)]" />
            ) : showQueueOverlay ? (
              <Film size={16} className="text-white/50" />
            ) : (
              <Loader2 size={16} className="animate-spin" />
            )}
          </span>
        ) : (
          <span className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
            {showError ? (
              <>
                <AlertTriangle size={20} className="text-[var(--amber)]" />
                <span role="alert" className="text-xs leading-relaxed text-white/90">
                  {errorText ?? "视频加载失败，当前版还在"}
                </span>
                <button
                  type="button"
                  aria-label={`重新加载「${title}」视频`}
                  onClick={(e) => {
                    e.stopPropagation();
                    retry();
                  }}
                  style={{ minHeight: 32 }}
                  className="pointer-events-auto rounded-full bg-white/15 px-4 py-1 text-xs font-semibold text-white"
                >
                  重试
                </button>
              </>
            ) : showQueueOverlay ? (
              <>
                {playButton}
                <span
                  role="status"
                  className="flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white/90"
                >
                  <Loader2 size={12} className="animate-spin" />
                  {slow ? "排队加载中，前面还有视频在加载" : "排队加载中"}
                </span>
              </>
            ) : showCacheOverlay ? (
              <>
                {!playRequested && playButton}
                <span
                  role="status"
                  className="flex items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 text-xs font-medium text-white"
                >
                  <Loader2 size={16} className="animate-spin" />
                  {cacheStatusText}
                  {cache.retrying ? " · 重试中" : ""}
                  {playRequested
                    ? "，好了自动播"
                    : slow
                      ? "，加载较慢，稍等一下"
                      : ""}
                </span>
                {playRequested && waitActions}
                {verySlow && !playRequested && (
                  <button
                    type="button"
                    aria-label={`重新加载「${title}」视频`}
                    onClick={(e) => {
                      e.stopPropagation();
                      retry();
                    }}
                    style={{ minHeight: 32 }}
                    className="pointer-events-auto rounded-full bg-white/15 px-4 py-1 text-xs font-semibold text-white"
                  >
                    加载很久了，点重试重新加载
                  </button>
                )}
              </>
            ) : (
              <>
                <span
                  role="status"
                  className="flex items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 text-xs font-medium text-white"
                >
                  <Loader2 size={16} className="animate-spin" />
                  {slow ? "缓冲中…加载较慢，稍等一下" : "缓冲中…"}
                </span>
                {verySlow && (
                  <button
                    type="button"
                    aria-label={`重新加载「${title}」视频`}
                    onClick={(e) => {
                      e.stopPropagation();
                      retry();
                    }}
                    style={{ minHeight: 32 }}
                    className="pointer-events-auto rounded-full bg-white/15 px-4 py-1 text-xs font-semibold text-white"
                  >
                    加载很久了，点重试重新加载
                  </button>
                )}
              </>
            )}
          </span>
        ))}
      {compact && !videoSrc && !showQueueOverlay && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 flex items-center justify-center text-white/70"
        >
          <Loader2 size={16} className="animate-spin" />
        </span>
      )}
    </Wrapper>
  );
}

function FrameButtons({
  node,
  getCurrentTime,
  onNotice,
  onExtracted,
  variant,
}: {
  node: CanvasNode;
  getCurrentTime: () => number;
  onNotice: NoticeFn;
  onExtracted?: (id: number) => void;
  variant: "card" | "panel";
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<FrameKind | null>(null);

  const extract = async (kind: FrameKind) => {
    if (!node.mediaUrl || busy) return;
    setBusy(kind);
    try {
      const timeSec =
        kind === "first" ? 0.05 : kind === "last" ? Number.POSITIVE_INFINITY : getCurrentTime();
      const frame = await captureFrameAt(node.mediaUrl, timeSec);
      const result = await api.extractFrame({
        nodeId: node.id,
        frameKind: kind,
        atSec: frame.atSec,
        width: frame.width,
        height: frame.height,
        dataBase64: frame.dataBase64,
        mimeType: "image/jpeg",
      });
      queryClient.invalidateQueries();
      const label = kind === "first" ? "首帧" : kind === "last" ? "尾帧" : "当前帧";
      const versionText =
        node.versionCount > 1 && node.currentVersionNumber != null
          ? `当前第${node.currentVersionNumber}版，`
          : "";
      onNotice(
        result.linkedToTitle
          ? `已取${label}（${versionText}第 ${frame.atSec.toFixed(1)} 秒），并连到「${result.linkedToTitle}」作首帧`
          : kind === "last"
            ? `已取尾帧（${versionText}第 ${frame.atSec.toFixed(1)} 秒），放在视频右边；新建下一段时会自动连过去作首帧`
            : `已取${label}（${versionText}第 ${frame.atSec.toFixed(1)} 秒），放在视频右边`,
      );
      onExtracted?.(result.id);
    } catch (e) {
      onNotice(e instanceof Error ? e.message : "取帧失败，再试一次");
    } finally {
      setBusy(null);
    }
  };

  const buttons: { kind: FrameKind; label: string }[] = [
    { kind: "first", label: "取首帧" },
    { kind: "current", label: "取当前帧" },
    { kind: "last", label: "取尾帧" },
  ];
  return (
    <div className={variant === "card" ? "flex gap-1.5" : "flex gap-2"}>
      {buttons.map(({ kind, label }) => (
        <button
          key={kind}
          type="button"
          disabled={busy != null}
          aria-label={variant === "card" ? `${label}（${node.title || "视频段"}）` : label}
          onClick={(e) => {
            e.stopPropagation();
            void extract(kind);
          }}
          style={variant === "card" ? { minHeight: 30 } : undefined}
          className={
            variant === "card"
              ? "flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--dim)] hover:border-[var(--cyan)] hover:text-[var(--cyan)] disabled:opacity-60"
              : "flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--cyan)] px-3 py-2.5 text-sm font-semibold text-[var(--cyan)] disabled:opacity-60"
          }
        >
          {busy === kind ? (
            <Loader2 size={variant === "card" ? 12 : 15} className="animate-spin" />
          ) : (
            <Camera size={variant === "card" ? 12 : 15} />
          )}
          {busy === kind ? "取帧中…" : label}
        </button>
      ))}
    </div>
  );
}

/**
 * 「以此图新建图片节点」on a reference node: one click creates a fresh image
 * node beside it with this reference auto-linked in (carrying its lock
 * role), then selects the new node so the user can write the prompt and
 * run 图生图. The reference itself is never overwritten — unlike uploading
 * onto it, which replaces its picture.
 */
function DeriveImageButton({
  node,
  variant,
  onNotice,
  onCreated,
  beforeCreate,
}: {
  node: CanvasNode;
  variant: "card" | "panel";
  onNotice: NoticeFn;
  onCreated?: (id: number) => void;
  beforeCreate?: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const hasImage = !!node.mediaUrl && !!node.contentType?.startsWith("image/");

  const run = async () => {
    if (!hasImage || busy) return;
    setBusy(true);
    try {
      await beforeCreate?.();
      const r = await api.createImageFromReference({ nodeId: node.id });
      queryClient.invalidateQueries();
      onNotice(
        `已建好新图片节点并连上「${r.sourceTitle}」（${r.role}），写好提示词后点「图生图（带参考图）」`,
      );
      onCreated?.(r.id);
    } catch (e) {
      onNotice(e instanceof Error ? e.message : "创建新图片节点失败，再试一次");
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      disabled={!hasImage || busy}
      aria-label={
        variant === "card" ? `以此图新建图片节点（${node.title || "参考图"}）` : undefined
      }
      title={hasImage ? undefined : "先上传图片，才能以此图新建图片节点"}
      onClick={(e) => {
        e.stopPropagation();
        void run();
      }}
      style={variant === "card" ? { minHeight: 30 } : undefined}
      className={
        variant === "card"
          ? "flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--amber)] bg-[var(--surface-2)] px-2 py-1 text-[11px] font-semibold text-[var(--amber)] disabled:opacity-60"
          : "flex w-full items-center justify-center gap-2 rounded-full bg-[var(--amber)] px-4 py-3 text-sm font-semibold text-[#241a08] disabled:opacity-60"
      }
    >
      {busy ? (
        <Loader2 size={variant === "card" ? 12 : 16} className="animate-spin" />
      ) : (
        <ImagePlus size={variant === "card" ? 12 : 16} />
      )}
      {busy ? "正在建新图片节点…" : "以此图新建图片节点"}
    </button>
  );
}

/**
 * 「转为参考图」on an image node that already has a picture: converts it in
 * place into a reference node (same picture, position, and links), so it
 * gains the lock-role selector and can feed later 图生图 / video segments
 * as e.g. 锁脸. Only offered once there is a picture to lock from. Always
 * behind a confirmation dialog (card and panel alike) so a stray tap
 * cannot flip a generated node into a reference; cancelling changes
 * nothing at all (the panel draft is not even flushed). The dialog is
 * portaled to the space root so the card variant escapes the scaled
 * canvas (a <body> portal renders but reads as clipped: body collapses
 * around the fixed app root).
 */
function ConvertToReferenceButton({
  node,
  variant,
  onNotice,
  beforeConvert,
}: {
  node: CanvasNode;
  variant: "card" | "panel";
  onNotice: NoticeFn;
  beforeConvert?: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const hasImage = !!node.mediaUrl && !!node.contentType?.startsWith("image/");
  const generating = node.status === "generating";
  const disabled = !hasImage || generating || busy;

  const run = async () => {
    if (disabled) return;
    setBusy(true);
    try {
      await beforeConvert?.();
      const r = await api.convertImageToReference({ nodeId: node.id });
      queryClient.invalidateQueries();
      setConfirming(false);
      onNotice(
        `「${r.title}」已转为参考图（先按「${r.role}」），点开它选锁定职责：锁脸、锁服装、锁背景…${
          node.versionCount > 1 && node.currentVersionNumber != null
            ? `版本历史保留，当前是第${node.currentVersionNumber}版，恢复其它版会改变它喂给下游的画面。`
            : ""
        }转错了可以点它卡片或面板里的「转回图片节点」恢复`,
      );
    } catch (e) {
      onNotice(e instanceof Error ? e.message : "转为参考图失败，再试一次");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        aria-label={
          variant === "card" ? `转为参考图（${node.title || "图片"}）` : undefined
        }
        title={
          generating
            ? "还在生成中，等它好了再转为参考图"
            : hasImage
              ? undefined
              : "先生成一张图，才能转为参考图"
        }
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) setConfirming(true);
        }}
        style={variant === "card" ? { minHeight: 30 } : undefined}
        className={
          variant === "card"
            ? "flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--amber)] bg-[var(--surface-2)] px-2 py-1 text-[11px] font-semibold text-[var(--amber)] disabled:opacity-60"
            : "flex w-full items-center justify-center gap-2 rounded-full border border-[var(--amber)] px-4 py-3 text-sm font-semibold text-[var(--amber)] disabled:opacity-60"
        }
      >
        {busy ? (
          <Loader2 size={variant === "card" ? 12 : 16} className="animate-spin" />
        ) : (
          <Layers size={variant === "card" ? 12 : 16} />
        )}
        {busy ? "正在转为参考图…" : "转为参考图"}
      </button>
      {confirming &&
        createPortal(
          <div
            className="fixed inset-0 z-[80] flex items-end justify-center bg-black/40 text-[var(--text)] sm:items-center sm:p-6"
            role="presentation"
            onClick={() => {
              if (!busy) setConfirming(false);
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <section
              role="alertdialog"
              aria-modal="true"
              aria-label="确认转为参考图"
              className="w-full max-w-md rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
              onClick={(e) => e.stopPropagation()}
            >
              <p className="flex items-center gap-2 text-base font-semibold text-[var(--amber)]">
                <Layers size={18} className="shrink-0" />
                把「{node.title || "这张图"}」转为参考图？
              </p>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                它会原地变成参考图节点，用来给后面的图片/视频锁定脸、服装或背景；
                文生图、图生图按钮和模型选择会消失，不能再在这里生成。
                当前图、版本历史、正文、位置和已有连线都保留，选的模型也记着。
              </p>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                误触不用怕：转过去之后，点它卡片或面板里的「转回图片节点」
                就能原样变回来，生成按钮和模型选择都会恢复。
              </p>
              <div className="mt-4 space-y-2 pb-safe">
                <button
                  type="button"
                  autoFocus
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                  className="w-full rounded-full border border-[var(--border)] px-4 py-3 text-sm font-semibold disabled:opacity-60"
                >
                  取消，不转
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run()}
                  className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--amber)] px-4 py-3 text-sm font-semibold text-[#241a08] disabled:opacity-60"
                >
                  {busy ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <Layers size={16} />
                  )}
                  {busy ? "正在转为参考图…" : "确认转为参考图"}
                </button>
              </div>
            </section>
          </div>,
          document.querySelector("[data-hatch-space-root]") ?? document.body,
        )}
    </>
  );
}

/**
 * 「转回图片节点」on a reference node: the undo for an accidental
 * 转为参考图 (and equally valid for a plain uploaded reference). Converts
 * in place back to an image node — picture, version history, text,
 * position and links kept, lock role cleared, 文生图/图生图 and the model
 * selector restored (with the preset kept from before the conversion).
 */
function ConvertBackToImageButton({
  node,
  variant,
  onNotice,
  beforeConvert,
}: {
  node: CanvasNode;
  variant: "card" | "panel";
  onNotice: NoticeFn;
  beforeConvert?: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const hasImage = !!node.mediaUrl && !!node.contentType?.startsWith("image/");
  const generating = node.status === "generating";
  const disabled = !hasImage || generating || busy;

  const run = async () => {
    if (disabled) return;
    setBusy(true);
    try {
      await beforeConvert?.();
      const r = await api.convertReferenceToImage({ nodeId: node.id });
      queryClient.invalidateQueries();
      onNotice(
        `「${r.title}」已转回图片节点：当前图、版本历史、正文和连线都保留，锁定职责已清除，文生图/图生图按钮恢复${
          r.imageModelPresetId != null
            ? "，模型恢复为转为参考图之前选的预设"
            : "，当前用自带模型（可在面板里切换预设）"
        }`,
      );
    } catch (e) {
      onNotice(e instanceof Error ? e.message : "转回图片节点失败，再试一次");
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={
        variant === "card"
          ? `转回图片节点（${node.title || "参考图"}）`
          : undefined
      }
      title={
        generating
          ? "还在生成中，等它好了再转回图片节点"
          : hasImage
            ? "原地变回可生成的图片节点，图、版本和连线保留，锁定职责清除"
            : "先上传图片，才能转回图片节点"
      }
      onClick={(e) => {
        e.stopPropagation();
        void run();
      }}
      style={variant === "card" ? { minHeight: 30 } : undefined}
      className={
        variant === "card"
          ? "flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-2 py-1 text-[11px] font-semibold text-[var(--dim)] disabled:opacity-60"
          : "flex w-full items-center justify-center gap-2 rounded-full border border-[var(--border)] px-4 py-3 text-sm font-semibold text-[var(--text)] disabled:opacity-60"
      }
    >
      {busy ? (
        <Loader2 size={variant === "card" ? 12 : 16} className="animate-spin" />
      ) : (
        <ImageIcon size={variant === "card" ? 12 : 16} />
      )}
      {busy ? "正在转回图片节点…" : "转回图片节点"}
    </button>
  );
}

/**
 * 「断开连线」for one edge, wherever it is listed (reference order list,
 * 提示词/上一段 rows, generic incoming/outgoing lists). Goes through the
 * existing soft delete: 10-second undo toast + 回收站， and the target's
 * 图N numbering renumbers tightly on the server.
 */
function DisconnectEdgeButton({
  edge,
  ariaLabel,
  onNotice,
  onDisconnected,
}: {
  edge: CanvasEdge;
  ariaLabel: string;
  onNotice: NoticeFn;
  onDisconnected?: () => void;
}) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.deleteEdge({ id: edge.id }),
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      onDisconnected?.();
      onNotice(r.message, { trashId: r.trashId });
    },
    onError: (e) => onNotice(e instanceof Error ? e.message : "断开连线失败，再试一次"),
  });
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      title="断开这条连线（可撤销，进回收站）"
      disabled={remove.isPending}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[var(--accent)] disabled:opacity-50"
      onClick={(e) => {
        e.stopPropagation();
        remove.mutate();
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {remove.isPending ? (
        <Loader2 size={15} className="animate-spin" />
      ) : (
        <Unlink size={15} />
      )}
    </button>
  );
}

export function App() {
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
  return (
    <ImageLightboxContext.Provider value={setLightbox}>
      <CanvasApp />
      {lightbox && (
        <ImageLightbox
          key={lightbox.src}
          image={lightbox}
          onClose={() => setLightbox(null)}
        />
      )}
    </ImageLightboxContext.Provider>
  );
}

function CanvasApp() {
  const queryClient = useQueryClient();
  const openImageLightbox = useOpenImageLightbox();
  const [viewport, setViewport] = useState<Viewport>({ x: 40, y: 40, k: 0.8 });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<number | null>(null);
  const [connectFrom, setConnectFrom] = useState<number | null>(null);
  const [overrides, setOverrides] = useState<Record<number, Override>>({});
  const [notice, setNotice] = useState("");
  const [dismissedEmptyIds, setDismissedEmptyIds] = useState<ReadonlySet<number>>(new Set());
  const [managerOpen, setManagerOpen] = useState(false);
  const [modelManagerTab, setModelManagerTab] = useState<ModelPresetKind | null>(null);
  const [groupManagerOpen, setGroupManagerOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  // Node search panel (expandable from the top bar so phones keep a
  // usable bar) and the locate highlight flash on the found card.
  const [searchOpen, setSearchOpen] = useState(false);
  const [highlight, setHighlight] = useState<{ id: number; nonce: number } | null>(null);
  const highlightTimer = useRef<number | undefined>(undefined);
  // Minimap collapsed state is remembered; first visit defaults to
  // collapsed on phones (small screen, cards first), open on desktop.
  const [minimapCollapsed, setMinimapCollapsed] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem("minimap-collapsed-v1");
      if (saved != null) return saved === "1";
    } catch {
      // Remembering is best-effort; fall through to the width default.
    }
    return typeof window !== "undefined" && window.innerWidth < 640;
  });
  const toggleMinimap = useCallback(() => {
    setMinimapCollapsed((prev) => {
      try {
        localStorage.setItem("minimap-collapsed-v1", prev ? "0" : "1");
      } catch {
        // Best-effort.
      }
      return !prev;
    });
  }, []);
  // Left zoom controls auto-hide: shown on open and whenever summoned
  // by double-tapping blank canvas (see handlePointerUp), then slide
  // away after a few idle seconds. Hovering, keyboard focus, or
  // tapping the controls themselves keeps them up; the countdown
  // restarts from the last interaction.
  const [zoomControlsVisible, setZoomControlsVisible] = useState(true);
  const zoomHideTimer = useRef<number | undefined>(undefined);
  const zoomControlsHovered = useRef(false);
  const zoomControlsFocused = useRef(false);
  const lastBlankTap = useRef({ at: 0, x: 0, y: 0 });
  const scheduleZoomControlsHide = useCallback((delayMs = 3500) => {
    window.clearTimeout(zoomHideTimer.current);
    zoomHideTimer.current = window.setTimeout(() => {
      if (zoomControlsHovered.current || zoomControlsFocused.current) {
        scheduleZoomControlsHide(1000);
        return;
      }
      setZoomControlsVisible(false);
    }, delayMs);
  }, []);
  const showZoomControls = useCallback(() => {
    setZoomControlsVisible(true);
    scheduleZoomControlsHide();
  }, [scheduleZoomControlsHide]);
  useEffect(() => {
    scheduleZoomControlsHide();
    return () => window.clearTimeout(zoomHideTimer.current);
  }, [scheduleZoomControlsHide]);
  // Canvas pixel size, for the minimap's viewport rectangle.
  const [containerSize, setContainerSize] = useState({ w: 0, h: 0 });
  // 删除撤销提示栈： each deletion gets its own toast + 撤销 button for
  // 10 seconds; consecutive deletions stack instead of overwriting.
  const [undoToasts, setUndoToasts] = useState<UndoToast[]>([]);
  const undoToastSeq = useRef(0);
  const undoToastTimers = useRef(new Map<number, number>());
  // Per-node 文生图 / 图生图 mode for spinner + badge semantics (see
  // ImageGenState). Lives here so the card and the detail panel agree,
  // and survives closing the panel mid-generation.
  const [imageGenModes, setImageGenModes] =
    useState<Record<number, ImageGenState>>(loadImageGenModes);
  const setImageGenMode = useCallback(
    (nodeId: number, mode: ImageGenMode | null, phase: "starting" | "running" = "starting") => {
      setImageGenModes((prev) => {
        if (mode == null) {
          if (!(nodeId in prev)) return prev;
          const next = { ...prev };
          delete next[nodeId];
          return next;
        }
        return {
          ...prev,
          [nodeId]: { mode, phase, at: Date.now(), seenGenerating: prev[nodeId]?.seenGenerating },
        };
      });
    },
    [],
  );
  useEffect(() => {
    try {
      localStorage.setItem(IMAGE_GEN_MODES_KEY, JSON.stringify(imageGenModes));
    } catch {
      // Remembering the mode across reloads is best-effort.
    }
  }, [imageGenModes]);
  // In-flight generation requests by node id (see GenInFlightMode), so a
  // generation started from a card button and the detail panel (or vice
  // versa) show identical pending state and can't double-start.
  const [genInFlight, setGenInFlight] = useState<
    Record<number, { mode: GenInFlightMode; at: number }>
  >({});
  const setGenInFlightMode = useCallback(
    (nodeId: number, mode: GenInFlightMode | null) => {
      setGenInFlight((prev) => {
        if (mode == null) {
          if (!(nodeId in prev)) return prev;
          const next = { ...prev };
          delete next[nodeId];
          return next;
        }
        return { ...prev, [nodeId]: { mode, at: Date.now() } };
      });
    },
    [],
  );
  // Backstop: if the surface that started a request unmounted before it
  // settled (canvas switch mid-generation), its settle callback may
  // never fire; drop entries far older than any start request can run.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setGenInFlight((prev) => {
        const now = Date.now();
        const stale = Object.entries(prev).filter(([, e]) => now - e.at > 10 * 60 * 1000);
        if (stale.length === 0) return prev;
        const next = { ...prev };
        for (const [id] of stale) delete next[Number(id)];
        return next;
      });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  // Over-30-second split dialog requested from a video card button. The
  // dialog host renders outside the scaled canvas transform (a fixed
  // overlay inside a card would be scaled with the canvas) and without
  // opening the detail panel.
  const [splitHost, setSplitHost] = useState<{
    nodeId: number;
    warning: DurationWarning;
  } | null>(null);
  // 「文生图会忽略参考图」确认 requested from an image card button: same
  // App-level host arrangement as the split dialog, so the panel stays
  // closed and the overlay is not scaled with the canvas.
  const [textIgnoreHost, setTextIgnoreHost] = useState<{ nodeId: number } | null>(
    null,
  );
  // 「返回修改」 from the card split dialog: open the panel on that node
  // and focus its prompt box once.
  const [focusBodyNodeId, setFocusBodyNodeId] = useState<number | null>(null);
  // The open detail panel registers its unsaved draft here so card
  // generation on the same node validates and saves exactly what the
  // panel would, instead of generating from stale saved text.
  const inspectorDraftRef = useRef<{
    nodeId: number;
    get: () => NodeDraft;
    flush: () => Promise<void>;
  } | null>(null);
  const registerInspectorDraft = useCallback(
    (
      reg: { nodeId: number; get: () => NodeDraft; flush: () => Promise<void> } | null,
      nodeId: number,
    ) => {
      if (reg) inspectorDraftRef.current = reg;
      else if (inspectorDraftRef.current?.nodeId === nodeId) inspectorDraftRef.current = null;
    },
    [],
  );
  const resolveNodeDraft = useCallback((nodeId: number): NodeDraft | null => {
    const reg = inspectorDraftRef.current;
    return reg && reg.nodeId === nodeId ? reg.get() : null;
  }, []);
  const flushNodeDraft = useCallback(async (nodeId: number): Promise<void> => {
    const reg = inspectorDraftRef.current;
    if (reg && reg.nodeId === nodeId) await reg.flush();
  }, []);
  const [canvasId, setCanvasId] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem("canvas-id"));
      return Number.isInteger(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const fittedForRef = useRef<number | null>(null);
  // Smooth viewport moves (search locate, fit-all): animate x/y/k from
  // wherever the canvas currently is; any direct manipulation cancels.
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const viewportAnimRef = useRef<number | undefined>(undefined);
  const cancelViewportAnimation = useCallback(() => {
    if (viewportAnimRef.current != null) {
      window.cancelAnimationFrame(viewportAnimRef.current);
      viewportAnimRef.current = undefined;
    }
  }, []);
  const animateViewportTo = useCallback(
    (target: Viewport) => {
      cancelViewportAnimation();
      const from = viewportRef.current;
      if (
        window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
        (Math.abs(from.x - target.x) < 1 &&
          Math.abs(from.y - target.y) < 1 &&
          Math.abs(from.k - target.k) < 0.005)
      ) {
        setViewport(target);
        return;
      }
      // Start from the first frame's own timestamp: mixing
      // performance.now() with the rAF timestamp can disagree (clock
      // skew in some webviews) and fling the viewport away.
      let startedAt: number | null = null;
      const duration = 560;
      const step = (now: number) => {
        if (startedAt == null) startedAt = now;
        const t = Math.max(0, Math.min(1, (now - startedAt) / duration));
        const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        setViewport({
          x: from.x + (target.x - from.x) * eased,
          y: from.y + (target.y - from.y) * eased,
          k: from.k + (target.k - from.k) * eased,
        });
        viewportAnimRef.current = t < 1 ? window.requestAnimationFrame(step) : undefined;
      };
      viewportAnimRef.current = window.requestAnimationFrame(step);
    },
    [cancelViewportAnimation],
  );
  useEffect(() => cancelViewportAnimation, [cancelViewportAnimation]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () =>
      setContainerSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const canvasesQuery = useQuery({
    queryKey: ["canvases"],
    queryFn: () => api.listCanvases({}),
    // External changes (the agent building a workflow through actions
    // while this page is open) must appear without a manual refresh:
    // poll the canvas list and the open canvas below. Background
    // polling stays on because the usual flow is the user chatting
    // with the agent while the canvas sits behind the chat; the panel
    // draft is local state, so a refetch never clobbers unsaved typing.
    refetchInterval: 8000,
    refetchIntervalInBackground: true,
    staleTime: 0,
  });
  const canvasList = useMemo(
    () => canvasesQuery.data?.canvases ?? [],
    [canvasesQuery.data],
  );
  const presetsQuery = useQuery({
    queryKey: ["imageModelPresets"],
    queryFn: () => api.listImageModelPresets({}),
  });
  const imageModelPresets = useMemo(
    () => presetsQuery.data?.presets ?? [],
    [presetsQuery.data],
  );
  const visionPresetsQuery = useQuery({
    queryKey: ["visionModelPresets"],
    queryFn: () => api.listVisionModelPresets({}),
  });
  const visionModelPresets = useMemo(
    () => visionPresetsQuery.data?.presets ?? [],
    [visionPresetsQuery.data],
  );
  const selectedVisionPresetId =
    visionPresetsQuery.data?.selectedPresetId ?? null;
  const trashQuery = useQuery({
    queryKey: ["trash"],
    queryFn: () => api.listTrash({}),
  });
  const trashItems = useMemo(
    () => trashQuery.data?.items ?? [],
    [trashQuery.data],
  );
  const effectiveCanvasId =
    (canvasId != null && canvasList.some((c) => c.id === canvasId)
      ? canvasId
      : canvasList[0]?.id) ?? null;
  const canvas = useQuery({
    queryKey: ["canvas", effectiveCanvasId],
    queryFn: () => api.getCanvas({ canvasId: effectiveCanvasId ?? undefined }),
    enabled: effectiveCanvasId != null,
    refetchInterval: (query) =>
      query.state.data?.nodes.some((n) => n.status === "generating") ||
      query.state.data?.generationQueues.some(
        (q) => q.status === "running" || q.status === "cancelling",
      )
        ? 4000
        : // Idle poll: nodes created/generated outside this page (agent
          // actions) show up on the canvas within seconds, result
          // picture included, instead of waiting for a manual refresh.
          8000,
    refetchIntervalInBackground: true,
    staleTime: 0,
  });
  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["canvas"] });
    queryClient.invalidateQueries({ queryKey: ["canvases"] });
    queryClient.invalidateQueries({ queryKey: ["trash"] });
  }, [queryClient]);

  const switchCanvas = useCallback((id: number) => {
    setCanvasId(id);
    try {
      localStorage.setItem("canvas-id", String(id));
    } catch {
      // Remembering the open canvas is best-effort.
    }
    setSelectedId(null);
    setSelectedEdgeId(null);
    setConnectFrom(null);
    setOverrides({});
    setManagerOpen(false);
    setGroupManagerOpen(false);
    setTrashOpen(false);
    // Search stays open across a switch: its results re-scope to the
    // new canvas live. The locate flash belongs to the old canvas.
    setHighlight(null);
    cancelViewportAnimation();
  }, [cancelViewportAnimation]);
  const noticeTimer = useRef<number | undefined>(undefined);

  const dismissUndoToast = useCallback((toastId: number) => {
    const timer = undoToastTimers.current.get(toastId);
    if (timer != null) window.clearTimeout(timer);
    undoToastTimers.current.delete(toastId);
    setUndoToasts((prev) => prev.filter((t) => t.id !== toastId));
  }, []);

  const armUndoToastTimer = useCallback(
    (toastId: number) => {
      const old = undoToastTimers.current.get(toastId);
      if (old != null) window.clearTimeout(old);
      undoToastTimers.current.set(
        toastId,
        window.setTimeout(() => dismissUndoToast(toastId), 10_000),
      );
    },
    [dismissUndoToast],
  );

  const showNotice = useCallback<NoticeFn>(
    (msg, undo) => {
      if (undo) {
        const toastId = ++undoToastSeq.current;
        setUndoToasts((prev) => [
          ...prev.slice(-4),
          { id: toastId, trashId: undo.trashId, message: msg },
        ]);
        armUndoToastTimer(toastId);
        return;
      }
      setNotice(msg);
      window.clearTimeout(noticeTimer.current);
      noticeTimer.current = window.setTimeout(() => setNotice(""), 4200);
    },
    [armUndoToastTimer],
  );

  // The check-model choice is global and remembered server-side; update
  // the selector at once, then persist (revert + notice on failure).
  const selectVisionPreset = useCallback(
    (presetId: number | null) => {
      const previous = queryClient.getQueryData<{
        presets: VisionModelPreset[];
        selectedPresetId: number | null;
      }>(["visionModelPresets"]);
      if (previous) {
        queryClient.setQueryData(["visionModelPresets"], {
          ...previous,
          selectedPresetId: presetId,
        });
      }
      void api
        .setConsistencyVisionModel({ presetId })
        .then(() =>
          queryClient.invalidateQueries({ queryKey: ["visionModelPresets"] }),
        )
        .catch((e: unknown) => {
          if (previous) {
            queryClient.setQueryData(["visionModelPresets"], previous);
          }
          showNotice(
            e instanceof Error ? e.message : "检查模型没保存上，再选一次",
          );
        });
    },
    [queryClient, showNotice],
  );

  /**
   * Restore one trash entry (undo toast or 回收站）. On success the user
   * lands on the restored thing: its canvas (switched if needed) with
   * the node/edge selected, or the group/model manager opened.
   */
  const restoreTrashItem = useCallback(
    async (
      trashId: number,
      restoreDependencies: boolean,
      toastId?: number,
    ): Promise<boolean> => {
      if (toastId != null) {
        setUndoToasts((prev) =>
          prev.map((t) => (t.id === toastId ? { ...t, busy: true } : t)),
        );
      }
      try {
        const result = await api.restoreDeletion({
          trashId,
          restoreDependencies,
        });
        queryClient.invalidateQueries();
        if (!result.ok) {
          if (result.needsDependencyRestore && toastId != null) {
            setUndoToasts((prev) =>
              prev.map((t) =>
                t.id === toastId
                  ? {
                      ...t,
                      busy: false,
                      message: result.message,
                      needsDependencyRestore: true,
                    }
                  : t,
              ),
            );
            armUndoToastTimer(toastId);
          } else {
            if (toastId != null) dismissUndoToast(toastId);
            showNotice(result.message);
          }
          return false;
        }
        if (toastId != null) dismissUndoToast(toastId);
        setTrashOpen(false);
        if (result.canvasId != null && result.canvasId !== effectiveCanvasId) {
          switchCanvas(result.canvasId);
        }
        if (result.nodeId != null) {
          setSelectedId(result.nodeId);
          setSelectedEdgeId(null);
        } else if (result.edgeId != null) {
          setSelectedEdgeId(result.edgeId);
          setSelectedId(null);
        } else if (result.groupId != null) {
          setGroupManagerOpen(true);
        } else if (result.presetId != null) {
          setModelManagerTab(result.presetKind ?? "image");
        }
        showNotice(result.message);
        return true;
      } catch (e) {
        if (toastId != null) {
          setUndoToasts((prev) =>
            prev.map((t) => (t.id === toastId ? { ...t, busy: false } : t)),
          );
        }
        showNotice(e instanceof Error ? e.message : "恢复失败，再试一次");
        return false;
      }
    },
    [
      armUndoToastTimer,
      dismissUndoToast,
      effectiveCanvasId,
      queryClient,
      showNotice,
      switchCanvas,
    ],
  );

  const purgeTrashItem = useCallback(
    async (trashId: number): Promise<boolean> => {
      try {
        const result = await api.purgeDeletion({ trashId });
        queryClient.invalidateQueries();
        showNotice(result.message);
        return true;
      } catch (e) {
        showNotice(e instanceof Error ? e.message : "彻底删除失败，再试一次");
        return false;
      }
    },
    [queryClient, showNotice],
  );

  const nodes = useMemo(() => canvas.data?.nodes ?? [], [canvas.data]);
  const edges = useMemo(() => canvas.data?.edges ?? [], [canvas.data]);
  const referenceGroups = useMemo(
    () => canvas.data?.referenceGroups ?? [],
    [canvas.data],
  );
  const generationQueues = useMemo(
    () => canvas.data?.generationQueues ?? [],
    [canvas.data],
  );
  // Active queue place per node (queued/running), for card badges and
  // disabling the single-segment generate buttons while queued.
  const queueItemByNode = useMemo(() => {
    const map = new Map<number, QueueItem>();
    for (const queue of generationQueues) {
      if (queue.status !== "running" && queue.status !== "cancelling") continue;
      for (const item of queue.items) {
        if (item.status === "queued" || item.status === "running") {
          map.set(item.nodeId, item);
        }
      }
    }
    return map;
  }, [generationQueues]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selected = selectedId != null ? nodeById.get(selectedId) : undefined;
  const selectedEdge = selectedEdgeId != null ? edges.find((e) => e.id === selectedEdgeId) : undefined;

  // Advance/clear image generation modes as node status moves. Seen
  // "generating" then leaving it (done or failed) clears the mode so both
  // buttons and the badge restore. If a generation finishes before the
  // client ever observes "generating" (very fast background result, or a
  // reload after it ended), the grace period clears it instead of leaving
  // a stuck 生成中. Entries for nodes on other canvases are left alone.
  useEffect(() => {
    const prune = () => {
      setImageGenModes((prev) => {
        let changed = false;
        const next = { ...prev };
        const now = Date.now();
        for (const [id, entry] of Object.entries(prev)) {
          const node = nodeById.get(Number(id));
          if (!node) continue;
          if (node.status === "generating") {
            if (!entry.seenGenerating) {
              next[Number(id)] = { ...entry, phase: "running", seenGenerating: true };
              changed = true;
            }
          } else if (entry.seenGenerating) {
            delete next[Number(id)];
            changed = true;
          } else if (now - entry.at > (entry.phase === "running" ? 20_000 : 120_000)) {
            delete next[Number(id)];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    prune();
    const timer = window.setInterval(prune, 5000);
    return () => window.clearInterval(timer);
  }, [nodeById]);

  // Background generation （图生图 / 视频） finishes away from any button:
  // when a node leaves "generating" with a new saved version, say which
  // version it became and where the old ones live. Synchronous results
  // already report their version from the mutation; this message says
  // the same thing, so whichever lands last is still accurate.
  const prevNodeVersionsRef = useRef(
    new Map<
      number,
      { status: CanvasNode["status"]; versionCount: number; current: number | null }
    >(),
  );
  const prevCanvasIdRef = useRef<number | null>(null);
  useEffect(() => {
    const prev = prevNodeVersionsRef.current;
    if (prevCanvasIdRef.current !== effectiveCanvasId) {
      prevCanvasIdRef.current = effectiveCanvasId;
      prev.clear();
      for (const node of nodes) {
        prev.set(node.id, {
          status: node.status,
          versionCount: node.versionCount,
          current: node.currentVersionNumber,
        });
      }
      return;
    }
    const finished: string[] = [];
    for (const node of nodes) {
      const before = prev.get(node.id);
      if (
        before &&
        before.status === "generating" &&
        node.status === "done" &&
        node.currentVersionNumber != null &&
        (node.versionCount > before.versionCount ||
          node.currentVersionNumber !== before.current)
      ) {
        finished.push(
          `「${node.title || KIND_LABEL[node.kind]}」生成好了，已保存为第${node.currentVersionNumber}版${
            node.versionCount > 1
              ? `（共${node.versionCount}版，旧版在详情面板「版本历史」里可恢复）`
              : ""
          }`,
        );
      }
      prev.set(node.id, {
        status: node.status,
        versionCount: node.versionCount,
        current: node.currentVersionNumber,
      });
    }
    if (finished.length > 0) showNotice(finished.join("；"));
  }, [nodes, effectiveCanvasId, showNotice]);

  // Batch queue finish: when a queue the user watched running settles,
  // summarize success/failure/skip/cancel counts once. Initial load and
  // canvas switches only seed the tracker, never announce old queues.
  const prevQueueStatusRef = useRef(new Map<number, GenerationQueue["status"]>());
  const prevQueueCanvasRef = useRef<number | null>(null);
  useEffect(() => {
    const prev = prevQueueStatusRef.current;
    if (prevQueueCanvasRef.current !== effectiveCanvasId) {
      prevQueueCanvasRef.current = effectiveCanvasId;
      prev.clear();
      for (const q of generationQueues) prev.set(q.id, q.status);
      return;
    }
    for (const q of generationQueues) {
      const before = prev.get(q.id);
      if (
        (before === "running" || before === "cancelling") &&
        (q.status === "done" || q.status === "cancelled")
      ) {
        const c = q.counts;
        showNotice(
          `批量生成队列${q.oneTake ? "（含一镜到底接缝）" : ""}${q.status === "cancelled" ? "已取消并结束" : "结束了"}：成功 ${c.done} 段，失败 ${c.failed} 段，跳过 ${c.skipped} 段${c.waiting > 0 ? `，等待上一段 ${c.waiting} 段（一镜到底接缝：上一段没成功，后段没有启动；智能切镜段不受影响）` : ""}${c.cancelled > 0 ? `，取消 ${c.cancelled} 段` : ""}。${c.failed > 0 ? "失败段可以在详情面板的队列区「只重试失败段」。" : ""}`,
        );
      }
      prev.set(q.id, q.status);
    }
  }, [generationQueues, effectiveCanvasId, showNotice]);

  const fitView = useCallback(
    (list: CanvasNode[], forceAll = false, animate = false) => {
    const el = containerRef.current;
    if (!el || list.length === 0) return;
    const minX = Math.min(...list.map((n) => n.x));
    const minY = Math.min(...list.map((n) => n.y));
    const maxX = Math.max(...list.map((n) => n.x + n.w));
    const maxY = Math.max(...list.map((n) => n.y + n.h));
    const rect = el.getBoundingClientRect();
    let k = Math.min(
      1.1,
      Math.max(0.12, Math.min(rect.width / (maxX - minX + 120), rect.height / (maxY - minY + 190))),
    );
    let cx = (minX + maxX) / 2;
    let cy = (minY + maxY) / 2;
    // On a phone, fitting everything makes cards unreadable: open on the
    // first cluster at a readable zoom instead; the fit button still
    // shows the whole canvas.
    if (!forceAll && rect.width < 640) {
      k = Math.max(k, 0.52);
      cx = minX + 380;
      cy = minY + 330;
    }
      const target = { k, x: rect.width / 2 - cx * k, y: rect.height / 2 - cy * k + 14 };
      if (animate) animateViewportTo(target);
      else setViewport(target);
    },
    [animateViewportTo],
  );

  /**
   * Search locate: glide the canvas so the node sits in the area the
   * detail panel leaves visible (right panel on desktop, bottom sheet
   * on phones), select it, and flash a highlight ring on the card.
   */
  const locateNode = useCallback(
    (node: CanvasNode) => {
      const el = containerRef.current;
      const rect = el?.getBoundingClientRect();
      const width = rect?.width ?? 400;
      const height = rect?.height ?? 700;
      const geom = nodeGeom(node, overrides);
      let availW: number;
      let availH: number;
      let cx: number;
      let cy: number;
      if (width >= 768) {
        // Inspector takes the right 360px.
        availW = Math.max(240, width - 360 - 72);
        availH = Math.max(240, height - 150);
        cx = (width - 360) / 2;
        cy = height / 2 + 10;
      } else {
        // Inspector is a bottom sheet up to 72% tall; the visible strip
        // is under the top bar. Fit the card into that strip.
        availW = Math.max(200, width - 48);
        availH = Math.max(120, height * 0.28 - 84);
        cx = width / 2;
        cy = 76 + availH / 2;
      }
      const k = Math.min(
        1.15,
        Math.max(0.12, Math.min(availW / Math.max(geom.w, 1), availH / Math.max(geom.h, 1))),
      );
      const centerX = geom.x + geom.w / 2;
      const centerY = geom.y + geom.h / 2;
      animateViewportTo({ k, x: cx - centerX * k, y: cy - centerY * k });
      setSelectedId(node.id);
      setSelectedEdgeId(null);
      setConnectFrom(null);
      setSearchOpen(false);
      window.clearTimeout(highlightTimer.current);
      setHighlight({ id: node.id, nonce: Date.now() });
      highlightTimer.current = window.setTimeout(() => setHighlight(null), 2000);
    },
    [animateViewportTo, overrides],
  );

  useEffect(() => {
    const id = canvas.data?.canvas.id;
    if (id == null || fittedForRef.current === id) return;
    fittedForRef.current = id;
    if (nodes.length > 0) fitView(nodes);
    else setViewport({ x: 60, y: 90, k: 0.9 });
  }, [canvas.data, nodes, fitView]);

  // Wheel zoom (non-passive so the page itself never scrolls).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      cancelViewportAnimation();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      setViewport((v) => {
        const factor = Math.exp(-e.deltaY * 0.0016);
        const k = Math.min(2.5, Math.max(0.1, v.k * factor));
        return { k, x: px - ((px - v.x) / v.k) * k, y: py - ((py - v.y) / v.k) * k };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [cancelViewportAnimation]);

  const onError = useCallback(
    (e: unknown) => showNotice(e instanceof Error ? e.message : "操作失败，再试一次"),
    [showNotice],
  );

  const createNode = useMutation({
    mutationFn: (args: Parameters<typeof api.createNode>[0]) => api.createNode(args),
    onSuccess: (r) => {
      setSelectedId(r.id);
      setSelectedEdgeId(null);
      invalidate();
    },
    onError,
  });
  const updateNode = useMutation({
    mutationFn: (args: Parameters<typeof api.updateNode>[0]) => api.updateNode(args),
    onSuccess: invalidate,
    onError,
  });
  const deleteNode = useMutation({
    mutationFn: (id: number) => api.deleteNode({ id }),
    onSuccess: (r) => {
      setSelectedId(null);
      invalidate();
      showNotice(r.message, { trashId: r.trashId });
    },
    onError,
  });
  const createEdge = useMutation({
    mutationFn: (args: Parameters<typeof api.createEdge>[0]) => api.createEdge(args),
    onSuccess: () => {
      invalidate();
      showNotice("已连线");
    },
    onError,
  });
  const seed = useMutation({
    mutationFn: () => api.seedStarterCanvas({ canvasId: effectiveCanvasId ?? undefined }),
    onSuccess: async () => {
      const fresh = await queryClient.fetchQuery({
        queryKey: ["canvas", effectiveCanvasId],
        queryFn: () => api.getCanvas({ canvasId: effectiveCanvasId ?? undefined }),
      });
      fittedForRef.current = fresh.canvas.id;
      fitView(fresh.nodes);
      invalidate();
      showNotice("示例工作流已铺到这张画布上");
    },
    onError,
  });

  const viewportCenterWorld = useCallback(() => {
    const el = containerRef.current;
    const rect = el?.getBoundingClientRect();
    const cx = (rect?.width ?? 400) / 2;
    const cy = (rect?.height ?? 600) / 2;
    return { x: (cx - viewport.x) / viewport.k, y: (cy - viewport.y) / viewport.k };
  }, [viewport]);

  const addNode = useCallback(
    (kind: Kind) => {
      const c = viewportCenterWorld();
      const defaults: Record<Kind, { title: string; w: number; h: number; meta: Meta }> = {
        prompt: { title: "新提示词", w: 340, h: 260, meta: {} },
        reference: { title: "参考图", w: 260, h: 320, meta: { role: "自由参考" } },
        // Image/video cards carry their generate buttons at the bottom,
        // so new ones start a little taller to keep the preview roomy.
        // Existing nodes keep their saved size and position.
        image: { title: "新图片", w: 340, h: 360, meta: { orientation: "landscape" } },
        video: {
          title: "新视频段",
          w: 360,
          h: 340,
          meta: { durationSec: 10, negative: "字幕、水印" },
        },
        note: { title: "便签", w: 300, h: 200, meta: {} },
        frame: { title: "新分组", w: 720, h: 520, meta: {} },
        character: { title: "新人物档案", w: 340, h: 330, meta: {} },
      };
      const d = defaults[kind];
      createNode.mutate({
        canvasId: effectiveCanvasId ?? undefined,
        kind,
        title: d.title,
        body: "",
        x: Math.round(c.x - d.w / 2),
        y: Math.round(c.y - d.h / 2),
        w: d.w,
        h: d.h,
        meta: d.meta,
      });
    },
    [createNode, viewportCenterWorld, effectiveCanvasId],
  );

  // ── Pointer interaction: pan / pinch / node drag / resize / connect ──────
  const gesture = useRef<{
    pointers: Map<number, { x: number; y: number }>;
    mode: "none" | "pan" | "pinch" | "drag" | "resize";
    startX: number;
    startY: number;
    moved: boolean;
    nodeId: number | null;
    dragIds: number[];
    startGeom: Map<number, { x: number; y: number; w: number; h: number }>;
    pinchDist: number;
    pinchMid: { x: number; y: number };
    startViewport: Viewport;
    /** Card picture the press started on: a tap opens it enlarged, a
     * drag still moves the node (so the picture is not a <button>,
     * which the canvas handler would ignore entirely). */
    zoomImage: LightboxImage | null;
  }>({
    pointers: new Map(),
    mode: "none",
    startX: 0,
    startY: 0,
    moved: false,
    nodeId: null,
    dragIds: [],
    startGeom: new Map(),
    pinchDist: 0,
    pinchMid: { x: 0, y: 0 },
    startViewport: viewport,
    zoomImage: null,
  });

  const persistGeom = useCallback(
    (ids: number[], geom: Map<number, { x: number; y: number; w: number; h: number }>) => {
      for (const id of ids) {
        const g = geom.get(id);
        if (!g) continue;
        updateNode.mutate({
          id,
          x: Math.round(g.x),
          y: Math.round(g.y),
          w: Math.round(g.w),
          h: Math.round(g.h),
        });
      }
    },
    [updateNode],
  );

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    const target = e.target as HTMLElement;
    // Interactive elements inside a card (connect port, video controls)
    // handle their own clicks; capturing the pointer here would retarget
    // the click to the canvas and swallow it.
    if (target.closest("button,input,textarea,select,video,a,label")) return;
    cancelViewportAnimation();
    g.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);

    if (g.pointers.size === 2) {
      const pts = [...g.pointers.values()];
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      g.mode = "pinch";
      g.pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      g.pinchMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      g.startViewport = viewport;
      return;
    }
    if (g.pointers.size > 2) return;

    const interactive = target.closest("button,input,textarea,select,video,a,label");
    const resizeEl = target.closest<HTMLElement>("[data-resize-id]");
    const nodeEl = target.closest<HTMLElement>("[data-node-id]");
    const nodeId = nodeEl ? Number(nodeEl.dataset.nodeId) : null;

    g.startX = e.clientX;
    g.startY = e.clientY;
    g.moved = false;
    g.nodeId = nodeId;
    const zoomEl = target.closest<HTMLElement>("[data-zoom-src]");
    g.zoomImage = zoomEl?.dataset.zoomSrc
      ? { src: zoomEl.dataset.zoomSrc, title: zoomEl.dataset.zoomTitle ?? "" }
      : null;
    g.startViewport = viewport;

    if (resizeEl && nodeId != null) {
      const node = nodeById.get(nodeId);
      if (node) {
        g.mode = "resize";
        g.dragIds = [nodeId];
        g.startGeom = new Map([[nodeId, nodeGeom(node, overrides)]]);
        // Resizing is not selecting: selecting opens the inspector panel,
        // which must not pop up while the user is just moving/resizing a
        // card. A tap (no movement) still opens it in handlePointerUp.
        return;
      }
    }
    if (nodeId != null && !interactive) {
      const node = nodeById.get(nodeId);
      if (node) {
        g.mode = "drag";
        const ids = [nodeId];
        if (node.kind === "frame") {
          const fg = nodeGeom(node, overrides);
          for (const other of nodes) {
            if (other.id === nodeId || other.kind === "frame") continue;
            const og = nodeGeom(other, overrides);
            const cx = og.x + og.w / 2;
            const cy = og.y + og.h / 2;
            if (cx > fg.x && cx < fg.x + fg.w && cy > fg.y && cy < fg.y + fg.h) ids.push(other.id);
          }
        }
        g.dragIds = ids;
        g.startGeom = new Map(
          ids
            .map((id) => nodeById.get(id))
            .filter((n): n is CanvasNode => !!n)
            .map((n) => [n.id, nodeGeom(n, overrides)]),
        );
        return;
      }
    }
    g.mode = "pan";
    g.dragIds = [];
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g.pointers.has(e.pointerId)) return;
    g.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (g.mode === "pinch" && g.pointers.size >= 2) {
      const pts = [...g.pointers.values()];
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const rect = containerRef.current?.getBoundingClientRect();
      const ox = rect?.left ?? 0;
      const oy = rect?.top ?? 0;
      const sv = g.startViewport;
      const k = Math.min(2.5, Math.max(0.1, (sv.k * dist) / g.pinchDist));
      const startMid = { x: g.pinchMid.x - ox, y: g.pinchMid.y - oy };
      const worldX = (startMid.x - sv.x) / sv.k;
      const worldY = (startMid.y - sv.y) / sv.k;
      setViewport({ k, x: mid.x - ox - worldX * k, y: mid.y - oy - worldY * k });
      g.moved = true;
      return;
    }

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (Math.hypot(dx, dy) > 4) g.moved = true;
    if (!g.moved) return;

    if (g.mode === "pan") {
      setViewport({ ...g.startViewport, x: g.startViewport.x + dx, y: g.startViewport.y + dy });
    } else if (g.mode === "drag") {
      const wdx = dx / viewport.k;
      const wdy = dy / viewport.k;
      setOverrides((prev) => {
        const next = { ...prev };
        for (const id of g.dragIds) {
          const s = g.startGeom.get(id);
          if (s) next[id] = { ...next[id], x: s.x + wdx, y: s.y + wdy };
        }
        return next;
      });
    } else if (g.mode === "resize" && g.nodeId != null) {
      const s = g.startGeom.get(g.nodeId);
      if (s) {
        const id = g.nodeId;
        setOverrides((prev) => ({
          ...prev,
          [id]: {
            ...prev[id],
            w: Math.max(160, s.w + dx / viewport.k),
            h: Math.max(110, s.h + dy / viewport.k),
          },
        }));
      }
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    // A press that started on a card button / video control / input was
    // never captured by the canvas (see handlePointerDown), so its
    // release must not be read as a tap on the card — that would open
    // the detail panel or clear the selection when the user only meant
    // to click e.g. a card's generate button. Drags are unaffected:
    // pointer capture retargets their release to the canvas container.
    if ((e.target as HTMLElement).closest("button,input,textarea,select,video,a,label")) {
      return;
    }
    const g = gesture.current;
    g.pointers.delete(e.pointerId);
    if (g.pointers.size > 0) return;

    if ((g.mode === "drag" || g.mode === "resize") && g.moved) {
      const geom = new Map<number, { x: number; y: number; w: number; h: number }>();
      for (const id of g.dragIds) {
        const node = nodeById.get(id);
        if (node) geom.set(id, nodeGeom(node, overrides));
      }
      persistGeom(g.dragIds, geom);
      // A drag/resize only moves the card; it must not select the node,
      // because selection opens the inspector panel over the canvas.
      // Opening the panel is reserved for a tap below.
    } else if (!g.moved && e.type !== "pointercancel") {
      // A tap. Double-tap / double-click on blank canvas summons the
      // auto-hidden left zoom controls (and restarts their idle
      // countdown); a grouping frame's empty interior counts as blank
      // here, since that is where most empty space sits. Single taps
      // keep their existing behavior below.
      const tappedKind = g.nodeId != null ? nodeById.get(g.nodeId)?.kind : null;
      if (connectFrom == null && (g.nodeId == null || tappedKind === "frame")) {
        const now = Date.now();
        const last = lastBlankTap.current;
        if (now - last.at < 350 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 48) {
          lastBlankTap.current = { at: 0, x: 0, y: 0 };
          showZoomControls();
        } else {
          lastBlankTap.current = { at: now, x: e.clientX, y: e.clientY };
        }
      }
      if (connectFrom != null && g.nodeId != null && g.nodeId !== connectFrom) {
        const from = nodeById.get(connectFrom);
        const to = nodeById.get(g.nodeId);
        if (to?.kind === "note") {
          // Notes are annotations only; keep connect mode so another target
          // can be picked.
          showNotice("便签只是注释说明，不能连线，点其他节点");
        } else {
          const label =
            from?.kind === "prompt"
              ? "提示词"
              : from?.kind === "character"
                ? "人物档案"
                : from?.kind === "reference" || from?.kind === "image"
                  ? from.meta.role ?? "自由参考"
                  : from?.kind === "video" && to?.kind === "video"
                    ? "接上一段"
                    : "参考";
          createEdge.mutate({ fromId: connectFrom, toId: g.nodeId, label });
          setConnectFrom(null);
          setSelectedId(g.nodeId);
        }
      } else if (g.zoomImage && connectFrom == null) {
        // Tap on the card picture: enlarge it instead of opening the
        // detail panel. (In connect mode the tap still completes the
        // link above; a drag never reaches here because moved is set.)
        openImageLightbox(g.zoomImage);
      } else if (g.nodeId != null) {
        setSelectedId(g.nodeId);
        setSelectedEdgeId(null);
        if (connectFrom != null) setConnectFrom(null);
      } else {
        setSelectedId(null);
        setSelectedEdgeId(null);
        setConnectFrom(null);
      }
    }
    g.mode = "none";
    g.nodeId = null;
    g.dragIds = [];
    g.zoomImage = null;
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (!file || !/^(image|video)\//.test(file.type)) return;
    const rect = containerRef.current?.getBoundingClientRect();
    const wx = ((e.clientX - (rect?.left ?? 0)) - viewport.x) / viewport.k;
    const wy = ((e.clientY - (rect?.top ?? 0)) - viewport.y) / viewport.k;
    const isVideo = file.type.startsWith("video/");
    try {
      const created = await api.createNode({
        canvasId: effectiveCanvasId ?? undefined,
        kind: isVideo ? "video" : "reference",
        title: file.name.replace(/\.[^.]+$/, "").slice(0, 60) || (isVideo ? "视频" : "参考图"),
        body: "",
        x: Math.round(wx - 150),
        y: Math.round(wy - 140),
        w: 300,
        h: 300,
        meta: isVideo ? { durationSec: 10 } : { role: "自由参考" },
      });
      const { dataBase64, mimeType } = await fileToBase64(file);
      await api.uploadMedia({ nodeId: created.id, dataBase64, mimeType });
      setSelectedId(created.id);
      invalidate();
      showNotice(isVideo ? "视频已放到画布上" : "图片已放到画布上，给它选个锁定职责吧");
    } catch (err) {
      onError(err);
    }
  };

  const zoomBy = (factor: number) => {
    cancelViewportAnimation();
    const el = containerRef.current;
    const rect = el?.getBoundingClientRect();
    const cx = (rect?.width ?? 400) / 2;
    const cy = (rect?.height ?? 600) / 2;
    setViewport((v) => {
      const k = Math.min(2.5, Math.max(0.1, v.k * factor));
      return { k, x: cx - ((cx - v.x) / v.k) * k, y: cy - ((cy - v.y) / v.k) * k };
    });
  };

  /** Minimap click/drag: center the canvas on a world point, zoom kept. */
  const panToWorldCenter = useCallback(
    (worldX: number, worldY: number) => {
      cancelViewportAnimation();
      const el = containerRef.current;
      const rect = el?.getBoundingClientRect();
      const width = rect?.width ?? containerSize.w;
      const height = rect?.height ?? containerSize.h;
      setViewport((v) => ({
        k: v.k,
        x: width / 2 - worldX * v.k,
        y: height / 2 - worldY * v.k,
      }));
    },
    [cancelViewportAnimation, containerSize],
  );

  const isEmpty = !canvas.isPending && nodes.length === 0;

  return (
    <div className="fixed inset-0 overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <div
        ref={containerRef}
        className="canvas-bg absolute inset-0 touch-none select-none"
        style={{
          backgroundSize: `${Math.max(18, 26 * viewport.k)}px ${Math.max(18, 26 * viewport.k)}px`,
          backgroundPosition: `${viewport.x}px ${viewport.y}px`,
          cursor: connectFrom != null ? "crosshair" : "grab",
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
        role="application"
        aria-label="无限画布，拖动平移，双指或滚轮缩放"
      >
        <div
          className="absolute left-0 top-0 origin-top-left"
          style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.k})` }}
        >
          <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden>
            {edges.map((edge) => {
              const from = nodeById.get(edge.fromId);
              const to = nodeById.get(edge.toId);
              if (!from || !to) return null;
              const fg = nodeGeom(from, overrides);
              const tg = nodeGeom(to, overrides);
              const x1 = fg.x + fg.w;
              const y1 = fg.y + fg.h / 2;
              const x2 = tg.x;
              const y2 = tg.y + tg.h / 2;
              const bend = Math.max(50, Math.abs(x2 - x1) / 2);
              const active = edge.id === selectedEdgeId;
              return (
                <g key={edge.id}>
                  <path
                    d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke={active ? "var(--accent)" : "var(--dim)"}
                    strokeWidth={active ? 4 : 2}
                    strokeDasharray={edge.label === "接上一段" ? undefined : "7 6"}
                    opacity={0.85}
                  />
                  <path
                    d={`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={22}
                    className="pointer-events-auto cursor-pointer"
                    onPointerDown={(ev) => {
                      ev.stopPropagation();
                      setSelectedEdgeId(edge.id);
                      setSelectedId(null);
                    }}
                  />
                </g>
              );
            })}
          </svg>
          {edges.map((edge) => {
            const from = nodeById.get(edge.fromId);
            const to = nodeById.get(edge.toId);
            if (!from || !to || !edge.label) return null;
            const fg = nodeGeom(from, overrides);
            const tg = nodeGeom(to, overrides);
            const mx = (fg.x + fg.w + tg.x) / 2;
            const my = (fg.y + fg.h / 2 + (tg.y + tg.h / 2)) / 2;
            return (
              <span
                key={`label-${edge.id}`}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--dim)]"
                style={{ left: mx, top: my }}
              >
                {from.kind === "prompt" ? "提示词" : edge.label}
              </span>
            );
          })}
          {selectedEdge &&
            (() => {
              const from = nodeById.get(selectedEdge.fromId);
              const to = nodeById.get(selectedEdge.toId);
              if (!from || !to) return null;
              const fg = nodeGeom(from, overrides);
              const tg = nodeGeom(to, overrides);
              const mx = (fg.x + fg.w + tg.x) / 2;
              const my = (fg.y + fg.h / 2 + (tg.y + tg.h / 2)) / 2;
              return (
                <span
                  className="absolute"
                  style={{
                    left: mx,
                    top: my,
                    zIndex: 9999,
                    transform: `translate(-50%, -170%) scale(${Math.min(2.5, Math.max(0.6, 1 / viewport.k))})`,
                  }}
                >
                  <span className="flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--accent)] bg-[var(--surface)] py-1 pl-3 pr-1 shadow-xl">
                    <span className="text-xs font-semibold text-[var(--accent)]">
                      已选中连线
                    </span>
                    <DisconnectEdgeButton
                      edge={selectedEdge}
                      ariaLabel={`断开连线「${from.title || "节点"}」到「${to.title || "节点"}」`}
                      onNotice={showNotice}
                      onDisconnected={() => setSelectedEdgeId(null)}
                    />
                  </span>
                </span>
              );
            })()}
          {nodes.map((node) => {
            const linkedPromptNodes = incomingFor(node.id, nodes, edges)
              .map((r) => r.from)
              .filter((n) => n.kind === "prompt");
            // Card-level split reminder; a node that already has its video
            // is not alarmed on the canvas (the panel still warns before a
            // regeneration).
            const durationWarning =
              node.kind === "video" && !node.mediaUrl && !isStitchedOutput(node)
                ? detectDurationWarning({
                    title: node.title,
                    body: node.body,
                    durationSec: node.meta.durationSec,
                    splitScope: node.meta.splitScope,
                    linkedPrompts: linkedPromptNodes,
                  })
                : null;
            return (
            <NodeCard
              key={node.id}
              node={node}
              genMode={imageGenModes[node.id]?.mode ?? null}
              modelLabel={
                node.kind === "image"
                  ? node.meta.imageModelPresetId != null
                    ? `模型：${
                        imageModelPresets.find((p) => p.id === node.meta.imageModelPresetId)
                          ?.name ?? (presetsQuery.isPending ? "预设模型" : "预设已删除")
                      }`
                    : "模型：自带模型"
                  : null
              }
              generateBar={
                node.kind === "image" || node.kind === "video" ? (
                  <CardGenerateBar
                    node={node}
                    queueItem={queueItemByNode.get(node.id) ?? null}
                    nodes={nodes}
                    edges={edges}
                    imageModelPresets={imageModelPresets}
                    presetsLoaded={!presetsQuery.isPending}
                    genMode={imageGenModes[node.id]?.mode ?? null}
                    inFlightMode={genInFlight[node.id]?.mode ?? null}
                    onGenInFlightChange={setGenInFlightMode}
                    onImageGenModeChange={setImageGenMode}
                    onNotice={showNotice}
                    onOpenModelPresets={() => setModelManagerTab("image")}
                    onSelectNode={(id) => {
                      setSelectedId(id);
                      setSelectedEdgeId(null);
                    }}
                    resolveDraft={() => resolveNodeDraft(node.id)}
                    flushDraft={() => flushNodeDraft(node.id)}
                    onRequestSplitDialog={(warning) => {
                      if (splitHost) {
                        showNotice("上一段的拆段处理还没结束，稍等一下再点");
                        return;
                      }
                      setSplitHost({ nodeId: node.id, warning });
                    }}
                    onRequestTextIgnoreDialog={() => {
                      if (textIgnoreHost) {
                        showNotice("上一个文生图提醒还没处理完，稍等一下再点");
                        return;
                      }
                      setTextIgnoreHost({ nodeId: node.id });
                    }}
                  />
                ) : null
              }
              queueItem={queueItemByNode.get(node.id) ?? null}
              durationWarning={durationWarning}
              linkedPromptTitles={linkedPromptNodes.map((n) => n.title || "提示词")}
              characterInfo={
                node.kind === "character"
                  ? {
                      refs: incomingFor(node.id, nodes, edges)
                        .filter(
                          (r) =>
                            r.from.kind === "reference" || r.from.kind === "image",
                        )
                        .map((r) => ({
                          title: r.from.title || "参考图",
                          role: refRoleOf(r.edge, r.from),
                          mediaUrl:
                            r.from.mediaUrl &&
                            r.from.contentType?.startsWith("image/")
                              ? r.from.mediaUrl
                              : null,
                        })),
                      targetCount: edges.filter(
                        (e) =>
                          e.fromId === node.id &&
                          nodes.some(
                            (n) =>
                              n.id === e.toId &&
                              (n.kind === "image" || n.kind === "video"),
                          ),
                      ).length,
                    }
                  : null
              }
              seamMode={seamModeFor(node, nodes, edges)}
              outgoingSeamLabel={(() => {
                const next = node.kind === "video" ? nextSegmentFor(node, nodes, edges) : null;
                if (!next) return null;
                const mode = seamModeFor(next, nodes, edges);
                return mode ? `出接缝：${seamLabelForMeta(next.meta, mode)}` : null;
              })()}
              oneTakeChip={oneTakeChipText(oneTakeStateFor(node, nodes, edges))}
              geom={nodeGeom(node, overrides)}
              selected={node.id === selectedId}
              highlighted={highlight?.id === node.id}
              highlightNonce={highlight?.nonce ?? 0}
              connectSource={node.id === connectFrom}
              onConnectStart={() => {
                setConnectFrom(node.id);
                setSelectedId(null);
                setSelectedEdgeId(null);
                showNotice("再点一个节点完成连线");
              }}
              onNotice={showNotice}
              onSelectNode={(id) => {
                setSelectedId(id);
                setSelectedEdgeId(null);
              }}
            />
            );
          })}
        </div>
      </div>

      {/* Canvas switcher + saved indicator */}
      <div className="absolute left-3 top-3 pt-safe">
        <button
          type="button"
          aria-label="切换画布"
          onClick={() => setManagerOpen(true)}
          className="flex max-w-[38vw] items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)]/92 px-3 py-2.5 shadow-lg backdrop-blur hover:bg-[var(--surface-2)] sm:max-w-[54vw] sm:px-3.5"
        >
          <Layers size={16} className="shrink-0 text-[var(--accent)]" />
          <span className="truncate text-sm font-medium">
            {canvas.data?.canvas.title ??
              canvasList.find((c) => c.id === effectiveCanvasId)?.title ??
              "画布"}
          </span>
          <ChevronDown size={15} className="shrink-0 text-[var(--dim)]" />
        </button>
      </div>
      <div className="absolute right-3 top-3 flex items-center gap-1.5 pt-safe sm:gap-2">
        <button
          type="button"
          aria-label={searchOpen ? "关闭节点搜索" : "打开节点搜索"}
          aria-expanded={searchOpen}
          onClick={() => setSearchOpen((prev) => !prev)}
          className={`flex items-center gap-1.5 rounded-full border px-2.5 py-2.5 sm:px-3 text-xs font-medium shadow-lg backdrop-blur ${
            searchOpen
              ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
              : "border-[var(--border)] bg-[var(--surface)]/92 hover:bg-[var(--surface-2)]"
          }`}
        >
          <Search size={14} className={`shrink-0 ${searchOpen ? "" : "text-[var(--accent)]"}`} />
          <span className="hidden min-[520px]:inline">搜索节点</span>
        </button>
        <button
          type="button"
          aria-label="参考图组管理"
          onClick={() => setGroupManagerOpen(true)}
          className="flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)]/92 px-2.5 py-2.5 sm:px-3 text-xs font-medium shadow-lg backdrop-blur hover:bg-[var(--surface-2)]"
        >
          <Images size={14} className="shrink-0 text-[var(--amber)]" />
          <span className="hidden min-[520px]:inline">参考图组</span>
          {referenceGroups.length > 0 && (
            <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
              {referenceGroups.length}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-label="模型配置"
          onClick={() => setModelManagerTab("image")}
          className="flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)]/92 px-2.5 py-2.5 sm:px-3 text-xs font-medium shadow-lg backdrop-blur hover:bg-[var(--surface-2)]"
        >
          <Cpu size={14} className="shrink-0 text-[var(--accent)]" />
          <span className="hidden min-[520px]:inline">模型</span>
          {imageModelPresets.length + visionModelPresets.length > 0 && (
            <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
              {imageModelPresets.length + visionModelPresets.length}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-label={`回收站${trashItems.length > 0 ? `，${trashItems.length}项可恢复` : ""}`}
          onClick={() => setTrashOpen(true)}
          className="flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)]/92 px-2.5 py-2.5 sm:px-3 text-xs font-medium shadow-lg backdrop-blur hover:bg-[var(--surface-2)]"
        >
          <Trash2 size={14} className="shrink-0 text-[var(--accent)]" />
          <span className="hidden min-[520px]:inline">回收站</span>
          {trashItems.length > 0 && (
            <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--on-accent)]">
              {trashItems.length}
            </span>
          )}
        </button>
        <div className="pointer-events-none hidden items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)]/92 px-3 py-2.5 text-xs text-[var(--dim)] shadow-lg backdrop-blur sm:flex">
          <Check size={14} className="shrink-0 text-[var(--cyan)]" />
          <span className="hidden sm:inline">已自动保存</span>
          <span className="hidden lg:inline">
            · {nodes.filter((n) => n.kind !== "frame").length} 个节点 · {edges.length} 条连线
          </span>
        </div>
      </div>

      {/* Zoom controls + minimap toggle (icon only, below fit-all).
          Auto-hides after a few idle seconds; double-tap blank canvas
          to summon it back. While hidden it is visibility:hidden +
          pointer-events-none, so it neither blocks canvas taps nor
          takes keyboard focus. */}
      <div
        className={`absolute left-3 top-1/2 flex flex-col items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)]/92 p-1 shadow-lg backdrop-blur transition-[transform,opacity,visibility] duration-300 motion-reduce:transition-none ${
          zoomControlsVisible ? "opacity-100" : "pointer-events-none invisible opacity-0"
        }`}
        style={{
          transform: `translate(${zoomControlsVisible ? "0%" : "-140%"}, -50%)`,
        }}
        onPointerEnter={() => {
          zoomControlsHovered.current = true;
          window.clearTimeout(zoomHideTimer.current);
        }}
        onPointerLeave={() => {
          zoomControlsHovered.current = false;
          scheduleZoomControlsHide(2500);
        }}
        onPointerDownCapture={() => scheduleZoomControlsHide()}
        onFocus={() => {
          zoomControlsFocused.current = true;
          window.clearTimeout(zoomHideTimer.current);
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            zoomControlsFocused.current = false;
            scheduleZoomControlsHide(2500);
          }
        }}
      >
        <button
          type="button"
          aria-label="放大"
          className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
          onClick={() => zoomBy(1.25)}
        >
          <Plus size={17} />
        </button>
        <span className="w-11 text-center text-[11px] tabular-nums text-[var(--dim)]">
          {Math.round(viewport.k * 100)}%
        </span>
        <button
          type="button"
          aria-label="缩小"
          className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
          onClick={() => zoomBy(0.8)}
        >
          <Minus size={17} />
        </button>
        <button
          type="button"
          aria-label="回到全部内容"
          className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
          onClick={() => fitView(nodes, true, true)}
        >
          <Maximize size={16} />
        </button>
        <span aria-hidden className="h-px w-5 bg-[var(--border)]" />
        <button
          type="button"
          aria-label={minimapCollapsed ? "展开小地图" : "收起小地图"}
          aria-expanded={!minimapCollapsed}
          className={`flex h-9 w-9 items-center justify-center rounded-full hover:bg-[var(--surface-2)] ${
            minimapCollapsed ? "" : "bg-[var(--surface-2)] text-[var(--cyan)]"
          }`}
          onClick={toggleMinimap}
        >
          <MapIcon size={16} />
        </button>
      </div>

      {searchOpen && (
        <NodeSearchPanel
          nodes={nodes}
          queueItemByNode={queueItemByNode}
          canvasTitle={
            canvas.data?.canvas.title ??
            canvasList.find((c) => c.id === effectiveCanvasId)?.title ??
            "当前画布"
          }
          selectedId={selectedId}
          onLocate={locateNode}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {/* Minimap panel, bottom-right above the add toolbar, only while
          expanded; its toggle is the icon button in the left zoom
          controls. Undo toasts and notices render above it (z-50) so
          it never covers them. Collapsed state is remembered across
          visits. */}
      {!minimapCollapsed && (
        <div className="absolute bottom-0 right-3 z-30 pb-safe">
          <div className="mb-[92px]">
            <MiniMap
              nodes={nodes}
              overrides={overrides}
              viewport={viewport}
              containerSize={containerSize}
              selectedId={selectedId}
              highlightId={highlight?.id ?? null}
              onPanTo={panToWorldCenter}
            />
          </div>
        </div>
      )}

      {connectFrom != null && (
        <div className="absolute left-1/2 top-16 flex -translate-x-1/2 items-center gap-3 rounded-full bg-[var(--accent)] px-4 py-2 text-sm text-[var(--on-accent)] shadow-xl">
          点目标节点完成连线
          <button
            type="button"
            className="font-medium underline underline-offset-2"
            onClick={() => setConnectFrom(null)}
          >
            取消
          </button>
        </div>
      )}

      {/* Add-node toolbar */}
      <div className="absolute bottom-0 left-1/2 -translate-x-1/2 pb-safe">
        <div className="mb-3 flex items-center gap-1 rounded-2xl border border-[var(--border)] bg-[var(--surface)]/95 p-1.5 shadow-xl backdrop-blur">
          <AddButton label="提示词" icon={<Type size={17} />} onClick={() => addNode("prompt")} />
          <AddButton label="参考图" icon={<ImagePlus size={17} />} onClick={() => addNode("reference")} />
          <AddButton label="人物档案" icon={<User size={17} />} onClick={() => addNode("character")} />
          <AddButton label="图片" icon={<Sparkles size={17} />} onClick={() => addNode("image")} />
          <AddButton label="视频段" icon={<Clapperboard size={17} />} onClick={() => addNode("video")} />
          <AddButton label="便签" icon={<StickyNote size={17} />} onClick={() => addNode("note")} />
          <AddButton label="分组框" icon={<Frame size={17} />} onClick={() => addNode("frame")} />
        </div>
      </div>

      {canvas.isPending && (
        <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-[var(--dim)]">
          <Loader2 size={18} className="animate-spin" /> 打开画布…
        </div>
      )}
      {canvas.isError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-sm text-[var(--dim)]">画布没打开，可能是连接断了。</p>
          <button
            type="button"
            className="rounded-full bg-[var(--accent)] px-5 py-2 text-sm font-medium text-[var(--on-accent)]"
            onClick={() => canvas.refetch()}
          >
            重新打开
          </button>
        </div>
      )}

      {isEmpty &&
        canvasList.length > 1 &&
        effectiveCanvasId != null &&
        !dismissedEmptyIds.has(effectiveCanvasId) && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 pl-[84px] sm:pl-6">
            <div className="text-center">
              <p className="font-display text-xl">空白画布</p>
              <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">
                从下方添加提示词、参考图或视频段，也可以把图片拖进来。所有改动都会自动保存，
                其他画布在左上角切换。
              </p>
              <button
                type="button"
                disabled={seed.isPending}
                className="pointer-events-auto mt-4 rounded-full border border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 text-sm font-medium shadow disabled:opacity-60"
                onClick={() => seed.mutate()}
              >
                把示例工作流载入这张画布
              </button>
            </div>
          </div>
        )}

      {isEmpty &&
        canvasList.length <= 1 &&
        effectiveCanvasId != null &&
        !dismissedEmptyIds.has(effectiveCanvasId) && (
        <div className="absolute inset-0 flex items-center justify-center px-5">
          <div className="w-full max-w-md rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-2xl">
            <h1 className="font-display text-2xl leading-snug">把图片和视频的生成，铺在一张画布上</h1>
            <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
              提示词节点连到视频段上，生成就按它的全文来；参考图连到视频段上，标明谁只锁脸、谁只锁服装、谁只锁背景；每段最长约30秒，30秒以内整段生成，更长的拆成一段段节点，
              用「接上一段」串起来。每个接缝单独定承接方式：一镜到底尾帧承接或智能切镜，可混排；段内可标无切镜区间。
              所有节点、连线和生成结果都保存在这个专属空间里。
            </p>
            <button
              type="button"
              disabled={seed.isPending}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-5 py-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
              onClick={() => seed.mutate()}
            >
              {seed.isPending ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
              载入示例工作流
            </button>
            <p className="mt-2 text-center text-xs text-[var(--dim)]">
              提示词、参考图占位、示例图片与两段示例视频，含连线和拆段规则
            </p>
            <button
              type="button"
              className="mt-4 w-full rounded-full border border-[var(--border)] px-5 py-3 text-sm"
              onClick={() =>
                effectiveCanvasId != null &&
                setDismissedEmptyIds((prev) => new Set(prev).add(effectiveCanvasId))
              }
            >
              从空白画布开始
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="absolute bottom-24 left-1/2 z-50 w-max max-w-[92vw] -translate-x-1/2 rounded-2xl bg-[var(--text)] px-4 py-2 text-center text-sm leading-relaxed text-[var(--bg)] shadow-xl"
        >
          {notice}
        </div>
      )}

      {undoToasts.length > 0 && (
        <div className="absolute bottom-24 left-1/2 z-50 flex w-max max-w-[94vw] -translate-x-1/2 flex-col items-center gap-2">
          {undoToasts.map((toast) => (
            <div
              key={toast.id}
              role="status"
              className="flex max-w-full items-center gap-2 rounded-2xl bg-[var(--text)] py-2 pl-4 pr-2 text-sm leading-relaxed text-[var(--bg)] shadow-xl"
            >
              <span className="min-w-0">{toast.message}</span>
              <button
                type="button"
                aria-label={toast.needsDependencyRestore ? "一并恢复" : "撤销删除"}
                disabled={toast.busy}
                className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
                style={{ minHeight: 34 }}
                onClick={() =>
                  void restoreTrashItem(
                    toast.trashId,
                    toast.needsDependencyRestore === true,
                    toast.id,
                  )
                }
              >
                {toast.busy ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Undo2 size={14} />
                )}
                {toast.needsDependencyRestore ? "一并恢复" : "撤销"}
              </button>
              <button
                type="button"
                aria-label="关闭删除提示"
                disabled={toast.busy}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full opacity-70 hover:opacity-100 disabled:opacity-40"
                style={{ minHeight: 32 }}
                onClick={() => dismissUndoToast(toast.id)}
              >
                <X size={15} />
              </button>
            </div>
          ))}
        </div>
      )}

      {managerOpen && (
        <CanvasManager
          canvases={canvasList}
          currentId={effectiveCanvasId}
          currentEmpty={isEmpty}
          seedPending={seed.isPending}
          onSeed={() => seed.mutate()}
          onSwitch={switchCanvas}
          onClose={() => setManagerOpen(false)}
          onNotice={showNotice}
        />
      )}

      {modelManagerTab && (
        <ModelPresetManager
          initialTab={modelManagerTab}
          imagePresets={imageModelPresets}
          visionPresets={visionModelPresets}
          onClose={() => setModelManagerTab(null)}
          onNotice={showNotice}
        />
      )}

      {groupManagerOpen && effectiveCanvasId != null && (
        <ReferenceGroupManager
          canvasId={effectiveCanvasId}
          canvasTitle={canvas.data?.canvas.title ?? "当前画布"}
          groups={referenceGroups}
          nodes={nodes}
          onClose={() => setGroupManagerOpen(false)}
          onNotice={showNotice}
          onSelectNode={(id) => {
            setGroupManagerOpen(false);
            setSelectedId(id);
            setSelectedEdgeId(null);
          }}
        />
      )}

      {trashOpen && (
        <TrashManager
          items={trashItems}
          loading={trashQuery.isPending}
          error={trashQuery.isError}
          onRetry={() => void trashQuery.refetch()}
          onClose={() => setTrashOpen(false)}
          onRestore={(item, restoreDependencies) =>
            restoreTrashItem(item.id, restoreDependencies)
          }
          onPurge={(item) => purgeTrashItem(item.id)}
        />
      )}

      {selected && (
        <Inspector
          key={`${selected.id}-${selected.kind}`}
          node={selected}
          genMode={imageGenModes[selected.id]?.mode ?? null}
          onImageGenModeChange={setImageGenMode}
          inFlightMode={genInFlight[selected.id]?.mode ?? null}
          onGenInFlightChange={setGenInFlightMode}
          onDraftChange={registerInspectorDraft}
          autoFocusBody={focusBodyNodeId === selected.id}
          onAutoFocusBodyDone={() => setFocusBodyNodeId(null)}
          nodes={nodes}
          edges={edges}
          generationQueues={generationQueues}
          referenceGroups={referenceGroups}
          onOpenReferenceGroups={() => setGroupManagerOpen(true)}
          imageModelPresets={imageModelPresets}
          presetsLoaded={!presetsQuery.isPending}
          onOpenModelPresets={() => setModelManagerTab("image")}
          visionModelPresets={visionModelPresets}
          visionPresetsLoaded={!visionPresetsQuery.isPending}
          selectedVisionPresetId={selectedVisionPresetId}
          onSelectVisionPreset={selectVisionPreset}
          onOpenVisionModelPresets={() => setModelManagerTab("vision")}
          onClose={() => setSelectedId(null)}
          onNotice={showNotice}
          onConnectStart={() => {
            setConnectFrom(selected.id);
            setSelectedId(null);
            showNotice("再点一个节点完成连线");
          }}
          onDelete={() => deleteNode.mutate(selected.id)}
          onSelectNode={(id) => {
            setSelectedId(id);
            setSelectedEdgeId(null);
          }}
        />
      )}
      {splitHost &&
        (() => {
          const hostNode = nodeById.get(splitHost.nodeId);
          if (!hostNode || hostNode.kind !== "video") return null;
          return (
            <SplitDialogHost
              key={hostNode.id}
              node={hostNode}
              nodes={nodes}
              edges={edges}
              imageModelPresets={imageModelPresets}
              presetsLoaded={!presetsQuery.isPending}
              genMode={imageGenModes[hostNode.id]?.mode ?? null}
              inFlightMode={genInFlight[hostNode.id]?.mode ?? null}
              onGenInFlightChange={setGenInFlightMode}
              onImageGenModeChange={setImageGenMode}
              onNotice={showNotice}
              onOpenModelPresets={() => setModelManagerTab("image")}
              onSelectNode={(id) => {
                setSelectedId(id);
                setSelectedEdgeId(null);
              }}
              resolveDraft={() => resolveNodeDraft(hostNode.id)}
              flushDraft={() => flushNodeDraft(hostNode.id)}
              warning={splitHost.warning}
              onReturnToEdit={() => {
                setSelectedId(hostNode.id);
                setSelectedEdgeId(null);
                setFocusBodyNodeId(hostNode.id);
              }}
              onFinished={() => setSplitHost(null)}
            />
          );
        })()}
      {textIgnoreHost &&
        (() => {
          const hostNode = nodeById.get(textIgnoreHost.nodeId);
          if (!hostNode || hostNode.kind !== "image") return null;
          return (
            <TextIgnoreDialogHost
              key={hostNode.id}
              node={hostNode}
              nodes={nodes}
              edges={edges}
              imageModelPresets={imageModelPresets}
              presetsLoaded={!presetsQuery.isPending}
              genMode={imageGenModes[hostNode.id]?.mode ?? null}
              inFlightMode={genInFlight[hostNode.id]?.mode ?? null}
              onGenInFlightChange={setGenInFlightMode}
              onImageGenModeChange={setImageGenMode}
              onNotice={showNotice}
              onOpenModelPresets={() => setModelManagerTab("image")}
              onSelectNode={(id) => {
                setSelectedId(id);
                setSelectedEdgeId(null);
              }}
              resolveDraft={() => resolveNodeDraft(hostNode.id)}
              flushDraft={() => flushNodeDraft(hostNode.id)}
              onFinished={() => setTextIgnoreHost(null)}
            />
          );
        })()}
      {selectedEdge && !selected && (
        <EdgeInspector
          key={selectedEdge.id}
          edge={selectedEdge}
          fromTitle={nodeById.get(selectedEdge.fromId)?.title ?? ""}
          toTitle={nodeById.get(selectedEdge.toId)?.title ?? ""}
          onClose={() => setSelectedEdgeId(null)}
          onNotice={showNotice}
        />
      )}
    </div>
  );
}

/**
 * 小地图： every live node as a kind-colored thumbnail rectangle plus
 * the current viewport frame, bottom-right. Rendered only while
 * expanded; the toggle lives in the left zoom controls. Click or
 * drag pans the canvas (zoom kept). Bounds cover all nodes and the
 * visible area, so the viewport frame is always on the map. Node
 * moves (drag overrides) and add/delete flow in through props, so
 * it stays live.
 */
function MiniMap({
  nodes,
  overrides,
  viewport,
  containerSize,
  selectedId,
  highlightId,
  onPanTo,
}: {
  nodes: CanvasNode[];
  overrides: Record<number, Override>;
  viewport: Viewport;
  containerSize: { w: number; h: number };
  selectedId: number | null;
  highlightId: number | null;
  onPanTo: (worldX: number, worldY: number) => void;
}) {
  const mapRef = useRef<HTMLDivElement>(null);
  const [mapSize, setMapSize] = useState({ w: 0, h: 0 });
  const draggingRef = useRef(false);

  useEffect(() => {
    const el = mapRef.current;
    if (!el) return;
    const update = () => setMapSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // World-space visible rectangle from the viewport transform.
  const visible = {
    x: -viewport.x / viewport.k,
    y: -viewport.y / viewport.k,
    w: containerSize.w / viewport.k,
    h: containerSize.h / viewport.k,
  };
  const geoms = nodes.map((node) => ({ node, geom: nodeGeom(node, overrides) }));
  let minX = visible.x;
  let minY = visible.y;
  let maxX = visible.x + visible.w;
  let maxY = visible.y + visible.h;
  for (const { geom } of geoms) {
    minX = Math.min(minX, geom.x);
    minY = Math.min(minY, geom.y);
    maxX = Math.max(maxX, geom.x + geom.w);
    maxY = Math.max(maxY, geom.y + geom.h);
  }
  const padX = Math.max(60, (maxX - minX) * 0.04);
  const padY = Math.max(60, (maxY - minY) * 0.04);
  minX -= padX;
  minY -= padY;
  maxX += padX;
  maxY += padY;
  const scale =
    mapSize.w > 0 && mapSize.h > 0
      ? Math.min(mapSize.w / (maxX - minX), mapSize.h / (maxY - minY))
      : 0;
  const offsetX = (mapSize.w - (maxX - minX) * scale) / 2;
  const offsetY = (mapSize.h - (maxY - minY) * scale) / 2;
  const toMap = (worldX: number, worldY: number) => ({
    x: offsetX + (worldX - minX) * scale,
    y: offsetY + (worldY - minY) * scale,
  });

  const panFromPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = mapRef.current;
    if (!el || scale <= 0) return;
    const rect = el.getBoundingClientRect();
    const worldX = minX + (e.clientX - rect.left - offsetX) / scale;
    const worldY = minY + (e.clientY - rect.top - offsetY) / scale;
    onPanTo(worldX, worldY);
  };

  const visiblePos = toMap(visible.x, visible.y);
  return (
    <section
      aria-label="小地图"
      className="w-[168px] overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]/94 shadow-xl backdrop-blur sm:w-[212px]"
    >
      <div
        ref={mapRef}
        role="application"
        aria-label={`小地图，共${nodes.length}个节点，点击或拖动平移画布`}
        className="canvas-bg relative mx-2 mt-2 h-[104px] touch-none select-none overflow-hidden rounded-xl border border-[var(--border)] sm:h-[132px]"
        style={{ backgroundSize: "14px 14px", cursor: "pointer" }}
        onPointerDown={(e) => {
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          panFromPointer(e);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current) panFromPointer(e);
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      >
        {scale > 0 &&
          [...geoms]
            .sort((a, b) => a.node.z - b.node.z)
            .map(({ node, geom }) => {
              const pos = toMap(geom.x, geom.y);
              const isFrame = node.kind === "frame";
              const emphasized = node.id === selectedId || node.id === highlightId;
              return (
                <span
                  key={node.id}
                  aria-hidden
                  className="pointer-events-none absolute rounded-[3px]"
                  style={{
                    left: pos.x,
                    top: pos.y,
                    width: Math.max(3, geom.w * scale),
                    height: Math.max(3, geom.h * scale),
                    background: isFrame ? "transparent" : MINIMAP_COLOR[node.kind],
                    opacity: isFrame ? 1 : emphasized ? 1 : 0.72,
                    border: isFrame
                      ? `1.5px dashed ${emphasized ? "var(--accent)" : "var(--dim)"}`
                      : emphasized
                        ? "2px solid var(--accent)"
                        : "1px solid color-mix(in srgb, var(--text) 18%, transparent)",
                    zIndex: isFrame ? 0 : 1,
                  }}
                />
              );
            })}
        {scale > 0 && containerSize.w > 0 && (
          <span
            aria-hidden
            className="pointer-events-none absolute rounded-[4px] border-2 border-[var(--accent)] bg-[var(--accent)]/10"
            style={{
              left: visiblePos.x,
              top: visiblePos.y,
              width: Math.max(6, visible.w * scale),
              height: Math.max(6, visible.h * scale),
              zIndex: 2,
            }}
          />
        )}
        {nodes.length === 0 && (
          <span className="absolute inset-0 flex items-center justify-center text-xs text-[var(--dim)]">
            暂无节点
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 px-2.5 py-1.5" aria-hidden>
        {KIND_ORDER.map((kind) => (
          <span key={kind} className="flex items-center gap-1 text-[10px] text-[var(--dim)]">
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ background: MINIMAP_COLOR[kind] }}
            />
            {KIND_LABEL[kind]}
          </span>
        ))}
      </div>
    </section>
  );
}

/**
 * 节点搜索： expandable panel under the top bar (full-width on phones,
 * a right-side card on desktop) searching the current canvas's live
 * nodes by title, body keywords, kind and status — trash never
 * appears because the canvas query excludes it. Results recompute
 * from the live node list, so adds/deletes/moves and canvas switches
 * re-scope instantly. Picking a result locates + selects the node.
 */
function NodeSearchPanel({
  nodes,
  queueItemByNode,
  canvasTitle,
  selectedId,
  onLocate,
  onClose,
}: {
  nodes: CanvasNode[];
  queueItemByNode: Map<number, QueueItem>;
  canvasTitle: string;
  selectedId: number | null;
  onLocate: (node: CanvasNode) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<Kind | "all">("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const hits = useMemo(
    () => searchNodes(nodes, queueItemByNode, query, kindFilter),
    [nodes, queueItemByNode, query, kindFilter],
  );
  const shown = hits.slice(0, 60);
  const kindCounts = useMemo(() => {
    const counts = new Map<Kind, number>();
    for (const node of nodes) counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
    return counts;
  }, [nodes]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, kindFilter]);

  const pick = (hit: SearchHit | undefined) => {
    if (hit) onLocate(hit.node);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length === 0) return;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = (activeIndex + delta + shown.length) % shown.length;
      setActiveIndex(next);
      listRef.current
        ?.querySelector(`[data-search-index="${next}"]`)
        ?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(shown[activeIndex] ?? shown[0]);
    }
  };

  const renderHighlighted = (text: string) =>
    highlightSegments(text, query).map((segment, i) =>
      segment.hit ? (
        <mark
          key={i}
          className="rounded-sm bg-[var(--amber)]/35 px-px text-inherit"
        >
          {segment.text}
        </mark>
      ) : (
        <span key={i}>{segment.text}</span>
      ),
    );

  return (
    <div className="absolute inset-x-3 top-0 z-40 pt-safe sm:left-auto sm:right-3 sm:w-[400px]">
      <section
        aria-label="节点搜索"
        className="mt-[62px] flex max-h-[72dvh] flex-col overflow-hidden rounded-3xl border border-[var(--border)] bg-[var(--surface)]/97 shadow-2xl backdrop-blur"
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-2 px-3.5 pb-2 pt-3.5">
          <Search size={17} className="shrink-0 text-[var(--accent)]" aria-hidden />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索节点关键词"
            placeholder="搜标题、正文、类型或状态，如：街道 / 视频段 / 未生成"
            className="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-[var(--dim)]"
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索关键词"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface-2)]"
              style={{ minHeight: 32 }}
            >
              <X size={15} />
            </button>
          )}
          <button
            type="button"
            aria-label="关闭节点搜索面板"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface-2)]"
            style={{ minHeight: 32 }}
          >
            <ChevronUp size={17} />
          </button>
        </div>
        <div
          className="flex gap-1.5 overflow-x-auto px-3.5 pb-2.5"
          role="group"
          aria-label="按节点类型筛选"
        >
          <button
            type="button"
            aria-pressed={kindFilter === "all"}
            onClick={() => setKindFilter("all")}
            className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${
              kindFilter === "all"
                ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                : "border-[var(--border)] bg-[var(--surface-2)] text-[var(--dim)]"
            }`}
            style={{ minHeight: 30 }}
          >
            全部 {nodes.length}
          </button>
          {KIND_ORDER.map((kind) => (
            <button
              key={kind}
              type="button"
              aria-pressed={kindFilter === kind}
              aria-label={`只看${KIND_LABEL[kind]}节点`}
              onClick={() => setKindFilter(kindFilter === kind ? "all" : kind)}
              className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${
                kindFilter === kind
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                  : "border-[var(--border)] bg-[var(--surface-2)] text-[var(--dim)]"
              }`}
              style={{ minHeight: 30 }}
            >
              <span
                className="h-2 w-2 rounded-full"
                style={{ background: MINIMAP_COLOR[kind] }}
                aria-hidden
              />
              {KIND_LABEL[kind]} {kindCounts.get(kind) ?? 0}
            </button>
          ))}
        </div>
        <p className="border-t border-[var(--border)] px-3.5 py-2 text-xs text-[var(--dim)]" role="status">
          {nodes.length === 0
            ? `「${canvasTitle}」还没有节点`
            : query.trim() || kindFilter !== "all"
              ? `在「${canvasTitle}」中找到 ${hits.length} 个节点${hits.length > shown.length ? `，只显示前 ${shown.length} 个，缩小关键词看更多` : ""} · 回收站里的不出现`
              : `「${canvasTitle}」共 ${nodes.length} 个节点，输入关键词或选类型筛选 · 回收站里的不出现`}
        </p>
        {hits.length === 0 ? (
          <div className="px-5 py-8 text-center">
            <p className="text-[15px] font-medium">没有找到匹配的节点</p>
            <p className="mx-auto mt-1.5 max-w-[280px] text-sm leading-relaxed text-[var(--dim)]">
              {nodes.length === 0
                ? "这张画布是空的，先从下方添加节点，或切换到其他画布再搜。"
                : "换个关键词试试，也可以搜类型（如「视频段」）或状态（如「未生成」「生成失败」），或清除下面的筛选。"}
            </p>
            {(query || kindFilter !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setKindFilter("all");
                  inputRef.current?.focus();
                }}
                className="mt-4 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2 text-sm font-medium"
              >
                清除关键词和类型筛选
              </button>
            )}
          </div>
        ) : (
          <ul
            ref={listRef}
            aria-label="搜索结果"
            className="min-h-0 flex-1 overflow-y-auto pb-2"
          >
            {shown.map((hit, index) => {
              const { node } = hit;
              const active = index === activeIndex;
              return (
                <li key={node.id}>
                  <button
                    type="button"
                    data-search-index={index}
                    aria-label={`定位到${KIND_LABEL[node.kind]}节点「${node.title || "未命名"}」，状态${hit.statusLabel}`}
                    onClick={() => pick(hit)}
                    onMouseEnter={() => setActiveIndex(index)}
                    className={`block w-full px-3.5 py-2.5 text-left ${
                      active ? "bg-[var(--surface-2)]" : ""
                    } ${node.id === selectedId ? "shadow-[inset_3px_0_0_var(--accent)]" : ""}`}
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ background: MINIMAP_COLOR[node.kind] }}
                        aria-hidden
                      />
                      <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--dim)]">
                        {node.meta.isStitchedOutput ? "拼接成片" : KIND_LABEL[node.kind]}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
                        {renderHighlighted(node.title || "未命名")}
                      </span>
                      <span
                        className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium ${
                          hit.statusLabel === "生成失败"
                            ? "bg-[var(--accent)]/12 text-[var(--accent)]"
                            : hit.statusLabel.includes("生成中") || hit.statusLabel === "排队中"
                              ? "bg-[var(--cyan)]/15 text-[var(--cyan)]"
                              : "bg-[var(--surface-2)] text-[var(--dim)]"
                        }`}
                      >
                        {hit.statusLabel}
                      </span>
                      <Crosshair size={14} className="shrink-0 text-[var(--dim)]" aria-hidden />
                    </span>
                    <span className="mt-1 line-clamp-2 block pl-4 text-xs leading-relaxed text-[var(--dim)]">
                      {renderHighlighted(hit.snippet)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

/**
 * 回收站： every soft-deleted node/edge/version/group/preset, newest
 * first, with owning canvas and deletion time. Restore brings the item
 * back exactly (an edge whose endpoint node is also here restores
 * together with it, never dangling); 彻底删除 needs confirmation and is
 * the only point media is really cleaned. Nothing auto-empties.
 */
function TrashManager({
  items,
  loading,
  error,
  onRetry,
  onClose,
  onRestore,
  onPurge,
}: {
  items: TrashItem[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onClose: () => void;
  onRestore: (item: TrashItem, restoreDependencies: boolean) => Promise<boolean>;
  onPurge: (item: TrashItem) => Promise<boolean>;
}) {
  const [confirmPurgeId, setConfirmPurgeId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const run = async (item: TrashItem, action: () => Promise<boolean>) => {
    if (busyId != null) return;
    setBusyId(item.id);
    try {
      const ok = await action();
      if (ok) setConfirmPurgeId(null);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="absolute inset-0 z-50 flex items-end justify-center bg-black/35 sm:items-center sm:p-6"
      onClick={onClose}
      role="presentation"
    >
      <section
        aria-label="回收站"
        className="max-h-[90%] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display flex items-center gap-2 text-xl leading-snug">
              <Trash2 size={19} className="text-[var(--accent)]" />
              回收站
              {items.length > 0 && (
                <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs font-medium text-[var(--dim)]">
                  {items.length} 项
                </span>
              )}
              <Hint label="回收站">
                删除的节点、连线、单版结果、参考图组和预设模型先放这里，刷新或重开画布也能恢复原样。
                不会自动清空；彻底删除后不能恢复，媒体文件到那时才真正清理。整张画布删除不进回收站，删了不可恢复。
              </Hint>
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭回收站"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        {loading ? (
          <p className="mt-4 flex items-center gap-2 text-sm text-[var(--dim)]">
            <Loader2 size={15} className="animate-spin" /> 正在打开回收站…
          </p>
        ) : error ? (
          <div className="mt-4">
            <p role="alert" className="text-sm text-[var(--accent)]">
              回收站没加载出来，里面的东西不受影响。
            </p>
            <button
              type="button"
              className="mt-2 rounded-full border border-[var(--border)] px-4 py-2 text-sm font-semibold"
              onClick={onRetry}
            >
              重新加载回收站
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="mt-4 rounded-2xl border border-dashed border-[var(--border)] px-4 py-5 text-center text-sm leading-relaxed text-[var(--dim)]">
            回收站是空的。
          </p>
        ) : (
          <ul className="mt-4 space-y-2 pb-safe" aria-label="回收站列表">
            {items.map((item) => {
              const busy = busyId === item.id;
              const confirming = confirmPurgeId === item.id;
              return (
                <li
                  key={item.id}
                  className="rounded-2xl border border-[var(--border)] p-3.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
                      {item.title}
                    </span>
                    <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-semibold text-[var(--dim)]">
                      {item.typeLabel}
                    </span>
                    <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                      {item.canvasTitle ?? "全部画布共用"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    {item.detail} · 删除于 {formatVersionTime(item.deletedAt)}
                  </p>
                  {item.dependencies.length > 0 && (
                    <p className="mt-1.5 rounded-xl bg-[var(--amber)]/12 px-2.5 py-2 text-xs leading-relaxed text-[var(--amber)]">
                      {item.kind === "edge"
                        ? `端点节点${item.dependencies.map((d) => `「${d.title}」`).join("、")}也在回收站里。可以一并恢复节点和连线，或先在下面单独恢复节点；不会恢复出悬空连线。`
                        : `所属节点${item.dependencies.map((d) => `「${d.title}」`).join("、")}也在回收站里。可以一并恢复节点和这一版，或先单独恢复节点。`}
                    </p>
                  )}
                  {item.blockedReason && (
                    <p className="mt-1.5 rounded-xl bg-[var(--accent)]/10 px-2.5 py-2 text-xs leading-relaxed text-[var(--accent)]">
                      {item.blockedReason}
                    </p>
                  )}
                  {confirming ? (
                    <div className="mt-2.5 rounded-xl border border-[var(--accent)] bg-[var(--accent)]/8 p-3">
                      <p className="text-sm leading-relaxed">
                        彻底删除「{item.title}」？之后不能恢复
                        {item.kind === "node"
                          ? "，它的连线和全部版本历史一起删掉"
                          : ""}
                        ，它独占的媒体文件会真正清理。
                      </p>
                      <div className="mt-2.5 flex gap-2">
                        <button
                          type="button"
                          aria-label={`确认彻底删除「${item.title}」`}
                          disabled={busy}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
                          onClick={() => void run(item, () => onPurge(item))}
                        >
                          {busy ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <Trash2 size={14} />
                          )}
                          确认彻底删除
                        </button>
                        <button
                          type="button"
                          aria-label="取消彻底删除"
                          disabled={busy}
                          className="rounded-full border border-[var(--border)] px-4 py-2.5 text-sm disabled:opacity-60"
                          onClick={() => setConfirmPurgeId(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2.5 flex gap-2">
                      <button
                        type="button"
                        aria-label={
                          item.dependencies.length > 0
                            ? `一并恢复「${item.title}」和它的节点`
                            : `恢复「${item.title}」`
                        }
                        disabled={busy || !item.canRestore}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                        onClick={() =>
                          void run(item, () =>
                            onRestore(item, item.dependencies.length > 0),
                          )
                        }
                      >
                        {busy ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <Undo2 size={14} />
                        )}
                        {item.dependencies.length > 0 ? "一并恢复" : "恢复"}
                      </button>
                      <button
                        type="button"
                        aria-label={`彻底删除「${item.title}」`}
                        disabled={busy}
                        className="flex items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3.5 py-2.5 text-sm font-medium text-[var(--accent)] disabled:opacity-60"
                        onClick={() => setConfirmPurgeId(item.id)}
                      >
                        <Trash2 size={14} /> 彻底删除
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function formatCanvasDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function CanvasManager({
  canvases,
  currentId,
  currentEmpty,
  seedPending,
  onSeed,
  onSwitch,
  onClose,
  onNotice,
}: {
  canvases: CanvasInfo[];
  currentId: number | null;
  currentEmpty: boolean;
  seedPending: boolean;
  onSeed: () => void;
  onSwitch: (id: number) => void;
  onClose: () => void;
  onNotice: NoticeFn;
}) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries();
  const [newTitle, setNewTitle] = useState("");
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameTitle, setRenameTitle] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const onError = (e: unknown) => onNotice(e instanceof Error ? e.message : "操作失败，再试一次");

  const create = useMutation({
    mutationFn: () => api.createCanvas({ title: newTitle.trim() }),
    onSuccess: (r) => {
      invalidate();
      onSwitch(r.id);
      onNotice(`已新建「${r.title}」，原来的画布都保存着，左上角可切换`);
    },
    onError,
  });
  const rename = useMutation({
    mutationFn: (args: { id: number; title: string }) => api.renameCanvas(args),
    onSuccess: () => {
      invalidate();
      setRenamingId(null);
      onNotice("画布已改名并保存");
    },
    onError,
  });
  const duplicate = useMutation({
    mutationFn: (id: number) => api.duplicateCanvas({ id }),
    onSuccess: (r) => {
      invalidate();
      onSwitch(r.id);
      onNotice(`已复制为「${r.title}」`);
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteCanvas({ id }),
    onSuccess: (_r, id) => {
      invalidate();
      setConfirmDeleteId(null);
      onNotice("画布已彻底删除，不可恢复");
      if (id === currentId) {
        const next = canvases.find((c) => c.id !== id);
        if (next) onSwitch(next.id);
        else onClose();
      }
    },
    onError,
  });

  return (
    <div
      className="absolute inset-0 z-50 flex items-end justify-center bg-black/35 sm:items-center sm:p-6"
      onClick={onClose}
      role="presentation"
    >
      <section
        aria-label="我的画布"
        className="max-h-[88%] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-xl leading-snug">我的画布</h2>
          </div>
          <button
            type="button"
            aria-label="关闭画布列表"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 flex gap-2">
          <input
            aria-label="新画布名称"
            {...FIELDS.createCanvas.title}
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !create.isPending) create.mutate();
            }}
            placeholder="新画布名称（可不填）"
            className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2.5 text-sm outline-none focus:border-[var(--accent)]"
          />
          <button
            type="button"
            disabled={create.isPending}
            className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
            onClick={() => create.mutate()}
          >
            {create.isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
            新建画布
          </button>
        </div>

        <ul className="mt-4 space-y-2 pb-safe">
          {canvases.map((c) => {
            const isCurrent = c.id === currentId;
            if (renamingId === c.id) {
              return (
                <li
                  key={c.id}
                  className="flex items-center gap-2 rounded-2xl border border-[var(--accent)] bg-[var(--surface-2)] p-2.5"
                >
                  <input
                    aria-label={`画布「${c.title}」的新名称`}
                    {...FIELDS.renameCanvas.title}
                    value={renameTitle}
                    autoFocus
                    onChange={(e) => setRenameTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && renameTitle.trim()) {
                        rename.mutate({ id: c.id, title: renameTitle.trim() });
                      }
                    }}
                    className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={rename.isPending || !renameTitle.trim()}
                    className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
                    onClick={() => rename.mutate({ id: c.id, title: renameTitle.trim() })}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    className="shrink-0 rounded-full border border-[var(--border)] px-3.5 py-2 text-sm"
                    onClick={() => setRenamingId(null)}
                  >
                    取消
                  </button>
                </li>
              );
            }
            if (confirmDeleteId === c.id) {
              return (
                <li
                  key={c.id}
                  className="rounded-2xl border border-[var(--accent)] bg-[var(--accent)]/8 p-3.5"
                >
                  <p className="text-sm leading-relaxed">
                    删除「{c.title}」？这张画布上的 {c.nodeCount} 个节点、生成结果，
                    以及回收站里属于这张画布的内容会一起彻底删掉，其他画布不受影响。
                    整张画布删除不进回收站，删了不可恢复。
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={remove.isPending}
                      className="flex-1 rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
                      onClick={() => remove.mutate(c.id)}
                    >
                      确认删除这张画布
                    </button>
                    <button
                      type="button"
                      className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </button>
                  </div>
                </li>
              );
            }
            return (
              <li
                key={c.id}
                className={`flex items-center gap-1 rounded-2xl border p-2 pl-3.5 ${
                  isCurrent
                    ? "border-[var(--accent)] bg-[var(--surface-2)]"
                    : "border-[var(--border)]"
                }`}
              >
                <button
                  type="button"
                  aria-label={isCurrent ? `当前画布「${c.title}」` : `打开画布「${c.title}」`}
                  className="min-w-0 flex-1 py-1 text-left"
                  onClick={() => (isCurrent ? onClose() : onSwitch(c.id))}
                >
                  <span className="flex items-center gap-2">
                    <span className="truncate text-[15px] font-medium">{c.title}</span>
                    {isCurrent && (
                      <span className="shrink-0 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-semibold text-[var(--on-accent)]">
                        当前
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--dim)]">
                    {c.nodeCount} 个节点 · {formatCanvasDate(c.updatedAt)} 修改
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`重命名画布「${c.title}」`}
                  title="重命名"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
                  onClick={() => {
                    setRenamingId(c.id);
                    setRenameTitle(c.title);
                  }}
                >
                  <Pencil size={15} />
                </button>
                <button
                  type="button"
                  aria-label={`复制画布「${c.title}」`}
                  title="复制整张画布"
                  disabled={duplicate.isPending}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)] disabled:opacity-60"
                  onClick={() => duplicate.mutate(c.id)}
                >
                  <Copy size={15} />
                </button>
                <button
                  type="button"
                  aria-label={`删除画布「${c.title}」`}
                  title={canvases.length <= 1 ? "至少保留一张画布" : "删除这张画布"}
                  disabled={canvases.length <= 1}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--accent)] disabled:opacity-35"
                  onClick={() => setConfirmDeleteId(c.id)}
                >
                  <Trash2 size={15} />
                </button>
              </li>
            );
          })}
        </ul>

        {currentEmpty && (
          <button
            type="button"
            disabled={seedPending}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-full border border-[var(--border)] px-4 py-3 text-sm font-medium disabled:opacity-60"
            onClick={onSeed}
          >
            <Sparkles size={15} /> 把示例工作流载入当前空白画布
          </button>
        )}
      </section>
    </div>
  );
}

interface PresetDraft {
  id: number | null;
  name: string;
  endpoint: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
}

/**
 * Preset model manager with two tabs: 生图模型 (image generation) and
 * 视觉模型 (consistency checking), both global across canvases and
 * sharing the same form experience. Opens on the tab the entry point
 * asked for; switching tabs keeps each tab's own list and draft state
 * separate (keyed remount).
 */
function ModelPresetManager({
  initialTab,
  imagePresets,
  visionPresets,
  onClose,
  onNotice,
}: {
  initialTab: ModelPresetKind;
  imagePresets: ImageModelPreset[];
  visionPresets: VisionModelPreset[];
  onClose: () => void;
  onNotice: NoticeFn;
}) {
  const [tab, setTab] = useState<ModelPresetKind>(initialTab);
  const tabs: { kind: ModelPresetKind; label: string; count: number }[] = [
    { kind: "image", label: "生图模型", count: imagePresets.length },
    { kind: "vision", label: "视觉模型", count: visionPresets.length },
  ];
  return (
    <div
      className="absolute inset-0 z-50 flex items-end justify-center bg-black/35 sm:items-center sm:p-6"
      onClick={onClose}
      role="presentation"
    >
      <section
        aria-label="预设模型配置"
        className="max-h-[90%] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display flex items-center gap-2 text-xl leading-snug">
              <Cpu size={19} className="text-[var(--accent)]" />
              预设模型配置
              <Hint label="预设模型配置">
                生图模型在每个图片节点的「生图模型」里选择；视觉模型在一致性检查的「检查模型」里选择，
                只用来看图比对、回文字结论，不生成图片。不选预设时都走自带模型，原流程不变；预设跨画布共用。
              </Hint>
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭模型配置"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
        <div
          role="tablist"
          aria-label="预设模型类型"
          className="mt-4 flex rounded-full border border-[var(--border)] bg-[var(--surface-2)] p-1"
        >
          {tabs.map(({ kind, label, count }) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={tab === kind}
              aria-label={`${label}预设`}
              onClick={() => setTab(kind)}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-full px-3 py-2 text-sm font-medium ${
                tab === kind
                  ? "bg-[var(--surface)] shadow"
                  : "text-[var(--dim)] hover:text-[var(--text)]"
              }`}
            >
              {label}
              {count > 0 && (
                <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
                  {count}
                </span>
              )}
            </button>
          ))}
        </div>
        <ModelPresetTab
          key={tab}
          kind={tab}
          presets={tab === "vision" ? visionPresets : imagePresets}
          onNotice={onNotice}
        />
      </section>
    </div>
  );
}

/**
 * One tab of the preset model manager (生图 or 视觉）: the user enters
 * their own endpoint / model / key here; nothing is wired into the
 * built-in flow. A fresh tab opens on a template (the image tab carries
 * the example model name) with endpoint and key blank to fill in — an
 * incomplete preset can be saved but cannot generate/check. Editing
 * with a blank key keeps the saved key; deletion goes to the trash.
 */
function ModelPresetTab({
  kind,
  presets,
  onNotice,
}: {
  kind: ModelPresetKind;
  presets: (ImageModelPreset | VisionModelPreset)[];
  onNotice: NoticeFn;
}) {
  const isVision = kind === "vision";
  const kindLabel = isVision ? "视觉" : "生图";
  const fields = isVision
    ? FIELDS.createVisionModelPreset
    : FIELDS.createImageModelPreset;
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries();
  const template = (): PresetDraft => ({
    id: null,
    name: isVision ? "我的视觉模型" : "我的生图模型",
    endpoint: "",
    model: isVision ? "" : "gemini-2.5-flash-image-preview",
    apiKey: "",
    clearApiKey: false,
  });
  const [draft, setDraft] = useState<PresetDraft | null>(() =>
    presets.length === 0 ? template() : null,
  );
  const [formError, setFormError] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const onError = (e: unknown) => onNotice(e instanceof Error ? e.message : "操作失败，再试一次");
  const editingPreset =
    draft?.id != null ? presets.find((p) => p.id === draft.id) : undefined;

  const save = useMutation({
    mutationFn: async (d: PresetDraft) => {
      if (d.id != null) {
        const update = isVision
          ? api.updateVisionModelPreset
          : api.updateImageModelPreset;
        return update({
          id: d.id,
          name: d.name.trim(),
          endpoint: d.endpoint.trim(),
          model: d.model.trim(),
          apiKey: d.apiKey,
          clearApiKey: d.clearApiKey,
          protocol: "openai-chat-completions",
        });
      }
      const create = isVision
        ? api.createVisionModelPreset
        : api.createImageModelPreset;
      return create({
        name: d.name.trim(),
        endpoint: d.endpoint.trim(),
        model: d.model.trim(),
        apiKey: d.apiKey,
        protocol: "openai-chat-completions",
      });
    },
    onSuccess: (r) => {
      invalidate();
      setDraft(null);
      setFormError("");
      setShowKey(false);
      onNotice(
        r.preset.complete
          ? isVision
            ? `视觉预设「${r.preset.name}」已保存，在一致性检查的「检查模型」里选它就能用它检查`
            : `预设「${r.preset.name}」已保存，在图片节点的「生图模型」里选它就能生成`
          : `预设「${r.preset.name}」已保存，但还没填完整（缺${r.preset.missingFields.join("、")}），补齐前不能用它${isVision ? "检查" : "生成"}`,
      );
    },
    onError,
  });
  const duplicate = useMutation({
    mutationFn: (id: number) =>
      isVision
        ? api.duplicateVisionModelPreset({ id })
        : api.duplicateImageModelPreset({ id }),
    onSuccess: (r) => {
      invalidate();
      onNotice(`已复制为「${r.preset.name}」（含已保存的 Key，可改名区分）`);
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: number) =>
      isVision
        ? api.deleteVisionModelPreset({ id })
        : api.deleteImageModelPreset({ id }),
    onSuccess: (r) => {
      invalidate();
      setConfirmDeleteId(null);
      onNotice(r.message, { trashId: r.trashId });
    },
    onError,
  });

  const submitDraft = () => {
    if (!draft || save.isPending) return;
    if (!draft.name.trim()) {
      setFormError("配置名称不能为空，起个能认出来的名字");
      return;
    }
    const endpoint = draft.endpoint.trim();
    if (endpoint) {
      let url: URL | null = null;
      try {
        url = new URL(endpoint);
      } catch {
        url = null;
      }
      if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
        setFormError("接口地址要填完整网址，如 https://你的域名/v1/chat/completions");
        return;
      }
    }
    setFormError("");
    save.mutate(draft);
  };

  const inputClass =
    "mt-1.5 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--accent)]";

  return (
    <>
{draft ? (
  <div className="mt-4 rounded-2xl border border-[var(--accent)]/50 bg-[var(--surface-2)]/60 p-4">
    <p className="text-sm font-semibold">
      {draft.id != null ? `编辑预设「${editingPreset?.name ?? draft.name}」` : `新增${kindLabel}预设`}
    </p>
    {draft.id == null && presets.length === 0 && !isVision && (
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        已预填示例模型名，接口地址和 API Key 待录入。
      </p>
    )}
    <label className="mt-3 block text-xs font-medium text-[var(--dim)]" htmlFor="preset-name">
      配置名称
    </label>
    <input
      id="preset-name"
      {...fields.name}
      value={draft.name}
      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
      placeholder={isVision ? "如：我的 Gemini 视觉" : "如：我的 Gemini 生图"}
      className={inputClass}
    />
    <label className="mt-3 flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]" htmlFor="preset-endpoint">
      接口完整地址
      <Hint label="接口完整地址">
        填完整地址；只填到 https://你的域名/v1 也会自动补 /chat/completions。
      </Hint>
    </label>
    <input
      id="preset-endpoint"
      {...fields.endpoint}
      value={draft.endpoint}
      onChange={(e) => setDraft({ ...draft, endpoint: e.target.value })}
      placeholder="https://你的域名/v1/chat/completions"
      inputMode="url"
      autoCapitalize="off"
      autoCorrect="off"
      className={inputClass}
    />
    <label className="mt-3 block text-xs font-medium text-[var(--dim)]" htmlFor="preset-model">
      模型名
    </label>
    <input
      id="preset-model"
      {...fields.model}
      value={draft.model}
      onChange={(e) => setDraft({ ...draft, model: e.target.value })}
      placeholder={isVision ? "填支持看图的模型名" : "如：gemini-2.5-flash-image-preview"}
      autoCapitalize="off"
      autoCorrect="off"
      className={inputClass}
    />
    <label className="mt-3 flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]" htmlFor="preset-protocol">
      协议类型
      <Hint label="协议类型">
        {isVision
          ? "检查时发 text + image_url 数组：结果图（视频首/中/尾3帧）和参考图以 data URI 带入，模型回文字逐项结论；需要接口支持多模态看图。"
          : "文生图发纯文本 content；图生图发 text + image_url 数组，参考图按连接顺序以 data URI 带入，锁定职责写在文字里。"}
      </Hint>
    </label>
    <select
      id="preset-protocol"
      aria-label="协议类型"
      value="openai-chat-completions"
      onChange={() => undefined}
      className={inputClass}
    >
      <option value="openai-chat-completions">
        OpenAI 兼容 · POST /v1/chat/completions
      </option>
    </select>
    <label className="mt-3 flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]" htmlFor="preset-api-key">
      API Key
      <Hint label="API Key">
        Key 只保存在这个空间的服务端，保存后只显示已设置/掩码，不回显完整内容；
        {isVision ? "检查" : "生成"}请求由服务端带 Authorization: Bearer 发出。
      </Hint>
    </label>
    <div className="relative">
      <input
        id="preset-api-key"
        {...fields.apiKey}
        type={showKey ? "text" : "password"}
        value={draft.apiKey}
        onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
        placeholder={
          editingPreset?.hasApiKey
            ? "已设置（••••••••），留空不修改"
            : "粘贴你的 API Key"
        }
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        className={`${inputClass} pr-11`}
      />
      <button
        type="button"
        aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
        className="absolute right-1.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-[var(--dim)] hover:bg-[var(--surface)]"
        style={{ minHeight: 32 }}
        onClick={() => setShowKey((v) => !v)}
      >
        {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
    {editingPreset?.hasApiKey && (
      <label className="mt-2 flex items-center gap-2 text-sm text-[var(--dim)]">
        <input
          type="checkbox"
          checked={draft.clearApiKey}
          onChange={(e) => setDraft({ ...draft, clearApiKey: e.target.checked })}
          className="h-4 w-4"
        />
        清除已保存的 API Key
      </label>
    )}
    {formError && (
      <p role="alert" className="mt-3 rounded-xl bg-[var(--accent)]/10 px-3 py-2.5 text-sm text-[var(--accent)]">
        {formError}
      </p>
    )}
    <div className="mt-4 flex gap-2">
      <button
        type="button"
        disabled={save.isPending}
        onClick={submitDraft}
        className="flex flex-1 items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-4 py-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
      >
        {save.isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
        {draft.id != null ? "保存修改" : "保存预设"}
      </button>
      <button
        type="button"
        onClick={() => {
          setDraft(null);
          setFormError("");
          setShowKey(false);
        }}
        className="rounded-full border border-[var(--border)] px-5 py-3 text-sm"
      >
        取消
      </button>
    </div>
  </div>
) : (
  <button
    type="button"
    onClick={() => setDraft({ ...template(), name: "" })}
    className="mt-4 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-4 py-3 text-sm font-semibold text-[var(--on-accent)]"
  >
    <Plus size={16} /> 新增{kindLabel}预设
  </button>
)}

{presets.length === 0 && !draft && (
  <p className="mt-4 px-1 text-sm leading-relaxed text-[var(--dim)]">
    还没有预设。
  </p>
)}

<ul className="mt-4 space-y-2 pb-safe">
  {presets.map((preset) => {
    if (confirmDeleteId === preset.id) {
      return (
        <li
          key={preset.id}
          className="rounded-2xl border border-[var(--accent)] bg-[var(--accent)]/8 p-3.5"
        >
          <p className="text-sm leading-relaxed">
            {isVision ? (
                <>
                  删除视觉预设「{preset.name}」？如果它正被选作检查模型，
                  一致性检查会回到自带视觉模型，已有结论不受影响。
                  删除后进回收站，可撤销恢复并重新选回。
                </>
              ) : (
                <>
                  删除预设「{preset.name}」？用它的图片节点会回到自带模型，
                节点和已有图片不受影响。删除后进回收站，可撤销恢复预设，
                并重新选回没有改过模型的节点。
                </>
              )}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={remove.isPending}
              className="flex-1 rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
              onClick={() => remove.mutate(preset.id)}
            >
              确认删除这个预设
            </button>
            <button
              type="button"
              className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
              onClick={() => setConfirmDeleteId(null)}
            >
              取消
            </button>
          </div>
        </li>
      );
    }
    return (
      <li key={preset.id} className="rounded-2xl border border-[var(--border)] p-3.5">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
            {preset.name}
          </span>
          {preset.complete ? (
            <span className="shrink-0 rounded-full bg-[var(--cyan)]/15 px-2 py-0.5 text-[11px] font-semibold text-[var(--cyan)]">
              {isVision ? "可检查" : "可生成"}
            </span>
          ) : (
            <span className="shrink-0 rounded-full bg-[var(--amber)]/15 px-2 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
              未填完整 · 缺{preset.missingFields.join("、")}
            </span>
          )}
        </div>
        <p className="mt-1.5 break-all text-xs leading-relaxed text-[var(--dim)]">
          模型：{preset.model || "未填模型名"}
          <br />
          接口：{preset.endpoint || "未填接口地址"}
          <br />
          协议：OpenAI 兼容 · POST /v1/chat/completions
          <br />
          API Key：{preset.hasApiKey ? `已设置 ${preset.apiKeyMasked ?? "••••••••"}` : "未设置"}
        </p>
        <div className="mt-2.5 flex gap-2">
          <button
            type="button"
            aria-label={`编辑预设「${preset.name}」`}
            onClick={() => {
              setDraft({
                id: preset.id,
                name: preset.name,
                endpoint: preset.endpoint,
                model: preset.model,
                apiKey: "",
                clearApiKey: false,
              });
              setFormError("");
              setShowKey(false);
            }}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-sm hover:bg-[var(--surface-2)]"
          >
            <Pencil size={14} /> 编辑
          </button>
          <button
            type="button"
            aria-label={`复制预设「${preset.name}」`}
            disabled={duplicate.isPending}
            onClick={() => duplicate.mutate(preset.id)}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-sm hover:bg-[var(--surface-2)] disabled:opacity-60"
          >
            <Copy size={14} /> 复制
          </button>
          <button
            type="button"
            aria-label={`删除预设「${preset.name}」`}
            onClick={() => setConfirmDeleteId(preset.id)}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--accent)] hover:bg-[var(--surface-2)]"
          >
            <Trash2 size={14} /> 删除
          </button>
        </div>
      </li>
    );
  })}
</ul>
    </>
  );
}

function RefThumb({
  mediaUrl,
  missing,
  title,
}: {
  mediaUrl: string | null;
  missing?: boolean;
  title: string;
}) {
  if (mediaUrl) {
    return (
      <img
        src={mediaUrl}
        alt=""
        className="h-11 w-11 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] object-contain"
      />
    );
  }
  return (
    <span
      aria-hidden
      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-dashed ${
        missing
          ? "border-[var(--accent)]/60 text-[var(--accent)]"
          : "border-[var(--border)] text-[var(--dim)]"
      } bg-[var(--surface-2)]`}
      title={title}
    >
      {missing ? <AlertTriangle size={17} /> : <Images size={17} />}
    </span>
  );
}

/**
 * 参考图组管理 for the current canvas: create / rename / delete groups
 * and edit each group's ordered members. Every change saves at once.
 * Deleting a group removes only the group definition — reference nodes
 * and existing links stay. A member whose reference node was deleted
 * stays listed as missing until removed here; applying skips it.
 */
function ReferenceGroupManager({
  canvasId,
  canvasTitle,
  groups,
  nodes,
  onClose,
  onNotice,
  onSelectNode,
}: {
  canvasId: number;
  canvasTitle: string;
  groups: ReferenceGroup[];
  nodes: CanvasNode[];
  onClose: () => void;
  onNotice: NoticeFn;
  onSelectNode: (id: number) => void;
}) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries();
  const [selectedId, setSelectedId] = useState<number | null>(groups[0]?.id ?? null);
  const [newTitle, setNewTitle] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameTitle, setRenameTitle] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const onError = (e: unknown) =>
    onNotice(e instanceof Error ? e.message : "操作失败，再试一次");

  const selected = groups.find((g) => g.id === selectedId) ?? groups[0];
  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id);
    if (!selected && selectedId != null) setSelectedId(null);
  }, [selected, selectedId]);

  const create = useMutation({
    mutationFn: () =>
      api.createReferenceGroup({
        canvasId,
        title: newTitle.trim(),
        memberNodeIds: [],
      }),
    onSuccess: (r) => {
      invalidate();
      setSelectedId(r.group.id);
      setNewTitle("");
      setRenaming(false);
      setConfirmDelete(false);
      onNotice(`已新建参考图组「${r.group.title}」，在下面添加参考图并排好顺序`);
    },
    onError,
  });
  const rename = useMutation({
    mutationFn: (args: { groupId: number; title: string }) =>
      api.renameReferenceGroup(args),
    onSuccess: () => {
      invalidate();
      setRenaming(false);
      onNotice("参考图组已改名并保存");
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (groupId: number) => api.deleteReferenceGroup({ groupId }),
    onSuccess: (r) => {
      invalidate();
      setConfirmDelete(false);
      setRenaming(false);
      onNotice(r.message, { trashId: r.trashId });
    },
    onError,
  });
  const convertToProfile = useMutation({
    mutationFn: (groupId: number) =>
      api.createCharacterProfileFromGroup({ groupId }),
    onSuccess: (r) => {
      invalidate();
      onClose();
      onSelectNode(r.id);
      onNotice(
        `已把参考图组转为人物档案「${r.title}」：挂了${r.refCount}张参考图${r.skippedMissing.length > 0 ? `，跳过已删除的${r.skippedMissing.map((t) => `「${t}」`).join("、")}` : ""}。原参考图组保留不动；在档案里写特征、固定服装和禁止项，再连到图片/视频`,
      );
    },
    onError,
  });
  const updateMembers = useMutation({
    mutationFn: (args: { groupId: number; memberNodeIds: number[]; message: string }) =>
      api.updateReferenceGroupMembers({
        groupId: args.groupId,
        memberNodeIds: args.memberNodeIds,
      }),
    onSuccess: (_r, vars) => {
      invalidate();
      onNotice(vars.message);
    },
    onError,
  });
  const busy =
    create.isPending || rename.isPending || remove.isPending || updateMembers.isPending;

  const memberIds = selected?.members.map((m) => m.nodeId) ?? [];
  const candidates = nodes.filter(
    (n) => n.kind === "reference" && !memberIds.includes(n.id),
  );
  const moveMember = (index: number, delta: -1 | 1) => {
    if (!selected) return;
    const next = [...memberIds];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    const [moved] = next.splice(index, 1);
    if (moved == null) return;
    next.splice(target, 0, moved);
    const member = selected.members[index];
    updateMembers.mutate({
      groupId: selected.id,
      memberNodeIds: next,
      message: `「${member?.title ?? "参考图"}」已${delta < 0 ? "上移" : "下移"}到组内第${target + 1}张`,
    });
  };

  return (
    <div
      className="absolute inset-0 z-50 flex items-end justify-center bg-black/35 sm:items-center sm:p-6"
      onClick={onClose}
      role="presentation"
    >
      <section
        aria-label="参考图组管理"
        className="max-h-[92%] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display flex items-center gap-2 text-xl leading-snug">
              <Images size={19} className="text-[var(--amber)]" />
              参考图组
              <Hint label="参考图组">
                把人物、服装、背景这类要始终一致的参考图按固定顺序存成一组，
                在图片/视频节点面板里一键套用，图1、图2、图3和锁定职责每次都一样。
                组按画布保存，当前是「{canvasTitle}」。
              </Hint>
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭参考图组管理"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 flex gap-2">
          <input
            aria-label="新参考图组名称"
            {...FIELDS.createReferenceGroup.title}
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !create.isPending) create.mutate();
            }}
            placeholder="新组名称，如：人物服装背景三视图"
            className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2.5 text-sm outline-none focus:border-[var(--amber)]"
          />
          <button
            type="button"
            disabled={create.isPending}
            className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--amber)] px-4 py-2.5 text-sm font-semibold text-[#241a08] disabled:opacity-60"
            onClick={() => create.mutate()}
          >
            {create.isPending ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
            新建参考图组
          </button>
        </div>

        {groups.length === 0 ? (
          <p className="mt-4 rounded-2xl border border-dashed border-[var(--border)] px-4 py-4 text-sm leading-relaxed text-[var(--dim)]">
            这张画布还没有参考图组。上面起个名字新建一组，再把参考图按顺序加进来。
          </p>
        ) : (
          <ul className="mt-4 space-y-2" aria-label="参考图组列表">
            {groups.map((group) => {
              const missing = group.members.filter((m) => !m.exists).length;
              const isSelected = selected?.id === group.id;
              return (
                <li key={group.id}>
                  <button
                    type="button"
                    aria-label={`编辑参考图组「${group.title}」`}
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedId(group.id);
                      setRenaming(false);
                      setConfirmDelete(false);
                    }}
                    className={`w-full rounded-2xl border p-3.5 text-left ${
                      isSelected
                        ? "border-[var(--amber)] bg-[var(--surface-2)]"
                        : "border-[var(--border)] hover:bg-[var(--surface-2)]"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
                        {group.title}
                      </span>
                      <span className="shrink-0 rounded-full bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                        {group.members.length} 张
                      </span>
                      {missing > 0 && (
                        <span className="shrink-0 rounded-full bg-[var(--accent)]/10 px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
                          {missing} 张已删除（回收站可恢复）
                        </span>
                      )}
                    </span>
                    <span className="mt-1 block truncate text-xs text-[var(--dim)]">
                      {group.members.length
                        ? group.members
                            .map((m, i) => `图${i + 1} ${m.title}（${m.role}）${m.exists ? "" : "·缺失"}`)
                            .join(" → ")
                        : "还没有成员，点开添加参考图"}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {selected && (
          <div className="mt-4 rounded-2xl border border-[var(--border)] p-4">
            {renaming ? (
              <div className="flex gap-2">
                <input
                  aria-label={`参考图组「${selected.title}」的新名称`}
                  {...FIELDS.renameReferenceGroup.title}
                  value={renameTitle}
                  autoFocus
                  onChange={(e) => setRenameTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && renameTitle.trim()) {
                      rename.mutate({ groupId: selected.id, title: renameTitle.trim() });
                    }
                  }}
                  className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm outline-none focus:border-[var(--amber)]"
                />
                <button
                  type="button"
                  disabled={rename.isPending || !renameTitle.trim()}
                  className="shrink-0 rounded-full bg-[var(--amber)] px-3.5 py-2 text-sm font-semibold text-[#241a08] disabled:opacity-60"
                  onClick={() =>
                    rename.mutate({ groupId: selected.id, title: renameTitle.trim() })
                  }
                >
                  保存名称
                </button>
                <button
                  type="button"
                  className="shrink-0 rounded-full border border-[var(--border)] px-3.5 py-2 text-sm"
                  onClick={() => setRenaming(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <h3 className="font-display min-w-0 flex-1 truncate text-base">
                  {selected.title}
                </h3>
                <button
                  type="button"
                  aria-label={`重命名参考图组「${selected.title}」`}
                  className="flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--surface-2)]"
                  onClick={() => {
                    setRenameTitle(selected.title);
                    setRenaming(true);
                  }}
                >
                  <Pencil size={13} /> 重命名
                </button>
                <button
                  type="button"
                  aria-label={`把参考图组「${selected.title}」转为人物档案`}
                  disabled={convertToProfile.isPending}
                  className="flex shrink-0 items-center gap-1 rounded-full border border-[#a04d8c] px-3 py-1.5 text-xs font-medium text-[#a04d8c] hover:bg-[var(--surface-2)] disabled:opacity-60"
                  onClick={() => convertToProfile.mutate(selected.id)}
                >
                  <User size={13} /> 转为人物档案
                </button>
                <button
                  type="button"
                  aria-label={`删除参考图组「${selected.title}」`}
                  className="flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--surface-2)]"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} /> 删除组
                </button>
              </div>
            )}

            {confirmDelete && (
              <div className="mt-3 rounded-xl border border-[var(--accent)] bg-[var(--accent)]/8 p-3.5">
                <p className="text-sm leading-relaxed">
                  删除参考图组「{selected.title}」？只删组定义，参考图节点和所有已有连线都不动。
                  删除后进回收站，可撤销恢复组和成员顺序。
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    disabled={remove.isPending}
                    className="flex-1 rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
                    onClick={() => remove.mutate(selected.id)}
                  >
                    确认删除这个组
                  </button>
                  <button
                    type="button"
                    className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            <p className="mt-3 text-xs font-medium text-[var(--dim)]">
              组内顺序（套用时就是图1、图2、图3）
            </p>
            {selected.members.length === 0 ? (
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                还没有成员，从下面添加这张画布的参考图。
              </p>
            ) : (
              <ul className="mt-1.5 space-y-1.5">
                {selected.members.map((member, i) => (
                  <li
                    key={member.id}
                    className={`flex items-center gap-2 rounded-xl border px-2.5 py-2 ${
                      member.exists
                        ? "border-[var(--border)]"
                        : "border-[var(--accent)]/50 bg-[var(--accent)]/5"
                    }`}
                  >
                    <RefThumb
                      mediaUrl={member.mediaUrl}
                      missing={!member.exists}
                      title={member.title}
                    />
                    <span className="shrink-0 text-xs text-[var(--dim)]">图{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      {member.exists ? (
                        <button
                          type="button"
                          aria-label={`打开参考图「${member.title}」`}
                          className="block max-w-full truncate text-left text-sm font-medium"
                          onClick={() => onSelectNode(member.nodeId)}
                        >
                          {member.title}
                        </button>
                      ) : (
                        <span className="block truncate text-sm font-medium text-[var(--accent)]">
                          {member.title}（已删除 · 缺失）
                        </span>
                      )}
                      <span className="mt-0.5 flex flex-wrap gap-1 text-[11px] text-[var(--dim)]">
                        <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                          {member.role}
                        </span>
                        {member.exists && member.kind === "image" && (
                          <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                            图片节点
                          </span>
                        )}
                        {member.exists && !member.hasImage && (
                          <span className="rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 font-semibold text-[var(--amber)]">
                            还没图
                          </span>
                        )}
                        {!member.exists && (
                          <span>套用时跳过这一张</span>
                        )}
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={`上移组内参考图「${member.title}」`}
                      disabled={busy || i === 0}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-35"
                      onClick={() => moveMember(i, -1)}
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label={`下移组内参考图「${member.title}」`}
                      disabled={busy || i === selected.members.length - 1}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-35"
                      onClick={() => moveMember(i, 1)}
                    >
                      <ArrowDown size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label={`从组里移除「${member.title}」`}
                      disabled={busy}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-[var(--accent)] disabled:opacity-35"
                      onClick={() =>
                        updateMembers.mutate({
                          groupId: selected.id,
                          memberNodeIds: memberIds.filter((id) => id !== member.nodeId),
                          message: `已从「${selected.title}」移除「${member.title}」，参考图节点本身没动`,
                        })
                      }
                    >
                      <X size={15} />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <p className="mt-4 text-xs font-medium text-[var(--dim)]">
              添加本画布的参考图（加到组内末尾，再用上移/下移排顺序）
            </p>
            {candidates.length === 0 ? (
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                {nodes.some((n) => n.kind === "reference")
                  ? "这张画布的参考图都已经在这个组里了。"
                  : "这张画布还没有参考图节点，先在画布下方添加参考图并上传图片。"}
              </p>
            ) : (
              <ul className="mt-1.5 space-y-1.5 pb-safe">
                {candidates.map((candidate) => (
                  <li
                    key={candidate.id}
                    className="flex items-center gap-2 rounded-xl border border-[var(--border)] px-2.5 py-2"
                  >
                    <RefThumb mediaUrl={candidate.mediaUrl} title={candidate.title} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {candidate.title || "参考图"}
                      </span>
                      <span className="mt-0.5 flex flex-wrap gap-1 text-[11px] text-[var(--dim)]">
                        <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                          {candidate.meta.role || "自由参考"}
                        </span>
                        {!candidate.mediaUrl && (
                          <span className="rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 font-semibold text-[var(--amber)]">
                            还没图
                          </span>
                        )}
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={`把「${candidate.title || "参考图"}」加入参考图组「${selected.title}」`}
                      disabled={busy}
                      className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--amber)] px-3 py-1.5 text-xs font-semibold text-[#241a08] disabled:opacity-60"
                      onClick={() =>
                        updateMembers.mutate({
                          groupId: selected.id,
                          memberNodeIds: [...memberIds, candidate.id],
                          message: `已把「${candidate.title || "参考图"}」加入「${selected.title}」第${memberIds.length + 1}张`,
                        })
                      }
                    >
                      <Plus size={13} /> 加入组
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

type ApplyGroupResult = ApiResponse<typeof api, "applyReferenceGroup">;

/**
 * Image/video panel section: the linked references in 图1、图2、图3
 * order with up/down reordering (persisted, and the exact order
 * generation sends), one-click 参考图组 application, and saving the
 * current linked set as a group. Applying keeps group-external
 * first/tail frames in front and other external references after the
 * group; the result box states the final order explicitly.
 */
function ReferenceOrderSection({
  node,
  incoming,
  nodes,
  edges,
  referenceGroups,
  onSelectNode,
  onNotice,
  onOpenReferenceGroups,
}: {
  node: CanvasNode;
  incoming: { edge: CanvasEdge; from: CanvasNode }[];
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  referenceGroups: ReferenceGroup[];
  onSelectNode: (id: number) => void;
  onNotice: NoticeFn;
  onOpenReferenceGroups: () => void;
}) {
  const queryClient = useQueryClient();
  // Effective generation order （首帧 → 人物档案参考图 → 直连参考图）:
  // the 图N shown here is the 图N generation sends.
  const linkedRefs = effectiveRefsFor(node.id, nodes, edges);
  const directRefs = incoming.filter(
    (r) => r.from.kind === "reference" || r.from.kind === "image",
  );
  const linkedProfiles = characterProfilesFor(node.id, nodes, edges);
  const allProfiles = nodes.filter((n) => n.kind === "character");
  const unlinkedProfiles = allProfiles.filter(
    (p) => !linkedProfiles.some((lp) => lp.from.id === p.id),
  );
  const otherIncoming = incoming.filter(
    (r) =>
      r.from.kind !== "reference" &&
      r.from.kind !== "image" &&
      r.from.kind !== "character",
  );
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(
    referenceGroups[0]?.id ?? null,
  );
  const selectedGroup =
    referenceGroups.find((g) => g.id === selectedGroupId) ?? referenceGroups[0];
  useEffect(() => {
    if (selectedGroup && selectedGroup.id !== selectedGroupId) {
      setSelectedGroupId(selectedGroup.id);
    }
  }, [selectedGroup, selectedGroupId]);
  const [saveTitle, setSaveTitle] = useState(
    () => `${node.title || (node.kind === "video" ? "视频段" : "图片")} · 参考图组`.slice(0, 80),
  );
  const [saveError, setSaveError] = useState("");
  const [applyResult, setApplyResult] = useState<ApplyGroupResult | null>(null);
  const onError = (e: unknown) =>
    onNotice(e instanceof Error ? e.message : "操作失败，再试一次");

  const reorder = useMutation({
    mutationFn: (edgeIds: number[]) =>
      api.reorderIncomingReferences({ nodeId: node.id, edgeIds }),
    onMutate: async (edgeIds) => {
      const key = ["canvas", node.canvasId] as const;
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<CanvasData>(key);
      if (previous) {
        // Mirror the server's slot assignment so numbering updates at
        // once and matches what generation will send.
        const refIds = new Set(
          previous.edges
            .filter((e) => e.toId === node.id)
            .filter((e) => {
              const from = previous.nodes.find((n) => n.id === e.fromId);
              return from?.kind === "reference" || from?.kind === "image";
            })
            .map((e) => e.id),
        );
        const slots = previous.edges
          .filter((e) => refIds.has(e.id))
          .map((e) => e.sortOrder)
          .sort((a, b) => a - b);
        const slotByEdge = new Map(edgeIds.map((id, i) => [id, slots[i] ?? i]));
        queryClient.setQueryData<CanvasData>(key, {
          ...previous,
          edges: previous.edges.map((e) =>
            slotByEdge.has(e.id) ? { ...e, sortOrder: slotByEdge.get(e.id) ?? e.sortOrder } : e,
          ),
        });
      }
      return { previous };
    },
    onSuccess: () => {
      onNotice("参考图顺序已保存，生成按上面的图号顺序发送");
    },
    onError: (e, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["canvas", node.canvasId], context.previous);
      }
      onError(e);
    },
    onSettled: () => queryClient.invalidateQueries(),
  });
  // Direct references reorder among themselves; a first/tail frame
  // stays in front of the profile pictures and other direct references
  // stay behind them, so moves never cross that boundary (the buttons
  // disable there instead of appearing to do nothing).
  const moveDirectRef = (edgeId: number, delta: -1 | 1) => {
    const index = directRefs.findIndex((r) => r.edge.id === edgeId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= directRefs.length) return;
    const current = directRefs[index];
    const neighbor = directRefs[target];
    if (!current || !neighbor) return;
    if (isFrameRef(current.edge, current.from) !== isFrameRef(neighbor.edge, neighbor.from))
      return;
    const ids = directRefs.map((r) => r.edge.id);
    const [moved] = ids.splice(index, 1);
    if (moved == null) return;
    ids.splice(target, 0, moved);
    setApplyResult(null);
    reorder.mutate(ids);
  };
  const canMoveDirectRef = (edgeId: number, delta: -1 | 1): boolean => {
    const index = directRefs.findIndex((r) => r.edge.id === edgeId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= directRefs.length) return false;
    const current = directRefs[index];
    const neighbor = directRefs[target];
    if (!current || !neighbor) return false;
    return (
      isFrameRef(current.edge, current.from) ===
      isFrameRef(neighbor.edge, neighbor.from)
    );
  };

  const apply = useMutation({
    mutationFn: (groupId: number) =>
      api.applyReferenceGroup({ nodeId: node.id, groupId }),
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      setApplyResult(r);
      const skipped = r.skippedMissing.length
        ? `；跳过已删除的${r.skippedMissing.map((m) => `「${m.title}」`).join("、")}`
        : "";
      onNotice(
        `已套用参考图组「${r.groupTitle}」：${r.finalOrder
          .map((o) => `图${o.figureIndex}「${o.title}」${o.role}`)
          .join("、")}${skipped}`,
      );
    },
    onError,
  });
  const saveGroup = useMutation({
    mutationFn: () =>
      api.saveReferenceGroupFromNode({ nodeId: node.id, title: saveTitle.trim() }),
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      setSelectedGroupId(r.group.id);
      setSaveError("");
      onNotice(
        `已存为参考图组「${r.group.title}」：${r.group.members
          .map((m, i) => `图${i + 1}「${m.title}」${m.role}`)
          .join("、")}。新建图片/视频节点后在面板里一键套用即可`,
      );
    },
    onError,
  });

  const [profileTitle, setProfileTitle] = useState(
    () => `${node.title || (node.kind === "video" ? "视频段" : "图片")} · 人物档案`.slice(0, 80),
  );
  const [profileError, setProfileError] = useState("");
  const saveProfile = useMutation({
    mutationFn: () =>
      api.saveCharacterProfileFromNode({
        nodeId: node.id,
        title: profileTitle.trim(),
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      setProfileError("");
      onNotice(
        `已存为人物档案「${r.title}」：挂了${r.refCount}张参考图并连回这个节点${r.skippedFrameCount > 0 ? `（首帧/尾帧${r.skippedFrameCount}张不进档案）` : ""}。点开档案写特征、固定服装和禁止项，之后连到任何图片/视频都会整套带入`,
      );
      onSelectNode(r.id);
    },
    onError,
  });
  const [selectedProfileId, setSelectedProfileId] = useState<number | null>(null);
  const linkProfile = useMutation({
    mutationFn: (profileId: number) =>
      api.createEdge({ fromId: profileId, toId: node.id, label: "人物档案" }),
    onSuccess: (_r, profileId) => {
      queryClient.invalidateQueries();
      const profile = allProfiles.find((p) => p.id === profileId);
      onNotice(
        `已连入人物档案「${profile?.title || "人物档案"}」：生成时档案参考图排在首帧之后、直连参考图之前，特征/服装/禁止项一并带入`,
      );
    },
    onError,
  });

  const usableMembers = selectedGroup?.members.filter((m) => m.exists) ?? [];
  const missingMembers = selectedGroup?.members.filter((m) => !m.exists) ?? [];

  return (
    <div className="mt-4 rounded-2xl border border-[var(--border)] p-3.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <Images size={15} className="shrink-0 text-[var(--amber)]" />
        连入参考图顺序
        <Hint label="连入参考图顺序">
          图1、图2、图3就是生成顺序：首帧/尾帧在最前，其后是人物档案的参考图
          （档案内顺序在档案面板里调），再后是直连参考图（上移/下移立即保存）；
          同一张图既在档案里又直连时只发送一次，行上会标明来源。复制完整提示词、
          文生图忽略提醒、生成前预览、图生图和视频生成都按这个顺序。
          直连行右边的断开按钮断开这条连线，图号自动收紧，断错了可撤销恢复；
          档案行点「打开档案」去档案里增删排序。
        </Hint>
      </p>
      {linkedRefs.length === 0 ? (
        <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
          还没有连入参考图。
        </p>
      ) : (
        <>
          <ul className="mt-2 space-y-1.5">
            {linkedRefs.map((entry, i) => {
              const { edge, from } = entry;
              return (
                <li
                  key={from.id}
                  className="flex items-center gap-2 rounded-xl border border-[var(--border)] px-2.5 py-2"
                >
                  <RefThumb
                    mediaUrl={
                      from.mediaUrl && from.contentType?.startsWith("image/")
                        ? from.mediaUrl
                        : null
                    }
                    title={from.title}
                  />
                  <span className="shrink-0 text-xs font-semibold text-[var(--dim)]">
                    图{i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <button
                      type="button"
                      aria-label={`打开参考图「${from.title || "参考图"}」`}
                      className="block max-w-full truncate text-left text-sm font-medium"
                      onClick={() => onSelectNode(from.id)}
                    >
                      {from.title || "参考图"}
                    </button>
                    <span className="mt-0.5 flex flex-wrap gap-1 text-[11px] text-[var(--dim)]">
                      <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                        {refRoleOf(edge, from)}
                      </span>
                      <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                        {entry.sourceLabel}
                        {entry.alsoSources.length > 0
                          ? ` · 也在${entry.alsoSources.join("、")}，只发一次`
                          : ""}
                      </span>
                      {!from.mediaUrl && (
                        <span className="rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 font-semibold text-[var(--amber)]">
                          还没图{entry.source === "character" ? "，生成时跳过" : ""}
                        </span>
                      )}
                    </span>
                  </span>
                  {entry.source === "direct" ? (
                    <>
                      <button
                        type="button"
                        aria-label={`上移参考图「${from.title || "参考图"}」`}
                        disabled={reorder.isPending || !canMoveDirectRef(edge.id, -1)}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-35"
                        onClick={() => moveDirectRef(edge.id, -1)}
                      >
                        <ArrowUp size={15} />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移参考图「${from.title || "参考图"}」`}
                        disabled={reorder.isPending || !canMoveDirectRef(edge.id, 1)}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-35"
                        onClick={() => moveDirectRef(edge.id, 1)}
                      >
                        <ArrowDown size={15} />
                      </button>
                      <DisconnectEdgeButton
                        edge={edge}
                        ariaLabel={`断开与参考图「${from.title || "参考图"}」的连线`}
                        onNotice={onNotice}
                      />
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`打开人物档案「${entry.character?.title || "人物档案"}」调整参考图`}
                      className="flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--dim)]"
                      onClick={() => entry.character && onSelectNode(entry.character.id)}
                    >
                      <User size={12} /> 打开档案
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {otherIncoming.length > 0 && (
        <div className="mt-2">
          <p className="px-1 text-xs leading-relaxed text-[var(--dim)]">
            其它连入（不占图号）：
          </p>
          <ul className="mt-1.5 space-y-1.5">
            {otherIncoming.map(({ edge, from }) => (
              <li
                key={edge.id}
                className="flex items-center gap-2 rounded-xl border border-[var(--border)] px-2.5 py-2"
              >
                <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
                  {from.kind === "video"
                    ? "上一段"
                    : from.kind === "prompt"
                      ? "提示词"
                      : KIND_LABEL[from.kind]}
                </span>
                <button
                  type="button"
                  aria-label={`打开「${from.title || KIND_LABEL[from.kind]}」`}
                  className="min-w-0 flex-1 truncate text-left text-sm font-medium"
                  onClick={() => onSelectNode(from.id)}
                >
                  {from.title || KIND_LABEL[from.kind]}
                </button>
                <DisconnectEdgeButton
                  edge={edge}
                  ariaLabel={`断开与${from.kind === "prompt" ? "提示词" : from.kind === "video" ? "上一段" : KIND_LABEL[from.kind]}「${from.title || KIND_LABEL[from.kind]}」的连线`}
                  onNotice={onNotice}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-3 border-t border-[var(--border)] pt-3">
        <p className="flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]">
          人物档案
          <Hint label="人物档案">
            档案把一个人的定妆照、服装图和特征/固定服装/禁止项打包：连到这里后，
            生成自动带上整套（参考图排在首帧之后、直连图之前）。改档案一处，
            所有连着的节点下次生成都用新版。多个档案按连入顺序依次注入。
          </Hint>
        </p>
        {linkedProfiles.length > 0 ? (
          <ul className="mt-1.5 space-y-1.5">
            {linkedProfiles.map((p) => (
              <li
                key={p.edge.id}
                className="flex items-center gap-2 rounded-xl border border-[var(--border)] px-2.5 py-2"
              >
                <User size={15} className="shrink-0 text-[#a04d8c]" />
                <button
                  type="button"
                  aria-label={`打开人物档案「${p.from.title || "人物档案"}」`}
                  className="min-w-0 flex-1 truncate text-left text-sm font-medium"
                  onClick={() => onSelectNode(p.from.id)}
                >
                  {p.from.title || "人物档案"}
                </button>
                <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
                  {p.refs.length}张参考图
                  {p.from.body.trim() || p.from.meta.outfit || p.from.meta.prohibitions
                    ? " · 有文字规则"
                    : " · 没写文字"}
                </span>
                <DisconnectEdgeButton
                  edge={p.edge}
                  ariaLabel={`断开与人物档案「${p.from.title || "人物档案"}」的连线`}
                  onNotice={onNotice}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
            还没有连入人物档案。
          </p>
        )}
        {unlinkedProfiles.length > 0 && (
          <div className="mt-2 flex gap-2">
            <select
              aria-label="选择要连入的人物档案"
              value={
                selectedProfileId != null &&
                unlinkedProfiles.some((p) => p.id === selectedProfileId)
                  ? String(selectedProfileId)
                  : String(unlinkedProfiles[0]?.id ?? "")
              }
              onChange={(e) => setSelectedProfileId(Number(e.target.value))}
              className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[#a04d8c]"
            >
              {unlinkedProfiles.map((p) => (
                <option key={p.id} value={String(p.id)}>
                  {p.title || "人物档案"}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="连入所选人物档案"
              disabled={linkProfile.isPending}
              className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[#a04d8c] px-3.5 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
              onClick={() => {
                const id =
                  selectedProfileId != null &&
                  unlinkedProfiles.some((p) => p.id === selectedProfileId)
                    ? selectedProfileId
                    : unlinkedProfiles[0]?.id;
                if (id != null) linkProfile.mutate(id);
              }}
            >
              {linkProfile.isPending ? (
                <Loader2 size={15} className="animate-spin" />
              ) : (
                <Link2 size={15} />
              )}
              连入档案
            </button>
          </div>
        )}
        <div className="mt-2 flex gap-2">
          <input
            aria-label="新人物档案名称"
            {...FIELDS.saveCharacterProfileFromNode.title}
            value={profileTitle}
            onChange={(e) => {
              setProfileTitle(e.target.value);
              setProfileError("");
            }}
            placeholder="如：女主角"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[#a04d8c]"
          />
          <button
            type="button"
            aria-label="把当前参考图存为人物档案"
            disabled={saveProfile.isPending || linkedRefs.length === 0}
            className="flex shrink-0 items-center gap-1.5 rounded-xl border border-[#a04d8c] px-3.5 py-2.5 text-sm font-semibold text-[#a04d8c] disabled:opacity-60"
            onClick={() => {
              if (!profileTitle.trim()) {
                setProfileError("给这个人物档案起个名字，再保存");
                return;
              }
              saveProfile.mutate();
            }}
          >
            {saveProfile.isPending ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <User size={15} />
            )}
            存为人物档案
          </button>
        </div>
        {profileError && (
          <p role="alert" className="mt-1.5 px-1 text-xs text-[var(--accent)]">
            {profileError}
          </p>
        )}
        {linkedRefs.length === 0 && (
          <p className="mt-1.5 px-1 text-xs leading-relaxed text-[var(--dim)]">
            先连入定妆照、服装图等参考图，就能存为人物档案（首帧/尾帧不进档案）。
          </p>
        )}
      </div>

      <div className="mt-3 border-t border-[var(--border)] pt-3">
        <p className="flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]">
          套用参考图组
          <Hint label="套用参考图组">
            一键按组内固定顺序和锁定职责连好。已连的同一张不重复连线，只调整到组内顺序；
            组外首帧/尾帧保留在最前，其它组外参考图保留在组后。还没有组时，
            可以把当前连好的参考图存成一组，或去管理里新建一组、按顺序添加参考图。
          </Hint>
        </p>
        {referenceGroups.length === 0 ? (
          <>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
              这张画布还没有参考图组。
            </p>
            <button
              type="button"
              onClick={onOpenReferenceGroups}
              className="mt-2 flex items-center gap-1.5 rounded-full border border-[var(--amber)] px-3.5 py-2 text-xs font-semibold text-[var(--amber)]"
            >
              <Images size={13} /> 打开参考图组管理
            </button>
          </>
        ) : (
          <>
            <div className="mt-1.5 flex gap-2">
              <select
                aria-label="选择要套用的参考图组"
                value={selectedGroup ? String(selectedGroup.id) : ""}
                onChange={(e) => {
                  setSelectedGroupId(Number(e.target.value));
                  setApplyResult(null);
                }}
                className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--amber)]"
              >
                {referenceGroups.map((group) => (
                  <option key={group.id} value={String(group.id)}>
                    {group.title}（{group.members.filter((m) => m.exists).length} 张可用
                    {group.members.some((m) => !m.exists)
                      ? `，${group.members.filter((m) => !m.exists).length} 张已删除`
                      : ""}
                    ）
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label={
                  selectedGroup
                    ? `一键套用参考图组「${selectedGroup.title}」到这个节点`
                    : "一键套用参考图组"
                }
                disabled={apply.isPending || !selectedGroup || usableMembers.length === 0}
                className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--amber)] px-3.5 py-2.5 text-sm font-semibold text-[#241a08] disabled:opacity-60"
                onClick={() => selectedGroup && apply.mutate(selectedGroup.id)}
              >
                {apply.isPending ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <Images size={15} />
                )}
                {apply.isPending ? "套用中…" : "一键套用"}
              </button>
            </div>
            {selectedGroup && (
              <p className="mt-1.5 px-1 text-xs leading-relaxed text-[var(--dim)]">
                组内顺序：
                {selectedGroup.members.length
                  ? selectedGroup.members
                      .map(
                        (m, i) =>
                          `图${i + 1}「${m.title}」${m.role}${m.exists ? (m.hasImage ? "" : "（还没图）") : "（已删除，套用时跳过）"}`,
                      )
                      .join(" → ")
                  : "这个组还没有成员，先去管理里添加。"}
                。
              </p>
            )}
            {selectedGroup && usableMembers.length === 0 && selectedGroup.members.length > 0 && (
              <p role="alert" className="mt-1.5 px-1 text-xs leading-relaxed text-[var(--accent)]">
                这个组里的参考图都已删除（
                {missingMembers.map((m) => `「${m.title}」`).join("、")}），先去管理里补参考图再套用。
              </p>
            )}
            <button
              type="button"
              onClick={onOpenReferenceGroups}
              className="mt-1.5 px-1 text-xs font-medium text-[var(--amber)] underline underline-offset-2"
            >
              管理参考图组（新建 / 改顺序 / 删除）
            </button>
          </>
        )}

        {applyResult && (
          <div
            role="status"
            className="mt-2.5 rounded-xl border border-[var(--cyan)]/50 bg-[var(--cyan)]/8 px-3 py-2.5"
          >
            <p className="text-xs font-semibold text-[var(--cyan)]">
              已套用「{applyResult.groupTitle}」，现在的顺序：
            </p>
            <ul className="mt-1 space-y-0.5 text-xs leading-relaxed">
              {applyResult.finalOrder.map((o) => (
                <li key={o.nodeId}>
                  图{o.figureIndex}「{o.title}」{o.role}
                  {o.source === "frame"
                    ? "（组外首帧/尾帧，保留在最前）"
                    : o.source === "character"
                      ? "（人物档案参考图）"
                      : o.source === "other"
                        ? "（原有组外参考，保留在组后）"
                      : applyResult.applied.find((a) => a.nodeId === o.nodeId)?.created
                        ? "（新连上）"
                        : "（原本已连，未重复连线）"}
                  {!o.hasImage && " · 还没图"}
                </li>
              ))}
            </ul>
            {applyResult.skippedMissing.length > 0 && (
              <p className="mt-1 text-xs leading-relaxed text-[var(--accent)]">
                跳过已删除的参考图：
                {applyResult.skippedMissing.map((m) => `「${m.title}」`).join("、")}。
              </p>
            )}
          </div>
        )}
      </div>

      <div className="mt-3 border-t border-[var(--border)] pt-3">
        <p className="flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]">
          把当前参考图存为参考图组
          <Hint label="把当前参考图存为参考图组">
            按当前顺序存下来，之后在新建的图片/视频节点面板里一键套用，
            图号和锁定职责每次都一样。先连入参考图（或套用一个组），就能存。
          </Hint>
        </p>
        <div className="mt-1.5 flex gap-2">
          <input
            aria-label="新参考图组名称"
            {...FIELDS.saveReferenceGroupFromNode.title}
            value={saveTitle}
            onChange={(e) => {
              setSaveTitle(e.target.value);
              setSaveError("");
            }}
            placeholder="如：人物服装背景三视图"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--amber)]"
          />
          <button
            type="button"
            aria-label="把当前参考图存为参考图组"
            disabled={saveGroup.isPending || linkedRefs.length === 0}
            className="flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--amber)] px-3.5 py-2.5 text-sm font-semibold text-[var(--amber)] disabled:opacity-60"
            onClick={() => {
              if (!saveTitle.trim()) {
                setSaveError("给这个参考图组起个名字，再保存");
                return;
              }
              saveGroup.mutate();
            }}
          >
            {saveGroup.isPending ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Plus size={15} />
            )}
            存为参考图组
          </button>
        </div>
        {saveError && (
          <p role="alert" className="mt-1.5 px-1 text-xs text-[var(--accent)]">
            {saveError}
          </p>
        )}
        {linkedRefs.length > 0 && (
          <p className="mt-1.5 px-1 text-xs leading-relaxed text-[var(--dim)]">
            {`按当前顺序存：${linkedRefs.map((r, i) => `图${i + 1}「${r.from.title || "参考图"}」${refRoleOf(r.edge, r.from)}`).join("、")}。`}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * 人物档案 panel section: the reference pictures hung on the profile
 * (order = the order they enter a linked node's 图N sequence, after
 * that node's first frame), add/remove/reorder, and where the profile
 * is linked. Text rules （特征/固定服装/禁止项） are the Inspector fields
 * around this section.
 */
function CharacterProfileSection({
  node,
  nodes,
  edges,
  onSelectNode,
  onNotice,
}: {
  node: CanvasNode;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  onSelectNode: (id: number) => void;
  onNotice: NoticeFn;
}) {
  const queryClient = useQueryClient();
  const incoming = incomingFor(node.id, nodes, edges);
  const hungRefs = incoming.filter(
    (r) => r.from.kind === "reference" || r.from.kind === "image",
  );
  const targets = edges
    .filter((e) => e.fromId === node.id)
    .map((e) => nodes.find((n) => n.id === e.toId))
    .filter(
      (n): n is CanvasNode => n?.kind === "image" || n?.kind === "video",
    );
  const candidates = nodes.filter(
    (n) =>
      (n.kind === "reference" || n.kind === "image") &&
      !hungRefs.some((r) => r.from.id === n.id),
  );
  const [selectedCandidateId, setSelectedCandidateId] = useState<number | null>(
    null,
  );
  const onError = (e: unknown) =>
    onNotice(e instanceof Error ? e.message : "操作失败，再试一次");
  const reorder = useMutation({
    mutationFn: (edgeIds: number[]) =>
      api.reorderIncomingReferences({ nodeId: node.id, edgeIds }),
    onSuccess: () => {
      queryClient.invalidateQueries();
      onNotice("档案内参考图顺序已保存，连着的节点下次生成按新顺序");
    },
    onError,
  });
  const addRef = useMutation({
    mutationFn: (refNode: CanvasNode) =>
      api.createEdge({
        fromId: refNode.id,
        toId: node.id,
        label: refNode.meta.role ?? "自由参考",
      }),
    onSuccess: (_r, refNode) => {
      queryClient.invalidateQueries();
      onNotice(
        `已把「${refNode.title || "参考图"}」挂到档案「${node.title || "人物档案"}」（${refNode.meta.role ?? "自由参考"}），排在档案参考图最后`,
      );
    },
    onError,
  });
  const moveRef = (index: number, delta: -1 | 1) => {
    const ids = hungRefs.map((r) => r.edge.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    const [moved] = ids.splice(index, 1);
    if (moved == null) return;
    ids.splice(target, 0, moved);
    reorder.mutate(ids);
  };

  return (
    <div className="mt-4 rounded-2xl border border-[var(--border)] p-3.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <User size={15} className="shrink-0 text-[#a04d8c]" />
        档案参考图
        <Hint label="档案参考图">
          定妆照锁脸、服装图锁服装、背景图锁背景：挂在这里的图按这个顺序进入
          连着的节点的参考图序列（排在首帧之后、直连图之前），职责在参考图
          节点上选。改顺序、增删或换图后，所有连着的节点下次生成自动用新版。
          还没图的参考图生成时会跳过并在预览里警告，不会静默。
        </Hint>
      </p>
      {hungRefs.length === 0 ? (
        <p className="mt-1.5 text-xs leading-relaxed text-[var(--amber)]">
          还没挂参考图：下面选一张定妆照挂进来，档案才锁得住脸。
        </p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {hungRefs.map(({ edge, from }, i) => (
            <li
              key={edge.id}
              className="flex items-center gap-2 rounded-xl border border-[var(--border)] px-2.5 py-2"
            >
              <RefThumb
                mediaUrl={
                  from.mediaUrl && from.contentType?.startsWith("image/")
                    ? from.mediaUrl
                    : null
                }
                title={from.title}
              />
              <span className="shrink-0 text-xs font-semibold text-[var(--dim)]">
                {i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <button
                  type="button"
                  aria-label={`打开参考图「${from.title || "参考图"}」`}
                  className="block max-w-full truncate text-left text-sm font-medium"
                  onClick={() => onSelectNode(from.id)}
                >
                  {from.title || "参考图"}
                </button>
                <span className="mt-0.5 flex flex-wrap gap-1 text-[11px] text-[var(--dim)]">
                  <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                    {refRoleOf(edge, from)}
                  </span>
                  {!from.mediaUrl && (
                    <span className="rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 font-semibold text-[var(--amber)]">
                      还没图，生成时跳过
                    </span>
                  )}
                </span>
              </span>
              <button
                type="button"
                aria-label={`上移档案参考图「${from.title || "参考图"}」`}
                disabled={reorder.isPending || i === 0}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-35"
                onClick={() => moveRef(i, -1)}
              >
                <ArrowUp size={15} />
              </button>
              <button
                type="button"
                aria-label={`下移档案参考图「${from.title || "参考图"}」`}
                disabled={reorder.isPending || i === hungRefs.length - 1}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] disabled:opacity-35"
                onClick={() => moveRef(i, 1)}
              >
                <ArrowDown size={15} />
              </button>
              <DisconnectEdgeButton
                edge={edge}
                ariaLabel={`把参考图「${from.title || "参考图"}」从档案移除`}
                onNotice={onNotice}
              />
            </li>
          ))}
        </ul>
      )}
      {candidates.length > 0 ? (
        <div className="mt-2 flex gap-2">
          <select
            aria-label="选择要挂到档案的参考图"
            value={
              selectedCandidateId != null &&
              candidates.some((c) => c.id === selectedCandidateId)
                ? String(selectedCandidateId)
                : String(candidates[0]?.id ?? "")
            }
            onChange={(e) => setSelectedCandidateId(Number(e.target.value))}
            className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[#a04d8c]"
          >
            {candidates.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.title || KIND_LABEL[c.kind]}（{c.meta.role ?? "自由参考"}
                {c.mediaUrl ? "" : " · 还没图"}）
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="把所选参考图挂到档案"
            disabled={addRef.isPending}
            className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[#a04d8c] px-3.5 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
            onClick={() => {
              const picked =
                candidates.find((c) => c.id === selectedCandidateId) ??
                candidates[0];
              if (picked) addRef.mutate(picked);
            }}
          >
            {addRef.isPending ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Plus size={15} />
            )}
            挂到档案
          </button>
        </div>
      ) : (
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
          画布上没有可挂的参考图了：先在下方工具栏建参考图节点并上传定妆照，
          或从参考图连线到这个档案。
        </p>
      )}
      <p className="mt-2.5 px-1 text-xs leading-relaxed text-[var(--dim)]">
        {targets.length > 0
          ? `已连到 ${targets.map((t) => `「${t.title || KIND_LABEL[t.kind]}」`).join("、")}，改档案后这些节点下次生成自动用新版。`
          : "还没连到图片/视频节点：点下方「连线到…」再点目标节点，或在目标节点面板里连入这个档案。"}
      </p>
    </div>
  );
}

function AddButton({
  label,
  icon,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`添加${label}节点`}
      onClick={onClick}
      className="flex min-w-[44px] flex-col items-center gap-0.5 whitespace-nowrap rounded-xl px-1 py-1.5 text-[10px] text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
    >
      {icon}
      {label}
    </button>
  );
}

function NodeCard({
  node,
  queueItem,
  genMode,
  modelLabel,
  generateBar,
  linkedPromptTitles,
  characterInfo,
  durationWarning,
  seamMode,
  outgoingSeamLabel,
  oneTakeChip,
  geom,
  selected,
  highlighted,
  highlightNonce,
  connectSource,
  onConnectStart,
  onNotice,
  onSelectNode,
}: {
  node: CanvasNode;
  queueItem: QueueItem | null;
  genMode: ImageGenMode | null;
  modelLabel: string | null;
  /** Generate buttons pinned to the card bottom (image/video only). */
  generateBar: React.ReactNode;
  linkedPromptTitles: string[];
  /** 人物档案 card summary: hung pictures + how many nodes it feeds. */
  characterInfo?: {
    refs: { title: string; role: string; mediaUrl: string | null }[];
    targetCount: number;
  } | null;
  durationWarning: DurationWarning | null;
  seamMode: SeamMode | null;
  outgoingSeamLabel: string | null;
  /** 一镜到底 seam-state chip （等待上一段/尾帧待更新/尾帧承接）, if any. */
  oneTakeChip: string | null;
  geom: { x: number; y: number; w: number; h: number };
  selected: boolean;
  /** Search-locate flash; nonce restarts the animation per locate. */
  highlighted: boolean;
  highlightNonce: number;
  connectSource: boolean;
  onConnectStart: () => void;
  onNotice: NoticeFn;
  onSelectNode: (id: number) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const openImageLightbox = useOpenImageLightbox();
  // Card media load failure: remember which URL failed (a regenerated
  // result is a new URL and clears this by mismatch) and a retry nonce
  // that remounts the element, so a failed thumbnail shows an explicit
  // placeholder with 重试 instead of a blank area.
  const [failedMediaUrl, setFailedMediaUrl] = useState<string | null>(null);
  const [mediaRetryNonce, setMediaRetryNonce] = useState(0);
  // Actual duration of the current result file, probed from the video
  // element itself: if the generation service returned shorter than the
  // node's duration setting (e.g. ~10s for a 30s setting), the card says
  // so instead of dressing the setting up as the result's length.
  const [actualDuration, setActualDuration] = useState<{
    url: string;
    sec: number;
  } | null>(null);
  const mediaFailed = !!node.mediaUrl && failedMediaUrl === node.mediaUrl;
  const retryMedia = () => {
    setFailedMediaUrl(null);
    setMediaRetryNonce((n) => n + 1);
  };
  if (node.kind === "frame") {
    return (
      <div
        data-node-id={node.id}
        className={`absolute rounded-3xl border-2 border-dashed ${
          selected ? "border-[var(--accent)]" : "border-[var(--border)]"
        } bg-[var(--surface)]/25`}
        style={{ left: geom.x, top: geom.y, width: geom.w, height: geom.h, zIndex: 0 }}
      >
        <span className="font-display absolute left-4 top-2.5 text-lg tracking-wide text-[var(--dim)]">
          {node.title}
        </span>
        {highlighted && (
          <span
            key={highlightNonce}
            aria-hidden
            className="node-flash pointer-events-none absolute inset-0 rounded-3xl"
          />
        )}
        <ResizeHandle id={node.id} />
      </div>
    );
  }

  const isVideoMedia = node.contentType?.startsWith("video/");
  const showMedia = !!node.mediaUrl;
  const chips: string[] = [];
  if (node.kind === "reference" && node.meta.role) chips.push(node.meta.role);
  if (isStitchedOutput(node)) {
    chips.push("拼接成片");
    if (node.meta.durationSec) chips.push(formatClockSec(node.meta.durationSec));
    if (node.meta.stitchedFrom?.length) {
      chips.push(
        `${node.meta.stitchedFrom.length}段拼接${
          node.meta.stitchedFrom.some((s) => s.dissolvedFromPrev)
            ? "·含溶解"
            : ""
        }`,
      );
    }
  } else if (node.kind === "video") {
    const settingSec = node.meta.durationSec ?? 10;
    const actualSec =
      isVideoMedia && actualDuration?.url === node.mediaUrl
        ? actualDuration.sec
        : null;
    if (actualSec != null && Number.isFinite(actualSec) && actualSec > 0) {
      chips.push(`实际约${formatSec(Math.round(actualSec * 10) / 10)}秒`);
      if (Math.abs(actualSec - settingSec) > 1.5) {
        chips.push(`设定约${formatSec(settingSec)}秒`);
      }
    } else {
      chips.push(`设定约${formatSec(settingSec)}秒`);
    }
  }
  if (seamMode === "shot-cut") chips.push(cutSeamLabel(cutInfoFromNode(node)));
  if (seamMode === "first-frame") chips.push("首帧锁定 · 不切镜");
  if (seamMode === "one-take" && oneTakeChip) chips.push(oneTakeChip);
  else if (seamMode === "one-take") chips.push("一镜到底 · 尾帧承接");
  if (outgoingSeamLabel) chips.push(outgoingSeamLabel);
  const smartChip = node.meta.splitScope?.match(
    /(?:智能分镜|一镜到底)第\d+\/\d+段/,
  );
  if (smartChip) chips.push(smartChip[0]);
  if (node.kind === "video") {
    const intervals = normalizeNoCutIntervals(node.meta.noCutIntervals ?? [], node.meta.durationSec ?? 10);
    const cuts = node.meta.internalCuts ?? [];
    if (cuts.length > 0) {
      const effective = isLegacyWholeOneTake(node.meta) ? 0 : effectiveInternalCuts(cuts, intervals).length;
      const violating = cuts.length - effective;
      const anchors = effectiveInternalCuts(cuts, intervals)
        .map((c) => scaleAnchorLabel(c))
        .filter(Boolean);
      chips.push(
        `${violating > 0 ? `段内切镜${effective}次·${violating}次区间内不注入` : `段内切镜${effective}次`}${anchors.length > 0 && !isLegacyWholeOneTake(node.meta) ? `·景别锚点${anchors.join("、")}` : ""}`,
      );
    }
    for (const interval of intervals) chips.push(noCutIntervalLabel(interval));
  }
  if (
    smartChip &&
    seamMode == null &&
    node.meta.splitScope?.includes("首帧锁定")
  ) {
    chips.push("首帧锁定 · 不切镜");
  }
  if (node.kind === "image" && node.meta.orientation) {
    chips.push(
      node.meta.orientation === "landscape"
        ? "横图"
        : node.meta.orientation === "portrait"
          ? "竖图"
          : "方图",
    );
  }
  if (modelLabel) chips.push(modelLabel);
  if (node.kind === "character" && characterInfo) {
    chips.push(
      characterInfo.refs.length > 0
        ? `已挂${characterInfo.refs.length}张参考图`
        : "还没挂参考图",
    );
    chips.push(
      characterInfo.targetCount > 0
        ? `已连${characterInfo.targetCount}个节点`
        : "还没连到图片/视频",
    );
    if (node.meta.outfit) chips.push(`固定服装：${node.meta.outfit}`);
    if (node.meta.prohibitions) chips.push(`禁止：${node.meta.prohibitions}`);
  }
  if (node.meta.dialogue) chips.push(node.meta.dialogue);
  if (node.meta.frameAtSec != null) chips.push(`第${node.meta.frameAtSec.toFixed(1)}秒`);
  for (const title of linkedPromptTitles) chips.push(`提示词：${title}`);

  return (
    <article
      data-node-id={node.id}
      className={`absolute flex flex-col overflow-hidden rounded-2xl border bg-[var(--surface)] shadow-lg ${
        connectSource
          ? "border-[var(--accent)] ring-4 ring-[var(--accent)]/30"
          : selected
            ? "border-[var(--accent)] ring-2 ring-[var(--accent)]/40"
            : "border-[var(--border)]"
      } ${node.kind === "note" ? "bg-[var(--surface-2)]" : ""}`}
      style={{ left: geom.x, top: geom.y, width: geom.w, height: geom.h, zIndex: node.z + 2 }}
      aria-label={`${isStitchedOutput(node) ? "拼接成片" : KIND_LABEL[node.kind]}节点 ${node.title}`}
    >
      <header className="flex shrink-0 items-center gap-2 px-3.5 pb-1.5 pt-3">
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ background: KIND_COLOR[node.kind] }}
          aria-hidden
        />
        <span className="text-[11px] font-medium tracking-wide text-[var(--dim)]">
          {isStitchedOutput(node) ? "拼接成片" : KIND_LABEL[node.kind]}
        </span>
        {queueItem ? (
          <span className="ml-auto flex items-center gap-1.5 rounded-full bg-[var(--cyan)]/15 px-2 py-0.5 text-[11px] font-medium text-[var(--cyan)]">
            <span className="generating-dot h-1.5 w-1.5 rounded-full bg-[var(--cyan)]" />
            {queueItem.status === "running"
              ? `队列生成中 · 第${queueItem.position}段`
              : `排队中 · 第${queueItem.position}段`}
          </span>
        ) : (
          (node.status === "generating" || genMode != null) && (
            <span className="ml-auto flex items-center gap-1.5 rounded-full bg-[var(--cyan)]/15 px-2 py-0.5 text-[11px] text-[var(--cyan)]">
              <span className="generating-dot h-1.5 w-1.5 rounded-full bg-[var(--cyan)]" />
              {genMode === "text"
                ? "文生图生成中"
                : genMode === "image"
                  ? "图生图生成中"
                  : "生成中"}
            </span>
          )
        )}
        {node.status === "failed" && genMode == null && !queueItem && (
          <span className="ml-auto rounded-full bg-[var(--accent)]/12 px-2 py-0.5 text-[11px] text-[var(--accent)]">
            生成失败
          </span>
        )}
        {node.status === "done" && showMedia && genMode == null && !queueItem && (
          <span className="ml-auto shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
            {node.versionCount > 1 && node.currentVersionNumber != null
              ? `第${node.currentVersionNumber}版 · 共${node.versionCount}版`
              : "已有结果"}
          </span>
        )}
      </header>
      <h2 className="font-display line-clamp-2 shrink-0 px-3.5 text-[17px] leading-snug">
        {node.title || "未命名"}
      </h2>

      {node.kind === "character" && (
        <div className="mx-3.5 mb-2 mt-2 shrink-0">
          {characterInfo && characterInfo.refs.length > 0 ? (
            <div className="flex gap-1.5 overflow-hidden">
              {characterInfo.refs.slice(0, 4).map((ref, i) => (
                <span key={`${ref.title}-${i}`} className="min-w-0 flex-1">
                  {ref.mediaUrl ? (
                    <img
                      src={ref.mediaUrl}
                      alt={ref.title}
                      draggable={false}
                      className="h-16 w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] object-contain"
                    />
                  ) : (
                    <span className="flex h-16 w-full items-center justify-center rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface-2)] text-[11px] text-[var(--amber)]">
                      还没图
                    </span>
                  )}
                  <span className="mt-0.5 block truncate text-center text-[10px] text-[var(--dim)]">
                    {ref.role}
                  </span>
                </span>
              ))}
              {characterInfo.refs.length > 4 && (
                <span className="flex h-16 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[11px] text-[var(--dim)]">
                  +{characterInfo.refs.length - 4}
                </span>
              )}
            </div>
          ) : (
            <div className="flex min-h-[64px] items-center justify-center rounded-xl border border-dashed border-[var(--border)] px-4 text-center text-xs leading-relaxed text-[var(--dim)]">
              点开挂定妆照、服装图，写好特征/服装/禁止项，再连到图片或视频段
            </div>
          )}
        </div>
      )}

      {showMedia ? (
        isVideoMedia ? (
          // min-h keeps the result visible even on a short card: the
          // media area is the point of the card, secondary text below
          // clips first (nodeGeom also floors media-card height).
          <div className="relative mx-3.5 mb-2 mt-2 min-h-[120px] flex-1 overflow-hidden rounded-xl bg-black/85">
            {node.mediaUrl && (
              <BufferedVideo
                key={node.mediaUrl}
                src={node.mediaUrl}
                priority="card"
                title={node.title || "视频段"}
                controls
                videoRef={videoRef}
                wrapperClassName="h-full w-full"
                className="h-full w-full object-contain"
                ariaLabel={`${node.title} 视频`}
                onLoadedMetadata={(e) => {
                  const sec = e.currentTarget.duration;
                  if (node.mediaUrl && Number.isFinite(sec) && sec > 0) {
                    setActualDuration({ url: node.mediaUrl, sec });
                  }
                }}
              />
            )}
          </div>
        ) : (
          // Whole-picture thumbnail: contain (never cropped, portrait
          // or landscape) on a neutral ground. A tap opens the
          // lightbox via the canvas gesture handler (data-zoom-*),
          // a drag still moves the node; keyboard Enter/Space too.
          <div
            data-zoom-src={mediaFailed ? undefined : (node.mediaUrl ?? undefined)}
            data-zoom-title={node.title || KIND_LABEL[node.kind]}
            role="button"
            tabIndex={0}
            aria-label={`放大查看「${node.title || KIND_LABEL[node.kind]}」图片`}
            title="点图片放大查看"
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && node.mediaUrl) {
                e.preventDefault();
                openImageLightbox({
                  src: node.mediaUrl,
                  title: node.title || KIND_LABEL[node.kind],
                });
              }
            }}
            className="relative mx-3.5 mb-2 mt-2 min-h-[120px] flex-1 cursor-zoom-in overflow-hidden rounded-xl bg-[var(--surface-2)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            {mediaFailed ? (
              <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 px-4 text-center">
                <p className="text-xs leading-relaxed text-[var(--dim)]">
                  图片加载失败，当前版还在，点重试重新加载
                </p>
                <button
                  type="button"
                  aria-label={`重新加载「${node.title || KIND_LABEL[node.kind]}」图片`}
                  onClick={(e) => {
                    e.stopPropagation();
                    retryMedia();
                  }}
                  style={{ minHeight: 32 }}
                  className="rounded-full border border-[var(--accent)] px-4 py-1 text-xs font-semibold text-[var(--accent)]"
                >
                  重试
                </button>
              </div>
            ) : (
              <>
                <img
                  key={`${node.mediaUrl ?? "none"}:${mediaRetryNonce}`}
                  src={node.mediaUrl ?? undefined}
                  alt={node.title || KIND_LABEL[node.kind]}
                  onError={() => setFailedMediaUrl(node.mediaUrl)}
                  className="h-full w-full object-contain"
                  draggable={false}
                />
                <span
                  aria-hidden
                  className="pointer-events-none absolute bottom-1.5 right-1.5 flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white"
                >
                  <Maximize size={11} /> 放大
                </span>
              </>
            )}
          </div>
        )
      ) : (node.kind === "reference" || node.kind === "image" || node.kind === "video") && (
        <div className="mx-3.5 mb-2 mt-2 flex min-h-[72px] flex-1 items-center justify-center rounded-xl border border-dashed border-[var(--border)] px-4 text-center text-xs leading-relaxed text-[var(--dim)]">
          {queueItem?.status === "queued"
            ? "已在批量队列中排队，前面段生成完会自动开始这一段"
            : node.status === "generating" || genMode != null
              ? genMode === "text"
              ? "正在文生图，好了会自动出现在这里"
              : genMode === "image"
                ? "正在图生图，好了会自动出现在这里"
                : "正在生成，好了会自动出现在这里"
            : node.kind === "reference"
              ? "选中后在面板里上传参考图"
              : node.kind === "image"
                ? "写好提示词后，点下方「文生图」或「图生图」"
                : "点下方「生成这一段」，或点开上传已有视频"}
        </div>
      )}

      {showMedia && isVideoMedia && node.kind === "video" && (
        <div className="px-3.5 pb-2">
          <FrameButtons
            node={node}
            variant="card"
            getCurrentTime={() => videoRef.current?.currentTime ?? 0}
            onNotice={onNotice}
          />
        </div>
      )}

      {showMedia && !isVideoMedia && node.kind === "reference" && (
        <div className="space-y-1.5 px-3.5 pb-2">
          <DeriveImageButton
            node={node}
            variant="card"
            onNotice={onNotice}
            onCreated={onSelectNode}
          />
          <ConvertBackToImageButton node={node} variant="card" onNotice={onNotice} />
        </div>
      )}

      {showMedia && !isVideoMedia && node.kind === "image" && (
        <div className="px-3.5 pb-2">
          <ConvertToReferenceButton node={node} variant="card" onNotice={onNotice} />
        </div>
      )}

      {node.body && (
        <p
          className={`whitespace-pre-line px-3.5 text-xs leading-relaxed text-[var(--dim)] ${
            showMedia
              ? // With generate buttons at the bottom, one line of body
                // keeps the preview from being squeezed away.
                generateBar
                ? "line-clamp-1 pb-1.5"
                : "line-clamp-2 pb-2"
              : "line-clamp-[9] min-h-0 flex-1 overflow-hidden pb-2"
          }`}
        >
          {node.body}
        </p>
      )}
      {(chips.length > 0 || durationWarning || node.currentConsistency) && (
        <div
          className={`flex flex-wrap gap-1.5 px-3.5 pt-1 ${generateBar ? "pb-1.5" : "pb-3"} ${
            // With a result on the card, chips get one row: extra rows
            // used to squeeze the picture away on short cards. The
            // full set stays readable in the detail panel.
            showMedia ? "max-h-[30px] shrink-0 overflow-hidden" : ""
          }`}
        >
          {node.currentConsistency && (
            <span
              className={`flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 text-[11px] font-semibold ${consistencyStatusClass(node.currentConsistency.overall)}`}
              title={`当前第${node.currentConsistency.versionNumber}版手动检查结论，点开节点看逐项说明`}
            >
              <Eye size={11} className="shrink-0" />
              一致性：{CONSISTENCY_STATUS_LABEL[node.currentConsistency.overall]}
            </span>
          )}
          {durationWarning && (
            <span
              className="flex max-w-full items-center gap-1 truncate rounded-full border border-[var(--amber)] bg-[var(--amber)]/15 px-2 py-0.5 text-[11px] font-semibold text-[var(--amber)]"
              title={`${durationWarning.reasons.join("；")}。点下方「生成这一段」会先提醒拆段，也可以点开节点处理。`}
            >
              <AlertTriangle size={11} className="shrink-0" />
              超过30秒 · 建议拆段
            </span>
          )}
          {chips.map((chip) => (
            <span
              key={chip}
              className="max-w-full truncate rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--dim)]"
            >
              {chip}
            </span>
          ))}
        </div>
      )}

      {generateBar}

      {highlighted && (
        <span
          key={highlightNonce}
          aria-hidden
          className="node-flash pointer-events-none absolute inset-0 z-10 rounded-2xl"
        />
      )}
      {node.kind !== "note" && (
        <button
          type="button"
          aria-label={`从「${node.title}」连线到其他节点`}
          title="连线"
          onClick={(e) => {
            e.stopPropagation();
            onConnectStart();
          }}
          className="absolute -right-3 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] shadow hover:text-[var(--accent)]"
          style={{ minHeight: 28 }}
        >
          <Link2 size={13} />
        </button>
      )}
      <ResizeHandle id={node.id} />
    </article>
  );
}

function ResizeHandle({ id }: { id: number }) {
  return (
    <span
      data-resize-id={id}
      aria-hidden
      className="absolute bottom-1 right-1 h-5 w-5 cursor-nwse-resize rounded-md opacity-50"
      style={{
        background:
          "linear-gradient(135deg, transparent 55%, var(--dim) 55%, var(--dim) 65%, transparent 65%, transparent 75%, var(--dim) 75%, var(--dim) 85%, transparent 85%)",
      }}
    />
  );
}

function EdgeInspector({
  edge,
  fromTitle,
  toTitle,
  onClose,
  onNotice,
}: {
  edge: CanvasEdge;
  fromTitle: string;
  toTitle: string;
  onClose: () => void;
  onNotice: NoticeFn;
}) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState(edge.label);
  const invalidate = () => queryClient.invalidateQueries();
  const save = useMutation({
    mutationFn: () => api.updateEdge({ id: edge.id, label }),
    onSuccess: () => {
      invalidate();
      onNotice("连线标签已保存");
    },
    onError: (e) => onNotice(e instanceof Error ? e.message : "保存失败"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteEdge({ id: edge.id }),
    onSuccess: (r) => {
      invalidate();
      onClose();
      onNotice(r.message, { trashId: r.trashId });
    },
    onError: (e) => onNotice(e instanceof Error ? e.message : "删除失败"),
  });
  return (
    <section
      aria-label="连线设置"
      className="absolute z-40 border-[var(--border)] bg-[var(--surface)] shadow-2xl max-md:inset-x-0 max-md:bottom-0 max-md:rounded-t-3xl max-md:border-t md:bottom-0 md:right-0 md:top-0 md:w-[340px] md:border-l"
    >
      <div className="p-5 pb-safe">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs text-[var(--dim)]">连线</p>
            <h2 className="font-display mt-1 text-lg leading-snug">
              {fromTitle || "节点"} → {toTitle || "节点"}
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭连线设置"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
        <label className="mt-4 flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]" htmlFor="edge-label">
          这条线的意思（如 锁脸 / 首帧 / 接上一段）
          <Hint label="断开连线">
            断开后对方的参考图编号自动收紧；这条线进回收站，可撤销恢复到原来的顺序编号，
            刷新后也能在顶栏「回收站」里恢复。也可以在节点面板的连线列表里逐条断开。
          </Hint>
        </label>
        <input
          id="edge-label"
          {...FIELDS.updateEdge.label}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          className="mt-1.5 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--accent)]"
        />
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            disabled={save.isPending}
            className="flex-1 rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
            onClick={() => save.mutate()}
          >
            保存标签
          </button>
          <button
            type="button"
            disabled={remove.isPending}
            className="flex items-center gap-1.5 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm text-[var(--accent)] disabled:opacity-60"
            onClick={() => remove.mutate()}
          >
            <Unlink size={15} /> 断开连线
          </button>
        </div>
      </div>
    </section>
  );
}

function SmartStoryboardButton({
  pending,
  disabled,
  onClick,
  large,
}: {
  pending: boolean;
  disabled?: boolean;
  onClick: () => void;
  large?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled || pending}
      onClick={onClick}
      aria-label="智能分镜拆段（自动改写每段提示词）"
      className={
        large
          ? "flex w-full items-center justify-center gap-2 rounded-full bg-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[#0b2226] disabled:opacity-60"
          : "flex items-center gap-1.5 rounded-full bg-[var(--cyan)] px-3.5 py-2 text-xs font-semibold text-[#0b2226] disabled:opacity-60"
      }
    >
      {pending ? (
        <Loader2 size={large ? 16 : 13} className="animate-spin" />
      ) : (
        <Clapperboard size={large ? 16 : 13} />
      )}
      {pending ? "正在智能分镜…" : "智能分镜拆段（自动改写每段提示词）"}
    </button>
  );
}

function OneTakeButton({
  pending,
  disabled,
  onClick,
  large,
}: {
  pending: boolean;
  disabled?: boolean;
  onClick: () => void;
  large?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled || pending}
      onClick={onClick}
      aria-label="一镜到底拆段（自动尾帧承接）"
      className={
        large
          ? "flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[var(--cyan)] disabled:opacity-60"
          : "flex items-center gap-1.5 rounded-full border border-[var(--cyan)] px-3.5 py-2 text-xs font-semibold text-[var(--cyan)] disabled:opacity-60"
      }
    >
      {pending ? (
        <Loader2 size={large ? 16 : 13} className="animate-spin" />
      ) : (
        <Film size={large ? 16 : 13} />
      )}
      {pending ? "正在一镜到底拆段…" : "一镜到底拆段（自动尾帧承接）"}
    </button>
  );
}

/** Wiring every generation surface (card buttons, panel, split dialog) shares. */
type GenerationWiring = {
  node: CanvasNode;
  /** Active batch-queue place (queued/running) for this node, if any. */
  queueItem?: QueueItem | null;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  imageModelPresets: ImageModelPreset[];
  presetsLoaded: boolean;
  genMode: ImageGenMode | null;
  inFlightMode: GenInFlightMode | null;
  onGenInFlightChange: (nodeId: number, mode: GenInFlightMode | null) => void;
  onImageGenModeChange: (
    nodeId: number,
    mode: ImageGenMode | null,
    phase?: "starting" | "running",
  ) => void;
  onNotice: NoticeFn;
  onOpenModelPresets: () => void;
  onSelectNode: (id: number) => void;
  /** Fresh unsaved panel draft for this node, if the panel is open on it. */
  resolveDraft: () => NodeDraft | null;
  /** Save unsaved panel edits before generating (no-op from a card). */
  flushDraft: () => Promise<void>;
};

/**
 * The one generation logic for image/video nodes, used by the card
 * buttons, the detail panel, and the card-triggered split dialog alike:
 * same brief/preset guards, same mutations, same pending semantics, same
 * over-30-second interception （智能分镜 / 一键拆段 / 仍按约30秒 / 返回修改）.
 * The panel passes its unsaved draft for live warnings; card surfaces
 * pass draft=null (saved node values) but still resolve/flush the open
 * panel's draft at click time so they never generate from stale text.
 */
function useNodeGeneration(
  args: GenerationWiring & {
    draft: NodeDraft | null;
    /** Card video button: hand the overlong warning to the App dialog host. */
    onOverlong?: (warning: DurationWarning) => void;
    autoOpenSplitDialog?: boolean;
    initialWarning?: DurationWarning | null;
    onReturnToEdit?: () => void;
    /**
     * Card 文生图 button on a node with linked references: hand the
     * 「会忽略参考图」 confirmation to the App dialog host (the panel
     * shows it inline instead).
     */
    onTextIgnoreRefs?: () => void;
    autoOpenTextIgnoreConfirm?: boolean;
  },
) {
  const {
    node,
    queueItem,
    nodes,
    edges,
    imageModelPresets,
    presetsLoaded,
    genMode,
    inFlightMode,
    onGenInFlightChange,
    onImageGenModeChange,
    onNotice,
    onOpenModelPresets,
    onSelectNode,
    resolveDraft,
    flushDraft,
    draft,
    onOverlong,
    autoOpenSplitDialog,
    initialWarning,
    onReturnToEdit,
    onTextIgnoreRefs,
    autoOpenTextIgnoreConfirm,
  } = args;
  const queryClient = useQueryClient();
  const invalidate = useCallback(() => queryClient.invalidateQueries(), [queryClient]);
  const [showSplitConfirm, setShowSplitConfirm] = useState(!!autoOpenSplitDialog);
  // 文生图 on a node with linked references first asks: text-only
  // generation ignores every linked reference, so a misclick would
  // silently drop the face/outfit/background consistency the links
  // exist for. Confirming runs the usual 文生图; cancelling changes
  // nothing (no generation, no state change).
  const [showTextIgnoreConfirm, setShowTextIgnoreConfirm] = useState(
    !!autoOpenTextIgnoreConfirm,
  );
  useEffect(() => {
    if (!showTextIgnoreConfirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowTextIgnoreConfirm(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showTextIgnoreConfirm]);
  // 智能分镜 / 一镜到底拆段： plan first (preview, nothing created),
  // apply only on confirm. One flow, two seam modes.
  const [smartPlan, setSmartPlan] = useState<
    ApiResponse<typeof api, "planSmartStoryboard">["plan"]
  >(null);
  const [smartError, setSmartError] = useState<string | null>(null);
  const [planMode, setPlanMode] = useState<"smart" | "one-take">("smart");
  const planModeLabel = planMode === "one-take" ? "一镜到底拆段" : "智能分镜";

  const incoming = incomingFor(node.id, nodes, edges);
  // Effective references in generation order （首帧 → 人物档案参考图 →
  // 直连参考图， duplicates once), including linked-but-empty ones:
  // 文生图 ignores all of them, so the confirmation counts and names
  // every one with its source.
  const linkedRefs = effectiveRefsFor(node.id, nodes, edges);
  const linkedProfiles = characterProfilesFor(node.id, nodes, edges);
  const refCount = linkedRefs.length;
  // 图生图 can only carry references that actually have a picture;
  // a linked-but-empty reference would silently not be passed along.
  const refWithMediaCount = linkedRefs.filter(
    (r) => r.from.mediaUrl && r.from.contentType?.startsWith("image/"),
  ).length;
  const linkedPrompts = incoming.filter((r) => r.from.kind === "prompt");
  const linkedPromptsWithText = linkedPrompts.filter((r) => r.from.body.trim());
  // Prompt nodes this node links OUT to: the reversed direction. Their
  // text is never carried into generation, which reads as "提示词节点连
  // 了却还让填提示词" unless the surface names the direction problem.
  const outgoingPrompts = edges
    .filter((e) => e.fromId === node.id)
    .sort((a, b) => a.id - b.id)
    .map((e) => nodes.find((n) => n.id === e.toId))
    .filter((n): n is CanvasNode => n?.kind === "prompt");
  const reversedPrompts = outgoingPrompts.filter((n) => n.body.trim());

  const draftNow = (): NodeDraft =>
    resolveDraft() ?? { title: node.title, body: node.body, meta: node.meta };
  const warningFor = (d: NodeDraft): DurationWarning | null =>
    node.kind === "video" && !isStitchedOutput(node)
      ? detectDurationWarning({
          title: d.title,
          body: d.body,
          durationSec: d.meta.durationSec,
          splitScope: d.meta.splitScope,
          linkedPrompts: linkedPrompts.map((r) => r.from),
        })
      : null;
  // Live over-30-second check (panel: against unsaved edits, so the
  // reminder appears as soon as the brief runs long). The card dialog
  // host falls back to the warning the card computed at click time.
  const durationWarning =
    warningFor(draft ?? { title: node.title, body: node.body, meta: node.meta }) ??
    initialWarning ??
    null;
  // 一镜到底 tail-frame state for this segment (null unless marked and
  // chained): drives the generate-button label and the waiting guard.
  const oneTakeState = oneTakeStateFor(node, nodes, edges);
  const nextSegmentNode = edges
    .filter((e) => e.fromId === node.id)
    .sort((a, b) => a.id - b.id)
    .map((e) => nodes.find((n) => n.id === e.toId))
    .find(
      (n): n is CanvasNode => n?.kind === "video" && !isStitchedOutput(n),
    );

  // Per-node image model choice: no preset selected = built-in (default,
  // existing flow untouched); a preset selected = that user-entered
  // endpoint generates this node's 文生图 / 图生图.
  const selectedPresetId =
    node.kind === "image" ? ((draft?.meta ?? node.meta).imageModelPresetId ?? null) : null;
  const selectedPreset =
    selectedPresetId != null
      ? imageModelPresets.find((p) => p.id === selectedPresetId)
      : undefined;
  const presetMissing = selectedPresetId != null && presetsLoaded && !selectedPreset;
  const presetIncomplete = !!selectedPreset && !selectedPreset.complete;
  // A generation brief counts from either source: this node's own box
  // (unsaved edits included) or a prompt node linked INTO it with text.
  // With a linked prompt the box may stay empty; box text, when present,
  // rides along as a supplement. Only when both are empty is generation
  // blocked — and then the notice names the actual case, including a
  // reversed link （图片 → 提示词）, instead of a generic "填提示词".
  const guardBriefReady = (): boolean => {
    if (draftNow().body.trim() || linkedPromptsWithText.length > 0) return true;
    // A linked 人物档案 with text rules is a brief source (mirrors the
    // server's generationBriefError).
    if (
      linkedProfiles.some(
        (p) =>
          p.from.body.trim() ||
          p.from.meta.outfit?.trim() ||
          p.from.meta.prohibitions?.trim(),
      )
    )
      return true;
    const selfLabel = node.kind === "video" ? "视频段" : "图片节点";
    if (reversedPrompts.length > 0) {
      const names = reversedPrompts.map((n) => `「${n.title || "提示词"}」`).join("、");
      onNotice(
        `连线方向反了：现在是${selfLabel}连到提示词节点${names}，提示词不会被带入生成。请删掉这条线，改成从提示词节点连到这个${selfLabel}（提示词 → ${selfLabel}），或直接在本节点框里写提示词。`,
      );
      return false;
    }
    if (linkedPrompts.length > 0) {
      const names = linkedPrompts.map((r) => `「${r.from.title || "提示词"}」`).join("、");
      onNotice(
        `连入的提示词节点${names}里还没有文字，这个节点自己的框也是空的。在提示词节点里写好，或直接在本节点框里写，再生成。`,
      );
      return false;
    }
    onNotice(
      node.kind === "video"
        ? "这一段还没有提示词：在本节点框里写，或把一个有内容的提示词节点连到这一段（从提示词节点连到视频段），再生成。"
        : "还没有提示词：在本节点框里写，或把一个有内容的提示词节点连到这里（从提示词节点连到图片节点），再生成。",
    );
    return false;
  };
  const guardPresetReady = (): boolean => {
    const presetId = node.kind === "image" ? (draftNow().meta.imageModelPresetId ?? null) : null;
    if (presetId == null) return true;
    const preset = imageModelPresets.find((p) => p.id === presetId);
    if (!preset) {
      if (!presetsLoaded) return true;
      onNotice("这个节点选的预设模型已被删除，请重新选择自带模型或其它预设");
      return false;
    }
    if (!preset.complete) {
      onNotice(
        `预设「${preset.name}」还没填完整（缺${preset.missingFields.join("、")}），先补齐配置再生成`,
      );
      onOpenModelPresets();
      return false;
    }
    return true;
  };

  const onError = (e: unknown) => onNotice(e instanceof Error ? e.message : "操作失败，再试一次");

  const generateImage = useMutation({
    mutationFn: async () => {
      await flushDraft();
      return api.generateImage({ nodeId: node.id });
    },
    onSuccess: (r) => {
      invalidate();
      onNotice(
        r.ok
          ? selectedPreset
            ? r.imageCount && r.imageCount > 1
              ? `文生图好了（预设「${selectedPreset.name}」一次返回 ${r.imageCount} 张，第 1 张在本节点${versionSavedText(r.versionNumber, r.versionCount)}，其余已在旁边新建节点并各记为第1版）`
              : `文生图好了（预设「${selectedPreset.name}」）${versionSavedText(r.versionNumber, r.versionCount)}`
            : `文生图好了${versionSavedText(r.versionNumber, r.versionCount)}`
          : `文生图失败：${r.error ?? "再试一次"}${node.mediaUrl ? "，当前版不变" : ""}`,
      );
    },
    onError,
    // 文生图 is synchronous (built-in and preset alike): settled means
    // done or failed, so the mode clears and both buttons restore.
    onSettled: () => {
      onImageGenModeChange(node.id, null);
      onGenInFlightChange(node.id, null);
    },
  });
  const requestGeneration = useMutation({
    mutationFn: async () => {
      await flushDraft();
      if (node.kind === "image" && (draftNow().meta.imageModelPresetId ?? null) != null) {
        // Preset 图生图: hand the effective reference pictures
        // （首帧 → 人物档案 → 直连， duplicates once) to the server in
        // exactly the order it expects, which calls the user's
        // endpoint with its key.
        const mediaRefs = effectiveRefsFor(node.id, nodes, edges)
          .filter(
            (r) => r.from.mediaUrl && r.from.contentType?.startsWith("image/"),
          )
          .map((r) => r.from);
        const referenceImages = await Promise.all(mediaRefs.map(prepareReferenceImage));
        return api.requestGeneration({ nodeId: node.id, referenceImages });
      }
      return api.requestGeneration({ nodeId: node.id });
    },
    onSuccess: (r) => {
      invalidate();
      // Preset 图生图 is synchronous, and a failed start never begins:
      // both clear the mode here. A successful built-in 图生图 keeps it as
      // "running" — generation continues in the background and App clears
      // the mode when the node status leaves "generating" (or after a
      // grace period if it finished before that was ever observed).
      if (node.kind === "image" && (selectedPresetId != null || !r.ok)) {
        onImageGenModeChange(node.id, null);
      } else if (node.kind === "image") {
        onImageGenModeChange(node.id, "image", "running");
      }
      if (node.kind === "image" && selectedPreset) {
        onNotice(
          r.ok
            ? r.imageCount && r.imageCount > 1
              ? `图生图好了（预设「${selectedPreset.name}」一次返回 ${r.imageCount} 张，第 1 张在本节点${versionSavedText(r.versionNumber, r.versionCount)}，其余已在旁边新建节点并各记为第1版）`
              : `图生图好了（预设「${selectedPreset.name}」）${versionSavedText(r.versionNumber, r.versionCount)}`
            : `图生图失败：${r.error ?? "再试一次"}${node.mediaUrl ? "，当前版不变" : ""}`,
        );
        return;
      }
      onNotice(
        (r.ok
          ? node.kind === "video"
            ? node.mediaUrl
              ? "已开始重新生成这一段，好了会保存为新版本，旧版保留在版本历史里"
              : "已开始生成这一段，好了会自动出现在节点里并保存为第1版"
            : node.mediaUrl
              ? "已开始重新图生图（带参考图），好了会保存为新版本，旧版保留在版本历史里"
              : "已开始图生图（带参考图），好了会自动出现在节点里并保存为第1版"
          : `没能开始生成：${r.error ?? "再试一次"}${node.mediaUrl ? "，当前版不变" : ""}`) +
          (r.ok && r.tailFrameNote ? `。${r.tailFrameNote}` : ""),
      );
    },
    onError: (e) => {
      if (node.kind === "image") onImageGenModeChange(node.id, null);
      onError(e);
    },
    onSettled: () => onGenInFlightChange(node.id, null),
  });
  const nextSegment = useMutation({
    mutationFn: async (args?: { splitOverlong?: boolean; detectedSeconds?: number }) => {
      await flushDraft();
      return api.createNextSegment({ nodeId: node.id, ...args });
    },
    onSuccess: (r, vars) => {
      invalidate();
      onSelectNode(r.id);
      if (vars?.splitOverlong) {
        const seamText =
          r.seamMode === "one-take"
            ? "一镜到底：生成时自动取上一段尾帧作图1首帧"
            : r.seamMode === "first-frame"
              ? "尾帧作首帧、无切镜接续"
              : "智能切镜 · 普通镜头切换（机械拆段默认）";
        onNotice(
          (vars.detectedSeconds ?? 0) > SEGMENT_LIMIT_SEC * 2
            ? `已拆段：上一段按前30秒，这一段约${formatSec(r.nextDurationSec)}秒（${seamText}）。原稿还超过两段，这一段会继续提醒拆段`
            : `已拆段：上一段只演前30秒，这一段约${formatSec(r.nextDurationSec)}秒承接后半（${seamText}）。检查一下两段的分界，停在动作停顿处最好`,
        );
      } else {
        onNotice(
          r.seamMode === "one-take"
            ? "下一段已建好（一镜到底）：骨架和参考图都带过去了，生成时自动取上一段尾帧作图1首帧，不切镜"
            : r.seamMode === "first-frame"
              ? "下一段已建好：骨架和参考图都带过去了，尾帧作首帧、无切镜接续"
              : "下一段已建好：骨架和参考图都带过去了，这个接缝是智能切镜 · 普通镜头切换（可在下一段面板改成一镜到底）",
        );
      }
    },
    onError,
  });
  const planSmart = useMutation({
    mutationFn: async (mode: "smart" | "one-take") => {
      // Flush unsaved edits first so the model reads the latest brief.
      await flushDraft();
      return api.planSmartStoryboard({
        nodeId: node.id,
        detectedSeconds: durationWarning?.seconds,
        mode,
      });
    },
    onSuccess: (r, mode) => {
      const label = mode === "one-take" ? "一镜到底拆段" : "智能分镜";
      if (r.ok && r.plan) {
        setSmartError(null);
        setShowSplitConfirm(false);
        setSmartPlan(r.plan);
      } else {
        // No nodes were created; keep the split dialog open with the
        // reason so the user can retry or fall back to 一键拆段.
        setSmartError(r.error ?? `${label}没成功，可以重试，或改用机械一键拆段。`);
        setShowSplitConfirm(true);
      }
    },
    onError: (e, mode) => {
      const label = mode === "one-take" ? "一镜到底拆段" : "智能分镜";
      setSmartError(
        `${label}没成功：${e instanceof Error ? e.message : "再试一次"}。没有建任何节点，可以重试，或改用机械一键拆段。`,
      );
      setShowSplitConfirm(true);
    },
  });
  const applySmart = useMutation({
    mutationFn: async () => {
      if (!smartPlan) throw new Error(`还没有${planModeLabel}方案`);
      return api.applySmartStoryboard({
        nodeId: node.id,
        totalDurationSec: smartPlan.totalDurationSec,
        segments: smartPlan.segments,
        mode: smartPlan.mode,
      });
    },
    onSuccess: (r) => {
      invalidate();
      setSmartPlan(null);
      setSmartError(null);
      onSelectNode(r.firstId);
      onNotice(
        `拆段已建好${r.ids.length}段（${smartPlan?.segments.slice(1).map((seg) => seg.seamLabel).join("；") || "单段"}）：每段提示词已独立改写，逐接缝承接方式、段内切镜（含景别占比锚点）与无切镜区间已随段保存。原节点保留没动；整链排队按接缝走。`,
      );
    },
    onError: (e) => {
      setSmartError(
        `落画布没成功：${e instanceof Error ? e.message : "再试一次"}。没有建半成品节点，可以重试确认，或取消改用机械一键拆段。`,
      );
    },
  });

  // Any generation in flight on this node (either mode, or a video
  // segment): used only to disable controls, never to spin a button —
  // spinners are mode-specific below. inFlightMode is the App registry,
  // so a request started from the card disables the panel and vice versa
  // before the server status flips.
  const generating =
    node.status === "generating" ||
    queueItem != null ||
    inFlightMode != null ||
    generateImage.isPending ||
    requestGeneration.isPending;
  // Mode-specific pending for the two image buttons: only the button that
  // was actually clicked spins and says 正在…; the other stays disabled
  // (no concurrent overwrite of the same node) with its plain label plus
  // a waiting note. genMode covers reopening the panel mid-generation and
  // the built-in 图生图 background phase after its request has returned;
  // the mutation flags + registry cover the synchronous request itself,
  // whichever surface started it. A node found "generating" with no
  // known mode (started elsewhere) spins neither.
  const textGenPending =
    node.kind === "image" &&
    (inFlightMode === "text" ||
      generateImage.isPending ||
      (genMode === "text" && node.status === "generating"));
  const imageGenPending =
    node.kind === "image" &&
    (inFlightMode === "image" ||
      requestGeneration.isPending ||
      (genMode === "image" && node.status === "generating"));
  const unknownGenPending =
    node.kind === "image" &&
    node.status === "generating" &&
    !textGenPending &&
    !imageGenPending;
  const videoGenPending =
    node.kind === "video" &&
    (inFlightMode === "video" ||
      requestGeneration.isPending ||
      node.status === "generating");

  const beginTextImage = () => {
    onImageGenModeChange(node.id, "text");
    onGenInFlightChange(node.id, "text");
    generateImage.mutate();
  };
  const startTextImage = () => {
    if (generating) return;
    // Brief/preset guards first: an empty prompt or an incomplete
    // preset reports itself directly instead of stacking behind the
    // ignore-references confirmation.
    if (!guardBriefReady() || !guardPresetReady()) return;
    if (node.kind === "image" && refCount > 0) {
      if (onTextIgnoreRefs) onTextIgnoreRefs();
      else setShowTextIgnoreConfirm(true);
      return;
    }
    beginTextImage();
  };
  const confirmTextImage = () => {
    // Re-check at confirm time (the brief may have changed while the
    // dialog was open); a failed guard closes the dialog and reports
    // itself, so the two never stack.
    if (generating || !guardBriefReady() || !guardPresetReady()) {
      setShowTextIgnoreConfirm(false);
      return;
    }
    setShowTextIgnoreConfirm(false);
    beginTextImage();
  };
  const startImageImage = () => {
    if (generating || refWithMediaCount === 0) return;
    if (!guardBriefReady() || !guardPresetReady()) return;
    onImageGenModeChange(node.id, "image");
    onGenInFlightChange(node.id, "image");
    requestGeneration.mutate();
  };
  const startVideoGeneration = () => {
    if (generating) return;
    onGenInFlightChange(node.id, "video");
    requestGeneration.mutate();
  };
  const startVideo = () => {
    if (queueItem) {
      onNotice(
        queueItem.status === "running"
          ? "这一段正在批量队列中生成，等它完成或在详情面板队列区取消队列"
          : "这一段已在批量队列中排队，等前面段生成完会自动开始；想单独生成先在详情面板队列区取消队列",
      );
      return;
    }
    if (generating) return;
    if (!guardBriefReady()) return;
    // 一镜到底： without a previous result there is no tail frame, so
    // this segment cannot start — say so plainly instead of quietly
    // generating shot-cut. (An overlong brief still gets the split
    // dialog below; the server enforces the same guard.)
    if (
      oneTakeState &&
      oneTakeState.waiting &&
      !oneTakeState.prevHasResult &&
      !warningFor(draftNow())
    ) {
      onNotice(
        `等待上一段：这一段是一镜到底，需要上一段「${oneTakeState.prev.title || "上一段"}」的尾帧作首帧，上一段还没有生成结果。先生成上一段，或用整链排队生成（队列按这个接缝的一镜到底自动取尾帧承接）。这一段不会按智能切镜偷偷生成。`,
      );
      return;
    }
    // Over-30-second briefs get one explicit reminder before generating,
    // instead of silently compressing into ~30s. Recomputed at click
    // time so an unsaved panel draft counts from the card too.
    const warning = warningFor(draftNow());
    if (warning) {
      if (onOverlong) onOverlong(warning);
      else setShowSplitConfirm(true);
    } else {
      startVideoGeneration();
    }
  };
  const splitOverlongSegment = () => {
    if (!durationWarning || nextSegment.isPending || planSmart.isPending) return;
    setShowSplitConfirm(false);
    nextSegment.mutate({
      splitOverlong: true,
      detectedSeconds: durationWarning.seconds,
    });
  };
  const startSmartStoryboard = (mode: "smart" | "one-take" = "smart") => {
    if (!durationWarning || planSmart.isPending) return;
    if (!guardBriefReady()) return;
    setPlanMode(mode);
    setSmartError(null);
    planSmart.mutate(mode);
  };
  const startOneTakeStoryboard = () => startSmartStoryboard("one-take");

  const dialogs = (
    <>
      {showTextIgnoreConfirm && node.kind === "image" && refCount > 0 && (
        <div
          className="fixed inset-0 z-[60] flex items-end justify-center bg-black/40 sm:items-center sm:p-6"
          role="presentation"
          onClick={() => setShowTextIgnoreConfirm(false)}
        >
          <section
            role="alertdialog"
            aria-modal="true"
            aria-label="文生图会忽略参考图提醒"
            className="w-full max-w-md rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="flex items-center gap-2 text-base font-semibold text-[var(--amber)]">
              <AlertTriangle size={18} className="shrink-0" />
              文生图会忽略已连的参考图
            </p>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              文生图只按文字生成，会忽略已连的 {refCount}{" "}
              张参考图，人物、服装、背景的一致性不保留。确定继续？
            </p>
            <ul className="mt-3 space-y-1.5">
              {linkedRefs.map(({ edge, from, sourceLabel, alsoSources }, i) => (
                <li
                  key={from.id}
                  className="flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm"
                >
                  <span className="shrink-0 text-xs text-[var(--dim)]">图{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {from.title || KIND_LABEL[from.kind]}
                  </span>
                  <span className="shrink-0 rounded-full bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                    {refRoleOf(edge, from)} · {sourceLabel}
                    {alsoSources.length > 0 ? `（也在${alsoSources.join("、")}）` : ""}
                  </span>
                  {!from.mediaUrl && (
                    <span className="shrink-0 text-[11px] text-[var(--amber)]">还没图</span>
                  )}
                </li>
              ))}
            </ul>
            {linkedProfiles.length > 0 && (
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                人物档案{linkedProfiles.map((p) => `「${p.from.title || "人物档案"}」`).join("、")}
                的特征/服装/禁止项文字仍会带入拼词，但定妆照等图片不发送，锁脸效果会打折。
              </p>
            )}
            {refWithMediaCount < refCount && (
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                其中 {refCount - refWithMediaCount} 张还没图，图生图暂时也带不上。
              </p>
            )}
            <div className="mt-4 space-y-2 pb-safe">
              <button
                type="button"
                autoFocus
                onClick={() => setShowTextIgnoreConfirm(false)}
                className="flex w-full items-center justify-center gap-2 rounded-full border border-[var(--accent)] px-4 py-3 text-sm font-semibold text-[var(--accent)]"
              >
                <Play size={16} /> 取消，改用图生图
              </button>
              <button
                type="button"
                onClick={confirmTextImage}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-4 py-3 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Sparkles size={16} /> 仍要文生图
              </button>
            </div>
          </section>
        </div>
      )}

      {showSplitConfirm && durationWarning && (
        <div
          className="fixed inset-0 z-[60] flex items-end justify-center bg-black/40 sm:items-center sm:p-6"
          role="presentation"
          onClick={() => {
            if (!planSmart.isPending) setShowSplitConfirm(false);
          }}
        >
          <section
            role="alertdialog"
            aria-modal="true"
            aria-label="超过30秒拆段提醒"
            className="w-full max-w-md rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:rounded-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="flex items-center gap-2 text-base font-semibold text-[var(--amber)]">
              <AlertTriangle size={18} className="shrink-0" />
              这一段超过30秒，先拆段？
            </p>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              检测到{durationWarning.reasons.join("；")}。一次生成最长约30秒，
              不会自动拆成两段；承接方式是段与段之间每个接缝的接法，
              不能把超过30秒的内容装进一段。现在硬生成，后半段容易被压赶或截掉。承接方式按每个接缝单独定：可混排一镜到底尾帧承接与智能切镜。
            </p>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              智能分镜入口默认每个接缝智能切镜：切点落在动作停顿处，每段自动改写成独立提示词、骨架和锚点每段重复；每个接缝单独定承接方式（一镜到底尾帧承接，或智能切镜带普通/硬切、相似、视觉、甩镜、遮挡）和每段的段内切镜/无切镜区间由模型按原稿选，每处段内切镜还带景别占比锚点建议（切后第一帧主体宽度上限，如极远景≤12.5%），原稿写明哪段一镜到底、哪处切镜、硬切或景别则按原稿优先，预览里逐个接缝、逐处锚点可改可清。先预览，确认后才建节点，不会直接生成视频。
            </p>
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              一镜到底入口默认每个接缝一镜到底尾帧承接，但不是整链锁定：原稿写明某处智能切镜就按原稿，预览里也可把单个接缝改成智能切镜（反之亦然）。段可标无切镜区间（如20秒段后10秒无切镜接下一段），区间外段内多次切镜正常，区间内混入切镜会警告且不注入。
            </p>
            {smartError && (
              <p role="alert" className="mt-3 rounded-xl bg-[var(--accent)]/10 px-3 py-2.5 text-sm leading-relaxed text-[var(--accent)]">
                {smartError}
              </p>
            )}
            <div className="mt-4 space-y-2 pb-safe">
              <SmartStoryboardButton
                large
                pending={planSmart.isPending && planMode === "smart"}
                disabled={
                  nextSegment.isPending ||
                  (planSmart.isPending && planMode !== "smart")
                }
                onClick={() => startSmartStoryboard("smart")}
              />
              <OneTakeButton
                large
                pending={planSmart.isPending && planMode === "one-take"}
                disabled={
                  nextSegment.isPending ||
                  (planSmart.isPending && planMode !== "one-take")
                }
                onClick={startOneTakeStoryboard}
              />
              {nextSegmentNode ? (
                <button
                  type="button"
                  disabled={planSmart.isPending}
                  onClick={() => {
                    setShowSplitConfirm(false);
                    onSelectNode(nextSegmentNode.id);
                  }}
                  className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--amber)] px-4 py-3 text-sm font-semibold text-[#241a08] disabled:opacity-60"
                >
                  <Scissors size={16} /> 去下一段检查拆分
                </button>
              ) : (
                <button
                  type="button"
                  disabled={nextSegment.isPending || planSmart.isPending}
                  onClick={splitOverlongSegment}
                  className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--amber)] px-4 py-3 text-sm font-semibold text-[#241a08] disabled:opacity-60"
                >
                  {nextSegment.isPending ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <Scissors size={16} />
                  )}
                  一键拆段：本段前30秒，新建下一段
                </button>
              )}
              <button
                type="button"
                disabled={planSmart.isPending || generating}
                onClick={() => {
                  setShowSplitConfirm(false);
                  startVideoGeneration();
                }}
                className="w-full rounded-full border border-[var(--border)] px-4 py-3 text-sm font-medium disabled:opacity-60"
              >
                仍按约30秒生成这一段
              </button>
              <button
                type="button"
                disabled={planSmart.isPending}
                onClick={() => {
                  setShowSplitConfirm(false);
                  onReturnToEdit?.();
                }}
                className="w-full rounded-full px-4 py-2.5 text-sm text-[var(--dim)] disabled:opacity-60"
              >
                返回修改提示词
              </button>
            </div>
          </section>
        </div>
      )}

      {smartPlan && (
        <div
          className="fixed inset-0 z-[70] flex items-end justify-center bg-black/45 sm:items-center sm:p-6"
          role="presentation"
          onClick={() => {
            if (!applySmart.isPending) setSmartPlan(null);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label={smartPlan.mode === "one-take" ? "一镜到底预览" : "智能分镜预览"}
            className="flex max-h-[92%] w-full max-w-2xl flex-col rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl sm:rounded-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 pb-3 pt-5">
              <p className="flex items-center gap-2 text-base font-semibold">
                {smartPlan.mode === "one-take" ? (
                  <Film size={18} className="shrink-0 text-[var(--cyan)]" />
                ) : (
                  <Clapperboard size={18} className="shrink-0 text-[var(--cyan)]" />
                )}
                {smartPlan.mode === "one-take" ? "一镜到底预览" : "智能分镜预览"}：共
                {smartPlan.segments.length}段，约
                {formatSec(smartPlan.totalDurationSec)}秒
              </p>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                原节点「{smartPlan.sourceTitle || node.title || "这一段"}」和连入的提示词节点都保留原样、不覆盖。
                新段提示词已独立改写，不连原提示词节点，生成时不会再拼入完整原稿。确认后才在原节点旁建新节点，不会直接生成视频；取消则什么都不建。
                承接方式逐接缝定（入口只给默认倾向，原稿写明优先）：一镜到底接缝的后段等上一段尾帧连图1再生成，智能切镜接缝不依赖尾帧、可直接排队，混排正常。每段卡片可改入接缝承接方式/切镜类型，改后前后两段提示词、无切镜区间与警告同步更新；拼接导出按接缝处理：一镜到底接缝4帧交叉溶解、智能切镜接缝硬切。
              </p>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-4">
              {smartPlan.warnings.length > 0 && (
                <div
                  role="alert"
                  className="mt-3 rounded-xl bg-[var(--amber)]/15 px-3 py-2.5 text-sm leading-relaxed text-[var(--amber)]"
                >
                  <p className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle size={15} className="shrink-0" />
                    拆段警告
                  </p>
                  <ul className="mt-1 list-disc space-y-1 pl-5">
                    {smartPlan.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
              {smartError && (
                <p role="alert" className="mt-3 rounded-xl bg-[var(--accent)]/10 px-3 py-2.5 text-sm leading-relaxed text-[var(--accent)]">
                  {smartError}
                </p>
              )}
              {smartPlan.segments.map((seg, i) => (
                <article
                  key={`${seg.title}-${i}`}
                  className="rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-4 py-3.5"
                >
                  <h3 className="font-display text-base leading-snug">{seg.title}</h3>
                  <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-[var(--dim)]">
                    <span className="rounded-full bg-[var(--surface)] px-2 py-0.5">
                      原稿{formatSec(seg.startSec)}-{formatSec(seg.endSec)}秒 · 本段约
                      {formatSec(seg.durationSec)}秒
                    </span>
                    <span className="rounded-full bg-[var(--cyan)]/15 px-2 py-0.5 font-semibold text-[var(--cyan)]">
                      {seg.seamLabel}
                    </span>
                  </div>
                  {i > 0 && (
                    <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <label htmlFor={`storyboard-seam-${i}`} className="text-xs font-semibold">
                          第{i}段 → 第{i + 1}段承接方式
                        </label>
                        <span className="rounded-full bg-[var(--cyan)]/12 px-2 py-0.5 text-[11px] font-medium text-[var(--cyan)]">
                          {seamSourceLabel(seg.seamSource)}
                        </span>
                        <select
                          id={`storyboard-seam-${i}`}
                          aria-label={`第${i}段到第${i + 1}段承接方式`}
                          value={seg.seamMode === "one-take" ? "one-take" : "shot-cut"}
                          disabled={applySmart.isPending}
                          onChange={(e) => {
                            const choice = e.target.value as SeamChoice;
                            setSmartPlan((prev) => prev ? { ...prev, segments: reviseStoryboardSeam(prev.segments, i, choice) } : prev);
                          }}
                          className="ml-auto min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                        >
                          <option value="one-take">一镜到底 · 尾帧承接</option>
                          <option value="shot-cut">智能切镜</option>
                        </select>
                      </div>
                      {seg.seamReason && <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">选择理由：{seg.seamReason}</p>}
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
                        {seg.seamMode === "one-take" ? "这一段等上一段完成、自动取尾帧连图1再生成；上一段失败则等待。" : "这一段不依赖尾帧，队列里按顺序直接排队，上一段失败不阻塞它。"}
                      </p>
                    </div>
                  )}
                  {seg.seamMode === "shot-cut" && seg.cutType && (
                    <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <label
                          htmlFor={`storyboard-cut-${i}`}
                          className="text-xs font-semibold"
                        >
                          {i === 0
                            ? "与上一段的切镜类型"
                            : `第${i}段 → 第${i + 1}段切镜类型`}
                        </label>
                        <span className="rounded-full bg-[var(--cyan)]/12 px-2 py-0.5 text-[11px] font-medium text-[var(--cyan)]">
                          {seg.cutSource === "brief"
                            ? "按原稿"
                            : seg.cutSource === "user"
                              ? "预览中已改"
                              : "模型自动选择"}
                        </span>
                        <select
                          id={`storyboard-cut-${i}`}
                          aria-label={
                            i === 0
                              ? "与上一段的切镜类型"
                              : `第${i}段到第${i + 1}段的切镜类型`
                          }
                          value={seg.cutType}
                          disabled={applySmart.isPending}
                          onChange={(e) => {
                            const type = e.target.value as CutType;
                            setSmartPlan((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    segments: reviseStoryboardCut(
                                      prev.segments,
                                      i,
                                      type,
                                    ),
                                  }
                                : prev,
                            );
                          }}
                          className="ml-auto min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                        >
                          {CUT_TYPE_OPTIONS.map((option) => (
                            <option key={option.type} value={option.type}>
                              {option.type === "hard" &&
                              seg.cutSource === "brief"
                                ? "硬切（按原稿）"
                                : option.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      {seg.cutChoiceReason && (
                        <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
                          选择理由：{seg.cutChoiceReason}
                          {seg.cutDetail
                            ? ` 落点：${seg.cutDetail}。`
                            : ""}
                        </p>
                      )}
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
                        {seg.cutSource === "brief"
                          ? "原稿已指定这一处切法；在这里改动会覆盖原稿切法，前后两段提示词的首尾约束会同步更新。"
                          : "改类型会同步更新前后两段提示词的首尾约束；不改就按模型选择确认。"}
                      </p>
                    </div>
                  )}
                  <div className="mt-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
                    <p className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                      段内切镜：{internalCutsSummary(seg.internalCuts, seg.noCutIntervals)}
                      {internalCutsTooDense(seg.durationSec, effectiveInternalCuts(seg.internalCuts, seg.noCutIntervals).length) && (
                        <span className="rounded-full bg-[var(--amber)]/15 px-2 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
                          切镜太密 · 平均每镜约
                          {(seg.durationSec / (effectiveInternalCuts(seg.internalCuts, seg.noCutIntervals).length + 1)).toFixed(1)}秒
                        </span>
                      )}
                      {violatingInternalCuts(seg.internalCuts, seg.noCutIntervals).length > 0 && (
                        <span className="rounded-full bg-[var(--amber)]/15 px-2 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
                          无切镜区间内混切镜 · 不注入
                        </span>
                      )}
                    </p>
                    {seg.internalCuts.length > 0 && (
                      <ul className="mt-2 space-y-2">
                        {seg.internalCuts.map((cut, j) => (
                          <li
                            key={`${cut.atSec}-${j}`}
                            className="rounded-lg bg-[var(--surface-2)] px-2.5 py-2"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-medium">
                                约{formatSec(cut.atSec)}秒 · {cut.beatLabel}
                              </span>
                              <span className="rounded-full bg-[var(--cyan)]/12 px-2 py-0.5 text-[11px] font-medium text-[var(--cyan)]">
                                {cut.source === "brief"
                                  ? "按原稿"
                                  : cut.source === "user"
                                    ? "预览中已改"
                                    : "模型按节拍提出"}
                              </span>
                              <select
                                aria-label={`第${i + 1}段段内第${j + 1}次切镜类型`}
                                value={cut.type}
                                disabled={applySmart.isPending}
                                onChange={(e) => {
                                  const type = e.target.value as InternalCutType;
                                  setSmartPlan((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          segments: reviseStoryboardInternalCut(
                                            prev.segments,
                                            i,
                                            j,
                                            type,
                                          ),
                                        }
                                      : prev,
                                  );
                                }}
                                className="ml-auto min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                              >
                                {INTERNAL_CUT_TYPE_OPTIONS.map((option) => (
                                  <option key={option.type} value={option.type}>
                                    {option.type === "hard" && cut.source === "brief"
                                      ? "硬切（按原稿）"
                                      : option.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                              {cut.label}：{cut.reason}
                              {cut.detail ? ` 落点：${cut.detail}。` : ""}
                            </p>
                            <ScaleAnchorFields
                              key={`${cut.scaleSubject ?? ""}-${cut.scaleMaxWidthPct ?? ""}-${cut.scaleSource ?? ""}`}
                              cut={cut}
                              ariaPrefix={`第${i + 1}段段内第${j + 1}次切镜`}
                              disabled={applySmart.isPending}
                              onCommit={(subject, maxWidthPct) =>
                                setSmartPlan((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        segments:
                                          reviseStoryboardInternalCutScale(
                                            prev.segments,
                                            i,
                                            j,
                                            subject,
                                            maxWidthPct,
                                          ),
                                      }
                                    : prev,
                                )
                              }
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                    {seg.internalCutWarnings.length > 0 && (
                      <ul className="mt-2 space-y-1" role="alert">
                        {seg.internalCutWarnings.map((w, k) => (
                          <li
                            key={k}
                            className="flex gap-1.5 text-xs leading-relaxed text-[var(--amber)]"
                          >
                            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                            <span>{w}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
                      无切镜区间外段内多次切镜正常；区间内切镜警告且不注入。改类型或景别占比锚点同步更新本段提示词（锚点注入切镜后第一帧约束，清空则不注入）；动作衔接只能按原稿标注或由你改定，模型不会自动选。
                    </p>
                  </div>
                  <dl className="mt-3 space-y-2 text-sm leading-relaxed">
                    <div>
                      <dt className="text-xs font-medium text-[var(--dim)]">切点理由</dt>
                      <dd>{seg.cutReason}</dd>
                    </div>
                    <div>
                      <dt className="text-xs font-medium text-[var(--dim)]">开头状态</dt>
                      <dd>{seg.openingState}</dd>
                    </div>
                    <div>
                      <dt className="text-xs font-medium text-[var(--dim)]">结尾状态</dt>
                      <dd>{seg.endingState}</dd>
                    </div>
                    {seg.dialogue && (
                      <div>
                        <dt className="text-xs font-medium text-[var(--dim)]">台词（逐字保留）</dt>
                        <dd>{seg.dialogue}</dd>
                      </div>
                    )}
                    <div>
                      <dt className="text-xs font-medium text-[var(--dim)]">完整提示词</dt>
                      <dd className="mt-1 whitespace-pre-wrap rounded-xl bg-[var(--surface)] px-3 py-2.5 text-[13px] leading-relaxed">
                        {seg.prompt}
                      </dd>
                    </div>
                  </dl>
                </article>
              ))}
            </div>
            <div className="space-y-2 border-t border-[var(--border)] px-5 py-4 pb-safe">
              <button
                type="button"
                disabled={applySmart.isPending}
                onClick={() => applySmart.mutate()}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[#0b2226] disabled:opacity-60"
              >
                {applySmart.isPending ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Check size={16} />
                )}
                {applySmart.isPending
                  ? "正在建分镜节点…"
                  : `确认建${smartPlan.segments.length}段到画布（${smartPlan.segments.slice(1).map((seg) => seg.seamLabel).join("；") || "单段"}）`}
              </button>
              <button
                type="button"
                disabled={applySmart.isPending}
                onClick={() => {
                  setSmartPlan(null);
                  setSmartError(null);
                }}
                className="w-full rounded-full border border-[var(--border)] px-4 py-3 text-sm font-medium disabled:opacity-60"
              >
                取消，不建节点
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );

  return {
    incoming,
    linkedRefs,
    linkedProfiles,
    refCount,
    refWithMediaCount,
    linkedPrompts,
    linkedPromptsWithText,
    reversedPrompts,
    durationWarning,
    nextSegmentNode,
    selectedPresetId,
    selectedPreset,
    presetMissing,
    presetIncomplete,
    generating,
    textGenPending,
    imageGenPending,
    unknownGenPending,
    videoGenPending,
    queueItem: queueItem ?? null,
    startTextImage,
    startImageImage,
    startVideo,
    splitOverlongSegment,
    startSmartStoryboard,
    startOneTakeStoryboard,
    oneTakeState,
    planMode,
    nextSegment,
    planSmart,
    dialogs,
    dialogVisible:
      showTextIgnoreConfirm ||
      (showSplitConfirm && !!durationWarning) ||
      smartPlan != null,
    anyDialogMutationPending:
      planSmart.isPending ||
      applySmart.isPending ||
      nextSegment.isPending ||
      requestGeneration.isPending ||
      generateImage.isPending,
  };
}

/**
 * Generate buttons pinned to the bottom of an image/video card, so
 * generating doesn't require opening the detail panel first. Same
 * useNodeGeneration logic, guards, and pending state as the panel —
 * clicking here never selects the node, opens the panel, or drags the
 * card (the canvas pointer handler ignores presses starting on buttons).
 */
function CardGenerateBar(
  props: GenerationWiring & {
    onRequestSplitDialog: (warning: DurationWarning) => void;
    onRequestTextIgnoreDialog: () => void;
  },
) {
  const { node, onRequestSplitDialog, onRequestTextIgnoreDialog } = props;
  const gen = useNodeGeneration({
    ...props,
    draft: null,
    onOverlong: onRequestSplitDialog,
    onTextIgnoreRefs: onRequestTextIgnoreDialog,
  });
  const stop = (e: ReactPointerEvent | React.MouseEvent) => e.stopPropagation();

  if (node.kind === "video") {
    if (isStitchedOutput(node)) {
      return (
        <div className="shrink-0 px-3.5 pb-3 pt-1">
          <div className="flex gap-1.5">
            {node.mediaUrl ? (
              <a
                href={node.mediaUrl}
                download={node.meta.stitchFileName ?? segmentDownloadName(node)}
                aria-label={`下载拼接成片 MP4（${node.title || "拼接成片"}）`}
                onPointerDown={stop}
                onClick={stop}
                style={{ minHeight: 42 }}
                className="flex min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--cyan)] px-3 py-2 text-[13px] font-semibold text-[#0b2226]"
              >
                <Download size={15} className="shrink-0" />
                <span className="truncate">下载成片</span>
              </a>
            ) : (
              <span className="flex min-w-0 flex-1 items-center justify-center rounded-full bg-[var(--surface-2)] px-3 py-2 text-[13px] font-medium text-[var(--dim)]">
                成片无当前版
              </span>
            )}
            <button
              type="button"
              aria-label={`打开拼接成片详情（${node.title || "拼接成片"}）`}
              title="打开详情：看组成、版本历史，或重新拼接"
              onPointerDown={stop}
              onClick={(e) => {
                stop(e);
                props.onSelectNode(node.id);
              }}
              style={{ minHeight: 42 }}
              className="flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--cyan)] px-3 py-2 text-[13px] font-semibold text-[var(--cyan)]"
            >
              详情
            </button>
          </div>
        </div>
      );
    }
    const ot = gen.oneTakeState;
    const label =
      gen.queueItem?.status === "queued"
        ? `排队中 · 第${gen.queueItem.position}段`
        : gen.queueItem?.status === "running"
          ? "队列生成中…"
          : gen.videoGenPending
            ? "正在生成这一段…"
            : ot?.waiting && !ot.prevHasResult
              ? "等待上一段"
              : ot?.waiting
                ? "取上一段尾帧并生成"
                : ot?.stale
                  ? "重取尾帧并生成"
                  : node.mediaUrl
                    ? "重新生成这一段"
                    : "生成这一段";
    return (
      <div className="shrink-0 px-3.5 pb-3 pt-1">
        <div className="flex gap-1.5">
          <button
            type="button"
            disabled={gen.generating}
            aria-label={`${label}（${node.title || "视频段"}）`}
            title={
              gen.queueItem
                ? gen.queueItem.status === "running"
                  ? "这一段正在批量队列中生成，单段生成已禁用，避免双开"
                  : "这一段已在批量队列中排队，单段生成已禁用，避免双开"
                : gen.durationWarning && !gen.generating
                  ? "超过30秒，点后会先提醒拆段，不会直接生成"
                  : ot?.waiting && !ot.prevHasResult
                    ? "一镜到底：上一段还没有结果，先生成上一段（点开有说明）"
                    : ot?.waiting
                      ? "一镜到底：先自动取上一段当前版尾帧连作图1首帧，再生成这一段"
                      : ot?.stale
                        ? "尾帧与上一段当前版不一致：点后先按当前版重新取尾帧，再生成"
                        : undefined
            }
            onPointerDown={stop}
            onClick={(e) => {
              stop(e);
              gen.startVideo();
            }}
            style={{ minHeight: 42 }}
            className="flex min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--cyan)] px-3 py-2 text-[13px] font-semibold text-[#0b2226] disabled:opacity-60"
          >
            {gen.videoGenPending ? (
              <Loader2 size={15} className="shrink-0 animate-spin" />
            ) : (
              <Clapperboard size={15} className="shrink-0" />
            )}
            <span className="truncate">{label}</span>
          </button>
          <button
            type="button"
            aria-label={`拼接导出（${node.title || "视频段"}）`}
            title="打开详情面板：整链排队生成和拼接导出都在里面"
            onPointerDown={stop}
            onClick={(e) => {
              stop(e);
              props.onSelectNode(node.id);
            }}
            style={{ minHeight: 42 }}
            className="flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--cyan)] px-3 py-2 text-[13px] font-semibold text-[var(--cyan)]"
          >
            <Download size={14} className="shrink-0" />
            拼接导出
          </button>
        </div>
      </div>
    );
  }

  const noUsableRef = gen.refWithMediaCount === 0;
  const refReason =
    gen.refCount === 0
      ? "图生图需先连入参考图（锁脸/锁服装等），连好再点"
      : "连入的参考图还没图，图生图暂时带不上，先给参考图上传图片";
  const textLabel = gen.textGenPending
    ? "正在文生图…"
    : gen.imageGenPending
      ? "文生图 · 等图生图"
      : gen.unknownGenPending
        ? "文生图 · 等生成完成"
        : node.mediaUrl
          ? "重新文生图"
          : "文生图 · 只按文字";
  const imageLabel = gen.imageGenPending
    ? "正在图生图…"
    : gen.textGenPending
      ? "图生图 · 等文生图"
      : gen.unknownGenPending
        ? "图生图 · 等生成完成"
        : node.mediaUrl
          ? "重新图生图"
          : "图生图 · 带参考图";
  return (
    <div className="shrink-0 px-3.5 pb-3 pt-1">
      <div className="flex gap-1.5">
        <button
          type="button"
          disabled={gen.generating}
          aria-label={`${textLabel}（${node.title || "图片"}）`}
          title={
            gen.refCount > 0
              ? `只按文字出图，会忽略已连的 ${gen.refCount} 张参考图，点后先提醒确认`
              : "只按文字出图，不带参考图"
          }
          onPointerDown={stop}
          onClick={(e) => {
            stop(e);
            gen.startTextImage();
          }}
          style={{ minHeight: 42 }}
          className="flex min-w-0 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-full bg-[var(--accent)] px-1.5 py-2 text-[13px] font-semibold text-[var(--on-accent)] disabled:opacity-60"
        >
          {gen.textGenPending ? (
            <Loader2 size={15} className="shrink-0 animate-spin" />
          ) : (
            <Sparkles size={15} className="shrink-0" />
          )}
          <span className="truncate">{textLabel}</span>
        </button>
        <button
          type="button"
          disabled={gen.generating || noUsableRef}
          aria-label={`${imageLabel}（${node.title || "图片"}）`}
          title={
            noUsableRef
              ? refReason
              : `带上连入的 ${gen.refWithMediaCount} 张参考图，按锁定职责生成`
          }
          onPointerDown={stop}
          onClick={(e) => {
            stop(e);
            gen.startImageImage();
          }}
          style={{ minHeight: 42 }}
          className="flex min-w-0 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-[var(--accent)] px-1.5 py-2 text-[13px] font-semibold text-[var(--accent)] disabled:opacity-60"
        >
          {gen.imageGenPending ? (
            <Loader2 size={15} className="shrink-0 animate-spin" />
          ) : (
            <Play size={15} className="shrink-0" />
          )}
          <span className="truncate">{imageLabel}</span>
        </button>
      </div>
      {noUsableRef && !gen.generating && (
        <p className="mt-1.5 px-1 text-[11px] leading-snug text-[var(--amber)]">{refReason}</p>
      )}
    </div>
  );
}

/**
 * The over-30-second split dialog for a generation started from a video
 * card: same dialog and actions as the panel's, rendered at App level
 * (outside the scaled canvas) so the panel stays closed. Stays mounted
 * until its dialog is dismissed AND any mutation it started has settled,
 * so settle callbacks (notices, in-flight clearing) are never lost to
 * an early unmount.
 */
function SplitDialogHost(
  props: GenerationWiring & {
    warning: DurationWarning;
    onReturnToEdit: () => void;
    onFinished: () => void;
  },
) {
  const { warning, onReturnToEdit, onFinished } = props;
  const gen = useNodeGeneration({
    ...props,
    draft: null,
    autoOpenSplitDialog: true,
    initialWarning: warning,
    onReturnToEdit,
  });
  const { dialogVisible, anyDialogMutationPending } = gen;
  useEffect(() => {
    if (!dialogVisible && !anyDialogMutationPending) onFinished();
  }, [dialogVisible, anyDialogMutationPending, onFinished]);
  return gen.dialogs;
}

/**
 * The 「文生图会忽略参考图」 confirmation for a 文生图 started from an
 * image card: same dialog and actions as the panel's, rendered at App
 * level (outside the scaled canvas) so the panel stays closed. Stays
 * mounted until the dialog is dismissed AND a confirmed generation has
 * settled, so its notice and in-flight clearing are never lost to an
 * early unmount; cancelling simply unmounts with nothing changed.
 */
function TextIgnoreDialogHost(
  props: GenerationWiring & { onFinished: () => void },
) {
  const { onFinished, inFlightMode } = props;
  const gen = useNodeGeneration({
    ...props,
    draft: null,
    autoOpenTextIgnoreConfirm: true,
  });
  const { dialogVisible, anyDialogMutationPending } = gen;
  useEffect(() => {
    if (!dialogVisible && !anyDialogMutationPending && inFlightMode == null) {
      onFinished();
    }
  }, [dialogVisible, anyDialogMutationPending, inFlightMode, onFinished]);
  return gen.dialogs;
}

const VERSION_METHOD_LABEL: Record<NodeVersion["method"], string> = {
  text: "文生图",
  image: "图生图",
  video: "视频生成",
  upload: "上传",
  existing: "已有结果",
  stitch: "拼接导出",
};

function formatVersionTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function versionMethodText(version: NodeVersion): string {
  if (version.method === "existing") return "已有结果 · 方式/模型未记录";
  if (version.method === "upload") return "上传";
  return version.modelName
    ? `${VERSION_METHOD_LABEL[version.method]} · ${version.modelName}`
    : VERSION_METHOD_LABEL[version.method];
}

/** One version's manual consistency verdict: overall, per-item notes, provenance. */
function ConsistencyCheckDetail({ check }: { check: ConsistencyCheck }) {
  return (
    <div className="mt-2 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
      <p className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
        <Eye size={13} className="shrink-0" />
        一致性：{CONSISTENCY_STATUS_LABEL[check.overall]}
        <span className="font-normal text-[var(--dim)]">
          {formatVersionTime(check.checkedAt)} 手动检查 · {check.modelName}
          {check.frameCount > 1 ? "（首/中/尾3帧）" : ""}
        </span>
      </p>
      {check.summary && (
        <p className="mt-1 text-xs leading-relaxed">{check.summary}</p>
      )}
      <ul className="mt-1.5 space-y-1">
        {check.items.map((item) => (
          <li key={item.key} className="flex items-start gap-1.5 text-xs leading-relaxed">
            <span
              className={`mt-px shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${consistencyStatusClass(item.status)}`}
            >
              {item.label} ·{" "}
              {item.status === "unchecked" && item.note === "无参考，未检查"
                ? "无参考，未检查"
                : CONSISTENCY_STATUS_LABEL[item.status]}
            </span>
            {item.note !== "无参考，未检查" && (
              <span className="min-w-0">{item.note}</span>
            )}
          </li>
        ))}
      </ul>
      {check.checkedAgainst.length > 0 && (
        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
          对照：{check.checkedAgainst.join("、")}
        </p>
      )}
      {check.skipped.map((line) => (
        <p key={line} className="mt-0.5 text-[11px] leading-relaxed text-[var(--amber)]">
          {line}
        </p>
      ))}
    </div>
  );
}

type GenerationParams = NonNullable<NodeVersion["generationParams"]>;

const ORIENTATION_LABEL: Record<string, string> = {
  square: "方图 1:1",
  landscape: "横图 16:9",
  portrait: "竖图 9:16",
};

/**
 * One version's 生成参数记录： the snapshot captured when that version
 * was generated — exact final prompt (copyable), method, model,
 * orientation/duration, seam, prompt sources, linked 人物档案， and the
 * reference list in send order with roles, sources and sent marking.
 * References deleted since keep their snapshot title/role and are
 * marked 原图已删除. Uploads/stitch/old versions say so plainly.
 * 「按此参数新建节点」 recreates the setup beside the source without
 * auto-generating.
 */
function GenerationParamsDetail({
  version,
  onNotice,
  onRecreate,
  recreatePending,
}: {
  version: NodeVersion;
  onNotice: NoticeFn;
  onRecreate: (version: NodeVersion) => void;
  recreatePending: boolean;
}) {
  const params: GenerationParams | null = version.generationParams;
  if (!params) {
    return (
      <div className="mt-2 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
        <p className="text-xs leading-relaxed text-[var(--dim)]">
          {version.method === "upload"
            ? "上传，无生成参数。"
            : version.method === "stitch"
              ? "拼接导出，无生成参数（来源段见拼接区）。"
              : "无参数记录（功能上线前生成）。"}
        </p>
      </div>
    );
  }
  const metaLines: { label: string; value: string }[] = [
    { label: "方式", value: VERSION_METHOD_LABEL[params.method] },
    {
      label: "模型",
      value:
        params.model.kind === "preset"
          ? `${params.model.label}${params.model.presetModel ? ` · ${params.model.presetModel}` : ""}${params.model.presetDeleted ? "（预设已删除）" : params.model.presetChanged ? "（配置已改动）" : ""}`
          : params.model.label,
    },
  ];
  if (params.orientation) {
    metaLines.push({
      label: "画幅",
      value: ORIENTATION_LABEL[params.orientation] ?? params.orientation,
    });
  }
  if (params.durationSec != null) {
    metaLines.push({ label: "时长", value: `约${params.durationSec}秒` });
  }
  if (params.sourceKind === "video") {
    metaLines.push({
      label: "承接方式",
      value: params.seam
        ? `${params.seam.label}${params.seam.source ? `（${seamSourceLabel(params.seam.source)}）` : ""} · 上一段「${params.seam.prevTitle}」${params.seam.prevDeleted ? "（已删除）" : ""}${params.seam.reason ? ` · ${params.seam.reason}` : ""}`
        : "首段，无上一段承接",
    });
    metaLines.push({
      label: "段内切镜",
      value:
        params.internalCuts.length === 0
          ? "无（或生成时未记录清单）"
          : internalCutsSummary(params.internalCuts, params.noCutIntervals ?? []),
    });
  }
  if (params.sourceKind === "video" && (params.noCutIntervals?.length ?? 0) > 0) {
    metaLines.push({ label: "无切镜区间", value: noCutIntervalsSummary(params.noCutIntervals ?? []) });
  }
  if (params.imageCount > 1) {
    metaLines.push({
      label: "同次返回",
      value: `共${params.imageCount}张，这是第${params.resultIndex}张`,
    });
  }
  return (
    <div className="mt-2 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
      <p className="flex items-center gap-1 text-xs font-semibold">
        第{version.versionNumber}版生成参数
        <Hint label="生成参数记录">
          生成开始那一刻的快照：最终提示词与实际发送一致，参考图按发送顺序编号并标明职责、来源和是否实际发送。按此参数新建节点会把正文、模型、画幅和仍存在的参考图/档案/提示词连线按原顺序还原到新节点（已删的跳过并报告），新节点不自动生成，改完再点生成。
        </Hint>
        <span className="ml-auto shrink-0 font-normal text-[var(--dim)]">
          {formatVersionTime(params.capturedAt)} 生成
        </span>
      </p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2.5 gap-y-1 text-xs leading-relaxed">
        {metaLines.map((line) => (
          <div key={line.label} className="contents">
            <dt className="shrink-0 text-[var(--dim)]">{line.label}</dt>
            <dd className="min-w-0 break-words">{line.value}</dd>
          </div>
        ))}
      </dl>

      {(params.promptSources.length > 0 ||
        params.ownBodyIncluded ||
        params.characters.length > 0) && (
        <div className="mt-2.5">
          <p className="text-xs font-semibold">提示词来源</p>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed">
            {params.promptSources.map((p) => (
              <li key={p.nodeId} className="break-words">
                提示词节点「{p.title}」· {p.note}
                {p.deleted && (
                  <span className="ml-1.5 rounded-full bg-[var(--accent)]/10 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
                    原节点已删除
                  </span>
                )}
                {!p.deleted && p.changed && (
                  <span className="ml-1.5 rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
                    已改动
                  </span>
                )}
              </li>
            ))}
            {params.ownBodyIncluded && <li>本节点正文已包含</li>}
            {params.characters.map((c) => (
              <li key={c.nodeId} className="break-words">
                人物档案「{c.title}」· {c.refCount}张参考图
                {c.missingCount > 0 ? `（${c.missingCount}张生成时已删除被跳过）` : ""}
                {c.deleted && (
                  <span className="ml-1.5 rounded-full bg-[var(--accent)]/10 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
                    档案已删除
                  </span>
                )}
                {!c.deleted && c.changed && (
                  <span className="ml-1.5 rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
                    已改动
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-2.5">
        <p className="text-xs font-semibold">
          参考图
          <span className="ml-1.5 font-normal text-[var(--dim)]">
            {params.references.length === 0
              ? "无"
              : `共${params.references.length}张 · 实际发送${params.references.filter((r) => r.sent).length}张`}
          </span>
        </p>
        {params.references.length > 0 && (
          <ul className="mt-1 space-y-1.5">
            {params.references.map((r) => (
              <li
                key={`${r.nodeId}-${r.linkedIndex ?? "missing"}`}
                className="flex items-start gap-1.5 text-xs leading-relaxed"
              >
                <span
                  className={`mt-px shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${
                    r.sent
                      ? "bg-[var(--cyan)]/15 text-[var(--cyan)]"
                      : "bg-[var(--surface)] text-[var(--dim)]"
                  }`}
                >
                  {r.sent ? `图${r.sendIndex}` : "未发送"}
                </span>
                <span className="min-w-0 break-words">
                  「{r.title}」· {r.role} · {r.sourceLabel}
                  {r.alsoSources.length > 0 &&
                    ` · 也在${r.alsoSources.join("、")}里，只发送一次`}
                  {r.frameVersionNumber != null &&
                    ` · 尾帧取自上一段第${r.frameVersionNumber}版`}
                  {!r.sent && r.notSentReason && ` · ${r.notSentReason}`}
                  {r.promptIndex != null &&
                    r.sendIndex != null &&
                    r.promptIndex !== r.sendIndex &&
                    ` · 提示词里是图${r.promptIndex}`}
                  {r.deleted && (
                    <span className="ml-1.5 rounded-full bg-[var(--accent)]/10 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
                      原图已删除
                    </span>
                  )}
                  {!r.deleted && r.imageChanged && (
                    <span className="ml-1.5 rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
                      原图已更换
                    </span>
                  )}
                  {!r.deleted && r.roleChanged && (
                    <span className="ml-1.5 rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 text-[11px] font-semibold text-[var(--amber)]">
                      职责已改
                    </span>
                  )}
                  {!r.deleted &&
                    r.currentTitle != null &&
                    r.currentTitle !== r.title &&
                    ` · 现在叫「${r.currentTitle}」`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-2.5">
        <p className="flex items-center gap-2 text-xs font-semibold">
          最终提示词
          <button
            type="button"
            aria-label={`复制第${version.versionNumber}版最终提示词全文`}
            onClick={async () => {
              const ok = await copyText(params.prompt);
              onNotice(
                ok
                  ? `已复制第${version.versionNumber}版最终提示词全文`
                  : "复制没成功，长按文本手动复制",
              );
            }}
            className="ml-auto flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[11px] font-semibold"
            style={{ minHeight: 30 }}
          >
            <Copy size={11} /> 复制全文
          </button>
        </p>
        <div className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface)] px-2.5 py-2 text-xs leading-relaxed">
          {params.prompt}
        </div>
      </div>

      <button
        type="button"
        aria-label={`按第${version.versionNumber}版参数新建节点`}
        disabled={recreatePending}
        onClick={() => onRecreate(version)}
        className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--on-accent)] disabled:opacity-60"
      >
        {recreatePending ? (
          <Loader2 size={13} className="animate-spin" />
        ) : (
          <Plus size={13} />
        )}
        按此参数新建节点
      </button>
      <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
        新节点建在源节点旁，不自动生成；已删的参考图/档案会跳过并报告。
      </p>
    </div>
  );
}

/**
 * 生成结果版本历史 for an image/video node (and a reference converted
 * from one, which keeps its history): every successful generation or
 * upload appends a version instead of overwriting, so regenerating is
 * safe. Clicking a version previews it large; switching between it and
 * 「预览当前版」 compares against the current version. 设为当前 repoints
 * the node (card, panel, frame extraction, convert-to-reference and
 * downstream reference feeding all follow). Restore/delete are disabled
 * while generating so they cannot race the incoming result's write-back.
 */
function VersionHistorySection({
  node,
  generating,
  onNotice,
  onSelectNode,
  flushDraft,
}: {
  node: CanvasNode;
  generating: boolean;
  onNotice: NoticeFn;
  onSelectNode: (id: number) => void;
  flushDraft: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const openImageLightbox = useOpenImageLightbox();
  const [previewId, setPreviewId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [expandedParamsId, setExpandedParamsId] = useState<number | null>(null);
  const versionsQuery = useQuery({
    // Keyed by count/current so a finished generation, a restore, or a
    // deletion refetches the list without waiting for a manual reload.
    queryKey: ["nodeVersions", node.id, node.versionCount, node.currentVersionNumber],
    queryFn: () => api.listNodeVersions({ nodeId: node.id }),
    placeholderData: (previous) => previous,
  });
  const versions = versionsQuery.data?.versions ?? [];
  const current = versions.find((v) => v.isCurrent);
  const preview = versions.find((v) => v.id === previewId) ?? null;
  const busy = generating || node.status === "generating";

  const onError = (e: unknown) =>
    onNotice(e instanceof Error ? e.message : "操作失败，再试一次");
  const restore = useMutation({
    mutationFn: (version: NodeVersion) =>
      api.restoreNodeVersion({ nodeId: node.id, versionId: version.id }),
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      setConfirmDeleteId(null);
      onNotice(
        `已设为当前：第${r.versionNumber}版。卡片和面板预览都用这一版${
          node.kind === "video"
            ? "，取首帧/当前帧/尾帧也从这一版取"
            : node.kind === "reference"
              ? "，它喂给下游节点的画面也换成这一版"
              : "，转为参考图也用这一版"
        }`,
      );
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (version: NodeVersion) =>
      api.deleteNodeVersion({ nodeId: node.id, versionId: version.id }),
    onSuccess: (r, version) => {
      queryClient.invalidateQueries();
      setConfirmDeleteId(null);
      if (previewId === version.id) setPreviewId(null);
      onNotice(r.message, { trashId: r.trashId });
    },
    onError,
  });
  const recreate = useMutation({
    mutationFn: async (version: NodeVersion) => {
      await flushDraft();
      return api.createNodeFromVersionParams({
        nodeId: node.id,
        versionId: version.id,
      });
    },
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      onSelectNode(r.id);
      onNotice(r.message);
    },
    onError,
  });
  const actionPending = restore.isPending || remove.isPending || recreate.isPending;

  return (
    <div className="mt-4 rounded-2xl border border-[var(--border)] p-3.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <History
          size={15}
          className={`shrink-0 ${node.kind === "video" ? "text-[var(--cyan)]" : "text-[var(--accent)]"}`}
        />
        版本历史
        <Hint label="版本历史">
          {node.kind === "reference"
            ? "这是转为参考图时保留的版本历史。设为当前会改变这张参考图喂给下游的画面；「换一张图」也会新增一版，不覆盖旧版。"
            : isStitchedOutput(node)
              ? "每次重新拼接同一条链都保存为新版本，旧成片保留、不自动清理。点任意一版播放对比，设为当前后卡片播放、取帧和下载都用那一版。"
              : `每次${node.kind === "video" ? "生成或上传视频" : "文生图、图生图或上传"}都保存为新版本，重新生成不会覆盖旧版，也不会自动清理。点任意一版预览大图${node.kind === "video" ? "/播放" : ""}，再点「预览当前版」来回切换，就能和当前版对比。${node.kind === "video" ? "取帧用当前版。" : "转为参考图用当前版。"}每版生成的参数（最终提示词、模型、画幅/时长、承接方式、参考图顺序与职责）都记在该版的「生成参数」里，可展开查看、复制提示词，或按此参数新建节点复现/微调；上传版和功能上线前的老版没有参数记录。`}
        </Hint>
        <span className="ml-auto shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--dim)]">
          {node.versionCount > 0
            ? `共${node.versionCount}版${
                node.currentVersionNumber != null
                  ? ` · 当前第${node.currentVersionNumber}版`
                  : ""
              }`
            : "还没有结果"}
        </span>
      </p>
      {busy && versions.length > 0 && (
        <p className="mt-2 rounded-xl bg-[var(--cyan)]/10 px-3 py-2 text-xs leading-relaxed text-[var(--cyan)]">
          正在生成中：新结果好了会保存为新版本。生成完成前不能恢复或删除版本，避免和生成写回冲突。
        </p>
      )}

      {versionsQuery.isPending ? (
        <p className="mt-2.5 flex items-center gap-1.5 text-xs text-[var(--dim)]">
          <Loader2 size={13} className="animate-spin" /> 正在加载版本历史…
        </p>
      ) : versionsQuery.isError ? (
        <div className="mt-2.5">
          <p role="alert" className="text-xs leading-relaxed text-[var(--accent)]">
            版本历史没加载出来，节点当前结果不受影响。
          </p>
          <button
            type="button"
            onClick={() => void versionsQuery.refetch()}
            className="mt-1.5 rounded-full border border-[var(--border)] px-3.5 py-1.5 text-xs font-semibold"
          >
            重新加载版本历史
          </button>
        </div>
      ) : versions.length === 0 ? (
        <p className="mt-2.5 rounded-xl bg-[var(--surface-2)] px-3 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
          还没有生成结果。
        </p>
      ) : (
        <>
          {preview && (
            <div className="mt-3">
              <div className="flex items-center gap-2">
                <p className="text-xs font-semibold">
                  预览第{preview.versionNumber}版
                  <span
                    className={`ml-1.5 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${
                      preview.isCurrent
                        ? "bg-[var(--accent)] text-[var(--on-accent)]"
                        : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    {preview.isCurrent ? "当前版" : "旧版 · 不是当前版"}
                  </span>
                </p>
                <span className="ml-auto flex shrink-0 gap-1.5">
                  {!preview.isCurrent && current && (
                    <button
                      type="button"
                      aria-label={`预览当前版（第${current.versionNumber}版）`}
                      onClick={() => setPreviewId(current.id)}
                      className="rounded-full border border-[var(--border)] px-2.5 py-1 text-[11px] font-semibold"
                      style={{ minHeight: 30 }}
                    >
                      预览当前版
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="关闭版本预览"
                    onClick={() => setPreviewId(null)}
                    className="rounded-full border border-[var(--border)] px-2.5 py-1 text-[11px] font-semibold text-[var(--dim)]"
                    style={{ minHeight: 30 }}
                  >
                    关闭预览
                  </button>
                </span>
              </div>
              <div className="mt-1.5 overflow-hidden rounded-xl bg-black/85">
                {preview.contentType?.startsWith("video/") ? (
                  <BufferedVideo
                    key={preview.id}
                    src={preview.mediaUrl}
                    priority="high"
                    title={`${node.title || "视频段"} 第${preview.versionNumber}版`}
                    controls
                    wrapperClassName="min-h-[160px] w-full"
                    className="max-h-64 w-full object-contain"
                    ariaLabel={`${node.title || "视频段"} 第${preview.versionNumber}版预览`}
                  />
                ) : (
                  <button
                    type="button"
                    aria-label={`放大查看第${preview.versionNumber}版图片`}
                    title="点图片放大查看"
                    onClick={() =>
                      openImageLightbox({
                        src: preview.mediaUrl,
                        title: `${node.title || KIND_LABEL[node.kind]} · 第${preview.versionNumber}版`,
                      })
                    }
                    className="relative block w-full cursor-zoom-in bg-[var(--surface-2)]"
                  >
                    <img
                      key={preview.id}
                      src={preview.mediaUrl}
                      alt={`${node.title || KIND_LABEL[node.kind]} 第${preview.versionNumber}版`}
                      className="max-h-64 w-full object-contain"
                      draggable={false}
                    />
                    <span
                      aria-hidden
                      className="pointer-events-none absolute bottom-1.5 right-1.5 flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white"
                    >
                      <Maximize size={11} /> 放大
                    </span>
                  </button>
                )}
              </div>
              <p className="mt-1 px-0.5 text-[11px] text-[var(--dim)]">
                {formatVersionTime(preview.createdAt)} · {versionMethodText(preview)}
                {!preview.isCurrent && current
                  ? `。点「预览当前版」切回第${current.versionNumber}版对比；满意这一版就点下面它的「设为当前」。`
                  : ""}
              </p>
            </div>
          )}

          <ul className="mt-3 max-h-[360px] space-y-2 overflow-y-auto pr-0.5">
            {versions.map((version) => {
              const confirming = confirmDeleteId === version.id;
              const remaining = versions.filter((v) => v.id !== version.id);
              const nextCurrent = remaining[0];
              return (
                <li
                  key={version.id}
                  className={`rounded-xl border p-2.5 ${
                    version.isCurrent
                      ? "border-[var(--accent)]/60 bg-[var(--accent)]/5"
                      : "border-[var(--border)]"
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      aria-label={
                        version.contentType?.startsWith("video/")
                          ? `预览第${version.versionNumber}版`
                          : `放大查看第${version.versionNumber}版图片`
                      }
                      title={
                        version.contentType?.startsWith("video/")
                          ? undefined
                          : "点缩略图放大看这一版"
                      }
                      onClick={() => {
                        setPreviewId(version.id);
                        if (!version.contentType?.startsWith("video/")) {
                          openImageLightbox({
                            src: version.mediaUrl,
                            title: `${node.title || KIND_LABEL[node.kind]} · 第${version.versionNumber}版`,
                          });
                        }
                      }}
                      className={`shrink-0 overflow-hidden rounded-lg ${
                        version.contentType?.startsWith("video/")
                          ? "bg-black/85"
                          : "cursor-zoom-in bg-[var(--surface-2)]"
                      }`}
                      style={{ minHeight: 56 }}
                    >
                      {version.contentType?.startsWith("video/") ? (
                        <BufferedVideo
                          src={version.mediaUrl}
                          priority="thumb"
                          title={`${node.title || "视频段"} 第${version.versionNumber}版`}
                          muted
                          compact
                          wrapperClassName="h-14 w-14"
                          className="h-14 w-14 object-contain"
                        />
                      ) : (
                        <img
                          src={version.mediaUrl}
                          alt=""
                          className="h-14 w-14 object-contain"
                          draggable={false}
                        />
                      )}
                    </button>
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-sm font-semibold">
                        第{version.versionNumber}版
                        {version.isCurrent && (
                          <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--on-accent)]">
                            当前版
                          </span>
                        )}
                        {previewId === version.id && (
                          <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--dim)]">
                            预览中
                          </span>
                        )}
                      </p>
                      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
                        {formatVersionTime(version.createdAt)}
                        <br />
                        {versionMethodText(version)}
                      </p>
                    </div>
                  </div>
                  {version.consistency && (
                    <ConsistencyCheckDetail check={version.consistency} />
                  )}
                  <button
                    type="button"
                    aria-label={`${expandedParamsId === version.id ? "收起" : "展开"}第${version.versionNumber}版生成参数`}
                    aria-expanded={expandedParamsId === version.id}
                    onClick={() =>
                      setExpandedParamsId((id) =>
                        id === version.id ? null : version.id,
                      )
                    }
                    className="mt-2 flex w-full items-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold"
                    style={{ minHeight: 32 }}
                  >
                    生成参数
                    <span className="min-w-0 truncate font-normal text-[var(--dim)]">
                      {version.generationParams
                        ? `${VERSION_METHOD_LABEL[version.generationParams.method]} · ${version.generationParams.model.label}`
                        : version.method === "upload"
                          ? "上传，无生成参数"
                          : version.method === "stitch"
                            ? "拼接导出，无生成参数"
                            : "无参数记录"}
                    </span>
                    {expandedParamsId === version.id ? (
                      <ChevronUp size={14} className="ml-auto shrink-0 text-[var(--dim)]" />
                    ) : (
                      <ChevronDown size={14} className="ml-auto shrink-0 text-[var(--dim)]" />
                    )}
                  </button>
                  {expandedParamsId === version.id && (
                    <GenerationParamsDetail
                      version={version}
                      onNotice={onNotice}
                      onRecreate={(v) => recreate.mutate(v)}
                      recreatePending={
                        recreate.isPending && recreate.variables?.id === version.id
                      }
                    />
                  )}
                  {confirming ? (
                    <div className="mt-2.5 rounded-xl bg-[var(--accent)]/10 px-3 py-2.5">
                      <p className="text-xs leading-relaxed text-[var(--accent)]">
                        确定删除第{version.versionNumber}版？
                        {version.isCurrent
                          ? nextCurrent
                            ? `这是当前版，删除后自动切到剩余最新一版：第${nextCurrent.versionNumber}版。`
                            : "这是唯一一版，删除后这个节点回到无结果状态。"
                          : "只删这一版，其余版本和节点连线都不受影响。"}
                        删除后进回收站，可撤销恢复这一版；彻底删除在顶栏「回收站」里。
                      </p>
                      <div className="mt-2 flex gap-2">
                        <button
                          type="button"
                          aria-label={`确认删除第${version.versionNumber}版`}
                          disabled={busy || actionPending}
                          onClick={() => remove.mutate(version)}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--on-accent)] disabled:opacity-60"
                        >
                          {remove.isPending ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                          确认删除第{version.versionNumber}版
                        </button>
                        <button
                          type="button"
                          aria-label="取消删除版本"
                          disabled={actionPending}
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-full border border-[var(--border)] px-3.5 py-2 text-xs font-semibold disabled:opacity-60"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2.5 flex gap-2">
                      <button
                        type="button"
                        aria-label={`预览第${version.versionNumber}版大图`}
                        onClick={() => setPreviewId(version.id)}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-xs font-semibold"
                      >
                        <Eye size={13} /> 预览
                      </button>
                      <button
                        type="button"
                        aria-label={
                          version.isCurrent
                            ? `第${version.versionNumber}版已是当前版`
                            : `把第${version.versionNumber}版设为当前`
                        }
                        title={
                          busy
                            ? "生成中不能恢复版本，等新结果保存后再操作"
                            : version.isCurrent
                              ? "这一版已经是当前版"
                              : undefined
                        }
                        disabled={busy || actionPending || version.isCurrent}
                        onClick={() => restore.mutate(version)}
                        className={`flex flex-1 items-center justify-center gap-1.5 rounded-full px-3 py-2 text-xs font-semibold disabled:opacity-60 ${
                          version.isCurrent
                            ? "bg-[var(--surface-2)] text-[var(--dim)]"
                            : "bg-[var(--accent)] text-[var(--on-accent)]"
                        }`}
                      >
                        {restore.isPending && restore.variables?.id === version.id ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Check size={13} />
                        )}
                        {version.isCurrent ? "当前版" : "设为当前"}
                      </button>
                      <button
                        type="button"
                        aria-label={`删除第${version.versionNumber}版`}
                        title={busy ? "生成中不能删除版本，等新结果保存后再操作" : undefined}
                        disabled={busy || actionPending}
                        onClick={() => setConfirmDeleteId(version.id)}
                        className="flex items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-xs font-semibold text-[var(--accent)] disabled:opacity-60"
                      >
                        <Trash2 size={13} /> 删除
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

type StitchExportResult = ApiResponse<typeof api, "exportStitchedVideo">;

/**
 * 手动一致性检查： the ONLY trigger is this button's click — generation
 * finishing, opening the panel and refreshing never call the model, so
 * no quota is spent until the user asks. The click packs the current
 * result (picture, or a video's first/middle/last frames) plus the
 * selected 锁脸/锁服装/锁背景 references (downscaled) and sends them
 * to checkConsistency with the chosen check model （自带视觉模型 by
 * default, or a preset vision model — the global choice is remembered
 * server-side; an incomplete preset disables the button with the
 * reason, never a silent fallback). The verdict lands on that result
 * version with the check model named, and shows here, in version
 * history, and as a card chip. Report only: nothing is regenerated.
 */
function ConsistencyCheckSection({
  node,
  nodes,
  edges,
  onNotice,
  visionModelPresets,
  visionPresetsLoaded,
  selectedVisionPresetId,
  onSelectVisionPreset,
  onOpenVisionModelPresets,
}: {
  node: CanvasNode;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  onNotice: NoticeFn;
  visionModelPresets: VisionModelPreset[];
  visionPresetsLoaded: boolean;
  selectedVisionPresetId: number | null;
  onSelectVisionPreset: (presetId: number | null) => void;
  onOpenVisionModelPresets: () => void;
}) {
  const queryClient = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selection = consistencySelectionFor(node, nodes, edges);
  // Same query key as VersionHistorySection: shared cache, read-only —
  // opening the panel never triggers a model call.
  const versionsQuery = useQuery({
    queryKey: ["nodeVersions", node.id, node.versionCount, node.currentVersionNumber],
    queryFn: () => api.listNodeVersions({ nodeId: node.id }),
    placeholderData: (previous) => previous,
  });
  const currentCheck =
    versionsQuery.data?.versions.find((v) => v.isCurrent)?.consistency ?? null;
  const selectedVisionPreset =
    selectedVisionPresetId != null
      ? visionModelPresets.find((preset) => preset.id === selectedVisionPresetId)
      : undefined;
  const visionPresetMissing =
    selectedVisionPresetId != null && visionPresetsLoaded && !selectedVisionPreset;
  const visionPresetIncomplete =
    !!selectedVisionPreset && !selectedVisionPreset.complete;
  const visionBlockedReason = !visionPresetsLoaded
    ? "正在读取检查模型设置…"
    : visionPresetMissing
      ? "选中的视觉预设已被删除，请重新选择检查模型（不会自动改用自带视觉模型）"
      : visionPresetIncomplete && selectedVisionPreset
        ? `预设视觉模型「${selectedVisionPreset.name}」还没填完整（缺${selectedVisionPreset.missingFields.join("、")}），补齐前不能用它检查，也不会改用自带视觉模型`
        : null;

  const runCheck = async () => {
    if (checking || selection.blockedReason || visionBlockedReason || !node.mediaUrl)
      return;
    setChecking(true);
    setError(null);
    try {
      const resultImages =
        node.kind === "video"
          ? await (async () => {
              const first = await captureFrameAt(node.mediaUrl as string, 0.05, 1024);
              const mid = await captureFrameAt(
                node.mediaUrl as string,
                first.durationSec > 0 ? first.durationSec / 2 : 0.05,
                1024,
              );
              const last = await captureFrameAt(
                node.mediaUrl as string,
                Number.POSITIVE_INFINITY,
                1024,
              );
              return [
                { dataBase64: first.dataBase64, mimeType: "image/jpeg" as const, label: "首帧" },
                { dataBase64: mid.dataBase64, mimeType: "image/jpeg" as const, label: "中帧" },
                { dataBase64: last.dataBase64, mimeType: "image/jpeg" as const, label: "尾帧" },
              ];
            })()
          : [
              {
                ...(await prepareCheckImage(
                  node.mediaUrl,
                  node.title || "当前结果",
                )),
                label: "结果图",
              },
            ];
      const referenceImages = await Promise.all(
        selection.refs.map(async ({ entry }) => ({
          nodeId: entry.from.id,
          ...(await prepareCheckImage(
            entry.from.mediaUrl as string,
            entry.from.title || "参考图",
          )),
        })),
      );
      const result = await api.checkConsistency({
        nodeId: node.id,
        resultImages,
        referenceImages,
        visionPresetId: selectedVisionPresetId,
      });
      if (!result.ok || !result.check) {
        setError(result.error ?? "一致性检查没成功，没有写入结论，可以再点一次重试。");
        return;
      }
      queryClient.invalidateQueries();
      onNotice(
        `一致性检查完成（${result.check.modelName}）：第${result.versionNumber}版${CONSISTENCY_STATUS_LABEL[result.check.overall]}，逐项结论在面板和版本历史里`,
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? `${e.message}。没有写入结论，可以再点一次重试。`
          : "一致性检查没成功，没有写入结论，可以再点一次重试。",
      );
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="mt-4 rounded-2xl border border-[var(--border)] p-3.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <Eye
          size={15}
          className={`shrink-0 ${node.kind === "video" ? "text-[var(--cyan)]" : "text-[var(--accent)]"}`}
        />
        一致性检查
        <Hint label="一致性检查">
          点按钮才检查，不自动跑：把当前版{node.kind === "video" ? "的首/中/尾3帧" : "图片"}
          和连入的锁脸/锁服装/锁背景参考图（人物档案或直连，每项最多2张）、档案固定服装与禁止项一起发给选中的检查模型（自带视觉模型，或你在「模型配置 · 视觉模型」里录入的预设；选择会记住），逐项判断脸、服装、背景、禁止项。没有参考的项标「无参考，未检查」。结论存在这一版上并记下所用模型，重新生成的新版不带旧结论；只提示，不自动重生成、不改图。
        </Hint>
        <span className="ml-auto shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--dim)]">
          {node.currentVersionNumber != null
            ? `当前第${node.currentVersionNumber}版${currentCheck ? ` · ${CONSISTENCY_STATUS_LABEL[currentCheck.overall]}` : " · 未检查"}`
            : "还没有结果"}
        </span>
      </p>
      {currentCheck && <ConsistencyCheckDetail check={currentCheck} />}
      <div className="mt-3 flex items-center gap-2">
        <label
          htmlFor={`consistency-model-${node.id}`}
          className="shrink-0 text-xs font-medium text-[var(--dim)]"
        >
          检查模型
        </label>
        <select
          id={`consistency-model-${node.id}`}
          aria-label="一致性检查模型"
          disabled={checking || !visionPresetsLoaded}
          value={selectedVisionPresetId != null ? String(selectedVisionPresetId) : ""}
          onChange={(e) =>
            onSelectVisionPreset(e.target.value ? Number(e.target.value) : null)
          }
          className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-2 text-sm outline-none focus:border-[var(--accent)] disabled:opacity-60"
        >
          <option value="">自带视觉模型（默认）</option>
          {visionPresetMissing && selectedVisionPresetId != null && (
            <option value={String(selectedVisionPresetId)}>
              已删除的视觉预设（请重新选择）
            </option>
          )}
          {visionModelPresets.map((preset) => (
            <option key={preset.id} value={String(preset.id)}>
              预设「{preset.name}」{preset.model ? ` · ${preset.model}` : ""}
              {preset.complete ? "" : `（未填完整 · 缺${preset.missingFields.join("、")}）`}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label="管理视觉模型预设"
          onClick={onOpenVisionModelPresets}
          className="shrink-0 rounded-full border border-[var(--border)] px-3 py-2 text-xs font-medium hover:bg-[var(--surface-2)]"
        >
          管理
        </button>
      </div>
      <button
        type="button"
        aria-label={
          currentCheck
            ? `重新检查一致性（当前第${node.currentVersionNumber}版）`
            : `检查一致性（当前第${node.currentVersionNumber ?? ""}版）`
        }
        disabled={checking || selection.blockedReason != null || visionBlockedReason != null}
        onClick={() => void runCheck()}
        className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-sm font-semibold disabled:opacity-60"
      >
        {checking ? (
          <>
            <Loader2 size={15} className="animate-spin" /> 检查中…（比对脸/服装/背景/禁止项）
          </>
        ) : (
          <>
            <Eye size={15} />
            {currentCheck ? "重新检查一致性" : "检查一致性"}
            {node.currentVersionNumber != null
              ? `（当前第${node.currentVersionNumber}版）`
              : ""}
          </>
        )}
      </button>
      {visionBlockedReason || selection.blockedReason ? (
        <div className="mt-2 space-y-1">
          {visionBlockedReason && (
            <p className="text-xs leading-relaxed text-[var(--amber)]">
              {visionBlockedReason}
              {visionPresetIncomplete && (
                <>
                  {" "}
                  <button
                    type="button"
                    onClick={onOpenVisionModelPresets}
                    className="font-medium underline underline-offset-2"
                    style={{ minHeight: 0 }}
                  >
                    去补齐
                  </button>
                </>
              )}
            </p>
          )}
          {selection.blockedReason && (
            <p className="text-xs leading-relaxed text-[var(--amber)]">
              {selection.blockedReason}
            </p>
          )}
        </div>
      ) : (
        <p className="mt-2 text-center text-[11px] leading-relaxed text-[var(--dim)]">
          点击才检查，
          {selectedVisionPreset
            ? `会消耗预设「${selectedVisionPreset.name}」接口额度，不消耗自带额度`
            : "会消耗自带视觉模型额度"}
          （{node.kind === "video" ? "视频3帧" : "结果图1张"}
          {selection.refs.length > 0 ? ` + 参考图${selection.refs.length}张` : " + 档案文字"}
          ，已缩小发送）
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs leading-relaxed text-[var(--accent)]">
          {error}
        </p>
      )}
    </div>
  );
}

function formatClockSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 60) return `${sec.toFixed(1).replace(/\.0$/, "")}秒`;
  const minutes = Math.floor(sec / 60);
  const rest = Math.round(sec - minutes * 60);
  return `${minutes}分${String(rest).padStart(2, "0")}秒`;
}

/**
 * 分段拼接导出 for a video segment (or a 拼接成片 re-exporting its source
 * chain): resolves the whole 接上一段 chain from whichever segment is
 * open, lists every segment's current version / probed duration /
 * state, previews the seams by playing the current versions back to
 * back, and stitches them into one MP4 on export （一镜到底接缝 4 帧
 * 交叉溶解、智能切镜接缝硬切）. Forks need
 * an explicit path choice, cycles and missing/generating segments
 * block export with the culprits named, and per-segment downloads stay
 * available as the fallback if server stitching ever fails.
 */
function StitchExportSection({
  node,
  nodes,
  edges,
  onSelectNode,
  onNotice,
}: {
  node: CanvasNode;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  onSelectNode: (id: number) => void;
  onNotice: NoticeFn;
}) {
  const queryClient = useQueryClient();
  const view = stitchChainView(node, nodes, edges);
  const pathKey = (path: CanvasNode[]) => path.map((n) => n.id).join("-");
  const [selectedPathKey, setSelectedPathKey] = useState<string | null>(null);
  const chosenPath =
    view.paths.find((p) => pathKey(p) === selectedPathKey) ??
    (view.paths.length === 1 ? view.paths[0] : undefined);
  const displaySegments = chosenPath ?? view.paths[0] ?? [];
  const displayKey = displaySegments.map((n) => n.id).join("-");
  const ambiguous = view.paths.length > 1 && !chosenPath;
  const blockers = displaySegments.filter(
    (n) => stitchSegmentState(n) !== "ready",
  );
  const existingOutput = chosenPath
    ? nodes.find(
        (n) =>
          isStitchedOutput(n) && n.meta.stitchChainKey === pathKey(chosenPath),
      )
    : undefined;

  const [probed, setProbed] = useState<
    Record<string, { durationSec: number; width: number; height: number }>
  >({});
  const probeKey = (n: CanvasNode) => `${n.id}:${n.mediaUrl ?? ""}`;
  const recordProbe = (n: CanvasNode, video: HTMLVideoElement) => {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    const key = probeKey(n);
    setProbed((prev) =>
      prev[key]?.durationSec === video.duration
        ? prev
        : {
            ...prev,
            [key]: {
              durationSec: video.duration,
              width: video.videoWidth,
              height: video.videoHeight,
            },
          },
    );
  };
  const probedDurations = displaySegments.map(
    (n) => probed[probeKey(n)]?.durationSec,
  );
  const totalProbedSec = probedDurations.every((d) => d != null)
    ? probedDurations.reduce((sum, d) => sum + (d ?? 0), 0)
    : null;
  const totalEstimatedSec = displaySegments.reduce(
    (sum, n) => sum + (probed[probeKey(n)]?.durationSec ?? n.meta.durationSec ?? 10),
    0,
  );

  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewAutoplay, setPreviewAutoplay] = useState(false);
  const [playNonce, setPlayNonce] = useState(0);
  useEffect(() => {
    setPreviewIndex(0);
    setPreviewAutoplay(false);
  }, [displayKey]);
  const previewSegment =
    displaySegments[Math.min(previewIndex, displaySegments.length - 1)];
  const previewAt = (index: number, autoplay: boolean) => {
    setPreviewIndex(index);
    setPreviewAutoplay(autoplay);
    setPlayNonce((n) => n + 1);
  };

  const [result, setResult] = useState<StitchExportResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const exportMutation = useMutation({
    mutationFn: () =>
      api.exportStitchedVideo({
        nodeId: node.id,
        pathNodeIds: chosenPath?.map((n) => n.id),
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries();
      setResult(r);
      setFailure(null);
      onNotice(
        r.reusedExistingOutput
          ? `拼接好了：${r.segmentCount}段拼成 ${formatClockSec(r.durationSec)}${r.dissolvedSeamCount > 0 ? `（${r.dissolvedSeamCount}处一镜到底接缝4帧溶解）` : ""}，已更新已有成片「${r.outputTitle}」为第${r.versionNumber}版（旧成片保留在版本历史里）。点拼接区的「下载 MP4」保存文件。`
          : `拼接好了：${r.segmentCount}段拼成 ${formatClockSec(r.durationSec)}${r.dissolvedSeamCount > 0 ? `（${r.dissolvedSeamCount}处一镜到底接缝4帧溶解）` : ""}，成片节点「${r.outputTitle}」已建在链旁（第1版）。点拼接区的「下载 MP4」保存文件。`,
      );
    },
    onError: (e) => {
      const message = e instanceof Error ? e.message : "拼接失败，再试一次";
      setFailure(message);
      onNotice(`拼接没完成：${message}`);
    },
  });
  const canExport =
    !!chosenPath &&
    blockers.length === 0 &&
    !view.cyclic &&
    !view.sourceMissing &&
    !exportMutation.isPending;

  const outputNode = isStitchedOutput(node) ? node : existingOutput;

  return (
    <div className="mt-4 rounded-2xl border border-[var(--cyan)]/50 p-3.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <Download size={15} className="shrink-0 text-[var(--cyan)]" />
        拼接导出
        <Hint label="拼接导出">
          {isStitchedOutput(node)
            ? "这是拼接成片节点，不属于分段链。下面是它来源链的当前状态；重新拼接会用各段现在的当前版更新这个节点为新版本，旧成片保留在版本历史里。"
            : "从任意一段打开，都会按「接上一段」识别整条链。用每段的当前版拼接成一条 MP4（一镜到底/尾帧承接接缝4帧交叉溶解、智能切镜接缝硬切，不改内容），统一分辨率/帧率/编码（H.264+AAC），无音轨的段补静音。成片会存成链旁的「拼接成片」节点，不连进链里；重复导出同一条链更新已有成片为新版本。拼接用每段现在的当前版（恢复过旧版就用恢复后的那版），分辨率以最大一段为准等比缩放补边、不拉伸，总时长约等于各段之和减去每处溶解重叠的4帧。"}
          {" 每个接缝在下面单独标注承接方式（一镜到底尾帧承接 / 智能切镜·类型 / 首帧锁定）和实际拼法：一镜到底/首帧锁定接缝4帧交叉溶解（段太短不足溶解时退回硬切并标注），智能切镜接缝硬切。"}
        </Hint>
        <span className="ml-auto shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--dim)]">
          {view.sourceMissing
            ? "原分段已不在画布"
            : view.cyclic
              ? "链成环"
              : `${displaySegments.length}段 · ${
                  totalProbedSec != null
                    ? `共${formatClockSec(totalProbedSec)}`
                    : `约${formatClockSec(totalEstimatedSec)}`
                }`}
        </span>
      </p>

      {isStitchedOutput(node) && (node.meta.stitchedFrom?.length ?? 0) > 0 && (
        <p className="mt-2 rounded-xl bg-[var(--surface-2)] px-3 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
          当前成片由{" "}
          {(node.meta.stitchedFrom ?? [])
            .map(
              (s, i) =>
                `${i + 1}.「${s.title}」${
                  s.versionNumber != null ? `第${s.versionNumber}版` : "当前版"
                }${i > 0 && s.seamLabel ? `（入接缝：${s.seamLabel} · ${s.dissolvedFromPrev ? "拼接4帧交叉溶解" : "拼接硬切"}）` : ""}`,
            )
            .join("、")}{" "}
          拼成
          {node.meta.stitchWidth && node.meta.stitchHeight
            ? `，${node.meta.stitchWidth}×${node.meta.stitchHeight}`
            : ""}
          {node.meta.durationSec
            ? `，总时长 ${formatClockSec(node.meta.durationSec)}`
            : ""}
          。
        </p>
      )}

      {view.sourceMissing ? (
        <div className="mt-2.5">
          <p role="alert" className="text-xs leading-relaxed text-[var(--amber)]">
            原分段已经不在这张画布上了，不能重新拼接；当前成片还可以直接下载。
          </p>
          {node.mediaUrl && (
            <a
              href={node.mediaUrl}
              download={node.meta.stitchFileName ?? segmentDownloadName(node)}
              aria-label="下载当前拼接成片 MP4"
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-full bg-[var(--cyan)] px-4 py-2.5 text-sm font-semibold text-[#0b2226]"
            >
              <Download size={15} /> 下载当前成片 MP4
            </a>
          )}
        </div>
      ) : view.cyclic ? (
        <p
          role="alert"
          className="mt-2.5 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--amber)]"
        >
          {view.issues.join("；")}理顺之前不能导出，也不会任选一条顺序硬拼。
        </p>
      ) : (
        <>
          {view.issues.length > 0 && (
            <div
              role="alert"
              className="mt-2.5 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5"
            >
              <p className="text-xs leading-relaxed text-[var(--amber)]">
                这条链顺序不唯一：{view.issues.join("；")}。不会任选一条硬拼——
                选一条路径再导出，或先整理「接上一段」连线。
                {ambiguous ? "下面预览的是路径1，选定后才按所选路径导出。" : ""}
              </p>
              <div className="mt-2 space-y-1.5" role="group" aria-label="选择拼接路径">
                {view.paths.map((path, i) => {
                  const key = pathKey(path);
                  const selected = chosenPath != null && pathKey(chosenPath) === key;
                  const pathBlockers = path.filter(
                    (n) => stitchSegmentState(n) !== "ready",
                  ).length;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      aria-label={`选择拼接路径${i + 1}：${path.map((n) => n.title || "未命名视频段").join("到")}`}
                      onClick={() => setSelectedPathKey(key)}
                      className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs leading-relaxed ${
                        selected
                          ? "bg-[var(--cyan)] font-semibold text-[#0b2226]"
                          : "border border-[var(--border)] bg-[var(--surface)]"
                      }`}
                    >
                      <span className="shrink-0 font-semibold">路径{i + 1}</span>
                      <span className="min-w-0 flex-1">
                        {path.map((n) => n.title || "未命名视频段").join(" → ")}
                      </span>
                      <span className="shrink-0">
                        {path.length}段
                        {pathBlockers > 0 ? ` · 缺${pathBlockers}段` : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {previewSegment && (
            <div className="mt-3">
              <div className="flex items-center gap-2">
                <p className="text-xs font-semibold">
                  接缝预览：第{Math.min(previewIndex, displaySegments.length - 1) + 1}/
                  {displaySegments.length}段「
                  {previewSegment.title || "未命名视频段"}」
                  {previewSegment.currentVersionNumber != null
                    ? ` · 当前第${previewSegment.currentVersionNumber}版`
                    : ""}
                </p>
                <button
                  type="button"
                  aria-label="从头连续预览整条链"
                  onClick={() => previewAt(0, true)}
                  className="ml-auto shrink-0 rounded-full border border-[var(--cyan)] px-2.5 py-1 text-[11px] font-semibold text-[var(--cyan)]"
                  style={{ minHeight: 30 }}
                >
                  从头连播看接缝
                </button>
              </div>
              <div className="mt-1.5 overflow-hidden rounded-xl bg-black/85">
                {stitchSegmentState(previewSegment) === "ready" &&
                previewSegment.mediaUrl ? (
                  <BufferedVideo
                    key={`${previewSegment.id}-${previewSegment.currentVersionNumber ?? 0}-${playNonce}`}
                    src={previewSegment.mediaUrl}
                    priority="high"
                    title={`接缝预览第${previewIndex + 1}段 ${previewSegment.title || "视频段"}`}
                    controls
                    autoPlay={previewAutoplay}
                    wrapperClassName="min-h-[160px] w-full"
                    className="max-h-56 w-full object-contain"
                    ariaLabel={`接缝预览 第${previewIndex + 1}段 ${previewSegment.title || "视频段"}`}
                    onLoadedMetadata={(e) =>
                      recordProbe(previewSegment, e.currentTarget)
                    }
                    onEnded={() => {
                      if (previewIndex + 1 < displaySegments.length) {
                        previewAt(previewIndex + 1, true);
                      } else {
                        setPreviewAutoplay(false);
                        onNotice("接缝预览播完了：预览是逐段连播；导出成片时一镜到底接缝4帧交叉溶解、智能切镜接缝硬切");
                      }
                    }}
                  />
                ) : (
                  <div className="flex min-h-32 items-center justify-center px-4 py-6 text-center text-xs leading-relaxed text-white/80">
                    第{previewIndex + 1}段「{previewSegment.title || "未命名视频段"}」
                    {stitchSegmentStateText(previewSegment)}，这一段还没有可预览的当前版。
                    补齐前不能导出，不会跳过它拼出缺段成片。
                  </div>
                )}
              </div>
              <div className="mt-1.5 flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="预览上一段"
                  disabled={previewIndex <= 0}
                  onClick={() => previewAt(previewIndex - 1, false)}
                  className="flex-1 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                >
                  上一段
                </button>
                <span className="shrink-0 px-1 text-[11px] text-[var(--dim)]">
                  {previewIndex + 1 < displaySegments.length
                    ? `播完${(() => { const nxt = displaySegments[previewIndex + 1]; if (!nxt) return ""; const mode = seamModeFor(nxt, nodes, edges); const continuous = mode === "one-take" || mode === "first-frame"; const tooShort = [probedDurations[previewIndex], probedDurations[previewIndex + 1]].some((d) => d != null && d <= 0.17); return `${continuous && !tooShort ? "4帧溶解" : continuous ? "硬切（段太短不足溶解）" : "硬切"}（${seamLabelForMeta(nxt.meta, mode)}）`; })()}→ 第${previewIndex + 2}段`
                    : "最后一段"}
                </span>
                <button
                  type="button"
                  aria-label="预览下一段"
                  disabled={previewIndex + 1 >= displaySegments.length}
                  onClick={() => previewAt(previewIndex + 1, false)}
                  className="flex-1 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                >
                  下一段
                </button>
              </div>
            </div>
          )}

          <ol className="mt-3 space-y-0" aria-label="拼接链分段列表">
            {displaySegments.map((segment, i) => {
              const state = stitchSegmentState(segment);
              const probe = probed[probeKey(segment)];
              return (
                <li key={segment.id}>
                  {i > 0 && (
                    <p className="flex items-center gap-2 px-2 py-1 text-[11px] font-medium text-[var(--cyan)]">
                      <span className="h-px flex-1 bg-[var(--cyan)]/40" aria-hidden />
                      接缝{i}：{seamLabelForMeta(segment.meta, seamModeFor(segment, nodes, edges))} · {(() => { const mode = seamModeFor(segment, nodes, edges); const continuous = mode === "one-take" || mode === "first-frame"; const tooShort = [probedDurations[i - 1], probedDurations[i]].some((d) => d != null && d <= 0.17); return continuous && !tooShort ? "拼接4帧交叉溶解" : continuous ? "拼接硬切（段太短不足溶解）" : "拼接硬切"; })()} → 第{i + 1}段
                      <span className="h-px flex-1 bg-[var(--cyan)]/40" aria-hidden />
                    </p>
                  )}
                  <div
                    className={`flex items-center gap-2.5 rounded-xl border p-2.5 ${
                      segment.id === node.id
                        ? "border-[var(--cyan)]/70 bg-[var(--cyan)]/5"
                        : "border-[var(--border)]"
                    }`}
                  >
                    <button
                      type="button"
                      aria-label={`预览第${i + 1}段「${segment.title || "未命名视频段"}」`}
                      onClick={() => previewAt(i, true)}
                      className="relative shrink-0 overflow-hidden rounded-lg bg-black/85"
                      style={{ minHeight: 52 }}
                    >
                      {state === "ready" && segment.mediaUrl ? (
                        <BufferedVideo
                          src={segment.mediaUrl}
                          priority="thumb"
                          title={`第${i + 1}段 ${segment.title || "视频段"}`}
                          muted
                          compact
                          wrapperClassName="h-[52px] w-[52px]"
                          className="h-[52px] w-[52px] object-contain"
                          onLoadedMetadata={(e) =>
                            recordProbe(segment, e.currentTarget)
                          }
                        />
                      ) : (
                        <span className="flex h-[52px] w-[52px] items-center justify-center text-[11px] text-white/70">
                          无结果
                        </span>
                      )}
                      <span className="absolute bottom-0.5 left-0.5 rounded bg-black/70 px-1 text-[10px] font-semibold text-white">
                        {i + 1}
                      </span>
                    </button>
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        aria-label={`打开第${i + 1}段「${segment.title || "未命名视频段"}」`}
                        onClick={() => onSelectNode(segment.id)}
                        className="block max-w-full truncate text-left text-sm font-semibold"
                        style={{ minHeight: 24 }}
                      >
                        第{i + 1}段 · {segment.title || "未命名视频段"}
                        {segment.id === node.id ? "（当前打开）" : ""}
                      </button>
                      <p
                        className={`mt-0.5 text-xs leading-relaxed ${
                          state === "ready"
                            ? "text-[var(--dim)]"
                            : "font-medium text-[var(--amber)]"
                        }`}
                      >
                        {segment.currentVersionNumber != null
                          ? `当前第${segment.currentVersionNumber}版`
                          : state === "ready"
                            ? "当前版"
                            : "无当前版"}
                        {" · "}
                        {probe
                          ? `${formatClockSec(probe.durationSec)}${
                              probe.width && probe.height
                                ? ` · ${probe.width}×${probe.height}`
                                : ""
                            }`
                          : `约${formatClockSec(segment.meta.durationSec ?? 10)}（设置时长）`}
                        {" · "}
                        {stitchSegmentStateText(segment)}
                      </p>
                    </div>
                    {state === "ready" && segment.mediaUrl && (
                      <a
                        href={segment.mediaUrl}
                        download={segmentDownloadName(segment)}
                        aria-label={`下载第${i + 1}段「${segment.title || "未命名视频段"}」原文件`}
                        title="下载本段当前版原文件"
                        className="flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--dim)]"
                        style={{ minHeight: 32 }}
                      >
                        <Download size={12} /> 本段
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          {blockers.length > 0 && (
            <p
              role="alert"
              className="mt-2.5 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--amber)]"
            >
              还不能导出：缺{" "}
              {blockers
                .map((n) => {
                  const index = displaySegments.findIndex((s) => s.id === n.id);
                  return `第${index + 1}段「${n.title || "未命名视频段"}」（${stitchSegmentStateText(n)}）`;
                })
                .join("、")}
              。补齐或等生成完成后再拼接，不会拼出缺段的成片。
            </p>
          )}

          {outputNode && !result && (
            <div className="mt-2.5 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
              <p className="text-xs leading-relaxed text-[var(--dim)]">
                已有成片「{outputNode.title || "拼接成片"}」
                {outputNode.currentVersionNumber != null
                  ? `（当前第${outputNode.currentVersionNumber}版）`
                  : ""}
                。再次导出同一条链会更新它为新版本，不会再堆一个同名节点。
              </p>
              <div className="mt-2 flex gap-2">
                {outputNode.mediaUrl && (
                  <a
                    href={outputNode.mediaUrl}
                    download={
                      outputNode.meta.stitchFileName ??
                      segmentDownloadName(outputNode)
                    }
                    aria-label={`下载已有成片「${outputNode.title || "拼接成片"}」MP4`}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--cyan)] px-3 py-2 text-xs font-semibold text-[var(--cyan)]"
                  >
                    <Download size={13} /> 下载已有成片
                  </a>
                )}
                {outputNode.id !== node.id && (
                  <button
                    type="button"
                    aria-label={`查看成片节点「${outputNode.title || "拼接成片"}」`}
                    onClick={() => onSelectNode(outputNode.id)}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2 text-xs font-semibold"
                  >
                    查看成片节点
                  </button>
                )}
              </div>
            </div>
          )}

          <button
            type="button"
            aria-label={
              displaySegments.length <= 1
                ? "导出当前段为 MP4"
                : `拼接 ${displaySegments.length} 段并导出 MP4`
            }
            disabled={!canExport}
            onClick={() => {
              setFailure(null);
              exportMutation.mutate();
            }}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[#0b2226] disabled:opacity-50"
          >
            {exportMutation.isPending ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Download size={16} />
            )}
            {exportMutation.isPending
              ? "正在拼接…合并中，别重复点"
              : ambiguous
                ? "先选一条路径再拼接"
                : blockers.length > 0
                  ? "缺段，补齐后才能拼接"
                  : displaySegments.length <= 1
                    ? "导出当前段为 MP4"
                    : `拼接 ${displaySegments.length} 段并导出 MP4`}
          </button>

          {exportMutation.isPending && (
            <p className="mt-2 flex items-center gap-1.5 rounded-xl bg-[var(--cyan)]/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--cyan)]">
              <Loader2 size={13} className="animate-spin" />
              拼接中：正在统一分辨率/帧率并按接缝合并（一镜到底接缝4帧溶解、智能切镜硬切）{displaySegments.length}{" "}
              段，好了会存成成片节点并给出下载。
            </p>
          )}

          {failure && !exportMutation.isPending && (
            <div
              role="alert"
              className="mt-2 rounded-xl border border-[var(--accent)]/50 bg-[var(--accent)]/8 px-3 py-2.5"
            >
              <p className="text-xs leading-relaxed text-[var(--accent)]">
                拼接失败：{failure}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                没有建半成品节点，原段和已有成片都不受影响。降级办法：用上面每段的「本段」按钮逐段下载当前版原文件，手动拼接。
              </p>
            </div>
          )}

          {result && !exportMutation.isPending && (
            <div className="mt-2 rounded-xl border border-[var(--cyan)]/50 bg-[var(--cyan)]/8 px-3 py-2.5">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--cyan)]">
                <Check size={15} /> 拼接完成
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                {result.segmentCount}段拼成 {formatClockSec(result.durationSec)}
                {result.dissolvedSeamCount > 0
                  ? `（${result.dissolvedSeamCount}处一镜到底接缝4帧交叉溶解，其余硬切）`
                  : "（全硬切）"}{" "}
                ·{" "}
                {result.width}×{result.height} · {result.fps}fps · H.264/AAC。
                {result.reusedExistingOutput
                  ? `已更新已有成片「${result.outputTitle}」为第${result.versionNumber}版（共${result.versionCount}版）。`
                  : `成片节点「${result.outputTitle}」已建在链旁（第${result.versionNumber}版），可以在画布里播放和取帧。`}
              </p>
              <div className="mt-2 flex gap-2">
                <a
                  href={result.mediaUrl}
                  download={result.fileName}
                  aria-label={`下载拼接成片 MP4（${result.fileName}）`}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--cyan)] px-3 py-2.5 text-sm font-semibold text-[#0b2226]"
                >
                  <Download size={15} /> 下载 MP4
                </a>
                <button
                  type="button"
                  aria-label={`查看成片节点「${result.outputTitle}」`}
                  onClick={() => onSelectNode(result.outputNodeId)}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--cyan)] px-3 py-2.5 text-sm font-semibold text-[var(--cyan)]"
                >
                  查看成片节点
                </button>
              </div>
              <p className="mt-1.5 break-all px-0.5 text-[11px] text-[var(--dim)]">
                文件名：{result.fileName}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * 生成前拼词预览： what generation would actually send right now,
 * assembled on the server by the same functions generation uses
 * (previewGeneration — no preview-only copy of the assembly). Image
 * nodes preview 文生图 and 图生图 separately; video segments show the
 * seam mode, duration and linked-prompt inclusion. The panel variant
 * always shows the summary line (model, references with roles, seam,
 * warning count) and expands to the full prompt, the reference
 * send-list and concentrated warnings; the queue variant is a
 * per-segment expander in the batch precheck that only fetches when
 * opened. Unsaved panel edits are passed as a debounced draft, and
 * canvas mutations invalidate the query, so the preview follows body /
 * link / order / role / model changes instead of showing a stale
 * assembly. Generation itself is unchanged — no confirmation gate.
 */
function GenerationPreviewSection({
  nodeId,
  draft,
  onNotice,
  variant,
  ariaContext,
}: {
  nodeId: number;
  draft?: NodeDraft;
  onNotice: NoticeFn;
  variant: "panel" | "queue";
  ariaContext?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selectedMode, setSelectedMode] = useState<PreviewMode["mode"] | null>(
    null,
  );
  // Debounce the unsaved draft so typing refreshes the preview shortly
  // after a pause, without a request per keystroke.
  const draftKey = draft ? JSON.stringify(draft) : "";
  const [debouncedDraft, setDebouncedDraft] = useState<NodeDraft | undefined>(
    draft,
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedDraft(draft), 400);
    return () => window.clearTimeout(timer);
    // draft identity changes every render; only its content matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);
  const draftPending = (debouncedDraft ? JSON.stringify(debouncedDraft) : "") !== draftKey;

  const preview = useQuery({
    queryKey: [
      "generationPreview",
      nodeId,
      debouncedDraft ? JSON.stringify(debouncedDraft) : "",
    ],
    queryFn: () => api.previewGeneration({ nodeId, draft: debouncedDraft }),
    enabled: variant === "panel" || expanded,
    placeholderData: (prev) => prev,
  });
  const data = preview.data;
  const defaultMode: PreviewMode["mode"] =
    data?.kind === "image"
      ? data.modes.some((m) => m.mode === "image" && m.sentCount > 0)
        ? "image"
        : "text"
      : "video";
  const activeMode =
    data?.modes.find((m) => m.mode === (selectedMode ?? defaultMode)) ??
    data?.modes[0];
  const refreshing = preview.isFetching || draftPending;

  const seamText =
    data?.kind !== "video"
      ? null
      : data.seamLabel
        ? `${data.seamLabel}${data.seamSource ? `（${seamSourceLabel(data.seamSource)}）` : ""}`
        : "无上一段承接（首段开场）";
  const outgoingSeamText =
    data?.kind === "video" && data.outgoingSeamLabel
      ? `${data.outgoingSeamLabel}${data.nextSegmentTitle ? ` →「${data.nextSegmentTitle}」` : ""}`
      : null;
  const orientationText =
    data?.orientation === "portrait"
      ? "竖图 9:16"
      : data?.orientation === "square"
        ? "方图 1:1"
        : data?.orientation === "landscape"
          ? "横图 16:9"
          : null;
  const refsSummary = activeMode
    ? activeMode.references.length === 0
      ? "没有连入参考图"
      : `参考图 ${activeMode.references.length} 张（${activeMode.references
          .map((r) => `图${r.linkedIndex}「${r.title}」${r.role}·${r.sourceLabel}`)
          .join("、")}）`
    : "";
  const sentSummary = activeMode
    ? activeMode.mode === "text"
      ? "文生图不发送参考图"
      : `发送 ${activeMode.sentCount} 张参考图`
    : "";

  const copyPreviewPrompt = async () => {
    if (!activeMode) return;
    const ok = await copyText(activeMode.promptText);
    onNotice(
      ok
        ? `已复制${activeMode.label}实际发送的提示词全文`
        : "复制没成功，展开预览长按文本手动复制",
    );
  };

  const header = (
    <div className="flex items-center gap-1.5">
      <Eye
        size={15}
        className={`shrink-0 ${data?.kind === "video" ? "text-[var(--cyan)]" : "text-[var(--accent)]"}`}
      />
      <p className="text-sm font-semibold">生成前预览</p>
      {activeMode && (
        <span
          className={`ml-1 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
            activeMode.warnings.length > 0
              ? "bg-[var(--amber)]/15 text-[var(--amber)]"
              : "bg-[var(--cyan)]/12 text-[var(--cyan)]"
          }`}
        >
          {activeMode.warnings.length > 0
            ? `${activeMode.warnings.length} 条警告`
            : "无警告"}
        </span>
      )}
      {refreshing && data && (
        <span className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--dim)]" role="status">
          <Loader2 size={11} className="animate-spin" /> 刷新中
        </span>
      )}
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={
          ariaContext
            ? expanded
              ? `收起${ariaContext}的生成前预览`
              : `查看${ariaContext}的生成前预览`
            : expanded
              ? "收起生成前预览"
              : "展开生成前预览，看最终拼词"
        }
        onClick={() => setExpanded((v) => !v)}
        className="ml-auto flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold hover:bg-[var(--surface-2)]"
      >
        {expanded ? "收起" : "展开看拼词"}
        <ChevronDown
          size={13}
          className={expanded ? "rotate-180 transition-transform" : "transition-transform"}
        />
      </button>
    </div>
  );

  const body = (
    <>
      {preview.isPending && !data ? (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--dim)]" role="status">
          <Loader2 size={13} className="animate-spin" /> 正在按实际生成方式组装预览…
        </p>
      ) : preview.isError && !data ? (
        <div role="alert" className="mt-2 rounded-xl border border-[var(--accent)]/50 bg-[var(--accent)]/8 px-3 py-2.5">
          <p className="text-xs leading-relaxed text-[var(--accent)]">
            生成前预览没组装出来：
            {preview.error instanceof Error ? preview.error.message : "再试一次"}
          </p>
          <button
            type="button"
            aria-label="重新组装生成前预览"
            onClick={() => void preview.refetch()}
            className="mt-2 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold"
          >
            重新组装预览
          </button>
        </div>
      ) : data && activeMode ? (
        <>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--dim)]">
            模型：{data.model.label}
            {data.model.presetModel ? `（${data.model.presetModel}）` : ""}
            {data.model.complete ? "" : " · 配置不完整"}
            {orientationText ? ` · 画幅 ${orientationText}` : ""}
            {seamText ? ` · 入接缝：${seamText}` : ""}
            {outgoingSeamText ? ` · 出接缝：${outgoingSeamText}` : ""}
            {data.kind === "video"
              ? data.internalCutsRecorded
                ? ` · ${internalCutsSummary(data.internalCuts, data.noCutIntervals)}`
                : data.noCutIntervalsRecorded && data.noCutIntervals.length > 0
                  ? ` · ${noCutIntervalsSummary(data.noCutIntervals)}`
                  : " · 段内切镜未记录"
              : ""}
            {data.kind === "video" && data.durationSec != null
              ? ` · 约${formatSec(Math.min(data.durationSec, SEGMENT_LIMIT_SEC))}秒${data.durationSec > SEGMENT_LIMIT_SEC ? `（设定${formatSec(data.durationSec)}秒，超过单段上限）` : ""}`
              : ""}
            {" · "}
            {data.characters.length > 0
              ? `人物档案${data.characters.map((c) => `「${c.title}」`).join("、")} · `
              : ""}
            {refsSummary} · {sentSummary}
            {activeMode.warnings.length > 0
              ? ` · ${activeMode.warnings.length} 条警告（展开看）`
              : " · 无警告"}
          </p>

          {data.kind === "image" && (
            <div className="mt-2 flex gap-1.5" role="group" aria-label="预览哪种生成方式">
              {data.modes.map((m) => (
                <button
                  key={m.mode}
                  type="button"
                  aria-pressed={activeMode.mode === m.mode}
                  aria-label={`预览${m.label}的拼词`}
                  onClick={() => setSelectedMode(m.mode)}
                  className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
                    activeMode.mode === m.mode
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "border border-[var(--border)] text-[var(--dim)]"
                  }`}
                >
                  {m.mode === "text" ? "文生图预览" : "图生图预览"}
                  {m.warnings.length > 0 ? ` · ${m.warnings.length}警告` : ""}
                </button>
              ))}
            </div>
          )}

          {expanded && (
            <div className="mt-2.5 space-y-2.5">
              {data.status === "generating" && (
                <p role="status" className="rounded-xl bg-[var(--surface-2)] px-3 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
                  正在生成中：下面是按当前画布内容组装的预览；正在生成的那一次用的是它开始时的组装，
                  如果开始后改过正文、连线或参考顺序，下面可能和那一次不同。
                </p>
              )}

              {activeMode.warnings.length > 0 ? (
                <div role="alert" className="rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5">
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--amber)]">
                    <AlertTriangle size={13} className="shrink-0" />
                    {activeMode.label}的警告（{activeMode.warnings.length} 条）
                  </p>
                  {activeMode.warnings.some((w) => w.code.startsWith("health-")) && (
                    <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--amber)]">
                      带「体检」的为本地规则检查（零消耗）：只提醒，不拦生成，也不会自动改提示词；改掉矛盾处会自动消失。
                    </p>
                  )}
                  <ul className="mt-1 space-y-1">
                    {activeMode.warnings.map((w) => (
                      <li key={w.code + w.message} className="text-xs leading-relaxed text-[var(--amber)]">
                        · {w.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p role="status" className="flex items-center gap-1.5 rounded-xl border border-[var(--cyan)]/40 bg-[var(--cyan)]/8 px-3 py-2.5 text-xs font-medium text-[var(--cyan)]">
                  <Check size={13} className="shrink-0" />
                  无警告 · 体检通过：提示词、连线方向、参考图、模型配置{data.kind === "video" ? "、时长和承接方式" : ""}都没发现问题。
                </p>
              )}

              <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
                <p className="text-xs font-semibold">拼词来源</p>
                <ul className="mt-1 space-y-0.5 text-xs leading-relaxed text-[var(--dim)]">
                  {data.linkedPrompts.length === 0 ? (
                    <li>没有连入提示词节点。</li>
                  ) : (
                    data.linkedPrompts.map((p) => (
                      <li key={p.nodeId}>
                        提示词节点「{p.title}」：{p.note}
                        {p.included ? "。" : "。"}
                      </li>
                    ))
                  )}
                  <li>
                    本节点框里的文字：
                    {!data.ownBody.hasText
                      ? "没有写。"
                      : data.ownBody.included
                        ? data.linkedPrompts.some((p) => p.included)
                          ? "已作为补充包含在拼词里。"
                          : "已包含在拼词里。"
                        : "与连入提示词内容相同，未重复包含。"}
                  </li>
                  {data.reversedPrompts.map((p) => (
                    <li key={p.nodeId} className="font-medium text-[var(--amber)]">
                      反向连着提示词节点「{p.title}」：方向反了，{p.hasText ? "它的全文不会被带入。" : "里面也没有文字。"}
                    </li>
                  ))}
                  {data.characters.map((c) => (
                    <li key={c.nodeId}>
                      人物档案「{c.title}」：
                      {c.hasText
                        ? "特征/固定服装/禁止项已包含在拼词里"
                        : "还没写特征/服装/禁止项"}
                      ；挂着{c.refCount}张参考图
                      {c.missingCount > 0
                        ? `，其中${c.missingCount}张已删除、生成时跳过`
                        : ""}
                      。
                    </li>
                  ))}
                  {data.kind === "video" && (
                    <li>
                      入接缝承接方式：{seamText}
                      {data.prevSegmentTitle ? `（上一段「${data.prevSegmentTitle}」）` : ""}
                      {data.seamReason ? `；${data.seamReason}` : ""}
                      {outgoingSeamText ? `；出接缝：${outgoingSeamText}` : ""}
                      {data.cut
                        ? `；切镜${data.cut.recorded ? (data.cut.source === "brief" ? "按原稿" : data.cut.source === "user" ? "在预览中改定" : "由模型自动选择") : "未记录、按普通镜头切换"}${data.cut.reason ? `：${data.cut.reason}` : ""}${data.cut.detail ? ` 落点：${data.cut.detail}。` : ""}`
                        : ""}
                      ；时长约{formatSec(Math.min(data.durationSec ?? 10, SEGMENT_LIMIT_SEC))}秒。
                    </li>
                  )}
                  {data.kind === "video" && (
                    <li>
                      段内切镜：
                      {!data.internalCutsRecorded
                        ? "未记录（旧节点或机械拆段，段内切镜只靠提示词节拍描写）。"
                        : `${internalCutsSummary(data.internalCuts, data.noCutIntervals)}${data.internalCuts.length > 0 ? `（${data.internalCuts.map((c) => `约${formatSec(c.atSec)}秒 ${c.beatLabel} · ${c.label}${c.source === "brief" ? "（按原稿）" : c.source === "user" ? "（预览中改定）" : "（模型按节拍提出）"}${c.detail ? ` · 落点：${c.detail}` : ""}${scaleAnchorLabel(c) ? ` · 景别锚点${scaleAnchorLabel(c)}（${scaleAnchorSourceLabel(c.scaleSource)}，切镜后第一帧注入）` : ""}${intervalContainingCut(c, data.noCutIntervals) ? " · 在无切镜区间内不注入" : ""}`).join("；")}）` : ""}。清单、景别占比锚点与无切镜区间已写进下面的最终提示词（区间内切镜除外）。`}
                    </li>
                  )}
                </ul>
              </div>

              <div>
                <p className="text-xs font-semibold">
                  参考图（{activeMode.mode === "text" ? "文生图全部不发送" : "按发送顺序"}）
                </p>
                {activeMode.references.length === 0 ? (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    没有连入参考图，{activeMode.label}只按文字生成。
                  </p>
                ) : (
                  <ul className="mt-1.5 space-y-1.5">
                    {activeMode.references.map((ref) => (
                      <li
                        key={ref.nodeId}
                        className={`flex items-center gap-2 rounded-xl border px-2.5 py-2 ${
                          ref.sent
                            ? "border-[var(--border)]"
                            : "border-dashed border-[var(--border)] opacity-75"
                        }`}
                      >
                        <RefThumb mediaUrl={ref.mediaUrl} missing={!ref.hasImage} title={ref.title} />
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-sm font-medium">
                            {ref.sent ? `发送图${ref.sendIndex}` : `连入图${ref.linkedIndex}`} · {ref.title}
                          </span>
                          <span className="mt-0.5 flex flex-wrap gap-1 text-[11px] text-[var(--dim)]">
                            <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">{ref.role}</span>
                            <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                              {ref.sourceLabel}
                              {ref.alsoSources.length > 0
                                ? ` · 也在${ref.alsoSources.join("、")}，只发一次`
                                : ""}
                            </span>
                            {ref.sent && ref.sendIndex !== ref.linkedIndex && (
                              <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">
                                连入顺序第{ref.linkedIndex}张
                              </span>
                            )}
                            {!ref.hasFile && (
                              <span className="rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 font-semibold text-[var(--amber)]">
                                还没图
                              </span>
                            )}
                            {ref.hasFile && !ref.hasImage && (
                              <span className="rounded-full bg-[var(--amber)]/15 px-1.5 py-0.5 font-semibold text-[var(--amber)]">
                                不是图片文件
                              </span>
                            )}
                          </span>
                        </span>
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                            ref.sent
                              ? "bg-[var(--cyan)]/15 text-[var(--cyan)]"
                              : "bg-[var(--amber)]/15 text-[var(--amber)]"
                          }`}
                        >
                          {ref.sent ? "发送" : "不发送"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <div className="flex items-center gap-2">
                  <p className="flex items-center gap-0.5 text-xs font-semibold">
                    最终提示词全文（{activeMode.label}实际发送）
                    <Hint label="最终提示词全文">
                      {activeMode.copyPromptMatches
                        ? "与「复制完整提示词」复制的是同一份文字。"
                        : "这是预设接口实际收到的文字，与「复制完整提示词」不完全一样：预设发送时会加上画幅等行，文生图不带参考图锁定行、图生图按实际发送的图编号。"}{" "}
                      改正文、连线、顺序或模型后会自动刷新。
                    </Hint>
                  </p>
                  <button
                    type="button"
                    aria-label={`复制${activeMode.label}实际发送的提示词全文`}
                    onClick={() => void copyPreviewPrompt()}
                    className="ml-auto flex shrink-0 items-center gap-1 rounded-full border border-[var(--border)] px-2.5 py-1 text-[11px] font-semibold hover:bg-[var(--surface-2)]"
                  >
                    <Copy size={11} /> 复制这份拼词
                  </button>
                </div>
                <pre className="mt-1.5 max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-[var(--surface-2)] px-3 py-2.5 font-sans text-xs leading-relaxed text-[var(--text)]">
                  {activeMode.promptText || "（拼词是空的）"}
                </pre>
                <p className="mt-1 px-0.5 text-[11px] leading-relaxed text-[var(--dim)]">
                  组装于 {new Date(data.assembledAt).toLocaleTimeString("zh-CN", { hour12: false })}
                  {refreshing ? "，正在按最新编辑刷新…" : ""}
                </p>
              </div>
            </div>
          )}
        </>
      ) : null}
    </>
  );

  if (variant === "queue") {
    return (
      <div className="mt-2 border-t border-[var(--border)] pt-2">
        {header}
        {expanded && body}
      </div>
    );
  }
  return (
    <div className="mt-4 rounded-2xl border border-[var(--border)] p-3.5">
      {header}
      {body}
    </div>
  );
}

/**
 * 批量生成队列 panel section, next to 拼接导出： the whole 接上一段
 * chain queued for generation in order, one segment at a time. The
 * precheck (server previewGenerationQueue, the same logic that runs
 * again at start and at each segment's launch) lists every segment as
 * 将排队 / 跳过（已有结果）/ 预检未通过·已排除 with reasons before
 * anything starts. Default mode queues only missing + failed segments;
 * 全部重新生成 is an explicit checkbox. While a queue runs this shows
 * its persisted per-segment state and the cancel entry; after it ends,
 * the summary and 只重试失败段. Forks need a path choice and cycles
 * block, exactly like stitch export.
 */
function queueItemStatusText(item: QueueItem): string {
  switch (item.status) {
    case "queued":
      return "排队中";
    case "running":
      return "生成中";
    case "done":
      return item.versionNumber != null
        ? `已完成 · 第${item.versionNumber}版`
        : "已完成";
    case "failed":
      return "失败";
    case "skipped":
      return "已跳过";
    case "cancelled":
      return "已取消";
    case "waiting":
      return "等待上一段";
  }
}

function queueSummaryText(queue: GenerationQueue): string {
  const c = queue.counts;
  return `成功 ${c.done} 段 · 失败 ${c.failed} 段 · 跳过 ${c.skipped} 段${c.waiting > 0 ? ` · 等待上一段 ${c.waiting} 段` : ""}${c.cancelled > 0 ? ` · 取消 ${c.cancelled} 段` : ""}${c.queued > 0 ? ` · 排队中 ${c.queued} 段` : ""}${c.running > 0 ? ` · 生成中 ${c.running} 段` : ""}`;
}

function GenerationQueueSection({
  node,
  nodes,
  edges,
  queues,
  onSelectNode,
  onNotice,
  flushDraft,
  draft,
}: {
  node: CanvasNode;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  queues: GenerationQueue[];
  onSelectNode: (id: number) => void;
  onNotice: NoticeFn;
  flushDraft: () => Promise<void>;
  /** Unsaved panel draft of the opened segment, for its preview. */
  draft: NodeDraft;
}) {
  const queryClient = useQueryClient();
  const invalidate = useCallback(() => queryClient.invalidateQueries(), [queryClient]);
  const view = stitchChainView(node, nodes, edges, "queue");
  const pathKey = (path: CanvasNode[]) => path.map((n) => n.id).join("-");
  const [selectedPathKey, setSelectedPathKey] = useState<string | null>(null);
  const chosenPath =
    view.paths.find((p) => pathKey(p) === selectedPathKey) ??
    (view.paths.length === 1 ? view.paths[0] : undefined);
  const displaySegments = chosenPath ?? view.paths[0] ?? [];
  const chosenKey = chosenPath ? pathKey(chosenPath) : null;
  const ambiguous = view.paths.length > 1 && !chosenPath;
  const [includeCompleted, setIncludeCompleted] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Per-seam continuation: no whole-chain switch. Each seam's saved
  // choice governs; selectors below change one seam at a time.

  const chainSegmentIds = useMemo(
    () => new Set(view.paths.flatMap((p) => p.map((n) => n.id))),
    [view.paths],
  );
  const activeQueue = queues.find(
    (q) =>
      (q.status === "running" || q.status === "cancelling") &&
      q.items.some((i) => chainSegmentIds.has(i.nodeId)),
  );
  const latestQueue =
    !activeQueue && chosenKey
      ? queues.find(
          (q) =>
            q.chainKey === chosenKey &&
            (q.status === "done" || q.status === "cancelled"),
        )
      : undefined;

  // Precheck preview from the server (same logic as start). The
  // signature covers node saves/status/media and link changes, so the
  // preview refreshes itself after autosave or a queue state change.
  const previewSignature = useMemo(
    () =>
      [
        nodes
          .map((n) => `${n.id}:${n.updatedAt}:${n.status}:${n.mediaUrl ? 1 : 0}`)
          .join("|"),
        edges.map((e) => `${e.fromId}>${e.toId}:${e.label}`).join("|"),
        queues
          .map((q) => `${q.id}:${q.status}:${q.items.map((i) => i.status).join(",")}`)
          .join("|"),
      ].join("#"),
    [nodes, edges, queues],
  );
  const preview = useQuery({
    queryKey: ["queuePreview", node.id, chosenKey, includeCompleted, previewSignature],
    queryFn: () =>
      api.previewGenerationQueue({
        nodeId: node.id,
        pathNodeIds: chosenPath?.map((n) => n.id),
        includeCompleted,
      }),
    enabled: !!chosenPath && !activeQueue && !view.cyclic && !view.sourceMissing,
  });

  const onError = (e: unknown) =>
    onNotice(e instanceof Error ? e.message : "操作失败，再试一次");
  const startQueue = useMutation({
    mutationFn: async () => {
      await flushDraft();
      return api.startGenerationQueue({
        nodeId: node.id,
        pathNodeIds: chosenPath?.map((n) => n.id),
        includeCompleted,
      });
    },
    onSuccess: (r) => {
      invalidate();
      const q = r.queue;
      const running = q.items.find((i) => i.status === "running");
      onNotice(
        q.status === "done" || q.status === "cancelled"
          ? `队列已结束：${queueSummaryText(q)}。${q.counts.failed > 0 ? "失败段可以在队列区只重试失败段。" : ""}`
          : `已开始整链排队生成（按每个接缝的承接方式）：${q.counts.queued + q.counts.running} 段按链顺序逐段生成${running ? `，当前生成第${running.position}段「${running.title}」` : ""}，跳过 ${q.counts.skipped} 段。一镜到底接缝的后段等上一段尾帧连图1再启动、上一段失败则等待；智能切镜接缝的后段不依赖尾帧、失败不阻塞。`,
      );
    },
    onError,
  });
  const cancelQueue = useMutation({
    mutationFn: () => api.cancelGenerationQueue({ queueId: activeQueue?.id ?? 0 }),
    onSuccess: (r) => {
      invalidate();
      setConfirmCancel(false);
      const running = r.queue.items.find((i) => i.status === "running");
      onNotice(
        r.queue.status === "cancelling" && running
          ? `已取消队列：还没开始的段不再启动；正在生成的第${running.position}段「${running.title}」没法真正取消，会生成完并保存为新版本，之后队列结束。`
          : `队列已取消：${queueSummaryText(r.queue)}。可以重新排队。`,
      );
    },
    onError,
  });
  const retryFailed = useMutation({
    mutationFn: () => api.retryFailedQueue({ queueId: latestQueue?.id ?? 0 }),
    onSuccess: (r) => {
      invalidate();
      const q = r.queue;
      const running = q.items.find((i) => i.status === "running");
      onNotice(
        q.status === "done" || q.status === "cancelled"
          ? `重试队列已结束：${queueSummaryText(q)}。`
          : `已只重试失败段：${q.counts.queued + q.counts.running} 段按原顺序排队${running ? `，当前生成第${running.position}段「${running.title}」` : ""}，已成功的段不会重跑。重试按当前每个接缝的承接方式走：一镜到底后段等尾帧，智能切镜后段直接排队（改过接缝就按新方式）。`,
      );
    },
    onError,
  });

  const setSeam = useMutation({
    mutationFn: async (args: { nodeId: number; mode: SeamChoice; cutType?: CutType }) => {
      await flushDraft();
      return api.setSegmentSeam(args);
    },
    onSuccess: (r) => { invalidate(); onNotice(r.message); },
    onError,
  });
  const runningItem = activeQueue?.items.find((i) => i.status === "running");
  const settledCount = activeQueue
    ? activeQueue.counts.done +
      activeQueue.counts.failed +
      activeQueue.counts.skipped +
      activeQueue.counts.cancelled +
      activeQueue.counts.waiting
    : 0;

  return (
    <div className="mt-4 rounded-2xl border border-[var(--cyan)]/50 p-3.5">
      <p className="flex items-center gap-1.5 text-sm font-semibold">
        <ListVideo size={15} className="shrink-0 text-[var(--cyan)]" />
        批量生成队列
        <Hint label="批量生成队列">
          整链排队生成：按「接上一段」的顺序逐段生成，一段完成再启动下一段，提示词组装、参考图顺序和承接方式与单段生成相同，每段结果照常进版本历史。默认只排未生成和失败的段，已有结果的跳过；普通队列某段失败会记录原因并继续后面的段，结束后可以只重试失败段。承接方式逐接缝定：一镜到底接缝的后段等上一段尾帧连图1再启动、上一段失败则等待；智能切镜接缝的后段不依赖尾帧直接排队、失败不阻塞后续切镜段。队列状态保存在服务端，刷新或重开画布还在。开始前预检已排除有阻碍的段；排队期间改了某段的提示词或参考图，它轮到时还会再预检一次，过不了会记为失败。
        </Hint>
        <span className="ml-auto shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--dim)]">
          {view.sourceMissing
            ? "原分段已不在画布"
            : view.cyclic
              ? "链成环"
              : activeQueue
                ? activeQueue.status === "cancelling"
                  ? "取消中"
                  : `进行中 ${settledCount}/${activeQueue.counts.total}`
                : `${displaySegments.length}段链`}
        </span>
      </p>

      {view.sourceMissing ? (
        <p role="alert" className="mt-2.5 text-xs leading-relaxed text-[var(--amber)]">
          原分段已经不在这张画布上了，不能整链排队。
        </p>
      ) : view.cyclic ? (
        <p
          role="alert"
          className="mt-2.5 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--amber)]"
        >
          {view.issues.join("；")}理顺之前不能排队，也不会任选一条顺序生成。
        </p>
      ) : activeQueue ? (
        <>
          <p className="mt-2.5 rounded-xl bg-[var(--cyan)]/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--cyan)]" role="status">
            {activeQueue.status === "cancelling"
              ? `队列取消中：还没开始的段已取消、不再启动${runningItem ? `；正在生成的第${runningItem.position}段「${runningItem.title}」会生成完并保存，之后队列结束` : ""}。`
              : `队列进行中（按每个接缝的承接方式）：${queueSummaryText(activeQueue)}。${runningItem ? `当前生成第${runningItem.position}段「${runningItem.title}」，好了自动开始下一段。` : ""}排队中/生成中的段，单段生成按钮已禁用，避免双开。`}
          </p>
          <ol className="mt-2.5 space-y-1.5" aria-label="生成队列分段状态">
            {activeQueue.items.map((item) => (
              <li
                key={item.id}
                className={`rounded-xl border p-2.5 ${
                  item.status === "running"
                    ? "border-[var(--cyan)]/70 bg-[var(--cyan)]/5"
                    : "border-[var(--border)]"
                }`}
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label={`打开第${item.position}段「${item.title}」`}
                    onClick={() => onSelectNode(item.nodeId)}
                    className="min-w-0 flex-1 truncate text-left text-sm font-semibold"
                    style={{ minHeight: 24 }}
                  >
                    第{item.position}段 · {item.title}
                    {item.nodeId === node.id ? "（当前打开）" : ""}
                  </button>
                  <span
                    className={`flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      item.status === "running" || item.status === "queued"
                        ? "bg-[var(--cyan)]/15 text-[var(--cyan)]"
                        : item.status === "failed"
                          ? "bg-[var(--accent)]/12 text-[var(--accent)]"
                          : item.status === "waiting"
                            ? "bg-[var(--amber)]/15 text-[var(--amber)]"
                            : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    {(item.status === "running" || item.status === "queued") && (
                      <span className="generating-dot h-1.5 w-1.5 rounded-full bg-[var(--cyan)]" aria-hidden />
                    )}
                    {queueItemStatusText(item)}
                  </span>
                </div>
                {item.seamLabel && item.position > 1 && (
                  <p className="mt-0.5 text-xs text-[var(--dim)]">入接缝：{item.seamLabel}</p>
                )}
                {item.reason && (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{item.reason}</p>
                )}
              </li>
            ))}
          </ol>
          {activeQueue.status === "running" &&
            (confirmCancel ? (
              <div className="mt-3 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5">
                <p className="text-xs leading-relaxed text-[var(--amber)]">
                  确认取消队列？
                  {runningItem
                    ? `正在生成的第${runningItem.position}段「${runningItem.title}」没法真正取消，会生成完并保存为新版本；还没开始的 ${activeQueue.counts.queued} 段将取消、不再启动。`
                    : `还没开始的 ${activeQueue.counts.queued} 段将全部取消、不再启动。`}
                  已完成和已失败的段保持原样，之后可以重新排队。
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    aria-label="确认取消队列"
                    disabled={cancelQueue.isPending}
                    onClick={() => cancelQueue.mutate()}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-2.5 text-xs font-semibold text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {cancelQueue.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
                    确认取消队列
                  </button>
                  <button
                    type="button"
                    aria-label="继续队列"
                    disabled={cancelQueue.isPending}
                    onClick={() => setConfirmCancel(false)}
                    className="flex flex-1 items-center justify-center rounded-full border border-[var(--border)] px-3 py-2.5 text-xs font-semibold disabled:opacity-50"
                  >
                    继续队列
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                aria-label="取消队列"
                onClick={() => setConfirmCancel(true)}
                className="mt-3 flex w-full items-center justify-center gap-2 rounded-full border border-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--accent)]"
              >
                取消队列
              </button>
            ))}
        </>
      ) : (
        <>
          {view.issues.length > 0 && (
            <div
              role="alert"
              className="mt-2.5 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5"
            >
              <p className="text-xs leading-relaxed text-[var(--amber)]">
                这条链顺序不唯一：{view.issues.join("；")}。不会任选一条生成——选一条路径再排队，或先整理「接上一段」连线。
                {ambiguous ? "下面预览的是路径1，选定后才按所选路径排队。" : ""}
              </p>
              <div className="mt-2 space-y-1.5" role="group" aria-label="选择队列路径">
                {view.paths.map((path, i) => {
                  const key = pathKey(path);
                  const selected = chosenPath != null && pathKey(chosenPath) === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      aria-label={`选择队列路径${i + 1}：${path.map((n) => n.title || "未命名视频段").join("到")}`}
                      onClick={() => setSelectedPathKey(key)}
                      className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs leading-relaxed ${
                        selected
                          ? "bg-[var(--cyan)] font-semibold text-[#0b2226]"
                          : "border border-[var(--border)] bg-[var(--surface)]"
                      }`}
                    >
                      <span className="shrink-0 font-semibold">路径{i + 1}</span>
                      <span className="min-w-0 flex-1">
                        {path.map((n) => n.title || "未命名视频段").join(" → ")}
                      </span>
                      <span className="shrink-0">{path.length}段</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {latestQueue && (
            <div className="mt-2.5 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
              <p className="text-xs leading-relaxed text-[var(--dim)]" role="status">
                上次队列{latestQueue.status === "cancelled" ? "已取消" : "已结束"}
                {latestQueue.oneTake ? "（含一镜到底接缝）" : ""}
                {latestQueue.mode === "retry"
                  ? "（只重试失败段）"
                  : latestQueue.mode === "all"
                    ? "（全部重新生成）"
                    : ""}
                ：{queueSummaryText(latestQueue)}。
                {latestQueue.items
                  .filter((i) => i.status === "failed")
                  .map((i) => `第${i.position}段「${i.title}」失败：${i.reason}`)
                  .join("；")}
                {latestQueue.items
                  .filter((i) => i.status === "waiting")
                  .map((i) => `第${i.position}段「${i.title}」${i.reason}`)
                  .join("；")}
              </p>
              {latestQueue.counts.failed + latestQueue.counts.waiting > 0 && (
                <button
                  type="button"
                  aria-label={`只重试失败段（${latestQueue.counts.failed}段${latestQueue.counts.waiting > 0 ? `，含等待上一段${latestQueue.counts.waiting}段` : ""}）`}
                  disabled={retryFailed.isPending || ambiguous}
                  onClick={() => retryFailed.mutate()}
                  className="mt-2 flex w-full items-center justify-center gap-2 rounded-full border border-[var(--cyan)] px-4 py-2.5 text-sm font-semibold text-[var(--cyan)] disabled:opacity-50"
                >
                  {retryFailed.isPending ? <Loader2 size={15} className="animate-spin" /> : null}
                  只重试失败段（{latestQueue.counts.failed}段
                  {latestQueue.counts.waiting > 0
                    ? `，成功后带上等待的${latestQueue.counts.waiting}段`
                    : ""}
                  ）
                </button>
              )}
            </div>
          )}

          <p className="mt-3 rounded-xl border border-[var(--cyan)]/50 px-3 py-2.5 text-xs leading-relaxed text-[var(--dim)]">
            承接方式逐接缝定（在下面预检每段改）：一镜到底接缝等尾帧，智能切镜接缝直接排队；没有整链开关，混排正常。
          </p>

          <div className="mt-3 flex items-center gap-1 rounded-xl border border-[var(--border)] px-3 py-2.5">
            <label className="flex min-w-0 flex-1 items-center gap-2.5">
              <input
                type="checkbox"
                checked={includeCompleted}
                disabled={startQueue.isPending}
                onChange={(e) => setIncludeCompleted(e.target.checked)}
                aria-label="全部重新生成，包含已有结果段"
                className="h-4 w-4 shrink-0 accent-[var(--cyan)]"
              />
              <span className="text-xs leading-relaxed">
                <span className="font-semibold">全部重新生成</span>
                <span className="text-[var(--dim)]">（包含已有结果段）</span>
              </span>
            </label>
            <Hint label="全部重新生成">
              不勾选时已有结果段默认跳过。重新生成的结果进版本历史，不覆盖旧版，不满意可恢复。
            </Hint>
          </div>

          {ambiguous ? (
            <p className="mt-2.5 text-xs leading-relaxed text-[var(--dim)]" role="status">
              先在上面选一条路径，再看这条路径的预检并排队。
            </p>
          ) : preview.isPending ? (
            <p className="mt-2.5 flex items-center gap-1.5 text-xs text-[var(--dim)]" role="status">
              <Loader2 size={13} className="animate-spin" /> 正在整链预检…
            </p>
          ) : preview.isError ? (
            <div role="alert" className="mt-2.5 rounded-xl border border-[var(--accent)]/50 bg-[var(--accent)]/8 px-3 py-2.5">
              <p className="text-xs leading-relaxed text-[var(--accent)]">
                预检没完成：{preview.error instanceof Error ? preview.error.message : "再试一次"}
              </p>
              <button
                type="button"
                aria-label="重新预检"
                onClick={() => void preview.refetch()}
                className="mt-2 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold"
              >
                重新预检
              </button>
            </div>
          ) : preview.data ? (
            <>
              <p className="mt-2.5 text-xs leading-relaxed text-[var(--dim)]" role="status">
                预检：可排队 {preview.data.queueCount} 段 · 跳过 {preview.data.skipCount} 段
                （已有结果）· 预检未通过 {preview.data.blockedCount} 段（已排除，不会排到一半才弹窗）。
              </p>
              <ol className="mt-2 space-y-1.5" aria-label="整链排队预检列表">
                {preview.data.segments.map((segment) => (
                  <li key={segment.nodeId} className="rounded-xl border border-[var(--border)] p-2.5">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-label={`打开第${segment.position}段「${segment.title}」`}
                        onClick={() => onSelectNode(segment.nodeId)}
                        className="min-w-0 flex-1 truncate text-left text-sm font-semibold"
                        style={{ minHeight: 24 }}
                      >
                        第{segment.position}段 · {segment.title}
                        {segment.nodeId === node.id ? "（当前打开）" : ""}
                      </button>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          segment.disposition === "queue"
                            ? "bg-[var(--cyan)]/15 text-[var(--cyan)]"
                            : segment.disposition === "blocked"
                              ? "bg-[var(--amber)]/15 text-[var(--amber)]"
                              : "bg-[var(--surface-2)] text-[var(--dim)]"
                        }`}
                      >
                        {segment.disposition === "queue"
                          ? "将排队"
                          : segment.disposition === "blocked"
                            ? "预检未通过 · 已排除"
                            : "跳过"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--dim)]">
                      {segment.hasResult
                        ? `已有结果${segment.currentVersionNumber != null ? `（当前第${segment.currentVersionNumber}版）` : ""}`
                        : segment.nodeStatus === "failed"
                          ? "上次生成失败 · 无当前结果"
                          : "未生成"}
                    </p>
                    {segment.position > 1 && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        <span className="text-xs text-[var(--dim)]">入接缝：{segment.seamLabel}（{seamSourceLabel(segment.seamSource)}）</span>
                        <select
                          aria-label={`第${segment.position - 1}段到第${segment.position}段承接方式`}
                          value={segment.seamMode === "one-take" ? "one-take" : "shot-cut"}
                          disabled={setSeam.isPending || startQueue.isPending}
                          onChange={(e) => setSeam.mutate({ nodeId: segment.nodeId, mode: e.target.value as SeamChoice })}
                          className="ml-auto min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                        >
                          <option value="one-take">一镜到底 · 尾帧承接</option>
                          <option value="shot-cut">智能切镜</option>
                        </select>
                        {segment.seamMode === "shot-cut" && (
                          <select
                            aria-label={`第${segment.position - 1}段到第${segment.position}段切镜类型`}
                            value={segment.cutType ?? "hard"}
                            disabled={setSeam.isPending || startQueue.isPending}
                            onChange={(e) => setSeam.mutate({ nodeId: segment.nodeId, mode: "shot-cut", cutType: e.target.value as CutType })}
                            className="min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                          >
                            {CUT_TYPE_OPTIONS.map((option) => (
                              <option key={option.type} value={option.type}>{option.label}</option>
                            ))}
                          </select>
                        )}
                      </div>
                    )}
                    {segment.reasons.map((reason) => (
                      <p
                        key={reason}
                        className={`mt-1 text-xs leading-relaxed ${
                          segment.disposition === "blocked"
                            ? "font-medium text-[var(--amber)]"
                            : "text-[var(--dim)]"
                        }`}
                      >
                        {reason}
                      </p>
                    ))}
                    {segment.notes.map((note) => (
                      <p key={note} className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                        {note}
                      </p>
                    ))}
                    {segment.healthWarnings.length > 0 && (
                      <div
                        role="alert"
                        className="mt-1.5 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-2.5 py-2"
                      >
                        <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--amber)]">
                          <AlertTriangle size={13} className="shrink-0" />
                          提示词体检（{segment.healthWarnings.length} 条 · 本地检查，只提醒，不拦排队）
                        </p>
                        <ul className="mt-1 space-y-1">
                          {segment.healthWarnings.map((warning) => (
                            <li key={warning} className="text-xs leading-relaxed text-[var(--amber)]">
                              · {warning}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <GenerationPreviewSection
                      nodeId={segment.nodeId}
                      draft={segment.nodeId === node.id ? draft : undefined}
                      onNotice={onNotice}
                      variant="queue"
                      ariaContext={`第${segment.position}段「${segment.title}」`}
                    />
                  </li>
                ))}
              </ol>
            </>
          ) : null}

          <button
            type="button"
            aria-label={
              ambiguous
                ? "先选一条路径再整链排队生成"
                : preview.data
                  ? `开始整链排队生成（${preview.data.queueCount}段，按接缝承接）`
                  : "开始整链排队生成"
            }
            disabled={
              ambiguous ||
              !preview.data ||
              preview.data.queueCount === 0 ||
              startQueue.isPending
            }
            onClick={() => startQueue.mutate()}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[#0b2226] disabled:opacity-50"
          >
            {startQueue.isPending ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <ListVideo size={16} />
            )}
            {startQueue.isPending
              ? "正在建队列并启动第一段…"
              : ambiguous
                ? "先选一条路径再排队"
                : preview.data && preview.data.queueCount === 0
                  ? "没有可排队的段（见上面预检）"
                  : `开始整链排队生成${preview.data ? `（${preview.data.queueCount}段 · 按接缝承接）` : ""}`}
          </button>
        </>
      )}
    </div>
  );
}

function Inspector({
  node,
  genMode,
  onImageGenModeChange,
  inFlightMode,
  onGenInFlightChange,
  onDraftChange,
  autoFocusBody,
  onAutoFocusBodyDone,
  nodes,
  edges,
  generationQueues,
  referenceGroups,
  onOpenReferenceGroups,
  imageModelPresets,
  presetsLoaded,
  onOpenModelPresets,
  visionModelPresets,
  visionPresetsLoaded,
  selectedVisionPresetId,
  onSelectVisionPreset,
  onOpenVisionModelPresets,
  onClose,
  onNotice,
  onConnectStart,
  onDelete,
  onSelectNode,
}: {
  node: CanvasNode;
  genMode: ImageGenMode | null;
  onImageGenModeChange: (
    nodeId: number,
    mode: ImageGenMode | null,
    phase?: "starting" | "running",
  ) => void;
  inFlightMode: GenInFlightMode | null;
  onGenInFlightChange: (nodeId: number, mode: GenInFlightMode | null) => void;
  onDraftChange: (
    reg: { nodeId: number; get: () => NodeDraft; flush: () => Promise<void> } | null,
    nodeId: number,
  ) => void;
  autoFocusBody: boolean;
  onAutoFocusBodyDone: () => void;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  generationQueues: GenerationQueue[];
  referenceGroups: ReferenceGroup[];
  onOpenReferenceGroups: () => void;
  imageModelPresets: ImageModelPreset[];
  presetsLoaded: boolean;
  onOpenModelPresets: () => void;
  visionModelPresets: VisionModelPreset[];
  visionPresetsLoaded: boolean;
  selectedVisionPresetId: number | null;
  onSelectVisionPreset: (presetId: number | null) => void;
  onOpenVisionModelPresets: () => void;
  onClose: () => void;
  onNotice: NoticeFn;
  onConnectStart: () => void;
  onDelete: () => void;
  onSelectNode: (id: number) => void;
}) {
  const queryClient = useQueryClient();
  const openImageLightbox = useOpenImageLightbox();
  const invalidate = useCallback(() => queryClient.invalidateQueries(), [queryClient]);
  const [title, setTitle] = useState(node.title);
  const [body, setBody] = useState(node.body);
  const [meta, setMeta] = useState<Meta>(node.meta);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLVideoElement>(null);
  // Actual duration of the current result file (probed from the preview
  // element): shown next to the duration setting so a shorter-than-set
  // result reads as what it is, never as the setting.
  const [actualDuration, setActualDuration] = useState<{
    url: string;
    sec: number;
  } | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const seamMode = seamModeFor({ ...node, meta }, nodes, edges);
  const cutInfo = cutInfoFromNode({ ...node, meta });
  const prevSegmentNode = prevSegmentFor(node, nodes, edges);
  const nextSegmentNodeForSeam = nextSegmentFor(node, nodes, edges);
  const outgoingSeamMode = nextSegmentNodeForSeam
    ? seamModeFor(nextSegmentNodeForSeam, nodes, edges)
    : null;
  const tailFrameReady = nodes.some(
    (n) => n.meta.frameOf === node.id && n.meta.role === "尾帧",
  );
  // Server-side writes while this panel is open (generation error /
  // model text, seam or interval changes rewriting body+meta, queue
  // seam edits) must not be undone by autosave: adopt new server
  // title/body when the draft still equals the previous server value,
  // and always fold server-owned meta fields into the local copy,
  // keeping unsaved user edits elsewhere.
  const prevServerRef = useRef({ title: node.title, body: node.body, meta: node.meta });
  useEffect(() => {
    const prev = prevServerRef.current;
    if (prev.title === node.title && prev.body === node.body && JSON.stringify(prev.meta) === JSON.stringify(node.meta)) return;
    setTitle((t) => (t === prev.title ? node.title : t));
    setBody((b) => (b === prev.body ? node.body : b));
    setMeta((m) => {
      if (JSON.stringify(m) === JSON.stringify(prev.meta)) return node.meta;
      return {
        ...m,
        modelResponseText: node.meta.modelResponseText,
        error: node.meta.error,
        oneTake: node.meta.oneTake,
        seamMode: node.meta.seamMode,
        seamSource: node.meta.seamSource,
        seamReason: node.meta.seamReason,
        cutType: node.meta.cutType,
        cutLabel: node.meta.cutLabel,
        cutReason: node.meta.cutReason,
        cutDetail: node.meta.cutDetail,
        cutSource: node.meta.cutSource,
        internalCuts: node.meta.internalCuts,
        noCutIntervals: node.meta.noCutIntervals,
        splitScope: node.meta.splitScope,
        openingState: node.meta.openingState,
        endingState: node.meta.endingState,
      };
    });
    prevServerRef.current = { title: node.title, body: node.body, meta: node.meta };
  }, [node.title, node.body, node.meta]);
  const metaKey = (value: Meta) =>
    JSON.stringify(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  const dirty =
    title !== node.title || body !== node.body || metaKey(meta) !== metaKey(node.meta);

  const onError = (e: unknown) => onNotice(e instanceof Error ? e.message : "操作失败，再试一次");

  const save = useMutation({
    mutationFn: () => api.updateNode({ id: node.id, title, body, meta }),
    onSuccess: invalidate,
    onError,
  });
  // Edits save themselves shortly after typing stops; the button below is
  // only a status readout / manual flush.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!dirty) return;
    const timer = window.setTimeout(() => {
      if (!saveRef.current.isPending) saveRef.current.mutate();
    }, 900);
    return () => window.clearTimeout(timer);
  }, [dirty, title, body, meta]);
  // Switching nodes unmounts this panel and cancels the debounce above;
  // flush unsaved edits on the way out so text typed into a prompt node
  // is really saved before the user clicks the image node and generates
  // (otherwise the server still sees an empty prompt node and blocks).
  const latestEditRef = useRef({ dirty, title, body, meta });
  latestEditRef.current = { dirty, title, body, meta };
  useEffect(() => {
    const nodeId = node.id;
    return () => {
      const edit = latestEditRef.current;
      if (!edit.dirty) return;
      void api
        .updateNode({ id: nodeId, title: edit.title, body: edit.body, meta: edit.meta })
        .then(() => queryClient.invalidateQueries())
        .catch(() => undefined);
    };
    // Unmount only: node.id is fixed for this panel instance (keyed).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const flushDraft = async () => {
    const edit = latestEditRef.current;
    if (edit.dirty) {
      await api.updateNode({ id: node.id, title: edit.title, body: edit.body, meta: edit.meta });
    }
  };
  const saveThen = flushDraft;
  // Register the unsaved draft with App so this node's card buttons
  // validate and save exactly what the panel would (see App).
  useEffect(() => {
    onDraftChange(
      {
        nodeId: node.id,
        get: () => {
          const edit = latestEditRef.current;
          return { title: edit.title, body: edit.body, meta: edit.meta };
        },
        flush: flushDraft,
      },
      node.id,
    );
    return () => onDraftChange(null, node.id);
    // flushDraft reads latestEditRef, so the first registration stays fresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, onDraftChange]);
  // 「返回修改」 from a card-triggered split dialog lands here.
  useEffect(() => {
    if (!autoFocusBody) return;
    bodyRef.current?.scrollIntoView({ block: "center" });
    bodyRef.current?.focus();
    onAutoFocusBodyDone();
  }, [autoFocusBody, onAutoFocusBodyDone]);
  // Generation (guards, mutations, pending state, split dialogs) is the
  // shared useNodeGeneration logic the card buttons use too; the panel
  // passes its unsaved draft so warnings and labels stay live.
  const queueItem =
    generationQueues
      .filter((q) => q.status === "running" || q.status === "cancelling")
      .flatMap((q) => q.items)
      .find(
        (i) => i.nodeId === node.id && (i.status === "queued" || i.status === "running"),
      ) ?? null;
  const gen = useNodeGeneration({
    node,
    queueItem,
    nodes,
    edges,
    imageModelPresets,
    presetsLoaded,
    genMode,
    inFlightMode,
    onGenInFlightChange,
    onImageGenModeChange,
    onNotice,
    onOpenModelPresets,
    onSelectNode,
    resolveDraft: () => ({ title, body, meta }),
    flushDraft,
    draft: { title, body, meta },
    onReturnToEdit: () => {
      bodyRef.current?.scrollIntoView({ block: "center" });
      bodyRef.current?.focus();
    },
  });
  const {
    incoming,
    refCount,
    refWithMediaCount,
    linkedPrompts,
    linkedPromptsWithText,
    reversedPrompts,
    durationWarning,
    nextSegmentNode,
    selectedPresetId,
    selectedPreset,
    presetMissing,
    presetIncomplete,
    generating,
    textGenPending,
    imageGenPending,
    unknownGenPending,
    splitOverlongSegment,
    startSmartStoryboard,
    startOneTakeStoryboard,
    oneTakeState,
    planMode,
    nextSegment,
    planSmart,
  } = gen;
  const stitchedOutput = isStitchedOutput(node);
  // Links out of this node, for the panel's 断开连线 list (the mirror of
  // the incoming lists): disconnecting here is the same soft delete as
  // clicking the line itself.
  const outgoing = edges
    .filter((e) => e.fromId === node.id)
    .sort(compareEdges)
    .map((edge) => ({ edge, to: nodes.find((n) => n.id === edge.toId) }))
    .filter((r): r is { edge: CanvasEdge; to: CanvasNode } => !!r.to);
  const firstFrameRef = incoming.find(
    (r) =>
      (r.from.kind === "reference" || r.from.kind === "image") &&
      (r.from.meta.role === "首帧" ||
        r.from.meta.role === "尾帧" ||
        r.edge.label === "首帧" ||
        r.edge.label === "尾帧"),
  )?.from;
  // 一键按上一段当前版重新取尾帧 (also links a missing tail as 图1).
  const refreshTail = useMutation({
    mutationFn: async () => {
      await flushDraft();
      return api.refreshOneTakeTailFrame({ nodeId: node.id });
    },
    onSuccess: (r) => {
      invalidate();
      onNotice(r.message);
    },
    onError,
  });
  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 60 * 1024 * 1024) throw new Error("文件太大了，换一个 60MB 以内的");
      const { dataBase64, mimeType } = await fileToBase64(file);
      return api.uploadMedia({ nodeId: node.id, dataBase64, mimeType });
    },
    onSuccess: (r) => {
      invalidate();
      onNotice(
        r.versionNumber != null
          ? `已放到这个节点上${versionSavedText(r.versionNumber, r.versionCount)}`
          : "已放到这个节点上",
      );
    },
    onError,
  });
  const copyPrompt = useMutation({
    mutationFn: async () => {
      await saveThen();
      const { text } = await api.composePrompt({ nodeId: node.id });
      return copyText(text);
    },
    onSuccess: (ok) => {
      invalidate();
      onNotice(
        !ok
          ? "复制没成功，长按文本手动复制"
          : durationWarning
            ? `完整提示词已复制。注意：${durationWarning.reasons.join("；")}，超过单段约30秒，建议先拆段再生成`
            : "完整提示词已复制，粘贴到对话里就能生成",
      );
    },
    onError,
  });
  const duplicate = useMutation({
    mutationFn: async () => {
      const created = await api.createNode({
        canvasId: node.canvasId,
        kind: node.kind,
        title: `${node.title} 副本`.slice(0, 200),
        body: node.body,
        x: node.x + 48,
        y: node.y + 48,
        w: node.w,
        h: node.h,
        // A duplicate never inherits a 拼接成片 identity (server strips
        // it too); only the node an export wrote may claim a chain.
        meta: {
          ...node.meta,
          isStitchedOutput: undefined,
          stitchChainKey: undefined,
          stitchedFrom: undefined,
          stitchWidth: undefined,
          stitchHeight: undefined,
          stitchFps: undefined,
          stitchFileName: undefined,
        },
      });
      // A copied 人物档案 keeps its hung reference pictures (same order
      // and roles) but not its outgoing links, so the same target is
      // never fed the profile twice by accident.
      if (node.kind === "character") {
        const hung = incomingFor(node.id, nodes, edges).filter(
          (r) => r.from.kind === "reference" || r.from.kind === "image",
        );
        for (const r of hung) {
          await api.createEdge({
            fromId: r.from.id,
            toId: created.id,
            label: r.edge.label,
          });
        }
      }
      return created;
    },
    onSuccess: (r) => {
      invalidate();
      onSelectNode(r.id);
      onNotice(
        node.kind === "character"
          ? "已复制人物档案（挂着的参考图一并带上，还没连到任何节点）"
          : "已复制节点（不带生成结果）",
      );
    },
    onError,
  });

  const setMetaField = (patch: Partial<Meta>) => setMeta((m) => ({ ...m, ...patch }));
  const setSeam = useMutation({
    mutationFn: async (args: { nodeId: number; mode: SeamChoice; cutType?: CutType }) => {
      await flushDraft();
      return api.setSegmentSeam(args);
    },
    onSuccess: (r) => { invalidate(); onNotice(r.message); },
    onError,
  });
  const [intervalStart, setIntervalStart] = useState("");
  const [intervalEnd, setIntervalEnd] = useState("");
  const [intervalError, setIntervalError] = useState<string | null>(null);
  const setIntervals = useMutation({
    mutationFn: async (intervals: NoCutInterval[]) => {
      await flushDraft();
      return api.setNoCutIntervals({ nodeId: node.id, intervals });
    },
    onSuccess: (r) => { invalidate(); onNotice(r.message); setIntervalStart(""); setIntervalEnd(""); setIntervalError(null); },
    onError,
  });
  const setScaleAnchor = useMutation({
    mutationFn: async (args: {
      cutIndex: number;
      subject: string;
      maxWidthPct: number | null;
    }) => {
      await flushDraft();
      return api.setInternalCutScaleAnchor({ nodeId: node.id, ...args });
    },
    onSuccess: (r) => { invalidate(); onNotice(r.message); },
    onError,
  });
  // The brief is already split by hand (or the mention is historical):
  // scope this segment to the first 30 seconds so it stops reminding and
  // generation only plays that slice.
  const scopeToFirstSegment = () => {
    setMetaField({ durationSec: SEGMENT_LIMIT_SEC, splitScope: "完整原稿的0-30秒" });
    onNotice("已标记：本段只演完整原稿的前30秒，不再提醒拆段");
  };

  return (
    <section
      aria-label={`${KIND_LABEL[node.kind]}节点设置`}
      className="absolute z-40 flex max-h-full flex-col border-[var(--border)] bg-[var(--surface)] shadow-2xl max-md:inset-x-0 max-md:bottom-0 max-md:max-h-[72%] max-md:rounded-t-3xl max-md:border-t md:bottom-0 md:right-0 md:top-0 md:w-[360px] md:border-l"
    >
      <div className="flex items-center gap-2 px-5 pb-2 pt-4">
        <span
          className="h-2 w-2 rounded-full"
          style={{ background: KIND_COLOR[node.kind] }}
          aria-hidden
        />
        <span className="text-xs font-medium tracking-wide text-[var(--dim)]">
          {stitchedOutput ? "拼接成片" : KIND_LABEL[node.kind]}
          {queueItem
            ? queueItem.status === "running"
              ? ` · 队列生成中（第${queueItem.position}段）`
              : ` · 排队中（第${queueItem.position}段）`
            : (node.status === "generating" || genMode != null) &&
              (genMode === "text"
                ? " · 文生图生成中"
                : genMode === "image"
                  ? " · 图生图生成中"
                  : " · 生成中")}
          {node.status === "failed" && genMode == null && !queueItem && " · 生成失败"}
        </span>
        <button
          type="button"
          aria-label="关闭节点设置"
          className="ml-auto flex h-9 w-9 items-center justify-center rounded-full hover:bg-[var(--surface-2)]"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
        <label className="block text-xs font-medium text-[var(--dim)]" htmlFor="node-title">
          {node.kind === "character" ? "档案名" : "标题"}
        </label>
        <input
          id="node-title"
          {...FIELDS.updateNode.title}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="font-display mt-1.5 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-base outline-none focus:border-[var(--accent)]"
        />

        {(node.kind === "image" || node.kind === "reference") &&
          node.mediaUrl &&
          node.contentType?.startsWith("image/") && (
            <button
              type="button"
              aria-label={`放大查看「${node.title || KIND_LABEL[node.kind]}」图片`}
              title="点图片放大查看"
              onClick={() => {
                const src = node.mediaUrl;
                if (src)
                  openImageLightbox({
                    src,
                    title: node.title || KIND_LABEL[node.kind],
                  });
              }}
              className="relative mt-4 block w-full cursor-zoom-in overflow-hidden rounded-xl bg-[var(--surface-2)]"
            >
              <img
                src={node.mediaUrl}
                alt={node.title || KIND_LABEL[node.kind]}
                className="max-h-64 w-full object-contain"
                draggable={false}
              />
              <span
                aria-hidden
                className="pointer-events-none absolute bottom-1.5 right-1.5 flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white"
              >
                <Maximize size={11} /> 放大
              </span>
            </button>
          )}

        {node.kind === "video" && node.mediaUrl && node.contentType?.startsWith("video/") && (
          <div className="mt-4">
            <div className="overflow-hidden rounded-xl bg-black/85">
              <BufferedVideo
                key={node.mediaUrl}
                src={node.mediaUrl}
                priority="high"
                title={node.title || "视频段"}
                controls
                videoRef={previewRef}
                wrapperClassName="min-h-[160px] w-full"
                className="max-h-56 w-full object-contain"
                ariaLabel={`${node.title} 预览`}
                onLoadedMetadata={(e) => {
                  const sec = e.currentTarget.duration;
                  if (node.mediaUrl && Number.isFinite(sec) && sec > 0) {
                    setActualDuration({ url: node.mediaUrl, sec });
                  }
                }}
              />
            </div>
            <div className="mt-2">
              <FrameButtons
                node={node}
                variant="panel"
                getCurrentTime={() => previewRef.current?.currentTime ?? 0}
                onNotice={onNotice}
                onExtracted={(id) => onSelectNode(id)}
              />
            </div>
            {actualDuration?.url === node.mediaUrl && (
              <p className="mt-2 px-1 text-xs leading-relaxed text-[var(--dim)]">
                当前版实际时长约
                {formatSec(Math.round(actualDuration.sec * 10) / 10)}秒
                {!stitchedOutput &&
                Math.abs(actualDuration.sec - (meta.durationSec ?? 10)) > 1.5
                  ? `，与设定约${formatSec(meta.durationSec ?? 10)}秒不一致——生成服务实际返回的就是这个长度，节点按实际时长显示，不冒充设定时长`
                  : ""}
                。
              </p>
            )}
            <p className="mt-2 flex items-center gap-0.5 px-1 text-xs text-[var(--dim)]">
              播放和取帧用当前版
              {node.versionCount > 1 && node.currentVersionNumber != null
                ? `（第${node.currentVersionNumber}版）`
                : ""}
              <Hint label="取帧">
                {stitchedOutput
                  ? "取出的帧会变成参考图节点放在成片右边，可以连到新的图片或视频段上用。"
                  : "取出的帧会变成参考图节点放在视频右边。拖进度条到想要的位置再点「取当前帧」；尾帧会自动连到下一段作首帧；出接缝是一镜到底时它作图1尾帧承接，智能切镜时只作锚点不锁首帧。接缝方式在详情的接缝区逐个改。"}
              </Hint>
            </p>
          </div>
        )}

        {(node.kind === "image" || node.kind === "video" || node.versionCount > 0) && (
          <VersionHistorySection
            node={node}
            generating={generating}
            onNotice={onNotice}
            onSelectNode={onSelectNode}
            flushDraft={flushDraft}
          />
        )}

        {(node.kind === "image" || node.kind === "video") && (
          <ConsistencyCheckSection
            node={node}
            nodes={nodes}
            edges={edges}
            onNotice={onNotice}
            visionModelPresets={visionModelPresets}
            visionPresetsLoaded={visionPresetsLoaded}
            selectedVisionPresetId={selectedVisionPresetId}
            onSelectVisionPreset={onSelectVisionPreset}
            onOpenVisionModelPresets={onOpenVisionModelPresets}
          />
        )}

        {node.kind === "video" && (
          <StitchExportSection
            node={node}
            nodes={nodes}
            edges={edges}
            onSelectNode={onSelectNode}
            onNotice={onNotice}
          />
        )}

        {node.kind === "video" && !stitchedOutput && (
          <GenerationQueueSection
            node={node}
            nodes={nodes}
            edges={edges}
            queues={generationQueues}
            onSelectNode={onSelectNode}
            onNotice={onNotice}
            flushDraft={flushDraft}
            draft={{ title, body, meta }}
          />
        )}

        {node.kind === "reference" && (
          <Field
            label="这张图只锁什么"
            hint="生成时只按选的职责带这张图：锁脸只锁脸、锁服装只锁服装、锁背景只锁背景，首帧/尾帧用作视频段的开头画面，自由参考不特别限定。"
          >
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="锁定职责">
              {ROLE_OPTIONS.map((role) => (
                <button
                  key={role}
                  type="button"
                  aria-pressed={meta.role === role}
                  onClick={() => setMetaField({ role })}
                  className={`rounded-full px-3 py-1.5 text-sm ${
                    meta.role === role
                      ? "bg-[var(--amber)] font-semibold text-[#241a08]"
                      : "border border-[var(--border)] text-[var(--dim)]"
                  }`}
                >
                  {role}
                </button>
              ))}
            </div>
          </Field>
        )}

        {node.kind === "image" && (
          <Field
            label="生图模型"
            hint={
              selectedPresetId == null
                ? "现在走自带模型，和以前一样。想用自己的接口，先在「管理预设」里录入配置，再在这里选它；选择只影响这个图片节点，并会保存。"
                : selectedPreset && !presetMissing && !presetIncomplete
                  ? `这个节点的文生图、图生图都会调用预设「${selectedPreset.name}」${selectedPreset.model ? `（${selectedPreset.model}）` : ""}，由服务端带 Key 请求你录入的接口；视频节点不受影响，仍用自带模型。选择只影响这个节点，并会保存。`
                  : "不选预设走自带模型；选了预设，这个节点的文生图、图生图都调用它，视频节点不受影响。选择只影响这个节点，并会保存。"
            }
          >
            <div className="flex gap-2">
              <select
                aria-label="生图模型"
                value={selectedPresetId != null ? String(selectedPresetId) : ""}
                onChange={(e) =>
                  setMetaField({
                    imageModelPresetId: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
                className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--accent)]"
              >
                <option value="">自带模型（默认）</option>
                {presetMissing && (
                  <option value={String(selectedPresetId)}>已删除的预设（请重新选择）</option>
                )}
                {imageModelPresets.map((preset) => (
                  <option key={preset.id} value={String(preset.id)}>
                    {preset.name}
                    {preset.model ? ` · ${preset.model}` : ""}
                    {preset.complete ? "" : "（未填完整）"}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={onOpenModelPresets}
                className="flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border)] px-3 py-2.5 text-sm font-medium hover:bg-[var(--surface-2)]"
              >
                <Cpu size={15} className="text-[var(--accent)]" />
                管理预设
              </button>
            </div>
            {presetMissing ? (
              <p className="mt-1.5 px-1 text-xs leading-relaxed text-[var(--accent)]">
                这个节点选的预设已被删除，生成前请重新选择自带模型或其它预设。
              </p>
            ) : presetIncomplete && selectedPreset ? (
              <div className="mt-2 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3 py-2.5">
                <p className="text-xs leading-relaxed text-[var(--amber)]">
                  预设「{selectedPreset.name}」还没填完整（缺
                  {selectedPreset.missingFields.join("、")}），补齐前不能用它生成，
                  也不会改用自带模型冒充。
                </p>
                <button
                  type="button"
                  onClick={onOpenModelPresets}
                  className="mt-2 rounded-full bg-[var(--amber)] px-3.5 py-1.5 text-xs font-semibold text-[#241a08]"
                >
                  去补配置
                </button>
              </div>
            ) : null}
          </Field>
        )}

        {node.kind === "image" && (
          <Field label="画幅">
            <div className="flex gap-1.5" role="group" aria-label="图片画幅">
              {(
                [
                  ["landscape", "横图"],
                  ["portrait", "竖图"],
                  ["square", "方图"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={(meta.orientation ?? "landscape") === value}
                  onClick={() => setMetaField({ orientation: value })}
                  className={`rounded-full px-3 py-1.5 text-sm ${
                    (meta.orientation ?? "landscape") === value
                      ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                      : "border border-[var(--border)] text-[var(--dim)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </Field>
        )}

        {node.kind === "video" && !stitchedOutput && (
          <Field label="时长（秒，每段最长约30秒）">
            <input
              aria-label="视频段时长秒数"
              type="number"
              min={1}
              max={SEGMENT_LIMIT_SEC}
              value={meta.durationSec ?? 10}
              onChange={(e) =>
                setMetaField({
                  durationSec: Math.max(
                    1,
                    Math.min(SEGMENT_LIMIT_SEC, Number(e.target.value) || 10),
                  ),
                })
              }
              className={`w-24 rounded-xl border bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--cyan)] ${
                (meta.durationSec ?? 10) > SEGMENT_LIMIT_SEC
                  ? "border-[var(--amber)]"
                  : "border-[var(--border)]"
              }`}
            />
          </Field>
        )}
        {stitchedOutput && (
          <Field label="成片时长">
            <p className="rounded-xl bg-[var(--surface-2)] px-3 py-2.5 text-sm">
              {meta.durationSec ? formatClockSec(meta.durationSec) : "—"}
              {meta.stitchWidth && meta.stitchHeight
                ? ` · ${meta.stitchWidth}×${meta.stitchHeight}`
                : ""}
              {meta.stitchFps ? ` · ${meta.stitchFps}fps` : ""} · H.264/AAC
            </p>
          </Field>
        )}

        {node.kind === "video" && durationWarning && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3.5 py-3"
          >
            <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--amber)]">
              <AlertTriangle size={15} className="shrink-0" />
              超过30秒，建议拆段
              <Hint label="拆段方式">
                一个视频节点一次最长生成约30秒。智能分镜/一镜到底两个入口只是默认倾向：产出逐接缝承接方式（一镜到底尾帧承接或智能切镜带类型），模型按原稿判断、原稿写明优先，预览逐接缝可改；每段列段内切镜（带景别占比锚点，预览可改可清、生成时注入切后第一帧）与无切镜区间，区间内混切镜警告不注入。先预览确认才建节点。一键拆段是机械拆法，新接缝默认智能切镜·普通镜头切换，不生成段内清单。
              </Hint>
            </p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
              检测到{durationWarning.reasons.join("；")}。一次最长生成约30秒，
              硬生成容易把动作压赶，或截掉后半段。
            </p>
            {nextSegmentNode ? (
              <>
                <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                  已经有下一段「{nextSegmentNode.title || "下一段"}」，
                  检查一下后半段是不是写在那里；本段只演前30秒的话，点下面标记后就不再提醒。
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <SmartStoryboardButton
                    pending={planSmart.isPending && planMode === "smart"}
                    disabled={
                      generating ||
                      nextSegment.isPending ||
                      (planSmart.isPending && planMode !== "smart")
                    }
                    onClick={() => startSmartStoryboard("smart")}
                  />
                  <OneTakeButton
                    pending={planSmart.isPending && planMode === "one-take"}
                    disabled={
                      generating ||
                      nextSegment.isPending ||
                      (planSmart.isPending && planMode !== "one-take")
                    }
                    onClick={startOneTakeStoryboard}
                  />
                  <button
                    type="button"
                    disabled={planSmart.isPending}
                    onClick={() => onSelectNode(nextSegmentNode.id)}
                    className="flex items-center gap-1.5 rounded-full bg-[var(--amber)] px-3.5 py-2 text-xs font-semibold text-[#241a08] disabled:opacity-60"
                  >
                    <Scissors size={13} /> 去下一段检查拆分
                  </button>
                  <button
                    type="button"
                    disabled={planSmart.isPending}
                    onClick={scopeToFirstSegment}
                    className="rounded-full border border-[var(--amber)] px-3.5 py-2 text-xs font-semibold text-[var(--amber)] disabled:opacity-60"
                  >
                    本段只演前30秒，不再提醒
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <SmartStoryboardButton
                    pending={planSmart.isPending && planMode === "smart"}
                    disabled={
                      generating ||
                      nextSegment.isPending ||
                      (planSmart.isPending && planMode !== "smart")
                    }
                    onClick={() => startSmartStoryboard("smart")}
                  />
                  <OneTakeButton
                    pending={planSmart.isPending && planMode === "one-take"}
                    disabled={
                      generating ||
                      nextSegment.isPending ||
                      (planSmart.isPending && planMode !== "one-take")
                    }
                    onClick={startOneTakeStoryboard}
                  />
                  <button
                    type="button"
                    disabled={generating || nextSegment.isPending || planSmart.isPending}
                    onClick={splitOverlongSegment}
                    className="flex items-center gap-1.5 rounded-full bg-[var(--amber)] px-3.5 py-2 text-xs font-semibold text-[#241a08] disabled:opacity-60"
                  >
                    {nextSegment.isPending ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Scissors size={13} />
                    )}
                    一键拆段：新建下一段
                  </button>
                  <button
                    type="button"
                    disabled={planSmart.isPending}
                    onClick={scopeToFirstSegment}
                    className="rounded-full border border-[var(--amber)] px-3.5 py-2 text-xs font-semibold text-[var(--amber)] disabled:opacity-60"
                  >
                    本段只演前30秒，不再提醒
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {node.kind === "video" && meta.splitScope && !durationWarning && (
          <div className="mt-4 rounded-xl border border-[var(--cyan)]/50 bg-[var(--cyan)]/8 px-3.5 py-3">
            <p className="flex items-center gap-0.5 text-sm font-semibold text-[var(--cyan)]">
              拆段范围：本段只生成{meta.splitScope}
              <Hint label="拆段范围">
                {meta.splitScope.startsWith("一镜到底") || meta.splitScope.startsWith("智能分镜")
                    ? "这一段的提示词已独立改写，不连原提示词节点，生成时只演本段，不会再拼入完整原稿。"
                    : "完整原稿保留作上下文，生成时只演这一段的范围，不会把后面的动作提前或压缩进来。"}
              </Hint>
            </p>
            <button
              type="button"
              onClick={() => setMetaField({ splitScope: undefined })}
              className="mt-2 rounded-full border border-[var(--cyan)] px-3.5 py-1.5 text-xs font-semibold text-[var(--cyan)]"
            >
              取消拆段范围标记
            </button>
          </div>
        )}

        {node.kind === "video" && !stitchedOutput && (prevSegmentNode || nextSegmentNodeForSeam) && (
          <div className="mt-4 rounded-xl border border-[var(--cyan)]/50 bg-[var(--cyan)]/8 px-3.5 py-3">
            <p className="flex items-center gap-1.5 text-sm font-semibold text-[var(--cyan)]">
              <Film size={15} className="shrink-0" />
              接缝承接方式（逐接缝）
              <Hint label="接缝承接方式">
                每个接缝单独定：一镜到底尾帧承接（后段等上一段尾帧连图1、不切镜，上一段失败则等待）或智能切镜（带切镜类型，不依赖尾帧、队列直接排队，失败不阻塞）。混排正常，如第一段后10秒一镜到底接第二段、第二段智能切镜到第三段。改这里会同步前后两段提示词与无切镜区间。
              </Hint>
            </p>
            {prevSegmentNode ? (
              <div className="mt-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold">入接缝（{prevSegmentNode.title || "上一段"} → 本段）</span>
                  <span className="rounded-full bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                    {seamLabelForMeta(meta, seamMode)} · {seamSourceLabel(meta.seamSource)}
                  </span>
                  <select
                    aria-label="入接缝承接方式"
                    value={seamMode === "one-take" ? "one-take" : "shot-cut"}
                    disabled={setSeam.isPending || generating}
                    onChange={(e) => setSeam.mutate({ nodeId: node.id, mode: e.target.value as SeamChoice })}
                    className="ml-auto min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                  >
                    <option value="one-take">一镜到底 · 尾帧承接</option>
                    <option value="shot-cut">智能切镜</option>
                  </select>
                  {seamMode === "shot-cut" && (
                    <select
                      aria-label="入接缝切镜类型"
                      value={cutInfo.type}
                      disabled={setSeam.isPending || generating}
                      onChange={(e) => setSeam.mutate({ nodeId: node.id, mode: "shot-cut", cutType: e.target.value as CutType })}
                      className="min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                    >
                      {CUT_TYPE_OPTIONS.map((option) => (
                        <option key={option.type} value={option.type}>
                          {option.type === "hard" && cutInfo.source === "brief" ? "硬切（按原稿）" : option.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                {meta.seamReason && <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{meta.seamReason}</p>}
                {seamMode === "shot-cut" && (cutInfo.reason || cutInfo.detail) && (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    {cutInfo.reason}{cutInfo.detail ? ` 落点：${cutInfo.detail}。` : ""}
                  </p>
                )}
                {seamMode === "first-frame" && (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                    当前是首帧锁定{firstFrameRef ? `（「${firstFrameRef.title || "首帧"}」）` : ""}：在上面改成一镜到底或智能切镜后按新方式走。
                  </p>
                )}
                {seamMode === "one-take" && oneTakeState && (
                  <div className="mt-2">
                    <p className={`text-xs font-medium leading-relaxed ${oneTakeState.stale || (oneTakeState.waiting && !oneTakeState.prevHasResult) ? "text-[var(--amber)]" : "text-[var(--dim)]"}`}>
                      {oneTakeState.stale
                        ? `尾帧取自上一段第${oneTakeState.tailVersionNumber}版，上一段当前第${oneTakeState.prevVersionNumber}版，已不一致。一键按当前版重新取尾帧替换。`
                        : oneTakeState.waiting
                          ? oneTakeState.prevHasResult
                            ? `等待上一段尾帧：上一段已有结果，生成时自动取尾帧连图1再启动。`
                            : `等待上一段：上一段还没有结果，没有尾帧可取。先生成上一段，或整链排队（队列按接缝自动承接）。这一段不会按智能切镜偷偷生成。`
                          : `图1是上一段${oneTakeState.tailVersionNumber != null ? `第${oneTakeState.tailVersionNumber}版` : "当前版"}尾帧，第一帧与该图完全一致，不切镜。`}
                    </p>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      {oneTakeState.stale && (
                        <button type="button" disabled={refreshTail.isPending || generating} onClick={() => refreshTail.mutate()} className="rounded-full bg-[var(--amber)] px-3.5 py-1.5 text-xs font-semibold text-[#241a08] disabled:opacity-60">一键按当前版重新取尾帧</button>
                      )}
                      {oneTakeState.waiting && oneTakeState.prevHasResult && (
                        <>
                          <button type="button" disabled={generating} onClick={gen.startVideo} className="rounded-full bg-[var(--cyan)] px-3.5 py-1.5 text-xs font-semibold text-[#0b2226] disabled:opacity-60">取上一段尾帧并生成</button>
                          <button type="button" disabled={refreshTail.isPending || generating} onClick={() => refreshTail.mutate()} className="rounded-full border border-[var(--cyan)] px-3.5 py-1.5 text-xs font-semibold text-[var(--cyan)] disabled:opacity-60">只取尾帧连入（先不生成）</button>
                        </>
                      )}
                      {oneTakeState.waiting && !oneTakeState.prevHasResult && (
                        <button type="button" onClick={() => onSelectNode(oneTakeState.prev.id)} className="rounded-full border border-[var(--amber)] px-3.5 py-1.5 text-xs font-semibold text-[var(--amber)]">去上一段生成</button>
                      )}
                      {!oneTakeState.waiting && !oneTakeState.stale && oneTakeState.tail && (
                        <button type="button" onClick={() => oneTakeState.tail && onSelectNode(oneTakeState.tail.id)} className="rounded-full border border-[var(--cyan)] px-3.5 py-1.5 text-xs font-semibold text-[var(--cyan)]">查看尾帧参考图</button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">本段是首段开场，没有入接缝。</p>
            )}
            {nextSegmentNodeForSeam && (
              <div className="mt-3 border-t border-[var(--border)] pt-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold">出接缝（本段 → {nextSegmentNodeForSeam.title || "下一段"}）</span>
                  <span className="rounded-full bg-[var(--surface)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                    {seamLabelForMeta(nextSegmentNodeForSeam.meta, outgoingSeamMode)} · {seamSourceLabel(nextSegmentNodeForSeam.meta.seamSource)}
                  </span>
                  <select
                    aria-label="出接缝承接方式"
                    value={outgoingSeamMode === "one-take" ? "one-take" : "shot-cut"}
                    disabled={setSeam.isPending}
                    onChange={(e) => setSeam.mutate({ nodeId: nextSegmentNodeForSeam.id, mode: e.target.value as SeamChoice })}
                    className="ml-auto min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                  >
                    <option value="one-take">一镜到底 · 尾帧承接</option>
                    <option value="shot-cut">智能切镜</option>
                  </select>
                  {outgoingSeamMode === "shot-cut" && (
                    <select
                      aria-label="出接缝切镜类型"
                      value={cutInfoFromNode(nextSegmentNodeForSeam).type}
                      disabled={setSeam.isPending}
                      onChange={(e) => setSeam.mutate({ nodeId: nextSegmentNodeForSeam.id, mode: "shot-cut", cutType: e.target.value as CutType })}
                      className="min-w-0 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold outline-none focus:border-[var(--cyan)] disabled:opacity-60"
                    >
                      {CUT_TYPE_OPTIONS.map((option) => (
                        <option key={option.type} value={option.type}>{option.label}</option>
                      ))}
                    </select>
                  )}
                </div>
                {nextSegmentNodeForSeam.meta.seamReason && (
                  <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{nextSegmentNodeForSeam.meta.seamReason}</p>
                )}
              </div>
            )}
          </div>
        )}

        {node.kind === "video" && !isStitchedOutput(node) && (
          <div
            className={`mt-4 rounded-xl border px-3.5 py-3 ${
              violatingInternalCuts(meta.internalCuts ?? [], normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10)).length > 0 || (isLegacyWholeOneTake(meta) && (meta.internalCuts?.length ?? 0) > 0)
                ? "border-[var(--amber)]/60 bg-[var(--amber)]/10"
                : "border-[var(--border)] bg-[var(--surface-2)]"
            }`}
          >
            <p className="flex items-center gap-0.5 text-sm font-semibold">
              段内切镜：
              {meta.internalCuts === undefined && !(meta.noCutIntervals?.length)
                ? "未记录"
                : internalCutsSummary(meta.internalCuts ?? [], normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10))}
              <Hint label="段内切镜">
                拆段时逐段列出的段内切镜清单与无切镜区间：区间外多次切镜正常，区间内不切镜（一镜到底区间，如20秒段10–20秒）。区间内混入切镜会警告且不注入；原稿写明的按原稿，动作衔接不自动选。每处切镜可带景别占比锚点（切后第一帧主体宽度上限，如远处凉亭≤12.5%），下面可改可清，清空不注入。清单、锚点与区间写进提示词（复制、预览、生成都带上）。旧节点/机械拆段无清单显示未记录，可在下面手动标无切镜区间。
              </Hint>
            </p>
            {meta.internalCuts === undefined && !(meta.noCutIntervals?.length) ? (
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                这一段没有段内切镜清单（旧节点或机械拆段）；段内切镜全靠提示词节拍描写。重新拆段会生成清单，也可在下面手动标无切镜区间。
              </p>
            ) : (meta.internalCuts?.length ?? 0) > 0 ? (
              <>
                <ul className="mt-1.5 space-y-2 text-xs leading-relaxed text-[var(--dim)]">
                  {(meta.internalCuts ?? []).map((cut, j) => (
                    <li key={`${cut.atSec}-${j}`}>
                      约{formatSec(cut.atSec)}秒 · {cut.beatLabel} · {cut.label}
                      {cut.source === "brief"
                        ? "（按原稿）"
                        : cut.source === "user"
                          ? "（预览中改定）"
                          : "（模型按节拍提出）"}
                      {cut.detail ? ` · 落点：${cut.detail}` : ""}
                      {scaleAnchorLabel(cut)
                        ? ` · 景别锚点${scaleAnchorLabel(cut)}（${scaleAnchorSourceLabel(cut.scaleSource)}）`
                        : " · 无景别锚点"}
                      {intervalContainingCut(cut, normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10)) ? " · 在无切镜区间内，不注入" : ""}
                      <ScaleAnchorFields
                        key={`${cut.scaleSubject ?? ""}-${cut.scaleMaxWidthPct ?? ""}-${cut.scaleSource ?? ""}`}
                        cut={cut}
                        ariaPrefix={`段内第${j + 1}次切镜`}
                        disabled={setScaleAnchor.isPending || generating}
                        onCommit={(subject, maxWidthPct) =>
                          setScaleAnchor.mutate({
                            cutIndex: j,
                            subject,
                            maxWidthPct,
                          })
                        }
                      />
                    </li>
                  ))}
                </ul>
                {isLegacyWholeOneTake(meta) && (
                  <p className="mt-1.5 text-xs font-medium leading-relaxed text-[var(--amber)]">
                    旧整段一镜到底标记：段内切镜清单只留痕、约束不注入。把入/出接缝改成逐接缝承接并标无切镜区间后，区间外切镜可正常注入。
                  </p>
                )}
                {violatingInternalCuts(meta.internalCuts ?? [], normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10)).length > 0 && (
                  <p className="mt-1.5 text-xs font-medium leading-relaxed text-[var(--amber)]">
                    有切镜落在无切镜区间内：体检会警告，这几次不注入。把切镜移到区间外，或缩短/删除区间。
                  </p>
                )}
                {internalCutsTooDense(
                  Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC),
                  effectiveInternalCuts(meta.internalCuts ?? [], normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10)).length,
                ) && (
                  <p className="mt-1.5 text-xs font-medium leading-relaxed text-[var(--amber)]">
                    段内切镜太密：约
                    {formatSec(Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC))}
                    秒里平均每镜约
                    {(
                      Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC) /
                      (effectiveInternalCuts(meta.internalCuts ?? [], normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10)).length + 1)
                    ).toFixed(1)}
                    秒（不足约2.5秒），动作和台词容易被挤占，模型可能漏切或合并，建议考虑拆段或减少段内切镜。
                  </p>
                )}
              </>
            ) : null}
            <div className="mt-3 border-t border-[var(--border)] pt-2.5">
              <p className="text-xs font-semibold">无切镜区间（一镜到底区间）</p>
              {normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10).length === 0 ? (
                <p className="mt-1 text-xs text-[var(--dim)]">还没标。例：20秒段前10秒多次切镜、后10秒一镜到底接下一段，就标 10–20秒。</p>
              ) : (
                <ul className="mt-1.5 space-y-1.5">
                  {normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10).map((interval, i) => (
                    <li key={`${interval.startSec}-${interval.endSec}-${i}`} className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="rounded-full bg-[var(--cyan)]/12 px-2 py-0.5 font-medium text-[var(--cyan)]">{noCutIntervalLabel(interval)}</span>
                      <span className="text-[var(--dim)]">{seamSourceLabel(interval.source)}{interval.reason ? ` · ${interval.reason}` : ""}</span>
                      <button
                        type="button"
                        aria-label={`删除无切镜区间${noCutIntervalLabel(interval)}`}
                        disabled={setIntervals.isPending || generating}
                        onClick={() => setIntervals.mutate(normalizeNoCutIntervals(meta.noCutIntervals ?? [], meta.durationSec ?? 10).filter((_, j) => j !== i))}
                        className="ml-auto rounded-full border border-[var(--border)] px-2.5 py-1 font-semibold text-[var(--dim)] disabled:opacity-60"
                      >
                        删除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  起
                  <input aria-label="无切镜区间起始秒" inputMode="decimal" value={intervalStart} onChange={(e) => setIntervalStart(e.target.value)} placeholder="10" className="w-16 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs outline-none focus:border-[var(--cyan)]" />
                  秒
                </label>
                <label className="flex items-center gap-1 text-xs text-[var(--dim)]">
                  止
                  <input aria-label="无切镜区间结束秒" inputMode="decimal" value={intervalEnd} onChange={(e) => setIntervalEnd(e.target.value)} placeholder={String(Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC))} className="w-16 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-xs outline-none focus:border-[var(--cyan)]" />
                  秒
                </label>
                <button
                  type="button"
                  aria-label="添加无切镜区间"
                  disabled={setIntervals.isPending || generating}
                  onClick={() => {
                    const start = Number(intervalStart);
                    const end = Number(intervalEnd);
                    const duration = Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC);
                    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration || end <= start) {
                      setIntervalError(`区间要满足 0 ≤ 起 < 止 ≤ ${formatSec(duration)}秒（本段时长），改一下再添加。`);
                      return;
                    }
                    setIntervals.mutate([
                      ...normalizeNoCutIntervals(meta.noCutIntervals ?? [], duration),
                      { startSec: start, endSec: end, source: "user" as const },
                    ]);
                  }}
                  className="rounded-full bg-[var(--cyan)] px-3.5 py-1.5 text-xs font-semibold text-[#0b2226] disabled:opacity-60"
                >
                  添加区间
                </button>
              </div>
              {intervalError && <p role="alert" className="mt-1.5 text-xs font-medium text-[var(--amber)]">{intervalError}</p>}
            </div>
          </div>
        )}

        {linkedPrompts.length > 0 && node.kind !== "prompt" && (
          <div
            className={`mt-4 rounded-xl border px-3.5 py-3 ${
              linkedPromptsWithText.length > 0
                ? "border-[var(--accent)]/50 bg-[var(--accent)]/8"
                : "border-[var(--amber)]/60 bg-[var(--amber)]/10"
            }`}
          >
            <p
              className={`text-sm font-semibold ${
                linkedPromptsWithText.length > 0
                  ? "text-[var(--accent)]"
                  : "text-[var(--amber)]"
              }`}
            >
              已连提示词：{linkedPrompts.map((r) => `「${r.from.title || "提示词"}」`).join("、")}
              {linkedPromptsWithText.length === 0 && "（里面还没有文字）"}
              {linkedPromptsWithText.length > 0 && (
                <Hint label="已连提示词">
                  生成和「复制完整提示词」都会把提示词节点的全文作为
                  {node.kind === "video" ? "这一段" : "这里"}
                  的画面要求
                  {body.trim()
                    ? "，下面框里写的内容会作为补充一起遵守。"
                    : "，下面框里可以不写，直接生成。"}
                </Hint>
              )}
            </p>
            {linkedPromptsWithText.length === 0 && (
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                <>
                  提示词节点里是空的，
                  {body.trim()
                    ? "生成只会按下面框里写的内容。"
                    : "下面框里也是空的，还不能生成。在提示词节点里写好，或直接在下面框里写。"}
                </>
              </p>
            )}
          </div>
        )}

        {reversedPrompts.length > 0 &&
          linkedPromptsWithText.length === 0 &&
          (node.kind === "image" || node.kind === "video") && (
            <div className="mt-4 rounded-xl border border-[var(--amber)]/60 bg-[var(--amber)]/10 px-3.5 py-3">
              <p className="text-sm font-semibold text-[var(--amber)]">
                连线方向反了：提示词节点
                {reversedPrompts.map((n) => `「${n.title || "提示词"}」`).join("、")}
                没有连进来
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                现在是{node.kind === "video" ? "视频段" : "图片节点"}连到提示词节点，
                提示词的文字不会被带入生成
                {body.trim()
                  ? "，生成只会按下面框里写的内容。"
                  : "，下面框里也是空的，还不能生成。"}
                在下面「连出去的节点」里断开这条线（或点画布上的线断开），再从提示词节点连到这个
                {node.kind === "video" ? "视频段" : "图片节点"}（提示词 →{" "}
                {node.kind === "video" ? "视频段" : "图片节点"}），提示词全文就会带入，
                下面框里可以不写。
              </p>
            </div>
          )}

        {(node.kind === "image" || (node.kind === "video" && !stitchedOutput)) && (
          <ReferenceOrderSection
            node={node}
            incoming={incoming}
            nodes={nodes}
            edges={edges}
            referenceGroups={referenceGroups}
            onSelectNode={onSelectNode}
            onNotice={onNotice}
            onOpenReferenceGroups={onOpenReferenceGroups}
          />
        )}

        {node.kind === "character" && (
          <CharacterProfileSection
            node={node}
            nodes={nodes}
            edges={edges}
            onSelectNode={onSelectNode}
            onNotice={onNotice}
          />
        )}

        <Field
          hint={
            node.kind === "note"
              ? "便签只是注释说明，不会进入提示词，也不能连线。"
              : node.kind === "prompt"
                ? "把这个提示词节点连到图片/视频节点上，生成和「复制完整提示词」都会带入全文；目标节点框里写的内容作为补充。方向别连反：提示词 → 图片/视频段。"
                : node.kind === "character"
                  ? "档案连到图片/视频节点后，特征、固定服装、禁止项和挂着的参考图会整套注入生成；改这里一处，所有连着的节点下次生成都用新版。"
                  : undefined
          }
          label={
            stitchedOutput
              ? "拼接组成（重新拼接时自动更新）"
              : node.kind === "video"
                ? "这一段的画面与分秒剧情"
              : node.kind === "reference"
                ? "这张参考图的说明"
                : node.kind === "character"
                  ? "人物特征（脸型/发型/年龄感）"
                  : node.kind === "note"
                    ? "内容"
                    : node.kind === "frame"
                      ? "分组说明（可空）"
                      : "提示词"
          }
        >
          <textarea
            ref={bodyRef}
            aria-label="节点内容"
            {...FIELDS.updateNode.body}
            value={body}
            rows={node.kind === "frame" ? 2 : 7}
            onChange={(e) => setBody(e.target.value)}
            placeholder={
              node.kind === "video"
                ? "0-3秒：…\n3-7秒：…\n7-10秒：…"
                : node.kind === "character"
                  ? "如：二十岁左右，东亚女性，黑色长直发，瓜子脸，眉眼间距…"
                  : node.kind === "image" && refCount > 0
                    ? "写想把参考图改成什么样：换服装、换背景、换姿势…（参考图按锁定职责带入）"
                    : "把风格、人物、场景、动作写在这里"
            }
            className="w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm leading-relaxed outline-none focus:border-[var(--accent)]"
          />
        </Field>

        {node.kind === "video" && !stitchedOutput && (
          <>
            <TextField
              label="对白"
              value={meta.dialogue ?? ""}
              placeholder="「在这里写这一段的对白」"
              onChange={(v) => setMetaField({ dialogue: v })}
            />
            <TextField
              label="声音"
              value={meta.sound ?? ""}
              placeholder="雪的细响；不要背景音乐"
              onChange={(v) => setMetaField({ sound: v })}
            />
            <TextField
              label="不要（禁止项，每段都重复）"
              value={meta.negative ?? ""}
              placeholder="字幕、水印、瘦脸"
              onChange={(v) => setMetaField({ negative: v })}
            />
            <TextField
              label={
                seamMode === "shot-cut"
                  ? "上一段结尾与本段切入（智能切镜）"
                  : seamMode === "one-take"
                    ? "开头状态（与上一段结尾/尾帧完全一致，一镜到底）"
                    : seamMode === "first-frame"
                      ? "开头状态（与首帧一致，不切镜）"
                      : "开头状态"
              }
              value={meta.openingState ?? ""}
              placeholder={
                seamMode === "shot-cut"
                  ? "上一段停在…；切到新镜头后保留…锚点（人物/场景/光线/声音）"
                  : "她站在步道上，离镜头两步，雪落在头发上"
              }
              onChange={(v) => setMetaField({ openingState: v })}
              multiline
            />
            <TextField
              label="结尾状态（供下一段承接，停在动作停顿处）"
              value={meta.endingState ?? ""}
              placeholder="她停下仰头看雪，裙摆静止"
              onChange={(v) => setMetaField({ endingState: v })}
              multiline
            />
          </>
        )}
        {(node.kind === "image" || node.kind === "prompt") && (
          <TextField
            label="不要（禁止项）"
            value={meta.negative ?? ""}
            placeholder="文字、水印、logo"
            onChange={(v) => setMetaField({ negative: v })}
          />
        )}
        {node.kind === "character" && (
          <>
            <TextField
              label="固定服装"
              value={meta.outfit ?? ""}
              placeholder="如：红色长袖连衣裙，裙长到小腿"
              onChange={(v) => setMetaField({ outfit: v })}
              multiline
            />
            <TextField
              label="禁止项（每次生成都遵守）"
              value={meta.prohibitions ?? ""}
              placeholder="不瘦脸、不放大眼睛、不换年龄、不换发型"
              onChange={(v) => setMetaField({ prohibitions: v })}
              multiline
            />
          </>
        )}

        {incoming.length > 0 &&
          node.kind !== "image" &&
          node.kind !== "video" &&
          node.kind !== "character" && (
          <Field
            label="连进来的节点"
            hint="参考图顺序就是图1、图2、图3。每行右边的按钮断开这条连线，图号自动收紧，断错了可撤销恢复。"
          >
            <ul className="space-y-1.5">
              {incoming.map(({ edge, from }) => (
                <li key={edge.id} className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onSelectNode(from.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-[var(--border)] px-3 py-2 text-left text-sm hover:bg-[var(--surface-2)]"
                  >
                    <span className="text-xs text-[var(--dim)]">
                      {from.kind === "video"
                        ? "上一段"
                        : from.kind === "prompt"
                          ? "提示词"
                          : `图${
                              incoming
                                .filter(
                                  (r) =>
                                    r.from.kind === "reference" || r.from.kind === "image",
                                )
                                .findIndex((r) => r.edge.id === edge.id) + 1
                            }`}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{from.title || KIND_LABEL[from.kind]}</span>
                    <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                      {from.kind === "prompt"
                        ? "提示词"
                        : from.kind === "reference" || from.kind === "image"
                          ? refRoleOf(edge, from)
                          : edge.label || KIND_LABEL[from.kind]}
                    </span>
                    {(from.kind === "reference" || from.kind === "image") && !from.mediaUrl && (
                      <span className="shrink-0 text-[11px] text-[var(--amber)]">还没图</span>
                    )}
                  </button>
                  <DisconnectEdgeButton
                    edge={edge}
                    ariaLabel={`断开与「${from.title || KIND_LABEL[from.kind]}」的连线`}
                    onNotice={onNotice}
                  />
                </li>
              ))}
            </ul>
          </Field>
        )}

        {outgoing.length > 0 && (
          <Field
            label="连出去的节点"
            hint="这个节点喂给谁。断开后对方就不再带这个节点生成；断错了可撤销恢复到原顺序。也可以直接点画布上的连线断开。"
          >
            <ul className="space-y-1.5">
              {outgoing.map(({ edge, to }) => (
                <li key={edge.id} className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onSelectNode(to.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-[var(--border)] px-3 py-2 text-left text-sm hover:bg-[var(--surface-2)]"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      → {to.title || KIND_LABEL[to.kind]}
                    </span>
                    <span className="shrink-0 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--dim)]">
                      {edge.label || KIND_LABEL[to.kind]}
                    </span>
                  </button>
                  <DisconnectEdgeButton
                    edge={edge}
                    ariaLabel={`断开连到「${to.title || KIND_LABEL[to.kind]}」的连线`}
                    onNotice={onNotice}
                  />
                </li>
              ))}
            </ul>
          </Field>
        )}

        {node.meta.error && node.status === "failed" && (
          <p className="mt-4 rounded-xl bg-[var(--accent)]/10 px-3 py-2.5 text-sm leading-relaxed text-[var(--accent)]">
            上次生成失败：{node.meta.error}
          </p>
        )}

        {node.kind === "image" && node.meta.modelResponseText && (
          <div className="mt-4 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
            <p className="text-xs font-medium text-[var(--dim)]">模型返回文字</p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-[var(--text)]">
              {node.meta.modelResponseText}
            </p>
          </div>
        )}

        {(node.kind === "image" || (node.kind === "video" && !stitchedOutput)) && (
          <GenerationPreviewSection
            nodeId={node.id}
            draft={{ title, body, meta }}
            onNotice={onNotice}
            variant="panel"
          />
        )}

        <div className="mt-5 space-y-2">
          <button
            type="button"
            disabled={!dirty || save.isPending}
            onClick={() => save.mutate()}
            className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--text)] px-4 py-3 text-sm font-semibold text-[var(--bg)] disabled:opacity-40"
          >
            {dirty ? <SquarePen size={16} /> : <Check size={16} />}{" "}
            {save.isPending ? "保存中…" : dirty ? "保存修改" : "已自动保存"}
          </button>

          {node.kind === "reference" && (
            <>
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <DeriveImageButton
                    node={node}
                    variant="panel"
                    onNotice={onNotice}
                    onCreated={onSelectNode}
                    beforeCreate={saveThen}
                  />
                </div>
                <Hint label="以此图新建图片节点">
                  一键在旁边新建图片节点（不是新建参考图）并自动连线，按当前「
                  {meta.role ?? "自由参考"}」职责带图；这张参考图本身不会被覆盖。
                  写好提示词后，在新节点点「图生图（带参考图）」，生成满意了再把那个图片节点「转为参考图」。
                </Hint>
              </div>
              {!node.mediaUrl && (
                <p className="px-1 text-xs leading-relaxed text-[var(--amber)]">
                  先上传图片，才能以此图新建图片节点。
                </p>
              )}
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <ConvertBackToImageButton
                    node={node}
                    variant="panel"
                    onNotice={onNotice}
                    beforeConvert={saveThen}
                  />
                </div>
                <Hint label="转回图片节点">
                  误触「转为参考图」转过来的，或想直接拿这张图继续生成，点「转回图片节点」：
                  原地变回图片节点，当前图、版本历史、正文、位置和全部连线保留，
                  文生图/图生图和模型选择恢复（转为参考图前选的预设会一并恢复）；
                  锁定职责会被清除，之后再转为参考图时重新选。
                </Hint>
              </div>
              {!node.mediaUrl && (
                <p className="px-1 text-xs leading-relaxed text-[var(--amber)]">
                  先上传图片，才能转回图片节点。
                </p>
              )}
            </>
          )}

          {node.kind === "image" && (
            <>
              <button
                type="button"
                disabled={generating}
                onClick={gen.startTextImage}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-4 py-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
              >
                {textGenPending ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Sparkles size={16} />
                )}
                {textGenPending
                  ? selectedPreset
                    ? `正在文生图（预设「${selectedPreset.name}」）…`
                    : "正在文生图…"
                  : imageGenPending
                    ? "文生图（只按文字）· 等图生图完成"
                    : unknownGenPending
                      ? "文生图（只按文字）· 等当前生成完成"
                      : node.mediaUrl
                        ? "重新文生图（只按文字）"
                        : "文生图（只按文字）"}
              </button>
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
              <button
                type="button"
                disabled={generating || refWithMediaCount === 0}
                onClick={gen.startImageImage}
                className="flex w-full items-center justify-center gap-2 rounded-full border border-[var(--accent)] px-4 py-3 text-sm font-semibold text-[var(--accent)] disabled:opacity-60"
              >
                {imageGenPending ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Play size={16} />
                )}
                {imageGenPending
                  ? selectedPreset
                    ? `正在图生图（预设「${selectedPreset.name}」）…`
                    : "正在图生图（带参考图）…"
                  : textGenPending
                    ? "图生图（带参考图）· 等文生图完成"
                    : unknownGenPending
                      ? "图生图（带参考图）· 等当前生成完成"
                      : node.mediaUrl
                        ? "重新图生图（带参考图）"
                        : "图生图（带参考图）"}
              </button>
                </div>
                <Hint label="文生图和图生图的区别">
                  {selectedPreset
                    ? `当前用预设「${selectedPreset.name}」生成：「文生图」把提示词作纯文本发送，不带参考图；「图生图」按连接顺序带上 ${refWithMediaCount} 张参考图（text + image_url），锁定职责写在文字里。`
                    : refCount === 0
                      ? "「文生图」只按文字出图，不带任何参考图。想锁脸、锁服装，先把参考图连进来，或在参考图节点上点「以此图新建图片节点」，再用「图生图」。"
                      : "「文生图」只按文字出图，不带参考图，脸可能会变；「图生图」会带上连进来的参考图，按锁定职责生成（锁脸/锁服装等）。"}
                  重新生成会保存为新版本，旧版保留在上面的「版本历史」里，不满意可以恢复
                  {node.currentVersionNumber != null
                    ? `（当前是第${node.currentVersionNumber}版）`
                    : ""}
                  。
                </Hint>
              </div>
              {refCount > 0 && refWithMediaCount === 0 && (
                <p className="px-1 text-xs leading-relaxed text-[var(--amber)]">
                  连入的参考图还没上传图片，「图生图」暂时带不上图，先给参考图上传图片。
                </p>
              )}
              {refCount > refWithMediaCount && refWithMediaCount > 0 && (
                <p className="px-1 text-xs leading-relaxed text-[var(--amber)]">
                  另有 {refCount - refWithMediaCount} 张参考图还没图，图生图带不上。
                </p>
              )}
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <ConvertToReferenceButton
                    node={node}
                    variant="panel"
                    onNotice={onNotice}
                    beforeConvert={saveThen}
                  />
                </div>
                <Hint label="转为参考图">
                  对当前版满意、想拿它当下一张图或视频段的参考时，点「转为参考图」（会先弹确认，防误触）：
                  原地变成参考图节点，当前版、版本历史和已有连线都不动，之后能选锁定职责
                  （锁脸、锁服装、锁背景、首帧…）。转过去之后不能再在这里文生图/图生图，
                  但随时可以「转回图片节点」原样恢复。
                </Hint>
              </div>
              {!node.mediaUrl && (
                <p className="px-1 text-xs leading-relaxed text-[var(--amber)]">
                  先生成一张图，才能转为参考图。
                </p>
              )}
            </>
          )}

          {stitchedOutput && node.mediaUrl && (
            <a
              href={node.mediaUrl}
              download={node.meta.stitchFileName ?? segmentDownloadName(node)}
              aria-label="下载拼接成片 MP4"
              className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[#0b2226]"
            >
              <Download size={16} /> 下载拼接成片 MP4
            </a>
          )}

          {node.kind === "video" && !stitchedOutput && (
            <>
              <button
                type="button"
                disabled={generating}
                onClick={gen.startVideo}
                className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[#0b2226] disabled:opacity-60"
              >
                {gen.videoGenPending || gen.queueItem ? <Loader2 size={16} className="animate-spin" /> : <Clapperboard size={16} />}
                {gen.queueItem?.status === "queued"
                  ? `排队中 · 第${gen.queueItem.position}段，等前面段生成完`
                  : gen.queueItem?.status === "running"
                    ? "队列生成中…"
                    : gen.videoGenPending
                      ? "正在生成这一段…"
                      : oneTakeState?.waiting && !oneTakeState.prevHasResult
                        ? "等待上一段（先生成上一段）"
                        : oneTakeState?.waiting
                          ? "取上一段尾帧并生成"
                          : oneTakeState?.stale
                            ? "按当前版重取尾帧并生成"
                            : node.mediaUrl
                              ? "重新生成这一段"
                              : "生成这一段"}
              </button>
              <button
                type="button"
                disabled={nextSegment.isPending}
                onClick={() => nextSegment.mutate({})}
                className="flex w-full items-center justify-center gap-2 rounded-full border border-[var(--cyan)] px-4 py-3 text-sm font-semibold text-[var(--cyan)] disabled:opacity-60"
              >
                <Plus size={16} /> 新建下一段（带骨架和参考图）
              </button>
              <p className="flex items-center gap-0.5 px-1 text-xs text-[var(--dim)]">
                {seamMode === "one-take"
                  ? "本段入接缝一镜到底：新建下一段默认也一镜到底尾帧承接（建好后可改该接缝）"
                  : tailFrameReady
                    ? "已取好尾帧：新建下一段默认首帧锁定"
                    : "新建下一段默认智能切镜 · 普通镜头切换（建好后可改该接缝）"}
                <Hint label="生成这一段和新建下一段">
                  生成在后台进行，参考图按上面的顺序和分工传入；好了会自动出现在这个节点里并保存为新版本，
                  {node.mediaUrl
                    ? `旧版保留在上面的「版本历史」里，不满意可以恢复（当前是第${node.currentVersionNumber ?? 1}版）。`
                    : "之后每次重新生成都新增一版。"}
                  也可以把对话里生成好的视频上传进来，上传同样记为新版本，不覆盖旧版。
                  承接方式逐接缝定：新建的接缝默认按上面写的，建好后在下一段面板或队列预检里可改成一镜到底/智能切镜，不影响其他接缝。
                </Hint>
              </p>
            </>
          )}

          {/* Manual import lives on reference nodes (and existing videos
              on video segments); image nodes only generate, so they have
              no upload / 换一张图 entry that could overwrite a result. */}
          {(node.kind === "reference" ||
            (node.kind === "video" && !stitchedOutput)) && (
            <>
              <input
                ref={fileRef}
                type="file"
                accept={node.kind === "video" ? "video/*" : "image/*"}
                className="hidden"
                aria-label={node.kind === "video" ? "上传视频文件" : "上传图片文件"}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) upload.mutate(file);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                disabled={upload.isPending || generating}
                title={generating ? "生成中不能上传，等新结果保存后再操作" : undefined}
                onClick={() => fileRef.current?.click()}
                className="flex w-full items-center justify-center gap-2 rounded-full border border-[var(--border)] px-4 py-3 text-sm font-medium disabled:opacity-60"
              >
                {upload.isPending ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Upload size={16} />
                )}
                {generating
                  ? "生成中，等好了再上传"
                  : node.mediaUrl
                    ? node.kind === "video"
                      ? "上传视频（记为新版本）"
                      : node.versionCount > 0
                        ? "换一张图（记为新版本）"
                        : "换一张图"
                    : node.kind === "reference"
                      ? "上传参考图"
                      : "上传已有视频（记为第1版）"}
              </button>
            </>
          )}

          {node.kind !== "frame" && !stitchedOutput && (
            <div className="flex gap-2">
              {node.kind !== "character" && (
                <button
                  type="button"
                  disabled={copyPrompt.isPending}
                  onClick={() => copyPrompt.mutate()}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2.5 text-sm disabled:opacity-60"
                >
                  <Copy size={15} /> 复制完整提示词
                </button>
              )}
              {node.kind !== "note" && (
                <button
                  type="button"
                  onClick={onConnectStart}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2.5 text-sm"
                >
                  <Link2 size={15} /> 连线到…
                </button>
              )}
            </div>
          )}
          {confirmDelete && (
            <p className="rounded-xl bg-[var(--accent)]/10 px-3 py-2.5 text-xs leading-relaxed text-[var(--accent)]">
              删除「{node.title || KIND_LABEL[node.kind]}」后进回收站，可撤销恢复节点的位置、尺寸、正文、媒体、全部连线（原顺序）和版本历史；参考图组里会先显示缺失，恢复后自动变回正常。彻底删除在顶栏「回收站」里。
            </p>
          )}
          <div className="flex gap-2 pb-safe">
            <button
              type="button"
              disabled={duplicate.isPending}
              onClick={() => duplicate.mutate()}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2.5 text-sm text-[var(--dim)] disabled:opacity-60"
            >
              <Copy size={15} /> 复制节点
            </button>
            {confirmDelete ? (
              <button
                type="button"
                onClick={onDelete}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--on-accent)]"
              >
                <Trash2 size={15} /> 确认删除
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-2.5 text-sm text-[var(--accent)]"
              >
                <Trash2 size={15} /> 删除节点
              </button>
            )}
          </div>
        </div>
      </div>

      {gen.dialogs}
    </section>
  );
}

/**
 * Small "?" hint next to a heading/label: explanatory text that is useful
 * but not needed on every open lives here instead of as a standing
 * paragraph. Click/tap toggles a small popover (portalled to body so panel
 * scrolling/clipping cannot cut it off, clamped inside the viewport);
 * clicking elsewhere, pressing Escape, scrolling or resizing closes it.
 * Warnings, errors, disabled reasons and confirmations never go in here —
 * those stay visible where they are.
 */
function Hint({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (buttonRef.current?.contains(t) || popRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);
  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) {
      const width = Math.min(280, window.innerWidth - 24);
      const left = Math.min(Math.max(12, rect.left - 8), window.innerWidth - width - 12);
      // Prefer opening downward (below the heading, over list content
      // rather than the buttons above it), capped to the space left;
      // only near the very bottom does it open upward instead.
      const below = window.innerHeight - rect.bottom - 18;
      setPos(
        below >= 96
          ? { left, top: rect.bottom + 6, width, maxHeight: below }
          : {
              left,
              bottom: window.innerHeight - rect.top + 6,
              width,
              maxHeight: Math.max(96, rect.top - 18),
            },
      );
    }
    setOpen(true);
  };
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={`查看说明：${label}`}
        aria-expanded={open}
        title="说明"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          toggle();
        }}
        className="-my-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full align-middle text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
        style={{ minHeight: 28 }}
      >
        <HelpCircle size={15} aria-hidden />
      </button>
      {open &&
        pos &&
        createPortal(
          <span
            ref={popRef}
            role="note"
            aria-label={`${label}说明`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-[100] block overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-left text-xs font-normal leading-relaxed text-[var(--dim)] shadow-2xl"
            style={{
              left: pos.left,
              top: pos.top,
              bottom: pos.bottom,
              width: pos.width,
              maxHeight: pos.maxHeight,
            }}
          >
            {children}
          </span>,
          document.body,
        )}
    </>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-4">
      <p className="flex items-center gap-0.5 text-xs font-medium text-[var(--dim)]">
        {label}
        {hint != null && <Hint label={label}>{hint}</Hint>}
      </p>
      <div className="mt-1.5">{children}</div>
    </div>
  );
}

function TextField({
  label,
  value,
  placeholder,
  onChange,
  multiline,
}: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
  multiline?: boolean;
}) {
  const id = `field-${label}`;
  return (
    <div className="mt-4">
      <label className="block text-xs font-medium text-[var(--dim)]" htmlFor={id}>
        {label}
      </label>
      {multiline ? (
        <textarea
          id={id}
          value={value}
          rows={2}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className="mt-1.5 w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm leading-relaxed outline-none focus:border-[var(--accent)]"
        />
      ) : (
        <input
          id={id}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className="mt-1.5 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-sm outline-none focus:border-[var(--accent)]"
        />
      )}
    </div>
  );
}
