import { redact } from './core.mjs';

// These IDs come only from delivered bot notifications. Retain their source
// routes after removal, so a delayed reply can never fall through to General.
export function indexReplyIds(controls) {
  const index = new Map();
  for (const [id, route] of Object.entries(controls.store.data.desktopReplies || {})) {
    if (!route.inboxId) continue;
    if (!index.has(route.inboxId)) index.set(route.inboxId, []);
    index.get(route.inboxId).push(id);
  }
  return index;
}

export function notificationIds(controls, item, replyIds = indexReplyIds(controls)) {
  return [...new Set([...(item.messageIds || []), ...(item.mediaMessageIds || []),
    ...Object.keys(item.notificationMessages || {}),
    ...(replyIds.get(item.id) || [])].map(String))]
    .filter(id => /^[1-9]\d*$/.test(id) && !controls.inbox.data.panels[id]);
}

export async function cleanupNotification(controls, item, limit, replyIds) {
  item.notificationMessages ||= {};
  const answers = item.replySentAt && item.choiceQuestions?.map(q => {
    const claim = item.choiceSubmissions?.[q.index];
    return claim?.status === 'submitted' ? q.title + '\n' + claim.answer : null;
  });
  const receipt = answers?.length && answers.every(Boolean) &&
    redact([item.label, 'Answer sent', ...answers].join('\n\n'), [controls.a.telegram.token]);
  return cleanupMessages(controls, item.notificationMessages, notificationIds(controls, item, replyIds), limit,
    { deleteRequested: item.status === 'reviewed' && item.removeReviewedNotification,
      receiptFor: id => receipt && receipt.length <= 3900 && item.choiceMarkup?.[id]?.multipart === false && receipt });
}

export async function cleanupPanel(controls, id) {
  const panel = controls.inbox.data.panels[id];
  if (!panel?.dismissedAt || !/^[1-9]\d*$/.test(String(id))) return 0;
  if (!panel.cleanup) {
    panel.cleanup = { sentAt: panel.sentAt };
    controls.store.save(); // Retain the cleanup job if the listener exits during deletion.
  }
  return cleanupMessages(controls, { [id]: panel.cleanup }, [String(id)], 1);
}

export async function cleanupHousekeeping(controls, id) {
  const record = controls.inbox.data.housekeeping?.[id];
  if (!record?.dismissedAt || !record.cleanup || !/^[1-9]\d*$/.test(String(id))) return 0;
  return cleanupMessages(controls, { [id]: record.cleanup }, [String(id)], 1, { editable: record.kind === 'help' });
}

async function cleanupMessages(controls, messages, ids, limit, { editable = true, deleteRequested = false, receiptFor } = {}) {
  const { inbox, store, a } = controls;
  let count = 0;
  for (const id of ids) {
    const entry = messages[id] ||= {};
    const newlyRequested = deleteRequested && !entry.deleteRequested;
    const closed = ['closed', 'manual'].includes(entry.status);
    if (['deleted', 'missing'].includes(entry.status) || (closed && !newlyRequested) || entry.retryAt > inbox.now()) continue;
    if (count >= limit) break;
    count++;
    if (newlyRequested) {
      entry.deleteRequested = true;
      if (closed) delete entry.status;
    }
    // Old records may lack a delivery timestamp. Ask Telegram once instead of
    // assuming a recently resent copy has the age of its original question.
    const tooOld = entry.sentAt && inbox.now() - entry.sentAt >= 48 * 60 * 60_000;
    const payload = { chat_id: store.data.owner.chatId, message_id: Number(id) };
    try {
      if (entry.deleteRequested && !tooOld && entry.status !== 'close-pending') {
        try {
          await a.telegram.call('deleteMessage', payload);
          entry.status = 'deleted'; entry.handledAt = inbox.now();
          delete entry.retryAt; store.save(); continue;
        } catch (error) {
          if (error.telegramReason === 'message-missing') {
            entry.status = 'missing'; entry.handledAt = inbox.now();
            delete entry.retryAt; store.save(); continue;
          }
          if (error.telegramReason !== 'message-cannot-delete') throw error;
          entry.status = 'close-pending'; store.save();
        }
      }
      if (!editable) {
        entry.status = 'manual'; entry.handledAt = inbox.now(); delete entry.retryAt; store.save(); continue;
      }
      const receipt = receiptFor?.(id);
      const reply_markup = { inline_keyboard: [] };
      if (receipt) await a.telegram.call('editMessageText', { ...payload, reply_markup, text: receipt, link_preview_options: { is_disabled: true } });
      else await a.telegram.call('editMessageReplyMarkup', { ...payload, reply_markup });
      entry.status = 'closed'; entry.handledAt = inbox.now(); delete entry.retryAt;
    } catch (error) {
      if (error.telegramReason === 'message-missing' || error.telegramReason === 'message-unchanged') {
        entry.status = error.telegramReason === 'message-missing' ? 'missing' : 'closed';
        entry.handledAt = inbox.now(); delete entry.retryAt;
      } else entry.retryAt = inbox.now() + Math.max(60_000, (error.retryAfter || 0) * 1000);
    }
    store.save();
  }
  return count;
}
