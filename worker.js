// Runs the Go/WASM codec off the main thread.
// Message in:  {id, fn, args}   Message out: {id, result} | {id, error}
importScripts('wasm_exec.js');

const ready = (async () => {
  const go = new Go();
  const loaded = new Promise((resolve) => { self.onPeeperReady = resolve; });
  let inst;
  try {
    inst = (await WebAssembly.instantiateStreaming(fetch('peeper.wasm'), go.importObject)).instance;
  } catch (_) {
    // Servers without the application/wasm MIME type.
    const buf = await (await fetch('peeper.wasm')).arrayBuffer();
    inst = (await WebAssembly.instantiate(buf, go.importObject)).instance;
  }
  go.run(inst);
  await loaded;
  return self.peeper.version();
})();

function transferables(v, out = []) {
  if (v instanceof Uint8Array) {
    out.push(v.buffer);
  } else if (Array.isArray(v)) {
    for (const x of v) transferables(x, out);
  } else if (v && typeof v === 'object') {
    for (const k in v) transferables(v[k], out);
  }
  return out;
}

self.onmessage = async (e) => {
  const { id, fn, args } = e.data;
  try {
    const version = await ready;
    if (fn === 'ready') {
      self.postMessage({ id, result: version });
      return;
    }
    const f = self.peeper[fn];
    if (typeof f !== 'function') throw new Error('unknown function ' + fn);
    const result = f(...(args || []));
    if (result && typeof result === 'object' && typeof result.error === 'string') throw new Error(result.error);
    self.postMessage({ id, result }, [...new Set(transferables(result))]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
