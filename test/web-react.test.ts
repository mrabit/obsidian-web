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

test('NoteView 点击正文里的 tag 胶囊会回调 onOpenTag，修饰键点击保留默认行为', async () => {
  const { NoteView } = await import('../web/src/components/NoteView.tsx')
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const opened: string[] = []
    const ref = React.createRef<HTMLElement>()
    try {
      await act(async () => {
        root.render(
          React.createElement(NoteView, {
            notes: [],
            notesError: null,
            onRetryNotes: () => {},
            noteError: null,
            onRetryNote: () => {},
            backlinks: [],
            backlinksError: null,
            onRetryBacklinks: () => {},
            viewMode: 'note',
            currentPath: 'a.md',
            note: {
              path: 'a.md',
              etag: 'e',
              size: 1,
              totalLines: 1,
              content: '#homelab',
              frontmatter: {},
              outline: [],
            },
            renderedHtml:
              '<p><a class="tag-pill" href="/?tag=homelab" data-tag="homelab">#homelab</a></p>',
            frontmatterHighlight: null,
            syncStatus: 'live',
            syncTime: '',
            readerScrollRef: ref,
            articleContentRef: ref,
            onScroll: () => {},
            onToggleLeft: () => {},
            onToggleRight: () => {},
            onToggleTheme: () => {},
            onGoHome: () => {},
            onOpenNote: () => {},
            onOpenTag: (tag: string) => opened.push(tag),
          } as never),
        )
      })

      const pill = container.querySelector<HTMLAnchorElement>('a.tag-pill')!
      await act(async () => {
        pill.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0 }))
      })
      assert.deepEqual(opened, ['homelab'])

      // 带修饰键时不拦截，交给浏览器默认行为
      await act(async () => {
        pill.dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true, button: 0, metaKey: true }),
        )
      })
      assert.deepEqual(opened, ['homelab'])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('buildTagUrl 在保留笔记参数的前提下写入或清除 tag', async () => {
  const { buildTagUrl } = await import('../web/src/api.ts')
  assert.equal(
    buildTagUrl('homelab', 'notes/a.md'),
    `/?note=${encodeURIComponent('notes/a.md')}&tag=homelab`,
  )
  assert.equal(buildTagUrl('ops/nginx'), '/?tag=ops%2Fnginx')
  assert.equal(buildTagUrl(null, 'a.md'), `/?note=${encodeURIComponent('a.md')}`)
  // URLSearchParams 把空格编码为 `+`，读取端同样用 URLSearchParams 还原
  assert.equal(buildTagUrl('中文 标签'), '/?tag=%E4%B8%AD%E6%96%87+%E6%A0%87%E7%AD%BE')
  assert.equal(buildTagUrl(null), '/')
})

test('FrontmatterPanel 只把 tags/tag 属性的值渲染成可点击标签，其它数组保持原样', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const opened: string[] = []
    try {
      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { tags: ['homelab', 'ops/nginx'], tag: 'solo', aliases: ['另一个名字'] },
            highlight: null,
            onOpenTag: (t: string) => opened.push(t),
          }),
        )
      })

      const tagPills = [...container.querySelectorAll<HTMLElement>('[data-tag]')]
      assert.deepEqual(
        tagPills.map((el) => el.dataset.tag),
        ['homelab', 'ops/nginx', 'solo'],
      )
      // aliases 不是标签
      assert.equal(
        [...container.querySelectorAll<HTMLElement>('.fm-pill')].filter((el) => !el.dataset.tag)
          .length,
        1,
      )

      await act(async () => {
        tagPills[1].click()
      })
      assert.deepEqual(opened, ['ops/nginx'])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('buildTagUrl 与 syncNoteUrl 组合时能保留 tag：打开笔记不应丢掉标签筛选', async () => {
  const { buildTagUrl, buildNoteUrl } = await import('../web/src/api.ts')
  // 打开笔记时用当前 tag 重建地址
  assert.equal(
    buildNoteUrl('sub/b.md', 'ops/nginx', '多段 标题'),
    `/?note=${encodeURIComponent('sub/b.md')}&tag=ops%2Fnginx#${encodeURIComponent('多段 标题')}`,
  )
  assert.equal(buildNoteUrl('a.md', null), '/?note=a.md')
  // 与 buildTagUrl 共用同一编码口径
  assert.equal(buildTagUrl('ops/nginx', 'sub/b.md'), '/?note=sub%2Fb.md&tag=ops%2Fnginx')
})

test('FrontmatterPanel 不给纯数字、前导斜杠的值生成标签胶囊', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { tags: ['123', '/etc', 'ok', 'tail/'] },
            highlight: null,
            onOpenTag: () => {},
          }),
        )
      })
      assert.deepEqual(
        [...container.querySelectorAll<HTMLElement>('[data-tag]')].map((el) => el.dataset.tag),
        ['ok', 'tail'],
      )
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('Frontmatter 标签胶囊是 button，必须显式重置浏览器默认按钮样式（否则出现立体边框与 Arial 字体）', async () => {
  const fs = await import('node:fs')
  const css = fs.readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  // 找到 .fm-pill.tag-pill 规则块
  const match = /\.fm-pill\.tag-pill\s*\{([\s\S]*?)\}/.exec(
    css.replace(/\.markdown-body a\.tag-pill,\s*/, ''),
  )
  assert.ok(match, '必须存在 .fm-pill.tag-pill 规则')
  const block = match[1]
  assert.match(block, /appearance:\s*none/, '必须重置 appearance')
  assert.match(block, /border:\s*none/, '必须重置浏览器默认 border')
  assert.match(block, /font-family:\s*inherit/, '必须继承正文字体而不是 Arial')
})

test('非标签面板入口打开笔记时，URL 里的 tag 与 activeTag 同步清除', async () => {
  const { urlTagForNoteNavigation } = await import('../web/src/api.ts')
  // 从文件树等入口点击（非 URL 同步）：URL 与 activeTag 都要清掉
  assert.equal(urlTagForNoteNavigation('other', '/?note=a.md&tag=ops', false), null)
  // 从标签面板入口：保留当前 URL 上的 tag
  assert.equal(urlTagForNoteNavigation('tag-panel', '/?note=a.md&tag=ops', false), 'ops')
  // 来自 URL 同步（深链 / 前进后退）：即便不是标签面板入口也要保住 tag，否则深链会被规范化抹掉
  assert.equal(urlTagForNoteNavigation('other', '/?note=a.md&tag=ops', true), 'ops')
  // URL 本来就没有 tag
  assert.equal(urlTagForNoteNavigation('tag-panel', '/?note=a.md', false), null)
})

test('FrontmatterPanel 不为布尔/对象值生成 tag 胶囊（与后端只收 string|number 一致）', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { tags: [true, { a: 1 }, 'ok'], tag: true },
            highlight: null,
            onOpenTag: () => {},
          }),
        )
      })
      assert.deepEqual(
        [...container.querySelectorAll<HTMLElement>('[data-tag]')].map((el) => el.dataset.tag),
        ['ok'],
      )
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('FrontmatterPanel 不为布尔/null 的 tag 值渲染空行或胶囊', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(FrontmatterPanel, {
            frontmatter: { tag: true, tags: null },
            highlight: null,
            onOpenTag: () => {},
          }),
        )
      })
      assert.equal(container.querySelectorAll('[data-tag]').length, 0, '布尔/null 不应变成胶囊')
      const vals = [...container.querySelectorAll('.fm-val')].map((el) => el.textContent)
      assert.deepEqual(vals, ['true', ''], '布尔值按原文显示，null 渲染为空')
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('buildTagUrl 保留当前笔记的标题锚点，点标签不应让阅读位置丢失', async () => {
  const { buildTagUrl } = await import('../web/src/api.ts')
  assert.equal(
    buildTagUrl('ops', 'a.md', '配置'),
    `/?note=a.md&tag=ops#${encodeURIComponent('配置')}`,
  )
  // 没有 hash 时不多出 #
  assert.equal(buildTagUrl('ops', 'a.md'), '/?note=a.md&tag=ops')
  assert.equal(buildTagUrl(null, 'a.md', 'x'), `/?note=a.md#x`)
})

test('NoteView 在首页（note=null）也展示 noteError 并可重试，且展示 notesError / backlinksError 重试入口', async () => {
  const { NoteView } = await import('../web/src/components/NoteView.tsx')
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    let retriedNote = 0
    let retriedNotes = 0
    let retriedBacklinks = 0
    const readerRef = React.createRef<HTMLElement>()
    const articleRef = React.createRef<HTMLDivElement>()
    try {
      // 场景 1：首页 note=null 时点开笔记失败 + 列表加载失败，两个错误横幅都必须可见
      await act(async () => {
        root.render(
          React.createElement(NoteView, {
            notes: [],
            notesError: '列表网络超时',
            onRetryNotes: () => {
              retriedNotes += 1
            },
            noteError: '服务暂不可用',
            onRetryNote: () => {
              retriedNote += 1
            },
            backlinks: [],
            backlinksError: null,
            onRetryBacklinks: () => {},
            viewMode: 'home',
            currentPath: null,
            note: null,
            renderedHtml: '',
            frontmatterHighlight: null,
            syncStatus: 'live',
            syncTime: '',
            readerScrollRef: readerRef,
            articleContentRef: articleRef,
            onScroll: () => {},
            onToggleLeft: () => {},
            onToggleRight: () => {},
            onToggleTheme: () => {},
            onGoHome: () => {},
            onOpenNote: () => {},
            onOpenTag: () => {},
          } as never),
        )
      })
      const alerts = [...container.querySelectorAll<HTMLElement>('.load-error-banner')]
      assert.equal(alerts.length, 2, '首页 note=null 时 noteError 与 notesError 横幅都应可见')
      assert.match(alerts[0].textContent ?? '', /读取笔记失败：服务暂不可用/)
      assert.match(alerts[1].textContent ?? '', /加载笔记列表失败：列表网络超时/)
      await act(async () => {
        alerts[0].querySelector<HTMLButtonElement>('button')!.click()
        alerts[1].querySelector<HTMLButtonElement>('button')!.click()
      })
      assert.equal(retriedNote, 1)
      assert.equal(retriedNotes, 1)

      // 场景 2：笔记正文态下 backlinksError 展示并可点击重试
      await act(async () => {
        root.render(
          React.createElement(NoteView, {
            notes: [],
            notesError: null,
            onRetryNotes: () => {},
            noteError: null,
            onRetryNote: () => {},
            backlinks: [],
            backlinksError: '反链接口 500',
            onRetryBacklinks: () => {
              retriedBacklinks += 1
            },
            viewMode: 'note',
            currentPath: 'a.md',
            note: {
              path: 'a.md',
              etag: 'e',
              size: 10,
              totalLines: 1,
              content: 'hello',
              frontmatter: {},
              outline: [],
            },
            renderedHtml: '<p>hello</p>',
            frontmatterHighlight: null,
            syncStatus: 'live',
            syncTime: '',
            readerScrollRef: readerRef,
            articleContentRef: articleRef,
            onScroll: () => {},
            onToggleLeft: () => {},
            onToggleRight: () => {},
            onToggleTheme: () => {},
            onGoHome: () => {},
            onOpenNote: () => {},
            onOpenTag: () => {},
          } as never),
        )
      })
      const blErr = container.querySelector<HTMLElement>('.backlinks-error')
      assert.ok(blErr, '应渲染反向链接失败提示')
      assert.match(blErr.textContent ?? '', /反链接口 500/)
      await act(async () => {
        blErr.querySelector<HTMLButtonElement>('button')!.click()
      })
      assert.equal(retriedBacklinks, 1)
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('NoteView 渲染反向链接面板支持点击打开，且正文 #锚点 支持 slug 化兜底滚动', async () => {
  const { NoteView } = await import('../web/src/components/NoteView.tsx')
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const openedNotes: string[] = []
    const scrolledIds: string[] = []
    const readerRef = React.createRef<HTMLElement>()
    const articleRef = React.createRef<HTMLDivElement>()
    try {
      await act(async () => {
        root.render(
          React.createElement(NoteView, {
            notes: [],
            notesError: null,
            onRetryNotes: () => {},
            noteError: null,
            onRetryNote: () => {},
            backlinks: [
              { path: 'target.md', kind: 'wikilink' },
              { path: 'docs/ref.md', kind: 'wikilink' },
              { path: 'other.md', kind: 'md-link' },
            ],
            backlinksError: null,
            onRetryBacklinks: () => {},
            viewMode: 'note',
            currentPath: 'target.md',
            note: {
              path: 'target.md',
              etag: 'e',
              size: 20,
              totalLines: 2,
              content: '[跳到小节](#Section%20One)\n## Section One',
              frontmatter: {},
              outline: [],
            },
            renderedHtml:
              '<p><a href="#Section%20One">跳到小节</a></p><h2 id="section-one">Section One</h2>',
            frontmatterHighlight: null,
            syncStatus: 'live',
            syncTime: '',
            readerScrollRef: readerRef,
            articleContentRef: articleRef,
            onScroll: () => {},
            onToggleLeft: () => {},
            onToggleRight: () => {},
            onToggleTheme: () => {},
            onGoHome: () => {},
            onOpenNote: (p: string) => openedNotes.push(p),
            onOpenTag: () => {},
          } as never),
        )
      })

      // 反向链接面板渲染并可点击打开
      const backlinkBtns = [...container.querySelectorAll<HTMLButtonElement>('.backlink-item')]
      assert.equal(backlinkBtns.length, 2)
      await act(async () => {
        backlinkBtns[0].click()
      })
      assert.deepEqual(openedNotes, ['docs/ref.md'])

      // `#锚点` 通过 slug 化匹配到 id="section-one" 并调用 scrollIntoView
      const heading = container.querySelector<HTMLElement>('#section-one')!
      heading.scrollIntoView = () => {
        scrolledIds.push(heading.id)
      }
      const anchor = container.querySelector<HTMLAnchorElement>('a[href="#Section%20One"]')!
      await act(async () => {
        anchor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0 }))
      })
      assert.deepEqual(scrolledIds, ['section-one'])
    } finally {
      await act(async () => root.unmount())
    }
  })
})
