export const grades = ['见习', '独立', '专家', '导师']
const capacity = [1, 2, 3, 3]

export function standing(person, domain) {
  const recent = person.record[domain] || []
  const wins = recent.filter(task => task.pass)
  const sources = new Set(wins.map(task => task.source)).size
  const p = (wins.length + 2) / (recent.length + 4)
  let grade = 0
  if (wins.length >= 2 && sources >= 2 && p >= .6) grade = 1
  if (wins.length >= 4 && sources >= 3 && p >= .7) grade = person.trained[domain] ? 3 : 2
  const se = person.sessionExpert || person.emergentExpert || null
  let emergentBlocked = false
  if (se && grade >= 2) {
    const hasEmergent = se.isExpert === true
      || se.expert?.isExpert === true
      || ((se.memories?.length ?? 0) >= 1 && (se.authoredTools?.length ?? 0) >= 1 && (se.verifiedMilestones?.length ?? 0) >= 1)
    if (!hasEmergent) {
      grade = 1
      emergentBlocked = true
    }
  }
  return { wins: wins.length, failed: recent.length - wins.length, sources, p, grade, capacity: capacity[grade], ...(emergentBlocked ? { emergentBlocked: true } : {}) }
}
