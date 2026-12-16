// Loads a page's script the way a browser would, with a stand-in for the page itself.
//
// Run by test_scripts_load: `node load_scripts.mjs <path to the script>`. Loading fails if
// an import names something that is not exported, if a script has a syntax error, or if a
// module uses what it imports while it is still loading (see static/js/index/main.js).

import './stand_in.mjs';

await import(process.argv[2]);
console.log('loaded');
