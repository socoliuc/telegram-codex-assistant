import { randomBytes } from 'node:crypto';
import { redact } from './core.mjs';
import { projectForChat } from './projects.mjs';

const home = { text: 'Home', callback_data: 'ctl:home' };
const pageSize = 6;
const chatDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
});

function updatedLabel(value) {
  if (!value) return '';
  const instant = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isFinite(instant.getTime()) ? chatDate.format(instant) : '';
}

export class ChatBrowser {
  constructor(assistant) { this.a = assistant; }
  get data() { return this.a.store.data; }
  safe(text, limit) {
    const clean = redact(String(text || '').trim(), [this.a.telegram.token]);
    return clean.length > limit ? clean.slice(0, limit - 1).trimEnd() + '…' : clean;
  }
  async panel(text, message, view, actions = [], { back, next } = {}) {
    const nonce = randomBytes(8).toString('hex');
    const callbacks = [];
    const action = (label, run) => {
      const index = callbacks.push(run) - 1;
      return { text: label, callback_data: `browse:${nonce}:${index}` };
    };
    const backButton = back && action('Back', back), nextButton = next && action('Next', next);
    const rows = actions.map(({ label, run }) => [action(label, run)]);
    rows.push([backButton, home, nextButton].filter(Boolean));
    const id = await this.a.controls.panel(text, { inline_keyboard: rows }, message, view);
    if (id) this.menu = { id, view, nonce, actions: callbacks, expires: Date.now() + 30 * 60_000 };
    return id;
  }
  async projects(message, requestedPage = 0) {
    const snapshot = await this.a.refreshContext();
    const projects = this.a.projects;
    const pages = Math.max(1, Math.ceil(projects.length / pageSize));
    const page = Math.min(requestedPage, pages - 1);
    const actions = projects.slice(page * pageSize, (page + 1) * pageSize)
      .map(project => ({ label: this.safe(project.name, 70), run: msg => this.list(project.id, msg, page) }));
    const recent = [];
    if (!page && snapshot?.status === 'fresh') {
      const excluded = new Set(this.a.desktop?.excludeThreadIds?.() || []);
      for (const thread of snapshot.recent || []) {
        if (!thread.id || !thread.cwd || excluded.has(thread.id)) continue;
        const project = projectForChat(projects, thread.cwd);
        if (!project) continue;
        excluded.add(thread.id);
        const label = '↩ ' + this.safe(project.name, 18) + ' · ' + this.safe(thread.name || 'Untitled chat', 32);
        recent.push({ label, run: msg => this.openChat(project.id, thread, msg, page) });
        if (recent.length === 3) break;
      }
    }
    const hint = !projects.length ? 'No projects available. Check Connection in More.' :
      recent.length ? 'Continue a recent chat (↩) or choose a project.' : 'Choose a project.';
    return this.panel(`Chats${pages > 1 ? ` · ${page + 1}/${pages}` : ''}\n\n${hint}`,
      message, 'browse', [...recent, ...actions], {
        back: page > 0 ? msg => this.projects(msg, page - 1) : undefined,
        next: page + 1 < pages ? msg => this.projects(msg, page + 1) : undefined
      });
  }
  async list(projectId, message, projectPage, cursor, earlier = []) {
    const project = this.a.projects.find(p => p.id === projectId);
    if (!project) return this.projects(message, projectPage);
    const back = earlier.length ? msg => this.list(projectId, msg, projectPage, earlier.at(-1), earlier.slice(0, -1)) :
      msg => this.projects(msg, projectPage);
    let page;
    try {
      page = await this.a.rpc.call('thread/list', {
        cwd: project.roots, limit: pageSize, sortKey: 'updated_at', useStateDbOnly: true,
        ...(cursor ? { cursor } : {})
      });
    } catch {
      return this.panel(`${this.safe(project.name, 100)} · Chats\n\nCodex could not load this project’s chats. Try again.`,
        message, 'chat-list', [{ label: 'Retry', run: msg => this.list(projectId, msg, projectPage, cursor, earlier) }], { back });
    }
    const owned = new Set(this.a.desktop?.excludeThreadIds?.() || []);
    const actions = (page.data || []).filter(thread => thread.id && thread.cwd && !owned.has(thread.id) &&
      projectForChat(this.a.projects, thread.cwd, thread.projectId)?.id === projectId)
      .map(thread => {
        const updated = updatedLabel(thread.updatedAt);
        return { label: this.safe(thread.name || thread.title || thread.preview || 'Untitled chat', updated ? 50 : 72) +
          (updated ? ' · ' + updated : ''), run: msg => this.openChat(projectId, thread, msg, projectPage, cursor, earlier) };
      });
    const hasChats = actions.length > 0;
    actions.push({ label: 'Message the project', run: msg => this.selectProject(projectId, msg) });
    return this.panel(`${this.safe(project.name, 100)} · Chats\n\n${hasChats ? 'Choose a chat to continue it.' : 'No desktop chats on this page.'}`,
      message, 'chat-list', actions, { back,
        next: page.nextCursor ? msg => this.list(projectId, msg, projectPage, page.nextCursor, [...earlier, cursor]) : undefined
      });
  }
  selectProject(projectId, message) {
    if (!this.a.projects.some(project => project.id === projectId)) return this.projects(message);
    this.data.selectedProjectId = projectId;
    delete this.data.generalDestination;
    this.a.store.save();
    return this.a.controls.open('home', message);
  }
  async openChat(projectId, thread, message, projectPage, cursor, earlier, previousTranscript) {
    const project = this.a.projects.find(p => p.id === projectId);
    if (!project) return this.projects(message);
    const back = msg => {
      if (this.data.activeChat) {
        delete this.data.activeChat;
        this.a.store.save();
      }
      return earlier ? this.list(projectId, msg, projectPage, cursor, earlier) : this.projects(msg, projectPage);
    };
    const title = this.safe(thread.name || thread.title || thread.preview || 'Untitled chat', 100);
    const prompt = 'Type below to message this chat.';
    let history;
    try {
      history = await this.a.desktop?.tools.read(thread.id, 'local', { turnLimit: 3 });
      if (history?.thread?.id !== thread.id || (history.thread.hostId && history.thread.hostId !== 'local') ||
          projectForChat(this.a.projects, history.thread.cwd, history.thread.projectId)?.id !== projectId ||
          this.a.desktop.excludeThreadIds().includes(thread.id)) throw new Error('Chat unavailable');
    } catch {
      const retry = { label: 'Retry', run: msg => this.openChat(projectId, thread, msg, projectPage, cursor, earlier, previousTranscript) };
      const text = previousTranscript ?
        previousTranscript + '\n\n' + this.a.controls.replyDestinationText(prompt) + '\n\nCould not refresh recent messages.' :
        `${this.safe(project.name, 100)}\n${title}\n\nCould not open this chat. Tap Retry or Home.`;
      return this.panel(text, message, 'chat-active', [retry], { back });
    }
    const label = this.safe(project.name, 100) + ' · ' + title;
    const excerpts = (history.turns || []).slice(0, 3).reverse().flatMap(({ items = [] }) => {
      const prompt = items.findLast(item => item.type === 'userMessage')?.content?.filter(x => x.type === 'text').map(x => x.text).join('\n')
        .replace(/^Owner replied in Telegram \[request [^\]\n]+\] in this conversation:\n\n/, '')
        .replace(/^Owner replied in Telegram \[request [^\]\n]+\] to this earlier \w+ from this conversation:\n<quoted_context>[\s\S]*?<\/quoted_context>\n\nHis new message:\n/, '');
      const answer = items.findLast(item => item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer'))?.text;
      const scheduled = /^(?:Automation(?: ID)?:|<(?:automation_context|heartbeat)(?:\s|>))/.test(prompt?.trim() || '');
      return [scheduled ? 'Scheduled Codex run' : prompt && 'You\n' + this.safe(prompt, 220),
        answer && 'Codex\n' + this.safe(answer, 340)].filter(Boolean);
    });
    const body = excerpts.length ? 'Recent messages\n\n' + excerpts.join('\n\n') : 'This chat has no recent text to preview.';
    const updated = updatedLabel(history.thread.updatedAt || thread.updatedAt);
    const transcript = label + (updated ? '\nUpdated ' + updated : '') + '\n\n' + body;
    const destination = previousTranscript ? this.a.controls.replyDestinationText(prompt) : prompt;
    const refresh = { label: 'Refresh', run: msg => this.openChat(projectId, thread, msg, projectPage, cursor, earlier, transcript) };
    const id = await this.panel(transcript + '\n\n' + destination, message, 'chat-active', [refresh], { back });
    if (!previousTranscript && id && !this.a.controls.inbox.data.panels[id]?.dismissedAt) {
      this.a.controls.clearReplyDestination();
      this.data.activeChat = { threadId: thread.id, hostId: 'local', kind: 'chat', projectId, label, panelId: id };
      this.a.store.save();
    }
    return id;
  }
  async choose(q) {
    const match = /^browse:([0-9a-f]{16}):(\d+)$/.exec(String(q.data));
    const menu = this.menu;
    const panel = this.a.controls.inbox.data.panels[String(q.message?.message_id)];
    const action = match && menu?.nonce === match[1] && menu.id === q.message?.message_id &&
      panel?.view === menu.view && !panel.dismissedAt && Date.now() < menu.expires && menu.actions[Number(match[2])];
    if (!action) return this.a.controls.confirm(q, 'This chat menu expired. Open /chats again.');
    this.menu = undefined;
    this.a.controls.acknowledge(q);
    return action(q.message);
  }
}
