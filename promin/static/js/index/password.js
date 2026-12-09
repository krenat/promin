// The dialog that asks for a folder password: to open a locked folder, or to lock one.

import { failureText } from '../api.js';

var dialog = document.getElementById('pass-dialog');
var input = document.getElementById('pass-input');
var error = document.getElementById('pass-error');
var ok = document.getElementById('pass-ok');
var hint = document.getElementById('pass-hint');
var pending = null;  // what the open dialog is asking for

// Asks for a password and hands it to `options.action`, which returns a promise. While that
// fails, its explanation is shown and the dialog stays; once it succeeds the dialog closes
// and the promise returned here resolves. It never settles if the person cancels; if they
// cancel while the action is still under way and it then succeeds, `options.undo` is called.
// `options.reveal` shows what is typed: a new password is typed once, so it has to be seen.
export function askPassword(options) {
  document.getElementById('pass-title').textContent = options.title;
  hint.textContent = options.hint || '';
  hint.hidden = !options.hint;
  ok.textContent = options.button;
  ok.disabled = false;
  input.value = '';
  input.className = options.reveal ? '' : 'secret';
  error.textContent = '';
  return new Promise(function (resolve) {
    pending = { action: options.action, undo: options.undo, resolve: resolve };
    dialog.showModal();
    input.focus();
  });
}

document.getElementById('pass-form').addEventListener('submit', function (e) {
  e.preventDefault();
  var job = pending;
  if (!job || ok.disabled) return;
  ok.disabled = true;
  error.textContent = '';
  job.action(input.value).then(function (result) {
    if (pending !== job) {  // cancelled meanwhile: what was asked for is not wanted any more
      if (job.undo) job.undo();
      return;
    }
    dialog.close();
    job.resolve(result);
  }, function (failure) {
    if (pending !== job) return;
    ok.disabled = false;
    if (failure.message === 'login') return;
    error.textContent = failureText(failure);
    input.select();
  });
});

// However the dialog closes, what was typed does not stay in the page.
dialog.addEventListener('close', function () {
  pending = null;
  input.value = '';
});
document.getElementById('pass-cancel').addEventListener('click', function () { dialog.close(); });
dialog.addEventListener('click', function (e) { if (e.target === dialog) dialog.close(); });
