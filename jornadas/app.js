const $ = (id) => document.getElementById(id);
const ONLINE_CHANNEL = 'redondeta-online-v1';
const SAVE_REQUEST_TIMEOUT_MS = 10000;
const SAVE_COMMIT_TIMEOUT_MS = 30000;

// Rascunho temporario local (IndexedDB no portal hospedeiro — 0 escritas extras no plano Spark!)
const DRAFT_DB_NAME = 'redondeta_jornadas_rascunhos_v1';
const DRAFT_STORE = 'rascunhos';
const AUTO_DRAFT_PREF_KEY = 'redondeta_auto_draft_enabled';

function createTabSessionId() {
  const rnd = (globalThis.crypto && crypto.randomUUID)
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : Math.random().toString(36).slice(2, 12);
  return 'tab-' + Date.now().toString(36) + '-' + rnd;
}

const tabSessionId = createTabSessionId();

let frame = null;
let mapReady = false;
let pendingLoad = null;
let activeSession = null;
let lastAuthenticatedUid = null;
let sessionSeq = 0;
let libraryRefreshSeq = 0;
let currentStorageMode = 'v2';
let busySave = false;
let pendingSaveRequest = null;
let pendingSaveTimer = null;
let mapDirty = false;
let activeSaveReqId = null;
let currentCharId = null;
let currentLoadedVersionId = null;
let currentEditorSessionId = null;
let latestMapEditSeq = 0;
let currentBaseDraftRevId = '';
let activeTab = 'ativas';
let cachedChars = [];
let cachedLegacy = [];
let cachedDrafts = [];
let autoDraftEnabled = readAutoDraftPref();

function readAutoDraftPref() {
  try {
    const v = localStorage.getItem(AUTO_DRAFT_PREF_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

function writeAutoDraftPref(val) {
  autoDraftEnabled = Boolean(val);
  try { localStorage.setItem(AUTO_DRAFT_PREF_KEY, autoDraftEnabled ? '1' : '0'); } catch {}
  const toggle = $('autoDraftToggle');
  if (toggle) toggle.checked = autoDraftEnabled;
}

function getScopeKey(sess = activeSession) {
  const uid = getSessionUid(sess);
  return uid ? `uid:${uid}` : 'local';
}

function getSessionUid(sess = activeSession) {
  return (sess && sess.verified && sess.user) ? sess.user.uid : null;
}

function isSessionCurrent(seq, uid = null) {
  if (seq !== sessionSeq) return false;
  if (uid !== null && getSessionUid() !== uid) return false;
  return true;
}

function isSessionChangedError(err) {
  return Boolean(err && err.code === 'SESSION_CHANGED');
}

// ------------------------------------------------------------------------------
// Banco local de rascunhos temporarios com controle transacional de revisao
// (sempre isolado por scopeKey = uid:<uid> ou 'local', distinguivel entre abas e recarregamentos)
// ------------------------------------------------------------------------------
let draftDbPromise = null;
function openDraftDB() {
  if (draftDbPromise) return draftDbPromise;
  draftDbPromise = new Promise((resolve) => {
    try {
      if (!window.indexedDB) { resolve(null); return; }
      const req = indexedDB.open(DRAFT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DRAFT_STORE)) {
          db.createObjectStore(DRAFT_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
  return draftDbPromise;
}

async function putLocalDraft(scopeKey, charId, pacote, meta = {}) {
  if (!autoDraftEnabled || !charId || !pacote) return { stored: false, reason: 'disabled' };
  const db = await openDraftDB();
  if (!db) return { stored: false, reason: 'no_idb' };

  const contexto = meta.contexto || {};
  const edId = String(meta.editorSessionId || currentEditorSessionId || tabSessionId);
  const eSeq = typeof meta.editSeq === 'number' ? meta.editSeq : 0;
  const revId = String(meta.revId || `${edId}:${eSeq}`);
  const key = `${scopeKey}::${charId}::${edId}`;
  const rec = {
    key,
    scopeKey,
    personagemId: charId,
    tabSessionId,
    editorSessionId: edId,
    editSeq: eSeq,
    revId,
    baseDraftRevId: String(meta.baseDraftRevId || ''),
    sessionSeq: typeof meta.sessionSeq === 'number' ? meta.sessionSeq : sessionSeq,
    reqId: String(meta.reqId || ''),
    apelido: String(contexto.apelido || (pacote.current && pacote.current.identidade && (pacote.current.identidade.apelido || pacote.current.identidade.nome_completo)) || 'Personagem sem nome').slice(0, 120),
    rascunhoExcedente: Boolean(pacote.rascunho_com_excedente),
    versaoBaseId: String(meta.versaoBaseId != null ? meta.versaoBaseId : (currentLoadedVersionId || '')),
    salvoEm: Date.now(),
    pacote
  };

  return new Promise((resolve) => {
    let outcome = { stored: false, reason: 'aborted' };
    try {
      const tx = db.transaction(DRAFT_STORE, 'readwrite');
      const store = tx.objectStore(DRAFT_STORE);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        // Nunca sobrescrever rascunho mais recente da mesma sessao de edicao com snapshot atrasado
        if (
          existing &&
          existing.editorSessionId &&
          existing.editorSessionId === edId &&
          typeof existing.editSeq === 'number' &&
          existing.editSeq > eSeq
        ) {
          outcome = { stored: false, reason: 'stale_snapshot', existingRevId: existing.revId || '' };
          return;
        }
        if(recoveredKey && recoveredKey!==key && rec.baseDraftRevId){
          const src=recoveredKey, q=store.get(src);
          q.onsuccess=()=>{if(q.result?.scopeKey===scopeKey && q.result.revId===rec.baseDraftRevId)store.delete(src)};
        }
        store.put(rec);
        outcome = { stored: true, revId };
      };
      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () => resolve({ stored: false, reason: 'tx_error' });
      tx.onabort = () => resolve({ stored: false, reason: 'tx_abort' });
    } catch { resolve({ stored: false, reason: 'exception' }); }
  });
}

/**
 * Comparacao e exclusao atomica dentro da MESMA transacao IndexedDB (readwrite).
 * Exclui o rascunho SOMENTE se ele corresponder a revisao efetivamente salva ou anterior:
 *  - mesma editorSessionId com existing.editSeq <= savedMeta.editSeq; OU
 *  - exatamente o rascunho recuperado (existing.revId === savedMeta.baseDraftRevId) sem edicoes posteriores; OU
 *  - rascunho legado sem revId/editorSessionId gravado antes do inicio do salvamento e sem edicoes posteriores.
 * Em qualquer outro caso (edicao mais recente na mesma aba ou rascunho de outra aba), PRESERVA o rascunho.
 */
async function deleteLocalDraftIfNotNewer(scopeKey, charId, savedMeta = {}) {
  if (!charId) return { deleted: false, preservedNewer: false, hadDraft: false };
  const db = await openDraftDB();
  if (!db) return { deleted: false, preservedNewer: false, hadDraft: false };

  const key = `${scopeKey}::${charId}::${savedMeta.editorSessionId}`;
  return new Promise((resolve) => {
    let outcome = { deleted: false, preservedNewer: false, hadDraft: false };
    try {
      const tx = db.transaction(DRAFT_STORE, 'readwrite');
      const store = tx.objectStore(DRAFT_STORE);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (!existing) {
          outcome = { deleted: false, preservedNewer: false, hadDraft: false };
          return;
        }
        const sameEditor = Boolean(
          existing.editorSessionId &&
          savedMeta.editorSessionId &&
          existing.editorSessionId === savedMeta.editorSessionId
        );
        const isSameEditorNotNewer = sameEditor
          && typeof existing.editSeq === 'number'
          && typeof savedMeta.editSeq === 'number'
          && existing.editSeq <= savedMeta.editSeq;

        const isExactRecoveredBase = Boolean(
          savedMeta.baseDraftRevId &&
          existing.revId &&
          existing.revId === savedMeta.baseDraftRevId
        ) && !savedMeta.hasLocalNewerEdits;

        const isLegacyNotNewer = !existing.editorSessionId
          && !existing.revId
          && !savedMeta.hasLocalNewerEdits
          && typeof existing.salvoEm === 'number'
          && typeof savedMeta.startedAt === 'number'
          && existing.salvoEm <= savedMeta.startedAt;

        if (isSameEditorNotNewer || isExactRecoveredBase || isLegacyNotNewer) {
          store.delete(key);
          outcome = { deleted: true, preservedNewer: false, hadDraft: true };
        } else {
          outcome = {
            deleted: false,
            preservedNewer: true,
            hadDraft: true,
            existingRevId: existing.revId || '',
            existingEditorSessionId: existing.editorSessionId || '',
            existingEditSeq: typeof existing.editSeq === 'number' ? existing.editSeq : null
          };
        }
      };
      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () => resolve({ deleted: false, preservedNewer: true, hadDraft: true, error: 'tx_error' });
      tx.onabort = () => resolve({ deleted: false, preservedNewer: true, hadDraft: true, error: 'tx_abort' });
    } catch { resolve({ deleted: false, preservedNewer: true, hadDraft: true, error: 'exception' }); }
  });
}

async function deleteLocalDraftExplicit(scopeKey, charId, key, expectedRev) {
  if (!charId) return;
  const db = await openDraftDB();
  if (!db) return;
  
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE, 'readwrite');
      const store=tx.objectStore(DRAFT_STORE);
      const q=store.get(key);
      q.onsuccess=()=>{if(q.result?.scopeKey===scopeKey && q.result.revId===expectedRev)store.delete(key)};
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch { resolve(); }
  });
}

async function listLocalDraftsForScope(scopeKey) {
  const db = await openDraftDB();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE, 'readonly');
      const req = tx.objectStore(DRAFT_STORE).getAll();
      req.onsuccess = () => {
        const all = Array.isArray(req.result) ? req.result : [];
        resolve(all.filter(x => x && x.scopeKey === scopeKey).sort((a, b) => (b.salvoEm || 0) - (a.salvoEm || 0)));
      };
      req.onerror = () => resolve([]);
    } catch { resolve([]); }
  });
}

async function clearAllLocalDrafts(scopeKeyOnly = null) {
  const db = await openDraftDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DRAFT_STORE, 'readwrite');
      const store = tx.objectStore(DRAFT_STORE);
      if (!scopeKeyOnly) {
        store.clear();
      } else {
        const req = store.getAllKeys();
        req.onsuccess = () => {
          for (const k of (req.result || [])) {
            if (String(k).startsWith(`${scopeKeyOnly}::`)) store.delete(k);
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch { resolve(); }
  });
}

function showBanner(text, kind = '') {
  const el = $('msg');
  el.textContent = text || '';
  el.className = 'status-banner' + (kind ? ' ' + kind : '');
  el.hidden = !text;
}

function setSaveBadge(text, stateClass = '') {
  const b = $('saveStateBadge');
  if (!b) return;
  b.textContent = text;
  b.className = 'save-badge' + (stateClass ? ' ' + stateClass : '');
}

function setSessionStatus(text) { $('result').textContent = text || ''; }

function clearPendingSaveWait() {
  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
    pendingSaveTimer = null;
  }
  pendingSaveRequest = null;
}

function syncSaveButtonState() {
  const saveBtn = $('save');
  const authed = Boolean(activeSession && activeSession.verified);
  saveBtn.hidden = !authed;
  saveBtn.disabled = !(authed && mapReady && !busySave && !pendingSaveRequest);
}

function withTimeout(promise, ms, errMessage) {
  let timerId = null;
  return Promise.race([
    promise.finally(() => { if (timerId) clearTimeout(timerId); }),
    new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error(errMessage)), ms);
    })
  ]);
}

function fmtDate(dt) {
  try {
    const d = dt instanceof Date ? dt : new Date(dt);
    return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  } catch { return ''; }
}

function fmtBytes(n) {
  if (!n) return '';
  if (n >= 1048576) return (n / 1048576).toFixed(2).replace('.', ',') + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}

function downloadPrivateFile(packet, fallbackName = 'personagem') {
  const id = (packet && packet.current && packet.current.identidade) || (packet && packet.identidade) || {};
  const slug = String(id.apelido || id.nome_completo || fallbackName)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'personagem';
  const blob = new Blob([JSON.stringify(packet, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `MAP_15_${slug}_privado.json`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function sendToMap(payload) {
  if (!frame || !frame.contentWindow) return;
  frame.contentWindow.postMessage({ canal: ONLINE_CHANNEL, ...payload }, '*');
}

function pushOnlineStateToMap(extraStatus = '') {
  if (!frame || !mapReady) return;
  const authed = Boolean(activeSession && activeSession.verified);
  const status = extraStatus || (authed
    ? (navigator.onLine ? `Conectado como ${activeSession.email}` : 'Sem conexão com a internet — baixe sua cópia privada')
    : 'Sem conta conectada');
  sendToMap({
    tipo: 'online:estado',
    disponivel: authed,
    autenticado: authed,
    rascunhoAuto: autoDraftEnabled,
    rotulo: '☁️ Salvar na minha conta',
    status
  });
}

function closeHistoryModalIfOpen() {
  const dlg = $('historyModal');
  if (!dlg) return;
  try {
    if (dlg.open && typeof dlg.close === 'function') dlg.close();
    else dlg.removeAttribute('open');
  } catch {}
}

function forceCloseSheetForSessionChange(bannerMsg = '', kind = '') {
  clearPendingSaveWait();
  closeHistoryModalIfOpen();
  if (frame) {
    frame.remove();
    frame = null;
  }
  mapReady = false;
  $('painelLink').close();pedidoLink='';
  mapDirty = false;
  busySave = false;
  pendingLoad = null;
  activeSaveReqId = null;
  currentCharId = null;
  currentLoadedVersionId = null;
  currentEditorSessionId = null;
  latestMapEditSeq = 0;
  currentBaseDraftRevId = '';
  currentIsHistoricalVersion = false;
  currentOpenedFromDraft = false;
  pendingIntervReqId = '';
  pendingIntervMap.clear();
  $('session').hidden = true;
  $('home').hidden = false;
  setSaveBadge('Pronta', '');
  setSessionStatus('');
  syncSaveButtonState();
  if (bannerMsg) showBanner(bannerMsg, kind);
}

let recoveredKey='';
import {areas,serializar,render} from './leitura.js?v=040r2';
import { createCampanhasApi } from './campanhas-cloud.js?v=040r2';
import { renderMinhasCampanhasView } from './campanhas.js?v=040r2';
import { renderMesaProfessorView } from './mesa.js?v=040r2';

let mesaFeatureEnabled = true;
let activeRole = { professorMestre: false, mestrinho: false, ativo: false, nomePublico: '' };
let activeCampApi = null;
let activeEnv = 'personagens';
let currentIsHistoricalVersion = false;
let currentOpenedFromDraft = false;
let pendingIntervMap = new Map();
let pendingIntervReqId = '';

function setActiveEnv(env) {
  if (!mesaFeatureEnabled) env = 'personagens';
  if (env === 'mesa' && !(activeRole && activeRole.professorMestre)) env = 'personagens';
  activeEnv = env;
  const isPer = env === 'personagens', isCam = env === 'campanhas', isMes = env === 'mesa';
  if ($('viewPersonagensWrap')) $('viewPersonagensWrap').hidden = !isPer;
  if ($('viewCampanhas')) $('viewCampanhas').hidden = !isCam;
  if ($('viewMesa')) $('viewMesa').hidden = !isMes;
  if ($('navPersonagens')) $('navPersonagens').setAttribute('aria-selected', String(isPer));
  if ($('navCampanhas')) $('navCampanhas').setAttribute('aria-selected', String(isCam));
  if ($('navMesa')) $('navMesa').setAttribute('aria-selected', String(isMes));
  const mySeq = sessionSeq, myUid = getSessionUid();
  if (isCam && mesaFeatureEnabled && activeCampApi && activeSession?.verified) {
    renderMinhasCampanhasView($('viewCampanhas'), {
      session: activeSession, campApi: activeCampApi,
      isCurrent: () => isSessionCurrent(mySeq, myUid),
      onOpenCharacter: async (charId) => {
        const card = cachedChars.find(c => c.personagemId === charId);
        if (!card) throw new Error('Personagem não encontrada na biblioteca. Atualize a lista.');
        const { packet } = await activeSession.loadVersion(card.personagemId, card.ultimaVersaoId);
        if (!isSessionCurrent(mySeq, myUid)) return;
        openSheet(packet, { recordId: card.personagemId, versaoBaseId: card.ultimaVersaoId, modoAventura: false, versaoHistorica: false });
      },
      onBanner: showBanner,
      dialog: $('mesaModal')
    });
  }
  if (isMes && mesaFeatureEnabled && activeCampApi && activeSession?.verified && activeRole?.professorMestre) {
    renderMesaProfessorView($('viewMesa'), {
      session: activeSession, role: activeRole, campApi: activeCampApi,
      isCurrent: () => isSessionCurrent(mySeq, myUid),
      onBanner: showBanner,
      dialog: $('mesaModal')
    });
  }
}
if ($('navPersonagens')) $('navPersonagens').onclick = () => setActiveEnv('personagens');
if ($('navCampanhas')) $('navCampanhas').onclick = () => setActiveEnv('campanhas');
if ($('navMesa')) $('navMesa').onclick = () => setActiveEnv('mesa');

async function verificarIntervencoesDaFichaAberta() {
  if (!mesaFeatureEnabled || !activeCampApi || !activeSession?.verified || !currentCharId || !frame || !mapReady) return;
  if (busySave || pendingSaveRequest) return;
  if (currentIsHistoricalVersion) {
    setSessionStatus('Versão histórica aberta — intervenções pendentes só são incorporadas na versão mais recente.');
    return;
  }
  const mySeq = sessionSeq, myUid = getSessionUid(), cid = currentCharId, edId = currentEditorSessionId;
  try {
    const pends = await activeCampApi.listarIntervencoesPendentesDoTitular(cid);
    if (!isSessionCurrent(mySeq, myUid) || !frame || currentCharId !== cid || currentEditorSessionId !== edId || !pends.length) return;
    if (busySave || pendingSaveRequest) return;
    pendingIntervMap = new Map(pends.map(p => [p.id, p]));
    pendingIntervReqId = 'int-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    sendToMap({ tipo: 'online:aplicar_intervencoes', reqId: pendingIntervReqId, intervencoes: pends });
  } catch {}
}
let autoLink=false,pedidoLink='';
const painel=$('painelLink'),actions=$('acoesLink'),infoLink=$('statusLink'),amostra=$('amostra');
$('sairLink').onclick=()=>painel.close();
painel.onclose=()=>{pedidoLink='';actions.replaceChildren();amostra.replaceChildren()};
$('partilhar').onclick=pedirLink;
function pedirLink(){
 if(!activeSession?.verified||!currentLoadedVersionId||!currentCharId)return alert('Entre na conta e salve a personagem online primeiro.');
 pedidoLink=createTabSessionId();painel.showModal();infoLink.textContent='Conferindo permissões…';
 sendToMap({tipo:'online:prever',reqId:pedidoLink});
}
async function abrirLink(msg){
 const sess=activeSession,id=currentCharId,v=currentLoadedVersionId,view=msg.leitura;
 const atual=()=>sess===activeSession&&pedidoLink===msg.reqId&&painel.open&&id===currentCharId;
 let link;
 const button=(label,fn)=>{
 const b=document.createElement('button');b.textContent=label;actions.append(b);
 b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){if(atual())infoLink.textContent=e.message}finally{b.disabled=false}};
 return b};
 function draw(){
 actions.replaceChildren();amostra.replaceChildren();infoLink.textContent='';
 if(link){
 const input=document.createElement('input');input.readOnly=true;input.value=new URL('ler.html#'+link.token,location.href).href;actions.append(input);
 button('Copiar link',async()=>{input.select();await navigator.clipboard.writeText(input.value);if(atual())infoLink.textContent='Link copiado.'});
 button('Revogar link',async()=>{if(!confirm('Encerrar a leitura por este link?'))return;
 await sess.mudarLink(id,v,link.token,null);if(atual()){link=null;draw();infoLink.textContent='Link revogado.'}});
 }
 if(mapDirty||busySave||pendingSaveRequest){infoLink.textContent='Salve as alterações na conta antes de compartilhar.';return}
 if(view.erro){infoLink.textContent=view.erro;button('Revisar permissões',()=>{painel.close();sendToMap({tipo:'online:permissoes'})});return}
 const opts=new Set(link?.opcoes||['ficha','bolsa','percurso']);
 const preview=()=>{amostra.replaceChildren();infoLink.textContent='Prévia da seleção';try{render(amostra,JSON.parse(serializar(view,[...opts])))}catch(e){infoLink.textContent=e.message}};
 for(const [key,label] of Object.entries({...areas,...(view.retrato?{retrato:'Retrato'}:{})})){
 const l=document.createElement('label'),x=document.createElement('input');x.type='checkbox';x.checked=opts.has(key);x.onchange=()=>{x.checked?opts.add(key):opts.delete(key);preview()};l.append(x,label);actions.append(l)}
 button(link?'Atualizar seleção':'Criar link de leitura',async()=>{
 if(mapDirty||busySave||v!==currentLoadedVersionId)throw Error('Salve e reabra o painel.');
 const result=await sess.mudarLink(id,v,link?.token||'',[...opts],view);
 if(atual()){link=result;draw();infoLink.textContent='Link ativo. Use Copiar link para enviar.'}});
 preview();
 }
 try{link=await sess.consultarLink(id);if(atual())draw()}catch(e){if(atual())infoLink.textContent='Não foi possível consultar o compartilhamento. Abra a versão mais recente da biblioteca.'}
}
function openSheet(pacote = null, opcoes = {}) {
  recoveredKey=opcoes.draftKey||'';
  if (frame) return;
  showBanner('');
  setSaveBadge('Carregando…', '');
  setSessionStatus('Abrindo ficha…');
  clearPendingSaveWait();
  mapReady = false;
  autoLink=!!opcoes.compartilhar;
  mapDirty = Boolean(opcoes && opcoes.iniciarComoPendente);
  busySave = false;
  activeSaveReqId = null;
  currentCharId = (opcoes && typeof opcoes.recordId === 'string') ? opcoes.recordId : null;
  currentLoadedVersionId = (opcoes && typeof opcoes.versaoBaseId === 'string') ? opcoes.versaoBaseId : null;
  currentEditorSessionId = null;
  latestMapEditSeq = 0;
  currentBaseDraftRevId = (opcoes && typeof opcoes.baseDraftRevId === 'string') ? opcoes.baseDraftRevId : '';
  currentIsHistoricalVersion = Boolean(opcoes && opcoes.versaoHistorica);
  currentOpenedFromDraft = Boolean(opcoes && opcoes.iniciarComoPendente);
  pendingIntervReqId = '';
  pendingIntervMap.clear();
  pendingLoad = pacote ? { pacote, opcoes } : null;

  $('home').hidden = true;
  $('session').hidden = false;
  syncSaveButtonState();

  frame = document.createElement('iframe');
  frame.id = 'mapFrame';
  frame.title = 'MAP 15 • Ficha da personagem';
  frame.sandbox = 'allow-scripts allow-modals allow-downloads allow-forms';
  frame.src = 'mapa.html?v=040r2';
  $('session').append(frame);
}

function closeSheet(skipConfirm = false) {
  if (!frame) return;
  if (busySave || pendingSaveRequest) {
    setSessionStatus('Aguarde a conclusão do salvamento antes de sair.');
    return;
  }
  if (!skipConfirm && mapDirty) {
    if (autoDraftEnabled) sendToMap({ tipo: 'online:pedir_rascunho' });
    const msg = autoDraftEnabled
      ? 'Há alterações ainda não salvas na sua conta. Um rascunho temporário foi guardado neste aparelho, mas recomenda-se salvar na conta ou baixar cópia privada antes de sair. Deseja voltar mesmo assim?'
      : 'Voltar para Minhas Personagens? Alterações que ainda não foram salvas serão perdidas.';
    if (!confirm(msg)) return;
  }
  forceCloseSheetForSessionChange('', '');
  refreshDraftsAndHome();
  if (activeSession && activeSession.verified) refreshLibrary();
}

// Protecao contra fechamento acidental da aba com alteracoes pendentes (Caso Testudo)
window.addEventListener('beforeunload', (ev) => {
  if (frame && (mapDirty || busySave || pendingSaveRequest)) {
    if (autoDraftEnabled && mapDirty) sendToMap({ tipo: 'online:pedir_rascunho' });
    ev.preventDefault();
    ev.returnValue = '';
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && frame && mapDirty && autoDraftEnabled) {
    sendToMap({ tipo: 'online:pedir_rascunho' });
  }
});

window.addEventListener('message', async (ev) => {
  if (!frame || ev.source !== frame.contentWindow) return;
  if (ev.origin !== 'null' && ev.origin !== location.origin) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object' || msg.canal !== ONLINE_CHANNEL || typeof msg.tipo !== 'string') return;

  if (msg.tipo === 'map:pronta') {
    mapReady = true;
    currentEditorSessionId = (typeof msg.editorSessionId === 'string' && msg.editorSessionId) ? msg.editorSessionId : createTabSessionId();
    latestMapEditSeq = typeof msg.editSeq === 'number' ? msg.editSeq : 0;
    pushOnlineStateToMap();
    if (pendingLoad) {
      const reqId = 'load-' + Date.now().toString(36);
      setSessionStatus('Abrindo personagem…');
      sendToMap({ tipo: 'online:carregar', reqId, pacote: pendingLoad.pacote, opcoes: pendingLoad.opcoes });
      pendingLoad = null;
    } else {
      syncSaveButtonState();
      if (!navigator.onLine) {
        setSaveBadge('Sem conexão', 'offline');
        setSessionStatus('Sem conexão — baixe sua cópia privada.');
      } else {
        setSaveBadge(activeSession && activeSession.verified ? 'Pronta' : 'Modo local', 'ok');
        setSessionStatus(activeSession && activeSession.verified ? 'Nova ficha em branco' : 'Baixe cópia privada ao concluir');
      }
    }
    return;
  }

  // Rejeitar mensagens obsoletas de outro editorSessionId que nao corresponda ao iframe ativo
  if (msg.editorSessionId && currentEditorSessionId && msg.editorSessionId !== currentEditorSessionId) return;

  if(msg.tipo==='online:previa'&&msg.reqId===pedidoLink&&msg.personagemId===currentCharId){abrirLink(msg);return}
  if (msg.tipo === 'online:intervencoes_aplicadas' && msg.reqId === pendingIntervReqId && msg.personagemId === currentCharId) {
    const mySeq = sessionSeq, myUid = getSessionUid(), scopeKey = getScopeKey();
    const sess = activeSession, campApiRef = activeCampApi;
    const savedCharId = String(msg.personagemId || currentCharId || '');
    const savedEditorSessionId = String(msg.editorSessionId || currentEditorSessionId || '');
    const savedEditSeq = typeof msg.editSeq === 'number' ? msg.editSeq : latestMapEditSeq;
    const savedRevId = String(msg.revId || `${savedEditorSessionId}:${savedEditSeq}`);
    const savedBaseDraftRevId = typeof msg.baseDraftRevId === 'string' ? msg.baseDraftRevId : currentBaseDraftRevId;
    const appliedIds = Array.isArray(msg.aplicadas) ? msg.aplicadas : [];
    const alreadyIds = Array.isArray(msg.jaAplicadas) ? msg.jaAplicadas : [];
    const reqIdCopy = pendingIntervReqId;
    const saveStartedAt = Date.now();
    pendingIntervReqId = '';

    if (savedEditorSessionId === currentEditorSessionId && savedEditSeq > latestMapEditSeq) {
      latestMapEditSeq = savedEditSeq;
    }

    if (!appliedIds.length && alreadyIds.length && sess?.verified && campApiRef) {
      const toReconcile = alreadyIds.map(id => pendingIntervMap.get(id)).filter(Boolean);
      campApiRef.confirmarIntervencoesAplicadas(toReconcile, currentLoadedVersionId || '').catch(() => {});
      return;
    }

    if (!appliedIds.length || !sess?.verified || !campApiRef || !msg.pacote) return;

    const existingLocalDrafts = await listLocalDraftsForScope(scopeKey);
    if (!isSessionCurrent(mySeq, myUid)) return;
    const hasExistingDraftForChar = existingLocalDrafts.some(d => d && d.personagemId === savedCharId);
    const shouldDeferAutoSave = Boolean(msg.dirtyAntes || currentOpenedFromDraft || hasExistingDraftForChar || busySave || pendingSaveRequest || !navigator.onLine);
    if (shouldDeferAutoSave) {
      mapDirty = true;
      setSaveBadge('● Intervenção aplicada (salve)', 'dirty');
      setSessionStatus(`Intervenção da campanha aplicada na ficha (${appliedIds.length}) — clique em Salvar na minha conta para consolidar junto com suas edições.`);
      return;
    }

    if (!msg.leitura || typeof msg.leitura !== 'object') {
      mapDirty = true;
      setSaveBadge('● Salve para confirmar', 'dirty');
      setSessionStatus('Intervenção aplicada na tela — clique em Salvar na minha conta para consolidar.');
      return;
    }

    busySave = true;
    activeSaveReqId = reqIdCopy;
    syncSaveButtonState();
    setSaveBadge('⏳ Confirmando…', '');
    setSessionStatus('Incorporando intervenção da campanha…');

    let fichaSalva = false;
    let savedVersionId = currentLoadedVersionId || '';
    let intervencaoConfirmada = false;
    let projecaoSincronizada = false;

    try {
      const ctx = { leitura: msg.leitura, ...(msg.contexto || {}), versaoBaseId: currentLoadedVersionId || '' };
      const saved = await withTimeout(
        sess.saveCharacter(msg.pacote, ctx),
        SAVE_COMMIT_TIMEOUT_MS,
        'Tempo limite ao salvar intervenção. Clique em Salvar na minha conta.'
      );
      if (!isSessionCurrent(mySeq, myUid)) return;
      fichaSalva = true;
      savedVersionId = saved.versaoId || savedVersionId;

      const stillSameCharAndIframe = Boolean(frame && currentEditorSessionId === savedEditorSessionId && currentCharId === savedCharId);
      if (stillSameCharAndIframe) currentLoadedVersionId = savedVersionId;

      const hasNewerBeforeTx = Boolean(stillSameCharAndIframe && latestMapEditSeq > savedEditSeq);
      const draftRes = await deleteLocalDraftIfNotNewer(scopeKey, savedCharId, {
        editorSessionId: savedEditorSessionId,
        editSeq: savedEditSeq,
        revId: savedRevId,
        baseDraftRevId: savedBaseDraftRevId,
        reqId: reqIdCopy,
        startedAt: saveStartedAt,
        hasLocalNewerEdits: hasNewerBeforeTx
      });
      if (!isSessionCurrent(mySeq, myUid)) return;
      const hasPosterior = hasNewerBeforeTx || Boolean(frame && currentEditorSessionId === savedEditorSessionId && currentCharId === savedCharId && latestMapEditSeq > savedEditSeq) || draftRes.preservedNewer;

      const toConfirm = [...appliedIds, ...alreadyIds].map(id => pendingIntervMap.get(id)).filter(Boolean);
      try {
        const cRes = await campApiRef.confirmarIntervencoesAplicadas(toConfirm, savedVersionId);
        if (!isSessionCurrent(mySeq, myUid)) return;
        intervencaoConfirmada = cRes.falhas.length === 0;
      } catch (cErr) {
        if (isSessionChangedError(cErr)) return;
        intervencaoConfirmada = false;
      }

      if (msg.resumoCampanha) {
        try {
          const pRes = await campApiRef.atualizarProjecaoNasCampanhas(savedCharId, msg.resumoCampanha);
          if (!isSessionCurrent(mySeq, myUid)) return;
          projecaoSincronizada = pRes.falhas === 0;
        } catch (pErr) {
          if (isSessionChangedError(pErr)) return;
          projecaoSincronizada = false;
        }
      } else {
        projecaoSincronizada = true;
      }

      if (Boolean(frame && currentEditorSessionId === savedEditorSessionId && currentCharId === savedCharId)) {
        let statusTxt;
        if (hasPosterior) {
          mapDirty = true;
          setSaveBadge('● Alterações pendentes', 'dirty');
          statusTxt = 'Intervenção salva, mas existem alterações mais recentes neste aparelho.';
        } else if (!intervencaoConfirmada) {
          mapDirty = false;
          setSaveBadge('✓ Ficha salva (sync pendente)', 'dirty');
          statusTxt = 'Ficha salva com a intervenção; confirmação na campanha será reconciliada na próxima abertura.';
        } else if (!projecaoSincronizada) {
          mapDirty = false;
          setSaveBadge('✓ Confirmada (Mesa pendente)', 'dirty');
          statusTxt = 'Intervenção confirmada na sua ficha; atualização do resumo na Mesa pendente de sincronização.';
        } else {
          mapDirty = false;
          setSaveBadge('✓ Intervenção confirmada', 'ok');
          statusTxt = `Intervenção da campanha incorporada e confirmada (${appliedIds.length}).`;
        }
        setSessionStatus(statusTxt);
        sendToMap({
          tipo: 'online:intervencoes_confirmadas',
          reqId: reqIdCopy,
          savedEditSeq,
          fichaSalva,
          intervencaoConfirmada,
          projecaoSincronizada,
          haAlteracoesPosteriores: hasPosterior,
          mensagem: statusTxt
        });
      }
      refreshLibrary().catch(() => {});
    } catch (err) {
      if (!isSessionCurrent(mySeq, myUid) || isSessionChangedError(err)) return;
      if (Boolean(frame && currentEditorSessionId === savedEditorSessionId && currentCharId === savedCharId)) {
        mapDirty = true;
        setSaveBadge('● Salvar para confirmar', 'dirty');
        setSessionStatus('Intervenção aplicada na tela — clique em Salvar na minha conta para confirmar.');
      }
    } finally {
      if (isSessionCurrent(mySeq, myUid)) {
        busySave = false;
        if (activeSaveReqId === reqIdCopy) activeSaveReqId = null;
        syncSaveButtonState();
      }
    }
    return;
  }
  if (msg.tipo === 'online:carregada') {
    if (msg.ok) {
      if(autoLink){autoLink=false;setTimeout(pedirLink,50)}
      setTimeout(verificarIntervencoesDaFichaAberta, 120);
      currentCharId = msg.personagemId || currentCharId;
      if (typeof msg.editSeq === 'number' && msg.editSeq > latestMapEditSeq) latestMapEditSeq = msg.editSeq;
      if (typeof msg.dirty === 'boolean') mapDirty = msg.dirty;
      syncSaveButtonState();
      if (!navigator.onLine) {
        setSaveBadge('Sem conexão', 'offline');
        setSessionStatus('Sem conexão — baixe sua cópia privada.');
      } else if (mapDirty) {
        setSaveBadge('● Rascunho recuperado', 'dirty');
        setSessionStatus('Salve na conta para consolidar esta versão.');
      } else {
        setSaveBadge('✓ Carregada', 'ok');
        setSessionStatus(msg.apelido ? `Editando: ${msg.apelido}` : 'Personagem carregada');
      }
    } else {
      setSessionStatus(msg.erro || 'Não foi possível abrir esta personagem.');
      forceCloseSheetForSessionChange(msg.erro || 'O arquivo selecionado não pôde ser carregado.', 'err');
    }
    return;
  }

  if (msg.tipo === 'online:alteracao') {
    mapDirty = Boolean(msg.dirty);
    if (msg.personagemId) currentCharId = msg.personagemId;
    if (typeof msg.editSeq === 'number' && msg.editSeq > latestMapEditSeq) latestMapEditSeq = msg.editSeq;
    if (!busySave && !pendingSaveRequest) {
      if (mapDirty) {
        setSaveBadge(navigator.onLine ? '● Alterações pendentes' : '⚠ Sem conexão', navigator.onLine ? 'dirty' : 'offline');
        setSessionStatus(navigator.onLine
          ? (autoDraftEnabled ? 'Rascunho automático ativo neste aparelho' : 'Lembre de salvar antes de sair')
          : 'Sem conexão — alterações pendentes (baixe sua cópia privada)');
      } else if (navigator.onLine) {
        setSaveBadge('✓ Salvo', 'ok');
      }
    }
    return;
  }

  if (msg.tipo === 'online:rascunho_snapshot') {
    if (!autoDraftEnabled || !msg.pacote) return;
    const mySeq = sessionSeq;
    const myUid = getSessionUid();
    const scopeKey = getScopeKey();
    const snapEdId = String(msg.editorSessionId || currentEditorSessionId || '');
    const snapEditSeq = typeof msg.editSeq === 'number' ? msg.editSeq : latestMapEditSeq;
    const charId = String(msg.personagemId || (msg.contexto && msg.contexto.personagemId) || currentCharId || '');
    if (!charId) return;
    currentCharId = charId;
    if (snapEdId && snapEdId === currentEditorSessionId && snapEditSeq > latestMapEditSeq) {
      latestMapEditSeq = snapEditSeq;
    }
    const putRes = await putLocalDraft(scopeKey, charId, msg.pacote, {
      editorSessionId: snapEdId,
      editSeq: snapEditSeq,
      revId: msg.revId || `${snapEdId}:${snapEditSeq}`,
      baseDraftRevId: msg.baseDraftRevId || currentBaseDraftRevId,
      sessionSeq: mySeq,
      versaoBaseId: currentLoadedVersionId || '',
      contexto: msg.contexto || {}
    });
    if (!isSessionCurrent(mySeq, myUid)) return;
    if (putRes.stored && mapDirty && !busySave && !pendingSaveRequest) {
      setSaveBadge(navigator.onLine ? '💾 Rascunho local guardado' : '⚠ Sem conexão (rascunho local)', navigator.onLine ? 'dirty' : 'offline');
    }
    return;
  }

  if (msg.tipo === 'online:abrir_biblioteca') {
    mapDirty = Boolean(msg.dirty);
    closeSheet(false);
    return;
  }

  if (msg.tipo === 'online:salvar_cancelado') {
    clearPendingSaveWait();
    busySave = false;
    activeSaveReqId = null;
    setSaveBadge(navigator.onLine ? (mapDirty ? '● Alterações pendentes' : 'Pronta') : '⚠ Sem conexão', navigator.onLine ? (mapDirty ? 'dirty' : '') : 'offline');
    setSessionStatus(msg.motivo || 'Salvamento não iniciado');
    syncSaveButtonState();
    return;
  }

  if (msg.tipo === 'online:salvar') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ('onl-' + Date.now());
    const mySeq = sessionSeq;
    const myUid = getSessionUid();
    const scopeKey = getScopeKey();
    const sess = activeSession;
    const saveStartedAt = Date.now();
    const savedEditorSessionId = String(msg.editorSessionId || currentEditorSessionId || '');
    const savedEditSeq = typeof msg.editSeq === 'number' ? msg.editSeq : latestMapEditSeq;
    const savedRevId = String(msg.revId || `${savedEditorSessionId}:${savedEditSeq}`);
    const savedBaseDraftRevId = typeof msg.baseDraftRevId === 'string' ? msg.baseDraftRevId : currentBaseDraftRevId;
    if (savedEditorSessionId === currentEditorSessionId && savedEditSeq > latestMapEditSeq) {
      latestMapEditSeq = savedEditSeq;
    }
    clearPendingSaveWait();

    if (!sess || !sess.verified || !myUid) {
      syncSaveButtonState();
      sendToMap({ tipo: 'online:resultado', reqId, ok: false, erro: 'Entre na sua conta em Minhas Jornadas para salvar online, ou baixe uma cópia privada.' });
      return;
    }
    if (busySave && activeSaveReqId && activeSaveReqId !== reqId) {
      syncSaveButtonState();
      sendToMap({ tipo: 'online:resultado', reqId, ok: false, erro: 'Já existe um salvamento em andamento. Aguarde alguns segundos.' });
      return;
    }
    if (!navigator.onLine) {
      setSaveBadge('⚠ Sem conexão', 'offline');
      setSessionStatus('Sem conexão — baixe sua cópia privada.');
      syncSaveButtonState();
      sendToMap({ tipo: 'online:resultado', reqId, ok: false, erro: 'Sem conexão com a internet. Suas alterações continuam na tela; baixe uma cópia privada.' });
      return;
    }

    busySave = true;
    activeSaveReqId = reqId;
    syncSaveButtonState();
    setSaveBadge('⏳ Salvando…', '');
    setSessionStatus('Gravando na sua conta…');

    try {
      const ctx = { leitura:msg.leitura, ...(msg.contexto || {}), versaoBaseId: currentLoadedVersionId || '' };
      const res = await withTimeout(
        sess.saveCharacter(msg.pacote, ctx),
        SAVE_COMMIT_TIMEOUT_MS,
        'Tempo limite ao gravar na conta online. Suas alterações continuam na tela; tente novamente ou baixe uma cópia privada.'
      );
      // Descartar conclusao se a conta mudou ou foi encerrada durante a gravacao
      if (!isSessionCurrent(mySeq, myUid)) return;

      const savedCharId = String(res.personagemId || msg.personagemId || currentCharId || '');
      const stillSameIframe = Boolean(frame && currentEditorSessionId && currentEditorSessionId === savedEditorSessionId);
      if (stillSameIframe) {
        currentCharId = savedCharId || currentCharId;
        currentLoadedVersionId = res.versaoId || currentLoadedVersionId;
      }
      if (res.storageMode) currentStorageMode = res.storageMode;
      if (mesaFeatureEnabled && activeCampApi && msg.resumoCampanha && savedCharId) {
        activeCampApi.atualizarProjecaoNasCampanhas(savedCharId, msg.resumoCampanha).catch(() => {});
      }
      if (mesaFeatureEnabled && activeCampApi && pendingIntervMap.size && savedCharId === currentCharId) {
        const arrConf = [...pendingIntervMap.values()].filter(x => x && x.personagemId === savedCharId);
        if (arrConf.length) activeCampApi.confirmarIntervencoesAplicadas(arrConf, res.versaoId || '').catch(() => {});
      }

      // Controle de revisao atomico: exclui rascunho local APENAS se for desta revisao ou anterior (mesma transacao IDB)
      const hasNewerInThisTabBeforeTx = Boolean(stillSameIframe && latestMapEditSeq > savedEditSeq);
      if(recoveredKey && savedBaseDraftRevId && !hasNewerInThisTabBeforeTx) await deleteLocalDraftExplicit(scopeKey,savedCharId,recoveredKey,savedBaseDraftRevId);
      const draftRes = await deleteLocalDraftIfNotNewer(scopeKey, savedCharId, {
        editorSessionId: savedEditorSessionId,
        editSeq: savedEditSeq,
        revId: savedRevId,
        baseDraftRevId: savedBaseDraftRevId,
        reqId,
        startedAt: saveStartedAt,
        hasLocalNewerEdits: hasNewerInThisTabBeforeTx
      });
      if (!isSessionCurrent(mySeq, myUid)) return;

      const hasNewerInThisTabAfterTx = Boolean(frame && currentEditorSessionId && currentEditorSessionId === savedEditorSessionId && latestMapEditSeq > savedEditSeq);
      const hasPosteriorChanges = hasNewerInThisTabBeforeTx || hasNewerInThisTabAfterTx || draftRes.preservedNewer;

      if (hasPosteriorChanges) {
        const posteriorMsg = 'Versão anterior salva. Existem alterações mais recentes neste aparelho.';
        if (stillSameIframe) {
          mapDirty = true;
          currentBaseDraftRevId = '';
          setSaveBadge('● Alterações pendentes', 'dirty');
          setSessionStatus(posteriorMsg);
          // Se houve edicao na mesma aba antes do debounce gravar no IDB, solicita flush imediato
          if ((hasNewerInThisTabBeforeTx || hasNewerInThisTabAfterTx) && !draftRes.preservedNewer && autoDraftEnabled) {
            sendToMap({ tipo: 'online:pedir_rascunho' });
          }
          sendToMap({
            tipo: 'online:resultado',
            reqId,
            ok: true,
            haAlteracoesPosteriores: true,
            rascunhoPreservado: true,
            savedEditSeq,
            savedRevId,
            mensagem: posteriorMsg,
            status: posteriorMsg,
            personagemId: savedCharId,
            versaoId: res.versaoId,
            versaoNumero: res.versaoNumero
          });
        }
        refreshLibrary().catch(() => {});
      } else {
        const hasNum = typeof res.versaoNumero === 'number';
        const statusTxt = res.houveConcorrencia && hasNum
          ? `Versão ${res.versaoNumero} salva (edição paralela preservada no histórico)`
          : (res.rascunho
            ? (hasNum ? `Rascunho salvo (versão ${res.versaoNumero}) · EXP confirmada preservada` : 'Rascunho salvo na conta')
            : (hasNum ? `Salvo na conta · versão ${res.versaoNumero}` : 'Personagem salva na conta'));
        const msgTxt = res.houveConcorrencia && hasNum
          ? `Nova versão ${res.versaoNumero} salva. Outra alteração recente de outro aparelho foi preservada no histórico.`
          : (res.rascunho
            ? (hasNum ? `Rascunho salvo na conta (versão ${res.versaoNumero}). Sua última distribuição confirmada de EXP foi preservada.` : 'Rascunho salvo na conta.')
            : (hasNum ? `Personagem salva na sua conta (versão ${res.versaoNumero}).` : 'Personagem salva na conta.'));

        if (stillSameIframe) {
          mapDirty = false;
          currentBaseDraftRevId = '';
          setSaveBadge(res.rascunho ? '✓ Rascunho na conta' : '✓ Salvo na conta', 'ok');
          setSessionStatus(statusTxt);
          sendToMap({
            tipo: 'online:resultado',
            reqId,
            ok: true,
            haAlteracoesPosteriores: false,
            rascunhoPreservado: false,
            savedEditSeq,
            savedRevId,
            mensagem: msgTxt,
            status: statusTxt,
            personagemId: savedCharId,
            versaoId: res.versaoId,
            versaoNumero: res.versaoNumero
          });
        }
        refreshLibrary().catch(() => {});
      }
    } catch (err) {
      if (!isSessionCurrent(mySeq, myUid) || isSessionChangedError(err)) return;
      const errMsg = (err && err.message) || 'Gravação não confirmada. Baixe uma cópia privada pelo menu Ficha.';
      const stillSameIframe = Boolean(frame && currentEditorSessionId && currentEditorSessionId === savedEditorSessionId);
      if (stillSameIframe) {
        setSaveBadge('⚠ Não confirmado', 'offline');
        setSessionStatus('Gravação não confirmada');
        sendToMap({ tipo: 'online:resultado', reqId, ok: false, erro: errMsg });
      }
    } finally {
      if (isSessionCurrent(mySeq, myUid)) {
        busySave = false;
        if (activeSaveReqId === reqId) activeSaveReqId = null;
        clearPendingSaveWait();
        syncSaveButtonState();
      }
    }
  }
});

window.addEventListener('offline', () => {
  if (pendingSaveRequest) clearPendingSaveWait();
  if (frame) {
    setSaveBadge('⚠ Sem conexão', 'offline');
    setSessionStatus('Sem conexão — baixe sua cópia privada.');
  }
  showBanner('Você está sem conexão com a internet. Baixe uma cópia privada antes de sair para não perder seu trabalho.', 'err');
  $('connPill').textContent = 'Sem conexão';
  $('connPill').className = 'pill warn';
  pushOnlineStateToMap('Sem conexão — baixe sua cópia privada');
  syncSaveButtonState();
});
window.addEventListener('online', () => {
  showBanner('Conexão restabelecida.', 'ok');
  $('connPill').textContent = 'Conectado';
  $('connPill').className = 'pill ok';
  if (frame && !busySave && !pendingSaveRequest) {
    setSaveBadge(mapDirty ? '● Alterações pendentes' : '✓ Conectado', mapDirty ? 'dirty' : 'ok');
    setSessionStatus(mapDirty
      ? 'Conexão restabelecida · alterações prontas para salvar'
      : 'Conexão restabelecida · pronta para edição');
  }
  pushOnlineStateToMap();
  syncSaveButtonState();
});

function makeInitials(name) {
  const parts = String(name || 'P').trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '') || 'P').toUpperCase();
}

function renderDraftsPanel() {
  const sec = $('draftsSection');
  const wrap = $('draftRows');
  wrap.replaceChildren();
  sec.hidden = !cachedDrafts.length;
  for (const dr of cachedDrafts) {
    const row = document.createElement('div');
    row.className = 'draft-row';
    const info = document.createElement('div');
    info.className = 'draft-info';
    const st = document.createElement('strong');
    st.textContent = `${dr.apelido}` + (dr.rascunhoExcedente ? ' (Rascunho de EXP)' : '');
    const sm = document.createElement('small');
    sm.textContent = `Rascunho local guardado em ${fmtDate(dr.salvoEm)} · ainda não consolidado na conta`;
    info.append(st, sm);

    const btns = document.createElement('div');
    btns.className = 'ver-btns';

    const contBtn = document.createElement('button');
    contBtn.type = 'button';
    contBtn.className = 'btn-sm primary';
    contBtn.textContent = '🪶 Recuperar e continuar';
    contBtn.onclick = () => {
      openSheet(dr.pacote, { draftKey:dr.key,
        recordId: dr.personagemId,
        versaoBaseId: dr.versaoBaseId || '',
        baseDraftRevId: dr.revId || '',
        iniciarComoPendente: true,
        modoAventura: false
      });
    };

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn-sm btn-ghost';
    dlBtn.textContent = '💾 Baixar cópia';
    dlBtn.onclick = () => downloadPrivateFile(dr.pacote, dr.apelido);

    const discBtn = document.createElement('button');
    discBtn.type = 'button';
    discBtn.className = 'btn-sm btn-ghost';
    discBtn.textContent = 'Descartar rascunho';
    discBtn.onclick = async () => {
      if (!confirm(`Descartar o rascunho local de "${dr.apelido}"? As versões já salvas na conta continuam intactas.`)) return;
      await deleteLocalDraftExplicit(dr.scopeKey, dr.personagemId,dr.key,dr.revId);
      await refreshDraftsAndHome();
    };

    btns.append(contBtn, dlBtn, discBtn);
    row.append(info, btns);
    wrap.append(row);
  }
}

async function refreshDraftsAndHome() {
  const mySeq = sessionSeq;
  const myUid = getSessionUid();
  const scopeKey = getScopeKey();
  const list = await listLocalDraftsForScope(scopeKey);
  if (!isSessionCurrent(mySeq, myUid)) return;
  cachedDrafts = list;
  renderDraftsPanel();
  if (activeSession && activeSession.verified) renderCards();
}

function renderCards() {
  const isV1Fallback = currentStorageMode === 'v1' && cachedChars.length === 0;
  $('libControls').hidden = isV1Fallback;
  const modePill = $('storageModePill');
  if (isV1Fallback) {
    modePill.hidden = false;
    modePill.textContent = 'Modo compatível (versões)';
  } else {
    modePill.hidden = true;
  }

  const draftByChar = new Map(cachedDrafts.map(d => [d.personagemId, d]));
  const query = ($('searchInput').value || '').trim().toLowerCase();
  const ativas = cachedChars.filter(c => !c.arquivada);
  const arquivadas = cachedChars.filter(c => c.arquivada);
  $('cntAtivas').textContent = String(ativas.length);
  $('cntArquivadas').textContent = String(arquivadas.length);

  const source = activeTab === 'arquivadas' ? arquivadas : ativas;
  const filtered = query
    ? source.filter(c => `${c.nome} ${c.especie} ${c.povo} ${c.familia} ${c.papelSocial} ${c.campanhaNome}`.toLowerCase().includes(query))
    : source;

  const grid = $('cards');
  grid.replaceChildren();
  $('emptyCards').hidden = filtered.length > 0 || cachedLegacy.length > 0;

  for (const c of filtered) {
    const localDraft = draftByChar.get(c.personagemId);
    const card = document.createElement('article');
    card.className = 'char-card' + (c.arquivada ? ' archived' : '') + (localDraft ? ' has-draft' : '');
    const top = document.createElement('div');
    top.className = 'char-top';

    const port = document.createElement('div');
    port.className = 'char-portrait';
    if (c.retratoThumb) {
      const img = document.createElement('img');
      img.src = c.retratoThumb;
      img.alt = `Retrato de ${c.nome}`;
      img.decoding = 'async';
      img.loading = 'lazy';
      port.append(img);
    } else {
      port.textContent = makeInitials(c.nome);
    }

    const meta = document.createElement('div');
    meta.className = 'char-meta';
    const title = document.createElement('h3');
    title.textContent = c.nome;
    const subLines = [c.especie, [c.povo, c.familia].filter(Boolean).join(' · '), c.papelSocial].filter(Boolean);
    const sub = document.createElement('div');
    sub.className = 'char-sub';
    sub.textContent = subLines.length ? subLines.join(' • ') : 'Origem e papel em construção';

    const pills = document.createElement('div');
    pills.className = 'char-pills';
    const addPill = (txt, cls = '') => {
      const sp = document.createElement('span');
      sp.className = 'pill' + (cls ? ' ' + cls : '');
      sp.textContent = txt;
      pills.append(sp);
    };
    if (c.narrativo) addPill('Modo Narrativo');
    else if (typeof c.nivel === 'number') addPill(`Nível ${c.nivel}`);
    if (c.campanhaNome || c.campanhaId) addPill(`⚑ ${c.campanhaNome || c.campanhaId}`, 'camp');
    addPill(`${c.totalVersoes} ${c.totalVersoes === 1 ? 'versão' : 'versões'}`);
    if (localDraft) addPill('● Alterações pendentes neste aparelho', 'warn');
    else if (c.arquivada) addPill('Arquivada', 'muted');
    else if (c.temRascunhoExcedente) addPill('Rascunho (EXP em revisão)', 'warn');
    else addPill('Salva na conta', 'ok');

    const dt = document.createElement('div');
    dt.className = 'char-date';
    dt.textContent = `Última alteração: ${fmtDate(c.atualizadoEm)}`;

    meta.append(title, sub, pills, dt);
    top.append(port, meta);

    const actions = document.createElement('div');
    actions.className = 'char-actions';
    const mkBtn = (label, cls, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn-sm ' + cls;
      b.textContent = label;
      b.onclick = async () => {
        const mySeq = sessionSeq;
        const myUid = getSessionUid();
        const sess = activeSession;
        if (!sess || !sess.verified || !myUid) return;
        b.disabled = true;
        try { await onClick(sess, mySeq, myUid); }
        catch (err) {
          if (!isSessionCurrent(mySeq, myUid) || isSessionChangedError(err)) return;
          showBanner((err && err.message) || 'Não foi possível concluir esta ação.', 'err');
        }
        finally { if (isSessionCurrent(mySeq, myUid)) b.disabled = false; }
      };
      return b;
    };

    actions.append(
      mkBtn('⚔️ Continuar aventura', 'primary full', async (sess, mySeq, myUid) => {
        const { packet } = await sess.loadVersion(c.personagemId, c.ultimaVersaoId);
        if (!isSessionCurrent(mySeq, myUid)) return;
        openSheet(packet, { recordId: c.personagemId, versaoBaseId: c.ultimaVersaoId, modoAventura: true });
      }),
      mkBtn('🪶 Abrir ficha', '', async (sess, mySeq, myUid) => {
        const { packet } = await sess.loadVersion(c.personagemId, c.ultimaVersaoId);
        if (!isSessionCurrent(mySeq, myUid)) return;
        openSheet(packet, { recordId: c.personagemId, versaoBaseId: c.ultimaVersaoId, modoAventura: false });
      }),
      mkBtn('↗ Compartilhar','btn-ghost',async(sess,seq,u)=>{
        const {packet}=await sess.loadVersion(c.personagemId,c.ultimaVersaoId);
        if(isSessionCurrent(seq,u))openSheet(packet,{recordId:c.personagemId,versaoBaseId:c.ultimaVersaoId,compartilhar:true});
      }),
      mkBtn('🕘 Histórico de versões', 'btn-ghost', async () => { await openHistoryModal(c); }),
      mkBtn('📑 Duplicar', 'btn-ghost', async (sess, mySeq, myUid) => {
        await sess.duplicateCharacter(c.personagemId, c.ultimaVersaoId);
        if (!isSessionCurrent(mySeq, myUid)) return;
        showBanner(`Cópia independente de "${c.nome}" criada na sua biblioteca.`, 'ok');
        await refreshLibrary();
      }),
      mkBtn('💾 Baixar cópia privada', 'btn-ghost', async (sess, mySeq, myUid) => {
        const { packet } = await sess.loadVersion(c.personagemId, c.ultimaVersaoId);
        if (!isSessionCurrent(mySeq, myUid)) return;
        downloadPrivateFile(packet, c.nome);
        showBanner(`Cópia privada de "${c.nome}" baixada.`, 'ok');
      }),
      mkBtn(c.arquivada ? '📤 Desarquivar' : '📦 Arquivar', 'btn-ghost', async (sess, mySeq, myUid) => {
        await sess.setArchived(c.personagemId, !c.arquivada);
        if (!isSessionCurrent(mySeq, myUid)) return;
        showBanner(c.arquivada ? `"${c.nome}" voltou para Ativas.` : `"${c.nome}" foi arquivada com segurança.`, 'ok');
        await refreshLibrary();
      })
    );
    card.append(top, actions);
    grid.append(card);
  }

  const legWrap = $('legacyWrap');
  const legRows = $('legacyRows');
  legRows.replaceChildren();
  legWrap.hidden = cachedLegacy.length === 0;
  if (isV1Fallback) {
    legWrap.open = true;
    $('legacySummary').textContent = 'Versões salvas na conta';
    $('legacyHint').textContent = 'Toque numa versão para continuar. Aqui aparecem até 100 versões recentes. Guarde também uma cópia privada.';
  } else {
    $('legacySummary').textContent = 'Versões anteriores (formato inicial)';
    $('legacyHint').textContent = 'Registros salvos no formato anterior (até 100 mais recentes). Ao abrir e salvar novamente, a personagem passa a aparecer nos cartões acima.';
  }
  for (const leg of cachedLegacy) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn-sm btn-ghost';
    b.style.display = 'block';
    b.style.marginTop = '6px';
    b.textContent = `${leg.nome} · ${fmtDate(leg.data)}`;
    b.onclick = async () => {
      const mySeq = sessionSeq;
      const myUid = getSessionUid();
      const sess = activeSession;
      if (!sess || !sess.verified || !myUid) return;
      b.disabled = true;
      try {
        const pkt = await sess.loadLegacyVersion(leg.id);
        if (!isSessionCurrent(mySeq, myUid)) return;
        openSheet(pkt, { newRecordId: false, modoAventura: false });
      } catch (err) {
        if (!isSessionCurrent(mySeq, myUid) || isSessionChangedError(err)) return;
        showBanner((err && err.message) || 'Não foi possível abrir a versão anterior.', 'err');
      } finally { if (isSessionCurrent(mySeq, myUid)) b.disabled = false; }
    };
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px';
    b.style.cssText = 'overflow-wrap:anywhere;max-width:100%;white-space:normal';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-sm btn-ghost';
    remove.textContent = 'Excluir versão';
    remove.style.color = '#922e25';
    remove.setAttribute('aria-label','Excluir versão de ' + b.textContent);
    remove.onclick = async () => {
      const seq = sessionSeq, uid = getSessionUid(), sess = activeSession;
      if (!uid || !sess?.verified || !confirm('Excluir definitivamente da sua conta?\n\n' + b.textContent + '\n\nSó esta versão será apagada. As outras versões e as cópias baixadas serão mantidas. Esta ação não pode ser desfeita.')) return;
      b.disabled = remove.disabled = true;
      try {
        await sess.deleteVersion(leg.id);
        if (!isSessionCurrent(seq,uid)) return;
        row.remove();
        showBanner('Versão excluída da conta.', 'ok');
        await refreshLibrary();
      } catch {
        if (!isSessionCurrent(seq,uid)) return;
        showBanner('Não foi possível confirmar a exclusão. Atualize a lista e confira.', 'err');
        b.disabled = remove.disabled = false;
      }
    };
    row.append(b,remove);
    legRows.append(row);
  }
}

async function openHistoryModal(charItem) {
  const mySeq = sessionSeq;
  const myUid = getSessionUid();
  const sess = activeSession;
  if (!sess || !sess.verified || !myUid) return;

  const dlg = $('historyModal');
  dlg.replaceChildren();
  const h = document.createElement('h2');
  h.textContent = `Histórico de versões · ${charItem.nome}`;
  const intro = document.createElement('p');
  intro.className = 'hint';
  intro.textContent = 'Cada salvamento cria uma nova versão imutável. Abrir uma versão antiga não apaga as versões mais recentes.';
  const listWrap = document.createElement('div');
  listWrap.textContent = 'Carregando versões…';
  const footer = document.createElement('div');
  footer.className = 'actions-row';
  footer.style.justifyContent = 'flex-end';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = 'Fechar';
  closeBtn.onclick = () => dlg.close();
  footer.append(closeBtn);
  dlg.append(h, intro, listWrap, footer);
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');

  try {
    const versions = await sess.listVersions(charItem.personagemId);
    if (!isSessionCurrent(mySeq, myUid)) { closeHistoryModalIfOpen(); return; }
    listWrap.replaceChildren();
    if (!versions.length) { listWrap.textContent = 'Nenhuma versão encontrada.'; return; }
    for (const v of versions) {
      const row = document.createElement('div');
      row.className = 'ver-row';
      const info = document.createElement('div');
      info.className = 'ver-info';
      const st = document.createElement('strong');
      st.textContent = `${v.nome} · ${v.versaoId.slice(-6)}` + (v.rascunho ? ' (Rascunho)' : '');
      const sm = document.createElement('small');
      sm.textContent = `${fmtDate(v.data)} · ${fmtBytes(v.bytesTotal)}` + (v.midiasQtd ? ` · ${v.midiasQtd} imagem(ns) vinculada(s)` : '');
      info.append(st, sm);

      const btns = document.createElement('div');
      btns.className = 'ver-btns';
      const openB = document.createElement('button');
      openB.type = 'button';
      openB.className = 'btn-sm primary';
      openB.textContent = 'Abrir esta versão';
      openB.onclick = async () => {
        const opSeq = sessionSeq;
        const opUid = getSessionUid();
        const opSess = activeSession;
        if (!opSess || !opSess.verified || !opUid) return;
        openB.disabled = true;
        try {
          const { packet } = await opSess.loadVersion(charItem.personagemId, v.versaoId);
          if (!isSessionCurrent(opSeq, opUid)) { closeHistoryModalIfOpen(); return; }
          dlg.close();
          openSheet(packet, { recordId: charItem.personagemId, versaoBaseId: v.versaoId, versaoHistorica: v.versaoId !== charItem.ultimaVersaoId, modoAventura: false });
        } catch (err) {
          if (!isSessionCurrent(opSeq, opUid) || isSessionChangedError(err)) return;
          showBanner((err && err.message) || 'Não foi possível abrir esta versão.', 'err');
        }
        finally { if (isSessionCurrent(opSeq, opUid)) openB.disabled = false; }
      };
      const dlB = document.createElement('button');
      dlB.type = 'button';
      dlB.className = 'btn-sm btn-ghost';
      dlB.textContent = '💾 Baixar cópia';
      dlB.onclick = async () => {
        const opSeq = sessionSeq;
        const opUid = getSessionUid();
        const opSess = activeSession;
        if (!opSess || !opSess.verified || !opUid) return;
        dlB.disabled = true;
        try {
          const { packet } = await opSess.loadVersion(charItem.personagemId, v.versaoId);
          if (!isSessionCurrent(opSeq, opUid)) { closeHistoryModalIfOpen(); return; }
          downloadPrivateFile(packet, `${v.nome}_v${v.numero}`);
        } catch (err) {
          if (!isSessionCurrent(opSeq, opUid) || isSessionChangedError(err)) return;
          showBanner((err && err.message) || 'Não foi possível baixar esta versão.', 'err');
        }
        finally { if (isSessionCurrent(opSeq, opUid)) dlB.disabled = false; }
      };
      const del=document.createElement('button');
      del.type='button';del.className='btn-sm btn-ghost';del.style.color='#942e26';del.textContent='Excluir versão';
      del.onclick=async()=>{
        if(!isSessionCurrent(mySeq,myUid))return;
        if(!confirm('Excluir definitivamente '+v.nome+' de '+fmtDate(v.data)+'? '+(charItem.totalVersoes===1?'Esta é a última versão. O cartão também será removido. ':'As demais versões serão mantidas. ')+'Imagens armazenadas separadamente e cópias locais permanecem.'))return;
        del.disabled=true;
        try{
          await sess.removeRevision(charItem,v,versions.find(x=>x.versaoId!==v.versaoId));
          if(!isSessionCurrent(mySeq,myUid))return;
          dlg.close();showBanner('Versão excluída.', 'ok');await refreshLibrary();
        }catch{if(isSessionCurrent(mySeq,myUid)){del.disabled=false;alert('Exclusão não confirmada. Atualize sua biblioteca.');}}
      };
      btns.append(openB, dlB,del);
      row.append(info, btns);
      listWrap.append(row);
    }
  } catch (err) {
    if (!isSessionCurrent(mySeq, myUid) || isSessionChangedError(err)) { closeHistoryModalIfOpen(); return; }
    listWrap.textContent = (err && err.message) || 'Não foi possível consultar o histórico.';
  }
}

async function refreshLibrary() {
  const mySeq = sessionSeq;
  const myUid = getSessionUid();
  const sess = activeSession;
  if (!sess || !sess.verified || !myUid) return;
  const myRefresh = ++libraryRefreshSeq;
  try {
    const [res, drafts] = await Promise.all([
      sess.listCharacters(),
      listLocalDraftsForScope(getScopeKey(sess))
    ]);
    if (!isSessionCurrent(mySeq, myUid) || myRefresh !== libraryRefreshSeq) return;
    currentStorageMode = res.storageMode || 'v2';
    cachedChars = res.characters;
    cachedLegacy = res.legacy;
    cachedDrafts = drafts;
    renderDraftsPanel();
    renderCards();
  } catch (err) {
    if (!isSessionCurrent(mySeq, myUid) || myRefresh !== libraryRefreshSeq || isSessionChangedError(err)) return;
    showBanner((err && err.message) || 'Não foi possível atualizar sua biblioteca de personagens.', 'err');
  }
}

$('autoDraftToggle').checked = autoDraftEnabled;
$('autoDraftToggle').onchange = (ev) => {
  writeAutoDraftPref(ev.target.checked);
  pushOnlineStateToMap();
  showBanner(autoDraftEnabled
    ? 'Rascunho automático ativado neste aparelho (proteção contra fechamento acidental).'
    : 'Rascunho automático pausado. Lembre de salvar na conta ou baixar cópia privada antes de sair.', 'ok');
};
let sessionOnly=async()=>{};
$('clearDraftsBtn').onclick = async () => {
  if (!confirm('Ativar modo computador compartilhado? Isso desativa o rascunho automático e apaga os rascunhos temporários guardados neste navegador (suas versões salvas na conta permanecem intactas).')) return;
  $('remember').checked=false;
  try{localStorage.removeItem('redondeta-link-pref')}catch{}
  if(activeSession)try{await sessionOnly()}catch{showBanner('Não foi possível alterar a sessão. Saia da conta antes de deixar o aparelho.', 'err');return}
  writeAutoDraftPref(false);
  await clearAllLocalDrafts(null);
  cachedDrafts = [];
  renderDraftsPanel();
  if (activeSession && activeSession.verified) renderCards();
  pushOnlineStateToMap();
  showBanner('Rascunhos locais removidos e gravação automática neste aparelho desativada.', 'ok');
};

$('nova').onclick = () => openSheet(null);
$('abrir').onclick = () => $('file').click();
$('file').onchange = async (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  ev.target.value = '';
  try {
    if (f.size > 15000000) throw new Error('Selecione um arquivo de personagem de até 15 MB.');
    const obj = JSON.parse(await f.text());
    if (!obj || (!obj.current?.identidade && !obj.identidade)) throw new Error('O arquivo selecionado não é uma ficha válida de Redondeta.');
    openSheet(obj, { newRecordId: false, modoAventura: false });
  } catch (err) { showBanner((err && err.message) || 'Não foi possível abrir o arquivo selecionado.', 'err'); }
};
$('back').onclick = () => closeSheet(false);
$('quickBackup').onclick = () => {
  if (!frame || !mapReady) return;
  sendToMap({ tipo: 'online:baixar_privado' });
};
$('save').onclick = () => {
  if (!activeSession || !activeSession.verified || !mapReady || busySave || pendingSaveRequest) return;
  if (!navigator.onLine) {
    setSaveBadge('⚠ Sem conexão', 'offline');
    setSessionStatus('Sem conexão — baixe sua cópia privada.');
    showBanner('Sem conexão com a internet. Baixe uma cópia privada para não perder seu trabalho.', 'err');
    syncSaveButtonState();
    return;
  }
  const reqId = 'top-' + Date.now().toString(36);
  pendingSaveRequest = reqId;
  syncSaveButtonState();
  setSaveBadge('⏳ Preparando…', '');
  setSessionStatus('Preparando salvamento…');
  pendingSaveTimer = setTimeout(() => {
    if (pendingSaveRequest === reqId) {
      clearPendingSaveWait();
      setSaveBadge('⚠ Tente novamente', 'offline');
      setSessionStatus('A ficha não respondeu a tempo. Tente novamente ou baixe uma cópia privada.');
      syncSaveButtonState();
    }
  }, SAVE_REQUEST_TIMEOUT_MS);
  sendToMap({ tipo: 'online:solicitar_salvar', reqId });
};
$('tabAtivas').onclick = () => { activeTab = 'ativas'; $('tabAtivas').setAttribute('aria-pressed', 'true'); $('tabArquivadas').setAttribute('aria-pressed', 'false'); renderCards(); };
$('tabArquivadas').onclick = () => { activeTab = 'arquivadas'; $('tabAtivas').setAttribute('aria-pressed', 'false'); $('tabArquivadas').setAttribute('aria-pressed', 'true'); renderCards(); };
$('searchInput').oninput = () => renderCards();
$('refreshBtn').onclick = () => refreshLibrary();

refreshDraftsAndHome();

import('./config.js').then(async ({ config }) => {
  if (!config) return;
  mesaFeatureEnabled = config.mesaAtiva !== false;
  const { connect } = await import('./cloud.js?v=040r2');
  await connect(config, {
    onInitAuthUI: ({ isFinishingLink, googleEnabled, sendEmailLink, signInGoogle, signOut, useSessionOnly }) => {
      sessionOnly=useSessionOnly;
      const remember=$('remember'),google=$('google');
      const pref='redondeta-link-pref';
      function failure(e){
        const code=e?.code||'';
        const messages={
          'auth/quota-exceeded':'O limite de envios foi atingido. Entre com Google se o seu endereço for uma Conta Google ou aguarde a renovação da cota.',
          'auth/too-many-requests':'Muitas tentativas. Aguarde antes de pedir outro link ou entre com Google.',
          'auth/invalid-email':'Confira o endereço de e-mail.',
          'auth/network-request-failed':'Verifique sua conexão e tente novamente.',
          'auth/popup-blocked':'Permita pop-ups para este site ou abra a página diretamente no Chrome ou Safari.',
          'auth/popup-closed-by-user':'A janela de login foi fechada antes da confirmação.',
          'auth/unauthorized-domain':'Este endereço do site não está autorizado. Abra Minhas Jornadas em lbocatto.github.io.',
          'auth/invalid-action-code':'Confira se usou o mesmo e-mail e se o link ainda é válido.',
          'auth/expired-action-code':'O link expirou. Entre com Google ou peça outro link.',
          'auth/account-exists-with-different-credential':'Entre pelo link do e-mail já cadastrado.'
        };
        showBanner((messages[code]||'Não foi possível concluir o acesso. Confira a conexão e o método escolhido.')+(/^auth\/[a-z-]+$/.test(code)?' ('+code+')':''),'err');
      }
      const form = $('login').querySelector('form');
      const btn = form.querySelector('button');
      google.hidden=!googleEnabled;
      if(isFinishingLink){
        $('linkHint').textContent='Para confirmar o link, digite abaixo o mesmo e-mail que recebeu a mensagem.';
        try{remember.checked=Number(localStorage.getItem(pref))>Date.now();localStorage.removeItem(pref)}catch{}
      }
      if (isFinishingLink) {
        btn.textContent = 'Confirmar meu e-mail';
        showBanner('Digite o mesmo e-mail usado para pedir o link e confirme para entrar.');
      }
      form.onsubmit = async (e) => {
        e.preventDefault();
        const email = form.querySelector('input').value.trim();
        if(btn.disabled)return;
        btn.disabled=google.disabled=true;
        let sent=false;
        try{
          const keep=remember.checked;
          const r=await sendEmailLink(email,keep);sent=!r.finished;
          if(sent)try{if(keep)localStorage.setItem(pref,String(Date.now()+900000));else localStorage.removeItem(pref)}catch{}
          showBanner(r.message,'ok');
        }catch(e){failure(e)}
        finally{
          google.disabled=false;
          if(sent){btn.textContent='Link enviado';setTimeout(()=>{btn.disabled=false;btn.textContent='Receber outro link'},60000)}
          else btn.disabled=false;
        }
      };
      google.onclick=async()=>{
        google.disabled=true;
        try{await signInGoogle(remember.checked);showBanner('Conta conectada.','ok')}
        catch(e){failure(e)}finally{google.disabled=false}
      };
      $('exit').onclick = async () => {
        const leavingScope = getScopeKey();
        const unconsolidatedDrafts = await listLocalDraftsForScope(leavingScope);
        const hasOpenDirty = Boolean(frame && mapDirty);
        const hasPendingSave = Boolean(busySave || pendingSaveRequest);

        if (hasPendingSave || hasOpenDirty || unconsolidatedDrafts.length > 0) {
          const alertas = [];
          if (hasPendingSave) alertas.push('existe um salvamento na conta em andamento');
          if (hasOpenDirty) alertas.push('a ficha aberta tem alterações não salvas');
          if (unconsolidatedDrafts.length > 0) {
            const nomes = unconsolidatedDrafts.slice(0, 3).map(d => d.apelido).join(', ');
            const extra = unconsolidatedDrafts.length > 3 ? ` e +${unconsolidatedDrafts.length - 3}` : '';
            alertas.push(`há ${unconsolidatedDrafts.length} rascunho(s) local(is) ainda não consolidado(s) na conta (${nomes}${extra})`);
          }
          const aviso = `Atenção antes de sair da conta: ${alertas.join('; ')}.\n\nAo sair agora, os rascunhos temporários desta conta serão removidos deste aparelho para proteger sua privacidade. Cancele para salvar na conta ou baixar cópia privada antes, ou confirme para sair.`;
          if (!confirm(aviso)) return;
        }
        sessionSeq += 1;
        libraryRefreshSeq += 1;
        await clearAllLocalDrafts(leavingScope);
        forceCloseSheetForSessionChange('Encerrando sessão…', '');
        await signOut();
      };
    },
    onSessionChange: (sess) => {
      sessionSeq += 1;
      libraryRefreshSeq += 1;
      const prevUid = lastAuthenticatedUid;
      const newUid = getSessionUid(sess);
      const hadOpenFrame = Boolean(frame);
      const hadUnsavedEdits = Boolean(frame && (mapDirty || busySave || pendingSaveRequest));

      activeSession = sess;
      cachedChars = [];
      cachedLegacy = [];
      cachedDrafts = [];
      $('cards').replaceChildren();
      $('legacyRows').replaceChildren();
      renderDraftsPanel();
      closeHistoryModalIfOpen();

      // Em expiracao involuntaria ou troca de conta, NUNCA apaga os rascunhos locais de prevUid no IndexedDB:
      // eles seguem isolados sob `uid:<prevUid>::...` (invisiveis a outra conta) e recuperaveis ao voltar.
      if (prevUid && prevUid !== newUid && hadOpenFrame) {
        if (!newUid) {
          forceCloseSheetForSessionChange(
            hadUnsavedEdits
              ? 'Sua sessão foi encerrada enquanto havia alterações pendentes. A ficha foi fechada por segurança; entre novamente na mesma conta para recuperar seu rascunho local ou a última versão salva.'
              : 'Sua sessão foi encerrada. A ficha foi fechada por segurança.',
            hadUnsavedEdits ? 'err' : 'ok'
          );
        } else {
          forceCloseSheetForSessionChange(
            hadUnsavedEdits
              ? 'A conta conectada foi alterada enquanto havia alterações pendentes. A ficha da conta anterior foi fechada por segurança (eventuais rascunhos locais permanecem isolados na conta original).'
              : 'A conta conectada foi alterada. A ficha da conta anterior foi fechada por segurança.',
            hadUnsavedEdits ? 'err' : 'ok'
          );
        }
      }

      lastAuthenticatedUid = newUid;
      $('who').textContent = sess ? sess.email : '';
      $('login').hidden = Boolean(sess);
      $('library').hidden = !sess;
      $('offlineHint').hidden = Boolean(sess && sess.verified);
      syncSaveButtonState();
      pushOnlineStateToMap();

      activeRole = { professorMestre: false, mestrinho: false, ativo: false, nomePublico: '' };
      activeCampApi = null;
      pendingIntervMap.clear();
      pendingIntervReqId = '';
      if ($('envNav')) $('envNav').hidden = !(mesaFeatureEnabled && sess && sess.verified);
      if ($('navMesa')) $('navMesa').hidden = true;
      if ($('mesaModal') && $('mesaModal').open) try { $('mesaModal').close(); } catch {}
      if (!sess) { setActiveEnv('personagens'); refreshDraftsAndHome(); return; }
      if (!sess.verified) { setActiveEnv('personagens'); showBanner('Confirme seu e-mail para acessar suas personagens salvas.'); return; }
      if (mesaFeatureEnabled) {
        activeCampApi = createCampanhasApi(sess);
        const roleSeq = sessionSeq, roleUid = getSessionUid(sess);
        sess.consultarPapelUsuario().then((r) => {
          if (!isSessionCurrent(roleSeq, roleUid)) return;
          activeRole = r;
          if ($('navMesa')) $('navMesa').hidden = !Boolean(r && r.professorMestre);
          if (location.hash === '#mesa' && r && r.professorMestre) setActiveEnv('mesa');
        }).catch(() => {});
        if (location.hash === '#campanhas') setActiveEnv('campanhas');
        else setActiveEnv('personagens');
      } else {
        setActiveEnv('personagens');
      }
      refreshLibrary();
    }
  });
}).catch(() => {
  showBanner('Acesso online indisponível neste momento. Você pode criar e baixar fichas localmente sem problemas.');
});
