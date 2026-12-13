import { randomBytes } from 'node:crypto';
import { redact } from './core.mjs';
import { projectForChat, resolveChatMembership } from './projects.mjs';
import { displayMessage } from './presentation.mjs';

const home = { text: 'Home', callback_data: 'ctl:home' };
const pageSize = 6;

// Keep short folder names together. A long name gets the full Telegram row.
export function projectRows(buttons) {
  const rows = [];
  for (let i = 0; i < buttons.length; i++) {
    const row = [buttons[i]];
    if (buttons[i].text.length <= 13 && buttons[i + 1]?.text.length <= 13) row.push(buttons[++i]);
    rows.push(row);
  }
  return rows;
}

const chatDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
});

function updatedLabel(value) {
  if (!value) return '';
  const instant = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isFinite(instant.getTime()) ? chatDate.format(instant) : '';
}

function promptText(item, requests, senders) {
  let text;
  if (item.type === 'userMessage') {
    text = item.content?.filter(x => x.type === 'text').map(x => x.text).join('\n');
  } else {
    // The app stores a Telegram reply as a tool result. Never render an
    // arbitrary tool's output or an incomplete, unattributed relay.
    if (!requests.length || item.type !== 'functionCallOutput' || item.namespace !== 'codex_app' ||
        item.name !== 'send_message_to_thread' || typeof item.output?.text !== 'string') return;
    const envelope = /^<codex_delegation>\s*<source_thread_id>([^<]+)<\/source_thread_id>\s*<input>\s*([\s\S]*?)\s*<\/input>\s*<\/codex_delegation>\s*$/.exec(item.output.text);
    if (!envelope || !senders.has(envelope[1]) || !requests.some(r => envelope[2].startsWith(r.requestMarker))) return;
    text = envelope[2].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  }
  if (!text?.startsWith('Owner replied in Telegram [request ')) return item.type === 'userMessage' ? text : undefined;
  const body = /^Owner replied in Telegram \[request [^\]\n]+\] (?:in this conversation:\n\n|to this earlier \w+ from this conversation:\n<quoted_context>[\s\S]*<\/quoted_context>\n\nHis new message:\n)([\s\S]*)$/.exec(text);
  return body?.[1].split('\n\nImages attached through Telegram are saved locally on this computer.')[0].trim();
}

export class ChatBrowser {
  constructor(assistant) { this.a = assistant; }
  get data() { return this.a.store.data; }
  resolveThreads(threads) {
    return resolveChatMembership(this.a.projects, threads, () => this.a.desktop.tools.list());
  }
  safe(text, limit) {
    const clean = redact(String(text || '').trim(), [this.a.telegram.token]);
    return clean.length > limit ? clean.slice(0, limit - 1).trimEnd() + '…' : clean;
  }
  recentLabel(project, thread) {
    // Keep distinguishing suffixes visible, especially for installed copies.
    const name = this.safe(project.name, 100);
    const suffix = name.match(/ \([^()]{1,12}\)$/)?.[0];
    const folder = name.length <= 24 ? name : suffix ? this.safe(name.slice(0, -suffix.length), 22 - suffix.length) + suffix :
      this.safe(name, 12) + name.slice(-10);
    const title = this.safe(thread.name || thread.title || 'Untitled chat', 37 - folder.length);
    return folder + ' · ' + title;
  }
  chatActions(entries, limit, open) {
    // Compare the visible labels after truncation. Never use titles as routes.
    const used = new Set(['Back', 'Home', 'Next', 'Previous', 'Check older', 'Message the project']);
    const duplicates = entries.filter(({ label }) =>
      used.has(label) || entries.filter(e => e.label === label).length > 1);
    for (const entry of entries) if (!duplicates.includes(entry)) used.add(entry.label);
    return entries.map((entry, index) => {
      const { thread, label } = entry;
      if (!duplicates.includes(entry)) return { label, run: msg => open(entry, thread, msg) };
      const [date, time] = updatedLabel(thread.updatedAt).split(', ');
      const sameDay = duplicates.some(other => other !== entry && other.label === label &&
        updatedLabel(other.thread.updatedAt).split(', ')[0] === date);
      const when = sameDay ? time : date;
      let suffix = when ? ' · ' + when : '';
      const format = () => this.safe(label, limit - suffix.length) + suffix;
      let number = index + 1;
      while (!suffix || used.has(format())) suffix = ' · #' + number++;
      const text = format();
      used.add(text);
      return { label: text, run: msg => open(entry, { ...thread, menuSuffix: suffix }, msg) };
    });
  }
  async panel(text, message, view, actions = [], { back, previous, next, nextLabel = 'Next', tabs, folders } = {}) {
    const nonce = randomBytes(8).toString('hex');
    const callbacks = [];
    const action = (label, run) => {
      const index = callbacks.push(run) - 1;
      return { text: label, callback_data: `browse:${nonce}:${index}` };
    };
    const backButton = back && action('Back', back), nextButton = next && action(nextLabel, next);
    const previousButton = previous && action('Previous', previous);
    const buttons = actions.map(({ label, run }) => action(label, run));
    const rows = view === 'chat-active' ? [] : folders ? projectRows(buttons) : buttons.map(button => [button]);
    if (tabs) rows.unshift(tabs.map(({ label, run }) => action(label, run)));
    if (view === 'chat-active') rows.push([backButton, ...buttons, home]);
    else if (back && previous) rows.push([previousButton, nextButton].filter(Boolean), [backButton, home]);
    else rows.push([backButton || previousButton, home, nextButton].filter(Boolean));
    const id = await this.a.controls.panel(text, { inline_keyboard: rows }, message, view);
    if (id) this.menu = { id, view, nonce, actions: callbacks, expires: Date.now() + 30 * 60_000 };
    return id;
  }
  async projects(message, requestedPage = 0, tab) {
    const snapshot = await this.a.refreshContext();
    const projects = this.a.projects;
    const recent = [];
    if (tab !== 'projects' && snapshot?.status === 'fresh') {
      const excluded = new Set(this.a.desktop?.excludeThreadIds?.() || []);
      for (const thread of await this.resolveThreads(snapshot.recent || [])) {
        if (!thread.id || !thread.cwd || excluded.has(thread.id)) continue;
        const project = projectForChat(projects, thread.cwd, thread.projectId, thread.id);
        if (!project) continue;
        excluded.add(thread.id);
        recent.push({ project, thread });
      }
    }
    const showRecent = tab === 'recent' || (!tab && recent.length > 0);
    const active = showRecent ? 'recent' : 'projects';
    const entries = showRecent ? recent : projects;
    const pages = Math.max(1, Math.ceil(entries.length / pageSize));
    const page = Math.min(requestedPage, pages - 1);
    const visible = entries.slice(page * pageSize, (page + 1) * pageSize);
    const actions = showRecent ? this.chatActions(visible.map(({ project, thread }) =>
      ({ project, thread, label: this.recentLabel(project, thread) })), 40,
      ({ project }, thread, msg) => this.openChat(project.id, thread, msg, page)) :
      visible.map(entry => ({ label: this.safe(entry.name, 70), run: msg => this.list(entry.id, msg, page) }));
    const tabs = [{ label: 'Recent', id: 'recent' }, { label: 'By project', id: 'projects' }].map(({ label, id }) => ({
      label: (id === active ? '✓ ' : '') + label,
      run: msg => this.projects(msg, id === active ? page : 0, id)
    }));
    const hint = !projects.length ? 'No projects available. Check Connection in More.' :
      !showRecent ? 'Tap a project' : recent.length ? 'Tap a chat' :
      snapshot?.status === 'stale' ? 'Recent chats are unavailable. Try By project.' : 'No recent chats. Tap By project.';
    return this.panel(`Chats${pages > 1 ? ` · ${page + 1}/${pages}` : ''}  ›  ${hint}`,
      message, 'browse', actions, { tabs, folders: !showRecent,
        previous: page > 0 ? msg => this.projects(msg, page - 1, active) : undefined,
        next: page + 1 < pages ? msg => this.projects(msg, page + 1, active) : undefined
      });
  }
  async projectChatPage(project, start) {
    // A folder can also contain managed threads and other projects' chats.
    // Page the verified rows, keeping only lightweight metadata for the next tap.
    const seen = new Set(this.a.desktop?.excludeThreadIds?.() || []);
    const visible = [];
    let catalog;
    const collect = async rows => {
      const threads = await resolveChatMembership(this.a.projects, rows, () => catalog ??= this.a.desktop.tools.list());
      for (const [index, thread] of threads.entries()) {
        const { id, cwd, hostId, projectId } = thread;
        if (!id || !cwd || seen.has(id) || (hostId && hostId !== 'local') ||
            projectForChat(this.a.projects, cwd, projectId, id)?.id !== project.id) continue;
        seen.add(id);
        // Resolve catalog-only assignments again if the user goes to another page.
        visible.push({ id, cwd, hostId, projectId: rows[index].projectId, updatedAt: thread.updatedAt,
          name: this.safe(thread.name || thread.title || thread.preview || 'Untitled chat', 100) });
      }
    };
    let cursor = start?.cursor;
    if (start?.rest) await collect(start.rest);
    // Look ahead for a seventh chat. Bound work for large shared folders.
    const visited = new Set();
    while (visited.size < 3 && visible.length <= pageSize && (!start || cursor)) {
      visited.add(cursor);
      const page = await this.a.rpc.call('thread/list', {
        cwd: project.roots, limit: 50, sortKey: 'updated_at', useStateDbOnly: true,
        ...(cursor ? { cursor } : {})
      });
      await collect(page.data || []);
      cursor = visited.has(page.nextCursor) ? undefined : page.nextCursor;
      if (!cursor) break;
    }
    const rest = visible.slice(pageSize);
    return { chats: visible.slice(0, pageSize), next: rest.length || cursor ? { rest, cursor } : undefined };
  }
  async list(projectId, message, projectPage, cursor, earlier = []) {
    const project = this.a.projects.find(p => p.id === projectId);
    if (!project) return this.projects(message, projectPage, 'projects');
    const back = msg => this.projects(msg, projectPage, 'projects');
    const previous = earlier.length ? msg => this.list(projectId, msg, projectPage, earlier.at(-1), earlier.slice(0, -1)) : undefined;
    let page;
    try {
      page = await this.projectChatPage(project, cursor);
    } catch {
      return this.panel(`${this.safe(project.name, 100)} · Chats\n\nCodex could not load this project’s chats. Try again.`,
        message, 'chat-list', [{ label: 'Retry', run: msg => this.list(projectId, msg, projectPage, cursor, earlier) }], { back, previous });
    }
    const actions = this.chatActions(page.chats.map(thread =>
      ({ thread, label: this.safe(thread.name || 'Untitled chat', 56) })), 56,
      (_, thread, msg) => this.openChat(projectId, thread, msg, projectPage, cursor, earlier));
    const hasChats = actions.length > 0;
    actions.push({ label: 'Message the project', run: msg => this.selectProject(projectId, msg) });
    const hint = hasChats ? 'Tap a chat' :
      page.next ? 'No matches here. Check older chats.' : earlier.length ? 'No older chats. Tap Previous.' : 'No chats yet. Tap below to start.';
    return this.panel(`${this.safe(project.name, 100)}${hasChats ? '' : ' · Chats'}${earlier.length ? ' · Page ' + (earlier.length + 1) : ''}  ›  ${hint}`,
      message, 'chat-list', actions, { back, previous, nextLabel: page.next?.rest.length ? 'Next' : 'Check older',
        next: page.next ? msg => this.list(projectId, msg, projectPage, page.next, [...earlier, cursor]) : undefined
      });
  }
  selectProject(projectId, message) {
    if (!this.a.projects.some(project => project.id === projectId)) return this.projects(message);
    this.data.selectedProjectId = projectId;
    delete this.data.generalDestination;
    this.a.store.save();
    return this.a.controls.open('home', message);
  }
  async latestPrompt(threadId, turn, requests) {
    const senders = new Set([this.data.coordinator, ...(this.data.coordinatorHistory || [])]);
    const find = items => {
      for (let i = items.length - 1; i >= 0; i--) {
        const text = promptText(items[i], requests, senders);
        if (text !== undefined) return text;
      }
    };
    let prompt = find(turn.items || []);
    let cursor = turn.nextItemCursor;
    // Busy turns can fill the first page with tool activity. Only look back
    // inside the verified current turn, and keep the preview usable on failure.
    for (let page = 0; prompt === undefined && turn.id && cursor && page < 2; page++) {
      let older;
      try { older = await this.a.desktop.tools.readItems(threadId, 'local', cursor, { includeOutputs: requests.length > 0 }); }
      catch { break; }
      if (older?.threadId !== threadId || older.turnId !== turn.id || (older.hostId && older.hostId !== 'local') || !Array.isArray(older.items)) break;
      prompt = find(older.items);
      if (cursor === older.nextItemCursor) break;
      cursor = older.nextItemCursor;
    }
    return prompt;
  }
  async openChat(projectId, thread, message, projectPage, cursor, earlier, previousTranscript, expanded = false) {
    const project = this.a.projects.find(p => p.id === projectId);
    const pauseChat = () => {
      if (this.data.activeChat && this.data.activeChat.panelId === message?.message_id) {
        delete this.data.activeChat;
        this.a.store.save();
      }
    };
    if (!project) { pauseChat(); return this.projects(message); }
    const back = msg => {
      this.a.controls.clearReplyDestination();
      if (this.data.activeChat) {
        delete this.data.activeChat;
        this.a.store.save();
      }
      return earlier ? this.list(projectId, msg, projectPage, cursor, earlier) : this.projects(msg, projectPage, 'recent');
    };
    const title = this.safe(thread.name || thread.title || thread.preview || 'Untitled chat', 100);
    const prompt = '✎ Type now to reply';
    const submitted = Object.values(this.data.desktopSubmissions || {}).filter(r =>
      r.threadId === thread.id && r.status === 'submitted' && r.resultTurnId && r.requestMarker);
    let history, readCompleted = false;
    try {
      history = await this.a.desktop?.tools.read(thread.id, 'local', { turnLimit: 3,
        ...(submitted.length ? { includeOutputs: true, maxOutputCharsPerItem: 4000 } : {}) });
      readCompleted = true;
      const [current] = await this.resolveThreads([history?.thread]);
      if (history?.thread?.id !== thread.id || (history.thread.hostId && history.thread.hostId !== 'local') ||
          projectForChat(this.a.projects, current.cwd, current.projectId, thread.id)?.id !== projectId ||
          this.a.desktop.excludeThreadIds().includes(thread.id)) throw new Error('Chat unavailable');
    } catch {
      const retry = { label: 'Retry', run: msg => this.openChat(projectId, thread, msg, projectPage, cursor, earlier, previousTranscript, expanded) };
      // Keep the last confirmed conversation during a temporary read outage.
      // The unavailable panel blocks plain messages but preserves explicit replies.
      const active = this.data.activeChat;
      if (!readCompleted && previousTranscript && active?.threadId === thread.id &&
          active.projectId === projectId && active.panelId === message?.message_id) {
        const text = [previousTranscript, this.a.controls.replyDestinationText(''),
          'Could not refresh. Tap Retry before typing in this chat.'].filter(Boolean).join('\n\n');
        return this.panel(text, message, 'chat-unavailable', [retry], { back });
      }
      pauseChat();
      const error = previousTranscript ? 'Could not verify this chat. Tap Retry or Home.' : 'Could not open this chat. Tap Retry or Home.';
      const text = [this.safe(project.name, 100) + ' · ' + title, error, this.a.controls.replyDestinationText('')].filter(Boolean).join('\n\n');
      return this.panel(text, message, 'chat-unavailable', [retry], { back });
    }
    const label = this.safe(project.name, 100) + ' · ' + title;
    const turns = (history.turns || []).slice(0, 3);
    const exchanges = [];
    const formatExchange = async (turn, index) => {
      const { items = [], status } = turn;
      const prompt = await this.latestPrompt(thread.id, turn, submitted.filter(r => r.resultTurnId === turn.id));
      const answer = items.findLast(item => item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer'))?.text;
      const scheduled = /^(?:Automation(?: ID)?:|<(?:automation_context|heartbeat)(?:\s|>))/.test(prompt?.trim() || '');
      const question = !scheduled && prompt && this.safe(prompt, 220);
      const response = answer && this.safe(displayMessage(answer), 340);
      const format = (text, limit) => limit ? this.safe(text.replace(/\s+/g, ' '), limit) : text;
      const exchange = compact => [scheduled ? 'Scheduled Codex run' : question && 'You · ' + format(question, compact && 110),
        response ? 'Codex · ' + format(response, compact && 200) :
          status === 'inProgress' && 'Codex is working…'].filter(Boolean).join('\n\n') ||
        (!index && 'No text to preview for the latest turn.');
      return { full: exchange(false), latest: exchange(true) };
    };
    const updated = updatedLabel(history.thread.updatedAt || thread.updatedAt);
    const render = async (msg, showEarlier, opening = false) => {
      const count = showEarlier ? turns.length : Math.min(1, turns.length);
      for (let i = exchanges.length; i < count; i++) exchanges.push(await formatExchange(turns[i], i));
      const body = showEarlier ? exchanges.map(item => item.full).filter(Boolean).reverse().join('\n\n') : exchanges[0]?.latest;
      // Telegram anchors long edited messages at the bottom of the chat.
      const suffix = thread.menuSuffix || '';
      // The full timestamp replaces a date or time, but cannot distinguish a tie.
      const heading = showEarlier && updated
        ? label + (suffix.startsWith(' · #') ? suffix : '') + '\n' + updated
        : label + suffix;
      const transcript = (showEarlier ? [body, heading] : [heading, body]).filter(Boolean).join('\n\n');
      const actions = [];
      if (turns.length > 1 || exchanges[0]?.latest !== exchanges[0]?.full) actions.push({
        label: turns.length > 1 ? (showEarlier ? 'Latest' : 'Earlier') : (showEarlier ? 'Less' : 'Expand'),
        run: target => render(target, !showEarlier) });
      actions.push({ label: 'Refresh',
        run: target => this.openChat(projectId, thread, target, projectPage, cursor, earlier, transcript, showEarlier) });
      const destination = opening ? prompt : this.a.controls.replyDestinationText(prompt);
      return this.panel(transcript + '\n\n' + destination, msg, 'chat-active', actions, { back });
    };
    const id = await render(message, expanded, !previousTranscript);
    if (id && !this.a.controls.inbox.data.panels[id]?.dismissedAt) {
      if (!previousTranscript) this.a.controls.clearReplyDestination();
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
    // A side menu such as Running can be open alongside this chat. When
    // returning to the browser, its visible selection must govern typing.
    const controls = this.a.controls;
    const previous = controls.inbox.data.homePanelId;
    const id = await action(q.message);
    if (previous !== String(id) && previous === controls.inbox.data.homePanelId)
      controls.activatePanel(id, [previous]);
    return id;
  }
}
