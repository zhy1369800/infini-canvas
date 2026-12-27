// Actions for 图片视频无限画布.
//
// Canvas model: nodes (prompt / reference / image / video / note / frame)
// placed in world coordinates, edges expressing reference-locking
// (图1只锁脸…) and segment chaining (接上一段).
//
// Generation paths:
// - 文生图 (text-to-image): image nodes generate directly via
//   ctx.tool.generate_media from text only, no reference images attached.
// - 图生图 (image-to-image): image nodes with linked reference images, and
//   video segments, go to a background Muse task via ctx.agent.spawnTask;
//   the task generates with the media tools (references passed in link
//   order with their lock roles) and returns the file through
//   completeGeneration ($file).
// - Any node can also receive a manual upload (e.g. a result made in chat).
// - Result version history: every successful generation (and manual
//   upload onto an image/video node) appends a node_result_versions row
//   and makes it current instead of overwriting; nodes.blobKey always
//   mirrors the current version, so preview, frame extraction,
//   convert-to-reference and reference feeding follow restores for free.
//   Failed generations add no version and leave the current one alone.
// - Preset image models: the user can save their own OpenAI-compatible
//   /v1/chat/completions image endpoints (global presets, API key kept
//   server-side only) and pick one per image node. Built-in generation
//   stays the default and is untouched when no preset is selected; a
//   selected preset is called from the server with the user's own
//   endpoint/model/key — nothing about it is hardcoded here.
// - 人物档案 (character profile nodes): a profile packages one person's
//   consistency rules — 人物特征 (body), 固定服装 (meta.outfit), 禁止项
//   (meta.prohibitions) — plus reference pictures hung on it
//   (reference → character, ordered, each with its lock role). Linking
//   a profile into an image/video node (character → target) injects
//   all of it into generation through the one effectiveRefs resolver:
//   the target's own first/tail-frame references stay in front, then
//   each linked profile's pictures in profile order (profiles in link
//   order), then the target's other direct references; a picture that
//   is both hung on a profile and linked directly is sent once, with
//   its sources named in the preview. Compose, background payload,
//   preset payload, preview, queue precheck and storyboard planning
//   all read that resolver, so no path can silently drop the profile.
//   Editing the profile changes every linked node's next generation;
//   a hung picture that is deleted or has no image yet is skipped with
//   an explicit preview/precheck warning, never silently.
// - 批量生成队列： a whole 接上一段 chain can be queued for generation
//   in chain order (generation_queues + generation_queue_items,
//   persisted server-side). A precheck excludes segments that cannot
//   generate yet (empty brief, over-30-second unsplit, reference without
//   a picture, reversed prompt link, declared first-frame lock without
//   a tail-frame picture) and, by default, segments that already have a
//   result; 全部重新生成 is an explicit opt-in. One segment generates at
//   a time through the same background path as single-segment
//   generation; completeGeneration marks the item done/failed and
//   starts the next, a failure never stalls the rest, cancelling stops
//   everything not yet started (the running segment finishes), and
//   failed segments can be re-queued alone.
// - 生成前拼词预览： a read-only preview assembles, per mode, the exact
//   prompt text and reference send-list generation would use (same
//   assembly functions, no preview-only copy), with model, seam,
//   linked-prompt inclusion and concentrated warnings, so silent
//   failures (reversed links, missing reference pictures, 文生图
//   ignoring references) are visible before generating. The same
//   warning area carries 提示词体检： pure local rules (no model call,
//   zero quota) flagging self-contradictions — dialogue vs 无对白，
//   lock-face wording with no profile/lock-face picture, duplicate lock
//   roles, 图N mentions beyond the linked pictures, timeline vs segment
//   duration, first-frame lock vs shot-cut wording, hard-cut vs a named
//   transition technique, a saved cut type whose opening/ending states
//   do not show that technique, subtitle conflicts, and 图N role
//   mismatches — each quoting both snippets. The queue precheck carries
//   the same health warnings as non-blocking notes. Generation itself
//   is unchanged and never gated on the preview.
// - 删除撤销/回收站： deleting a node, edge, single result version,
//   reference group or preset model soft-deletes it server-side
//   (deletion_records + deletedAt) instead of destroying it: an undo
//   toast and the top-bar 回收站 can restore it exactly (node geometry,
//   body/meta, media, current + history versions, every link with its
//   label and 图N order, group membership), across refresh/reopen.
//   Deleted rows are invisible to canvas, groups, stitch chains and
//   queue prechecks; media is only cleaned on 彻底删除 (purge), and
//   nothing auto-empties the trash. Whole-canvas deletion stays
//   immediate and irreversible, outside the trash.
// - 逐接缝承接： every 接上一段 seam separately chooses 一镜到底
//   tail-frame hand-off or 智能切镜 (with cut type), stored on the
//   downstream segment (meta.seamMode/cut*, meta.oneTake as legacy
//   mirror); split entries only set the default bias, brief wording
//   per seam wins, mixed chains are normal. Segments also carry
//   no-cut intervals （无切镜区间） so internal cuts can run early and
//   a continuous stretch can cross a seam. Before a one-take-seam
//   segment generates — in a queue, or manually via 取上一段尾帧并生成
//   — the server extracts the previous segment's current-version tail
//   frame (host ffmpeg, privileged.ts), puts it on a visible reference
//   node titled with its source segment and version, and links it in
//   front （图1). A failed previous segment leaves that queue item
//   "waiting" （等待上一段） instead of starting it shot-cut, while
//   later smart-cut items still run; retrying the failure carries the
//   waiting segment along. A stale tail frame is flagged and can be
//   re-extracted in one click; generated segments are never rewritten.
// - 分段拼接导出： from any segment, the 接上一段 chain is resolved
//   (forks/merges need an explicit path choice, cycles and missing or
//   still-generating segments block the export), then the host ffmpeg
//   (server/src/privileged.ts) joins each segment's current version
//   into one H.264/AAC MP4, per seam: 一镜到底/尾帧承接 seams get a
//   4-frame cross-dissolve （三层接缝处理第三层）, 智能切镜 seams hard-cut. The result lands on a
//   拼接成片 video node beside the chain — never linked into the chain —
//   and re-exporting the same chain appends a new version there.
// - 手动一致性检查： the panel's 「检查一致性」 button — and only that
//   click — sends the current result (the picture itself, or a video's
//   first/middle/last frames captured by the client) plus the linked
//   锁脸/锁服装/锁背景 references (through 人物档案 or direct) to the
//   built-in vision model via ctx.inference, which judges face /
//   outfit / background / profile prohibitions item by item. Nothing
//   runs on generation, panel open, or refresh, so no model quota is
//   spent until the user asks. The verdict is stored on the result
//   version it judged (node_result_versions.consistency_check), shown
//   in version history and as a card chip for the current version; a
//   regenerated version starts unchecked. Items without a reference
//   are reported 无参考，未检查， never guessed. The check only
//   reports — it never regenerates or edits the picture.
// - 每版生成参数记录： every successful generation appends its result
//   version together with a parameter snapshot captured when generation
//   started — the exact final prompt from the same assembly generation
//   sends, method （文生图/图生图/视频）, model （自带 or preset name/model,
//   never the key), orientation/duration, seam mode, prompt sources,
//   linked 人物档案， and the reference list in effective order with
//   图N send numbering, lock roles, sources （直连/档案/首帧尾帧） and
//   sent/not-sent marking. Background generation （自带图生图/视频/队列/
//   一镜到底） holds the snapshot on the node until completeGeneration
//   saves the version, so edits made while generating cannot rewrite
//   what was sent; preset multi-image replies give each sibling node
//   its own snapshot. Uploads and stitch exports carry no generation
//   parameters, and pre-recording versions read 无参数记录 — never
//   reconstructed. Version history expands the snapshot (prompt
//   copyable, references whose picture was later deleted named as
//   原图已删除 with title/role kept) and 「按此参数新建节点」 recreates
//   a same-kind node beside the source with body/meta/model restored
//   and still-existing prompt/profile/reference/previous-segment links
//   reconnected in the recorded order and roles; deleted pieces are
//   skipped and reported, changed pieces are named, and the new node
//   never auto-generates.

import {
defineAction,
z,
type ActionsModule,
type Ctx,
type PrivilegedResponse,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const kindSchema = z.enum([
  "prompt",
  "reference",
  "image",
  "video",
  "note",
  "frame",
  "character",
]);
const statusSchema = z.enum(["draft", "generating", "done", "failed"]);

/**
 * Single-segment generation limit: one video node generates one segment
 * of at most about 30 seconds (raised from ~10s on 2026-12-20 when the
 * generation service started accepting 30s whole segments). Briefs
 * stated at 30s or under generate whole; only over-30s briefs warn and
 * offer splitting, and every split path （智能分镜/一镜到底/机械） sizes
 * segments at ≤30s. Old nodes keep their stored duration (a 10s segment
 * still generates as 10s); nothing is backfilled.
 */
const SEGMENT_LIMIT_SEC = 30;
/**
 * 段内切镜 density warning: warn when the average shot inside a segment
 * runs under about 2.5s (the old ">3 cuts in 10s" rule, scaled by
 * duration — a 30s segment warns once cuts push the average under 2.5s,
 * i.e. around a dozen cuts). Warning only, never blocking.
 */
const MIN_PER_SHOT_SEC = 2.5;
function internalCutsTooDense(durationSec: number, cutCount: number): boolean {
  return cutCount > 0 && durationSec / (cutCount + 1) < MIN_PER_SHOT_SEC;
}

// 智能分镜接缝的切镜类型。动作衔接故意不在这里：那是一镜到底的尾帧
// 承接，混进智能分镜会让两种承接互相冒充。hard 同时表示模型选的
// 普通镜头切换、原稿明确要求的硬切、以及用户在预览里改成的硬切，
// 由 cutSource 区分来源和显示名。
const cutTypeSchema = z.enum(["hard", "similar", "gaze", "whip", "occlusion"]);
type CutType = z.infer<typeof cutTypeSchema>;
const cutSourceSchema = z.enum(["model", "brief", "user"]);
type CutSource = z.infer<typeof cutSourceSchema>;

// 段内切镜类型：与接缝切镜同一套，另加动作衔接——段内上一镜未完成
// 动作在下一镜继续可以标注（原稿写明或用户在预览里改），但模型
// 不得自动选它，避免和一镜到底的尾帧承接混淆。
const internalCutTypeSchema = z.enum([
  "hard",
  "similar",
  "gaze",
  "whip",
  "occlusion",
  "action",
]);
type InternalCutType = z.infer<typeof internalCutTypeSchema>;

/**
 * One cut inside a segment （段内切镜）: when in the segment it happens
 * (atSec is segment-local), at which beat, how it cuts, why, and the
 * staging detail (echo point / gaze landing / whip direction /
 * occluder / continuing action). Planned with the segment, editable in
 * the preview, saved in meta.internalCuts. Cuts strictly inside a
 * no-cut interval warn and are not injected; only a legacy
 * whole-segment one-take list is record-only.
 *
 * 景别占比锚点 (scale* fields, all optional; absent = no anchor, old
 * lists read as empty and are never backfilled): the shot entered by
 * this cut gets a subject-width ceiling — scaleSubject's width must
 * stay within scaleMaxWidthPct percent of frame width from the first
 * frame after the cut through that shot. This is the fix for the
 * measured failure where a hard cut reset an extreme long shot
 * (subject <1% of frame width before the cut) to an already-arrived
 * ~47% framing on the first frame after it: "don't push in" cannot
 * hold shot scale across a cut, a first-frame width anchor can.
 * scaleSource/scaleReason are the anchor's own provenance (the cut
 * itself may be brief-written hard while the anchor is a model
 * suggestion, or vice versa).
 */
const internalCutSchema = z.object({
  atSec: z.number().min(0).max(SEGMENT_LIMIT_SEC),
  beatLabel: z.string().max(200),
  type: internalCutTypeSchema,
  label: z.string().max(100),
  reason: z.string().max(1000),
  detail: z.string().max(500),
  source: cutSourceSchema,
  /** 景别占比锚点主体 (e.g. 远处凉亭); present only with scaleMaxWidthPct. */
  scaleSubject: z.string().max(100).optional(),
  /** 主体宽度上限，占画面宽度百分比 (e.g. 12.5 = ≤1/8 frame width). */
  scaleMaxWidthPct: z.number().min(0.5).max(100).optional(),
  scaleSource: cutSourceSchema.optional(),
  scaleReason: z.string().max(500).optional(),
});
type InternalCut = z.infer<typeof internalCutSchema>;

/**
 * Per-seam continuation choice, stored on the segment the seam cuts
 * INTO: "one-take" waits for / auto-links the previous segment's tail
 * frame as 图1; "shot-cut" is 智能切镜 with meta.cut* naming the cut
 * type. Absent on old nodes, which derive from meta.oneTake / cutType /
 * a linked first frame exactly as before.
 */
const seamChoiceSchema = z.enum(["one-take", "shot-cut"]);
type SeamChoice = z.infer<typeof seamChoiceSchema>;

/**
 * A segment-local no-cut interval （无切镜区间）: inside startSec–endSec
 * the segment is one continuous shot. Internal cuts strictly inside
 * warn and are not injected; cuts at the boundary are the entry/exit
 * cut and stay legal. This is what lets a 20s segment cut several
 * times in its first 10s and then run 一镜到底 into the next segment.
 */
const noCutIntervalSchema = z.object({
  startSec: z.number().min(0).max(SEGMENT_LIMIT_SEC),
  endSec: z.number().min(0).max(SEGMENT_LIMIT_SEC),
  reason: z.string().max(1000).optional(),
  source: cutSourceSchema.optional(),
});
type NoCutInterval = z.infer<typeof noCutIntervalSchema>;

// Free-form per-kind fields kept as JSON in nodes.meta.
const metaSchema = z
  .object({
    role: z.string().max(40).optional(), // reference lock role: 锁脸/锁服装/锁背景/首帧/自由参考
    orientation: z.enum(["square", "landscape", "portrait"]).optional(),
    // Segment brief length (≤~30s per generation); on a 拼接成片 node this
    // is the stitched film's probed total, which can run past a minute.
    durationSec: z.number().min(0.1).max(3600).optional(),
    dialogue: z.string().max(2000).optional(),
    sound: z.string().max(2000).optional(),
    negative: z.string().max(2000).optional(),
    // 本段开头状态：指定了首帧/上段尾帧时与那一帧一致（不切镜）；
    // 智能切镜接缝这里写上段结尾与本段切入的锚点；一镜到底与尾帧一致。
    openingState: z.string().max(2000).optional(),
    endingState: z.string().max(2000).optional(), // 本段结尾状态（供下一段承接）
    // 拆段范围：完整原稿超过30秒、已拆段时，本段只演其中哪一段
    // （如「完整原稿的0-30秒」）。有它时不再对原稿总时长重复提醒拆段，
    // 生成提示词也会明确只演本段范围。
    splitScope: z.string().max(200).optional(),
    // 智能分镜切镜类型（视频段）：记的是「进入本段的接缝」怎么切，
    // 上一段结尾的切镜准备写在上一段正文里。旧节点没有这些字段，
    // 显示和拼词都按普通镜头切换处理，不补写旧数据。
    cutType: cutTypeSchema.optional(),
    cutLabel: z.string().max(100).optional(),
    cutReason: z.string().max(1000).optional(),
    cutDetail: z.string().max(500).optional(),
    cutSource: cutSourceSchema.optional(),
    // 逐接缝承接方式（视频段）：记的是「进入本段的接缝」是一镜到底尾帧
    // 承接还是智能切镜，与 cut* 同存下游段。旧节点没有这个字段，按
    // oneTake/cutType/首帧连线推导，不补写。oneTake 保留为镜像字段，
    // 供旧链推导和旧表面读取；显式 seamMode 永远优先。
    seamMode: seamChoiceSchema.optional(),
    seamSource: cutSourceSchema.optional(),
    seamReason: z.string().max(1000).optional(),
    // 段内切镜清单（视频段）：拆段规划时逐段列出，预览可改类型与
    // 每处切镜的景别占比锚点（切后第一帧主体宽度上限，可清空），
    // 确认后随段保存；区间外约束注入提示词，落在无切镜区间内的
    // 只警告不注入。空数组 = 规划确认无段内切镜；
    // 旧节点和机械拆段没有这个字段，显示为未记录、不补写；
    // 旧清单条目没有锚点字段按留空处理、不自动补值。
    internalCuts: z.array(internalCutSchema).max(30).optional(),
    // 段内无切镜区间（视频段，段内秒数）：区间内一镜到底、不切镜，
    // 区间外段内多次切镜正常。空数组 = 明确没有无切镜区间；
    // 缺失 = 旧节点/未记录。体检检查区间内混入的段内切镜。
    noCutIntervals: z.array(noCutIntervalSchema).max(12).optional(),
    // 生图模型选择（仅图片节点）：缺省/null = 自带模型（默认，现有流程）；
    // 有值 = 用这个预设配置调用户自己的接口生成。
    imageModelPresetId: z.number().int().nullable().optional(),
    frameOf: z.number().int().optional(), // 取帧来源：视频节点 id
    frameAtSec: z.number().min(0).optional(), // 取帧时间点（秒）
    // 取帧时来源段的当前版（尾帧新鲜度判定：与来源段现在当前版不一致
    // 就是旧尾帧，面板警告并可一键按当前版重取）。按版本号比对，复制
    // 画布后版本 id 变了、版本号不变，判定仍然成立。
    frameVersionId: z.number().int().optional(),
    frameVersionNumber: z.number().int().optional(),
    // 一镜到底自动取的尾帧参考图：重取时原地更新这一张（换图、换标题
    // 里的版本号），不堆新节点；手动取的尾帧没有这个标记，永不被覆盖。
    autoTailFrame: z.boolean().optional(),
    // 一镜到底镜像/旧链标记（视频段）：显式 seamMode="one-take" 时
    // 同步为 true，智能切镜时清除。旧链只有它时，入接缝按一镜到底
    // 推导（整段无切镜的旧语义保留）；新链以 seamMode 为准，逐接缝
    // 独立，不再整链一刀切。
    oneTake: z.boolean().optional(),
    // 预设模型生成时伴随图片返回的纯文字（如「这是为您生成的图片：」）：
    // 只作展示，绝不覆盖节点自己的提示词正文。
    modelResponseText: z.string().max(2000).optional(),
    // 分段拼接导出： a 拼接成片 node records which chain it came from so
    // re-exporting that same chain appends a version here instead of
    // stacking duplicate output nodes, and so the panel can name the
    // exact segment versions the current film was cut from. The output
    // node is never linked into the chain itself.
    isStitchedOutput: z.boolean().optional(),
    stitchChainKey: z.string().max(500).optional(), // ordered source node ids, "-"-joined
    stitchedFrom: z
      .array(
        z.object({
          nodeId: z.number().int(),
          title: z.string().max(200),
          versionNumber: z.number().int().nullable(),
          durationSec: z.number().min(0).max(3600).optional(),
          /** Seam into this segment at export time (absent on old exports). */
          seamMode: z
            .enum(["one-take", "shot-cut", "first-frame", "opening"])
            .optional(),
          seamLabel: z.string().max(200).optional(),
          /** Seam into this segment actually dissolved at export time. */
          dissolvedFromPrev: z.boolean().optional(),
        }),
      )
      .max(50)
      .optional(),
    stitchWidth: z.number().int().min(2).max(8192).optional(),
    stitchHeight: z.number().int().min(2).max(8192).optional(),
    stitchFps: z.number().min(1).max(120).optional(),
    stitchFileName: z.string().max(300).optional(),
    // 人物档案 (character profile): body holds 人物特征 （脸型/发型/年龄感）,
    // these two hold the fixed outfit and the prohibitions. Linked into
    // an image/video node, all three texts plus the profile's hung
    // reference pictures are injected into generation (see
    // effectiveRefs / composePrompt).
    outfit: z.string().max(2000).optional(), // 固定服装说明
    prohibitions: z.string().max(2000).optional(), // 禁止项：不瘦脸、不放大眼睛…
    error: z.string().max(2000).optional(),
  })
  .strip();
type Meta = z.infer<typeof metaSchema>;

function parseMeta(raw: string): Meta {
  try {
    const parsed = metaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function isStitchedOutputNode(row: NodeRow): boolean {
  return row.kind === "video" && parseMeta(row.meta).isStitchedOutput === true;
}

/**
 * A copied node (duplicate, next segment) must not inherit a 拼接成片
 * identity: only the node an export actually wrote may claim a chain,
 * or re-export could update the copy instead of the real output.
 */
function stripStitchIdentity(meta: Meta): Meta {
  return {
    ...meta,
    isStitchedOutput: undefined,
    stitchChainKey: undefined,
    stitchedFrom: undefined,
    stitchWidth: undefined,
    stitchHeight: undefined,
    stitchFps: undefined,
    stitchFileName: undefined,
  };
}

/**
 * 手动一致性检查 verdict stored on a result version. overall is the
 * worst checked item （明显不一致 > 轻微漂移 > 一致）; "unchecked" means
 * the model could not judge any item (e.g. the face is not visible).
 * Per-item "unchecked" is 无参考，未检查 — no reference picture/text
 * for that item, so it was never sent for judgement.
 */
const consistencyStatusSchema = z.enum([
  "consistent",
  "minor",
  "major",
  "unchecked",
]);
const consistencyItemOut = z.object({
  key: z.enum(["face", "outfit", "background", "prohibitions"]),
  label: z.string(),
  status: consistencyStatusSchema,
  note: z.string(),
});
const consistencyCheckOut = z.object({
  overall: consistencyStatusSchema,
  summary: z.string(),
  items: z.array(consistencyItemOut),
  /** Reference pictures / profile texts this verdict was judged against. */
  checkedAgainst: z.array(z.string()),
  /** Linked references left out (no picture yet, or past the per-item cap). */
  skipped: z.array(z.string()),
  /** 1 for a picture result, 3 for a video （首/中/尾帧）. */
  frameCount: z.number(),
  /** Which checker judged: 自带视觉模型 or 预设「name」· model. */
  modelName: z.string(),
  checkedAt: z.string(),
});
type ConsistencyCheck = z.infer<typeof consistencyCheckOut>;

/** Parse a version row's stored verdict; anything malformed reads as unchecked. */
function parseConsistencyCheck(row: {
  consistencyCheck: string | null;
  consistencyCheckedAt: Date | null;
}): ConsistencyCheck | null {
  if (!row.consistencyCheck || !row.consistencyCheckedAt) return null;
  try {
    const stored: unknown = JSON.parse(row.consistencyCheck);
    const parsed = consistencyCheckOut.safeParse({
      ...(isRecord(stored) ? stored : {}),
      // Verdicts stored before preset vision models existed were all
      // judged by the built-in vision model — say so, never guess.
      modelName:
        isRecord(stored) && typeof stored.modelName === "string" && stored.modelName
          ? stored.modelName
          : "自带视觉模型",
      checkedAt: row.consistencyCheckedAt.toISOString(),
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * 每版生成参数记录 snapshot, captured when generation starts and stored
 * as JSON on the result version it produced. It records exactly what
 * was sent — final prompt text from the same assembly generation uses,
 * method, model (preset name/model only, never endpoint or key),
 * orientation/duration, seam, prompt sources with their text, linked
 * 人物档案 with their text and hung pictures, and every effective
 * reference in order with 图N send numbering, lock role, source
 * （直连 / 人物档案「x」/ 首帧尾帧） and whether its picture was actually
 * sent. Reference blobKeys are kept server-side only so the panel can
 * later say 原图已删除 / 原图已更换； they are stripped from the output.
 * Uploads, stitch exports and pre-recording versions have no snapshot.
 */
const generationParamsModelStored = z.object({
  kind: z.enum(["builtin", "preset"]),
  label: z.string(),
  presetId: z.number().nullable(),
  presetName: z.string().nullable(),
  presetModel: z.string().nullable(),
});
const generationParamsPromptSourceStored = z.object({
  nodeId: z.number(),
  title: z.string(),
  body: z.string(),
  dialogue: z.string().optional(),
  sound: z.string().optional(),
  negative: z.string().optional(),
  included: z.boolean(),
  note: z.string(),
});
const generationParamsCharacterStored = z.object({
  nodeId: z.number(),
  title: z.string(),
  body: z.string(),
  outfit: z.string().optional(),
  prohibitions: z.string().optional(),
  hungRefs: z.array(
    z.object({
      nodeId: z.number(),
      title: z.string(),
      role: z.string(),
      edgeLabel: z.string(),
      hasImage: z.boolean(),
      blobKey: z.string().nullable(),
      missing: z.boolean(),
    }),
  ),
});
const generationParamsReferenceStored = z.object({
  nodeId: z.number(),
  /** 1-based place in effective order; null for a profile picture already deleted at generation time. */
  linkedIndex: z.number().nullable(),
  /** 图N among pictures actually sent; null when not sent. */
  sendIndex: z.number().nullable(),
  /** 图N in the prompt's lock lines; null when the prompt names no such picture. */
  promptIndex: z.number().nullable(),
  title: z.string(),
  role: z.string(),
  edgeLabel: z.string(),
  source: z.enum(["direct", "character", "frame"]),
  sourceLabel: z.string(),
  characterId: z.number().nullable(),
  characterTitle: z.string().nullable(),
  alsoSources: z.array(z.string()),
  sent: z.boolean(),
  hasImage: z.boolean(),
  hasFile: z.boolean(),
  notSentReason: z.string().nullable(),
  frameOf: z.number().nullable(),
  frameVersionNumber: z.number().nullable(),
  /** Also linked straight into the target (besides any profile). */
  directLinked: z.boolean(),
  directEdgeLabel: z.string(),
  characterLinks: z.array(
    z.object({
      characterId: z.number(),
      characterTitle: z.string(),
      edgeLabel: z.string(),
    }),
  ),
  blobKey: z.string().nullable(),
  contentType: z.string().nullable(),
});
const generationParamsStored = z.object({
  version: z.literal(1),
  capturedAt: z.string(),
  sourceNodeId: z.number(),
  sourceCanvasId: z.number(),
  sourceKind: z.enum(["image", "video"]),
  sourceTitle: z.string(),
  sourceBody: z.string(),
  sourceMeta: metaSchema,
  method: z.enum(["text", "image", "video"]),
  prompt: z.string(),
  model: generationParamsModelStored,
  orientation: z.enum(["square", "landscape", "portrait"]).nullable(),
  durationSec: z.number().nullable(),
  seam: z
    .object({
      mode: z.enum(["one-take", "first-frame", "shot-cut"]),
      label: z.string(),
      prevNodeId: z.number(),
      prevTitle: z.string(),
      edgeLabel: z.string(),
      source: cutSourceSchema.optional(),
      reason: z.string().optional(),
    })
    .nullable(),
  ownBodyIncluded: z.boolean(),
  promptSources: z.array(generationParamsPromptSourceStored),
  characters: z.array(generationParamsCharacterStored),
  references: z.array(generationParamsReferenceStored),
  /** Preset multi-image replies: which returned picture this version is. */
  resultIndex: z.number(),
  imageCount: z.number(),
});
type GenerationParamsStored = z.infer<typeof generationParamsStored>;

/** Parse a stored snapshot; anything malformed reads as no record. */
function parseGenerationParams(
  raw: string | null | undefined,
): GenerationParamsStored | null {
  if (!raw) return null;
  try {
    const parsed = generationParamsStored.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The snapshot as version history shows it: stored facts plus live
 * status — a reference/profile/prompt/previous segment deleted since
 * generation is named as such (title/role kept from the snapshot), a
 * reference picture replaced since is 原图已更换， and prompt/profile/
 * preset edits since generation are flagged instead of silently
 * presenting the current state as what was sent.
 */
const generationParamsOut = z.object({
  capturedAt: z.string(),
  sourceKind: z.enum(["image", "video"]),
  sourceTitle: z.string(),
  method: z.enum(["text", "image", "video"]),
  prompt: z.string(),
  model: generationParamsModelStored.extend({
    presetExists: z.boolean(),
    presetDeleted: z.boolean(),
    presetChanged: z.boolean(),
  }),
  orientation: z.enum(["square", "landscape", "portrait"]).nullable(),
  durationSec: z.number().nullable(),
  /** 段内切镜清单 as recorded at generation (empty for old versions). */
  internalCuts: z.array(internalCutSchema),
  /** 段内无切镜区间 as recorded at generation (empty for old versions). */
  noCutIntervals: z.array(noCutIntervalSchema),
  seam: z
    .object({
      mode: z.enum(["one-take", "first-frame", "shot-cut"]),
      label: z.string(),
      prevNodeId: z.number(),
      prevTitle: z.string(),
      prevExists: z.boolean(),
      prevDeleted: z.boolean(),
      source: cutSourceSchema.nullable(),
      reason: z.string().nullable(),
    })
    .nullable(),
  ownBodyIncluded: z.boolean(),
  promptSources: z.array(
    z.object({
      nodeId: z.number(),
      title: z.string(),
      included: z.boolean(),
      note: z.string(),
      exists: z.boolean(),
      deleted: z.boolean(),
      changed: z.boolean(),
    }),
  ),
  characters: z.array(
    z.object({
      nodeId: z.number(),
      title: z.string(),
      refCount: z.number(),
      missingCount: z.number(),
      exists: z.boolean(),
      deleted: z.boolean(),
      changed: z.boolean(),
    }),
  ),
  references: z.array(
    z.object({
      nodeId: z.number(),
      linkedIndex: z.number().nullable(),
      sendIndex: z.number().nullable(),
      promptIndex: z.number().nullable(),
      title: z.string(),
      role: z.string(),
      source: z.enum(["direct", "character", "frame"]),
      sourceLabel: z.string(),
      alsoSources: z.array(z.string()),
      sent: z.boolean(),
      hasImage: z.boolean(),
      hasFile: z.boolean(),
      notSentReason: z.string().nullable(),
      frameVersionNumber: z.number().nullable(),
      exists: z.boolean(),
      deleted: z.boolean(),
      imageChanged: z.boolean(),
      roleChanged: z.boolean(),
      currentTitle: z.string().nullable(),
    }),
  ),
  resultIndex: z.number(),
  imageCount: z.number(),
});
type GenerationParamsOut = z.infer<typeof generationParamsOut>;

/** Remap a snapshot's node ids onto a duplicated canvas's copies. */
function remapGenerationParams(
  raw: string | null,
  idMap: Map<number, number>,
  canvasId: number,
): string | null {
  const params = parseGenerationParams(raw);
  if (!params) return raw;
  const mapId = (id: number) => idMap.get(id) ?? id;
  const remapped: GenerationParamsStored = {
    ...params,
    sourceNodeId: mapId(params.sourceNodeId),
    sourceCanvasId: canvasId,
    promptSources: params.promptSources.map((p) => ({
      ...p,
      nodeId: mapId(p.nodeId),
    })),
    characters: params.characters.map((c) => ({
      ...c,
      nodeId: mapId(c.nodeId),
      hungRefs: c.hungRefs.map((r) => ({ ...r, nodeId: mapId(r.nodeId) })),
    })),
    references: params.references.map((r) => ({
      ...r,
      nodeId: mapId(r.nodeId),
      characterId: r.characterId != null ? mapId(r.characterId) : null,
      frameOf: r.frameOf != null ? mapId(r.frameOf) : null,
      characterLinks: r.characterLinks.map((l) => ({
        ...l,
        characterId: mapId(l.characterId),
      })),
    })),
    seam: params.seam
      ? { ...params.seam, prevNodeId: mapId(params.seam.prevNodeId) }
      : null,
  };
  return JSON.stringify(remapped);
}

const nodeOut = z.object({
  id: z.number(),
  canvasId: z.number(),
  kind: kindSchema,
  title: z.string(),
  body: z.string(),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  z: z.number(),
  status: statusSchema,
  mediaUrl: z.string().nullable(),
  contentType: z.string().nullable(),
  /** Saved result versions on this node (0 for non-generation nodes). */
  versionCount: z.number(),
  /** Version number mediaUrl currently points at, null when no result. */
  currentVersionNumber: z.number().nullable(),
  /**
   * Manual consistency verdict of the CURRENT version only (card chip);
   * null when that version was never checked. Older versions keep
   * their own verdicts in version history.
   */
  currentConsistency: z
    .object({
      overall: consistencyStatusSchema,
      versionNumber: z.number(),
      checkedAt: z.string(),
    })
    .nullable(),
  meta: metaSchema,
  updatedAt: z.string(),
});

const versionMethodSchema = z.enum([
  "text",
  "image",
  "video",
  "upload",
  "existing",
  "stitch",
]);
type VersionMethod = z.infer<typeof versionMethodSchema>;

const versionOut = z.object({
  id: z.number(),
  versionNumber: z.number(),
  mediaUrl: z.string(),
  contentType: z.string().nullable(),
  method: versionMethodSchema,
  modelName: z.string(),
  createdAt: z.string(),
  isCurrent: z.boolean(),
  /** 手动一致性检查结论 for this version, null when never checked. */
  consistency: consistencyCheckOut.nullable(),
  /**
   * 每版生成参数记录 for this version, null for uploads, stitch
   * exports and versions generated before recording existed.
   */
  generationParams: generationParamsOut.nullable(),
});

const edgeOut = z.object({
  id: z.number(),
  fromId: z.number(),
  toId: z.number(),
  label: z.string(),
  sortOrder: z.number(),
});

const referenceGroupMemberOut = z.object({
  id: z.number(),
  nodeId: z.number(),
  sortOrder: z.number(),
  /** False when the reference node was deleted after joining the group. */
  exists: z.boolean(),
  title: z.string(),
  role: z.string(),
  kind: kindSchema.nullable(),
  mediaUrl: z.string().nullable(),
  hasImage: z.boolean(),
});

const referenceGroupOut = z.object({
  id: z.number(),
  canvasId: z.number(),
  title: z.string(),
  members: z.array(referenceGroupMemberOut),
  updatedAt: z.string(),
});

type NodeRow = typeof schema.nodes.$inferSelect;

async function toNodeOut(
  ctx: Ctx,
  row: NodeRow,
  versionInfo: {
    count: number;
    currentNumber: number | null;
    currentConsistency?: z.infer<typeof nodeOut>["currentConsistency"];
  } = {
    count: 0,
    currentNumber: null,
  },
): Promise<z.infer<typeof nodeOut>> {
  return {
    id: row.id,
    canvasId: row.canvasId,
    kind: row.kind,
    title: row.title,
    body: row.body,
    x: row.x,
    y: row.y,
    w: row.w,
    h: row.h,
    z: row.z,
    status: row.status,
    mediaUrl: row.blobKey ? await ctx.blobs.getUrl(row.blobKey) : null,
    contentType: row.contentType,
    versionCount: versionInfo.count,
    currentVersionNumber: versionInfo.currentNumber,
    currentConsistency: versionInfo.currentConsistency ?? null,
    meta: parseMeta(row.meta),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Live node only: a soft-deleted node is gone as far as the canvas is concerned. */
async function getNode(ctx: Ctx, id: number): Promise<NodeRow> {
  const row = await getNodeIncludingDeleted(ctx, id);
  if (!row || row.deletedAt) throw new Error("节点不存在，可能已被删除");
  return row;
}

/** Node row even in the trash (restore/purge, late generation write-back). */
async function getNodeIncludingDeleted(
  ctx: Ctx,
  id: number,
): Promise<NodeRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.nodes)
    .where(eq(schema.nodes.id, id))
    .limit(1);
  return rows[0] ?? null;
}

type CanvasRow = typeof schema.canvases.$inferSelect;

const canvasOut = z.object({
  id: z.number(),
  title: z.string(),
  nodeCount: z.number(),
  updatedAt: z.string(),
});

async function resolveCanvas(ctx: Ctx, canvasId?: number): Promise<CanvasRow> {
  const db = ctx.db<typeof schema>();
  const rows =
    canvasId != null
      ? await db.select().from(schema.canvases).where(eq(schema.canvases.id, canvasId)).limit(1)
      : await db.select().from(schema.canvases).orderBy(asc(schema.canvases.id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error(canvasId != null ? "这张画布不存在，可能已被删除" : "还没有画布");
  return row;
}

async function touchCanvas(ctx: Ctx, canvasId: number) {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.canvases)
    .set({ updatedAt: new Date() })
    .where(eq(schema.canvases.id, canvasId));
}

/**
 * Duplicated canvases share media blobs, and every saved result version
 * references its blob too; only delete a blob once no node and no
 * version uses it, so deleting one version (or one canvas copy) can
 * never pull the file out from under another version.
 */
async function deleteBlobIfUnreferenced(ctx: Ctx, key: string | null | undefined) {
  if (!key) return;
  const db = ctx.db<typeof schema>();
  const nodeRefs = await db
    .select({ id: schema.nodes.id })
    .from(schema.nodes)
    .where(eq(schema.nodes.blobKey, key))
    .limit(1);
  if (nodeRefs.length > 0) return;
  const versionRefs = await db
    .select({ id: schema.nodeResultVersions.id })
    .from(schema.nodeResultVersions)
    .where(eq(schema.nodeResultVersions.blobKey, key))
    .limit(1);
  if (versionRefs.length === 0) await ctx.blobs.delete(key).catch(() => undefined);
}

type VersionRow = typeof schema.nodeResultVersions.$inferSelect;

/** Live saved versions of a node, oldest first （第1版 → 最新版）. */
async function versionsOf(ctx: Ctx, nodeId: number): Promise<VersionRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.nodeResultVersions)
    .where(
      and(
        eq(schema.nodeResultVersions.nodeId, nodeId),
        isNull(schema.nodeResultVersions.deletedAt),
      ),
    )
    .orderBy(
      asc(schema.nodeResultVersions.versionNumber),
      asc(schema.nodeResultVersions.id),
    );
}

/** Every version row including trash-held ones (purge / sequence checks). */
async function allVersionsOf(ctx: Ctx, nodeId: number): Promise<VersionRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.nodeResultVersions)
    .where(eq(schema.nodeResultVersions.nodeId, nodeId))
    .orderBy(
      asc(schema.nodeResultVersions.versionNumber),
      asc(schema.nodeResultVersions.id),
    );
}

/**
 * Append a successful result as the node's new current version. The old
 * current version stays saved and restorable; nothing is overwritten,
 * auto-cleaned, or capped. nodes.blobKey/contentType are repointed at
 * the new version in the same write, so every existing reader (card,
 * panel, frame extraction, convert-to-reference, reference feeding)
 * follows the current version. Callers invalidate queries.
 *
 * A node that somehow holds a result with no version rows yet (created
 * before version history by a path the migration could not see) gets
 * that result recorded first as an "existing" version, so appending
 * can never silently drop it.
 */
async function appendResultVersion(
  ctx: Ctx,
  nodeId: number,
  input: {
    blobKey: string;
    contentType: string | null;
    method: VersionMethod;
    modelName: string;
    metaPatch?: Partial<Meta>;
    /** 生成参数快照 captured at generation start; null for upload/stitch. */
    generationParams?: GenerationParamsStored | null;
  },
): Promise<{ versionId: number; versionNumber: number; versionCount: number }> {
  const db = ctx.db<typeof schema>();
  // A result that lands after its node was deleted is kept on the
  // trashed node (restoring the node reveals it); only a purge makes
  // the write-back fail. Version numbers never reuse a trashed number.
  const node = await getNodeIncludingDeleted(ctx, nodeId);
  if (!node) throw new Error("节点不存在，可能已被彻底删除");
  const existing = await versionsOf(ctx, nodeId);
  const allExisting = await allVersionsOf(ctx, nodeId);
  let seq = Math.max(
    node.resultVersionSeq,
    allExisting.reduce((m, v) => Math.max(m, v.versionNumber), 0),
  );
  let backfilled = 0;
  if (
    allExisting.length === 0 &&
    node.blobKey &&
    node.blobKey !== input.blobKey &&
    (node.kind === "image" || node.kind === "video")
  ) {
    seq += 1;
    await db.insert(schema.nodeResultVersions).values({
      nodeId,
      versionNumber: seq,
      blobKey: node.blobKey,
      contentType: node.contentType,
      method: "existing",
      modelName: "",
      createdAt: node.updatedAt,
    });
    backfilled = 1;
  }
  seq += 1;
  const [inserted] = await db
    .insert(schema.nodeResultVersions)
    .values({
      nodeId,
      versionNumber: seq,
      blobKey: input.blobKey,
      contentType: input.contentType,
      method: input.method,
      modelName: input.modelName,
      generationParams: input.generationParams
        ? JSON.stringify(input.generationParams)
        : null,
    })
    .returning({ id: schema.nodeResultVersions.id });
  if (!inserted) throw new Error("保存生成结果版本失败");
  const meta: Meta = { ...parseMeta(node.meta), ...(input.metaPatch ?? {}) };
  if (!input.metaPatch || !("error" in input.metaPatch)) meta.error = undefined;
  await db
    .update(schema.nodes)
    .set({
      blobKey: input.blobKey,
      contentType: input.contentType,
      currentVersionId: inserted.id,
      resultVersionSeq: seq,
      status: "done",
      meta: JSON.stringify(meta),
      updatedAt: new Date(),
    })
    .where(eq(schema.nodes.id, nodeId));
  await touchCanvas(ctx, node.canvasId);
  return {
    versionId: inserted.id,
    versionNumber: seq,
    versionCount: existing.length + backfilled + 1,
  };
}

/**
 * Incoming edges + their source nodes in persisted link order
 * (edges.sortOrder, creation order as tiebreak): reference/image edges
 * in this order are 图1、图2、图3… in the panel, the composed prompt,
 * built-in and preset generation, and segment copying alike.
 */
async function incomingRefs(ctx: Ctx, nodeId: number) {
  const db = ctx.db<typeof schema>();
  const incoming = await db
    .select()
    .from(schema.edges)
    .where(
      and(eq(schema.edges.toId, nodeId), isNull(schema.edges.deletedAt)),
    )
    .orderBy(asc(schema.edges.sortOrder), asc(schema.edges.id));
  const refs: { edge: typeof schema.edges.$inferSelect; node: NodeRow }[] = [];
  for (const edge of incoming) {
    const node = await getNodeIncludingDeleted(ctx, edge.fromId);
    if (node && !node.deletedAt) refs.push({ edge, node });
  }
  return refs;
}

type IncomingRef = Awaited<ReturnType<typeof incomingRefs>>[number];

function refRole(r: IncomingRef): string {
  return parseMeta(r.node.meta).role || r.edge.label || "自由参考";
}

/**
 * A first frame is only "specified" when a reference/image node linked into
 * this segment carries the 首帧 or 尾帧 job (by its lock role or the edge
 * label — an extracted tail frame is role 尾帧, edge label 首帧).
 */
function isFirstFrameRef(r: IncomingRef): boolean {
  if (r.node.kind !== "reference" && r.node.kind !== "image") return false;
  const role = refRole(r);
  return role === "首帧" || role === "尾帧" || r.edge.label === "首帧" || r.edge.label === "尾帧";
}

// ── 人物档案 (character profiles) ────────────────────────────────────────
//
// A profile node (kind "character") hangs reference pictures
// (reference/image → character, in persisted link order, each keeping
// its lock role) and carries the person's text rules: 人物特征 in body,
// 固定服装 in meta.outfit, 禁止项 in meta.prohibitions. Linking the
// profile into an image/video node (character → target) injects both
// halves into generation. effectiveRefs below is the ONE resolver
// every generation path reads — composePrompt lock lines and profile
// text, the background payload's picture list, preset 图生图
// attachments, the generation preview, the queue precheck and
// storyboard planning — so the profile can never be honored by one
// path and silently dropped by another.
//
// Order rule: the target's own first/tail-frame references stay in
// front （图1首帧）, then each linked profile's hung pictures in
// profile-internal order (several profiles in their link order into
// the target), then the target's other direct references. The same
// picture reached twice (hung on a profile and also linked directly,
// or hung on two profiles) is sent once, at its earliest place, with
// every source recorded for the preview. A hung picture whose node
// was deleted is reported as missing (skipped with a warning, never
// silently); one without an image file yet stays listed so surfaces
// can warn, but compose/send paths skip it and numbering follows the
// pictures actually sent.

interface CharacterProfileInfo {
  /** The character → target edge. */
  edge: IncomingRef["edge"];
  node: NodeRow;
  /** Live hung reference/image pictures, in profile-internal order. */
  refs: IncomingRef[];
  /** Hung pictures whose node is in the trash: skipped, but named. */
  missing: {
    nodeId: number;
    title: string;
    role: string;
    edgeLabel: string;
    blobKey: string | null;
    contentType: string | null;
  }[];
}

interface EffectiveRef extends IncomingRef {
  source: "direct" | "character";
  /** The profile this picture came through (source === "character"). */
  character?: NodeRow;
  /** Other places the same picture is also linked from （直连 / 档案「x」）. */
  alsoSources: string[];
}

interface EffectiveRefs {
  refs: EffectiveRef[];
  profiles: CharacterProfileInfo[];
  /** Deleted hung pictures across all linked profiles. */
  missing: {
    character: NodeRow;
    nodeId: number;
    title: string;
    role: string;
    edgeLabel: string;
    blobKey: string | null;
    contentType: string | null;
  }[];
}

function characterName(node: NodeRow): string {
  return node.title || "人物档案";
}

/** The profile's text rules, or null when it carries no text at all. */
function characterTextLines(node: NodeRow): string[] {
  const meta = parseMeta(node.meta);
  const lines: string[] = [];
  if (node.body.trim()) lines.push(`人物特征：${node.body.trim()}`);
  if (meta.outfit?.trim()) lines.push(`固定服装：${meta.outfit.trim()}`);
  if (meta.prohibitions?.trim()) lines.push(`禁止项：${meta.prohibitions.trim()}`);
  return lines;
}

function hasCharacterText(node: NodeRow): boolean {
  return characterTextLines(node).length > 0;
}

async function characterProfilesOf(
  ctx: Ctx,
  refs: IncomingRef[],
): Promise<CharacterProfileInfo[]> {
  const db = ctx.db<typeof schema>();
  const profiles: CharacterProfileInfo[] = [];
  for (const r of refs) {
    if (r.node.kind !== "character") continue;
    // Include soft-deleted hung edges: deleting a hung picture
    // soft-deletes its edges under the same deletion record, and that
    // picture must surface as missing (warned + skipped), while an
    // edge the user disconnected on purpose (its own record, picture
    // still live or deleted later) stays quietly gone.
    const hungEdges = await db
      .select()
      .from(schema.edges)
      .where(eq(schema.edges.toId, r.node.id))
      .orderBy(asc(schema.edges.sortOrder), asc(schema.edges.id));
    const hung: IncomingRef[] = [];
    const missing: CharacterProfileInfo["missing"] = [];
    for (const edge of hungEdges) {
      const node = await getNodeIncludingDeleted(ctx, edge.fromId);
      if (!node) continue;
      if (node.kind !== "reference" && node.kind !== "image") continue;
      if (node.deletedAt) {
        const deletedWithNode =
          !edge.deletedAt ||
          (edge.deletionRecordId != null &&
            edge.deletionRecordId === node.deletionRecordId);
        if (
          deletedWithNode &&
          !missing.some((m) => m.nodeId === node.id) &&
          !hung.some((h) => h.node.id === node.id)
        ) {
          missing.push({
            nodeId: node.id,
            title: node.title || "参考图",
            role: parseMeta(node.meta).role || edge.label || "自由参考",
            edgeLabel: edge.label,
            blobKey: node.blobKey,
            contentType: node.contentType,
          });
        }
      } else if (!edge.deletedAt) {
        hung.push({ edge, node });
      }
    }
    profiles.push({ edge: r.edge, node: r.node, refs: hung, missing });
  }
  return profiles;
}

async function effectiveRefs(
  ctx: Ctx,
  nodeId: number,
  refs?: IncomingRef[],
): Promise<EffectiveRefs> {
  const incoming = refs ?? (await incomingRefs(ctx, nodeId));
  const profiles = await characterProfilesOf(ctx, incoming);
  const direct = incoming.filter(
    (r) => r.node.kind === "reference" || r.node.kind === "image",
  );
  const candidates: EffectiveRef[] = [
    ...direct
      .filter(isFirstFrameRef)
      .map((r) => ({ ...r, source: "direct" as const, alsoSources: [] })),
    ...profiles.flatMap((p) =>
      p.refs.map((r) => ({
        ...r,
        source: "character" as const,
        character: p.node,
        alsoSources: [] as string[],
      })),
    ),
    ...direct
      .filter((r) => !isFirstFrameRef(r))
      .map((r) => ({ ...r, source: "direct" as const, alsoSources: [] })),
  ];
  const seen = new Map<number, EffectiveRef>();
  const ordered: EffectiveRef[] = [];
  for (const candidate of candidates) {
    const kept = seen.get(candidate.node.id);
    if (kept) {
      const label =
        candidate.source === "direct"
          ? "直连"
          : `档案「${characterName(candidate.character as NodeRow)}」`;
      if (!kept.alsoSources.includes(label)) kept.alsoSources.push(label);
      continue;
    }
    seen.set(candidate.node.id, candidate);
    ordered.push(candidate);
  }
  return {
    refs: ordered,
    profiles,
    missing: profiles.flatMap((p) =>
      p.missing.map((m) => ({ character: p.node, ...m })),
    ),
  };
}

/** Provenance suffix for prompt/preview lines naming where a picture came from. */
function effectiveRefSourceText(r: EffectiveRef): string {
  const parts: string[] = [];
  if (r.source === "character" && r.character) {
    parts.push(`来自人物档案「${characterName(r.character)}」`);
  }
  if (r.alsoSources.length > 0) {
    parts.push(
      r.source === "direct"
        ? `也在${r.alsoSources.join("、")}里，只发送一次`
        : `也${r.alsoSources.join("、")}，只发送一次`,
    );
  }
  return parts.length ? `，${parts.join("，")}` : "";
}

function hasImageFile(node: NodeRow): boolean {
  return !!node.blobKey && !!node.contentType?.startsWith("image/");
}

// ── 手动一致性检查 (manual consistency check) ─────────────────────────────
//
// One selection rule, mirrored by the client panel (which supplies the
// picture bytes, like preset 图生图 — the blob store has no server-side
// byte read): from the effective references （人物档案 + 直连， first/
// tail frames excluded by their role), the 锁脸/锁服装/锁背景 pictures
// that actually have an image, at most two per item, in effective
// order. 固定服装/禁止项 text from linked profiles can stand in for
// the outfit/prohibitions items; face and background need a picture.
// An item with no reference is 无参考，未检查 and is never judged.

type ConsistencyItemKey = "face" | "outfit" | "background" | "prohibitions";

const CONSISTENCY_ITEMS: { key: ConsistencyItemKey; label: string }[] = [
  { key: "face", label: "脸" },
  { key: "outfit", label: "服装" },
  { key: "background", label: "背景" },
  { key: "prohibitions", label: "禁止项" },
];

function consistencyCategoryOf(
  role: string,
): "face" | "outfit" | "background" | null {
  if (role.includes("锁脸")) return "face";
  if (role.includes("锁服装")) return "outfit";
  if (role.includes("锁背景")) return "background";
  return null;
}

interface ConsistencyPlan {
  /** Reference pictures to send, in effective order (≤2 per item). */
  refs: { ref: EffectiveRef; category: "face" | "outfit" | "background" }[];
  /** Which items have something to judge against. */
  checkable: Record<ConsistencyItemKey, boolean>;
  checkedAgainst: string[];
  skipped: string[];
  /** Linked profiles' text rules, for the judging prompt. */
  profileTexts: { name: string; lines: string[] }[];
  /** Why the check cannot run at all; null when it can. */
  blockedReason: string | null;
}

function consistencyPlan(eff: EffectiveRefs): ConsistencyPlan {
  const perCategory = { face: 0, outfit: 0, background: 0 };
  const refs: ConsistencyPlan["refs"] = [];
  const skipped: string[] = [];
  let lockRefCount = 0;
  let lockRefWithoutImage = 0;
  for (const ref of eff.refs) {
    const category = consistencyCategoryOf(refRole(ref));
    if (!category) continue;
    lockRefCount += 1;
    const role = refRole(ref);
    const title = ref.node.title || "参考图";
    if (!hasImageFile(ref.node)) {
      lockRefWithoutImage += 1;
      skipped.push(`${role}参考「${title}」还没有图，未参与比对`);
      continue;
    }
    if (perCategory[category] >= 2) {
      skipped.push(
        `${role}参考「${title}」未参与比对（每项最多比对2张，已用排在前面的）`,
      );
      continue;
    }
    perCategory[category] += 1;
    refs.push({ ref, category });
  }
  const profileTexts = eff.profiles
    .map((p) => ({ name: characterName(p.node), lines: characterTextLines(p.node) }))
    .filter((p) => p.lines.length > 0);
  const hasOutfitText = eff.profiles.some((p) =>
    parseMeta(p.node.meta).outfit?.trim(),
  );
  const hasProhibitions = eff.profiles.some((p) =>
    parseMeta(p.node.meta).prohibitions?.trim(),
  );
  const checkable: Record<ConsistencyItemKey, boolean> = {
    face: perCategory.face > 0,
    outfit: perCategory.outfit > 0 || hasOutfitText,
    background: perCategory.background > 0,
    prohibitions: hasProhibitions,
  };
  const checkedAgainst = [
    ...refs.map(
      ({ ref }) =>
        `${refRole(ref)}「${ref.node.title || "参考图"}」${
          ref.source === "character" && ref.character
            ? `（人物档案「${characterName(ref.character)}」）`
            : "（直连）"
        }`,
    ),
    ...eff.profiles
      .filter((p) => parseMeta(p.node.meta).outfit?.trim())
      .map((p) => `人物档案「${characterName(p.node)}」固定服装文字`),
    ...eff.profiles
      .filter((p) => parseMeta(p.node.meta).prohibitions?.trim())
      .map((p) => `人物档案「${characterName(p.node)}」禁止项`),
  ];
  let blockedReason: string | null = null;
  if (!Object.values(checkable).some(Boolean)) {
    if (eff.profiles.length === 0 && lockRefCount === 0) {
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
  return { refs, checkable, checkedAgainst, skipped, profileTexts, blockedReason };
}

/** Next free position among edges linked into a node (new links go last). */
async function nextEdgeSortOrder(ctx: Ctx, toId: number): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ sortOrder: schema.edges.sortOrder })
    .from(schema.edges)
    .where(
      and(eq(schema.edges.toId, toId), isNull(schema.edges.deletedAt)),
    );
  return rows.reduce((m, r) => Math.max(m, r.sortOrder), -1) + 1;
}

/**
 * Insert one edge. Without an explicit sortOrder it lands at the end of
 * the target's incoming list, so a hand-made link becomes the last 图N.
 * Callers copying an ordered set insert in that order and inherit it.
 */
async function insertEdge(
  ctx: Ctx,
  fromId: number,
  toId: number,
  label: string,
  sortOrder?: number,
): Promise<number> {
  const db = ctx.db<typeof schema>();
  // Re-creating a link that sits in the trash resurrects that very edge
  // (its trash entry is settled as restored) instead of stacking a
  // duplicate pair; an already-live identical link is reused as-is.
  const pairRows = await db
    .select()
    .from(schema.edges)
    .where(
      and(eq(schema.edges.fromId, fromId), eq(schema.edges.toId, toId)),
    )
    .orderBy(asc(schema.edges.id));
  const live = pairRows.find((e) => !e.deletedAt);
  if (live) return live.id;
  const trashed = pairRows.find((e) => e.deletedAt);
  if (trashed) {
    await db
      .update(schema.edges)
      .set({
        label,
        sortOrder: sortOrder ?? (await nextEdgeSortOrder(ctx, toId)),
        deletedAt: null,
        deletionRecordId: null,
      })
      .where(eq(schema.edges.id, trashed.id));
    if (trashed.deletionRecordId != null) {
      await db
        .update(schema.deletionRecords)
        .set({ restoredAt: new Date() })
        .where(
          and(
            eq(schema.deletionRecords.id, trashed.deletionRecordId),
            eq(schema.deletionRecords.kind, "edge"),
            isNull(schema.deletionRecords.restoredAt),
            isNull(schema.deletionRecords.purgedAt),
          ),
        );
    }
    return trashed.id;
  }
  const [inserted] = await db
    .insert(schema.edges)
    .values({
      fromId,
      toId,
      label,
      sortOrder: sortOrder ?? (await nextEdgeSortOrder(ctx, toId)),
    })
    .returning({ id: schema.edges.id });
  if (!inserted) throw new Error("连线失败");
  return inserted.id;
}

/** Compact a target's incoming sortOrders to 0..n-1, keeping the order. */
async function renormalizeIncoming(ctx: Ctx, toId: number) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.edges)
    .where(
      and(eq(schema.edges.toId, toId), isNull(schema.edges.deletedAt)),
    )
    .orderBy(asc(schema.edges.sortOrder), asc(schema.edges.id));
  for (const [i, edge] of rows.entries()) {
    if (edge.sortOrder !== i) {
      await db
        .update(schema.edges)
        .set({ sortOrder: i })
        .where(eq(schema.edges.id, edge.id));
    }
  }
}

/**
 * Rewrite the reference/image order of a target to exactly
 * orderedEdgeIds. The edges keep the sortOrder slots reference edges
 * already occupied (extended past the end when new links joined), so
 * prompt/video links into the same node keep their places and only the
 * 图1、图2、图3… sequence changes.
 */
async function assignReferenceOrder(
  ctx: Ctx,
  toId: number,
  orderedEdgeIds: number[],
) {
  const db = ctx.db<typeof schema>();
  const incoming = await db
    .select()
    .from(schema.edges)
    .where(
      and(eq(schema.edges.toId, toId), isNull(schema.edges.deletedAt)),
    )
    .orderBy(asc(schema.edges.sortOrder), asc(schema.edges.id));
  const byId = new Map(incoming.map((e) => [e.id, e]));
  const refSlots: number[] = [];
  for (const edge of incoming) {
    const source = await db
      .select({ kind: schema.nodes.kind, deletedAt: schema.nodes.deletedAt })
      .from(schema.nodes)
      .where(eq(schema.nodes.id, edge.fromId))
      .limit(1);
    if (
      !source[0]?.deletedAt &&
      (source[0]?.kind === "reference" || source[0]?.kind === "image")
    ) {
      refSlots.push(edge.sortOrder);
    }
  }
  refSlots.sort((a, b) => a - b);
  let nextSlot = incoming.reduce((m, e) => Math.max(m, e.sortOrder), -1) + 1;
  while (refSlots.length < orderedEdgeIds.length) refSlots.push(nextSlot++);
  for (const [i, edgeId] of orderedEdgeIds.entries()) {
    const slot = refSlots[i];
    if (slot == null || !byId.has(edgeId)) continue;
    if (byId.get(edgeId)?.sortOrder !== slot) {
      await db
        .update(schema.edges)
        .set({ sortOrder: slot })
        .where(eq(schema.edges.id, edgeId));
    }
  }
}

// ── 分段拼接导出： chain resolution ─────────────────────────────────────
//
// A chain is the 接上一段 edges between video segment nodes on one
// canvas. 拼接成片 output nodes are excluded even if someone hand-links
// one, so an output can never be mistaken for a segment of its own
// chain. From any segment the whole chain is resolved head→tail; a fork
// (one segment feeding several next segments) or a merge (several
// feeding one) is never silently resolved — the caller must pass the
// path the user picked in the panel — and a cycle blocks export until
// the links are tidied. Nothing here writes: opening the panel or
// failing validation creates no nodes.

interface StitchChain {
  canvasId: number;
  segments: NodeRow[];
  chainKey: string;
}

async function resolveStitchChain(
  ctx: Ctx,
  nodeId: number,
  pathNodeIds?: number[],
  purpose: "stitch" | "queue" = "stitch",
): Promise<StitchChain> {
  const start = await getNode(ctx, nodeId);
  if (start.kind !== "video")
    throw new Error(
      purpose === "queue"
        ? "批量生成队列只能用在视频段节点上"
        : "拼接导出只能用在视频段节点上",
    );
  const db = ctx.db<typeof schema>();
  const canvasNodes = (
    await db
      .select()
      .from(schema.nodes)
      .where(eq(schema.nodes.canvasId, start.canvasId))
      .orderBy(asc(schema.nodes.id))
  ).filter((n) => !n.deletedAt);
  const nodeById = new Map(canvasNodes.map((n) => [n.id, n]));
  const segmentById = new Map(
    canvasNodes
      .filter((n) => n.kind === "video" && !isStitchedOutputNode(n))
      .map((n) => [n.id, n]),
  );

  // Starting from a 拼接成片 node re-exports its source chain.
  let anchorId = start.id;
  if (isStitchedOutputNode(start)) {
    const sourceIds = (parseMeta(start.meta).stitchedFrom ?? [])
      .map((s) => s.nodeId)
      .filter((id) => segmentById.has(id));
    const first = sourceIds[0];
    if (first == null) {
      throw new Error(
        purpose === "queue"
          ? "这个拼接成片的原分段已经不在画布上了，不能整链排队生成。"
          : "这个拼接成片的原分段已经不在画布上了，不能重新拼接；当前成片还可以直接下载。",
      );
    }
    anchorId = first;
  }

  const edgeRows = (
    await db.select().from(schema.edges).orderBy(asc(schema.edges.id))
  ).filter((e) => !e.deletedAt);
  const nextOf = new Map<number, number[]>();
  const prevOf = new Map<number, number[]>();
  for (const edge of edgeRows) {
    if (edge.label !== "接上一段") continue;
    if (!segmentById.has(edge.fromId) || !segmentById.has(edge.toId)) continue;
    const next = nextOf.get(edge.fromId) ?? [];
    if (!next.includes(edge.toId)) next.push(edge.toId);
    nextOf.set(edge.fromId, next);
    const prev = prevOf.get(edge.toId) ?? [];
    if (!prev.includes(edge.fromId)) prev.push(edge.fromId);
    prevOf.set(edge.toId, prev);
  }

  // The connected component around the anchor (undirected reachability).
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
  const titleOf = (id: number) => nodeById.get(id)?.title || "未命名视频段";

  // Cycle check (directed DFS) inside the component.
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
    throw new Error(
      purpose === "queue"
        ? `这条链成环了：${names}。先删掉多余的「接上一段」连线，把顺序理成一条直线再排队生成；没有排队，也没有启动任何一段。`
        : `这条链成环了：${names}。先删掉多余的「接上一段」连线，把顺序理成一条直线再拼接；没有拼接，也没有建节点。`,
    );
  }

  const forks = [...component].filter((id) => (nextOf.get(id)?.length ?? 0) > 1);
  const merges = [...component].filter((id) => (prevOf.get(id)?.length ?? 0) > 1);

  let orderedIds: number[];
  if (pathNodeIds && pathNodeIds.length > 0) {
    // The user picked a route through a fork/merge in the panel: it must
    // be a real, complete head→tail path through this chain.
    if (pathNodeIds.length > 50)
      throw new Error(purpose === "queue" ? "一次最多排队 50 段" : "一次最多拼接 50 段");
    if (new Set(pathNodeIds).size !== pathNodeIds.length) {
      throw new Error(
        purpose === "queue"
          ? "所选路径里有重复的分段，先整理连线再排队"
          : "所选路径里有重复的分段，先整理连线再拼接",
      );
    }
    if (!pathNodeIds.includes(anchorId)) {
      throw new Error(
        purpose === "queue"
          ? "所选路径没有经过当前这一段，重新选一条路径再排队"
          : "所选路径没有经过当前这一段，重新选一条路径再拼接",
      );
    }
    for (const id of pathNodeIds) {
      if (!component.has(id) || !segmentById.has(id)) {
        throw new Error("所选路径里有不属于这条链的节点，刷新后再选");
      }
    }
    for (let i = 0; i + 1 < pathNodeIds.length; i++) {
      const from = pathNodeIds[i] as number;
      const to = pathNodeIds[i + 1] as number;
      if (!(nextOf.get(from) ?? []).includes(to)) {
        throw new Error(
          `「${titleOf(from)}」和「${titleOf(to)}」之间没有「接上一段」连线，所选路径不成立`,
        );
      }
    }
    const first = pathNodeIds[0] as number;
    const last = pathNodeIds[pathNodeIds.length - 1] as number;
    if ((prevOf.get(first)?.length ?? 0) > 0 || (nextOf.get(last)?.length ?? 0) > 0) {
      throw new Error(
        "所选路径没有从链头走到链尾，会漏掉分段。选一条完整的路径，或先整理连线再拼接。",
      );
    }
    orderedIds = pathNodeIds;
  } else if (forks.length > 0 || merges.length > 0) {
    const parts: string[] = [];
    for (const id of forks) {
      const names = (nextOf.get(id) ?? []).map((n) => `「${titleOf(n)}」`).join("、");
      parts.push(`「${titleOf(id)}」后面分叉接了 ${names}`);
    }
    for (const id of merges) {
      const names = (prevOf.get(id) ?? []).map((n) => `「${titleOf(n)}」`).join("、");
      parts.push(`「${titleOf(id)}」前面有 ${names} 一起接进来`);
    }
    throw new Error(
      purpose === "queue"
        ? `这条链顺序不唯一：${parts.join("；")}。请在队列区选一条路径再排队，或先整理「接上一段」连线；没有排队，也没有启动任何一段。`
        : `这条链顺序不唯一：${parts.join("；")}。请在拼接区选一条路径再导出，或先整理「接上一段」连线；没有拼接，也没有建节点。`,
    );
  } else {
    let head = anchorId;
    while ((prevOf.get(head)?.length ?? 0) === 1) {
      head = (prevOf.get(head) as number[])[0] as number;
    }
    orderedIds = [];
    let current: number | undefined = head;
    while (current != null) {
      orderedIds.push(current);
      current = (nextOf.get(current) ?? [])[0];
    }
  }

  const segments = orderedIds
    .map((id) => segmentById.get(id))
    .filter((n): n is NodeRow => !!n);
  if (segments.length === 0)
    throw new Error(purpose === "queue" ? "没有找到可排队的视频段" : "没有找到可拼接的视频段");
  if (segments.length > 50)
    throw new Error(
      purpose === "queue"
        ? "一次最多排队 50 段，先拆成两条链再排队"
        : "一次最多拼接 50 段，先拆成两条链再导出",
    );
  return {
    canvasId: start.canvasId,
    segments,
    chainKey: orderedIds.join("-"),
  };
}

/** The node's current result file, following version restores. */
async function currentVideoResult(
  ctx: Ctx,
  node: NodeRow,
): Promise<{
  blobKey: string | null;
  contentType: string | null;
  versionNumber: number | null;
}> {
  const versions = await versionsOf(ctx, node.id);
  const current = versions.find((v) => v.id === node.currentVersionId);
  if (current) {
    return {
      blobKey: current.blobKey,
      contentType: current.contentType,
      versionNumber: current.versionNumber,
    };
  }
  return {
    blobKey: node.blobKey,
    contentType: node.contentType,
    versionNumber: null,
  };
}

/** Chains currently being stitched in this process (double-click guard). */
const stitchInFlight = new Set<string>();

function stitchFileName(headTitle: string, durationSec: number): string {
  const clean =
    headTitle
      .replace(/[\\/:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60) || "视频";
  const seconds = Number.isInteger(durationSec)
    ? String(durationSec)
    : durationSec.toFixed(1);
  return `${clean}-拼接成片-${seconds}秒.mp4`;
}

// ── Reference groups （参考图组） ─────────────────────────────────────────
//
// A group is a named, ordered set of reference nodes on one canvas —
// the 人物/服装/背景三视图 the user links into every image/video node
// by hand today. Applying a group links its members into a target in
// group order (roles read live from each reference node), reuses links
// that already exist, keeps group-external first/tail frames in front
// and other group-external references after the group, and skips (with
// a report) members whose reference node was deleted.

type ReferenceGroupRow = typeof schema.referenceGroups.$inferSelect;
type ReferenceGroupMemberRow = typeof schema.referenceGroupMembers.$inferSelect;

async function groupMembers(
  ctx: Ctx,
  groupId: number,
): Promise<ReferenceGroupMemberRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.referenceGroupMembers)
    .where(
      and(
        eq(schema.referenceGroupMembers.groupId, groupId),
        isNull(schema.referenceGroupMembers.deletedAt),
      ),
    )
    .orderBy(
      asc(schema.referenceGroupMembers.sortOrder),
      asc(schema.referenceGroupMembers.id),
    );
}

async function toReferenceGroupOut(
  ctx: Ctx,
  group: ReferenceGroupRow,
  nodeById: Map<number, NodeRow>,
): Promise<z.infer<typeof referenceGroupOut>> {
  const members = await groupMembers(ctx, group.id);
  return {
    id: group.id,
    canvasId: group.canvasId,
    title: group.title,
    members: await Promise.all(
      members.map(async (m) => {
        const node = nodeById.get(m.nodeId);
        const exists =
          !!node &&
          !node.deletedAt &&
          node.canvasId === group.canvasId &&
          (node.kind === "reference" || node.kind === "image");
        return {
          id: m.id,
          nodeId: m.nodeId,
          sortOrder: m.sortOrder,
          exists,
          title: exists
            ? node.title || "参考图"
            : m.titleSnapshot || "已删除的参考图",
          role: exists
            ? parseMeta(node.meta).role || m.roleSnapshot || "自由参考"
            : m.roleSnapshot || "自由参考",
          kind: exists ? node.kind : null,
          mediaUrl:
            exists && node.blobKey ? await ctx.blobs.getUrl(node.blobKey) : null,
          hasImage:
            exists &&
            !!node.blobKey &&
            !!node.contentType?.startsWith("image/"),
        };
      }),
    ),
    updatedAt: group.updatedAt.toISOString(),
  };
}

async function loadReferenceGroups(
  ctx: Ctx,
  canvasId: number,
  canvasNodes: NodeRow[],
): Promise<z.infer<typeof referenceGroupOut>[]> {
  const db = ctx.db<typeof schema>();
  const groups = (
    await db
      .select()
      .from(schema.referenceGroups)
      .where(eq(schema.referenceGroups.canvasId, canvasId))
      .orderBy(asc(schema.referenceGroups.id))
  ).filter((g) => !g.deletedAt);
  const nodeById = new Map(canvasNodes.map((n) => [n.id, n]));
  return Promise.all(groups.map((g) => toReferenceGroupOut(ctx, g, nodeById)));
}

async function getReferenceGroup(
  ctx: Ctx,
  groupId: number,
): Promise<ReferenceGroupRow> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.referenceGroups)
    .where(eq(schema.referenceGroups.id, groupId))
    .limit(1);
  const group = rows[0];
  if (!group || group.deletedAt)
    throw new Error("这个参考图组不存在，可能已被删除");
  return group;
}

/**
 * Validate a proposed member list for a group on canvasId. Existing
 * members whose node was deleted may stay (they render as missing);
 * anything else must be a reference/image node on the same canvas.
 */
async function resolveGroupMemberEntries(
  ctx: Ctx,
  canvasId: number,
  nodeIds: number[],
  existing: ReferenceGroupMemberRow[] = [],
): Promise<
  { nodeId: number; titleSnapshot: string; roleSnapshot: string }[]
> {
  const db = ctx.db<typeof schema>();
  const existingByNode = new Map(existing.map((m) => [m.nodeId, m]));
  const seen = new Set<number>();
  const entries: {
    nodeId: number;
    titleSnapshot: string;
    roleSnapshot: string;
  }[] = [];
  for (const nodeId of nodeIds) {
    if (seen.has(nodeId)) continue;
    seen.add(nodeId);
    const rows = await db
      .select()
      .from(schema.nodes)
      .where(eq(schema.nodes.id, nodeId))
      .limit(1);
    const node = rows[0];
    if (!node || node.deletedAt) {
      const kept = existingByNode.get(nodeId);
      if (!kept) throw new Error("组里有一张参考图已经不存在了，刷新后再试");
      entries.push({
        nodeId,
        titleSnapshot: kept.titleSnapshot,
        roleSnapshot: kept.roleSnapshot,
      });
      continue;
    }
    if (node.canvasId !== canvasId)
      throw new Error("参考图组只能收同一张画布上的参考图");
    if (node.kind !== "reference" && node.kind !== "image")
      throw new Error(`「${node.title || "这个节点"}」不是参考图，不能进参考图组`);
    entries.push({
      nodeId,
      titleSnapshot: node.title || "参考图",
      roleSnapshot: parseMeta(node.meta).role || "自由参考",
    });
  }
  return entries;
}

async function writeGroupMembers(
  ctx: Ctx,
  groupId: number,
  entries: { nodeId: number; titleSnapshot: string; roleSnapshot: string }[],
) {
  const db = ctx.db<typeof schema>();
  await db
    .delete(schema.referenceGroupMembers)
    .where(
      and(
        eq(schema.referenceGroupMembers.groupId, groupId),
        isNull(schema.referenceGroupMembers.deletedAt),
      ),
    );
  for (const [i, entry] of entries.entries()) {
    await db.insert(schema.referenceGroupMembers).values({
      groupId,
      nodeId: entry.nodeId,
      sortOrder: i,
      titleSnapshot: entry.titleSnapshot,
      roleSnapshot: entry.roleSnapshot,
    });
  }
  await db
    .update(schema.referenceGroups)
    .set({ updatedAt: new Date() })
    .where(eq(schema.referenceGroups.id, groupId));
}

async function createReferenceGroupRow(
  ctx: Ctx,
  canvasId: number,
  title: string,
  memberNodeIds: number[],
): Promise<ReferenceGroupRow> {
  const db = ctx.db<typeof schema>();
  let name = title.trim();
  if (!name) {
    const existing = (
      await db
        .select({
          title: schema.referenceGroups.title,
          deletedAt: schema.referenceGroups.deletedAt,
        })
        .from(schema.referenceGroups)
        .where(eq(schema.referenceGroups.canvasId, canvasId))
    ).filter((g) => !g.deletedAt);
    name = "参考图组";
    let n = 2;
    while (existing.some((g) => g.title === name)) name = `参考图组 ${n++}`;
  }
  const entries = await resolveGroupMemberEntries(ctx, canvasId, memberNodeIds);
  const [inserted] = await db
    .insert(schema.referenceGroups)
    .values({ canvasId, title: name.slice(0, 80) })
    .returning();
  if (!inserted) throw new Error("新建参考图组失败");
  await writeGroupMembers(ctx, inserted.id, entries);
  return { ...inserted, title: name.slice(0, 80) };
}

/**
 * Seam rule for long videos split into segments: with a specified first
 * frame (or the previous segment's tail frame) the next segment locks to
 * that exact frame and continues without a cut; without one it defaults to
 * shot-cut continuation （镜头切换承接， as in the hologram split) — a new
 * shot/composition carrying narrative, character, scene anchors, light,
 * style and sound across the cut, not a pretend-continuous frame.
 * Continuation lives on each seam, stored on the downstream segment
 * (meta.seamMode): a 一镜到底 seam's first frame must be the previous
 * segment's tail frame （图1), taken automatically from the previous
 * segment's current version before generation; until that frame is
 * linked it is 等待上一段尾帧 and must never quietly generate as a
 * shot-cut instead. A 智能切镜 seam cuts to a new shot with meta.cut*
 * naming how. Mixed chains are normal: seam 1 can be 一镜到底 while
 * seam 2 is 智能切镜（遮挡）. Old nodes without seamMode derive from
 * meta.oneTake / cutType / a linked first frame, unchanged.
 */
type SeamMode = "one-take" | "first-frame" | "shot-cut";

/** Explicit or legacy-derived seam choice on a segment, if recorded. */
function seamChoiceOfMeta(meta: Meta): SeamChoice | null {
  if (meta.seamMode) return meta.seamMode;
  if (meta.oneTake === true) return "one-take";
  if (meta.cutType) return "shot-cut";
  return null;
}

function seamModeOf(node: NodeRow, refs: IncomingRef[]): SeamMode | null {
  if (!refs.some((r) => r.node.kind === "video")) return null;
  const choice = seamChoiceOfMeta(parseMeta(node.meta));
  if (choice) return choice;
  return refs.some(isFirstFrameRef) ? "first-frame" : "shot-cut";
}

function isOneTakeSegment(node: NodeRow): boolean {
  return node.kind === "video" && seamChoiceOfMeta(parseMeta(node.meta)) === "one-take";
}

/**
 * Pre-per-seam one-take marking: meta.oneTake with no explicit seam
 * choice and no no-cut intervals meant the WHOLE segment was one
 * continuous shot and its internal-cut list was record-only. New
 * explicit one-take seams are governed by their no-cut intervals
 * instead, so internal cuts outside the interval stay legal.
 */
function isLegacyWholeOneTake(meta: Meta): boolean {
  return (
    meta.oneTake === true &&
    !meta.seamMode &&
    !(meta.noCutIntervals && meta.noCutIntervals.length > 0)
  );
}

/** Human label for the seam into a segment (card/detail/queue/stitch). */
function seamLabelForMeta(meta: Meta, seam: SeamMode | "opening" | null): string {
  if (seam === "one-take") return "一镜到底 · 尾帧承接";
  if (seam === "first-frame") return "首帧锁定 · 不切镜";
  if (seam === "shot-cut") {
    const cut = cutInfoFromMeta(meta) ?? ordinaryCutInfo();
    return `智能切镜 · ${cut.label}`;
  }
  return "首段开场";
}

// ── 智能分镜切镜类型 ─────────────────────────────────────────────────────
//
// A smart-storyboard seam is still shot-cut continuation; the cut type
// only decides how the two sides of that cut are staged. The planning
// model chooses per seam from the brief (gaze landing → 视觉衔接，
// matching silhouette/composition/colour → 相似衔接， a door/pillar/body
// that can fill the frame → 遮挡转场， fast chase/fight → 甩镜转场，
// otherwise ordinary), unless the brief itself names the cut — an
// explicit 硬切/直接切/不要转场效果 or a named technique always wins
// over the model. The chosen type is stored on the segment it cuts
// into (meta.cut*), its staging constraint is written into both
// neighbouring prompts, and stitch export stays a hard cut at every
// such seam (whip/occlusion hide the cut in blur/full occlusion, they
// never gain a dissolve). 动作衔接 is deliberately not a smart cut
// type: continuing an unfinished action across the seam is 一镜到底
// tail-frame territory.

interface CutInfo {
  type: CutType;
  label: string;
  reason: string;
  detail: string;
  source: CutSource;
}

const CUT_TYPE_LABEL: Record<CutType, string> = {
  hard: "普通镜头切换",
  similar: "相似衔接",
  gaze: "视觉衔接（视线引导）",
  whip: "甩镜转场",
  occlusion: "遮挡转场",
};

function cutTypeLabel(type: CutType, source: CutSource): string {
  if (type !== "hard") return CUT_TYPE_LABEL[type];
  return source === "brief"
    ? "硬切（按原稿）"
    : source === "user"
      ? "硬切"
      : "普通镜头切换";
}

function defaultCutDetail(type: CutType): string {
  switch (type) {
    case "similar":
      return "主体轮廓、构图或主色";
    case "gaze":
      return "下一段的视线落点";
    case "whip":
      return "向右";
    case "occlusion":
      return "前景遮挡物";
    case "hard":
      return "";
  }
}

function makeCutInfo(input: {
  type: CutType;
  source: CutSource;
  reason?: string;
  detail?: string;
  label?: string;
}): CutInfo {
  const label = input.label?.trim() || cutTypeLabel(input.type, input.source);
  return {
    type: input.type,
    label,
    reason:
      input.reason?.trim() ||
      (input.source === "brief"
        ? `原稿明确要求${label}，按原稿执行。`
        : input.source === "user"
          ? `预览中手动改为${label}。`
          : "原稿没有更合适的切镜落点，按普通镜头切换承接。"),
    detail:
      input.type === "hard"
        ? ""
        : input.detail?.trim() || defaultCutDetail(input.type),
    source: input.source,
  };
}

function ordinaryCutInfo(source: CutSource = "model"): CutInfo {
  return makeCutInfo({
    type: "hard",
    source,
    reason:
      source === "user"
        ? "手动改定这个接缝为智能切镜，默认普通镜头切换。"
        : "旧节点未记录切镜类型，按普通镜头切换显示。",
  });
}

/** Saved cut info, or null when the node predates cut types. */
function cutInfoFromMeta(meta: Meta): CutInfo | null {
  if (!meta.cutType) return null;
  return makeCutInfo({
    type: meta.cutType,
    source: meta.cutSource ?? "model",
    reason: meta.cutReason,
    detail: meta.cutDetail,
    label: meta.cutLabel,
  });
}

/** Seam chip / split-scope wording for a smart cut. */
function cutSeamLabel(info: CutInfo): string {
  return `智能切镜 · ${info.label}`;
}

interface CutDirective {
  type: CutType;
  matched: string;
  label: string;
  snippet: string;
  global: boolean;
  /** The wording places this cut inside a segment （段内/节拍点/景别切换）, not at a seam. */
  internal: boolean;
  sourceIndex: number;
  index: number;
}

interface InternalCutMention {
  label: string;
  snippet: string;
  matched: string;
  /** Stated count （切镜4次/多次切镜）, null when uncounted. */
  count: number | null;
}

interface CutDirectiveScan {
  directives: CutDirective[];
  /** Explicit cut types named in the brief, first-seen order. */
  types: CutType[];
  /** Types the planning model must place on at least one seam. */
  requiredTypes: CutType[];
  /** Types named for inside a segment; must land in some segment's internalCuts. */
  internalTypes: CutType[];
  internalRequiredTypes: CutType[];
  /** One type demanded for every seam （全程/所有接缝/不要任何转场…). */
  globalType: CutType | null;
  contradictions: { hard: CutDirective; specific: CutDirective }[];
  /** Seam-scoped 动作衔接 (one-take territory in a smart plan). */
  actionHits: { label: string; snippet: string; matched: string }[];
  /** Segment-internal 动作衔接： annotatable, never auto-chosen. */
  internalActionHits: { label: string; snippet: string; matched: string }[];
  /** Generic segment-internal cut wording （多次切镜/切到近景/换镜…). */
  internalMentions: InternalCutMention[];
  warnings: string[];
}

const CUT_DIRECTIVE_PATTERNS: Record<CutType, RegExp> = {
  hard: /(硬切|直接切(?:到|至|入|向)?|不要(?:任何)?转场(?:效果)?|不用(?:任何)?转场(?:效果)?|无转场效果|没有转场效果|禁止转场(?:效果)?)/g,
  similar:
    /(相似衔接|相似转场|匹配转场|匹配剪辑|match\s*cut|轮廓匹配(?:转场|切)?|构图匹配(?:转场|切)?|色彩匹配(?:转场|切)?|相似构图(?:切|转场)|相似轮廓(?:切|转场))/gi,
  gaze: /(视觉衔接|视线衔接|视线引导(?:切|转场)?|眼神引导(?:切|转场)?|目光引导(?:切|转场)?|顺着视线切|跟随视线切|视线匹配(?:切|转场)?)/g,
  whip: /(甩镜转场|甩镜切|甩镜头转场|甩镜头切|whip\s*pan|甩镜)/gi,
  occlusion:
    /(遮挡转场|遮挡切|借遮挡(?:物)?(?:切|转场)?|遮满画面(?:后)?(?:切|换镜|转场)?|遮挡物占满画面(?:后)?(?:切|换镜)?|物体遮挡转场)/g,
};

function cutMaskQuoted(text: string): string {
  return text.replace(/「[^」]*」|“[^”]*”|"[^"\n]*"/g, (m) =>
    " ".repeat(m.length),
  );
}

/**
 * Blank out constraint lines a previous plan injected （承接方式：/
 * 结尾切镜准备/段内切镜：): they record a choice already made, they
 * are not the user writing a new cut instruction, and an internal-cut
 * line legitimately names several types in one segment.
 */
function cutMaskInjectedLines(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      /^\s*(承接方式：|结尾切镜准备|结尾一镜到底准备|段内切镜：|无切镜区间：|切镜类型：|景别锁定：|速度恒定（开头）：|速度恒定（结尾）：)/.test(line)
        ? " ".repeat(line.length)
        : line,
    )
    .join("\n");
}

function cutSnippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 16);
  const end = Math.min(text.length, index + length + 16);
  const core = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${core}${end < text.length ? "…" : ""}`;
}

/**
 * Does the clause around a cut instruction place it inside a segment?
 * Explicit seam wording （下一段/接缝/段与段之间） wins; otherwise
 * 段内 wording, a timed beat, or a shot-scale switch （切到近景/特写）
 * marks it internal. A bare named technique with no placement stays a
 * seam instruction, as before this layer existed.
 */
function cutDirectiveIsInternal(
  masked: string,
  index: number,
  matched: string,
): boolean {
  const clauseStart =
    Math.max(
      masked.lastIndexOf("。", index),
      masked.lastIndexOf("；", index),
      masked.lastIndexOf(";", index),
      masked.lastIndexOf("\n", index),
    ) + 1;
  const ends = ["。", "；", ";", "\n"]
    .map((d) => masked.indexOf(d, index + matched.length))
    .filter((i) => i >= 0);
  const clauseEnd = ends.length ? Math.min(...ends) : masked.length;
  const clause = masked.slice(clauseStart, clauseEnd);
  if (/(下一段|上一段|上段|下段|段与段|两段之间|各段之间|段间|接缝)/.test(clause)) {
    return false;
  }
  if (/(段内|内部切|镜头内|一段内|本段内|段中|段里)/.test(clause)) return true;
  if (
    /\d+(?:\.\d+)?\s*[-–—~～至到]\s*\d+(?:\.\d+)?\s*秒/.test(clause) ||
    /(?:约|第)?\d+(?:\.\d+)?\s*秒(?:时|处|后)?/.test(clause)
  ) {
    return true;
  }
  if (
    /(近景|特写|全景|中景|远景|俯拍|仰拍|主观镜头|过肩镜头|反打镜头)/.test(clause) &&
    /(切|换镜|转场|衔接)/.test(clause)
  ) {
    return true;
  }
  return /(切镜|换镜|切换镜头)/.test(clause);
}

const CN_COUNT: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

/**
 * Deterministic scan for cut instructions the user wrote themselves.
 * Quoted dialogue never counts, injected constraint lines never count,
 * and a negated technique （不要甩镜，硬切 / 不要硬切，用遮挡转场）
 * does not count as demanding it — the hard-cut phrases that are
 * themselves negations （不要转场效果） are the demand. A directive is
 * global only when its wording says so （全程/所有接缝/每次/不要任何
 * 转场）; a localised seam one （甩镜切到街道） is left for the
 * planning model to place on the seam it describes, and a segment-
 * internal one （3秒时硬切到近景） must land in that segment's
 * internalCuts list — validation requires every named type to land
 * in its own scope. Generic internal wording （多次切镜/切到特写/
 * 换镜） is collected separately so one-take planning and 体检 can
 * warn about internal cuts even when no technique is named.
 */
function scanCutDirectives(
  texts: { label: string; text: string }[],
): CutDirectiveScan {
  const directives: CutDirective[] = [];
  const actionHits: CutDirectiveScan["actionHits"] = [];
  const internalActionHits: CutDirectiveScan["internalActionHits"] = [];
  const internalMentions: InternalCutMention[] = [];
  texts.forEach(({ label, text }, sourceIndex) => {
    if (!text.trim()) return;
    const masked = cutMaskInjectedLines(cutMaskQuoted(text));
    const negated = (index: number, matched: string) => {
      if (/^(不要|不用|禁止|无|没有)/.test(matched)) return false;
      const before = masked.slice(Math.max(0, index - 8), index);
      return /(不要|不用|不做|不采用|禁止|避免|别|不是|非)\s*$/.test(before);
    };
    (Object.keys(CUT_DIRECTIVE_PATTERNS) as CutType[]).forEach((type) => {
      const pattern = new RegExp(CUT_DIRECTIVE_PATTERNS[type].source, "gi");
      for (const m of masked.matchAll(pattern)) {
        const index = m.index ?? 0;
        const matched = m[0];
        if (negated(index, matched)) continue;
        const context = masked.slice(
          Math.max(0, index - 20),
          index + matched.length + 20,
        );
        const global =
          /(全程|全部|所有|每次|每段之间|段与段之间|各段之间|统一|一律|不要任何转场|不用任何转场)/.test(
            context,
          );
        directives.push({
          type,
          matched,
          label,
          snippet: cutSnippet(text, index, matched.length),
          global,
          internal:
            cutDirectiveIsInternal(masked, index, matched) ||
            (global && type === "hard"),
          sourceIndex,
          index,
        });
      }
    });
    for (const m of masked.matchAll(/(动作衔接|动作匹配(?:切|转场)?|match\s*on\s*action)/gi)) {
      const index = m.index ?? 0;
      if (negated(index, m[0])) continue;
      const hit = {
        label,
        snippet: cutSnippet(text, index, m[0].length),
        matched: m[0],
      };
      if (cutDirectiveIsInternal(masked, index, m[0])) {
        internalActionHits.push(hit);
      } else {
        actionHits.push(hit);
      }
    }
    // Generic internal-cut wording. 镜头切换承接 is the seam default,
    // not an internal cut; 不切镜/中间不切镜 is the opposite demand.
    const mentionPattern =
      /(多次切镜|段内切镜|内部切镜|切镜\s*([一二两三四五六七八九十\d]+)\s*次|切\s*([一二两三四五六七八九十\d]+)\s*次镜|换镜|切换镜头|镜头切换到|切到(?:近景|特写|全景|中景|远景)|切(?:近景|特写|全景|中景|远景)|切镜到|切镜(?![类型手法]))/g;
    for (const m of masked.matchAll(mentionPattern)) {
      const index = m.index ?? 0;
      const matched = m[0];
      const before = masked.slice(Math.max(0, index - 6), index);
      if (/(不|不要|无|没有|禁止|避免|中间不|全程不)\s*$/.test(before)) continue;
      if (matched === "切换镜头" && masked.startsWith("承接", index + matched.length)) {
        continue;
      }
      const countToken = m[2] ?? m[3];
      const count = countToken
        ? /^\d+$/.test(countToken)
          ? Number(countToken)
          : (CN_COUNT[countToken] ?? null)
        : null;
      internalMentions.push({
        label,
        snippet: cutSnippet(text, index, matched.length),
        matched,
        count,
      });
    }
  });
  directives.sort(
    (a, b) => a.sourceIndex - b.sourceIndex || a.index - b.index,
  );
  const types = [...new Set(directives.map((d) => d.type))];
  const internalTypes = [
    ...new Set(directives.filter((d) => d.internal).map((d) => d.type)),
  ];
  const globalTypes = [
    ...new Set(directives.filter((d) => d.global).map((d) => d.type)),
  ];
  const contradictions: CutDirectiveScan["contradictions"] = [];
  for (const hard of directives.filter((d) => d.type === "hard")) {
    for (const specific of directives.filter((d) => d.type !== "hard")) {
      if (hard.sourceIndex !== specific.sourceIndex) continue;
      // Different scopes do not contradict: 段间硬切 with a 段内甩镜
      // is a coherent brief. A global hard cut contradicts a named
      // technique anywhere; a global technique contradicts a local
      // hard cut in its own scope.
      const sameScope = hard.internal === specific.internal;
      if (!sameScope && !(hard.global && specific.internal)) continue;
      const [first, second] =
        hard.index < specific.index ? [hard, specific] : [specific, hard];
      const between = texts[first.sourceIndex]?.text.slice(
        first.index + first.matched.length,
        second.index,
      ) ?? "";
      const sameClause =
        Math.abs(hard.index - specific.index) <= 90 &&
        !/[。；;\n]/.test(between);
      if (hard.global || specific.global || sameClause) {
        if (
          !contradictions.some(
            (c) => c.hard === hard && c.specific.type === specific.type,
          )
        ) {
          contradictions.push({ hard, specific });
        }
      }
    }
  }
  const contradictedSpecific = new Set(
    contradictions.map((c) => c.specific.type),
  );
  const requiredTypes = [
    ...new Set(
      directives
        .filter((d) => !d.internal || d.global)
        .map((d) => d.type),
    ),
  ].filter((t) => t === "hard" || !contradictedSpecific.has(t));
  const internalRequiredTypes = internalTypes.filter(
    (t) => t === "hard" || !contradictedSpecific.has(t),
  );
  const warnings: string[] = [];
  for (const c of contradictions) {
    const scope = c.specific.internal ? "段内" : "接缝";
    warnings.push(
      `原稿切镜要求自相矛盾：${c.hard.label}写「${c.hard.snippet}」（硬切），${c.specific.label}又写「${c.specific.snippet}」（${CUT_TYPE_LABEL[c.specific.type]}）。同一处${scope}切镜只能选一种，智能分镜会优先按硬切处理、不注入转场约束；想用${CUT_TYPE_LABEL[c.specific.type]}就删掉硬切的写法，或在预览里逐处改。`,
    );
  }
  if (actionHits.length > 0) {
    const hit = actionHits[0];
    if (hit) {
      warnings.push(
        `原稿写了「${hit.snippet}」（动作衔接）：上一镜未完成动作在下一镜继续，那是一镜到底的尾帧承接，智能分镜不自动采用动作衔接、也不会偷偷变成尾帧承接。想连续动作把这个接缝改成一镜到底；继续智能切镜则这一处按所选切镜类型切。`,
      );
    }
  }
  return {
    directives,
    types,
    requiredTypes,
    internalTypes,
    internalRequiredTypes,
    globalType: globalTypes.length === 1 ? (globalTypes[0] ?? null) : null,
    contradictions,
    actionHits,
    internalActionHits,
    internalMentions,
    warnings,
  };
}

/** Remove seam/internal-cut lines a previous cut choice (or the model) wrote. */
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

/** One seam as prompt staging: mode plus cut info for smart seams. */
interface SeamDescriptor {
  mode: SeamMode | "opening";
  cut: CutInfo | null;
}

function oneTakeIncomingLine(firstFrameIndex?: number): string {
  return firstFrameIndex != null && firstFrameIndex >= 0
    ? `承接方式：一镜到底，图${firstFrameIndex + 1}是首帧，画面从这一帧开始，不切镜，镜头运动连续；后段自动用本段尾帧承接。`
    : "承接方式：一镜到底，图1是上一段尾帧，本段第一帧与该图完全一致，不切镜，镜头运动连续。";
}

function oneTakeOutgoingLine(): string {
  return "结尾一镜到底准备：结尾保持同一连续镜头、不切镜，人物位置、朝向、距镜头距离、镜头高度、镜头运动方向与速度、道具状态和光线停在可冻结延续的状态；下一段第一帧与本段尾帧完全一致，从这一刻继续。";
}

// ── 一镜到底三层接缝处理（景别锁定 / 速度恒定 / 拼接溶解）──────────────
//
// 无拼接感靠三层叠加，缺一不可。第一层景别锁定：首帧锁定本身只锁住
// 第一帧，生成模型仍可能在开头几秒拉远、换焦段、重新构图，人物突然
// 变小——所以一镜到底/首帧锁定承接段的拼词自动注入景别锁定句。第二层
// 速度恒定两半独立注入：接缝两侧最容易出现「一顿一冲」（上一段结尾
// 减速收束、下一段从静止加速起步），开头半给每个一镜到底/首帧锁定
// 承接段，结尾半给每个被一镜到底接缝承接的段（整链最后一段不注入、
// 可自然收尾；第一段只注入结尾半）。第三层在拼接导出：见
// privileged stitchVideos 的 4 帧交叉溶解。逐接缝承接下只对一镜到底/
// 首帧锁定接缝注入，智能切镜接缝一律不注入。用户在正文/提示词节点里
// 手写了等价说法时不重复注入同一句（系统注入行本身先剥离再按接缝
// 重新注入，所以粘贴回正文的注入行不会叠两份）。
const SHOT_SCALE_LOCK_LINE =
  "景别锁定：全程保持与首帧同一景别、同一焦段、同一机位高度和同一距镜头距离，人物占画面高度与首帧一致；开头3秒禁止拉远、变焦缩小和重新构图。原稿写了连续推近/拉远时，也只能从首帧景别缓慢连续过渡，不得跳变；其他参考图只锁各自职责，不采用它们的构图和景别。";
const CONSTANT_SPEED_OPENING_LINE =
  "速度恒定（开头）：本段第一帧起就保持与上一段结尾相同的镜头运动速度、主体运动速度和运动方向，直接以那个速度继续运动；禁止从静止或慢速加速起步，禁止开头停顿、迟疑或重新起步，开头几帧的速度不得低于上一段结尾的速度。";
const CONSTANT_SPEED_ENDING_LINE =
  "速度恒定（结尾）：本段结尾保持当前镜头运动速度和主体运动速度匀速延续到最后一帧，禁止减速、停顿和收束停住，不要为了收尾把速度降下来；最后一帧仍在以同样的速度运动，为下一段承接留出连续速度。";

/** User prose with system-injected constraint lines removed (for dedupe). */
function proseWithoutInjectedLines(text: string): string {
  return cutMaskQuoted(
    text
      .split("\n")
      .filter(
        (line) =>
          !/^\s*(承接方式：|结尾切镜准备|结尾一镜到底准备|切镜类型：|段内切镜：|无切镜区间：|景别锁定：|速度恒定（开头）：|速度恒定（结尾）：)/.test(
            line,
          ),
      )
      .join("\n"),
  );
}

function hasShotScaleLockWording(prose: string): boolean {
  return /景别锁定|同一景别|保持[^。；\n]{0,10}景别|景别[^。；\n]{0,10}(一致|不变|保持)|占画面高度[^。；\n]{0,8}(一致|不变)/.test(
    prose,
  );
}

function hasConstantSpeedOpeningWording(prose: string): boolean {
  return /速度恒定（开头）|第一帧起[^。；\n]{0,40}速度|开头[^。；\n]{0,30}(上一段|上段)结尾[^。；\n]{0,20}速度|(禁止|不要|不得)[^。；\n]{0,20}(加速起步|静止起步|慢速起步|开头停顿|开头迟疑|重新起步)|以[^。；\n]{0,12}速度继续运动|速度不得低于[^。；\n]{0,12}结尾/.test(
    prose,
  );
}

function hasConstantSpeedEndingWording(prose: string): boolean {
  return /速度恒定（结尾）|结尾[^。；\n]{0,30}(匀速|保持[^。；\n]{0,12}速度)|(禁止|不要|不得)[^。；\n]{0,20}(减速|停顿收束|收束停住|把速度降下来)|匀速延续到最后一帧|最后一帧仍在[^。；\n]{0,16}速度/.test(
    prose,
  );
}

/**
 * The 景别锁定 / 速度恒定 lines for one segment, split head/tail so
 * callers place the ending half at the prompt's end. incomingContinuous:
 * the seam into this segment is 一镜到底/首帧锁定 with a previous
 * segment （景别锁定 + 速度恒定开头半）. openingContinuous: no previous
 * segment but a locked first frame / one-take opening （景别锁定 only —
 * there is no previous ending speed to continue). outgoingContinuous:
 * the next segment continues from this tail frame （速度恒定结尾半）;
 * the chain's last segment passes false and may settle naturally.
 */
function threeLayerSeamLines(args: {
  incomingContinuous: boolean;
  openingContinuous: boolean;
  outgoingContinuous: boolean;
  userText: string;
}): { head: string[]; tail: string[] } {
  const prose = proseWithoutInjectedLines(args.userText);
  const head: string[] = [];
  if (
    (args.incomingContinuous || args.openingContinuous) &&
    !hasShotScaleLockWording(prose)
  ) {
    head.push(SHOT_SCALE_LOCK_LINE);
  }
  if (args.incomingContinuous && !hasConstantSpeedOpeningWording(prose)) {
    head.push(CONSTANT_SPEED_OPENING_LINE);
  }
  const tail: string[] = [];
  if (args.outgoingContinuous && !hasConstantSpeedEndingWording(prose)) {
    tail.push(CONSTANT_SPEED_ENDING_LINE);
  }
  return { head, tail };
}

function seamIncomingLine(
  seam: SeamDescriptor | null,
  opts?: { firstFrameIndex?: number; openingOneTake?: boolean },
): string | null {
  if (!seam) return null;
  if (seam.mode === "one-take") {
    if (opts?.openingOneTake) {
      return opts.firstFrameIndex != null && opts.firstFrameIndex >= 0
        ? oneTakeIncomingLine(opts.firstFrameIndex)
        : "承接方式：一镜到底，本段是连续镜头的开场，后段自动用本段尾帧承接，不切镜。";
    }
    return oneTakeIncomingLine();
  }
  if (seam.mode === "shot-cut") {
    return cutIncomingLine(seam.cut ?? ordinaryCutInfo());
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
    return cutOutgoingLine(seam.cut ?? ordinaryCutInfo());
  }
  return null;
}

/**
 * Write per-seam staging into a segment prompt: incoming seam line on
 * top, the combined internal-cut / no-cut-interval line, then the
 * outgoing seam preparation at the end, replacing whatever a previous
 * choice wrote. Changing one seam therefore updates only its two
 * neighbouring prompts.
 */
function applySegmentConstraints(
  prompt: string,
  args: {
    incoming: SeamDescriptor | null;
    outgoing: SeamDescriptor | null;
    internalCuts?: InternalCut[] | null;
    noCutIntervals?: NoCutInterval[] | null;
    /** Legacy whole-segment one-take: list is record-only, never injected. */
    legacyWholeOneTake?: boolean;
    firstFrameIndex?: number;
    openingOneTake?: boolean;
    /** False only for a chain-opening segment (no previous segment). */
    hasPrevSegment?: boolean;
  },
): string {
  const body = stripCutConstraintLines(prompt);
  const incomingLine = seamIncomingLine(args.incoming, {
    firstFrameIndex: args.firstFrameIndex,
    openingOneTake: args.openingOneTake,
  });
  const outgoingLine = seamOutgoingLine(args.outgoing);
  // 三层接缝前两层随接缝 staging 一起写进正文（拼词组装时剥离后按
  // 保存的接缝重新注入，正文与实际发送永远一致）。
  const incomingContinuous =
    (args.incoming?.mode === "one-take" ||
      args.incoming?.mode === "first-frame") &&
    !args.openingOneTake &&
    args.hasPrevSegment !== false;
  const threeLayer = threeLayerSeamLines({
    incomingContinuous,
    openingContinuous:
      !incomingContinuous &&
      (args.openingOneTake === true ||
        args.incoming?.mode === "one-take" ||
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

/** Opening/ending state note for any seam mode. */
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
 * Opening/ending states carry the cut staging too, so the panel fields,
 * the composed prompt and 提示词体检 all judge the same seam state.
 */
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

// ── 段内切镜 ─────────────────────────────────────────────────────────────
//
// A segment can cut several times inside its own up-to-30 seconds. The plan
// lists every internal cut per segment (beat point, type, reason,
// detail, source) under the same brief-first rule as seams: a cut the
// brief names （段内硬切/3秒时甩镜切到近景） is executed as written,
// the model only fills in unnamed ones from the beats and must not
// invent plot or elements to justify a cut. 动作衔接 may be annotated
// inside a segment when the brief writes it or the user picks it in
// the preview, but the model never auto-chooses it. Smart segments
// carry the list as an injected 段内切镜： line in the prompt (so
// copy/preview/generation all send it). A segment may also carry
// no-cut intervals （无切镜区间）: cuts strictly inside an interval warn
// and are excluded from the injected line, cuts outside stay normal —
// so one segment can cut several times early and then run 一镜到底
// across its outgoing seam. Only a legacy whole-segment one-take node
// (meta.oneTake, no explicit seam/intervals) keeps the old record-only
// behaviour. Internal cuts dense enough
// to push the average shot under ~2.5s warn (action/dialogue get
// squeezed) but never block.

const INTERNAL_CUT_TYPE_LABEL: Record<InternalCutType, string> = {
  hard: "普通镜头切换",
  similar: "相似衔接",
  gaze: "视觉衔接（视线引导）",
  whip: "甩镜转场",
  occlusion: "遮挡转场",
  action: "动作衔接",
};

function internalCutLabel(type: InternalCutType, source: CutSource): string {
  if (type !== "hard") return INTERNAL_CUT_TYPE_LABEL[type];
  return source === "brief"
    ? "硬切（按原稿）"
    : source === "user"
      ? "硬切"
      : "普通镜头切换";
}

function defaultInternalCutDetail(type: InternalCutType): string {
  switch (type) {
    case "similar":
      return "主体轮廓、构图或主色";
    case "gaze":
      return "视线所指的落点";
    case "whip":
      return "向右";
    case "occlusion":
      return "前景遮挡物";
    case "action":
      return "未完成的动作";
    case "hard":
      return "";
  }
}

interface RawInternalCut {
  atSec: number;
  beatLabel?: string;
  type: InternalCutType;
  label?: string;
  reason?: string;
  detail?: string;
  source?: CutSource;
  scaleSubject?: string;
  scaleMaxWidthPct?: number;
  scaleSource?: CutSource;
  scaleReason?: string;
}

function makeInternalCut(input: RawInternalCut): InternalCut {
  const source = input.source ?? "model";
  const label = input.label?.trim() || internalCutLabel(input.type, source);
  const atSec = Math.round(Math.min(SEGMENT_LIMIT_SEC, Math.max(0, input.atSec)) * 10) / 10;
  // 景别占比锚点： only a finite in-range percentage counts; clearing
  // the percentage clears the whole anchor (subject/source/reason go
  // with it), so "留空 = 不设锚点、不注入" holds everywhere.
  const pct =
    input.scaleMaxWidthPct != null && Number.isFinite(input.scaleMaxWidthPct)
      ? Math.round(
          Math.min(100, Math.max(0.5, input.scaleMaxWidthPct)) * 10,
        ) / 10
      : undefined;
  const scaleSource: CutSource | undefined =
    pct == null
      ? undefined
      : (input.scaleSource ?? (source === "user" ? "user" : "model"));
  return {
    atSec,
    beatLabel:
      input.beatLabel?.trim().slice(0, 200) || `约${fmtSec(atSec)}秒处`,
    type: input.type,
    label,
    reason:
      input.reason?.trim().slice(0, 1000) ||
      (source === "brief"
        ? `原稿明确要求段内${label}，按原稿执行。`
        : source === "user"
          ? `预览中手动改为${label}。`
          : "按段内节拍在此切镜。"),
    detail:
      input.type === "hard"
        ? ""
        : input.detail?.trim().slice(0, 500) ||
          defaultInternalCutDetail(input.type),
    source,
    scaleSubject:
      pct == null
        ? undefined
        : input.scaleSubject?.trim().slice(0, 100) || "主体",
    scaleMaxWidthPct: pct,
    scaleSource,
    scaleReason:
      pct == null
        ? undefined
        : input.scaleReason?.trim().slice(0, 500) ||
          (scaleSource === "brief"
            ? "原稿明确写了切后景别占比，按原稿。"
            : scaleSource === "user"
              ? "你在预览/详情里改定的景别占比锚点。"
              : "按原稿景别意图建议的切后第一帧主体宽度上限，预览可改可清。"),
  };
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

/**
 * The brief itself names a width share （不超过画面八分之一 / 占画面
 * 宽度12.5% / 占比…): only then may a planned anchor claim
 * scaleSource=brief; otherwise it is a model suggestion.
 */
function briefMentionsScaleAnchor(texts: string[]): boolean {
  const text = stripCutConstraintLines(texts.join("\n"));
  return /(画面宽|占画面|宽度占比|景别占比|占比)[^。；\n]{0,20}(%|百分之|八分之一|四分之一|三分之一|二分之一|1\/8|1\/4|1\/3|1\/2|不超过|至多|以内)/.test(
    text,
  );
}

function scaleAnchorSourceLabel(source: CutSource | undefined): string {
  return source === "brief"
    ? "按原稿"
    : source === "user"
      ? "你改定"
      : "模型建议";
}

/**
 * The injected first-frame-after-cut shot-scale constraint. Wording
 * names the first frame explicitly (the measured deviation happens
 * on the cut frame itself, where the model resets to an
 * already-arrived framing) and holds the ceiling through the shot;
 * loosening it is the user's preview/detail edit, never silent.
 */
function scaleAnchorConstraint(cut: InternalCut): string {
  const subject = cut.scaleSubject?.trim() || "主体";
  const pct = fmtPct(cut.scaleMaxWidthPct ?? 0);
  return `景别占比锚点（切镜后第一帧）：切镜后第一帧就按这个景别进入，${subject}宽度不超过画面宽度的${pct}%，不得切成已抵达的更近景别；该镜头内${subject}宽度始终不突破${pct}%（如需推近变大，先在预览/详情改大或清空这个锚点）`;
}

/**
 * A handwritten equivalent already in the prompt prose (e.g.
 * 「远处凉亭宽度不超过画面宽度的八分之一」) makes the injected anchor
 * clause a duplicate — skip it, mirroring the three-layer seam
 * dedupe. Narrow on purpose: the subject (or the same percentage)
 * plus a width-ceiling phrase must both be present.
 */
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
 * Anchor vs brief shot-scale wording that plainly contradicts it:
 * a small ceiling (≤25%) against a written 切到特写/中近景/近景， or a
 * large ceiling (≥50%) against 切到极远景/只是小点. Only phrasing
 * tied to the cut (切后/切到/切成…) or to the anchor subject counts,
 * so an earlier shot's close-up in the same segment does not
 * false-fire; negated mentions （不要切成近景） do not count.
 * Returns the matched wording + snippet for quoting both sides.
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
      const tiedToSubject =
        subject.length >= 2 && before.includes(subject);
      if (!tiedToCut && !tiedToSubject) continue;
      return {
        matched: term,
        snippet: healthSnippet(clean, index, term.length),
      };
    }
  }
  return null;
}

function fmtSec(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

/** Sorted, deduped, capped internal-cut list for one segment. */
function normalizeInternalCuts(
  raw: RawInternalCut[] | undefined,
): InternalCut[] {
  if (!raw) return [];
  const seen = new Set<string>();
  return raw
    .map(makeInternalCut)
    .sort((a, b) => a.atSec - b.atSec)
    .filter((cut) => {
      const key = `${cut.atSec}|${cut.type}|${cut.beatLabel}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 30);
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
  // 景别占比锚点 rides on the same cut entry: a brief-written hard
  // cut still gets no transition staging, but the anchor is its own
  // field and injects unless the prose already hand-writes it.
  if (
    cut.scaleMaxWidthPct == null ||
    hasHandwrittenScaleAnchor(cut, prose)
  ) {
    return base;
  }
  return `${base}；${scaleAnchorConstraint(cut)}`;
}

const CIRCLED = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "⑪", "⑫", "⑬", "⑭", "⑮", "⑯", "⑰", "⑱", "⑲", "⑳"];

/** Sorted, merged, valid no-cut intervals (invalid spans dropped). */
function normalizeNoCutIntervals(
  raw: NoCutInterval[] | undefined | null,
  durationSec?: number,
): NoCutInterval[] {
  if (!raw) return [];
  const cap = durationSec != null ? Math.min(durationSec, SEGMENT_LIMIT_SEC) : SEGMENT_LIMIT_SEC;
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
  return `${fmtSec(interval.startSec)}–${fmtSec(interval.endSec)}秒无切镜`;
}

function noCutIntervalsSummary(intervals: NoCutInterval[]): string {
  if (intervals.length === 0) return "无无切镜区间";
  return `无切镜区间${intervals.map(noCutIntervalLabel).join("、")}`;
}

/** The interval a cut falls strictly inside, if any (boundary = legal). */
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

/**
 * Guarantee a boundary no-cut interval for a 一镜到底 seam: incoming
 * covers from 0 to the first internal cut (or the whole segment),
 * outgoing covers from the last internal cut to the segment end. An
 * interval the brief/model/user already placed at that boundary (e.g.
 * 10–20s on a 20s segment) is kept as written.
 */
function ensureBoundaryNoCutInterval(
  intervals: NoCutInterval[],
  durationSec: number,
  side: "incoming" | "outgoing",
  cuts: InternalCut[],
  source: CutSource = "model",
): NoCutInterval[] {
  const duration = Math.min(durationSec, SEGMENT_LIMIT_SEC);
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

/**
 * A model-planned no-cut interval that swallows an internal cut
 * (observed: whole-segment 0–30s interval over a 5s hard cut, which
 * would silently un-inject the cut and its scale anchor, and the
 * preview has no interval editor to fix it) shrinks to its longest
 * cut-free sub-span — usually the long static shot after the cut,
 * with the cut landing on the interval boundary where it stays
 * legal. Brief/user intervals are never rewritten: a brief
 * contradiction keeps the warn-and-don't-inject behaviour.
 */
function shrinkModelIntervalsAroundCuts(
  intervals: NoCutInterval[],
  cuts: InternalCut[],
): NoCutInterval[] {
  return intervals.map((interval) => {
    if (interval.source !== "model") return interval;
    const inside = cuts
      .map((c) => c.atSec)
      .filter((at) => at > interval.startSec && at < interval.endSec)
      .sort((a, b) => a - b);
    if (inside.length === 0) return interval;
    const points = [interval.startSec, ...inside, interval.endSec];
    let best = {
      startSec: points[0] as number,
      endSec: points[1] as number,
    };
    for (let k = 1; k + 1 < points.length; k++) {
      const span = {
        startSec: points[k] as number,
        endSec: points[k + 1] as number,
      };
      if (span.endSec - span.startSec > best.endSec - best.startSec) {
        best = span;
      }
    }
    return { ...interval, ...best };
  });
}

/**
 * The injected prompt line listing a segment's internal cuts and
 * no-cut intervals. Cuts strictly inside an interval are excluded
 * (they contradict the interval; 体检/preview warn) — the prompt only
 * ever instructs cuts that can actually happen.
 */
function internalCutsLine(
  cuts: InternalCut[],
  intervals: NoCutInterval[] = [],
  /** Segment prose, only for handwritten-anchor dedupe. */
  prose = "",
): string {
  const normalized = normalizeNoCutIntervals(intervals);
  const effective = effectiveInternalCuts(cuts, normalized);
  const intervalText =
    normalized.length > 0
      ? `无切镜区间：${normalized
          .map(
            (i) =>
              `${fmtSec(i.startSec)}–${fmtSec(i.endSec)}秒一镜到底，区间内不切镜，只用镜头运动（推近/拉远/摇摄/跟拍）改变景别`,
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
      `${CIRCLED[i] ?? `${i + 1}.`}约${fmtSec(cut.atSec)}秒（${cut.beatLabel}）${cut.label}：${internalCutConstraint(cut, prose)}`,
  );
  return `段内切镜：共${effective.length}次。${parts.join("；")}。${intervalText}除这${effective.length}次外段内不要再切镜。`;
}

/** Remove only the injected internal-cut / interval lines, keeping seam lines. */
function stripInternalCutLines(prompt: string): string {
  return prompt
    .split("\n")
    .filter((line) => !/^\s*(段内切镜：|无切镜区间：)/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Remove incoming seam + internal lines, keeping outgoing preparation. */
function stripIncomingConstraintLines(prompt: string): string {
  return prompt
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(承接方式：|切镜类型：|段内切镜：|无切镜区间：)/.test(line),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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
              `约${fmtSec(c.atSec)}秒${c.label}${scaleAnchorLabel(c) ? `·景别锚点${scaleAnchorLabel(c)}` : ""}`,
          )
          .join("、")}）`;
  return [
    base,
    ...(normalized.length ? [noCutIntervalsSummary(normalized)] : []),
    ...(violating > 0 ? [`${violating}次落在无切镜区间内不注入`] : []),
  ].join(" · ");
}

/**
 * Warnings for one planned/saved segment's internal cuts: cuts inside
 * a no-cut interval, legacy whole-segment one-take contradiction,
 * effective cuts too dense for the duration, a 一镜到底 boundary with
 * no covering interval, and the last effective internal cut leaving
 * the outgoing smart seam's staging （遮挡/甩镜/相似/视觉） nothing to
 * land on. Warning only — planning, applying and generation never
 * block on these; the user confirms in the preview.
 */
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
    (mode === "one-take" && intervals.length === 0 && !args.incomingSeamMode && !args.outgoingSeamMode);
  if (violating.length > 0) {
    warnings.push(
      `${label}有${violating.length}次段内切镜落在无切镜区间内（${violating
        .map(({ cut, interval }) => `约${fmtSec(cut.atSec)}秒${cut.label}在${noCutIntervalLabel(interval)}内`)
        .join("、")}），与一镜到底区间矛盾：区间内不切镜，这几次切镜约束不注入，生成按连续镜头走。把切镜移到区间外，或缩短/删除无切镜区间；只警告，不拦截。`,
    );
  }
  if (legacy && cuts.length > 0 && violating.length === 0) {
    warnings.push(
      `${label}段内有${cuts.length}次切镜（${cuts.map((c) => `约${fmtSec(c.atSec)}秒${c.label}`).join("、")}），与一镜到底矛盾：一镜到底全程不切镜、靠尾帧承接，段内切镜会断掉连续性。建议改用智能分镜，或删掉原稿里的段内切镜写法；仍确认一镜到底也可以——清单只留痕警告，段内切镜约束不注入，本段按无切镜的连续镜头生成。`,
    );
  }
  if (args.incomingSeamMode === "one-take" && !intervals.some((i) => i.startSec <= 0.05)) {
    warnings.push(
      `${label}入接缝是一镜到底，但没有从0秒开始的无切镜区间：开头应与上一段尾帧连续、不切镜。补一个从0秒开始的无切镜区间，或把这个接缝改成智能切镜；只警告，不拦截。`,
    );
  }
  if (
    args.outgoingSeamMode === "one-take" &&
    !intervals.some((i) => i.endSec >= Math.min(durationSec, SEGMENT_LIMIT_SEC) - 0.05)
  ) {
    warnings.push(
      `${label}出接缝是一镜到底，但没有覆盖到段尾的无切镜区间：结尾应保持连续镜头到尾帧。补一个到${fmtSec(Math.min(durationSec, SEGMENT_LIMIT_SEC))}秒的无切镜区间（如后10秒无切镜），或把这个接缝改成智能切镜；只警告，不拦截。`,
    );
  }
  if (internalCutsTooDense(durationSec, effective.length)) {
    const perShot = durationSec / (effective.length + 1);
    warnings.push(
      `${label}段内切镜${effective.length}次，太密：约${fmtSec(durationSec)}秒里平均每镜约${perShot.toFixed(1)}秒（不足约2.5秒），动作和台词容易被挤占，生成模型还可能漏切或合并镜头。建议考虑拆段，或减少段内切镜；只警告，不拦截。`,
    );
  }
  for (const cut of effective) {
    const conflict = scaleAnchorConflict(cut, args.prompt);
    if (conflict) {
      warnings.push(
        `${label}约${fmtSec(cut.atSec)}秒切镜的景别占比锚点「${scaleAnchorLabel(cut)}」（${scaleAnchorSourceLabel(cut.scaleSource)}）与正文景别写法矛盾：正文写「${conflict.snippet}」（${conflict.matched}）。原稿景别优先——把锚点改到与原稿一致或清空，或改正文那处景别；只警告，不拦截、不自动改。`,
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
        `${label}段内最后一次切镜（约${fmtSec(last.atSec)}秒，${last.beatLabel}，${last.label}）可能让接缝的${outgoingCut.label}落空：${tooLate ? "末镜只剩约1秒，接缝需要的首尾状态来不及建立" : `本段结尾状态「${endingBase.slice(0, 60)}」和提示词结尾都没有写出${outgoingCut.label}需要的落点（${outgoingCut.detail}）`}。把段内末镜状态改到能配合接缝（遮挡物/甩动/呼应点/视线落点保留到段尾），或在预览里改接缝切镜类型；只警告，不自动改。`,
      );
    }
  }
  return warnings;
}

/** The 接上一段 predecessor among incoming refs, if any. */
function prevSegmentRef(refs: IncomingRef[]): IncomingRef | undefined {
  return refs.find((r) => r.node.kind === "video" && !isStitchedOutputNode(r.node));
}

/**
 * Linked references that are the previous segment's tail frame (taken
 * from it, role 尾帧）, in link order. A hand-linked 首帧 picture from
 * elsewhere is not the previous segment's tail and does not satisfy
 * 一镜到底.
 */
function linkedTailRefs(refs: IncomingRef[], prevSegmentId: number): IncomingRef[] {
  return refs.filter((r) => {
    if (r.node.kind !== "reference" && r.node.kind !== "image") return false;
    const m = parseMeta(r.node.meta);
    return m.frameOf === prevSegmentId && (m.role === "尾帧" || r.edge.label === "首帧");
  });
}

interface TailFrameState {
  prevSegment: NodeRow;
  /** The linked previous-segment tail frame with a picture, if any. */
  tail: IncomingRef | null;
  /** Version the linked tail was taken from (null = never recorded). */
  tailVersionNumber: number | null;
  /** Previous segment's current version number (null = no version rows). */
  prevVersionNumber: number | null;
  prevHasResult: boolean;
  /** Linked tail exists but was taken from another version than current. */
  stale: boolean;
  /** No usable tail linked yet: 等待上一段尾帧. */
  waiting: boolean;
}

/**
 * Where a one-take segment stands with its tail frame. Staleness is by
 * version number: the previous segment regenerated or restored another
 * version after the frame was taken. A tail with no recorded version
 * (taken before version recording) is treated as usable, not stale —
 * re-extracting is offered, never forced on a guess.
 */
async function tailFrameState(
  ctx: Ctx,
  node: NodeRow,
  refs?: IncomingRef[],
): Promise<TailFrameState | null> {
  const incoming = refs ?? (await incomingRefs(ctx, node.id));
  const prev = prevSegmentRef(incoming)?.node;
  if (!prev) return null;
  const prevResult = await currentVideoResult(ctx, prev);
  const prevHasResult =
    !!prevResult.blobKey && !!prevResult.contentType?.startsWith("video/");
  const tail =
    linkedTailRefs(incoming, prev.id).find(
      (r) => !!r.node.blobKey && !!r.node.contentType?.startsWith("image/"),
    ) ?? null;
  const tailVersionNumber = tail
    ? (parseMeta(tail.node.meta).frameVersionNumber ?? null)
    : null;
  const stale =
    !!tail &&
    tailVersionNumber != null &&
    prevResult.versionNumber != null &&
    tailVersionNumber !== prevResult.versionNumber;
  return {
    prevSegment: prev,
    tail,
    tailVersionNumber,
    prevVersionNumber: prevResult.versionNumber,
    prevHasResult,
    stale,
    waiting: !tail,
  };
}

/**
 * Make the next segment's 图1 the previous segment's current-version
 * tail frame, extracting it on the host when needed. Reuse rules: an
 * up-to-date linked tail (auto or manual) is kept and moved to the
 * front; a stale auto tail node is refreshed in place (same node, new
 * picture/title/version) so repeated queue runs never stack nodes; a
 * stale manual tail is never overwritten — a new auto node takes its
 * place in front and the manual node's link into this segment is
 * removed (the node itself stays on the canvas). Throws with a
 * plain-language reason when the previous segment has no result yet
 * （等待上一段） or extraction fails; creates nothing half-finished.
 * Callers must declare privileged.extractTailFrame on their action.
 */
async function ensureOneTakeTailFrame(
  ctx: Ctx,
  prevSegment: NodeRow,
  nextSegment: NodeRow,
): Promise<{
  tailNodeId: number;
  versionNumber: number | null;
  action: "reused" | "created" | "refreshed";
  message: string;
}> {
  const db = ctx.db<typeof schema>();
  const prevResult = await currentVideoResult(ctx, prevSegment);
  if (!prevResult.blobKey || !prevResult.contentType?.startsWith("video/")) {
    throw new Error(
      `等待上一段：上一段「${prevSegment.title || "上一段"}」还没有生成结果，一镜到底要等它生成完、自动取它的尾帧作本段首帧，不能先按智能切镜生成。先生成上一段，或整链排队生成（队列按接缝走）。`,
    );
  }
  const versionText =
    prevResult.versionNumber != null ? `第${prevResult.versionNumber}版` : "当前版";
  const refs = await incomingRefs(ctx, nextSegment.id);
  const mediaRefs = refs.filter(
    (r) => r.node.kind === "reference" || r.node.kind === "image",
  );
  const moveToFront = async (edgeId: number) => {
    const ordered = [
      edgeId,
      ...mediaRefs.filter((r) => r.edge.id !== edgeId).map((r) => r.edge.id),
    ];
    await assignReferenceOrder(ctx, nextSegment.id, ordered);
  };

  const state = await tailFrameState(ctx, nextSegment, refs);
  if (state?.tail && !state.stale) {
    await moveToFront(state.tail.edge.id);
    return {
      tailNodeId: state.tail.node.id,
      versionNumber: prevResult.versionNumber,
      action: "reused",
      message: `图1已是上一段「${prevSegment.title || "上一段"}」${versionText}的尾帧`,
    };
  }

  // Extract before writing anything, so a failure leaves the canvas as-is.
  let frame: PrivilegedResponse<typeof privileged.extractTailFrame>;
  try {
    frame = await ctx.executePrivileged(privileged.extractTailFrame, {
      spaceDir: ctx.spaceDir,
      blobKey: prevResult.blobKey,
      title: (prevSegment.title || "上一段").slice(0, 200),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "抽帧服务没有返回结果";
    throw new Error(
      detail.includes("手动取尾帧")
        ? detail
        : `自动取上一段尾帧失败：${detail}。没有建半成品参考图；可以回上一段手动取尾帧、连到本段作首帧。`,
    );
  }
  const blobKey = `media/frame-${prevSegment.id}-${Date.now()}.jpg`;
  await ctx.blobs.put(blobKey, Buffer.from(frame.dataBase64, "base64"), {
    contentType: "image/jpeg",
  });
  const title =
    `${prevSegment.title || "上一段"} · 尾帧（${versionText}）`.slice(0, 200);
  const body =
    `一镜到底自动取自上一段「${prevSegment.title || "上一段"}」${versionText}第 ${frame.atSec.toFixed(1)} 秒（尾帧）。` +
    `连到「${nextSegment.title || "下一段"}」作图1首帧：本段第一帧与这一帧完全一致，不切镜，镜头运动连续。` +
    `上一段重新生成或恢复别的版本后，这张尾帧会标为与当前版不一致，可一键按当前版重新取。`;
  const frameMeta: Meta = {
    role: "尾帧",
    frameOf: prevSegment.id,
    frameAtSec: frame.atSec,
    frameVersionId: prevSegment.currentVersionId ?? undefined,
    frameVersionNumber: prevResult.versionNumber ?? undefined,
    autoTailFrame: true,
  };

  const staleTail = state?.tail ?? null;
  if (staleTail && parseMeta(staleTail.node.meta).autoTailFrame === true) {
    // Refresh the auto node in place: same card, new picture/version.
    const oldBlobKey = staleTail.node.blobKey;
    const w = staleTail.node.w;
    const h = Math.round(
      Math.min(520, Math.max(230, 125 + (w * frame.height) / frame.width)),
    );
    await db
      .update(schema.nodes)
      .set({
        title,
        body,
        h,
        status: "done",
        blobKey,
        contentType: "image/jpeg",
        meta: JSON.stringify(frameMeta),
        updatedAt: new Date(),
      })
      .where(eq(schema.nodes.id, staleTail.node.id));
    if (oldBlobKey && oldBlobKey !== blobKey) {
      await deleteBlobIfUnreferenced(ctx, oldBlobKey);
    }
    await moveToFront(staleTail.edge.id);
    await touchCanvas(ctx, nextSegment.canvasId);
    ctx.invalidateQueries();
    return {
      tailNodeId: staleTail.node.id,
      versionNumber: prevResult.versionNumber,
      action: "refreshed",
      message: `已按上一段「${prevSegment.title || "上一段"}」${versionText}重新取尾帧，更新为本段图1`,
    };
  }

  // New auto tail node beside the seam (between the two segments,
  // below them), visible and deletable like any reference node.
  const canvasNodes = (
    await db
      .select()
      .from(schema.nodes)
      .where(eq(schema.nodes.canvasId, nextSegment.canvasId))
  ).filter((n) => !n.deletedAt);
  const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
  const w = 300;
  const h = Math.round(
    Math.min(520, Math.max(230, 125 + (w * frame.height) / frame.width)),
  );
  const siblings = canvasNodes.filter(
    (n) => parseMeta(n.meta).frameOf === prevSegment.id,
  ).length;
  const [inserted] = await db
    .insert(schema.nodes)
    .values({
      canvasId: nextSegment.canvasId,
      kind: "reference",
      title,
      body,
      x: Math.round((prevSegment.x + nextSegment.x) / 2),
      y:
        Math.max(prevSegment.y + prevSegment.h, nextSegment.y + nextSegment.h) +
        50 +
        siblings * 40,
      w,
      h,
      z: maxZ + 1,
      status: "done",
      blobKey,
      contentType: "image/jpeg",
      meta: JSON.stringify(frameMeta),
    })
    .returning({ id: schema.nodes.id });
  if (!inserted) {
    await deleteBlobIfUnreferenced(ctx, blobKey);
    throw new Error("自动取尾帧保存失败，没有连到下一段");
  }
  const edgeId = await insertEdge(ctx, inserted.id, nextSegment.id, "首帧");
  if (staleTail) {
    // The stale manual tail keeps its node on the canvas; only its link
    // into this segment gives way to the current version's frame.
    await db.delete(schema.edges).where(eq(schema.edges.id, staleTail.edge.id));
  }
  const freshRefs = await incomingRefs(ctx, nextSegment.id);
  const freshMedia = freshRefs.filter(
    (r) => r.node.kind === "reference" || r.node.kind === "image",
  );
  await assignReferenceOrder(ctx, nextSegment.id, [
    edgeId,
    ...freshMedia.filter((r) => r.edge.id !== edgeId).map((r) => r.edge.id),
  ]);
  await touchCanvas(ctx, nextSegment.canvasId);
  ctx.invalidateQueries();
  return {
    tailNodeId: inserted.id,
    versionNumber: prevResult.versionNumber,
    action: "created",
    message: `已自动取上一段「${prevSegment.title || "上一段"}」${versionText}的尾帧，连到本段作图1首帧`,
  };
}

function cutInfoForChoice(
  meta: Meta,
  cutType: CutType | undefined,
  source: CutSource,
): CutInfo {
  const existing = cutInfoFromMeta(meta);
  if (!cutType) return existing ?? ordinaryCutInfo(source);
  if (existing && existing.type === cutType) return existing;
  return {
    type: cutType,
    label:
      cutType === "hard" && source === "brief"
        ? "硬切（按原稿）"
        : CUT_TYPE_LABEL[cutType],
    reason:
      source === "user"
        ? "手动改定这个接缝的切镜类型。"
        : "按原稿判断这个接缝的切镜类型。",
    detail: defaultCutDetail(cutType),
    source,
  };
}

/** The 接上一段 successor of a segment, if any. */
async function nextSegmentOf(
  ctx: Ctx,
  nodeId: number,
): Promise<NodeRow | null> {
  const db = ctx.db<typeof schema>();
  const outgoing = await db
    .select()
    .from(schema.edges)
    .where(and(eq(schema.edges.fromId, nodeId), isNull(schema.edges.deletedAt)));
  for (const edge of outgoing) {
    if (edge.label !== "接上一段") continue;
    const target = await getNodeIncludingDeleted(ctx, edge.toId);
    if (target && !target.deletedAt && target.kind === "video" && !isStitchedOutputNode(target)) {
      return target;
    }
  }
  return null;
}

async function incomingSeamDescriptor(
  ctx: Ctx,
  node: NodeRow,
): Promise<SeamDescriptor | null> {
  const refs = await incomingRefs(ctx, node.id);
  const seam = seamModeOf(node, refs);
  if (!seam) return null;
  return {
    mode: seam,
    cut:
      seam === "shot-cut"
        ? (cutInfoFromMeta(parseMeta(node.meta)) ?? ordinaryCutInfo())
        : null,
  };
}

async function outgoingSeamDescriptor(
  ctx: Ctx,
  node: NodeRow,
): Promise<SeamDescriptor | null> {
  const next = await nextSegmentOf(ctx, node.id);
  if (!next) return null;
  return incomingSeamDescriptor(ctx, next);
}

function rewriteSegmentBody(
  node: NodeRow,
  meta: Meta,
  incoming: SeamDescriptor | null,
  outgoing: SeamDescriptor | null,
): string {
  return applySegmentConstraints(node.body, {
    incoming,
    outgoing,
    internalCuts: meta.internalCuts,
    noCutIntervals: meta.noCutIntervals,
    legacyWholeOneTake: isLegacyWholeOneTake(meta),
  });
}

/**
 * Set one seam's continuation choice (stored on the downstream
 * segment): 一镜到底 tail-frame hand-off or 智能切镜 with a cut type.
 * Rewrites both neighbouring prompts' seam staging, guarantees the
 * boundary no-cut intervals for a one-take seam, and disconnects a
 * linked previous tail frame when switching to smart cut (the frame
 * node stays on the canvas). Other seams are untouched — mixed chains
 * are the point.
 */
async function setSegmentSeamInternal(
  ctx: Ctx,
  args: {
    nodeId: number;
    mode: SeamChoice;
    cutType?: CutType;
    source?: CutSource;
    reason?: string;
  },
): Promise<{
  nodeId: number;
  prevNodeId: number;
  seamMode: SeamChoice;
  seamLabel: string;
  cut: CutInfo | null;
  disconnectedTailCount: number;
  message: string;
}> {
  const db = ctx.db<typeof schema>();
  const node = await getNode(ctx, args.nodeId);
  if (node.kind !== "video" || isStitchedOutputNode(node)) {
    throw new Error("只有视频段有入接缝承接方式");
  }
  if (node.status === "generating") {
    throw new Error("这一段正在生成，等它完成后再改接缝承接方式");
  }
  const refs = await incomingRefs(ctx, node.id);
  const prev = prevSegmentRef(refs)?.node;
  if (!prev) {
    throw new Error("这一段没有上一段（没有「接上一段」连线），没有入接缝可改；先连上一段再设置承接方式");
  }
  const source = args.source ?? "user";
  const meta = parseMeta(node.meta);
  const prevMeta = parseMeta(prev.meta);
  const cut =
    args.mode === "shot-cut"
      ? cutInfoForChoice(meta, args.cutType, source)
      : null;
  const descriptor: SeamDescriptor = { mode: args.mode, cut };
  const label = seamLabelForMeta(
    cut
      ? { ...meta, cutType: cut.type, cutLabel: cut.label, cutSource: cut.source }
      : meta,
    args.mode,
  );
  const duration = Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC);
  const prevDuration = Math.min(prevMeta.durationSec ?? 10, SEGMENT_LIMIT_SEC);

  let intervals = normalizeNoCutIntervals(meta.noCutIntervals ?? [], duration);
  let prevIntervals = normalizeNoCutIntervals(
    prevMeta.noCutIntervals ?? [],
    prevDuration,
  );
  if (args.mode === "one-take") {
    intervals = ensureBoundaryNoCutInterval(
      intervals,
      duration,
      "incoming",
      meta.internalCuts ?? [],
      source,
    );
    prevIntervals = ensureBoundaryNoCutInterval(
      prevIntervals,
      prevDuration,
      "outgoing",
      prevMeta.internalCuts ?? [],
      source,
    );
  } else {
    // Drop only auto-added boundary intervals from a previous one-take
    // choice; brief/user intervals (e.g. 后10秒无切镜） stay as written.
    intervals = intervals.filter(
      (i) =>
        !(
          i.startSec <= 0.05 &&
          i.source !== "brief" &&
          (i.reason ?? "").startsWith("一镜到底入接缝")
        ),
    );
    prevIntervals = prevIntervals.filter(
      (i) =>
        !(
          i.endSec >= prevDuration - 0.05 &&
          i.source !== "brief" &&
          (i.reason ?? "").startsWith("一镜到底出接缝")
        ),
    );
  }

  const nextMeta: Meta = {
    ...meta,
    seamMode: args.mode,
    seamSource: source,
    seamReason:
      args.reason?.trim().slice(0, 1000) ||
      (source === "user"
        ? `手动把这个接缝改成${label}。`
        : `按原稿把这个接缝定为${label}。`),
    oneTake: args.mode === "one-take" ? true : undefined,
    ...(cut
      ? {
          cutType: cut.type,
          cutLabel: cut.label,
          cutReason: cut.reason,
          cutDetail: cut.detail,
          cutSource: cut.source,
        }
      : {}),
    noCutIntervals: intervals,
    splitScope: meta.splitScope
      ? meta.splitScope.replace(/，[^，）]*）$/, `，${label}）`)
      : meta.splitScope,
  };
  const openingBase =
    stripCutStateNote(meta.openingState ?? "").replace(
      /^(?:镜头切换承接|智能切镜)(?: · [^：]+)?：/,
      "",
    ) || stripCutStateNote(prevMeta.endingState ?? "");
  if (openingBase) {
    nextMeta.openingState = withSeamStateNote(openingBase, descriptor, "incoming");
  }
  const nextPrevMeta: Meta = {
    ...prevMeta,
    noCutIntervals: prevIntervals,
    endingState: prevMeta.endingState
      ? withSeamStateNote(prevMeta.endingState, descriptor, "outgoing")
      : prevMeta.endingState,
  };

  const prevIncoming = await incomingSeamDescriptor(ctx, prev);
  const nodeOutgoing = await outgoingSeamDescriptor(ctx, node);
  const prevBody = rewriteSegmentBody(prev, nextPrevMeta, prevIncoming, descriptor);
  const nodeBody = rewriteSegmentBody(node, nextMeta, descriptor, nodeOutgoing);

  let disconnectedTailCount = 0;
  if (args.mode === "shot-cut") {
    for (const tailRef of linkedTailRefs(refs, prev.id)) {
      await db.delete(schema.edges).where(eq(schema.edges.id, tailRef.edge.id));
      disconnectedTailCount += 1;
    }
  }
  await db
    .update(schema.nodes)
    .set({
      body: prevBody,
      meta: JSON.stringify(nextPrevMeta),
      updatedAt: new Date(),
    })
    .where(eq(schema.nodes.id, prev.id));
  await db
    .update(schema.nodes)
    .set({
      body: nodeBody,
      meta: JSON.stringify(nextMeta),
      updatedAt: new Date(),
    })
    .where(eq(schema.nodes.id, node.id));
  await touchCanvas(ctx, node.canvasId);
  ctx.invalidateQueries();
  return {
    nodeId: node.id,
    prevNodeId: prev.id,
    seamMode: args.mode,
    seamLabel: label,
    cut,
    disconnectedTailCount,
    message:
      args.mode === "one-take"
        ? `这个接缝已改成一镜到底 · 尾帧承接：本段等上一段完成、自动取尾帧连图1再生成，两边提示词与无切镜区间已同步；其它接缝不变。`
        : `这个接缝已改成${label}：本段不依赖上一段尾帧、按顺序直接排队，上一段失败也不阻塞本段${disconnectedTailCount > 0 ? `；已断开上一段尾帧连线（尾帧节点保留在画布上）` : ""}；其它接缝不变。`,
  };
}

/** Prompt nodes linked into a node supply its generation brief, in link order. */
function linkedPromptRefs(refs: IncomingRef[]): IncomingRef[] {
  return refs.filter((r) => r.node.kind === "prompt" && r.node.body.trim());
}

/** Prompt nodes this node links OUT to — the reversed direction. */
async function outgoingPromptNodes(ctx: Ctx, nodeId: number): Promise<NodeRow[]> {
  const db = ctx.db<typeof schema>();
  const outgoing = await db
    .select()
    .from(schema.edges)
    .where(
      and(eq(schema.edges.fromId, nodeId), isNull(schema.edges.deletedAt)),
    )
    .orderBy(asc(schema.edges.id));
  const prompts: NodeRow[] = [];
  for (const edge of outgoing) {
    const target = await getNodeIncludingDeleted(ctx, edge.toId);
    if (target && !target.deletedAt && target.kind === "prompt")
      prompts.push(target);
  }
  return prompts;
}

/**
 * Why this node cannot generate yet, or null when it can. A brief counts
 * from either source: the node's own body, or any prompt node linked
 * INTO it (提示词 → 图片/视频段） with text — the image node's own box
 * may stay empty then, and its text, when present, is a supplement.
 * When neither source has text, say exactly which case it is: a reversed
 * link （图片 → 提示词， whose text is never carried in), a linked-in
 * prompt node that is itself empty, or no prompt at all.
 */
async function generationBriefError(ctx: Ctx, node: NodeRow): Promise<string | null> {
  if (node.body.trim()) return null;
  const refs = await incomingRefs(ctx, node.id);
  if (linkedPromptRefs(refs).length > 0) return null;
  // A linked 人物档案 with text rules is a brief source too: its
  // 特征/服装/禁止项 enter the composed prompt, so the node's own box
  // may stay empty (the scene can come from the profile alone).
  const profiles = refs.filter((r) => r.node.kind === "character");
  if (profiles.some((r) => hasCharacterText(r.node))) return null;
  const selfLabel = node.kind === "video" ? "视频段" : "图片节点";
  // Reversed profile link （图片 → 档案）: the profile injects nothing
  // that way; name the direction instead of a generic fill-in prompt.
  const db = ctx.db<typeof schema>();
  const outgoing = await db
    .select()
    .from(schema.edges)
    .where(and(eq(schema.edges.fromId, node.id), isNull(schema.edges.deletedAt)));
  const reversedProfiles: NodeRow[] = [];
  for (const edge of outgoing) {
    const target = await getNodeIncludingDeleted(ctx, edge.toId);
    if (target && !target.deletedAt && target.kind === "character") {
      reversedProfiles.push(target);
    }
  }
  if (reversedProfiles.length > 0) {
    const names = reversedProfiles
      .map((n) => `「${characterName(n)}」`)
      .join("、");
    return `连线方向反了：现在是${selfLabel}连到人物档案${names}，档案的特征、服装、禁止项和参考图不会被带入生成。请删掉这条线，改成从人物档案连到这个${selfLabel}（人物档案 → ${selfLabel}），或直接在本节点框里写提示词。`;
  }
  if (profiles.length > 0) {
    const names = profiles.map((r) => `「${characterName(r.node)}」`).join("、");
    return `连入的人物档案${names}里还没有文字（特征、固定服装、禁止项都是空的），这个节点自己的框也是空的。在档案里写好，或直接在本节点框里写，再生成。`;
  }
  const reversed = (await outgoingPromptNodes(ctx, node.id)).filter((n) => n.body.trim());
  if (reversed.length > 0) {
    const names = reversed.map((n) => `「${n.title || "提示词"}」`).join("、");
    return `连线方向反了：现在是${selfLabel}连到提示词节点${names}，提示词不会被带入生成。请删掉这条线，改成从提示词节点连到这个${selfLabel}（提示词 → ${selfLabel}），或直接在本节点框里写提示词。`;
  }
  const emptyLinked = refs.filter((r) => r.node.kind === "prompt");
  if (emptyLinked.length > 0) {
    const names = emptyLinked.map((r) => `「${r.node.title || "提示词"}」`).join("、");
    return `连入的提示词节点${names}里还没有文字，这个节点自己的框也是空的。在提示词节点里写好，或直接在本节点框里写，再生成。`;
  }
  return node.kind === "video"
    ? "这一段还没有提示词：在本节点框里写，或把一个有内容的提示词节点连到这一段（从提示词节点连到视频段），再生成。"
    : "还没有提示词：在本节点框里写，或把一个有内容的提示词节点连到这里（从提示词节点连到图片节点），再生成。";
}

/**
 * Assemble the full generation prompt for a node: reference-lock rules first
 * (same order every segment), then the seam rule, the brief (linked prompt
 * nodes first, then the node's own text), dialogue, sound, negatives and
 * the seam states. This is the text the user can paste into chat, and the
 * text handed to the background generation task.
 */
async function composePrompt(
  ctx: Ctx,
  node: NodeRow,
  opts?: {
    /**
     * Which linked pictures the lock-role lines describe. Default "all"
     * (the copyable prompt and built-in flow, unchanged). A preset-model
     * 文生图 sends text only, so it uses "none" — no lock lines pointing
     * at pictures that are not attached. A preset-model 图生图 attaches
     * exactly the references that have a picture, in link order, so it
     * uses "with-media" and 图1/图2 numbering matches the attachments.
     */
    mediaRefs?: "all" | "with-media" | "none";
  },
): Promise<string> {
  const meta = parseMeta(node.meta);
  const refs = await incomingRefs(ctx, node.id);
  const effective = await effectiveRefs(ctx, node.id, refs);
  const lines: string[] = [];

  const mediaRefMode = opts?.mediaRefs ?? "all";
  // Effective order （首帧 → 人物档案参考图 → 直连参考图， duplicates sent
  // once). In "all" mode a direct reference without a picture keeps its
  // lock line (existing behavior, preview warns); a profile picture
  // without an image file is skipped entirely so 图N numbering follows
  // the pictures actually sent.
  const mediaRefs =
    mediaRefMode === "none"
      ? []
      : effective.refs.filter((r) =>
          mediaRefMode === "all"
            ? r.source === "direct" || hasImageFile(r.node)
            : hasImageFile(r.node),
        );
  const prevSegment = prevSegmentRef(refs);
  const seam =
    node.kind === "video" ? seamModeOf(node, [...refs, ...effective.refs]) : null;
  mediaRefs.forEach((r, i) => {
    const role = refRole(r);
    const name = `${r.node.title || `参考图${i + 1}`}${effectiveRefSourceText(r)}`;
    if (
      seam === "one-take" &&
      prevSegment &&
      parseMeta(r.node.meta).frameOf === prevSegment.node.id &&
      (role === "尾帧" || r.edge.label === "首帧")
    ) {
      lines.push(
        `图${i + 1}（${name}）是上一段的尾帧，本段第一帧与该图完全一致，不切镜，镜头运动连续。`,
      );
    } else if (
      seam === "shot-cut" &&
      prevSegment &&
      parseMeta(r.node.meta).frameOf === prevSegment.node.id &&
      (role === "尾帧" || r.edge.label === "首帧")
    ) {
      lines.push(
        `图${i + 1}（${name}）是上一段尾帧，只作人物/场景锚点参考；本段入接缝是智能切镜，切到新镜头、新构图，不要与该图逐帧一致，也不要把它当首帧锁定。`,
      );
    } else if (role === "首帧" || (role !== "尾帧" && r.edge.label === "首帧")) {
      lines.push(
        `图${i + 1}（${name}）是首帧，画面从这一帧开始，不切镜，不要把后面的状态提前带进来。`,
      );
    } else if (role === "尾帧") {
      lines.push(
        `图${i + 1}（${name}）是上一段的尾帧，本段开头与这一帧的状态一致（位置、离镜头距离、镜头高度），不切镜，从这里接续。`,
      );
    } else if (role === "自由参考") {
      lines.push(`图${i + 1}（${name}）是自由参考，只参考它的整体感觉。`);
    } else {
      lines.push(`图${i + 1}（${name}）只锁${role.replace(/^锁/, "")}，不要把图${i + 1}里其余内容带进来。`);
    }
  });
  // Saved per-seam choice is authoritative: compose always states the
  // incoming seam itself and strips the body's own incoming/internal
  // lines below, so an edited-away or stale line can never contradict
  // the saved seam, cut type, internal cuts or no-cut intervals. The
  // The outgoing seam's preparation line is likewise injected from
  // the next segment's saved choice below, so a stale body line can
  // never contradict it either.
  const cutInfo =
    seam === "shot-cut" ? (cutInfoFromMeta(meta) ?? ordinaryCutInfo()) : null;
  const outgoingDescriptor =
    node.kind === "video" ? await outgoingSeamDescriptor(ctx, node) : null;
  // 三层接缝前两层（景别锁定/速度恒定）按保存的逐接缝承接注入拼词：
  // 一镜到底/首帧锁定入接缝得景别锁定+速度恒定开头半，被一镜到底接缝
  // 承接的段得速度恒定结尾半（最后一段不得），智能切镜接缝不注入。
  // 正文里已有的系统注入行下面会被剥离、这里重新注入；用户手写的
  // 等价说法则不重复注入。
  const incomingContinuous =
    !!prevSegment && (seam === "one-take" || seam === "first-frame");
  const openingContinuous =
    node.kind === "video" &&
    !prevSegment &&
    (seamChoiceOfMeta(meta) === "one-take" ||
      mediaRefs.some(
        (r) => refRole(r) === "首帧" || r.edge.label === "首帧",
      ));
  const outgoingContinuous =
    outgoingDescriptor?.mode === "one-take" ||
    outgoingDescriptor?.mode === "first-frame";
  const threeLayer =
    node.kind === "video"
      ? threeLayerSeamLines({
          incomingContinuous,
          openingContinuous,
          outgoingContinuous,
          userText: [
            node.body,
            ...linkedPromptRefs(refs).map((r) => r.node.body),
            meta.openingState ?? "",
            meta.endingState ?? "",
          ].join("\n"),
        })
      : { head: [] as string[], tail: [] as string[] };
  if (prevSegment && seam === "one-take") {
    const tailLinked = linkedTailRefs(refs, prevSegment.node.id).some(
      (r) => !!r.node.blobKey && !!r.node.contentType?.startsWith("image/"),
    );
    lines.push(
      tailLinked
        ? `承接方式：一镜到底，图1是上一段尾帧，本段第一帧与该图完全一致，不切镜，镜头运动连续。紧接上一段「${prevSegment.node.title || "上一段"}」，人物位置、朝向、距镜头距离、镜头高度和道具状态都从尾帧那一刻继续；参考图顺序与分工、提示词骨架（风格、视角、声音、禁止项）本段照样重复。`
        : `承接方式：一镜到底（等待上一段尾帧）。紧接上一段「${prevSegment.node.title || "上一段"}」，生成前会自动取上一段当前版的尾帧连作图1首帧，本段第一帧与该图完全一致，不切镜，镜头运动连续；尾帧还没连入前，不要把这一段理解成智能切镜。`,
    );
  } else if (prevSegment && seam === "first-frame") {
    lines.push(
      `承接方式：首帧锁定。紧接上一段「${prevSegment.node.title || "上一段"}」，已指定首帧画面，本段不切镜，开头与首帧/上一段尾帧的状态一致，从那里继续。参考图顺序与分工与上一段完全相同，提示词骨架（风格、视角、声音、禁止项）本段照样重复。`,
    );
  } else if (prevSegment && seam === "shot-cut" && cutInfo) {
    lines.push(
      `${cutIncomingLine(cutInfo)}紧接上一段「${prevSegment.node.title || "上一段"}」的叙事，不要假装与上一段是同一连续画面；参考图顺序与分工与上一段完全相同，提示词骨架（风格、视角、声音、禁止项）本段照样重复。`,
    );
  }
  lines.push(...threeLayer.head);
  const recordedInternalCuts =
    node.kind === "video" ? meta.internalCuts : undefined;
  const recordedIntervals =
    node.kind === "video" ? meta.noCutIntervals : undefined;
  const legacyWholeOneTake = node.kind === "video" && isLegacyWholeOneTake(meta);
  if (
    (recordedInternalCuts || recordedIntervals) &&
    !legacyWholeOneTake
  ) {
    lines.push(
      internalCutsLine(
        recordedInternalCuts ?? [],
        recordedIntervals ?? [],
        // Handwritten-anchor dedupe looks at the same prose generation
        // sends: own body plus linked prompt nodes, injected lines off.
        stripCutConstraintLines(
          [
            node.body,
            ...linkedPromptRefs(refs).map((r) => r.node.body),
          ].join("\n"),
        ),
      ),
    );
  }
  const ownBodyText =
    prevSegment ||
    outgoingDescriptor ||
    recordedInternalCuts ||
    recordedIntervals ||
    legacyWholeOneTake ||
    incomingContinuous ||
    openingContinuous ||
    outgoingContinuous
      ? stripCutConstraintLines(node.body)
      : node.body.trim();
  const openingState =
    (seam === "first-frame" || seam === "one-take") &&
    /^(镜头切换承接|智能切镜)/.test(meta.openingState ?? "")
      ? ""
      : (meta.openingState ?? "").replace(
          /^(?:镜头切换承接|智能切镜)(?: · [^：]+)?：/,
          "",
        );
  if (openingState) {
    lines.push(
      seam === "shot-cut"
        ? `上一段结尾与本段切入（智能切镜 · ${cutInfo?.label ?? "普通镜头切换"}，保留锚点即可，不必与上一段最后一帧逐帧一致）：${openingState}`
        : seam === "one-take"
          ? `开头状态（与上一段结尾/尾帧完全一致，不切镜）：${openingState}`
          : seam === "first-frame"
            ? `开头状态（与首帧/上一段结尾一致，不切镜）：${openingState}`
            : `开头状态：${openingState}`,
    );
  }
  // 人物档案 text rules ride along in every mode — including 文生图,
  // where the profile's pictures are not sent but its 特征/服装/禁止项
  // still constrain the result. Editing the profile changes this text
  // for every linked node on its next generation.
  for (const profile of effective.profiles) {
    const textLines = characterTextLines(profile.node);
    if (textLines.length === 0) continue;
    lines.push(
      `人物档案「${characterName(profile.node)}」（人物一致性规则，每次生成都遵守，不要改动人物长相、发型、年龄感和固定服装）：\n${textLines.join("\n")}`,
    );
  }
  if (lines.length) lines.push("");

  if (node.kind === "video") {
    if (meta.splitScope) {
      lines.push(
        `拆段范围：本段只生成${meta.splitScope}。完整原稿或提示词中超出本段范围的动作不要在本段提前演，也不要压缩进本段。`,
      );
    }
    lines.push(
      `生成一段约${Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC)}秒的视频（单段最长约30秒，按这个时长完整生成，不要自行缩短）。`,
    );
    if ((meta.durationSec ?? 10) > SEGMENT_LIMIT_SEC) {
      lines.push(
        `注意：原设定${meta.durationSec}秒超过单段约30秒的上限，本次只生成约30秒的一段，不要把全部内容压缩进这一段；其余部分应拆到下一段。`,
      );
    }
  }
  // Linked prompt nodes are the brief: their full text goes into generation
  // verbatim. (Before this, only the node's own body was used, so a fresh
  // empty video segment linked from a prompt node generated from nothing
  // but the duration line and came back unrelated to the prompt.)
  const promptRefs = linkedPromptRefs(refs);
  const seenBriefs = new Set<string>();
  for (const r of promptRefs) {
    const brief = r.node.body.trim();
    if (seenBriefs.has(brief)) continue;
    seenBriefs.add(brief);
    lines.push(
      `提示词节点「${r.node.title || "提示词"}」的内容（必须严格按此生成，不要另编画面）：\n${brief}`,
    );
    const promptMeta = parseMeta(r.node.meta);
    if (promptMeta.dialogue) lines.push(`对白：${promptMeta.dialogue}`);
    if (promptMeta.sound) lines.push(`声音：${promptMeta.sound}`);
    if (promptMeta.negative) lines.push(`不要：${promptMeta.negative}`);
  }
  if (ownBodyText && !seenBriefs.has(ownBodyText)) {
    lines.push(
      promptRefs.length
        ? `这一段自己的补充（与上面的提示词一起遵守）：\n${ownBodyText}`
        : ownBodyText,
    );
  }
  if (meta.dialogue) lines.push(`对白：${meta.dialogue}`);
  if (meta.sound) lines.push(`声音：${meta.sound}`);
  if (meta.negative) lines.push(`不要：${meta.negative}`);
  if (meta.endingState) lines.push(`结尾停在：${meta.endingState}`);
  const outgoingLine = seamOutgoingLine(outgoingDescriptor);
  if (outgoingLine) lines.push(outgoingLine);
  lines.push(...threeLayer.tail);
  return lines.join("\n");
}

/**
 * The exact text built-in 文生图 sends to generate_media: the default
 * composePrompt assembly (reference-lock lines included, pictures not
 * attached). The generation preview reads the same function, so what
 * it shows is what generation sends — never a second assembly.
 */
async function builtInTextPrompt(ctx: Ctx, node: NodeRow): Promise<string> {
  return composePrompt(ctx, node);
}

// ── 批量生成队列 (batch generation queue) ────────────────────────────────
//
// Queue state lives in generation_queues / generation_queue_items so it
// survives refresh and reopening the canvas. Execution is strictly
// sequential in chain order: starting a queue launches only the first
// queued segment through the same background generation path a single
// segment uses (startBackgroundGeneration), and completeGeneration —
// the callback that already returns every background result — marks
// that item done/failed and launches the next. A failed segment is
// recorded with its reason and the queue moves on; it never stalls the
// rest. Cancelling cancels every not-yet-started item; the segment
// already generating cannot truly be cancelled, so the queue sits in
// "cancelling" until it returns, then settles as cancelled. Execution
// follows each seam separately (snapshotted on the queue item): before
// a segment whose incoming seam is 一镜到底 starts, the previous
// segment's current-version tail frame is extracted and linked in as
// 图1; if the previous segment failed (or has no result), that segment
// settles as "waiting" （等待上一段） instead of starting shot-cut,
// while a later 智能切镜 segment still queues and runs — one failure
// blocks only the one-take seams behind it. 只重试失败段 re-queues
// failed + waiting together, re-deriving seam choices, so a successful
// retry automatically continues the tail-frame hand-off.
//
// Every chain segment gets an item, including precheck-excluded and
// default-skipped ones (status "skipped" + reason), so the panel can
// account for the whole chain before and after the run.

type QueueRow = typeof schema.generationQueues.$inferSelect;
type QueueItemRow = typeof schema.generationQueueItems.$inferSelect;
type QueueMode = QueueRow["mode"];

const queueItemOut = z.object({
  id: z.number(),
  nodeId: z.number(),
  position: z.number(),
  title: z.string(),
  status: z.enum([
    "queued",
    "running",
    "done",
    "failed",
    "skipped",
    "cancelled",
    "waiting",
  ]),
  reason: z.string(),
  versionNumber: z.number().nullable(),
  /** Incoming seam snapshot for this item (null on pre-per-seam queues). */
  seamMode: z
    .enum(["one-take", "shot-cut", "first-frame", "opening"])
    .nullable(),
  seamLabel: z.string().nullable(),
  updatedAt: z.string(),
});

const queueCountsOut = z.object({
  total: z.number(),
  queued: z.number(),
  running: z.number(),
  done: z.number(),
  failed: z.number(),
  skipped: z.number(),
  cancelled: z.number(),
  waiting: z.number(),
});

const queueOut = z.object({
  id: z.number(),
  canvasId: z.number(),
  chainKey: z.string(),
  mode: z.enum(["missing", "all", "retry"]),
  status: z.enum(["running", "cancelling", "done", "cancelled"]),
  /** Derived summary: at least one seam in this run is 一镜到底. */
  oneTake: z.boolean(),
  items: z.array(queueItemOut),
  counts: queueCountsOut,
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
});

type QueueOut = z.infer<typeof queueOut>;

function queueCounts(items: QueueItemRow[]): z.infer<typeof queueCountsOut> {
  const counts = {
    total: items.length,
    queued: 0,
    running: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    waiting: 0,
  };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

async function queueItemsOf(ctx: Ctx, queueId: number): Promise<QueueItemRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.generationQueueItems)
    .where(eq(schema.generationQueueItems.queueId, queueId))
    .orderBy(
      asc(schema.generationQueueItems.position),
      asc(schema.generationQueueItems.id),
    );
}

async function toQueueOut(ctx: Ctx, queue: QueueRow): Promise<QueueOut> {
  const items = await queueItemsOf(ctx, queue.id);
  return {
    id: queue.id,
    canvasId: queue.canvasId,
    chainKey: queue.chainKey,
    mode: queue.mode,
    status: queue.status,
    oneTake: queue.oneTake,
    items: items.map((item) => ({
      id: item.id,
      nodeId: item.nodeId,
      position: item.position,
      title: item.titleSnapshot,
      status: item.status,
      reason: item.reason,
      versionNumber: item.versionNumber,
      seamMode: item.seamMode,
      seamLabel: item.seamLabel,
      updatedAt: item.updatedAt.toISOString(),
    })),
    counts: queueCounts(items),
    createdAt: queue.createdAt.toISOString(),
    updatedAt: queue.updatedAt.toISOString(),
    finishedAt: queue.finishedAt?.toISOString() ?? null,
  };
}

async function getQueue(ctx: Ctx, queueId: number): Promise<QueueRow> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.generationQueues)
    .where(eq(schema.generationQueues.id, queueId))
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error("这个生成队列不存在，可能已被删除");
  return row;
}

/**
 * Queues the panel/cards need: every still-active queue on the canvas
 * (however old) plus the most recent finished ones for the summary and
 * 只重试失败段 entry. Newest first.
 */
async function loadQueuesForCanvas(ctx: Ctx, canvasId: number): Promise<QueueOut[]> {
  const db = ctx.db<typeof schema>();
  const active = await db
    .select()
    .from(schema.generationQueues)
    .where(eq(schema.generationQueues.canvasId, canvasId))
    .orderBy(desc(schema.generationQueues.id));
  const keep = new Map<number, QueueRow>();
  let finishedKept = 0;
  for (const queue of active) {
    if (queue.status === "running" || queue.status === "cancelling") {
      keep.set(queue.id, queue);
    } else if (finishedKept < 10) {
      keep.set(queue.id, queue);
      finishedKept += 1;
    }
  }
  const rows = [...keep.values()].sort((a, b) => b.id - a.id);
  return Promise.all(rows.map((q) => toQueueOut(ctx, q)));
}

/** The queued/running item holding this node, if any (duplicate guard). */
async function activeQueueItemForNode(
  ctx: Ctx,
  nodeId: number,
  excludeItemId?: number,
): Promise<QueueItemRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.generationQueueItems)
    .where(eq(schema.generationQueueItems.nodeId, nodeId))
    .orderBy(desc(schema.generationQueueItems.id));
  return (
    rows.find(
      (r) =>
        (r.status === "queued" || r.status === "running") && r.id !== excludeItemId,
    ) ?? null
  );
}

async function assertNotQueued(ctx: Ctx, nodeId: number, actionText: string) {
  const item = await activeQueueItemForNode(ctx, nodeId);
  if (item) {
    throw new Error(
      `这一段已在批量生成队列中（${item.status === "running" ? "生成中" : "排队中"}），等队列轮到它或先取消队列，再${actionText}，避免双开`,
    );
  }
}

/**
 * Queue mutations (create / cancel / retry / completion advance /
 * delete-node cleanup) run one at a time in this process, so two
 * near-simultaneous starts cannot both pass the duplicate checks or
 * launch two segments of one queue.
 */
let queueLock: Promise<unknown> = Promise.resolve();
function withQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueLock.then(fn, fn);
  queueLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// Over-30-second detection for the queue precheck. The panel has the
// full scanner (client detectDurationWarning); the server re-checks the
// same headline cases so a queue can never be talked into generating an
// unsplit long brief segment by segment: duration setting, stated
// durations (60秒 / 六十秒 / 1分钟), timed-beat ranges ending past 30s
// (0-60秒 / 30-60秒) and beat stamps (0:45：). A brief stated at 30s or
// under is fine whole. A split-scoped segment
// keeps the full original text for context and is not re-flagged for
// it; quoted dialogue and negated mentions （不要20秒） do not count.
const QUEUE_CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9,
};

function queueParseChineseNumber(s: string): number | null {
  let total = 0;
  let rest = s;
  const hundredAt = rest.indexOf("百");
  if (hundredAt >= 0) {
    const head = rest.slice(0, hundredAt);
    total += (head ? (QUEUE_CN_DIGITS[head] ?? NaN) : 1) * 100;
    rest = rest.slice(hundredAt + 1);
  }
  const tenAt = rest.indexOf("十");
  if (tenAt >= 0) {
    const head = rest.slice(0, tenAt);
    total += (head ? (QUEUE_CN_DIGITS[head] ?? NaN) : 1) * 10;
    rest = rest.slice(tenAt + 1);
  }
  if (rest) total += QUEUE_CN_DIGITS[rest] ?? NaN;
  return Number.isFinite(total) && total > 0 ? total : null;
}

function queueOverlongReason(
  segment: NodeRow,
  linkedPrompts: NodeRow[],
  purpose: "queue" | "preview" = "queue",
): string | null {
  const meta = parseMeta(segment.meta);
  const formatSec = (n: number) =>
    Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
  if ((meta.durationSec ?? 10) > SEGMENT_LIMIT_SEC) {
    return `超过30秒未拆：时长设置是${formatSec(meta.durationSec ?? 0)}秒，一段一次最长生成约30秒，先拆段或把时长改到30秒内`;
  }
  if (meta.splitScope) return null;
  const texts: { label: string; text: string }[] = [
    { label: "标题", text: segment.title },
    { label: "这一段的提示词", text: segment.body },
    ...linkedPrompts.flatMap((p) => [
      { label: `提示词「${p.title || "提示词"}」的标题`, text: p.title },
      { label: `提示词「${p.title || "提示词"}」`, text: p.body },
    ]),
  ];
  let worst = 0;
  let worstLabel = "";
  const consider = (sec: number, label: string) => {
    if (sec > SEGMENT_LIMIT_SEC && sec > worst) {
      worst = sec;
      worstLabel = label;
    }
  };
  for (const { label, text: raw } of texts) {
    if (!raw.trim()) continue;
    // Full-width digits read the same; quoted dialogue is not a brief.
    const text = raw
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/「[^」]*」/g, "")
      .replace(/“[^”]*”/g, "");
    const numRe =
      /(\d+(?:\.\d+)?|[一二两三四五六七八九十百]+)\s*(分钟|分半|分|秒钟|秒)/g;
    for (const m of text.matchAll(numRe)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 6), m.index ?? 0);
      if (/(不要|不是|别做|别生成|禁止|避免)\s*$/.test(before)) continue;
      const token = m[1] ?? "";
      const value = /^\d/.test(token)
        ? Number(token)
        : queueParseChineseNumber(token);
      if (value == null || !Number.isFinite(value)) continue;
      const unit = m[2] ?? "秒";
      const sec =
        unit === "分钟" || unit === "分"
          ? value * 60
          : unit === "分半"
            ? value * 60 + 30
            : value;
      consider(sec, label);
    }
    if (/半分钟/.test(text)) consider(30, label);
    const stampRe = /(?:^|[\n。；;])\s*(\d{1,2}):([0-5]\d)\s*[:：]/gm;
    for (const m of text.matchAll(stampRe)) {
      if (Number(m[1]) <= 9) consider(Number(m[1]) * 60 + Number(m[2]), label);
    }
    const stampRangeRe = /(\d{1,2}):([0-5]\d)\s*[-–—~～至到]\s*(\d{1,2}):([0-5]\d)/g;
    for (const m of text.matchAll(stampRangeRe)) {
      if (Number(m[3]) <= 9) consider(Number(m[3]) * 60 + Number(m[4]), label);
    }
  }
  return worst > 0
    ? `超过30秒未拆：${worstLabel}写了约${formatSec(worst)}秒，一段一次最长生成约30秒，先拆段（智能分镜或一键拆段）${purpose === "queue" ? "再排队" : "再生成"}`
    : null;
}

/**
 * A segment whose own text/meta declares first-frame lock （首帧锁定 /
 * 与上一段尾帧一致 / 不切镜接续…) needs an actual tail-frame picture
 * linked in; without the declaration, no first frame simply means the
 * shot-cut default. Shared by the queue precheck and the generation
 * preview so both flag exactly the same declarations.
 */
function declaresFirstFrameLock(meta: Meta, body: string): boolean {
  // Negated mentions （不是首帧锁定 / 不要首帧锁定） declare the opposite.
  const declaredText = `${meta.splitScope ?? ""}\n${meta.openingState ?? ""}\n${body}`.replace(
    /(不要|不是|没有|未指定|避免|禁止|别)\s*(首帧锁定|尾帧锁定|锁定首帧|锁定尾帧)/g,
    "",
  );
  return /首帧锁定|尾帧锁定|锁定首帧|锁定尾帧|以上一段尾帧为首帧|以尾帧为首帧|与上一段尾帧一致|与上段尾帧一致|不切镜接续上一段|不切镜接续上段/.test(
    declaredText,
  );
}

// ── 提示词体检 (prompt health check, local rules only) ────────────────────
//
// Pure local text/link rules — no model call, no token/quota spend, ever.
// Runs inside the generation preview (panel + queue per-segment preview)
// and the batch-queue precheck, over exactly the texts generation would
// assemble: node body, linked prompt nodes (body/dialogue/sound/
// negative), node meta fields, linked 人物档案 text, and the effective
// reference list (首帧 → 档案 → 直连, duplicates already sent once).
// Every warning quotes the two conflicting snippets with their source
// labels so the user can find and fix them; fixing the text and letting
// the preview refresh makes the warning disappear. Warnings only —
// generation and queueing are never blocked and the prompt is never
// auto-edited. Rules are deliberately narrow （宁缺毋滥）: quoted dialogue
// is masked out of prohibition searches, negated mentions （不要锁脸 /
// 不是首帧锁定 / 不要出现字幕） do not count, a split-scoped segment's
// full-original timeline is not re-judged, and the over-30-second
// warning already reported by queueOverlongReason is never repeated.

interface PromptHealthWarning {
  code: string;
  message: string;
}

interface HealthTextSource {
  label: string;
  text: string;
  kind: "brief" | "dialogue" | "negative" | "sound" | "profile";
  /** Part of the brief proper (body / linked prompt / seam states). */
  brief: boolean;
  /** Body text a timed-beat timeline would be written in. */
  timeline: boolean;
}

function healthSnippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 14);
  const end = Math.min(text.length, index + length + 14);
  const core = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${core}${end < text.length ? "…" : ""}`;
}

/** Blank out quoted speech (same length, indices preserved). */
function healthMaskQuoted(text: string): string {
  return text.replace(/「[^」]*」|“[^”]*”|"[^"\n]*"/g, (m) =>
    " ".repeat(m.length),
  );
}

interface HealthHit {
  label: string;
  snippet: string;
  matched: string;
}

function healthFind(
  sources: HealthTextSource[],
  pattern: RegExp,
  opts?: { maskQuotes?: boolean; negationGuard?: boolean },
): HealthHit | null {
  for (const source of sources) {
    if (!source.text.trim()) continue;
    const haystack = opts?.maskQuotes
      ? healthMaskQuoted(source.text)
      : source.text;
    const re = new RegExp(pattern.source, "g");
    for (const m of haystack.matchAll(re)) {
      const index = m.index ?? 0;
      if (opts?.negationGuard) {
        const before = haystack.slice(Math.max(0, index - 8), index);
        if (/(不要|不是|没有|未指定|避免|禁止|别|未|非|不)\s*$/.test(before)) {
          continue;
        }
      }
      return {
        label: source.label,
        snippet: healthSnippet(source.text, index, m[0].length),
        matched: m[0],
      };
    }
  }
  return null;
}

function promptHealthWarnings(args: {
  node: NodeRow;
  linkedPrompts: NodeRow[];
  effective: EffectiveRefs;
  seam: SeamMode | null;
  prevSegment: NodeRow | null;
  /** Outgoing 接上一段 segment, for last-internal-cut vs seam checks. */
  nextSegment?: NodeRow | null;
  /** queueOverlongReason already reported this node — don't repeat it. */
  overlongReported: boolean;
}): PromptHealthWarning[] {
  const { node, linkedPrompts, effective, seam, prevSegment } = args;
  const meta = parseMeta(node.meta);
  const warnings: PromptHealthWarning[] = [];
  const isVideo = node.kind === "video";

  const sources: HealthTextSource[] = [];
  const add = (
    label: string,
    text: string | undefined,
    kind: HealthTextSource["kind"],
    brief = false,
    timeline = false,
  ) => {
    if (text && text.trim()) sources.push({ label, text, kind, brief, timeline });
  };
  add(isVideo ? "这一段正文" : "本节点正文", node.body, "brief", true, true);
  add("台词字段", meta.dialogue, "dialogue");
  add("负面词字段", meta.negative, "negative");
  add("声音字段", meta.sound, "sound");
  add("开头状态", meta.openingState, "brief", true);
  add("结尾状态", meta.endingState, "brief", true);
  add("拆段范围", meta.splitScope, "brief", true);
  for (const p of linkedPrompts) {
    const pm = parseMeta(p.meta);
    const name = `提示词「${p.title || "提示词"}」`;
    add(`${name}正文`, p.body, "brief", true, true);
    add(`${name}台词字段`, pm.dialogue, "dialogue");
    add(`${name}负面词字段`, pm.negative, "negative");
    add(`${name}声音字段`, pm.sound, "sound");
  }
  for (const profile of effective.profiles) {
    const pm = parseMeta(profile.node.meta);
    const name = `人物档案「${characterName(profile.node)}」`;
    add(`${name}特征`, profile.node.body, "profile");
    add(`${name}固定服装`, pm.outfit, "profile");
    add(`${name}禁止项`, pm.prohibitions, "negative");
  }
  const briefSources = sources.filter((s) => s.brief);
  const prohibitionSources = sources.filter(
    (s) => s.kind === "negative" || s.kind === "brief" || s.kind === "sound",
  );

  // Effective references in composed-prompt numbering: direct references
  // keep a lock line even without a picture; profile pictures without an
  // image file are skipped there. A one-take segment still waiting for
  // its tail frame will gain 图1 automatically at generation, shifting
  // every other picture one place — numbering below follows that.
  const autoTailPending =
    seam === "one-take" &&
    prevSegment != null &&
    !effective.refs.some(
      (r) =>
        parseMeta(r.node.meta).frameOf === prevSegment.id && isFirstFrameRef(r),
    );
  const indexShift = autoTailPending ? 1 : 0;
  interface HealthRef {
    displayIndex: number;
    title: string;
    role: string;
    normalizedRole: string;
    sourceLabel: string;
  }
  const healthRefs: HealthRef[] = [];
  let composeCounter = 0;
  for (const r of effective.refs) {
    if (r.source !== "direct" && !hasImageFile(r.node)) continue;
    composeCounter += 1;
    const role = refRole(r);
    const normalizedRole = role.includes("锁脸")
      ? "锁脸"
      : role.includes("锁服装")
        ? "锁服装"
        : role.includes("锁背景")
          ? "锁背景"
          : isFirstFrameRef(r)
            ? "首帧"
            : role;
    healthRefs.push({
      displayIndex: composeCounter + indexShift,
      title: r.node.title || "参考图",
      role,
      normalizedRole,
      sourceLabel:
        (r.source === "character" && r.character
          ? `档案「${characterName(r.character)}」`
          : "直连") +
        (r.alsoSources.length > 0
          ? `，也在${r.alsoSources.join("、")}，只发一次`
          : ""),
    });
  }
  const refListText =
    healthRefs.length > 0
      ? healthRefs
          .map((r) => `图${r.displayIndex}「${r.title}」${r.role}·${r.sourceLabel}`)
          .join("、")
      : "没有参考图";

  // ① 台词 vs 无对白.
  const meaningfulDialogue = (text: string) => {
    const t = text.trim().replace(/[。．.]$/, "");
    return t.length > 0 && !/^(无|没有|无对白|无台词|无对话|none|n\/a)$/i.test(t);
  };
  let dialogueHit: HealthHit | null = null;
  for (const s of sources.filter((x) => x.kind === "dialogue")) {
    if (!meaningfulDialogue(s.text)) continue;
    dialogueHit = {
      label: s.label,
      snippet: s.text.trim().replace(/\s+/g, " ").slice(0, 48),
      matched: s.text.trim(),
    };
    break;
  }
  if (!dialogueHit) {
    for (const s of briefSources) {
      const m =
        s.text.match(
          /(?:台词|对白)\s*[:：]\s*「?([^」\n。]{1,60})/,
        ) ??
        s.text.match(
          /(?:说道|说|喊道|喊|叫道|低语|问道|回答)[^「“"\n]{0,10}[「“"]([^」”"]{1,80})[」”"]/,
        );
      if (!m || !meaningfulDialogue(m[1] ?? "")) continue;
      dialogueHit = {
        label: s.label,
        snippet: healthSnippet(s.text, m.index ?? 0, m[0].length),
        matched: m[0],
      };
      break;
    }
  }
  const noDialogueHit = healthFind(
    prohibitionSources,
    /(无对白|不要对白|没有对白|禁止对白|无台词|不要台词|没有台词|禁止台词|无对话|不要对话|不要说话|禁止说话|全程不说话|人物不说话)/,
    { maskQuotes: true },
  );
  if (dialogueHit && noDialogueHit) {
    warnings.push({
      code: "health-dialogue-conflict",
      message: `体检：台词和「无对白」打架——${dialogueHit.label}写了「${dialogueHit.snippet}」，${noDialogueHit.label}又写「${noDialogueHit.snippet}」。模型可能把台词去掉或照样说出来，删掉其中一处再生成。`,
    });
  }

  // ② 提到锁脸/同一个人/定妆照，却没连人物档案也没有锁脸参考图.
  const lockFaceHit = healthFind(
    briefSources,
    /(锁脸|锁定脸部|锁定面部|脸部锁定|面部锁定|同一个人|同一人物|同一张脸|定妆照|不换脸|不要换脸|保持长相不变|长相保持一致)/,
    { maskQuotes: true, negationGuard: true },
  );
  const profileUsable = effective.profiles.some(
    (p) => hasCharacterText(p.node) || p.refs.length > 0,
  );
  const hasLockFaceRef = healthRefs.some((r) => r.normalizedRole === "锁脸");
  if (lockFaceHit && !profileUsable && !hasLockFaceRef) {
    warnings.push({
      code: "health-lock-face-missing",
      message: `体检：${lockFaceHit.label}写了「${lockFaceHit.snippet}」，但没连人物档案，也没有锁脸参考图（当前${refListText}），脸没有可锁的依据、容易漂移。把定妆照连进来标「锁脸」或连上人物档案；不需要锁脸就删掉这句。`,
    });
  }

  // ③ 同一锁定职责重复（同一张图档案+直连已去重，只发一次，不算）.
  for (const role of ["锁脸", "锁服装", "锁背景", "首帧"]) {
    const group = healthRefs.filter((r) => r.normalizedRole === role);
    if (group.length < 2) continue;
    warnings.push({
      code: "health-duplicate-role",
      message: `体检：同一职责重复——${group.map((r) => `图${r.displayIndex}「${r.title}」（${r.role}·${r.sourceLabel}）`).join("、")}都标了「${role}」，模型可能不知道以哪张为准。如果是有意多角度/多张参考可忽略；否则把其中一张改职责或断开连线。`,
    });
  }

  // ④ 提示词引用图N，实际参考图不足N张.
  const cnDigits: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  const availableCount = healthRefs.length + indexShift;
  const figMentions = new Map<number, HealthHit>();
  for (const s of briefSources) {
    const masked = healthMaskQuoted(s.text);
    for (const m of masked.matchAll(/图\s*(\d{1,2}|[一二三四五六七八九十])/g)) {
      const token = m[1] ?? "";
      const n = /^\d+$/.test(token) ? Number(token) : (cnDigits[token] ?? 0);
      if (n <= 0 || figMentions.has(n)) continue;
      figMentions.set(n, {
        label: s.label,
        snippet: healthSnippet(s.text, m.index ?? 0, m[0].length),
        matched: m[0],
      });
    }
  }
  for (const n of [...figMentions.keys()].sort((a, b) => a - b)) {
    if (n <= availableCount) continue;
    const hit = figMentions.get(n);
    if (!hit) continue;
    warnings.push({
      code: "health-figure-missing",
      message: `体检：${hit.label}引用了图${n}「${hit.snippet}」，但实际只有 ${availableCount} 张参考图（${refListText}${autoTailPending ? "，图1是生成时自动取的上一段尾帧" : ""}），图${n}不存在、这句锁定不会生效。补连参考图，或把图号改对。`,
    });
  }

  // ⑤ 分段时间轴合计/与段时长设置矛盾（超30秒已报过的不重复报）。
  if (isVideo && !meta.splitScope && !args.overlongReported) {
    const durationSec = meta.durationSec ?? 10;
    const formatSec = (n: number) =>
      Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
    interface Beat {
      start: number;
      end: number;
      label: string;
      snippet: string;
    }
    const beats = new Map<string, Beat>();
    for (const s of sources.filter((x) => x.timeline)) {
      const masked = healthMaskQuoted(s.text);
      for (const m of masked.matchAll(
        /(\d+(?:\.\d+)?)\s*[-–—~～至]\s*(\d+(?:\.\d+)?)\s*(?:秒|s(?![a-zA-Z]))/g,
      )) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        if (!(end > start) || end > 3600) continue;
        const key = `${start}-${end}`;
        if (!beats.has(key)) {
          beats.set(key, {
            start,
            end,
            label: s.label,
            snippet: healthSnippet(s.text, m.index ?? 0, m[0].length),
          });
        }
      }
      for (const m of masked.matchAll(
        /(\d{1,2}):([0-5]\d)\s*[-–—~～至]\s*(\d{1,2}):([0-5]\d)/g,
      )) {
        const start = Number(m[1]) * 60 + Number(m[2]);
        const end = Number(m[3]) * 60 + Number(m[4]);
        if (!(end > start) || end > 600) continue;
        const key = `${start}-${end}`;
        if (!beats.has(key)) {
          beats.set(key, {
            start,
            end,
            label: s.label,
            snippet: healthSnippet(s.text, m.index ?? 0, m[0].length),
          });
        }
      }
    }
    const beatList = [...beats.values()];
    const maxBeat = beatList.reduce<Beat | null>(
      (best, b) => (best == null || b.end > best.end ? b : best),
      null,
    );
    const beatSum = beatList.reduce((sum, b) => sum + (b.end - b.start), 0);
    if (maxBeat && maxBeat.end > SEGMENT_LIMIT_SEC) {
      warnings.push({
        code: "health-timeline-over-30s",
        message: `体检：时间轴写到 ${formatSec(maxBeat.end)} 秒——${maxBeat.label}「${maxBeat.snippet}」，超过单段约30秒上限。拆段，或把时间轴改到30秒内。`,
      });
    } else if (maxBeat && maxBeat.end > durationSec + 0.5) {
      warnings.push({
        code: "health-timeline-duration-mismatch",
        message: `体检：时间轴和段时长对不上——${maxBeat.label}写到 ${formatSec(maxBeat.end)} 秒「${maxBeat.snippet}」，但这一段时长设置是 ${formatSec(durationSec)} 秒，后面的动作会被截掉或压缩。改时长设置，或把时间轴收进 ${formatSec(durationSec)} 秒内。`,
      });
    } else if (beatList.length > 1 && beatSum > SEGMENT_LIMIT_SEC + 0.5) {
      const first = beatList[0];
      warnings.push({
        code: "health-timeline-sum-over-30s",
        message: `体检：分段时间轴合计约 ${formatSec(beatSum)} 秒，超过单段约30秒——${beatList.map((b) => `${formatSec(b.start)}-${formatSec(b.end)}秒`).join("、")}${first ? `（${first.label}「${first.snippet}」起）` : ""}。拆段，或压缩每段时间。`,
      });
    } else {
      const totalHit = (() => {
        for (const s of briefSources) {
          const masked = healthMaskQuoted(s.text);
          const m = masked.match(/(?:总时长|总共|一共|共)\s*(\d+(?:\.\d+)?)\s*秒/);
          if (!m) continue;
          return {
            total: Number(m[1]),
            label: s.label,
            snippet: healthSnippet(s.text, m.index ?? 0, m[0].length),
          };
        }
        return null;
      })();
      if (totalHit && Math.abs(totalHit.total - durationSec) > 0.5) {
        warnings.push({
          code: "health-duration-total-mismatch",
          message: `体检：写的总时长和段时长设置对不上——${totalHit.label}写「${totalHit.snippet}」，但这一段时长设置是 ${formatSec(durationSec)} 秒。改成一致，免得模型按错的时长排动作。`,
        });
      }
    }
  }

  // ⑥ 首帧锁定与镜头切换承接同时出现.
  if (isVideo) {
    const firstFrameHit = healthFind(
      briefSources,
      /(首帧锁定|锁定首帧|尾帧锁定|与上一段尾帧一致|与上段尾帧一致|以上一段尾帧为首帧|以尾帧为首帧|不切镜接续|第一帧与[^，。]{0,12}尾帧一致)/,
      { maskQuotes: true, negationGuard: true },
    );
    // The auto-written shot-cut opening note is stale once a frame is
    // specified and composePrompt already suppresses it — not a conflict
    // the user wrote.
    const shotSources = briefSources.filter(
      (s) =>
        !(
          s.label === "开头状态" &&
          /^(镜头切换承接|智能切镜)/.test(s.text.trimStart()) &&
          seam !== "shot-cut"
        ),
    );
    const shotCutHit = healthFind(
      shotSources,
      /(镜头切换承接|镜头切换(?!到)|切到新镜头|切新镜头|新镜头构图|切到新构图)/,
      { maskQuotes: true, negationGuard: true },
    );
    if (firstFrameHit && shotCutHit) {
      warnings.push({
        code: "health-seam-conflict",
        message: `体检：承接方式自相矛盾——${firstFrameHit.label}写「${firstFrameHit.snippet}」（首帧锁定、不切镜），${shotCutHit.label}又写「${shotCutHit.snippet}」（智能切镜）。两种承接只能选一种，删掉不要的那处。`,
      });
    } else if (
      shotCutHit &&
      (seam === "first-frame" || seam === "one-take")
    ) {
      warnings.push({
        code: "health-seam-conflict",
        message: `体检：承接方式自相矛盾——${shotCutHit.label}写「${shotCutHit.snippet}」（智能切镜），但这一段实际是${seam === "one-take" ? "一镜到底（图1上一段尾帧、不切镜）" : "首帧锁定（已连首帧/尾帧图、不切镜）"}。删掉智能切镜的写法，或把这个接缝改成智能切镜。`,
      });
    }
  }

  // ⑦ 切镜要求自相矛盾 / 已保存切镜类型与首尾状态对不上.
  if (isVideo) {
    const cutScan = scanCutDirectives(
      sources
        .filter((s) => s.kind === "brief" || s.kind === "negative")
        .map((s) => ({ label: s.label, text: s.text })),
    );
    for (const c of cutScan.contradictions) {
      // Segment-internal contradictions get their own wording in ⑩.
      if (c.specific.internal) continue;
      warnings.push({
        code: "health-cut-conflict",
        message: `体检：切镜要求自相矛盾——${c.hard.label}写「${c.hard.snippet}」（硬切），${c.specific.label}又写「${c.specific.snippet}」（${CUT_TYPE_LABEL[c.specific.type]}）。同一处接缝只能选一种，删掉不要的那处；智能分镜规划时会优先按硬切处理。`,
      });
    }
    if (
      seam === "shot-cut" && cutScan.actionHits.length > 0
    ) {
      const hit = cutScan.actionHits[0];
      if (hit) {
        warnings.push({
          code: "health-cut-action-in-smart",
          message: `体检：${hit.label}写「${hit.snippet}」（动作衔接），但这一段入接缝是智能切镜。动作衔接靠上一段尾帧继续未完成动作，是一镜到底的接法；要连续动作把这个接缝改成一镜到底尾帧承接，或删掉动作衔接的写法。`,
        });
      }
    }
    const savedCut = cutInfoFromMeta(meta);
    if (seam === "shot-cut" && savedCut && prevSegment) {
      const prevMeta = parseMeta(prevSegment.meta);
      const incomingText = `${meta.openingState ?? ""}\n${node.body.slice(0, 260)}`;
      const prevEndingText = `${prevMeta.endingState ?? ""}\n${prevSegment.body.slice(-360)}`;
      const different = scanCutDirectives([
        { label: "本段开头", text: incomingText },
        { label: "上一段结尾", text: prevEndingText },
      ]).directives.find((d) => d.type !== savedCut.type);
      if (different) {
        warnings.push({
          code: "health-cut-state-mismatch",
          message: `体检：切镜类型与首尾状态对不上——这一段保存的切镜类型是「${savedCut.label}」，但${different.label}写「${different.snippet}」（${CUT_TYPE_LABEL[different.type]}）。生成拼词会按保存的「${savedCut.label}」写，改正文/首尾状态，或重新智能分镜在预览里改切镜类型。`,
        });
      } else if (savedCut.type !== "hard") {
        const cue =
          savedCut.type === "similar"
            ? /(呼应|相似|轮廓|构图|主色|色彩|颜色|剪影|圆形|方形|同色)/
            : savedCut.type === "gaze"
              ? /(视线|目光|眼神|看向|望向|落点)/
              : savedCut.type === "whip"
                ? /(甩镜|运动模糊|动态模糊|拖影)/
                : /(遮挡|占满画面|遮满|移开露出|完全遮挡)/;
        const stateText = `${prevMeta.endingState ?? ""}\n${meta.openingState ?? ""}`;
        if (!cue.test(stateText)) {
          warnings.push({
            code: "health-cut-state-mismatch",
            message: `体检：切镜类型与首尾状态对不上——这一段保存的是「${savedCut.label}」，但上一段结尾状态「${(prevMeta.endingState ?? "（空）").slice(0, 60)}」和本段开头状态「${(meta.openingState ?? "（空）").slice(0, 60)}」都没有写出这种切法需要的首尾状态。把切点两边的画面状态补进结尾/开头状态，或重新智能分镜改切镜类型。`,
          });
        } else if (savedCut.type === "whip") {
          const directionOf = (text: string) =>
            text.match(/(向左|往左|左甩|向右|往右|右甩|向上|往上|上甩|向下|往下|下甩)/)?.[1] ?? null;
          const prevDirection = directionOf(prevEndingText);
          const incomingDirection = directionOf(incomingText);
          const opposite: Record<string, string[]> = {
            向左: ["向右", "往右", "右甩"],
            往左: ["向右", "往右", "右甩"],
            左甩: ["向右", "往右", "右甩"],
            向右: ["向左", "往左", "左甩"],
            往右: ["向左", "往左", "左甩"],
            右甩: ["向左", "往左", "左甩"],
            向上: ["向下", "往下", "下甩"],
            往上: ["向下", "往下", "下甩"],
            上甩: ["向下", "往下", "下甩"],
            向下: ["向上", "往上", "上甩"],
            往下: ["向上", "往上", "上甩"],
            下甩: ["向上", "往上", "上甩"],
          };
          if (
            prevDirection &&
            incomingDirection &&
            opposite[prevDirection]?.includes(incomingDirection)
          ) {
            warnings.push({
              code: "health-cut-state-mismatch",
              message: `体检：甩镜方向对不上——上一段结尾写「${prevDirection}」，本段开头写「${incomingDirection}」。甩镜转场两边要同方向、同速度，改成一致再生成。`,
            });
          }
        }
      }
    }
  }

  // ⑩ 段内切镜： vs 一镜到底 / 硬切与具体转场矛盾 / 切镜过多 /
  // 段内末镜与接缝切法配合 / 保存清单与正文不一致. Local rules over
  // the saved meta.internalCuts list plus the same directive scan;
  // injected 段内切镜： lines are masked out of the scan so a recorded
  // list never counts as the user writing a new instruction.
  if (isVideo) {
    const savedInternal = meta.internalCuts;
    const internalScan = scanCutDirectives(
      sources
        .filter((s) => s.kind === "brief" || s.kind === "negative")
        .map((s) => ({ label: s.label, text: s.text })),
    );
    const savedIntervals = normalizeNoCutIntervals(
      meta.noCutIntervals ?? [],
      Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC),
    );
    const legacyWholeOneTake = isLegacyWholeOneTake(meta);
    const effectiveInternal = effectiveInternalCuts(
      savedInternal ?? [],
      savedIntervals,
    );
    const violating = violatingInternalCuts(savedInternal ?? [], savedIntervals);
    if (violating.length > 0) {
      warnings.push({
        code: "health-internal-cut-in-no-cut-interval",
        message: `体检：段内切镜落在无切镜区间内——${violating
          .map(
            ({ cut, interval }) =>
              `约${fmtSec(cut.atSec)}秒${cut.label}在${noCutIntervalLabel(interval)}内`,
          )
          .join("、")}。区间内一镜到底、不切镜，这几次切镜约束不注入、生成按连续镜头走；把切镜移到区间外，或缩短/删除无切镜区间。只警告，不拦截。`,
      });
    }
    if (
      legacyWholeOneTake &&
      ((savedInternal?.length ?? 0) > 0 ||
        internalScan.internalMentions.length > 0 ||
        internalScan.internalTypes.length > 0 ||
        internalScan.internalActionHits.length > 0)
    ) {
      const savedText =
        savedInternal && savedInternal.length > 0
          ? `保存的段内切镜清单有${savedInternal.length}次（${savedInternal.map((c) => `约${fmtSec(c.atSec)}秒${c.label}`).join("、")}）`
          : null;
      const mention =
        internalScan.internalMentions[0] ??
        internalScan.internalActionHits[0] ??
        internalScan.directives.find((d) => d.internal);
      warnings.push({
        code: "health-internal-cut-one-take",
        message: `体检：段内切镜与一镜到底矛盾——这一段是旧整段一镜到底标记（全程不切镜、尾帧承接），但${savedText ?? (mention ? `${mention.label}写了「${mention.snippet}」` : "原稿写了段内切镜")}。段内切镜约束不会注入、生成按无切镜连续镜头走，清单只留痕；想真的切镜把入接缝改成智能切镜并给一镜到底部分标无切镜区间，或删掉段内切镜写法。`,
      });
    }
    // Boundary intervals for one-take seams on either side.
    const internalDurationSec = Math.min(
      meta.durationSec ?? 10,
      SEGMENT_LIMIT_SEC,
    );
    const nextMetaForSeam = args.nextSegment
      ? parseMeta(args.nextSegment.meta)
      : null;
    const outgoingSeam = nextMetaForSeam
      ? seamChoiceOfMeta(nextMetaForSeam)
      : null;
    if (
      seam === "one-take" &&
      !legacyWholeOneTake &&
      !savedIntervals.some((i) => i.startSec <= 0.05)
    ) {
      warnings.push({
        code: "health-no-cut-interval-missing-opening",
        message:
          "体检：入接缝是一镜到底，但本段没有从0秒开始的无切镜区间——开头应与上一段尾帧连续、不切镜。补一个从0秒开始的无切镜区间，或把这个接缝改成智能切镜；只警告，不拦截。",
      });
    }
    if (
      outgoingSeam === "one-take" &&
      !legacyWholeOneTake &&
      !savedIntervals.some((i) => i.endSec >= internalDurationSec - 0.05)
    ) {
      warnings.push({
        code: "health-no-cut-interval-missing-tail",
        message: `体检：出接缝是一镜到底，但本段没有覆盖到段尾的无切镜区间——结尾应保持连续镜头到尾帧（如后10秒无切镜）。补一个到${fmtSec(internalDurationSec)}秒的无切镜区间，或把这个接缝改成智能切镜；只警告，不拦截。`,
      });
    }
    for (const c of internalScan.contradictions) {
      if (!c.specific.internal) continue;
      warnings.push({
        code: "health-internal-cut-conflict",
        message: `体检：段内切镜要求自相矛盾——${c.hard.label}写「${c.hard.snippet}」（硬切），${c.specific.label}又写「${c.specific.snippet}」（${CUT_TYPE_LABEL[c.specific.type]}）。同一处段内切镜只能选一种，删掉不要的那处；智能分镜规划时会优先按硬切处理、不注入转场约束。`,
      });
    }
    const statedCount = internalScan.internalMentions.reduce(
      (max, m) => Math.max(max, m.count ?? 0),
      0,
    );
    const internalCount = Math.max(
      savedInternal ? effectiveInternal.length : 0,
      statedCount,
    );
    if (internalCutsTooDense(internalDurationSec, internalCount)) {
      warnings.push({
        code: "health-internal-cut-too-many",
        message: `体检：段内切镜${internalCount}次，太密——约${fmtSec(internalDurationSec)}秒里平均每镜约${(internalDurationSec / (internalCount + 1)).toFixed(1)}秒（不足约2.5秒），动作和台词容易被挤占，模型还可能漏切或合并镜头。建议考虑拆段，或减少段内切镜；只提醒，不拦生成。`,
      });
    }
    if (savedInternal?.some((c) => c.type === "action" && c.source === "model")) {
      warnings.push({
        code: "health-internal-cut-action-auto",
        message:
          "体检：段内切镜清单里有模型自动选的「动作衔接」——动作衔接段内只能按原稿标注或由你改定，模型不应自动选。重新智能分镜，或在预览里把这一处改成普通镜头切换。",
      });
    }
    // 景别占比锚点 vs 原稿景别写法： quote both sides, warn only.
    // Injected 段内切镜 lines are stripped inside the conflict check,
    // so the anchor's own injected sentence never counts as brief.
    for (const cut of effectiveInternal) {
      if (cut.scaleMaxWidthPct == null) continue;
      for (const source of sources.filter((s) => s.brief)) {
        const conflict = scaleAnchorConflict(cut, source.text);
        if (!conflict) continue;
        warnings.push({
          code: "health-scale-anchor-conflict",
          message: `体检：景别占比锚点与原稿景别矛盾——约${fmtSec(cut.atSec)}秒切镜锚点是「${scaleAnchorLabel(cut)}」（${scaleAnchorSourceLabel(cut.scaleSource)}，切镜后第一帧主体宽度上限），但${source.label}写「${conflict.snippet}」（${conflict.matched}）。原稿景别优先：把锚点改大/改小到与原稿一致或在详情里清空，或改正文那处景别；只警告，不拦截、不自动改。`,
        });
        break;
      }
    }
    // Saved list/intervals vs the body's own internal-cut line.
    const bodyInternalLine = node.body
      .split("\n")
      .find((line) => /^\s*段内切镜：/.test(line));
    if ((savedInternal || meta.noCutIntervals) && bodyInternalLine && !legacyWholeOneTake) {
      const expected = internalCutsLine(
        savedInternal ?? [],
        savedIntervals,
        stripCutConstraintLines(node.body),
      );
      if (bodyInternalLine.trim() !== expected) {
        warnings.push({
          code: "health-internal-cut-mismatch",
          message: `体检：段内切镜清单与正文不一致——保存的是「${internalCutsSummary(savedInternal ?? [], savedIntervals)}」，正文里写的是「${bodyInternalLine.trim().slice(0, 80)}」。生成拼词会按保存的清单与无切镜区间写；改正文那一行，或重新智能分镜在预览里改。`,
        });
      }
    }
    // Last effective internal cut vs the outgoing smart seam's staging.
    const outgoingCut =
      outgoingSeam === "shot-cut" && nextMetaForSeam
        ? cutInfoFromMeta(nextMetaForSeam)
        : null;
    if (
      savedInternal &&
      effectiveInternal.length > 0 &&
      outgoingCut &&
      outgoingCut.type !== "hard"
    ) {
      for (const message of internalCutWarningsForSegment({
        segmentIndex: 0,
        durationSec: internalDurationSec,
        cuts: savedInternal,
        mode: "smart",
        outgoingCut,
        endingState: meta.endingState ?? "",
        prompt: node.body,
        noCutIntervals: savedIntervals,
        incomingSeamMode: seam,
        outgoingSeamMode: "shot-cut",
      })) {
        if (!message.includes("落空")) continue;
        warnings.push({
          code: "health-internal-cut-seam-mismatch",
          message: `体检：${message.replace(/^第1段/, "这一段")}`,
        });
      }
    }
  }

  // ⑧ 无字幕 vs 要求显示字幕.
  const subtitleSources = sources.filter(
    (s) =>
      s.kind === "negative" ||
      s.kind === "brief" ||
      s.kind === "sound" ||
      s.kind === "dialogue",
  );
  const noSubtitleHit = healthFind(
    subtitleSources,
    /(无字幕|不要字幕|禁止字幕|不加字幕|没有字幕|不带字幕|去掉字幕|不要出现字幕|不出现字幕)/,
    { maskQuotes: true },
  );
  const showSubtitleHit = healthFind(
    subtitleSources,
    /(显示字幕|加上字幕|添加字幕|带上字幕|配上字幕|出现字幕|字幕显示|底部字幕|画面字幕|烧录字幕|字幕出现在|把台词做成字幕|台词以字幕)/,
    { maskQuotes: true, negationGuard: true },
  );
  if (noSubtitleHit && showSubtitleHit) {
    warnings.push({
      code: "health-subtitle-conflict",
      message: `体检：字幕要求打架——${noSubtitleHit.label}写「${noSubtitleHit.snippet}」，${showSubtitleHit.label}又写「${showSubtitleHit.snippet}」。删掉其中一处，免得模型随机选一边。`,
    });
  }

  // ⑨ 正文说图N锁某职责，实际图N是别的职责（能可靠判断才报）.
  const roleConflictSeen = new Set<string>();
  for (const s of briefSources) {
    const masked = healthMaskQuoted(s.text);
    for (const clauseMatch of masked.matchAll(/[^，。；;、\n]+/g)) {
      const clause = clauseMatch[0];
      if (!clause.includes("锁") || clause.includes("分别")) continue;
      if (/(不锁|不要锁|不是锁|别锁)/.test(clause)) continue;
      const figs = [...clause.matchAll(/图\s*(\d{1,2}|[一二三四五六七八九十])/g)];
      if (figs.length !== 1) continue;
      const token = figs[0]?.[1] ?? "";
      const n = /^\d+$/.test(token) ? Number(token) : (cnDigits[token] ?? 0);
      if (n <= 0) continue;
      const claimed = /锁脸|锁定脸|锁[^，。]{0,8}脸|脸[^，。]{0,4}锁/.test(clause)
        ? "锁脸"
        : /锁服装|锁定服装|锁[^，。]{0,8}(服装|衣服)|(服装|衣服)[^，。]{0,4}锁/.test(clause)
          ? "锁服装"
          : /锁背景|锁定背景|锁[^，。]{0,8}背景|背景[^，。]{0,4}锁/.test(clause)
            ? "锁背景"
            : null;
      if (!claimed) continue;
      const actual = healthRefs.find((r) => r.displayIndex === n);
      if (!actual || actual.normalizedRole === claimed) continue;
      if (
        !["锁脸", "锁服装", "锁背景", "自由参考", "首帧"].includes(
          actual.normalizedRole,
        )
      ) {
        continue;
      }
      const key = `${n}-${claimed}`;
      if (roleConflictSeen.has(key)) continue;
      roleConflictSeen.add(key);
      const clauseText = s.text
        .slice(
          clauseMatch.index ?? 0,
          (clauseMatch.index ?? 0) + clause.length,
        )
        .trim();
      warnings.push({
        code: "health-role-mismatch",
        message: `体检：参考图职责对不上——${s.label}写「${clauseText.slice(0, 48)}」（图${n}${claimed}），但实际图${n}「${actual.title}」的职责是「${actual.role}」·${actual.sourceLabel}。改正文图号，或把图${n}的职责改成「${claimed}」。`,
      });
    }
  }

  // Identical briefs linked twice must not double-report.
  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = `${w.code}\n${w.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface QueuePrecheckEntry {
  segment: NodeRow;
  position: number;
  prevSegment: NodeRow | null;
  nextSegment?: NodeRow | null;
}

interface QueuePrecheckResult {
  nodeId: number;
  title: string;
  position: number;
  hasResult: boolean;
  currentVersionNumber: number | null;
  nodeStatus: NodeRow["status"];
  disposition: "queue" | "skip" | "blocked";
  reasons: string[];
  notes: string[];
  /** 提示词体检 warnings (local rules): shown, never blocking. */
  healthWarnings: string[];
  /** Incoming seam this segment will run with (per-seam continuation). */
  seamMode: SeamMode | "opening";
  seamLabel: string;
  cutType: CutType | null;
  seamSource: CutSource | null;
}

/**
 * Precheck one segment for queueing. Blockers exclude the segment from
 * the run (recorded as skipped with the reason) instead of surfacing
 * one by one mid-queue: empty brief, reversed prompt link, over-30s
 * unsplit, a linked reference without a picture, a declared
 * first-frame lock with no tail-frame picture to lock to, already
 * generating standalone, or already holding a place in another queue.
 * In default mode a segment that already has a result is skipped, not
 * blocked — its blockers do not matter because it will not run.
 * For a 一镜到底 incoming seam a missing tail frame is not a blocker
 * (it is taken automatically from the previous segment's current
 * version right before this segment starts); the blocker is a previous
 * segment that will not generate and has no result to take a frame
 * from. A 智能切镜 seam never waits for a tail frame.
 */
async function precheckQueueSegment(
  ctx: Ctx,
  entry: QueuePrecheckEntry,
  opts: {
    includeCompleted: boolean;
    prevWillQueue: boolean;
    excludeItemId?: number;
    /** Legacy whole-chain override from old callers; omit = per-seam. */
    oneTake?: boolean;
    /** Previous segment was precheck-blocked and has no result. */
    prevBlockedNoResult?: boolean;
  },
): Promise<QueuePrecheckResult> {
  const { segment, position, prevSegment } = entry;
  const meta = parseMeta(segment.meta);
  const hasResult =
    !!segment.blobKey && !!segment.contentType?.startsWith("video/");
  const versions = await versionsOf(ctx, segment.id);
  const currentVersionNumber =
    versions.find((v) => v.id === segment.currentVersionId)?.versionNumber ?? null;
  // 提示词体检 (local rules, zero model calls) rides along on every
  // precheck result — queued, skipped or blocked — as warnings only;
  // it never changes the disposition. The seam is this segment's own
  // incoming seam (per-seam continuation); only a legacy caller that
  // still passes the old whole-chain oneTake flag overrides it.
  const refs = await incomingRefs(ctx, segment.id);
  const linkedPrompts = refs.filter((r) => r.node.kind === "prompt").map((r) => r.node);
  const effective = await effectiveRefs(ctx, segment.id, refs);
  const overlong = queueOverlongReason(segment, linkedPrompts);
  const seam: SeamMode | "opening" =
    !prevSegment && position <= 1
      ? "opening"
      : opts.oneTake != null
      ? opts.oneTake
        ? "one-take"
        : effective.refs.some(isFirstFrameRef) &&
            seamChoiceOfMeta(meta) !== "shot-cut"
          ? "first-frame"
          : "shot-cut"
      : (seamModeOf(segment, [...refs, ...effective.refs]) ?? "shot-cut");
  const healthSeam: SeamMode | null = seam === "opening" ? null : seam;
  const base = {
    nodeId: segment.id,
    title: segment.title || "未命名视频段",
    position,
    hasResult,
    currentVersionNumber,
    nodeStatus: segment.status,
    seamMode: seam,
    seamLabel: seamLabelForMeta(meta, seam),
    cutType:
      seam === "shot-cut"
        ? (cutInfoFromMeta(meta) ?? ordinaryCutInfo()).type
        : null,
    seamSource: meta.seamSource ?? null,
  };
  const healthWarnings = promptHealthWarnings({
    node: segment,
    linkedPrompts,
    effective,
    seam: healthSeam,
    prevSegment,
    nextSegment: entry.nextSegment ?? null,
    overlongReported: overlong != null,
  }).map((w) => w.message);

  const activeItem = await activeQueueItemForNode(ctx, segment.id, opts.excludeItemId);
  if (activeItem) {
    return {
      ...base,
      disposition: "blocked",
      reasons: [
        `已在批量生成队列中（${activeItem.status === "running" ? "生成中" : "排队中"}），同一段不能重复入队`,
      ],
      notes: [],
      healthWarnings,
    };
  }
  if (segment.status === "generating") {
    return {
      ...base,
      disposition: "blocked",
      reasons: ["正在单独生成中，等它完成后再排队，避免双开"],
      notes: [],
      healthWarnings,
    };
  }
  if (hasResult && !opts.includeCompleted) {
    return {
      ...base,
      disposition: "skip",
      reasons: [
        `已有结果${currentVersionNumber != null ? `（当前第${currentVersionNumber}版）` : ""}，默认跳过；勾选「全部重新生成」才会重跑这一段`,
      ],
      notes: [],
      healthWarnings,
    };
  }

  const reasons: string[] = [];
  const notes: string[] = [];

  const briefError = await generationBriefError(ctx, segment);
  if (briefError) {
    reasons.push(briefError);
  } else {
    // A reversed prompt link is silently ignored by single generation
    // when the node body has text; in a queue that would quietly drop
    // the prompt node's brief, so it blocks here.
    const reversed = (await outgoingPromptNodes(ctx, segment.id)).filter((n) =>
      n.body.trim(),
    );
    if (reversed.length > 0) {
      const names = reversed.map((n) => `「${n.title || "提示词"}」`).join("、");
      reasons.push(
        `连线方向反了：现在是视频段连到提示词节点${names}，提示词不会被带入生成。请删掉这条线，改成从提示词节点连到这个视频段（提示词 → 视频段）再排队。`,
      );
    }
  }

  if (overlong) reasons.push(overlong);

  const mediaRefs = effective.refs;
  // 人物档案 problems never block the segment — the broken picture is
  // skipped and the rest of the profile still injects — but they are
  // named here so the queue never silently generates without it.
  for (const profile of effective.profiles) {
    if (!hasCharacterText(profile.node) && profile.refs.length === 0) {
      notes.push(
        `人物档案「${characterName(profile.node)}」是空的（没写特征/服装/禁止项，也没挂参考图），这一段生成时档案不注入任何内容；去档案里补好，或断开档案连线`,
      );
    }
    for (const m of profile.missing) {
      notes.push(
        `人物档案「${characterName(profile.node)}」里的参考图「${m.title}」（${m.role}）已被删除，生成时会跳过这张图、其余档案内容照常注入；恢复这张参考图或去档案里移除它，就不会再跳过`,
      );
    }
  }
  for (const r of mediaRefs) {
    const hasImage = hasImageFile(r.node);
    if (hasImage) continue;
    const role = refRole(r);
    if (r.source === "character" && r.character) {
      notes.push(
        `人物档案「${characterName(r.character)}」里的参考图「${r.node.title || "参考图"}」（${role}）还没有图，生成时会跳过这张图、其余档案内容照常注入；先给它上传图片，档案才完整`,
      );
      continue;
    }
    reasons.push(
      isFirstFrameRef(r)
        ? seam === "one-take"
          ? `首帧参考图「${r.node.title || "参考图"}」还没有图：一镜到底启动前会自动取上一段尾帧作图1，但这张空参考图还连着会占图号、让编号对不上；先删掉它的连线（或给它上传图片）再排队`
          : `首帧参考图「${r.node.title || "参考图"}」还没有图：先去上一段取尾帧（或给这张参考图上传图片）再排队，这一段的首帧锁定没有图可锁`
        : `连入的参考图「${r.node.title || "参考图"}」（${role}）还没有图，先给它上传图片再排队，不然生成时带不上`,
    );
  }

  // Seam dependency: a segment that declares first-frame lock needs a
  // tail-frame/first-frame picture linked in. Without the declaration,
  // no first frame simply means the shot-cut default — a note, not a
  // blocker. With the declaration and no picture, queueing would
  // pretend an automatic hand-off that cannot happen, so it blocks.
  // 一镜到底 is the deliberate exception: the hand-off really is
  // automatic (tail frame extracted at launch), so a missing frame is
  // a note; only a previous segment that cannot supply one blocks.
  const frameRefs = mediaRefs.filter(isFirstFrameRef);
  const frameWithImage = frameRefs.some(
    (r) => !!r.node.blobKey && !!r.node.contentType?.startsWith("image/"),
  );
  if (seam === "one-take" && position > 1) {
    if (!prevSegment) {
      reasons.push(
        "等待上一段：一镜到底需要上一段的尾帧作首帧，但上一段节点已删除或不在画布上，本段已排除；恢复上一段，或把这个接缝改成智能切镜后再排队",
      );
    } else if (opts.prevBlockedNoResult) {
      reasons.push(
        `等待上一段：上一段「${prevSegment.title || "上一段"}」预检未通过被排除、还没有生成结果，一镜到底没有尾帧可取，本段已排除、不会按智能切镜偷偷生成；修好上一段后重新排队这一段`,
      );
    } else if (opts.prevWillQueue) {
      notes.push(
        "入接缝一镜到底：上一段生成完成后，自动取它当前版的尾帧建参考图、连到本段作图1首帧，再启动本段；现在没有尾帧不用先取，上一段失败时本段会停在「等待上一段」不启动（后面的智能切镜段不受影响）",
      );
    } else {
      const prevHasResult =
        !!prevSegment.blobKey && !!prevSegment.contentType?.startsWith("video/");
      notes.push(
        prevHasResult
          ? "入接缝一镜到底：启动本段前自动取上一段当前版的尾帧连作图1首帧（已有尾帧若来自旧版，会按当前版更新；其余参考图顺延编号）"
          : "入接缝一镜到底：等待上一段生成结果，好了自动取尾帧连作图1首帧再启动本段；上一段没结果前本段不启动",
      );
    }
  } else if (position > 1 && prevSegment) {
    const declaredLock = declaresFirstFrameLock(meta, segment.body);
    // An extracted tail frame of the previous segment that exists on
    // the canvas but was never linked into this segment.
    const db = ctx.db<typeof schema>();
    const canvasNodes = (
      await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.canvasId, segment.canvasId))
    ).filter((n) => !n.deletedAt);
    const unlinkedTail = canvasNodes
      .filter((n) => {
        const m = parseMeta(n.meta);
        return (
          m.frameOf === prevSegment.id &&
          m.role === "尾帧" &&
          !frameRefs.some((r) => r.node.id === n.id)
        );
      })
      .at(-1);
    if (
      declaredLock &&
      seamChoiceOfMeta(meta) !== "shot-cut" &&
      !frameWithImage &&
      frameRefs.length === 0
    ) {
      reasons.push(
        unlinkedTail
          ? `这一段写明首帧锁定，上一段的尾帧「${unlinkedTail.title || "尾帧"}」已经取好但还没连到本段：先把尾帧连过来作首帧再排队`
          : `这一段写明首帧锁定，但还没有上一段的尾帧参考图：先去上一段「${prevSegment.title || "上一段"}」取尾帧并连到本段作首帧，或把这个接缝改成智能切镜，再排队。队列不会假装能自动承接尾帧`,
      );
    } else if (frameWithImage) {
      notes.push(
        seam === "shot-cut"
          ? `入接缝智能切镜 · ${(cutInfoFromMeta(meta) ?? ordinaryCutInfo()).label}：已连的上一段尾帧只作人物/场景锚点参考，不作首帧锁定，本段切到新镜头、新构图，不等上一段尾帧`
          : opts.prevWillQueue
            ? "首帧/尾帧参考图已有图，按首帧锁定生成；注意首帧图是现有的参考图，本轮上一段生成新版后不会自动换成新尾帧，要用新尾帧需重新取帧后再排这一段"
            : "首帧/尾帧参考图已有图，按首帧锁定、不切镜生成",
      );
    } else if (frameRefs.length === 0) {
      const cut = cutInfoFromMeta(meta) ?? ordinaryCutInfo();
      notes.push(
        unlinkedTail
          ? `入接缝智能切镜 · ${cut.label}，不依赖尾帧、按顺序直接排队；已有的上一段尾帧「${unlinkedTail.title || "尾帧"}」还没连入本段，想首帧锁定先把尾帧连过来`
          : `入接缝智能切镜 · ${cut.label}，不依赖尾帧、按顺序直接排队，上一段失败也不阻塞本段（切新镜头，靠锚点、光线、风格和声音承接${cut.type === "hard" ? "" : "，切点两边按该切镜类型的首尾状态对齐"}）`,
      );
    }
  }

  return {
    ...base,
    disposition: reasons.length > 0 ? "blocked" : "queue",
    reasons,
    notes,
    healthWarnings,
  };
}

async function precheckQueueEntries(
  ctx: Ctx,
  entries: QueuePrecheckEntry[],
  includeCompleted: boolean,
  /** Legacy whole-chain override; omit for per-seam derivation. */
  oneTake?: boolean,
): Promise<QueuePrecheckResult[]> {
  const results: QueuePrecheckResult[] = [];
  let prev: { entry: QueuePrecheckEntry; result: QueuePrecheckResult } | null =
    null;
  for (const entry of entries) {
    // Only the immediate predecessor counts (retry queues hold a subset
    // of the chain, so list neighbours are not always chain neighbours).
    const adjacent = prev != null && entry.position === prev.entry.position + 1;
    const result = await precheckQueueSegment(ctx, entry, {
      includeCompleted,
      prevWillQueue: adjacent && prev?.result.disposition === "queue",
      oneTake,
      prevBlockedNoResult:
        adjacent &&
        prev?.result.disposition === "blocked" &&
        !prev.result.hasResult,
    });
    results.push(result);
    prev = { entry, result };
  }
  return results;
}

function chainEntries(segments: NodeRow[]): QueuePrecheckEntry[] {
  return segments.map((segment, i) => ({
    segment,
    position: i + 1,
    prevSegment: i > 0 ? (segments[i - 1] ?? null) : null,
    nextSegment: segments[i + 1] ?? null,
  }));
}

/**
 * Assemble the exact background-generation payload for one node: the
 * composed prompt, the reference pictures that will be handed to the
 * generation task (linked reference/image nodes that actually have a
 * file, in link order), the seam mode, and the task message wrapping
 * them. startBackgroundGeneration sends this verbatim; the generation
 * preview reads the same assembly, so preview and generation can
 * never drift apart. Pure assembly — writes nothing, spawns nothing.
 */
async function backgroundGenerationPayload(
  ctx: Ctx,
  node: NodeRow,
  opts?: { queuePosition: number; queueTotal: number; seamMode?: SeamMode | "opening" },
): Promise<{
  prompt: string;
  mediaRefs: IncomingRef[];
  seam: SeamMode | null;
  message: string;
  /** The exact link/profile resolution the prompt was assembled from. */
  refs: IncomingRef[];
  effective: EffectiveRefs;
}> {
  const meta = parseMeta(node.meta);
  const prompt = await composePrompt(ctx, node);
  const refs = await incomingRefs(ctx, node.id);
  const effective = await effectiveRefs(ctx, node.id, refs);
  const seam =
    node.kind === "video" ? seamModeOf(node, [...refs, ...effective.refs]) : null;
  const prevSegment = prevSegmentRef(refs);
  // Effective order, duplicates once: first/tail frames, then 人物档案
  // pictures, then other direct references — the same order the
  // composed prompt numbers 图1、图2、图3 in.
  const mediaRefs = effective.refs.filter((r) => r.node.blobKey);
  const refLines = mediaRefs.map((r, i) => {
    const role = refRole(r);
    const job =
      seam === "one-take" &&
      prevSegment &&
      parseMeta(r.node.meta).frameOf === prevSegment.node.id &&
      (role === "尾帧" || r.edge.label === "首帧")
        ? "是上一段的尾帧（一镜到底），本段第一帧与该图完全一致，不切镜，镜头运动连续"
        : seam === "shot-cut" &&
            prevSegment &&
            parseMeta(r.node.meta).frameOf === prevSegment.node.id &&
            (role === "尾帧" || r.edge.label === "首帧")
          ? "是上一段的尾帧，只作人物/场景锚点参考；本段入接缝是智能切镜，切到新镜头、新构图，不要与该图逐帧一致"
          : role === "尾帧"
          ? "是上一段的尾帧，本段以它为首帧、不切镜接续"
        : role === "首帧" || r.edge.label === "首帧"
          ? "是首帧，画面从这一帧开始、不切镜"
          : role === "自由参考"
            ? "是自由参考，只参考整体感觉"
            : `只锁${role.replace(/^锁/, "")}`;
    return `- 图${i + 1}「${r.node.title || "参考图"}」${job}${effectiveRefSourceText(r)}，文件在画布空间的 blobs 存储中，blobKey=${r.node.blobKey}（空间目录 ${ctx.spaceDir} 下的 blobs/objects 里按 key 查找，或先用 getCanvas 动作确认）。`;
  });
  const isVideo = node.kind === "video";
  const message = [
    `为「图片视频无限画布」空间（slug: ${ctx.slug}）的节点 #${node.id}「${node.title || (isVideo ? "视频段" : "图片")}」生成${isVideo ? `一段约${Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC)}秒的视频` : "一张图片"}。`,
    ...(isVideo
      ? [
          `目标时长约${Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC)}秒，这是节点上如实设定的时长（单段上限约30秒）：把这个时长传给视频生成工具、按它完整生成，不要自行缩短到约10秒；如果生成服务实际只能返回更短的视频，就如实回传实际生成的文件，不要把短视频说成已生成设定时长——节点会按实际文件时长显示。`,
        ]
      : []),
    ...(opts
      ? [
          `这是批量生成队列中的第${opts.queuePosition}/${opts.queueTotal}段（本段入接缝：${seamLabelForMeta(meta, opts.seamMode ?? seam ?? "opening")}；承接方式逐接缝独立，下一段按它自己的接缝启动）：只生成这一段，完成后按下面方式回传，队列会按下一段的接缝承接方式启动它（需要尾帧时队列自动取，不要自己取帧），不要自己生成其他段，也不要自己改连线。`,
        ]
      : []),
    "",
    "生成要求（原样遵守，不要改写、不要增删约束）：",
    prompt,
    "",
    ...(refLines.length
      ? ["参考图（按顺序传入生成工具，每张只承担标注的锁定职责）：", ...refLines, ""]
      : []),
    ...(seam === "one-take"
      ? [
          "注意承接方式：一镜到底。图1是上一段的尾帧，本段第一帧与该图完全一致，不切镜，镜头运动连续，人物位置、朝向、距镜头距离、镜头高度和道具状态都从尾帧那一刻继续，不要切到新构图。提示词里的景别锁定与速度恒定句原样执行：全程同一景别/焦段/机位高度，开头不拉远、不从静止加速起步，结尾不减速收束。",
          "",
        ]
      : seam === "shot-cut"
        ? [
            `注意承接方式：本段入接缝是智能切镜 · ${(cutInfoFromMeta(meta) ?? ordinaryCutInfo()).label}——切到新镜头、新构图继续上一段的叙事，靠人物、场景锚点、光线、风格和声音承接，不要把它生成成与上一段同一连续画面；已连的上一段尾帧只作锚点参考、不作首帧锁定；提示词里的切镜首尾约束原样执行。`,
            "",
          ]
        : seam === "first-frame"
        ? [
            "注意承接方式：这一段已指定首帧/上一段尾帧，首帧锁定、不切镜，开头与那一帧状态一致。提示词里的景别锁定与速度恒定句原样执行：全程同一景别/焦段/机位高度，开头不拉远、不从静止加速起步。",
            "",
          ]
        : []),
    isVideo
      ? `用视频生成工具生成这一段，目标时长约${Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC)}秒（每段最长约30秒，不要试图生成更长，也不要自行缩短）。`
      : "用图片生成工具生成，带上上面的参考图并严格按锁定分工使用。",
    `生成完成后，把结果文件通过本空间的 completeGeneration 动作回传：nodeId=${node.id}，media 字段传 {"$file": "<生成文件的本地路径>"}，mimeType 传文件的真实类型。`,
    "如果生成失败，也调用 completeGeneration，nodeId 同上，error 字段写明失败原因，不要传 media。",
    "只做这一段生成，不要修改画布上的其他节点，不要在聊天里另发消息。",
  ].join("\n");
  return { prompt, mediaRefs, seam, message, refs, effective };
}

/**
 * Start background generation for one node — the exact path single
 * video-segment （and built-in 图生图） generation has always used:
 * composed prompt, reference order/roles, seam rule, spawnTask, result
 * back through completeGeneration. Queue execution reuses it verbatim
 * per segment, adding only a line telling the task it is one segment
 * of a queue and must not generate the rest itself.
 */
async function startBackgroundGeneration(
  ctx: Ctx,
  node: NodeRow,
  opts?: { queuePosition: number; queueTotal: number; seamMode?: SeamMode | "opening" },
): Promise<{ ok: boolean; error: string | null }> {
  const meta = parseMeta(node.meta);
  const briefError = await generationBriefError(ctx, node);
  if (briefError) return { ok: false, error: briefError };
  const payload = await backgroundGenerationPayload(ctx, node, opts);
  // 生成参数快照 captured from the exact payload being sent and parked
  // on the node until completeGeneration saves the result version:
  // edits during generation cannot rewrite what was sent. Queue and
  // 一镜到底-seam segments arrive here per segment at launch (tail frame
  // already linked), so each segment's snapshot is its own launch state.
  const generationParams = await buildGenerationParams(ctx, {
    node,
    method: node.kind === "video" ? "video" : "image",
    prompt: payload.prompt,
    model: {
      kind: "builtin",
      label: "自带模型",
      presetId: null,
      presetName: null,
      presetModel: null,
    },
    sentNodeIds: payload.mediaRefs.map((r) => r.node.id),
    promptRefMode: "all",
    refs: payload.refs,
    effective: payload.effective,
    seam: payload.seam,
  });

  const db = ctx.db<typeof schema>();
  await db
    .update(schema.nodes)
    .set({
      status: "generating",
      meta: JSON.stringify({ ...meta, error: undefined }),
      pendingGenerationParams: JSON.stringify(generationParams),
      updatedAt: new Date(),
    })
    .where(eq(schema.nodes.id, node.id));
  const result = await ctx.agent.spawnTask(payload.message, {
    expectsAction: "completeGeneration",
    dedupeKey: `canvas-gen-${node.id}-${Date.now()}`,
  });
  if (!result.ok) {
    await db
      .update(schema.nodes)
      .set({
        status: "failed",
        meta: JSON.stringify({ ...meta, error: result.error }),
        pendingGenerationParams: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.nodes.id, node.id));
    ctx.invalidateQueries();
    return { ok: false, error: result.error };
  }
  ctx.invalidateQueries();
  return { ok: true, error: null };
}

async function updateQueueItem(
  ctx: Ctx,
  itemId: number,
  patch: Partial<QueueItemRow>,
) {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.generationQueueItems)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(schema.generationQueueItems.id, itemId));
}

async function touchQueue(ctx: Ctx, queueId: number) {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.generationQueues)
    .set({ updatedAt: new Date() })
    .where(eq(schema.generationQueues.id, queueId));
}

/**
 * Advance a queue: launch the next queued segment, or settle the queue
 * when nothing is left to launch. Caller holds the queue lock. A
 * segment that fails its launch-time re-precheck (the canvas changed
 * while it waited) or whose background task cannot start is marked
 * failed with the reason and the queue moves to the following segment
 * in the same pass. The hand-off is per seam: before a segment whose
 * incoming seam is 一镜到底 starts, the previous segment's
 * current-version tail frame is extracted and linked as 图1; when the
 * previous segment failed/waited/was cancelled (or has no result),
 * that segment settles as "waiting" （等待上一段） and is never started
 * shot-cut, while later 智能切镜 segments still launch in the same
 * pass — failure blocks only one-take seams. Retrying the failure
 * carries the waiting segment along.
 */
async function advanceQueue(ctx: Ctx, queueId: number): Promise<QueueOut> {
  const db = ctx.db<typeof schema>();
  for (;;) {
    const queue = await getQueue(ctx, queueId);
    const items = await queueItemsOf(ctx, queueId);
    if (queue.status === "done" || queue.status === "cancelled") {
      return toQueueOut(ctx, queue);
    }
    const running = items.find((i) => i.status === "running");
    if (queue.status === "cancelling") {
      if (running) return toQueueOut(ctx, queue);
      for (const item of items.filter((i) => i.status === "queued")) {
        await updateQueueItem(ctx, item.id, {
          status: "cancelled",
          reason: "队列已取消，这一段没有启动",
          finishedAt: new Date(),
        });
      }
      await db
        .update(schema.generationQueues)
        .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.generationQueues.id, queueId));
      ctx.invalidateQueries();
      return toQueueOut(ctx, await getQueue(ctx, queueId));
    }
    if (running) return toQueueOut(ctx, queue);
    const next = items.find((i) => i.status === "queued");
    if (!next) {
      await db
        .update(schema.generationQueues)
        .set({ status: "done", finishedAt: new Date(), updatedAt: new Date() })
        .where(eq(schema.generationQueues.id, queueId));
      ctx.invalidateQueries();
      return toQueueOut(ctx, await getQueue(ctx, queueId));
    }

    await updateQueueItem(ctx, next.id, {
      status: "running",
      reason: "",
      startedAt: new Date(),
    });
    await touchQueue(ctx, queueId);

    const nodeRows = await db
      .select()
      .from(schema.nodes)
      .where(eq(schema.nodes.id, next.nodeId))
      .limit(1);
    const segment = nodeRows[0];
    if (
      !segment ||
      segment.deletedAt ||
      segment.kind !== "video" ||
      isStitchedOutputNode(segment)
    ) {
      await updateQueueItem(ctx, next.id, {
        status: "failed",
        reason: "这一段的节点已删除或不再是视频段，没有生成",
        finishedAt: new Date(),
      });
      continue;
    }

    // Re-precheck at launch time: prompts, references and links may
    // have changed while this segment waited its turn.
    const chainIds = queue.chainKey.split("-").map(Number);
    const prevId = chainIds[next.position - 2];
    let prevSegment: NodeRow | null = null;
    if (prevId != null && Number.isInteger(prevId)) {
      const prevRows = await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.id, prevId))
        .limit(1);
      prevSegment =
        prevRows[0] && !prevRows[0].deletedAt ? prevRows[0] : null;
    }
    // Per-seam hand-off, strictly in chain order: the item's seam
    // snapshot governs (old queues without snapshots derive from the
    // whole-chain flag / node meta). Only a 一镜到底 seam waits for and
    // links the previous segment's tail frame; a 智能切镜 seam launches
    // sequentially even when the previous segment failed or is waiting.
    const itemSeam: SeamMode | "opening" =
      next.seamMode ??
      (next.position <= 1
        ? "opening"
        : queue.oneTake
          ? "one-take"
          : (seamModeOf(segment, await incomingRefs(ctx, segment.id)) ??
            "shot-cut"));
    if (itemSeam === "one-take" && next.position > 1) {
      const prevItem = items.find((i) => i.position === next.position - 1);
      const prevHasResult =
        !!prevSegment?.blobKey &&
        !!prevSegment.contentType?.startsWith("video/");
      let waitingReason: string | null = null;
      if (!prevSegment) {
        waitingReason =
          "等待上一段：上一段节点已删除或不在画布上，一镜到底没有尾帧可取，本段没有启动，也不会按智能切镜生成。恢复上一段后重新排队，或把这个接缝改成智能切镜再排。";
      } else if (
        prevItem &&
        (prevItem.status === "failed" ||
          prevItem.status === "waiting" ||
          prevItem.status === "cancelled")
      ) {
        waitingReason = `等待上一段：上一段「${prevItem.titleSnapshot}」${
          prevItem.status === "failed"
            ? "生成失败"
            : prevItem.status === "waiting"
              ? "也在等待它的上一段"
              : "已取消"
        }，一镜到底没有尾帧可取，本段没有启动，也不会按智能切镜生成（后面的智能切镜段不受影响）。只重试失败段成功后，会自动取尾帧并继续本段。`;
      } else if (!prevHasResult) {
        waitingReason = `等待上一段：上一段「${prevSegment.title || "上一段"}」还没有生成结果，一镜到底没有尾帧可取，本段没有启动，也不会按智能切镜生成。先生成上一段，或只重试失败段，成功后会自动取尾帧并继续本段。`;
      }
      if (waitingReason) {
        await updateQueueItem(ctx, next.id, {
          status: "waiting",
          reason: waitingReason,
          finishedAt: new Date(),
        });
        await touchQueue(ctx, queueId);
        ctx.invalidateQueries();
        continue;
      }
      try {
        await ensureOneTakeTailFrame(ctx, prevSegment as NodeRow, segment);
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "自动取上一段尾帧失败";
        await updateQueueItem(ctx, next.id, {
          status: "failed",
          reason: `一镜到底尾帧承接失败，本段没有启动：${reason}`,
          finishedAt: new Date(),
        });
        if (segment.status !== "generating") {
          const meta = parseMeta(segment.meta);
          await db
            .update(schema.nodes)
            .set({
              status: "failed",
              meta: JSON.stringify({ ...meta, error: reason }),
              updatedAt: new Date(),
            })
            .where(eq(schema.nodes.id, segment.id));
        }
        ctx.invalidateQueries();
        continue;
      }
    }

    const check = await precheckQueueSegment(
      ctx,
      { segment, position: next.position, prevSegment },
      {
        includeCompleted: true,
        prevWillQueue: false,
        excludeItemId: next.id,
        oneTake:
          itemSeam === "one-take"
            ? true
            : itemSeam === "shot-cut"
              ? false
              : undefined,
      },
    );
    if (check.disposition === "blocked") {
      const reason = `预检未通过：${check.reasons.join("；")}`;
      await updateQueueItem(ctx, next.id, {
        status: "failed",
        reason,
        finishedAt: new Date(),
      });
      if (segment.status !== "generating") {
        const meta = parseMeta(segment.meta);
        await db
          .update(schema.nodes)
          .set({
            status: "failed",
            meta: JSON.stringify({ ...meta, error: reason }),
            updatedAt: new Date(),
          })
          .where(eq(schema.nodes.id, segment.id));
      }
      ctx.invalidateQueries();
      continue;
    }

    const started = await startBackgroundGeneration(ctx, segment, {
      queuePosition: next.position,
      queueTotal: items.length,
      seamMode: itemSeam,
    });
    if (started.ok) {
      ctx.invalidateQueries();
      return toQueueOut(ctx, await getQueue(ctx, queueId));
    }
    await updateQueueItem(ctx, next.id, {
      status: "failed",
      reason: started.error ?? "没能开始生成",
      finishedAt: new Date(),
    });
    ctx.invalidateQueries();
    // Loop: launch the following segment.
  }
}

/**
 * Record a queue run and launch its first segment. Caller holds the
 * queue lock and has already prechecked every entry.
 */
async function createAndStartQueue(
  ctx: Ctx,
  input: {
    canvasId: number;
    chainKey: string;
    mode: QueueMode;
    entries: QueuePrecheckEntry[];
    results: QueuePrecheckResult[];
  },
): Promise<QueueOut> {
  const db = ctx.db<typeof schema>();
  const [inserted] = await db
    .insert(schema.generationQueues)
    .values({
      canvasId: input.canvasId,
      chainKey: input.chainKey,
      mode: input.mode,
      // Derived summary only; per-item seam snapshots govern execution.
      oneTake: input.results.some((r) => r.seamMode === "one-take"),
    })
    .returning();
  if (!inserted) throw new Error("创建生成队列失败");
  for (const [i, entry] of input.entries.entries()) {
    const result = input.results[i];
    if (!result) continue;
    await db.insert(schema.generationQueueItems).values({
      queueId: inserted.id,
      nodeId: entry.segment.id,
      position: entry.position,
      titleSnapshot: entry.segment.title || "未命名视频段",
      seamMode: result.seamMode,
      seamLabel: result.seamLabel,
      status: result.disposition === "queue" ? "queued" : "skipped",
      reason:
        result.disposition === "queue"
          ? ""
          : result.disposition === "blocked"
            ? `预检未通过，已排除：${result.reasons.join("；")}`
            : result.reasons.join("；"),
      finishedAt: result.disposition === "queue" ? null : new Date(),
    });
  }
  ctx.invalidateQueries();
  return advanceQueue(ctx, inserted.id);
}

/**
 * Legacy whole-chain override for old callers that still pass oneTake:
 * explicitly set every seam in the chain to that choice (prompts and
 * boundary intervals rewritten per seam). New callers omit the flag and
 * each seam keeps its own saved choice.
 */
async function applyLegacyQueueSeamOverride(
  ctx: Ctx,
  segments: NodeRow[],
  oneTake: boolean,
): Promise<void> {
  for (const segment of segments.slice(1)) {
    await setSegmentSeamInternal(ctx, {
      nodeId: segment.id,
      mode: oneTake ? "one-take" : "shot-cut",
      source: "user",
      reason: oneTake
        ? "旧整链一镜到底开关：整链接缝统一改成一镜到底。"
        : "旧整链一镜到底开关关闭：整链接缝统一改成智能切镜。",
    });
  }
}

const queuePreviewSegmentOut = z.object({
  nodeId: z.number(),
  title: z.string(),
  position: z.number(),
  hasResult: z.boolean(),
  currentVersionNumber: z.number().nullable(),
  nodeStatus: statusSchema,
  disposition: z.enum(["queue", "skip", "blocked"]),
  reasons: z.array(z.string()),
  notes: z.array(z.string()),
  healthWarnings: z.array(z.string()),
  seamMode: z.enum(["one-take", "shot-cut", "first-frame", "opening"]),
  seamLabel: z.string(),
  cutType: cutTypeSchema.nullable(),
  seamSource: cutSourceSchema.nullable(),
});

// ── Preset models (user-entered, OpenAI-compatible) ───────────────────────
//
// A preset is the user's own endpoint speaking POST /v1/chat/completions.
// kind "image" generates pictures: 文生图 sends the prompt as plain-text
// content, 图生图 sends a content array of one text part (prompt with the
// lock-role rules) plus one image_url data-URI part per linked reference,
// in link order. Kind "vision" judges the manual consistency check: the
// same content-array shape (text + image_url data URIs) and a text
// verdict back — it never generates a picture. The request is made here
// on the server with Authorization: Bearer <key>; the key is stored only
// in image_model_presets and never returned to the client or put in
// errors. Both kinds share the table (trash/undo/purge included) and are
// always filtered by kind, so a vision preset can never generate and an
// image preset can never check.

const presetProtocolSchema = z.enum(["openai-chat-completions"]);
const presetKindSchema = z.enum(["image", "vision"]);
type PresetKind = z.infer<typeof presetKindSchema>;
type PresetRow = typeof schema.imageModelPresets.$inferSelect;

const PRESET_KIND_LABEL: Record<PresetKind, string> = {
  image: "生图",
  vision: "视觉",
};

const presetOut = z.object({
  id: z.number(),
  kind: presetKindSchema,
  name: z.string(),
  endpoint: z.string(),
  model: z.string(),
  protocol: presetProtocolSchema,
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string().nullable(),
  complete: z.boolean(),
  missingFields: z.array(z.string()),
  updatedAt: z.string(),
});

function missingPresetFields(row: PresetRow): string[] {
  const missing: string[] = [];
  if (!row.endpoint.trim()) missing.push("接口地址");
  if (!row.model.trim()) missing.push("模型名");
  if (!row.apiKey.trim()) missing.push("API Key");
  return missing;
}

function toPresetOut(row: PresetRow): z.infer<typeof presetOut> {
  const missingFields = missingPresetFields(row);
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    endpoint: row.endpoint,
    model: row.model,
    protocol: row.protocol,
    hasApiKey: !!row.apiKey.trim(),
    // Mask only — the full key never leaves the server.
    apiKeyMasked: row.apiKey.trim() ? "••••••••" : null,
    complete: missingFields.length === 0,
    missingFields,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function getPreset(
  ctx: Ctx,
  id: number,
  kind?: PresetKind,
): Promise<PresetRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.imageModelPresets)
    .where(eq(schema.imageModelPresets.id, id))
    .limit(1);
  const row = rows[0];
  if (!row || row.deletedAt) return null;
  if (kind && row.kind !== kind) return null;
  return row;
}

async function listPresets(ctx: Ctx, kind: PresetKind): Promise<PresetRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.imageModelPresets)
    .orderBy(asc(schema.imageModelPresets.id));
  return rows.filter((r) => !r.deletedAt && r.kind === kind);
}

// ── Global settings (app_settings) ────────────────────────────────────────
// The consistency check's vision-model choice is global (not per node or
// per canvas) and remembered server-side: absent/empty = built-in vision
// model, otherwise the id of a kind="vision" preset.

const CONSISTENCY_VISION_SETTING = "consistencyVisionPresetId";

async function getConsistencyVisionPresetId(ctx: Ctx): Promise<number | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, CONSISTENCY_VISION_SETTING))
    .limit(1);
  const value = rows[0]?.value.trim() ?? "";
  const id = Number(value);
  return value && Number.isInteger(id) && id > 0 ? id : null;
}

async function setConsistencyVisionPresetId(
  ctx: Ctx,
  presetId: number | null,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const value = presetId == null ? "" : String(presetId);
  const rows = await db
    .select({ key: schema.appSettings.key })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, CONSISTENCY_VISION_SETTING))
    .limit(1);
  if (rows.length > 0) {
    await db
      .update(schema.appSettings)
      .set({ value, updatedAt: new Date() })
      .where(eq(schema.appSettings.key, CONSISTENCY_VISION_SETTING));
  } else {
    await db
      .insert(schema.appSettings)
      .values({ key: CONSISTENCY_VISION_SETTING, value });
  }
}

/** Returns an error message when a non-empty endpoint is not a usable URL. */
function endpointError(endpoint: string): string | null {
  const value = endpoint.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "接口地址不是一个完整的网址，要填成 https://域名/v1/chat/completions 这样";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "接口地址要以 https:// 或 http:// 开头";
  }
  return null;
}

/**
 * The full chat-completions URL to POST to. A base ending in /v1 gets
 * /chat/completions appended; anything else is used exactly as entered,
 * so custom paths on the user's own interface keep working.
 */
function normalizeEndpoint(endpoint: string): string {
  const url = new URL(endpoint.trim());
  if (url.pathname === "/v1" || url.pathname === "/v1/") {
    url.pathname = "/v1/chat/completions";
  }
  return url.toString();
}

/** Strip the API key (and any Bearer token) out of text shown to the user. */
function sanitizeExternalText(text: string, apiKey: string): string {
  let out = text;
  const key = apiKey.trim();
  if (key) out = out.split(key).join("•••");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer •••");
  return out;
}

const IMAGE_EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function extForMime(mimeType: string): string {
  const found = Object.entries(IMAGE_EXT_MIME).find(([, mime]) => mime === mimeType);
  return found?.[0] ?? "png";
}

/**
 * Image extraction from a preset endpoint's chat-completions response.
 *
 * The user's own interface (documented 2026-12-14) answers non-streaming
 * with the picture inside choices[0].message.content as a markdown image:
 *   "content": "![Generated Image](data:image/png;base64,...)"
 * Mixed text/image and multi-image output concatenates every upstream
 * text and inline-data part in order with NO separator into that one
 * string, e.g. 这是为您生成的图片：![Generated Image](data:...) and
 * several markdown images directly adjacent. So extraction is a single
 * left-to-right scan that keeps every image in order — leading text must
 * not fail it, adjacent markdown must not be swallowed into the previous
 * data URI (the base64 character class stops at the closing paren), and
 * identical images returned twice count as two returned images.
 *
 * Other shapes stay compatible: content arrays with image_url parts,
 * message.images, data[].b64_json / url, bare image URLs, and a bare
 * markdown / data-URI body. Structured locations are read first and only
 * one location wins, so an envelope that mirrors the same picture in two
 * places does not turn into duplicate nodes.
 */
const MAX_PRESET_IMAGES = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function pushImageCandidate(out: string[], candidate: string): boolean {
  if (out.length >= MAX_PRESET_IMAGES) return false;
  const trimmed = candidate.trim().replace(/[)\]}>"']+$/, "");
  if (!trimmed) return false;
  out.push(trimmed);
  return true;
}

function isImageUrl(url: string): boolean {
  const path = url.split(/[?#]/)[0] ?? "";
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  return !!IMAGE_EXT_MIME[ext];
}

/** Every image in a text string, in the order they appear. */
function extractImagesFromText(value: string, out: string[]): void {
  const pattern =
    /!\[[^\]]*\]\(\s*(data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+|https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\s*\)|(data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+)|(https?:\/\/[^\s"'<>]+)/gi;
  for (const m of value.matchAll(pattern)) {
    if (out.length >= MAX_PRESET_IMAGES) return;
    const markdown = m[1];
    const bareDataUri = m[2];
    const bareUrl = m[3];
    if (markdown) pushImageCandidate(out, markdown);
    else if (bareDataUri) pushImageCandidate(out, bareDataUri);
    else if (bareUrl) {
      const url = bareUrl.replace(/[)\]}>"',.;，。；：]+$/, "");
      // A bare link in prose is only an image when it names one; markdown
      // images above are images whatever the URL looks like.
      if (isImageUrl(url)) pushImageCandidate(out, url);
    }
  }
}

/** The text that accompanied the images, with the images taken out. */
function stripImagesFromText(value: string): string {
  return value
    .replace(
      /!\[[^\]]*\]\(\s*(?:data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+|https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\s*\)/gi,
      "",
    )
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) =>
      isImageUrl(url.replace(/[)\]}>"',.;，。；：]+$/, "")) ? "" : url,
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function base64Candidate(raw: unknown, mimeHint: unknown): string | null {
  if (typeof raw !== "string") return null;
  const compact = raw.replace(/\s+/g, "");
  if (compact.length <= 100 || !/^[A-Za-z0-9+/=]+$/.test(compact)) return null;
  const mime =
    typeof mimeHint === "string" && mimeHint.startsWith("image/")
      ? mimeHint
      : "image/png";
  return `data:${mime};base64,${compact}`;
}

/**
 * One content part / images entry / data entry. Returns how many images
 * it contributed, so callers can fall back to a generic walk when a part
 * has a shape this does not know.
 */
function collectFromImagePart(part: Record<string, unknown>, out: string[]): number {
  const before = out.length;
  const imageUrl = part.image_url;
  if (typeof imageUrl === "string") pushImageCandidate(out, imageUrl);
  else if (isRecord(imageUrl) && typeof imageUrl.url === "string") {
    pushImageCandidate(out, imageUrl.url);
  }
  for (const key of ["inlineData", "inline_data"] as const) {
    const inline = part[key];
    if (isRecord(inline)) {
      const candidate = base64Candidate(
        inline.data,
        inline.mimeType ?? inline.mime_type,
      );
      if (candidate) pushImageCandidate(out, candidate);
    }
  }
  if (isRecord(part.source)) {
    const candidate = base64Candidate(
      part.source.data,
      part.source.media_type ?? part.source.mimeType,
    );
    if (candidate) pushImageCandidate(out, candidate);
    else if (typeof part.source.url === "string") {
      pushImageCandidate(out, part.source.url);
    }
  }
  for (const key of ["b64_json", "image_base64", "base64"] as const) {
    const candidate = base64Candidate(
      part[key],
      part.mimeType ?? part.mime_type ?? part.contentType,
    );
    if (candidate) pushImageCandidate(out, candidate);
  }
  if (out.length === before && typeof part.url === "string") {
    // A url field on an image-ish part is the picture even without a
    // file extension; on a plain text part it is just a link.
    const type = typeof part.type === "string" ? part.type : "";
    if (type.includes("image") || isImageUrl(part.url) || part.url.startsWith("data:image/")) {
      pushImageCandidate(out, part.url);
    }
  }
  if (typeof part.text === "string") extractImagesFromText(part.text, out);
  if (typeof part.content === "string") extractImagesFromText(part.content, out);
  else if (Array.isArray(part.content)) collectFromContent(part.content, out);
  return out.length - before;
}

function collectFromContent(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    extractImagesFromText(content, out);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (out.length >= MAX_PRESET_IMAGES) return;
    if (typeof part === "string") extractImagesFromText(part, out);
    else if (isRecord(part) && collectFromImagePart(part, out) === 0) {
      collectImageCandidates(part, out, 0);
    }
  }
}

/**
 * Generic fallback walk for response shapes the structured pass does not
 * know. Unlike the structured pass it de-duplicates, because an unknown
 * envelope may mirror one picture under several keys.
 */
function collectImageCandidates(
  value: unknown,
  out: string[],
  depth: number,
  keyHint = "",
): void {
  if (depth > 8 || out.length >= MAX_PRESET_IMAGES) return;
  const push = (candidate: string) => {
    const trimmed = candidate.trim().replace(/[)\]}>"']+$/, "");
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  if (typeof value === "string") {
    const found: string[] = [];
    extractImagesFromText(value, found);
    for (const candidate of found) push(candidate);
    if (
      keyHint === "b64_json" ||
      keyHint === "base64" ||
      keyHint === "image_base64"
    ) {
      const candidate = base64Candidate(value, undefined);
      if (candidate) push(candidate);
    }
    if (
      (keyHint === "image_url" ||
        keyHint === "url" ||
        keyHint === "image" ||
        keyHint === "output_url") &&
      /^https?:\/\//i.test(value.trim())
    ) {
      push(value.trim());
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImageCandidates(item, out, depth + 1, keyHint);
    return;
  }
  if (isRecord(value)) {
    const priority = [
      "message",
      "content",
      "images",
      "image_url",
      "b64_json",
      "image_base64",
      "data",
      "choices",
      "output",
      "result",
      "image",
      "url",
      "output_url",
    ];
    const entries = Object.entries(value).sort((a, b) => {
      const ai = priority.indexOf(a[0]);
      const bi = priority.indexOf(b[0]);
      return (ai === -1 ? priority.length : ai) - (bi === -1 ? priority.length : bi);
    });
    for (const [key, item] of entries) {
      // image_url parts are { type: "image_url", image_url: { url } }:
      // the nested url is an image even without a file extension.
      const hint =
        key === "url" && (keyHint === "image_url" || keyHint === "images")
          ? "image_url"
          : key;
      collectImageCandidates(item, out, depth + 1, hint);
    }
  }
}

/** All images in the response, in return order; empty when there are none. */
function findImageCandidates(parsed: unknown, rawText: string): string[] {
  const root = isRecord(parsed) ? parsed : {};
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const fromChoices: string[] = [];
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    const message = isRecord(choice.message)
      ? choice.message
      : isRecord(choice.delta)
        ? choice.delta
        : null;
    if (!message) continue;
    const before = fromChoices.length;
    collectFromContent(message.content, fromChoices);
    // message.images only when content carried no picture, so an
    // interface mirroring the same image in both places is not doubled.
    if (fromChoices.length === before && Array.isArray(message.images)) {
      for (const item of message.images) {
        if (typeof item === "string") {
          if (/^(?:data:image\/|https?:\/\/)/i.test(item.trim())) {
            pushImageCandidate(fromChoices, item);
          } else {
            extractImagesFromText(item, fromChoices);
          }
        } else if (isRecord(item) && collectFromImagePart(item, fromChoices) === 0) {
          collectImageCandidates(item, fromChoices, 0, "images");
        }
      }
    }
  }
  if (fromChoices.length > 0) return fromChoices;

  if (Array.isArray(root.data)) {
    const fromData: string[] = [];
    for (const item of root.data) {
      if (typeof item === "string") extractImagesFromText(item, fromData);
      else if (isRecord(item) && collectFromImagePart(item, fromData) === 0) {
        collectImageCandidates(item, fromData, 0, "data");
      }
    }
    if (fromData.length > 0) return fromData;
  }

  const generic: string[] = [];
  collectImageCandidates(parsed, generic, 0);
  if (generic.length > 0) return generic;

  // Some interfaces answer with bare markdown / a data URI, no envelope.
  const raw: string[] = [];
  extractImagesFromText(rawText, raw);
  return raw;
}

/**
 * Pure text that came back alongside the images (never the prompt, never
 * base64). Empty for a picture-only reply.
 */
function accompanyingText(parsed: unknown): string {
  const root = isRecord(parsed) ? parsed : {};
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const segments: string[] = [];
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    const message = isRecord(choice.message)
      ? choice.message
      : isRecord(choice.delta)
        ? choice.delta
        : null;
    if (!message) continue;
    const content = message.content;
    if (typeof content === "string") {
      const text = stripImagesFromText(content);
      if (text) segments.push(text);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const raw =
          typeof part === "string"
            ? part
            : isRecord(part) && typeof part.text === "string"
              ? part.text
              : "";
        const text = stripImagesFromText(raw);
        if (text) segments.push(text);
      }
    }
  }
  return segments.join("\n").slice(0, 2000);
}

/** Short human-readable text from a response, for error messages. */
function responseTextSnippet(parsed: unknown, rawText: string): string {
  const root = isRecord(parsed) ? parsed : {};
  let text = accompanyingText(parsed);
  if (!text) {
    const err = root.error;
    if (typeof err === "string") text = err;
    else if (isRecord(err) && typeof err.message === "string") text = err.message;
    if (!text && typeof root.message === "string") text = root.message;
    if (!text && typeof root.detail === "string") text = root.detail;
  }
  if (!text) text = stripImagesFromText(rawText.replace(/<[^>]+>/g, " "));
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ── Preset vision model: consistency verdict parsing ──────────────────────
//
// The preset endpoint is asked for one JSON object, but real multimodal
// interfaces answer in several shapes, so parsing is tolerant in layers:
// strict JSON (whole reply, ```json fence, or the first balanced {...}
// inside prose), JSON with Chinese keys/status words or an items map, and
// finally plain per-item text lines (「脸：一致，…」). Anything that yields
// no per-item verdict at all is a readable error and writes nothing —
// the caller never falls back to the built-in model silently.

interface JudgedConsistency {
  summary: string;
  items: {
    key: ConsistencyItemKey;
    status: z.infer<typeof consistencyStatusSchema>;
    note: string;
  }[];
}

function consistencyStatusFromText(
  text: string,
): z.infer<typeof consistencyStatusSchema> | null {
  const t = text.toLowerCase();
  if (
    /unchecked|未检查|无参考|无法判断|未能确认|看不清|不能判断/.test(t)
  )
    return "unchecked";
  if (/minor|轻微漂移|轻微不一致|小幅漂移|略有不同|细节有变化/.test(t))
    return "minor";
  if (/major|inconsistent|明显不一致|不一致|换了人|换了服装|场景串/.test(t))
    return "major";
  if (/consistent|一致|相同|同一/.test(t)) return "consistent";
  return null;
}

function consistencyKeyFromText(text: string): ConsistencyItemKey | null {
  const t = text.toLowerCase();
  if (/prohibitions?|禁止项|违禁/.test(t)) return "prohibitions";
  if (/background|背景|场景/.test(t)) return "background";
  if (/outfit|服装|衣服|穿着/.test(t)) return "outfit";
  if (/face|脸|面部|五官/.test(t)) return "face";
  return null;
}

const CONSISTENCY_STATUS_WORDS =
  /consistent|minor|major|unchecked|inconsistent|明显不一致|轻微漂移|轻微不一致|小幅漂移|略有不同|细节有变化|未检查|无参考|无法判断|未能确认|看不清|不能判断|不一致|一致|相同|同一/i;

/** Note text left after the label and status word are taken out. */
function cleanVerdictNote(raw: string): string {
  return raw
    .replace(/^[\s\-*•·、，,。；;：:（）()【】\[\]"'“”]+/, "")
    .replace(/[\s，,。；;]+$/, "")
    .trim()
    .slice(0, 400);
}

function normalizeJudged(value: unknown): JudgedConsistency | null {
  if (!isRecord(value)) return null;
  // One unwrap level for {result: {...}} / {data: {...}} envelopes.
  const root =
    !("items" in value) && !("verdicts" in value) && isRecord(value.result)
      ? value.result
      : !("items" in value) && !("verdicts" in value) && isRecord(value.data)
        ? value.data
        : value;
  const rawItems =
    root.items ?? root.verdicts ?? root.results ?? root.checks ?? root["逐项"];
  const items: JudgedConsistency["items"] = [];
  const pushItem = (keyRaw: unknown, statusRaw: unknown, noteRaw: unknown) => {
    const key =
      typeof keyRaw === "string" ? consistencyKeyFromText(keyRaw) : null;
    if (!key || items.some((i) => i.key === key)) return;
    const status =
      typeof statusRaw === "string"
        ? consistencyStatusFromText(statusRaw)
        : null;
    if (!status) return;
    items.push({
      key,
      status,
      note: typeof noteRaw === "string" ? cleanVerdictNote(noteRaw) : "",
    });
  };
  if (Array.isArray(rawItems)) {
    for (const entry of rawItems) {
      if (!isRecord(entry)) continue;
      pushItem(
        entry.key ?? entry.item ?? entry.name ?? entry.label ?? entry["项目"],
        entry.status ?? entry.verdict ?? entry.result ?? entry["结论"] ?? entry["状态"],
        entry.note ?? entry.reason ?? entry.detail ?? entry["说明"] ?? entry["备注"],
      );
    }
  } else if (isRecord(rawItems)) {
    for (const [k, v] of Object.entries(rawItems)) {
      if (isRecord(v)) {
        pushItem(
          k,
          v.status ?? v.verdict ?? v.result ?? v["结论"] ?? v["状态"],
          v.note ?? v.reason ?? v.detail ?? v["说明"] ?? v["备注"],
        );
      } else if (typeof v === "string") {
        const status = consistencyStatusFromText(v);
        if (status) {
          pushItem(k, v, cleanVerdictNote(v.replace(CONSISTENCY_STATUS_WORDS, "")));
        }
      }
    }
  }
  if (items.length === 0) return null;
  const summaryRaw =
    root.summary ?? root["总结"] ?? root["整体结论"] ?? root["结论"];
  const summary =
    typeof summaryRaw === "string" &&
    !consistencyStatusFromText(summaryRaw.trim())?.length
      ? summaryRaw.trim().slice(0, 400)
      : typeof summaryRaw === "string" && summaryRaw.trim().length > 12
        ? summaryRaw.trim().slice(0, 400)
        : "";
  return { summary, items };
}

/** First balanced {...} object in text (string-aware), for prose-wrapped JSON. */
function firstJsonObjectText(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseVisionVerdictText(text: string): JudgedConsistency | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) candidates.push(m[1].trim());
  }
  candidates.push(trimmed);
  const objectText = firstJsonObjectText(trimmed);
  if (objectText && objectText !== trimmed) candidates.push(objectText);
  for (const candidate of candidates) {
    try {
      const judged = normalizeJudged(JSON.parse(candidate));
      if (judged) return judged;
    } catch {
      // Not JSON in this shape; try the next layer.
    }
  }
  // Plain per-item text: one line per item, label + status word + note.
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items: JudgedConsistency["items"] = [];
  // The summary line often names items too ("整体一致，服装有轻微漂移");
  // it is never an item line.
  const itemLines = lines.filter(
    (l) => !/^(?:总结|总体|整体|结论|summary)\s*[:：]/i.test(l),
  );
  for (const { key, label } of CONSISTENCY_ITEMS) {
    // Prefer a line whose first segment names the item; fall back to any
    // line naming it, so a note mentioning another item cannot steal it.
    const line =
      itemLines.find((l) => {
        const head = l.replace(/^[\s\-*•·\d.、）)]+/, "");
        const segment = head.split(/[:：\-—\s，,。；;]/)[0] ?? "";
        return consistencyKeyFromText(segment) === key;
      }) ?? itemLines.find((l) => consistencyKeyFromText(l) === key);
    if (!line) continue;
    const status = consistencyStatusFromText(line);
    if (!status) continue;
    const note = cleanVerdictNote(
      line
        .replace(new RegExp(`^[^：:]*?(?:${label}|${key})`, "i"), "")
        .replace(CONSISTENCY_STATUS_WORDS, ""),
    );
    items.push({ key, status, note });
  }
  if (items.length === 0) return null;
  const summaryLine = lines.find((l) =>
    /^(?:总结|总体|整体|结论|summary)\s*[:：]/i.test(l),
  );
  const summary = summaryLine
    ? summaryLine.replace(/^[^：:]*[:：]\s*/, "").trim().slice(0, 400)
    : "";
  return { summary, items };
}

/** Text candidates from a chat-completions reply, best shape first. */
function visionReplyTexts(parsed: unknown, rawText: string): string[] {
  const texts: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !texts.includes(value)) {
      texts.push(value);
    }
  };
  const pushContent = (content: unknown) => {
    if (typeof content === "string") push(content);
    else if (Array.isArray(content)) {
      const parts = content
        .map((part) =>
          typeof part === "string"
            ? part
            : isRecord(part) && typeof part.text === "string"
              ? part.text
              : "",
        )
        .filter(Boolean);
      if (parts.length > 0) push(parts.join("\n"));
    }
  };
  if (isRecord(parsed)) {
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      if (isRecord(choice.message)) pushContent(choice.message.content);
      if (isRecord(choice.delta)) pushContent(choice.delta.content);
      pushContent(choice.text);
    }
    pushContent(parsed.output_text);
    pushContent(parsed.content);
    pushContent(parsed.text);
    // The envelope itself may carry summary/items at the root.
    if ("items" in parsed || "verdicts" in parsed) push(rawText);
  }
  if (texts.length === 0 && rawText.includes("data:")) {
    // Some interfaces stream SSE despite stream:false; join the deltas.
    const deltas: string[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      const payload = line.replace(/^data:\s*/, "").trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const chunk: unknown = JSON.parse(payload);
        if (!isRecord(chunk)) continue;
        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        for (const choice of choices) {
          if (!isRecord(choice)) continue;
          const holder = isRecord(choice.delta)
            ? choice.delta
            : isRecord(choice.message)
              ? choice.message
              : null;
          if (holder && typeof holder.content === "string") {
            deltas.push(holder.content);
          }
        }
      } catch {
        // Ignore keep-alive / non-JSON SSE lines.
      }
    }
    if (deltas.length > 0) push(deltas.join(""));
  }
  if (texts.length === 0) push(rawText);
  return texts;
}

// Under the action worker's own request ceiling, so a hung endpoint
// surfaces this readable timeout instead of an infrastructure failure.
const VISION_PRESET_TIMEOUT_MS = 110_000;

/**
 * One manual consistency check through a preset vision endpoint:
 * text + image_url data-URI parts, non-streaming, asking for a JSON
 * verdict (parsing above tolerates fences and plain per-item text).
 * Every failure is a readable error with the key scrubbed out; nothing
 * is written by this function and there is no silent built-in fallback.
 */
async function callPresetVisionCheck(
  preset: PresetRow,
  prompt: string,
  images: { dataBase64: string; mimeType: string }[],
): Promise<
  { ok: true; judged: JudgedConsistency } | { ok: false; error: string }
> {
  const name = preset.name || "未命名预设";
  const fail = (message: string) => ({
    ok: false as const,
    error: sanitizeExternalText(message, preset.apiKey).slice(0, 800),
  });
  const endpoint = normalizeEndpoint(preset.endpoint);
  let res: Response;
  try {
    res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${preset.apiKey.trim()}`,
        },
        body: JSON.stringify({
          model: preset.model.trim(),
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                ...images.map((image) => ({
                  type: "image_url" as const,
                  image_url: {
                    url: `data:${image.mimeType};base64,${image.dataBase64}`,
                  },
                })),
              ],
            },
          ],
          stream: false,
        }),
      },
      VISION_PRESET_TIMEOUT_MS,
    );
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      return fail(
        `预设视觉模型「${name}」接口超时了（等了约2分钟还没返回）。没有写入结论，可以稍后再试，或换自带视觉模型重试。`,
      );
    }
    const detail = e instanceof Error ? e.message : "网络错误";
    return fail(
      `预设视觉模型「${name}」接口连不上（${detail}）。没有写入结论，检查接口地址和网络后再试，或换自带视觉模型重试。`,
    );
  }
  const rawText = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const detail = responseTextSnippet(parsed, rawText);
    const hint =
      res.status === 401 || res.status === 403
        ? "，多半是 API Key 不对或没权限"
        : res.status === 404
          ? "，多半是接口地址或模型名不对"
          : res.status === 429
            ? "，接口限流或额度不足"
            : "";
    return fail(
      `预设视觉模型「${name}」接口返回 HTTP ${res.status}${hint}${detail ? `：${detail}` : ""}。没有写入结论，改好配置后再试，或换自带视觉模型重试。`,
    );
  }
  const texts = visionReplyTexts(parsed, rawText);
  for (const text of texts) {
    const judged = parseVisionVerdictText(text);
    if (judged) return { ok: true, judged };
  }
  const snippet = stripImagesFromText(texts[0] ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
    .replace(/[。．.]+$/, "");
  return fail(
    snippet
      ? `预设视觉模型「${name}」返回了文字，但没解析出逐项结论（期望 JSON，或逐项「脸：一致…」格式）。接口说：${snippet}。没有写入结论，可以再点一次，或换自带视觉模型重试。`
      : `预设视觉模型「${name}」返回了空内容，没有逐项结论。没有写入结论，可以再点一次，或换自带视觉模型重试。`,
  );
}

async function downloadImageCandidate(
  candidate: string,
  preset: PresetRow,
  endpoint: string,
): Promise<{ bytes: Buffer; contentType: string }> {
  const dataUri = candidate.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
  if (dataUri) {
    const contentType = (dataUri[1] ?? "image/png").toLowerCase();
    const bytes = Buffer.from(dataUri[2] ?? "", "base64");
    if (bytes.length === 0) throw new Error("接口返回的图片数据是空的");
    return { bytes, contentType };
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("接口返回的图片地址看不懂，没法取回图片");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("接口返回的图片地址不是 http/https，没法取回图片");
  }
  // Only send the key back to the interface's own origin, never to a
  // third-party image host the response points at.
  const sameOrigin = url.origin === new URL(endpoint).origin;
  const res = await fetchWithTimeout(
    url.toString(),
    {
      headers: {
        Accept: "image/*",
        ...(sameOrigin ? { Authorization: `Bearer ${preset.apiKey.trim()}` } : {}),
      },
    },
    120_000,
  );
  if (!res.ok) throw new Error(`接口给的图片地址下载失败（HTTP ${res.status}）`);
  const headerType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = url.pathname.split(".").at(-1)?.toLowerCase() ?? "";
  const contentType = headerType.startsWith("image/")
    ? headerType
    : (IMAGE_EXT_MIME[ext] ?? "");
  if (!contentType) {
    throw new Error(
      `接口返回的链接不是图片${headerType ? `（${headerType}）` : ""}，没法放进节点`,
    );
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error("接口返回的图片数据是空的");
  return { bytes, contentType };
}

interface SuppliedReferenceImage {
  nodeId: number;
  dataBase64: string;
  mimeType?: string;
}

/**
 * Free spots beside a node for the extra pictures of a multi-image
 * preset reply, in the order the extras should land: the column right
 * of the node top-to-bottom first, then further columns. Existing cards
 * (group frames aside — landing inside the same frame is fine) and the
 * extras already placed are stepped around, so nothing is covered.
 */
function extraImagePlacements(
  node: NodeRow,
  canvasNodes: NodeRow[],
  count: number,
  size?: { w: number; h: number },
): { x: number; y: number }[] {
  const gap = 40;
  const w = size?.w ?? node.w;
  const h = size?.h ?? node.h;
  const blockers = canvasNodes
    .filter((n) => n.kind !== "frame")
    .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
  const overlaps = (x: number, y: number) =>
    blockers.some(
      (n) =>
        x < n.x + n.w + 24 &&
        x + w + 24 > n.x &&
        y < n.y + n.h + 24 &&
        y + h + 24 > n.y,
    );
  const placed: { x: number; y: number }[] = [];
  for (let col = 0; placed.length < count && col < 16; col++) {
    for (let row = 0; placed.length < count && row < 16; row++) {
      const x = node.x + node.w + gap + col * (w + gap);
      const y = node.y + row * (h + gap);
      if (!overlaps(x, y)) {
        placed.push({ x, y });
        blockers.push({ x, y, w, h });
      }
    }
  }
  // Extremely crowded canvas: stack beyond everything on the right.
  const farX =
    Math.max(node.x + node.w, ...blockers.map((n) => n.x + n.w)) + gap;
  while (placed.length < count) {
    placed.push({ x: farX, y: node.y + placed.length * (h + gap) });
  }
  return placed;
}

/**
 * The references a preset 图生图 actually attaches, in effective order
 * （首帧 → 人物档案参考图 → 直连参考图， duplicates once): only nodes
 * that have an image file. References without a picture (or with a
 * non-image file) are left out entirely, and the prompt's 图1/图2
 * numbering follows this filtered order. Shared by generateWithPreset
 * and the generation preview; the client supplies the picture bytes in
 * exactly this order.
 */
function presetMediaRefs(effective: EffectiveRefs): EffectiveRef[] {
  return effective.refs.filter((r) => hasImageFile(r.node));
}

/**
 * The exact text a preset request carries: the composed prompt for the
 * mode （文生图 drops the reference-lock lines because no picture is
 * attached; 图生图 numbers only the attached pictures), plus the
 * orientation line and the generate-don't-describe line. Shared by
 * generateWithPreset and the generation preview, so the preview text
 * is byte-for-byte what the preset endpoint receives.
 */
async function presetGenerationPrompt(
  ctx: Ctx,
  node: NodeRow,
  mode: "text" | "image",
): Promise<string> {
  const meta = parseMeta(node.meta);
  const orientationLine =
    meta.orientation === "portrait"
      ? "画幅：竖图（9:16）。"
      : meta.orientation === "square"
        ? "画幅：方图（1:1）。"
        : "画幅：横图（16:9）。";
  return [
    await composePrompt(ctx, node, {
      mediaRefs: mode === "image" ? "with-media" : "none",
    }),
    orientationLine,
    "直接生成图片，不要只用文字描述画面。",
  ]
    .filter(Boolean)
    .join("\n");
}

// ── 每版生成参数记录 (per-version generation parameter snapshot) ──────────
//
// Captured at generation START from the same assembly generation sends
// (the prompt text is passed in by the caller, never re-assembled here
// differently), so the snapshot is what the model actually received
// even if the user edits the node, references or profile while a
// background generation is still running. Synchronous paths
// （自带文生图 / 预设文生图·图生图） hold it in memory until the result
// appends its version; background paths park it on the node
// (pending_generation_params) until completeGeneration writes it onto
// the version. Failed generations append no version and keep no
// snapshot. Uploads and stitch exports never get one.

async function buildGenerationParams(
  ctx: Ctx,
  input: {
    node: NodeRow;
    method: "text" | "image" | "video";
    /** The exact final prompt text generation sends. */
    prompt: string;
    model: GenerationParamsStored["model"];
    /** Node ids whose pictures are actually sent, in send order （图1、图2…). */
    sentNodeIds: number[];
    /** Which references the prompt's lock lines number (composePrompt mode). */
    promptRefMode: "all" | "with-media" | "none";
    refs?: IncomingRef[];
    effective?: EffectiveRefs;
    seam?: SeamMode | null;
  },
): Promise<GenerationParamsStored> {
  const { node } = input;
  if (node.kind !== "image" && node.kind !== "video") {
    throw new Error("只有图片或视频段节点有生成参数记录");
  }
  const meta = parseMeta(node.meta);
  const refs = input.refs ?? (await incomingRefs(ctx, node.id));
  const effective = input.effective ?? (await effectiveRefs(ctx, node.id, refs));
  const sentIndexById = new Map(input.sentNodeIds.map((id, i) => [id, i + 1]));

  // Prompt sources with the same inclusion rule composePrompt uses:
  // linked prompt nodes with text, identical briefs only once.
  const seenBriefs = new Set<string>();
  const promptSources = refs
    .filter((r) => r.node.kind === "prompt")
    .map((r) => {
      const brief = r.node.body.trim();
      const included = brief.length > 0 && !seenBriefs.has(brief);
      if (included) seenBriefs.add(brief);
      const promptMeta = parseMeta(r.node.meta);
      return {
        nodeId: r.node.id,
        title: r.node.title || "提示词",
        body: r.node.body,
        dialogue: promptMeta.dialogue,
        sound: promptMeta.sound,
        negative: promptMeta.negative,
        included,
        note:
          brief.length === 0
            ? "里面没有文字，未包含"
            : included
              ? "全文已包含在拼词里"
              : "与前面提示词内容相同，未重复包含",
      };
    });
  const ownBodyIncluded =
    node.body.trim().length > 0 && !seenBriefs.has(node.body.trim());

  const characters = effective.profiles.map((profile) => {
    const profileMeta = parseMeta(profile.node.meta);
    return {
      nodeId: profile.node.id,
      title: characterName(profile.node),
      body: profile.node.body,
      outfit: profileMeta.outfit,
      prohibitions: profileMeta.prohibitions,
      hungRefs: [
        ...profile.refs.map((r) => ({
          nodeId: r.node.id,
          title: r.node.title || "参考图",
          role: refRole(r),
          edgeLabel: r.edge.label,
          hasImage: hasImageFile(r.node),
          blobKey: r.node.blobKey,
          missing: false,
        })),
        ...profile.missing.map((m) => ({
          nodeId: m.nodeId,
          title: m.title,
          role: m.role,
          edgeLabel: m.edgeLabel,
          hasImage: !!m.blobKey && !!m.contentType?.startsWith("image/"),
          blobKey: m.blobKey,
          missing: true,
        })),
      ],
    };
  });

  let promptCounter = 0;
  const references: GenerationParamsStored["references"] = effective.refs.map(
    (r, i) => {
      const role = refRole(r);
      const directRef = refs.find(
        (d) =>
          d.node.id === r.node.id &&
          (d.node.kind === "reference" || d.node.kind === "image"),
      );
      const characterLinks = effective.profiles.flatMap((profile) =>
        profile.refs
          .filter((h) => h.node.id === r.node.id)
          .map((h) => ({
            characterId: profile.node.id,
            characterTitle: characterName(profile.node),
            edgeLabel: h.edge.label,
          })),
      );
      const sendIndex = sentIndexById.get(r.node.id) ?? null;
      const promptIndex =
        input.promptRefMode === "none"
          ? null
          : input.promptRefMode === "all"
            ? r.source === "direct" || hasImageFile(r.node)
              ? ++promptCounter
              : null
            : hasImageFile(r.node)
              ? ++promptCounter
              : null;
      const isFrame = r.source === "direct" && isFirstFrameRef(r);
      const refMeta = parseMeta(r.node.meta);
      return {
        nodeId: r.node.id,
        linkedIndex: i + 1,
        sendIndex,
        promptIndex,
        title: r.node.title || "参考图",
        role,
        edgeLabel: r.edge.label,
        source:
          r.source === "character"
            ? ("character" as const)
            : isFrame
              ? ("frame" as const)
              : ("direct" as const),
        sourceLabel:
          r.source === "character" && r.character
            ? `人物档案「${characterName(r.character)}」`
            : isFrame
              ? role === "尾帧"
                ? "尾帧（首帧承接）"
                : "首帧"
              : "直连",
        characterId:
          r.source === "character" && r.character ? r.character.id : null,
        characterTitle:
          r.source === "character" && r.character
            ? characterName(r.character)
            : null,
        alsoSources: r.alsoSources,
        sent: sendIndex != null,
        hasImage: hasImageFile(r.node),
        hasFile: !!r.node.blobKey,
        notSentReason:
          sendIndex != null
            ? null
            : input.method === "text"
              ? "文生图不发送"
              : !r.node.blobKey
                ? "还没图，未发送"
                : !hasImageFile(r.node)
                  ? "不是图片文件，未发送"
                  : "未发送",
        frameOf: refMeta.frameOf ?? null,
        frameVersionNumber: refMeta.frameVersionNumber ?? null,
        directLinked: !!directRef,
        directEdgeLabel: directRef?.edge.label ?? "",
        characterLinks,
        blobKey: r.node.blobKey,
        contentType: r.node.contentType,
      };
    },
  );
  // Profile pictures already deleted at generation time were skipped by
  // the send; they still belong in the record, named with title/role.
  const missingById = new Map<number, GenerationParamsStored["references"][number]>();
  for (const m of effective.missing) {
    const kept = missingById.get(m.nodeId);
    if (kept) {
      kept.characterLinks.push({
        characterId: m.character.id,
        characterTitle: characterName(m.character),
        edgeLabel: m.edgeLabel,
      });
      const label = `档案「${characterName(m.character)}」`;
      if (!kept.alsoSources.includes(label)) kept.alsoSources.push(label);
      continue;
    }
    missingById.set(m.nodeId, {
      nodeId: m.nodeId,
      linkedIndex: null,
      sendIndex: null,
      promptIndex: null,
      title: m.title,
      role: m.role,
      edgeLabel: m.edgeLabel,
      source: "character",
      sourceLabel: `人物档案「${characterName(m.character)}」`,
      characterId: m.character.id,
      characterTitle: characterName(m.character),
      alsoSources: [],
      sent: false,
      hasImage: !!m.blobKey && !!m.contentType?.startsWith("image/"),
      hasFile: !!m.blobKey,
      notSentReason: "原图已删除，生成时已跳过",
      frameOf: null,
      frameVersionNumber: null,
      directLinked: false,
      directEdgeLabel: "",
      characterLinks: [
        {
          characterId: m.character.id,
          characterTitle: characterName(m.character),
          edgeLabel: m.edgeLabel,
        },
      ],
      blobKey: m.blobKey,
      contentType: m.contentType,
    });
  }
  references.push(...missingById.values());

  const prevSegment = node.kind === "video" ? prevSegmentRef(refs) : undefined;
  const seamMode =
    node.kind === "video" && prevSegment
      ? (input.seam ??
        seamModeOf(node, [...refs, ...effective.refs]) ??
        "shot-cut")
      : null;

  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    sourceNodeId: node.id,
    sourceCanvasId: node.canvasId,
    sourceKind: node.kind,
    sourceTitle: node.title,
    sourceBody: node.body,
    sourceMeta: {
      orientation: meta.orientation,
      durationSec: meta.durationSec,
      dialogue: meta.dialogue,
      sound: meta.sound,
      negative: meta.negative,
      openingState: meta.openingState,
      endingState: meta.endingState,
      splitScope: meta.splitScope,
      cutType: meta.cutType,
      cutLabel: meta.cutLabel,
      cutReason: meta.cutReason,
      cutDetail: meta.cutDetail,
      cutSource: meta.cutSource,
      internalCuts: meta.internalCuts,
      noCutIntervals: meta.noCutIntervals,
      seamMode: meta.seamMode,
      seamSource: meta.seamSource,
      seamReason: meta.seamReason,
      imageModelPresetId: meta.imageModelPresetId,
      oneTake: meta.oneTake,
    },
    method: input.method,
    prompt: input.prompt,
    model: input.model,
    orientation:
      node.kind === "image"
        ? (meta.orientation ?? "landscape")
        : (meta.orientation ?? null),
    durationSec:
      node.kind === "video"
        ? Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC)
        : null,
    seam:
      prevSegment && seamMode
        ? {
            mode: seamMode,
            label: seamLabelForMeta(meta, seamMode),
            prevNodeId: prevSegment.node.id,
            prevTitle: prevSegment.node.title || "上一段",
            edgeLabel: prevSegment.edge.label || "接上一段",
            source: meta.seamSource,
            reason: meta.seamReason,
          }
        : null,
    ownBodyIncluded,
    promptSources,
    characters,
    references,
    resultIndex: 1,
    imageCount: 1,
  };
}

/**
 * Add live status to stored snapshots for version history: what has
 * been deleted or changed since generation, so the record never
 * presents today's canvas as what was sent then.
 */
async function enrichGenerationParams(
  ctx: Ctx,
  list: (GenerationParamsStored | null)[],
): Promise<(GenerationParamsOut | null)[]> {
  const db = ctx.db<typeof schema>();
  const nodeIds = new Set<number>();
  const presetIds = new Set<number>();
  for (const params of list) {
    if (!params) continue;
    for (const p of params.promptSources) nodeIds.add(p.nodeId);
    for (const c of params.characters) nodeIds.add(c.nodeId);
    for (const r of params.references) nodeIds.add(r.nodeId);
    if (params.seam) nodeIds.add(params.seam.prevNodeId);
    if (params.model.presetId != null) presetIds.add(params.model.presetId);
  }
  const nodeRows =
    nodeIds.size > 0
      ? await db
          .select()
          .from(schema.nodes)
          .where(inArray(schema.nodes.id, [...nodeIds]))
      : [];
  const nodeById = new Map(nodeRows.map((n) => [n.id, n]));
  const presetRows =
    presetIds.size > 0
      ? await db
          .select()
          .from(schema.imageModelPresets)
          .where(inArray(schema.imageModelPresets.id, [...presetIds]))
      : [];
  const presetById = new Map(presetRows.map((p) => [p.id, p]));

  return list.map((params) => {
    if (!params) return null;
    const liveNode = (id: number): NodeRow | null => {
      const row = nodeById.get(id);
      return row && !row.deletedAt && row.canvasId === params.sourceCanvasId
        ? row
        : null;
    };
    const preset =
      params.model.presetId != null
        ? presetById.get(params.model.presetId)
        : undefined;
    const livePreset =
      preset && !preset.deletedAt && preset.kind === "image" ? preset : null;
    const prevLive = params.seam ? liveNode(params.seam.prevNodeId) : null;
    return {
      capturedAt: params.capturedAt,
      sourceKind: params.sourceKind,
      sourceTitle: params.sourceTitle,
      method: params.method,
      prompt: params.prompt,
      model: {
        ...params.model,
        presetExists: params.model.kind === "builtin" ? true : !!livePreset,
        presetDeleted: params.model.kind === "preset" && !livePreset,
        presetChanged:
          !!livePreset &&
          (livePreset.name !== (params.model.presetName ?? "") ||
            livePreset.model.trim() !== (params.model.presetModel ?? "")),
      },
      orientation: params.orientation,
      durationSec: params.durationSec,
      internalCuts: params.sourceMeta.internalCuts ?? [],
      noCutIntervals: params.sourceMeta.noCutIntervals ?? [],
      seam: params.seam
        ? {
            mode: params.seam.mode,
            label: params.seam.label,
            prevNodeId: params.seam.prevNodeId,
            prevTitle: params.seam.prevTitle,
            prevExists: !!prevLive,
            prevDeleted: !prevLive,
            source: params.seam.source ?? null,
            reason: params.seam.reason ?? null,
          }
        : null,
      ownBodyIncluded: params.ownBodyIncluded,
      promptSources: params.promptSources.map((p) => {
        const live = liveNode(p.nodeId);
        const liveMeta = live ? parseMeta(live.meta) : null;
        return {
          nodeId: p.nodeId,
          title: p.title,
          included: p.included,
          note: p.note,
          exists: !!live,
          deleted: !live,
          changed:
            !!live &&
            (live.body !== p.body ||
              (liveMeta?.dialogue ?? undefined) !== p.dialogue ||
              (liveMeta?.sound ?? undefined) !== p.sound ||
              (liveMeta?.negative ?? undefined) !== p.negative),
        };
      }),
      characters: params.characters.map((c) => {
        const live = liveNode(c.nodeId);
        const liveMeta = live ? parseMeta(live.meta) : null;
        return {
          nodeId: c.nodeId,
          title: c.title,
          refCount: c.hungRefs.filter((r) => !r.missing).length,
          missingCount: c.hungRefs.filter((r) => r.missing).length,
          exists: !!live,
          deleted: !live,
          changed:
            !!live &&
            (live.body !== c.body ||
              (liveMeta?.outfit ?? undefined) !== c.outfit ||
              (liveMeta?.prohibitions ?? undefined) !== c.prohibitions),
        };
      }),
      references: params.references.map((r) => {
        const live = liveNode(r.nodeId);
        const liveRole = live ? parseMeta(live.meta).role : undefined;
        return {
          nodeId: r.nodeId,
          linkedIndex: r.linkedIndex,
          sendIndex: r.sendIndex,
          promptIndex: r.promptIndex,
          title: r.title,
          role: r.role,
          source: r.source,
          sourceLabel: r.sourceLabel,
          alsoSources: r.alsoSources,
          sent: r.sent,
          hasImage: r.hasImage,
          hasFile: r.hasFile,
          notSentReason: r.notSentReason,
          frameVersionNumber: r.frameVersionNumber,
          exists: !!live,
          deleted: !live,
          imageChanged: !!live && live.blobKey !== r.blobKey,
          roleChanged: !!live && liveRole != null && liveRole !== r.role,
          currentTitle: live ? live.title || "参考图" : null,
        };
      }),
      resultIndex: params.resultIndex,
      imageCount: params.imageCount,
    };
  });
}

/**
 * 按此参数新建节点： recreate a same-kind node beside the source from
 * one version's parameter snapshot — body/meta/model/orientation/
 * duration restored, still-existing prompt sources, 人物档案， direct
 * references and the previous segment reconnected in the recorded
 * order and roles, so the next generation assembles the same way.
 * Deleted pieces are skipped and reported (a deleted prompt source is
 * the one exception: its snapshot text is restored as a copy, since
 * the words are the parameter); pieces changed since generation are
 * reconnected as they are now and named as changed. The new node is a
 * draft with no result and never auto-generates — the user tweaks
 * first, then clicks generate.
 */
async function createNodeFromGenerationParams(
  ctx: Ctx,
  source: NodeRow,
  version: VersionRow,
): Promise<{
  id: number;
  title: string;
  message: string;
  skipped: string[];
  warnings: string[];
  restored: {
    promptSources: number;
    characters: number;
    directReferences: number;
    prevSegment: boolean;
  };
}> {
  const params = parseGenerationParams(version.generationParams);
  if (!params) {
    throw new Error(
      version.method === "upload"
        ? "这一版是上传的，没有生成参数，不能按参数新建节点"
        : version.method === "stitch"
          ? "这一版是拼接导出的，没有生成参数，不能按参数新建节点；要改内容请打开原分段"
          : "这一版没有参数记录（功能上线前生成），不能按参数新建节点",
    );
  }
  const db = ctx.db<typeof schema>();
  const skipped: string[] = [];
  const warnings: string[] = [];
  const liveUsable = async (
    id: number,
    kinds: NodeRow["kind"][],
  ): Promise<NodeRow | null> => {
    const row = await getNodeIncludingDeleted(ctx, id);
    return row &&
      !row.deletedAt &&
      row.canvasId === source.canvasId &&
      kinds.includes(row.kind)
      ? row
      : null;
  };

  // Model selection: a deleted preset is skipped back to built-in and
  // reported, never silently substituted.
  let presetId: number | undefined =
    params.sourceMeta.imageModelPresetId ?? undefined;
  if (params.model.kind === "preset" && params.model.presetId != null) {
    const preset = await getPreset(ctx, params.model.presetId, "image");
    if (!preset) {
      presetId = undefined;
      skipped.push(
        `预设模型「${params.model.presetName ?? "未命名预设"}」已删除，新节点先用自带模型，生成前重新选择预设`,
      );
    } else {
      presetId = preset.id;
      if (
        preset.name !== (params.model.presetName ?? "") ||
        preset.model.trim() !== (params.model.presetModel ?? "")
      ) {
        warnings.push(
          `预设模型「${params.model.presetName ?? "未命名预设"}」的配置已改动（现在是「${preset.name}」· ${preset.model.trim() || "未填模型名"}），新节点按现在的配置生成`,
        );
      }
    }
  }

  // Resolve prompt sources first: copies for deleted ones need spots.
  const promptPlan: {
    source: GenerationParamsStored["promptSources"][number];
    live: NodeRow | null;
    copy: boolean;
  }[] = [];
  for (const p of params.promptSources) {
    const live = await liveUsable(p.nodeId, ["prompt"]);
    if (live) {
      const liveMeta = parseMeta(live.meta);
      if (
        live.body !== p.body ||
        (liveMeta.dialogue ?? undefined) !== p.dialogue ||
        (liveMeta.sound ?? undefined) !== p.sound ||
        (liveMeta.negative ?? undefined) !== p.negative
      ) {
        warnings.push(
          `提示词来源「${p.title}」已改动，已连回现在的版本，生成拼词会与第${version.versionNumber}版快照不同`,
        );
      }
      promptPlan.push({ source: p, live, copy: false });
    } else if (p.included) {
      warnings.push(
        `提示词来源「${p.title}」已删除，已用快照文字新建副本连入`,
      );
      promptPlan.push({ source: p, live: null, copy: true });
    } else {
      skipped.push(
        `提示词来源「${p.title}」已删除（生成时未包含文字），已跳过`,
      );
      promptPlan.push({ source: p, live: null, copy: false });
    }
  }

  const canvasNodes = (
    await db
      .select()
      .from(schema.nodes)
      .where(eq(schema.nodes.canvasId, source.canvasId))
  ).filter((n) => !n.deletedAt);
  const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
  const copyCount = promptPlan.filter((p) => p.copy).length;
  const placements = extraImagePlacements(source, canvasNodes, 1 + copyCount);
  const spot = placements[0] ?? { x: source.x + source.w + 40, y: source.y };
  const title = `${params.sourceTitle.trim() || (params.sourceKind === "video" ? "视频段" : "图片")} · 按第${version.versionNumber}版参数`.slice(
    0,
    200,
  );
  const meta: Meta = {
    orientation: params.sourceMeta.orientation,
    durationSec: params.sourceMeta.durationSec,
    dialogue: params.sourceMeta.dialogue,
    sound: params.sourceMeta.sound,
    negative: params.sourceMeta.negative,
    openingState: params.sourceMeta.openingState,
    endingState: params.sourceMeta.endingState,
    splitScope: params.sourceMeta.splitScope,
    cutType: params.sourceMeta.cutType,
    cutLabel: params.sourceMeta.cutLabel,
    cutReason: params.sourceMeta.cutReason,
    cutDetail: params.sourceMeta.cutDetail,
    cutSource: params.sourceMeta.cutSource,
    internalCuts: params.sourceMeta.internalCuts,
    noCutIntervals: params.sourceMeta.noCutIntervals,
    seamMode: params.sourceMeta.seamMode,
    seamSource: params.sourceMeta.seamSource,
    seamReason: params.sourceMeta.seamReason,
    imageModelPresetId: presetId,
    oneTake: params.sourceMeta.oneTake,
  };

  const createdIds: number[] = [];
  let restoredPrompts = 0;
  let restoredCharacters = 0;
  let restoredDirectRefs = 0;
  let restoredPrev = false;
  try {
    const [inserted] = await db
      .insert(schema.nodes)
      .values({
        canvasId: source.canvasId,
        kind: params.sourceKind,
        title,
        body: params.sourceBody,
        x: spot.x,
        y: spot.y,
        w: source.w,
        h: source.h,
        z: maxZ + 1,
        status: "draft",
        meta: JSON.stringify(meta),
      })
      .returning({ id: schema.nodes.id });
    if (!inserted) throw new Error("按参数新建节点失败");
    createdIds.push(inserted.id);
    const newId = inserted.id;

    // Prompt sources in recorded order.
    let copyIndex = 0;
    for (const plan of promptPlan) {
      if (plan.live) {
        await insertEdge(ctx, plan.live.id, newId, "提示词");
        restoredPrompts += 1;
      } else if (plan.copy) {
        copyIndex += 1;
        const copySpot =
          placements[copyIndex] ??
          { x: spot.x, y: spot.y + source.h + 60 + copyIndex * 320 };
        const [copy] = await db
          .insert(schema.nodes)
          .values({
            canvasId: source.canvasId,
            kind: "prompt",
            title: `${plan.source.title} · 第${version.versionNumber}版参数副本`.slice(
              0,
              200,
            ),
            body: plan.source.body,
            x: copySpot.x,
            y: copySpot.y,
            w: 340,
            h: 260,
            z: maxZ + 1 + copyIndex,
            meta: JSON.stringify({
              dialogue: plan.source.dialogue,
              sound: plan.source.sound,
              negative: plan.source.negative,
            } satisfies Meta),
          })
          .returning({ id: schema.nodes.id });
        if (!copy) throw new Error("恢复提示词来源副本失败");
        createdIds.push(copy.id);
        await insertEdge(ctx, copy.id, newId, "提示词");
        restoredPrompts += 1;
      }
    }

    // 人物档案 in recorded order; their hung pictures arrive through
    // the profile, exactly as at generation time.
    const restoredCharacterIds = new Set<number>();
    for (const character of params.characters) {
      const live = await liveUsable(character.nodeId, ["character"]);
      if (!live) {
        const hungCount = character.hungRefs.filter((r) => !r.missing).length;
        skipped.push(
          `人物档案「${character.title}」已删除，已跳过${hungCount > 0 ? `（它带入的 ${hungCount} 张参考图未连入）` : ""}`,
        );
        continue;
      }
      await insertEdge(ctx, live.id, newId, "人物档案");
      restoredCharacters += 1;
      restoredCharacterIds.add(live.id);
      const liveMeta = parseMeta(live.meta);
      const liveHung = (await incomingRefs(ctx, live.id)).filter(
        (r) => r.node.kind === "reference" || r.node.kind === "image",
      );
      const snapshotHung = character.hungRefs.filter((r) => !r.missing);
      const hungChanged =
        liveHung.length !== snapshotHung.length ||
        liveHung.some((r, i) => {
          const snap = snapshotHung[i];
          return (
            !snap ||
            r.node.id !== snap.nodeId ||
            refRole(r) !== snap.role ||
            r.node.blobKey !== snap.blobKey
          );
        });
      if (
        live.body !== character.body ||
        (liveMeta.outfit ?? undefined) !== character.outfit ||
        (liveMeta.prohibitions ?? undefined) !== character.prohibitions ||
        hungChanged
      ) {
        warnings.push(
          `人物档案「${character.title}」已改动（特征/服装/禁止项或挂着的参考图），已连回现在的档案，生成会用新版档案`,
        );
      }
    }

    // Direct references in recorded effective order, original labels.
    for (const ref of params.references) {
      if (ref.directLinked) {
        const live = await liveUsable(ref.nodeId, ["reference", "image"]);
        if (!live) {
          skipped.push(
            `参考图「${ref.title}」（${ref.role}）已删除，已跳过，未连入`,
          );
          continue;
        }
        await insertEdge(ctx, live.id, newId, ref.directEdgeLabel || ref.role);
        restoredDirectRefs += 1;
        if (live.blobKey !== ref.blobKey) {
          warnings.push(
            `参考图「${ref.title}」的原图已更换，已连回现在的图`,
          );
        }
        const liveRole = parseMeta(live.meta).role;
        if (liveRole != null && liveRole !== ref.role) {
          warnings.push(
            `参考图「${ref.title}」的职责已从「${ref.role}」改成「${liveRole}」，已按现在的职责连回`,
          );
        }
      } else if (
        ref.characterId != null &&
        restoredCharacterIds.has(ref.characterId)
      ) {
        // Profile-only picture whose profile came back but the picture
        // itself is gone: generation will skip it, named here.
        const live = await liveUsable(ref.nodeId, ["reference", "image"]);
        if (!live && ref.linkedIndex != null) {
          skipped.push(
            `人物档案「${ref.characterTitle ?? "人物档案"}」里的参考图「${ref.title}」（${ref.role}）已删除，生成时会跳过这张图`,
          );
        }
      }
    }

    // Previous segment: reconnecting makes the new node a branch
    // beside the original segment, so the seam assembles as recorded.
    if (params.seam) {
      const prev = await liveUsable(params.seam.prevNodeId, ["video"]);
      if (prev && !isStitchedOutputNode(prev)) {
        await insertEdge(ctx, prev.id, newId, params.seam.edgeLabel || "接上一段");
        restoredPrev = true;
        warnings.push(
          `已连回上一段「${params.seam.prevTitle}」作${params.seam.label}承接；新节点与原节点并列成分叉，拼接/整链排队时需要选路径`,
        );
      } else {
        skipped.push(
          `上一段「${params.seam.prevTitle}」已删除，${params.seam.label}的承接连线未还原`,
        );
      }
    }

    await touchCanvas(ctx, source.canvasId);
    ctx.invalidateQueries();
    const restoredParts = [
      ...(restoredDirectRefs > 0 ? [`${restoredDirectRefs} 张直连参考图`] : []),
      ...(restoredCharacters > 0 ? [`${restoredCharacters} 个人物档案`] : []),
      ...(restoredPrompts > 0 ? [`${restoredPrompts} 个提示词来源`] : []),
      ...(restoredPrev ? ["上一段承接"] : []),
    ];
    const message =
      `已按第${version.versionNumber}版参数新建「${title}」，未自动生成` +
      (restoredParts.length > 0 ? `；已连回${restoredParts.join("、")}` : "") +
      "。改完再点生成。" +
      (skipped.length > 0 ? `跳过：${skipped.join("；")}。` : "") +
      (warnings.length > 0 ? `注意：${warnings.join("；")}。` : "");
    return {
      id: newId,
      title,
      message,
      skipped,
      warnings,
      restored: {
        promptSources: restoredPrompts,
        characters: restoredCharacters,
        directReferences: restoredDirectRefs,
        prevSegment: restoredPrev,
      },
    };
  } catch (error) {
    // No half-recreated node: remove anything this call created.
    for (const id of createdIds) {
      await db
        .delete(schema.edges)
        .where(or(eq(schema.edges.fromId, id), eq(schema.edges.toId, id)))
        .catch(() => undefined);
      await db.delete(schema.nodes).where(eq(schema.nodes.id, id)).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Generate one image node through its selected preset. The reference
 * pictures themselves are supplied by the canvas UI (the blob store has
 * no server-side byte read); the server checks they are exactly the
 * linked references, in link order, then makes the external request
 * itself with the stored key. An incomplete or deleted preset is an
 * explicit error — it never falls back to built-in generation.
 *
 * A reply may carry several images (markdown images concatenated in
 * message.content, possibly with text mixed in): the first lands on
 * this node, each extra gets a new image node beside it — same prompt
 * text and preset selection, titled 同次生成第N张 — so none are dropped.
 * Accompanying text is kept in meta.modelResponseText for display and
 * never overwrites the node's prompt.
 */
async function generateWithPreset(
  ctx: Ctx,
  node: NodeRow,
  mode: "text" | "image",
  suppliedRefs: SuppliedReferenceImage[] = [],
): Promise<{
  ok: boolean;
  error: string | null;
  imageCount?: number;
  versionNumber?: number;
  versionCount?: number;
}> {
  const meta = parseMeta(node.meta);
  const presetId = meta.imageModelPresetId;
  if (presetId == null) return { ok: false, error: "这个节点没有选预设模型" };
  const preset = await getPreset(ctx, presetId, "image");
  if (!preset) {
    return {
      ok: false,
      error: "这个节点选的预设模型已被删除，请重新选择「自带模型」或其它预设再生成",
    };
  }
  const missing = missingPresetFields(preset);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `预设「${preset.name || "未命名预设"}」还没填完整（缺${missing.join("、")}），先去「模型配置 · 生图模型」补齐再生成。不会改用自带模型冒充外部结果。`,
    };
  }
  const badEndpoint = endpointError(preset.endpoint);
  if (badEndpoint) {
    return { ok: false, error: `预设「${preset.name}」的${badEndpoint}` };
  }
  const briefError = await generationBriefError(ctx, node);
  if (briefError) return { ok: false, error: briefError };

  const refs = await incomingRefs(ctx, node.id);
  const effective = await effectiveRefs(ctx, node.id, refs);
  const mediaRefs = presetMediaRefs(effective);
  const imageParts: { type: "image_url"; image_url: { url: string } }[] = [];
  if (mode === "image") {
    if (mediaRefs.length === 0) {
      return {
        ok: false,
        error: "还没有带图片的参考图连进来，先把参考图连到这个节点并上传图片，再图生图",
      };
    }
    const expectedIds = mediaRefs.map((r) => r.node.id);
    const suppliedIds = suppliedRefs.map((r) => r.nodeId);
    if (
      expectedIds.length !== suppliedIds.length ||
      expectedIds.some((id, i) => suppliedIds[i] !== id)
    ) {
      return {
        ok: false,
        error: "参考图没有带全（或顺序对不上），请在画布上打开这个节点重新点「图生图」",
      };
    }
    mediaRefs.forEach((r, i) => {
      const supplied = suppliedRefs[i];
      const mimeType =
        supplied?.mimeType?.startsWith("image/")
          ? supplied.mimeType
          : (r.node.contentType ?? "image/png");
      imageParts.push({
        type: "image_url",
        image_url: { url: `data:${mimeType};base64,${supplied?.dataBase64 ?? ""}` },
      });
    });
  }

  const prompt = await presetGenerationPrompt(ctx, node, mode);
  // 生成参数快照 from the exact request text and attachment list, held
  // until the reply's images append their versions (extras each get
  // their own copy naming their place in the reply).
  const generationParams = await buildGenerationParams(ctx, {
    node,
    method: mode,
    prompt,
    model: {
      kind: "preset",
      label: `预设「${preset.name || "未命名预设"}」`,
      presetId: preset.id,
      presetName: preset.name || "未命名预设",
      presetModel: preset.model.trim() || null,
    },
    sentNodeIds: mode === "image" ? mediaRefs.map((r) => r.node.id) : [],
    promptRefMode: mode === "image" ? "with-media" : "none",
    refs,
    effective,
  });

  const endpoint = normalizeEndpoint(preset.endpoint);
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.nodes)
    .set({
      status: "generating",
      meta: JSON.stringify({ ...meta, error: undefined }),
      updatedAt: new Date(),
    })
    .where(eq(schema.nodes.id, node.id));
  ctx.invalidateQueries();

  try {
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${preset.apiKey.trim()}`,
        },
        body: JSON.stringify({
          model: preset.model.trim(),
          messages: [
            {
              role: "user",
              content:
                mode === "text"
                  ? prompt
                  : [{ type: "text", text: prompt }, ...imageParts],
            },
          ],
          stream: false,
        }),
      },
      240_000,
    );
    const rawText = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = sanitizeExternalText(
        responseTextSnippet(parsed, rawText),
        preset.apiKey,
      );
      throw new Error(
        `预设「${preset.name}」接口返回 HTTP ${res.status}${detail ? `：${detail}` : ""}`,
      );
    }
    const candidates = findImageCandidates(parsed, rawText);
    if (candidates.length === 0) {
      const detail = sanitizeExternalText(
        responseTextSnippet(parsed, rawText),
        preset.apiKey,
      );
      throw new Error(
        `预设「${preset.name}」接口返回了内容，但没找到图片（期望 content 里的 markdown 图片、data URI、图片 URL，或 image_url 部分）${detail ? `。接口说：${detail}` : ""}`,
      );
    }
    // Fetch and check every returned image before writing anything, so a
    // broken extra cannot leave a half-written set behind.
    const images: { bytes: Buffer; contentType: string }[] = [];
    for (const [index, candidate] of candidates.entries()) {
      const image = await downloadImageCandidate(candidate, preset, endpoint);
      if (image.bytes.length > 40 * 1024 * 1024) {
        throw new Error(
          candidates.length > 1
            ? `接口返回的第${index + 1}张图片太大了（超过 40MB），没法放进节点`
            : "接口返回的图片太大了（超过 40MB），没法放进节点",
        );
      }
      images.push(image);
    }
    const responseText = sanitizeExternalText(
      accompanyingText(parsed),
      preset.apiKey,
    ).slice(0, 2000);
    const stamp = Date.now();
    const stored: { key: string; contentType: string }[] = [];
    for (const [index, image] of images.entries()) {
      const key = `media/node-${node.id}-${stamp}-${index + 1}.${extForMime(image.contentType)}`;
      await ctx.blobs.put(key, image.bytes, { contentType: image.contentType });
      stored.push({ key, contentType: image.contentType });
    }
    const first = stored[0];
    if (!first) throw new Error("接口返回的图片数据是空的");
    const fresh = await getNode(ctx, node.id);
    // The new picture becomes a new current version; the previous
    // result stays in version history instead of being overwritten.
    const saved = await appendResultVersion(ctx, node.id, {
      blobKey: first.key,
      contentType: first.contentType,
      method: mode,
      modelName: `预设「${preset.name || "未命名预设"}」`,
      metaPatch: { modelResponseText: responseText || undefined },
      generationParams: {
        ...generationParams,
        resultIndex: 1,
        imageCount: stored.length,
      },
    });
    // Extras from the same reply: new image nodes beside this one, in
    // return order, inheriting the prompt text and preset selection.
    // Each extra records its picture as that node's own first version.
    if (stored.length > 1) {
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, node.canvasId))
      ).filter((n) => !n.deletedAt);
      const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
      const placements = extraImagePlacements(fresh, canvasNodes, stored.length - 1);
      const baseTitle = generationParams.sourceTitle.trim() || "新图片";
      for (const [offset, extra] of stored.slice(1).entries()) {
        const spot = placements[offset] ?? {
          x: fresh.x + fresh.w + 40,
          y: fresh.y + offset * (fresh.h + 40),
        };
        const extraTitle = `${baseTitle} · 同次生成第${offset + 2}张`.slice(0, 200);
        const [extraNode] = await db
          .insert(schema.nodes)
          .values({
            canvasId: node.canvasId,
            kind: "image",
            title: extraTitle,
            // The body/meta that actually generated this picture (the
            // snapshot), not edits made while the request was running.
            body: generationParams.sourceBody,
            x: spot.x,
            y: spot.y,
            w: fresh.w,
            h: fresh.h,
            z: maxZ + 1 + offset,
            meta: JSON.stringify({
              ...generationParams.sourceMeta,
              error: undefined,
              modelResponseText: responseText || undefined,
            }),
          })
          .returning({ id: schema.nodes.id });
        if (!extraNode) throw new Error("保存同次生成的图片节点失败");
        await appendResultVersion(ctx, extraNode.id, {
          blobKey: extra.key,
          contentType: extra.contentType,
          method: mode,
          modelName: `预设「${preset.name || "未命名预设"}」`,
          metaPatch: { modelResponseText: responseText || undefined },
          generationParams: {
            ...generationParams,
            sourceNodeId: extraNode.id,
            sourceTitle: extraTitle,
            resultIndex: offset + 2,
            imageCount: stored.length,
          },
        });
      }
    }
    await touchCanvas(ctx, node.canvasId);
    ctx.invalidateQueries();
    return {
      ok: true,
      error: null,
      imageCount: stored.length,
      versionNumber: saved.versionNumber,
      versionCount: saved.versionCount,
    };
  } catch (e) {
    const rawMessage =
      e instanceof Error && e.name === "AbortError"
        ? `预设「${preset.name}」接口超时了（等了 4 分钟还没返回），稍后再试，或检查接口地址`
        : e instanceof Error
          ? e.message
          : "预设模型生成失败";
    const message = sanitizeExternalText(rawMessage, preset.apiKey).slice(0, 800);
    const fresh = await getNode(ctx, node.id).catch(() => node);
    await db
      .update(schema.nodes)
      .set({
        status: "failed",
        meta: JSON.stringify({ ...parseMeta(fresh.meta), error: message }),
        updatedAt: new Date(),
      })
      .where(eq(schema.nodes.id, node.id));
    ctx.invalidateQueries();
    return { ok: false, error: message };
  }
}

// ── 生成前拼词预览 (pre-generation prompt preview) ────────────────────────
//
// Read-only assembly of exactly what generation would send right now,
// per mode: image nodes get 文生图 and 图生图 previews, video segments
// the single video preview. Every prompt text and reference list comes
// from the same functions generation itself uses — builtInTextPrompt
// （自带文生图）, presetGenerationPrompt + presetMediaRefs （预设文生图/
// 图生图）, backgroundGenerationPayload （自带图生图/视频） — so the
// preview cannot drift from the real payload; there is no second
// preview-only assembly. Warnings reuse the generation guards
// (generationBriefError's cases, queueOverlongReason,
// declaresFirstFrameLock, missingPresetFields) so a silent failure —
// reversed prompt link, reference without a picture, 文生图 ignoring
// references, declared first-frame lock with no tail frame — is named
// before generating instead of after. An optional unsaved panel draft
// (title/body/meta) is composed as-is without writing it, so typing in
// the panel refreshes the preview before autosave lands. Generating
// itself is unchanged and never gated on this preview.

const previewWarningOut = z.object({
  code: z.string(),
  message: z.string(),
});

const previewReferenceOut = z.object({
  nodeId: z.number(),
  /** 1-based position among linked reference/image nodes （连入顺序）. */
  linkedIndex: z.number(),
  /** 图N in send order for this mode; null when not sent. */
  sendIndex: z.number().nullable(),
  title: z.string(),
  role: z.string(),
  mediaUrl: z.string().nullable(),
  hasImage: z.boolean(),
  /** Any file at all (distinguishes 还没图 from a non-image file). */
  hasFile: z.boolean(),
  sent: z.boolean(),
  notSentReason: z.string().nullable(),
  /** Where the picture comes from: 直连 or 档案「name」. */
  sourceLabel: z.string(),
  /** Other places the same picture is also linked from (sent once). */
  alsoSources: z.array(z.string()),
});

const previewModeOut = z.object({
  mode: z.enum(["text", "image", "video"]),
  label: z.string(),
  /** The exact prompt text this mode sends. */
  promptText: z.string(),
  /** True when promptText is also what 复制完整提示词 copies. */
  copyPromptMatches: z.boolean(),
  references: z.array(previewReferenceOut),
  sentCount: z.number(),
  warnings: z.array(previewWarningOut),
});

const generationPreviewOut = z.object({
  nodeId: z.number(),
  kind: z.enum(["image", "video"]),
  title: z.string(),
  status: statusSchema,
  model: z.object({
    kind: z.enum(["builtin", "preset"]),
    label: z.string(),
    presetName: z.string().nullable(),
    presetModel: z.string().nullable(),
    complete: z.boolean(),
    missingFields: z.array(z.string()),
  }),
  seam: z.enum(["one-take", "first-frame", "shot-cut"]).nullable(),
  /** 入接缝标签/来源/理由（逐接缝承接；首段为 null）. */
  seamLabel: z.string().nullable(),
  seamSource: cutSourceSchema.nullable(),
  seamReason: z.string().nullable(),
  /** 出接缝（下一段的入接缝）标签；没有下一段为 null. */
  outgoingSeam: z.enum(["one-take", "first-frame", "shot-cut"]).nullable(),
  outgoingSeamLabel: z.string().nullable(),
  nextSegmentTitle: z.string().nullable(),
  /** 智能切镜类型（仅智能切镜接缝；旧节点按普通镜头切换）. */
  cut: z
    .object({
      type: cutTypeSchema,
      label: z.string(),
      reason: z.string(),
      detail: z.string(),
      source: cutSourceSchema,
      recorded: z.boolean(),
    })
    .nullable(),
  prevSegmentTitle: z.string().nullable(),
  /** 段内切镜清单 (saved list; empty + recorded=false for old nodes). */
  internalCuts: z.array(internalCutSchema),
  internalCutsRecorded: z.boolean(),
  /** 段内无切镜区间 (saved list; empty + recorded=false for old nodes). */
  noCutIntervals: z.array(noCutIntervalSchema),
  noCutIntervalsRecorded: z.boolean(),
  durationSec: z.number().nullable(),
  orientation: z.enum(["square", "landscape", "portrait"]).nullable(),
  linkedPrompts: z.array(
    z.object({
      nodeId: z.number(),
      title: z.string(),
      hasText: z.boolean(),
      included: z.boolean(),
      note: z.string(),
    }),
  ),
  ownBody: z.object({ hasText: z.boolean(), included: z.boolean() }),
  /** 人物档案 linked into this node, in link order. */
  characters: z.array(
    z.object({
      nodeId: z.number(),
      title: z.string(),
      hasText: z.boolean(),
      refCount: z.number(),
      missingCount: z.number(),
    }),
  ),
  reversedPrompts: z.array(
    z.object({ nodeId: z.number(), title: z.string(), hasText: z.boolean() }),
  ),
  modes: z.array(previewModeOut),
  assembledAt: z.string(),
});

type GenerationPreview = z.infer<typeof generationPreviewOut>;
type PreviewWarning = z.infer<typeof previewWarningOut>;

async function buildGenerationPreview(
  ctx: Ctx,
  node: NodeRow,
  draft?: { title: string; body: string; meta: Meta },
): Promise<GenerationPreview> {
  if (node.kind !== "image" && node.kind !== "video") {
    throw new Error("只有图片节点和视频段有生成前预览");
  }
  if (isStitchedOutputNode(node)) {
    throw new Error("拼接成片是拼接导出的结果，不能直接生成，没有生成前预览；要改内容请打开原分段");
  }
  // Compose the unsaved panel draft as-is (never written here) so the
  // preview follows typing/model/duration edits before autosave.
  const effective: NodeRow = draft
    ? { ...node, title: draft.title, body: draft.body, meta: JSON.stringify(draft.meta) }
    : node;
  const meta = parseMeta(effective.meta);
  const refs = await incomingRefs(ctx, effective.id);
  const effRefs = await effectiveRefs(ctx, effective.id, refs);
  const mediaLinked = effRefs.refs;
  const linkedPromptNodes = refs.filter((r) => r.node.kind === "prompt");
  const reversed = await outgoingPromptNodes(ctx, effective.id);
  const seam =
    effective.kind === "video"
      ? seamModeOf(effective, [...refs, ...effRefs.refs])
      : null;
  const prevSegment = prevSegmentRef(refs)?.node ?? null;

  // Which briefs composePrompt actually includes: linked prompt nodes
  // with text, identical briefs only once, then the node's own body
  // unless it repeats a linked brief.
  const seenBriefs = new Set<string>();
  const linkedPrompts = linkedPromptNodes.map((r) => {
    const brief = r.node.body.trim();
    const hasText = brief.length > 0;
    const included = hasText && !seenBriefs.has(brief);
    if (included) seenBriefs.add(brief);
    return {
      nodeId: r.node.id,
      title: r.node.title || "提示词",
      hasText,
      included,
      note: !hasText
        ? "里面没有文字，未包含"
        : included
          ? "全文已包含在拼词里"
          : "与前面提示词内容相同，未重复包含",
    };
  });
  const ownBody = {
    hasText: effective.body.trim().length > 0,
    included:
      effective.body.trim().length > 0 && !seenBriefs.has(effective.body.trim()),
  };

  // Model: video always built-in; image follows its preset selection.
  const presetId = effective.kind === "image" ? (meta.imageModelPresetId ?? null) : null;
  const preset = presetId != null ? await getPreset(ctx, presetId, "image") : null;
  const presetMissingFields = preset ? missingPresetFields(preset) : [];
  const presetBadEndpoint = preset ? endpointError(preset.endpoint) : null;
  const model: GenerationPreview["model"] =
    presetId == null
      ? {
          kind: "builtin",
          label: "自带模型",
          presetName: null,
          presetModel: null,
          complete: true,
          missingFields: [],
        }
      : preset == null
        ? {
            kind: "preset",
            label: "已删除的预设（请重新选择）",
            presetName: null,
            presetModel: null,
            complete: false,
            missingFields: ["预设已被删除"],
          }
        : {
            kind: "preset",
            label: `预设「${preset.name || "未命名预设"}」`,
            presetName: preset.name || "未命名预设",
            presetModel: preset.model.trim() || null,
            complete: presetMissingFields.length === 0 && !presetBadEndpoint,
            missingFields: presetMissingFields,
          };

  // ── Warnings shared by every mode of this node ──
  const commonWarnings: PreviewWarning[] = [];
  const reversedWithText = reversed.filter((n) => n.body.trim());
  if (reversedWithText.length > 0) {
    const names = reversedWithText.map((n) => `「${n.title || "提示词"}」`).join("、");
    commonWarnings.push({
      code: "reversed-prompt-link",
      message: `连线方向反了：现在是${effective.kind === "video" ? "视频段" : "图片节点"}连到提示词节点${names}，提示词全文不会被带入拼词。删掉这条线，改成从提示词节点连到这个${effective.kind === "video" ? "视频段" : "图片节点"}（提示词 → ${effective.kind === "video" ? "视频段" : "图片节点"}）。`,
    });
  }
  const hasBrief =
    ownBody.hasText ||
    linkedPrompts.some((p) => p.hasText) ||
    effRefs.profiles.some((p) => hasCharacterText(p.node));
  // 人物档案 problems: named in every mode, never silent. A deleted or
  // picture-less hung reference is skipped at generation; the rest of
  // the profile still injects.
  for (const profile of effRefs.profiles) {
    if (!hasCharacterText(profile.node) && profile.refs.length === 0) {
      commonWarnings.push({
        code: "character-empty",
        message: `人物档案「${characterName(profile.node)}」是空的：没写特征/固定服装/禁止项，也没挂参考图，生成时不注入任何内容。去档案里补好，或断开档案连线。`,
      });
    }
    for (const m of profile.missing) {
      commonWarnings.push({
        code: "character-ref-deleted",
        message: `人物档案「${characterName(profile.node)}」里的参考图「${m.title}」（${m.role}）已被删除，生成时会跳过这张图、其余档案内容照常注入。恢复这张参考图，或去档案里移除它。`,
      });
    }
    for (const r of profile.refs) {
      if (hasImageFile(r.node)) continue;
      commonWarnings.push({
        code: "character-ref-no-image",
        message: r.node.blobKey
          ? `人物档案「${characterName(profile.node)}」里的参考图「${r.node.title || "参考图"}」（${refRole(r)}）带的是非图片文件，生成时会跳过这张图、其余档案内容照常注入。换成图片文件再生成。`
          : `人物档案「${characterName(profile.node)}」里的参考图「${r.node.title || "参考图"}」（${refRole(r)}）还没图，生成时会跳过这张图、其余档案内容照常注入。先给它上传图片，档案才完整。`,
      });
    }
  }
  if (!hasBrief) {
    const emptyLinked = linkedPrompts.filter((p) => !p.hasText);
    commonWarnings.push({
      code: "empty-brief",
      message:
        reversedWithText.length > 0
          ? "提示词为空：本节点框和连入的提示词都没有文字，反向连的提示词也不会带入，现在点生成会被拦下。先改正连线方向，或直接在本节点框里写。"
          : emptyLinked.length > 0
            ? `提示词为空：连入的提示词节点${emptyLinked.map((p) => `「${p.title}」`).join("、")}里还没有文字，本节点框也是空的，现在点生成会被拦下。`
            : "提示词为空：本节点框里没写，也没有连入有内容的提示词节点，现在点生成会被拦下。",
    });
  } else {
    for (const p of linkedPrompts.filter((p) => !p.hasText)) {
      commonWarnings.push({
        code: "empty-linked-prompt",
        message: `连入的提示词节点「${p.title}」里没有文字，未包含在拼词里；生成只按其余文字。`,
      });
    }
  }
  if (presetId != null && preset == null) {
    commonWarnings.push({
      code: "preset-deleted",
      message:
        "这个节点选的预设模型已被删除，现在点生成会被拦下，也不会改用自带模型。请重新选择「自带模型」或其它预设。",
    });
  } else if (preset && presetMissingFields.length > 0) {
    commonWarnings.push({
      code: "preset-incomplete",
      message: `预设「${preset.name || "未命名预设"}」配置不完整（缺${presetMissingFields.join("、")}），补齐前不能用它生成，也不会改用自带模型冒充。`,
    });
  } else if (preset && presetBadEndpoint) {
    commonWarnings.push({
      code: "preset-bad-endpoint",
      message: `预设「${preset.name || "未命名预设"}」的${presetBadEndpoint}，现在点生成会被拦下。`,
    });
  }
  if (effective.kind === "video") {
    const overlong = queueOverlongReason(
      effective,
      linkedPromptNodes.map((r) => r.node),
      "preview",
    );
    if (overlong) commonWarnings.push({ code: "over-30s", message: overlong });
    // 一镜到底 tail-frame state: waiting for the previous segment,
    // waiting for its frame to be linked, or a stale frame from an
    // older version. Generation itself resolves the first two (auto
    // extract) and refreshes the third; the preview names them so the
    // prompt below — which already speaks of 图1 as the tail frame —
    // is never mistaken for what would send right this second.
    if (seam === "one-take" && prevSegment) {
      const state = await tailFrameState(ctx, effective, refs);
      if (state?.stale) {
        commonWarnings.push({
          code: "one-take-tail-stale",
          message: `尾帧与上一段当前版不一致：图1尾帧取自上一段「${prevSegment.title || "上一段"}」第${state.tailVersionNumber}版，上一段当前是第${state.prevVersionNumber}版。点生成会先按当前版重新取尾帧再生成；也可以在面板一镜到底区一键按当前版重新取。已生成的本段结果不会被改动。`,
        });
      } else if (state?.waiting) {
        commonWarnings.push({
          code: "one-take-waiting-tail",
          message: state.prevHasResult
            ? `等待上一段尾帧：上一段「${prevSegment.title || "上一段"}」已有结果，但尾帧还没连到本段。点「取上一段尾帧并生成」会自动取它当前版的尾帧连作图1再生成；整链排队时也会自动承接。`
            : `等待上一段：上一段「${prevSegment.title || "上一段"}」还没有生成结果，一镜到底要等它生成完、自动取尾帧作本段首帧；现在点生成会被拦下，不会按智能切镜偷偷生成。先生成上一段，或整链排队生成。`,
        });
      }
    }
    // Declared first-frame lock with no tail-frame picture to lock to.
    const frameRefs = mediaLinked.filter(isFirstFrameRef);
    const frameWithImage = frameRefs.some(
      (r) => !!r.node.blobKey && !!r.node.contentType?.startsWith("image/"),
    );
    if (
      seam !== "one-take" &&
      !frameWithImage &&
      (seam === "first-frame" || declaresFirstFrameLock(meta, effective.body))
    ) {
      let message: string;
      if (frameRefs.length > 0) {
        const names = frameRefs.map((r) => `「${r.node.title || "首帧"}」`).join("、");
        message = `首帧锁定却没尾帧图：首帧参考图${names}还没有图，这一段开头没有帧可锁。先去上一段取尾帧（或给这张参考图上传图片）再生成。`;
      } else {
        // A tail frame of the previous segment that exists but was
        // never linked into this segment.
        let unlinkedTail: NodeRow | undefined;
        if (prevSegment) {
          const db = ctx.db<typeof schema>();
          const canvasNodes = await db
            .select()
            .from(schema.nodes)
            .where(eq(schema.nodes.canvasId, effective.canvasId));
          unlinkedTail = canvasNodes
            .filter((n) => {
              const m = parseMeta(n.meta);
              return (
                !n.deletedAt &&
                m.frameOf === prevSegment.id &&
                m.role === "尾帧" &&
                !frameRefs.some((r) => r.node.id === n.id)
              );
            })
            .at(-1);
        }
        message = unlinkedTail
          ? `首帧锁定却没尾帧图：这一段写明首帧锁定，上一段的尾帧「${unlinkedTail.title || "尾帧"}」已经取好但还没连到本段。先把尾帧连过来作首帧再生成。`
          : `首帧锁定却没尾帧图：这一段写明首帧锁定，但还没有上一段的尾帧参考图。先去上一段${prevSegment ? `「${prevSegment.title || "上一段"}」` : ""}取尾帧并连到本段作首帧，或把这个接缝改成智能切镜。`;
      }
      commonWarnings.push({ code: "first-frame-without-tail", message });
    }
  }

  // 提示词体检： local-rule contradiction warnings in the same warning
  // area, quoting both snippets. Read-only like the rest of the preview
  // (the unsaved draft is judged as-is, so fixing the text clears the
  // warning on the next refresh); never blocks generation.
  // Outgoing segment for the last-internal-cut vs seam配合 check.
  let nextSegment: NodeRow | null = null;
  if (effective.kind === "video") {
    const db = ctx.db<typeof schema>();
    const outgoing = await db
      .select()
      .from(schema.edges)
      .where(and(eq(schema.edges.fromId, effective.id), isNull(schema.edges.deletedAt)));
    for (const edge of outgoing) {
      if (edge.label !== "接上一段") continue;
      const target = await getNodeIncludingDeleted(ctx, edge.toId);
      if (target && !target.deletedAt && target.kind === "video") {
        nextSegment = target;
        break;
      }
    }
  }
  commonWarnings.push(
    ...promptHealthWarnings({
      node: effective,
      linkedPrompts: linkedPromptNodes.map((r) => r.node),
      effective: effRefs,
      seam,
      prevSegment,
      nextSegment,
      overlongReported: commonWarnings.some((w) => w.code === "over-30s"),
    }),
  );

  // Base reference rows in effective order （首帧 → 人物档案 → 直连）;
  // each mode marks sent/not-sent. composeIndex is the 图N the built-in
  // composed prompt gives this picture (direct references keep a lock
  // line even without a picture; profile pictures without an image
  // file are skipped there), so numbering drift is judged against the
  // prompt the model actually reads.
  let composeCounter = 0;
  const baseRefs = await Promise.all(
    mediaLinked.map(async (r, i) => ({
      nodeId: r.node.id,
      linkedIndex: i + 1,
      composeIndex:
        r.source === "direct" || hasImageFile(r.node)
          ? ++composeCounter
          : null,
      title: r.node.title || "参考图",
      role: refRole(r),
      mediaUrl:
        r.node.blobKey && r.node.contentType?.startsWith("image/")
          ? await ctx.blobs.getUrl(r.node.blobKey)
          : null,
      hasImage: hasImageFile(r.node),
      hasFile: !!r.node.blobKey,
      isFrameRef: isFirstFrameRef(r),
      source: r.source,
      sourceLabel:
        r.source === "character" && r.character
          ? `档案「${characterName(r.character)}」`
          : "直连",
      alsoSources: r.alsoSources,
    })),
  );
  const referencesFor = (
    sentIdsInOrder: number[],
    notSentReason: (ref: (typeof baseRefs)[number]) => string,
  ): GenerationPreview["modes"][number]["references"] => {
    const sendIndexById = new Map(sentIdsInOrder.map((id, i) => [id, i + 1]));
    return baseRefs.map((ref) => {
      const sendIndex = sendIndexById.get(ref.nodeId) ?? null;
      return {
        nodeId: ref.nodeId,
        linkedIndex: ref.linkedIndex,
        sendIndex,
        title: ref.title,
        role: ref.role,
        mediaUrl: ref.mediaUrl,
        hasImage: ref.hasImage,
        hasFile: ref.hasFile,
        sent: sendIndex != null,
        notSentReason: sendIndex != null ? null : notSentReason(ref),
        sourceLabel: ref.sourceLabel,
        alsoSources: ref.alsoSources,
      };
    });
  };
  // Warnings for references a sending mode cannot carry. In video mode
  // a missing first/tail frame is already named by the first-frame
  // warning above, so it is not repeated here.
  const missingRefWarnings = (
    mode: "image" | "video",
    sentIds: Set<number>,
  ): PreviewWarning[] => {
    const warnings: PreviewWarning[] = [];
    for (const ref of baseRefs) {
      if (sentIds.has(ref.nodeId)) continue;
      // Profile pictures are already named by the character warnings.
      if (ref.source === "character") continue;
      if (mode === "video" && ref.isFrameRef) continue;
      if (!ref.hasFile) {
        warnings.push({
          code: "reference-without-image",
          message:
            model.kind === "preset"
              ? `参考图「${ref.title}」（${ref.role}）还没图，不会发送，提示词里的图号已按实际发送的图重新编号。先给它上传图片，或删掉这条连线。`
              : `参考图「${ref.title}」（${ref.role}）还没图，图片不会发送，但提示词里仍有它的锁定行。先给它上传图片，或删掉这条连线。`,
        });
      } else if (!ref.hasImage) {
        warnings.push({
          code: "reference-not-image",
          message: `参考图「${ref.title}」（${ref.role}）带的是非图片文件，不会发送。换成图片文件再生成。`,
        });
      }
    }
    return warnings;
  };
  // Built-in sending modes keep a lock line for a direct reference
  // without a picture but hand over only pictures that exist; a missing
  // picture in between makes the prompt's 图N and the send order
  // disagree. (Profile pictures without an image are skipped in both,
  // so they never cause this.)
  const numberingWarning = (
    references: GenerationPreview["modes"][number]["references"],
  ): PreviewWarning[] => {
    const composeIndexById = new Map(baseRefs.map((r) => [r.nodeId, r.composeIndex]));
    return references.some(
      (r) => r.sent && r.sendIndex !== composeIndexById.get(r.nodeId),
    )
      ? [
          {
            code: "reference-numbering-mismatch",
            message:
              "有直连参考图没图：提示词锁定行里的图号和实际发送顺序对不上，模型可能把职责认错。先补齐没图的参考图，或删掉它的连线再生成。",
          },
        ]
      : [];
  };

  const copyPromptText = await composePrompt(ctx, effective);
  const modes: GenerationPreview["modes"] = [];

  if (effective.kind === "image") {
    const isPreset = model.kind === "preset";
    // 文生图： text only, no reference picture is ever sent.
    const textPrompt = isPreset
      ? await presetGenerationPrompt(ctx, effective, "text")
      : await builtInTextPrompt(ctx, effective);
    const textWarnings = [...commonWarnings];
    if (baseRefs.length > 0) {
      const profileNote =
        effRefs.profiles.length > 0
          ? `其中含人物档案${effRefs.profiles.map((p) => `「${characterName(p.node)}」`).join("、")}的参考图；档案的特征/服装/禁止项文字仍会带入拼词，但定妆照等图片不发送，锁脸效果会打折。`
          : "";
      textWarnings.push({
        code: "text-ignores-references",
        message: isPreset
          ? `文生图不发送已连的 ${baseRefs.length} 张参考图（${baseRefs.map((r) => `图${r.linkedIndex}「${r.title}」${r.role}·${r.sourceLabel}`).join("、")}），锁定职责不会生效，脸/服装/背景可能变。${profileNote}要带参考图改用图生图。`
          : `文生图不发送已连的 ${baseRefs.length} 张参考图（${baseRefs.map((r) => `图${r.linkedIndex}「${r.title}」${r.role}·${r.sourceLabel}`).join("、")}），锁定职责不会生效，脸/服装/背景可能变；提示词全文里仍保留图号锁定行，但模型看不到这些图。${profileNote}要带参考图改用图生图。`,
      });
    }
    modes.push({
      mode: "text",
      label: "文生图（只按文字）",
      promptText: textPrompt,
      copyPromptMatches: textPrompt === copyPromptText,
      references: referencesFor([], () => "文生图不发送"),
      sentCount: 0,
      warnings: textWarnings,
    });
    // 图生图： preset attaches image files only; built-in hands the
    // background task every linked reference that has a file.
    let imagePrompt: string;
    let sentIds: number[];
    if (isPreset) {
      imagePrompt = await presetGenerationPrompt(ctx, effective, "image");
      sentIds = presetMediaRefs(effRefs).map((r) => r.node.id);
    } else {
      const payload = await backgroundGenerationPayload(ctx, effective);
      imagePrompt = payload.prompt;
      sentIds = payload.mediaRefs.map((r) => r.node.id);
    }
    const imageReferences = referencesFor(sentIds, (ref) =>
      !ref.hasFile ? "还没图，不发送" : "不是图片文件，不发送",
    );
    const imageWarnings = [
      ...commonWarnings,
      ...missingRefWarnings("image", new Set(sentIds)),
      ...(isPreset ? [] : numberingWarning(imageReferences)),
    ];
    if (sentIds.length === 0) {
      imageWarnings.push({
        code: "no-usable-reference",
        message:
          baseRefs.length === 0
            ? "还没有连入参考图，图生图现在不能生成。先把参考图连进来并上传图片，或改用文生图。"
            : "连入的参考图都还没图（或不是图片文件），图生图现在不能生成。先给参考图上传图片，或改用文生图。",
      });
    }
    modes.push({
      mode: "image",
      label: "图生图（带参考图）",
      promptText: imagePrompt,
      copyPromptMatches: imagePrompt === copyPromptText,
      references: imageReferences,
      sentCount: sentIds.length,
      warnings: imageWarnings,
    });
  } else {
    const payload = await backgroundGenerationPayload(ctx, effective);
    const sentIds = payload.mediaRefs.map((r) => r.node.id);
    const references = referencesFor(sentIds, (ref) =>
      !ref.hasFile ? "还没图，不发送" : "不是图片文件，不发送",
    );
    modes.push({
      mode: "video",
      label: "生成这一段",
      promptText: payload.prompt,
      copyPromptMatches: payload.prompt === copyPromptText,
      references,
      sentCount: sentIds.length,
      warnings: [
        ...commonWarnings,
        ...missingRefWarnings("video", new Set(sentIds)),
        ...numberingWarning(references),
      ],
    });
  }

  const outgoingSeam =
    nextSegment != null
      ? seamModeOf(nextSegment, await incomingRefs(ctx, nextSegment.id))
      : null;
  return {
    nodeId: effective.id,
    kind: effective.kind === "video" ? "video" : "image",
    title: effective.title,
    status: node.status,
    model,
    seam,
    seamLabel: seam ? seamLabelForMeta(meta, seam) : null,
    seamSource: meta.seamSource ?? null,
    seamReason: meta.seamReason ?? null,
    outgoingSeam,
    outgoingSeamLabel:
      outgoingSeam && nextSegment
        ? seamLabelForMeta(parseMeta(nextSegment.meta), outgoingSeam)
        : null,
    nextSegmentTitle: nextSegment ? nextSegment.title || "下一段" : null,
    cut:
      seam === "shot-cut"
        ? {
            ...(cutInfoFromMeta(meta) ?? ordinaryCutInfo()),
            recorded: meta.cutType != null,
          }
        : null,
    prevSegmentTitle: prevSegment ? prevSegment.title || "上一段" : null,
    internalCuts: meta.internalCuts ?? [],
    internalCutsRecorded: meta.internalCuts !== undefined,
    noCutIntervals: normalizeNoCutIntervals(
      meta.noCutIntervals ?? [],
      Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC),
    ),
    noCutIntervalsRecorded: meta.noCutIntervals !== undefined,
    durationSec: effective.kind === "video" ? (meta.durationSec ?? 10) : null,
    orientation:
      effective.kind === "image" ? (meta.orientation ?? "landscape") : null,
    linkedPrompts,
    ownBody,
    characters: effRefs.profiles.map((p) => ({
      nodeId: p.node.id,
      title: characterName(p.node),
      hasText: hasCharacterText(p.node),
      refCount: p.refs.length,
      missingCount: p.missing.length,
    })),
    reversedPrompts: reversed.map((n) => ({
      nodeId: n.id,
      title: n.title || "提示词",
      hasText: n.body.trim().length > 0,
    })),
    modes,
    assembledAt: new Date().toISOString(),
  };
}

// ── 智能分镜拆段 (smart storyboard split) ─────────────────────────────────
//
// Semantic alternative to the mechanical one-click split, following the
// hologram 20-second manual split: cut points land on action pauses /
// narrative turns / time jumps / finished dialogue, every segment is
// rewritten as a standalone prompt repeating the full skeleton (style,
// aspect, character consistency, reference order and lock roles, sound,
// prohibitions) and the shared visual anchors, with opening/ending
// states chaining the narrative. Continuation is per seam: every seam
// separately chooses 一镜到底 tail-frame hand-off or 智能切镜 (the entry
// mode is only the default bias; an explicit brief instruction for a
// seam wins, e.g. 前10秒多次切镜、后10秒一镜到底接第二段、第二段智能
// 切镜到第三段）. A linked first/tail frame locks only its own segment.
// Each smart seam
// also gets a cut type （普通镜头切换/硬切、相似衔接、视觉衔接、甩镜、
// 遮挡）: the model chooses from the brief content, an explicit cut
// instruction in the brief wins over the model, the preview can change
// it (both neighbouring prompts' staging constraints follow), and the
// type is saved on the segment it cuts into. 动作衔接 is never a smart
// cut type — that is 一镜到底 tail-frame continuation. Planning uses the
// built-in text model (ctx.inference) — never the user's preset image
// models — and creates nothing: the client previews the plan and only
// applySmartStoryboard writes nodes, leaving the source node and any
// linked prompt node untouched. New segments do not link back to the
// original prompt node, so generation never re-joins the full brief.
//
// Mode "one-take" （一镜到底拆段） reuses the same planning pipeline with
// one-take as the default seam bias: cut points only where the action
// can continue seamlessly, each one-take segment opening on the exact
// state the previous ended in and stating 图1是上一段尾帧 (the frame
// itself is extracted and linked automatically at generation time).
// Time jumps / scene changes in the brief are surfaced as preview
// warnings — that spot cannot truly be one take and that seam should
// be 智能切镜 instead — never silently cut over. Segments also carry
// no-cut intervals: internal cuts outside an interval stay legal,
// cuts inside warn and are not injected.

const storyboardModeSchema = z.enum(["smart", "one-take"]);
type StoryboardMode = z.infer<typeof storyboardModeSchema>;

const storyboardSeamSchema = z.enum([
  "opening",
  "shot-cut",
  "first-frame",
  "one-take",
]);
type StoryboardSeam = z.infer<typeof storyboardSeamSchema>;

const storyboardSegmentSchema = z.object({
  title: z.string().max(200),
  durationSec: z.number().min(0.5).max(SEGMENT_LIMIT_SEC),
  startSec: z.number().min(0).max(3600),
  endSec: z.number().min(0).max(3600),
  cutReason: z.string().max(1000),
  prompt: z.string().max(20000),
  openingState: z.string().max(2000),
  endingState: z.string().max(2000),
  dialogue: z.string().max(2000),
  seamMode: storyboardSeamSchema,
  seamLabel: z.string().max(100),
  /** Why this seam is 一镜到底/智能切镜 (null = opening/first-frame). */
  seamSource: cutSourceSchema.nullable(),
  seamReason: z.string().max(1000).nullable(),
  /** 切镜类型 for the seam into this segment; null = opening/first-frame/one-take. */
  cutType: cutTypeSchema.nullable(),
  cutLabel: z.string().max(100).nullable(),
  cutChoiceReason: z.string().max(1000).nullable(),
  cutDetail: z.string().max(500).nullable(),
  cutSource: cutSourceSchema.nullable(),
  /** 段内切镜清单 for this segment (empty = one continuous shot inside). */
  internalCuts: z.array(internalCutSchema).max(30),
  /** 段内无切镜区间 (segment-local seconds; empty = none). */
  noCutIntervals: z.array(noCutIntervalSchema).max(12),
  /** Per-segment internal-cut warnings （一镜到底矛盾/切镜太密/末镜与接缝配合）. */
  internalCutWarnings: z.array(z.string().max(1000)).max(6),
});
type StoryboardSegment = z.infer<typeof storyboardSegmentSchema>;

const storyboardPlanSchema = z.object({
  mode: storyboardModeSchema,
  sourceTitle: z.string(),
  totalDurationSec: z.number(),
  /** 预览警告：一镜到底不适合处、切镜要求自相矛盾、段内切镜问题等。 */
  warnings: z.array(z.string().max(1000)).max(24),
  segments: z.array(storyboardSegmentSchema).min(2).max(12),
});

// What the text model returns; titles and seam modes are decided here,
// deterministically, not by the model. The cut type is the model's
// choice per seam, but explicit brief instructions are re-checked
// server-side (scanCutDirectives) and win over it.
const inferenceStoryboardSchema = z.object({
  segments: z
    .array(
      z.object({
        shortTitle: z.string().max(60),
        durationSec: z.number(),
        cutReason: z.string().max(1000),
        prompt: z.string().max(20000),
        openingState: z.string().max(2000),
        endingState: z.string().max(2000),
        dialogue: z.string().max(2000),
        // Seam into this segment. Optional in the schema so one-take
        // planning (no cut types) is not burdened; smart validation
        // requires them on every shot-cut seam.
        cutType: cutTypeSchema.optional(),
        cutChoiceReason: z.string().max(1000).optional(),
        cutDetail: z.string().max(500).optional(),
        cutSource: z.enum(["model", "brief"]).optional(),
        // Per-seam continuation into this segment: 一镜到底 tail-frame
        // hand-off or 智能切镜. Entry mode is the default bias; an
        // explicit brief instruction for this seam wins (source brief).
        seamChoice: seamChoiceSchema.optional(),
        seamSource: z.enum(["model", "brief"]).optional(),
        seamReason: z.string().max(1000).optional(),
        // No-cut intervals inside this segment (segment-local seconds).
        noCutIntervals: z.array(noCutIntervalSchema).max(12).optional(),
        // 段内切镜清单： every cut inside this segment; empty array
        // when the segment is one continuous shot. Optional in the
        // schema, required by validation so the list is never skipped.
        internalCuts: z
          .array(
            z.object({
              atSec: z.number(),
              beatLabel: z.string().max(200),
              type: internalCutTypeSchema,
              reason: z.string().max(1000),
              detail: z.string().max(500).optional(),
              source: z.enum(["model", "brief"]).optional(),
              // 景别占比锚点 for the shot this cut enters: subject +
              // width ceiling (% of frame width) from the first frame
              // after the cut. Omit all four = no anchor.
              scaleSubject: z.string().max(100).optional(),
              scaleMaxWidthPct: z.number().min(0.5).max(100).optional(),
              scaleSource: z.enum(["model", "brief"]).optional(),
              scaleReason: z.string().max(500).optional(),
            }),
          )
          .max(30)
          .optional(),
      }),
    )
    .min(2)
    .max(12),
  // 规划时模型指出原稿里不适合一镜到底接缝的地方（时间跳跃、场景
  // 转换、转场、平行时空）；智能分镜不要求，缺省为空。
  continuityWarnings: z.array(z.string().max(1000)).max(12).optional(),
});
type InferenceSegment = z.infer<typeof inferenceStoryboardSchema>["segments"][number];

function fmtStoryboardSec(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
}

function storyboardSeamFor(
  index: number,
  hasFirstFrame: boolean,
  hasPrevSegment: boolean,
  mode: StoryboardMode = "smart",
  choice?: SeamChoice | null,
): StoryboardSeam {
  if (index === 0 && !hasPrevSegment) {
    if (choice === "one-take" || mode === "one-take") return "one-take";
    return hasFirstFrame ? "first-frame" : "opening";
  }
  if (choice) return choice;
  if (mode === "one-take") return "one-take";
  if (index === 0 && hasFirstFrame) return "first-frame";
  return "shot-cut";
}

function storyboardSeamLabel(
  seam: StoryboardSeam,
  index = 0,
  hasFirstFrame = false,
  hasPrevSegment = false,
  cut: CutInfo | null = null,
): string {
  if (seam === "one-take") {
    if (index === 0 && !hasPrevSegment)
      return hasFirstFrame ? "一镜到底 · 首帧锁定开场" : "一镜到底 · 首段开场";
    return "一镜到底 · 尾帧承接";
  }
  return seam === "first-frame"
    ? "首帧锁定 · 不切镜"
    : seam === "shot-cut"
      ? cut
        ? cutSeamLabel(cut)
        : "智能切镜"
      : "首段开场";
}

/**
 * Deterministic scan for brief seam-continuation instructions: which
 * seams the brief itself declares 一镜到底 or 智能切镜. Global wording
 * （全程一镜到底/全程智能切镜） forces every seam; localised wording
 * （后10秒一镜到底接第二段、智能切镜到第三段） must land on at least
 * one seam of that kind. Mixed local instructions are legitimate —
 * that is the whole point of per-seam continuation.
 */
interface SeamDirectiveScan {
  globalChoice: SeamChoice | null;
  hasLocalOneTake: boolean;
  hasLocalSmart: boolean;
  warnings: string[];
}

function scanSeamDirectives(texts: string[]): SeamDirectiveScan {
  const joined = texts
    .map((t) => t.replace(/「[^」]*」/g, "").replace(/“[^”]*”/g, ""))
    .join("\n");
  const has = (pattern: RegExp) => {
    for (const m of joined.matchAll(new RegExp(pattern.source, "g"))) {
      const before = joined.slice(Math.max(0, (m.index ?? 0) - 8), m.index ?? 0);
      if (/(不要|不是|别|禁止|避免)\s*$/.test(before)) continue;
      return true;
    }
    return false;
  };
  const globalOneTake = has(
    /(全程|整条|全部|所有接缝|每段之间|段段之间)[^。；\n]{0,10}(一镜到底|不切镜|尾帧承接)/,
  );
  const globalSmart = has(
    /(全程|整条|全部|所有接缝|每段之间|段段之间)[^。；\n]{0,10}(智能切镜|镜头切换|切镜承接)/,
  );
  const hasLocalOneTake =
    has(/一镜到底[^。；\n]{0,8}(接|承接|到|进入)/) ||
    has(/(后|最后)\s*\d+(?:\.\d+)?\s*(?:秒|s)[^。；\n]{0,6}一镜到底/) ||
    has(/一镜到底接(第|下|后)/) ||
    has(/尾帧承接|不切镜(接续|承接|接下一段|接第)/) ||
    has(/动作衔接[^。；\n]{0,6}(接|到下一段|承接)/);
  const hasLocalSmart =
    has(/智能切镜[^。；\n]{0,8}(到|接|进入)/) ||
    has(/(切镜|镜头切换|硬切)(到|接)(第|下|后)/) ||
    has(/镜头切换承接/);
  const warnings: string[] = [];
  if (globalOneTake && globalSmart) {
    warnings.push(
      "原稿承接方式自相矛盾：既写全程一镜到底，又写全程智能切镜/镜头切换。拆段预览里逐个接缝改定，或改原稿只留一种全程说法；局部混排（如某接缝一镜到底、某接缝智能切镜）请逐处写明，不要写全程。",
    );
  }
  return {
    globalChoice:
      globalOneTake && !globalSmart
        ? "one-take"
        : globalSmart && !globalOneTake
          ? "shot-cut"
          : null,
    hasLocalOneTake,
    hasLocalSmart,
    warnings,
  };
}

/**
 * Deterministic scan for brief spots a continuous shot cannot cross:
 * stated time jumps, scene changes, transitions, parallel timelines.
 * The one-take preview warns about each (suggesting 智能分镜） instead
 * of letting the split pretend the tail frame can carry over a jump.
 * Quoted dialogue is ignored — a character saying 「第二天见」 is not a
 * time jump in the shot.
 */
function continuityJumpWarnings(texts: string[]): string[] {
  const pattern =
    /(数小时后|几小时后|数日后|几天后|翌日|次日|第二天|一夜之后|天亮后|多年后|几年后|数年后|转场|场景转换|换个场景|切到|镜头切|时间跳跃|与此同时|另一边|平行时空)/g;
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const raw of texts) {
    const text = raw.replace(/「[^」]*」/g, "").replace(/“[^”]*”/g, "");
    for (const m of text.matchAll(pattern)) {
      const token = m[1] ?? "";
      if (!token || seen.has(token)) continue;
      seen.add(token);
      const at = m.index ?? 0;
      const context = text
        .slice(Math.max(0, at - 14), at + token.length + 14)
        .replace(/\s+/g, " ")
        .trim();
      warnings.push(
        `原稿里有「${token}」（…${context}…）这类时间跳跃/场景转换，这一处不适合一镜到底：尾帧承接只能连续同一时空，跳跃处接缝画面会对不上。建议把这一处接缝改成智能切镜，或只对跳跃前后的连续部分用一镜到底。仍确认建段也可以，但这一处接缝会明显跳变。`,
      );
      if (warnings.length >= 5) return warnings;
    }
  }
  return warnings;
}

/** Dialogue lines that must survive the rewrite verbatim, in one segment. */
function requiredStoryboardDialogue(texts: string[], dialogueFields: string[]): string[] {
  const found: string[] = [];
  const add = (raw: string) => {
    const line = raw.trim();
    if (line.length >= 2 && line.length <= 300 && !found.includes(line)) found.push(line);
  };
  for (const field of dialogueFields) {
    const quoted = [...field.matchAll(/「([^」]+)」|“([^”]+)”/g)];
    if (quoted.length) quoted.forEach((m) => add(m[1] ?? m[2] ?? ""));
    else if (field.trim()) add(field);
  }
  for (const text of texts) {
    for (const m of text.matchAll(/「([^」]{2,300})」|“([^”]{2,300})”/g)) {
      add(m[1] ?? m[2] ?? "");
    }
  }
  return found;
}

/** Light server-side scan for a stated total, backing up the client's. */
function scanStoryboardSeconds(texts: string[]): number {
  let best = 0;
  for (const raw of texts) {
    const text = raw.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:秒|seconds?|secs?|s)?\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*(秒|分钟|seconds?|secs?|s|minutes?|mins?)/gi)) {
      const end = Number(m[2]) * ((m[3] ?? "秒").startsWith("分") || (m[3] ?? "").startsWith("min") ? 60 : 1);
      if (end > best) best = end;
    }
    for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(秒钟|秒|分钟|seconds?|secs?|minutes?|mins?)/gi)) {
      const value = Number(m[1]) * ((m[2] ?? "秒").startsWith("分") || (m[2] ?? "").startsWith("min") ? 60 : 1);
      if (value > best) best = value;
    }
  }
  return best;
}

interface StoryboardSource {
  refs: IncomingRef[];
  /** Effective references in generation order （首帧 → 档案 → 直连）. */
  mediaRefs: EffectiveRef[];
  /** Direct first/tail-frame references: first segment only. */
  firstFrameRefs: EffectiveRef[];
  carryRefs: EffectiveRef[];
  /** 人物档案 linked into the source; carried to every created segment. */
  profiles: CharacterProfileInfo[];
  promptRefs: IncomingRef[];
  prevSegment: IncomingRef | undefined;
  briefTexts: string[];
  dialogueFields: string[];
  requiredDialogue: string[];
  expectedSeconds: number;
  /** Cut instructions the user wrote in the brief (win over the model). */
  cutScan: CutDirectiveScan;
  /** Seam-continuation instructions in the brief (win over the model). */
  seamScan: SeamDirectiveScan;
}

async function gatherStoryboardSource(
  ctx: Ctx,
  node: NodeRow,
  detectedSeconds?: number,
): Promise<StoryboardSource> {
  const meta = parseMeta(node.meta);
  const refs = await incomingRefs(ctx, node.id);
  const effRefs = await effectiveRefs(ctx, node.id, refs);
  // The numbering the planning prompt states must match what compose
  // numbers at generation: direct references always, profile pictures
  // only when they have an image file (the rest are skipped there).
  const mediaRefs = effRefs.refs.filter(
    (r) => r.source === "direct" || hasImageFile(r.node),
  );
  const firstFrameRefs = mediaRefs.filter(
    (r) => r.source === "direct" && isFirstFrameRef(r),
  );
  const promptRefs = linkedPromptRefs(refs);
  const briefTexts = [
    ...promptRefs.map((r) => r.node.body.trim()),
    ...(node.body.trim() ? [node.body.trim()] : []),
  ];
  const dialogueFields = [
    ...promptRefs.map((r) => parseMeta(r.node.meta).dialogue ?? ""),
    meta.dialogue ?? "",
  ].filter((d) => d.trim());
  const expectedSeconds = Math.max(
    detectedSeconds ?? 0,
    meta.durationSec ?? 0,
    scanStoryboardSeconds([node.title, ...briefTexts]),
  );
  const cutScan = scanCutDirectives([
    ...promptRefs.flatMap((r) => {
      const pm = parseMeta(r.node.meta);
      const name = `提示词「${r.node.title || "提示词"}」`;
      return [
        { label: `${name}正文`, text: r.node.body },
        { label: `${name}禁止项`, text: pm.negative ?? "" },
        { label: `${name}开头状态`, text: pm.openingState ?? "" },
        { label: `${name}结尾状态`, text: pm.endingState ?? "" },
      ];
    }),
    { label: "这一段正文", text: node.body },
    { label: "禁止项字段", text: meta.negative ?? "" },
    { label: "开头状态字段", text: meta.openingState ?? "" },
    { label: "结尾状态字段", text: meta.endingState ?? "" },
  ]);
  return {
    refs,
    mediaRefs,
    firstFrameRefs,
    // Everything except the direct first/tail frames carries to later
    // segments — profile pictures included, via the profile link.
    carryRefs: mediaRefs.filter(
      (r) => !(r.source === "direct" && isFirstFrameRef(r)),
    ),
    profiles: effRefs.profiles,
    promptRefs,
    prevSegment: refs.find((r) => r.node.kind === "video"),
    briefTexts,
    dialogueFields,
    requiredDialogue: requiredStoryboardDialogue(briefTexts, dialogueFields),
    expectedSeconds,
    cutScan,
    seamScan: scanSeamDirectives(briefTexts),
  };
}

type RawStoryboardSegment = Omit<
  InferenceSegment,
  | "shortTitle"
  | "cutSource"
  | "cutType"
  | "cutChoiceReason"
  | "cutDetail"
  | "internalCuts"
  | "seamChoice"
  | "seamSource"
  | "seamReason"
  | "noCutIntervals"
> & {
  shortTitle?: string;
  cutType?: CutType | null;
  cutChoiceReason?: string | null;
  cutDetail?: string | null;
  cutSource?: CutSource | null;
  cutLabel?: string | null;
  internalCuts?: RawInternalCut[];
  seamChoice?: SeamChoice | null;
  seamSource?: CutSource | null;
  seamReason?: string | null;
  noCutIntervals?: NoCutInterval[];
};

/**
 * The seam choice that governs one planned segment: a global brief
 * instruction forces it, then the model's/user's per-seam choice, then
 * the entry-mode default bias.
 */
function storyboardChoiceFor(
  seg: RawStoryboardSegment,
  mode: StoryboardMode,
  seamScan: SeamDirectiveScan | undefined,
  enforceBrief: boolean,
): SeamChoice {
  if (enforceBrief && seamScan?.globalChoice) return seamScan.globalChoice;
  if (seg.seamChoice) return seg.seamChoice;
  return mode === "one-take" ? "one-take" : "shot-cut";
}

function validateStoryboardSegments(
  segments: RawStoryboardSegment[],
  expectedSeconds: number,
  requiredDialogue: string[],
  mode: StoryboardMode = "smart",
  opts?: {
    hasFirstFrame?: boolean;
    hasPrevSegment?: boolean;
    cutScan?: CutDirectiveScan;
    seamScan?: SeamDirectiveScan;
    /** Planning enforces brief cut instructions; applying a preview the
     * user may have changed does not re-impose them. */
    enforceBriefCuts?: boolean;
    /** Brief names a width share; gates scaleSource=brief claims. */
    briefScaleMention?: boolean;
  },
): string[] {
  const errors: string[] = [];
  if (segments.length < 2) errors.push("至少要拆成2段");
  if (segments.length > 12) errors.push("段数太多，最多12段");
  const minSegments = Math.ceil(expectedSeconds / SEGMENT_LIMIT_SEC);
  if (segments.length < minSegments) {
    errors.push(`原稿约${fmtStoryboardSec(expectedSeconds)}秒，至少要拆成${minSegments}段`);
  }
  const choices = segments.map((seg) =>
    storyboardChoiceFor(seg, mode, opts?.seamScan, opts?.enforceBriefCuts ?? false),
  );
  const seams = segments.map((_, i) =>
    storyboardSeamFor(
      i,
      opts?.hasFirstFrame ?? false,
      opts?.hasPrevSegment ?? false,
      mode,
      choices[i],
    ),
  );
  let total = 0;
  segments.forEach((seg, i) => {
    const label = `第${i + 1}段`;
    if (!(seg.durationSec >= 1 && seg.durationSec <= SEGMENT_LIMIT_SEC + 0.01)) {
      errors.push(`${label}时长${fmtStoryboardSec(seg.durationSec)}秒不合规，每段要在1到30秒之间`);
    }
    total += seg.durationSec;
    if (seg.prompt.trim().length < 30) errors.push(`${label}提示词太短或为空，要写成独立完整的提示词`);
    if (seg.openingState.trim().length < 4) errors.push(`${label}缺开头状态`);
    if (seg.endingState.trim().length < 4) errors.push(`${label}缺结尾状态`);
    if (seg.cutReason.trim().length < 4) errors.push(`${label}缺切点理由`);
    {
      const seam = seams[i] ?? "opening";
      if (!seg.seamChoice && (i > 0 || opts?.hasPrevSegment)) {
        errors.push(
          `${label}缺接缝承接方式 seamChoice（进入本段的接缝选 one-take 一镜到底尾帧承接或 shot-cut 智能切镜，并写 seamReason；原稿写明的标 seamSource=brief）`,
        );
      }
      if (seam === "shot-cut") {
        if (!seg.cutType) {
          errors.push(`${label}缺切镜类型（进入本段的接缝要选普通镜头切换/相似衔接/视觉衔接/甩镜转场/遮挡转场之一）`);
        } else {
          if ((seg.cutChoiceReason ?? "").trim().length < 4) {
            errors.push(`${label}缺切镜选择理由（为什么这一处用${CUT_TYPE_LABEL[seg.cutType]}）`);
          }
          if (
            seg.cutType !== "hard" &&
            (seg.cutDetail ?? "").trim().length < 2
          ) {
            errors.push(
              `${label}选了${CUT_TYPE_LABEL[seg.cutType]}但没写切镜落点（呼应点/视线落点/甩镜方向/遮挡物）`,
            );
          }
          if (
            opts?.enforceBriefCuts &&
            seg.cutSource === "brief" &&
            !(opts.cutScan?.types ?? []).includes(seg.cutType)
          ) {
            errors.push(
              `${label}把切镜来源标成原稿，但原稿没有写${CUT_TYPE_LABEL[seg.cutType]}；模型自动选的要标 model`,
            );
          }
        }
      }
    }
    // 无切镜区间： always present (empty = none), inside the segment.
    if (!seg.noCutIntervals) {
      errors.push(
        `${label}缺无切镜区间清单 noCutIntervals（段内一镜到底区间一条：startSec/endSec段内秒数/reason/source；没有填空数组。原稿写后10秒一镜到底时，对应段要标出该区间）`,
      );
    } else {
      seg.noCutIntervals.forEach((interval, j) => {
        if (
          !(
            interval.startSec >= 0 &&
            interval.endSec > interval.startSec &&
            interval.endSec <= seg.durationSec + 0.01
          )
        ) {
          errors.push(
            `${label}第${j + 1}个无切镜区间${fmtStoryboardSec(interval.startSec)}–${fmtStoryboardSec(interval.endSec)}秒不成立，要在本段${fmtStoryboardSec(seg.durationSec)}秒内且结束大于开始`,
          );
        }
      });
    }
    // 段内切镜清单： always present (empty = continuous inside), each
    // cut strictly inside the segment, 动作衔接 never auto-chosen.
    if (!seg.internalCuts) {
      errors.push(
        `${label}缺段内切镜清单 internalCuts（段内每一次切镜一条：atSec段内秒数/beatLabel节拍点/type/reason/detail/source/景别占比锚点scale字段；段内不切镜填空数组）`,
      );
    } else {
      seg.internalCuts.forEach((cut, j) => {
        const cutLabel = `${label}段内第${j + 1}次切镜`;
        if (!(cut.atSec > 0 && cut.atSec < seg.durationSec)) {
          errors.push(
            `${cutLabel}时间${fmtStoryboardSec(cut.atSec)}秒不在本段内部（本段${fmtStoryboardSec(seg.durationSec)}秒）；段内切镜要在段内发生，段尾的切是接缝切镜`,
          );
        }
        if ((cut.beatLabel ?? "").trim().length < 2) {
          errors.push(`${cutLabel}缺节拍点 beatLabel（在什么动作/台词节拍处切）`);
        }
        if ((cut.reason ?? "").trim().length < 4) {
          errors.push(`${cutLabel}缺选择理由 reason`);
        }
        if (
          cut.type !== "hard" &&
          (cut.detail ?? "").trim().length < 2
        ) {
          errors.push(
            `${cutLabel}选了${INTERNAL_CUT_TYPE_LABEL[cut.type]}但没写落点 detail（呼应点/视线落点/甩镜方向/遮挡物/未完成动作）`,
          );
        }
        if (cut.type === "action" && (cut.source ?? "model") === "model") {
          errors.push(
            `${cutLabel}动作衔接不能由模型自动选：只有原稿写明段内动作衔接时才能标 action 且 source 标 brief，其余情况改选普通镜头切换/相似/视觉/甩镜/遮挡`,
          );
        }
        if (
          opts?.enforceBriefCuts &&
          cut.source === "brief" &&
          cut.type !== "action" &&
          !(opts.cutScan?.internalTypes ?? []).includes(cut.type) &&
          opts.cutScan?.globalType !== cut.type
        ) {
          errors.push(
            `${cutLabel}把来源标成原稿，但原稿没有写段内${INTERNAL_CUT_TYPE_LABEL[cut.type]}；模型按节拍提出的要标 model`,
          );
        }
        if (
          opts?.enforceBriefCuts &&
          cut.type === "action" &&
          cut.source === "brief" &&
          (opts.cutScan?.internalActionHits.length ?? 0) === 0
        ) {
          errors.push(
            `${cutLabel}把动作衔接标成原稿，但原稿没有写段内动作衔接；不要自动选动作衔接`,
          );
        }
        // 景别占比锚点： all-or-nothing, sane range, honest source.
        if (cut.scaleMaxWidthPct != null) {
          if (
            !(
              cut.scaleMaxWidthPct >= 0.5 && cut.scaleMaxWidthPct <= 100
            )
          ) {
            errors.push(
              `${cutLabel}景别占比锚点 scaleMaxWidthPct=${cut.scaleMaxWidthPct} 不成立，要在0.5–100之间（占画面宽度百分比）`,
            );
          }
          if ((cut.scaleSubject ?? "").trim().length < 1) {
            errors.push(
              `${cutLabel}给了景别占比锚点但没写主体 scaleSubject（切后第一帧哪个主体宽度受上限约束）`,
            );
          }
          if ((cut.scaleReason ?? "").trim().length < 4) {
            errors.push(
              `${cutLabel}给了景别占比锚点但没写理由 scaleReason（依据原稿哪处景别意图）`,
            );
          }
          if (
            opts?.enforceBriefCuts &&
            cut.scaleSource === "brief" &&
            !opts.briefScaleMention
          ) {
            errors.push(
              `${cutLabel}把景别占比锚点来源标成原稿，但原稿没有写宽度占比（如不超过画面八分之一）；按景别意图建议的要标 scaleSource=model`,
            );
          }
        } else if (
          cut.scaleSubject?.trim() ||
          cut.scaleReason?.trim() ||
          cut.scaleSource
        ) {
          errors.push(
            `${cutLabel}景别占比锚点不完整：不设锚点就 scaleSubject/scaleMaxWidthPct/scaleSource/scaleReason 四个都留空，设锚点就主体、占比上限、来源、理由都填`,
          );
        }
      });
    }
    // Segment-internal beats only: a range running past this segment's
    // own length means the full-brief timeline leaked back in.
    for (const m of seg.prompt.matchAll(/(\d+(?:\.\d+)?)\s*(?:秒)?\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*秒/g)) {
      if (Number(m[2]) > seg.durationSec + 0.51) {
        errors.push(
          `${label}提示词里的时间段排到了${m[2]}秒，超过本段${fmtStoryboardSec(seg.durationSec)}秒；段内节拍要从0秒重新排，不要写原稿总时间轴`,
        );
        break;
      }
    }
    const seamHere = seams[i] ?? "opening";
    if (
      seamHere === "one-take" &&
      (i > 0 || opts?.hasPrevSegment) &&
      /(智能切镜|镜头切换承接|切到新镜头|新构图继续|不要假装与上一段是同一连续画面)/.test(
        seg.prompt,
      )
    ) {
      errors.push(
        `${label}入接缝是一镜到底，但提示词写了智能切镜/镜头切换，与尾帧承接矛盾；这一段开头与上一段尾帧完全一致、不切镜。想切镜把这个接缝的 seamChoice 改成 shot-cut`,
      );
    }
    if (
      seamHere === "shot-cut" &&
      /(一镜到底，图1是上一段尾帧|图1是上一段尾帧，本段第一帧与该图完全一致|尾帧承接，不切镜)/.test(
        seg.prompt,
      )
    ) {
      errors.push(
        `${label}入接缝是智能切镜，但提示词写了一镜到底尾帧承接，与切镜矛盾；智能切镜切到新镜头、新构图，不复刻上一段尾帧。想连续把这个接缝的 seamChoice 改成 one-take`,
      );
    }
    const wholeNoCut = (seg.noCutIntervals ?? []).some(
      (interval) =>
        interval.startSec <= 0.05 &&
        interval.endSec >= seg.durationSec - 0.05,
    );
    if (
      wholeNoCut &&
      /(段内切镜：|硬切到|甩镜转场|遮挡转场|切到(?:近景|特写|全景|中景|远景))/.test(
        seg.prompt,
      )
    ) {
      errors.push(
        `${label}整段是无切镜区间，但提示词写了段内切镜指令，与一镜到底矛盾；段内切镜只列进 internalCuts 清单供预览警告，prompt 正文要改写成连续镜头（推近/拉远/摇摄/跟拍改变景别）`,
      );
    }
    const dialogue = seg.dialogue.trim().replace(/^「|」$|^“|”$/g, "");
    if (dialogue && !seg.prompt.includes(dialogue)) {
      errors.push(`${label}的台词没有逐字写进本段提示词`);
    }
  });
  const tolerance = Math.max(3, expectedSeconds * 0.3);
  if (Math.abs(total - expectedSeconds) > tolerance) {
    errors.push(
      `各段总时长${fmtStoryboardSec(total)}秒与原稿约${fmtStoryboardSec(expectedSeconds)}秒差太多，要大致相符`,
    );
  }
  for (const line of requiredDialogue) {
    const homes = segments.filter(
      (seg) => seg.prompt.includes(line) || seg.dialogue.includes(line),
    ).length;
    if (homes === 0) errors.push(`台词「${line}」在拆分后丢失了，要逐字保留在所属段`);
    if (homes > 1) errors.push(`台词「${line}」出现在多段里，只应出现在所属段`);
  }
  if (opts?.enforceBriefCuts && opts.seamScan && !opts.seamScan.globalChoice) {
    if (
      opts.seamScan.hasLocalOneTake &&
      !segments.some(
        (seg, i) => seams[i] === "one-take" && seg.seamSource === "brief",
      )
    ) {
      errors.push(
        "原稿明确写了某处一镜到底接下一段（如后10秒一镜到底接第二段/尾帧承接），对应接缝必须 seamChoice=one-take 且 seamSource 标 brief，不能整链都切镜",
      );
    }
    if (
      opts.seamScan.hasLocalSmart &&
      !segments.some(
        (seg, i) => seams[i] === "shot-cut" && seg.seamSource === "brief",
      )
    ) {
      errors.push(
        "原稿明确写了某处智能切镜到下一段，对应接缝必须 seamChoice=shot-cut 且 seamSource 标 brief，并选切镜类型，不能整链都一镜到底",
      );
    }
  }
  if (opts?.enforceBriefCuts && opts.cutScan) {
    const seamSegments = segments.filter((_, i) => seams[i] === "shot-cut");
    // A global instruction is forced server-side in finalize, so the
    // model only has to place localised ones. Contradicted specific
    // techniques are exempt (hard cut wins that seam, with a warning).
    if (!opts.cutScan.globalType) {
      for (const type of opts.cutScan.requiredTypes) {
        const placed = seamSegments.some(
          (seg) => seg.cutType === type && seg.cutSource === "brief",
        );
        if (!placed) {
          errors.push(
            type === "hard"
              ? "原稿明确写了硬切/直接切/不要转场效果，对应接缝必须选 hard 且 cutSource 标 brief，不能改成其它转场"
              : `原稿明确写了${CUT_TYPE_LABEL[type]}，对应接缝必须选该类型且 cutSource 标 brief`,
          );
        }
      }
    }
  }
  if (opts?.enforceBriefCuts && opts.cutScan) {
    const allInternal = segments.flatMap((seg) => seg.internalCuts ?? []);
    // A global hard cut is forced onto internal cuts in finalize, so
    // only localised internal instructions must be placed by the model.
    if (opts.cutScan.globalType !== "hard") {
      for (const type of opts.cutScan.internalRequiredTypes) {
        const placed = allInternal.some(
          (cut) => cut.type === type && cut.source === "brief",
        );
        if (!placed) {
          errors.push(
            type === "hard"
              ? "原稿明确写了段内硬切，对应段内切镜必须选 hard 且 source 标 brief，不能改成其它转场"
              : `原稿明确写了段内${CUT_TYPE_LABEL[type]}，对应段内切镜必须选该类型且 source 标 brief，列进所属段的 internalCuts`,
          );
        }
      }
    }
    if (opts.cutScan.internalActionHits.length > 0) {
      const placed = allInternal.some(
        (cut) => cut.type === "action" && cut.source === "brief",
      );
      if (!placed) {
        errors.push(
          "原稿明确写了段内动作衔接，要在所属段 internalCuts 里标一条 action 且 source 标 brief",
        );
      }
    }
    const statedCount = opts.cutScan.internalMentions.reduce(
      (max, m) => Math.max(max, m.count ?? 0),
      0,
    );
    if (opts.cutScan.internalMentions.length > 0 && allInternal.length === 0) {
      errors.push(
        "原稿写了段内切镜（如多次切镜/切到近景/换镜），每段 internalCuts 不能全为空：把段内每一次切镜列进所属段清单",
      );
    } else if (statedCount > 0 && allInternal.length < Math.min(statedCount, 8)) {
      errors.push(
        `原稿写了段内切镜${statedCount}次，internalCuts 清单合计只有${allInternal.length}次，要把每一次都列进所属段`,
      );
    }
  }
  return errors;
}

function storyboardRefLines(refs: EffectiveRef[], offset = 0): string[] {
  return refs.map((r, i) => {
    const role = refRole(r);
    const job =
      role === "首帧" || (role !== "尾帧" && r.edge.label === "首帧")
        ? "首帧，画面从这一帧开始、不切镜"
        : role === "尾帧"
          ? "上一段的尾帧，本段开头与这一帧状态一致、不切镜"
          : role === "自由参考"
            ? "自由参考，只参考整体感觉"
            : `只锁${role.replace(/^锁/, "")}，不要带入它其余内容`;
    return `图${i + 1 + offset}「${r.node.title || "参考图"}」：${job}${effectiveRefSourceText(r)}`;
  });
}

function buildStoryboardPrompt(
  node: NodeRow,
  source: StoryboardSource,
  mode: StoryboardMode = "smart",
): string {
  const meta = parseMeta(node.meta);
  const minSegments = Math.ceil(source.expectedSeconds / SEGMENT_LIMIT_SEC);
  const firstSegRefs = storyboardRefLines(source.mediaRefs);
  const smartLaterRefs = storyboardRefLines(source.carryRefs);
  const oneTakeLaterRefs = [
    "图1「上一段尾帧（生成时自动取连入）」：上一段的尾帧，本段第一帧与该图完全一致、不切镜、镜头运动连续",
    ...storyboardRefLines(source.carryRefs, 1),
  ];
  const metaLines = [
    meta.dialogue ? `节点台词字段：${meta.dialogue}` : "",
    meta.sound ? `节点声音字段：${meta.sound}` : "",
    meta.negative ? `节点禁止项字段：${meta.negative}` : "",
    meta.openingState ? `节点开头状态字段：${meta.openingState}` : "",
    meta.endingState ? `节点结尾状态字段：${meta.endingState}` : "",
    meta.orientation
      ? `画幅方向：${meta.orientation === "landscape" ? "横幅" : meta.orientation === "portrait" ? "竖幅" : "方幅"}`
      : "",
  ].filter(Boolean);
  const promptMetaLines = source.promptRefs.flatMap((r) => {
    const pm = parseMeta(r.node.meta);
    return [
      pm.dialogue ? `提示词节点「${r.node.title || "提示词"}」台词字段：${pm.dialogue}` : "",
      pm.sound ? `提示词节点「${r.node.title || "提示词"}」声音字段：${pm.sound}` : "",
      pm.negative ? `提示词节点「${r.node.title || "提示词"}」禁止项字段：${pm.negative}` : "",
    ].filter(Boolean);
  });
  const profileLines = source.profiles.flatMap((p) => {
    const textLines = characterTextLines(p.node);
    const missingNote = p.missing.length
      ? `（档案里已删除的参考图${p.missing.map((m) => `「${m.title}」`).join("、")}生成时会跳过，不要在 prompt 里提它们）`
      : "";
    return [
      `人物档案「${characterName(p.node)}」已连入，拆出的每一段都会连上这个档案，生成时档案的参考图（按上面图号）和下面文字规则自动注入：${missingNote}`,
      ...(textLines.length ? textLines : ["（档案还没写文字规则）"]),
      "每段 prompt 不要整段复述档案文字（生成时会自动注入，复述会重复），但动作、服装、长相描写不得与档案冲突，提到档案参考图时用上面给的图号。",
    ];
  });
  const modeLabel = mode === "one-take" ? "一镜到底拆段" : "智能分镜拆段";
  const defaultSeam = mode === "one-take" ? "一镜到底尾帧承接" : "智能切镜";
  const sharedTail = [
    `视频节点标题：${node.title || "未命名"}`,
    `时长设置：${meta.durationSec ?? 10}秒`,
    ...(profileLines.length ? ["", ...profileLines] : []),
    ...(source.prevSegment
      ? [
          `上一段：「${source.prevSegment.node.title || "上一段"}」${parseMeta(source.prevSegment.node.meta).endingState ? `，结尾状态：${parseMeta(source.prevSegment.node.meta).endingState}` : ""}`,
        ]
      : []),
    "",
    "参考图顺序与分工（按接缝类型编号，prompt 里提到参考图必须用对应编号）：",
    "第1段按这个编号：",
    ...(firstSegRefs.length ? firstSegRefs : ["（第1段没有连入参考图）"]),
    "第2段起、入接缝是智能切镜时按这个编号（首帧/尾帧图不再带入，其余顺延）：",
    ...(smartLaterRefs.length ? smartLaterRefs : ["（智能切镜后段没有参考图）"]),
    "第2段起、入接缝是一镜到底时按这个编号（图1固定是上一段尾帧，其余顺延）：",
    ...oneTakeLaterRefs,
    ...(metaLines.length || promptMetaLines.length
      ? ["", "节点字段（骨架的一部分，每段都要遵守）：", ...promptMetaLines, ...metaLines]
      : []),
    "",
    "原稿（连入的提示词节点全文在前，视频节点正文为补充）：",
    ...source.promptRefs.map((r) => `\n${r.node.body.trim()}`),
    ...(node.body.trim() ? [`\n${node.body.trim()}`] : []),
  ];
  return [
    `把下面这条超过30秒的视频原稿做${modeLabel}。原稿总时长约${fmtStoryboardSec(source.expectedSeconds)}秒，一次生成最长约30秒，至少拆成${minSegments}段；段数按总时长和叙事节拍决定，每段不超过30秒（能整段装下的不要为了凑段数硬拆），各段时长之和与原稿总时长大致相符。承接方式下沉到每个接缝：每个接缝单独选一镜到底尾帧承接或智能切镜，本次入口默认倾向${defaultSeam}，但原稿写明的逐处承接优先，混排完全正常（例如第一段20秒前10秒多次段内切镜、后10秒一镜到底接第二段，第二段再智能切镜到第三段）。`,
    "",
    "拆分规则（逐接缝承接）：",
    "1. 切点落在动作停顿、叙事转折、时间跳跃、台词说完处，或一镜到底能连续冻结再延续的时刻；不切在动作中间（尾帧承接的切点选动作可连续处）。每段 cutReason 写清为什么切在这里（第1段写开场安排）。原稿有时间跳跃/场景转换/平行时空处，把每一处写进 continuityWarnings，说明该处接缝不适合一镜到底、应智能切镜；没有这类地方 continuityWarnings 留空数组。",
    "2. 每段 prompt 改写成独立完整的视频生成提示词，只写本段动作，并带段内时间节拍（从0秒重新排，节拍终点不超过本段时长）；不要把原稿全文或原稿总时间轴抄进任何一段，不要提原稿总时长。prompt 正文不要自己写「承接方式：」「结尾切镜准备」「结尾一镜到底准备」「段内切镜：」「景别锁定：」「速度恒定（开头）：」「速度恒定（结尾）：」行，服务端会按接缝/清单/区间统一注入：景别锁定与速度恒定句由拼词按一镜到底/首帧锁定接缝自动注入（承接段得景别锁定和速度恒定开头半、被一镜到底接缝承接的段得速度恒定结尾半、最后一段不注入结尾半），不要写进每段 prompt；段内节拍也不要写结尾减速收束或后段开头加速起步，一镜到底接缝两侧保持匀速连续。",
    "3. 每段 prompt 重复完整骨架：风格、画幅、人物一致性、参考图顺序与分工、声音、禁止项（无字幕/无水印等原样保留）；只换本段动作。共享视觉锚点（同一人物/场景标志物/光线/色调等）每段都写。参考图编号按下面按接缝类型给的顺序。",
    "4. 每个接缝选承接方式，写进后一段的 seamChoice/seamSource/seamReason。seamChoice 只能是 one-take（一镜到底：下一段第一帧与上一段尾帧完全一致、不切镜、镜头运动连续，生成前自动取尾帧连图1）或 shot-cut（智能切镜：切到新镜头、新构图，靠人物/场景锚点/光线/风格/声音承接）。第1段没有上一段时 seamChoice 按它与第2段的出接缝倾向填（或填入口默认），seamReason 写开场安排；已有上一段时第1段 seamChoice 是它与上一段的接缝。原稿优先：原稿写明哪段一镜到底/尾帧承接/后多少秒一镜到底接下一段，对应接缝必须 one-take、seamSource=brief；写明智能切镜到下一段/镜头切换承接，对应接缝必须 shot-cut、seamSource=brief；写全程一镜到底则每个接缝 one-take，写全程智能切镜/镜头切换则每个接缝 shot-cut。原稿没写处按入口默认倾向与内容判断（seamSource=model）：时空跳跃、场景转换、叙事转折适合智能切镜；同一连续动作/镜头运动不断适合一镜到底。动作衔接（上一镜未完成动作下一镜继续）就是一镜到底，不要把它写成智能切镜。seamReason 写清依据原稿哪一处或为什么这样选。",
    source.firstFrameRefs.length
      ? "5. 已指定首帧/尾帧参考，只属于第1段：第1段首帧锁定、不切镜，开头与那一帧状态一致（若第1段与上一段的接缝按原稿是一镜到底，图1就是上一段尾帧，其余首帧图不再带入）；后段按各自 seamChoice 编号与承接，不要在智能切镜后段 prompt 里提首帧图。"
      : source.prevSegment
        ? "5. 没有指定首帧画面，且原节点已有上一段：第1段与上一段之间、以及后段每个接缝，都逐个选 seamChoice（第4条）；一镜到底接缝生成前自动取上一段尾帧连图1，智能切镜接缝切新构图、不复刻尾帧。"
        : "5. 没有指定首帧画面：第1段是开场；后段每个接缝逐个选 seamChoice（第4条）；一镜到底接缝生成前自动取上一段尾帧连图1，智能切镜接缝切新构图、不复刻尾帧。",
    "6. 智能切镜接缝还要选切镜类型，写进后一段的 cutType/cutChoiceReason/cutDetail/cutSource。cutType 只能是 hard（普通镜头切换/硬切）、similar（相似衔接）、gaze（视觉衔接/视线引导）、whip（甩镜转场）、occlusion（遮挡转场）之一。一镜到底/开场/首帧锁定段 cutType 填 hard、cutSource 填 model、cutChoiceReason 写不切镜、cutDetail 留空。自动选型：视线有明确落点选 gaze；轮廓/构图/色彩可呼应选 similar；有柱子/门/身体/墙/树/车辆等遮挡物选 occlusion；快节奏追逐/打斗/旅行选 whip；都不沾边选 hard，不要硬凑转场。cutDetail 写名词短语落点（呼应点/视线落点/甩镜方向/遮挡物），hard 留空。",
    "7. 原稿切镜指令优先于自动选型：明确写硬切/直接切/不要转场效果，对应智能切镜接缝必须 cutType=hard、cutSource=brief，不注入转场约束；写了具体切法（如「甩镜切到街道」「遮挡转场」）按该切法、cutSource=brief。全程写法每个智能切镜接缝都照做；只写某一处只管那一处。同一处同时写硬切又写具体转场按硬切。否定写法不算指令，台词里的话不算指令。",
    "8. 每段写明 openingState 和 endingState，并写出相邻接缝需要的首尾状态：一镜到底入接缝 openingState 与上一段 endingState 完全一致（位置、朝向、距镜头距离、镜头高度、镜头运动方向与速度、道具状态）；一镜到底出接缝 endingState 停在可冻结延续状态；智能切镜按切镜类型写呼应点/视线落点/甩动方向/遮挡占满与移开露出，hard 不加转场状态。段内节拍描写要为这些状态留位置。",
    "9. 每段填 internalCuts 段内切镜清单与 noCutIntervals 无切镜区间清单。internalCuts：本段内部每一次切镜一条（atSec段内秒数/beatLabel节拍点/type/reason/detail/source），段内不切镜填空数组；type 只能是 hard/similar/gaze/whip/occlusion/action，选型与原稿优先同第6、7条，action 只能原稿写明时标 brief、不得自动选。每条段内切镜再判断要不要给景别占比锚点（切镜后进入的那个镜头）：scaleSubject=主体名称、scaleMaxWidthPct=该主体宽度占画面宽度的上限百分比、scaleSource=model或brief、scaleReason=依据。为什么要有锚点：实测硬切会让模型把切后镜头当已抵达的新场景重置景别（切前主体不足画面宽1%的极远景，切后第一帧直接变约47%），光写不推近治不了，必须给切后第一帧一个宽度上限。给值规则：原稿明确写了占比（如不超过画面八分之一、占画面宽度12.5%）按原稿换算填、scaleSource=brief；原稿写极远景/远景/人物只是小点/主体很小，给小上限量级（如极远景≤12.5%、远景≤25%），scaleSource=model、scaleReason引用原稿景别词；原稿写切后中景给约50%量级、切后中近景/近景/特写按原稿景别给大上限（近景约70%、特写可留空或约100%），绝不用小占比锚点覆盖原稿的近景/特写；原稿没写景别意图、或切后镜头原稿写了推近/拉近变大、或主体说不清时，四个 scale 字段全留空（不设锚点，预览里用户可补）。锚点是上限不是目标值，不要为了凑数每条都填。prompt 正文不要自己写景别占比锚点句，服务端会按清单注入切镜后第一帧约束。noCutIntervals：本段内一镜到底不切镜的区间一条（startSec/endSec段内秒数/reason/source），没有填空数组；原稿写后10秒一镜到底时，对应段必须标出该区间（如20秒段标10–20秒，source=brief），区间外段内多次切镜正常。一镜到底入接缝的段开头区间从0秒起、一镜到底出接缝的段结尾区间到段尾，服务端会补齐边界区间，但原稿写明的区间你要原样标出。段内切镜不得落在无切镜区间内部：切后是静止长镜头时，无切镜区间从切点秒数起标到段尾（如5秒硬切后静止到30秒标5–30秒），不要标整段把切镜吞掉；原稿自相矛盾时照列清单并在 continuityWarnings 说明，预览会警告且区间内切镜不注入。段内切镜别太密：平均每镜不要不足约2.5秒，原稿要求更密照列。",
    "10. 段内最后一次切镜要与出接缝配合：出接缝智能切镜遮挡/甩镜/相似/视觉时，段内末镜保留遮挡物/甩动/呼应点/视线落点到段尾；出接缝一镜到底时，段尾无切镜区间内不要切镜、保持连续镜头到尾帧。",
    "11. 台词逐字保留，只出现在所属段的 prompt 里，并在该段 dialogue 字段原样写出（没有台词的段 dialogue 留空）；不要改字、不要提前或延后到别的段。",
    "12. 不新增剧情、人物或原稿没有的元素，不改人物与场景设定；原稿含糊处保持含糊。为遮挡/甩镜安排状态只能用原稿已有或场景自然存在的元素。",
    "13. shortTitle 是本段短标题（如「走进车站」），不要带段号和时长。",
    ...(source.cutScan.directives.length
      ? [
          `服务端已从原稿识别到切镜指令：${source.cutScan.directives.map((d) => `「${d.matched}」→${d.type}${d.global ? "（全程）" : d.internal ? "（段内）" : "（接缝）"}`).join("、")}。接缝指令按第7条执行、cutSource 标 brief；段内指令按第9条列入所属段 internalCuts、source 标 brief。`,
        ]
      : []),
    ...(source.seamScan.globalChoice || source.seamScan.hasLocalOneTake || source.seamScan.hasLocalSmart
      ? [
          `服务端已从原稿识别到承接方式指令：${source.seamScan.globalChoice ? `全程${source.seamScan.globalChoice === "one-take" ? "一镜到底" : "智能切镜"}` : [source.seamScan.hasLocalOneTake ? "有局部一镜到底接缝" : "", source.seamScan.hasLocalSmart ? "有局部智能切镜接缝" : ""].filter(Boolean).join("、")}。按第4条执行，seamSource 标 brief；局部混排时不要整链统一。`,
        ]
      : []),
    "",
    ...sharedTail,
  ].join("\n");
}

function finalizeStoryboardSegments(
  raw: RawStoryboardSegment[],
  node: NodeRow,
  source: StoryboardSource,
  mode: StoryboardMode = "smart",
  opts?: { enforceBriefCuts?: boolean },
): StoryboardSegment[] {
  const baseTitle = node.title.trim() || "视频段";
  const enforceBriefCuts = opts?.enforceBriefCuts ?? true;
  const choices = raw.map((seg) =>
    storyboardChoiceFor(seg, mode, source.seamScan, enforceBriefCuts),
  );
  const seams = raw.map((_, i) =>
    storyboardSeamFor(
      i,
      source.firstFrameRefs.length > 0,
      !!source.prevSegment,
      mode,
      choices[i],
    ),
  );
  // Cut type per smart seam into each segment. Planning: a global brief
  // instruction （全程硬切/不要任何转场/全程遮挡…) is forced here even
  // if the model chose otherwise; localised brief instructions were
  // already required by validation to land on their seam. Applying a
  // preview honours the user's preview choices instead.
  const cuts: (CutInfo | null)[] = raw.map((seg, i) => {
    if (seams[i] !== "shot-cut") return null;
    if (enforceBriefCuts && source.cutScan.globalType) {
      const type = source.cutScan.globalType;
      return makeCutInfo({
        type,
        source: "brief",
        reason: `原稿明确要求全程${cutTypeLabel(type, "brief")}，按原稿执行。`,
        detail: seg.cutType === type ? (seg.cutDetail ?? "") : "",
      });
    }
    const type = seg.cutType ?? "hard";
    let cutSource: CutSource = seg.cutSource ?? "model";
    if (
      enforceBriefCuts &&
      cutSource === "brief" &&
      !source.cutScan.types.includes(type)
    ) {
      cutSource = "model";
    }
    const reason = (seg.cutChoiceReason ?? "").trim();
    return makeCutInfo({
      type,
      source: cutSource,
      reason:
        cutSource === "brief" && reason && !reason.includes("原稿")
          ? `原稿明确要求${cutTypeLabel(type, "brief")}：${reason}`
          : reason,
      detail: seg.cutDetail ?? "",
      label: seg.cutLabel ?? undefined,
    });
  });
  // Internal cuts per segment, normalised once so preview, apply and
  // the saved meta all carry the same list. A global hard-cut brief
  // governs internal cuts too; applying a preview honours choices.
  const internalCutsList: InternalCut[][] = raw.map((seg) => {
    const cuts = normalizeInternalCuts(seg.internalCuts);
    if (enforceBriefCuts && source.cutScan.globalType === "hard") {
      return cuts.map((cut) =>
        cut.type === "hard"
          ? makeInternalCut({ ...cut, source: "brief" })
          : makeInternalCut({
              atSec: cut.atSec,
              beatLabel: cut.beatLabel,
              type: "hard",
              reason: "原稿明确要求全程硬切，段内同样硬切、不注入转场约束。",
              source: "brief",
              // The anchor is its own field: brief hard cut kills the
              // transition staging, not the shot-scale ceiling.
              scaleSubject: cut.scaleSubject,
              scaleMaxWidthPct: cut.scaleMaxWidthPct,
              scaleSource: cut.scaleSource,
              scaleReason: cut.scaleReason,
            }),
      );
    }
    return cuts;
  });
  // No-cut intervals per segment: brief/model intervals kept, boundary
  // intervals guaranteed for one-take seams, whole-segment interval
  // when the entry/global choice makes the segment one continuous shot.
  const intervalsList: NoCutInterval[][] = raw.map((seg, i) => {
    const duration = Math.min(seg.durationSec, SEGMENT_LIMIT_SEC);
    let intervals = normalizeNoCutIntervals(seg.noCutIntervals ?? [], duration);
    const incomingOne =
      seams[i] === "one-take" && (i > 0 || !!source.prevSegment);
    const outgoingOne = seams[i + 1] === "one-take";
    const wholeOneTake =
      (enforceBriefCuts && source.seamScan.globalChoice === "one-take") ||
      (mode === "one-take" &&
        (seams[i] === "one-take" || i === 0) &&
        (outgoingOne || i === raw.length - 1) &&
        choices.every((c) => c === "one-take"));
    if (wholeOneTake) {
      intervals = normalizeNoCutIntervals(
        [
          ...intervals,
          {
            startSec: 0,
            endSec: duration,
            reason:
              enforceBriefCuts && source.seamScan.globalChoice === "one-take"
                ? "原稿要求全程一镜到底，本段整段无切镜。"
                : "一镜到底拆段，本段整段无切镜。",
            source:
              enforceBriefCuts && source.seamScan.globalChoice === "one-take"
                ? "brief"
                : "model",
          },
        ],
        duration,
      );
      return intervals;
    }
    intervals = shrinkModelIntervalsAroundCuts(
      intervals,
      internalCutsList[i] ?? [],
    );
    const seamSource = seg.seamSource ?? "model";
    if (incomingOne) {
      intervals = ensureBoundaryNoCutInterval(
        intervals,
        duration,
        "incoming",
        internalCutsList[i] ?? [],
        seamSource === "user" ? "user" : seamSource,
      );
    }
    if (outgoingOne) {
      const nextSource = raw[i + 1]?.seamSource ?? "model";
      intervals = ensureBoundaryNoCutInterval(
        intervals,
        duration,
        "outgoing",
        internalCutsList[i] ?? [],
        nextSource === "user" ? "user" : nextSource,
      );
    }
    return intervals;
  });
  const descriptors: (SeamDescriptor | null)[] = seams.map((seam, i) => ({
    mode: seam,
    cut: cuts[i] ?? null,
  }));
  let cursor = 0;
  let prevEndingState = "";
  return raw.map((seg, i) => {
    const seam = seams[i] ?? "opening";
    const cut = cuts[i] ?? null;
    const outgoing = descriptors[i + 1] ?? null;
    const outgoingCut = outgoing?.mode === "shot-cut" ? outgoing.cut : null;
    const seamLabel = storyboardSeamLabel(
      seam,
      i,
      source.firstFrameRefs.length > 0,
      !!source.prevSegment,
      cut,
    );
    const startSec = cursor;
    cursor += seg.durationSec;
    const internalCuts = internalCutsList[i] ?? [];
    const noCutIntervals = intervalsList[i] ?? [];
    const firstFrameIndex = source.mediaRefs.findIndex(
      (r) => r.source === "direct" && isFirstFrameRef(r),
    );
    const prompt = applySegmentConstraints(seg.prompt.trim(), {
      incoming: descriptors[i] ?? null,
      outgoing,
      internalCuts,
      noCutIntervals,
      firstFrameIndex: firstFrameIndex >= 0 ? firstFrameIndex : undefined,
      openingOneTake: i === 0 && !source.prevSegment && seam === "one-take",
      hasPrevSegment: i > 0 || !!source.prevSegment,
    });
    const short = (seg.shortTitle ?? "").trim().replace(/第\d+段/g, "").trim();
    // A one-take seam opens on the exact state the previous segment
    // ended in — enforced here, not left to the model's wording.
    const openingBase =
      seam === "one-take" && i > 0
        ? stripCutStateNote(prevEndingState)
        : seam === "one-take" &&
            i === 0 &&
            source.prevSegment &&
            parseMeta(source.prevSegment.node.meta).endingState
          ? stripCutStateNote(
              parseMeta(source.prevSegment.node.meta).endingState as string,
            )
          : stripCutStateNote(seg.openingState.trim());
    const openingState = withSeamStateNote(
      openingBase,
      descriptors[i] ?? null,
      "incoming",
    );
    const endingState = withSeamStateNote(
      seg.endingState.trim(),
      outgoing,
      "outgoing",
    );
    prevEndingState = seg.endingState.trim();
    const seamSource: CutSource | null =
      seam === "one-take" || seam === "shot-cut"
        ? enforceBriefCuts && source.seamScan.globalChoice
          ? "brief"
          : (seg.seamSource ?? "model")
        : null;
    const seamReason =
      seam === "one-take" || seam === "shot-cut"
        ? (seg.seamReason ?? "").trim() ||
          (seamSource === "brief"
            ? `原稿明确要求这个接缝${seam === "one-take" ? "一镜到底尾帧承接" : "智能切镜"}，按原稿执行。`
            : mode === "one-take" && seam === "one-take"
              ? "一镜到底拆段默认尾帧承接，可在预览逐接缝改。"
              : seam === "shot-cut"
                ? "智能分镜默认智能切镜，可在预览逐接缝改。"
                : "按原稿内容判断这个接缝一镜到底，可在预览逐接缝改。")
        : null;
    return {
      title: `${baseTitle} · 第${i + 1}段${short ? ` · ${short}` : ""}`.slice(0, 200),
      durationSec: seg.durationSec,
      startSec,
      endSec: cursor,
      cutReason: seg.cutReason.trim(),
      prompt,
      openingState,
      endingState,
      dialogue: seg.dialogue.trim(),
      seamMode: seam,
      seamLabel,
      seamSource,
      seamReason,
      cutType: cut?.type ?? null,
      cutLabel: cut?.label ?? null,
      cutChoiceReason: cut?.reason ?? null,
      cutDetail: cut?.detail ?? null,
      cutSource: cut?.source ?? null,
      internalCuts,
      noCutIntervals,
      internalCutWarnings: internalCutWarningsForSegment({
        segmentIndex: i,
        durationSec: seg.durationSec,
        cuts: internalCuts,
        mode: seam === "one-take" ? "one-take" : "smart",
        outgoingCut,
        endingState,
        prompt,
        noCutIntervals,
        incomingSeamMode: seam,
        outgoingSeamMode: outgoing?.mode ?? null,
      }),
    };
  });
}

// ── 删除撤销/回收站 ─────────────────────────────────────────────────────
//
// Every user deletion except whole-canvas deletion soft-deletes here:
// the entity row keeps its data/media with deletedAt set, a
// deletion_records row remembers what it was and the relationships
// needed to restore it exactly, and the canvas/group/stitch/queue
// lookups all skip deleted rows. Restore is the undo toast and the
// 回收站 list; purge （彻底删除） is the only path that hard-deletes and
// cleans media. Nothing auto-empties the trash.

type EdgeRow = typeof schema.edges.$inferSelect;
type DeletionRecordRow = typeof schema.deletionRecords.$inferSelect;
type DeletionKind = DeletionRecordRow["kind"];

const NODE_KIND_LABEL: Record<NodeRow["kind"], string> = {
  prompt: "提示词",
  reference: "参考图",
  image: "图片",
  video: "视频段",
  note: "便签",
  frame: "分组框",
  character: "人物档案",
};

const deletionPayloadSchema = z
  .object({
    edgeIds: z.array(z.number().int()).max(500).optional(),
    incomingOrders: z
      .array(
        z.object({
          targetId: z.number().int(),
          edges: z
            .array(
              z.object({
                edgeId: z.number().int(),
                sortOrder: z.number().int(),
              }),
            )
            .max(500),
        }),
      )
      .max(500)
      .optional(),
    nodeId: z.number().int().optional(),
    versionNumber: z.number().int().optional(),
    wasCurrent: z.boolean().optional(),
    fallbackCurrentVersionId: z.number().int().nullable().optional(),
    nodeStatusBefore: statusSchema.optional(),
    nodeErrorBefore: z.string().max(2000).optional(),
    modelResponseTextBefore: z.string().max(2000).optional(),
    memberIds: z.array(z.number().int()).max(500).optional(),
    affectedNodeIds: z.array(z.number().int()).max(5000).optional(),
    /** Preset deletions: which kind, and whether it was the check model. */
    presetKind: presetKindSchema.optional(),
    wasVisionSelection: z.boolean().optional(),
    fromId: z.number().int().optional(),
    toId: z.number().int().optional(),
    label: z.string().max(60).optional(),
  })
  .strip();
type DeletionPayload = z.infer<typeof deletionPayloadSchema>;

function parseDeletionPayload(raw: string): DeletionPayload {
  try {
    const parsed = deletionPayloadSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

const deletionResultResponse = z.object({
  ok: z.literal(true),
  trashId: z.number(),
  title: z.string(),
  message: z.string(),
});

const trashDependencyOut = z.object({
  trashId: z.number(),
  kind: z.enum(["node", "edge", "version", "reference_group", "preset"]),
  title: z.string(),
});

const trashItemOut = z.object({
  id: z.number(),
  kind: z.enum(["node", "edge", "version", "reference_group", "preset"]),
  title: z.string(),
  detail: z.string(),
  typeLabel: z.string(),
  canvasId: z.number().nullable(),
  canvasTitle: z.string().nullable(),
  deletedAt: z.string(),
  canRestore: z.boolean(),
  blockedReason: z.string().nullable(),
  dependencies: z.array(trashDependencyOut),
});
type TrashItemOut = z.infer<typeof trashItemOut>;

const restoreDeletionResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  trashId: z.number(),
  kind: z.enum(["node", "edge", "version", "reference_group", "preset"]),
  canvasId: z.number().nullable(),
  nodeId: z.number().nullable(),
  edgeId: z.number().nullable(),
  groupId: z.number().nullable(),
  versionId: z.number().nullable(),
  presetId: z.number().nullable(),
  presetKind: presetKindSchema.nullable(),
  needsDependencyRestore: z.boolean(),
  dependencies: z.array(trashDependencyOut),
});
type RestoreDeletionResult = z.infer<typeof restoreDeletionResponse>;

async function createDeletionRecord(
  ctx: Ctx,
  input: {
    kind: DeletionKind;
    canvasId: number | null;
    entityId: number;
    title: string;
    detail: string;
    payload: DeletionPayload;
  },
): Promise<DeletionRecordRow> {
  const db = ctx.db<typeof schema>();
  const [inserted] = await db
    .insert(schema.deletionRecords)
    .values({
      kind: input.kind,
      canvasId: input.canvasId,
      entityId: input.entityId,
      title: input.title.slice(0, 300),
      detail: input.detail.slice(0, 500),
      payload: JSON.stringify(input.payload),
    })
    .returning();
  if (!inserted) throw new Error("删除记录保存失败，没有删除");
  return inserted;
}

async function getDeletionRecord(
  ctx: Ctx,
  id: number,
): Promise<DeletionRecordRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.deletionRecords)
    .where(eq(schema.deletionRecords.id, id))
    .limit(1);
  return rows[0] ?? null;
}

async function activeIncomingEdges(ctx: Ctx, targetId: number): Promise<EdgeRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.edges)
    .where(
      and(eq(schema.edges.toId, targetId), isNull(schema.edges.deletedAt)),
    )
    .orderBy(asc(schema.edges.sortOrder), asc(schema.edges.id));
}

/** Link-order snapshots for the given targets, taken before a deletion. */
async function snapshotIncomingOrders(
  ctx: Ctx,
  targetIds: Iterable<number>,
): Promise<NonNullable<DeletionPayload["incomingOrders"]>> {
  const snapshots: NonNullable<DeletionPayload["incomingOrders"]> = [];
  for (const targetId of new Set(targetIds)) {
    const edges = await activeIncomingEdges(ctx, targetId);
    if (edges.length > 0) {
      snapshots.push({
        targetId,
        edges: edges.map((e) => ({ edgeId: e.id, sortOrder: e.sortOrder })),
      });
    }
  }
  return snapshots;
}

/**
 * Put restored edges back into a target's incoming order. When nothing
 * else changed since the deletion (the usual undo), the exact original
 * sortOrder values return, so 图1/图2/图3 numbering is byte-identical.
 * When links were added or reordered meanwhile, restored edges slot in
 * relative to their surviving neighbours and the current relative order
 * of everything else is preserved.
 */
async function restoreIncomingOrder(
  ctx: Ctx,
  snapshot: NonNullable<DeletionPayload["incomingOrders"]>[number],
  restoredEdgeIds: ReadonlySet<number>,
) {
  const db = ctx.db<typeof schema>();
  const current = await activeIncomingEdges(ctx, snapshot.targetId);
  const currentIds = current.map((e) => e.id);
  const snapshotIds = snapshot.edges.map((e) => e.edgeId);
  const restoredHere = snapshotIds.filter(
    (id) => restoredEdgeIds.has(id) && currentIds.includes(id),
  );
  if (restoredHere.length === 0) return;
  const survivingCurrent = currentIds.filter((id) => !restoredEdgeIds.has(id));
  const expectedSurviving = snapshotIds.filter((id) => !restoredEdgeIds.has(id));
  const unchanged =
    survivingCurrent.length === expectedSurviving.length &&
    survivingCurrent.every((id, i) => id === expectedSurviving[i]) &&
    currentIds.every(
      (id) => snapshotIds.includes(id) || restoredEdgeIds.has(id),
    );
  if (unchanged) {
    for (const entry of snapshot.edges) {
      if (!currentIds.includes(entry.edgeId)) continue;
      await db
        .update(schema.edges)
        .set({ sortOrder: entry.sortOrder })
        .where(eq(schema.edges.id, entry.edgeId));
    }
    return;
  }
  const result = [...survivingCurrent];
  for (const edgeId of restoredHere) {
    const at = snapshotIds.indexOf(edgeId);
    let insertAt = result.length;
    for (let i = at + 1; i < snapshotIds.length; i++) {
      const nextId = snapshotIds[i];
      if (nextId != null && result.includes(nextId)) {
        insertAt = result.indexOf(nextId);
        break;
      }
    }
    result.splice(insertAt, 0, edgeId);
  }
  for (const [i, edgeId] of result.entries()) {
    await db
      .update(schema.edges)
      .set({ sortOrder: i })
      .where(eq(schema.edges.id, edgeId));
  }
}

/**
 * Bring back the links a restored node participates in. An edge deleted
 * with this node returns once the other endpoint is live; an edge that
 * was skipped when its other endpoint was restored earlier (because
 * this node was still in the trash) returns now. Edges deleted on
 * their own stay deleted until their own undo.
 */
async function restoreEdgesForNode(
  ctx: Ctx,
  nodeId: number,
  currentRecord: DeletionRecordRow,
): Promise<{ restored: number; pending: number }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.edges)
    .where(or(eq(schema.edges.fromId, nodeId), eq(schema.edges.toId, nodeId)));
  const eligible: EdgeRow[] = [];
  let pending = 0;
  for (const edge of rows) {
    if (!edge.deletedAt) continue;
    const otherId = edge.fromId === nodeId ? edge.toId : edge.fromId;
    const other = await getNodeIncludingDeleted(ctx, otherId);
    if (!other) continue;
    let ownedByNodeDeletion = edge.deletionRecordId === currentRecord.id;
    if (!ownedByNodeDeletion && edge.deletionRecordId != null) {
      const owner = await getDeletionRecord(ctx, edge.deletionRecordId);
      ownedByNodeDeletion =
        owner?.kind === "node" && owner.restoredAt != null && !owner.purgedAt;
    }
    if (!ownedByNodeDeletion) continue;
    if (other.deletedAt) {
      pending += 1;
      continue;
    }
    eligible.push(edge);
  }
  if (eligible.length === 0) return { restored: 0, pending };
  const eligibleIds = new Set(eligible.map((e) => e.id));
  for (const edge of eligible) {
    await db
      .update(schema.edges)
      .set({ deletedAt: null, deletionRecordId: null })
      .where(eq(schema.edges.id, edge.id));
  }
  // Order snapshots live on the record(s) that deleted these edges.
  const snapshots = new Map<
    number,
    NonNullable<DeletionPayload["incomingOrders"]>[number]
  >();
  const recordIds = new Set<number>([currentRecord.id]);
  for (const edge of eligible) {
    if (edge.deletionRecordId != null) recordIds.add(edge.deletionRecordId);
  }
  for (const recordId of recordIds) {
    const record =
      recordId === currentRecord.id
        ? currentRecord
        : await getDeletionRecord(ctx, recordId);
    if (!record) continue;
    for (const snapshot of parseDeletionPayload(record.payload)
      .incomingOrders ?? []) {
      if (!snapshots.has(snapshot.targetId)) {
        snapshots.set(snapshot.targetId, snapshot);
      }
    }
  }
  const targets = new Set(eligible.map((e) => e.toId));
  for (const targetId of targets) {
    const snapshot = snapshots.get(targetId);
    if (snapshot) {
      await restoreIncomingOrder(ctx, snapshot, eligibleIds);
    } else {
      await renormalizeIncoming(ctx, targetId);
    }
  }
  return { restored: eligible.length, pending };
}

/** Settle queue places a deleted/purged segment holds; returns queue ids to advance. */
async function settleQueueItemsForNode(
  ctx: Ctx,
  nodeId: number,
): Promise<Set<number>> {
  const db = ctx.db<typeof schema>();
  const queueItems = await db
    .select()
    .from(schema.generationQueueItems)
    .where(eq(schema.generationQueueItems.nodeId, nodeId));
  const affectedQueueIds = new Set<number>();
  for (const item of queueItems) {
    if (item.status === "queued") {
      await updateQueueItem(ctx, item.id, {
        status: "cancelled",
        reason: "这一段的节点已删除，没有启动",
        finishedAt: new Date(),
      });
      affectedQueueIds.add(item.queueId);
    } else if (item.status === "running") {
      await updateQueueItem(ctx, item.id, {
        status: "failed",
        reason: "这一段的节点在生成中被删除，结果没有保存",
        finishedAt: new Date(),
      });
      affectedQueueIds.add(item.queueId);
    } else if (item.status === "waiting") {
      // 一镜到底 waiting segment deleted: it can no longer be carried
      // along by a retry, so settle it instead of leaving a ghost.
      await updateQueueItem(ctx, item.id, {
        status: "cancelled",
        reason: "等待上一段的这一段节点已删除，没有启动",
        finishedAt: new Date(),
      });
    }
  }
  return affectedQueueIds;
}

interface TrashDependencyInfo {
  dependencies: z.infer<typeof trashDependencyOut>[];
  blockedReason: string | null;
}

async function nodeDependency(
  ctx: Ctx,
  nodeId: number,
  what: string,
): Promise<TrashDependencyInfo> {
  const node = await getNodeIncludingDeleted(ctx, nodeId);
  if (!node) {
    return {
      dependencies: [],
      blockedReason: `${what}的节点已被彻底删除，不能恢复，只能彻底删除这一项`,
    };
  }
  if (!node.deletedAt) return { dependencies: [], blockedReason: null };
  if (node.deletionRecordId == null) {
    return {
      dependencies: [],
      blockedReason: `${what}的节点在回收站里但找不到它的恢复记录，先在回收站里处理那个节点`,
    };
  }
  const record = await getDeletionRecord(ctx, node.deletionRecordId);
  if (!record || record.restoredAt || record.purgedAt) {
    return {
      dependencies: [],
      blockedReason: `${what}的节点在回收站里但找不到它的恢复记录，先在回收站里处理那个节点`,
    };
  }
  return {
    dependencies: [
      { trashId: record.id, kind: "node", title: record.title },
    ],
    blockedReason: null,
  };
}

async function trashDependencyInfo(
  ctx: Ctx,
  record: DeletionRecordRow,
): Promise<TrashDependencyInfo> {
  const db = ctx.db<typeof schema>();
  const payload = parseDeletionPayload(record.payload);
  if (record.kind === "edge") {
    const rows = await db
      .select()
      .from(schema.edges)
      .where(eq(schema.edges.id, record.entityId))
      .limit(1);
    const edge = rows[0];
    if (!edge) {
      return {
        dependencies: [],
        blockedReason: "这条连线已被彻底删除，不能恢复",
      };
    }
    if (!edge.deletedAt) {
      return { dependencies: [], blockedReason: "这条连线已经恢复了" };
    }
    const from = await nodeDependency(ctx, edge.fromId, "连线起点");
    const to = await nodeDependency(ctx, edge.toId, "连线终点");
    return {
      dependencies: [...from.dependencies, ...to.dependencies].filter(
        (d, i, all) => all.findIndex((x) => x.trashId === d.trashId) === i,
      ),
      blockedReason: from.blockedReason ?? to.blockedReason,
    };
  }
  if (record.kind === "version") {
    const rows = await db
      .select()
      .from(schema.nodeResultVersions)
      .where(eq(schema.nodeResultVersions.id, record.entityId))
      .limit(1);
    const version = rows[0];
    if (!version) {
      return {
        dependencies: [],
        blockedReason: "这一版已被彻底删除，不能恢复",
      };
    }
    if (!version.deletedAt) {
      return { dependencies: [], blockedReason: "这一版已经恢复了" };
    }
    return nodeDependency(ctx, payload.nodeId ?? version.nodeId, "这一版所属");
  }
  if (record.kind === "node") {
    const node = await getNodeIncludingDeleted(ctx, record.entityId);
    if (!node) {
      return {
        dependencies: [],
        blockedReason: "这个节点已被彻底删除，不能恢复",
      };
    }
    if (!node.deletedAt) {
      return { dependencies: [], blockedReason: "这个节点已经恢复了" };
    }
    return { dependencies: [], blockedReason: null };
  }
  if (record.kind === "reference_group") {
    const rows = await db
      .select()
      .from(schema.referenceGroups)
      .where(eq(schema.referenceGroups.id, record.entityId))
      .limit(1);
    const group = rows[0];
    if (!group) {
      return {
        dependencies: [],
        blockedReason: "这个参考图组已被彻底删除，不能恢复",
      };
    }
    if (!group.deletedAt) {
      return { dependencies: [], blockedReason: "这个参考图组已经恢复了" };
    }
    return { dependencies: [], blockedReason: null };
  }
  const rows = await db
    .select()
    .from(schema.imageModelPresets)
    .where(eq(schema.imageModelPresets.id, record.entityId))
    .limit(1);
  const preset = rows[0];
  if (!preset) {
    return {
      dependencies: [],
      blockedReason: "这个预设已被彻底删除，不能恢复",
    };
  }
  if (!preset.deletedAt) {
    return { dependencies: [], blockedReason: "这个预设已经恢复了" };
  }
  return { dependencies: [], blockedReason: null };
}

function trashTypeLabel(record: DeletionRecordRow): string {
  if (record.kind === "node") return "节点";
  if (record.kind === "edge") return "连线";
  if (record.kind === "version") return "结果版本";
  if (record.kind === "reference_group") return "参考图组";
  const presetKind = parseDeletionPayload(record.payload).presetKind;
  return presetKind ? `预设${PRESET_KIND_LABEL[presetKind]}模型` : "预设模型";
}

async function toTrashItemOut(
  ctx: Ctx,
  record: DeletionRecordRow,
  canvasTitleById: Map<number, string>,
): Promise<TrashItemOut> {
  const info = await trashDependencyInfo(ctx, record);
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    detail: record.detail,
    typeLabel: trashTypeLabel(record),
    canvasId: record.canvasId,
    canvasTitle:
      record.canvasId != null
        ? (canvasTitleById.get(record.canvasId) ?? "已删除的画布")
        : "全部画布共用",
    deletedAt: record.createdAt.toISOString(),
    canRestore: info.blockedReason == null,
    blockedReason: info.blockedReason,
    dependencies: info.dependencies,
  };
}

function restoreResultBase(
  record: DeletionRecordRow,
): Omit<RestoreDeletionResult, "ok" | "message"> {
  return {
    trashId: record.id,
    kind: record.kind,
    canvasId: record.canvasId,
    nodeId: null,
    edgeId: null,
    groupId: null,
    versionId: null,
    presetId: null,
    presetKind: null,
    needsDependencyRestore: false,
    dependencies: [],
  };
}

async function markRecordRestored(ctx: Ctx, recordId: number) {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.deletionRecords)
    .set({ restoredAt: new Date() })
    .where(eq(schema.deletionRecords.id, recordId));
}

async function markRecordPurged(ctx: Ctx, recordId: number) {
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.deletionRecords)
    .set({ purgedAt: new Date() })
    .where(eq(schema.deletionRecords.id, recordId));
}

/**
 * Restore one trash entry. Caller holds the queue lock. With
 * restoreDependencies=false an entry whose endpoint/owner node is also
 * in the trash reports needsDependencyRestore instead of creating a
 * dangling link; with true those nodes come back first, then the entry.
 */
async function restoreDeletionRecord(
  ctx: Ctx,
  record: DeletionRecordRow,
  restoreDependencies: boolean,
): Promise<RestoreDeletionResult> {
  const db = ctx.db<typeof schema>();
  const base = restoreResultBase(record);
  if (record.purgedAt) {
    return {
      ...base,
      ok: false,
      message: `「${record.title}」已被彻底删除，不能恢复`,
    };
  }
  if (record.restoredAt) {
    return { ...base, ok: true, message: `「${record.title}」已经恢复了` };
  }
  const info = await trashDependencyInfo(ctx, record);
  if (info.blockedReason) {
    return { ...base, ok: false, message: info.blockedReason };
  }
  if (info.dependencies.length > 0 && !restoreDependencies) {
    const names = info.dependencies.map((d) => `「${d.title}」`).join("、");
    return {
      ...base,
      ok: false,
      needsDependencyRestore: true,
      dependencies: info.dependencies,
      message:
        record.kind === "edge"
          ? `这条连线的端点节点${names}也在回收站里，先恢复节点，或一并恢复节点和连线，不会恢复出悬空连线`
          : `这一版所属的节点${names}也在回收站里，先恢复节点，或一并恢复节点和这一版`,
    };
  }
  for (const dependency of info.dependencies) {
    const depRecord = await getDeletionRecord(ctx, dependency.trashId);
    if (depRecord && !depRecord.restoredAt && !depRecord.purgedAt) {
      const depResult = await restoreDeletionRecord(ctx, depRecord, true);
      if (!depResult.ok) return { ...base, ok: false, message: depResult.message };
    }
  }
  const payload = parseDeletionPayload(record.payload);

  if (record.kind === "node") {
    const node = await getNodeIncludingDeleted(ctx, record.entityId);
    if (!node || !node.deletedAt) {
      return { ...base, ok: false, message: "这个节点已经不在回收站里了" };
    }
    await db
      .update(schema.nodes)
      .set({ deletedAt: null, deletionRecordId: null })
      .where(eq(schema.nodes.id, node.id));
    const edges = await restoreEdgesForNode(ctx, node.id, record);
    await markRecordRestored(ctx, record.id);
    await touchCanvas(ctx, node.canvasId);
    const versionCount = (await versionsOf(ctx, node.id)).length;
    return {
      ...base,
      ok: true,
      canvasId: node.canvasId,
      nodeId: node.id,
      message: `已恢复${NODE_KIND_LABEL[node.kind]}「${node.title || NODE_KIND_LABEL[node.kind]}」：位置、尺寸、正文和媒体都回来了${versionCount > 0 ? `，${versionCount}版结果历史完整` : ""}${edges.restored > 0 ? `，${edges.restored}条连线按原顺序恢复` : ""}${edges.pending > 0 ? `；还有${edges.pending}条连线连着回收站里的节点，恢复那些节点后会自动接回` : ""}。不会自动重新入队生成`,
    };
  }

  if (record.kind === "edge") {
    const rows = await db
      .select()
      .from(schema.edges)
      .where(eq(schema.edges.id, record.entityId))
      .limit(1);
    const edge = rows[0];
    if (!edge || !edge.deletedAt) {
      return { ...base, ok: false, message: "这条连线已经不在回收站里了" };
    }
    // A live identical link created meanwhile merges with the restored
    // one: it takes the original label and original place in the order.
    const pairRows = await db
      .select()
      .from(schema.edges)
      .where(
        and(
          eq(schema.edges.fromId, edge.fromId),
          eq(schema.edges.toId, edge.toId),
        ),
      );
    const duplicate = pairRows.find((e) => e.id !== edge.id && !e.deletedAt);
    let restoredEdgeId = edge.id;
    if (duplicate) {
      await db
        .update(schema.edges)
        .set({ label: edge.label })
        .where(eq(schema.edges.id, duplicate.id));
      await db.delete(schema.edges).where(eq(schema.edges.id, edge.id));
      restoredEdgeId = duplicate.id;
      // Rewrite the snapshot to name the surviving row.
      for (const snapshot of payload.incomingOrders ?? []) {
        for (const entry of snapshot.edges) {
          if (entry.edgeId === edge.id) entry.edgeId = duplicate.id;
        }
      }
    } else {
      await db
        .update(schema.edges)
        .set({ deletedAt: null, deletionRecordId: null })
        .where(eq(schema.edges.id, edge.id));
    }
    for (const snapshot of payload.incomingOrders ?? []) {
      await restoreIncomingOrder(ctx, snapshot, new Set([restoredEdgeId]));
    }
    await markRecordRestored(ctx, record.id);
    if (record.canvasId != null) await touchCanvas(ctx, record.canvasId);
    return {
      ...base,
      ok: true,
      edgeId: restoredEdgeId,
      message: `已恢复连线${record.title}${edge.label ? `（${edge.label}）` : ""}，顺序编号回到原位`,
    };
  }

  if (record.kind === "version") {
    const rows = await db
      .select()
      .from(schema.nodeResultVersions)
      .where(eq(schema.nodeResultVersions.id, record.entityId))
      .limit(1);
    const version = rows[0];
    if (!version || !version.deletedAt) {
      return { ...base, ok: false, message: "这一版已经不在回收站里了" };
    }
    const node = await getNodeIncludingDeleted(ctx, version.nodeId);
    if (!node || node.deletedAt) {
      return {
        ...base,
        ok: false,
        message: "这一版所属的节点还在回收站里，先恢复节点再恢复这一版",
      };
    }
    await db
      .update(schema.nodeResultVersions)
      .set({ deletedAt: null, deletionRecordId: null })
      .where(eq(schema.nodeResultVersions.id, version.id));
    let becameCurrent = false;
    if (
      payload.wasCurrent &&
      node.currentVersionId === (payload.fallbackCurrentVersionId ?? null) &&
      node.status !== "generating"
    ) {
      const meta = parseMeta(node.meta);
      await db
        .update(schema.nodes)
        .set({
          blobKey: version.blobKey,
          contentType: version.contentType,
          currentVersionId: version.id,
          status: payload.nodeStatusBefore ?? "done",
          meta: JSON.stringify({
            ...meta,
            error: payload.nodeErrorBefore,
            modelResponseText:
              payload.modelResponseTextBefore ?? meta.modelResponseText,
          }),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, node.id));
      becameCurrent = true;
    }
    await markRecordRestored(ctx, record.id);
    await touchCanvas(ctx, node.canvasId);
    return {
      ...base,
      ok: true,
      canvasId: node.canvasId,
      nodeId: node.id,
      versionId: version.id,
      message: becameCurrent
        ? `已恢复「${node.title || "节点"}」第${version.versionNumber}版，并设回当前版`
        : `已恢复「${node.title || "节点"}」第${version.versionNumber}版到版本历史，当前版不变`,
    };
  }

  if (record.kind === "reference_group") {
    const rows = await db
      .select()
      .from(schema.referenceGroups)
      .where(eq(schema.referenceGroups.id, record.entityId))
      .limit(1);
    const group = rows[0];
    if (!group || !group.deletedAt) {
      return { ...base, ok: false, message: "这个参考图组已经不在回收站里了" };
    }
    await db
      .update(schema.referenceGroups)
      .set({ deletedAt: null, deletionRecordId: null, updatedAt: new Date() })
      .where(eq(schema.referenceGroups.id, group.id));
    const memberRows = await db
      .select()
      .from(schema.referenceGroupMembers)
      .where(eq(schema.referenceGroupMembers.groupId, group.id));
    let restoredMembers = 0;
    for (const member of memberRows) {
      if (
        member.deletedAt &&
        (member.deletionRecordId === record.id ||
          (payload.memberIds ?? []).includes(member.id))
      ) {
        await db
          .update(schema.referenceGroupMembers)
          .set({ deletedAt: null, deletionRecordId: null })
          .where(eq(schema.referenceGroupMembers.id, member.id));
        restoredMembers += 1;
      }
    }
    await markRecordRestored(ctx, record.id);
    await touchCanvas(ctx, group.canvasId);
    return {
      ...base,
      ok: true,
      canvasId: group.canvasId,
      groupId: group.id,
      message: `已恢复参考图组「${group.title}」${restoredMembers > 0 ? `，${restoredMembers}个成员按原顺序回来` : ""}；成员节点若还在回收站，组里会显示缺失，恢复节点后自动变回正常`,
    };
  }

  // preset
  const rows = await db
    .select()
    .from(schema.imageModelPresets)
    .where(eq(schema.imageModelPresets.id, record.entityId))
    .limit(1);
  const preset = rows[0];
  if (!preset || !preset.deletedAt) {
    return { ...base, ok: false, message: "这个预设已经不在回收站里了" };
  }
  await db
    .update(schema.imageModelPresets)
    .set({ deletedAt: null, deletionRecordId: null, updatedAt: new Date() })
    .where(eq(schema.imageModelPresets.id, preset.id));
  let reassigned = 0;
  let visionSelectionRestored = false;
  if (
    preset.kind === "vision" &&
    payload.wasVisionSelection &&
    (await getConsistencyVisionPresetId(ctx)) == null
  ) {
    await setConsistencyVisionPresetId(ctx, preset.id);
    visionSelectionRestored = true;
  }
  for (const nodeId of payload.affectedNodeIds ?? []) {
    const node = await getNodeIncludingDeleted(ctx, nodeId);
    if (!node) continue;
    const meta = parseMeta(node.meta);
    if (meta.imageModelPresetId == null) {
      await db
        .update(schema.nodes)
        .set({
          meta: JSON.stringify({ ...meta, imageModelPresetId: preset.id }),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, node.id));
      reassigned += 1;
    }
  }
  await markRecordRestored(ctx, record.id);
  return {
    ...base,
    ok: true,
    presetId: preset.id,
    presetKind: preset.kind,
    message:
      preset.kind === "vision"
        ? `已恢复视觉预设「${preset.name}」${visionSelectionRestored ? "，一致性检查重新选回它" : ""}`
        : `已恢复预设「${preset.name}」${reassigned > 0 ? `，${reassigned}个图片节点重新选回它` : ""}`,
  };
}

/**
 * 彻底删除 one trash entry: hard-delete the entity (and, for a node, its
 * links and every version incl. individually trashed ones, whose trash
 * entries are settled as purged) and only then clean media nothing else
 * references. Caller holds the queue lock; returns queues to advance.
 */
async function purgeDeletionRecord(
  ctx: Ctx,
  record: DeletionRecordRow,
): Promise<{ message: string; advanceQueueIds: Set<number> }> {
  const db = ctx.db<typeof schema>();
  if (record.purgedAt) {
    return {
      message: `「${record.title}」已经彻底删除了`,
      advanceQueueIds: new Set(),
    };
  }
  if (record.restoredAt) {
    throw new Error(`「${record.title}」已经恢复，不在回收站里，不能彻底删除`);
  }
  const blobKeys = new Set<string>();
  let advanceQueueIds = new Set<number>();

  if (record.kind === "node") {
    const node = await getNodeIncludingDeleted(ctx, record.entityId);
    advanceQueueIds = await settleQueueItemsForNode(ctx, record.entityId);
    const edgeRows = await db
      .select()
      .from(schema.edges)
      .where(
        or(
          eq(schema.edges.fromId, record.entityId),
          eq(schema.edges.toId, record.entityId),
        ),
      );
    const versionRows = await allVersionsOf(ctx, record.entityId);
    if (node?.blobKey) blobKeys.add(node.blobKey);
    for (const v of versionRows) blobKeys.add(v.blobKey);
    // Individually trashed links/versions of this node die with it.
    const related = await db
      .select()
      .from(schema.deletionRecords)
      .where(
        and(
          isNull(schema.deletionRecords.restoredAt),
          isNull(schema.deletionRecords.purgedAt),
        ),
      );
    const edgeIds = new Set(edgeRows.map((e) => e.id));
    const versionIds = new Set(versionRows.map((v) => v.id));
    for (const other of related) {
      if (other.id === record.id) continue;
      if (
        (other.kind === "edge" && edgeIds.has(other.entityId)) ||
        (other.kind === "version" && versionIds.has(other.entityId))
      ) {
        await markRecordPurged(ctx, other.id);
      }
    }
    const targets = new Set(
      edgeRows.map((e) => e.toId).filter((id) => id !== record.entityId),
    );
    for (const edge of edgeRows) {
      await db.delete(schema.edges).where(eq(schema.edges.id, edge.id));
    }
    for (const version of versionRows) {
      await db
        .delete(schema.nodeResultVersions)
        .where(eq(schema.nodeResultVersions.id, version.id));
    }
    await db.delete(schema.nodes).where(eq(schema.nodes.id, record.entityId));
    for (const targetId of targets) await renormalizeIncoming(ctx, targetId);
    if (record.canvasId != null) await touchCanvas(ctx, record.canvasId);
  } else if (record.kind === "edge") {
    await db.delete(schema.edges).where(eq(schema.edges.id, record.entityId));
    if (record.canvasId != null) await touchCanvas(ctx, record.canvasId);
  } else if (record.kind === "version") {
    const rows = await db
      .select()
      .from(schema.nodeResultVersions)
      .where(eq(schema.nodeResultVersions.id, record.entityId))
      .limit(1);
    const version = rows[0];
    if (version) {
      blobKeys.add(version.blobKey);
      const node = await getNodeIncludingDeleted(ctx, version.nodeId);
      if (node && node.currentVersionId === version.id) {
        const remaining = (await versionsOf(ctx, node.id)).filter(
          (v) => v.id !== version.id,
        );
        const next = remaining[remaining.length - 1];
        await db
          .update(schema.nodes)
          .set(
            next
              ? {
                  blobKey: next.blobKey,
                  contentType: next.contentType,
                  currentVersionId: next.id,
                  status: "done" as const,
                  updatedAt: new Date(),
                }
              : {
                  blobKey: null,
                  contentType: null,
                  currentVersionId: null,
                  status: "draft" as const,
                  updatedAt: new Date(),
                },
          )
          .where(eq(schema.nodes.id, node.id));
      }
      await db
        .delete(schema.nodeResultVersions)
        .where(eq(schema.nodeResultVersions.id, version.id));
      await touchCanvas(ctx, node?.canvasId ?? record.canvasId ?? 0).catch(
        () => undefined,
      );
    }
  } else if (record.kind === "reference_group") {
    await db
      .delete(schema.referenceGroupMembers)
      .where(eq(schema.referenceGroupMembers.groupId, record.entityId));
    await db
      .delete(schema.referenceGroups)
      .where(eq(schema.referenceGroups.id, record.entityId));
    if (record.canvasId != null) await touchCanvas(ctx, record.canvasId);
  } else {
    // preset: clear any lingering selection, then drop the row + key.
    const nodeRows = await db.select().from(schema.nodes);
    for (const row of nodeRows) {
      const meta = parseMeta(row.meta);
      if (meta.imageModelPresetId === record.entityId) {
        await db
          .update(schema.nodes)
          .set({
            meta: JSON.stringify({ ...meta, imageModelPresetId: undefined }),
            updatedAt: new Date(),
          })
          .where(eq(schema.nodes.id, row.id));
      }
    }
    if ((await getConsistencyVisionPresetId(ctx)) === record.entityId) {
      await setConsistencyVisionPresetId(ctx, null);
    }
    await db
      .delete(schema.imageModelPresets)
      .where(eq(schema.imageModelPresets.id, record.entityId));
  }

  await markRecordPurged(ctx, record.id);
  for (const key of blobKeys) await deleteBlobIfUnreferenced(ctx, key);
  return {
    message: `已彻底删除「${record.title}」，不能再恢复${blobKeys.size > 0 ? "，它独占的媒体文件已清理" : ""}`,
    advanceQueueIds,
  };
}

const okResponse = z.object({ ok: z.literal(true) });

/** Generation start/finish result; version fields name the saved result version. */
const generationResponse = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  // Preset replies only: how many images came back (extras were
  // placed in new image nodes beside the generating node).
  imageCount: z.number().int().optional(),
  // The version this result was saved as on the generating node.
  versionNumber: z.number().int().optional(),
  versionCount: z.number().int().optional(),
  // 一镜到底 manual start: what happened to the previous segment's
  // tail frame before this segment started （已自动取…连作图1 / 已按当前版更新）.
  tailFrameNote: z.string().optional(),
});

const uploadResponse = z.object({
  ok: z.literal(true),
  versionNumber: z.number().int().optional(),
  versionCount: z.number().int().optional(),
});

/** What the built-in vision model returns for one manual consistency check. */
const inferenceConsistencySchema = z.object({
  summary: z.string().max(400),
  items: z
    .array(
      z.object({
        key: z.enum(["face", "outfit", "background", "prohibitions"]),
        status: consistencyStatusSchema,
        note: z.string().max(400),
      }),
    )
    .min(1)
    .max(4),
});

// ── Preset CRUD shared by image and vision presets ────────────────────────
// Same experience for both kinds: incomplete drafts can be saved, editing
// with a blank key keeps the saved key, duplicate copies the key
// server-side only, and deletion is a soft delete into the trash (image
// presets clear node selections, the vision preset clears the global
// consistency-check selection; restore puts them back when nothing else
// was chosen meanwhile).

function defaultPresetName(kind: PresetKind): string {
  return kind === "vision" ? "我的视觉模型" : "我的生图模型";
}

interface PresetWriteArgs {
  name: string;
  endpoint: string;
  model: string;
  apiKey?: string;
  protocol: z.infer<typeof presetProtocolSchema>;
}

async function createPreset(
  ctx: Ctx,
  kind: PresetKind,
  args: PresetWriteArgs,
): Promise<PresetRow> {
  const badEndpoint = endpointError(args.endpoint);
  if (badEndpoint) throw new Error(badEndpoint);
  const db = ctx.db<typeof schema>();
  const [inserted] = await db
    .insert(schema.imageModelPresets)
    .values({
      kind,
      name: args.name || defaultPresetName(kind),
      endpoint: args.endpoint,
      model: args.model,
      apiKey: args.apiKey?.trim() ?? "",
      protocol: args.protocol,
    })
    .returning();
  if (!inserted) throw new Error("保存预设失败");
  ctx.invalidateQueries();
  return inserted;
}

async function updatePreset(
  ctx: Ctx,
  kind: PresetKind,
  args: PresetWriteArgs & { id: number; clearApiKey?: boolean },
): Promise<PresetRow> {
  const existing = await getPreset(ctx, args.id, kind);
  if (!existing) throw new Error("这个预设不存在，可能已被删除");
  const badEndpoint = endpointError(args.endpoint);
  if (badEndpoint) throw new Error(badEndpoint);
  const apiKey = args.clearApiKey
    ? ""
    : args.apiKey?.trim()
      ? args.apiKey.trim()
      : existing.apiKey;
  const db = ctx.db<typeof schema>();
  const [updated] = await db
    .update(schema.imageModelPresets)
    .set({
      name: args.name || defaultPresetName(kind),
      endpoint: args.endpoint,
      model: args.model,
      apiKey,
      protocol: args.protocol,
      updatedAt: new Date(),
    })
    .where(eq(schema.imageModelPresets.id, args.id))
    .returning();
  if (!updated) throw new Error("保存预设失败");
  ctx.invalidateQueries();
  return updated;
}

async function duplicatePreset(
  ctx: Ctx,
  kind: PresetKind,
  id: number,
): Promise<PresetRow> {
  const existing = await getPreset(ctx, id, kind);
  if (!existing) throw new Error("这个预设不存在，可能已被删除");
  const db = ctx.db<typeof schema>();
  const [inserted] = await db
    .insert(schema.imageModelPresets)
    .values({
      kind,
      name: `${existing.name || defaultPresetName(kind)} 副本`.slice(0, 80),
      endpoint: existing.endpoint,
      model: existing.model,
      apiKey: existing.apiKey,
      protocol: existing.protocol,
    })
    .returning();
  if (!inserted) throw new Error("复制预设失败");
  ctx.invalidateQueries();
  return inserted;
}

async function deletePreset(
  ctx: Ctx,
  kind: PresetKind,
  id: number,
): Promise<z.infer<typeof deletionResultResponse>> {
  return withQueueLock(async () => {
    const existing = await getPreset(ctx, id, kind);
    if (!existing) throw new Error("这个预设不存在，可能已被删除");
    const db = ctx.db<typeof schema>();
    const nodeRows = kind === "image" ? await db.select().from(schema.nodes) : [];
    const affected = nodeRows.filter(
      (row) => parseMeta(row.meta).imageModelPresetId === id,
    );
    const wasVisionSelection =
      kind === "vision" &&
      (await getConsistencyVisionPresetId(ctx)) === id;
    const record = await createDeletionRecord(ctx, {
      kind: "preset",
      canvasId: null,
      entityId: existing.id,
      title: existing.name || defaultPresetName(kind),
      detail: `预设${PRESET_KIND_LABEL[kind]}模型 · ${existing.model || "未填模型名"}`,
      payload: {
        presetKind: kind,
        affectedNodeIds: affected.map((n) => n.id),
        wasVisionSelection,
      },
    });
    for (const row of affected) {
      const meta = parseMeta(row.meta);
      await db
        .update(schema.nodes)
        .set({
          meta: JSON.stringify({ ...meta, imageModelPresetId: undefined }),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, row.id));
    }
    if (wasVisionSelection) {
      await setConsistencyVisionPresetId(ctx, null);
    }
    await db
      .update(schema.imageModelPresets)
      .set({ deletedAt: new Date(), deletionRecordId: record.id })
      .where(eq(schema.imageModelPresets.id, id));
    ctx.invalidateQueries();
    return {
      ok: true as const,
      trashId: record.id,
      title: record.title,
      message:
        kind === "vision"
          ? `已删除视觉预设「${record.title}」，已进回收站，可撤销恢复${wasVisionSelection ? "；一致性检查已回到自带视觉模型" : ""}`
          : `已删除预设「${record.title}」，已进回收站，可撤销恢复；用它的图片节点已回到自带模型`,
    };
  });
}

export const Actions = {
  listCanvases: defineAction({
    description: "Lists every saved canvas with its node count and last-modified time.",
    request: z.object({}),
    response: z.object({ canvases: z.array(canvasOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const canvasRows = await db
        .select()
        .from(schema.canvases)
        .orderBy(asc(schema.canvases.id));
      const nodeRows = await db
        .select({
          canvasId: schema.nodes.canvasId,
          kind: schema.nodes.kind,
          deletedAt: schema.nodes.deletedAt,
        })
        .from(schema.nodes);
      return {
        canvases: canvasRows.map((c) => ({
          id: c.id,
          title: c.title,
          nodeCount: nodeRows.filter(
            (n) => n.canvasId === c.id && n.kind !== "frame" && !n.deletedAt,
          ).length,
          updatedAt: c.updatedAt.toISOString(),
        })),
      };
    },
  }),

  createCanvas: defineAction({
    description: "Creates a new blank canvas and saves it alongside the existing ones; existing canvases are untouched.",
    request: z.object({ title: z.string().trim().max(80).optional().default("") }),
    response: z.object({ id: z.number(), title: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select({ title: schema.canvases.title }).from(schema.canvases);
      let title = args.title;
      if (!title) {
        title = "新画布";
        let n = 2;
        while (existing.some((c) => c.title === title)) title = `新画布 ${n++}`;
      }
      const [inserted] = await db
        .insert(schema.canvases)
        .values({ title })
        .returning({ id: schema.canvases.id });
      if (!inserted) throw new Error("新建画布失败");
      ctx.invalidateQueries();
      return { id: inserted.id, title };
    },
  }),

  renameCanvas: defineAction({
    description: "Renames a saved canvas.",
    request: z.object({ id: z.number().int(), title: z.string().trim().min(1).max(80) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await resolveCanvas(ctx, args.id);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.canvases)
        .set({ title: args.title, updatedAt: new Date() })
        .where(eq(schema.canvases.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  duplicateCanvas: defineAction({
    description: "Copies a canvas with its live nodes, links, media, and result version history into a new saved canvas; trash-held items stay only on the original. Version media files are shared, so purging a version on one copy never removes a file the other copy still uses.",
    request: z.object({ id: z.number().int() }),
    response: z.object({ id: z.number(), title: z.string() }),
    async handler(ctx, args) {
      const source = await resolveCanvas(ctx, args.id);
      const db = ctx.db<typeof schema>();
      const title = `${source.title} 副本`.slice(0, 80);
      const [inserted] = await db
        .insert(schema.canvases)
        .values({ title })
        .returning({ id: schema.canvases.id });
      if (!inserted) throw new Error("复制画布失败");
      const nodeRows = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, args.id))
          .orderBy(asc(schema.nodes.id))
      ).filter((n) => !n.deletedAt);
      const idMap = new Map<number, number>();
      for (const row of nodeRows) {
        const [copy] = await db
          .insert(schema.nodes)
          .values({
            canvasId: inserted.id,
            kind: row.kind,
            title: row.title,
            body: row.body,
            x: row.x,
            y: row.y,
            w: row.w,
            h: row.h,
            z: row.z,
            // A generation in flight belongs to the original node only.
            status: row.status === "generating" ? (row.blobKey ? "done" : "draft") : row.status,
            blobKey: row.blobKey,
            contentType: row.contentType,
            resultVersionSeq: row.resultVersionSeq,
            meta: (() => {
              const m = parseMeta(row.meta);
              const remapped: Meta = { ...m };
              let changed = false;
              if (m.frameOf != null && idMap.has(m.frameOf)) {
                remapped.frameOf = idMap.get(m.frameOf);
                changed = true;
              }
              // A copied 拼接成片 keeps pointing at the copied segments,
              // so re-exporting the copied chain updates the copied
              // output instead of creating a second one.
              if (m.stitchedFrom && m.stitchedFrom.length > 0) {
                remapped.stitchedFrom = m.stitchedFrom.map((s) => ({
                  ...s,
                  nodeId: idMap.get(s.nodeId) ?? s.nodeId,
                }));
                remapped.stitchChainKey = remapped.stitchedFrom
                  .map((s) => s.nodeId)
                  .join("-");
                changed = true;
              }
              return changed ? JSON.stringify(remapped) : row.meta;
            })(),
          })
          .returning({ id: schema.nodes.id });
        if (copy) idMap.set(row.id, copy.id);
      }
      // Second pass with the complete id map: a tail frame copied
      // before its source segment (or a 拼接成片 copied before a
      // segment) still points at the copied nodes, so one-take tail
      // state and stitch re-export work on the copy.
      for (const row of nodeRows) {
        const copyId = idMap.get(row.id);
        if (copyId == null) continue;
        const m = parseMeta(row.meta);
        const remapped: Meta = { ...m };
        let changed = false;
        if (m.frameOf != null && idMap.has(m.frameOf)) {
          remapped.frameOf = idMap.get(m.frameOf);
          changed = remapped.frameOf !== m.frameOf;
        }
        if (m.stitchedFrom && m.stitchedFrom.length > 0) {
          remapped.stitchedFrom = m.stitchedFrom.map((s) => ({
            ...s,
            nodeId: idMap.get(s.nodeId) ?? s.nodeId,
          }));
          remapped.stitchChainKey = remapped.stitchedFrom
            .map((s) => s.nodeId)
            .join("-");
          changed =
            changed ||
            remapped.stitchChainKey !== m.stitchChainKey ||
            remapped.stitchedFrom.some(
              (s, i) => s.nodeId !== m.stitchedFrom?.[i]?.nodeId,
            );
        }
        if (changed) {
          await db
            .update(schema.nodes)
            .set({ meta: JSON.stringify(remapped) })
            .where(eq(schema.nodes.id, copyId));
        }
      }
      // Result version history travels with the copy: same version
      // numbers, method/model/time, current version remapped to the
      // copied row. Media blobs are shared between the two canvases.
      for (const row of nodeRows) {
        const copyId = idMap.get(row.id);
        if (copyId == null) continue;
        let currentCopyId: number | null = null;
        for (const version of await versionsOf(ctx, row.id)) {
          const [versionCopy] = await db
            .insert(schema.nodeResultVersions)
            .values({
              nodeId: copyId,
              versionNumber: version.versionNumber,
              blobKey: version.blobKey,
              contentType: version.contentType,
              method: version.method,
              modelName: version.modelName,
              consistencyCheck: version.consistencyCheck,
              consistencyCheckedAt: version.consistencyCheckedAt,
              // 生成参数快照 travels with the copy, node ids remapped
              // to the copied nodes so 按参数新建 works on the copy.
              generationParams: remapGenerationParams(
                version.generationParams,
                idMap,
                inserted.id,
              ),
              createdAt: version.createdAt,
            })
            .returning({ id: schema.nodeResultVersions.id });
          if (versionCopy && version.id === row.currentVersionId) {
            currentCopyId = versionCopy.id;
          }
        }
        if (currentCopyId != null) {
          await db
            .update(schema.nodes)
            .set({ currentVersionId: currentCopyId })
            .where(eq(schema.nodes.id, copyId));
        }
      }
      const edgeRows = (
        await db.select().from(schema.edges).orderBy(asc(schema.edges.id))
      ).filter((e) => !e.deletedAt);
      for (const edge of edgeRows) {
        const fromId = idMap.get(edge.fromId);
        const toId = idMap.get(edge.toId);
        if (fromId != null && toId != null) {
          await insertEdge(ctx, fromId, toId, edge.label, edge.sortOrder);
        }
      }
      // Reference groups travel with the canvas, members remapped to the
      // copied nodes; a member whose node was already missing stays
      // missing (same snapshot) on the copy.
      const groupRows = (
        await db
          .select()
          .from(schema.referenceGroups)
          .where(eq(schema.referenceGroups.canvasId, args.id))
          .orderBy(asc(schema.referenceGroups.id))
      ).filter((g) => !g.deletedAt);
      for (const group of groupRows) {
        const [groupCopy] = await db
          .insert(schema.referenceGroups)
          .values({ canvasId: inserted.id, title: group.title })
          .returning({ id: schema.referenceGroups.id });
        if (!groupCopy) continue;
        for (const member of await groupMembers(ctx, group.id)) {
          await db.insert(schema.referenceGroupMembers).values({
            groupId: groupCopy.id,
            nodeId: idMap.get(member.nodeId) ?? member.nodeId,
            sortOrder: member.sortOrder,
            titleSnapshot: member.titleSnapshot,
            roleSnapshot: member.roleSnapshot,
          });
        }
      }
      ctx.invalidateQueries();
      return { id: inserted.id, title };
    },
  }),

  deleteCanvas: defineAction({
    description: "Permanently deletes a whole canvas with all its nodes, links, trash-held items belonging to it, and media that no other canvas uses. This is NOT undoable and does not go to the trash. The last canvas cannot be deleted.",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await resolveCanvas(ctx, args.id);
      const db = ctx.db<typeof schema>();
      const all = await db.select({ id: schema.canvases.id }).from(schema.canvases);
      if (all.length <= 1) throw new Error("至少保留一张画布");
      const nodeRows = await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.canvasId, args.id));
      const nodeIds = new Set(nodeRows.map((n) => n.id));
      const edgeRows = await db.select().from(schema.edges);
      for (const edge of edgeRows) {
        if (nodeIds.has(edge.fromId) || nodeIds.has(edge.toId)) {
          await db.delete(schema.edges).where(eq(schema.edges.id, edge.id));
        }
      }
      const groupRows = await db
        .select({ id: schema.referenceGroups.id })
        .from(schema.referenceGroups)
        .where(eq(schema.referenceGroups.canvasId, args.id));
      for (const group of groupRows) {
        await db
          .delete(schema.referenceGroupMembers)
          .where(eq(schema.referenceGroupMembers.groupId, group.id));
      }
      await db
        .delete(schema.referenceGroups)
        .where(eq(schema.referenceGroups.canvasId, args.id));
      const versionRows =
        nodeRows.length > 0
          ? await db
              .select()
              .from(schema.nodeResultVersions)
              .where(
                inArray(
                  schema.nodeResultVersions.nodeId,
                  nodeRows.map((n) => n.id),
                ),
              )
          : [];
      for (const version of versionRows) {
        await db
          .delete(schema.nodeResultVersions)
          .where(eq(schema.nodeResultVersions.id, version.id));
      }
      const queueRows = await db
        .select({ id: schema.generationQueues.id })
        .from(schema.generationQueues)
        .where(eq(schema.generationQueues.canvasId, args.id));
      for (const q of queueRows) {
        await db
          .delete(schema.generationQueueItems)
          .where(eq(schema.generationQueueItems.queueId, q.id));
      }
      await db
        .delete(schema.generationQueues)
        .where(eq(schema.generationQueues.canvasId, args.id));
      await db.delete(schema.nodes).where(eq(schema.nodes.canvasId, args.id));
      // Whole-canvas deletion is outside 删除撤销: its trash entries go too.
      await db
        .delete(schema.deletionRecords)
        .where(eq(schema.deletionRecords.canvasId, args.id));
      await db.delete(schema.canvases).where(eq(schema.canvases.id, args.id));
      const blobKeys = new Set<string>();
      for (const n of nodeRows) if (n.blobKey) blobKeys.add(n.blobKey);
      for (const v of versionRows) blobKeys.add(v.blobKey);
      for (const key of blobKeys) {
        await deleteBlobIfUnreferenced(ctx, key);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getCanvas: defineAction({
    description: "Returns one saved canvas (the first one when no id is given) with its nodes, edges (in persisted link order), reference groups, and generation queues (active queues plus recent finished ones, for the batch queue panel and card badges) for rendering.",
    request: z.object({ canvasId: z.number().int().optional() }),
    response: z.object({
      canvas: z.object({ id: z.number(), title: z.string(), updatedAt: z.string() }),
      nodes: z.array(nodeOut),
      edges: z.array(edgeOut),
      referenceGroups: z.array(referenceGroupOut),
      generationQueues: z.array(queueOut),
    }),
    async handler(ctx, args) {
      const canvas = await resolveCanvas(ctx, args.canvasId);
      const db = ctx.db<typeof schema>();
      const nodeRows = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, canvas.id))
          .orderBy(asc(schema.nodes.z), asc(schema.nodes.id))
      ).filter((n) => !n.deletedAt);
      const nodeIds = new Set(nodeRows.map((n) => n.id));
      const edgeRows = (
        await db
          .select()
          .from(schema.edges)
          .orderBy(
            asc(schema.edges.toId),
            asc(schema.edges.sortOrder),
            asc(schema.edges.id),
          )
      ).filter((e) => !e.deletedAt);
      // Version counts / current version number per node, for the card
      // badge （第N版 · 共M版）; the full history loads on demand.
      const versionInfo = new Map<
        number,
        {
          count: number;
          currentNumber: number | null;
          currentConsistency: z.infer<typeof nodeOut>["currentConsistency"];
        }
      >();
      if (nodeRows.length > 0) {
        const versionRows = (
          await db
            .select({
              id: schema.nodeResultVersions.id,
              nodeId: schema.nodeResultVersions.nodeId,
              versionNumber: schema.nodeResultVersions.versionNumber,
              deletedAt: schema.nodeResultVersions.deletedAt,
              consistencyCheck: schema.nodeResultVersions.consistencyCheck,
              consistencyCheckedAt:
                schema.nodeResultVersions.consistencyCheckedAt,
            })
            .from(schema.nodeResultVersions)
            .where(
              inArray(
                schema.nodeResultVersions.nodeId,
                nodeRows.map((n) => n.id),
              ),
            )
        ).filter((v) => !v.deletedAt);
        const currentByNode = new Map(nodeRows.map((n) => [n.id, n.currentVersionId]));
        for (const v of versionRows) {
          const info = versionInfo.get(v.nodeId) ?? {
            count: 0,
            currentNumber: null,
            currentConsistency: null,
          };
          info.count += 1;
          if (currentByNode.get(v.nodeId) === v.id) {
            info.currentNumber = v.versionNumber;
            const check = parseConsistencyCheck(v);
            info.currentConsistency = check
              ? {
                  overall: check.overall,
                  versionNumber: v.versionNumber,
                  checkedAt: check.checkedAt,
                }
              : null;
          }
          versionInfo.set(v.nodeId, info);
        }
      }
      return {
        canvas: {
          id: canvas.id,
          title: canvas.title,
          updatedAt: canvas.updatedAt.toISOString(),
        },
        nodes: await Promise.all(
          nodeRows.map((r) => toNodeOut(ctx, r, versionInfo.get(r.id))),
        ),
        edges: edgeRows
          .filter((e) => nodeIds.has(e.fromId) && nodeIds.has(e.toId))
          .map((e) => ({
            id: e.id,
            fromId: e.fromId,
            toId: e.toId,
            label: e.label,
            sortOrder: e.sortOrder,
          })),
        referenceGroups: await loadReferenceGroups(ctx, canvas.id, nodeRows),
        generationQueues: await loadQueuesForCanvas(ctx, canvas.id),
      };
    },
  }),

  createNode: defineAction({
    description: "Creates a canvas node (prompt, reference, image, video segment, note, frame, or 人物档案 character profile) at a world position. A character profile's body holds 人物特征 and meta.outfit/meta.prohibitions the fixed outfit and prohibitions; hang reference pictures on it (reference → character) and link it into image/video nodes (character → target) to inject the whole consistency package into generation.",
    request: z.object({
      canvasId: z.number().int().optional(),
      kind: kindSchema,
      title: z.string().max(200).default(""),
      body: z.string().max(20000).default(""),
      x: z.number(),
      y: z.number(),
      // Omitted size falls back to the same per-kind defaults the
      // canvas UI uses. The old flat 300×220 default made externally
      // created image/video cards too short to show their result
      // thumbnail (header + chips + generate bar squeezed it to 0).
      w: z.number().min(120).max(2400).optional(),
      h: z.number().min(60).max(2400).optional(),
      meta: metaSchema.default({}),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const canvas = await resolveCanvas(ctx, args.canvasId);
      const defaultSize: Record<string, { w: number; h: number }> = {
        prompt: { w: 340, h: 260 },
        reference: { w: 260, h: 320 },
        image: { w: 340, h: 360 },
        video: { w: 360, h: 340 },
        note: { w: 300, h: 200 },
        frame: { w: 720, h: 520 },
        character: { w: 340, h: 330 },
      };
      const size = defaultSize[args.kind] ?? { w: 300, h: 220 };
      const db = ctx.db<typeof schema>();
      const all = await db
        .select({ z: schema.nodes.z })
        .from(schema.nodes)
        .where(eq(schema.nodes.canvasId, canvas.id));
      const maxZ = all.reduce((m, r) => Math.max(m, r.z), 0);
      const [inserted] = await db
        .insert(schema.nodes)
        .values({
          canvasId: canvas.id,
          kind: args.kind,
          title: args.title,
          body: args.body,
          x: args.x,
          y: args.y,
          w: args.w ?? size.w,
          h: args.h ?? size.h,
          z: args.kind === "frame" ? -1 : maxZ + 1,
          // A hand-created / duplicated node never inherits a 拼接成片
          // identity; only an actual export writes one.
          meta: JSON.stringify(stripStitchIdentity(args.meta)),
        })
        .returning({ id: schema.nodes.id });
      if (!inserted) throw new Error("创建节点失败");
      await touchCanvas(ctx, canvas.id);
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  updateNode: defineAction({
    description: "Updates a node's title, body, position, size, status, or meta fields.",
    request: z.object({
      id: z.number().int(),
      title: z.string().max(200).optional(),
      body: z.string().max(20000).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      w: z.number().min(120).max(2400).optional(),
      h: z.number().min(60).max(2400).optional(),
      z: z.number().int().optional(),
      status: statusSchema.optional(),
      meta: metaSchema.optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const { id, meta, ...rest } = args;
      // A late autosave/drag write for a just-deleted node must not
      // mutate the trash copy (restore stays exact) or error at the user.
      const existing = await getNodeIncludingDeleted(ctx, id);
      if (!existing || existing.deletedAt) return { ok: true };
      const updated = await db
        .update(schema.nodes)
        .set({
          ...rest,
          ...(meta ? { meta: JSON.stringify(meta) } : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, id))
        .returning({ canvasId: schema.nodes.canvasId });
      if (updated[0]) await touchCanvas(ctx, updated[0].canvasId);
      // Keep reference-group snapshots current, so if this node is later
      // deleted the group still names it as it was last seen.
      if (args.title != null || meta?.role != null) {
        const fresh = await getNode(ctx, id).catch(() => null);
        if (fresh) {
          await db
            .update(schema.referenceGroupMembers)
            .set({
              titleSnapshot: fresh.title || "参考图",
              roleSnapshot: parseMeta(fresh.meta).role || "自由参考",
              updatedAt: new Date(),
            })
            .where(eq(schema.referenceGroupMembers.nodeId, id));
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteNode: defineAction({
    description: "删除节点（可撤销）： soft-deletes a node into the trash with its then-active edges, keeping geometry, body/meta, media, current version and full version history for exact restore via the undo toast or 回收站； reference groups keep the member as missing until restored. A segment deleted while queued/running in a batch queue is settled in that queue （排队取消/生成中记失败） and restoring never re-queues it. Media is only cleaned when the trash entry is purged.",
    request: z.object({ id: z.number().int() }),
    response: deletionResultResponse,
    // Settling a deleted segment can advance a 一镜到底 queue, which
    // extracts the next segment's tail frame.
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args): Promise<z.infer<typeof deletionResultResponse>> {
      return withQueueLock(async () => {
        const db = ctx.db<typeof schema>();
        const row = await getNode(ctx, args.id);
        const queueItemsBefore = await db
          .select()
          .from(schema.generationQueueItems)
          .where(eq(schema.generationQueueItems.nodeId, args.id));
        const wasQueued = queueItemsBefore.some((i) => i.status === "queued");
        const wasRunning = queueItemsBefore.some((i) => i.status === "running");
        // Queue places this node holds: settle them so the queue is never
        // stuck waiting on a segment that no longer exists.
        const affectedQueueIds = await settleQueueItemsForNode(ctx, args.id);
        const edgeRows = (
          await db
            .select()
            .from(schema.edges)
            .where(
              or(eq(schema.edges.fromId, args.id), eq(schema.edges.toId, args.id)),
            )
        ).filter((e) => !e.deletedAt);
        const versionRows = await versionsOf(ctx, args.id);
        const title = row.title || NODE_KIND_LABEL[row.kind];
        const record = await createDeletionRecord(ctx, {
          kind: "node",
          canvasId: row.canvasId,
          entityId: row.id,
          title,
          detail: `${NODE_KIND_LABEL[row.kind]} · ${edgeRows.length}条连线 · ${versionRows.length}版结果${row.blobKey ? " · 有媒体" : ""}`,
          payload: {
            edgeIds: edgeRows.map((e) => e.id),
            incomingOrders: await snapshotIncomingOrders(
              ctx,
              edgeRows.map((e) => e.toId),
            ),
          },
        });
        const deletedAt = new Date();
        for (const edge of edgeRows) {
          await db
            .update(schema.edges)
            .set({ deletedAt, deletionRecordId: record.id })
            .where(eq(schema.edges.id, edge.id));
        }
        await db
          .update(schema.nodes)
          .set({ deletedAt, deletionRecordId: record.id })
          .where(eq(schema.nodes.id, args.id));
        // Remaining references on each target renumber tightly （图2 becomes 图1…).
        for (const toId of new Set(edgeRows.map((e) => e.toId))) {
          if (toId !== args.id) await renormalizeIncoming(ctx, toId);
        }
        await touchCanvas(ctx, row.canvasId);
        for (const queueId of affectedQueueIds) {
          await advanceQueue(ctx, queueId);
        }
        ctx.invalidateQueries();
        const keptParts = [
          ...(edgeRows.length > 0 ? [`${edgeRows.length}条连线`] : []),
          ...(versionRows.length > 0 ? [`${versionRows.length}版结果`] : []),
        ];
        return {
          ok: true as const,
          trashId: record.id,
          title,
          message: `已删除${NODE_KIND_LABEL[row.kind]}「${title}」，已进回收站，可撤销恢复${keptParts.length > 0 ? `（含${keptParts.join("和")}）` : ""}${wasQueued ? "；它在批量队列里的排队已取消，恢复后不会自动重新入队" : wasRunning ? "；它正在队列中生成，队列已按失败结算并继续下一段，恢复后不会自动重新入队" : row.status === "generating" ? "；它还在生成中，结果回来会保存在回收站的这个节点上，恢复后能看到" : ""}`,
        };
      });
    },
  }),

  createEdge: defineAction({
    description:
      "Links two nodes with a label such as 锁脸, 首帧, or 接上一段. Note nodes are annotations only and cannot be linked.",
    request: z.object({
      fromId: z.number().int(),
      toId: z.number().int(),
      label: z.string().max(60).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (args.fromId === args.toId) throw new Error("不能把节点连到自己");
      const from = await getNode(ctx, args.fromId);
      const to = await getNode(ctx, args.toId);
      if (from.canvasId !== to.canvasId) throw new Error("只能连接同一张画布上的节点");
      if (from.kind === "note" || to.kind === "note")
        throw new Error("便签只是注释说明，不能连线");
      // 人物档案 wiring has exactly two directions: reference pictures
      // hang ON the profile, and the profile links INTO an image/video
      // node. Anything else would silently inject nothing, so it is
      // refused with the correct direction named.
      if (from.kind === "character" && to.kind !== "image" && to.kind !== "video")
        throw new Error(
          `人物档案只能连到图片或视频段节点（人物档案 → 图片/视频段），连到${NODE_KIND_LABEL[to.kind]}不会注入任何内容。想把参考图挂进档案，从参考图连到档案（参考图 → 人物档案）。`,
        );
      if (
        to.kind === "character" &&
        from.kind !== "reference" &&
        from.kind !== "image"
      )
        throw new Error(
          `只有参考图（或带图的图片节点）能挂到人物档案上（参考图 → 人物档案），${NODE_KIND_LABEL[from.kind]}连进来不会被档案带入生成。档案的特征、服装、禁止项直接写在档案节点里。`,
        );
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.edges).where(eq(schema.edges.fromId, args.fromId));
      const dup = existing.find((e) => e.toId === args.toId && !e.deletedAt);
      if (dup) return { id: dup.id };
      // A hand-made link joins the end of the target's incoming list.
      const insertedId = await insertEdge(ctx, args.fromId, args.toId, args.label);
      // Specifying a first frame by hand also flips the segment out of the
      // default shot-cut continuation: drop its auto-written opening note.
      const fromRole = parseMeta(from.meta).role;
      if (
        to.kind === "video" &&
        (fromRole === "首帧" ||
          fromRole === "尾帧" ||
          args.label === "首帧" ||
          args.label === "尾帧")
      ) {
        const toMeta = parseMeta(to.meta);
        if (
          seamChoiceOfMeta(toMeta) !== "shot-cut" &&
          /^(镜头切换承接|智能切镜)/.test(toMeta.openingState ?? "")
        ) {
          const refs = await incomingRefs(ctx, to.id);
          const prev = refs.find((r) => r.node.kind === "video");
          await db
            .update(schema.nodes)
            .set({
              meta: JSON.stringify({
                ...toMeta,
                openingState: prev ? (parseMeta(prev.node.meta).endingState ?? "") : "",
              }),
              updatedAt: new Date(),
            })
            .where(eq(schema.nodes.id, to.id));
        }
      }
      await touchCanvas(ctx, from.canvasId);
      ctx.invalidateQueries();
      return { id: insertedId };
    },
  }),

  updateEdge: defineAction({
    description: "Renames an edge label.",
    request: z.object({ id: z.number().int(), label: z.string().max(60) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.edges)
        .where(eq(schema.edges.id, args.id))
        .limit(1);
      if (!rows[0] || rows[0].deletedAt) return { ok: true };
      await db.update(schema.edges).set({ label: args.label }).where(eq(schema.edges.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteEdge: defineAction({
    description: "删除连线（可撤销）： soft-deletes a link into the trash; the target's remaining references renumber tightly, and undo/回收站 restore returns the link with its label to its original place in the 图N order. Restoring while an endpoint node is also in the trash asks to restore the node first or together, never a dangling link.",
    request: z.object({ id: z.number().int() }),
    response: deletionResultResponse,
    async handler(ctx, args): Promise<z.infer<typeof deletionResultResponse>> {
      return withQueueLock(async () => {
        const db = ctx.db<typeof schema>();
        const rows = await db
          .select()
          .from(schema.edges)
          .where(eq(schema.edges.id, args.id))
          .limit(1);
        const edge = rows[0];
        if (!edge || edge.deletedAt) throw new Error("这条连线不存在，可能已被删除");
        const from = await getNodeIncludingDeleted(ctx, edge.fromId);
        const to = await getNodeIncludingDeleted(ctx, edge.toId);
        const title = `「${from?.title || "节点"}」→「${to?.title || "节点"}」`;
        const record = await createDeletionRecord(ctx, {
          kind: "edge",
          canvasId: from?.canvasId ?? to?.canvasId ?? null,
          entityId: edge.id,
          title,
          detail: edge.label ? `连线 · ${edge.label}` : "连线 · 无标签",
          payload: {
            fromId: edge.fromId,
            toId: edge.toId,
            label: edge.label,
            incomingOrders: await snapshotIncomingOrders(ctx, [edge.toId]),
          },
        });
        await db
          .update(schema.edges)
          .set({ deletedAt: new Date(), deletionRecordId: record.id })
          .where(eq(schema.edges.id, edge.id));
        await renormalizeIncoming(ctx, edge.toId);
        if (record.canvasId != null) await touchCanvas(ctx, record.canvasId);
        ctx.invalidateQueries();
        return {
          ok: true as const,
          trashId: record.id,
          title,
          message: `已断开连线${title}${edge.label ? `（${edge.label}）` : ""}，已进回收站，可撤销恢复到原顺序`,
        };
      });
    },
  }),

  reorderIncomingReferences: defineAction({
    description:
      "Reorders the reference/image links into an image or video node to exactly the given edge order （图1、图2、图3…); the new order is persisted and is the order used by the composed prompt and every generation path. Prompt/video links into the same node keep their places.",
    request: z.object({
      nodeId: z.number().int(),
      edgeIds: z.array(z.number().int()).max(24),
    }),
    response: z.object({
      ok: z.literal(true),
      order: z.array(
        z.object({
          edgeId: z.number(),
          nodeId: z.number(),
          title: z.string(),
          role: z.string(),
          figureIndex: z.number(),
        }),
      ),
    }),
    async handler(ctx, args): Promise<{
      ok: true;
      order: {
        edgeId: number;
        nodeId: number;
        title: string;
        role: string;
        figureIndex: number;
      }[];
    }> {
      const node = await getNode(ctx, args.nodeId);
      if (
        node.kind !== "image" &&
        node.kind !== "video" &&
        node.kind !== "character"
      )
        throw new Error("只有图片、视频段或人物档案节点能调整连入参考图顺序");
      const refs = (await incomingRefs(ctx, node.id)).filter(
        (r) => r.node.kind === "reference" || r.node.kind === "image",
      );
      const currentIds = refs.map((r) => r.edge.id);
      const requested = [...new Set(args.edgeIds)];
      if (
        requested.length !== currentIds.length ||
        requested.some((id) => !currentIds.includes(id))
      ) {
        throw new Error("参考图连线已经变了，刷新后再调整顺序");
      }
      await assignReferenceOrder(ctx, node.id, requested);
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      const byEdge = new Map(refs.map((r) => [r.edge.id, r]));
      return {
        ok: true,
        order: requested.map((edgeId, i) => {
          const r = byEdge.get(edgeId);
          return {
            edgeId,
            nodeId: r?.node.id ?? 0,
            title: r?.node.title || "参考图",
            role: r ? refRole(r) : "自由参考",
            figureIndex: i + 1,
          };
        }),
      };
    },
  }),

  createReferenceGroup: defineAction({
    description:
      "Creates a named reference group （参考图组） on one canvas from reference nodes in the given order, for one-click application to image/video nodes with consistent 图1、图2、图3 order and lock roles.",
    request: z.object({
      canvasId: z.number().int(),
      title: z.string().trim().max(80).default(""),
      memberNodeIds: z.array(z.number().int()).max(24).default([]),
    }),
    response: z.object({ group: referenceGroupOut }),
    async handler(ctx, args) {
      const canvas = await resolveCanvas(ctx, args.canvasId);
      const group = await createReferenceGroupRow(
        ctx,
        canvas.id,
        args.title,
        args.memberNodeIds,
      );
      const db = ctx.db<typeof schema>();
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, canvas.id))
      ).filter((n) => !n.deletedAt);
      await touchCanvas(ctx, canvas.id);
      ctx.invalidateQueries();
      return {
        group: await toReferenceGroupOut(
          ctx,
          group,
          new Map(canvasNodes.map((n) => [n.id, n])),
        ),
      };
    },
  }),

  renameReferenceGroup: defineAction({
    description: "Renames a reference group; members and existing links are untouched.",
    request: z.object({
      groupId: z.number().int(),
      title: z.string().trim().min(1, "参考图组名称不能为空").max(80),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const group = await getReferenceGroup(ctx, args.groupId);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.referenceGroups)
        .set({ title: args.title, updatedAt: new Date() })
        .where(eq(schema.referenceGroups.id, args.groupId));
      await touchCanvas(ctx, group.canvasId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteReferenceGroup: defineAction({
    description:
      "删除参考图组（可撤销）： soft-deletes only the group definition and its member list into the trash; reference nodes and every existing link stay exactly as they are, and undo/回收站 restore brings the group back with members in original order.",
    request: z.object({ groupId: z.number().int() }),
    response: deletionResultResponse,
    async handler(ctx, args): Promise<z.infer<typeof deletionResultResponse>> {
      return withQueueLock(async () => {
        const group = await getReferenceGroup(ctx, args.groupId);
        const members = await groupMembers(ctx, group.id);
        const db = ctx.db<typeof schema>();
        const record = await createDeletionRecord(ctx, {
          kind: "reference_group",
          canvasId: group.canvasId,
          entityId: group.id,
          title: group.title,
          detail: `参考图组 · ${members.length}个成员`,
          payload: { memberIds: members.map((m) => m.id) },
        });
        const deletedAt = new Date();
        for (const member of members) {
          await db
            .update(schema.referenceGroupMembers)
            .set({ deletedAt, deletionRecordId: record.id })
            .where(eq(schema.referenceGroupMembers.id, member.id));
        }
        await db
          .update(schema.referenceGroups)
          .set({ deletedAt, deletionRecordId: record.id })
          .where(eq(schema.referenceGroups.id, group.id));
        await touchCanvas(ctx, group.canvasId);
        ctx.invalidateQueries();
        return {
          ok: true as const,
          trashId: record.id,
          title: group.title,
          message: `已删除参考图组「${group.title}」，已进回收站，可撤销恢复；参考图节点和已有连线都没动`,
        };
      });
    },
  }),

  updateReferenceGroupMembers: defineAction({
    description:
      "Replaces a reference group's members with the given reference nodes in the given order (add, remove, and reorder in one save). Members whose reference node was deleted may stay listed as missing until removed here.",
    request: z.object({
      groupId: z.number().int(),
      memberNodeIds: z.array(z.number().int()).max(24),
    }),
    response: z.object({ group: referenceGroupOut }),
    async handler(ctx, args) {
      const group = await getReferenceGroup(ctx, args.groupId);
      const existing = await groupMembers(ctx, group.id);
      const entries = await resolveGroupMemberEntries(
        ctx,
        group.canvasId,
        args.memberNodeIds,
        existing,
      );
      await writeGroupMembers(ctx, group.id, entries);
      const db = ctx.db<typeof schema>();
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, group.canvasId))
      ).filter((n) => !n.deletedAt);
      await touchCanvas(ctx, group.canvasId);
      ctx.invalidateQueries();
      return {
        group: await toReferenceGroupOut(
          ctx,
          { ...group, updatedAt: new Date() },
          new Map(canvasNodes.map((n) => [n.id, n])),
        ),
      };
    },
  }),

  saveReferenceGroupFromNode: defineAction({
    description:
      "把当前参考图存为参考图组： saves the references currently linked into an image/video node, in their current 图1、图2、图3 order, as a new named reference group on the same canvas.",
    request: z.object({
      nodeId: z.number().int(),
      title: z.string().trim().min(1, "给这个参考图组起个名字").max(80),
    }),
    response: z.object({ group: referenceGroupOut }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "image" && node.kind !== "video")
        throw new Error("只有图片或视频段节点能把当前参考图存为参考图组");
      // Effective order, so pictures arriving through a 人物档案 are
      // saved in the order generation actually sends them.
      const refs = (await effectiveRefs(ctx, node.id)).refs;
      if (refs.length === 0)
        throw new Error("这个节点还没有连入参考图，先连好再存为参考图组");
      const group = await createReferenceGroupRow(
        ctx,
        node.canvasId,
        args.title,
        refs.map((r) => r.node.id),
      );
      const db = ctx.db<typeof schema>();
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, node.canvasId))
      ).filter((n) => !n.deletedAt);
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return {
        group: await toReferenceGroupOut(
          ctx,
          group,
          new Map(canvasNodes.map((n) => [n.id, n])),
        ),
      };
    },
  }),

  applyReferenceGroup: defineAction({
    description:
      "套用参考图组： links a reference group's members into an image/video node in group order with each reference node's current lock role. Already-linked members are reused, never duplicated, and moved to group order; group-external first/tail frames stay in front, other group-external references stay after the group in their relative order, and members whose reference node was deleted are skipped and reported.",
    request: z.object({
      nodeId: z.number().int(),
      groupId: z.number().int(),
    }),
    response: z.object({
      groupTitle: z.string(),
      applied: z.array(
        z.object({
          nodeId: z.number(),
          title: z.string(),
          role: z.string(),
          figureIndex: z.number(),
          created: z.boolean(),
          hasImage: z.boolean(),
        }),
      ),
      skippedMissing: z.array(
        z.object({ nodeId: z.number(), title: z.string(), role: z.string() }),
      ),
      finalOrder: z.array(
        z.object({
          nodeId: z.number(),
          title: z.string(),
          role: z.string(),
          figureIndex: z.number(),
          source: z.enum(["frame", "group", "other", "character"]),
          hasImage: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "image" && node.kind !== "video")
        throw new Error("参考图组只能套用到图片或视频段节点");
      const group = await getReferenceGroup(ctx, args.groupId);
      if (group.canvasId !== node.canvasId)
        throw new Error("这个参考图组在另一张画布上，不能套用到这里");
      const db = ctx.db<typeof schema>();
      const members = await groupMembers(ctx, group.id);
      if (members.length === 0)
        throw new Error(`参考图组「${group.title}」里还没有参考图，先在管理里添加`);

      const memberNodes: { member: ReferenceGroupMemberRow; node: NodeRow }[] =
        [];
      const skippedMissing: { nodeId: number; title: string; role: string }[] =
        [];
      for (const member of members) {
        const rows = await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.id, member.nodeId))
          .limit(1);
        const memberNode = rows[0];
        if (
          !memberNode ||
          memberNode.deletedAt ||
          memberNode.canvasId !== node.canvasId ||
          (memberNode.kind !== "reference" && memberNode.kind !== "image")
        ) {
          skippedMissing.push({
            nodeId: member.nodeId,
            title: member.titleSnapshot || "已删除的参考图",
            role: member.roleSnapshot || "自由参考",
          });
          continue;
        }
        memberNodes.push({ member, node: memberNode });
      }
      if (memberNodes.length === 0) {
        throw new Error(
          `参考图组「${group.title}」里的参考图都已删除（${skippedMissing
            .map((m) => `「${m.title}」`)
            .join("、")}），没有可套用的，先在管理里补参考图`,
        );
      }

      const existingRefs = (await incomingRefs(ctx, node.id)).filter(
        (r) => r.node.kind === "reference" || r.node.kind === "image",
      );
      const existingByNode = new Map(existingRefs.map((r) => [r.node.id, r]));
      const groupNodeIds = new Set(memberNodes.map((m) => m.node.id));
      // Group-external first/tail frames keep the front; other external
      // references keep their relative order after the group.
      const frameRefs = existingRefs.filter(
        (r) => !groupNodeIds.has(r.node.id) && isFirstFrameRef(r),
      );
      const otherRefs = existingRefs.filter(
        (r) => !groupNodeIds.has(r.node.id) && !isFirstFrameRef(r),
      );

      type Planned = {
        node: NodeRow;
        role: string;
        source: "frame" | "group" | "other";
        edgeId: number;
        created: boolean;
      };
      const planned: Planned[] = [];
      for (const r of frameRefs) {
        planned.push({
          node: r.node,
          role: refRole(r),
          source: "frame",
          edgeId: r.edge.id,
          created: false,
        });
      }
      for (const { node: memberNode } of memberNodes) {
        const role = parseMeta(memberNode.meta).role || "自由参考";
        const existing = existingByNode.get(memberNode.id);
        if (existing) {
          // Reuse the link (never duplicate) and refresh its label to the
          // reference node's current role so canvas and panel agree.
          if (existing.edge.label !== role) {
            await db
              .update(schema.edges)
              .set({ label: role })
              .where(eq(schema.edges.id, existing.edge.id));
          }
          planned.push({
            node: memberNode,
            role,
            source: "group",
            edgeId: existing.edge.id,
            created: false,
          });
        } else {
          const edgeId = await insertEdge(ctx, memberNode.id, node.id, role);
          planned.push({
            node: memberNode,
            role,
            source: "group",
            edgeId,
            created: true,
          });
        }
      }
      for (const r of otherRefs) {
        planned.push({
          node: r.node,
          role: refRole(r),
          source: "other",
          edgeId: r.edge.id,
          created: false,
        });
      }
      await assignReferenceOrder(
        ctx,
        node.id,
        planned.map((p) => p.edgeId),
      );
      // Specifying a first frame through a group flips the segment out of
      // shot-cut continuation, same as linking one by hand.
      if (
        node.kind === "video" &&
        planned.some((p) => p.role === "首帧" || p.role === "尾帧")
      ) {
        const meta = parseMeta(node.meta);
        if (
          seamChoiceOfMeta(meta) !== "shot-cut" &&
          /^(镜头切换承接|智能切镜)/.test(meta.openingState ?? "")
        ) {
          const refs = await incomingRefs(ctx, node.id);
          const prev = refs.find((r) => r.node.kind === "video");
          await db
            .update(schema.nodes)
            .set({
              meta: JSON.stringify({
                ...meta,
                openingState: prev
                  ? (parseMeta(prev.node.meta).endingState ?? "")
                  : "",
              }),
              updatedAt: new Date(),
            })
            .where(eq(schema.nodes.id, node.id));
        }
      }
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      const hasImage = (n: NodeRow) => hasImageFile(n);
      // Report the effective order generation will use — a linked
      // 人物档案's pictures sit between the first frame and the direct
      // references, so direct-only numbering would lie.
      const effAfter = await effectiveRefs(ctx, node.id);
      const plannedByNode = new Map(planned.map((p) => [p.node.id, p]));
      const figureIndexByNode = new Map(
        effAfter.refs.map((r, i) => [r.node.id, i + 1]),
      );
      return {
        groupTitle: group.title,
        applied: planned
          .filter((p) => p.source === "group")
          .map((p) => ({
            nodeId: p.node.id,
            title: p.node.title || "参考图",
            role: p.role,
            figureIndex: figureIndexByNode.get(p.node.id) ?? 0,
            created: p.created,
            hasImage: hasImage(p.node),
          })),
        skippedMissing,
        finalOrder: effAfter.refs.map((r, i) => ({
          nodeId: r.node.id,
          title: r.node.title || "参考图",
          role: refRole(r),
          figureIndex: i + 1,
          source:
            r.source === "character"
              ? ("character" as const)
              : (plannedByNode.get(r.node.id)?.source ?? ("other" as const)),
          hasImage: hasImage(r.node),
        })),
      };
    },
  }),

  saveCharacterProfileFromNode: defineAction({
    description:
      "把当前参考图存为人物档案： creates a 人物档案 (character profile) node beside an image/video node, hangs the node's current effective references on it in generation order with their lock roles （首帧/尾帧 excluded — they belong to a segment, not a person), and links the profile back into the node so it injects immediately (pictures already linked directly are sent once, never duplicated). The profile starts with empty 特征/固定服装/禁止项 for the user to fill in; editing it later reaches every linked node.",
    request: z.object({
      nodeId: z.number().int(),
      title: z.string().trim().min(1, "给这个人物档案起个名字").max(80),
    }),
    response: z.object({
      id: z.number(),
      title: z.string(),
      refCount: z.number(),
      skippedFrameCount: z.number(),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "image" && node.kind !== "video")
        throw new Error("只有图片或视频段节点能把当前参考图存为人物档案");
      const eff = await effectiveRefs(ctx, node.id);
      const hung = eff.refs.filter(
        (r) => !(r.source === "direct" && isFirstFrameRef(r)),
      );
      const skippedFrameCount = eff.refs.length - hung.length;
      if (hung.length === 0)
        throw new Error(
          "这个节点还没有可存进档案的参考图（首帧/尾帧不进档案），先连入定妆照、服装图等参考图再存",
        );
      const db = ctx.db<typeof schema>();
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, node.canvasId))
      ).filter((n) => !n.deletedAt);
      const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
      const [inserted] = await db
        .insert(schema.nodes)
        .values({
          canvasId: node.canvasId,
          kind: "character",
          title: args.title.slice(0, 80),
          body: "",
          x: node.x,
          y: node.y + node.h + 70,
          w: 340,
          h: 330,
          z: maxZ + 1,
          meta: JSON.stringify({} satisfies Meta),
        })
        .returning({ id: schema.nodes.id });
      if (!inserted) throw new Error("新建人物档案失败");
      for (const r of hung) {
        await insertEdge(ctx, r.node.id, inserted.id, refRole(r));
      }
      await insertEdge(ctx, inserted.id, node.id, "人物档案");
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return {
        id: inserted.id,
        title: args.title.slice(0, 80),
        refCount: hung.length,
        skippedFrameCount,
      };
    },
  }),

  createCharacterProfileFromGroup: defineAction({
    description:
      "参考图组转为人物档案： creates a 人物档案 (character profile) node from a reference group, hanging the group's existing members on it in group order with their lock roles; deleted members are skipped and reported. The group itself is untouched. The profile starts with empty 特征/固定服装/禁止项 and is not linked anywhere yet — link it into image/video nodes to inject it.",
    request: z.object({ groupId: z.number().int() }),
    response: z.object({
      id: z.number(),
      title: z.string(),
      refCount: z.number(),
      skippedMissing: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const group = await getReferenceGroup(ctx, args.groupId);
      const members = await groupMembers(ctx, group.id);
      if (members.length === 0)
        throw new Error(`参考图组「${group.title}」里还没有参考图，先在管理里添加`);
      const db = ctx.db<typeof schema>();
      const memberNodes: NodeRow[] = [];
      const skippedMissing: string[] = [];
      for (const member of members) {
        const rows = await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.id, member.nodeId))
          .limit(1);
        const memberNode = rows[0];
        if (
          !memberNode ||
          memberNode.deletedAt ||
          memberNode.canvasId !== group.canvasId ||
          (memberNode.kind !== "reference" && memberNode.kind !== "image")
        ) {
          skippedMissing.push(member.titleSnapshot || "已删除的参考图");
          continue;
        }
        memberNodes.push(memberNode);
      }
      if (memberNodes.length === 0)
        throw new Error(
          `参考图组「${group.title}」里的参考图都已删除，没有可转的，先在管理里补参考图`,
        );
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, group.canvasId))
      ).filter((n) => !n.deletedAt);
      const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
      const anchor = memberNodes[0] as NodeRow;
      const [inserted] = await db
        .insert(schema.nodes)
        .values({
          canvasId: group.canvasId,
          kind: "character",
          title: group.title.slice(0, 80),
          body: "",
          x: anchor.x,
          y: anchor.y + anchor.h + 70,
          w: 340,
          h: 330,
          z: maxZ + 1,
          meta: JSON.stringify({} satisfies Meta),
        })
        .returning({ id: schema.nodes.id });
      if (!inserted) throw new Error("新建人物档案失败");
      for (const memberNode of memberNodes) {
        await insertEdge(
          ctx,
          memberNode.id,
          inserted.id,
          parseMeta(memberNode.meta).role || "自由参考",
        );
      }
      await touchCanvas(ctx, group.canvasId);
      ctx.invalidateQueries();
      return {
        id: inserted.id,
        title: group.title.slice(0, 80),
        refCount: memberNodes.length,
        skippedMissing,
      };
    },
  }),

  uploadMedia: defineAction({
    description: "Attaches an uploaded image or video file to a node, storing the bytes in the space's blob storage. On an image/video node (or a reference converted from one, which keeps its history) the upload is saved as a new current result version and the previous result stays restorable; on a plain reference node it replaces the reference picture as before.",
    request: z.object({
      nodeId: z.number().int(),
      dataBase64: z.string().min(1).max(90_000_000),
      mimeType: z.string().max(100),
    }),
    response: uploadResponse,
    async handler(ctx, args): Promise<z.infer<typeof uploadResponse>> {
      if (!/^(image|video)\//.test(args.mimeType)) {
        throw new Error("只支持图片或视频文件");
      }
      const node = await getNode(ctx, args.nodeId);
      if (node.status === "generating") {
        throw new Error("这个节点正在生成中，等生成完成再上传，避免和新结果写回冲突");
      }
      await assertNotQueued(ctx, args.nodeId, "上传");
      const ext = (args.mimeType.split("/")[1] ?? "bin").replace(/[^a-z0-9]/gi, "") || "bin";
      const key = `media/node-${args.nodeId}-${Date.now()}.${ext}`;
      const bytes = Buffer.from(args.dataBase64, "base64");
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      const keepsHistory =
        node.kind === "image" ||
        node.kind === "video" ||
        (await versionsOf(ctx, node.id)).length > 0;
      if (keepsHistory) {
        const saved = await appendResultVersion(ctx, node.id, {
          blobKey: key,
          contentType: args.mimeType,
          method: "upload",
          modelName: "",
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          versionNumber: saved.versionNumber,
          versionCount: saved.versionCount,
        };
      }
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.nodes)
        .set({ blobKey: key, contentType: args.mimeType, status: "done", updatedAt: new Date() })
        .where(eq(schema.nodes.id, args.nodeId));
      if (node.blobKey && node.blobKey !== key) {
        await deleteBlobIfUnreferenced(ctx, node.blobKey);
      }
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  extractFrame: defineAction({
    description:
      "Stores a frame captured from a video node (first / current / last frame) as a new reference node beside it, recording which result version it was taken from; a last frame is auto-linked to the next segment as its first frame when one exists (in front, as 图1, when that segment is 一镜到底）.",
    request: z.object({
      nodeId: z.number().int(),
      frameKind: z.enum(["first", "current", "last"]),
      atSec: z.number().min(0).max(36000),
      width: z.number().int().min(1).max(8192),
      height: z.number().int().min(1).max(8192),
      dataBase64: z.string().min(1).max(30_000_000),
      mimeType: z.string().max(100).default("image/jpeg"),
    }),
    response: z.object({ id: z.number(), linkedToTitle: z.string().nullable() }),
    async handler(ctx, args) {
      const source = await getNode(ctx, args.nodeId);
      if (source.kind !== "video") throw new Error("只能从视频节点取帧");
      if (!/^image\//.test(args.mimeType)) throw new Error("取帧结果必须是图片");
      const db = ctx.db<typeof schema>();
      const ext = (args.mimeType.split("/")[1] ?? "jpg").replace(/[^a-z0-9]/gi, "") || "jpg";
      const key = `media/frame-${args.nodeId}-${Date.now()}.${ext}`;
      await ctx.blobs.put(key, Buffer.from(args.dataBase64, "base64"), {
        contentType: args.mimeType,
      });

      const siblings = (
        await db.select().from(schema.nodes).where(eq(schema.nodes.canvasId, source.canvasId))
      ).filter((n) => !n.deletedAt && parseMeta(n.meta).frameOf === source.id);
      const maxZ = siblings.reduce((m, n) => Math.max(m, n.z), source.z);
      const role = args.frameKind === "first" ? "首帧" : args.frameKind === "last" ? "尾帧" : "自由参考";
      const label =
        args.frameKind === "first"
          ? "首帧"
          : args.frameKind === "last"
            ? "尾帧"
            : `当前帧 ${args.atSec.toFixed(1)}s`;
      const w = 300;
      const h = Math.round(Math.min(520, Math.max(230, 125 + (w * args.height) / args.width)));
      const [inserted] = await db
        .insert(schema.nodes)
        .values({
          canvasId: source.canvasId,
          kind: "reference",
          title: `${source.title || "视频段"} · ${label}`.slice(0, 200),
          body:
            `取自「${source.title || "视频段"}」第 ${args.atSec.toFixed(1)} 秒。` +
            (args.frameKind === "last"
              ? "这是尾帧：连到下一段作首帧，接缝状态以这一帧为准（位置、离镜头距离、镜头高度）。"
              : args.frameKind === "first"
                ? "这是首帧。"
                : ""),
          x: source.x + source.w + 70,
          y: source.y + siblings.length * 360,
          w,
          h,
          z: maxZ + 1,
          status: "done",
          blobKey: key,
          contentType: args.mimeType,
          meta: JSON.stringify({
            role,
            frameOf: source.id,
            frameAtSec: args.atSec,
            frameVersionId: source.currentVersionId ?? undefined,
            frameVersionNumber:
              (await currentVideoResult(ctx, source)).versionNumber ?? undefined,
          } satisfies Meta),
        })
        .returning({ id: schema.nodes.id });
      if (!inserted) throw new Error("取帧保存失败");

      // A tail frame's job is to open the next segment: link it straight
      // there when the chain already exists.
      let linkedToTitle: string | null = null;
      if (args.frameKind === "last") {
        const outgoing = await db
          .select()
          .from(schema.edges)
          .where(
            and(eq(schema.edges.fromId, source.id), isNull(schema.edges.deletedAt)),
          )
          .orderBy(asc(schema.edges.id));
        for (const edge of outgoing) {
          if (edge.label !== "接上一段") continue;
          const target = await getNode(ctx, edge.toId).catch(() => null);
          if (target?.kind === "video") {
            const tailEdgeId = await insertEdge(ctx, inserted.id, target.id, "首帧");
            if (isOneTakeSegment(target)) {
              // 一镜到底： the tail frame is 图1, everything else shifts.
              const targetRefs = await incomingRefs(ctx, target.id);
              const media = targetRefs.filter(
                (r) => r.node.kind === "reference" || r.node.kind === "image",
              );
              await assignReferenceOrder(ctx, target.id, [
                tailEdgeId,
                ...media.filter((r) => r.edge.id !== tailEdgeId).map((r) => r.edge.id),
              ]);
            }
            // The tail frame turns the next segment from the default
            // shot-cut continuation into first-frame lock; drop the
            // auto-written shot-cut opening note (never user-edited text).
            const targetMeta = parseMeta(target.meta);
            if (
              seamChoiceOfMeta(targetMeta) !== "shot-cut" &&
              /^(镜头切换承接|智能切镜)/.test(targetMeta.openingState ?? "")
            ) {
              await db
                .update(schema.nodes)
                .set({
                  meta: JSON.stringify({
                    ...targetMeta,
                    openingState: parseMeta(source.meta).endingState ?? "",
                  }),
                  updatedAt: new Date(),
                })
                .where(eq(schema.nodes.id, target.id));
            }
            linkedToTitle = target.title || "下一段";
            break;
          }
        }
      }
      await touchCanvas(ctx, source.canvasId);
      ctx.invalidateQueries();
      return { id: inserted.id, linkedToTitle };
    },
  }),

  setSegmentSeam: defineAction({
    description:
      "改这个接缝的承接方式： sets ONE seam's continuation (stored on the downstream segment) to 一镜到底 tail-frame hand-off or 智能切镜 with a cut type （普通/硬切、相似、视觉、甩镜、遮挡）, leaving every other seam untouched so mixed chains work (e.g. seam 1 一镜到底, seam 2 智能切镜遮挡）. Rewrites both neighbouring prompts' seam staging and opening/ending state notes, guarantees boundary no-cut intervals for a one-take seam, and disconnects a linked previous tail frame when switching to smart cut (frame node kept). Manual generation, preview, copy prompt, queue and stitch all read the saved choice.",
    request: z.object({
      nodeId: z.number().int(),
      mode: seamChoiceSchema,
      cutType: cutTypeSchema.optional(),
    }),
    response: z.object({
      nodeId: z.number(),
      prevNodeId: z.number(),
      seamMode: seamChoiceSchema,
      seamLabel: z.string(),
      cut: z
        .object({
          type: cutTypeSchema,
          label: z.string(),
          reason: z.string(),
          detail: z.string(),
          source: cutSourceSchema,
        })
        .nullable(),
      disconnectedTailCount: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      return setSegmentSeamInternal(ctx, {
        nodeId: args.nodeId,
        mode: args.mode,
        cutType: args.cutType,
        source: "user",
      });
    },
  }),

  setNoCutIntervals: defineAction({
    description:
      "段内无切镜区间： saves a video segment's no-cut intervals (segment-local seconds, e.g. 10–20s of a 20s segment runs 一镜到底 into the next segment while earlier internal cuts stay legal). Intervals are validated against the segment duration, sorted/merged, written into the prompt's 段内切镜/无切镜区间 line, and checked by 提示词体检： an internal cut strictly inside an interval warns and is not injected. Pass an empty list to clear.",
    request: z.object({
      nodeId: z.number().int(),
      intervals: z.array(noCutIntervalSchema).max(12),
    }),
    response: z.object({
      nodeId: z.number(),
      intervals: z.array(noCutIntervalSchema),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "video" || isStitchedOutputNode(node)) {
        throw new Error("只有视频段能标无切镜区间");
      }
      if (node.status === "generating") {
        throw new Error("这一段正在生成，等它完成后再改无切镜区间");
      }
      const meta = parseMeta(node.meta);
      const duration = Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC);
      for (const interval of args.intervals) {
        if (!(interval.endSec > interval.startSec)) {
          throw new Error(
            `无切镜区间 ${fmtSec(interval.startSec)}–${fmtSec(interval.endSec)}秒不成立：结束秒要大于开始秒`,
          );
        }
        if (interval.endSec > duration + 0.05) {
          throw new Error(
            `无切镜区间到${fmtSec(interval.endSec)}秒，超过这一段时长${fmtSec(duration)}秒；先改段时长，或把区间收到段内`,
          );
        }
      }
      const intervals = normalizeNoCutIntervals(
        args.intervals.map((i) => ({ ...i, source: i.source ?? "user" })),
        duration,
      );
      const nextMeta: Meta = { ...meta, noCutIntervals: intervals };
      const incoming = await incomingSeamDescriptor(ctx, node);
      const outgoing = await outgoingSeamDescriptor(ctx, node);
      const body = rewriteSegmentBody(node, nextMeta, incoming, outgoing);
      await db
        .update(schema.nodes)
        .set({ body, meta: JSON.stringify(nextMeta), updatedAt: new Date() })
        .where(eq(schema.nodes.id, node.id));
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      const violating = violatingInternalCuts(meta.internalCuts ?? [], intervals);
      return {
        nodeId: node.id,
        intervals,
        message:
          intervals.length === 0
            ? "无切镜区间已清空，这一段段内切镜按清单正常注入。"
            : `无切镜区间已保存：${noCutIntervalsSummary(intervals)}，区间内不切镜、只用镜头运动${
                violating.length > 0
                  ? `；注意有${violating.length}次段内切镜落在区间内，体检会警告且不注入`
                  : ""
              }。`,
      };
    },
  }),

  setInternalCutScaleAnchor: defineAction({
    description:
      "景别占比锚点： sets or clears one internal cut's shot-scale anchor on a saved video segment (subject + width ceiling as % of frame width, injected as a first-frame-after-cut constraint in the segment prompt, generation preview and generation). Pass maxWidthPct null to clear the anchor entirely (no injection). The cut type/source and every other cut stay untouched; a cut inside a no-cut interval or on a legacy whole-segment one-take node saves the anchor record-only and says so.",
    request: z.object({
      nodeId: z.number().int(),
      cutIndex: z.number().int().min(0).max(29),
      subject: z.string().trim().max(100).optional(),
      maxWidthPct: z.number().min(0.5).max(100).nullable(),
    }),
    response: z.object({
      nodeId: z.number(),
      internalCuts: z.array(internalCutSchema),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "video" || isStitchedOutputNode(node)) {
        throw new Error("只有视频段能改景别占比锚点");
      }
      if (node.status === "generating") {
        throw new Error("这一段正在生成，等它完成后再改景别占比锚点");
      }
      const meta = parseMeta(node.meta);
      const cuts = meta.internalCuts ?? [];
      const cut = cuts[args.cutIndex];
      if (!cut) {
        throw new Error(
          cuts.length === 0
            ? "这一段没有段内切镜清单（旧节点或机械拆段），没有可设锚点的切镜；重新智能分镜会生成清单和锚点建议"
            : `这一段只有${cuts.length}次段内切镜，没有第${args.cutIndex + 1}次`,
        );
      }
      const updated = makeInternalCut({
        ...cut,
        scaleSubject:
          args.maxWidthPct == null
            ? undefined
            : args.subject?.trim() || cut.scaleSubject || "主体",
        scaleMaxWidthPct: args.maxWidthPct ?? undefined,
        scaleSource: args.maxWidthPct == null ? undefined : "user",
        scaleReason:
          args.maxWidthPct == null
            ? undefined
            : "你在详情里改定的景别占比锚点。",
      });
      const internalCuts = cuts.map((c, j) =>
        j === args.cutIndex ? updated : c,
      );
      const nextMeta: Meta = { ...meta, internalCuts };
      const incoming = await incomingSeamDescriptor(ctx, node);
      const outgoing = await outgoingSeamDescriptor(ctx, node);
      const body = rewriteSegmentBody(node, nextMeta, incoming, outgoing);
      await db
        .update(schema.nodes)
        .set({ body, meta: JSON.stringify(nextMeta), updatedAt: new Date() })
        .where(eq(schema.nodes.id, node.id));
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      const intervals = normalizeNoCutIntervals(
        meta.noCutIntervals ?? [],
        Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC),
      );
      const notInjected = isLegacyWholeOneTake(meta)
        ? "这一段是旧整段一镜到底标记，清单只留痕，锚点暂不注入。"
        : intervalContainingCut(updated, intervals)
          ? "这次切镜落在无切镜区间内，锚点随切镜一起不注入；把切镜移到区间外或缩短区间后才注入。"
          : "";
      return {
        nodeId: node.id,
        internalCuts,
        message:
          args.maxWidthPct == null
            ? `约${fmtSec(cut.atSec)}秒切镜的景别占比锚点已清空，生成拼词不再注入这一处的第一帧景别约束。${notInjected}`
            : `景别占比锚点已保存：约${fmtSec(cut.atSec)}秒切镜后第一帧，${scaleAnchorLabel(updated)}（主体宽度不超过画面宽度${fmtPct(args.maxWidthPct)}%），已写进本段提示词，生成前预览可核对。${notInjected}`,
      };
    },
  }),

  composePrompt: defineAction({
    description: "Assembles the full generation prompt for a node, including any linked prompt node's full text, reference-lock rules and seam states, for copying into chat.",
    request: z.object({ nodeId: z.number().int() }),
    response: z.object({ text: z.string() }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      return { text: await composePrompt(ctx, node) };
    },
  }),

  previewGeneration: defineAction({
    description:
      "生成前拼词预览 (read-only): assembles exactly what generation would send for an image node （文生图 and 图生图 separately) or a video segment — final prompt text per mode from the same assembly generation uses (built-in text prompt, preset prompt with orientation lines, or the background-generation payload), references in send order with lock roles and sent/not-sent marking （文生图 sends none), the selected model （自带 or preset, incomplete/deleted presets flagged), incoming seam mode/label/source/reason and outgoing seam （逐接缝承接：一镜到底尾帧承接 or 智能切镜）, smart cut type （普通/硬切、相似、视觉、甩镜、遮挡；旧节点按普通镜头切换）, the segment's 段内切镜清单 and 无切镜区间 (internal cuts with beat points/types and per-cut 景别占比锚点 — subject-width ceiling injected as a first-frame-after-cut constraint, visible in the composed prompt — plus no-cut intervals; recorded list/intervals are authoritative in the composed prompt, cuts inside an interval warn and are not injected, only a legacy whole-segment one-take list is record-only) and duration for video, which linked prompt nodes' full text is included, and concentrated warnings (empty brief, reversed prompt link, reference without a picture, over-30-second unsplit, incomplete preset, declared first-frame lock without a tail frame, 文生图 ignoring references) plus 提示词体检 warnings from pure local rules (no model call, zero quota: dialogue vs 无对白， lock-face wording with no 人物档案/lock-face picture, duplicate lock roles, 图N beyond the linked pictures, timeline vs segment duration without repeating the over-30-second warning, first-frame lock vs shot-cut wording, hard-cut vs named transition technique, saved cut type vs opening/ending states, segment-internal cuts inside a no-cut interval, 景别占比锚点 vs brief shot-scale wording （特写 vs ≤25% anchor), legacy whole-segment one-take vs internal cuts, missing boundary intervals for one-take seams, internal hard-cut vs named technique, internal cuts dense enough to push the average shot under ~2.5s, last internal cut vs outgoing seam staging, subtitle conflicts, 图N role mismatches — each quoting both snippets, warning only, never blocking or auto-editing). An optional unsaved panel draft is composed as-is without writing it. Creates nothing, starts no generation, and generation is never gated on it.",
    request: z.object({
      nodeId: z.number().int(),
      draft: z
        .object({
          title: z.string().max(200),
          body: z.string().max(20000),
          meta: metaSchema,
        })
        .optional(),
    }),
    response: generationPreviewOut,
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      return buildGenerationPreview(ctx, node, args.draft);
    },
  }),

  listImageModelPresets: defineAction({
    description:
      "Lists the user's saved preset image-generation models (global across canvases). API keys are never returned, only whether one is set and whether the preset is complete enough to generate with.",
    request: z.object({}),
    response: z.object({ presets: z.array(presetOut) }),
    async handler(ctx) {
      const rows = await listPresets(ctx, "image");
      return { presets: rows.map(toPresetOut) };
    },
  }),

  createImageModelPreset: defineAction({
    description:
      "Saves a new preset image-generation model (name, full endpoint URL, model name, API key, protocol). Incomplete presets can be saved as drafts but cannot generate until endpoint, model, and key are all filled in.",
    request: z.object({
      name: z.string().trim().max(80).default(""),
      endpoint: z.string().trim().max(500).default(""),
      model: z.string().trim().max(200).default(""),
      apiKey: z.string().max(500).optional(),
      protocol: presetProtocolSchema.default("openai-chat-completions"),
    }),
    response: z.object({ preset: presetOut }),
    async handler(ctx, args) {
      const preset = await createPreset(ctx, "image", args);
      return { preset: toPresetOut(preset) };
    },
  }),

  updateImageModelPreset: defineAction({
    description:
      "Updates a preset image-generation model. Leaving apiKey empty keeps the saved key; pass clearApiKey to remove it. The full key is never returned.",
    request: z.object({
      id: z.number().int(),
      name: z.string().trim().max(80),
      endpoint: z.string().trim().max(500),
      model: z.string().trim().max(200),
      apiKey: z.string().max(500).optional(),
      clearApiKey: z.boolean().optional(),
      protocol: presetProtocolSchema.default("openai-chat-completions"),
    }),
    response: z.object({ preset: presetOut }),
    async handler(ctx, args) {
      const preset = await updatePreset(ctx, "image", args);
      return { preset: toPresetOut(preset) };
    },
  }),

  duplicateImageModelPreset: defineAction({
    description:
      "Copies a preset image-generation model, including its saved API key (copied server-side only, never returned to the client).",
    request: z.object({ id: z.number().int() }),
    response: z.object({ preset: presetOut }),
    async handler(ctx, args) {
      const preset = await duplicatePreset(ctx, "image", args.id);
      return { preset: toPresetOut(preset) };
    },
  }),

  deleteImageModelPreset: defineAction({
    description:
      "删除预设模型（可撤销）： soft-deletes a preset image-generation model into the trash and clears that selection from image nodes using it (they return to the built-in model); undo/回收站 restore brings the preset back and re-selects it on nodes that have not chosen another model meanwhile. The API key stays server-side and is only dropped on purge.",
    request: z.object({ id: z.number().int() }),
    response: deletionResultResponse,
    async handler(ctx, args): Promise<z.infer<typeof deletionResultResponse>> {
      return deletePreset(ctx, "image", args.id);
    },
  }),

  listVisionModelPresets: defineAction({
    description:
      "Lists the user's saved preset vision models for the manual consistency check (global across canvases), plus which one is currently selected for checking (selectedPresetId null = built-in vision model; the choice is remembered server-side). API keys are never returned, only whether one is set and whether the preset is complete enough to check with.",
    request: z.object({}),
    response: z.object({
      presets: z.array(presetOut),
      selectedPresetId: z.number().nullable(),
    }),
    async handler(ctx) {
      const rows = await listPresets(ctx, "vision");
      return {
        presets: rows.map(toPresetOut),
        selectedPresetId: await getConsistencyVisionPresetId(ctx),
      };
    },
  }),

  createVisionModelPreset: defineAction({
    description:
      "Saves a new preset vision model for consistency checking (name, full endpoint URL, model name, API key; OpenAI-compatible POST /v1/chat/completions, non-streaming, multimodal image_url input with a text verdict back). Incomplete presets can be saved as drafts but cannot check until endpoint, model, and key are all filled in.",
    request: z.object({
      name: z.string().trim().max(80).default(""),
      endpoint: z.string().trim().max(500).default(""),
      model: z.string().trim().max(200).default(""),
      apiKey: z.string().max(500).optional(),
      protocol: presetProtocolSchema.default("openai-chat-completions"),
    }),
    response: z.object({ preset: presetOut }),
    async handler(ctx, args) {
      const preset = await createPreset(ctx, "vision", args);
      return { preset: toPresetOut(preset) };
    },
  }),

  updateVisionModelPreset: defineAction({
    description:
      "Updates a preset vision model. Leaving apiKey empty keeps the saved key; pass clearApiKey to remove it. The full key is never returned.",
    request: z.object({
      id: z.number().int(),
      name: z.string().trim().max(80),
      endpoint: z.string().trim().max(500),
      model: z.string().trim().max(200),
      apiKey: z.string().max(500).optional(),
      clearApiKey: z.boolean().optional(),
      protocol: presetProtocolSchema.default("openai-chat-completions"),
    }),
    response: z.object({ preset: presetOut }),
    async handler(ctx, args) {
      const preset = await updatePreset(ctx, "vision", args);
      return { preset: toPresetOut(preset) };
    },
  }),

  duplicateVisionModelPreset: defineAction({
    description:
      "Copies a preset vision model, including its saved API key (copied server-side only, never returned to the client).",
    request: z.object({ id: z.number().int() }),
    response: z.object({ preset: presetOut }),
    async handler(ctx, args) {
      const preset = await duplicatePreset(ctx, "vision", args.id);
      return { preset: toPresetOut(preset) };
    },
  }),

  deleteVisionModelPreset: defineAction({
    description:
      "删除视觉预设（可撤销）： soft-deletes a preset vision model into the trash; if it was the selected consistency-check model, checking returns to the built-in vision model, and undo/回收站 restore brings the preset back and re-selects it when no other check model was chosen meanwhile. The API key stays server-side and is only dropped on purge.",
    request: z.object({ id: z.number().int() }),
    response: deletionResultResponse,
    async handler(ctx, args): Promise<z.infer<typeof deletionResultResponse>> {
      return deletePreset(ctx, "vision", args.id);
    },
  }),

  setConsistencyVisionModel: defineAction({
    description:
      "Chooses which model the manual consistency check uses, remembered globally across canvases and reopenings: presetId null = built-in vision model (default), otherwise a saved preset vision model (an incomplete preset may be selected, but checking stays disabled with the missing fields named until it is completed — never a silent fallback).",
    request: z.object({ presetId: z.number().int().nullable() }),
    response: z.object({ selectedPresetId: z.number().nullable() }),
    async handler(ctx, args) {
      if (args.presetId != null) {
        const preset = await getPreset(ctx, args.presetId, "vision");
        if (!preset) {
          throw new Error("这个视觉预设不存在，可能已被删除，请重新选择检查模型");
        }
      }
      await setConsistencyVisionPresetId(ctx, args.presetId);
      ctx.invalidateQueries();
      return { selectedPresetId: args.presetId };
    },
  }),

  generateImage: defineAction({
    description:
      "文生图 (text-to-image): generates an image for an image node directly from its prompt text only, without any linked reference images, and stores it on the canvas as a new current result version (the previous result stays in version history, restorable; a failed generation adds no version). Uses the built-in model by default, or the node's selected preset image model (plain-text chat-completions content) when one is chosen. A preset reply may mix text with several markdown images in message.content; all are kept in order, extras in new sibling image nodes, each recording its own first version. Every generated version also records its 生成参数 snapshot (exact final prompt, method, model, orientation, reference list with roles/sources/sent marking) for version-history inspection and 按此参数新建节点.",
    request: z.object({ nodeId: z.number().int() }),
    response: generationResponse,
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      const meta = parseMeta(node.meta);
      if (node.kind === "image" && meta.imageModelPresetId != null) {
        return generateWithPreset(ctx, node, "text");
      }
      const briefError = await generationBriefError(ctx, node);
      if (briefError) return { ok: false, error: briefError };
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.nodes)
        .set({ status: "generating", meta: JSON.stringify({ ...meta, error: undefined }), updatedAt: new Date() })
        .where(eq(schema.nodes.id, args.nodeId));
      ctx.invalidateQueries();
      try {
        const prompt = await builtInTextPrompt(ctx, node);
        // 生成参数快照：文生图 sends no reference picture, but the
        // linked references/profiles are recorded as not sent.
        const generationParams = await buildGenerationParams(ctx, {
          node,
          method: "text",
          prompt,
          model: {
            kind: "builtin",
            label: "自带模型",
            presetId: null,
            presetName: null,
            presetModel: null,
          },
          sentNodeIds: [],
          promptRefMode: "all",
        });
        const media = await ctx.tool.generate_media(prompt, {
          orientation: meta.orientation ?? "landscape",
        });
        const saved = await appendResultVersion(ctx, args.nodeId, {
          blobKey: media.blobKey,
          contentType: media.contentType,
          method: "text",
          modelName: "自带模型",
          generationParams,
        });
        ctx.invalidateQueries();
        return {
          ok: true,
          error: null,
          versionNumber: saved.versionNumber,
          versionCount: saved.versionCount,
        };
      } catch (e) {
        const message = e instanceof Error ? e.message : "生成失败";
        await db
          .update(schema.nodes)
          .set({
            status: "failed",
            meta: JSON.stringify({ ...meta, error: message }),
            updatedAt: new Date(),
          })
          .where(eq(schema.nodes.id, args.nodeId));
        ctx.invalidateQueries();
        return { ok: false, error: message };
      }
    },
  }),

  requestGeneration: defineAction({
    description:
      "Starts background generation for a video segment, or 图生图 (image-to-image) for an image node honoring its linked reference images and their lock roles; the result returns through completeGeneration and is saved as a new current result version (previous results stay restorable in version history). When the image node has a preset image model selected, 图生图 instead calls that preset directly from the server (text + image_url parts, references in link order) and referenceImages must carry exactly the linked reference pictures in order. Video always uses the built-in model. Refused while the segment holds a place in a batch generation queue (queued/running), so a segment never generates twice at once. A segment whose incoming seam is 一镜到底 (meta.seamMode, or legacy meta.oneTake, with a previous segment) first extracts/links the previous segment's current-version tail frame as 图1 （取上一段尾帧并生成， refreshing a stale frame); when the previous segment has no result yet it is refused with a 等待上一段 message and never starts shot-cut instead; a 智能切镜 seam starts directly without a tail frame. A preset reply may mix text with several markdown images in message.content; all are kept in order, extras in new sibling image nodes, each recording its own first version. The generation-parameter snapshot captured at start (exact prompt, references in send order with roles/sources, model, seam) is saved on the resulting version.",
    request: z.object({
      nodeId: z.number().int(),
      referenceImages: z
        .array(
          z.object({
            nodeId: z.number().int(),
            dataBase64: z.string().min(1).max(40_000_000),
            mimeType: z.string().max(100).optional(),
          }),
        )
        .max(12)
        .optional(),
    }),
    response: generationResponse,
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      const meta = parseMeta(node.meta);
      if (node.kind === "image" && meta.imageModelPresetId != null) {
        return generateWithPreset(ctx, node, "image", args.referenceImages ?? []);
      }
      // A segment holding a queue place must not also start standalone:
      // the queue launches it in chain order, and a second start would
      // double-generate the same segment.
      const queuedItem = await activeQueueItemForNode(ctx, node.id);
      if (queuedItem) {
        return {
          ok: false,
          error: `这一段已在批量生成队列中（${queuedItem.status === "running" ? "生成中" : "排队中"}），等队列轮到它或先取消队列，再单独生成，避免双开`,
        };
      }
      if (node.status === "generating") {
        return { ok: false, error: "这一段正在生成中，等它完成后再重新生成" };
      }
      // 一镜到底-seam manual start （取上一段尾帧并生成）: the tail frame is
      // ensured first — extracted from the previous segment's current
      // version and linked as 图1, refreshing a stale one — and only
      // then does generation start. No previous result means no start:
      // never a quiet shot-cut. Serialized with queue operations so a
      // queue advance cannot race the hand-off.
      if (isOneTakeSegment(node)) {
        const refs = await incomingRefs(ctx, node.id);
        const prev = prevSegmentRef(refs)?.node;
        if (prev) {
          return withQueueLock(async () => {
            const fresh = await getNode(ctx, node.id);
            const queuedNow = await activeQueueItemForNode(ctx, node.id);
            if (queuedNow) {
              return {
                ok: false,
                error: `这一段已在批量生成队列中（${queuedNow.status === "running" ? "生成中" : "排队中"}），等队列轮到它或先取消队列，再单独生成，避免双开`,
              };
            }
            if (fresh.status === "generating") {
              return { ok: false, error: "这一段正在生成中，等它完成后再重新生成" };
            }
            const freshPrev = await getNode(ctx, prev.id).catch(() => null);
            if (!freshPrev) {
              return {
                ok: false,
                error:
                  "等待上一段：一镜到底需要上一段的尾帧作首帧，但上一段节点已删除或不在画布上，这一段没有启动，也不会按智能切镜生成。恢复上一段，或把这个接缝改成智能切镜后再生成。",
              };
            }
            let tailNote: string;
            try {
              const ensured = await ensureOneTakeTailFrame(ctx, freshPrev, fresh);
              tailNote = ensured.message;
            } catch (error) {
              return {
                ok: false,
                error:
                  error instanceof Error
                    ? error.message
                    : "自动取上一段尾帧失败，这一段没有启动",
              };
            }
            const started = await startBackgroundGeneration(ctx, fresh);
            return { ...started, tailFrameNote: tailNote };
          });
        }
      }
      return startBackgroundGeneration(ctx, node);
    },
  }),

  refreshOneTakeTailFrame: defineAction({
    description:
      "一键按上一段当前版重新取尾帧： for a segment whose incoming seam is 一镜到底， extracts the previous segment's current-version tail frame on the host and links it in front as 图1 (creating the visible auto tail-frame reference node, refreshing it in place when it already exists, or replacing a stale manual tail's link while keeping that node on the canvas). Does not start generation and never changes an already-generated result of this segment. Errors plainly when the previous segment has no result yet （等待上一段）.",
    request: z.object({ nodeId: z.number().int() }),
    response: z.object({
      ok: z.literal(true),
      tailNodeId: z.number(),
      versionNumber: z.number().nullable(),
      action: z.enum(["reused", "created", "refreshed"]),
      message: z.string(),
    }),
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args) {
      return withQueueLock(async () => {
        const node = await getNode(ctx, args.nodeId);
        if (node.kind !== "video" || isStitchedOutputNode(node)) {
          throw new Error("只有视频段能取上一段尾帧");
        }
        await assertNotQueued(ctx, node.id, "重新取尾帧");
        if (node.status === "generating") {
          throw new Error("这一段正在生成中，等它完成后再重新取尾帧，避免和生成中的参考图冲突");
        }
        const refs = await incomingRefs(ctx, node.id);
        const prev = prevSegmentRef(refs)?.node;
        if (!prev) {
          throw new Error("这一段没有上一段（没有「接上一段」连线），没有尾帧可取");
        }
        const ensured = await ensureOneTakeTailFrame(ctx, prev, node);
        return { ok: true as const, ...ensured };
      });
    },
  }),

  completeGeneration: defineAction({
    description:
      "Receives a generated image or video file from the background generation task and saves it on its canvas node as a new current result version （图生图 for image nodes, 视频生成 for video segments; previous results stay restorable in version history); pass error instead when generation failed, which adds no version and leaves the current version unchanged. When the segment is the running item of a batch generation queue, this also marks that queue item done/failed and starts the next queued segment (per seam: when the next segment's incoming seam is 一镜到底 that first extracts this segment's tail frame and links it as 图1, and on failure that segment settles as waiting instead of starting, while later 智能切镜 segments still run), or settles the queue as cancelled when the user cancelled while it was generating. The parameter snapshot parked at generation start is written onto the saved version; a failed completion discards it and adds no version.",
    request: z.object({
      nodeId: z.number().int(),
      media: z
        .union([
          z.string().min(1),
          z.looseObject({
            dataBase64: z.string().min(1),
            mimeType: z.string().optional(),
          }),
        ])
        .optional(),
      mimeType: z.string().max(100).optional(),
      error: z.string().max(2000).optional(),
    }),
    response: okResponse,
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      return withQueueLock(async () => {
        // A node deleted while generating keeps its result in the trash:
        // the version is saved on the trashed node and restoring reveals
        // it. Only a purge makes this write-back fail.
        const node = await getNodeIncludingDeleted(ctx, args.nodeId);
        if (!node) throw new Error("节点不存在，可能已被彻底删除");
        const meta = parseMeta(node.meta);
        const db = ctx.db<typeof schema>();
        // The running queue item for this node, if this completion is
        // the queue's current segment returning.
        const queueItems = await db
          .select()
          .from(schema.generationQueueItems)
          .where(eq(schema.generationQueueItems.nodeId, args.nodeId))
          .orderBy(desc(schema.generationQueueItems.id));
        const runningItem = queueItems.find((i) => i.status === "running");
        // A duplicate completion for a segment whose queue item already
        // settled (and which is not generating again standalone) must
        // not append a second version or disturb the queue.
        if (
          !runningItem &&
          node.status !== "generating" &&
          !node.deletedAt &&
          queueItems.some(
            (i) => i.status === "done" || i.status === "failed",
          )
        ) {
          return { ok: true };
        }
        const dataBase64 =
          typeof args.media === "string" ? args.media : args.media?.dataBase64;
        const mimeType =
          args.mimeType ??
          (typeof args.media === "object" ? args.media.mimeType : undefined) ??
          (node.kind === "video" ? "video/mp4" : "image/png");
        if (!dataBase64) {
          const error = args.error ?? "生成没有返回文件";
          await db
            .update(schema.nodes)
            .set({
              status: "failed",
              meta: JSON.stringify({ ...meta, error }),
              // A failed generation appends no version and keeps no
              // parameter snapshot.
              pendingGenerationParams: null,
              updatedAt: new Date(),
            })
            .where(eq(schema.nodes.id, args.nodeId));
          if (runningItem) {
            await updateQueueItem(ctx, runningItem.id, {
              status: "failed",
              reason: error,
              finishedAt: new Date(),
            });
            await touchQueue(ctx, runningItem.queueId);
            // Failure does not stall the queue: advance starts the
            // next segment (or settles a cancelling queue). Per seam,
            // a one-take next segment settles as waiting （等待上一段）
            // instead of starting shot-cut, while smart-cut segments
            // behind it still launch.
            await advanceQueue(ctx, runningItem.queueId);
          }
          ctx.invalidateQueries();
          return { ok: true };
        }
        const ext = (mimeType.split("/")[1] ?? "bin").replace(/[^a-z0-9]/gi, "") || "bin";
        const key = `media/node-${args.nodeId}-${Date.now()}.${ext}`;
        await ctx.blobs.put(key, Buffer.from(dataBase64, "base64"), { contentType: mimeType });
        // 生成参数快照 parked at generation start; a completion with
        // none parked (generation started before recording existed)
        // snapshots the current assembly instead of leaving the
        // version unrecorded.
        let generationParams = parseGenerationParams(
          node.pendingGenerationParams,
        );
        if (!generationParams && (node.kind === "image" || node.kind === "video")) {
          try {
            const payload = await backgroundGenerationPayload(ctx, node);
            generationParams = await buildGenerationParams(ctx, {
              node,
              method: node.kind === "video" ? "video" : "image",
              prompt: payload.prompt,
              model: {
                kind: "builtin",
                label: "自带模型",
                presetId: null,
                presetName: null,
                presetModel: null,
              },
              sentNodeIds: payload.mediaRefs.map((r) => r.node.id),
              promptRefMode: "all",
              refs: payload.refs,
              effective: payload.effective,
              seam: payload.seam,
            });
          } catch {
            generationParams = null;
          }
        }
        const saved = await appendResultVersion(ctx, args.nodeId, {
          blobKey: key,
          contentType: mimeType,
          method: node.kind === "video" ? "video" : "image",
          modelName: "自带模型",
          generationParams,
        });
        await db
          .update(schema.nodes)
          .set({ pendingGenerationParams: null })
          .where(eq(schema.nodes.id, args.nodeId));
        if (runningItem) {
          await updateQueueItem(ctx, runningItem.id, {
            status: "done",
            reason: "",
            versionNumber: saved.versionNumber,
            finishedAt: new Date(),
          });
          await touchQueue(ctx, runningItem.queueId);
          await advanceQueue(ctx, runningItem.queueId);
        }
        ctx.invalidateQueries();
        return { ok: true };
      });
    },
  }),

  previewGenerationQueue: defineAction({
    description:
      "整链排队生成预检 (read-only): resolves the 接上一段 chain from any segment (fork/merge needs pathNodeIds, a cycle errors), then reports per segment whether it would queue, be skipped for already having a result (default mode), or be blocked — empty brief, over-30-second unsplit, linked reference without a picture, reversed prompt link, declared first-frame lock without a tail-frame picture, already generating, or already in a queue — with reasons, per-seam continuation notes (each seam separately 一镜到底 tail-frame hand-off or 智能切镜 with its cut type; a one-take seam's missing tail frame is not a blocker, a previous segment that cannot supply one is; a smart-cut seam never waits for a tail frame), per-segment 提示词体检 healthWarnings (pure local rules, no model call; shown for queued/skipped/blocked segments alike and never blocking), plus queue/skip/blocked counts. The legacy oneTake flag, when explicitly passed, simulates the old whole-chain override; omit it for per-seam derivation. Creates nothing and starts no generation.",
    request: z.object({
      nodeId: z.number().int(),
      pathNodeIds: z.array(z.number().int()).max(50).optional(),
      includeCompleted: z.boolean().default(false),
      oneTake: z.boolean().optional(),
    }),
    response: z.object({
      chainKey: z.string(),
      /** Derived: at least one seam is 一镜到底. */
      oneTake: z.boolean(),
      segments: z.array(queuePreviewSegmentOut),
      queueCount: z.number(),
      skipCount: z.number(),
      blockedCount: z.number(),
    }),
    async handler(ctx, args) {
      const chain = await resolveStitchChain(ctx, args.nodeId, args.pathNodeIds, "queue");
      const results = await precheckQueueEntries(
        ctx,
        chainEntries(chain.segments),
        args.includeCompleted,
        args.oneTake,
      );
      return {
        chainKey: chain.chainKey,
        oneTake: results.some((r) => r.seamMode === "one-take"),
        segments: results,
        queueCount: results.filter((r) => r.disposition === "queue").length,
        skipCount: results.filter((r) => r.disposition === "skip").length,
        blockedCount: results.filter((r) => r.disposition === "blocked").length,
      };
    },
  }),

  startGenerationQueue: defineAction({
    description:
      "整链排队生成： queues a whole 接上一段 video chain for generation in chain order, one segment at a time through the same background generation as single segments (same prompt assembly, reference order/roles and per-seam continuation; each result appends a version). Default mode queues only segments without a result plus failed ones and records existing-result segments as skipped; includeCompleted=true （全部重新生成， explicit opt-in) also re-runs segments that already have a result, appending new versions without overwriting. The precheck excludes blocked segments with reasons recorded instead of failing mid-queue. Queue state is persisted server-side and survives refresh; a segment already queued/running cannot be queued again, and a chain with an active queue cannot start another. Execution follows each seam separately: a segment after a 一镜到底 seam starts only after the previous segment's current-version tail frame has been extracted and linked in as 图1, and a failed previous segment leaves it waiting （等待上一段） instead of starting it shot-cut; a segment after a 智能切镜 seam does not depend on a tail frame, queues sequentially, and a previous failure does not block it. The legacy oneTake flag, when explicitly passed, first sets every seam to that choice (old whole-chain switch); omit it to keep per-seam choices.",
    request: z.object({
      nodeId: z.number().int(),
      pathNodeIds: z.array(z.number().int()).max(50).optional(),
      includeCompleted: z.boolean().default(false),
      oneTake: z.boolean().optional(),
    }),
    response: z.object({ queue: queueOut }),
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args) {
      return withQueueLock(async () => {
        const chain = await resolveStitchChain(ctx, args.nodeId, args.pathNodeIds, "queue");
        const db = ctx.db<typeof schema>();
        const existing = await db
          .select()
          .from(schema.generationQueues)
          .where(eq(schema.generationQueues.canvasId, chain.canvasId))
          .orderBy(desc(schema.generationQueues.id));
        const activeSameChain = existing.find(
          (q) =>
            q.chainKey === chain.chainKey &&
            (q.status === "running" || q.status === "cancelling"),
        );
        if (activeSameChain) {
          throw new Error(
            "这条链已有批量队列在进行（排队中/生成中的段不能重复入队），等它结束或先取消队列，再重新排队",
          );
        }
        if (args.oneTake != null) {
          await applyLegacyQueueSeamOverride(ctx, chain.segments, args.oneTake);
          const refreshed = await resolveStitchChain(
            ctx,
            args.nodeId,
            args.pathNodeIds,
            "queue",
          );
          chain.segments = refreshed.segments;
        }
        const entries = chainEntries(chain.segments);
        const results = await precheckQueueEntries(
          ctx,
          entries,
          args.includeCompleted,
        );
        const queue = await createAndStartQueue(ctx, {
          canvasId: chain.canvasId,
          chainKey: chain.chainKey,
          mode: args.includeCompleted ? "all" : "missing",
          entries,
          results,
        });
        return { queue };
      });
    },
  }),

  cancelGenerationQueue: defineAction({
    description:
      "取消队列： cancels every not-yet-started segment of a batch generation queue so nothing further starts. A segment already generating cannot truly be cancelled — it finishes and saves its version, the queue shows as cancelling until it returns, then settles as cancelled. Already done/failed/skipped/waiting items keep their recorded state, and the chain can be queued again afterwards; cancelling likewise stops at the current segment whatever its seam, and later segments never start.",
    request: z.object({ queueId: z.number().int() }),
    response: z.object({ queue: queueOut }),
    async handler(ctx, args) {
      return withQueueLock(async () => {
        const queue = await getQueue(ctx, args.queueId);
        if (queue.status === "done" || queue.status === "cancelled") {
          return { queue: await toQueueOut(ctx, queue) };
        }
        const items = await queueItemsOf(ctx, queue.id);
        for (const item of items.filter((i) => i.status === "queued")) {
          await updateQueueItem(ctx, item.id, {
            status: "cancelled",
            reason: "队列已取消，这一段没有启动",
            finishedAt: new Date(),
          });
        }
        const db = ctx.db<typeof schema>();
        const hasRunning = items.some((i) => i.status === "running");
        await db
          .update(schema.generationQueues)
          .set({
            status: hasRunning ? "cancelling" : "cancelled",
            finishedAt: hasRunning ? null : new Date(),
            updatedAt: new Date(),
          })
          .where(eq(schema.generationQueues.id, queue.id));
        ctx.invalidateQueries();
        return { queue: await toQueueOut(ctx, await getQueue(ctx, queue.id)) };
      });
    },
  }),

  retryFailedQueue: defineAction({
    description:
      "只重试失败段： creates a new batch queue containing only the failed segments of an earlier queue plus the segments left waiting （等待上一段） behind a 一镜到底 seam, in their original chain order, re-running the precheck first (a segment that is now blocked is recorded as skipped with the reason instead of starting). Segments that already succeeded are not re-run. Seam choices are re-derived from the nodes, so changing a waiting seam to 智能切镜 before retrying lets it run without the tail frame; a successful retry of the failed segment automatically extracts the tail frame and continues a waiting one-take segment, while smart-cut segments run regardless. Execution is sequential like any queue and results append versions.",
    request: z.object({ queueId: z.number().int() }),
    response: z.object({ queue: queueOut }),
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args) {
      return withQueueLock(async () => {
        const source = await getQueue(ctx, args.queueId);
        if (source.status === "running" || source.status === "cancelling") {
          throw new Error("这个队列还在进行，等它结束后再只重试失败段");
        }
        const sourceItems = await queueItemsOf(ctx, source.id);
        const failed = sourceItems.filter(
          (i) => i.status === "failed" || i.status === "waiting",
        );
        if (failed.length === 0) {
          throw new Error("这个队列没有失败或等待上一段的段，不需要重试");
        }
        const db = ctx.db<typeof schema>();
        const chainIds = source.chainKey.split("-").map(Number);
        const entries: QueuePrecheckEntry[] = [];
        for (const item of failed) {
          const rows = await db
            .select()
            .from(schema.nodes)
            .where(eq(schema.nodes.id, item.nodeId))
            .limit(1);
          const segment = rows[0];
          if (
            !segment ||
            segment.deletedAt ||
            segment.kind !== "video" ||
            isStitchedOutputNode(segment)
          ) {
            throw new Error(
              `${item.status === "waiting" ? "等待上一段的段" : "失败段"}「${item.titleSnapshot}」的节点已删除或不再是视频段，不能重试这一段；先恢复或整理画布，再整链重新排队`,
            );
          }
          const prevId = chainIds[item.position - 2];
          let prevSegment: NodeRow | null = null;
          if (prevId != null && Number.isInteger(prevId)) {
            const prevRows = await db
              .select()
              .from(schema.nodes)
              .where(eq(schema.nodes.id, prevId))
              .limit(1);
            prevSegment =
              prevRows[0] && !prevRows[0].deletedAt ? prevRows[0] : null;
          }
          const nextId = chainIds[item.position];
          let nextSegment: NodeRow | null = null;
          if (nextId != null && Number.isInteger(nextId)) {
            const nextRows = await db
              .select()
              .from(schema.nodes)
              .where(eq(schema.nodes.id, nextId))
              .limit(1);
            nextSegment =
              nextRows[0] && !nextRows[0].deletedAt ? nextRows[0] : null;
          }
          entries.push({
            segment,
            position: item.position,
            prevSegment,
            nextSegment,
          });
        }
        const results = await precheckQueueEntries(ctx, entries, true);
        const queue = await createAndStartQueue(ctx, {
          canvasId: source.canvasId,
          chainKey: source.chainKey,
          mode: "retry",
          entries,
          results,
        });
        return { queue };
      });
    },
  }),

  listNodeVersions: defineAction({
    description:
      "Lists a node's saved generation-result versions, newest first, with media URL, generation time, method （文生图/图生图/视频生成/上传/已有结果/拼接导出）, model snapshot, which one is current, each version's manual consistency-check verdict when the user has run one on it, and each generated version's 生成参数记录 snapshot (exact final prompt, method, model, orientation/duration, seam, prompt sources, linked 人物档案， and the reference list in effective order with 图N send numbering, lock roles, sources and sent/not-sent marking; references deleted since generation keep their snapshot title/role and are marked 原图已删除， replaced pictures and changed prompt/profile/preset are flagged). Uploads, stitch exports and pre-recording versions return generationParams null. Old versions are kept until deleted by hand; there is no auto-cleanup or cap.",
    request: z.object({ nodeId: z.number().int() }),
    response: z.object({
      versions: z.array(versionOut),
      versionCount: z.number(),
      currentVersionNumber: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      const rows = await versionsOf(ctx, args.nodeId);
      const reversed = [...rows].reverse();
      const paramsList = await enrichGenerationParams(
        ctx,
        reversed.map((v) => parseGenerationParams(v.generationParams)),
      );
      const versions = await Promise.all(
        reversed.map(async (v, i) => ({
          id: v.id,
          versionNumber: v.versionNumber,
          mediaUrl: await ctx.blobs.getUrl(v.blobKey),
          contentType: v.contentType,
          method: v.method,
          modelName: v.modelName,
          createdAt: v.createdAt.toISOString(),
          isCurrent: v.id === node.currentVersionId,
          consistency: parseConsistencyCheck(v),
          generationParams: paramsList[i] ?? null,
        })),
      );
      return {
        versions,
        versionCount: rows.length,
        currentVersionNumber:
          rows.find((v) => v.id === node.currentVersionId)?.versionNumber ?? null,
      };
    },
  }),

  restoreNodeVersion: defineAction({
    description:
      "设为当前： makes a saved result version the node's current version again, so the card, detail panel, frame extraction, convert-to-reference and reference feeding all use that version. Refused while the node is generating, to avoid racing the incoming result.",
    request: z.object({ nodeId: z.number().int(), versionId: z.number().int() }),
    response: z.object({
      ok: z.literal(true),
      versionNumber: z.number(),
      versionCount: z.number(),
    }),
    async handler(ctx, args): Promise<{
      ok: true;
      versionNumber: number;
      versionCount: number;
    }> {
      const node = await getNode(ctx, args.nodeId);
      if (node.status === "generating") {
        throw new Error("正在生成中，等新结果保存后再恢复版本，避免和生成写回冲突");
      }
      await assertNotQueued(ctx, args.nodeId, "恢复版本");
      const rows = await versionsOf(ctx, args.nodeId);
      const version = rows.find((v) => v.id === args.versionId);
      if (!version) throw new Error("这一版不存在，可能已被删除");
      const db = ctx.db<typeof schema>();
      const meta = parseMeta(node.meta);
      await db
        .update(schema.nodes)
        .set({
          blobKey: version.blobKey,
          contentType: version.contentType,
          currentVersionId: version.id,
          status: "done",
          meta: JSON.stringify({ ...meta, error: undefined }),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, args.nodeId));
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return {
        ok: true,
        versionNumber: version.versionNumber,
        versionCount: rows.length,
      };
    },
  }),

  deleteNodeVersion: defineAction({
    description:
      "删除单版结果（可撤销）： soft-deletes one saved result version into the trash, keeping its media until purge; other versions and the node's links are untouched. Deleting the current version switches the node to the newest remaining version, or back to no result when none remain; undo/回收站 restore returns the version to history and, if the current version has not changed meanwhile, sets it back as current. Refused while the node is generating.",
    request: z.object({ nodeId: z.number().int(), versionId: z.number().int() }),
    response: z.object({
      ok: z.literal(true),
      deletedVersionNumber: z.number(),
      currentVersionNumber: z.number().nullable(),
      versionCount: z.number(),
      trashId: z.number(),
      title: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args): Promise<{
      ok: true;
      deletedVersionNumber: number;
      currentVersionNumber: number | null;
      versionCount: number;
      trashId: number;
      title: string;
      message: string;
    }> {
      return withQueueLock(async () => {
        const node = await getNode(ctx, args.nodeId);
        if (node.status === "generating") {
          throw new Error("正在生成中，等新结果保存后再删除版本，避免和生成写回冲突");
        }
        await assertNotQueued(ctx, args.nodeId, "删除版本");
        const rows = await versionsOf(ctx, args.nodeId);
        const version = rows.find((v) => v.id === args.versionId);
        if (!version) throw new Error("这一版不存在，可能已被删除");
        const remaining = rows.filter((v) => v.id !== version.id);
        const wasCurrent = node.currentVersionId === version.id;
        const next = wasCurrent ? remaining[remaining.length - 1] : undefined;
        const nodeMeta = parseMeta(node.meta);
        const title = `「${node.title || "节点"}」第${version.versionNumber}版`;
        const record = await createDeletionRecord(ctx, {
          kind: "version",
          canvasId: node.canvasId,
          entityId: version.id,
          title,
          detail: `结果版本 · 第${version.versionNumber}版${version.modelName ? ` · ${version.modelName}` : ""}${wasCurrent ? " · 删除时是当前版" : ""}`,
          payload: {
            nodeId: node.id,
            versionNumber: version.versionNumber,
            wasCurrent,
            fallbackCurrentVersionId: wasCurrent ? (next?.id ?? null) : node.currentVersionId,
            nodeStatusBefore: node.status,
            nodeErrorBefore: nodeMeta.error,
            modelResponseTextBefore: nodeMeta.modelResponseText,
          },
        });
        const db = ctx.db<typeof schema>();
        await db
          .update(schema.nodeResultVersions)
          .set({ deletedAt: new Date(), deletionRecordId: record.id })
          .where(eq(schema.nodeResultVersions.id, version.id));
        let currentVersionNumber: number | null =
          remaining.find((v) => v.id === node.currentVersionId)?.versionNumber ?? null;
        if (wasCurrent) {
          if (next) {
            await db
              .update(schema.nodes)
              .set({
                blobKey: next.blobKey,
                contentType: next.contentType,
                currentVersionId: next.id,
                status: "done",
                meta: JSON.stringify({ ...nodeMeta, error: undefined }),
                updatedAt: new Date(),
              })
              .where(eq(schema.nodes.id, args.nodeId));
            currentVersionNumber = next.versionNumber;
          } else {
            await db
              .update(schema.nodes)
              .set({
                blobKey: null,
                contentType: null,
                currentVersionId: null,
                status: "draft",
                meta: JSON.stringify({
                  ...nodeMeta,
                  error: undefined,
                  modelResponseText: undefined,
                }),
                updatedAt: new Date(),
              })
              .where(eq(schema.nodes.id, args.nodeId));
            currentVersionNumber = null;
          }
        }
        await touchCanvas(ctx, node.canvasId);
        ctx.invalidateQueries();
        return {
          ok: true as const,
          deletedVersionNumber: version.versionNumber,
          currentVersionNumber,
          versionCount: remaining.length,
          trashId: record.id,
          title,
          message: wasCurrent
            ? currentVersionNumber != null
              ? `已删除第${version.versionNumber}版并进回收站，可撤销；当前版已切到第${currentVersionNumber}版`
              : `已删除第${version.versionNumber}版并进回收站，可撤销；这个节点已回到无结果状态`
            : `已删除第${version.versionNumber}版并进回收站，可撤销；其余${remaining.length}版和当前版都不受影响`,
        };
      });
    },
  }),

  createNodeFromVersionParams: defineAction({
    description:
      "按此参数新建节点： recreates a same-kind image/video node beside the source from one result version's 生成参数记录 snapshot — body, meta (orientation/duration/dialogue/sound/prohibitions/opening/ending/split scope/one-take), model selection and seam restored, still-existing prompt sources, 人物档案， direct references and the previous segment reconnected in the recorded order and roles so the next generation assembles the same way. Deleted references/profiles/previous segment/preset are skipped and reported in skipped (a deleted prompt source is restored as a copy of its snapshot text); prompt/profile/reference/preset pieces changed since generation are reconnected as they are now and named in warnings. The new node is a draft with no result and never auto-generates. Versions without a snapshot (uploads, stitch exports, pre-recording versions) are refused with the reason.",
    request: z.object({
      nodeId: z.number().int(),
      versionId: z.number().int(),
    }),
    response: z.object({
      id: z.number(),
      title: z.string(),
      message: z.string(),
      skipped: z.array(z.string()),
      warnings: z.array(z.string()),
      restored: z.object({
        promptSources: z.number(),
        characters: z.number(),
        directReferences: z.number(),
        prevSegment: z.boolean(),
      }),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      const rows = await versionsOf(ctx, args.nodeId);
      const version = rows.find((v) => v.id === args.versionId);
      if (!version) throw new Error("这一版不存在，可能已被删除");
      return createNodeFromGenerationParams(ctx, node, version);
    },
  }),

  checkConsistency: defineAction({
    description:
      "手动一致性检查 (manual only — runs solely when the user clicks 「检查一致性」; generation, panel open and refresh never trigger it, so no model quota is spent unasked): judges an image/video node's CURRENT result version against its linked 人物档案 and 锁脸/锁服装/锁背景 references (effective order, at most two pictures per item) with the selected check model — the built-in vision model by default, or the user's preset vision model (visionPresetId; omitted follows the remembered global selection, null forces built-in; an incomplete or deleted preset fails readably with no verdict written and no silent fallback to built-in). The client supplies the picture bytes (result picture, or a video's first/middle/last frames, plus the reference pictures in the server's selection order — validated before any model call). Returns per-item verdicts （脸/服装/背景/禁止项： 一致/轻微漂移/明显不一致， or 无参考，未检查 when that item has no reference) and stores them on the judged version (with the check model name recorded) for version history and the card chip; a regenerated version starts unchecked. Only reports — never regenerates or edits the picture. A failed check writes no verdict and can be retried.",
    request: z.object({
      nodeId: z.number().int(),
      resultImages: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(8_000_000),
            mimeType: z.enum(["image/jpeg", "image/png"]),
            label: z.string().max(40),
          }),
        )
        .min(1)
        .max(3),
      referenceImages: z
        .array(
          z.object({
            nodeId: z.number().int(),
            dataBase64: z.string().min(1).max(8_000_000),
            mimeType: z.enum(["image/jpeg", "image/png"]),
          }),
        )
        .max(6),
      /**
       * Check model: a preset vision model id, null for the built-in
       * vision model, omitted to follow the remembered global selection.
       */
      visionPresetId: z.number().int().nullable().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      versionNumber: z.number().nullable(),
      check: consistencyCheckOut.nullable(),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "image" && node.kind !== "video") {
        throw new Error("只有图片或视频段节点能检查一致性");
      }
      if (node.status === "generating") {
        throw new Error("正在生成中，等新结果保存后再检查，避免查到旧版");
      }
      const versions = await versionsOf(ctx, node.id);
      const current = versions.find((v) => v.id === node.currentVersionId);
      if (!current || !node.blobKey) {
        throw new Error("还没有生成结果，先生成一版再检查一致性");
      }
      const isVideo = node.kind === "video";
      if (isVideo && !current.contentType?.startsWith("video/")) {
        throw new Error("当前版不是视频文件，抽不了帧检查；换一版视频结果再检查");
      }
      if (!isVideo && !current.contentType?.startsWith("image/")) {
        throw new Error("当前版不是图片文件，检查不了；换一版图片结果再检查");
      }
      if (args.resultImages.length !== (isVideo ? 3 : 1)) {
        throw new Error(
          isVideo
            ? "视频检查需要首/中/尾3帧，帧没带全，刷新画布后再点「检查一致性」"
            : "结果图没带上，刷新画布后再点「检查一致性」",
        );
      }
      const plan = consistencyPlan(await effectiveRefs(ctx, node.id));
      if (plan.blockedReason) throw new Error(plan.blockedReason);
      const expectedIds = plan.refs.map(({ ref }) => ref.node.id);
      const suppliedIds = args.referenceImages.map((r) => r.nodeId);
      if (
        expectedIds.length !== suppliedIds.length ||
        expectedIds.some((id, i) => suppliedIds[i] !== id)
      ) {
        throw new Error(
          "参考图没有带全（或顺序对不上），还没有调用模型。刷新画布后重新点「检查一致性」",
        );
      }

      // Which checker: explicit choice from the panel selector, else the
      // remembered global selection. A deleted/incomplete preset is a
      // readable failure before any model call — never a quiet switch
      // back to the built-in model.
      const visionPresetId =
        args.visionPresetId !== undefined
          ? args.visionPresetId
          : await getConsistencyVisionPresetId(ctx);
      let visionPreset: PresetRow | null = null;
      if (visionPresetId != null) {
        visionPreset = await getPreset(ctx, visionPresetId, "vision");
        if (!visionPreset) {
          return {
            ok: false,
            error:
              "选中的视觉预设已被删除，没有调用模型、没有写入结论。请在一致性检查里重新选择检查模型（不会自动改用自带视觉模型）。",
            versionNumber: current.versionNumber,
            check: null,
          };
        }
        const missing = missingPresetFields(visionPreset);
        if (missing.length > 0) {
          return {
            ok: false,
            error: `预设视觉模型「${visionPreset.name || "未命名预设"}」还没填完整（缺${missing.join("、")}），补齐前不能用它检查，也不会改用自带视觉模型。去「模型配置 · 视觉模型」补齐，或改选自带视觉模型。没有写入结论。`,
            versionNumber: current.versionNumber,
            check: null,
          };
        }
        const badEndpoint = endpointError(visionPreset.endpoint);
        if (badEndpoint) {
          return {
            ok: false,
            error: `预设视觉模型「${visionPreset.name}」的${badEndpoint}。没有写入结论，改好配置后再试，或换自带视觉模型重试。`,
            versionNumber: current.versionNumber,
            check: null,
          };
        }
      }
      const checkModelName = visionPreset
        ? `预设「${visionPreset.name || "未命名预设"}」${visionPreset.model.trim() ? ` · ${visionPreset.model.trim()}` : ""}`
        : "自带视觉模型";

      const resultLabels = args.resultImages.map((r) => r.label || "结果图");
      const refLabels = plan.refs.map(
        ({ ref }) =>
          `${refRole(ref)}参考「${ref.node.title || "参考图"}」${
            ref.source === "character" && ref.character
              ? `（来自人物档案「${characterName(ref.character)}」）`
              : "（直连）"
          }`,
      );
      const imageList = [
        ...resultLabels.map(
          (label, i) =>
            `第${i + 1}张：待检查的${isVideo ? `视频${label}` : "结果图"}`,
        ),
        ...refLabels.map(
          (label, i) => `第${resultLabels.length + i + 1}张：${label}`,
        ),
      ];
      const itemLines = CONSISTENCY_ITEMS.map(({ key, label }) => {
        if (!plan.checkable[key]) {
          return `- ${key}（${label}）：无参考，未检查（status 填 unchecked，note 填「无参考，未检查」）`;
        }
        if (key === "face")
          return "- face（脸）：结果里的人与锁脸参考是不是同一张脸——脸型、眼距、眉形、鼻梁、嘴唇、下颌线、肤色、发型逐项看；角度/表情/光线不同不算漂移，五官比例或发型明显变了才算";
        if (key === "outfit")
          return "- outfit（服装）：结果里的服装与锁服装参考（或档案固定服装文字）的款式、颜色、长短袖、裙长/裤长是否一致";
        if (key === "background")
          return "- background（背景）：结果的场景与锁背景参考是否同一场景，标志性元素有没有缺失、或串入参考里没有的场景元素；机位不同不算不一致";
        return "- prohibitions（禁止项）：结果有没有违反档案禁止项（如瘦脸、放大眼睛、无字幕水印），逐条核对";
      });
      const profileText = plan.profileTexts
        .map((p) => `人物档案「${p.name}」：\n${p.lines.join("\n")}`)
        .join("\n\n");
      const prompt = [
        `检查一张${isVideo ? "视频（首/中/尾3帧）" : "图片"}生成结果与参考图的一致性。随附图片顺序：`,
        imageList.join("\n"),
        profileText ? `档案文字规则：\n${profileText}` : "",
        "逐项判断，每项给 status 和一句具体说明（note 说清哪里一致或哪里变了；视频指出是哪一帧）：",
        itemLines.join("\n"),
        "status 取值：consistent=一致；minor=轻微漂移（能看出是同一人/同一服装/同一场景，但细节有变化）；major=明显不一致（换了人、换了服装、场景串了或违反禁止项）；unchecked=看不清无法判断（note 说明原因）。",
        "只根据随附图片和上面的文字规则判断，不要猜测人物身份或姓名；看不清就填 unchecked，不要编造。summary 用一句话概括整体结论。",
        visionPreset
          ? '只回复一个 JSON 对象，不要 Markdown 代码块、不要额外解释，格式：{"summary":"一句话整体结论","items":[{"key":"face","status":"consistent","note":"一句说明"},{"key":"outfit","status":"consistent","note":"一句说明"},{"key":"background","status":"consistent","note":"一句说明"},{"key":"prohibitions","status":"consistent","note":"一句说明"}]}。四项都要给，status 只能是 consistent / minor / major / unchecked。'
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const images = [
        ...args.resultImages.map((r, i) => ({
          dataBase64: r.dataBase64,
          mimeType: r.mimeType,
          caption: `待检查的${isVideo ? `视频${resultLabels[i]}` : "结果图"}`,
        })),
        ...args.referenceImages.map((r, i) => ({
          dataBase64: r.dataBase64,
          mimeType: r.mimeType,
          caption: refLabels[i] ?? "参考图",
        })),
      ];

      let judged: JudgedConsistency;
      if (visionPreset) {
        const result = await callPresetVisionCheck(
          visionPreset,
          prompt,
          images.map((image) => ({
            dataBase64: image.dataBase64,
            mimeType: image.mimeType,
          })),
        );
        if (!result.ok) {
          return {
            ok: false,
            error: result.error,
            versionNumber: current.versionNumber,
            check: null,
          };
        }
        judged = result.judged;
      } else try {
        judged = await ctx.inference.complete(prompt, {
          schema: inferenceConsistencySchema,
          system:
            "你是一位严格的一致性检查员，专门核对生成图片/视频帧与定妆照、服装图、背景图等参考图是否一致。你只按随附图片和文字规则逐项判断：同一张脸看五官比例与发型，服装看款式颜色长短，背景看场景元素，禁止项逐条核对。角度、表情、光线、机位差异不算漂移；看不清就说无法判断，绝不编造。",
          images,
          timeout_secs: 240,
        });
      } catch (e) {
        const detail = e instanceof Error ? e.message : "视觉模型没有返回结果";
        return {
          ok: false,
          error: `一致性检查没成功：${detail.slice(0, 400)}。没有写入任何结论，可以再点一次重试。`,
          versionNumber: current.versionNumber,
          check: null,
        };
      }

      // The server, not the model, decides which items had a reference:
      // an item without one is forced back to 无参考，未检查 even if
      // the model offered a verdict, and a missing checkable item is a
      // failed check (no verdict written) rather than a silent gap.
      const byKey = new Map(judged.items.map((item) => [item.key, item]));
      const items: ConsistencyCheck["items"] = [];
      for (const { key, label } of CONSISTENCY_ITEMS) {
        if (!plan.checkable[key]) {
          items.push({ key, label, status: "unchecked", note: "无参考，未检查" });
          continue;
        }
        const item = byKey.get(key);
        if (!item) {
          return {
            ok: false,
            error: `一致性检查没成功：${visionPreset ? `预设视觉模型「${visionPreset.name || "未命名预设"}」` : "模型"}没有给出「${label}」这一项的结论。没有写入任何结论，可以再点一次${visionPreset ? "，或换自带视觉模型" : ""}重试。`,
            versionNumber: current.versionNumber,
            check: null,
          };
        }
        items.push({
          key,
          label,
          status: item.status,
          note: item.note.trim().slice(0, 400) || "（模型没有给出说明）",
        });
      }
      const rank = { consistent: 0, minor: 1, major: 2 } as const;
      const checked = items.filter((i) => i.status !== "unchecked");
      const overall: ConsistencyCheck["overall"] =
        checked.length === 0
          ? "unchecked"
          : checked.reduce(
              (worst, i) =>
                rank[i.status as keyof typeof rank] >
                rank[worst as keyof typeof rank]
                  ? i.status
                  : worst,
              "consistent" as ConsistencyCheck["overall"],
            );
      const checkedAt = new Date();
      const check: ConsistencyCheck = {
        overall,
        summary:
          judged.summary.trim().slice(0, 400) ||
          (overall === "major"
            ? "存在明显不一致，逐项见下。"
            : overall === "minor"
              ? "有轻微漂移，逐项见下。"
              : overall === "consistent"
                ? "逐项一致。"
                : "未能确认，逐项见下。"),
        items,
        checkedAgainst: plan.checkedAgainst,
        skipped: plan.skipped,
        frameCount: args.resultImages.length,
        modelName: checkModelName,
        checkedAt: checkedAt.toISOString(),
      };
      const { checkedAt: _at, ...stored } = check;
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.nodeResultVersions)
        .set({
          consistencyCheck: JSON.stringify(stored),
          consistencyCheckedAt: checkedAt,
        })
        .where(eq(schema.nodeResultVersions.id, current.id));
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return { ok: true, error: null, versionNumber: current.versionNumber, check };
    },
  }),

  listTrash: defineAction({
    description:
      "回收站： lists every soft-deleted node, edge, result version, reference group and preset model still restorable (newest first) with title, type, owning canvas and deletion time, plus whether restoring needs its endpoint/owner node restored first or together. Nothing is auto-emptied; whole-canvas deletions never appear here.",
    request: z.object({}),
    response: z.object({ items: z.array(trashItemOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const records = await db
        .select()
        .from(schema.deletionRecords)
        .where(
          and(
            isNull(schema.deletionRecords.restoredAt),
            isNull(schema.deletionRecords.purgedAt),
          ),
        )
        .orderBy(desc(schema.deletionRecords.id));
      const canvasRows = await db.select().from(schema.canvases);
      const canvasTitleById = new Map(canvasRows.map((c) => [c.id, c.title]));
      return {
        items: await Promise.all(
          records.map((r) => toTrashItemOut(ctx, r, canvasTitleById)),
        ),
      };
    },
  }),

  restoreDeletion: defineAction({
    description:
      "撤销删除/从回收站恢复： restores one trash entry exactly — node geometry/body/meta/media/current+history versions and its links in original order, an edge to its original 图N place, a version to history (back as current when unchanged meanwhile), a reference group with members in order, or a preset with node selections. When an edge endpoint or version owner node is also in the trash, returns needsDependencyRestore unless restoreDependencies=true, which restores those nodes first and then the entry; never creates a dangling link.",
    request: z.object({
      trashId: z.number().int(),
      restoreDependencies: z.boolean().default(false),
    }),
    response: restoreDeletionResponse,
    async handler(ctx, args): Promise<RestoreDeletionResult> {
      return withQueueLock(async () => {
        const record = await getDeletionRecord(ctx, args.trashId);
        if (!record) throw new Error("回收站里没有这一项，可能已经处理过了");
        const result = await restoreDeletionRecord(
          ctx,
          record,
          args.restoreDependencies,
        );
        ctx.invalidateQueries();
        return result;
      });
    },
  }),

  purgeDeletion: defineAction({
    description:
      "彻底删除回收站一项： permanently hard-deletes a trash entry — for a node also its links and every result version (individually trashed links/versions of it are settled as purged) — and only then cleans media files nothing else references. Irreversible; the entry can no longer be restored.",
    request: z.object({ trashId: z.number().int() }),
    response: z.object({
      ok: z.literal(true),
      trashId: z.number(),
      kind: z.enum(["node", "edge", "version", "reference_group", "preset"]),
      canvasId: z.number().nullable(),
      message: z.string(),
    }),
    privileged: [privileged.extractTailFrame],
    async handler(ctx, args) {
      return withQueueLock(async () => {
        const record = await getDeletionRecord(ctx, args.trashId);
        if (!record) throw new Error("回收站里没有这一项，可能已经处理过了");
        const { message, advanceQueueIds } = await purgeDeletionRecord(ctx, record);
        for (const queueId of advanceQueueIds) {
          await advanceQueue(ctx, queueId);
        }
        ctx.invalidateQueries();
        return {
          ok: true as const,
          trashId: record.id,
          kind: record.kind,
          canvasId: record.canvasId,
          message,
        };
      });
    },
  }),

  createImageFromReference: defineAction({
    description:
      "以此图新建图片节点： creates a new image node beside a reference node and auto-links the reference into it with its lock role, ready for the user to write a prompt and run 图生图 (image-to-image); the reference node itself is untouched.",
    request: z.object({ nodeId: z.number().int() }),
    response: z.object({
      id: z.number(),
      sourceTitle: z.string(),
      role: z.string(),
    }),
    async handler(ctx, args) {
      const source = await getNode(ctx, args.nodeId);
      if (source.kind !== "reference")
        throw new Error("只能从参考图节点以此图新建图片节点");
      if (!source.blobKey || !source.contentType?.startsWith("image/"))
        throw new Error("这张参考图还没上传图片，先上传再以此图新建图片节点");
      const role = parseMeta(source.meta).role || "自由参考";
      const db = ctx.db<typeof schema>();
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, source.canvasId))
      ).filter((n) => !n.deletedAt);
      const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);

      // Place the new image node to the right of the reference, stepping
      // down/up and then into further columns until the spot is free, so
      // repeated derivations don't stack on top of each other or of the
      // nodes already chained to the right. Group frames don't block:
      // landing inside the same frame is fine.
      const w = 340;
      // Tall enough for the card's bottom generate buttons + preview.
      const h = 360;
      const blockers = canvasNodes.filter((n) => n.kind !== "frame");
      const overlaps = (x: number, y: number) =>
        blockers.some(
          (n) =>
            x < n.x + n.w + 24 && x + w + 24 > n.x && y < n.y + n.h + 24 && y + h + 24 > n.y,
        );
      let px = source.x + source.w + 90;
      let py = source.y;
      placement: for (let col = 0; col < 4; col++) {
        for (const dy of [0, 400, -400, 800, -800, 1200, -1200, 1600]) {
          const cx = source.x + source.w + 90 + col * 430;
          const cy = source.y + dy;
          if (!overlaps(cx, cy)) {
            px = cx;
            py = cy;
            break placement;
          }
        }
      }

      // Follow the reference card's aspect for the new image's orientation;
      // the user can switch 横图/竖图/方图 in the panel before generating.
      const orientation =
        source.h >= source.w * 1.2
          ? "portrait"
          : source.w >= source.h * 1.2
            ? "landscape"
            : "square";
      const sourceTitle = source.title || "参考图";
      const [inserted] = await db
        .insert(schema.nodes)
        .values({
          canvasId: source.canvasId,
          kind: "image",
          title: `${sourceTitle} · 新图`.slice(0, 200),
          body: "",
          x: px,
          y: py,
          w,
          h,
          z: maxZ + 1,
          meta: JSON.stringify({ orientation }),
        })
        .returning({ id: schema.nodes.id });
      if (!inserted) throw new Error("创建新图片节点失败");
      await insertEdge(ctx, source.id, inserted.id, role);
      await touchCanvas(ctx, source.canvasId);
      ctx.invalidateQueries();
      return { id: inserted.id, sourceTitle, role };
    },
  }),

  convertImageToReference: defineAction({
    description:
      "转为参考图： turns an image node that already has a picture (generated or uploaded) into a reference node in place, keeping its current-version picture, its whole result version history, title, text, position, links, orientation, and selected image-model preset (kept in meta so 转回图片节点 restores them), so it gains a lock-role selector （锁脸/锁服装/锁背景/首帧/尾帧/自由参考） for feeding later image or video generation; restoring another version afterwards changes the picture it feeds downstream. Reversible via convertReferenceToImage.",
    request: z.object({ nodeId: z.number().int() }),
    response: z.object({ id: z.number(), title: z.string(), role: z.string() }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      if (node.kind === "reference")
        throw new Error("这已经是参考图节点了，直接在面板里选锁定职责");
      if (node.kind !== "image")
        throw new Error("只有图片节点能转为参考图");
      if (node.status === "generating")
        throw new Error("这张图还在生成中，等它好了再转为参考图");
      if (!node.blobKey || !node.contentType?.startsWith("image/"))
        throw new Error("这个图片节点还没有图，先文生图/图生图生成一张，再转为参考图");
      const meta = parseMeta(node.meta);
      const role = meta.role || "自由参考";
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.nodes)
        .set({
          kind: "reference",
          // The picture is now an input to lock from, not a generation
          // target. Keep orientation and imageModelPresetId in meta
          // (unused while it is a reference) so 转回图片节点 restores
          // the exact model/orientation the node had — an accidental
          // conversion must not lose the user's preset choice. The
          // prompt text stays as this reference's description.
          meta: JSON.stringify({
            ...meta,
            role,
          }),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, node.id));
      // Links this node already feeds downstream keep working; generic
      // 「参考」 labels become the lock role so the canvas reads correctly.
      // Specific labels the user set （首帧 etc.) are left alone.
      const outgoing = await db
        .select()
        .from(schema.edges)
        .where(
          and(eq(schema.edges.fromId, node.id), isNull(schema.edges.deletedAt)),
        );
      for (const edge of outgoing) {
        if (edge.label === "" || edge.label === "参考") {
          await db
            .update(schema.edges)
            .set({ label: role })
            .where(eq(schema.edges.id, edge.id));
        }
      }
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      await db
        .update(schema.referenceGroupMembers)
        .set({
          titleSnapshot: node.title || "参考图",
          roleSnapshot: role,
          updatedAt: new Date(),
        })
        .where(eq(schema.referenceGroupMembers.nodeId, node.id));
      return { id: node.id, title: node.title || "参考图", role };
    },
  }),

  convertReferenceToImage: defineAction({
    description:
      "转回图片节点： turns a reference node back into an image node in place — the undo for an accidental 转为参考图， and equally valid for a plain uploaded reference. Keeps the current-version picture, whole result version history, title, text, position, and every link; clears the lock role (and any 取帧 marking); restores the orientation and image-model preset kept in meta at conversion time (nodes converted before that was kept simply return on the built-in model). 文生图/图生图 and the model selector come back. Refused while generating.",
    request: z.object({ nodeId: z.number().int() }),
    response: z.object({
      id: z.number(),
      title: z.string(),
      imageModelPresetId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      if (node.kind === "image")
        throw new Error("这已经是图片节点了，可以直接文生图/图生图");
      if (node.kind !== "reference")
        throw new Error("只有参考图节点能转回图片节点");
      if (node.status === "generating")
        throw new Error("这个节点还在生成中，等它好了再转回图片节点");
      if (!node.blobKey || !node.contentType?.startsWith("image/"))
        throw new Error("这张参考图还没有图，先上传图片，再转回图片节点");
      const meta = parseMeta(node.meta);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.nodes)
        .set({
          kind: "image",
          // Lock role and 取帧 marking belong to reference duty; drop
          // them. Orientation and imageModelPresetId stay in meta —
          // they are exactly what the image node resumes with (absent
          // on nodes converted before they were preserved, which then
          // resume on the built-in model / default orientation).
          // Links are untouched: downstream edges keep their labels,
          // so this node keeps feeding them as 图N in the same place.
          meta: JSON.stringify({
            ...meta,
            role: undefined,
            frameOf: undefined,
            frameAtSec: undefined,
            frameVersionId: undefined,
            frameVersionNumber: undefined,
            autoTailFrame: undefined,
          }),
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, node.id));
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return {
        id: node.id,
        title: node.title || "图片",
        imageModelPresetId: meta.imageModelPresetId ?? null,
      };
    },
  }),

  createNextSegment: defineAction({
    description:
      "Creates the next video segment after this one, copying the prompt skeleton and reference links, and saves the new seam's continuation explicitly on the new segment. Manual next segment: from a 一镜到底 segment the new seam is 一镜到底 (waits for this segment's tail frame, auto-extracted at generation); if this segment's tail frame was extracted it becomes the next segment's first frame (no cut); otherwise the seam defaults to 智能切镜 · 普通镜头切换. With splitOverlong （机械拆段）, an over-30-second brief is split — this segment scoped to the first 30 seconds, the new segment carries the remainder — and the seam always defaults to 智能切镜 · 普通镜头切换 (changeable per seam afterwards; a brief of 30s or under is never split this way).",
    request: z.object({
      nodeId: z.number().int(),
      splitOverlong: z.boolean().optional(),
      detectedSeconds: z.number().min(10).max(3600).optional(),
    }),
    response: z.object({
      id: z.number(),
      seamMode: z.enum(["one-take", "first-frame", "shot-cut"]),
      splitOverlong: z.boolean(),
      nextDurationSec: z.number(),
    }),
    async handler(ctx, args) {
      const node = await getNode(ctx, args.nodeId);
      const meta = parseMeta(node.meta);
      const db = ctx.db<typeof schema>();
      // Decide the seam before creating: an already-extracted tail frame
      // specifies the next first frame; without one, shot-cut is default.
      const canvasNodesBefore = await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.canvasId, node.canvasId))
        .orderBy(asc(schema.nodes.id));
      const tailFrame = canvasNodesBefore
        .filter((n) => {
          const m = parseMeta(n.meta);
          return !n.deletedAt && m.frameOf === node.id && m.role === "尾帧";
        })
        .at(-1);
      const detectedForSeam = args.detectedSeconds ?? meta.durationSec ?? 60;
      const mechanicalSplit =
        args.splitOverlong === true && detectedForSeam > SEGMENT_LIMIT_SEC;
      const seamMode: SeamMode = mechanicalSplit
        ? "shot-cut"
        : seamChoiceOfMeta(meta) === "one-take"
          ? "one-take"
          : tailFrame
            ? "first-frame"
            : "shot-cut";
      const openingState =
        seamMode === "first-frame" || seamMode === "one-take"
          ? (meta.endingState ?? "")
          : meta.endingState
            ? `智能切镜 · 普通镜头切换：上一段结尾是「${stripCutStateNote(meta.endingState)}」。切到新镜头、新构图继续，保留人物、场景锚点、光线、风格与声音，不必复刻上一段最后一帧的构图。`
            : "智能切镜 · 普通镜头切换：切到新镜头、新构图继续上一段的叙事，保留人物、场景锚点、光线、风格与声音，不必复刻上一段最后一帧的构图。";
      // Over-30-second split: this segment keeps only the first 30 seconds
      // of the brief (splitScope records that, so the reminder does not
      // fire again on the full-length original text), and the new segment
      // carries the remainder. If the brief runs past 60 seconds the new
      // segment gets no scope yet, so it reminds again and can be split
      // once more. A brief of 30s or under is never split this way.
      const detectedSeconds = args.detectedSeconds ?? meta.durationSec ?? 60;
      const splitOverlong =
        args.splitOverlong === true && detectedSeconds > SEGMENT_LIMIT_SEC;
      const nextDurationSec = splitOverlong
        ? Math.min(
            SEGMENT_LIMIT_SEC,
            Math.max(1, detectedSeconds - SEGMENT_LIMIT_SEC || SEGMENT_LIMIT_SEC),
          )
        : Math.min(meta.durationSec ?? 10, SEGMENT_LIMIT_SEC);
      const formatSec = (n: number) =>
        Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
      if (splitOverlong) {
        await db
          .update(schema.nodes)
          .set({
            meta: JSON.stringify({
              ...meta,
              durationSec: SEGMENT_LIMIT_SEC,
              splitScope: "完整原稿的0-30秒",
            }),
            updatedAt: new Date(),
          })
          .where(eq(schema.nodes.id, node.id));
      }
      const all = await db
        .select({ z: schema.nodes.z })
        .from(schema.nodes)
        .where(eq(schema.nodes.canvasId, node.canvasId));
      const maxZ = all.reduce((m, r) => Math.max(m, r.z), 0);
      const [inserted] = await db
        .insert(schema.nodes)
        .values({
          canvasId: node.canvasId,
          kind: "video",
          title: nextSegmentTitle(node.title),
          // Skeleton copies over, but the source seam's cut staging
          // lines do not: they describe the previous seam, not this one.
          body: stripCutConstraintLines(node.body),
          x: node.x + node.w + 90,
          y: node.y,
          w: node.w,
          h: node.h,
          z: maxZ + 1,
          meta: JSON.stringify({
            // The next segment is a segment, never a 拼接成片, even when
            // it was created from the output node.
            ...stripStitchIdentity(meta),
            durationSec: nextDurationSec,
            dialogue: undefined,
            openingState,
            endingState: "",
            // The new seam is saved explicitly; never inherit the
            // source segment's incoming seam/cut/intervals.
            seamMode:
              seamMode === "first-frame" ? undefined : seamMode,
            seamSource: seamMode === "first-frame" ? undefined : "user",
            seamReason:
              seamMode === "one-take"
                ? "手动创建下一段，延续一镜到底尾帧承接。"
                : seamMode === "shot-cut"
                  ? mechanicalSplit
                    ? "机械拆段默认智能切镜 · 普通镜头切换，可逐接缝改。"
                    : "手动创建下一段，默认智能切镜 · 普通镜头切换，可逐接缝改。"
                  : undefined,
            oneTake: seamMode === "one-take" ? true : undefined,
            cutType: seamMode === "shot-cut" ? "hard" : undefined,
            cutLabel:
              seamMode === "shot-cut" ? "普通镜头切换" : undefined,
            cutReason:
              seamMode === "shot-cut"
                ? mechanicalSplit
                  ? "机械拆段默认普通镜头切换。"
                  : "没有指定首帧/尾帧承接，默认普通镜头切换。"
                : undefined,
            cutDetail: seamMode === "shot-cut" ? "" : undefined,
            cutSource: seamMode === "shot-cut" ? "model" : undefined,
            internalCuts: undefined,
            noCutIntervals:
              seamMode === "one-take"
                ? ensureBoundaryNoCutInterval(
                    [],
                    nextDurationSec,
                    "incoming",
                    [],
                    "user",
                  )
                : undefined,
            splitScope:
              splitOverlong && detectedSeconds <= SEGMENT_LIMIT_SEC * 2
                ? `完整原稿的30-${formatSec(detectedSeconds)}秒（本段内按0-${formatSec(nextDurationSec)}秒演）`
                : undefined,
            error: undefined,
          }),
        })
        .returning({ id: schema.nodes.id });
      if (!inserted) throw new Error("创建下一段失败");
      // Carry the same reference links, in the same order — except this
      // segment's own first/tail frame, which belonged to its opening and
      // must not silently become the next segment's specified first frame.
      const refs = await incomingRefs(ctx, node.id);
      for (const r of refs) {
        // A linked prompt node is this segment's brief skeleton; carry the
        // link so the next segment generates from the same prompt too.
        if (r.node.kind === "prompt") {
          await insertEdge(ctx, r.node.id, inserted.id, "提示词");
          continue;
        }
        // 人物档案 carries as a link, so the next segment injects the
        // same live profile (edits to the profile reach both segments).
        if (r.node.kind === "character") {
          await insertEdge(ctx, r.node.id, inserted.id, "人物档案");
          continue;
        }
        if (r.node.kind !== "reference" && r.node.kind !== "image") continue;
        const role = refRole(r);
        if (role === "首帧" || role === "尾帧") continue;
        await insertEdge(
          ctx,
          r.node.id,
          inserted.id,
          r.edge.label === "首帧" || r.edge.label === "尾帧" ? role : r.edge.label,
        );
      }
      await insertEdge(ctx, node.id, inserted.id, "接上一段");
      if (tailFrame && seamMode !== "shot-cut") {
        const tailEdgeId = await insertEdge(ctx, tailFrame.id, inserted.id, "首帧");
        if (seamMode === "one-take") {
          const insertedRefs = await incomingRefs(ctx, inserted.id);
          const media = insertedRefs.filter(
            (r) => r.node.kind === "reference" || r.node.kind === "image",
          );
          await assignReferenceOrder(ctx, inserted.id, [
            tailEdgeId,
            ...media.filter((r) => r.edge.id !== tailEdgeId).map((r) => r.edge.id),
          ]);
        }
      }
      if (seamMode === "one-take" || seamMode === "shot-cut") {
        // Rewrite both neighbours' seam staging + boundary intervals
        // through the same path as a manual seam change.
        await setSegmentSeamInternal(ctx, {
          nodeId: inserted.id,
          mode: seamMode,
          cutType: seamMode === "shot-cut" ? "hard" : undefined,
          source: "user",
          reason:
            seamMode === "one-take"
              ? "手动创建下一段，延续一镜到底尾帧承接。"
              : mechanicalSplit
                ? "机械拆段默认智能切镜 · 普通镜头切换，可逐接缝改。"
                : "手动创建下一段，默认智能切镜 · 普通镜头切换，可逐接缝改。",
        });
      }
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return { id: inserted.id, seamMode, splitOverlong, nextDurationSec };
    },
  }),

  planSmartStoryboard: defineAction({
    description:
      "智能分镜/一镜到底拆段（只规划、不建节点）: uses the built-in text model to semantically split an over-30-second video brief (30s or under generates whole and is refused here) into standalone segment prompts of at most about 30 seconds each. Continuation is per seam: every seam separately chooses 一镜到底 tail-frame hand-off or 智能切镜 (entry mode smart/one-take is only the default bias; an explicit brief instruction for a seam wins, e.g. first segment 20s with internal cuts in the first 10s and a 10–20s no-cut interval running 一镜到底 into segment 2, then segment 2 smart-cuts to segment 3). Smart seams also get a cut type （普通/硬切、相似、视觉、甩镜、遮挡 — never 动作衔接， which is one-take) chosen by the model unless the brief names it （硬切 forces 硬切（按原稿） with no transition staging). Every segment lists 段内切镜 and 无切镜区间 under the same brief-first rule, and each internal cut may carry a 景别占比锚点 (subject + width-ceiling % for the first frame after the cut: brief-stated shares verbatim, extreme-long-shot intent suggested at ≤12.5% magnitude, brief close-ups never overridden by a small anchor, empty = no anchor); cuts inside a no-cut interval, dense internal cuts, time jumps at one-take seams and contradictory instructions come back as preview warnings, never blockers. Returns a preview plan (each seam, cut type, internal cut and scale anchor editable/clearable) or an error with no nodes created; never uses preset image models.",
    request: z.object({
      nodeId: z.number().int(),
      detectedSeconds: z.number().min(10).max(3600).optional(),
      mode: storyboardModeSchema.default("smart"),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      plan: storyboardPlanSchema.nullable(),
    }),
    async handler(ctx, args) {
      const mode = args.mode;
      const modeLabel = mode === "one-take" ? "一镜到底拆段" : "智能分镜";
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "video") {
        return { ok: false, error: `${modeLabel}只能用在视频段节点上。`, plan: null };
      }
      const briefError = await generationBriefError(ctx, node);
      if (briefError) return { ok: false, error: briefError, plan: null };
      const source = await gatherStoryboardSource(ctx, node, args.detectedSeconds);
      if (source.expectedSeconds <= SEGMENT_LIMIT_SEC) {
        return {
          ok: false,
          error:
            `没检测到超过30秒的原稿时长。30秒以内一次就能整段生成，不用拆段；把总时长写进标题、提示词或时长设置（如60秒）再${modeLabel}，或直接生成这一段。`,
          plan: null,
        };
      }
      const prompt = buildStoryboardPrompt(node, source, mode);
      const system =
        mode === "one-take"
          ? "你是一位视频导演，专门把长视频原稿拆成每段不超过30秒、能独立生成的段落，承接方式逐接缝决定、本次默认倾向一镜到底尾帧承接：原稿写明某处智能切镜就按原稿切，写明某处一镜到底就尾帧承接，混排正常。你只按原稿拆分改写：每段重复完整骨架与共享视觉锚点，标清段内切镜、景别占比锚点与无切镜区间；时间跳跃/场景转换处在 continuityWarnings 里指出不适合一镜到底。台词逐字保留，不新增剧情、人物或元素。"
          : "你是一位视频分镜导演，专门把长视频原稿拆成每段不超过30秒、能独立生成的分镜提示词，承接方式逐接缝决定、本次默认倾向智能切镜：原稿写明某处一镜到底/后多少秒一镜到底接下一段就尾帧承接，写明智能切镜就切，混排正常；智能切镜接缝再选切镜类型（普通/相似/视觉/甩镜/遮挡，绝不选动作衔接），原稿硬切或具体切法优先。每段重复完整骨架与共享视觉锚点，标清段内切镜、景别占比锚点与无切镜区间。台词逐字保留，不新增剧情、人物或元素。";
      let lastErrors: string[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        let raw: InferenceSegment[];
        let modelWarnings: string[] = [];
        try {
          const result = await ctx.inference.complete(
            attempt === 0
              ? prompt
              : [
                  prompt,
                  "",
                  `上一版拆分没通过校验：${lastErrors.join("；")}。请修正这些问题后重新给出完整拆分，其余规则不变。`,
                ].join("\n"),
            { schema: inferenceStoryboardSchema, system, timeout_secs: 240 },
          );
          raw = result.segments;
          modelWarnings = (result.continuityWarnings ?? [])
            .map((w) => w.trim())
            .filter(Boolean);
        } catch (e) {
          const detail = e instanceof Error ? e.message : "文本模型没有返回结果";
          return {
            ok: false,
            error: `${modeLabel}没成功：${detail.slice(0, 400)}。没有建任何节点，可以重试，或改用机械一键拆段。`,
            plan: null,
          };
        }
        lastErrors = validateStoryboardSegments(
          raw,
          source.expectedSeconds,
          source.requiredDialogue,
          mode,
          {
            hasFirstFrame: source.firstFrameRefs.length > 0,
            hasPrevSegment: !!source.prevSegment,
            cutScan: source.cutScan,
            seamScan: source.seamScan,
            enforceBriefCuts: true,
            briefScaleMention: briefMentionsScaleAnchor(source.briefTexts),
          },
        );
        if (lastErrors.length === 0) {
          const segments = finalizeStoryboardSegments(raw, node, source, mode);
          const internalWarnings = segments.flatMap(
            (seg) => seg.internalCutWarnings,
          );
          const warnings = [
            ...new Set([
              ...source.seamScan.warnings,
              ...source.cutScan.warnings,
              ...(segments.some((seg) => seg.seamMode === "one-take")
                ? continuityJumpWarnings(source.briefTexts)
                : []),
              ...modelWarnings,
              ...internalWarnings,
            ]),
          ].slice(0, 24);
          return {
            ok: true,
            error: null,
            plan: {
              mode,
              sourceTitle: node.title,
              totalDurationSec: segments.reduce((sum, s) => sum + s.durationSec, 0),
              warnings,
              segments,
            },
          };
        }
      }
      return {
        ok: false,
        error: `${modeLabel}的拆分结果没通过校验：${lastErrors.join("；")}。没有建任何节点，可以重试，或改用机械一键拆段。`,
        plan: null,
      };
    },
  }),

  applySmartStoryboard: defineAction({
    description:
      "落画布 for a confirmed 智能分镜/一镜到底 plan: creates the previewed segments as new video nodes beside the source (source node and linked prompt nodes untouched, new segments not linked to the original prompt node), chained with 接上一段, reference links copied in original order and roles (first/tail-frame references only where that segment's seam keeps them). Each segment saves its own incoming seam （一镜到底 or 智能切镜+切镜类型， source/reason) in meta.seam*/meta.cut*, its 段内切镜清单 (with per-cut 景别占比锚点） and 无切镜区间， including preview changes whose staging is re-written into both neighbouring prompts server-side. Mixed chains land as mixed: one-take seams wait for/auto-link the previous tail frame at generation, smart seams queue directly. Validates the plan again before writing and creates nothing when it fails.",
    request: z.object({
      nodeId: z.number().int(),
      totalDurationSec: z.number().min(1).max(3600),
      segments: z.array(storyboardSegmentSchema).min(2).max(12),
      mode: storyboardModeSchema.default("smart"),
    }),
    response: z.object({ ids: z.array(z.number()), firstId: z.number() }),
    async handler(ctx, args) {
      const mode = args.mode;
      const modeLabel = mode === "one-take" ? "一镜到底" : "智能分镜";
      const node = await getNode(ctx, args.nodeId);
      if (node.kind !== "video") throw new Error(`${modeLabel}只能用在视频段节点上`);
      const source = await gatherStoryboardSource(ctx, node, args.totalDurationSec);
      const rawSegments = args.segments.map((s) => ({
        shortTitle: s.title.split("·").at(-1)?.trim() ?? "",
        durationSec: s.durationSec,
        cutReason: s.cutReason,
        prompt: s.prompt,
        openingState: s.openingState,
        endingState: s.endingState,
        dialogue: s.dialogue,
        cutType: s.cutType,
        cutChoiceReason: s.cutChoiceReason,
        cutDetail: s.cutDetail,
        cutSource: s.cutSource,
        cutLabel: s.cutLabel,
        internalCuts: s.internalCuts,
        seamChoice:
          s.seamMode === "one-take" || s.seamMode === "shot-cut"
            ? s.seamMode
            : null,
        seamSource: s.seamSource,
        seamReason: s.seamReason,
        noCutIntervals: s.noCutIntervals,
      }));
      const errors = validateStoryboardSegments(
        rawSegments,
        args.totalDurationSec,
        source.requiredDialogue,
        mode,
        {
          hasFirstFrame: source.firstFrameRefs.length > 0,
          hasPrevSegment: !!source.prevSegment,
          cutScan: source.cutScan,
          seamScan: source.seamScan,
          // The preview is the user's confirmed choice: a type changed
          // there is not re-overridden by the brief instruction.
          enforceBriefCuts: false,
        },
      );
      if (errors.length) {
        throw new Error(`${modeLabel}方案没通过校验：${errors.join("；")}。没有建任何节点。`);
      }
      // Re-derive titles, ranges and seams server-side so what lands on
      // the canvas is exactly the validated plan shape.
      const segments = finalizeStoryboardSegments(
        rawSegments,
        node,
        source,
        mode,
        { enforceBriefCuts: false },
      );
      const db = ctx.db<typeof schema>();
      const canvasNodes = (
        await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.canvasId, node.canvasId))
      ).filter((n) => !n.deletedAt);
      const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
      const rects = canvasNodes.map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
      const overlaps = (x: number, y: number) =>
        rects.some(
          (r) => x < r.x + r.w + 24 && x + node.w + 24 > r.x && y < r.y + r.h + 24 && y + node.h + 24 > r.y,
        );
      const findSpot = (index: number) => {
        const baseX = node.x + node.w + 90;
        for (let row = 0; row < 40; row++) {
          const y = node.y + row * (node.h + 60);
          const x = baseX + index * (node.w + 90);
          if (!overlaps(x, y)) return { x, y };
        }
        for (let col = 0; col < 40; col++) {
          const x = baseX + (index + col) * (node.w + 90);
          if (!overlaps(x, node.y)) return { x, y: node.y };
        }
        return { x: baseX + index * (node.w + 90), y: node.y + 40 * (node.h + 60) };
      };
      const sourceMeta = parseMeta(node.meta);
      const createdIds: number[] = [];
      try {
        for (const [i, seg] of segments.entries()) {
          const spot = findSpot(i);
          rects.push({ x: spot.x, y: spot.y, w: node.w, h: node.h });
          const [inserted] = await db
            .insert(schema.nodes)
            .values({
              canvasId: node.canvasId,
              kind: "video",
              title: seg.title,
              body: seg.prompt,
              x: spot.x,
              y: spot.y,
              w: node.w,
              h: node.h,
              z: maxZ + 1 + i,
              meta: JSON.stringify({
                orientation: sourceMeta.orientation,
                durationSec: Math.min(SEGMENT_LIMIT_SEC, seg.durationSec),
                openingState:
                  seg.seamMode === "shot-cut"
                    ? `智能切镜 · ${seg.cutLabel ?? "普通镜头切换"}：${seg.openingState}`
                    : seg.openingState,
                endingState: seg.endingState,
                splitScope: `${modeLabel}第${i + 1}/${segments.length}段（原稿${fmtStoryboardSec(seg.startSec)}-${fmtStoryboardSec(seg.endSec)}秒，${seg.seamLabel}）`,
                cutType: seg.cutType ?? undefined,
                cutLabel: seg.cutLabel ?? undefined,
                cutReason: seg.cutChoiceReason ?? undefined,
                cutDetail: seg.cutDetail ?? undefined,
                cutSource: seg.cutSource ?? undefined,
                internalCuts: seg.internalCuts,
                noCutIntervals: seg.noCutIntervals,
                seamMode:
                  seg.seamMode === "one-take" || seg.seamMode === "shot-cut"
                    ? seg.seamMode
                    : undefined,
                seamSource: seg.seamSource ?? undefined,
                seamReason: seg.seamReason ?? undefined,
                oneTake: seg.seamMode === "one-take" ? true : undefined,
              } satisfies Meta),
            })
            .returning({ id: schema.nodes.id });
          if (!inserted) throw new Error("创建分镜段失败");
          createdIds.push(inserted.id);
        }
        // Reference links in original order and roles; first/tail-frame
        // references belong to the first segment only. 人物档案 links
        // carry to every segment (the profile stays live: editing it
        // reaches all segments), and only direct references are copied
        // as direct links — profile pictures arrive through the profile,
        // never duplicated as direct links. The original prompt node is
        // deliberately not linked: each segment prompt is already
        // standalone.
        for (const [i, segId] of createdIds.entries()) {
          for (const profile of source.profiles) {
            await insertEdge(ctx, profile.node.id, segId, "人物档案");
          }
          for (const r of source.mediaRefs) {
            if (r.source !== "direct") continue;
            // First/tail-frame refs belong to the opening segment only,
            // and only when its seam keeps them: a smart-cut opening
            // segment does not carry a first frame, and a one-take
            // opening segment continuing a previous segment keeps only
            // that segment's already-linked tail frame (auto-extracted
            // at generation otherwise). Later segments never carry
            // first/tail refs — a one-take seam's tail is auto-linked.
            const seg = segments[i];
            const openingContinuesPrev =
              i === 0 && seg?.seamMode === "one-take" && !!source.prevSegment;
            if (isFirstFrameRef(r)) {
              if (i > 0) continue;
              if (seg?.seamMode === "shot-cut") continue;
              if (openingContinuesPrev) {
                const isPrevTail =
                  parseMeta(r.node.meta).frameOf ===
                  source.prevSegment?.node.id;
                if (!isPrevTail) continue;
              }
            }
            await insertEdge(ctx, r.node.id, segId, r.edge.label);
          }
          const prevId =
            i === 0 ? source.prevSegment?.node.id : createdIds[i - 1];
          if (prevId != null) {
            await insertEdge(ctx, prevId, segId, "接上一段");
          }
        }
      } catch (e) {
        // No half-built storyboard: remove anything this call created.
        for (const id of createdIds) {
          await db
            .delete(schema.edges)
            .where(or(eq(schema.edges.fromId, id), eq(schema.edges.toId, id)))
            .catch(() => undefined);
          await db.delete(schema.nodes).where(eq(schema.nodes.id, id)).catch(() => undefined);
        }
        throw e;
      }
      await touchCanvas(ctx, node.canvasId);
      ctx.invalidateQueries();
      return { ids: createdIds, firstId: createdIds[0] ?? node.id };
    },
  }),

  exportStitchedVideo: defineAction({
    description:
      "分段拼接导出： resolves the whole 接上一段 chain from any segment (forks/merges need the user-picked pathNodeIds, cycles and missing/generating segments block), stitches each segment's current version into one H.264/AAC MP4 via host ffmpeg, and saves it on a 拼接成片 node beside the chain (re-exporting the same chain appends a new version there). Seam handling is per seam （三层接缝处理第三层）: a 一镜到底/尾帧承接 seam joins with a 4-frame cross-dissolve (xfade fade + acrossfade at the output frame rate, no frames trimmed beyond the overlap; a segment too short to hold it falls back to a hard cut), a 智能切镜 seam stays a hard cut. Each seam is labelled by its own continuation and actual join in the composition and response, with dissolvedSeamCount reporting how many seams dissolved; duration and file name come from the actual film. Returns the download URL and file name; failure creates no half-finished node.",
    request: z.object({
      nodeId: z.number().int(),
      pathNodeIds: z.array(z.number().int()).max(50).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      outputNodeId: z.number(),
      outputTitle: z.string(),
      mediaUrl: z.string(),
      fileName: z.string(),
      durationSec: z.number(),
      width: z.number(),
      height: z.number(),
      fps: z.number(),
      segmentCount: z.number(),
      /** 一镜到底接缝中实际做了 4 帧交叉溶解的个数（短段退回硬切不计）。 */
      dissolvedSeamCount: z.number(),
      versionNumber: z.number(),
      versionCount: z.number(),
      reusedExistingOutput: z.boolean(),
      segments: z.array(
        z.object({
          nodeId: z.number(),
          title: z.string(),
          versionNumber: z.number().nullable(),
          durationSec: z.number(),
          seamMode: z.enum(["one-take", "shot-cut", "first-frame", "opening"]),
          seamLabel: z.string(),
          dissolvedFromPrev: z.boolean(),
        }),
      ),
    }),
    privileged: [privileged.stitchVideos],
    async handler(ctx, args): Promise<{
      ok: true;
      outputNodeId: number;
      outputTitle: string;
      mediaUrl: string;
      fileName: string;
      durationSec: number;
      width: number;
      height: number;
      fps: number;
      segmentCount: number;
      dissolvedSeamCount: number;
      versionNumber: number;
      versionCount: number;
      reusedExistingOutput: boolean;
      segments: {
        nodeId: number;
        title: string;
        versionNumber: number | null;
        durationSec: number;
        seamMode: SeamMode | "opening";
        seamLabel: string;
        dissolvedFromPrev: boolean;
      }[];
    }> {
      const chain = await resolveStitchChain(ctx, args.nodeId, args.pathNodeIds);
      const results = await Promise.all(
        chain.segments.map((node) => currentVideoResult(ctx, node)),
      );
      const blockers: string[] = [];
      chain.segments.forEach((node, i) => {
        const label = `第${i + 1}段「${node.title || "未命名视频段"}」`;
        const result = results[i];
        if (node.status === "generating") {
          blockers.push(`${label}正在生成中`);
        } else if (!result?.blobKey) {
          blockers.push(
            node.status === "failed"
              ? `${label}生成失败、还没有当前结果`
              : `${label}还没有生成（无当前结果）`,
          );
        } else if (!result.contentType?.startsWith("video/")) {
          blockers.push(`${label}的当前结果不是视频文件`);
        }
      });
      if (blockers.length > 0) {
        throw new Error(
          `还不能拼接：${blockers.join("；")}。补齐或等生成完成后再导出，不会拼出缺段的成片；没有拼接，也没有建节点。`,
        );
      }

      const lockKey = `${chain.canvasId}:${chain.chainKey}`;
      if (stitchInFlight.has(lockKey)) {
        throw new Error("这条链正在拼接中，等这次完成再导出");
      }
      stitchInFlight.add(lockKey);
      try {
        // Per-seam join: 一镜到底/尾帧承接 seams dissolve 4 frames,
        // 智能切镜 seams hard-cut (mixed chains join mixed).
        const seamModes: (SeamMode | "opening")[] = await Promise.all(
          chain.segments.map(async (node, i) =>
            i === 0
              ? "opening"
              : (seamModeOf(node, await incomingRefs(ctx, node.id)) ??
                "shot-cut"),
          ),
        );
        let stitched: PrivilegedResponse<typeof privileged.stitchVideos>;
        try {
          stitched = await ctx.executePrivileged(privileged.stitchVideos, {
            spaceDir: ctx.spaceDir,
            segments: chain.segments.map((node, i) => ({
              blobKey: results[i]?.blobKey as string,
              title: node.title || `第${i + 1}段`,
              dissolveFromPrev:
                seamModes[i] === "one-take" || seamModes[i] === "first-frame",
            })),
          });
        } catch (error) {
          const message = (
            error instanceof Error ? error.message : "拼接服务没有返回结果"
          ).replace(/。$/, "");
          throw new Error(
            message.includes("逐段下载")
              ? message
              : `拼接失败：${message}。没有建半成品节点，原段不受影响；可以先在拼接区逐段下载原文件手动拼接。`,
          );
        }

        const head = chain.segments[0] as NodeRow;
        const fileName = stitchFileName(
          head.title || "视频",
          stitched.durationSec,
        );
        const segmentSnapshots = chain.segments.map((node, i) => {
          const seamMode = seamModes[i] ?? "shot-cut";
          return {
            nodeId: node.id,
            title: (node.title || `第${i + 1}段`).slice(0, 200),
            versionNumber: results[i]?.versionNumber ?? null,
            durationSec: stitched.segments[i]?.durationSec ?? 0,
            seamMode,
            seamLabel: seamLabelForMeta(parseMeta(node.meta), seamMode),
            dissolvedFromPrev:
              i > 0 && (stitched.dissolvedSeams[i - 1] ?? false),
          };
        });
        const joinLabel = (s: (typeof segmentSnapshots)[number]) =>
          s.dissolvedFromPrev
            ? "拼接4帧交叉溶解"
            : s.seamMode === "one-take" || s.seamMode === "first-frame"
              ? "拼接硬切（段太短不足4帧溶解，退回硬切）"
              : "拼接硬切";
        const composition =
          `由 ${chain.segments.length} 段当前版按链顺序拼接。一镜到底/尾帧承接接缝用4帧交叉溶解、智能切镜接缝硬切（不改内容）；本次 ${stitched.dissolvedSeamCount} 处接缝溶解。每个接缝的承接方式与实际拼法逐个标注如下：\n` +
          segmentSnapshots
            .map(
              (s, i) =>
                `${i > 0 ? `接缝${i}：${s.seamLabel} · ${joinLabel(s)}\n` : ""}${i + 1}. 「${s.title}」${
                  s.versionNumber != null ? `第${s.versionNumber}版` : "当前版"
                } · ${s.durationSec.toFixed(1)}秒`,
            )
            .join("\n") +
          `\n成片 ${stitched.width}×${stitched.height} · ${stitched.fps}fps · H.264/AAC · 总时长 ${stitched.durationSec.toFixed(1)}秒。重新拼接同一条链会给这个节点新增一版，旧成片保留在版本历史里。`;
        const metaPatch: Partial<Meta> = {
          isStitchedOutput: true,
          stitchChainKey: chain.chainKey,
          stitchedFrom: segmentSnapshots,
          stitchWidth: stitched.width,
          stitchHeight: stitched.height,
          stitchFps: stitched.fps,
          stitchFileName: fileName,
          durationSec: Math.min(3600, Math.max(0.1, stitched.durationSec)),
          orientation:
            stitched.width > stitched.height
              ? "landscape"
              : stitched.width < stitched.height
                ? "portrait"
                : "square",
          splitScope: undefined,
        };

        const blobKey = `media/stitch-${chain.chainKey}-${Date.now()}.mp4`;
        await ctx.blobs.put(
          blobKey,
          Buffer.from(stitched.dataBase64, "base64"),
          { contentType: "video/mp4" },
        );

        const db = ctx.db<typeof schema>();
        const canvasNodes = (
          await db
            .select()
            .from(schema.nodes)
            .where(eq(schema.nodes.canvasId, chain.canvasId))
            .orderBy(asc(schema.nodes.id))
        ).filter((n) => !n.deletedAt);
        const existingOutput = canvasNodes
          .filter((n) => {
            const m = parseMeta(n.meta);
            return (
              n.kind === "video" &&
              m.isStitchedOutput === true &&
              m.stitchChainKey === chain.chainKey
            );
          })
          .sort(
            (a, b) =>
              b.updatedAt.getTime() - a.updatedAt.getTime() || b.id - a.id,
          )[0];

        let outputNodeId: number;
        let outputTitle: string;
        let saved: { versionNumber: number; versionCount: number };
        if (existingOutput) {
          if (existingOutput.status === "generating") {
            await deleteBlobIfUnreferenced(ctx, blobKey);
            throw new Error("已有成片节点正在生成中，等它完成再重新拼接");
          }
          outputNodeId = existingOutput.id;
          outputTitle =
            existingOutput.title ||
            `${head.title || "视频"} · 拼接成片`.slice(0, 200);
          try {
            saved = await appendResultVersion(ctx, existingOutput.id, {
              blobKey,
              contentType: "video/mp4",
              method: "stitch",
              modelName:
                stitched.dissolvedSeamCount > 0
                  ? `拼接 · ${chain.segments.length}段 · ${stitched.dissolvedSeamCount}处4帧溶解`
                  : `硬切拼接 · ${chain.segments.length}段`,
              metaPatch,
            });
          } catch (error) {
            await deleteBlobIfUnreferenced(ctx, blobKey);
            throw error;
          }
          await db
            .update(schema.nodes)
            .set({ title: outputTitle, body: composition, updatedAt: new Date() })
            .where(eq(schema.nodes.id, existingOutput.id));
        } else {
          // Beside the chain, in a free spot; deliberately NOT linked
          // with 接上一段, so it is never read back as a segment.
          const w = 340;
          const h =
            stitched.width > stitched.height
              ? 400
              : stitched.width < stitched.height
                ? 560
                : 460;
          const rects = canvasNodes.map((n) => ({
            x: n.x,
            y: n.y,
            w: n.w,
            h: n.h,
          }));
          const overlaps = (x: number, y: number) =>
            rects.some(
              (r) =>
                x < r.x + r.w + 24 &&
                x + w + 24 > r.x &&
                y < r.y + r.h + 24 &&
                y + h + 24 > r.y,
            );
          const baseX =
            Math.max(...chain.segments.map((n) => n.x + n.w)) + 90;
          let spot = { x: baseX, y: head.y };
          outer: for (let col = 0; col < 12; col++) {
            for (let row = 0; row < 24; row++) {
              const x = baseX + col * (w + 90);
              const y = head.y + row * (h + 60);
              if (!overlaps(x, y)) {
                spot = { x, y };
                break outer;
              }
            }
          }
          outputTitle = `${head.title || "视频"} · 拼接成片`.slice(0, 200);
          const maxZ = canvasNodes.reduce((m, n) => Math.max(m, n.z), 0);
          const [inserted] = await db
            .insert(schema.nodes)
            .values({
              canvasId: chain.canvasId,
              kind: "video",
              title: outputTitle,
              body: composition,
              x: spot.x,
              y: spot.y,
              w,
              h,
              z: maxZ + 1,
              status: "draft",
              meta: JSON.stringify(metaPatch),
            })
            .returning({ id: schema.nodes.id });
          if (!inserted) {
            await deleteBlobIfUnreferenced(ctx, blobKey);
            throw new Error("拼接成片保存失败，没有建半成品节点");
          }
          outputNodeId = inserted.id;
          try {
            saved = await appendResultVersion(ctx, inserted.id, {
              blobKey,
              contentType: "video/mp4",
              method: "stitch",
              modelName:
                stitched.dissolvedSeamCount > 0
                  ? `拼接 · ${chain.segments.length}段 · ${stitched.dissolvedSeamCount}处4帧溶解`
                  : `硬切拼接 · ${chain.segments.length}段`,
              metaPatch,
            });
          } catch (error) {
            await db
              .delete(schema.nodes)
              .where(eq(schema.nodes.id, inserted.id))
              .catch(() => undefined);
            await deleteBlobIfUnreferenced(ctx, blobKey);
            throw error;
          }
        }

        await touchCanvas(ctx, chain.canvasId);
        ctx.invalidateQueries();
        return {
          ok: true,
          outputNodeId,
          outputTitle,
          mediaUrl: await ctx.blobs.getUrl(blobKey),
          fileName,
          durationSec: stitched.durationSec,
          width: stitched.width,
          height: stitched.height,
          fps: stitched.fps,
          segmentCount: chain.segments.length,
          dissolvedSeamCount: stitched.dissolvedSeamCount,
          versionNumber: saved.versionNumber,
          versionCount: saved.versionCount,
          reusedExistingOutput: !!existingOutput,
          segments: segmentSnapshots,
        };
      } finally {
        stitchInFlight.delete(lockKey);
      }
    },
  }),

  seedStarterCanvas: defineAction({
    description:
      "Loads a generic starter workflow onto an empty canvas: a prompt node, ordered reference placeholders with lock roles, an image node, and two linked video segments.",
    request: z.object({ canvasId: z.number().int().optional() }),
    response: z.object({ seeded: z.boolean() }),
    async handler(ctx, args) {
      const canvas = await resolveCanvas(ctx, args.canvasId);
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.nodes.id, deletedAt: schema.nodes.deletedAt })
        .from(schema.nodes)
        .where(eq(schema.nodes.canvasId, canvas.id));
      if (existing.some((n) => !n.deletedAt)) return { seeded: false };

      const insert = async (
        kind: NodeRow["kind"],
        title: string,
        body: string,
        x: number,
        y: number,
        w: number,
        h: number,
        meta: Meta = {},
      ): Promise<number> => {
        const [row] = await db
          .insert(schema.nodes)
          .values({
            canvasId: canvas.id,
            kind,
            title,
            body,
            x,
            y,
            w,
            h,
            z: kind === "frame" ? -1 : 1,
            meta: JSON.stringify(meta),
          })
          .returning({ id: schema.nodes.id });
        if (!row) throw new Error("载入失败");
        return row.id;
      };
      const link = async (fromId: number, toId: number, label: string) => {
        await insertEdge(ctx, fromId, toId, label);
      };

      await insert("frame", "示例工作流", "", -40, -40, 1420, 760);
      const prompt = await insert(
        "prompt",
        "主提示词",
        "在这里写完整的风格、人物、场景、镜头、声音和禁止项。把这个节点连到图片或视频节点后，生成会带上这里的全文；目标节点正文可作为本段补充。",
        0,
        30,
        360,
        240,
      );
      const characterRef = await insert(
        "reference",
        "图1 · 人物参考",
        "上传人物参考图，并把连线职责设为锁脸或锁人物。生成时只从这张图取人物身份与发型，不带入它的背景。",
        400,
        30,
        260,
        300,
        { role: "锁脸" },
      );
      const outfitRef = await insert(
        "reference",
        "图2 · 服装参考",
        "上传服装参考图，并把连线职责设为锁服装。生成时只从这张图取服装款式、颜色和材质。",
        700,
        30,
        260,
        300,
        { role: "锁服装" },
      );
      const backgroundRef = await insert(
        "reference",
        "图3 · 背景参考",
        "上传背景参考图，并把连线职责设为锁背景。生成时只从这张图取地点、光线和空间关系。",
        1000,
        30,
        300,
        300,
        { role: "锁背景" },
      );
      const image = await insert(
        "image",
        "示例图片",
        "按主提示词和已连接的参考图生成一张关键帧。文生图只使用文字；图生图会按图1、图2、图3的顺序发送参考图。",
        0,
        330,
        360,
        300,
      );
      const segmentA = await insert(
        "video",
        "示例视频 · 第1段",
        "0-3秒：建立场景与人物位置。\n3-7秒：完成主要动作。\n7-10秒：在一个稳定停顿处结束，为下一段留出承接点。",
        400,
        380,
        360,
        280,
        {
          durationSec: 10,
          dialogue: "",
          sound: "环境声",
          negative: "字幕、水印、logo",
          openingState: "人物位于画面左侧，背景光线稳定",
          endingState: "人物停在画面中央，动作自然收住",
        },
      );
      const segmentB = await insert(
        "video",
        "示例视频 · 第2段",
        "承接上一段的人物、服装、背景、光线和声音。每个接缝单独定承接方式：智能切镜（普通镜头切换/相似衔接/视觉衔接/甩镜/遮挡，模型自动选、原稿写明优先，写了硬切就硬切）或一镜到底尾帧承接；本例接缝为智能切镜的普通镜头切换。",
        800,
        380,
        360,
        280,
        {
          durationSec: 10,
          dialogue: "",
          sound: "环境声延续",
          negative: "字幕、水印、logo",
          openingState: "同一人物与场景锚点，换一个构图继续叙事",
          endingState: "动作完成，画面停在稳定状态",
          seamMode: "shot-cut",
          cutType: "hard",
          cutSource: "model",
          cutReason: "示例接缝：普通镜头切换",
          internalCuts: [],
          noCutIntervals: [],
        },
      );
      await link(prompt, image, "提示词");
      await link(prompt, segmentA, "提示词");
      await link(prompt, segmentB, "提示词");
      await link(characterRef, segmentA, "锁脸");
      await link(outfitRef, segmentA, "锁服装");
      await link(backgroundRef, segmentA, "锁背景");
      await link(characterRef, segmentB, "锁脸");
      await link(outfitRef, segmentB, "锁服装");
      await link(backgroundRef, segmentB, "锁背景");
      await link(segmentA, segmentB, "接上一段");
      await insert(
        "note",
        "拆段一致性规则",
        "每段最长30秒，30秒以内整段生成，超过才拆段、不压缩。\n1. 参考图顺序和分工每段不变。\n2. 承接方式逐接缝定：智能切镜可选普通镜头切换/相似/视觉/甩镜/遮挡（模型自动选、原稿写明优先，写了硬切就硬切不注入转场约束），或一镜到底尾帧承接、不切镜；一条链可混排。\n3. 段内切镜逐段列清单（次数/节拍/类型），可标无切镜区间，如前10秒多次切镜、后10秒无切镜接下一段；一镜到底区间内不切镜。\n4. 提示词骨架每段重复，只换动作；视觉锚点每段都写。\n5. 切点落在动作停顿处，不切在动作中间；所有切镜规则都是软约束，预览可改、体检只警告。\n6. 一镜到底三层接缝：承接段拼词自动注入景别锁定与速度恒定开头半、被承接段注入速度恒定结尾半（最后一段不注入），拼接导出时一镜到底接缝4帧交叉溶解、智能切镜接缝硬切。",
        0,
        680,
        760,
        170,
      );

      await touchCanvas(ctx, canvas.id);
      ctx.invalidateQueries();
      return { seeded: true };
    },
  }),
} satisfies ActionsModule;

function nextSegmentTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return "下一段";
  if (trimmed.includes("上段")) return trimmed.replace("上段", "下段");
  const match = trimmed.match(/第(\d+)段/);
  if (match) return trimmed.replace(/第\d+段/, `第${Number(match[1]) + 1}段`);
  return `${trimmed} · 下一段`;
}
