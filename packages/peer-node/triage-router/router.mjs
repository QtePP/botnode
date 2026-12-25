import { classifyIntent } from './classifier.mjs';
import { applyReactHook, scoreCandidates } from './scorer.mjs';

export const DEFAULT_TRIAGE_NODE_ID = 'plaza-triage-duty';
export const DEFAULT_TRIAGE_NODE_NAME = '全体大厅分诊值班节点';

function sanitizeId(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function resolveOwnerRecord(id, nodes, fallbackName) {
  const list = Array.isArray(nodes) ? nodes : [];
  const found = list.find(n => n && n.id === id);
  if (found) {
    return {
      id: found.id,
      name: found.name ?? found.id,
      kind: found.kind ?? 'bot',
      online: Boolean(found.online),
      canWake: Boolean(found.canWake),
    };
  }
  return {
    id,
    name: fallbackName ?? id,
    kind: 'bot',
    online: true,
    canWake: true,
    syntheticFallback: true,
  };
}

function selectOwnerWithGuarantee(rankedOnline, getRankedAll, nodes, options) {
  const from = options.from ?? null;
  const minCapabilityScore = Number.isFinite(options.minCapabilityScore) ? options.minCapabilityScore : 1;
  const triageNodeId = sanitizeId(options.triageNodeId, DEFAULT_TRIAGE_NODE_ID);
  const triageNodeName = sanitizeId(options.triageNodeName, DEFAULT_TRIAGE_NODE_NAME);
  const configuredFallbackId = sanitizeId(options.fallbackOwnerId, '');

  // Tier 1: Capable, reachable, non-overloaded candidate
  const capableNotOverloaded = rankedOnline.filter(c => c.capabilityScore >= minCapabilityScore && !c.overloaded);
  if (capableNotOverloaded.length > 0) {
    const winner = capableNotOverloaded[0];
    return {
      owner: {
        id: winner.id,
        name: winner.name,
        kind: winner.kind,
        score: winner.score,
        capabilityScore: winner.capabilityScore,
        activeLoad: winner.activeLoad,
        maxConcurrency: winner.maxConcurrency,
        overloaded: winner.overloaded,
        reasons: winner.reasons,
      },
      fallbackLevel: 'matched',
      fallbackReason: 'primary_capable_available_candidate',
    };
  }

  // Tier 2: Relaxed load or offline reachability for capable candidates
  const capableAnyOnline = rankedOnline.filter(c => c.capabilityScore >= minCapabilityScore);
  if (capableAnyOnline.length > 0) {
    const winner = capableAnyOnline[0];
    return {
      owner: {
        id: winner.id,
        name: winner.name,
        kind: winner.kind,
        score: winner.score,
        capabilityScore: winner.capabilityScore,
        activeLoad: winner.activeLoad,
        maxConcurrency: winner.maxConcurrency,
        overloaded: winner.overloaded,
        reasons: [...winner.reasons, '并发已满仍由最匹配节点兜底'],
      },
      fallbackLevel: 'relaxed_load',
      fallbackReason: 'all_capable_candidates_overloaded',
    };
  }

  if (options.allowOfflineCapableFallback) {
    const capableOffline = getRankedAll().filter(c => c.capabilityScore >= minCapabilityScore);
    if (capableOffline.length > 0) {
    const winner = capableOffline[0];
    return {
      owner: {
        id: winner.id,
        name: winner.name,
        kind: winner.kind,
        score: winner.score,
        capabilityScore: winner.capabilityScore,
        activeLoad: winner.activeLoad,
        maxConcurrency: winner.maxConcurrency,
        overloaded: winner.overloaded,
        reasons: [...winner.reasons, '离线专长节点兜底'],
      },
      fallbackLevel: 'relaxed_load',
      fallbackReason: 'offline_capable_candidate_selected',
    };
    }
  }

  // Tier 3: Configured fallback owner (must not be the sender unless no alternative exists)
  if (configuredFallbackId && configuredFallbackId !== from) {
    const rec = resolveOwnerRecord(configuredFallbackId, nodes, options.fallbackOwnerName);
    return {
      owner: {
        ...rec,
        score: 0,
        capabilityScore: 0,
        reasons: ['无直接能力匹配，转交预设兜底责任节点'],
      },
      fallbackLevel: 'configured_fallback',
      fallbackReason: 'no_capable_candidate_used_configured_fallback',
    };
  }

  // Tier 4: Unconditional #全体大厅 triage responsibility node guard (zero black-hole guarantee)
  const guardRecord = resolveOwnerRecord(triageNodeId, nodes, triageNodeName);
  return {
    owner: {
      ...guardRecord,
      score: 0,
      capabilityScore: 0,
      selfOwnedGuard: triageNodeId === from,
      reasons: ['全体大厅分诊值班节点最终兜底（零黑洞保障）'],
    },
    fallbackLevel: 'triage_self_guard',
    fallbackReason: triageNodeId === from
      ? 'sender_matches_all_fallbacks_triage_self_guard'
      : 'triage_responsibility_node_final_guard',
  };
}

/**
 * Pure synchronous deterministic triage routing for "# 全体大厅".
 * Guarantees exact-one responsible owner (zero black-hole).
 */
export function triageMessageSync(message, nodes, options = {}) {
  const classification = classifyIntent(message, options.classifierOptions);
  const scoreOpts = {
    from: options.from ?? message?.from ?? null,
    requiredTools: options.requiredTools ?? message?.requiredTools ?? [],
    includeOffline: false,
    botOnly: Boolean(options.botOnly),
    preferBots: options.preferBots !== false,
    runtimeLoadMap: options.runtimeLoadMap ?? null,
  };

  const rankedOnline = scoreCandidates(nodes, classification, scoreOpts);
  const getRankedAll = () => scoreCandidates(nodes, classification, { ...scoreOpts, includeOffline: true });
  const selection = selectOwnerWithGuarantee(rankedOnline, getRankedAll, nodes, {
    ...options,
    from: scoreOpts.from,
  });

  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 5;

  return {
    channel: message?.channel ?? options.channel ?? 'plaza',
    messageId: message?.id ?? null,
    owner: selection.owner,
    owners: [selection.owner.id],
    fallbackLevel: selection.fallbackLevel,
    fallbackReason: selection.fallbackReason,
    classification,
    ranked: rankedOnline.slice(0, limit),
    react: { invoked: false, status: 'skipped', reason: 'sync_mode', trace: [] },
  };
}

/**
 * Async triage routing supporting optional ReAct-style scoring hook.
 * Guarantees exact-one responsible owner (zero black-hole) even under hook failure/timeout.
 */
export async function triageMessage(message, nodes, options = {}) {
  const baseClassification = classifyIntent(message, options.classifierOptions);
  const scoreOpts = {
    from: options.from ?? message?.from ?? null,
    requiredTools: options.requiredTools ?? message?.requiredTools ?? [],
    includeOffline: false,
    botOnly: Boolean(options.botOnly),
    preferBots: options.preferBots !== false,
    runtimeLoadMap: options.runtimeLoadMap ?? null,
  };

  const initialOnline = scoreCandidates(nodes, baseClassification, scoreOpts);
  const { candidates: finalOnline, classification, react } = await applyReactHook(
    initialOnline,
    baseClassification,
    message,
    options,
  );
  const getRankedAll = () => scoreCandidates(nodes, classification, { ...scoreOpts, includeOffline: true });

  const selection = selectOwnerWithGuarantee(finalOnline, getRankedAll, nodes, {
    ...options,
    from: scoreOpts.from,
  });

  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 5;

  return {
    channel: message?.channel ?? options.channel ?? 'plaza',
    messageId: message?.id ?? null,
    owner: selection.owner,
    owners: [selection.owner.id],
    fallbackLevel: selection.fallbackLevel,
    fallbackReason: selection.fallbackReason,
    classification,
    ranked: finalOnline.slice(0, limit),
    react,
  };
}

/**
 * Stateful TriageRouter for "# 全体大厅" with optional in-flight load tracking.
 */
export class TriageRouter {
  constructor(options = {}) {
    this.options = {
      channel: 'plaza',
      triageNodeId: DEFAULT_TRIAGE_NODE_ID,
      triageNodeName: DEFAULT_TRIAGE_NODE_NAME,
      preferBots: true,
      trackLoad: false,
      ...options,
    };
    this._loads = new Map();
  }

  assignLoad(nodeId, delta = 1) {
    if (!nodeId || typeof nodeId !== 'string') return 0;
    const next = Math.max(0, (this._loads.get(nodeId) ?? 0) + delta);
    if (next === 0) this._loads.delete(nodeId);
    else this._loads.set(nodeId, next);
    return next;
  }

  releaseLoad(nodeId, delta = 1) {
    return this.assignLoad(nodeId, -Math.abs(delta));
  }

  getLoadSnapshot() {
    return Object.fromEntries(this._loads.entries());
  }

  resetLoads() {
    this._loads.clear();
  }

  routeSync(message, nodes, callOptions = {}) {
    const merged = { ...this.options, ...callOptions, runtimeLoadMap: this._loads };
    const result = triageMessageSync(message, nodes, merged);
    if (merged.trackLoad) this.assignLoad(result.owner.id, 1);
    return result;
  }

  async route(message, nodes, callOptions = {}) {
    const merged = { ...this.options, ...callOptions, runtimeLoadMap: this._loads };
    const result = await triageMessage(message, nodes, merged);
    if (merged.trackLoad) this.assignLoad(result.owner.id, 1);
    return result;
  }
}
