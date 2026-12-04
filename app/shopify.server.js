import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  // Online sessions tell the app which staff member is using it (for Permissions)
  useOnlineTokens: true,
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

// An Admin API client for background work that can run longer than an hour.
// Offline tokens now expire after an hour and are only renewed when a client
// is fetched, so a long job holding one client starts getting 401s part-way
// through. This one re-fetches every few minutes (renewing the token when it's
// close to expiry) and retries once with a fresh client on a 401.
export function liveAdmin(shop, { everyMs = 4 * 60 * 1000 } = {}) {
  let client = null;
  let fetchedAt = 0;
  let pending = null;
  const get = (force = false) => {
    if (!force && client && Date.now() - fetchedAt < everyMs) return Promise.resolve(client);
    pending ??= unauthenticated
      .admin(shop)
      .then(({ admin }) => {
        client = admin;
        fetchedAt = Date.now();
        return admin;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
  const unauthorized = (e) =>
    e?.response?.code === 401 || e?.response?.status === 401 || /\b401\b|Unauthorized/i.test(String(e?.message ?? ""));
  return {
    graphql: async (query, options) => {
      try {
        return await (await get()).graphql(query, options);
      } catch (e) {
        if (!unauthorized(e)) throw e;
        return (await get(true)).graphql(query, options);
      }
    },
  };
}
