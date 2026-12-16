// What the phone's own player does when a video stops, checked without a phone: run with
// `node --test`. The stand-in <video> is the one of the projector page, in tv_page.mjs.

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import './stand_in.mjs';
import { videoElement } from './tv_page.mjs';

const elements = {};
const video = elements.video = videoElement('video');
const anything = globalThis.document;
for (const id of ['player', 'player-title', 'player-info']) elements[id] = { hidden: true, textContent: '' };
globalThis.document = new Proxy(anything, {
  get: (target, key) => (key === 'getElementById' ? (id) => elements[id] || anything : target[key]),
});

const sent = [];
globalThis.WebSocket = function () {
  this.readyState = 1;
  this.send = (text) => sent.push(JSON.parse(text));
};
const questions = [];
globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
  questions.push({ url, options, answer: (status) => resolve({ status }), fail: () => reject(new Error('away')) });
});
const tick = globalThis.setImmediate;
const settle = () => new Promise((resolve) => tick(resolve));

await import('../promin/static/js/index/main.js');
const { openPlayer, closePlayer } = await import('../promin/static/js/index/player.js');
const { connect } = await import('../promin/static/js/index/remote.js');
connect();

const info = elements['player-info'];

// The reloaded video arrived; moving it to its place is a seek, and the browser says so.
function arrive() {
  const before = video.currentTime;
  video.loaded(600);
  if (video.currentTime !== before) video.emit('seeking');
}

function open(t) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { closePlayer(); mock.timers.reset(); });
  sent.length = questions.length = 0;
  video.error = null;
  video.currentTime = 0;
  openPlayer({ id: 'aaa', name: 'Фільм', info: null });
  arrive();
}

// The browser gave up at this second, and starts the reloaded video from zero.
function breakAt(seconds, code) {
  video.at(seconds);
  video.fail(code);
}

test('a damaged place is skipped, further every time, and then the video is given up on', (t) => {
  open(t);
  let place = 250;
  for (const skip of [1, 4, 15]) {
    breakAt(place, 3);
    place += skip;
    arrive();
    assert.equal(video.currentTime, place);
    assert.equal(video.paused, false);
  }
  video.src = '';
  breakAt(place, 3);
  assert.equal(video.src, '');
  assert.match(info.textContent, /пошкоджений/);
  // One line for the log, not one for every try.
  assert.deepEqual(sent, [{ type: 'health', why: 'damage', video_id: 'aaa', position: 250 }]);
});

test('ten seconds of playback, or going back by hand, make the next skip a short one', (t) => {
  open(t);
  breakAt(250, 3);
  arrive();
  breakAt(251, 3);
  arrive();
  assert.equal(video.currentTime, 255);
  // Back to see what was missed: the same damage is skipped as the first time.
  video.currentTime = 245;
  video.emit('seeking');
  breakAt(250, 3);
  arrive();
  assert.equal(video.currentTime, 251);
  video.at(262);
  breakAt(300, 3);
  arrive();
  assert.equal(video.currentTime, 301);
});

test('a video paused by hand comes back paused', (t) => {
  open(t);
  video.at(250);
  video.pause();
  video.fail(3);
  arrive();
  assert.equal(video.currentTime, 251);
  assert.equal(video.paused, true);
});

test('damage at the very end is the end', (t) => {
  open(t);
  video.src = '';
  breakAt(599.5, 3);
  assert.equal(video.src, '');
  assert.match(info.textContent, /Кінець файлу/);
});

test('after a network drop the video goes on from the same place once the server is back', async (t) => {
  open(t);
  video.src = '';
  breakAt(250, 2);
  assert.match(info.textContent, /відновлюю/);
  assert.equal(sent[0].why, 'retry');
  for (let attempt = 1; attempt <= 20; attempt++) {  // however long it takes
    mock.timers.tick(10000);
    assert.equal(questions.length, attempt);
    if (attempt % 2) questions.at(-1).fail(); else questions.at(-1).answer(502);
    await settle();
    assert.equal(video.src, '');
  }
  mock.timers.tick(10000);
  assert.equal(questions.at(-1).options.headers.Range, 'bytes=0-0');
  questions.at(-1).answer(206);
  await settle();
  assert.equal(video.src, '/media/aaa');
  arrive();
  assert.equal(video.currentTime, 250);
  assert.equal(video.paused, false);
  assert.equal(info.textContent, '');
});

test('a server silent for ten seconds is away, and its late answer changes nothing', async (t) => {
  open(t);
  video.src = '';
  breakAt(250, 2);
  mock.timers.tick(2000);
  mock.timers.tick(10000);
  assert.equal(questions[0].options.signal.aborted, true);
  questions[0].answer(206);
  await settle();
  assert.equal(video.src, '');
  mock.timers.tick(4000);
  assert.equal(questions.length, 2);
});

test('a video that is gone, or fails with the server there, is given up on', async (t) => {
  open(t);
  breakAt(250, 2);
  mock.timers.tick(2000);
  questions[0].answer(404);
  await settle();
  assert.match(info.textContent, /не доступне/);

  openPlayer({ id: 'bbb', name: 'Інший', info: null });
  for (let attempt = 1; attempt <= 6; attempt++) {
    video.fail(4);
    mock.timers.tick(10000);
    questions.at(-1).answer(206);
    await settle();
  }
  assert.match(info.textContent, /не відтворюється/);
  mock.timers.tick(60000);
  assert.equal(questions.length, 7);
});

test('closing the player ends the attempts', async (t) => {
  open(t);
  breakAt(250, 2);
  closePlayer();
  mock.timers.tick(60000);
  assert.equal(questions.length, 0);

  openPlayer({ id: 'aaa', name: 'Фільм', info: null });
  video.fail(2);
  mock.timers.tick(2000);
  closePlayer();
  questions[0].answer(206);
  await settle();
  assert.equal(video.src, '');
});
