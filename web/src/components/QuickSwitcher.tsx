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
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)

  const matches = useMemo(
    () => (open ? filterQuickSwitch(notes, query, 30) : []),
    [open, notes, query],
  )
  const safeIndex = matches.length === 0 ? 0 : Math.min(selectedIndex, matches.length - 1)

  useEffect(() => {
    if (!open) return
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setSelectedIndex(0)
    queueMicrotask(() => inputRef.current?.focus())
    return () => {
      const prev = prevFocusRef.current
      prevFocusRef.current = null
      if (prev && prev.isConnected) {
        queueMicrotask(() => prev.focus())
      }
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const selected = listRef.current?.querySelector('.quick-item.is-selected')
    if (selected instanceof HTMLElement) {
      selected.scrollIntoView({ block: 'nearest' })
    }
  }, [open, safeIndex, matches])

  if (!open) return null

  const activeOptionId = matches[safeIndex] ? `quick-opt-${safeIndex}` : undefined

  return (
    <div
      id="quick-modal"
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="快速切换笔记"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose()
      }}
      onKeyDown={(ev) => {
        if (ev.nativeEvent.isComposing || ev.keyCode === 229) return
        if (ev.key === 'Escape') {
          ev.preventDefault()
          ev.stopPropagation()
          onClose()
          return
        }
        if (ev.key !== 'Tab') return
        const dialog = dialogRef.current
        if (!dialog) return
        const focusables = [...dialog.querySelectorAll<HTMLElement>('input, button')].filter(
          (el) => !el.hasAttribute('disabled'),
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault()
          last.focus()
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault()
          first.focus()
        }
      }}
    >
      <div ref={dialogRef} className="modal-dialog">
        <input
          ref={inputRef}
          id="quick-input"
          type="text"
          className="quick-input"
          placeholder="输入文件名或路径快速跳转..."
          aria-label="搜索并快速切换笔记"
          aria-controls="quick-list"
          aria-activedescendant={activeOptionId}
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
            }
          }}
        />
        <div ref={listRef} id="quick-list" className="quick-list" role="listbox">
          {matches.length === 0 ? (
            <div className="quick-empty">无匹配笔记</div>
          ) : (
            matches.map((n, idx) => {
              const name = n.path.slice(n.path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
              const selected = idx === safeIndex
              return (
                <button
                  key={n.path}
                  id={`quick-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`quick-item${selected ? ' is-selected' : ''}`}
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
