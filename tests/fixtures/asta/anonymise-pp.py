# Item 61: anonymise a real Asta Powerproject .pp for the tests (real-anonymised.pp was made by it from a progressed programme the owner
# sent; the original is never committed). It keeps only the tables MPXJ reads (schema.sql), copies their rows, and replaces every free
# text: names of tasks, bars, summaries, resources, calendars, codes and fields, notes, the user, the password, paths, the project's
# names. Asta's structured text (durations, shifts, appearances) is kept, its quoted strings blanked except weekday names; Asta's own
# bar names "Programme" and "Displaced Items" are kept (MPXJ reads the latter by name). A text it cannot place is set to NULL and named.
# After running it: list every word left in the output's values, and convert both files with MPXJ and compare the tasks.
# Usage: python3 -I anonymise-pp.py <source.pp> schema.sql <out.pp>
import sqlite3, sys, re, os
src, schema, out = sys.argv[1:4]
if os.path.exists(out): os.remove(out)
o = sqlite3.connect(out); o.executescript(open(schema).read())
s = sqlite3.connect(src)
tables = [r[0] for r in o.execute("select name from sqlite_master where type='table'")]
NAME = {  # table.column -> placeholder prefix (the row's ID is appended)
 'TASK.NAME':'Task', 'MILESTONE.NAME':'Milestone', 'EXPANDED_TASK.NAME':'Summary', 'HAMMOCK_TASK.NAME':'Hammock', 'BAR.NAME':'Bar',
 'PERMANENT_RESOURCE.NAME':'Resource', 'PERMANENT_RESOURCE.SHORT_NAME_SINGLE':'Res', 'PERMANENT_RESOURCE.SHORT_NAME_PLURAL':'Res',
 'CONSUMABLE_RESOURCE.NAME':'Material', 'CONSUMABLE_RESOURCE.SHORT_NAME_PLURAL':'Mat', 'CONSUMABLE_RESOURCE.SHORT_NAME_SINGLE':'Mat',
 'CALENDAR.NAME':'Calendar', 'WORK_PATTERN.NAME':'Pattern', 'EXCEPTIONN.NAME':'Exception', 'CODE_LIBRARY.NAME':'Library',
 'CODE_LIBRARY_ENTRY.NAME':'Code', 'CODE_LIBRARY_ENTRY.SHORT_NAME':'C', 'UDF_DEFN.UDF_NAME':'Field', 'UDF_DATA.DATA_AS_NOTE':'Note',
 'PROGRESS_PERIOD.NAME':'Period', 'BASELINE_SUMMARY.NAME':'Baseline', 'BASELINE_SUMMARY.PATHNAME':'baseline', 'USERR.NAME':'Planner',
 'EXPANDED_TASK.UNIQUE_TASK_ID':'U', 'EXPANDED_TASK.PROGRAMME_NUMBER':'P', 'EXPANDED_TASK.REVISION_NUMBER':'R',
}
KEEP = {'CONSUMABLE_RESOURCE.MEASUREMENT','USERR.WORK_RATE_DETERMINER'}
NULL = {'USERR.PASSWORD','USERR.RUV_PANE_DEFAULTS','EXPANDED_TASK.DRAWN_BY','EXPANDED_TASK.REVISION_COMMENT','EXPANDED_TASK.CHART_MANAGER',
 'EXPANDED_TASK.ETASK_COMMENT','PROJECT_SUMMARY.PROJECT_FOR','PROJECT_SUMMARY.PROJECT_BY','BASELINE_SUMMARY.DESCRIPTION'}
FIXED = {'PROJECT_SUMMARY.SHORT_NAME':'ANON-PP','PROJECT_SUMMARY.LONG_NAME':'Anonymised Asta programme'}
DAYS = {'Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'}
def structural(v):
    # quoted strings inside Asta's structured text: keep weekday names, blank the rest
    v2 = re.sub(r'<"([^"]*)">', lambda m: m.group(0) if m.group(1) in DAYS or m.group(1)=='' else '<"x">', v)
    rest = re.sub(r'<"[^"]*">', '', v2)
    return v2 if not re.search(r'[A-DF-Za-df-z]', rest.replace('E+','').replace('E-','')) else None
unhandled = {}
for t in tables:
    ocols = [r[1] for r in o.execute(f'pragma table_info("{t}")')]
    scols = {r[1] for r in s.execute(f'pragma table_info("{t}")')}
    cols = [c for c in ocols if c in scols]
    for row in s.execute(f'select {",".join(chr(34)+c+chr(34) for c in cols)} from "{t}"'):
        rec = dict(zip(cols, row)); rid = rec.get('ID')
        for c, v in list(rec.items()):
            k = f'{t}.{c}'
            if isinstance(v, bytes): rec[c] = None; continue
            if not isinstance(v, str) or not re.search('[A-Za-z]', v): continue
            if k in KEEP or (k == 'BAR.NAME' and v in ('Programme', 'Displaced Items')): pass   # Asta's own bar names (MPXJ treats them specially)
            elif k in NULL: rec[c] = None
            elif k in FIXED: rec[c] = FIXED[k]
            elif k in NAME: rec[c] = f'{NAME[k]} {rid}' if NAME[k] not in ('Planner','baseline') else ('Planner' if NAME[k]=='Planner' else f'baseline{rid}.ppb')
            elif re.fullmatch(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', v) or c.endswith('GUID'): pass
            else:
                st = structural(v)
                if st is None: unhandled.setdefault(k, v[:80]); rec[c] = None
                else: rec[c] = st
        o.execute(f'insert into "{t}" ({",".join(chr(34)+c+chr(34) for c in rec)}) values ({",".join("?"*len(rec))})', list(rec.values()))
o.commit(); o.execute('vacuum'); o.close()
for k, v in sorted(unhandled.items()): print('NULLED (not structural):', k, '|', v)
