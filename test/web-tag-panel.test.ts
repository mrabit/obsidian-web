import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { TagPanel } from '../web/src/components/TagPanel.tsx'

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

const TAGS = [
  { tag: 'homelab', count: 3, paths: ['a.md', 'c.md', 'sub/b.md'] },
  { tag: 'ops', count: 1, paths: ['a.md'] },
  { tag: 'ops/nginx', count: 2, paths: ['b.md', 'c.md'] },
]

test('TagPanel 列出全库标签与篇数，点击标签后列出含该标签（含子标签）的笔记', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const opened: string[] = []
    const selected: Array<string | null> = []
    const pushSelected = (t: string | null) => selected.push(t)
    try {
      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: TAGS,
            tagsLoaded: true,
            activeTag: null,
            currentPath: null,
            onSelectTag: pushSelected,
            onOpenNote: (p: string) => opened.push(p),
          }),
        )
      })

      const tagButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-tag-select]')]
      assert.deepEqual(
        tagButtons.map((b) => b.dataset.tagSelect),
        ['homelab', 'ops', 'ops/nginx'],
      )
      assert.match(tagButtons[0].textContent ?? '', /homelab/)
      assert.match(tagButtons[0].textContent ?? '', /3/)

      await act(async () => {
        tagButtons[1].click()
      })
      assert.deepEqual(selected, ['ops'])

      // 选中 ops 后：本身 + 子标签 ops/nginx 的笔记都应出现，且去重
      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: TAGS,
            tagsLoaded: true,
            activeTag: 'ops',
            currentPath: 'b.md',
            onSelectTag: pushSelected,
            onOpenNote: (p: string) => opened.push(p),
          }),
        )
      })
      const noteButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-tag-note]')]
      assert.deepEqual(
        noteButtons.map((b) => b.dataset.tagNote),
        ['a.md', 'b.md', 'c.md'],
      )
      assert.equal(
        container.querySelector('[data-tag-note="b.md"]')?.className.includes('is-active'),
        true,
        '当前打开的笔记应在清单里高亮',
      )

      await act(async () => {
        noteButtons[0].click()
      })
      assert.deepEqual(opened, ['a.md'])

      // 清除筛选
      const clear = container.querySelector<HTMLButtonElement>('[data-tag-clear]')
      assert.ok(clear)
      await act(async () => {
        clear.click()
      })
      assert.deepEqual(selected, ['ops', null])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('TagPanel 没有标签时给出空状态，不渲染笔记清单', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: [],
            tagsLoaded: true,
            activeTag: null,
            currentPath: null,
            onSelectTag: () => {},
            onOpenNote: () => {},
          }),
        )
      })
      assert.match(container.textContent ?? '', /暂无标签/)
      assert.equal(container.querySelectorAll('[data-tag-note]').length, 0)
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('Sidebar 提供第三个「标签」tab，切过去渲染 TagPanel 且不影响文件树', async () => {
  const { Sidebar } = await import('../web/src/components/Sidebar.tsx')
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const tabChanges: string[] = []
    try {
      await act(async () => {
        root.render(
          React.createElement(Sidebar, {
            collapsed: false,
            activeTab: 'tags',
            searchFocusSeq: 0,
            notes: [{ path: 'a.md', bytes: 1, mtime: '2026-01-01T00:00:00.000Z' }],
            currentPath: null,
            expandedFolders: new Set<string>(),
            scrollActiveSeq: 0,
            tags: TAGS,
            tagsLoaded: true,
            activeTag: 'ops',
            onGoHome: () => {},
            onOpenQuickSwitcher: () => {},
            onTabChange: (t: 'files' | 'search' | 'tags') => tabChanges.push(t),
            onToggleFolder: () => {},
            onExpandAll: () => {},
            onCollapseAll: () => {},
            onOpenNote: () => {},
            onSelectTag: () => {},
            onOpenTagNote: () => {},
          } as never),
        )
      })

      const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      assert.deepEqual(
        tabs.map((t) => t.dataset.tab),
        ['files', 'search', 'tags'],
      )
      assert.equal(container.querySelector('[data-tag-select="homelab"]') !== null, true)
      assert.equal(container.querySelectorAll('[data-tag-note]').length, 3)

      await act(async () => {
        tabs[0].click()
      })
      assert.deepEqual(tabChanges, ['files'])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('matchTagPaths 与后端 expandTagPaths 口径一致：容忍前导 # / 尾随 / 与大小写', async () => {
  const { matchTagPaths } = await import('../web/src/components/TagPanel.tsx')
  assert.deepEqual(matchTagPaths(TAGS, '#ops'), ['a.md', 'b.md', 'c.md'])
  assert.deepEqual(matchTagPaths(TAGS, 'ops/'), ['a.md', 'b.md', 'c.md'])
  assert.deepEqual(matchTagPaths(TAGS, '  OPS  '), ['a.md', 'b.md', 'c.md'])
  assert.deepEqual(matchTagPaths(TAGS, '#'), [])
  assert.deepEqual(matchTagPaths(TAGS, null), [])
})

test('TagPanel 对退化深链（/=?tag=%23 或 =?tag=/）不渲染空笔记区', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      for (const bad of ['#', '/', '']) {
        await act(async () => {
          root.render(
            React.createElement(TagPanel, {
              tags: TAGS,
              tagsLoaded: true,
              tagsError: null,
              activeTag: bad,
              currentPath: null,
              onSelectTag: () => {},
              onOpenNote: () => {},
            }),
          )
        })
        assert.equal(
          container.querySelectorAll('[data-tag-note]').length,
          0,
          `activeTag=${JSON.stringify(bad)} 不应渲染笔记区`,
        )
      }
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('TagPanel 区分加载中与真的没有标签', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: [],
            tagsLoaded: false,
            activeTag: null,
            currentPath: null,
            onSelectTag: () => {},
            onOpenNote: () => {},
          }),
        )
      })
      assert.match(
        container.textContent ?? '',
        /正在加载标签/,
        '首次加载未返回时不应说「暂无标签」',
      )

      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: [],
            tagsLoaded: true,
            activeTag: null,
            currentPath: null,
            onSelectTag: () => {},
            onOpenNote: () => {},
          }),
        )
      })
      assert.match(container.textContent ?? '', /暂无标签/)
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('TagPanel 下栏标题沿用全库标签里的原始大小写', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: [{ tag: 'Homelab', count: 1, paths: ['a.md'] }],
            tagsLoaded: true,
            activeTag: 'homelab',
            currentPath: null,
            onSelectTag: () => {},
            onOpenNote: () => {},
          }),
        )
      })
      assert.equal(container.querySelector('.tag-notes-title')?.textContent, '#Homelab')
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('TagPanel 加载失败时显示错误与重试按钮，而不是卡在加载中', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    let retried = 0
    try {
      await act(async () => {
        root.render(
          React.createElement(TagPanel, {
            tags: [],
            tagsLoaded: true,
            tagsError: '网络错误',
            onRetry: () => {
              retried += 1
            },
            activeTag: null,
            currentPath: null,
            onSelectTag: () => {},
            onOpenNote: () => {},
          }),
        )
      })
      assert.match(container.textContent ?? '', /加载标签失败/)
      const retry = container.querySelector<HTMLButtonElement>('button')
      assert.ok(retry, '应有重试按钮')
      await act(async () => {
        retry.click()
      })
      assert.equal(retried, 1)
    } finally {
      await act(async () => root.unmount())
    }
  })
})
