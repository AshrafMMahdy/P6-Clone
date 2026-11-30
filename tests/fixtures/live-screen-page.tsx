// The app's own dialogs in a browser page, with the live ui tool (renderer/ai/live.ts) that the embedded agent drives them with:
// tests/live-screen.test.ts builds it, opens it in Chromium and works the dialogs as the agent does. Menu commands open the dialogs.
import { createRoot } from 'react-dom/client';
import { Component, useState, type ReactNode } from 'react';

const MENUS = [{ label: 'File', submenu: [{ label: 'Page Setup...', id: 'file.pageSetup' }] }, { label: 'View', submenu: [{ label: 'Columns...', id: 'view.columns' }] }];
(window as unknown as { p6: unknown }).p6 = new Proxy({ menuTree: async () => MENUS, confirm: async () => true }, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : async () => ({ ok: true, data: {} })) });
const mods = await Promise.all([import('../../renderer/dialogs/CommonDialogs.tsx'), import('../../renderer/dialogs/EnterpriseDialogs.tsx'), import('../../renderer/dialogs/ScheduleDialogs.tsx'),
  import('../../renderer/dialogs/PeriodDialogs.tsx'), import('../../renderer/dialogs/ProjectDialogs.tsx'), import('../../renderer/dialogs/FindDialog.tsx'), import('../../renderer/dialogs/RenumberDialog.tsx'),
  import('../../renderer/dialogs/ExcelExportDialog.tsx'), import('../../renderer/dialogs/CheckScheduleDialog.tsx'), import('../../renderer/dialogs/GlobalChangeDialogs.tsx'),
  import('../../renderer/dialogs/PageSetupDialog.tsx'), import('../../renderer/dialogs/BarsDialog.tsx')]);
const dialogs = new Map<string, () => ReactNode>(mods.flatMap((m) => Object.entries(m).filter(([k, v]) => /Dialog$/.test(k) && typeof v === 'function')) as [string, () => ReactNode][]);
const live = await import('../../renderer/ai/live.ts');
const { getUi } = await import('../../renderer/store.ts');
/** A dialog that cannot render without the app around it (props, an open project) says so instead of stopping the page. */
class Guard extends Component<{ children: ReactNode }, { err?: string }> {
  state: { err?: string } = {};
  static getDerivedStateFromError(e: Error) { return { err: e.message }; }
  render() { return this.state.err ? <div className="dialog" data-failed={this.state.err} /> : this.props.children; }
}
let show: (n: string) => void = () => {};
function Page() { const [n, setN] = useState(''); show = setN; const D = dialogs.get(n); return D ? <Guard key={n}><D /></Guard> : null; }
createRoot(document.getElementById('root')!).render(<Page />);
await live.initLive((id) => show(id === 'file.pageSetup' ? 'PageSetupDialog' : id === 'view.columns' ? 'ColumnsDialog' : ''));
Object.assign(window, { page: { live, getUi, dialogs: [...dialogs.keys()], show: (n: string) => show(n) } });
