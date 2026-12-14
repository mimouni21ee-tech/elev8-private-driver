/* Tests automatisés : forfaits aéroport (espace chauffeur) et lieux connus (suggestions d'adresses).
   Lancement : node tests/forfaits.test.mjs — aucun service extérieur. */
import assert from "node:assert/strict";
import * as F from "../netlify/lib/forfaits.mjs";
import * as L from "../netlify/lib/lieux.mjs";

let ok = 0;
const t = async (nom, f) => { try { await f(); ok++; console.log("✓ " + nom); } catch (e) { console.error("✗ " + nom + "\n  " + (e && e.stack || e)); process.exitCode = 1; } };

// Géocodage simulé : Quetigny et Fontaine-lès-Dijon (agglomération), Beaune (hors agglomération)
F.deps.geocode = async (q) => /quetigny/i.test(q) ? { lat: 47.3146, lon: 5.1067 } : /fontaine/i.test(q) ? { lat: 47.3420, lon: 5.0210 }
  : /beaune/i.test(q) ? { lat: 47.0260, lon: 4.8400 } : null;
const f = (depart, destination, heure = "14:00", date = "2026-12-15", categorie = "confort") => F.forfaitAeroport({ depart, destination, date, heure, categorie });

await t("Dijon (21000) → Lyon Saint-Exupéry : forfait, même de nuit (pas de majoration)", async () => {
  assert.equal((await f("Place Darcy, 21000 Dijon, France", "Aéroport Lyon St Exupéry, 69125 Colombier-Saugnieu, France")).montant, 390);
  assert.equal((await f("Place Darcy, 21000 Dijon", "Aéroport Lyon Saint-Exupéry", "04:30")).montant, 390);
  assert.equal((await f("Place Darcy, 21000 Dijon", "Aéroport Lyon Saint-Exupéry", "10:00", "2026-12-15", "van")).montant, 460);
});
await t("Agglomération (Quetigny, Fontaine-lès-Dijon) → Dole-Jura : 110 € de jour, 140 € la nuit et le dimanche ; Classe V 130 / 165 €", async () => {
  assert.equal((await f("12 rue des Lilas, 21800 Quetigny", "Aéroport Dole-Jura (Tavaux), 39500 Tavaux, France")).montant, 110);
  assert.equal((await f("Rue de Dijon, 21121 Fontaine-lès-Dijon", "aéroport dole", "05:00")).montant, 140);
  assert.equal((await f("Place Darcy, 21000 Dijon", "aéroport dole", "10:00", "2026-12-13")).montant, 140);          // dimanche
  assert.equal((await f("Place Darcy, 21000 Dijon", "aéroport dole", "10:00", "2026-12-25")).montant, 140);          // Noël
  assert.equal((await f("Place Darcy, 21000 Dijon", "aéroport dole", "10:00", "2026-12-15", "van")).montant, 130);
});
await t("Sens retour (aéroport → Dijon) : même forfait ; Genève reconnu", async () => {
  const r = await f("Aéroport de Genève, Route de l'Aéroport 21, 1215 Le Grand-Saconnex, Suisse", "Gare de Dijon-Ville, Cour de la Gare, 21000 Dijon, France");
  assert.equal(r.montant, 460); assert.match(r.libelle, /Genève → Dijon/);
});
await t("Pas de forfait : hors agglomération (Beaune), sans aéroport, ville de Dole (pas l'aéroport), aéroport → aéroport", async () => {
  assert.equal(await f("Rue Carnot, 21200 Beaune", "Aéroport Dole-Jura"), null);
  assert.equal(await f("Place Darcy, 21000 Dijon", "Gare de Lyon Part-Dieu"), null);
  assert.equal(await f("Place Darcy, 21000 Dijon", "Rue de Besançon, 39100 Dole"), null);
  assert.equal(await f("Aéroport de Genève", "Aéroport Lyon Saint-Exupéry"), null);
});
await t("Suggestions d'adresses : Genève (Suisse), Saint-Exupéry, Dole, gare de Dijon ; rien pour une adresse postale", async () => {
  for (const [q, attendu] of [["aéroport de Genève", "Aéroport de Genève"], ["genève aéroport", "Aéroport de Genève"], ["gva", "Aéroport de Genève"],
    ["st exupery", "Aéroport Lyon Saint-Exupéry"], ["aeroport dole", "Aéroport Dole-Jura (Tavaux)"], ["gare dijon", "Gare de Dijon-Ville"]])
    assert.equal(L.suggestions(q)[0] && L.suggestions(q)[0].t, attendu, q);
  assert.deepEqual(L.suggestions("17 rue Ferdinand Claudon"), []);
  assert.deepEqual(L.suggestions("aéroport"), []);
});
await t("Lieu reconnu dans un texte complet → coordonnées (estimation sans réseau)", async () => {
  assert.equal(L.lieuDeTexte("Aéroport de Genève, Route de l'Aéroport 21, 1215 Le Grand-Saconnex, Suisse").id, "geneve");
  assert.equal(L.lieuDeTexte("Rue de Besançon, 39100 Dole"), null);
});

console.log("\n" + ok + " test(s) réussi(s)");
