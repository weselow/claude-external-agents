// Processes (docs/spec.md, section 9). Layout stub from CEA-8; CEA-10 fills it (names are a proposal).
const TASK = 'CEA-10';
import { notImplemented } from './errors.mjs';

/** process.execPath + argument array, no shell, detached, windowsHide, unref. */
export function spawnDetached(script, args, opts) { throw notImplemented('proc.spawnDetached', TASK); }

/** Creation time of a process, to tell a reused pid from ours. */
export function processStartTime(pid) { throw notImplemented('proc.processStartTime', TASK); }

/** Alive and the same process (creation time matches). */
export function isAlive(pid, started_at) { throw notImplemented('proc.isAlive', TASK); }

/** taskkill /PID <pid> /T /F after the creation-time check. */
export function killTree(pid, started_at) { throw notImplemented('proc.killTree', TASK); }
