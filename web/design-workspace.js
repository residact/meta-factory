import { api, store, fileUrl } from "./api.js";
import { h, fill, md, toast, confirmBox, lightbox } from "./ui.js";
import { icon } from "./icons.js";

const btn = (label, action, cls = "", props = {}) =>
  h("button.btn" + cls, { type:"button", onclick:action, ...props }, label);
const name = path => path.split("/").pop();
const pictures = /\.(png|jpe?g|gif|webp|avif)$/i;
const drafts = new Map();

export function designWorkspace(root, {frise, head, chat, banner, milestones, hasAnswers}) {
  const project = store.state.project.dir;
  const cv = () => store.state.conception;
  const docs = h("div.dsg-docs");
  const supplied = h("div.dsg-page");
  const status = h("div.dsg-page", banner);
  const progress = h("div");
  status.append(progress);
  const panels = {chat, docs, supplied, milestones, status};
  const nav = h("nav.dsg-nav", {"aria-label":"Conception"});
  const notice = h("span.small.muted", {"aria-live":"polite"});
  const save = btn("Valider les modifications", () => submit(), ".primary");
  const tools = h("div.dsg-tools", nav, h("span.spacer"), notice, save);
  const shell = h("div.conception-wrap.dsg", frise, head, tools, ...Object.values(panels));
  root.append(shell);
  let tab = cv()?.phase === "conception" ? "chat" : "docs";
  let writable = false, busy = false, current, generation = 0, signature, cycle, changes;
  let editorMode = false;
  const design = () => cv().design;
  const allDocs = () => design()?.documents ?? cv().sections.map(s=>({...s,revision:s.chars}));
  const assets = () => design()?.supplied ?? cv().fichiers.map(f=>({path:"assets_utilisateur/"+f,note:""}));
  function mark() {
    const n = changes.size;
    notice.textContent = busy ? "Enregistrement…" : n ? n+" modification"+(n===1?"":"s")+" en attente" : "";
    save.disabled = busy || !n;
    save.hidden = !writable;
    for (const el of docs.querySelectorAll("[data-doc]")) el.classList.toggle("changed",changes.has(el.dataset.doc));
  }
  function display(key) {
    tab = key;
    for (const [k,panel] of Object.entries(panels)) panel.hidden = k !== key;
    for (const el of nav.children) el.setAttribute("aria-pressed", String(el.dataset.key===key));
    if (key === "status") renderProgress();
  }
  function renderProgress() {
    const c=cv();
    const warnings = [...(c.problemes ?? [])];
    if (c.phase==="validation_conception") for (const a of c.assets) if (a.obligatoire && !a.decision) warnings.push("Réponse attendue pour "+a.id);
    fill(progress, h("section.dsg-card",
      h("h3",["production","architecture"].includes(c.phase)?"Dossier de conception":"Avant validation"),
      h("p", c.sections.filter(s=>s.done).length+" / "+c.sections.length+" sections complètes · "+assets().length+(assets().length===1?" fichier fourni · ":" fichiers fournis · ")+c.jalons.length+" jalons"),
      changes.size ? h("ul", [...changes.values()].map(x=>h("li",x.remove?"Retrait · ":x.text!==undefined?"Document · ":"Annotation · ",name(x.path)))) : null,
      warnings.length ? h("ul.cc-problems",warnings.map(x=>h("li",x))) : null,
      h("p.muted",c.phase==="conception" ? "Le concepteur soumettra le dossier à ton approbation une fois les réponses et les documents complets." :
        "Les corrections validées sont transmises aux agents lors de leurs prochaines requêtes. Les tâches en cours conservent leur copie de travail.")));
  }
  function renderDocs() {
    const items = allDocs();
    current = items.find(s=>s.path===current?.path) ?? items.find(s=>s.chars) ?? items[0];
    const list = h("div.dsg-list");
    const viewer = h("article.dsg-view");
    const refs = cv().references.filter(path=>!path.endsWith(".md"));
    for (const item of items) {
      if (item.path.startsWith("docs/reference/") && !list.querySelector(".dsg-ref")) list.append(h("h4.dsg-ref","Références"));
      const link = h("button.dsg-link", {type:"button",dataset:{doc:item.path},title:item.path,
        onclick:()=>{ current=item; editorMode=false; load(); }},
        icon(item.chars?"file":"pen",15), h("span",item.titre.replace(/^./,s=>s.toUpperCase())),
        h("small",item.chars?"":"À écrire"));
      list.append(link);
    }
    for (const ref of refs) list.append(h("a.dsg-link",{href:fileUrl("docs/reference/"+ref), target:"_blank", rel:"noopener noreferrer"},icon("file",14),name(ref)));
    fill(docs,list,viewer);
    async function load() {
      if (!current) return;
      const item=current, turn=++generation;
      for(const row of list.querySelectorAll("button")) row.classList.toggle("selected",row.dataset.doc===item.path);
      mark();
      fill(viewer,h("p.muted","Chargement…"));
      try {
        const original = item.chars ? await api.fileText(item.path) : "";
        if (generation!==turn) return;
        function paint() {
          const draft=changes.get(item.path);
          const conflict = draft && draft.revision!==item.revision;
          const text = draft?.text ?? original;
          const area=h("textarea.dsg-editor",{value:text,placeholder:"Rédige ce document en Markdown…","aria-label":"Contenu Markdown",
            oninput:()=>{
              if (area.value===original) changes.delete(item.path);
              else changes.set(item.path,{path:item.path,revision:draft?.revision ?? item.revision,text:area.value});
              count.textContent=area.value.length+" caractères";
              mark();
            }});
          const count=h("span.muted.small",text.length+" caractères");
          const toggle=btn(editorMode?"Aperçu":"Modifier",()=>{editorMode=!editorMode;paint();},".small");
          const undo=btn("Recharger",async ()=>{
            if (changes.has(item.path) && !await confirmBox("Recharger ce document","Abandonner ton brouillon et relire le fichier enregistré ?","Recharger")) return;
            changes.delete(item.path);
            store.putConception(await api.conception());
            renderDocs();
          },".small.ghost");
          fill(viewer,h("div.dsg-doc-head", h("div",h("h2",item.titre),h("small.muted",item.path)), h("span.spacer"),count,
            writable ? [undo,toggle] : null),
            conflict ? h("p.warn-text","Ce document a changé ailleurs. Copie tes corrections avant de recharger.") : null,
            writable && editorMode ? area : text ? md(text,"dsg-md") : h("div.empty","Document à rédiger"),
            !design() ? h("p.warn-text","Redémarre le serveur pour activer la modification.") : null);
          viewer.scrollTop=0;
          if (editorMode && writable) area.focus();
          mark();
        }
        paint();
      } catch(e) { fill(viewer,h("p.warn-text",e.message)); }
    }
    load();
  }
  async function upload(files) {
    if (!files.length || busy || !writable) return;
    busy=true; mark();
    const errors=[];
    try {
      for (const file of files) {
        try { await api.upload(file,"asset",project); }
        catch(e) { errors.push(file.name+" · "+e.message); }
      }
      if (!shell.isConnected) return;
      store.putConception(await api.conception());
      renderSupplied();
      toast(errors.length?errors.join("\n"):"Fichiers ajoutés. Précise leur usage dans les annotations.",errors.length?"error":"ok");
    } catch(e) {toast(e.message,"error");}
    finally {busy=false;mark();}
  }
  function renderSupplied() {
    const input=h("input",{type:"file",multiple:true,hidden:true,onchange:()=>upload([...input.files])});
    const drop=h("label.cc-drop.dsg-drop",input,icon("plus",18),"Ajouter des fichiers ou les déposer ici");
    drop.ondragover=e=>{e.preventDefault();drop.classList.add("over");};
    drop.ondragleave=()=>drop.classList.remove("over");
    drop.ondrop=e=>{e.preventDefault();drop.classList.remove("over");upload([...e.dataTransfer.files]);};
    const cards=h("div.dsg-cards");
    for (const item of assets()) {
      const {path}=item;
      const linked=cv().assets.filter(a=>a.fichiers.includes(path)).map(a=>a.id);
      const card=h("article.dsg-card");
      function paint() {
        const draft=changes.get(path);
        const removed=!!draft?.remove;
        const note=h("textarea",{rows:3,maxlength:4000,disabled:!writable||removed,
          "aria-label":"Annotation de "+name(path),placeholder:"Que représente ce fichier ? Où l’utiliser ? Quels éléments conserver ?",
          value:draft?.note ?? item.note, oninput:()=>{
            if(note.value===item.note) changes.delete(path);
            else changes.set(path,{path,revision:draft?.revision ?? item.revision,note:note.value});
            mark();
          }});
        card.classList.toggle("removed",removed);
        fill(card,h("div.dsg-file",
          pictures.test(path) ? h("img",{src:fileUrl(path),alt:name(path),loading:"lazy",onclick:()=>lightbox(fileUrl(path))}) : icon("file",26),
          h("a",{href:fileUrl(path),target:"_blank",rel:"noopener noreferrer",title:path},name(path)),
          writable ? btn(removed?"Annuler":"Retirer",()=>{
            if (removed) {
              if (draft.note===item.note) changes.delete(path);
              else changes.set(path,{path,revision:draft.revision,note:draft.note});
            } else changes.set(path,{path,revision:draft?.revision ?? item.revision,remove:true,note:note.value});
            paint(); mark();
          },".small.ghost") : null),
          linked.length ? h("small.muted","Demande liée · "+linked.join(", ")) : null,
          draft && draft.revision!==item.revision ? h("p.warn-text","Fichier modifié ailleurs. Copie ta note puis recharge.",
            btn("Recharger",()=>{changes.delete(path);paint();mark();},".small")) : null,
          removed ? h("strong.warn-text","Retrait à confirmer") : h("label","Annotation pour les agents",note));
      }
      paint(); cards.append(card);
    }
    fill(supplied,h("h2","Fichiers fournis"), h("p.muted","Les ajouts sont enregistrés dès l’envoi. Valide les annotations et les retraits pour les transmettre aux agents."),
      writable ? drop : null,cards);
  }
  async function submit() {
    if (busy || !writable) return false;
    if (!changes.size) return true;
    const batch = [...changes.values()];
    const remove=batch.filter(x=>x.remove);
    if(remove.length && hasAnswers()) {display("chat");toast("Envoie les réponses aux demandes de fichiers avant le retrait.","error");return false;}
    if(remove.length && !await confirmBox("Retirer les fichiers", "Retirer "+remove.map(x=>name(x.path)).join(", ")+" du projet et des demandes liées ? Les originaux restent archivés.", "Retirer et valider")) return false;
    busy=true; mark();
    try {
      const view=await api.updateDesign(project,cycle,batch);
      for(const item of batch) if(changes.get(item.path)===item) changes.delete(item.path);
      if(!shell.isConnected) return false;
      signature=null; editorMode=false;
      store.putConception(view);
      toast("Modifications enregistrées dans le projet","ok");
      return !changes.size;
    } catch(e) {
      toast(e.message,"error");
      if (e.status===409 && shell.isConnected) store.putConception(await api.conception());
      return false;
    } finally {busy=false;mark();}
  }
  function update(isCurrent) {
    const c = cv();
    const key=project+"#"+(c.cycle??1);
    cycle=c.cycle??1;
    if (!drafts.has(key)) drafts.set(key,new Map());
    changes=drafts.get(key);
    writable=isCurrent && !!design();
    const links=[
      ["chat","chat","Échanges", c.assets.filter(a=>!a.decision).length+(c.questions?1:0)],
      ["docs","file","Documents",c.sections.filter(s=>s.done).length+"/"+c.sections.length],
      ["supplied","image","Fichiers fournis",assets().length],
      ["milestones","flag","Jalons",c.jalons.length],
      ["status","check","Validation",c.phase==="validation_conception"?"!":null]
    ];
    const navKey=JSON.stringify(links);
    if (nav.dataset.signature!==navKey) fill(nav,links.map(([key,symbol,title,n])=>h("button",{type:"button",dataset:{key},onclick:()=>display(key)},icon(symbol,15),title,n?h("small",String(n)):null)));
    nav.dataset.signature=navKey;
    nav.hidden=!isCurrent;
    if (!isCurrent) tab="chat";
    if (design()) {
      const paths=new Set([...allDocs(),...assets()].map(x=>x.path));
      for(const path of changes.keys()) if (!paths.has(path)) {
        changes.delete(path);
        toast("Fichier retiré ailleurs · "+path,"error");
      }
    }
    const next=JSON.stringify([key,isCurrent,c.design?.revision,c.assets,c.references,c.phase]);
    if (signature!==next) {
      signature=next; renderDocs(); renderSupplied();
    }
    display(tab); mark();
  }
  function beforeUnload(e) { if(changes?.size){e.preventDefault();e.returnValue="";} }
  window.addEventListener("beforeunload",beforeUnload);
  return {update, async beforeApproval() {
    if(hasAnswers()){display("chat");toast("Envoie les réponses aux demandes de fichiers avant de valider.","error");return false;}
    return submit();
  },destroy(){generation++;window.removeEventListener("beforeunload",beforeUnload);}};
}
