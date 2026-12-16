# infini-canvas

图片与视频生成工作流的无限画布。把提示词、参考图、图片结果和约 10 秒一段的视频节点铺在同一张画布上，用连线表达参考顺序、锁定职责和分段承接关系，再从画布内完成生成、版本管理、整链排队与拼接导出。

> 这是公开源码导出，不包含任何正式画布数据、节点媒体、预设模型配置、接口地址或 API Key。空画布里可载入的是通用示例工作流。

## 功能

- **多画布与无限画布**：新建、重命名、复制、删除画布；节点拖动、缩放、平移、自动保存；节点搜索、类型筛选、定位高亮、小地图和适应全部节点。
- **节点与连线**：提示词、参考图、图片、视频段、备注和分组框；连线可标注职责，参考图入边顺序持久化，统一决定图 1、图 2、图 3……的编号与发送顺序。
- **提示词组装**：正确方向连入的提示词节点全文参与生成，目标节点正文作为补充；备注只作标注，不进入提示词。生成前可预览最终提示词、参考图发送/忽略状态、模型、承接方式和警告。
- **参考图组**：按画布保存有序参考图组，一键应用到图片或视频节点；已有首帧/尾帧参考保持优先，重复连线不会重复创建，缺失成员会被明确标出。
- **图片生成**：支持文生图与带参考图的图生图。每个图片节点可选择自带模型，或用户自行录入的 OpenAI-compatible `POST /v1/chat/completions` 预设模型；预设响应中的 Markdown 图片、data URI、图片 URL 和多图结果会被解析保存。
- **视频分段**：以约 10 秒为一段，支持机械拆段与智能分镜拆段；默认镜头切换承接，指定首帧或上一段尾帧时首帧锁定。可取首帧、当前帧和尾帧，并据此新建下一段。
- **结果版本历史**：图片和视频每次成功生成或上传都追加新版本并成为当前版；旧版保留，可预览、对比、恢复和单独删除。取帧、转为参考图和拼接导出都使用当前版。
- **整链批量生成**：按“接上一段”链顺序逐段生成；开始前整链预检，默认只排未生成和失败段，也可明确选择全部重新生成。失败不阻塞后续段，可只重试失败段，队列状态持久化。
- **分段拼接导出**：解析整条视频链，预览接缝，缺段、分叉和成环会明确拦截或要求选路；使用 FFmpeg 硬切拼接当前版，统一分辨率与帧率，输出 H.264 + AAC MP4，并保存为画布中的拼接成片节点。
- **删除撤销与回收站**：节点、连线、单个结果版本、参考图组和预设模型可撤销删除，也可从回收站恢复或彻底删除；整张画布删除仍是不可撤销操作。
- **上传与下载**：参考图和结果媒体可手动上传，图片、单段视频和拼接成片可下载。

## 技术栈

- React 19 + TypeScript
- Tailwind CSS 4
- TanStack Query
- Lucide React
- Bun
- Drizzle ORM + SQLite schema/migrations
- Zod
- FFmpeg / FFprobe（分段拼接）
- Muse Space SDK（当前运行时的 actions、数据库、blob 存储、模型与后台任务接口）

## 项目结构

```text
client/
  build.mjs                 客户端打包入口
  index.html
  src/
    App.tsx                 画布界面与交互
    api.ts                  类型化 actions 客户端
    main.tsx                React 入口
    theme.css               主题与全局样式
server/
  src/
    actions.ts              画布、生成、队列、版本、回收站等服务端 actions
    schema.ts               Drizzle 数据模型
    privileged.ts           FFmpeg 拼接等宿主能力
  .generated/
    privileged.contract.ts  构建生成的 privileged contract
drizzle/                    SQLite 迁移
space.json                  Muse artifact 元数据
package.json
bunfig.toml
tsconfig.base.json
```

## 本地运行

### 在 Muse 运行时中

这是当前代码的完整运行方式。把源码作为 TypeScript Muse artifact 恢复或导入后，由 Muse 运行时提供 `@hatch/space-sdk`、actions RPC、SQLite 数据库、blob 存储、查询失效、内置模型、后台生成任务和 privileged 执行环境；数据库迁移由运行时应用。

### 在普通本地环境中检查源码

需要 Bun 1.3.10 或兼容版本。公开仓库没有附带 Muse Space SDK，因此安装前需要先取得与代码兼容的 SDK tarball，并放到：

```text
vendor/hatch-space-sdk.tgz
```

该文件已被 `.gitignore` 忽略。然后运行：

```bash
bun install
bun run typecheck
bun run build:server
```

服务端 actions 可以用 Bun 单独打包；客户端打包入口由 Muse artifact 构建器托管，手动执行时 SDK 可能拒绝构建。仓库也没有独立的 HTTP server、数据库初始化器、blob 文件服务、登录系统或模型任务调度器，所以仅执行上述命令并不能得到一个可独立部署的完整应用。

## 环境变量

当前代码不读取任何环境变量，也不需要 `.env` 文件。

- 预设图片模型的接口地址、模型名和 API Key 由用户在界面中录入，保存在服务端数据库中；API Key 不会返回给客户端。数据库因此应按敏感数据保护，不要提交到 Git，也不要公开分享。
- 自带文生图、图生图、视频生成和智能分镜由 Muse 运行时提供，不使用仓库内的环境变量。
- 分段拼接要求宿主环境能执行 `ffmpeg` 和 `ffprobe`。

如果要把项目改造成独立部署版本，建议在适配层中自行定义并读取类似变量；这些变量目前**尚未被代码使用**：

```dotenv
DATABASE_URL=
BLOB_STORAGE_DIR=
IMAGE_API_BASE_URL=
IMAGE_API_KEY=
VIDEO_API_BASE_URL=
VIDEO_API_KEY=
TEXT_MODEL_API_BASE_URL=
TEXT_MODEL_API_KEY=
FFMPEG_PATH=ffmpeg
FFPROBE_PATH=ffprobe
```

## 独立部署时需要补齐的部分

以下能力当前依赖 Muse 平台，独立部署时需要替换或自行实现：

- `@hatch/space-sdk` 的 actions 定义、类型化 RPC、客户端 QueryClient 与查询失效。
- `ctx.db` 提供的 SQLite 访问与迁移执行。
- `ctx.blobs` 提供的媒体存储、URL 生成和删除。
- `ctx.tool.generate_media` 提供的自带文生图。
- `ctx.agent.spawnTask` 与 `completeGeneration` 回调组成的自带图生图、视频生成和整链队列执行通道。
- `ctx.inference.complete` 提供的智能分镜文本模型。
- `ctx.executePrivileged` 提供的宿主文件访问与 FFmpeg 执行环境。
- Muse 的托管、身份、路由和移动端安全区外壳。

相对容易直接复用或移植的部分包括 React 画布界面、节点/连线交互、提示词组装规则、参考图顺序与职责、版本历史和回收站的数据模型、预设图片模型的 HTTP 请求与响应解析、队列状态机，以及基于 FFmpeg 的拼接参数生成逻辑。预设图片生成本身使用标准 `fetch`，但仍需要接入自己的数据库和媒体存储；视频预设模型目前尚未实现，视频生成仍走自带通道。

## 数据与安全说明

- 不要把 `app.db`、SQLite WAL/SHM 文件、`blobs/`、上传媒体、生成结果、`.env` 或模型密钥提交到仓库；`.gitignore` 已覆盖这些常见路径。
- 预设模型 API Key 当前以服务端数据库字段保存。部署者应限制数据库访问权限，并根据自己的安全要求增加加密、密钥托管、审计和轮换机制。
- 公开导出中的示例工作流只包含通用占位提示词，不包含原画布的创作内容。

## License

仓库尚未指定开源许可证。在添加许可证之前，代码权利归仓库所有者保留。
