/* ==========================================================================
   ELEV8 Private Driver — messages envoyés par ONYVA : POST /onyva-evenements
   --------------------------------------------------------------------------
   ONYVA prévient le site à chaque étape d'une course confiée (acceptee, liberee, annulee, terminee).
   Chaque message est signé (en-têtes X-Onyva-Horodatage et X-Onyva-Signature, secret ONYVA_SIGNATURE) :
   un message non signé, mal signé ou de plus de 10 minutes est refusé.
   Réponse à « acceptee » : le lien partenaire (encaissement à bord) et, si l'acompte n'est pas encore
   payé, le lien de l'acompte, qu'ONYVA envoie au client par SMS avec le chauffeur trouvé.
   ========================================================================== */
import { retenirContexte } from "../lib/environnement.mjs";
import { signatureOk, evenement, deps as O } from "../lib/onyva.mjs";
import { deps as P } from "../lib/paiements.mjs";

export const config = { path: "/onyva-evenements", rateLimit: { windowLimit: 120, windowSize: 60, aggregateBy: ["ip", "domain"] } };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

export default async (req, context) => {
  retenirContexte(context);
  if (req.method !== "POST") return json(405, { ok: false });
  const corps = await req.text();
  if (corps.length > 20000) return json(413, { ok: false });
  if (!signatureOk(req.headers.get("x-onyva-horodatage"), req.headers.get("x-onyva-signature"), corps, P.now())) return json(401, { ok: false, message: "Signature invalide." });
  let e; try { e = JSON.parse(corps); } catch { return json(400, { ok: false }); }
  if (!e || typeof e.evenement !== "string" || !/^E8-[A-Z0-9-]{3,30}$/.test(String(e.ref || ""))) return json(400, { ok: false });
  try {
    const r = await evenement(e, { origine: new URL(req.url).origin, now: P.now() });
    return json(r.status, r.corps);
  } catch (x) {
    console.error("ONYVA, événement", e.evenement, String(x && x.message).slice(0, 80));
    return json(500, { ok: false });                                  // ONYVA renverra le message
  }
};
export { O as deps };
