const $ = (id) => document.getElementById(id);
let current = null;
const error = (message = '') => { $('error').hidden = !message; $('error').textContent = message; };
const label = (value) => String(value || 'UNKNOWN').replaceAll('_', ' ');
async function request(path, options = {}) { const r = await fetch(path, options); const data = await r.json().catch(() => ({})); if (!r.ok) throw new Error(data.error || '请求失败'); return data; }
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char])); }
function setStatus(id, message, isError = false) { const el = $(id); el.textContent = message; el.classList.toggle('is-error', isError); }
function formatTime(value) { return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : ''; }

// ---- 状态与会话 ----
function render(data) {
  current = data.current; error('');
  const database = data.database;
  $('db-state').textContent = database?.healthy ? '数据库正常' : '数据库异常';
  $('service-state').textContent = data.available ? 'ONLINE' : 'OFFLINE';
  $('service-detail').textContent = data.available ? `WAHA API 可用 · ${data.sessions.length} 个会话` : '无法连接 WAHA API';
  const state = current?.status || 'ABSENT';
  $('session-state').textContent = label(state); $('connection-state').textContent = state === 'WORKING' ? 'CONNECTED' : state === 'SCAN_QR_CODE' ? 'AWAITING QR' : 'NOT CONNECTED';
  $('connection-detail').textContent = current?.me?.id || (state === 'SCAN_QR_CODE' ? '请扫描本机二维码' : current ? '会话尚未认证' : '尚未创建 default 会话');
  $('session-copy').textContent = current ? `当前状态：${label(state)}。` : '先创建停止态会话；此操作不会连接 WhatsApp。';
  $('create').disabled = !!current; $('start').disabled = !current || ['WORKING', 'STARTING'].includes(state);
  const qrReady = state === 'SCAN_QR_CODE'; $('qr-refresh').disabled = !qrReady;
  $('pair-request').disabled = !qrReady;
  $('pair-phone').disabled = !qrReady;
  $('pair-copy').textContent = qrReady ? '输入国际号码（仅数字）以获取一次性配对码；号码和配对码不会保存。' : current ? '电话配对码仅在会话等待连接时可获取。当前会话无需重新配对。' : '请先创建并启动 default 会话。';
  if (!qrReady) { $('pair-code').hidden = true; $('pair-code-value').textContent = ''; }
  if (!qrReady) $('qr-frame').innerHTML = `<span>${current ? '启动会话以获取二维码' : '等待会话启动'}</span>`;
  $('status-line').lastElementChild.textContent = `WAHA ${data.available ? 'ONLINE' : 'OFFLINE'} · ${label(state)}`;
}
async function load() { try { render(await request('/api/status')); } catch (e) { error(e.message); $('service-state').textContent = 'OFFLINE'; } }
async function action(path) { try { render(await request(path, { method: 'POST' })); } catch (e) { error(e.message); } }
async function qr() {
  try {
    const r = await fetch(`/api/default/qr?ts=${Date.now()}`);
    if (!r.ok) throw new Error((await r.json()).error || '二维码暂不可用');
    const blob = await r.blob(); $('qr-frame').innerHTML = '';
    const img = document.createElement('img'); img.alt = 'WhatsApp 登录二维码'; img.src = URL.createObjectURL(blob); $('qr-frame').append(img); error('');
  } catch (e) { error(e.message); }
}
async function pairingCode() {
  const phone = $('pair-phone').value.replace(/\D/g, '');
  if (!/^\d{8,15}$/.test(phone)) return error('请输入有效的国际电话号码（仅数字，8–15 位）。');
  $('pair-request').disabled = true;
  try {
    const data = await request('/api/default/pairing-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phoneNumber: phone }) });
    $('pair-phone').value = '';
    $('pair-code-value').textContent = data.code;
    $('pair-code').hidden = false;
    error('');
  } catch (e) { error(e.message); }
  finally { $('pair-request').disabled = current?.status !== 'SCAN_QR_CODE'; }
}

// ---- 回复设置 ----
function renderSchedule(schedule) {
  $('schedule').innerHTML = schedule.map((entry, index) => `<div class="day-slot"><label><input type="checkbox" data-enabled="${index}" ${entry.enabled ? 'checked' : ''} />${entry.day}</label><input type="time" data-start="${index}" value="${entry.start}" /><input type="time" data-end="${index}" value="${entry.end}" /></div>`).join('');
}
function settingsPayload() {
  const weeklySchedule = Array.from({ length: 7 }, (_, index) => ({
    enabled: document.querySelector(`[data-enabled="${index}"]`).checked,
    start: document.querySelector(`[data-start="${index}"]`).value,
    end: document.querySelector(`[data-end="${index}"]`).value,
  }));
  return {
    globalAutoReplyEnabled: $('global-auto-reply').checked,
    autoReplyEnabled: $('auto-reply').checked,
    weeklySchedule,
    defaultReply: $('default-reply').value,
    persona: $('persona').value,
    systemPrompt: $('system-prompt').value,
    knowledgeBase: $('knowledge-base').value,
    timezone: 'Asia/Shanghai',
    aiBaseUrl: $('ai-base-url').value,
    aiModel: $('ai-model').value,
    humanTakeoverMinutes: Number($('human-takeover-minutes').value),
    humanFallbackMinutes: Number($('human-fallback-minutes').value),
    aiApiKey: $('ai-api-key').value,
    clearAiApiKey: $('clear-ai-api-key').checked,
  };
}
function renderDocuments(documents) {
  $('document-list').innerHTML = documents.length ? documents.map((document) => `<li><button class="document-view" type="button" data-document-view="${document.id}">${escapeHtml(document.filename)}</button><span>${Math.ceil(document.sizeBytes / 1024)} KB · ${new Date(document.createdAt).toLocaleDateString('zh-CN')}</span><button class="document-delete" type="button" data-document-delete="${document.id}">删除</button></li>`).join('') : '<li>暂无文件</li>';
  document.querySelectorAll('[data-document-view]').forEach((button) => { button.onclick = () => window.open(`/api/knowledge/documents/${button.dataset.documentView}`, '_blank', 'noopener'); });
  document.querySelectorAll('[data-document-delete]').forEach((button) => { button.onclick = async () => { if (!window.confirm('确定删除此本地知识文件吗？此操作不可恢复。')) return; try { renderDocuments((await request(`/api/knowledge/documents/${button.dataset.documentDelete}`, { method: 'DELETE' })).documents); } catch (e) { error(e.message); } }; });
}
function renderSettings(data) {
  const settings = data.settings;
  $('global-auto-reply').checked = settings.globalAutoReplyEnabled;
  $('auto-reply').checked = settings.autoReplyEnabled;
  $('auto-reply-state').textContent = settings.globalAutoReplyEnabled ? '全局全天已启用' : settings.autoReplyEnabled ? '已启用' : '关闭';
  $('default-reply').value = settings.defaultReply;
  $('persona').value = settings.persona;
  $('system-prompt').value = settings.systemPrompt;
  $('knowledge-base').value = settings.knowledgeBase;
  $('ai-base-url').value = settings.aiBaseUrl;
  $('ai-model').value = settings.aiModel;
  $('human-takeover-minutes').value = settings.humanTakeoverMinutes;
  $('human-fallback-minutes').value = settings.humanFallbackMinutes;
  $('ai-api-key').value = '';
  $('clear-ai-api-key').checked = false;
  $('ai-key-state').textContent = settings.aiApiKeyConfigured ? 'AI Key 已加密保存在本机；不会显示或回传到浏览器。' : 'AI Key 未保存';
  renderSchedule(settings.weeklySchedule);
  renderDocuments(data.documents || []);
  $('saved-at').textContent = `最近保存：${new Date(settings.updatedAt).toLocaleString('zh-CN')}`;
  $('db-state').textContent = data.database?.healthy ? '数据库正常' : '数据库异常';
}
async function loadSettings() { try { renderSettings(await request('/api/settings')); } catch (e) { error(e.message); $('db-state').textContent = '数据库异常'; } }

// ---- 素材库 ----
let assetsCache = [];
function assetMeta(asset) {
  const parts = [asset.kind === 'upload' ? '上传文件' : asset.sendMode === 'file' ? '外部链接 · 发附件' : '外部链接 · 发链接'];
  if (asset.sizeBytes) parts.push(`${Math.ceil(asset.sizeBytes / 1024)} KB`);
  parts.push(new Date(asset.createdAt).toLocaleDateString('zh-CN'));
  return parts.join(' · ');
}
function renderAssets(assets) {
  assetsCache = assets;
  $('assets-count').textContent = `${assets.length} 份素材`;
  $('asset-list').innerHTML = assets.length ? assets.map((asset, index) => `<li class="asset-row" data-asset="${asset.id}">
    <div class="asset-row-head">
      <span class="asset-index" aria-hidden="true">${index + 1}</span>
      <span class="asset-meta">${escapeHtml(assetMeta(asset))}</span>
      <div class="asset-row-buttons">
        <button class="text-button" type="button" data-asset-view="${asset.id}">查看</button>
        <button class="text-button" type="button" data-asset-save="${asset.id}">保存修改</button>
        <button class="document-delete" type="button" data-asset-delete="${asset.id}">删除</button>
      </div>
    </div>
    <div class="asset-edit-grid${asset.kind === 'url' ? ' with-mode' : ''}">
      <input type="text" maxlength="120" data-asset-name value="${escapeHtml(asset.name)}" placeholder="素材名称" aria-label="素材名称" />
      <input type="text" maxlength="500" data-asset-description value="${escapeHtml(asset.description)}" placeholder="给 AI 的说明：什么时候发这份素材" aria-label="给 AI 的说明" />
      ${asset.kind === 'url' ? `<select data-asset-mode aria-label="发送方式"><option value="link"${asset.sendMode === 'link' ? ' selected' : ''}>发链接</option><option value="file"${asset.sendMode === 'file' ? ' selected' : ''}>发附件</option></select>` : ''}
    </div>
  </li>`).join('') : '<li class="empty-line">暂无素材。上传目录 PDF 或填一个链接，AI 就能在客户索要时自动发送。</li>';
  document.querySelectorAll('[data-asset-view]').forEach((button) => {
    button.onclick = () => {
      const asset = assetsCache.find((item) => item.id === button.dataset.assetView);
      if (!asset) return;
      window.open(asset.kind === 'upload' ? `/api/assets/${asset.id}/file` : asset.externalUrl, '_blank', 'noopener');
    };
  });
  document.querySelectorAll('[data-asset-save]').forEach((button) => {
    button.onclick = async () => {
      const row = button.closest('.asset-row');
      const payload = {
        name: row.querySelector('[data-asset-name]').value,
        description: row.querySelector('[data-asset-description]').value,
        sendMode: row.querySelector('[data-asset-mode]')?.value,
      };
      try {
        renderAssets((await request(`/api/assets/${button.dataset.assetSave}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })).assets);
        setStatus('assets-status', '素材信息已更新。');
        renderFollowUpSteps();
      } catch (e) { setStatus('assets-status', e.message, true); }
    };
  });
  document.querySelectorAll('[data-asset-delete]').forEach((button) => {
    button.onclick = async () => {
      const asset = assetsCache.find((item) => item.id === button.dataset.assetDelete);
      if (!asset || !window.confirm(`删除素材「${asset.name}」？引用它的跟进步骤会失效。`)) return;
      try {
        renderAssets((await request(`/api/assets/${asset.id}`, { method: 'DELETE' })).assets);
        setStatus('assets-status', '素材已删除。');
        renderFollowUpSteps();
      } catch (e) { setStatus('assets-status', e.message, true); }
    };
  });
}
async function loadAssets() { try { renderAssets((await request('/api/assets')).assets); } catch (e) { setStatus('assets-status', e.message, true); } }
async function uploadAsset() {
  const file = $('asset-file').files[0];
  if (!file) return setStatus('assets-status', '请先选择一个文件。', true);
  if (!/\.(pdf|jpe?g|png|webp|mp4)$/i.test(file.name)) return setStatus('assets-status', '仅支持 PDF / JPG / PNG / WebP / MP4 文件。', true);
  if (file.size > 15_000_000) return setStatus('assets-status', '素材不能超过 15 MB。', true);
  $('asset-upload').disabled = true;
  setStatus('assets-status', '正在上传…');
  try {
    const response = await fetch('/api/assets/file', {
      method: 'POST',
      headers: {
        'X-File-Name': encodeURIComponent(file.name),
        'X-Asset-Name': encodeURIComponent($('asset-file-name').value.trim()),
        'X-Asset-Description': encodeURIComponent($('asset-file-description').value.trim()),
        'Content-Type': file.type || 'application/octet-stream',
      },
      body: file,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '上传失败');
    renderAssets(data.assets);
    $('asset-file').value = ''; $('asset-file-name').value = ''; $('asset-file-description').value = '';
    setStatus('assets-status', '已上传。「给 AI 的说明」写得越清楚，AI 越知道什么时候发它。');
    renderFollowUpSteps();
  } catch (e) { setStatus('assets-status', e.message, true); }
  finally { $('asset-upload').disabled = false; }
}
async function addUrlAsset() {
  if (!$('asset-url-name').value.trim()) return setStatus('assets-status', '请先填素材名称。', true);
  $('asset-url-add').disabled = true;
  try {
    const data = await request('/api/assets/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('asset-url-name').value.trim(), description: $('asset-url-description').value.trim(), externalUrl: $('asset-url').value.trim(), sendMode: $('asset-url-mode').value }),
    });
    renderAssets(data.assets);
    $('asset-url').value = ''; $('asset-url-name').value = ''; $('asset-url-description').value = '';
    setStatus('assets-status', '已添加链接素材。');
    renderFollowUpSteps();
  } catch (e) { setStatus('assets-status', e.message, true); }
  finally { $('asset-url-add').disabled = false; }
}

// ---- 自动跟进 ----
let followUpData = { enabled: false, steps: [], dailyCap: 10, updatedAt: null, sentLast24h: 0, pacing: null, statusText: null, recentSends: [] };
function stepDays(afterHours) { return Math.round(afterHours / 2.4) / 10; }
function parseStepDays(value) { return Math.max(4, Math.min(2160, Math.round((Number(value) || 0) * 24))); }
function renderFollowUpMeta() {
  // v1.4.0：新节奏的状态行由后台拼好（今天已发 N / M 条 · 今天 9:47 开始发…）；回滚开关 WA_FOLLOWUP_PACING=off 时照旧
  $('follow-up-count').textContent = followUpData.statusText || `近 24 小时已发 ${followUpData.sentLast24h} / ${followUpData.dailyCap} 条`;
  $('follow-up-cap-label').textContent = followUpData.pacing ? '每天上限' : '每 24 小时上限';
  const pacing = followUpData.pacing;
  $('follow-up-pacing-note').textContent = pacing
    ? `防封号：每天最多 ${followUpData.dailyCap} 条，摊在一天里发——每天 9:00–10:30 之间随机一个时间开始、22:00 停（${pacing.timeZone === 'Asia/Shanghai' ? '北京时间' : pacing.timeZone}），每小时最多 ${pacing.hourlyCap} 条；两条之间随机隔 1.5–4 分钟并模拟打字；发之前再看一眼会话，对方刚回过就不发。`
    : `防封号：每 24 小时最多 ${followUpData.dailyCap} 条、单轮扫描最多 5 条、只在 09:00–22:00 发送、两条之间随机间隔 90–240 秒并模拟打字。`;
  const sends = followUpData.recentSends || [];
  $('follow-up-recent').hidden = !sends.length;
  $('follow-up-recent-list').innerHTML = sends.map((send) => `<li><span>${escapeHtml(formatTime(send.createdAt))}</span><span>第 ${send.stepIndex + 1} 步 · ${send.source === 'ai' ? 'AI' : '固定话术'}</span><span class="${send.status === 'sent' ? '' : 'is-error'}">${send.status === 'sent' ? '已发出' : `失败${send.error ? `：${escapeHtml(send.error)}` : ''}`}</span></li>`).join('');
}
function renderFollowUpSteps() {
  const assetOptions = (selected) => `<option value="">不带素材</option>${assetsCache.map((asset) => `<option value="${asset.id}"${asset.id === selected ? ' selected' : ''}>${escapeHtml(asset.name)}</option>`).join('')}`;
  $('follow-up-steps').innerHTML = followUpData.steps.length ? followUpData.steps.map((step, index) => `<div class="step-card" data-step="${index}">
    <div class="step-head">
      <strong>第 ${index + 1} 步</strong>
      <label class="step-days">${index === 0 ? '客户未回' : '上一步后再未回'}<input type="number" min="0.5" max="90" step="0.5" inputmode="decimal" data-step-days value="${stepDays(step.afterHours)}" aria-label="第 ${index + 1} 步间隔天数" />天后</label>
      <select data-step-mode aria-label="第 ${index + 1} 步方式"><option value="template"${step.mode === 'template' ? ' selected' : ''}>发固定话术</option><option value="ai"${step.mode === 'ai' ? ' selected' : ''}>AI 生成话术</option></select>
      <select data-step-asset aria-label="第 ${index + 1} 步附带素材">${assetOptions(step.assetId)}</select>
      <button class="document-delete" type="button" data-step-remove>删除</button>
    </div>
    <textarea rows="2" maxlength="2000" data-step-template placeholder="${step.mode === 'ai' ? '兜底话术（可留空）：AI 生成失败时发送这句' : '例如：Hi! Just checking in—did you get a chance to look at the catalog?'}" aria-label="第 ${index + 1} 步话术">${escapeHtml(step.template)}</textarea>
    ${step.mode === 'ai' ? '<small class="step-hint">AI 会结合最近对话生成一句自然的跟进（不重复此前内容、不施压）；AI 失败时回落到上面的兜底话术，两者都为空则跳过这步。</small>' : ''}
  </div>`).join('') : '<div class="empty-line">还没有跟进步骤。点「添加步骤」，例如：2 天未回发一句轻跟进，再 3 天未回带上目录再跟一次。</div>';
  document.querySelectorAll('[data-step-days]').forEach((input) => {
    input.onchange = () => { const step = followUpData.steps[Number(input.closest('.step-card').dataset.step)]; step.afterHours = parseStepDays(input.value); input.value = stepDays(step.afterHours); markFollowUpDirty(); };
  });
  document.querySelectorAll('[data-step-mode]').forEach((select) => {
    select.onchange = () => { followUpData.steps[Number(select.closest('.step-card').dataset.step)].mode = select.value; markFollowUpDirty(); renderFollowUpSteps(); };
  });
  document.querySelectorAll('[data-step-asset]').forEach((select) => {
    select.onchange = () => { followUpData.steps[Number(select.closest('.step-card').dataset.step)].assetId = select.value || null; markFollowUpDirty(); };
  });
  document.querySelectorAll('[data-step-template]').forEach((textarea) => {
    textarea.oninput = () => { followUpData.steps[Number(textarea.closest('.step-card').dataset.step)].template = textarea.value; markFollowUpDirty(); };
  });
  document.querySelectorAll('[data-step-remove]').forEach((button) => {
    button.onclick = () => { followUpData.steps.splice(Number(button.closest('.step-card').dataset.step), 1); markFollowUpDirty(); renderFollowUpSteps(); };
  });
  $('follow-up-add-step').disabled = followUpData.steps.length >= 5;
}
let followUpDirty = false;
function markFollowUpDirty() { followUpDirty = true; setStatus('follow-up-status', '有未保存的修改'); }
function renderFollowUp(data, { keepEditor = false } = {}) {
  if (keepEditor) {
    // 只更新计数与最近发送；enabled / steps / dailyCap 是正在编辑的状态，不能被后台刷新覆盖
    followUpData.sentLast24h = data.sentLast24h;
    followUpData.pacing = data.pacing;
    followUpData.statusText = data.statusText;
    followUpData.recentSends = data.recentSends;
    renderFollowUpMeta();
    return;
  }
  followUpData = { ...data };
  followUpDirty = false;
  $('follow-up-enabled').checked = followUpData.enabled;
  $('follow-up-state').textContent = followUpData.enabled ? '已启用' : '关闭';
  $('follow-up-daily-cap').value = followUpData.dailyCap;
  renderFollowUpSteps();
  setStatus('follow-up-status', followUpData.updatedAt ? `最近保存：${formatTime(followUpData.updatedAt)}` : '跟进设置尚未保存');
  renderFollowUpMeta();
}
// 跟进设置读回来之前「保存」是灰的（index.html 里默认 disabled）：没读回来就保存，会拿空设置盖掉已存的
let followUpLoaded = false;
async function loadFollowUp(options = {}) {
  try {
    renderFollowUp(await request('/api/follow-up'), options);
    followUpLoaded = true;
    $('follow-up-save').disabled = false;
  } catch (e) {
    if (!followUpLoaded) $('follow-up-count').textContent = '没读出来';
    setStatus('follow-up-status', followUpLoaded ? e.message : `跟进设置没读出来：${e.message}（刷新页面再试）`, true);
  }
}
async function saveFollowUp() {
  if (!followUpLoaded) return;
  $('follow-up-save').disabled = true;
  setStatus('follow-up-status', '正在保存…');
  try {
    const payload = { enabled: $('follow-up-enabled').checked, steps: followUpData.steps, dailyCap: Number($('follow-up-daily-cap').value) };
    renderFollowUp(await request('/api/follow-up', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }));
    setStatus('follow-up-status', `已保存 · ${formatTime(new Date().toISOString())}`);
  } catch (e) { setStatus('follow-up-status', e.message, true); }
  finally { $('follow-up-save').disabled = false; }
}
const runNowReasons = {
  ALREADY_RUNNING: '上一轮扫描还没结束，请稍候。',
  DISABLED: '自动跟进未开启：先打开开关并保存。',
  NO_STEPS: '还没有可用的跟进步骤：先添加并保存。',
  OUTSIDE_WINDOW: '现在不在发送时段（22:00 以后），本轮不会发消息，明天 9 点以后继续。',
  BEFORE_START: '今天还没到开始发的时间，本轮不会发消息。',
  BAD_TIMEZONE: '时区设置不对，不会发送：先在上方把时区改对并保存。',
  CAP_REACHED: '今天的条数发完了，明天继续。',
  HOURLY_CAP_REACHED: '这一小时已经发到上限，稍后自动接着发。',
  SESSION_NOT_WORKING: 'WhatsApp 会话未连接，先在上方连上再试。',
};
async function runFollowUpNow() {
  $('follow-up-run-now').disabled = true;
  try {
    const result = await request('/api/follow-up/run-now', { method: 'POST' });
    if (result.started) {
      setStatus('follow-up-status', '已开始扫描，结果稍后出现在「最近跟进」。');
      setTimeout(() => loadFollowUp({ keepEditor: true }), 8_000);
    } else {
      const reasonText = result.reason === 'BEFORE_START' && result.startLabel ? `今天 ${result.startLabel} 开始发，现在还没到，本轮不会发消息。` : runNowReasons[result.reason];
      // 时段、条数用完属于正常情况，不标红
      const normal = ['OUTSIDE_WINDOW', 'BEFORE_START', 'CAP_REACHED', 'HOURLY_CAP_REACHED'].includes(result.reason);
      setStatus('follow-up-status', reasonText || `本轮未执行（${result.reason}）。`, !normal);
    }
  } catch (e) { setStatus('follow-up-status', e.message, true); }
  finally { $('follow-up-run-now').disabled = false; }
}

// ---- 事件绑定 ----
$('refresh').onclick = load;
$('create').onclick = () => action('/api/default/create');
$('start').onclick = async () => { await action('/api/default/start'); setTimeout(load, 1200); };
$('qr-refresh').onclick = qr;
$('pair-request').onclick = pairingCode;
$('auto-reply').onchange = () => { $('auto-reply-state').textContent = $('global-auto-reply').checked ? '全局全天已启用' : $('auto-reply').checked ? '已启用（待保存）' : '关闭（待保存）'; };
$('global-auto-reply').onchange = async () => {
  const enabled = $('global-auto-reply').checked;
  $('global-auto-reply').disabled = true;
  $('auto-reply-state').textContent = enabled ? '全局全天正在保存…' : '正在恢复排班…';
  try {
    renderSettings(await request('/api/settings/global-auto-reply', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) }));
    error('');
  } catch (e) {
    error(e.message);
    loadSettings();
  } finally {
    $('global-auto-reply').disabled = false;
  }
};
// ---- 不自动回复的号码（老客户白名单）：增删即时生效，提示显示在本区块 ----
let exclusionsCache = [];
let exclusionCandidates = null;
const exclusionPicked = new Set();
function exclusionLabel(entry) { return entry.phone ? `+${entry.phone}` : '隐藏号码联系人'; }
function describeExclusionAdd(result) {
  const parts = [`已加入 ${result.added} 个`];
  if (result.duplicates) parts.push(`${result.duplicates} 个本来就在名单里`);
  if (result.overLimit) parts.push(`${result.overLimit} 个超出 5000 条上限未加入`);
  if (result.invalid.length) parts.push(`${result.invalid.length} 行认不出号码：${result.invalid.slice(0, 3).join('、')}${result.invalid.length > 3 ? '…' : ''}`);
  return `${parts.join('；')}。`;
}
function renderExclusions(list) {
  exclusionsCache = list;
  $('exclusions-count').textContent = `名单 ${list.length} 个`;
  $('exclusion-total').textContent = list.length ? `名单共 ${list.length} 个` : '名单是空的：所有私聊都会按设置自动回复。';
  $('exclusion-filter').hidden = list.length <= 8;
  const keyword = $('exclusion-filter').value.trim().toLowerCase();
  const visible = keyword ? list.filter((entry) => `${entry.phone ?? ''} ${entry.note}`.toLowerCase().includes(keyword)) : list;
  $('exclusion-list').innerHTML = visible.length ? visible.map((entry) => `<li>
    <span class="exclusion-main"><strong>${escapeHtml(exclusionLabel(entry))}</strong>${entry.note ? `<em>${escapeHtml(entry.note)}</em>` : ''}</span>
    <span class="exclusion-meta">${entry.source === 'chats' ? '会话导入' : '手填'} · ${escapeHtml(formatTime(entry.createdAt))}</span>
    <button class="document-delete" type="button" data-exclusion-delete="${entry.id}" aria-label="移出 ${escapeHtml(exclusionLabel(entry))}">移出</button>
  </li>`).join('') : (list.length ? '<li class="empty-line">没有匹配的号码。</li>' : '');
  document.querySelectorAll('[data-exclusion-delete]').forEach((button) => {
    button.onclick = async () => {
      const entry = exclusionsCache.find((item) => item.id === button.dataset.exclusionDelete);
      const name = entry ? (entry.phone ? `+${entry.phone}` : entry.note || '这个联系人') : '这个联系人';
      if (!confirm(`把 ${name} 移出名单？之后他发来的消息会恢复自动回复。`)) return;
      try {
        renderExclusions((await request(`/api/exclusions/${button.dataset.exclusionDelete}`, { method: 'DELETE' })).exclusions);
        setStatus('exclusions-status', `已移出 ${name}。`);
      } catch (e) { setStatus('exclusions-status', e.message, true); }
    };
  });
}
async function loadExclusions() { try { renderExclusions((await request('/api/exclusions')).exclusions); } catch (e) { setStatus('exclusions-status', e.message, true); } }
async function addExclusionText() {
  const value = $('exclusion-text').value;
  if (!value.trim()) return setStatus('exclusions-status', '先填号码：一行一个，带国家区号。', true);
  $('exclusion-add').disabled = true;
  try {
    const data = await request('/api/exclusions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: value }) });
    renderExclusions(data.exclusions);
    setStatus('exclusions-status', describeExclusionAdd(data.result), data.result.invalid.length > 0);
    if (!data.result.invalid.length) $('exclusion-text').value = '';
  } catch (e) { setStatus('exclusions-status', e.message, true); }
  finally { $('exclusion-add').disabled = false; }
}
function visibleCandidates() {
  const keyword = $('exclusion-candidate-filter').value.trim().toLowerCase();
  return keyword ? exclusionCandidates.filter((item) => `${item.name ?? ''} ${item.phone ?? ''}`.toLowerCase().includes(keyword)) : exclusionCandidates;
}
function renderCandidates() {
  const visible = visibleCandidates();
  const selectable = visible.filter((item) => !item.excluded);
  $('exclusion-candidates').innerHTML = visible.length ? visible.map((item) => `<li><label>
    <input type="checkbox" data-candidate="${escapeHtml(item.chatId)}" ${item.excluded || exclusionPicked.has(item.chatId) ? 'checked' : ''} ${item.excluded ? 'disabled' : ''} />
    <span class="exclusion-main"><strong>${escapeHtml(item.name || (item.phone ? `+${item.phone}` : '隐藏号码联系人'))}</strong>${item.name && item.phone ? `<em>+${escapeHtml(item.phone)}</em>` : ''}</span>
    <small>${item.excluded ? '已在名单' : `最后联系 ${escapeHtml(item.lastAt ? new Date(item.lastAt * 1000).toLocaleDateString('zh-CN') : '—')}`}</small>
  </label></li>`).join('') : `<li class="empty-line">${exclusionCandidates.length ? '没有匹配的会话。' : '这个号还没有私聊会话。'}</li>`;
  $('exclusion-pick-all').checked = selectable.length > 0 && selectable.every((item) => exclusionPicked.has(item.chatId));
  $('exclusion-pick-all').disabled = !selectable.length;
  $('exclusion-picked').textContent = `已选 ${exclusionPicked.size} 个`;
  $('exclusion-import-submit').textContent = `加入名单（${exclusionPicked.size}）`;
  $('exclusion-import-submit').disabled = !exclusionPicked.size;
  document.querySelectorAll('[data-candidate]').forEach((box) => {
    box.onchange = () => {
      if (box.checked) exclusionPicked.add(box.dataset.candidate); else exclusionPicked.delete(box.dataset.candidate);
      renderCandidates();
    };
  });
}
async function openExclusionImport() {
  $('exclusion-import-open').disabled = true;
  setStatus('exclusions-status', '正在读取这个号的现有会话…');
  try {
    exclusionCandidates = (await request('/api/exclusions/candidates')).candidates;
    exclusionPicked.clear();
    // 默认全选还不在名单里的：用户只需要取消勾选最近刚来的新询盘
    for (const item of exclusionCandidates) if (!item.excluded) exclusionPicked.add(item.chatId);
    $('exclusion-candidate-filter').value = '';
    $('exclusion-import').hidden = false;
    renderCandidates();
    setStatus('exclusions-status', '');
  } catch (e) { setStatus('exclusions-status', e.message, true); }
  finally { $('exclusion-import-open').disabled = false; }
}
async function submitExclusionImport() {
  const chats = exclusionCandidates.filter((item) => exclusionPicked.has(item.chatId)).map((item) => ({ chatId: item.chatId, note: item.name ?? '' }));
  if (!chats.length) return;
  $('exclusion-import-submit').disabled = true;
  setStatus('exclusions-status', `正在导入 ${chats.length} 个会话…隐藏号码的联系人要逐个换号码，最多等半分钟。`);
  try {
    const data = await request('/api/exclusions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chats }) });
    renderExclusions(data.exclusions);
    $('exclusion-import').hidden = true;
    exclusionCandidates = null;
    setStatus('exclusions-status', describeExclusionAdd(data.result));
  } catch (e) { setStatus('exclusions-status', e.message, true); $('exclusion-import-submit').disabled = false; }
}
$('exclusion-add').onclick = addExclusionText;
$('exclusion-import-open').onclick = openExclusionImport;
$('exclusion-import-cancel').onclick = () => { $('exclusion-import').hidden = true; exclusionCandidates = null; };
$('exclusion-import-submit').onclick = submitExclusionImport;
$('exclusion-candidate-filter').oninput = () => renderCandidates();
$('exclusion-pick-all').onchange = () => {
  for (const item of visibleCandidates()) if (!item.excluded) { if ($('exclusion-pick-all').checked) exclusionPicked.add(item.chatId); else exclusionPicked.delete(item.chatId); }
  renderCandidates();
};
$('exclusion-filter').oninput = () => renderExclusions(exclusionsCache);

$('settings-form').onsubmit = async (event) => {
  event.preventDefault();
  try {
    renderSettings(await request('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settingsPayload()) }));
    error('');
  } catch (e) { error(e.message); }
};
$('upload-file').onclick = async () => {
  const file = $('knowledge-file').files[0];
  if (!file) return error('请选择一个 .txt 或 .md 文件');
  if (!/\.(txt|md)$/i.test(file.name)) return error('仅支持 .txt 和 .md 文件');
  if (file.size > 1_000_000) return error('文件不能超过 1 MB');
  try {
    const response = await fetch('/api/knowledge/documents', { method: 'POST', headers: { 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': file.type || 'text/plain' }, body: file });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '上传失败');
    renderDocuments(data.documents); $('knowledge-file').value = ''; error('');
  } catch (e) { error(e.message); }
};
$('asset-upload').onclick = uploadAsset;
$('asset-url-add').onclick = addUrlAsset;
$('follow-up-enabled').onchange = () => { $('follow-up-state').textContent = $('follow-up-enabled').checked ? '已启用（待保存）' : '关闭（待保存）'; markFollowUpDirty(); };
$('follow-up-daily-cap').onchange = markFollowUpDirty;
$('follow-up-add-step').onclick = () => {
  if (followUpData.steps.length >= 5) return;
  followUpData.steps.push({ id: crypto.randomUUID(), afterHours: followUpData.steps.length === 0 ? 48 : 72, mode: 'template', template: '', assetId: null });
  markFollowUpDirty();
  renderFollowUpSteps();
};
$('follow-up-save').onclick = saveFollowUp;
$('follow-up-run-now').onclick = runFollowUpNow;

load(); loadSettings(); loadExclusions(); loadAssets().finally(() => loadFollowUp());
setInterval(load, 8000);
// 只刷新计数与最近发送，不动正在编辑的步骤
setInterval(() => loadFollowUp({ keepEditor: true }), 60_000);
