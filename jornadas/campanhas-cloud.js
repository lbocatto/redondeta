// Redondeta v0.4.0-r2 — Camada Firestore para Campanhas, Convites, Mesa do Professor-Mestre,
// Intervencoes Idempotentes, Sessoes, Notas Docentes Privadas, Devolutivas Individuais e Quests.
// Aceita injecao completa de dependencias via `createCampanhasApi(session)` para execucao identica
// no navegador e nos testes de integracao do Firebase Emulator Suite.

import {
  ESTADOS_CAMPANHA,
  ESTADOS_PARTICIPACAO,
  limparTextoSeguro,
  sanitizarMiniatura,
  normalizarProjecaoPersonagem,
  validarDadosIntervencao,
  gerarVinculoId
} from './projecao-campanha.js?v=040r2';

function randomId(prefix, bytesLen = 8) {
  const arr = new Uint8Array(bytesLen);
  globalThis.crypto.getRandomValues(arr);
  return `${prefix}_${Array.from(arr, b => b.toString(16).padStart(2, '0')).join('')}`;
}

function randomInviteToken() {
  const arr = new Uint8Array(24);
  globalThis.crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

function toDateSafe(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof v.toDate === 'function') return v.toDate();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

const ESTADOS_OCUPANDO_VAGA = new Set(['solicitada', 'aprovada', 'ativa']);

export function createCampanhasApi(session) {
  const { db, D, uid, assertSameUser, isSessionChangedError } = session;

  const campDoc = (cid) => D.doc(db, 'campanhas', cid);
  const partDoc = (cid, pid) => D.doc(db, 'campanhas', cid, 'participantes', pid);
  const vincDoc = (cid, vid) => D.doc(db, 'campanhas', cid, 'personagens', vid);
  const intDoc = (cid, eid) => D.doc(db, 'campanhas', cid, 'intervencoes', eid);
  const sesDoc = (cid, sid) => D.doc(db, 'campanhas', cid, 'sessoes', sid);
  const notaSesDoc = (cid, sid) => D.doc(db, 'campanhas', cid, 'notasSessao', sid);
  const questDoc = (cid, qid) => D.doc(db, 'campanhas', cid, 'quests', qid);
  const notaQuestDoc = (cid, qid) => D.doc(db, 'campanhas', cid, 'notasQuest', qid);
  const devQuestDoc = (cid, qid, targetUid) => D.doc(db, 'campanhas', cid, 'quests', qid, 'devolutivas', targetUid);
  const histDoc = (cid, hid) => D.doc(db, 'campanhas', cid, 'historico', hid);
  const cronicaDoc = (cid, hid) => D.doc(db, 'campanhas', cid, 'cronica', hid);
  const convDoc = (token) => D.doc(db, 'convites', token);
  const userCampDoc = (u, cid) => D.doc(db, 'jornadas', u, 'campanhas', cid);

  // Compatibilidade entre SDK web (getDocFromServer/getDocsFromServer) e SDK modular no Node/Emulator (getDoc/getDocs)
  const getDocNet = (ref) => (typeof D.getDocFromServer === 'function' ? D.getDocFromServer(ref) : D.getDoc(ref));
  const getDocsNet = (q) => (typeof D.getDocsFromServer === 'function' ? D.getDocsFromServer(q) : D.getDocs(q));

  // Enquanto o índice composto é criado, mantenha os mesmos filtros de titularidade.
  const alternativas = new WeakMap();
  function ordenada(col,filtros,campo,direcao,limite){
    const q=D.query(col,...filtros,D.orderBy(campo,direcao),D.limit(limite));
    alternativas.set(q,{col,filtros,campo,direcao,limite});
    return q;
  }
  async function lerOrdenada(q){
    try{return await getDocsNet(q)}catch(e){
      const alt=alternativas.get(q);
      if(!alt||e.code!=='failed-precondition'||!/index/i.test(e.message))throw e;
      assertSameUser();
      const {col,filtros,campo,direcao,limite}=alt;
      const dados=await getDocsNet(D.query(col,...filtros,D.limit(501)));
      assertSameUser();
      if(dados.size>500)throw Error('Aguardando a criação do índice da campanha.');
      const tempo=x=>x.data()[campo]?.toMillis?.()||0;
      return {docs:dados.docs.slice().sort((a,b)=>(tempo(a)-tempo(b))*(direcao==='desc'?-1:1)).slice(0,limite)};
    }
  }

  async function listarMinhasCampanhasProfessor() {
    assertSameUser();
    const q = ordenada(D.collection(db, 'campanhas'),[D.where('professorUid', '==', uid)],'atualizadoEm','desc',50);
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => { const d = s.data(); return { ...d, campanhaId: s.id, criadoEm: toDateSafe(d.criadoEm), atualizadoEm: toDateSafe(d.atualizadoEm) }; });
  }

  async function obterCampanha(cid) {
    assertSameUser();
    const snap = await getDocNet(campDoc(cid));
    assertSameUser();
    if (!snap.exists()) return null;
    const d = snap.data();
    return { ...d, campanhaId: snap.id, criadoEm: toDateSafe(d.criadoEm), atualizadoEm: toDateSafe(d.atualizadoEm) };
  }

  async function criarCampanha(dados) {
    assertSameUser();
    const nome = limparTextoSeguro(dados.nome, 120);
    if (!nome) throw new Error('Informe o nome da campanha.');
    const cid = randomId('camp', 8);
    const estado = ESTADOS_CAMPANHA.includes(dados.estado) ? dados.estado : 'aberta_inscricoes';
    const payload = {
      campanhaId: cid, nome,
      capaThumb: sanitizarMiniatura(dados.capaThumb || '', 28000),
      descricao: limparTextoSeguro(dados.descricao, 600),
      contextoNarrativo: limparTextoSeguro(dados.contextoNarrativo, 2500),
      professorUid: uid,
      professorNome: limparTextoSeguro(dados.professorNome || 'Professor-Mestre', 80) || 'Professor-Mestre',
      dataInicio: limparTextoSeguro(dados.dataInicio || new Date().toISOString().slice(0, 10), 20),
      dataEncerramento: limparTextoSeguro(dados.dataEncerramento || '', 20),
      velocidade: Math.max(0, Math.min(5, Number.isInteger(Number(dados.velocidade)) ? Number(dados.velocidade) : 3)),
      nivelInicial: Math.max(0, Math.min(20, Number.isInteger(Number(dados.nivelInicial)) ? Number(dados.nivelInicial) : 0)),
      regrasEspecificas: limparTextoSeguro(dados.regrasEspecificas, 2000),
      limiteParticipantes: Math.max(0, Math.min(200, Math.floor(Number(dados.limiteParticipantes) || 0))),
      maxPersonagensPorParticipante: Math.max(1, Math.min(5, Math.floor(Number(dados.maxPersonagensPorParticipante) || 1))),
      permiteNovas: dados.permiteNovas !== false,
      permiteExistentes: dados.permiteExistentes !== false,
      requerAprovacao: Boolean(dados.requerAprovacao),
      estado, totalParticipantes: 0, sessaoAtivaId: '', sessaoAtivaTitulo: '',
      criadoEm: D.serverTimestamp(), atualizadoEm: D.serverTimestamp()
    };
    const batch = D.writeBatch(db);
    batch.set(campDoc(cid), payload);
    batch.set(histDoc(cid, randomId('hist', 6)), {
      campanhaId: cid, tipo: 'campanha_criada', autorUid: uid,
      resumo: `Campanha "${nome}" criada por ${payload.professorNome}.`.slice(0, 400),
      criadoEm: D.serverTimestamp()
    });
    await batch.commit();
    assertSameUser();
    return { ...payload, criadoEm: new Date(), atualizadoEm: new Date() };
  }

  async function atualizarCampanha(cid, mudancas) {
    assertSameUser();
    const atual = await obterCampanha(cid);
    if (!atual) throw new Error('Campanha não encontrada.');
    const estado = mudancas.estado && ESTADOS_CAMPANHA.includes(mudancas.estado) ? mudancas.estado : atual.estado;
    const payload = {
      campanhaId: cid,
      nome: limparTextoSeguro(mudancas.nome != null ? mudancas.nome : atual.nome, 120) || atual.nome,
      capaThumb: mudancas.capaThumb !== undefined ? sanitizarMiniatura(mudancas.capaThumb, 28000) : (atual.capaThumb || ''),
      descricao: limparTextoSeguro(mudancas.descricao != null ? mudancas.descricao : atual.descricao, 600),
      contextoNarrativo: limparTextoSeguro(mudancas.contextoNarrativo != null ? mudancas.contextoNarrativo : atual.contextoNarrativo, 2500),
      professorUid: atual.professorUid,
      professorNome: limparTextoSeguro(mudancas.professorNome != null ? mudancas.professorNome : atual.professorNome, 80) || atual.professorNome,
      dataInicio: limparTextoSeguro(mudancas.dataInicio != null ? mudancas.dataInicio : atual.dataInicio, 20),
      dataEncerramento: limparTextoSeguro(mudancas.dataEncerramento != null ? mudancas.dataEncerramento : atual.dataEncerramento, 20),
      velocidade: Math.max(0, Math.min(5, Number.isInteger(Number(mudancas.velocidade)) ? Number(mudancas.velocidade) : atual.velocidade)),
      nivelInicial: Math.max(0, Math.min(20, Number.isInteger(Number(mudancas.nivelInicial)) ? Number(mudancas.nivelInicial) : atual.nivelInicial)),
      regrasEspecificas: limparTextoSeguro(mudancas.regrasEspecificas != null ? mudancas.regrasEspecificas : atual.regrasEspecificas, 2000),
      limiteParticipantes: Math.max(0, Math.min(200, Math.floor(Number(mudancas.limiteParticipantes != null ? mudancas.limiteParticipantes : atual.limiteParticipantes) || 0))),
      maxPersonagensPorParticipante: Math.max(1, Math.min(5, Math.floor(Number(mudancas.maxPersonagensPorParticipante != null ? mudancas.maxPersonagensPorParticipante : atual.maxPersonagensPorParticipante) || 1))),
      permiteNovas: mudancas.permiteNovas !== undefined ? Boolean(mudancas.permiteNovas) : Boolean(atual.permiteNovas),
      permiteExistentes: mudancas.permiteExistentes !== undefined ? Boolean(mudancas.permiteExistentes) : Boolean(atual.permiteExistentes),
      requerAprovacao: mudancas.requerAprovacao !== undefined ? Boolean(mudancas.requerAprovacao) : Boolean(atual.requerAprovacao),
      estado,
      totalParticipantes: Number(atual.totalParticipantes) || 0,
      sessaoAtivaId: String(mudancas.sessaoAtivaId !== undefined ? mudancas.sessaoAtivaId : (atual.sessaoAtivaId || '')).slice(0, 64),
      sessaoAtivaTitulo: limparTextoSeguro(mudancas.sessaoAtivaTitulo !== undefined ? mudancas.sessaoAtivaTitulo : (atual.sessaoAtivaTitulo || ''), 120),
      criadoEm: atual.criadoEm ? D.Timestamp.fromDate(atual.criadoEm) : D.serverTimestamp(),
      atualizadoEm: D.serverTimestamp()
    };
    await D.runTransaction(db, async (tx) => {
      assertSameUser();
      const s = await tx.get(campDoc(cid));
      if (!s.exists()) throw new Error('Campanha não encontrada.');
      payload.criadoEm = s.data().criadoEm;
      payload.totalParticipantes = Number(s.data().totalParticipantes) || 0;
      tx.set(campDoc(cid), payload);
    });
    assertSameUser();
    return payload;
  }

  async function gerarConvite(campanha, opts = {}) {
    assertSameUser();
    const token = randomInviteToken();
    const dias = Math.max(0, Math.min(365, Math.floor(Number(opts.diasValidade ?? 14))));
    const expiraEm = dias > 0 ? D.Timestamp.fromDate(new Date(Date.now() + dias * 86400000)) : null;
    const usosMaximos = Math.max(0, Math.min(500, Math.floor(Number(opts.usosMaximos ?? 0))));
    const payload = {
      token,
      campanhaId: campanha.campanhaId,
      professorUid: uid,
      professorNome: limparTextoSeguro(campanha.professorNome, 80) || 'Professor-Mestre',
      nomeCampanha: limparTextoSeguro(campanha.nome, 120),
      descricaoCampanha: limparTextoSeguro(campanha.descricao, 600),
      orientacoes: limparTextoSeguro(opts.orientacoes || campanha.regrasEspecificas || 'Escolha uma personagem existente ou crie uma nova para ingressar nesta aventura.', 600),
      capaThumb: sanitizarMiniatura(campanha.capaThumb || '', 28000),
      requerAprovacao: Boolean(campanha.requerAprovacao),
      velocidade: Number(campanha.velocidade ?? 3),
      nivelInicial: Number(campanha.nivelInicial) || 0,
      permiteNovas: Boolean(campanha.permiteNovas),
      permiteExistentes: Boolean(campanha.permiteExistentes),
      maxPersonagensPorParticipante: Math.max(1, Math.min(5, Math.floor(Number(campanha.maxPersonagensPorParticipante) || 1))),
      ativo: true, usosMaximos, usosAtuais: 0,
      criadoEm: D.serverTimestamp(), expiraEm
    };
    await D.setDoc(convDoc(token), payload);
    assertSameUser();
    return { ...payload, criadoEm: new Date(), expiraEm: expiraEm ? expiraEm.toDate() : null };
  }

  async function listarConvitesCampanha(cid) {
    assertSameUser();
    const q = ordenada(D.collection(db, 'convites'),[D.where('professorUid', '==', uid), D.where('campanhaId', '==', cid)],'criadoEm','desc',25);
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => { const d = s.data(); return { ...d, token: s.id, criadoEm: toDateSafe(d.criadoEm), expiraEm: toDateSafe(d.expiraEm) }; });
  }

  async function revogarConvite(token) {
    assertSameUser();
    await D.updateDoc(convDoc(token), { ativo: false });
    assertSameUser();
  }

  // Inscricao atomica SEM leitura antecipada de campanhas/{cid}/personagens/{vid} inexistente!
  // Usa:
  //   - `tx.get(pRef)` em `participantes/{uid}` (regra titular35(uid), sem depender de `resource.data`)
  //   - `personagensIds` em `participantes/{uid}` + `vinculoId` deterministico SHA-256 (zero colisao)
  //   - `D.increment(1)` em `convites/{token}.usosAtuais` e `campanhas/{cid}.totalParticipantes`
  //   - Verificacao de titularidade da personagem no servidor via `exists(/jornadas/{uid}/personagens/{charId})`
  async function aceitarConviteComPersonagem(token, { nomePublico, personagemId, projecao, fallbackCard }) {
    assertSameUser();
    const cleanToken = String(token || '').trim().toLowerCase();
    if (!/^[a-f0-9]{48}$/.test(cleanToken)) throw new Error('Link de convite inválido.');
    const cleanCharId = String(personagemId || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(cleanCharId)) throw new Error('Identificador de personagem inválido.');
    const nomeJog = limparTextoSeguro(nomePublico, 80);
    if (!nomeJog) throw new Error('Informe como deseja ser identificado(a) na campanha.');

    const normProj = normalizarProjecaoPersonagem(projecao || {}, fallbackCard || {});
    const vinculoId = await gerarVinculoId(uid, cleanCharId);
    assertSameUser();

    const resultado = await D.runTransaction(db, async (tx) => {
      assertSameUser();
      const invSnap = await tx.get(convDoc(cleanToken));
      if (!invSnap.exists()) throw new Error('Convite não encontrado ou já indisponível.');
      const inv = invSnap.data();
      if (!inv.ativo) throw new Error('Este convite foi revogado pelo Professor-Mestre.');
      if (inv.expiraEm && inv.expiraEm.toMillis() <= Date.now()) throw new Error('Este convite já expirou.');
      if (inv.usosMaximos > 0 && inv.usosAtuais >= inv.usosMaximos) throw new Error('Este convite atingiu o limite de utilizações.');

      const cid = inv.campanhaId;
      const pRef = partDoc(cid, uid);
      const vRef = vincDoc(cid, vinculoId);
      const pSnap = await tx.get(pRef);
      const jaInscrito = pSnap.exists();

      let estadoPart = inv.requerAprovacao ? 'solicitada' : 'ativa';
      let nextIds = [cleanCharId];

      if (!jaInscrito) {
        tx.set(pRef, {
          uid,
          nomePublico: nomeJog,
          estado: estadoPart,
          papel: 'aluno_heroi',
          consentimentoEm: D.serverTimestamp(),
          conviteToken: cleanToken,
          personagensIds: nextIds,
          personagensVinculadas: 1,
          entrouEm: D.serverTimestamp(),
          atualizadoEm: D.serverTimestamp()
        });
        tx.update(convDoc(cleanToken), { usosAtuais: D.increment(1) });
        tx.update(campDoc(cid), { totalParticipantes: D.increment(1), atualizadoEm: D.serverTimestamp() });
      } else {
        const pData = pSnap.data();
        if (pData.estado === 'recusada' || pData.estado === 'afastada' || pData.estado === 'encerrada') {
          throw new Error('Sua participação nesta campanha está encerrada ou recusada. Solicite reativação ao Professor-Mestre.');
        }
        estadoPart = String(pData.estado || estadoPart);
        const existingIds = Array.isArray(pData.personagensIds) ? pData.personagensIds.map(String) : [];
        if (existingIds.includes(cleanCharId)) {
          throw new Error('Esta personagem já está vinculada a esta campanha.');
        }
        const maxPer = Number(inv.maxPersonagensPorParticipante) || 1;
        if (existingIds.length >= maxPer) {
          throw new Error(`Esta campanha permite até ${maxPer} personagem(ns) por participante.`);
        }
        nextIds = [...existingIds, cleanCharId];
        tx.update(pRef, {
          nomePublico: nomeJog,
          personagensIds: nextIds,
          personagensVinculadas: nextIds.length,
          atualizadoEm: D.serverTimestamp()
        });
      }

      tx.set(vRef, {
        vinculoId,
        campanhaId: cid,
        personagemId: cleanCharId,
        titularUid: uid,
        nomePublicoJogador: nomeJog,
        origem: 'aluno_heroi',
        papelNarrativo: 'aluno_heroi',
        visibilidade: 'professor',
        visivelNaCampanha: false,
        participantesSelecionados: [],
        estado: estadoPart,
        consentimentoEm: D.serverTimestamp(),
        projecao: normProj,
        atualizadoEm: D.serverTimestamp()
      });

      tx.set(userCampDoc(uid, cid), {
        campanhaId: cid,
        nome: limparTextoSeguro(inv.nomeCampanha, 120),
        professorNome: limparTextoSeguro(inv.professorNome, 80),
        estadoCampanha: 'em_andamento',
        estadoParticipacao: estadoPart,
        velocidade: Number(inv.velocidade ?? 3),
        capaThumb: sanitizarMiniatura(inv.capaThumb || '', 28000),
        vinculos: nextIds,
        atualizadoEm: D.serverTimestamp()
      });

      return { campanhaId: cid, vinculoId, estado: estadoPart, jaInscrito, nomeCampanha: inv.nomeCampanha };
    });
    assertSameUser();
    return resultado;
  }

  async function listarMinhasCampanhasAluno() {
    assertSameUser();
    const q = D.query(D.collection(db, 'jornadas', uid, 'campanhas'), D.orderBy('atualizadoEm', 'desc'), D.limit(50));
    const snap = await lerOrdenada(q);
    assertSameUser();
    const lista = [];
    for (const s of snap.docs) {
      const d = s.data();
      let estadoPart = d.estadoParticipacao || 'ativa';
      try {
        const pSnap = await getDocNet(partDoc(s.id, uid));
        assertSameUser();
        if (pSnap.exists() && pSnap.data().estado) estadoPart = String(pSnap.data().estado);
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
      }
      lista.push({ ...d, campanhaId: s.id, estadoParticipacao: estadoPart, atualizadoEm: toDateSafe(d.atualizadoEm) });
    }
    assertSameUser();
    return lista;
  }

  async function listarParticipantes(cid) {
    assertSameUser();
    const snap = await getDocsNet(D.collection(db, 'campanhas', cid, 'participantes'));
    assertSameUser();
    return snap.docs.map(s => { const d = s.data(); return { ...d, uid: s.id, entrouEm: toDateSafe(d.entrouEm), atualizadoEm: toDateSafe(d.atualizadoEm) }; });
  }

  // Professor aprova, recusa, afasta ou reativa participante — ajustando atomicamente `totalParticipantes`
  // para que vagas liberadas possam ser reutilizadas conforme a regra da campanha!
  async function atualizarEstadoParticipante(cid, targetUid, novoEstado, papel = null) {
    assertSameUser();
    if (!ESTADOS_PARTICIPACAO.includes(novoEstado)) throw new Error('Estado de participação inválido.');
    const q = D.query(D.collection(db, 'campanhas', cid, 'personagens'), D.where('titularUid', '==', targetUid));
    const vs = await getDocsNet(q);
    assertSameUser();

    await D.runTransaction(db, async (tx) => {
      assertSameUser();
      const [cSnap, pSnap] = await Promise.all([tx.get(campDoc(cid)), tx.get(partDoc(cid, targetUid))]);
      if (!cSnap.exists() || !pSnap.exists()) throw new Error('Campanha ou participante não encontrado.');
      const camp = cSnap.data();
      const prevEstado = String(pSnap.data().estado || '');
      const wasOcc = ESTADOS_OCUPANDO_VAGA.has(prevEstado);
      const willOcc = ESTADOS_OCUPANDO_VAGA.has(novoEstado);

      if (!wasOcc && willOcc) {
        const lim = Number(camp.limiteParticipantes) || 0;
        const cur = Number(camp.totalParticipantes) || 0;
        if (lim > 0 && cur >= lim) {
          throw new Error('Não há vaga disponível para reativar este participante dentro do limite da campanha.');
        }
        tx.update(campDoc(cid), { totalParticipantes: cur + 1, atualizadoEm: D.serverTimestamp() });
      } else if (wasOcc && !willOcc) {
        const cur = Number(camp.totalParticipantes) || 0;
        tx.update(campDoc(cid), { totalParticipantes: Math.max(0, cur - 1), atualizadoEm: D.serverTimestamp() });
      }

      const patch = { estado: novoEstado, atualizadoEm: D.serverTimestamp() };
      if (papel && (papel === 'aluno_heroi' || papel === 'mestrinho')) patch.papel = papel;
      tx.update(partDoc(cid, targetUid), patch);
      vs.forEach(docS => tx.update(docS.ref, { estado: novoEstado, atualizadoEm: D.serverTimestamp() }));
      tx.set(histDoc(cid, randomId('hist', 6)), {
        campanhaId: cid,
        tipo: 'estado_participante',
        autorUid: uid,
        resumo: `Participante "${limparTextoSeguro(pSnap.data().nomePublico, 60)}" alterado de ${prevEstado} para ${novoEstado}.`.slice(0, 400),
        criadoEm: D.serverTimestamp()
      });
    });
    assertSameUser();
  }

  // Saida voluntaria do aluno-heroi: preserva a personagem privada em jornadas/{uid}/personagens
  // e libera atomicamente a vaga em campanhas/{cid}.totalParticipantes (-1)!
  async function sairDaCampanha(cid) {
    assertSameUser();
    const q = D.query(D.collection(db, 'campanhas', cid, 'personagens'), D.where('titularUid', '==', uid));
    const vs = await getDocsNet(q);
    assertSameUser();

    await D.runTransaction(db, async (tx) => {
      assertSameUser();
      const pSnap = await tx.get(partDoc(cid, uid));
      if (!pSnap.exists()) throw new Error('Participação não encontrada nesta campanha.');
      const prevEstado = String(pSnap.data().estado || '');
      if (!ESTADOS_OCUPANDO_VAGA.has(prevEstado)) return;

      vs.forEach(docS => tx.update(docS.ref, { estado: 'afastada', atualizadoEm: D.serverTimestamp() }));
      tx.update(partDoc(cid, uid), { estado: 'afastada', atualizadoEm: D.serverTimestamp() });
      tx.update(campDoc(cid), { totalParticipantes: D.increment(-1), atualizadoEm: D.serverTimestamp() });
      tx.update(userCampDoc(uid, cid), { estadoParticipacao: 'afastada', atualizadoEm: D.serverTimestamp() });
    });
    assertSameUser();
  }

  async function listarPersonagensDaCampanha(cid) {
    assertSameUser();
    const snap = await getDocsNet(D.collection(db, 'campanhas', cid, 'personagens'));
    assertSameUser();
    return snap.docs.map(s => ({ ...s.data(), vinculoId: s.id, atualizadoEm: toDateSafe(s.data().atualizadoEm) }));
  }

  async function listarMeusVinculosNaCampanha(cid) {
    assertSameUser();
    const q = D.query(D.collection(db, 'campanhas', cid, 'personagens'), D.where('titularUid', '==', uid));
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => ({ ...s.data(), vinculoId: s.id, atualizadoEm: toDateSafe(s.data().atualizadoEm) }));
  }

  async function atualizarProjecaoNasCampanhas(personagemId, resumoCampanha, fallbackCard = {}) {
    assertSameUser();
    if (!personagemId || !resumoCampanha) return { atualizados: 0, falhas: 0 };
    const minhas = await listarMinhasCampanhasAluno();
    const normProj = normalizarProjecaoPersonagem(resumoCampanha, fallbackCard);
    let atualizados = 0, falhas = 0;
    for (const c of minhas) {
      if (c.estadoParticipacao === 'afastada' || c.estadoParticipacao === 'recusada') continue;
      try {
        const q = D.query(D.collection(db, 'campanhas', c.campanhaId, 'personagens'), D.where('titularUid', '==', uid), D.where('personagemId', '==', String(personagemId)));
        const snap = await lerOrdenada(q);
        assertSameUser();
        for (const docS of snap.docs) {
          if (docS.data().estado === 'afastada' || docS.data().estado === 'recusada') continue;
          await D.updateDoc(docS.ref, { projecao: normProj, atualizadoEm: D.serverTimestamp() });
          atualizados += 1;
        }
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
        falhas += 1;
      }
    }
    assertSameUser();
    return { atualizados, falhas };
  }

  async function vincularPersonagemDoProfessor(cid, { personagemId, papelNarrativo, visibilidade, selecionados = [], resumo, fallbackCard }) {
    assertSameUser();
    const normProj = normalizarProjecaoPersonagem(resumo || {}, fallbackCard || {});
    const vid = `prof_${(await gerarVinculoId(uid, `${personagemId}_${Date.now()}`)).slice(2, 46)}`;
    const vis = ['oculta', 'revelada', 'selecionados', 'campanha'].includes(visibilidade) ? visibilidade : 'oculta';
    const payload = {
      vinculoId: vid, campanhaId: cid, personagemId: String(personagemId), titularUid: uid,
      nomePublicoJogador: 'Professor-Mestre', origem: 'biblioteca_professor',
      papelNarrativo: limparTextoSeguro(papelNarrativo || 'aliado', 40),
      visibilidade: vis, visivelNaCampanha: vis === 'revelada' || vis === 'campanha',
      participantesSelecionados: vis === 'selecionados' ? selecionados.slice(0, 50) : [],
      estado: 'ativa', consentimentoEm: D.serverTimestamp(), projecao: normProj, atualizadoEm: D.serverTimestamp()
    };
    await D.setDoc(vincDoc(cid, vid), payload);
    assertSameUser();
    return payload;
  }

  async function atualizarVisibilidadePersonagemProfessor(cid, vid, visibilidade, selecionados = []) {
    assertSameUser();
    const vis = ['oculta', 'revelada', 'selecionados', 'campanha'].includes(visibilidade) ? visibilidade : 'oculta';
    await D.updateDoc(vincDoc(cid, vid), {
      visibilidade: vis, visivelNaCampanha: vis === 'revelada' || vis === 'campanha',
      participantesSelecionados: vis === 'selecionados' ? selecionados.slice(0, 50) : [],
      atualizadoEm: D.serverTimestamp()
    });
    assertSameUser();
  }

  async function registrarIntervencoes(cid, alvos, dados, sessaoId = '', autorNome = 'Professor-Mestre') {
    assertSameUser();
    const erro = validarDadosIntervencao(dados);
    if (erro) throw new Error(erro);
    if (!Array.isArray(alvos) || !alvos.length) throw new Error('Selecione ao menos uma personagem.');
    const batch = D.writeBatch(db);
    const criadas = [];
    if(alvos.length>40)throw Error('Selecione até 40 personagens por envio. Nenhuma intervenção foi criada.');
    for (const alvo of alvos) {
      const eid = randomId('int', 8);
      const evPayload = {
        eventoId: eid, campanhaId: cid, sessaoId: String(sessaoId || '').slice(0, 64),
        vinculoId: String(alvo.vinculoId || '').slice(0, 64),
        personagemId: String(alvo.personagemId || '').slice(0, 64),
        titularUid: String(alvo.titularUid || '').slice(0, 64),
        tipo: dados.tipo, valor: Number(dados.valor) || 0, motivo: limparTextoSeguro(dados.motivo, 240),
        titulo: limparTextoSeguro(dados.titulo || '', 120), descricao: limparTextoSeguro(dados.descricao || '', 400),
        subtipo: limparTextoSeguro(dados.subtipo || '', 24), questId: limparTextoSeguro(dados.questId || '', 64),
        modificadores: dados.modificadores || null,
        autorUid: uid, autorNome: limparTextoSeguro(autorNome, 80) || 'Professor-Mestre',
        estado: 'pendente', criadoEm: D.serverTimestamp(), aplicadoEm: null, aplicadoVersaoId: ''
      };
      batch.set(intDoc(cid, eid), evPayload);
      criadas.push(evPayload);
    }
    // Historico administrativo/pedagogico e EXCLUSIVO do Professor-Mestre (jamais expoe Strikes a colegas)
    batch.set(histDoc(cid, randomId('hist', 6)), {
      campanhaId: cid, tipo: dados.tipo, autorUid: uid,
      resumo: `${limparTextoSeguro(autorNome, 60)}: ${dados.tipo} (${dados.valor || ''}) para ${alvos.length} personagem(ns) — ${limparTextoSeguro(dados.motivo, 180)}`.slice(0, 400),
      criadoEm: D.serverTimestamp()
    });
    await batch.commit();
    assertSameUser();
    return criadas;
  }

  async function listarIntervencoesCampanha(cid, personagemId = null) {
    assertSameUser();
    const col = D.collection(db, 'campanhas', cid, 'intervencoes');
    const q = personagemId
      ? ordenada(col,[D.where('personagemId', '==', String(personagemId))],'criadoEm','desc',50)
      : D.query(col, D.orderBy('criadoEm', 'desc'), D.limit(80));
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => { const d = s.data(); return { ...d, id: s.id, criadoEm: toDateSafe(d.criadoEm), aplicadoEm: toDateSafe(d.aplicadoEm) }; });
  }

  async function listarIntervencoesPendentesDoTitular(personagemId = null) {
    assertSameUser();
    const minhas = await listarMinhasCampanhasAluno();
    const pendentes = [];
    for (const c of minhas) {
      if (c.estadoParticipacao === 'recusada') continue;
      try {
        const q = ordenada(D.collection(db, 'campanhas', c.campanhaId, 'intervencoes'),[D.where('titularUid', '==', uid), D.where('estado', '==', 'pendente')],'criadoEm','asc',40);
        const snap = await lerOrdenada(q);
        assertSameUser();
        for (const s of snap.docs) {
          const d = s.data();
          if (personagemId && d.personagemId !== String(personagemId)) continue;
          pendentes.push({ ...d, id: s.id, nomeCampanha: c.nome, criadoEm: toDateSafe(d.criadoEm) });
        }
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
      }
    }
    assertSameUser();
    return pendentes;
  }

  async function confirmarIntervencoesAplicadas(aplicadasLista, versaoId = '') {
    assertSameUser();
    const validas = (Array.isArray(aplicadasLista) ? aplicadasLista : []).filter(x => x && x.campanhaId && x.id);
    if (!validas.length) return { confirmadas: [], jaConfirmadas: [], falhas: [] };
    const vid = String(versaoId || '').slice(0, 64);

    try {
      const batch = D.writeBatch(db);
      for (const item of validas) {
        batch.update(intDoc(item.campanhaId, item.id), { estado: 'aplicada', aplicadoEm: D.serverTimestamp(), aplicadoVersaoId: vid });
      }
      await batch.commit();
      assertSameUser();
      return { confirmadas: validas.map(x => x.id), jaConfirmadas: [], falhas: [] };
    } catch (err) {
      if (isSessionChangedError(err)) throw err;
      const confirmadas = [], jaConfirmadas = [], falhas = [];
      for (const item of validas) {
        assertSameUser();
        const ref = intDoc(item.campanhaId, item.id);
        try {
          await D.updateDoc(ref, { estado: 'aplicada', aplicadoEm: D.serverTimestamp(), aplicadoVersaoId: vid });
          confirmadas.push(item.id);
        } catch (itemErr) {
          if (isSessionChangedError(itemErr)) throw itemErr;
          try {
            const checkSnap = await getDocNet(ref);
            assertSameUser();
            if (checkSnap.exists() && checkSnap.data().estado === 'aplicada') jaConfirmadas.push(item.id);
            else falhas.push(item.id);
          } catch { falhas.push(item.id); }
        }
      }
      assertSameUser();
      return { confirmadas, jaConfirmadas, falhas };
    }
  }

  // ---------------------------------------------------------------------------
  // P8: Sessoes (registro coletivo em sessoes/{sid} + notas docentes privadas em notasSessao/{sid})
  // ---------------------------------------------------------------------------
  async function listarSessoes(cid) {
    assertSameUser();
    const q = D.query(D.collection(db, 'campanhas', cid, 'sessoes'), D.orderBy('atualizadoEm', 'desc'), D.limit(40));
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => ({ ...s.data(), sessaoId: s.id, atualizadoEm: toDateSafe(s.data().atualizadoEm) }));
  }

  async function obterNotaSessaoProfessor(cid, sid) {
    assertSameUser();
    const snap = await getDocNet(notaSesDoc(cid, sid));
    assertSameUser();
    return snap.exists() ? String(snap.data().observacoesPedagogicas || '') : '';
  }

  async function iniciarSessao(cid, { titulo, dataTexto, presentes = [], observacoes = '' }) {
    assertSameUser();
    const tit = limparTextoSeguro(titulo, 120);
    if (!tit) throw new Error('Informe o título da sessão.');
    const sid = randomId('ses', 6);
    const payload = {
      sessaoId: sid, campanhaId: cid, titulo: tit,
      dataTexto: limparTextoSeguro(dataTexto || new Date().toLocaleDateString('pt-BR'), 30),
      presentes: presentes.slice(0, 80), acontecimentos: [],
      estado: 'em_andamento',
      criadoEm: D.serverTimestamp(), atualizadoEm: D.serverTimestamp()
    };
    const batch = D.writeBatch(db);
    batch.set(sesDoc(cid, sid), payload);
    if (String(observacoes || '').trim()) {
      batch.set(notaSesDoc(cid, sid), {
        sessaoId: sid, campanhaId: cid,
        observacoesPedagogicas: limparTextoSeguro(observacoes, 2000),
        atualizadoEm: D.serverTimestamp()
      });
    }
    await batch.commit();
    await atualizarCampanha(cid, { sessaoAtivaId: sid, sessaoAtivaTitulo: tit, estado: 'em_andamento' });
    assertSameUser();
    return payload;
  }

  async function atualizarSessao(cid, sid, dados) {
    assertSameUser();
    const snap = await getDocNet(sesDoc(cid, sid));
    assertSameUser();
    if (!snap.exists()) throw new Error('Sessão não encontrada.');
    const cur = snap.data();
    const next = {
      sessaoId: sid,
      campanhaId: cid,
      titulo: limparTextoSeguro(dados.titulo != null ? dados.titulo : cur.titulo, 120) || cur.titulo,
      dataTexto: cur.dataTexto || '',
      presentes: Array.isArray(dados.presentes) ? dados.presentes.slice(0, 80) : (cur.presentes || []),
      acontecimentos: Array.isArray(dados.acontecimentos) ? dados.acontecimentos.slice(0, 60) : (cur.acontecimentos || []),
      estado: dados.estado === 'encerrada' ? 'encerrada' : 'em_andamento',
      criadoEm: cur.criadoEm || D.serverTimestamp(),
      atualizadoEm: D.serverTimestamp()
    };
    const batch = D.writeBatch(db);
    batch.set(sesDoc(cid, sid), next);
    if (dados.observacoes !== undefined) {
      batch.set(notaSesDoc(cid, sid), {
        sessaoId: sid, campanhaId: cid,
        observacoesPedagogicas: limparTextoSeguro(dados.observacoes, 2000),
        atualizadoEm: D.serverTimestamp()
      });
    }
    await batch.commit();
    if (next.estado === 'encerrada') await atualizarCampanha(cid, { sessaoAtivaId: '', sessaoAtivaTitulo: '' });
    assertSameUser();
    return next;
  }

  async function registrarCronicaColetiva(cid, resumo) {
    assertSameUser();
    const txt = limparTextoSeguro(resumo, 400);
    if (!txt) throw new Error('Informe o acontecimento narrativo coletivo.');
    const hid = randomId('cro', 6);
    await D.setDoc(cronicaDoc(cid, hid), {
      campanhaId: cid,
      autorUid: uid,
      resumo: txt,
      criadoEm: D.serverTimestamp()
    });
    assertSameUser();
    return hid;
  }

  async function listarHistoricoProfessor(cid) {
    assertSameUser();
    const q = D.query(D.collection(db, 'campanhas', cid, 'historico'), D.orderBy('criadoEm', 'desc'), D.limit(60));
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => ({ ...s.data(), id: s.id, criadoEm: toDateSafe(s.data().criadoEm) }));
  }

  // ---------------------------------------------------------------------------
  // P10: Quests coletivas em quests/{qid} + notas docentes em notasQuest/{qid}
  //      + devolutivas individuais em quests/{qid}/devolutivas/{targetUid}
  // ---------------------------------------------------------------------------
  async function listarQuestsCampanha(cid) {
    assertSameUser();
    const q = D.query(D.collection(db, 'campanhas', cid, 'quests'), D.orderBy('atualizadoEm', 'desc'), D.limit(50));
    const snap = await lerOrdenada(q);
    assertSameUser();
    return snap.docs.map(s => ({ ...s.data(), questId: s.id, atualizadoEm: toDateSafe(s.data().atualizadoEm) }));
  }

  async function obterNotaQuestProfessor(cid, qid) {
    assertSameUser();
    const snap = await getDocNet(notaQuestDoc(cid, qid));
    assertSameUser();
    return snap.exists() ? String(snap.data().notasPedagogicas || '') : '';
  }

  async function salvarQuestCampanha(cid, dados, qidExistente = null) {
    assertSameUser();
    const titulo = limparTextoSeguro(dados.titulo, 120);
    if (!titulo) throw new Error('Informe o título da Quest.');
    const qid = qidExistente || randomId('qst', 6);
    const payload = {
      questId: qid, campanhaId: cid, titulo,
      subtipo: dados.subtipo === 'sidequest' ? 'sidequest' : 'quest',
      descricao: limparTextoSeguro(dados.descricao, 1200),
      objetivoAprendizagem: limparTextoSeguro(dados.objetivoAprendizagem, 400),
      orientacoes: limparTextoSeguro(dados.orientacoes, 800),
      dataEntrega: limparTextoSeguro(dados.dataEntrega || '', 30),
      expPrevista: Math.max(0, Math.min(500, Math.floor(Number(dados.expPrevista) || 0))),
      criteriosAvaliacao: limparTextoSeguro(dados.criteriosAvaliacao, 600),
      estado: ['disponivel', 'em_andamento', 'entregue', 'em_revisao', 'concluida', 'exp_concedida'].includes(dados.estado) ? dados.estado : 'disponivel',
      atualizadoEm: D.serverTimestamp()
    };
    const batch = D.writeBatch(db);
    batch.set(questDoc(cid, qid), payload);
    if (dados.devolutivaProfessor !== undefined || dados.notasPedagogicas !== undefined) {
      batch.set(notaQuestDoc(cid, qid), {
        questId: qid, campanhaId: cid,
        notasPedagogicas: limparTextoSeguro(dados.notasPedagogicas != null ? dados.notasPedagogicas : dados.devolutivaProfessor, 1200),
        atualizadoEm: D.serverTimestamp()
      });
    }
    await batch.commit();
    assertSameUser();
    return payload;
  }

  async function registrarDevolutivaIndividual(cid, qid, targetUid, { devolutiva, estado = 'em_revisao' }) {
    assertSameUser();
    const texto = limparTextoSeguro(devolutiva, 1200);
    if (!texto) throw new Error('Escreva a devolutiva individual.');
    await D.setDoc(devQuestDoc(cid, qid, targetUid), {
      questId: qid,
      campanhaId: cid,
      titularUid: String(targetUid),
      devolutiva: texto,
      estado: ['disponivel', 'em_andamento', 'entregue', 'em_revisao', 'concluida', 'exp_concedida'].includes(estado) ? estado : 'em_revisao',
      atualizadoEm: D.serverTimestamp()
    });
    assertSameUser();
  }

  return {
    gerarVinculoId,
    listarMinhasCampanhasProfessor, obterCampanha, criarCampanha, atualizarCampanha,
    gerarConvite, listarConvitesCampanha, revogarConvite, aceitarConviteComPersonagem,
    listarMinhasCampanhasAluno, listarParticipantes, atualizarEstadoParticipante, sairDaCampanha,
    listarPersonagensDaCampanha, listarMeusVinculosNaCampanha, atualizarProjecaoNasCampanhas,
    vincularPersonagemDoProfessor, atualizarVisibilidadePersonagemProfessor,
    registrarIntervencoes, listarIntervencoesCampanha, listarIntervencoesPendentesDoTitular, confirmarIntervencoesAplicadas,
    listarSessoes, obterNotaSessaoProfessor, iniciarSessao, atualizarSessao,
    registrarCronicaColetiva, listarHistoricoProfessor,
    listarQuestsCampanha, obterNotaQuestProfessor, salvarQuestCampanha, registrarDevolutivaIndividual
  };
}
