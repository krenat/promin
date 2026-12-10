"""The phone page and the videos: the list, upload, the files themselves, deletion."""
from __future__ import annotations

import shutil
from typing import Any, AsyncIterator, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.requests import ClientDisconnect

from ..library import LIGHT_SUFFIX, clean_name
from ..upload import UploadError, check_upload, receive_upload
from .deps import ADMIN, AUTH, MEMBER, Svc, Who, page

BATCH_DELETE_MAX = 500
# How each reason an upload is refused for reads in HTTP.
UPLOAD_STATUS = {
    "type": 415, "no_length": 411, "empty": 400, "too_large": 413, "no_space": 507,
    "interrupted": 400,
}

router = APIRouter()


class VideoIds(BaseModel):
    ids: List[str]


@router.get("/", dependencies=AUTH)
async def index() -> Response:
    return page("index.html")


@router.get("/api/videos", dependencies=AUTH)
async def list_videos(svc: Svc, who: Who) -> Dict[str, Any]:
    usage = shutil.disk_usage(svc.settings.data_dir)
    folders = svc.folders.list()
    known = {folder["id"] for folder in folders}
    # A locked folder that this phone has not opened is listed by name only: neither its
    # videos nor how many there are.
    hidden = svc.hidden_folders(who)
    videos = [
        svc.video_view(item, known) for item in svc.videos.list() if item["folder"] not in hidden
    ]
    counts: Dict[Optional[str], int] = {}
    for video in videos:
        counts[video["folder"]] = counts.get(video["folder"], 0) + 1
    return {
        "videos": videos,
        "folders": [
            dict(
                f,
                count=None if f["id"] in hidden else counts.get(f["id"], 0),
                open=f["locked"] and f["id"] not in hidden,
            )
            for f in folders
        ],
        "disk": {"free": usage.free, "total": usage.total},
        "max_upload": svc.settings.max_upload_bytes,
    }


async def upload_body(request: Request) -> AsyncIterator[bytes]:
    """The body of an upload as it arrives; a phone that goes away is an interrupted upload."""
    try:
        async for chunk in request.stream():
            yield chunk
    except ClientDisconnect:
        raise UploadError("interrupted", "Завантаження обірвалося")


@router.post("/api/videos", status_code=201, dependencies=MEMBER)
async def upload_video(request: Request, svc: Svc, who: Who) -> Dict[str, Any]:
    name = clean_name(request.headers.get("x-filename", ""))
    # The folder the phone is looking at; one deleted meanwhile means no folder.
    folder = request.headers.get("x-folder") or None
    if not svc.folders.exists(folder):
        folder = None
    if folder in svc.hidden_folders(who):
        # Not "no folder" here: the video was meant to go behind the password.
        raise HTTPException(403, "Тека замкнена. Відкрийте її паролем і завантажте відео ще раз.")
    try:
        length = check_upload(svc.settings, name, request.headers.get("content-length"))
        item = await receive_upload(svc.settings, upload_body(request), name, length, folder)
    except UploadError as exc:
        raise HTTPException(UPLOAD_STATUS[exc.reason], str(exc))
    svc.videos.add(item)
    svc.transcoder.enqueue(item["id"])
    return svc.video_view(item)


@router.post("/api/videos/{video_id}/retry", dependencies=MEMBER)
async def retry_video(video_id: str, svc: Svc, who: Who) -> Dict[str, Any]:
    item = svc.video_for(video_id, who)
    if not item:
        raise HTTPException(404, "Відео не знайдено")
    if item["status"] != "error":
        raise HTTPException(409, "Повторити можна лише відео з помилкою")
    source = item["source"]
    if not source or not (svc.settings.uploads_dir / source).is_file():
        raise HTTPException(409, "Оригінал не зберігся, завантажте відео ще раз")
    svc.videos.update(video_id, status="queued", error=None)
    svc.transcoder.enqueue(video_id)
    return svc.video_view(svc.videos.get(video_id) or item)


@router.get("/media/{video_id}", dependencies=AUTH)
async def media(video_id: str, svc: Svc, who: Who, q: Optional[str] = None) -> FileResponse:
    item = svc.video_for(video_id, who)
    if item is None and svc.hub.granted == video_id and svc.hub.tv_who == who:
        # The projector's screen, showing what a phone with the folder open sent it.
        item = svc.videos.get(video_id)
    path = svc.settings.videos_dir / (video_id + ".mp4")
    if not item or item["status"] != "ready" or not path.is_file():
        raise HTTPException(404, "Відео не знайдено")
    # The light version, for a projector on a slow network; the full one if there is none.
    light = svc.settings.videos_dir / (video_id + LIGHT_SUFFIX)
    if q == "light" and item["light"] and light.is_file():
        path = light
    # FileResponse handles Range requests itself; seeking needs them.
    return FileResponse(path, media_type="video/mp4")


@router.get("/thumb/{video_id}", dependencies=AUTH)
async def thumb(video_id: str, svc: Svc, who: Who) -> FileResponse:
    item = svc.video_for(video_id, who)
    path = svc.settings.thumbs_dir / (video_id + ".jpg")
    if not item or not path.is_file():
        raise HTTPException(404, "Мініатюру не знайдено")
    return FileResponse(
        path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"}
    )


@router.delete("/api/videos/{video_id}", status_code=204, dependencies=MEMBER)
async def delete_video(video_id: str, svc: Svc, who: Who) -> Response:
    if not svc.video_for(video_id, who) or not await svc.delete_videos([video_id]):
        raise HTTPException(404, "Відео не знайдено")
    return Response(status_code=204)


@router.post("/api/videos/delete", dependencies=ADMIN)
async def delete_videos(body: VideoIds, svc: Svc, who: Who) -> Dict[str, Any]:
    """Deletes several videos at once. Ids that are already gone are reported, not an error;
    so are videos inside a locked folder that this phone has not opened."""
    ids = list(dict.fromkeys(body.ids))  # without repeats, in the given order
    if not ids:
        raise HTTPException(400, "Не вибрано жодного відео")
    if len(ids) > BATCH_DELETE_MAX:
        raise HTTPException(400, "За раз можна видалити щонайбільше %d відео" % BATCH_DELETE_MAX)
    deleted = await svc.delete_videos([i for i in ids if svc.video_for(i, who)])
    gone = set(deleted)
    return {"deleted": deleted, "missing": [i for i in ids if i not in gone]}
