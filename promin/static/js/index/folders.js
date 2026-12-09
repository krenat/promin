// Folders: the row of chips that filters the list, moving a video between folders, and
// folders locked with a password.
//
// A locked folder is open on this phone only while it is being looked at: choosing another
// folder, leaving or reloading the page, or putting the phone away for a few minutes locks
// it again. Its videos are never part of "all", so they are not started by a slip of a finger.

import { api, failureText } from '../api.js';
import { el } from '../dom.js';
import { refresh, renderList } from './library.js';
import { askPassword } from './password.js';
import { closePlayer, player } from './player.js';
import { setSelecting, updateSelectBar } from './selection.js';
import { state } from './state.js';
import { displayName, message } from './ui.js';
import { uploadBtn, uploadQuick } from './upload.js';

var FOLDER_KEY = 'promin.folder';
try { state.currentFolder = localStorage.getItem(FOLDER_KEY) || 'all'; } catch (e) {}

var ICON_LOCK = '<svg class="lock" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 9V7A5 5 0 0 0 7 7v2H5v12h14V9zm-8 0V7a3 3 0 0 1 6 0v2z"/></svg>';
// With the page out of sight for longer than this, a locked folder does not stay open.
var AWAY_LOCK_MS = 2 * 60 * 1000;

export function isLocked(id) {
  var folder = id ? folderById(id) : null;
  return !!(folder && folder.locked);
}

// The videos of "all": everything that is not behind a password.
function unlockedVideos() {
  return state.videos.filter(function (v) { return !isLocked(v.folder); });
}

export function visibleVideos() {
  if (state.currentFolder === 'all') return unlockedVideos();
  var wanted = state.currentFolder === 'none' ? null : state.currentFolder;
  return state.videos.filter(function (v) { return (v.folder || null) === wanted; });
}

export function folderById(id) {
  for (var i = 0; i < state.folders.length; i++) if (state.folders[i].id === id) return state.folders[i];
  return null;
}

function setFolder(id) {
  var left = state.currentFolder;
  state.currentFolder = id;
  // A locked folder is not remembered: the page never opens straight into one.
  try { localStorage.setItem(FOLDER_KEY, isLocked(id) ? 'all' : id); } catch (e) {}
  if (state.selecting) setSelecting(false);
  if (left !== id) lockFolder(left);
  renderFolders();
  renderList();
  if (state.isAdmin) updateSelectBar();
}

// Locks a folder this phone had open: its videos leave the page at once, and the server
// is told, so that they cannot be fetched either.
function lockFolder(id) {
  var folder = folderById(id);
  if (!folder || !folder.locked || !folder.open) return;
  folder.open = false;
  folder.count = null;
  state.videos = state.videos.filter(function (v) { return v.folder !== id; });
  api('POST', '/api/folders/' + id + '/lock').then(refresh, function () {});
}

// Called with every fresh list. The first one of a page may find a folder that an earlier
// page left open (a closed tab, a reload): it is locked before anything is shown. Returns
// a promise of the list read again, or null if there was nothing to lock.
var firstList = true;
export function lockLeftOpen() {
  if (!firstList) return null;
  firstList = false;
  var open = state.folders.filter(function (f) { return f.open; });
  if (!open.length) return null;
  return Promise.all(open.map(function (f) {
    return api('POST', '/api/folders/' + f.id + '/lock').catch(function () {});
  })).then(refresh);
}

function chooseFolder(id) {
  var folder = folderById(id);
  if (!folder || !folder.locked || folder.open) { setFolder(id); return; }
  askPassword({
    title: 'Тека «' + folder.name + '» під паролем',
    hint: state.isAdmin ? 'Забули пароль теки? Введіть пароль свого входу, а потім поставте теці новий.' : '',
    button: 'Відкрити',
    action: function (password) {
      return api('POST', '/api/folders/' + id + '/unlock', { password: password }, 'Не вдалося відкрити теку.');
    },
    undo: function () { api('POST', '/api/folders/' + id + '/lock').catch(function () {}); }
  }).then(refresh).then(function () { setFolder(id); });
}

function chip(label, count, id, extraClass, locked) {
  var button = el('button', 'chip' + (extraClass ? ' ' + extraClass : ''));
  button.type = 'button';
  if (locked) {
    button.innerHTML = ICON_LOCK;
    button.setAttribute('aria-label', label + ', під паролем');
  }
  button.appendChild(document.createTextNode(label));
  if (count != null) button.appendChild(el('span', 'n', String(count)));
  if (id != null) {
    button.setAttribute('aria-pressed', String(state.currentFolder === id));
    button.addEventListener('click', function () { chooseFolder(id); });
  }
  return button;
}

export function renderFolders() {
  var nav = document.getElementById('folders');
  // Without folders the bar would only say "all": it appears once there is a folder,
  // or straight away for people who can create one.
  nav.hidden = !state.folders.length && !state.canManage;
  nav.textContent = '';
  if (!nav.hidden) {
    nav.appendChild(chip('Усі', unlockedVideos().length, 'all'));
    state.folders.forEach(function (f) { nav.appendChild(chip(f.name, f.count, f.id, null, f.locked)); });
    var loose = state.videos.filter(function (v) { return !v.folder; }).length;
    if (state.folders.length) nav.appendChild(chip('Без теки', loose, 'none'));
    if (state.canManage) {
      var add = chip('+ Тека', null, null, 'add');
      add.setAttribute('aria-label', 'Нова тека');
      add.addEventListener('click', createFolder);
      nav.appendChild(add);
    }
  }
  var folder = folderById(state.currentFolder);
  document.getElementById('folder-tools').hidden = !(folder && state.canManage);
  var locked = !!(folder && folder.locked);
  document.getElementById('folder-password').textContent = locked ? 'Змінити пароль' : 'Поставити пароль';
  document.getElementById('folder-unprotect').hidden = !locked;
  uploadBtn.textContent = folder ? 'Завантажити в «' + folder.name + '»' : 'Завантажити відео';
  uploadQuick.title = uploadBtn.textContent;
  uploadQuick.setAttribute('aria-label', uploadBtn.textContent);
}

function folderRequest(method, url, body) {
  message.textContent = '';
  return api(method, url, body, 'Не вдалося змінити теки.').catch(function (error) {
    if (error.message !== 'login') message.textContent = failureText(error);
    throw error;
  });
}

function createFolder() {
  var name = prompt('Назва нової теки:');
  if (name == null || !name.trim()) return;
  folderRequest('POST', '/api/folders', { name: name }).then(function (folder) {
    return refresh().then(function () { setFolder(folder.id); });
  }, function () {});
}

document.getElementById('folder-rename').addEventListener('click', function () {
  var folder = folderById(state.currentFolder);
  if (!folder) return;
  var name = prompt('Нова назва теки:', folder.name);
  if (name == null || !name.trim() || name.trim() === folder.name) return;
  folderRequest('PATCH', '/api/folders/' + folder.id, { name: name }).then(refresh, function () {});
});

document.getElementById('folder-delete').addEventListener('click', function () {
  var folder = folderById(state.currentFolder);
  if (!folder) return;
  var warning = folder.locked ? ' Пароль зникне разом із текою, і ці відео бачитимуть усі.' : '';
  if (!confirm('Видалити теку «' + folder.name + '»? Відео з неї не видаляться, а залишаться без теки.' + warning)) return;
  folderRequest('DELETE', '/api/folders/' + folder.id).then(function () {
    setFolder('all');
    return refresh();
  }, function () {});
});

document.getElementById('folder-password').addEventListener('click', function () {
  var folder = folderById(state.currentFolder);
  if (!folder) return;
  askPassword({
    title: (folder.locked ? 'Новий пароль теки «' : 'Пароль для теки «') + folder.name + '»',
    hint: folder.locked
      ? 'Щонайменше 4 символи. Усім, у кого тека зараз відкрита, доведеться ввести новий пароль.'
      : 'Щонайменше 4 символи, можна самі цифри. Відео з цієї теки зникнуть зі списку «Усі» та з черги; '
        + 'побачити й увімкнути їх можна буде лише в теці, щоразу відкриваючи її паролем.',
    button: folder.locked ? 'Змінити пароль' : 'Поставити пароль',
    reveal: true,
    action: function (password) {
      return api('PUT', '/api/folders/' + folder.id + '/password', { password: password }, 'Не вдалося поставити пароль.');
    }
  }).then(refresh);
});

document.getElementById('folder-unprotect').addEventListener('click', function () {
  var folder = folderById(state.currentFolder);
  if (!folder || !folder.locked) return;
  if (!confirm('Зняти пароль з теки «' + folder.name + '»? Її відео знову бачитимуть усі, зокрема в списку «Усі».')) return;
  folderRequest('DELETE', '/api/folders/' + folder.id + '/password').then(refresh, function () {});
});

// ------------------------------------------- a locked folder does not stay open

function leaveLocked() {
  if (!isLocked(state.currentFolder)) return;
  closePlayer();
  setFolder('all');
}

// The server closes a folder that is not used for a while, and a film that is paused or
// already loaded asks it for nothing. While one is being watched here, the list is read
// now and then, which counts as use.
setInterval(function () {
  if (isLocked(state.currentFolder) && !player.hidden && document.visibilityState === 'visible') refresh();
}, 5 * 60 * 1000);

var hiddenAt = 0;
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
  if (!isLocked(state.currentFolder)) return;
  // Back soon: the server may have closed the folder meanwhile, so the list is read again.
  if (Date.now() - hiddenAt > AWAY_LOCK_MS) leaveLocked();
  else refresh();
});
// Leaving the page (another page, a reload, a closed tab) locks the folder on the server.
window.addEventListener('pagehide', function () {
  var folder = folderById(state.currentFolder);
  if (folder && folder.locked && navigator.sendBeacon) {
    navigator.sendBeacon('/api/folders/' + folder.id + '/lock');
  }
});
// And a page brought back by the "back" button does not show what it showed.
window.addEventListener('pageshow', function (e) { if (e.persisted) leaveLocked(); });

var moveDialog = document.getElementById('move-dialog');

export function openMoveDialog(item) {
  document.getElementById('move-title').textContent = 'Перенести «' + displayName(item.name) + '»';
  var options = document.getElementById('move-options');
  options.textContent = '';
  var choices = state.folders.map(function (f) {
    return { id: f.id, name: f.name + (f.locked ? ' · під паролем' : '') };
  });
  choices.push({ id: null, name: 'Без теки' });
  choices.forEach(function (choice) {
    var here = (item.folder || null) === choice.id;
    var button = el('button', 'outline', choice.name + (here ? ' · тут' : ''));
    button.type = 'button';
    button.disabled = here;
    if (here) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', function () {
      moveDialog.close();
      folderRequest('POST', '/api/videos/' + item.id + '/folder', { folder: choice.id })
        .then(refresh, function () {});
    });
    options.appendChild(button);
  });
  moveDialog.showModal();
}

document.getElementById('move-cancel').addEventListener('click', function () { moveDialog.close(); });
// A tap on the dimmed background closes the dialog too.
moveDialog.addEventListener('click', function (e) { if (e.target === moveDialog) moveDialog.close(); });
