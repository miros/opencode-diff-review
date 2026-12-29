import { execFile, spawn } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)

export function openZedFile(directory: string, file: string, line: number) {
  return new Promise<void>((done, reject) => {
    const args = ["--classic", directory, `${resolve(directory, file)}:${line}`]
    const child = spawn("zed", args, { detached: true, stdio: "ignore" })
    child.once("error", reject)
    child.once("exit", code => {
      if (code === 0) done()
      else reject(new Error(`zed exited with code ${code}`))
    })
    child.unref()
  })
}

const projectDiff = `
tell application "System Events"
  repeat 100 times
    if exists process "Zed" then
      tell process "Zed"
        if frontmost and (exists window 1) then
          keystroke "p" using {command down, shift down}
          delay 0.1
          if not frontmost then error "Zed lost focus"
          keystroke "git: diff"
          delay 0.05
          if not frontmost then error "Zed lost focus"
          key code 36
          return
        end if
      end tell
    end if
    delay 0.05
  end repeat
  error "Timed out waiting for Zed to gain focus"
end tell`

export async function openZedDiff(directory: string) {
  await run("zed", ["--classic", directory])
  try {
    await run("osascript", ["-e", projectDiff])
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim()
    throw new Error(detail || "Could not open Project Diff. Check macOS Accessibility permissions.")
  }
}
