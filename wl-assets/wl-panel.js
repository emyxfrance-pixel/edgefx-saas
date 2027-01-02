/* EDGEFX White Labels — panel superadmin + panel client « Gérer mon application mobile »
   Script séparé, injecté dans les onglets existants. Aucune donnée de démo :
   tout vient de /api/wl/* (auth serveur par cookies). */
(function(){
'use strict';
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function eur(n){return (Number(n)||0).toFixed(2).replace('.',',')+' €';}
function api(path,opts){
  return fetch(path,Object.assign({headers:{'Content-Type':'application/json'}},opts||{}))
    .then(function(r){return r.json().catch(function(){return{};}).then(function(d){
      if(!r.ok) throw new Error(d.error||('erreur '+r.status)); return d;});});
}
var STATUS_FR={preparation:'En préparation',trial:'Essai',active:'Active',suspended:'Suspendue (nouvelles ouvertures bloquées)'};

/* ===== Confirmations de sauvegarde =====
   Avant : les handlers écrivaient un petit texte discret (msg / wlBrandMsg)
   que Killian ne voyait pas — aucune preuve que l'enregistrement avait
   réussi, et un échec pouvait passer inaperçu. Maintenant, pour CHAQUE
   sauvegarde (superadmin comme espace client) :
   - le bouton passe en « Enregistrement… » (désactivé) pendant l'appel,
   - la confirmation n'arrive QU'APRÈS la réponse du serveur, et seulement
     si le serveur renvoie bien l'état demandé (statut du tenant, clé
     configurée/révoquée, slots du client) — sinon c'est traité en erreur,
   - succès : toast bien visible (le toast maison d'edgefx.fr, design
     noir/blanc, quand il est disponible) + bouton « Enregistré ✓ »,
   - erreur : panneau ROUGE avec le message exact du serveur + bouton
     restauré. Jamais d'échec silencieux. */
var wlToastTimer=null;
function wlToastEl(){
  var el=document.getElementById('wlToast');
  if(el)return el;
  el=document.createElement('div');
  el.id='wlToast';el.setAttribute('role','alert');
  el.style.cssText='position:fixed;left:50%;top:96px;transform:translate(-50%,-24px);'
    +'opacity:0;visibility:hidden;z-index:600;font-weight:800;font-size:15px;'
    +'padding:15px 24px;border-radius:15px;box-shadow:0 18px 50px rgba(0,0,0,.35);'
    +'transition:.35s cubic-bezier(.2,.8,.2,1);max-width:calc(100vw - 32px);text-align:center';
  if(document.body)document.body.appendChild(el);
  return el;
}
function wlToast(text,isError){
  if(!isError&&typeof window!=='undefined'&&typeof window.toast==='function'){
    try{window.toast(text);return;}catch(e){/* repli sur le panneau ci-dessous */}
  }
  var el=wlToastEl();if(!el)return;
  el.textContent=text;
  el.style.background=isError?'#c81e25':'#111113';
  el.style.color='#fff';
  el.style.border=isError?'2px solid #ff6b6b':'1px solid rgba(255,255,255,.25)';
  el.style.opacity='1';el.style.visibility='visible';el.style.transform='translate(-50%,0)';
  clearTimeout(wlToastTimer);
  wlToastTimer=setTimeout(function(){
    el.style.opacity='0';el.style.visibility='hidden';el.style.transform='translate(-50%,-24px)';
  },isError?6500:4000);
}
function wlBtnBusy(btn,busyLabel,okLabel){
  if(!btn)return function(){};
  var old=btn.textContent;
  btn.disabled=true;btn.textContent=busyLabel||'Enregistrement…';
  return function(okDone){
    if(okDone){
      btn.textContent=okLabel||'Enregistré ✓';
      setTimeout(function(){btn.disabled=false;btn.textContent=old;},2600);
    }else{btn.disabled=false;btn.textContent=old;}
  };
}

/* ================= SUPERADMIN ================= */
function paneContainer(aside){
  // Vrai conteneur des tabpanes : le <div> frère de l'aside dans .shell
  // (même cible que injectPlanningAdmin / injectPayLinksAdmin dans index.html).
  var shell=aside&&aside.parentElement;
  if(shell&&shell.children&&shell.children[1]&&shell.children[1].tagName==='DIV')
    return shell.children[1];
  return shell?shell.querySelector('div'):null;
}
function injectAdmin(){
  var aside=document.querySelector('#view-admin .side');
  if(!aside||document.getElementById('a-whitelabel'))return;
  var btn=document.createElement('button');
  btn.setAttribute('data-tab','a-whitelabel');btn.setAttribute('role','tab');
  btn.setAttribute('aria-selected','false');
  btn.innerHTML='<span class="ic">👹</span> White label';
  btn.onclick=function(){ if(window.tab)tab(btn); loadAdmin(); };
  // En HAUT de la liste (2e position, juste après le premier onglet) :
  // avant, appendChild le plaçait tout en bas, après « Réglages », dans une
  // aside sticky sans défilement interne → invisible en pratique.
  var sideBtns=aside.querySelectorAll('button');
  if(sideBtns.length>1)aside.insertBefore(btn,sideBtns[1]);else aside.appendChild(btn);
  var panes=paneContainer(aside);
  if(!panes)return;
  var pane=document.createElement('div');
  pane.className='tabpane';pane.id='a-whitelabel';pane.hidden=true;
  pane.innerHTML='<div class="card glass"><h3 class="adm-h">Applications white label</h3>'
    +'<p class="small muted" style="margin-bottom:14px">Une marque = un tenant. Lie-la à l\'e-mail edgefx.fr du client, '
    +'fixe le prix par compte MT5 live, colle sa clé TickerAll isolée (saisie unique, chiffrée, jamais réaffichée), puis active.</p>'
    +'<form class="adm-form" id="wlCreateForm">'
    +'<input id="wlNewName" required placeholder="Nom de la marque, ex. Monster EA">'
    +'<input id="wlNewOwner" type="email" placeholder="E-mail du client propriétaire">'
    +'<input id="wlNewPrice" type="number" min="0" step="0.01" value="7" title="Prix €/compte/mois">'
    +'<select id="wlNewLang" title="Langue par défaut de la marque (page d\'invitation + app)">'
    +'<option value="fr">Français</option><option value="en">English</option></select>'
    +'<button class="btn solid sm" type="submit">Créer la marque</button></form>'
    +'<p class="small" id="wlAdminMsg" role="status" style="font-weight:700"></p>'
    +'<div id="wlAdminList">Chargement…</div></div>';
  panes.appendChild(pane);
  document.getElementById('wlCreateForm').addEventListener('submit',function(e){
    e.preventDefault();
    api('/api/wl/admin/tenants',{method:'POST',body:JSON.stringify({
      name:document.getElementById('wlNewName').value,
      ownerEmail:document.getElementById('wlNewOwner').value||null,
      defaultLang:document.getElementById('wlNewLang').value,
      pricePerAccountEur:Number(document.getElementById('wlNewPrice').value)})})
    .then(function(d){
      if(!d||!d.tenant)throw new Error('réponse serveur incomplète : création non confirmée');
      msg('✅ Marque « '+d.tenant.name+' » créée en préparation.');
      wlToast('✅ Marque créée : '+d.tenant.name);
      loadAdmin();
    })
    .catch(function(err){msg('❌ '+err.message);wlToast('❌ '+err.message,true);});
  });
}
function msg(t){var el=document.getElementById('wlAdminMsg');if(el)el.textContent=t;}
function loadAdmin(){
  api('/api/wl/admin/tenants').then(function(d){
    var el=document.getElementById('wlAdminList');if(!el)return;
    if(!d.tenants.length){el.innerHTML='<p class="small muted">Aucune marque pour l\'instant.</p>';return;}
    el.innerHTML=d.tenants.map(function(t){
      return '<div class="card glass" style="margin-top:14px" data-wl-tenant="'+esc(t.id)+'">'
      +'<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">'
      +'<b style="font-size:18px">'+esc(t.name)+'</b><span class="small muted">'+esc(t.publicUrl)+' · '+esc(STATUS_FR[t.status]||t.status)+'</span></div>'
      +'<p class="small muted">'+t.liveAccounts+' compte(s) live · slots choisis : <b>'+t.slotsLiveAccounts+'</b>/'+t.quotaLiveAccounts+' max · '+t.demoAccounts+' démo · '+t.users+' utilisateur(s) · langue : <b>'+(t.defaultLang==='en'?'English':'Français')+'</b> · '
      +'facture estimée ce mois : <b>'+eur(t.billing.totalEur)+'</b> (pic '+t.billing.peakLiveAccounts+' × '+eur(t.pricePerAccountEur)+') · '
      +'clé TickerAll : '+(t.tickerallKeyConfigured?'configurée ••••':'<b>non configurée</b>')+'</p>'
      +'<div class="f2"><div class="field"><label>E-mail du client propriétaire</label>'
      +'<input data-f="ownerEmail" type="email" value="'+esc(t.ownerEmail||'')+'" placeholder="client@exemple.fr"></div>'
      +'<div class="field"><label>Statut</label><select data-f="status">'
      +Object.keys(STATUS_FR).map(function(s){return '<option value="'+s+'"'+(s===t.status?' selected':'')+'>'+STATUS_FR[s]+'</option>';}).join('')
      +'</select></div></div>'
      +'<div class="f2"><div class="field"><label>Prix € / compte live / mois</label>'
      +'<input data-f="pricePerAccountEur" type="number" min="0" step="0.01" value="'+esc(t.pricePerAccountEur)+'"></div>'
      +'<div class="field"><label>Quota max comptes live (plafond fixé par toi)</label>'
      +'<input data-f="quotaLiveAccounts" type="number" min="0" step="1" value="'+esc(t.quotaLiveAccounts)+'"></div></div>'
      +'<div class="f2"><div class="field"><label>Langue par défaut (page d\'invitation + app)</label>'
      +'<select data-f="defaultLang"><option value="fr"'+(t.defaultLang!=='en'?' selected':'')+'>Français</option>'
      +'<option value="en"'+(t.defaultLang==='en'?' selected':'')+'>English</option></select></div>'
      +'<div class="field"><label>Slots live choisis par le propriétaire (≤ quota max)</label>'
      +'<input data-f="slotsLiveAccounts" type="number" min="0" step="1" value="'+esc(t.slotsLiveAccounts)+'"></div></div>'
      +'<div class="f2"><div class="field"><label>Minimum mensuel € (0 = aucun)</label>'
      +'<input data-f="minMonthlyEur" type="number" min="0" step="0.01" value="'+esc(t.minMonthlyEur||0)+'"></div>'
      +'<div class="field"><label>Clé API TickerAll isolée (coller ici uniquement)</label>'
      +'<input data-f="tickerallKey" type="password" autocomplete="off" placeholder="'+(t.tickerallKeyConfigured?'•••• configurée — coller pour remplacer':'coller la clé TickerAll')+'"></div></div>'
      +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">'
      +'<button class="btn solid sm" data-act="save">Enregistrer</button>'
      +'<button class="btn ghost sm" data-act="invoice">Générer la facture du mois</button>'
      +(t.tickerallKeyConfigured?'<button class="btn ghost sm" data-act="delkey">Révoquer la clé</button>':'')
      +'</div></div>';
    }).join('');
    var byId={};d.tenants.forEach(function(t){byId[t.id]=t;});
    el.querySelectorAll('[data-wl-tenant]').forEach(function(card){
      var id=card.getAttribute('data-wl-tenant');
      var t=byId[id]||{name:id};
      var saveBtn=card.querySelector('[data-act="save"]');
      saveBtn.onclick=function(){
        var get=function(f){return card.querySelector('[data-f="'+f+'"]').value;};
        var key=get('tickerallKey');
        var wantedStatus=get('status');
        var done=wlBtnBusy(saveBtn);
        var chain=api('/api/wl/admin/tenants/'+id,{method:'PATCH',body:JSON.stringify({
          ownerEmail:get('ownerEmail')||null,status:wantedStatus,
          pricePerAccountEur:Number(get('pricePerAccountEur')),
          quotaLiveAccounts:Number(get('quotaLiveAccounts')),
          slotsLiveAccounts:Number(get('slotsLiveAccounts')),
          defaultLang:get('defaultLang'),
          minMonthlyEur:Number(get('minMonthlyEur'))})})
        .then(function(d){
          // Pas de confirmation tant que le serveur n'a pas renvoyé le
          // tenant AVEC le statut demandé : un 200 qui n'applique pas le
          // statut (ex. activation refusée en douce) est une erreur.
          if(!d||!d.tenant)throw new Error('réponse serveur incomplète : enregistrement non confirmé');
          if(d.tenant.status!==wantedStatus)throw new Error('le serveur n\'a pas appliqué le statut demandé : '
            +(STATUS_FR[d.tenant.status]||d.tenant.status)+' au lieu de '+(STATUS_FR[wantedStatus]||wantedStatus));
          return d;
        });
        if(key)chain=chain.then(function(){
          return api('/api/wl/admin/tenants/'+id+'/tickerall-key',
            {method:'POST',body:JSON.stringify({key:key})})
          .then(function(kd){
            if(!kd||kd.tickerallKeyConfigured!==true)
              throw new Error('clé TickerAll non confirmée par le serveur');
          });
        });
        chain.then(function(){
          done(true);
          msg('✅ Tenant « '+t.name+' » enregistré ('+(STATUS_FR[wantedStatus]||wantedStatus)+').');
          wlToast('✅ Tenant enregistré : '+t.name);
          loadAdmin();
        }).catch(function(e){
          done(false);
          msg('❌ '+e.message);
          wlToast('❌ '+e.message,true);
        });
      };
      var invBtn=card.querySelector('[data-act="invoice"]');
      invBtn.onclick=function(){
        var done=wlBtnBusy(invBtn,'Génération…','Générée ✓');
        api('/api/wl/admin/tenants/'+id+'/invoices/generate',{method:'POST',body:'{}'})
        .then(function(d){
          if(!d||!d.invoice)throw new Error('réponse serveur incomplète : facture non confirmée');
          done(true);
          msg('Facture '+d.invoice.month+' : '+eur(d.invoice.amountEur)+' ('+d.invoice.status+'). Envoie le lien de paiement au client, puis marque-la payée.');
          wlToast('✅ Facture '+d.invoice.month+' générée : '+eur(d.invoice.amountEur)+' — '+t.name);
        })
        .catch(function(e){
          done(false);
          msg('❌ '+e.message);
          wlToast('❌ '+e.message,true);
        });
      };
      var dk=card.querySelector('[data-act="delkey"]');
      if(dk)dk.onclick=function(){
        var done=wlBtnBusy(dk,'Révocation…','Révoquée ✓');
        api('/api/wl/admin/tenants/'+id+'/tickerall-key',{method:'DELETE'})
        .then(function(d){
          if(!d||d.tickerallKeyConfigured!==false)
            throw new Error('révocation non confirmée par le serveur');
          done(true);
          msg('✅ Clé TickerAll révoquée pour « '+t.name+' ».');
          wlToast('✅ Clé TickerAll révoquée : '+t.name);
          loadAdmin();
        }).catch(function(e){
          done(false);
          msg('❌ '+e.message);
          wlToast('❌ '+e.message,true);
        });
      };
    });
  }).catch(function(e){
    var el=document.getElementById('wlAdminList');
    if(el)el.innerHTML='<p class="small muted">Connecte-toi au superadmin pour gérer les marques. ('+esc(e.message)+')</p>';
  });
}

/* ================= PWA ADMIN (iPhone) =================
   En mode app, index.html masque #view-admin .side (display:none) et la
   navigation passe par l'écran « Plus », dont les lignes sont générées depuis
   les boutons .side — mais avec un rendu mis en cache par signature qui peut
   précéder notre injection. On ajoute donc aussi une ligne directe dans
   #pwaApp dès qu'elle manque. */
function injectPwaRow(){
  try{
    if(!document.body||!document.body.classList||!document.body.classList.contains('pwa-app'))return;
    var app=document.getElementById('pwaApp');
    if(!app||document.getElementById('wlPwaRow'))return;
    if(!document.getElementById('a-whitelabel'))return; // pane pas encore injecté
    if(app.querySelector('[onclick*="a-whitelabel"]'))return; // ligne native déjà rendue
    var lists=app.querySelectorAll('.pwa-list');
    if(!lists.length)return;
    var row=document.createElement('button');
    row.type='button';row.className='pwa-row';row.id='wlPwaRow';
    row.innerHTML='<span class="ic">👹</span><span class="grow"><b>White label</b>'
      +'<span>Marques, clients, clés TickerAll</span></span><span class="chev">›</span>';
    row.onclick=function(){
      if(window.pwaOpenSection45)pwaOpenSection45('a-whitelabel','plus');
      else{var b=document.querySelector('#view-admin .side button[data-tab="a-whitelabel"]');if(b)b.click();}
    };
    lists[lists.length-1].appendChild(row);
  }catch(e){/* la PWA reste utilisable sans cette ligne */}
}

/* ================= ESPACE CLIENT ================= */
var myTenant=null;
function injectClient(){
  if(document.getElementById('c-myapp'))return;
  api('/api/wl/me/tenants').then(function(d){
    if(!d.tenants||!d.tenants.length)return; // aucun tenant lié : onglet invisible
    myTenant=d.tenants[0];
    var aside=document.querySelector('#view-client .side');
    if(!aside)return;
    var btn=document.createElement('button');
    btn.setAttribute('data-tab','c-myapp');btn.setAttribute('role','tab');
    btn.innerHTML='<span class="ic">📱</span> Gérer mon application mobile';
    btn.onclick=function(){ if(window.tab)tab(btn); renderClientPanel(); };
    var cBtns=aside.querySelectorAll('button');
    if(cBtns.length>1)aside.insertBefore(btn,cBtns[1]);else aside.appendChild(btn);
    var panes=paneContainer(aside);
    if(!panes)return;
    var pane=document.createElement('div');
    pane.className='tabpane';pane.id='c-myapp';pane.hidden=true;
    pane.innerHTML='<div id="wlClientPanel">Chargement…</div>';
    panes.appendChild(pane);
  }).catch(function(){/* non connecté : rien à injecter */});
}
function subTabs(active){
  var tabs=[['apercu','Aperçu'],['app','Mon application'],['comptes','Comptes MT5'],
            ['inviter','Inviter'],['factu','Facturation'],['stats','Statistiques']];
  return '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:14px 0">'
    +tabs.map(function(t){return '<button class="btn '+(t[0]===active?'solid':'ghost')+' sm" data-wl-sub="'+t[0]+'">'+t[1]+'</button>';}).join('')
    +'</div>';
}
function renderClientPanel(sub){
  sub=sub||'apercu';
  api('/api/wl/me/tenants').then(function(d){
    if(!d.tenants.length)return;
    var t=d.tenants[0];myTenant=t;
    var el=document.getElementById('wlClientPanel');if(!el)return;
    var head='<div class="card glass"><span class="tag">Mon application</span>'
      +'<h3 class="adm-h" style="margin-top:10px">'+esc(t.name)+'</h3>'
      +'<p class="small muted">'+esc(t.publicUrl)+' · '+esc(STATUS_FR[t.status]||t.status)
      +(t.status==='preparation'?' — EDGEFX finalise l\'activation, tu pourras inviter tes utilisateurs dès qu\'elle sera active.':'')
      +'</p>'+subTabs(sub)+'<div id="wlSub"></div></div>';
    el.innerHTML=head;
    el.querySelectorAll('[data-wl-sub]').forEach(function(b){
      b.onclick=function(){renderClientPanel(b.getAttribute('data-wl-sub'));};});
    var box=document.getElementById('wlSub');
    if(sub==='apercu'){
      box.innerHTML='<div class="kpis">'
        +'<div class="kpi glass"><span>Comptes MT5 live</span><b>'+t.liveAccounts+' / '+t.slotsLiveAccounts+' slots</b></div>'
        +'<div class="kpi glass"><span>Facture estimée ce mois</span><b>'+eur(t.billing.totalEur)+'</b></div>'
        +'<div class="kpi glass"><span>Tarif par compte</span><b>'+eur(t.pricePerAccountEur)+' / mois</b></div></div>'
        +'<p class="small muted">Lien d\'installation de ton app : <b>'+esc(t.publicUrl)+'</b>. '
        +'Tes utilisateurs installent l\'application, se connectent par code e-mail, puis branchent leur compte MT5. '
        +'Chaque compte live connecté compte '+eur(t.pricePerAccountEur)+'/mois sur ta facture, les démos sont gratuits (plafond '+t.billing.demoCap+').</p>';
    }
    if(sub==='app'){
      var logo=t.logoDataUrl||t.logoUrl||'';
      box.innerHTML='<div class="duo" style="align-items:start"><div>'
        +'<div class="field"><label>Nom de l\'application</label><input id="wlName" value="'+esc(t.name)+'"></div>'
        +'<div class="field"><label>Couleur principale</label><input id="wlColor" type="color" value="'+esc(t.color||'#111111')+'" style="height:48px;padding:4px"></div>'
        +'<div class="field"><label>Langue par défaut (page d\'invitation + application installée)</label>'
        +'<select id="wlLang"><option value="fr"'+(t.defaultLang!=='en'?' selected':'')+'>Français</option>'
        +'<option value="en"'+(t.defaultLang==='en'?' selected':'')+'>English</option></select></div>'
        +'<div class="field"><label>Slots — comptes MT5 live maximum pour tes invités</label>'
        +'<input id="wlSlots" type="number" min="0" step="1" max="'+esc(t.quotaLiveAccounts)+'" value="'+esc(t.slotsLiveAccounts)+'">'
        +'<p class="small muted" style="margin-top:6px">Plafond fixé par EDGEFX : '+esc(t.quotaLiveAccounts)+' compte(s). '
        +'Au-delà de tes slots, les invitations et nouvelles connexions live sont bloquées. '
        +'Ta facture reste calculée sur les comptes live réellement actifs : '+eur(t.pricePerAccountEur)+'/compte/mois.</p></div>'
        +'<div class="field"><label>Texte de ta page d\'invitation</label>'
        +'<textarea id="wlInviteText" rows="5" maxlength="2000" placeholder="Texte par défaut si vide : bienvenue, installation de l\'app, connexion MT5, avertissement risque.">'
        +esc(t.inviteText||'')+'</textarea>'
        +'<p class="small muted" style="margin-top:6px">Affiché sur la page que tes invités ouvrent depuis leur lien d\'invitation (nom, logo, couleur et langue de ta marque, bouton d\'installation). Vide = texte par défaut dans la langue de ta marque.</p></div>'
        +'<div class="field"><label>Logo (image, 300 Ko max)</label><input id="wlLogo" type="file" accept="image/png,image/jpeg,image/webp"></div>'
        +'<button class="btn solid sm" id="wlSaveBrand">Enregistrer et appliquer</button>'
        +'<p class="small muted" style="margin-top:10px">Appliqué immédiatement à ton application, aucun redéploiement.</p>'
        +'<p class="small" id="wlBrandMsg" style="font-weight:700"></p></div>'
        +'<div style="width:250px;margin:auto;background:#0a0a0c;border-radius:34px;padding:12px;color:#fff">'
        +'<div style="background:linear-gradient(160deg,#15151a,#050506);border-radius:26px;padding:24px 16px;min-height:380px;text-align:center">'
        +(logo?'<img id="wlPhoneLogo" src="'+esc(logo)+'" alt="" style="width:88px;height:88px;object-fit:cover;border-radius:22px;margin:20px auto 10px;display:block">':'<div style="font-size:54px;margin:24px 0 8px">📱</div>')
        +'<h3 id="wlPhoneName" style="margin:6px 0">'+esc(t.name)+'</h3>'
        +'<p class="small" style="color:#999">Ton robot de trading, dans ta poche.</p>'
        +'<div id="wlPhoneBtn" style="background:'+esc(t.color||'#111')+';color:#04150a;font-weight:800;border-radius:13px;padding:12px;margin-top:20px">Connecter mon compte MT5</div>'
        +'<p class="small" style="color:#999;margin-top:14px">Connexion par code e-mail<br>Serveur · Login · Mot de passe MT5</p>'
        +'</div></div></div>';
      var logoData=null;
      document.getElementById('wlName').oninput=function(e){document.getElementById('wlPhoneName').textContent=e.target.value;};
      document.getElementById('wlColor').oninput=function(e){document.getElementById('wlPhoneBtn').style.background=e.target.value;};
      document.getElementById('wlLogo').onchange=function(e){
        var f=e.target.files[0];if(!f)return;
        var r=new FileReader();
        r.onload=function(){logoData=r.result;
          var img=document.getElementById('wlPhoneLogo');if(img)img.src=logoData;};
        r.readAsDataURL(f);
      };
      var saveBrandBtn=document.getElementById('wlSaveBrand');
      saveBrandBtn.onclick=function(){
        var body={name:document.getElementById('wlName').value,
                  color:document.getElementById('wlColor').value,
                  defaultLang:document.getElementById('wlLang').value,
                  inviteText:document.getElementById('wlInviteText').value,
                  slotsLiveAccounts:Number(document.getElementById('wlSlots').value)};
        if(logoData)body.logoDataUrl=logoData;
        var done=wlBtnBusy(saveBrandBtn);
        var mEl=document.getElementById('wlBrandMsg');
        api('/api/wl/me/tenants/'+t.id,{method:'PATCH',body:JSON.stringify(body)})
        .then(function(d){
          // Confirmation seulement si le serveur renvoie la marque avec
          // les réglages demandés (nom + slots) : sinon, erreur affichée.
          if(!d||!d.tenant)throw new Error('réponse serveur incomplète : réglages non confirmés');
          if(d.tenant.name!==String(body.name).slice(0,60))
            throw new Error('le serveur n\'a pas appliqué le nom demandé');
          if(Number(d.tenant.slotsLiveAccounts)!==body.slotsLiveAccounts)
            throw new Error('le serveur n\'a pas appliqué le nombre de slots demandé');
          done(true);
          if(mEl){mEl.textContent='✅ Enregistré — appliqué immédiatement à ton application.';
            mEl.style.color='';}
          wlToast('✅ Réglages enregistrés : '+d.tenant.name);
        })
        .catch(function(e){
          done(false);
          if(mEl){mEl.textContent='❌ '+e.message;mEl.style.color='#e5484d';}
          wlToast('❌ '+e.message,true);
        });
      };
    }
    if(sub==='comptes'){
      api('/api/wl/me/tenants/'+t.id+'/accounts').then(function(d){
        box.innerHTML=d.accounts.length?d.accounts.map(function(a){
          return '<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:11px 0;border-bottom:1px solid var(--line)">'
            +'<span><b>'+esc(a.userEmail||'—')+'</b><br><span class="small muted">'+esc(a.broker||'')+' · login '+esc(a.loginMasked||'')+' · '+esc(a.kind)+'</span></span>'
            +'<span class="small"><b>'+esc(a.status)+'</b>'+(a.equityEur!=null?' · equity '+eur(a.equityEur):'')+'</span></div>';
        }).join(''):'<p class="small muted">Aucun compte MT5 connecté pour l\'instant. Invite tes utilisateurs depuis l\'onglet Inviter : ils branchent leur MT5 directement dans ton application.</p>'
        +'<p class="small muted" style="margin-top:10px">Tu vois le statut et les chiffres, jamais les mots de passe MT5 de tes utilisateurs.</p>';
      }).catch(function(e){box.innerHTML='<p class="small">'+esc(e.message)+'</p>';});
    }
    if(sub==='inviter'){
      box.innerHTML='<div class="field"><label>E-mail de la personne à inviter (optionnel)</label>'
        +'<input id="wlInviteMail" type="email" placeholder="ami@exemple.fr"></div>'
        +'<button class="btn solid sm" id="wlInviteBtn">Créer le lien d\'invitation</button>'
        +'<p class="small muted" style="margin-top:10px">Lien valable 14 jours, affiché une seule fois. '
        +'Chaque compte MT5 live connecté comptera '+eur(t.pricePerAccountEur)+'/mois sur ta facture.</p>'
        +'<p class="small" id="wlInviteOut" style="font-weight:700;word-break:break-all"></p><div id="wlInviteList"></div>';
      document.getElementById('wlInviteBtn').onclick=function(){
        api('/api/wl/me/tenants/'+t.id+'/invitations',{method:'POST',
          body:JSON.stringify({email:document.getElementById('wlInviteMail').value||null})})
        .then(function(d){
          document.getElementById('wlInviteOut').textContent='Lien à envoyer : '+d.inviteUrl;
          if(navigator.clipboard)navigator.clipboard.writeText(d.inviteUrl).catch(function(){});
        }).catch(function(e){document.getElementById('wlInviteOut').textContent=e.message;});
      };
      api('/api/wl/me/tenants/'+t.id+'/invitations').then(function(d){
        document.getElementById('wlInviteList').innerHTML=d.invitations.map(function(i){
          return '<div style="display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line)">'
            +'<span class="small">'+esc(i.email||'lien libre')+' · '+esc(i.status)+'</span>'
            +(i.status==='pending'?'<button class="btn ghost sm" data-revoke="'+esc(i.id)+'">Révoquer</button>':'')+'</div>';
        }).join('');
        box.querySelectorAll('[data-revoke]').forEach(function(b){
          b.onclick=function(){api('/api/wl/me/tenants/'+t.id+'/invitations/'+b.getAttribute('data-revoke'),
            {method:'DELETE'}).then(function(){renderClientPanel('inviter');});};
        });
      }).catch(function(){});
    }
    if(sub==='factu'){
      api('/api/wl/me/tenants/'+t.id+'/billing').then(function(d){
        var e=d.estimate;
        box.innerHTML='<div style="display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line)"><span>Comptes live (pic du mois)</span><b>'+e.peakLiveAccounts+'</b></div>'
          +'<div style="display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line)"><span>Tarif par compte</span><b>'+eur(e.pricePerAccountEur)+' / mois</b></div>'
          +'<div style="display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line)"><span>Comptes démo (plafond '+e.demoCap+')</span><b>gratuit</b></div>'
          +'<div style="display:flex;justify-content:space-between;padding:12px 0"><span><b>Total estimé ce mois</b></span><b style="font-size:22px">'+eur(e.totalEur)+'</b></div>'
          +'<p class="small muted">Facture générée chaque mois, payable par carte ou crypto via le lien de paiement EDGEFX. '
          +'En cas de retard prolongé, les nouvelles ouvertures sont bloquées mais tes positions ouvertes restent gérées.</p>'
          +(d.invoices.length?'<h4>Historique</h4>'+d.invoices.map(function(i){
            return '<div style="display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--line)">'
              +'<span>'+esc(i.month)+' — '+i.peakLiveAccounts+' compte(s)</span><b>'+eur(i.amountEur)+' · '+esc(i.status==='paid'?'payée':i.status)+'</b></div>';
          }).join(''):'<p class="small muted">Aucune facture émise pour l\'instant.</p>');
      }).catch(function(e){box.innerHTML='<p class="small">'+esc(e.message)+'</p>';});
    }
    if(sub==='stats'){
      api('/api/wl/me/tenants/'+t.id+'/stats').then(function(s){
        box.innerHTML='<div class="kpis">'
          +'<div class="kpi glass"><span>Utilisateurs actifs</span><b>'+s.users+'</b></div>'
          +'<div class="kpi glass"><span>Comptes connectés</span><b>'+s.connectedAccounts+'</b></div>'
          +'<div class="kpi glass"><span>Equity totale</span><b>'+eur(s.equityTotalEur)+'</b></div></div>'
          +'<p class="small muted">'+esc(s.note)+'.</p>';
      }).catch(function(e){box.innerHTML='<p class="small">'+esc(e.message)+'</p>';});
    }
  }).catch(function(e){
    var el=document.getElementById('wlClientPanel');
    if(el)el.innerHTML='<p class="small">'+esc(e.message)+'</p>';
  });
}

function boot(){ injectAdmin(); injectClient(); injectPwaRow(); }
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
window.addEventListener('hashchange',function(){setTimeout(boot,400);});
if(window.MutationObserver){
  var wlMo=new MutationObserver(function(){ injectPwaRow(); });
  wlMo.observe(document.documentElement,{childList:true,subtree:true});
}
setInterval(function(){ // session client/admin ouverte après coup
  if(!document.getElementById('c-myapp'))injectClient();
  if(!document.getElementById('a-whitelabel'))injectAdmin();
  injectPwaRow();
},4000);
})();
