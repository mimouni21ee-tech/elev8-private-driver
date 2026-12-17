/* ==========================================================================
   ELEV8 Private Driver — prix de référence « taxi réglementé » (espace chauffeur)
   --------------------------------------------------------------------------
   Tarifs maximaux des taxis de la Côte-d'Or (arrêté préfectoral n°71 du 16 janvier 2026).
   À METTRE À JOUR chaque année quand le nouvel arrêté paraît (en général en janvier) :
   il suffit de changer le tableau TAXI ci-dessous.

   Prix = prise en charge + km × tarif + attente, arrondi à l'euro, minimum de perception.
     · Aller simple (retour à vide)   : km du trajet × C (jour) ou D (nuit, dimanche, férié)
     · Aller-retour (client ramené)   : km aller + retour × A (jour) ou B (nuit, dimanche, férié)
     · Attente / marche lente         : même prix de jour comme de nuit, à l'heure
   Jour = 7 h 00 → 18 h 59 du lundi au samedi, hors jours fériés (même règle que la grille du site).
   ========================================================================== */
import TARIF from "./grille/dijon-tarif.cjs";
import CONFIG from "./grille/dijon-config.cjs";
import { geocodeLibre, ignRoute, googleRoute } from "./estimation.mjs";

export const TAXI = {
  source: "Taxis Côte-d'Or — arrêté n°71 du 16/01/2026",
  priseEnCharge: 2.90,
  km: { A: 1.14, B: 1.71, C: 2.28, D: 3.42 },
  attenteHeure: 28.54,
  minimum: 8
};
export const LETTRE = { simple: { jour: "C", nuit: "D" }, ar: { jour: "A", nuit: "B" } };
export const deps = { route: null };

const r2 = (x) => Math.round(x * 100) / 100;
const fr = (x, d = 2) => x.toFixed(d).replace(".", ",");

/* Jour ou nuit (nuit = 19 h – 7 h, dimanche, jour férié) pour une date « AAAA-MM-JJ » et une heure « HH:MM » */
export function periodeTaxi(date, heure) {
  try {
    const p = TARIF.periodeTarifaire(date + "T" + heure, CONFIG.tarifs.trajets);
    return { periode: p.majore ? "nuit" : "jour", motif: p.motif, ferie: p.ferie || null };
  } catch { return { periode: "jour", motif: "jour", ferie: null }; }
}

/* Calcul. distanceKm = trajet aller (un sens). trajet : "simple" | "ar". attenteMin : minutes. */
export function prixTaxi({ distanceKm, trajet = "simple", periode = "jour", attenteMin = 0 }) {
  const ar = trajet === "ar", nuit = periode === "nuit";
  const lettre = LETTRE[ar ? "ar" : "simple"][nuit ? "nuit" : "jour"];
  const km = Math.round((ar ? 2 : 1) * Number(distanceKm) * 10) / 10;
  const att = Math.max(0, Math.min(24 * 60, Math.round(Number(attenteMin) || 0)));
  const lignes = [
    { libelle: "Prise en charge", montant: TAXI.priseEnCharge },
    { libelle: fr(km, 1) + " km × " + fr(TAXI.km[lettre]) + " € (tarif " + lettre + (ar ? ", aller-retour" : ", aller simple") + (nuit ? ", nuit/dim./férié" : ", jour") + ")", montant: r2(km * TAXI.km[lettre]) }
  ];
  if (att) lignes.push({ libelle: "Attente " + (att >= 60 ? Math.floor(att / 60) + " h" + (att % 60 ? " " + String(att % 60).padStart(2, "0") : "") : att + " min") + " × " + fr(TAXI.attenteHeure) + " €/h", montant: r2(att / 60 * TAXI.attenteHeure) });
  const brut = r2(lignes.reduce((s, l) => s + l.montant, 0));
  const montant = Math.max(TAXI.minimum, Math.round(brut));
  return { montant, brut, km, lettre, attenteMin: att, trajet: ar ? "ar" : "simple", periode: nuit ? "nuit" : "jour", lignes,
    resume: "Tarif taxi " + lettre + " : " + fr(km, 1) + " km" + (att ? " + attente " + att + " min" : "") + " (" + TAXI.source + ")" };
}

/* Distance de l'itinéraire, partout en France (pas de limite de zone, contrairement au site) */
const cache = new Map();
export async function distanceRoute(depart, destination) {
  if (deps.route) return deps.route(depart, destination);
  const ck = (depart + ">" + destination).toLowerCase();
  if (cache.has(ck)) return cache.get(ck);
  let v = null;
  const key = (process.env.GOOGLE_MAPS_API_KEY || "").trim();
  if (key && (process.env.ESTIMATION_ITINERAIRE || "").toLowerCase() !== "gratuit") { try { v = await googleRoute(depart, destination, key); } catch { v = null; } }
  if (!v) {
    const [a, b] = await Promise.all([geocodeLibre(depart), geocodeLibre(destination)]);
    if (!a || !b) { const e = new Error("lieu"); e.code = "lieu_inconnu"; throw e; }
    v = await ignRoute(a, b);
  }
  if (!v || !(v.distanceKm > 0)) { const e = new Error("itineraire"); e.code = "itineraire"; throw e; }
  v = { distanceKm: Math.round(v.distanceKm * 10) / 10, dureeMin: v.dureeMin || null };
  cache.set(ck, v); if (cache.size > 300) cache.delete(cache.keys().next().value);
  return v;
}
