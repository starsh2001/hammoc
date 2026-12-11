/**
 * A fake `ps -eo <columns>` for tests: it answers with exactly the columns the command
 * asks for, in that order, the way the real `ps` does. A fixed output string cannot tell
 * what a reader that asks for different columns would see; this can (RU-13.1 v2 #46 —
 * a zombie is told apart only by the `stat` column).
 */
export interface FakePsProc {
  pid: number;
  ppid: number;
  /** ps `stat` (`S`, `Ssl`, `R+`, `Z` …). Default `S`. */
  stat?: string;
  /** ps `lstart` (`Tue Jul 15 22:00:00 2026`, local time). */
  lstart: string;
  args: string;
}

/** `ps -eo …` output for these processes, or null when the command is not such a listing. */
export function fakePsOutput(cmd: string, procs: FakePsProc[]): string | null {
  const spec = /^ps\s+-eo\s+(\S+)/.exec(cmd.trim());
  if (!spec) return null;
  const columns = spec[1].split(',').map((c) => c.replace(/=$/, ''));
  const cell = (p: FakePsProc, column: string): string => {
    switch (column) {
      case 'pid': return String(p.pid).padStart(5);
      case 'ppid': return String(p.ppid).padStart(5);
      case 'stat': return (p.stat ?? 'S').padEnd(4);
      case 'lstart': return p.lstart;
      case 'args': return p.args;
      default: throw new Error(`fakePsOutput: unsupported ps column "${column}"`);
    }
  };
  return procs.map((p) => columns.map((c) => cell(p, c)).join(' ')).join('\n');
}

/** ps lstart for an epoch ms, in local time (what `creationTimeMs` parses back). */
export function psLstart(ms: number): string {
  const [weekday, month, day, year, time] = new Date(ms).toString().split(' ');
  return `${weekday} ${month} ${day} ${time} ${year}`;
}
