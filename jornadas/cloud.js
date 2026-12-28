import {serializar} from './leitura.js?v=040r2';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import * as A from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import * as D from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

const CHUNK_SIZE = 180000;
const MAX_VERSION_PARTS_V2 = 20;
const MAX_VERSION_PARTS_V1 = 12;
const MAX_MEDIA_PARTS = 6;
const MAX_UNIQUE_MEDIAS = 40;
const MEDIA_MIN_CHARS = 4096;
const MAX_THUMB_CHARS = 24000;
const MEDIA_REF_KEY = '$redondeta_midia';

function createSessionChangedError() {
  const err = new Error('A sessão foi encerrada ou trocada. Entre novamente na sua conta.');
  err.code = 'SESSION_CHANGED';
  return err;
}

function isSessionChangedError(err) {
  return Boolean(err && err.code === 'SESSION_CHANGED');
}

function isPermissionDeniedError(err) {
  const code = String((err && err.code) || '').toLowerCase();
  const msg = String((err && err.message) || '').toLowerCase();
  return code === 'permission-denied' || code.endsWith('/permission-denied') || msg.includes('missing or insufficient permissions');
}

function safeId(raw, prefix = 'per') {
  const clean = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 56);
  if (clean.length >= 8) return clean;
  const rnd = (globalThis.crypto && crypto.randomUUID)
    ? crypto.randomUUID().replace(/-/g, '')
    : (Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
  return `${prefix}-${rnd}`.slice(0, 48);
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function splitUtf16Safe(str, chunkSize = CHUNK_SIZE) {
  const chunks = [];
  for (let i = 0; i < str.length; ) {
    let end = Math.min(i + chunkSize, str.length);
    if (end < str.length && /[\uD800-\uDBFF]/.test(str[end - 1])) end--;
    chunks.push(str.slice(i, end));
    i = end;
  }
  return chunks;
}

function formatBytesBR(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(2).replace('.', ',') + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}

function getPortraitCandidate(packet) {
  const cur = packet && packet.current;
  if (!cur) return '';
  if (cur.controle && cur.controle.retrato) return cur.controle.retrato;
  const gal = (cur.ficha_normalizada && cur.ficha_normalizada.galeria) || [];
  const main = gal.find(g => g && !(g.arquivamento && g.arquivamento.arquivado) && g.principal && g.src)
    || gal.find(g => g && !(g.arquivamento && g.arquivamento.arquivado) && g.src);
  return main ? main.src : '';
}

async function buildTinyThumbnail(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return '';
  if (dataUrl.length <= MAX_THUMB_CHARS) return dataUrl;
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = dataUrl;
    });
    const w = img.naturalWidth || 1;
    const h = img.naturalHeight || 1;
    const ratio = Math.min(1, 144 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * ratio));
    c.height = Math.max(1, Math.round(h * ratio));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const webp = c.toDataURL('image/webp', 0.72);
    const out = (webp && webp.startsWith('data:image/webp')) ? webp : c.toDataURL('image/jpeg', 0.72);
    return out.length <= MAX_THUMB_CHARS ? out : '';
  } catch {
    return '';
  }
}

async function extractDeduplicatedMedias(packet) {
  const mediaMap = new Map();
  async function walk(node) {
    if (typeof node === 'string') {
      if (node.length >= MEDIA_MIN_CHARS && node.startsWith('data:image/')) {
        const hash = await sha256Hex(node);
        if (!mediaMap.has(hash)) {
          const mimeMatch = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(node);
          mediaMap.set(hash, {
            hash,
            dataUrl: node,
            mime: mimeMatch ? mimeMatch[1].toLowerCase() : 'image/webp',
            bytes: node.length
          });
        }
        return { [MEDIA_REF_KEY]: hash };
      }
      return node;
    }
    if (Array.isArray(node)) {
      const arr = new Array(node.length);
      for (let i = 0; i < node.length; i++) arr[i] = await walk(node[i]);
      return arr;
    }
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = await walk(v);
      return out;
    }
    return node;
  }
  const stripped = await walk(packet);
  return { stripped, mediaMap };
}

function hydrateDeduplicatedMedias(node, resolvedMap) {
  if (Array.isArray(node)) return node.map(x => hydrateDeduplicatedMedias(x, resolvedMap));
  if (node && typeof node === 'object') {
    const keys = Object.keys(node);
    if (keys.length === 1 && keys[0] === MEDIA_REF_KEY && typeof node[MEDIA_REF_KEY] === 'string') {
      return resolvedMap.get(node[MEDIA_REF_KEY]) || '';
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = hydrateDeduplicatedMedias(v, resolvedMap);
    return out;
  }
  return node;
}

function collectMediaHashes(node, out = new Set()) {
  if (Array.isArray(node)) {
    for (const x of node) collectMediaHashes(x, out);
  } else if (node && typeof node === 'object') {
    const keys = Object.keys(node);
    if (keys.length === 1 && keys[0] === MEDIA_REF_KEY && typeof node[MEDIA_REF_KEY] === 'string') {
      out.add(node[MEDIA_REF_KEY]);
    } else {
      for (const v of Object.values(node)) collectMediaHashes(v, out);
    }
  }
  return out;
}

export async function connect(config, callbacks) {
  const app = initializeApp(config);
  const auth = A.getAuth(app);
  const db = D.getFirestore(app);
  const persist = remember => A.setPersistence(auth, remember ? A.browserLocalPersistence : A.browserSessionPersistence);
  auth.languageCode = 'pt';

  const cleanUrl = location.origin + location.pathname;
  const currentHref = location.href;
  const isFinishingLink = A.isSignInWithEmailLink(auth, currentHref);
  if (isFinishingLink) history.replaceState(null, '', cleanUrl);

  callbacks.onInitAuthUI({
    isFinishingLink,
    googleEnabled: true,
    useSessionOnly:()=>persist(false),
    sendEmailLink: async (email,remember) => {
      if (isFinishingLink) {
        await persist(remember);
        await A.signInWithEmailLink(auth, email, currentHref);
        return { finished: true, message: 'Conta confirmada com sucesso.' };
      }
      await A.sendSignInLinkToEmail(auth, email, { url: cleanUrl, handleCodeInApp: true });
      return { finished: false, message: 'Link enviado. Confira seu e-mail e abra o link neste mesmo navegador.' };
    },
    signInGoogle: async (remember) => {
      const provider=new A.GoogleAuthProvider();
      provider.setCustomParameters({prompt:'select_account'});
      await persist(remember);
      await A.signInWithPopup(auth,provider);
    },
    signOut: async () => {
      await A.signOut(auth);
      location.replace(cleanUrl);
    }
  });

  let cloudSessionSeq = 0;
  let activeUid = null;
  let knownMediaHashes = new Set();
  let mediaDataCache = new Map();

  A.onAuthStateChanged(auth, (user) => {
    const myCloudSeq = ++cloudSessionSeq;
    activeUid = user ? user.uid : null;
    knownMediaHashes = new Set();
    mediaDataCache = new Map();

    if (!user) {
      callbacks.onSessionChange(null);
      return;
    }
    if (!user.emailVerified) {
      callbacks.onSessionChange({ user, verified: false, email: user.email || '', sessionSeq: myCloudSeq });
      return;
    }

    const uid = user.uid;
    const charsCol = D.collection(db, 'jornadas', uid, 'personagens');
    const mediasCol = D.collection(db, 'jornadas', uid, 'midias');
    const legacyCol = D.collection(db, 'jornadas', uid, 'versoes');

    // Modo dual automatico: usa v2 (biblioteca visual + deduplicacao) quando as regras v2 estao ativas,
    // ou cai graciosamente para v1 (compatibilidade com e4a2064) se v2 ainda retornar permission-denied ou config.storageMode==='v1'.
    let detectedStorageMode = config.storageMode === 'v1' ? 'v1' : 'v2';

    function assertSameUser() {
      if (
        cloudSessionSeq !== myCloudSeq ||
        !auth.currentUser ||
        auth.currentUser.uid !== uid ||
        activeUid !== uid ||
        !auth.currentUser.emailVerified
      ) {
        throw createSessionChangedError();
      }
    }

    async function ensureMediaUploaded(mediaEntry) {
      assertSameUser();
      if (knownMediaHashes.has(mediaEntry.hash)) return false;
      const mRef = D.doc(mediasCol, mediaEntry.hash);
      const existing = await D.getDocFromServer(mRef);
      assertSameUser();
      if (existing.exists()) {
        knownMediaHashes.add(mediaEntry.hash);
        mediaDataCache.set(mediaEntry.hash, mediaEntry.dataUrl);
        return false;
      }
      const chunks = splitUtf16Safe(mediaEntry.dataUrl, CHUNK_SIZE);
      if (chunks.length > MAX_MEDIA_PARTS) {
        throw new Error(`Uma imagem excede o limite de armazenamento (${formatBytesBR(mediaEntry.bytes)}). Troque por uma imagem menor ou baixe a cópia privada.`);
      }
      const batch = D.writeBatch(db);
      batch.set(mRef, {
        mime: mediaEntry.mime.slice(0, 40),
        bytes: mediaEntry.bytes,
        partes: chunks.length,
        criadoEm: D.serverTimestamp()
      });
      chunks.forEach((texto, idx) => {
        batch.set(D.doc(mRef, 'partes', String(idx)), { texto });
      });
      try {
        await batch.commit();
        assertSameUser();
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
        assertSameUser();
        const verify = await D.getDocFromServer(mRef);
        assertSameUser();
        if (!verify.exists()) throw err;
      }
      assertSameUser();
      knownMediaHashes.add(mediaEntry.hash);
      mediaDataCache.set(mediaEntry.hash, mediaEntry.dataUrl);
      return true;
    }

    async function loadMediaByHash(hash) {
      assertSameUser();
      if (mediaDataCache.has(hash)) return mediaDataCache.get(hash);
      const mRef = D.doc(mediasCol, hash);
      const mDoc = await D.getDocFromServer(mRef);
      assertSameUser();
      if (!mDoc.exists()) return '';
      const meta = mDoc.data();
      const partsSnap = await D.getDocsFromServer(D.collection(mRef, 'partes'));
      assertSameUser();
      if (partsSnap.size !== meta.partes) {
        throw new Error('Uma imagem da personagem está incompleta no armazenamento.');
      }
      const arr = new Array(meta.partes);
      partsSnap.forEach(p => { arr[Number(p.id)] = p.data().texto; });
      const dataUrl = arr.join('');
      assertSameUser();
      mediaDataCache.set(hash, dataUrl);
      knownMediaHashes.add(hash);
      return dataUrl;
    }

    async function listLegacyOnly() {
      assertSameUser();
      const legSnap = await D.getDocsFromServer(D.query(legacyCol, D.orderBy('data', 'desc'), D.limit(100)));
      assertSameUser();
      return legSnap.docs.map(docSnap => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          nome: d.nome || 'Personagem',
          partes: d.partes || 1,
          data: d.data && d.data.toDate ? d.data.toDate() : new Date()
        };
      });
    }

    async function listCharacters() {
      assertSameUser();
      let characters = [];
      if (detectedStorageMode === 'v2') {
        try {
          const snap = await D.getDocsFromServer(D.query(charsCol, D.orderBy('atualizadoEm', 'desc'), D.limit(100)));
          assertSameUser();
          characters = snap.docs.map(docSnap => {
            const d = docSnap.data();
            return {
              personagemId: docSnap.id,
              nome: d.nome || 'Personagem sem nome',
              especie: d.especie || '',
              povo: d.povo || '',
              familia: d.familia || '',
              papelSocial: d.papelSocial || '',
              nivel: typeof d.nivel === 'number' ? d.nivel : null,
              narrativo: Boolean(d.narrativo),
              retratoThumb: d.retratoThumb || '',
              totalVersoes: Number(d.totalVersoes) || 1,
              ultimaVersaoId: d.ultimaVersaoId || '',
              temRascunhoExcedente: Boolean(d.temRascunhoExcedente),
              arquivada: Boolean(d.arquivada),
              campanhaId: d.campanhaId || '',
              campanhaNome: d.campanhaNome || '',
              atualizadoEm: d.atualizadoEm && d.atualizadoEm.toDate ? d.atualizadoEm.toDate() : new Date()
            };
          });
        } catch (err) {
          if (isSessionChangedError(err)) throw err;
          if (isPermissionDeniedError(err)) {
            detectedStorageMode = 'v1';
          } else {
            throw err;
          }
        }
      }

      let legacy = [];
      try {
        legacy = await listLegacyOnly();
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
        assertSameUser();
        if (detectedStorageMode === 'v1') throw err;
        legacy = [];
      }
      assertSameUser();
      return { characters, legacy, storageMode: detectedStorageMode };
    }

    async function listVersions(charId) {
      assertSameUser();
      const verCol = D.collection(db, 'jornadas', uid, 'personagens', charId, 'versoes');
      const snap = await D.getDocsFromServer(D.query(verCol, D.orderBy('data', 'desc'), D.limit(50)));
      assertSameUser();
      const out = snap.docs.map(docSnap => {
        const d = docSnap.data();
        return {
          versaoId: docSnap.id,
          personagemId: charId,
          numero: Number(d.numero) || 1,
          versaoAnteriorId: d.versaoAnteriorId || '',
          nome: d.nome || 'Personagem',
          rascunho: Boolean(d.rascunho),
          bytesTotal: Number(d.bytesTotal) || 0,
          partes: Number(d.partes) || 1,
          midiasQtd: Number(d.midiasQtd) || 0,
          data: d.data && d.data.toDate ? d.data.toDate() : new Date()
        };
      });
      assertSameUser();
      return out;
    }

    async function loadVersion(charId, versionId) {
      assertSameUser();
      const verRef = D.doc(db, 'jornadas', uid, 'personagens', charId, 'versoes', versionId);
      const verSnap = await D.getDocFromServer(verRef);
      assertSameUser();
      if (!verSnap.exists()) throw new Error('Versão não encontrada na sua conta.');
      const meta = verSnap.data();
      const partsSnap = await D.getDocsFromServer(D.collection(verRef, 'partes'));
      assertSameUser();
      if (partsSnap.size !== meta.partes) {
        throw new Error('Esta versão está com fragmentos incompletos. Tente abrir uma versão anterior no histórico.');
      }
      const chunks = new Array(meta.partes);
      partsSnap.forEach(p => { chunks[Number(p.id)] = p.data().texto; });
      const rawStripped = chunks.join('');
      if (meta.sha256) {
        const actualHash = await sha256Hex(rawStripped);
        assertSameUser();
        if (actualHash !== meta.sha256) throw new Error('Falha na verificação de integridade desta versão.');
      }
      const strippedObj = JSON.parse(rawStripped);
      const hashes = collectMediaHashes(strippedObj);
      const resolvedMap = new Map();
      for (const h of hashes) {
        assertSameUser();
        resolvedMap.set(h, await loadMediaByHash(h));
      }
      const packet = hydrateDeduplicatedMedias(strippedObj, resolvedMap);
      assertSameUser();
      return { packet, meta };
    }

    async function removeRevision(card, version, other) {
      assertSameUser();
      const ref=D.doc(charsCol,card.personagemId);
      const versions=D.collection(ref,'versoes');
      const target=D.doc(versions,version.versaoId);
      await D.runTransaction(db,async tx=>{
        assertSameUser();
        const a=await tx.get(ref), b=await tx.get(target);
        if(!a.exists() || !b.exists() || a.data().ultimaVersaoId!==card.ultimaVersaoId || a.data().totalVersoes!==card.totalVersoes)throw Error('Atualize a biblioteca antes de excluir.');
        const changes={totalVersoes:card.totalVersoes-1,atualizadoEm:D.serverTimestamp()};
        if(card.ultimaVersaoId===version.versaoId && changes.totalVersoes>0){
          if(!other)throw Error('Atualize o histórico.');
          const prev=await tx.get(D.doc(versions,other.versaoId));
          if(!prev.exists())throw Error('Atualize o histórico.');
          const r=prev.data().resumo||{};
          Object.assign(changes,{nome:prev.data().nome,especie:r.especie||'',povo:r.povo||'',familia:r.familia||'',papelSocial:r.papelSocial||'',nivel:r.nivel??null,narrativo:!!r.narrativo,retratoHash:r.retratoHash||'',retratoThumb:r.retratoThumb||'',ultimaVersaoId:other.versaoId,temRascunhoExcedente:!!prev.data().rascunho});
        }
        assertSameUser();
        if(card.ultimaVersaoId===version.versaoId){
          const link=(await tx.get(linkRef(card.personagemId))).data();assertSameUser();
          if(link)apagarLink(tx,card.personagemId,link.token);
        }
        for(let i=0;i<b.data().partes;i++)tx.delete(D.doc(target,'partes',String(i)));
        tx.delete(target);
        if(changes.totalVersoes===0)tx.delete(ref);else tx.update(ref,changes);
      });
      assertSameUser();
    }

    async function deleteVersion(id) {
      assertSameUser();
      const ref = D.doc(legacyCol, id);
      const snap = await D.getDocFromServer(ref);
      assertSameUser();
      if (!snap.exists()) return;
      const count = snap.data().partes;
      if (!Number.isInteger(count) || count < 1 || count > 12) throw Error();
      const batch = D.writeBatch(db);
      for (let i=0; i<count; i++) batch.delete(D.doc(ref,'partes',String(i)));
      batch.delete(ref);
      await batch.commit();
      assertSameUser();
    }

    async function loadLegacyVersion(legacyId) {
      assertSameUser();
      const legRef = D.doc(legacyCol, legacyId);
      const legSnap = await D.getDocFromServer(legRef);
      assertSameUser();
      if (!legSnap.exists()) throw new Error('Versão anterior não encontrada.');
      const meta = legSnap.data();
      const partsSnap = await D.getDocsFromServer(D.collection(legRef, 'partes'));
      assertSameUser();
      if (partsSnap.size !== meta.partes) throw new Error('Versão anterior incompleta.');
      const chunks = new Array(meta.partes);
      partsSnap.forEach(p => { chunks[Number(p.id)] = p.data().texto; });
      const parsed = JSON.parse(chunks.join(''));
      assertSameUser();
      return parsed;
    }

    async function saveCharacterLegacyV1(packet, charId) {
      assertSameUser();
      const raw = JSON.stringify(packet);
      const chunks = splitUtf16Safe(raw, CHUNK_SIZE);
      if (chunks.length > MAX_VERSION_PARTS_V1) {
        throw new Error('Ficha grande demais para o modo anterior de armazenamento (limite 12 fragmentos). Baixe uma cópia privada para guardar tudo.');
      }
      const ref = D.doc(legacyCol);
      const batch = D.writeBatch(db);
      const id = packet.current.identidade || {};
      batch.set(ref, {
        nome: String(id.apelido || id.nome_completo || 'Personagem').slice(0, 120),
        data: D.serverTimestamp(),
        partes: chunks.length
      });
      chunks.forEach((texto, i) => batch.set(D.doc(ref, 'partes', String(i)), { texto }));
      assertSameUser();
      await batch.commit();
      assertSameUser();
      return {
        personagemId: charId,
        versaoId: ref.id,
        versaoNumero: null,
        houveConcorrencia: false,
        rascunho: Boolean(packet.rascunho_com_excedente),
        storageMode: 'v1'
      };
    }


    const linkRef=id=>D.doc(db,'jornadas',uid,'links',id);
    const ownerRef=t=>D.doc(db,'donosLeitura',t);
    const publicRef=t=>D.doc(db,'leituras',t);
    async function consultarLink(id){
      assertSameUser();const snap=await D.getDocFromServer(linkRef(id));assertSameUser();return snap.data()||null;
    }
    function apagarLink(tx,id,t){
      tx.delete(linkRef(id));tx.delete(publicRef(t));
    }
    async function mudarLink(id,version,anterior,opcoes,view){
      assertSameUser();
      const token=anterior||Array.from(crypto.getRandomValues(new Uint8Array(24)),n=>n.toString(16).padStart(2,'0')).join('');
      const result=await D.runTransaction(db,async tx=>{
        const old=(await tx.get(linkRef(id))).data();
        const card=(await tx.get(D.doc(charsCol,id))).data();assertSameUser();
        if((old?.token||'')!==anterior||!card)throw Error('Reabra o painel para atualizar o link.');
        if(!opcoes){if(old)apagarLink(tx,id,token);return null}
        if(card.ultimaVersaoId!==version)throw Error('Abra a versão mais recente para compartilhar.');
        const texto=serializar(view,opcoes);
        if(!old)tx.set(ownerRef(token),{uid,cid:id});
        tx.set(linkRef(id),{token,opcoes});tx.set(publicRef(token),{texto,version});
        return {token,opcoes};
      });assertSameUser();return result;
    }
    async function saveCharacter(packet, contexto = {}) {
      assertSameUser();
      if (!navigator.onLine) {
        throw new Error('Sem conexão com a internet. Baixe uma cópia privada para não perder suas edições.');
      }
      if (!packet || !packet.base || !packet.current || !packet.current.identidade) {
        throw new Error('Os dados da personagem estão incompletos para salvamento.');
      }

      const extId = packet.current.extensoes_map && packet.current.extensoes_map.registro_biblioteca_id;
      const charId = safeId(contexto.personagemId || extId, 'per');
      if (!packet.current.extensoes_map) packet.current.extensoes_map = {};
      packet.current.extensoes_map.registro_biblioteca_id = charId;

      if (detectedStorageMode === 'v1') {
        return await saveCharacterLegacyV1(packet, charId);
      }

      const { stripped, mediaMap } = await extractDeduplicatedMedias(packet);
      assertSameUser();
      if (mediaMap.size > MAX_UNIQUE_MEDIAS) {
        throw new Error(`Esta ficha reúne ${mediaMap.size} imagens únicas (limite atual: ${MAX_UNIQUE_MEDIAS}). Remova ou arquive imagens excedentes, ou baixe a cópia privada.`);
      }

      const rawStripped = JSON.stringify(stripped);
      const chunks = splitUtf16Safe(rawStripped, CHUNK_SIZE);
      if (chunks.length > MAX_VERSION_PARTS_V2) {
        throw new Error(`O texto da ficha ficou grande demais (${formatBytesBR(rawStripped.length)}). Baixe uma cópia privada pelo menu Ficha para guardar tudo com segurança.`);
      }

      try {
        for (const mEntry of mediaMap.values()) {
          assertSameUser();
          await ensureMediaUploaded(mEntry);
        }

        const contentHash = await sha256Hex(rawStripped);
        const portraitSrc = getPortraitCandidate(packet);
        const retratoThumb = portraitSrc ? await buildTinyThumbnail(portraitSrc) : '';
        const retratoHash = (portraitSrc && portraitSrc.length >= MEDIA_MIN_CHARS && portraitSrc.startsWith('data:image/'))
          ? await sha256Hex(portraitSrc)
          : '';
        assertSameUser();

        const id = packet.current.identidade || {};
        const nome = String(contexto.apelido || id.apelido || id.nome_completo || 'Personagem sem nome').slice(0, 120);
        const rascunho = Boolean(packet.rascunho_com_excedente);
        const expectedBaseVersionId = typeof contexto.versaoBaseId === 'string' ? contexto.versaoBaseId : '';

        const charRef = D.doc(charsCol, charId);
        const verCol = D.collection(charRef, 'versoes');

        const txResult = await D.runTransaction(db, async (tx) => {
          assertSameUser();
          const prevCharSnap = await tx.get(charRef);
          assertSameUser();
          const link=(await tx.get(linkRef(charId))).data();assertSameUser();
          const prevData = prevCharSnap.exists() ? prevCharSnap.data() : null;
          const prevTotal = prevData ? (Number(prevData.totalVersoes) || 0) : 0;
          const nextNum = prevTotal + 1;
          const versaoAnteriorId = prevData ? String(prevData.ultimaVersaoId || '') : '';
          const houveConcorrencia = Boolean(expectedBaseVersionId && prevData && versaoAnteriorId && versaoAnteriorId !== expectedBaseVersionId);

          const verRef = D.doc(verCol);
          if(link){
            let texto;
            try{texto=serializar(contexto.leitura,link.opcoes)}catch{}
            if(texto)tx.set(publicRef(link.token),{texto,version:verRef.id});
            else apagarLink(tx,charId,link.token);
          }
          const verId = verRef.id;

          const resumo = {
            nome,
            especie: String(contexto.especie || id.especie || '').slice(0, 80),
            povo: String(contexto.povo || '').slice(0, 80),
            familia: String(contexto.familia || '').slice(0, 80),
            papelSocial: String(contexto.papelSocial || id.papel_social || '').slice(0, 120),
            nivel: (typeof contexto.nivel === 'number' && Number.isInteger(contexto.nivel)) ? contexto.nivel : null,
            narrativo: Boolean(contexto.narrativo),
            retratoHash,
            retratoThumb,
          };
          tx.set(charRef, { personagemId:charId,...resumo,
            totalVersoes: nextNum,
            ultimaVersaoId: verId,
            temRascunhoExcedente: rascunho,
            arquivada: prevData ? Boolean(prevData.arquivada) : false,
            campanhaId: prevData ? String(prevData.campanhaId || '') : '',
            campanhaNome: prevData ? String(prevData.campanhaNome || '') : '',
            criadoEm: prevData ? prevData.criadoEm : D.serverTimestamp(),
            atualizadoEm: D.serverTimestamp()
          });

          tx.set(verRef, { resumo,
            versaoId: verId,
            personagemId: charId,
            numero: nextNum,
            versaoAnteriorId,
            nome,
            rascunho,
            bytesTotal: rawStripped.length,
            partes: chunks.length,
            midiasQtd: mediaMap.size,
            sha256: contentHash,
            data: D.serverTimestamp()
          });

          chunks.forEach((texto, idx) => {
            tx.set(D.doc(verRef, 'partes', String(idx)), { texto });
          });

          return { verId, nextNum, versaoAnteriorId, houveConcorrencia };
        });

        assertSameUser();
        return {
          personagemId: charId,
          versaoId: txResult.verId,
          versaoNumero: txResult.nextNum,
          versaoAnteriorId: txResult.versaoAnteriorId,
          houveConcorrencia: txResult.houveConcorrencia,
          rascunho,
          bytesTexto: rawStripped.length,
          midiasUnicas: mediaMap.size,
          storageMode: 'v2'
        };
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
        if (isPermissionDeniedError(err)) {
          detectedStorageMode = 'v1';
          return await saveCharacterLegacyV1(packet, charId);
        }
        throw err;
      }
    }

    async function duplicateCharacter(sourceCharId, sourceVersionId) {
      assertSameUser();
      const { packet } = await loadVersion(sourceCharId, sourceVersionId);
      assertSameUser();
      const cloned = structuredClone(packet);
      const newId = safeId('', 'per');
      const id = cloned.current.identidade || {};
      const baseName = String(id.apelido || id.nome_completo || 'Personagem').trim();
      id.apelido = `${baseName} (cópia)`.slice(0, 120);
      if (id.nome_completo) id.nome_completo = `${id.nome_completo} (cópia)`.slice(0, 120);
      if (!cloned.current.extensoes_map) cloned.current.extensoes_map = {};
      cloned.current.extensoes_map.registro_biblioteca_id = newId;
      const saved = await saveCharacter(cloned, { personagemId: newId, apelido: id.apelido });
      assertSameUser();
      return saved;
    }

    async function setArchived(charId, arquivada) {
      assertSameUser();
      const charRef = D.doc(charsCol, charId);
      await D.updateDoc(charRef, { arquivada: Boolean(arquivada), atualizadoEm: D.serverTimestamp() });
      assertSameUser();
    }

    async function consultarPapelUsuario() {
      assertSameUser();
      try {
        const snap = await D.getDocFromServer(D.doc(db, 'papeis', uid));
        assertSameUser();
        if (!snap.exists()) return { professorMestre: false, mestrinho: false, ativo: false, nomePublico: '' };
        const d = snap.data() || {};
        return {
          professorMestre: Boolean(d.ativo && d.professorMestre),
          mestrinho: Boolean(d.ativo && d.mestrinho),
          ativo: Boolean(d.ativo),
          nomePublico: typeof d.nomePublico === 'string' ? d.nomePublico.slice(0, 80) : ''
        };
      } catch (err) {
        if (isSessionChangedError(err)) throw err;
        return { professorMestre: false, mestrinho: false, ativo: false, nomePublico: '' };
      }
    }

    const sessionApi = {
      user, uid, db, auth, D,
      verified: true, email: user.email || '', sessionSeq: myCloudSeq,
      assertSameUser, isSessionChangedError, buildTinyThumbnail,
      consultarPapelUsuario,
      listCharacters, listVersions, loadVersion, loadLegacyVersion, deleteVersion, removeRevision,
      consultarLink, mudarLink, saveCharacter, duplicateCharacter, setArchived
    };
    callbacks.onSessionChange(sessionApi);
  });
}
