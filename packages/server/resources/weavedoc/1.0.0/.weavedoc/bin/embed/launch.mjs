// Starts the resident embedding helper detached and leaves (0.12.4). The runtime is synchronous: had it
// spawned the helper itself, a helper that exits at once (a command without --serve) would stay its
// unreaped child — a zombie on POSIX that still answers kill(pid, 0) — and the runtime would wait out
// its whole start deadline. This launcher is the helper's parent instead: it watches the first 0.4 s,
// then exits, so the helper is re-parented and a later exit is a real one.
//   node launch.mjs <program> <args…>
// stdout: the helper's pid. Exit 0 started (still running after the watch) · 3 it exited during the
// watch · 4 it could not be spawned.
import { spawn } from 'node:child_process'

const [prog, ...args] = process.argv.slice(2)
let child
try { child = spawn(prog, args, { detached: true, stdio: 'ignore', windowsHide: true }) } catch { process.exit(4) }
child.on('error', () => process.exit(4))
child.on('exit', () => process.exit(3))
setTimeout(() => { process.stdout.write(String(child.pid)); child.unref(); process.exit(0) }, Number(process.env.WEAVEDOC_EMBED_WATCH_MS ?? 400))
