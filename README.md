# WebTV Clipper

Download a clip of a [UN Web TV](https://webtv.un.org) video as an MP4, with the audio in sync, straight from your browser.

1. On webtv.un.org, choose where your clip starts and ends and copy its link (it contains `kalturaSeekFrom` and `kalturaClipTo`).
2. Paste the link here. A preview of the clip appears.
3. Choose the quality (up to 1080p) and press **Download**.

Everything runs in the browser. The video goes straight from the UN Web TV video servers to your computer, and there is no server of ours in between. The site is plain static files, hosted on GitHub Pages.

You can also share a pre-filled page: `…/?url=<the webtv.un.org link>`.

## How it works

- The asset id in the link (`k1pki7g2vq`) maps to a Kaltura entry (`1_pki7g2vq`). The page asks Kaltura's public player API for the recording and its HLS qualities. All of these endpoints send `Access-Control-Allow-Origin: *`.
- Only the 10-second HLS segments that cover the clip are downloaded.
- [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) cuts the clip at the nearest keyframe (every 2 s) and copies the video without re-encoding, so the quality is the original one and processing takes seconds.
- **The audio fix:** in every segment the audio ends ~60–80 ms early. A plain re-encode closes those gaps and the audio drifts ahead of the video, by about 1 s every 2 minutes. `aresample=async=1` fills the gaps with silence, so every sound stays on its original timestamp.

The clip has to fit in the browser's memory: up to roughly an hour at 1080p is fine; for longer clips, pick a lower quality.

## Run locally

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

## Credits and license

- [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm): `@ffmpeg/ffmpeg` (MIT) and `@ffmpeg/core` (GPL-2.0-or-later), in `vendor/`.
- [hls.js](https://github.com/video-dev/hls.js) (Apache-2.0), in `vendor/`, for the preview.

This project is licensed under GPL-3.0 (see `LICENSE`).

Not affiliated with or endorsed by the United Nations. The videos belong to their owners: check the [UN terms of use](https://www.un.org/en/about-us/terms-of-use) before reusing them.
