import type { GraphEdgeItem, GraphNodeItem, VaultGraphPayload } from './api.ts'

export interface GraphFilterOptions {
  showOrphans: boolean
  showTags: boolean
  showUnresolved: boolean
  searchQuery: string
}

export interface LocalGraphOptions {
  depth: 1 | 2
  showTags?: boolean
  showUnresolved?: boolean
}

export interface FilteredGraphNode extends GraphNodeItem {
  /** 在局部图谱里距中心节点的跳数（全局图谱为 undefined） */
  distance?: number
}

export interface FilteredGraph {
  nodes: FilteredGraphNode[]
  edges: GraphEdgeItem[]
}

export interface ForceParams {
  /** 斥力强度（正值，越大节点越分散） */
  repulsion: number
  /** 理想连线长度（世界坐标像素） */
  linkDistance: number
  /** 中心引力（正值，越大图越紧凑） */
  centerGravity: number
}

export const DEFAULT_GLOBAL_FORCES: ForceParams = {
  repulsion: 540,
  linkDistance: 128,
  centerGravity: 0.026,
}

export const DEFAULT_LOCAL_FORCES: ForceParams = {
  repulsion: 340,
  linkDistance: 86,
  centerGravity: 0.052,
}

/** 暗色主题下克制、高辨识度的目录分组色板（灵感取自 Obsidian 深色配色） */
const DARK_GROUP_PALETTE = [
  '#a78bfa', // 柔和紫
  '#38bdf8', // 天青蓝
  '#34d399', // 翡翠绿
  '#fbbf24', // 琥珀金
  '#fb7185', // 珊瑚粉
  '#60a5fa', // 钴蓝
  '#f472b6', // 玫瑰紫
  '#2dd4bf', // 松石青
] as const

/** 浅色主题下沉稳高对比的目录分组色板 */
const LIGHT_GROUP_PALETTE = [
  '#6c5ce7',
  '#0284c7',
  '#059669',
  '#d97706',
  '#e11d48',
  '#2563eb',
  '#c026d3',
  '#0d9488',
] as const

/** 统计当前图谱中所有非空顶层目录并按名称稳定排序 */
export function collectGraphGroups(nodes: readonly GraphNodeItem[]): string[] {
  const set = new Set<string>()
  for (const n of nodes) {
    if (n.kind === 'note' && n.group) set.add(n.group)
  }
  return [...set].sort((a, b) => a.localeCompare(b))
}

/** 为顶层目录分配稳定颜色（同一目录在同一主题下始终同色） */
export function getGroupColor(
  group: string,
  allGroups: readonly string[],
  theme: 'dark' | 'light',
): string {
  const palette = theme === 'dark' ? DARK_GROUP_PALETTE : LIGHT_GROUP_PALETTE
  if (!group) {
    return theme === 'dark' ? '#b8b8c6' : '#525965'
  }
  const idx = allGroups.indexOf(group)
  if (idx >= 0) return palette[idx % palette.length]
  // 未出现在列表里的兜底确定性哈希
  let hash = 0
  for (let i = 0; i < group.length; i += 1) {
    hash = (hash * 31 + group.charCodeAt(i)) >>> 0
  }
  return palette[hash % palette.length]
}

/** 根据节点连接度与类型计算世界坐标半径 */
export function nodeRadius(node: Pick<GraphNodeItem, 'kind' | 'degree'>, compact = false): number {
  if (node.kind === 'unresolved') return compact ? 3.2 : 3.6
  if (node.kind === 'tag') return compact ? 3.8 : 4.4 + Math.min(3.5, Math.sqrt(node.degree) * 0.7)
  const base = compact ? 3.6 : 4.0
  const scale = compact ? 1.15 : 1.45
  const maxExtra = compact ? 4.4 : 7.0
  return base + Math.min(maxExtra, Math.sqrt(Math.max(0, node.degree)) * scale)
}

/** 按全局过滤条件筛选节点和边，并按可见边重算每个节点的 degree */
export function filterVaultGraph(
  graph: VaultGraphPayload,
  opts: GraphFilterOptions,
): FilteredGraph {
  // 1. 先按节点类型开关筛选，并基于该层级计算原始连接度，避免搜索剪断邻边后把正常笔记误判为孤立节点
  const typedNodes = new Map<string, FilteredGraphNode>()
  for (const n of graph.nodes) {
    if (n.kind === 'tag' && !opts.showTags) continue
    if (n.kind === 'unresolved' && !opts.showUnresolved) continue
    typedNodes.set(n.id, { ...n, degree: 0 })
  }

  const typedEdges: GraphEdgeItem[] = []
  for (const e of graph.edges) {
    const src = typedNodes.get(e.source)
    const dst = typedNodes.get(e.target)
    if (!src || !dst) continue
    typedEdges.push(e)
    src.degree += 1
    dst.degree += 1
  }

  // 2. 应用孤立节点开关与搜索词（非笔记节点不匹配 tag:/unresolved: 内部前缀）
  const query = opts.searchQuery.trim().toLowerCase()
  const visibleNodes = new Map<string, FilteredGraphNode>()
  for (const n of typedNodes.values()) {
    if (!opts.showOrphans && n.degree === 0) continue
    if (query) {
      const searchableId = n.kind === 'note' ? n.id : n.id.slice(n.id.indexOf(':') + 1)
      const hit =
        n.label.toLowerCase().includes(query) || searchableId.toLowerCase().includes(query)
      if (!hit) continue
    }
    visibleNodes.set(n.id, { ...n, degree: 0 })
  }

  // 3. 保留两端均可见的边并重算最终显示度数
  const visibleEdges: GraphEdgeItem[] = []
  for (const e of typedEdges) {
    const src = visibleNodes.get(e.source)
    const dst = visibleNodes.get(e.target)
    if (!src || !dst) continue
    visibleEdges.push(e)
    src.degree += 1
    dst.degree += 1
  }

  return { nodes: [...visibleNodes.values()], edges: visibleEdges }
}

/** 提取以 centerId 为中心的 1 跳或 2 跳局部子图（包含入链与出链） */
export function extractLocalSubgraph(
  graph: VaultGraphPayload,
  centerId: string,
  opts: LocalGraphOptions,
): FilteredGraph {
  const showTags = opts.showTags ?? false
  const showUnresolved = opts.showUnresolved ?? true
  const nodeById = new Map<string, GraphNodeItem>()
  for (const n of graph.nodes) {
    if (n.id !== centerId) {
      if (n.kind === 'tag' && !showTags) continue
      if (n.kind === 'unresolved' && !showUnresolved) continue
    }
    nodeById.set(n.id, n)
  }
  if (!nodeById.has(centerId)) return { nodes: [], edges: [] }

  // 构建无向邻接表做 BFS（入链和出链在局部图谱里都算邻居）
  const adj = new Map<string, string[]>()
  const allowedEdges: GraphEdgeItem[] = []
  for (const e of graph.edges) {
    if (!nodeById.has(e.source) || !nodeById.has(e.target)) continue
    allowedEdges.push(e)
    let a = adj.get(e.source)
    if (!a) {
      a = []
      adj.set(e.source, a)
    }
    a.push(e.target)
    let b = adj.get(e.target)
    if (!b) {
      b = []
      adj.set(e.target, b)
    }
    b.push(e.source)
  }

  const distances = new Map<string, number>([[centerId, 0]])
  const queue: string[] = [centerId]
  let head = 0
  while (head < queue.length) {
    const curr = queue[head]
    head += 1
    const dist = distances.get(curr) ?? 0
    if (dist >= opts.depth) continue
    const neighbors = adj.get(curr)
    if (!neighbors) continue
    for (const next of neighbors) {
      if (!distances.has(next)) {
        distances.set(next, dist + 1)
        queue.push(next)
      }
    }
  }

  const outNodes = new Map<string, FilteredGraphNode>()
  for (const [id, distance] of distances) {
    const raw = nodeById.get(id)
    if (raw) outNodes.set(id, { ...raw, degree: 0, distance })
  }

  const outEdges: GraphEdgeItem[] = []
  for (const e of allowedEdges) {
    const src = outNodes.get(e.source)
    const dst = outNodes.get(e.target)
    if (!src || !dst) continue
    outEdges.push(e)
    src.degree += 1
    dst.degree += 1
  }

  return { nodes: [...outNodes.values()], edges: outEdges }
}

export interface SimNode {
  id: string
  data: FilteredGraphNode
  x: number
  y: number
  vx: number
  vy: number
  radius: number
  /** 拖拽时固定的世界坐标 */
  fx: number | null
  fy: number | null
}

export interface SimEdge {
  source: SimNode
  target: SimNode
  kind: GraphEdgeItem['kind']
}

interface QuadNode {
  cx: number
  cy: number
  half: number
  mass: number
  comX: number
  comY: number
  body: SimNode | null
  children: [QuadNode | null, QuadNode | null, QuadNode | null, QuadNode | null] | null
}

const MAX_QUAD_DEPTH = 22
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

function createQuad(cx: number, cy: number, half: number): QuadNode {
  return { cx, cy, half, mass: 0, comX: 0, comY: 0, body: null, children: null }
}

function quadrantOf(q: QuadNode, x: number, y: number): 0 | 1 | 2 | 3 {
  const east = x >= q.cx ? 1 : 0
  const south = y >= q.cy ? 2 : 0
  return (east + south) as 0 | 1 | 2 | 3
}

function makeChildQuad(q: QuadNode, idx: 0 | 1 | 2 | 3): QuadNode {
  const half = q.half * 0.5
  const cx = idx === 1 || idx === 3 ? q.cx + half : q.cx - half
  const cy = idx === 2 || idx === 3 ? q.cy + half : q.cy - half
  return createQuad(cx, cy, half)
}

function insertQuad(q: QuadNode, node: SimNode, depth: number): void {
  const nextMass = q.mass + 1
  q.comX = (q.comX * q.mass + node.x) / nextMass
  q.comY = (q.comY * q.mass + node.y) / nextMass
  q.mass = nextMass

  if (q.mass === 1) {
    q.body = node
    return
  }

  if (depth >= MAX_QUAD_DEPTH || q.half < 0.05) {
    // 坐标几乎重合时不再细分，靠质量聚合避免爆栈
    q.body = null
    return
  }

  if (!q.children) {
    q.children = [null, null, null, null]
    const existing = q.body
    q.body = null
    if (existing) {
      const idx = quadrantOf(q, existing.x, existing.y)
      const child = makeChildQuad(q, idx)
      q.children[idx] = child
      insertQuad(child, existing, depth + 1)
    }
  }

  const idx = quadrantOf(q, node.x, node.y)
  let child = q.children[idx]
  if (!child) {
    child = makeChildQuad(q, idx)
    q.children[idx] = child
  }
  insertQuad(child, node, depth + 1)
}

function buildQuadTree(nodes: readonly SimNode[]): QuadNode | null {
  if (nodes.length === 0) return null
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    if (n.x < minX) minX = n.x
    if (n.x > maxX) maxX = n.x
    if (n.y < minY) minY = n.y
    if (n.y > maxY) maxY = n.y
  }
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const half = Math.max(maxX - minX, maxY - minY, 10) * 0.5 + 1
  const root = createQuad(cx, cy, half)
  for (const n of nodes) {
    insertQuad(root, n, 0)
  }
  return root
}

/**
 * 零外部依赖的 Barnes-Hut 力导向模拟器：
 * - O(N log N) 四叉树斥力 + 弹簧边力 + 中心引力 + 碰撞排斥；
 * - 支持热更新图数据时继承旧坐标，SSE 实时变动不炸屏；
 * - 退火到 alphaMin 后自动休眠，空闲零 CPU 占用。
 */
export class ForceSimulation {
  nodes: SimNode[] = []
  edges: SimEdge[] = []
  alpha = 1
  readonly alphaMin = 0.006
  readonly alphaDecay = 0.028
  readonly velocityDecay = 0.58
  private params: ForceParams
  private compact: boolean
  private centerId: string | null = null

  constructor(params: ForceParams = DEFAULT_GLOBAL_FORCES, compact = false) {
    this.params = { ...params }
    this.compact = compact
  }

  setParams(params: ForceParams, reheatAlpha = 0.35): void {
    this.params = { ...params }
    this.reheat(reheatAlpha)
  }

  reheat(targetAlpha = 0.4): void {
    if (this.alpha < targetAlpha) this.alpha = targetAlpha
  }

  isSettled(): boolean {
    return this.alpha <= this.alphaMin
  }

  /** 更新节点与边，优先继承旧坐标；仅对当前活跃拖拽的 pinnedNodeId 保留 fx/fy，避免热更新永久冻结节点 */
  setGraph(
    graph: FilteredGraph,
    opts: {
      preservePositions?: boolean
      centerId?: string | null
      pinnedNodeId?: string | null
    } = {},
  ): void {
    const preserve = opts.preservePositions ?? true
    const pinnedNodeId = opts.pinnedNodeId ?? null
    this.centerId = opts.centerId ?? null
    const prevById = new Map<string, SimNode>()
    if (preserve) {
      for (const n of this.nodes) prevById.set(n.id, n)
    }

    const total = graph.nodes.length
    const spread = Math.max(48, Math.sqrt(Math.max(1, total)) * (this.compact ? 30 : 44))

    const nextNodes: SimNode[] = []
    const nodeById = new Map<string, SimNode>()

    for (let i = 0; i < total; i += 1) {
      const item = graph.nodes[i]
      const prev = prevById.get(item.id)
      let x: number
      let y: number
      let vx = 0
      let vy = 0
      if (prev) {
        x = prev.x
        y = prev.y
        vx = prev.vx * 0.5
        vy = prev.vy * 0.5
      } else if (item.id === this.centerId) {
        x = 0
        y = 0
      } else {
        // 黄金角螺旋初始排布：确定性、无重叠、快速收敛
        const r = spread * Math.sqrt((i + 1) / (total + 1))
        const angle = i * GOLDEN_ANGLE
        x = Math.cos(angle) * r
        y = Math.sin(angle) * r
      }
      const keepPin = pinnedNodeId !== null && item.id === pinnedNodeId
      const simNode: SimNode = {
        id: item.id,
        data: item,
        x,
        y,
        vx,
        vy,
        radius: nodeRadius(item, this.compact),
        fx: keepPin ? (prev?.fx ?? null) : null,
        fy: keepPin ? (prev?.fy ?? null) : null,
      }
      nextNodes.push(simNode)
      nodeById.set(item.id, simNode)
    }

    const nextEdges: SimEdge[] = []
    for (const e of graph.edges) {
      const source = nodeById.get(e.source)
      const target = nodeById.get(e.target)
      if (!source || !target) continue
      nextEdges.push({ source, target, kind: e.kind })
    }

    // 热更新时新增的节点，如果有已定位的邻居，则放在邻居中心附近，过渡更柔和（单趟遍历边降为 O(E)）
    if (preserve && prevById.size > 0) {
      const accum = new Map<SimNode, { sumX: number; sumY: number; count: number }>()
      const addNeighbor = (node: SimNode, nx: number, ny: number): void => {
        if (prevById.has(node.id) || node.id === this.centerId) return
        const entry = accum.get(node)
        if (entry) {
          entry.sumX += nx
          entry.sumY += ny
          entry.count += 1
        } else {
          accum.set(node, { sumX: nx, sumY: ny, count: 1 })
        }
      }
      for (const e of nextEdges) {
        if (prevById.has(e.target.id)) addNeighbor(e.source, e.target.x, e.target.y)
        if (prevById.has(e.source.id)) addNeighbor(e.target, e.source.x, e.source.y)
      }
      for (let i = 0; i < nextNodes.length; i += 1) {
        const n = nextNodes[i]
        const stats = accum.get(n)
        if (!stats) continue
        const angle = i * GOLDEN_ANGLE
        n.x = stats.sumX / stats.count + Math.cos(angle) * 24
        n.y = stats.sumY / stats.count + Math.sin(angle) * 24
      }
    }

    this.nodes = nextNodes
    this.edges = nextEdges
    this.alpha = preserve && prevById.size > 0 ? 0.55 : 1
  }

  /** 执行若干步物理迭代 */
  tick(steps = 1): void {
    for (let s = 0; s < steps; s += 1) {
      if (this.nodes.length === 0) return
      this.stepOnce()
    }
  }

  private stepOnce(): void {
    const nodes = this.nodes
    const edges = this.edges
    const alpha = this.alpha
    if (alpha <= this.alphaMin) return

    const { repulsion, linkDistance, centerGravity } = this.params

    // 1. Barnes-Hut 多体斥力
    const tree = buildQuadTree(nodes)
    if (tree) {
      const thetaSq = 0.85 * 0.85
      for (let i = 0; i < nodes.length; i += 1) {
        const n = nodes[i]
        this.applyQuadRepulsion(n, tree, repulsion * alpha, thetaSq, i)
      }
    }

    // 2. 边弹簧引力（劲度按连接度温和归一化，避免高连接枢纽剧烈抖动）
    for (const e of edges) {
      const a = e.source
      const b = e.target
      let dx = b.x - a.x
      let dy = b.y - a.y
      let dist = Math.hypot(dx, dy)
      if (dist < 0.01) {
        dx = 0.01
        dy = 0
        dist = 0.01
      }
      const targetLen = e.kind === 'tag' ? linkDistance * 0.92 : linkDistance
      const minDeg = Math.max(1, Math.min(a.data.degree, b.data.degree))
      const strength = (1 / Math.sqrt(minDeg)) * 0.34 * alpha
      const force = ((dist - targetLen) / dist) * strength
      const fx = dx * force
      const fy = dy * force
      // 重节点（高 degree）惯性略大，轻节点更容易靠拢过去
      const bias =
        a.data.degree + b.data.degree > 0
          ? (b.data.degree + 1) / (a.data.degree + b.data.degree + 2)
          : 0.5
      a.vx += fx * bias
      a.vy += fy * bias
      b.vx -= fx * (1 - bias)
      b.vy -= fy * (1 - bias)
    }

    // 3. 中心引力（局部图谱里中心节点强力定锚在原点；孤立节点略强引力聚拢在外围）
    for (const n of nodes) {
      if (n.id === this.centerId) {
        n.vx -= n.x * 0.28 * alpha
        n.vy -= n.y * 0.28 * alpha
      } else {
        const gravity = n.data.degree === 0 ? centerGravity * 1.45 : centerGravity
        n.vx -= n.x * gravity * alpha
        n.vy -= n.y * gravity * alpha
      }
    }

    // 4. 节点防重叠轻碰撞（在节点数 <= 350 时直接精确解算；大图依赖强斥力已足够疏散）
    if (nodes.length <= 350) {
      const pad = this.compact ? 16 : 22
      for (let i = 0; i < nodes.length; i += 1) {
        const a = nodes[i]
        for (let j = i + 1; j < nodes.length; j += 1) {
          const b = nodes[j]
          const minDist = a.radius + b.radius + pad
          const dx = b.x - a.x
          const dy = b.y - a.y
          const distSq = dx * dx + dy * dy
          if (distSq >= minDist * minDist) continue
          const dist = Math.sqrt(distSq) || 0.01
          const push = ((minDist - dist) / dist) * 0.35
          const px = dx * push
          const py = dy * push
          a.vx -= px
          a.vy -= py
          b.vx += px
          b.vy += py
        }
      }
    }

    // 5. 速度阻尼 + 位置积分 + 钳位防飞散
    const maxSpeed = this.compact ? 24 : 38
    for (const n of nodes) {
      if (n.fx !== null && n.fy !== null) {
        n.x = n.fx
        n.y = n.fy
        n.vx = 0
        n.vy = 0
        continue
      }
      n.vx *= this.velocityDecay
      n.vy *= this.velocityDecay
      const speed = Math.hypot(n.vx, n.vy)
      if (speed > maxSpeed) {
        const ratio = maxSpeed / speed
        n.vx *= ratio
        n.vy *= ratio
      }
      n.x += n.vx
      n.y += n.vy
    }

    this.alpha += (0 - this.alpha) * this.alphaDecay
    if (this.alpha < this.alphaMin) this.alpha = this.alphaMin
  }

  private applyQuadRepulsion(
    node: SimNode,
    q: QuadNode,
    strength: number,
    thetaSq: number,
    seed: number,
  ): void {
    if (q.mass === 0) return
    if (q.body === node) return

    let dx = node.x - q.comX
    let dy = node.y - q.comY
    let distSq = dx * dx + dy * dy

    if (!q.children || q.half * 2 * (q.half * 2) < thetaSq * distSq) {
      if (distSq < 1e-4) {
        const angle = (seed + 1) * GOLDEN_ANGLE
        dx = Math.cos(angle) * 0.5
        dy = Math.sin(angle) * 0.5
        distSq = 0.25
      }
      // 软化项 +18 避免极近距离数值爆炸
      const invDist = 1 / Math.sqrt(distSq + 18)
      const f = (strength * q.mass) / (distSq + 18)
      node.vx += dx * invDist * f
      node.vy += dy * invDist * f
      return
    }

    for (let i = 0; i < 4; i += 1) {
      const child = q.children[i]
      if (child) this.applyQuadRepulsion(node, child, strength, thetaSq, seed)
    }
  }
}

export interface GraphViewport {
  panX: number
  panY: number
  zoom: number
}

/** 计算使全部节点舒适居中铺入画布的视口参数 */
export function computeFitView(
  nodes: readonly Pick<SimNode, 'x' | 'y' | 'radius'>[],
  width: number,
  height: number,
  opts: { padding?: number; minZoom?: number; maxZoom?: number } = {},
): GraphViewport {
  const padding = opts.padding ?? 48
  const minZoom = opts.minZoom ?? 0.22
  const maxZoom = opts.maxZoom ?? 1.8

  if (nodes.length === 0 || width <= 0 || height <= 0) {
    return { panX: width * 0.5, panY: height * 0.5, zoom: 1 }
  }

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    const r = n.radius + 14
    if (n.x - r < minX) minX = n.x - r
    if (n.x + r > maxX) maxX = n.x + r
    if (n.y - r < minY) minY = n.y - r
    if (n.y + r > maxY) maxY = n.y + r
  }

  const spanX = Math.max(40, maxX - minX)
  const spanY = Math.max(40, maxY - minY)
  const availW = Math.max(40, width - padding * 2)
  const availH = Math.max(40, height - padding * 2)
  const rawZoom = Math.min(availW / spanX, availH / spanY)
  const zoom = Math.max(minZoom, Math.min(maxZoom, rawZoom))
  const midX = (minX + maxX) * 0.5
  const midY = (minY + maxY) * 0.5

  return {
    panX: width * 0.5 - midX * zoom,
    panY: height * 0.5 - midY * zoom,
    zoom,
  }
}
