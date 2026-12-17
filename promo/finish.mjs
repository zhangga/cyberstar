// Typography is rendered losslessly and composited on the 3D plates at 30 fps.
import { bundle } from "@remotion/bundler";
import {
  openBrowser,
  renderFrames,
  selectComposition,
} from "@remotion/renderer";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const proof = process.argv.includes("--proof");
const titlesOnly = process.argv.includes("--titles-only");
const encodeOnly = process.argv.includes("--encode-only");
const frames = [
  75, 201, 273, 315, 418, 502, 618, 753, 858, 943, 1017, 1162, 1304, 1470, 1632,
];
const browserExecutable =
  process.env.CHROME_PATH ||
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find(existsSync);
const output = resolve("out");
const release = join(output, "CyberStar-56");
mkdirSync(release, { recursive: true });
const ffmpeg = (...p) =>
  execFileSync("ffmpeg", ["-v", "error", "-y", ...p], { stdio: "inherit" });
const url = encodeOnly
  ? null
  : await bundle({
      entryPoint: resolve("src/index.ts"),
      rspack: true,
      outDir: join(output, "bundle"),
    });
const browser = encodeOnly
  ? null
  : await openBrowser("chrome", { browserExecutable });
try {
  for (const layout of ["wide", "tall"]) {
    if (process.argv.includes("--tall") && layout !== "tall") continue;
    if (process.argv.includes("--wide") && layout !== "wide") continue;
    const opts = {
      serveUrl: url,
      puppeteerInstance: browser,
      inputProps: {},
      browserExecutable,
    };
    const dir = join(output, "titles56-" + layout);
    mkdirSync(dir, { recursive: true });
    const path = (frame) => join(dir, String(frame).padStart(4, "0") + ".png");
    if (!encodeOnly) {
      const composition = await selectComposition({
        ...opts,
        id: "Titles-" + layout,
      });
      await renderFrames({
        ...opts,
        composition,
        outputDir: null,
        concurrency: 6,
        frames: proof ? frames : undefined,
        onStart: ({ frameCount }) => console.log(layout, frameCount, "frames"),
        onFrameUpdate: (n) => {
          if (n % 200 === 0) console.log(layout, n);
        },
        onFrameBuffer: (buffer, frame) => writeFileSync(path(frame), buffer),
        imageFormat: "png",
        muted: true,
      });
    }
    if (titlesOnly) continue;
    const input = "public/" + layout + "-56.mp4";
    const dim = layout === "wide" ? "1920x1080" : "1080x1920";
    const merge =
      "[0:v]scale=in_color_matrix=bt709:out_color_matrix=bt709,format=gbrp[base];[base][1:v]overlay=0:0:format=rgb";
    if (proof) {
      for (const n of frames) {
        ffmpeg(
          "-ss",
          String(n / 30),
          "-i",
          input,
          "-i",
          path(n),
          "-filter_complex",
          merge + ",scale=iw/2:ih/2",
          "-frames:v",
          "1",
          "-q:v",
          "2",
          join(output, layout + "-proof-" + n + ".jpg"),
        );
      }
    } else {
      // Use the original 3D frame and title layers at full resolution. Preserve
      // the corner signature on the poster so it works outside the film.
      ffmpeg(
        "-ss",
        String(1162 / 30),
        "-i",
        input,
        "-i",
        path(1162),
        "-i",
        path(75),
        "-filter_complex",
        merge +
          "[hero];[2:v]crop=iw:216:0:0[brand];[hero][brand]overlay=0:0:format=rgb,format=rgb24",
        "-frames:v",
        "1",
        join(release, "CyberStar-56s-" + dim + ".png"),
      );
      ffmpeg(
        "-i",
        input,
        "-framerate",
        "30",
        "-i",
        path(0).replace("0000.png", "%04d.png"),
        "-i",
        "public/mix-56.wav",
        "-filter_complex",
        merge + ",scale=out_color_matrix=bt709,format=yuv420p[v]",
        "-map",
        "[v]",
        "-map",
        "2:a:0",
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-preset",
        "medium",
        "-threads",
        "12",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-g",
        "60",
        "-c:a",
        "aac",
        "-b:a",
        "256k",
        "-ar",
        "48000",
        "-t",
        "56",
        "-movflags",
        "+faststart",
        join(release, "CyberStar-56s-" + dim + ".mp4"),
      );
      const small = layout === "wide" ? "1280x720" : "720x1280";
      ffmpeg(
        "-i",
        join(release, "CyberStar-56s-" + dim + ".mp4"),
        "-vf",
        "scale=" + small.replace("x", ":") + ":flags=lanczos",
        "-c:v",
        "libx264",
        "-crf",
        "21",
        "-maxrate",
        "3900k",
        "-bufsize",
        "6M",
        "-preset",
        "fast",
        "-threads",
        "10",
        "-g",
        "60",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-movflags",
        "+faststart",
        join(release, "CyberStar-56s-" + small + ".mp4"),
      );
    }
  }
} finally {
  await browser?.close({ silent: true });
}
