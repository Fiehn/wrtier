// Writes where the common words of each language come from, for the Prose stats Mod (GLOSSARY.md):
// src-tauri/dictionaries/common-words.json, naming stopwords-iso's one file of every language's
// lists at a pinned commit, with its SHA-256, and which of the app's Dictionaries have a list
// there (our language code, and the list's). A Dictionary downloaded into the Vault brings its
// language's list with it (spelling.rs); English needs none, as Harper knows each word's type.
//
// Run by hand when moving to a newer commit (`npm run commonwords`). The app never asks GitHub
// what's there.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The commit every App version's list is pinned to. */
const COMMIT = "6e8e9a2d1c019ad2a885bcbe157628dea624dfb6";
const REPO = "stopwords-iso/stopwords-iso";
const FILE = "stopwords-iso.json";
/** Our language codes that stopwords-iso names otherwise. */
const THEIRS = { nb: "no", nn: "no" };

const app = path.resolve(import.meta.dirname, "..");
const out = path.join(app, "src-tauri", "dictionaries");

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

const bytes = await get(`https://raw.githubusercontent.com/${REPO}/${COMMIT}/${FILE}`);
const lists = JSON.parse(bytes.toString("utf8"));
const catalogue = JSON.parse(fs.readFileSync(path.join(out, "catalogue.json"), "utf8"));
const languages = [...new Set(catalogue.dictionaries.map((d) => d.code.split("-")[0]))].sort();
const listed = {};
for (const lang of languages) {
  if (lang === "en") continue; // Harper's word types
  const theirs = THEIRS[lang] ?? lang;
  if (Array.isArray(lists[theirs]) && lists[theirs].length > 0) listed[lang] = theirs;
}

const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
fs.writeFileSync(
  path.join(out, "common-words.json"),
  JSON.stringify({ repo: REPO, commit: COMMIT, file: FILE, sha256, license: "MIT", languages: listed }, null, 1) + "\n",
);
console.log(`Common words for ${Object.keys(listed).length} languages at ${COMMIT.slice(0, 7)}: ${Object.keys(listed).join(" ")}.`);
