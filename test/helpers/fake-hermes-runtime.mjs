// #131 A POSIX stand-in for an installed Hermes. `--print-runtime-command` names a real python3 whose
// hermes_cli.models keeps the Hermes v1.0.4 disk-cache rules (_cache_entry_valid, _disk_serve_tier and
// their windows) verbatim and derives each provider's credential identity from the selected profile's
// .env, so the product helper src/harness/hermes-cache-rows.py runs unmodified against it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { findExecutable } from '../../src/harness/cli-process.mjs'

// null where the fake cannot run (Windows, or no python3 on PATH).
export const PYTHON3 = process.platform === 'win32' ? null : findExecutable('python3', process.env, process.platform)
export const NO_PYTHON = PYTHON3 ? false : 'needs a POSIX shell and python3'

const MODELS_PY = `"""Test stand-in for hermes_cli.models: Hermes v1.0.4 disk-cache rules, local identities."""
import hashlib
import os
from pathlib import Path

_PROVIDER_MODELS_CACHE_TTL = 3600
_PROVIDER_MODELS_STALE_SERVE_MAX = 7 * 24 * 3600
_PROVIDER_MODELS_FALLBACK_TTL = 60
_OLLAMA_LOCAL_MODELS_CACHE_TTL = 300


def _normalized_cache_slug(provider):
    return str(provider or "").strip().lower()


def _credential_fingerprint(provider):
    # Like Hermes, the identity follows the profile's credentials (here: its whole .env).
    try:
        env = (Path(os.environ["HERMES_HOME"]) / ".env").read_text()
    except FileNotFoundError:
        env = ""
    return hashlib.sha256((provider + "|" + env).encode()).hexdigest()[:16]


def _model_requires_account_discovery(provider, model):
    # Hermes gates a few account-scoped models. Any "gated-" ID here, so the fresh tier is observable.
    return model.startswith("gated-")


def _chat_catalog_rows(models):
    return [m for m in models if not m.startswith("image-")]


# Verbatim from hermes_cli/models.py (v1.0.4).
def _cache_entry_valid(entry, fp, *, allow_empty=False):
    return (
        isinstance(entry, dict)
        and entry.get("fp") == fp
        and isinstance(entry.get("models"), list)
        and (allow_empty or bool(entry["models"]))
        and isinstance(entry.get("at"), (int, float))
        and not isinstance(entry.get("at"), bool))


def _disk_serve_tier(entry, fp, now, *, is_ollama, ttl_seconds=_PROVIDER_MODELS_CACHE_TTL):
    if is_ollama:
        ttl_seconds = min(ttl_seconds, _OLLAMA_LOCAL_MODELS_CACHE_TTL)
    if not _cache_entry_valid(entry, fp, allow_empty=is_ollama):
        return None
    age = now - entry["at"]
    if age < (_PROVIDER_MODELS_FALLBACK_TTL if entry.get("fallback") else ttl_seconds):
        return "fresh"
    if entry["models"] and not entry.get("fallback") and age < _PROVIDER_MODELS_STALE_SERVE_MAX:
        return "stale"
    return None
`

/** The identity the fake Hermes gives `slug` in a profile whose .env holds `env`. */
export function ordinaryIdentity(slug, env = '') {
  return createHash('sha256').update(slug + '|' + env).digest('hex').slice(0, 16)
}

/**
 * An ordinary provider row as Hermes writes it for that identity. A write time ahead of a test's fake
 * clock reads as fresh, exactly like Hermes treats clock skew, so the default suits every clock.
 */
export function ordinaryRow(slug, models, { env = '', at = Date.now() / 1000, ...extra } = {}) {
  return { fp: ordinaryIdentity(slug, env), at, models, ...extra }
}

const quote = s => "'" + String(s).replaceAll("'", "'\\''") + "'"

/**
 * Write the fake Hermes launcher `<dir>/<name>` and return its path. `arms` adds shell `case` arms on
 * "$1" (e.g. config). The configured-default helper prints `defaultReply` (shell code, reads stdin);
 * any other command runs `unexpected`.
 */
export function fakeHermes(dir, { name = 'hermes', arms = '', defaultReply = 'printf null', unexpected = 'exit 0' } = {}) {
  if (!PYTHON3) throw new Error('fake Hermes runtime needs POSIX and python3')
  const bin = join(dir, name)
  const root = join(dir, '.' + name + '-runtime')
  mkdirSync(join(root, 'hermes_cli'), { recursive: true })
  writeFileSync(join(root, 'hermes_cli', '__init__.py'), '')
  writeFileSync(join(root, 'hermes_cli', 'models.py'), MODELS_PY)
  const python = join(root, 'python')
  writeFileSync(python, `#!/bin/sh
if [ "$1" = --ic-warmup ]; then exit 0; fi
case "$5" in
  *hermes-cache-rows.py) exec ${quote(PYTHON3)} "$@" ;;
  *hermes-default.py) ${defaultReply} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  writeFileSync(join(root, 'runtime.json'), JSON.stringify([python, '-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(root)})`]))
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, `#!/bin/sh
case "$1" in
  --print-runtime-command) /bin/cat ${quote(join(root, 'runtime.json'))} ;;
${arms}
  *) ${unexpected} ;;
esac
`, { mode: 0o755 })
  // On macOS, the first exec of each newly written 0755 script triggers a syspolicyd assessment (~0.3-2.5s under load).
  // Pre-warm both scripts with pure no-op flags during fixture setup so two sequential cold execs do not consume
  // runHermesHelper's 5s wall-clock budget during concurrent test runs.
  if (process.platform === 'darwin') {
    execFileSync(bin, ['--print-runtime-command'], { stdio: 'ignore' })
    execFileSync(python, ['--ic-warmup'], { stdio: 'ignore' })
  }
  return bin
}

/** A shell line for a test's own launcher that hands the runtime lookup to a fake Hermes in `dir`. */
export function runtimeLookup(dir) {
  const bin = fakeHermes(dir, { name: 'runtime-hermes' })
  return `if [ "$1" = --print-runtime-command ]; then exec ${quote(bin)} "$@"; fi\n`
}
