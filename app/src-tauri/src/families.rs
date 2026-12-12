//! Word families for the Prose stats Mod (GLOSSARY.md): which word each word of an English Work
//! is a form of, so "looked", "looks" and "looking" count as "look", and "saw" and "seen" as
//! "see". English only, from Harper's dictionary (ADR 0023); any other language has none, and the
//! interface counts each spelling on its own.
//!
//! A family is a word and its inflections, not the words derived from it: "happiness" isn't
//! "happy"'s, nor "quickly" "quick"'s. (Harper's dictionary links those too, in `derived_from`,
//! with the odd slip such as "news" from "new", so it isn't used.) A word is an inflection of
//! another when it's spelt as one (-s, -es, -ies, -ed, -ied, -ing, with a dropped e or a doubled
//! consonant) and Harper's dictionary has both as what that inflection needs: a verb for -ed and
//! -ing, a noun or a verb for -s. Irregular verbs and nouns come from Harper's own tables, and the
//! few verbs whose forms are none of those ("be", "have", "do") from a list here.
//!
//! The interface sends words in lowercase, with straight apostrophes. A possessive ("anna's",
//! "dogs'") is a form of its word, unless the dictionary knows it as a word of its own ("it's",
//! "let's"). Only Harper's dictionary is read: no rules, no parse.

use crate::grammar::dialect;
use harper_core::spell::{Dictionary, FstDictionary};
use harper_core::{DictWordMetadata, IrregularNouns, IrregularVerbs};
use std::collections::HashMap;
use std::sync::OnceLock;

/// Forms Harper's tables don't tie to their verb, or tie wrongly ("does" to "doe").
const OWN: &[(&str, &str)] = &[
    ("am", "be"), ("is", "be"), ("are", "be"), ("was", "be"), ("were", "be"), ("been", "be"), ("being", "be"),
    ("has", "have"), ("had", "have"), ("having", "have"),
    ("does", "do"), ("did", "do"), ("done", "do"), ("doing", "do"),
    // Words Harper's dictionary also has as an inflection of a word they have nothing to do with.
    ("news", "news"), ("evening", "evening"), ("bed", "bed"), ("ceiling", "ceiling"), ("wedding", "wedding"), ("pudding", "pudding"),
];

/// Words before an 's that makes a contraction, not a possessive ("let's", "there's"); a pronoun's always does ("it's").
const CONTRACTED: &[&str] = &["let", "there", "here", "what", "who", "where", "how", "when", "why"];

/// Every irregular verb's preterite and past participle, with the verb they're forms of. Harper
/// looks a preterite up but not a participle, so both are gathered once from its dictionary's verbs.
fn irregular_pasts(dictionary: &FstDictionary) -> &'static HashMap<String, String> {
    static PASTS: OnceLock<HashMap<String, String>> = OnceLock::new();
    PASTS.get_or_init(|| {
        let verbs = IrregularVerbs::curated();
        let mut pasts = HashMap::new();
        for word in dictionary.words_iter() {
            if word.iter().any(|c| !c.is_ascii_lowercase()) {
                continue;
            }
            let lemma: String = word.iter().collect();
            if let Some((preterite, participle)) = verbs.get_pasts_for_lemma(&lemma) {
                for past in [preterite, participle] {
                    if past != lemma {
                        pasts.entry(past.to_lowercase()).or_insert_with(|| lemma.clone());
                    }
                }
            }
        }
        pasts
    })
}

/// Which inflection a word is spelt as: a verb's past (-ed) or -ing form, or an -s form (a noun's
/// plural or a verb's third person).
#[derive(Clone, Copy, PartialEq)]
enum Of {
    Past,
    Ing,
    S,
}

/// The words `word` would be an inflection of, by its spelling alone, nearest first: "stopped"
/// → "stopp", "stop", "stoppe"; "cries" → "cry", "crie", "cri"; "lying" → "lie", "ly", "lye".
/// Never "be", whose forms are all in `OWN`.
fn candidates(word: &str) -> Vec<(String, Of)> {
    let mut out: Vec<(String, Of)> = Vec::new();
    let mut add = |base: String, of: Of| {
        if base.chars().count() >= 2 && base != "be" && !out.iter().any(|(b, _)| *b == base) {
            out.push((base, of));
        }
    };
    let undouble = |stem: &str| -> Option<String> {
        let mut c = stem.chars().rev();
        let (last, before) = (c.next()?, c.next()?);
        (last == before && !"aeiouy".contains(last)).then(|| stem[..stem.len() - last.len_utf8()].to_string())
    };
    for (suffix, of) in [("ing", Of::Ing), ("ed", Of::Past)] {
        if let Some(stem) = word.strip_suffix(suffix) {
            if suffix == "ing" && let Some(s) = stem.strip_suffix('y') {
                add(format!("{s}ie"), of); // lying
            }
            if suffix == "ed" && let Some(s) = stem.strip_suffix('i') {
                add(format!("{s}y"), of); // cried
            }
            add(stem.to_string(), of);
            if let Some(s) = undouble(stem) {
                add(s, of); // stopped, running
            }
            add(format!("{stem}e"), of); // smiling, smiled
        }
    }
    if let Some(stem) = word.strip_suffix("ies") {
        add(format!("{stem}y"), Of::S); // cries
    }
    if let Some(stem) = word.strip_suffix('s') {
        add(stem.to_string(), Of::S); // looks, houses
        if let Some(s) = stem.strip_suffix('e') {
            add(s.to_string(), Of::S); // glasses
        }
    }
    out
}

/// Does the dictionary have `word` as that inflection?
fn is_form(meta: &DictWordMetadata, of: Of) -> bool {
    match of {
        Of::Past => meta.is_verb_past_form() || meta.is_verb_simple_past_form() || meta.is_verb_past_participle_form(),
        Of::Ing => meta.is_verb_progressive_form(),
        Of::S => meta.is_verb_third_person_singular_present_form() || meta.is_plural_noun_only() || meta.is_non_singular_noun(),
    }
}

/// Does the dictionary have `base` as a word that inflection is made from: a verb, or (-s) a noun or a verb?
fn is_base(meta: &DictWordMetadata, of: Of) -> bool {
    meta.verb.is_some() || (of == Of::S && meta.noun.is_some())
}

/// The word `word` (lowercase) is a form of: itself if it's none.
fn family_of(dictionary: &FstDictionary, word: &str) -> String {
    if let Some((_, base)) = OWN.iter().find(|(w, _)| *w == word) {
        return base.to_string();
    }
    let meta = dictionary.get_word_metadata_str(word);
    // A possessive ("anna's", "dog's", "dogs'"), unless it's a contraction ("it's", "let's").
    if let Some(stem) = word.strip_suffix("'s").or_else(|| word.strip_suffix('\''))
        && !stem.is_empty()
        && !CONTRACTED.contains(&stem)
        && !dictionary.get_word_metadata_str(stem).is_some_and(|m| m.pronoun.is_some())
        && meta.as_ref().is_none_or(|m| m.is_possessive_noun())
    {
        return family_of(dictionary, stem);
    }
    if let Some(lemma) = IrregularVerbs::curated().get_lemma_for_preterite(word) {
        return lemma.to_lowercase();
    }
    if let Some(lemma) = irregular_pasts(dictionary).get(word) {
        return lemma.clone();
    }
    if let Some(singular) = IrregularNouns::curated().get_singular_for_plural(word) {
        return singular.to_lowercase();
    }
    // An inflection of a word the dictionary has, if it has both as that inflection needs:
    // "stopped" as a past form, and "stop" as a verb; "glasses" as a plural, and "glass" as a noun.
    let Some(meta) = meta else { return word.to_string() };
    candidates(word).into_iter()
        .find(|(base, of)| is_form(&meta, *of) && dictionary.get_word_metadata_str(base).is_some_and(|m| is_base(&m, *of)))
        .map(|(base, _)| base)
        .unwrap_or_else(|| word.to_string())
}

/// The family of each of `words` in a Work in `language`: the word each is a form of. None if the
/// Work isn't in English (it has no families).
pub fn word_families(language: &str, words: &[String]) -> Option<Vec<String>> {
    dialect(language)?;
    let dictionary = FstDictionary::curated();
    Some(words.iter().map(|w| family_of(&dictionary, &w.to_lowercase())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn families(words: &[&str]) -> Vec<String> {
        word_families("en-GB", &words.iter().map(|w| w.to_string()).collect::<Vec<_>>()).expect("English")
    }

    #[test]
    fn a_word_and_its_inflections_are_one_family() {
        assert_eq!(families(&["look", "looks", "looked", "looking"]), ["look"; 4]);
        assert_eq!(families(&["smiled", "smiling", "glances", "eyes", "houses"]), ["smile", "smile", "glance", "eye", "house"]);
        assert_eq!(families(&["stopped", "cried", "lying"]), ["stop", "cry", "lie"]);
    }

    #[test]
    fn irregular_verbs_and_nouns_go_with_their_word() {
        assert_eq!(families(&["saw", "seen", "went", "gone", "ran", "felt", "thought"]), ["see", "see", "go", "go", "run", "feel", "think"]);
        assert_eq!(families(&["was", "were", "been", "is", "had", "has", "did", "does"]), ["be", "be", "be", "be", "have", "have", "do", "do"]);
        assert_eq!(families(&["children", "mice"]), ["child", "mouse"]);
    }

    #[test]
    fn a_derived_word_is_a_family_of_its_own() {
        assert_eq!(families(&["happiness", "quickly", "darkness", "unhappy", "news", "into"]), ["happiness", "quickly", "darkness", "unhappy", "news", "into"]);
        // Spelt like an inflection, but not one.
        assert_eq!(families(&["evening", "during", "thing", "always", "his", "us", "as", "red", "bed"]), ["evening", "during", "thing", "always", "his", "us", "as", "red", "bed"]);
    }

    #[test]
    fn a_possessive_is_a_form_of_its_word_but_a_contraction_is_its_own() {
        assert_eq!(families(&["anna's", "dogs'", "house's"]), ["anna", "dog", "house"]);
        assert_eq!(families(&["it's", "don't", "let's"]), ["it's", "don't", "let's"]);
    }

    #[test]
    fn a_word_harper_does_not_know_is_its_own_family_and_other_languages_have_none() {
        assert_eq!(families(&["kvothe", "glimmerous"]), ["kvothe", "glimmerous"]);
        assert_eq!(word_families("da", &["kiggede".to_string()]), None);
    }
}
