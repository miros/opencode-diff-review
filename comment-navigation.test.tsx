import { expect, spyOn, test } from "bun:test"
import { PluginContextProvider, type Plugin } from "@opencode/plugin/tui"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import { RGBA, SyntaxStyle } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import * as themes from "./packages/tui/src/context/theme"
import { DiffViewerContent } from "./packages/tui/src/feature-plugins/system/diff-viewer"
import type { Review } from "./packages/tui/src/review/controller"
import { commentTargets } from "./packages/tui/src/review/model"

test("mixed comments follow displayed rows, with the old side first on split ties", () => {
  const files = [{ file: "a", patch: "@@ -50,3 +10,3 @@\n-old1\n-old2\n+new1\n+new2\n same\n@@ -90 +40 @@\n-old3\n+new3\n" }]
  const comments = [40, 11, 51, 10, 50, 90, 12].map(line => ({
    file: "a", line, end: line, side: line >= 50 ? "old" as const : "new" as const, id: String(line), snippet: "", body: "",
  }))
  const lines = (view: "split" | "unified") => commentTargets(comments, files, [0], view).map(t => t.comment.line)
  expect(lines("unified")).toEqual([50, 51, 10, 11, 12, 90, 40])
  expect(lines("split")).toEqual([50, 10, 51, 11, 12, 90, 40])
})

function file(file: string, additions: number) {
  const lines = Array.from({ length: additions }, (_, i) => `+${file} line ${i + 1}`)
  return { file, additions, deletions: 0, status: "added" as const, patch: `@@ -0,0 +1,${additions} @@\n${lines.join("\n")}\n` }
}

for (const single of [false, true]) {
  test(`${single ? "single" : "all"} file navigation wraps, skips orphans and reveals offscreen comments`, async () => {
    const files = [file("a.txt", 60), file("b.txt", 3100)]
    const comments = [
      { file: "b.txt", line: 2800, active: false },
      { file: "b.txt", line: 3099 },
      { file: "a.txt", line: 40 },
      { file: "a.txt", line: 30, orphaned: true },
      { file: "a.txt", line: 20 },
    ].map(c => ({ ...c, side: "new", id: String(c.line), end: c.line + (c.line === 40 ? 14 : 1), body: `note ${c.line}`, snippet: "" }))
    const review = { comments: () => comments } as unknown as Review
    const commands = new Map<string, KeymapCommand>()
    const fg = RGBA.fromHex("#eeeeee")
    const bg = RGBA.fromHex("#181818")
    const theme = {
      text: { base: fg, muted: fg, action: { secondary: { base: fg }, primary: { disabled: fg } } },
      background: { base: bg, selection: RGBA.fromHex("#446688"), raised: { high: bg }, action: { primary: { focused: fg } } },
      diff: { text: { hunkHeader: fg }, background: { context: bg, added: bg, removed: bg },
        highlight: { added: fg, removed: fg }, lineNumber: { text: fg, background: { added: bg, removed: bg } } },
    }
    const syntax = spyOn(themes, "useThemes")
    let style!: SyntaxStyle
    const ui = await testRender(() => {
      const renderer = useRenderer()
      style = SyntaxStyle.fromStyles({}, renderer.nativeScene)
      syntax.mockReturnValue({ currentSyntax: () => style })
      const ctx = {
        renderer, theme, storage: { store: () => [{}] }, ui: { dialog: {} },
        keymap: { shortcuts: () => [], layer(factory: () => { commands: KeymapCommand[] }) {
          for (const command of factory().commands) commands.set(String(command.bind ?? command.id), command)
        } },
      } as unknown as Plugin.Context
      return <PluginContextProvider value={ctx}>
        <DiffViewerContent context={ctx} files={files} review={review} preferences={{ single, tree: false }}
          mode="working" sources={["working"]} onClose={() => {}} onSwitchSource={() => {}} />
      </PluginContextProvider>
    }, { width: 80, height: 24 })
    const run = async (key: string) => {
      commands.get(key)!.run()
      for (let i = 0; i < 4; i++) await ui.renderOnce()
    }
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
      syntax.mockRestore()
      ui.renderer.destroy()
      style.destroy()
    }
  })
}
