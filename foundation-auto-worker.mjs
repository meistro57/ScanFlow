// ES Module Web Worker for automatic concrete foundation recognition & registration.
// Runs off the main thread so the 3D viewport stays responsive and cancellation is instant.
import { autoAlignFoundation } from './foundation-auto.mjs';

self.onmessage = ({ data }) => {
  if (!data || data.t !== 'autoFound') return;
  try {
    const result = autoAlignFoundation(data.input, {
      ...data.opts,
      onProgress: (f, msg) => self.postMessage({ t: 'progress', f, msg })
    });
    self.postMessage({ t: 'done', result });
  } catch (err) {
    self.postMessage({ t: 'error', msg: err?.message ? err.message : String(err) });
  }
};
