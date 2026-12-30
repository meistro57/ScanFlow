// ES Module Web Worker for the ScanFlow structural inspection engine.
// Keeps the viewport responsive; cancellation is handled by terminating the
// worker on the main thread and invalidating the run token (stale results are
// never applied).
import { runInspection } from './inspection-engine.mjs';

self.onmessage = ({ data }) => {
  if (!data || data.t !== 'inspect') return;
  try {
    const result = runInspection(data.input, {
      ...(data.options || {}),
      onProgress: (f, msg) => self.postMessage({ t: 'progress', f, msg })
    });
    const transfer = [];
    if (result.pointResults) {
      for (const key of ['sourceIndices', 'states', 'deviationMeters', 'memberIndex']) {
        const buffer = result.pointResults[key]?.buffer;
        if (buffer) transfer.push(buffer);
      }
    }
    self.postMessage({ t: 'done', result }, transfer);
  } catch (err) {
    self.postMessage({ t: 'error', msg: err?.message ? err.message : String(err) });
  }
};
