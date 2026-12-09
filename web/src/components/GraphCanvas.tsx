import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  computeFitView,
  DEFAULT_GLOBAL_FORCES,
  DEFAULT_LOCAL_FORCES,
  ForceSimulation,
  getGroupColor,
  type FilteredGraph,
  type FilteredGraphNode,
  type ForceParams,
  type GraphViewport,
  type SimNode,
} from '../graphLayout.ts'

export interface GraphCanvasProps {
  graph: FilteredGraph
  allGroups: readonly string[]
  theme: 'dark' | 'light'
  variant: 'global' | 'local'
  /** 当前阅读中的笔记 id（高亮光环标识） */
  activeNodeId?: string | null
  /** 局部图谱中心节点 id（强定锚居中） */
  centerNodeId?: string | null
  /** 图例悬停/选中时高亮特定目录分组 */
  highlightGroup?: string | null
  showArrows?: boolean
  forces?: ForceParams
  /** 递增以触发平滑适应画布 */
  fitSeq?: number
  /** 递增以触发完全重新布局 */
  relayoutSeq?: number
  onSelectNode: (node: FilteredGraphNode) => void
  onHoverNode?: (node: FilteredGraphNode | null) => void
  ariaLabel?: string
}

interface PaletteTokens {
  dotGrid: string
  edgeNormal: string
  edgeDim: string
  edgeActive: string
  edgeTag: string
  unresolvedFill: string
  unresolvedStroke: string
  tagColor: string
  accent: string
  accentGlow: string
  text: string
  textMuted: string
  pillBg: string
  pillBorder: string
  nodeStroke: string
}

function paletteForTheme(theme: 'dark' | 'light'): PaletteTokens {
  if (theme === 'light') {
    return {
      dotGrid: 'rgba(15, 23, 42, 0.065)',
      edgeNormal: 'rgba(100, 116, 139, 0.28)',
      edgeDim: 'rgba(100, 116, 139, 0.08)',
      edgeActive: 'rgba(108, 92, 231, 0.82)',
      edgeTag: 'rgba(13, 148, 136, 0.28)',
      unresolvedFill: 'rgba(148, 163, 184, 0.18)',
      unresolvedStroke: 'rgba(100, 116, 139, 0.6)',
      tagColor: '#0d9488',
      accent: '#6c5ce7',
      accentGlow: 'rgba(108, 92, 231, 0.24)',
      text: '#1f2328',
      textMuted: 'rgba(31, 35, 40, 0.72)',
      pillBg: 'rgba(255, 255, 255, 0.92)',
      pillBorder: 'rgba(15, 23, 42, 0.14)',
      nodeStroke: '#ffffff',
    }
  }
  return {
    dotGrid: 'rgba(255, 255, 255, 0.055)',
    edgeNormal: 'rgba(161, 161, 170, 0.24)',
    edgeDim: 'rgba(161, 161, 170, 0.06)',
    edgeActive: 'rgba(155, 140, 255, 0.85)',
    edgeTag: 'rgba(45, 212, 191, 0.26)',
    unresolvedFill: 'rgba(113, 113, 122, 0.18)',
    unresolvedStroke: 'rgba(161, 161, 170, 0.55)',
    tagColor: '#2dd4bf',
    accent: '#9b8cff',
    accentGlow: 'rgba(155, 140, 255, 0.28)',
    text: '#e4e4e7',
    textMuted: 'rgba(228, 228, 231, 0.72)',
    pillBg: 'rgba(24, 24, 28, 0.9)',
    pillBorder: 'rgba(255, 255, 255, 0.14)',
    nodeStroke: '#18181b',
  }
}

function truncateLabel(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen - 1)}…`
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function drawDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  ctx.beginPath()
  ctx.moveTo(x, y - r * 1.15)
  ctx.lineTo(x + r * 1.15, y)
  ctx.lineTo(x, y + r * 1.15)
  ctx.lineTo(x - r * 1.15, y)
  ctx.closePath()
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h - rad)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  ctx.lineTo(x + rad, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad)
  ctx.lineTo(x, y + rad)
  ctx.quadraticCurveTo(x, y, x + rad, y)
  ctx.closePath()
}

export function GraphCanvas({
  graph,
  allGroups,
  theme,
  variant,
  activeNodeId = null,
  centerNodeId = null,
  highlightGroup = null,
  showArrows = false,
  forces,
  fitSeq = 0,
  relayoutSeq = 0,
  onSelectNode,
  onHoverNode,
  ariaLabel,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const isLocal = variant === 'local'
  const effectiveForces = useMemo(
    () => forces ?? (isLocal ? DEFAULT_LOCAL_FORCES : DEFAULT_GLOBAL_FORCES),
    [forces, isLocal],
  )

  // 惰性初始化模拟器；初始参数存入 ref 让 getSim 引用全程稳定，避免调滑块连锁重跑无关 effect
  const initSimCfgRef = useRef({ forces: effectiveForces, compact: isLocal })
  const simRef = useRef<ForceSimulation | null>(null)
  const getSim = useCallback((): ForceSimulation => {
    if (!simRef.current) {
      simRef.current = new ForceSimulation(
        initSimCfgRef.current.forces,
        initSimCfgRef.current.compact,
      )
    }
    return simRef.current
  }, [])

  const sizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 })
  const viewRef = useRef<GraphViewport>({ panX: 0, panY: 0, zoom: 1 })
  const hoveredIdRef = useRef<string | null>(null)
  // 仅保存拖拽中的节点 id，SSE 热更新重建 SimNode 时仍能定位活节点，不永久钉死旧对象
  const draggedNodeIdRef = useRef<string | null>(null)
  const rafRef = useRef<number | null>(null)
  const needsFitRef = useRef(true)
  // 用户手动平移或缩放过视口后置 true；未操作前容器过渡动画期间自动持续适配宽高
  const userInteractedRef = useRef(false)
  const lastFitSeqRef = useRef(fitSeq)
  const lastRelayoutSeqRef = useRef(relayoutSeq)
  const lastCenterIdRef = useRef<string | null>(centerNodeId)
  const prevForcesRef = useRef<ForceParams>(effectiveForces)
  const [cursorMode, setCursorMode] = useState<'default' | 'pointer' | 'grabbing'>('default')
  const [hoveredTooltip, setHoveredTooltip] = useState<{
    node: FilteredGraphNode
    x: number
    y: number
  } | null>(null)

  // 最新回调与渲染配置存入 ref，避免事件监听与 RAF 循环因父组件重渲染频繁重建
  const onSelectNodeRef = useRef(onSelectNode)
  onSelectNodeRef.current = onSelectNode
  const onHoverNodeRef = useRef(onHoverNode)
  onHoverNodeRef.current = onHoverNode

  const renderCfgRef = useRef({
    allGroups,
    theme,
    isLocal,
    activeNodeId,
    centerNodeId,
    highlightGroup,
    showArrows,
  })
  renderCfgRef.current = {
    allGroups,
    theme,
    isLocal,
    activeNodeId,
    centerNodeId,
    highlightGroup,
    showArrows,
  }

  // 构建邻接表供悬停 1 跳高亮 O(1) 查询
  const adjacencyRef = useRef<Map<string, Set<string>>>(new Map())
  useEffect(() => {
    const adj = new Map<string, Set<string>>()
    for (const e of graph.edges) {
      let a = adj.get(e.source)
      if (!a) {
        a = new Set()
        adj.set(e.source, a)
      }
      a.add(e.target)
      let b = adj.get(e.target)
      if (!b) {
        b = new Set()
        adj.set(e.target, b)
      }
      b.add(e.source)
    }
    adjacencyRef.current = adj
  }, [graph.edges])

  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d')
    } catch {
      return
    }
    if (!ctx) return

    const { width, height } = sizeRef.current
    if (width <= 0 || height <= 0) return

    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
    const targetW = Math.round(width * dpr)
    const targetH = Math.round(height * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }

    const cfg = renderCfgRef.current
    const palette = paletteForTheme(cfg.theme)
    const { panX, panY, zoom } = viewRef.current
    const sim = getSim()
    const hoveredId = hoveredIdRef.current
    const neighbors = hoveredId ? adjacencyRef.current.get(hoveredId) : null
    const hasHoverFocus = hoveredId !== null
    const hasGroupFocus = !hasHoverFocus && cfg.highlightGroup !== null

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    // 1. 全局画布绘制随视图移动的微妙点阵背景
    if (!cfg.isLocal) {
      const step = Math.max(20, 32 * zoom)
      if (step >= 14) {
        const offsetX = ((panX % step) + step) % step
        const offsetY = ((panY % step) + step) % step
        ctx.fillStyle = palette.dotGrid
        for (let x = offsetX; x < width; x += step) {
          for (let y = offsetY; y < height; y += step) {
            ctx.fillRect(x, y, 1.3, 1.3)
          }
        }
      }
    }

    // 进入世界坐标系
    ctx.translate(panX, panY)
    ctx.scale(zoom, zoom)

    const isNodeFocused = (n: SimNode): boolean => {
      if (hasHoverFocus) {
        return n.id === hoveredId || (neighbors?.has(n.id) ?? false)
      }
      if (hasGroupFocus) {
        return n.data.kind === 'note' && n.data.group === cfg.highlightGroup
      }
      return true
    }

    // 2. 绘制连线
    const invZoom = 1 / zoom
    for (const e of sim.edges) {
      const a = e.source
      const b = e.target
      const edgeHighlighted = hasHoverFocus && (a.id === hoveredId || b.id === hoveredId)
      const edgeGroupActive =
        hasGroupFocus &&
        ((a.data.kind === 'note' && a.data.group === cfg.highlightGroup) ||
          (b.data.kind === 'note' && b.data.group === cfg.highlightGroup))

      if (edgeHighlighted) {
        ctx.strokeStyle = palette.edgeActive
        ctx.lineWidth = Math.max(1.2, 1.8 * invZoom)
      } else if (hasHoverFocus) {
        ctx.strokeStyle = palette.edgeDim
        ctx.lineWidth = Math.max(0.6, 0.9 * invZoom)
      } else if (edgeGroupActive) {
        ctx.strokeStyle = palette.edgeActive
        ctx.lineWidth = Math.max(1, 1.35 * invZoom)
      } else if (hasGroupFocus) {
        ctx.strokeStyle = palette.edgeDim
        ctx.lineWidth = Math.max(0.6, 0.85 * invZoom)
      } else {
        ctx.strokeStyle = e.kind === 'tag' ? palette.edgeTag : palette.edgeNormal
        ctx.lineWidth = Math.max(0.75, (cfg.isLocal ? 1.15 : 1.0) * invZoom)
      }

      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()

      // 可选方向箭头（悬停或显式开启箭头时绘制）
      if (cfg.showArrows && (!hasHoverFocus || edgeHighlighted)) {
        const dx = b.x - a.x
        const dy = b.y - a.y
        const dist = Math.hypot(dx, dy)
        const arrowLen = Math.min(7, 6.5 * invZoom)
        const stopOffset = b.radius + 2.5
        if (dist > stopOffset + arrowLen + 2) {
          const ux = dx / dist
          const uy = dy / dist
          const tipX = b.x - ux * stopOffset
          const tipY = b.y - uy * stopOffset
          const backX = tipX - ux * arrowLen
          const backY = tipY - uy * arrowLen
          const wing = arrowLen * 0.48
          ctx.fillStyle = ctx.strokeStyle
          ctx.beginPath()
          ctx.moveTo(tipX, tipY)
          ctx.lineTo(backX - uy * wing, backY + ux * wing)
          ctx.lineTo(backX + uy * wing, backY - ux * wing)
          ctx.closePath()
          ctx.fill()
        }
      }
    }

    // 3. 绘制节点（非聚焦节点先画，聚焦节点压在最上层）
    const drawSingleNode = (n: SimNode, focused: boolean) => {
      const isHovered = n.id === hoveredId
      const isActive = n.id === cfg.activeNodeId || n.id === cfg.centerNodeId
      const r = isHovered ? n.radius * 1.18 : n.radius

      ctx.save()
      if (!focused) ctx.globalAlpha = 0.16

      if (isActive || isHovered) {
        ctx.beginPath()
        ctx.arc(n.x, n.y, r + Math.max(4, 5 * invZoom), 0, Math.PI * 2)
        ctx.fillStyle = palette.accentGlow
        ctx.fill()
      }

      if (n.data.kind === 'unresolved') {
        ctx.beginPath()
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2)
        ctx.fillStyle = palette.unresolvedFill
        ctx.fill()
        ctx.setLineDash([2.5 * invZoom, 2 * invZoom])
        ctx.strokeStyle = isHovered ? palette.accent : palette.unresolvedStroke
        ctx.lineWidth = Math.max(1, 1.2 * invZoom)
        ctx.stroke()
        ctx.setLineDash([])
      } else if (n.data.kind === 'tag') {
        drawDiamond(ctx, n.x, n.y, r)
        ctx.fillStyle = palette.tagColor
        ctx.fill()
        if (isHovered) {
          ctx.strokeStyle = palette.nodeStroke
          ctx.lineWidth = Math.max(1.2, 1.5 * invZoom)
          ctx.stroke()
        }
      } else {
        const fill = isActive
          ? palette.accent
          : getGroupColor(n.data.group, cfg.allGroups, cfg.theme)
        ctx.beginPath()
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2)
        ctx.fillStyle = fill
        ctx.fill()
        if (isActive || isHovered) {
          ctx.strokeStyle = palette.nodeStroke
          ctx.lineWidth = Math.max(1.3, 1.8 * invZoom)
          ctx.stroke()
        }
      }
      ctx.restore()
    }

    for (const n of sim.nodes) {
      if (!isNodeFocused(n)) drawSingleNode(n, false)
    }
    for (const n of sim.nodes) {
      if (isNodeFocused(n)) drawSingleNode(n, true)
    }

    // 4. 绘制节点文字标签（屏幕字号恒定清晰 + 视口裁剪 + 屏幕空间防重叠）
    const screenFontPx = cfg.isLocal
      ? 10.5
      : zoom < 0.55
        ? Math.max(8.5, 11.5 * (zoom / 0.55))
        : 11.5
    const fontSize = screenFontPx * invZoom
    const fontFamily =
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif'
    ctx.font = `500 ${fontSize}px ${fontFamily}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'

    const nodeCount = sim.nodes.length
    const showAllLabels = cfg.isLocal || zoom >= 0.82 || nodeCount <= 36

    const labelCandidates: Array<{
      node: SimNode
      alpha: number
      priority: number
      pill: boolean
    }> = []

    for (const n of sim.nodes) {
      const isHovered = n.id === hoveredId
      const isNeighbor = hoveredId !== null && (neighbors?.has(n.id) ?? false)
      const isActive = n.id === cfg.activeNodeId || n.id === cfg.centerNodeId
      const isGroupHit =
        hasGroupFocus && n.data.kind === 'note' && n.data.group === cfg.highlightGroup

      let labelAlpha = 0
      let priority = n.data.degree
      let pill = false
      if (isHovered) {
        labelAlpha = 1
        priority = 10_000
        pill = true
      } else if (isActive) {
        labelAlpha = 1
        priority = 9_000
        pill = true
      } else if (isNeighbor || isGroupHit) {
        labelAlpha = 0.94
        priority = 5_000 + n.data.degree
      } else if (hasHoverFocus || hasGroupFocus) {
        labelAlpha = 0
      } else if (showAllLabels) {
        labelAlpha = cfg.isLocal ? 0.86 : Math.min(0.88, Math.max(0.45, (zoom - 0.3) * 1.25))
      } else if (n.data.degree >= 3 && zoom >= 0.5) {
        labelAlpha = Math.min(0.85, (zoom - 0.4) * 1.4)
      }

      if (labelAlpha > 0.02) {
        labelCandidates.push({ node: n, alpha: labelAlpha, priority, pill })
      }
    }

    labelCandidates.sort((a, b) => b.priority - a.priority)
    const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = []

    for (const cand of labelCandidates) {
      const n = cand.node
      const labelY = n.y + n.radius + 5 * invZoom
      const screenCx = n.x * zoom + panX
      const screenTop = labelY * zoom + panY
      // 屏幕外裁剪：避免对视野外节点执行 measureText 与碰撞检测
      if (screenCx < -140 || screenCx > width + 140 || screenTop < -40 || screenTop > height + 40) {
        continue
      }

      const text = truncateLabel(n.data.label, cfg.isLocal ? 14 : 22)
      const metrics = ctx.measureText(text)
      const screenW = metrics.width * zoom + 8
      const screenH = screenFontPx + 4
      const box = {
        x1: screenCx - screenW * 0.5,
        y1: screenTop,
        x2: screenCx + screenW * 0.5,
        y2: screenTop + screenH,
      }

      // 非悬停/非当前节点遇到严重重叠时跳过，保证画布干净不糊字
      if (!cand.pill) {
        let overlaps = false
        for (const prev of placedBoxes) {
          if (box.x1 < prev.x2 && box.x2 > prev.x1 && box.y1 < prev.y2 && box.y2 > prev.y1) {
            overlaps = true
            break
          }
        }
        if (overlaps) continue
      }
      placedBoxes.push(box)

      ctx.save()
      ctx.globalAlpha = cand.alpha
      if (cand.pill) {
        const padX = 5 * invZoom
        const padY = 2 * invZoom
        const boxW = metrics.width + padX * 2
        const boxH = fontSize + padY * 2
        drawRoundedRect(ctx, n.x - boxW / 2, labelY - padY, boxW, boxH, 4 * invZoom)
        ctx.fillStyle = palette.pillBg
        ctx.fill()
        ctx.strokeStyle = palette.pillBorder
        ctx.lineWidth = Math.max(0.7, invZoom)
        ctx.stroke()
        ctx.fillStyle = palette.text
      } else {
        ctx.fillStyle = palette.textMuted
      }
      ctx.fillText(text, n.x, labelY)
      ctx.restore()
    }

    ctx.restore()
  }, [getSim])

  const scheduleLoop = useCallback(() => {
    if (rafRef.current !== null || typeof requestAnimationFrame !== 'function') return
    const step = () => {
      rafRef.current = null
      const sim = getSim()
      if (!sim.isSettled()) {
        sim.tick(1)
        drawFrame()
        if (!sim.isSettled()) {
          rafRef.current = requestAnimationFrame(step)
        }
      } else {
        drawFrame()
      }
    }
    rafRef.current = requestAnimationFrame(step)
  }, [drawFrame, getSim])

  const fitViewNow = useCallback(() => {
    const { width, height } = sizeRef.current
    if (width <= 0 || height <= 0) {
      needsFitRef.current = true
      return
    }
    viewRef.current = computeFitView(getSim().nodes, width, height, {
      padding: isLocal ? 36 : 72,
      minZoom: isLocal ? 0.35 : 0.2,
      maxZoom: isLocal ? 1.05 : 1.15,
    })
    needsFitRef.current = false
    userInteractedRef.current = false
    drawFrame()
  }, [drawFrame, getSim, isLocal])

  // 图数据、中心节点或手动重新布局触发时更新模拟器
  useEffect(() => {
    const sim = getSim()
    const forceReset =
      relayoutSeq !== lastRelayoutSeqRef.current || centerNodeId !== lastCenterIdRef.current
    lastRelayoutSeqRef.current = relayoutSeq
    lastCenterIdRef.current = centerNodeId

    // 若悬停或拖拽的节点已被过滤或被 SSE 删除，立刻清理状态，防止全图永久暗态或残留 tooltip
    if (hoveredIdRef.current && !graph.nodes.some((n) => n.id === hoveredIdRef.current)) {
      hoveredIdRef.current = null
      setHoveredTooltip(null)
      setCursorMode('default')
      onHoverNodeRef.current?.(null)
    }
    if (draggedNodeIdRef.current && !graph.nodes.some((n) => n.id === draggedNodeIdRef.current)) {
      draggedNodeIdRef.current = null
      setCursorMode('default')
    }

    const hadNodes = sim.nodes.length > 0
    sim.setGraph(graph, {
      preservePositions: !forceReset && hadNodes,
      centerId: centerNodeId,
      pinnedNodeId: forceReset ? null : draggedNodeIdRef.current,
    })

    // 预热若干步让图打开即成形；开启「减弱动态效果」时直接算到稳态
    const reduced = prefersReducedMotion()
    const preheatSteps = reduced ? 160 : forceReset || !hadNodes ? (isLocal ? 65 : 55) : 18
    sim.tick(preheatSteps)
    if (reduced) {
      sim.alpha = sim.alphaMin
    }

    if (forceReset || !hadNodes || needsFitRef.current) {
      fitViewNow()
    } else {
      drawFrame()
    }
    if (!reduced && !sim.isSettled()) {
      scheduleLoop()
    }
  }, [graph, centerNodeId, relayoutSeq, isLocal, fitViewNow, drawFrame, getSim, scheduleLoop])

  // 力学参数真实变化时平滑重热（跳过首次挂载，避免破坏预热后的初始适配）
  useEffect(() => {
    const prev = prevForcesRef.current
    const changed =
      prev.repulsion !== effectiveForces.repulsion ||
      prev.linkDistance !== effectiveForces.linkDistance ||
      prev.centerGravity !== effectiveForces.centerGravity
    if (!changed) return
    prevForcesRef.current = effectiveForces

    const sim = getSim()
    const reduced = prefersReducedMotion()
    sim.setParams(effectiveForces, reduced ? 0 : 0.38)
    if (reduced) {
      sim.alpha = 0.6
      sim.tick(100)
      sim.alpha = sim.alphaMin
      if (!userInteractedRef.current) fitViewNow()
      else drawFrame()
    } else {
      scheduleLoop()
    }
  }, [effectiveForces, drawFrame, fitViewNow, getSim, scheduleLoop])

  // 仅当 fitSeq 真实递增时触发适应视图，避免依赖变化导致意外重置视角
  useEffect(() => {
    if (fitSeq !== lastFitSeqRef.current) {
      lastFitSeqRef.current = fitSeq
      fitViewNow()
    }
  }, [fitSeq, fitViewNow])

  // 视觉属性变化时立即重绘（无需重跑物理）
  useEffect(() => {
    drawFrame()
  }, [theme, activeNodeId, highlightGroup, showArrows, allGroups, drawFrame])

  // 监听容器尺寸变化（含侧栏展开/收起过渡）
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const syncSize = () => {
      const rect = container.getBoundingClientRect()
      const nextW = Math.floor(rect.width)
      const nextH = Math.floor(rect.height)
      if (nextW <= 0 || nextH <= 0) {
        sizeRef.current = { width: 0, height: 0 }
        needsFitRef.current = true
        return
      }
      const prev = sizeRef.current
      if (prev.width === nextW && prev.height === nextH) return
      sizeRef.current = { width: nextW, height: nextH }
      if (
        needsFitRef.current ||
        !userInteractedRef.current ||
        (prev.width === 0 && prev.height === 0)
      ) {
        fitViewNow()
      } else {
        // 用户已手动调整视口时仅保持世界中心相对稳定
        viewRef.current.panX += (nextW - prev.width) * 0.5
        viewRef.current.panY += (nextH - prev.height) * 0.5
        drawFrame()
      }
    }

    syncSize()
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(syncSize)
      ro.observe(container)
      return () => ro.disconnect()
    }
    return undefined
  }, [drawFrame, fitViewNow])

  // 卸载时清理 RAF
  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current)
      }
    }
  }, [])

  // 屏幕坐标转世界坐标 & 节点命中测试
  const screenToWorld = useCallback((sx: number, sy: number) => {
    const { panX, panY, zoom } = viewRef.current
    return { x: (sx - panX) / zoom, y: (sy - panY) / zoom }
  }, [])

  const hitTestNode = useCallback(
    (sx: number, sy: number): SimNode | null => {
      const { panX, panY, zoom } = viewRef.current
      const nodes = getSim().nodes
      let best: SimNode | null = null
      let bestDistSq = Infinity
      // 从后往前检测，确保视觉上层的节点优先命中
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const n = nodes[i]
        const nx = n.x * zoom + panX
        const ny = n.y * zoom + panY
        const hitRadius = Math.max(10, n.radius * zoom + 4)
        const dx = sx - nx
        const dy = sy - ny
        const dSq = dx * dx + dy * dy
        if (dSq <= hitRadius * hitRadius && dSq < bestDistSq) {
          best = n
          bestDistSq = dSq
        }
      }
      return best
    },
    [getSim],
  )

  // 指针交互（拖拽节点、平移画布、双指缩放、点击跳转）；回调经 ref 读取，避免父重渲染中断手势
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const pointers = new Map<number, { x: number; y: number }>()
    let primaryId: number | null = null
    let downX = 0
    let downY = 0
    let lastX = 0
    let lastY = 0
    let moved = false
    let pinched = false
    let prevPinchDist = 0
    let prevPinchMidX = 0
    let prevPinchMidY = 0

    const getLocalPos = (ev: PointerEvent | WheelEvent | MouseEvent) => {
      const rect = canvas.getBoundingClientRect()
      return { x: ev.clientX - rect.left, y: ev.clientY - rect.top }
    }

    const findDraggedNode = (): SimNode | null => {
      const id = draggedNodeIdRef.current
      if (!id) return null
      return getSim().nodes.find((n) => n.id === id) ?? null
    }

    const releaseDraggedNode = () => {
      const dragged = findDraggedNode()
      if (dragged) {
        dragged.fx = null
        dragged.fy = null
      }
      draggedNodeIdRef.current = null
    }

    const updateHover = (sx: number, sy: number) => {
      const hit = hitTestNode(sx, sy)
      const nextId = hit?.id ?? null
      if (nextId !== hoveredIdRef.current) {
        hoveredIdRef.current = nextId
        onHoverNodeRef.current?.(hit?.data ?? null)
        drawFrame()
      }
      if (hit) {
        setCursorMode(hit.data.kind === 'unresolved' ? 'default' : 'pointer')
        setHoveredTooltip({ node: hit.data, x: sx, y: sy })
      } else {
        setCursorMode('default')
        setHoveredTooltip(null)
      }
    }

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return
      const pos = getLocalPos(ev)
      pointers.set(ev.pointerId, pos)
      try {
        canvas.setPointerCapture(ev.pointerId)
      } catch {
        // jsdom / 部分环境不支持 pointer capture
      }

      if (pointers.size === 2) {
        // 切换为双指缩放模式，释放正在拖动的节点
        releaseDraggedNode()
        pinched = true
        moved = true
        userInteractedRef.current = true
        const [p1, p2] = [...pointers.values()]
        prevPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1
        prevPinchMidX = (p1.x + p2.x) * 0.5
        prevPinchMidY = (p1.y + p2.y) * 0.5
        return
      }

      if (pointers.size === 1) {
        primaryId = ev.pointerId
        downX = pos.x
        downY = pos.y
        lastX = pos.x
        lastY = pos.y
        moved = false
        pinched = false
        const hit = hitTestNode(pos.x, pos.y)
        if (hit) {
          draggedNodeIdRef.current = hit.id
          const world = screenToWorld(pos.x, pos.y)
          hit.fx = world.x
          hit.fy = world.y
        }
      }
    }

    const onPointerMove = (ev: PointerEvent) => {
      const pos = getLocalPos(ev)
      if (!pointers.has(ev.pointerId)) {
        if (ev.pointerType === 'mouse') updateHover(pos.x, pos.y)
        return
      }
      pointers.set(ev.pointerId, pos)

      if (pointers.size === 2) {
        const [p1, p2] = [...pointers.values()]
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1
        const midX = (p1.x + p2.x) * 0.5
        const midY = (p1.y + p2.y) * 0.5
        const v = viewRef.current
        const scale = dist / prevPinchDist
        const nextZoom = Math.max(0.18, Math.min(4.5, v.zoom * scale))
        const ratio = nextZoom / v.zoom
        v.panX = midX - (prevPinchMidX - v.panX) * ratio
        v.panY = midY - (prevPinchMidY - v.panY) * ratio
        v.zoom = nextZoom
        prevPinchDist = dist
        prevPinchMidX = midX
        prevPinchMidY = midY
        userInteractedRef.current = true
        drawFrame()
        return
      }

      if (ev.pointerId !== primaryId) return
      const dxTotal = pos.x - downX
      const dyTotal = pos.y - downY
      if (!moved && Math.hypot(dxTotal, dyTotal) >= 5) {
        moved = true
        setCursorMode('grabbing')
        setHoveredTooltip(null)
      }
      if (!moved) return

      const dragged = findDraggedNode()
      if (dragged) {
        const world = screenToWorld(pos.x, pos.y)
        dragged.fx = world.x
        dragged.fy = world.y
        dragged.x = world.x
        dragged.y = world.y
        if (!prefersReducedMotion()) {
          getSim().reheat(0.32)
          scheduleLoop()
        } else {
          drawFrame()
        }
      } else {
        viewRef.current.panX += pos.x - lastX
        viewRef.current.panY += pos.y - lastY
        userInteractedRef.current = true
        drawFrame()
      }
      lastX = pos.x
      lastY = pos.y
    }

    const finishPointer = (ev: PointerEvent, cancelled: boolean) => {
      const pos = getLocalPos(ev)
      pointers.delete(ev.pointerId)
      try {
        if (canvas.hasPointerCapture(ev.pointerId)) {
          canvas.releasePointerCapture(ev.pointerId)
        }
      } catch {
        // ignore
      }

      // 从三指退回双指时重置捏合基准点，避免双指缩放跳变
      if (pointers.size === 2) {
        const [p1, p2] = [...pointers.values()]
        prevPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1
        prevPinchMidX = (p1.x + p2.x) * 0.5
        prevPinchMidY = (p1.y + p2.y) * 0.5
        return
      }

      // 从双指退回单指时，把主指针平滑切换到剩余手指并重置锚点，避免画布瞬移
      if (pointers.size === 1) {
        const [[remId, remPos]] = pointers.entries()
        primaryId = remId
        lastX = remPos.x
        lastY = remPos.y
        downX = remPos.x
        downY = remPos.y
        return
      }

      if (ev.pointerId === primaryId || pointers.size === 0) {
        releaseDraggedNode()
        if (!cancelled && !moved && !pinched && ev.pointerId === primaryId) {
          const hit = hitTestNode(pos.x, pos.y)
          if (hit) onSelectNodeRef.current(hit.data)
        }
        primaryId = null
        pinched = false
        setCursorMode('default')
        if (ev.pointerType === 'mouse') updateHover(pos.x, pos.y)
      }
    }

    const onPointerUp = (ev: PointerEvent) => finishPointer(ev, false)
    const onPointerCancel = (ev: PointerEvent) => finishPointer(ev, true)

    const onPointerLeave = () => {
      if (pointers.size > 0) return
      if (hoveredIdRef.current !== null) {
        hoveredIdRef.current = null
        onHoverNodeRef.current?.(null)
        drawFrame()
      }
      setHoveredTooltip(null)
      setCursorMode('default')
    }

    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault()
      if (ev.deltaY === 0) return
      // 按 deltaMode 归一化滚轮步长（兼容 Firefox DOM_DELTA_LINE / DOM_DELTA_PAGE）
      const dy =
        ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY
      const pos = getLocalPos(ev)
      const v = viewRef.current
      const factor = Math.max(0.8, Math.min(1.25, Math.exp(-dy * 0.0018)))
      const nextZoom = Math.max(0.18, Math.min(4.5, v.zoom * factor))
      const ratio = nextZoom / v.zoom
      v.panX = pos.x - (pos.x - v.panX) * ratio
      v.panY = pos.y - (pos.y - v.panY) * ratio
      v.zoom = nextZoom
      userInteractedRef.current = true
      drawFrame()
    }

    const onDoubleClick = (ev: MouseEvent) => {
      const pos = getLocalPos(ev)
      if (!hitTestNode(pos.x, pos.y)) fitViewNow()
    }

    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerCancel)
    canvas.addEventListener('pointerleave', onPointerLeave)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('dblclick', onDoubleClick)

    return () => {
      releaseDraggedNode()
      setCursorMode('default')
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerCancel)
      canvas.removeEventListener('pointerleave', onPointerLeave)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('dblclick', onDoubleClick)
    }
  }, [drawFrame, fitViewNow, getSim, hitTestNode, scheduleLoop, screenToWorld])

  const tooltipText = hoveredTooltip
    ? hoveredTooltip.node.kind === 'unresolved'
      ? `${hoveredTooltip.node.label} · 未创建`
      : hoveredTooltip.node.kind === 'tag'
        ? `${hoveredTooltip.node.label} · 标签 (${hoveredTooltip.node.degree})`
        : hoveredTooltip.node.id
    : null

  const tooltipMaxWidth = Math.min(220, Math.max(120, sizeRef.current.width - 24))

  return (
    <div
      ref={containerRef}
      className={`graph-canvas-wrap graph-canvas-${variant}`}
      style={{ cursor: cursorMode }}
    >
      <canvas
        ref={canvasRef}
        className="graph-canvas"
        role="img"
        aria-label={ariaLabel ?? (isLocal ? '当前笔记局部关系图谱' : '全局关系图谱')}
      />
      {hoveredTooltip && tooltipText ? (
        <div
          className="graph-tooltip"
          style={{
            maxWidth: tooltipMaxWidth,
            left: Math.min(
              Math.max(12, hoveredTooltip.x + 12),
              Math.max(12, sizeRef.current.width - tooltipMaxWidth - 12),
            ),
            top: Math.max(10, hoveredTooltip.y - 34),
          }}
        >
          {tooltipText}
        </div>
      ) : null}
    </div>
  )
}
