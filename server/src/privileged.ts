// Host-side video work: stitching for 分段拼接导出 and tail-frame
// extraction for 一镜到底 auto hand-off between segments.
//
// The portable action layer resolves the segment chain and validates that
// every segment has a current result; this privileged handler does the
// one thing actions cannot: run the host's ffmpeg/ffprobe over the blob
// files. Segments are joined into one MP4 — H.264 + AAC, one resolution
// (the largest segment's, aspect preserved with black padding, never
// stretched), one frame rate, silent AAC padded in for segments without
// an audio track, and every segment trimmed/padded to its probed
// duration so audio and video stay aligned across each seam. Seam
// treatment follows the action layer's per-segment dissolveFromPrev flag
// (set only at 一镜到底 / 尾帧承接 seams, where the next segment continues
// the same shot from the previous tail frame): those seams get a 4-frame
// cross-dissolve (xfade fade + acrossfade of the same length, 4 frames
// at the output frame rate — about 0.167s at 24fps), so the film runs
// about 0.17s shorter per dissolved seam and the residual speed pause
// at the seam is blended over instead of landing as a hard step. Every
// other seam （镜头切换） stays a whole-segment hard cut. No seam trimming
// anywhere: cutting the stutter frames out was tried and read as a
// visible slice jump on fast camera moves (the picture position leaps),
// worse than the brief speed pause — the dissolve overlaps the two
// segments' own frames instead of removing time from either side, and
// the 速度恒定 prompt constraint (see actions.ts SPEED_LOCK_*_LINE)
// still handles the stutter at generation time. A segment too short to
// dissolve (either neighbour no longer than twice the dissolve) falls
// back to a hard cut at that seam, reported in the response seams.
//
// If ffmpeg is unavailable or a segment cannot be probed/decoded, the
// handler throws a plain-language error and writes nothing; the action
// surfaces it and the panel keeps per-segment downloads as the fallback.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

// The contract must be self-contained: the build extracts this literal
// into the portable descriptor module actions import, without any of
// the host-side helpers below.
export const privileged = definePrivilegedContracts({
  stitchVideos: {
    request: z.object({
      spaceDir: z.string().min(1),
      segments: z
        .array(
          z.object({
            blobKey: z.string().min(1).max(1000),
            title: z.string().max(200),
            // True only when this segment continues the previous one
            // without a cut （一镜到底 / 尾帧承接）: that seam is joined
            // with a 4-frame cross-dissolve instead of a hard cut.
            // Always false for the first segment and at 镜头切换 seams.
            dissolveFromPrev: z.boolean(),
          }),
        )
        .min(1)
        .max(50),
    }),
    response: z.object({
      dataBase64: z.string().min(1),
      durationSec: z.number(),
      width: z.number(),
      height: z.number(),
      fps: z.number(),
      segments: z.array(
        z.object({
          durationSec: z.number(),
          width: z.number(),
          height: z.number(),
          fps: z.number(),
          hasAudio: z.boolean(),
        }),
      ),
      // One entry per seam (segments.length - 1), in chain order:
      // whether that seam actually dissolved (a too-short neighbour
      // falls back to a hard cut) and the dissolve length used.
      seams: z.array(
        z.object({
          dissolved: z.boolean(),
          durationSec: z.number(),
        }),
      ),
    }),
    timeoutMs: 600_000,
  },
  extractTailFrame: {
    request: z.object({
      spaceDir: z.string().min(1),
      blobKey: z.string().min(1).max(1000),
      title: z.string().max(200),
    }),
    response: z.object({
      dataBase64: z.string().min(1),
      width: z.number(),
      height: z.number(),
      atSec: z.number(),
      durationSec: z.number(),
    }),
    timeoutMs: 120_000,
  },
});

interface Probe {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: string;
  audioCodec: string | null;
}

function run(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const tail = String(stderr || error.message || "")
            .trim()
            .split("\n")
            .slice(-4)
            .join(" ")
            .slice(0, 500);
          reject(
            Object.assign(new Error(tail || `${command} 执行失败`), {
              code,
            }),
          );
          return;
        }
        resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function isMissingTool(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

const TOOL_MISSING =
  "服务端没有可用的 ffmpeg/ffprobe，这次没完成，也没有建半成品节点。拼接可以先在拼接区逐段下载原文件手动拼；一镜到底的尾帧可以回上一段手动取尾帧、连到下一段作首帧。";

/**
 * Resolve a blob key to its file under <spaceDir>/blobs. Current blobs
 * live at a hashed, sharded path; older ones may still sit at the legacy
 * key path. Both are checked, and the result must stay inside blobs/.
 * During a builder's sandbox audit the action's database is a copy under
 * .space-build/data-workspaces/<session>/ with its own blobs/, while
 * ctx.spaceDir still names the artifact directory — so sandbox blob
 * roots are checked after the real one (a sandbox-only upload exists
 * only there; a key present in both is the same upload).
 */
async function blobFilePath(spaceDir: string, blobKey: string): Promise<string> {
  if (!isAbsolute(spaceDir)) throw new Error("拼接服务拿不到画布存储位置");
  const objectId = createHash("sha256").update(blobKey, "utf8").digest("hex");
  const blobsRoots = [resolve(spaceDir, "blobs")];
  const sandboxRoot = resolve(spaceDir, ".space-build", "data-workspaces");
  try {
    const sessions = await readdir(sandboxRoot, { withFileTypes: true });
    for (const session of sessions) {
      if (session.isDirectory()) {
        blobsRoots.push(join(sandboxRoot, session.name, "blobs"));
      }
    }
  } catch {
    // No sandbox copies; the real root above is the only candidate.
  }
  for (const blobsRoot of blobsRoots) {
    const candidates = [
      join(blobsRoot, "objects", objectId.slice(0, 2), objectId),
      resolve(blobsRoot, "objects", blobKey),
    ];
    for (const candidate of candidates) {
      const rel = relative(blobsRoot, candidate);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) continue;
      try {
        const info = await stat(candidate);
        if (info.isFile() && info.size > 0) return candidate;
      } catch {
        // Try the next layout / root.
      }
    }
  }
  throw new Error("有一段的当前版文件找不到了，刷新画布后再试；原段没有被改动");
}

function parseRate(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  const [numRaw, denRaw] = raw.split("/");
  const num = Number(numRaw);
  const den = Number(denRaw ?? "1");
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return num / den;
}

async function probeFile(path: string, label: string): Promise<Probe> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration:stream_tags=rotate:stream_side_data=rotation",
        "-of",
        "json",
        path,
      ],
      60_000,
    ));
  } catch (error) {
    if (isMissingTool(error)) throw new Error(TOOL_MISSING);
    throw new Error(
      `「${label}」的当前版读不出来（可能文件损坏或不是视频），拼接已停止，没有建半成品节点。`,
    );
  }
  let parsed: {
    format?: { duration?: string };
    streams?: Array<Record<string, unknown>>;
  };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw new Error(`「${label}」的当前版探测失败，拼接已停止，没有建半成品节点。`);
  }
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  if (!video) {
    throw new Error(
      `「${label}」的当前版里没有视频轨，拼接已停止，没有建半成品节点。`,
    );
  }
  let width = Number(video.width);
  let height = Number(video.height);
  const tags = (video.tags ?? {}) as Record<string, unknown>;
  const sideData = Array.isArray(video.side_data_list)
    ? (video.side_data_list as Array<Record<string, unknown>>)
    : [];
  const rotation = Math.abs(
    Number(tags.rotate ?? sideData.find((d) => d.rotation != null)?.rotation ?? 0),
  );
  if (rotation === 90 || rotation === 270) [width, height] = [height, width];
  const durationSec = Number(
    parsed.format?.duration ?? video.duration ?? audio?.duration,
  );
  if (
    !Number.isFinite(durationSec) ||
    durationSec <= 0 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error(
      `「${label}」的当前版时长或分辨率探测不到，拼接已停止，没有建半成品节点。`,
    );
  }
  const fpsRaw =
    parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate) || 30;
  return {
    durationSec,
    width: Math.round(width),
    height: Math.round(height),
    fps: Math.min(60, Math.max(1, fpsRaw)),
    hasAudio: !!audio,
    videoCodec: String(video.codec_name ?? ""),
    audioCodec: audio ? String(audio.codec_name ?? "") : null,
  };
}

function evenAtLeast2(n: number): number {
  const rounded = Math.round(n);
  return Math.max(2, rounded % 2 === 0 ? rounded : rounded + 1);
}

/** Largest segment's frame size (capped at 1920×1080 area), even dims. */
function targetSize(probes: Probe[]): { width: number; height: number } {
  let best = probes[0] as Probe;
  for (const probe of probes) {
    if (probe.width * probe.height > best.width * best.height) best = probe;
  }
  const maxArea = 1920 * 1080;
  const scale = Math.min(
    1,
    Math.sqrt(maxArea / (best.width * best.height)),
    1920 / best.width,
    1920 / best.height,
  );
  return {
    width: evenAtLeast2(best.width * scale),
    height: evenAtLeast2(best.height * scale),
  };
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async stitchVideos(args) {
    const files: string[] = [];
    for (const segment of args.segments) {
      files.push(await blobFilePath(args.spaceDir, segment.blobKey));
    }
    const probes: Probe[] = [];
    for (const [i, file] of files.entries()) {
      probes.push(
        await probeFile(file, args.segments[i]?.title || `第${i + 1}段`),
      );
    }

    const { width, height } = targetSize(probes);
    const fps = Math.min(
      60,
      Math.max(1, Math.round(Math.max(...probes.map((p) => p.fps)) * 100) / 100),
    );

    const workDir = await mkdtemp(join(tmpdir(), "canvas-stitch-"));
    try {
      const outputPath = join(workDir, "stitched.mp4");
      const filters: string[] = [];
      for (const [i, probe] of probes.entries()) {
        // Whole segment, head to tail: no seam trimming (see header).
        const start = "0.0000";
        const end = probe.durationSec.toFixed(4);
        const kept = end;
        // Normalize picture: fit inside the target frame without
        // stretching, pad the rest black, one frame rate, then pad/trim
        // to the whole probed duration so the seam lands exactly where
        // the segment ends. settb=AVTB gives every segment the same
        // timebase, which xfade requires of both its inputs.
        filters.push(
          `[${i}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,` +
            `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},format=yuv420p,` +
            `tpad=stop_mode=clone:stop_duration=2,trim=${start}:${end},setpts=PTS-STARTPTS,settb=AVTB[v${i}]`,
        );
        if (probe.hasAudio) {
          // Same window as the picture, so sound does not slide across
          // the seam; apad first so a short audio track still fills it.
          filters.push(
            `[${i}:a:0]aresample=48000:out_chlayout=stereo,apad=whole_dur=${end},atrim=${start}:${end},asetpts=PTS-STARTPTS[a${i}]`,
          );
        } else {
          // No audio track: pad silence of exactly the kept length so
          // later segments' sound does not slide earlier.
          filters.push(
            `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${kept},asetpts=PTS-STARTPTS[a${i}]`,
          );
        }
      }
      // Join the normalized segments one seam at a time. A 一镜到底 /
      // 尾帧承接 seam (dissolveFromPrev) overlaps the accumulated film's
      // last 4 frames with the next segment's first 4 frames: xfade
      // fade for picture, acrossfade of the same length for sound, so
      // the film runs one dissolve shorter per such seam. A 镜头切换
      // seam is a plain concat hard cut. Short-segment guard: if either
      // neighbour is no longer than twice the dissolve, the dissolve
      // would swallow most of it (and a middle segment's two dissolves
      // would overlap each other), so that seam falls back to a hard
      // cut and is reported as not dissolved.
      const dissolveSec = 4 / fps;
      const seams: { dissolved: boolean; durationSec: number }[] = [];
      let curV = "[v0]";
      let curA = "[a0]";
      let curDur = (probes[0] as Probe).durationSec;
      for (let i = 1; i < probes.length; i++) {
        const probe = probes[i] as Probe;
        const prevProbe = probes[i - 1] as Probe;
        const last = i === probes.length - 1;
        const outV = last ? "[vout]" : `[vx${i}]`;
        const outA = last ? "[aout]" : `[ax${i}]`;
        const dissolve =
          args.segments[i]?.dissolveFromPrev === true &&
          prevProbe.durationSec > dissolveSec * 2 &&
          probe.durationSec > dissolveSec * 2 &&
          curDur > dissolveSec;
        if (dissolve) {
          const offset = Math.max(0, curDur - dissolveSec);
          filters.push(
            `${curV}[v${i}]xfade=transition=fade:duration=${dissolveSec.toFixed(6)}:offset=${offset.toFixed(6)}[vj${i}]`,
          );
          filters.push(
            `${curA}[a${i}]acrossfade=d=${dissolveSec.toFixed(6)}[aj${i}]`,
          );
          curDur = curDur + probe.durationSec - dissolveSec;
          seams.push({ dissolved: true, durationSec: dissolveSec });
        } else {
          filters.push(
            `${curV}${curA}[v${i}][a${i}]concat=n=2:v=1:a=1[vj${i}][aj${i}]`,
          );
          curDur = curDur + probe.durationSec;
          seams.push({ dissolved: false, durationSec: 0 });
        }
        // Re-stamp the joined picture at the output frame rate before
        // the next seam: xfade output carries no frame-rate metadata,
        // and a following xfade then misplaces the next segment by a
        // frame (the film gains a frame per extra dissolve).
        filters.push(`[vj${i}]fps=${fps},settb=AVTB${outV}`);
        filters.push(`[aj${i}]anull${outA}`);
        curV = outV;
        curA = outA;
      }
      if (probes.length === 1) {
        filters.push(`[v0]fps=${fps},settb=AVTB[vout]`, "[a0]anull[aout]");
      }

      const ffmpegArgs: string[] = ["-hide_banner", "-loglevel", "error", "-y"];
      for (const file of files) ffmpegArgs.push("-i", file);
      ffmpegArgs.push(
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[vout]",
        "-map",
        "[aout]",
        "-c:v",
        "libx264",
        // Speed over marginal quality: the whole stitch request runs
        // under the platform's 30s wall-clock budget, and veryfast/crf18
        // re-encoding left longer chains no headroom (measured on the
        // host: an 18s 720p clip encodes in ~10.9s at veryfast/crf18
        // vs ~6.5s at superfast/crf21, with a smaller file).
        "-preset",
        "superfast",
        "-crf",
        "21",
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
        "-r",
        String(fps),
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        outputPath,
      );
      try {
        await run("ffmpeg", ffmpegArgs, 540_000);
      } catch (error) {
        if (isMissingTool(error)) throw new Error(TOOL_MISSING);
        const detail = error instanceof Error ? error.message : "";
        throw new Error(
          `ffmpeg 拼接失败，没有建半成品节点，原段不受影响。可以先逐段下载原文件手动拼接。${detail ? `（${detail.slice(0, 300)}）` : ""}`,
        );
      }

      const info = await stat(outputPath).catch(() => null);
      if (!info || info.size === 0) {
        throw new Error(
          "拼接没有产出文件，没有建半成品节点。可以先逐段下载原文件手动拼接。",
        );
      }
      if (info.size > 180 * 1024 * 1024) {
        throw new Error(
          "拼接成片超过 180MB，太大存不进画布，没有建半成品节点。可以先逐段下载原文件手动拼接。",
        );
      }
      const outProbe = await probeFile(outputPath, "拼接成片");
      if (outProbe.videoCodec !== "h264" || outProbe.audioCodec !== "aac") {
        throw new Error(
          "拼接成片编码校验没通过（需要 H.264 + AAC），没有建半成品节点。可以先逐段下载原文件手动拼接。",
        );
      }
      const bytes = await readFile(outputPath);
      return {
        dataBase64: bytes.toString("base64"),
        durationSec: outProbe.durationSec,
        width: outProbe.width,
        height: outProbe.height,
        fps: outProbe.fps,
        segments: probes.map((p) => ({
          durationSec: p.durationSec,
          width: p.width,
          height: p.height,
          fps: p.fps,
          hasAudio: p.hasAudio,
        })),
        seams,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },

  /**
   * 一镜到底 tail frame: the previous segment's last frame, captured the
   * same way the client's 取尾帧 does (duration − 0.1s, long edge capped
   * at 1920, JPEG) but on the host, so a queue can hand the frame to the
   * next segment with nobody watching the canvas. Failure throws and
   * writes nothing; the caller records it on the queue item / segment.
   */
  async extractTailFrame(args) {
    const file = await blobFilePath(args.spaceDir, args.blobKey);
    const probe = await probeFile(file, args.title || "上一段");
    const atSec = Math.max(0, probe.durationSec - 0.1);
    const scale = Math.min(1, 1920 / Math.max(probe.width, probe.height));
    const width = Math.max(1, Math.round(probe.width * scale));
    const height = Math.max(1, Math.round(probe.height * scale));
    const workDir = await mkdtemp(join(tmpdir(), "canvas-tail-"));
    try {
      const outputPath = join(workDir, "tail.jpg");
      try {
        await run(
          "ffmpeg",
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-ss",
            atSec.toFixed(3),
            "-i",
            file,
            "-frames:v",
            "1",
            "-vf",
            `scale=${width}:${height}:flags=lanczos`,
            "-q:v",
            "3",
            outputPath,
          ],
          90_000,
        );
      } catch (error) {
        if (isMissingTool(error)) throw new Error(TOOL_MISSING);
        const detail = error instanceof Error ? error.message : "";
        throw new Error(
          `自动取上一段尾帧失败，没有建半成品参考图。可以回上一段手动取尾帧、连到下一段作首帧。${detail ? `（${detail.slice(0, 300)}）` : ""}`,
        );
      }
      const info = await stat(outputPath).catch(() => null);
      if (!info || info.size === 0) {
        throw new Error(
          "自动取上一段尾帧没有产出图片，没有建半成品参考图。可以回上一段手动取尾帧、连到下一段作首帧。",
        );
      }
      const bytes = await readFile(outputPath);
      return {
        dataBase64: bytes.toString("base64"),
        width,
        height,
        atSec,
        durationSec: probe.durationSec,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },
});
