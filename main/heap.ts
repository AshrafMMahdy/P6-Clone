// The window's heap, shared with the child process that answers its screens (main/analysis-export-ipc.ts): a project the window
// holds is not refused there for want of memory (item 26, desktop C3).
import { machineMemBytes } from '../core/machine.ts';
// AGREED LIMIT (owner, 2026-11-30, item 29.7): half the machine's memory (its container's limit when it has one) — the window's heap and the
// screens' child's heap and memory budget; past it the window stops and says so ("The window stopped …") — why: the window follows the machine
// ("link the limits to the measured compute"); the fixed 12 GB it replaces promised more than a PC of 8 GB has, where the window would be ended
// by the system instead of saying so — necessary to raise V8's default; the half arbitrary by agreement (the 3D model readers' rule).
export const WINDOW_HEAP_MB = Math.floor(machineMemBytes() / 1048576 / 2);
