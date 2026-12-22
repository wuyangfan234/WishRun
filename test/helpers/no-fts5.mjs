// `node --import <this file> <script>`: node:sqlite as a build without FTS5 behaves (Node 22.13, SQLite 3.47.2).
// The module is not listed, creating an FTS5 table fails, and so does any use of one another build created, while
// the ordinary tables next to it stay readable.
import { register } from 'node:module'

const proxy = String.raw`
  import * as real from 'node:sqlite'
  export * from 'node:sqlite'
  const missing = () => Object.assign(new Error('no such module: fts5'), { code: 'ERR_SQLITE_ERROR', errcode: 1, errstr: 'SQL logic error' })
  export function DatabaseSync(...args) {
    const db = new real.DatabaseSync(...args)
    const prepare = db.prepare.bind(db)
    const exec = db.exec.bind(db)
    const virtual = () => prepare("SELECT 1 AS hit FROM sqlite_master WHERE name = 'memories_fts' AND sql LIKE 'CREATE VIRTUAL%'").get()
    const check = sql => {
      if (/\bUSING\s+fts5/i.test(sql) || (/\bmemories_fts\b/.test(sql) && virtual())) throw missing()
      return sql.includes('pragma_module_list') ? sql.replace("'fts5'", "''") : sql.replace("type = 'shadow'", "type = ''")
    }
    db.prepare = sql => prepare(check(String(sql)))
    db.exec = sql => exec(check(String(sql)))
    return db
  }
`
const url = 'data:text/javascript,' + encodeURIComponent(proxy)

register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, nextResolve) {
    return specifier === 'node:sqlite' && !context.parentURL?.startsWith('data:')
      ? { url: ${JSON.stringify(url)}, shortCircuit: true } : nextResolve(specifier, context)
  }
`))
