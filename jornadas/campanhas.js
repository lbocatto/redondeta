// Redondeta v0.4.0 — Ambiente "Minhas Campanhas" (visao do aluno-heroi).
import {
  ROTULOS_ESTADO_CAMPANHA,
  ROTULOS_PARTICIPACAO,
  VELOCIDADES_MAP,
  ESTADOS_QUEST
} from './projecao-campanha.js?v=040r2';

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

export async function renderMinhasCampanhasView(container, { session, campApi, isCurrent, onOpenCharacter, onBanner, dialog }) {
  container.replaceChildren();
  const header = el('section', {});
  header.append(
    el('h2', {}, '🗺️ Minhas Campanhas'),
    el('p', { className: 'hint' },
      'Acompanhe as aventuras em que você participa. Suas personagens continuam sendo suas: sair de uma campanha nunca exclui sua ficha pessoal.'
    )
  );
  const actionsRow = el('div', { className: 'actions-row' });
  const btnRefresh = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, '↻ Atualizar campanhas');
  actionsRow.append(btnRefresh);
  header.append(actionsRow);
  container.append(header);

  const pendBox = el('div', {});
  const listWrap = el('div', {}, 'Carregando suas campanhas…');
  container.append(pendBox, listWrap);

  async function loadAll() {
    btnRefresh.disabled = true;
    try {
      const [campanhas, pendentes] = await Promise.all([
        campApi.listarMinhasCampanhasAluno(),
        campApi.listarIntervencoesPendentesDoTitular(null)
      ]);
      if (!isCurrent()) return;

      pendBox.replaceChildren();
      if (pendentes.length) {
        const box = el('section', { className: 'pending-box' });
        box.append(
          el('h3', { style: 'margin:0 0 4px' }, `✨ Intervenções pendentes do Professor-Mestre (${pendentes.length})`),
          el('p', { className: 'hint', style: 'margin:0 0 8px' },
            'Abra a personagem correspondente para incorporar com segurança (e sem duplicidade) as recompensas e registros da campanha.'
          )
        );
        for (const ev of pendentes) {
          const item = el('div', { className: 'pending-item' });
          const info = el('div', {});
          info.append(
            el('strong', {}, `${ev.nomeCampanha || 'Campanha'} · ${ev.tipo}${ev.valor ? ` (${ev.valor > 0 ? '+' : ''}${ev.valor})` : ''}`),
            el('small', { style: 'display:block;color:var(--ink-soft)' }, `${ev.motivo} — por ${ev.autorNome || 'Professor-Mestre'}`)
          );
          const btnOpen = el('button', { type: 'button', className: 'btn-sm primary' }, '🪶 Abrir ficha e incorporar');
          btnOpen.onclick = async () => {
            btnOpen.disabled = true;
            try { await onOpenCharacter(ev.personagemId); }
            catch (e) { onBanner((e && e.message) || 'Não foi possível abrir esta personagem.', 'err'); }
            finally { btnOpen.disabled = false; }
          };
          item.append(info, btnOpen);
          box.append(item);
        }
        pendBox.append(box);
      }

      listWrap.replaceChildren();
      if (!campanhas.length) {
        listWrap.append(el('div', { className: 'empty-box' },
          'Você ainda não participa de nenhuma campanha. Quando receber um link de convite do Professor-Mestre, basta abri-lo para vincular uma personagem.'
        ));
        return;
      }

      const grid = el('div', { className: 'camp-grid' });
      for (const c of campanhas) {
        const card = el('article', { className: 'camp-card' });
        if (c.capaThumb) {
          card.append(el('img', { className: 'camp-cover', src: c.capaThumb, alt: `Capa da campanha ${c.nome}`, loading: 'lazy', decoding: 'async' }));
        }
        const head = el('div', { className: 'camp-head' });
        head.append(el('h3', {}, c.nome));
        const pills = el('div', { className: 'char-pills' });
        pills.append(
          el('span', { className: 'pill ok' }, ROTULOS_PARTICIPACAO[c.estadoParticipacao] || c.estadoParticipacao || 'Ativa'),
          el('span', { className: 'pill' }, ROTULOS_ESTADO_CAMPANHA[c.estadoCampanha] || c.estadoCampanha || 'Em andamento'),
          el('span', { className: 'pill camp' }, VELOCIDADES_MAP[c.velocidade] || `Vel. ${c.velocidade}`)
        );
        const sub = el('p', { className: 'hint', style: 'margin:0' }, `Professor-Mestre: ${c.professorNome || 'Professor-Mestre'}`);

        const btns = el('div', { className: 'actions-row', style: 'margin-top:auto' });

        const btnDet = el('button', { type: 'button', className: 'btn-sm primary' }, '🧭 Ver vínculos e Quests');
        btnDet.onclick = async () => {
          btnDet.disabled = true;
          try { await abrirDetalhesCampanhaAluno(dialog, { campanha: c, campApi, onOpenCharacter, onBanner }); }
          catch (e) { onBanner((e && e.message) || 'Não foi possível carregar detalhes desta campanha.', 'err'); }
          finally { btnDet.disabled = false; }
        };
        btns.append(btnDet);

        if (c.estadoParticipacao !== 'afastada' && c.estadoParticipacao !== 'recusada') {
          const btnSair = el('button', { type: 'button', className: 'btn-sm btn-ghost' }, 'Sair da campanha');
          btnSair.onclick = async () => {
            if (!confirm(`Deixar a campanha "${c.nome}"? Sua personagem pessoal continuará intacta em Minhas Personagens.`)) return;
            btnSair.disabled = true;
            try {
              await campApi.sairDaCampanha(c.campanhaId);
              onBanner(`Você saiu da campanha "${c.nome}". Sua personagem foi preservada.`, 'ok');
              await loadAll();
            } catch (e) {
              onBanner((e && e.message) || 'Não foi possível sair da campanha.', 'err');
            } finally { btnSair.disabled = false; }
          };
          btns.append(btnSair);
        }

        card.append(head, sub, pills, btns);
        grid.append(card);
      }
      listWrap.append(grid);
    } catch (e) {
      if (!isCurrent()) return;
      listWrap.replaceChildren(el('div', { className: 'empty-box' }, (e && e.message) || 'Não foi possível consultar suas campanhas.'));
    } finally {
      btnRefresh.disabled = false;
    }
  }

  btnRefresh.onclick = loadAll;
  await loadAll();
}

async function abrirDetalhesCampanhaAluno(dlg, { campanha, campApi, onOpenCharacter, onBanner }) {
  dlg.replaceChildren();
  dlg.append(el('h2', {}, `🗺️ ${campanha.nome}`));
  const body = el('div', {}, 'Carregando detalhes…');
  const footer = el('div', { className: 'actions-row', style: 'justify-content:flex-end;margin-top:12px' });
  const closeB = el('button', { type: 'button' }, 'Fechar');
  closeB.onclick = () => dlg.close();
  footer.append(closeB);
  dlg.append(body, footer);
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');

  const [vinculos, quests] = await Promise.all([
    campApi.listarMeusVinculosNaCampanha(campanha.campanhaId),
    campApi.listarQuestsCampanha(campanha.campanhaId).catch(() => [])
  ]);
  body.replaceChildren();

  body.append(el('h3', { style: 'font-size:18px;margin:8px 0' }, 'Minhas personagens vinculadas'));
  if (!vinculos.length) {
    body.append(el('p', { className: 'hint' }, 'Nenhuma personagem vinculada ainda.'));
  } else {
    for (const v of vinculos) {
      const row = el('div', { className: 'ver-row' });
      const info = el('div', { className: 'ver-info' });
      const pr = v.projecao || {};
      info.append(
        el('strong', {}, `${pr.nome || 'Personagem'} · ${ROTULOS_PARTICIPACAO[v.estado] || v.estado}`),
        el('small', {}, `Vida ${pr.hpAtual ?? '?'}/${pr.hpCheio ?? '?'} · 🖖 Foco ${pr.focoAtual ?? '?'}/${pr.focoCheio ?? '?'} · EXP livre ${pr.expDisponivel ?? 0}`)
      );
      const b = el('button', { type: 'button', className: 'btn-sm primary' }, '🪶 Abrir ficha');
      b.onclick = async () => {
        dlg.close();
        try { await onOpenCharacter(v.personagemId); }
        catch (e) { onBanner((e && e.message) || 'Não foi possível abrir a ficha.', 'err'); }
      };
      row.append(info, b);
      body.append(row);
    }
  }

  body.append(el('h3', { style: 'font-size:18px;margin:14px 0 6px' }, 'Quests e Sidequests da campanha'));
  if (!quests.length) {
    body.append(el('p', { className: 'hint' }, 'Nenhuma Quest publicada nesta campanha até o momento.'));
  } else {
    for (const q of quests) {
      const row = el('div', { className: 'ver-row' });
      const info = el('div', { className: 'ver-info' });
      info.append(
        el('strong', {}, `${q.titulo} (${q.subtipo === 'sidequest' ? 'Sidequest' : 'Quest'}) · ${ESTADOS_QUEST[q.estado] || q.estado}`),
        el('small', {}, [q.descricao, q.expPrevista ? `EXP prevista: ${q.expPrevista}` : '', q.dataEntrega ? `Entrega: ${q.dataEntrega}` : ''].filter(Boolean).join(' · '))
      );
      row.append(info);
      body.append(row);
    }
  }
}
