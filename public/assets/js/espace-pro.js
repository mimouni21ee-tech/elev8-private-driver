/* ==========================================================================
   ELEV8 — espace de réservation d'un partenaire (/partenaires/<nom-du-lien>)
   Hôtel, domaine viticole, entreprise… : l'accueil saisit la course de son client ;
   le prix vient de la grille ELEV8. Accès : code à 6 chiffres saisi une fois par appareil,
   échangé contre une session (gardée sur l'appareil, 1 an ; un nouveau code la révoque).
   ========================================================================== */
(function () {
  "use strict";
  var API = "/espace-pro-api", LIEN = (location.pathname.split("/")[2] || "").toLowerCase(), CLE = "elev8.pro." + LIEN;
  var $ = function (s) { return document.querySelector(s); };
  var etat = { hotel: null, mois: "", suivi: 0, courses: [] };
  function lireLocal() { try { return localStorage.getItem(CLE) || ""; } catch (e) { return ""; } }
  function ecrireLocal(v) { try { if (v) localStorage.setItem(CLE, v); else localStorage.removeItem(CLE); } catch (e) { /* mode privé */ } }

  function api(action, data) {
    return fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.assign({ lien: LIEN, session: lireLocal(), action: action }, data || {})), cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return { ok: false, message: "Réponse illisible." }; }).then(function (j) {
        j.status = r.status;
        if (r.status === 404 && j.code === "lien") erreurLien();
        else if (r.status === 401 && j.code === "session") { ecrireLocal(""); demanderCode(); }
        return j; }); })
      .catch(function () { return { ok: false, status: 0, message: "Pas de réseau. Réessayez." }; });
  }
  function eur(n) { return (Math.round(n * 100) / 100).toFixed(2).replace(".", ",") + " €"; }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function msg(el, t, info) { el.textContent = t || ""; el.classList.toggle("is-info", !!info); }
  function occupe(b, oui) { b.classList.toggle("is-busy", !!oui); }
  function quandFr(iso) { return new Date(iso).toLocaleString("fr-FR", { timeZone: "Europe/Paris", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }
  function qr(el, texte) { try { var q = window.qrcode(0, "M"); q.addData(texte); q.make(); el.innerHTML = q.createSvgTag({ cellSize: 6, margin: 0, scalable: true }); } catch (e) { el.textContent = texte; } }

  var VUES = ["vueErreur", "vueCode", "vueResa", "vueOk", "vueCourses", "vueReleve"];
  function montrer(id) {
    VUES.forEach(function (v) { $("#" + v).hidden = v !== id; });
    $("#onglets").hidden = id === "vueErreur" || id === "vueCode";
    document.querySelectorAll(".ch-tab").forEach(function (t) { t.classList.toggle("is-on", t.getAttribute("data-vue") === id || (id === "vueOk" && t.getAttribute("data-vue") === "vueResa")); });
    clearInterval(etat.suivi);
    if (id === "vueCourses") etat.suivi = setInterval(function () { if (!document.hidden) chargerCourses(true); }, 30000);
    window.scrollTo(0, 0);
  }
  function erreurLien() { montrer("vueErreur"); $("#hoNom").textContent = ""; }
  document.querySelectorAll(".ch-tab").forEach(function (t) {
    t.addEventListener("click", function () {
      var v = t.getAttribute("data-vue");
      if (v === "vueCourses") chargerCourses();
      if (v === "vueReleve") { etat.mois = etat.mois || moisCourant(); chargerReleve(); }
      montrer(v);
    });
  });

  /* ---------- Nouvelle réservation ---------- */
  function quand() { return document.querySelector('input[name="quand"]:checked').value; }
  function paiement() { var r = document.querySelector('input[name="paiement"]:checked'); return r ? r.value : ""; }
  function trajet() { return { depart: $("#f-from").value.trim(), destination: $("#f-to").value.trim(), passagers: $("#passagers").value, quand: quand(), date: $("#date").value, heure: $("#heure").value }; }
  function reinitPrix() { $("#blocPrix").hidden = true; msg($("#prixMsg"), ""); }
  function preparerFormulaire() {
    var h = etat.hotel;
    $("#resa").reset(); $("#f-from").value = h.adresse; $("#f-to").value = "";
    $("#date").value = h.maintenant.date; $("#heure").value = "";
    $("#blocPlusTard").hidden = true; $("#blocRef").hidden = true; reinitPrix(); msg($("#valMsg"), "");
    $("#optSms").hidden = h.paiements.indexOf("sms") < 0; $("#optCompte").hidden = h.paiements.indexOf("compte") < 0;
    if (h.paiements.length === 1) { document.querySelector('input[name="paiement"][value="' + h.paiements[0] + '"]').checked = true; $("#blocRef").hidden = h.paiements[0] !== "compte"; }
  }
  $("#inverser").addEventListener("click", function () { var a = $("#f-from").value; $("#f-from").value = $("#f-to").value; $("#f-to").value = a; reinitPrix(); });
  document.querySelectorAll('input[name="quand"]').forEach(function (r) { r.addEventListener("change", function () { $("#blocPlusTard").hidden = quand() !== "plus_tard"; reinitPrix(); }); });
  document.querySelectorAll('input[name="paiement"]').forEach(function (r) { r.addEventListener("change", function () { $("#blocRef").hidden = paiement() !== "compte"; if (paiement() === "compte") $("#reference").focus(); }); });
  function hotel() { return etat.hotel && etat.hotel.type === "hotel"; }
  ["#f-from", "#f-to", "#passagers", "#date", "#heure"].forEach(function (s) { $(s).addEventListener("change", reinitPrix); });
  function calculer() {
    var b = $("#btnPrix"), d = trajet();
    if (d.depart.length < 3 || d.destination.length < 3) { msg($("#prixMsg"), "Indiquez le départ et la destination."); return Promise.resolve(false); }
    if (d.quand === "plus_tard" && (!d.date || !d.heure)) { msg($("#prixMsg"), "Indiquez la date et l'heure."); return Promise.resolve(false); }
    occupe(b, true); msg($("#prixMsg"), "Calcul…", true);
    return api("estimer", d).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#prixMsg"), j.message || "Prix indisponible."); $("#blocPrix").hidden = true; return false; }
      var e = j.estimation; msg($("#prixMsg"), "");
      $("#prix").textContent = eur(e.montant);
      $("#prixDetail").textContent = [e.vehicule, e.distanceKm ? String(e.distanceKm).replace(".", ",") + " km" : "", e.dureeMin ? "≈ " + e.dureeMin + " min" : "", e.nuit ? "tarif de nuit / dimanche / férié" : ""].filter(Boolean).join(" · ");
      $("#blocPrix").hidden = false; return true;
    });
  }
  $("#btnPrix").addEventListener("click", calculer);
  $("#resa").addEventListener("submit", function (e) {
    e.preventDefault();
    var b = $("#btnValider"), d = trajet(), p = paiement();
    if (!p) { msg($("#valMsg"), "Choisissez le mode de paiement."); return; }
    if ($("#nom").value.trim().length < 2) { msg($("#valMsg"), "Indiquez le nom du client."); $("#nom").focus(); return; }
    if ($("#tel").value.trim().length < 6) { msg($("#valMsg"), "Indiquez le téléphone portable du client."); $("#tel").focus(); return; }
    if (p === "compte" && hotel() && !$("#reference").value.trim()) { msg($("#valMsg"), "Indiquez le numéro de chambre."); $("#reference").focus(); return; }
    (($("#blocPrix").hidden) ? calculer() : Promise.resolve(true)).then(function (okPrix) {
      if (!okPrix) { msg($("#valMsg"), "Vérifiez le trajet : le prix n'a pas pu être calculé."); return; }
      if (!window.confirm("Confirmer la course de " + $("#prenom").value.trim() + " " + $("#nom").value.trim() + " pour " + $("#prix").textContent + " ?")) return;
      occupe(b, true); msg($("#valMsg"), "Enregistrement…", true);
      api("creer", Object.assign(d, { bagages: $("#bagages").value, paiement: p, reference: $("#reference").value.trim(), infos: $("#infos").value.trim(),
        client: { prenom: $("#prenom").value.trim(), nom: $("#nom").value.trim(), telephone: $("#tel").value.trim(), email: $("#email").value.trim() } })).then(function (j) {
        occupe(b, false);
        if (!j.ok) { msg($("#valMsg"), j.message || "Réservation impossible."); return; }
        msg($("#valMsg"), ""); afficherOk(j.course, j.sms);
      });
    });
  });
  function afficherOk(c, sms) {
    $("#okPrix").textContent = eur(c.prix);
    $("#okTrajet").innerHTML = "<b>" + esc(c.depart) + "</b> → <b>" + esc(c.destination) + "</b><br><span class=\"ch-muted\">" + esc(quandFr(c.priseEnCharge)) + " · " + esc([c.client.prenom, c.client.nom].filter(Boolean).join(" ")) + " · " + (c.paiement === "compte" ? esc(compteCourt(c)) : "paiement par le client") + " · réf. " + esc(c.ref) + "</span>";
    $("#okEtat").textContent = c.etat + (c.detail ? " — " + c.detail : "");
    var lien = c.acompte && c.acompte.lien;
    $("#okAcompte").hidden = !lien;
    if (lien) {
      $("#okSms").innerHTML = sms === "envoye" ? "✓ Le lien de l'acompte (<b>" + esc(eur(c.acompte.montant)) + "</b>) vient d'être envoyé par SMS au client." : "Le SMS n'a pas pu partir" + (sms ? " (" + esc(sms) + ")" : "") + " : faites scanner ce QR code au client pour l'acompte de <b>" + esc(eur(c.acompte.montant)) + "</b>.";
      qr($("#okQr"), location.origin + lien);
    }
    montrer("vueOk");
  }
  $("#btnNouvelle").addEventListener("click", function () { preparerFormulaire(); montrer("vueResa"); });
  $("#btnVoirCourses").addEventListener("click", function () { chargerCourses(); montrer("vueCourses"); });

  /* ---------- Nos courses ---------- */
  function ligne(c, i) {
    var chip = c.annulee ? "ko" : c.terminee || /confirmé/i.test(c.etat) ? "ok" : "att";
    var acts = "";
    if (c.acompte && c.acompte.lien) acts += '<button type="button" class="ch-btn" data-qr="' + i + '">QR code de l\'acompte</button>';
    if (c.annulable) acts += '<button type="button" class="ch-btn" data-annuler="' + i + '">Annuler</button>';
    return '<div class="ch-card ho-course"><div class="ch-item__haut"><span class="ch-item__prix">' + esc(eur(c.prix)) + '</span><span class="ch-chip ch-chip--' + chip + '">' + esc(c.etat) + "</span></div>" +
      '<span class="ch-item__trajet ho-trajet">' + esc(c.depart) + " → " + esc(c.destination) + "</span>" +
      '<span class="ch-item__bas">' + esc(quandFr(c.priseEnCharge)) + " · " + esc([c.client.prenom, c.client.nom].filter(Boolean).join(" ")) + " · " + c.passagers + " pass. · " + (c.paiement === "compte" ? esc(compteCourt(c)) : "payée par le client" + (c.acompte ? (c.acompte.paye ? " · acompte payé ✓" : " · acompte à payer") : "")) + " · réf. " + esc(c.ref) + "</span>" +
      (c.detail ? '<span class="ch-muted ch-petit">' + esc(c.detail) + "</span>" : "") + (acts ? '<div class="ho-actions">' + acts + "</div>" : "") + "</div>";
  }
  function compteCourt(c) { return hotel() ? "note de la chambre " + c.reference : "réglée par nous" + (c.reference ? " (réf. " + c.reference + ")" : ""); }
  function chargerCourses(silencieux) {
    if (!silencieux) $("#liste").innerHTML = '<p class="ch-muted ch-centre">Chargement…</p>';
    api("liste").then(function (j) {
      if (!j.ok) { if (!silencieux) $("#liste").innerHTML = '<p class="ch-msg">' + esc(j.message || "Erreur.") + "</p>"; return; }
      etat.courses = (j.avenir || []).concat(j.passees || []);
      var na = (j.avenir || []).length, h = '<p class="ch-lab">À venir</p>';
      h += na ? j.avenir.map(function (c, i) { return ligne(c, i); }).join("") : '<p class="ch-muted">Aucune course à venir.</p>';
      if ((j.passees || []).length) h += '<p class="ch-lab ho-sep">Passées et annulées</p>' + j.passees.map(function (c, i) { return ligne(c, na + i); }).join("");
      $("#liste").innerHTML = h;
    });
  }
  $("#liste").addEventListener("click", function (e) {
    var q = e.target.closest("[data-qr]"), a = e.target.closest("[data-annuler]");
    if (q) { var c = etat.courses[+q.getAttribute("data-qr")]; qr($("#mQr"), location.origin + c.acompte.lien); $("#modalQr").hidden = false; return; }
    if (a) {
      var k = etat.courses[+a.getAttribute("data-annuler")];
      if (!window.confirm("Annuler la course de " + [k.client.prenom, k.client.nom].filter(Boolean).join(" ") + " (" + quandFr(k.priseEnCharge) + ") ?")) return;
      occupe(a, true);
      api("annuler", { ref: k.ref }).then(function (j) { occupe(a, false); if (!j.ok) { window.alert(j.message || "Annulation impossible."); return; } chargerCourses(); });
    }
  });
  $("#mFermer").addEventListener("click", function () { $("#modalQr").hidden = true; });
  $("#modalQr").addEventListener("click", function (e) { if (e.target === $("#modalQr")) $("#modalQr").hidden = true; });

  /* ---------- Relevé du mois ---------- */
  function moisCourant() { return etat.hotel ? etat.hotel.maintenant.date.slice(0, 7) : new Date().toISOString().slice(0, 7); }
  function moisFr(m) { var t = new Date(m + "-15T12:00:00Z").toLocaleDateString("fr-FR", { month: "long", year: "numeric" }); return t.charAt(0).toUpperCase() + t.slice(1); }
  function decaler(m, k) { var a = +m.slice(0, 4), b = +m.slice(5, 7) - 1 + k; a += Math.floor(b / 12); b = ((b % 12) + 12) % 12; return a + "-" + ("0" + (b + 1)).slice(-2); }
  function chargerReleve() {
    var box = $("#releve"); box.innerHTML = '<p class="ch-muted ch-centre">Chargement…</p>';
    api("releve", { mois: etat.mois }).then(function (j) {
      if (!j.ok) { box.innerHTML = '<p class="ch-msg">' + esc(j.message || "Erreur.") + "</p>"; return; }
      var R = j.releve, h = '<div class="ch-mois"><button type="button" class="ch-btn" data-m="-1" aria-label="Mois précédent">‹</button><p class="ch-lab ch-centre">' + esc(moisFr(R.mois)) + '</p><button type="button" class="ch-btn" data-m="1" aria-label="Mois suivant">›</button></div>';
      h += R.lignes.length ? '<table class="ch-table">' + R.lignes.map(function (l) {
        return "<tr><td>" + esc(new Date(l.priseEnCharge).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })) + "<br><span class=\"ch-muted ch-petit\">" + esc(l.client) + "</span></td><td>" + esc(l.trajet) + "<br><span class=\"ch-muted ch-petit\">" + (l.paiement === "compte" ? (hotel() ? "Note de la chambre " + esc(l.reference) : "Réglée par nous" + (l.reference ? " · réf. " + esc(l.reference) : "")) + (l.regle ? " · réglée ✓" : "") : "Payée par le client") + (l.effectuee ? " · commission " + esc(eur(l.commission)) : " · à venir") + "</span></td><td>" + esc(eur(l.prix)) + "</td></tr>";
      }).join("") + "</table>" : '<p class="ch-muted">Aucune course ce mois-ci.</p>';
      h += '<div class="ch-totaux"><span>' + (hotel() ? "Courses sur la note des chambres" : "Courses réglées par nous") + '</span><b>' + esc(eur(R.totalCompte)) + "</b>" + (R.dejaRegle ? "<span>Déjà réglé à ELEV8</span><b>− " + esc(eur(R.dejaRegle)) + "</b>" : "") +
        "<span>Votre commission (" + String(R.commissionPct).replace(".", ",") + " %, courses effectuées)</span><b>− " + esc(eur(R.commission)) + "</b>" +
        "<span>" + (R.net >= 0 ? "Reste à régler à ELEV8" : "ELEV8 vous doit") + "</span><b>" + esc(eur(Math.abs(R.net))) + "</b></div>";
      h += '<p class="ch-muted ch-petit">Relevé indicatif. ELEV8 vous envoie sa facture et sa note de commission en début de mois suivant.</p>';
      box.innerHTML = h;
    });
  }
  $("#releve").addEventListener("click", function (e) { var m = e.target.closest("[data-m]"); if (m) { etat.mois = decaler(etat.mois, +m.getAttribute("data-m")); chargerReleve(); } });

  /* ---------- Code d'accès et démarrage ---------- */
  function ouvrir(P) {
    etat.hotel = P; $("#hoNom").textContent = P.nom; document.title = "ELEV8 · " + P.nom;
    $("#compteTitre").textContent = P.libelleCompte;
    $("#optCompte small").textContent = P.type === "hotel" ? "Le client ne paie rien au chauffeur. L'hôtel règle ELEV8 sur relevé mensuel." : "Le client ne paie rien au chauffeur. Nous réglons ELEV8 sur relevé mensuel.";
    $("#refLib").textContent = P.type === "hotel" ? "N° de chambre *" : "Référence (facultatif)";
    $("#reference").placeholder = P.type === "hotel" ? "" : "ex. événement, n° de commande, service";
    preparerFormulaire(); montrer("vueResa");
  }
  function demanderCode() {
    if (!$("#vueCode").hidden) return;
    api("presentation").then(function (j) {
      if (!j.ok) { if (j.status !== 404) { erreurLien(); msg($("#erreurTxt"), j.message || "Service momentanément indisponible. Réessayez."); } return; }
      $("#codeNom").textContent = j.partenaire.nom; $("#hoNom").textContent = j.partenaire.nom; document.title = "ELEV8 · " + j.partenaire.nom;
      montrer("vueCode"); setTimeout(function () { $("#code").focus(); }, 50);
    });
  }
  $("#codeForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var b = $("#btnCode"), code = $("#code").value.replace(/\D/g, "");
    if (code.length !== 6) { msg($("#codeMsg"), "Le code d'accès a 6 chiffres."); return; }
    occupe(b, true);
    api("connexion", { code: code }).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#codeMsg"), j.message || "Code incorrect."); $("#code").select(); return; }
      ecrireLocal(j.session); $("#code").value = ""; msg($("#codeMsg"), ""); ouvrir(j.partenaire);
    });
  });
  if (!/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(LIEN)) { erreurLien(); return; }
  if (!lireLocal()) demanderCode();
  else api("etat").then(function (j) {
    if (j.ok) ouvrir(j.partenaire);
    else if (j.status !== 401 && j.status !== 404) { erreurLien(); msg($("#erreurTxt"), j.message || "Service momentanément indisponible. Réessayez."); }
  });
})();
