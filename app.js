// WebTV Clipper: downloads a clip of a UN Web TV (Kaltura) video entirely in the browser.
//
// Why the processing step exists: the HLS segments are 10 s long and the audio in each one
// ends ~60-80 ms early, leaving small gaps. A plain re-encode closes the gaps and the audio
// drifts ahead of the video (about 1 s every 2 minutes). `aresample=async=1` fills them with
// silence so every sound stays on its original timestamp. The video is stream-copied, so the
// quality is the original one and processing takes seconds.
import { FFmpeg } from './vendor/ffmpeg/index.js';

const PARTNER = 2503451;                       // UN Web TV's Kaltura partner id
const API = 'https://cdnapisec.kaltura.com/api_v3/service';
const MAX_BYTES = 1.5e9;                       // beyond this the browser tends to run out of memory

const $ = (id) => document.getElementById(id);
let clip = null;       // { title, start, end, variants: [{height, bandwidth, url}] }
let hls = null;
let ffmpeg = null;

// ---------- helpers ----------
const fmt = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
};
const mb = (b) => `${Math.max(1, Math.round(b / 1e6))} MB`;

function showError(msg) {
  $('error').textContent = msg;
  $('error').hidden = !msg;
}

async function api(service, action, params) {
  const q = new URLSearchParams({ format: 1, ...params });
  const res = await fetch(`${API}/${service}/action/${action}?${q}`);
  const json = await res.json();
  if (json && json.objectType === 'KalturaAPIException') throw new Error(json.message);
  return json;
}

async function getText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} while loading the video`);
  return res.text();
}

// ---------- 1. read the link ----------
function parseLink(text) {
  let u;
  try { u = new URL(text.trim()); } catch { throw new Error('That does not look like a link.'); }
  if (!/(^|\.)webtv\.un\.org$/.test(u.hostname)) throw new Error('Please paste a link from webtv.un.org.');
  const m = u.pathname.match(/\/asset\/\w+\/(k\w+)/);
  if (!m) throw new Error('Could not find the video id in this link.');
  const asset = m[1];                                   // e.g. k1pki7g2vq
  const entryId = `${asset[1]}_${asset.slice(2)}`;      // -> 1_pki7g2vq
  const start = parseFloat(u.searchParams.get('kalturaSeekFrom'));
  const end = parseFloat(u.searchParams.get('kalturaClipTo'));
  if (!(start >= 0) || !(end > start)) {
    throw new Error('This link has no start and end. On webtv.un.org, use the clip/share option to pick the start and end minute, then copy that link.');
  }
  return { entryId, start, end };
}

// ---------- 2. find the video and its qualities ----------
async function loadClip(link) {
  const { entryId, start, end } = parseLink(link);
  const { ks } = await api('session', 'startWidgetSession', { widgetId: `_${PARTNER}` });
  const entry = await api('baseentry', 'get', { ks, entryId });
  const playId = entry.recordedEntryId || entry.id;   // meetings are live entries with a recording
  const masterUrl = `https://cdnapisec.kaltura.com/p/${PARTNER}/sp/${PARTNER}00/playManifest/entryId/${playId}/format/applehttp/protocol/https/a.m3u8`;
  const master = await getText(masterUrl);

  const lines = master.split(/\r?\n/);
  const byHeight = new Map();
  lines.forEach((line, i) => {
    if (!line.startsWith('#EXT-X-STREAM-INF')) return;
    const height = +((line.match(/RESOLUTION=\d+x(\d+)/) || [])[1] || 0);
    const bandwidth = +((line.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
    const url = new URL(lines[i + 1].trim(), masterUrl).href;
    if (height && (!byHeight.has(height) || byHeight.get(height).bandwidth < bandwidth)) {
      byHeight.set(height, { height, bandwidth, url });
    }
  });
  const variants = [...byHeight.values()].sort((a, b) => b.height - a.height);
  if (!variants.length) throw new Error('No downloadable video found for this link.');
  const duration = entry.duration || Infinity;
  return { title: entry.name || 'UN Web TV clip', start, end: Math.min(end, duration), variants, masterUrl };
}

function showClip(c) {
  $('title').textContent = c.title;
  $('from').textContent = fmt(c.start);
  $('to').textContent = fmt(c.end);
  $('length').textContent = `(${fmt(c.end - c.start)})`;
  $('quality').innerHTML = '';
  for (const v of c.variants) {
    const opt = document.createElement('option');
    opt.value = v.url;
    opt.textContent = `${v.height}p · about ${mb((v.bandwidth / 8) * (c.end - c.start))}`;
    $('quality').append(opt);
  }
  $('progress').hidden = true;
  $('get').disabled = false;
  $('clip').hidden = false;

  // Preview: play only the chosen range.
  const video = $('preview');
  if (hls) { hls.destroy(); hls = null; }
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ startPosition: c.start });
    hls.loadSource(c.masterUrl);
    hls.attachMedia(video);
  } else {
    video.src = c.masterUrl;                           // Safari plays HLS natively
    video.addEventListener('loadedmetadata', () => { video.currentTime = c.start; }, { once: true });
  }
  video.ontimeupdate = () => {
    if (video.currentTime >= c.end) { video.pause(); video.currentTime = c.start; }
    else if (video.currentTime < c.start - 1) video.currentTime = c.start;
  };
}

// ---------- 3. download and fix the clip ----------
async function segmentsFor(playlistUrl, start, end) {
  const lines = (await getText(playlistUrl)).split(/\r?\n/);
  const out = [];
  let t = 0;
  lines.forEach((line, i) => {
    if (!line.startsWith('#EXTINF:')) return;
    const d = parseFloat(line.slice(8));
    // one extra segment on each side: the real timestamps are slightly offset from the playlist's
    if (t + d > start - 12 && t < end + 12) out.push(new URL(lines[i + 1].trim(), playlistUrl).href);
    t += d;
  });
  return out;
}

async function fetchAll(urls, onProgress) {
  const parts = new Array(urls.length);
  let done = 0, next = 0;
  async function worker() {
    while (next < urls.length) {
      const i = next++;
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await fetch(urls[i]);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          parts[i] = new Uint8Array(await res.arrayBuffer());
          break;
        } catch (e) {
          if (attempt >= 3) throw new Error(`Download failed (${e.message}). Please try again.`);
        }
      }
      onProgress(++done / urls.length);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { joined.set(p, off); off += p.length; }
  return joined;
}

async function getFFmpeg(status) {
  if (ffmpeg) return ffmpeg;
  status('Loading the video tools (about 30 MB, only the first time)…');
  const f = new FFmpeg();
  const base = new URL('vendor/core/', location.href).href;
  await f.load({ coreURL: base + 'ffmpeg-core.js', wasmURL: base + 'ffmpeg-core.wasm' });
  ffmpeg = f;
  return f;
}

async function download() {
  const c = clip;
  const variant = c.variants.find((v) => v.url === $('quality').value);
  const bar = $('bar');
  const status = (msg) => { $('status').textContent = msg; };
  $('get').disabled = true;
  $('progress').hidden = false;
  bar.value = 0;
  showError('');

  try {
    if ((variant.bandwidth / 8) * (c.end - c.start + 24) > MAX_BYTES) {
      throw new Error('This clip is too long for this quality. Choose a lower quality or a shorter clip.');
    }
    const urls = await segmentsFor(variant.url, c.start, c.end);
    status('Downloading…');
    const data = await fetchAll(urls, (p) => { bar.value = p * 0.85; status(`Downloading… ${Math.round(p * 100)}%`); });

    const f = await getFFmpeg(status);
    status('Preparing the file…');
    await f.writeFile('in.ts', data);

    // The joined file keeps the original timestamps; -ss counts from the file's own start.
    let log = '';
    const onLog = ({ message }) => { log += message + '\n'; };
    f.on('log', onLog);
    await f.exec(['-hide_banner', '-i', 'in.ts']);
    const fileStart = parseFloat((log.match(/start: ([\d.]+)/) || [])[1] || '0');
    log = '';

    const onProg = ({ progress }) => { if (progress >= 0 && progress <= 1) bar.value = 0.85 + progress * 0.15; };
    f.on('progress', onProg);
    const code = await f.exec([
      '-ss', (c.start - fileStart).toFixed(3), '-i', 'in.ts', '-t', (c.end - c.start).toFixed(3),
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'copy',
      '-af', 'aresample=async=1', '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', 'out.mp4',
    ]);
    f.off('progress', onProg);
    f.off('log', onLog);
    if (code !== 0) throw new Error('Processing failed. ' + log.split('\n').filter(Boolean).slice(-2).join(' '));

    const out = await f.readFile('out.mp4');
    await f.deleteFile('in.ts');
    await f.deleteFile('out.mp4');

    const name = `${c.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 80)}_${fmt(c.start).replace(/:/g, '.')}-${fmt(c.end).replace(/:/g, '.')}_${variant.height}p.mp4`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([out.buffer], { type: 'video/mp4' }));
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    bar.value = 1;
    status(`Done: ${name} (${mb(out.length)})`);
  } catch (e) {
    showError(e.message || String(e));
    $('progress').hidden = true;
  } finally {
    $('get').disabled = false;
  }
}

// ---------- wiring ----------
$('form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showError('');
  $('clip').hidden = true;
  const btn = ev.submitter || $('form').querySelector('button');
  btn.disabled = true;
  try {
    clip = await loadClip($('link').value);
    showClip(clip);
  } catch (e) {
    showError(e.message || String(e));
  } finally {
    btn.disabled = false;
  }
});
$('get').addEventListener('click', download);

// Allow ?url=… so a link can be shared pre-filled.
const pre = new URLSearchParams(location.search).get('url');
if (pre) { $('link').value = pre; $('form').requestSubmit(); }
