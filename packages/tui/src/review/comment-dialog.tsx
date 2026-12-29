import type { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createSignal, For, type JSX } from "solid-js"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { isActive, label, type Anchor, type Comment } from "./model"

type Props = {
  ctx: Plugin.Context
  target: Anchor
  value?: string
  finish: (value?: string) => void
}

function CommentDialog({ ctx, target, value, finish }: Props) {
  const theme = ctx.theme.surface("dialog")
  const dimensions = useTerminalDimensions()
  const inputHeight = () => Math.max(2, Math.min(5, dimensions().height - 11))
  const previewHeight = () => Math.max(1, Math.min(6, dimensions().height - inputHeight() - 9))
  let input: TextareaRenderable | undefined
  const confirm = () => finish(input?.plainText)

  ctx.keymap.layer(() => ({
    mode: "modal",
    priority: 100,
    commands: [
      { bind: "return,ctrl+return", run: confirm },
      { bind: "shift+return", run: () => { input?.newLine() } },
      { bind: "escape", run: () => finish() },
    ],
  }))

  return <box width="100%" paddingX={2} paddingBottom={1} gap={1}>
    <text fg={theme.text.base} truncate>{label(target)}</text>
    {target.side !== "file" && <scrollbox
      id="review-comment-preview"
      height="auto"
      minHeight={1}
      maxHeight={previewHeight()}
      flexShrink={0}
      border={["left"]}
      borderColor={theme.text.muted}
      paddingLeft={1}
      contentOptions={{ minHeight: 0 }}
      scrollX={false}
    >
      <text fg={theme.text.muted} wrapMode="word" flexShrink={0}>{target.snippet}</text>
    </scrollbox>}
    <textarea
      id="review-comment-input"
      ref={element => { input = element }}
      initialValue={value ?? ""}
      focused
      width="100%"
      height={inputHeight()}
      wrapMode="word"
      placeholder="Enter your comment"
      textColor={theme.text.base}
      backgroundColor={theme.background.formfield.base}
      onSubmit={confirm}
    />
    <text fg={theme.text.muted}>Shift+Enter newline · Enter confirm · Esc cancel</text>
  </box>
}

type Action = "edit" | "toggle" | "delete"

function CommentActions({ ctx, comment, finish }: {
  ctx: Plugin.Context
  comment: Comment
  finish: (action?: Action) => void
}) {
  const theme = ctx.theme.surface("dialog")
  const dimensions = useTerminalDimensions()
  const [index, select] = createSignal(0)
  const actions = [
    { title: "Edit", value: "edit" },
    { title: isActive(comment) ? "Turn off" : "Turn on", value: "toggle" },
    { title: "Delete", value: "delete" },
  ] as const
  let body: ScrollBoxRenderable | undefined
  ctx.keymap.layer(() => ({
    mode: "modal",
    priority: 100,
    commands: [
      { bind: "up,k", run: () => { select(i => Math.max(0, i - 1)) } },
      { bind: "down,j", run: () => { select(i => Math.min(actions.length - 1, i + 1)) } },
      { bind: "pageup", run: () => body?.scrollBy(-body.height) },
      { bind: "pagedown", run: () => body?.scrollBy(body.height) },
      { bind: "return", run: () => finish(actions[index()].value) },
      { bind: "escape", run: () => finish() },
    ],
  }))

  return <box width="100%" paddingX={2} paddingBottom={1} gap={1}>
    <text fg={theme.text.base} truncate>{label(comment)}</text>
    <scrollbox
      ref={element => { body = element }}
      height="auto"
      minHeight={1}
      maxHeight={Math.max(1, dimensions().height - 11)}
      flexShrink={0}
      border={["left"]}
      borderColor={theme.text.muted}
      paddingLeft={1}
      contentOptions={{ minHeight: 0 }}
      scrollX={false}
    >
      <text fg={theme.text.base} wrapMode="word" flexShrink={0}>{comment.body}</text>
    </scrollbox>
    <box>
      <For each={actions}>{(action, i) =>
        <box height={1} backgroundColor={index() === i() ? theme.background.raised.high : undefined}
          onMouseOver={() => select(i())}
          onMouseUp={event => { if (event.button === 0) finish(action.value) }}>
          <text fg={theme.text.base}>{index() === i() ? "❯ " : "  "}{action.title}</text>
        </box>
      }</For>
    </box>
    <text fg={theme.text.muted}>↑↓ Navigate · Enter Select · Esc Close</text>
  </box>
}

function showDialog<T>(ctx: Plugin.Context, render: (finish: (value?: T) => void) => JSX.Element): Promise<T | undefined> {
  const { dialog } = ctx.ui
  return new Promise(resolve => {
    let settled = false
    const finish = (value?: T) => {
      if (settled) return
      settled = true
      resolve(value)
      dialog.clear()
    }
    dialog.show(
      () => render(finish),
      () => { settled = true; resolve(undefined) },
    )
    dialog.set({ size: "large", centered: true })
  })
}

export function promptComment(ctx: Plugin.Context, target: Anchor, value?: string) {
  return showDialog<string>(ctx, finish => <CommentDialog ctx={ctx} target={target} value={value} finish={finish} />)
}

export function chooseCommentAction(ctx: Plugin.Context, comment: Comment) {
  return showDialog<Action>(ctx, finish => <CommentActions ctx={ctx} comment={comment} finish={finish} />)
}
