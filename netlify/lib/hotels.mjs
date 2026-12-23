/* ==========================================================================
   ELEV8 Private Driver — hôtels partenaires (espace de réservation de l'accueil)
   --------------------------------------------------------------------------
   ELEV8 crée chaque hôtel depuis /chauffeur (rubrique « Hôtels partenaires ») :
     nom, adresse de l'hôtel, commission de l'hôtel (%), paiements autorisés, envoi automatique sur ONYVA.
   L'accueil de l'hôtel ouvre son lien privé /hotel/#<jeton> (aucun compte ni mot de passe ;
   le jeton n'est jamais stocké en clair, ELEV8 peut le remplacer ou couper l'accès à tout moment).
   Une course saisie par l'accueil suit le circuit habituel d'une course saisie par ELEV8 :
     · prix de la grille du site (jamais modifiable par l'hôtel) ;
     · paiement « par SMS » : le client paie un acompte par carte puis le solde à bord (lien ELEV8) ;
       course immédiate : le lien d'acompte part tout de suite au client par SMS (envoyé par ONYVA),
       et un QR code reste affiché à l'accueil en secours ;
     · paiement « sur la note de la chambre » : le client ne paie rien, l'hôtel règle ELEV8 sur relevé
       mensuel ; ELEV8 verse sa part au chauffeur ONYVA (lundi).
   Relevé du mois : courses mises sur la note (dues à ELEV8) et commission due à l'hôtel.
   Clés (magasin des paiements) : hotel/<id> · hotel-jeton/<sha256> → { id } · hotel-course/<id>/<réf> → { jeton }
   ========================================================================== */
import { createHash, randomBytes } from "node:crypto";
import { magasin, parRef, modifier, deps as P } from "./paiements.mjs";
import { creerCourse, prixGrille, lireCourse, fiche, annuler, marquerPaye, terminer, maintenantParis, telephone, MESSAGES_ESTIMATION, MOYEN_HOTEL } from "./sur-place.mjs";
import { confierOnyva, actif as onyvaActif, appel } from "./onyva.mjs";
import { alerteElev8 } from "./courriels.mjs";
import { envoyerUneFois } from "./notifications.mjs";

export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const ID_RE = /^h[a-f0-9]{10}$/;
const s = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const hash = (t) => createHash("sha256").update("elev8-hotel\u0000" + t).digest("hex");
const arr = (x) => Math.round(x * 100) / 100;
const note = (x, quoi, now) => { x.historique = (x.historique || []).concat([{ le: new Date(now).toISOString(), quoi }]).slice(-40); return x; };
const PAIEMENTS = ["sms", "chambre"];
const urlSite = (origine) => (/^https:\/\//.test(process.env.URL || "") ? process.env.URL.replace(/\/+$/, "") : origine);

/* ---------- ELEV8 : gestion des hôtels ---------- */
function publicHotel(h, extra) {
  return { id: h.id, nom: h.nom, adresse: h.adresse, commissionPct: h.commissionPct, paiements: h.paiements, onyvaAuto: !!h.onyvaAuto, actif: !!h.actif,
    cree: h.cree, lienLe: h.lienLe || null, ...(extra || {}) };
}
function lireFormulaire(b) {
  const nom = s(b && b.nom, 80), adresse = s(b && b.adresse, 200);
  const commissionPct = Math.round(Number(String(b && b.commissionPct != null ? b.commissionPct : "").replace(",", ".")) * 10) / 10;
  const paiements = PAIEMENTS.filter((k) => Array.isArray(b && b.paiements) && b.paiements.includes(k));
  const bad = [];
  if (nom.length < 2) bad.push("nom");
  if (adresse.length < 5) bad.push("adresse");
  if (!(commissionPct >= 0 && commissionPct <= 30)) bad.push("commission");
  if (!paiements.length) bad.push("paiements");
  if (bad.length) return { erreur: [422, "Champs à vérifier : " + bad.join(", ") + "."], champs: bad };
  return { h: { nom, adresse, commissionPct, paiements, onyvaAuto: !(b && b.onyvaAuto === false), actif: !(b && b.actif === false) } };
}
async function nouveauJeton(st, h, now) {
  if (h.jetonHash) await st.delete("hotel-jeton/" + h.jetonHash);
  const t = randomBytes(24).toString("base64url");
  h.jetonHash = hash(t); h.lienLe = new Date(now).toISOString();
  await st.setJSON("hotel-jeton/" + h.jetonHash, { id: h.id });
  return t;
}
export async function listerHotels() {
  const st = magasin(), { blobs } = await st.list({ prefix: "hotel/" }), out = [];
  for (const b of blobs) { const h = await st.get(b.key, { type: "json" }); if (h) out.push(publicHotel(h)); }
  return out.sort((a, b) => a.nom.localeCompare(b.nom, "fr"));
}
export async function enregistrerHotel(b, { origine, now = P.now() } = {}) {
  const f = lireFormulaire(b); if (f.erreur) return f;
  const st = magasin();
  if (b && b.id) {
    if (!ID_RE.test(b.id)) return { erreur: [400, "Hôtel inconnu."] };
    const h = await st.get("hotel/" + b.id, { type: "json" }); if (!h) return { erreur: [404, "Hôtel introuvable."] };
    Object.assign(h, f.h, { modifieLe: new Date(now).toISOString() });
    await st.setJSON("hotel/" + h.id, h);
    return { hotel: publicHotel(h) };
  }
  const h = { id: "h" + randomBytes(5).toString("hex"), ...f.h, cree: new Date(now).toISOString() };
  const t = await nouveauJeton(st, h, now);
  await st.setJSON("hotel/" + h.id, h);
  return { hotel: publicHotel(h, { lien: urlSite(origine) + "/hotel/#" + t }) };
}
/* nouveau lien : l'ancien ne marche plus (lien perdu, changement de personnel…) */
export async function nouveauLien({ id, origine, now = P.now() }) {
  if (!ID_RE.test(String(id || ""))) return { erreur: [400, "Hôtel inconnu."] };
  const st = magasin(), h = await st.get("hotel/" + id, { type: "json" }); if (!h) return { erreur: [404, "Hôtel introuvable."] };
  const t = await nouveauJeton(st, h, now); await st.setJSON("hotel/" + id, h);
  return { hotel: publicHotel(h, { lien: urlSite(origine) + "/hotel/#" + t }) };
}

/* ---------- Accès de l'accueil ---------- */
export async function hotelParJeton(t) {
  if (!TOKEN_RE.test(String(t || ""))) return null;
  const st = magasin(), i = await st.get("hotel-jeton/" + hash(t), { type: "json" });
  const h = i && i.id ? await st.get("hotel/" + i.id, { type: "json" }) : null;
  return h && h.actif ? h : null;
}
export function etatHotel(h) {
  return { nom: h.nom, adresse: h.adresse, paiements: h.paiements, commissionPct: h.commissionPct, maintenant: maintenantParis(P.now()) };
}

/* Entrée commune (prix et réservation) : tarif automatique (aller simple, jour / nuit selon l'heure, sans attente),
   Van dès 5 passagers */
function entree(b) {
  const passagers = Math.max(1, Math.min(7, parseInt(b && b.passagers, 10) || 1));
  return { depart: s(b && b.depart, 200), destination: s(b && b.destination, 200), passagers, vehicule: passagers >= 5 ? "van" : "confort",
    quand: b && b.quand === "plus_tard" ? "plus_tard" : "maintenant", date: s(b && b.date, 10), heure: s(b && b.heure, 5), trajet: "simple", periode: "auto", attenteMin: 0 };
}
export async function estimerHotel(h, b, now = P.now()) {
  const x = entree(b), e = lireCourse(x, now);
  if (e.depart.length < 3 || e.destination.length < 3) return { erreur: [422, MESSAGES_ESTIMATION.lieu] };
  const g = await prixGrille(e);
  if (g.erreur) return { erreur: [422, g.erreur === "indisponible" || g.erreur === "itineraire" ? "Prix impossible à calculer pour ce trajet : appelez ELEV8." : MESSAGES_ESTIMATION[g.erreur] || "Prix impossible à calculer."] };
  return { estimation: { montant: g.montant, distanceKm: g.distanceKm, dureeMin: g.dureeMin, vehicule: x.vehicule === "van" ? "Van · 7 places" : "Confort · 4 places", nuit: g.taxi && g.taxi.periode === "nuit" } };
}

export async function creerHotel(h, b, { origine, now = P.now() } = {}) {
  const x = entree(b), paiement = PAIEMENTS.includes(b && b.paiement) && h.paiements.includes(b.paiement) ? b.paiement : null;
  const c = (b && b.client) || {}, tel = telephone(c.telephone), chambre = s(b && b.chambre, 20);
  const bagages = b && b.bagages !== "" && b.bagages != null ? Math.max(0, Math.min(10, parseInt(b.bagages, 10) || 0)) : null;
  const bad = [];
  if (!paiement) bad.push("paiement");
  if (!tel) bad.push("telephone");
  if (s(c.nom, 80).length < 2) bad.push("nom");
  if (paiement === "chambre" && !chambre) bad.push("chambre");
  if (bad.length) return { erreur: [422, "Champs à vérifier : " + bad.join(", ") + "."], champs: bad };
  const e = lireCourse(x, now), g = await prixGrille(e);
  if (g.erreur) return { erreur: [422, g.erreur === "passe" || g.erreur === "horaire" ? MESSAGES_ESTIMATION[g.erreur] : "Prix impossible à calculer : appelez ELEV8."], champs: g.erreur === "passe" || g.erreur === "horaire" ? ["horaire"] : null };
  const infos = s(b && b.infos, 200);
  const precisions = ["Réservée par l'accueil de " + h.nom, paiement === "chambre" ? "Sur la note de la chambre " + chambre : "Paiement par le client (lien par SMS)", bagages != null ? bagages + " bagage" + (bagages > 1 ? "s" : "") : "", infos].filter(Boolean).join(" · ");
  const r = await creerCourse({ ...x, montant: g.montant, apporteur: h.nom, precisions, origineLibelle: "Hôtel partenaire : " + h.nom,
    client: { prenom: s(c.prenom, 60), nom: s(c.nom, 80), telephone: tel, email: s(c.email, 120) } }, { origine, now });
  if (r.erreur) return r;
  const ref = r.course.ref, st = magasin(), p0 = await parRef(st, ref);
  const hotel = { id: h.id, nom: h.nom, paiement, chambre: paiement === "chambre" ? chambre : "", commissionPct: h.commissionPct, bagages, infos };
  await modifier(st, p0.jeton, (y) => note({ ...y, surPlace: { ...y.surPlace, hotel } }, "réservée par l'accueil de " + h.nom + (paiement === "chambre" ? " (note de la chambre " + chambre + ")" : ""), now));
  await st.setJSON("hotel-course/" + h.id + "/" + ref, { jeton: p0.jeton, le: new Date(now).toISOString() });

  // envoi sur ONYVA (si réglé pour cet hôtel), puis lien d'acompte par SMS pour une course immédiate
  let onyva = null, sms = null;
  if (h.onyvaAuto && onyvaActif()) {
    onyva = await confierOnyva({ ref, paiement: paiement === "chambre" ? "compte" : "carte", diffusion: "onyva", typeChauffeur: "indifferent", origine, now });
    if (!onyva.erreur && onyva.lienAcompte) {
      const pa = await parRef(st, ref), O = pa.onyva, lien = urlSite(origine) + "/payer/" + O.acompteJeton, quand = "du " + new Date(pa.priseEnCharge).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(" ", " à ").replace(":", "h");
      const a = await appel("sms-acompte", { ref, tel, lien, montant: O.acompteCents / 100, quand });
      sms = a.ok ? "envoye" : String(a.j.error || "SMS impossible").slice(0, 120);
      await modifier(st, pa.jeton, (y) => note({ ...y, onyva: { ...y.onyva, smsAcompte: { le: new Date(now).toISOString(), etat: a.ok ? "envoye" : "echec", message: a.ok ? "" : sms } } }, a.ok ? "lien d'acompte envoyé au client par SMS" : "SMS d'acompte non envoyé : " + sms, now));
    }
  }
  const p = await parRef(st, ref);
  await envoyerUneFois(st, p, "hotel_nouvelle", alerteElev8(null, p, "Nouvelle course de " + h.nom, [
    "Trajet : " + x.depart + " → " + x.destination, "Client : " + [c.prenom, c.nom].filter(Boolean).join(" ") + " · " + tel,
    paiement === "chambre" ? "Paiement : sur la note de la chambre " + chambre + " (relevé mensuel de l'hôtel)" : "Paiement : par le client (acompte par carte puis solde à bord)",
    onyva ? (onyva.erreur ? "ONYVA : envoi impossible (" + onyva.erreur[1] + ") : confiez-la depuis /chauffeur." : "Envoyée sur ONYVA.") : "À confier ou à faire vous-même depuis /chauffeur.",
    sms && sms !== "envoye" ? "SMS d'acompte non envoyé (" + sms + ") : l'accueil a le QR code." : ""].filter(Boolean), ""), "elev8", now);
  return { course: await vueHotel(p, now), sms };
}

/* ---------- Vue de l'accueil ---------- */
const ACTIVE = ["en_attente", "expire", "paye", "en_cours", "a_verifier", "rembourse_partiel"];
export async function vueHotel(p, now = P.now()) {
  const c = await fiche(p, now), H = (p.surPlace && p.surPlace.hotel) || {}, O = p.onyva || null, T = c.trajet || {}, C = c.client || {};
  const annulee = p.statut === "annule" || p.statut === "rembourse" || (O && O.etat === "annulee");
  const passee = Date.parse(p.priseEnCharge) < now - 3 * 3600_000;
  const terminee = !annulee && (p.etape === "realisee" || (O && O.etat === "terminee"));
  const prix = O ? O.prixCents / 100 : p.montantCents / 100;
  const ch = O && O.chauffeur;
  let etat, detail = "";
  if (annulee) etat = "Annulée";
  else if (terminee) etat = "Terminée";
  else if (O && O.etat === "attente_acompte") { etat = "En attente de l'acompte du client"; detail = "Le client doit régler l'acompte : la recherche du chauffeur commence dès le paiement."; }
  else if (ch) { etat = "Chauffeur confirmé"; detail = [ch.prenom, [ch.vehicule, ch.couleur].filter(Boolean).join(" "), ch.plaque].filter(Boolean).join(" · "); }
  else if (O && ["publiee", "publication"].includes(O.etat)) etat = "Recherche du chauffeur";
  else if (O && O.etat === "echec_publication") etat = "Prise en charge par ELEV8";
  else etat = passee ? "Passée" : "Transmise à ELEV8";
  const acAttente = !annulee && !!O && O.mode === "carte" && !O.acomptePayeLe && ["attente_acompte", "chauffeur", "publiee"].includes(O.etat);
  return { ref: p.ref, priseEnCharge: p.priseEnCharge, depart: T.depart || "", destination: T.destination || "", passagers: T.passagers || 1,
    client: { prenom: C.prenom || "", nom: C.nom || "", telephone: C.telephone || "" }, prix, paiement: H.paiement || "sms", chambre: H.chambre || "",
    etat, detail, annulee, terminee, passee,
    acompte: O && O.mode === "carte" ? { montant: O.acompteCents / 100, paye: !!O.acomptePayeLe, lien: acAttente && O.etat === "attente_acompte" ? "/payer/" + O.acompteJeton : "", sms: O.smsAcompte ? O.smsAcompte.etat : null } : null,
    annulable: !annulee && !terminee && ["en_attente", "expire"].includes(p.statut) && !(O && O.acomptePayeLe) && !passee };
}
async function coursesHotel(id) {
  const st = magasin(), { blobs } = await st.list({ prefix: "hotel-course/" + id + "/" }), out = [];
  for (const b of blobs) { const l = await st.get(b.key, { type: "json" }); const p = l && l.jeton ? await st.get("paiement/" + l.jeton, { type: "json" }) : null; if (p) out.push(p); }
  return out;
}
export async function listeHotel(h, now = P.now()) {
  const l = await Promise.all((await coursesHotel(h.id)).map((p) => vueHotel(p, now)));
  const t = (c) => Date.parse(c.priseEnCharge) || 0;
  const avenir = l.filter((c) => !c.annulee && !c.terminee && !c.passee).sort((a, b) => t(a) - t(b));
  const passees = l.filter((c) => !avenir.includes(c)).sort((a, b) => t(b) - t(a)).slice(0, 100);
  return { avenir, passees };
}
export async function annulerHotel(h, ref, now = P.now()) {
  const p = await parRef(magasin(), ref);
  if (!p || !p.surPlace || !p.surPlace.hotel || p.surPlace.hotel.id !== h.id) return { erreur: [404, "Course introuvable."] };
  if (p.onyva && p.onyva.acomptePayeLe) return { erreur: [409, "L'acompte est déjà payé : appelez ELEV8 pour annuler (remboursement du client)."] };
  if (Date.parse(p.priseEnCharge) - now < 15 * 60_000 && p.onyva && p.onyva.chauffeur) return { erreur: [409, "Le chauffeur est déjà en route : appelez ELEV8 pour annuler."] };
  const r = await annuler({ ref, now });
  if (r.erreur) return r;
  const q = await parRef(magasin(), ref);
  await envoyerUneFois(magasin(), q, "hotel_annulee", alerteElev8(null, q, "Course annulée par " + h.nom, ["L'accueil de l'hôtel a annulé la réservation" + (p.onyva ? " (annulée aussi sur ONYVA)." : ".")], ""), "elev8", now);
  return { course: await vueHotel(q, now) };
}

/* ---------- Relevé du mois (AAAA-MM) : vu par l'hôtel et par ELEV8 ---------- */
export async function releve(h, mois, now = P.now()) {
  const m = /^\d{4}-\d{2}$/.test(String(mois || "")) ? mois : maintenantParis(now).date.slice(0, 7);
  const ps = (await coursesHotel(h.id)).filter((p) => maintenantParis(Date.parse(p.priseEnCharge)).date.slice(0, 7) === m);
  const lignes = [];
  for (const p of ps) {
    const v = await vueHotel(p, now);
    if (v.annulee) continue;
    const H = p.surPlace.hotel || {}, pct = Number.isFinite(H.commissionPct) ? H.commissionPct : h.commissionPct;
    const effectuee = v.terminee || v.passee;
    lignes.push({ ref: v.ref, priseEnCharge: v.priseEnCharge, trajet: v.depart + " → " + v.destination, client: [v.client.prenom, v.client.nom].filter(Boolean).join(" "),
      prix: v.prix, paiement: v.paiement, chambre: v.chambre, effectuee, regle: v.paiement === "chambre" && ["paye", "rembourse_partiel"].includes(p.statut),
      commission: effectuee ? arr(v.prix * pct / 100) : 0, commissionPct: pct });
  }
  lignes.sort((a, b) => Date.parse(a.priseEnCharge) - Date.parse(b.priseEnCharge));
  const chambre = lignes.filter((l) => l.paiement === "chambre");
  const totalChambre = arr(chambre.reduce((a, l) => a + l.prix, 0)), dejaRegle = arr(chambre.filter((l) => l.regle).reduce((a, l) => a + l.prix, 0));
  const commission = arr(lignes.reduce((a, l) => a + l.commission, 0));
  return { mois: m, hotel: h.nom, commissionPct: h.commissionPct, lignes, totalChambre, dejaRegle, resteChambre: arr(totalChambre - dejaRegle), commission,
    net: arr(totalChambre - dejaRegle - commission), nbCourses: lignes.length };
}
export async function releveAdmin({ id, mois, now = P.now() }) {
  if (!ID_RE.test(String(id || ""))) return { erreur: [400, "Hôtel inconnu."] };
  const h = await magasin().get("hotel/" + id, { type: "json" }); if (!h) return { erreur: [404, "Hôtel introuvable."] };
  return { releve: await releve(h, mois, now) };
}
/* ELEV8 a reçu le virement de l'hôtel : courses du mois sur la note marquées payées (puis terminées si elles sont passées) */
export async function marquerRegle({ id, mois, now = P.now() }) {
  const R = await releveAdmin({ id, mois, now }); if (R.erreur) return R;
  let n = 0;
  for (const l of R.releve.lignes) {
    if (l.paiement !== "chambre" || l.regle || !l.effectuee) continue;
    const r = await marquerPaye({ ref: l.ref, moyen: MOYEN_HOTEL, reference: "relevé " + R.releve.mois, now });
    if (!r.erreur) { n++; try { await terminer({ ref: l.ref, now }); } catch { /* clôture manuelle */ } }
  }
  return { regles: n, releve: (await releveAdmin({ id, mois, now })).releve };
}
