<p align="center">
  <img src="promin/static/logo.svg" width="96" height="96" alt="Promin logo">
</p>

<h1 align="center">Promin</h1>

<p align="center">A home video server for a projector, with your phone as the remote.</p>

Upload a video from your phone, the server transcodes it into a format the projector plays without buffering, and the phone becomes the remote control.

The interface is in Ukrainian.

**Status:** in development; everything listed below works. The service runs over plain HTTP without encryption, so do not type passwords on networks you do not trust.

## Features

- upload videos from a phone through the browser;
- automatic transcoding with ffmpeg to H.264, 1080p unless the settings say otherwise;
- a `/tv` page for the projector's browser and a `/` page for the phone;
- playback on the projector controlled from the phone over WebSocket;
- folders, one level deep, and a password on a folder to keep some videos away from children;
- a shared watch queue: the projector plays the next video by itself;
- playback that copes with a slow or dropping network: a reserve before it resumes, a lighter version of the video, and no film lost to an outage;
- users with roles, and projectors paired with a QR code or a short one-time link instead of a password.

## Stack

Python 3.12, FastAPI, Uvicorn, ffmpeg, Docker.

## Code layout

`main.py` only starts the server; the code is in the `promin` package. The pages and the API are in `routes/`, one module per subject, the pages' markup in `templates/`, their styles and scripts in `static/`.

Every route names who may call it (`AUTH`, `MEMBER` or `ADMIN` from `routes/deps.py`); a test fails if one is left open by accident.

Pages name their styles and scripts under a version (`/static/v-<version>/...`) that changes whenever a file in `static/` does, so a browser never runs an old script against a new page.

The scripts are plain JavaScript without a build step. The phone page's script is split into ES modules in `static/js/index/` (`main.js` starts it; the shared state is in `state.js`). `api.js` is the one way every page calls the server. `tv.js` stays one file without newer language features, because the projector's browser may be old; a test fails if one slips in.

With Node.js installed, the tests also load every module script in it and run the projector page in a stand-in browser (`tests/tv_page.mjs`): time, the network and the `<video>` element are moved by hand, and `tests/tv_page.test.mjs` checks what the page does with the remote's commands, the keys of the projector's own remote, playback errors, a slow network, a dropped connection, pairing and the projector check. Without Node.js those tests are skipped.

The tests follow the same subjects: `tests/test_<subject>.py`, with the shared fixtures in `conftest.py` and the shared steps in `helpers.py`.

## Running locally

You need Python 3.12 (the version in the Docker image; `requirements.txt` pins exact package versions) and ffmpeg with ffprobe in `PATH`. For correct colours in HDR videos, ffmpeg has to be built with libzimg (the `zscale` filter), as it is in Debian and Ubuntu.

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
PROMIN_TOKEN=local-dev-token-123 .venv/bin/python main.py
```

The page opens at `http://localhost:8080`; the login is `admin` and the password is the value of `PROMIN_TOKEN`.

The checks, all three run by GitHub Actions on every pull request with the pinned versions:

```bash
.venv/bin/python -m pytest   # the tests
.venv/bin/ruff check .       # mistakes and style
.venv/bin/mypy               # types, in strict mode
```

What a video, a user, a session or the state of the projector consists of is written down as a type next to the store that keeps it (`Video` in `library`, `Principal` in `auth`, `PlayerState` in `hub`, and so on), so a mistyped field name fails the type check instead of a request.

## Running on a server with Docker

```bash
git clone https://github.com/krenat/promin.git
cd promin
cp .env.example .env   # set PROMIN_TOKEN and PROMIN_PORT
docker compose up -d --build
```

- The service listens on `PROMIN_PORT`; data lives in the `promin-data` volume: the video files, and `promin.db` (SQLite) with everything else. Every start keeps a copy of the database as `promin.db.bak`; a database that cannot be read is moved aside as `promin.db.broken-<time>` and the copy is used.
- A version that kept its data in JSON files (`videos.json`, `users.json` and the others) is brought over by itself on the first start: the files are read into the database once and renamed to `.imported`.
- Logs: `docker compose logs -f`.
- Updating: `git pull && docker compose up -d --build`. With the old `docker-compose` 1.29 this command fails with `KeyError: 'ContainerConfig'`; use `docker-compose build && docker-compose down && docker-compose up -d` instead (without `-v`, so the volume with the videos is not deleted).
- The container does not run as root and is limited to `PROMIN_CPUS` cores.
- Behind a reverse proxy that adds HTTPS, set `FORWARDED_ALLOW_IPS` (see `.env.example`): without it every visitor looks like the proxy, and the login limit blocks everyone at once.

## Configuration

All settings are environment variables; `.env.example` lists and describes them. The service does not start without `PROMIN_TOKEN` (at least 12 characters).

## Folders

- Folders are one level deep, and a video is in at most one folder.
- The row of folders above the list filters it: all videos, one folder, or videos without a folder. The phone remembers the last choice.
- Create a folder with the plus at the end of the row; rename or delete the folder that is open with the buttons under the row. Deleting a folder keeps its videos: they stay in the library without a folder.
- Move a video with "move to folder" in its card menu. A video uploaded while a folder is open goes into that folder.
- Any user with a login manages folders; a paired projector cannot.

### Locked folders

A folder can be locked with a password, for videos that children should not start and that nobody should start by a slip of a finger.

- Open a folder and press "set a password" under the row of folders. The password is at least 4 characters and may be a PIN; only its hash is stored.
- Videos of a locked folder are not in "all", cannot be added to the watch queue, and leave the queue when the folder is locked. Without the password the server tells nothing about them: not the list, not the files, not the thumbnails, not even how many there are.
- Clicking a locked folder asks for the password and opens it for that phone only. The folder locks again when another folder is chosen, when the page is left or reloaded, after the page was out of sight for two minutes, and after 30 minutes without use. A restart of the server locks every folder.
- "To the projector" works from inside an open folder: the projector gets that one video and nothing else of the folder. "Next" and "previous" on the remote never step across a password.
- Renaming or deleting a locked folder, changing its password or taking it off takes having the folder open. A video can be moved into a locked folder without the password, since that only hides it.
- Wrong passwords are limited to 5 per 15 minutes from one address.
- A forgotten folder password: an administrator opens the folder with the password of their own login and sets a new one.
- What it does not hide: while a video of a locked folder plays on the projector, every remote shows its name.

## Encoding settings

Any user chooses how new videos are encoded on the `/settings` page: the largest resolution (720p to 4K), the largest frame rate, the video bitrate ceiling, quality (CRF), the audio bitrate, the x264 preset, and whether a light version is made as well (see "On a slow network").

- The settings apply to videos that start processing after they are saved. Videos that are already processed are not touched.
- A video is never enlarged: a smaller resolution, frame rate or bitrate than the limits stays as it is.
- A transcoded video does not get a higher bitrate than its original had. For HEVC, AV1 and VP9 originals the ceiling is 1.8 times the original bitrate, because H.264 needs more bits for the same picture.
- `PROMIN_MAX_BITRATE_KBPS` and `PROMIN_X264_PRESET` are the defaults until the settings are saved on the page.

### Projector check

The same page has a "check the projector" button that shows which of these settings the projector can actually play. The projector must be on the `/tv` page, started, and not playing a video.

- The server generates an 8-second H.264 clip for every resolution and frame rate (once, into `tvtest/` in the data directory), encoded at the bitrate the page suggests for that resolution.
- The projector measures its download speed, then downloads each clip whole and plays it muted for 6 seconds. A clip counts as smooth when playback kept up with the clock and at most 5% of the frames were dropped. A harder clip is tried only after the easier one played smoothly.
- The page shows the verdict for every clip, the measured speed, and the browser the projector reported, and warns when the chosen settings go past what the check found. Half of the measured speed is treated as the safe bitrate ceiling. A button puts the values the check found into the form; they apply once saved.
- Some TV browsers do not count dropped frames; then only the clock is judged and the page says so. The check says what the browser can decode, not the native resolution of the picture.

## Projector and remote

1. Open `/tv` in the projector's browser. A QR code appears on the screen: point the phone's camera at it, open the link and confirm on the page that opens (after logging in, if the phone is not logged in yet). There is nothing to type on the projector, and it is remembered as a trusted device.
2. Press the start button on the projector. This is needed once per session: without a press the browser does not allow playback with sound.
3. Open `/` on the phone. The indicator in the header turns yellow when the projector is connected.
4. Tap the cast button next to a video. A remote appears at the bottom: pause, seek by 10 seconds, a position slider, previous and next video, video volume, and a button that stops playback.

- The projector's screen has a small player of its own, for when the phone is not at hand: back and forward by 10 seconds, pause, and the next video of the queue. With the projector's remote, OK pauses, the arrows show the buttons and move between them, and the media keys work directly; with a mouse, moving it shows the buttons and a click on the video pauses. Whether the remote's keys reach the page depends on the projector's browser.
- A QR code is valid for 10 minutes and works once. Confirm only a code you scanned from your own projector: a pairing link sent by someone else would let their screen show your videos. A paired projector can only show videos: it cannot upload, delete, change settings or act as a remote; the list of paired projectors is on the `/users` page, and an administrator can disconnect any of them.
- There is one projector: if `/tv` is opened on a second screen, playback moves there.
- Any screen with `/tv` open is the projector, a laptop included. To send the wrong one away, tap the projector indicator in the header of the phone page and press the disconnect button: that screen stops showing until someone there chooses to show again. A paired projector stays paired; unpairing is done on the `/users` page.
- The projector page and the remote reconnect by themselves after a connection drop.
- The volume on the remote is the video's volume; the page cannot change the projector's system volume.
- Any logged-in user can control playback, viewers included.

### Connecting by a short link

Typing `http://<address>:<port>/tv` with a TV remote is slow, and scanning a QR code needs the phone in front of the screen. With `PROMIN_SHORTENER=spoo` the phone page offers a third way: tap the projector indicator, then the short link button, and type the address it shows (such as `spoo.me/k7x2m`) on the projector.

- The link is valid for 10 minutes and works once. The screen that opens it and presses the start button becomes a paired projector, approved by whoever made the link, exactly as after a QR code; it appears in the list on the `/users` page and is disconnected there. The phone stops showing a link once it is used.
- The press is what spends the link, so a program that only fetches the address (a link previewer, the shortener's own checks) cannot use it up. A browser that is logged in already, such as your own phone, stays logged in and leaves the link unspent.
- After that first use the link opens nothing: the address left in the projector's history shows only a QR code, whether the projector was disconnected or not.
- A link that was not opened can be cancelled on the phone by its maker, or by an administrator. At most 30 links are made in an hour, by everyone together.
- Make the link from the phone page opened at the address the projector can reach too: none is made for `localhost`.
- To make the short address the service sends its own address with the one-time token to spoo.me, which needs no account or key. A link made without an account cannot be deleted, so each one is told to expire after the same 10 minutes: nothing that names the server stays there. Whoever guesses the five characters of a link within that time, and presses start before you do, becomes a projector instead of yours, which then shows a QR code; a projector can only show videos, and it is in the list.
- spoo.me refuses an address with a bare IP in it. A server without a name of its own is therefore named `<ip>.nip.io` in the link, which the public nip.io DNS service resolves back to the IP, and the projector stays on that name. On a network whose DNS does not answer for nip.io the link does not open: use the QR code there, or give the server a name.

### Watch queue

- The queue button on a video card adds it to the end of the queue. The same video can be queued more than once.
- The queue appears above the list: move entries up and down, remove them, clear the whole queue, or press play to start it on the projector.
- When a video ends, the projector starts the next one from the queue by itself. With an empty queue it stops, as before. A video that fails is not skipped lightly: see "On a slow network".
- The next button on the remote takes the queue first and falls back to the next video in the library.
- There is one queue for the projector, shared by everyone. It survives a server restart, and deleted videos drop out of it.

### On a slow network

The video is one file that the projector's browser downloads as it plays. What the page does when the network cannot keep up:

- **A reserve before resuming.** When playback runs out of data, the page holds it until 10 seconds are downloaded ahead, instead of letting the browser play a second and stop again. Every further stall within five minutes asks for 10 seconds more, up to 30. A spinner shows on the screen meanwhile, with how much of the reserve is there, and the remote says "buffering". Pressing play, or seeking, ends the wait at once, and so do five seconds in which nothing more arrives. A browser that does not say what it has downloaded is left to decide by itself.
- **A light version.** Next to each finished video the server makes a second one, at most 720p, 30 frames per second and 2500 kbit/s, when the full video is at least one and a half times heavier than that. It is made in the background after the full one is ready; an upload does not wait for it (a light version in the making is stopped and made again later), and none is made when that would take the disk room kept for uploads. Videos processed before get theirs the same way. On the second stall within five minutes the projector switches to the light version at the same place, says so, and starts the following videos with it for half an hour before giving the full version another chance. The switch on the `/settings` page turns making them off; the ones already made stay in use.
- **An outage does not cost the film.** A video that stops with an error is reloaded from where it was. Before each reload the page asks the server for the first byte of the video: while the server does not answer, it waits and asks again, every time later, up to once in 30 seconds, for as long as it takes, and at once when its connection to the server is back. Only failures with the server in reach that are not a broken download are counted; after three in a row the video counts as over and the queue moves on. So it does after twenty reloads in a row that the server answered and that brought no ten seconds of playback. A video the server no longer has counts as over at once.
- **A connection that hangs.** With no error but 20 seconds without a second played or any data arriving, the video is reloaded the same way.
- **Damage in the file.** Where the picture or the sound cannot be decoded a browser stops for good, so the video is reloaded and continues a second further; if that does not help, 4 and then 15 seconds further. Ten seconds of playback later the count starts anew. With nothing left after the damage the video is over. The server's log has a line `playback damage` with the place. The player on the phone does the same, and says so when it gives up.
- **On the phone.** A video that plays on the phone itself also comes back after an outage: the page asks the server, at most every 10 seconds, and continues from the same place. The reserve and the light version are for the projector only.
- A video that failed while paused, or was paused while it was being reloaded, comes back paused.

What this does not do: the quality does not change smoothly as on a streaming site, and it does not go back to the full version in the middle of a video. A network slower than the light version still stops, with longer and rarer pauses.

## Users and roles

- The built-in administrator has the login `admin`; its password is the value of `PROMIN_TOKEN`.
- The administrator adds other users on the `/users` page. Their passwords are stored in the data volume only as hashes (PBKDF2, 600,000 rounds; a password stored by an older version with fewer is hashed again the next time its owner logs in).
- A **viewer** watches, uploads and deletes videos, changes the encoding settings and controls the projector. An **administrator** can do all of that, also deletes several videos at once, and manages users and paired projectors.
- The video library is shared by everyone.
- Changing a password or deleting a user ends that user's sessions; changing `PROMIN_TOKEN` ends everyone's sessions.
- Logging out revokes the session on the server. A session that has not been used for 30 days ends by itself, and so does the pairing of a projector that has not been in touch for 30 days: it drops out of the list and shows a QR code again. Using the service renews both.
- After five failed login attempts from one address, login is blocked for 15 minutes; a successful login does not cancel earlier failures.

## How videos are processed

- A file that is already 8-bit SDR H.264 and fits the limits from the encoding settings (by default 1920×1080, 60 frames per second and a moderate bitrate) is only repackaged with `+faststart`.
- If the video already fits but the audio does not (not AAC, or more than two channels, such as AC3 5.1), the picture is copied unchanged and only the audio is re-encoded to stereo AAC. This is many times faster and loses no picture quality.
- Before a file is only repackaged, its sound is decoded once as a check. If some of it is damaged, the audio is re-encoded too, with silence in place of what is lost: browsers stop a video at damaged sound. If hardly any of it can be decoded, the file is kept with the sound as it is. The picture is not checked.
- Everything else is transcoded to H.264 High within those limits, with a bitrate cap, a keyframe every 2 seconds and AAC audio; HDR is converted to SDR.
- The original's metadata (including location) does not reach the finished file.
- The original is deleted after successful processing. The light version is therefore made from the finished file.
- Each finished video shows its quality: a badge on the thumbnail (SD, 720p, 1080p, 1440p or 4K, with the frame rate from 48 frames per second up, such as 1080p60), the bitrate on the card, and the full details (frame size, frame rate, bitrate, codecs, audio channels) above the player. Videos processed before this was added get it on the next start of the service.

## License

MIT, see [LICENSE](LICENSE).
