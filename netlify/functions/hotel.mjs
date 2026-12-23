/* ==========================================================================
   ELEV8 Private Driver — espace de réservation d'un hôtel partenaire : POST /hotel-api
   --------------------------------------------------------------------------
   Appelée par la page /hotel/#<jeton>. Pas de compte : le jeton du lien (192 bits, jamais stocké
   en clair) donne accès aux réservations de CET hôtel uniquement. ELEV8 peut le remplacer ou couper
   l'accès depuis /chauffeur. Le prix vient toujours de la grille du site (jamais de l'hôtel).
   Actions : etat · estimer · creer · liste · annuler · releve   (logique : lib/hotels.mjs)
   ========================================================================== */
import { retenirContexte } from "../lib/environnement.mjs";
import { hotelParJeton, etatHotel, estimerHotel, creerHotel, listeHotel, annulerHotel, releve, TOKEN_RE } from "../lib/hotels.mjs";

export const config = { path: "/hotel-api", rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] } };
export const deps = { now: () => Date.now() };

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" }
});
const REF_RE = /^E8-[A-Z0-9-]{3,30}$/;
const echecs = new Map();
const bloque = (ip, now) => (echecs.get(ip) || []).filter((t) => now - t < 900_000).length >= 10;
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
  const t = String(b.t || "");
  const h = TOKEN_RE.test(t) ? await hotelParJeton(t) : null;
  if (!h) { noterEchec(ip, now); return json(404, { ok: false, code: "lien", message: "Lien invalide ou désactivé. Contactez ELEV8 pour obtenir votre lien." }); }
  const ko = (r) => json(r.erreur[0], { ok: false, message: r.erreur[1], champs: r.champs || null });
  const ref = String(b.ref || "").trim().toUpperCase();
  try {
    switch (b.action) {
      case "etat": return json(200, { ok: true, hotel: etatHotel(h) });
      case "estimer": { const r = await estimerHotel(h, b, now); return r.erreur ? ko(r) : json(200, { ok: true, ...r }); }
      case "creer": { const r = await creerHotel(h, b, { origine: url.origin, now }); return r.erreur ? ko(r) : json(200, { ok: true, ...r }); }
      case "liste": return json(200, { ok: true, ...(await listeHotel(h, now)) });
      case "annuler": {
        if (!REF_RE.test(ref)) return json(400, { ok: false, message: "Référence invalide." });
        const r = await annulerHotel(h, ref, now); return r.erreur ? ko(r) : json(200, { ok: true, ...r });
      }
      case "releve": return json(200, { ok: true, releve: await releve(h, b.mois, now) });
      default: return json(400, { ok: false, message: "Action inconnue." });
    }
  } catch (e) {
    console.error("Espace hôtel :", b.action, String(e && e.message).slice(0, 80));
    return json(500, { ok: false, message: "Erreur momentanée. Réessayez." });
  }
};
