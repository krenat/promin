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

  var ws = null;
  var started = false;      // whether there was a press that allows sound
  var current = null;       // {id, name} of the video being shown
  var retryDelay = 1000;
  var retryTimer = null;
  var barTimer = null;
  var pointerTimer = null;

  // A playback error (the network dropped, usually) is retried from the same place a few
  // times before the video is given up on.
  var MAX_ERRORS = 3;
  var errorCount = 0;
  var errorTimer = null;
  var lastPosition = 0;     // where playback last was
  var errorPosition = 0;    // where it was when the last error happened
  var resumeAt = 0;         // where to continue once the reloaded video is ready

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
    if (name !== 'playing') hideBar();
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
      paused: video.paused,
      volume: video.volume,
      started: started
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
    playBtn.className = video.paused ? 'paused' : '';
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
    var result = video.play();
    if (result && result['catch']) {
      result['catch'](function (error) {
        // A video that failed to load is handled by its error event, not here.
        if (error && error.name && error.name !== 'NotAllowedError') return;
        // The browser refused to play with sound: one more press is needed.
        if (video.paused && current) {
          started = false;
          showScreen('start');
          document.getElementById('start-btn').focus();
          sendState();
        }
      });
    }
  }

  function forgetErrors() {
    clearTimeout(errorTimer);
    errorCount = 0;
    lastPosition = 0;
    resumeAt = 0;
  }

  function stop() {
    current = null;
    forgetErrors();
    video.pause();
    video.removeAttribute('src');
    video.load();
    showScreen(started ? 'waiting' : 'start');
    sendState();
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

  // The video stopped with an error. Reload it and continue from where it was; only after
  // several failures in a row count it as finished, so that a short network drop does not
  // throw away the film and start the next one.
  function failed() {
    if (!current) return;
    if (errorCount >= MAX_ERRORS) { finished(); return; }
    errorCount++;
    errorPosition = lastPosition;
    var item = current;
    var position = lastPosition;
    clearTimeout(errorTimer);
    errorTimer = setTimeout(function () {
      if (current !== item) return;
      resumeAt = position;
      video.src = '/media/' + item.id;
      if (started) play();
    }, 2000 * errorCount);
  }

  function trackPosition() {
    updateBar();
    if (!current || resumeAt > 0 || !(video.currentTime > 0)) return;
    // Ten seconds of playback past the failure: the trouble is over.
    if (errorCount && video.currentTime > errorPosition + 10) errorCount = 0;
    lastPosition = video.currentTime;
  }

  function seekTo(position) {
    var duration = video.duration;
    if (!current || !duration || !isFinite(duration)) return;
    video.currentTime = Math.max(0, Math.min(position, duration - 0.5));
  }

  function seekBy(seconds) {
    errorCount = 0;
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
    if (video.paused) play(); else video.pause();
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
      if (key === 'play') play(); else video.pause();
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
      current = { id: command.video_id, name: command.name };
      barTitle.textContent = current.name;  // the bar may be showing, after «next» pressed here
      video.src = '/media/' + command.video_id;
      if (started) {
        showScreen('playing');
        play();
      }
    } else if (!current) {
      return;
    } else if (action === 'play') {
      play();
    } else if (action === 'pause') {
      video.pause();
    } else if (action === 'seek') {
      errorCount = 0;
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
        if (current) { video.pause(); }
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
    if (current) { video.pause(); }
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

  video.addEventListener('play', function () { updateBar(); sendState(); });
  video.addEventListener('pause', function () { showBar(); sendState(); });
  video.addEventListener('seeking', function () { showBar(); });
  video.addEventListener('seeked', sendState);
  video.addEventListener('volumechange', sendState);
  video.addEventListener('loadedmetadata', function () {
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
      play();
    } else {
      showScreen('waiting');
    }
    sendState();
  });

  document.getElementById('takeover-btn').addEventListener('click', function () {
    enterFullscreen();
    showScreen(!started ? 'start' : current ? 'playing' : 'waiting');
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

  setInterval(sendState, 1000);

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
