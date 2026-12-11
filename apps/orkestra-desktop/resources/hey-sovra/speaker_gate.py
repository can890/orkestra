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
  speaker_gate.py serve
  speaker_gate.py clear
"""

from __future__ import annotations

import argparse
import base64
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
        if self.centroid is None:
            return None
        voiced = voiced_samples(samples, self.np)
        if len(voiced) < int(MIN_VOICED_SEC * SAMPLE_RATE):
            return None
        emb = self.embed(voiced)
        by_centroid = float(emb @ self.centroid)
        score = by_centroid
        if self.samples is not None and len(self.samples) > 0:
            sample_sims = self.np.atleast_1d(self.samples @ emb)
            if sample_sims.size > 0:
                top_k = min(3, int(sample_sims.size))
                top_k_mean = float(self.np.sort(sample_sims)[-top_k:].mean())
                score = 0.70 * by_centroid + 0.30 * top_k_mean
        return round(score, 3)

    def score_pcm16(self, pcm: bytes) -> float | None:
        samples = self.np.frombuffer(pcm, dtype=self.np.int16).astype(self.np.float32) / 32768.0
        return self.score_samples(samples)

    def verify_pcm16(self, pcm: bytes, threshold: float) -> tuple[bool, float | None]:
        """PCM16 sesi doğrular; >= 1.6 sn kliplerde hem tüm klibi hem pencereleri kontrol eder."""
        samples = self.np.frombuffer(pcm, dtype=self.np.int16).astype(self.np.float32) / 32768.0
        whole_score = self.score_samples(samples)
        if whole_score is None:
            return False, None

        dur_sec = len(samples) / SAMPLE_RATE
        if dur_sec < 1.6:
            return whole_score >= threshold, whole_score

        # Hızlı doğrulama (<30 ms) için en fazla ~4 pencere (baş, orta, kuyruk) değerlendir.
        win_sec = 1.0
        stride_sec = max(0.8, (dur_sec - win_sec) / 3.0)
        segments = self.score_segments(samples, win_sec=win_sec, stride_sec=stride_sec)
        scored_windows = [sc for _, _, sc in segments if sc is not None]
        if not scored_windows:
            return whole_score >= threshold, whole_score

        owner_wins = sum(1 for sc in scored_windows if sc >= threshold)
        foreign_wins = len(scored_windows) - owner_wins
        tail_score = scored_windows[-1]

        if owner_wins == 0:
            return False, round(min(whole_score, max(scored_windows)), 3)
        if foreign_wins > owner_wins:
            median_win = float(self.np.median(scored_windows))
            return False, round(min(whole_score, median_win), 3)
        if tail_score < threshold:
            return False, round(min(whole_score, tail_score), 3)
        return whole_score >= threshold, whole_score

    def score_frames(self, frames: list[bytes]) -> float | None:
        return self.score_pcm16(b"".join(frames))

    def score_trailing(self, frames: list[bytes], window_frames: int = 10) -> float | None:
        """Yalnızca son `window_frames` karelik kuyruk penceresini puanlar."""
        if not frames or window_frames <= 0:
            return None
        return self.score_frames(frames[-window_frames:])

    def score_segments(
        self,
        samples,  # type: ignore[no-untyped-def]
        win_sec: float = 1.0,
        stride_sec: float = 0.4,
    ) -> list[tuple[float, float, float | None]]:
        """Klibi örtüşen pencerelere böler ve her pencereyi bağımsız sesli-kare süzgeciyle puanlar."""
        total = len(samples)
        if total == 0:
            return []
        win_samples = max(FRAME_SAMPLES, int(round(win_sec * SAMPLE_RATE)))
        stride_samples = max(FRAME_SAMPLES, int(round(stride_sec * SAMPLE_RATE)))
        min_samples = int(MIN_VOICED_SEC * SAMPLE_RATE)

        if total <= win_samples:
            return [(0.0, round(total / SAMPLE_RATE, 3), self.score_samples(samples))]

        results: list[tuple[float, float, float | None]] = []
        last_start = -1
        start = 0
        while start < total:
            end = min(total, start + win_samples)
            if (end - start) < min_samples:
                break
            score = self.score_samples(samples[start:end])
            results.append((round(start / SAMPLE_RATE, 3), round(end / SAMPLE_RATE, 3), score))
            last_start = start
            if end >= total:
                break
            start += stride_samples

        # Kuyruktaki son tam pencere kapsanmadıysa son `win_samples` aralığını ayrıca ölç.
        if results and results[-1][1] < round(total / SAMPLE_RATE, 3):
            tail_start = max(0, total - win_samples)
            if tail_start != last_start:
                score = self.score_samples(samples[tail_start:total])
                results.append(
                    (round(tail_start / SAMPLE_RATE, 3), round(total / SAMPLE_RATE, 3), score)
                )

        return results

    def filter_owner_frames(
        self,
        frames: list[bytes],
        threshold: float,
        frame_ms: int = 100,
        win_sec: float = 0.85,
        stride_sec: float = 0.3,
    ) -> tuple[list[bytes], bool, float | None]:
        """Klipteki yalnız kayıtlı kullanıcıya ait kareleri ayıklar; TV/yabancı kuyrukları keser.

        Dönüş: (ayıklanan_kareler, kullanıcı_var_mı, en_iyi_benzerlik_puanı)
        """
        if not frames:
            return [], False, None
        if self.centroid is None:
            return list(frames), False, None

        frame_sec = max(0.01, frame_ms / 1000.0)
        total_sec = len(frames) * frame_sec
        if total_sec < 1.4:
            score = self.score_frames(frames)
            if score is not None and score >= threshold:
                return list(frames), True, score
            if score is None:
                return list(frames), False, None
            return [], False, score

        pcm = b"".join(frames)
        samples = self.np.frombuffer(pcm, dtype=self.np.int16).astype(self.np.float32) / 32768.0
        segments = self.score_segments(samples, win_sec=win_sec, stride_sec=stride_sec)
        scored = [(s, e, sc) for s, e, sc in segments if sc is not None]
        owner_windows = [(s, e, sc) for s, e, sc in scored if sc >= threshold]
        foreign_windows = [(s, e, sc) for s, e, sc in scored if sc < threshold]
        best_score = max((sc for _, _, sc in scored), default=None)

        if not owner_windows:
            whole_score = self.score_samples(samples)
            if whole_score is not None and whole_score >= threshold:
                return list(frames), True, whole_score
            if whole_score is not None and (best_score is None or whole_score > best_score):
                best_score = whole_score
            return [], False, best_score

        n_frames = len(frames)
        owner_cnt = [0] * n_frames
        foreign_cnt = [0] * n_frames
        strong_foreign_cnt = [0] * n_frames
        strong_foreign_cutoff = threshold - 0.05

        for idx in range(n_frames):
            tm = (idx + 0.5) * frame_sec
            for s, e, _ in owner_windows:
                if s <= tm <= e:
                    owner_cnt[idx] += 1
            for s, e, sc in foreign_windows:
                if s <= tm <= e:
                    foreign_cnt[idx] += 1
                    if sc < strong_foreign_cutoff:
                        strong_foreign_cnt[idx] += 1

        keep = [owner_cnt[i] > 0 and foreign_cnt[i] <= owner_cnt[i] for i in range(n_frames)]

        # İki kullanıcı bölgesi arasındaki kısa (<0.8 sn) duraksamaları köprüle;
        # ancak aralıkta yabancı pencere baskınsa asla köprüleme yapma.
        max_gap_frames = max(1, int(round(0.8 / frame_sec)))
        kept_indices = [i for i, flag in enumerate(keep) if flag]
        for prev_i, next_i in zip(kept_indices, kept_indices[1:]):
            gap = next_i - prev_i - 1
            if 0 < gap < max_gap_frames:
                if not any(
                    foreign_cnt[j] > owner_cnt[j] for j in range(prev_i + 1, next_i)
                ):
                    for j in range(prev_i + 1, next_i):
                        keep[j] = True

        # Baş ve sondaki yabancı/TV pencerelerinin baskın olduğu sınır karelerini kırp.
        min_keep_strict = min(n_frames, max(1, int(round(MIN_VOICED_SEC / frame_sec))))
        min_keep_tied = min(n_frames, max(min_keep_strict, int(round(0.8 / frame_sec))))
        kept_count = sum(keep)

        def _should_trim_edge(idx: int) -> bool:
            if (
                (foreign_cnt[idx] > owner_cnt[idx] or strong_foreign_cnt[idx] > owner_cnt[idx])
                and kept_count > min_keep_strict
            ):
                return True
            if (
                strong_foreign_cnt[idx] > 0
                and strong_foreign_cnt[idx] >= owner_cnt[idx]
                and kept_count > min_keep_tied
            ):
                return True
            return False

        start_idx = 0
        while start_idx < n_frames and not keep[start_idx]:
            start_idx += 1
        while start_idx < n_frames and keep[start_idx] and _should_trim_edge(start_idx):
            keep[start_idx] = False
            kept_count -= 1
            start_idx += 1

        end_idx = n_frames - 1
        while end_idx >= 0 and not keep[end_idx]:
            end_idx -= 1
        while end_idx >= 0 and keep[end_idx] and _should_trim_edge(end_idx):
            keep[end_idx] = False
            kept_count -= 1
            end_idx -= 1

        filtered = [frames[i] for i in range(n_frames) if keep[i]]
        best_owner_score = max(sc for _, _, sc in owner_windows)
        if not filtered:
            top_s, top_e, _ = max(owner_windows, key=lambda item: item[2])
            s_i = max(0, int(top_s / frame_sec))
            e_i = min(n_frames, max(s_i + 1, int(math.ceil(top_e / frame_sec))))
            filtered = list(frames[s_i:e_i])
        return filtered, True, best_owner_score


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


def serve_loop(gate: SpeakerGate, stdin=None, stdout=None) -> int:  # type: ignore[no-untyped-def]
    """Satır tabanlı JSON (NDJSON) kalıcı doğrulama işçisi döngüsü."""
    in_stream = sys.stdin if stdin is None else stdin
    out_stream = sys.stdout if stdout is None else stdout

    def emit(obj: dict) -> None:
        out_stream.write(json.dumps(obj, ensure_ascii=False) + "\n")
        out_stream.flush()

    while True:
        raw_line = in_stream.readline()
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            emit({"ok": False, "error": "Geçersiz JSON isteği."})
            continue
        if not isinstance(req, dict):
            emit({"ok": False, "error": "Geçersiz istek biçimi."})
            continue

        cmd = req.get("cmd")
        if cmd == "ping":
            emit({"ok": True})
            continue

        if cmd == "verify":
            raw_thr = req.get("threshold", DEFAULT_THRESHOLD)
            try:
                threshold = float(raw_thr)
                if not math.isfinite(threshold):
                    threshold = DEFAULT_THRESHOLD
            except Exception:
                threshold = DEFAULT_THRESHOLD

            if not gate.reload_profile():
                emit({"ok": False, "error": "Ses parmak izi yok."})
                continue

            b64 = req.get("pcm16Base64")
            if not isinstance(b64, str):
                emit({"ok": False, "error": "Geçersiz ses verisi."})
                continue
            try:
                pcm = base64.b64decode(b64)
            except Exception:
                emit({"ok": False, "error": "Ses verisi çözülemedi."})
                continue

            try:
                if hasattr(gate, "verify_pcm16"):
                    verified, score = gate.verify_pcm16(pcm, threshold)
                else:
                    score = gate.score_pcm16(pcm)
                    verified = score is not None and score >= threshold
            except Exception as exc:
                emit({"ok": False, "error": str(exc)})
                continue

            emit(
                {
                    "ok": True,
                    "verified": verified,
                    "score": score,
                    "threshold": threshold,
                    **({} if score is not None else {"reason": "too-short"}),
                }
            )
            continue

        emit({"ok": False, "error": f"Bilinmeyen komut: {cmd}"})

    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="speaker_gate")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    sub.add_parser("ensure-model")
    sub.add_parser("clear")
    sub.add_parser("serve")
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
        verified, score = gate.verify_pcm16(pcm, args.threshold)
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

    if args.cmd == "serve":
        try:
            gate = SpeakerGate()
        except Exception as exc:
            _emit({"ok": False, "error": str(exc)})
            return 1
        return serve_loop(gate)

    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
