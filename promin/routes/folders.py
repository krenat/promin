"""Folders of the library, moving a video between them, and locking a folder with a password."""
from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from ..accounts import UserStore
from ..crypto import hash_password, same
from ..library import clean_folder_name
from ..locks import FOLDER_PASSWORD_MAX, FOLDER_PASSWORD_MIN
from ..services import Services
from .deps import MEMBER, Svc, User, Who, client_address

router = APIRouter()

UNLOCK_PASSWORD_MAX = 4096  # what is hashed at most when a folder is opened


class FolderName(BaseModel):
    name: str


class VideoFolder(BaseModel):
    folder: Optional[str] = None


class FolderPassword(BaseModel):
    password: str


def folder_name(raw: str) -> str:
    try:
        return clean_folder_name(raw)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


def must_be_open(svc: Services, folder_id: str, who: str) -> None:
    """Changing a locked folder takes having it open: otherwise deleting it or taking its
    password off would be a way around the password."""
    if folder_id in svc.hidden_folders(who):
        raise HTTPException(403, "Тека замкнена. Спершу відкрийте її паролем.")


@router.post("/api/folders", status_code=201, dependencies=MEMBER)
async def create_folder(body: FolderName, svc: Svc) -> Dict[str, Any]:
    name = folder_name(body.name)
    try:
        folder_id = svc.folders.add(name)
    except ValueError as exc:
        raise HTTPException(409, str(exc))
    return {"id": folder_id, "name": name}


@router.patch("/api/folders/{folder_id}", dependencies=MEMBER)
async def rename_folder(folder_id: str, body: FolderName, svc: Svc, who: Who) -> Dict[str, Any]:
    name = folder_name(body.name)
    must_be_open(svc, folder_id, who)
    try:
        if not svc.folders.rename(folder_id, name):
            raise HTTPException(404, "Теку не знайдено")
    except ValueError as exc:
        raise HTTPException(409, str(exc))
    return {"id": folder_id, "name": name}


@router.delete("/api/folders/{folder_id}", status_code=204, dependencies=MEMBER)
async def delete_folder(folder_id: str, svc: Svc, who: Who) -> Response:
    """Deletes a folder; its videos stay in the library without a folder."""
    must_be_open(svc, folder_id, who)
    if not svc.delete_folder(folder_id):
        raise HTTPException(404, "Теку не знайдено")
    return Response(status_code=204)


@router.post("/api/videos/{video_id}/folder", dependencies=MEMBER)
async def move_video(video_id: str, body: VideoFolder, svc: Svc, who: Who) -> Dict[str, Any]:
    """Moves a video. Into a locked folder it can go without the password, since that only
    hides it; out of one it cannot, as the video cannot even be seen."""
    if body.folder is not None and not svc.folders.exists(body.folder):
        raise HTTPException(404, "Теку не знайдено")
    if not svc.video_for(video_id, who) or not svc.videos.update(video_id, folder=body.folder):
        raise HTTPException(404, "Відео не знайдено")
    if svc.folders.is_locked(body.folder):
        svc.keep_showing({video_id})
        if svc.queue.remove_videos({video_id}):
            await svc.playback.queue_changed()
    item = svc.videos.get(video_id)
    if item is None:  # deleted a moment ago
        raise HTTPException(404, "Відео не знайдено")
    return svc.video_view(item)


# ------------------------------------------------------------- locked folders


@router.post("/api/folders/{folder_id}/unlock", status_code=204, dependencies=MEMBER)
async def unlock_folder(
    folder_id: str, body: FolderPassword, request: Request, user: User, svc: Svc, who: Who
) -> Response:
    """Opens a locked folder for this phone, until it locks the folder again or leaves it
    unused for a while. An administrator who forgot the folder's password opens it with
    the password of their own login, and can set a new one from inside."""
    lock = svc.folders.lock(folder_id)
    if lock is None:
        if not svc.folders.exists(folder_id):
            raise HTTPException(404, "Теку не знайдено")
        return Response(status_code=204)  # the lock was taken off meanwhile
    ip = client_address(request)
    if svc.folder_limiter.blocked(ip):
        raise HTTPException(429, "Забагато спроб. Спробуйте знову за 15 хвилин.")
    # Counted before it is checked, as a login is: parallel guesses do not get past the limit.
    attempt = svc.folder_limiter.fail(ip)
    password = body.password
    # A folder password is never this long; a login password may be (PROMIN_TOKEN has no limit).
    right = False
    if len(password) <= FOLDER_PASSWORD_MAX:
        digest = await asyncio.to_thread(
            hash_password, password, bytes.fromhex(lock["salt"]), lock["rounds"]
        )
        right = same(digest, lock["hash"])
    if not right and user["role"] == "admin" and len(password) <= UNLOCK_PASSWORD_MAX:
        right = await svc.auth.check_password(user["username"], password)
    if not right:
        raise HTTPException(403, "Неправильний пароль")
    svc.folder_limiter.forgive(ip, attempt)
    svc.unlocks.open(who, folder_id)
    return Response(status_code=204)


@router.post("/api/folders/{folder_id}/lock", status_code=204, dependencies=MEMBER)
async def lock_folder(folder_id: str, svc: Svc, who: Who) -> Response:
    """Closes a folder this phone had open; the phone does it as it leaves the folder."""
    svc.unlocks.close(who, folder_id)
    return Response(status_code=204)


@router.put("/api/folders/{folder_id}/password", status_code=204, dependencies=MEMBER)
async def set_folder_password(
    folder_id: str, body: FolderPassword, svc: Svc, who: Who
) -> Response:
    """Locks a folder, or changes the password of one this phone has open. The phone that
    did it keeps the folder open; every other one has to enter the new password."""
    if len(body.password) < FOLDER_PASSWORD_MIN:
        raise HTTPException(
            400, "Пароль теки має містити щонайменше %d символи" % FOLDER_PASSWORD_MIN
        )
    if len(body.password) > FOLDER_PASSWORD_MAX:
        raise HTTPException(400, "Пароль задовгий")
    must_be_open(svc, folder_id, who)
    hashed = await asyncio.to_thread(UserStore.hashed, body.password)
    # Checked again: hashing took a while, and the folder may have been locked meanwhile.
    must_be_open(svc, folder_id, who)
    if not await svc.set_folder_lock(folder_id, hashed):
        raise HTTPException(404, "Теку не знайдено")
    svc.unlocks.open(who, folder_id)
    return Response(status_code=204)


@router.delete("/api/folders/{folder_id}/password", status_code=204, dependencies=MEMBER)
async def remove_folder_password(folder_id: str, svc: Svc, who: Who) -> Response:
    """Takes the lock off a folder this phone has open: its videos are in the library for
    everyone again."""
    must_be_open(svc, folder_id, who)
    if not await svc.set_folder_lock(folder_id, None):
        raise HTTPException(404, "Теку не знайдено")
    return Response(status_code=204)
