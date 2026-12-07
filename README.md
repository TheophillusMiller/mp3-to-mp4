# CoverClip — Image + MP3 → MP4

Mobile-first Next.js app that merges a still image and an MP3 into an H.264 MP4 using `@ffmpeg/ffmpeg` (WebAssembly). **All processing runs in the browser** — nothing is uploaded to a server.
**[Live Demo](https://mp3-to-mp4-five.vercel.app/)**

![CoverClip Preview](./preview1.png)
## Features

- Large, touch-friendly upload buttons (`accept="image/*"` and `accept="audio/*,audio/mp3,audio/mpeg"`)
- Instant cover-image preview
- Aspect ratio: **1:1** or **16:9** (about 720p; lower if memory is tight)
- Progress bar + status text while rendering
- Inline video player and **Download Video**
- COOP / COEP headers so SharedArrayBuffer / WASM work on Chrome and Safari

## Requirements

- Node.js 18+ (recommended: 20+)
- npm

## Install

```bash
cd "mp3 to mp 4"
npm install
```

`postinstall` copies the FFmpeg ESM core + worker into `public/ffmpeg/` (gitignored; regenerated on install/build).

## Run locally

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### First load

The first visit loads the FFmpeg WASM engine (~30MB) from `/ffmpeg/`. That can take **15 seconds to a couple of minutes**. Later conversions reuse the loaded engine.

### Typical render time

Depends on audio length and device (phone is slower than desktop). A few-minute song often takes **about 1–5 minutes** on a phone, less on a laptop. Keep the tab open and the screen on while “Rendering video…” is active.

Output is capped around **720p** (or lower on phones / retries) so ffmpeg.wasm does not run out of memory.

## Scripts

| Command | Description |
|--------|-------------|
| `npm run dev` | Start Next.js dev server |
| `npm run build` | Copy FFmpeg assets + production build |
| `npm start` | Serve the production build |
| `npm run postinstall` | Copy FFmpeg files into `public/ffmpeg/` |

## Project structure

```
app/                  # Next.js App Router (layout, page, styles)
components/
  Converter.tsx       # UI + client-side FFmpeg pipeline
public/ffmpeg/        # Generated WASM/core/worker (not committed)
scripts/
  copy-ffmpeg.mjs     # Copies @ffmpeg/core ESM + worker into public/
next.config.mjs       # COOP / COEP headers
```

## Required headers (`next.config.mjs`)

These are already configured so WASM works correctly in modern browsers:

```js
async headers() {
  return [
    {
      source: "/(.*)",
      headers: [
        { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
      ],
    },
  ];
},
```

## Deploy to Vercel

### Option A — GitHub

1. Push this folder to a GitHub repository.
2. Go to [vercel.com/new](https://vercel.com/new) and import the repo.
3. Framework Preset: **Next.js** (auto-detected).
4. No environment variables required — click **Deploy**.

### Option B — CLI

```bash
npm i -g vercel
vercel
```

For production:

```bash
vercel --prod
```

`next.config.mjs` headers apply on Vercel automatically.

## Troubleshooting

| Symptom | What to try |
|--------|-------------|
| Stuck on “Loading engine…” | Hard-refresh (`Ctrl+Shift+R`). Confirm `public/ffmpeg/` exists (run `npm install`). |
| `failed to import ffmpeg-core.js` | Stop the server, run `node scripts/copy-ffmpeg.mjs`, then `npm run dev` again. |
| Slow on phone | Prefer **1:1**, shorter MP3s, JPEG/PNG covers; leave the tab open. |

## License

Private project — use and modify as you like.
