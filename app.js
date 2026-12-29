import { WRITING_TOPICS } from './data.js';

const $ = (id) => document.getElementById(id);
const STORAGE_PREFIX = 'type_memo_ta1_v1';

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'am', 'be', 'been', 'to', 'of', 'in', 'on', 'at',
  'for', 'and', 'or', 'but', 'with', 'from', 'by', 'as', 'it', 'its', 'he', 'she', 'we', 'they',
  'i', 'my', 'our', 'his', 'her', 'their', 'this', 'that', 'these', 'those', 'very', 'so', 'not',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'can', 'me', 'him', 'us', 'them', 'about',
]);

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}:${key}`);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLS(key, val) {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}:${key}`, JSON.stringify(val));
  } catch {
    // ignore
  }
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function countWords(text) {
  const m = String(text || '').trim().match(/\S+/g);
  return m ? m.length : 0;
}

const state = {
  theme: readLS('theme', 'dark'),
  customTopics: readLS('customTopics', []),
  progress: readLS('progress', {}), // topicId -> { 1: true, 2: true, 3: true, 4: true }
  topicId: readLS('lastTopicId', WRITING_TOPICS[0].id),
  level: 1, // 1..4
  emailMode: false,
  sentences: [],
  activeSubset: null, // array of sentence indices when retrying wrong ones
  curPos: 0, // index into activeList
  typed: '',
  peeking: false,
  peekTimer: null,
  startedAt: null,
  totalKeystrokes: 0,
  wrongKeystrokes: 0,
  mistypedWords: {}, // word -> count
  sentenceStatus: {}, // pos -> 'done' | 'warn'
  fullShowHints: false,
};

function getAllTopics() {
  return [...WRITING_TOPICS, ...state.customTopics];
}

function getCurrentTopic() {
  return getAllTopics().find((t) => t.id === state.topicId) || WRITING_TOPICS[0];
}

function buildSentenceList(topic, useEmail) {
  const base = topic.sentences.map((s) => ({ ...s }));
  if (topic.supportsEmail && useEmail) {
    const out = [];
    if (topic.emailOpen) out.push({ ...topic.emailOpen });
    // Skip first/last sentence if replaced by email wrapper, or keep cleanly
    const middle = base.slice(0, base.length - 1);
    out.push(...middle);
    if (topic.emailClose) out.push({ ...topic.emailClose });
    return out;
  }
  return base;
}

function getActiveSentences() {
  if (Array.isArray(state.activeSubset) && state.activeSubset.length > 0) {
    return state.activeSubset.map((i) => state.sentences[i]).filter(Boolean);
  }
  return state.sentences;
}

function computeMaskArray(sentenceText) {
  // For Level 2: mask ~45% of content words (keep 1st letter visible)
  const masked = new Array(sentenceText.length).fill(false);
  const regex = /[A-Za-z']+/g;
  let match;
  let contentIdx = 0;
  while ((match = regex.exec(sentenceText)) !== null) {
    const word = match[0];
    const lower = word.toLowerCase();
    if (word.length >= 4 && !STOP_WORDS.has(lower)) {
      contentIdx += 1;
      if (contentIdx % 2 === 1) {
        for (let i = match.index + 1; i < match.index + word.length; i += 1) {
          masked[i] = true;
        }
      }
    }
  }
  return masked;
}

function getWordAtIndex(text, idx) {
  let start = idx;
  while (start > 0 && /[A-Za-z'-]/.test(text[start - 1])) start -= 1;
  let end = idx;
  while (end < text.length && /[A-Za-z'-]/.test(text[end])) end += 1;
  return text.slice(start, end).toLowerCase();
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  $('themeBtn').textContent = state.theme === 'dark' ? '☀' : '☾';
}

function loadTopic(topicId, { keepLevel = true } = {}) {
  const found = getAllTopics().find((t) => t.id === topicId) || WRITING_TOPICS[0];
  state.topicId = found.id;
  writeLS('lastTopicId', found.id);
  state.emailMode = Boolean(found.supportsEmail && found.defaultEmail);
  if (!keepLevel) state.level = 1;
  rebuildSession();
}

function rebuildSession(subsetIndices = null) {
  const topic = getCurrentTopic();
  state.sentences = buildSentenceList(topic, state.emailMode);
  state.activeSubset = subsetIndices;
  state.curPos = 0;
  state.typed = '';
  state.peeking = false;
  state.startedAt = null;
  state.totalKeystrokes = 0;
  state.wrongKeystrokes = 0;
  state.mistypedWords = {};
  state.sentenceStatus = {};

  $('currentTopicLabel').textContent = topic.shortTitle || topic.title;
  const emailBtn = $('emailToggleBtn');
  emailBtn.hidden = !topic.supportsEmail;
  emailBtn.classList.toggle('is-on', state.emailMode);
  $('emailToggleState').textContent = state.emailMode ? 'BẬT' : 'TẮT';

  document.querySelectorAll('.mode-tab').forEach((b) => {
    b.classList.toggle('is-active', Number(b.dataset.level) === state.level);
  });

  $('summaryStage').hidden = true;
  if (state.level === 4) {
    $('typingStage').hidden = true;
    $('fullStage').hidden = false;
    renderFullStage();
  } else {
    $('fullStage').hidden = true;
    $('typingStage').hidden = false;
    renderTypingStage();
    focusTypingInput();
  }
}

function focusTypingInput() {
  const input = $('typingInput');
  input.value = state.typed;
  input.focus({ preventScroll: true });
  $('focusOverlay').hidden = true;
}

function renderDots() {
  const list = getActiveSentences();
  const host = $('sentenceDots');
  host.innerHTML = list
    .map((_, i) => {
      const cls = ['s-dot'];
      if (i === state.curPos) cls.push('is-current');
      else if (state.sentenceStatus[i] === 'done') cls.push('is-done');
      else if (state.sentenceStatus[i] === 'warn') cls.push('is-warn');
      return `<button type="button" class="${cls.join(' ')}" data-dot="${i}">${i + 1}</button>`;
    })
    .join('');
  host.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      jumpToSentence(Number(b.dataset.dot));
    });
  });
}

function renderTypingStage() {
  const list = getActiveSentences();
  const item = list[state.curPos];
  if (!item) return;

  renderDots();

  $('cueStepLabel').textContent = `Câu ${state.curPos + 1} / ${list.length}`;
  $('cueViText').textContent = item.vi || 'Gõ lại câu tiếng Anh theo trí nhớ:';

  const hints = (item.hint || '')
    .split('·')
    .map((h) => h.trim())
    .filter(Boolean);
  $('cueHints').innerHTML = hints.map((h) => `<span class="hint-chip">${escHtml(h)}</span>`).join('');

  const target = item.en;
  const typed = state.typed;
  const maskArr = state.level === 2 ? computeMaskArray(target) : null;

  const spans = [];
  for (let i = 0; i < target.length; i += 1) {
    const ch = target[i];
    const isTyped = i < typed.length;
    const isCaret = i === typed.length;
    const cls = ['ch'];
    if (ch === ' ') cls.push('is-space');
    if (isCaret) cls.push('is-caret');

    let displayChar = ch;
    if (isTyped) {
      if (typed[i] === ch) {
        cls.push('is-ok');
      } else {
        cls.push('is-err');
        displayChar = ch === ' ' ? '·' : typed[i];
      }
    } else if (state.peeking) {
      cls.push('is-peek');
    } else if (state.level === 2 && maskArr[i]) {
      cls.push('is-masked');
      displayChar = '·';
    } else if (state.level === 3) {
      cls.push('is-blind');
    }

    spans.push(`<span class="${cls.join(' ')}">${escHtml(displayChar)}</span>`);
  }

  if (typed.length >= target.length) {
    spans.push('<span class="ch ch-end is-caret">&nbsp;</span>');
  }

  $('charStream').innerHTML = spans.join('');

  // Telemetry
  const totalWordsAll = list.reduce((sum, s) => sum + countWords(s.en), 0);
  $('telWords').textContent = String(totalWordsAll);
  updateTelemetry();
}

function updateTelemetry() {
  let wpm = 0;
  if (state.startedAt && state.totalKeystrokes > 0) {
    const mins = Math.max(0.05, (Date.now() - state.startedAt) / 60000);
    const correctChars = Math.max(0, state.totalKeystrokes - state.wrongKeystrokes);
    wpm = Math.round(correctChars / 5 / mins);
  }
  const acc =
    state.totalKeystrokes > 0
      ? Math.max(0, Math.round(((state.totalKeystrokes - state.wrongKeystrokes) / state.totalKeystrokes) * 100))
      : 100;
  $('telWpm').textContent = String(wpm);
  $('telAcc').textContent = `${acc}%`;

  const list = getActiveSentences();
  const target = list[state.curPos]?.en || '';
  if (state.typed.length === target.length && state.typed !== target) {
    $('telTip').textContent = 'Còn chữ đỏ sai chính tả — bấm Backspace sửa chuẩn để qua câu!';
  } else if (state.level === 3) {
    $('telTip').textContent = 'Nhìn dàn ý Việt rồi gõ Anh · Quên 1 từ bấm Tab · Soi câu giữ Alt';
  } else {
    $('telTip').textContent = 'Gõ chuẩn tới dấu chấm cuối câu để tự động nhảy câu tiếp theo';
  }
}

function jumpToSentence(pos) {
  const list = getActiveSentences();
  if (pos < 0 || pos >= list.length) return;
  state.curPos = pos;
  state.typed = '';
  state.peeking = false;
  $('typingInput').value = '';
  renderTypingStage();
  focusTypingInput();
}

function handleTypingInputChange() {
  if (state.level === 4 || !$('summaryStage').hidden) return;
  const list = getActiveSentences();
  const item = list[state.curPos];
  if (!item) return;

  const target = item.en;
  let nextVal = $('typingInput').value;
  if (nextVal.length > target.length) {
    nextVal = nextVal.slice(0, target.length);
    $('typingInput').value = nextVal;
  }

  if (!state.startedAt && nextVal.length > 0) {
    state.startedAt = Date.now();
  }

  if (nextVal.length > state.typed.length) {
    const added = nextVal.length - state.typed.length;
    for (let k = state.typed.length; k < nextVal.length; k += 1) {
      state.totalKeystrokes += 1;
      if (nextVal[k] !== target[k]) {
        state.wrongKeystrokes += 1;
        state.sentenceStatus[state.curPos] = 'warn';
        const w = getWordAtIndex(target, k);
        if (w) state.mistypedWords[w] = (state.mistypedWords[w] || 0) + 1;
      }
    }
    void added;
  }

  state.typed = nextVal;
  renderTypingStage();

  // Exact match completion -> smooth advance!
  if (state.typed === target) {
    if (state.sentenceStatus[state.curPos] !== 'warn') {
      state.sentenceStatus[state.curPos] = 'done';
    }
    if (state.curPos < list.length - 1) {
      setTimeout(() => {
        state.curPos += 1;
        state.typed = '';
        $('typingInput').value = '';
        renderTypingStage();
        focusTypingInput();
      }, 140);
    } else {
      finishTypingLevel();
    }
  }
}

function revealNextWord() {
  if (state.level === 4) return;
  const list = getActiveSentences();
  const item = list[state.curPos];
  if (!item) return;
  const target = item.en;

  // Find first mismatch or end of typed
  let idx = 0;
  while (idx < state.typed.length && idx < target.length && state.typed[idx] === target[idx]) {
    idx += 1;
  }
  if (idx >= target.length) return;

  // Advance to end of next word (plus following space if any)
  let end = idx;
  while (end < target.length && target[end] === ' ') end += 1;
  while (end < target.length && target[end] !== ' ') end += 1;
  if (end < target.length && target[end] === ' ') end += 1;

  const revealedWord = getWordAtIndex(target, idx);
  if (revealedWord) {
    state.mistypedWords[revealedWord] = (state.mistypedWords[revealedWord] || 0) + 1;
  }
  state.sentenceStatus[state.curPos] = 'warn';
  state.typed = target.slice(0, end);
  $('typingInput').value = state.typed;
  renderTypingStage();
  focusTypingInput();

  if (state.typed === target) {
    if (state.curPos < list.length - 1) {
      setTimeout(() => jumpToSentence(state.curPos + 1), 220);
    } else {
      finishTypingLevel();
    }
  }
}

function triggerQuickPeek(durationMs = 1500) {
  if (state.peekTimer) clearTimeout(state.peekTimer);
  state.peeking = true;
  renderTypingStage();
  state.peekTimer = setTimeout(() => {
    state.peeking = false;
    renderTypingStage();
  }, durationMs);
}

function markLevelDone(topicId, level) {
  state.progress[topicId] = state.progress[topicId] || {};
  state.progress[topicId][level] = true;
  writeLS('progress', state.progress);
}

function finishTypingLevel() {
  const topic = getCurrentTopic();
  markLevelDone(topic.id, state.level);

  const list = getActiveSentences();
  const totalWords = list.reduce((sum, s) => sum + countWords(s.en), 0);
  const mins = state.startedAt ? Math.max(0.05, (Date.now() - state.startedAt) / 60000) : 1;
  const correctChars = Math.max(0, state.totalKeystrokes - state.wrongKeystrokes);
  const wpm = Math.round(correctChars / 5 / mins);
  const acc =
    state.totalKeystrokes > 0
      ? Math.max(0, Math.round(((state.totalKeystrokes - state.wrongKeystrokes) / state.totalKeystrokes) * 100))
      : 100;

  const mistakes = Object.entries(state.mistypedWords)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);

  const warnIndices = [];
  list.forEach((_, idx) => {
    if (state.sentenceStatus[idx] === 'warn') {
      const origIdx = Array.isArray(state.activeSubset) ? state.activeSubset[idx] : idx;
      warnIndices.push(origIdx);
    }
  });

  $('typingStage').hidden = true;
  $('summaryStage').hidden = false;

  const nextLevel = state.level < 4 ? state.level + 1 : null;
  const nextNames = { 2: 'Cấp 2 · Khuyết chữ', 3: 'Cấp 3 · Việt → Anh', 4: 'Cấp 4 · Thi full đoạn' };

  $('summaryCard').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
      <div>
        <div class="cue-step">HOÀN THÀNH CẤP ${state.level}</div>
        <h2 style="margin:4px 0 0;font-size:20px;">${escHtml(topic.title)}</h2>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        ${
          warnIndices.length > 0
            ? `<button class="ghost-btn" id="retryWarnBtn" type="button">Gõ lại ${warnIndices.length} câu từng vấp</button>`
            : ''
        }
        <button class="ghost-btn" id="replayLevelBtn" type="button">Gõ lại Cấp ${state.level}</button>
        ${
          nextLevel
            ? `<button class="primary-btn" id="advanceLevelBtn" type="button">Lên ${nextNames[nextLevel]} →</button>`
            : ''
        }
      </div>
    </div>

    <div class="summary-metrics">
      <div class="s-box"><div class="s-box-label">Tốc độ</div><div class="s-box-val">${wpm} <span style="font-size:13px;font-weight:500;">WPM</span></div></div>
      <div class="s-box"><div class="s-box-label">Độ chính xác</div><div class="s-box-val" style="color:var(--ok)">${acc}%</div></div>
      <div class="s-box"><div class="s-box-label">Tổng số từ</div><div class="s-box-val">${totalWords}</div></div>
      <div class="s-box"><div class="s-box-label">Lỗi gõ / gợi ý</div><div class="s-box-val" style="color:${state.wrongKeystrokes > 0 ? 'var(--accent)' : 'var(--ok)'}">${state.wrongKeystrokes}</div></div>
    </div>

    <div>
      <div style="font-size:13px;font-weight:600;color:var(--text-muted);">
        ${mistakes.length > 0 ? 'Các từ bạn cần chú ý chính tả / dễ quên:' : 'Tuyệt vời! Bạn không gõ sai hay cần gợi ý từ nào.'}
      </div>
      ${
        mistakes.length > 0
          ? `<div class="mistake-chips">${mistakes.map(([w, c]) => `<span class="m-chip">${escHtml(w)} ×${c}</span>`).join('')}</div>`
          : ''
      }
    </div>
  `;

  $('replayLevelBtn').addEventListener('click', () => rebuildSession(null));
  const retryWarn = $('retryWarnBtn');
  if (retryWarn) {
    retryWarn.addEventListener('click', () => rebuildSession(warnIndices));
  }
  const adv = $('advanceLevelBtn');
  if (adv && nextLevel) {
    adv.addEventListener('click', () => {
      state.level = nextLevel;
      rebuildSession(null);
    });
  }
}

/* ============================================================
   LEVEL 4: FULL ESSAY BLIND TEST & LCS WORD DIFF
   ============================================================ */
function renderFullStage() {
  const list = state.sentences;
  $('fullOutlineCount').textContent = String(list.length);
  $('toggleFullHintsBtn').textContent = state.fullShowHints ? 'Ẩn từ khóa' : 'Hiện từ khóa';

  $('fullOutlineList').innerHTML = list
    .map(
      (s) => `
      <li>
        ${escHtml(s.vi)}
        ${state.fullShowHints && s.hint ? `<span class="outline-hint-inline">${escHtml(s.hint)}</span>` : ''}
      </li>`
    )
    .join('');

  $('fullTextarea').value = '';
  $('fullDiffCard').hidden = true;
  updateFullWordCount();
}

function updateFullWordCount() {
  const wc = countWords($('fullTextarea').value);
  const pill = $('fullWordCount');
  pill.textContent = `${wc} / 150–200 từ`;
  pill.classList.toggle('is-good', wc >= 150 && wc <= 200);
}

function tokenizeWords(str) {
  return String(str || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function normWord(w) {
  return w.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '').toLowerCase();
}

function computeWordDiff(expectedWords, actualWords) {
  const n = expectedWords.length;
  const m = actualWords.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));

  for (let i = n - 1; i >= 0; i -= 1) {
    const ew = normWord(expectedWords[i]);
    for (let j = m - 1; j >= 0; j -= 1) {
      if (ew === normWord(actualWords[j])) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  let matched = 0;
  while (i < n && j < m) {
    if (normWord(expectedWords[i]) === normWord(actualWords[j])) {
      // Exact case/spelling check
      const exact = expectedWords[i] === actualWords[j];
      out.push({ type: exact ? 'ok' : 'ok', text: actualWords[j] });
      matched += 1;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'miss', text: expectedWords[i] });
      i += 1;
    } else {
      out.push({ type: 'err', text: actualWords[j] });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: 'miss', text: expectedWords[i] });
    i += 1;
  }
  while (j < m) {
    out.push({ type: 'err', text: actualWords[j] });
    j += 1;
  }

  return { ops: out, matched, totalExpected: n, totalActual: m };
}

function gradeFullEssay() {
  const expectedText = state.sentences.map((s) => s.en).join(' ');
  const actualText = $('fullTextarea').value.trim();
  const expectedWords = tokenizeWords(expectedText);
  const actualWords = tokenizeWords(actualText);

  const diff = computeWordDiff(expectedWords, actualWords);
  const pct = diff.totalExpected > 0 ? Math.round((diff.matched / diff.totalExpected) * 100) : 0;

  if (pct >= 80) {
    markLevelDone(getCurrentTopic().id, 4);
  }

  const htmlWords = diff.ops
    .map((op) => {
      if (op.type === 'ok') return `<span class="dw-ok">${escHtml(op.text)}</span>`;
      if (op.type === 'err') return `<span class="dw-err" title="Từ thừa hoặc sai chính tả">${escHtml(op.text)}</span>`;
      return `<span class="dw-miss" title="Từ bị thiếu / chuẩn mẫu">${escHtml(op.text)}</span>`;
    })
    .join(' ');

  const card = $('fullDiffCard');
  card.hidden = false;
  card.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
      <div>
        <strong style="font-size:15.5px;">Kết quả đối chiếu: <span style="color:${pct >= 85 ? 'var(--ok)' : 'var(--accent)'}">${pct}% khớp mẫu</span></strong>
        <div class="topic-row-meta">Bạn gõ ${diff.totalActual} từ · Mẫu chuẩn ${diff.totalExpected} từ · <span class="dw-ok">Xanh = đúng</span> · <span class="dw-err">Đỏ gạch = sai/thừa</span> · <span class="dw-miss">Khung vàng = từ thiếu/chuẩn</span></div>
      </div>
      <button class="ghost-btn" id="jumpL3Btn" type="button">Quay lại Cấp 3 ôn từng câu</button>
    </div>
    <div class="diff-words">${htmlWords}</div>
  `;

  $('jumpL3Btn').addEventListener('click', () => {
    state.level = 3;
    rebuildSession(null);
  });
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ============================================================
   MODALS: TOPICS & CUSTOM ESSAY
   ============================================================ */
function closeModals() {
  $('backdrop').hidden = true;
  $('topicsModal').hidden = true;
  $('customModal').hidden = true;
}

function openTopicsModal() {
  const topics = getAllTopics();
  $('topicsList').innerHTML = topics
    .map((t) => {
      const wc = t.sentences.reduce((s, x) => s + countWords(x.en), 0);
      const prog = state.progress[t.id] || {};
      return `
      <button type="button" class="topic-row ${t.id === state.topicId ? 'is-active' : ''}" data-tid="${escHtml(t.id)}">
        <div>
          <div class="topic-row-title">${escHtml(t.title)}</div>
          <div class="topic-row-meta">${escHtml(t.group || 'Bài tự dán')} · ${t.sentences.length} câu · ~${wc} từ ${t.supportsEmail ? '· Hỗ trợ khung Email/Thư' : ''}</div>
        </div>
        <div class="lvl-badges">
          ${[1, 2, 3, 4].map((lv) => `<span class="lvl-b ${prog[lv] ? 'is-done' : ''}">${lv}</span>`).join('')}
        </div>
      </button>`;
    })
    .join('');

  $('topicsList').querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      closeModals();
      loadTopic(b.dataset.tid, { keepLevel: true });
    });
  });

  $('backdrop').hidden = false;
  $('topicsModal').hidden = false;
}

function openCustomModal() {
  $('backdrop').hidden = false;
  $('customModal').hidden = false;
  $('customTitle').focus();
}

function handleCustomSubmit(e) {
  e.preventDefault();
  const title = $('customTitle').value.trim();
  const rawEn = $('customEn').value.trim();
  const rawVi = $('customVi').value.trim();
  if (!title || !rawEn) return;

  const enSentences = rawEn
    .replace(/\s+/g, ' ')
    .match(/[^.!?]+[.!?]+|[^.!?]+$/g)
    ?.map((s) => s.trim())
    .filter(Boolean) || [rawEn];

  const viLines = rawVi
    ? rawVi.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];

  const newTopic = {
    id: `custom_${Date.now()}`,
    group: 'Bài tự dán',
    title,
    shortTitle: title.slice(0, 26),
    supportsEmail: false,
    sentences: enSentences.map((en, i) => ({
      vi: viLines[i] || `Câu ${i + 1} / ${enSentences.length}`,
      hint: '',
      en,
    })),
  };

  state.customTopics.unshift(newTopic);
  writeLS('customTopics', state.customTopics);
  $('customForm').reset();
  closeModals();
  loadTopic(newTopic.id, { keepLevel: false });
}

/* ============================================================
   EVENTS & INIT
   ============================================================ */
function bindEvents() {
  $('themeBtn').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    writeLS('theme', state.theme);
    applyTheme();
  });

  $('openTopicsBtn').addEventListener('click', openTopicsModal);
  $('closeTopicsBtn').addEventListener('click', closeModals);
  $('openCustomBtn').addEventListener('click', openCustomModal);
  $('closeCustomBtn').addEventListener('click', closeModals);
  $('backdrop').addEventListener('click', closeModals);
  $('customForm').addEventListener('submit', handleCustomSubmit);

  $('emailToggleBtn').addEventListener('click', () => {
    state.emailMode = !state.emailMode;
    rebuildSession(null);
  });

  document.querySelectorAll('.mode-tab').forEach((b) => {
    b.addEventListener('click', () => {
      state.level = Number(b.dataset.level);
      rebuildSession(null);
    });
  });

  $('prevSentenceBtn').addEventListener('click', () => jumpToSentence(state.curPos - 1));
  $('nextSentenceBtn').addEventListener('click', () => jumpToSentence(state.curPos + 1));
  $('hintWordBtn').addEventListener('click', revealNextWord);
  $('peekBtn').addEventListener('click', () => triggerQuickPeek(1800));
  $('restartSentenceBtn').addEventListener('click', () => jumpToSentence(state.curPos));

  const canvas = $('typingCanvas');
  const input = $('typingInput');
  canvas.addEventListener('click', focusTypingInput);
  input.addEventListener('input', handleTypingInputChange);
  input.addEventListener('blur', () => {
    if (state.level !== 4 && $('summaryStage').hidden && $('backdrop').hidden) {
      $('focusOverlay').hidden = false;
    }
  });
  input.addEventListener('focus', () => {
    $('focusOverlay').hidden = true;
  });

  document.addEventListener('keydown', (e) => {
    if (!$('backdrop').hidden) {
      if (e.key === 'Escape') closeModals();
      return;
    }
    if (state.level === 4 || !$('summaryStage').hidden) return;

    if (e.key === 'Tab') {
      e.preventDefault();
      revealNextWord();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      jumpToSentence(state.curPos);
    } else if (e.key === 'Alt') {
      if (!state.peeking) {
        state.peeking = true;
        renderTypingStage();
      }
    } else if (document.activeElement !== input && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      focusTypingInput();
    }
  });

  document.addEventListener('keyup', (e) => {
    if (e.key === 'Alt' && state.peeking && !state.peekTimer) {
      state.peeking = false;
      renderTypingStage();
    }
  });

  $('toggleFullHintsBtn').addEventListener('click', () => {
    state.fullShowHints = !state.fullShowHints;
    $('toggleFullHintsBtn').textContent = state.fullShowHints ? 'Ẩn từ khóa' : 'Hiện từ khóa';
    const list = state.sentences;
    $('fullOutlineList').innerHTML = list
      .map(
        (s) => `
        <li>
          ${escHtml(s.vi)}
          ${state.fullShowHints && s.hint ? `<span class="outline-hint-inline">${escHtml(s.hint)}</span>` : ''}
        </li>`
      )
      .join('');
  });
  $('fullTextarea').addEventListener('input', updateFullWordCount);
  $('clearFullBtn').addEventListener('click', () => {
    $('fullTextarea').value = '';
    $('fullDiffCard').hidden = true;
    updateFullWordCount();
    $('fullTextarea').focus();
  });
  $('gradeFullBtn').addEventListener('click', gradeFullEssay);
}

applyTheme();
bindEvents();
loadTopic(state.topicId, { keepLevel: false });
