// Redondeta v0.4.0 — Interface de intervencoes pedagogicas e narrativas do Professor-Mestre.
// Toda renderizacao usa textContent / createElement (protecao contra HTML malicioso em textos).

import { validarDadosIntervencao } from './projecao-campanha.js?v=040r2';

const META_TIPO = {
  conceder_exp: { titulo: '✨ Conceder EXP', labelVal: 'Quantidade de EXP disponível (1 a 500)', padrao: 2, min: 1, max: 500, placeholder: 'Ex.: Investigação coletiva sobre a fauna da Mata Atlântica' },
  registrar_bonus: { titulo: '⭐ Registrar Bônus (+1 oficial)', labelVal: 'Quantidade de registros de Bônus (1 a 10)', padrao: 1, min: 1, max: 10, placeholder: 'Ex.: Colaboração exemplar na resolução do enigma' },
  registrar_strike: { titulo: '⚠️ Registrar Strike', labelVal: null, padrao: 1, placeholder: 'Ex.: Quebra de combinado da mesa' },
  aplicar_efeito: { titulo: '⏱️ Aplicar Efeito Temporário', labelVal: null, padrao: 0, placeholder: 'Ex.: Inspiração das Águas ou Fadiga de Viagem' },
  alterar_vida: { titulo: '❤️ Alterar Vida', labelVal: 'Variação de Vida (use negativo para dano, ex.: -2 ou +3)', padrao: -1, min: -500, max: 500, placeholder: 'Ex.: Travessia da ponte em tempestade' },
  alterar_foco: { titulo: '🖖 Alterar Foco', labelVal: 'Variação de Foco (ex.: -1 ou +2)', padrao: -1, min: -500, max: 500, placeholder: 'Ex.: Uso de Conhecimento Encantado na investigação' }
};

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

export function abrirModalIntervencao(dlg, { tipo, alvos, campanha, api, onConcluido }) {
  const meta = META_TIPO[tipo] || META_TIPO.conceder_exp;
  dlg.replaceChildren();

  dlg.append(el('h2', {}, meta.titulo));
  const nomes = alvos.map(a => (a.projecao && a.projecao.nome) || 'Personagem').join(', ');
  dlg.append(el('p', { className: 'hint' },
    `Destinatário(s) (${alvos.length}): ${nomes}. A intervenção fica registrada na caixa de pendências e será incorporada de forma idempotente quando o titular abrir a ficha.`
  ));

  const form = el('form', { className: 'mesa-form' });

  let inputVal = null;
  if (meta.labelVal) {
    const lbl = el('label', {}, meta.labelVal);
    inputVal = el('input', { type: 'number', required: 'required', value: String(meta.padrao), min: String(meta.min), max: String(meta.max) });
    lbl.append(inputVal);
    form.append(lbl);
  }

  let modInputs = null;
  if (tipo === 'aplicar_efeito') {
    const modBox = el('div', { className: 'mesa-mod-grid' });
    modInputs = {};
    for (const a of ['CON', 'FOR', 'DES', 'INT', 'COM']) {
      const l = el('label', {}, a);
      const inp = el('input', { type: 'number', step: '0.5', value: '0' });
      modInputs[a] = inp;
      l.append(inp);
      modBox.append(l);
    }
    form.append(el('p', { className: 'hint', style: 'margin:4px 0' }, 'Modificadores temporários opcionais:'), modBox);
  }

  const lblMotivo = el('label', {}, 'Justificativa pedagógica ou narrativa *');
  const inputMotivo = el('textarea', { required: 'required', maxlength: '240', rows: '3', placeholder: meta.placeholder });
  lblMotivo.append(inputMotivo);
  form.append(lblMotivo);

  const errBox = el('p', { className: 'mesa-err', role: 'alert' });
  form.append(errBox);

  const actions = el('div', { className: 'actions-row', style: 'justify-content:flex-end;margin-top:12px' });
  const btnCancel = el('button', { type: 'button', className: 'btn-ghost' }, 'Cancelar');
  btnCancel.onclick = () => dlg.close();
  const btnSubmit = el('button', { type: 'submit', className: 'primary' }, alvos.length > 1 ? `Registrar para ${alvos.length} personagens` : 'Registrar intervenção');
  actions.append(btnCancel, btnSubmit);
  form.append(actions);

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    errBox.textContent = '';
    const dados = {
      tipo,
      valor: inputVal ? Number(inputVal.value) : meta.padrao,
      motivo: inputMotivo.value.trim(),
      modificadores: modInputs
        ? Object.fromEntries(Object.entries(modInputs).map(([k, i]) => [k, Number(i.value) || 0]))
        : null
    };
    const erro = validarDadosIntervencao(dados);
    if (erro) { errBox.textContent = erro; return; }

    btnSubmit.disabled = true;
    try {
      await api.registrarIntervencoes(
        campanha.campanhaId,
        alvos,
        dados,
        campanha.sessaoAtivaId || '',
        campanha.professorNome || 'Professor-Mestre'
      );
      dlg.close();
      if (typeof onConcluido === 'function') {
        await onConcluido(`Intervenção registrada (${alvos.length} pendente(s) de incorporação pelo titular).`);
      }
    } catch (e) {
      errBox.textContent = (e && e.message) || 'Não foi possível registrar a intervenção.';
    } finally {
      btnSubmit.disabled = false;
    }
  };

  dlg.append(form);
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');
}

export async function abrirHistoricoIntervencoes(dlg, { campanha, api, personagemId = null, titulo = 'Histórico de intervenções' }) {
  dlg.replaceChildren();
  dlg.append(el('h2', {}, titulo));
  const listWrap = el('div', {}, 'Carregando registros…');
  const footer = el('div', { className: 'actions-row', style: 'justify-content:flex-end;margin-top:12px' });
  const closeB = el('button', { type: 'button' }, 'Fechar');
  closeB.onclick = () => dlg.close();
  footer.append(closeB);
  dlg.append(listWrap, footer);
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else dlg.setAttribute('open', '');

  try {
    const lista = await api.listarIntervencoesCampanha(campanha.campanhaId, personagemId);
    listWrap.replaceChildren();
    if (!lista.length) {
      listWrap.append(el('p', { className: 'hint' }, 'Nenhuma intervenção registrada até o momento.'));
      return;
    }
    for (const item of lista) {
      const row = el('div', { className: 'ver-row' });
      const info = el('div', { className: 'ver-info' });
      const estadoLabel = item.estado === 'aplicada' ? '✓ Incorporada na ficha' : (item.estado === 'cancelada' ? 'Cancelada' : '⏳ Pendente na ficha do titular');
      info.append(
        el('strong', {}, `${item.tipo}${item.valor ? ` (${item.valor > 0 ? '+' : ''}${item.valor})` : ''} · ${estadoLabel}`),
        el('small', {}, `${item.motivo} — por ${item.autorNome || 'Professor-Mestre'}${item.criadoEm ? ' em ' + item.criadoEm.toLocaleString('pt-BR') : ''}`)
      );
      row.append(info);
      listWrap.append(row);
    }
  } catch (e) {
    listWrap.textContent = (e && e.message) || 'Não foi possível carregar o histórico de intervenções.';
  }
}
