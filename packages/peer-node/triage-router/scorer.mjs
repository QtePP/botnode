import { buildToolQuery, containsTerm, extractSubjects, normalizeText } from './normalize.mjs';

const GRADE_CONCURRENCY = Object.freeze({
  '见习': 1,
  '独立': 2,
  '专家': 3,
  '导师': 3,
});

const DEFAULT_MAX_CONCURRENCY = 2;

export function inferMaxConcurrency(node) {
  if (Number.isFinite(node?.maxConcurrency) && node.maxConcurrency > 0) {
    return Math.floor(node.maxConcurrency);
  }
  const standingList = Array.isArray(node?.standing) ? node.standing : [];
  let best = 0;
  for (const item of standingList) {
    const cap = GRADE_CONCURRENCY[item?.grade];
    if (cap && cap > best) best = cap;
  }
  return best || DEFAULT_MAX_CONCURRENCY;
}

export function extractActiveLoad(node, runtimeLoadMap = null) {
  const tracked = runtimeLoadMap && node?.id && runtimeLoadMap.has(node.id)
    ? runtimeLoadMap.get(node.id)
    : 0;
  const declared = Number(node?.activeLoad ?? node?.inFlight ?? node?.queueDepth ?? 0);
  const base = Number.isFinite(declared) && declared > 0 ? declared : 0;
  return base + (Number.isFinite(tracked) && tracked > 0 ? tracked : 0);
}

function matchesWork(normWork, normQuery, hints) {
  if (!normWork) return false;
  return hints.some(term => containsTerm(normWork, term))
    || extractSubjects(normWork).some(term => containsTerm(normQuery, term));
}

function matchTags(tags, normQuery, alternateQuery, hints) {
  const hits = [];
  for (const raw of tags) {
    const term = normalizeText(raw);
    if (!term) continue;
    if (!/\p{L}/u.test(term) || /^\p{Script=Han}$/u.test(term)) continue;
    if (containsTerm(normQuery, term) || (alternateQuery && containsTerm(alternateQuery, term))) {
      hits.push(term);
      hints.push(term);
    }
  }
  return hits;
}

function computeStandingDelta(node, domainHints) {
  const list = Array.isArray(node?.standing) ? node.standing : [];
  if (!list.length) return { delta: 0, matchedDomain: null, p: null };

  const normHints = domainHints.map(normalizeText).filter(Boolean);
  let best = null;
  for (const entry of list) {
    const dom = normalizeText(entry?.domain);
    if (!dom) continue;
    const isMatch = normHints.some(h => containsTerm(dom, h) || containsTerm(h, dom));
    if (!isMatch) continue;
    const p = Number.isFinite(entry?.p)
      ? entry.p
      : (Number(entry?.pass || 0) + 2) / (Number(entry?.pass || 0) + Number(entry?.fail || 0) + 4);
    if (!best || p > best.p) {
      best = { domain: entry.domain, p };
    }
  }
  if (!best) return { delta: 0, matchedDomain: null, p: null };
  // p in [0, 1], baseline 0.5 -> delta in [-8, +12]
  const delta = best.p >= 0.5
    ? Math.round((best.p - 0.5) * 24)
    : Math.round((best.p - 0.5) * 16);
  return { delta, matchedDomain: best.domain, p: Number(best.p.toFixed(4)) };
}

/**
 * Scores a single candidate node against a classified message.
 * Returns null only if hard constraints (requiredTools, botOnly) fail.
 */
export function scoreCandidate(node, classification, options = {}) {
  if (!node || typeof node.id !== 'string' || !node.id.trim()) return null;
  if (options.botOnly && node.kind && node.kind !== 'bot') return null;

  const normQuery = classification.normalized || '';
  const toolQuery = buildToolQuery(normQuery);
  const querySubjects = extractSubjects(normQuery);

  const requiredTools = Array.isArray(options.requiredTools)
    ? options.requiredTools.map(normalizeText).filter(Boolean)
    : [];

  const nodeTools = Array.isArray(node.tools) ? node.tools : [];
  const normTools = nodeTools.map(normalizeText).filter(Boolean);
  if (requiredTools.length > 0 && !requiredTools.every(t => normTools.includes(t))) {
    return null;
  }

  const reasons = [];
  const hints = [...querySubjects];
  let capabilityScore = 0;

  const addCap = (points, reason) => {
    capabilityScore += points;
    reasons.push(reason);
  };

  // 1. Tools matching
  const toolHits = matchTags(nodeTools, normQuery, toolQuery, hints);
  if (toolHits.length > 0 || requiredTools.length > 0) {
    addCap(requiredTools.length > 0 ? 40 : 36, requiredTools.length > 0 ? '已声明全部所需工具' : '工具匹配');
  }

  // 2. Explicit intent capability matching (node.intents or domain hints via skills/topics)
  const nodeIntents = Array.isArray(node.intents) ? node.intents.map(normalizeText) : [];
  const primaryIntent = classification.primaryIntent;
  const secondaryIntents = classification.disambiguation?.secondaryIntents ?? [];

  const primaryMeta = classification.intents?.[0];
  const primaryHints = (primaryMeta?.domainHints ?? []).map(normalizeText).filter(Boolean);
  const nodeSkills = Array.isArray(node.skills) ? node.skills : [];
  const nodeTopics = Array.isArray(node.topics) ? node.topics : [];
  const normSkills = nodeSkills.map(normalizeText).filter(Boolean);
  const normTopics = nodeTopics.map(normalizeText).filter(Boolean);

  if (nodeIntents.includes(normalizeText(primaryIntent))) {
    addCap(classification.urgent && primaryIntent === 'incident_debug' ? 38 : 28, '主意图专责匹配');
  } else if (primaryHints.some(h => normSkills.some(s => containsTerm(s, h) || containsTerm(h, s)))) {
    addCap(16, '主意图领域专长匹配');
  }

  let secondaryHitCount = 0;
  for (const secId of secondaryIntents) {
    if (nodeIntents.includes(normalizeText(secId))) {
      secondaryHitCount++;
    }
  }
  if (secondaryHitCount > 0) {
    addCap(Math.min(12, secondaryHitCount * 6), '次意图协同匹配');
  }

  // 3. Direct skill / topic / work / accepted case matching (PeerNode route.js compatible)
  const skillHits = matchTags(nodeSkills, normQuery, null, hints);
  if (skillHits.length > 0) addCap(18, '专长关键词匹配');

  const topicHits = matchTags(nodeTopics, normQuery, null, hints);
  if (topicHits.length > 0) addCap(8, '记忆主题匹配');

  if (matchesWork(normalizeText(node.work), normQuery, hints)) {
    addCap(10, '正在处理相关事项');
  }

  if (Number(node.accepted) > 0 && Array.isArray(node.successes) &&
      node.successes.some(s => matchesWork(normalizeText(s), normQuery, hints))) {
    addCap(10 + Math.min(4, Number(node.accepted)), '有相关验收案例');
  }

  // 4. Bayesian standing bonus/penalty for matching domain
  const standingInfo = computeStandingDelta(node, [...primaryHints, ...hints]);
  if (standingInfo.delta !== 0) {
    capabilityScore += standingInfo.delta;
    reasons.push(standingInfo.delta > 0 ? '领域声望加分' : '领域声望降权');
  }

  // 5. Availability & Load-aware scoring
  const online = Boolean(node.online);
  const canWake = Boolean(node.canWake);
  const busy = Boolean(node.busy);
  const maxConcurrency = inferMaxConcurrency(node);
  const activeLoad = extractActiveLoad(node, options.runtimeLoadMap);
  const utilization = Number((activeLoad / maxConcurrency).toFixed(4));
  const overloaded = activeLoad >= maxConcurrency;

  let availabilityDelta = 0;
  if (online) {
    availabilityDelta += 10;
    reasons.push('在线');
  } else if (canWake) {
    availabilityDelta += 8;
    reasons.push('可用单人私信唤醒');
  } else {
    availabilityDelta -= 20;
    reasons.push('离线');
  }

  let loadPenalty = 0;
  if (activeLoad > 0) {
    loadPenalty += Math.round(utilization * 14);
    reasons.push(`负载${activeLoad}/${maxConcurrency}`);
  }
  if (overloaded) {
    loadPenalty += 12;
    reasons.push('已达并发上限');
  }
  if (busy) {
    loadPenalty += 6;
    reasons.push('忙碌');
  }

  // Optional subtle preference for bot nodes in #全体大厅 triage when capability is equal
  const roleBonus = (options.preferBots && node.kind === 'bot') ? 2 : 0;
  const totalScore = Number((capabilityScore + availabilityDelta - loadPenalty + roleBonus).toFixed(4));

  return {
    id: node.id,
    name: node.name ?? node.id,
    kind: node.kind ?? 'bot',
    score: totalScore,
    capabilityScore,
    availabilityDelta,
    loadPenalty,
    activeLoad,
    maxConcurrency,
    utilization,
    overloaded,
    online,
    canWake,
    busy,
    standingP: standingInfo.p,
    reasons,
    reactAdjustment: 0,
  };
}

export function sortCandidates(candidates) {
  return [...candidates].sort((a, b) =>
    b.score - a.score
    || Number(a.overloaded) - Number(b.overloaded)
    || a.utilization - b.utilization
    || b.capabilityScore - a.capabilityScore
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * Scores all eligible nodes (deduplicated by node.id, excluding sender).
 */
export function scoreCandidates(nodes, classification, options = {}) {
  const from = options.from ?? null;
  const includeOffline = Boolean(options.includeOffline);
  const list = Array.isArray(nodes) ? nodes : [];

  const deduped = new Map();
  for (const node of list) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) continue;
    if (from && node.id === from) continue;
    if (!includeOffline && !node.online && !node.canWake) continue;

    const scored = scoreCandidate(node, classification, options);
    if (!scored) continue;
    const prev = deduped.get(scored.id);
    if (!prev || scored.score > prev.score) {
      deduped.set(scored.id, scored);
    }
  }
  return sortCandidates([...deduped.values()]);
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, value));
}

/**
 * Optional ReAct-style scoring hook with timeout, error isolation, and bounded score deltas.
 * Never throws; guarantees deterministic fallback if hook fails or times out.
 */
export async function applyReactHook(candidates, classification, message, options = {}) {
  const hook = options.reactHook;
  if (typeof hook !== 'function') {
    return {
      candidates,
      classification,
      react: { invoked: false, status: 'skipped', reason: 'no_hook', trace: [] },
    };
  }

  const trigger = options.reactTrigger ?? 'always';
  if (trigger === 'ambiguous_or_multi' && !classification.disambiguation.ambiguous && !classification.disambiguation.isMultiIntent) {
    return {
      candidates,
      classification,
      react: { invoked: false, status: 'skipped', reason: 'trigger_not_met', trace: [] },
    };
  }
  if (trigger === 'low_confidence' && classification.confidence >= (options.reactConfidenceThreshold ?? 0.65)) {
    return {
      candidates,
      classification,
      react: { invoked: false, status: 'skipped', reason: 'confidence_sufficient', trace: [] },
    };
  }

  const timeoutMs = Number.isFinite(options.reactTimeoutMs) && options.reactTimeoutMs > 0
    ? options.reactTimeoutMs
    : 1500;
  const maxAdj = Number.isFinite(options.maxReactAdjustment) && options.maxReactAdjustment >= 0
    ? options.maxReactAdjustment
    : 15;

  const contextSnapshot = {
    message,
    classification,
    candidates: candidates.map(c => ({ ...c, reasons: [...c.reasons] })),
    maxAdjustment: maxAdj,
  };

  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => hook(contextSnapshot)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`reactHook timed out after ${timeoutMs}ms`)), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);

    if (!result || typeof result !== 'object') {
      return {
        candidates,
        classification,
        react: { invoked: true, status: 'invalid_output', error: 'Hook returned non-object', trace: [] },
      };
    }

    const trace = Array.isArray(result.steps)
      ? result.steps.map(s => ({
          thought: String(s?.thought ?? ''),
          action: String(s?.action ?? ''),
          observation: String(s?.observation ?? ''),
        }))
      : (result.thought || result.action || result.observation)
        ? [{
            thought: String(result.thought ?? ''),
            action: String(result.action ?? ''),
            observation: String(result.observation ?? ''),
          }]
        : [];

    const adjustments = result.adjustments && typeof result.adjustments === 'object'
      ? result.adjustments
      : {};

    const updatedCandidates = sortCandidates(candidates.map(c => {
      const rawDelta = Number(adjustments[c.id] ?? 0);
      const delta = clamp(rawDelta, -maxAdj, maxAdj);
      if (delta === 0) return c;
      return {
        ...c,
        score: Number((c.score + delta).toFixed(4)),
        reactAdjustment: delta,
        reasons: [...c.reasons, `ReAct微调(${delta > 0 ? '+' : ''}${delta})`],
      };
    }));

    const updatedClassification = typeof result.overrideIntent === 'string' && result.overrideIntent.trim()
      ? {
          ...classification,
          primaryIntent: result.overrideIntent.trim(),
          disambiguation: {
            ...classification.disambiguation,
            resolutionReason: 'react_hook_override_intent',
          },
        }
      : classification;

    return {
      candidates: updatedCandidates,
      classification: updatedClassification,
      react: {
        invoked: true,
        status: 'applied',
        trace,
        appliedAdjustments: Object.fromEntries(
          updatedCandidates.filter(c => c.reactAdjustment !== 0).map(c => [c.id, c.reactAdjustment])
        ),
      },
    };
  } catch (err) {
    const isTimeout = /timed out/i.test(err?.message ?? '');
    return {
      candidates,
      classification,
      react: {
        invoked: true,
        status: isTimeout ? 'timeout' : 'error',
        error: err?.message ?? String(err),
        trace: [],
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
