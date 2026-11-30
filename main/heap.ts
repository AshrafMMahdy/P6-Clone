// The window's heap, shared with the child process that answers its screens (main/analysis-export-ipc.ts): a project the window
// holds is not refused there for want of memory (item 26, desktop C3).
import { machineMemBytes } from '../core/machine.ts';
// AGREED LIMIT (owner, 2026-11-30, item 29.7): half the machine's memory (its container's limit when it has one) — the window's heap and the
// screens' child's heap and memory budget; past it the window stops and says so ("The window stopped …") — why: the window follows the machine
// ("link the limits to the measured compute"); the fixed 12 GB it replaces promised more than a PC of 8 GB has, where the window would be ended
// by the system instead of saying so — necessary to raise V8's default; the half arbitrary by agreement (the 3D model readers' rule).
// Electron itself holds a window's JavaScript heap to about 3.5 GB, and a process on its own Node (the screens' child) to 4 GB, whatever the flag
// (V8's pointer compression; measured on Electron 44: a window 3,586 MB with the flag at 4,096, 6,837 or 12,288 MB, 2,222 MB with it at 2,048;
// the child 4,192 MB from 4,096 up): the half binds on a PC under about 7 GB, and the 12 GB before never took effect. The child's budget is held
// under its heap by the server itself (mcp/runtime.ts effectiveBudget), so past it a call is refused in words.
export const WINDOW_HEAP_MB = Math.floor(machineMemBytes() / 1048576 / 2);
