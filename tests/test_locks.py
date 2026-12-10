"""Locked folders: a password on a folder, and what a phone without it is told."""
from __future__ import annotations

import sqlite3

from fastapi.testclient import TestClient

from helpers import (
    TOKEN,
    VIEWER_PASSWORD,
    add_fake_video,
    another,
    make_client,
    pair_key,
    pair_status,
    sign_in,
    start_pairing,
    stored,
    tv_state,
    video_ids,
)
from promin.db import DB_NAME, SCHEMA, SCHEMA_VERSION, Database
from promin.locks import Unlocks

PIN = "2468"


def locked_folder(client: TestClient, tmp_path, *videos: str, name: str = "Дорослим") -> str:
    """A folder with these videos in it, locked by `client`, who is left with it open."""
    folder = client.post("/api/folders", json={"name": name}).json()["id"]
    for video_id in videos:
        add_fake_video(client, tmp_path, video_id)
        assert client.post("/api/videos/%s/folder" % video_id, json={"folder": folder}).status_code == 200
    assert client.put("/api/folders/%s/password" % folder, json={"password": PIN}).status_code == 204
    return folder


def unlock(client: TestClient, folder: str, password: str = PIN):
    return client.post("/api/folders/%s/unlock" % folder, json={"password": password})


def lock(client: TestClient, folder: str) -> None:
    assert client.post("/api/folders/%s/lock" % folder).status_code == 204


def folder_view(client: TestClient, folder: str) -> dict:
    return next(f for f in client.get("/api/videos").json()["folders"] if f["id"] == folder)


def test_a_locked_folder_hides_its_videos(client, viewer, tmp_path):
    add_fake_video(client, tmp_path, "toon")
    folder = locked_folder(client, tmp_path, "adult")
    # Whoever set the password is inside; nobody else is.
    assert video_ids(client) == {"toon", "adult"}
    assert folder_view(client, folder) == {
        "id": folder, "name": "Дорослим", "locked": True, "count": 1, "open": True,
    }
    assert video_ids(viewer) == {"toon"}
    # Not even how many videos there are.
    assert folder_view(viewer, folder) == {
        "id": folder, "name": "Дорослим", "locked": True, "count": None, "open": False,
    }
    # By id the video reads as one that does not exist, whatever is asked of it.
    assert viewer.get("/media/adult").status_code == 404
    assert viewer.get("/thumb/adult").status_code == 404
    assert viewer.post("/api/videos/adult/retry").status_code == 404
    assert viewer.post("/api/videos/adult/folder", json={"folder": None}).status_code == 404
    assert viewer.delete("/api/videos/adult").status_code == 404
    assert viewer.post("/api/queue", json={"video_id": "adult"}).status_code == 404
    assert client.get("/media/adult").status_code == 200
    assert client.get("/thumb/adult").status_code == 200
    assert client.app.state.services.videos.get("adult") is not None


def test_the_password_opens_the_folder_for_one_phone(client, viewer, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    assert unlock(viewer, folder, "0000").status_code == 403
    assert video_ids(viewer) == set()
    assert unlock(viewer, folder).status_code == 204
    assert video_ids(viewer) == {"adult"}
    assert viewer.get("/media/adult").status_code == 200

    # Another phone of the same user is another session: it has to enter the password too.
    second = another(client)
    assert sign_in(second, "olena", VIEWER_PASSWORD).status_code == 303
    assert video_ids(second) == set()

    # Leaving the folder locks it again, for that phone only.
    lock(viewer, folder)
    assert video_ids(viewer) == set()
    assert viewer.get("/media/adult").status_code == 404
    assert video_ids(client) == {"adult"}


def test_the_password_is_stored_as_a_hash(client, tmp_path):
    folder = locked_folder(client, tmp_path)
    row = stored(client, "SELECT * FROM folders WHERE id = ?", folder)[0]
    assert row["hash"] and row["salt"] and row["rounds"]
    assert PIN not in (row["hash"], row["salt"])


def test_wrong_passwords_are_limited(client, viewer, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    for _ in range(5):
        assert unlock(viewer, folder, "0000").status_code == 403
    # The right one is refused too, until the wait is over.
    assert unlock(viewer, folder).status_code == 429
    assert video_ids(viewer) == set()


def test_a_right_password_does_not_use_up_the_attempts(client, viewer, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    for _ in range(10):
        assert unlock(viewer, folder).status_code == 204


def test_an_administrator_opens_a_folder_with_the_login_password(client, viewer, tmp_path):
    """The way back in after a forgotten folder password. A viewer has no such way."""
    folder = locked_folder(client, tmp_path, "adult")
    lock(client, folder)
    assert video_ids(client) == set()
    assert unlock(viewer, folder, VIEWER_PASSWORD).status_code == 403
    assert unlock(client, folder, TOKEN).status_code == 204
    assert video_ids(client) == {"adult"}


def test_changing_a_locked_folder_takes_having_it_open(client, viewer, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    assert viewer.patch("/api/folders/" + folder, json={"name": "x"}).status_code == 403
    assert viewer.put("/api/folders/%s/password" % folder, json={"password": "1111"}).status_code == 403
    assert viewer.delete("/api/folders/%s/password" % folder).status_code == 403
    # Deleting it would leave its videos in the library for everyone.
    assert viewer.delete("/api/folders/" + folder).status_code == 403
    assert video_ids(viewer) == set()
    assert unlock(viewer, folder, "1111").status_code == 403

    assert unlock(viewer, folder).status_code == 204
    assert viewer.patch("/api/folders/" + folder, json={"name": "Кіно"}).status_code == 200
    assert viewer.delete("/api/folders/" + folder).status_code == 204
    assert video_ids(viewer) == {"adult"}


def test_a_new_password_closes_the_folder_for_everyone_else(client, viewer, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    assert unlock(viewer, folder).status_code == 204
    assert client.put("/api/folders/%s/password" % folder, json={"password": "13579"}).status_code == 204
    assert video_ids(client) == {"adult"}
    assert video_ids(viewer) == set()
    assert unlock(viewer, folder).status_code == 403
    assert unlock(viewer, folder, "13579").status_code == 204


def test_the_lock_comes_off(client, viewer, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    assert client.delete("/api/folders/%s/password" % folder).status_code == 204
    assert video_ids(viewer) == {"adult"}
    assert folder_view(viewer, folder)["locked"] is False
    assert stored(client, "SELECT hash FROM folders WHERE id = ?", folder)[0]["hash"] is None
    # Opening a folder that is not locked is not an error: the lock came off meanwhile.
    assert unlock(viewer, folder, "whatever").status_code == 204
    assert unlock(viewer, "nope").status_code == 404


def test_a_folder_password_has_a_length(client):
    folder = client.post("/api/folders", json={"name": "a"}).json()["id"]
    for password in ("", "123", "x" * 201):
        assert client.put("/api/folders/%s/password" % folder, json={"password": password}).status_code == 400
    assert folder_view(client, folder)["locked"] is False
    assert client.put("/api/folders/nope/password", json={"password": PIN}).status_code == 404


def test_a_video_goes_into_a_locked_folder_without_the_password(client, viewer, tmp_path):
    """That only hides it. An upload does not: it would land where everyone sees it."""
    folder = locked_folder(client, tmp_path)
    add_fake_video(client, tmp_path, "aaa")
    assert viewer.post("/api/videos/aaa/folder", json={"folder": folder}).status_code == 200
    assert video_ids(viewer) == set()
    assert video_ids(client) == {"aaa"}
    headers = {"X-Filename": "a.mp4", "X-Folder": folder}
    assert viewer.post("/api/videos", content=b"x" * 100, headers=headers).status_code == 403
    r = client.post("/api/videos", content=b"x" * 100, headers=headers)
    assert r.status_code == 201 and r.json()["folder"] == folder


def test_batch_delete_skips_what_is_behind_a_password(client, tmp_path):
    folder = locked_folder(client, tmp_path, "adult")
    add_fake_video(client, tmp_path, "toon")
    lock(client, folder)
    r = client.post("/api/videos/delete", json={"ids": ["toon", "adult"]})
    assert r.json() == {"deleted": ["toon"], "missing": ["adult"]}
    assert client.app.state.services.videos.get("adult") is not None


def test_a_paired_projector_sees_nothing_of_a_locked_folder(client, projector, tmp_path):
    locked_folder(client, tmp_path, "adult")
    pairing = start_pairing(projector)
    client.post("/api/pair/approve", json=pair_key(pairing))
    pair_status(projector, pairing["token"])
    assert video_ids(projector) == set()
    assert projector.get("/media/adult").status_code == 404
    assert projector.get("/thumb/adult").status_code == 404


def test_folders_are_locked_after_a_restart_and_closed(tmp_path):
    with make_client(tmp_path) as c:
        folder = locked_folder(c, tmp_path, "adult")
        assert video_ids(c) == {"adult"}
    with make_client(tmp_path) as c:
        assert video_ids(c) == set()
        assert unlock(c, folder).status_code == 204
        assert video_ids(c) == {"adult"}


def test_an_open_folder_closes_when_left_unused():
    unlocks = Unlocks(ttl=60)
    unlocks.open("phone", "f1")
    assert unlocks.is_open("phone", "f1")
    assert not unlocks.is_open("other", "f1") and not unlocks.is_open("phone", "f2")
    unlocks._until[("phone", "f1")] -= 61
    assert not unlocks.is_open("phone", "f1")


# ---------------------------------------------------------------- the queue


def queue_ids(client: TestClient) -> list:
    return [q["video_id"] for q in client.get("/api/queue").json()["queue"]]


def test_nothing_behind_a_password_waits_in_the_queue(client, tmp_path):
    for video_id in ("toon", "later"):
        add_fake_video(client, tmp_path, video_id)
        client.post("/api/queue", json={"video_id": video_id})
    folder = locked_folder(client, tmp_path, "adult")
    # Not even for the phone that has the folder open: the queue plays by itself.
    assert client.post("/api/queue", json={"video_id": "adult"}).status_code == 409
    assert queue_ids(client) == ["toon", "later"]
    # A queued video that moves behind the password leaves the queue.
    with client.websocket_connect("/ws?role=remote") as remote:
        assert remote.receive_json() == {"type": "tv", "connected": False}
        assert [q["video_id"] for q in remote.receive_json()["queue"]] == ["toon", "later"]
        client.post("/api/videos/later/folder", json={"folder": folder})
        assert [q["video_id"] for q in remote.receive_json()["queue"]] == ["toon"]
    assert [row["video_id"] for row in stored(client, "SELECT video_id FROM queue")] == ["toon"]


def test_locking_a_folder_takes_its_videos_out_of_the_queue(client, tmp_path):
    folder = client.post("/api/folders", json={"name": "Кіно"}).json()["id"]
    for video_id in ("toon", "film"):
        add_fake_video(client, tmp_path, video_id)
        client.post("/api/queue", json={"video_id": video_id})
    client.post("/api/videos/film/folder", json={"folder": folder})
    assert queue_ids(client) == ["toon", "film"]
    assert client.put("/api/folders/%s/password" % folder, json={"password": PIN}).status_code == 204
    assert queue_ids(client) == ["toon"]
    assert [row["video_id"] for row in stored(client, "SELECT video_id FROM queue")] == ["toon"]


# ------------------------------------------------------------ the projector


def load(remote, video_id: str) -> None:
    remote.send_json({"type": "command", "action": "load", "video_id": video_id})


def test_the_projector_shows_what_a_phone_with_the_folder_open_sends(client, viewer, projector, tmp_path):
    locked_folder(client, tmp_path, "adult", "other")
    add_fake_video(client, tmp_path, "toon")
    pairing = start_pairing(projector)
    client.post("/api/pair/approve", json=pair_key(pairing))
    pair_status(projector, pairing["token"])

    with projector.websocket_connect("/ws?role=tv") as tv, \
            client.websocket_connect("/ws?role=remote") as remote, \
            viewer.websocket_connect("/ws?role=remote") as kid:
        assert remote.receive_json()["connected"] is True
        assert kid.receive_json()["connected"] is True

        # A phone without the password cannot start the video, even knowing its id.
        load(kid, "adult")
        assert kid.receive_json() == {"type": "error", "message": "Це відео недоступне"}
        assert projector.get("/media/adult").status_code == 404

        load(remote, "adult")
        assert tv.receive_json() == {
            "type": "command", "action": "load", "video_id": "adult", "name": "adult.mp4",
            "light": False,
        }
        # The projector's screen gets this one video, and nobody else gets it through that.
        assert projector.get("/media/adult").status_code == 200
        assert projector.get("/media/other").status_code == 404
        assert viewer.get("/media/adult").status_code == 404
        assert video_ids(projector) == {"toon"}

        # Until something else is shown, or the show is stopped.
        load(kid, "toon")
        assert tv.receive_json()["video_id"] == "toon"
        assert projector.get("/media/adult").status_code == 404
        load(remote, "adult")
        assert tv.receive_json()["video_id"] == "adult"
        assert projector.get("/media/adult").status_code == 200
        kid.send_json({"type": "command", "action": "stop"})
        assert tv.receive_json() == {"type": "command", "action": "stop"}
        assert projector.get("/media/adult").status_code == 404


def test_the_projector_keeps_its_video_across_a_reconnect_but_another_screen_does_not(
    client, projector, tmp_path
):
    locked_folder(client, tmp_path, "adult")
    pairing = start_pairing(projector)
    client.post("/api/pair/approve", json=pair_key(pairing))
    pair_status(projector, pairing["token"])
    with client.websocket_connect("/ws?role=remote") as remote:
        remote.receive_json()
        with projector.websocket_connect("/ws?role=tv") as tv:
            assert remote.receive_json()["connected"] is True
            load(remote, "adult")
            assert tv.receive_json()["video_id"] == "adult"
        assert remote.receive_json()["connected"] is False
        # The network blinked: the film goes on.
        assert projector.get("/media/adult").status_code == 200
        with projector.websocket_connect("/ws?role=tv"):
            assert remote.receive_json()["connected"] is True
            assert projector.get("/media/adult").status_code == 200
            # A phone sends the projector away: nothing is left to it.
            remote.send_json({"type": "command", "action": "disconnect"})
            assert remote.receive_json()["connected"] is False
    assert projector.get("/media/adult").status_code == 404


def test_a_video_that_goes_behind_a_password_while_it_plays_is_not_cut_off(client, projector, tmp_path):
    folder = client.post("/api/folders", json={"name": "Кіно"}).json()["id"]
    for video_id in ("film", "other"):
        add_fake_video(client, tmp_path, video_id)
        client.post("/api/videos/%s/folder" % video_id, json={"folder": folder})
    pairing = start_pairing(projector)
    client.post("/api/pair/approve", json=pair_key(pairing))
    pair_status(projector, pairing["token"])
    with projector.websocket_connect("/ws?role=tv") as tv, client.websocket_connect("/ws?role=remote") as remote:
        assert remote.receive_json()["connected"] is True
        load(remote, "film")
        assert tv.receive_json()["video_id"] == "film"
        tv.send_json(tv_state(video_id="film", name="film.mp4", paused=False))
        assert remote.receive_json()["video_id"] == "film"
        assert client.put("/api/folders/%s/password" % folder, json={"password": PIN}).status_code == 204
        assert projector.get("/media/film").status_code == 200
        assert projector.get("/media/other").status_code == 404


def test_a_long_login_password_still_opens_a_folder(tmp_path):
    token = "t" * 300
    with make_client(tmp_path, login=False, token=token) as c:
        c.follow_redirects = False
        assert sign_in(c, password=token).status_code == 303
        folder = locked_folder(c, tmp_path, "adult")
        lock(c, folder)
        assert unlock(c, folder, token[:200]).status_code == 403
        assert unlock(c, folder, token).status_code == 204
        assert unlock(c, folder, "x" * 5000).status_code == 403


def test_the_queue_never_starts_a_video_that_went_behind_a_password(client, tmp_path):
    """One locked past the queue's own care (straight in the data) is still skipped."""
    folder = client.post("/api/folders", json={"name": "Кіно"}).json()["id"]
    for video_id in ("film", "toon"):
        add_fake_video(client, tmp_path, video_id)
        client.post("/api/queue", json={"video_id": video_id})
    svc = client.app.state.services
    svc.videos.update("film", folder=folder)
    svc.folders.set_lock(folder, ("00", "aa", 1))
    assert queue_ids(client) == ["toon"]
    with client.websocket_connect("/ws?role=tv") as tv, client.websocket_connect("/ws?role=remote") as remote:
        remote.send_json({"type": "command", "action": "next"})
        assert tv.receive_json()["video_id"] == "toon"
    assert svc.hub.granted is None


# ------------------------------------------------------------------ the data


def test_a_database_of_the_version_before_locks_is_brought_up_to_date(tmp_path):
    conn = sqlite3.connect(str(tmp_path / DB_NAME))
    conn.executescript(SCHEMA + "PRAGMA user_version=1;")
    conn.execute("INSERT INTO folders (id, name, created) VALUES ('f1', 'Фільми', 1)")
    conn.commit()
    conn.close()
    with make_client(tmp_path) as c:
        assert c.get("/api/videos").json()["folders"] == [
            {"id": "f1", "name": "Фільми", "locked": False, "count": 0, "open": False},
        ]
        assert c.put("/api/folders/f1/password", json={"password": PIN}).status_code == 204
    db = Database(tmp_path / DB_NAME)
    db.open()
    assert db.one("PRAGMA user_version")[0] == SCHEMA_VERSION
    assert db.all("SELECT light FROM videos") == []  # the column of the version after is there too
    assert db.one("SELECT hash FROM folders")["hash"]
    db.close()
