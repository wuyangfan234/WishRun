import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../../src/core/db.mjs'
import { topicWorkspace } from '../../src/core/project-setup.mjs'

export const tail = '航标校准点 Lighthouse_42'
export const artifactName = '海图采样记录.txt'
export const titleOf = i => ['航线复核', '水文观测', '浮标布设', '潮位预报', '海图校对'][i % 5] + ' · ' + String(i).padStart(4, '0')

export function seedDocuments(root, count) {
  const db = openCoreDb({ dataDir: join(root, 'data') })
  try {
    db.updateSettings({ onboardingCompleted: true })
    const projectId = db.createProject({ id: 'atlas', name: '海图工坊', autoDispatch: false }).id
    const topicId = db.createTopic({ id: 'tp-atlas', projectId, title: '近岸观测计划', autopilot: false }).id
    const dir = topicWorkspace(join(root, 'ws'), topicId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, artifactName), '观测记录 42')
    const update = db.db.prepare('UPDATE documents SET created_at = ?, updated_at = ? WHERE id = ?')
    const line = '观测组按潮位复核近岸航线，记录浮标位置和能见度。沿岸风向转为东北，第二轮采样与前一日的航迹吻合。'
    db.withTransaction('seed', () => {
      for (let i = 1; i <= count; i++) {
        const title = titleOf(i)
        const id = 'doc-atlas-' + i
        const content = '# ' + title + '\n\n第 ' + i + ' 号观测记录。' + line + '\n\n## 复核结果\n\n'
          + (line + '\n\n').repeat(i <= 3 ? 4000 : 30).slice(0, i <= 3 ? 199000 : 1400)
          + (i === 2 || i === 8 ? tail : '')
        db.saveDocument({ id, title, projectId, topicId, kind: i === 7 ? 'artifact' : 'report', content })
        const time = Date.UTC(2026, 11, 1) + i * 60000
        update.run(time, time, id)
      }
      for (let i = 1; i <= 24; i++) {
        db.saveMemory({ id: 'mem-atlas-' + i, scope: 'project', scopeId: projectId,
          title: '观测规范 ' + i, content: '采样记录 ' + i, status: 'approved', archived: i === 24 })
      }
    })
  } finally {
    db.close()
  }
}

export function distribution(samples) {
  const round = v => Number(v.toFixed(3))
  return { p95: round(samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]), samples: samples.map(round) }
}
