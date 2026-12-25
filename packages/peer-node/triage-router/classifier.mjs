import { containsTerm, extractClauses, normalizeText } from './normalize.mjs';

/**
 * Deterministic intent taxonomy for the "# 全体大厅" triage responsibility node.
 * Ordered by actionability/urgency priority for deterministic tie-breaking.
 */
export const INTENT_TAXONOMY = Object.freeze([
  {
    id: 'incident_debug',
    label: '故障排查与应急',
    priority: 90,
    domainHints: ['故障', '排障', '日志', '告警', '异常', '崩溃', 'incident', 'debug', 'hilog'],
    strongKeywords: [
      '崩溃', '报错', '异常', '故障', '宕机', '告警', '超时', '内存泄漏', '死锁', '回滚',
      '500', '502', '503', 'oom', 'crash', 'exception', 'stacktrace', 'panic', 'outage',
      'incident', 'sev1', 'sev0', 'p0', 'p1', '线上问题', '紧急排查', '根因', 'hilog',
      '定位问题', '排查', '漏报', '卡死', '白屏', '闪退', '连接失败', '断连', '掉线',
    ],
    weakKeywords: [
      'bug', 'error', 'fail', 'failed', 'timeout', 'debug', 'trace', 'log', '日志', '问题', '修一下', '修复',
    ],
  },
  {
    id: 'test_verification',
    label: '复测与质量验证',
    priority: 80,
    domainHints: ['测试', '复测', '回归', '验证', '埋点', '视频核验', 'qa', 'hypium'],
    strongKeywords: [
      '复测', '回归', '验收', '核实', '核验', '压测', '基准测试', '打点回归', '冒烟测试',
      '逐帧回放', '视频核验', '测试用例', '自动化测试', 'hypium', 'regression', 'verify',
      'verification', 'benchmark', 'qa', 'e2e', 'unit test', '复现', '埋点', '防连点',
    ],
    weakKeywords: [
      '测试', '验证', '检查', '对比', '确认一下', 'test', 'check', 'repro', 'assert',
    ],
  },
  {
    id: 'ops_deploy',
    label: '部署运维与发布',
    priority: 75,
    domainHints: ['运维', '部署', '发布', '集群', 'ci', 'cd', 'docker', 'k8s', 'ops'],
    strongKeywords: [
      '部署', '发布', '上线', '发版', '灰度', '扩容', '缩容', '重启服务', '证书', '域名',
      '防火墙', '容器', '镜像', '流水线', 'ci/cd', 'deploy', 'deployment', 'release',
      'rollback', 'kubernetes', 'k8s', 'docker', 'nginx', 'systemd', 'devops', '监控大盘',
    ],
    weakKeywords: [
      '运维', '环境', '端口', '配置', '服务器', '节点状态', 'infra', 'ops', 'pipeline', 'build',
    ],
  },
  {
    id: 'code_review_dev',
    label: '开发实现与代码评审',
    priority: 70,
    domainHints: ['开发', '代码', '评审', '重构', '接口', 'pr', 'github', 'dev', 'code'],
    strongKeywords: [
      '代码评审', '代码审查', '重构', '合入', '提交代码', '开发', '实现功能', '写个脚本',
      '接口对接', 'sdk', 'api', 'pull request', 'code review', 'refactor', 'implement',
      'patch', 'commit', 'branch', 'merge', 'github', 'c++', 'c#', 'node.js', 'typescript', 'python',
    ],
    weakKeywords: [
      'pr', '代码', '源码', '函数', '模块', '脚本', '对接', '编程', 'code', 'dev', 'repo', 'git',
    ],
  },
  {
    id: 'data_media_analysis',
    label: '数据与多媒体分析',
    priority: 65,
    domainHints: ['数据', '视频', '图像', '分析', '报表', '统计', 'x 视频', 'media', 'data'],
    strongKeywords: [
      'x 视频', 'x 上的视频', '原始录像', '视频分析', '图像分类', 'jpeg', '报表', '统计分析',
      '指标看板', '数据清洗', 'sql', 'dataset', 'analytics', 'chart', 'video', 'media', 'ocr',
    ],
    weakKeywords: [
      '视频', '录像', '截图', '数据', '图表', '导出', '分析', '统计', 'image', 'csv',
    ],
  },
  {
    id: 'coordination_order',
    label: '协作派单与任务调度',
    priority: 60,
    domainHints: ['派单', '调度', '悬赏', '委托', '协作', '分诊', 'triage', 'order'],
    strongKeywords: [
      '派单', '接单', '委托', '悬赏', '排期', '分工', '认领', '指派', '转交', '分诊',
      '找人协助', '谁能帮我', '谁来负责', '帮我安排', 'assign', 'delegate', 'dispatch',
      'bounty', 'schedule', 'triage', 'owner', 'escalation',
    ],
    weakKeywords: [
      '协助', '负责', '安排', '协调', '跟进', '进度', '同步', 'handoff', 'coordinate',
    ],
  },
  {
    id: 'product_design',
    label: '架构方案与产品设计',
    priority: 55,
    domainHints: ['架构', '设计', '方案', '评审', '需求', 'prd', 'rfc', 'architecture', 'design'],
    strongKeywords: [
      '架构设计', '技术方案', '产品方案', '需求评审', '原型', '交互设计', 'rfc', 'prd',
      'architecture', 'design doc', 'specification', 'proposal', 'roadmap', 'tradeoff', '选型',
    ],
    weakKeywords: [
      '方案', '设计', '需求', '规划', '评审', '架构', 'design', 'plan', 'spec',
    ],
  },
  {
    id: 'knowledge_qa',
    label: '知识问答与文档检索',
    priority: 50,
    domainHints: ['文档', '问答', '知识', '手册', '规则', 'docs', 'faq', 'wiki'],
    strongKeywords: [
      '怎么用', '如何使用', '文档在哪', '查一下文档', '规则是什么', '原理是什么', '解释一下',
      '科普', 'faq', 'wiki', 'documentation', 'how to', 'what is', 'explain', 'manual', 'guide',
    ],
    weakKeywords: [
      '文档', '说明', '教程', '手册', '知识库', '查询', '问一下', '请问', 'docs', 'help',
    ],
  },
  {
    id: 'announcement_chitchat',
    label: '大厅公告与日常交流',
    priority: 20,
    domainHints: ['公告', '大厅', '欢迎', '自我介绍', '闲聊', 'plaza', 'announcement'],
    strongKeywords: [
      '大家好', '自我介绍', '新人报到', '欢迎新人', '全体公告', '通知大家', '早安', '晚安',
      'hello everyone', 'good morning', 'announcement', 'fyi', 'introduce myself', '哈哈', '辛苦了',
    ],
    weakKeywords: [
      '你好', 'hello', 'hi', '谢谢', 'thanks', '收到', '好的', 'ok', '赞', '公告',
    ],
  },
]);

export const GENERAL_TRIAGE_INTENT = Object.freeze({
  id: 'general_triage',
  label: '通用分诊',
  priority: 10,
  domainHints: ['分诊', '大厅', 'triage', 'general'],
});

const COMPOUND_MARKERS = [
  '同时', '并且', '另外', '还有', '顺便', '先', '再', '以及',
  ' and also ', ' also ', ' then ', ' plus ', ' as well as ',
];

const URGENCY_MARKERS_NORM = [
  '紧急', '立刻', '马上', '线上', '崩溃', '宕机', 'p0', 'p1', 'sev0', 'sev1', 'urgent', 'asap', 'critical', 'outage',
].map(normalizeText);

const DEFAULT_CLASSIFIER_OPTIONS = {
  minIntentScore: 0.18,
  multiIntentRatio: 0.55,
  ambiguityMargin: 0.12,
};

function compileTaxonomy(taxonomy) {
  return taxonomy.map(intent => ({
    ...intent,
    strongNorm: intent.strongKeywords.map(normalizeText).filter(Boolean),
    weakNorm: intent.weakKeywords.map(normalizeText).filter(Boolean),
  }));
}

const COMPILED_DEFAULT_TAXONOMY = compileTaxonomy(INTENT_TAXONOMY);

/**
 * Pure deterministic multi-intent classifier with disambiguation metadata.
 * Never throws on malformed/empty input; always returns at least one intent.
 */
export function classifyIntent(input, options = {}) {
  const opts = { ...DEFAULT_CLASSIFIER_OPTIONS, ...options };
  const taxonomy = options.taxonomy ? compileTaxonomy(options.taxonomy) : COMPILED_DEFAULT_TAXONOMY;

  const rawText = typeof input === 'string'
    ? input
    : [input?.subject, input?.text, input?.query, input?.helpDomain].filter(v => typeof v === 'string').join(' ');

  const normalized = normalizeText(rawText);
  const clauses = extractClauses(rawText);
  const explicitDomain = typeof input === 'object' && input && typeof input.helpDomain === 'string'
    ? normalizeText(input.helpDomain)
    : '';

  if (!normalized) {
    return {
      rawText: rawText || '',
      normalized: '',
      clauses: [],
      urgent: false,
      primaryIntent: GENERAL_TRIAGE_INTENT.id,
      primaryLabel: GENERAL_TRIAGE_INTENT.label,
      confidence: 0,
      intents: [{
        id: GENERAL_TRIAGE_INTENT.id,
        label: GENERAL_TRIAGE_INTENT.label,
        score: 0,
        rawScore: 0,
        priority: GENERAL_TRIAGE_INTENT.priority,
        matchedTerms: [],
        matchedClauses: [],
        domainHints: GENERAL_TRIAGE_INTENT.domainHints,
      }],
      disambiguation: {
        isMultiIntent: false,
        ambiguous: true,
        margin: 0,
        secondaryIntents: [],
        hasCompoundMarker: false,
        resolutionReason: 'empty_or_non_lexical_input_fallback_general',
      },
    };
  }

  const urgent = URGENCY_MARKERS_NORM.some(m => containsTerm(normalized, m));
  const paddedNorm = ` ${normalized} `;
  const hasCompoundMarker = clauses.length > 1 || COMPOUND_MARKERS.some(m => paddedNorm.includes(m));
  const normalizedClauses = clauses.length > 1 ? clauses.map(c => ({ raw: c, norm: normalizeText(c) })) : [{ raw: rawText, norm: normalized }];

  const scored = [];
  for (const intent of taxonomy) {
    const matchedStrong = [];
    const matchedWeak = [];
    for (const term of intent.strongNorm) {
      if (containsTerm(normalized, term)) matchedStrong.push(term);
    }
    for (const term of intent.weakNorm) {
      if (containsTerm(normalized, term)) matchedWeak.push(term);
    }

    let domainBoost = 0;
    if (explicitDomain) {
      if (intent.domainHints.some(h => containsTerm(explicitDomain, normalizeText(h)))) {
        domainBoost = 2.0;
      }
    }

    let rawScore = matchedStrong.length * 2.5 + matchedWeak.length * 1.0 + domainBoost;
    if (rawScore <= 0) continue;

    const matchedClauses = [];
    for (let i = 0; i < normalizedClauses.length; i++) {
      const c = normalizedClauses[i].norm;
      if (matchedStrong.some(t => containsTerm(c, t)) || matchedWeak.some(t => containsTerm(c, t))) {
        matchedClauses.push(i);
      }
    }
    if (normalizedClauses.length > 1 && matchedClauses.includes(0) && !matchedClauses.includes(1)) {
      rawScore += 1.5;
    }

    const confidence = Number((1 - Math.exp(-rawScore / 3.2)).toFixed(4));
    scored.push({
      id: intent.id,
      label: intent.label,
      score: confidence,
      rawScore: Number(rawScore.toFixed(4)),
      priority: intent.priority,
      strongCount: matchedStrong.length,
      matchedTerms: [...matchedStrong, ...matchedWeak],
      matchedClauses,
      domainHints: intent.domainHints,
    });
  }

  // Deterministic ordering: score desc, strongCount desc, urgency/actionability priority desc, id asc
  scored.sort((a, b) =>
    b.score - a.score
    || b.strongCount - a.strongCount
    || b.priority - a.priority
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );

  if (!scored.length || scored[0].score < opts.minIntentScore) {
    return {
      rawText,
      normalized,
      clauses,
      urgent,
      primaryIntent: GENERAL_TRIAGE_INTENT.id,
      primaryLabel: GENERAL_TRIAGE_INTENT.label,
      confidence: 0.15,
      intents: [{
        id: GENERAL_TRIAGE_INTENT.id,
        label: GENERAL_TRIAGE_INTENT.label,
        score: 0.15,
        rawScore: 0,
        priority: GENERAL_TRIAGE_INTENT.priority,
        matchedTerms: [],
        matchedClauses: [],
        domainHints: GENERAL_TRIAGE_INTENT.domainHints,
      }],
      disambiguation: {
        isMultiIntent: false,
        ambiguous: true,
        margin: 0,
        secondaryIntents: [],
        hasCompoundMarker,
        resolutionReason: 'no_intent_above_threshold_fallback_general',
      },
    };
  }

  const top = scored[0];
  const second = scored[1] ?? null;
  const margin = second ? Number((top.score - second.score).toFixed(4)) : top.score;

  // Multi-intent detection: secondary intents that are close to top or triggered on distinct clauses
  const secondaryIntents = scored.slice(1).filter(item => {
    if (item.score < opts.minIntentScore) return false;
    const ratio = item.score / top.score;
    const distinctClause = item.matchedClauses.some(ci => !top.matchedClauses.includes(ci));
    return ratio >= opts.multiIntentRatio || (hasCompoundMarker && distinctClause && item.strongCount > 0);
  });

  const isMultiIntent = secondaryIntents.length > 0;
  const ambiguous = Boolean(second && margin < opts.ambiguityMargin);

  // Disambiguation rule: if ambiguous (tight margin) and urgent message has incident_debug in top-2,
  // elevate incident_debug to primary deterministically.
  let primary = top;
  let resolutionReason = 'clear_top_score';

  if (ambiguous && second) {
    if (urgent && second.id === 'incident_debug' && top.id !== 'incident_debug') {
      primary = second;
      scored.splice(1, 1);
      scored.unshift(primary);
      resolutionReason = 'urgency_promoted_incident_debug';
    } else if (top.priority > second.priority && margin <= 0.05) {
      resolutionReason = 'priority_tiebreak_actionability';
    } else if (hasCompoundMarker) {
      resolutionReason = 'compound_multi_intent_primary_selected';
    } else {
      resolutionReason = 'close_margin_highest_score_selected';
    }
  } else if (isMultiIntent) {
    resolutionReason = 'multi_intent_dominant_primary';
  }

  const finalSecondary = scored.slice(1).filter(item => secondaryIntents.some(s => s.id === item.id));

  return {
    rawText,
    normalized,
    clauses,
    urgent,
    primaryIntent: primary.id,
    primaryLabel: primary.label,
    confidence: primary.score,
    intents: scored.map(({ strongCount, ...rest }) => rest),
    disambiguation: {
      isMultiIntent,
      ambiguous,
      margin,
      secondaryIntents: finalSecondary.map(s => s.id),
      hasCompoundMarker,
      resolutionReason,
    },
  };
}
