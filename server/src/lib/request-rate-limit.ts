import type { RateLimitPluginOptions } from "@fastify/rate-limit";
import type { AuthUser } from "../types.js";

export const requestRateLimitOptions: RateLimitPluginOptions = {
  timeWindow: "1 minute",
  max: (_request, key) => key.startsWith("asset:") ? 300 : 100,
  keyGenerator: async (request) => {
    const ipKey = `ip:${request.ip}`;
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (isRead && /^\/(?:assets\/|uploads\/avatars\/)/.test(request.url)) {
      return `asset:${request.ip}`;
    }

    // Специальные лимиты входа, экспорта и публичных ссылок остаются привязаны к IP.
    const route = request.routeOptions.url ?? "";
    if (!isRead || request.routeOptions.config?.rateLimit ||
        !/^\/api\/(?:trainer|athlete)\//.test(route)) {
      return ipKey;
    }
    if (!request.cookies.runrehab_token && !request.headers.authorization) {
      return ipKey;
    }

    try {
      const user = await request.jwtVerify<AuthUser>();
      return Number.isSafeInteger(user.id) && user.id > 0 ? `user:${user.id}` : ipKey;
    } catch {
      return ipKey;
    }
  }
};
