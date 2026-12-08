import logging

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request

from biri_youyaku.auth import require_token
from biri_youyaku.jobs import repo
from biri_youyaku.modules.bilibili import space
from biri_youyaku.rate_limit import limiter

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/up", dependencies=[Depends(require_token)])


@router.get("/resolve")
@limiter.limit("30/minute")
async def resolve_up(request: Request, input: str = Query(..., min_length=1)) -> dict:
    try:
        mid = await space.resolve_mid(input)
    except space.SpaceRateLimited as exc:
        raise HTTPException(
            status_code=503,
            detail=f"B 站风控拦截（{exc}）。请稍后重试；若持续失败，请检查或更新 server/.env 中的 BILI_SESSDATA / BILI_BUVID3 / BILI_BILI_JCT。",
        ) from exc
    except space.SpaceUpstreamError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except space.SpaceFetchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        logger.warning("resolve_up failed for %s: %s", input, exc)
        raise HTTPException(status_code=502, detail="解析 UP 主信息失败，请稍后重试") from exc
    return {"ok": True, "mid": mid}


@router.get("/{mid}/videos")
@limiter.limit("30/minute")
async def up_videos(
    request: Request,
    mid: int,
    page: int = Query(default=1, ge=1),
    keyword: str = Query(default=""),
    order: str = Query(default="pubdate"),
) -> dict:
    try:
        result = await space.fetch_up_videos(mid, page=page, keyword=keyword, order=order)
    except space.SpaceRateLimited as exc:
        # 风控 / 频控。用 503 让前端能拿到 detail（429 通道是通用文案），
        # 并提示检查或更新 B 站 Cookie。
        raise HTTPException(
            status_code=503,
            detail=f"B 站风控拦截（{exc}）。请稍后重试；若持续失败，请更新 server/.env 中的 BILI_SESSDATA / BILI_BUVID3 / BILI_BILI_JCT。",
        ) from exc
    except space.SpaceUpstreamError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except space.SpaceFetchError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except httpx.HTTPError as exc:
        logger.warning("up_videos upstream error for mid=%s page=%s: %s", mid, page, exc)
        raise HTTPException(status_code=502, detail="连接 B 站失败，请稍后重试") from exc

    status_by_bvid = repo.summary_status_for_bvids([v.bvid for v in result.videos])
    videos = []
    for video in result.videos:
        match = status_by_bvid.get(video.bvid)
        videos.append(
            {
                "bvid": video.bvid,
                "title": video.title,
                "cover": video.cover,
                "pubdate": video.pubdate,
                "duration": video.duration,
                "url": f"https://www.bilibili.com/video/{video.bvid}",
                "status": match["status"] if match else None,
                "job_id": match["job_id"] if match else None,
                "document_id": match["document_id"] if match else None,
            }
        )
    return {
        "ok": True,
        "mid": result.mid,
        "author": result.author,
        "total": result.total,
        "page": result.page,
        "page_size": result.page_size,
        "has_more": result.has_more,
        "videos": videos,
    }
