import React from 'react'
import { CheckCircle2, Circle, CircleDot } from 'lucide-react'
import { t as translate } from '../lib/i18n/index.js'

const STATUS = Object.freeze({
  pending: { Icon: Circle, labelKey: 'card.agentTodoPending' },
  in_progress: { Icon: CircleDot, labelKey: 'card.agentTodoInProgress' },
  completed: { Icon: CheckCircle2, labelKey: 'card.agentTodoCompleted' },
})

/** #364 The plan a build session keeps with write_todos. It stays on the card after the task has ended. */
export default function AgentTodoList({ todos }) {
  return (
    <ol className="ic-agent-todos" data-testid="agent-todo-list">
      {todos.map((item, index) => {
        const { Icon, labelKey } = STATUS[item.status] || STATUS.pending
        const current = item.status === 'in_progress'
        return (
          <li
            key={index}
            className="ic-agent-todo"
            data-testid="agent-todo-item"
            data-status={item.status}
            aria-current={current ? 'step' : undefined}
          >
            <Icon size={16} aria-hidden="true" />
            <span className="ic-agent-todo-text">{item.content}</span>
            <span className={current ? 'ic-agent-todo-now' : 'ic-sr-only'}>{translate(labelKey)}</span>
          </li>
        )
      })}
    </ol>
  )
}
