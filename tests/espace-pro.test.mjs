/* Tests automatisés : partenaires (hôtels, domaines…) : gestion dans /chauffeur, espace /partenaires/<nom>, code d'accès, relevé.
   Lancement : node tests/espace-pro.test.mjs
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

const EP = await import("../netlify/lib/espace-pro.mjs");
const { default: proApi, deps: epDeps } = await import("../netlify/functions/espace-pro.mjs");
epDeps.now = horloge;
const sessions = {};
async function pro(lien, body, ip) {
  const r = await proApi(new Request(ORIGINE + "/espace-pro-api", { method: "POST", headers: { "content-type": "application/json", origin: ORIGINE }, body: JSON.stringify({ lien, session: sessions[lien], ...body }) }), { ip: ip || "7.7.7." + (++ipN % 250) });
  return { status: r.status, j: await r.json() };
}
const ON_REP = {};
const fetchOn = ON.deps.fetch;
ON.deps.fetch = async (url, init) => { const action = url.split("/api/ext/v1/")[1]; if (action === "sms-acompte") { const b = JSON.parse(init.body); appels.push({ action, b }); return ON_REP.sms || { ok: true, status: 200, json: async () => ({ ok: true, sms: "envoi" }) }; } return fetchOn(url, init); };
const resa = (extra = {}) => ({ action: "creer", depart: "Grand Hôtel La Cloche, 14 Place Darcy, 21000 Dijon", destination: "BMW Hénin, 21000 Dijon", passagers: 2, bagages: 2,
  client: { prenom: "Anna", nom: "Cliente", telephone: "06 11 22 33 44" }, paiement: "sms", ...extra });
const L = "hotel-la-cloche";

let H, CODE, D, CODE_D;
await t("Nom de lien : « Château du Clos de Vougeot » → chateau-du-clos-de-vougeot", async () => {
  assert.equal(EP.nomDeLien("Château du Clos de Vougeot"), "chateau-du-clos-de-vougeot");
  assert.equal(EP.nomDeLien("Grand Hôtel La Cloche"), "grand-hotel-la-cloche");
  assert.equal(EP.nomDeLien("  L’Ami Louis & Co !"), "lami-louis-co");
});
await t("ELEV8 crée un partenaire (hôtel) : lien lisible /partenaires/hotel-la-cloche + code à 6 chiffres", async () => {
  let r = await ch({ action: "pro-enregistrer", type: "", nom: "X", adresse: "", commissionPct: 50, paiements: [] });
  assert.equal(r.status, 422); assert.deepEqual(r.j.champs.sort(), ["adresse", "commission", "lien", "nom", "paiements", "type"].sort());
  r = await ch({ action: "pro-enregistrer", type: "hotel", nom: "Grand Hôtel La Cloche", lien: "Hôtel La Cloche", adresse: "Grand Hôtel La Cloche, 14 Place Darcy, 21000 Dijon", commissionPct: 10, paiements: ["sms", "compte"] });
  assert.equal(r.status, 200, JSON.stringify(r.j)); H = r.j.partenaire; CODE = H.code;
  assert.equal(H.adresseLien, "https://elev8privatedriver.com/partenaires/hotel-la-cloche"); assert.match(CODE, /^\d{6}$/); assert.equal(H.typeLibelle, "Hôtel");
  const brut = JSON.stringify([...PAI.magasin().m.values()]); assert.ok(!brut.includes('"' + CODE + '"'), "le code n'est jamais stocké en clair");
  r = await ch({ action: "pros" }); assert.equal(r.j.partenaires.length, 1); assert.ok(!("code" in r.j.partenaires[0]) && !("codeHash" in r.j.partenaires[0]));
  r = await ch({ action: "pro-enregistrer", type: "domaine", nom: "Autre", lien: "hotel-la-cloche", adresse: "1 rue X, 21000 Dijon", commissionPct: 5, paiements: ["sms"] });
  assert.equal(r.status, 409, "nom de lien déjà pris");
});
await t("Domaine viticole : lien automatique depuis le nom, paiement « Réglé par … »", async () => {
  const r = await ch({ action: "pro-enregistrer", type: "domaine", nom: "Château du Clos de Vougeot", adresse: "Rue de la Montagne, 21640 Vougeot", commissionPct: 8, paiements: ["sms", "compte"], onyvaAuto: false });
  assert.equal(r.status, 200, JSON.stringify(r.j)); D = r.j.partenaire; CODE_D = D.code;
  assert.equal(D.lien, "chateau-du-clos-de-vougeot");
});
await t("Page du partenaire : nom affiché ; sans code, rien n'est accessible ; mauvais code refusé ; bon code → session", async () => {
  let r = await pro(L, { action: "presentation" }); assert.equal(r.status, 200); assert.equal(r.j.partenaire.nom, "Grand Hôtel La Cloche"); assert.ok(!("adresse" in r.j.partenaire));
  assert.equal((await pro("inconnu", { action: "presentation" })).status, 404);
  assert.equal((await pro(L, { action: "liste" })).status, 401);
  assert.equal((await pro(L, { action: "connexion", code: "000000" === CODE ? "111111" : "000000" })).status, 401);
  r = await pro(L, { action: "connexion", code: CODE }); assert.equal(r.status, 200); sessions[L] = r.j.session;
  assert.equal(r.j.partenaire.libelleCompte, "Sur la note de la chambre");
  r = await pro(L, { action: "etat" }); assert.equal(r.status, 200); assert.match(r.j.partenaire.adresse, /Place Darcy/);
  const rd = await pro(D.lien, { action: "connexion", code: CODE_D }); sessions[D.lien] = rd.j.session; assert.equal(rd.j.partenaire.libelleCompte, "Réglé par Château du Clos de Vougeot");
});
await t("La session d'un partenaire n'ouvre pas l'espace d'un autre", async () => {
  const r = await proApi(new Request(ORIGINE + "/espace-pro-api", { method: "POST", headers: { "content-type": "application/json", origin: ORIGINE }, body: JSON.stringify({ lien: D.lien, session: sessions[L], action: "liste" }) }), { ip: "3.3.3.3" });
  assert.equal(r.status, 401);
});
await t("10 codes erronés : accès bloqué 15 min pour ce partenaire (même avec le bon code)", async () => {
  for (let i = 0; i < 10; i++) await pro(D.lien, { action: "connexion", code: "12345" + (i % 10) === CODE_D ? "999999" : "12345" + (i % 10) }, "2.2.2." + i);
  let r = await pro(D.lien, { action: "connexion", code: CODE_D }, "2.2.3.1"); assert.equal(r.status, 429);
  NOW += 16 * 60_000;
  r = await pro(D.lien, { action: "connexion", code: CODE_D }, "2.2.3.2"); assert.equal(r.status, 200);
});
await t("Prix : grille du site, Van dès 5 passagers ; le partenaire ne peut pas imposer de prix", async () => {
  let r = await pro(L, { action: "estimer", depart: resa().depart, destination: resa().destination, passagers: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.j)); const prix = r.j.estimation.montant; assert.ok(prix > 10); assert.match(r.j.estimation.vehicule, /Confort/);
  r = await pro(L, { action: "estimer", depart: resa().depart, destination: resa().destination, passagers: 5 }); assert.match(r.j.estimation.vehicule, /Van/);
  r = await pro(L, resa({ quand: "plus_tard", date: jourPlus(2), heure: "10:00", montant: 1 }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.course.prix, prix, "prix de la grille, pas celui envoyé");
});
let R1;
await t("Course programmée payée par SMS : envoyée sur ONYVA (carte, acompte 30 %), pas de SMS immédiat, ELEV8 prévenu", async () => {
  appels.length = 0; envoyes.length = 0;
  const r = await pro(L, resa({ quand: "plus_tard", date: jourPlus(3), heure: "14:30", infos: "Vol AF1234" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); R1 = r.j.course;
  const pub = appels.find((a) => a.action === "publier"); assert.ok(pub);
  assert.equal(pub.b.paiement, "carte"); assert.equal(pub.b.bagages, 2); assert.match(pub.b.infos, /Client de Grand Hôtel La Cloche/); assert.match(pub.b.infos, /Vol AF1234/);
  assert.ok(!appels.some((a) => a.action === "sms-acompte"));
  assert.equal(R1.etat, "Recherche du chauffeur"); assert.equal(R1.acompte.montant, Math.round(R1.prix * 30) / 100);
  assert.ok(envoyes.some((m) => /Nouvelle course de Grand Hôtel La Cloche/.test(m.subject)));
  const p = await dossier(R1.ref); assert.equal(p.surPlace.pro.id, H.id); assert.equal(p.surPlace.apporteur, "Grand Hôtel La Cloche");
});
let R2;
await t("Course immédiate payée par SMS : lien d'acompte envoyé par SMS (via ONYVA), QR code disponible", async () => {
  appels.length = 0;
  const r = await pro(L, resa({ quand: "maintenant" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); R2 = r.j.course;
  const sms = appels.find((a) => a.action === "sms-acompte"); assert.ok(sms);
  assert.equal(sms.b.tel, "+33611223344"); assert.match(sms.b.lien, /^https:\/\/elev8privatedriver\.com\/payer\/[A-Za-z0-9_-]{24}$/); assert.equal(sms.b.montant, R2.acompte.montant);
  assert.ok(!appels.some((a) => a.action === "publier"));
  assert.equal(r.j.sms, "envoye"); assert.equal(R2.etat, "En attente de l'acompte du client"); assert.match(R2.acompte.lien, /^\/payer\//);
  appels.length = 0; await payerLien(R2.acompte.lien);
  assert.ok(appels.some((a) => a.action === "publier"));
  const l = await pro(L, { action: "liste" }); const v = l.j.avenir.find((c) => c.ref === R2.ref);
  assert.equal(v.etat, "Recherche du chauffeur"); assert.ok(v.acompte.paye); assert.equal(v.annulable, false); assert.equal(v.acompte.lien, "");
});
await t("SMS impossible (numéro étranger) : course créée, QR code gardé, ELEV8 prévenu", async () => {
  ON_REP.sms = { ok: false, status: 422, json: async () => ({ error: "Numéro étranger : pas de SMS, montrez le QR code au client." }) }; envoyes.length = 0;
  const r = await pro(L, resa({ quand: "maintenant", client: { prenom: "John", nom: "Smith", telephone: "+44 7700 900123" } }));
  delete ON_REP.sms;
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.match(r.j.sms, /étranger/); assert.match(r.j.course.acompte.lien, /^\/payer\//);
  assert.ok(envoyes.some((m) => /SMS d'acompte non envoyé/.test(m.text)));
});
let R3;
await t("Hôtel, sur la note de la chambre : n° de chambre obligatoire, ONYVA en mode « compte », aucun acompte", async () => {
  let r = await pro(L, resa({ paiement: "compte", quand: "plus_tard", date: jourPlus(1), heure: "09:00" }));
  assert.equal(r.status, 422); assert.deepEqual(r.j.champs, ["chambre"]);
  appels.length = 0;
  r = await pro(L, resa({ paiement: "compte", reference: "214", quand: "plus_tard", date: jourPlus(1), heure: "09:00" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); R3 = r.j.course;
  const pub = appels.find((a) => a.action === "publier"); assert.equal(pub.b.paiement, "compte"); assert.equal(pub.b.acompte, 0);
  assert.equal(R3.acompte, null); assert.equal(R3.reference, "214");
  assert.equal((await dossier(R3.ref)).onyva.mode, "compte");
});
await t("Domaine, « Réglé par le domaine » : référence facultative ; ONYVA coupé → arrive seulement chez ELEV8", async () => {
  appels.length = 0;
  const r = await pro(D.lien, resa({ paiement: "compte", quand: "plus_tard", date: jourPlus(1), heure: "18:00", depart: "Rue de la Montagne, 21640 Vougeot" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(appels.length, 0); assert.equal(r.j.course.etat, "Transmise à ELEV8");
  const j = await ch({ action: "jour" }); const c = j.j.courses.find((x) => x.ref === r.j.course.ref);
  assert.ok(c && c.pro && c.pro.nom === "Château du Clos de Vougeot" && c.pro.type === "domaine");
});
await t("Chauffeur trouvé (mode compte) : pas de lien partenaire, ELEV8 prévenu, le partenaire voit le chauffeur", async () => {
  envoyes.length = 0;
  const p = await dossier(R3.ref);
  const r = await evt({ evenement: "acceptee", ref: R3.ref, onyva: { id: p.onyva.id, ref: p.onyva.refOnyva }, chauffeur: chauffeurOnyva, le: NOW });
  assert.equal(r.status, 200); assert.ok(!r.j.lienEncaissement && !r.j.lienAcompte);
  assert.ok(!(await dossier(R3.ref)).partenaire);
  assert.ok(envoyes.some((m) => /Course réglée par Grand Hôtel La Cloche/.test(m.text)));
  const l = await pro(L, { action: "liste" }); const v = l.j.avenir.find((c) => c.ref === R3.ref);
  assert.equal(v.etat, "Chauffeur confirmé"); assert.match(v.detail, /Karim · Tesla Model Y noire · AB-123-CD/);
});
await t("Paiement non autorisé pour un partenaire : refusé", async () => {
  const r2 = await ch({ action: "pro-enregistrer", type: "entreprise", nom: "Entreprise Test", adresse: "1 rue de la Liberté, 21000 Dijon", commissionPct: 5, paiements: ["sms"] });
  const rs = await pro("entreprise-test", { action: "connexion", code: r2.j.partenaire.code }); sessions["entreprise-test"] = rs.j.session;
  const r = await pro("entreprise-test", resa({ paiement: "compte", quand: "plus_tard", date: jourPlus(1), heure: "11:00" }));
  assert.equal(r.status, 422); assert.deepEqual(r.j.champs, ["paiement"]);
});
await t("Un partenaire ne voit et n'annule que ses propres courses", async () => {
  const l2 = await pro(D.lien, { action: "liste" }); assert.ok(!l2.j.avenir.some((c) => c.ref === R1.ref));
  assert.equal((await pro(D.lien, { action: "annuler", ref: R1.ref })).status, 404);
});
await t("Annulation : acompte non payé → annulée (et sur ONYVA) ; acompte payé → refus, appeler ELEV8", async () => {
  appels.length = 0;
  let r = await pro(L, { action: "annuler", ref: R1.ref }); assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.course.etat, "Annulée");
  assert.ok(appels.some((a) => a.action === "annuler"));
  r = await pro(L, { action: "annuler", ref: R2.ref }); assert.equal(r.status, 409); assert.match(r.j.message, /appelez ELEV8/);
});
await t("Relevé du mois : courses réglées par le partenaire, commission ; ELEV8 marque le mois réglé", async () => {
  const p3 = await dossier(R3.ref);
  NOW = Date.parse(p3.priseEnCharge) + 5 * 3600_000;
  const mois = new Date(p3.priseEnCharge).toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" }).slice(0, 7);
  let r = await pro(L, { action: "releve", mois });
  assert.equal(r.status, 200); const R = r.j.releve;
  const l3 = R.lignes.find((l) => l.ref === R3.ref); assert.ok(l3 && l3.effectuee && !l3.regle);
  assert.ok(!R.lignes.some((l) => l.ref === R1.ref));
  assert.equal(R.totalCompte, l3.prix); assert.equal(l3.commission, Math.round(l3.prix * 10) / 100); assert.equal(R.libelleCompte, "Sur la note de la chambre");
  r = await ch({ action: "pro-regle", id: H.id, mois });
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.regles, 1);
  assert.equal(r.j.releve.resteCompte, 0);
  assert.equal((await dossier(R3.ref)).horsStripe.moyen, "virement du partenaire");
});
await t("Nouveau code : tous les appareils déconnectés ; changement du nom de lien ; accès coupé", async () => {
  let r = await ch({ action: "pro-code", id: H.id }); const code2 = r.j.partenaire.code; assert.match(code2, /^\d{6}$/);
  assert.equal((await pro(L, { action: "liste" })).status, 401, "ancienne session refusée");
  r = await pro(L, { action: "connexion", code: code2 }); sessions[L] = r.j.session; assert.equal((await pro(L, { action: "liste" })).status, 200);
  r = await ch({ action: "pro-enregistrer", id: H.id, type: "hotel", nom: H.nom, lien: "la-cloche", adresse: H.adresse, commissionPct: 12, paiements: ["sms", "compte"] });
  assert.equal(r.status, 200); assert.ok(r.j.partenaire.lienChange); assert.equal(r.j.partenaire.adresseLien, "https://elev8privatedriver.com/partenaires/la-cloche");
  assert.equal((await pro(L, { action: "presentation" })).status, 404, "l'ancien lien ne marche plus");
  sessions["la-cloche"] = sessions[L];
  assert.equal((await pro("la-cloche", { action: "liste" })).status, 200, "la session reste valable sur le nouveau lien");
  r = await ch({ action: "pro-enregistrer", id: H.id, type: "hotel", nom: H.nom, lien: "la-cloche", adresse: H.adresse, commissionPct: 12, paiements: ["sms", "compte"], actif: false });
  assert.equal((await pro("la-cloche", { action: "liste" })).status, 401); assert.equal((await pro("la-cloche", { action: "presentation" })).status, 404);
});
await t("Sans session ELEV8 : gestion des partenaires refusée", async () => {
  assert.equal((await ch({ action: "pros" }, { session: "faux" })).status, 401);
});
console.log(`\n${ok} test(s) réussi(s)`);
