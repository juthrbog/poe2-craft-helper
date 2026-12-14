# Fixture sources

These files are item texts copied from the game. Some come from the test files of other open-source tools. Some are hand-written. Values can be from older game patches. That is OK for parser tests.

## From Exiled Exchange 2

Source: https://github.com/Kvan7/Exiled-Exchange-2, parser test fixture file `items.ts` (in the renderer specs). The name in brackets is the test item name in that file.

- `rare-body-armour-str.txt` (ArmourHighValueRareItem). Advanced headers, sockets, rune line, a `(desecrated)` line marker.
- `magic-two-hand-mace.txt` (MagicItem)
- `normal-helmet-superior.txt` (NormalItem). The "Superior" quality prefix.
- `rare-ring-implicit.txt` (RareWithImplicit)
- `rare-wand.txt` (WandRareItem). "Grants Skill" section.
- `unique-focus.txt` (UniqueItem). Flavour text.
- `rare-crossbow-corrupted-all-types.txt` (ItemAllTheModifierTypes). Corrupted, enchant, runes, fractured and desecrated headers.
- `rare-amulet-desecrated-fractured.txt` (NewExplicitTypeDefinitions)
- `unidentified-rare-wand.txt` (UnidentifiedBase)
- `unidentified-magic-ring.txt` (UnidentifiedTier). "Unidentified (Tier 4)".

## From Sidekick

Source: https://github.com/Sidekick-Poe/Sidekick, PoE2 parser tests (`*Parsing.cs`). The name in brackets is the test method.

- `rare-body-armour-int-sidekick.txt` (ArmourParsing.PainGuardian). Desecrated and crafted headers.
- `unique-belt-corrupted.txt` (AccessoryParsing.CorruptedHeadhunter)
- `rare-belt-increased-tags.txt` (AccessoryParsing.GloomLash). Headers with "— 22% Increased" and "— Unscalable Value".
- `plain-rare-bow.txt` (WeaponParsing.BroodFletch). Plain format (no headers), rune line. Older patch: base shows as "Expert Composite Bow".
- `plain-magic-staff.txt` (WeaponParsing.ChalybeousAshenStaffoftheAugur). Plain format, old "Requirements:" block.
- `plain-rare-jewel.txt` (JewelParsing.SoulBliss). Plain format with help text after the mods.

## Hand-written

- `hand-rare-body-armour-virile.txt`. A 1.0 style str body armour with the "Virile" life prefix. Base names are real; values are made up.
- `hand-rare-gloves-unrevealed-desecrated.txt`. Has an unrevealed "Desecrated Suffix" line. The exact game format for unrevealed desecrated mods is a guess, based on the `VEILED_SUFFIX` string ("Desecrated Suffix") in Exiled Exchange 2 client strings.
- `hand-plain-rare-ring-crlf.txt`. Plain format with `(implicit)` marker and Corrupted. The file uses CRLF line ends on purpose. Do not convert it to LF.
- `magic-prismatic-ring.txt`. A Magic "Virile Prismatic Ring of Banishment", item level 55, like an item that a user reported. The implicit is the real Prismatic Ring implicit (`RingImplicitAllResistances1` in RePoE). "Virile" and "of Banishment" are real Rings mods on poe2db. The rolled values, the header tags and the level requirement are made up.

## Hover cards

The files in `hover/` are hover cards from poe2db.tw, saved as they came. poe2db shows these cards when you move the mouse over a keyword or an item name. The tests read them to check the card parser.

- `mark-of-the-abyssal-lord.html`: a keyword card with one paragraph.
- `resistances.html`: a keyword card with two paragraphs.
- `allowed-modifier-count.html`: a keyword card with line breaks in one paragraph.
- `essence-of-the-abyss.html`: an item card (currency).
