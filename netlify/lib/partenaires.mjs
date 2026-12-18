/* ==========================================================================
   ELEV8 Private Driver — courses confiées à un chauffeur partenaire
   --------------------------------------------------------------------------
   ELEV8 fixe le prix (course saisie dans /chauffeur), puis « Confier à un partenaire » :
     · un lien unique /partenaire/#<jeton> est créé pour le chauffeur partenaire
       (sans compte ; le jeton n'est jamais stocké en clair : seule son empreinte sert de clé) ;
     · le partenaire voit le trajet, le client et LE PRIX FIXÉ PAR ELEV8, qu'il ne peut pas modifier ;
     · il signale « Client à bord », puis « Arrivé — encaisser » : le client paie à bord par le
       lien Stripe d'ELEV8 (QR code sur le téléphone du partenaire, SMS, et e-mail automatique
       si le client a une adresse) → l'argent arrive sur le compte ELEV8 ;
     · s'il est payé en espèces, il le déclare : la commission reste due sur le prix d'ELEV8 ;
     · « Course terminée » (après paiement) : facture finale comme pour toute course.
   Chaque étape est horodatée dans le dossier de paiement et signalée à ELEV8 par e-mail.
   ========================================================================== */
import { createHash, randomBytes } from "node:crypto";
import { magasin, parRef, lire as lirePaiement, modifier, deps as P } from "./paiements.mjs";
import { magasin as magasinDemandes, chargerParId } from "./demandes.mjs";
import { marquerPaye, terminer as terminerCourse } from "./sur-place.mjs";
import { alerteElev8, euros } from "./courriels.mjs";
import { envoyerUneFois } from "./notifications.mjs";
import { comptesOnyva, soldePaye } from "./onyva.mjs";

export const MOYEN_ESPECES_PARTENAIRE = "espèces (encaissées par le partenaire)";
export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const PREFIXE = "partenaire/";
const s = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const note = (x, quoi, now) => { x.historique = (x.historique || []).concat([{ le: new Date(now).toISOString(), quoi }]).slice(-40); return x; };
export const empreinte = (t) => createHash("sha256").update("elev8-partenaire\u0000" + t).digest("base64url").slice(0, 32);
const arrondi = (x) => Math.round(x * 100) / 100;

/* Montants : payé sur le compte ELEV8 → ELEV8 reverse la part du partenaire ;
               payé en espèces au partenaire → le partenaire doit la commission à ELEV8 */
export function comptes(p) {
  const P2 = p && p.partenaire;
  if (!P2) return null;
  const montant = p.montantCents / 100, commission = arrondi(montant * P2.commissionPct / 100), part = arrondi(montant - commission);
  const especes = !!(p.horsStripe && p.horsStripe.moyen === MOYEN_ESPECES_PARTENAIRE);
  const paye = ["paye", "rembourse_partiel"].includes(p.statut);
  if (p.onyva) return comptesOnyva(p, especes, paye);       // course ONYVA : acompte déjà encaissé par ELEV8, part = prix − 10 %
  return { montant, commission, part, especes, paye,
    sens: !paye ? "a_venir" : especes ? "commission_due" : "part_a_reverser",
    libelle: !paye ? "Commission prévue : " + euros(commission * 100) + " (" + P2.commissionPct + " %)"
      : especes ? "Payé en espèces au partenaire : il vous doit " + euros(commission * 100)
      : "Payé sur votre compte : vous reversez " + euros(part * 100) + " au partenaire" };
}

/* Résumé pour ELEV8 (affiché dans /chauffeur) */
export function resumePartenaire(p, origine) {
  const P2 = p && p.partenaire;
  if (!P2 || P2.retire) return null;
  return { nom: P2.nom, telephone: P2.telephone || "", commissionPct: P2.commissionPct, confieLe: P2.confieLe,
    aBordLe: P2.aBordLe || null, arriveLe: P2.arriveLe || null, especesLe: P2.especesLe || null, termineLe: P2.termineLe || null,
    lien: P2.jeton ? (origine || p.origine || "") + "/partenaire/#" + P2.jeton : "", comptes: comptes(p) };
}

/* ---------- ELEV8 : confier la course (ou changer de partenaire) ---------- */
export async function confier({ ref, nom, telephone = "", commissionPct, origine, now = P.now() }) {
  nom = s(nom, 80);
  const pct = Math.round(Number(String(commissionPct ?? "").replace(",", ".")) * 10) / 10;
  if (nom.length < 2) return { erreur: [422, "Indiquez le nom du partenaire."], champs: ["nom"] };
  if (!(pct >= 0 && pct <= 50)) return { erreur: [422, "Commission invalide (0 à 50 %)."], champs: ["commission"] };
  const st = magasin();
  const p = await parRef(st, ref);
  if (!p || !p.surPlace) return { erreur: [404, "Course introuvable."] };
  if (["annule", "remplace", "rembourse"].includes(p.statut) || p.etape === "realisee") return { erreur: [409, "Course annulée ou terminée : impossible de la confier."] };
  const jeton = randomBytes(24).toString("base64url");
  const ancien = p.partenaire && p.partenaire.cle;
  const r = await modifier(st, p.jeton, (x) => note({ ...x, partenaire: { nom, telephone: s(telephone, 30), commissionPct: pct, confieLe: new Date(now).toISOString(),
    cle: empreinte(jeton), jeton, aBordLe: null, arriveLe: null, especesLe: null, termineLe: null } }, "course confiée au partenaire " + nom + " (" + pct + " %)", now));
  await st.setJSON(PREFIXE + empreinte(jeton), { jeton: p.jeton, ref: p.ref, le: new Date(now).toISOString() });
  if (ancien) await st.delete(PREFIXE + ancien).catch(() => {});         // l'ancien lien ne fonctionne plus
  return { partenaire: resumePartenaire(r.p, origine) };
}

/* ---------- ELEV8 : reprendre la course (le lien du partenaire est désactivé) ---------- */
export async function retirer({ ref, now = P.now() }) {
  const st = magasin();
  const p = await parRef(st, ref);
  if (!p || !p.partenaire || p.partenaire.retire) return { erreur: [404, "Aucun partenaire sur cette course."] };
  await st.delete(PREFIXE + p.partenaire.cle).catch(() => {});
  await modifier(st, p.jeton, (x) => note({ ...x, partenaire: { ...x.partenaire, retire: new Date(now).toISOString(), jeton: null } }, "course reprise au partenaire " + p.partenaire.nom, now));
  return { ok: true };
}

/* ---------- Partenaire : lecture de la course par son lien ---------- */
async function parLien(t, now) {
  if (!TOKEN_RE.test(t || "")) return null;
  const st = magasin();
  const l = await st.get(PREFIXE + empreinte(t), { type: "json" });
  const p = l && l.jeton ? await lirePaiement(st, l.jeton) : null;
  if (!p || !p.partenaire || p.partenaire.retire || p.partenaire.cle !== empreinte(t)) return null;
  // Le lien expire 48 h après la prise en charge
  if (now > Date.parse(p.priseEnCharge) + 48 * 3600_000) return null;
  return { st, p };
}
async function demande(p, now) {
  try { const r = p.idDemande ? await chargerParId(magasinDemandes(), p.idDemande, now) : null; return r && r.record; } catch { return null; }
}
export async function vuePartenaire(p, now = P.now()) {
  const D = await demande(p, now);
  const C = (D && D.client) || {}, X = (D && D.prestation) || {};
  const paye = ["paye", "rembourse_partiel"].includes(p.statut);
  return {
    ref: p.ref, priseEnCharge: p.priseEnCharge, montant: p.montantCents / 100,
    depart: X.depart || "", destination: X.destination || "", vehicule: (X.vehicule || "").split(" — ")[0], passagers: X.passagers || 1,
    client: { prenom: C.prenom || "", nom: C.nom || "", telephone: C.telephone || "", email: !!C.email },
    partenaire: p.partenaire.nom,
    etapes: { aBordLe: p.partenaire.aBordLe || null, arriveLe: p.partenaire.arriveLe || null, especesLe: p.partenaire.especesLe || null, termineLe: p.partenaire.termineLe || (p.etape === "realisee" && p.realisation ? p.realisation.le : null) },
    paiement: { statut: paye ? "paye" : p.statut === "en_cours" ? "en_cours" : p.statut === "a_verifier" ? "a_verifier" : ["en_attente"].includes(p.statut) ? "a_payer" : "indisponible",
      moyen: p.horsStripe ? (p.horsStripe.moyen === MOYEN_ESPECES_PARTENAIRE ? "espèces" : p.horsStripe.moyen) : (paye ? "carte (en ligne)" : null), payeLe: p.payeLe || null,
      lien: p.statut === "en_attente" && p.origine ? p.origine + "/payer/" + p.jeton : "" },
    termine: p.etape === "realisee" || !!(p.onyva && p.onyva.etat === "terminee"),
    // course venue d'ONYVA : la page sert seulement à encaisser le solde (les étapes se font dans ONYVA)
    onyva: p.onyva ? { mode: p.onyva.mode } : null
  };
}
export async function lirePourPartenaire({ t, now = P.now() }) {
  const x = await parLien(t, now);
  if (!x) return { erreur: [404, "Lien invalide ou expiré. Demandez un nouveau lien à ELEV8."] };
  return { course: await vuePartenaire(x.p, now) };
}

/* E-mail au client à l'arrivée : lien de paiement d'ELEV8 (le client est dans la voiture) */
function mailReglement(D, p, lien) {
  const prenom = D && D.client && D.client.prenom ? "Bonjour " + D.client.prenom + "," : "Bonjour,";
  const t = [prenom, "", "Merci d'avoir voyagé avec ELEV8 Private Driver.", "", "Règlement de votre trajet (" + p.ref + ") : " + euros(p.montantCents) + " TTC, prix fixe convenu.",
    "Paiement sécurisé par carte ou Apple Pay :", lien, "", "Votre facture vous sera envoyée automatiquement.", "", "ELEV8 Private Driver", "contact@elev8privatedriver.com"].join("\n");
  const html = `<div style="font:15px/1.6 Helvetica,Arial,sans-serif;color:#1a1814;max-width:520px">${t.split("\n").map((l) => l === lien
    ? `<p><a href="${lien}" style="display:inline-block;background:#bca783;color:#0b0a09;padding:12px 20px;text-decoration:none;font-weight:600">Payer ${euros(p.montantCents)}</a></p>`
    : l ? `<p style="margin:0 0 6px">${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>` : "").join("")}</div>`;
  return { subject: "ELEV8 Private Driver — Règlement de votre trajet | " + p.ref, text: t, html };
}

/* ---------- Partenaire : étapes ---------- */
export async function etapePartenaire({ t, quoi, now = P.now() }) {
  const x = await parLien(t, now);
  if (!x) return { erreur: [404, "Lien invalide ou expiré. Demandez un nouveau lien à ELEV8."] };
  const { st } = x;
  let p = x.p;
  const D = await demande(p, now);
  const nom = p.partenaire.nom;
  const alerte = (cle, sujet, lignes) => envoyerUneFois(st, p, cle, alerteElev8(D, p, sujet, ["Partenaire : " + nom, ...lignes], ""), "elev8", now);
  const heure = new Date(now).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });

  if (quoi === "a_bord") {
    const r = await modifier(st, p.jeton, (y) => (y.partenaire && !y.partenaire.aBordLe ? note({ ...y, partenaire: { ...y.partenaire, aBordLe: new Date(now).toISOString() } }, "partenaire : client à bord", now) : null));
    p = r.p;
    if (r.change) await alerte("elev8_partenaire_a_bord", "Client à bord — " + heure, ["Le partenaire a pris en charge le client à " + heure + "."]);
  } else if (quoi === "arrive") {
    if (["annule", "remplace", "rembourse"].includes(p.statut)) return { erreur: [409, "Course annulée : contactez ELEV8."] };
    const r = await modifier(st, p.jeton, (y) => (y.partenaire && !y.partenaire.arriveLe ? note({ ...y, partenaire: { ...y.partenaire, arriveLe: new Date(now).toISOString(), aBordLe: y.partenaire.aBordLe || new Date(now).toISOString() } }, "partenaire : arrivé, encaissement", now) : null));
    p = r.p;
    if (r.change) {
      const lien = p.statut === "en_attente" && p.origine ? p.origine + "/payer/" + p.jeton : "";
      if (lien && D && D.client && D.client.email) await envoyerUneFois(st, p, "client_reglement_partenaire", mailReglement(D, p, lien), D.client.email, now);
      await alerte("elev8_partenaire_arrive", "Arrivé — encaissement " + euros(p.montantCents), ["Arrivée signalée à " + heure + ".", "Le client paie par le lien ELEV8 (QR code / SMS" + (D && D.client && D.client.email ? " / e-mail envoyé" : "") + ")."]);
    }
  } else if (quoi === "especes") {
    const r0 = await marquerPaye({ ref: p.ref, moyen: MOYEN_ESPECES_PARTENAIRE, reference: "déclaré par " + nom, now });
    if (r0.erreur) return r0;
    const r = await modifier(st, p.jeton, (y) => note({ ...y, partenaire: { ...y.partenaire, especesLe: new Date(now).toISOString(), arriveLe: y.partenaire.arriveLe || new Date(now).toISOString() } }, "partenaire : payé en espèces", now));
    p = r.p;
    const c = comptes(p);
    if (p.onyva) { await soldePaye(p, "especes"); await alerte("elev8_partenaire_especes", "Solde payé en espèces au chauffeur ONYVA", ["Le chauffeur déclare avoir encaissé " + euros(p.montantCents) + " en espèces à " + heure + ".", c.libelle + "."]); }
    else await alerte("elev8_partenaire_especes", "Payé en espèces au partenaire — commission " + euros(c.commission * 100), ["Le partenaire déclare avoir encaissé " + euros(p.montantCents) + " en espèces à " + heure + ".", "Commission due à ELEV8 : " + euros(c.commission * 100) + " (" + p.partenaire.commissionPct + " % du prix fixé)."]);
  } else if (quoi === "terminer") {
    const r0 = await terminerCourse({ ref: p.ref, now });
    if (r0.erreur) return r0;
    const r = await modifier(st, p.jeton, (y) => note({ ...y, partenaire: { ...y.partenaire, termineLe: new Date(now).toISOString() } }, "partenaire : course terminée", now));
    p = r.p;
    const c = comptes(p);
    await alerte("elev8_partenaire_termine", "Course terminée — " + c.libelle, ["Course terminée à " + heure + ".", c.libelle + "."]);
  } else if (quoi !== "etat") return { erreur: [400, "Action inconnue."] };
  return { course: await vuePartenaire(await lirePaiement(st, p.jeton), now) };
}
