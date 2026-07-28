import { execFile } from 'node:child_process';

export function classifyGpuQueryFailure(error) {
  const message = String(error?.message ?? error ?? 'unknown GPU query failure');
  const fatal = /GPU has fallen off the bus|GPU is lost|NV_ERR_GPU_IS_LOST|Unable to determine the device handle.*Unknown Error/is.test(message);
  return { message, fatal };
}

function systemQuery(index) {
  return new Promise((resolve, reject) => {
    execFile('nvidia-smi', [
      '--query-gpu=memory.used,memory.total',
      '--format=csv,noheader,nounits',
      '-i', String(index)
    ], { encoding: 'utf8' }, (error, stdout) => {
      if (error) return reject(error);
      const [used, total] = stdout.trim().split(/\s*,\s*/).map(Number);
      if (!Number.isFinite(used) || !Number.isFinite(total)) {
        return reject(new Error(`unexpected nvidia-smi output: ${stdout.trim()}`));
      }
      resolve({ used: Math.round(used), total: Math.round(total) });
    });
  });
}

export function createGpuQuery({ index = 0, queryFn = systemQuery, totalMib = 0, logger = console } = {}) {
  let cached;
  let consecutiveFailures = 0;
  return async function queryGpu() {
    try {
      const value = await queryFn(index);
      const result = Array.isArray(value)
        ? { used: Number(value[0]), total: Number(value[1]) }
        : { used: Number(value.used), total: Number(value.total) };
      if (!Number.isFinite(result.used) || !Number.isFinite(result.total)) {
        throw new Error('GPU query returned invalid values');
      }
      cached = { used: Math.max(0, Math.round(result.used)), total: Math.max(0, Math.round(result.total)) };
      consecutiveFailures = 0;
      return { ...cached, queryHealthy: true, consecutiveFailures: 0, hasSuccessfulReading: true };
    } catch (error) {
      consecutiveFailures += 1;
      const failure = classifyGpuQueryFailure(error);
      if (consecutiveFailures === 1) {
        logger?.warn?.(`vramgate: GPU query failed, using cached/bookkeeping values: ${failure.message}`);
      }
      return {
        ...(cached ?? { used: 0, total: Math.max(0, Math.round(totalMib)) }),
        queryHealthy: false,
        consecutiveFailures,
        hasSuccessfulReading: cached != null,
        failureMessage: failure.message,
        fatalFailure: failure.fatal
      };
    }
  };
}

export async function queryGpu(options = {}) {
  return createGpuQuery(options)();
}
