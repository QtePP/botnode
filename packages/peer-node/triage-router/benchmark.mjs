import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { triageMessageSync } from './router.mjs';
import { BENCHMARK_ROSTER, LABELED_FIXTURES } from './fixtures.mjs';

export function runAccuracyBenchmark(fixtures = LABELED_FIXTURES, roster = BENCHMARK_ROSTER) {
  let intentCorrect = 0;
  let ownerCorrect = 0;
  let multiIntentTotal = 0;
  let multiIntentCorrect = 0;
  let blackHoles = 0;
  const failures = [];

  for (const fx of fixtures) {
    const res = triageMessageSync(
      { id: fx.id, channel: 'plaza', from: 'human-alice', text: fx.text },
      roster,
      { fallbackOwnerId: 'bot-plaza-host' },
    );

    if (!res.owner || !res.owner.id || res.owners.length !== 1) blackHoles++;

    const intentOk = res.classification.primaryIntent === fx.expectedIntent;
    const ownerOk = res.owner.id === fx.expectedOwner;
    if (intentOk) intentCorrect++;
    if (ownerOk) ownerCorrect++;

    let multiOk = true;
    if (fx.expectMultiIntent) {
      multiIntentTotal++;
      const hasMulti = res.classification.disambiguation.isMultiIntent;
      const hasSec = !fx.expectedSecondary
        || res.classification.disambiguation.secondaryIntents.includes(fx.expectedSecondary)
        || res.classification.intents.some(i => i.id === fx.expectedSecondary);
      multiOk = hasMulti && hasSec;
      if (multiOk) multiIntentCorrect++;
    }

    if (!intentOk || !ownerOk || !multiOk) {
      failures.push({
        id: fx.id,
        expectedIntent: fx.expectedIntent,
        actualIntent: res.classification.primaryIntent,
        expectedOwner: fx.expectedOwner,
        actualOwner: res.owner.id,
        isMultiIntent: res.classification.disambiguation.isMultiIntent,
        secondaryIntents: res.classification.disambiguation.secondaryIntents,
      });
    }
  }

  const total = fixtures.length;
  return {
    total,
    intentCorrect,
    intentAccuracy: Number((intentCorrect / total).toFixed(4)),
    ownerCorrect,
    ownerAccuracy: Number((ownerCorrect / total).toFixed(4)),
    multiIntentTotal,
    multiIntentCorrect,
    multiIntentRecall: multiIntentTotal ? Number((multiIntentCorrect / multiIntentTotal).toFixed(4)) : 1,
    blackHoles,
    zeroBlackHoleRate: Number(((total - blackHoles) / total).toFixed(4)),
    failures,
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(4));
}

export function runThroughputBenchmark({ iterations = 5000, warmup = 300 } = {}) {
  const n = LABELED_FIXTURES.length;
  for (let i = 0; i < warmup; i++) {
    const fx = LABELED_FIXTURES[i % n];
    triageMessageSync({ id: fx.id, text: fx.text, from: 'human-alice' }, BENCHMARK_ROSTER, {
      fallbackOwnerId: 'bot-plaza-host',
    });
  }

  const latencies = new Array(iterations);
  const startAll = performance.now();
  for (let i = 0; i < iterations; i++) {
    const fx = LABELED_FIXTURES[i % n];
    const t0 = performance.now();
    triageMessageSync({ id: fx.id, text: fx.text, from: 'human-alice' }, BENCHMARK_ROSTER, {
      fallbackOwnerId: 'bot-plaza-host',
    });
    latencies[i] = performance.now() - t0;
  }
  const totalMs = performance.now() - startAll;
  latencies.sort((a, b) => a - b);

  return {
    iterations,
    totalMs: Number(totalMs.toFixed(2)),
    throughputMsgPerSec: Math.round((iterations / totalMs) * 1000),
    meanMs: Number((totalMs / iterations).toFixed(4)),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ accuracy: runAccuracyBenchmark(), throughput: runThroughputBenchmark() }, null, 2));
}
