const $=id=>document.getElementById(id),say=t=>$('msg').textContent=t;
let frame,pending,account,busy=false;
function openSheet(data){
 if(frame)return;
 say('');$('result').textContent='';$('home').hidden=true;$('session').hidden=false;
 pending=data;frame=document.createElement('iframe');frame.title='MAP 15';frame.sandbox='allow-scripts allow-modals allow-downloads';frame.src='mapa.html';$('session').append(frame);
 $('save').disabled=true;
}
$('nova').onclick=()=>openSheet(null);
$('abrir').onclick=()=>$('file').click();
$('file').onchange=async e=>{
 const f=e.target.files[0];if(!f)return;e.target.value='';
 try{if(f.size>15000000)throw Error();const obj=JSON.parse(await f.text());if(!obj?.current?.identidade&&!obj?.identidade)throw Error();openSheet(obj)}
 catch{say('Selecione um JSON de personagem de até 15 MB.')}
};
$('back').onclick=()=>{
 if(busy||!confirm('Voltar às jornadas? Edições que ainda não salvou serão perdidas.'))return;
 frame.remove();frame=null;pending=null;$('session').hidden=true;$('home').hidden=false;
};
const send=(type,data)=>frame.contentWindow.postMessage({type,data},'*');
window.addEventListener('message',async e=>{
 if(!frame||e.source!==frame.contentWindow||e.origin!=='null')return;
 const {type,data}=e.data||{};
 if(type==='ready'&&pending){send('load',pending);pending=null;return}
 if(type==='ready'||type==='loaded')$('save').disabled=false;
 if(type==='invalid'){$('result').textContent='Confira o arquivo ou os pontos excedentes.';busy=false;$('save').disabled=false}
 if(type==='packet'&&busy&&account){
 try{await account.save(data);$('result').textContent='Versão salva.';account.refresh()}
 catch{$('result').textContent='Gravação não confirmada. Baixe uma cópia pelo menu Ficha.'}
 finally{busy=false;$('save').disabled=false}
 }
});
$('save').onclick=()=>{if(account&&!busy){busy=true;$('save').disabled=true;$('result').textContent='Salvando…';send('export')}};
import('./config.js').then(async({config})=>{
 if(config){const {connect}=await import('./cloud.js');await connect(config,{$,say,openSheet,session:a=>{account=a;$('save').hidden=!a}})}
}).catch(()=>say('Acesso online indisponível. Você pode usar a ficha local.'));
