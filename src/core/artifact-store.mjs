// #359 Rows of published artifacts (files live in <dataDir>/artifacts, see artifacts.mjs). A version is written once
// and never updated, except that deleting a card or project clears its id from the rows and leaves the files alone.
import { randomUUID } from 'node:crypto'

export const ARTIFACT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'web',
    project_id TEXT NOT NULL DEFAULT '',
    topic_id TEXT NOT NULL DEFAULT '',
    todo_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_artifacts_updated ON artifacts(updated_at DESC, id);
  CREATE TABLE IF NOT EXISTS artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    dir TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    archive_bytes INTEGER NOT NULL,
    files_json TEXT NOT NULL,
    topic_id TEXT NOT NULL DEFAULT '',
    todo_id TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (artifact_id, version)
  );
`

const mapArtifact = row => row && {
  id: row.id, title: row.title, kind: row.kind,
  projectId: row.project_id, topicId: row.topic_id, todoId: row.todo_id, agentId: row.agent_id, sessionId: row.session_id,
  createdAt: row.created_at, updatedAt: row.updated_at,
}

const mapVersion = row => row && {
  artifactId: row.artifact_id, version: row.version, title: row.title, dir: row.dir,
  fileCount: row.file_count, totalBytes: row.total_bytes, archiveBytes: row.archive_bytes,
  topicId: row.topic_id, todoId: row.todo_id, agentId: row.agent_id, sessionId: row.session_id, createdAt: row.created_at,
}

// The file list can hold 5000 paths, so only `files()` reads it.
const VERSION_FIELDS = `artifact_id, version, title, dir, file_count, total_bytes, archive_bytes,
  topic_id, todo_id, agent_id, session_id, created_at`

export function createArtifactRows(db) {
  const get = id => mapArtifact(db.prepare('SELECT * FROM artifacts WHERE id = ?').get(String(id || ''))) || null

  const versions = id => db.prepare(`SELECT ${VERSION_FIELDS} FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC`)
    .all(String(id || '')).map(mapVersion)

  const getVersion = (id, version) => mapVersion(db.prepare(
    `SELECT ${VERSION_FIELDS} FROM artifact_versions WHERE artifact_id = ? AND version = ?`,
  ).get(String(id || ''), Number(version) || 0)) || null

  /**
   * Visible artifacts, newest first, each with its versions. `scope` is the caller's document read scope
   * (knowledge-scope.mjs, null = everything): artifacts follow the same visibility rules as documents.
   */
  function list({ projectId = '', topicId = '', todoId = '', limit = 50 } = {}, scope = null) {
    const clauses = []
    const params = []
    if (scope) {
      clauses.push("document_visible(id, project_id, topic_id, todo_id, 'artifact', ?, ?, ?, ?)")
      params.push(scope.role || '', scope.projectId || '', scope.topicId || '', scope.todoId || '')
    }
    if (projectId) {
      // A topic executor publishes for its topic only. The project of that topic counts as the owner.
      clauses.push("(project_id = ? OR (project_id = '' AND topic_id IN (SELECT id FROM topics WHERE project_id = ?)))")
      params.push(String(projectId), String(projectId))
    }
    for (const [column, value] of [['topic_id', topicId], ['todo_id', todoId]]) {
      if (value) { clauses.push(`${column} = ?`); params.push(String(value)) }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const total = db.prepare(`SELECT COUNT(*) AS n FROM artifacts ${where}`).get(...params).n
    const artifacts = db.prepare(`SELECT * FROM artifacts ${where} ORDER BY updated_at DESC, id LIMIT ?`).all(...params, limit)
      .map(row => ({ ...mapArtifact(row), versions: versions(row.id) }))
    return { artifacts, total }
  }

  /** Topics that own artifacts, newest artifact first, for the filter of the workbench page. */
  const topics = projectId => db.prepare(`SELECT t.id, t.title, t.number, MAX(a.updated_at) AS at
    FROM artifacts a JOIN topics t ON t.id = a.topic_id ${projectId ? "WHERE a.project_id = ? OR (a.project_id = '' AND t.project_id = ?)" : ''} GROUP BY t.id ORDER BY at DESC`)
    .all(...(projectId ? [projectId, projectId] : [])).map(({ id, title, number }) => ({ id, title, number }))

  const files = (id, version) => JSON.parse(db.prepare(
    'SELECT files_json FROM artifact_versions WHERE artifact_id = ? AND version = ?',
  ).get(String(id || ''), Number(version) || 0)?.files_json || '[]')

  const newId = () => {
    for (;;) {
      const id = `art-${randomUUID().slice(0, 8)}`
      if (!get(id)) return id
    }
  }

  /**
   * Write one version. `place(dir)` moves the finished files to their final directory inside the transaction, so a
   * row never exists without its files. `versionFloor(id)` is the highest version number already used on disk.
   */
  function addVersion({ artifactId = '', title, kind = 'web', projectId = '', topicId = '', todoId = '', agentId = '', sessionId = '', files: list, totalBytes, archiveBytes, at, versionFloor, place }) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = artifactId ? get(artifactId) : null
      if (artifactId && !existing) throw new Error(`产物不存在: ${artifactId}`)
      const id = existing?.id || newId()
      if (existing) {
        db.prepare('UPDATE artifacts SET title = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?').run(title, at, id)
      } else {
        db.prepare(`INSERT INTO artifacts (id, title, kind, project_id, topic_id, todo_id, agent_id, session_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, title, kind, projectId, topicId, todoId, agentId, sessionId, at, at)
      }
      const last = db.prepare('SELECT MAX(version) AS n FROM artifact_versions WHERE artifact_id = ?').get(id).n || 0
      const version = Math.max(last, versionFloor(id)) + 1
      const dir = `${id}/${version}`
      db.prepare(`INSERT INTO artifact_versions (${VERSION_FIELDS}, files_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, version, title, dir, list.length, totalBytes, archiveBytes, topicId, todoId, agentId, sessionId, at, JSON.stringify(list))
      place(dir)
      db.exec('COMMIT')
      return { ...get(id), version: getVersion(id, version) }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  /** A removed project keeps its published pages: they stay listed, without an owner project. */
  const detachProject = projectId => db.prepare("UPDATE artifacts SET project_id = '' WHERE project_id = ?").run(String(projectId))

  return { get, versions, getVersion, list, topics, files, addVersion, detachProject }
}
