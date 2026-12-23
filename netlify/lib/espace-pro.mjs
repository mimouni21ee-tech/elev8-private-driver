/* ==========================================================================
   ELEV8 Private Driver — espace de réservation des partenaires (hôtels, domaines, entreprises…)
   --------------------------------------------------------------------------
   ELEV8 crée chaque partenaire depuis /chauffeur (onglet « Partenaires ») :
     type (hôtel, domaine viticole, entreprise, conciergerie, restaurant, autre), nom, adresse du lien
     (/partenaires/<nom-du-lien>), adresse de départ proposée, commission du partenaire (%),
     paiements autorisés, envoi automatique sur ONYVA.
   Accès : lien lisible elev8privatedriver.com/partenaires/<nom-du-lien> + CODE D'ACCÈS à 6 chiffres,
   saisi une fois par appareil (session signée gardée sur l'appareil, 1 an). Le code n'est jamais stocké
   en clair ; « Nouveau code » déconnecte tous les appareils du partenaire. 10 erreurs en 15 min : accès
   bloqué 15 min pour ce partenaire.
   Une course saisie par le partenaire suit le circuit habituel d'une course saisie par ELEV8 :
     · prix de la grille du site (jamais modifiable par le partenaire) ;
     · « Le client paie par SMS » : acompte par carte puis solde à bord (lien ELEV8) ; course immédiate :
       le lien d'acompte part tout de suite au client par SMS (envoyé par ONYVA), QR code en secours ;
     · « Réglé par le partenaire » (« sur la note de la chambre » pour un hôtel) : le client ne paie rien,
       le partenaire règle ELEV8 sur relevé mensuel ; ELEV8 verse sa part au chauffeur ONYVA (lundi).
   Clés (magasin des paiements) : pro/<id> · pro-lien/<nom-du-lien> → { id } · pro-course/<id>/<réf> → { jeton }
   ========================================================================== */
import { createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { magasin, parRef, modifier, deps as P } from "./paiements.mjs";
import { creerCourse, prixGrille, lireCourse, fiche, annuler, marquerPaye, terminer, maintenantParis, telephone, MESSAGES_ESTIMATION, MOYEN_PARTENAIRE } from "./sur-place.mjs";
import { confierOnyva, actif as onyvaActif, appel } from "./onyva.mjs";
import { alerteElev8 } from "./courriels.mjs";
import { envoyerUneFois } from "./notifications.mjs";

export const TYPES = { hotel: "Hôtel", domaine: "Domaine viticole", entreprise: "Entreprise", conciergerie: "Conciergerie", restaurant: "Restaurant", autre: "Autre" };
export const LIEN_RE = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;
const ID_RE = /^p[a-f0-9]{10}$/;
const PAIEMENTS = ["sms", "compte"];
const s = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const arr = (x) => Math.round(x * 100) / 100;
const note = (x, quoi, now) => { x.historique = (x.historique || []).concat([{ le: new Date(now).toISOString(), quoi }]).slice(-40); return x; };
const env = (k) => (process.env[k] || "").trim();
const urlSite = (origine) => (/^https:\/\//.test(env("URL")) ? env("URL").replace(/\/+$/, "") : origine);
export const libellePaiement = (pr) => (pr.type === "hotel" ? "Sur la note de la chambre" : "Réglé par " + pr.nom);

/* « Grand Hôtel La Cloche » → « grand-hotel-la-cloche » */
export function nomDeLien(v) {
  return String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");
}

/* ---------- Code d'accès et session de l'appareil ---------- */
const hacher = (code, sel) => scryptSync(String(code), sel, 32).toString("hex");
function nouveauCode(pr) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  pr.codeSel = randomBytes(12).toString("hex"); pr.codeHash = hacher(code, pr.codeSel); pr.codeVersion = (pr.codeVersion || 0) + 1;
  return code;
}
const cleSession = () => createHmac("sha256", env("DOCUMENTS_MOT_DE_PASSE") || "elev8").update("elev8-espace-pro-v1").digest();
const DUREE = 365 * 86400_000;
export function creerSession(pr, now) {
  const corps = `p1.${pr.id}.${pr.codeVersion}.${now + DUREE}`;
  return corps + "." + createHmac("sha256", cleSession()).update(corps).digest("base64url");
}
function lireSession(jeton, now) {
  if (typeof jeton !== "string" || jeton.length > 200) return null;
  const p = jeton.split("."); if (p.length !== 5 || p[0] !== "p1" || !ID_RE.test(p[1])) return null;
  const a = Buffer.from(p[4]), b = Buffer.from(createHmac("sha256", cleSession()).update(p.slice(0, 4).join(".")).digest("base64url"));
  if (a.length !== b.length || !timingSafeEqual(a, b) || !(Number(p[3]) > now)) return null;
  return { id: p[1], version: Number(p[2]), exp: Number(p[3]) };
}

/* ---------- ELEV8 : gestion des partenaires ---------- */
function publicPro(pr, extra) {
  return { id: pr.id, type: pr.type, typeLibelle: TYPES[pr.type] || "Autre", nom: pr.nom, lien: pr.lien, adresse: pr.adresse, commissionPct: pr.commissionPct, paiements: pr.paiements,
    onyvaAuto: !!pr.onyvaAuto, actif: !!pr.actif, cree: pr.cree, codeLe: pr.codeLe || null, ...(extra || {}) };
}
const adresseLien = (origine, pr) => urlSite(origine) + "/partenaires/" + pr.lien;
function lireFormulaire(b) {
  const type = Object.keys(TYPES).includes(b && b.type) ? b.type : "", nom = s(b && b.nom, 80), adresse = s(b && b.adresse, 200);
  const lien = nomDeLien(b && b.lien ? b.lien : nom);
  const commissionPct = Math.round(Number(String(b && b.commissionPct != null ? b.commissionPct : "").replace(",", ".")) * 10) / 10;
  const paiements = PAIEMENTS.filter((k) => Array.isArray(b && b.paiements) && b.paiements.includes(k));
  const bad = [];
  if (!type) bad.push("type");
  if (nom.length < 2) bad.push("nom");
  if (!LIEN_RE.test(lien) || lien.length < 3) bad.push("lien");
  if (adresse.length < 5) bad.push("adresse");
  if (!(commissionPct >= 0 && commissionPct <= 30)) bad.push("commission");
  if (!paiements.length) bad.push("paiements");
  if (bad.length) return { erreur: [422, "Champs à vérifier : " + bad.join(", ") + "."], champs: bad };
  return { pr: { type, nom, lien, adresse, commissionPct, paiements, onyvaAuto: !(b && b.onyvaAuto === false), actif: !(b && b.actif === false) } };
}
export async function listerPros() {
  const st = magasin(), { blobs } = await st.list({ prefix: "pro/" }), out = [];
  for (const b of blobs) { const pr = await st.get(b.key, { type: "json" }); if (pr) out.push(publicPro(pr)); }
  return out.sort((a, b) => a.nom.localeCompare(b.nom, "fr"));
}
export async function enregistrerPro(b, { origine, now = P.now() } = {}) {
  const f = lireFormulaire(b); if (f.erreur) return f;
  const st = magasin();
  const pris = await st.get("pro-lien/" + f.pr.lien, { type: "json" });
  if (b && b.id) {
    if (!ID_RE.test(b.id)) return { erreur: [400, "Partenaire inconnu."] };
    const pr = await st.get("pro/" + b.id, { type: "json" }); if (!pr) return { erreur: [404, "Partenaire introuvable."] };
    if (pris && pris.id !== pr.id) return { erreur: [409, "Ce nom de lien est déjà utilisé par un autre partenaire."], champs: ["lien"] };
    const ancien = pr.lien;
    Object.assign(pr, f.pr, { modifieLe: new Date(now).toISOString() });
    if (ancien !== pr.lien) { await st.setJSON("pro-lien/" + pr.lien, { id: pr.id }); await st.delete("pro-lien/" + ancien); }
    await st.setJSON("pro/" + pr.id, pr);
    return { partenaire: publicPro(pr, { adresseLien: adresseLien(origine, pr), lienChange: ancien !== pr.lien }) };
  }
  if (pris) return { erreur: [409, "Ce nom de lien est déjà utilisé par un autre partenaire."], champs: ["lien"] };
  const pr = { id: "p" + randomBytes(5).toString("hex"), ...f.pr, cree: new Date(now).toISOString(), echecs: [] };
  const code = nouveauCode(pr); pr.codeLe = new Date(now).toISOString();
  await st.setJSON("pro/" + pr.id, pr);
  await st.setJSON("pro-lien/" + pr.lien, { id: pr.id });
  return { partenaire: publicPro(pr, { adresseLien: adresseLien(origine, pr), code }) };
}
/* nouveau code : tous les appareils du partenaire sont déconnectés */
export async function changerCode({ id, origine, now = P.now() }) {
  if (!ID_RE.test(String(id || ""))) return { erreur: [400, "Partenaire inconnu."] };
  const st = magasin(), pr = await st.get("pro/" + id, { type: "json" }); if (!pr) return { erreur: [404, "Partenaire introuvable."] };
  const code = nouveauCode(pr); pr.codeLe = new Date(now).toISOString(); pr.echecs = [];
  await st.setJSON("pro/" + id, pr);
  return { partenaire: publicPro(pr, { adresseLien: adresseLien(origine, pr), code }) };
}

/* ---------- Accès du partenaire ---------- */
async function proParLien(lien) {
  if (!LIEN_RE.test(String(lien || ""))) return null;
  const st = magasin(), i = await st.get("pro-lien/" + lien, { type: "json" });
  return i && i.id ? st.get("pro/" + i.id, { type: "json" }) : null;
}
export async function presentation(lien) {
  const pr = await proParLien(lien);
  return pr && pr.actif ? { nom: pr.nom, type: pr.type } : null;
}
export async function connexion({ lien, code, now = P.now() }) {
  const st = magasin(), pr = await proParLien(lien);
  if (!pr || !pr.actif) return { erreur: [404, "Espace partenaire introuvable ou désactivé. Contactez ELEV8."] };
  const recents = (pr.echecs || []).filter((t) => now - t < 900_000);
  if (recents.length >= 10) return { erreur: [429, "Trop de codes erronés : réessayez dans 15 minutes ou demandez un nouveau code à ELEV8."] };
  const ok = /^\d{6}$/.test(String(code || "")) && pr.codeHash && timingSafeEqual(Buffer.from(hacher(code, pr.codeSel), "hex"), Buffer.from(pr.codeHash, "hex"));
  if (!ok) { pr.echecs = recents.concat([now]); await st.setJSON("pro/" + pr.id, pr); return { erreur: [401, "Code d'accès incorrect."] }; }
  if (recents.length) { pr.echecs = []; await st.setJSON("pro/" + pr.id, pr); }
  return { session: creerSession(pr, now), partenaire: etatPro(pr) };
}
/* partenaire de la session (code inchangé, accès actif, même lien) */
export async function proDeSession(jeton, lien, now = P.now()) {
  const x = lireSession(jeton, now); if (!x) return null;
  const pr = await magasin().get("pro/" + x.id, { type: "json" });
  return pr && pr.actif && pr.codeVersion === x.version && pr.lien === lien ? pr : null;
}
export function etatPro(pr) {
  return { nom: pr.nom, type: pr.type, adresse: pr.adresse, paiements: pr.paiements, commissionPct: pr.commissionPct, libelleCompte: libellePaiement(pr), maintenant: maintenantParis(P.now()) };
}

/* Entrée commune (prix et réservation) : tarif automatique (aller simple, jour / nuit selon l'heure, sans attente), Van dès 5 passagers */
function entree(b) {
  const passagers = Math.max(1, Math.min(7, parseInt(b && b.passagers, 10) || 1));
  return { depart: s(b && b.depart, 200), destination: s(b && b.destination, 200), passagers, vehicule: passagers >= 5 ? "van" : "confort",
    quand: b && b.quand === "plus_tard" ? "plus_tard" : "maintenant", date: s(b && b.date, 10), heure: s(b && b.heure, 5), trajet: "simple", periode: "auto", attenteMin: 0 };
}
export async function estimerPro(pr, b, now = P.now()) {
  const x = entree(b), e = lireCourse(x, now);
  if (e.depart.length < 3 || e.destination.length < 3) return { erreur: [422, MESSAGES_ESTIMATION.lieu] };
  const g = await prixGrille(e);
  if (g.erreur) return { erreur: [422, g.erreur === "indisponible" || g.erreur === "itineraire" ? "Prix impossible à calculer pour ce trajet : appelez ELEV8." : MESSAGES_ESTIMATION[g.erreur] || "Prix impossible à calculer."] };
  return { estimation: { montant: g.montant, distanceKm: g.distanceKm, dureeMin: g.dureeMin, vehicule: x.vehicule === "van" ? "Van · 7 places" : "Confort · 4 places", nuit: g.taxi && g.taxi.periode === "nuit" } };
}

export async function creerPro(pr, b, { origine, now = P.now() } = {}) {
  const x = entree(b), paiement = PAIEMENTS.includes(b && b.paiement) && pr.paiements.includes(b.paiement) ? b.paiement : null;
  const c = (b && b.client) || {}, tel = telephone(c.telephone), reference = s(b && b.reference, 40);
  const bagages = b && b.bagages !== "" && b.bagages != null ? Math.max(0, Math.min(10, parseInt(b.bagages, 10) || 0)) : null;
  const bad = [];
  if (!paiement) bad.push("paiement");
  if (!tel) bad.push("telephone");
  if (s(c.nom, 80).length < 2) bad.push("nom");
  if (paiement === "compte" && pr.type === "hotel" && !reference) bad.push("chambre");
  if (bad.length) return { erreur: [422, "Champs à vérifier : " + bad.join(", ") + "."], champs: bad };
  const e = lireCourse(x, now), g = await prixGrille(e);
  if (g.erreur) return { erreur: [422, g.erreur === "passe" || g.erreur === "horaire" ? MESSAGES_ESTIMATION[g.erreur] : "Prix impossible à calculer : appelez ELEV8."], champs: g.erreur === "passe" || g.erreur === "horaire" ? ["horaire"] : null };
  const infos = s(b && b.infos, 200);
  const refTxt = reference ? (pr.type === "hotel" ? "chambre " + reference : "réf. " + reference) : "";
  const precisions = ["Réservée par " + pr.nom + " (" + (TYPES[pr.type] || "partenaire").toLowerCase() + ")", paiement === "compte" ? libellePaiement(pr) + (refTxt ? " · " + refTxt : "") : "Paiement par le client (lien par SMS)", bagages != null ? bagages + " bagage" + (bagages > 1 ? "s" : "") : "", infos].filter(Boolean).join(" · ");
  const r = await creerCourse({ ...x, montant: g.montant, apporteur: pr.nom, precisions, origineLibelle: "Partenaire : " + pr.nom,
    client: { prenom: s(c.prenom, 60), nom: s(c.nom, 80), telephone: tel, email: s(c.email, 120) } }, { origine, now });
  if (r.erreur) return r;
  const ref = r.course.ref, st = magasin(), p0 = await parRef(st, ref);
  const pro = { id: pr.id, nom: pr.nom, type: pr.type, paiement, reference, commissionPct: pr.commissionPct, bagages, infos };
  await modifier(st, p0.jeton, (y) => note({ ...y, surPlace: { ...y.surPlace, pro } }, "réservée par " + pr.nom + (paiement === "compte" ? " (" + libellePaiement(pr).toLowerCase() + (refTxt ? ", " + refTxt : "") + ")" : ""), now));
  await st.setJSON("pro-course/" + pr.id + "/" + ref, { jeton: p0.jeton, le: new Date(now).toISOString() });

  // envoi sur ONYVA (si réglé pour ce partenaire), puis lien d'acompte par SMS pour une course immédiate
  let onyva = null, sms = null;
  if (pr.onyvaAuto && onyvaActif()) {
    onyva = await confierOnyva({ ref, paiement: paiement === "compte" ? "compte" : "carte", diffusion: "onyva", typeChauffeur: "indifferent", origine, now });
    if (!onyva.erreur && onyva.lienAcompte) {
      const pa = await parRef(st, ref), O = pa.onyva, lien = urlSite(origine) + "/payer/" + O.acompteJeton, quand = "du " + new Date(pa.priseEnCharge).toLocaleString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(" ", " à ").replace(":", "h");
      const a = await appel("sms-acompte", { ref, tel, lien, montant: O.acompteCents / 100, quand });
      sms = a.ok ? "envoye" : String(a.j.error || "SMS impossible").slice(0, 120);
      await modifier(st, pa.jeton, (y) => note({ ...y, onyva: { ...y.onyva, smsAcompte: { le: new Date(now).toISOString(), etat: a.ok ? "envoye" : "echec", message: a.ok ? "" : sms } } }, a.ok ? "lien d'acompte envoyé au client par SMS" : "SMS d'acompte non envoyé : " + sms, now));
    }
  }
  const p = await parRef(st, ref);
  await envoyerUneFois(st, p, "pro_nouvelle", alerteElev8(null, p, "Nouvelle course de " + pr.nom, [
    "Trajet : " + x.depart + " → " + x.destination, "Client : " + [c.prenom, c.nom].filter(Boolean).join(" ") + " · " + tel,
    paiement === "compte" ? "Paiement : " + libellePaiement(pr).toLowerCase() + (refTxt ? " (" + refTxt + ")" : "") + " — relevé mensuel du partenaire" : "Paiement : par le client (acompte par carte puis solde à bord)",
    onyva ? (onyva.erreur ? "ONYVA : envoi impossible (" + onyva.erreur[1] + ") : confiez-la depuis /chauffeur." : "Envoyée sur ONYVA.") : "À confier ou à faire vous-même depuis /chauffeur.",
    sms && sms !== "envoye" ? "SMS d'acompte non envoyé (" + sms + ") : le partenaire a le QR code." : ""].filter(Boolean), ""), "elev8", now);
  return { course: await vuePro(p, now), sms };
}

/* ---------- Vue du partenaire ---------- */
export async function vuePro(p, now = P.now()) {
  const c = await fiche(p, now), X = (p.surPlace && p.surPlace.pro) || {}, O = p.onyva || null, T = c.trajet || {}, C = c.client || {};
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
  const acAttente = !annulee && !!O && O.mode === "carte" && !O.acomptePayeLe && O.etat === "attente_acompte";
  return { ref: p.ref, priseEnCharge: p.priseEnCharge, depart: T.depart || "", destination: T.destination || "", passagers: T.passagers || 1,
    client: { prenom: C.prenom || "", nom: C.nom || "", telephone: C.telephone || "" }, prix, paiement: X.paiement || "sms", reference: X.reference || "",
    etat, detail, annulee, terminee, passee,
    acompte: O && O.mode === "carte" ? { montant: O.acompteCents / 100, paye: !!O.acomptePayeLe, lien: acAttente ? "/payer/" + O.acompteJeton : "", sms: O.smsAcompte ? O.smsAcompte.etat : null } : null,
    annulable: !annulee && !terminee && ["en_attente", "expire"].includes(p.statut) && !(O && O.acomptePayeLe) && !passee };
}
async function coursesPro(id) {
  const st = magasin(), { blobs } = await st.list({ prefix: "pro-course/" + id + "/" }), out = [];
  for (const b of blobs) { const l = await st.get(b.key, { type: "json" }); const p = l && l.jeton ? await st.get("paiement/" + l.jeton, { type: "json" }) : null; if (p) out.push(p); }
  return out;
}
export async function listePro(pr, now = P.now()) {
  const l = await Promise.all((await coursesPro(pr.id)).map((p) => vuePro(p, now)));
  const t = (c) => Date.parse(c.priseEnCharge) || 0;
  const avenir = l.filter((c) => !c.annulee && !c.terminee && !c.passee).sort((a, b) => t(a) - t(b));
  const passees = l.filter((c) => !avenir.includes(c)).sort((a, b) => t(b) - t(a)).slice(0, 100);
  return { avenir, passees };
}
export async function annulerPro(pr, ref, now = P.now()) {
  const p = await parRef(magasin(), ref);
  if (!p || !p.surPlace || !p.surPlace.pro || p.surPlace.pro.id !== pr.id) return { erreur: [404, "Course introuvable."] };
  if (p.onyva && p.onyva.acomptePayeLe) return { erreur: [409, "L'acompte est déjà payé : appelez ELEV8 pour annuler (remboursement du client)."] };
  if (Date.parse(p.priseEnCharge) - now < 15 * 60_000 && p.onyva && p.onyva.chauffeur) return { erreur: [409, "Le chauffeur est déjà en route : appelez ELEV8 pour annuler."] };
  const r = await annuler({ ref, now });
  if (r.erreur) return r;
  const q = await parRef(magasin(), ref);
  await envoyerUneFois(magasin(), q, "pro_annulee", alerteElev8(null, q, "Course annulée par " + pr.nom, ["Le partenaire a annulé la réservation" + (p.onyva ? " (annulée aussi sur ONYVA)." : ".")], ""), "elev8", now);
  return { course: await vuePro(q, now) };
}

/* ---------- Relevé du mois (AAAA-MM) : vu par le partenaire et par ELEV8 ---------- */
export async function releve(pr, mois, now = P.now()) {
  const m = /^\d{4}-\d{2}$/.test(String(mois || "")) ? mois : maintenantParis(now).date.slice(0, 7);
  const ps = (await coursesPro(pr.id)).filter((p) => maintenantParis(Date.parse(p.priseEnCharge)).date.slice(0, 7) === m);
  const lignes = [];
  for (const p of ps) {
    const v = await vuePro(p, now);
    if (v.annulee) continue;
    const X = p.surPlace.pro || {}, pct = Number.isFinite(X.commissionPct) ? X.commissionPct : pr.commissionPct;
    const effectuee = v.terminee || v.passee;
    lignes.push({ ref: v.ref, priseEnCharge: v.priseEnCharge, trajet: v.depart + " → " + v.destination, client: [v.client.prenom, v.client.nom].filter(Boolean).join(" "),
      prix: v.prix, paiement: v.paiement, reference: v.reference, effectuee, regle: v.paiement === "compte" && ["paye", "rembourse_partiel"].includes(p.statut),
      commission: effectuee ? arr(v.prix * pct / 100) : 0, commissionPct: pct });
  }
  lignes.sort((a, b) => Date.parse(a.priseEnCharge) - Date.parse(b.priseEnCharge));
  const compte = lignes.filter((l) => l.paiement === "compte");
  const totalCompte = arr(compte.reduce((a, l) => a + l.prix, 0)), dejaRegle = arr(compte.filter((l) => l.regle).reduce((a, l) => a + l.prix, 0));
  const commission = arr(lignes.reduce((a, l) => a + l.commission, 0));
  return { mois: m, partenaire: pr.nom, type: pr.type, libelleCompte: libellePaiement(pr), commissionPct: pr.commissionPct, lignes, totalCompte, dejaRegle, resteCompte: arr(totalCompte - dejaRegle), commission,
    net: arr(totalCompte - dejaRegle - commission), nbCourses: lignes.length };
}
export async function releveAdmin({ id, mois, now = P.now() }) {
  if (!ID_RE.test(String(id || ""))) return { erreur: [400, "Partenaire inconnu."] };
  const pr = await magasin().get("pro/" + id, { type: "json" }); if (!pr) return { erreur: [404, "Partenaire introuvable."] };
  return { releve: await releve(pr, mois, now) };
}
/* ELEV8 a reçu le virement du partenaire : courses du mois réglées par lui marquées payées (puis terminées si elles sont passées) */
export async function marquerRegle({ id, mois, now = P.now() }) {
  const R = await releveAdmin({ id, mois, now }); if (R.erreur) return R;
  let n = 0;
  for (const l of R.releve.lignes) {
    if (l.paiement !== "compte" || l.regle || !l.effectuee) continue;
    const r = await marquerPaye({ ref: l.ref, moyen: MOYEN_PARTENAIRE, reference: "relevé " + R.releve.mois, now });
    if (!r.erreur) { n++; try { await terminer({ ref: l.ref, now }); } catch { /* clôture manuelle */ } }
  }
  return { regles: n, releve: (await releveAdmin({ id, mois, now })).releve };
}
