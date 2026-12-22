import React from 'react'
import { History, LoaderCircle, RotateCw } from 'lucide-react'
import { t as translate } from '../lib/i18n/index.js'

/**
 * #297 Entry at the top of a topic's message list: 「查看更早消息（还有 N 条）」.
 * One row, three states (idle / loading / failed with retry). After the reader has paged back to the first
 * message it turns into a quiet "start of the conversation" marker; a topic that never had earlier messages
 * shows nothing. The row keeps one height across its states so the list below does not shift.
 */
export default function OlderMessagesLoader({ history }) {
  const { hasMore, loading, failed, error, remaining, complete, pageSize, loadOlder } = history
  if (hasMore || loading || failed) {
    const state = loading ? 'loading' : failed ? 'error' : 'idle'
    return (
      <div className={`ic-history-loader is-${state}`} data-testid="history-loader" data-state={state}>
        <span className="ic-history-loader-line" aria-hidden="true" />
        <span className="ic-history-loader-body">
          {failed && (
            <span className="ic-history-loader-error" role="alert" title={error} data-testid="history-load-error">
              {translate('topicHistory.failed', { error })}
            </span>
          )}
          <button
            type="button"
            className="ic-history-loader-btn"
            // Not `disabled`: the button keeps keyboard focus while a page loads; `loadOlder` ignores repeat clicks.
            aria-disabled={loading || undefined}
            aria-busy={loading || undefined}
            title={loading ? undefined : translate('topicHistory.loadOlderHint', { size: pageSize })}
            onClick={loadOlder}
            data-testid="history-load-older"
          >
            {loading
              ? <LoaderCircle size={12} className="ic-spin" aria-hidden="true" />
              : failed ? <RotateCw size={12} aria-hidden="true" /> : <History size={12} aria-hidden="true" />}
            <span className="ic-history-loader-label">
              {loading
                ? translate('topicHistory.loading')
                : failed ? translate('topicHistory.retry') : translate('topicHistory.loadOlder', { count: remaining })}
            </span>
          </button>
        </span>
        <span className="ic-history-loader-line" aria-hidden="true" />
      </div>
    )
  }
  if (!complete) return null
  return (
    <div className="ic-history-loader is-complete" data-testid="history-complete" role="note">
      <span className="ic-history-loader-line" aria-hidden="true" />
      <span className="ic-history-loader-end">{translate('topicHistory.allLoaded')}</span>
      <span className="ic-history-loader-line" aria-hidden="true" />
    </div>
  )
}
