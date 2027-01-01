// Monotonic epoch clock (ms) for intra-process ordering checks that compare against Date.now().
// Tracks real wall-clock forward progress and host sleep/wake jumps, while advancing strictly via
// performance.now() if the host wall clock steps backward (NTP or VM hostagent time sync).
// Captures the real Date.now binding at module load so test fake Date timers cannot skew it.
const realDateNow = Date.now.bind(Date)
const realMonoNow = () => performance.now()

export function createMonotonicClock({ now = realDateNow, mono = realMonoNow } = {}) {
  let anchorWall = now()
  let anchorMono = mono()
  return function monotonicNowMs() {
    const wall = now()
    const currentMono = mono()
    const projected = anchorWall + (currentMono - anchorMono)
    if (wall > projected) {
      anchorWall = wall
      anchorMono = currentMono
      return wall
    }
    return projected
  }
}

export const monotonicNowMs = createMonotonicClock()
