# OpenDeck voice: speech to text (faster-whisper) and text to speech (Kokoro, with Piper for
# languages Kokoro lacks), on the CPU.
# Models are baked into the image, so the running container needs no internet.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HF_HUB_DISABLE_TELEMETRY=1
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl bzip2 \
  && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir faster-whisper==1.2.1 piper-tts==1.8.0 kokoro-onnx==0.6.1 sherpa-onnx==1.13.8

# Speech recognition model (multilingual). "small" balances accuracy and speed on a few CPU cores.
ARG WHISPER_MODEL=small
# "base" is the fast model for live calls (about a second per sentence on a few cores).
RUN python -c "from faster_whisper import WhisperModel; [WhisperModel(m, device='cpu', compute_type='int8', download_root='/models/whisper') for m in ('${WHISPER_MODEL}', 'base')]"

# Parakeet (NVIDIA, int8) for live calls: English and 24 European languages, more accurate than
# Whisper small and about 15x faster on short phrases (its cost follows the length of the audio).
RUN mkdir -p /models/parakeet && cd /models/parakeet \
  && curl -fsSL https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2 \
     | tar xj --strip-components=1 \
  && rm -rf test_wavs \
  && printf '%s  %s\n' \
       1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479 encoder.int8.onnx \
       0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5 decoder.int8.onnx \
       cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98 joiner.int8.onnx \
       d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d tokens.txt | sha256sum -c -

# Kokoro (int8: about 7x faster than the full model on a CPU, nearly the same sound): natural voices for English, Spanish, French, Italian, Portuguese, Hindi, Japanese, Chinese.
RUN mkdir -p /models/kokoro && cd /models/kokoro \
  && curl -fsSL -o kokoro-v1.0.int8.onnx https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx \
  && curl -fsSL -o voices-v1.0.bin https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin \
  && printf '%s  %s\n' 6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb kokoro-v1.0.int8.onnx bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d voices-v1.0.bin | sha256sum -c -
# Piper voices for languages Kokoro does not speak.
RUN mkdir -p /models/piper && cd /models/piper && python -m piper.download_voices \
      ar_JO-kareem-medium nl_NL-mls-medium de_DE-thorsten-medium en_US-lessac-medium

COPY server.py /app/server.py
RUN useradd -r -u 1600 -M speech
USER speech
ENV WHISPER_MODEL=${WHISPER_MODEL} HF_HUB_OFFLINE=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3)"
CMD ["python", "/app/server.py"]
