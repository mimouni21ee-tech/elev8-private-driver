/* Tests automatisés : hôtels partenaires (gestion dans /chauffeur, espace de réservation /hotel, relevé).
   Lancement : node tests/hotels.test.mjs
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

const HO = await import("../netlify/lib/hotels.mjs");
const { default: hotelApi, deps: hoDeps } = await import("../netlify/functions/hotel.mjs");
hoDeps.now = horloge;
async function ho(t, body) {
  const r = await hotelApi(new Request(ORIGINE + "/hotel-api", { method: "POST", headers: { "content-type": "application/json", origin: ORIGINE }, body: JSON.stringify({ t, ...body }) }), { ip: "7.7.7." + (++ipN % 250) });
  return { status: r.status, j: await r.json() };
}
const ON_REP = {};   // réponses particulières du faux ONYVA (sms-acompte)
const fetchOn = ON.deps.fetch;
ON.deps.fetch = async (url, init) => { const action = url.split("/api/ext/v1/")[1]; if (action === "sms-acompte") { const b = JSON.parse(init.body); appels.push({ action, b }); return ON_REP.sms || { ok: true, status: 200, json: async () => ({ ok: true, sms: "envoi" }) }; } return fetchOn(url, init); };
const resa = (extra = {}) => ({ action: "creer", depart: "Grand Hôtel La Cloche, 14 Place Darcy, 21000 Dijon", destination: "BMW Hénin, 21000 Dijon", passagers: 2, bagages: 2,
  client: { prenom: "Anna", nom: "Hotelière", telephone: "06 11 22 33 44" }, paiement: "sms", ...extra });

let H, TOK, TOK2;
await t("ELEV8 crée un hôtel : lien privé /hotel/#…, champs contrôlés", async () => {
  let r = await ch({ action: "hotel-enregistrer", nom: "X", adresse: "", commissionPct: 50, paiements: [] });
  assert.equal(r.status, 422); assert.deepEqual(r.j.champs.sort(), ["adresse", "commission", "nom", "paiements"].sort());
  r = await ch({ action: "hotel-enregistrer", nom: "Grand Hôtel La Cloche", adresse: "Grand Hôtel La Cloche, 14 Place Darcy, 21000 Dijon", commissionPct: 10, paiements: ["sms", "chambre"] });
  assert.equal(r.status, 200, JSON.stringify(r.j)); H = r.j.hotel;
  assert.match(H.lien, /^https:\/\/elev8privatedriver\.com\/hotel\/#[A-Za-z0-9_-]{32}$/); TOK = jetonDe(H.lien);
  assert.ok(H.onyvaAuto && H.actif);
  const brut = JSON.stringify([...PAI.magasin().m.values()]); assert.ok(!brut.includes(TOK), "le jeton n'est jamais stocké en clair");
  r = await ch({ action: "hotels" }); assert.equal(r.j.hotels.length, 1); assert.ok(!("lien" in r.j.hotels[0]) && !("jetonHash" in r.j.hotels[0]));
});
await t("L'accueil ouvre son lien : nom et adresse de l'hôtel ; un faux lien est refusé", async () => {
  let r = await ho(TOK, { action: "etat" }); assert.equal(r.status, 200); assert.equal(r.j.hotel.nom, "Grand Hôtel La Cloche"); assert.deepEqual(r.j.hotel.paiements, ["sms", "chambre"]);
  r = await ho("a".repeat(32), { action: "etat" }); assert.equal(r.status, 404);
  r = await ho("court", { action: "etat" }); assert.equal(r.status, 404);
});
await t("Prix : grille du site, Van dès 5 passagers ; l'hôtel ne peut pas imposer de prix", async () => {
  let r = await ho(TOK, { action: "estimer", depart: resa().depart, destination: resa().destination, passagers: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.j)); const prix = r.j.estimation.montant; assert.ok(prix > 10); assert.match(r.j.estimation.vehicule, /Confort/);
  r = await ho(TOK, { action: "estimer", depart: resa().depart, destination: resa().destination, passagers: 5 }); assert.match(r.j.estimation.vehicule, /Van/);
  r = await ho(TOK, resa({ quand: "plus_tard", date: jourPlus(2), heure: "10:00", montant: 1 }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.course.prix, prix, "prix de la grille, pas celui envoyé");
});
let R1;
await t("Course programmée, paiement par SMS : envoyée sur ONYVA (carte, acompte 30 %), pas de SMS immédiat, ELEV8 prévenu", async () => {
  appels.length = 0; envoyes.length = 0;
  const r = await ho(TOK, resa({ quand: "plus_tard", date: jourPlus(3), heure: "14:30", infos: "Vol AF1234" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); R1 = r.j.course;
  const pub = appels.find((a) => a.action === "publier"); assert.ok(pub, "publiée sur ONYVA");
  assert.equal(pub.b.paiement, "carte"); assert.equal(pub.b.bagages, 2); assert.match(pub.b.infos, /Client de l'hôtel Grand Hôtel La Cloche/); assert.match(pub.b.infos, /Vol AF1234/);
  assert.ok(!appels.some((a) => a.action === "sms-acompte"), "programmée : l'acompte part à l'acceptation du chauffeur");
  assert.equal(R1.etat, "Recherche du chauffeur"); assert.equal(R1.acompte.montant, Math.round(R1.prix * 30) / 100);
  assert.ok(envoyes.some((m) => /Nouvelle course de Grand Hôtel La Cloche/.test(m.subject)));
  const p = await dossier(R1.ref); assert.equal(p.surPlace.hotel.id, H.id); assert.equal(p.surPlace.apporteur, "Grand Hôtel La Cloche");
});
let R2;
await t("Course immédiate, paiement par SMS : lien d'acompte envoyé au client par SMS (via ONYVA), QR code disponible à l'accueil", async () => {
  appels.length = 0;
  const r = await ho(TOK, resa({ quand: "maintenant" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); R2 = r.j.course;
  const sms = appels.find((a) => a.action === "sms-acompte"); assert.ok(sms, "SMS demandé à ONYVA");
  assert.equal(sms.b.tel, "+33611223344"); assert.match(sms.b.lien, /^https:\/\/elev8privatedriver\.com\/payer\/[A-Za-z0-9_-]{24}$/); assert.equal(sms.b.montant, R2.acompte.montant);
  assert.ok(!appels.some((a) => a.action === "publier"), "publiée seulement après l'acompte");
  assert.equal(r.j.sms, "envoye"); assert.equal(R2.etat, "En attente de l'acompte du client"); assert.match(R2.acompte.lien, /^\/payer\//); assert.equal(R2.acompte.sms, "envoye");
  // le client paie l'acompte : la course est publiée
  appels.length = 0; await payerLien(R2.acompte.lien);
  assert.ok(appels.some((a) => a.action === "publier"));
  const l = await ho(TOK, { action: "liste" }); const v = l.j.avenir.find((c) => c.ref === R2.ref);
  assert.equal(v.etat, "Recherche du chauffeur"); assert.ok(v.acompte.paye); assert.equal(v.annulable, false);
});
await t("SMS impossible (numéro étranger) : la course est créée, l'accueil garde le QR code, ELEV8 est prévenu", async () => {
  ON_REP.sms = { ok: false, status: 422, json: async () => ({ error: "Numéro étranger : pas de SMS, montrez le QR code au client." }) }; envoyes.length = 0;
  const r = await ho(TOK, resa({ quand: "maintenant", client: { prenom: "John", nom: "Smith", telephone: "+44 7700 900123" } }));
  delete ON_REP.sms;
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.match(r.j.sms, /étranger/); assert.match(r.j.course.acompte.lien, /^\/payer\//);
  assert.ok(envoyes.some((m) => /SMS d'acompte non envoyé/.test(m.text)));
});
let R3;
await t("Sur la note de la chambre : n° de chambre obligatoire, envoyée sur ONYVA en mode « compte », aucun acompte", async () => {
  let r = await ho(TOK, resa({ paiement: "chambre", quand: "plus_tard", date: jourPlus(1), heure: "09:00" }));
  assert.equal(r.status, 422); assert.deepEqual(r.j.champs, ["chambre"]);
  appels.length = 0;
  r = await ho(TOK, resa({ paiement: "chambre", chambre: "214", quand: "plus_tard", date: jourPlus(1), heure: "09:00" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); R3 = r.j.course;
  const pub = appels.find((a) => a.action === "publier"); assert.equal(pub.b.paiement, "compte"); assert.equal(pub.b.acompte, 0);
  assert.equal(R3.acompte, null); assert.equal(R3.chambre, "214");
  const p = await dossier(R3.ref); assert.equal(p.onyva.mode, "compte"); assert.equal(p.onyva.acompteCents, 0);
});
await t("Chauffeur trouvé (mode compte) : pas de lien partenaire, ELEV8 prévenu, l'accueil voit le chauffeur", async () => {
  envoyes.length = 0;
  const p = await dossier(R3.ref);
  const r = await evt({ evenement: "acceptee", ref: R3.ref, onyva: { id: p.onyva.id, ref: p.onyva.refOnyva }, chauffeur: chauffeurOnyva, le: NOW });
  assert.equal(r.status, 200); assert.ok(!r.j.lienEncaissement && !r.j.lienAcompte);
  assert.ok(!(await dossier(R3.ref)).partenaire);
  assert.ok(envoyes.some((m) => /note de la chambre/.test(m.text)));
  const l = await ho(TOK, { action: "liste" }); const v = l.j.avenir.find((c) => c.ref === R3.ref);
  assert.equal(v.etat, "Chauffeur confirmé"); assert.match(v.detail, /Karim · Tesla Model Y noire · AB-123-CD/);
});
await t("Paiement non autorisé pour cet hôtel : refusé", async () => {
  const r2 = await ch({ action: "hotel-enregistrer", nom: "Hôtel Test SMS", adresse: "1 rue de la Liberté, 21000 Dijon", commissionPct: 5, paiements: ["sms"], onyvaAuto: false });
  TOK2 = jetonDe(r2.j.hotel.lien);
  const r = await ho(TOK2, resa({ paiement: "chambre", chambre: "1", quand: "plus_tard", date: jourPlus(1), heure: "11:00" }));
  assert.equal(r.status, 422); assert.deepEqual(r.j.champs, ["paiement"]);
});
await t("Envoi ONYVA coupé pour un hôtel : la course arrive seulement dans « Mes courses » d'ELEV8", async () => {
  appels.length = 0;
  const r = await ho(TOK2, resa({ quand: "plus_tard", date: jourPlus(1), heure: "11:00" }));
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(appels.length, 0); assert.equal(r.j.course.etat, "Transmise à ELEV8");
  const j = await ch({ action: "jour" }); const c = j.j.courses.find((x) => x.ref === r.j.course.ref);
  assert.ok(c && c.hotel && c.hotel.nom === "Hôtel Test SMS");
});
await t("Un hôtel ne voit et n'annule que ses propres courses", async () => {
  const l2 = await ho(TOK2, { action: "liste" }); assert.ok(!l2.j.avenir.some((c) => c.ref === R1.ref));
  const r = await ho(TOK2, { action: "annuler", ref: R1.ref }); assert.equal(r.status, 404);
});
await t("Annulation par l'accueil : acompte non payé → annulée (et sur ONYVA) ; acompte payé → refus, appeler ELEV8", async () => {
  appels.length = 0;
  let r = await ho(TOK, { action: "annuler", ref: R1.ref }); assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.course.etat, "Annulée");
  assert.ok(appels.some((a) => a.action === "annuler"));
  r = await ho(TOK, { action: "annuler", ref: R2.ref }); assert.equal(r.status, 409); assert.match(r.j.message, /appelez ELEV8/);
});
await t("Relevé du mois : courses sur la note, commission de l'hôtel ; ELEV8 marque le mois réglé", async () => {
  const p3 = await dossier(R3.ref);
  NOW = Date.parse(p3.priseEnCharge) + 5 * 3600_000;   // la course sur la note est passée
  const mois = new Date(p3.priseEnCharge).toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" }).slice(0, 7);
  let r = await ho(TOK, { action: "releve", mois });
  assert.equal(r.status, 200); const R = r.j.releve;
  const l3 = R.lignes.find((l) => l.ref === R3.ref); assert.ok(l3 && l3.effectuee && !l3.regle);
  assert.ok(!R.lignes.some((l) => l.ref === R1.ref), "les annulées ne figurent pas");
  assert.equal(R.totalChambre, l3.prix); assert.equal(l3.commission, Math.round(l3.prix * 10) / 100);
  assert.ok(R.commission >= l3.commission);
  r = await ch({ action: "hotel-regle", id: H.id, mois });
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.regles, 1);
  assert.equal(r.j.releve.resteChambre, 0); assert.ok(r.j.releve.lignes.find((l) => l.ref === R3.ref).regle);
  assert.equal((await dossier(R3.ref)).horsStripe.moyen, "virement de l'hôtel partenaire");
});
await t("ELEV8 remplace le lien (l'ancien ne marche plus) puis coupe l'accès", async () => {
  let r = await ch({ action: "hotel-lien", id: H.id }); const nouveau = jetonDe(r.j.hotel.lien);
  assert.equal((await ho(TOK, { action: "etat" })).status, 404); assert.equal((await ho(nouveau, { action: "etat" })).status, 200);
  r = await ch({ action: "hotel-enregistrer", id: H.id, nom: H.nom, adresse: H.adresse, commissionPct: 12, paiements: ["sms", "chambre"], onyvaAuto: true, actif: false });
  assert.equal(r.status, 200); assert.equal(r.j.hotel.commissionPct, 12);
  assert.equal((await ho(nouveau, { action: "etat" })).status, 404);
});
await t("Sans session ELEV8 : gestion des hôtels refusée", async () => {
  const r = await ch({ action: "hotels" }, { session: "faux" }); assert.equal(r.status, 401);
});
console.log(`\n${ok} test(s) réussi(s)`);
