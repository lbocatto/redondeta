// Redondeta v0.4.0-r2 — Pagina de recepcao e inscricao por convite seguro (convite.html#TOKEN)
import { config } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import * as A from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import * as D from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';
import { VELOCIDADES_MAP } from './projecao-campanha.js?v=040r2';
import { createCampanhasApi } from './campanhas-cloud.js?v=040r2';

const $ = (id) => document.getElementById(id);
const INVITE_STORAGE_KEY = 'redondeta_convite_pendente';
const PREF_KEY = 'redondeta-link-pref';

function showMsg(txt, kind = '') {
  const el = $('statusMsg');
  el.textContent = txt || '';
  el.className = 'msg' + (kind ? ' ' + kind : '');
  el.hidden = !txt;
}

function showAuthFailure(e) {
  const code = e?.code || '';
  const messages = {
    'auth/quota-exceeded': 'O limite de envios foi atingido. Entre com Google se o seu endereço for uma Conta Google ou aguarde a renovação da cota.',
    'auth/too-many-requests': 'Muitas tentativas. Aguarde antes de pedir outro link ou entre com Google.',
    'auth/invalid-email': 'Confira o endereço de e-mail.',
    'auth/network-request-failed': 'Verifique sua conexão e tente novamente.',
    'auth/popup-blocked': 'Permita pop-ups para este site ou abra a página diretamente no Chrome ou Safari.',
    'auth/popup-closed-by-user': 'A janela de login foi fechada antes da confirmação.',
    'auth/unauthorized-domain': 'Este endereço do site não está autorizado. Abra o convite em lbocatto.github.io.',
    'auth/invalid-action-code': 'Confira se usou o mesmo e-mail e se o link ainda é válido.',
    'auth/expired-action-code': 'O link expirou. Entre com Google ou peça outro link.',
    'auth/account-exists-with-different-credential': 'Entre pelo link do e-mail já cadastrado.'
  };
  showMsg((messages[code] || 'Não foi possível concluir o acesso. Confira a conexão e o método escolhido.') + (/^auth\/[a-z-]+$/.test(code) ? ` (${code})` : ''), 'err');
}

function getTokenFromHash() {
  const h = location.hash.replace(/^#/, '').trim().toLowerCase();
  if (/^[a-f0-9]{48}$/.test(h)) {
    try { sessionStorage.setItem(INVITE_STORAGE_KEY, h); } catch {}
    return h;
  }
  try {
    const saved = sessionStorage.getItem(INVITE_STORAGE_KEY) || '';
    if (/^[a-f0-9]{48}$/.test(saved)) return saved;
  } catch {}
  return '';
}

const token = getTokenFromHash();
const app = initializeApp(config);
const auth = A.getAuth(app);
const db = D.getFirestore(app);
const persist = (remember) => A.setPersistence(auth, remember ? A.browserLocalPersistence : A.browserSessionPersistence);
auth.languageCode = 'pt';

const cleanUrl = location.origin + location.pathname + (token ? '#' + token : '');
const currentHref = location.href;
const isFinishingLink = A.isSignInWithEmailLink(auth, currentHref);
if (isFinishingLink) {
  history.replaceState(null, '', cleanUrl);
  $('emailBtn').textContent = 'Confirmar meu e-mail';
  $('linkHint').textContent = 'Para confirmar o link, digite abaixo o mesmo e-mail que recebeu a mensagem.';
  try { $('remember').checked = Number(localStorage.getItem(PREF_KEY)) > Date.now(); localStorage.removeItem(PREF_KEY); } catch {}
  showMsg('Digite o mesmo e-mail usado para pedir o link e confirme para retomar o convite.');
}

let inviteData = null;

async function loadInvitePreview() {
  const card = $('inviteCard');
  card.replaceChildren();
  if (config.mesaAtiva === false) {
    card.append(document.createTextNode('O ambiente de campanhas está temporariamente pausado. Você pode continuar usando Minhas Jornadas normalmente.'));
    return null;
  }
  if (!token) {
    card.append(document.createTextNode('Link de convite ausente ou inválido. Peça um novo convite ao Professor-Mestre.'));
    return null;
  }
  try {
    const snap = await D.getDocFromServer(D.doc(db, 'convites', token));
    if (!snap.exists()) throw new Error('Convite indisponível, expirado ou revogado.');
    const d = snap.data();
    const exp = d.expiraEm && typeof d.expiraEm.toDate === 'function' ? d.expiraEm.toDate() : null;
    if (!d.ativo) throw new Error('Este convite foi revogado pelo Professor-Mestre.');
    if (exp && exp.getTime() <= Date.now()) throw new Error('Este convite expirou.');
    if (d.usosMaximos > 0 && d.usosAtuais >= d.usosMaximos) throw new Error('Este convite atingiu o limite de utilizações.');
    inviteData = d;

    if (d.capaThumb && /^data:image\/(png|jpeg|webp);base64,/i.test(d.capaThumb)) {
      const img = document.createElement('img'); img.className = 'cover'; img.src = d.capaThumb; img.alt = `Capa de ${d.nomeCampanha}`;
      card.append(img);
    }
    const h1 = document.createElement('h1'); h1.textContent = d.nomeCampanha || 'Campanha de Redondeta';
    const prof = document.createElement('p'); prof.textContent = `Professor-Mestre: ${d.professorNome || 'Professor-Mestre'} · ${VELOCIDADES_MAP[d.velocidade] || 'Natural'}`;
    const desc = document.createElement('p'); desc.textContent = d.descricaoCampanha || '';
    const ori = document.createElement('p'); ori.style.color = 'var(--ink-soft)'; ori.textContent = d.orientacoes || '';
    const cta = document.createElement('button'); cta.type = 'button'; cta.className = 'primary'; cta.textContent = '🧭 Entrar nesta campanha';
    cta.onclick = () => {
      const target = auth.currentUser && auth.currentUser.emailVerified ? $('joinStep') : $('authStep');
      target.hidden = false;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    card.append(h1, prof, desc, ori, cta);
    $('btnCriarNova').hidden = d.permiteNovas === false;
    return d;
  } catch (e) {
    card.append(document.createTextNode((e && e.message) || 'Convite indisponível, expirado ou revogado.'));
    return null;
  }
}

$('googleBtn').onclick = async () => {
  $('googleBtn').disabled = true;
  try {
    const provider = new A.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    await persist($('remember').checked);
    await A.signInWithPopup(auth, provider);
    showMsg('Conta conectada! Escolha sua personagem abaixo.', 'ok');
  } catch (e) { showAuthFailure(e); }
  finally { $('googleBtn').disabled = false; }
};

$('loginForm').onsubmit = async (ev) => {
  ev.preventDefault();
  const btn = $('emailBtn'), gBtn = $('googleBtn');
  if (btn.disabled) return;
  const email = $('emailInp').value.trim();
  btn.disabled = gBtn.disabled = true;
  let sent = false;
  try {
    const keep = $('remember').checked;
    if (isFinishingLink) {
      await persist(keep);
      await A.signInWithEmailLink(auth, email, currentHref);
      showMsg('Conta confirmada! Escolha sua personagem abaixo.', 'ok');
    } else {
      await A.sendSignInLinkToEmail(auth, email, { url: cleanUrl, handleCodeInApp: true });
      sent = true;
      try { if (keep) localStorage.setItem(PREF_KEY, String(Date.now() + 900000)); else localStorage.removeItem(PREF_KEY); } catch {}
      showMsg('Link de acesso enviado para seu e-mail. Abra-o neste mesmo navegador para retomar o convite.', 'ok');
    }
  } catch (e) { showAuthFailure(e); }
  finally {
    gBtn.disabled = false;
    if (sent) { btn.textContent = 'Link enviado'; setTimeout(() => { btn.disabled = false; btn.textContent = 'Receber outro link'; }, 60000); }
    else btn.disabled = false;
  }
};

await loadInvitePreview();

A.onAuthStateChanged(auth, async (user) => {
  if (!inviteData) return;
  if (!user || !user.emailVerified) { $('authStep').hidden = false; $('joinStep').hidden = true; return; }
  $('authStep').hidden = true; $('joinStep').hidden = false;

  const uid = user.uid;
  const sel = $('charSelect');
  sel.replaceChildren();
  const charsSnap = await D.getDocsFromServer(D.query(D.collection(db, 'jornadas', uid, 'personagens'), D.orderBy('atualizadoEm', 'desc'), D.limit(50)));
  const chars = charsSnap.docs.map(s => ({ ...s.data(), personagemId: s.id }));
  if (!chars.length) {
    const o = document.createElement('option'); o.value = ''; o.textContent = 'Nenhuma personagem salva ainda — crie uma acima e volte aqui';
    sel.append(o);
  } else {
    for (const c of chars) {
      const o = document.createElement('option'); o.value = c.personagemId;
      o.textContent = `${c.nome}${c.especie ? ' · ' + c.especie : ''}`;
      sel.append(o);
    }
  }

  $('joinForm').onsubmit = async (ev) => {
    ev.preventDefault();
    if (!$('consentCheck').checked) return;
    const chosen = chars.find(c => c.personagemId === sel.value);
    if (!chosen) { showMsg('Crie e salve uma personagem em Minhas Jornadas antes de vincular.', 'err'); return; }
    $('confirmJoinBtn').disabled = true;
    try {
      const campApi = createCampanhasApi({
        db, D, uid,
        assertSameUser: () => { if (!auth.currentUser || auth.currentUser.uid !== uid || !auth.currentUser.emailVerified) { const e = new Error('Sessão encerrada.'); e.code = 'SESSION_CHANGED'; throw e; } },
        isSessionChangedError: (e) => Boolean(e && e.code === 'SESSION_CHANGED')
      });
      const res = await campApi.aceitarConviteComPersonagem(token, {
        nomePublico: $('nomePublico').value, personagemId: chosen.personagemId, projecao: chosen, fallbackCard: chosen
      });
      try { sessionStorage.removeItem(INVITE_STORAGE_KEY); } catch {}
      showMsg(
        res.estado === 'solicitada'
          ? `Solicitação enviada para "${res.nomeCampanha}"! Aguarde a aprovação do Professor-Mestre.`
          : `Participação confirmada em "${res.nomeCampanha}"! Redirecionando para Minhas Campanhas…`,
        'ok'
      );
      setTimeout(() => { location.href = './#campanhas'; }, 1600);
    } catch (e) { showMsg((e && e.message) || 'Não foi possível concluir a inscrição.', 'err'); }
    finally { $('confirmJoinBtn').disabled = false; }
  };
});
