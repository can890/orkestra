#!/usr/bin/env python3
"""
Sovra "Hey Sovra" macOS arka plan uyandırma servisi.

- Uygulama kapalıyken bile LaunchAgent üzerinden düşük CPU (<%1 sessizlikte) ile dinler.
- Önce derlenmiş Apple AVFoundation `mic-capture` ikilisini, olmazsa ffmpeg avfoundation yedeğini kullanır.
- RMS tabanlı hafif VAD ile yalnızca konuşma anında Sherpa-ONNX (mihuai/turkish-stt-66m-v2) çalıştırır.
- "Hey Sovra" fonetik eşleşince önce çalışan Sovra köprüsüne POST atar, kapalıysa derin bağlantı / Sovra.app ile açar.
"""

from __future__ import annotations

import collections
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SAMPLE_RATE = 16000
FRAME_MS = 100
FRAME_SAMPLES = int(SAMPLE_RATE * FRAME_MS / 1000)
FRAME_BYTES = FRAME_SAMPLES * 2  # Int16 mono

VAD_RMS_THRESHOLD = float(os.environ.get("SOVRA_WAKE_RMS_THRESHOLD", "0.015"))
SILENCE_FRAMES_TO_END = 9   # ~0.9 sn sessizlik -> konuşma bitti
MAX_SPEECH_FRAMES = 60      # ~6.0 sn üst pencere
PRE_ROLL_FRAMES = 3         # ~0.3 sn konuşma öncesi tampon
WAKE_COOLDOWN_SEC = 2.2

MODEL_REPO = os.environ.get("SOVRA_STREAMING_STT_MODEL_REPO", "mihuai/turkish-stt-66m-v2")
DEEP_LINK_SCHEME = os.environ.get("SOVRA_DEEP_LINK_SCHEME", "orkestra").strip() or "orkestra"
REQUIRED_MODEL_FILES = ("tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx")

SHORT_PREFIXES = {"hey", "ey", "he"}
GREETING_PREFIXES = {"merhaba", "selam"}
PHONETIC_SOVRA_TARGETS = {
    "sovra", "sonra", "sofra", "sorva", "savra", "sora",
    "sobra", "sevra", "sovre", "sovram", "suvra", "sova",
}
GREETING_SOVRA_TARGETS = {
    "sovra", "sorva", "savra", "sobra", "sevra", "sovre", "sovram", "suvra", "sova",
}
COMBINED_SINGLE_TOKENS = {"heysovra", "eysovra", "hesovra", "heysonra", "heysofra"}
STANDALONE_HEAD_TARGETS = {"sovra", "sovram"}

_STOP = False


def _log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stderr.write(f"[hey-sovra-daemon {ts}] {msg}\n")
    sys.stderr.flush()


def _handle_signal(_signum: int, _frame: object) -> None:
    global _STOP
    _STOP = True


def normalize_turkish(text: str) -> str:
    return (
        text.replace("İ", "i")
        .replace("I", "ı")
        .lower()
        .replace("\u0307", "")
    )


def detect_hey_sovra_wake(transcript: str) -> tuple[bool, str, str]:
    raw = (transcript or "").strip()
    if not raw:
        return False, "", ""

    tokens: list[tuple[str, int, int]] = []
    for m in re.finditer(r"[A-Za-zÇĞİÖŞÜçğıöşü0-9]+", raw):
        tokens.append((normalize_turkish(m.group(0)), m.start(), m.end()))

    if not tokens:
        return False, "", ""

    def clean_tail(tail: str) -> str:
        tail = re.sub(r'^[\s,.:;!?—–\-\'"“”‘’()\[\]]+', "", tail)
        return re.sub(r"\s+", " ", tail).strip()

    for i in range(len(tokens) - 1):
        first, _, _ = tokens[i]
        second, _, second_end = tokens[i + 1]
        if (first in SHORT_PREFIXES and second in PHONETIC_SOVRA_TARGETS) or (
            first in GREETING_PREFIXES and second in GREETING_SOVRA_TARGETS
        ):
            return True, clean_tail(raw[second_end:]), f"{first} {second}"

    for norm, _, end in tokens:
        if norm in COMBINED_SINGLE_TOKENS:
            return True, clean_tail(raw[end:]), norm

    head_norm, _, head_end = tokens[0]
    if head_norm in STANDALONE_HEAD_TARGETS and len(tokens) >= 3:
        return True, clean_tail(raw[head_end:]), head_norm

    return False, "", ""


def _resolve_user_data_dir() -> Path:
    env_dir = os.environ.get("SOVRA_USER_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / "Library" / "Application Support" / "orkestra"


def _resolve_model_dir() -> Path | None:
    candidates: list[Path] = []
    env_model = os.environ.get("SOVRA_STREAMING_STT_MODEL_DIR", "").strip()
    if env_model:
        candidates.append(Path(env_model))

    res_dir = os.environ.get("SOVRA_RESOURCES_DIR", "").strip()
    if res_dir:
        candidates.append(Path(res_dir) / "streaming-stt" / "model")

    user_data = _resolve_user_data_dir()
    candidates.append(user_data / "streaming-stt" / "model")
    candidates.append(Path.home() / ".local" / "share" / "orkestra" / "streaming-stt" / "model")

    for directory in candidates:
        if all((directory / name).is_file() for name in REQUIRED_MODEL_FILES):
            return directory

    hf_hub = Path(os.environ.get("HF_HUB_CACHE", str(Path.home() / ".cache" / "huggingface" / "hub")))
    snapshots = hf_hub / "models--mihuai--turkish-stt-66m-v2" / "snapshots"
    if snapshots.is_dir():
        for rev in sorted(snapshots.iterdir(), reverse=True):
            if rev.is_dir() and all((rev / name).is_file() for name in REQUIRED_MODEL_FILES):
                return rev
    return None


def _load_tokens_map(tokens_path: Path) -> dict[str, int]:
    mapping: dict[str, int] = {}
    with tokens_path.open("r", encoding="utf-8") as fh:
        for line in fh:
            parts = line.rstrip("\r\n").split()
            if len(parts) >= 2:
                try:
                    mapping[parts[0]] = int(parts[1])
                except ValueError:
                    pass
    return mapping


def _encode_hotwords(tokens_map: dict[str, int], phrases: list[str]) -> str:
    lines: list[str] = []
    for phrase in phrases:
        words = [w for w in re.split(r"\s+", phrase.strip()) if w]
        pieces: list[str] = []
        ok = True
        for word in words:
            matched = None
            for cand in (f"\u2581{word}", f"\u2581{word.lower()}", f"\u2581{word.upper()}"):
                if cand in tokens_map:
                    matched = cand
                    break
            if matched is not None:
                pieces.append(matched)
                continue
            rem = f"\u2581{word.lower()}"
            while rem:
                found = None
                for length in range(min(len(rem), 16), 0, -1):
                    sub = rem[:length]
                    if sub in tokens_map:
                        found = sub
                        break
                if found is None:
                    ok = False
                    break
                pieces.append(found)
                rem = rem[len(found):]
            if not ok:
                break
        if ok and pieces:
            lines.append(" ".join(pieces))
    return "\n".join(dict.fromkeys(lines))


def _ensure_mic_capture_binary() -> Path | None:
    script_dir = Path(__file__).resolve().parent
    swift_src = script_dir / "mic_capture.swift"
    cache_dir = _resolve_user_data_dir() / "hey-sovra"
    bin_path = cache_dir / "mic-capture"

    if bin_path.is_file() and os.access(bin_path, os.X_OK):
        if not swift_src.is_file() or bin_path.stat().st_mtime >= swift_src.stat().st_mtime:
            return bin_path

    swiftc = shutil.which("swiftc")
    if not swiftc or not swift_src.is_file():
        return None

    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        tmp_out = cache_dir / f"mic-capture.{os.getpid()}.tmp"
        _log("mic_capture.swift derleniyor...")
        proc = subprocess.run(
            [swiftc, "-O", "-framework", "AVFoundation", str(swift_src), "-o", str(tmp_out)],
            capture_output=True,
            text=True,
            timeout=90,
        )
        if proc.returncode == 0 and tmp_out.is_file():
            os.chmod(tmp_out, 0o755)
            os.replace(tmp_out, bin_path)
            _log(f"mic-capture hazır: {bin_path}")
            return bin_path
        _log(f"swiftc derleme başarısız: {proc.stderr.strip()[:300]}")
        tmp_out.unlink(missing_ok=True)
    except Exception as exc:
        _log(f"mic-capture derlenemedi: {exc}")
    return None


def _spawn_audio_stream() -> subprocess.Popen[bytes] | None:
    mic_bin = _ensure_mic_capture_binary()
    if mic_bin is not None:
        try:
            _log(f"Ses akışı başlatılıyor: {mic_bin}")
            return subprocess.Popen(
                [str(mic_bin)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=FRAME_BYTES * 4,
            )
        except Exception as exc:
            _log(f"mic-capture başlatılamadı, ffmpeg yedeğine geçiliyor: {exc}")

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        try:
            _log("Ses akışı ffmpeg avfoundation yedeğiyle başlatılıyor")
            return subprocess.Popen(
                [
                    ffmpeg,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "avfoundation",
                    "-i",
                    ":default",
                    "-ar",
                    str(SAMPLE_RATE),
                    "-ac",
                    "1",
                    "-f",
                    "s16le",
                    "pipe:1",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=FRAME_BYTES * 4,
            )
        except Exception as exc:
            _log(f"ffmpeg başlatılamadı: {exc}")
    return None


def _play_wake_chime() -> None:
    sound = Path("/System/Library/Sounds/Pop.aiff")
    afplay = shutil.which("afplay")
    if afplay and sound.is_file():
        try:
            subprocess.Popen(
                [afplay, str(sound)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception:
            pass


def _candidate_bridge_files() -> list[Path]:
    paths: list[Path] = []
    env_bridge = os.environ.get("SOVRA_WAKE_BRIDGE_FILE", "").strip()
    if env_bridge:
        paths.append(Path(env_bridge))
    paths.append(Path.home() / ".local" / "share" / "orkestra" / "hey-sovra-bridge.json")
    paths.append(_resolve_user_data_dir() / "hey-sovra" / "bridge.json")
    deduped: list[Path] = []
    seen: set[str] = set()
    for p in paths:
        key = str(p)
        if key not in seen:
            seen.add(key)
            deduped.append(p)
    return deduped


def _notify_sovra_wake(command_text: str) -> None:
    _play_wake_chime()

    for bridge_file in _candidate_bridge_files():
        if not bridge_file.is_file():
            continue
        try:
            data = json.loads(bridge_file.read_text(encoding="utf-8"))
            port = int(data.get("port", 0))
            token = str(data.get("token", "")).strip()
            if port <= 0 or not token:
                continue
            body = json.dumps({"source": "daemon", "commandText": command_text}).encode("utf-8")
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/wake",
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
            )
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                if 200 <= resp.status < 300:
                    _log(f"Çalışan Sovra uyandırıldı (port={port})")
                    return
        except Exception as exc:
            _log(f"Köprüye ulaşılamadı ({bridge_file.name}): {exc}")

    # Sovra kapalıysa derin bağlantı ile otomatik aç ve uyandır.
    query = urllib.parse.urlencode(
        {"source": "daemon", **({"command": command_text} if command_text else {})}
    )
    deep_url = f"{DEEP_LINK_SCHEME}://hey-sovra?{query}"
    _log(f"Sovra kapalı görünüyor, derin bağlantı ile açılıyor: {deep_url}")
    try:
        res = subprocess.run(["open", deep_url], capture_output=True, text=True, timeout=5)
        if res.returncode == 0:
            return
    except Exception as exc:
        _log(f"open deep-link hatası: {exc}")

    # Şema henüz kayıtlı değilse doğrudan uygulama paketini aç.
    for app_path in ("/Applications/Sovra.app", "/Applications/Orkestra.app"):
        if Path(app_path).exists():
            try:
                subprocess.Popen(
                    ["open", "-a", app_path, "--args", deep_url],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return
            except Exception as exc:
                _log(f"Uygulama açılamadı ({app_path}): {exc}")


def _pcm16_rms(frame: bytes, np_mod: object) -> float:
    samples = np_mod.frombuffer(frame, dtype=np_mod.int16).astype(np_mod.float32) / 32768.0
    if samples.size == 0:
        return 0.0
    return float(math.sqrt(float(np_mod.mean(samples * samples))))


def _decode_utterance(
    recognizer: object,
    hotwords_encoded: str,
    frames: list[bytes],
    np_mod: object,
) -> str:
    stream = (
        recognizer.create_stream(hotwords_encoded)
        if hotwords_encoded
        else recognizer.create_stream()
    )
    raw = b"".join(frames)
    samples = np_mod.frombuffer(raw, dtype=np_mod.int16).astype(np_mod.float32) / 32768.0
    if samples.size == 0:
        return ""
    stream.accept_waveform(SAMPLE_RATE, samples.tolist())
    # Kuyrukta kalan fonemleri boşaltmak için 0.3 sn sessizlik ekle
    tail = [0.0] * int(SAMPLE_RATE * 0.3)
    stream.accept_waveform(SAMPLE_RATE, tail)
    stream.input_finished()
    while recognizer.is_ready(stream):
        recognizer.decode_stream(stream)
    return str(recognizer.get_result(stream) or "").strip()


def run_daemon() -> int:
    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    try:
        import numpy as np
        import sherpa_onnx
    except Exception as exc:
        _log(f"sherpa_onnx veya numpy yüklenemedi: {exc}")
        return 1

    model_dir = _resolve_model_dir()
    if model_dir is None:
        _log(f"Türkçe STT modeli ({MODEL_REPO}) bulunamadı; kurulum bekleniyor.")
        return 2

    tokens_map = _load_tokens_map(model_dir / "tokens.txt")
    hotwords_encoded = _encode_hotwords(tokens_map, ["Hey Sovra", "Sovra"])

    recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=str(model_dir / "tokens.txt"),
        encoder=str(model_dir / "encoder.int8.onnx"),
        decoder=str(model_dir / "decoder.int8.onnx"),
        joiner=str(model_dir / "joiner.int8.onnx"),
        num_threads=1,
        sample_rate=SAMPLE_RATE,
        feature_dim=80,
        decoding_method="modified_beam_search",
        max_active_paths=4,
        hotwords_score=1.8,
        enable_endpoint_detection=False,
    )
    _log(f"Hey Sovra arka plan dinleyicisi hazır (model={model_dir})")

    last_wake_at = 0.0

    while not _STOP:
        audio_proc = _spawn_audio_stream()
        if audio_proc is None or audio_proc.stdout is None:
            _log("Mikrofon akışı başlatılamadı; 5 sn sonra yeniden denenecek")
            time.sleep(5)
            continue

        pre_roll: collections.deque[bytes] = collections.deque(maxlen=PRE_ROLL_FRAMES)
        speech_frames: list[bytes] = []
        in_speech = False
        silent_frames = 0

        try:
            while not _STOP:
                frame = audio_proc.stdout.read(FRAME_BYTES)
                if not frame or len(frame) < FRAME_BYTES:
                    break

                rms = _pcm16_rms(frame, np)
                if not in_speech:
                    pre_roll.append(frame)
                    if rms >= VAD_RMS_THRESHOLD:
                        in_speech = True
                        silent_frames = 0
                        speech_frames = list(pre_roll)
                    continue

                speech_frames.append(frame)
                if rms < VAD_RMS_THRESHOLD:
                    silent_frames += 1
                else:
                    silent_frames = 0

                if silent_frames >= SILENCE_FRAMES_TO_END or len(speech_frames) >= MAX_SPEECH_FRAMES:
                    captured = speech_frames
                    speech_frames = []
                    in_speech = False
                    silent_frames = 0
                    pre_roll.clear()

                    if len(captured) < 4:
                        continue

                    try:
                        transcript = _decode_utterance(recognizer, hotwords_encoded, captured, np)
                    except Exception as exc:
                        _log(f"Çözümleme hatası: {exc}")
                        continue

                    if not transcript:
                        continue

                    matched, command_text, phrase = detect_hey_sovra_wake(transcript)
                    now = time.monotonic()
                    if matched and (now - last_wake_at) >= WAKE_COOLDOWN_SEC:
                        last_wake_at = now
                        _log(f"Uyandırma algılandı ({phrase!r}): {command_text!r}")
                        _notify_sovra_wake(command_text)
        finally:
            try:
                audio_proc.terminate()
                audio_proc.wait(timeout=2)
            except Exception:
                try:
                    audio_proc.kill()
                except Exception:
                    pass

        if not _STOP:
            time.sleep(1.5)

    _log("Hey Sovra arka plan dinleyicisi durduruldu")
    return 0


if __name__ == "__main__":
    sys.exit(run_daemon())
