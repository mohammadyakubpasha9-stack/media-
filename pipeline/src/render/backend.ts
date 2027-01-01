import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, renderStill, selectComposition } from "@remotion/renderer";

export interface RenderVideoRequest {
  compositionId: string; inputProps: Record<string, unknown>; outputLocation: string;
  width: number; height: number; scale: number; crf: number; audioBitrate: string; concurrency: number;
}
export interface RenderStillRequest {
  compositionId: string; inputProps: Record<string, unknown>; output: string; imageFormat: "jpeg" | "png"; width: number; height: number;
}
export interface RemotionBackend {
  renderVideo(req: RenderVideoRequest): Promise<void>;
  renderStill(req: RenderStillRequest): Promise<void>;
}

export function createRemotionBackend(opts: { repoRoot: string; publicDir: string }): RemotionBackend {
  let serveUrl: Promise<string> | null = null;
  const getServeUrl = (): Promise<string> => (serveUrl ??= (async () => {
    // bundle() snapshots publicDir once; include the bundled fonts and brand assets (avatar image) alongside this run's work assets.
    for (const sub of ["fonts", "brand"]) {
      const from = join(opts.repoRoot, "remotion", "public", sub);
      if (existsSync(from)) cpSync(from, join(opts.publicDir, sub), { recursive: true, force: true });
    }
    return bundle({ entryPoint: join(opts.repoRoot, "remotion", "src", "index.tsx"), publicDir: opts.publicDir, onProgress: () => undefined });
  })());
  return {
    async renderVideo(req) {
      const url = await getServeUrl();
      const composition = await selectComposition({ serveUrl: url, id: req.compositionId, inputProps: req.inputProps });
      await renderMedia({
        composition, serveUrl: url, codec: "h264", outputLocation: req.outputLocation, inputProps: req.inputProps,
        crf: req.crf, x264Preset: "medium", pixelFormat: "yuv420p", colorSpace: "bt709", audioCodec: "aac", audioBitrate: req.audioBitrate as `${number}k`,
        enforceAudioTrack: true, concurrency: req.concurrency, scale: req.scale, overwrite: true, timeoutInMilliseconds: 120_000
      });
    },
    async renderStill(req) {
      const url = await getServeUrl();
      const composition = await selectComposition({ serveUrl: url, id: req.compositionId, inputProps: req.inputProps });
      await renderStill({ composition, serveUrl: url, output: req.output, inputProps: req.inputProps, imageFormat: req.imageFormat, frame: 0, overwrite: true });
    }
  };
}
