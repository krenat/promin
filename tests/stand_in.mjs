// A stand-in for a web page, enough for a page's scripts to load in Node.

// Something that can be called, read from and written to, and always gives itself back.
function standIn() {
  return new Proxy(function () {}, {
    get: function (target, key) {
      if (key === 'then') return undefined;  // not a promise
      if (key === Symbol.toPrimitive) return function () { return ''; };
      return standIn();
    },
    set: function () { return true; },
    apply: function () { return standIn(); },
    construct: function () { return standIn(); },
  });
}

globalThis.document = standIn();
globalThis.window = standIn();
globalThis.localStorage = { getItem: function () { return null; }, setItem: function () {} };
globalThis.location = { host: 'localhost', protocol: 'http:', href: '' };
// Requests never answer: only what runs while the script loads is checked.
globalThis.fetch = function () { return new Promise(function () {}); };
globalThis.WebSocket = function () {};
// A page's repeating timers never fire here, and do not keep the process waiting for them.
globalThis.setInterval = function () { return 0; };
