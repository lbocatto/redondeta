// Redondeta v0.4.0 — Mesa do Professor-Mestre (Campanhas, Convites, Mesa Coletiva,
// Intervencoes individuais e coletivas, Sessoes, Biblioteca do Professor e Quests).
// Toda renderizacao usa createElement/textContent (zero HTML bruto de textos de usuarios).

import {
  ESTADOS_CAMPANHA,
  ROTULOS_ESTADO_CAMPANHA,
  ROTULOS_PARTICIPACAO,
  VELOCIDADES_MAP,
  PAPEIS_BIBLIOTECA_PROFESSOR,
  VISIBILIDADES_BIBLIOTECA_PROFESSOR,
  ESTADOS_QUEST,
  calcularPercentualBarra
} from './projecao-campanha.js?v=040r2';
import { abrirModalIntervencao, abrirHistoricoIntervencoes } from './intervencoes.js?v=040r2';

function el(tag, attrs = {}, text = '') {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'className') node.className = v;
    else node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

function fmtDateBR(d) {
  if (!d) return '';
  try {
    const dt = d instanceof Date ? d : new Date(d);
    return dt.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  } catch { return ''; }
}

function makeInitials(nome) {
  const parts = String(nome || 'P').trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '') || 'P').toUpperCase();
}

export async function renderMesaProfessorView(container, { session, role, campApi, isCurrent, onBanner, dialog }) {
  container.replaceChildren();
  if (!role || !role.professorMestre) {
    container.append(el('section', {}, 'Acesso reservado a contas autorizadas como Professor-Mestre.'));
    return;
  }

  let activeCampId = null;
  let activeSubTab = 'mesa'; // 'mesa' | 'participantes' | 'sessoes' | 'quests' | 'biblioteca_prof'
  let compactView = window.innerWidth < 560;
  let selectedVinculos = new Set();

  async function renderDashboard() {
    activeCampId = null;
    selectedVinculos.clear();
    container.replaceChildren();

    const topSec = el('section', {});
    const head = el('div', { className: 'lib-head' });
    const titleBox = el('div', {});
    titleBox.append(
      el('h2', { style: 'margin-bottom:2px' }, '🧭 Mesa do Professor-Mestre'),
      el('p', { className: 'hint', style: 'margin:0' }, 'Organize campanhas, envie convites seguros, acompanhe as personagens e conduza sessões presenciais ou remotas.')
    );
    const btnCreate = el('button', { type: 'button', className: 'primary' }, '➕ Criar campanha');
    btnCreate.onclick = () => abrirModalCampanha(dialog, {
      campanha: null,
      defaultProfName: role.nomePublico || 'Professor Lucas Bocatto',
      session,
      campApi,
      onSalvo: async (nova) => {
        onBanner(`Campanha "${nova.nome}" criada com sucesso.`, 'ok');
        await renderDashboard();
      }
    });
    head.append(titleBox, btnCreate);
    topSec.append(head);
    container.append(topSec);

    const listWrap = el('div', {}, 'Carregando suas campanhas…');
    container.append(listWrap);

    try {
      const campanhas = await campApi.listarMinhasCampanhasProfessor();
      if (!isCurrent()) return;
      listWrap.replaceChildren();
      if (!campanhas.length) {
        listWrap.append(el('div', { className: 'empty-box' },
          'Nenhuma campanha criada ainda. Clique em "➕ Criar campanha" para iniciar sua primeira aventura e gerar um link de convite.'
        ));
        return;
      }

      const grid = el('div', { className: 'camp-grid' });
      for (const c of campanhas) {
        const card = el('article', { className: 'camp-card' });
        if (c.capaThumb) {
          card.append(el('img', { className: 'camp-cover', src: c.capaThumb, alt: `Capa de ${c.nome}`, loading: 'lazy', decoding: 'async' }));
        }
        const cHead = el('div', { className: 'camp-head' });
        cHead.append(el('h3', {}, c.nome));
        const pills = el('div', { className: 'char-pills' });
        pills.append(
          el('span', { className: 'pill ok' }, ROTULOS_ESTADO_CAMPANHA[c.estado] || c.estado),
          el('span', { className: 'pill' }, `${c.totalParticipantes || 0} participante(s)`),
          el('span', { className: 'pill camp' }, VELOCIDADES_MAP[c.velocidade] || `Vel. ${c.velocidade}`)
        );
        if (c.sessaoAtivaTitulo) pills.append(el('span', { className: 'pill warn' }, `▶ Sessão: ${c.sessaoAtivaTitulo}`));

        const desc = el('p', { className: 'hint', style: 'margin:0' }, c.descricao || 'Sem descrição curta.');

        const actions = el('div', { className: 'char-actions', style: 'margin-top:auto' });
        const mkB = (lbl, cls, fn) => {
          const b = el('button', { type: 'button', className: 'btn-sm ' + cls }, lbl);
          b.onclick = async () => {
            b.disabled = true;
            try { await fn(); }
            catch (e) { onBanner((e && e.message) || 'Erro na operação.', 'err'); }
            finally { b.disabled = false; }
          };
          return b;
        };

        actions.append(
          mkB('🧭 Abrir Mesa', 'primary full', () => renderCampaignMesa(c.campanhaId)),
          mkB('✉️ Convites', '', () => abrirModalConvites(dialog, { campanha: c, campApi, onBanner })),
          mkB('✏️ Editar', 'btn-ghost', () => abrirModalCampanha(dialog, {
            campanha: c, defaultProfName: c.professorNome, session, campApi,
            onSalvo: async () => { onBanner('Campanha atualizada.', 'ok'); await renderDashboard(); }
          })),
          mkB('👥 Participantes', 'btn-ghost', async () => { activeSubTab = 'participantes'; await renderCampaignMesa(c.campanhaId); }),
          mkB(c.estado === 'arquivada' ? '📤 Desarquivar' : '📦 Arquivar', 'btn-ghost', async () => {
            const next = c.estado === 'arquivada' ? 'em_andamento' : 'arquivada';
            await campApi.atualizarCampanha(c.campanhaId, { estado: next });
            onBanner(next === 'arquivada' ? `Campanha "${c.nome}" arquivada.` : `Campanha "${c.nome}" reativada.`, 'ok');
            await renderDashboard();
          }),
          mkB('🏁 Encerrar', 'btn-ghost', async () => {
            if (c.estado === 'encerrada') return;
            if (!confirm(`Encerrar a campanha "${c.nome}"? Toda a memória e os registros das personagens serão preservados.`)) return;
            await campApi.atualizarCampanha(c.campanhaId, { estado: 'encerrada', sessaoAtivaId: '', sessaoAtivaTitulo: '' });
            onBanner(`Campanha "${c.nome}" encerrada com preservação de histórico.`, 'ok');
            await renderDashboard();
          })
        );

        card.append(cHead, desc, pills, actions);
        grid.append(card);
      }
      listWrap.append(grid);
    } catch (e) {
      if (!isCurrent()) return;
      listWrap.replaceChildren(el('div', { className: 'empty-box' }, (e && e.message) || 'Não foi possível carregar as campanhas.'));
    }
  }

  async function renderCampaignMesa(cid) {
    activeCampId = cid;
    container.replaceChildren(el('section', {}, 'Abrindo Mesa Coletiva…'));

    const [campanha, vinculos, participantes, sessoes, quests] = await Promise.all([
      campApi.obterCampanha(cid),
      campApi.listarPersonagensDaCampanha(cid),
      campApi.listarParticipantes(cid),
      campApi.listarSessoes(cid),
      campApi.listarQuestsCampanha(cid)
    ]);
    if (!isCurrent() || activeCampId !== cid) return;
    if (!campanha) { onBanner('Campanha não encontrada.', 'err'); return renderDashboard(); }

    container.replaceChildren();

    // Cabecalho da Mesa
    const banner = el('section', { className: 'mesa-banner' });
    const top = el('div', { className: 'mesa-banner-top' });
    const left = el('div', { className: 'mesa-title-wrap' });
    if (campanha.capaThumb) {
      left.append(el('img', { className: 'mesa-cover-sm', src: campanha.capaThumb, alt: `Capa de ${campanha.nome}` }));
    }
    const tInfo = el('div', {});
    tInfo.append(el('h2', { style: 'margin:0 0 4px' }, campanha.nome));
    const pills = el('div', { className: 'char-pills' });
    pills.append(
      el('span', { className: 'pill ok' }, ROTULOS_ESTADO_CAMPANHA[campanha.estado] || campanha.estado),
      el('span', { className: 'pill' }, `${participantes.length} participante(s)`),
      el('span', { className: 'pill camp' }, VELOCIDADES_MAP[campanha.velocidade] || `Vel. ${campanha.velocidade}`),
      el('span', { className: 'pill' }, `Nível inicial sugerido: ${campanha.nivelInicial}`)
    );
    if (campanha.sessaoAtivaTitulo) {
      pills.append(el('span', { className: 'pill warn' }, `▶ Sessão ativa: ${campanha.sessaoAtivaTitulo}`));
    }
    tInfo.append(pills);
    left.append(tInfo);

    const rightBtns = el('div', { className: 'actions-row', style: 'margin:0' });
    const bBack = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, '‹ Campanhas');
    bBack.onclick = renderDashboard;
    const bConv = el('button', { type: 'button', className: 'btn-sm primary' }, '✉️ Convite');
    bConv.onclick = () => abrirModalConvites(dialog, { campanha, campApi, onBanner });
    const bConf = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, '⚙️ Configurar');
    bConf.onclick = () => abrirModalCampanha(dialog, {
      campanha, defaultProfName: campanha.professorNome, session, campApi,
      onSalvo: async () => { onBanner('Configurações da campanha salvas.', 'ok'); await renderCampaignMesa(cid); }
    });
    const bSes = el('button', { type: 'button', className: 'btn-sm' }, campanha.sessaoAtivaId ? '⏹️ Encerrar sessão' : '▶ Iniciar sessão');
    bSes.onclick = () => {
      if (campanha.sessaoAtivaId) {
        const ativa = sessoes.find(s => s.sessaoId === campanha.sessaoAtivaId);
        abrirModalEditarSessao(dialog, { campanha, sessao: ativa, participantes, campApi, onSalvo: () => renderCampaignMesa(cid) });
      } else {
        abrirModalNovaSessao(dialog, { campanha, participantes, campApi, onSalvo: () => renderCampaignMesa(cid) });
      }
    };
    const bToggleView = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, compactView ? '◫ Visão completa' : '☰ Visão compacta');
    bToggleView.onclick = () => { compactView = !compactView; renderCampaignMesa(cid); };
    const bRef = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, '↻ Atualizar');
    bRef.onclick = () => renderCampaignMesa(cid);
    rightBtns.append(bBack, bConv, bSes, bToggleView, bConf, bRef);

    top.append(left, rightBtns);
    banner.append(top);

    // Sub-abas da Mesa
    const subtabs = el('div', { className: 'mesa-subtabs' });
    for (const [key, lbl] of [
      ['mesa', `🎭 Mesa (${vinculos.filter(v => v.estado !== 'afastada' && v.estado !== 'recusada').length})`],
      ['participantes', `👥 Participantes (${participantes.length})`],
      ['sessoes', `📅 Sessões (${sessoes.length})`],
      ['quests', `🧭 Quests (${quests.length})`],
      ['biblioteca_prof', '📚 Biblioteca do Professor']
    ]) {
      const tb = el('button', { type: 'button', className: 'mesa-subtab', 'aria-pressed': String(activeSubTab === key) }, lbl);
      tb.onclick = () => { activeSubTab = key; renderCampaignMesa(cid); };
      subtabs.append(tb);
    }
    banner.append(subtabs);
    container.append(banner);

    const bodySec = el('div', {});
    container.append(bodySec);

    if (activeSubTab === 'mesa') {
      renderSubTabMesa(bodySec, { campanha, vinculos, compactView, selectedVinculos, campApi, dialog, onBanner, onReload: () => renderCampaignMesa(cid) });
    } else if (activeSubTab === 'participantes') {
      renderSubTabParticipantes(bodySec, { campanha, participantes, campApi, onBanner, onReload: () => renderCampaignMesa(cid) });
    } else if (activeSubTab === 'sessoes') {
      renderSubTabSessoes(bodySec, { campanha, sessoes, participantes, campApi, dialog, onReload: () => renderCampaignMesa(cid) });
    } else if (activeSubTab === 'quests') {
      renderSubTabQuests(bodySec, { campanha, quests, vinculos, campApi, dialog, onBanner, onReload: () => renderCampaignMesa(cid) });
    } else if (activeSubTab === 'biblioteca_prof') {
      await renderSubTabBibliotecaProfessor(bodySec, { campanha, vinculos, participantes, session, campApi, onBanner, onReload: () => renderCampaignMesa(cid) });
    }
  }

  await renderDashboard();
}

function renderSubTabMesa(root, { campanha, vinculos, compactView, selectedVinculos, campApi, dialog, onBanner, onReload }) {
  const ativos = vinculos.filter(v => v.estado !== 'afastada' && v.estado !== 'recusada');
  if (!ativos.length) {
    root.append(el('div', { className: 'empty-box' },
      'Nenhuma personagem vinculada ainda. Clique em "✉️ Convite" para gerar o link do WhatsApp ou vincule personagens na aba "📚 Biblioteca do Professor".'
    ));
    return;
  }

  // Barra de acoes coletivas
  const bulkBar = el('div', { className: 'mesa-bulk-bar' });
  const selCountSpan = el('strong', {}, '');
  const bulkBtns = el('div', { className: 'actions-row', style: 'margin:0' });
  const btnAll = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Selecionar todas');
  const btnClear = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Limpar seleção');

  const getSelectedTargets = () => ativos.filter(v => selectedVinculos.has(v.vinculoId));
  const updateBulkLabel = () => {
    const n = getSelectedTargets().length;
    selCountSpan.textContent = n ? `${n} personagem(ns) selecionada(s) para ação coletiva` : 'Selecione personagens nos cartões para ações coletivas';
  };

  btnAll.onclick = () => { ativos.forEach(v => selectedVinculos.add(v.vinculoId)); onReload(); };
  btnClear.onclick = () => { selectedVinculos.clear(); onReload(); };

  for (const [tipo, lbl] of [
    ['conceder_exp', '✨ +EXP coletiva'],
    ['registrar_bonus', '⭐ +Bônus coletivo'],
    ['aplicar_efeito', '⏱️ Efeito coletivo'],
    ['alterar_vida', '❤️ Vida coletiva'],
    ['alterar_foco', '🖖 Foco coletivo']
  ]) {
    const b = el('button', { type: 'button', className: 'btn-sm primary' }, lbl);
    b.onclick = () => {
      const alvos = getSelectedTargets();
      if (!alvos.length) { onBanner('Marque ao menos uma personagem para aplicar uma ação coletiva.', 'err'); return; }
      abrirModalIntervencao(dialog, {
        tipo, alvos, campanha, api: campApi,
        onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); }
      });
    };
    bulkBtns.append(b);
  }
  bulkBtns.prepend(btnAll, btnClear);
  bulkBar.append(selCountSpan, bulkBtns);
  root.append(bulkBar);
  updateBulkLabel();

  const grid = el('div', { className: 'mesa-cards' + (compactView ? ' compact' : '') });
  for (const v of ativos) {
    const pr = v.projecao || {};
    const isNpc = v.origem === 'biblioteca_professor';
    const card = el('article', {
      className: 'mesa-card' + (selectedVinculos.has(v.vinculoId) ? ' selected' : '') + (isNpc ? ' npc-card' : '')
    });

    const head = el('div', { className: 'mesa-card-head' });
    const chk = el('input', { type: 'checkbox', className: 'mesa-check', 'aria-label': `Selecionar ${pr.nome || 'personagem'}` });
    chk.checked = selectedVinculos.has(v.vinculoId);
    chk.onchange = () => {
      if (chk.checked) selectedVinculos.add(v.vinculoId);
      else selectedVinculos.delete(v.vinculoId);
      card.classList.toggle('selected', chk.checked);
      updateBulkLabel();
    };

    const port = el('div', { className: 'mesa-portrait' });
    if (pr.retratoThumb) {
      port.append(el('img', { src: pr.retratoThumb, alt: `Retrato de ${pr.nome || 'personagem'}`, decoding: 'async', loading: 'lazy' }));
    } else {
      port.textContent = makeInitials(pr.nome);
    }

    const meta = el('div', { className: 'char-meta' });
    meta.append(
      el('h3', { style: 'font-size:19px;margin:0 0 2px' }, pr.nome || 'Personagem'),
      el('div', { className: 'char-sub' },
        [
          isNpc ? (PAPEIS_BIBLIOTECA_PROFESSOR[v.papelNarrativo] || 'Biblioteca do Professor') : `Jogador(a): ${v.nomePublicoJogador || pr.autoriaPublica || 'Participante'}`,
          pr.especie,
          [pr.povo, pr.familia].filter(Boolean).join(' · '),
          pr.papelSocial
        ].filter(Boolean).join(' • ')
      )
    );
    head.append(chk, port, meta);

    // Barras visuais de Vida e Foco
    const vitals = el('div', { className: 'vital-bars' });
    const hpPct = calcularPercentualBarra(pr.hpAtual, pr.hpCheio);
    const focoPct = calcularPercentualBarra(pr.focoAtual, pr.focoCheio);

    const hpRow = el('div', { className: 'vital-row' });
    const hpH = el('div', { className: 'vital-row-head' });
    hpH.append(el('span', {}, '❤️ Vida'), el('span', {}, `${pr.hpAtual ?? 0} / ${pr.hpCheio ?? 10}`));
    const hpTrack = el('div', { className: 'vital-track' });
    hpTrack.append(el('div', { className: 'vital-fill-hp' + ((pr.hpAtual ?? 0) < 0 ? ' neg' : ''), style: `width:${hpPct}%` }));
    hpRow.append(hpH, hpTrack);

    const fcRow = el('div', { className: 'vital-row' });
    const fcH = el('div', { className: 'vital-row-head' });
    fcH.append(el('span', {}, '🖖 Foco'), el('span', {}, `${pr.focoAtual ?? 0} / ${pr.focoCheio ?? 0}`));
    const fcTrack = el('div', { className: 'vital-track' });
    fcTrack.append(el('div', { className: 'vital-fill-foco', style: `width:${focoPct}%` }));
    fcRow.append(fcH, fcTrack);
    vitals.append(hpRow, fcRow);

    // Pilulas de atributos resumidos
    const stats = el('div', { className: 'mesa-stats-row' });
    stats.append(
      el('span', { className: 'pill' }, pr.narrativo ? 'Modo Narrativo' : `Nível ${pr.nivel ?? 0}`),
      el('span', { className: 'pill ok' }, `EXP livre: ${pr.expDisponivel ?? 0}`),
      el('span', { className: 'pill' }, `Bônus: ${pr.bonusQtd ?? 0}`),
      el('span', { className: 'pill' + ((pr.strikesQtd || 0) > 0 ? ' warn' : '') }, `Strikes: ${pr.strikesQtd ?? 0}`)
    );
    if ((pr.expPendente || 0) > 0) stats.append(el('span', { className: 'pill warn' }, `EXP pendente: +${pr.expPendente}`));
    if ((pr.questsPendentes || 0) > 0) stats.append(el('span', { className: 'pill camp' }, `${pr.questsPendentes} quest(s) pendente(s)`));
    if (Array.isArray(pr.efeitosAtivos) && pr.efeitosAtivos.length) {
      stats.append(el('span', { className: 'pill warn' }, `⏱️ ${pr.efeitosAtivos.map(e => e.nome).join(', ')}`));
    }

    const extra = el('div', { className: 'mesa-extra' });
    extra.append(el('div', { className: 'char-date', style: 'margin-bottom:8px' },
      `Atualizado: ${fmtDateBR(v.atualizadoEm || pr.ultimaAtualizacao)}`
    ));

    // Todas as 10 acoes rapidas do cartao
    const acts = el('div', { className: 'mesa-actions' });
    const addAct = (lbl, cls, fn) => {
      const b = el('button', { type: 'button', className: 'btn-sm ' + cls }, lbl);
      b.onclick = fn;
      acts.append(b);
    };
    addAct('🪶 Ficha autorizada', 'btn-ghost', () => abrirLeituraFichaAutorizada(dialog, v));
    addAct('🧭 Percurso', 'btn-ghost', () => abrirLeituraPercurso(dialog, v));
    addAct('📖 Diário autorizado', 'btn-ghost', () => abrirLeituraDiarioAutorizado(dialog, v));
    addAct('✨ Conceder EXP', '', () => abrirModalIntervencao(dialog, { tipo: 'conceder_exp', alvos: [v], campanha, api: campApi, onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); } }));
    addAct('⭐ Bônus', 'btn-ghost', () => abrirModalIntervencao(dialog, { tipo: 'registrar_bonus', alvos: [v], campanha, api: campApi, onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); } }));
    addAct('⚠️ Strike', 'btn-ghost', () => abrirModalIntervencao(dialog, { tipo: 'registrar_strike', alvos: [v], campanha, api: campApi, onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); } }));
    addAct('⏱️ Efeito', 'btn-ghost', () => abrirModalIntervencao(dialog, { tipo: 'aplicar_efeito', alvos: [v], campanha, api: campApi, onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); } }));
    addAct('❤️ Vida', 'btn-ghost', () => abrirModalIntervencao(dialog, { tipo: 'alterar_vida', alvos: [v], campanha, api: campApi, onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); } }));
    addAct('🖖 Foco', 'btn-ghost', () => abrirModalIntervencao(dialog, { tipo: 'alterar_foco', alvos: [v], campanha, api: campApi, onConcluido: async (m) => { onBanner(m, 'ok'); await onReload(); } }));
    addAct('🕘 Intervenções', 'btn-ghost', () => abrirHistoricoIntervencoes(dialog, { campanha, api: campApi, personagemId: v.personagemId, titulo: `Intervenções · ${pr.nome || 'Personagem'}` }));
    extra.append(acts);

    card.append(head, vitals, stats);
    if (compactView) {
      const bExp = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, '▾ Ações da personagem');
      bExp.onclick = () => {
        const opened = card.classList.toggle('expanded');
        bExp.textContent = opened ? '▴ Recolher ações' : '▾ Ações da personagem';
      };
      card.append(bExp);
    }
    card.append(extra);
    grid.append(card);
  }
  root.append(grid);
}

function abrirLeituraFichaAutorizada(dlg, v) {
  const pr = v.projecao || {};
  dlg.replaceChildren();
  dlg.append(
    el('h2', {}, `🪶 ${pr.nome || 'Personagem'} (Visão autorizada)`),
    el('p', { className: 'hint' }, 'Exibe apenas a projeção autorizada para a campanha. Dados civis privados e páginas restritas não são acessados.'),
    el('p', {}, `Espécie: ${pr.especie || '—'} · Povo/Família: ${[pr.povo, pr.familia].filter(Boolean).join(' / ') || '—'} · Papel: ${pr.papelSocial || '—'}`),
    el('p', {}, `Nível: ${pr.narrativo ? 'Modo Narrativo' : (pr.nivel ?? 0)} · Vida: ${pr.hpAtual}/${pr.hpCheio} · 🖖 Foco: ${pr.focoAtual}/${pr.focoCheio} · EXP livre: ${pr.expDisponivel} · Bônus: ${pr.bonusQtd} · Strikes: ${pr.strikesQtd}`)
  );
  if (Array.isArray(pr.efeitosAtivos) && pr.efeitosAtivos.length) {
    dlg.append(el('p', {}, `Efeitos ativos: ${pr.efeitosAtivos.map(e => e.nome).join(', ')}`));
  }
  const f = el('div', { className: 'actions-row', style: 'justify-content:flex-end' });
  const c = el('button', { type: 'button' }, 'Fechar');
  c.onclick = () => dlg.close();
  f.append(c);
  dlg.append(f);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

function abrirLeituraPercurso(dlg, v) {
  const pr = v.projecao || {};
  dlg.replaceChildren();
  dlg.append(el('h2', {}, `🧭 Percurso · ${pr.nome || 'Personagem'}`));
  const list = pr.percursoResumo || [];
  if (!list.length) dlg.append(el('p', { className: 'hint' }, 'Nenhum registro de Percurso autorizado nesta projeção.'));
  for (const q of list) {
    const row = el('div', { className: 'ver-row' });
    row.append(el('div', { className: 'ver-info' }, `${q.nome} (${q.tipo}) · ${q.check > 0 ? `✓ ${q.exp} EXP` : 'Pendente'}`));
    dlg.append(row);
  }
  const f = el('div', { className: 'actions-row', style: 'justify-content:flex-end' });
  const c = el('button', { type: 'button' }, 'Fechar');
  c.onclick = () => dlg.close();
  f.append(c);
  dlg.append(f);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

function abrirLeituraDiarioAutorizado(dlg, v) {
  const pr = v.projecao || {};
  dlg.replaceChildren();
  dlg.append(
    el('h2', {}, `📖 Diário autorizado · ${pr.nome || 'Personagem'}`),
    el('p', { className: 'hint' }, 'Somente páginas marcadas como públicas ou autorizadas ao professor aparecem aqui. Anexos privados e páginas particulares permanecem ocultos.')
  );
  const pages = pr.diarioAutorizado || [];
  if (!pages.length) dlg.append(el('p', { className: 'hint' }, 'Nenhuma página do Diário foi autorizada para leitura nesta campanha.'));
  for (const p of pages) {
    const row = el('div', { className: 'ver-row', style: 'display:block' });
    row.append(
      el('strong', {}, `${p.titulo}${p.data ? ' · ' + p.data : ''}`),
      el('p', { style: 'white-space:pre-wrap;margin:6px 0 0;font-size:14px' }, p.relato)
    );
    dlg.append(row);
  }
  const f = el('div', { className: 'actions-row', style: 'justify-content:flex-end' });
  const c = el('button', { type: 'button' }, 'Fechar');
  c.onclick = () => dlg.close();
  f.append(c);
  dlg.append(f);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

function renderSubTabParticipantes(root, { campanha, participantes, campApi, onBanner, onReload }) {
  const sec = el('section', {});
  sec.append(el('h3', {}, 'Participantes da campanha'));
  if (!participantes.length) {
    sec.append(el('p', { className: 'hint' }, 'Nenhum participante inscrito ainda.'));
    root.append(sec);
    return;
  }
  for (const p of participantes) {
    const row = el('div', { className: 'ver-row' });
    const info = el('div', { className: 'ver-info' });
    info.append(
      el('strong', {}, `${p.nomePublico || 'Participante'} · ${ROTULOS_PARTICIPACAO[p.estado] || p.estado}`),
      el('small', {}, `Papel: ${p.papel === 'mestrinho' ? 'Mestrinho' : 'Aluno-herói'} · ${p.personagensVinculadas || 0} personagem(ns) vinculada(s)`)
    );
    const btns = el('div', { className: 'ver-btns' });
    if (p.estado === 'solicitada') {
      const bAp = el('button', { type: 'button', className: 'btn-sm primary' }, '✓ Aprovar');
      bAp.onclick = async () => { await campApi.atualizarEstadoParticipante(campanha.campanhaId, p.uid, 'ativa'); onBanner('Participante aprovado.', 'ok'); await onReload(); };
      const bRec = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Recusar');
      bRec.onclick = async () => { await campApi.atualizarEstadoParticipante(campanha.campanhaId, p.uid, 'recusada'); onBanner('Inscrição recusada.', 'ok'); await onReload(); };
      btns.append(bAp, bRec);
    } else if (p.estado === 'ativa' || p.estado === 'aprovada') {
      const bRem = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Afastar da campanha');
      bRem.onclick = async () => {
        if (!confirm(`Remover "${p.nomePublico}" da campanha? A ficha pessoal do participante não será excluída.`)) return;
        await campApi.atualizarEstadoParticipante(campanha.campanhaId, p.uid, 'afastada');
        onBanner('Participante afastado sem excluir sua ficha pessoal.', 'ok');
        await onReload();
      };
      btns.append(bRem);
    } else {
      const bReat = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Reativar');
      bReat.onclick = async () => { await campApi.atualizarEstadoParticipante(campanha.campanhaId, p.uid, 'ativa'); onBanner('Participante reativado.', 'ok'); await onReload(); };
      btns.append(bReat);
    }
    row.append(info, btns);
    sec.append(row);
  }
  root.append(sec);
}

function renderSubTabSessoes(root, { campanha, sessoes, participantes, campApi, dialog, onReload }) {
  const sec = el('section', {});
  const top = el('div', { className: 'lib-head' });
  top.append(el('h3', { style: 'margin:0' }, 'Sessões de aventura'));
  const bNew = el('button', { type: 'button', className: 'btn-sm primary' }, '▶ Nova sessão');
  bNew.onclick = () => abrirModalNovaSessao(dialog, { campanha, participantes, campApi, onSalvo: onReload });
  top.append(bNew);
  sec.append(top);

  if (!sessoes.length) {
    sec.append(el('p', { className: 'hint' }, 'Nenhuma sessão registrada ainda.'));
  } else {
    for (const s of sessoes) {
      const row = el('div', { className: 'ver-row' });
      const info = el('div', { className: 'ver-info' });
      info.append(
        el('strong', {}, `${s.titulo} · ${s.estado === 'encerrada' ? 'Encerrada' : '▶ Em andamento'}`),
        el('small', {}, `Data: ${s.dataTexto || ''} · ${(s.presentes || []).length} presente(s) · ${(s.acontecimentos || []).length} acontecimento(s)`)
      );
      const bEd = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, s.estado === 'encerrada' ? 'Consultar' : 'Registrar acontecimentos');
      bEd.onclick = () => abrirModalEditarSessao(dialog, { campanha, sessao: s, participantes, campApi, onSalvo: onReload });
      row.append(info, bEd);
      sec.append(row);
    }
  }
  root.append(sec);
}

function renderSubTabQuests(root, { campanha, quests, vinculos, campApi, dialog, onBanner, onReload }) {
  const sec = el('section', {});
  const top = el('div', { className: 'lib-head' });
  top.append(el('h3', { style: 'margin:0' }, 'Quests e Sidequests da campanha'));
  const bNew = el('button', { type: 'button', className: 'btn-sm primary' }, '➕ Nova Quest');
  bNew.onclick = () => abrirModalQuest(dialog, { campanha, quest: null, vinculos, campApi, onSalvo: async () => { onBanner('Quest salva.', 'ok'); await onReload(); } });
  top.append(bNew);
  sec.append(top);

  if (!quests.length) {
    sec.append(el('p', { className: 'hint' }, 'Crie tarefas individuais ou coletivas vinculadas ao Percurso das personagens.'));
  } else {
    for (const q of quests) {
      const row = el('div', { className: 'ver-row' });
      const info = el('div', { className: 'ver-info' });
      info.append(
        el('strong', {}, `${q.titulo} (${q.subtipo === 'sidequest' ? 'Sidequest' : 'Quest'}) · ${ESTADOS_QUEST[q.estado] || q.estado}`),
        el('small', {}, [q.objetivoAprendizagem, q.expPrevista ? `EXP prevista: ${q.expPrevista}` : '', q.dataEntrega ? `Entrega: ${q.dataEntrega}` : ''].filter(Boolean).join(' · '))
      );
      const bEd = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Editar / Avaliar');
      bEd.onclick = () => abrirModalQuest(dialog, { campanha, quest: q, vinculos, campApi, onSalvo: async () => { onBanner('Quest atualizada.', 'ok'); await onReload(); } });
      row.append(info, bEd);
      sec.append(row);
    }
  }
  root.append(sec);
}

async function renderSubTabBibliotecaProfessor(root, { campanha, vinculos, participantes, session, campApi, onBanner, onReload }) {
  const sec = el('section', {});
  sec.append(
    el('h3', {}, '📚 Biblioteca de Personagens do Professor-Mestre'),
    el('p', { className: 'hint' }, 'Vincule personagens da sua própria conta (aliados, antagonistas, criaturas ou personagens históricas reconstruídas) com controle de visibilidade.')
  );

  const profVinculos = vinculos.filter(v => v.origem === 'biblioteca_professor');
  if (profVinculos.length) {
    for (const v of profVinculos) {
      const row = el('div', { className: 'ver-row' });
      const info = el('div', { className: 'ver-info' });
      info.append(
        el('strong', {}, `${(v.projecao && v.projecao.nome) || 'Personagem'} · ${PAPEIS_BIBLIOTECA_PROFESSOR[v.papelNarrativo] || v.papelNarrativo}`),
        el('small', {}, `Visibilidade: ${VISIBILIDADES_BIBLIOTECA_PROFESSOR[v.visibilidade] || v.visibilidade}`)
      );
      const sel = el('select', { 'aria-label': 'Alterar visibilidade' });
      for (const [k, lbl] of Object.entries(VISIBILIDADES_BIBLIOTECA_PROFESSOR)) {
        const opt = el('option', { value: k }, lbl);
        if (v.visibilidade === k) opt.selected = true;
        sel.append(opt);
      }
      sel.onchange = async () => {
        await campApi.atualizarVisibilidadePersonagemProfessor(campanha.campanhaId, v.vinculoId, sel.value, []);
        onBanner('Visibilidade atualizada.', 'ok');
        await onReload();
      };
      row.append(info, sel);
      sec.append(row);
    }
  }

  const form = el('form', { className: 'mesa-form', style: 'margin-top:14px;padding-top:12px;border-top:1px dashed var(--line)' });
  const resLib = await session.listCharacters();
  const selChar = el('select', { required: 'required' });
  selChar.append(el('option', { value: '' }, 'Escolha uma personagem da sua biblioteca…'));
  for (const ch of (resLib.characters || [])) {
    selChar.append(el('option', { value: ch.personagemId }, `${ch.nome}${ch.especie ? ' · ' + ch.especie : ''}`));
  }
  const selPapel = el('select', {});
  for (const [k, lbl] of Object.entries(PAPEIS_BIBLIOTECA_PROFESSOR)) selPapel.append(el('option', { value: k }, lbl));
  const selVis = el('select', {});
  for (const [k, lbl] of Object.entries(VISIBILIDADES_BIBLIOTECA_PROFESSOR)) selVis.append(el('option', { value: k }, lbl));

  const l1 = el('label', {}, 'Personagem da sua conta'); l1.append(selChar);
  const l2 = el('label', {}, 'Papel narrativo na campanha'); l2.append(selPapel);
  const l3 = el('label', {}, 'Visibilidade inicial'); l3.append(selVis);
  const bAdd = el('button', { type: 'submit', className: 'btn-sm primary' }, '➕ Vincular à campanha');
  form.append(l1, l2, l3, bAdd);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const chosen = (resLib.characters || []).find(c => c.personagemId === selChar.value);
    if (!chosen) return;
    bAdd.disabled = true;
    try {
      await campApi.vincularPersonagemDoProfessor(campanha.campanhaId, {
        personagemId: chosen.personagemId,
        papelNarrativo: selPapel.value,
        visibilidade: selVis.value,
        resumo: chosen,
        fallbackCard: chosen
      });
      onBanner(`"${chosen.nome}" vinculada à campanha.`, 'ok');
      await onReload();
    } catch (e) {
      onBanner((e && e.message) || 'Não foi possível vincular a personagem.', 'err');
    } finally { bAdd.disabled = false; }
  };
  sec.append(form);
  root.append(sec);
}

// ==============================================================================
// Modais auxiliares (Criar/Editar Campanha, Convites + WhatsApp, Sessoes, Quests)
// ==============================================================================
function abrirModalCampanha(dlg, { campanha, defaultProfName, session, campApi, onSalvo }) {
  dlg.replaceChildren();
  dlg.append(el('h2', {}, campanha ? '✏️ Editar campanha' : '➕ Criar campanha'));
  const form = el('form', { className: 'mesa-form' });
  let capaThumb = (campanha && campanha.capaThumb) || '';

  const mkInp = (label, name, attrs = {}, val = '') => {
    const l = el('label', {}, label);
    const inp = el(attrs.tag || 'input', { name, ...attrs });
    if (attrs.tag === 'textarea') inp.textContent = val;
    else if (attrs.type === 'checkbox') inp.checked = Boolean(val);
    else inp.value = val;
    l.append(inp);
    return { l, inp };
  };

  const fNome = mkInp('Nome da campanha *', 'nome', { required: 'required', maxlength: '120', placeholder: 'Ex.: O Reino Entre Rios' }, campanha ? campanha.nome : '');
  const fProf = mkInp('Nome público do Professor-Mestre *', 'professorNome', { required: 'required', maxlength: '80' }, (campanha && campanha.professorNome) || defaultProfName);
  const fDesc = mkInp('Breve descrição', 'descricao', { tag: 'textarea', rows: '2', maxlength: '600', placeholder: 'Resumo exibido na página de convite.' }, campanha ? campanha.descricao : '');
  const fCtx = mkInp('Contexto narrativo', 'contextoNarrativo', { tag: 'textarea', rows: '3', maxlength: '2500' }, campanha ? campanha.contextoNarrativo : '');
  const fRegras = mkInp('Regras específicas da campanha', 'regrasEspecificas', { tag: 'textarea', rows: '2', maxlength: '2000' }, campanha ? campanha.regrasEspecificas : '');

  const rowDatas = el('div', { className: 'mesa-form-row2' });
  const fIni = mkInp('Data de início', 'dataInicio', { type: 'date' }, (campanha && campanha.dataInicio) || new Date().toISOString().slice(0, 10));
  const fFim = mkInp('Encerramento (opcional)', 'dataEncerramento', { type: 'date' }, (campanha && campanha.dataEncerramento) || '');
  rowDatas.append(fIni.l, fFim.l);

  const rowMec = el('div', { className: 'mesa-form-row2' });
  const lVel = el('label', {}, 'Velocidade da aventura');
  const selVel = el('select', { name: 'velocidade' });
  for (const [k, lbl] of Object.entries(VELOCIDADES_MAP)) {
    const o = el('option', { value: k }, lbl);
    if (Number(campanha ? campanha.velocidade : 3) === Number(k)) o.selected = true;
    selVel.append(o);
  }
  lVel.append(selVel);
  const fNiv = mkInp('Nível inicial sugerido', 'nivelInicial', { type: 'number', min: '0', max: '20' }, String(campanha ? campanha.nivelInicial : 0));
  rowMec.append(lVel, fNiv.l);

  const rowLim = el('div', { className: 'mesa-form-row2' });
  const fLim = mkInp('Limite de participantes (0 = sem limite)', 'limiteParticipantes', { type: 'number', min: '0', max: '200' }, String(campanha ? campanha.limiteParticipantes : 0));
  const fMaxP = mkInp('Personagens por participante (1–5)', 'maxPersonagensPorParticipante', { type: 'number', min: '1', max: '5' }, String(campanha ? campanha.maxPersonagensPorParticipante : 1));
  rowLim.append(fLim.l, fMaxP.l);

  const lEst = el('label', {}, 'Estado da campanha');
  const selEst = el('select', { name: 'estado' });
  for (const k of ESTADOS_CAMPANHA) {
    const o = el('option', { value: k }, ROTULOS_ESTADO_CAMPANHA[k]);
    if ((campanha ? campanha.estado : 'aberta_inscricoes') === k) o.selected = true;
    selEst.append(o);
  }
  lEst.append(selEst);

  // Capa opcional comprimida
  const capaRow = el('div', { className: 'actions-row' });
  const capaIn = el('input', { type: 'file', accept: 'image/*', hidden: 'hidden' });
  const btnCapa = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, '🖼️ Imagem de capa (opcional)');
  const capaStatus = el('small', { className: 'hint' }, capaThumb ? 'Capa pronta ✓' : 'Sem capa');
  btnCapa.onclick = () => capaIn.click();
  capaIn.onchange = async () => {
    const file = capaIn.files[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      capaThumb = await session.buildTinyThumbnail(String(reader.result || ''));
      capaStatus.textContent = capaThumb ? 'Capa otimizada ✓' : 'Imagem muito grande; tente outra menor.';
    };
    reader.readAsDataURL(file);
  };
  capaRow.append(btnCapa, capaIn, capaStatus);

  const mkChk = (lbl, checked) => {
    const l = el('label', { className: 'device-toggle' });
    const c = el('input', { type: 'checkbox' });
    c.checked = Boolean(checked);
    l.append(c, el('span', {}, lbl));
    return { l, c };
  };
  const cNovas = mkChk('Permitir criação de novas personagens', campanha ? campanha.permiteNovas : true);
  const cExist = mkChk('Permitir vincular personagens existentes', campanha ? campanha.permiteExistentes : true);
  const cAprov = mkChk('Exigir aprovação do Professor-Mestre para entrar', campanha ? campanha.requerAprovacao : false);

  const errBox = el('p', { className: 'mesa-err', role: 'alert' });
  const acts = el('div', { className: 'actions-row', style: 'justify-content:flex-end;margin-top:8px' });
  const bCanc = el('button', { type: 'button', className: 'btn-ghost' }, 'Cancelar');
  bCanc.onclick = () => dlg.close();
  const bSave = el('button', { type: 'submit', className: 'primary' }, campanha ? 'Salvar campanha' : 'Criar campanha');
  acts.append(bCanc, bSave);

  form.append(fNome.l, fProf.l, capaRow, fDesc.l, fCtx.l, rowDatas, rowMec, fRegras.l, rowLim, lEst, cNovas.l, cExist.l, cAprov.l, errBox, acts);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    errBox.textContent = '';
    bSave.disabled = true;
    try {
      const dados = {
        nome: fNome.inp.value,
        professorNome: fProf.inp.value,
        capaThumb,
        descricao: fDesc.inp.value,
        contextoNarrativo: fCtx.inp.value,
        regrasEspecificas: fRegras.inp.value,
        dataInicio: fIni.inp.value,
        dataEncerramento: fFim.inp.value,
        velocidade: Number(selVel.value),
        nivelInicial: Number(fNiv.inp.value),
        limiteParticipantes: Number(fLim.inp.value),
        maxPersonagensPorParticipante: Number(fMaxP.inp.value),
        estado: selEst.value,
        permiteNovas: cNovas.c.checked,
        permiteExistentes: cExist.c.checked,
        requerAprovacao: cAprov.c.checked
      };
      const saved = campanha
        ? await campApi.atualizarCampanha(campanha.campanhaId, dados)
        : await campApi.criarCampanha(dados);
      dlg.close();
      await onSalvo(saved);
    } catch (e) {
      errBox.textContent = (e && e.message) || 'Não foi possível salvar a campanha.';
    } finally { bSave.disabled = false; }
  };

  dlg.append(form);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

async function abrirModalConvites(dlg, { campanha, campApi, onBanner }) {
  dlg.replaceChildren();
  dlg.append(
    el('h2', {}, `✉️ Convites · ${campanha.nome}`),
    el('p', { className: 'hint' }, 'Os links usam token aleatório de alta entropia no fragmento (#TOKEN), sem expor dados pessoais na URL.')
  );

  const form = el('form', { className: 'mesa-form' });
  const row = el('div', { className: 'mesa-form-row2' });
  const lDias = el('label', {}, 'Validade em dias (0 = sem expiração)');
  const iDias = el('input', { type: 'number', min: '0', max: '365', value: '14' }); lDias.append(iDias);
  const lUsos = el('label', {}, 'Limite de usos (0 = sem limite)');
  const iUsos = el('input', { type: 'number', min: '0', max: '500', value: '0' }); lUsos.append(iUsos);
  row.append(lDias, lUsos);
  const bGen = el('button', { type: 'submit', className: 'primary' }, '🔗 Gerar novo link de convite');
  form.append(row, bGen);

  const listWrap = el('div', {}, 'Carregando convites…');
  const footer = el('div', { className: 'actions-row', style: 'justify-content:flex-end;margin-top:12px' });
  const bClose = el('button', { type: 'button' }, 'Fechar');
  bClose.onclick = () => dlg.close();
  footer.append(bClose);
  dlg.append(form, listWrap, footer);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');

  async function refreshConvites() {
    try {
      const lista = await campApi.listarConvitesCampanha(campanha.campanhaId);
      listWrap.replaceChildren();
      if (!lista.length) { listWrap.append(el('p', { className: 'hint' }, 'Nenhum convite gerado ainda.')); return; }
      for (const inv of lista) {
        const box = el('div', { className: 'invite-box' });
        const url = new URL(`convite.html#${inv.token}`, location.href).href;
        const expirado = inv.expiraEm && inv.expiraEm.getTime() <= Date.now();
        const statusTxt = !inv.ativo ? 'Revogado' : (expirado ? 'Expirado' : 'Ativo');
        box.append(el('strong', {}, `${statusTxt} · Usos: ${inv.usosAtuais || 0}${inv.usosMaximos ? '/' + inv.usosMaximos : ''}${inv.expiraEm ? ' · Expira: ' + fmtDateBR(inv.expiraEm) : ''}`));
        const inp = el('input', { className: 'invite-url', readonly: 'readonly', value: url });
        const acts = el('div', { className: 'actions-row', style: 'margin:6px 0 0' });
        const bCopy = el('button', { type: 'button', className: 'btn-sm' }, '📋 Copiar link');
        bCopy.onclick = async () => { inp.select(); await navigator.clipboard.writeText(url); onBanner('Link de convite copiado.', 'ok'); };
        const waText = encodeURIComponent(`Você foi convidado(a) para a campanha "${campanha.nome}" em Redondeta! Entre pelo link: ${url}`);
        const bWa = el('a', { className: 'btn btn-sm primary', href: `https://wa.me/?text=${waText}`, target: '_blank', rel: 'noopener noreferrer' }, '💬 WhatsApp');
        acts.append(bCopy, bWa);
        if (inv.ativo) {
          const bRev = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Revogar');
          bRev.onclick = async () => {
            if (!confirm('Revogar este convite? Ele deixará de aceitar novas entradas.')) return;
            await campApi.revogarConvite(inv.token);
            await refreshConvites();
          };
          acts.append(bRev);
        }
        box.append(inp, acts);
        listWrap.append(box);
      }
    } catch (e) { listWrap.textContent = (e && e.message) || 'Erro ao carregar convites.'; }
  }

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    bGen.disabled = true;
    try {
      await campApi.gerarConvite(campanha, { diasValidade: Number(iDias.value), usosMaximos: Number(iUsos.value) });
      await refreshConvites();
    } catch (e) { onBanner((e && e.message) || 'Não foi possível gerar convite.', 'err'); }
    finally { bGen.disabled = false; }
  };
  await refreshConvites();
}

function abrirModalNovaSessao(dlg, { campanha, participantes, campApi, onSalvo }) {
  dlg.replaceChildren();
  dlg.append(el('h2', {}, '▶ Iniciar sessão de aventura'));
  const form = el('form', { className: 'mesa-form' });
  const lTit = el('label', {}, 'Título da sessão *');
  const iTit = el('input', { required: 'required', maxlength: '120', placeholder: 'Ex.: Sessão 01 — O desaparecimento das Orbes' }); lTit.append(iTit);
  const lData = el('label', {}, 'Data');
  const iData = el('input', { value: new Date().toLocaleDateString('pt-BR'), maxlength: '30' }); lData.append(iData);
  const lObs = el('label', {}, 'Observações pedagógicas reservadas (somente Professor-Mestre)');
  const iObs = el('textarea', { rows: '3', maxlength: '2000' }); lObs.append(iObs);
  const acts = el('div', { className: 'actions-row', style: 'justify-content:flex-end' });
  const bC = el('button', { type: 'button', className: 'btn-ghost' }, 'Cancelar'); bC.onclick = () => dlg.close();
  const bOk = el('button', { type: 'submit', className: 'primary' }, 'Iniciar sessão');
  acts.append(bC, bOk);
  form.append(lTit, lData, lObs, acts);
  form.onsubmit = async (ev) => {
    ev.preventDefault(); bOk.disabled = true;
    try {
      await campApi.iniciarSessao(campanha.campanhaId, {
        titulo: iTit.value, dataTexto: iData.value, observacoes: iObs.value,
        presentes: participantes.filter(p => p.estado === 'ativa' || p.estado === 'aprovada').map(p => p.nomePublico)
      });
      dlg.close(); await onSalvo();
    } finally { bOk.disabled = false; }
  };
  dlg.append(form);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

function abrirModalEditarSessao(dlg, { campanha, sessao, campApi, onSalvo }) {
  if (!sessao) return;
  dlg.replaceChildren();
  dlg.append(el('h2', {}, `📅 ${sessao.titulo}`));
  const form = el('form', { className: 'mesa-form' });
  const acontecimentos = [...(sessao.acontecimentos || [])];

  const lNovo = el('label', {}, 'Registrar novo acontecimento');
  const iNovo = el('input', { maxlength: '240', placeholder: 'Ex.: Grupo atravessou a ponte das raízes.' }); lNovo.append(iNovo);
  const lObs = el('label', {}, 'Observações pedagógicas reservadas (somente Professor-Mestre)');
  const iObs = el('textarea', { rows: '3', maxlength: '2000' }); iObs.value = ''; lObs.append(iObs);
  if (typeof campApi.obterNotaSessaoProfessor === 'function') campApi.obterNotaSessaoProfessor(campanha.campanhaId, sessao.sessaoId).then(t => { if (t) iObs.value = t; }).catch(() => {});

  const histBox = el('div', {});
  for (const a of acontecimentos) histBox.append(el('p', { className: 'hint', style: 'margin:4px 0' }, `• ${a}`));

  const acts = el('div', { className: 'actions-row', style: 'justify-content:space-between' });
  const bClose = el('button', { type: 'button', className: 'btn-ghost' }, 'Fechar'); bClose.onclick = () => dlg.close();
  const right = el('div', { className: 'actions-row', style: 'margin:0' });
  const bSave = el('button', { type: 'submit', className: 'primary' }, 'Salvar notas');
  const bEnd = el('button', { type: 'button', className: 'btn-warn' }, '⏹️ Encerrar sessão');
  bEnd.onclick = async () => {
    if (iNovo.value.trim()) acontecimentos.push(iNovo.value.trim());
    await campApi.atualizarSessao(campanha.campanhaId, sessao.sessaoId, { acontecimentos, observacoes: iObs.value, estado: 'encerrada' });
    dlg.close(); await onSalvo();
  };
  if (sessao.estado !== 'encerrada') right.append(bSave, bEnd);
  acts.append(bClose, right);

  form.append(histBox, lNovo, lObs, acts);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    if (iNovo.value.trim()) acontecimentos.push(iNovo.value.trim());
    await campApi.atualizarSessao(campanha.campanhaId, sessao.sessaoId, { acontecimentos, observacoes: iObs.value, estado: sessao.estado });
    dlg.close(); await onSalvo();
  };
  dlg.append(form);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}

function abrirModalQuest(dlg, { campanha, quest, vinculos, campApi, onSalvo }) {
  dlg.replaceChildren();
  dlg.append(el('h2', {}, quest ? '✏️ Editar Quest' : '🧭 Nova Quest da campanha'));
  const form = el('form', { className: 'mesa-form' });
  const lT = el('label', {}, 'Título *'); const iT = el('input', { required: 'required', maxlength: '120', value: (quest && quest.titulo) || '' }); lT.append(iT);
  const lD = el('label', {}, 'Descrição'); const iD = el('textarea', { rows: '3', maxlength: '1200' }); iD.value = (quest && quest.descricao) || ''; lD.append(iD);
  const lObj = el('label', {}, 'Objetivo de aprendizagem'); const iObj = el('input', { maxlength: '400', value: (quest && quest.objetivoAprendizagem) || '' }); lObj.append(iObj);
  const row = el('div', { className: 'mesa-form-row2' });
  const lExp = el('label', {}, 'EXP prevista'); const iExp = el('input', { type: 'number', min: '0', max: '500', value: String((quest && quest.expPrevista) || 5) }); lExp.append(iExp);
  const lEst = el('label', {}, 'Estado'); const sEst = el('select', {});
  for (const [k, lbl] of Object.entries(ESTADOS_QUEST)) { const o = el('option', { value: k }, lbl); if (((quest && quest.estado) || 'disponivel') === k) o.selected = true; sEst.append(o); }
  lEst.append(sEst); row.append(lExp, lEst);
  const lDev = el('label', {}, 'Notas pedagógicas reservadas (somente Professor-Mestre)'); const iDev = el('textarea', { rows: '2', maxlength: '1200' }); iDev.value = ''; lDev.append(iDev);
  if (quest && typeof campApi.obterNotaQuestProfessor === 'function') campApi.obterNotaQuestProfessor(campanha.campanhaId, quest.questId).then(t => { if (t) iDev.value = t; }).catch(() => {});

  const cDist = el('label', { className: 'device-toggle' });
  const iDist = el('input', { type: 'checkbox' });
  iDist.checked = !quest;
  cDist.append(iDist, el('span', {}, 'Enviar esta Quest para o Percurso das personagens ativas na campanha'));

  const acts = el('div', { className: 'actions-row', style: 'justify-content:flex-end' });
  const bC = el('button', { type: 'button', className: 'btn-ghost' }, 'Cancelar'); bC.onclick = () => dlg.close();
  const bOk = el('button', { type: 'submit', className: 'primary' }, 'Salvar Quest');
  acts.append(bC, bOk);
  form.append(lT, lD, lObj, row, lDev, cDist, acts);
  form.onsubmit = async (ev) => {
    ev.preventDefault(); bOk.disabled = true;
    try {
      const saved = await campApi.salvarQuestCampanha(campanha.campanhaId, {
        titulo: iT.value, descricao: iD.value, objetivoAprendizagem: iObj.value,
        expPrevista: Number(iExp.value), estado: sEst.value, devolutivaProfessor: iDev.value
      }, quest ? quest.questId : null);
      if (iDist.checked) {
        const alvos = vinculos.filter(v => v.origem === 'aluno_heroi' && (v.estado === 'ativa' || v.estado === 'aprovada'));
        if (alvos.length) {
          await campApi.registrarIntervencoes(campanha.campanhaId, alvos, {
            tipo: 'registrar_quest', valor: 0, motivo: saved.titulo,
            titulo: saved.titulo, descricao: saved.descricao, questId: saved.questId, subtipo: 'quest'
          }, campanha.sessaoAtivaId || '', campanha.professorNome);
        }
      }
      dlg.close(); await onSalvo();
    } finally { bOk.disabled = false; }
  };
  dlg.append(form);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}
