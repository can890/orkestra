#!/usr/bin/env python3
"""
Sovra "yalnızca benim sesim" konuşmacı doğrulaması (ses parmak izi).

- sherpa-onnx `SpeakerEmbeddingExtractor` + WeSpeaker ResNet34-LM (~25 MB, 16 kHz, ~15 ms/çağrı) kullanır.
- Kullanıcı bir kez ~15 sn konuşarak sesini tanıtır; ses parmak izi
  `<userData>/hey-sovra/voiceprint.json` dosyasına yazılır (yalnız bu Mac'te kalır).
- Uyandırma servisi ve uygulama, duyduğu konuşmanın bu parmak izine ne kadar benzediğini
  (kosinüs benzerliği) ölçer; eşiğin altındaki sesler (TV, başka kişiler) yok sayılır.

Komut satırı (uygulama tarafından çağrılır, yanıtlar tek satır JSON):
  speaker_gate.py status
  speaker_gate.py ensure-model
  speaker_gate.py enroll --seconds 15 [--mic-bin <mic-capture>]
  speaker_gate.py verify --threshold 0.40 < ham_pcm16_16khz_mono
  speaker_gate.py clear
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import select
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

SAMPLE_RATE = 16000
FRAME_SAMPLES = 1600  # 100 ms

MODEL_NAME = "wespeaker_en_voxceleb_resnet34_LM.onnx"
MODEL_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    f"speaker-recongition-models/{MODEL_NAME}"
)
MODEL_SHA256 = "ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b"

VOICEPRINT_VERSION = 2
# Karar için gereken en az sesli konuşma süresi; kısa "Hey Sovra" ~0.5-0.9 sn sürer.
MIN_VOICED_SEC = 0.4
# Tanıtma: en az bu kadar sesli konuşma ve en az bu kadar örnek parçası.
ENROLL_MIN_VOICED_SEC = 6.0
ENROLL_CHUNK_SEC = 2.0
ENROLL_STRIDE_SEC = 1.0
ENROLL_MIN_CHUNKS = 3

# Sıkılık seviyelerinin varsayılan eşikleri (uygulama ayarı bunlardan birini gönderir).
THRESHOLDS = {"loose": 0.30, "normal": 0.37, "strict": 0.44}
DEFAULT_THRESHOLD = THRESHOLDS["normal"]


def _log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stderr.write(f"[sovra-speaker {ts}] {msg}\n")
    sys.stderr.flush()


def user_data_dir() -> Path:
    env_dir = os.environ.get("SOVRA_USER_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / "Library" / "Application Support" / "orkestra"


def speaker_dir() -> Path:
    return user_data_dir() / "hey-sovra"


def model_path() -> Path:
    return speaker_dir() / "speaker-model" / MODEL_NAME


def voiceprint_path() -> Path:
    return speaker_dir() / "voiceprint.json"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def ensure_model(download: bool = True) -> Path | None:
    """Konuşmacı modelini döner; yoksa (izinliyse) GitHub sürümünden indirip SHA-256 ile doğrular."""
    target = model_path()
    if target.is_file():
        return target
    if not download:
        return None
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(f".{os.getpid()}.part")
    try:
        _log(f"Konuşmacı modeli indiriliyor: {MODEL_URL}")
        with urllib.request.urlopen(MODEL_URL, timeout=60) as resp, tmp.open("wb") as out:
            shutil.copyfileobj(resp, out, length=1 << 20)
        digest = _sha256(tmp)
        if digest != MODEL_SHA256:
            raise RuntimeError(f"model özeti tutmadı ({digest[:12]}…)")
        os.replace(tmp, target)
        return target
    except Exception as exc:
        _log(f"Konuşmacı modeli indirilemedi: {exc}")
        tmp.unlink(missing_ok=True)
        return None


def _normalize(vec):  # type: ignore[no-untyped-def]
    import numpy as np

    arr = np.asarray(vec, dtype=np.float32)
    norm = float(np.linalg.norm(arr))
    return arr / norm if norm > 0 else arr


def voiced_samples(samples, np_mod):  # type: ignore[no-untyped-def]
    """Sessiz/gürültü tabanındaki 100 ms kareleri atar; yalnız konuşulan kısmı döner.

    Tek bir anlık yüksek ses (peak) tüm normal konuşma karelerini silmesin diye 90. yüzdelik
    ve gürültü tabanı (15. yüzdelik) birlikte kullanılır.
    """
    n = len(samples) // FRAME_SAMPLES
    if n == 0:
        return samples[:0]
    frames = samples[: n * FRAME_SAMPLES].reshape(n, FRAME_SAMPLES)
    rms = np_mod.sqrt(np_mod.mean(frames * frames, axis=1))
    if float(rms.max()) <= 0:
        return samples[:0]
    noise = float(np_mod.percentile(rms, 15))
    p90 = float(np_mod.percentile(rms, 90))
    thr = max(0.006, min(noise * 2.2, p90 * 0.45), p90 * 0.22)
    keep = rms >= thr
    return frames[keep].reshape(-1)


class SpeakerGate:
    """Ses parmak izini yükler ve konuşmanın kullanıcıya ait olup olmadığını ölçer."""

    def __init__(self, model: Path | None = None) -> None:
        import numpy as np
        import sherpa_onnx

        self.np = np
        model = model or ensure_model(download=False)
        if model is None:
            raise RuntimeError("konuşmacı modeli yok")
        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(model), num_threads=1)
        self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        self._profile_mtime = -1.0
        self.centroid = None
        self.samples = None

    # --- profil -------------------------------------------------------------
    def reload_profile(self) -> bool:
        """Parmak izi dosyası değiştiyse yeniden yükler; profil varsa True döner."""
        path = voiceprint_path()
        try:
            mtime = path.stat().st_mtime
        except OSError:
            self.centroid = None
            self.samples = None
            self._profile_mtime = -1.0
            return False
        if mtime == self._profile_mtime:
            return self.centroid is not None
        self._profile_mtime = mtime
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if data.get("model") != MODEL_NAME:
                _log(f"Ses parmak izi eski modelle alınmış ({data.get('model')}); yeniden tanıtma gerekli")
                self.centroid = None
                self.samples = None
                return False
            embeddings = [_normalize(e) for e in data.get("embeddings", [])]
            if not embeddings:
                raise ValueError("boş profil")
            self.samples = self.np.stack(embeddings)
            self.centroid = _normalize(data.get("centroid") or self.samples.mean(axis=0))
            return True
        except Exception as exc:
            _log(f"Ses parmak izi okunamadı: {exc}")
            self.centroid = None
            self.samples = None
            return False

    @property
    def enrolled(self) -> bool:
        return self.centroid is not None

    # --- ölçüm --------------------------------------------------------------
    def embed(self, samples) -> object:  # type: ignore[no-untyped-def]
        stream = self.extractor.create_stream()
        stream.accept_waveform(SAMPLE_RATE, samples.tolist())
        stream.input_finished()
        return _normalize(self.extractor.compute(stream))

    def score_samples(self, samples) -> float | None:  # type: ignore[no-untyped-def]
        """Float32 [-1,1] 16 kHz mono ses için benzerlik puanı; karar verilemiyorsa None."""
        if self.centroid is None or self.samples is None:
            return None
        voiced = voiced_samples(samples, self.np)
        if len(voiced) < int(MIN_VOICED_SEC * SAMPLE_RATE):
            return None
        emb = self.embed(voiced)
        by_centroid = float(emb @ self.centroid)
        return round(by_centroid, 3)

    def score_pcm16(self, pcm: bytes) -> float | None:
        samples = self.np.frombuffer(pcm, dtype=self.np.int16).astype(self.np.float32) / 32768.0
        return self.score_samples(samples)

    def score_frames(self, frames: list[bytes]) -> float | None:
        return self.score_pcm16(b"".join(frames))


def build_voiceprint(samples, extractor_gate: SpeakerGate) -> dict:  # type: ignore[no-untyped-def]
    """Tanıtma kaydından ses parmak izi üretir; yetersizse ValueError fırlatır."""
    np = extractor_gate.np
    voiced = voiced_samples(samples, np)
    voiced_sec = len(voiced) / SAMPLE_RATE
    if voiced_sec < ENROLL_MIN_VOICED_SEC:
        raise ValueError(
            f"Yeterince konuşma duyulmadı ({voiced_sec:.1f} sn). Biraz daha uzun ve net konuşup tekrar dene."
        )
    chunk = int(ENROLL_CHUNK_SEC * SAMPLE_RATE)
    stride = int(ENROLL_STRIDE_SEC * SAMPLE_RATE)
    embeddings = []
    for start in range(0, len(voiced) - chunk + 1, stride):
        embeddings.append(extractor_gate.embed(voiced[start : start + chunk]))
    if len(embeddings) < ENROLL_MIN_CHUNKS:
        raise ValueError("Kayıt çok kısa kaldı; tekrar dene.")
    stack = np.stack(embeddings)
    centroid = _normalize(stack.mean(axis=0))
    consistency = float((stack @ centroid).mean())
    if consistency < 0.55:
        raise ValueError(
            "Kayıtta birden fazla ses var gibi (TV ya da başka biri konuşuyor olabilir). "
            "Sessiz bir ortamda tekrar dene."
        )
    return {
        "version": VOICEPRINT_VERSION,
        "model": MODEL_NAME,
        "createdAt": int(time.time() * 1000),
        "voicedSeconds": round(voiced_sec, 1),
        "consistency": round(consistency, 3),
        "embeddings": [[round(float(x), 6) for x in e] for e in embeddings],
        "centroid": [round(float(x), 6) for x in centroid],
    }


def save_voiceprint(profile: dict) -> None:
    path = voiceprint_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(profile), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def _record_from_mic(mic_bin: str, seconds: float) -> bytes:
    """mic-capture (16 kHz mono Int16) ile belirtilen süre kadar kayıt alır."""
    proc = subprocess.Popen([mic_bin], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
    want = int(seconds * SAMPLE_RATE) * 2
    buf = bytearray()
    deadline = time.monotonic() + seconds + 6.0  # mikrofon açılış payı
    try:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        while len(buf) < want and time.monotonic() < deadline:
            readable, _, _ = select.select([fd], [], [], 0.5)
            if not readable:
                continue
            chunk = os.read(fd, min(65536, want - len(buf)))
            if not chunk:
                break
            buf.extend(chunk)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2)
        except Exception:
            proc.kill()
    return bytes(buf)


def _default_mic_bin() -> str | None:
    candidate = speaker_dir() / "mic-capture"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def _emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _profile_summary() -> dict:
    path = voiceprint_path()
    if not path.is_file():
        return {"enrolled": False}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("model") != MODEL_NAME:
            return {"enrolled": False}
        return {
            "enrolled": bool(data.get("embeddings")),
            "createdAt": data.get("createdAt"),
            "samples": len(data.get("embeddings", [])),
        }
    except Exception:
        return {"enrolled": False}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="speaker_gate")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    sub.add_parser("ensure-model")
    sub.add_parser("clear")
    p_enroll = sub.add_parser("enroll")
    p_enroll.add_argument("--seconds", type=float, default=15.0)
    p_enroll.add_argument("--mic-bin", default="")
    p_enroll.add_argument("--wav", default="", help="mikrofon yerine 16 kHz mono WAV dosyası")
    p_verify = sub.add_parser("verify")
    p_verify.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    args = parser.parse_args(argv)

    if args.cmd == "status":
        _emit({"ok": True, "modelReady": model_path().is_file(), **_profile_summary()})
        return 0

    if args.cmd == "clear":
        voiceprint_path().unlink(missing_ok=True)
        _emit({"ok": True, "enrolled": False})
        return 0

    if args.cmd == "ensure-model":
        ok = ensure_model(download=True) is not None
        _emit({"ok": ok, **({} if ok else {"error": "Konuşmacı modeli indirilemedi."})})
        return 0 if ok else 1

    if args.cmd == "enroll":
        model = ensure_model(download=True)
        if model is None:
            _emit({"ok": False, "error": "Konuşmacı modeli indirilemedi; internet bağlantısını kontrol et."})
            return 1
        gate = SpeakerGate(model)
        import numpy as np

        if args.wav:
            import wave

            with wave.open(args.wav) as w:
                if w.getframerate() != SAMPLE_RATE or w.getnchannels() != 1:
                    _emit({"ok": False, "error": "WAV 16 kHz mono olmalı."})
                    return 1
                pcm = w.readframes(w.getnframes())
        else:
            mic_bin = args.mic_bin or _default_mic_bin()
            if not mic_bin:
                _emit({"ok": False, "error": "Mikrofon yakalayıcısı bulunamadı; Hey Sovra servisini bir kez aç."})
                return 1
            pcm = _record_from_mic(mic_bin, max(5.0, min(60.0, args.seconds)))
        samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        try:
            profile = build_voiceprint(samples, gate)
        except ValueError as exc:
            _emit({"ok": False, "error": str(exc)})
            return 1
        save_voiceprint(profile)
        _emit(
            {
                "ok": True,
                "enrolled": True,
                "samples": len(profile["embeddings"]),
                "voicedSeconds": profile["voicedSeconds"],
                "consistency": profile["consistency"],
            }
        )
        return 0

    if args.cmd == "verify":
        try:
            gate = SpeakerGate()
        except Exception as exc:
            _emit({"ok": False, "error": str(exc)})
            return 1
        if not gate.reload_profile():
            _emit({"ok": False, "error": "Ses parmak izi yok."})
            return 1
        pcm = sys.stdin.buffer.read()
        score = gate.score_pcm16(pcm)
        verified = score is not None and score >= args.threshold
        _emit(
            {
                "ok": True,
                "verified": verified,
                "score": score,
                "threshold": args.threshold,
                **({} if score is not None else {"reason": "too-short"}),
            }
        )
        return 0

    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
