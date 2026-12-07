/**
 * Proxy-aware fetch using undici ProxyAgent + persistent HTTP/1.1 pooled direct Agent.
 *
 * node-fetch + https-proxy-agent breaks in Next.js Turbopack.
 * undici is Node.js native and works reliably in all environments.
 *
 * Transport note: HTTP/1.1 pooled keep-alive (allowH2=false, connections=300,
 * keepAliveTimeout=60s) is 2.0-2.4x faster than HTTP/2 multiplexing at high
 * concurrency against CloudFront-fronted APIs (e.g. api.deepseek.com).
 */
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";

let cachedProxyDispatcher: ProxyAgent | null = null;
let cachedDirectDispatcher: Agent | null = null;

/** Combine an optional caller signal with a timeout. Used to cap streaming LLM calls. */
export function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function getProxyDispatcher(): ProxyAgent | undefined {
  const proxy =
    process.env.https_proxy ||
    process.env.http_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY;

  if (!proxy) return undefined;

  if (!cachedProxyDispatcher) {
    cachedProxyDispatcher = new ProxyAgent(proxy);
  }
  return cachedProxyDispatcher;
}

function getDirectDispatcher(): Agent {
  if (!cachedDirectDispatcher) {
    cachedDirectDispatcher = new Agent({
      connections: 300,
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 120_000,
      pipelining: 1,
    });
  }
  return cachedDirectDispatcher;
}

export async function proxyFetch(
  url: string,
  init?: RequestInit & { body?: string },
  options?: { direct?: boolean }
): Promise<Response> {
  const proxyDispatcher = getProxyDispatcher();

  // Direct-first path for domestic/no-proxy APIs (e.g. DeepSeek) to avoid local proxy bottlenecks
  if (options?.direct) {
    try {
      const res = await undiciFetch(url, {
        ...init,
        dispatcher: getDirectDispatcher(),
      } as Parameters<typeof undiciFetch>[1]);
      return res as unknown as Response;
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      if (proxyDispatcher) {
        console.error(
          "[proxy-fetch] Direct failed, trying proxy:",
          (err as Error).message
        );
        const res = await undiciFetch(url, {
          ...init,
          dispatcher: proxyDispatcher,
        } as Parameters<typeof undiciFetch>[1]);
        return res as unknown as Response;
      }
      throw err;
    }
  }

  if (proxyDispatcher) {
    try {
      const res = await undiciFetch(url, {
        ...init,
        dispatcher: proxyDispatcher,
      } as Parameters<typeof undiciFetch>[1]);
      return res as unknown as Response;
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      console.error(
        "[proxy-fetch] Proxy failed, trying direct:",
        (err as Error).message
      );
    }
  }

  const res = await undiciFetch(url, {
    ...init,
    dispatcher: getDirectDispatcher(),
  } as Parameters<typeof undiciFetch>[1]);
  return res as unknown as Response;
}
