import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { resetBacklinkCache } from '../src/backlinks.ts'
import { buildVaultGraph, buildVaultGraphSerialized } from '../src/graph.ts'
import { resetNoteIndexCache } from '../src/note-index.ts'
import { resetTagIndexCache } from '../src/tags.ts'
import { buildGraphUrl, buildTagUrl } from '../web/src/api.ts'
import { GlobalGraphView } from '../web/src/components/GlobalGraphView.tsx'
import { GraphCanvas } from '../web/src/components/GraphCanvas.tsx'
import { NoteView } from '../web/src/components/NoteView.tsx'
import { TocSidebar } from '../web/src/components/TocSidebar.tsx'
import {
  collectGraphGroups,
  computeFitView,
  DEFAULT_GLOBAL_FORCES,
  extractLocalSubgraph,
  filterVaultGraph,
  ForceSimulation,
  getGroupColor,
} from '../web/src/graphLayout.ts'
import { makeSandbox } from './helpers.ts'

async function withJsdom(
  fn: (dom: JSDOM, createRoot: typeof import('react-dom/client').createRoot) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/',
  })
  // jsdom 未实现 Canvas 2D，直接 stub 返回 null 避免大量 stderr 告警噪音
  dom.window.HTMLCanvasElement.prototype.getContext = (() =>
    null) as unknown as typeof dom.window.HTMLCanvasElement.prototype.getContext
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

test('buildVaultGraph 汇总笔记节点、悬空双链与标签，并过滤图片附件与自环', () => {
  const sb = makeSandbox()
  try {
    sb.write(
      '技术/运维/nginx.md',
      [
        '---',
        'tags: [ops, infra/web]',
        '---',
        '引用 [[docker]]、[[Nginx]]（自环）、[[未来计划]] 与 ![[diagram.png]]。',
        '也用标准相对链接 [查看](../开发/ts.md) 和 [站外](https://example.com)。',
      ].join('\n'),
    )
    sb.write('技术/运维/docker.md', '反向引用 [[nginx]] 与 #ops 以及 [[未来计划]]。\n')
    sb.write('技术/开发/ts.md', '孤立于部分连接，带 #dev。\n')
    sb.write('孤岛笔记.md', '没有任何链接和标签。\n')

    const graph = buildVaultGraph({ root: sb.vault, snapshots: sb.snapshots })

    // 笔记节点 4 篇
    const noteNodes = graph.nodes.filter((n) => n.kind === 'note')
    assert.deepEqual(
      noteNodes.map((n) => ({ id: n.id, label: n.label, group: n.group })),
      [
        { id: '孤岛笔记.md', label: '孤岛笔记', group: '' },
        { id: '技术/开发/ts.md', label: 'ts', group: '技术' },
        { id: '技术/运维/docker.md', label: 'docker', group: '技术' },
        { id: '技术/运维/nginx.md', label: 'nginx', group: '技术' },
      ],
    )

    // 悬空节点仅包含「未来计划」，不包含图片附件 diagram.png
    const unresolved = graph.nodes.filter((n) => n.kind === 'unresolved')
    assert.deepEqual(
      unresolved.map((n) => ({ id: n.id, label: n.label, degree: n.degree })),
      [{ id: 'unresolved:未来计划', label: '未来计划', degree: 2 }],
    )

    // 标签节点
    const tagNodes = graph.nodes.filter((n) => n.kind === 'tag')
    assert.deepEqual(
      tagNodes.map((n) => n.label),
      ['#dev', '#infra/web', '#ops'],
    )

    // 无自环（nginx -> nginx 已被过滤）
    assert.equal(
      graph.edges.some((e) => e.source === e.target),
      false,
    )

    // 双向边与 md-link 边均保留
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === '技术/运维/nginx.md' &&
          e.target === '技术/运维/docker.md' &&
          e.kind === 'wikilink',
      ),
    )
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === '技术/运维/docker.md' &&
          e.target === '技术/运维/nginx.md' &&
          e.kind === 'wikilink',
      ),
    )
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === '技术/运维/nginx.md' &&
          e.target === '技术/开发/ts.md' &&
          e.kind === 'md-link',
      ),
    )
  } finally {
    resetBacklinkCache()
    resetTagIndexCache()
    sb.cleanup()
  }
})

test('filterVaultGraph 与 extractLocalSubgraph 正确按开关过滤与 1/2 跳提取子图', () => {
  const graph = {
    nodes: [
      { id: 'a.md', label: 'a', kind: 'note' as const, group: 'g1', degree: 3 },
      { id: 'b.md', label: 'b', kind: 'note' as const, group: 'g1', degree: 2 },
      { id: 'c.md', label: 'c', kind: 'note' as const, group: 'g2', degree: 1 },
      { id: 'orphan.md', label: 'orphan', kind: 'note' as const, group: '', degree: 0 },
      { id: 'unresolved:todo', label: 'todo', kind: 'unresolved' as const, group: '', degree: 1 },
      { id: 'tag:ops', label: '#ops', kind: 'tag' as const, group: '', degree: 1 },
    ],
    edges: [
      { source: 'a.md', target: 'b.md', kind: 'wikilink' as const },
      { source: 'b.md', target: 'c.md', kind: 'wikilink' as const },
      { source: 'a.md', target: 'unresolved:todo', kind: 'wikilink' as const },
      { source: 'a.md', target: 'tag:ops', kind: 'tag' as const },
    ],
  }

  // 隐藏孤立、隐藏标签、隐藏悬空
  const filtered = filterVaultGraph(graph, {
    showOrphans: false,
    showTags: false,
    showUnresolved: false,
    searchQuery: '',
  })
  assert.deepEqual(
    filtered.nodes.map((n) => `${n.id}:${n.degree}`),
    ['a.md:1', 'b.md:2', 'c.md:1'],
  )
  assert.equal(filtered.edges.length, 2)

  // 搜索过滤：关闭「孤立笔记」时搜索单个原本有连线的笔记，仍应保留而不被误判为孤立
  const searchedConnected = filterVaultGraph(graph, {
    showOrphans: false,
    showTags: false,
    showUnresolved: false,
    searchQuery: 'c',
  })
  assert.deepEqual(
    searchedConnected.nodes.map((n) => n.id),
    ['c.md'],
  )

  // 关闭「孤立笔记」时搜真正的孤立笔记才应被隐藏
  const searchedOrphanHidden = filterVaultGraph(graph, {
    showOrphans: false,
    showTags: true,
    showUnresolved: true,
    searchQuery: 'orphan',
  })
  assert.deepEqual(searchedOrphanHidden.nodes, [])

  // 搜索不匹配内部节点 ID 前缀（tag: / unresolved:）
  const searchedTagPrefix = filterVaultGraph(graph, {
    showOrphans: true,
    showTags: true,
    showUnresolved: true,
    searchQuery: 'tag:',
  })
  assert.deepEqual(searchedTagPrefix.nodes, [])
  const searchedUnresolvedPrefix = filterVaultGraph(graph, {
    showOrphans: true,
    showTags: true,
    showUnresolved: true,
    searchQuery: 'unresolved',
  })
  assert.deepEqual(searchedUnresolvedPrefix.nodes, [])

  // 搜索过滤（开启孤立笔记）
  const searched = filterVaultGraph(graph, {
    showOrphans: true,
    showTags: true,
    showUnresolved: true,
    searchQuery: 'orphan',
  })
  assert.deepEqual(
    searched.nodes.map((n) => n.id),
    ['orphan.md'],
  )

  // 局部 1 跳子图（以 a.md 为中心，不含 2 跳 c.md 和关闭的 tag）
  const local1 = extractLocalSubgraph(graph, 'a.md', { depth: 1 })
  assert.deepEqual(local1.nodes.map((n) => `${n.id}@${n.distance}`).sort(), [
    'a.md@0',
    'b.md@1',
    'unresolved:todo@1',
  ])

  // 局部 2 跳子图（包含 c.md@2，仍不包含孤立节点）
  const local2 = extractLocalSubgraph(graph, 'a.md', { depth: 2 })
  assert.deepEqual(local2.nodes.map((n) => `${n.id}@${n.distance}`).sort(), [
    'a.md@0',
    'b.md@1',
    'c.md@2',
    'unresolved:todo@1',
  ])

  // 局部图谱开启标签时，1 跳包含标签节点，2 跳可经共同标签触达同标签笔记
  const graphWithSharedTag = {
    nodes: [
      ...graph.nodes,
      { id: 'tagged-peer.md', label: 'tagged-peer', kind: 'note' as const, group: '', degree: 1 },
    ],
    edges: [...graph.edges, { source: 'tagged-peer.md', target: 'tag:ops', kind: 'tag' as const }],
  }
  const localTag1 = extractLocalSubgraph(graphWithSharedTag, 'tagged-peer.md', {
    depth: 1,
    showTags: true,
  })
  assert.deepEqual(localTag1.nodes.map((n) => `${n.id}@${n.distance}`).sort(), [
    'tag:ops@1',
    'tagged-peer.md@0',
  ])
  const localTag2 = extractLocalSubgraph(graphWithSharedTag, 'tagged-peer.md', {
    depth: 2,
    showTags: true,
  })
  assert.deepEqual(localTag2.nodes.map((n) => `${n.id}@${n.distance}`).sort(), [
    'a.md@2',
    'tag:ops@1',
    'tagged-peer.md@0',
  ])
})

test('ForceSimulation 迭代产生有限坐标、支持退火收敛、重合坐标不爆栈且热更新继承旧坐标', () => {
  const sim = new ForceSimulation(DEFAULT_GLOBAL_FORCES)
  const baseGraph = {
    nodes: [
      { id: 'a.md', label: 'a', kind: 'note' as const, group: 'tech', degree: 2 },
      { id: 'b.md', label: 'b', kind: 'note' as const, group: 'tech', degree: 1 },
      { id: 'c.md', label: 'c', kind: 'note' as const, group: 'life', degree: 1 },
    ],
    edges: [
      { source: 'a.md', target: 'b.md', kind: 'wikilink' as const },
      { source: 'a.md', target: 'c.md', kind: 'wikilink' as const },
    ],
  }

  sim.setGraph(baseGraph)
  // 刻意制造重合坐标测试四叉树深度上限保护
  sim.nodes[0].x = 0
  sim.nodes[0].y = 0
  sim.nodes[1].x = 0
  sim.nodes[1].y = 0
  sim.tick(220)

  assert.equal(sim.isSettled(), true)
  for (const n of sim.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), '节点坐标必须有限')
  }
  const distAB = Math.hypot(sim.nodes[0].x - sim.nodes[1].x, sim.nodes[0].y - sim.nodes[1].y)
  assert.ok(distAB > 5, '重合节点在斥力下应自动分开')

  // 适应画布计算
  const view = computeFitView(sim.nodes, 800, 600)
  assert.ok(Number.isFinite(view.zoom) && view.zoom > 0)

  // 热更新保留旧节点坐标；未传 pinnedNodeId 时不继承旧 fx/fy，传 pinnedNodeId 仅保留该节点固定
  const prevAx = sim.nodes[0].x
  const prevAy = sim.nodes[0].y
  sim.nodes[0].fx = prevAx
  sim.nodes[0].fy = prevAy
  sim.nodes[1].fx = sim.nodes[1].x
  sim.nodes[1].fy = sim.nodes[1].y
  sim.setGraph(
    {
      nodes: [
        ...baseGraph.nodes,
        { id: 'd.md', label: 'd', kind: 'note' as const, group: 'life', degree: 1 },
      ],
      edges: [...baseGraph.edges, { source: 'd.md', target: 'a.md', kind: 'wikilink' as const }],
    },
    { preservePositions: true, pinnedNodeId: 'a.md' },
  )
  assert.equal(sim.nodes[0].x, prevAx)
  assert.equal(sim.nodes[0].y, prevAy)
  assert.equal(sim.nodes[0].fx, prevAx)
  assert.equal(sim.nodes[1].fx, null, '非活跃拖拽节点的 fx 在热更新后必须清空')

  // 分组颜色确定性
  const groups = collectGraphGroups(baseGraph.nodes)
  assert.deepEqual(groups, ['life', 'tech'])
  assert.equal(getGroupColor('tech', groups, 'dark'), getGroupColor('tech', groups, 'dark'))
})

test('URL helper buildGraphUrl 与 buildTagUrl 正确处理 view=graph 参数', () => {
  assert.equal(buildGraphUrl(), '/?view=graph')
  assert.equal(buildGraphUrl('ops'), '/?view=graph&tag=ops')
  assert.equal(buildTagUrl('ops', null, null, 'graph'), '/?view=graph&tag=ops')
  assert.equal(buildTagUrl(null, null, null, 'graph'), '/?view=graph')
})

test('GlobalGraphView 与 TocSidebar 局部图谱正确渲染统计、过滤器、错误重试与空态', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const sampleGraph = {
      nodes: [
        { id: 'tech/a.md', label: 'a', kind: 'note' as const, group: 'tech', degree: 1 },
        { id: 'tech/b.md', label: 'b', kind: 'note' as const, group: 'tech', degree: 1 },
        { id: 'solo.md', label: 'solo', kind: 'note' as const, group: '', degree: 0 },
        { id: 'tag:ops', label: '#ops', kind: 'tag' as const, group: '', degree: 1 },
      ],
      edges: [
        { source: 'tech/a.md', target: 'tech/b.md', kind: 'wikilink' as const },
        { source: 'tech/a.md', target: 'tag:ops', kind: 'tag' as const },
      ],
    }

    try {
      let retried = 0
      await act(async () => {
        root.render(
          React.createElement(GlobalGraphView, {
            graph: null,
            graphError: '网络异常',
            onRetryGraph: () => {
              retried += 1
            },
            theme: 'dark',
            activeNotePath: null,
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      assert.match(container.textContent ?? '', /加载关系图谱失败：网络异常/)
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button')?.click()
      })
      assert.equal(retried, 1)

      // 正常渲染全局图谱：默认隐藏标签节点，显示 3 笔记节点 + 1 连线
      await act(async () => {
        root.render(
          React.createElement(GlobalGraphView, {
            graph: sampleGraph,
            graphError: null,
            onRetryGraph: () => {},
            theme: 'dark',
            activeNotePath: 'tech/a.md',
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '3 节点 · 1 连线')

      // 打开设置面板并勾选「标签节点」，统计变为 4 节点 · 2 连线
      await act(async () => {
        container.querySelector<HTMLButtonElement>('#btn-graph-settings')?.click()
      })
      const tagCheckbox = [...container.querySelectorAll<HTMLLabelElement>('.graph-toggle-row')]
        .find((el) => el.textContent?.includes('标签节点'))
        ?.querySelector<HTMLInputElement>('input')
      assert.ok(tagCheckbox)
      await act(async () => {
        tagCheckbox.click()
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '4 节点 · 2 连线')

      // 设置面板支持按 Escape 快捷收起
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }))
      })
      assert.equal(container.querySelector('.graph-settings-panel'), null)

      // TocSidebar：收起时不挂载局部图谱 canvas，避免后台空跑模拟
      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: true,
            headings: [{ level: 1, text: '标题一', id: '标题一' }],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'tech/a.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      assert.equal(container.querySelector('#local-graph-panel canvas'), null)

      // TocSidebar：孤立笔记显示「暂无关联笔记」，有关联笔记显示局部画布
      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: false,
            headings: [{ level: 1, text: '标题一', id: '标题一' }],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'solo.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      assert.match(container.querySelector('#local-graph-panel')?.textContent ?? '', /暂无关联笔记/)

      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: false,
            headings: [{ level: 1, text: '标题一', id: '标题一' }],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'tech/a.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      assert.ok(container.querySelector('#local-graph-panel canvas'))
      const depthBtns = [...container.querySelectorAll<HTMLButtonElement>('.local-depth-btn')]
      assert.equal(depthBtns[0]?.getAttribute('aria-pressed'), 'true')
      assert.equal(depthBtns[1]?.getAttribute('aria-pressed'), 'false')

      // 全局图谱视图下打开笔记失败，noteError 横幅必须在可见区域（不在 is-hidden 的 #reader-scroll 内）
      let retriedNote = 0
      await act(async () => {
        root.render(
          React.createElement(NoteView, {
            notes: [],
            notesError: null,
            onRetryNotes: () => {},
            viewMode: 'graph',
            currentPath: null,
            note: null,
            noteError: '笔记读取超时',
            onRetryNote: () => {
              retriedNote += 1
            },
            backlinks: [],
            backlinksError: null,
            onRetryBacklinks: () => {},
            graph: sampleGraph,
            graphError: null,
            onRetryGraph: () => {},
            theme: 'dark',
            renderedHtml: '',
            frontmatterHighlight: null,
            syncStatus: 'live',
            syncTime: '',
            readerScrollRef: { current: null },
            articleContentRef: { current: null },
            onScroll: () => {},
            onToggleLeft: () => {},
            onToggleRight: () => {},
            onToggleGraph: () => {},
            onToggleTheme: () => {},
            onGoHome: () => {},
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      const alertBanner = container.querySelector('[role="alert"]')
      assert.ok(alertBanner, '图谱模式下仍应渲染 noteError 告警横幅')
      assert.equal(alertBanner.closest('.is-hidden'), null, '告警横幅不能嵌套在 is-hidden 容器内')
      await act(async () => {
        alertBanner.querySelector<HTMLButtonElement>('button')?.click()
      })
      assert.equal(retriedNote, 1)
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
})

test('GlobalGraphView 与 TocSidebar 标签开关支持切换与 localStorage 持久化', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const sampleGraph = {
      nodes: [
        { id: 'tech/a.md', label: 'a', kind: 'note' as const, group: 'tech', degree: 1 },
        { id: 'tagged-only.md', label: 'tagged-only', kind: 'note' as const, group: '', degree: 1 },
        { id: 'bare.md', label: 'bare', kind: 'note' as const, group: '', degree: 0 },
        { id: 'tag:ops', label: '#ops', kind: 'tag' as const, group: '', degree: 2 },
      ],
      edges: [
        { source: 'tech/a.md', target: 'tag:ops', kind: 'tag' as const },
        { source: 'tagged-only.md', target: 'tag:ops', kind: 'tag' as const },
      ],
    }

    // 1. 全局图谱：开启「标签节点」后写入 localStorage，重新挂载仍保留开启态
    let root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(GlobalGraphView, {
            graph: sampleGraph,
            graphError: null,
            onRetryGraph: () => {},
            theme: 'dark',
            activeNotePath: null,
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '3 节点 · 0 连线')

      await act(async () => {
        container.querySelector<HTMLButtonElement>('#btn-graph-settings')?.click()
      })
      const tagCheckbox = [...container.querySelectorAll<HTMLLabelElement>('.graph-toggle-row')]
        .find((el) => el.textContent?.includes('标签节点'))
        ?.querySelector<HTMLInputElement>('input')
      assert.ok(tagCheckbox)
      await act(async () => {
        tagCheckbox.click()
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '4 节点 · 2 连线')
      assert.equal(dom.window.localStorage.getItem('obsidian-preview-graph-show-tags'), '1')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }

    root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(GlobalGraphView, {
            graph: sampleGraph,
            graphError: null,
            onRetryGraph: () => {},
            theme: 'dark',
            activeNotePath: null,
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      assert.equal(
        container.querySelector('#graph-stats')?.textContent,
        '4 节点 · 2 连线',
        '重新挂载全局图谱应从 localStorage 恢复标签节点开启状态',
      )

      // 触发无命中搜索后点「重置筛选」，应保留已持久化的标签节点偏好不被误清
      const searchInput = container.querySelector<HTMLInputElement>('#graph-search-input')
      assert.ok(searchInput)
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          dom.window.HTMLInputElement.prototype,
          'value',
        )?.set
        setter?.call(searchInput, 'no-such-node-xyz')
        searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      const resetBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('重置筛选'),
      )
      assert.ok(resetBtn)
      await act(async () => {
        resetBtn.click()
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '4 节点 · 2 连线')
      assert.equal(dom.window.localStorage.getItem('obsidian-preview-graph-show-tags'), '1')

      // 显式取消勾选「标签节点」，持久化为 '0'
      await act(async () => {
        container.querySelector<HTMLButtonElement>('#btn-graph-settings')?.click()
      })
      const tagCheckbox = [...container.querySelectorAll<HTMLLabelElement>('.graph-toggle-row')]
        .find((el) => el.textContent?.includes('标签节点'))
        ?.querySelector<HTMLInputElement>('input')
      assert.ok(tagCheckbox)
      await act(async () => {
        tagCheckbox.click()
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '3 节点 · 0 连线')
      assert.equal(dom.window.localStorage.getItem('obsidian-preview-graph-show-tags'), '0')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }

    // 再次重新挂载，应保持关闭状态
    root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(GlobalGraphView, {
            graph: sampleGraph,
            graphError: null,
            onRetryGraph: () => {},
            theme: 'dark',
            activeNotePath: null,
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      assert.equal(container.querySelector('#graph-stats')?.textContent, '3 节点 · 0 连线')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }

    // 2. 局部图谱：仅靠标签关联的笔记默认无画布，点 `#` 开关后挂载画布并持久化，重新挂载仍保持开启
    root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: false,
            headings: [],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'tagged-only.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      assert.equal(container.querySelector('#local-graph-panel canvas'), null)
      assert.match(container.querySelector('#local-graph-panel')?.textContent ?? '', /暂无关联笔记/)

      const tagBtn = container.querySelector<HTMLButtonElement>('.local-tag-btn')
      assert.ok(tagBtn)
      assert.equal(tagBtn.getAttribute('aria-pressed'), 'false')
      assert.equal(tagBtn.getAttribute('aria-label'), '显示标签关联')
      await act(async () => {
        tagBtn.click()
      })
      assert.equal(tagBtn.getAttribute('aria-pressed'), 'true')
      assert.equal(tagBtn.getAttribute('aria-label'), '显示标签关联')
      assert.ok(container.querySelector('#local-graph-panel canvas'))
      assert.equal(dom.window.localStorage.getItem('obsidian-preview-local-graph-show-tags'), '1')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }

    root = createRoot(container)
    try {
      // 开启标签关联后，既无双链也无标签的笔记显示「暂无关联笔记或标签」
      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: false,
            headings: [],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'bare.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      assert.match(
        container.querySelector('#local-graph-panel')?.textContent ?? '',
        /暂无关联笔记或标签/,
      )

      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: false,
            headings: [],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'tagged-only.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      const tagBtn = container.querySelector<HTMLButtonElement>('.local-tag-btn')
      assert.equal(tagBtn?.getAttribute('aria-pressed'), 'true')
      assert.ok(
        container.querySelector('#local-graph-panel canvas'),
        '重新挂载局部图谱应从 localStorage 恢复标签关联开启状态',
      )
      await act(async () => {
        tagBtn?.click()
      })
      assert.equal(tagBtn?.getAttribute('aria-pressed'), 'false')
      assert.equal(container.querySelector('#local-graph-panel canvas'), null)
      assert.equal(dom.window.localStorage.getItem('obsidian-preview-local-graph-show-tags'), '0')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }

    // 再次重新挂载，应保持关闭状态
    root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(TocSidebar, {
            collapsed: false,
            headings: [],
            activeHeadingId: null,
            onJumpToHeading: () => {},
            currentPath: 'tagged-only.md',
            graph: sampleGraph,
            graphError: null,
            theme: 'dark',
            onOpenGlobalGraph: () => {},
          }),
        )
      })
      const tagBtn = container.querySelector<HTMLButtonElement>('.local-tag-btn')
      assert.equal(tagBtn?.getAttribute('aria-pressed'), 'false')
      assert.equal(container.querySelector('#local-graph-panel canvas'), null)
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
})

test('GraphCanvas 在 React StrictMode 双挂载后正确重置 rafRef，动画循环不卡死', async () => {
  await withJsdom(async (dom, createRoot) => {
    const prevRaf = globalThis.requestAnimationFrame
    const prevCancel = globalThis.cancelAnimationFrame
    let nextId = 1
    const scheduled: number[] = []
    const cancelled: number[] = []
    globalThis.requestAnimationFrame = () => {
      const id = nextId++
      scheduled.push(id)
      return id
    }
    globalThis.cancelAnimationFrame = (id: number) => {
      cancelled.push(id)
    }

    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(
            React.StrictMode,
            null,
            React.createElement(GraphCanvas, {
              graph: {
                nodes: [
                  { id: 'a.md', label: 'a', kind: 'note', group: '', degree: 1 },
                  { id: 'b.md', label: 'b', kind: 'note', group: '', degree: 1 },
                ],
                edges: [{ source: 'a.md', target: 'b.md', kind: 'wikilink' }],
              },
              allGroups: [],
              theme: 'dark',
              variant: 'global',
              onSelectNode: () => {},
            }),
          ),
        )
      })
      // StrictMode 挂载→卸载→重挂载：首轮 RAF 被取消，次轮必须成功重新调度 RAF（>= 2 次）
      assert.ok(cancelled.length >= 1, 'StrictMode cleanup 应取消首轮 RAF')
      assert.ok(
        scheduled.length >= 2,
        `重挂载后 rafRef 必须已重置并重新调度 RAF，实际 scheduled=${scheduled.length}`,
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
      globalThis.requestAnimationFrame = prevRaf
      globalThis.cancelAnimationFrame = prevCancel
    }
  })
})

test('GlobalGraphView 搜索瞬时 0 命中时保留 GraphCanvas 挂载并叠加空状态覆层', async () => {
  await withJsdom(async (dom, createRoot) => {
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(GlobalGraphView, {
            graph: {
              nodes: [{ id: 'a.md', label: 'alpha', kind: 'note', group: '', degree: 0 }],
              edges: [],
            },
            graphError: null,
            onRetryGraph: () => {},
            theme: 'dark',
            activeNotePath: null,
            onOpenNote: () => {},
            onOpenTag: () => {},
          }),
        )
      })
      const canvasBefore = container.querySelector('canvas.graph-canvas')
      assert.ok(canvasBefore)

      const input = container.querySelector<HTMLInputElement>('#graph-search-input')!
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          dom.window.HTMLInputElement.prototype,
          'value',
        )?.set
        setter?.call(input, 'no-match-zzz')
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      assert.ok(container.querySelector('.graph-stage-empty-overlay'), '应展示空状态覆层')
      assert.equal(
        container.querySelector('canvas.graph-canvas'),
        canvasBefore,
        '0 命中时不得卸载重建 canvas 节点',
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
})

test('buildVaultGraph 默认排除归档，includeArchived=true 时归档节点 group 为空且带 archived 标记，双视图 ETag 独立', () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/a.md', '# A\n#active-tag\n引用 [[b]]\n')
    sb.write('技术/b.md', '# B\n')
    sb.write('Archive/技术/old.md', '# Old\n#archived-tag\n引用 [[a]]\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }

    const activeGraph = buildVaultGraph(ctx)
    assert.deepEqual(
      activeGraph.nodes.filter((n) => n.kind === 'note').map((n) => n.id),
      ['技术/a.md', '技术/b.md'],
    )
    assert.equal(
      activeGraph.nodes.some((n) => n.id === 'tag:archived-tag'),
      false,
    )
    assert.equal('archived' in activeGraph.nodes[0], false)

    const allGraph = buildVaultGraph(ctx, { includeArchived: true })
    const oldNode = allGraph.nodes.find((n) => n.id === 'Archive/技术/old.md')
    assert.ok(oldNode, 'includeArchived=true 应包含归档节点')
    assert.equal(oldNode.archived, true)
    assert.equal(oldNode.group, '', '归档节点 group 必须为空串，避免挤乱活跃目录调色板')
    assert.equal(
      allGraph.nodes.find((n) => n.id === '技术/a.md')?.group,
      '技术',
      '活跃节点分组不变',
    )
    assert.equal(
      allGraph.nodes.some((n) => n.id === 'tag:archived-tag'),
      true,
    )

    const serActive = buildVaultGraphSerialized(ctx)
    const serAll = buildVaultGraphSerialized(ctx, { includeArchived: true })
    assert.notEqual(serActive.etag, serAll.etag)
    assert.equal(buildVaultGraphSerialized(ctx).etag, serActive.etag)
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})
