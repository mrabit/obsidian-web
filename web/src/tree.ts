export interface NoteEntryLike {
  path: string
  bytes: number
  mtime: string
}

export interface TreeFolderNode {
  type: 'folder'
  name: string
  path: string
  children: TreeNode[]
}

export interface TreeFileNode {
  type: 'file'
  name: string
  displayName: string
  path: string
  bytes: number
  mtime: string
}

export type TreeNode = TreeFolderNode | TreeFileNode

const COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

function sortNodes(nodes: TreeNode[]): TreeNode[] {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1
    return COLLATOR.compare(a.name, b.name)
  })
  for (const node of nodes) {
    if (node.type === 'folder') sortNodes(node.children)
  }
  return nodes
}

/** 将扁平笔记列表转为树形目录：文件夹在前、文件在后，同级按自然顺序排序 */
export function buildNoteTree(notes: NoteEntryLike[]): TreeNode[] {
  const root: TreeNode[] = []
  const folderMap = new Map<string, TreeFolderNode>()

  for (const note of notes) {
    const parts = note.path.split('/')
    let currentChildren = root
    let currentPath = ''

    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      currentPath = currentPath ? `${currentPath}/${seg}` : seg
      let folder = folderMap.get(currentPath)
      if (!folder) {
        folder = { type: 'folder', name: seg, path: currentPath, children: [] }
        folderMap.set(currentPath, folder)
        currentChildren.push(folder)
      }
      currentChildren = folder.children
    }

    const fileName = parts[parts.length - 1]
    currentChildren.push({
      type: 'file',
      name: fileName,
      displayName: fileName.replace(/\.md$/i, ''),
      path: note.path,
      bytes: note.bytes,
      mtime: note.mtime,
    })
  }

  return sortNodes(root)
}

/** 返回某篇笔记的所有祖先目录路径（从顶层到直接父目录），用于自动展开目录树 */
export function ancestorFolders(notePath: string): string[] {
  const parts = notePath.split('/')
  if (parts.length <= 1) return []
  const out: string[] = []
  let acc = ''
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i]
    out.push(acc)
  }
  return out
}

/** Quick Switcher 过滤排序：空词按最近修改倒序，有词时文件名命中优先于路径命中 */
export function filterQuickSwitch<T extends { path: string; mtime: string }>(
  notes: T[],
  query: string,
  limit = 30,
): T[] {
  const q = query.trim().toLowerCase()
  if (!q) {
    return [...notes].sort((a, b) => b.mtime.localeCompare(a.mtime)).slice(0, limit)
  }

  const tokens = q.split(/\s+/).filter(Boolean)
  const scored: Array<{ item: T; score: number }> = []

  for (const item of notes) {
    const pathLower = item.path.toLowerCase()
    if (!tokens.every((t) => pathLower.includes(t))) continue
    const fileName = pathLower.slice(pathLower.lastIndexOf('/') + 1).replace(/\.md$/, '')
    let score = 0
    if (fileName === q) score += 100
    else if (fileName.startsWith(q)) score += 60
    else if (tokens.every((t) => fileName.includes(t))) score += 40
    else score += 10
    scored.push({ item, score })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return COLLATOR.compare(a.item.path, b.item.path)
  })
  return scored.slice(0, limit).map((s) => s.item)
}
