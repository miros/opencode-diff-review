/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, MouseButton } from "@opentui/core"
import { Portal } from "@opentui/solid"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { createSignal, Index, onCleanup } from "solid-js"
import type { Review } from "../../review/controller"
import { isActive, type LocatedComment } from "../../review/model"

export function DiffFileMenu(props: {
  context: Plugin.Context
  state: { x: number; y: number; comment?: LocatedComment; line?: number }
  review?: Review
  reviewed: boolean
  onToggle: () => void
  onExpandAll: () => void
  onCollapseAll: () => void
  onComment?: () => void
  onOpenZed?: () => void
  onClose: () => void
}) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [selected, setSelected] = createSignal<number>()
  const current = () => selected() ?? 0
  const { comment, line } = props.state
  const review = props.review
  const items = () => line !== undefined && props.onOpenZed ? [
    { label: "Open file in Zed", run: props.onOpenZed },
  ] : comment && review ? [
    { label: "Edit", run: () => review.edit(comment, comment) },
    { label: isActive(comment) ? "Turn off" : "Turn on", run: () => review.toggle(comment) },
    { label: "Delete", run: () => review.remove(comment) },
  ] : [
    { label: props.reviewed ? "Mark incomplete" : "Mark complete", run: props.onToggle },
    ...(props.onComment ? [{ label: "Add file comment", run: props.onComment }] : []),
    ...(props.onOpenZed ? [{ label: "Open file in Zed", run: props.onOpenZed }] : []),
    { label: "Expand all", run: props.onExpandAll },
    { label: "Collapse all", run: props.onCollapseAll },
  ]
  const width = () => Math.min(comment ? 10 : 19, dimensions().width)
  const run = (index: number) => {
    const item = items()[index]
    props.onClose()
    item.run()
  }
  onCleanup(props.context.keymap.mode.push("menu"))
  if (!comment) props.context.keymap.layer(() => ({
    mode: "menu",
    commands: [
      { bind: "escape,ctrl+c", title: "Close file menu", group: "Diff", run: props.onClose },
      { bind: "up", title: "Previous file action", group: "Diff", run: () => setSelected((current() + items().length - 1) % items().length) },
      { bind: "down", title: "Next file action", group: "Diff", run: () => setSelected((current() + 1) % items().length) },
      { bind: "return", title: items()[current()].label, group: "Diff", run: () => run(current()) },
    ],
  }))

  return (
    <Portal
      ref={(container) => {
        if (!(container instanceof BoxRenderable)) return
        // Portal's wrapper must also escape root flow, not follow the full-height app.
        container.position = "absolute"
        container.left = 0
        container.top = 0
        container.zIndex = 2600
      }}
    >
      <box
        id="diff-file-menu-overlay"
        position="absolute"
        left={0}
        top={0}
        width={dimensions().width}
        height={dimensions().height}
        zIndex={2600}
        onMouseDown={(event) => {
          props.onClose()
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        <box
          id="diff-file-menu"
          position="absolute"
          left={Math.max(0, Math.min(props.state.x, dimensions().width - width()))}
          top={Math.max(0, Math.min(props.state.y + 1, dimensions().height - items().length))}
          width={width()}
          height={items().length}
          onMouseDown={(event) => {
            if (event.button === MouseButton.RIGHT) props.onClose()
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          <Index each={items()}>
            {(item, index) => (
              <box
                height={1}
                paddingX={1}
                backgroundColor={selected() === index ? theme.background.selection : theme.background.raised.base}
                onMouseOver={() => setSelected(index)}
                onMouseMove={() => setSelected(index)}
                onMouseOut={() => { if (selected() === index) setSelected(undefined) }}
                onMouseUp={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.button === MouseButton.LEFT) run(index)
                }}
              >
                <text fg={theme.text.base} selectable={false} wrapMode="none" truncate>{item().label}</text>
              </box>
            )}
          </Index>
        </box>
      </box>
    </Portal>
  )
}
