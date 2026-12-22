import { t as translate } from '../lib/i18n/index.js'
import React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { PAGE_SIZES, pageWindow } from '../lib/kb-governance.js'

export function pageRange({ from, to, total }, label) {
  return label
    ? translate('kbPager.labeledRange', { label, from, to, total })
    : translate('kbPager.entriesRange', { from, to, total })
}

// #62 pager for long lists (知识库 memories / documents, 技能账本). `paged` is the result of lib paginate().
export default function KbPager({ paged, onPage, onPageSize, label, testId = 'kb-pager' }) {
  if (!paged || paged.total === 0) return null
  const { page, pageCount, pageSize } = paged
  return (
    <nav className="ic-kb-pager" aria-label={translate('kbPager.pagination')} data-testid={testId}>
      <span className="ic-kb-pager-range" data-testid={`${testId}-range`}>
        {pageRange(paged, label)}
      </span>
      <span className="ic-kb-pager-pages">
        <button type="button" className="ic-btn icon sm ghost" onClick={() => onPage(page - 1)} disabled={page <= 1} aria-label={translate('kbPager.previous')}>
          <ChevronLeft size={14} />
        </button>
        {pageWindow(page, pageCount).map((x, i) => (
          x === '…'
            ? <span key={`gap-${i}`} className="ic-kb-pager-gap" aria-hidden="true">…</span>
            : (
              <button
                key={x}
                type="button"
                className={`ic-kb-pager-num ${x === page ? 'active' : ''}`}
                aria-current={x === page ? 'page' : undefined}
                onClick={() => onPage(x)}
              >
                {x}
              </button>
            )
        ))}
        <button type="button" className="ic-btn icon sm ghost" onClick={() => onPage(page + 1)} disabled={page >= pageCount} aria-label={translate('kbPager.next')}>
          <ChevronRight size={14} />
        </button>
      </span>
      {onPageSize && (
        <select
          className="ic-select sm ic-kb-pager-size"
          value={pageSize}
          onChange={e => onPageSize(Number(e.target.value))}
          aria-label={translate('kbPager.pageSize')}
          data-testid={`${testId}-size`}
        >
          {PAGE_SIZES.map(n => <option key={n} value={n}>{translate('kbPager.perPage', { count: n })}</option>)}
        </select>
      )}
    </nav>
  )
}
