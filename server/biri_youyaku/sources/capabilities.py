from functools import lru_cache
from importlib.util import find_spec
import shutil

from biri_youyaku.config import settings
from biri_youyaku.sources.uploads import ALLOWED_SUFFIXES


@lru_cache(maxsize=32)
def _installed(module: str) -> bool:
    try:
        return find_spec(module) is not None
    except (ImportError, ValueError, ModuleNotFoundError):
        return False


@lru_cache(maxsize=8)
def _has_binary(name: str) -> bool:
    return shutil.which(name) is not None


def capabilities() -> dict:
    model = settings.asr_model.lower()
    modules = {
        "sensevoice": ("funasr",),
        "sensevoice-mlx": ("mlx_audio",),
        "sensevoice_mlx": ("mlx_audio",),
        "mlx-sensevoice": ("mlx_audio",),
        "parakeet-mlx": ("parakeet_mlx",),
        "parakeet_mlx": ("parakeet_mlx",),
        "parakeet": ("parakeet_mlx",),
        "faster-whisper": ("faster_whisper",),
        "auto": ("mlx_audio", "funasr"),
    }
    return {
        "providers": ["bilibili", "youtube", "upload"],
        "upload": {"max_bytes": settings.upload_max_bytes, "extensions": sorted(ALLOWED_SUFFIXES)},
        "ffmpeg": _has_binary("ffmpeg"),
        "ffprobe": _has_binary("ffprobe"),
        "asr": {
            "installed": any(_installed(m) for m in modules.get(model, ("funasr",))),
            "model": settings.asr_model,
        },
        "youtube": _installed("yt_dlp"),
    }
