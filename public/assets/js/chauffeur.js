/* ==========================================================================
   ELEV8 — espace chauffeur (/chauffeur) : saisie d'une course sur place,
   prix de la grille, lien de paiement Stripe (QR code / SMS), encaissement
   hors Stripe (Tap to Pay Indy, TPE, espèces), « Course terminée ».
   Session : localStorage (jeton signé par le serveur, prolongé automatiquement).
   ========================================================================== */
(function () {
  "use strict";
  var API = "/chauffeur-api";
  var CLE = "elev8.chauffeur.session", CLE_APP = "elev8.chauffeur.apporteurs";
  var $ = function (s) { return document.querySelector(s); };
  var etat = { stripe: false, moyens: [], estimation: null, course: null, suivi: 0, wake: null };

  /* ---------- Stockage local (protégé : certains modes privés le refusent) ---------- */
  function lireLocal(k) { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } }
  function ecrireLocal(k, v) { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) { /* ignoré */ } }

  /* ---------- Appel de l'API ---------- */
  function api(action, data) {
    var corps = Object.assign({ action: action, session: lireLocal(CLE) }, data || {});
    return fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corps), cache: "no-store" })
      .then(function (r) {
        return r.json().catch(function () { return { ok: false, message: "Réponse illisible." }; }).then(function (j) {
          if (j && j.session) ecrireLocal(CLE, j.session);
          if (r.status === 401 && action !== "connexion") { ecrireLocal(CLE, ""); afficherLock("Session expirée : saisissez le mot de passe."); }
          j.status = r.status; return j;
        });
      })
      .catch(function () { return { ok: false, status: 0, message: "Pas de réseau. Réessayez." }; });
  }

  /* ---------- Formats ---------- */
  function eur(n) { return (Math.round(n * 100) / 100).toFixed(2).replace(".", ",") + " €"; }
  function num(v) { var n = parseFloat(String(v || "").replace(/\s/g, "").replace(",", ".")); return isFinite(n) ? n : NaN; }
  function heureFr(iso) { return new Date(iso).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }); }
  function dateHeureFr(iso) { return new Date(iso).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function msg(el, t, info) { el.textContent = t || ""; el.classList.toggle("is-info", !!info); }
  function occupe(btn, oui) { btn.classList.toggle("is-busy", !!oui); }

  /* ---------- Vues ---------- */
  var VUES = ["vueLock", "vueSaisie", "vueCourse", "vueCompteur", "vueJour", "vueHotels"];
  function montrer(id) {
    VUES.forEach(function (v) { $("#" + v).hidden = v !== id; });
    $("#onglets").hidden = id === "vueLock";
    document.querySelectorAll(".ch-tab").forEach(function (t) { t.classList.toggle("is-on", t.getAttribute("data-vue") === id); });
    if (id !== "vueCourse") arreterSuivi();
    window.scrollTo(0, 0);
  }
  function afficherLock(t) { montrer("vueLock"); msg($("#lockMsg"), t || ""); }
  function ouvert(j) {
    etat.stripe = !!j.stripe; etat.moyens = j.moyens || []; etat.onyva = !!j.onyva;
    if (j.tarifs) { etat.tarifs = j.tarifs; afficherTarifs(); }
    $("#badgeTest").hidden = !j.test;
    if (window.Compteur && window.Compteur.reprendre()) return;      // course au compteur en cours : on la reprend
    montrer("vueSaisie");
  }

  $("#lockForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var b = e.submitter || $("#lockForm button"); occupe(b, true);
    api("connexion", { motDePasse: $("#mdp").value }).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#lockMsg"), j.message || "Connexion impossible."); return; }
      $("#mdp").value = ""; ouvert(j);
    });
  });
  document.querySelectorAll(".ch-tab").forEach(function (t) {
    t.addEventListener("click", function () {
      var v = t.getAttribute("data-vue");
      if (v === "vueJour") chargerJour();
      if (v === "vueHotels") chargerHotels();
      montrer(v);
    });
  });

  /* ---------- Saisie ---------- */
  function quand() { return document.querySelector('input[name="quand"]:checked').value; }
  function vehicule() { return document.querySelector('input[name="vehicule"]:checked').value; }
  function trajet() {
    return { depart: $("#f-from").value.trim(), destination: $("#f-to").value.trim(), vehicule: vehicule(), passagers: $("#passagers").value,
      quand: quand(), date: $("#date").value, heure: $("#heure").value,
      trajet: choix("trajetType") || "simple", periode: choix("periode") || "jour", attenteMin: attente() };
  }
  function choix(nom) { var r = document.querySelector('input[name="' + nom + '"]:checked'); return r ? r.value : ""; }
  function attente() { var a = parseInt($("#attenteAutre").value, 10); return a > 0 ? Math.min(a, 1440) : (parseInt(choix("attente"), 10) || 0); }
  document.querySelectorAll('input[name="quand"]').forEach(function (r) {
    r.addEventListener("change", function () {
      var tard = quand() === "plus_tard";
      $("#blocPlusTard").hidden = !tard;
      if (tard && !$("#date").value) {
        var d = new Date(Date.now() + 3600000), p = function (n) { return ("0" + n).slice(-2); };
        $("#date").value = d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
        $("#heure").value = p(d.getHours()) + ":" + p(Math.floor(d.getMinutes() / 5) * 5);
      }
      invaliderPrix();
    });
  });
  ["#f-from", "#f-to", "#passagers", "#date", "#heure"].forEach(function (s) { $(s).addEventListener("change", invaliderPrix); });
  document.querySelectorAll('input[name="vehicule"]').forEach(function (r) { r.addEventListener("change", invaliderPrix); });
  // 5 passagers et plus : Van obligatoire (Confort = 4 places)
  $("#passagers").addEventListener("change", function () { if (+$("#passagers").value > 4) { var v = document.querySelector('input[name="vehicule"][value="van"]'); if (v && !v.checked) { v.checked = true; invaliderPrix(); } } });
  document.querySelector('input[name="vehicule"][value="confort"]').addEventListener("change", function () { if (+$("#passagers").value > 4) { $("#passagers").value = "4"; } });
  function invaliderPrix() {
    etat.periodeManuelle = false;
    if (!etat.estimation) return;
    etat.estimation = null;
    $("#prixGrille").textContent = "—"; $("#prixDetail").textContent = "Trajet modifié : recalculez le prix.";
  }

  // Ma position (GPS) → adresse
  $("#btnPosition").addEventListener("click", function () {
    var b = this;
    if (!navigator.geolocation) { msg($("#prixMsg"), "Position indisponible sur ce téléphone."); return; }
    occupe(b, true); msg($("#prixMsg"), "Recherche de votre position…", true);
    navigator.geolocation.getCurrentPosition(function (pos) {
      api("position", { lat: pos.coords.latitude, lon: pos.coords.longitude }).then(function (j) {
        occupe(b, false);
        if (!j.ok) { msg($("#prixMsg"), "Position trouvée, mais pas l'adresse exacte : saisissez-la (nom de l'hôtel, rue…)."); return; }
        $("#f-from").value = j.adresse; msg($("#prixMsg"), "Position : " + j.adresse + " (précisez le nom de l'hôtel si besoin).", true);
        invaliderPrix();
        if (!$("#f-to").value.trim()) $("#f-to").focus();
      });
    }, function (err) {
      occupe(b, false);
      msg($("#prixMsg"), erreurGps(err));
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });

  // Prix taxi réglementé : km de l'itinéraire (serveur), puis recalcul instantané à chaque touche
  function r2(x) { return Math.round(x * 100) / 100; }
  function calculTaxi(e) {
    var T = e.taxi.tarifs, ar = choix("trajetType") === "ar", nuit = choix("periode") === "nuit";
    var lettre = ar ? (nuit ? "B" : "A") : (nuit ? "D" : "C");
    var km = Math.round((ar ? 2 : 1) * e.distanceKm * 10) / 10, att = attente();
    var lignes = [["Prise en charge", T.priseEnCharge], [String(km).replace(".", ",") + " km × " + eur(T.km[lettre]) + " (tarif " + lettre + ")", r2(km * T.km[lettre])]];
    if (att) lignes.push(["Attente " + (att >= 60 ? Math.floor(att / 60) + " h" + (att % 60 ? " " + ("0" + att % 60).slice(-2) : "") : att + " min") + " × " + eur(T.attenteHeure) + "/h", r2(att / 60 * T.attenteHeure)]);
    var brut = r2(lignes.reduce(function (s, l) { return s + l[1]; }, 0));
    return { montant: Math.max(T.minimum, Math.round(brut)), brut: brut, lignes: lignes, lettre: lettre, km: km };
  }
  function afficherTaxi() {
    var e = etat.estimation;
    if (!e || e.statut !== "estimation" || !e.taxi) return;
    var x = calculTaxi(e);
    e.montant = x.montant;
    $("#prixGrille").textContent = eur(x.montant);
    $("#prixLignes").innerHTML = x.lignes.map(function (l) { return "<li><span>" + esc(l[0]) + "</span><b>" + eur(l[1]) + "</b></li>"; }).join("") +
      (x.montant !== x.brut ? '<li class="ch-detail__arrondi"><span>Arrondi à l\'euro</span><b>' + eur(x.brut) + " → " + eur(x.montant) + "</b></li>" : "");
    var auto = e.taxi.periodeAuto === "nuit" ? "nuit (" + ({ nuit: "19 h – 7 h", dimanche: "dimanche", ferie: "jour férié" }[e.taxi.motifPeriode] || "nuit") + ")" : "jour";
    $("#prixDetail").textContent = String(e.distanceKm).replace(".", ",") + " km aller" + (e.dureeMin ? " · ≈ " + e.dureeMin + " min" : "") + " · tarif automatique : " + auto;
    $("#montant").value = String(x.montant) + ",00";
    $("#motif").value = "";
    majMotif();
  }
  ["trajetType", "periode", "attente"].forEach(function (nom) {
    document.querySelectorAll('input[name="' + nom + '"]').forEach(function (r) {
      r.addEventListener("change", function () {
        if (nom === "periode") etat.periodeManuelle = true;
        if (nom === "attente") $("#attenteAutre").value = "";
        afficherTaxi();
      });
    });
  });
  $("#attenteAutre").addEventListener("input", afficherTaxi);
  function cocher(nom, v) { var r = document.querySelector('input[name="' + nom + '"][value="' + v + '"]'); if (r) r.checked = true; }

  $("#btnPrix").addEventListener("click", function () {
    var t = trajet(), b = this;
    if (t.depart.length < 3 || t.destination.length < 3) { msg($("#prixMsg"), "Indiquez la prise en charge et la destination."); return; }
    if (!etat.periodeManuelle) t.periode = "auto";
    occupe(b, true); msg($("#prixMsg"), "Calcul du prix…", true);
    api("estimer", t).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#prixMsg"), j.message || "Calcul impossible."); return; }
      msg($("#prixMsg"), "");
      var e = etat.estimation = j.estimation;
      $("#blocPrix").hidden = false; $("#blocClient").hidden = false;
      if (e.statut === "estimation" && e.taxi) {
        if (!etat.periodeManuelle) cocher("periode", e.taxi.periodeAuto);
        afficherTaxi();
      } else {
        $("#prixGrille").textContent = "Prix libre"; $("#prixLignes").innerHTML = "";
        $("#prixDetail").textContent = e.message || "Fixez le prix avec le client.";
        $("#montant").value = "";
        majMotif();
      }
      $("#blocPrix").scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
  function majMotif() {
    var e = etat.estimation, m = num($("#montant").value);
    var diff = e && e.statut === "estimation" && isFinite(m) && Math.abs(m - e.montant) >= 0.005;
    $("#blocMotif").hidden = !diff;
  }
  $("#montant").addEventListener("input", majMotif);


  // Apporteurs déjà utilisés (mémorisés sur ce téléphone)
  function apporteurs() { try { return JSON.parse(lireLocal(CLE_APP) || "[]"); } catch (e) { return []; } }
  function majApporteurs() { $("#apporteurs").innerHTML = apporteurs().map(function (a) { return '<option value="' + esc(a) + '">'; }).join(""); }
  majApporteurs();

  // Validation (accord du client)
  $("#saisie").addEventListener("submit", function (e) {
    e.preventDefault();
    var b = $("#btnValider"), m = num($("#montant").value);
    document.querySelectorAll(".is-bad").forEach(function (x) { x.classList.remove("is-bad"); });
    if (!etat.estimation) { msg($("#valMsg"), "Calculez d'abord le prix."); return; }
    if (!(m >= 1)) { $("#montant").classList.add("is-bad"); msg($("#valMsg"), "Indiquez le prix convenu."); return; }
    if (!$("#blocMotif").hidden && $("#motif").value.trim().length < 3) { $("#motif").classList.add("is-bad"); msg($("#valMsg"), "Indiquez le motif de l'ajustement du prix."); return; }
    if ($("#nom").value.trim().length < 2) { $("#nom").classList.add("is-bad"); msg($("#valMsg"), "Indiquez le nom du client (justificatif de réservation)."); return; }
    var t = trajet();
    var data = Object.assign(t, { montant: m, motif: $("#motif").value.trim(), apporteur: $("#apporteur").value.trim(),
      client: { prenom: $("#prenom").value.trim(), nom: $("#nom").value.trim(), telephone: $("#tel").value.trim(), email: $("#email").value.trim() } });
    occupe(b, true); msg($("#valMsg"), "Enregistrement…", true);
    api("creer", data).then(function (j) {
      occupe(b, false);
      if (!j.ok) {
        msg($("#valMsg"), j.message || "Enregistrement impossible.");
        var ids = { depart: "#f-from", destination: "#f-to", nom: "#nom", telephone: "#tel", email: "#email", montant: "#montant", motif: "#motif", horaire: "#heure" };
        (j.champs || []).forEach(function (c) { if (ids[c]) $(ids[c]).classList.add("is-bad"); });
        return;
      }
      msg($("#valMsg"), "");
      if (data.apporteur) { var l = apporteurs().filter(function (a) { return a !== data.apporteur; }); l.unshift(data.apporteur); ecrireLocal(CLE_APP, JSON.stringify(l.slice(0, 12))); majApporteurs(); }
      etat.stripe = j.stripe !== false && etat.stripe;
      viderSaisie();
      afficherCourse(j.course);
    });
  });
  function viderSaisie() {
    $("#saisie").reset(); etat.estimation = null;
    $("#blocPrix").hidden = true; $("#blocClient").hidden = true; $("#blocPlusTard").hidden = true; $("#blocMotif").hidden = true;
    $("#prixGrille").textContent = "—"; $("#prixDetail").textContent = ""; $("#prixLignes").innerHTML = "";
    etat.periodeManuelle = false;
  }

  /* ---------- Course : paiement et suivi ---------- */
  var PAYE = ["paye", "rembourse_partiel"];
  function lienComplet(c) { return location.origin + c.lien; }
  function texteSms(c) {
    return "ELEV8 Private Driver — course " + c.ref + " : " + eur(c.montant) + " TTC.\nPaiement sécurisé (Apple Pay ou carte) : " + lienComplet(c);
  }
  /* ---------- SMS prêts à envoyer : confirmation, rappel de la veille, demande d'avis ---------- */
  var MC = (window.SITE_CONFIG && window.SITE_CONFIG.messagesChauffeur) || {};
  var CT = (window.SITE_CONFIG && window.SITE_CONFIG.contact) || {};
  function jourFr(iso) { return new Date(iso).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", weekday: "long", day: "numeric", month: "long" }); }
  function hFr(iso) { return heureFr(iso).replace(":", "h"); }
  function cleJour(ms) { return new Date(ms).toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" }); }
  function quandFr(iso) {
    var j = cleJour(Date.parse(iso));
    if (j === cleJour(Date.now())) return "aujourd'hui";
    if (j === cleJour(Date.now() + 864e5)) return "demain";
    return "le " + jourFr(iso);
  }
  function voiture(c) {
    var O = c.onyva && c.onyva.chauffeur;
    if (O) return [O.vehicule, O.couleur, O.plaque].filter(Boolean).join(" ");      // véhicule réel du chauffeur ONYVA
    var v = ((c.trajet && c.trajet.vehicule) || "").split(" — ")[0];
    return /van/i.test(v) ? "Van" : "Confort";
  }
  function chauffeurNom(c) { var O = c.onyva && c.onyva.chauffeur; return O && O.prenom ? O.prenom : (MC.chauffeur || "David"); }
  function eurSms(m) { return Math.round(m * 100) % 100 ? eur(m) : String(Math.round(m)) + " €"; }
  function lienSms(tel, texte) { return "sms:" + (tel || "") + "?&body=" + encodeURIComponent(texte); }
  function texteConfirmation(c) {
    var T = c.trajet || {}, C = c.client || {}, n = +T.passagers || 1;
    var l = [
      "Bonjour " + ([C.prenom, C.nom].filter(Boolean).join(" ") || "") + ",",
      "Votre trajet avec ELEV8 Private Driver est confirmé.",
      "",
      "Date : " + jourFr(c.priseEnCharge) + " à " + hFr(c.priseEnCharge),
      "Prise en charge : " + (T.depart || ""),
      "Dépose : " + (T.destination || ""),
      n + " passager" + (n > 1 ? "s" : "") + " · " + voiture(c),
      "Prix fixe : " + eurSms(c.montant) + " TTC"
    ];
    if (c.partenaire) {
      l.push("Règlement en fin de trajet, par carte ou Apple Pay, via le lien de paiement sécurisé ELEV8 que vous recevrez à l'arrivée.");
      l.push("", "Votre chauffeur ELEV8 vous attendra à l'heure prévue. Une question : " + (CT.telephoneAffiche || ""), "Réf. " + c.ref, "Merci de votre confiance.");
      return l.join("\n");
    }
    if (["en_attente", "expire"].indexOf(c.statut) >= 0 && c.lien) l.push((MC.paiement || "Paiement à bord ou en ligne :") + " " + lienComplet(c));
    l.push("", "Votre chauffeur : " + (MC.chauffeur || "David") + " · " + (CT.telephoneAffiche || ""), "Réf. " + c.ref, "Merci de votre confiance.");
    return l.join("\n");
  }
  function texteRappel(c) {
    var T = c.trajet || {}, C = c.client || {};
    return "Bonjour " + (C.prenom || C.nom || "") + ", petit rappel de votre trajet ELEV8 " + quandFr(c.priseEnCharge) + " à " + hFr(c.priseEnCharge) + " : " +
      (T.depart || "") + " → " + (T.destination || "") + ". " + (c.onyva && c.onyva.chauffeur ? "Votre chauffeur " + chauffeurNom(c) : c.partenaire ? "Votre chauffeur ELEV8" : (MC.chauffeur || "David")) + " vous attendra à l'heure prévue (" + voiture(c) + (c.onyva && c.onyva.chauffeur ? "" : " noire") + "). " +
      "Une question ? " + (CT.telephoneAffiche || "") + ". Réf. " + c.ref;
  }
  function texteAvis(c) {
    var C = c.client || {};
    // le lien seul sur sa ligne, annoncé juste avant : le client voit tout de suite où toucher
    return "Merci " + (C.prenom || C.nom || "") + " d'avoir voyagé avec ELEV8 Private Driver !\n\n" +
      "Si le trajet vous a plu, laissez-nous un avis Google en 1 minute : touchez simplement le lien ci-dessous 👇\n" +
      (MC.lienAvisGoogle || "") + "\n\nMerci beaucoup !\nL'équipe ELEV8";
  }
  function rendreMessages(c) {
    var annule = ["annule", "remplace"].indexOf(c.statut) >= 0 || c.etape === "annulee";
    $("#cMessages").hidden = annule || !c.trajet;
    if ($("#cMessages").hidden) return;
    var tel = (c.client && c.client.telephone) || "", fini = c.etape === "realisee", aVenir = Date.parse(c.priseEnCharge) > Date.now();
    $("#cSmsConfirm").href = lienSms(tel, texteConfirmation(c));
    $("#cSmsRappel").href = lienSms(tel, texteRappel(c));
    $("#cSmsAvis").href = lienSms(tel, texteAvis(c));
    $("#cSmsConfirm").hidden = fini;
    $("#cSmsRappel").hidden = fini || !aVenir;
    $("#cSmsAvis").hidden = !MC.lienAvisGoogle;
    $("#cMessagesInfo").textContent = tel ? "" : "Pas de numéro client enregistré : choisissez le destinataire dans Messages.";
  }

  function chip(c) {
    if (c.etape === "realisee") return ["Terminée", "ok"];
    if (PAYE.indexOf(c.statut) >= 0) return ["Payée", "ok"];
    if (c.statut === "en_cours") return ["Paiement en cours", "att"];
    if (c.statut === "a_verifier") return ["À vérifier", "ko"];
    if (c.statut === "en_attente" && c.pro && c.pro.paiement === "compte") return ["Réglée par " + (c.pro.type === "hotel" ? "l'hôtel" : "le partenaire"), "att"];
    if (c.statut === "en_attente") return ["À encaisser", "att"];
    if (c.statut === "expire") return ["Lien expiré", "ko"];
    return [c.statutLibelle || c.statut, "ko"];
  }
  function afficherCourse(c) {
    etat.course = c;
    montrer("vueCourse");
    rendreCourse(c);
    if (["en_attente", "en_cours"].indexOf(c.statut) >= 0) demarrerSuivi();
  }
  function rendreCourse(c) {
    etat.course = c;
    var k = chip(c);
    $("#cRef").textContent = c.ref;
    $("#cStatut").textContent = k[0]; $("#cStatut").className = "ch-chip ch-chip--" + k[1];
    $("#cMontant").textContent = eur(c.montant);
    var T = c.trajet || {}, C = c.client || {};
    $("#cTrajet").innerHTML = "<b>" + esc(T.depart || "") + "</b> → <b>" + esc(T.destination || "") + "</b><br>" +
      esc([[C.prenom, C.nom].filter(Boolean).join(" "), (T.vehicule || "").split(" — ")[0], T.passagers ? T.passagers + " pass." : "", c.apporteur ? "via " + c.apporteur : "", c.pro && c.pro.paiement === "compte" ? (c.pro.type === "hotel" ? "sur la note de la chambre " + c.pro.reference : "réglée par " + c.pro.nom + (c.pro.reference ? " (réf. " + c.pro.reference + ")" : "")) + " · relevé mensuel" : ""].filter(Boolean).join(" · "));
    $("#cJustif").textContent = "Réservation enregistrée le " + dateHeureFr(c.reservationLe) + " — prise en charge " + dateHeureFr(c.priseEnCharge) +
      (c.ajustement ? " — prix ajusté (grille " + (c.ajustement.de != null ? eur(c.ajustement.de) : "—") + ") : " + c.ajustement.motif : "");

    rendreMessages(c);
    rendreOnyva(c);
    rendrePartenaire(c);
    var aPayer = ["en_attente", "expire"].indexOf(c.statut) >= 0, paye = PAYE.indexOf(c.statut) >= 0;
    var surOnyva = !!(c.onyva && c.onyva.etat !== "annulee");
    var noteHotel = !!(c.pro && c.pro.paiement === "compte");
    $("#cPayer").hidden = !(c.statut === "en_attente" || c.statut === "en_cours") || !!c.partenaire || surOnyva || noteHotel;   // confiée : le partenaire encaisse avec son lien
    var secours = !!(c.partenaire && !c.partenaire.retire) && !surOnyva;   // confiée à un chauffeur : clôture à la main possible
    $("#cAutre").hidden = !aPayer || surOnyva || (!!c.partenaire && !secours);
    $("#cAutreTitre").textContent = secours ? "Porte de secours : le chauffeur n'a pas utilisé son lien ? Indiquez comment le client a payé" : "Ou encaissé autrement";
    $("#cPaye").hidden = !(paye || c.statut === "a_verifier");
    $("#cAnnuler").hidden = !aPayer;

    if (!$("#cPayer").hidden) {
      dessinerQr(lienComplet(c));
      var tel = C.telephone || "";
      $("#cSms").href = "sms:" + tel + "?&body=" + encodeURIComponent(texteSms(c));
      msg($("#cStripeMsg"), c.statut === "en_cours" ? "Paiement en cours de validation par la banque…" : (etat.stripe ? "" : "Paiement en ligne désactivé sur ce site (PAIEMENT_STRIPE) : encaissez autrement."), c.statut === "en_cours");
      reveil(true);
    } else reveil(false);

    if (aPayer) {
      var ms = (etat.moyens.length ? etat.moyens : ["carte bancaire (Tap to Pay Indy)", "carte bancaire (TPE)", "espèces"]);
      if (secours) ms = ["espèces (encaissées par le partenaire)"].concat(ms);
      $("#cMoyens").innerHTML = ms.map(function (m) {
        return '<button type="button" class="ch-btn" data-moyen="' + esc(m) + '">' + esc(libelleMoyen(m)) + "</button>";
      }).join("");
      if (c.statut === "expire") msg($("#cAutreMsg"), "Le lien en ligne a expiré : encaissez par TPE, Tap to Pay ou espèces.", true);
    }
    if (paye || c.statut === "a_verifier") {
      $("#cPayeTxt").textContent = c.statut === "a_verifier" ? "Paiement à vérifier (double paiement ?) : voir /documents."
        : "✓ Payée " + (c.horsStripe ? "(" + libelleMoyen(c.horsStripe.moyen).toLowerCase() + ")" : "en ligne") + " à " + heureFr(c.payeLe) + " — " + eur(c.montant);
      var fini = c.etape === "realisee";
      $("#cTerminer").hidden = fini || c.statut === "a_verifier";
      if (fini) msg($("#cTerminerMsg"), "Course terminée à " + heureFr(c.realiseeLe) + ". Merci !", true);
    }
  }
  /* ---------- Course confiée à un chauffeur partenaire ---------- */
  var CLE_PART = "elev8.chauffeur.partenaires";
  function partenaires() { try { return JSON.parse(lireLocal(CLE_PART) || "[]"); } catch (e) { return []; } }
  function majPartenaires() { $("#partenaires").innerHTML = partenaires().map(function (x) { return '<option value="' + esc(x.nom) + '">'; }).join(""); }
  majPartenaires();
  $("#pNom").addEventListener("change", function () {
    var x = partenaires().filter(function (y) { return y.nom === $("#pNom").value.trim(); })[0];
    if (x) { if (!$("#pTel").value) $("#pTel").value = x.tel || ""; if (!$("#pPct").value) $("#pPct").value = String(x.pct).replace(".", ","); }
  });
  function telIntl(t) { t = String(t || "").replace(/[\s.\-()]/g, ""); if (/^0[1-9]\d{8}$/.test(t)) t = "33" + t.slice(1); return t.replace(/^\+/, ""); }
  function texteMission(c) {
    var T = c.trajet || {}, C = c.client || {};
    return ["Course ELEV8 " + c.ref, jourFr(c.priseEnCharge) + " à " + hFr(c.priseEnCharge), (T.depart || "") + " → " + (T.destination || ""),
      "Client : " + [C.prenom, C.nom].filter(Boolean).join(" ") + (C.telephone ? " · " + C.telephone : ""),
      "Prix fixe : " + eurSms(c.montant) + " TTC — payé à bord par le lien ELEV8 (non modifiable).",
      "Votre lien (à garder pour la course) : " + c.partenaire.lien].join("\n");
  }
  /* ---------- Course confiée sur ONYVA ---------- */
  function radio(nom, def) { var r = document.querySelector('input[name="' + nom + '"]:checked'); return r ? r.value : def; }
  function choixOnyva() { return radio("oPaiement", "carte"); }
  function typeOnyva() { return radio("oType", "indifferent"); }
  function diffOnyva() { return radio("oDiffusion", "onyva"); }
  var DIFF_AIDE = { onyva: "Tous les chauffeurs ONYVA vérifiés (Premium en premier) : la course part le plus vite possible.",
    reseau_prio: "Votre réseau de confiance la voit seul pendant 5 minutes, puis elle s'ouvre à tout ONYVA si personne ne l'a prise.",
    reseau_seul: "Seuls les chauffeurs de votre réseau de confiance la voient : elle ne sort jamais du cercle (clients exigeants)." };
  function calculOnyva(prix, mode) {
    var ac = Math.round(prix * (mode === "especes" ? 10 : 30)) / 100, com = Math.round(prix * 10) / 100;
    return { acompte: ac, solde: Math.round((prix - ac) * 100) / 100, part: Math.round((prix - com) * 100) / 100 };
  }
  function texteAcompte(c) {
    var O = c.onyva, C = c.client || {};
    return "Bonjour " + ([C.prenom, C.nom].filter(Boolean).join(" ") || "") + ", pour confirmer votre trajet ELEV8 du " + jourFr(c.priseEnCharge) + " à " + hFr(c.priseEnCharge) +
      ", merci de régler l'acompte de " + eurSms(O.acompte) + " par carte : " + location.origin + O.acompteLien + "\nLe solde (" + eurSms(O.solde) + ") se règle à bord" + (O.mode === "especes" ? " en espèces." : " par carte.") + " Réf. " + c.ref;
  }
  function rendreOnyva(c) {
    var O = c.onyva, annule = ["annule", "remplace", "rembourse"].indexOf(c.statut) >= 0 && !O, fini = c.etape === "realisee";
    var formOk = etat.onyva && c.statut === "en_attente" && !(c.partenaire) && (!O || O.etat === "annulee") && !fini;
    $("#cOnyva").hidden = annule || (!O && !formOk);
    if ($("#cOnyva").hidden) return;
    $("#oForm").hidden = !formOk; $("#oSuivi").hidden = !O || formOk;
    if (formOk) {
      var conv = typeOnyva() === "conventionne", comC = Math.round(c.montant * 10) / 100, note = !!(c.pro && c.pro.paiement === "compte");
      $("#oDiffAide").textContent = DIFF_AIDE[diffOnyva()];
      $("#oPaieBloc").hidden = conv || note;
      if (note && !conv) {
        $("#oCalcul").innerHTML = "Réglée par " + esc(c.pro.nom) + " : <b>rien à encaisser à bord</b>, pas d'acompte · vous versez <b>" + eur(Math.round(c.montant * 90) / 100) + "</b> au chauffeur (lundi).";
        $("#oAide").textContent = "Le client reçoit par SMS le chauffeur et son code de prise en charge. L'hôtel vous règle sur son relevé mensuel.";
        return;
      }
      if (conv) {
        $("#oCalcul").innerHTML = "Course conventionnée : <b>pas d'acompte</b>, le taxi encaisse la totalité (CPAM ou patient) · il vous doit <b>" + eur(comC) + "</b> de commission (à lui facturer)";
        $("#oAide").textContent = "Seuls les taxis conventionnés la voient. Quand l'un d'eux accepte, le client reçoit par SMS le chauffeur et son code de prise en charge.";
        return;
      }
      var k = calculOnyva(c.montant, choixOnyva()), imm = Date.parse(c.priseEnCharge) - Date.now() < 2 * 3600e3;
      $("#oCalcul").innerHTML = choixOnyva() === "especes"
        ? "Acompte <b>" + eur(k.acompte) + "</b> par carte (votre part) · solde <b>" + eur(k.solde) + "</b> en espèces au chauffeur · rien à reverser"
        : "Acompte <b>" + eur(k.acompte) + "</b> par carte · solde <b>" + eur(k.solde) + "</b> par votre lien à bord · vous reversez <b>" + eur(k.part) + "</b> au chauffeur";
      $("#oAide").textContent = imm ? "Course dans moins de 2 h : envoyez le lien d'acompte au client pendant l'appel ; la course part sur ONYVA dès qu'il est payé."
        : "La course part sur ONYVA tout de suite. Quand un chauffeur accepte, le client reçoit par SMS le chauffeur et le lien de l'acompte (30 min pour payer).";
      return;
    }
    var ch = O.chauffeur, et = {
      attente_acompte: "En attente de l'acompte du client : la course part sur ONYVA dès qu'il est payé.",
      publication: "Publication en cours…", publiee: "Publiée sur ONYVA" + (O.refOnyva ? " (" + O.refOnyva + ")" : "") + " · en attente d'un chauffeur",
      chauffeur: "Chauffeur : <b>" + esc(ch ? [ch.prenom, ch.societe ? "(" + ch.societe + ")" : ""].join(" ") : "") + "</b> · " + esc(ch ? [ch.vehicule, ch.couleur, ch.plaque].filter(Boolean).join(" ") : "") + (ch && ch.telephone ? " · " + esc(ch.telephone) : ""),
      terminee: "Course terminée par le chauffeur ONYVA", annulee: "Annulée sur ONYVA" + (O.annulation && O.annulation.motif === "acompte_non_paye" ? " : acompte non payé" : ""),
      echec_publication: "ONYVA n'a pas accepté la course : " + esc(O.erreur || "")
    };
    var conv = O.mode === "conventionne", DIFF = { onyva: "tout ONYVA", reseau_prio: "votre réseau d'abord", reseau_seul: "votre réseau seulement" }, TYP = { indifferent: "taxi ou VTC", taxi: "taxi", conventionne: "taxi conventionné" };
    $("#oEtat").innerHTML = (et[O.etat] || esc(O.etat)) + "<br><span class=\"ch-muted ch-petit\">" + (conv ? "Course conventionnée · pas d'acompte" : O.mode === "compte" ? "Réglée par le partenaire · rien à encaisser à bord" : "Client " + (O.mode === "especes" ? "en espèces" : "par carte") + " · acompte " + eur(O.acompte) + (O.acomptePaye ? " payé ✓" : " à payer") + " · solde à bord " + eur(O.solde)) + " · " + (TYP[O.typeChauffeur] || "taxi ou VTC") + " · " + (DIFF[O.diffusion] || "tout ONYVA") + "</span>";
    $("#oEtapes").innerHTML = (conv || O.mode === "compte" ? [] : [["Acompte payé", O.acomptePaye]]).concat([ ["Publiée sur ONYVA", ["publiee", "chauffeur", "terminee"].indexOf(O.etat) >= 0 || !!O.refOnyva], ["Chauffeur trouvé", !!ch], ["Terminée", O.etat === "terminee" || fini]])
      .map(function (e) { return '<li class="' + (e[1] ? "is-fait" : "") + '"><span>' + esc(e[0]) + "</span><b>" + (e[1] ? "✓" : "—") + "</b></li>"; }).join("");
    var A = O.annulation;
    $("#oComptes").textContent = A ? (A.tardive ? "Annulation tardive : acompte conservé, vous versez " + eur(A.indemnite) + " de dédommagement au chauffeur." : A.aRembourser ? "Plus de 24 h avant : remboursez l'acompte au client (dans /documents)." : "")
      : conv ? "Le taxi encaisse " + eur(O.prix) + " : il vous doit " + eur(O.commission) + " de commission, à lui facturer."
      : O.mode === "compte" ? "Réglée par le partenaire sur relevé mensuel : vous versez " + eur(O.part) + " au chauffeur (lundi)."
      : (O.mode === "especes" ? "Le chauffeur encaisse " + eur(O.solde) + " en espèces : rien à lui reverser." : "Le client paie " + eur(O.solde) + " par votre lien à bord : vous versez " + eur(O.part) + " au chauffeur (lundi).");
    var attente = !conv && O.mode !== "compte" && !O.acomptePaye && ["attente_acompte", "publiee", "chauffeur"].indexOf(O.etat) >= 0;
    $("#oAcompteBtns").hidden = !attente;
    if (attente) $("#oSmsAcompte").href = lienSms((c.client && c.client.telephone) || "", texteAcompte(c));
    $("#oRepublier").hidden = O.etat !== "echec_publication";
  }
  document.querySelectorAll('input[name="oPaiement"], input[name="oType"], input[name="oDiffusion"]').forEach(function (r) { r.addEventListener("change", function () { if (etat.course) rendreOnyva(etat.course); }); });
  $("#oConfier").addEventListener("click", function () {
    var c = etat.course; if (!c) return;
    var b = $("#oConfier"); occupe(b, true); msg($("#oMsg"), "Envoi à ONYVA…", true);
    api("onyva-confier", { ref: c.ref, paiement: c.pro && c.pro.paiement === "compte" && typeOnyva() !== "conventionne" ? "compte" : choixOnyva(), typeChauffeur: typeOnyva(), diffusion: diffOnyva() }).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#oMsg"), j.message || "Impossible de confier la course."); if (j.course) rendreCourse(j.course); return; }
      msg($("#oMsg"), j.lienAcompte ? "Envoyez maintenant le lien d'acompte au client." : "Course publiée sur ONYVA.", true);
      rendreCourse(j.course); demarrerSuivi();
    });
  });
  $("#oRepublier").addEventListener("click", function () {
    var c = etat.course; if (!c) return;
    api("onyva-republier", { ref: c.ref }).then(function (j) { msg($("#oMsg"), j.ok ? "Course publiée sur ONYVA." : (j.message || "Échec."), j.ok); if (j.course) rendreCourse(j.course); });
  });
  $("#oCopierAcompte").addEventListener("click", function () {
    var c = etat.course; if (!c || !c.onyva) return;
    try { navigator.clipboard.writeText(location.origin + c.onyva.acompteLien); msg($("#oMsg"), "Lien d'acompte copié.", true); } catch (e) { msg($("#oMsg"), location.origin + c.onyva.acompteLien, true); }
  });

  function rendrePartenaire(c) {
    var fini = c.etape === "realisee", annule = ["annule", "remplace", "rembourse"].indexOf(c.statut) >= 0;
    var P = c.partenaire;
    $("#cPart").hidden = annule || (fini && !P) || (!P && c.onyva && c.onyva.etat !== "annulee");
    if ($("#cPart").hidden) return;
    $("#cPartForm").hidden = !!P; $("#cPartSuivi").hidden = !P;
    if (!P) { if (!$("#pPct").value) $("#pPct").value = "10"; return; }
    $("#pQui").innerHTML = "Confiée à <b>" + esc(P.nom) + "</b> · commission " + esc(String(P.commissionPct).replace(".", ",")) + " %";
    var paye = PAYE.indexOf(c.statut) >= 0;
    var et = [["Confiée", P.confieLe], ["Client à bord", P.aBordLe], ["Arrivé — encaissement", P.arriveLe],
      [paye ? "Payée " + (c.horsStripe ? "(espèces au partenaire)" : "sur votre compte") : "Paiement", paye ? c.payeLe : null], ["Terminée", c.realiseeLe || P.termineLe]];
    $("#pEtapes").innerHTML = et.map(function (e) { return '<li class="' + (e[1] ? "is-fait" : "") + '"><span>' + esc(e[0]) + "</span><b>" + (e[1] ? esc(heureFr(e[1])) : "—") + "</b></li>"; }).join("");
    $("#pComptes").textContent = P.comptes ? P.comptes.libelle : "";
    $("#pComptes").className = P.comptes && P.comptes.sens === "commission_due" ? "ch-alerte" : "ch-ok";
    var t = texteMission(c);
    $("#pWhatsapp").href = "https://wa.me/" + telIntl(P.telephone) + "?text=" + encodeURIComponent(t);
    $("#pSmsLien").href = lienSms(P.telephone, t);
    $("#pRetirer").hidden = fini || paye;
  }
  $("#pConfier").addEventListener("click", function () {
    var c = etat.course; if (!c) return;
    var nom = $("#pNom").value.trim(), pct = num($("#pPct").value);
    if (nom.length < 2) { $("#pNom").classList.add("is-bad"); msg($("#pMsg"), "Indiquez le nom du partenaire."); return; }
    if (!(pct >= 0 && pct <= 50)) { $("#pPct").classList.add("is-bad"); msg($("#pMsg"), "Commission entre 0 et 50 %."); return; }
    var b = $("#pConfier"); occupe(b, true); msg($("#pMsg"), "Création du lien…", true);
    api("confier", { ref: c.ref, nom: nom, telephone: $("#pTel").value.trim(), commissionPct: pct }).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#pMsg"), j.message || "Impossible de confier la course."); return; }
      msg($("#pMsg"), "Lien créé : envoyez-le au partenaire.", true);
      var l = partenaires().filter(function (x) { return x.nom !== nom; }); l.unshift({ nom: nom, tel: $("#pTel").value.trim(), pct: pct });
      ecrireLocal(CLE_PART, JSON.stringify(l.slice(0, 12))); majPartenaires();
      rendreCourse(j.course);
      demarrerSuivi();
    });
  });
  $("#pRetirer").addEventListener("click", function () {
    var c = etat.course; if (!c || !confirm("Reprendre la course ? Le lien du partenaire ne fonctionnera plus.")) return;
    api("retirer", { ref: c.ref }).then(function (j) {
      if (!j.ok) { msg($("#pMsg"), j.message || "Impossible."); return; }
      msg($("#pMsg"), "Course reprise : le lien du partenaire est désactivé.", true);
      rendreCourse(j.course);
    });
  });

  function libelleMoyen(m) {
    return { "carte bancaire (Tap to Pay Indy)": "Tap to Pay Indy", "carte bancaire (TPE)": "Carte — TPE", "espèces": "Espèces", "espèces (encaissées par le partenaire)": "Encaissé par le chauffeur (espèces)" }[m] || m;
  }
  function dessinerQr(texte) {
    var el = $("#cQr");
    if (el.getAttribute("data-qr") === texte) return;
    try {
      var q = window.qrcode(0, "M"); q.addData(texte); q.make();
      el.innerHTML = q.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
      el.setAttribute("data-qr", texte);
    } catch (e) { el.textContent = texte; }
  }
  // Écran allumé pendant que le client scanne (si le téléphone le permet)
  function reveil(on) {
    try {
      if (on && !etat.wake && navigator.wakeLock) navigator.wakeLock.request("screen").then(function (w) { etat.wake = w; w.addEventListener("release", function () { etat.wake = null; }); }).catch(function () {});
      if (!on && etat.wake) { etat.wake.release(); etat.wake = null; }
    } catch (e) { /* non pris en charge */ }
  }

  $("#cPartager").addEventListener("click", function () {
    var c = etat.course; if (!c) return;
    if (navigator.share) { navigator.share({ title: "Paiement ELEV8 " + c.ref, text: texteSms(c).split("\n")[0], url: lienComplet(c) }).catch(function () {}); return; }
    if (navigator.clipboard) navigator.clipboard.writeText(lienComplet(c)).then(function () { msg($("#cStripeMsg"), "Lien copié.", true); });
  });

  // Encaissement hors Stripe
  $("#cMoyens").addEventListener("click", function (e) {
    var b = e.target.closest("[data-moyen]"); if (!b || !etat.course) return;
    var moyen = b.getAttribute("data-moyen");
    if (!window.confirm("Confirmer : " + eur(etat.course.montant) + " — " + libelleMoyen(moyen) + " ?\nLe lien de paiement en ligne sera désactivé.")) return;
    occupe(b, true);
    api("encaisser", { ref: etat.course.ref, moyen: moyen, reference: $("#cRefTx").value.trim() }).then(function (j) {
      occupe(b, false);
      if (j.course) rendreCourse(j.course);
      if (!j.ok) { msg($("#cAutreMsg"), j.message || "Impossible."); return; }
      $("#cRefTx").value = ""; msg($("#cAutreMsg"), ""); arreterSuivi();
    });
  });
  $("#cTerminer").addEventListener("click", function () {
    var b = this; if (!etat.course) return;
    occupe(b, true);
    api("terminer", { ref: etat.course.ref }).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#cTerminerMsg"), j.message || "Impossible."); return; }
      rendreCourse(j.course);
    });
  });
  $("#cAnnuler").addEventListener("click", function () {
    var b = this; if (!etat.course) return;
    if (!window.confirm("Annuler la course " + etat.course.ref + " ? Le lien de paiement sera désactivé.")) return;
    occupe(b, true);
    api("annuler", { ref: etat.course.ref }).then(function (j) {
      occupe(b, false);
      if (j.course) rendreCourse(j.course);
      if (!j.ok) { msg($("#cAutreMsg"), j.message || "Impossible."); return; }
      arreterSuivi(); $("#cStatut").textContent = "Annulée";
    });
  });
  $("#cNouvelle").addEventListener("click", function () { montrer("vueSaisie"); });

  // Suivi du paiement en ligne (le client paie sur son téléphone) : toutes les 4 s
  function demarrerSuivi() {
    arreterSuivi();
    etat.suivi = setInterval(function () {
      if (document.hidden || !etat.course) return;
      api("etat", { ref: etat.course.ref }).then(function (j) {
        if (!j.ok || !j.course || !etat.course || j.course.ref !== etat.course.ref) return;
        var avant = etat.course.statut;
        rendreCourse(j.course);
        if (["en_attente", "en_cours"].indexOf(j.course.statut) < 0) { arreterSuivi(); if (avant !== j.course.statut && navigator.vibrate) navigator.vibrate([80, 60, 80]); }
      });
    }, 4000);
  }
  function arreterSuivi() { if (etat.suivi) clearInterval(etat.suivi); etat.suivi = 0; if (!cpt) reveil(false); }

  /* ---------- Courses du jour ---------- */
  /* « Mes courses » : À venir (ouverte), Terminées et Annulées (repliées, historique complet chargé à l'ouverture) */
  function ligneCourse(c, i) {
    var k = chip(c), T = c.trajet || {}, C = c.client || {};
        return '<button type="button" class="ch-item" data-i="' + i + '"><span class="ch-item__haut"><span class="ch-item__prix">' + esc(eur(c.montant)) + '</span><span class="ch-chip ch-chip--' + k[1] + '">' + esc(k[0]) + "</span></span>" +
          '<span class="ch-item__trajet">' + esc((T.depart || "") + " → " + (T.destination || "")) + "</span>" +
          '<span class="ch-item__bas">' + esc([(c.priseEnCharge ? quandFr(c.priseEnCharge).replace(/^le /, "") + " " + hFr(c.priseEnCharge) : heureFr(c.reservationLe)), c.ref, [C.prenom, C.nom].filter(Boolean).join(" "), c.horsStripe ? libelleMoyen(c.horsStripe.moyen) : (c.enLigne ? "en ligne" : ""), c.apporteur, c.partenaire ? "→ " + c.partenaire.nom : ""].filter(Boolean).join(" · ")) + "</span></button>";
  }
  function chargerJour() {
    etat.hist = etat.hist || {}; etat.ouvert = etat.ouvert || {};
    $("#liste").innerHTML = '<p class="ch-muted ch-centre">Chargement…</p>'; $("#listeVide").hidden = true;
    api("jour").then(function (j) {
      if (!j.ok) { $("#liste").innerHTML = '<p class="ch-msg">' + esc(j.message || "Erreur.") + "</p>"; return; }
      etat.jour = j.courses || []; etat.hist = {}; rendreListe();
      // rubriques déjà ouvertes : rechargées (une course a pu être annulée ou terminée entre-temps)
      Object.keys(etat.ouvert).forEach(function (v) { if (etat.ouvert[v]) api("historique", { vue: v }).then(function (h) { etat.hist[v] = h.ok ? (h.courses || []) : []; rendreListe(); }); });
    });
  }
  function rendreListe() {
    var seuil = Date.now() - 3 * 3600e3, t = function (c) { return Date.parse(c.priseEnCharge || c.reservationLe) || 0; };
    // à venir : ni annulée ni réalisée, prise en charge pas encore passée de plus de 3 h
    var avenir = (etat.jour || []).filter(function (c) { return c.statut !== "annule" && c.etape !== "realisee" && t(c) >= seuil; })
      .sort(function (a, b) { return t(a) - t(b); });
    var vis = [], h = "";
    var bloc = function (liste) { return liste.map(function (c) { vis.push(c); return ligneCourse(c, vis.length - 1); }).join(""); };
    h += '<p class="ch-lab">À venir</p>' + (avenir.length ? bloc(avenir) : '<p class="ch-muted">Aucune course à venir.</p>');
    [["terminees", "Terminées"], ["annulees", "Annulées"]].forEach(function (r) {
      var o = !!etat.ouvert[r[0]], L = etat.hist[r[0]];
      h += '<button type="button" class="ch-rubrique" data-vue="' + r[0] + '" aria-expanded="' + o + '"><span>' + r[1] + (L ? " (" + L.length + ")" : "") + '</span><span aria-hidden="true">' + (o ? "▾" : "▸") + "</span></button>";
      if (o) {
        if (!L) h += '<p class="ch-muted ch-centre">Chargement…</p>';
        else if (!L.length) h += '<p class="ch-muted">Aucune course.</p>';
        else {
          if (r[0] === "terminees") { var tot = L.filter(function (c) { return PAYE.indexOf(c.statut) >= 0; }).reduce(function (a, c) { return a + c.montant; }, 0); if (tot) h += '<p class="ch-muted">Encaissé sur ces courses : <b>' + esc(eur(tot)) + "</b></p>"; }
          h += bloc(L);
        }
      }
    });
    $("#liste").innerHTML = h;
    $("#liste").onclick = function (e) {
      var r = e.target.closest(".ch-rubrique");
      if (r) { var v = r.getAttribute("data-vue"); etat.ouvert[v] = !etat.ouvert[v]; rendreListe();
        if (etat.ouvert[v] && !etat.hist[v]) api("historique", { vue: v }).then(function (j) { etat.hist[v] = j.ok ? (j.courses || []) : []; rendreListe(); });
        return; }
      var b = e.target.closest(".ch-item"); if (b) afficherCourse(vis[+b.getAttribute("data-i")]); };
  }

  /* ---------- Compteur ELEV8 : prix au temps et à la distance ---------- */
  var CLE_CPT = "elev8.compteur.encours";
  var T_DEFAUT = { priseEnCharge: 4.5, km: 1.9, heure: 45, seuilKmh: 20, minimum: 10, palier: 0.1 };
  var cpt = null, cptWatch = null, cptTick = 0, cptSauve = 0;
  function T() { return etat.tarifs || T_DEFAUT; }
  function erreurGps(err) {
    if (err && err.code === 1) return "Position bloquée par le téléphone. iPhone : Réglages › Confidentialité et sécurité › Service de localisation › Sites web Safari › « Lorsque l'app est active ». Puis dans Safari : bouton « aA » › Réglages du site web › Position › Autoriser.";
    if (err && err.code === 3) return "Le GPS met trop de temps à répondre : rapprochez-vous d'une fenêtre ou sortez, puis réessayez.";
    return "Position introuvable pour l'instant (intérieur ?) : réessayez dehors ou saisissez l'adresse.";
  }
  // Tarifs rappelés sous le bouton Départ (information du client avant la course)
  function afficherTarifs() {
    var t = T();
    $("#cptTarifs").textContent = "Prise en charge " + eur(t.priseEnCharge) + " · " + eur(t.km) + " / km · attente et bouchons " + eur(t.heure / 60) + " / min · minimum " + eur(t.minimum) + " · péages en sus";
  }
  afficherTarifs();
  // Même formule que le serveur (netlify/lib/compteur.mjs)
  // Prix au palier de 0,10 € atteint (même calcul que le serveur)
  function prixBrut(c) {
    var t = T(), pas = t.palier || 0.1, exact = t.priseEnCharge + Math.round(c.km * t.km * 100) / 100 + Math.round((c.lentSec / 3600) * t.heure * 100) / 100;
    return Math.round(Math.floor(exact / pas + 1e-6) * pas * 100) / 100;
  }
  function peagesDe(c) { return num(c.peages) > 0 ? num(c.peages) : 0; }
  // Prix final (identique au serveur, netlify/lib/compteur.mjs) : minimum de course appliqué à l'arrivée
  function prixCompteur(c) { return Math.max(T().minimum, prixBrut(c)) + peagesDe(c); }
  function distM(a, b) {
    var R = 6371000, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function sauverCpt() { ecrireLocal(CLE_CPT, cpt ? JSON.stringify(cpt) : ""); }
  function surPosition(pos) {
    if (!cpt) return;
    var c = pos.coords, p = { lat: c.latitude, lon: c.longitude, t: pos.timestamp || Date.now() };
    cpt.gpsT = Date.now(); cpt.precision = Math.round(c.accuracy || 0);
    if (c.accuracy > 60) { majEcran(); return; }                          // point trop imprécis : ignoré
    var dernier = cpt.dernier;
    cpt.dernier = p;
    if (!dernier) { majEcran(); return; }
    var dt = (p.t - dernier.t) / 1000; if (dt <= 0) return;
    var d = distM(dernier, p), v = (c.speed != null && c.speed >= 0) ? c.speed : d / dt;
    if (v > 70) { cpt.dernier = dernier; return; }                         // saut GPS (> 250 km/h) : ignoré
    cpt.vitesse = v; cpt.vitesseT = Date.now();
    // Comme un taxi : au-dessus du seuil, c'est la distance qui compte ; en dessous, c'est le temps (compté chaque seconde)
    if (!cpt.attente && v * 3.6 >= T().seuilKmh && d >= 3) cpt.km += d / 1000;
    majEcran();
  }
  function seconde() {
    if (!cpt) return;
    var lent = cpt.attente || !cpt.vitesseT || Date.now() - cpt.vitesseT > 8000 || cpt.vitesse * 3.6 < T().seuilKmh;
    if (lent) cpt.lentSec += 1;
    cpt.lent = lent;
    majEcran();
    if (++cptSauve % 5 === 0) sauverCpt();
  }
  function deuxChiffres(n) { return ("0" + n).slice(-2); }
  // Affichage uniquement : aucune valeur de calcul n'est modifiée ici
  function majEcran() {
    if (!cpt) return;
    cpt.peages = $("#cptPeages").value;
    var brut = prixBrut(cpt);
    $("#cptPrix").textContent = eur(brut + peagesDe(cpt));                // le compteur démarre à la prise en charge
    $("#cptKm").textContent = cpt.km.toFixed(1).replace(".", ",");
    $("#cptPrixKm").textContent = cpt.km >= 1 ? eur(brut / cpt.km) : "—";            // moyenne affichée à partir de 1 km
    var s2 = Math.max(0, Math.floor((Date.now() - cpt.debutMs) / 1000));
    $("#cptDuree").textContent = deuxChiffres(Math.floor(s2 / 3600)) + ":" + deuxChiffres(Math.floor(s2 / 60) % 60) + ":" + deuxChiffres(s2 % 60);
    $("#cptLent").textContent = deuxChiffres(Math.floor(cpt.lentSec / 60)) + ":" + deuxChiffres(Math.floor(cpt.lentSec % 60));
    $("#cptPec").textContent = (cpt.depart || "—") + (cpt.debutMs ? " · " + heureFr(new Date(cpt.debutMs).toISOString()) : "");
    $("#cptEtat").textContent = cpt.attente ? "Client en attente" : "En course";
    $("#cptIndic").textContent = cpt.attente ? "Client en attente" : "Course en cours";
    $("#cptRoule").classList.toggle("is-attente", !!cpt.attente);
    $("#cptAttente").classList.toggle("is-actif", !!cpt.attente);
    $("#cptReprendre").classList.toggle("is-actif", !cpt.attente);
    $("#cptGps").textContent = !cpt.gpsT ? "GPS · recherche…" : (Date.now() - cpt.gpsT > 20000 ? "GPS · signal perdu, distance vérifiée à l'arrivée" : "GPS · " + cpt.precision + " m");
  }
  function lancerMesure() {
    if (navigator.geolocation) cptWatch = navigator.geolocation.watchPosition(surPosition, function () { $("#cptGps").textContent = "GPS · indisponible : autorisez la position"; }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    cptTick = setInterval(seconde, 1000);
    reveil(true);
    document.addEventListener("visibilitychange", function () { if (!document.hidden && cpt) reveil(true); });
  }
  function arreterMesure() {
    if (cptWatch != null && navigator.geolocation) navigator.geolocation.clearWatch(cptWatch);
    cptWatch = null; if (cptTick) clearInterval(cptTick); cptTick = 0; reveil(false);
  }
  function afficherRoule() { $("#cptPrepa").hidden = true; $("#cptRoule").hidden = false; montrer("vueCompteur"); majEcran(); }
  function afficherPrepa() { $("#cptPrepa").hidden = false; $("#cptRoule").hidden = true; }

  $("#cptPosition").addEventListener("click", function () {
    var b = this;
    if (!navigator.geolocation) { msg($("#cptMsg"), "Position indisponible."); return; }
    occupe(b, true); msg($("#cptMsg"), "Recherche de votre position…", true);
    navigator.geolocation.getCurrentPosition(function (pos) {
      etat.cptPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      api("position", etat.cptPos).then(function (j) {
        occupe(b, false);
        if (j.ok) { $("#cptDepart").value = j.adresse; msg($("#cptMsg"), ""); }
        else { $("#cptDepart").value = "Position GPS " + etat.cptPos.lat.toFixed(5) + ", " + etat.cptPos.lon.toFixed(5); msg($("#cptMsg"), "Position trouvée, mais pas l'adresse exacte : vous pouvez la préciser (nom de l'hôtel…).", true); }
      });
    }, function (err) { occupe(b, false); msg($("#cptMsg"), erreurGps(err)); }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
  // Véhicule : le dernier choisi est retenu sur ce téléphone
  var CLE_VEH = "elev8.compteur.vehicule";
  (function () { var v = lireLocal(CLE_VEH); if (v) { var r = document.querySelector('input[name="cptVehicule"][value="' + (v === "van" ? "van" : "confort") + '"]'); if (r) r.checked = true; } })();
  document.querySelectorAll('input[name="cptVehicule"]').forEach(function (r) { r.addEventListener("change", function () { ecrireLocal(CLE_VEH, r.value); }); });

  // Départ : un seul appui. Position GPS prise automatiquement (8 s maximum), infos client facultatives.
  $("#cptPrepa").addEventListener("submit", function (e) {
    e.preventDefault();
    var b = $("#cptGo");
    if (cpt) return;
    occupe(b, true); msg($("#cptMsg"), "Départ…", true);
    var partir = function (position) {
      var data = { depart: $("#cptDepart").value.trim(), position: position || etat.cptPos || null, apporteur: $("#cptApporteur").value.trim(),
        vehicule: document.querySelector('input[name="cptVehicule"]:checked').value, passagers: $("#cptPassagers").value,
        client: { prenom: $("#cptPrenom").value.trim(), nom: $("#cptNom").value.trim(), telephone: $("#cptTel").value.trim() } };
      api("compteur-depart", data).then(function (j) {
        occupe(b, false);
        if (!j.ok) { msg($("#cptMsg"), j.message || "Impossible de démarrer."); return; }
        msg($("#cptMsg"), "");
        cpt = { ref: j.compteur.ref, debutMs: Date.parse(j.compteur.debut), km: 0, lentSec: 0, attente: false, dernier: null, peages: "", depart: j.compteur.depart.adresse };
        $("#cptPeages").value = ""; sauverCpt(); afficherRoule(); lancerMesure();
        var veh = document.querySelector('input[name="cptVehicule"]:checked').value;
        $("#cptPrepa").reset(); etat.cptPos = null;
        var r = document.querySelector('input[name="cptVehicule"][value="' + veh + '"]'); if (r) r.checked = true;
        var d = $("#cptPrepa").querySelector("details"); if (d) d.open = false;
      });
    };
    if (!navigator.geolocation) { partir(null); return; }
    navigator.geolocation.getCurrentPosition(function (p) { partir({ lat: p.coords.latitude, lon: p.coords.longitude }); },
      function () { partir(null); }, { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 });
  });
  // « Attendre client » met le compteur en attente ; « Prise en charge » reprend la course (même état qu'avant)
  $("#cptAttente").addEventListener("click", function () { if (!cpt) return; cpt.attente = true; sauverCpt(); majEcran(); });
  $("#cptReprendre").addEventListener("click", function () { if (!cpt) return; cpt.attente = false; sauverCpt(); majEcran(); });
  $("#cptPeages").addEventListener("input", majEcran);
  $("#cptStop").addEventListener("click", function () {
    if (!cpt) return;
    var b = this, prix = prixCompteur(cpt), brut = prixBrut(cpt) + peagesDe(cpt);
    if (!window.confirm("Terminer la course ? Prix à payer : " + eur(prix) + (prix > brut + 0.004 ? " (compteur " + eur(brut) + ", course minimum " + eur(T().minimum) + ")" : "") + ".")) return;
    occupe(b, true); msg($("#cptStopMsg"), "Calcul du prix final…", true);
    var envoyer = function (position) {
      api("compteur-arrivee", { ref: cpt.ref, km: cpt.km, lentSec: cpt.lentSec, peages: $("#cptPeages").value, position: position }).then(function (j) {
        occupe(b, false);
        if (!j.ok) { msg($("#cptStopMsg"), j.message || "Erreur : réessayez."); return; }
        msg($("#cptStopMsg"), ""); arreterMesure(); cpt = null; sauverCpt(); afficherPrepa();
        afficherCourse(j.course);
      });
    };
    var d = cpt.dernier;
    if (d && Date.now() - cpt.gpsT < 30000) envoyer({ lat: d.lat, lon: d.lon });
    else if (navigator.geolocation) navigator.geolocation.getCurrentPosition(function (p) { envoyer({ lat: p.coords.latitude, lon: p.coords.longitude }); }, function () { envoyer(null); }, { enableHighAccuracy: true, timeout: 8000 });
    else envoyer(null);
  });
  $("#cptAbandon").addEventListener("click", function () {
    if (!cpt || !window.confirm("Annuler cette course au compteur ? Rien ne sera facturé.")) return;
    api("compteur-annuler", { ref: cpt.ref }).then(function (j) {
      if (!j.ok && j.status !== 409) { msg($("#cptStopMsg"), j.message); return; }
      arreterMesure(); cpt = null; sauverCpt(); afficherPrepa(); montrer("vueCompteur");
    });
  });
  // Reprise après rechargement de la page ou retour dans l'application
  window.Compteur = { reprendre: function () {
    var brut = lireLocal(CLE_CPT); if (!brut) return false;
    try { cpt = JSON.parse(brut); } catch (e) { cpt = null; }
    if (!cpt || !cpt.ref) { cpt = null; return false; }
    cpt.dernier = null; cpt.vitesseT = 0;
    $("#cptPeages").value = cpt.peages || "";
    afficherRoule(); lancerMesure();
    api("compteur-etat", { ref: cpt.ref }).then(function (j) { if (j.ok && !j.compteur) { arreterMesure(); cpt = null; sauverCpt(); afficherPrepa(); } });
    return true;
  } };

  /* ---------- Partenaires (hôtels, domaines, entreprises…) ---------- */
  var hEtat = { liste: [], ed: null, releve: null, mois: "", types: {}, base: "", lienTouche: false };
  function moisCourant() { return new Date().toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" }).slice(0, 7); }
  function moisFr(m) { var d = new Date(m + "-15T12:00:00Z"); var t = d.toLocaleDateString("fr-FR", { month: "long", year: "numeric" }); return t.charAt(0).toUpperCase() + t.slice(1); }
  function decaler(m, k) { var a = +m.slice(0, 4), b = +m.slice(5, 7) - 1 + k; a += Math.floor(b / 12); b = ((b % 12) + 12) % 12; return a + "-" + ("0" + (b + 1)).slice(-2); }
  function nomDeLien(v) { return String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, ""); }
  function libCompte(type, nom) { return type === "hotel" ? "Sur la note de la chambre" : "Réglé par " + (nom || "le partenaire"); }
  function payTxt(h) { return h.paiements.map(function (p) { return p === "sms" ? "SMS" : libCompte(h.type, "le partenaire").toLowerCase(); }).join(" + "); }
  function chargerHotels() {
    $("#hListe").innerHTML = '<p class="ch-muted ch-centre">Chargement…</p>';
    api("pros").then(function (j) {
      if (!j.ok) { $("#hListe").innerHTML = '<p class="ch-msg">' + esc(j.message || "Erreur.") + "</p>"; return; }
      hEtat.liste = j.partenaires || []; hEtat.types = j.types || {}; hEtat.base = (j.base || "").replace(/^https?:\/\//, "");
      $("#hType").innerHTML = '<option value="">Choisir…</option>' + Object.keys(hEtat.types).map(function (k) { return '<option value="' + k + '">' + esc(hEtat.types[k]) + "</option>"; }).join("");
      $("#hBase").textContent = hEtat.base || "elev8privatedriver.com/partenaires/";
      $("#hListe").innerHTML = hEtat.liste.length ? hEtat.liste.map(function (h, i) {
        return '<button type="button" class="ch-item" data-h="' + i + '"><span class="ch-item__haut"><span class="ch-item__prix ch-item__prix--nom">' + esc(h.nom) + '</span><span class="ch-chip ch-chip--' + (h.actif ? "ok" : "ko") + '">' + (h.actif ? esc(h.typeLibelle) : "Coupé") + "</span></span>" +
          '<span class="ch-item__trajet">/partenaires/' + esc(h.lien) + '</span><span class="ch-item__bas">Commission ' + String(h.commissionPct).replace(".", ",") + " % · " + esc(payTxt(h)) + (h.onyvaAuto ? " · ONYVA auto" : " · passe par vous") + "</span></button>";
      }).join("") : '<p class="ch-muted">Aucun partenaire pour l\'instant. Ajoutez un hôtel, un domaine, une entreprise… : il reçoit son lien et un code d\'accès pour réserver ses courses.</p>';
    });
  }
  function majCompteTxt() { $("#hCompteTxt").textContent = libCompte($("#hType").value, $("#hNom").value.trim()) + " (relevé mensuel)"; }
  function ouvrirForm(h) {
    hEtat.ed = h || null; hEtat.lienTouche = !!h; $("#hForm").hidden = false; $("#hLien").hidden = true; $("#hReleve").hidden = true; $("#hAjouter").hidden = true; msg($("#hMsg"), "");
    $("#hFormTitre").textContent = h ? h.nom : "Nouveau partenaire";
    $("#hType").value = h ? h.type : ""; $("#hNom").value = h ? h.nom : ""; $("#hLienNom").value = h ? h.lien : ""; $("#hAdresse").value = h ? h.adresse : ""; $("#hCom").value = h ? String(h.commissionPct).replace(".", ",") : "10";
    $("#hSms").checked = h ? h.paiements.indexOf("sms") >= 0 : true; $("#hCompte").checked = h ? h.paiements.indexOf("compte") >= 0 : true;
    $("#hOnyva").checked = h ? h.onyvaAuto : true; $("#hActif").checked = h ? h.actif : true;
    $("#hActifBloc").hidden = !h; $("#hActions").hidden = !h; majCompteTxt();
    $("#hForm").scrollIntoView({ block: "start" });
  }
  function fermerForm() { $("#hForm").hidden = true; $("#hReleve").hidden = true; $("#hAjouter").hidden = false; hEtat.ed = null; }
  function montrerAcces(h, titre) {
    $("#hLien").hidden = false; $("#hLienTitre").textContent = titre || "Accès de " + h.nom; $("#hLienTxt").textContent = h.adresseLien;
    $("#hCodeBloc").hidden = !h.code; $("#hCodeTxt").textContent = h.code || "";
    $("#hLienAide").hidden = !h.code;
    hEtat.texteAcces = "Espace de réservation ELEV8 — " + h.nom + "\n" + h.adresseLien + (h.code ? "\nCode d'accès : " + h.code : "");
    $("#hMail").href = "mailto:?subject=" + encodeURIComponent("ELEV8 — votre espace de réservation") + "&body=" + encodeURIComponent("Bonjour,\n\nVoici votre espace de réservation des courses ELEV8 (à garder en favori) :\n" + h.adresseLien + (h.code ? "\n\nCode d'accès (à saisir une seule fois sur chaque ordinateur ou tablette, ne pas transmettre) : " + h.code : "") + "\n\nL'équipe ELEV8");
    $("#hLien").scrollIntoView({ block: "start" });
  }
  $("#hListe").addEventListener("click", function (e) { var b = e.target.closest("[data-h]"); if (b) ouvrirForm(hEtat.liste[+b.getAttribute("data-h")]); });
  $("#hAjouter").addEventListener("click", function () { ouvrirForm(null); });
  $("#hFermer").addEventListener("click", fermerForm);
  $("#hNom").addEventListener("input", function () { if (!hEtat.lienTouche) $("#hLienNom").value = nomDeLien($("#hNom").value); majCompteTxt(); });
  $("#hType").addEventListener("change", majCompteTxt);
  $("#hLienNom").addEventListener("input", function () { hEtat.lienTouche = true; });
  $("#hLienNom").addEventListener("blur", function () { $("#hLienNom").value = nomDeLien($("#hLienNom").value); });
  $("#hEnregistrer").addEventListener("click", function () {
    var b = $("#hEnregistrer"), pay = []; if ($("#hSms").checked) pay.push("sms"); if ($("#hCompte").checked) pay.push("compte");
    var corps = { type: $("#hType").value, nom: $("#hNom").value, lien: nomDeLien($("#hLienNom").value || $("#hNom").value), adresse: $("#hAdresse").value, commissionPct: $("#hCom").value, paiements: pay, onyvaAuto: $("#hOnyva").checked, actif: $("#hActif").checked };
    if (hEtat.ed) {
      corps.id = hEtat.ed.id;
      if (corps.lien !== hEtat.ed.lien && !window.confirm("Changer le lien en /partenaires/" + corps.lien + " ? L'ancien lien ne marchera plus (le code reste le même).")) return;
    }
    occupe(b, true);
    api("pro-enregistrer", corps).then(function (j) {
      occupe(b, false);
      if (!j.ok) { msg($("#hMsg"), j.message || "Enregistrement impossible."); return; }
      var nouveau = !hEtat.ed; chargerHotels();
      if (nouveau) { fermerForm(); montrerAcces(j.partenaire, "Partenaire créé · accès à transmettre"); }
      else { hEtat.ed = j.partenaire; msg($("#hMsg"), "Enregistré.", true); if (j.partenaire.lienChange) montrerAcces(j.partenaire, "Nouveau lien de " + j.partenaire.nom); }
    });
  });
  $("#hNouveauCode").addEventListener("click", function () {
    if (!hEtat.ed || !window.confirm("Créer un nouveau code pour " + hEtat.ed.nom + " ? Tous leurs appareils devront saisir le nouveau code.")) return;
    api("pro-code", { id: hEtat.ed.id }).then(function (j) { if (!j.ok) { msg($("#hMsg"), j.message); return; } montrerAcces(j.partenaire, "Nouveau code de " + j.partenaire.nom); });
  });
  $("#hCopier").addEventListener("click", function () {
    var t = hEtat.texteAcces || $("#hLienTxt").textContent;
    (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { $("#hCopier").textContent = "Copié ✓"; setTimeout(function () { $("#hCopier").textContent = "Copier"; }, 1800); }, function () { window.prompt("Copiez :", t); });
  });
  function chargerReleve() {
    var box = $("#hReleve"); box.hidden = false; box.innerHTML = '<p class="ch-muted ch-centre">Chargement…</p>';
    api("pro-releve", { id: hEtat.ed.id, mois: hEtat.mois }).then(function (j) { if (!j.ok) { box.innerHTML = '<p class="ch-msg">' + esc(j.message) + "</p>"; return; } afficherReleve(j.releve); });
  }
  function afficherReleve(R) {
    hEtat.releve = R;
    var h = '<div class="ch-mois"><button type="button" class="ch-btn" data-m="-1" aria-label="Mois précédent">‹</button><p class="ch-lab ch-centre">Relevé · ' + esc(moisFr(R.mois)) + '</p><button type="button" class="ch-btn" data-m="1" aria-label="Mois suivant">›</button></div>';
    var refLib = function (l) { return l.reference ? (R.type === "hotel" ? " · ch. " : " · réf. ") + esc(l.reference) : ""; };
    h += R.lignes.length ? '<table class="ch-table">' + R.lignes.map(function (l) {
      return "<tr><td>" + esc(new Date(l.priseEnCharge).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })) + "<br><span class=\"ch-muted ch-petit\">" + esc(l.client) + "</span></td><td>" + esc(l.trajet) + "<br><span class=\"ch-muted ch-petit\">" + (l.paiement === "compte" ? esc(R.libelleCompte) + refLib(l) + (l.regle ? " · réglée ✓" : "") : "Payée par le client") + (l.effectuee ? "" : " · à venir") + "</span></td><td>" + esc(eur(l.prix)) + "</td></tr>";
    }).join("") + "</table>" : '<p class="ch-muted">Aucune course ce mois-ci.</p>';
    h += '<div class="ch-totaux"><span>' + esc(R.libelleCompte) + '</span><b>' + esc(eur(R.totalCompte)) + "</b>" + (R.dejaRegle ? "<span>Déjà réglé par le partenaire</span><b>− " + esc(eur(R.dejaRegle)) + "</b>" : "") +
      "<span>Commission du partenaire (" + String(R.commissionPct).replace(".", ",") + " %, courses effectuées)</span><b>− " + esc(eur(R.commission)) + "</b><span>" + (R.net >= 0 ? "Le partenaire vous doit" : "Vous devez au partenaire") + "</span><b>" + esc(eur(Math.abs(R.net))) + "</b></div>";
    if (R.resteCompte > 0) h += '<button type="button" class="ch-btn ch-btn--or" id="hRegle">Virement du partenaire reçu : marquer réglé</button>';
    $("#hReleve").innerHTML = h;
  }
  $("#hReleveBtn").addEventListener("click", function () { hEtat.mois = moisCourant(); chargerReleve(); setTimeout(function () { $("#hReleve").scrollIntoView({ block: "start" }); }, 300); });
  $("#hReleve").addEventListener("click", function (e) {
    var m = e.target.closest("[data-m]"); if (m) { hEtat.mois = decaler(hEtat.mois, +m.getAttribute("data-m")); chargerReleve(); return; }
    if (e.target.closest("#hRegle")) {
      if (!window.confirm("Marquer comme réglées les courses de " + moisFr(hEtat.mois) + " réglées par le partenaire (" + eur(hEtat.releve.resteCompte) + ") ?")) return;
      api("pro-regle", { id: hEtat.ed.id, mois: hEtat.mois }).then(function (j) { if (!j.ok) { msg($("#hMsg"), j.message); return; } afficherReleve(j.releve); });
    }
  });

  /* ---------- Démarrage : session enregistrée → directement ouvert ---------- */
  if (lireLocal(CLE)) {
    api("verifier").then(function (j) {
      if (j.ok) ouvert(j);
      else if (j.status === 0) { ouvert({ stripe: true }); msg($("#prixMsg"), j.message); }      // hors réseau : on reste connecté
      else if (j.status !== 401) afficherLock(j.message);
    });
  } else afficherLock("");
})();
