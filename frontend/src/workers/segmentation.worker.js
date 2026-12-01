/**
 * CleanSnap Studio — Dedicated Off-Main-Thread Segmentation & Edge Matting Web Worker
 *
 * Runs ONNX Runtime Web (u2netp.onnx) inference, high-res edge-guided alpha matting,
 * and foreground RGB halo decontamination completely off the UI thread so large batches
 * (40–200+ images) never freeze the React interface.
 *
 * Explicit resource hygiene:
 * - Reuses a single initialized InferenceSession across the entire batch.
 * - Explicitly calls .dispose() on input and output ONNX tensors in a finally block.
 * - Transfers output ArrayBuffers back to the main thread with zero-copy Transferables.
 */
import * as ort from 'onnxruntime-web';
import {
  refineAlphaWithHighResEdges,
  decontaminateForegroundRgb
} from '../lib/mitSegmentationEngine.js';

ort.env.wasm.numThreads = 1;

let cachedSession = null;
let sessionPromise = null;

async function getWorkerOrtSession(modelUrl = '/models/u2netp.onnx') {
  if (cachedSession) return cachedSession;
  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(modelUrl, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    })
      .then((sess) => {
        cachedSession = sess;
        return sess;
      })
      .catch((err) => {
        sessionPromise = null;
        throw err;
      });
  }
  return sessionPromise;
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  if (type === 'warmup') {
    try {
      await getWorkerOrtSession(payload?.modelUrl);
      self.postMessage({ id, ok: true });
    } catch (err) {
      self.postMessage({ id, ok: false, error: err?.message || 'Worker warmup failed' });
    }
    return;
  }

  if (type !== 'segment') return;

  let inputTensor = null;
  let results = null;

  try {
    const { resizedData, origRgbaBuffer, w, h, netSize = 320, modelUrl = '/models/u2netp.onnx' } =
      payload;

    const session = await getWorkerOrtSession(modelUrl);
    const resized = new Uint8ClampedArray(resizedData);
    const planeSize = netSize * netSize;
    const floatData = new Float32Array(3 * planeSize);

    let maxVal = 1.0;
    for (let i = 0; i < resized.length; i += 4) {
      if (resized[i] > maxVal) maxVal = resized[i];
      if (resized[i + 1] > maxVal) maxVal = resized[i + 1];
      if (resized[i + 2] > maxVal) maxVal = resized[i + 2];
    }

    for (let i = 0; i < planeSize; i++) {
      const r = resized[i * 4] / maxVal;
      const g = resized[i * 4 + 1] / maxVal;
      const b = resized[i * 4 + 2] / maxVal;
      floatData[i] = (r - 0.485) / 0.229;
      floatData[planeSize + i] = (g - 0.456) / 0.224;
      floatData[2 * planeSize + i] = (b - 0.406) / 0.225;
    }

    const inputName = session.inputNames[0];
    inputTensor = new ort.Tensor('float32', floatData, [1, 3, netSize, netSize]);
    results = await session.run({ [inputName]: inputTensor });
    const outputName = session.outputNames[0];
    const outputTensor = results[outputName];
    const rawPred = outputTensor.data;

    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < rawPred.length; i++) {
      if (rawPred[i] < minP) minP = rawPred[i];
      if (rawPred[i] > maxP) maxP = rawPred[i];
    }
    const rangeP = Math.max(1e-6, maxP - minP);
    const prob320 = new Float32Array(planeSize);
    for (let i = 0; i < planeSize; i++) {
      prob320[i] = (rawPred[i] - minP) / rangeP;
    }

    const origRgba = new Uint8ClampedArray(origRgbaBuffer);
    const refinedAlpha = refineAlphaWithHighResEdges(prob320, origRgba, w, h);
    const decontaminatedRgba = decontaminateForegroundRgb(origRgba, refinedAlpha, w, h, 0.85);

    self.postMessage(
      {
        id,
        ok: true,
        w,
        h,
        alphaBuffer: refinedAlpha.buffer,
        rgbaBuffer: decontaminatedRgba.buffer
      },
      [refinedAlpha.buffer, decontaminatedRgba.buffer]
    );
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err?.message || 'Off-thread segmentation failed'
    });
  } finally {
    try {
      if (inputTensor && typeof inputTensor.dispose === 'function') {
        inputTensor.dispose();
      }
    } catch {
      // ignore
    }
    try {
      if (results) {
        for (const key of Object.keys(results)) {
          if (results[key] && typeof results[key].dispose === 'function') {
            results[key].dispose();
          }
        }
      }
    } catch {
      // ignore
    }
  }
};
