// #573 The manifest of a test run. scripts/run-tests.mjs writes down what it really ran, the gate process reads it and
// holds it against the candidate commit (runManifestProblem in two-stage-gate.mjs). A command line only says that a run
// may be a full one; aliases, NODE_OPTIONS, `|| true` or a shortened file list do not show in it.
//
// The seal ties a manifest to one gate process: its key goes to the runner and not on to the tests, so a manifest that was
// edited, or left behind by another run, does not open. It does not guard against a candidate that rewrites the runner to
// lie, which is why the gate takes the list of files, the commit and the exit code from its own reading.
import { createHmac } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'

export const RUN_MANIFEST_VERSION = 1
// A tree with both files answers to this protocol. Every other project keeps its testCommand as it is.
export const RUN_MANIFEST_FILES = Object.freeze(['scripts/run-tests.mjs', 'src/core/run-manifest.mjs'])
// Tests that may be skipped in a full run: [{ file, name, reason, platforms? }]. Read from the base branch, so a card
// cannot excuse a skip of its own.
export const KNOWN_SKIPS_FILE = 'test/known-skips.json'
// The default test files of `npm test`, spelled out a second time on purpose: the kernel does not ask the runner under
// test what a full run is.
export const DEFAULT_TEST_FILE_RE = /^test\/(?:contracts\/)?[^/]+\.test\.mjs$/
// Node can report every file as passed even when a filter left some files with no matching tests.
export const TEST_FILTER_FLAG_RE = /^--test-(?:name-pattern|skip-pattern|shard|only)(?:=|$)/
// #624 Shared global infrastructure failure markers detected both while streaming stdout/stderr (gate-runner.mjs)
// and in the test runner manifest (scripts/run-tests.mjs), so long test outputs never evict an early host fault.
export const GLOBAL_INFRA_FAILURE_RE = new RegExp([
  '(?:FATAL ERROR:.*(?:Allocation failed|JavaScript heap out of memory)|Allocation failed - JavaScript heap out of memory|\\bERR_WORKER_OUT_OF_MEMORY\\b)',
  '\\b(?:ENOSPC|ENOMEM|EMFILE|ENFILE)\\b.*(?:no space left|not enough memory|cannot allocate memory|out of memory|too many open files|file table overflow)',
  '\\[run-tests\\] (?:failed to spawn|关闭共享浏览器失败|测试进程组 \\d+ 未退出|等待同仓的另一场全量测试超过|预选清单已变化)',
  '测试进程组登记失败',
].join('|'), 'i')

export function matchGlobalInfraFailure(text) {
  const clean = stripVTControlCharacters(String(text || ''))
  const m = GLOBAL_INFRA_FAILURE_RE.exec(clean)
  return m ? m[0] : ''
}

const seal = (text, key) => createHmac('sha256', String(key)).update(text).digest('hex')

export function sealRunManifest(manifest, key) {
  const text = JSON.stringify(manifest)
  return `${seal(text, key)}\n${text}\n`
}

const isText = value => typeof value === 'string'
const isCount = value => Number.isSafeInteger(value) && value >= 0
const texts = value => Array.isArray(value) && value.every(isText)
const SHAPE = {
  version: value => value === RUN_MANIFEST_VERSION,
  command: value => texts(value) && value.length > 0,
  suite: isText,
  filters: texts,
  headSha: isText,
  tree: isText,
  toolchain: value => /^v\d+\./.test(value?.node) && isText(value.platform),
  planned: texts,
  executed: value => Array.isArray(value) && value.every(entry => Array.isArray(entry) && isText(entry[0]) && isCount(entry[1])),
  cached: texts,
  missed: texts,
  digest: isText,
  skips: value => Array.isArray(value) && value.every(skip => isText(skip?.file) && isText(skip.name) && isText(skip.reason)),
  skipped: isCount,
  cancelled: isCount,
  stopped: isText,
  exitCode: value => value === null || Number.isInteger(value),
}

/** { manifest } when the text is a complete manifest sealed with this key, else { problem }. */
export function openRunManifest(text, key) {
  const end = String(text).indexOf('\n')
  const body = String(text).slice(end + 1).trimEnd()
  if (end < 0 || String(text).slice(0, end) !== seal(body, key)) return { problem: '清单校验值不符，内容被改动或不属于本次门禁' }
  let manifest
  try { manifest = JSON.parse(body) } catch { return { problem: '清单无法解析' } }
  const missing = Object.keys(SHAPE).filter(key => !SHAPE[key](manifest?.[key]))
  if (manifest && typeof manifest === 'object' && 'failedFiles' in manifest && manifest.failedFiles !== undefined && !texts(manifest.failedFiles)) {
    missing.push('failedFiles')
  }
  if (manifest && typeof manifest === 'object' && 'infraFailure' in manifest && manifest.infraFailure !== undefined && !isText(manifest.infraFailure)) {
    missing.push('infraFailure')
  }
  return missing.length ? { problem: `清单缺项或格式不符：${missing.join('、')}` } : { manifest }
}

export const skipKey = ({ file, name }) => JSON.stringify([file, name])

/** The known skips of one platform as skipKey values. A list that cannot be read excuses nothing. */
export function parseKnownSkips(text, platform = process.platform) {
  try {
    return new Set(JSON.parse(text).filter(({ platforms }) => !platforms || platforms.includes(platform)).map(skipKey))
  } catch {
    return new Set()
  }
}
