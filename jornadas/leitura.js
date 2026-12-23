export const areas={ficha:'Ficha',bolsa:'Bolsa e Saberes',percurso:'Percurso',diario:'Diário'};
export function serializar(view,opts){
 if(!view?.nome||view.erro)throw Error(view?.erro||'Revise as permissões da ficha.');
 const o={nome:view.nome};
 for(const k of Object.keys(areas))if(opts.includes(k))o[k]=view[k];
 if(opts.includes('retrato')&&view.retrato)o.retrato=view.retrato;
 const texto=JSON.stringify(o);
 if(new Blob([texto]).size>800000)throw Error('Seleção muito grande. Reduza o retrato ou retire uma seção.');
 return texto;
}
export function render(el,v){
 el.replaceChildren();
 const add=(tag,t)=>{const a=document.createElement(tag);a.textContent=t;el.append(a);return a};
 add('small','✧ REDONDETA  ·  SOMENTE LEITURA');
 if(/^data:image\/(jpeg|png|webp);base64,[a-z0-9+/=]+$/i.test(v.retrato))add('img','').src=v.retrato;
 add('h1',v.nome);
 for(const [k,label] of Object.entries(areas))if(Array.isArray(v[k])){
  add('h2',label);
  if(!v[k].length)add('p','Nenhum registro público.');
  for(const [title,body] of v[k]){if(title)add('strong',title);if(body)add('p',body)}
 }
}
