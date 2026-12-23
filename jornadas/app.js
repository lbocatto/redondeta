const $ = (id) => document.getElementById(id);
const ONLINE_CHANNEL = 'redondeta-online-v1';
const SAVE_REQUEST_TIMEOUT_MS = 10000;
const SAVE_COMMIT_TIMEOUT_MS = 30000;

let frame = null;
let mapReady = false;
let pendingLoad = null;
let activeSession = null;
let lastAuthenticatedUid = null;
let sessionSeq = 0;
let libraryRefreshSeq = 0;
let busySave = false;
let pendingSaveRequest = null;
let pendingSaveTimer = null;
let mapDirty = false;
let activeSaveReqId = null;
let currentLoadedVersionId = null;
let activeTab = 'ativas';
let cachedChars = [];
let cachedLegacy = [];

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

function showBanner(text, kind = '') {
  const el = $('msg');
  el.textContent = text || '';
  el.className = 'status-banner' + (kind ? ' ' + kind : '');
  el.hidden = !text;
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
  try { return dt instanceof Date ? dt.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : ''; }
  catch { return ''; }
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
  mapDirty = false;
  busySave = false;
  pendingLoad = null;
  activeSaveReqId = null;
  currentLoadedVersionId = null;
  $('session').hidden = true;
  $('home').hidden = false;
  setSessionStatus('');
  syncSaveButtonState();
  if (bannerMsg) showBanner(bannerMsg, kind);
}

function openSheet(pacote = null, opcoes = {}) {
  if (frame) return;
  showBanner('');
  setSessionStatus('Carregando ficha…');
  clearPendingSaveWait();
  mapReady = false;
  mapDirty = false;
  busySave = false;
  activeSaveReqId = null;
  currentLoadedVersionId = (opcoes && typeof opcoes.versaoBaseId === 'string') ? opcoes.versaoBaseId : null;
  pendingLoad = pacote ? { pacote, opcoes } : null;

  $('home').hidden = true;
  $('session').hidden = false;
  syncSaveButtonState();

  frame = document.createElement('iframe');
  frame.id = 'mapFrame';
  frame.title = 'MAP 15 • Ficha da personagem';
  frame.sandbox = 'allow-scripts allow-modals allow-downloads allow-forms';
  frame.src = 'mapa.html?r3';
  $('session').append(frame);
}

function closeSheet(skipConfirm = false) {
  if (!frame) return;
  if (busySave || pendingSaveRequest) {
    setSessionStatus('Aguarde a conclusão do salvamento antes de sair.');
    return;
  }
  if (!skipConfirm && mapDirty) {
    if (!confirm('Voltar para Minhas Personagens? Alterações que ainda não foram salvas serão perdidas.')) return;
  }
  forceCloseSheetForSessionChange('', '');
  if (activeSession && activeSession.verified) refreshLibrary();
}

window.addEventListener('message', async (ev) => {
  if (!frame || ev.source !== frame.contentWindow) return;
  if (ev.origin !== 'null' && ev.origin !== location.origin) return;
  const msg = ev.data;
  if (!msg || typeof msg !== 'object' || msg.canal !== ONLINE_CHANNEL || typeof msg.tipo !== 'string') return;

  if (msg.tipo === 'map:pronta') {
    mapReady = true;
    pushOnlineStateToMap();
    if (pendingLoad) {
      const reqId = 'load-' + Date.now().toString(36);
      setSessionStatus('Abrindo personagem…');
      sendToMap({ tipo: 'online:carregar', reqId, pacote: pendingLoad.pacote, opcoes: pendingLoad.opcoes });
      pendingLoad = null;
    } else {
      syncSaveButtonState();
      setSessionStatus(activeSession && activeSession.verified
        ? (navigator.onLine ? 'Pronta para edição' : 'Sem conexão — baixe sua cópia privada pelo menu Ficha.')
        : 'Modo local');
    }
    return;
  }

  if (msg.tipo === 'online:carregada') {
    if (msg.ok) {
      mapDirty = false;
      syncSaveButtonState();
      setSessionStatus(navigator.onLine
        ? (msg.apelido ? `Editando: ${msg.apelido}` : 'Personagem carregada')
        : 'Sem conexão — baixe sua cópia privada pelo menu Ficha.');
    } else {
      setSessionStatus(msg.erro || 'Não foi possível abrir esta personagem.');
      forceCloseSheetForSessionChange(msg.erro || 'O arquivo selecionado não pôde ser carregado.', 'err');
    }
    return;
  }

  if (msg.tipo === 'online:alteracao') {
    mapDirty = Boolean(msg.dirty);
    if (!busySave && !pendingSaveRequest && mapDirty) {
      setSessionStatus(navigator.onLine ? 'Alterações não salvas' : 'Sem conexão — alterações não salvas (baixe sua cópia privada)');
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
    setSessionStatus(msg.motivo || 'Salvamento não iniciado');
    syncSaveButtonState();
    return;
  }

  if (msg.tipo === 'online:salvar') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ('onl-' + Date.now());
    const mySeq = sessionSeq;
    const myUid = getSessionUid();
    const sess = activeSession;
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
      setSessionStatus('Sem conexão — baixe sua cópia privada pelo menu Ficha.');
      syncSaveButtonState();
      sendToMap({ tipo: 'online:resultado', reqId, ok: false, erro: 'Sem conexão com a internet. Suas alterações continuam na tela; baixe uma cópia privada.' });
      return;
    }

    busySave = true;
    activeSaveReqId = reqId;
    syncSaveButtonState();
    setSessionStatus('Salvando na conta…');

    try {
      const ctx = { ...(msg.contexto || {}), versaoBaseId: currentLoadedVersionId || '' };
      const res = await withTimeout(
        sess.saveCharacter(msg.pacote, ctx),
        SAVE_COMMIT_TIMEOUT_MS,
        'Tempo limite ao gravar na conta online. Suas alterações continuam na tela; tente novamente ou baixe uma cópia privada.'
      );
      if (!isSessionCurrent(mySeq, myUid)) return;
      currentLoadedVersionId = res.versaoId || currentLoadedVersionId;
      const statusTxt = res.rascunho ? 'Rascunho salvo na conta' : 'Personagem salva na conta';
      const msgTxt = statusTxt;
      setSessionStatus(statusTxt);
      sendToMap({
        tipo: 'online:resultado', reqId, ok: true,
        mensagem: msgTxt,
        status: statusTxt,
        personagemId: res.personagemId, versaoId: res.versaoId, versaoNumero: res.versaoNumero
      });
      refreshLibrary().catch(() => {});
    } catch (err) {
      if (!isSessionCurrent(mySeq, myUid) || isSessionChangedError(err)) return;
      const errMsg = (err && err.message) || 'Gravação não confirmada. Baixe uma cópia privada pelo menu Ficha.';
      setSessionStatus('Gravação não confirmada');
      sendToMap({ tipo: 'online:resultado', reqId, ok: false, erro: errMsg });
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

// Ponto 4: atualiza tambem o indicador da barra da ficha (setSessionStatus) ao perder e restabelecer conexao
window.addEventListener('offline', () => {
  if (pendingSaveRequest) clearPendingSaveWait();
  if (frame) {
    setSessionStatus('Sem conexão — baixe sua cópia privada pelo menu Ficha.');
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

function renderCards() {
  const query = ($('searchInput').value || '').trim().toLowerCase();
  const ativas = cachedChars.filter(c => !c.arquivada);
  const arquivadas = cachedChars.filter(c => c.arquivada);
  $('cntAtivas').textContent = String(ativas.length);
  $('cntArquivadas').textContent = String(arquivadas.length);

  const source = activeTab === 'arquivadas' ? arquivadas : ativas;
  const filtered = query
    ? source.filter(c => `${c.nome} ${c.especie} ${c.povo} ${c.papelSocial}`.toLowerCase().includes(query))
    : source;

  const grid = $('cards');
  grid.replaceChildren();
  $('emptyCards').hidden = filtered.length > 0 || cachedLegacy.length > 0;

  for (const c of filtered) {
    const card = document.createElement('article');
    card.className = 'char-card' + (c.arquivada ? ' archived' : '');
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
    addPill(`${c.totalVersoes} ${c.totalVersoes === 1 ? 'versão' : 'versões'}`);
    if (c.arquivada) addPill('Arquivada', 'muted');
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
      st.textContent = `Versão ${v.numero} · ${v.nome}` + (v.rascunho ? ' (Rascunho)' : '');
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
          openSheet(packet, { recordId: charItem.personagemId, versaoBaseId: v.versaoId, modoAventura: false });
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
      btns.append(openB, dlB);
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
    const res = await sess.listCharacters();
    // Descarta resposta obsoleta se houve troca de conta, logout ou consulta mais recente
    if (!isSessionCurrent(mySeq, myUid) || myRefresh !== libraryRefreshSeq) return;
    cachedChars = res.characters;
    cachedLegacy = res.legacy;
    renderCards();
  } catch (err) {
    if (!isSessionCurrent(mySeq, myUid) || myRefresh !== libraryRefreshSeq || isSessionChangedError(err)) return;
    showBanner((err && err.message) || 'Não foi possível atualizar sua biblioteca de personagens.', 'err');
  }
}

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
$('save').onclick = () => {
  if (!activeSession || !activeSession.verified || !mapReady || busySave || pendingSaveRequest) return;
  if (!navigator.onLine) {
    setSessionStatus('Sem conexão — baixe sua cópia privada pelo menu Ficha.');
    showBanner('Sem conexão com a internet. Baixe uma cópia privada para não perder seu trabalho.', 'err');
    syncSaveButtonState();
    return;
  }
  const reqId = 'top-' + Date.now().toString(36);
  pendingSaveRequest = reqId;
  syncSaveButtonState();
  setSessionStatus('Preparando salvamento…');
  pendingSaveTimer = setTimeout(() => {
    if (pendingSaveRequest === reqId) {
      clearPendingSaveWait();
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

import('./config.js').then(async ({ config }) => {
  if (!config) return;
  const { connect } = await import('./cloud.js?delete1');
  await connect(config, {
    onInitAuthUI: ({ isFinishingLink, googleEnabled, sendEmailLink, signInGoogle, signOut }) => {
      const form = $('login').querySelector('form');
      const btn = form.querySelector('button');
      $('google').hidden = !googleEnabled || isFinishingLink;
      if (isFinishingLink) {
        btn.textContent = 'Confirmar meu e-mail';
        showBanner('Digite o mesmo e-mail usado para pedir o link e confirme para entrar.');
      }
      form.onsubmit = async (e) => {
        e.preventDefault();
        const email = form.querySelector('input').value.trim();
        btn.disabled = true;
        try { const r = await sendEmailLink(email); showBanner(r.message, 'ok'); }
        catch { showBanner(isFinishingLink ? 'Confira o endereço digitado ou solicite um novo link de acesso.' : 'Não foi possível enviar o link agora. Confira o e-mail e tente novamente.', 'err'); }
        finally { btn.disabled = false; }
      };
      $('google').onclick = async () => { try { await signInGoogle(); } catch { showBanner('Acesso com conta Google não concluído.', 'err'); } };
      $('exit').onclick = async () => {
        if (frame && mapDirty) {
          const ok = confirm('Você tem alterações ainda não salvas na ficha aberta. Se sair da conta agora, elas serão descartadas. Cancele para baixar uma cópia privada antes, ou confirme para sair.');
          if (!ok) return;
        }
        sessionSeq += 1;
        libraryRefreshSeq += 1;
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
      const hadUnsavedEdits = Boolean(frame && mapDirty);

      activeSession = sess;
      cachedChars = [];
      cachedLegacy = [];
      $('cards').replaceChildren();
      $('legacyRows').replaceChildren();
      closeHistoryModalIfOpen();

      if (prevUid && prevUid !== newUid && hadOpenFrame) {
        if (!newUid) {
          forceCloseSheetForSessionChange(
            hadUnsavedEdits
              ? 'Sua sessão foi encerrada enquanto havia alterações não salvas. A ficha foi fechada por segurança para não expor dados da conta anterior. Entre novamente para recuperar a última versão salva.'
              : 'Sua sessão foi encerrada. A ficha foi fechada por segurança.',
            hadUnsavedEdits ? 'err' : 'ok'
          );
        } else {
          forceCloseSheetForSessionChange(
            hadUnsavedEdits
              ? 'A conta conectada foi alterada enquanto havia alterações não salvas. A ficha anterior foi fechada por segurança.'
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

      if (!sess) return;
      if (!sess.verified) { showBanner('Confirme seu e-mail para acessar suas personagens salvas.'); return; }
      refreshLibrary();
    }
  });
}).catch(() => {
  showBanner('Acesso online indisponível neste momento. Você pode criar e baixar fichas localmente sem problemas.');
});
