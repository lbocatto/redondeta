// Redondeta v0.4.0-r2 — Modulo puro de projecao autorizada de campanha e validacao de intervencoes.
// Sem acoplamento ao DOM ou Firebase: reutilizado no portal, na Mesa e nos testes automatizados em Node.js.

export const ESTADOS_CAMPANHA = [
  'em_preparacao',
  'aberta_inscricoes',
  'em_andamento',
  'pausada',
  'encerrada',
  'arquivada'
];

export const ROTULOS_ESTADO_CAMPANHA = {
  em_preparacao: 'Em preparação',
  aberta_inscricoes: 'Aberta para inscrições',
  em_andamento: 'Em andamento',
  pausada: 'Pausada',
  encerrada: 'Encerrada',
  arquivada: 'Arquivada'
};

export const ESTADOS_PARTICIPACAO = [
  'solicitada',
  'aprovada',
  'ativa',
  'afastada',
  'encerrada',
  'recusada'
];

export const ROTULOS_PARTICIPACAO = {
  solicitada: 'Solicitada',
  aprovada: 'Aprovada',
  ativa: 'Ativa',
  afastada: 'Afastada',
  encerrada: 'Encerrada',
  recusada: 'Recusada'
};

export const TIPOS_INTERVENCAO = [
  'conceder_exp',
  'registrar_bonus',
  'registrar_strike',
  'aplicar_efeito',
  'alterar_vida',
  'alterar_foco',
  'registrar_quest'
];

export const PAPEIS_BIBLIOTECA_PROFESSOR = {
  personagem_historica: 'Personagem histórica',
  aliado: 'Aliado',
  antagonista: 'Antagonista',
  criatura: 'Criatura',
  governante: 'Governante',
  secundaria: 'Personagem secundária',
  professor_mestre: 'Personagem do Professor-Mestre'
};

export const VISIBILIDADES_BIBLIOTECA_PROFESSOR = {
  oculta: 'Oculta (somente Professor-Mestre)',
  revelada: 'Revelada na sessão',
  selecionados: 'Compartilhada com participantes selecionados',
  campanha: 'Disponível para toda a campanha'
};

export const ESTADOS_QUEST = {
  disponivel: 'Disponível',
  em_andamento: 'Em andamento',
  entregue: 'Entregue',
  em_revisao: 'Em revisão',
  concluida: 'Concluída',
  exp_concedida: 'EXP concedida'
};

export const VELOCIDADES_MAP = {
  0: 'Modo Narrativo (Vel. 0)',
  1: 'Muito lenta (×0,5)',
  2: 'Lenta (×0,75)',
  3: 'Natural (×1)',
  4: 'Rápida (×1,25)',
  5: 'Muito rápida (×1,5)'
};

const SAFE_IMG_DATA_RE = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i;

export function limparTextoSeguro(val, maxLen = 160) {
  return String(val == null ? '' : val).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, maxLen);
}

export function sanitizarMiniatura(src, maxChars = 28000) {
  if (typeof src !== 'string') return '';
  const s = src.trim();
  if (!s || s.length > maxChars) return '';
  return SAFE_IMG_DATA_RE.test(s) ? s : '';
}

export function normalizarProjecaoPersonagem(resumo = {}, fallbackCard = {}) {
  const nome = limparTextoSeguro(resumo.nome || fallbackCard.nome || 'Personagem sem nome', 120) || 'Personagem sem nome';
  const narrativo = Boolean(resumo.narrativo != null ? resumo.narrativo : fallbackCard.narrativo);
  const nivelRaw = resumo.nivel != null ? resumo.nivel : fallbackCard.nivel;
  const nivel = narrativo ? null : (Number.isInteger(Number(nivelRaw)) && Number(nivelRaw) >= 0 ? Number(nivelRaw) : 0);

  const hpCheio = Math.max(1, Number(resumo.hpCheio) || 10);
  const hpAtual = resumo.hpAtual != null && Number.isFinite(Number(resumo.hpAtual)) ? Number(resumo.hpAtual) : hpCheio;
  const focoCheio = Math.max(0, Number(resumo.focoCheio) || 0);
  const focoAtual = Math.max(0, resumo.focoAtual != null && Number.isFinite(Number(resumo.focoAtual)) ? Number(resumo.focoAtual) : focoCheio);

  const efeitosAtivos = Array.isArray(resumo.efeitosAtivos)
    ? resumo.efeitosAtivos.slice(0, 12).map(e => ({
        id: limparTextoSeguro(e && e.id, 64),
        nome: limparTextoSeguro(e && e.nome, 80) || 'Efeito'
      }))
    : [];

  const percursoResumo = Array.isArray(resumo.percursoResumo)
    ? resumo.percursoResumo.slice(0, 30).map(q => ({
        id: limparTextoSeguro(q && q.id, 64),
        nome: limparTextoSeguro(q && q.nome, 120) || 'Quest',
        tipo: limparTextoSeguro(q && q.tipo, 20) || 'quest',
        check: Number(q && q.check) || 0,
        exp: Number(q && q.exp) || 0,
        confirmado: Boolean(q && q.confirmado)
      }))
    : [];

  const diarioAutorizado = Array.isArray(resumo.diarioAutorizado)
    ? resumo.diarioAutorizado.slice(0, 20).map(d => ({
        id: limparTextoSeguro(d && d.id, 64),
        titulo: limparTextoSeguro(d && d.titulo, 120) || 'Página',
        data: limparTextoSeguro(d && d.data, 40),
        relato: limparTextoSeguro(d && d.relato, 1200)
      }))
    : [];

  return {
    nome,
    autoriaPublica: limparTextoSeguro(resumo.autoriaPublica || '', 40),
    especie: limparTextoSeguro(resumo.especie || fallbackCard.especie || '', 80),
    povo: limparTextoSeguro(resumo.povo || fallbackCard.povo || '', 80),
    familia: limparTextoSeguro(resumo.familia || fallbackCard.familia || '', 80),
    papelSocial: limparTextoSeguro(resumo.papelSocial || fallbackCard.papelSocial || '', 120),
    retratoThumb: sanitizarMiniatura(resumo.retratoThumb || fallbackCard.retratoThumb || '', 28000),
    nivel,
    narrativo,
    velocidade: Number.isInteger(Number(resumo.velocidade)) ? Math.max(0, Math.min(5, Number(resumo.velocidade))) : 3,
    hpAtual,
    hpCheio,
    focoAtual,
    focoCheio,
    expDisponivel: Math.max(0, Math.floor(Number(resumo.expDisponivel) || 0)),
    expPendente: Math.max(0, Math.floor(Number(resumo.expPendente) || 0)),
    expTotal: Math.max(0, Math.floor(Number(resumo.expTotal) || 0)),
    bonusQtd: Math.max(0, Math.floor(Number(resumo.bonusQtd) || 0)),
    strikesQtd: Math.max(0, Math.floor(Number(resumo.strikesQtd) || 0)),
    efeitosAtivos,
    questsPendentes: Math.max(0, Math.floor(Number(resumo.questsPendentes) || 0)),
    percursoResumo,
    diarioAutorizado,
    ultimaAtualizacao: limparTextoSeguro(resumo.ultimaAtualizacao || new Date().toISOString(), 40)
  };
}

export function validarDadosIntervencao(ev) {
  if (!ev || typeof ev !== 'object') return 'Intervenção inválida.';
  if (!TIPOS_INTERVENCAO.includes(ev.tipo)) return 'Tipo de intervenção não suportado.';
  const motivo = limparTextoSeguro(ev.motivo, 240);
  if (!motivo) return 'Informe uma justificativa pedagógica ou narrativa.';
  const valor = Number(ev.valor);
  if (ev.tipo === 'conceder_exp' && (!Number.isInteger(valor) || valor < 1 || valor > 500)) {
    return 'EXP concedida deve ser um número inteiro entre 1 e 500.';
  }
  if (ev.tipo === 'registrar_bonus' && (!Number.isInteger(valor) || valor < 1 || valor > 10)) {
    return 'Quantidade de Bônus deve ser um inteiro entre 1 e 10.';
  }
  if ((ev.tipo === 'alterar_vida' || ev.tipo === 'alterar_foco') && (!Number.isInteger(valor) || valor === 0 || Math.abs(valor) > 500)) {
    return 'A alteração de Vida ou Foco deve ser um número inteiro diferente de zero (até ±500).';
  }
  return '';
}

export function filtrarIntervencoesPendentesIdempotentes(intervencoes, idsJaAplicados) {
  const seen = new Set(Array.isArray(idsJaAplicados) ? idsJaAplicados.map(String) : []);
  const out = [];
  for (const ev of (intervencoes || [])) {
    if (!ev || !ev.id) continue;
    const id = String(ev.id);
    if (ev.estado !== 'pendente' || seen.has(id)) continue;
    seen.add(id);
    out.push(ev);
  }
  return out;
}

export function calcularPercentualBarra(atual, maximo) {
  const max = Math.max(1, Number(maximo) || 1);
  const cur = Number(atual) || 0;
  if (cur <= 0) return 0;
  return Math.min(100, Math.round((cur / max) * 100));
}

export async function gerarVinculoId(uid, personagemId) {
  const u = String(uid || '').trim();
  const c = String(personagemId || '').trim();
  if (!u || !c) throw new Error('Identificadores de titular e personagem são obrigatórios.');
  const bytes = new TextEncoder().encode(`${u}::${c}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return `v_${hex.slice(0, 48)}`;
}
