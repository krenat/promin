// Watching a video here, on the phone.

import { reportHealth } from './remote.js';
import { qualityDetails } from './ui.js';

export var player = document.getElementById('player');
var video = document.getElementById('video');
var playerTitle = document.getElementById('player-title');
var playerInfo = document.getElementById('player-info');

// Damage in the file stops the browser for good at that place, where other players go on.
// So the video is loaded again and continues this many seconds further. The browser reads
// from the keyframe before the new place, which may be before the damage too: every next
// step is longer. After the last one the video is given up on.
var DAMAGE_SKIPS = [1, 4, 15];
// Any other stop is most likely the network's: the video is loaded again and continues from
// the same place. While the server does not answer this goes on for as long as it takes;
// failures with the server there are counted.
var RETRY_STEP = 2000;    // every try in a row waits this much longer,
var RETRY_LIMIT = 10000;  // up to this
var ASK_TIMEOUT = 10000;  // a server silent for this long is away
var MAX_FAILURES = 5;

var current = null;   // the video that is open
var skips = 0;        // skips in a row
var tries = 0;        // other attempts in a row,
var failures = 0;     // and those of them that the server answered
var brokeAt = 0;      // where the video went on after the last stop
var resumeAt = 0;     // where to continue once the reloaded video is ready
var ownSeek = false;  // the page itself is moving the position, not the person
var wanted = false;   // the person wants it playing: it was not paused by hand
var timer = null;
var asking = null;    // aborts the question to the server that is under way

function play() {
  var started = video.play();
  if (started && started.catch) started.catch(function () {});
}

function say(text) {
  playerInfo.textContent = text;
}

function showInfo() {
  say(current && current.info ? qualityDetails(current.info) : '');
}

function forget() {
  clearTimeout(timer);
  if (asking) asking.abort();
  asking = null;
  skips = tries = failures = 0;
  brokeAt = resumeAt = 0;
  ownSeek = false;
}

export function openPlayer(item) {
  forget();
  current = item;
  showInfo();
  wanted = true;
  video.src = '/media/' + item.id;
  player.hidden = false;
  play();
}

export function closePlayer() {
  forget();
  current = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  player.hidden = true;
}

function reload(position) {
  brokeAt = resumeAt = position;
  video.src = '/media/' + current.id;
  if (wanted) play();
}

function failed() {
  if (!current || !video.error) return;
  var place = resumeAt || video.currentTime || 0;
  var damaged = video.error.code === 3;
  if (!skips && !tries) {
    reportHealth({ why: damaged ? 'damage' : 'retry', video_id: current.id, position: place });
  }
  if (damaged) skipDamage(place); else retry(place);
}

function skipDamage(place) {
  if (skips >= DAMAGE_SKIPS.length) {
    say('Файл пошкоджений: далі відео не відтворюється.');
    return;
  }
  var next = place + DAMAGE_SKIPS[skips++];
  if (video.duration && isFinite(video.duration) && next >= video.duration) {
    say('Кінець файлу пошкоджений: відео закінчилося трохи раніше.');
    return;
  }
  reload(next);
}

// Waits a little, asks the server whether it is there, and continues from this place.
function retry(place) {
  tries++;
  say('Відео зупинилося, відновлюю…');
  clearTimeout(timer);
  timer = setTimeout(function () { ask(place); }, Math.min(RETRY_STEP * tries, RETRY_LIMIT));
}

function ask(place) {
  var question = asking = new AbortController();
  var silence = setTimeout(function () { answer(0); }, ASK_TIMEOUT);
  function answer(status) {
    if (asking !== question) return;  // answered already, or the video was closed
    asking = null;
    clearTimeout(silence);
    question.abort();  // the status is all that is needed, not the video
    if (status === 200 || status === 206) {
      if (++failures > MAX_FAILURES) say('Відео не відтворюється. Закрийте його й відкрийте ще раз.');
      else reload(place);
    } else if (status === 401 || status === 403 || status === 404) {
      say('Відео більше не доступне. Оновіть сторінку.');
    } else {
      retry(place);
    }
  }
  fetch('/media/' + current.id, { headers: { Range: 'bytes=0-0' }, signal: question.signal })
    .then(function (r) { answer(r.status); }, function () { answer(0); });
}

video.addEventListener('error', failed);
video.addEventListener('play', function () { wanted = true; });
// The browser pauses a video that failed as well: that is nobody's wish.
video.addEventListener('pause', function () { if (!video.error && !resumeAt) wanted = false; });
video.addEventListener('loadedmetadata', function () {
  if (tries) showInfo();
  if (!resumeAt) return;
  var position = resumeAt;
  resumeAt = 0;
  ownSeek = true;
  video.currentTime = Math.min(position, Math.max(0, video.duration - 0.5));
});
video.addEventListener('seeking', function () {
  if (ownSeek) { ownSeek = false; return; }
  // Whoever goes back to a damaged place gets the short skip again.
  skips = tries = failures = 0;
});
video.addEventListener('timeupdate', function () {
  // Ten seconds of playback past the trouble: the next one is a new one.
  if ((skips || tries) && video.currentTime > brokeAt + 10) skips = tries = failures = 0;
});

document.getElementById('player-close').addEventListener('click', closePlayer);
