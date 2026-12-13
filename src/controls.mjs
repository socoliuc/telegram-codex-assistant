import { Inbox, isOpen, isVisible, needsAttention, short } from './inbox.mjs';
import { cleanupNotification, cleanupPanel, indexReplyIds, notificationIds } from './notification-cleanup.mjs';
import { redact, splitText } from './core.mjs';
import { alertBody, alertHeading, alertPreview, displayMessage, formatJobs } from './presentation.mjs';
import { projectForChat } from './projects.mjs';
import { randomBytes } from 'node:crypto';
import { Housekeeping } from './housekeeping.mjs';
import { ChatHistory } from './chat-history.mjs';
import { ActivityGate } from './activity.mjs';
import { questionChoices, choiceRevision } from './choices.mjs';
import { imageReferences, prepareImages, renderAttachedImages } from './outgoing-images.mjs';

const button = (text, action) => ({ text, callback_data: 'ctl:' + action });
const homeButton = button('Home', 'home');
const inboxPageSize = 3;
const mediaDeliveryNote = item => ({
  unknown: '\n\nImage delivery is unconfirmed; it has not been retried.',
  partial: '\n\nOpen the original reply in Codex for the remaining images.'
})[item.mediaDelivery?.status] || '';
const moreButton = button('‹ More', 'more');

export const unconfirmedReply = 'awaiting-details-delivery';

export class Controls {
  constructor(assistant) {
    this.a = assistant; this.inbox = new Inbox(assistant.store);
    this.inbox.recoverBridge();
    this.cleaning = new Map();
    this.panelEdits = new Map();
    this.housekeeping = new Housekeeping(this);
    this.history = new ChatHistory(assistant.store, () => this.inbox.now());
    this.activity = new ActivityGate(this.inbox);
    this.preparingClaims = new Set();
    this.pendingDeliveries = new Set();
    this.activity.beforeModeChange = () => this.retireAutomaticCompletions();
    this.openSerial = Promise.resolve();
  }
  get store() { return this.a.store; }
  forDisplay(item) {
    const origin = item.verifiedOrigin || item.route?.origin || (item.route?.reportedProjectId && {
      projectId: item.route.reportedProjectId, cwd: item.route.imageRoots?.[0] });
    const cwd = origin?.cwd || item.route?.imageRoots?.[0], split = item.label?.indexOf(' · ') ?? -1;
    if (item.source !== 'desktop' || !cwd || split < 0) return item;
    const project = projectForChat(this.a.projects, cwd, origin?.projectId, item.route?.threadId);
    const needsOrigin = !origin && project?.id !== (item.route.projectId || undefined);
    const name = needsOrigin ? 'Project unverified' : project?.name || 'General';
    const displayLabel = redact(name + item.label.slice(split), [this.a.telegram.token]);
    const allowedImageRoots = needsOrigin ? [] : [...new Set([cwd, ...(project?.roots || [])])];
    return { ...item, displayLabel, needsOrigin, allowedImageRoots };
  }
  async verifyLegacyOrigins(items) {
    // Only owner-opened lists and Details can request metadata for a conflicting legacy label.
    // Background refreshes and proactive notifications must never widen the monitor's read budget.
    const needing = items.filter(item => this.forDisplay(item).needsOrigin);
    const ids = [...new Set(needing.map(item => item.route.threadId).filter(Boolean))];
    for (const id of ids) {
      try {
        const { thread } = await this.a.desktop.tools.read(id, 'local', { turnLimit: 1 });
        if (thread?.id !== id || !thread.cwd) continue;
        for (const item of needing.filter(x => x.route.threadId === id)) {
          item.verifiedOrigin = { cwd: thread.cwd, projectId: thread.projectId || null };
        }
        this.store.save();
      } catch { /* An unavailable source keeps the neutral label and cannot add media roots. */ }
    }
  }
  help(text) { return this.housekeeping.notice(text); }
  receipt(text) { return this.housekeeping.notice(text, { clearAfterMs: 5000 }); }
  acknowledge(q, text) {
    // The client spinner can expire independently of the actual action.
    void this.a.telegram.call('answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text } : {}) }).catch(() => {});
  }
  async confirm(q, text) {
    try { await this.a.telegram.call('answerCallbackQuery', { callback_query_id: q.id,
      text: short(redact(text, [this.a.telegram.token]), 190) }); }
    catch { try { await this.help(text); } catch {} }
  }
  activePanel() {
    const panels = this.inbox.data.panels;
    const valid = id => panels[id] && !panels[id].dismissedAt && panels[id].view !== 'digest';
    const id = valid(this.inbox.data.homePanelId) ? this.inbox.data.homePanelId : Object.keys(panels).reverse().find(valid);
    return id ? { message_id: Number(id) } : undefined;
  }
  isBotMessage(message) {
    const botId = Number(String(this.a.telegram.token).split(':')[0]);
    return Boolean(botId && message?.from?.id === botId && message.from.is_bot &&
      message.chat?.id === this.store.data.owner.chatId && message.chat?.type === 'private' &&
      !message.forward_origin && !message.forward_from && !message.sender_chat);
  }
  open(view = 'home', message, afterMessageId = 0, sourceId = message?.message_id) {
    const routing = view === 'general' || view === 'auto';
    const leavingChat = routing || ['home', 'browse'].includes(view);
    const previousChat = leavingChat && this.store.data.activeChat;
    if (leavingChat) this.clearReplyDestination();
    if (previousChat || routing) {
      delete this.store.data.activeChat;
      if (routing) {
        if (view === 'general') this.store.data.generalDestination = true;
        else delete this.store.data.generalDestination;
        this.store.data.selectedProjectId = null;
        delete this.store.data.projectPicker;
      }
      this.store.save();
    }
    const run = async () => {
      if (sourceId && this.controlRemoved(String(sourceId))) return;
      const explicit = this.inbox.data.panels[String(message?.message_id)];
      let target = explicit && explicit.view !== 'digest' ? message : this.activePanel();
      if (target && this.inbox.data.panels[String(target.message_id)]?.dismissedAt) return;
      const activeChat = this.store.data.activeChat;
      if (activeChat && String(target?.message_id) === String(activeChat.panelId)) target = undefined;
      // Telegram edits stay at their original scroll position. A slash command
      // needs a panel below it, while inline buttons stay on the panel being used.
      const previous = target && target.message_id < afterMessageId ? target.message_id : undefined;
      if (previous) target = undefined;
      const replaced = previousChat ? [previous, previousChat.panelId, this.inbox.data.homePanelId] : [previous];
      const projects = /^projects(?::(\d+))?$/.exec(view);
      const render = () => view === 'browse' ? this.a.chats.projects(target) :
        projects ? this.a.showProjectPicker(target, Number(projects[1] || 0)) :
          this.show(routing ? 'home' : view, target, true);
      let id;
      try { id = await render(); }
      catch (error) {
        if (error.telegramReason !== 'message-missing' || !target) throw error;
        const old = this.inbox.data.panels[String(target.message_id)];
        Object.assign(old, { dismissedAt: this.inbox.now(), expiresAt: 0,
          cleanup: { status: 'missing', handledAt: this.inbox.now() } });
        delete this.inbox.data.homePanelId; this.store.save();
        target = undefined; id = await render();
      }
      this.activatePanel(id, replaced);
      return id;
    };
    return this.queuePanel(run);
  }
  activatePanel(id, replaced) {
    if (!id || this.inbox.data.panels[String(id)]?.dismissedAt) return;
    let changed = this.inbox.data.homePanelId !== String(id);
    this.inbox.data.homePanelId = String(id);
    for (const oldId of new Set(replaced.filter(Boolean).map(String))) {
      const old = this.inbox.data.panels[oldId];
      if (!old || old.dismissedAt || oldId === String(id)) continue;
      old.dismissedAt = this.inbox.now(); old.expiresAt = 0;
      old.cleanup = { sentAt: old.sentAt, deleteRequested: true };
      changed = true;
    }
    if (changed) this.store.save();
  }
  queuePanel(run) {
    const pending = this.openSerial.catch(() => {}).then(run);
    this.openSerial = pending; return pending;
  }
  replyable(item) {
    const job = this.store.data.jobs[item.jobId];
    return Boolean(item.route?.threadId || job?.threadId || job?.projectId || job?.scopeProjectId);
  }
  clearReplyDestination() {
    const id = this.inbox.data.nextReplyMessageId;
    if (id) {
      delete this.inbox.data.nextReplyMessageId;
      this.store.save();
    }
    return id;
  }
  pendingReplyItem() {
    const id = this.inbox.data.nextReplyMessageId;
    return id && Object.values(this.inbox.data.items).find(item => item.notificationMessages?.[id]);
  }
  homeDestination() {
    const { selectedProjectId, generalDestination } = this.store.data;
    if (!selectedProjectId) return generalDestination ? 'General' : 'Auto';
    const project = this.a.projects.find(p => p.id === selectedProjectId);
    return project ? short(redact(project.name, [this.a.telegram.token]), 100) : 'Unavailable project';
  }
  browsingHint() {
    const { panels, homePanelId } = this.inbox.data;
    const panel = panels[homePanelId];
    if (!panel || panel.dismissedAt) return;
    if (panel.view === 'projects') return 'Tap a project first, or tap Home.';
    if (['browse', 'chat-list', 'chat-unavailable'].includes(panel.view) ||
        (panel.view === 'chat-active' && !this.store.data.activeChat))
      return 'Open a chat first, or tap Home.';
  }
  replyDestinationText(fallback) {
    if (this.inbox.data.nextReplyMessageId === unconfirmedReply) return 'Open the reply again, or tap Home.';
    const pending = this.pendingReplyItem();
    if (pending && isVisible(pending)) {
      return 'Next reply goes to ' + short(this.forDisplay(pending).displayLabel || pending.label, 200) + '.';
    }
    if (pending?.kind === 'input') return 'The selected question has closed. Tap Home or open another reply.';
    return fallback;
  }
  buttons(item, { details = false } = {}) {
    if (!isVisible(item)) return { inline_keyboard: [] };
    const rows = [], questions = item.choiceQuestions || [];
    const submitted = item.answerSubmissionId || item.replySentAt;
    if (item.kind === 'input' && isOpen(item) && !item.route?.nativeWaiting && !submitted && !item.nativeAnswerState) {
      const revision = choiceRevision(questions);
      for (const q of questions) {
        if (item.answeredQuestionIndexes?.includes(q.index)) continue;
        const sent = item.choiceSubmissions?.[q.index];
        if (sent) continue;
        for (const [index, option] of q.options.entries()) rows.push([button(
          redact((questions.length > 1 ? `Q${q.index + 1} · ` : '') + option, [this.a.telegram.token]),
          `answer:${item.id}:${revision}:${q.index}:${index}`)]);
      }
    }
    // Question cards contain only the actual answers. Management stays in /menu.
    if (item.kind === 'input') return { inline_keyboard: rows };
    if (!details) rows.push([button(this.replyable(item) && !item.route?.nativeWaiting && item.kind !== 'approval'
      ? 'Open & reply' : 'Details', 'item:' + item.id)]);
    if (needsAttention(item) && isOpen(item) && item.source === 'desktop') rows.push([button('Remind me in 1 hour', 'snooze:' + item.id)]);
    if (!['input', 'approval'].includes(item.kind)) rows.push([button('Review & clear', 'review-clear:' + item.id)]);
    rows.push([homeButton]);
    return { inline_keyboard: rows };
  }
  questionText(item, selected = false) {
    if (item.kind !== 'input' || !item.choiceQuestions?.some(q => q.options.length)) return null;
    item = this.forDisplay(item);
    if (!isOpen(item)) return `${alertHeading(item, 'Question closed')}\n\n${short(item.resolution || 'This question is no longer pending.', 1500)}`;
    const submitted = item.answerSubmissionId || item.replySentAt;
    const questions = item.choiceQuestions.map(q => {
      const selected = item.choiceSubmissions?.[q.index];
      const status = item.answeredQuestionIndexes?.includes(q.index) ? '\nAnswered in Codex.' : selected ?
        `\n${selected.status === 'saved' ? 'Saved' : selected.status === 'submitted' ? 'Sent' : 'Awaiting confirmation'}: ${selected.answer}` : '';
      return `${item.choiceQuestions.length > 1 ? `Q${q.index + 1}. ` : ''}${q.title}${status}`;
    }).join('\n\n');
    const footer = item.nativeAnswerState === 'collected' ? 'Saved. Waiting for the remaining answers before sending to Codex.' :
      ['sending', 'unknown'].includes(item.nativeAnswerState) ? 'Answer delivery is unconfirmed. Check Codex before retrying.' :
      submitted ? 'Your answer was sent. Waiting for Codex to reflect it.' :
        selected ? '✎ Tap an answer or type one reply now. Home cancels.' :
          'Tap an answer or use Telegram’s Reply on this question.';
    const media = mediaDeliveryNote(item);
    const skipped = item.imageSkipped ? `\n\n${item.imageSkipped} ${item.imageSkipped === 1 ? 'image could' : 'images could'} not be attached. See the original reply in Codex.` : '';
    return renderAttachedImages(`${alertHeading(item, submitted ? 'Answer sent' : 'Question')}\n\n${questions}\n\n${footer}${media}${skipped}`, item.mediaDelivery?.sources || []);
  }
  record(item, message, metadata = {}) {
    const { choiceSignature, ...storedMetadata } = metadata;
    const id = String(message.message_id);
    this.history.record(message);
    item.notificationMessages ||= {};
    item.notificationMessages[id] ||= { sentAt: message.date ? message.date * 1000 : this.inbox.now() };
    if (metadata.forceReply) item.notificationMessages[id].forceReply = true;
    if (metadata.fullUpdate) item.notificationMessages[id].fullUpdate = true;
    item.messageIds = [...new Set([...(item.messageIds || []), id])].slice(-20);
    if (item.choiceQuestions?.some(q => q.options.length) && !item.mediaMessageIds?.includes(id)) {
      item.choiceMarkup ||= {};
      item.choiceMarkup[id] = { ...storedMetadata, signature: choiceSignature ?? JSON.stringify([this.buttons(item), this.questionText(item)]) };
    }
    if (item.source === 'desktop') {
      this.store.data.desktopReplies ||= {};
      this.store.data.desktopReplies[id] = item.route;
    } else if (item.questionId) {
      this.store.data.inputReplies ||= {};
      this.store.data.inputReplies[id] = { jobId: item.jobId, questionId: item.questionId };
      if (this.a.pending.has(item.questionKey)) this.a.questionReplies.set(id, { key: item.questionKey, questionId: item.questionId });
    }
    this.store.save();
  }
  suppressOld(item) {
    const automatic = item.automaticCompletion === undefined ? this.activity.mode === 'auto' : item.automaticCompletion === true;
    const activeCompletion = this.activity.completedWhileActive(item, automatic);
    const aged = this.activity.tooOld(item) && (item.kind !== 'completion' || item.automaticCompletion !== false);
    if (!activeCompletion && !aged) return false;
    if (item.kind === 'completion' && item.delivery === 'digest' && !item.digestWindowUsedAt && isVisible(item) && this.inbox.policy(item) !== 'inbox' &&
        Number.isFinite(item.digestAt) && item.digestAt > 0)
      item.retiredDigestAt = Math.min(item.retiredDigestAt || Infinity, item.digestAt);
    item.delivery = 'inbox';
    delete item.deliveryClaim;
    if (activeCompletion) item.presenceSuppressedAt ||= this.inbox.now();
    else item.ageSuppressedAt ||= this.inbox.now();
    this.store.data.notices[item.key] = 'inbox'; this.store.save(); return true;
  }
  retiredDigestDeadline(consumeThrough = 0) {
    let deadline = Infinity;
    // A deadline is valid only while its originating item remains eligible.
    // Older timestamp-only metadata cannot establish that ownership.
    delete this.inbox.data.retiredDigestAt;
    for (const item of Object.values(this.inbox.data.items)) if (Number.isFinite(item.retiredDigestAt) && item.retiredDigestAt > 0) {
      if (item.retiredDigestAt <= consumeThrough || item.digestWindowUsedAt || !isVisible(item) || this.inbox.policy(item) === 'inbox') delete item.retiredDigestAt;
      else deadline = Math.min(deadline, item.retiredDigestAt);
    }
    return Number.isFinite(deadline) ? deadline : 0;
  }
  retireAutomaticCompletions() {
    let marked = false;
    for (const item of Object.values(this.inbox.data.items)) if (item.kind === 'completion' &&
      ['pending', 'held', 'preparing', 'digest'].includes(item.delivery)) {
      if (this.activity.mode === 'auto' && item.source === 'desktop' && !item.route?.direct && item.automaticCompletion === undefined) {
        item.automaticCompletion = true; marked = true;
      }
      const active = this.activity.completedWhileActive(item, item.automaticCompletion === undefined ? this.activity.mode === 'auto' : item.automaticCompletion === true);
      const expiredWindow = item.delivery === 'digest' && item.digestAt <= this.inbox.now() &&
        item.automaticCompletion !== false && this.activity.tooOld(item);
      if (active || expiredWindow) this.suppressOld(item);
    }
    if (marked) this.store.save();
  }
  trackDelivery(item, pending) {
    const tracked = (async () => {
      try { await pending; } catch { /* notify already preserved its uncertain outcome. */ }
      finally {
        this.store.data.notices[item.key] = item.delivery;
        try { this.store.save(); } catch { /* A later store operation can retry persistence. */ }
      }
    })();
    this.pendingDeliveries.add(tracked);
    void tracked.then(() => this.pendingDeliveries.delete(tracked));
  }
  async notify(item, keyboard, onDelivered, { heldRelease = false, reminder = false, onPreparing } = {}) {
    this.activity.refresh();
    if (item.source === 'desktop' && item.kind === 'completion' && item.automaticCompletion === undefined) {
      if (this.activity.mode === 'auto' && !item.route?.direct) item.automaticCompletion = true;
      else if (this.activity.mode === 'always' || item.route?.direct) item.automaticCompletion = false;
    }
    if (this.suppressOld(item)) return;
    if (item.nativePriorityDeferred || this.activity.blocks(item)) {
      item.delivery = 'held'; item.heldAt ||= this.inbox.now(); this.store.save(); return;
    }
    const policy = this.inbox.policy(item);
    if (['digest', 'inbox'].includes(policy)) {
      item.delivery = policy; item.digestAt = this.inbox.now() + 60 * 60_000; this.store.save(); return;
    }
    const preparing = (this.activity.mode === 'auto' || item.automaticCompletion) && item.source === 'desktop' && !item.route?.direct;
    if (preparing && this.preparingClaims.size >= 4) {
      item.delivery = 'held'; item.heldAt ||= this.inbox.now();
      this.store.data.notices[item.key] = 'held'; this.store.save(); return;
    }
    const claim = randomBytes(8).toString('hex');
    item.deliveryClaim = claim;
    item.delivery = preparing ? 'preparing' : 'sending';
    this.store.data.notices[item.key] = item.delivery; this.store.save();
    this.preparingClaims.add(claim);
    const automaticCompletion = item.automaticCompletion;
    let recoverable = item.delivery === 'preparing', sendAttempted = false;
    const brief = item.source === 'desktop' && !needsAttention(item) && this.inbox.data.settings.detail === 'brief';
    try {
      if (recoverable) onPreparing?.();
      await this.sendItem(item, '', keyboard || this.buttons(item), (message, metadata) => {
        this.record(item, message, metadata); onDelivered?.(message);
      }, { silent: policy === 'silent', brief, proactive: true, heldRelease, reminder, claim,
        automatic: this.activity.mode === 'auto' || item.automaticCompletion === true,
        onPreparing: () => { recoverable = true; onPreparing?.(); }, onAttempt: () => { sendAttempted = true; } });
      if (item.deliveryClaim === claim && item.delivery === 'sending') item.delivery = 'delivered';
    } catch (e) {
      if (item.deliveryClaim === claim) {
        item.delivery = recoverable && !sendAttempted ? 'preparing' : 'unknown';
        if (recoverable && !sendAttempted && automaticCompletion !== undefined) item.automaticCompletion = automaticCompletion;
        this.store.data.notices[item.key] = item.delivery;
      }
      throw e;
    }
    finally { this.preparingClaims.delete(claim); this.store.save(); }
  }
  async item(id, originId) {
    this.clearReplyDestination();
    const item = this.inbox.get(id);
    if (!item) return this.a.send('That inbox item is no longer available. Open /inbox for current requests.');
    if (!isVisible(item)) return this.open(needsAttention(item) ? 'attention:0' : 'updates:0');
    // Details are new, immutable reply targets. Never edit a menu into a
    // different conversation while leaving an old reply route on its message.
    // An explicit attempt also retires held delivery. Persist its claim before
    // awaiting Telegram so catch-up cannot replay a successful or uncertain send.
    const held = ['held', 'preparing'].includes(item.delivery) || (item.delivery === 'sending' && item.deliveryClaim);
    const claim = held ? randomBytes(8).toString('hex') : null;
    if (held) { item.deliveryClaim = claim; item.delivery = 'sending'; this.store.data.notices[item.key] = 'sending'; this.store.save(); }
    try {
      if (this.forDisplay(item).needsOrigin) {
        await this.verifyLegacyOrigins([item]);
        if (!isVisible(item)) {
          if (held && item.deliveryClaim === claim) item.delivery = 'inbox';
          return this.open(needsAttention(item) ? 'attention:0' : 'updates:0');
        }
      }
      let keyboard = this.buttons(item, { details: true });
      const native = item.questionKey && this.a.pending.get(item.questionKey);
      if (item.kind === 'approval' && native) keyboard = { inline_keyboard: [[
        { text: 'Approve once', callback_data: 'approve:' + item.questionKey },
        { text: 'Decline', callback_data: 'decline:' + item.questionKey }], [homeButton]] };
      // A native ForceReply remains in the Telegram composer after Home.
      // Bind the next plain message to the delivered Details card instead.
      const selectReply = this.replyable(item) && item.kind !== 'approval' && !item.route?.nativeWaiting &&
        !item.answerSubmissionId && !item.replySentAt && !item.nativeAnswerState;
      if (selectReply && item.kind === 'input') keyboard = { inline_keyboard: [...keyboard.inline_keyboard, [homeButton]] };
      const status = (!isOpen(item) ? '\n\n' + (item.resolution || 'Marked reviewed.') : item.replySentAt ? '\n\nYour reply was sent. Waiting for Codex to reflect the result.' : '') +
        (!this.replyable(item) ? '\n\nNo conversation was created for this task. Inspect /status and choose its project before sending a fresh instruction.' : '');
      let selectFirst = selectReply;
      if (selectReply) {
        this.inbox.data.nextReplyMessageId = unconfirmedReply;
        this.store.save();
      }
      const record = (message, metadata) => {
        if (selectFirst) {
          this.inbox.data.nextReplyMessageId = String(message.message_id);
          selectFirst = false;
        }
        this.record(item, message, metadata);
      };
      // When the whole update is already visible, quote it instead of posting
      // the same result twice. A brief alert or Inbox row still opens full text.
      if (selectReply && item.kind === 'completion' && item.notificationMessages?.[originId]?.fullUpdate) {
        const label = this.forDisplay(item).displayLabel || item.label || 'General';
        await this.a.send(short(label, 200) + '\n\n✎ Type one reply now. Home cancels.', item.jobId,
          keyboard, record, { silent: true, replyTo: Number(originId) });
      } else await this.sendItem(item, status, keyboard, record, { silent: true, replyPrompt: selectReply });
      if (held && item.deliveryClaim === claim) item.delivery = 'delivered';
    } catch (error) { if (held && item.deliveryClaim === claim) item.delivery = 'unknown'; throw error; }
    finally { if (held && item.deliveryClaim === claim) { this.store.data.notices[item.key] = item.delivery; this.store.save(); } }
  }
  async sendItem(item, status, keyboard, record, { silent = false, brief = false, proactive = false, heldRelease = false, reminder = false, claim, replyPrompt = false, automatic = false, onPreparing, onAttempt } = {}) {
    const renderedItem = proactive ? item : structuredClone(item);
    const source = renderedItem.imageSource || '';
    const initialDisplay = this.forDisplay(renderedItem);
    let prepared, renderedSource = source;
    const replyTo = proactive ? item.route?.telegramReplyTo || this.store.data.jobs[item.jobId]?.telegramReplyTo : undefined;
    const chatReply = replyTo && item.kind === 'completion' && source && !status;
    const attempted = () => ['sending', 'delivered', 'unknown', 'partial'].includes(item.mediaDelivery?.status);
    const pauseSensitive = reminder || (item.source === 'desktop' && !item.route?.direct);
    const automaticCompletion = item.kind === 'completion' && item.automaticCompletion === true;
    const maySend = proactive ? () => !item.questionPageMissing && (!pauseSensitive ||
      (item.deliveryClaim === claim && !item.nativePriorityDeferred && isVisible(item) && (item.imageSource || '') === source &&
        this.activity.mode !== 'paused' && !this.activity.blocks(item) &&
        (!automaticCompletion || !this.activity.completedWhileActive(item, true)))) : undefined;
    if (item.kind !== 'approval' && !attempted() && imageReferences(source).length) {
      const job = this.store.data.jobs[item.jobId];
      let roots = item.source === 'desktop' ? item.route?.imageRoots || item.imageRoots : job?.imageRoots || job?.roots;
      if (!roots?.length && !initialDisplay.allowedImageRoots && item.source === 'desktop' && this.a.desktop && item.route?.threadId) {
        try {
          const current = await this.a.desktop.tools.read(item.route.threadId, item.route.hostId);
          if (current.thread?.id === item.route.threadId && current.thread.cwd) roots = [current.thread.cwd];
        } catch { /* Text remains deliverable when the source directory is unavailable. */ }
      }
      prepared = await prepareImages(source, roots || [], { currentRoots: initialDisplay.allowedImageRoots });
      renderedSource = prepared.text;
    }
    // Preparation can await image files or native source metadata. Recheck
    // activity before sending in case the owner returned to Windows meanwhile.
    if (proactive) {
      if ((automatic || this.activity.mode === 'auto') && item.source === 'desktop' && !item.route?.direct) {
        if (item.deliveryClaim !== claim) return [];
        if (item.delivery !== 'preparing') {
          onPreparing?.();
          if (this.preparingClaims.size > 4) {
            item.delivery = 'held'; item.heldAt ||= this.inbox.now();
            this.store.data.notices[item.key] = 'held'; this.store.save(); return [];
          }
          item.delivery = 'preparing'; this.store.data.notices[item.key] = 'preparing'; this.store.save();
        }
        await this.activity.refreshAfter(this.inbox.now());
      }
      if (item.deliveryClaim !== claim) return []; // Explicit Details took over this attempt.
      this.activity.refresh();
      if (!isVisible(item)) {
        item.delivery = 'inbox'; this.store.save(); return [];
      }
      if (this.suppressOld(item)) return [];
      if (pauseSensitive && (item.imageSource || '') !== source) {
        // Discovery replaced this revision while preparation was pending.
        // No API attempt occurred; retry current text and images together.
        onPreparing?.();
        delete item.imageSkipped;
        item.delivery = 'preparing'; this.store.data.notices[item.key] = 'preparing'; this.store.save(); return [];
      }
      if (this.a.stopping || this.activity.blocks(item) || maySend?.() === false || (heldRelease &&
          (this.inbox.now() - item.observedAt >= 120_000 || item.snoozedUntil > this.inbox.now()))) {
        item.delivery = 'held'; item.heldAt ||= this.inbox.now(); this.store.save(); return [];
      }
      const currentPolicy = this.inbox.policy(item);
      if (['inbox', 'digest'].includes(currentPolicy)) {
        item.delivery = currentPolicy;
        if (currentPolicy === 'digest') item.digestAt ||= this.inbox.now() + 60 * 60_000;
        this.store.save(); return [];
      }
      silent = currentPolicy === 'silent';
      if (chatReply) keyboard = { inline_keyboard: [[homeButton]] };
      else if (item.source === 'desktop') keyboard = this.buttons(item);
    }
    // Render from one state after all preparation waits. Preserve this exact
    // question snapshot even if a source update arrives during the API request.
    if (prepared) item.imageSkipped = renderedItem.imageSkipped = prepared.skipped;
    const display = this.forDisplay(renderedItem);
    const showOrigin = chatReply && (item.source === 'desktop' || item.label !== 'General' || !this.store.data.generalDestination);
    let body = showOrigin ? (display.displayLabel || item.label || 'General') + '\n\n' + source : alertBody(display, { replyPrompt });
    if (attempted()) renderedSource = renderAttachedImages(source, item.mediaDelivery.sources || []);
    const sourceStart = source ? body.lastIndexOf(source) : -1;
    if (sourceStart >= 0) body = body.slice(0, sourceStart) + displayMessage(renderedSource) + body.slice(sourceStart + source.length);
    const questionText = this.questionText(renderedItem, replyPrompt);
    const choiceSignature = questionText ? JSON.stringify([this.buttons(renderedItem), questionText]) : undefined;
    if (questionText) body = renderAttachedImages(questionText, prepared?.sources || item.mediaDelivery?.sources || []);
    const truncated = brief && !chatReply && body.length > 800;
    if (truncated) body = body.slice(0, 700) + '\n\nTap Open & reply for the full update.';
    if (!questionText && prepared?.skipped) body += `\n\n${prepared.skipped} ${prepared.skipped === 1 ? 'image could' : 'images could'} not be attached. See the original reply in Codex.`;
    if (!questionText) body += mediaDeliveryNote(renderedItem);
    const text = body + (questionText ? '' : status + (replyPrompt ? '\n\n✎ Type one reply now. Home cancels.' : ''));
    const multipart = splitText(redact(text, [this.a.telegram.token])).length > 1;
    const recordText = (message, multipart = false) => record?.(message,
      { multipart, ...(proactive && item.kind === 'completion' && !truncated && !multipart ? { fullUpdate: true } : {}),
        ...(choiceSignature ? { choiceSignature } : {}), ...(keyboard?.force_reply ? { forceReply: true } : {}) });
    if (proactive && item.deliveryClaim === claim && item.delivery === 'preparing') {
      // No Telegram attempt happened during the bounded wait. Only the actual
      // send boundary becomes non-recoverable after an unknown outcome.
      delete item.automaticCompletion;
      item.delivery = 'sending'; this.store.data.notices[item.key] = 'sending'; this.store.save();
    }
    onAttempt?.();
    const messages = await this.a.send(text, item.jobId, keyboard,
      message => recordText(message, multipart), { silent, replyTo, maySend });
    if (!prepared?.images.length || attempted() || !messages.length || this.a.stopping || maySend?.() === false) return messages;
    // Text/controls are already delivered. Claim the entire media operation
    // before upload; a concurrent Details view or restart cannot replay it.
    item.mediaDelivery = { status: 'sending', at: this.inbox.now(), count: prepared.images.length, sources: prepared.sources, messageIds: [] };
    this.store.save();
    try {
      const uploaded = await this.a.telegram.sendImages(this.store.data.owner.chatId, prepared.images, display.displayLabel || item.label || 'Codex', messages[0].message_id, message => {
        const id = String(message.message_id);
        item.mediaDelivery.messageIds.push(id);
        item.mediaMessageIds = [...(item.mediaMessageIds || []), id];
        if (item.jobId) this.store.data.replies[id] = item.jobId;
        this.record(item, message);
      }, { maySend });
      item.mediaDelivery.status = uploaded.length < prepared.images.length ? 'partial' : 'delivered';
    } catch {
      item.mediaDelivery.status = 'unknown'; this.store.save();
      if (maySend?.() !== false) {
        try { await this.a.send('The text arrived, but image delivery could not be confirmed. I haven’t retried the images.', item.jobId, keyboard, recordText, { silent: true, maySend }); } catch {}
      }
    } finally { this.store.save(); }
    return messages;
  }
  async show(view = 'home', message, explicit = false) {
    this.syncJobs();
    let text, rows, cleanupOffer, clearAction;
    const settings = this.inbox.data.settings;
    const selected = this.a.projects.find(p => p.id === this.store.data.selectedProjectId);
    const attention = this.inbox.list(), snoozed = this.inbox.list('snoozed');
    if (view === 'cleanup') {
      const currentId = String(message?.message_id || this.inbox.data.homePanelId || '');
      cleanupOffer = { nonce: randomBytes(6).toString('hex'), expiresAt: this.inbox.now() + 5 * 60_000, reviewDeletes: true,
        targets: {
          panels: Object.keys(this.inbox.data.panels).filter(id => id !== currentId && !this.inbox.data.panels[id].dismissedAt),
          chat: this.housekeeping.candidates(),
          updates: this.inbox.list('updates').filter(item => item.kind === 'completion').map(item => item.id)
        } };
    }
    if (view === 'home') {
      const panel = this.inbox.data.panels[String(message?.message_id)];
      clearAction = panel?.clearAction || 'clear-chat:' + randomBytes(8).toString('hex');
      const { selectedProjectId, generalDestination } = this.store.data;
      // Telegram Web sizes the keyboard to the longest line in the bubble.
      // A separate short cue squeezes Updates and wraps the Inbox count.
      text = `Home\nSend to: ${this.homeDestination()}`;
      if (selectedProjectId && !selected) text += '\nTap Set project or Auto.';
      else {
        text += '  ·  ✎ Type now';
        if (!selected && !generalDestination) text += '\nI’ll ask if the project is unclear.';
      }
      if (this.a.desktop?.health?.status === 'unavailable') text += '\n\nDesktop updates are offline. Check Connection in More.';
      rows = [[button('Chats', 'browse')],
        [button('Set project', 'projects'), (!generalDestination || selectedProjectId) && button('General', 'general'),
          (selectedProjectId || generalDestination) && button('Auto', 'auto')].filter(Boolean),
        [button(attention.length ? `Inbox (${attention.length})` : 'Inbox', 'attention:0'), button('Updates', 'updates:0'), button('More', 'more')],
        [button('Clear chat', clearAction)]];
      if (this.activity.mode === 'paused') rows.push([button('Alerts off', 'settings')]);
    } else if (view === 'more') {
      text = 'More\n\nAlerts: ' + this.activity.status().label;
      rows = [[button('Alert settings', 'settings'), button('Connection', 'health')],
        [button('Running', 'running'), button('Cleanup', 'cleanup')], [homeButton]];
    } else if (/^(attention|snoozed|updates):\d+$/.test(view)) {
      const [filter, rawPage] = view.split(':');
      const items = this.inbox.list(filter), pages = Math.max(1, Math.ceil(items.length / inboxPageSize));
      const page = Math.min(Number(rawPage), pages - 1), pageItems = items.slice(page * inboxPageSize, (page + 1) * inboxPageSize);
      if (explicit && pageItems.some(item => this.forDisplay(item).needsOrigin)) {
        await this.verifyLegacyOrigins(pageItems);
        return this.show(view, message);
      }
      const shown = pageItems.map(i => this.forDisplay(i));
      text = `${filter === 'attention' ? 'Inbox' : filter === 'snoozed' ? 'Snoozed requests' : 'Recent updates'} · ${items.length}${pages > 1 ? '   Page ' + (page + 1) + '/' + pages : ''}\n\n` +
        (shown.map((item, i) => `${i + 1}. ${short(alertHeading(item), 70)} · ${this.age(item.createdAt)}${item.replySentAt ? ' · reply sent' : ''}${['sending', 'unknown'].includes(item.delivery) ? ' · delivery unconfirmed' : ''}\n${short(alertPreview(item).replace(/\s+/g, ' '), 55)}`).join('\n\n') ||
        (filter === 'attention' ? 'No open requests in the inbox.' : 'Nothing here yet.'));
      if (shown.length) text += '\n\nTap a number to open.';
      const warning = this.freshness(true);
      if (warning) text += '\n\n' + warning;
      rows = shown.length ? [shown.map((item, i) => button(String(i + 1), 'item:' + item.id))] : [];
      if (pages > 1) rows.push([...(page ? [button('Previous', filter + ':' + (page - 1))] : []), ...(page + 1 < pages ? [button('Next', filter + ':' + (page + 1))] : [])]);
      if (filter === 'attention' && snoozed.length) rows.push([button(`Snoozed · ${snoozed.length}`, 'snoozed:0')]);
      rows.push([button('↻ Refresh', view), filter === 'snoozed' ? button('‹ Inbox', 'attention:0') : homeButton]);
    } else if (view === 'settings') {
      const projectId = selected?.id || 'general';
      const muted = settings.mutedProjects.includes(projectId);
      const current = this.activity.status();
      const option = (label, action, selected) => button((selected ? '✓ ' : '') + label, action);
      text = [`Notification settings\n${current.label}`,
        current.mode === 'auto' && 'After 30 minutes away, new alerts resume. Work completed while you were active stays in Updates.',
        `Quiet hours: ${settings.quiet ? '23:00–08:00 (' + settings.timeZone + ')' : 'off'}`,
        settings.quiet && `Questions and failures at night: ${settings.urgentDuringQuiet ? 'notify normally' : 'silent'}`,
        `${short(selected?.name || 'General', 80)}: ${muted ? 'routine alerts muted' : 'default alerts'} · ${settings.detail} updates`,
        'Direct replies always come through.'].filter(Boolean).join('\n\n');
      rows = [[option('Auto · 30m', 'notify:auto', current.mode === 'auto'), option('Always', 'notify:always', current.mode === 'always'), option('Pause', 'notify:paused', current.mode === 'paused')],
        [option('Immediate', 'mode:immediate', settings.routine === 'immediate'), option('Silent', 'mode:silent', settings.routine === 'silent')],
        [option('Hourly digest', 'mode:digest', settings.routine === 'digest'), option('Inbox only', 'mode:inbox', settings.routine === 'inbox')],
        [button(settings.quiet ? 'Disable quiet hours' : 'Quiet hours 23–08', 'quiet:' + (settings.quiet ? 'off' : 'on'))],
        [button(settings.urgentDuringQuiet ? 'Send urgent quietly at night' : 'Allow urgent night alerts', 'urgent:' + (settings.urgentDuringQuiet ? 'off' : 'on'))],
        [button(settings.detail === 'brief' ? 'Show full updates' : 'Use brief updates', 'detail:' + (settings.detail === 'brief' ? 'full' : 'brief'))],
        [button(muted ? 'Enable this project’s updates' : 'Mute this project’s routine updates', 'mute:' + (muted ? 'off' : 'on'))],
        [moreButton, homeButton]];
    } else if (view === 'cleanup') {
      const counts = Object.fromEntries(Object.entries(cleanupOffer.targets).map(([key, ids]) => [key, ids.length]));
      const manual = Object.values(this.housekeeping.records).filter(item => item.cleanup?.status === 'manual').length;
      text = `Cleanup\n\nClose old bot panels or clear notices. Reviewing updates here also removes their recent Telegram messages and attachments.\n\nOther panels: ${counts.panels}\nBot notices: ${counts.chat}\nCompleted updates to review: ${counts.updates}${manual ? `\n\n${manual} older sent ${manual === 1 ? 'message needs' : 'messages need'} Telegram’s Delete action.` : ''}`;
      rows = [[button(`Clear bot panels and notices · ${counts.panels + counts.chat}`, 'clean:all:' + cleanupOffer.nonce)],
        [button(`Close other panels · ${counts.panels}`, 'clean:panels:' + cleanupOffer.nonce)],
        [button(`Clear bot notices · ${counts.chat}`, 'clean:chat:' + cleanupOffer.nonce)],
        [button(`Review & clear updates · ${counts.updates}`, 'clean:updates:' + cleanupOffer.nonce)],
        [button('↻ Refresh', 'cleanup'), moreButton, homeButton]];
    } else if (view === 'running') {
      let desktop;
      try {
        const active = (await this.a.desktop.tools.list()).filter(row => (row.status?.type || row.status) === 'active');
        desktop = active.length ? active.slice(0, 12).map(row => '• ' + short(row.title || '(untitled)', 150)).join('\n') : 'No active chats in the latest desktop listing.';
        if (active.length > 12) desktop += `\n…and ${active.length - 12} more.`;
      } catch { desktop = 'Current desktop activity is unavailable.'; }
      const pending = Object.values(this.store.data.jobs).filter(job => ['dispatching', 'running', 'awaiting_approval', 'stopping', 'uncertain', 'interrupted'].includes(job.status));
      text = `Running work\n\nCodex desktop\n${desktop}\n\nWork requested through Telegram\n${pending.length ? formatJobs(pending) : 'No Telegram work is running.'}`;
      rows = [[button('↻ Refresh', 'running'), homeButton]];
    } else if (view === 'health') {
      const snapshot = this.a.context?.snapshot;
      text = `Connection\n\n${this.freshness()}\nContext: ${snapshot?.status || 'unavailable'}${snapshot?.observedAt ? ' · checked ' + this.age(Date.parse(snapshot.observedAt)) : ''}\nProjects: ${this.a.projects.length}\nListener: ${this.a.stopping ? 'stopping' : 'running'}\nActive controls: inbox-v1\n\nText and photos/images are enabled. Voice is not enabled. Some approval forms still require Codex on your computer.\n\nThe computer must be awake and online. This panel shows the last observed state; it cannot announce its own loss of power.`;
      rows = [[button('↻ Refresh', 'health'), moreButton, homeButton]];
    } else return;
    if (view !== 'home') {
      const active = this.store.data.activeChat;
      const destination = this.replyDestinationText(active?.label ? 'Messages go to ' + short(active.label, 200) + '.' :
        'Send to: ' + this.homeDestination());
      if (destination) text += '\n\n' + destination;
    }
    return this.panel(text, { inline_keyboard: rows }, message, view, undefined, { cleanupOffer, clearAction });
  }
  async runCleanup(q, scope, nonce) {
    const panel = this.inbox.data.panels[String(q.message?.message_id)], offer = panel?.cleanupOffer;
    const scopes = { cleanup: ['all', 'panels', 'chat', 'updates'], home: ['all'], general: ['bot'] };
    if (!panel || panel.dismissedAt || !scopes[panel.view]?.includes(scope) || !offer || offer.usedAt ||
        offer.nonce !== nonce || offer.expiresAt <= this.inbox.now())
      return this.confirm(q, 'This cleanup selection expired. Open Cleanup again.');
    if (scope === 'updates' && !offer.reviewDeletes) {
      this.acknowledge(q);
      return this.queuePanel(() => this.show('cleanup', q.message));
    }
    offer.usedAt = this.inbox.now(); this.store.save();
    let count = 0;
    if (['panels', 'all', 'bot'].includes(scope)) {
      for (const id of offer.targets.panels) {
        const target = this.inbox.data.panels[id];
        if (!target || target.dismissedAt || id === String(q.message.message_id) || id === String(this.inbox.data.homePanelId)) continue;
        target.dismissedAt = this.inbox.now(); target.expiresAt = 0; target.cleanup = { sentAt: target.sentAt, deleteRequested: true }; count++;
      }
      this.store.save();
    }
    if (['chat', 'all', 'bot'].includes(scope)) count += this.housekeeping.queue(offer.targets.chat, { deleteRequested: true });
    if (scope === 'updates') count += this.inbox.reviewCompletions(offer.targets.updates);
    await this.confirm(q, count ? scope === 'updates' ? `${count} updates marked reviewed.` : `Cleanup started for ${count} messages.` : 'Nothing to clear here.');
    await this.flushCleanup();
    void this.flush().catch(() => {});
    return this.open(scope === 'bot' ? 'home' : scope === 'all' ? panel.view : 'cleanup', q.message);
  }
  freshness(warningsOnly = false) {
    const health = this.a.desktop?.health;
    const stale = !health?.lastScanAt || this.inbox.now() - Date.parse(health.lastScanAt) > 120_000;
    const connected = !stale && health.status === 'connected';
    if (warningsOnly && connected && !health.readFailures) return '';
    const status = connected ? (health.mode === 'catalog-changes' ? 'watching recent chats' : 'connected') :
      !stale && health.status === 'limited' ? 'recent local events only' : 'not current';
    return `Desktop monitoring: ${status}${health?.lastScanAt ? ' · checked ' + this.age(Date.parse(health.lastScanAt)) : ''}${health?.readFailures ? ` · ${health.readFailures} chats unavailable` : ''}.`;
  }
  age(at) { const minutes = Math.max(0, Math.floor((this.inbox.now() - at) / 60_000)); return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`; }
  async panel(text, keyboard, message, view, options = { silent: true }, metadata = {}) {
    const rows = [...(keyboard?.inline_keyboard || [])], last = rows.at(-1);
    if (!['home', 'browse', 'chat-list', 'chat-active', 'chat-unavailable', 'projects'].includes(view)) {
      const close = button('Close', 'close');
      if (last?.length < 3 && last.some(b => ['ctl:home', 'ctl:more'].includes(b.callback_data))) rows[rows.length - 1] = [...last, close];
      else rows.push([close]);
    }
    keyboard = { ...keyboard, inline_keyboard: rows };
    const id = String(message?.message_id);
    const panel = this.inbox.data.panels[id];
    if (panel?.dismissedAt) return message.message_id;
    if (panel && !panel.dismissedAt) {
      // Skip a no-op edit (Telegram returns 400 for an unchanged message).
      const signature = JSON.stringify([text, keyboard]);
      if (panel.signature !== signature) {
        try { await this.editPanel(id, {
          chat_id: this.store.data.owner.chatId, message_id: message.message_id,
          text: redact(text, [this.a.telegram.token]), reply_markup: keyboard, link_preview_options: { is_disabled: true }
        }); } catch (error) { if (error.telegramReason !== 'message-unchanged') throw error; }
      }
      if (panel.dismissedAt) return message.message_id;
      delete panel.clearOffer;
      delete panel.clearAction;
      delete panel.cleanupOffer;
      Object.assign(panel, { ...metadata, signature, view, projectId: this.store.data.selectedProjectId || 'general',
        expiresAt: this.inbox.now() + 24 * 60 * 60_000 }); this.store.save();
      return message.message_id;
    }
    const messages = await this.a.send(text, undefined, keyboard, m => {
      this.inbox.data.panels[String(m.message_id)] = { ...metadata, view, signature: JSON.stringify([text, keyboard]),
        sentAt: m.date ? m.date * 1000 : this.inbox.now(),
        projectId: this.store.data.selectedProjectId || 'general', expiresAt: this.inbox.now() + 24 * 60 * 60_000 };
      // Menu records have no source route. Bound their retention, keeping recent
      // invalid/expired replies recognisable instead of silently rerouting them.
      const keys = Object.keys(this.inbox.data.panels);
      for (const old of keys.slice(0, Math.max(0, keys.length - 500))) delete this.inbox.data.panels[old];
      this.store.save();
    }, options);
    return messages[0]?.message_id;
  }
  async editPanel(id, payload) {
    const edits = this.panelEdits.get(id) || new Set();
    const request = this.a.telegram.call('editMessageText', payload);
    edits.add(request); this.panelEdits.set(id, edits);
    try { return await request; }
    finally { edits.delete(request); if (!edits.size) this.panelEdits.delete(id); }
  }
  async dismissPanel(message) {
    const id = String(message?.message_id);
    if (!/^[1-9]\d*$/.test(id)) return false;
    let panel = this.inbox.data.panels[id];
    if (!panel) {
      // Before project pickers joined the panel registry, only their Telegram
      // message remains. Accept an owner reply to this bot's exact legacy shape.
      const rows = message.reply_markup?.inline_keyboard;
      if (!this.isBotMessage(message) ||
          this.store.data.desktopReplies?.[id] || this.store.data.inputReplies?.[id] || this.store.data.replies?.[id] ||
          !/^Current project: [^\n]+\n\nChoose a project for your next messages,/.test(message.text || '') ||
          !rows?.length || !rows.flat().length || !rows.flat().every(b => /^project:[a-f0-9]{16}:\d+$/.test(b.callback_data || '')))
        return false;
      panel = this.inbox.data.panels[id] = { view: 'projects', sentAt: message.date ? message.date * 1000 : undefined };
    }
    panel.dismissedAt ||= this.inbox.now(); panel.expiresAt = 0;
    panel.cleanup ||= { sentAt: panel.sentAt };
    panel.cleanup.deleteRequested = true;
    if (String(this.store.data.activeChat?.panelId) === id) delete this.store.data.activeChat;
    if (String(this.inbox.data.homePanelId) === id) delete this.inbox.data.homePanelId;
    this.store.save();
    await this.cleanupPanel(id);
    return true;
  }
  cleanupPanel(id) {
    const key = 'panel:' + id;
    if (this.cleaning.has(key)) return this.cleaning.get(key);
    const pending = (async () => {
      // Dismissal blocks new edits. Let every earlier edit settle before a
      // fallback closure, so an old refresh cannot restore its controls.
      await Promise.allSettled([...(this.panelEdits.get(id) || [])]);
      return cleanupPanel(this, id);
    })().finally(() => this.cleaning.delete(key));
    this.cleaning.set(key, pending); return pending;
  }
  controlRemoved(id) {
    return this.history.entries[id]?.removed || ['deleted', 'missing'].includes(this.inbox.data.panels[id]?.cleanup?.status);
  }
  async callback(q) {
    const action = String(q.data).slice(4), [verb, value] = action.split(':');
    const id = String(q.message?.message_id), panel = this.inbox.data.panels[id];
    if (this.controlRemoved(id)) return this.acknowledge(q);
    if (verb === 'answer') return this.answer(q, action);
    if (['auto', 'general'].includes(verb) && (panel?.view !== 'home' || panel.dismissedAt ||
        this.inbox.data.homePanelId !== id || panel.expiresAt <= this.inbox.now()))
      return this.confirm(q, 'That menu expired. Open /menu to change where messages go.');
    if (verb === 'clean') return this.runCleanup(q, value, action.split(':')[2]);
    if (verb === 'clear-chat') {
      if (!panel || panel.view !== 'home' || panel.dismissedAt || this.inbox.data.homePanelId !== id || this.clearingChat)
        return this.acknowledge(q);
      if (!panel.clearAction) {
        this.acknowledge(q);
        return this.queuePanel(() => this.show('home', q.message));
      }
      // A queued tap from the previous keyboard must not clear a fresh reply.
      if (action === panel.clearAction) {
        const { remaining } = await this.clearChat();
        return this.acknowledge(q, remaining ? 'Some recently sent messages remain. Use /clear_chat to retry.' : undefined);
      }
      return this.acknowledge(q);
    }
    if (verb === 'clear-confirm') {
      this.acknowledge(q);
      if (panel?.view === 'clear-chat' && !panel.dismissedAt && this.inbox.data.homePanelId === id) {
        return this.queuePanel(() => this.show('home', q.message));
      }
      return;
    }
    if (action === 'home') {
      this.acknowledge(q);
      if (panel?.dismissedAt) return this.open('home', undefined, 0, id);
      return panel ? this.open('home', q.message) : this.open('home', undefined, q.message?.message_id, id);
    }
    if (!panel && ['item', 'review', 'review-clear', 'snooze'].includes(verb)) {
      const item = this.inbox.get(value);
      const ownCard = this.isBotMessage(q.message) && /^[1-9]\d*$/.test(id) &&
        q.message.reply_markup?.inline_keyboard?.flat().some(button => button.callback_data === q.data);
      if (item && ownCard && !notificationIds(this, item).includes(id)) {
        // A valid tap proves the bot message arrived, even if sendMessage's
        // acknowledgement was lost. Recover only this exact notification.
        this.record(item, q.message);
        if (['sending', 'unknown'].includes(item.delivery)) {
          item.delivery = 'delivered';
          this.store.data.notices[item.key] = 'delivered';
          this.store.save();
        }
      }
      if (!item || !isVisible(item)) {
        await this.confirm(q, item?.status === 'reviewed' ? 'This update was already reviewed.' : 'This update is closed.');
        if (item) await this.refreshChoiceMarkup(item);
        else if (ownCard) await this.a.telegram.call('editMessageReplyMarkup', {
          chat_id: this.store.data.owner.chatId, message_id: Number(id), reply_markup: { inline_keyboard: [] }
        }).catch(() => {});
        return;
      }
    }
    if (verb === 'item' && panel && (panel.dismissedAt || panel.expiresAt <= this.inbox.now() ||
        !JSON.parse(panel.signature || '[]')[1]?.inline_keyboard?.flat().some(b => b.callback_data === q.data)))
      return this.confirm(q, 'That list changed. Open the request again.');
    if (verb === 'item' && this.inbox.data.nextReplyMessageId && this.pendingReplyItem()?.id === value &&
        isVisible(this.inbox.get(value))) return this.confirm(q, this.replyDestinationText('Type your reply now.'));
    this.acknowledge(q);
    if (verb === 'close') return this.dismissPanel(q.message);
    if (verb === 'hide') return this.housekeeping.dismiss(q.message?.message_id);
    if (panel?.dismissedAt) return;
    if (verb === 'item') return this.item(value, panel ? undefined : id);
    if (verb === 'snooze') { this.inbox.snooze(value); return this.open('snoozed:0', q.message); }
    if (verb === 'review' || verb === 'review-clear') {
      if (this.inbox.review(value, { removeNotification: verb === 'review-clear' })) await this.refreshChoiceMarkup(this.inbox.get(value));
      return this.refreshClosedInboxPanels();
    }
    if (verb === 'projects' && /^projects(?::\d+)?$/.test(action)) return this.open(action, q.message);
    const settings = this.inbox.data.settings;
    const setting = ['notify', 'mode', 'quiet', 'urgent', 'detail', 'mute'].includes(verb);
    if (setting) {
      if (!panel || panel.dismissedAt || panel.view !== 'settings' || panel.expiresAt <= this.inbox.now()) return this.open('settings', q.message);
      if (verb === 'notify') this.activity.setMode(value);
      if (verb === 'mode' && ['immediate', 'silent', 'digest', 'inbox'].includes(value)) settings.routine = value;
      if (verb === 'quiet' && ['on', 'off'].includes(value)) settings.quiet = value === 'on';
      if (verb === 'urgent' && ['on', 'off'].includes(value)) settings.urgentDuringQuiet = value === 'on';
      if (verb === 'detail' && ['brief', 'full'].includes(value)) settings.detail = value;
      if (verb === 'mute' && ['on', 'off'].includes(value)) {
        // Bind project settings to the project displayed when the menu opened.
        const projectId = panel.projectId;
        if (projectId !== (this.store.data.selectedProjectId || 'general')) return this.open('settings', q.message);
        settings.mutedProjects = settings.mutedProjects.filter(p => p !== projectId);
        if (value === 'on') settings.mutedProjects.push(projectId);
      }
      this.store.save(); return this.open('settings', q.message);
    }
    return this.open(action, q.message);
  }
  async clearChat() {
    if (this.clearingChat) return this.clearingChat;
    const targets = this.history.targets();
    const previousHome = this.inbox.data.homePanelId;
    const panel = this.inbox.data.panels[previousHome];
    if (panel?.view === 'home') panel.clearAction = '';
    this.inbox.data.announcement ||= 'dismissed';
    this.clearReplyDestination();
    delete this.store.data.activeChat;
    this.store.save();
    this.clearingChat = this.queuePanel(async () => {
      const home = this.inbox.data.homePanelId;
      const current = this.inbox.data.panels[home];
      if (current?.view === 'home' && current.clearAction) {
        current.clearAction = '';
        this.store.save();
      }
      // An earlier queued menu may have finished opening after the tap. Keep
      // it in scope without adding normal replies delivered during the wait.
      if (home && home !== previousHome && !targets.includes(home)) targets.push(home);
      const result = await this.history.clear(targets, this.a.telegram);
      if (this.inbox.data.panels[home]?.dismissedAt) {
        delete this.inbox.data.homePanelId;
        this.store.save();
      }
      return result;
    });
    try { return await this.clearingChat; }
    finally { this.clearingChat = null; }
  }
  choiceMessages(item, replyIds) {
    return notificationIds(this, item, replyIds)
      .filter(id => !item.mediaMessageIds?.includes(id)).slice(-20);
  }
  async markBridgeReplySent(messageId) {
    const item = Object.values(this.inbox.data.items).find(item => item.source === 'bridge' &&
      !['input', 'approval'].includes(item.kind) && notificationIds(this, item).includes(String(messageId)));
    if (!item) return;
    item.replySentAt = this.inbox.now(); this.store.save();
    await this.refreshChoiceMarkup(item); await this.refreshClosedInboxPanels();
  }
  async answer(q, action) {
    const match = /^answer:([a-f0-9]{20}):([a-f0-9]{8}):(\d{1,2}):(\d{1,2})$/.exec(action);
    const item = match && this.inbox.get(match[1]);
    if (!item || item.kind !== 'input' || !isOpen(item) || item.route?.nativeWaiting ||
        !this.choiceMessages(item).includes(String(q.message?.message_id)))
      return this.confirm(q, 'That question is no longer available here. Open /inbox for current requests.');
    const [, , revision, rawQuestion, rawOption] = match;
    const questionIndex = Number(rawQuestion), optionIndex = Number(rawOption);
    const question = item.choiceQuestions?.find(question => question.index === questionIndex);
    if (!question || revision !== choiceRevision(item.choiceQuestions) || question.options[optionIndex] === undefined)
      return this.confirm(q, 'Those choices have changed. Open /inbox for the current question.');
    if (item.answerSubmissionId || item.replySentAt || item.answeredQuestionIndexes?.includes(questionIndex) || item.choiceSubmissions?.[questionIndex])
      return this.confirm(q, 'An answer was already sent or is awaiting confirmation. Check /inbox; nothing was sent again.');
    const answer = question.options[optionIndex], requestId = 'choice:' + q.id;
    const claim = { requestId, answer, status: 'sending', at: this.inbox.now() };
    item.choiceSubmissions ||= {}; item.choiceSubmissions[questionIndex] = claim; this.store.save();
    const execute = async () => {
      let nativeAttempted = false;
      try {
        this.a.assertRunning();
        let remaining = 0;
        if (item.asyncQuestionId) {
          remaining = await this.a.answerAsyncQuestion(item, requestId, { index: questionIndex });
        } else if (item.source === 'desktop') {
          if (!this.a.desktop) throw new Error('Desktop connection is unavailable.');
          const result = await this.a.desktop.reply(item.route, answer, requestId, [], { revision, questionIndex, optionIndex });
          remaining = result.remaining || 0;
        } else {
          const pending = this.a.pending.get(item.questionKey);
          const current = pending?.params.questions.find(question => question.id === item.questionId);
          if (!current || pending.answers?.[item.questionId] || choiceRevision(questionChoices({ questions: [current] })) !== revision)
            throw new Error('That native question expired, changed, or was already answered.');
          nativeAttempted = true;
          remaining = await this.a.answerQuestion({ key: item.questionKey, questionId: item.questionId }, answer);
        }
        if ((!remaining || (item.source === 'bridge' && !item.asyncQuestionId)) && notificationIds(this, item).includes(this.inbox.data.nextReplyMessageId))
          this.clearReplyDestination();
        claim.status = remaining ? 'saved' : 'submitted'; this.store.save();
        await this.confirm(q, remaining ? `Saved: ${answer}. ${remaining} more ${remaining === 1 ? 'answer' : 'answers'} needed.` : `Sent to ${this.forDisplay(item).displayLabel || item.label || 'the original conversation'}.`);
      } catch (error) {
        const submitted = this.store.data.desktopSubmissions?.[requestId];
        if (!['saved', 'submitted'].includes(claim.status)) {
          if (submitted || nativeAttempted || item.answerSubmissionId === requestId) claim.status = submitted?.status === 'submitted' ? 'submitted' : 'unknown';
          else delete item.choiceSubmissions[questionIndex]; // No submission was attempted; a read failure can be retried.
        }
        this.store.save();
        try { await this.a.send(`Your choice could not be confirmed: ${redact(error.message, [this.a.telegram.token])}\nNothing was sent to another project. Check /inbox before retrying.`); } catch {}
      } finally {
        await this.refreshChoiceMarkup(item);
        if (item.source === 'bridge') {
          await this.flushCleanup();
          void this.flush().catch(() => {});
        } else await this.refreshClosedInboxPanels();
      }
    };
    // Native input unblocks its waiting job, so it must bypass queued starts.
    if (item.source === 'bridge' && !item.asyncQuestionId) return execute();
    this.a.serial = this.a.serial.catch(() => {}).then(execute);
  }
  async refreshChoiceMarkup(item, limit = 20, replyIds) {
    if (item.replySentAt && item.notificationMessages?.[this.inbox.data.nextReplyMessageId])
      this.clearReplyDestination();
    if (!isVisible(item)) {
      // An expired question can still have an answer in the owner's composer.
      // Keep its identity until Home so that answer cannot fall through to Auto.
      if (item.kind !== 'input' && item.notificationMessages?.[this.inbox.data.nextReplyMessageId]) this.clearReplyDestination();
      if (this.cleaning.has(item.id)) return 0;
      const pending = cleanupNotification(this, item, limit, replyIds).finally(() => this.cleaning.delete(item.id));
      this.cleaning.set(item.id, pending); return pending;
    }
    if (!item.choiceQuestions?.some(q => q.options.length)) return 0;
    const keyboard = this.buttons(item);
    item.choiceMarkup ||= {};
    let count = 0;
    for (const id of this.choiceMessages(item, replyIds)) {
      if (['deleted', 'missing'].includes(item.notificationMessages?.[id]?.status)) continue;
      const previous = item.choiceMarkup[id];
      const selected = this.inbox.data.nextReplyMessageId === id && isVisible(item) && !item.answerSubmissionId;
      const body = this.questionText(item, selected), signature = JSON.stringify([keyboard, body]);
      if (previous?.signature === signature || previous?.retryAt > this.inbox.now()) continue;
      if (count >= limit) break;
      count++;
      try {
        const payload = { chat_id: this.store.data.owner.chatId, message_id: Number(id), reply_markup: {
          inline_keyboard: selected ? [...keyboard.inline_keyboard, [homeButton]] : keyboard.inline_keyboard,
          ...(item.notificationMessages?.[id]?.forceReply ? { force_reply: true } : {}) } };
        // Preserve multipart and legacy boundaries while a question is open.
        // Closed copies become short notices regardless of their former size.
        if (body && body.length <= 3900 && (!isOpen(item) || previous?.multipart === false)) await this.a.telegram.call('editMessageText', {
          ...payload, text: redact(body, [this.a.telegram.token]), link_preview_options: { is_disabled: true } });
        else await this.a.telegram.call('editMessageReplyMarkup', payload);
        item.choiceMarkup[id] = { ...previous, signature };
      } catch (error) {
        item.choiceMarkup[id] = { ...previous, signature: previous?.signature,
          retryAt: this.inbox.now() + Math.max(60_000, (error.retryAfter || 0) * 1000) };
      }
      this.store.save();
    }
    return count;
  }
  syncJobs() {
    for (const job of Object.values(this.store.data.jobs)) if (['failed', 'uncertain', 'interrupted'].includes(job.status)) {
      const key = 'job-check:' + job.id;
      if (this.inbox.get(this.inbox.idFor(key))) continue;
      this.inbox.observe(key, { source: 'bridge', kind: 'failure', jobId: job.id,
        label: job.project || 'General', text: `${job.project || 'General'} — needs checking\n\n${job.recoveryNote || job.output || 'The task ' + job.status + '. Inspect its current state before continuing.'}` });
    }
  }
  async refreshClosedInboxPanels(limit = 2) {
    const closed = Object.values(this.inbox.data.items).filter(item => !isVisible(item));
    let count = 0;
    for (const [id, panel] of Object.entries(this.inbox.data.panels).reverse()) {
      if (count >= limit) break;
      const now = this.inbox.now();
      if (panel.dismissedAt || !/^(attention|snoozed|updates):\d+$/.test(panel.view) || panel.expiresAt <= now || panel.retryAt > now) continue;
      // Only refresh lists that still visibly reference a closed request.
      // Never turn a question/reply target or a settings panel into an inbox.
      if (!closed.some(item => panel.signature?.includes('ctl:item:' + item.id))) continue;
      count++;
      const expectedView = panel.view;
      try {
        await this.queuePanel(async () => {
          // A queued refresh must not restore a view the owner navigated away
          // from while a preceding Home edit was still in flight.
          if (panel.dismissedAt || panel.view !== expectedView || panel.expiresAt <= this.inbox.now()) return;
          if (!closed.some(item => panel.signature?.includes('ctl:item:' + item.id))) return;
          await this.show(expectedView, { message_id: Number(id) });
        });
        delete panel.retryAt;
      } catch (error) {
        panel.retryAt = this.inbox.now() + Math.max(60_000, (error.retryAfter || 0) * 1000);
      }
      this.store.save();
    }
  }
  flush() {
    if (this.flushing || this.a.stopping) return this.flushing || Promise.resolve();
    this.flushing = this.flushNow().finally(() => { this.flushing = null; }); return this.flushing;
  }
  startCleanup() {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      this.flushCleanup().catch(() => {});
      this.flushHeld().catch(() => {});
    }, 2000);
    this.cleanupTimer.unref?.();
  }
  stopCleanup() { clearInterval(this.cleanupTimer); this.cleanupTimer = null; }
  flushCleanup() {
    if (this.cleanupPending || this.a.stopping) return this.cleanupPending || Promise.resolve();
    this.cleanupPending = this.cleanupNow().finally(() => { this.cleanupPending = null; });
    return this.cleanupPending;
  }
  async cleanupNow() {
    let edits = 0;
    const routes = this.store.data.messageRoutes || {};
    const expired = Object.keys(routes).filter(key => routes[key].expiresAt <= this.inbox.now());
    if (expired.length) {
      for (const key of expired) {
        if (!routes[key].claimed) this.housekeeping.endUnsent(routes[key].messageId, 'expired');
        this.housekeeping.record({ message_id: routes[key].panelId }, 'help', { clearAfter: this.inbox.now() });
        delete routes[key];
      }
      this.store.save();
    }
    await this.housekeeping.flush();
    for (const [id, panel] of Object.entries(this.inbox.data.panels).reverse()) {
      if (edits >= 2) break;
      if (panel.dismissedAt && panel.cleanup) edits += await this.cleanupPanel(id);
    }
    // Build the reverse lookup once per sweep, including legacy route-only copies.
    const replyIds = indexReplyIds(this);
    for (const item of Object.values(this.inbox.data.items).sort((a,b) =>
      (b.reviewedAt || b.replySentAt || b.resolvedAt || b.observedAt || b.createdAt) - (a.reviewedAt || a.replySentAt || a.resolvedAt || a.observedAt || a.createdAt))) {
      if (edits >= 3) break;
      edits += await this.refreshChoiceMarkup(item, 3 - edits, replyIds);
    }
    await this.refreshClosedInboxPanels();
  }
  flushHeld() {
    if (this.heldPending || this.a.stopping) return this.heldPending || Promise.resolve();
    this.heldPending = this.releaseHeldNow().finally(() => { this.heldPending = null; });
    return this.heldPending;
  }
  async releaseHeldNow() {
    let sent = 0;
    for (const item of Object.values(this.inbox.data.items).sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || b.createdAt - a.createdAt)) {
      if (!['held', 'preparing'].includes(item.delivery) || this.preparingClaims.has(item.deliveryClaim)) continue;
      if (!isVisible(item)) {
        item.delivery = 'inbox'; this.store.data.notices[item.key] = 'inbox'; this.store.save(); continue;
      }
      if (this.suppressOld(item)) continue;
      if (item.nativePriorityDeferred) continue;
      if (sent >= 1 || this.a.stopping || this.activity.blocks(item) || item.snoozedUntil > this.inbox.now()) continue;
      const reminder = item.reminder === 'pending';
      if (reminder && this.activity.mode === 'paused') continue;
      // Releasing a held alert requires a recent observation of that source,
      // so an unavailable history cannot resurrect an already answered request.
      if (item.questionPageMissing || this.inbox.now() - item.observedAt >= 120_000) continue;
      sent++;
      if (reminder) { item.reminder = 'sending'; this.store.save(); }
      try { await this.notify(item, undefined, undefined, { heldRelease: true, reminder }); }
      catch { /* An unknown outcome stays claimed and is never replayed. */ }
      if (reminder) item.reminder = ['delivered', 'unknown'].includes(item.delivery) ? item.delivery :
        isVisible(item) ? 'pending' : 'cancelled';
      this.store.data.notices[item.key] = item.delivery; this.store.save();
    }
  }
  async flushNow() {
    this.activity.refresh();
    let now = this.inbox.now();
    await this.flushCleanup();
    this.activity.refresh(); now = this.inbox.now();
    this.retireAutomaticCompletions();
    // Only a still-fresh observation justifies a reminder that needs action.
    const fresh = () => this.a.desktop?.health?.status === 'connected' && this.inbox.now() - Date.parse(this.a.desktop.health.lastScanAt) < 120_000;
    const maySendReminder = () => this.activity.mode !== 'paused';
    for (const item of Object.values(this.inbox.data.items)) if (fresh() && maySendReminder() && item.delivery !== 'held' && !item.nativePriorityDeferred && !item.questionPageMissing && !this.activity.blocks(item) && this.inbox.now() - item.observedAt < 120_000 && isVisible(item) && item.reminder === 'pending' && item.snoozedUntil <= this.inbox.now()) {
      if (this.activity.mode === 'auto' && item.source === 'desktop' && !item.route?.direct)
        await this.activity.refreshAfter(this.inbox.now());
      else this.activity.refresh();
      if (this.a.stopping || !fresh() || this.activity.blocks(item) || item.nativePriorityDeferred || item.questionPageMissing ||
          this.inbox.now() - item.observedAt >= 120_000 || !isVisible(item) || item.reminder !== 'pending' || item.snoozedUntil > this.inbox.now()) continue;
      item.reminder = 'sending'; this.store.save();
      const text = `Reminder · ${this.questionText(item) || item.text}`;
      const multipart = splitText(redact(text, [this.a.telegram.token])).length > 1;
      try {
        const messages = await this.a.send(text, item.jobId, this.buttons(item), m => this.record(item, m, { multipart }),
          { silent: this.inbox.quietNow() && !this.inbox.data.settings.urgentDuringQuiet,
            maySend: () => maySendReminder() && !item.nativePriorityDeferred && !item.questionPageMissing && !this.activity.blocks(item) });
        item.reminder = messages.length ? 'delivered' : 'pending';
      }
      catch { item.reminder = 'unknown'; }
      this.store.save();
    }
    this.activity.refresh();
    const digestDeadline = this.inbox.now();
    const retiredDeadline = this.retiredDigestDeadline();
    const retiredDigestDue = retiredDeadline > 0 && retiredDeadline <= digestDeadline;
    const queuedDigests = Object.values(this.inbox.data.items).filter(item => item.delivery === 'digest');
    if (this.activity.mode === 'auto') {
      let marked = false;
      for (const item of queuedDigests) if (item.kind === 'completion' && item.source === 'desktop' &&
        !item.route?.direct && item.automaticCompletion === undefined) { item.automaticCompletion = true; marked = true; }
      if (marked) this.store.save();
    }
    const eligibleDigests = queuedDigests.filter(item => isVisible(item) && this.inbox.policy(item) !== 'inbox');
    const unusedClockDue = retiredDigestDue || eligibleDigests.some(item => item.digestAt <= digestDeadline && !item.digestWindowUsedAt);
    const prospectiveBodies = eligibleDigests.filter(item => !this.activity.blocks(item) && !this.activity.tooOld(item) &&
      (item.source !== 'desktop' || digestDeadline - item.observedAt < 120_000));
    const waitingBodies = unusedClockDue ? prospectiveBodies : prospectiveBodies.filter(item => item.digestAt <= digestDeadline && item.digestWindowUsedAt);
    const digestTriggered = unusedClockDue || waitingBodies.length > 0;
    if (digestTriggered && !this.activity.status().blocked && waitingBodies.some(item =>
      item.source === 'desktop' && !item.route?.direct &&
      (this.activity.mode === 'auto' || item.automaticCompletion)))
      await this.activity.refreshAfter(this.inbox.now());
    if (this.a.stopping || this.activity.mode === 'paused' || this.inbox.quietNow()) return;
    now = this.inbox.now();
    this.retireAutomaticCompletions();
    const queued = Object.values(this.inbox.data.items).filter(item => item.delivery === 'digest');
    for (const item of queued) if (!isVisible(item) || this.inbox.policy(item) === 'inbox') item.delivery = 'inbox';
    this.store.save();
    let due = queued.filter(item => item.delivery === 'digest' && !this.activity.blocks(item) &&
      (item.source !== 'desktop' || now - item.observedAt < 120_000));
    // The first due item releases the whole eligible batch. Staggered updates
    // must not turn into one notification per arrival an hour later.
    const currentRetiredDeadline = this.retiredDigestDeadline();
    let retiredTrigger = currentRetiredDeadline > 0 && currentRetiredDeadline <= digestDeadline;
    const triggers = queued.filter(item => item.delivery === 'digest' && item.digestAt <= digestDeadline &&
      (!item.digestWindowUsedAt || (due.includes(item) && !this.activity.tooOld(item))));
    if (!triggers.length && !retiredTrigger) return;
    // A consumed window can finish its own overdue entry. Only an unused clock
    // releases newer, future-due entries as part of the same hourly batch.
    if (!retiredTrigger && !triggers.some(item => !item.digestWindowUsedAt))
      due = due.filter(item => triggers.includes(item));
    // Keep the hourly trigger even if its oldest entry has aged out. The
    // resulting digest contains only recent entries, never the old backlog.
    due = due.filter(item => !this.suppressOld(item));
    const retainedDeadline = this.retiredDigestDeadline();
    retiredTrigger = retainedDeadline > 0 && retainedDeadline <= digestDeadline;
    if (!due.length) {
      const awaitingEligibility = queued.some(item => item.delivery === 'digest' && item.digestAt > digestDeadline &&
        isVisible(item) && this.inbox.policy(item) !== 'inbox' &&
        ((item.automaticCompletion === false && this.activity.mode === 'auto' && this.activity.blocks(item)) ||
          (!this.activity.tooOld(item) && item.source === 'desktop' && now - item.observedAt >= 120_000)));
      if (retiredTrigger && !awaitingEligibility) this.retiredDigestDeadline(digestDeadline);
      this.store.save(); return;
    }
    const claimFields = ['delivery', 'automaticCompletion', 'digestWindowUsedAt', 'retiredDigestAt'];
    const beforeClaim = Object.values(this.inbox.data.items).map(item => [item,
      Object.fromEntries(claimFields.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]))]);
    if (retiredTrigger) this.retiredDigestDeadline(digestDeadline);
    for (const item of triggers) item.digestWindowUsedAt ||= now;
    for (const item of due) { delete item.automaticCompletion; item.delivery = 'sending'; }
    try { this.store.save(); }
    catch (error) {
      // No Telegram request started. Restore only fields owned by this claim,
      // including one-shot clock metadata, before any later save can commit it.
      for (const [item, previous] of beforeClaim) for (const key of claimFields) {
        if (Object.hasOwn(previous, key)) item[key] = previous[key]; else delete item[key];
      }
      try { this.store.save(); } catch { /* The queued in-memory state can be saved on the next operation. */ }
      throw error;
    }
    try {
      await this.panel(`Your updates · ${due.length}\n\n${due.slice(0, 8).map(i => short(this.forDisplay(i).displayLabel || i.label, 110)).join('\n')}\n\nOpen Updates for details and to reply to the right conversation.`,
        { inline_keyboard: [[button('Updates', 'updates:0'), button('Needs attention', 'attention:0')]] }, undefined, 'digest',
        { silent: this.inbox.data.settings.routine === 'silent' });
      for (const item of due) item.delivery = 'delivered';
    } catch { for (const item of due) item.delivery = 'unknown'; }
    this.store.save();
  }
  async introduce() {
    if (!this.store.data.owner || this.inbox.data.announcement || this.a.stopping || this.activity.mode === 'paused') return;
    // Persist the claim before sending. An uncertain send is never replayed.
    this.inbox.data.announcement = 'sending'; this.store.save();
    try { await this.open('home'); this.inbox.data.announcement = 'delivered'; }
    catch { this.inbox.data.announcement = 'unknown'; }
    this.store.save();
  }
}
