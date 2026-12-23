import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import * as A from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import * as D from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

const CHUNK_SIZE = 180000;
const MAX_VERSION_PARTS = 20;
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
  await A.setPersistence(auth, A.browserSessionPersistence);
  auth.languageCode = 'pt';

  const cleanUrl = location.origin + location.pathname;
  const currentHref = location.href;
  const isFinishingLink = A.isSignInWithEmailLink(auth, currentHref);
  if (isFinishingLink) history.replaceState(null, '', cleanUrl);

  callbacks.onInitAuthUI({
    isFinishingLink,
    googleEnabled: Boolean(config.google),
    sendEmailLink: async (email) => {
      if (isFinishingLink) {
        await A.signInWithEmailLink(auth, email, currentHref);
        return { finished: true, message: 'Conta confirmada com sucesso.' };
      }
      await A.sendSignInLinkToEmail(auth, email, { url: cleanUrl, handleCodeInApp: true });
      return { finished: false, message: 'Link enviado. Confira seu e-mail e abra o link neste mesmo navegador.' };
    },
    signInGoogle: async () => {
      await A.signInWithPopup(auth, new A.GoogleAuthProvider());
    },
    signOut: async () => {
      await A.signOut(auth);
      location.replace(cleanUrl);
    }
  });

  // Identificador incremental de sessao no modulo cloud: invalida imediatamente qualquer operacao pendente em troca/logout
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


    // Compatibilidade com as regras atuais de jornadas/{uid}/versoes.
    async function listCharacters(){
      assertSameUser();
      const snap=await D.getDocsFromServer(D.query(legacyCol,D.orderBy('data','desc'),D.limit(100)));
      assertSameUser();
      return {characters:[],legacy:snap.docs.map(d=>({id:d.id,nome:d.data().nome,data:d.data().data.toDate()}))};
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


      const chunks=splitUtf16Safe(JSON.stringify(packet));
      if(chunks.length>12) throw Error('Ficha grande demais para esta versão online. Baixe uma cópia privada para guardar suas mudanças.');
      const ref=D.doc(legacyCol), batch=D.writeBatch(db), id=packet.current.identidade;
      batch.set(ref,{nome:String(id.apelido||id.nome_completo||'Personagem').slice(0,120),data:D.serverTimestamp(),partes:chunks.length});
      chunks.forEach((texto,i)=>batch.set(D.doc(ref,'partes',String(i)),{texto}));
      assertSameUser();
      await batch.commit();
      assertSameUser();
      return {personagemId:charId,versaoId:ref.id,rascunho:!!packet.rascunho_com_excedente};
    }
    callbacks.onSessionChange({user,verified:true,email:user.email||'',sessionSeq:myCloudSeq,listCharacters,loadLegacyVersion,saveCharacter,deleteVersion});
  });
}
