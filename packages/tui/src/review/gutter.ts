import type { CliRenderer, CodeRenderable, DiffRenderable, LineNumberRenderable, LineSign, MouseEvent, RGBA } from "@opentui/core"
import { onCleanup } from "solid-js"
import type { Review } from "./controller"
import { anchor, isActive, marker, type Comment, type Point } from "./model"

function markedComment(comments: Comment[], point: Point) {
  const matches = comments.filter(c => c.line === point.line && c.side === point.side)
  return matches.find(isActive) ?? matches[0]
}

function gutters(node: DiffRenderable) {
  return node.getChildren().filter((child): child is LineNumberRenderable => "getLineNumbers" in child)
}

function sideOf(node: DiffRenderable, gutter: LineNumberRenderable, row: number, signs?: Map<number, LineSign>): Point["side"] {
  if (node.view === "split") return gutters(node)[0] === gutter ? "old" : "new"
  return (signs ?? gutter.getLineSigns()).get(row)?.after?.endsWith("-") ? "old" : "new"
}

function gutterHit(node: DiffRenderable, x: number, y: number) {
  for (const gutter of gutters(node)) {
    const code = gutter.getChildren().find((child): child is CodeRenderable => "lineInfo" in child)
    if (!code || x < gutter.x || x >= code.x || y < code.y || y >= code.y + code.height) continue
    const sources = code.lineInfo.lineSources
    const row = sources[y - code.y]
    const line = gutter.getLineNumbers().get(row)
    if (line === undefined) continue
    const layout = gutter.getGutterLayout()
    // The marker and diff sign occupy two cells after the line number.
    const markerX = code.x - layout.paddingRight - Math.max(2, layout.minAfterWidth)
    const onMarker = x === markerX && sources[y - code.y - 1] !== row
    return { gutter, point: { line, side: sideOf(node, gutter, row) }, onMarker }
  }
}

export function hit(node: DiffRenderable, x: number, y: number): Point | undefined {
  return gutterHit(node, x, y)?.point
}

function preview(node: DiffRenderable, gutter: LineNumberRenderable, start: Point, color: RGBA) {
  const numbers = gutter.getLineNumbers()
  const colors = gutter.getLineColors()
  const signs = gutter.getLineSigns()
  const rows = [...numbers].filter(([row]) => node.view === "split" || sideOf(node, gutter, row, signs) === start.side)
  let end: number | undefined
  const highlight = (point?: Point) => {
    if (gutter.isDestroyed || gutter.getLineNumbers() !== numbers) return
    const next = point?.side === start.side ? point.line : undefined
    if (next === end) return
    const includes = (line: number, to?: number) =>
      to !== undefined && line >= Math.min(start.line, to) && line <= Math.max(start.line, to)
    for (const [row, line] of rows) {
      const selected = includes(line, next)
      if (selected === includes(line, end)) continue
      // OpenTUI derives a new code background unless we supply the original one.
      gutter.setLineColor(row, { gutter: selected ? color : colors.gutter.get(row), content: colors.content.get(row) })
    }
    end = next
  }
  highlight(start)
  return { start, highlight }
}

export function attach(node: DiffRenderable, review: Review, file: string, renderer: CliRenderer, selection: () => RGBA) {
  let drag: (ReturnType<typeof preview> & { onMarker: boolean }) | undefined
  node.onMouseDown = event => {
    drag?.highlight()
    drag = undefined
    const target = event.button === 0 ? gutterHit(node, event.x, event.y) : undefined
    if (!target) return
    event.stopPropagation()
    drag = { ...preview(node, target.gutter, target.point, selection()), onMarker: target.onMarker }
  }
  node.onMouseDrag = event => {
    if (!drag) return
    event.stopPropagation()
    drag.highlight(hit(node, event.x, event.y))
  }
  const finish = (event: MouseEvent) => {
    if (!drag) return
    const { start: a, onMarker } = drag
    drag.highlight()
    drag = undefined
    const release = gutterHit(node, event.x, event.y)
    if (!release) return
    event.stopPropagation()
    const b = release.point
    if (onMarker && release.onMarker && a.line === b.line && a.side === b.side) {
      const comment = markedComment(review.comments().filter(c => !c.orphaned && c.file === file), a)
      if (comment) return void review.manage(comment)
    }
    const target = anchor(file, node.diff, a, b)
    if (!target) return
    const existing = review.comments().find(c => !c.orphaned && c.file === file && c.side === a.side &&
      c.line === target.line && c.end === target.end && c.snippet === target.snippet)
    if (existing) void review.manage(existing)
    else void review.edit(target)
  }
  node.onMouseUp = finish
  node.onMouseDragEnd = finish

  // DiffRenderable replaces its line maps on reflow. Reapply markers only when
  // those maps or the set of pending anchors change.
  const previous = node.onLifecyclePass
  let version = ""
  let seen = new WeakSet<Map<number, number>>()
  const restore = new Map<LineNumberRenderable, () => void>()
  node.onLifecyclePass = () => {
    previous?.()
    const comments = review.comments()
    if (!comments.length && !version) return
    const relevant = comments.filter(c => !c.orphaned && c.file === file)
    const key = relevant.map(c => `${c.id}:${c.line}:${marker(c)}`).join(",")
    if (key !== version) {
      restore.forEach(fn => fn())
      restore.clear()
      seen = new WeakSet()
      version = key
    }
    if (!version) return
    for (const gutter of gutters(node)) {
      const numbers = gutter.getLineNumbers()
      if (seen.has(numbers)) continue
      seen.add(numbers)
      const signs = gutter.getLineSigns()
      const marked = new Map(signs)
      for (const [row, line] of numbers) {
        const c = markedComment(relevant, { line, side: sideOf(node, gutter, row, signs) })
        if (!c) continue
        const sign = signs.get(row)
        marked.set(row, { ...sign, after: `${marker(c)}${sign?.after?.trim() || " "}` })
      }
      gutter.setLineSigns(marked)
      restore.set(gutter, () => {
        if (!gutter.isDestroyed && numbers === gutter.getLineNumbers()) gutter.setLineSigns(signs)
      })
    }
  }
  renderer.registerLifecyclePass(node)
  onCleanup(() => {
    drag?.highlight()
    if (node.isDestroyed) return
    node.onLifecyclePass = previous
    if (!previous) renderer.unregisterLifecyclePass(node)
    restore.forEach(fn => fn())
  })
}
