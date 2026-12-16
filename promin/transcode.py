"""The worker that turns uploads into files the projector plays, one video at a time."""
from __future__ import annotations

import asyncio
import itertools
import json
import logging
import os
import shutil
from contextlib import suppress
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .config import Settings
from .encoding import LIGHT_HEIGHT, LIGHT_KBPS, LIGHT_MAX_SHARE, LIGHT_WORTH, EncodingStore
from .ffmpeg import (
    ProcessingError,
    audio_check_args,
    build_ffmpeg_args,
    detect_hdr_filter,
    plan_encode,
    reap,
    thumbnail_args,
    video_info,
)
from .library import LIGHT_SUFFIX, Video, VideoInfo, VideoStore, remove_files

log = logging.getLogger(__name__)

# Version of the thumbnail method: after it changes, old thumbnails are remade.
THUMB_VERSION = 2

# How long ffmpeg and ffprobe may go without a sign of life before they are stopped.
FFMPEG_STALL_SECONDS = 10 * 60
PROBE_TIMEOUT_SECONDS = 2 * 60
THUMB_TIMEOUT_SECONDS = 2 * 60

# What the worker does with a video, most urgent first: an upload waits for nobody's
# light version.
JOB_PROCESS, JOB_LIGHT = 0, 1


def needs_light(item: Video) -> bool:
    """Whether a finished video is worth a light version: it takes many bits, which a slow
    network does not carry, or its frame is large, which a weak projector does not decode."""
    info = item["info"]
    if info and (info.get("height") or 0) > LIGHT_HEIGHT:
        return True
    kbps = 0.0
    if item["size"] and item["duration"]:
        kbps = item["size"] * 8 / item["duration"] / 1000
    elif item["info"]:
        kbps = item["info"]["bitrate_kbps"]
    return kbps > LIGHT_KBPS * LIGHT_WORTH


class Transcoder:
    def __init__(self, settings: Settings, videos: VideoStore, encoding: EncodingStore) -> None:
        self.settings = settings
        self.videos = videos
        self.encoding = encoding
        self.ffmpeg = shutil.which("ffmpeg")
        self.ffprobe = shutil.which("ffprobe")
        self.hdr_filter: Optional[str] = None
        self.stall_seconds = FFMPEG_STALL_SECONDS
        self.progress: Dict[str, float] = {}
        self._queue: Optional[asyncio.PriorityQueue[Tuple[int, int, str]]] = None
        self._order = itertools.count()  # keeps jobs of one kind in the order they came
        self._light_waiting: Set[str] = set()  # videos whose light version is in the queue
        self._light_running = False  # the worker is on a light version right now,
        self._light_stopped = False  # and it was stopped to let an upload through
        self._task: Optional[asyncio.Task[None]] = None
        self._thumb_task: Optional[asyncio.Task[None]] = None
        self._current_id: Optional[str] = None
        self._current_proc: Optional[asyncio.subprocess.Process] = None

    async def start(self) -> None:
        self._queue = asyncio.PriorityQueue()
        if self.ffmpeg:
            self.hdr_filter = await asyncio.to_thread(detect_hdr_filter, self.ffmpeg)
            if self.hdr_filter is None:
                log.warning("ffmpeg cannot tone map: HDR videos may look washed out")
        else:
            log.warning("ffmpeg not found: videos will not be processed")
        # Jobs that did not finish before a restart go back to the queue.
        pending = [
            item for item in self.videos.list() if item["status"] in ("queued", "processing")
        ]
        for item in sorted(pending, key=lambda item: item["created"]):
            self.videos.update(item["id"], status="queued", error=None)
            self.enqueue(item["id"])
        self._task = asyncio.create_task(self._run())
        self._thumb_task = asyncio.create_task(self._maintenance())

    async def stop(self) -> None:
        for task in (self._thumb_task, self._task):
            if task:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    async def _maintenance(self) -> None:
        """Brings videos processed by older versions up to date, one at a time."""
        await self._backfill_info()
        await self._refresh_thumbnails()
        self.enqueue_missing_light()

    async def _backfill_info(self) -> None:
        """Reads the quality of videos processed before it was recorded."""
        if not self.ffprobe:
            return
        for item in self.videos.list():
            if item["status"] != "ready" or item.get("info"):
                continue
            video = self.settings.videos_dir / (item["id"] + ".mp4")
            if not video.is_file():
                continue
            info = await self._info(video)
            if info:
                self.videos.update(item["id"], info=info)

    async def _info(self, video: Path) -> Optional[VideoInfo]:
        try:
            return video_info(await self._probe(video))
        except asyncio.CancelledError:
            raise
        except Exception:  # the card simply shows no quality
            log.exception("Could not read the quality of %s", video.name)
            return None

    async def _refresh_thumbnails(self) -> None:
        """Remakes thumbnails made the old way (often a black frame)."""
        if not self.ffmpeg:
            return
        for item in self.videos.list():
            if item["status"] != "ready" or item.get("thumb_v") == THUMB_VERSION:
                continue
            video = self.settings.videos_dir / (item["id"] + ".mp4")
            if not video.is_file():
                continue
            try:
                made = await self._thumbnail(video, item["id"], item.get("duration") or 0)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("Could not remake the thumbnail for %s", item["id"])
                continue
            self.videos.update(
                item["id"], thumb=made or bool(item.get("thumb")), thumb_v=THUMB_VERSION
            )

    def enqueue(self, video_id: str) -> None:
        assert self._queue is not None
        self._queue.put_nowait((JOB_PROCESS, next(self._order), video_id))
        # An upload does not wait for somebody's light version, which may take long: that
        # one is stopped and made again later.
        if self._light_running:
            self._light_stopped = True
            proc = self._current_proc
            if proc and proc.returncode is None:
                proc.kill()

    def enqueue_light(self, video_id: str) -> None:
        """Asks for the light version of a finished video, once nothing else is waiting."""
        assert self._queue is not None
        if video_id not in self._light_waiting:
            self._light_waiting.add(video_id)
            self._queue.put_nowait((JOB_LIGHT, next(self._order), video_id))

    def enqueue_missing_light(self) -> None:
        """Asks for the light version of every finished video nobody has looked at yet:
        those processed before there were light versions, or while they were switched off.
        One that was found to need none and by today's rule needs one (a large frame at a
        modest bitrate) is looked at again."""
        if not self.encoding.get().light or self._queue is None:
            return
        for item in sorted(self.videos.list(), key=lambda item: item["created"]):
            if item["status"] != "ready":
                continue
            if item["light"] == 0 and needs_light(item):
                self.videos.update(item["id"], light=None)
                self.enqueue_light(item["id"])
            elif item["light"] is None:
                self.enqueue_light(item["id"])

    def cancel(self, video_id: str) -> None:
        """Stops ffmpeg if it is processing this video right now."""
        proc = self._current_proc
        if self._current_id == video_id and proc and proc.returncode is None:
            proc.kill()

    async def _run(self) -> None:
        assert self._queue is not None
        while True:
            job, _, video_id = await self._queue.get()
            try:
                if job == JOB_LIGHT:
                    self._light_waiting.discard(video_id)
                    await self._make_light(video_id)
                else:
                    await self._process(video_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # one video must not bring the worker down
                log.exception("Could not process %s", video_id)
                if job == JOB_LIGHT:  # the video itself is fine: it only has no light version
                    self.videos.update(video_id, light=0)
                else:
                    self.videos.update(video_id, status="error", error=str(exc)[-2000:])

    async def _process(self, video_id: str) -> None:
        item = self.videos.get(video_id)
        if not item or item["status"] != "queued":
            return
        settings = self.settings
        # A record without a source (a hand-edited list) fails below as a missing original.
        src = settings.uploads_dir / (item.get("source") or "missing")
        tmp = settings.videos_dir / (video_id + ".tmp.mp4")
        final = settings.videos_dir / (video_id + ".mp4")
        self._current_id = video_id
        self.progress[video_id] = 0.0
        self.videos.update(video_id, status="processing")
        try:
            if not self.ffmpeg or not self.ffprobe:
                raise ProcessingError("На сервері не встановлено ffmpeg")
            if not src.is_file():
                raise ProcessingError("Оригінал відео не знайдено на сервері")

            # The settings in force when processing starts apply to the whole video.
            encoding = self.encoding.get()
            plan = plan_encode(await self._probe(src), encoding)
            damaged = False
            if plan["mode"] == "remux":
                # Damaged sound must not be copied: a browser stops the video for good there.
                # Re-encoded, it only loses that moment. The duration is not given, so that
                # the check does not pass for progress.
                code, _ = await self._ffmpeg(audio_check_args(self.ffmpeg, src), video_id, 0)
                if self.videos.get(video_id) is None:  # deleted while checking
                    remove_files(settings, video_id)
                    return
                if code != 0:
                    log.warning("The audio of %s is damaged: re-encoding it", video_id)
                    plan["mode"] = "audio"
                    damaged = True
            args = build_ffmpeg_args(self.ffmpeg, src, tmp, plan, encoding, self.hdr_filter)
            code, err = await self._ffmpeg(args, video_id, plan["duration"])
            if code != 0 and damaged and self.videos.get(video_id) is not None:
                # Next to nothing of the sound decodes, or this ffmpeg does not know its kind.
                # The picture may still be worth watching, and a phone may know better.
                log.warning("The audio of %s cannot be re-encoded: copying it as it is", video_id)
                plan["mode"] = "remux"
                args = build_ffmpeg_args(self.ffmpeg, src, tmp, plan, encoding, self.hdr_filter)
                code, err = await self._ffmpeg(args, video_id, plan["duration"])

            if self.videos.get(video_id) is None:  # deleted while processing
                remove_files(settings, video_id)
                return
            if code != 0:
                raise ProcessingError(err.strip() or "ffmpeg завершився з кодом %d" % code)

            os.replace(tmp, final)
            thumb = await self._thumbnail(final, video_id, plan["duration"])
            info = await self._info(final)
            updated = self.videos.update(
                video_id,
                status="ready",
                size=final.stat().st_size,
                duration=plan["duration"] or None,
                thumb=thumb,
                thumb_v=THUMB_VERSION,
                info=info,
                error=None,
                light=None,
            )
            if not updated:
                remove_files(settings, video_id)
                return
            src.unlink(missing_ok=True)  # the original stays on the phone
            # The video can be watched already; its light version follows when the worker is free.
            (settings.videos_dir / (video_id + LIGHT_SUFFIX)).unlink(missing_ok=True)
            self.enqueue_light(video_id)
        except ProcessingError as exc:
            # Server paths mean nothing to the user.
            text = str(exc).replace(str(src), item["name"]).replace(str(tmp), "готовий файл")
            self.videos.update(video_id, status="error", error=text[-2000:])
        finally:
            proc = self._current_proc
            if proc and proc.returncode is None:
                proc.kill()
            # After any failure, an unexpected one included; on success it is already renamed.
            tmp.unlink(missing_ok=True)
            self._current_id = None
            self._current_proc = None
            self.progress.pop(video_id, None)

    async def _make_light(self, video_id: str) -> None:
        """Makes the light version of a finished video from the finished file (the original
        is gone by now), or notes that the video needs none."""
        item = self.videos.get(video_id)
        settings = self.settings
        full = settings.videos_dir / (video_id + ".mp4")
        if not item or item["status"] != "ready" or item["light"] is not None or not full.is_file():
            return
        if not self.encoding.get().light or not self.ffmpeg or not self.ffprobe:
            return  # stays unlooked at, for when it is switched on
        if not needs_light(item):
            self.videos.update(video_id, light=0)
            return
        # The room that uploads are promised is not spent on light versions: at worst one
        # comes out nearly as large as the full video. Looked at again on the next start.
        free = shutil.disk_usage(settings.videos_dir).free
        if free < full.stat().st_size + settings.disk_reserve_bytes:
            log.warning("No room for the light version of %s", video_id)
            return
        tmp = settings.videos_dir / (video_id + ".light.tmp.mp4")
        final = settings.videos_dir / (video_id + LIGHT_SUFFIX)
        self._current_id = video_id
        self._light_running, self._light_stopped = True, False
        try:
            encoding = self.encoding.get().for_light()
            plan = plan_encode(await self._probe(full), encoding)
            light = 0
            if plan["mode"] == "transcode" and not self._light_stopped:
                args = build_ffmpeg_args(self.ffmpeg, full, tmp, plan, encoding, None)
                code, err = await self._ffmpeg(args, video_id, plan["duration"])
                if self.videos.get(video_id) is None:  # deleted meanwhile
                    remove_files(settings, video_id)
                    return
            if self._light_stopped:  # an upload came: this one goes back to the queue
                self.enqueue_light(video_id)
                return
            if plan["mode"] == "transcode":
                if code != 0:
                    raise ProcessingError(err.strip() or "ffmpeg завершився з кодом %d" % code)
                # One that came out nearly as heavy as the full video helps nobody.
                if tmp.stat().st_size <= full.stat().st_size * LIGHT_MAX_SHARE:
                    os.replace(tmp, final)
                    info = await self._info(final)
                    light = (info["bitrate_kbps"] if info else 0) or LIGHT_KBPS
            if not self.videos.update(video_id, light=light):
                remove_files(settings, video_id)
        except ProcessingError as exc:
            log.warning("No light version for %s: %s", video_id, str(exc)[-500:])
            self.videos.update(video_id, light=0)
        finally:
            proc = self._current_proc
            if proc and proc.returncode is None:
                proc.kill()
            tmp.unlink(missing_ok=True)
            self._current_id = None
            self._current_proc = None
            self._light_running = False
            self.progress.pop(video_id, None)

    async def _probe(self, src: Path) -> Dict[str, Any]:
        assert self.ffprobe is not None
        proc = await asyncio.create_subprocess_exec(
            self.ffprobe, "-v", "error", "-print_format", "json",
            "-show_format", "-show_streams", str(src),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), PROBE_TIMEOUT_SECONDS)
        except asyncio.TimeoutError:
            raise ProcessingError("ffprobe не відповів за %d хвилини" % (PROBE_TIMEOUT_SECONDS // 60))
        finally:
            await reap(proc)
        if proc.returncode != 0:
            detail = " ".join(err.decode(errors="replace").split())
            raise ProcessingError("Файл не вдалося прочитати як відео (%s)" % detail)
        probe: Dict[str, Any] = json.loads(out)
        return probe

    async def _ffmpeg(self, args: List[str], video_id: str, duration: float) -> Tuple[int, str]:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
        self._current_proc = proc
        assert proc.stdout is not None and proc.stderr is not None
        err_task = asyncio.create_task(proc.stderr.read())
        stalled = False
        try:
            while True:
                # ffmpeg reports progress twice a second; a long silence means it is stuck.
                try:
                    raw = await asyncio.wait_for(proc.stdout.readline(), self.stall_seconds)
                except asyncio.TimeoutError:
                    stalled = True
                    proc.kill()
                    break
                if not raw:
                    break
                key, _, value = raw.decode(errors="replace").strip().partition("=")
                # ffmpeg's out_time_ms is in microseconds too, a historical quirk.
                if key in ("out_time_us", "out_time_ms") and duration > 0:
                    with suppress(ValueError):
                        done = int(value) / 1_000_000 / duration
                        self.progress[video_id] = max(0.0, min(done, 1.0))
            code = await proc.wait()
            err = (await err_task).decode(errors="replace")
            if stalled:
                err = "ffmpeg завис: %d хвилин без жодного поступу" % (self.stall_seconds // 60)
                code = code or -1
            return code, err
        finally:
            err_task.cancel()
            await reap(proc)
    async def _thumbnail(self, video: Path, video_id: str, duration: float) -> bool:
        out = self.settings.thumbs_dir / (video_id + ".jpg")
        tmp = self.settings.thumbs_dir / (video_id + ".tmp.jpg")
        assert self.ffmpeg is not None
        proc = await asyncio.create_subprocess_exec(
            *thumbnail_args(self.ffmpeg, video, tmp, duration),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            await asyncio.wait_for(proc.wait(), THUMB_TIMEOUT_SECONDS)
        except asyncio.TimeoutError:
            log.warning("Thumbnail for %s took too long", video_id)
        finally:
            await reap(proc)
        if proc.returncode != 0 or not tmp.is_file():
            tmp.unlink(missing_ok=True)
            return False
        os.replace(tmp, out)
        return True
