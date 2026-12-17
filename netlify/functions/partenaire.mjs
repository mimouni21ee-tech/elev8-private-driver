/* ==========================================================================
   ELEV8 Private Driver — lien du chauffeur partenaire : POST /partenaire-api
   --------------------------------------------------------------------------
   Appelée par la page /partenaire/#<jeton>. Pas de compte : le jeton du lien (192 bits,
   jamais stocké en clair) donne accès à UNE course, jusqu'à 48 h après la prise en charge.
   Actions : etat · a_bord · arrive · especes · terminer   (logique : lib/partenaires.mjs)
   Le prix n'est jamais modifiable ici : il est fixé par ELEV8 dans /chauffeur.
   ========================================================================== */
import { retenirContexte } from "../lib/environnement.mjs";
import { lirePourPartenaire, etapePartenaire, TOKEN_RE } from "../lib/partenaires.mjs";

export const config = { path: "/partenaire-api", rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] } };
export const deps = { now: () => Date.now() };

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" }
});
const ACTIONS = ["etat", "a_bord", "arrive", "especes", "terminer"];

export default async (req, context) => {
  retenirContexte(context);
  if (req.method !== "POST") return json(405, { ok: false, message: "Méthode non autorisée." });
  const url = new URL(req.url), origin = req.headers.get("origin");
  if (origin && origin !== url.origin) return json(403, { ok: false, message: "Requête refusée." });
  let b;
  try { const raw = await req.text(); if (raw.length > 1000) return json(413, { ok: false, message: "Données trop volumineuses." }); b = JSON.parse(raw) || {}; }
  catch { return json(400, { ok: false, message: "Requête illisible." }); }
  const t = String(b.t || "");
  if (!TOKEN_RE.test(t)) return json(404, { ok: false, message: "Lien invalide ou expiré. Demandez un nouveau lien à ELEV8." });
  if (!ACTIONS.includes(b.action)) return json(400, { ok: false, message: "Action inconnue." });
  const now = deps.now();
  try {
    const r = b.action === "etat" ? await lirePourPartenaire({ t, now }) : await etapePartenaire({ t, quoi: b.action, now });
    if (r.erreur) return json(r.erreur[0], { ok: false, message: r.erreur[1] });
    return json(200, { ok: true, course: r.course });
  } catch (e) {
    console.error("Lien partenaire :", b.action, String(e && e.message).slice(0, 80));
    return json(500, { ok: false, message: "Erreur momentanée. Réessayez." });
  }
};
