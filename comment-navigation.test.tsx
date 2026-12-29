import { expect, spyOn, test } from "bun:test"
import { PluginContextProvider, type Plugin } from "@opencode/plugin/tui"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import { MouseButton, parseKeypress, RGBA, SyntaxStyle } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { createMemo, createSignal, type JSX } from "solid-js"
import type { Comparison } from "./packages/tui/src/review/git"
import * as themes from "./packages/tui/src/context/theme"
import { DiffViewerContent, type DiffFile } from "./packages/tui/src/feature-plugins/system/diff-viewer"
import type { Review } from "./packages/tui/src/review/controller"
import { commentTargets, type Anchor, type LocatedComment } from "./packages/tui/src/review/model"
import * as zed from "./packages/tui/src/review/zed"

test("mixed comments follow displayed rows, with the old side first on split ties", () => {
  const files = [{ file: "a", patch: "@@ -50,3 +10,3 @@\n-old1\n-old2\n+new1\n+new2\n same\n@@ -90 +40 @@\n-old3\n+new3\n" }]
  const comments = [40, 11, 51, 10, 50, 90, 12].map(line => ({
    file: "a", line, end: line, side: line >= 50 ? "old" as const : "new" as const, id: String(line), snippet: "", body: "",
  }))
  const lines = (view: "split" | "unified") => commentTargets(comments, files, [0], view).map(t => t.comment.side === "file" ? "file" : t.comment.line)
  expect(lines("unified")).toEqual([50, 51, 10, 11, 12, 90, 40])
  expect(lines("split")).toEqual([50, 10, 51, 11, 12, 90, 40])
})

function file(file: string, additions: number) {
  const lines = Array.from({ length: additions }, (_, i) => `+${file} line ${i + 1}`)
  return { file, additions, deletions: 0, status: "added" as const, patch: `@@ -0,0 +1,${additions} @@\n${lines.join("\n")}\n` }
}

async function renderReview(single: boolean, getFiles?: (context: number) => DiffFile[], width = 80) {
    const files = [file("a.txt", 60), file("b.txt", 3100)]
    const [comments, setComments] = createSignal<LocatedComment[]>([
      { file: "b.txt", line: 2800, active: false },
      { file: "b.txt", line: 3099 },
      { file: "a.txt", line: 40 },
      { file: "a.txt", line: 30, orphaned: true },
      { file: "a.txt", line: 20 },
    ].map(c => ({ ...c, side: "new" as const, id: String(c.line), end: c.line + (c.line === 40 ? 14 : 1), body: `note ${c.line}`, snippet: "" })))
    const review = {
      comments,
      edit(target: Anchor, existing?: LocatedComment) {
        if (existing) setComments(previous => previous.map(c => c.id === existing.id ? { ...c, body: "Edited" } : c))
        else setComments(previous => [...previous, { ...target, id: "whole", body: "Check naming" }])
      },
      toggle(comment: LocatedComment) {
        setComments(previous => previous.map(c => c.id === comment.id ? { ...c, active: c.active === false } : c))
      },
      remove(comment: LocatedComment) {
        setComments(previous => previous.filter(c => c.id !== comment.id))
      },
    } as unknown as Review
    const commands = new Map<string, KeymapCommand>()
    const [comparison, setComparison] = createSignal<Comparison>()
    const [dialog, setDialog] = createSignal<() => JSX.Element>()
    const fg = RGBA.fromHex("#eeeeee")
    const bg = RGBA.fromHex("#181818")
    const theme = {
      text: { base: fg, muted: fg, action: { secondary: { base: fg }, primary: { disabled: fg, selected: fg } } },
      background: { base: bg, selection: RGBA.fromHex("#446688"), raised: { base: bg, high: bg }, action: { primary: { focused: fg } } },
      diff: { text: { hunkHeader: fg, added: fg }, background: { context: bg, added: bg, removed: bg },
        highlight: { added: fg, removed: fg }, lineNumber: { text: fg, background: { added: bg, removed: bg } } },
    }
    const syntax = spyOn(themes, "useThemes")
    let style!: SyntaxStyle
    const ui = await testRender(() => {
      const renderer = useRenderer()
      style = SyntaxStyle.fromStyles({}, renderer.nativeScene)
      syntax.mockReturnValue({ currentSyntax: () => style })
      const ctx = {
        renderer, theme: { ...theme, surface: () => ({
          text: { ...theme.text, formfield: { selected: fg }, action: { primary: { focused: fg } } },
          background: theme.background,
        }) }, storage: { store: () => [{}] }, ui: { dialog: {
          show: (render: () => JSX.Element) => setDialog(() => render),
          clear: () => setDialog(undefined),
          set: () => {},
        } },
        keymap: { mode: { push: () => () => {} }, shortcuts: () => [], layer(factory: () => { commands: KeymapCommand[] }) {
          for (const command of factory().commands) {
            for (const key of String(command.bind ?? command.id).split(",")) commands.set(key, command)
          }
        } },
      } as unknown as Plugin.Context
      const [lines, setLines] = createSignal(12)
      const patches = createMemo(() => getFiles?.(lines()) ?? files.map(file => ({ ...file, context: lines() })))
      return <PluginContextProvider value={ctx}>
        <DiffViewerContent directory="/work/my project" context={ctx} files={patches()} review={review} preferences={{ single, tree: false }}
          comparison={comparison()} onCompare={request => {
            if (typeof request !== "string") setComparison(request)
          }}
          contextLines={lines()} onContextChange={setLines}
          mode="working" sources={["working"]} onClose={() => {}} onSwitchSource={() => {}} />
        <box position="absolute" width="100%" zIndex={100}>{dialog()?.()}</box>
      </PluginContextProvider>
    }, { width, height: 24 })
    const run = async (key: string, frames = 4) => {
      commands.get(key)!.run()
      for (let i = 0; i < frames; i++) await ui.renderOnce()
    }
    const clickTitle = async (name: string) => {
      const rows = ui.captureCharFrame().split("\n")
      const y = rows.findIndex(row => row.includes(name))
      expect(y).toBeGreaterThanOrEqual(0)
      await ui.mockMouse.click(rows[y].indexOf(name), y)
      await ui.renderOnce()
    }
    return { ui, run, clickTitle, comparison, dispose() {
      syntax.mockRestore()
      ui.renderer.destroy()
      style.destroy()
    } }
}

test("Last commit opens HEAD directly and remains selected in the source picker", async () => {
  const { ui, run, clickTitle, comparison, dispose } = await renderReview(false)
  try {
    await run("diff.switch_source")
    await clickTitle("Last commit")
    expect(comparison()).toEqual({ kind: "show", revision: "HEAD" })
    await run("diff.switch_source")
    expect(ui.captureCharFrame()).toContain("● Last commit")
  } finally {
    dispose()
  }
})

for (const single of [true, false]) {
  test(`clicking a file title collapses and expands its diff in ${single ? "single" : "all"} file view`, async () => {
    const { ui, clickTitle, dispose } = await renderReview(single)
    try {
      await ui.renderOnce()
      await clickTitle("a.txt")
      expect(ui.captureCharFrame()).toContain("▸ a.txt")
      expect(ui.captureCharFrame()).not.toContain("note 20")
      expect(ui.captureCharFrame()).not.toContain("a.txt line 1")
      if (!single) expect(ui.captureCharFrame()).toContain("b.txt line 1")
      await clickTitle("a.txt")
      expect(ui.captureCharFrame()).toContain("▾ a.txt")
      expect(ui.captureCharFrame()).toContain("a.txt line 1")
    } finally {
      dispose()
    }
  })
}

test("collapsing a file preserves its review status", async () => {
  const { ui, run, clickTitle, dispose } = await renderReview(false)
  try {
    await ui.renderOnce()
    await run("diff.mark_reviewed")
    await clickTitle("a.txt")
    expect(ui.captureCharFrame()).toMatch(/▾ a\.txt .*✓/)
    await clickTitle("a.txt")
    expect(ui.captureCharFrame()).toMatch(/▸ a\.txt .*✓/)
  } finally {
    dispose()
  }
})

test("collapse and expand shortcuts keep the current file visible and preserve reviewed marks", async () => {
  const { ui, run, dispose } = await renderReview(false)
  try {
    await ui.renderOnce()
    await run("diff.next_file")
    await run("diff.mark_reviewed")
    await run("alt+left")
    expect(ui.captureCharFrame()).toContain("▸ a.txt")
    expect(ui.captureCharFrame()).toMatch(/▸ b\.txt .*✓/)
    await run("alt+right")
    expect(ui.captureCharFrame()).toMatch(/▾ b\.txt .*✓/)
    expect(ui.captureCharFrame()).toContain("b.txt line 1")
    await run("diff.first")
    expect(ui.captureCharFrame()).toContain("a.txt line 1")
  } finally {
    dispose()
  }
})

test("Ghostty Option+Arrow sequences collapse and expand files", async () => {
  const { ui, run, dispose } = await renderReview(false)
  try {
    await ui.renderOnce()
    for (const [sequence, marker] of [["\x1bb", "▸"], ["\x1bf", "▾"]]) {
      const key = parseKeypress(sequence)
      expect(key?.meta).toBe(true)
      await run(`alt+${key?.name}`)
      expect(ui.captureCharFrame()).toContain(`${marker} a.txt`)
    }
  } finally {
    dispose()
  }
})

test("the file menu collapses and expands every file", async () => {
  const { ui, clickTitle, dispose } = await renderReview(false, () => [file("one.txt", 2), file("two.txt", 2)])
  try {
    await ui.renderOnce()
    for (const [action, marker] of [["Collapse all", "▸"], ["Expand all", "▾"]]) {
      const rows = ui.captureCharFrame().split("\n")
      const y = rows.findIndex(row => row.includes("one.txt"))
      await ui.mockMouse.click(rows[y].indexOf("one.txt"), y, MouseButton.RIGHT)
      await ui.renderOnce()
      await clickTitle(action)
      expect(ui.captureCharFrame()).toContain(`${marker} one.txt`)
      expect(ui.captureCharFrame()).toContain(`${marker} two.txt`)
    }
  } finally {
    dispose()
  }
})

test("jumping to a comment expands its collapsed file", async () => {
  const { ui, run, clickTitle, dispose } = await renderReview(false)
  try {
    await ui.renderOnce()
    await clickTitle("a.txt")
    await run("alt+]")
    expect(ui.captureCharFrame()).toContain("a.txt line 20")
    await clickTitle("a.txt")
    expect(ui.captureCharFrame()).toContain("▸ a.txt")
    expect(ui.captureCharFrame()).toContain("b.txt line 1")
  } finally {
    dispose()
  }
})

test("z opens the middle visible line in Zed after scrolling", async () => {
  const view = await renderReview(false)
  const open = spyOn(zed, "openZedFile").mockResolvedValue(undefined)
  try {
    await view.ui.renderOnce()
    await view.run("alt+]")
    await view.run("z")
    const visible = [...view.ui.captureCharFrame().matchAll(/a\.txt line (\d+)/g)]
    expect(visible.length).toBeGreaterThan(2)
    expect(open).toHaveBeenCalledWith("/work/my project", "a.txt", Number(visible[Math.floor(visible.length / 2)][1]))
  } finally {
    open.mockRestore()
    view.dispose()
  }
})

test("the file menu opens the clicked file at its first visible line in Zed", async () => {
  const view = await renderReview(false, lines => [file("short.txt", 2), modified("second.txt", lines)])
  const open = spyOn(zed, "openZedFile").mockResolvedValue(undefined)
  try {
    await view.ui.renderOnce()
    const rows = view.ui.captureCharFrame().split("\n")
    const y = rows.findIndex(row => row.includes("second.txt"))
    await view.ui.mockMouse.click(rows[y].indexOf("second.txt"), y, MouseButton.RIGHT)
    await view.ui.renderOnce()
    await view.clickTitle("Open file in Zed")
    expect(open).toHaveBeenCalledWith("/work/my project", "second.txt", 38)
  } finally {
    open.mockRestore()
    view.dispose()
  }
})

test("right-clicking code or its line number opens the clicked line in Zed", async () => {
  const view = await renderReview(false)
  const open = spyOn(zed, "openZedFile").mockResolvedValue(undefined)
  try {
    await view.ui.renderOnce()
    await view.run("alt+]")
    for (const [line, label] of [[21, "a.txt line 21"], [23, "23"]] as const) {
      const rows = view.ui.captureCharFrame().split("\n")
      const y = rows.findIndex(row => row.includes(`a.txt line ${line}`))
      await view.ui.mockMouse.click(rows[y].indexOf(label), y, MouseButton.RIGHT)
      await view.ui.renderOnce()
      expect(view.ui.captureCharFrame()).not.toContain("Mark complete")
      await view.clickTitle("Open file in Zed")
      expect(open).toHaveBeenLastCalledWith("/work/my project", "a.txt", line)
    }
  } finally {
    open.mockRestore()
    view.dispose()
  }
})

test("Alt+Z opens the current project in Zed's Git diff view", async () => {
  const view = await renderReview(false)
  const open = spyOn(zed, "openZedDiff").mockResolvedValue(undefined)
  try {
    await view.run("alt+z")
    expect(open).toHaveBeenCalledWith("/work/my project")
  } finally {
    open.mockRestore()
    view.dispose()
  }
})

function modified(name: string, context: number): DiffFile {
  const range = `${50 - context},${2 * context + 1}`
  const rows = Array.from({ length: 2 * context + 1 }, (_, i) => {
    const line = 50 - context + i
    return line === 50 ? `-${name} before\n+${name} after` : ` ${name} line ${line}`
  })
  return { file: name, status: "modified", additions: 1, deletions: 1,
    patch: `@@ -${range} +${range} @@\n${rows.join("\n")}\n` }
}

test("single-file and tree headers show line totals for the whole diff", async () => {
  const { ui, run, dispose } = await renderReview(true, lines => [
    modified("a.txt", lines), file("b.txt", 30),
  ], 140)
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("+31 -1 0/2")
    await run("diff.toggle_file_tree")
    expect(ui.captureCharFrame()).toContain("+31 -1 0/2")
  } finally {
    dispose()
  }
})

for (const width of [80, 120]) {
  test(`${width < 100 ? "unified" : "split"} context changes keep the center line or nearest change in place`, async () => {
    const { ui, run, dispose } = await renderReview(false, lines => [
      file("base.txt", 30), modified("first.txt", lines), modified("second.txt", lines), file("third.txt", 60),
    ], width)
    const row = (text: string) => ui.captureCharFrame().split("\n").findIndex(line => line.includes(text))
    try {
      await ui.renderOnce()
      await run("diff.next_file")
      await run("diff.next_file")
      const original = row("second.txt line 46")
      expect(original).toBeGreaterThan(0)
      await run("+", 1)
      expect(row("second.txt line 46")).toBe(original)
      await ui.renderOnce()
      expect(row("second.txt line 46")).toBe(original)
      await run("0")
      expect(row("second.txt line 46")).toBe(original)
      const change = row("second.txt after")
      expect(change).toBeGreaterThan(0)
      for (let i = 0; i < 3; i++) await run("-")
      expect(row("second.txt line 46")).toBe(-1)
      expect(row("second.txt after")).toBe(change)
      await run("0")
      expect(row("second.txt after")).toBe(change)
    } finally {
      dispose()
    }
  })
}

test("hover reveals truncated filenames without resizing the tree", async () => {
  const name = "diff-viewer-file-tree-with-a-long-name.txt"
  const { ui, run, dispose } = await renderReview(true, () => [file("a.txt", 60), file(name, 2)], 120)
  try {
    await run("diff.toggle_file_tree")
    const rows = () => ui.captureCharFrame().split("\n")
    const y = rows().findIndex(line => line.includes("…") && line.includes(".txt") && line.includes("diff"))
    expect(y).toBeGreaterThan(0)
    const initial = rows()[y]
    const x = initial.indexOf("…")
    const column = () => rows().find(line => line.includes("a.txt line 8"))!.indexOf("a.txt line 8")
    const before = column()
    await ui.mockMouse.moveTo(x, y)
    await ui.renderOnce()
    expect(rows()[y]).toContain(name)
    expect(column()).toBe(before)
    await ui.mockMouse.moveTo(0, 0)
    await ui.renderOnce()
    expect(rows()[y]).toBe(initial)
    await ui.mockMouse.moveTo(x, y)
    await ui.renderOnce()
    await ui.mockMouse.click(x, y)
    for (let i = 0; i < 4; i++) await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain(`${name} line 1`)
  } finally {
    dispose()
  }
})

test("the file menu highlights only the hovered row and clears it on leave", async () => {
  const { ui, dispose } = await renderReview(true)
  try {
    await ui.renderOnce()
    const rows = ui.captureCharFrame().split("\n")
    const y = rows.findIndex(row => row.includes("a.txt"))
    const x = rows[y].indexOf("a.txt")
    await ui.mockMouse.click(x, y, MouseButton.RIGHT)
    await ui.renderOnce()
    const colors = () => ui.captureSpans().lines.slice(y + 1, y + 3).map(row =>
      row.spans.find(span => /Mark complete|Add file comment/.test(span.text))!.bg)
    const [idle] = colors()
    expect(colors()).toEqual([idle, idle])
    await ui.mockMouse.moveTo(x + 3, y + 1)
    await ui.renderOnce()
    const [highlight] = colors()
    expect(highlight).not.toEqual(idle)
    expect(colors()).toEqual([highlight, idle])
    await ui.mockMouse.moveTo(x + 3, y + 2)
    await ui.renderOnce()
    expect(colors()).toEqual([idle, highlight])
    await ui.mockMouse.moveTo(0, 0)
    await ui.renderOnce()
    expect(colors()).toEqual([idle, idle])
  } finally {
    dispose()
  }
})

test("the file menu adds a whole-file comment alongside line comments and navigation returns to it", async () => {
  const { ui, run, dispose } = await renderReview(true)
  try {
    await ui.renderOnce()
    const click = async (label: string, button: MouseButton.LEFT | MouseButton.RIGHT = MouseButton.LEFT) => {
      const rows = ui.captureCharFrame().split("\n")
      const y = rows.findIndex(row => row.includes(label))
      expect(y).toBeGreaterThanOrEqual(0)
      await ui.mockMouse.click(rows[y].indexOf(label), y, button)
      await ui.renderOnce()
    }
    await click("a.txt", MouseButton.RIGHT)
    await click("Add file comment")
    expect(ui.captureCharFrame()).toContain("● file: Check naming")
    await click("20-21: note 20")
    for (let i = 0; i < 4; i++) await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("a.txt line 20")
    await run("alt+[")
    expect(ui.captureCharFrame()).toContain("● file: Check naming")
  } finally {
    dispose()
  }
})

test("right-click actions edit, toggle and delete only the selected comment", async () => {
  const { ui, dispose } = await renderReview(true)
  try {
    await ui.renderOnce()
    const click = async (label: string, right = false) => {
      const rows = ui.captureCharFrame().split("\n")
      const y = rows.findIndex(row => row.includes(label))
      expect(y).toBeGreaterThanOrEqual(0)
      await ui.mockMouse.click(rows[y].indexOf(label), y, right ? MouseButton.RIGHT : MouseButton.LEFT)
      await ui.renderOnce()
    }
    await click("a.txt", true)
    await click("Add file comment")
    await click("note 20", true)
    expect(ui.captureCharFrame()).not.toContain("Mark complete")
    await click("Turn off")
    expect(ui.captureCharFrame()).toContain("○ 20-21: note 20")
    await click("note 20", true)
    await click("Turn on")
    expect(ui.captureCharFrame()).toContain("● 20-21: note 20")
    await click("Check naming", true)
    await click("Edit")
    expect(ui.captureCharFrame()).toContain("file: Edited")
    await click("file: Edited", true)
    await click("Delete")
    expect(ui.captureCharFrame()).not.toContain("file: Edited")
    expect(ui.captureCharFrame()).toContain("20-21: note 20")
  } finally {
    dispose()
  }
})

test("the full comment row stays highlighted while its context menu is open", async () => {
  const { ui, dispose } = await renderReview(true)
  try {
    await ui.renderOnce()
    const rows = ui.captureCharFrame().split("\n")
    const y = rows.findIndex(row => row.includes("note 20"))
    const background = () => ui.captureSpans().lines[y].spans.find(span => span.text.includes("note 20"))!.bg
    const initial = background()
    await ui.mockMouse.moveTo(70, y)
    await ui.renderOnce()
    expect(background()).not.toEqual(initial)
    const highlighted = background()
    const cells = ui.captureSpans().lines[y].spans.flatMap(span => Array(span.width).fill(span.bg))
    expect(cells[70]).toEqual(highlighted)
    await ui.mockMouse.click(70, y, MouseButton.RIGHT)
    await ui.renderOnce()
    await ui.mockMouse.moveTo(72, y + 1)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Turn off")
    expect(background()).toEqual(highlighted)
    await ui.mockMouse.moveTo(0, 0)
    await ui.renderOnce()
    expect(background()).toEqual(highlighted)
    await ui.mockMouse.click(0, 0)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("Turn off")
    expect(background()).toEqual(initial)
  } finally {
    dispose()
  }
})

test("context shortcuts and buttons adjust by four lines down to zero and preserve reviewed marks", async () => {
  const { ui, run, dispose } = await renderReview(true)
  try {
    await ui.renderOnce()
    await run("diff.mark_reviewed")
    const click = async (button: string, expected: number) => {
      const rows = ui.captureCharFrame().split("\n")
      const y = rows.findIndex(row => row.includes("Context:"))
      await ui.mockMouse.click(rows[y].lastIndexOf(button), y)
      await ui.renderOnce()
      expect(ui.captureCharFrame()).toContain(`Context: − ${expected} +`)
      expect(ui.captureCharFrame()).toContain("1/2")
    }
    await click("+", 16)
    await run("+")
    expect(ui.captureCharFrame()).toContain("Context: − 20 +")
    await run("-")
    expect(ui.captureCharFrame()).toContain("Context: − 16 +")
    for (const lines of [12, 8, 4, 0, 0]) await click("−", lines)
    await run("-")
    expect(ui.captureCharFrame()).toContain("Context: − 0 +")
    await run("shift+=")
    expect(ui.captureCharFrame()).toContain("Context: − 4 +")
    await run("=")
    expect(ui.captureCharFrame()).toContain("Context: − 8 +")
    await run("0")
    expect(ui.captureCharFrame()).toContain("Context: − 12 +")
    await click("+", 16)
    await run("0")
    expect(ui.captureCharFrame()).toContain("Context: − 12 +")
  } finally {
    dispose()
  }
})

test("the footer hides scroll progress when the diff fits", async () => {
  const { ui, run, dispose } = await renderReview(false, () => [file("short.txt", 2)])
  try {
    await run("diff.first")
    expect(ui.captureCharFrame()).toContain("short.txt line 2")
    expect(ui.captureCharFrame()).not.toContain("%")
  } finally {
    dispose()
  }
})

for (const single of [false, true]) {
  test(`scroll progress covers ${single ? "the selected file" : "all files"}`, async () => {
    const { ui, run, dispose } = await renderReview(single)
    const progress = () => Number(ui.captureCharFrame().match(/Context:.*?(\d+)%/)?.[1])
    try {
      await run("diff.first")
      expect(progress()).toBe(0)
      await run("alt+]")
      expect(ui.captureCharFrame()).toContain("a.txt line 20")
      if (single) expect(progress()).toBeGreaterThan(10)
      else expect(progress()).toBeLessThan(2)
      await run("diff.last")
      expect(progress()).toBe(100)
    } finally {
      dispose()
    }
  })

  test(`${single ? "single" : "all"} file navigation wraps, skips orphans and reveals offscreen comments`, async () => {
    const { ui, run, dispose } = await renderReview(single)
    const checkPosition = (line: string) => {
      const rows = ui.captureCharFrame().split("\n")
      const header = rows.findIndex(text => text.includes("+60") || text.includes("+3100"))
      expect(header).toBeGreaterThanOrEqual(0)
      expect(rows[header + 1]).toMatch(/^\s*$/)
      expect(rows[header + 5]).toContain(line)
    }
    const jump = async (key: string, line: string) => {
      await run(key)
      checkPosition(line)
    }
    try {
      await ui.renderOnce()
      const lines = ui.captureCharFrame().split("\n")
      const y = lines.findIndex(line => line.includes("note 20"))
      expect(lines[y]).toContain("20-21: note 20")
      expect(lines[y]).not.toContain("a.txt")
      await ui.mockMouse.click(lines[y].indexOf("note 20"), y)
      for (let i = 0; i < 4; i++) await ui.renderOnce()
      checkPosition("a.txt line 20")
      await jump("alt+]", "a.txt line 40")
      await jump("alt+]", "b.txt line 2800")
      await run("alt+]")
      expect(ui.captureCharFrame()).toContain("b.txt line 3100")
      await jump("alt+]", "a.txt line 20")
      await run("alt+[")
      expect(ui.captureCharFrame()).toContain("b.txt line 3100")
      await jump("alt+[", "b.txt line 2800")
      await run("diff.mark_reviewed")
      expect(ui.captureCharFrame()).not.toContain("b.txt line 2800")
      await run("diff.first")
      await jump("alt+]", single ? "b.txt line 2800" : "a.txt line 20")
      if (!single) {
        await run("alt+[")
        expect(ui.captureCharFrame()).toContain("b.txt line 3100")
      }
      expect(ui.captureCharFrame()).toContain("1/2")
    } finally {
      dispose()
    }
  })
}
