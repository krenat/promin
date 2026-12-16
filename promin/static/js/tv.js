/* Deliberately plain JavaScript without newer language features: the projector browser may be old. */
(function () {
  var video = document.getElementById('video');
  var bar = document.getElementById('bar');
  var barTitle = document.getElementById('bar-title');
  var barFill = document.getElementById('bar-fill');
  var barTime = document.getElementById('bar-time');
  var playBtn = document.getElementById('bar-play');
  // The player's own buttons, left to right, for the projector's remote or a mouse.
  var barButtons = [
    document.getElementById('bar-back'), playBtn,
    document.getElementById('bar-forward'), document.getElementById('bar-next')
  ];
  var PLAY_BUTTON = 1;
  var barFocus = -1;        // which of them the projector's remote is on; -1 while nobody uses them
  var okKeyAt = 0;          // when the OK key was last handled here
  var downKey = 0;          // the key that went down last and has not come up, and when
  var downAt = 0;
  var noteTimer = null;
  var waitingText = document.getElementById('waiting-text');
  var pairQr = document.getElementById('pair-qr');
  var pairText = document.getElementById('pair-text');
  var screens = ['pair', 'start', 'waiting', 'replaced'];
  var pairTimer = null;
  var PAIR_HINT = 'Наведіть камеру телефона на цей код і відкрийте посилання';
  var linkToken = null;     // the token of a short link, until the press that spends it
  var linkSpent = false;    // this screen was opened by a short link that no longer works
  var WAITING_HINT = 'Оберіть відео на телефоні';
  var note = document.getElementById('note');
  var status = document.getElementById('status');
  var statusText = document.getElementById('status-text');

  var ws = null;
  var started = false;      // whether there was a press that allows sound
  var current = null;       // {id, name} of the video being shown
  var retryDelay = 1000;
  var retryTimer = null;
  var barTimer = null;
  var pointerTimer = null;

  // A video that stopped is reloaded and continued from the same place. While the server
  // does not answer this goes on for as long as it takes: a film is not thrown away because
  // the network was gone for a minute. Only failures that are the video's own (the server
  // is there, and still it does not play) are counted, and after a few the video is given
  // up on.
  var MAX_ERRORS = 3;
  // Reloads that the server answered and that brought no ten seconds of playback: a
  // video that breaks at the same place every time must not hold the queue for ever.
  var MAX_RELOADS = 20;
  // Damage in the file stops the browser for good at that place, where other players go on.
  // So the reloaded video continues this many seconds further. The first step is enough for
  // a damaged moment; the browser reads from the keyframe before the new place, which may
  // be before the damage too, so the next ones are longer.
  var DAMAGE_SKIPS = [1, 4, 15];
  var RETRY_STEP = 2000;    // every reload in a row waits this much longer,
  var RETRY_LIMIT = 30000;  // up to this
  var ASK_TIMEOUT = 10000;  // a server silent for this long is away
  var errorCount = 0;       // the video's own failures in a row
  var tries = 0;            // attempts in a row, whatever the cause: each waits longer
  var reloads = 0;          // reloads in a row with the server there
  var errorTimer = null;
  var asking = null;        // the request that asks the server whether it has the video
  var pending = null;       // the reload that is waiting: {item, position, soft, quiet}
  var away = false;         // the server did not answer the last time it was asked
  var broken = false;       // a reload was given up when this screen stopped being the projector
  var lastPosition = 0;     // where playback last was
  var errorPosition = 0;    // where it was when the last error happened
  var rested = false;       // a person paused the video. When it fails the browser pauses it as
                            // well, before the page hears of the failure
  var resumeAt = 0;         // where to continue once the reloaded video is ready
  var AWAY_TEXT = 'Немає зв’язку із сервером, пробую ще раз…';

  // On a slow network the browser starts playing again as soon as it has a second of
  // video, and stops a second later. So when playback runs dry the page holds it until
  // some seconds are downloaded ahead: the stops are longer, and far fewer.
  var HOLD_SECONDS = 10;    // the reserve after the first stall; every next one asks for more,
  var HOLD_LIMIT = 30;      // up to this
  var HOLD_IDLE = 5000;     // nothing more arrives for this long: play what there is
  var buffering = false;    // playback waits for data; the screen and the remotes say so
  var holding = false;      // the page itself holds playback until the reserve is there
  var holdGoal = 0;
  var holdEnd = 0;          // how far the download had got, and when it last grew
  var holdGrew = 0;
  var movedAt = 0;          // when the position was last moved by hand, or the video loaded

  // Stalls close to one another mean the network is slower than the video. Then the light
  // version is shown, if the server has one, and the next videos start with it for a while.
  var STALL_MEMORY = 5 * 60 * 1000;
  var LIGHT_STALLS = 2;
  var LIGHT_MEMORY = 30 * 60 * 1000;
  var LIGHT_KEY = 'promin-light-until';
  var stalls = 0;
  var stallAt = 0;
  var light = false;        // the light version is the one showing
  var lightUntil = 0;       // until when new videos start with the light version

  // A projector too weak for the picture stalls nowhere: it drops frames, and the film
  // jerks. When a good share of the frames is dropped for some time in a row, the light
  // version, which has a smaller frame, is shown instead.
  var DROP_WINDOW = 10000;  // frames are counted over this long,
  var DROP_SHARE = 0.15;    // this share of them dropped is a bad window,
  var DROP_WINDOWS = 2;     // and this many bad windows in a row are enough
  var frameMark = null;     // the counts at the start of the window, and when that was
  var badWindows = 0;

  // The server keeps a line about how playback goes, every this many seconds and at every
  // stall: afterwards it tells a slow network from a slow projector.
  var HEALTH_SECONDS = 30;
  var healthTick = 0;
  var stallTotal = 0;       // stalls of this video, however far apart

  // No error and no movement: a connection that hangs says nothing. After this long
  // without a second played or downloaded the video is reloaded.
  var STUCK_SECONDS = 20;
  var aliveMark = '';
  var aliveAt = 0;

  // The browser allows fullscreen only in response to a press, so we enter it
  // from the start button and from any later press.
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement ||
              document.mozFullScreenElement || document.msFullscreenElement);
  }

  function enterFullscreen() {
    var root = document.documentElement;
    var request = root.requestFullscreen || root.webkitRequestFullscreen ||
                  root.webkitRequestFullScreen || root.mozRequestFullScreen || root.msRequestFullscreen;
    if (!request || isFullscreen()) return;
    try {
      var result = request.call(root);
      if (result && result['catch']) result['catch'](function () {});
    } catch (e) {}
  }

  function showScreen(name) {
    for (var i = 0; i < screens.length; i++) {
      var node = document.getElementById(screens[i]);
      node.className = 'screen' + (screens[i] === name ? ' on' : '');
    }
    video.className = name === 'playing' ? 'on' : '';
    status.className = buffering && name === 'playing' ? 'on' : '';
    if (name !== 'playing') hideBar();
  }

  // Paused right now. While the page holds playback for the reserve the element is
  // paused too, but nobody asked for a pause.
  function paused() {
    return video.paused && !holding;
  }

  function sendState() {
    if (!ws || ws.readyState !== 1) return;
    var duration = video.duration;
    ws.send(JSON.stringify({
      type: 'state',
      video_id: current ? current.id : null,
      name: current ? current.name : null,
      position: video.currentTime || 0,
      duration: duration && isFinite(duration) ? duration : 0,
      paused: paused(),
      volume: video.volume,
      started: started,
      buffering: buffering,
      light: light && !!current
    }));
  }

  function showBar() {
    if (!current) return;
    barTitle.textContent = current.name;
    updateBar();
    bar.className = 'on';
    clearTimeout(barTimer);
    // It stays longer while someone is choosing a button with the projector's remote.
    barTimer = setTimeout(hideBar, barFocus >= 0 ? 6000 : 3000);
  }

  function hideBar() {
    clearTimeout(barTimer);
    bar.className = '';
    if (barFocus >= 0) barButtons[barFocus].blur();
    barFocus = -1;
  }

  // 754 seconds is 12:34, and 3723 is 1:02:03.
  function clock(seconds) {
    var total = Math.floor(seconds > 0 ? seconds : 0);
    var hours = Math.floor(total / 3600);
    var minutes = Math.floor(total % 3600 / 60);
    var rest = total % 60;
    return (hours ? hours + ':' + (minutes < 10 ? '0' : '') : '') + minutes + ':' + (rest < 10 ? '0' : '') + rest;
  }

  function updateBar() {
    var duration = video.duration;
    var known = duration && isFinite(duration);
    var share = known ? video.currentTime / duration : 0;
    barFill.style.width = Math.max(0, Math.min(share, 1)) * 100 + '%';
    barTime.textContent = known ? clock(video.currentTime) + ' / ' + clock(duration) : '';
    playBtn.className = paused() ? 'paused' : '';
  }

  // A few words over the video for a few seconds.
  function showNote(text) {
    if (test) return;  // the projector check writes there
    note.textContent = text;
    note.className = 'on';
    clearTimeout(noteTimer);
    noteTimer = setTimeout(function () { if (!test) note.className = ''; }, 3000);
  }

  function play() {
    rested = false;
    holding = false;  // a person who presses play is not made to wait for the reserve
    if (pending) pending.quiet = false;  // and the video being reloaded will play
    var result = video.play();
    if (result && result['catch']) {
      result['catch'](function (error) {
        // A video that failed to load is handled by its error event, not here.
        if (error && error.name && error.name !== 'NotAllowedError') return;
        // The browser refused to play with sound: one more press is needed.
        if (video.paused && current) {
          started = false;
          setBuffering(false);
          showScreen('start');
          document.getElementById('start-btn').focus();
          sendState();
        }
      });
    }
  }

  function pause() {
    rested = true;
    // A video that is being reloaded stays paused when it is back.
    if (pending) { pending.quiet = true; setBuffering(false); }
    if (!holding) { video.pause(); return; }
    // The element is paused already, so the browser will not say that it paused.
    holding = false;
    setBuffering(false);
    showBar();
    sendState();
  }

  // The address of the video that is showing, in the version that is showing.
  function mediaUrl() {
    return '/media/' + current.id + (light ? '?q=light' : '');
  }

  // ------------------------------------------------------- waiting for data

  // Whether playback waits for data, with a few words about why. The remotes hear of it.
  function setBuffering(on, text) {
    var changed = buffering !== on;
    buffering = on;
    statusText.textContent = on && text ? text : '';
    status.className = on && video.className === 'on' ? 'on' : '';
    if (changed) sendState();
  }

  // How far the download has got from where playback is, as a position in the video;
  // -1 when the browser does not say.
  function bufferedEnd() {
    try {
      var ranges = video.buffered;
      var at = video.currentTime;
      if (!ranges || typeof ranges.length !== 'number') return -1;
      for (var i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= at + 0.5 && ranges.end(i) >= at) return ranges.end(i);
      }
      return at;
    } catch (e) {
      return -1;
    }
  }

  // The browser has nothing to show next.
  function waiting() {
    if (!current || pending) return;
    // Right after a seek or a load that is expected, and says nothing about the network.
    var expected = video.seeking || resumeAt > 0 || !(video.currentTime > 0) ||
                   Date.now() - movedAt < 5000;
    if (expected || video.paused) { setBuffering(true); return; }
    var now = Date.now();
    if (now - stallAt > STALL_MEMORY) stalls = 0;
    stalls++;
    stallTotal++;
    stallAt = now;
    sendHealth('stall');
    if (stalls >= LIGHT_STALLS && current.light && !light) {
      useLight('Повільний інтернет: показую легшу версію');
      return;
    }
    hold();
  }

  // How many frames the browser has shown and dropped since the video loaded; null when
  // it does not say.
  function frameCounts() {
    try {
      if (video.getVideoPlaybackQuality) {
        var quality = video.getVideoPlaybackQuality();
        return { total: quality.totalVideoFrames || 0, dropped: quality.droppedVideoFrames || 0 };
      }
      if (typeof video.webkitDecodedFrameCount === 'number') {
        return { total: video.webkitDecodedFrameCount, dropped: video.webkitDroppedFrameCount || 0 };
      }
    } catch (e) {}
    return null;
  }

  function sendHealth(why) {
    if (!current || !ws || ws.readyState !== 1) return;
    var end = bufferedEnd();
    var counts = frameCounts();
    ws.send(JSON.stringify({
      type: 'health',
      why: why,
      video_id: current.id,
      light: light,
      position: video.currentTime || 0,
      ahead: end < 0 ? 0 : Math.max(0, end - (video.currentTime || 0)),
      frames: counts ? counts.total : 0,
      dropped: counts ? counts.dropped : 0,
      stalls: stallTotal
    }));
  }

  // Once a second: does the projector keep up with the picture?
  function checkFrames() {
    var now = Date.now();
    var steady = current && started && !pending && !holding && !buffering && !test &&
                 video.className === 'on' && !video.paused && !video.seeking &&
                 now - movedAt > 5000;
    var counts = steady ? frameCounts() : null;
    if (!counts) { frameMark = null; return; }
    if (!frameMark || counts.total < frameMark.total) {
      frameMark = { at: now, total: counts.total, dropped: counts.dropped };
      return;
    }
    if (now - frameMark.at < DROP_WINDOW) return;
    var total = counts.total - frameMark.total;
    var dropped = counts.dropped - frameMark.dropped;
    frameMark = { at: now, total: counts.total, dropped: counts.dropped };
    if (total < 50) return;  // too few to judge by
    if (dropped <= total * DROP_SHARE) { badWindows = 0; return; }
    if (++badWindows < DROP_WINDOWS) return;
    badWindows = 0;
    sendHealth('slow');
    if (current.light && !light) useLight('Проектор не встигає за цим відео: показую легшу версію');
  }

  function hold() {
    var end = bufferedEnd();
    setBuffering(true);
    if (end < 0) return;  // this browser does not say what it has: it decides by itself
    holding = true;
    holdGoal = Math.min(HOLD_SECONDS * Math.max(stalls, 1), HOLD_LIMIT);
    holdEnd = end;
    holdGrew = Date.now();
    video.pause();
  }

  function checkHold() {
    if (!holding) return;
    var end = bufferedEnd();
    var now = Date.now();
    var ahead = end - video.currentTime;
    if (end > holdEnd + 0.1) { holdEnd = end; holdGrew = now; }
    var duration = video.duration;
    var whole = duration && isFinite(duration) && end >= duration - 0.5;
    // The reserve is there; or the rest of the video is; or nothing more arrives: the
    // browser keeps no more than it has, or does not download while paused. Then it is
    // left to itself, and a connection that really hangs is the watchdog's to notice.
    if (ahead >= holdGoal || whole || now - holdGrew >= HOLD_IDLE) {
      play();
      return;
    }
    var share = Math.max(0, Math.min(Math.floor(ahead / holdGoal * 100), 99));
    statusText.textContent = 'Повільний інтернет, завантажую наперед… ' + share + '%';
  }

  // Playback goes on: the wait is over.
  function flowing() {
    if (holding || pending) return;
    setBuffering(false);
  }

  function remember(until) {
    lightUntil = until;
    try { window.localStorage.setItem(LIGHT_KEY, String(until)); } catch (e) {}
  }

  function useLight(why) {
    light = true;
    stalls = 0;
    remember(Date.now() + LIGHT_MEMORY);
    showNote(why);
    sendHealth('light');
    reload(current, lastPosition, false);
  }

  // Loads the video again, to continue from this position; `quiet` leaves it paused,
  // as the person left it.
  function reload(item, position, quiet) {
    holding = false;
    resumeAt = position;
    movedAt = Date.now();
    frameMark = null;
    badWindows = 0;
    video.src = mediaUrl();
    setBuffering(!quiet);
    if (started && !quiet) play();
  }

  // Once a second: is a video that should be moving, moving?
  function watch() {
    var now = Date.now();
    var idle = !current || !started || pending || video.className !== 'on' || paused() || video.ended;
    var mark = idle ? '' : video.currentTime + ' ' + bufferedEnd();
    if (idle || mark !== aliveMark) {
      aliveMark = mark;
      aliveAt = now;
      return;
    }
    if (now - aliveAt < STUCK_SECONDS * 1000) return;
    aliveAt = now;
    retry(current, lastPosition, true, false);
  }

  // ------------------------------------------------------------ the failures

  function forgetErrors() {
    clearTimeout(errorTimer);
    if (asking) { asking(); asking = null; }
    pending = null;
    away = false;
    broken = false;
    errorCount = 0;
    tries = 0;
    reloads = 0;
    lastPosition = 0;
    resumeAt = 0;
    holding = false;
    setBuffering(false);
  }

  function stop() {
    current = null;
    light = false;
    forgetErrors();
    video.pause();
    video.removeAttribute('src');
    video.load();
    showScreen(started ? 'waiting' : 'start');
    sendState();
  }

  // This screen stops being the projector for now: nothing plays and nothing is retried.
  function halt() {
    clearTimeout(errorTimer);
    if (asking) { asking(); asking = null; }
    broken = broken || !!pending;
    pending = null;
    holding = false;
    setBuffering(false);
    if (current) video.pause();
  }

  // The video is over (or cannot play): tell the server, which loads the next one from the
  // queue if there is one. The report goes first so the server still knows what was playing.
  function finished() {
    if (!current) return;
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'ended', video_id: current.id }));
    }
    stop();
  }

  // Asks the server for the first byte of the video: 'there' if it has the video, 'gone' if
  // it says it has not, 'away' if it does not answer.
  function ask(done) {
    var xhr = new XMLHttpRequest();
    var over = false;
    function answer(text) {
      if (over) return;
      over = true;
      clearTimeout(timer);
      asking = null;
      done(text);
    }
    var timer = setTimeout(function () { xhr.abort(); answer('away'); }, ASK_TIMEOUT);
    asking = function () { over = true; clearTimeout(timer); xhr.abort(); };
    xhr.open('GET', mediaUrl());
    xhr.setRequestHeader('Range', 'bytes=0-0');
    function read() {
      var ok = xhr.status === 200 || xhr.status === 206;
      answer(ok ? 'there' : xhr.status === 404 ? 'gone' : 'away');
    }
    // The headers answer the question. The body is not waited for: something in between
    // that ignores Range would send the whole video.
    xhr.onreadystatechange = function () {
      if (over || xhr.readyState !== 2 || !xhr.status) return;
      read();
      xhr.abort();
    };
    xhr.onload = read;
    xhr.onerror = function () { answer('away'); };
    xhr.send();
  }

  // The video stopped. Wait a little, ask the server whether it is there, and reload the
  // video from where it was. `soft` is a stop that is the network's doing: it is not
  // counted against the video. `hurry` does without the wait for the first two tries.
  function retry(item, position, soft, quiet, hurry) {
    holding = false;
    tries++;
    errorPosition = position;
    pending = { item: item, position: position, soft: soft, quiet: quiet };
    if (tries === 1) sendHealth(hurry ? 'damage' : 'retry');  // the first of a row is news; the rest are the same
    setBuffering(!quiet, away ? AWAY_TEXT : 'Відновлюю показ…');
    clearTimeout(errorTimer);
    var wait = hurry && tries < 3 ? 0 : Math.min(RETRY_STEP * tries, RETRY_LIMIT);
    errorTimer = setTimeout(attempt, wait);
  }

  function attempt() {
    var job = pending;
    clearTimeout(errorTimer);
    if (!job || asking || current !== job.item) return;
    ask(function (answer) {
      if (pending !== job || current !== job.item) return;
      if (answer === 'gone') { finished(); return; }
      if (answer === 'away') {
        // However the trouble began, by now it is the network's.
        away = true;
        retry(job.item, job.position, true, job.quiet);
        return;
      }
      away = false;
      if (!job.soft && ++errorCount > MAX_ERRORS) { finished(); return; }
      if (++reloads > MAX_RELOADS) { finished(); return; }
      pending = null;
      reload(job.item, job.position, job.quiet);
    });
  }

  // The browser gave up on the video.
  function failed() {
    if (!current || pending) return;
    // A download that broke off is the network's doing, and the browser says so. A video
    // that would not load at all looks the same as a server that is away: asking tells.
    var code = video.error ? video.error.code : 0;
    var quiet = rested || !started;
    if (code === 3) {
      // The picture or the sound here cannot be decoded, and will not be the next time.
      var place = resumeAt > 0 ? resumeAt : video.currentTime || lastPosition;
      var skip = DAMAGE_SKIPS[Math.min(errorCount, DAMAGE_SKIPS.length - 1)];
      // Nothing is left after the damage: the video is over. Somebody who paused it there
      // still finds it paused.
      if (!quiet && video.duration && isFinite(video.duration) && place + skip >= video.duration) {
        if (!tries) sendHealth('damage');
        finished();
        return;
      }
      retry(current, place + skip, false, quiet, true);
      return;
    }
    retry(current, lastPosition, code === 2, quiet);
  }

  function trackPosition() {
    updateBar();
    if (!current || resumeAt > 0 || !(video.currentTime > 0)) return;
    // Ten seconds of playback past the failure: the trouble is over.
    if ((errorCount || tries) && video.currentTime > errorPosition + 10) {
      errorCount = 0;
      tries = 0;
      reloads = 0;
    }
    if (buffering && !video.paused && !video.seeking && video.currentTime !== lastPosition) flowing();
    lastPosition = video.currentTime;
  }

  function seekTo(position) {
    var duration = video.duration;
    if (!current || !duration || !isFinite(duration)) return;
    video.currentTime = Math.max(0, Math.min(position, duration - 0.5));
  }

  function seekBy(seconds) {
    errorCount = 0;
    reloads = 0;
    seekTo(video.currentTime + seconds);
  }

  // ------------------------------------------- the player's own buttons
  //
  // The phone is the main remote, but the video can also be paused, rewound and changed
  // for the next one right here: with the projector's remote (arrows and OK), its media
  // keys, or a mouse. What changes reaches the phones with the usual state reports.

  function watching() {
    return !!current && video.className === 'on';
  }

  function togglePause() {
    if (paused()) play(); else pause();
  }

  // The next video of the queue: the server knows which, and says if there is none.
  function askNext() {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'next' }));
    else showNote('Немає зв’язку із сервером');
  }

  var barActions = [
    function () { seekBy(-10); }, togglePause, function () { seekBy(10); }, askNext
  ];

  // Shows the buttons with the remote on one of them.
  function focusBar(index) {
    barFocus = Math.max(0, Math.min(index, barButtons.length - 1));
    showBar();
    barButtons[barFocus].focus();
  }

  function press(index) {
    focusBar(index);
    barActions[index]();
  }

  // Key codes of a keyboard and of the remotes of projectors and televisions.
  var KEYS = {
    13: 'ok', 32: 'ok', 37: 'left', 38: 'up', 39: 'right', 40: 'down',
    179: 'toggle', 10252: 'toggle', 415: 'play', 19: 'pause',
    412: 'back', 227: 'back', 417: 'forward', 228: 'forward', 176: 'next', 10233: 'next'
  };

  // Whether this keydown is the repeat of a key that is being held. A browser too old to
  // say so itself is judged by the clock: repeats follow one another without a keyup.
  function heldKey(event) {
    var now = Date.now();
    var held = event.repeat === true ||
               (event.repeat === undefined && downKey === event.keyCode && now - downAt < 700);
    downKey = event.keyCode;
    downAt = now;
    return held;
  }

  function keyDown(event) {
    var key = KEYS[event.keyCode];
    // If fullscreen was left (with the Back button, for example), OK brings it back.
    if (started && key === 'ok') enterFullscreen();
    if (!key || !watching()) return;
    // The key is ours: the browser must neither scroll nor press the button a second time.
    if (event.preventDefault) event.preventDefault();
    // A key held down repeats itself. That is welcome for the arrows and for rewinding,
    // but must not flip the pause back and forth or skip half of the queue.
    var held = heldKey(event);
    if (held && (key === 'ok' || key === 'toggle' || key === 'next')) return;
    if (key === 'ok') {
      // With the buttons hidden OK is pause, the thing wanted most often.
      okKeyAt = Date.now();
      press(barFocus >= 0 ? barFocus : PLAY_BUTTON);
    } else if (key === 'left' || key === 'right') {
      // The first press only shows the buttons, already on «back» or «forward».
      var step = key === 'left' ? -1 : 1;
      focusBar(barFocus >= 0 ? barFocus + step : PLAY_BUTTON + step);
    } else if (key === 'up' || key === 'down') {
      focusBar(barFocus >= 0 ? barFocus : PLAY_BUTTON);
    } else if (key === 'toggle') {
      press(PLAY_BUTTON);
    } else if (key === 'play' || key === 'pause') {
      focusBar(PLAY_BUTTON);
      if (key === 'play') play(); else pause();
    } else if (key === 'back') {
      press(0);
    } else if (key === 'forward') {
      press(2);
    } else if (key === 'next') {
      press(3);
    }
  }

  // Some browsers press the focused button when the key is let go, others send a click
  // for OK whatever the page did with the key: neither may act a second time.
  function keyUp(event) {
    if (event.keyCode === downKey) downKey = 0;
    if (KEYS[event.keyCode] === 'ok' && watching() && event.preventDefault) event.preventDefault();
  }

  function clicked(index) {
    return function () {
      if (!watching() || Date.now() - okKeyAt < 500) return;
      press(index);
    };
  }

  function handle(command) {
    var action = command.action;
    if (action === 'test') { startTest(command); return; }
    // A video chosen on the phone, or «stop», ends a check that is running.
    if (test && (action === 'load' || action === 'stop')) abortTest();
    if (action === 'load') {
      forgetErrors();
      stalls = 0;
      stallTotal = 0;
      healthTick = 0;
      frameMark = null;
      badWindows = 0;
      current = { id: command.video_id, name: command.name, light: !!command.light };
      // A network that was too slow a while ago gets the light version from the start.
      light = current.light && Date.now() < lightUntil;
      barTitle.textContent = current.name;  // the bar may be showing, after «next» pressed here
      movedAt = Date.now();
      video.src = mediaUrl();
      if (started) {
        showScreen('playing');
        setBuffering(true);
        play();
      }
    } else if (!current) {
      return;
    } else if (action === 'play') {
      play();
    } else if (action === 'pause') {
      pause();
    } else if (action === 'seek') {
      errorCount = 0;
      reloads = 0;
      seekTo(command.value);
    } else if (action === 'seek_by') {
      seekBy(command.value);
    } else if (action === 'volume') {
      video.volume = Math.max(0, Math.min(command.value, 1));
    } else if (action === 'stop') {
      stop();
    }
    sendState();
  }

  function connect() {
    clearTimeout(retryTimer);
    var scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var socket = new WebSocket(scheme + location.host + '/ws?role=tv');
    ws = socket;
    socket.onopen = function () {
      retryDelay = 1000;
      waitingText.textContent = WAITING_HINT;
      sendState();
      // The server is back: a video that waits for it need not wait any longer.
      if (pending && away) attempt();
    };
    socket.onmessage = function (event) {
      var message;
      try { message = JSON.parse(event.data); } catch (e) { return; }
      if (message && message.type === 'command') handle(message);
      else if (message && message.type === 'notice' && typeof message.text === 'string') showNote(message.text);
    };
    socket.onclose = function (event) {
      if (ws !== socket) return;
      ws = null;
      dropTest();  // the server gives up on a check when the connection drops
      if (event.code === 4401) { startPairing(); return; }
      // Another screen took over (4000), or a phone disconnected this one (4001): either way
      // this page stops being the projector until someone here asks for it again.
      if (event.code === 4000 || event.code === 4001) {
        halt();
        document.getElementById('replaced-text').textContent = event.code === 4001
          ? 'Цей екран від’єднали з телефона'
          : 'Показ відкрито на іншому екрані';
        showScreen('replaced');
        document.getElementById('takeover-btn').focus();
        return;
      }
      waitingText.textContent = 'Немає зв’язку із сервером, підключаюсь…';
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5000);
    };
  }

  // ------------------------------------------------------- projector check
  //
  // Started from the settings page on the phone. Measures the download speed, then plays
  // generated clips of growing resolution and frame rate and reports whether playback kept
  // up with the clock and how many frames were dropped. Every clip is downloaded whole
  // before it plays, so a slow network does not pass for a slow decoder.

  var test = null;          // the check in progress
  var doneTimer = null;

  function testSend(fields) {
    if (!test || !ws || ws.readyState !== 1) return;
    fields.type = 'test';
    fields.run = test.run;
    ws.send(JSON.stringify(fields));
  }

  function testWaiting(text) {
    note.className = '';
    waitingText.textContent = text;
    showScreen('waiting');
  }

  // Stops the check without a word to the server.
  function dropTest() {
    if (!test) return;
    if (test.cancel) test.cancel();
    test = null;
    note.className = '';
    waitingText.textContent = WAITING_HINT;
    if (!current) showScreen(started ? 'waiting' : 'start');
  }

  function abortTest() {
    testSend({ aborted: true });
    dropTest();
  }

  function startTest(command) {
    if (test) return;
    clearTimeout(doneTimer);
    test = {
      run: command.run,
      clips: command.clips || [],
      seconds: command.seconds || 6,
      limits: command.limits || { min_advance: 0.9, max_dropped: 0.05 },
      results: {},   // by clip id
      list: [],
      speedKbps: 0,
      cancel: null   // stops whatever step is running
    };
    // Sound needs the press on «Почати», and a film must not be interrupted.
    if (current || !started) { abortTest(); return; }
    var mine = test;
    testSend({ step: 0 });
    testWaiting('Перевірка проектора: вимірюю швидкість мережі…');
    measureSpeed(mine, command.speed || {}, function (kbps) {
      mine.speedKbps = kbps;
      nextClip(mine, 0);
    });
  }

  // Downloads the same block of random bytes over and over for a fixed time.
  function measureSpeed(mine, speed, done) {
    var began = Date.now();
    var limit = (speed.seconds || 6) * 1000;
    var bytes = 0;      // from finished requests
    var loaded = 0;     // from the request in flight
    var xhr = null;
    var over = false;

    function finish() {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (xhr) xhr.abort();
      mine.cancel = null;
      var elapsed = Date.now() - began;
      // Bytes × 8 per millisecond is kilobits per second.
      done(elapsed > 0 ? Math.round((bytes + loaded) * 8 / elapsed) : 0);
    }

    function request() {
      xhr = new XMLHttpRequest();
      xhr.open('GET', speed.url + '?t=' + Date.now());
      xhr.responseType = 'arraybuffer';
      xhr.onprogress = function (event) { loaded = event.loaded || 0; };
      xhr.onload = function () {
        if (over) return;
        if (xhr.status !== 200) { finish(); return; }
        bytes += xhr.response ? xhr.response.byteLength : loaded;
        loaded = 0;
        request();
      };
      xhr.onerror = finish;
      xhr.send();
    }

    var timer = setTimeout(finish, limit);
    mine.cancel = function () { over = true; clearTimeout(timer); if (xhr) xhr.abort(); };
    if (speed.url) request(); else finish();
  }

  function nextClip(mine, index) {
    if (test !== mine) return;
    if (index >= mine.clips.length) { finishTest(mine); return; }
    var clip = mine.clips[index];
    var label = clip.height + 'p, ' + clip.fps + ' кадрів/с';

    function report(result) {
      if (test !== mine) return;
      mine.cancel = null;
      result.id = clip.id;
      mine.results[clip.id] = result;
      mine.list.push(result);
      nextClip(mine, index + 1);
    }

    // Not worth trying when an easier clip did not play smoothly.
    var needed = clip.needs ? mine.results[clip.needs] : null;
    if (clip.needs && !(needed && needed.smooth)) { report({ outcome: 'skipped' }); return; }

    testSend({ step: index + 1 });
    testWaiting('Перевірка проектора: ' + label + ', завантажую ролик…');
    var xhr = new XMLHttpRequest();
    var timer = setTimeout(function () {
      xhr.abort();
      report({ outcome: 'failed', reason: 'download' });
    }, 60000);
    mine.cancel = function () { clearTimeout(timer); xhr.abort(); };
    xhr.open('GET', clip.url);
    xhr.responseType = 'blob';
    xhr.onload = function () {
      clearTimeout(timer);
      if (test !== mine) return;
      if (xhr.status !== 200 || !xhr.response) {
        report({ outcome: 'failed', reason: 'download' });
        return;
      }
      playClip(mine, clip, label, xhr.response, report);
    };
    xhr.onerror = function () {
      clearTimeout(timer);
      report({ outcome: 'failed', reason: 'download' });
    };
    xhr.send();
  }

  function playClip(mine, clip, label, blob, report) {
    var urls = window.URL || window.webkitURL;
    var blobUrl = urls && urls.createObjectURL ? urls.createObjectURL(blob) : null;
    // Its own element, so the listeners and the volume of the real player stay untouched.
    var node = document.createElement('video');
    var began = 0;          // when playback started, by the clock
    var beganAt = 0;        // and by the position in the clip
    var beganFrames = null;
    var over = false;
    var measure = null;
    // A clip that has not started in this long is not going to.
    var guard = setTimeout(function () { finish('failed'); }, 15000);

    function frames() {
      if (node.getVideoPlaybackQuality) {
        var quality = node.getVideoPlaybackQuality();
        return { total: quality.totalVideoFrames || 0, dropped: quality.droppedVideoFrames || 0 };
      }
      if (typeof node.webkitDecodedFrameCount === 'number') {
        return { total: node.webkitDecodedFrameCount, dropped: node.webkitDroppedFrameCount || 0 };
      }
      return null;
    }

    function remove() {
      over = true;
      clearTimeout(guard);
      clearTimeout(measure);
      try { node.pause(); node.removeAttribute('src'); node.load(); } catch (e) {}
      if (node.parentNode) node.parentNode.removeChild(node);
      if (blobUrl) urls.revokeObjectURL(blobUrl);
      note.className = '';
    }

    function finish(outcome) {
      if (over) return;
      var result = { outcome: outcome };
      if (outcome === 'played') {
        var elapsed = (Date.now() - began) / 1000;
        var now = frames();
        result.advance = elapsed > 0 ? (node.currentTime - beganAt) / elapsed : 0;
        result.frames = now && beganFrames ? now.total - beganFrames.total : 0;
        result.dropped = now && beganFrames ? now.dropped - beganFrames.dropped : 0;
        result.smooth = result.advance >= mine.limits.min_advance &&
                        result.dropped <= result.frames * mine.limits.max_dropped;
      } else {
        result.reason = 'play';
      }
      remove();
      report(result);
    }

    node.muted = true;
    node.setAttribute('playsinline', '');
    node.className = 'on';
    node.addEventListener('playing', function () {
      if (began || over) return;
      began = Date.now();
      beganAt = node.currentTime;
      beganFrames = frames();
      clearTimeout(guard);
      measure = setTimeout(function () { finish('played'); }, mine.seconds * 1000);
    });
    node.addEventListener('ended', function () { finish(began ? 'played' : 'failed'); });
    node.addEventListener('error', function () { finish('failed'); });
    mine.cancel = remove;

    showScreen('playing');
    document.body.insertBefore(node, note);
    note.textContent = 'Перевірка: ' + label;
    note.className = 'on';
    node.src = blobUrl || clip.url;
    var result = node.play();
    if (result && result['catch']) result['catch'](function () { finish('failed'); });
  }

  function finishTest(mine) {
    testSend({
      done: true,
      speed_kbps: mine.speedKbps,
      clips: mine.list,
      device: {
        agent: navigator.userAgent,
        screen_width: screen.width * (window.devicePixelRatio || 1),
        screen_height: screen.height * (window.devicePixelRatio || 1)
      }
    });
    test = null;
    testWaiting('Перевірку завершено. Результат — у налаштуваннях на телефоні.');
    doneTimer = setTimeout(function () {
      if (!test) waitingText.textContent = WAITING_HINT;
    }, 20000);
  }

  // ---------------------------------------------------- pairing by QR code

  function request(method, url, body, done) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url);
    if (body) xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onload = function () {
      var data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) {}
      done(xhr.status, data);
    };
    xhr.onerror = function () { done(0, null); };
    xhr.send(body ? JSON.stringify(body) : null);
  }

  function ready() {
    clearTimeout(pairTimer);
    showScreen(!started ? 'start' : current ? 'playing' : 'waiting');
    if (!started) document.getElementById('start-btn').focus();
    connect();
  }

  function startPairing() {
    clearTimeout(pairTimer);
    clearTimeout(retryTimer);
    halt();
    pairQr.className = '';
    pairText.textContent = (linkSpent ? 'Це посилання вже не діє. ' : '') + PAIR_HINT;
    showScreen('pair');
    request('POST', '/api/pair/start', null, function (status, data) {
      if (status !== 200 || !data) {
        pairText.textContent = status === 429
          ? 'Забагато спроб підключення. Зачекайте кілька хвилин.'
          : 'Немає зв\u2019язку із сервером, пробую ще раз…';
        pairTimer = setTimeout(startPairing, status === 429 ? 60000 : 5000);
        return;
      }
      // The picture comes ready from the server: the projector browser only has to show it.
      pairQr.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data.qr);
      pairQr.className = 'on';
      poll(data.token);
    });
  }

  function poll(token) {
    pairTimer = setTimeout(function () {
      request('POST', '/api/pair/status', { token: token }, function (status, data) {
        if (status === 200 && data && data.status === 'approved') { ready(); return; }
        if (status === 200 && data && data.status === 'expired') { startPairing(); return; }
        poll(token);
      });
    }, 2000);
  }

  video.addEventListener('play', function () { rested = false; updateBar(); sendState(); });
  video.addEventListener('pause', function () {
    if (holding) return;  // the page's own doing, not a pause
    if (!video.error && !pending) rested = true;
    showBar();
    sendState();
  });
  video.addEventListener('seeking', function () {
    movedAt = Date.now();
    // Whoever moves the position gets it at once, not after the reserve.
    if (holding) play();
    showBar();
  });
  video.addEventListener('seeked', function () { movedAt = Date.now(); sendState(); });
  video.addEventListener('waiting', waiting);
  // Data is arriving, even if nothing can be played or counted yet: the header of a long
  // film alone takes a while on a slow network.
  video.addEventListener('progress', function () { aliveAt = Date.now(); });
  video.addEventListener('playing', flowing);
  video.addEventListener('volumechange', sendState);
  video.addEventListener('loadedmetadata', function () {
    movedAt = Date.now();
    if (resumeAt > 0) {
      var position = resumeAt;
      resumeAt = 0;
      seekTo(position);
    }
    sendState();
  });
  video.addEventListener('timeupdate', trackPosition);
  video.addEventListener('ended', finished);
  video.addEventListener('error', failed);

  document.getElementById('start-btn').addEventListener('click', function () {
    enterFullscreen();
    started = true;
    if (linkToken) { redeemLink(); return; }
    if (current) {
      showScreen('playing');
      setBuffering(true);
      play();
    } else {
      showScreen('waiting');
    }
    sendState();
  });

  document.getElementById('takeover-btn').addEventListener('click', function () {
    enterFullscreen();
    showScreen(!started ? 'start' : current ? 'playing' : 'waiting');
    // A video that was being reloaded when this screen was sent away is reloaded now.
    if (broken && current) { broken = false; reload(current, lastPosition, !started); }
    connect();
  });

  // If fullscreen was left (with the Back button, for example),
  // any press or the OK key on the remote brings it back.
  document.addEventListener('click', function () { if (started) enterFullscreen(); });
  document.addEventListener('keydown', keyDown);
  document.addEventListener('keyup', keyUp);

  // A press on the video itself is pause, as OK is.
  video.addEventListener('click', clicked(PLAY_BUTTON));
  for (var b = 0; b < barButtons.length; b++) {
    barButtons[b].addEventListener('click', clicked(b));
  }

  // The cursor stays hidden until the mouse moves; a moving mouse also shows the buttons.
  document.addEventListener('mousemove', function () {
    document.body.className = 'pointer';
    clearTimeout(pointerTimer);
    pointerTimer = setTimeout(function () { document.body.className = ''; }, 3000);
    if (watching()) showBar();
  });

  setInterval(function () {
    checkHold();
    watch();
    checkFrames();
    sendState();
    // Only while a video is meant to be moving: a paused one has nothing new to say.
    if (current && started && !pending && !paused() && ++healthTick >= HEALTH_SECONDS) {
      healthTick = 0;
      sendHealth('tick');
    }
  }, 1000);

  try { lightUntil = Number(window.localStorage.getItem(LIGHT_KEY)) || 0; } catch (e) {}

  function noServer() {
    showScreen('waiting');
    waitingText.textContent = 'Немає зв\u2019язку із сервером, підключаюсь…';
    setTimeout(function () { location.reload(); }, 5000);
  }

  // If this screen is already paired or someone logged in here with a password, start right away.
  function checkLogin() {
    request('GET', '/api/me', null, function (status) {
      if (status === 200) ready();
      else if (status === 401) startPairing();
      else noServer();
    });
  }

  // ---------------------------------------------------- connecting by a short link

  // The address bar and the history keep /tv, which opens nothing by itself, and not the
  // address with the token.
  function forgetLink() {
    try { window.history.replaceState(null, '', '/tv'); } catch (e) {}
  }

  // The token works once: it makes this screen a paired projector. One that no longer
  // works leaves the screen showing a QR code.
  function redeemLink() {
    var token = linkToken;
    linkToken = null;
    showScreen('waiting');
    waitingText.textContent = 'Підключаюсь…';
    request('POST', '/api/links/redeem', { token: token }, function (status) {
      if (status === 200) { forgetLink(); ready(); }
      else if (status === 404 || status === 409) { forgetLink(); linkSpent = status === 404; checkLogin(); }
      else noServer();
    });
  }

  // A short link typed on this screen led to /c/<token>. A screen that is logged in
  // already stays what it is, and the link stays unspent: a phone that opens the link must
  // not turn into a projector. Otherwise the token is spent by the press on the start
  // button, which a person makes and a program that only looks at the address does not.
  var link = /^\/c\/([A-Za-z0-9_-]+)$/.exec(location.pathname || '');
  if (!link) checkLogin();
  else {
    request('GET', '/api/me', null, function (status) {
      if (status === 200) { forgetLink(); ready(); }
      else if (status === 401) {
        linkToken = link[1];
        showScreen('start');
        document.getElementById('start-btn').focus();
      }
      else noServer();
    });
  }
})();
