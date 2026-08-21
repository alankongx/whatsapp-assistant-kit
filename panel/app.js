const $ = (id) => document.getElementById(id);
let current = null;
const error = (message = '') => { $('error').hidden = !message; $('error').textContent = message; };
const label = (value) => String(value || 'UNKNOWN').replaceAll('_', ' ');
async function request(path, options = {}) { const r = await fetch(path, options); const data = await r.json().catch(() => ({})); if (!r.ok) throw new Error(data.error || '请求失败'); return data; }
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
    aiApiKey: $('ai-api-key').value,
    clearAiApiKey: $('clear-ai-api-key').checked,
  };
}
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char])); }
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
  $('ai-api-key').value = '';
  $('clear-ai-api-key').checked = false;
  $('ai-key-state').textContent = settings.aiApiKeyConfigured ? 'AI Key 已加密保存在本机；不会显示或回传到浏览器。' : 'AI Key 未保存';
  renderSchedule(settings.weeklySchedule);
  renderDocuments(data.documents || []);
  $('saved-at').textContent = `最近保存：${new Date(settings.updatedAt).toLocaleString('zh-CN')}`;
  $('db-state').textContent = data.database?.healthy ? '数据库正常' : '数据库异常';
}
async function loadSettings() { try { renderSettings(await request('/api/settings')); } catch (e) { error(e.message); $('db-state').textContent = '数据库异常'; } }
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
load(); loadSettings(); setInterval(load, 8000);
