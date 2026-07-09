// service worker:
//  1) ショートカット(commands)を受けてアクティブタブの全フレームへトリガーを配信
//  2) content scriptの依頼を受けて中継APIへPOST(cross-originのfetchはここで行う)
// 注意: カルテ本文をconsole等のログに出さないこと(PRD §5.3)

importScripts('config.js');

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'summarize-homeguiding') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  // frameIdを指定しないsendMessageは全フレームに届く。
  // 対象フレームの判定(activeElement === #homeguiding)はcontent script側で行う。
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'kyotaku-trigger' });
  } catch (_e) {
    // モバカル以外のタブ等、content scriptがいないタブでは何もしない
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'kyotaku-summarize') return;
  summarize(message.karte).then(sendResponse);
  return true; // 非同期でsendResponseする
});

async function summarize(karte) {
  const { API_BASE_URL, EXTENSION_TOKEN, TIMEOUT_MS } = self.KYOTAKU_CONFIG;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE_URL}/api/summarize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Extension-Token': EXTENSION_TOKEN
      },
      body: JSON.stringify({ karte }),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || `中継APIエラー (HTTP ${res.status})` };
    }
    if (typeof data.summary !== 'string' || !data.summary.trim()) {
      return { ok: false, error: '中継APIの応答に要約文が含まれていません' };
    }
    return { ok: true, summary: data.summary, preset: data.preset ?? null };
  } catch (e) {
    if (e.name === 'AbortError') {
      return { ok: false, error: `タイムアウトしました(${Math.round(self.KYOTAKU_CONFIG.TIMEOUT_MS / 1000)}秒)` };
    }
    return { ok: false, error: '中継APIに接続できませんでした' };
  } finally {
    clearTimeout(timer);
  }
}
