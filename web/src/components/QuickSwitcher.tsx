import { useEffect, useMemo, useRef, useState } from 'react'
import type { NoteListItem } from '../api.ts'
import { filterQuickSwitch } from '../tree.ts'

export interface QuickSwitcherProps {
  open: boolean
  notes: NoteListItem[]
  onClose: () => void
  onSelect: (path: string) => void
}

export function QuickSwitcher({ open, notes, onClose, onSelect }: QuickSwitcherProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  const matches = useMemo(() => filterQuickSwitch(notes, query, 30), [notes, query])
  const safeIndex = matches.length === 0 ? 0 : Math.min(selectedIndex, matches.length - 1)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIndex(0)
    queueMicrotask(() => inputRef.current?.focus())
  }, [open])

  useEffect(() => {
    if (!open) return
    const selected = listRef.current?.querySelector('.quick-item.is-selected')
    if (selected instanceof HTMLElement) {
      selected.scrollIntoView({ block: 'nearest' })
    }
  }, [open, safeIndex, matches])

  return (
    <div
      id="quick-modal"
      className={`modal-backdrop${open ? '' : ' is-hidden'}`}
      role="dialog"
      aria-modal="true"
      aria-label="快速切换笔记"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose()
      }}
    >
      <div className="modal-dialog">
        <input
          ref={inputRef}
          id="quick-input"
          type="text"
          className="quick-input"
          placeholder="输入文件名或路径快速跳转..."
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSelectedIndex(0)
          }}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing || ev.keyCode === 229) return
            if (ev.key === 'ArrowDown') {
              ev.preventDefault()
              if (matches.length > 0) setSelectedIndex((safeIndex + 1) % matches.length)
            } else if (ev.key === 'ArrowUp') {
              ev.preventDefault()
              if (matches.length > 0) {
                setSelectedIndex((safeIndex - 1 + matches.length) % matches.length)
              }
            } else if (ev.key === 'Enter') {
              ev.preventDefault()
              const picked = matches[safeIndex]
              if (picked) {
                onClose()
                onSelect(picked.path)
              }
            } else if (ev.key === 'Escape') {
              ev.preventDefault()
              onClose()
            }
          }}
        />
        <div ref={listRef} id="quick-list" className="quick-list">
          {matches.length === 0 ? (
            <div className="quick-empty">无匹配笔记</div>
          ) : (
            matches.map((n, idx) => {
              const name = n.path.slice(n.path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
              return (
                <button
                  key={n.path}
                  type="button"
                  className={`quick-item${idx === safeIndex ? ' is-selected' : ''}`}
                  data-quick-idx={idx}
                  onClick={() => {
                    onClose()
                    onSelect(n.path)
                  }}
                >
                  <span className="quick-item-name">{name}</span>
                  <span className="quick-item-path">{n.path}</span>
                </button>
              )
            })
          )}
        </div>
        <div className="quick-footer">
          <span>↑↓ 选择</span>
          <span>↵ 打开</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  )
}
