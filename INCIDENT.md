## Extra Finding

How I found it: The very first time I ran npm test it crashed with
"Cannot find module .../test". This is on Node v22.21.0 (the version
my shell reported). So nothing could run until this was fixed.

Cause: package.json had "node --test test/", and this Node version
does not take a directory there.

Fix: Changed the test script in package.json to
"node --test test/\*.test.js". All 4 original tests pass after this.
