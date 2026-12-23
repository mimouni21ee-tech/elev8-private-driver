/* ==========================================================================
   ELEV8 Private Driver — espace de réservation d'un partenaire : POST /espace-pro-api
   --------------------------------------------------------------------------
   Appelée par la page /partenaires/<nom-du-lien>. Accès : code à 6 chiffres saisi une fois par appareil,
   échangé contre une session signée (1 an) qui ne vaut que pour CE partenaire et tant que le code ne change pas.
   Le prix vient toujours de la grille du site (jamais du partenaire).
   Actions : presentation · connexion · etat · estimer · creer · liste · annuler · releve   (logique : lib/espace-pro.mjs)
   ========================================================================== */
import { retenirContexte } from "../lib/environnement.mjs";
import { presentation, connexion, proDeSession, etatPro, estimerPro, creerPro, listePro, annulerPro, releve, LIEN_RE } from "../lib/espace-pro.mjs";

export const config = { path: "/espace-pro-api", rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] } };
export const deps = { now: () => Date.now() };

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" }
});
const REF_RE = /^E8-[A-Z0-9-]{3,30}$/;
const echecs = new Map();
const bloque = (ip, now) => (echecs.get(ip) || []).filter((t) => now - t < 900_000).length >= 20;
const noterEchec = (ip, now) => { const l = (echecs.get(ip) || []).filter((t) => now - t < 900_000); l.push(now); echecs.set(ip, l); if (echecs.size > 2000) echecs.delete(echecs.keys().next().value); };

export default async (req, context) => {
  retenirContexte(context);
  if (req.method !== "POST") return json(405, { ok: false, message: "Méthode non autorisée." });
  const url = new URL(req.url), origin = req.headers.get("origin");
  if (origin && origin !== url.origin) return json(403, { ok: false, message: "Requête refusée." });
  let b;
  try { const raw = await req.text(); if (raw.length > 4000) return json(413, { ok: false, message: "Données trop volumineuses." }); b = JSON.parse(raw) || {}; }
  catch { return json(400, { ok: false, message: "Requête illisible." }); }
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "inconnue", now = deps.now();
  if (bloque(ip, now)) return json(429, { ok: false, message: "Trop d'essais. Réessayez dans 15 minutes." });
  const lien = String(b.lien || "").toLowerCase();
  if (!LIEN_RE.test(lien)) return json(404, { ok: false, code: "lien", message: "Espace partenaire introuvable." });
  const ko = (r) => json(r.erreur[0], { ok: false, message: r.erreur[1], champs: r.champs || null });
  try {
    if (b.action === "presentation") {
      const x = await presentation(lien);
      if (!x) { noterEchec(ip, now); return json(404, { ok: false, code: "lien", message: "Espace partenaire introuvable ou désactivé. Contactez ELEV8." }); }
      return json(200, { ok: true, partenaire: x });
    }
    if (b.action === "connexion") {
      const r = await connexion({ lien, code: String(b.code || "").replace(/\s/g, ""), now });
      if (r.erreur) { if (r.erreur[0] === 401) noterEchec(ip, now); return ko(r); }
      return json(200, { ok: true, ...r });
    }
    const pr = await proDeSession(b.session, lien, now);
    if (!pr) return json(401, { ok: false, code: "session", message: "Saisissez le code d'accès donné par ELEV8." });
    const ref = String(b.ref || "").trim().toUpperCase();
    switch (b.action) {
      case "etat": return json(200, { ok: true, partenaire: etatPro(pr) });
      case "estimer": { const r = await estimerPro(pr, b, now); return r.erreur ? ko(r) : json(200, { ok: true, ...r }); }
      case "creer": { const r = await creerPro(pr, b, { origine: url.origin, now }); return r.erreur ? ko(r) : json(200, { ok: true, ...r }); }
      case "liste": return json(200, { ok: true, ...(await listePro(pr, now)) });
      case "annuler": {
        if (!REF_RE.test(ref)) return json(400, { ok: false, message: "Référence invalide." });
        const r = await annulerPro(pr, ref, now); return r.erreur ? ko(r) : json(200, { ok: true, ...r });
      }
      case "releve": return json(200, { ok: true, releve: await releve(pr, b.mois, now) });
      default: return json(400, { ok: false, message: "Action inconnue." });
    }
  } catch (e) {
    console.error("Espace partenaire :", b.action, String(e && e.message).slice(0, 80));
    return json(500, { ok: false, message: "Erreur momentanée. Réessayez." });
  }
};
