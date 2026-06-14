// PreisPilot – Telegram-Benachrichtigungen (ohne Zusatzpakete, direkt über die Bot-API)
'use strict';

async function tg(token, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.description || `Telegram-Fehler (${res.status})`);
  return data.result;
}

async function send(settings, text) {
  const t = settings.telegram || {};
  if (!t.enabled || !t.token || !t.chatId) return false;
  await tg(t.token, 'sendMessage', { chat_id: t.chatId, text, disable_web_page_preview: false });
  return true;
}

async function testBot(token) {
  const me = await tg(token, 'getMe', {});
  return { username: me.username, name: me.first_name };
}

// Findet die Chat-ID automatisch: Nutzer schreibt dem Bot einfach "Start", wir lesen es hier aus
async function detectChats(token) {
  const updates = await tg(token, 'getUpdates', { limit: 30 });
  const chats = new Map();
  for (const u of updates) {
    const msg = u.message || u.channel_post;
    if (msg && msg.chat) {
      const c = msg.chat;
      const label = c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username || String(c.id);
      chats.set(String(c.id), { id: String(c.id), label, type: c.type });
    }
  }
  return [...chats.values()];
}

module.exports = { send, testBot, detectChats };
