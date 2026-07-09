// content script(全フレームで動作)
// 自フレームのactiveElementが #homeguiding のときだけ反応し、
// #objective を読み取り → service worker経由で中継API → #homeguiding に書き込む。
// 注意: カルテ本文をconsoleに出さないこと(PRD §5.3)

(() => {
  'use strict';

  let processing = false;

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'kyotaku-trigger') return;
    // 正しいフレームだけが反応する(PRD §4.2-3 厳格判定)
    if (document.activeElement?.id !== 'homeguiding') return;
    run();
  });

  async function run() {
    if (processing) return;

    const homeguiding = document.getElementById('homeguiding');
    const objective = document.getElementById('objective');
    if (!homeguiding || !objective) {
      showError('対象の入力欄が見つかりません(画面構成が変わった可能性があります)');
      return;
    }

    const karte = objective.value;
    if (!karte.trim()) {
      showError('カルテ本文が空です');
      return;
    }
    if (karte.length > self.KYOTAKU_CONFIG.MAX_KARTE_CHARS) {
      showError(`カルテ本文が長すぎます(${self.KYOTAKU_CONFIG.MAX_KARTE_CHARS}字以内)`);
      return;
    }

    // 既存テキストがある場合は確認してから上書き(2026-07-09確定)
    if (homeguiding.value.trim()) {
      const ok = window.confirm('居宅療養管理指導欄に既存の記載があります。上書きしますか?');
      if (!ok) return;
    }

    processing = true;
    showSpinnerCursor(true);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'kyotaku-summarize', karte });
      if (!res?.ok) {
        showError(res?.error || '要約の生成に失敗しました');
        return; // homeguidingは変更しない(PRD §4.4)
      }
      writeValue(homeguiding, res.summary);
    } catch (_e) {
      showError('拡張内部でエラーが発生しました(拡張を再読み込みしてください)');
    } finally {
      showSpinnerCursor(false);
      processing = false;
    }
  }

  // ネイティブsetterで書き込み(PRD §3.4 実機確認済みの方式)
  function writeValue(textarea, text) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 控えめなローディング表示: マウスカーソルをスピナーにするだけ(2026-07-09確定)
  const CURSOR_STYLE_ID = 'kyotaku-cursor-style';
  function showSpinnerCursor(on) {
    document.getElementById(CURSOR_STYLE_ID)?.remove();
    if (!on) return;
    const style = document.createElement('style');
    style.id = CURSOR_STYLE_ID;
    style.textContent = 'html, body, textarea, input { cursor: progress !important; }';
    document.documentElement.appendChild(style);
  }

  // 失敗時のみ小さな通知を出す(成功は欄に文章が入ることで自明)
  function showError(text) {
    document.getElementById('kyotaku-error-toast')?.remove();
    const toast = document.createElement('div');
    toast.id = 'kyotaku-error-toast';
    toast.textContent = `自動要約: ${text}`;
    toast.style.cssText = [
      'position: fixed',
      'right: 12px',
      'bottom: 12px',
      'z-index: 2147483647',
      'max-width: 320px',
      'padding: 8px 12px',
      'background: #b3261e',
      'color: #fff',
      'font-size: 12px',
      'line-height: 1.5',
      'border-radius: 6px',
      'box-shadow: 0 2px 8px rgba(0,0,0,.3)'
    ].join(';');
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 5000);
  }
})();
