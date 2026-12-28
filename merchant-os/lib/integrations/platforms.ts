// Store platforms, on their own so that browser code does not load the signature code.
export const storePlatforms = ["shopify", "woocommerce", "custom", "youcan"] as const;
export type StorePlatform = (typeof storePlatforms)[number];
/** Platforms a merchant can connect today (YouCan needs a partner app first). */
export const connectablePlatforms = ["shopify", "woocommerce", "custom"] as const satisfies readonly StorePlatform[];
