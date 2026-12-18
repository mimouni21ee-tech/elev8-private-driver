/* Tests automatisés : courses confiées sur ONYVA (acompte, chauffeur trouvé, solde à bord, annulations).
   Lancement : node tests/onyva.test.mjs
   Aucun service extérieur : Stripe, l'itinéraire, le stockage et les e-mails sont simulés.
   Les signatures des webhooks sont calculées exactement comme Stripe (HMAC-SHA256). */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

let ok = 0;
const t = async (nom, f) => { try { await f(); ok++; console.log("✓ " + nom); } catch (e) { console.error("✗ " + nom + "\n  " + (e && e.stack || e)); process.exitCode = 1; } };

/* ---------- Environnement de test ---------- */
const CLE = "sk_test_" + "x".repeat(24), SECRET = "whsec_" + "s".repeat(32);
Object.assign(process.env, { PAIEMENT_STRIPE: "test", STRIPE_SECRET_KEY: CLE, STRIPE_WEBHOOK_SECRET: SECRET, DOCUMENTS_MOT_DE_PASSE: "mot-de-passe-de-test",
  EMAIL_API_KEY: "cle-email", MAIL_TO: "contact@elev8privatedriver.com", MAIL_FROM: "reservations@example.test", GOOGLE_MAPS_API_KEY: "cle-google", EMAILS_TEST_AUTORISES: "claire@example.test",
  FACTURATION_AUTOMATIQUE: "non", RATE_GLOBAL_PER_HOUR: "1000" });   // nombreuses demandes de test dans la même heure simulée          // étapes précédentes testées sans facturation automatique ; activée pour les tests de l'étape 2
let NOW = Date.parse("2026-11-17T12:00:00Z");
const horloge = () => NOW;
Date.now = horloge;          // toute la simulation (contrôles de date du formulaire compris) suit l'horloge du test

function fauxStore() {
  const m = new Map(); let v = 0;
  return { m,
    async get(k) { return m.has(k) ? structuredClone(m.get(k).d) : null; },
    async getWithMetadata(k) { return m.has(k) ? { data: structuredClone(m.get(k).d), etag: m.get(k).e, metadata: m.get(k).meta || {} } : null; },
    async getMetadata(k) { return m.has(k) ? { metadata: m.get(k).meta || {} } : null; },
    async setJSON(k, d, o = {}) {
      if (o.onlyIfNew && m.has(k)) return { modified: false };
      if (o.onlyIfMatch && (!m.has(k) || m.get(k).e !== o.onlyIfMatch)) return { modified: false };
      m.set(k, { d: structuredClone(d), e: "e" + (++v), meta: o.metadata }); return { modified: true };
    },
    async delete(k) { m.delete(k); },
    async list({ prefix }) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; } };
}

/* ---------- Faux Stripe (API REST) ---------- */
const S = { sessions: new Map(), charges: new Map(), idem: new Map(), refunds: [], creations: 0, n: 0 };
async function fauxStripe(url, init = {}) {
  const u = new URL(url), chemin = u.pathname, h = init.headers || {};
  const rep = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });
  assert.ok(String(h.Authorization).startsWith("Bearer sk_test_"), "clé de test attendue");
  const corps = new URLSearchParams(init.body || "");
  const cleIdem = h["Idempotency-Key"];
  if (cleIdem && S.idem.has(cleIdem)) return rep(structuredClone(S.idem.get(cleIdem)));
  let r;
  if (init.method === "POST" && chemin === "/v1/checkout/sessions") {
    S.creations++;
    const id = "cs_test_" + (++S.n);
    r = { id, object: "checkout.session", url: "https://checkout.stripe.com/c/pay/" + id, status: "open", payment_status: "unpaid", livemode: false,
      amount_total: Number(corps.get("line_items[0][price_data][unit_amount]")), currency: corps.get("line_items[0][price_data][currency]"),
      client_reference_id: corps.get("client_reference_id"), customer_email: corps.get("customer_email"), expires_at: Number(corps.get("expires_at")),
      metadata: { ref: corps.get("metadata[ref]"), paiement: corps.get("metadata[paiement]"), version: corps.get("metadata[version]") },
      payment_method_types: [corps.get("payment_method_types[0]")], mode: corps.get("mode"), success_url: corps.get("success_url"), payment_intent: null,
      texteCgv: corps.get("custom_text[submit][message]") };
    S.sessions.set(id, r);
  } else if (init.method === "GET" && chemin.startsWith("/v1/checkout/sessions/")) {
    r = S.sessions.get(decodeURIComponent(chemin.split("/")[4]));
    if (!r) return rep({ error: { type: "invalid_request_error", code: "resource_missing" } }, 404);
  } else if (init.method === "POST" && /\/expire$/.test(chemin)) {
    r = S.sessions.get(chemin.split("/")[4]);
    if (!r || r.status !== "open") return rep({ error: { type: "invalid_request_error" } }, 400);
    r.status = "expired";
  } else if (init.method === "POST" && chemin === "/v1/refunds") {
    const pi = corps.get("payment_intent"), ch = [...S.charges.values()].find((c) => c.payment_intent === pi);
    ch.amount_refunded = ch.amount; r = { id: "re_test_" + (++S.n), payment_intent: pi, amount: ch.amount, status: "succeeded" };
    S.refunds.push(r);
  } else if (init.method === "GET" && chemin.startsWith("/v1/charges/")) {
    r = S.charges.get(chemin.split("/")[3]);
  } else throw new Error("appel Stripe inattendu " + init.method + " " + chemin);
  if (cleIdem) S.idem.set(cleIdem, structuredClone(r));
  return rep(structuredClone(r));
}
/* Le client paie sur la page Stripe (simulation de ce que fait Stripe) */
function payerChezStripe(id, { differe = false, montant } = {}) {
  const s = S.sessions.get(id); s.status = "complete";
  if (montant) s.amount_total = montant;
  s.payment_status = differe ? "unpaid" : "paid";
  s.payment_intent = "pi_test_" + (++S.n);
  const ch = { id: "ch_test_" + (++S.n), amount: s.amount_total, amount_refunded: 0, payment_intent: s.payment_intent };
  S.charges.set(ch.id, ch);
  return s;
}


/* ---------- Modules testés ---------- */
const STR = await import("../netlify/lib/stripe.mjs");
const PAI = await import("../netlify/lib/paiements.mjs");
const DEM = await import("../netlify/lib/demandes.mjs");
const MAIL = await import("../netlify/lib/courriels.mjs");
const EST = await import("../netlify/lib/estimation.mjs");
const SP = await import("../netlify/lib/sur-place.mjs");
const { default: chauffeur, deps: chDeps, creerSession: sessionChauffeur } = await import("../netlify/functions/chauffeur.mjs");
const { default: payer } = await import("../netlify/functions/payer.mjs");
const { default: webhook } = await import("../netlify/functions/stripe-webhook.mjs");
const { default: documents, deps: docDeps, creerSession: sessionDocuments } = await import("../netlify/functions/documents.mjs");
const { suivre } = await import("../netlify/functions/suivi-paiements.mjs");
const GES = await import("../netlify/lib/gestion.mjs");

STR.deps.fetch = fauxStripe; STR.deps.now = horloge; PAI.deps.now = horloge; EST.deps.now = horloge; docDeps.now = horloge; chDeps.now = horloge;
PAI.deps.store = fauxStore(); DEM.deps.store = fauxStore(); docDeps.store = fauxStore();
const envoyes = [];
MAIL.deps.send = async (m) => { envoyes.push(m); };
const DEVIS = await import("../netlify/lib/devis-auto.mjs");
{ const { readFileSync } = await import("node:fs"); const sb = {}; new Function("window", readFileSync(new URL("../public/config.js", import.meta.url), "utf8"))(sb); DEVIS.deps.config = sb.SITE_CONFIG; docDeps.config = sb.SITE_CONFIG; }
DEVIS.deps.store = docDeps.store;
// Itinéraire simulé : Grand Hôtel La Cloche → BMW (≈ 8,3 km dans Dijon)
let routeKm = 8300;
EST.deps.fetch = async (url) => {
  if (!String(url).startsWith("https://routes.googleapis.com")) throw new Error("URL inattendue " + url);
  return { ok: true, status: 200, json: async () => ({ routes: [{ distanceMeters: routeKm, duration: "900s", legs: [{ startLocation: { latLng: { latitude: 47.3233, longitude: 5.0274 } }, endLocation: { latLng: { latitude: 47.29, longitude: 5.05 } } }] }] }) };
};
SP.deps.reverse = async (lat, lon) => (Math.abs(lat - 47.3226) < 0.01 ? "14 Place Darcy 21000 Dijon" : null);

const ORIGINE = "https://elev8privatedriver.com";
let ipN = 0;
async function ch(body, { session = JETON } = {}) {
  const r = await chauffeur(new Request(ORIGINE + "/chauffeur-api", { method: "POST", headers: { "content-type": "application/json", origin: ORIGINE }, body: JSON.stringify({ session, ...body }) }), { ip: "9.9.9." + (++ipN % 250) });
  return { status: r.status, j: await r.json() };
}
let nEvt = 0;
const signer = (corps, ts = Math.floor(NOW / 1000)) => `t=${ts},v1=${createHmac("sha256", SECRET).update(`${ts}.${corps}`).digest("hex")}`;
async function evenement(type, objet) {
  const corps = JSON.stringify({ id: "evt_ch_" + (++nEvt), object: "event", type, livemode: false, data: { object: objet } });
  const r = await webhook(new Request(ORIGINE + "/stripe-webhook", { method: "POST", headers: { "stripe-signature": signer(corps), "content-type": "application/json" }, body: corps }));
  return { status: r.status };
}
const ouvrir = async (lien) => { const r = await payer(new Request(ORIGINE + lien), { params: { jeton: lien.split("/").pop() } }); return { status: r.status, loc: r.headers.get("location") }; };
const dossier = (ref) => PAI.parRef(PAI.magasin(), ref);
const course = (extra = {}) => ({ action: "creer", depart: "Grand Hôtel La Cloche, 14 Place Darcy, 21000 Dijon", destination: "BMW Hénin, 21000 Dijon", vehicule: "confort", passagers: 1,
  montant: 22, client: { prenom: "Paul", nom: "Durand", telephone: "06 12 34 56 78" }, apporteur: "Voiturier La Cloche", ...extra });

let JETON = null;
/* ====================================================================== */

/* ---------- ONYVA simulé ---------- */
const { createHmac: hmac } = await import("node:crypto");
Object.assign(process.env, { ONYVA_URL: "https://onyva.example", ONYVA_CLE: "onyva_" + "k".repeat(43), ONYVA_SIGNATURE: "onyvasig_" + "s".repeat(43) });
const ON = await import("../netlify/lib/onyva.mjs");
const { default: onyvaEvt } = await import("../netlify/functions/onyva-evenements.mjs");
const { default: partenaireApi, deps: partDeps } = await import("../netlify/functions/partenaire.mjs");
partDeps.now = horloge;
const appels = []; let onyvaPanne = false, nOn = 0;
ON.deps.fetch = async (url, init) => {
  assert.equal(init.headers.Authorization, "Bearer " + process.env.ONYVA_CLE);
  const action = url.split("/api/ext/v1/")[1], b = JSON.parse(init.body); appels.push({ action, b });
  if (onyvaPanne) return { ok: false, status: 503, json: async () => ({ error: "maintenance" }) };
  const c = { ref: b.ref, onyva: { id: "c" + (++nOn), ref: "C-" + nOn }, statut: "publiee" };
  return { ok: true, status: 200, json: async () => ({ ok: true, course: c }) };
};
async function evt(e, { signe = true, ts = NOW } = {}) {
  const corps = JSON.stringify(e), sig = hmac("sha256", process.env.ONYVA_SIGNATURE).update(ts + "." + corps).digest("hex");
  const r = await onyvaEvt(new Request(ORIGINE + "/onyva-evenements", { method: "POST", headers: { "content-type": "application/json", "x-onyva-horodatage": String(ts), "x-onyva-signature": signe ? sig : "0".repeat(64) }, body: corps }), {});
  return { status: r.status, j: await r.json() };
}
async function pa(tk, action) {
  const r = await partenaireApi(new Request(ORIGINE + "/partenaire-api", { method: "POST", headers: { "content-type": "application/json", origin: ORIGINE }, body: JSON.stringify({ t: tk, action }) }), { ip: "8.8.8.8" });
  return { status: r.status, j: await r.json() };
}
const jetonDe = (lien) => lien.split("#")[1];
const chauffeurOnyva = { id: "ON-UD03", societe: "VTC Karim", prenom: "Karim", nom: "B.", telephone: "06 00 00 10 03", vehicule: { marque: "Tesla", modele: "Model Y", couleur: "noire", plaque: "AB-123-CD" } };
const jourPlus = (j) => new Date(NOW + j * 86400_000).toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" });
const payerLien = async (lien) => { const o = await ouvrir(new URL(lien, ORIGINE).pathname); const s = payerChezStripe(o.loc.split("/").pop()); return evenement("checkout.session.completed", { id: s.id, object: "checkout.session" }); };
JETON = (await ch({ action: "connexion", motDePasse: "mot-de-passe-de-test" }, { session: undefined })).j.session;
const nouvelle = async (extra) => { const r = await ch(course({ montant: 100, motif: "Prix convenu avec le client", client: { prenom: "Claire", nom: "Fictive", telephone: "06 12 34 56 78", email: "claire@example.test" }, ...extra })); assert.equal(r.status, 200, JSON.stringify(r.j)); return r.j.course; };

/* ====================================================================== */
let C1, A1;
await t("ONYVA non configuré : refus clair ; configuré : l'espace chauffeur l'indique", async () => {
  const sauve = process.env.ONYVA_CLE; process.env.ONYVA_CLE = "";
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(3), heure: "14:30" });
  assert.equal((await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte" })).status, 503);
  process.env.ONYVA_CLE = sauve;
  assert.equal((await ch({ action: "verifier" })).j.onyva, true);
});
await t("programmée, client par carte : acompte 30 % (lien séparé), solde 70 € sur la course, publiée sur ONYVA", async () => {
  C1 = await nouvelle({ quand: "plus_tard", date: jourPlus(3), heure: "14:30" });
  assert.equal((await ch({ action: "onyva-confier", ref: C1.ref, paiement: "rien" })).status, 422);
  const r = await ch({ action: "onyva-confier", ref: C1.ref, paiement: "carte" });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const O = r.j.course.onyva;
  assert.equal(O.etat, "publiee"); assert.equal(O.acompte, 30); assert.equal(O.solde, 70); assert.equal(O.part, 90); assert.equal(r.j.course.montant, 70);
  const pub = appels.find((a) => a.action === "publier" && a.b.ref === C1.ref);
  assert.equal(pub.b.prix, 100); assert.equal(pub.b.acompte, 30); assert.equal(pub.b.paiement, "carte"); assert.equal(pub.b.quand, "plus_tard"); assert.equal(pub.b.acomptePaye, false);
  assert.equal(pub.b.client.telephone, "+33612345678");
  A1 = await dossier(C1.ref + "-A"); assert.equal(A1.montantCents, 3000); assert.equal(A1.acompteDe, C1.ref);
  assert.equal((await ch({ action: "onyva-confier", ref: C1.ref, paiement: "carte" })).status, 409, "pas deux fois");
  assert.equal((await ch({ action: "confier", ref: C1.ref, nom: "Taxi Ami", commissionPct: 10 })).status, 200, "le formulaire partenaire reste techniquement possible");
  await ch({ action: "retirer", ref: C1.ref });
});
let TP1;
await t("message ONYVA : non signé ou trop ancien refusé ; « acceptee » → lien partenaire au nom du chauffeur + lien d'acompte, alerte ELEV8", async () => {
  const e = { evenement: "acceptee", ref: C1.ref, onyva: { id: "c2", ref: "C-2" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva };
  assert.equal((await evt(e, { signe: false })).status, 401);
  assert.equal((await evt(e, { ts: NOW - 20 * 60_000 })).status, 401);
  envoyes.length = 0;
  const r = await evt(e);
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.match(r.j.lienEncaissement, /^https:\/\/elev8privatedriver\.com\/partenaire\/#[A-Za-z0-9_-]{32}$/);
  assert.equal(r.j.lienAcompte, ORIGINE + "/payer/" + A1.jeton);
  TP1 = jetonDe(r.j.lienEncaissement);
  const c = (await ch({ action: "etat", ref: C1.ref })).j.course;
  assert.equal(c.onyva.etat, "chauffeur"); assert.equal(c.onyva.chauffeur.plaque, "AB-123-CD"); assert.match(c.partenaire.nom, /Karim/);
  assert.ok(envoyes.some((m) => /Chauffeur trouvé sur ONYVA/.test(m.subject) && /Tesla Model Y noire AB-123-CD/.test(m.text)));
  const v = (await pa(TP1, "etat")).j.course; assert.equal(v.montant, 70, "le chauffeur encaisse le solde, pas le prix total");
});
await t("le client paie l'acompte → ONYVA prévenu (course confirmée) ; solde payé par le lien → ONYVA prévenu ; ELEV8 verse 90 € au chauffeur", async () => {
  appels.length = 0;
  assert.equal((await payerLien("/payer/" + A1.jeton)).status, 200);
  assert.ok(appels.some((a) => a.action === "acompte" && a.b.ref === C1.ref));
  let c = (await ch({ action: "etat", ref: C1.ref })).j.course; assert.equal(c.onyva.acomptePaye, true);
  await payerLien("/payer/" + A1.jeton).catch(() => {});                     // second paiement impossible : lien déjà payé
  assert.equal(appels.filter((a) => a.action === "acompte").length, 1);
  NOW = Date.parse(jourPlus(3) + "T13:25:00Z");
  await pa(TP1, "a_bord"); const ar = await pa(TP1, "arrive");
  await payerLien(new URL(ar.j.course.paiement.lien).pathname);
  assert.ok(appels.some((a) => a.action === "paiement" && a.b.moyen === "lien"));
  c = (await ch({ action: "etat", ref: C1.ref })).j.course;
  assert.equal(c.partenaire.comptes.reverser, 90); assert.match(c.partenaire.comptes.libelle, /vous versez 90,00 € au chauffeur/);
  NOW = Date.parse("2026-11-17T12:00:00Z");
});
await t("immédiate, client en espèces : acompte 10 % d'abord, publiée dès le paiement ; espèces déclarées → rien à reverser", async () => {
  appels.length = 0;
  const c0 = await nouvelle({});
  const r = await ch({ action: "onyva-confier", ref: c0.ref, paiement: "especes" });
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.course.onyva.etat, "attente_acompte"); assert.equal(r.j.course.onyva.acompte, 10); assert.equal(r.j.course.montant, 90);
  assert.ok(!appels.some((a) => a.action === "publier"), "pas publiée avant l'acompte");
  await payerLien(r.j.lienAcompte);
  const pub = appels.find((a) => a.action === "publier");
  assert.ok(pub && pub.b.acomptePaye === true && pub.b.paiement === "especes" && pub.b.acompte === 10 && pub.b.quand === "maintenant", JSON.stringify(pub && pub.b));
  const e = await evt({ evenement: "acceptee", ref: c0.ref, onyva: { id: "c9", ref: "C-9" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva });
  assert.equal(e.j.lienAcompte, null, "acompte déjà payé : pas de second lien");
  const tk = jetonDe(e.j.lienEncaissement);
  await pa(tk, "a_bord"); await pa(tk, "arrive");
  const x = await pa(tk, "especes"); assert.equal(x.status, 200, JSON.stringify(x.j));
  assert.ok(appels.some((a) => a.action === "paiement" && a.b.moyen === "especes"));
  const c = (await ch({ action: "etat", ref: c0.ref })).j.course;
  assert.equal(c.partenaire.comptes.reverser, 0); assert.match(c.partenaire.comptes.libelle, /rien à régler/);
});
await t("annulation tardive (moins de 24 h, acompte payé, chauffeur trouvé) : 20 € de dédommagement ; plus de 24 h : acompte à rembourser", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(0), heure: "20:00" });
  await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte" });
  await evt({ evenement: "acceptee", ref: c.ref, onyva: { id: "c10", ref: "C-10" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva });
  await payerLien("/payer/" + (await dossier(c.ref + "-A")).jeton);
  appels.length = 0;
  let r = await ch({ action: "annuler", ref: c.ref });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const an = appels.find((a) => a.action === "annuler"); assert.equal(an.b.indemnite, 20);
  assert.equal(r.j.course.onyva.annulation.tardive, true);
  const c2 = await nouvelle({ quand: "plus_tard", date: jourPlus(4), heure: "10:00" });
  await ch({ action: "onyva-confier", ref: c2.ref, paiement: "carte" });
  await evt({ evenement: "acceptee", ref: c2.ref, onyva: { id: "c11", ref: "C-11" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva });
  await payerLien("/payer/" + (await dossier(c2.ref + "-A")).jeton);
  appels.length = 0;
  r = await ch({ action: "annuler", ref: c2.ref });
  assert.equal(appels.find((a) => a.action === "annuler").b.indemnite, 0);
  assert.equal(r.j.course.onyva.annulation.aRembourser, true);
});
await t("ONYVA annule (acompte non payé) : liens d'acompte et de solde fermés, alerte ; désistement : lien partenaire désactivé", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(2), heure: "09:00" });
  await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte" });
  const e1 = await evt({ evenement: "acceptee", ref: c.ref, onyva: { id: "c12", ref: "C-12" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva });
  const tk = jetonDe(e1.j.lienEncaissement);
  NOW += 1000;
  let r = await evt({ evenement: "liberee", ref: c.ref, onyva: { id: "c12", ref: "C-12" }, statut: "publiee", le: new Date(NOW).toISOString(), chauffeur: { id: "ON-UD03" } });
  assert.equal(r.status, 200); assert.equal((await pa(tk, "etat")).status, 404, "lien du chauffeur désactivé");
  assert.equal((await ch({ action: "etat", ref: c.ref })).j.course.onyva.etat, "publiee");
  envoyes.length = 0; NOW += 1000;
  r = await evt({ evenement: "annulee", ref: c.ref, onyva: { id: "c12", ref: "C-12" }, statut: "annulee", le: new Date(NOW).toISOString(), motif: "acompte_non_paye" });
  assert.equal(r.status, 200);
  assert.equal((await dossier(c.ref + "-A")).statut, "annule"); assert.equal((await dossier(c.ref)).statut, "annule");
  assert.ok(envoyes.some((m) => /acompte non payé/.test(m.subject)));
  assert.equal((await ouvrir("/payer/" + (await dossier(c.ref + "-A")).jeton)).loc, "/paiement/?etat=annule-lien");
});
await t("ONYVA injoignable à la publication : échec affiché, nouvelle tentative possible", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(5), heure: "11:00" });
  onyvaPanne = true;
  let r = await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte" });
  assert.equal(r.status, 502); assert.equal(r.j.course.onyva.etat, "echec_publication");
  onyvaPanne = false;
  r = await ch({ action: "onyva-republier", ref: c.ref });
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.course.onyva.etat, "publiee");
});


await t("diffusion et type de chauffeur transmis à ONYVA ; par défaut : tout ONYVA, taxi ou VTC", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(4), heure: "09:00" });
  appels.length = 0;
  const r = await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte", diffusion: "reseau_seul", typeChauffeur: "taxi" });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const pub = appels.find((a) => a.action === "publier");
  assert.equal(pub.b.diffusion, "reseau_seul"); assert.equal(pub.b.typeChauffeur, "taxi");
  assert.equal(r.j.course.onyva.diffusion, "reseau_seul"); assert.equal(r.j.course.onyva.typeChauffeur, "taxi");
  const c2 = await nouvelle({ quand: "plus_tard", date: jourPlus(4), heure: "10:00" }); appels.length = 0;
  await ch({ action: "onyva-confier", ref: c2.ref, paiement: "carte", diffusion: "nimporte", typeChauffeur: "x" });
  const p2 = appels.find((a) => a.action === "publier"); assert.equal(p2.b.diffusion, "onyva"); assert.equal(p2.b.typeChauffeur, "indifferent");
});
await t("conventionnée : pas d'acompte ni de lien ELEV8, le taxi encaisse tout et doit 10 % de commission ; fin de course sans lien partenaire", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(6), heure: "08:30" });
  appels.length = 0;
  const r = await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte", typeChauffeur: "conventionne", diffusion: "onyva" });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const pub = appels.find((a) => a.action === "publier");
  assert.equal(pub.b.paiement, "conventionne"); assert.equal(pub.b.acompte, 0); assert.equal(pub.b.typeChauffeur, "conventionne");
  assert.equal(await dossier(c.ref + "-A"), null, "pas de dossier d'acompte");
  const O = r.j.course.onyva; assert.equal(O.mode, "conventionne"); assert.equal(O.acompte, 0); assert.equal(O.commission, 10);
  envoyes.length = 0;
  const e = await evt({ evenement: "acceptee", ref: c.ref, onyva: { id: "cv1", ref: "C-90" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva });
  assert.equal(e.status, 200); assert.equal(e.j.lienEncaissement, undefined); assert.equal(e.j.lienAcompte, undefined);
  let v = (await ch({ action: "etat", ref: c.ref })).j.course;
  assert.equal(v.onyva.etat, "chauffeur"); assert.ok(!v.partenaire || v.partenaire.retire, "pas de lien partenaire");
  assert.ok(envoyes.some((m) => /Taxi conventionné trouvé/.test(m.subject) && /10,00 €/.test(m.text)));
  assert.equal((await evt({ evenement: "terminee", ref: c.ref, onyva: { id: "cv1", ref: "C-90" }, statut: "validee", le: new Date(NOW + 1).toISOString() })).status, 200);
  v = (await ch({ action: "etat", ref: c.ref })).j.course; assert.equal(v.onyva.etat, "terminee");
});
await t("page partenaire d'une course ONYVA : mode terminal de paiement (solde, QR code, espèces) sans étapes", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(7), heure: "15:00" });
  await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte" });
  const e = await evt({ evenement: "acceptee", ref: c.ref, onyva: { id: "tp1", ref: "C-91" }, statut: "acceptee", le: new Date(NOW).toISOString(), chauffeur: chauffeurOnyva });
  const v = (await pa(jetonDe(e.j.lienEncaissement), "etat")).j.course;
  assert.ok(v.onyva && v.onyva.mode === "carte"); assert.equal(v.montant, 70); assert.ok(v.paiement.lien, "lien de paiement disponible sans « arrivé »");
  // acompte puis solde payés ; fin de course dans ONYVA après l'heure prévue → réalisée sur le site
  await payerLien("/payer/" + (await dossier(c.ref + "-A")).jeton);
  await payerLien(new URL(v.paiement.lien).pathname);
  const sauve = NOW; NOW = Date.parse(jourPlus(7) + "T14:40:00Z");
  assert.equal((await evt({ evenement: "terminee", ref: c.ref, onyva: { id: "tp1", ref: "C-91" }, statut: "validee", le: new Date(NOW).toISOString() })).status, 200);
  const f = (await ch({ action: "etat", ref: c.ref })).j.course; NOW = sauve;
  assert.equal(f.onyva.etat, "terminee"); assert.equal(f.etape, "realisee", "course réalisée sur le site");
});
await t("e-mails ELEV8 : « Acompte reçu — course confiée sur ONYVA » (et non « course sur place »)", async () => {
  const c = await nouvelle({ quand: "plus_tard", date: jourPlus(8), heure: "15:00" });
  await ch({ action: "onyva-confier", ref: c.ref, paiement: "carte" });
  envoyes.length = 0;
  await payerLien("/payer/" + (await dossier(c.ref + "-A")).jeton);
  assert.ok(envoyes.some((m) => /Acompte reçu — course confiée sur ONYVA/.test(m.subject)), envoyes.map((m) => m.subject).join(" | "));
  assert.ok(!envoyes.some((m) => /course sur place/.test(m.subject)));
});

console.log("\n" + ok + " test(s) réussi(s)");
