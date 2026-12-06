import { getObjectStorageConfig } from "@/lib/storage/b2-config";
import { openB2Bucket } from "@/lib/storage/b2-bucket";
import { openD1Bucket } from "@/lib/storage/d1-bucket";

const wrapped = new WeakMap<object, CloudflareEnv>();
const proxies = new WeakSet<object>();

/**
 * Returns env with BUCKET served by Backblaze B2 (B2_*) or AWS S3 (S3_*) when configured. Cloudflare Free
 * deployments use D1 for objects; self-hosted and Vercel runtimes keep their existing file/Blob buckets.
 * Every caller reads `env.BUCKET`, so this one place decides where objects live. Proxied rather than spread
 * because Worker bindings are not enumerable.
 */
export function withStorage(env: CloudflareEnv): CloudflareEnv {
	if (proxies.has(env)) return env;
	const cached = wrapped.get(env);
	if (cached) return cached;
	const config = getObjectStorageConfig(env);
	const existingBucket = Reflect.get(env, "BUCKET");
	if (!config && existingBucket) return env;
	if (!config && !env.DB) return env;
	const bucket = config ? openB2Bucket(config) : openD1Bucket(env.DB);
	const proxy = new Proxy(env, { get: (target, property) => (property === "BUCKET" ? bucket : Reflect.get(target, property)) });
	wrapped.set(env, proxy);
	proxies.add(proxy);
	return proxy;
}
