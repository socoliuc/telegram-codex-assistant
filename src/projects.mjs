import { readFileSync, realpathSync, existsSync, statSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { isWithinRoots, pathKey } from './core.mjs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

export function projectForChat(projects, cwd, reportedProjectId, threadId) {
  const reported = reportedProjectId && projects.find(project => project.id === reportedProjectId);
  if (reported || !cwd) return reported || undefined;
  let best, length = -1, assigned;
  for (const project of projects) for (const root of project.roots) {
    if (!isWithinRoots(cwd, [root])) continue;
    const size = resolve(root).length;
    if (size > length) { best = project; length = size; assigned = undefined; }
    else if (size === length && best?.id !== project.id) best = undefined;
    if (size === length && threadId && project.assignedThreads?.has(threadId)) assigned = project;
  }
  return best || assigned;
}

// The app-server list and read_thread can both omit projectId even when
// the local desktop catalog knows it. Only use that metadata to break a
// tie at the closest shared root. Never infer ownership from a chat title.
export async function resolveChatMembership(projects, threads, list) {
  let catalog;
  const resolved = [];
  for (const thread of threads) {
    let result = thread;
    if (thread?.id && thread.cwd && !thread.projectId && (!thread.hostId || thread.hostId === 'local') &&
        !projectForChat(projects, thread.cwd, null, thread.id)) {
      const matches = projects.flatMap(p => p.roots.filter(root => isWithinRoots(thread.cwd, [root]))
        .map(root => ({ id: p.id, length: resolve(root).length })));
      const closest = Math.max(...matches.map(m => m.length));
      const ids = new Set(matches.filter(m => m.length === closest).map(m => m.id));
      if (ids.size > 1) {
        if (!catalog) {
          try { catalog = await list(); } catch { catalog = []; }
        }
        const rows = catalog.filter(row => row.id === thread.id);
        const row = rows[0];
        if (rows.length === 1 && (!row.hostId || row.hostId === 'local') && row.cwd &&
            pathKey(row.cwd) === pathKey(thread.cwd) && ids.has(row.projectId))
          result = { ...thread, projectId: row.projectId };
      }
    }
    resolved.push(result);
  }
  return resolved;
}

export function discoverProjects(codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), options = {}) {
  const file = join(codexHome, '.codex-global-state.json');
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const projects = Object.values(data['local-projects'] || {})
    .filter(p => p.id && p.name && !p.id.startsWith('g-p-') && p.rootPaths?.length &&
      p.rootPaths.every(root => { try { return statSync(root).isDirectory(); } catch { return false; } }))
    .map(p => ({ id: p.id, name: p.name, roots: p.rootPaths.map(root => realpathSync(root)) }));
  for (const entry of options.projects || []) {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim() ||
        typeof entry.root !== 'string' || !isAbsolute(entry.root)) continue;
    try { if (!statSync(entry.root).isDirectory()) continue; } catch { continue; }
    const root = realpathSync(entry.root);
    const sameRoot = projects.find(project => project.roots.some(existing => pathKey(existing) === pathKey(root)));
    if (sameRoot) continue;
    const id = 'local-' + createHash('sha256').update(root).digest('hex').slice(0, 16);
    projects.push({ id, name: entry.name.trim(), roots: [root] });
  }
  if (options.executionAccess === 'desktop-full-access' && options.assistantRoot && existsSync(options.assistantRoot)) {
    const root = realpathSync(options.assistantRoot);
    if (!projects.some(p => p.roots.some(r => pathKey(r) === pathKey(root))))
      projects.push({ id: 'telegram-codex-assistant-local', name: projects.some(p => p.name === 'Telegram Codex Assistant')
        ? 'Telegram Codex Assistant (installed)' : 'Telegram Codex Assistant', roots: [root] });
  }
  // Resolve shared folders only from a local saved membership. Keep thread
  // IDs out of the project metadata sent with prompts and routing requests.
  const byId = new Map(projects.map(p => [p.id, p]));
  for (const [threadId, membership] of Object.entries(data['thread-project-assignments'] || {})) {
    const host = data['thread-project-membership-host-ids']?.[threadId];
    const project = membership?.projectKind === 'local' && byId.get(membership.projectId);
    if (!project || (host && host !== 'local')) continue;
    if (!project.assignedThreads) Object.defineProperty(project, 'assignedThreads', { value: new Set() });
    project.assignedThreads.add(threadId);
  }
  return projects;
}
