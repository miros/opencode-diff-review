/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { createSignal, For } from "solid-js"
import { DialogLayout } from "../ui/dialog"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import type { Review } from "./controller"
import { ACTIVE_MARKER_COLOR, isActive, label, marker, type LocatedComment } from "./model"

type Jump = (comment: LocatedComment) => void

export function showComments(ctx: Plugin.Context, review: Review, jump: Jump, selectedId?: string) {
  const initial = selectedId ? review.comments().findIndex(c => c.id === selectedId) : 0
  ctx.ui.dialog.show(() => <CommentList ctx={ctx} review={review} jump={jump} initial={Math.max(0, initial)} />)
  ctx.ui.dialog.set({ size: "large", centered: true })
}

function CommentList({ ctx, review, initial, jump }: { ctx: Plugin.Context; review: Review; initial: number; jump: Jump }) {
  const { dialog } = ctx.ui
  const theme = ctx.theme.surface("dialog")
  const dimensions = useTerminalDimensions()
  const [cursor, setCursor] = createSignal(initial)
  const count = () => review.comments().length
  const active = () => review.comments().filter(isActive).length
  const orphaned = () => review.comments().filter(c => c.orphaned).length
  const index = () => Math.min(cursor(), Math.max(0, count() - 1))
  const rows = () => Math.max(1, Math.floor((dimensions().height - 12) / 2))
  const start = () => Math.max(0, index() - rows() + 1)
  const selected = () => review.comments()[index()]
  async function edit(c: LocatedComment) {
    dialog.clear()
    await review.edit(c, c)
    showComments(ctx, review, jump, c.id)
  }
  function goTo(c: LocatedComment) {
    if (c.orphaned) {
      ctx.ui.toast.show({ message: c.side === "file" ? "This file is missing from the current diff." : "This comment has no matching lines in the current diff.", variant: "warning" })
      return
    }
    dialog.clear()
    jump(c)
  }
  function submit() {
    if (!review.comments().some(isActive)) return
    dialog.clear()
    void review.submit()
  }
  function removeOrphans() {
    if (!orphaned()) return
    dialog.clear()
    void review.removeOrphans()
  }
  ctx.keymap.layer(() => ({ mode: "modal", commands: [
    { bind: "up,k", title: "Previous", run: () => setCursor(Math.max(0, index() - 1)) },
    { bind: "down,j", title: "Next", run: () => setCursor(Math.min(count(), index() + 1)) },
    { bind: "space", title: "Toggle", run: () => { if (selected()) void review.toggle(selected()) } },
    { bind: "return", title: "Jump to comment", run: () => { if (selected()) goTo(selected()) } },
    { bind: "e", title: "Edit", run: () => { if (selected()) void edit(selected()) } },
    { bind: "d", title: "Delete", run: () => { if (selected()) void review.remove(selected()) } },
    { bind: "x", title: "Disable all", run: () => void review.disableAll() },
    { bind: "o", title: "Remove all orphaned", run: removeOrphans },
    { bind: "ctrl+return", title: "Add to prompt", run: submit },
  ] }))
  return <DialogLayout header={<text fg={theme.text.base}>Review comments ({count()})</text>}>
    <box>
      <For each={review.comments().slice(start(), start() + rows())}
        fallback={<text fg={theme.text.muted}>Right-click a file or select line numbers to add a comment.</text>}>
        {(c, i) => <box height={2} backgroundColor={start() + i() === index() ? theme.background.raised.high : undefined}
          onMouseOver={() => setCursor(start() + i())}
          onMouseUp={event => { if (event.button === 0) goTo(c) }}>
          <text truncate fg={isActive(c) ? theme.text.action.secondary.base : theme.text.muted}>
            <span style={{ fg: isActive(c) ? ACTIVE_MARKER_COLOR : theme.text.muted }}>{marker(c)}</span> {c.orphaned ? "Orphaned · " : ""}{label(c)}
          </text>
          <text wrapMode="none" truncate fg={theme.text.base}>  {c.body.replace(/[\r\n]+/g, " ")}</text>
        </box>}
      </For>
    </box>
    <text fg={theme.text.muted}>Enter jump · e edit · Space toggle · d remove · Esc close</text>
    <box>
      <box flexDirection="row" gap={3}>
        <text fg={active() ? theme.text.action.secondary.base : theme.text.muted}
          onMouseUp={() => void review.disableAll()}>x Disable all</text>
        <text fg={orphaned() ? theme.text.action.secondary.base : theme.text.muted}
          onMouseUp={removeOrphans}>o Remove all orphaned ({orphaned()})</text>
      </box>
      <text fg={theme.text.action.secondary.base} onMouseUp={submit}>
        ctrl+enter Add to prompt ({active()} active)
      </text>
    </box>
  </DialogLayout>
}
