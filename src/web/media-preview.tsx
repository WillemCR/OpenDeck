import { useEffect, useRef, useState } from 'react';

/**
 * Timeline previews made in the browser: the loudness of a file over time (waveforms) and small
 * frames from a video (filmstrips). Both are cached per file, so zooming and scrolling are free.
 */

const PEAKS_PER_SECOND = 50;
/** Larger files are not decoded for a waveform: it would take seconds and a lot of memory. */
export const MAX_WAVEFORM_BYTES = 250 * 1024 * 1024;

export interface Peaks {
  /** Loudest sample in each 1/PEAKS_PER_SECOND of a second, 0..1. */
  data: Float32Array;
  duration: number;
}

const peakCache = new Map<string, Promise<Peaks | null>>();

/** Decodes a file's sound once (at a low sample rate, which is plenty for a picture) and keeps its peaks. */
export function loadPeaks(url: string): Promise<Peaks | null> {
  let pending = peakCache.get(url);
  if (!pending) {
    pending = (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) return null;
        const bytes = await response.arrayBuffer();
        const Offline = window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
        if (!Offline) return null;
        const audio = await new Offline(1, 1, 8000).decodeAudioData(bytes);
        const step = Math.max(1, Math.floor(audio.sampleRate / PEAKS_PER_SECOND));
        const count = Math.ceil(audio.length / step);
        const data = new Float32Array(count);
        for (let c = 0; c < audio.numberOfChannels; c++) {
          const samples = audio.getChannelData(c);
          for (let i = 0; i < count; i++) {
            let max = data[i];
            const end = Math.min(samples.length, (i + 1) * step);
            for (let j = i * step; j < end; j++) {
              const v = samples[j] < 0 ? -samples[j] : samples[j];
              if (v > max) max = v;
            }
            data[i] = max;
          }
        }
        // Scale so quiet recordings still show their shape.
        let loudest = 0;
        for (const v of data) if (v > loudest) loudest = v;
        if (loudest > 0 && loudest < 0.5) for (let i = 0; i < data.length; i++) data[i] = data[i] / loudest / 2;
        return { data, duration: audio.duration };
      } catch {
        return null; // no sound track, or a format the browser cannot decode
      }
    })();
    peakCache.set(url, pending);
  }
  return pending;
}

export function usePeaks(url: string | null): Peaks | null {
  const [peaks, setPeaks] = useState<Peaks | null>(null);
  useEffect(() => {
    setPeaks(null);
    if (!url) return;
    let live = true;
    void loadPeaks(url).then((p) => live && setPeaks(p));
    return () => {
      live = false;
    };
  }, [url]);
  return peaks;
}

/**
 * Draws part of a file's waveform: `from` to `to` seconds into the file across `width` pixels.
 * `gain` scales it (the clip's volume), `fadeIn`/`fadeOut` (seconds) shape the ends.
 */
export function Waveform(props: { url: string | null; from: number; to: number; width: number; height: number; gain?: number; fadeIn?: number; fadeOut?: number; className?: string }) {
  const { url, from, to, width, height, gain = 1, fadeIn = 0, fadeOut = 0, className } = props;
  const peaks = usePeaks(url);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!el || !peaks || width < 2) return;
    const ratio = window.devicePixelRatio || 1;
    const w = Math.min(Math.round(width), 8000);
    el.width = Math.round(w * ratio);
    el.height = Math.round(height * ratio);
    const ctx = el.getContext('2d');
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, w, height);
    ctx.fillStyle = getComputedStyle(el).color;
    const span = Math.max(0.001, to - from);
    const mid = height / 2;
    for (let x = 0; x < w; x++) {
      const t0 = from + (x / w) * span;
      const t1 = from + ((x + 1) / w) * span;
      let max = 0;
      const a = Math.floor(t0 * PEAKS_PER_SECOND);
      const b = Math.max(a + 1, Math.ceil(t1 * PEAKS_PER_SECOND));
      for (let i = a; i < b && i < peaks.data.length; i++) if (i >= 0 && peaks.data[i] > max) max = peaks.data[i];
      const local = t0 - from;
      let g = gain;
      if (fadeIn > 0 && local < fadeIn) g *= local / fadeIn;
      if (fadeOut > 0 && local > span - fadeOut) g *= Math.max(0, (span - local) / fadeOut);
      const h = Math.max(0.5, Math.min(1, max * g) * (height - 2));
      ctx.fillRect(x, mid - h / 2, 1, h);
    }
  }, [peaks, from, to, width, height, gain, fadeIn, fadeOut]);
  if (!url) return null;
  return <canvas ref={canvas} className={className} style={{ width: Math.min(Math.round(width), 8000), height }} aria-hidden />;
}

// ---------- filmstrip frames ----------

const frameCache = new Map<string, string>();
const frameWaiters = new Map<string, Array<(src: string | null) => void>>();
const queue: Array<{ url: string; time: number; height: number }> = [];
let working = false;

/** Grabs frames one at a time with a hidden video element, nearest first in the queue. */
async function pump() {
  if (working) return;
  working = true;
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;
  let loaded = '';
  try {
    while (queue.length) {
      const job = queue.shift()!;
      const key = frameKey(job.url, job.time, job.height);
      if (frameCache.has(key)) continue;
      let src: string | null = null;
      try {
        if (loaded !== job.url) {
          video.src = job.url;
          loaded = job.url;
          await once(video, 'loadedmetadata', 8000);
        }
        video.currentTime = Math.min(Math.max(0, job.time), Math.max(0, (video.duration || job.time) - 0.05));
        await once(video, 'seeked', 5000);
        const h = job.height * 2;
        const w = Math.max(1, Math.round((video.videoWidth / Math.max(1, video.videoHeight)) * h));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d')!.drawImage(video, 0, 0, w, h);
        src = canvas.toDataURL('image/jpeg', 0.7);
        frameCache.set(key, src);
      } catch {
        loaded = ''; // try the file afresh next time
      }
      for (const done of frameWaiters.get(key) ?? []) done(src);
      frameWaiters.delete(key);
    }
  } finally {
    video.removeAttribute('src');
    video.load();
    working = false;
  }
}

const once = (el: HTMLMediaElement, event: string, ms: number) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => (el.removeEventListener(event, ok), reject(new Error('timeout'))), ms);
    const ok = () => (clearTimeout(t), resolve());
    el.addEventListener(event, ok, { once: true });
  });

const frameKey = (url: string, time: number, height: number) => `${url}@${time.toFixed(2)}@${height}`;

function frameAt(url: string, time: number, height: number): Promise<string | null> {
  const key = frameKey(url, time, height);
  const hit = frameCache.get(key);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const waiting = frameWaiters.get(key);
    if (waiting) waiting.push(resolve);
    else {
      frameWaiters.set(key, [resolve]);
      queue.push({ url, time, height });
      void pump();
    }
  });
}

/**
 * Frames from `from` to `to` seconds of a video, tiled across `width` pixels. Frame times are
 * rounded so zooming reuses what is already grabbed.
 */
export function Filmstrip(props: { url: string; from: number; to: number; width: number; height: number; aspect: number }) {
  const { url, from, to, width, height, aspect } = props;
  const tileW = Math.max(24, Math.round(height * aspect));
  const count = Math.max(1, Math.min(60, Math.ceil(width / tileW)));
  const span = Math.max(0.05, to - from);
  const grain = span / count > 2 ? 1 : 0.25;
  const times = Array.from({ length: count }, (_, i) => Math.round((from + ((i + 0.5) / count) * span) / grain) * grain);
  const [frames, setFrames] = useState<Record<string, string | null>>({});
  const wanted = times.join(',');
  useEffect(() => {
    let live = true;
    for (const t of times) {
      void frameAt(url, t, height).then((src) => live && setFrames((f) => (f[`${t}`] === src ? f : { ...f, [`${t}`]: src })));
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, wanted, height]);
  return (
    <span className="sb-film" aria-hidden>
      {times.map((t, i) => {
        const src = frames[`${t}`];
        return src ? <img key={i} src={src} alt="" style={{ width: tileW, height }} /> : <i key={i} style={{ width: tileW, height }} />;
      })}
    </span>
  );
}
