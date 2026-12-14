/* ==========================================================================
   ELEV8 Private Driver — forfaits aéroport (espace chauffeur /chauffeur)
   --------------------------------------------------------------------------
   Un trajet entre « Dijon et agglomération » (prise en charge OU dépose à moins de
   RAYON_DIJON_KM du centre de Dijon : Fontaine-lès-Dijon, Quetigny, Chenôve, Talant,
   Longvic, Saint-Apollinaire, Chevigny…) et l'un des aéroports ci-dessous reçoit
   automatiquement son forfait, dans un sens comme dans l'autre. Péages compris.
   « majore » : nuit (19 h – 7 h), dimanche et jours fériés, comme la grille.
   Pour changer un prix : modifier ce tableau (montants TTC en euros). Validés par le dirigeant le 14/12/2026.
   ========================================================================== */
import TARIF from "./grille/dijon-tarif.cjs";
import CONFIG from "./grille/dijon-config.cjs";
import { lieuDeTexte, volOiseau } from "./lieux.mjs";

export const CENTRE_DIJON = { lat: 47.3220, lon: 5.0415 };
export const RAYON_DIJON_KM = 12;

export const FORFAITS = {
  dole:   { nom: "Aéroport Dole-Jura",          confort: { jour: 110, majore: 140 }, van: { jour: 130, majore: 165 } },
  lyon:   { nom: "Aéroport Lyon Saint-Exupéry", confort: { jour: 390, majore: 390 }, van: { jour: 460, majore: 460 } },
  geneve: { nom: "Aéroport de Genève",          confort: { jour: 460, majore: 460 }, van: { jour: 540, majore: 540 } },
  orly:   { nom: "Aéroport Paris-Orly",         confort: { jour: 620, majore: 620 }, van: { jour: 720, majore: 720 } },
  cdg:    { nom: "Aéroport Paris-Charles de Gaulle", confort: { jour: 690, majore: 690 }, van: { jour: 800, majore: 800 } }
};

/* Dépendance remplaçable (tests) : géocodage d'une adresse libre → { lat, lon } | null */
export const deps = { geocode: null };

const AEROPORTS = new Set(Object.keys(FORFAITS));
const aeroportDe = (texte) => { const l = lieuDeTexte(texte); return l && AEROPORTS.has(l.id) ? l : null; };

async function dansDijon(texte) {
  const l = lieuDeTexte(texte);
  if (l) return volOiseau(CENTRE_DIJON, l) <= RAYON_DIJON_KM;          // ex. gare de Dijon-Ville
  if (/\b21000\b/.test(texte)) return true;                               // Dijon intra-muros (code postal)
  if (!deps.geocode) return false;
  try { const p = await deps.geocode(texte); return !!p && volOiseau(CENTRE_DIJON, p) <= RAYON_DIJON_KM; }
  catch { return false; }
}

/* e : { depart, destination, date "AAAA-MM-JJ", heure "HH:MM", vehicule (libellé), categorie "confort"|"van" }
   → null si aucun forfait, sinon { montant, libelle, aeroport, periode, majore } */
export async function forfaitAeroport(e) {
  const aD = aeroportDe(e.depart), aA = aeroportDe(e.destination);
  const aero = aA || aD;
  if (!aero || (aD && aA)) return null;
  const autre = aA ? e.depart : e.destination;
  if (!(await dansDijon(autre))) return null;
  const f = FORFAITS[aero.id];
  const cat = e.categorie === "van" ? "van" : "confort";
  const per = TARIF.periodeTarifaire(e.date + "T" + e.heure, CONFIG.tarifs.trajets);
  const montant = f[cat][per.majore ? "majore" : "jour"];
  const majoreDifferent = f[cat].majore !== f[cat].jour;
  const libelle = "Forfait " + (aA ? "Dijon → " + f.nom : f.nom + " → Dijon") + (majoreDifferent && per.majore ? " (" + TARIF.libelleMotif(per) + ")" : "");
  return { montant, libelle, aeroport: aero.id, aeroportNom: f.nom, periode: per.motif, majore: per.majore };
}
