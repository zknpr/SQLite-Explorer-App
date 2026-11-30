// replay.js in a WebKit dedicated Worker (the in-app bench's app-replay lane):
// the same ENV the jsc shell and node give it, over the app's own origin.
'use strict';
const realPost = self.postMessage.bind(self);
const realImport = self.importScripts.bind(self);
self.onmessage = async (event) => {
  const job = event.data;
  self.onmessage = null;
  try {
    const files = {};
    for (const [logical, url, kind] of job.files) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(url + ': ' + response.status);
      files[logical] = kind === 'bin' ? new Uint8Array(await response.arrayBuffer()) : await response.text();
    }
    self.ENV = {
      engine: 'webkit-worker' + (job.shim ? '-shim' : ''),
      now: () => performance.now(),
      print: (s) => { if (String(s).startsWith('RESULT ')) realPost({ result: JSON.parse(String(s).slice(7)) }); else realPost({ log: String(s) }); },
      load: (p) => realImport(job.urls[p] ?? p),
      readText: (p) => { if (!(p in files)) throw new Error('not prefetched: ' + p); return files[p]; },
      readBinary: (p) => { if (!(p in files)) throw new Error('not prefetched: ' + p); return files[p]; },
      args: job.args,
      harnessDir: '',
      worktree: job.worktree
    };
    if (job.shim) self.__FORCE_SHIMS = true;
    realImport('./qa-ipc-bench-shims.js');
    realImport('./qa-ipc-bench-replay.js');
  } catch (error) {
    realPost({ result: { engine: 'webkit-worker', error: String(error) + '\n' + String(error?.stack) } });
  }
};
