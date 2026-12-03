// Runner journal (docs/spec.md, section 5): JSON lines {ts, level, event, task_id, round, ...} per process
// start and git call. task_id and round tie the entries together, as a trace_id would.
// Never write config contents, credentials or prompts here.
import fs from 'node:fs';
import path from 'node:path';

/** <state_root>/tasks/<task_id> and its round directory r<N> (section 11). */
export const taskDir = (stateRoot, task_id) => path.join(stateRoot, 'tasks', task_id);
export const roundDir = (stateRoot, task_id, round) => path.join(taskDir(stateRoot, task_id), `r${round}`);

/** Returns log(entry): appends {ts, ...base, ...entry} as one line to file; level defaults to info. */
// The directory is made again when it went meanwhile: a new submit of the same task_id moves the directory
// of a failed task aside (store.createTask), and a slow submit of the old record still logs its rollback.
export function journal(file, base = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return entry => {
    const line = JSON.stringify({ ts: new Date().toISOString(), level: 'info', ...base, ...entry }) + '\n';
    try { fs.appendFileSync(file, line); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line);
    }
  };
}
