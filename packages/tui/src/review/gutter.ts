import { RGBA, type CliRenderer, type CodeRenderable, type DiffRenderable, type LineNumberRenderable, type LineSign, type MouseEvent } from "@opentui/core"
import { onCleanup } from "solid-js"
import { tint } from "../theme/color"
import type { Review } from "./controller"
import { ACTIVE_MARKER_COLOR, anchor, isActive, marker, type Comment, type Point } from "./model"

const amber = RGBA.fromHex(ACTIVE_MARKER_COLOR)
const transparent = RGBA.fromInts(0, 0, 0, 0)

function gutters(node: DiffRenderable) {
  return node.getChildren().filter((child): child is LineNumberRenderable => "getLineNumbers" in child)
}

// Each rendered hunk has its own line map. Unified context rows belong to both sides.
function* sourceRows(node: DiffRenderable, gutter: LineNumberRenderable, signs = gutter.getLineSigns()) {
  const split = node.view === "split"
  const left = split && gutters(node)[0] === gutter
  let old = Number(/^@@ -(\d+)/m.exec(node.diff)?.[1])
  for (const [row, line] of gutter.getLineNumbers()) {
    if (split) {
      yield { row, old: left ? line : undefined, new: left ? undefined : line }
      continue
    }
    const sign = signs.get(row)?.after?.trim().at(-1)
    yield { row, old: sign === "+" ? undefined : old, new: sign === "-" ? undefined : line }
    if (sign !== "+") old++
  }
}

export type ScreenLine = Point & { y: number }

export function* visibleNewLines(node: DiffRenderable, top: number, bottom: number) {
  for (const gutter of gutters(node)) {
    const code = gutter.getChildren().find((child): child is CodeRenderable => "lineInfo" in child)
    if (!code) continue
    const rows = code.lineInfo.lineSources
    const numbers = gutter.getLineNumbers()
    const signs = gutter.getLineSigns()
    for (let y = Math.max(top, code.y); y < Math.min(bottom, code.y + rows.length); y++) {
      const row = rows[y - code.y]
      const line = numbers.get(row)
      if (line !== undefined && sideOf(node, gutter, row, signs) === "new") yield { line, y }
    }
  }
}

export function contextAnchors(node: DiffRenderable, center: number) {
  let nearest: ScreenLine | undefined
  let change: ScreenLine | undefined
  for (const gutter of gutters(node)) {
    const code = gutter.getChildren().find((child): child is CodeRenderable => "lineInfo" in child)
    if (!code) continue
    const signs = gutter.getLineSigns()
    const rows = code.lineInfo.lineSources
    let offset = 0
    for (const source of sourceRows(node, gutter, signs)) {
      while (offset < rows.length && rows[offset] < source.row) offset++
      if (rows[offset] !== source.row) continue
      const side = source.new === undefined ? "old" : "new"
      const line = source[side]
      if (line === undefined) continue
      const y = code.y + offset
      const distance = Math.abs(y - center)
      if (!nearest || distance < Math.abs(nearest.y - center)) nearest = { side, line, y }
      if (signs.get(source.row)?.after?.trim() && (!change || distance < Math.abs(change.y - center))) {
        change = { side, line, y }
      }
    }
  }
  return [nearest, change].filter((point): point is ScreenLine => !!point)
}

export function commentBounds<T extends Point & { end: number }>(node: DiffRenderable, comment: T) {
  for (const gutter of gutters(node)) {
    const code = gutter.getChildren().find((child): child is CodeRenderable => "lineInfo" in child)
    if (!code) continue
    let first: number | undefined
    let last: number | undefined
    for (const source of sourceRows(node, gutter)) {
      const line = source[comment.side]
      if (line === comment.line) first = source.row
      if (line === comment.end) last = source.row
    }
    if (first === undefined || last === undefined) continue
    const rows = code.lineInfo.lineSources
    const start = rows.indexOf(first)
    const end = rows.lastIndexOf(last)
    if (start >= 0 && end >= start) return { top: code.y + start, bottom: code.y + end }
  }
}

function sideOf(node: DiffRenderable, gutter: LineNumberRenderable, row: number, signs?: Map<number, LineSign>): Point["side"] {
  if (node.view === "split") return gutters(node)[0] === gutter ? "old" : "new"
  return (signs ?? gutter.getLineSigns()).get(row)?.after?.endsWith("-") ? "old" : "new"
}

function markerColumn(gutter: LineNumberRenderable, code: CodeRenderable) {
  const layout = gutter.getGutterLayout()
  return code.x - layout.paddingRight - Math.max(2, layout.minAfterWidth)
}

function paintMarkers(gutter: LineNumberRenderable, starts: Map<number, Comment>) {
  const cells = gutter.getChildren().find(child => "getLineSigns" in child)
  const code = gutter.getChildren().find((child): child is CodeRenderable => "lineInfo" in child)
  if (!cells || !code || !starts.size) return
  const previous = cells.renderAfter
  // OpenTUI shares a foreground across the entire sign. Leave the trailing +/- cell untouched.
  cells.renderAfter = function (buffer, delta) {
    previous?.call(this, buffer, delta)
    const x = markerColumn(gutter, code)
    const sources = code.lineInfo.lineSources
    const numbers = gutter.getLineNumbers()
    const muted = gutter.fg
    for (const [row, comment] of starts) {
      const offset = sources.indexOf(row)
      const line = numbers.get(row)
      if (offset < 0 || line === undefined) continue
      const digits = String(line)
      buffer.drawText(digits + marker(comment), x - digits.length, code.y + offset,
        isActive(comment) ? amber : muted, transparent)
    }
  }
  return () => { if (!cells.isDestroyed) cells.renderAfter = previous }
}

function gutterHit(node: DiffRenderable, x: number, y: number, includeCode = false) {
  for (const gutter of gutters(node)) {
    const code = gutter.getChildren().find((child): child is CodeRenderable => "lineInfo" in child)
    if (!code || x < gutter.x || x >= code.x + (includeCode ? code.width : 0) || y < code.y || y >= code.y + code.height) continue
    const sources = code.lineInfo.lineSources
    const row = sources[y - code.y]
    const line = gutter.getLineNumbers().get(row)
    if (line === undefined) continue
    const markerX = markerColumn(gutter, code)
    const onMarker = x === markerX && sources[y - code.y - 1] !== row
    return { gutter, row, point: { line, side: sideOf(node, gutter, row) }, onMarker }
  }
}

export function hit(node: DiffRenderable, x: number, y: number): Point | undefined {
  return gutterHit(node, x, y)?.point
}

export function lineAt(node: DiffRenderable, x: number, y: number) {
  return gutterHit(node, x, y, true)?.point.line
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

export function attach(node: DiffRenderable, review: Review, file: string, renderer: CliRenderer, selection: () => RGBA,
  focused: () => string | undefined = () => undefined) {
  const markers = new WeakMap<Map<number, number>, Map<number, Comment>>()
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
      const id = markers.get(release.gutter.getLineNumbers())?.get(release.row)?.id
      const comment = review.comments().find(c => c.id === id && !c.orphaned)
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
    const relevant = comments.filter(c => !c.orphaned && c.file === file).filter(c => c.side !== "file")
    const focus = focused()
    const key = relevant.map(c => `${c.id}:${c.side}:${c.line}:${c.end}:${marker(c)}:${c.id === focus}`).join(",")
    if (drag && key !== version) return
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
      restore.get(gutter)?.()
      const starts = new Map<number, Comment>()
      markers.set(numbers, starts)
      const colors = gutter.getLineColors()
      const painted: number[] = []
      const accent = selection()
      const priority = (c: Comment) => c.id === focus ? 2 : isActive(c) ? 1 : 0
      const ordered = relevant.toSorted((a, b) => priority(b) - priority(a))
      for (const source of sourceRows(node, gutter, signs)) {
        const { row } = source
        const range = ordered.find(c => {
          const line = source[c.side]
          return line !== undefined && line >= c.line && line <= c.end
        })
        if (!range) continue
        const base = colors.gutter.get(row) ?? gutter.bg
        const color = range.id === focus ? accent : isActive(range) ? tint(base, accent, 0.55) : tint(base, gutter.fg, 0.2)
        gutter.setLineColor(row, { gutter: color, content: colors.content.get(row) })
        painted.push(row)
        const c = ordered.find(c => source[c.side] === c.line)
        if (!c) continue
        starts.set(row, c)
        const sign = signs.get(row)
        marked.set(row, { ...sign, after: `${marker(c)}${sign?.after?.trim() || " "}` })
      }
      gutter.setLineSigns(marked)
      const restorePaint = paintMarkers(gutter, starts)
      restore.set(gutter, () => {
        restorePaint?.()
        if (gutter.isDestroyed || numbers !== gutter.getLineNumbers()) return
        markers.delete(numbers)
        gutter.setLineSigns(signs)
        for (const row of painted) gutter.setLineColor(row, { gutter: colors.gutter.get(row), content: colors.content.get(row) })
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
