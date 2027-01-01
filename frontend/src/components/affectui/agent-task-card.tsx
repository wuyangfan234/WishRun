// affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
"use client"

import { Clock3 } from 'lucide-react'

// Task Card's bar and Activity Log's per-call status. The engine reports
// events, not an ETA. Each cell represents one observed tool (or a group
// in a long run), never a percentage of a guessed total. Keep errors visible.
type State = 'failed' | 'running' | 'unknown' | 'done'
type Call = { status: State }
const priority: State[] = ['failed', 'unknown', 'running', 'done']
const MAX_CELLS = 8

export function ActivityBar({ calls }: { calls: Call[] }) {
  if (calls.length < 2) return null
  const count = Math.min(MAX_CELLS, calls.length)
  const cells = Array<State>(count).fill('done')
  for (const [index, call] of calls.entries()) {
    const group = Math.floor(index * count / calls.length)
    if (priority.indexOf(call.status) < priority.indexOf(cells[group])) cells[group] = call.status
  }
  return (
    <span className="ui-atkc__bar" aria-hidden="true">
      {cells.map((state, i) => <i key={i} data-state={state} />)}
    </span>
  )
}

// Thinking State's compact elapsed time. The workbench owns the only
// clock and its start/end timestamps, including after reconnect.
export function ActivityTime({ text }: { text: string }) {
  return (
    <span className="ui-thinkc__time">
      <Clock3 aria-hidden="true" size={12} strokeWidth={1.7} />
      <span>{text}</span>
    </span>
  )
}
