import type { CatalogProduct } from "./shopify-catalog";

// The address of a new product in Shopify: readable Latin words, from its name
// or, when a word is not known here, from its SKU. Pure functions, unit-tested.

const nouns: [string, string][] = [
  // Longest first: "حقيبة ظهر" is not a "حقيبة".
  ["حقيبة ظهر", "backpack"], ["حقائب ظهر", "backpack"], ["حقيبة حاسوب", "laptop-bag"], ["حامل حاسوب", "laptop-holder"], ["حامل بطاقات", "card-holder"],
  ["حافظة بطاقات", "card-holder"], ["حامل أوراق", "document-holder"], ["حافظة أوراق", "document-holder"], ["نظارات شمسية", "sunglasses"], ["نظارة شمسية", "sunglasses"],
  ["حزام", "belt"], ["أحزمة", "belt"], ["محفظة", "wallet"], ["محافظ", "wallet"], ["حقيبة", "bag"], ["ساعة", "watch"], ["ساعات", "watch"], ["نظارات", "glasses"], ["نظارة", "glasses"]
];
const words: Record<string, string> = {
  جلد: "leather", جلدي: "leather", جلدية: "leather", رجالي: "mens", رجالية: "mens", صغير: "small", صغيرة: "small", كبير: "large", كبيرة: "large"
};
const colours: Record<string, string> = {
  أسود: "black", سوداء: "black", بني: "brown", بنية: "brown", "بني فاتح": "light-brown", "بني غامق": "dark-brown", جملي: "camel", عسلي: "honey", بيج: "beige", أبيض: "white", بيضاء: "white",
  أحمر: "red", حمراء: "red", أزرق: "blue", زرقاء: "blue", كحلي: "navy", أخضر: "green", خضراء: "green", رمادي: "grey", رمادية: "grey", خمري: "burgundy",
  noir: "black", marron: "brown", black: "black", brown: "brown"
};
const filler = new Set(["من", "و", "في", "مع"]);

/** One spelling per Arabic word: no vowel marks, one alef, no article. */
const plain = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/(^|\s)ال(?=\S{2})/g, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const latin = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const known = (table: Record<string, string>) => new Map(Object.entries(table).map(([key, value]) => [plain(key), value]));
const nounList = nouns.map(([key, value]) => [plain(key), value] as const);
const wordMap = known(words);
const colourMap = known(colours);

/** Latin words of a name in English order ("حزام جلدي" → leather-belt), and whether every word was understood. */
function fromName(name: string): { text: string; colour: string; complete: boolean } {
  let rest = plain(name);
  let noun = "";
  for (const [arabic, english] of nounList) {
    if (rest === arabic || rest.startsWith(`${arabic} `)) {
      noun = english;
      rest = rest.slice(arabic.length).trim();
      break;
    }
  }
  const before: string[] = [];
  const typed: string[] = [];
  let colour = "";
  let complete = true;
  for (const word of rest.split(" ")) {
    if (!word || filler.has(word)) continue;
    const translated = wordMap.get(word);
    if (translated) before.unshift(translated);
    else if (colourMap.has(word)) colour = colourMap.get(word) ?? "";
    else if (/[^\p{Script=Latin}\p{N}]/u.test(word)) complete = false;
    else typed.push(latin(word));
  }
  const parts = noun ? [...before, noun, ...typed] : [...typed, ...before];
  return { text: [...new Set(parts)].filter(Boolean).join("-"), colour, complete };
}

/** The colour shared by every variant on sale; none when there are several. */
function onlyColour(product: CatalogProduct): string {
  const found = product.variants
    .filter((v) => v.live)
    .map((v) => [...Object.values(v.option_values), ...v.title.split("/")].map((value) => colourMap.get(plain(value))).find(Boolean) ?? "");
  return found.length > 0 && found.every((c) => c === found[0]) ? (found[0] ?? "") : "";
}

/** Shopify product address without its uniqueness check, e.g. leather-belt-black. */
export function readableHandle(product: CatalogProduct): string {
  const name = fromName(product.name);
  const sku = latin((product.variants.find((v) => v.live) ?? product.variants[0])?.sku ?? "");
  const colour = name.colour || onlyColour(product);
  const parts = name.complete && name.text ? [name.text, name.text.split("-").includes(colour) ? "" : colour] : [name.text, sku];
  return parts.filter(Boolean).join("-").slice(0, 60).replace(/-+$/, "") || "product";
}

/** The address at each try: leather-belt-black, leather-belt-black-2, … */
export const numberedHandle = (base: string, attempt: number) => (attempt <= 1 ? base : `${base}-${attempt}`);
