// #414 Which stops end a card for good, as opposed to interrupting it.
//
// The orchestrator stops a session the same way for both: a steer, a rework, a replaced review and the watchdog go on
// in the same worktree afterwards, and what the turn left running there (a dev server, a build) is still wanted. Only
// when the user ends the card, by stopping it, deleting it or removing its project, do those commands end with it. So
// these actions mark their cards at the runtime while they run, and its stop() passes the worktree to the adapter.
import { join, sep } from 'node:path'
import { canonicalPath } from '../config.mjs'

export function endCommandsWithCard({ orchestrator, runtime }) {
  if (!runtime?.endCard) return
  const { db, dataDir, dispatchRpc } = orchestrator

  // Only a worktree this kernel made is the card's alone. Other cards work in a directory they share with someone.
  function ownWorktree(todoId) {
    const path = db.getTodo(todoId)?.worktreePath
    return path && canonicalPath(path).startsWith(canonicalPath(join(dataDir, 'worktrees')) + sep) ? path : ''
  }

  async function ending(todoIds, action) {
    const releases = todoIds.map(todoId => runtime.endCard({ todoId, worktreePath: () => ownWorktree(todoId) }))
    try {
      return await action()
    } finally {
      for (const release of releases) release()
    }
  }

  // The Chief's cancel_build and delete_todo call these on the orchestrator object, the browser goes through RPC.
  for (const name of ['cancelBuild', 'deleteTodoSafely']) {
    const action = orchestrator[name]
    orchestrator[name] = args => ending([args.todoId], () => action(args))
  }
  orchestrator.dispatchRpc = (name, payload, ...rest) => {
    const run = () => dispatchRpc(name, payload, ...rest)
    if (name === 'todo-action' && ['cancel_build', 'delete'].includes(payload?.action)) return ending([payload.todoId], run)
    if (name === 'delete-project' && !payload?.dryRun) {
      const projectId = payload?.id || payload?.projectId
      return ending(projectId ? db.listTodos({ projectId, includeArchived: true }).map(todo => todo.id) : [], run)
    }
    return run()
  }
}
