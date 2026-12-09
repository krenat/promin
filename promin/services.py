"""Everything one running app is made of, and the operations that span several parts."""
from __future__ import annotations

import logging
from contextlib import suppress
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Set, Tuple

from .accounts import SessionStore, UserStore
from .auth import Auth, LoginLimiter
from .config import Settings
from .db import DB_NAME, Database
from .devices import (
    LINKS_PER_HOUR,
    PAIR_CODE_TTL,
    PAIR_STARTS_PER_WINDOW,
    DeviceStore,
    Links,
    Pairing,
)
from .encoding import Encoding, EncodingStore
from .hub import WS_UNAUTHORIZED, Hub
from .legacy import import_json
from .library import PUBLIC_KEYS, FolderStore, QueueStore, Video, VideoStore, remove_files
from .locks import Unlocks
from .playback import Playback
from .shortener import Shortener
from .shortener import create as create_shortener
from .transcode import Transcoder
from .tvtest import TvTest

log = logging.getLogger(__name__)


@dataclass
class Services:
    settings: Settings
    db: Database
    videos: VideoStore
    folders: FolderStore
    queue: QueueStore
    encoding: EncodingStore
    transcoder: Transcoder
    users: UserStore
    sessions: SessionStore
    devices: DeviceStore
    auth: Auth
    pairing: Pairing
    links: Links
    # None when connecting by a short link is switched off.
    shortener: Optional[Shortener]
    limiter: LoginLimiter
    pair_start_limiter: LoginLimiter
    link_limiter: LoginLimiter
    hub: Hub
    playback: Playback
    tvtest: TvTest
    unlocks: Unlocks
    folder_limiter: LoginLimiter  # wrong folder passwords from one address

    @classmethod
    def create(cls, settings: Settings) -> Services:
        db = Database(settings.data_dir / DB_NAME)
        videos = VideoStore(db)
        folders = FolderStore(db)
        queue = QueueStore(db)
        hub = Hub()
        # A wrong value in the environment must not stop the service either.
        defaults = Encoding(
            max_bitrate_kbps=settings.max_bitrate_kbps, x264_preset=settings.x264_preset
        )
        if defaults.problem():
            log.warning(
                "Ignoring PROMIN_MAX_BITRATE_KBPS and PROMIN_X264_PRESET: %s", defaults.problem()
            )
            defaults = Encoding()
        encoding = EncodingStore(db, defaults)
        users = UserStore(db)
        sessions = SessionStore(db)
        devices = DeviceStore(db)
        return cls(
            settings=settings,
            db=db,
            videos=videos,
            folders=folders,
            queue=queue,
            encoding=encoding,
            transcoder=Transcoder(settings, videos, encoding),
            users=users,
            sessions=sessions,
            devices=devices,
            auth=Auth(settings.token, users, sessions, devices),
            pairing=Pairing(),
            links=Links(),
            shortener=create_shortener(settings.shortener),
            limiter=LoginLimiter(),
            pair_start_limiter=LoginLimiter(PAIR_STARTS_PER_WINDOW, PAIR_CODE_TTL),
            link_limiter=LoginLimiter(LINKS_PER_HOUR, 3600),
            hub=hub,
            playback=Playback(hub, queue, videos, folders),
            unlocks=Unlocks(),
            folder_limiter=LoginLimiter(),
            tvtest=TvTest(db),
        )

    def load(self) -> None:
        """Opens the data; called once, as the app starts."""
        self.db.open()
        import_json(self.settings.data_dir, self.db)
        for part in (self.encoding, self.devices, self.tvtest):
            part.load()

    def close(self) -> None:
        self.db.close()

    # ------------------------------------------------------------------ videos

    def video_view(self, item: Video, folders: Optional[Set[str]] = None) -> Dict[str, Any]:
        """A video as the pages see it. A caller with many videos passes the ids of the
        folders that exist, so they are read once and not once per video."""
        data: Dict[str, Any] = {key: item.get(key) for key in PUBLIC_KEYS}
        known = self.folders.exists(item["folder"]) if folders is None else item["folder"] in folders
        if not known:
            data["folder"] = None
        if item["status"] == "processing":
            data["progress"] = self.transcoder.progress.get(item["id"], 0.0)
        return data

    async def delete_videos(self, video_ids: List[str]) -> List[str]:
        """Deletes videos and returns the ids that existed. They leave the list and the
        watch queue together: there is no moment when the queue names a video that is gone."""
        with self.db.transaction():
            deleted = self.videos.remove_many(video_ids)
            queue_changed = self.queue.remove_videos(set(deleted))
        # Files are touched only for ids the list knew, so an id never reaches the glob raw.
        for video_id in deleted:
            self.transcoder.cancel(video_id)
            remove_files(self.settings, video_id)
        if queue_changed:
            await self.playback.queue_changed()
        return deleted

    def delete_folder(self, folder_id: str) -> bool:
        """Deletes a folder; its videos stay in the library without one. False if there is
        no such folder."""
        with self.db.transaction():
            if not self.folders.remove(folder_id):
                return False
            self.videos.clear_folder(folder_id)
        self.unlocks.close_all(folder_id)
        return True

    # ----------------------------------------------------------- locked folders

    def hidden_folders(self, who: str) -> Set[str]:
        """The locked folders that this session (see routes.deps.who) has not opened: it is
        told nothing of what is inside them."""
        return {
            folder_id for folder_id in self.folders.locked_ids()
            if not self.unlocks.is_open(who, folder_id)
        }

    def video_for(self, video_id: str, who: str) -> Optional[Video]:
        """A video as this session may know it: one inside a locked folder that the session
        has not opened reads as missing, like one that does not exist."""
        item = self.videos.get(video_id)
        if item is None or item["folder"] in self.hidden_folders(who):
            return None
        return item

    def keep_showing(self, video_ids: Set[str]) -> None:
        """Called when these videos go behind a password. One that the projector is showing
        right now stays its to show: otherwise the film would break off on the wall and the
        queue would start the next one by itself."""
        playing = self.hub.state["video_id"] if self.hub.state else None
        if playing is not None and playing in video_ids:
            self.hub.granted = playing

    async def set_folder_lock(self, folder_id: str, hashed: Optional[Tuple[str, str, int]]) -> bool:
        """Locks a folder with a password (as UserStore.hashed makes it), changes the
        password, or with None takes the lock off. Everyone who had the folder open has to
        enter the password again. False if there is no such folder."""
        with self.db.transaction():
            if not self.folders.set_lock(folder_id, hashed):
                return False
            inside = self.videos.in_folder(folder_id)
            # Nothing behind a password waits in the shared queue.
            queue_changed = hashed is not None and self.queue.remove_videos(inside)
        if hashed is not None:
            self.keep_showing(inside)
        self.unlocks.close_all(folder_id)
        if queue_changed:
            await self.playback.queue_changed()
        return True

    # ------------------------------------------------------------- connections

    async def drop_lost_connections(self) -> None:
        """Closes live connections whose login stopped working: a deleted user, a changed
        password, a logout or a disconnected projector. Otherwise an open remote would keep
        working until the phone reconnects."""
        hub = self.hub
        for ws in list(hub.remotes) + ([hub.tv] if hub.tv is not None else []):
            if self.auth.current_user(ws) is None:
                with suppress(Exception):
                    await ws.close(code=WS_UNAUTHORIZED)
