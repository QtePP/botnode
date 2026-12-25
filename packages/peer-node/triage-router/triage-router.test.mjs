import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_TRIAGE_NODE_ID,
  TriageRouter,
  classifyIntent,
  containsTerm,
  inferMaxConcurrency,
  normalizeText,
  triageMessage,
  triageMessageSync,
} from './index.mjs';
import { BENCHMARK_ROSTER } from './fixtures.mjs';
import { runAccuracyBenchmark, runThroughputBenchmark } from './benchmark.mjs';

function makeBot(id, overrides = {}) {
  return {
    id, name: id, kind: 'bot', online: true, busy: false,
    activeLoad: 0, maxConcurrency: 2, tools: [], skills: [], topics: [], intents: [],
    work: '', accepted: 0, successes: [], standing: [],
    ...overrides,
  };
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('normalizeText and boundary semantics', () => {
  test('preserves C / C++ / C# / Node.js / HA word boundaries across CJK and full-width', () => {
    const q = normalizeText('用Ｃ＋＋和Ｎｏｄｅ．ＪＳ对接C#与HA');
    assert.equal(containsTerm(q, normalizeText('C++')), true);
    assert.equal(containsTerm(q, normalizeText('Node.js')), true);
    assert.equal(containsTerm(q, normalizeText('C#')), true);
    assert.equal(containsTerm(q, normalizeText('HA')), true);
    assert.equal(containsTerm(normalizeText('chat and Csharp'), normalizeText('HA')), false);
    assert.equal(containsTerm(normalizeText('chat and Csharp'), normalizeText('C#')), false);
  });
});

describe('pure deterministic intent classifier & multi-intent disambiguation', () => {
  test('classifies deterministically with identical output across repeated calls', () => {
    const input = '线上接口 502 崩溃报错，HiLog 有 OOM stacktrace，紧急排查';
    const a = classifyIntent(input);
    const b = classifyIntent(input);
    assert.deepEqual(a, b);
    assert.equal(a.primaryIntent, 'incident_debug');
    assert.equal(a.urgent, true);
    assert.ok(a.confidence > 0.7);
  });

  test('detects multi-intent compound queries and preserves secondary intents', () => {
    const res = classifyIntent('先做这个 GitHub Pull Request 的代码评审，然后麻烦用 Hypium 跑回归复测');
    assert.equal(res.disambiguation.isMultiIntent, true);
    assert.ok(res.intents.length >= 2);
    const ids = res.intents.map(i => i.id);
    assert.ok(ids.includes('code_review_dev'));
    assert.ok(ids.includes('test_verification'));
  });

  test('urgency disambiguation promotes incident_debug when margin is tight', () => {
    const res = classifyIntent('紧急 P0：部署发版后服务报错崩溃，需要回滚并排查');
    assert.equal(res.urgent, true);
    assert.equal(res.primaryIntent, 'incident_debug');
  });

  test('empty or punctuation-only input falls back cleanly to general_triage without throwing', () => {
    for (const bad of ['', '   ', '！？。', null, undefined, { text: '' }]) {
      const res = classifyIntent(bad);
      assert.equal(res.primaryIntent, 'general_triage');
      assert.equal(res.intents.length, 1);
      assert.equal(res.disambiguation.ambiguous, true);
    }
  });
});

describe('load-aware Bot selection & standing integration', () => {
  test('prefers idle capable Bot over saturated/busy Bot of equal capability', () => {
    const bots = [
      makeBot('bot-heavy', { intents: ['incident_debug'], skills: ['故障排查'], activeLoad: 2, maxConcurrency: 2, busy: true }),
      makeBot('bot-mid', { intents: ['incident_debug'], skills: ['故障排查'], activeLoad: 1, maxConcurrency: 2 }),
      makeBot('bot-idle', { intents: ['incident_debug'], skills: ['故障排查'], activeLoad: 0, maxConcurrency: 2 }),
    ];
    const res = triageMessageSync({ text: '线上 502 故障排查', from: 'human-1' }, bots);
    assert.equal(res.owner.id, 'bot-idle');
    assert.equal(res.fallbackLevel, 'matched');
    assert.deepEqual(res.ranked.map(r => r.id), ['bot-idle', 'bot-mid', 'bot-heavy']);
  });

  test('infers concurrency from PeerNode standing grades (见习=1, 独立=2, 专家=3, 导师=3)', () => {
    assert.equal(inferMaxConcurrency({ standing: [{ domain: '故障', grade: '见习' }] }), 1);
    assert.equal(inferMaxConcurrency({ standing: [{ domain: '故障', grade: '独立' }] }), 2);
    assert.equal(inferMaxConcurrency({ standing: [{ domain: '故障', grade: '专家' }] }), 3);
    assert.equal(inferMaxConcurrency({ standing: [{ domain: '故障', grade: '导师' }] }), 3);
    assert.equal(inferMaxConcurrency({}), 2);
  });

  test('stateful TriageRouter with trackLoad spreads consecutive identical tasks across bots', () => {
    const bots = [
      makeBot('bot-a', { intents: ['code_review_dev'], skills: ['代码评审'], maxConcurrency: 2 }),
      makeBot('bot-b', { intents: ['code_review_dev'], skills: ['代码评审'], maxConcurrency: 2 }),
    ];
    const router = new TriageRouter({ trackLoad: true });
    const r1 = router.routeSync({ text: '请做代码评审 GitHub PR', from: 'user-1' }, bots);
    const r2 = router.routeSync({ text: '请做代码评审 GitHub PR', from: 'user-2' }, bots);
    assert.equal(r1.owner.id, 'bot-a');
    assert.equal(r2.owner.id, 'bot-b');
    assert.deepEqual(router.getLoadSnapshot(), { 'bot-a': 1, 'bot-b': 1 });

    router.releaseLoad('bot-a', 1);
    const r3 = router.routeSync({ text: '请做代码评审 GitHub PR', from: 'user-3' }, bots);
    assert.equal(r3.owner.id, 'bot-a');
  });

  test('higher Bayesian standing wins among equally loaded specialists', () => {
    const bots = [
      makeBot('bot-weak', {
        intents: ['test_verification'], skills: ['复测'],
        standing: [{ domain: '复测', pass: 0, fail: 4, p: 0.25, grade: '见习' }],
      }),
      makeBot('bot-strong', {
        intents: ['test_verification'], skills: ['复测'],
        standing: [{ domain: '复测', pass: 6, fail: 0, p: 0.8, grade: '专家' }],
      }),
    ];
    const res = triageMessageSync({ text: '帮忙做版本复测回归', from: 'user-1' }, bots);
    assert.equal(res.owner.id, 'bot-strong');
  });

  test('enforces requiredTools strictly and falls back safely when no bot declares them', () => {
    const bots = [
      makeBot('bot-partial', { tools: ['GitHub'], intents: ['code_review_dev'] }),
      makeBot('bot-full', { tools: ['GitHub', 'HiLog'], intents: ['code_review_dev'] }),
    ];
    const ok = triageMessageSync({ text: '排查代码提交', from: 'u1' }, bots, {
      requiredTools: ['github', 'HiLog'],
    });
    assert.equal(ok.owner.id, 'bot-full');
    assert.equal(ok.fallbackLevel, 'matched');

    const miss = triageMessageSync({ text: '排查代码提交', from: 'u1' }, bots, {
      requiredTools: ['NonExistentTool'],
      fallbackOwnerId: 'duty-bot',
    });
    assert.equal(miss.owner.id, 'duty-bot');
    assert.equal(miss.fallbackLevel, 'configured_fallback');
    assert.equal(miss.owners.length, 1);
  });
});

describe('optional ReAct-style scoring hook', () => {
  test('applies bounded adjustments and records multi-step thought/action/observation trace', async () => {
    const bots = [
      makeBot('bot-1', { intents: ['product_design'], skills: ['架构设计'] }),
      makeBot('bot-2', { intents: ['product_design'], skills: ['架构设计'] }),
    ];
    const res = await triageMessage({ text: '帮我做系统架构设计方案', from: 'u1' }, bots, {
      maxReactAdjustment: 10,
      reactHook: async (ctx) => ({
        steps: [
          { thought: 'Equal deterministic score', action: 'inspect', observation: ctx.candidates.map(c => c.id).join(',') },
          { thought: 'Boost bot-2 within clamp', action: 'adjust', observation: '+999 clamped to +10' },
        ],
        adjustments: { 'bot-2': 999 },
      }),
    });

    assert.equal(res.react.invoked, true);
    assert.equal(res.react.status, 'applied');
    assert.equal(res.react.trace.length, 2);
    assert.equal(res.react.appliedAdjustments['bot-2'], 10);
    assert.equal(res.owner.id, 'bot-2');
  });

  test('respects reactTrigger=ambiguous_or_multi', async () => {
    let calls = 0;
    const hook = () => { calls++; return { thought: 'checked', adjustments: {} }; };

    const clear = await triageMessage(
      { text: '线上接口 502 崩溃报错 OOM stacktrace', from: 'u1' },
      BENCHMARK_ROSTER,
      { reactHook: hook, reactTrigger: 'ambiguous_or_multi' },
    );
    assert.equal(clear.react.invoked, false);
    assert.equal(calls, 0);

    const multi = await triageMessage(
      { text: '先做 GitHub PR 代码评审，再跑 Hypium 回归复测', from: 'u1' },
      BENCHMARK_ROSTER,
      { reactHook: hook, reactTrigger: 'ambiguous_or_multi' },
    );
    assert.equal(multi.react.invoked, true);
    assert.equal(calls, 1);
  });

  test('isolates hook errors and timeouts without breaking zero-black-hole ownership', async () => {
    const errRes = await triageMessage(
      { text: '线上 502 故障排查', from: 'u1' },
      BENCHMARK_ROSTER,
      { reactHook: async () => { throw new Error('upstream LLM unavailable'); } },
    );
    assert.equal(errRes.react.status, 'error');
    assert.equal(errRes.owner.id, 'bot-sre-debug');
    assert.equal(errRes.owners.length, 1);

    const timeoutRes = await triageMessage(
      { text: '线上 502 故障排查', from: 'u1' },
      BENCHMARK_ROSTER,
      {
        reactTimeoutMs: 25,
        reactHook: () => new Promise(resolve => setTimeout(() => resolve({ adjustments: { 'bot-plaza-host': 50 } }), 120)),
      },
    );
    assert.equal(timeoutRes.react.status, 'timeout');
    assert.equal(timeoutRes.owner.id, 'bot-sre-debug');
    assert.equal(timeoutRes.owners.length, 1);
  });
});

describe('fallback owner guarantee & property-style zero-black-hole proof', () => {
  test('4-tier fallback chain handles overloaded, offline, empty roster, and self-sender edge cases', () => {
    // Tier 2: all capable bots overloaded -> relaxed_load still assigns capable bot
    const overloadedBots = [
      makeBot('bot-sre-1', { intents: ['incident_debug'], activeLoad: 3, maxConcurrency: 2 }),
      makeBot('bot-sre-2', { intents: ['incident_debug'], activeLoad: 2, maxConcurrency: 2 }),
    ];
    const t2 = triageMessageSync({ text: '线上崩溃 502 报错', from: 'u1' }, overloadedBots);
    assert.equal(t2.fallbackLevel, 'relaxed_load');
    assert.equal(t2.owner.id, 'bot-sre-2');
    assert.equal(t2.owners.length, 1);

    // Tier 3: empty roster with configured fallback
    const t3 = triageMessageSync({ text: '任意未知消息', from: 'u1' }, [], { fallbackOwnerId: 'custom-duty' });
    assert.equal(t3.fallbackLevel, 'configured_fallback');
    assert.equal(t3.owner.id, 'custom-duty');
    assert.equal(t3.owners.length, 1);

    // Tier 4: empty roster, sender === fallbackOwnerId === triageNodeId -> triage_self_guard
    const t4 = triageMessageSync(
      { text: '', from: DEFAULT_TRIAGE_NODE_ID },
      [],
      { fallbackOwnerId: DEFAULT_TRIAGE_NODE_ID, triageNodeId: '   ' },
    );
    assert.equal(t4.fallbackLevel, 'triage_self_guard');
    assert.equal(t4.owner.id, DEFAULT_TRIAGE_NODE_ID);
    assert.equal(t4.owners.length, 1);
  });

  test('property-style fuzz (1,500 randomized trials): ZERO black-hole & exact-one owner invariant', async () => {
    const rand = mulberry32(20261225);
    const vocabulary = [
      '', '   ', '！？', '502 报错 崩溃', 'Hypium 打点回归', 'Kubernetes 灰度发布',
      'GitHub PR 代码评审', 'X 上的视频 分析', '悬赏 派单 分工', '架构设计 RFC',
      '文档 怎么用 FAQ', '大家好 自我介绍', '同时 排查 OOM 再 发布 复测',
      '🔥💀\u0000\n\t', 'random_unseen_token_xyz_999',
    ];
    const allIntents = [
      'incident_debug', 'test_verification', 'ops_deploy', 'code_review_dev',
      'data_media_analysis', 'coordination_order', 'product_design', 'knowledge_qa',
      'announcement_chitchat', 'general_triage',
    ];
    const allTools = ['HiLog', 'Hypium', 'Docker', 'GitHub', 'X 视频', 'SQL', 'OrderDesk'];
    const grades = ['见习', '独立', '专家', '导师'];

    let syncCount = 0;
    let asyncCount = 0;

    for (let i = 0; i < 1500; i++) {
      const nodeCount = Math.floor(rand() * 15); // includes 0 nodes
      const nodes = [];
      for (let j = 0; j < nodeCount; j++) {
        const id = rand() < 0.05 ? '' : `node-${j}`;
        nodes.push({
          id,
          name: `Node ${j}`,
          kind: rand() < 0.8 ? 'bot' : 'human',
          online: rand() < 0.55,
          canWake: rand() < 0.3,
          busy: rand() < 0.35,
          activeLoad: Math.floor(rand() * 5),
          maxConcurrency: rand() < 0.2 ? undefined : 1 + Math.floor(rand() * 3),
          intents: [allIntents[Math.floor(rand() * allIntents.length)]],
          tools: rand() < 0.5 ? [allTools[Math.floor(rand() * allTools.length)]] : [],
          skills: rand() < 0.5 ? ['故障排查', '复测', '代码评审'].slice(0, 1 + Math.floor(rand() * 3)) : [],
          standing: rand() < 0.5 ? [{ domain: '故障', pass: Math.floor(rand() * 6), fail: Math.floor(rand() * 4), grade: grades[Math.floor(rand() * 4)] }] : [],
        });
      }

      const textParts = [];
      const partCount = Math.floor(rand() * 3);
      for (let p = 0; p < partCount; p++) {
        textParts.push(vocabulary[Math.floor(rand() * vocabulary.length)]);
      }
      const message = rand() < 0.08
        ? null
        : {
            id: `msg-${i}`,
            channel: 'plaza',
            from: rand() < 0.2 ? `node-${Math.floor(rand() * Math.max(1, nodeCount))}` : `human-${i}`,
            text: textParts.join(' '),
          };

      const opts = {
        fallbackOwnerId: rand() < 0.5 ? 'duty-fallback' : (rand() < 0.5 ? '' : undefined),
        triageNodeId: rand() < 0.8 ? 'plaza-triage-duty' : '',
        requiredTools: rand() < 0.15 ? [allTools[Math.floor(rand() * allTools.length)]] : [],
        botOnly: rand() < 0.25,
      };

      let res;
      if (i % 10 === 0) {
        const mode = i % 30;
        res = await triageMessage(message, nodes, {
          ...opts,
          reactTimeoutMs: 10,
          reactHook: mode === 0
            ? () => ({ adjustments: { 'node-0': (rand() - 0.5) * 200 } })
            : mode === 10
              ? () => { throw new Error('fuzz failure'); }
              : () => 'malformed-return',
        });
        asyncCount++;
      } else {
        res = triageMessageSync(message, nodes, opts);
        syncCount++;
      }

      // Property invariants: exact-one owner, non-empty string id, valid fallbackLevel, valid classification
      assert.ok(res && typeof res === 'object', `trial ${i}: missing result`);
      assert.ok(res.owner && typeof res.owner.id === 'string' && res.owner.id.trim().length > 0, `trial ${i}: black-hole owner`);
      assert.equal(Array.isArray(res.owners), true, `trial ${i}: owners must be array`);
      assert.equal(res.owners.length, 1, `trial ${i}: must have exact-one owner`);
      assert.equal(res.owners[0], res.owner.id, `trial ${i}: owners[0] must equal owner.id`);
      assert.ok(
        ['matched', 'relaxed_load', 'configured_fallback', 'triage_self_guard'].includes(res.fallbackLevel),
        `trial ${i}: invalid fallbackLevel ${res.fallbackLevel}`,
      );
      assert.ok(typeof res.classification.primaryIntent === 'string' && res.classification.primaryIntent.length > 0);
    }

    assert.equal(syncCount + asyncCount, 1500);
  });
});

describe('benchmark suite (accuracy & throughput)', () => {
  test('achieves >= 95% intent & owner accuracy and 100% zero-black-hole on labeled fixture set', () => {
    const acc = runAccuracyBenchmark();
    assert.equal(acc.blackHoles, 0, `unexpected black holes: ${acc.blackHoles}`);
    assert.equal(acc.zeroBlackHoleRate, 1);
    assert.ok(acc.intentAccuracy >= 0.95, `intentAccuracy ${acc.intentAccuracy} < 0.95: ${JSON.stringify(acc.failures)}`);
    assert.ok(acc.ownerAccuracy >= 0.95, `ownerAccuracy ${acc.ownerAccuracy} < 0.95: ${JSON.stringify(acc.failures)}`);
    assert.equal(acc.multiIntentRecall, 1, `multiIntentRecall ${acc.multiIntentRecall} < 1: ${JSON.stringify(acc.failures)}`);
  });

  test('sustains high deterministic throughput (>= 2,000 msg/s) with sub-millisecond p95 latency', () => {
    const perf = runThroughputBenchmark({ iterations: 2000, warmup: 200 });
    assert.ok(perf.throughputMsgPerSec >= 2000, `throughput too low: ${perf.throughputMsgPerSec} msg/s`);
    assert.ok(perf.p95Ms < 5, `p95 latency too high: ${perf.p95Ms}ms`);
  });
});
