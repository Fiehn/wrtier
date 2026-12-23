//! The check on one file (ADR 0029): what Device sync carries, and what it refuses and why.

use wrtier::carried::{check, check_name, Carried};

const MIB: usize = 1024 * 1024;

/// A PNG's start, saying it's this big. (No picture data: only the header is read.)
fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes.extend([8, 6, 0, 0, 0, 0, 0, 0, 0]);
    bytes
}

fn font() -> Vec<u8> {
    typst_assets::fonts().next().unwrap().to_vec()
}

#[test]
fn each_kind_is_carried_from_its_own_folder_only() {
    let carried = [
        ("styles/A5.typ", Carried::Style),
        ("styles/elements/letter.typ", Carried::Style),
        ("styles/Paperback.look", Carried::Style),
        ("themes/Sepia.css", Carried::Theme),
        ("fonts/EB Garamond/Regular.TTF", Carried::Font),
        ("fonts/a.otf", Carried::Font),
        ("fonts/a.ttc", Carried::Font),
        ("fonts/a.otc", Carried::Font),
        ("dictionaries/da/index.aff", Carried::Dictionary),
        ("dictionaries/pt-BR/source.json", Carried::Dictionary),
        ("dictionaries/en-GB/license", Carried::Dictionary),
    ];
    for (path, kind) in carried {
        assert_eq!(check_name(path), Ok(kind), "{path}");
    }
    for path in [
        "A5.typ", "Rain.db", "vault.db", ".stignore", "styles", "styles/A5.css", "themes/A5.typ", "themes/more/Sepia.css",
        "fonts/a.woff2", "fonts/OFL.txt", "dictionaries/index.aff", "dictionaries/da/run.exe", "dictionaries/da/more/index.aff",
        "Styles/A5.typ",
    ] {
        assert!(check_name(path).is_err(), "{path}");
    }
}

#[test]
fn a_name_must_stay_in_the_vault_and_work_on_every_device() {
    let long = format!("styles/{}.typ", "a".repeat(252));
    for path in [
        "styles/../../evil.typ", "styles/./a.typ", "styles//a.typ", "/styles/a.typ", "C:/styles/a.typ", "../styles/a.typ",
        "styles/..\\..\\evil.typ", "styles/a:b.typ", "styles/a?.typ", "styles/a*.typ", "styles/a\"b.typ", "styles/a<b.typ",
        "styles/a|b.typ", "styles/a\nb.typ", "styles/a\u{7f}.typ", "styles/CON.typ", "styles/com1.typ", "styles/nul/a.typ",
        "styles/dir./a.typ", "styles/dir /a.typ", "styles/e\u{301}.typ", "styles/.hidden.typ", long.as_str(),
    ] {
        assert!(check_name(path).is_err(), "{path:?}");
    }
    for path in ["styles/é.typ", "styles/Console.typ", "styles/com.typ", "styles/a.b.typ", "styles/雨.typ"] {
        assert_eq!(check_name(path), Ok(Carried::Style), "{path}");
    }
}

#[test]
fn each_kind_has_its_limit() {
    assert_eq!(check("styles/a.typ", &vec![b' '; MIB]), Ok(()));
    assert_eq!(check("styles/a.typ", &vec![b' '; MIB + 1]), Err("larger than 1 MiB".to_string()));
    assert_eq!(check("themes/a.css", &vec![b' '; MIB + 1]), Err("larger than 1 MiB".to_string()));
    assert_eq!(check("dictionaries/da/index.dic", &vec![b' '; 2 * MIB]), Ok(()));
    assert_eq!(check("dictionaries/da/index.dic", &vec![b' '; 64 * MIB + 1]), Err("larger than 64 MiB".to_string()));
}

#[test]
fn what_a_file_holds_must_match_its_kind() {
    assert_eq!(check("fonts/a.ttf", &font()), Ok(()));
    assert_eq!(check("fonts/a.ttf", b"MZ not a font"), Err("not a font".to_string()));
    assert_eq!(check("fonts/a.ttf", &font()[..200]), Err("not a font".to_string()));
    assert_eq!(check("styles/a.typ", &[0xff, 0xfe, 0x00]), Err("not text".to_string()));
    assert_eq!(check("themes/a.css", &png(1, 1)), Err("not text".to_string()));
}

#[test]
fn a_picture_must_be_one_and_no_larger_than_a_phone_can_open() {
    use wrtier::carried::check_picture;
    assert_eq!(check_picture("map.png", &png(10_000, 5_000)), Ok(()));
    assert_eq!(check_picture("map.png", &png(10_000, 5_001)), Err("larger than 50 megapixels".to_string()));
    assert_eq!(check_picture("map.png", &png(u32::MAX, u32::MAX)), Err("larger than 50 megapixels".to_string()));
    assert_eq!(check_picture("map.jpg", &png(10, 10)), Err("not the kind of picture its name says".to_string()));
    assert_eq!(check_picture("map.png", b"MZ"), Err("not the kind of picture its name says".to_string()));
    assert_eq!(check_picture("map.png", &png(10, 10)[..12]), Err("a picture that can't be read".to_string()));
    assert_eq!(check_picture("map.svg", b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), Ok(()));
    assert_eq!(check_picture("map.pdf", b"%PDF-1.7"), Ok(()));
    let mut large = png(10, 10);
    large.resize(64 * MIB + 1, 0);
    assert_eq!(check_picture("map.png", &large), Err("larger than 64 MiB".to_string()));
}
