// What the projector page does, checked without a projector: run with `node --test`.
// The stand-in browser is in tv_page.mjs.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connectedPage, openPage } from './tv_page.mjs';

function playing(page, id) {
  page.socket.command('load', { video_id: id || 'aaa', name: 'Фільм.mp4' });
  page.video.loaded(600);
  page.socket.take();
}

// ------------------------------------------------------------ getting started

test('a screen nobody is logged in on shows a QR code and waits to be approved', () => {
  const page = openPage();
  page.request('GET', '/api/me').respond(401, {});
  assert.equal(page.screen(), 'pair');
  page.request('POST', '/api/pair/start').respond(200, { qr: '<svg/>', token: 'tok' });
  assert.equal(page.el('pair-qr').className, 'on');
  assert.match(page.el('pair-qr').src, /^data:image\/svg\+xml/);
  assert.equal(page.sockets.length, 0);

  page.advance(2000);
  const poll = page.request('POST', '/api/pair/status');
  assert.deepEqual(poll.body, { token: 'tok' });
  poll.respond(200, { status: 'pending' });
  page.advance(2000);
  page.request('POST', '/api/pair/status').respond(200, { status: 'approved' });

  assert.equal(page.screen(), 'start');
  assert.equal(page.socket.url, 'ws://promin.test/ws?role=tv');
});

test('an expired QR code is replaced by a new one, and a busy server is asked again later', () => {
  const page = openPage();
  page.request('GET', '/api/me').respond(401, {});
  page.request('POST', '/api/pair/start').respond(200, { qr: '<svg/>', token: 'old' });
  page.advance(2000);
  page.request('POST', '/api/pair/status').respond(200, { status: 'expired' });
  const again = page.requests.filter((r) => r.url === '/api/pair/start');
  assert.equal(again.length, 2);

  again[1].respond(429, {});
  assert.match(page.el('pair-text').textContent, /Забагато спроб/);
  page.advance(59000);
  assert.equal(page.requests.filter((r) => r.url === '/api/pair/start').length, 2);
  page.advance(1000);
  assert.equal(page.requests.filter((r) => r.url === '/api/pair/start').length, 3);
});

// A screen nobody is logged in on, opened by a short link and waiting for the press.
function linkPage(token) {
  const page = openPage('/c/' + token);
  page.request('GET', '/api/me').respond(401, {});
  return page;
}

test('a short link is spent by the press on the start button, not by opening the page', () => {
  const page = linkPage('tok_en-1');
  assert.equal(page.screen(), 'start');
  assert.equal(page.focused, 'start-btn');
  assert.equal(page.path, '/c/tok_en-1');
  page.advance(60000);
  assert.equal(page.requests.filter((r) => r.url === '/api/links/redeem').length, 0);

  page.click('start-btn');
  const redeem = page.request('POST', '/api/links/redeem');
  assert.deepEqual(redeem.body, { token: 'tok_en-1' });
  assert.equal(page.sockets.length, 0);
  redeem.respond(200, { ok: true });
  // The screen is a projector now, past the start button, and the address holds no token.
  assert.equal(page.path, '/tv');
  assert.equal(page.screen(), 'waiting');
  assert.equal(page.socket.url, 'ws://promin.test/ws?role=tv');
  page.socket.open();
  assert.equal(page.socket.state().started, true);
});

test('a short link that no longer works shows the QR code and says so', () => {
  const page = linkPage('spent');
  page.click('start-btn');
  page.request('POST', '/api/links/redeem').respond(404, { detail: 'no' });
  assert.equal(page.path, '/tv');
  page.request('GET', '/api/me').respond(401, {});
  assert.equal(page.screen(), 'pair');
  assert.match(page.el('pair-text').textContent, /^Це посилання вже не діє\. Наведіть камеру/);
  assert.equal(page.requests.filter((r) => r.url === '/api/pair/start').length, 1);
});

test('a short link opened on a screen that is logged in already is left unspent', () => {
  const page = openPage('/c/tok');
  page.request('GET', '/api/me').respond(200, {});
  assert.equal(page.path, '/tv');
  assert.equal(page.screen(), 'start');
  page.click('start-btn');
  assert.equal(page.requests.filter((r) => r.url === '/api/links/redeem').length, 0);
});

test('a short link opened while the server is away is tried again with the same address', () => {
  const page = openPage('/c/tok');
  page.request('GET', '/api/me').fail();
  assert.equal(page.path, '/c/tok');
  assert.equal(page.screen(), 'waiting');
  page.advance(5000);
  assert.equal(page.reloads, 1);

  const later = linkPage('tok');
  later.click('start-btn');
  later.request('POST', '/api/links/redeem').respond(500, {});
  assert.equal(later.path, '/c/tok');
  later.advance(5000);
  assert.equal(later.reloads, 1);
});

test('a server that does not answer makes the page reload itself', () => {
  const page = openPage();
  page.request('GET', '/api/me').fail();
  assert.equal(page.screen(), 'waiting');
  page.advance(5000);
  assert.equal(page.reloads, 1);
});

test('nothing plays before the start button is pressed', () => {
  const page = connectedPage({ started: false });
  assert.equal(page.screen(), 'start');
  page.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4' });
  assert.equal(page.video.src, '/media/aaa');
  assert.equal(page.video.plays, 0);
  assert.equal(page.screen(), 'start');
  assert.equal(page.socket.state().started, false);

  page.click('start-btn');
  assert.equal(page.screen(), 'playing');
  assert.equal(page.video.plays, 1);
  assert.equal(page.fullscreen, 1);
  assert.deepEqual(
    page.socket.state(),
    {
      type: 'state', video_id: 'aaa', name: 'Фільм.mp4', position: 0, duration: 0, paused: false,
      volume: 1, started: true, buffering: true, light: false,
    },
  );
});

test('a browser that refuses to play with sound asks for the press again', () => {
  const page = connectedPage();
  page.video.refuses = { name: 'NotAllowedError' };
  page.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4' });
  assert.equal(page.screen(), 'start');
  assert.equal(page.focused, 'start-btn');
  assert.equal(page.socket.state().started, false);

  page.video.refuses = null;
  page.click('start-btn');
  assert.equal(page.screen(), 'playing');
  assert.equal(page.video.paused, false);
});

// ------------------------------------------------------------------ the remote

test('the remote pauses, plays, seeks and sets the volume, within what the video allows', () => {
  const page = connectedPage();
  playing(page);

  page.socket.command('pause');
  assert.equal(page.video.paused, true);
  assert.equal(page.el('bar').className, 'on');  // the progress bar shows on pause
  assert.equal(page.el('bar-title').textContent, 'Фільм.mp4');
  page.advance(3000);
  assert.equal(page.el('bar').className, '');    // and hides again
  page.socket.command('play');
  assert.equal(page.video.paused, false);

  page.socket.command('seek', { value: 120 });
  assert.equal(page.video.currentTime, 120);
  page.socket.command('seek_by', { value: -10 });
  assert.equal(page.video.currentTime, 110);
  page.socket.command('seek', { value: 9999 });
  assert.equal(page.video.currentTime, 599.5);   // never onto the very end
  page.socket.command('seek', { value: -5 });
  assert.equal(page.video.currentTime, 0);

  page.socket.command('volume', { value: 0.3 });
  assert.equal(page.video.volume, 0.3);
  page.socket.command('volume', { value: 7 });
  assert.equal(page.video.volume, 1);
  page.socket.command('volume', { value: -1 });
  assert.equal(page.video.volume, 0);

  page.socket.take();
  page.socket.command('stop');
  assert.equal(page.screen(), 'waiting');
  assert.equal(page.video.src, '');
  assert.equal(page.socket.state().video_id, null);
});

test('commands for a video mean nothing when none is loaded', () => {
  const page = connectedPage();
  ['play', 'pause', 'stop'].forEach((action) => page.socket.command(action));
  page.socket.command('seek', { value: 50 });
  assert.equal(page.video.plays, 0);
  assert.equal(page.video.currentTime, 0);
  assert.equal(page.screen(), 'waiting');
});

test('what is not a command is ignored', () => {
  const page = connectedPage();
  page.socket.onmessage({ data: 'not json' });
  page.socket.onmessage({ data: JSON.stringify({ type: 'state', action: 'load', video_id: 'x' }) });
  page.socket.onmessage({ data: 'null' });
  assert.equal(page.video.src, '');
});

test('the page reports its state every second', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(42);
  page.advance(1000);
  const state = page.socket.state();
  assert.equal(state.position, 42);
  assert.equal(state.duration, 600);
});

// ------------------------------------------------ the player's own buttons

const OK = 13, LEFT = 37, UP = 38, RIGHT = 39;

test('OK on the projector\'s remote pauses and plays, and the phones hear of it', () => {
  const page = connectedPage();
  playing(page);

  assert.equal(page.key(OK).prevented, true);
  assert.equal(page.video.paused, true);
  assert.equal(page.socket.state().paused, true);
  assert.equal(page.el('bar').className, 'on');
  assert.equal(page.focused, 'bar-play');
  assert.equal(page.el('bar-play').className, 'paused');
  // A browser that also sends a click for the same press does not undo it.
  page.click('bar-play');
  page.click('video');
  assert.equal(page.video.paused, true);

  page.advance(1000);
  page.key(OK);
  assert.equal(page.video.paused, false);
  assert.equal(page.el('bar-play').className, '');
  assert.equal(page.socket.state().paused, false);
});

test('the arrows choose a button, OK presses it, and the buttons hide when left alone', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(100);

  page.key(LEFT);                       // the first press only shows the buttons
  assert.equal(page.focused, 'bar-back');
  assert.equal(page.video.currentTime, 100);
  assert.equal(page.el('bar-time').textContent, '1:40 / 10:00');
  page.key(OK);
  page.key(OK);
  assert.equal(page.video.currentTime, 80);
  page.key(LEFT);                       // nothing further to the left
  assert.equal(page.focused, 'bar-back');

  [RIGHT, RIGHT].forEach((key) => page.key(key));
  assert.equal(page.focused, 'bar-forward');
  page.key(OK);
  assert.equal(page.video.currentTime, 90);
  assert.equal(page.video.paused, false);

  page.advance(5999);                   // longer than after a command from the phone
  assert.equal(page.el('bar').className, 'on');
  page.advance(1);
  assert.equal(page.el('bar').className, '');
  assert.equal(page.focused, null);
  page.key(UP);                         // and they come back on «pause»
  assert.equal(page.focused, 'bar-play');
  assert.equal(page.video.paused, false);
});

test('«next» on the projector asks the server, which may answer that the queue is empty', () => {
  const page = connectedPage();
  playing(page);
  [RIGHT, RIGHT, OK].forEach((key) => page.key(key));
  assert.equal(page.focused, 'bar-next');
  assert.deepEqual(page.socket.take('next'), [{ type: 'next' }]);
  assert.equal(page.video.src, '/media/aaa');  // it plays on until the server sends another

  page.socket.onmessage({ data: JSON.stringify({ type: 'notice', text: 'Черга порожня' }) });
  assert.equal(page.el('note').textContent, 'Черга порожня');
  assert.equal(page.el('note').className, 'on');
  page.advance(3000);
  assert.equal(page.el('note').className, '');
});

test('a key held down pauses once and skips one video, but keeps rewinding', () => {
  // An old browser does not mark the repeats of a held key; a newer one does.
  [undefined, { repeat: true }].forEach((fields) => {
    const page = connectedPage();
    playing(page);
    page.video.at(100);
    page.hold(OK, 6, fields);
    assert.equal(page.video.paused, true);
    page.hold(176, 6, fields);
    assert.deepEqual(page.socket.take('next'), [{ type: 'next' }]);
    page.hold(412, 3, fields);
    assert.equal(page.video.currentTime, 70);
    page.key(179);  // let go and pressed again, a key works at once
    assert.equal(page.video.paused, false);
    page.key(179);
    assert.equal(page.video.paused, true);
  });
});

test('the bar names the video that «next» brought', () => {
  const page = connectedPage();
  playing(page);
  [RIGHT, RIGHT, OK].forEach((key) => page.key(key));
  page.socket.command('load', { video_id: 'bbb', name: 'Інший.mp4' });
  assert.equal(page.el('bar').className, 'on');
  assert.equal(page.el('bar-title').textContent, 'Інший.mp4');
});

test('the media keys of a remote and a mouse work the player too', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(100);
  page.key(19);    // pause
  assert.equal(page.video.paused, true);
  page.key(19);
  assert.equal(page.video.paused, true);
  page.key(415);   // play
  assert.equal(page.video.paused, false);
  page.key(179);   // play or pause
  assert.equal(page.video.paused, true);
  page.key(417);   // forward
  page.key(412);   // back
  page.key(412);
  assert.equal(page.video.currentTime, 90);
  page.key(176);   // the next one
  assert.deepEqual(page.socket.take('next'), [{ type: 'next' }]);

  page.advance(10000);
  assert.equal(page.el('bar').className, '');
  page.mouseMoved();
  assert.equal(page.el('bar').className, 'on');
  page.click('video');
  assert.equal(page.video.paused, false);
  page.click('bar-forward');
  assert.equal(page.video.currentTime, 100);
  assert.equal(page.key(65).prevented, false);  // any other key is not the page's business
});

test('with no video on the screen the keys are left to the browser', () => {
  const page = connectedPage({ started: false });
  assert.equal(page.key(OK).prevented, false);  // OK presses the start button by itself
  page.click('start-btn');
  [OK, LEFT, RIGHT, 179, 176].forEach((key) => assert.equal(page.key(key).prevented, false));
  page.mouseMoved();
  assert.equal(page.el('bar').className, '');
  assert.equal(page.focused, 'start-btn');
  assert.deepEqual(page.socket.take('next'), []);
  assert.equal(page.fullscreen, 2);  // once from the start button, and OK asked for it again
});

// ------------------------------------------------------ the end and the errors

test('the end of a video is reported before the page forgets what was playing', () => {
  const page = connectedPage();
  playing(page);
  page.video.emit('ended');
  const sent = page.socket.take();
  assert.deepEqual(sent[0], { type: 'ended', video_id: 'aaa' });
  assert.equal(sent[sent.length - 1].video_id, null);
  assert.equal(page.screen(), 'waiting');

  page.video.emit('ended');  // a second report of the same end
  assert.deepEqual(page.socket.take('ended'), []);
});

// The page asks the server for the first byte of the video before it reloads it.
function answer(page, status, id) {
  const asked = page.request('GET', '/media/' + (id || 'aaa'));
  assert.equal(asked.headers.Range, 'bytes=0-0');
  if (!status) { asked.fail(); return; }
  asked.respond(status);
  assert.equal(asked.aborted, true);  // the headers were the answer: the body is not downloaded
}

function asks(page) {
  return page.requests.filter((r) => r.url.indexOf('/media/') === 0).length;
}

test('a playback error reloads the video and continues from where it stopped', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.video.src = '';
  page.video.fail();
  assert.deepEqual(page.socket.take('ended'), []);
  assert.equal(page.el('status').className, 'on');

  page.advance(1999);
  assert.equal(asks(page), 0);
  page.advance(1);
  assert.equal(page.video.src, '');  // not before the server says it has the video
  answer(page, 206);
  assert.equal(page.video.src, '/media/aaa');
  page.video.at(0);            // the reloaded video starts from zero
  page.video.loaded(600);
  assert.equal(page.video.currentTime, 250);
  assert.equal(page.screen(), 'playing');
  page.video.at(251);
  assert.equal(page.el('status').className, '');
});

test('after three failures with the server there the video counts as over', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  for (let attempt = 1; attempt <= 3; attempt++) {
    page.video.fail();
    page.advance(2000 * attempt);  // each retry waits longer
    answer(page, 206);
    assert.deepEqual(page.socket.take('ended'), [], 'failure ' + attempt);
    assert.equal(page.video.src, '/media/aaa');
  }
  page.video.fail();
  page.advance(8000);
  answer(page, 206);
  assert.deepEqual(page.socket.take('ended'), [{ type: 'ended', video_id: 'aaa' }]);
  assert.equal(page.screen(), 'waiting');
  assert.equal(page.el('status').className, '');
});

test('a damaged place in the file is skipped, further every time it does not help', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.video.currentTime = 250.2;  // a little past the last report
  let place = 250.2;
  [1, 4, 15].forEach((skip, index) => {
    page.video.fail(3);
    page.advance(index < 2 ? 0 : 6000);  // the first two times without a wait
    answer(page, 206);
    page.video.at(0);
    page.video.loaded(600);
    place += skip;
    assert.equal(page.video.currentTime, place);
    assert.equal(page.video.paused, false);
  });
  // Ten seconds further the trouble is over: the next damage is skipped by a second again.
  page.video.at(place + 11);
  page.video.fail(3);
  page.advance(0);
  answer(page, 206);
  page.video.loaded(600);
  assert.equal(page.video.currentTime, place + 12);
  assert.deepEqual(page.socket.take('ended'), []);
});

test('damage at the very end ends the video at once, unless it was paused there', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(599.5);
  page.video.fail(3);
  const sent = page.socket.take();
  assert.equal(sent.filter((message) => message.type === 'ended').length, 1);
  assert.equal(sent.filter((message) => message.why === 'damage').length, 1);

  playing(page);
  page.video.at(599.5);
  page.video.pause();
  page.video.fail(3);
  page.advance(0);
  answer(page, 206);
  assert.deepEqual(page.socket.take('ended'), []);
  assert.equal(page.video.paused, true);
});

test('a video damaged everywhere counts as over', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  for (let attempt = 1; attempt <= 4; attempt++) {
    assert.deepEqual(page.socket.take('ended'), []);
    page.video.fail(3);
    page.advance(8000);
    answer(page, 206);
  }
  assert.deepEqual(page.socket.take('ended'), [{ type: 'ended', video_id: 'aaa' }]);
});

test('a server that is away is waited for, however long, and the film is kept', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.video.fail();
  let wait = 0;
  for (let attempt = 1; attempt <= 25; attempt++) {
    wait = Math.min(2000 * attempt, 30000);
    page.advance(wait - 1);
    assert.equal(asks(page), attempt - 1, 'too early, attempt ' + attempt);
    page.advance(1);
    answer(page, attempt % 2 ? 0 : 502);  // no answer at all, or a proxy's instead of the server's
    assert.match(page.el('status-text').textContent, /Немає зв’язку/);
  }
  assert.equal(wait, 30000);
  assert.equal(page.screen(), 'playing');
  const sent = page.socket.take();
  assert.equal(sent.filter((message) => message.type === 'ended').length, 0);
  assert.equal(sent.pop().buffering, true);

  page.advance(30000);
  answer(page, 206);
  page.video.loaded(600);
  assert.equal(page.video.src, '/media/aaa');
  assert.equal(page.video.currentTime, 250);
  // The next real failure is the first one again: the outage was not the video's fault.
  for (let attempt = 1; attempt <= 3; attempt++) {
    page.video.fail();
    page.advance(30000);
    answer(page, 206);
  }
  assert.deepEqual(page.socket.take('ended'), []);
});

test('a server that does not answer the question in ten seconds is away', () => {
  const page = connectedPage();
  playing(page);
  page.video.fail();
  page.advance(2000);
  const asked = page.request('GET', '/media/aaa');
  page.advance(10000);
  assert.equal(asked.aborted, true);
  assert.match(page.el('status-text').textContent, /Немає зв’язку/);
  page.advance(4000);
  assert.equal(asks(page), 2);
});

test('a video waiting for the server is reloaded as soon as the connection is back', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.socket.close();
  page.video.fail();
  page.advance(2000);
  answer(page, 0);
  page.advance(1000);  // the socket's own retry; the video's is three seconds away
  assert.equal(asks(page), 1);
  page.socket.open();
  assert.equal(asks(page), 2);
  answer(page, 206);
  assert.equal(page.video.src, '/media/aaa');
});

test('a download that broke off is never counted against the video', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  for (let attempt = 1; attempt <= 6; attempt++) {
    page.video.fail(2);
    page.advance(2000 * attempt);
    answer(page, 206);
  }
  assert.equal(asks(page), 6);
  assert.deepEqual(page.socket.take('ended'), []);
  assert.equal(page.screen(), 'playing');
});

test('a video that breaks again and again with the server there is given up in the end', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  for (let attempt = 1; attempt <= 20; attempt++) {
    page.video.fail(2);
    page.advance(Math.min(2000 * attempt, 30000));
    answer(page, 206);
    assert.equal(asks(page), attempt);
    assert.deepEqual(page.socket.take('ended'), [], 'reload ' + attempt);
  }
  page.video.fail(2);
  page.advance(30000);
  answer(page, 206);
  assert.deepEqual(page.socket.take('ended'), [{ type: 'ended', video_id: 'aaa' }]);
});

test('a pause or a play pressed while a video is being reloaded decides how it comes back', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.video.fail(2);
  page.socket.command('pause');
  assert.equal(page.el('status').className, '');
  const plays = page.video.plays;
  page.advance(2000);
  answer(page, 0);          // still away: the next attempt remembers the pause too
  page.advance(4000);
  answer(page, 206);
  page.video.loaded(600);
  assert.equal(page.video.plays, plays);
  assert.equal(page.video.currentTime, 250);
  assert.equal(page.socket.state().paused, true);

  const other = connectedPage();
  playing(other);
  other.video.at(250);
  other.socket.command('pause');
  other.video.fail(2);
  other.socket.command('play');
  const before = other.video.plays;
  other.advance(2000);
  answer(other, 206);
  assert.equal(other.video.plays, before + 1);
});

test('a video the server no longer has counts as over at once', () => {
  const page = connectedPage();
  playing(page);
  page.video.fail();
  page.advance(2000);
  answer(page, 404);
  assert.deepEqual(page.socket.take('ended'), [{ type: 'ended', video_id: 'aaa' }]);
  assert.equal(page.screen(), 'waiting');
});

test('ten seconds of playback after a failure make the next one count as the first', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  for (let round = 0; round < 5; round++) {
    page.video.fail();
    page.advance(2000);
    answer(page, 206);
    page.video.loaded(600);
    page.video.at(page.video.currentTime + 11);
  }
  assert.equal(asks(page), 5);
  assert.deepEqual(page.socket.take('ended'), []);
  assert.equal(page.screen(), 'playing');
});

test('a retry does not bring back a video that was stopped or replaced meanwhile', () => {
  const page = connectedPage();
  playing(page);
  page.video.fail();
  page.socket.command('load', { video_id: 'bbb', name: 'Інший.mp4' });
  page.advance(10000);
  assert.equal(asks(page), 0);
  assert.equal(page.video.src, '/media/bbb');

  page.video.fail();
  page.advance(2000);
  const asked = page.request('GET', '/media/bbb');
  page.socket.command('stop');
  assert.equal(asked.aborted, true);
  page.advance(60000);
  assert.equal(page.video.src, '');
  assert.equal(asks(page), 1);
});

test('a video that failed while paused is reloaded and stays paused', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.socket.command('pause');
  const plays = page.video.plays;
  page.video.fail(2);
  page.advance(2000);
  answer(page, 206);
  page.video.loaded(600);
  assert.equal(page.video.src, '/media/aaa');
  assert.equal(page.video.currentTime, 250);
  assert.equal(page.video.plays, plays);
  assert.equal(page.socket.state().paused, true);
  assert.equal(page.el('status').className, '');
});

// ------------------------------------------------------------ a slow network

test('a video that stands still without an error is reloaded from where it was', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.advance(1000 + 20000 + 1999);  // noticed, twenty seconds without a sign of life, the usual wait
  assert.equal(asks(page), 0);
  page.advance(1);
  answer(page, 206);
  assert.equal(page.video.src, '/media/aaa');
  page.video.loaded(600);
  assert.equal(page.video.currentTime, 250);
  assert.deepEqual(page.socket.take('ended'), []);
});

test('a video that plays, is paused, or is still downloading is left alone', () => {
  const moving = connectedPage();
  playing(moving);
  for (let second = 1; second <= 60; second++) { moving.video.at(second); moving.advance(1000); }
  assert.equal(asks(moving), 0);

  const paused = connectedPage();
  playing(paused);
  paused.video.at(250);
  paused.socket.command('pause');
  paused.advance(120000);
  assert.equal(asks(paused), 0);

  const loading = connectedPage();
  playing(loading);
  loading.video.at(250);
  for (let second = 1; second <= 60; second++) { loading.video.downloaded = 250 + second / 10; loading.advance(1000); }
  assert.equal(asks(loading), 0);

  // The header of a long film on a slow network: nothing to play or to count for a
  // minute, but data keeps arriving.
  const header = connectedPage();
  header.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4' });
  for (let second = 1; second <= 60; second++) { header.video.emit('progress'); header.advance(1000); }
  assert.equal(asks(header), 0);
  header.advance(23000);  // and then it stops arriving
  assert.equal(asks(header), 1);
});

test('playback that ran dry is held until ten seconds are downloaded ahead', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(100);
  page.advance(6000);  // past the moment after a load when a wait is expected
  page.video.at(106);
  page.socket.take();
  const plays = page.video.plays;

  page.video.starve(106.5);
  assert.equal(page.video.paused, true);
  const state = page.socket.state();
  assert.equal(state.buffering, true);
  assert.equal(state.paused, false);            // nobody pressed pause
  assert.equal(page.el('bar').className, '');   // and the pause bar stays hidden
  assert.equal(page.el('status').className, 'on');

  page.video.downloaded = 111;
  page.advance(1000);
  assert.equal(page.video.plays, plays);
  assert.match(page.el('status-text').textContent, /наперед… 50%$/);
  page.video.downloaded = 116;
  page.advance(1000);
  assert.equal(page.video.plays, plays + 1);
  assert.equal(page.video.paused, false);
  page.video.emit('playing');
  assert.equal(page.el('status').className, '');
  assert.equal(page.socket.state().buffering, false);
});

test('every next stall asks for a larger reserve, up to thirty seconds', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(100);
  page.advance(6000);
  [10, 20, 30, 30].forEach((reserve, i) => {
    const at = 106 + i * 40;
    page.video.at(at);
    const plays = page.video.plays;
    page.video.starve(at);
    page.video.downloaded = at + reserve - 1;
    page.advance(1000);
    assert.equal(page.video.plays, plays, 'too early with ' + reserve);
    page.video.downloaded = at + reserve;
    page.advance(1000);
    assert.equal(page.video.plays, plays + 1, 'in time with ' + reserve);
    page.video.emit('playing');
  });
});

test('a hold ends with the end of the video, a full buffer, a press or a seek', () => {
  function held() {
    const page = connectedPage();
    playing(page);
    page.video.at(100);
    page.advance(6000);
    page.video.at(590);
    page.video.starve(591);
    assert.equal(page.video.paused, true);
    return page;
  }
  const last = held();          // the rest of the video is less than the reserve
  last.video.downloaded = 600;
  last.advance(1000);
  assert.equal(last.video.paused, false);

  const full = held();          // the browser keeps no more than it has
  full.video.downloaded = 593;
  full.advance(5000);
  assert.equal(full.video.paused, true);
  full.advance(1000);
  assert.equal(full.video.paused, false);

  const idle = held();          // nor does a browser that downloads nothing while paused
  idle.video.downloaded = 590.5;
  idle.advance(4000);
  assert.equal(idle.video.paused, true);
  idle.advance(1000);
  assert.equal(idle.video.paused, false);

  const pressed = held();
  pressed.socket.command('play');
  assert.equal(pressed.video.paused, false);

  const moved = held();
  moved.video.seeking = true;
  moved.video.emit('seeking');
  assert.equal(moved.video.paused, false);
});

test('a pause pressed during a hold is a pause, and stays one', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(100);
  page.advance(6000);
  page.video.at(106);
  page.video.starve(106);
  page.socket.take();
  page.socket.command('pause');
  const state = page.socket.state();
  assert.equal(state.paused, true);
  assert.equal(state.buffering, false);
  assert.equal(page.el('bar').className, 'on');
  page.video.downloaded = 200;
  page.advance(5000);
  assert.equal(page.video.paused, true);
});

test('a wait right after a load or a seek is shown but is not a stall', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(1);
  page.video.starve(1);
  assert.equal(page.video.paused, false);
  assert.equal(page.el('status').className, 'on');
  page.video.at(2);
  assert.equal(page.el('status').className, '');

  page.advance(6000);
  page.socket.command('seek', { value: 300 });
  page.video.seeking = true;
  page.video.emit('seeking');
  page.video.starve(300);
  page.video.seeking = false;
  page.video.emit('seeked');
  page.video.starve(300.5);
  assert.equal(page.video.paused, false);
});

test('a browser that does not say what it has downloaded is not held', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(100);
  page.advance(6000);
  page.video.at(106);
  page.video.emit('waiting');
  assert.equal(page.video.paused, false);
  assert.equal(page.el('status').className, 'on');
  page.video.emit('playing');
  assert.equal(page.el('status').className, '');
});

// The second stall of a video that has a light version.
function stallTwice(page) {
  page.video.at(100);
  page.advance(6000);
  page.video.at(106);
  page.video.starve(106);
  page.video.downloaded = 116;
  page.advance(1000);
  page.video.emit('playing');
  page.video.at(120);
  page.video.starve(120);
}

test('the second stall in a row switches to the light version, at the same place', () => {
  const page = connectedPage();
  page.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4', light: true });
  page.video.loaded(600);
  assert.equal(page.video.src, '/media/aaa');
  stallTwice(page);
  assert.equal(page.video.src, '/media/aaa?q=light');
  assert.match(page.el('note').textContent, /легшу версію/);
  page.video.at(0);
  page.video.loaded(600);
  assert.equal(page.video.currentTime, 120);
  assert.equal(page.socket.state().light, true);

  // The next videos start with it for half an hour, then the full one gets another chance.
  page.socket.command('load', { video_id: 'bbb', name: 'Інший.mp4', light: true });
  assert.equal(page.video.src, '/media/bbb?q=light');
  page.socket.command('load', { video_id: 'ccc', name: 'Без легкої.mp4' });
  assert.equal(page.video.src, '/media/ccc');
  page.advance(30 * 60 * 1000);
  page.socket.command('load', { video_id: 'bbb', name: 'Інший.mp4', light: true });
  assert.equal(page.video.src, '/media/bbb');
  assert.equal(page.socket.state().light, false);
});

test('without a light version, and with stalls far apart, the video stays as it is', () => {
  const page = connectedPage();
  playing(page);
  stallTwice(page);
  assert.equal(page.video.src, '/media/aaa');
  assert.equal(page.video.paused, true);  // held for a larger reserve instead

  const rare = connectedPage();
  rare.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4', light: true });
  rare.video.loaded(600);
  rare.video.at(100);
  rare.advance(6000);
  [106, 300].forEach((at) => {
    rare.video.at(at);
    rare.video.starve(at);
    rare.video.downloaded = at + 10;
    rare.advance(1000);
    rare.video.emit('playing');
    for (let second = 1; second <= 301; second++) { rare.video.at(at + second / 10); rare.advance(1000); }
  });
  assert.equal(rare.video.src, '/media/aaa');
});

test('a projector that drops frames gets the light version, and the server hears how it goes', () => {
  const page = connectedPage();
  page.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4', light: true });
  page.video.loaded(600);
  const frames = { totalVideoFrames: 0, droppedVideoFrames: 0 };
  page.video.getVideoPlaybackQuality = () => frames;
  page.video.downloaded = 400;
  let at = 100;
  function watchFor(seconds, droppedShare) {
    for (let second = 0; second < seconds; second++) {
      at += 1;
      frames.totalVideoFrames += 25;
      frames.droppedVideoFrames += 25 * droppedShare;
      page.video.at(at);
      page.advance(1000);
    }
  }
  page.socket.take();

  // A frame dropped now and then is nothing: the full version stays.
  watchFor(40, 0.04);
  assert.equal(page.video.src, '/media/aaa');
  const ticks = page.socket.take('health');
  assert.equal(ticks.length, 1);
  assert.deepEqual(
    [ticks[0].why, ticks[0].video_id, ticks[0].light, ticks[0].stalls], ['tick', 'aaa', false, 0]
  );
  assert.equal(ticks[0].ahead, 400 - ticks[0].position);
  assert.equal(ticks[0].frames, 25 * 30);

  // Nearly half of the frames dropped, with plenty downloaded: the projector is too slow.
  watchFor(30, 0.4);
  assert.equal(page.video.src, '/media/aaa?q=light');
  assert.match(page.el('note').textContent, /не встигає/);
  const reports = page.socket.take('health');
  const whys = reports.map((message) => message.why);
  assert.ok(whys.includes('slow') && whys.includes('light'), whys.join());
  // It goes on from where the switch was made, some twenty seconds into the trouble.
  const switched = reports[whys.indexOf('light')].position;
  assert.ok(switched > 150 && switched < 170, String(switched));
  page.video.at(0);
  page.video.loaded(600);
  assert.equal(page.video.currentTime, switched);

  // A video without a light version is left as it is, and the server still hears of it.
  const plain = connectedPage();
  playing(plain);
  plain.video.getVideoPlaybackQuality = () => frames;
  plain.video.downloaded = 400;
  for (let second = 0; second < 40; second++) {
    frames.totalVideoFrames += 25;
    frames.droppedVideoFrames += 10;
    plain.video.at(200 + second);
    plain.advance(1000);
  }
  assert.equal(plain.video.src, '/media/aaa');
  assert.ok(plain.socket.take('health').some((message) => message.why === 'slow'));
});

test('the light version is the one asked about and reloaded after a failure', () => {
  const page = connectedPage();
  page.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4', light: true });
  page.video.loaded(600);
  stallTwice(page);
  page.video.loaded(600);
  page.video.fail(2);
  page.advance(2000);
  const asked = page.requests.filter((r) => r.url.indexOf('/media/') === 0).pop();
  assert.equal(asked.url, '/media/aaa?q=light');
  asked.respond(206);
  assert.equal(page.video.src, '/media/aaa?q=light');
});

// ------------------------------------------------------------- the connection

test('a dropped connection is retried, each time later, up to five seconds', () => {
  const page = connectedPage();
  const waits = [1000, 2000, 4000, 5000, 5000];
  waits.forEach((wait, i) => {
    page.socket.close();
    assert.match(page.el('waiting-text').textContent, /Немає зв’язку/);
    page.advance(wait - 1);
    assert.equal(page.sockets.length, i + 1, 'too early after ' + wait);
    page.advance(1);
    assert.equal(page.sockets.length, i + 2);
  });

  page.socket.open();  // connected again: the hint is back and the wait starts over
  assert.equal(page.el('waiting-text').textContent, 'Оберіть відео на телефоні');
  page.socket.close();
  page.advance(1000);
  assert.equal(page.sockets.length, waits.length + 2);
});

test('a video keeps playing while the connection is away', () => {
  const page = connectedPage();
  playing(page);
  page.socket.close();
  assert.equal(page.video.paused, false);
  assert.equal(page.screen(), 'playing');
  page.advance(1000);
  page.socket.open();
  assert.equal(page.socket.state().video_id, 'aaa');
});

for (const [code, text] of [[4000, /іншому екрані/], [4001, /від’єднали з телефона/]]) {
  test('closed with ' + code + ', the page stops being the projector until asked', () => {
    const page = connectedPage();
    playing(page);
    page.socket.close(code);
    assert.equal(page.screen(), 'replaced');
    assert.match(page.el('replaced-text').textContent, text);
    assert.equal(page.video.paused, true);
    assert.equal(page.focused, 'takeover-btn');
    page.advance(60000);
    assert.equal(page.sockets.length, 1);

    page.click('takeover-btn');
    assert.equal(page.sockets.length, 2);
    assert.equal(page.screen(), 'playing');
  });
}

test('a screen sent away while a video was being reloaded reloads it when it is back', () => {
  const page = connectedPage();
  playing(page);
  page.video.at(250);
  page.video.fail(2);
  page.socket.close(4000);
  page.advance(60000);
  assert.equal(page.requests.filter((r) => r.url.indexOf('/media/') === 0).length, 0);
  page.video.src = '';
  page.click('takeover-btn');
  assert.equal(page.video.src, '/media/aaa');
  page.video.loaded(600);
  assert.equal(page.video.currentTime, 250);
});

test('a projector that was unpaired goes back to the QR code', () => {
  const page = connectedPage();
  playing(page);
  page.socket.close(4401);
  assert.equal(page.screen(), 'pair');
  assert.equal(page.video.paused, true);
  assert.equal(page.requests.filter((r) => r.url === '/api/pair/start').length, 1);
  page.advance(60000);
  assert.equal(page.sockets.length, 1);
});

test('the close of a connection that was already replaced changes nothing', () => {
  const page = connectedPage();
  const first = page.socket;
  first.close(4000);
  page.click('takeover-btn');
  page.socket.open();
  first.onclose({ code: 1006 });
  page.advance(10000);
  assert.equal(page.sockets.length, 2);
});

// ---------------------------------------------------------- the projector check

const CHECK = {
  run: 'r1', seconds: 6,
  speed: { url: '/tvtest/speed', seconds: 6 },
  clips: [
    { id: '720p30', height: 720, fps: 30, needs: null, url: '/tvtest/clip/720p30' },
    { id: '720p60', height: 720, fps: 60, needs: '720p30', url: '/tvtest/clip/720p60' },
    { id: '1080p30', height: 1080, fps: 30, needs: '720p30', url: '/tvtest/clip/1080p30' },
  ],
};

function playClip(page, advance) {
  const node = page.inserted[page.inserted.length - 1];
  assert.equal(node.muted, true);
  node.emit('playing');
  node.currentTime = 6 * advance;
  page.advance(6000);
}

test('the check measures the speed, plays the clips in turn and skips what cannot work', () => {
  const page = connectedPage();
  page.socket.command('test', CHECK);
  assert.deepEqual(page.socket.take('test'), [{ type: 'test', run: 'r1', step: 0 }]);

  // 3 MB in the six seconds of the measurement: 4000 kbit/s.
  page.request('GET', '/tvtest/speed').respond(200, undefined, { byteLength: 3000000 });
  page.advance(6000);

  assert.match(page.el('waiting-text').textContent, /720p, 30/);
  page.request('GET', '/tvtest/clip/720p30').respond(200, undefined, 'blob');
  assert.equal(page.screen(), 'playing');
  playClip(page, 1);

  page.request('GET', '/tvtest/clip/720p60').respond(200, undefined, 'blob');
  playClip(page, 0.5);  // kept up with half of the clock only

  page.request('GET', '/tvtest/clip/1080p30').respond(404);

  const report = page.socket.take('test').pop();
  assert.equal(report.done, true);
  assert.equal(report.speed_kbps, 4000);
  assert.deepEqual(report.clips.map((c) => [c.id, c.outcome, c.smooth]), [
    ['720p30', 'played', true], ['720p60', 'played', false], ['1080p30', 'failed', undefined],
  ]);
  assert.equal(report.clips[2].reason, 'download');
  assert.deepEqual(report.device, { agent: 'TestTV/1.0', screen_width: 1920, screen_height: 1080 });
  assert.equal(page.screen(), 'waiting');
  assert.ok(page.inserted.every((node) => node.parentNode === null));
});

test('a harder clip is not tried when the easier one did not play smoothly', () => {
  const page = connectedPage();
  page.socket.command('test', Object.assign({}, CHECK, { speed: {} }));
  page.request('GET', '/tvtest/clip/720p30').respond(200, undefined, 'blob');
  playClip(page, 0.2);
  const report = page.socket.take('test').pop();
  assert.deepEqual(report.clips.map((c) => c.outcome), ['played', 'skipped', 'skipped']);
  assert.equal(page.requests.filter((r) => r.url.indexOf('/tvtest/clip/') === 0).length, 1);
});

test('the check does not interrupt a video, and a video chosen on the phone ends the check', () => {
  const page = connectedPage();
  playing(page);
  page.socket.command('test', CHECK);
  assert.deepEqual(page.socket.take('test'), [{ type: 'test', run: 'r1', aborted: true }]);
  assert.equal(page.screen(), 'playing');

  const idle = connectedPage();
  idle.socket.command('test', CHECK);
  idle.socket.take();
  idle.socket.command('load', { video_id: 'aaa', name: 'Фільм.mp4' });
  assert.deepEqual(idle.socket.take('test'), [{ type: 'test', run: 'r1', aborted: true }]);
  assert.equal(idle.request('GET', '/tvtest/speed').aborted, true);
  assert.equal(idle.screen(), 'playing');
});

test('a check is dropped without a word when the connection drops', () => {
  const page = connectedPage();
  page.socket.command('test', CHECK);
  const first = page.socket;
  first.take();
  first.close();
  assert.deepEqual(first.take('test'), []);
  assert.equal(page.request('GET', '/tvtest/speed').aborted, true);
  page.advance(1000);
  page.socket.open();
  page.advance(60000);
  assert.deepEqual(page.socket.take('test'), []);
});
