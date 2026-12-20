import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const canvases = sqliteTable("canvases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default("我的画布"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const nodes = sqliteTable("nodes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  canvasId: integer("canvas_id").notNull().default(1),
  kind: text("kind", {
    enum: ["prompt", "reference", "image", "video", "note", "frame", "character"],
  }).notNull(),
  title: text("title").notNull().default(""),
  body: text("body").notNull().default(""),
  x: real("x").notNull().default(0),
  y: real("y").notNull().default(0),
  w: real("w").notNull().default(300),
  h: real("h").notNull().default(200),
  z: integer("z").notNull().default(0),
  status: text("status", {
    enum: ["draft", "generating", "done", "failed"],
  })
    .notNull()
    .default("draft"),
  blobKey: text("blob_key"),
  contentType: text("content_type"),
  /**
   * Generation-result version history: blobKey/contentType above always
   * mirror the current version (currentVersionId into
   * node_result_versions), so card/panel preview, frame extraction,
   * convert-to-reference and reference feeding all read the current
   * version without knowing versions exist. resultVersionSeq only ever
   * grows, so version numbers are never reused after a deletion.
   */
  currentVersionId: integer("current_version_id"),
  resultVersionSeq: integer("result_version_seq").notNull().default(0),
  /**
   * 生成参数快照 captured when a background generation starts （自带图生图/
   * 视频/队列/一镜到底）, held here until completeGeneration saves the
   * result version — so edits made while generating cannot rewrite what
   * was actually sent. Cleared on completion/failure; never returned to
   * the client as node state.
   */
  pendingGenerationParams: text("pending_generation_params"),
  meta: text("meta").notNull().default("{}"),
  /**
   * Soft deletion （删除撤销/回收站）: a deleted node keeps its row, media,
   * versions and links until the user restores it or purges it from the
   * trash. deletedAt != null hides it from the canvas and every live
   * lookup; deletionRecordId names the deletion_records row that owns
   * this deletion (for a node, its then-active edges share the record,
   * so restoring both endpoints can bring the link back).
   */
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  deletionRecordId: integer("deletion_record_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * User-entered preset models (global, shared across canvases): kind
 * "image" generates pictures, kind "vision" judges consistency checks
 * (multimodal in, text verdict out). One table so trash/undo/purge and
 * key handling are shared; lists and generation/check paths always
 * filter by kind, so the two never mix. The API key lives only here on
 * the server: list/detail actions never return it to the client, only
 * whether one is set.
 */
export const imageModelPresets = sqliteTable("image_model_presets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["image", "vision"] })
    .notNull()
    .default("image"),
  name: text("name").notNull().default(""),
  endpoint: text("endpoint").notNull().default(""),
  model: text("model").notNull().default(""),
  apiKey: text("api_key").notNull().default(""),
  protocol: text("protocol", {
    enum: ["openai-chat-completions"],
  })
    .notNull()
    .default("openai-chat-completions"),
  /** Soft-deleted presets sit in the trash (key retained server-side). */
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  deletionRecordId: integer("deletion_record_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const edges = sqliteTable("edges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fromId: integer("from_id").notNull(),
  toId: integer("to_id").notNull(),
  label: text("label").notNull().default(""),
  /**
   * Position among the edges linked INTO toId. Reference/image edges in
   * this order are 图1、图2、图3… everywhere: panel, composed prompt,
   * built-in and preset generation, segment copying. Backfilled from
   * edge creation order, so existing canvases keep their numbering.
   */
  sortOrder: integer("sort_order").notNull().default(0),
  /** Soft deletion: see nodes.deletedAt. */
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  deletionRecordId: integer("deletion_record_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * A named, ordered set of reference nodes on one canvas （人物/服装/背景
 * 三视图 and the like), applied to an image/video node in one click.
 * Members keep a title/role snapshot so a deleted reference node still
 * shows as missing in the group instead of vanishing silently; applying
 * skips missing members and says so. Deleting a group never touches
 * reference nodes or existing edges.
 */
export const referenceGroups = sqliteTable("reference_groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  canvasId: integer("canvas_id").notNull(),
  title: text("title").notNull().default(""),
  /** Soft deletion: group + members wait in the trash together. */
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  deletionRecordId: integer("deletion_record_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const referenceGroupMembers = sqliteTable("reference_group_members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  groupId: integer("group_id").notNull(),
  nodeId: integer("node_id").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  titleSnapshot: text("title_snapshot").notNull().default(""),
  roleSnapshot: text("role_snapshot").notNull().default(""),
  /** Soft-deleted only together with its group (same record). */
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  deletionRecordId: integer("deletion_record_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * One saved generation result of an image/video node. Every successful
 * generation (built-in 文生图/图生图, preset 文生图/图生图, background
 * video) and every manual upload onto such a node appends a row and
 * makes it current; old rows are kept until the user deletes that
 * version by hand — nothing auto-cleans them and there is no cap.
 * method "existing" is the pre-history result migrated in as version 1
 * (its generation method/model were never recorded). modelName is a
 * snapshot ("自带模型" or 预设「name」) so renaming/deleting a preset
 * never rewrites history. An image node converted to a reference keeps
 * its versions, so its picture history survives the conversion. Method
 * "stitch" is a 分段拼接导出 result on a 拼接成片 node: re-exporting the
 * same chain appends a new version to that node instead of stacking
 * duplicate output nodes.
 */
/**
 * 批量生成队列： one queue run over a 接上一段 video chain, executed
 * strictly in chain order (one segment generating at a time; the next
 * starts only when completeGeneration returns for the current one).
 * Persisted server-side so queue state survives refresh/reopen. Mode
 * "missing" queues only segments without a result plus failed ones
 * (existing results are recorded as skipped items); "all" is the
 * explicit 全部重新生成 opt-in including segments that already have a
 * result (new results append versions, never overwrite); "retry"
 * re-queues only the failed items of an earlier queue. Status
 * "cancelling" means the user cancelled while a segment was already
 * generating: that segment finishes (it cannot truly be cancelled),
 * queued items are cancelled and nothing further starts. A oneTake
 * （一镜到底） queue additionally hands each segment's tail frame to the
 * next segment automatically before it starts; when a segment fails,
 * later one-take segments settle as "waiting" （等待上一段） instead of
 * starting, and retrying the failed segment carries them along.
 */
export const generationQueues = sqliteTable("generation_queues", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  canvasId: integer("canvas_id").notNull(),
  /** Ordered source segment node ids, "-"-joined (same shape as stitch). */
  chainKey: text("chain_key").notNull().default(""),
  mode: text("mode", { enum: ["missing", "all", "retry"] })
    .notNull()
    .default("missing"),
  status: text("status", {
    enum: ["running", "cancelling", "done", "cancelled"],
  })
    .notNull()
    .default("running"),
  /**
   * Derived summary only: true when at least one seam in the run is
   * 一镜到底. Per-item seamMode snapshots govern execution; old queues
   * without snapshots fall back to this whole-chain flag.
   */
  oneTake: integer("one_take", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
});

/**
 * One segment's place in a generation queue. Every chain segment gets
 * an item, including ones the precheck excluded or the default mode
 * skipped for already having a result — status "skipped" with the
 * reason recorded, so the panel can account for the whole chain.
 * A node may hold queued/running items in at most one queue at a time
 * (enforced at queue creation and precheck). versionNumber records
 * which result version a done item produced.
 */
export const generationQueueItems = sqliteTable("generation_queue_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  queueId: integer("queue_id").notNull(),
  nodeId: integer("node_id").notNull(),
  /** 1-based position in the chain (kept on retry queues). */
  position: integer("position").notNull().default(1),
  titleSnapshot: text("title_snapshot").notNull().default(""),
  /**
   * Seam into this segment, snapshotted when the queue was created
   * ("one-take" | "shot-cut" | "first-frame" | "opening"). Null on
   * queues created before per-seam continuation; those derive from
   * generation_queues.one_take / node meta.
   */
  seamMode: text("seam_mode", {
    enum: ["one-take", "shot-cut", "first-frame", "opening"],
  }),
  seamLabel: text("seam_label"),
  status: text("status", {
    enum: [
      "queued",
      "running",
      "done",
      "failed",
      "skipped",
      "cancelled",
      // 一镜到底： never started because the previous segment failed or
      // has no result to take a tail frame from （等待上一段）.
      "waiting",
    ],
  })
    .notNull()
    .default("queued"),
  /** Skip/block/failure/cancel reason, shown in the panel. */
  reason: text("reason").notNull().default(""),
  versionNumber: integer("version_number"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
});

export const nodeResultVersions = sqliteTable("node_result_versions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  nodeId: integer("node_id").notNull(),
  versionNumber: integer("version_number").notNull(),
  blobKey: text("blob_key").notNull(),
  contentType: text("content_type"),
  method: text("method", {
    enum: ["text", "image", "video", "upload", "existing", "stitch"],
  }).notNull(),
  modelName: text("model_name").notNull().default(""),
  /**
   * 手动一致性检查结论 (JSON: overall + per-item face/outfit/background/
   * prohibitions verdicts), written only when the user clicks
   * 「检查一致性」 on the node — never automatically on generation.
   * Lives on the version it judged, so a regenerated version starts
   * unchecked and restoring an old version brings its verdict back.
   */
  consistencyCheck: text("consistency_check"),
  consistencyCheckedAt: integer("consistency_checked_at", {
    mode: "timestamp_ms",
  }),
  /**
   * 每版生成参数记录 (JSON snapshot captured at generation start: exact
   * final prompt, method, model, orientation/duration, seam, prompt
   * sources, linked 人物档案， and the reference list in effective order
   * with roles/sources/sent marking). Null for uploads, stitch exports
   * and versions generated before this recording existed — those read
   * as 上传/拼接无生成参数 or 无参数记录， never reconstructed.
   */
  generationParams: text("generation_params"),
  /** Soft deletion: the version's media is kept until trash purge. */
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  deletionRecordId: integer("deletion_record_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * 删除撤销/回收站： one row per user deletion that can be undone — a node
 * (with the edges active at deletion time), a single edge, one result
 * version, a reference group, or a preset model. The deleted entity row
 * itself is soft-deleted (deletedAt + deletionRecordId) and keeps its
 * media; payload records the relationships needed to restore exactly
 * (edge ids, incoming link-order snapshots, version current/fallback,
 * group member ids, preset-affected node ids). Restoring stamps
 * restoredAt; purging （彻底删除） stamps purgedAt, hard-deletes the
 * entity and only then cleans media nothing else references. Nothing
 * auto-empties the trash. Whole-canvas deletion is deliberately not
 * recorded here: it stays immediate and irreversible.
 */
export const deletionRecords = sqliteTable("deletion_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", {
    enum: ["node", "edge", "version", "reference_group", "preset"],
  }).notNull(),
  /** Owning canvas; null for global preset models. */
  canvasId: integer("canvas_id"),
  entityId: integer("entity_id").notNull(),
  title: text("title").notNull().default(""),
  detail: text("detail").notNull().default(""),
  payload: text("payload").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  restoredAt: integer("restored_at", { mode: "timestamp_ms" }),
  purgedAt: integer("purged_at", { mode: "timestamp_ms" }),
});

/**
 * Global key/value settings shared across canvases. Currently the one
 * key is "consistencyVisionPresetId": which preset vision model the
 * manual consistency check uses (absent/empty = built-in vision model).
 * Remembered server-side so the choice survives reopening on any device.
 */
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
