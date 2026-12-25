// Put a boundary around Latin words even when they touch Chinese characters.
// A query for "HA" must not match "chat", and C, C++ and C# stay distinct.
function normalize(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').toLowerCase()
    .replace(/[a-z0-9_]+(?:\.[a-z0-9_]+)*(?:\+\+|#)?/g, ' $& ')
    .replace(/\s+/gu, ' ').trim();
}

function contains(text, term) {
  const left = /^[a-z0-9_]/.test(term) ? ' ' : '';
  const right = /[a-z0-9_+#]$/.test(term) ? ' ' : '';
  return (` ${text} `).includes(left + term + right);
}

const taskWords = /\b(?:please|help|with|the|and|for|about|on|working|issue|fix|check)\b/gu;
const separators = /正在|处理|排查|修复|验证|完成|检查|问题|帮忙|需要|关于|如何|[的和与及。、,;:!?]/u;

// Keep two-character domains like 埋点 or HA when used as a complete label.
// In longer prose use whole clauses, not sliding fragments of unrelated words.
function subjects(text) {
  return text.replace(taskWords, ',').split(separators)
    .map(part => part.trim())
    .filter(part => /\p{L}/u.test(part) && (part.length >= 3 || (part === text && part.length === 2)));
}

function matchesWork(text, query, hints) {
  return hints.some(term => contains(text, term))
    || subjects(text).some(term => contains(query, term));
}

function extractEmergentExpert(node) {
  const raw = node?.sessionExpert || node?.emergentExpert || (node?.expert && typeof node.expert === 'object' ? node.expert : null);
  if (!raw || typeof raw !== 'object') return null;
  const memories = Array.isArray(raw.memories) ? raw.memories : [];
  const authoredTools = Array.isArray(raw.authoredTools) ? raw.authoredTools : [];
  const verifiedMilestones = Array.isArray(raw.verifiedMilestones) ? raw.verifiedMilestones : [];
  const isExpert = raw.isExpert === true
    || raw.expert?.isExpert === true
    || (memories.length > 0 && authoredTools.length > 0 && verifiedMilestones.length > 0);
  const toolTerms = authoredTools.flatMap(t => [
    typeof t === 'string' ? t : t?.name,
    typeof t === 'object' ? t?.description : '',
  ].filter(Boolean).map(normalize));
  const memoryTerms = memories.flatMap(m => [
    typeof m === 'string' ? m : m?.topic,
    typeof m === 'object' ? m?.summary : '',
    ...(Array.isArray(m?.tags) ? m.tags : []),
  ].filter(Boolean).map(normalize));
  return { isExpert, memoriesCount: memories.length, authoredToolsCount: authoredTools.length, milestonesCount: verifiedMilestones.length, toolTerms, memoryTerms };
}

function scoreCandidate(node, {query, querySubjects, toolQuery, required}) {
  const tools = (node.tools ?? []).map(normalize);
  if (!required.every(tool => tools.includes(tool))) return null;
  const reasons = [];
  const hints = [...querySubjects];
  let score = 0;
  function add(points, reason) {
    score += points;
    reasons.push(reason);
  }
  function matchesTags(tags, alternate) {
    const hits = tags.filter(term =>
      /\p{L}/u.test(term) && !/^\p{Script=Han}$/u.test(term)
      && (contains(query, term) || (alternate && contains(alternate, term))));
    hints.push(...hits);
    return hits.length > 0;
  }

  if (matchesTags(tools, toolQuery) || required.length) {
    add(40, required.length ? '已声明全部所需工具' : '工具匹配');
  }
  if (matchesTags((node.skills ?? []).map(normalize))) add(18, '专长匹配');
  if (matchesTags((node.topics ?? []).map(normalize))) add(8, '记忆主题匹配');
  if (matchesWork(normalize(node.work), query, hints)) add(10, '正在处理相关事项');
  if (node.accepted > 0 && node.successes?.some(subject => matchesWork(normalize(subject), query, hints))) {
    add(10 + Math.min(4, node.accepted), '有相关验收案例');
  }
  const emergent = extractEmergentExpert(node);
  if (emergent) {
    const matchedTool = matchesTags(emergent.toolTerms, toolQuery);
    const matchedMem = matchesTags(emergent.memoryTerms) || emergent.memoryTerms.some(term => matchesWork(term, query, hints));
    if (emergent.isExpert && (score > 0 || matchedTool || matchedMem)) {
      const bonus = 65 + Math.min(15, emergent.authoredToolsCount * 5) + Math.min(15, emergent.milestonesCount * 5);
      add(bonus, '会话层涌现专家(已验证记忆+自编工具+里程碑)');
    } else if (!emergent.isExpert && (matchedTool || matchedMem)) {
      add(12, '会话层积累经验匹配');
    }
  }
  if (!score) return null;
  if (node.online) add(10, '在线');
  else if (node.canWake) add(8, '可用单人私信唤醒');
  else reasons.push('离线');
  if (node.busy) add(-6, '忙碌');
  return {id: node.id, score, reasons};
}

/** This runs at the sending peer. Identity, origin and runtime give no routing privilege. */
export function rankExperts(nodes, {from, query, limit = 3, includeOffline = false, requiredTools = []}) {
  const prompt = normalize(query);
  if (!prompt || !Number.isSafeInteger(limit) || limit <= 0) return [];
  if (!Array.isArray(requiredTools)) return [];
  const required = requiredTools.map(normalize);
  if (required.includes('')) return [];
  // The natural phrasing “X 上的视频” can match a declared “X 视频” tool.
  // Explicit requirements above always use the full normalized label.
  const toolQuery = prompt.replace(/([a-z0-9]) (?:平台上|平台|上)?的(?=\p{Script=Han})/gu, '$1 ');
  const request = {query: prompt, querySubjects: subjects(prompt), toolQuery, required};
  const hits = new Map();
  for (const node of nodes) {
    if (!node.id || node.id === from || (!node.online && !node.canWake && !includeOffline)) continue;
    const match = scoreCandidate(node, request);
    if (match && match.score > (hits.get(node.id)?.score ?? 0)) hits.set(node.id, match);
  }
  return [...hits.values()]
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    .slice(0, limit);
}
