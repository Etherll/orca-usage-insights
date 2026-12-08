// Only measured samples count. Throughput is weighted by duration, so a fast short
// response has no more influence than the time actually spent producing its tokens.
export function summarizePerformance(samples, kind) {
  let sampleCount = 0;
  let firstTotal = 0;
  let firstCount = 0;
  let durationTotal = 0;
  let durationCount = 0;
  let output = 0;
  let speedTime = 0;
  let speedCount = 0;
  for (const { firstMs, durationMs, streamMs, tokens } of samples) {
    const hasDuration = measured(durationMs);
    const hasFirst = measured(firstMs) && (!hasDuration || firstMs <= durationMs);
    const hasSpeed = measured(streamMs) && Number.isFinite(tokens) && tokens > 0;
    if (hasFirst || hasDuration || hasSpeed) sampleCount++;
    if (hasFirst) {
      firstTotal += firstMs;
      firstCount++;
    }
    if (hasDuration) {
      durationTotal += durationMs;
      durationCount++;
    }
    if (hasSpeed) {
      speedTime += streamMs;
      output += tokens;
      speedCount++;
    }
  }
  if (!sampleCount) return null;
  return {
    sampleCount,
    first: firstCount ? { value: firstTotal / firstCount, samples: firstCount } : null,
    duration: durationCount ? { value: durationTotal / durationCount, samples: durationCount } : null,
    speed: speedCount ? { value: output * 1000 / speedTime, samples: speedCount } : null,
    kind,
  };
}

function measured(ms) {
  return Number.isFinite(ms) && ms > 0;
}
