#!/usr/bin/env python3
"""
Sovra "Hey Sovra" macOS arka plan uyandırma servisi.

- Uygulama kapalıyken bile LaunchAgent üzerinden düşük CPU (<%1 sessizlikte) ile dinler.
- Önce derlenmiş Apple AVFoundation `mic-capture` ikilisini, olmazsa ffmpeg avfoundation yedeğini kullanır.
- RMS tabanlı hafif VAD ile yalnızca konuşma anında Sherpa-ONNX (mihuai/turkish-stt-66m-v2) çalıştırır.
- "Hey Sovra" fonetik eşleşince önce çalışan Sovra köprüsüne POST atar, kapalıysa derin bağlantı / Sovra.app ile açar.
- Dinleme fazında macOS ses seviyesini nazikçe kısar (media ducking) ve bitince/iptalde mutlaka geri yükler.
"""

from __future__ import annotations

import collections
import json
import math
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from pathlib import Path

# İmzalı uygulama paketine ses modülünün önbelleğini yazma.
sys.dont_write_bytecode = True

SAMPLE_RATE = 16000
FRAME_MS = 100
FRAME_SAMPLES = int(SAMPLE_RATE * FRAME_MS / 1000)
FRAME_BYTES = FRAME_SAMPLES * 2  # Int16 mono

VAD_MIN_RMS = float(os.environ.get("SOVRA_WAKE_RMS_THRESHOLD", "0.010"))
INITIAL_NOISE_FLOOR = 0.004
BARE_WAKE_SILENCE_FRAMES = 5   # Yalnızca uyandırma sözü söylendiyse 0,5 sn sonra yanıtla
SILENCE_FRAMES_TO_END = 22     # 2,2 sn düşünme ve nefes arası
MAX_SPEECH_FRAMES = 300        # 30 sn üst sınır
PRE_ROLL_FRAMES = 4            # İlk heceden önceki kısa tampon
WAKE_COOLDOWN_SEC = 2.2
BRIDGE_META_REFRESH_SEC = 0.4
FOLLOWUP_WAIT_FRAMES = 65       # ~6.5 sn takip komutu bekleme
FOLLOWUP_MIN_VOICED_FRAMES = 2
FOLLOWUP_SILENCE_FRAMES = SILENCE_FRAMES_TO_END
FOLLOWUP_MAX_FRAMES = MAX_SPEECH_FRAMES
WAKE_ROLLING_WINDOW_FRAMES = 28  # ~2.8 sn sürekli konuşma/TV sırasında kayan uyandırma penceresi
WAKE_ROLLING_STRIDE_FRAMES = 14  # ~1.4 sn kayan uyandırma denetim aralığı
WAKE_ROLLING_RESET_AT_FRAMES = 50  # ~5.0 sn uyandırmasız sürekli TV -> tamponu yuvarla
WAKE_ROLLING_KEEP_FRAMES = 15    # ~1.5 sn yuvarlama sonrası korunan kuyruk
WAKE_ARMED_LOW_ENERGY_RATIO = 0.25
WAKE_ARMED_LOW_ENERGY_FRAMES = SILENCE_FRAMES_TO_END
COMMAND_CLIP_MAX_AGE_SEC = 120.0  # Uygulamanın okumadığı komut kayıtları en geç 2 dk sonra silinir
AUDIO_READ_TIMEOUT_SEC = 10.0   # 10 sn boyunca kare gelmezse ses sürecini yeniden başlat
MEDIA_DUCK_TIMEOUT_SEC = 0.5    # osascript kısma/geri alma üst bekleme süresi
MEDIA_DUCK_TARGET_MAX_VOL = 15

# Bastırma (`suppressUntilMs`) sırasında yakın-mikrofon söz kesme (barge-in) eşikleri
BARGE_IN_MIN_RMS_INT16 = float(os.environ.get("SOVRA_BARGE_IN_MIN_RMS_INT16", "2600"))
BARGE_IN_MIN_RMS = BARGE_IN_MIN_RMS_INT16 / 32768.0
BARGE_IN_NOISE_MULTIPLIER = 5.0
BARGE_IN_MIN_HIGH_FRAMES = 3    # >= 300 ms yüksek enerjili yakın konuşma
BARGE_IN_SILENCE_FRAMES = SILENCE_FRAMES_TO_END
BARGE_IN_MAX_FRAMES = MAX_SPEECH_FRAMES
BARGE_IN_COOLDOWN_SEC = 1.0

MODEL_REPO = os.environ.get("SOVRA_STREAMING_STT_MODEL_REPO", "mihuai/turkish-stt-66m-v2")
DEEP_LINK_SCHEME = os.environ.get("SOVRA_DEEP_LINK_SCHEME", "orkestra").strip() or "orkestra"
REQUIRED_MODEL_FILES = ("tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx")

SHORT_PREFIXES = {"hey", "ey"}
STRICT_SHORT_PREFIXES = {"he"}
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
BARGE_IN_PREFIXES = {"hey", "dur"}
BARGE_IN_STRICT_TARGETS = {"sovra", "sovram"}
BARGE_IN_COMBINED_TOKENS = {"heysovra", "dursovra"}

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
        if (
            (first in SHORT_PREFIXES and second in PHONETIC_SOVRA_TARGETS)
            or (first in STRICT_SHORT_PREFIXES and second in GREETING_SOVRA_TARGETS)
            or (first in GREETING_PREFIXES and second in GREETING_SOVRA_TARGETS)
        ):
            return True, clean_tail(raw[second_end:]), f"{first} {second}"

    for norm, _, end in tokens:
        if norm in COMBINED_SINGLE_TOKENS:
            return True, clean_tail(raw[end:]), norm

    head_norm, _, head_end = tokens[0]
    if head_norm in STANDALONE_HEAD_TARGETS and len(tokens) >= 3:
        return True, clean_tail(raw[head_end:]), head_norm

    return False, "", ""


def detect_barge_in_wake(transcript: str) -> tuple[bool, str, str]:
    """
    Bastırma penceresinde yalnızca katı "Hey Sovra" / "Dur Sovra" söz kesmelerini kabul eder.
    Hoparlör yankısının üretebileceği gevşek fonetik eşleşmeleri ("sonra", "sofra" vb.) reddeder.
    """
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
        if first in BARGE_IN_PREFIXES and second in BARGE_IN_STRICT_TARGETS:
            return True, clean_tail(raw[second_end:]), f"{first} {second}"

    for norm, _, end in tokens:
        if norm in BARGE_IN_COMBINED_TOKENS:
            return True, clean_tail(raw[end:]), norm

    return False, "", ""


def _resolve_user_data_dir() -> Path:
    env_dir = os.environ.get("SOVRA_USER_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / "Library" / "Application Support" / "orkestra"


def _command_clip_dir() -> Path:
    return _resolve_user_data_dir() / "hey-sovra" / "clips"


def _save_command_clip(frames: list[bytes]) -> str | None:
    """Komut sesini kısa ömürlü WAV olarak sakla.

    Küçük akış modeli uyandırma sözünü hızlı yakalar ama komutun kendisini sık sık yanlış yazar.
    Uygulama bu kaydı daha güçlü yerel Whisper ile yeniden çözer, okuduktan sonra siler.
    """
    if not frames:
        return None
    try:
        clip_dir = _command_clip_dir()
        clip_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(clip_dir, 0o700)
        except OSError:
            pass
        now = time.time()
        for old in clip_dir.glob("cmd-*.wav"):
            try:
                if now - old.stat().st_mtime > COMMAND_CLIP_MAX_AGE_SEC:
                    old.unlink()
            except OSError:
                continue
        path = clip_dir / f"cmd-{int(now * 1000)}-{os.getpid()}.wav"
        with wave.open(str(path), "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(SAMPLE_RATE)
            wav.writeframes(b"".join(frames))
        return str(path)
    except Exception as exc:
        _log(f"Komut sesi kaydedilemedi: {exc}")
        return None


def _command_payload(
    command_text: str,
    frames: list[bytes],
    has_wake: bool,
    score: float | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "source": "daemon",
        "phase": "command",
        "commandText": command_text,
    }
    if score is not None:
        payload["score"] = score
    clip_path = _save_command_clip(frames)
    if clip_path:
        payload["audioPath"] = clip_path
        payload["audioHasWake"] = has_wake
    return payload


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
            lower_word = normalize_turkish(word)
            upper_word = word.replace("i", "İ").replace("ı", "I").upper()
            matched = None
            for cand in (f"\u2581{word}", f"\u2581{lower_word}", f"\u2581{upper_word}"):
                if cand in tokens_map:
                    matched = cand
                    break
            if matched is not None:
                pieces.append(matched)
                continue
            rem = f"\u2581{lower_word}"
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


def _reap_process(proc: subprocess.Popen[bytes] | subprocess.Popen[str]) -> None:
    try:
        proc.wait()
    except Exception:
        pass


def _spawn_detached_reaped(args: list[str]) -> bool:
    """Kısa ömürlü yardımcı alt süreç başlatır ve zombi kalmaması için arka planda toplar."""
    try:
        proc = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        threading.Thread(target=_reap_process, args=(proc,), daemon=True).start()
        return True
    except Exception:
        return False


def _drain_stderr_pipe(pipe: object, label: str) -> None:
    """Alt süreç stderr borusunu sürekli boşaltır; 64 KiB boru dolup kilitlenmesini önler."""
    if pipe is None:
        return
    try:
        readline = getattr(pipe, "readline", None)
        if not callable(readline):
            return
        while True:
            raw_line = readline()
            if not raw_line:
                break
            if isinstance(raw_line, bytes):
                text = raw_line.decode("utf-8", errors="replace").strip()
            else:
                text = str(raw_line).strip()
            if text:
                _log(f"[{label}] {text[:400]}")
    except Exception:
        pass
    finally:
        close_fn = getattr(pipe, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass


def _start_stderr_drain(proc: subprocess.Popen[bytes], label: str) -> None:
    if proc.stderr is None:
        return
    threading.Thread(
        target=_drain_stderr_pipe,
        args=(proc.stderr, label),
        name=f"drain-{label}",
        daemon=True,
    ).start()


def _read_audio_frame(
    audio_proc: subprocess.Popen[bytes],
    frame_bytes: int = FRAME_BYTES,
    timeout_sec: float = AUDIO_READ_TIMEOUT_SEC,
) -> bytes | None:
    """
    select + os.read ile ses akışından tam bir PCM16 karesi okur.
    Akış kapanırsa, durdurma sinyali gelirse veya `timeout_sec` içinde kare dolmazsa None döner.
    """
    stdout = audio_proc.stdout
    if stdout is None:
        return None

    try:
        fd = stdout.fileno()
    except Exception:
        return None

    buf = bytearray()
    deadline = time.monotonic() + timeout_sec

    while len(buf) < frame_bytes:
        if _STOP:
            return None
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            _log(
                f"Ses akışı {timeout_sec:.0f} sn boyunca kare üretmedi; yakalama süreci yeniden başlatılıyor"
            )
            return None

        wait_slice = min(0.5, remaining)
        try:
            readable, _, _ = select.select([fd], [], [], wait_slice)
        except InterruptedError:
            continue
        except Exception as exc:
            _log(f"Ses akışı select hatası: {exc}")
            return None

        if not readable:
            continue

        try:
            chunk = os.read(fd, frame_bytes - len(buf))
        except InterruptedError:
            continue
        except Exception as exc:
            _log(f"Ses akışı okuma hatası: {exc}")
            return None

        if not chunk:
            return None
        buf.extend(chunk)

    return bytes(buf)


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
            [
                swiftc,
                "-O",
                "-framework",
                "AppKit",
                "-framework",
                "AVFoundation",
                str(swift_src),
                "-o",
                str(tmp_out),
            ],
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
            proc = subprocess.Popen(
                [str(mic_bin)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
            )
            _start_stderr_drain(proc, "mic-capture")
            return proc
        except Exception as exc:
            _log(f"mic-capture başlatılamadı, ffmpeg yedeğine geçiliyor: {exc}")

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        try:
            _log("Ses akışı ffmpeg avfoundation yedeğiyle başlatılıyor")
            proc = subprocess.Popen(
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
                bufsize=0,
            )
            _start_stderr_drain(proc, "ffmpeg")
            return proc
        except Exception as exc:
            _log(f"ffmpeg başlatılamadı: {exc}")
    return None


def _play_wake_chime() -> None:
    sound = Path("/System/Library/Sounds/Pop.aiff")
    afplay = shutil.which("afplay")
    if afplay and sound.is_file():
        _spawn_detached_reaped([afplay, "-v", "0.25", str(sound)])


def _duck_macos_media() -> dict[str, int | bool] | None:
    """
    Dinleme fazında macOS çıkış sesini tek bir hızlı osascript çağrısıyla nazikçe kısar.
    Hata durumunda yakalamayı asla kesmez; geri yükleme için önceki durumu döner.
    """
    if sys.platform != "darwin":
        return None
    osascript = shutil.which("osascript")
    if not osascript:
        return None

    script = (
        "set s to get volume settings\n"
        "set prevVol to output volume of s\n"
        "set prevMuted to output muted of s\n"
        f"if prevMuted is false and prevVol > {MEDIA_DUCK_TARGET_MAX_VOL} then\n"
        "  set targetVol to round (prevVol * 0.25)\n"
        f"  if targetVol > {MEDIA_DUCK_TARGET_MAX_VOL} then set targetVol to {MEDIA_DUCK_TARGET_MAX_VOL}\n"
        "  if targetVol < 4 then set targetVol to 4\n"
        "  set volume output volume targetVol\n"
        "  return (prevVol as text) & \",0,1\"\n"
        "end if\n"
        "if prevMuted then\n"
        "  return (prevVol as text) & \",1,0\"\n"
        "else\n"
        "  return (prevVol as text) & \",0,0\"\n"
        "end if"
    )
    try:
        res = subprocess.run(
            [osascript, "-e", script],
            capture_output=True,
            text=True,
            timeout=MEDIA_DUCK_TIMEOUT_SEC,
        )
        if res.returncode != 0:
            return None
        parts = [p.strip() for p in res.stdout.strip().split(",")]
        if len(parts) != 3:
            return None
        prev_vol = max(0, min(100, int(parts[0])))
        prev_muted = parts[1] == "1"
        ducked = parts[2] == "1"
        if not ducked:
            return None
        return {"volume": prev_vol, "muted": prev_muted}
    except Exception:
        return None


def _restore_macos_media(prev_state: dict[str, int | bool] | None) -> None:
    """Kısılmış macOS çıkış sesini ve sessiz durumunu güvenle geri yükler."""
    if not prev_state or sys.platform != "darwin":
        return
    osascript = shutil.which("osascript")
    if not osascript:
        return

    vol = max(0, min(100, int(prev_state.get("volume", 50))))
    muted = bool(prev_state.get("muted", False))
    mute_clause = "with output muted" if muted else "without output muted"
    script = f"set volume output volume {vol} {mute_clause}"
    try:
        subprocess.run(
            [osascript, "-e", script],
            capture_output=True,
            text=True,
            timeout=MEDIA_DUCK_TIMEOUT_SEC,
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


def _vad_threshold(noise_floor: float) -> float:
    return max(VAD_MIN_RMS, noise_floor * 2.5 + 0.006)


def _early_bare_wake(
    frames: list[bytes], silent_frames: int, decode_fn,  # type: ignore[no-untyped-def]
) -> str:
    """Komut başlamışsa ara sonucu kullanma ve aynı tamponu dinlemeye devam et."""
    if silent_frames != BARE_WAKE_SILENCE_FRAMES or len(frames) < silent_frames + 3:
        return ""
    try:
        raw = str(decode_fn(frames) or "").strip()
    except Exception as exc:
        _log(f"Kısa uyandırma çözümleme hatası: {exc}")
        return ""
    matched, command, phrase = detect_hey_sovra_wake(raw)
    return phrase if matched and not command else ""


def _followup_threshold(noise_floor: float, wake_peak_rms: float = 0.0) -> float:
    """Başlangıçta hem ortamı hem de yakın uyandırma sesini referans al."""
    if wake_peak_rms <= 0:
        return _vad_threshold(noise_floor)
    wake_limit = min(0.067, max(0.020, _vad_threshold(noise_floor)) / 0.72)
    return max(VAD_MIN_RMS, noise_floor * 1.5, min(wake_limit, wake_peak_rms * 0.22))


def _quiet_background(frames: list[bytes], threshold: float, np_mod: object) -> list[bytes]:
    """Kelimelerin iki yanında 300 ms bırak. Uzun araları zaman kaydırmadan sustur."""
    keep = [False] * len(frames)
    for i, frame in enumerate(frames):
        if _pcm16_rms(frame, np_mod) >= threshold:
            for j in range(max(0, i - 3), min(len(frames), i + 4)):
                keep[j] = True
    # Sert ünsüzler çok düşük enerjili olabilir. Kuyrukta TV sürmüyorsa son
    # kelimeyi daha geniş tut. Bekleme süresi ve sesin zamanlaması değişmez.
    if len(frames) >= 9 and _peak_rms(frames[-2:], np_mod) < 0.008:
        keep[-9:] = [True] * 9
    return [frame if active else bytes(len(frame)) for frame, active in zip(frames, keep)]


def _peak_rms(frames: list[bytes], np_mod: object) -> float:
    peak = 0.0
    for frame in frames:
        try:
            peak = max(peak, _pcm16_rms(frame, np_mod))
        except Exception:
            continue
    return peak


def _barge_in_threshold(noise_floor: float) -> float:
    """
    Bastırma (`suppressUntilMs`) sırasında yüksek enerjili söz kesme RMS eşiği.
    Int16 ölçeğinde `max(noise_floor_int16 * 5.0, 2600)` değerine karşılık gelir.
    """
    return max(noise_floor * BARGE_IN_NOISE_MULTIPLIER, BARGE_IN_MIN_RMS)


class BargeInGate:
    """
    Sovra konuşurken (`suppressUntilMs`) yüksek enerjili yakın-mikrofon söz kesmelerini
    toplar; en az 300 ms boyunca eşik üstü enerji görüldüğünde çözümlenecek kareleri döner.
    Normal hoparlör yankısını gürültü tabanına dokunmadan sessizce yoksayar.
    """

    def __init__(self) -> None:
        self.pre_roll: collections.deque[bytes] = collections.deque(maxlen=PRE_ROLL_FRAMES)
        self.frames: list[bytes] = []
        self.high_frames = 0
        self.silent_frames = 0
        self.active = False

    def reset(self) -> None:
        self.pre_roll.clear()
        self.frames = []
        self.high_frames = 0
        self.silent_frames = 0
        self.active = False

    def feed(self, frame: bytes, rms: float, noise_floor: float) -> list[bytes] | None:
        threshold = _barge_in_threshold(noise_floor)
        if not self.active:
            self.pre_roll.append(frame)
            if rms > threshold:
                self.active = True
                self.high_frames = 1
                self.silent_frames = 0
                self.frames = list(self.pre_roll)
            return None

        self.frames.append(frame)
        if rms > threshold:
            self.high_frames += 1
        if rms > threshold * 0.72:
            self.silent_frames = 0
        else:
            self.silent_frames += 1

        if self.high_frames < BARGE_IN_MIN_HIGH_FRAMES and self.silent_frames >= 3:
            self.reset()
            return None
        if (
            self.silent_frames >= BARGE_IN_SILENCE_FRAMES
            or len(self.frames) >= BARGE_IN_MAX_FRAMES
        ):
            captured = self.frames if self.high_frames >= BARGE_IN_MIN_HIGH_FRAMES else None
            self.reset()
            return captured

        return None


def _update_noise_floor(noise_floor: float, rms: float) -> float:
    return min(0.05, max(0.002, noise_floor * 0.94 + rms * 0.06))


def _read_bridge_meta(
    cache: dict[str, object],
    force: bool = False,
) -> tuple[float, list[str], bool]:
    now = time.monotonic()
    last_checked = float(cache.get("checked_at", 0.0))
    if not force and (now - last_checked) < BRIDGE_META_REFRESH_SEC:
        return (
            float(cache.get("suppress_until_ms", 0.0)),
            list(cache.get("hotwords", [])),
            bool(cache.get("media_duck_on_wake", True)),
        )

    cache["checked_at"] = now
    suppress_until_ms = 0.0
    hotwords: list[str] = []
    media_duck_on_wake = True
    speaker_lock_enabled = False
    speaker_lock_threshold = 0.0
    pause_until_ms = 0.0

    for bridge_file in _candidate_bridge_files():
        if not bridge_file.is_file():
            continue
        try:
            data = json.loads(bridge_file.read_text(encoding="utf-8"))
            raw_sup = data.get("suppressUntilMs", 0)
            if isinstance(raw_sup, (int, float)) and raw_sup > 0:
                suppress_until_ms = float(raw_sup)
            raw_hw = data.get("hotwords")
            if isinstance(raw_hw, list):
                hotwords = [
                    str(item).strip()
                    for item in raw_hw
                    if isinstance(item, str) and len(item.strip()) >= 2
                ]
            if data.get("mediaDuckOnWake") is False:
                media_duck_on_wake = False
            if data.get("speakerLockEnabled") is True:
                speaker_lock_enabled = True
            raw_thr = data.get("speakerLockThreshold")
            if isinstance(raw_thr, (int, float)) and 0.0 < raw_thr < 1.0:
                speaker_lock_threshold = float(raw_thr)
            raw_pause = data.get("pauseUntilMs", 0)
            if isinstance(raw_pause, (int, float)) and raw_pause > 0:
                pause_until_ms = float(raw_pause)
            break
        except Exception:
            continue

    cache["suppress_until_ms"] = suppress_until_ms
    cache["hotwords"] = hotwords
    cache["media_duck_on_wake"] = media_duck_on_wake
    cache["speaker_lock_enabled"] = speaker_lock_enabled
    cache["speaker_lock_threshold"] = speaker_lock_threshold
    cache["pause_until_ms"] = pause_until_ms
    return suppress_until_ms, hotwords, media_duck_on_wake


class SpeakerLock:
    """"Yalnızca benim sesim" kapısı: duyulan konuşma kayıtlı ses parmak izine benzemiyorsa reddeder.

    Kapalıyken, model/profil yokken veya beklenmedik bir hata olursa asla engellemez (asistan
    sessizce ölmesin); yalnız açık ve profil hazırken eşik altını yok sayar.
    """

    def __init__(self) -> None:
        self._gate: object | None = None
        self._load_failed_at = 0.0
        self._warned_missing = False

    def _ensure_gate(self) -> object | None:
        if self._gate is not None:
            return self._gate
        if self._load_failed_at and (time.monotonic() - self._load_failed_at) < 60.0:
            return None
        try:
            import speaker_gate  # aynı klasördeki modül

            self._gate = speaker_gate.SpeakerGate()
            _log("Ses parmak izi kapısı yüklendi")
        except Exception as exc:
            self._load_failed_at = time.monotonic()
            if not self._warned_missing:
                _log(f"Ses parmak izi kapısı yüklenemedi, herkese açık dinleniyor: {exc}")
                self._warned_missing = True
            return None
        return self._gate

    def is_active(self, cache: dict[str, object]) -> bool:
        if not bool(cache.get("speaker_lock_enabled", False)):
            return False
        gate = self._ensure_gate()
        if gate is None:
            return False
        try:
            if not gate.reload_profile():  # type: ignore[attr-defined]
                if not self._warned_missing:
                    _log("Ses parmak izi kaydı yok; herkese açık dinleniyor")
                    self._warned_missing = True
                return False
            self._warned_missing = False
            return True
        except Exception as exc:
            _log(f"Ses parmak izi profili okunamadı: {exc}")
            return False

    def threshold(self, cache: dict[str, object]) -> float:
        thr = float(cache.get("speaker_lock_threshold", 0.0) or 0.0)
        if thr > 0.0:
            return thr
        try:
            import speaker_gate

            return float(speaker_gate.DEFAULT_THRESHOLD)
        except Exception:
            return 0.37

    def check(self, frames: list[bytes], cache: dict[str, object], label: str) -> bool:
        if not bool(cache.get("speaker_lock_enabled", False)):
            return True
        if not self.is_active(cache):
            return True
        gate = self._gate
        if gate is None:
            return True
        thr = self.threshold(cache)
        try:
            score = gate.score_frames(frames)  # type: ignore[attr-defined]
        except Exception as exc:
            _log(f"Ses parmak izi ölçülemedi ({label}): {exc}")
            return True
        if score is not None and score >= thr:
            _log(f"Ses tanındı ({label}, benzerlik={score:.3f} eşik={thr:.2f})")
            return True
        shown = "çok kısa" if score is None else f"{score:.3f}"
        _log(f"Ses tanınmadı, yok sayıldı ({label}, benzerlik={shown} eşik={thr:.2f})")
        return False


def _post_bridge_wake(payload: dict[str, object]) -> bool:
    reached, _granted = _post_bridge_wake_ex(payload)
    return reached


def _post_bridge_wake_ex(payload: dict[str, object]) -> tuple[bool, bool]:
    """Uyanmayı iletir; (köprüye ulaşıldı mı, bu cihaz cevap vermeli mi) döner.

    Mac, telefon ve saat aynı "Hey Sovra"yı duyduysa Sovra yalnız en net duyana izin verir;
    `granted` false ise Mac sessiz kalır (ses çalmaz, dinlemez).
    """
    preview = payload.get("phase") == "partial"
    route = "partial" if preview else "wake"
    for bridge_file in _candidate_bridge_files():
        if not bridge_file.is_file():
            continue
        try:
            data = json.loads(bridge_file.read_text(encoding="utf-8"))
            port = int(data.get("port", 0))
            token = str(data.get("token", "")).strip()
            if port <= 0 or not token:
                continue
            body = json.dumps(payload).encode("utf-8")
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/{route}",
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
            )
            with urllib.request.urlopen(req, timeout=0.08 if preview else 3.0) as resp:
                if preview:
                    return True, True
                if 200 <= resp.status < 300:
                    granted = True
                    try:
                        reply = json.loads(resp.read().decode("utf-8") or "{}")
                        if isinstance(reply, dict) and reply.get("granted") is False:
                            granted = False
                    except Exception:
                        granted = True
                    _log(
                        f"Çalışan Sovra köprüsüne iletildi (port={port}, faz={payload.get('phase')}, "
                        f"izin={'evet' if granted else 'başka cihaz'})"
                    )
                    return True, granted
        except Exception as exc:
            _log(f"Köprüye ulaşılamadı ({bridge_file.name}): {exc}")
    return False, True


def _wake_score_db(frames: list[bytes], noise_floor: float, np_mod: object) -> float:
    """Uyanma cümlesinin tepe sesinin ortam gürültüsüne oranı (dB); cihazlar arası hakemlik puanı."""
    peak = 0.0
    for frame in frames:
        try:
            peak = max(peak, _pcm16_rms(frame, np_mod))
        except Exception:
            continue
    return round(20.0 * math.log10(max(peak, 1e-6) / max(noise_floor, 1e-4)), 1)


def _open_deep_link(command_text: str = "", phase: str | None = None) -> None:
    params: dict[str, str] = {"source": "daemon"}
    if phase:
        params["phase"] = phase
    if command_text:
        params["command"] = command_text
    query = urllib.parse.urlencode(params)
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
            if _spawn_detached_reaped(["open", "-a", app_path, "--args", deep_url]):
                return
            _log(f"Uygulama açılamadı ({app_path})")


class RollingWakeTracker:
    """
    Sürekli TV/gürültü altında uyandırma yakalamayı iki aşamada yönetir:
    - Kilitlenmemişken (`armed=False`): 28. kareden itibaren her 14 karede uyandırma arar;
      eşleşirse hemen kesmez, uyandırmayı kilitleyip (`armed=True`) önceki TV gürültüsünü atar.
      Eşleşme yoksa 50. karede tamponu 15 kareye yuvarlar.
    - Uyandırma bulununca yalnızca uzun bir enerji düşüşü bitiş sayılır.
    """

    def __init__(self) -> None:
        self.armed = False
        self.peak_rms = 0.0
        self.low_energy_frames = 0

    def reset(self) -> None:
        self.armed = False
        self.peak_rms = 0.0
        self.low_energy_frames = 0

    def _finalize_cut(
        self,
        candidate_frames: list[bytes],
        noise_floor: float,
        last_wake_at: float,
        now: float,
        decode_fn,  # type: ignore[no-untyped-def]
        fallback_frames: list[bytes],
    ) -> tuple[bool, list[bytes], str, str, list[bytes], float]:
        try:
            transcript = str(decode_fn(candidate_frames) or "").strip()
        except Exception as exc:
            _log(f"Kayan uyandırma çözümleme hatası: {exc}")
            transcript = ""
        self.reset()
        if transcript:
            matched, command_text, phrase = detect_hey_sovra_wake(transcript)
            if matched and (now - last_wake_at) >= WAKE_COOLDOWN_SEC:
                return True, list(candidate_frames), command_text, phrase, [], noise_floor
        return False, [], "", "", fallback_frames, noise_floor

    def step(
        self,
        speech_frames: list[bytes],
        rms: float,
        noise_floor: float,
        last_wake_at: float,
        now: float,
        np_mod: object,
        decode_fn,  # type: ignore[no-untyped-def]
    ) -> tuple[bool, list[bytes], str, str, list[bytes], float]:
        if not self.armed:
            if (
                len(speech_frames) < WAKE_ROLLING_WINDOW_FRAMES
                or (len(speech_frames) - WAKE_ROLLING_WINDOW_FRAMES)
                % WAKE_ROLLING_STRIDE_FRAMES
                != 0
            ):
                return False, [], "", "", speech_frames, noise_floor

            tail = speech_frames[-WAKE_ROLLING_WINDOW_FRAMES:]
            try:
                transcript = str(decode_fn(tail) or "").strip()
            except Exception as exc:
                _log(f"Kayan uyandırma çözümleme hatası: {exc}")
                transcript = ""

            if transcript:
                matched, _command_text, _phrase = detect_hey_sovra_wake(transcript)
                if matched and (now - last_wake_at) >= WAKE_COOLDOWN_SEC:
                    self.armed = True
                    kept = list(tail)
                    self.peak_rms = _peak_rms(kept, np_mod)
                    self.low_energy_frames = 0
                    return False, [], "", "", kept, noise_floor

            if len(speech_frames) >= WAKE_ROLLING_RESET_AT_FRAMES:
                rolled = speech_frames[-WAKE_ROLLING_KEEP_FRAMES:]
                adapted_floor = min(
                    0.05, max(noise_floor, _peak_rms(rolled[-5:], np_mod) * 0.55)
                )
                return False, [], "", "", rolled, adapted_floor

            return False, [], "", "", speech_frames, noise_floor

        # Uyandırma kilitliyken 50. karede asla yuvarlama yapma; yalnızca gerçek bitişte erken kes.
        if rms < max(noise_floor * 1.5, min(0.06, self.peak_rms * WAKE_ARMED_LOW_ENERGY_RATIO)):
            self.low_energy_frames += 1
        else:
            self.low_energy_frames = 0
            self.peak_rms = max(self.peak_rms * 0.97, rms)

        # Daha kısık ortam sesi sürse de uzun duraklamada bitir.
        if self.low_energy_frames >= WAKE_ARMED_LOW_ENERGY_FRAMES:
            trim_tail = max(0, self.low_energy_frames - 4)
            end_len = max(4, len(speech_frames) - trim_tail)
            return self._finalize_cut(
                speech_frames[:end_len],
                noise_floor,
                last_wake_at,
                now,
                decode_fn,
                speech_frames,
            )

        return False, [], "", "", speech_frames, noise_floor


def _check_rolling_wake(
    speech_frames: list[bytes],
    noise_floor: float,
    last_wake_at: float,
    now: float,
    np_mod: object,
    decode_fn,  # type: ignore[no-untyped-def]
) -> tuple[bool, list[bytes], str, str, list[bytes], float]:
    """Tek adımlık geriye dönük yardımcı: uyandırmasız sürekli TV tamponunu yuvarlar."""
    tracker = RollingWakeTracker()
    rms = _pcm16_rms(speech_frames[-1], np_mod) if speech_frames else 0.0
    return tracker.step(speech_frames, rms, noise_floor, last_wake_at, now, np_mod, decode_fn)


def _verify_wake(
    captured: list[bytes],
    speaker_lock: SpeakerLock,
    bridge_meta_cache: dict[str, object],
    np_mod: object,
) -> bool:
    """Kısa uyandırma örneğini denetle. Komutun devamı kimlik kararını değiştirmez."""
    start = next((i for i, frame in enumerate(captured)
                  if _pcm16_rms(frame, np_mod) >= VAD_MIN_RMS), 0)
    return speaker_lock.check(captured[start:start + 12], bridge_meta_cache, "uyandırma")


class _Caption:
    """Komut çözümünden bağımsız, yalnızca dinleme penceresine giden ara yazı."""
    def __init__(self, engine, hints, np):
        self.engine, self.np = engine, np
        self.stream = None
        self.hints = hints
        self.last = ""
        self.count = 0
        self.failed = False

    def push(self, frames):
        if self.failed:
            return
        try:
            if self.stream is None:
                self.stream = self.engine.create_stream(self.hints) if self.hints else self.engine.create_stream()
            data = self.np.frombuffer(b"".join(frames[self.count:]), dtype=self.np.int16)
            self.count = len(frames)
            self.stream.accept_waveform(SAMPLE_RATE, (data.astype(self.np.float32) / 32768.0).tolist())
            while self.engine.is_ready(self.stream):
                self.engine.decode_stream(self.stream)
            text = str(self.engine.get_result(self.stream) or "").strip()
            matched, tail, _ = detect_hey_sovra_wake(text)
            if matched:
                text = tail
            if text and text != self.last:
                self.last = text
                _post_bridge_wake({"phase": "partial", "text": text})
        except Exception:
            self.failed = True


def _capture_followup_command(
    audio_proc: subprocess.Popen[bytes],
    np_mod: object,
    noise_floor: float,
    bridge_meta_cache: dict[str, object],
    ignore_suppress_until_ms: float = 0.0,
    wake_peak_rms: float = 0.0,
    caption=None,
    seed=None,
) -> tuple[list[bytes], float, bool]:
    """Aynı akışta dinle. Bildirim sesi sırasında gelen ilk heceleri de tamponda tut."""
    if audio_proc.stdout is None:
        return [], noise_floor, False

    pre_roll: collections.deque[bytes] = collections.deque(maxlen=PRE_ROLL_FRAMES)
    captured: list[bytes] = list(seed or [])
    voiced, quiet = len(captured), 0
    start_level = _followup_threshold(noise_floor, wake_peak_rms)
    keep_level = start_level * 0.72
    for elapsed in range(FOLLOWUP_WAIT_FRAMES + FOLLOWUP_MAX_FRAMES):
        if _STOP:
            return [], noise_floor, False
        frame = _read_audio_frame(audio_proc, FRAME_BYTES)
        if frame is None:
            return [], noise_floor, False
        suppress_until_ms, _, _ = _read_bridge_meta(bridge_meta_cache)
        if suppress_until_ms > max(ignore_suppress_until_ms, time.time() * 1000.0):
            pre_roll.clear()
            captured.clear()
            voiced = quiet = 0
            continue

        rms = _pcm16_rms(frame, np_mod)
        if not captured:
            if elapsed >= FOLLOWUP_WAIT_FRAMES:
                break
            pre_roll.append(frame)
            start_level = _followup_threshold(noise_floor, wake_peak_rms)
            if rms < start_level:
                noise_floor = _update_noise_floor(noise_floor, rms)
                continue
            captured = list(pre_roll)
            pre_roll.clear()
            voiced, quiet = 1, 0
            # Yüksek başlayan komutta devam eşiğini ortam gürültüsüne göre sınırla.
            ceiling = max(0.020, _vad_threshold(noise_floor))
            keep_level = min(ceiling, max(start_level * 0.72, min(0.048, rms * 0.20)))
            continue

        captured.append(frame)
        if rms >= keep_level:
            voiced += 1
            quiet = 0
        else:
            quiet += 1
        if voiced < FOLLOWUP_MIN_VOICED_FRAMES and quiet >= 3:
            # Tek karelik tık veya bildirim sesi komut başlatmasın.
            pre_roll.extend(captured[-2:])
            captured.clear()
            continue
        if caption and voiced >= FOLLOWUP_MIN_VOICED_FRAMES:
            caption.push(captured)
        if quiet >= FOLLOWUP_SILENCE_FRAMES or len(captured) >= FOLLOWUP_MAX_FRAMES:
            # Son bir saniyede ortam gerçekten sustuysa düşük sesli son heceleri de sakla.
            margin = 9 if quiet >= 10 and _peak_rms(captured[-10:], np_mod) < 0.008 else 4
            end = len(captured) - max(0, quiet - margin)
            return _quiet_background(captured[:end], keep_level, np_mod), noise_floor, True

    return [], noise_floor, not _STOP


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
    # Tek nefeste verilen komutlarda da kelimelerin arasındaki ortam sesini azalt.
    levels = sorted((_pcm16_rms(frame, np_mod) for frame in frames), reverse=True)
    if len(levels) >= 3:
        # Tek bir darbe eşiği yükseltip normal sesi silmesin.
        level = max(VAD_MIN_RMS * 0.65, min(0.020, levels[2] * 0.16))
        frames = _quiet_background(frames, level, np_mod)
    raw = b"".join(frames)
    samples = np_mod.frombuffer(raw, dtype=np_mod.int16).astype(np_mod.float32) / 32768.0
    if samples.size == 0:
        return ""
    # Kısık sesle konuşulduğunda Sherpa-ONNX çözümlemesi düşmesin diye yumuşak kazanç uygula.
    peak = float(np_mod.max(np_mod.abs(samples)))
    if 0.001 < peak < 0.25:
        gain = min(6.0, 0.55 / peak)
        samples = np_mod.clip(samples * gain, -1.0, 1.0)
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
    base_hotwords = ["Hey Sovra", "Dur Sovra", "Sovra"]
    active_hotwords_key = "\0".join(base_hotwords)
    hotwords_encoded = _encode_hotwords(tokens_map, base_hotwords)

    def refresh_hotwords(extra_hotwords: list[str]) -> str:
        nonlocal active_hotwords_key, hotwords_encoded
        merged = list(dict.fromkeys([*base_hotwords, *extra_hotwords]))
        key = "\0".join(merged)
        if key != active_hotwords_key:
            active_hotwords_key = key
            hotwords_encoded = _encode_hotwords(tokens_map, merged)
        return hotwords_encoded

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
    bridge_meta_cache: dict[str, object] = {}
    speaker_lock = SpeakerLock()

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
        noise_floor = INITIAL_NOISE_FLOOR
        barge_in_gate = BargeInGate()
        rolling_tracker = RollingWakeTracker()
        suppressed_broken_until_ms = 0.0
        # Başlangıçta mikrofon açıldığı halde duyulur örnek gelmeyen durumları
        # ayırt et. Sesin kendisini veya ortamda konuşulanları günlüğe yazma.
        meter_count = meter_crossings = 0
        meter_peak = 0.0

        try:
            while not _STOP:
                frame = _read_audio_frame(audio_proc, FRAME_BYTES)
                if frame is None:
                    break

                suppress_until_ms, extra_hotwords, media_duck_on_wake = _read_bridge_meta(
                    bridge_meta_cache
                )
                if extra_hotwords:
                    refresh_hotwords(extra_hotwords)

                rms = _pcm16_rms(frame, np)
                now_ms = time.time() * 1000.0
                if meter_count < 1800:
                    meter_count += 1
                    meter_peak = max(meter_peak, rms)
                    meter_crossings += int(rms >= _vad_threshold(noise_floor))
                    if meter_count % 150 == 0:
                        _log(
                            f"Mikrofon ölçümü: tepe={meter_peak:.4f} "
                            f"eşik={_vad_threshold(noise_floor):.4f} "
                            f"aşım={meter_crossings} "
                            f"bastırma={int(suppress_until_ms > now_ms)}"
                        )
                        meter_peak = 0.0
                        meter_crossings = 0

                # Ses tanıtma kaydı sürerken hiçbir şeye tepki verme (kullanıcı "Hey Sovra" diyor).
                if now_ms < float(bridge_meta_cache.get("pause_until_ms", 0.0) or 0.0):
                    in_speech = False
                    speech_frames = []
                    silent_frames = 0
                    pre_roll.clear()
                    barge_in_gate.reset()
                    rolling_tracker.reset()
                    continue

                # Sovra kendi yanıtını seslendirirken normal yankıyı yoksay; yalnızca yüksek enerjili
                # yakın-mikrofon "Hey Sovra" / "Dur Sovra" söz kesmesine izin ver.
                if barge_in_gate.active or (
                    suppress_until_ms > 0
                    and suppress_until_ms > suppressed_broken_until_ms
                    and now_ms < suppress_until_ms
                ):
                    in_speech = False
                    speech_frames = []
                    silent_frames = 0
                    pre_roll.clear()
                    rolling_tracker.reset()
                    barge_candidate = barge_in_gate.feed(frame, rms, noise_floor)
                    if not barge_candidate:
                        continue
                    try:
                        barge_transcript = _decode_utterance(
                            recognizer, hotwords_encoded, barge_candidate, np
                        )
                    except Exception as exc:
                        _log(f"Söz kesme çözümleme hatası: {exc}")
                        continue

                    if not barge_transcript:
                        continue

                    b_matched, b_cmd, b_phrase = detect_barge_in_wake(barge_transcript)
                    now = time.monotonic()
                    if not (b_matched and (now - last_wake_at) >= BARGE_IN_COOLDOWN_SEC):
                        continue

                    if not _verify_wake(barge_candidate, speaker_lock, bridge_meta_cache, np):
                        continue

                    suppressed_broken_until_ms = suppress_until_ms
                    bridge_meta_cache["suppress_until_ms"] = 0.0
                    last_wake_at = now
                    _log(f"Söz kesme algılandı ({b_phrase!r}): {b_cmd!r}")

                    if b_phrase.startswith("dur") and not b_cmd:
                        if not _post_bridge_wake(
                            {
                                "source": "daemon",
                                "phase": "command",
                                "commandText": "dur",
                            }
                        ):
                            _open_deep_link("dur", phase="command")
                        continue

                    if b_cmd:
                        _play_wake_chime()
                        if not _post_bridge_wake(
                            {
                                "source": "daemon",
                                "phase": "command",
                                "commandText": b_cmd,
                            }
                        ):
                            _open_deep_link(b_cmd)
                        continue

                    _, _, fresh_duck = _read_bridge_meta(bridge_meta_cache, force=True)
                    duck_state: dict[str, int | bool] | None = None
                    bridge_reached = False
                    try:
                        if fresh_duck:
                            duck_state = _duck_macos_media()
                        _play_wake_chime()
                        bridge_reached = _post_bridge_wake(
                            {
                                "source": "daemon",
                                "phase": "listening",
                                "daemonCapturing": True,
                            }
                        )
                        if not bridge_reached:
                            _open_deep_link(phase="listening")

                        followup_frames, noise_floor, stream_ok = _capture_followup_command(
                            audio_proc,
                            np,
                            noise_floor,
                            bridge_meta_cache,
                            ignore_suppress_until_ms=suppressed_broken_until_ms,
                            wake_peak_rms=_peak_rms(barge_candidate, np),
                            caption=_Caption(recognizer, hotwords_encoded, np) if bridge_reached else None,
                        )
                    finally:
                        _restore_macos_media(duck_state)

                    if not stream_ok:
                        if bridge_reached:
                            _post_bridge_wake({"source": "daemon", "phase": "cancelled"})
                        break

                    followup_cmd = ""
                    if len(followup_frames) >= 4:
                        _, fresh_hw, _ = _read_bridge_meta(bridge_meta_cache, force=True)
                        if fresh_hw:
                            refresh_hotwords(fresh_hw)
                        try:
                            followup_raw = _decode_utterance(
                                recognizer, hotwords_encoded, followup_frames, np
                            )
                        except Exception as exc:
                            _log(f"Söz kesme takip komutu çözümleme hatası: {exc}")
                            followup_raw = ""
                        if followup_raw:
                            re_matched, re_tail, _ = detect_hey_sovra_wake(followup_raw)
                            followup_cmd = re_tail if re_matched else followup_raw.strip()

                    last_wake_at = time.monotonic()
                    if followup_cmd:
                        _log(f"Söz kesme takip komutu algılandı: {followup_cmd!r}")
                        if not _post_bridge_wake(
                            _command_payload(followup_cmd, followup_frames, has_wake=False)
                        ):
                            _open_deep_link(followup_cmd)
                    else:
                        _log("Söz kesme takip komutu gelmedi, dinleme iptal ediliyor")
                        if bridge_reached:
                            _post_bridge_wake({"source": "daemon", "phase": "cancelled"})
                    continue

                barge_in_gate.reset()
                vad_threshold = _vad_threshold(noise_floor)

                if not in_speech:
                    pre_roll.append(frame)
                    if rms >= vad_threshold:
                        in_speech = True
                        silent_frames = 0
                        speech_frames = list(pre_roll)
                        rolling_tracker.reset()
                    else:
                        noise_floor = _update_noise_floor(noise_floor, rms)
                    continue

                speech_frames.append(frame)
                if rms < vad_threshold * 0.72:
                    silent_frames += 1
                else:
                    silent_frames = 0

                wake_candidate: tuple[list[bytes], str, str] | None = None
                bare_phrase = ""
                seed = None
                # Tek nefeste söylenen uzun komutun sonunu beklemeden dinleme ekranını aç.
                if len(speech_frames) in (16, 24) and time.monotonic() - last_wake_at >= WAKE_COOLDOWN_SEC:
                    try:
                        early = _decode_utterance(recognizer, hotwords_encoded, speech_frames, np)
                        matched, tail, phrase = detect_hey_sovra_wake(early)
                        if matched and tail and not silent_frames:
                            bare_phrase, seed = phrase, list(speech_frames)
                    except Exception:
                        pass
                if silent_frames == BARE_WAKE_SILENCE_FRAMES and (
                    time.monotonic() - last_wake_at >= WAKE_COOLDOWN_SEC
                ):
                    bare_phrase = _early_bare_wake(
                        speech_frames,
                        silent_frames,
                        lambda frames: _decode_utterance(recognizer, hotwords_encoded, frames, np),
                    )
                if bare_phrase:
                    # Ortak ses kimliği kontrolü ve cihaz seçimi aşağıda aynen uygulanır.
                    wake_candidate = (speech_frames, "", bare_phrase)
                    speech_frames = []
                    in_speech = False
                    silent_frames = 0
                    pre_roll.clear()
                    rolling_tracker.reset()
                elif silent_frames >= SILENCE_FRAMES_TO_END or len(speech_frames) >= MAX_SPEECH_FRAMES:
                    captured = speech_frames
                    speech_frames = []
                    in_speech = False
                    silent_frames = 0
                    pre_roll.clear()
                    rolling_tracker.reset()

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
                        wake_candidate = (captured, command_text, phrase)
                else:
                    (
                        rolling_hit,
                        rolling_captured,
                        rolling_cmd,
                        rolling_phrase,
                        speech_frames,
                        noise_floor,
                    ) = rolling_tracker.step(
                        speech_frames,
                        rms,
                        noise_floor,
                        last_wake_at,
                        time.monotonic(),
                        np,
                        lambda frames: _decode_utterance(recognizer, hotwords_encoded, frames, np),
                    )
                    if rolling_hit:
                        in_speech = False
                        silent_frames = 0
                        pre_roll.clear()
                        rolling_tracker.reset()
                        wake_candidate = (rolling_captured, rolling_cmd, rolling_phrase)

                if wake_candidate is not None:
                    captured, command_text, phrase = wake_candidate
                    if not _verify_wake(captured, speaker_lock, bridge_meta_cache, np):
                        continue

                    last_wake_at = time.monotonic()
                    wake_score = _wake_score_db(captured, noise_floor, np)
                    _log(f"Uyandırma algılandı ({phrase!r}, puan={wake_score}): {command_text!r}")

                    # Tek nefeste komut geldiyse hemen ilet (önce hangi cihazın cevap vereceği sorulur).
                    if command_text:
                        reached, granted = _post_bridge_wake_ex(
                            _command_payload(command_text, captured, has_wake=True, score=wake_score)
                        )
                        if not reached:
                            _play_wake_chime()
                            _open_deep_link(command_text)
                        elif granted:
                            _play_wake_chime()
                        else:
                            _log("Başka cihaz daha net duydu; Mac sessiz kaldı")
                        continue

                    # Yalın "Hey Sovra": önce hangi cihazın cevap vereceği sorulur; Mac kaybettiyse
                    # ses çalmaz, medyayı kısmaz ve dinlemez (telefon/saat cevap veriyor).
                    bridge_reached, wake_granted = _post_bridge_wake_ex(
                        {
                            "source": "daemon",
                            "phase": "listening",
                            "daemonCapturing": True,
                            "score": wake_score,
                        }
                    )
                    if bridge_reached and not wake_granted:
                        _log("Başka cihaz daha net duydu; Mac dinlemeye geçmedi")
                        continue

                    # İki aşamalı dinleme (aynı açık mikrofon akışından takip komutu).
                    _, _, fresh_duck = _read_bridge_meta(bridge_meta_cache, force=True)
                    duck_state: dict[str, int | bool] | None = None
                    try:
                        if fresh_duck:
                            duck_state = _duck_macos_media()
                        if not seed:
                            _play_wake_chime()
                        if not bridge_reached:
                            _open_deep_link(phase="listening")

                        # Komut yazıya dökülemezse (boş çözüm ya da yalnız tekrar "Hey Sovra")
                        # hemen vazgeçme: bir kez daha dinle.
                        wake_peak = _peak_rms(captured, np)
                        followup_cmd = ""
                        stream_ok = True
                        for _ in range(2):
                            followup_frames, noise_floor, stream_ok = _capture_followup_command(
                                audio_proc,
                                np,
                                noise_floor,
                                bridge_meta_cache,
                                wake_peak_rms=wake_peak,
                                seed=seed,
                                caption=_Caption(recognizer, hotwords_encoded, np) if bridge_reached else None,
                            )
                            if not stream_ok or len(followup_frames) < 4:
                                break
                            _, fresh_hw, _ = _read_bridge_meta(bridge_meta_cache, force=True)
                            if fresh_hw:
                                refresh_hotwords(fresh_hw)
                            try:
                                followup_raw = _decode_utterance(
                                    recognizer, hotwords_encoded, followup_frames, np
                                )
                            except Exception as exc:
                                _log(f"Takip komutu çözümleme hatası: {exc}")
                                followup_raw = ""
                            if followup_raw:
                                re_matched, re_tail, _ = detect_hey_sovra_wake(followup_raw)
                                followup_cmd = re_tail if re_matched else followup_raw.strip()
                            if followup_cmd:
                                break
                            seed = None
                            _log(
                                f"Takip sesi anlaşılamadı ({len(followup_frames)} kare, "
                                f"çözüm={followup_raw!r}); yeniden dinleniyor"
                            )
                    finally:
                        _restore_macos_media(duck_state)

                    if not stream_ok:
                        if bridge_reached:
                            _post_bridge_wake({"source": "daemon", "phase": "cancelled"})
                        break

                    last_wake_at = time.monotonic()
                    if followup_cmd:
                        _log(f"Takip komutu algılandı: {followup_cmd!r}")
                        if not _post_bridge_wake(
                            _command_payload(followup_cmd, followup_frames, has_wake=bool(seed))
                        ):
                            _open_deep_link(followup_cmd)
                    else:
                        _log("Takip komutu gelmedi, dinleme iptal ediliyor")
                        if bridge_reached:
                            _post_bridge_wake({"source": "daemon", "phase": "cancelled"})
        finally:
            try:
                audio_proc.terminate()
                audio_proc.wait(timeout=2)
            except Exception:
                try:
                    audio_proc.kill()
                    audio_proc.wait(timeout=1)
                except Exception:
                    pass

        if not _STOP:
            time.sleep(1.5)

    _log("Hey Sovra arka plan dinleyicisi durduruldu")
    return 0


if __name__ == "__main__":
    sys.exit(run_daemon())
