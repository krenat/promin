"""Locked folders: which of them each phone has open right now."""
from __future__ import annotations

import time
from typing import Dict, Tuple

# A folder password may be a short PIN: it keeps children out, and attempts are limited.
FOLDER_PASSWORD_MIN = 4
FOLDER_PASSWORD_MAX = 200
# A folder left open closes by itself after this long without use.
UNLOCK_IDLE_TTL = 30 * 60


class Unlocks:
    """Who has which locked folder open. A folder is opened by one login on one phone (its
    session), never for everyone. Lives in memory: a restart closes every folder."""

    def __init__(self, ttl: float = UNLOCK_IDLE_TTL) -> None:
        self.ttl = ttl
        self._until: Dict[Tuple[str, str], float] = {}

    def open(self, who: str, folder_id: str) -> None:
        now = time.monotonic()
        for key in [key for key, until in self._until.items() if until <= now]:
            del self._until[key]
        self._until[(who, folder_id)] = now + self.ttl

    def is_open(self, who: str, folder_id: str) -> bool:
        """Whether this session has the folder open; asking counts as using it."""
        key = (who, folder_id)
        now = time.monotonic()
        if self._until.get(key, 0.0) <= now:
            self._until.pop(key, None)
            return False
        self._until[key] = now + self.ttl
        return True

    def close(self, who: str, folder_id: str) -> None:
        self._until.pop((who, folder_id), None)

    def close_all(self, folder_id: str) -> None:
        """Closes a folder for everyone: its password changed or it is gone."""
        for key in [key for key in self._until if key[1] == folder_id]:
            del self._until[key]
