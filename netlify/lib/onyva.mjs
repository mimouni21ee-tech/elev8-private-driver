/* ==========================================================================
   ELEV8 Private Driver — courses confiées sur ONYVA (réseau de chauffeurs)
   --------------------------------------------------------------------------
   ELEV8 garde le client et l'encaissement ; ONYVA sert à trouver le chauffeur.
     · « Confier sur ONYVA » (page /chauffeur) : le client paie un ACOMPTE par carte
         - client qui réglera le solde par carte : acompte 30 %, solde 70 % par le lien ELEV8 à bord ;
         - client qui réglera le solde en espèces : acompte 10 % (= commission ELEV8), solde 90 % au chauffeur.
       Course programmée : publiée tout de suite ; l'acompte est demandé au client quand un chauffeur accepte
       (ONYVA lui envoie le lien par SMS avec le chauffeur trouvé ; 30 min pour payer, sinon annulation).
       Course immédiate (moins de 2 h) : l'acompte est payé d'abord, la course est publiée dès réception.
     · Le solde à bord passe par le lien partenaire habituel (/partenaire/#…), créé automatiquement
       au nom du chauffeur ONYVA dès son acceptation, et affiché dans sa mission ONYVA.
     · ONYVA tient les comptes avec le chauffeur : ELEV8 lui verse sa part (prix − 10 %) moins ce qu'il a
       encaissé en espèces ; dédommagement en cas d'annulation tardive (acompte − commission).
   Variables Netlify : ONYVA_URL, ONYVA_CLE, ONYVA_SIGNATURE (jamais dans le code ni le navigateur).
   ========================================================================== */
import { createHmac, timingSafeEqual } from "node:crypto";
import { magasin, parRef, creer, modifier, deps as P } from "./paiements.mjs";
import { expirerSession, stripeActif } from "./stripe.mjs";
import { confier, retirer } from "./partenaires.mjs";
import { fiche, terminer } from "./sur-place.mjs";
import { alerteElev8 } from "./courriels.mjs";
import { envoyerUneFois } from "./notifications.mjs";

export const deps = { fetch: (...a) => fetch(...a) };
const env = (k) => (process.env[k] || "").trim();
export const TAUX = { carte: 0.30, especes: 0.10 }, COMMISSION_PCT = 10;
export const actif = () => /^https:\/\//.test(env("ONYVA_URL")) && /^onyva_/.test(env("ONYVA_CLE")) && env("ONYVA_SIGNATURE").length >= 20;
const arr = (x) => Math.round(x * 100) / 100;
const note = (x, quoi, now) => { x.historique = (x.historique || []).concat([{ le: new Date(now).toISOString(), quoi }]).slice(-40); return x; };

/* Appel à ONYVA (clé dans l'en-tête, jamais dans l'adresse) */
export async function appel(action, corps) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const r = await deps.fetch(env("ONYVA_URL").replace(/\/+$/, "") + "/api/ext/v1/" + action, { method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env("ONYVA_CLE") }, body: JSON.stringify(corps) });
    let j = {}; try { j = await r.json(); } catch { j = {}; }
    return { ok: r.ok, status: r.status, j };
  } catch { return { ok: false, status: 0, j: { error: "ONYVA injoignable" } }; } finally { clearTimeout(t); }
}
/* Message reçu d'ONYVA : signature HMAC de « horodatage.corps », horodatage à moins de 10 min */
export function signatureOk(ts, sig, corps, now = P.now()) {
  const s = env("ONYVA_SIGNATURE"), n = Number(ts);
  if (s.length < 20 || !Number.isFinite(n) || Math.abs(now - n) > 600_000 || typeof sig !== "string" || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const a = Buffer.from(sig, "hex"), b = createHmac("sha256", s).update(String(ts) + "." + corps).digest();
  return a.length === b.length && timingSafeEqual(a, b);
}

/* Montants (en euros) d'une course confiée */
export function montants(o) {
  const prix = o.prixCents / 100, acompte = o.acompteCents / 100, commission = arr(prix * COMMISSION_PCT / 100), part = arr(prix - commission), solde = arr(prix - acompte);
  return { prix, acompte, solde, commission, part };
}
const immediate = (p, now) => Date.parse(p.priseEnCharge) - now < 2 * 3600_000;

/* Données de la course pour ONYVA */
async function corpsPublication(p, now, acomptePaye) {
  const c = await fiche(p, now), T = c.trajet || {}, C = c.client || {}, o = p.onyva, x = c.taxi || {};
  const infos = [x.trajet === "ar" ? "Aller-retour" : "", x.attenteMin ? "Attente " + x.attenteMin + " min" : ""].filter(Boolean).join(" · ");
  return { ref: p.ref, depart: T.depart || "", destination: T.destination || "", quand: Date.parse(p.priseEnCharge) - now < 25 * 60_000 ? "maintenant" : "plus_tard", priseEnCharge: Date.parse(p.priseEnCharge),
    passagers: T.passagers || 1, prix: o.prixCents / 100, commissionPct: COMMISSION_PCT, client: { prenom: C.prenom || "", nom: C.nom || "", telephone: C.telephone || "" },
    infos: [infos, p.surPlace && p.surPlace.pro ? "Client de " + p.surPlace.pro.nom : "", p.surPlace && p.surPlace.pro && p.surPlace.pro.infos ? p.surPlace.pro.infos : ""].filter(Boolean).join(" · ").slice(0, 300),
    bagages: p.surPlace && p.surPlace.pro && p.surPlace.pro.bagages != null ? p.surPlace.pro.bagages : undefined, paiement: o.mode, acompte: o.acompteCents / 100, acomptePaye: !!acomptePaye,
    diffusion: o.diffusion || "onyva", typeChauffeur: o.mode === "conventionne" ? "conventionne" : o.typeChauffeur || "indifferent" };
}

/* ---------- ELEV8 : confier une course saisie sur place ---------- */
export const DIFFUSIONS = ["onyva", "reseau_prio", "reseau_seul"], TYPES = ["indifferent", "taxi", "conventionne"];
export async function confierOnyva({ ref, paiement, diffusion, typeChauffeur, origine, now = P.now() }) {
  if (!actif()) return { erreur: [503, "ONYVA n'est pas configuré (ONYVA_URL, ONYVA_CLE, ONYVA_SIGNATURE)."] };
  const conv = typeChauffeur === "conventionne", compte = !conv && paiement === "compte";
  const mode = conv ? "conventionne" : compte ? "compte" : paiement === "especes" ? "especes" : paiement === "carte" ? "carte" : null;
  if (!mode) return { erreur: [422, "Choisissez comment le client règle le solde : carte ou espèces."] };
  if (!conv && !compte && !stripeActif()) return { erreur: [503, "Paiement en ligne désactivé : l'acompte ne peut pas être demandé."] };
  const dif = DIFFUSIONS.includes(diffusion) ? diffusion : "onyva", typ = TYPES.includes(typeChauffeur) ? typeChauffeur : "indifferent";
  const st = magasin();
  let p = await parRef(st, ref);
  if (!p || !p.surPlace) return { erreur: [404, "Course introuvable."] };
  if (p.onyva && p.onyva.etat !== "annulee") return { erreur: [409, "Course déjà confiée sur ONYVA."] };
  if (p.partenaire && !p.partenaire.retire) return { erreur: [409, "Course déjà confiée à un partenaire : reprenez-la d'abord."] };
  if (p.statut !== "en_attente") return { erreur: [409, "La course doit être enregistrée et non encore payée."] };
  const prixCents = p.montantCents;
  if (conv || compte) {
    // course conventionnée : le taxi encaisse tout (CPAM ou patient) et doit sa commission à ELEV8 ; pas d'acompte ni de lien ELEV8
    // course « compte » (client d'un partenaire réglé par lui : note de la chambre d'un hôtel, domaine, entreprise…) : le client ne paie rien à bord, ELEV8 verse sa part au chauffeur
    if (p.sessionActive) { try { await expirerSession(p.sessionActive); } catch { /* déjà fermée */ } }
    const oc = { mode, diffusion: dif, typeChauffeur: typ, prixCents, acompteCents: 0, acompteRef: null, acompteJeton: null, etat: "publication", confieLe: new Date(now).toISOString(), chauffeur: null, acomptePayeLe: null };
    const rc = await modifier(st, p.jeton, (x) => (x.statut === "en_attente" ? note({ ...x, sessionActive: null, onyva: oc }, (compte ? "confiée sur ONYVA (réglée par le partenaire : rien à encaisser auprès du client)" : "confiée sur ONYVA (course conventionnée : le chauffeur encaisse, commission due à ELEV8)"), now) : null));
    if (!rc.change) return { erreur: [409, "La course a changé entre-temps."] };
    return publier(rc.p, now, false, origine);
  }
  const acompteCents = Math.round(prixCents * TAUX[mode]);
  if (acompteCents < 100) return { erreur: [422, "Prix trop bas pour un acompte (1 € minimum)."] };
  // 1. le lien en cours de la course ne doit plus pouvoir servir pour le prix total
  if (p.sessionActive) { try { await expirerSession(p.sessionActive); } catch { /* déjà fermée */ } }
  // 2. dossier d'acompte (son propre lien /payer/…), puis la course passe au montant du solde
  const pa = await creer(st, { ref: ref + "-A", idDemande: p.idDemande, montant: acompteCents / 100, libelle: "Acompte — " + p.libelle, description: "Acompte de réservation (" + Math.round(TAUX[mode] * 100) + " %)",
    priseEnCharge: Date.parse(p.priseEnCharge), origine, surPlace: { apporteur: (p.surPlace && p.surPlace.apporteur) || "", chauffeur: null }, now });
  await modifier(st, pa.jeton, (x) => ({ ...x, acompteDe: ref }));
  const imm = immediate(p, now);
  const o = { mode, diffusion: dif, typeChauffeur: typ, prixCents, acompteCents, acompteRef: ref + "-A", acompteJeton: pa.jeton, etat: imm ? "attente_acompte" : "publication", confieLe: new Date(now).toISOString(), chauffeur: null, acomptePayeLe: null };
  const r = await modifier(st, p.jeton, (x) => (x.statut === "en_attente" ? note({ ...x, montantCents: prixCents - acompteCents, sessionActive: null, onyva: o }, "confiée sur ONYVA (client " + (mode === "carte" ? "carte" : "espèces") + ", acompte " + (acompteCents / 100).toFixed(2) + " €)", now) : null));
  if (!r.change) return { erreur: [409, "La course a changé entre-temps."] };
  p = r.p;
  if (imm) return { course: await fiche(p, now), onyva: vue(p), lienAcompte: origine + "/payer/" + pa.jeton };
  return publier(p, now, false, origine);
}
async function publier(p, now, acomptePaye, origine) {
  const st = magasin(), a = await appel("publier", await corpsPublication(p, now, acomptePaye));
  if (!a.ok) {
    await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "echec_publication", erreur: String(a.j.error || a.status).slice(0, 120) } }, "publication ONYVA impossible : " + String(a.j.error || a.status).slice(0, 80), now));
    return { erreur: [502, "ONYVA n'a pas accepté la course : " + (a.j.error || "injoignable") + ". Réessayez."], course: await fiche(await parRef(st, p.ref), now) };
  }
  const r = await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "publiee", id: a.j.course.onyva.id, refOnyva: a.j.course.onyva.ref, publieLe: new Date(now).toISOString(), erreur: null } }, "publiée sur ONYVA (" + a.j.course.onyva.ref + ")", now));
  return { course: await fiche(r.p, now), onyva: vue(r.p) };
}
/* nouvelle tentative de publication (ONYVA était injoignable) */
export async function republier({ ref, origine, now = P.now() }) {
  const p = await parRef(magasin(), ref);
  if (!p || !p.onyva || p.onyva.etat !== "echec_publication") return { erreur: [409, "Rien à republier."] };
  return publier(p, now, !!p.onyva.acomptePayeLe, origine);
}

/* Vue pour /chauffeur */
export function vue(p) {
  const o = p && p.onyva; if (!o) return null;
  return { ...montants(o), mode: o.mode, diffusion: o.diffusion || "onyva", typeChauffeur: o.typeChauffeur || "indifferent", etat: o.etat, refOnyva: o.refOnyva || "", chauffeur: o.chauffeur, acomptePaye: !!o.acomptePayeLe, acompteLien: o.acompteJeton ? "/payer/" + o.acompteJeton : "",
    erreur: o.erreur || null, annulation: o.annulation || null };
}

/* ---------- Événements envoyés par ONYVA ---------- */
export async function evenement(e, { origine, now = P.now() }) {
  const st = magasin(), p = await parRef(st, String(e.ref || ""));
  if (!p || !p.onyva) return { status: 404, corps: { ok: false } };
  const D = null, alerte = (cle, sujet, lignes) => envoyerUneFois(st, p, cle, alerteElev8(D, p, sujet, lignes, ""), "elev8", now);
  const ch = e.chauffeur || {}, v = ch.vehicule || {};
  if (e.evenement === "acceptee") {
    const nom = [ch.prenom, ch.societe ? "(" + ch.societe + ")" : ""].filter(Boolean).join(" ").slice(0, 80) || "Chauffeur ONYVA";
    if (p.onyva.mode === "compte") {
      // client d'un partenaire (hôtel, domaine, entreprise…) réglé par lui : rien à encaisser à bord, pas de lien partenaire
      const chauffeur = { prenom: ch.prenom || "", nom: ch.nom || "", societe: ch.societe || "", telephone: ch.telephone || "", vehicule: [v.marque, v.modele].filter(Boolean).join(" "), couleur: v.couleur || "", plaque: v.plaque || "", le: new Date(now).toISOString() };
      await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "chauffeur", chauffeur } }, "ONYVA : acceptée par " + nom + " (réglée par le partenaire)", now));
      const m = montants(p.onyva);
      await alerte("onyva_acceptee_" + e.onyva.id + "_" + (ch.id || "") + "_" + e.le, "Chauffeur trouvé sur ONYVA — " + nom, [
        "Véhicule : " + [chauffeur.vehicule, chauffeur.couleur, chauffeur.plaque].filter(Boolean).join(" "), "Téléphone : " + chauffeur.telephone,
        "Course réglée par " + ((p.surPlace && p.surPlace.pro && p.surPlace.pro.nom) || "le partenaire") + " (relevé mensuel) : le client ne paie rien à bord. Part du chauffeur à lui verser lundi : " + m.part.toFixed(2).replace(".", ",") + " €."]);
      return { status: 200, corps: { ok: true } };
    }
    if (p.onyva.mode === "conventionne") {
      // pas de lien d'encaissement ELEV8 : le taxi conventionné encaisse lui-même
      const chauffeur = { prenom: ch.prenom || "", nom: ch.nom || "", societe: ch.societe || "", telephone: ch.telephone || "", vehicule: [v.marque, v.modele].filter(Boolean).join(" "), couleur: v.couleur || "", plaque: v.plaque || "", le: new Date(now).toISOString() };
      await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "chauffeur", chauffeur } }, "ONYVA : acceptée par " + nom + " (conventionnée)", now));
      const m = montants(p.onyva);
      await alerte("onyva_acceptee_" + e.onyva.id + "_" + (ch.id || "") + "_" + e.le, "Taxi conventionné trouvé sur ONYVA — " + nom, [
        "Véhicule : " + [chauffeur.vehicule, chauffeur.couleur, chauffeur.plaque].filter(Boolean).join(" "), "Téléphone : " + chauffeur.telephone,
        "Le chauffeur encaisse la totalité (CPAM ou patient). Commission due à ELEV8 : " + m.commission.toFixed(2).replace(".", ",") + " € (à lui facturer)."]);
      return { status: 200, corps: { ok: true } };
    }
    const c = await confier({ ref: p.ref, nom, telephone: ch.telephone || "", commissionPct: COMMISSION_PCT, origine, now });
    if (c.erreur) return { status: 409, corps: { ok: false, message: c.erreur[1] } };
    const chauffeur = { prenom: ch.prenom || "", nom: ch.nom || "", societe: ch.societe || "", telephone: ch.telephone || "", vehicule: [v.marque, v.modele].filter(Boolean).join(" "), couleur: v.couleur || "", plaque: v.plaque || "", le: new Date(now).toISOString() };
    const r = await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "chauffeur", chauffeur } }, "ONYVA : acceptée par " + nom, now));
    await alerte("onyva_acceptee_" + e.onyva.id + "_" + (ch.id || "") + "_" + e.le, "Chauffeur trouvé sur ONYVA — " + nom, [
      "Véhicule : " + [chauffeur.vehicule, chauffeur.couleur, chauffeur.plaque].filter(Boolean).join(" "), "Téléphone : " + chauffeur.telephone,
      r.p.onyva.acomptePayeLe ? "Acompte déjà payé : la course est confirmée." : "Le client reçoit par SMS le lien de l'acompte (" + (r.p.onyva.acompteCents / 100).toFixed(2).replace(".", ",") + " €) : 30 min pour payer."]);
    return { status: 200, corps: { ok: true, lienEncaissement: c.partenaire.lien, lienAcompte: r.p.onyva.acomptePayeLe ? null : origine + "/payer/" + r.p.onyva.acompteJeton } };
  }
  if (e.evenement === "liberee") {
    if (p.partenaire && !p.partenaire.retire) await retirer({ ref: p.ref, now });
    await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "publiee", chauffeur: null } }, "ONYVA : désistement du chauffeur, course de nouveau proposée", now));
    await alerte("onyva_liberee_" + e.le, "Désistement du chauffeur ONYVA", ["Le lien partenaire est désactivé. La course est de nouveau proposée sur ONYVA."]);
    return { status: 200, corps: { ok: true } };
  }
  if (e.evenement === "annulee") {
    const pa = p.onyva.acompteRef ? await parRef(st, p.onyva.acompteRef) : null, acPaye = pa && ["paye", "rembourse_partiel", "a_verifier"].includes(pa.statut);
    if (pa && !acPaye && pa.sessionActive) { try { await expirerSession(pa.sessionActive); } catch { /* fermée */ } }
    if (pa && !acPaye) await modifier(st, pa.jeton, (x) => (["en_attente", "expire"].includes(x.statut) ? note({ ...x, statut: "annule", sessionActive: null }, "acompte annulé (course annulée sur ONYVA)", now) : null));
    if (p.partenaire && !p.partenaire.retire) await retirer({ ref: p.ref, now });
    if (p.sessionActive) { try { await expirerSession(p.sessionActive); } catch { /* fermée */ } }
    await modifier(st, p.jeton, (x) => note({ ...x, statut: ["en_attente", "expire"].includes(x.statut) ? "annule" : x.statut, etape: ["en_attente", "expire"].includes(x.statut) ? "annulee" : x.etape, sessionActive: null,
      onyva: { ...x.onyva, etat: "annulee", annulation: { le: new Date(now).toISOString(), motif: e.motif || "" } } }, "ONYVA : course annulée" + (e.motif === "acompte_non_paye" ? " (acompte non payé)" : ""), now));
    await alerte("onyva_annulee_" + e.le, e.motif === "acompte_non_paye" ? "Course annulée : acompte non payé" : "Course annulée sur ONYVA",
      [e.motif === "acompte_non_paye" ? "Le client n'a pas payé l'acompte dans le délai : la course est annulée et le chauffeur prévenu." : "La course a été annulée depuis ONYVA.", acPaye ? "Acompte déjà payé : remboursez-le si besoin (dans /documents)." : ""].filter(Boolean));
    return { status: 200, corps: { ok: true } };
  }
  if (e.evenement === "terminee") {
    await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "terminee" } }, "ONYVA : course terminée par le chauffeur", now));
    // la fin de course se fait dans ONYVA : la course est aussi marquée réalisée sur le site, si elle est payée (sinon ELEV8 la clôture à réception du solde)
    if (p.onyva.mode !== "conventionne") { try { await terminer({ ref: p.ref, now }); } catch { /* clôture manuelle */ } }
    return { status: 200, corps: { ok: true } };
  }
  return { status: 200, corps: { ok: true, ignore: true } };
}

/* ---------- Paiements reçus (webhook Stripe, lien partenaire) ---------- */
/* acompte payé : course immédiate -> publication ; course programmée -> confirmée sur ONYVA */
export async function acomptePaye(pa, now = P.now()) {
  if (!pa || !pa.acompteDe) return;
  const st = magasin(), p = await parRef(st, pa.acompteDe);
  if (!p || !p.onyva || p.onyva.acomptePayeLe) return;
  const r = await modifier(st, p.jeton, (x) => (x.onyva && !x.onyva.acomptePayeLe ? note({ ...x, onyva: { ...x.onyva, acomptePayeLe: new Date(now).toISOString() } }, "acompte payé (" + (x.onyva.acompteCents / 100).toFixed(2) + " €)", now) : null));
  if (!r.change) return;
  if (r.p.onyva.etat === "attente_acompte") { await publier(r.p, now, true, pa.origine || ""); return; }
  if (r.p.onyva.etat === "annulee") {
    await envoyerUneFois(st, r.p, "onyva_acompte_tardif", alerteElev8(null, r.p, "Acompte payé après l'annulation", ["Le client a payé l'acompte alors que la course était déjà annulée : remboursez-le dans /documents."], ""), "elev8", now);
    return;
  }
  const a = await appel("acompte", { ref: p.ref });
  if (!a.ok) await envoyerUneFois(st, r.p, "onyva_acompte_non_transmis", alerteElev8(null, r.p, "Acompte payé — ONYVA non prévenu", ["L'acompte est payé mais ONYVA n'a pas pu être prévenu (" + (a.j.error || a.status) + ").", "Le chauffeur attend la confirmation : prévenez-le."], ""), "elev8", now);
}
/* solde payé à bord : par le lien (Stripe) ou en espèces (déclaré par le chauffeur) */
export async function soldePaye(p, moyen) {
  if (!p || !p.onyva || !["chauffeur", "terminee"].includes(p.onyva.etat)) return;
  await appel("paiement", { ref: p.ref, moyen }).catch(() => {});
}
/* comptes affichés à ELEV8 et au chauffeur pour une course ONYVA */
export function comptesOnyva(p, payeEspeces, paye) {
  if (p.onyva.mode === "compte") { const mc = montants(p.onyva), fc = (x) => x.toFixed(2).replace(".", ",") + " €";
    return { montant: mc.prix, commission: mc.commission, part: mc.part, especes: false, paye: !!paye, acompte: 0, reverser: mc.part, aFacturer: 0, sens: "part_a_reverser",
      libelle: "Réglée par " + ((p.surPlace && p.surPlace.pro && p.surPlace.pro.nom) || "le partenaire") + " (relevé mensuel) : vous versez " + fc(mc.part) + " au chauffeur (lundi)" }; }
  if (p.onyva.mode === "conventionne") { const mc = montants(p.onyva), fc = (x) => x.toFixed(2).replace(".", ",") + " €";
    return { montant: mc.prix, commission: mc.commission, part: mc.part, especes: false, paye: !!paye, acompte: 0, reverser: 0, aFacturer: mc.commission, sens: "commission_a_facturer",
      libelle: "Course conventionnée : le chauffeur encaisse " + fc(mc.prix) + " · il vous doit " + fc(mc.commission) + " de commission (à lui facturer)" }; }
  const m = montants(p.onyva), cash = payeEspeces ? m.solde : 0, du = arr(m.part - cash), f = (x) => x.toFixed(2).replace(".", ",") + " €";
  return { montant: m.prix, commission: m.commission, part: m.part, especes: payeEspeces, paye, acompte: m.acompte, reverser: du,
    sens: !paye ? "a_venir" : du > 0 ? "part_a_reverser" : "rien",
    libelle: !paye ? "Prix " + f(m.prix) + " · acompte " + f(m.acompte) + " · solde à bord " + f(m.solde) + " · part du chauffeur " + f(m.part)
      : du > 0 ? (payeEspeces ? "Solde payé en espèces au chauffeur : vous lui versez " + f(du) + " (lundi)" : "Payé sur votre compte : vous versez " + f(du) + " au chauffeur (lundi)")
      : "Solde payé en espèces au chauffeur : rien à régler" };
}
/* annulation par ELEV8 depuis /chauffeur : dédommagement si moins de 24 h avant et acompte payé */
export async function annulerOnyva(p, { motif, now = P.now() }) {
  if (!p || !p.onyva || ["annulee", "terminee"].includes(p.onyva.etat)) return { ok: true };
  const m = montants(p.onyva), tardive = Date.parse(p.priseEnCharge) - now < 24 * 3600_000 && !!p.onyva.acomptePayeLe && !!p.onyva.chauffeur;
  const indemnite = tardive ? Math.max(0, arr(m.acompte - m.commission)) : 0;
  let a = { ok: true };
  if (p.onyva.etat !== "attente_acompte" && p.onyva.etat !== "echec_publication") a = await appel("annuler", { ref: p.ref, motif: motif || "Annulée par ELEV8", indemnite });
  const st = magasin();
  await modifier(st, p.jeton, (x) => note({ ...x, onyva: { ...x.onyva, etat: "annulee", annulation: { le: new Date(now).toISOString(), motif: motif || "", tardive, indemnite, aRembourser: !tardive && !!x.onyva.acomptePayeLe } } },
    "annulée sur ONYVA" + (tardive ? " (tardive : " + indemnite.toFixed(2) + " € au chauffeur, acompte conservé)" : x.onyva.acomptePayeLe ? " (plus de 24 h avant : acompte à rembourser)" : ""), now));
  const pa = p.onyva.acompteRef ? await parRef(st, p.onyva.acompteRef) : null;
  if (pa && ["en_attente", "expire"].includes(pa.statut)) {
    if (pa.sessionActive) { try { await expirerSession(pa.sessionActive); } catch { /* fermée */ } }
    await modifier(st, pa.jeton, (x) => (["en_attente", "expire"].includes(x.statut) ? note({ ...x, statut: "annule", sessionActive: null }, "acompte annulé", now) : null));
  }
  return a.ok ? { ok: true, tardive, indemnite } : { ok: false, message: a.j.error || "ONYVA injoignable" };
}
