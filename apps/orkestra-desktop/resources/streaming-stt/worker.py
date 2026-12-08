#!/usr/bin/env python3
"""
Sovra gömülü anlık Türkçe ses tanıma işçisi (sherpa-onnx + mihuai/turkish-stt-66m-v2 + damga).

Kalıcı stdin/stdout JSONL protokolüyle çalışır:
- ~68 MB int8 akışlı Zipformer transducer modeliyle CPU üzerinde gerçek zamanlı Türkçe tanıma (~8-12 ms/parça).
- Konuşma duraksamalarında cümleleri Damga ITN ile sayı, tarih, saat ve para biçimine çevirir.
- Sıfır ffmpeg bağımlılığı: doğrudan tarayıcıdan gelen 16 kHz mono Int16 PCM verisini işler.
"""

from __future__ import annotations

import base64
import json
import os
import re
import sys
import time
from pathlib import Path

# stdout yalnızca JSONL yanıtları için ayrılır; kütüphane günlükleri stderr'e yönlendirilir.
real_stdout = sys.stdout
sys.stdout = sys.stderr

MODEL_REPO = os.environ.get("SOVRA_STREAMING_STT_MODEL_REPO", "mihuai/turkish-stt-66m-v2")
MODEL_DIR = os.environ.get("SOVRA_STREAMING_STT_MODEL_DIR", "").strip()
THREADS = max(1, min(4, int(os.environ.get("SOVRA_STREAMING_STT_THREADS", "2"))))
SAMPLE_RATE = 16000

_rec = None
_itn = None
_np = None
_tokens_map: dict[str, int] | None = None
_token_list: list[str] = []
_model_root: str = ""
_sessions: dict[str, dict] = {}


def _resolve_model_files() -> dict[str, str]:
    global _model_root
    required = ("tokens.txt", "encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx")

    if MODEL_DIR:
        base = Path(MODEL_DIR)
        if all((base / name).is_file() for name in required):
            _model_root = str(base)
            return {name: str(base / name) for name in required}

    from huggingface_hub import hf_hub_download

    paths: dict[str, str] = {}
    for name in required:
        paths[name] = hf_hub_download(MODEL_REPO, name)
    try:
        hf_hub_download(MODEL_REPO, "config.json")
    except Exception:
        pass
    _model_root = str(Path(paths["tokens.txt"]).parent)
    return paths


def _load_tokens(tokens_path: str) -> None:
    global _tokens_map, _token_list
    mapping: dict[str, int] = {}
    with open(tokens_path, "r", encoding="utf-8") as fh:
        for line in fh:
            parts = line.rstrip("\r\n").split()
            if len(parts) >= 2:
                tok = parts[0]
                try:
                    mapping[tok] = int(parts[1])
                except ValueError:
                    pass
    _tokens_map = mapping
    _token_list = sorted(mapping.keys(), key=len, reverse=True)


def _tr_lower(text: str) -> str:
    return text.replace("İ", "i").replace("I", "ı").lower()


def _tokenize_hotword(phrase: str) -> str | None:
    """Metni tokens.txt BPE parçalarına çevirerek sherpa-onnx hotword satırı üretir."""
    if not _tokens_map:
        return None
    words = [w for w in re.split(r"\s+", phrase.strip()) if w]
    if not words:
        return None
    pieces: list[str] = []
    for word in words:
        lower_word = _tr_lower(word)
        # SentencePiece başlangıç boşluk imi (\u2581) + küçük/orijinal eşleşme dene.
        for candidate in (f"\u2581{word}", f"\u2581{lower_word}", f"\u2581{word.upper()}"):
            if candidate in _tokens_map:
                pieces.append(candidate)
                break
        else:
            rem = f"\u2581{lower_word}"
            matched_all = True
            while rem:
                found = None
                for length in range(min(len(rem), 16), 0, -1):
                    sub = rem[:length]
                    if sub in _tokens_map:
                        found = sub
                        break
                if found is None:
                    matched_all = False
                    break
                pieces.append(found)
                rem = rem[len(found) :]
            if not matched_all:
                return None
    return " ".join(pieces) if pieces else None


def _encode_hotwords(words: list[str] | None) -> str:
    if not words:
        return ""
    lines: list[str] = []
    seen: set[str] = set()
    for raw in words[:60]:
        cleaned = str(raw or "").strip()
        if len(cleaned) < 2:
            continue
        encoded = _tokenize_hotword(cleaned)
        if encoded and encoded not in seen:
            seen.add(encoded)
            lines.append(encoded)
    return "\n".join(lines)


def init_engine():
    global _rec, _itn, _np
    if _rec is not None:
        return _rec, _itn, _np

    import numpy as np
    import sherpa_onnx

    _np = np
    files = _resolve_model_files()
    _load_tokens(files["tokens.txt"])

    _rec = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=files["tokens.txt"],
        encoder=files["encoder.int8.onnx"],
        decoder=files["decoder.int8.onnx"],
        joiner=files["joiner.int8.onnx"],
        num_threads=THREADS,
        sample_rate=SAMPLE_RATE,
        feature_dim=80,
        decoding_method="modified_beam_search",
        max_active_paths=4,
        hotwords_score=1.6,
        enable_endpoint_detection=True,
        rule1_min_trailing_silence=2.4,
        rule2_min_trailing_silence=0.9,
        rule3_min_utterance_length=25,
    )

    try:
        from damga import InverseNormalizer

        _itn = InverseNormalizer()
    except Exception:
        _itn = None

    return _rec, _itn, _np


def _normalize_itn(text: str) -> str:
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned:
        return ""
    if _itn is not None:
        try:
            normalized = _itn.normalize(cleaned)
            if normalized and normalized.strip():
                cleaned = re.sub(r"\s+", " ", normalized.strip())
        except Exception:
            pass
    return cleaned


def _tr_capitalize_first(text: str) -> str:
    if not text:
        return text
    first = text[0]
    if first == "i":
        return "İ" + text[1:]
    if first == "ı":
        return "I" + text[1:]
    if first.islower():
        return first.upper() + text[1:]
    return text


def _join_segments(committed: list[str], partial: str) -> str:
    parts = [seg for seg in committed if seg]
    part = re.sub(r"\s+", " ", (partial or "").strip())
    if part:
        parts.append(part)
    joined = " ".join(parts).strip()
    return _tr_capitalize_first(joined) if joined else ""


def _create_stream_with_hotwords(rec, hotwords: list[str] | None):
    encoded = _encode_hotwords(hotwords)
    if encoded:
        try:
            return rec.create_stream(encoded)
        except Exception:
            pass
    return rec.create_stream()


def _decode_pcm16_b64(pcm_b64: str, np_mod):
    raw = base64.b64decode(pcm_b64)
    if len(raw) < 2:
        return np_mod.zeros(0, dtype=np_mod.float32)
    # 2 bayt katına hizala
    even_len = len(raw) - (len(raw) % 2)
    samples = np_mod.frombuffer(raw[:even_len], dtype=np_mod.int16).astype(np_mod.float32) / 32768.0
    return samples


def _prune_stale_sessions() -> None:
    now = time.monotonic()
    stale = [sid for sid, sess in _sessions.items() if now - sess["updatedAt"] > 600]
    for sid in stale:
        _sessions.pop(sid, None)


def handle_request(req: dict) -> dict:
    req_id = str(req.get("id") or "unknown")
    action = str(req.get("action") or "ping")
    rec, itn, np_mod = init_engine()

    if action == "ping":
        return {
            "id": req_id,
            "ok": True,
            "model": MODEL_REPO,
            "modelDir": _model_root,
            "sampleRate": SAMPLE_RATE,
            "damgaAvailable": itn is not None,
        }

    if action == "start_session":
        _prune_stale_sessions()
        session_id = str(req.get("sessionId") or "").strip()
        if not session_id:
            raise ValueError("sessionId gerekli.")
        hotwords = req.get("hotwords")
        hw_list = [str(w) for w in hotwords] if isinstance(hotwords, list) else None
        stream = _create_stream_with_hotwords(rec, hw_list)
        _sessions[session_id] = {
            "stream": stream,
            "committed": [],
            "updatedAt": time.monotonic(),
        }
        return {"id": req_id, "ok": True, "sessionId": session_id, "sampleRate": SAMPLE_RATE}

    if action == "feed_pcm":
        session_id = str(req.get("sessionId") or "").strip()
        sess = _sessions.get(session_id)
        if sess is None:
            raise ValueError("Dikte oturumu bulunamadı.")
        pcm_b64 = str(req.get("pcm16Base64") or "")
        sr = int(req.get("sampleRate") or SAMPLE_RATE)
        samples = _decode_pcm16_b64(pcm_b64, np_mod)
        stream = sess["stream"]
        if samples.size > 0:
            stream.accept_waveform(sr, samples)
            while rec.is_ready(stream):
                rec.decode_stream(stream)
        sess["updatedAt"] = time.monotonic()

        partial = rec.get_result(stream).strip()
        is_endpoint = bool(rec.is_endpoint(stream))
        if is_endpoint:
            if partial:
                sess["committed"].append(_normalize_itn(partial))
            rec.reset(stream)
            partial = ""

        # Canlı görünümde de sayıları akıcı göstermek için son parçaya hafif ITN uygula.
        live_partial = _normalize_itn(partial) if partial else ""
        text = _join_segments(sess["committed"], live_partial)
        return {
            "id": req_id,
            "ok": True,
            "text": text,
            "partial": live_partial,
            "isEndpoint": is_endpoint,
        }

    if action == "finish_session":
        session_id = str(req.get("sessionId") or "").strip()
        sess = _sessions.pop(session_id, None)
        if sess is None:
            return {"id": req_id, "ok": True, "text": "", "language": "tr"}
        stream = sess["stream"]
        tail = np_mod.zeros(int(0.45 * SAMPLE_RATE), dtype=np_mod.float32)
        stream.accept_waveform(SAMPLE_RATE, tail)
        stream.input_finished()
        while rec.is_ready(stream):
            rec.decode_stream(stream)
        remainder = rec.get_result(stream).strip()
        if remainder:
            sess["committed"].append(_normalize_itn(remainder))
        final_text = _join_segments(sess["committed"], "")
        return {"id": req_id, "ok": True, "text": final_text, "language": "tr"}

    if action == "cancel_session":
        session_id = str(req.get("sessionId") or "").strip()
        _sessions.pop(session_id, None)
        return {"id": req_id, "ok": True}

    if action == "transcribe_pcm":
        pcm_b64 = str(req.get("pcm16Base64") or "")
        sr = int(req.get("sampleRate") or SAMPLE_RATE)
        hotwords = req.get("hotwords")
        hw_list = [str(w) for w in hotwords] if isinstance(hotwords, list) else None
        samples = _decode_pcm16_b64(pcm_b64, np_mod)
        stream = _create_stream_with_hotwords(rec, hw_list)
        committed: list[str] = []
        step = max(1600, int(sr * 0.32))
        for offset in range(0, len(samples), step):
            chunk = samples[offset : offset + step]
            stream.accept_waveform(sr, chunk)
            while rec.is_ready(stream):
                rec.decode_stream(stream)
            if rec.is_endpoint(stream):
                seg = rec.get_result(stream).strip()
                if seg:
                    committed.append(_normalize_itn(seg))
                rec.reset(stream)
        tail = np_mod.zeros(int(0.45 * SAMPLE_RATE), dtype=np_mod.float32)
        stream.accept_waveform(SAMPLE_RATE, tail)
        stream.input_finished()
        while rec.is_ready(stream):
            rec.decode_stream(stream)
        rem = rec.get_result(stream).strip()
        if rem:
            committed.append(_normalize_itn(rem))
        return {
            "id": req_id,
            "ok": True,
            "text": _join_segments(committed, ""),
            "language": "tr",
        }

    raise ValueError(f"Bilinmeyen eylem: {action}")


def main() -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = "unknown"
        try:
            req = json.loads(line)
            req_id = str(req.get("id") or "unknown")
            out = handle_request(req)
        except Exception as exc:
            out = {"id": req_id, "ok": False, "error": str(exc)[:400]}
        real_stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        real_stdout.flush()


if __name__ == "__main__":
    main()
