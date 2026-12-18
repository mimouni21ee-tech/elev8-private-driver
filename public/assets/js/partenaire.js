/* ELEV8 — page du chauffeur partenaire (/partenaire/#<jeton>)
   Affiche la course confiée par ELEV8 (prix fixe, non modifiable) et enregistre les étapes :
   client à bord · arrivé (encaissement par le lien ELEV8 : QR code / SMS) · espèces · course terminée. */
(function () {
  "use strict";
  var $ = function (s) { return document.querySelector(s); };
  var t = (location.hash || "").replace(/^#/, "").trim();
  var course = null, suivi = null, wake = null;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function eur(n) { return (Math.round(n * 100) / 100).toFixed(2).replace(".", ",") + " €"; }
  function heure(iso) { return new Date(iso).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }).replace(":", "h"); }
  function quand(iso) { return new Date(iso).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", weekday: "long", day: "numeric", month: "long" }) + " à " + heure(iso); }
  function msg(txt, info) { $("#msg").textContent = txt || ""; $("#msg").classList.toggle("is-info", !!info); }

  function api(action) {
    return fetch("/partenaire-api", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: t, action: action }), cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return { ok: false, message: "Réponse illisible." }; }); })
      .catch(function () { return { ok: false, message: "Pas de connexion : réessayez." }; });
  }
  function erreur(m) { $("#vCourse").hidden = true; $("#vErreur").hidden = false; if (m) $("#eTxt").textContent = m; }

  function qr(texte) {
    var el = $("#cQr");
    if (el.getAttribute("data-qr") === texte) return;
    try { var q = window.qrcode(0, "M"); q.addData(texte); q.make(); el.innerHTML = q.createSvgTag({ cellSize: 6, margin: 0, scalable: true }); el.setAttribute("data-qr", texte); }
    catch (e) { el.textContent = texte; }
  }
  function reveil(on) {
    try {
      if (on && !wake && navigator.wakeLock) navigator.wakeLock.request("screen").then(function (w) { wake = w; w.addEventListener("release", function () { wake = null; }); }).catch(function () {});
      if (!on && wake) { wake.release(); wake = null; }
    } catch (e) { /* ignoré */ }
  }

  function rendre(c) {
    course = c;
    $("#vErreur").hidden = true; $("#vCourse").hidden = false;
    var E = c.etapes || {}, P = c.paiement || {}, C = c.client || {};
    var paye = P.statut === "paye", tpe = !!c.onyva;
    $("#cRef").textContent = c.ref;
    var chip = c.termine ? ["Terminée", "ok"] : paye ? ["Payée", "ok"] : E.arriveLe ? ["À encaisser", "att"] : E.aBordLe ? ["Client à bord", "att"] : ["À venir", "att"];
    $("#cStatut").textContent = chip[0]; $("#cStatut").className = "ch-chip ch-chip--" + chip[1];
    $("#cMontant").textContent = eur(c.montant) + " TTC";
    $("#cTrajet").innerHTML = "<b>" + esc(c.depart) + "</b> → <b>" + esc(c.destination) + "</b><br>" +
      esc([[C.prenom, C.nom].filter(Boolean).join(" "), c.vehicule, c.passagers + " pass."].filter(Boolean).join(" · "));
    $("#cQuand").textContent = "Prise en charge " + quand(c.priseEnCharge);
    $("#cAppel").href = "tel:" + (C.telephone || ""); $("#cAppel").hidden = !C.telephone;
    $("#cGps").href = "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(E.aBordLe ? c.destination : c.depart);
    $("#cGps").textContent = E.aBordLe ? "Itinéraire (dépose)" : "Itinéraire (prise en charge)";

    // course ONYVA : mode « terminal de paiement » (solde, QR code, SMS, espèces) ; les étapes se font dans ONYVA
    $("#bBord").hidden = tpe || !!E.aBordLe || paye || c.termine;
    $("#bArrive").hidden = tpe || !E.aBordLe || !!E.arriveLe || paye || c.termine;
    var encaisser = (tpe || !!E.arriveLe) && !paye && !(c.termine && !tpe);
    $("#cContact").hidden = tpe;
    if (tpe && !paye) { $("#cStatut").textContent = "Solde à encaisser"; $("#cStatut").className = "ch-chip ch-chip--att"; }
    $("#bPayer").hidden = !encaisser;
    if (encaisser) {
      if (P.lien) {
        qr(P.lien);
        $("#cSms").href = "sms:" + (C.telephone || "") + "?&body=" + encodeURIComponent("ELEV8 Private Driver — règlement de votre trajet " + c.ref + " : " + eur(c.montant) + " TTC (prix fixe).\nPaiement sécurisé (Apple Pay ou carte) : " + P.lien);
        $("#cSms").hidden = false;
        $("#payMsg").textContent = P.statut === "en_cours" ? "Paiement en cours de validation par la banque…" : (C.email ? "Le lien a aussi été envoyé par e-mail au client. " : "") + "L'écran se met à jour dès que le paiement est reçu.";
        $("#payMsg").classList.add("is-info");
      } else {
        $("#cQr").innerHTML = ""; $("#cQr").removeAttribute("data-qr"); $("#cSms").hidden = true;
        $("#payMsg").textContent = P.statut === "en_cours" ? "Paiement en cours de validation par la banque…" : "Lien de paiement indisponible : appelez ELEV8 au 06 26 92 72 18.";
      }
    }
    reveil(encaisser);
    $("#bPaye").hidden = !paye || (c.termine && !tpe);
    $("#btnTerminer").hidden = tpe;
    if (tpe) $("#tpeFin").hidden = !paye || c.termine;
    if (paye) $("#payeTxt").textContent = "✓ Payée " + (P.moyen === "espèces" ? "en espèces (déclaré)" : "par carte sur le compte ELEV8") + (P.payeLe ? " à " + heure(P.payeLe) : "") + " — " + eur(c.montant);
    $("#bFini").hidden = !c.termine || tpe;
    if (c.termine && E.termineLe) $("#finiTxt").textContent = "Course terminée à " + heure(E.termineLe) + ". Merci !";

    clearInterval(suivi); suivi = null;
    if (encaisser) suivi = setInterval(function () { if (!document.hidden) api("etat").then(function (j) { if (j.ok) rendre(j.course); }); }, 4000);
  }

  function etape(action, btn, confirmation) {
    if (confirmation && !confirm(confirmation)) return;
    btn.classList.add("is-busy"); msg("");
    api(action).then(function (j) {
      btn.classList.remove("is-busy");
      if (!j.ok) { msg(j.message || "Action impossible."); if (j.course) rendre(j.course); return; }
      rendre(j.course);
      if (navigator.vibrate) navigator.vibrate(60);
    });
  }
  $("#btnBord").addEventListener("click", function () { etape("a_bord", this); });
  $("#btnArrive").addEventListener("click", function () { etape("arrive", this); });
  $("#btnEspeces").addEventListener("click", function () { etape("especes", this, "Confirmer : le client vous a payé " + eur(course.montant) + " en espèces ? ELEV8 en est informé."); });
  $("#btnTerminer").addEventListener("click", function () { etape("terminer", this); });

  if (!/^[A-Za-z0-9_-]{32}$/.test(t)) { erreur(); return; }
  api("etat").then(function (j) { if (j.ok) rendre(j.course); else erreur(j.message); });
  window.addEventListener("hashchange", function () { location.reload(); });
})();
