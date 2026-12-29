"""OpenDeck voice service.
GET  /voices               -> the voices an agent can speak with
POST /stt  (audio bytes)   -> {"text", "language", "duration"}
POST /tts  {"text", "language", "voice"} -> an Ogg/Opus voice note
Listens on 8080."""
import io, json, os, subprocess, threading, wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort

# ONNX Runtime starts one thread per core it can see, not per core the container may use. In a
# CPU-limited container that oversubscribes the CPU many times over and makes speech crawl, so
# every session gets exactly the threads the container has.
THREADS = int(os.environ.get("THREADS", "2"))
_Session = ort.InferenceSession


class _SizedSession(_Session):
    def __init__(self, path_or_bytes, sess_options=None, *args, **kwargs):
        if sess_options is None:
            sess_options = ort.SessionOptions()
        sess_options.intra_op_num_threads = THREADS
        sess_options.inter_op_num_threads = 1
        super().__init__(path_or_bytes, sess_options, *args, **kwargs)


ort.InferenceSession = _SizedSession
from faster_whisper import WhisperModel
from kokoro_onnx import Kokoro
from piper import PiperVoice
import sherpa_onnx

MAX_AUDIO = 25 * 1024 * 1024
MAX_TEXT = 4000

# Voices people choose from. Each speaks its own language; a reply in another language uses that
# language's default voice below.
VOICES = [
    {"id": "af_heart", "name": "Heart", "description": "Warm, American English", "gender": "female", "language": "en"},
    {"id": "af_bella", "name": "Bella", "description": "Bright, American English", "gender": "female", "language": "en"},
    {"id": "af_nicole", "name": "Nicole", "description": "Soft and close, American English", "gender": "female", "language": "en"},
    {"id": "am_michael", "name": "Michael", "description": "Calm, American English", "gender": "male", "language": "en"},
    {"id": "am_fenrir", "name": "Fenrir", "description": "Deep, American English", "gender": "male", "language": "en"},
    {"id": "am_puck", "name": "Puck", "description": "Upbeat, American English", "gender": "male", "language": "en"},
    {"id": "bf_emma", "name": "Emma", "description": "Clear, British English", "gender": "female", "language": "en"},
    {"id": "bm_george", "name": "George", "description": "Mature, British English", "gender": "male", "language": "en"},
    {"id": "bm_fable", "name": "Fable", "description": "Storyteller, British English", "gender": "male", "language": "en"},
]
KOKORO_LANG = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "i": "it", "p": "pt-br", "h": "hi", "j": "ja", "z": "cmn"}
# The voice used for a language when the chosen voice does not speak it.
DEFAULT_FOR = {
    "en": "af_heart", "es": "ef_dora", "fr": "ff_siwis", "it": "if_sara", "pt": "pf_dora", "hi": "hf_alpha", "ja": "jf_alpha", "zh": "zf_xiaobei",
    "ar": "piper:ar_JO-kareem-medium", "nl": "piper:nl_NL-mls-medium", "de": "piper:de_DE-thorsten-medium",
}
SAMPLES = {
    "en": "Hi! I'm your agent. I finished the report and sent it to your inbox. Anything else you'd like me to look at today?",
}

_lock = threading.Lock()
_whisper = {}
_kokoro = None
_piper = {}


def whisper(name=None):
    """The model for voice notes ("small"), or "base" for live calls where speed matters more."""
    name = name if name in ("base", "small") else os.environ.get("WHISPER_MODEL", "small")
    with _lock:
        if name not in _whisper:
            _whisper[name] = WhisperModel(name, device="cpu", compute_type="int8", download_root="/models/whisper",
                                          local_files_only=True, cpu_threads=THREADS)
        return _whisper[name]


# Languages Parakeet v3 understands; others (Arabic...) use Whisper.
PARAKEET_LANGS = {"bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk"}
_parakeet = None


def parakeet():
    global _parakeet
    with _lock:
        if _parakeet is None:
            d = "/models/parakeet"
            _parakeet = sherpa_onnx.OfflineRecognizer.from_transducer(
                encoder=f"{d}/encoder.int8.onnx", decoder=f"{d}/decoder.int8.onnx", joiner=f"{d}/joiner.int8.onnx",
                tokens=f"{d}/tokens.txt", num_threads=THREADS, model_type="nemo_transducer")
        return _parakeet


def kokoro():
    global _kokoro
    with _lock:
        if _kokoro is None:
            _kokoro = Kokoro("/models/kokoro/kokoro-v1.0.int8.onnx", "/models/kokoro/voices-v1.0.bin")
        return _kokoro


def piper(name):
    with _lock:
        if name not in _piper:
            _piper[name] = PiperVoice.load(f"/models/piper/{name}.onnx")
        return _piper[name]


def voice_language(voice_id):
    if voice_id.startswith("piper:"):
        return voice_id.split(":")[1][:2]
    return {"a": "en", "b": "en", "e": "es", "f": "fr", "i": "it", "p": "pt", "h": "hi", "j": "ja", "z": "zh"}.get(voice_id[:1], "en")


def pick(voice_id, language):
    """The chosen voice when it speaks the reply's language, otherwise that language's default."""
    language = (language or "en")[:2]
    if voice_id and voice_language(voice_id) == language:
        return voice_id
    return DEFAULT_FOR.get(language, voice_id or DEFAULT_FOR["en"])


def transcribe(audio: bytes, model=None, language=None):
    # ffmpeg decodes any voice note (Opus, AAC, MP3...) to the 16 kHz mono samples Whisper reads.
    pcm = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
                         input=audio, capture_output=True, check=True, timeout=120).stdout
    samples = np.frombuffer(pcm, dtype=np.float32)
    if not samples.size:
        return {"text": "", "language": "en", "duration": 0}
    # Live calls ("live"): Parakeet when it speaks the call's language, else accurate Whisper small.
    if model == "live":
        if language in PARAKEET_LANGS:
            stream = parakeet().create_stream()
            stream.accept_waveform(16000, samples)
            parakeet().decode_stream(stream)
            return {"text": stream.result.text.strip(), "language": language, "duration": round(samples.size / 16000, 1)}
        model = "small"
    segments, info = whisper(model).transcribe(samples, vad_filter=True, beam_size=1, language=language or None)
    text = " ".join(s.text.strip() for s in segments).strip()
    return {"text": text, "language": info.language, "duration": round(info.duration, 1)}


def wav_bytes(samples, rate):
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


def speak(text: str, language: str, voice_id: str, fmt: str = "ogg") -> bytes:
    chosen = pick(voice_id, language)
    if chosen.startswith("piper:"):
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            piper(chosen.split(":")[1]).synthesize_wav(text, w)
        wav = buf.getvalue()
    else:
        samples, rate = kokoro().create(text, voice=chosen, speed=1.0, lang=KOKORO_LANG.get(chosen[:1], "en-us"))
        wav = wav_bytes(samples, rate)
    # WhatsApp and Telegram play Ogg/Opus mono as a voice note; browsers preview MP3 everywhere.
    # Live calls take raw 24 kHz 16-bit mono, ready to stream into the call's microphone.
    codec = {
        "mp3": ["-ar", "48000", "-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3"],
        "pcm": ["-ar", "24000", "-f", "s16le"],
    }.get(fmt, ["-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg"])
    out = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", *codec, "pipe:1"],
                         input=wav, capture_output=True, check=True, timeout=120)
    return out.stdout


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"ok": True})
        if self.path == "/voices":
            return self.reply(200, {"voices": VOICES, "languages": sorted(DEFAULT_FOR)})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        size = int(self.headers.get("Content-Length") or 0)
        if size <= 0 or size > MAX_AUDIO:
            return self.reply(413, {"error": "empty or too large"})
        body = self.rfile.read(size)
        try:
            if self.path.startswith("/stt"):
                from urllib.parse import parse_qs, urlparse
                q = parse_qs(urlparse(self.path).query)
                return self.reply(200, transcribe(body, (q.get("model") or [None])[0], (q.get("language") or [None])[0]))
            if self.path == "/tts":
                req = json.loads(body)
                text = str(req.get("text", "")).strip()[:MAX_TEXT]
                voice_id = str(req.get("voice") or "")
                if req.get("sample"):
                    text = SAMPLES["en"]
                if not text:
                    return self.reply(400, {"error": "no text"})
                fmt = req.get("format") if req.get("format") in ("mp3", "pcm") else "ogg"
                audio = speak(text, str(req.get("language") or voice_language(voice_id or "af_heart")), voice_id, fmt)
                return self.reply(200, audio, {"mp3": "audio/mpeg", "pcm": "application/octet-stream"}.get(fmt, "audio/ogg"))
            self.reply(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001 - the caller gets the reason
            self.reply(500, {"error": str(e)[:500]})


def warm():
    """Loads the models up front, so the first voice note or call does not wait for them."""
    for load in (parakeet, kokoro, whisper):
        try:
            load()
        except Exception as e:  # noqa: BLE001 - a model that fails to load reports on use
            print("warm-up failed:", e, flush=True)


if __name__ == "__main__":
    threading.Thread(target=warm, daemon=True).start()

    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
