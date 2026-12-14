/* ELEV8 — pages d'arrivée des annonces (/aeroports, /en)
   Publie les clics « Appeler » et « WhatsApp » comme sur /reservation (événement « elev8:suivi »),
   que consentement.js transmet à Google Ads uniquement après accord du visiteur.
   Conserve l'origine de la visite (?src=, utm_campaign) vers la page de réservation. */
(function () {
  "use strict";
  var page = /^\/en\b/.test(location.pathname) ? "en" : "aeroports";
  function suivi(nom, infos) {
    var d = { event: "elev8_" + nom, elev8_page: page, elev8_origine: "annonce" };
    for (var k in infos) if (Object.prototype.hasOwnProperty.call(infos, k)) d[k] = infos[k];
    try { (window.dataLayer = window.dataLayer || []).push(d); } catch (e) {}
    try { document.dispatchEvent(new CustomEvent("elev8:suivi", { detail: d })); } catch (e) {}
  }
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    var h = a.getAttribute("href") || "";
    if (/^tel:/i.test(h)) suivi("clic_appel", { elev8_emplacement: a.id || "" });
    else if (/^https:\/\/(wa\.me|api\.whatsapp\.com)\//i.test(a.href)) suivi("clic_whatsapp", { elev8_emplacement: a.id || "" });
  }, true);
  // Origine de la visite transmise au formulaire de réservation
  try {
    var q = new URLSearchParams(location.search), camp = q.get("utm_campaign");
    if (camp) document.querySelectorAll('a[href^="/reservation"]').forEach(function (a) {
      var u = new URL(a.getAttribute("href"), location.origin);
      u.searchParams.set("utm_source", q.get("utm_source") || "google-ads");
      u.searchParams.set("utm_medium", q.get("utm_medium") || "cpc");
      u.searchParams.set("utm_campaign", camp);
      a.setAttribute("href", u.pathname + u.search);
    });
  } catch (e) {}
})();
