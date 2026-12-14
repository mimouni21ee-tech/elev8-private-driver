/* ==========================================================================
   ELEV8 Private Driver — lieux connus (aéroports et grandes gares)
   --------------------------------------------------------------------------
   Utilisés :
     - par les suggestions d'adresses (/adresses) : ces lieux sortent en premier,
       même si les services gratuits (IGN = France seulement, Photon) ne répondent pas
       (ex. « aéroport de Genève », en Suisse) ;
     - par l'estimation : coordonnées connues sans appel réseau ;
     - par les forfaits aéroport (netlify/lib/forfaits.mjs).
   ========================================================================== */

export const LIEUX = [
  { id: "dole", k: "avion", t: "Aéroport Dole-Jura (Tavaux)", d: "39500 Tavaux, France", lat: 47.0390, lon: 5.4270,
    mots: ["dole", "tavaux", "dole jura", "dole-jura", "dle"] },
  { id: "lyon", k: "avion", t: "Aéroport Lyon Saint-Exupéry", d: "69125 Colombier-Saugnieu, France", lat: 45.7256, lon: 5.0811,
    mots: ["saint exupery", "st exupery", "saint-exupery", "st-exupery", "exupery", "lys", "aeroport lyon", "lyon aeroport", "colombier saugnieu"] },
  { id: "geneve", k: "avion", t: "Aéroport de Genève", d: "Route de l'Aéroport 21, 1215 Le Grand-Saconnex, Suisse", lat: 46.2381, lon: 6.1090,
    mots: ["geneve", "genève", "geneva", "gva", "cointrin", "grand saconnex", "grand-saconnex"] },
  { id: "bale", k: "avion", t: "EuroAirport Bâle-Mulhouse", d: "68300 Saint-Louis, France", lat: 47.5896, lon: 7.5299,
    mots: ["bale", "bâle", "mulhouse", "basel", "euroairport", "bsl", "mlh"] },
  { id: "orly", k: "avion", t: "Aéroport Paris-Orly", d: "94390 Orly, France", lat: 48.7262, lon: 2.3652,
    mots: ["orly", "ory"] },
  { id: "cdg", k: "avion", t: "Aéroport Paris-Charles de Gaulle", d: "95700 Roissy-en-France, France", lat: 49.0097, lon: 2.5479,
    mots: ["charles de gaulle", "cdg", "roissy"] },
  { id: "zurich", k: "avion", t: "Aéroport de Zurich", d: "8058 Zurich, Suisse", lat: 47.4582, lon: 8.5555,
    mots: ["zurich", "zürich", "zrh", "kloten"] },
  { id: "gare-dijon", k: "train", t: "Gare de Dijon-Ville", d: "Cour de la Gare, 21000 Dijon, France", lat: 47.3233, lon: 5.0270,
    mots: ["gare dijon", "dijon ville", "dijon-ville", "gare de dijon"] },
  { id: "gare-beaune", k: "train", t: "Gare de Beaune", d: "Avenue du 8 Septembre, 21200 Beaune, France", lat: 47.0236, lon: 4.8458,
    mots: ["gare beaune", "gare de beaune"] },
  { id: "gare-geneve", k: "train", t: "Gare de Genève-Cornavin", d: "Place de Cornavin, 1201 Genève, Suisse", lat: 46.2102, lon: 6.1424,
    mots: ["cornavin", "gare geneve", "gare de geneve", "geneve gare"] },
  { id: "gare-lyon-pd", k: "train", t: "Gare de Lyon Part-Dieu", d: "Place Charles Béraudier, 69003 Lyon, France", lat: 45.7606, lon: 4.8594,
    mots: ["part dieu", "part-dieu"] },
  { id: "gare-paris-lyon", k: "train", t: "Paris Gare de Lyon", d: "Place Louis-Armand, 75012 Paris, France", lat: 48.8443, lon: 2.3743,
    mots: ["paris gare de lyon", "gare de lyon paris"] }
];

/* Texte simplifié : minuscules, sans accents ni ponctuation */
export const simple = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/[^a-z0-9]+/g, " ").trim();

const libelle = (l) => l.t + ", " + l.d;
const motsDe = (l) => [simple(l.t), simple(l.d)].concat(l.mots.map(simple));

/* Lieu désigné par un texte complet (adresse saisie ou choisie dans la liste) */
export function lieuDeTexte(texte) {
  const s = simple(texte);
  if (s.length < 3) return null;
  const veutAeroport = /\b(aeroport|airport|aerogare|terminal)\b/.test(s);
  for (const l of LIEUX) {
    if (s === simple(libelle(l)) || s === simple(l.t)) return l;
  }
  for (const l of LIEUX) {
    // Un aéroport n'est reconnu que si le texte parle d'aéroport (ou d'un code/nom sans ambiguïté)
    const forts = l.mots.map(simple).filter((m) => m.length >= 4 || /^[a-z]{3}$/.test(m));
    const trouve = forts.some((m) => new RegExp("(^| )" + m.replace(/ /g, " ") + "( |$)").test(s));
    if (!trouve) continue;
    if (l.k === "avion" && !veutAeroport && !["lys", "gva", "cdg", "bsl", "mlh", "zrh", "ory", "euroairport", "saint exupery", "st exupery", "exupery"].some((m) => new RegExp("(^| )" + m + "( |$)").test(s))) continue;
    if (l.k === "train" && !/\b(gare|cornavin|part dieu)\b/.test(s)) continue;
    return l;
  }
  return null;
}

/* Suggestions pendant la saisie (« aéroport gen », « genève aéroport », « st exupéry »…) */
export function suggestions(q, max = 3) {
  const s = simple(q);
  if (s.length < 3) return [];
  const mots = s.split(" ").filter((m) => m.length >= 2 && !["de", "du", "la", "le", "l", "d", "des", "a"].includes(m));
  if (!mots.length) return [];
  const generiques = new Set(["aeroport", "airport", "aerogare", "gare", "terminal"]);
  const specifiques = mots.filter((m) => !generiques.has(m));
  const out = [];
  for (const l of LIEUX) {
    const texte = motsDe(l).join(" ");
    const ok = mots.every((m) => texte.split(" ").some((w) => w.startsWith(m)) || (generiques.has(m) && (m === "gare" ? l.k === "train" : l.k === "avion")));
    if (!ok || !specifiques.length) continue;
    out.push({ t: l.t, d: l.d, v: libelle(l), k: l.k });
    if (out.length >= max) break;
  }
  return out;
}

/* Distance à vol d'oiseau (km) */
export function volOiseau(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
