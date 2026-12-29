import { expect, test } from "bun:test"
import { PluginContextProvider, type Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { createSignal, type JSX } from "solid-js"
import { chooseCommentAction, promptComment } from "./packages/tui/src/review/comment-dialog"
import { createReview } from "./packages/tui/src/review/controller"
import { showComments } from "./packages/tui/src/review/list"

async function renderDialog(height: number, show: (ctx: Plugin.Context) => void) {
  const keys = new Map<string, () => void>()
  const ui = await testRender(() => {
    const [render, setRender] = createSignal<() => JSX.Element>()
    let close: (() => void) | undefined
    const ctx = {
      renderer: useRenderer(),
      theme: { surface: () => ({
        text: { base: "#ffffff", muted: "#aaaaaa", action: { secondary: { base: "#00ffff" } } },
        background: { formfield: { base: "#111111" }, raised: { high: "#222222" } },
      }) },
      ui: { dialog: {
        show(content: () => JSX.Element, onClose?: () => void) { close = onClose; setRender(() => content) },
        clear() { keys.clear(); setRender(undefined); close?.() },
        set() {},
      } },
      keymap: { layer(factory: () => { commands: { bind: string; run: () => void }[] }) {
        for (const command of factory().commands) {
          for (const key of command.bind.split(",")) keys.set(key, command.run)
        }
      } },
    } as unknown as Plugin.Context
    show(ctx)
    return <PluginContextProvider value={ctx}>{render()?.()}</PluginContextProvider>
  }, { width: 70, height })
  await ui.renderOnce()
  return { ...ui, press: (key: string) => keys.get(key)!() }
}

test("the whole-file editor shows the path without a line preview", async () => {
  const ui = await renderDialog(20, ctx => {
    void promptComment(ctx, { file: "a.ts", side: "file" })
  })
  try {
    expect(ui.captureCharFrame()).toContain("a.ts (whole file)")
    expect(ui.renderer.root.findDescendantById("review-comment-preview")).toBeFalsy()
    ui.press("escape")
  } finally {
    ui.renderer.destroy()
  }
})

async function open(value = "", height = 24, manage?: { active: boolean }) {
  let result!: Promise<string | undefined>
  const snippet = Array.from({ length: 20 }, (_, i) => `Selected source line ${i + 1}`).join("\n")
  const ui = await renderDialog(height, ctx => {
    const target = { file: "a.ts", side: "new", line: 12, end: 31, snippet } as const
    result = manage
      ? chooseCommentAction(ctx, { ...target, id: "1", body: value, active: manage.active })
      : promptComment(ctx, target, value)
  })
  const input = ui.renderer.root.findDescendantById("review-comment-input") as TextareaRenderable
  const preview = ui.renderer.root.findDescendantById("review-comment-preview") as ScrollBoxRenderable
  return { ...ui, input, preview, result }
}

for (const key of ["escape", "return"]) {
  test(`${key} in the editor returns to the selected comment in a scrolled list`, async () => {
    const state = { comments: Array.from({ length: 10 }, (_, i) => ({
      id: String(i), file: "a.ts", side: "new", line: i + 1, end: i + 1, snippet: "code", body: `Note ${i + 1}`,
    })) }
    const ui = await renderDialog(20, ctx => {
      Object.assign(ctx, { storage: { store: () => [state, async (update: (draft: typeof state) => void) => update(state)] } })
      showComments(ctx, createReview(ctx, "session", () => {}), () => { throw Error("unexpected jump") })
    })
    try {
      for (let i = 0; i < 6; i++) ui.press("down")
      await ui.renderOnce()
      const before = ui.captureCharFrame()
      expect(before).toContain("Note 7")
      expect(before).not.toContain("Note 1")
      ui.press("e")
      await ui.renderOnce()
      const input = () => ui.renderer.root.findDescendantById("review-comment-input") as TextareaRenderable
      expect(input().plainText).toBe("Note 7")
      input().setText("Edited")
      ui.press(key)
      await ui.renderOnce()
      await ui.renderOnce()
      expect(ui.captureCharFrame()).toBe(key === "return" ? before.replace("Note 7", "Edited") : before)
      ui.press("e")
      await ui.renderOnce()
      expect(input().plainText).toBe(key === "return" ? "Edited" : "Note 7")
    } finally {
      ui.renderer.destroy()
    }
  })
}

for (const text of ["a.ts:2", "Second note"]) {
  test(`clicking ${text} jumps to the corresponding review comment`, async () => {
    const comments = ["First note", "Second note"].map((body, i) => ({
      id: String(i), file: "a.ts", side: i === 0 ? "old" : "new", line: i + 1, end: i + 1, snippet: "code", body,
    }))
    const jumped: string[] = []
    const ui = await renderDialog(24, ctx => {
      Object.assign(ctx, { storage: { store: () => [{ comments }, () => {}] } })
      showComments(ctx, createReview(ctx, "session", () => {}), c => jumped.push(c.body))
    })
    try {
      const lines = ui.captureCharFrame().split("\n")
      expect(ui.captureCharFrame()).toContain("a.ts:1 (old)")
      expect(ui.captureCharFrame()).not.toContain("(new)")
      const y = lines.findIndex(line => line.includes(text))
      await ui.mockMouse.click(lines[y].indexOf(text), y)
      await ui.renderOnce()
      expect(jumped).toEqual(["Second note"])
      expect(ui.captureCharFrame()).not.toContain("Review comments")
    } finally {
      ui.renderer.destroy()
    }
  })
}

test("Enter jumps to the selected comment after returning from edit", async () => {
  const comments = ["one", "two"].map((id, i) => ({
    id, file: "a.ts", side: "new", line: i + 1, end: i + 1, snippet: "code", body: id,
  }))
  const jumped: string[] = []
  const ui = await renderDialog(24, ctx => {
    Object.assign(ctx, { storage: { store: () => [{ comments }, () => {}] } })
    showComments(ctx, createReview(ctx, "session", () => {}), c => jumped.push(c.id))
  })
  try {
    ui.press("down")
    ui.press("e")
    await ui.renderOnce()
    ui.press("escape")
    await ui.renderOnce()
    ui.press("return")
    await ui.renderOnce()
    expect(jumped).toEqual(["two"])
    expect(ui.captureCharFrame()).not.toContain("Review comments")
  } finally {
    ui.renderer.destroy()
  }
})

test("comment actions show the full comment without search and default to Edit", async () => {
  const ui = await open("First paragraph\n\nSecond paragraph", 24, { active: true })
  try {
    const frame = ui.captureCharFrame()
    expect(frame).toContain("a.ts:12-31")
    expect(frame).not.toContain("(new)")
    expect(frame).not.toContain("Search")
    const lines = frame.split("\n")
    expect(lines[lines.findIndex(line => line.includes("First paragraph")) + 2]).toContain("Second paragraph")
    expect(frame).toContain("Turn off")
    ui.press("return")
    expect(await ui.result).toBe("edit")
  } finally {
    ui.renderer.destroy()
  }
})

test("paging through a long comment keeps actions visible and selectable", async () => {
  const ui = await open(Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n"), 18, { active: false })
  try {
    expect(ui.captureCharFrame()).not.toContain("Line 20")
    ui.press("pagedown")
    ui.press("pagedown")
    ui.press("down")
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Line 20")
    expect(frame).toContain("❯ Turn on")
    expect(frame).toContain("Delete")
    ui.press("return")
    expect(await ui.result).toBe("toggle")
  } finally {
    ui.renderer.destroy()
  }
})

test("clicking Delete selects it directly", async () => {
  const ui = await open("Review this", 24, { active: true })
  try {
    const lines = ui.captureCharFrame().split("\n")
    const y = lines.findIndex(line => line.includes("Delete"))
    await ui.mockMouse.click(lines[y].indexOf("Delete"), y)
    expect(await ui.result).toBe("delete")
  } finally {
    ui.renderer.destroy()
  }
})

test("Shift+Enter inserts newlines and Enter confirms the multiline comment", async () => {
  const ui = await open()
  try {
    expect(ui.input.focused).toBe(true)
    ui.mockInput.pressKey("a")
    ui.press("shift+return")
    ui.press("shift+return")
    ui.mockInput.pressKey("b")
    ui.press("return")
    expect(await ui.result).toBe("a\n\nb")
  } finally {
    ui.renderer.destroy()
  }
})

test("editing shows the saved comment and Escape discards changes", async () => {
  const ui = await open("First\nSecond", 12)
  try {
    expect(ui.input.plainText).toBe("First\nSecond")
    expect(ui.captureCharFrame()).toContain("Esc cancel")
    ui.input.setText("Replacement")
    ui.press("escape")
    expect(await ui.result).toBeUndefined()
  } finally {
    ui.renderer.destroy()
  }
})

test("the full range scrolls above a five-line comment input", async () => {
  const ui = await open()
  try {
    expect(ui.captureCharFrame()).toContain("a.ts:12-31")
    expect(ui.captureCharFrame()).not.toContain("(new)")
    expect(ui.preview.height).toBe(6)
    ui.preview.scrollBy(20)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Selected source line 20")
    expect(ui.input.height).toBe(5)
  } finally {
    ui.renderer.destroy()
  }
})
