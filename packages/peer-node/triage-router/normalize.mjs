// Text normalization and tokenization aligned with PeerNode's boundary rules:
// Latin/numeric tokens get word boundaries even when adjacent to CJK characters,
// preserving C / C++ / C# / Node.js / HA / A2A as distinct tokens.

const TASK_STOPWORDS = /\b(?:please|help|with|the|and|for|about|on|working|issue|fix|check|need|can|someone|anyone|could|would|this|that)\b/gu;
const CLAUSE_SEPARATORS = /正在|处理|排查|修复|验证|完成|检查|问题|帮忙|需要|关于|如何|请问|麻烦|帮我|一下|还有|以及|并且|同时|然后|另外|[的和与及。、,;:!?！？；，\n\r]/u;

export function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[a-z0-9_]+(?:\.[a-z0-9_]+)*(?:\+\+|#)?/g, ' $& ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function containsTerm(normalizedText, normalizedTerm) {
  if (!normalizedText || !normalizedTerm) return false;
  const left = /^[a-z0-9_]/.test(normalizedTerm) ? ' ' : '';
  const right = /[a-z0-9_+#]$/.test(normalizedTerm) ? ' ' : '';
  return ` ${normalizedText} `.includes(left + normalizedTerm + right);
}

export function buildToolQuery(normalizedText) {
  if (!normalizedText) return '';
  return normalizedText.replace(/([a-z0-9]) (?:平台上|平台|上)?的(?=\p{Script=Han})/gu, '$1 ');
}

export function extractSubjects(normalizedText) {
  if (!normalizedText) return [];
  return normalizedText
    .replace(TASK_STOPWORDS, ',')
    .split(CLAUSE_SEPARATORS)
    .map(part => part.trim())
    .filter(part => /\p{L}/u.test(part) && (part.length >= 3 || (part === normalizedText && part.length === 2)));
}

export function extractClauses(rawText) {
  if (typeof rawText !== 'string') return [];
  return rawText
    .normalize('NFKC')
    .split(/[。！？!?\n\r;；]+|(?:同时|并且|另外|还有|顺便|然后|再帮我|再帮忙|\band also\b|\balso\b|\bthen\b)/iu)
    .map(s => s.trim())
    .filter(Boolean);
}
