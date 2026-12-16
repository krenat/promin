"""The projector page and the WebSocket that joins it to the remotes."""
from __future__ import annotations

import logging
from contextlib import suppress
from typing import Any, Dict
from urllib.parse import urlsplit

from fastapi import APIRouter, Response, WebSocket, WebSocketDisconnect

from ..hub import REMOTE_ACTIONS, WS_DISMISSED, WS_REPLACED, WS_UNAUTHORIZED, clean_state
from ..parsing import finite
from ..services import Services
from .deps import page, services, who

log = logging.getLogger(__name__)

router = APIRouter()


# The projector page is open to everyone: without a login it only shows a QR code to pair.
@router.get("/tv")
async def tv_page() -> Response:
    return page("tv.html")


@router.websocket("/ws")
async def websocket(ws: WebSocket) -> None:
    svc = services(ws)
    role = ws.query_params.get("role")
    # A browser always names the page that opens the connection. A foreign one (including
    # another port of this server, which receives the cookie too) is refused.
    origin = ws.headers.get("origin")
    if origin is not None and urlsplit(origin).netloc != ws.headers.get("host"):
        await ws.close(code=1008)
        return
    await ws.accept()
    user = svc.auth.current_user(ws)
    if user is None:
        await ws.close(code=WS_UNAUTHORIZED)
        return
    ws.state.device_id = user.get("device_id")
    ws.state.who = who(ws)
    if role == "tv":
        await serve_tv(svc, ws)
    elif role == "remote" and user["role"] != "device":  # a projector only shows
        await serve_remote(svc, ws)
    else:
        await ws.close(code=1008)


# ---------------------------------------------------------------- the projector


async def serve_tv(svc: Services, ws: WebSocket) -> None:
    hub, tvtest = svc.hub, svc.tvtest
    # There is one projector: a new connection takes over and the previous one is closed.
    previous, hub.tv, hub.state = hub.tv, ws, None
    if hub.tv_who != ws.state.who:  # another screen: what the last one was handed is not its
        hub.tv_who, hub.granted = ws.state.who, None
    if tvtest.status == "running":  # the page that was running the check is gone
        tvtest.fail("Сторінку проектора відкрили заново під час перевірки")
    if previous is not None:
        with suppress(Exception):
            await previous.close(code=WS_REPLACED)
    await hub.broadcast({"type": "tv", "connected": True})
    try:
        while True:
            message = await ws.receive_json()
            # A screen that has been replaced may still be talking while its connection
            # closes: it is not the projector any more, and neither its state nor its
            # «next» is the projector's.
            if isinstance(message, dict) and hub.tv is ws:
                await tv_message(svc, message)
    except WebSocketDisconnect:
        pass
    except Exception:  # the page sent something that is not JSON, or handling it failed
        log.exception("The projector connection failed")
        with suppress(Exception):
            await ws.close(code=1003)
    finally:
        if hub.tv is ws:
            hub.tv, hub.state = None, None
            if tvtest.status == "running":
                tvtest.fail("Проектор від'єднався під час перевірки")
            await hub.broadcast({"type": "tv", "connected": False})


async def tv_message(svc: Services, message: Dict[str, Any]) -> None:
    """One message from the projector page: its state, the end of a video, a press on its
    own «next» button, a check report."""
    hub = svc.hub
    kind = message.get("type")
    if kind == "state":
        hub.state = clean_state(message)
        await hub.broadcast({"type": "state", **hub.state})
    elif kind == "ended":
        # Only the video that is playing can end: a late or repeated report
        # must not skip the next one in the queue.
        playing = hub.state.get("video_id") if hub.state else None
        if playing and message.get("video_id") == playing:
            await svc.playback.play_next()
    elif kind == "next":
        # The «next» button of the player on the projector's own screen. The projector
        # chooses nothing: it gets what the phones have put in the queue.
        if hub.tv is not None and not await svc.playback.play_next():
            await hub.send(hub.tv, {"type": "notice", "text": "Черга порожня"})
    elif kind == "test":
        svc.tvtest.report(message)
    elif kind == "health":
        log_health(message, "projector")


def log_health(message: Dict[str, Any], screen: str) -> None:
    """How playback is going, as the projector page reports it every half a minute and at
    every stall: one line of the log. Afterwards it tells a slow network (nothing downloaded
    ahead, stalls) from a slow projector (frames dropped with plenty downloaded) and from a
    damaged file. A phone that plays a video itself reports only what stopped it."""

    def word(key: str) -> str:  # the page may send anything, and this goes into the log
        return "".join(c for c in str(message.get(key) or "")[:64] if c.isalnum()) or "-"

    log.info(
        "playback %s screen=%s video=%s light=%d pos=%.0f ahead=%.1f frames=%d dropped=%d stalls=%d",
        word("why"), screen, word("video_id"), bool(message.get("light")),
        finite(message.get("position")), finite(message.get("ahead")),
        finite(message.get("frames")), finite(message.get("dropped")),
        finite(message.get("stalls")),
    )


async def dismiss_tv(svc: Services) -> None:
    """Lets the projector go at a phone's request: whatever screen has /tv open stops being
    the projector until someone there chooses to show again. A paired projector stays
    paired; taking that away is done on the users page."""
    hub, tvtest = svc.hub, svc.tvtest
    tv, hub.tv, hub.state = hub.tv, None, None
    hub.tv_who = hub.granted = None
    if tv is None:
        return
    if tvtest.status == "running":
        tvtest.fail("Проектор від'єднали під час перевірки")
    with suppress(Exception):
        await tv.close(code=WS_DISMISSED)
    # Another screen may have become the projector while this one was closing, and the
    # remotes have already heard of it: then there is nothing to take back.
    if hub.tv is None:
        await hub.broadcast({"type": "tv", "connected": False})


# -------------------------------------------------------------------- a remote


async def serve_remote(svc: Services, ws: WebSocket) -> None:
    hub = svc.hub
    hub.remotes.add(ws)
    await hub.send(ws, {"type": "tv", "connected": hub.tv is not None})
    if hub.state is not None:
        await hub.send(ws, {"type": "state", **hub.state})
    # An empty queue is not sent: the page clears its copy whenever the connection drops.
    view = svc.playback.queue_view()
    if view:
        await hub.send(ws, {"type": "queue", "queue": view})
    try:
        while True:
            message = await ws.receive_json()
            if not isinstance(message, dict):
                continue
            if message.get("type") == "health":
                log_health(message, "phone")
            elif message.get("type") == "command":
                error = await remote_command(svc, message, ws.state.who)
                if error:
                    await hub.send(ws, {"type": "error", "message": error})
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("A remote connection failed")
        with suppress(Exception):
            await ws.close(code=1003)
    finally:
        hub.remotes.discard(ws)


async def remote_command(svc: Services, message: Dict[str, Any], sender: str) -> str:
    """Passes one command of a remote to the projector. Returns what to tell the remote if
    it could not be done, or an empty string. `sender` is whose remote it is (see deps.who):
    a video of a locked folder is shown only for a phone that has the folder open."""
    hub = svc.hub
    action = message.get("action")
    if action not in REMOTE_ACTIONS:
        return ""
    if hub.tv is None:
        return "Проектор не на зв'язку"
    if action == "disconnect":
        await dismiss_tv(svc)
        return ""
    if action == "next":
        return "" if await svc.playback.play_next() else "Черга порожня"
    if action == "load":
        item = svc.video_for(str(message.get("video_id")), sender)
        if not item or item["status"] != "ready":
            return "Це відео недоступне"
        await svc.playback.show(item)
        return ""
    command: Dict[str, Any] = {"type": "command", "action": action}
    if action == "stop":
        hub.granted = None
    elif action in ("seek", "seek_by", "volume"):
        value = message.get("value")
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            return ""
        try:
            command["value"] = float(value)
        except ValueError:
            return ""
    await hub.send(hub.tv, command)
    return ""
