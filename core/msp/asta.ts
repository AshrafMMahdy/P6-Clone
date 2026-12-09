// Item 61: what is said and marked of a project read from an Asta Powerproject .pp (through MPXJ, as Microsoft Project XML), in one place for the
// MCP server (open_file, import_file) and the desktop app's import (no Node here: the renderer imports it too).
import type { Db } from '../db.ts';
import { addField } from '../db.ts';

/** What reading a .pp leaves out, said where it is read (open_file, import_file, the desktop import): the one note of the read. */
export const ppReadNote = (path: string): { severity: 'info'; code: 'PP_READ'; message: string; p6: string } => ({
  severity: 'info', code: 'PP_READ',
  message: `Read without Asta Powerproject: MPXJ turned the ${/\.ppb$/i.test(path) ? '.ppb (an Asta baseline file, read as a project of its own)' : '.pp'} into Microsoft Project XML, read as such (every task, resource, assignment and calendar element is kept: read_table, msp:<Name>), with Asta's unique task IDs as the Activity IDs (a task without one gets a generated ID, as in Asta's own export to Primavera). ` +
    `Not read: Asta's own % complete (% complete is the duration % complete from the actual and remaining durations, as Asta's own export to Primavera gives), the project's title (MPXJ does not read it: the project is named by its Project ID), task pools (template networks Asta keeps beside the programme and leaves out of its own exports too), and baselines (Asta keeps each in a .ppb file of its own beside the project).`,
  p6: 'P6 does not read .pp files; Asta Powerproject exports P6 XML (with its baselines) and XER.',
});

/** Each project read from a .pp holds Asta's dates (read through Microsoft Project XML, so Project's rules apply to them): what is said of
 *  them names Asta Powerproject (core/msp/keep.ts sourceApp). */
export function markAsta(db: Db): void {
  const t = db.tables.PROJECT;
  if (!t) return;
  addField(t, '_source_app');
  for (const p of t.rows) p._source_app = 'Asta Powerproject';
}
