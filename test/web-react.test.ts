import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { FrontmatterPanel } from '../web/src/components/NoteView.tsx'
import { QuickSwitcher } from '../web/src/components/QuickSwitcher.tsx'

async function withJsdom(
  fn: (dom: JSDOM, createRoot: typeof import('react-dom/client').createRoot) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/',
  })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  try {
    const { createRoot } = await import('react-dom/client')
    await fn(dom, createRoot)
  } finally {
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      HTMLElement: prevHTMLElement,
      IS_REACT_ACT_ENVIRONMENT: prevActEnv,
    })
    dom.window.close()
  }
}

test('FrontmatterPanel 声明式高亮仅作用于目标属性键，属性数变化 1→2→3 不损坏计数也不抛 NotFoundError', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { count: '1' },
            highlight: { key: 'count', query: '1', caseSensitive: false },
          }),
        )
      })
      assert.equal(container.querySelector('summary')?.textContent, '属性 (1)')
      assert.equal(container.querySelectorAll('summary mark').length, 0, '绝不能高亮 summary')
      assert.equal(container.querySelector('.fm-val mark.search-hit-mark')?.textContent, '1')

      // 更新属性数 1 -> 2 -> 3（旧方案此处会显示 属性 (21) 或抛 NotFoundError）
      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { description: 'homelab setup', tags: ['homelab'] },
            highlight: { key: 'tags', query: 'la', caseSensitive: false },
          }),
        )
      })
      assert.equal(container.querySelector('summary')?.textContent, '属性 (2)')
      const marks = [...container.querySelectorAll('mark.search-hit-mark')]
      assert.equal(marks.length, 1, '仅应高亮 tags 行，不误亮前面的 description')
      assert.ok(marks[0].closest('.fm-pill')?.textContent === 'homelab')

      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { links: [{ name: 'github' }], b: 2, c: 3 },
            highlight: { key: 'links', query: 'github', caseSensitive: false },
          }),
        )
      })
      assert.equal(container.querySelector('summary')?.textContent, '属性 (3)')
      const pill = container.querySelector('.fm-pill')
      assert.ok(pill?.textContent?.includes('github'), '对象数组应 JSON 序列化而非 [object Object]')
      assert.equal(pill?.querySelector('mark.search-hit-mark')?.textContent, 'github')

      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { a: 1, b: 2, c: 3 },
            highlight: null,
          }),
        )
      })
      assert.equal(container.querySelector('summary')?.textContent, '属性 (3)')
      assert.equal(container.querySelectorAll('mark.search-hit-mark').length, 0)
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('QuickSwitcher 忽略中文输入法 IME 组词期间的 Enter 键', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const selected: string[] = []
    try {
      await act(async () => {
        root.render(
          React.createElement(QuickSwitcher, {
            open: true,
            notes: [{ path: '技术/nginx.md', bytes: 10, mtime: '2026-12-05T00:00:00Z' }],
            onClose: () => {},
            onSelect: (p) => selected.push(p),
          }),
        )
      })
      const input = container.querySelector('#quick-input') as HTMLInputElement
      const composingEnter = new dom.window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        isComposing: true,
      })
      await act(async () => {
        input.dispatchEvent(composingEnter)
      })
      assert.equal(selected.length, 0, 'IME 组词期间按 Enter 不应触发打开笔记')

      const normalEnter = new dom.window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        isComposing: false,
      })
      await act(async () => {
        input.dispatchEvent(normalEnter)
      })
      assert.deepEqual(selected, ['技术/nginx.md'])
    } finally {
      await act(async () => root.unmount())
    }
  })
})
