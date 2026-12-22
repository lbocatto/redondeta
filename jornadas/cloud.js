import {initializeApp} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import * as A from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import * as D from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';
export async function connect(config,{$,say,openSheet,session}){
 const app=initializeApp(config),auth=A.getAuth(app),db=D.getFirestore(app);
 await A.setPersistence(auth,A.browserSessionPersistence);
 auth.languageCode='pt';
 const url=location.origin+location.pathname,form=$('login').querySelector('form');
 const link=location.href,finish=A.isSignInWithEmailLink(auth,link);
 $('google').hidden=!config.google;
 if(finish){history.replaceState(null,'',url);form.querySelector('button').textContent='Confirmar e-mail';$('google').hidden=true}
 form.onsubmit=async e=>{
 e.preventDefault();const b=form.querySelector('button'),email=form.querySelector('input').value.trim();b.disabled=true;
 try{
 if(finish){await A.signInWithEmailLink(auth,email,link);say('Conta confirmada.')}
 else{await A.sendSignInLinkToEmail(auth,email,{url,handleCodeInApp:true});say('Confira seu e-mail. Abra o link neste navegador.')}
 }catch{say(finish?'Confira o endereço ou solicite outro link em uma nova aba.':'Não foi possível enviar. Confira o endereço e a cota diária.')}
 finally{b.disabled=false}
 };
 $('google').onclick=async()=>{try{await A.signInWithPopup(auth,new A.GoogleAuthProvider())}catch{say('Acesso Google não concluído.')}};
 $('exit').onclick=async()=>{await A.signOut(auth);location.replace(url)};
 A.onAuthStateChanged(auth,user=>{
 session(null);$('rows').replaceChildren();$('who').textContent='';$('login').hidden=!!user;$('library').hidden=!user;
 if(!user)return;
 $('who').textContent=user.email;
 if(!user.emailVerified){say('Confirme seu e-mail para acessar as versões.');return}
 const versions=D.collection(db,'jornadas',user.uid,'versoes');
 async function refresh(){
 try{
 const list=await D.getDocsFromServer(D.query(versions,D.orderBy('data','desc'),D.limit(50)));
 if(auth.currentUser!==user)return;
 $('rows').textContent=list.empty?'Sua primeira versão aparecerá aqui.':'Até 50 versões recentes';
 for(const doc of list.docs){
 const item=doc.data(),b=document.createElement('button');
 b.style.display='block';b.textContent=item.nome+' · '+item.data.toDate().toLocaleString('pt-BR');
 b.onclick=async()=>{
 b.disabled=true;
 try{
 const parts=await D.getDocsFromServer(D.collection(doc.ref,'partes'));
 if(parts.size!==item.partes||auth.currentUser!==user)throw Error();
 const chunks=[];parts.forEach(x=>chunks[Number(x.id)]=x.data().texto);
 openSheet(JSON.parse(chunks.join('')));
 }catch{say('Não foi possível abrir a versão completa.')}finally{b.disabled=false}
 };
 $('rows').append(b)
 }
 }catch{say('Não foi possível consultar a biblioteca.')}
 }
 async function save(raw){
 if(!navigator.onLine)throw Error();
 const obj=JSON.parse(raw),id=obj.current.identidade;
 if(!obj.base||obj.rascunho_com_excedente||auth.currentUser!==user)throw Error();
 const chunks=[];
 for(let i=0;i<raw.length;){
 let end=Math.min(i+180000,raw.length);
 if(/[\uD800-\uDBFF]/.test(raw[end-1]))end--;
 chunks.push(raw.slice(i,end));i=end;
 }
 if(chunks.length>12)throw Error();
 const ref=D.doc(versions),batch=D.writeBatch(db);
 batch.set(ref,{nome:String(id.apelido||id.nome_completo||'Personagem').slice(0,120),data:D.serverTimestamp(),partes:chunks.length});
 chunks.forEach((texto,i)=>batch.set(D.doc(ref,'partes',String(i)),{texto}));
 await batch.commit()
 }
 session({save,refresh});refresh()
 });
}
