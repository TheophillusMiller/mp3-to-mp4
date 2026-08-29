"use client";

import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fetchFile } from "@ffmpeg/util";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";

type AspectRatio = "1:1" | "16:9";
type Status =
  | "idle"
  | "loading-ffmpeg"
  | "ready"
  | "converting"
  | "done"
  | "error";

const LOAD_TIMEOUT_MS = 120_000;

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extFromMime(mime: string, fallback: string) {
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("gif")) return "gif";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("aac")) return "aac";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp4") || mime.includes("m4a")) return "m4a";
  return fallback;
}

function fileExt(file: File, fallback: string) {
  const fromName = file.name.split(".").pop()?.toLowerCase();
  if (fromName && /^[a-z0-9]{1,5}$/.test(fromName)) return fromName;
  return extFromMime(file.type, fallback);
}

function scaleFilter(ratio: AspectRatio, tier: "normal" | "low" = "normal") {
  // Keep resolutions modest — 1080p often OOMs ffmpeg.wasm ("index out of bounds")
  const size =
    ratio === "16:9"
      ? tier === "low"
        ? { w: 854, h: 480 }
        : { w: 1280, h: 720 }
      : tier === "low"
        ? { w: 480, h: 480 }
        : { w: 720, h: 720 };
  const { w, h } = size;
  return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`;
}

function formatFfmpegError(err: unknown) {
  let message =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : "Conversion failed";
  message = message
    .replace(/^(Error:\s*)+/i, "")
    .replace(/^RuntimeError:\s*/i, "")
    .trim() || "Conversion failed";
  if (/failed to import ffmpeg-core/i.test(message)) {
    return "Failed to import ffmpeg-core.js. Redeploy/restart, then hard-refresh.";
  }
  if (/fs error|index out of bounds|memory|out of bounds/i.test(message)) {
    return "Browser ran out of memory while encoding. Try 1:1 Square, a shorter MP3, or a smaller JPG.";
  }
  return message;
}

function isMemoryError(err: unknown) {
  const message = formatFfmpegError(err);
  return /memory|fs error|index out of bounds|out of bounds/i.test(message);
}

async function safeDelete(ffmpeg: FFmpeg, names: string[]) {
  for (const name of names) {
    try {
      await ffmpeg.deleteFile(name);
    } catch {
      /* ignore missing files */
    }
  }
}

/** Decode any browser-supported image (incl. GIF first frame) to JPEG — avoids FFmpeg GIF hangs. */
async function imageFileToJpegBytes(
  file: File,
  maxEdge: number
): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    // Even dimensions help libx264 / yuv420p
    let w = Math.max(2, Math.round(bitmap.width * scale));
    let h = Math.max(2, Math.round(bitmap.height * scale));
    w -= w % 2;
    h -= h % 2;

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas not supported in this browser");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Could not encode JPEG cover"))),
        "image/jpeg",
        0.9
      );
    });
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

function buildEncodeArgs(
  frameName: string,
  audioName: string,
  outputName: string,
  vf: string
) {
  return [
    "-loop",
    "1",
    "-framerate",
    "1",
    "-i",
    frameName,
    "-i",
    audioName,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "28",
    "-tune",
    "stillimage",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-ar",
    "44100",
    "-pix_fmt",
    "yuv420p",
    "-vf",
    vf,
    "-r",
    "1",
    "-shortest",
    "-movflags",
    "+faststart",
    outputName,
  ];
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms / 1000}s`)),
          ms
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export default function Converter() {
  const ffmpegRef = useRef<FFmpeg | null>(null);
  const loadingRef = useRef<Promise<FFmpeg> | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);

  const [status, setStatus] = useState<Status>("idle");
  const [statusText, setStatusText] = useState("Preparing…");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [imageFile, setImageFile] = useState<File | null>(null);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>("1:1");

  const canConvert = Boolean(
    imageFile &&
      audioFile &&
      status !== "converting" &&
      status !== "loading-ffmpeg"
  );

  useEffect(() => {
    return () => {
      if (imagePreview) URL.revokeObjectURL(imagePreview);
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [imagePreview, videoUrl]);

  const loadFFmpeg = useCallback(async () => {
    if (ffmpegRef.current?.loaded) return ffmpegRef.current;
    if (loadingRef.current) return loadingRef.current;

    const run = (async () => {
      setStatus("loading-ffmpeg");
      setStatusText("Checking FFmpeg files…");
      setProgress(5);
      setError(null);

      const origin = window.location.origin;
      // Same-origin URLs — no toBlobURL (avoids copying ~32MB WASM into a blob).
      const coreURL = `${origin}/ffmpeg/ffmpeg-core.js`;
      const wasmURL = `${origin}/ffmpeg/ffmpeg-core.wasm`;
      const classWorkerURL = `${origin}/ffmpeg/worker.js`;

      // Fail fast if public assets are missing (check small JS, not 32MB wasm)
      const probe = await fetch(coreURL, { method: "GET", cache: "no-store" });
      if (!probe.ok) {
        throw new Error(
          `Missing ${coreURL} (${probe.status}). Stop the server, run npm install, then npm run dev again.`
        );
      }
      // Ensure worker siblings exist (worker imports ./const.js + ./errors.js)
      const workerProbe = await fetch(classWorkerURL, { cache: "no-store" });
      if (!workerProbe.ok) {
        throw new Error(`Missing worker at ${classWorkerURL}`);
      }
      setProgress(15);
      setStatusText("Starting FFmpeg worker…");

      const instance = new FFmpeg();
      instance.on("log", ({ message }) => {
        if (/error|fail/i.test(message)) {
          console.warn("[ffmpeg]", message);
        }
      });
      instance.on("progress", ({ progress: p }) => {
        const pct = Math.min(99, Math.max(0, Math.round(p * 100)));
        setProgress(pct);
        setStatusText(`Rendering video… ${pct}%`);
      });

      setProgress(25);
      setStatusText("Downloading WASM engine (~30MB, first time)…");

      await withTimeout(
        instance.load({ coreURL, wasmURL, classWorkerURL }),
        LOAD_TIMEOUT_MS,
        "FFmpeg load"
      );

      if (!instance.loaded) {
        throw new Error("FFmpeg reported not loaded after load()");
      }

      ffmpegRef.current = instance;
      setStatus("ready");
      setStatusText("Ready");
      setProgress(0);
      return instance;
    })();

    loadingRef.current = run;
    try {
      return await run;
    } catch (err) {
      ffmpegRef.current = null;
      throw err;
    } finally {
      loadingRef.current = null;
    }
  }, []);

  useEffect(() => {
    void loadFFmpeg().catch((err: unknown) => {
      setStatus("error");
      setError(formatFfmpegError(err));
      setStatusText("FFmpeg failed to load");
      setProgress(0);
    });
  }, [loadFFmpeg]);

  const onImageChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (imagePreview) URL.revokeObjectURL(imagePreview);
    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
      setVideoUrl(null);
    }
    setImageFile(file);
    setImagePreview(URL.createObjectURL(file));
    setError(null);
    if (status === "done" || status === "error") setStatus("ready");
  };

  const onAudioChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
      setVideoUrl(null);
    }
    setAudioFile(file);
    setError(null);
    if (status === "done" || status === "error") setStatus("ready");
  };

  const convert = async () => {
    if (!imageFile || !audioFile) return;

    const audExt = fileExt(audioFile, "mp3");
    const audioName = `audio.${audExt}`;
    const frameName = "frame.jpg";
    const outputName = "output.mp4";

    const resetEngine = () => {
      try {
        ffmpegRef.current?.terminate();
      } catch {
        /* ignore */
      }
      ffmpegRef.current = null;
      loadingRef.current = null;
    };

    const runEncode = async (tier: "normal" | "low") => {
      const ffmpeg = await loadFFmpeg();
      setStatus("converting");
      setError(null);

      if (videoUrl) {
        URL.revokeObjectURL(videoUrl);
        setVideoUrl(null);
      }

      await safeDelete(ffmpeg, [audioName, frameName, outputName]);

      // Browser canvas decodes GIF/WebP/JPG instantly — FFmpeg GIF decode often hangs at 12%
      setStatusText("Preparing cover frame…");
      setProgress(8);
      const maxEdge = tier === "low" ? 854 : 1280;
      const jpegBytes = await imageFileToJpegBytes(imageFile, maxEdge);
      setProgress(15);

      setStatusText("Writing files…");
      await ffmpeg.writeFile(frameName, jpegBytes);
      setProgress(20);
      await ffmpeg.writeFile(audioName, await fetchFile(audioFile));
      setProgress(28);

      const label =
        tier === "low"
          ? "Encoding (low memory mode)…"
          : "Encoding H.264 MP4…";
      setStatusText(label);
      await withTimeout(
        ffmpeg.exec(
          buildEncodeArgs(
            frameName,
            audioName,
            outputName,
            scaleFilter(aspectRatio, tier)
          )
        ),
        10 * 60 * 1000,
        "Video encode"
      );

      setStatusText("Finishing…");
      setProgress(95);

      const data = await ffmpeg.readFile(outputName);
      const bytes =
        typeof data === "string"
          ? new TextEncoder().encode(data)
          : new Uint8Array(data);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: "video/mp4" });
      const url = URL.createObjectURL(blob);

      await safeDelete(ffmpeg, [frameName, audioName, outputName]);

      setVideoUrl(url);
      setProgress(100);
      setStatus("done");
      setStatusText("Video ready");
    };

    try {
      const preferLow =
        aspectRatio === "16:9" ||
        (typeof navigator !== "undefined" &&
          /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent));

      try {
        await runEncode(preferLow ? "low" : "normal");
      } catch (firstErr) {
        if (!isMemoryError(firstErr) && preferLow) throw firstErr;
        console.warn("[ffmpeg] retrying at lower settings", firstErr);
        resetEngine();
        setStatusText("Retrying at lower resolution…");
        setProgress(10);
        await runEncode("low");
      }
    } catch (err) {
      console.error(err);
      resetEngine();
      setStatus("error");
      setError(formatFfmpegError(err));
      setStatusText("Conversion failed");
      setProgress(0);
    }
  };

  const download = () => {
    if (!videoUrl) return;
    const a = document.createElement("a");
    a.href = videoUrl;
    const base =
      audioFile?.name.replace(/\.[^.]+$/, "") ||
      imageFile?.name.replace(/\.[^.]+$/, "") ||
      "coverclip";
    a.download = `${base}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const isolated = useMemo(
    () =>
      typeof window !== "undefined" ? window.crossOriginIsolated : false,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status]
  );

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col px-4 pb-8 pt-6 safe-pb">
      <header className="mb-6">
        <p
          className="text-[0.7rem] font-semibold uppercase tracking-[0.22em] text-[var(--accent-deep)]"
          style={{ fontFamily: "var(--font-display), sans-serif" }}
        >
          CoverClip
        </p>
        <h1
          className="mt-2 text-[1.85rem] font-semibold leading-tight tracking-tight text-ink-900"
          style={{ fontFamily: "var(--font-display), sans-serif" }}
        >
          Image + MP3 → MP4
        </h1>
        <p className="mt-2 max-w-prose text-[0.95rem] leading-relaxed text-[var(--muted)]">
          Everything runs on your device. Nothing is uploaded to a server.
        </p>
      </header>

      <ol className="flex flex-1 flex-col gap-3">
        {/* Step 1 — Image */}
        <li className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-tap backdrop-blur-md">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
              Step 1
            </span>
            {imageFile && (
              <span className="truncate text-xs text-[var(--muted)]">
                {formatBytes(imageFile.size)}
              </span>
            )}
          </div>

          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            className="sr-only"
            onChange={onImageChange}
          />

          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            className="flex min-h-[9.5rem] w-full flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-ink-200 bg-white/60 px-4 py-6 text-center transition active:scale-[0.99] active:bg-accent-soft/40"
          >
            {imagePreview ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={imagePreview}
                alt="Cover preview"
                className="h-28 w-28 rounded-lg object-cover shadow-sm ring-1 ring-black/5"
              />
            ) : (
              <span className="flex h-14 w-14 items-center justify-center rounded-full bg-accent-soft text-accent-deep">
                <svg
                  width="28"
                  height="28"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden
                >
                  <path
                    d="M4 16l4.5-4.5a2 2 0 012.8 0L16 16m-2-2l1.2-1.2a2 2 0 012.8 0L20 15M8 8h.01M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
            )}
            <span className="text-base font-semibold text-ink-800">
              {imageFile ? "Change cover image" : "Tap to select cover image"}
            </span>
            {imageFile && (
              <span className="max-w-full truncate px-2 text-sm text-[var(--muted)]">
                {imageFile.name}
              </span>
            )}
          </button>
        </li>

        {/* Step 2 — Audio */}
        <li className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-tap backdrop-blur-md">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
              Step 2
            </span>
            {audioFile && (
              <span className="truncate text-xs text-[var(--muted)]">
                {formatBytes(audioFile.size)}
              </span>
            )}
          </div>

          <input
            ref={audioInputRef}
            type="file"
            accept="audio/*,audio/mp3,audio/mpeg"
            className="sr-only"
            onChange={onAudioChange}
          />

          <button
            type="button"
            onClick={() => audioInputRef.current?.click()}
            className="flex min-h-[5.5rem] w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-ink-200 bg-white/60 px-4 py-5 text-center transition active:scale-[0.99] active:bg-accent-soft/40"
          >
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-soft text-accent-deep">
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden
              >
                <path
                  d="M9 18V6l12-2v12M9 18a3 3 0 11-6 0 3 3 0 016 0zm12-2a3 3 0 11-6 0 3 3 0 016 0z"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span className="text-base font-semibold text-ink-800">
              {audioFile ? "Change MP3 audio" : "Tap to select MP3 audio"}
            </span>
            {audioFile && (
              <span className="max-w-full truncate px-2 text-sm text-[var(--muted)]">
                {audioFile.name}
              </span>
            )}
          </button>
        </li>

        {/* Aspect ratio */}
        <li className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-tap backdrop-blur-md">
          <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
            Frame size
          </p>
          <div className="grid grid-cols-2 gap-2">
            {(["1:1", "16:9"] as AspectRatio[]).map((ratio) => {
              const active = aspectRatio === ratio;
              return (
                <button
                  key={ratio}
                  type="button"
                  onClick={() => setAspectRatio(ratio)}
                  className={`min-h-12 rounded-xl text-sm font-semibold transition active:scale-[0.98] ${
                    active
                      ? "bg-ink-900 text-white"
                      : "bg-white/70 text-ink-700 ring-1 ring-[var(--line)]"
                  }`}
                >
                  {ratio === "1:1" ? "1:1 · 720p" : "16:9 · 720p"}
                </button>
              );
            })}
          </div>
        </li>

        {/* Step 3 — Convert */}
        <li className="pt-1">
          <button
            type="button"
            disabled={!canConvert}
            onClick={() => void convert()}
            className="flex min-h-14 w-full items-center justify-center rounded-2xl bg-accent text-base font-semibold text-white shadow-tap transition enabled:active:scale-[0.99] enabled:active:bg-accent-deep disabled:cursor-not-allowed disabled:opacity-40"
          >
            {status === "converting"
              ? "Converting…"
              : status === "loading-ffmpeg"
                ? "Loading engine…"
                : "Convert to Video"}
          </button>
        </li>

        {/* Step 4 — Progress */}
        {(status === "loading-ffmpeg" ||
          status === "converting" ||
          status === "done" ||
          status === "error") && (
          <li className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-tap backdrop-blur-md">
            <div className="mb-2 flex items-center justify-between gap-3">
              <p className="text-sm font-medium text-ink-800">{statusText}</p>
              {(status === "converting" || status === "loading-ffmpeg") && (
                <span className="tabular-nums text-sm text-[var(--muted)]">
                  {progress}%
                </span>
              )}
            </div>
            <div
              className="h-2.5 overflow-hidden rounded-full bg-ink-100"
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`h-full rounded-full transition-[width] duration-300 ease-out ${
                  status === "error" ? "bg-red-500" : "bg-accent"
                }`}
                style={{
                  width: `${status === "done" ? 100 : progress}%`,
                }}
              />
            </div>
            {error && (
              <div className="mt-3 space-y-3">
                <p className="text-sm leading-snug text-red-700">{error}</p>
                <button
                  type="button"
                  onClick={() => {
                    if (imageFile && audioFile) {
                      void convert();
                      return;
                    }
                    void loadFFmpeg().catch((err: unknown) => {
                      setStatus("error");
                      setError(formatFfmpegError(err));
                      setStatusText("FFmpeg failed to load");
                      setProgress(0);
                    });
                  }}
                  className="flex min-h-11 w-full items-center justify-center rounded-xl bg-ink-900 text-sm font-semibold text-white active:scale-[0.99]"
                >
                  {imageFile && audioFile ? "Try convert again" : "Retry loading engine"}
                </button>
              </div>
            )}
          </li>
        )}

        {/* Step 5 — Result */}
        {videoUrl && status === "done" && (
          <li className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-tap backdrop-blur-md">
            <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
              Step 5 — Your video
            </p>
            <video
              src={videoUrl}
              controls
              playsInline
              className="mb-4 w-full rounded-xl bg-ink-950 ring-1 ring-black/10"
            />
            <button
              type="button"
              onClick={download}
              className="flex min-h-14 w-full items-center justify-center rounded-2xl bg-ink-900 text-base font-semibold text-white transition active:scale-[0.99] active:bg-ink-800"
            >
              Download Video
            </button>
          </li>
        )}
      </ol>

      <footer className="mt-8 text-center text-[0.7rem] text-[var(--muted)]">
        FFmpeg WASM runs locally
        {isolated ? " · cross-origin isolated" : ""}
      </footer>
    </main>
  );
}
