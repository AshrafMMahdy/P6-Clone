// The machine's memory, and the memory budget ScheduleCraft takes from it when none is set (item 29.7, owner 2026-11-30: "link the limits to
// the measured compute"): every launch sizes itself from the machine it runs on, as the platform sizes ScheduleCraft it starts.
import { totalmem } from 'node:os';

/** The machine's memory in bytes: its container's limit when it has one (a container's totalmem() is the host's, not its own). */
export function machineMemBytes(): number {
  const all = totalmem();
  const lim = typeof process.constrainedMemory === 'function' ? Number(process.constrainedMemory()) : 0;
  return lim > 0 && lim < all ? lim : all;
}

// AGREED LIMIT (owner, 2026-11-30, item 29.7): a quarter of the machine's memory (its container's limit when it has one), in 256 MB steps, at
// least 768 MB, no ceiling — the memory budget when SCHEDULECRAFT_MEM_BUDGET_MB is not set (8 GiB: 2,048 MB; 16 GB: 4,096 MB; 64 GB: 16,384 MB) — why:
// the budget follows the machine, as the platform's own sizing of ScheduleCraft (its p6MemBudgetMb, the same rule); it was a fixed 3,072 MB — the
// quarter and the 768 MB floor arbitrary by agreement (the platform's numbers, owner 2026-10-21).
export function defaultBudgetMb(memBytes: number = machineMemBytes()): number {
  return Math.max(768, Math.round(memBytes / 1048576 / 4 / 256) * 256);
}
