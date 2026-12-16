"""Processing a video: the plan from ffprobe, the ffmpeg command, thumbnails, quality."""
from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from helpers import (
    FFMPEG,
    NEW_ENCODING,
    add_fake_video,
    make_client,
    needs_ffmpeg,
    probe_video,
    upload,
    wait_done,
    wait_light,
)
from promin.encoding import LIGHT_KBPS, Encoding
from promin.ffmpeg import (
    HDR_FILTER_ZSCALE,
    ProcessingError,
    build_ffmpeg_args,
    plan_encode,
    thumbnail_args,
    video_info,
)


def fake_probe(**video) -> dict:
    stream = {
        "codec_type": "video", "codec_name": "h264", "pix_fmt": "yuv420p",
        "width": 1920, "height": 1080, "avg_frame_rate": "30/1", "bit_rate": "6000000",
    }
    stream.update(video)
    return {
        "streams": [stream, {"codec_type": "audio", "codec_name": "aac"}],
        "format": {"duration": "12.5"},
    }


SETTINGS = Encoding()


def test_plain_h264_is_remuxed():
    plan = plan_encode(fake_probe(), SETTINGS)
    assert plan["mode"] == "remux"
    assert plan["duration"] == 12.5


@pytest.mark.parametrize(
    "video",
    [
        {"codec_name": "hevc"},
        {"pix_fmt": "yuv420p10le"},
        {"color_transfer": "smpte2084"},
        {"color_transfer": "arib-std-b67"},
        {"width": 3840, "height": 2160},
        {"width": 1080, "height": 1920},
        {"avg_frame_rate": "120/1"},
        {"bit_rate": "40000000"},
        {"side_data_list": [{"rotation": -90}]},
        {"tags": {"rotate": "90"}},
    ],
)
def test_everything_else_is_transcoded(video):
    assert plan_encode(fake_probe(**video), SETTINGS)["mode"] == "transcode"


def test_only_audio_is_transcoded_when_video_already_fits():
    probe = fake_probe()
    probe["streams"][1]["codec_name"] = "ac3"
    assert plan_encode(probe, SETTINGS)["mode"] == "audio"
    # AAC 5.1 is downmixed to stereo too, without touching the picture.
    surround = fake_probe()
    surround["streams"][1]["channels"] = 6
    assert plan_encode(surround, SETTINGS)["mode"] == "audio"


def test_unfit_video_is_fully_transcoded_whatever_the_audio():
    probe = fake_probe(codec_name="hevc")
    probe["streams"][1]["codec_name"] = "ac3"
    assert plan_encode(probe, SETTINGS)["mode"] == "transcode"


def test_audio_only_args_copy_video():
    probe = fake_probe()
    probe["streams"][1]["codec_name"] = "ac3"
    plan = plan_encode(probe, SETTINGS)
    args = build_ffmpeg_args("ffmpeg", Path("in.mkv"), Path("out.mp4"), plan, SETTINGS, None)
    assert args[args.index("-c:v") + 1] == "copy"
    assert args[args.index("-c:a") + 1] == "aac"
    assert args[args.index("-ac") + 1] == "2"
    assert "-vf" not in args and "libx264" not in args
    assert "+faststart" in args


def test_file_without_video_is_rejected():
    with pytest.raises(ProcessingError):
        plan_encode({"streams": [{"codec_type": "audio", "codec_name": "aac"}]}, SETTINGS)


def test_transcode_args_follow_the_plan():
    plan = plan_encode(fake_probe(color_transfer="smpte2084", avg_frame_rate="240/1"), SETTINGS)
    args = build_ffmpeg_args("ffmpeg", Path("in.mov"), Path("out.mp4"), plan, SETTINGS, HDR_FILTER_ZSCALE)
    filters = args[args.index("-vf") + 1]
    assert filters.startswith("scale=")
    assert filters.index("scale=") < filters.index(HDR_FILTER_ZSCALE)
    assert "fps=60" in filters
    assert filters.endswith("format=yuv420p")
    assert args[args.index("-maxrate") + 1] == "6000k"  # the source bitrate
    assert "-force_key_frames" in args
    assert args[args.index("-color_trc") + 1] == "bt709"


def test_remux_args_copy_streams():
    plan = plan_encode(fake_probe(), SETTINGS)
    args = build_ffmpeg_args("ffmpeg", Path("in.mp4"), Path("out.mp4"), plan, SETTINGS, None)
    assert args[args.index("-c") + 1] == "copy"
    assert "-vf" not in args
    assert "+faststart" in args


def test_thumbnail_is_taken_away_from_the_start_of_long_videos():
    args = thumbnail_args("ffmpeg", Path("in.mp4"), Path("out.jpg"), 1600.0)
    assert args[args.index("-ss") + 1] == "160.00"
    assert args[args.index("-vf") + 1].startswith("thumbnail=")
    short = thumbnail_args("ffmpeg", Path("in.mp4"), Path("out.jpg"), 4.0)
    assert short[short.index("-ss") + 1] == "1.00"
    assert "thumbnail=" not in short[short.index("-vf") + 1]


@needs_ffmpeg
def test_long_video_gets_a_thumbnail(client, tmp_path, tmp_path_factory):
    clip = tmp_path_factory.mktemp("long") / "long.mp4"
    subprocess.run(
        [
            FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25",
            "-t", "25", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(clip),
        ],
        check=True,
    )
    video = wait_done(client, upload(client, clip.read_bytes()).json()["id"])
    assert video["status"] == "ready", video["error"]
    assert video["thumb"] is True and video["thumb_v"] == 2
    assert client.get("/thumb/" + video["id"]).content[:2] == b"\xff\xd8"
    assert not list((tmp_path / "thumbs").glob("*.tmp.jpg"))


@needs_ffmpeg
def test_old_thumbnails_are_remade_on_start(tmp_path, small_clip):
    for folder in ("uploads", "videos", "thumbs"):
        (tmp_path / folder).mkdir()
    (tmp_path / "videos" / "abc.mp4").write_bytes(small_clip)
    (tmp_path / "thumbs" / "abc.jpg").write_bytes(b"old black frame")
    item = {
        "id": "abc", "name": "clip.mp4", "size": len(small_clip), "status": "ready",
        "created": 1.0, "source": "abc.mp4", "duration": 1.0, "thumb": True, "error": None,
    }
    (tmp_path / "videos.json").write_text(json.dumps({"abc": item}), encoding="utf-8")

    with make_client(tmp_path) as c:
        deadline = time.time() + 30
        while time.time() < deadline:
            video = c.get("/api/videos").json()["videos"][0]
            if video.get("thumb_v") == 2:
                break
            time.sleep(0.1)
        assert video["thumb_v"] == 2 and video["thumb"] is True
        assert c.get("/thumb/abc").content[:2] == b"\xff\xd8"


def stream_md5(path: Path, stream: str) -> str:
    """Checksum of a track without re-encoding: identical if the track was copied."""
    return subprocess.run(
        [FFMPEG, "-v", "error", "-i", str(path), "-map", stream, "-c", "copy", "-f", "md5", "-"],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


@needs_ffmpeg
def test_surround_ac3_audio_is_converted_without_touching_video(client, tmp_path, tmp_path_factory):
    source = tmp_path_factory.mktemp("ac3") / "film.mkv"
    subprocess.run(
        [
            FFMPEG, "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25",
            "-f", "lavfi", "-i", "anoisesrc=color=pink:sample_rate=48000",
            "-t", "3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "ac3", "-ac", "6", str(source),
        ],
        check=True,
    )
    created = upload(client, source.read_bytes(), name="film.mkv").json()
    video = wait_done(client, created["id"])
    assert video["status"] == "ready", video["error"]

    ready = tmp_path / "videos" / (video["id"] + ".mp4")
    audio = json.loads(subprocess.run(
        [
            shutil.which("ffprobe"), "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=codec_name,channels", "-of", "json", str(ready),
        ],
        check=True, capture_output=True, text=True,
    ).stdout)["streams"][0]
    assert (audio["codec_name"], audio["channels"]) == ("aac", 2)
    # The video track is the same, bit for bit.
    assert stream_md5(ready, "0:v:0") == stream_md5(source, "0:v:0")


def audio_errors(path: Path) -> str:
    return subprocess.run(
        [FFMPEG, "-v", "error", "-i", str(path), "-map", "0:a:0", "-f", "null", "-"],
        check=True, capture_output=True, text=True,
    ).stderr


def audio_duration(path: Path) -> float:
    """How much sound there really is, whatever the timestamps say."""
    pcm = subprocess.run(
        [FFMPEG, "-v", "quiet", "-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", "8000",
         "-f", "s16le", "-"],
        check=True, capture_output=True,
    ).stdout
    return len(pcm) / 2 / 8000


def spoil_audio(source: Path, out: Path, which: str) -> None:
    """Spoils every byte of the audio packets that the expression picks by their number n."""
    subprocess.run(
        [
            FFMPEG, "-v", "error", "-y", "-i", str(source), "-c", "copy",
            "-bsf:a", "noise=amount='if(%s,1,0)'" % which, str(out),
        ],
        check=True,
    )


@needs_ffmpeg
def test_video_with_hopeless_audio_is_kept_as_it_is(client, tmp_path, tmp_path_factory, small_clip):
    folder = tmp_path_factory.mktemp("hopeless")
    # How much damage ffmpeg puts up with depends on its version: this one refuses to
    # re-encode any sound, and does everything else.
    picky = folder / "ffmpeg"
    picky.write_text('#!/bin/sh\ncase "$*" in *aresample*) exit 69;; esac\nexec "%s" "$@"\n' % FFMPEG)
    picky.chmod(0o755)
    client.app.state.services.transcoder.ffmpeg = str(picky)
    whole, damaged = folder / "whole.mp4", folder / "damaged.mp4"
    whole.write_bytes(small_clip)
    spoil_audio(whole, damaged, "mod(n,10)")  # nine packets in ten
    video = wait_done(client, upload(client, damaged.read_bytes()).json()["id"])
    assert video["status"] == "ready", video["error"]
    ready = tmp_path / "videos" / (video["id"] + ".mp4")
    assert stream_md5(ready, "0:v:0") == stream_md5(damaged, "0:v:0")
    assert stream_md5(ready, "0:a:0") == stream_md5(damaged, "0:a:0")


@needs_ffmpeg
def test_damaged_audio_is_reencoded_without_touching_video(client, tmp_path, tmp_path_factory):
    folder = tmp_path_factory.mktemp("damaged")
    whole, damaged = folder / "whole.mp4", folder / "damaged.mp4"
    subprocess.run(
        [
            FFMPEG, "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30",
            "-f", "lavfi", "-i", "sine=frequency=440",
            "-t", "20", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-ac", "2", str(whole),
        ],
        check=True,
    )
    spoil_audio(whole, damaged, "eq(mod(n,20),10)")  # one packet in twenty
    assert audio_errors(damaged)

    video = wait_done(client, upload(client, damaged.read_bytes()).json()["id"])
    assert video["status"] == "ready", video["error"]
    ready = tmp_path / "videos" / (video["id"] + ".mp4")
    assert audio_errors(ready) == ""
    assert stream_md5(ready, "0:v:0") == stream_md5(damaged, "0:v:0")
    # What was lost is silence now: the sound does not run ahead of the picture.
    assert abs(audio_duration(ready) - 20) < 0.2

    # Sound that is whole is copied as it is.
    video = wait_done(client, upload(client, whole.read_bytes()).json()["id"])
    ready = tmp_path / "videos" / (video["id"] + ".mp4")
    assert stream_md5(ready, "0:a:0") == stream_md5(whole, "0:a:0")


def test_transcoded_bitrate_follows_the_source():
    # A low-bitrate original is not inflated to the configured ceiling.
    plan = plan_encode(fake_probe(codec_name="mpeg4", bit_rate="2000000"), SETTINGS)
    assert plan["mode"] == "transcode" and plan["max_rate_kbps"] == 2000
    # More efficient codecs get headroom, because H.264 needs more bits.
    assert plan_encode(fake_probe(codec_name="hevc", bit_rate="2000000"), SETTINGS)["max_rate_kbps"] == 3600
    # A high-bitrate original is still held to the ceiling.
    assert plan_encode(fake_probe(bit_rate="40000000"), SETTINGS)["max_rate_kbps"] == 8000
    # An unknown source bitrate leaves the ceiling as configured.
    probe = fake_probe(codec_name="hevc")
    del probe["streams"][0]["bit_rate"]
    assert plan_encode(probe, SETTINGS)["max_rate_kbps"] == 8000


def test_encoding_limits_decide_what_is_transcoded():
    uhd = fake_probe(width=3840, height=2160, bit_rate="20000000")
    assert plan_encode(uhd, SETTINGS)["mode"] == "transcode"
    roomy = Encoding(max_height=2160, max_bitrate_kbps=30000)
    assert plan_encode(uhd, roomy)["mode"] == "remux"
    # A lower limit sends even a 1080p file to transcoding.
    assert plan_encode(fake_probe(), Encoding(max_height=720))["mode"] == "transcode"
    assert plan_encode(fake_probe(avg_frame_rate="60/1"), Encoding(max_fps=30))["mode"] == "transcode"


def test_transcode_args_use_the_encoding_settings():
    encoding = Encoding(
        max_height=720, max_fps=30, max_bitrate_kbps=4000, crf=18,
        audio_bitrate_kbps=192, x264_preset="fast",
    )
    plan = plan_encode(fake_probe(avg_frame_rate="60/1", bit_rate="9000000"), encoding)
    args = build_ffmpeg_args("ffmpeg", Path("in.mp4"), Path("out.mp4"), plan, encoding, None)
    filters = args[args.index("-vf") + 1]
    assert "min(1280,iw)" in filters and "min(720,ih)" in filters and "fps=30" in filters
    assert args[args.index("-crf") + 1] == "18"
    assert args[args.index("-preset") + 1] == "fast"
    assert args[args.index("-maxrate") + 1] == "4000k"
    assert args[args.index("-bufsize") + 1] == "8000k"
    assert args[args.index("-b:a") + 1] == "192k"


def test_video_info_reads_the_finished_file():
    probe = fake_probe(avg_frame_rate="30000/1001")
    probe["streams"][1]["channels"] = 2
    assert video_info(probe) == {
        "width": 1920, "height": 1080, "fps": 29.97, "bitrate_kbps": 6000,
        "video_codec": "h264", "audio_codec": "aac", "channels": 2,
    }
    # No stream bitrate: the file's overall bitrate stands in. No audio: said so.
    silent = {"streams": [{"codec_type": "video", "codec_name": "h264", "width": 640, "height": 360,
                           "avg_frame_rate": "25/1"}], "format": {"bit_rate": "1500000"}}
    info = video_info(silent)
    assert info["bitrate_kbps"] == 1500 and info["audio_codec"] is None and info["channels"] == 0
    assert video_info({"streams": [{"codec_type": "audio"}]}) is None


@needs_ffmpeg
def test_processed_video_reports_its_quality(client, small_clip):
    video = wait_done(client, upload(client, small_clip).json()["id"])
    info = video["info"]
    assert (info["width"], info["height"]) == (320, 240)
    assert info["video_codec"] == "h264" and info["audio_codec"] == "aac"
    assert 29 < info["fps"] < 31 and info["bitrate_kbps"] > 0


@needs_ffmpeg
def test_quality_is_read_for_videos_processed_before(tmp_path, small_clip):
    for folder in ("uploads", "videos", "thumbs"):
        (tmp_path / folder).mkdir()
    (tmp_path / "videos" / "abc.mp4").write_bytes(small_clip)
    item = {
        "id": "abc", "name": "clip.mp4", "size": len(small_clip), "status": "ready",
        "created": 1.0, "source": "abc.mp4", "duration": 1.0, "thumb": False, "thumb_v": 2,
        "error": None,
    }
    (tmp_path / "videos.json").write_text(json.dumps({"abc": item}), encoding="utf-8")
    with make_client(tmp_path) as c:
        deadline = time.time() + 30
        while time.time() < deadline:
            video = c.get("/api/videos").json()["videos"][0]
            if video.get("info"):
                break
            time.sleep(0.1)
        assert video["info"]["width"] == 320


def test_quality_is_not_read_for_unfinished_or_missing_files(tmp_path):
    item = {
        "id": "abc", "name": "clip.mp4", "size": 1, "status": "ready", "created": 1.0,
        "source": "abc.mp4", "duration": 1.0, "thumb": False, "thumb_v": 2, "error": None,
    }
    (tmp_path / "videos.json").write_text(json.dumps({"abc": item}), encoding="utf-8")
    with make_client(tmp_path) as c:
        time.sleep(0.3)
        # The file is not there: the card simply has no quality, and nothing breaks.
        assert c.get("/api/videos").json()["videos"][0]["info"] is None


def fake_tool(tmp_path: Path, name: str) -> str:
    """A stand-in for ffmpeg or ffprobe that hangs without a word."""
    path = tmp_path / name
    path.write_text("#!/bin/sh\nexec sleep 30\n")
    path.chmod(0o755)
    return str(path)


@needs_ffmpeg
def test_stuck_ffmpeg_is_stopped(client, tmp_path, small_clip):
    transcoder = client.app.state.services.transcoder
    transcoder.ffmpeg = fake_tool(tmp_path, "ffmpeg")
    transcoder.stall_seconds = 1
    started = time.time()
    video = wait_done(client, upload(client, small_clip).json()["id"], timeout=20)
    assert video["status"] == "error" and "завис" in video["error"]
    assert time.time() - started < 15
    assert not list((tmp_path / "videos").glob("*.tmp.mp4"))


def test_stuck_ffprobe_is_stopped(client, tmp_path, monkeypatch):
    from promin import transcode
    monkeypatch.setattr(transcode, "PROBE_TIMEOUT_SECONDS", 1)
    transcoder = client.app.state.services.transcoder
    transcoder.ffmpeg = transcoder.ffmpeg or "/bin/false"
    transcoder.ffprobe = fake_tool(tmp_path, "ffprobe")
    video = wait_done(client, upload(client, b"x" * 100).json()["id"], timeout=20)
    assert video["status"] == "error" and "ffprobe" in video["error"]


def test_video_without_a_source_fails_instead_of_stopping_the_worker(client, tmp_path):
    client.app.state.services.videos.add({
        "id": "old", "name": "old.mp4", "size": 1, "status": "error", "created": time.time(),
    })
    assert client.post("/api/videos/old/retry").status_code == 409
    client.app.state.services.videos.update("old", status="queued")
    client.app.state.services.transcoder.enqueue("old")
    assert wait_done(client, "old")["status"] == "error"


def test_unexpected_failure_leaves_no_unfinished_file(client, tmp_path, small_clip, monkeypatch):
    from promin import transcode

    def explode(ffmpeg, src, dst, *args):
        dst.write_bytes(b"half")
        raise RuntimeError("boom")

    monkeypatch.setattr(transcode, "build_ffmpeg_args", explode)
    video = upload(client, small_clip).json()
    assert wait_done(client, video["id"])["status"] == "error"
    assert not list((tmp_path / "videos").glob("*.tmp.mp4"))


# ------------------------------------------------------------ the light version


def heavy_clip(folder: Path) -> bytes:
    """Three seconds of 1080p noise at about 8 Mbit/s: a video worth a light version."""
    path = folder / "heavy.mp4"
    subprocess.run(
        [
            FFMPEG, "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30",
            "-f", "lavfi", "-i", "sine=frequency=440",
            "-t", "3", "-vf", "noise=alls=20:allf=t,format=yuv420p",
            "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "8M", "-c:a", "aac", str(path),
        ],
        check=True,
    )
    return path.read_bytes()


def test_only_a_heavy_video_is_worth_a_light_version():
    from promin.transcode import needs_light

    def video(**fields) -> dict:
        return {"size": None, "duration": None, "info": None, **fields}

    megabyte = 1000 * 1000
    assert needs_light(video(size=60 * megabyte, duration=60.0))        # 8 Mbit/s
    assert not needs_light(video(size=22 * megabyte, duration=60.0))    # under 3 Mbit/s
    # Without a length the bitrate that ffprobe read stands in; with nothing known, no.
    assert needs_light(video(info={"bitrate_kbps": 8000}))
    assert not needs_light(video(info={"bitrate_kbps": 3000}))
    assert not needs_light(video())
    # A frame larger than the light one is worth it at any bitrate: a weak projector may
    # not keep up with decoding it.
    assert needs_light(video(size=22 * megabyte, duration=60.0, info={"height": 1080}))
    assert not needs_light(video(size=22 * megabyte, duration=60.0, info={"height": 720}))


def test_the_light_version_is_small_and_cheap():
    light = Encoding(crf=27, x264_preset="fast").for_light()
    assert (light.max_height, light.max_fps, light.max_bitrate_kbps) == (720, 30, LIGHT_KBPS)
    assert light.crf == 28 and light.x264_preset == "fast"  # coarser, within what x264 is asked for
    assert light.problem() is None
    plan = plan_encode(fake_probe(bit_rate="8000000"), light)
    assert plan["mode"] == "transcode" and plan["max_rate_kbps"] == LIGHT_KBPS


@needs_ffmpeg
def test_a_heavy_video_gets_a_light_version(client, tmp_path, tmp_path_factory):
    video = wait_done(client, upload(client, heavy_clip(tmp_path_factory.mktemp("heavy"))).json()["id"])
    assert video["status"] == "ready", video["error"]
    video = wait_light(client, video["id"])
    full = tmp_path / "videos" / (video["id"] + ".mp4")
    light = tmp_path / "videos" / (video["id"] + ".light.mp4")
    assert 0 < video["light"] <= LIGHT_KBPS * 1.25
    assert light.stat().st_size < full.stat().st_size * 0.8
    assert probe_video(light)["height"] == 720 and probe_video(full)["height"] == 1080
    assert not list((tmp_path / "videos").glob("*.tmp.mp4"))

    assert client.get("/media/" + video["id"]).content == full.read_bytes()
    assert client.get("/media/" + video["id"] + "?q=light").content == light.read_bytes()
    first = client.get("/media/" + video["id"] + "?q=light", headers={"Range": "bytes=0-0"})
    assert first.status_code == 206 and len(first.content) == 1  # what the projector asks before a reload

    # The projector is told that there is something to fall back on.
    with client.websocket_connect("/ws?role=tv") as tv, client.websocket_connect("/ws?role=remote") as remote:
        remote.receive_json()
        remote.send_json({"type": "command", "action": "load", "video_id": video["id"]})
        assert tv.receive_json()["light"] is True

    assert client.delete("/api/videos/" + video["id"]).status_code == 204
    assert not light.exists() and not full.exists()


@needs_ffmpeg
def test_a_video_that_is_light_already_gets_none(client, tmp_path, small_clip):
    video = wait_done(client, upload(client, small_clip).json()["id"])
    video = wait_light(client, video["id"])
    assert video["light"] == 0
    assert not (tmp_path / "videos" / (video["id"] + ".light.mp4")).exists()
    # Asked for the light version, the server gives the only one there is.
    full = (tmp_path / "videos" / (video["id"] + ".mp4")).read_bytes()
    assert client.get("/media/" + video["id"] + "?q=light").content == full


@needs_ffmpeg
def test_light_versions_wait_until_they_are_switched_on(tmp_path, small_clip):
    with make_client(tmp_path) as c:
        assert c.put("/api/settings", json=NEW_ENCODING).status_code == 200  # light: False
        video = wait_done(c, upload(c, small_clip).json()["id"])
        time.sleep(0.5)
        assert c.get("/api/videos").json()["videos"][0]["light"] is None
        # Switched on, the videos that are there already are looked at too.
        assert c.put("/api/settings", json={**NEW_ENCODING, "light": True}).status_code == 200
        assert wait_light(c, video["id"])["light"] == 0


@needs_ffmpeg
def test_videos_processed_before_are_looked_at_on_start(tmp_path, small_clip):
    with make_client(tmp_path) as c:
        assert c.put("/api/settings", json=NEW_ENCODING).status_code == 200
        video = wait_done(c, upload(c, small_clip).json()["id"])
        assert c.put("/api/settings", json={**NEW_ENCODING, "light": True}).status_code == 200
        c.app.state.services.videos.update(video["id"], light=None)
    with make_client(tmp_path) as c:
        assert wait_light(c, video["id"])["light"] == 0


def test_a_light_version_that_fails_leaves_the_video_as_it_is(client, tmp_path):
    add_fake_video(client, tmp_path, "aaa")  # one byte is not a video: ffprobe refuses it
    services = client.app.state.services
    services.videos.update("aaa", size=60 * 1000 * 1000, duration=60.0)
    services.transcoder.ffmpeg = services.transcoder.ffmpeg or "/bin/false"
    services.transcoder.ffprobe = "/bin/false"
    services.transcoder.enqueue_light("aaa")
    video = wait_light(client, "aaa")
    assert (video["status"], video["light"], video["error"]) == ("ready", 0, None)
    assert client.get("/media/aaa?q=light").content == b"v"


def test_a_missing_light_file_falls_back_to_the_full_video(client, tmp_path):
    add_fake_video(client, tmp_path, "aaa")
    client.app.state.services.videos.update("aaa", light=2400)
    assert client.get("/media/aaa?q=light").content == b"v"
    (tmp_path / "videos" / "aaa.light.mp4").write_bytes(b"light")
    assert client.get("/media/aaa?q=light").content == b"light"
    assert client.get("/media/aaa").content == b"v"
    assert client.get("/media/aaa?q=other").content == b"v"


def test_light_versions_do_not_take_the_room_kept_for_uploads(tmp_path):
    with make_client(tmp_path, disk_reserve_bytes=10**18) as c:
        add_fake_video(c, tmp_path, "aaa")
        services = c.app.state.services
        services.videos.update("aaa", size=60 * 1000 * 1000, duration=60.0)
        services.transcoder.ffmpeg = services.transcoder.ffprobe = "/bin/false"
        services.transcoder.enqueue_light("aaa")
        time.sleep(0.5)
        # Not made, and not written off either: there may be room the next time.
        assert c.get("/api/videos").json()["videos"][0]["light"] is None
        assert not list((tmp_path / "videos").glob("*.light*"))


@needs_ffmpeg
def test_an_upload_does_not_wait_for_a_light_version(tmp_path, tmp_path_factory, small_clip):
    with make_client(tmp_path) as c:
        assert c.put("/api/settings", json=NEW_ENCODING).status_code == 200  # light: False
        heavy = wait_done(c, upload(c, heavy_clip(tmp_path_factory.mktemp("heavy"))).json()["id"])
        assert heavy["status"] == "ready", heavy["error"]

        # The light version is being made by an ffmpeg that takes for ever.
        transcoder = c.app.state.services.transcoder
        real, transcoder.ffmpeg = transcoder.ffmpeg, fake_tool(tmp_path, "ffmpeg")
        assert c.put("/api/settings", json={**NEW_ENCODING, "light": True}).status_code == 200
        deadline = time.time() + 20
        while transcoder._current_proc is None and time.time() < deadline:
            time.sleep(0.05)
        assert transcoder._current_proc is not None

        transcoder.ffmpeg = real
        started = time.time()
        small = wait_done(c, upload(c, small_clip).json()["id"], timeout=20)
        assert small["status"] == "ready", small["error"]
        assert time.time() - started < 15
        # And the light version that was stopped is made afterwards.
        assert wait_light(c, heavy["id"])["light"] > 0
        assert not list((tmp_path / "videos").glob("*.tmp.mp4"))
