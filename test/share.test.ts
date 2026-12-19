import assert from 'node:assert/strict'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { portOf, startHttpServer } from '../src/http.ts'
import { resetNoteIndexCache } from '../src/note-index.ts'
import {
  collectAllowedShareAssets,
  getAllowedShareAssets,
  resolveShareToken,
  shareTokenOf,
} from '../src/share.ts'
import { resetAssetNameCache } from '../src/web.ts'
import { NoteView } from '../web/src/components/NoteView.tsx'
import { ShareView } from '../web/src/components/ShareView.tsx'
import { renderMarkdown } from '../web/src/markdown.ts'
import { makeSandbox } from './helpers.ts'

async function withServer(
  opts: Omit<Parameters<typeof startHttpServer>[0], 'port'>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = await startHttpServer({ ...opts, port: 0, host: '127.0.0.1', audit: false })
  try {
    await run(`http://127.0.0.1:${portOf(server)}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    resetNoteIndexCache()
    resetAssetNameCache()
  }
}

function makeFakeWebDir(root: string): string {
  const webDir = join(root, 'fake-web')
  mkdirSync(join(webDir, 'share', 'assets'), { recursive: true })
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Main</title>', 'utf8')
  writeFileSync(join(webDir, 'share', 'share.html'), '<!doctype html><title>Share</title>', 'utf8')
  writeFileSync(
    join(webDir, 'share', 'assets', 'share-abcd1234.js'),
    'console.log("share")',
    'utf8',
  )
  return webDir
}

test('shareTokenOf 与 resolveShareToken：稳定 32 位 hex、支持归档、随变更/轮换失效', () => {
  const sb = makeSandbox()
  try {
    sb.write('docs/hello.md', '# Hello')
    sb.write('Archive/old.md', '# Old')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const secret = 'test-secret-alpha'

    const t1 = shareTokenOf('docs/hello.md', secret)
    const t2 = shareTokenOf('docs/hello.md', secret)
    assert.equal(t1, t2)
    assert.match(t1, /^[a-f0-9]{32}$/)
    assert.notEqual(t1, shareTokenOf('docs/other.md', secret))
    assert.notEqual(t1, shareTokenOf('docs/hello.md', 'test-secret-beta'))

    assert.equal(resolveShareToken(ctx, secret, t1), 'docs/hello.md')
    const archiveToken = shareTokenOf('Archive/old.md', secret)
    assert.equal(resolveShareToken(ctx, secret, archiveToken), 'Archive/old.md')
    assert.equal(resolveShareToken(ctx, secret, 'not-a-valid-token'), null)
    assert.equal(resolveShareToken(ctx, 'test-secret-beta', t1), null)

    rmSync(join(sb.vault, 'docs/hello.md'))
    assert.equal(resolveShareToken(ctx, secret, t1), null)
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})

test('collectAllowedShareAssets：仅收集 Markdown/Obsidian 语法显式引用的图片', () => {
  const md = [
    '---',
    'cover: secret-cover.png',
    '---',
    '![[bare.png|300]]',
    '![[assets/sub.jpg]]',
    '![[./local.webp]]',
    '![alt](./md-img.png)',
    '![alt](../shared/up%20img.png)',
    '![alt](https://example.com/ext.png)',
    '![[OtherNote]]',
    '![see ![[fake.png]]](./real.png)',
    '<img src="/api/asset?name=raw-html.png">',
  ].join('\n')

  const allowed = collectAllowedShareAssets(md, 'notes/post.md')
  assert.deepEqual([...allowed.names].sort(), ['bare.png'])
  assert.deepEqual([...allowed.paths].sort(), [
    'assets/sub.jpg',
    'notes/local.webp',
    'notes/md-img.png',
    'notes/real.png',
    'shared/up img.png',
  ])
})

test('getAllowedShareAssets 按 revision 缓存，并在笔记改动后自动失效', () => {
  const sb = makeSandbox()
  try {
    sb.write('post.md', '![[first.png]]')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const a1 = getAllowedShareAssets(ctx, 'post.md')
    const a2 = getAllowedShareAssets(ctx, 'post.md')
    assert.ok(a1)
    assert.equal(a1, a2)
    assert.deepEqual([...a1.names], ['first.png'])

    sb.write('post.md', '![[second.png]]')
    const a3 = getAllowedShareAssets(ctx, 'post.md')
    assert.ok(a3)
    assert.notEqual(a3, a1)
    assert.deepEqual([...a3.names], ['second.png'])
    assert.equal(getAllowedShareAssets(ctx, 'missing.md'), null)
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})

test('未配置 SHARE_SECRET 时彻底禁用分享路由与按钮开关', async () => {
  const sb = makeSandbox()
  try {
    sb.write('hello.md', '# Hello')
    const webDir = makeFakeWebDir(sb.root)
    await withServer({ root: sb.vault, snapshots: sb.snapshots, webDir }, async (base) => {
      const notesRes = await fetch(`${base}/api/notes`)
      assert.equal(notesRes.status, 200)
      const notesBody = (await notesRes.json()) as { shareEnabled: boolean }
      assert.equal(notesBody.shareEnabled, false)

      const linkRes = await fetch(`${base}/api/share-link?path=hello.md`)
      assert.equal(linkRes.status, 404)

      const token = shareTokenOf('hello.md', 'any-secret')
      for (const p of ['/share', '/share/', `/share/${token}`, `/share/${token}/note`]) {
        const res = await fetch(`${base}${p}`)
        assert.equal(res.status, 404, p)
      }
    })
  } finally {
    sb.cleanup()
  }
})

test('已配置 SHARE_SECRET：端到端验证 /api/share-link、脱敏正文、ETag 304 与图片白名单隔离', async () => {
  const sb = makeSandbox()
  try {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    mkdirSync(join(sb.vault, 'posts', 'img'), { recursive: true })
    mkdirSync(join(sb.vault, 'shared'), { recursive: true })
    writeFileSync(join(sb.vault, 'shared', 'bare.png'), pngBytes)
    writeFileSync(join(sb.vault, 'shared', 'secret.png'), pngBytes)
    writeFileSync(join(sb.vault, 'posts', 'img', 'rel.png'), pngBytes)
    writeFileSync(join(sb.vault, 'shared', 'wiki.png'), pngBytes)
    writeFileSync(join(sb.vault, 'shared', 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    symlinkSync(join(sb.vault, 'shared', 'secret.png'), join(sb.vault, 'posts', 'link.png'))

    sb.write(
      'posts/hello.md',
      [
        '---',
        'secret_key: top-secret-value',
        'tags:',
        '  - private-tag',
        '---',
        '# 正文标题',
        '',
        '![[bare.png]]',
        '![[shared/wiki.png]]',
        '![[shared/icon.svg]]',
        '![rel](./img/rel.png)',
        '![badlink](./link.png)',
      ].join('\n'),
    )
    sb.write('posts/other.md', '# Other')

    const webDir = makeFakeWebDir(sb.root)
    const secret = 'my-super-secret'

    await withServer(
      { root: sb.vault, snapshots: sb.snapshots, webDir, shareSecret: secret },
      async (base) => {
        const notesRes = await fetch(`${base}/api/notes`)
        const notesBody = (await notesRes.json()) as { shareEnabled: boolean }
        assert.equal(notesBody.shareEnabled, true)

        assert.equal((await fetch(`${base}/api/share-link`)).status, 400)
        assert.equal((await fetch(`${base}/api/share-link?path=../etc/passwd`)).status, 400)
        assert.equal((await fetch(`${base}/api/share-link?path=missing.md`)).status, 404)
        for (const badPath of [
          '/share',
          '/share/',
          '/share/invalid',
          `/share/${'0'.repeat(32)}/extra`,
        ]) {
          const badRes = await fetch(`${base}${badPath}`)
          assert.equal(badRes.status, 404, badPath)
          assert.equal(badRes.headers.get('referrer-policy'), 'no-referrer', badPath)
          assert.equal(badRes.headers.get('x-robots-tag'), 'noindex, nofollow', badPath)
        }

        const linkRes = await fetch(`${base}/api/share-link?path=posts/hello.md`)
        assert.equal(linkRes.status, 200)
        const { token, urlPath } = (await linkRes.json()) as { token: string; urlPath: string }
        assert.match(token, /^[a-f0-9]{32}$/)
        assert.equal(urlPath, `/share/${token}`)

        // 大小写不敏感 FS 下非规范大小写路径也归一化到同一令牌（大小写敏感 FS 返回 404）
        const upperLinkRes = await fetch(`${base}/api/share-link?path=POSTS/HELLO.MD`)
        if (upperLinkRes.status === 200) {
          const upperBody = (await upperLinkRes.json()) as { token: string }
          assert.equal(upperBody.token, token)
        } else {
          assert.equal(upperLinkRes.status, 404)
        }

        // 未知 token 返 404 且带安全响应头
        const missingTokenRes = await fetch(`${base}/share/${'0'.repeat(32)}`)
        assert.equal(missingTokenRes.status, 404)
        assert.equal(missingTokenRes.headers.get('referrer-policy'), 'no-referrer')
        assert.equal(missingTokenRes.headers.get('x-robots-tag'), 'noindex, nofollow')

        // 分享 HTML 页（含尾斜杠兼容）与专属静态资源
        for (const p of [`/share/${token}`, `/share/${token}/`]) {
          const pageRes = await fetch(`${base}${p}`)
          assert.equal(pageRes.status, 200, p)
          assert.match(await pageRes.text(), /Share/)
          assert.equal(pageRes.headers.get('referrer-policy'), 'no-referrer', p)
          assert.equal(pageRes.headers.get('x-robots-tag'), 'noindex, nofollow', p)
        }

        const assetJsRes = await fetch(`${base}/share/assets/share-abcd1234.js`)
        assert.equal(assetJsRes.status, 200)
        assert.equal(assetJsRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')
        assert.equal(assetJsRes.headers.get('referrer-policy'), 'no-referrer')

        assert.equal((await fetch(`${base}/share/assets/..%2Findex.html`)).status, 400)
        const methodErrRes = await fetch(`${base}/share/${token}/note`, { method: 'POST' })
        assert.equal(methodErrRes.status, 405)
        assert.equal(methodErrRes.headers.get('referrer-policy'), 'no-referrer')
        assert.equal(methodErrRes.headers.get('x-robots-tag'), 'noindex, nofollow')

        // /share/<token>/note：不含 path 与 frontmatter
        const noteRes = await fetch(`${base}/share/${token}/note`)
        assert.equal(noteRes.status, 200)
        assert.equal(noteRes.headers.get('referrer-policy'), 'no-referrer')
        assert.equal(noteRes.headers.get('x-robots-tag'), 'noindex, nofollow')
        const noteBody = (await noteRes.json()) as Record<string, unknown>
        assert.deepEqual(Object.keys(noteBody).sort(), ['content', 'etag', 'title'])
        assert.equal(noteBody.title, 'hello')
        assert.ok(!String(noteBody.content).includes('top-secret-value'))
        assert.ok(!String(noteBody.content).includes('private-tag'))
        assert.ok(String(noteBody.content).includes('# 正文标题'))

        const notModRes = await fetch(`${base}/share/${token}/note`, {
          headers: { 'If-None-Match': `"${String(noteBody.etag)}"` },
        })
        assert.equal(notModRes.status, 304)
        assert.equal(notModRes.headers.get('referrer-policy'), 'no-referrer')

        // 允许正文引用的图片
        const bareRes = await fetch(`${base}/share/${token}/asset?name=bare.png`)
        assert.equal(bareRes.status, 200)
        assert.equal(bareRes.headers.get('referrer-policy'), 'no-referrer')
        assert.deepEqual(Buffer.from(await bareRes.arrayBuffer()), pngBytes)

        const wikiRes = await fetch(
          `${base}/share/${token}/asset?kind=wiki&path=${encodeURIComponent('shared/wiki.png')}`,
        )
        assert.equal(wikiRes.status, 200)

        const mdImgRes = await fetch(
          `${base}/share/${token}/asset?kind=md&path=${encodeURIComponent('./img/rel.png')}`,
        )
        assert.equal(mdImgRes.status, 200)

        const svgRes = await fetch(
          `${base}/share/${token}/asset?kind=wiki&path=${encodeURIComponent('shared/icon.svg')}`,
        )
        assert.equal(svgRes.status, 200)
        assert.match(svgRes.headers.get('content-security-policy') ?? '', /sandbox/)

        // 拒绝未引用图片、其他笔记、越界路径与软链
        assert.equal((await fetch(`${base}/share/${token}/asset?name=secret.png`)).status, 404)
        assert.equal(
          (
            await fetch(
              `${base}/share/${token}/asset?kind=md&path=${encodeURIComponent('../shared/secret.png')}`,
            )
          ).status,
          404,
        )
        assert.equal(
          (
            await fetch(
              `${base}/share/${token}/asset?kind=md&path=${encodeURIComponent('./other.md')}`,
            )
          ).status,
          404,
        )
        assert.equal(
          (
            await fetch(
              `${base}/share/${token}/asset?kind=md&path=${encodeURIComponent('./link.png')}`,
            )
          ).status,
          404,
        )
        assert.equal((await fetch(`${base}/share/${token}/asset`)).status, 400)
        assert.equal((await fetch(`${base}/share/${token}/asset?name=a/b.png`)).status, 400)
      },
    )

    // 轮换 secret 后旧 token 立即失效
    const oldToken = shareTokenOf('posts/hello.md', secret)
    await withServer(
      { root: sb.vault, snapshots: sb.snapshots, webDir, shareSecret: 'rotated-secret' },
      async (base) => {
        assert.equal((await fetch(`${base}/share/${oldToken}`)).status, 404)
        assert.equal((await fetch(`${base}/share/${oldToken}/note`)).status, 404)
      },
    )
  } finally {
    sb.cleanup()
  }
})

test('renderMarkdown shareMode：双链与标签降级为纯文本，图片改写且消毒越界 img/attr', () => {
  const dom = new JSDOM('<!doctype html>')
  const prevWindow = globalThis.window
  globalThis.window = dom.window as unknown as Window & typeof globalThis
  try {
    const token = 'a'.repeat(32)
    const { html } = renderMarkdown(
      [
        '参考 [[秘密笔记|别名]] 和 ![[嵌入笔记]] 与 [相对](./other.md) #私密标签',
        '![[bare.png]]',
        '![[./sub/w.png]]',
        '![alt](../up.png)',
        '![ext](https://example.com/ok.png)',
        '<img src="/api/asset?name=steal.png">',
        '<img src="./unprocessed.png">',
        '<img src="https://example.com/raw.png" srcset="/api/asset?name=steal2.png 2x">',
        `<img src="/share/${token}/asset?name=bare.png">`,
        '<picture><source srcset="/api/asset?name=s.png" src="/api/asset?name=s2.png"></picture>',
        '<video src="/api/asset?name=v.mp4" poster="/api/asset?name=p.png"></video>',
        '<audio src="/api/asset?name=a.mp3"></audio>',
        '<svg><image href="/api/asset?name=svg.png" xlink:href="/api/asset?name=svg2.png"></image></svg>',
        '<a href="/?note=secret.md">in-app</a>',
        '<a href="./other.md">rel</a>',
        '<a href="#section">anchor</a>',
        '<a href="https://example.com" target="_blank" data-note-path="x.md" data-tag="y">ext</a>',
      ].join('\n\n'),
      { notePaths: ['秘密笔记.md'], shareMode: { token } },
    )

    const doc = new JSDOM(html).window.document
    assert.equal(doc.querySelectorAll('[data-note-path]').length, 0)
    assert.equal(doc.querySelectorAll('[data-tag]').length, 0)
    assert.equal(doc.querySelectorAll('a.wikilink, a.tag-pill').length, 0)
    assert.equal(doc.querySelectorAll('.share-wikilink').length, 3)
    assert.equal(doc.querySelectorAll('.share-tag').length, 1)

    const imgs = [...doc.querySelectorAll('img')].map((el) => ({
      src: el.getAttribute('src'),
      srcset: el.getAttribute('srcset'),
    }))
    assert.deepEqual(imgs, [
      { src: `/share/${token}/asset?name=bare.png`, srcset: null },
      { src: `/share/${token}/asset?kind=wiki&path=.%2Fsub%2Fw.png`, srcset: null },
      { src: `/share/${token}/asset?kind=md&path=..%2Fup.png`, srcset: null },
      { src: 'https://example.com/ok.png', srcset: null },
      { src: null, srcset: null },
      { src: null, srcset: null },
      { src: 'https://example.com/raw.png', srcset: null },
      { src: `/share/${token}/asset?name=bare.png`, srcset: null },
    ])

    const source = doc.querySelector('source')
    if (source) {
      assert.equal(source.getAttribute('srcset'), null)
      assert.equal(source.getAttribute('src'), null)
    }
    const video = doc.querySelector('video')
    if (video) {
      assert.equal(video.getAttribute('src'), null)
      assert.equal(video.getAttribute('poster'), null)
    }
    const audio = doc.querySelector('audio')
    if (audio) assert.equal(audio.getAttribute('src'), null)
    const svgImg = doc.querySelector('svg image')
    if (svgImg) {
      assert.equal(svgImg.getAttribute('href'), null)
      assert.equal(svgImg.getAttribute('xlink:href'), null)
    }

    const anchors = [...doc.querySelectorAll('a')].map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
      rel: a.getAttribute('rel'),
    }))
    assert.deepEqual(anchors, [
      { text: 'in-app', href: null, rel: null },
      { text: 'rel', href: null, rel: null },
      { text: 'anchor', href: '#section', rel: null },
      { text: 'ext', href: 'https://example.com', rel: 'noopener noreferrer' },
    ])
  } finally {
    globalThis.window = prevWindow
  }
})

async function withShareJsdom(
  url: string,
  fn: (dom: JSDOM, createRoot: typeof import('react-dom/client').createRoot) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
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
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    dom.window.close()
  }
}

test('ShareView 组件：正常渲染与 #hash 锚点定位、404 与错误重试流', async () => {
  const token = 'b'.repeat(32)
  const prevFetch = globalThis.fetch
  try {
    await withShareJsdom(
      `http://127.0.0.1/share/${token}#second-section`,
      async (dom, createRoot) => {
        const scrolled: string[] = []
        const origScroll = dom.window.HTMLElement.prototype.scrollIntoView
        dom.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
          scrolled.push(this.id)
          origScroll.call(this)
        }

        globalThis.fetch = async (input) => {
          const url = String(input)
          assert.equal(url, `/share/${token}/note`)
          return new Response(
            JSON.stringify({
              title: 'demo',
              etag: 'etag1',
              content: '## First\n\n[[Secret]] #tag\n\n### Second Section\n\nText',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        const root = createRoot(dom.window.document.getElementById('root')!)
        try {
          await act(async () => {
            root.render(React.createElement(ShareView))
          })
          await act(async () => {
            await new Promise((r) => setTimeout(r, 10))
          })

          assert.equal(dom.window.document.getElementById('note-title')?.textContent, 'demo')
          assert.equal(dom.window.document.querySelectorAll('.share-wikilink').length, 1)
          assert.equal(dom.window.document.querySelectorAll('.share-tag').length, 1)
          const tocItems = [...dom.window.document.querySelectorAll<HTMLButtonElement>('.toc-item')]
          assert.equal(tocItems.length, 2)
          // minLevel=2，首个 H2 缩进 8px，H3 缩进 20px，且附 title
          assert.equal(tocItems[0].style.paddingLeft, '8px')
          assert.equal(tocItems[0].getAttribute('title'), 'First')
          assert.equal(tocItems[1].style.paddingLeft, '20px')
          assert.ok(scrolled.includes('second-section'))
          assert.ok(tocItems[1].classList.contains('is-active'))
        } finally {
          await act(async () => root.unmount())
        }
      },
    )

    // 404 与 500 -> 重试恢复
    await withShareJsdom(`http://127.0.0.1/share/${token}`, async (dom, createRoot) => {
      globalThis.fetch = async () => new Response('not found', { status: 404 })
      const root = createRoot(dom.window.document.getElementById('root')!)
      try {
        await act(async () => {
          root.render(React.createElement(ShareView))
        })
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.match(dom.window.document.body.textContent ?? '', /链接不存在或已失效/)
      } finally {
        await act(async () => root.unmount())
      }
    })

    await withShareJsdom(`http://127.0.0.1/share/${token}`, async (dom, createRoot) => {
      let attempt = 0
      globalThis.fetch = async () => {
        attempt += 1
        if (attempt === 1) return new Response('err', { status: 500 })
        return new Response(
          JSON.stringify({ title: 'recovered', etag: 'e2', content: 'ok body' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const root = createRoot(dom.window.document.getElementById('root')!)
      try {
        await act(async () => {
          root.render(React.createElement(ShareView))
        })
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        const retryBtn = dom.window.document.querySelector<HTMLButtonElement>('.text-btn')
        assert.ok(retryBtn)
        await act(async () => {
          retryBtn.click()
        })
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.equal(dom.window.document.getElementById('note-title')?.textContent, 'recovered')
      } finally {
        await act(async () => root.unmount())
      }
    })
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('NoteView 分享按钮：受 shareEnabled 控制、支持复制且切笔记时丢弃过期响应', async () => {
  const prevFetch = globalThis.fetch
  try {
    await withShareJsdom('http://127.0.0.1/?note=a.md', async (dom, createRoot) => {
      const copied: string[] = []
      Object.defineProperty(dom.window.navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            copied.push(text)
          },
        },
        configurable: true,
      })

      let resolveA: ((res: Response) => void) | null = null
      let callCountA = 0
      globalThis.fetch = (input) => {
        const url = String(input)
        if (url.includes('path=a.md')) {
          callCountA += 1
          if (callCountA === 1) {
            return Promise.reject(new Error('prefetch fail'))
          }
          return new Promise<Response>((resolve) => {
            resolveA = resolve
          })
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ token: '2'.repeat(32), urlPath: `/share/${'2'.repeat(32)}` }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }

      const makeProps = (path: string, shareEnabled: boolean) => ({
        notes: [],
        notesError: null,
        onRetryNotes: () => {},
        viewMode: 'note' as const,
        currentPath: path,
        note: {
          path,
          etag: 'e',
          size: 10,
          totalLines: 1,
          content: 'hi',
          frontmatter: {},
          outline: [],
        },
        noteError: null,
        onRetryNote: () => {},
        backlinks: [],
        backlinksError: null,
        onRetryBacklinks: () => {},
        graph: null,
        graphError: null,
        onRetryGraph: () => {},
        theme: 'dark' as const,
        renderedHtml: '<p>hi</p>',
        frontmatterHighlight: null,
        syncStatus: 'live' as const,
        syncTime: '',
        readerScrollRef: React.createRef<HTMLElement | null>(),
        articleContentRef: React.createRef<HTMLDivElement | null>(),
        onScroll: () => {},
        shareEnabled,
        onToggleLeft: () => {},
        onToggleRight: () => {},
        onToggleGraph: () => {},
        onToggleTheme: () => {},
        onGoHome: () => {},
        onOpenNote: () => {},
        onOpenTag: () => {},
      })

      const root = createRoot(dom.window.document.getElementById('root')!)
      try {
        // shareEnabled=false 时隐藏分享按钮
        await act(async () => {
          root.render(React.createElement(NoteView, makeProps('a.md', false)))
        })
        assert.equal(dom.window.document.getElementById('btn-share'), null)

        // 打开 a.md（预取失败），点击按钮发起兜底请求，随后在响应到达前切到 b.md
        await act(async () => {
          root.render(React.createElement(NoteView, makeProps('a.md', true)))
        })
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
        const btnA = dom.window.document.getElementById('btn-share')!
        assert.ok(btnA)
        await act(async () => {
          btnA.click()
        })
        assert.ok(resolveA, '应发起 a.md 的兜底分享请求')

        await act(async () => {
          root.render(React.createElement(NoteView, makeProps('b.md', true)))
        })
        await act(async () => {
          resolveA!(
            new Response(
              JSON.stringify({ token: '1'.repeat(32), urlPath: `/share/${'1'.repeat(32)}` }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          )
          await new Promise((r) => setTimeout(r, 10))
        })
        // 过期响应不得复制 a.md 或改变 b.md 按钮状态
        assert.equal(copied.length, 0)
        assert.equal(
          dom.window.document.getElementById('btn-share')?.classList.contains('is-copied'),
          false,
        )

        // 点击 b.md 正常复制
        await act(async () => {
          dom.window.document.getElementById('btn-share')!.click()
          await new Promise((r) => setTimeout(r, 10))
        })
        assert.deepEqual(copied, [`http://127.0.0.1/share/${'2'.repeat(32)}`])
        assert.equal(
          dom.window.document.getElementById('btn-share')?.classList.contains('is-copied'),
          true,
        )
      } finally {
        await act(async () => root.unmount())
      }
    })
  } finally {
    globalThis.fetch = prevFetch
  }
})
