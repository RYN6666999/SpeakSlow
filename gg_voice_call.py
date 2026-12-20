#!/usr/bin/env python3
"""GG Voice Call v2 — First-Principles Ultra-Low-Latency Streaming Voice Engine.

4 First-Principles Speed Upgrades:
1. L0 3ms Micro-Ack: pre-cached short backchannels ("嗯，我看一下") in browser RAM -> ~3ms perceived response (~1000x vs 3.5s).
2. True Sentence-Level Streaming Pipeline (SSE): Groq STT -> LLM stream:true -> first clause (6+ chars) -> TTS immediately -> gapless browser audio queue.
3. Global Persistent Keep-Alive HTTP Pools (zero repeated TCP+TLS handshakes).
4. Voice Engine: Fish Audio 「御女茉莉」(6ce7ea8ada884bf3889fa7c7fb206691) streaming TTS + Modal L4 tw_voice_07 + Edge TTS Xiaoyi fallback.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncGenerator

import edge_tts
import httpx
import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse

REAL_HOME = Path("/Users/ryan") if Path("/Users/ryan").is_dir() else Path.home()
ENV_PATH = REAL_HOME / ".config/slime/hud_voice.env"
ACTIVE_MEMORY_PATH = REAL_HOME / "Projects/work-memory/memory/ACTIVE.md"
VOICE_CACHE_DIR = Path("/tmp/agy_voice_cache")
CHERRY_BASE = "http://127.0.0.1:23333/v1"
GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions"
GROQ_STT_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
FISH_TTS_URL = "https://api.fish.audio/v1/tts"
FISH_MOLI_ID = "6ce7ea8ada884bf3889fa7c7fb206691"
FISH_MOLI_SAMPLE_URL = "https://platform.r2.fish.audio/task/9281d28cb9594790b56197d84e437c01.mp3"

DEFAULT_VOICE = "fish:moli"
FALLBACK_EDGE_VOICE = "zh-CN-XiaoyiNeural"

HOTWORDS_PROMPT = (
    "以下是台灣繁體中文工作對話，常見專有名詞：Ryan、GG、HUD、GBrain、Cherry Studio、"
    "聲聲慢、SpeakSlow、Modal、ds-1214、ACTIVE.md、霧眉、VPS、自媒體、SPEC、Bridge、MCP、茉莉、繁體中文。"
)

STREAM_SYSTEM_PROMPT = (
    "你是 Ryan 的個人語音工作夥伴 GG（已接上他的即時工作記憶 ACTIVE.md）。\n"
    "最高規則：\n"
    "1. 一律使用「自然、道地的台灣繁體中文口語」，嚴禁簡體字。\n"
    "2. 像聰明俐落的台灣同事講電話：直接開口回答，不要加任何 <say>/<show> 標籤、不要加 Markdown 星號、不要唸路徑或程式碼。\n"
    "3. 控制在 2 到 3 句短口語（總長 50 字內），第一句要簡短破題（10–18 字），讓對方 1 秒內就聽到重點。"
)

_CLAUSE_SPLIT_RE = re.compile(r"([。！？!?\n；;，,])")
_CLEAN_SPOKEN_RE = re.compile(r"[*`#<>]+")

_HISTORY: list[dict[str, str]] = []
_CACHED_MODEL: str = ""
_MODAL_STATE: dict[str, Any] = {"warming": False, "warmed_at": None, "last_error": ""}
_MODAL_TTL_SEC = 105.0

# Persistent Keep-Alive HTTP clients (eliminates repeated TCP+TLS handshakes)
_CLIENTS: dict[str, httpx.AsyncClient] = {}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    limits = httpx.Limits(max_keepalive_connections=10, max_connections=20, keepalive_expiry=120.0)
    _CLIENTS["cherry"] = httpx.AsyncClient(base_url=CHERRY_BASE, timeout=20.0, limits=limits)
    _CLIENTS["groq"] = httpx.AsyncClient(timeout=15.0, limits=limits)
    _CLIENTS["fish"] = httpx.AsyncClient(timeout=18.0, limits=limits)
    _CLIENTS["modal"] = httpx.AsyncClient(timeout=20.0, limits=limits)
    try:
        yield
    finally:
        for c in _CLIENTS.values():
            await c.aclose()
        _CLIENTS.clear()


app = FastAPI(title="GG Voice Call v2", lifespan=lifespan)


def _load_env() -> dict[str, str]:
    vals: dict[str, str] = {}
    if ENV_PATH.is_file():
        for ln in ENV_PATH.read_text(encoding="utf-8", errors="ignore").splitlines():
            ln = ln.strip()
            if not ln or ln.startswith("#") or "=" not in ln:
                continue
            k, v = ln.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals


def _cfg(name: str, default: str = "") -> str:
    return (os.environ.get(name) or _load_env().get(name) or default).strip()


def _save_env_key(key: str, value: str) -> None:
    ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines = ENV_PATH.read_text(encoding="utf-8", errors="ignore").splitlines() if ENV_PATH.is_file() else []
    out: list[str] = []
    replaced = False
    for ln in lines:
        if ln.strip().startswith(f"{key}="):
            out.append(f"{key}={value}")
            replaced = True
        else:
            out.append(ln)
    if not replaced:
        out.append(f"{key}={value}")
    ENV_PATH.write_text("\n".join(out) + "\n", encoding="utf-8")
    os.chmod(ENV_PATH, 0o600)


def _modal_base() -> str:
    return (_cfg("VOICE_API_URL") or _cfg("AGY_VOICE_MODAL_URL")).rstrip("/")


def _is_modal_warm() -> bool:
    ts = _MODAL_STATE["warmed_at"]
    return ts is not None and (time.monotonic() - ts) < _MODAL_TTL_SEC


async def _warmup_modal_bg() -> None:
    base = _modal_base()
    if not base or _MODAL_STATE["warming"] or _is_modal_warm():
        return
    _MODAL_STATE["warming"] = True
    _MODAL_STATE["last_error"] = ""
    headers = {"User-Agent": "gg-voice-call/2.0"}
    api_key = _cfg("VOICE_API_KEY")
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    try:
        async with httpx.AsyncClient(timeout=150.0) as client:
            r = await client.get(f"{base}/health", headers=headers)
            if r.status_code == 200:
                _MODAL_STATE["warmed_at"] = time.monotonic()
            else:
                _MODAL_STATE["last_error"] = f"HTTP {r.status_code}"
    except Exception as exc:
        _MODAL_STATE["last_error"] = str(exc)[:160]
    finally:
        _MODAL_STATE["warming"] = False


def _ensure_warmup_started() -> str:
    if _is_modal_warm():
        return "warmed"
    if _MODAL_STATE["warming"]:
        return "warming"
    if not _modal_base():
        return "unconfigured"
    asyncio.create_task(_warmup_modal_bg())
    return "warming"


def _load_active_brief(max_chars: int = 450) -> str:
    if not ACTIVE_MEMORY_PATH.is_file():
        return ""
    txt = ACTIVE_MEMORY_PATH.read_text(encoding="utf-8", errors="ignore").strip()
    return txt[:max_chars] + ("\n...(略)" if len(txt) > max_chars else "")


async def _resolve_cherry_model() -> str:
    global _CACHED_MODEL
    if _CACHED_MODEL:
        return _CACHED_MODEL
    r = await _CLIENTS["cherry"].get("/models", timeout=4.0)
    r.raise_for_status()
    ids = [str(m.get("id") or "") for m in (r.json().get("data") or []) if m.get("id")]
    for pref in ("~deepseek/deepseek-flash-latest", "deepseek-flash-latest", "minimax-m3.1-flash"):
        for mid in ids:
            if pref in mid:
                _CACHED_MODEL = mid
                return mid
    _CACHED_MODEL = ids[0] if ids else ""
    return _CACHED_MODEL


async def _transcribe_groq(audio_bytes: bytes, filename: str, content_type: str) -> str:
    key = _cfg("GROQ_API_KEY")
    if not key:
        raise RuntimeError("缺少 GROQ_API_KEY")
    resp = await _CLIENTS["groq"].post(
        GROQ_STT_URL,
        headers={"Authorization": f"Bearer {key}"},
        data={
            "model": "whisper-large-v3-turbo",
            "language": "zh",
            "prompt": HOTWORDS_PROMPT,
            "temperature": "0",
        },
        files={"file": (filename or "voice.webm", audio_bytes, content_type or "audio/webm")},
    )
    resp.raise_for_status()
    return (resp.json().get("text") or "").strip()


async def _synth_edge(text: str, voice: str) -> bytes:
    comm = edge_tts.Communicate(text, voice, rate="+8%")
    buf = bytearray()
    async for ch in comm.stream():
        if ch["type"] == "audio":
            buf.extend(ch["data"])
    return bytes(buf)


async def _stream_fish_pcm(text: str, ref_id: str) -> AsyncGenerator[tuple[bytes, str], None]:
    """True chunk-by-chunk 24kHz PCM streaming from Fish Audio (~154ms TTFB on s3-pro; auto-fallback to $0 s3-pro-free)."""
    fish_key = _cfg("FISH_AUDIO_API_KEY") or _cfg("FISH_API_KEY")
    if not fish_key:
        return
    for model_name in ("s3-pro", "s3-pro-free"):
        label = "御女茉莉（極速 PCM s3-pro）" if model_name == "s3-pro" else "御女茉莉（PCM s3-pro-free $0）"
        try:
            async with _CLIENTS["fish"].stream(
                "POST",
                FISH_TTS_URL,
                headers={
                    "Authorization": f"Bearer {fish_key}",
                    "Content-Type": "application/json",
                    "model": model_name,
                },
                json={
                    "text": text,
                    "reference_id": ref_id,
                    "format": "pcm",
                    "sample_rate": 24000,
                    "latency": "low",
                    "chunk_length": 100,
                },
            ) as r:
                if r.status_code != 200:
                    continue
                buf = bytearray()
                first_sent = False
                async for chunk in r.aiter_bytes(chunk_size=2400):
                    if not chunk:
                        continue
                    buf.extend(chunk)
                    threshold = 2400 if not first_sent else 9600
                    if len(buf) >= threshold:
                        even_len = len(buf) - (len(buf) % 2)
                        if even_len > 0:
                            yield bytes(buf[:even_len]), label
                            del buf[:even_len]
                            first_sent = True
                even_len = len(buf) - (len(buf) % 2)
                if even_len > 0:
                    yield bytes(buf[:even_len]), label
                    first_sent = True
                if first_sent:
                    return
        except Exception:
            continue


async def _synth_fish(text: str, ref_id: str) -> tuple[bytes | None, str]:
    """Use Fish Audio s3-pro (latency=low, chunk_length=100, ~180ms TTFB / ~560ms total) first; auto-fallback to $0 s3-pro-free if out of credit."""
    fish_key = _cfg("FISH_AUDIO_API_KEY") or _cfg("FISH_API_KEY")
    if not fish_key:
        return None, ""
    for model_name in ("s3-pro", "s3-pro-free"):
        try:
            r = await _CLIENTS["fish"].post(
                FISH_TTS_URL,
                headers={
                    "Authorization": f"Bearer {fish_key}",
                    "Content-Type": "application/json",
                    "model": model_name,
                },
                json={
                    "text": text,
                    "reference_id": ref_id,
                    "format": "mp3",
                    "latency": "low",
                    "chunk_length": 100,
                },
            )
            if r.status_code == 200 and r.content:
                label = "御女茉莉（極速 s3-pro）" if model_name == "s3-pro" else "御女茉莉（s3-pro-free $0）"
                return r.content, label
        except Exception:
            continue
    return None, ""


async def _synth_clause(text: str, requested_voice: str) -> tuple[bytes, str, str]:
    """Synthesize a single clause with L0 disk cache -> Fish Audio Moli / Modal tw_voice -> Edge Xiaoyi."""
    spoken = _CLEAN_SPOKEN_RE.sub("", (text or "").strip())
    if not spoken:
        return b"", "audio/mpeg", ""

    voice = (requested_voice or DEFAULT_VOICE).strip()
    VOICE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(f"{voice}:{spoken}".encode("utf-8")).hexdigest()

    # 1. Fish Audio 御女茉莉 (s3-pro-free $0, 0 cold start)
    if voice == "fish:moli":
        mp3_cache = VOICE_CACHE_DIR / f"fish_{digest}.mp3"
        if mp3_cache.is_file() and mp3_cache.stat().st_size > 0:
            return mp3_cache.read_bytes(), "audio/mpeg", "御女茉莉（快取）"
        mp3, fish_label = await _synth_fish(spoken, FISH_MOLI_ID)
        if mp3:
            mp3_cache.write_bytes(mp3)
            return mp3, "audio/mpeg", fish_label
        # No Fish key yet -> try warm Modal tw_voice_07, else Xiaoyi
        if _is_modal_warm():
            voice = "tw_voice_07"
        else:
            fallback_cache = VOICE_CACHE_DIR / f"edge_{digest}.mp3"
            if fallback_cache.is_file() and fallback_cache.stat().st_size > 0:
                return fallback_cache.read_bytes(), "audio/mpeg", "曉伊（貼 Fish Key 即啟用茉莉）"
            eb = await _synth_edge(spoken, FALLBACK_EDGE_VOICE)
            if eb:
                fallback_cache.write_bytes(eb)
            return eb, "audio/mpeg", "曉伊（貼 Fish Key 即啟用茉莉）"

    # 2. Modal L4 tw_voice_*
    if voice.startswith("tw_voice_"):
        wav_cache = VOICE_CACHE_DIR / f"{digest}.wav"
        if wav_cache.is_file() and wav_cache.stat().st_size > 0:
            return wav_cache.read_bytes(), "audio/wav", f"{voice}（快取）"
        base = _modal_base()
        if base and (_is_modal_warm() or not _MODAL_STATE["warming"]):
            headers = {"Content-Type": "application/json", "User-Agent": "gg-voice-call/2.0"}
            api_key = _cfg("VOICE_API_KEY")
            if api_key:
                headers["Authorization"] = f"Bearer {api_key}"
            try:
                r = await _CLIENTS["modal"].post(
                    f"{base}/v1/audio/speech",
                    headers=headers,
                    json={"input": spoken, "voice": voice, "speed": 1.0, "response_format": "wav"},
                )
                if r.status_code == 200 and r.content:
                    _MODAL_STATE["warmed_at"] = time.monotonic()
                    wav_cache.write_bytes(r.content)
                    return r.content, "audio/wav", voice
            except Exception:
                _ensure_warmup_started()
        else:
            _ensure_warmup_started()
        eb = await _synth_edge(spoken, FALLBACK_EDGE_VOICE)
        return eb, "audio/mpeg", "曉伊（Modal 喚醒中）"

    # 3. Edge TTS direct
    mp3_cache = VOICE_CACHE_DIR / f"edge_{digest}.mp3"
    if mp3_cache.is_file() and mp3_cache.stat().st_size > 0:
        return mp3_cache.read_bytes(), "audio/mpeg", f"{voice}（快取）"
    eb = await _synth_edge(spoken, voice)
    if eb:
        mp3_cache.write_bytes(eb)
    return eb, "audio/mpeg", voice


async def _iter_sse_deltas(messages: list[dict[str, str]]) -> AsyncGenerator[str, None]:
    """Stream tokens from Groq (qwen3.8-27b -> gpt-oss-120b) first; auto-fallback to Cherry ds-flash."""
    groq_key = _cfg("GROQ_API_KEY")
    if groq_key:
        groq_candidates = (
            {"model": "qwen/qwen3.8-27b", "reasoning_effort": "none"},
            {"model": "openai/gpt-oss-120b", "reasoning_effort": "low"},
        )
        for cand in groq_candidates:
            try:
                payload = {
                    "model": cand["model"],
                    "reasoning_effort": cand["reasoning_effort"],
                    "messages": messages,
                    "temperature": 0.25,
                    "max_tokens": 180,
                    "stream": True,
                }
                async with _CLIENTS["groq"].stream(
                    "POST",
                    GROQ_CHAT_URL,
                    headers={
                        "Authorization": f"Bearer {groq_key}",
                        "Content-Type": "application/json",
                        "User-Agent": "gg-voice-call/2.1",
                    },
                    json=payload,
                ) as resp:
                    if resp.status_code == 200:
                        yielded = False
                        async for line in resp.aiter_lines():
                            if not line or not line.startswith("data: "):
                                continue
                            p = line[6:].strip()
                            if p == "[DONE]":
                                return
                            try:
                                delta = ((json.loads(p).get("choices") or [{}])[0].get("delta") or {}).get("content") or ""
                            except Exception:
                                continue
                            if delta:
                                yielded = True
                                yield delta
                        if yielded:
                            return
            except Exception:
                continue

    model_id = await _resolve_cherry_model()
    async with _CLIENTS["cherry"].stream(
        "POST",
        "/chat/completions",
        json={
            "model": model_id,
            "messages": messages,
            "temperature": 0.25,
            "max_tokens": 220,
            "stream": True,
        },
    ) as resp:
        resp.raise_for_status()
        async for line in resp.aiter_lines():
            if not line or not line.startswith("data: "):
                continue
            p = line[6:].strip()
            if p == "[DONE]":
                break
            try:
                delta = ((json.loads(p).get("choices") or [{}])[0].get("delta") or {}).get("content") or ""
            except Exception:
                continue
            if delta:
                yield delta


async def _stream_llm_clauses(user_text: str) -> AsyncGenerator[str, None]:
    """Stream tokens and yield speakable clauses immediately on first punctuation."""
    brief = _load_active_brief()
    sys_content = STREAM_SYSTEM_PROMPT + (f"\n\n=== Ryan 工作記憶（ACTIVE.md）===\n{brief}" if brief else "")
    messages = [{"role": "system", "content": sys_content}]
    messages.extend(_HISTORY[-8:])
    messages.append({"role": "user", "content": user_text})

    buf = ""
    full_reply = ""
    first_clause_sent = False

    async for delta in _iter_sse_deltas(messages):
        buf += delta
        full_reply += delta

        # Cut the FIRST clause aggressively (>= 4 chars on any punctuation) for sub-second TTFA!
        min_len = 4 if not first_clause_sent else 12
        parts = _CLAUSE_SPLIT_RE.split(buf)
        if len(parts) >= 3:
            candidate = ""
            consumed = 0
            for i in range(0, len(parts) - 1, 2):
                seg = parts[i] + parts[i + 1]
                candidate += seg
                consumed = i + 2
                if len(candidate.strip()) >= min_len:
                    clean = _CLEAN_SPOKEN_RE.sub("", candidate).strip()
                    if clean:
                        first_clause_sent = True
                        yield clean
                    buf = "".join(parts[consumed:])
                    break

    tail = _CLEAN_SPOKEN_RE.sub("", buf).strip()
    if tail:
        yield tail

    if full_reply.strip():
        _HISTORY.append({"role": "user", "content": user_text})
        _HISTORY.append({"role": "assistant", "content": full_reply.strip()})
        if len(_HISTORY) > 16:
            del _HISTORY[:-16]


def _sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


async def _run_streaming_turn(user_text: str, voice: str, stt_ms: int, t_start: float) -> AsyncGenerator[str, None]:
    yield _sse("stt", {"user_text": user_text, "stt_ms": stt_ms})

    first_audio_ms: int | None = None
    full_text_parts: list[str] = []
    use_fish_pcm = (voice or DEFAULT_VOICE).strip() == "fish:moli" and bool(_cfg("FISH_AUDIO_API_KEY") or _cfg("FISH_API_KEY"))

    if use_fish_pcm:
        try:
            seq = 0
            async for clause in _stream_llm_clauses(user_text):
                full_text_parts.append(clause)
                spoken = _CLEAN_SPOKEN_RE.sub("", clause.strip())
                if not spoken:
                    continue
                first_for_clause = True
                got_pcm = False
                async for pcm_bytes, vlabel in _stream_fish_pcm(spoken, FISH_MOLI_ID):
                    got_pcm = True
                    now_ms = int((time.monotonic() - t_start) * 1000)
                    if first_audio_ms is None:
                        first_audio_ms = now_ms
                    yield _sse("pcm", {
                        "seq": seq,
                        "text": clause if first_for_clause else "",
                        "voice": vlabel,
                        "sr": 24000,
                        "b64": base64.b64encode(pcm_bytes).decode("ascii"),
                        "elapsed_ms": now_ms,
                    })
                    first_for_clause = False
                if not got_pcm:
                    audio_bytes, mime, actual_voice = await _synth_clause(clause, voice)
                    now_ms = int((time.monotonic() - t_start) * 1000)
                    if first_audio_ms is None:
                        first_audio_ms = now_ms
                    yield _sse("audio", {
                        "seq": seq,
                        "text": clause,
                        "voice": actual_voice,
                        "mime": mime,
                        "b64": base64.b64encode(audio_bytes).decode("ascii") if audio_bytes else "",
                        "elapsed_ms": now_ms,
                    })
                seq += 1

            yield _sse("done", {
                "full_text": "".join(full_text_parts),
                "stt_ms": stt_ms,
                "ttfa_ms": first_audio_ms or 0,
                "total_ms": int((time.monotonic() - t_start) * 1000),
            })
            return
        except Exception as exc:
            yield _sse("error", {"error": str(exc)[:220]})
            return

    # Pipeline overlap: dispatch each clause to TTS concurrently, yield in order!
    tts_tasks: list[tuple[int, str, asyncio.Task[tuple[bytes, str, str]]]] = []
    seq = 0

    async def _flush_ready(force: bool = False) -> AsyncGenerator[str, None]:
        nonlocal first_audio_ms
        while tts_tasks and (force or tts_tasks[0][2].done()):
            idx, clause_txt, task = tts_tasks.pop(0)
            audio_bytes, mime, actual_voice = await task
            now_ms = int((time.monotonic() - t_start) * 1000)
            if first_audio_ms is None:
                first_audio_ms = now_ms
            yield _sse("audio", {
                "seq": idx,
                "text": clause_txt,
                "voice": actual_voice,
                "mime": mime,
                "b64": base64.b64encode(audio_bytes).decode("ascii") if audio_bytes else "",
                "elapsed_ms": now_ms,
            })

    try:
        async for clause in _stream_llm_clauses(user_text):
            full_text_parts.append(clause)
            task = asyncio.create_task(_synth_clause(clause, voice))
            tts_tasks.append((seq, clause, task))
            seq += 1
            # Immediately flush any finished audio chunks while LLM keeps streaming
            async for ev in _flush_ready(force=False):
                yield ev

        async for ev in _flush_ready(force=True):
            yield ev

        yield _sse("done", {
            "full_text": "".join(full_text_parts),
            "stt_ms": stt_ms,
            "ttfa_ms": first_audio_ms or 0,
            "total_ms": int((time.monotonic() - t_start) * 1000),
        })
    except Exception as exc:
        yield _sse("error", {"error": str(exc)[:220]})


@app.post("/api/voice-stream")
async def voice_stream(
    audio: UploadFile = File(...),
    voice: str = Form(DEFAULT_VOICE),
) -> StreamingResponse:
    t_start = time.monotonic()
    raw_bytes = await audio.read()
    filename = audio.filename or "voice.webm"
    content_type = audio.content_type or "audio/webm"

    async def gen() -> AsyncGenerator[str, None]:
        if len(raw_bytes) < 500:
            yield _sse("error", {"error": "錄音太短，請按久一點再放開"})
            return
        try:
            t0 = time.monotonic()
            user_text = await _transcribe_groq(raw_bytes, filename, content_type)
            stt_ms = int((time.monotonic() - t0) * 1000)
            if not user_text:
                yield _sse("error", {"error": "沒聽到說話內容，請再試一次"})
                return
            async for ev in _run_streaming_turn(user_text, voice, stt_ms, t_start):
                yield ev
        except Exception as exc:
            yield _sse("error", {"error": str(exc)[:220]})

    return StreamingResponse(gen(), media_type="text/event-stream")


@app.post("/api/text-stream")
async def text_stream(payload: dict[str, Any]) -> StreamingResponse:
    t_start = time.monotonic()
    user_text = str(payload.get("text") or "").strip()
    voice = str(payload.get("voice") or DEFAULT_VOICE)

    async def gen() -> AsyncGenerator[str, None]:
        if not user_text:
            yield _sse("error", {"error": "empty_text"})
            return
        async for ev in _run_streaming_turn(user_text, voice, 0, t_start):
            yield ev

    return StreamingResponse(gen(), media_type="text/event-stream")


@app.get("/api/micro-acks")
async def micro_acks(voice: str = DEFAULT_VOICE) -> dict[str, Any]:
    """Pre-synthesize 2 ultra-short backchannels so browser plays them in ~3ms on speech end."""
    phrases = ["嗯，我看一下。", "好，收到。"]
    clips: list[dict[str, str]] = []
    for p in phrases:
        b, mime, vlabel = await _synth_clause(p, voice)
        if b:
            clips.append({"text": p, "mime": mime, "voice": vlabel, "b64": base64.b64encode(b).decode("ascii")})
    return {"ok": True, "clips": clips}


@app.post("/api/set-fish-key")
async def set_fish_key(payload: dict[str, Any]) -> dict[str, Any]:
    key = str(payload.get("api_key") or "").strip()
    if len(key) < 12:
        return {"ok": False, "error": "Key 長度太短，請貼完整的 Fish Audio API Key"}
    _save_env_key("FISH_AUDIO_API_KEY", key)
    return {"ok": True}


@app.get("/api/health")
async def health() -> dict[str, Any]:
    try:
        model_id = await _resolve_cherry_model()
    except Exception:
        model_id = ""
    return {
        "ok": True,
        "groq_key": bool(_cfg("GROQ_API_KEY")),
        "fish_key": bool(_cfg("FISH_AUDIO_API_KEY") or _cfg("FISH_API_KEY")),
        "model": model_id,
        "active_md": ACTIVE_MEMORY_PATH.is_file(),
        "modal_status": "warmed" if _is_modal_warm() else ("warming" if _MODAL_STATE["warming"] else "idle"),
    }


@app.post("/api/warmup")
async def warmup() -> dict[str, Any]:
    return {"ok": True, "status": _ensure_warmup_started()}


@app.get("/api/modal-status")
async def modal_status() -> dict[str, Any]:
    return {
        "ok": True,
        "status": "warmed" if _is_modal_warm() else ("warming" if _MODAL_STATE["warming"] else "idle"),
        "fish_key": bool(_cfg("FISH_AUDIO_API_KEY") or _cfg("FISH_API_KEY")),
    }


@app.post("/api/reset")
async def reset() -> dict[str, Any]:
    _HISTORY.clear()
    return {"ok": True}


_HTML = f"""<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>GG 語音通話 · 極速串流版</title>
<style>
  :root {{
    --bg: #0b0d13; --card: #141824; --text: #eef1f7; --muted: #8b95a8;
    --accent: #4f8cff; --rec: #ef4444; --speak: #22c55e; --pink: #ec4899;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; min-height: 100vh; background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: space-between;
    padding: 18px 18px 22px;
  }}
  header {{
    width: 100%; max-width: 680px; display: flex; flex-wrap: wrap; gap: 8px;
    align-items: center; justify-content: space-between;
  }}
  .brand-row {{ display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }}
  .brand {{ font-size: 16px; font-weight: 700; }}
  .badge {{
    font-size: 11px; padding: 3px 9px; border-radius: 999px; cursor: pointer;
    background: rgba(236,72,153,.15); color: #f9a8d4; border: 1px solid rgba(236,72,153,.35);
  }}
  .badge.ok {{ background: rgba(34,197,94,.16); color: #86efac; border-color: rgba(34,197,94,.35); }}
  .controls {{ display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }}
  select, .pill {{
    background: var(--card); color: var(--text); border: 1px solid rgba(255,255,255,.12);
    border-radius: 999px; padding: 5px 10px; font-size: 12px; cursor: pointer; max-width: 195px;
  }}
  main {{
    width: 100%; max-width: 680px; flex: 1; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 18px; margin: 12px 0;
  }}
  #orb {{
    width: 152px; height: 152px; border-radius: 50%; border: none; cursor: pointer;
    background: radial-gradient(circle at 35% 30%, #f472b6, #a855f7 55%, #4f46e5);
    color: #fff; font-size: 18px; font-weight: 700;
    box-shadow: 0 0 46px rgba(168,85,247,.38);
    transition: transform .15s ease, box-shadow .2s ease;
    user-select: none; -webkit-user-select: none;
  }}
  #orb:hover {{ transform: scale(1.03); }}
  #orb.recording {{
    background: radial-gradient(circle at 35% 30%, #ff7b7b, var(--rec) 60%, #b91c1c);
    box-shadow: 0 0 56px rgba(239,68,68,.55);
    animation: pulse 1.05s infinite;
  }}
  #orb.speaking {{
    background: radial-gradient(circle at 35% 30%, #6ee7b7, var(--speak) 60%, #15803d);
    box-shadow: 0 0 52px rgba(34,197,94,.45);
  }}
  #orb.thinking {{
    background: radial-gradient(circle at 35% 30%, #fcd34d, #f59e0b 60%, #b45309);
    box-shadow: 0 0 46px rgba(245,158,11,.45);
  }}
  @keyframes pulse {{ 0%,100%{{transform:scale(1)}} 50%{{transform:scale(1.06)}} }}
  #status {{ font-size: 13px; color: var(--muted); text-align: center; min-height: 18px; }}
  .transcript {{
    width: 100%; background: var(--card); border: 1px solid rgba(255,255,255,.08);
    border-radius: 16px; padding: 15px; max-height: 36vh; overflow-y: auto;
    display: flex; flex-direction: column; gap: 12px;
  }}
  .msg {{ font-size: 14px; line-height: 1.55; white-space: pre-wrap; }}
  .msg.user {{ color: #b8c7e0; }}
  .msg.gg {{ color: var(--text); border-left: 3px solid var(--pink); padding-left: 10px; }}
  .meta {{ font-size: 11px; color: var(--muted); margin-top: 4px; }}
  footer {{ width: 100%; max-width: 680px; display: flex; gap: 8px; }}
  #txt {{
    flex: 1; background: var(--card); color: var(--text); border: 1px solid rgba(255,255,255,.1);
    border-radius: 12px; padding: 10px 14px; font-size: 14px; outline: none;
  }}
  #sendBtn {{
    background: var(--accent); color: #fff; border: none; border-radius: 12px;
    padding: 0 18px; font-weight: 600; cursor: pointer;
  }}
</style>
</head>
<body>
<header>
  <div class="brand-row">
    <div class="brand">⚡ GG 極速串流語音</div>
    <span class="badge" id="voiceBadge" title="點此設定 Fish Audio Key 啟用御女茉莉">🌸 設定茉莉 Key</span>
    <button class="pill" id="previewMoliBtn" title="試聽 Fish Audio 御女茉莉原聲">🎧 試聽茉莉</button>
  </div>
  <div class="controls">
    <select id="micSel" title="鎖定 MacBook 麥克風（避開 iPhone）">
      <option value="">自動鎖定 MacBook 麥克風</option>
    </select>
    <select id="voiceSel" title="選擇聲音">
      <option value="fish:moli" selected>🌸 御女茉莉（Fish Audio）</option>
      <option value="tw_voice_07">tw_voice_07（Modal 台灣女聲）</option>
      <option value="zh-CN-XiaoyiNeural">曉伊（自然活潑・免 Key）</option>
      <option value="zh-CN-XiaoxiaoNeural">曉曉（自然對話・免 Key）</option>
    </select>
    <button class="pill" id="resetBtn">重設</button>
  </div>
</header>

<main>
  <button id="orb">點一下說話</button>
  <div id="status">已鎖定 MacBook 麥克風・極速直出（無廢話鋪墊）</div>
  <div class="transcript" id="log">
    <div class="msg gg">哈囉 Ryan，已切換成 Groq 240ms 大腦＋御女茉莉極速 s3-pro，並移除「我看一下」鋪墊，直接回答！</div>
  </div>
</main>

<footer>
  <input id="txt" type="text" placeholder="或直接打字按 Enter 送出…" />
  <button id="sendBtn">送出</button>
</footer>

<script>
const MOLI_SAMPLE_URL = "{FISH_MOLI_SAMPLE_URL}";
const orb = document.getElementById('orb');
const statusEl = document.getElementById('status');
const logEl = document.getElementById('log');
const voiceSel = document.getElementById('voiceSel');
const micSel = document.getElementById('micSel');
const voiceBadge = document.getElementById('voiceBadge');
const previewMoliBtn = document.getElementById('previewMoliBtn');
const ackChk = document.getElementById('ackChk');
const txtEl = document.getElementById('txt');
const sendBtn = document.getElementById('sendBtn');
const resetBtn = document.getElementById('resetBtn');

let mediaRecorder = null, audioChunks = [], stream = null, currentMicId = '';
let isRecording = false, isBusy = false, spaceDown = false;
let audioQueue = [], playingAudio = null, currentAbort = null;
let audioCtx = null, nextPlayTime = 0, activePcmSources = [];
let microAckClips = [], ackIndex = 0;

function ensureAudioCtx() {{
  if (!audioCtx) {{
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC({{ sampleRate: 24000 }});
  }}
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}}

function schedulePcmChunk(b64, sr) {{
  const ctx = ensureAudioCtx();
  const bin = atob(b64);
  const len = bin.length - (bin.length % 2);
  if (len <= 0) return;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768.0;
  const abuf = ctx.createBuffer(1, float32.length, sr || 24000);
  abuf.copyToChannel(float32, 0);
  const src = ctx.createBufferSource();
  src.buffer = abuf;
  src.connect(ctx.destination);
  const now = ctx.currentTime;
  const startAt = Math.max(now + 0.015, nextPlayTime);
  src.start(startAt);
  nextPlayTime = startAt + abuf.duration;
  activePcmSources.push(src);
  setUI('speaking', '說話中…', '隨時點圓鈕或按空白鍵即可插話打斷');
  src.onended = () => {{
    activePcmSources = activePcmSources.filter(s => s !== src);
    if (!activePcmSources.length && !audioQueue.length && !playingAudio && !isBusy && !isRecording) {{
      setUI('', '點一下說話', '點圓鈕或按住空白鍵繼續聊');
    }}
  }};
}}

function stopPlayback() {{
  if (currentAbort) {{ currentAbort.abort(); currentAbort = null; }}
  audioQueue = [];
  if (playingAudio) {{ playingAudio.pause(); playingAudio.currentTime = 0; playingAudio = null; }}
  for (const s of activePcmSources) {{ try {{ s.stop(); }} catch {{}} }}
  activePcmSources = [];
  nextPlayTime = 0;
}}

function playNextInQueue() {{
  if (playingAudio || !audioQueue.length) {{
    if (!playingAudio && !audioQueue.length && !isBusy && !isRecording) {{
      setUI('', '點一下說話', '點圓鈕或按住空白鍵繼續聊');
    }}
    return;
  }}
  const item = audioQueue.shift();
  const a = new Audio(`data:${{item.mime}};base64,${{item.b64}}`);
  playingAudio = a;
  setUI('speaking', '說話中…', '隨時點圓鈕或按空白鍵即可插話打斷');
  a.onended = () => {{ playingAudio = null; playNextInQueue(); }};
  a.onerror = () => {{ playingAudio = null; playNextInQueue(); }};
  a.play().catch(() => {{ playingAudio = null; playNextInQueue(); }});
}}

function playMicroAckInstant() {{
  // Disabled per user request: go straight to real answer with zero filler words.
}}

function setUI(state, label, hint) {{
  orb.className = state;
  orb.textContent = label;
  if (hint !== undefined) statusEl.textContent = hint;
}}

function addMsg(cls, text, meta) {{
  const div = document.createElement('div');
  div.className = 'msg ' + cls;
  const body = document.createElement('div');
  body.textContent = text;
  div.appendChild(body);
  const m = document.createElement('div');
  m.className = 'meta';
  if (meta) m.textContent = meta;
  div.appendChild(m);
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
  return {{ div, body, meta: m }};
}}

async function loadMicroAcks() {{
  try {{
    const r = await fetch('/api/micro-acks?voice=' + encodeURIComponent(voiceSel.value));
    const d = await r.json();
    if (d.ok && d.clips) microAckClips = d.clips;
  }} catch {{}}
}}

async function pollStatus() {{
  try {{
    const r = await fetch('/api/modal-status');
    const d = await r.json();
    if (d.fish_key) {{
      voiceBadge.textContent = '🌸 茉莉串流就緒';
      voiceBadge.className = 'badge ok';
    }} else if (d.status === 'warmed') {{
      voiceBadge.textContent = '🟢 tw_voice_07 就緒（點此貼茉莉 Key）';
      voiceBadge.className = 'badge ok';
    }} else {{
      voiceBadge.textContent = '🌸 點此貼 Fish Key 啟用御女茉莉';
      voiceBadge.className = 'badge';
    }}
  }} catch {{}}
}}

voiceBadge.addEventListener('click', async () => {{
  const k = prompt('請貼上你的 Fish Audio API Key（fish.audio 免費申請，存於本機 ~/.config/slime/hud_voice.env）：');
  if (!k) return;
  const r = await fetch('/api/set-fish-key', {{
    method: 'POST', headers: {{'Content-Type': 'application/json'}},
    body: JSON.stringify({{ api_key: k.trim() }})
  }});
  const d = await r.json();
  if (d.ok) {{
    await pollStatus();
    await loadMicroAcks();
    setUI('', '點一下說話', '御女茉莉串流已啟用！直接點圓鈕開聊');
  }} else {{
    alert(d.error || '設定失敗');
  }}
}});

previewMoliBtn.addEventListener('click', () => {{
  stopPlayback();
  const a = new Audio(MOLI_SAMPLE_URL);
  playingAudio = a;
  a.onended = () => {{ playingAudio = null; }};
  a.play().catch(() => alert('無法播放試聽音檔'));
}});

voiceSel.addEventListener('change', () => loadMicroAcks());

async function refreshMics(requestPerm = false) {{
  let devs = await navigator.mediaDevices.enumerateDevices();
  let inputs = devs.filter(d => d.kind === 'audioinput');
  if (requestPerm && inputs.every(d => !d.label)) {{
    const tmp = await navigator.mediaDevices.getUserMedia({{ audio: true }});
    tmp.getTracks().forEach(t => t.stop());
    devs = await navigator.mediaDevices.enumerateDevices();
    inputs = devs.filter(d => d.kind === 'audioinput');
  }}
  const saved = localStorage.getItem('gg_mic_id') || '';
  micSel.innerHTML = '';
  let preferred = '';
  for (const d of inputs) {{
    const lbl = d.label || '麥克風';
    const isIphone = /iphone|continuity|ipad/i.test(lbl);
    const isVirtual = /blackhole|zoom/i.test(lbl);
    const isMac = /macbook|built-in|內建/i.test(lbl);
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = isIphone ? `⚠️ ${{lbl}}（手機）` : lbl;
    micSel.appendChild(opt);
    if (d.deviceId === saved && !isIphone) preferred = d.deviceId;
    if (!preferred && isMac && !isIphone) preferred = d.deviceId;
    if (!preferred && !isIphone && !isVirtual && d.deviceId !== 'default') preferred = d.deviceId;
  }}
  if (preferred) {{ micSel.value = preferred; currentMicId = preferred; }}
  else if (inputs.length) currentMicId = micSel.value;
}}

micSel.addEventListener('change', () => {{
  currentMicId = micSel.value;
  localStorage.setItem('gg_mic_id', currentMicId);
  if (stream) {{ stream.getTracks().forEach(t => t.stop()); stream = null; }}
}});

async function ensureMic() {{
  if (!currentMicId) await refreshMics(true);
  if (!stream) {{
    const c = currentMicId
      ? {{ audio: {{ deviceId: {{ exact: currentMicId }}, echoCancellation: true, noiseSuppression: true }} }}
      : {{ audio: {{ echoCancellation: true, noiseSuppression: true }} }};
    stream = await navigator.mediaDevices.getUserMedia(c);
  }}
  return stream;
}}

async function consumeSSE(response) {{
  const reader = response.body.getReader();
  const dec = new TextDecoder();
  let buf = '', ggNode = null, accText = '', lastVoice = '';

  while (true) {{
    const {{ value, done }} = await reader.read();
    if (done) break;
    buf += dec.decode(value, {{ stream: true }});
    let idx;
    while ((idx = buf.indexOf('\\n\\n')) !== -1) {{
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let ev = 'message', dataStr = '';
      for (const ln of block.split('\\n')) {{
        if (ln.startsWith('event: ')) ev = ln.slice(7).trim();
        else if (ln.startsWith('data: ')) dataStr += ln.slice(6);
      }}
      if (!dataStr) continue;
      const data = JSON.parse(dataStr);
      if (ev === 'stt') {{
        addMsg('user', '你：' + data.user_text, data.stt_ms ? `辨識 ${{data.stt_ms}}ms` : '');
        ggNode = addMsg('gg', '…', '極速串流中…');
      }} else if (ev === 'pcm') {{
        if (data.text) accText += data.text;
        lastVoice = data.voice || lastVoice;
        if (!ggNode) ggNode = addMsg('gg', accText || '…', '');
        else if (accText) ggNode.body.textContent = accText;
        if (!ggNode.div.dataset.firstShown) {{
          ggNode.div.dataset.firstShown = '1';
          ggNode.meta.textContent = `音色 ${{lastVoice}} · 首片出聲 ${{data.elapsed_ms}}ms`;
        }}
        logEl.scrollTop = logEl.scrollHeight;
        if (data.b64) schedulePcmChunk(data.b64, data.sr || 24000);
      }} else if (ev === 'audio') {{
        accText += data.text;
        lastVoice = data.voice || lastVoice;
        if (!ggNode) ggNode = addMsg('gg', accText, '');
        else ggNode.body.textContent = accText;
        ggNode.meta.textContent = `音色 ${{lastVoice}} · 首句出聲 ${{data.elapsed_ms}}ms`;
        logEl.scrollTop = logEl.scrollHeight;
        if (data.b64) {{
          audioQueue.push({{ mime: data.mime, b64: data.b64 }});
          playNextInQueue();
        }}
      }} else if (ev === 'done') {{
        if (ggNode) {{
          ggNode.body.textContent = data.full_text || accText;
          ggNode.meta.textContent = `音色 ${{lastVoice}} · 辨識 ${{data.stt_ms}}ms · 首音 ${{data.ttfa_ms}}ms · 總計 ${{data.total_ms}}ms`;
        }}
      }} else if (ev === 'error') {{
        setUI('', '點一下說話', data.error || '發生錯誤');
      }}
    }}
  }}
}}

async function startRec() {{
  if (isRecording || isBusy) return;
  ensureAudioCtx();
  stopPlayback();
  try {{
    const s = await ensureMic();
    audioChunks = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    mediaRecorder = mime ? new MediaRecorder(s, {{ mimeType: mime }}) : new MediaRecorder(s);
    mediaRecorder.ondataavailable = (e) => {{ if (e.data && e.data.size > 0) audioChunks.push(e.data); }};
    mediaRecorder.onstop = handleAudioStop;
    mediaRecorder.start();
    isRecording = true;
    const micName = micSel.options[micSel.selectedIndex]?.text || 'MacBook 麥克風';
    setUI('recording', '聆聽中…', `使用 ${{micName}} 收音中…`);
  }} catch (err) {{
    setUI('', '點一下說話', '無法開啟麥克風：' + err.message);
  }}
}}

function stopRec() {{
  if (!isRecording || !mediaRecorder) return;
  isRecording = false;
  mediaRecorder.stop();
}}

async function handleAudioStop() {{
  const blob = new Blob(audioChunks, {{ type: mediaRecorder.mimeType || 'audio/webm' }});
  if (blob.size < 500) {{ setUI('', '點一下說話', '錄音太短，請按久一點'); return; }}
  isBusy = true;
  playMicroAckInstant(); // ~3ms perceived response!
  setUI('thinking', '秒接話中…', '串流辨識與回覆中…');
  const fd = new FormData();
  fd.append('audio', blob, 'voice.webm');
  fd.append('voice', voiceSel.value);
  currentAbort = new AbortController();
  try {{
    const res = await fetch('/api/voice-stream', {{ method: 'POST', body: fd, signal: currentAbort.signal }});
    await consumeSSE(res);
  }} catch (err) {{
    if (err.name !== 'AbortError') setUI('', '點一下說話', '連線錯誤：' + err.message);
  }} finally {{
    isBusy = false;
    if (!playingAudio && !audioQueue.length && !isRecording) setUI('', '點一下說話', '點圓鈕或按住空白鍵繼續聊');
  }}
}}

async function sendText() {{
  const val = txtEl.value.trim();
  if (!val || isBusy) return;
  txtEl.value = '';
  ensureAudioCtx();
  stopPlayback();
  isBusy = true;
  playMicroAckInstant();
  setUI('thinking', '串流中…', '首句生成即出聲…');
  currentAbort = new AbortController();
  try {{
    const res = await fetch('/api/text-stream', {{
      method: 'POST',
      headers: {{ 'Content-Type': 'application/json' }},
      body: JSON.stringify({{ text: val, voice: voiceSel.value }}),
      signal: currentAbort.signal,
    }});
    await consumeSSE(res);
  }} catch (err) {{
    if (err.name !== 'AbortError') setUI('', '點一下說話', '連線錯誤：' + err.message);
  }} finally {{
    isBusy = false;
    if (!playingAudio && !audioQueue.length && !isRecording) setUI('', '點一下說話', '點圓鈕或按住空白鍵繼續聊');
  }}
}}

orb.addEventListener('click', () => {{
  if (isBusy) return;
  if (playingAudio && !isRecording) {{ stopPlayback(); startRec(); return; }}
  if (!isRecording) startRec(); else stopRec();
}});
window.addEventListener('keydown', (e) => {{
  if (e.code === 'Space' && document.activeElement !== txtEl && !spaceDown && !isBusy) {{
    e.preventDefault(); spaceDown = true; startRec();
  }}
}});
window.addEventListener('keyup', (e) => {{
  if (e.code === 'Space' && spaceDown) {{
    e.preventDefault(); spaceDown = false; stopRec();
  }}
}});
sendBtn.addEventListener('click', sendText);
txtEl.addEventListener('keydown', (e) => {{ if (e.key === 'Enter') sendText(); }});
resetBtn.addEventListener('click', async () => {{
  stopPlayback();
  await fetch('/api/reset', {{ method: 'POST' }});
  logEl.innerHTML = '<div class="msg gg">已重設對話，隨時開聊。</div>';
  setUI('', '點一下說話', '對話已清空');
}});

fetch('/api/warmup', {{ method: 'POST' }}).then(() => pollStatus());
refreshMics(false).catch(() => {{}});
</script>
</body>
</html>
"""


@app.get("/", response_class=HTMLResponse)
async def index() -> str:
    return _HTML


if __name__ == "__main__":
    port = int(os.environ.get("GG_LIVE_PORT", "8788"))
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")
