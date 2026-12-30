/**
 * Confidence calibration metrics for LedgerPro's AI categorization & matching
 * engines (SR&ED RND-2026-003).
 *
 * Computes Brier Score and Expected Calibration Error (ECE) over predicted
 * probabilities vs. ground-truth binary outcomes, with zero external
 * dependencies.
 */

export interface CalibrationSample {
  /** Predicted probability / confidence in [0, 1]. */
  confidence: number;
  /** Whether the top prediction matched ground truth. */
  correct: boolean;
}

export interface CalibrationBin {
  lower: number;
  upper: number;
  count: number;
  avgConfidence: number;
  accuracy: number;
  gap: number;
}

export interface CalibrationReport {
  sampleCount: number;
  brierScore: number;
  expectedCalibrationError: number;
  bins: CalibrationBin[];
}

export function computeCalibrationMetrics(
  samples: readonly CalibrationSample[],
  numBins = 10,
): CalibrationReport {
  if (samples.length === 0) {
    return { sampleCount: 0, brierScore: 0, expectedCalibrationError: 0, bins: [] };
  }

  let brierSum = 0;
  const buckets: { confSum: number; correctCount: number; count: number }[] = Array.from(
    { length: numBins },
    () => ({ confSum: 0, correctCount: 0, count: 0 }),
  );

  for (const s of samples) {
    const p = Math.min(1, Math.max(0, s.confidence));
    const y = s.correct ? 1 : 0;
    brierSum += (p - y) * (p - y);

    const rawIdx = Math.floor(p * numBins);
    const idx = Math.min(numBins - 1, Math.max(0, rawIdx));
    buckets[idx].count += 1;
    buckets[idx].confSum += p;
    buckets[idx].correctCount += y;
  }

  let ece = 0;
  const bins: CalibrationBin[] = [];
  for (let i = 0; i < numBins; i++) {
    const b = buckets[i];
    if (b.count === 0) continue;
    const avgConfidence = b.confSum / b.count;
    const accuracy = b.correctCount / b.count;
    const gap = Math.abs(accuracy - avgConfidence);
    ece += (b.count / samples.length) * gap;
    bins.push({
      lower: Number((i / numBins).toFixed(2)),
      upper: Number(((i + 1) / numBins).toFixed(2)),
      count: b.count,
      avgConfidence: Number(avgConfidence.toFixed(4)),
      accuracy: Number(accuracy.toFixed(4)),
      gap: Number(gap.toFixed(4)),
    });
  }

  return {
    sampleCount: samples.length,
    brierScore: Number((brierSum / samples.length).toFixed(4)),
    expectedCalibrationError: Number(ece.toFixed(4)),
    bins,
  };
}
