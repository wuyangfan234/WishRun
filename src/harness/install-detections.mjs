// #347 What this host has installed for each harness, kept between looks.
//
// Finding a CLI means a stat per PATH directory and candidate name: about a thousand synchronous filesystem calls for
// the registered harnesses. Snapshots are answered many times a second, so they read the kept result (`get`) and never
// look themselves. The filesystem is looked at
//   • once when the kernel is built, before anything is served;
//   • by every caller that asks for the truth now (`detectNow`: manual refresh, probe, update, diagnostics, an adapter
//     that moved to another installation);
//   • in the background (`revalidate`): on the discovery watch tick, and after a snapshot that read results older than
//     `maxAgeMs`. One harness per event-loop turn, no timer of its own.
// A harness that was never looked at has no result (null): its row says unknown (harnessStatus), never available. A
// look that throws keeps the last known result.

export function createInstallDetections({
  manifests, detect, onDetected = () => {}, onChange = () => {}, log = console,
  maxAgeMs = 5000, now = () => performance.now(), schedule = setImmediate,
}) {
  const kept = new Map() // harness id -> { value, signature }
  const announced = new Map() // harness id -> signature the listeners last heard of
  let sweptAt = -Infinity
  let sweeping = false
  let disposed = false

  function detectNow(manifest) {
    let value
    try {
      value = detect(manifest)
    } catch (err) {
      log?.warn?.('[harness] install detection failed; keeping the last known result', { harness: manifest?.id, error: String(err?.message || err) })
      return false
    }
    kept.set(manifest.id, { value, signature: JSON.stringify(value) })
    return true
  }

  // A change is announced by the next sweep whoever saw it first: a look asked for by one caller tells nobody else.
  const markAnnounced = () => { for (const [id, { signature }] of kept) announced.set(id, signature) }

  function revalidate({ force = false } = {}) {
    if (disposed || sweeping || (!force && now() - sweptAt < maxAgeMs)) return false
    sweeping = true
    sweptAt = now()
    const queue = [...manifests()]
    const step = () => {
      if (disposed) return
      const manifest = queue.shift()
      if (manifest) {
        detectNow(manifest)
        try { onDetected(manifest) } catch (err) { log?.warn?.('[harness] detection hook failed', { harness: manifest.id, error: String(err?.message || err) }) }
        schedule(step)
        return
      }
      sweeping = false
      const changed = [...kept].filter(([id, { signature }]) => announced.get(id) !== signature).map(([id]) => id)
      markAnnounced()
      for (const id of changed) {
        try { onChange(id) } catch (err) { log?.warn?.('[harness] detection listener failed', { harness: id, error: String(err?.message || err) }) }
      }
    }
    schedule(step)
    return true
  }

  return {
    /** The kept result, or null while this harness was never looked at. Never touches the filesystem. */
    get: id => kept.get(String(id || ''))?.value ?? null,
    /** Look at one harness now; false when the look failed and the last known result stays. */
    detectNow,
    /** The listeners have just been given every kept result: only later changes are news. */
    markAnnounced,
    /** Look at every harness in the background; `onChange(id)` follows for each that changed. */
    revalidate,
    dispose() { disposed = true },
  }
}
