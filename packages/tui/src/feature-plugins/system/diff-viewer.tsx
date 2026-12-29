/** @jsxImportSource @opentui/solid */
import type { FileDiffInfo, LocationRef } from "@opencode/client"
import type { Vcs } from "@opencode/schema/vcs"
import { Plugin } from "@opencode/plugin/tui"
import type { KeymapCommand, PanelInput, Route } from "@opencode/plugin/tui/context"
import {
  MouseButton,
  TextAttributes,
  type BoxRenderable,
  type DiffRenderable,
  type RGBA,
  type MouseEvent,
  type ScrollBoxRenderable,
} from "@opentui/core"
import { filetype } from "../../util/filetype"
import { useRenderer } from "../../context/renderer"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { DiffViewerFileTree } from "./diff-viewer-file-tree"
import { DiffFileMenu } from "./diff-viewer-file-menu"
import { DiffViewerImage, isDiffImageFile } from "./diff-viewer-image"
import { DIALOG_LIST_INSET, DialogHeader, DialogLayout } from "../../ui/dialog"
import { DialogSelect } from "../../ui/dialog-select"
import { EmptyBorder } from "../../ui/border"
import { SESSION_PANEL_SPLIT_MIN_WIDTH } from "../../ui/layout"
import { FilePath } from "../../ui/file-path"
import { getScrollAcceleration } from "../../util/scroll"
import { createDebouncedSignal } from "../../util/signal"
import { type DiffPreferences, type DiffSource, useConfig } from "../../config"
import { locationKey } from "../../context/data"
import { useTheme, useThemes } from "../../context/theme"
import { PatchDiff, patchAnchors, type PatchDiffRef } from "../../component/patch-diff"
import type { ScreenLine } from "../../review/gutter"
import { createReview, type Review } from "../../review/controller"
import { trackPrompt } from "../../review/editor"
import { visibleNewLines } from "../../review/gutter"
import { openZedDiff, openZedFile } from "../../review/zed"
import { ACTIVE_MARKER_COLOR, commentTargets, isActive, lineRange, marker, type LocatedComment } from "../../review/model"
import { showComments } from "../../review/list"
import { compare, describe, parseComparison, revisionOptions, type Comparison } from "../../review/git"
import {
  allExpandedFileTreeDirectories,
  fileTreeColumns,
  AUTO_TREE_MIN_WIDTH,
  buildFileTree,
  fileTreeFileSelection,
  type FileTreeRow,
  flattenFileTree,
  movePatchFileIndex,
  orderedPatchFileIndexes,
  showDiffViewerFileTree,
  singlePatchFileIndex,
  toggleFileTreeDirectory,
} from "./diff-viewer-file-tree-utils"

const ROUTE = "diff"
const MIN_SPLIT_WIDTH = 100
const FULL_INSET = 2
// The full layout keeps its file tree and inset cards only while its patches stay as wide as the narrowest docked
// panel, an equal split at the host's split threshold. Narrower full screens use the compact panel layout.
const FULL_LAYOUT_MIN_WIDTH = AUTO_TREE_MIN_WIDTH + FULL_INSET * 2 + Math.floor(SESSION_PANEL_SPLIT_MIN_WIDTH / 2)
const FILE_HEADER_HEIGHT = 2
const DEFAULT_CONTEXT_LINES = 12
const CONTEXT_STEP = 4
type DiffMode = DiffSource
type DiffView = "split" | "unified"
type SelectedHunk = { readonly fileIndex: number; readonly hunkIndex: number; readonly scrollTop: number }
type FileMenuState = { readonly fileIndex: number; readonly x: number; readonly y: number; readonly comment?: LocatedComment; readonly line?: number }

export type DiffFile = {
  readonly file: string
  readonly patch?: string
  readonly additions: number
  readonly deletions: number
  readonly status: "added" | "deleted" | "modified"
}

const normalizeDiffs = (diffs: readonly FileDiffInfo[]): DiffFile[] =>
  diffs.map((item) => ({
    file: item.file,
    patch: item.patch,
    additions: item.additions,
    deletions: item.deletions,
    status: item.status,
  }))

function storedView(value: unknown): DiffView | undefined {
  if (value === "split" || value === "unified") return value
}

const DIFF_SOURCES = {
  branch: { label: "All", description: "Branch + local changes" },
  committed: { label: "Committed", description: "Branch commits only" },
  working: { label: "Uncommitted", description: "Local changes only" },
  turn: { label: "Last turn", description: "Latest session turn" },
} satisfies Record<DiffMode, { label: string; description: string }>

const VCS_SOURCES = ["branch", "committed", "working"] as const

const needsBase = (mode: DiffMode) => mode === "branch" || mode === "committed"

function comparisonState(ctx: Plugin.Context, sessionID?: string) {
  const [state, update] = ctx.storage.memory<{ query?: Comparison }>(`comparison-${sessionID ?? "home"}`, { initial: {} })
  return {
    get: () => state.query,
    set: (query?: Comparison) => update(draft => { draft.query = query }),
  }
}

async function pickComparison(ctx: Plugin.Context, directory: string, kind: Comparison["kind"]) {
  const { dialog } = ctx.ui
  const options = await revisionOptions(directory)
  async function pick(title: string, working = false) {
    const choices = [
      ...(working ? [{ title: "Working tree", value: "" }] : []),
      { title: "Enter a revision…", value: ":manual" },
      ...options,
    ]
    const ref = kind === "show"
      ? await new Promise<string | undefined>(resolve => {
          dialog.show(() => (
            <DialogSelect
              title={title}
              noMatchView={<text fg={ctx.theme.text.muted}>No matching revisions</text>}
              options={choices.map(choice => ({
                ...choice,
                onSelect() {
                  resolve(choice.value)
                  dialog.clear()
                },
              }))}
            />
          ), () => resolve(undefined))
          dialog.set({ size: "large" })
        })
      : await dialog.select({ title, options: choices })
    if (ref !== ":manual") return ref
    return (await dialog.prompt({ title, placeholder: "Branch, tag, SHA or HEAD~3" }))?.trim() || undefined
  }
  if (kind === "show") {
    const ref = await pick("Show commit")
    if (ref) return parseComparison("show", ref)
    return
  }
  const from = await pick("Compare from")
  if (!from) return
  const to = await pick("Compare to", true)
  if (to !== undefined) return parseComparison("diff", `${from} ${to}`)
}

function DiffViewer(props: {
  context: Plugin.Context
  sessionID?: string
  initialMode?: DiffMode
  panel?: PanelInput
  onClose: () => void
}) {
  const config = useConfig()
  const [memory, updateMemory] = props.context.storage.memory<{
    source?: DiffMode
    bases: Record<string, string>
  }>("review", { initial: { bases: {} } })
  const sessionID = () => props.sessionID
  const comparison = createMemo(() => comparisonState(props.context, sessionID()))
  const query = createMemo(() => {
    const current = comparison().get()
    return current && { ...current }
  })
  const sources = (): readonly DiffMode[] => (sessionID() ? [...VCS_SOURCES, "turn"] : VCS_SOURCES)
  const initialMode = props.initialMode ?? memory.source ?? config.data.diffs?.source ?? "branch"
  const [mode, setMode] = createSignal(sources().includes(initialMode) ? initialMode : "branch")
  const location = createMemo(
    () => {
      const id = sessionID()
      return id
        ? (props.context.data.session.get(id)?.location ?? props.context.data.location.default())
        : props.context.data.location.default()
    },
    undefined,
    { equals: (a, b) => a.directory === b.directory },
  )
  const baseKey = createMemo(() =>
    JSON.stringify([locationKey(location()), props.context.data.location.vcs.info(location())?.branch.current]),
  )
  const selectedBase = () => memory.bases[baseKey()]
  // Mode changes share the same lazy base lookup until this viewer is closed.
  const bases = new Map<string, ReturnType<Plugin.Context["client"]["vcs"]["base"]>>()
  const [reportedBases, setReportedBases] = createSignal<ReadonlyMap<string, Vcs.Base | null>>(new Map())
  const loadBase = (location: LocationRef, key: string) => {
    const cached = bases.get(key)
    if (cached) return cached
    const pending = props.context.client.vcs.base({ location }).then((result) => {
      setReportedBases((known) => new Map(known).set(key, result.data))
      return result
    })
    bases.set(key, pending)
    return pending
  }
  const diffInput = createMemo(() => {
    const request = query()
    if (request) return { mode: "revision" as const, request, location: location() }
    const current = mode()
    const id = sessionID()
    if (current === "turn" && id) return { mode: current, sessionID: id }
    const vcs = current === "turn" ? "branch" : current
    return {
      mode: vcs,
      location: location(),
      key: baseKey(),
      selected: needsBase(vcs) ? selectedBase() : undefined,
    }
  })
  const [contextLines, setContextLines] = createSignal(DEFAULT_CONTEXT_LINES)
  const [diff, { refetch }] = createResource(() => ({ input: diffInput(), context: contextLines() }), async ({ input, context }) => {
    if (input.mode === "revision") {
      const files = await compare(input.location.directory, input.request, context)
      return { input, base: null, files }
    }
    if (input.mode === "turn") {
      return {
        input,
        base: null,
        files: normalizeDiffs(
          await props.context.client.session.diff({ sessionID: input.sessionID, context }),
        ),
      }
    }
    const base = !needsBase(input.mode)
      ? undefined
      : input.selected
        ? { name: input.selected, ref: input.selected }
        : (await loadBase(input.location, input.key)).data
    if (input !== diffInput() || (input.mode === "committed" && !base)) {
      return { input, base: null, files: [] }
    }
    const result = await props.context.client.vcs.diff({
      location: input.location,
      mode: input.mode,
      ...(base ? { base: base.ref } : {}),
      context,
    })
    return { input, base, files: normalizeDiffs(result.data ?? []) }
  })
  // Each completed turn replaces the last one.
  createEffect((previous) => {
    if (query() || mode() !== "turn") return undefined
    const id = sessionID()
    const status = id ? props.context.data.session.status(id) : undefined
    if (previous === "running" && status === "idle") void refetch()
    return status
  })
  const sourceBase = () => {
    const ref = selectedBase()
    return ref ? { name: ref, ref } : reportedBases().get(baseKey())
  }
  const result = () => {
    if (diff.error) return
    const current = diff()
    if (diff.loading && current?.input !== diffInput()) return
    return current
  }
  const unavailable = () => !query() && mode() === "committed" && !!result() && !result()?.base
  const review = createMemo(() => {
    const id = sessionID()
    if (!id) return
    const controller = createReview(props.context, id, props.onClose, () => {
      const current = result()
      if (unavailable()) return
      return current?.files
    }, query())
    return { ...controller, comments: createMemo(controller.comments) }
  })
  const sourceDetail = () => {
    const request = query()
    if (request) return describe(request)
    if (mode() === "turn") return diff.error ? "Diff unavailable" : undefined
    if (mode() === "working") return "vs HEAD"
    if (diff.error) return "Base or diff unavailable"
    if (!result()) return "Resolving diff…"
    const base = result()?.base
    if (!base) return "Base not reported"
    return `vs ${base.name}`
  }
  return (
    <DiffViewerContent
      directory={location().directory}
      review={review()}
      contextLines={contextLines()}
      onContextChange={setContextLines}
      context={props.context}
      files={result()?.files ?? []}
      loading={diff.loading && !result()}
      error={diff.error}
      mode={mode()}
      comparison={query()}
      sources={sources()}
      sourceDetail={sourceDetail()}
      sourceBase={sourceBase()}
      unavailable={unavailable()}
      preferences={config.data.diffs}
      panel={props.panel}
      loadImage={(file, signal) => props.context.client.file.read({ path: file, location: location() }, { signal })}
      onPreferencesChange={(value) => {
        void config
          .update((draft) => {
            draft.diffs = { ...draft.diffs, ...value }
          })
          .catch(() => {})
      }}
      onClose={props.onClose}
      onSwitchSource={(mode) => {
        comparison().set()
        updateMemory((draft) => {
          draft.source = mode
        })
        setMode(mode)
      }}
      onCompare={async request => {
        const target = comparison()
        try {
          const selection = typeof request === "string"
            ? await pickComparison(props.context, location().directory, request)
            : request
          if (selection) target.set(selection)
        } catch (error) {
          props.context.ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : "Could not load revisions" })
        }
      }}
      onChooseBase={() => {
        const target = { ...location() }
        const key = baseKey()
        if (!memory.bases[key]) void loadBase(target, key).catch(() => {})
        props.context.ui.dialog.show(() => (
          <DiffBaseDialog
            context={props.context}
            location={target}
            current={memory.bases[key] ?? reportedBases().get(key)?.ref}
            onSelect={(ref) => {
              if (query()) setMode("branch")
              comparison().set()
              updateMemory((draft) => {
                draft.bases[key] = ref
              })
            }}
          />
        ))
      }}
    />
  )
}

function DiffRoute(props: {
  context: Plugin.Context
  data?: { mode?: DiffMode; sessionID?: string; returnRoute?: Route }
}) {
  const dimensions = useTerminalDimensions()
  return (
    <box position="absolute" zIndex={2500} left={0} top={0} width={dimensions().width} height={dimensions().height}>
      <DiffViewer
        context={props.context}
        sessionID={props.data?.sessionID}
        initialMode={props.data?.mode}
        onClose={() => props.context.ui.router.navigate(props.data?.returnRoute ?? { type: "home" })}
      />
    </box>
  )
}

function DiffBaseDialog(props: {
  context: Plugin.Context
  location: LocationRef
  current?: string
  onSelect: (ref: string) => void
}) {
  const theme = props.context.theme.surface("dialog")
  const [search, setSearch] = createDebouncedSignal("", 150)
  const [branches] = createResource(search, (search) =>
    props.context.client.vcs.branch.list({ location: props.location, search, limit: 100 }),
  )
  const Empty = () => (
    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
      <text fg={branches.error ? theme.text.feedback.error.base : theme.text.muted}>
        {branches.loading
          ? "Loading branches…"
          : branches.error
            ? "Could not load branches. Reopen the picker to try again."
            : "No branches found"}
      </text>
    </box>
  )

  return (
    <DialogSelect
      title="Base branch"
      placeholder="Search local and remote branches"
      skipFilter
      current={props.current?.replace(/^refs\/(heads|remotes)\//, "")}
      onFilter={setSearch}
      emptyView={<Empty />}
      noMatchView={<Empty />}
      footer={<text fg={theme.text.muted}>Remembered until the TUI exits</text>}
      options={(branches.loading || branches.error ? [] : (branches()?.data ?? [])).map((name) => ({
        title: name,
        value: name,
        onSelect() {
          props.onSelect(name)
          props.context.ui.dialog.clear()
        },
      }))}
    />
  )
}


export function DiffViewerContent(props: {
  directory: string
  review?: Review
  contextLines: number
  onContextChange: (lines: number) => void
  context: Plugin.Context
  files: readonly DiffFile[]
  loading?: boolean
  error?: unknown
  mode: DiffMode
  comparison?: Comparison
  onCompare?: (request: Comparison["kind"] | Comparison) => void
  sources: readonly DiffMode[]
  sourceDetail?: string
  sourceBase?: Pick<Vcs.Base, "name" | "ref"> | null
  unavailable?: boolean
  loadImage?: (file: string, signal: AbortSignal) => Promise<Uint8Array>
  preferences?: DiffPreferences
  panel?: PanelInput
  onPreferencesChange?: (value: DiffPreferences) => void
  onClose: () => void
  onSwitchSource: (mode: DiffMode) => void
  onChooseBase?: () => void
}) {
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const config = useConfig()
  const dialog = props.context.ui.dialog
  const theme = useTheme()
  const currentSyntax = useThemes().currentSyntax
  const files = createMemo(() => props.files)
  const totals = createMemo(() => {
    let additions = 0
    let deletions = 0
    for (const file of files()) {
      additions += file.additions
      deletions += file.deletions
    }
    return { additions, deletions }
  })
  const comments = createMemo(() => props.review?.comments() ?? [])
  const active = createMemo(() => comments().filter(isActive).length)
  const openComments = () => { if (props.review) showComments(props.context, props.review, jumpToComment, focusedComment()) }
  const docked = () => props.panel?.presentation === "panel"
  const width = () => props.panel?.width ?? dimensions().width
  // Docked panels and narrow full screens share the compact layout: no file tree, flush cards, and a footer.
  const compact = () => docked() || width() < FULL_LAYOUT_MIN_WIDTH
  // Full screen has no pane beside it to focus, and is always the active input scope.
  const focused = () => !docked() || props.panel?.focused === true
  // The side panel sits on the slot's raised surface; full screen keeps the base background.
  const surface = () => (docked() ? theme.background.raised.base : theme.background.base)
  const mode = () => props.mode
  const sourceLabel = () => props.comparison ? (props.comparison.kind === "show" ? "Commit" : "Compare") : DIFF_SOURCES[mode()].label
  const historical = () => props.comparison
    ? props.comparison.kind === "show" || !!props.comparison.to
    : mode() === "committed"
  const [fileTreeEnabled, setFileTreeEnabled] = createSignal(props.preferences?.tree ?? true)
  const showFileTree = createMemo(() => !compact() && showDiffViewerFileTree(fileTreeEnabled(), files().length || comments().length))
  const [singlePatch, setSinglePatch] = createSignal(props.preferences?.single ?? false)
  const [treeWidth, setTreeWidth] = createSignal(props.preferences?.treeWidth)
  const fileTreeWidth = createMemo(() => fileTreeColumns(width(), treeWidth()))
  const rightInset = () => (compact() ? 0 : FULL_INSET)
  const leftInset = () => (showFileTree() ? 0 : rightInset())
  const patchPaneWidth = createMemo(() => width() - (showFileTree() ? fileTreeWidth() : 0) - leftInset() - rightInset())
  const splitAvailable = createMemo(() => patchPaneWidth() >= MIN_SPLIT_WIDTH)
  const [viewOverride, setViewOverride] = createSignal<DiffView | undefined>(storedView(props.preferences?.view))
  const view = createMemo(() =>
    splitAvailable() ? (viewOverride() ?? storedView(props.preferences?.view) ?? "split") : "unified",
  )
  const fileTree = createMemo(() => buildFileTree(files()))
  const [expandedFileNodes, setExpandedFileNodes] = createSignal<ReadonlySet<number>>(new Set())
  const [selectedFileIndex, setSelectedFileIndex] = createSignal<number | undefined>()
  const [reviewedFileNames, setReviewedFileNames] = createSignal<ReadonlySet<string>>(new Set())
  const [exhaustedFileIndex, setExhaustedFileIndex] = createSignal<number | undefined>()
  const [fileMenu, setFileMenu] = createSignal<FileMenuState>()
  const patchScrollAcceleration = createMemo(() => getScrollAcceleration(config.data))
  const patchFileIndexes = createMemo(() => orderedPatchFileIndexes(flattenFileTree(fileTree())))
  const targets = createMemo(() => commentTargets(comments(), files(), patchFileIndexes(), view()))
  const [focusedComment, setFocusedComment] = createSignal<string>()
  const [collapsedFiles, setCollapsedFiles] = createSignal<ReadonlySet<string>>(new Set())
  const helpShortcut = () => props.context.keymap.shortcuts("diff.help")[0]
  const [scrollProgress, setScrollProgress] = createSignal<number>()
  let scroll: ScrollBoxRenderable | undefined
  const patchNodeByFileIndex = new Map<number, BoxRenderable>()
  const patchDiffByFileIndex = new Map<number, PatchDiffRef>()
  const [selectedHunk, setSelectedHunk] = createSignal<SelectedHunk | undefined>()
  const [pendingPatchScrollFileIndex, setPendingPatchScrollFileIndex] = createSignal<number | undefined>()

  let pendingAlignment: (() => void) | undefined
  let retainedChange: { index: number; line: ScreenLine; scrollTop: number } | undefined
  let previousContext = props.contextLines
  createEffect(on(files, (current, prior) => {
    const changedContext = previousContext !== props.contextLines
    previousContext = props.contextLines
    setSelectedHunk(undefined)
    const sameFiles = changedContext && prior?.length === current.length && prior.every((file, i) => file.file === current[i].file)
    const align = pendingAlignment
    pendingAlignment = undefined
    if (sameFiles) {
      if (align) scroll?.afterLayout(align)
      return
    }
    retainedChange = undefined
    setExpandedFileNodes(allExpandedFileTreeDirectories(fileTree()))
    setSelectedFileIndex(undefined)
    setReviewedFileNames(new Set<string>())
    setCollapsedFiles(new Set<string>())
    setFocusedComment(undefined)
    setExhaustedFileIndex(undefined)
    setFileMenu(undefined)
  }))

  const clearPatchSelection = () => {
    setFocusedComment(undefined)
    setPendingPatchScrollFileIndex(undefined)
    setSelectedHunk(undefined)
    if (!singlePatch()) setSelectedFileIndex(undefined)
  }

  const scrollPage = (direction: -1 | 1, divisor: 1 | 2) => {
    clearPatchSelection()
    if (scroll) scroll.scrollBy(direction * Math.max(1, Math.floor(scroll.viewport.height / divisor)))
  }

  const scrollPatchNodeToTop = (patchNode: BoxRenderable, offset?: number) => {
    if (!scroll || patchNode.isDestroyed) return
    const contentY = patchNode.y - scroll.content.y
    // The fixed pane edge replaces the leading separator when jumping to a later file.
    scroll.scrollTo(contentY + (offset ?? (contentY > 0 ? 1 : 0)))
  }

  const revealFileTreeFile = (fileIndex: number) => {
    const selection = fileTreeFileSelection(fileTree(), fileIndex)
    if (!selection) return
    setExpandedFileNodes((expanded) => {
      if ([...selection.expandedNodes].every((node) => expanded.has(node))) return expanded
      const next = new Set(expanded)
      selection.expandedNodes.forEach((node) => next.add(node))
      return next
    })
  }

  const selectPatchFile = (fileIndex: number) => {
    setFocusedComment(undefined)
    setPendingPatchScrollFileIndex(undefined)
    setExhaustedFileIndex(undefined)
    revealFileTreeFile(fileIndex)
    setSelectedFileIndex(fileIndex)
  }

  const scrollToFileIndex = (fileIndex: number | undefined) => {
    if (fileIndex === undefined) return
    selectPatchFile(fileIndex)
    const patchNode = patchNodeByFileIndex.get(fileIndex)
    if (patchNode) scrollPatchNodeToTop(patchNode)
  }

  const jumpToFileIndex = (fileIndex: number | undefined) => {
    if (fileIndex === undefined) return
    setSelectedHunk(undefined)
    scrollToFileIndex(fileIndex)
    if (singlePatch()) scrollSinglePatchToTop()
  }

  const currentPatchFileIndex = () => {
    if (!scroll) return undefined
    const viewportContentY = scroll.scrollTop + 1
    const entries = patchFileIndexes()
      .map((fileIndex) => ({
        fileIndex,
        node: patchNodeByFileIndex.get(fileIndex),
      }))
      .filter((entry): entry is { fileIndex: number; node: BoxRenderable } => Boolean(entry.node))
      .map((entry) => ({
        ...entry,
        contentY: scroll!.scrollTop + entry.node.y - scroll!.viewport.y,
      }))
      .sort((left, right) => left.contentY - right.contentY)
    return entries.findLast((entry) => entry.contentY <= viewportContentY)?.fileIndex ?? entries[0]?.fileIndex
  }

  const jumpRelativePatchFile = (offset: number) => {
    setSelectedHunk(undefined)
    const next = movePatchFileIndex(patchFileIndexes(), selectedFileIndex() ?? currentPatchFileIndex(), offset)
    if (singlePatch()) {
      if (next === undefined) return
      selectPatchFile(next)
      scrollSinglePatchToTop()
      return
    }
    scrollToFileIndex(next)
  }

  const jumpRelativeHunk = (offset: -1 | 1) => {
    const patchScroll = scroll
    if (!patchScroll) return
    const hunks = visiblePatchFiles()
      .flatMap((entry) => {
        return (
          patchDiffByFileIndex
            .get(entry.fileIndex)
            ?.hunks()
            .map((node, hunkIndex) => ({
              fileIndex: entry.fileIndex,
              hunkIndex,
              contentY: patchScroll.scrollTop + node.y - patchScroll.viewport.y - (hunkIndex > 0 ? 1 : 0),
            })) ?? []
        )
      })
      .sort((left, right) => left.contentY - right.contentY)
    const selected = selectedHunk()
    const selectedIndex =
      selected?.scrollTop === patchScroll.scrollTop
        ? hunks.findIndex((hunk) => hunk.fileIndex === selected.fileIndex && hunk.hunkIndex === selected.hunkIndex)
        : -1
    const contentTop = patchScroll.scrollTop + FILE_HEADER_HEIGHT
    const next =
      selectedIndex !== -1
        ? hunks[selectedIndex + offset]
        : offset === 1
          ? hunks.find((hunk) => hunk.contentY > contentTop)
          : hunks.findLast((hunk) => hunk.contentY < contentTop)
    if (!next) return
    selectPatchFile(next.fileIndex)
    patchScroll.scrollTo(Math.max(0, next.contentY - FILE_HEADER_HEIGHT))
    setSelectedHunk({ fileIndex: next.fileIndex, hunkIndex: next.hunkIndex, scrollTop: patchScroll.scrollTop })
  }

  function commentTop(fileIndex: number, comment: LocatedComment) {
    if (comment.side !== "file") return patchDiffByFileIndex.get(fileIndex)?.bounds(comment)?.top
    return patchNodeByFileIndex.get(fileIndex)?.findDescendantById(`file-comment-${comment.id}`)?.y
  }

  function jumpToComment(comment: LocatedComment) {
    const target = targets().find(item => item.comment.id === comment.id)
    if (!target) return
    const { fileIndex } = target
    setFileCollapsed(comment.file, false)
    selectPatchFile(fileIndex)
    setSelectedHunk(undefined)
    setFocusedComment(comment.id)
    const align = () => {
      if (!scroll || scroll.isDestroyed || focusedComment() !== comment.id) return
      const top = commentTop(fileIndex, comment)
      if (top === undefined) return
      const padding = Math.min(3, Math.max(0, scroll.viewport.height - FILE_HEADER_HEIGHT - 1))
      scroll.scrollTo(Math.max(0, top - scroll.content.y - FILE_HEADER_HEIGHT - padding))
    }
    // Recheck after the destination file mounts and wrapped rows have been laid out.
    renderer.requestAnimationFrame(() => {
      align()
      renderer.requestAnimationFrame(align)
    })
  }

  function jumpRelativeComment(direction: -1 | 1) {
    const items = targets()
    if (!items.length) return
    const current = items.findIndex(item => item.comment.id === focusedComment())
    if (current >= 0) {
      jumpToComment(items[(current + direction + items.length) % items.length].comment)
      return
    }
    const file = singlePatch() ? selectedFileIndex() ?? currentPatchFileIndex() : currentPatchFileIndex()
    const rank = file === undefined ? -1 : patchFileIndexes().indexOf(file)
    const candidates = direction === 1 ? items : items.toReversed()
    const next = candidates.find(item => {
      if (item.rank !== rank) return (item.rank - rank) * direction > 0
      const y = commentTop(item.fileIndex, item.comment)
      if (y === undefined || !scroll) return direction === 1
      const top = scroll.viewport.y + FILE_HEADER_HEIGHT
      return direction === 1 ? y >= top : y < top
    })
    jumpToComment((next ?? candidates[0]).comment)
  }

  const firstPatchFileIndex = () => patchFileIndexes()[0]
  const visiblePatchFiles = createMemo(() => {
    if (!singlePatch()) {
      return patchFileIndexes().flatMap((fileIndex) => {
        const file = files()[fileIndex]
        return file ? [{ file, fileIndex }] : []
      })
    }
    const fileIndex = singlePatchFileIndex(selectedFileIndex(), currentPatchFileIndex(), firstPatchFileIndex())
    const file = fileIndex === undefined ? undefined : files()[fileIndex]
    return file && fileIndex !== undefined ? [{ file, fileIndex }] : []
  })

  const ensureHighlightedPatchFile = () => {
    const fileIndex = currentPatchFileIndex() ?? selectedFileIndex() ?? firstPatchFileIndex()
    if (fileIndex === undefined) return
    selectPatchFile(fileIndex)
  }

  const scrollToPatchFileIndexAfterRender = (fileIndex: number, offset?: number) => {
    setPendingPatchScrollFileIndex(fileIndex)
    renderer.requestAnimationFrame(() => {
      if (pendingPatchScrollFileIndex() !== fileIndex) return
      const patchNode = patchNodeByFileIndex.get(fileIndex)
      if (patchNode) scrollPatchNodeToTop(patchNode, offset)
      renderer.requestAnimationFrame(() => {
        if (pendingPatchScrollFileIndex() !== fileIndex) return
        const patchNode = patchNodeByFileIndex.get(fileIndex)
        if (patchNode) scrollPatchNodeToTop(patchNode, offset)
        setPendingPatchScrollFileIndex(undefined)
      })
    })
  }

  const scrollSinglePatchToTop = () => {
    renderer.requestAnimationFrame(() => {
      scroll?.scrollTo(0)
      renderer.requestAnimationFrame(() => scroll?.scrollTo(0))
    })
  }

  const registerPatchNode = (fileIndex: number, element: BoxRenderable) => {
    patchNodeByFileIndex.set(fileIndex, element)
    if (pendingPatchScrollFileIndex() !== fileIndex) return
    scrollToPatchFileIndexAfterRender(fileIndex)
  }

  const clickFileTreeRow = (row: FileTreeRow) => {
    if (row.fileIndex !== undefined) {
      jumpToFileIndex(row.fileIndex)
      return
    }
    setExpandedFileNodes((expanded) => toggleFileTreeDirectory(fileTree(), expanded, row.id))
  }

  function setFileCollapsed(file: string, collapsed: boolean) {
    setCollapsedFiles(previous => {
      if (previous.has(file) === collapsed) return previous
      const next = new Set(previous)
      if (collapsed) next.add(file)
      else next.delete(file)
      return next
    })
  }

  const toggleFileReviewed = (fileIndex: number | undefined) => {
    if (fileIndex === undefined) return
    const file = files()[fileIndex]?.file
    if (!file) return
    const current = selectedFileIndex() ?? currentPatchFileIndex()
    const anchor = current === undefined ? undefined : patchNodeByFileIndex.get(current)
    const offset = anchor && scroll ? scroll.viewport.y - anchor.y : undefined
    const reviewed = reviewedFileNames().has(file)
    setFileCollapsed(file, !reviewed)
    setReviewedFileNames((reviewed) => {
      const next = new Set(reviewed)
      if (next.has(file)) next.delete(file)
      else next.add(file)
      return next
    })
    // Completing another file from its menu must not navigate away from the current file.
    if (fileIndex !== current) {
      if (current !== undefined && offset !== undefined && !singlePatch())
        scrollToPatchFileIndexAfterRender(current, offset)
      return
    }
    const nextFileIndex =
      singlePatch() && !reviewed ? (movePatchFileIndex(patchFileIndexes(), fileIndex, 1) ?? fileIndex) : fileIndex
    selectPatchFile(nextFileIndex)
    if (singlePatch() && !reviewed && nextFileIndex === fileIndex) setExhaustedFileIndex(fileIndex)
    setSelectedHunk(undefined)
    scrollToPatchFileIndexAfterRender(nextFileIndex)
  }

  const openFileMenu = (fileIndex: number, event: MouseEvent, target?: LocatedComment | number) => {
    if (event.button !== MouseButton.RIGHT) return
    event.preventDefault()
    event.stopPropagation()
    props.panel?.focus()
    setFileMenu({ fileIndex, x: event.x, y: event.y, ...(typeof target === "number" ? { line: target } : { comment: target }) })
  }

  const close = () => {
    dialog.clear()
    props.onClose()
  }

  const captureAlignment = () => {
    if (!scroll || scroll.isDestroyed) return
    const pane = scroll
    const center = pane.viewport.y + Math.floor(pane.viewport.height / 2)
    let closest: { index: number; node: DiffRenderable | BoxRenderable } | undefined
    let distance = Infinity
    for (const [index, patch] of patchDiffByFileIndex) {
      for (const node of patch.hunks()) {
        const gap = Math.max(node.y - center, center - (node.y + node.height - 1), 0)
        if (gap >= distance) continue
        if (node.y >= pane.viewport.y + pane.viewport.height || node.y + node.height <= pane.viewport.y) continue
        closest = { index, node }
        distance = gap
      }
    }
    if (closest === undefined) return
    // At zero context the center can fall between files. Keep the last change until the user scrolls.
    const retained = retainedChange?.scrollTop === pane.scrollTop ? retainedChange : undefined
    retainedChange = undefined
    const index = retained?.index ?? closest.index
    const anchors = retained ? [retained.line] : patchAnchors(closest.node, center)
    return () => {
      if (pane.isDestroyed || scroll !== pane) return
      const patch = patchDiffByFileIndex.get(index)
      if (!patch) return
      for (const anchor of anchors) {
        const bounds = patch.bounds({ ...anchor, end: anchor.line })
        if (!bounds) continue
        pane.scrollBy(bounds.top - anchor.y)
        if (retained || anchor !== anchors[0]) retainedChange = { index, line: anchor, scrollTop: pane.scrollTop }
        return
      }
    }
  }
  const changeContext = (lines: number) => {
    if (lines === props.contextLines) return
    pendingAlignment = captureAlignment()
    props.onContextChange(lines)
  }
  const increaseContext = () => changeContext(props.contextLines + CONTEXT_STEP)
  const decreaseContext = () => {
    if (props.contextLines > 0) changeContext(props.contextLines - CONTEXT_STEP)
  }

  const visibleLine = (index: number, position: "top" | "center") => {
    if (!scroll) return 1
    const top = scroll.viewport.y + FILE_HEADER_HEIGHT
    const bottom = scroll.viewport.y + scroll.viewport.height
    const target = position === "center" ? Math.floor((top + bottom) / 2) : top
    let nearest = 1
    let distance = Infinity
    for (const node of patchDiffByFileIndex.get(index)?.hunks() ?? []) {
      if (node.y >= bottom || node.y + node.height <= top) continue
      if (!("diff" in node)) return Math.max(1, Math.min(node.height, target - node.y + 1))
      for (const { line, y } of visibleNewLines(node, top, bottom)) {
        if (Math.abs(y - target) < distance) {
          nearest = line
          distance = Math.abs(y - target)
        }
        if (y >= target) return nearest
      }
    }
    return nearest
  }
  const zedError = (error: unknown) => {
    props.context.ui.toast.show({ title: "Zed", variant: "error", message: error instanceof Error ? error.message : String(error) })
  }
  const currentFile = () => selectedFileIndex() ?? currentPatchFileIndex()
  const setAllFilesCollapsed = (collapsed: boolean) => {
    const current = currentFile()
    setSelectedHunk(undefined)
    setFocusedComment(undefined)
    setSelectedFileIndex(current)
    setCollapsedFiles(new Set(collapsed ? files().map(file => file.file) : []))
    if (current !== undefined) scrollToPatchFileIndexAfterRender(current)
  }
  const expandAll = () => setAllFilesCollapsed(false)
  const collapseAll = () => setAllFilesCollapsed(true)

  const openFileInZed = (index: number | undefined, target: number | "top" | "center") => {
    if (index === undefined) return
    const file = files()[index]
    if (!file || file.status === "deleted") return
    const line = typeof target === "number" ? target : visibleLine(index, target)
    return openZedFile(props.directory, file.file, line).catch(zedError)
  }

  const commands: KeymapCommand[] = [
    // Ghostty on macOS sends Alt+F and Alt+B for Option+Right and Option+Left.
    { bind: "alt+right,alt+f", title: "Expand all files", run: expandAll },
    { bind: "alt+left,alt+b", title: "Collapse all files", run: collapseAll },
    { bind: "+", title: "Increase diff context", run: increaseContext },
    { bind: "=", title: "Increase diff context", run: increaseContext },
    { bind: "shift+=", title: "Increase diff context", run: increaseContext },
    { bind: "-", title: "Decrease diff context", run: decreaseContext },
    { bind: "0", title: "Reset diff context", run: () => changeContext(DEFAULT_CONTEXT_LINES) },
    { bind: "c", title: "Review comments", enabled: () => !!props.review, run: openComments },
    {
      bind: "z",
      title: "Open file in Zed",
      run: () => openFileInZed(currentFile(), "center"),
    },
    {
      bind: "alt+z",
      title: "Open Git diff in Zed",
      enabled: () => process.platform === "darwin",
      run: () => openZedDiff(props.directory).catch(zedError),
    },
    { bind: "alt+[", title: "Previous comment", enabled: () => targets().length > 0, run: () => jumpRelativeComment(-1) },
    { bind: "alt+]", title: "Next comment", enabled: () => targets().length > 0, run: () => jumpRelativeComment(1) },
    { bind: "ctrl+return", title: "Add review to prompt", enabled: () => !!props.review, run: () => void props.review?.submit() },
    {
      id: "diff.close",
      title: "Close diff viewer",
      group: "VCS",
      run: close,
    },
    {
      id: "diff.down",
      title: "Move diff viewer down",
      group: "VCS",
      run() {
        clearPatchSelection()
        scroll?.scrollBy(1)
      },
    },
    {
      id: "diff.up",
      title: "Move diff viewer up",
      group: "VCS",
      run() {
        clearPatchSelection()
        scroll?.scrollBy(-1)
      },
    },
    {
      id: "diff.page.down",
      title: "Page diff viewer down",
      group: "VCS",
      run: () => scrollPage(1, 1),
    },
    {
      id: "diff.page.up",
      title: "Page diff viewer up",
      group: "VCS",
      run: () => scrollPage(-1, 1),
    },
    {
      id: "diff.half_page.down",
      title: "Scroll down half a page",
      group: "VCS",
      run: () => scrollPage(1, 2),
    },
    {
      id: "diff.half_page.up",
      title: "Scroll up half a page",
      group: "VCS",
      run: () => scrollPage(-1, 2),
    },
    {
      id: "diff.first",
      title: "Go to the start of the diff",
      group: "VCS",
      run() {
        clearPatchSelection()
        scroll?.scrollTo(0)
      },
    },
    {
      id: "diff.last",
      title: "Go to the end of the diff",
      group: "VCS",
      run() {
        clearPatchSelection()
        if (scroll) scroll.scrollTo(scroll.scrollHeight)
      },
    },
    {
      id: "diff.next_hunk",
      title: "Jump to next diff hunk",
      group: "VCS",
      run() {
        jumpRelativeHunk(1)
      },
    },
    {
      id: "diff.previous_hunk",
      title: "Jump to previous diff hunk",
      group: "VCS",
      run() {
        jumpRelativeHunk(-1)
      },
    },
    {
      id: "diff.next_file",
      title: "Jump to next diff file",
      group: "VCS",
      run() {
        jumpRelativePatchFile(1)
      },
    },
    {
      id: "diff.previous_file",
      title: "Jump to previous diff file",
      group: "VCS",
      run() {
        jumpRelativePatchFile(-1)
      },
    },
    {
      id: "diff.mark_reviewed",
      title: "Toggle selected diff file reviewed",
      group: "VCS",
      run() {
        const fileIndex = selectedFileIndex() ?? currentPatchFileIndex()
        if (fileIndex !== undefined && fileIndex === exhaustedFileIndex()) return
        toggleFileReviewed(fileIndex)
      },
    },
    {
      id: "diff.toggle_file_tree",
      title: "Toggle diff viewer file tree",
      group: "VCS",
      enabled: () => !compact(),
      run() {
        if (compact()) return
        const next = !fileTreeEnabled()
        setFileTreeEnabled(next)
        props.onPreferencesChange?.({ tree: next })
      },
    },
    {
      id: "diff.single_patch",
      title: "Toggle single patch view",
      group: "VCS",
      run() {
        setSelectedHunk(undefined)
        if (!singlePatch()) {
          ensureHighlightedPatchFile()
          setSinglePatch(true)
          props.onPreferencesChange?.({ single: true })
          scrollSinglePatchToTop()
          return
        }
        const fileIndex =
          visiblePatchFiles()[0]?.fileIndex ??
          singlePatchFileIndex(selectedFileIndex(), currentPatchFileIndex(), firstPatchFileIndex())
        if (fileIndex !== undefined) selectPatchFile(fileIndex)
        setSinglePatch(false)
        props.onPreferencesChange?.({ single: false })
        if (fileIndex !== undefined) scrollToPatchFileIndexAfterRender(fileIndex)
      },
    },
    {
      id: "diff.switch_source",
      title: "Switch diff viewer source",
      group: "VCS",
      run() {
        openSwitchDiffDialog()
      },
    },
    {
      id: "diff.toggle_view",
      title: "Toggle diff viewer split or unified view",
      group: "VCS",
      run() {
        if (!splitAvailable()) return
        setSelectedHunk(undefined)
        const next = view() === "split" ? "unified" : "split"
        setViewOverride(next)
        props.onPreferencesChange?.({ view: next })
      },
    },
    {
      id: "diff.toggle_fullscreen",
      title: "Toggle diff viewer full screen",
      group: "VCS",
      enabled: () => props.panel !== undefined,
      run: () => {
        const panel = props.panel
        if (!panel) return
        const before = panel.presentation
        panel.toggleFullscreen()
        // A narrow terminal forces full screen and ignores the toggle; only a real toggle is remembered.
        if (panel.presentation === before) return
        props.onPreferencesChange?.({ fullscreen: panel.presentation === "fullscreen" })
      },
    },
    {
      id: "diff.help",
      title: "Show more diff viewer shortcuts",
      group: "VCS",
      run() {
        openHelpDialog()
      },
    },
    // Specific diff bindings take precedence over app.exit's Ctrl+D binding.
    {
      id: "app.exit",
      title: "Close diff viewer",
      group: "VCS",
      run: close,
    },
  ]

  const openSwitchDiffDialog = () => {
    const compareTitle = "Compare revisions"
    dialog.show(() => (
      <DialogSelect<DiffMode | "base" | "last" | Comparison["kind"]>
        title="Diff source"
        skipFilter={true}
        renderFilter={false}
        current={props.comparison?.kind === "show" && props.comparison.revision === "HEAD" ? "last" : props.comparison?.kind ?? mode()}
        options={[
          ...props.sources.map((source) => ({
            value: source,
            title: DIFF_SOURCES[source].label,
            description: DIFF_SOURCES[source].description,
            onSelect() {
              dialog.clear()
              props.onSwitchSource(source)
            },
          })),
          {
            value: "last" as const,
            title: "Last commit",
            description: "Changes in HEAD",
            onSelect() {
              dialog.clear()
              props.onCompare?.({ kind: "show", revision: "HEAD" })
            },
          },
          ...(["compare", "show"] as const).map(kind => ({
            value: kind,
            title: kind === "compare" ? compareTitle : "Show commit",
            description: kind === "compare" ? "Branches, tags or commits" : "Changes in one commit",
            onSelect() {
              dialog.clear()
              props.onCompare?.(kind)
            },
          })),
          ...(props.onChooseBase
            ? [
                {
                  title: "Base",
                  value: "base" as const,
                  description: props.sourceBase?.name ?? "Choose…",
                  onSelect: props.onChooseBase,
                },
              ]
            : []),
        ].map(option => ({ ...option, titleView: option.title.padEnd(compareTitle.length) }))}
      />
    ))
  }

  const openHelpDialog = () => {
    dialog.show(() => (
      <DiffViewerHelpDialog
        context={props.context}
        single={singlePatch()}
        fullscreen={props.panel !== undefined}
        tree={!compact()}
      />
    ))
    dialog.set({ size: "medium", centered: true })
  }

  const HelpShortcut = (props: { compact?: boolean; label?: string; muted?: boolean }) => (
    <Show when={helpShortcut()}>
      {(shortcut) => (
        <text
          id="diff-help-shortcut"
          fg={props.muted ? theme.text.action.primary.disabled : theme.text.base}
          attributes={props.muted ? TextAttributes.DIM : 0}
          selectable={false}
          flexShrink={0}
          wrapMode="none"
          onMouseUp={(event) => {
            if (event.button !== MouseButton.LEFT) return
            event.stopPropagation()
            openHelpDialog()
          }}
        >
          {props.compact ? "?" : shortcut()}
          <Show when={!props.compact}>
            <span style={props.muted ? {} : { fg: theme.text.muted }}> {props.label ?? "help"}</span>
          </Show>
        </text>
      )}
    </Show>
  )

  props.context.keymap.layer(() => ({
    commands,
  }))

  const DiffSummary = () => (
    <box flexDirection="row" gap={1} flexShrink={0}>
      <text fg={theme.diff.text.added}>+{totals().additions}</text>
      <text fg={theme.diff.text.removed}>-{totals().deletions}</text>
      <text id="diff-review-count" fg={theme.text.muted} wrapMode="none">
        {files().filter((file) => reviewedFileNames().has(file.file)).length}/{files().length}
      </text>
    </box>
  )

  return (
    <box width="100%" height="100%" backgroundColor={surface()}>
      <Show when={!showFileTree()}>
        <box
          id="diff-source-header"
          paddingLeft={2}
          // Compact, the header lines up with the card text below it; the card edge row supplies the gap underneath.
          paddingRight={compact() ? 1 : 2}
          // Only the docked panel leaves a row above the header; full screen starts at the top edge.
          paddingTop={docked() ? 1 : 0}
          height={docked() ? 2 : 1}
          flexShrink={0}
          flexDirection="row"
          gap={1}
        >
          <box
            id="diff-source-switch"
            flexDirection="row"
            flexGrow={1}
            minWidth={0}
            onMouseUp={(event) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              openSwitchDiffDialog()
            }}
          >
            <text
              fg={theme.text.action.secondary.base}
              attributes={TextAttributes.BOLD}
              selectable={false}
              flexShrink={0}
              wrapMode="none"
            >
              {sourceLabel()}
            </text>
            <Show when={props.sourceDetail}>
              <text fg={theme.text.muted} selectable={false} flexGrow={1} minWidth={0} wrapMode="none" truncate>
                {` · ${props.sourceDetail}`}
              </text>
            </Show>
          </box>
          <DiffSummary />
        </box>
      </Show>
      <box flexGrow={1} minHeight={0}>
        <Switch>
          <Match when={props.loading}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.muted}>Loading diff…</text>
            </box>
          </Match>
          <Match when={!props.loading && props.error}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.feedback.error.base}>
                {props.comparison
                  ? props.error instanceof Error ? props.error.message : "Could not load Git comparison."
                  : !props.sourceBase && needsBase(mode())
                  ? "Could not load diff. Choose a base branch from Diff source, or select Uncommitted."
                  : "Could not load diff. Reopen the diff viewer to try again."}
              </text>
            </box>
          </Match>
          <Match when={!props.loading && props.unavailable}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.muted}>
                Committed comparison unavailable without base metadata. Choose a base branch from Diff source.
              </text>
            </box>
          </Match>
          <Match when={!props.loading && files().length === 0 && !showFileTree()}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.muted}>No changes to show</text>
            </box>
          </Match>
          <Match when={!props.loading}>
            <box flexDirection="row" flexGrow={1} minHeight={0}>
              <Show when={showFileTree()}>
                <DiffViewerFileTree
                  summary={<DiffSummary />}
                  review={props.review}
                  files={files()}
                  loading={props.loading ?? false}
                  error={props.error}
                  width={fileTreeWidth()}
                  onResize={setTreeWidth}
                  onResizeEnd={(value) => {
                    const saved = value === null ? null : fileTreeColumns(width(), value)
                    setTreeWidth(saved)
                    props.onPreferencesChange?.({ treeWidth: saved })
                  }}
                  selectedFileIndex={
                    selectedFileIndex() ?? (singlePatch() ? visiblePatchFiles()[0]?.fileIndex : undefined)
                  }
                  reviewedFileNames={reviewedFileNames()}
                  expandedNodes={expandedFileNodes()}
                  onRowClick={clickFileTreeRow}
                  onFileContextMenu={openFileMenu}
                  source={sourceLabel()}
                  sourceDetail={props.sourceDetail}
                  onSwitchSource={openSwitchDiffDialog}
                  footer={<HelpShortcut />}
                />
              </Show>

              <box flexGrow={1} minWidth={0} minHeight={0}>
                <box
                  id="diff-patch-top-edge"
                  marginLeft={leftInset()}
                  marginRight={rightInset()}
                  ref={(edge: BoxRenderable) => {
                    // The fixed edge belongs to the visible card, not the tree selection.
                    edge.onLifecyclePass = () => {
                      if (!scroll) return
                      const range = scroll.scrollHeight - scroll.viewport.height
                      setScrollProgress(range > 0 ? Math.floor((100 * scroll.scrollTop) / range) : undefined)
                      const entry = visiblePatchFiles().findLast(
                        (entry) => (patchNodeByFileIndex.get(entry.fileIndex)?.y ?? Infinity) <= scroll!.viewport.y,
                      )
                      edge.backgroundColor =
                        entry && reviewedFileNames().has(entry.file.file)
                          ? theme.background.raised.high
                          : theme.diff.background.context
                    }
                    renderer.registerLifecyclePass(edge)
                    onCleanup(() => {
                      renderer.unregisterLifecyclePass(edge)
                      setScrollProgress(undefined)
                    })
                  }}
                  height={1}
                  flexShrink={0}
                  backgroundColor={theme.diff.background.context}
                />
                <scrollbox
                  id="diff-patches"
                  ref={(element: ScrollBoxRenderable) => (scroll = element)}
                  flexGrow={1}
                  minHeight={0}
                  scrollAcceleration={patchScrollAcceleration()}
                  onMouseScroll={clearPatchSelection}
                  verticalScrollbarOptions={{ visible: false }}
                  horizontalScrollbarOptions={{ visible: false }}
                >
                  <For each={visiblePatchFiles()}>
                    {(entry, index) => {
                      const reviewed = () => reviewedFileNames().has(entry.file.file)
                      const collapsed = () => collapsedFiles().has(entry.file.file)
                      const notes = createMemo(() => comments().filter(c => !c.orphaned && c.file === entry.file.file))
                      const background = () =>
                        reviewed() ? theme.background.raised.high : theme.diff.background.context
                      const image = () => isDiffImageFile(entry.file.file)
                      const countsWidth = () =>
                        (image() ? 6 : String(entry.file.additions).length + String(entry.file.deletions).length + 5) +
                        (reviewed() ? 2 : 0)
                      return (
                        <box ref={(element: BoxRenderable) => registerPatchNode(entry.fileIndex, element)}>
                          <Show when={index() > 0}>
                            <CardGap glyph="▄" card={background()} surface={surface()} left={leftInset()} right={rightInset()} />
                          </Show>
                          <box backgroundColor={background()} marginLeft={leftInset()} marginRight={rightInset()}
                            onMouseDown={event => {
                              if (event.button !== MouseButton.RIGHT || entry.file.status === "deleted") return
                              const line = patchDiffByFileIndex.get(entry.fileIndex)?.lineAt(event.x, event.y)
                              if (line !== undefined) openFileMenu(entry.fileIndex, event, line)
                            }}
                          >
                            <box
                              id={`diff-file-header-${entry.fileIndex}`}
                              onMouseDown={(event) => openFileMenu(entry.fileIndex, event)}
                              onMouseUp={(event) => {
                                if (event.button !== MouseButton.LEFT) return
                                props.panel?.focus()
                                clearPatchSelection()
                                const node = patchNodeByFileIndex.get(entry.fileIndex)
                                if (node && scroll && node.y < scroll.viewport.y) scrollPatchNodeToTop(node)
                                setFileCollapsed(entry.file.file, !collapsed())
                              }}
                              ref={(header: BoxRenderable) => {
                                // Move the original title without changing flow, bounded by its own card.
                                header.onLifecyclePass = () => {
                                  if (!scroll || !header.parent) return
                                  header.translateY = Math.max(
                                    0,
                                    Math.min(
                                      scroll.scrollTop - (header.parent.y - scroll.content.y),
                                      header.parent.height - header.height,
                                    ),
                                  )
                                }
                                renderer.registerLifecyclePass(header)
                                onCleanup(() => renderer.unregisterLifecyclePass(header))
                              }}
                              flexDirection="row"
                              gap={1}
                              flexShrink={0}
                              height={FILE_HEADER_HEIGHT}
                              zIndex={1}
                              backgroundColor={background()}
                              paddingLeft={compact() ? 2 : 1}
                              paddingRight={1}
                              paddingBottom={1}
                            >
                              <text fg={theme.text.muted} flexShrink={0}>{collapsed() ? "▸" : "▾"}</text>
                              <box flexGrow={1} minWidth={0}>
                                <FilePath
                                  value={entry.file.file}
                                  maxWidth={Math.max(1, patchPaneWidth() - countsWidth() - 4)}
                                  fg={theme.text.muted}
                                  basenameFg={reviewed() ? theme.text.muted : theme.text.base}
                                />
                              </box>
                              <Show when={reviewed()}>
                                <text fg={theme.text.muted} flexShrink={0}>
                                  ✓
                                </text>
                              </Show>
                              <Show when={!image()} fallback={<text fg={theme.text.muted}>Image</text>}>
                                <text flexShrink={0} fg={reviewed() ? theme.text.muted : theme.diff.text.added}>
                                  +{entry.file.additions}
                                </text>
                                <text flexShrink={0} fg={reviewed() ? theme.text.muted : theme.diff.text.removed}>
                                  -{entry.file.deletions}
                                </text>
                              </Show>
                              <Show when={collapsed()}>
                                <box position="absolute" left={-leftInset()} right={-rightInset()} bottom={0} height={1}>
                                  <CardGap glyph="▀" card={background()} surface={surface()} left={leftInset()} right={rightInset()} />
                                </box>
                              </Show>
                            </box>
                            <Show when={!collapsed()}>
                              <Show when={notes().length > 0}>
                                <box paddingBottom={1}>
                                  <For each={notes()}>
                                    {(c) => {
                                      const [hovered, setHovered] = createSignal(false)
                                      const highlighted = () => hovered() || fileMenu()?.comment?.id === c.id ||
                                        (c.side === "file" && focusedComment() === c.id)
                                      return (
                                        <box
                                          id={`file-comment-${c.id}`}
                                          width="100%"
                                          backgroundColor={highlighted() ? theme.background.selection : background()}
                                          paddingLeft={2}
                                          onMouseOver={() => setHovered(true)}
                                          onMouseOut={() => setHovered(false)}
                                          onMouseDown={event => openFileMenu(entry.fileIndex, event, c)}
                                          onMouseUp={event => { if (event.button === MouseButton.LEFT) jumpToComment(c) }}
                                        >
                                          <text fg={isActive(c) ? theme.text.action.secondary.base : theme.text.muted}>
                                            <span style={{ fg: isActive(c) ? ACTIVE_MARKER_COLOR : theme.text.muted }}>{marker(c)}</span> {c.side === "file" ? "file" : lineRange(c)}: {c.body}
                                          </text>
                                        </box>
                                      )
                                    }}
                                  </For>
                                </box>
                              </Show>
                              <Switch
                                fallback={
                                  <box
                                    width="100%"
                                    flexShrink={0}
                                    paddingLeft={compact() ? 2 : 1}
                                    paddingRight={1}
                                    paddingBottom={1}
                                  >
                                    <text fg={theme.text.muted}>
                                      {historical() && image()
                                        ? "Committed image preview unavailable. The working-tree image is not shown."
                                        : entry.file.status === "deleted" && image()
                                          ? "Deleted image. The previous revision is not available for preview."
                                          : "No patch available for this file."}
                                    </text>
                                  </box>
                                }
                              >
                                <Match
                                  when={
                                    !historical() &&
                                    entry.file.status !== "deleted" &&
                                    image() &&
                                    props.loadImage
                                  }
                                >
                                  {(load) => <DiffViewerImage file={entry.file.file} load={load()} />}
                                </Match>
                                <Match when={!(historical() && image()) && entry.file.patch}>
                                  {(patch) => (
                                    <PatchDiff
                                      review={props.review}
                                      focusedComment={focusedComment()}
                                      file={entry.file.file}
                                      ref={(component) => {
                                        patchDiffByFileIndex.set(entry.fileIndex, component)
                                        onCleanup(() => patchDiffByFileIndex.delete(entry.fileIndex))
                                      }}
                                      diff={patch()}
                                      scroll={() => scroll}
                                      hunkFg={theme.diff.text.hunkHeader}
                                      view={entry.file.status === "modified" ? view() : "unified"}
                                      filetype={filetype(entry.file.file)}
                                      syntaxStyle={currentSyntax()}
                                      showLineNumbers={true}
                                      gutterPadding={compact() ? 1 : 0}
                                      width="100%"
                                      wrapMode="char"
                                      fg={theme.text.base}
                                      addedBg={theme.diff.background.added}
                                      removedBg={theme.diff.background.removed}
                                      contextBg={theme.diff.background.context}
                                      addedSignColor={theme.diff.highlight.added}
                                      removedSignColor={theme.diff.highlight.removed}
                                      lineNumberFg={theme.diff.lineNumber.text}
                                      lineNumberBg={theme.diff.background.context}
                                      addedLineNumberBg={theme.diff.lineNumber.background.added}
                                      removedLineNumberBg={theme.diff.lineNumber.background.removed}
                                    />
                                  )}
                                </Match>
                              </Switch>
                            </Show>
                          </box>
                        </box>
                      )
                    }}
                  </For>
                </scrollbox>
              </box>
            </box>
          </Match>
        </Switch>
      </box>
      <box height={1} flexShrink={0} flexDirection="row" paddingLeft={2} paddingRight={1} gap={2}>
        <box flexGrow={1} minWidth={0} flexDirection="row" gap={2} overflow="hidden">
          <Show when={props.review}>
            {(review) => <>
              <text fg={theme.text.action.secondary.base} onMouseUp={openComments} wrapMode="none" truncate>
                c comments ({active()} active, {comments().length - active()} inactive)
              </text>
              <Show when={active() > 0} fallback={<text fg={theme.text.muted} wrapMode="none" truncate>Click or drag line numbers</text>}>
                <text fg={theme.text.action.secondary.base} wrapMode="none" truncate onMouseUp={() => void review().submit()}>
                  ctrl+enter add to prompt
                </text>
              </Show>
            </>}
          </Show>
        </box>
        <box flexDirection="row" flexShrink={0}>
          <text fg={theme.text.muted}>Context:</text>
          <text fg={props.contextLines > 0 ? theme.text.action.secondary.base : theme.text.action.primary.disabled}
            onMouseUp={event => {
              if (event.button === MouseButton.LEFT) decreaseContext()
            }}>{" − "}</text>
          <text fg={theme.text.base}>{props.contextLines}</text>
          <text fg={theme.text.action.secondary.base} onMouseUp={event => {
            if (event.button === MouseButton.LEFT) increaseContext()
          }}>{" + "}</text>
        </box>
        <Show when={scrollProgress() !== undefined}>
          <text fg={theme.text.muted} flexShrink={0}>{`${scrollProgress()}%`.padStart(4)}</text>
        </Show>
      </box>
      <Show when={compact()}>
        {/* Docked, the footer sits on the terminal background, eased in by a half-cell like the prompt. */}
        <box id="diff-footer" flexShrink={0} backgroundColor={theme.background.base}>
          <Show when={docked()}>
            <box
              height={1}
              flexShrink={0}
              border={["bottom"]}
              borderColor={surface()}
              backgroundColor={theme.background.base}
              customBorderChars={{ ...EmptyBorder, horizontal: "▀" }}
            />
          </Show>
          <box height={1} flexShrink={0} flexDirection="row" paddingLeft={2} paddingRight={1}>
            <text
              fg={focused() ? theme.background.action.primary.focused : theme.text.action.primary.disabled}
              attributes={focused() ? 0 : TextAttributes.DIM}
              flexGrow={1}
              minWidth={0}
              wrapMode="none"
              truncate
              selectable={false}
              onMouseUp={(event) => {
                if (event.button !== MouseButton.LEFT) return
                if (!docked()) return close()
                if (!props.panel?.focused) props.panel?.focus()
              }}
            >
              {/* Without a prompt beside the viewer, closing is the way back to the session. */}
              <span>{props.context.keymap.shortcuts(docked() ? "pane.focus.left" : "diff.close")[0] ?? ""}</span>
              <span style={focused() ? { fg: theme.text.muted } : {}}>{docked() ? " focus prompt" : " close"}</span>
            </text>
            <box flexShrink={0}>
              <HelpShortcut label="see all" muted={!focused()} />
            </box>
          </box>
          <Show when={docked()}>
            <box height={1} flexShrink={0} />
          </Show>
        </box>
      </Show>
      <Show when={!showFileTree() && !compact()}>
        <box position="absolute" top={0} right={0} width={1} height={1}>
          <HelpShortcut compact />
        </box>
      </Show>
      <Show when={fileMenu()} keyed>
        {(state) => (
          <DiffFileMenu
            context={props.context}
            state={state}
            review={props.review}
            reviewed={reviewedFileNames().has(files()[state.fileIndex]?.file ?? "")}
            onToggle={() => toggleFileReviewed(state.fileIndex)}
            onExpandAll={expandAll}
            onCollapseAll={collapseAll}
            onOpenZed={files()[state.fileIndex]?.status === "deleted" ? undefined : () => openFileInZed(state.fileIndex, state.line ?? "top")}
            onComment={props.review && (() => {
              const file = files()[state.fileIndex]
              if (file) void props.review?.edit({ file: file.file, side: "file" })
            })}
            onClose={() => setFileMenu(undefined)}
          />
        )}
      </Show>
    </box>
  )
}

/** A half-row of base background between cards: the card's color over its width, the pane surface in the insets. */
function CardGap(props: { glyph: "▄" | "▀"; card: RGBA; surface: RGBA; left: number; right: number }) {
  const theme = useTheme()
  const half = (color: RGBA, width?: number) => (
    <box
      height={1}
      flexShrink={0}
      {...(width === undefined ? { flexGrow: 1 } : { width })}
      border={[props.glyph === "▄" ? "top" : "bottom"]}
      borderColor={color}
      backgroundColor={theme.background.base}
      customBorderChars={{ ...EmptyBorder, horizontal: props.glyph }}
    />
  )
  return (
    <box height={1} flexShrink={0} flexDirection="row">
      {/* A zero-width inset still claims a cell, which would notch flush cards. */}
      <Show when={props.left > 0}>{half(props.surface, props.left)}</Show>
      {half(props.card)}
      <Show when={props.right > 0}>{half(props.surface, props.right)}</Show>
    </box>
  )
}

function DiffViewerHelpDialog(props: { context: Plugin.Context; single: boolean; fullscreen: boolean; tree: boolean }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme.surface("dialog")
  const shortcut =
    (...ids: string[]) =>
    () =>
      ids
        .map((id) => props.context.keymap.shortcuts(id)[0])
        .filter(Boolean)
        .join(" / ")
  const groups = [
    {
      title: "Review",
      rows: [
        { shortcut: () => props.context.keymap.shortcuts("diff.next_file").join(" / "), label: "Next file" },
        { shortcut: () => props.context.keymap.shortcuts("diff.previous_file").join(" / "), label: "Previous file" },
        {
          shortcut: shortcut("diff.mark_reviewed"),
          label: props.single ? "Review + next / reopen" : "Review + collapse / reopen",
        },
        { shortcut: shortcut("diff.next_hunk", "diff.previous_hunk"), label: "Next / previous change" },
        { shortcut: () => "alt+right", label: "Expand all files" },
        { shortcut: () => "alt+left", label: "Collapse all files" },
        { shortcut: () => "alt+[ / alt+]", label: "Previous / next comment" },
        { shortcut: () => "c", label: "Review comments" },
        { shortcut: () => "z", label: "Open file in Zed" },
        ...(process.platform === "darwin" ? [{ shortcut: () => "alt+z", label: "Open Git diff in Zed" }] : []),
        { shortcut: () => "right-click", label: "File or line menu" },
      ],
    },
    {
      title: "Scroll",
      rows: [
        { shortcut: shortcut("diff.down", "diff.up"), label: "Down / up" },
        { shortcut: shortcut("diff.half_page.down", "diff.half_page.up"), label: "Half page down / up" },
        { shortcut: shortcut("diff.page.down", "diff.page.up"), label: "Page down / up" },
        { shortcut: shortcut("diff.first", "diff.last"), label: "First / last" },
      ],
    },
    {
      title: "View",
      rows: [
        { shortcut: shortcut("diff.toggle_view"), label: "Split / unified" },
        { shortcut: () => "+ or = / -", label: `Increase / decrease context by ${CONTEXT_STEP} lines` },
        { shortcut: () => "0", label: `Reset context to ${DEFAULT_CONTEXT_LINES} lines` },
        { shortcut: shortcut("diff.single_patch"), label: "All files / single file" },
        ...(props.tree ? [{ shortcut: shortcut("diff.toggle_file_tree"), label: "Show / hide file tree" }] : []),
        ...(props.tree ? [{ shortcut: () => "drag divider", label: "Resize tree; double-click to reset" }] : []),
        { shortcut: shortcut("diff.switch_source"), label: "Switch diff source" },
        ...(props.fullscreen
          ? [{ shortcut: shortcut("diff.toggle_fullscreen"), label: "Full screen / split view" }]
          : []),
        { shortcut: () => props.context.keymap.shortcuts("diff.close").join(" / "), label: "Close diff viewer" },
      ],
    },
  ]

  return (
    <DialogLayout
      header={
        <DialogHeader title="Diff shortcuts" closeLabel="esc close" onClose={() => props.context.ui.dialog.clear()} />
      }
    >
      <scrollbox
        id="diff-help-scroll"
        focused
        height={Math.max(
          1,
          Math.min(
            dimensions().height - 6,
            groups.reduce((height, group) => height + group.rows.length + 2, -1),
          ),
        )}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box gap={1}>
          <For each={groups}>
            {(group) => (
              <box flexShrink={0}>
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  {group.title}
                </text>
                <For each={group.rows}>
                  {(row) => (
                    <box flexDirection="row" gap={2}>
                      <text fg={theme.text.base} width={17} flexShrink={0}>
                        {row.shortcut() || "unbound"}
                      </text>
                      <text fg={theme.text.muted} flexGrow={1} minWidth={0}>
                        {row.label}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            )}
          </For>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}

function Commands(props: { context: Plugin.Context }) {
  const config = useConfig()
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      ...(["diff", "show"] as const).map((name): KeymapCommand => ({
        id: name === "diff" ? "diff.open" : "diff.show_commit",
        title: name === "diff" ? "Open diff viewer" : "Show Git commit",
        slash: { name, arguments: true },
        group: "VCS",
        palette: true,
        run(input) {
          const route = props.context.ui.router.current()
          let query: Comparison | undefined
          try {
            query = parseComparison(name, input)
          } catch (error) {
            props.context.ui.toast.show({ variant: "error", message: String(error) })
            return
          }
          comparisonState(props.context, route.type === "session" ? route.sessionID : undefined).set(query)
          props.context.ui.dialog.clear()
          const current = props.context.ui.panel.current()
          if (route.type === "session" && current?.sessionID === route.sessionID && current.name === ROUTE) {
            if (!query) props.context.ui.panel.close()
            return
          }
          // Outside a session there is no panel slot, so /diff falls back to the full-screen route.
          if (
            props.context.ui.panel.open(ROUTE, {
              presentation: config.data.diffs?.fullscreen === true ? "fullscreen" : "panel",
            })
          )
            return
          const returnRoute: Route =
            route.type === "home"
              ? { type: "home" }
              : route.type === "session"
                ? { type: "session", sessionID: route.sessionID }
                : {
                    type: "plugin",
                    id: route.id,
                    name: route.name,
                    ...(route.data ? { data: { ...route.data } } : {}),
                  }
          props.context.ui.router.navigate({
            type: "plugin",
            name: ROUTE,
            data: {
              sessionID: route.type === "session" ? route.sessionID : undefined,
              returnRoute,
            },
          })
        },
      })),
    ],
  }))
  return null
}

export default Plugin.define({
  id: "opencode-diff-review",
  setup(context) {
    context.ui.slot({ append: "prompt.footer", render: input => trackPrompt(context, input) })
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === ROUTE}>
          <DiffViewer context={context} sessionID={panel.sessionID} panel={panel} onClose={panel.close} />
        </Show>
      ),
    })
    context.ui.router.register({
      name: ROUTE,
      render: ({ data }) => <DiffRoute context={context} data={data} />,
    })
    context.ui.slot({ append: "app", render: () => <Commands context={context} /> })
  },
})
