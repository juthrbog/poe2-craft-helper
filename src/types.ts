export type AffixType = 'prefix' | 'suffix'

// tier 1 = highest level in its family; weight null when unknown (poe2db DropChance 1 or missing)
// keywords/nameRef: see ModEntry.
export interface ModTier { name: string; level: number; tier: number; text: string; ranges: [number, number][]; weight: number | null; keywords?: KeywordRef[]; nameRef?: KeywordRef }

// A word in mod text (or a mod name) that has a poe2db hover card.
// text: the visible text, as it is in the mod line. id: the key in the KeywordIndex.
export interface KeywordRef { text: string; id: string }

// One hover card. text: plain text, paragraphs separated by a blank line ("\n\n").
export interface KeywordCard { title: string; text: string }

// data/keywords.json. Key = KeywordRef.id.
export type KeywordIndex = Record<string, KeywordCard>

// pool = poe2db list key: 'normal','desecrated','essence','perfect_essence','corrupted', etc.
// Only prefix/suffix (ModGenerationTypeID 1/2) entries; others are dropped.
// spawnWeights (extension): ordered [tag, weight] list from the RePoE mods export. The first tag
// that the base has decides; weight 0 means the base cannot roll the mod. Missing when the mod
// could not be joined to RePoE (then the mod is never filtered out).
export interface ModEntry { name: string; type: AffixType; pool: string; family: string; level: number; tier: number; text: string; ranges: [number, number][]; weight: number | null; spawnTags: string[]; craftTags: string[]; spawnWeights?: [string, number][]; keywords?: KeywordRef[]; nameRef?: KeywordRef }
// keywords (extension): words in text with a hover card, in order of appearance, no duplicates.
// nameRef (extension): hover card for the mod name, for example the essence of an essence mod.

export interface PageMods { page: string; itemClass: string; tag: string | null; source: string; fetchedAt: string; mods: ModEntry[] }

export interface PageInfo { page: string; itemClass: string; tag: string | null; title: string }

export interface BaseInfo { name: string; itemClass: string; tags: string[]; page: string | null }

export type BaseIndex = Record<string, BaseInfo>   // key = base name lower-case

export interface ParsedMod { source: 'prefix' | 'suffix' | 'implicit' | 'enchant' | 'rune' | 'desecrated' | 'unique' | 'crafted' | 'unknown'; name: string | null; tier: number | null; tags: string[]; lines: string[] }

export interface ParsedItem { itemClass: string | null; rarity: string | null; name: string | null; baseType: string | null; itemLevel: number | null; corrupted: boolean; unidentified: boolean; defences: { armour: boolean; evasion: boolean; energyShield: boolean }; mods: ParsedMod[]; raw: string }

export interface FamilyGroup { family: string; type: AffixType; tiers: ModTier[]; onItem: { name: string; tier: number | null } | null; keywords?: KeywordRef[]; nameRef?: KeywordRef }
// keywords/nameRef (extension) on FamilyGroup: the union of the keywords of its tiers (no duplicates), and the nameRef of its first tier that has one.

export interface PossibleModsResult { page: string; itemLevel: number | null; prefixes: FamilyGroup[]; suffixes: FamilyGroup[]; openPrefixes: number | null; openSuffixes: number | null; otherPools: Record<string, { prefixes: number; suffixes: number }>; unmatched?: string[] }
// unmatched (extension): explicit mods on the item that match no mod in the data, e.g. mods from an older patch.

// data/meta.json (written by scripts/build-data.ts). Describes one build of the data.
// dataDate: UTC date (YYYY-MM-DD) of the newest downloaded source page. builtAt: ISO time of the build.
export interface DataMeta { formatVersion: number; builtAt: string; dataDate: string; poe2dbVersion: string | null; repoeVersion: string | null; sources: string[] }

// One file with all app data (scripts/publish-data.ts). The parts use the slim shapes of
// scripts/build-app-data.ts. mods is keyed by page name.
// keywords (optional, added in 0.3.0): the hover cards. Older apps ignore the key.
export interface DataBundle { meta: DataMeta; pages: PageInfo[]; bases: BaseIndex; mods: Record<string, PageMods>; keywords?: KeywordIndex }
