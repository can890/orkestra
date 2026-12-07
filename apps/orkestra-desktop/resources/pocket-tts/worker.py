#!/usr/bin/env python3
"""Sovra embedded Pocket TTS Turkish worker (JSONL over stdin/stdout).

Runs locally on Mac CPU using wite-tech/pocket-tts-turkish with fixed seed for
consistent timbre across multi-sentence summaries, Turkish tech pronunciation
normalization, and lameenc MP3 encoding (with lossless WAV fallback).
"""

import base64
import io
import json
import os
import sys
import threading
import wave

real_stdout = sys.stdout
sys.stdout = sys.stderr

MODEL_SOURCE = os.environ.get("SOVRA_POCKET_TTS_MODEL", "wite-tech/pocket-tts-turkish")
DEFAULT_VOICE = os.environ.get("SOVRA_POCKET_TTS_VOICE", "female_2")
DEFAULT_EMOTION = os.environ.get("SOVRA_POCKET_TTS_EMOTION", "sakin")
THREADS = max(1, min(8, int(os.environ.get("SOVRA_POCKET_TTS_THREADS", str(min(6, os.cpu_count() or 4))))))
FIXED_SEED = 42

PRONUNCIATIONS = {
    "AI": "yapay zeka",
    "API": "ey pi ay",
    "UI": "yu ay",
    "UX": "yu iks",
    "URL": "adres",
    "SSH": "es es eyç",
    "GitHub": "githab",
    "TypeScript": "taypskript",
    "JavaScript": "cavaskript",
    "Python": "payton",
    "macOS": "mek o es",
    "Mac": "mek",
    "Huawei": "huavey",
    "Claude": "klod",
    "Gemini": "cemini",
    "Codex": "kodeks",
    "Docker": "dokır",
    "JSON": "ceysın",
    "SQL": "es kü el",
    "TTS": "seslendirme",
    "STT": "dikte",
    "MCP": "em si pi",
    "3D": "üç boyutlu",
    "3d": "üç boyutlu",
    "360°": "üç yüz altmış derece",
    "WhatsApp": "Vatsap",
    "Sovra": "Sovra",
    "Orkestra": "Orkestra",
}

_write_lock = threading.Lock()
_tts = None
_np = None
_lameenc = None


def emit(obj):
    line = json.dumps(obj, ensure_ascii=False) + "\n"
    with _write_lock:
        real_stdout.write(line)
        real_stdout.flush()


def init_model():
    global _tts, _np, _lameenc
    if _tts is not None:
        return _tts
    import numpy as np
    import torch
    from pocket_tts_turkish import TurkishTTS

    torch.set_num_threads(THREADS)
    _np = np
    try:
        import lameenc
        _lameenc = lameenc
    except Exception:
        _lameenc = None

    tts = TurkishTTS.from_pretrained(MODEL_SOURCE, device="cpu", pronunciations=PRONUNCIATIONS)
    _tts = tts
    return _tts


def normalize_emotion(raw):
    if raw is None:
        return None
    val = str(raw).strip().lower()
    if val in ("", "neutral", "nötr", "none", "dogal", "doğal"):
        return None
    return val


def float_to_pcm16(arr):
    return (_np.clip(arr, -1.0, 1.0) * 32767.0).astype(_np.int16).tobytes()


def encode_audio(samples, sample_rate):
    pcm = float_to_pcm16(samples)
    if _lameenc is not None:
        enc = _lameenc.Encoder()
        enc.set_bit_rate(96)
        enc.set_in_sample_rate(sample_rate)
        enc.set_channels(1)
        enc.set_quality(5)
        out = bytearray()
        part = enc.encode(pcm)
        if part:
            out.extend(part)
        tail = enc.flush()
        if tail:
            out.extend(tail)
        if len(out) >= 128:
            return bytes(out), "audio/mpeg"

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue(), "audio/wav"


def handle_request(req):
    action = req.get("action") or "synthesize"
    tts = init_model()

    if action == "ping":
        return {
            "ok": True,
            "engine": "pocket-tts-turkish",
            "voices": list(tts.voices),
            "sampleRate": int(tts.sample_rate),
        }

    if action == "voices":
        return {
            "ok": True,
            "voices": list(tts.voices),
        }

    text = str(req.get("text") or "").strip()
    if not text:
        raise ValueError("Okunacak metin boş.")

    voice = str(req.get("voice") or DEFAULT_VOICE).strip() or DEFAULT_VOICE
    if voice not in tts.voices:
        voice = tts.default_voice

    emotion = normalize_emotion(req.get("emotion") if "emotion" in req else DEFAULT_EMOTION)
    audio = tts.generate(text, voice=voice, emotion=emotion, seed=FIXED_SEED)
    if audio is None or len(audio) == 0:
        raise RuntimeError("Ses üretilemedi (boş çıktı).")

    data, mime_type = encode_audio(audio, tts.sample_rate)
    duration_ms = int(round((len(audio) / float(tts.sample_rate)) * 1000))
    return {
        "ok": True,
        "audio": base64.b64encode(data).decode("ascii"),
        "mimeType": mime_type,
        "voice": voice,
        "emotion": emotion or "neutral",
        "durationMs": duration_ms,
    }


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = "unknown"
        try:
            req = json.loads(line)
            req_id = str(req.get("id") or "unknown")
            res = handle_request(req)
            res["id"] = req_id
            emit(res)
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)[:400]})


if __name__ == "__main__":
    main()
